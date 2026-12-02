/**
 * AI decision producer — the Jev (TypeSafe System One) execution seam.
 *
 * PURE and testable: no I/O, no signing, no keys, no wallet imports.
 * Jev supplies typed judgments over a code-owned market summary; the app
 * validates the proposal and the deterministic execution gauntlet remains
 * the only authority that can size, route, approve and sign a transaction.
 *
 * Jev answers four independent questions about ONE engine-generated
 * candidate (they run in parallel in a single request and cannot see each
 * other):
 *
 *   trade_decision  Noul   should this exact candidate execute now?
 *   size_bucket     Choice quarter | half | full — a CAP on the engine size
 *   toxicity        Noul   copycat / honeypot / toxic-flow risk
 *   regime_fit      Noul   does this candidate type suit the current regime?
 *
 * Only `trade_decision` is required. Every other answer is optional and can
 * only make the outcome MORE conservative (a smaller cap or a veto) — a
 * missing or malformed optional answer never blocks and never enlarges.
 */
import { classifyRegime, dangerScore } from "./regime";
import { usdPriceOf } from "./cost-model";
import type { JevAnswers, JevQuestion } from "./jev-client";
import { snapFreshAtMs, type LeefSnapshot } from "./types";

export type AiAction = "hold" | "buy" | "swap" | "arb";
export type AiCandidateKind = "buy" | "swap" | "arb" | "other" | "preview";

/** Which judgment (if any) turned an otherwise eligible candidate into HOLD. */
export type AiBlockedBy = "trade" | "toxicity" | "regime";
export type AiSizeBucket = "quarter" | "half" | "full";

export interface AiProposal {
  action: AiAction;
  params: Record<string, string>;
  confidence: number;
  /** qid of the weakest judgment that produced `confidence`. */
  weakest: string;
  answers: JevAnswers;
  rationale: string;
  /** Time the answer arrived, not the time of the market data it judged. */
  fetchedAt: number;
  /** Source market snapshot time. Required for live CONTROL freshness checks. */
  snapshotFetchedAt?: string;
  /** Request start time, used to reject unexpectedly delayed responses. */
  requestedAt?: number;
  /** Model identifier returned by TypeSafe, retained for auditability. */
  model?: string;
  /** Deterministic candidate this judgement was restricted to. */
  candidateKind?: AiCandidateKind;
  /** Exact deterministic route candidate identity, not a model-generated value. */
  candidateKey?: string;
  /** Code-owned candidate details used for the dry-run UI and audit. */
  candidate?: AiCandidateSummary;
  /** P(yes) of the trade_decision Noul. */
  pYes?: number;
  /** Confidence floor in force when this proposal was parsed. */
  floor?: number;
  /** toxicity Noul, when Jev returned a usable one. */
  toxicity?: number;
  /** regime_fit Noul, when Jev returned a usable one. */
  regimeFit?: number;
  /** size_bucket Choice, when Jev returned a usable one. */
  sizeBucket?: AiSizeBucket;
  /** Set when a judgment forced HOLD. */
  blockedBy?: AiBlockedBy;
}

export interface AiCandidateSummary {
  kind: AiCandidateKind;
  key: string;
  /** Atomic round-trip intent; present only for arb candidates. */
  arbKind?: "volume" | "spread";
  tokenIn?: string;
  tokenInContract?: string;
  tokenOut?: string;
  tokenOutContract?: string;
  amountIn?: number;
  amountUsd?: number;
  expectedOut?: number;
  expectedNetEdgePct?: number;
  priceImpactPct?: number;
  liquidityUsd?: number;
  poolIds?: number[];
  hops?: number;
}

export interface AiProposalContext {
  snapshotFetchedAt: string;
  requestedAt: number;
  receivedAt: number;
  model: string;
  candidateKind: AiCandidateKind;
  candidateKey: string;
  candidate: AiCandidateSummary;
  allowedActions: readonly AiAction[];
  /**
   * Affirmative-probability floor for this run. Defaults to
   * AI_EXEC_CONFIDENCE_MIN. Callers derive it from the active risk preset
   * (see jevConfidenceFloor); it is clamped to [0.5, 0.99] either way.
   */
  confidenceFloor?: number;
}

/**
 * Default minimum affirmative probability for an AI proposal to become an
 * execution candidate in CONTROL. It is a filter, not a claim of calibrated
 * 75% real-world accuracy; calibration must be measured against outcomes.
 */
export const AI_EXEC_CONFIDENCE_MIN = 0.75;
export const AI_PROPOSAL_MAX_AGE_MS = 120_000;
export const AI_RESPONSE_MAX_LATENCY_MS = 35_000;

/** toxicity at/above this vetoes the candidate outright. */
export const JEV_TOXICITY_BLOCK = 0.7;
/** toxicity at/above this (but under the veto) caps buy/swap size. */
export const JEV_TOXICITY_CAUTION = 0.5;
/** regime_fit below this vetoes the candidate (an extreme misfit). */
export const JEV_REGIME_MISFIT_BLOCK = 0.15;
/** regime_fit below this (but above the veto) halves buy/swap size. */
export const JEV_REGIME_MISFIT_CAP = 0.4;

/** Size caps, as fractions of the engine candidate. Never above 1. */
export const JEV_SIZE_FRACTION: Record<AiSizeBucket, number> = {
  quarter: 0.25,
  half: 0.5,
  full: 1,
};
export const JEV_MIN_SIZE_FRACTION = 0.25;

/** The independent questions Jev answers about one candidate. */
export const AI_QID = {
  tradeDecision: "trade_decision",
  sizeBucket: "size_bucket",
  toxicity: "toxicity",
  regimeFit: "regime_fit",
} as const;

/**
 * Jev floor for a risk preset, derived from the preset's own engine
 * confidence floor (BotRisk.minConfidence, percent) so presets and Jev can
 * never disagree about how selective to be:
 *
 *   Conservative (75)                    → 0.85
 *   Balanced (70) / Standard (65)        → 0.75
 *   WAX Micro Active (55) / High (45)    → 0.70
 *
 * The floor only filters Jev's answer. It never relaxes an engine gate.
 */
export function jevConfidenceFloor(minConfidencePct: number | undefined): number {
  if (typeof minConfidencePct !== "number" || !Number.isFinite(minConfidencePct)) {
    return AI_EXEC_CONFIDENCE_MIN;
  }
  if (minConfidencePct >= 75) return 0.85;
  if (minConfidencePct >= 65) return AI_EXEC_CONFIDENCE_MIN;
  return 0.7;
}

function clampFloor(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return AI_EXEC_CONFIDENCE_MIN;
  return Math.min(0.99, Math.max(0.5, value));
}

/** Clamp any size fraction into [0.25, 1]. Non-finite input is the safe 1 (no extra cap). */
export function clampSizeFraction(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(JEV_MIN_SIZE_FRACTION, value));
}

/**
 * The size cap Jev placed on a proposal, as a fraction in [0.25, 1]. Absent
 * or unparsable means no extra cap (1). A cap can only SHRINK the engine's
 * candidate — callers must use it as `engineAmount * fraction`.
 */
export function sizeFractionOf(proposal: Pick<AiProposal, "params"> | null | undefined): number {
  const raw = proposal?.params?.sizePct;
  if (raw == null) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return clampSizeFraction(n / 100);
}

/** One pool's decision-relevant features. Never a secret, never raw chain rows. */
export interface AiPoolFeature {
  id: number;
  /** "BASE/QUOTE" symbols as listed on the venue. */
  pair: string;
  /** "contractA/contractB" so same-symbol clones are distinguishable. */
  contracts: string;
  venue: string;
  feePct: number;
  tickSpacing: number;
  tvlUsd: number;
  volume24Usd: number;
  /** 24h change of the LEEF-side price; 0 where the venue does not report it. */
  change24: number;
  /** Fee APR proxy: 24h volume × fee × 365 / TVL, percent. */
  feeAprPct: number;
  /** True when either side is the official SAT token. */
  sat: boolean;
}

/** A cached token-screen result for one unknown token. */
export interface AiTokenRiskFeature {
  id: string;
  copycat: number;
  scam: number;
}

/** Terse market/account summary sent as Jev state. No secrets, keys or memos. */
export interface AiSnapshotSummary {
  waxUsd: number;
  leefUsd: number;
  waxPerLeef: number;
  /** USD mark of the bot's base token (LEEF, SAT, …). */
  baseUsd: number;
  /** USD mark of the bot's quote token (WAX, a stable, …). */
  quoteUsd: number;
  fetchedAt: string;
  base: string;
  quote: string;
  strategy: string;
  balances: Record<string, number>;
  positionUsd: number;
  positionAmount: number;
  positionEntryUsd: number;
  positionUnrealizedPct: number;
  positionHighUsd: number;
  positionMode: string | null;
  market: {
    quoteAgeMs: number;
    regime: string;
    volatilityPct: number;
    poolDislocationPct: number;
    dangerScore: number;
    dangerBand: string;
    deepestPoolUsd: number;
    recentEconomicFailures: number;
  };
  performance: {
    trades: number;
    wins: number;
    realizedUsd: number;
    tradesThisHour: number;
    startEquityUsd: number;
  };
  riskLimits: {
    maxPositionUsd: number;
    minNetEdgePct: number;
    maxImpactPct: number;
    maxQuoteAgeSec: number;
    /** The Jev floor for the active risk preset. */
    jevConfidenceFloor: number;
  };
  /** Deepest books across primary and aux venues, plus the SAT books. */
  topPools: AiPoolFeature[];
  /** The pools the candidate route actually crosses. */
  candidatePools: AiPoolFeature[];
  /** Fee-tier / depth economics of the candidate route. */
  candidateEconomics: {
    /** Candidate notional as a percent of the shallowest route pool's TVL. */
    sizeToLiquidityPct: number | null;
    /** Sum of the route's LP fee tiers, percent. */
    routeFeePct: number;
    /** Lowest fee APR among the route's pools, percent. */
    minPoolFeeAprPct: number | null;
    /** Shallowest route pool TVL, USD. */
    minPoolTvlUsd: number | null;
  };
  /** Contract-aware token inventory for the model's context and audit trail. */
  tokenUniverse: { symbol: string; contract: string }[];
  /**
   * Cached screen results for UNKNOWN tokens on the candidate. Known tokens
   * are never screened and an unavailable screen leaves this empty.
   */
  tokenRisk: AiTokenRiskFeature[];
  /** The deterministic engine candidate Jev is judging this cycle. */
  candidateKind: AiCandidateKind;
  candidateKey: string;
  candidate: AiCandidateSummary;
  /** Actions permitted for this exact candidate; the parser enforces this set. */
  allowedActions: AiAction[];
}

/** Structural bot slice — avoids importing the Zustand store into this module. */
export interface AiBotSlice {
  quote?: string;
  base?: string;
  strategy: string;
  position: {
    amountLeef: number;
    entryUsd: number;
    highUsd: number;
    mode: "paper" | "live";
  } | null;
  series?: { t: number; usd: number }[];
  risk?: {
    maxQuoteAgeSec: number;
    maxPositionUsd: number;
    minNetEdgePct: number;
    maxImpactPct: number;
    minConfidence?: number;
  };
  stats?: {
    trades: number;
    wins: number;
    realizedUsd: number;
    startEquityUsd: number;
  };
  decisions?: { kind: string; reason: string; t: string }[];
  tradesThisHour?: number;
}

/** Optional inputs the caller can add without widening the engine slice. */
export interface AiSummaryExtras {
  tokenRisk?: AiTokenRiskFeature[];
}

const SAT_ID = "SAT@sattoken1111";

const tokenKey = (t: { symbol: string; contract: string }): string =>
  `${t.symbol.toUpperCase()}@${t.contract.toLowerCase()}`;

/** Alcor fee tier → tick spacing (1%→200, 0.3%→60, 0.05%→10, 0.01%→1). */
export function tickSpacingForFee(fee: number): number {
  if (fee >= 10_000) return 200;
  if (fee >= 3_000) return 60;
  if (fee >= 500) return 10;
  return 1;
}

function feeAprOf(feePct: number, volume24Usd: number, tvlUsd: number): number {
  if (!(tvlUsd > 0) || !(volume24Usd > 0)) return 0;
  return (volume24Usd * (feePct / 100) * 365 * 100) / tvlUsd;
}

const round = (n: number, digits = 4): number =>
  Number.isFinite(n) ? Number(n.toFixed(digits)) : 0;

/**
 * Build compact context from the same market and risk primitives used by the
 * engine. The model sees measured inputs, not a parallel AI-created market
 * interpretation. Candidate token symbols are still resolved by the
 * contract-aware route optimizer before any execution.
 */
export function aiSummaryOf(
  snap: LeefSnapshot,
  b: AiBotSlice,
  balances: Record<string, number>,
  candidateKind: AiCandidateKind = "other",
  candidateKey = "none",
  candidateDetails: Omit<AiCandidateSummary, "kind" | "key"> = {},
  extras: AiSummaryExtras = {},
): AiSnapshotSummary {
  const quote = (b.quote || "WAX").toUpperCase();
  const base = (b.base || "LEEF").toUpperCase();
  const poolPricesUsd = snap.pools.map((p) => p.usdPerLeef ?? 0).filter((v) => v > 0);
  const regime = classifyRegime({ series: b.series ?? [], poolPricesUsd });
  const freshestAtMs = snapFreshAtMs(snap);
  const freshestAt = Number.isFinite(freshestAtMs)
    ? new Date(freshestAtMs).toISOString()
    : snap.fetchedAt;
  const quoteAgeMsRaw = Date.now() - freshestAtMs;
  const quoteAgeMs = Number.isFinite(quoteAgeMsRaw) ? Math.max(0, quoteAgeMsRaw) : 2_147_483_647;
  const recentEconomicFailures = (b.decisions ?? []).filter((d) => {
    const at = Date.parse(d.t);
    return d.kind === "error" && Number.isFinite(at) && Date.now() - at >= 0 &&
      Date.now() - at < 600_000 && /slippage|impact|liquidity|edge|price|market/i.test(d.reason);
  }).length;
  const deepestPoolUsd = Math.max(
    0,
    ...snap.pools.map((p) => p.tvlUsd),
    ...snap.aux.map((p) => p.tvlUsd),
  );
  const danger = dangerScore({
    quoteAgeMs,
    maxQuoteAgeMs: Math.max(15, b.risk?.maxQuoteAgeSec ?? 30) * 1000,
    volPct: regime.volPct,
    dislocationPct: regime.dislocationPct,
    liquidityUsd: deepestPoolUsd,
    recentFailures: recentEconomicFailures,
  });

  // Bound prompt size: the deepest pools across ALL venues, every pool on
  // the current candidate route, and the SAT books. Never ship the full
  // discovery universe to Jev.
  const candidatePoolIds = new Set(candidateDetails.poolIds ?? []);
  const features: AiPoolFeature[] = [];
  for (const p of snap.pools) {
    features.push({
      id: p.id,
      pair: `${p.leef.symbol}/${p.pair.symbol}`,
      contracts: `${p.leef.contract}/${p.pair.contract}`,
      venue: "alcor",
      feePct: p.feePct,
      tickSpacing: p.tickSpacing > 0 ? p.tickSpacing : tickSpacingForFee(p.fee),
      tvlUsd: round(p.tvlUsd, 2),
      volume24Usd: round(p.volume24Usd, 2),
      change24: round(p.change24, 2),
      feeAprPct: round(feeAprOf(p.feePct, p.volume24Usd, p.tvlUsd), 2),
      sat: tokenKey(p.leef) === SAT_ID || tokenKey(p.pair) === SAT_ID,
    });
  }
  for (const p of snap.aux) {
    features.push({
      id: p.id,
      pair: `${p.tokenA.symbol}/${p.tokenB.symbol}`,
      contracts: `${p.tokenA.contract}/${p.tokenB.contract}`,
      venue: p.venue ?? "alcor",
      feePct: p.feePct,
      tickSpacing: tickSpacingForFee(p.fee),
      tvlUsd: round(p.tvlUsd, 2),
      volume24Usd: round(p.volume24Usd, 2),
      change24: 0,
      feeAprPct: round(feeAprOf(p.feePct, p.volume24Usd, p.tvlUsd), 2),
      sat: tokenKey(p.tokenA) === SAT_ID || tokenKey(p.tokenB) === SAT_ID,
    });
  }
  const byDepth = (a: AiPoolFeature, c: AiPoolFeature): number => c.tvlUsd - a.tvlUsd;
  const featureById = new Map<number, AiPoolFeature>();
  for (const f of features) {
    // The same pool id can appear once per venue book; keep the deepest read.
    const prev = featureById.get(f.id);
    if (!prev || f.tvlUsd > prev.tvlUsd) featureById.set(f.id, f);
  }
  const ranked = [...featureById.values()].sort(byDepth);
  const candidatePools = (candidateDetails.poolIds ?? [])
    .map((id) => featureById.get(id))
    .filter((f): f is AiPoolFeature => !!f);
  const shown = new Map<number, AiPoolFeature>();
  for (const f of ranked.slice(0, 6)) shown.set(f.id, f);
  for (const f of ranked.filter((x) => x.sat && x.tvlUsd > 0).slice(0, 4)) shown.set(f.id, f);
  for (const f of candidatePools) shown.set(f.id, f);
  const topPools = [...shown.values()].sort(byDepth).slice(0, 14);

  const topPoolIds = new Set(
    [...snap.pools].sort((a, c) => c.tvlUsd - a.tvlUsd).slice(0, 10).map((p) => p.id),
  );
  const topAuxIds = new Set(snap.aux.slice(0, 10).map((p) => p.id));
  const tokenMap = new Map<string, { symbol: string; contract: string }>();
  for (const p of snap.pools) {
    if (!candidatePoolIds.has(p.id) && !topPoolIds.has(p.id)) continue;
    for (const token of [p.leef, p.pair]) {
      const symbol = token.symbol.toUpperCase();
      const contract = token.contract.toLowerCase();
      if (symbol && contract) tokenMap.set(symbol + "@" + contract, { symbol, contract });
    }
  }
  for (const p of snap.aux) {
    if (!candidatePoolIds.has(p.id) && !topAuxIds.has(p.id)) continue;
    for (const token of [p.tokenA, p.tokenB]) {
      const symbol = token.symbol.toUpperCase();
      const contract = token.contract.toLowerCase();
      if (symbol && contract) tokenMap.set(symbol + "@" + contract, { symbol, contract });
    }
  }
  const tokenUniverse = [...tokenMap.values()].sort((a, c) =>
    a.symbol.localeCompare(c.symbol) || a.contract.localeCompare(c.contract),
  );
  const allowedActions: AiAction[] =
    candidateKind === "buy"
      ? ["hold", "buy"]
      : candidateKind === "swap"
        ? ["hold", "swap"]
        : candidateKind === "arb"
          ? ["hold", "arb"]
          : candidateKind === "preview"
            ? ["hold", "buy"]
            : ["hold"];
  const uniqueContract = (symbol: string): string | undefined => {
    const matches = tokenUniverse.filter((t) => t.symbol === symbol);
    return matches.length === 1 ? matches[0]!.contract : undefined;
  };
  const resolvedCandidateDetails =
    candidateKind === "preview"
      ? {
          tokenIn: quote,
          tokenInContract: uniqueContract(quote),
          tokenOut: base,
          tokenOutContract: uniqueContract(base),
          amountIn: balances[quote] ?? 0,
          ...candidateDetails,
        }
      : candidateDetails;

  // Real USD marks for the bot's own base/quote tokens (not LEEF by default).
  const baseUsdRaw = base === "LEEF" && snap.leefUsd > 0 ? snap.leefUsd : usdPriceOf(base, snap);
  const baseUsd = baseUsdRaw > 0 ? baseUsdRaw : 0;
  const quoteUsdRaw = usdPriceOf(quote, snap);
  const quoteUsd = quoteUsdRaw > 0 ? quoteUsdRaw : 0;

  const position = b.position;
  const positionEntryUsd = position?.entryUsd ?? 0;
  const positionUnrealizedPct =
    positionEntryUsd > 0 && baseUsd > 0 ? (baseUsd / positionEntryUsd - 1) * 100 : 0;

  const routeTvls = candidatePools.map((f) => f.tvlUsd).filter((v) => v > 0);
  const minPoolTvlUsd = routeTvls.length ? Math.min(...routeTvls) : null;
  const amountUsd = resolvedCandidateDetails.amountUsd;
  const candidateEconomics: AiSnapshotSummary["candidateEconomics"] = {
    sizeToLiquidityPct:
      minPoolTvlUsd != null && typeof amountUsd === "number" && Number.isFinite(amountUsd) && amountUsd > 0
        ? round((amountUsd / minPoolTvlUsd) * 100, 3)
        : null,
    routeFeePct: round(candidatePools.reduce((s, f) => s + f.feePct, 0), 4),
    minPoolFeeAprPct: candidatePools.length ? Math.min(...candidatePools.map((f) => f.feeAprPct)) : null,
    minPoolTvlUsd,
  };

  return {
    waxUsd: snap.waxUsd,
    leefUsd: snap.leefUsd,
    waxPerLeef: snap.waxPerLeef,
    baseUsd,
    quoteUsd,
    fetchedAt: freshestAt,
    base,
    quote,
    strategy: b.strategy,
    balances: Object.fromEntries(
      Object.entries(balances).map(([s, n]) => [s, Number(n.toPrecision(6))]),
    ),
    positionUsd: position ? position.amountLeef * baseUsd : 0,
    positionAmount: position?.amountLeef ?? 0,
    positionEntryUsd,
    positionUnrealizedPct,
    positionHighUsd: position?.highUsd ?? 0,
    positionMode: position?.mode ?? null,
    market: {
      quoteAgeMs,
      regime: regime.regime,
      volatilityPct: regime.volPct,
      poolDislocationPct: regime.dislocationPct,
      dangerScore: danger.score,
      dangerBand: danger.band,
      deepestPoolUsd,
      recentEconomicFailures,
    },
    performance: {
      trades: b.stats?.trades ?? 0,
      wins: b.stats?.wins ?? 0,
      realizedUsd: b.stats?.realizedUsd ?? 0,
      tradesThisHour: b.tradesThisHour ?? 0,
      startEquityUsd: b.stats?.startEquityUsd ?? 0,
    },
    riskLimits: {
      maxPositionUsd: b.risk?.maxPositionUsd ?? 0,
      minNetEdgePct: b.risk?.minNetEdgePct ?? 0,
      maxImpactPct: b.risk?.maxImpactPct ?? 0,
      maxQuoteAgeSec: b.risk?.maxQuoteAgeSec ?? 30,
      jevConfidenceFloor: jevConfidenceFloor(b.risk?.minConfidence),
    },
    topPools,
    candidatePools,
    candidateEconomics,
    tokenUniverse,
    tokenRisk: extras.tokenRisk ?? [],
    candidateKind,
    candidateKey,
    candidate: { kind: candidateKind, key: candidateKey, ...resolvedCandidateDetails },
    allowedActions,
  };
}

/**
 * One request, speculative fan-out: each question is independent and
 * structured. The model chooses only from actions the current loop can
 * actually execute; unsupported rebalancing/cancel actions are not offered.
 * The size question is omitted for atomic arb, which is accept/reject only.
 */
export function buildAiQuestions(summary: AiSnapshotSummary): Record<string, JevQuestion> {
  const action = summary.candidateKind === "preview"
    ? "buy"
    : summary.candidateKind;
  const hasOneExecutableAction =
    (action === "buy" || action === "swap" || action === "arb") &&
    summary.allowedActions.filter((a) => a !== "hold").length === 1 &&
    summary.allowedActions.includes(action);

  const actionDescription = action === "arb"
    ? "the exact atomic quote→base→quote arbitrage"
    : action === "swap"
      ? "the exact inventory swap"
      : "the exact directional buy";

  const questions: Record<string, JevQuestion> = {
    [AI_QID.tradeDecision]: {
      type: "noul",
      instructions:
        "Return YES only if the exact candidate in state.candidate should execute NOW. " +
        "Return NO if its expected net result after LP/platform fees, price impact, liquidity, " +
        "route complexity, pool concentration, market regime, price freshness, wallet/position " +
        "limits or recent execution evidence makes it unattractive or unsafe. " +
        "Use state.candidatePools and state.candidateEconomics for the fee tier, depth, fee APR " +
        "and size-to-liquidity of the pools the route crosses; state.topPools shows the wider book " +
        "across venues. " +
        "This is a WAX micro-liquidity market: small positive net opportunities can be valid; " +
        "do not apply large-chain volume/liquidity assumptions. But never approve a route whose " +
        "economics are negative merely to print volume. Judge only this one code-generated candidate. " +
        `The only allowed candidate action is ${hasOneExecutableAction ? action : "none"} (${actionDescription}). ` +
        "Do not invent trades, change token contracts, resize the amount, select different pools, " +
        "change route hops, or sign anything. Missing, stale, contradictory or incomplete evidence means NO. " +
        "The deterministic engine and exact venue/risk gates remain authoritative.",
      criteria: {
        true: "YES — this exact candidate is worth attempting on its current evidence and bounded economics.",
        false: "NO — reject this candidate; do not trade this cycle.",
      },
    },
    [AI_QID.toxicity]: {
      type: "noul",
      instructions:
        "Return YES if the exact candidate in state.candidate touches a token or pool that looks " +
        "toxic: a copycat or impersonation of a well-known WAX token (a token is identified by " +
        "symbol AND contract), a likely honeypot or rug pattern, or a pool whose liquidity is so " +
        "thin or one-sided that a fill would mostly pay the pool's adverse selection. " +
        "Use state.tokenRisk (cached screen results for unknown tokens; empty means none were " +
        "flagged or the screen was unavailable), state.candidatePools and state.candidateEconomics. " +
        "The official SAT token is SAT on contract sattoken1111, LEEF is on leefmaincorp, WAX is on " +
        "eosio.token; the same symbol on any other contract is a copycat. Ordinary small " +
        "game or community tokens on their own contracts are not toxic by default.",
      criteria: {
        true: "YES — the candidate touches a likely copycat, scam, honeypot or toxic pool.",
        false: "NO — no meaningful toxicity signal on this candidate.",
      },
    },
    [AI_QID.regimeFit]: {
      type: "noul",
      instructions:
        "Return YES if this kind of candidate (directional buy, inventory swap or atomic arbitrage, " +
        "see state.candidate.kind and state.strategy) suits the market regime in state.market. " +
        "Range-bound and low-volatility regimes suit grid, mean-reversion and small directional " +
        "entries; a down-trend does not suit a new directional buy; pool dislocation and high " +
        "volatility suit atomic arbitrage with tight impact limits. Judge only the fit of this " +
        "candidate type to the regime, not the candidate's economics.",
      criteria: {
        true: "YES — this candidate type suits the current market regime.",
        false: "NO — this candidate type is a poor fit for the current regime.",
      },
    },
  };

  if (action === "buy" || action === "swap") {
    questions[AI_QID.sizeBucket] = {
      type: "choice",
      instructions:
        "Pick the largest share of the engine's candidate size that is prudent right now, given " +
        "state.candidateEconomics.sizeToLiquidityPct, the route's depth and fee APR, the market " +
        "regime, danger band and the open position in state. This is only a CAP on the " +
        "amount in state.candidate.amountIn: it can shrink the trade, never enlarge it. " +
        "When unsure, choose full — the deterministic gates enforce size, impact and min-out anyway.",
      criteria: {
        quarter: "Take 25% of the candidate size — thin book, high impact share or elevated danger.",
        half: "Take 50% of the candidate size — decent depth with some concentration or regime risk.",
        full: "Take 100% of the candidate size — depth, impact and regime all comfortable.",
      },
    };
  }
  return questions;
}

export function buildAiCandidateKey(
  strategy: string,
  kind: AiCandidateKind,
  candidate: Omit<AiCandidateSummary, "kind" | "key">,
  routeSignature: string,
): string {
  const finite = (value: number | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const token = (value: string | undefined, upper = false): string | null => {
    if (typeof value !== "string" || value.trim().length === 0) return null;
    return upper ? value.trim().toUpperCase() : value.trim().toLowerCase();
  };
  const fingerprint = [
    "jev-candidate-v1",
    strategy,
    kind,
    token(candidate.tokenIn, true),
    token(candidate.tokenInContract),
    token(candidate.tokenOut, true),
    token(candidate.tokenOutContract),
    candidate.arbKind ?? null,
    finite(candidate.amountIn),
    finite(candidate.amountUsd),
    finite(candidate.expectedOut),
    finite(candidate.expectedNetEdgePct),
    finite(candidate.priceImpactPct),
    finite(candidate.liquidityUsd),
    Array.isArray(candidate.poolIds) ? candidate.poolIds : [],
    finite(candidate.hops),
    routeSignature,
  ];
  return JSON.stringify(fingerprint);
}

/** A Noul's P(yes) in [0, 1], or null when absent or malformed. */
function noulOf(answers: JevAnswers, qid: string): number | null {
  const a = answers[qid];
  if (!a || typeof a.type !== "string" || a.type.trim().toLowerCase() !== "noul") return null;
  // The canonical gateway field is noul (P(true)); accept the equivalent
  // boolean probability map used by some TypeSafe response adapters.
  const mapped = a.probabilities?.true ?? a.probabilities?.yes ?? a.probabilities?.["1"];
  const noul = typeof a.noul === "number" ? a.noul : mapped;
  if (
    typeof noul !== "number" ||
    !Number.isFinite(noul) ||
    noul < 0 ||
    noul > 1
  ) return null;
  return noul;
}

/** A size_bucket Choice, or null when absent, malformed or not one of the three buckets. */
function sizeBucketOf(answers: JevAnswers): AiSizeBucket | null {
  const a = answers[AI_QID.sizeBucket];
  if (!a || typeof a.type !== "string" || a.type.trim().toLowerCase() !== "choice") return null;
  const choice = typeof a.choice === "string" ? a.choice.trim().toLowerCase() : "";
  return choice === "quarter" || choice === "half" || choice === "full" ? choice : null;
}

/**
 * Typed answers → a proposal. confidence = the confidence in the chosen
 * action. When context is supplied (all live call sites), action and
 * candidate identity are checked against the exact engine-generated
 * candidate; swap token details come from code-owned candidate data, never
 * from model-selected strings.
 *
 * Clamping: the size cap is always inside [0.25, 1]; toxicity and regime fit
 * can only veto or shrink; optional answers that are missing or malformed
 * are ignored (they never block and never enlarge).
 */
export function parseAiProposal(
  answers: JevAnswers,
  context?: AiProposalContext,
): AiProposal | null {
  if (!context || !answers || typeof answers !== "object") return null;

  const probabilityYes = noulOf(answers, AI_QID.tradeDecision);
  if (probabilityYes == null) return null;

  // One candidate, one allowed action. Jev cannot select an action, size,
  // route or token pair; it only approves/rejects the deterministic candidate.
  const candidate = context.candidate;
  const action: AiAction = context.candidateKind === "preview" || context.candidateKind === "buy"
    ? "buy"
    : context.candidateKind === "swap"
      ? "swap"
      : context.candidateKind === "arb"
        ? "arb"
        : "hold";
  const allowed = context.allowedActions.filter((item) => item !== "hold");
  if (
    (action !== "buy" && action !== "swap" && action !== "arb") ||
    allowed.length !== 1 ||
    allowed[0] !== action ||
    candidate.kind !== context.candidateKind ||
    candidate.key !== context.candidateKey
  ) return null;

  const finitePositive = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0;
  const tokenIn = candidate.tokenIn;
  const tokenInContract = candidate.tokenInContract;
  const tokenOut = candidate.tokenOut;
  const tokenOutContract = candidate.tokenOutContract;
  const poolIds = candidate.poolIds;
  const hops = candidate.hops;
  if (
    typeof tokenIn !== "string" || !tokenIn.trim() ||
    typeof tokenInContract !== "string" || !tokenInContract.trim() ||
    typeof tokenOut !== "string" || !tokenOut.trim() ||
    typeof tokenOutContract !== "string" || !tokenOutContract.trim() ||
    !Array.isArray(poolIds) || poolIds.length === 0 ||
    !poolIds.every((id) => Number.isInteger(id) && id >= 0) ||
    typeof hops !== "number" || !Number.isInteger(hops) || hops <= 0 ||
    !finitePositive(candidate.amountIn) || !finitePositive(candidate.expectedOut)
  ) return null;

  if (action === "arb") {
    if (
      (candidate.arbKind !== "volume" && candidate.arbKind !== "spread") ||
      tokenIn.toUpperCase() !== tokenOut.toUpperCase() ||
      tokenInContract.toLowerCase() !== tokenOutContract.toLowerCase() ||
      poolIds.length < 2 ||
      hops < 2
    ) return null;
  } else if (
    tokenIn.toUpperCase() === tokenOut.toUpperCase() ||
    tokenInContract.toLowerCase() === tokenOutContract.toLowerCase()
  ) {
    return null;
  }

  const floor = clampFloor(context.confidenceFloor);
  const toxicity = noulOf(answers, AI_QID.toxicity);
  const regimeFit = noulOf(answers, AI_QID.regimeFit);
  const bucket = action === "arb" ? null : sizeBucketOf(answers);

  // Which judgment (if any) forces HOLD. A trade NO / sub-floor answer
  // wins; otherwise a toxicity or extreme regime-misfit veto.
  let blockedBy: AiBlockedBy | undefined;
  if (probabilityYes < floor) blockedBy = "trade";
  else if (toxicity != null && toxicity >= JEV_TOXICITY_BLOCK) blockedBy = "toxicity";
  else if (regimeFit != null && regimeFit < JEV_REGIME_MISFIT_BLOCK) blockedBy = "regime";

  // Size cap: the tightest of the bucket, the toxicity caution band and the
  // regime-misfit band, always inside [0.25, 1]. Arb has no size to cap.
  let fraction = bucket ? JEV_SIZE_FRACTION[bucket] : 1;
  if (!blockedBy && action !== "arb") {
    if (toxicity != null && toxicity >= JEV_TOXICITY_CAUTION) {
      fraction = Math.min(fraction, JEV_SIZE_FRACTION.quarter);
    }
    if (regimeFit != null && regimeFit < JEV_REGIME_MISFIT_CAP) {
      fraction = Math.min(fraction, JEV_SIZE_FRACTION.half);
    }
  }
  fraction = clampSizeFraction(fraction);

  const selectedAction: AiAction = blockedBy ? "hold" : action;
  const weakest =
    blockedBy === "toxicity"
      ? AI_QID.toxicity
      : blockedBy === "regime"
        ? AI_QID.regimeFit
        : AI_QID.tradeDecision;
  const confidence =
    blockedBy === "toxicity"
      ? (toxicity as number)
      : blockedBy === "regime"
        ? 1 - (regimeFit as number)
        : blockedBy === "trade"
          ? 1 - probabilityYes
          : probabilityYes;

  const rationale = [
    `trade=${blockedBy === "trade" ? "no" : "yes"} p=${probabilityYes.toFixed(2)}`,
    ...(toxicity != null ? [`toxicity=${toxicity.toFixed(2)}`] : []),
    ...(regimeFit != null ? [`regimeFit=${regimeFit.toFixed(2)}`] : []),
    ...(blockedBy && blockedBy !== "trade" ? [`vetoed by ${blockedBy}`] : []),
    `${action} ${tokenIn}@${tokenInContract}→${tokenOut}@${tokenOutContract}`,
    `pools=${poolIds.join(",")}`,
    `netEdge=${typeof candidate.expectedNetEdgePct === "number" ? candidate.expectedNetEdgePct.toFixed(3) + "%" : "not supplied"}`,
  ];

  const params: Record<string, string> = {};
  if (action === "swap") {
    params.tokenIn = tokenIn;
    params.tokenOut = tokenOut;
  }
  // Only record a cap when it actually shrinks the candidate.
  if (!blockedBy && action !== "arb" && fraction < 1) {
    params.sizePct = String(Math.round(fraction * 100));
  }

  return {
    action: selectedAction,
    params,
    confidence,
    weakest,
    answers,
    rationale: rationale.join(" · "),
    fetchedAt: context.receivedAt,
    snapshotFetchedAt: context.snapshotFetchedAt,
    requestedAt: context.requestedAt,
    model: context.model,
    candidateKind: context.candidateKind,
    candidateKey: context.candidateKey,
    candidate,
    pYes: probabilityYes,
    floor,
    ...(toxicity != null ? { toxicity } : {}),
    ...(regimeFit != null ? { regimeFit } : {}),
    ...(bucket ? { sizeBucket: bucket } : {}),
    ...(blockedBy ? { blockedBy } : {}),
  };
}

/**
 * Plain-language "why Jev chose this" line for the decision log and desk.
 * Deterministic: it only renders the typed answers, no model call.
 */
export function describeJevDecision(proposal: AiProposal): string {
  const c = proposal.candidate;
  const pair = c?.tokenIn && c?.tokenOut
    ? c.tokenIn === c.tokenOut ? `${c.tokenIn} atomic round trip` : `${c.tokenIn}→${c.tokenOut}`
    : "candidate";
  const pools = c?.poolIds?.length ? ` via pool${c.poolIds.length > 1 ? "s" : ""} ${c.poolIds.join(", ")}` : "";
  const kind = proposal.candidateKind ?? "candidate";
  const head = `${kind} ${pair}${pools}`;
  const p = proposal.pYes != null ? `p(yes) ${proposal.pYes.toFixed(2)}` : "";
  const floor = proposal.floor != null ? `floor ${proposal.floor.toFixed(2)}` : "";
  const tox = proposal.toxicity != null ? `toxicity ${proposal.toxicity.toFixed(2)}` : "";
  const fit = proposal.regimeFit != null ? `regime fit ${proposal.regimeFit.toFixed(2)}` : "";
  const detail = [p, floor, tox, fit].filter(Boolean).join(" · ");
  if (proposal.blockedBy === "trade") {
    return `Jev rejected ${head} — p(yes) is under the ${proposal.floor?.toFixed(2) ?? AI_EXEC_CONFIDENCE_MIN.toFixed(2)} floor${detail ? ` (${detail})` : ""}`;
  }
  if (proposal.blockedBy === "toxicity") {
    return `Jev rejected ${head} — toxicity at or above ${JEV_TOXICITY_BLOCK.toFixed(2)}${detail ? ` (${detail})` : ""}`;
  }
  if (proposal.blockedBy === "regime") {
    return `Jev rejected ${head} — poor fit for the current market regime${detail ? ` (${detail})` : ""}`;
  }
  const size = `size ${Math.round(sizeFractionOf(proposal) * 100)}%`;
  return `Jev accepted ${head}${detail ? ` · ${detail}` : ""} · ${size}`;
}

/**
 * A live proposal must refer to a recent source snapshot, have arrived after
 * its request began, and have completed within the proxy's bounded timeout.
 * Missing metadata fails closed; old cached/dry-run proposals cannot trade.
 */
export function isAiProposalFresh(
  proposal: AiProposal | null | undefined,
  currentSnapshotFetchedAt: string,
  now: number = Date.now(),
  maxAgeMs: number = AI_PROPOSAL_MAX_AGE_MS,
): boolean {
  if (!proposal || !proposal.snapshotFetchedAt || !proposal.model || !proposal.candidateKind || !proposal.candidateKey) return false;
  const sourceAt = Date.parse(proposal.snapshotFetchedAt);
  const currentAt = Date.parse(currentSnapshotFetchedAt);
  if (!Number.isFinite(sourceAt) || !Number.isFinite(currentAt)) return false;
  if (sourceAt > now || currentAt > now || currentAt < sourceAt - 5_000) return false;
  if (now - sourceAt > maxAgeMs || currentAt - sourceAt > maxAgeMs) return false;
  if (!Number.isFinite(proposal.fetchedAt) || proposal.fetchedAt > now) return false;
  if (now - proposal.fetchedAt > maxAgeMs) return false;
  if (
    proposal.requestedAt == null ||
    !Number.isFinite(proposal.requestedAt) ||
    proposal.requestedAt > proposal.fetchedAt ||
    proposal.fetchedAt - proposal.requestedAt > AI_RESPONSE_MAX_LATENCY_MS
  ) return false;
  return true;
}
