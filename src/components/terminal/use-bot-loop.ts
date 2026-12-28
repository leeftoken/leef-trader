import {
  adaptiveCooldownSec,
  evaluateBot,
  findBestArb,
  type ArbPlan,
  type Decision,
  type Position,
} from "@/lib/leef/bot-engine";
import { realizedVolPerSec, usdPriceOf } from "@/lib/leef/cost-model";
import { optimizeEntrySize } from "@/lib/leef/net-edge";
import { markDeadOpportunity, opportunityFingerprint } from "@/lib/leef/opportunity";
import { fmtNum } from "@/lib/leef/format";
import { fetchAlcorRouteCached, verifyExecutableRoute } from "@/lib/leef/quote-verify";
import { isEconomicFailureReason } from "@/lib/wallet/trade-error";
import { rejectionKey, RETRY_STORM_LIMIT } from "@/lib/leef/retry-storm";
import { verifyGrowthExact } from "@/lib/leef/growth-engine";
import { exactEntryVerdict, exactSwapVerdict } from "@/lib/leef/exact-gate";
import { MIN_PROFIT_ARB_NET_PCT, recoveredFillPnlUsd, validateArbQuote } from "@/lib/leef/arb-guard";
import { exceedsMaxPositionUsd, usdToTokenBounds } from "@/lib/leef/risk-usd";
import { lastSnapshotTimings } from "@/lib/leef/snapshot";
import {
  bestExecutionRoute,
  rankExecutionRoutesPreferLeef,
  routeSignature,
} from "@/lib/leef/route-optimizer";
import {
  executionForRecovery,
  liveExecutionOutcomeMatchesChain,
  journal,
  journalAll,
  settleUnknownExecution,
  journalFixture,
  setJournalCycleId,
  type MarketFixture,
} from "@/lib/leef/journal";
import { ensureUnknownExecutionJournal } from "@/lib/wallet/recovery-journal";
import {
  bootLearningFromJournal,
  evaluateDueCounterfactuals,
  learnedSizeCeilingMult,
  learnedSlippageOverride,
  learningBooted,
  measureDueSelfImpact,
  poolSpotUsd,
  refreshProposals,
  registerCounterfactual,
  registerSelfImpact,
  CF_HORIZON_MS,
} from "@/lib/leef/learning-store";
import { classifyRegime, dangerScore } from "@/lib/leef/regime";
import { maybeAutoReview } from "@/lib/leef/ai-review";
import {
  buildAiCandidateKey,
  aiSummaryOf,
  buildAiQuestions,
  jevConfidenceFloor,
  parseAiProposal,
  sizeFractionOf,
  type AiCandidateKind,
  type AiCandidateSummary,
  type AiProposal,
} from "@/lib/leef/ai-executor";
import {
  JEV_WAIT_BUDGET_MS,
  awaitWithin,
  jevCache,
  resolveJevControl,
} from "@/lib/leef/jev-cache";
import { cachedTokenRisk, candidateScreenTokens, prefetchTokenRisk } from "@/lib/leef/jev-toxicity";
import { askJev, askJevDetailed } from "@/lib/leef/jev-client";
import { refreshExecutionState } from "@/lib/market/execution-state";
import { swapFlow } from "@/lib/market/swap-flow";
import { buildBotVolumeContext } from "@/lib/market/volume-context";
import { governTrade, portfolioState } from "@/lib/market/portfolio-governor";
import { snapFreshAtMs, type LeefSnapshot, type SwapRoute } from "@/lib/leef/types";
import { parseAssetAmount, type AlcorRouteQuote } from "@/lib/wallet/alcor-route";
import { waxResourceBlock } from "@/lib/wallet/chain";
import { arbFloorViolation, memoMinOutSum } from "@/lib/wallet/policy";
import { assetDelta, matchesExactDebit, reconcileTransfersLater, waitForTransaction } from "@/lib/wallet/reconcile";
import { assessUnknownExecution } from "@/lib/wallet/recovery";
import { autoClearExpiredAbsent, expiryWindowClosed } from "@/lib/wallet/expiry-recovery";
import { signAndPushArb, signAndPushSwap } from "@/lib/wallet/sign";
import {
  abortSigning,
  beginSigning,
  emptyTimings,
  liveCapitalBlocked,
  markBroadcast,
  markConfirmed,
  markFailed,
  markUnknown,
  markTradeStateApplied,
  pendingTxid,
  tradeAccount,
  tradePhase,
  tradeIntent as persistedTradeIntent,
  type BotTradeIntent,
  recordCycleTimings,
  unknownBlockReason,
} from "@/lib/wallet/trade-cycle";
import { classifyTradeError, toastTitleFor } from "@/lib/wallet/trade-error";
import { platformFeeOn } from "@/lib/leef/platform-fee";
import { metaOf } from "@/lib/wallet/tokens";
import { useBot } from "@/store/bot";
import { clampSyncSec, DEFAULT_SYNC_SEC, useTerminal } from "@/store/terminal";
import { usePortfolio } from "@/store/portfolio";
import { useWallet } from "@/store/wallet";
import { toast } from "@/hooks/useToast";
import { lastFetchTiming } from "@/lib/fetchJson";

/* ------------------------------------------------------------------ */
/* Jev (System One) AI seam — propose only; the gauntlet decides       */
/* ------------------------------------------------------------------ */

/** Min gap between Jev polls (one request, speculative fan-out). */
const AI_POLL_MS = 45_000;
let aiPollInFlight = false;
let aiLastPollAt = 0;

/**
 * Background Jev poll. "off" = zero calls (this never fires). The proposal
 * lands in the terminal store for the AI desk; the control seam reads it.
 * Never throws — Jev is advisory infrastructure, not liveness-critical.
 */
function maybeKickAiPoll(
  snap: LeefSnapshot,
  b: ReturnType<typeof useBot.getState>,
  balances: Record<string, number>,
  mode: "paper" | "live",
  candidateKind: AiCandidateKind,
  candidateKey: string,
  candidateDetails: Omit<AiCandidateSummary, "kind" | "key">,
): void {
  if (import.meta.env.MODE === "test") return;
  const terminal = useTerminal.getState();
  const aiMode = terminal.aiControl;
  if (aiMode === "off") return;
  // CONTROL has its own awaited, candidate-specific request below. The
  // 45-second background cadence is only for non-blocking SUGGEST mode.
  if (aiMode === "control") {
    if (candidateKind === "other") {
      terminal.setAiProposal(null);
      aiLastPollAt = 0;
    }
    return;
  }
  if (candidateKind === "other") {
    terminal.setAiProposal(null);
    return;
  }
  if (snap.source !== "live") return;
  const now = Date.now();
  if (aiPollInFlight || now - aiLastPollAt < AI_POLL_MS) return;
  aiPollInFlight = true;
  aiLastPollAt = now;
  // Cached token screen only: SUGGEST never waits on it. The prefetch warms
  // the cache for the next poll (and for CONTROL).
  const screenTokens = candidateScreenTokens({ kind: candidateKind, key: candidateKey, ...candidateDetails });
  void prefetchTokenRisk(screenTokens);
  const summary = aiSummaryOf(snap, b, balances, candidateKind, candidateKey, candidateDetails, {
    tokenRisk: cachedTokenRisk(screenTokens),
  });
  const requestedAt = Date.now();
  void (async () => {
    try {
      const res = await askJev(summary, buildAiQuestions(summary));
      const receivedAt = Date.now();
      const proposal = res
        ? parseAiProposal(res.answers, {
            confidenceFloor: summary.riskLimits.jevConfidenceFloor,
            snapshotFetchedAt: summary.fetchedAt,
            requestedAt,
            receivedAt,
            model: res.model,
            candidateKind: summary.candidateKind,
            candidateKey: summary.candidateKey,
            candidate: summary.candidate,
            allowedActions: summary.allowedActions,
          })
        : null;
      useTerminal.getState().setAiProposal(proposal);
      // Warm the verdict cache so a later CONTROL cycle for the same trade can
      // answer instantly (stale-while-revalidate).
      jevCache.put(proposal, receivedAt);
      if (proposal) {
        journal({
          kind: "ai",
          aiSource: "jev",
          aiModel: proposal.model,
          aiSnapshotAt: proposal.snapshotFetchedAt,
          decision: proposal.action,
          strategy: b.strategy,
          mode,
          reason: `jev proposal ${proposal.action} · model=${proposal.model} · confidence=${proposal.confidence.toFixed(2)} · snapshot=${proposal.snapshotFetchedAt}`,
          latencyMs: receivedAt - requestedAt,
          confidence: proposal.confidence,
          regime: summary.market.regime,
          volPct: summary.market.volatilityPct,
          dangerScore: summary.market.dangerScore,
          leefUsd: summary.leefUsd,
          waxUsd: summary.waxUsd,
        });
      } else {
        journal({
          kind: "ai",
          reason: "jev proposal unavailable or rejected · no control action",
          latencyMs: receivedAt - requestedAt,
        });
      }
    } finally {
      aiPollInFlight = false;
    }
  })();
}

type AiControlRequestResult = { proposal: AiProposal | null; error: string | null };

/**
 * CONTROL asks Jev about this exact deterministic candidate during this
 * trading cycle. The cycle waits for the answer for at most
 * JEV_WAIT_BUDGET_MS at its execution gate (see resolveJevControl); this
 * request keeps running past the budget and still warms the verdict cache.
 * It never rejects: every failure resolves to `{ proposal: null, error }`,
 * which the gate treats as "no usable answer" (fail-open to the engine).
 */
async function requestAiControlProposal(
  snap: LeefSnapshot,
  b: ReturnType<typeof useBot.getState>,
  balances: Record<string, number>,
  mode: "paper" | "live",
  candidateKind: AiCandidateKind,
  candidateKey: string,
  candidateDetails: Omit<AiCandidateSummary, "kind" | "key">,
): Promise<AiControlRequestResult> {
  if (import.meta.env.MODE === "test") {
    return { proposal: null, error: "Jev requests are disabled in tests" };
  }
  if (snap.source !== "live") {
    return { proposal: null, error: "CONTROL requires a live market snapshot" };
  }

  // Screen unknown tokens first, but never for more than a fraction of the
  // wait budget. Known tokens (LEEF, WAX, SAT, stables...) skip it entirely.
  const screenTokens = candidateScreenTokens({ kind: candidateKind, key: candidateKey, ...candidateDetails });
  await awaitWithin(prefetchTokenRisk(screenTokens), 600);
  const summary = aiSummaryOf(snap, b, balances, candidateKind, candidateKey, candidateDetails, {
    tokenRisk: cachedTokenRisk(screenTokens),
  });
  const requestedAt = Date.now();
  try {
    const result = await askJevDetailed(summary, buildAiQuestions(summary));
    const receivedAt = Date.now();
    if (!result.ok) {
      const error = `${result.code}: ${result.message}`;
      useTerminal.getState().setAiProposal(null);
      journal({
        kind: "ai",
        aiSource: "jev",
        reason: `Jev CONTROL request failed · ${error}`,
        latencyMs: receivedAt - requestedAt,
        strategy: b.strategy,
        mode,
        leefUsd: summary.leefUsd,
        waxUsd: summary.waxUsd,
      });
      return { proposal: null, error };
    }

    const proposal = parseAiProposal(result.answers, {
      confidenceFloor: summary.riskLimits.jevConfidenceFloor,
      snapshotFetchedAt: summary.fetchedAt,
      requestedAt,
      receivedAt,
      model: result.model,
      candidateKind: summary.candidateKind,
      candidateKey: summary.candidateKey,
      candidate: summary.candidate,
      allowedActions: summary.allowedActions,
    });
    // Remember every parsed answer (accept or reject) for the cache even if
    // the gate has already moved on — the next cycle for this trade reuses it.
    jevCache.put(proposal, receivedAt);
    if (!proposal) {
      const error = "Jev returned an answer that did not satisfy the candidate, safety or response-schema checks";
      useTerminal.getState().setAiProposal(null);
      journal({
        kind: "ai",
        aiSource: "jev",
        aiModel: result.model,
        reason: `Jev CONTROL response rejected · ${error}`,
        latencyMs: receivedAt - requestedAt,
        strategy: b.strategy,
        mode,
        leefUsd: summary.leefUsd,
        waxUsd: summary.waxUsd,
      });
      return { proposal: null, error };
    }

    const terminal = useTerminal.getState();
    if (terminal.aiControl !== "control") {
      terminal.setAiProposal(null);
      return { proposal: null, error: "CONTROL was switched off while Jev was responding" };
    }
    terminal.setAiProposal(proposal);
    journal({
      kind: "ai",
      aiSource: "jev",
      aiModel: proposal.model,
      aiSnapshotAt: proposal.snapshotFetchedAt,
      decision: proposal.action,
      strategy: b.strategy,
      mode,
      reason: `jev CONTROL proposal ${proposal.action} · provider=${result.provider ?? "primary/unknown"} · confidence=${proposal.confidence.toFixed(2)} · snapshot=${proposal.snapshotFetchedAt}${proposal.blockedBy ? ` · blockedBy=${proposal.blockedBy}` : ""}`,
      latencyMs: receivedAt - requestedAt,
      confidence: proposal.confidence,
      regime: summary.market.regime,
      volPct: summary.market.volatilityPct,
      dangerScore: summary.market.dangerScore,
      leefUsd: summary.leefUsd,
      waxUsd: summary.waxUsd,
    });
    return { proposal, error: null };
  } catch (err) {
    const error = err instanceof Error ? err.message : "Unexpected Jev request failure";
    useTerminal.getState().setAiProposal(null);
    journal({
      kind: "ai",
      aiSource: "jev",
      reason: `Jev CONTROL request failed · ${error}`,
      strategy: b.strategy,
      mode,
    });
    return { proposal: null, error };
  }
}

function equityUsdOf(balances: Record<string, number>, snap: LeefSnapshot): number {
  // Portfolio governor already canonicalizes balances and avoids double-counting
  // legacy aliases, so equity cannot merge two same-symbol contracts.
  return portfolioState(snap, balances).totalUsd;
}

/**
 * Replace the local constant-product quote with Alcor's CLMM route before
 * broadcast. The return leg's min-out must enforce the profit floor on-chain
 * — when the quoted output clears the floor but the slippage-guarded min-out
 * doesn't, the sell leg is re-quoted once with a tighter guard that still
 * clears it. (Slippage only moves minReceived, not the quoted output.)
 */
async function quoteArbPlan(
  plan: ArbPlan,
  account: string,
  slippagePct: number,
  minProfitPct: number,
): Promise<ArbPlan> {
  // Alcor token ids are "<symbol>-<contract>" — identity is contract-aware,
  // never the bare symbol (clone tokens must not borrow the real one's route).
  const quoteId = `${plan.quoteToken.symbol.toLowerCase()}-${plan.quoteToken.contract}`;
  const baseId = `${plan.baseToken.symbol.toLowerCase()}-${plan.baseToken.contract}`;
  const isProfitArb = minProfitPct >= 0;
  // Tight buy-leg slippage on profit arbs keeps leftover base dust <=0.25%.
  const buySlippage = isProfitArb ? Math.min(slippagePct, 0.25) : slippagePct;
  const buy = await fetchAlcorRouteCached({
    tokenInId: quoteId,
    tokenOutId: baseId,
    amount: plan.quoteIn,
    slippagePct: buySlippage,
    receiver: account,
  });
  const baseOut = parseAssetAmount(buy.output);
  if (!(baseOut > 0)) throw new Error(`Alcor returned no ${plan.baseToken.symbol} for the echo`);
  // Sell the buy's GUARANTEED min-received, not the quoted output — otherwise
  // a fill at the slippage floor leaves the wallet short and the atomic
  // transaction reverts.
  const baseGuaranteed = parseAssetAmount(buy.minReceived) || baseOut;

  const fetchSell = (slip: number) =>
    fetchAlcorRouteCached({
      tokenInId: baseId,
      tokenOutId: quoteId,
      amount: baseGuaranteed,
      slippagePct: slip,
      receiver: account,
    });

  let sell: AlcorRouteQuote = await fetchSell(slippagePct);
  let quoteOut = parseAssetAmount(sell.output);
  if (!(quoteOut > 0)) throw new Error(`Alcor returned no ${plan.quoteToken.symbol} for the echo`);

  const floorQuote = plan.quoteIn * (1 + minProfitPct / 100);
  const legsOf = (q: AlcorRouteQuote) =>
    q.swaps.map((s) => ({ input: s.input, memo: s.memo }));
  if (
    quoteOut >= floorQuote &&
    memoMinOutSum(legsOf(sell), account) < floorQuote
  ) {
    const slipMax = (1 - floorQuote / quoteOut) * 100;
    if (slipMax >= 0.05) {
      sell = await fetchSell(Math.min(slippagePct, slipMax * 0.9));
      quoteOut = parseAssetAmount(sell.output) || quoteOut;
    }
  }

  return {
    ...plan,
    baseMid: baseOut,
    quoteOut,
    profitPct: quoteOut / plan.quoteIn - 1,
    buyLegs: buy.swaps.map((s) => ({
      input: s.input,
      output: s.output,
      memo: s.memo,
      route: s.route,
    })),
    sellLegs: sell.swaps.map((s) => ({
      input: s.input,
      output: s.output,
      memo: s.memo,
      route: s.route,
    })),
    quotedBase: baseOut,
    quotedQuote: quoteOut,
  };
}

/**
 * Exact-quote gate attempts per tick: the winner plus bounded ranked
 * fallbacks. Each attempt is one venue quote (≤ 4s deadline) — 3 attempts
 * cap the added latency/API load while rescuing ticks where the constant-
 * product discovery model disagrees with the venue's CLMM math.
 */
const MAX_GATE_ATTEMPTS = 3;

/**
 * Candidate order for an exact-quote gate. The ranked list is rebuilt on
 * the refreshed execution book (never the stale discovery book) with the
 * LEEF near-tie preference applied — inside a near-tie band, all-Alcor
 * routes with ≤ 3 legs come first (whole-route venue-verifiable via ONE
 * swapRouter call; the venue caps maxHops at 3 server-side), then longer
 * all-Alcor routes, then fresh-model venues; economics still rule outside
 * the band. A route that no longer ranks (e.g. the governor resized it)
 * still gets its attempt first. Fallbacks that would move the market past
 * the risk cap are not candidates.
 */
function gateCandidates(
  book: LeefSnapshot,
  current: SwapRoute,
  amountIn: number,
  tokenIn: string,
  tokenOut: string,
  maxHops: number,
  maxImpactPct: number,
): SwapRoute[] {
  const ranked = rankExecutionRoutesPreferLeef(
    book.pools,
    book.aux,
    amountIn,
    tokenIn,
    tokenOut,
    maxHops,
  ).filter((r) => r.priceImpact * 100 <= maxImpactPct);
  const ordered = ranked.some((r) => r.id === current.id) ? ranked : [current, ...ranked];
  return ordered.slice(0, MAX_GATE_ATTEMPTS);
}

let lastHoldReason = "";
let holdStreak = 0;

/**
 * Repeated identical HOLD reasons spam the decision log every cycle while a
 * blocking condition persists (a dead book under the volume gate, a stale
 * price under the portfolio governor, …). The gate DECISION still happens
 * every cycle — only the decision-log surfacing is deduped: one entry per
 * identical reason per 5 minutes (same discipline as the swap-flow mismatch
 * journal). Reasons that CHANGE are always surfaced — the log stays truthful
 * about state transitions.
 */
export const HOLD_REASON_DEDUPE_MS = 5 * 60_000;
const holdReasonSurfacedAt = new Map<string, number>();

/**
 * True when a HOLD reason may be surfaced to the decision log NOW. An
 * identical, already-surfaced reason re-surfaces at most once per
 * HOLD_REASON_DEDUPE_MS; any new reason surfaces immediately.
 */
export function shouldSurfaceHold(reason: string, now: number = Date.now()): boolean {
  const last = holdReasonSurfacedAt.get(reason);
  if (last === undefined) {
    holdReasonSurfacedAt.set(reason, now);
    return true;
  }
  if (now - last < HOLD_REASON_DEDUPE_MS) return false;
  holdReasonSurfacedAt.set(reason, now);
  // Bound the map: dead reasons expire with the map, not the session.
  if (holdReasonSurfacedAt.size > 64) {
    const oldest = holdReasonSurfacedAt.keys().next().value;
    if (oldest !== undefined) holdReasonSurfacedAt.delete(oldest);
  }
  return true;
}

/** Test hook: clear the HOLD-reason dedupe map. */
export function resetHoldDedupe(): void {
  holdReasonSurfacedAt.clear();
  lastHoldReason = "";
  holdStreak = 0;
}

/**
 * Per-cycle market context for journal enrichment — computed lazily on the
 * first gate/execution of a cycle (never on HOLD-only paths), cached for the
 * cycle. Same regime/danger math the engine gates on.
 */
function makeCycleCtx(book: LeefSnapshot, series: { t: number; usd: number }[], maxQuoteAgeSec: number) {
  let cache: { regime: string; volPct: number; dangerScore: number } | null = null;
  return () => {
    if (cache) return cache;
    const r = classifyRegime({
      series,
      poolPricesUsd: book.pools.map((p) => p.usdPerLeef ?? 0).filter((v) => v > 0),
    });
    const d = dangerScore({
      quoteAgeMs: Math.max(0, Date.now() - Date.parse(book.fetchedAt)),
      maxQuoteAgeMs: Math.max(15, maxQuoteAgeSec) * 1000,
      volPct: r.volPct,
      dislocationPct: r.dislocationPct,
      liquidityUsd: Math.max(0, ...book.pools.map((p) => p.tvlUsd)),
    });
    cache = { regime: r.regime, volPct: r.volPct, dangerScore: d.score };
    return cache;
  };
}

/** Structured learning fields for a route journal entry. */
function routeJournalMeta(route: SwapRoute, amountIn: number, pxIn: number) {
  return {
    poolIds: route.poolIds,
    routeSig: routeSignature(route),
    hops: route.legs.length,
    venues: [...new Set(route.legs.map((l) => l.venue ?? "alcor"))],
    sizeUsd: amountIn * Math.max(0, pxIn),
  };
}

function routeIntentMeta(route: SwapRoute): Pick<BotTradeIntent, "poolIds" | "hops" | "venues"> {
  return {
    poolIds: [...route.poolIds],
    hops: route.legs.length,
    venues: [...new Set(route.legs.map((leg) => leg.venue ?? "alcor"))],
  };
}

/**
 * Release live capital only after the successful fill has updated bot state
 * and its unique confirmed execution row is durably present in the journal.
 * Any missing, duplicate or unsettled row keeps the matching txid locked.
 */
async function releaseBotCapitalAfterJournal(
  txid: string,
  action: BotTradeIntent["action"],
): Promise<boolean> {
  const rows = (await journalAll()).filter(
    (entry) =>
      entry.kind === "execution" &&
      entry.mode === "live" &&
      entry.txid === txid &&
      entry.action === action,
  );
  if (rows.length === 1 && rows[0]?.status === "confirmed") {
    markConfirmed(txid);
    return true;
  }

  // Do not synthesize a second row from the intent in the hot execution
  // path. A failed durability check remains locked and is handled by the
  // explicit UNKNOWN recovery path after the normal execution cycle ends.
  markUnknown(txid);
  return false;
}



/**
 * Capture a route-scoped market fixture (Phase 3 market memory): just the
 * pools on the candidate routes, the involved prices, and the market context
 * — ~1–2 KB, enough to replay the decision path later. A full-book snapshot
 * would be ~11 MB and is deliberately NOT what we store.
 */
function captureFixture(opts: {
  kind: MarketFixture["kind"];
  book: LeefSnapshot;
  strategy: string;
  mode: "paper" | "live";
  tokenIn: string;
  tokenOut: string;
  amountIn: number;
  routes: SwapRoute[];
  gate?: MarketFixture["gate"];
  reason: string;
  ctx?: { regime: string; volPct: number; dangerScore: number };
}): void {
  try {
    const wanted = new Set<number>();
    for (const r of opts.routes) for (const id of r.poolIds) wanted.add(id);
    const pools: MarketFixture["pools"] = [];
    for (const p of opts.book.pools) {
      if (!wanted.has(p.id)) continue;
      pools.push({
        id: p.id, venue: "alcor",
        aSym: p.leef.symbol, aContract: p.leef.contract, aQty: p.leef.quantity, aDec: p.leef.decimals,
        bSym: p.pair.symbol, bContract: p.pair.contract, bQty: p.pair.quantity, bDec: p.pair.decimals,
        feePct: p.feePct, tvlUsd: p.tvlUsd,
      });
    }
    for (const p of opts.book.aux) {
      if (!wanted.has(p.id)) continue;
      pools.push({
        id: p.id, venue: p.venue ?? "alcor",
        aSym: p.tokenA.symbol, aContract: p.tokenA.contract, aQty: p.tokenA.quantity, aDec: p.tokenA.decimals,
        bSym: p.tokenB.symbol, bContract: p.tokenB.contract, bQty: p.tokenB.quantity, bDec: p.tokenB.decimals,
        feePct: p.feePct, tvlUsd: p.tvlUsd,
      });
    }
    const prices: Record<string, number> = { WAX: opts.book.waxUsd, LEEF: opts.book.leefUsd };
    const pxIn = usdPriceOf(opts.tokenIn, opts.book);
    const pxOut = usdPriceOf(opts.tokenOut, opts.book);
    if (pxIn > 0) prices[opts.tokenIn.toUpperCase()] = pxIn;
    if (pxOut > 0) prices[opts.tokenOut.toUpperCase()] = pxOut;
    journalFixture({
      kind: opts.kind,
      cycleId: undefined, // stamped by the journal's cycle context
      strategy: opts.strategy,
      mode: opts.mode,
      tokenIn: opts.tokenIn,
      tokenOut: opts.tokenOut,
      amountIn: opts.amountIn,
      gate: opts.gate,
      candidates: opts.routes.slice(0, 4).map((r) => ({
        routeSig: routeSignature(r),
        poolIds: r.poolIds,
        amountOut: r.amountOut,
        pass: opts.gate?.pass,
        netPct: opts.gate?.netPct,
      })),
      pools,
      prices,
      waxUsd: opts.book.waxUsd,
      leefUsd: opts.book.leefUsd,
      regime: opts.ctx?.regime,
      volPct: opts.ctx?.volPct,
      dangerScore: opts.ctx?.dangerScore,
      reason: opts.reason.slice(0, 200),
    });
  } catch {
    /* fixtures never break trading */
  }
}

/**
 * Register a self-impact measurement after a confirmed live fill: the next
 * snapshot's pool spot is compared against this pre-trade spot. LEEF pools
 * and WAX-sided aux pools are measurable.
 */
function noteSelfImpact(
  book: LeefSnapshot,
  poolId: number | undefined,
  action: string,
  sizeUsd: number,
  tokenIn: string,
  tokenOut: string,
): void {
  if (poolId == null) return;
  const pre = poolSpotUsd(book.pools, book.aux, poolId, book.waxUsd);
  if (!(pre > 0)) return;
  registerSelfImpact({
    poolId,
    aux: !book.pools.some((p) => p.id === poolId),
    preSpotUsd: pre,
    preMarketUsd: book.leefUsd,
    sizeUsd,
    action,
    tokenIn,
    tokenOut,
    at: Date.now(),
  });
}
/** Set when the API rate-limits us — evaluations pause until then. */
let rateLimitedUntil = 0;
/** Evaluation mutex — paper fills and live quotes must not overlap. */
let cycleInFlight = false;

type UnknownRecoveryContext = {
  snapshot: LeefSnapshot;
  account: string;
  base: string;
  quote: string;
  strategy: ReturnType<typeof useBot.getState>["strategy"];
};

/** Resume only the account whose transaction was verified, and only when the user had left the bot running. */
export function resumeBotAfterVerifiedSettlement(account: string): boolean {
  const wallet = useWallet.getState();
  if (!account || wallet.account !== account || !wallet.canSign()) return false;
  return useBot.getState().resumeAfterVerifiedSettlement();
}

const unknownRecoveryInFlight = new Set<string>();

/**
 * A dropped/expired broadcast has no fill to reconcile: once its real expiry
 * (+ indexer buffer) has passed and independent indexers confirm it absent,
 * release the lock and let the bot carry on by itself. Read-only.
 */
export async function clearExpiredAbsentAndResume(txid: string, account: string): Promise<boolean> {
  const result = await autoClearExpiredAbsent(txid);
  if (!result.cleared) return false;
  const resumed = resumeBotAfterVerifiedSettlement(account);
  useBot.getState().setLastReason(
    `Transaction ${txid.slice(0, 10)}… expired without ever landing on-chain (absent on ${result.hosts.join(", ")}). Live capital lock cleared automatically; no fill was booked.${resumed ? " The previous bot session has resumed." : ""}`,
  );
  return true;
}

/**
 * Automatically finish a broadcast-unknown bot execution once history
 * indexers expose its exact transfer trace. This is read-only: it never
 * resubmits the swap. The lock is cleared only after the unique journal row,
 * idempotent position update, and evidence-journal settlement all succeed.
 */
function pollUnknown(txid: string, context: UnknownRecoveryContext): void {
  if (unknownRecoveryInFlight.has(txid)) return;
  unknownRecoveryInFlight.add(txid);
  void (async () => {
    try {
      const rec = await reconcileTransfersLater(txid, {
        attempts: 10,
        delayMs: 900,
        budgetMs: 15_000,
      });
      if (pendingTxid() !== txid) return;

      if (rec.status === "failed") {
        markFailed(txid);
        const resumed = resumeBotAfterVerifiedSettlement(context.account);
        useBot.getState().setLastReason(
          `Transaction ${txid.slice(0, 10)}… was independently confirmed failed on-chain; no fill was booked.${resumed ? " The previous bot session has resumed." : ""}`,
        );
        return;
      }

      if (rec.status !== "confirmed" || rec.transfers.length === 0) {
        if (expiryWindowClosed() && (await clearExpiredAbsentAndResume(txid, context.account))) return;
        if (pendingTxid() !== txid) return;
        markUnknown(txid);
        useBot.getState().setLastReason(
          `Transaction ${txid.slice(0, 10)}… is awaiting indexed transfer evidence. Automatic read-only recovery will retry; live capital remains locked.`,
        );
        return;
      }

      // The execution journal write follows this call site. Give that write
      // time to land, but never infer an execution record from chain activity.
      let entries = await journalAll();
      let matching = entries.filter(
        (entry) => entry.kind === "execution" && entry.mode === "live" && entry.txid === txid,
      );
      for (let attempt = 0; matching.length === 0 && attempt < 5; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        entries = await journalAll();
        matching = entries.filter(
          (entry) => entry.kind === "execution" && entry.mode === "live" && entry.txid === txid,
        );
      }
      const entry = executionForRecovery(matching);
      if (!entry) {
        markUnknown(txid);
        useBot.getState().setLastReason(
          `Transaction ${txid.slice(0, 10)}… is confirmed, but its matching execution records conflict or cannot be identified safely. Capital remains locked for review.`,
        );
        return;
      }

      const bot = useBot.getState();
      let actualOut: number;
      const intent = persistedTradeIntent();
      if (intent?.stateApplied) {
        const outputMeta = entry.tokenOut ? metaOf(entry.tokenOut, context.snapshot) : null;
        if (!outputMeta) {
          markUnknown(txid);
          bot.setLastReason(`Transaction ${txid.slice(0, 10)}… was already applied, but its output token is ambiguous. Capital remains locked.`);
          return;
        }
        actualOut = assetDelta(rec.transfers, context.account, outputMeta.symbol, outputMeta.contract);
      } else if (bot.recoveredTxids.includes(txid)) {
        const outputMeta = entry.tokenOut ? metaOf(entry.tokenOut, context.snapshot) : null;
        if (!outputMeta) {
          markUnknown(txid);
          bot.setLastReason(`Transaction ${txid.slice(0, 10)}… was partly recovered, but its output token is ambiguous. Capital remains locked.`);
          return;
        }
        actualOut = assetDelta(rec.transfers, context.account, outputMeta.symbol, outputMeta.contract);
      } else {
        const assessment = assessUnknownExecution(entry, rec.transfers, {
          account: context.account,
          base: context.base,
          quote: context.quote,
          strategy: context.strategy,
          position: bot.position,
          snapshot: context.snapshot,
        });
        if (!assessment.ok) {
          markUnknown(txid);
          bot.setLastReason(
            `Transaction ${txid.slice(0, 10)}… is confirmed, but automatic position recovery was blocked: ${assessment.reason} Capital remains locked.`,
          );
          return;
        }
        actualOut = assessment.actualOut;
        // Capture the open position's cost basis before recovery clears it.
        const entryCostUsd = bot.position?.entryCostUsd ?? null;
        bot.applyRecoveredExecution(txid, assessment.nextPosition);
        // Book realized P&L with the same rules as a confirmed fill so the
        // daily loss breaker, 3-loss auto-stop, and echo budget stay accurate.
        const qMeta = metaOf(context.quote, context.snapshot);
        const bMeta = metaOf(context.base, context.snapshot);
        if (qMeta && bMeta) {
          const recSettle = recoveredFillPnlUsd({
            action: entry.action,
            actualOut,
            quoteUsd: usdPriceOf(qMeta.symbol, context.snapshot),
            entryCostUsd,
            strategy: context.strategy,
            transfers: rec.transfers,
            account: context.account,
            quoteSymbol: qMeta.symbol,
            quoteContract: qMeta.contract,
            baseSymbol: bMeta.symbol,
            baseContract: bMeta.contract,
            snap: context.snapshot,
          });
          if (recSettle.book) {
            const eqNow = bot.stats.equity[bot.stats.equity.length - 1]?.usd ?? bot.stats.startEquityUsd;
            bot.recordResult(recSettle.pnlUsd, eqNow + recSettle.pnlUsd, "live", {
              lpFeesUsd: recSettle.lpFeesUsd,
              platformFeeUsd: recSettle.platformFeeUsd,
            });
            if (context.strategy === "volume" && recSettle.volumeUsd > 0) {
              bot.recordVolume(recSettle.volumeUsd, recSettle.echoCostUsd);
            }
          }
        }
      }

      const settled = await settleUnknownExecution(txid, actualOut);
      if (!settled) {
        if (liveExecutionOutcomeMatchesChain(matching, txid, actualOut)) {
          // Never keep the whole live engine locked solely because IndexedDB
          // rejected an audit write after chain transfers and position state
          // were already verified. Conflicting records still fail closed.
          markConfirmed(txid);
          const resumed = resumeBotAfterVerifiedSettlement(context.account);
          useBot.getState().setLastReason(
            `Transaction ${txid.slice(0, 10)}… and position are verified from chain transfers. The audit journal write is pending, but saved execution records agree with the chain; live trading is unlocked.${resumed ? " The previous bot session has resumed." : ""}`,
          );
          return;
        }
        markUnknown(txid);
        useBot.getState().setLastReason(
          `Transaction ${txid.slice(0, 10)}… position is reconciled, but the evidence journal conflicts with chain settlement. Capital remains locked for review.`,
        );
        return;
      }

      markConfirmed(txid);
      const resumed = resumeBotAfterVerifiedSettlement(context.account);
      useBot.getState().setLastReason(
        `Transaction ${txid.slice(0, 10)}… automatically reconciled from confirmed chain transfers. Live trading is unlocked${resumed ? " and the previous bot session has resumed" : ""}; historical P&L was not estimated.`,
      );
    } catch (error) {
      if (pendingTxid() === txid) {
        markUnknown(txid);
        useBot.getState().setLastReason(
          `Automatic recovery for ${txid.slice(0, 10)}… hit an inspection error: ${error instanceof Error ? error.message : "unknown error"}. Capital remains locked.`,
        );
      }
    } finally {
      unknownRecoveryInFlight.delete(txid);
      // Keep checking while this tab is open. This timer only reads chain
      // history; it never signs, broadcasts, or unlocks without reconciliation.
      if (pendingTxid() === txid) {
        setTimeout(() => pollUnknown(txid, context), 15_000);
      }
    }
  })();
}

type UnknownBroadcastExecution = {
  action: "buy" | "sell" | "swap" | "arb";
  account: string;
  base: string;
  quote: string;
  strategy: ReturnType<typeof useBot.getState>["strategy"];
  snapshot: LeefSnapshot;
  tokenIn: string;
  tokenOut: string;
  amountIn: number;
  expectedOut: number;
  sizeUsd: number;
  latencyMs: number;
  route?: SwapRoute;
  predEdgePct?: number;
  poolIds?: number[];
  hops?: number;
  venues?: string[];
  context?: { regime: string; volPct: number; dangerScore: number };
};

/**
 * A signer timeout throws before the ordinary execution branch can append its
 * journal row. Capture the exact code-generated candidate here so the normal
 * read-only recovery can reconcile transfers, position state and the journal.
 * The capital lock is never released from the signer layer.
 */
function retainUnknownBroadcast(input: UnknownBroadcastExecution): boolean {
  const txid = pendingTxid();
  if (!txid) return false;

  // The signer may already have marked this tx UNKNOWN, or the wallet may have
  // returned a txid and a later confirmation read failed. Normalize both cases.
  markUnknown(txid);
  if (pendingTxid() !== txid) return false;

  const bot = useBot.getState();
  const reason =
    `${input.action.toUpperCase()} broadcast ${txid.slice(0, 10)}… is unresolved — ` +
    "waiting for verified on-chain transfer settlement; capital remains locked";
  journal({
    kind: "execution",
    action: input.action,
    strategy: input.strategy,
    mode: "live",
    tokenIn: input.tokenIn,
    tokenOut: input.tokenOut,
    amountIn: input.amountIn,
    expectedOut: input.expectedOut,
    txid,
    status: "unknown",
    sizeUsd: input.sizeUsd,
    predEdgePct: input.predEdgePct,
    latencyMs: input.latencyMs,
    ...(input.route
      ? routeJournalMeta(
          input.route,
          input.amountIn,
          input.amountIn > 0 ? input.sizeUsd / input.amountIn : 0,
        )
      : {}),
    ...(input.poolIds ? { poolIds: input.poolIds } : {}),
    ...(input.hops != null ? { hops: input.hops } : {}),
    ...(input.venues ? { venues: input.venues } : {}),
    ...(input.context ?? {}),
    leefUsd: input.snapshot.leefUsd,
    waxUsd: input.snapshot.waxUsd,
  });
  bot.markTrade(adaptiveCooldownSec(bot.risk.cooldownSec, bot.strategy, bot.stats.lastPnlUsd));
  bot.clearRejectionStreak();
  bot.setLastReason(reason);
  bot.pushDecision({
    kind: "hold",
    mode: "live",
    reason,
    priceUsd: input.snapshot.leefUsd,
    txid,
  });
  void pollUnknown(txid, {
    snapshot: input.snapshot,
    account: input.account,
    base: input.base,
    quote: input.quote,
    strategy: input.strategy,
  });
  return true;
}

const unknownJournalRestoreInFlight = new Set<string>();

/** Only an UNKNOWN lock may enter reload recovery; active broadcasts own their journal write. */
export function shouldResumeUnknownTradeRecovery(phase: string): boolean {
  return phase === "unknown";
}

/** Resume a persisted UNKNOWN transaction automatically after app reload. */
export function resumeUnknownTradeRecovery(snap: LeefSnapshot, account: string): void {
  const txid = pendingTxid();
  // A pending txid also exists during the normal live signing/broadcast path.
  // Restoring an UNKNOWN journal row before that path writes its confirmed
  // execution creates a duplicate txid record and permanently trips the
  // uniqueness guard. Reloaded locks are normalized to "unknown", so only
  // that phase is eligible for automatic recovery.
  if (
    !txid ||
    !shouldResumeUnknownTradeRecovery(tradePhase()) ||
    !account ||
    !useWallet.getState().canSign() ||
    unknownJournalRestoreInFlight.has(txid)
  ) return;
  const lockedAccount = tradeAccount();
  if (lockedAccount && lockedAccount !== account) {
    useBot.getState().setLastReason(
      `Recovery belongs to ${lockedAccount}; reconnect that account before inspecting transaction settlement`,
    );
    return;
  }
  unknownJournalRestoreInFlight.add(txid);
  const intent = persistedTradeIntent();
  const bot = useBot.getState();
  const context = {
    snapshot: snap,
    account,
    base: intent?.base || bot.base || "LEEF",
    quote: intent?.quote || bot.quote || "WAX",
    strategy: intent?.strategy as typeof bot.strategy | undefined ?? bot.strategy,
  };
  const proceed = expiryWindowClosed()
    ? clearExpiredAbsentAndResume(txid, account).then((cleared) => !cleared)
    : Promise.resolve(true);
  void proceed
    .then((go) =>
      go && pendingTxid() === txid ? ensureUnknownExecutionJournal(txid, intent) : null,
    )
    .then((journalReady) => {
      if (journalReady === null) return;
      if (!journalReady) {
        bot.setLastReason(
          `Recovery for ${txid.slice(0, 10)}… is paused because no unique live execution record or valid persisted trade intent exists. Capital remains locked for review.`,
        );
        return;
      }
      // Even when bot state was already applied, inspect transfer evidence
      // and coalesce the journal before releasing the lock. This is idempotent
      // and never applies the same fill to the position twice.
      pollUnknown(txid, context);
    })
    .catch((error) => {
      bot.setLastReason(
        `Could not restore the unresolved execution record for ${txid.slice(0, 10)}…: ${error instanceof Error ? error.message : "journal unavailable"}. Capital remains locked.`,
      );
    })
    .finally(() => unknownJournalRestoreInFlight.delete(txid));
}

/**
 * Evaluate the bot once against a snapshot. Exported so the desk can
 * dry-run ("what would it do now?") and force manual clips.
 *
 * Signing is exclusive. After broadcast, reconciliation is async so the
 * next market scan can prepare — but a new LIVE trade is blocked until
 * capital is known (UNKNOWN never retries).
 */
export async function runBotOnce(
  snap: LeefSnapshot,
  opts?: { force?: "buy" | "sell"; dry?: boolean },
) {
  if (opts?.dry) return await runBotOnceInner(snap, opts);
  // Retry-storm guard: a halted strategy never trades again this session
  // without an explicit manual resume (bot-desk banner).
  const halt = useBot.getState().strategyHalt;
  if (halt) {
    useBot.getState().setLastReason(`Strategy halted — ${halt.reason} (manual resume required)`);
    return null;
  }
  const live = useWallet.getState().canSign();
  if (live && liveCapitalBlocked()) {
    const unknown = unknownBlockReason();
    if (unknown) {
      useBot.getState().setLastReason(unknown);
    }
    return null;
  }
  // One evaluation at a time for BOTH paper and live. Without this, overlapping
  // snapshot + on-chain-spot ticks can paper-fill (or quote) the same clip twice
  // before markTrade's cooldown lands.
  if (cycleInFlight) return null;
  cycleInFlight = true;
  try {
    return await runBotOnceInner(snap, opts);
  } finally {
    cycleInFlight = false;
  }
}

async function runBotOnceInner(
  snap: LeefSnapshot,
  opts?: { force?: "buy" | "sell"; dry?: boolean },
) {
  const cycleT0 = Date.now();
  const cycleId = `${cycleT0.toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
  setJournalCycleId(cycleId);
  const timings = emptyTimings();
  const snapT = lastSnapshotTimings();
  timings.snapshotFetchMs = snapT.snapshotFetchMs;
  timings.poolRefreshMs = snapT.poolRefreshMs;
  timings.tradeHistoryMs = snapT.tradeHistoryMs;
  timings.venueDiscoveryMs = snapT.venueDiscoveryMs;

  const b = useBot.getState();
  const w = useWallet.getState();
  const balances = w.balances();
  const equityUsd = equityUsdOf(balances, snap);
  const syncSec = clampSyncSec(useTerminal.getState().syncSec ?? DEFAULT_SYNC_SEC);
  const risk = {
    ...b.risk,
    maxQuoteAgeSec: Math.max(b.risk.maxQuoteAgeSec, syncSec + 15),
  };
  const live = w.canSign();
  const mode: "paper" | "live" = live ? "live" : "paper";
  // Per-pool third-party flow states: feed BOTH the danger context and the
  // volume gate. Kill-switch off → null → volume intents fail closed.
  const volumeContext = buildBotVolumeContext({
    flowStates: useTerminal.getState().flowGuardEnabled
      ? swapFlow.tracker.allStates(Date.now())
      : null,
    echoCostUsd: b.stats.echoCostUsd,
    quoteWindowMs: risk.maxQuoteAgeSec * 1000,
  });

  let decision = evaluateBot({
    now: Date.now(),
    snap,
    series: b.series,
    running: b.running,
    strategy: b.strategy,
    goals: b.goals,
    risk,
    position: b.position,
    gridAnchor: b.gridAnchor,
    balances,
    cooldownUntil: b.cooldownUntil,
    tradesThisHour: b.tradesThisHour,
    sessionRealizedUsd: b.stats.realizedUsd,
    sessionStartEquityUsd: b.stats.startEquityUsd,
    // Per-mode calibration: live fills rank live EV; paper fills are tracked
    // apart and calibrate paper decisions only (they never revert).
    calibration: mode === "live" ? b.stats.byStrategy : b.stats.byStrategyPaper,
    quote: b.quote,
    base: b.base,
    growthTargets: b.growthTargets,
    growthMode: b.growthMode,
    // Danger input: only ECONOMIC failures teach the danger score. An RPC
    // timeout or Alcor 500 is infrastructure noise — it must never move
    // market conviction.
    recentFailures: b.decisions.filter(
      (d) => d.kind === "error" && isEconomicFailureReason(d.reason) && Date.now() - Date.parse(d.t) < 600_000,
    ).length,
    // E-1 swap flow → danger score, gated by the terminal-store kill-switch.
    // Risk context only: flow can raise danger, it can NEVER create an entry.
    flow: volumeContext.flow,
    // Volume gate inputs: per-pool third-party flow + session echo budget.
    flowStates: volumeContext.flowStates,
    echoCostUsd: volumeContext.echoCostUsd,
    consecutiveLosses: b.stats.consecutiveLosses ?? 0,
    force: opts?.force ?? null,
  });

  // A position opened live can't be managed in paper mode (and vice versa).
  if (
    b.position &&
    (decision.kind === "buy" || decision.kind === "sell") &&
    b.position.mode !== mode
  ) {
    decision = {
      kind: "hold",
      reason: `Position was opened in ${b.position.mode} mode — ${
        b.position.mode === "live" ? "re-import the key to manage it" : "forget the live key first"
      }`,
    };
  }

  const candidateKind: AiCandidateKind =
    decision.kind === "buy"
      ? "buy"
      : decision.kind === "swap"
        ? "swap"
        : decision.kind === "arb"
          ? "arb"
          : "other";
  const candidateTokenIn =
    decision.kind === "buy"
      ? b.quote || "WAX"
      : decision.kind === "swap"
        ? decision.tokenIn
        : decision.kind === "arb"
          ? decision.plan.quoteToken.symbol
          : undefined;
  const candidateTokenOut =
    decision.kind === "buy"
      ? b.base || "LEEF"
      : decision.kind === "swap"
        ? decision.tokenOut
        : decision.kind === "arb"
          ? decision.plan.quoteToken.symbol
          : undefined;
  const candidateTokenInContract = (() => {
    if (!candidateTokenIn) return undefined;
    try {
      return metaOf(candidateTokenIn, snap).contract;
    } catch {
      return undefined;
    }
  })();
  const candidateTokenOutContract = (() => {
    if (!candidateTokenOut) return undefined;
    try {
      return metaOf(candidateTokenOut, snap).contract;
    } catch {
      return undefined;
    }
  })();
  const candidateDetails: Omit<AiCandidateSummary, "kind" | "key"> =
    decision.kind === "buy"
      ? {
          tokenIn: candidateTokenIn,
          tokenInContract: candidateTokenInContract,
          tokenOut: candidateTokenOut,
          tokenOutContract: candidateTokenOutContract,
          amountIn: decision.amountIn,
          amountUsd: decision.amountIn * (usdPriceOf(b.quote || "WAX", snap) || 0),
          expectedOut: decision.route.amountOut,
          expectedNetEdgePct: decision.edge?.netEdgePct,
          priceImpactPct: decision.route.priceImpact * 100,
          liquidityUsd: decision.route.tvlUsd,
          poolIds: decision.route.poolIds,
          hops: decision.route.legs.length,
        }
      : decision.kind === "swap"
        ? {
            tokenIn: candidateTokenIn,
            tokenInContract: candidateTokenInContract,
            tokenOut: candidateTokenOut,
            tokenOutContract: candidateTokenOutContract,
            amountIn: decision.amountIn,
            amountUsd: decision.amountIn * (usdPriceOf(decision.tokenIn, snap) || 0),
            expectedOut: decision.route.amountOut,
            expectedNetEdgePct: decision.opportunity?.expectedNetEdgePct,
            priceImpactPct: decision.route.priceImpact * 100,
            liquidityUsd: decision.route.tvlUsd,
            poolIds: decision.route.poolIds,
            hops: decision.route.legs.length,
          }
        : decision.kind === "arb"
          ? {
              arbKind: decision.arbKind ?? "spread",
              tokenIn: candidateTokenIn,
              tokenInContract: decision.plan.quoteToken.contract,
              tokenOut: candidateTokenOut,
              tokenOutContract: decision.plan.quoteToken.contract,
              amountIn: decision.plan.quoteIn,
              amountUsd: decision.plan.quoteIn * (usdPriceOf(decision.plan.quoteToken.symbol, snap) || 0),
              expectedOut: decision.plan.quoteOut,
              expectedNetEdgePct: decision.plan.profitPct * 100,
              priceImpactPct: decision.plan.impactPct * 100,
              liquidityUsd: Math.min(decision.plan.buyPool.tvlUsd, decision.plan.sellPool.tvlUsd),
              poolIds: [...new Set([decision.plan.buyPool.id, decision.plan.sellPool.id])],
              hops: 2,
            }
          : {};
  const candidateRouteSignature =
    decision.kind === "buy" || decision.kind === "swap"
      ? routeSignature(decision.route)
      : decision.kind === "arb"
        ? `atomic:${decision.plan.buyPool.id}>${decision.plan.sellPool.id}`
        : "none";
  const candidateKey = buildAiCandidateKey(
    b.strategy,
    candidateKind,
    candidateDetails,
    candidateRouteSignature,
  );
  // CONTROL starts a candidate-bound request now and awaits this same promise
  // at its execution gate. SUGGEST remains background/non-blocking.
  let controlProposalPromise: Promise<AiControlRequestResult> | null = null;
  let controlRequestStartedAt = Date.now();
  const aiModeAtCandidate = useTerminal.getState().aiControl;
  if (!opts?.dry && aiModeAtCandidate === "control" && candidateKind !== "other") {
    useTerminal.getState().setAiProposal(null);
    controlRequestStartedAt = Date.now();
    controlProposalPromise = requestAiControlProposal(
      snap, b, balances, mode, candidateKind, candidateKey, candidateDetails,
    );
  } else if (!opts?.dry) {
    maybeKickAiPoll(snap, b, balances, mode, candidateKind, candidateKey, candidateDetails);
  }

  b.setLastReason(decision.reason);

  if (decision.kind === "hold") {
    holdStreak += 1;
    if (
      (decision.reason !== lastHoldReason || holdStreak % 10 === 0) &&
      // Identical blocking reasons re-fire verbatim every cycle on a dead
      // book — surface them at most once per 5 min per reason (gate still
      // blocks every cycle; only the log surfacing is deduped).
      shouldSurfaceHold(decision.reason)
    ) {
      b.pushDecision({ kind: "hold", mode, reason: decision.reason, priceUsd: snap.leefUsd });
    }
    lastHoldReason = decision.reason;
    return decision;
  }
  holdStreak = 0;
  lastHoldReason = "";

  if (decision.kind === "stop") {
    b.pushDecision({ kind: "stop", mode, reason: decision.reason, priceUsd: snap.leefUsd });
    b.stop(decision.reason);
    // Circuit-breaker stop (drawdown / session goal / retry storm…): drop an
    // in-tab session key so nothing can sign until the user deliberately
    // re-imports it. Skipped while the rebalancer is still running on the
    // same key — it has its own guards and would otherwise fail mid-cycle.
    const keyDropped =
      !usePortfolio.getState().running && useWallet.getState().forgetSessionKey();
    toast({
      title: "Bot stopped",
      description: keyDropped
        ? `${decision.reason} · session key forgotten — re-import it to trade`
        : decision.reason,
    });
    return decision;
  }

  if (opts?.dry) return decision;

  // Compact pre-trade state: refresh only critical route/price pools if the
  // engine's chain spot is stale. Never rebuild the full 11 MB universe here;
  // signAndPushSwap still obtains a fresh venue-specific executable quote.
  let book = snap;
  if (snap.source === "live") {
    const tMarket = Date.now();
    try {
      const exec = await refreshExecutionState(snap, "route" in decision ? decision.route : null);
      book = exec.snap;
      timings.poolRefreshMs = exec.refreshMs;
    } catch (err) {
      const reason = `Critical execution state unavailable: ${err instanceof Error ? err.message : "refresh failed"}`;
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    } finally {
      timings.snapshotFetchMs = Date.now() - tMarket;
    }
  }

  const quoteTok = b.quote || "WAX";
  const baseTok = b.base || "LEEF";
  /** Lazily computed regime/danger context for journal enrichment. */
  const ctxOf = makeCycleCtx(book, b.series, risk.maxQuoteAgeSec);
  /** The quote an exact gate approved — the signer uses THESE memos. */
  let gateQuote: AlcorRouteQuote | undefined;
  const boundsRaw = usdToTokenBounds({
    snap: book,
    quote: quoteTok,
    base: baseTok,
    risk: b.risk,
    position: b.position,
    balances,
  });
  if ("error" in boundsRaw) {
    b.pushDecision({ kind: "hold", mode, reason: boundsRaw.error, priceUsd: snap.leefUsd });
    b.setLastReason(boundsRaw.error);
    return { kind: "hold", reason: boundsRaw.error };
  }
  let bounds = boundsRaw;
  // Learned size ceiling — ACTIVE governor-promoted artifacts only, and it
  // can only SHRINK the ceiling, never raise it (learning.ts invariant).
  if (decision.kind === "buy" && "route" in decision && decision.route.poolIds.length > 0) {
    const v0 = decision.route.legs[0]?.venue ?? "alcor";
    const mult = learnedSizeCeilingMult(v0, decision.route.poolIds[0]!);
    if (mult < 1) bounds = { ...boundsRaw, maxIn: boundsRaw.maxIn * mult };
  }

  // ── Jev (AI) candidate-judgement seam ─────────────────────────────────
  // Jev may ACCEPT, CAP or REJECT only the exact buy/swap/arb candidate the
  // deterministic engine already generated. It cannot invent an action, token
  // pair, amount or route, and it can never enlarge the candidate: its size
  // bucket is a cap on the engine's amount (quarter / half / full).
  //
  //   explicit NO (sub-floor p(yes), toxicity or regime veto) → candidate paused
  //   cached token screen flags a token as high-risk           → candidate paused
  //   usable YES (live, or a still-valid recent one)           → proceeds, capped
  //   timeout / error / malformed / stale / no cache           → FAIL OPEN: the
  //       engine's own verdict stands and the candidate continues unchanged
  //
  // The wait is bounded (JEV_WAIT_BUDGET_MS from request start), so a slow or
  // unavailable Jev never stalls a legal trade — and, because it can only
  // ever remove or shrink a candidate, never makes one riskier. Protective
  // engine exits (sell/stop) bypass Jev entirely. Whatever proceeds still
  // passes the unchanged gauntlet below (bounds → learned ceiling → size
  // re-scan → exact/verify gates → governor → resource preflight → policy →
  // simulation → sign → reconcile).
  if (
    useTerminal.getState().aiControl === "control" &&
    (decision.kind === "buy" || decision.kind === "swap" || decision.kind === "arb")
  ) {
    const waitLeftMs = Math.max(0, JEV_WAIT_BUDGET_MS - (Date.now() - controlRequestStartedAt));
    const live = controlProposalPromise
      ? await awaitWithin(controlProposalPromise, waitLeftMs)
      : { proposal: null, error: "no Jev request was created for this candidate" };
    const currentSnapshotAt = snapFreshAtMs(snap);
    const candidateSummary: AiCandidateSummary = { kind: candidateKind, key: candidateKey, ...candidateDetails };
    const outcome = resolveJevControl({
      live,
      candidateKind,
      candidateKey,
      candidate: candidateSummary,
      snapshotAtIso: Number.isFinite(currentSnapshotAt) ? new Date(currentSnapshotAt).toISOString() : null,
      now: Date.now(),
      floor: jevConfidenceFloor(b.risk.minConfidence),
      tokenRisk: cachedTokenRisk(candidateScreenTokens(candidateSummary)),
    });
    const aiHold = (reason: string): Decision => {
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    };
    const gateCtx = { strategy: b.strategy, mode, leefUsd: book.leefUsd, waxUsd: book.waxUsd } as const;

    if (outcome.kind === "reject") {
      journal({
        kind: "gate",
        gate: "ai",
        pass: false,
        aiSource: "jev",
        aiVerdict: "reject",
        aiVerdictSource: outcome.source,
        reason: outcome.why,
        ...gateCtx,
      });
      return aiHold(`AI control: ${outcome.why} — candidate paused`);
    }

    if (outcome.kind === "engine") {
      // Fail-open: journaled for the evidence record, deliberately not pushed
      // to the decision log every cycle (an unavailable Jev would spam it).
      journal({
        kind: "gate",
        gate: "ai",
        pass: true,
        aiSource: "jev",
        aiVerdict: "engine",
        reason: outcome.why,
        ...gateCtx,
      });
    } else {
      const fresh = outcome.proposal;
      const fraction = sizeFractionOf(fresh);
      journal({
        kind: "gate",
        gate: "ai",
        pass: true,
        aiSource: "jev",
        aiVerdict: "accept",
        aiVerdictSource: outcome.source,
        aiSizePct: Math.round(fraction * 100),
        reason: outcome.why,
        ...gateCtx,
      });
      // The decision-log line the owner reads: why Jev let this one through.
      const tag = `Why Jev chose this · ${outcome.why}`;
      if (decision.kind === "arb" && fresh.action === "arb") {
        // The exact atomic round-trip was already sized and simulated by the
        // deterministic engine. Jev can accept/reject it, but cannot resize it.
        decision = { ...decision, reason: tag };
      } else if (decision.kind === "buy" && fresh.action === "buy") {
        // Jev's bucket is a HARD CAP on the engine candidate, never a request
        // to increase it. If the capped amount falls below minTrade, sit out.
        const jevMaxIn = Math.min(bounds.maxIn, decision.amountIn * fraction);
        if (jevMaxIn + 1e-12 < bounds.minIn) {
          return aiHold("AI control: Jev size cap falls below the deterministic minimum trade — candidate paused");
        }
        bounds = {
          ...bounds,
          maxIn: jevMaxIn,
          effectiveMaxUsd: Math.min(bounds.effectiveMaxUsd, jevMaxIn * bounds.quoteUsd),
        };
        const route = bestExecutionRoute(book.pools, book.aux, jevMaxIn, quoteTok, baseTok);
        if (!route) return aiHold("AI control: accepted buy candidate has no executable route on the refreshed book");
        decision = { kind: "buy", amountIn: jevMaxIn, route, reason: tag, confidence: fresh.confidence };
      } else if (decision.kind === "swap" && fresh.action === "swap") {
        const tokenIn = decision.tokenIn;
        const tokenOut = decision.tokenOut;
        const held = balances[tokenIn] ?? 0;
        if (!(held > 0)) return aiHold("AI control: swap candidate input is no longer held");
        const amountIn = decision.amountIn * fraction;
        const route = bestExecutionRoute(book.pools, book.aux, amountIn, tokenIn, tokenOut);
        if (!route) return aiHold("AI control: accepted swap candidate has no executable route on the refreshed book");
        decision = { ...decision, amountIn, route, reason: tag };
      } else {
        return aiHold("AI control: Jev response did not match the deterministic candidate type");
      }
    }
  }

  // Last-second re-optimize: USD min is the floor, remaining USD capacity the ceiling.
  // Re-scan size + route on THIS book so we never fire the 30s-old candidate.
  if (decision.kind === "buy") {
    if (bounds.maxIn + 1e-12 < bounds.minIn) {
      const reason = `Effective maximum $${bounds.effectiveMaxUsd.toFixed(2)} is under min trade $${b.risk.minTradeUsd.toFixed(2)} (wallet $${bounds.walletUsd.toFixed(2)}, reserve $${(b.risk.operationalReserveUsd ?? 0).toFixed(2)}) — sitting out`;
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    const thesis =
      decision.expectedGrossPct ?? Math.max(b.goals.takeProfitPct * 0.5, 0.2);
    const tEdge = Date.now();
    const tSize = Date.now();
    // Learned slippage override — only when a governor-promoted artifact
    // covers this route's primary pool; else the deterministic default.
    const learnPoolVenue = decision.route.legs[0]?.venue ?? "alcor";
    const learnPoolId = decision.route.poolIds[0];
    const learnedSlip =
      learnPoolId != null ? learnedSlippageOverride(learnPoolVenue, learnPoolId) : null;
    const fresh = optimizeEntrySize({
      snap: book,
      tokenIn: quoteTok,
      tokenOut: baseTok,
      expectedGrossPct: thesis,
      minNetEdgePct: b.risk.minNetEdgePct,
      minIn: bounds.minIn,
      maxIn: bounds.maxIn,
      volPerSec: realizedVolPerSec(b.series),
      // Cost decay pays for book staleness too, not just quote→sign latency.
      quoteAgeSec: Math.max(0, (Date.now() - snapFreshAtMs(book)) / 1000),
      ...(learnedSlip != null ? { costs: { slippageBufferPct: learnedSlip } } : {}),
    });
    timings.sizeOptimizationMs = Date.now() - tSize;
    timings.netEdgeMs = Date.now() - tEdge;
    timings.candidateCount = fresh?.tried.length ?? 0;
    timings.routeCount = fresh ? 1 : 0;
    if (!fresh) {
      const reason = `Pre-trade size scan found nothing in ${bounds.minIn.toFixed(4)}–${bounds.maxIn.toFixed(4)} ${quoteTok} ($${b.risk.minTradeUsd.toFixed(2)}–$${bounds.effectiveMaxUsd.toFixed(2)} effective max)`;
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    decision = {
      ...decision,
      amountIn: fresh.best.amountIn,
      route: fresh.best.route,
      reason: `${decision.reason} · pre-trade ${fresh.best.amountIn.toFixed(2)} ${quoteTok}`,
      edge: {
        netEdgePct: fresh.best.netEdgePct,
        netProfitUsd: fresh.best.netProfitUsd,
        score: decision.edge?.score ?? 0,
      },
    };

    // Universal exact-quote gate for entries: the size scan priced the book
    // with constant-product math; Alcor is CLMM. Re-run the entry thesis on
    // the venue's exact executable output for this size before the governor.
    // Candidate fallback: a vetoed winner no longer ends the tick — up to
    // MAX_GATE_ATTEMPTS ranked alternates get their own exact quote.
    {
      const candidates = gateCandidates(
        book,
        decision.route,
        decision.amountIn,
        quoteTok,
        baseTok,
        risk.maxHops,
        risk.maxImpactPct,
      );
      let gated: {
        route: SwapRoute;
        quote: AlcorRouteQuote | undefined;
        expectedOut: number;
        netEdgePct: number;
        reason: string;
      } | null = null;
      let lastGateReason = "no executable route";
      let lastNetPct = thesis;
      let lastExpectedOut = 0;
      let lastCandidate: SwapRoute | null = null;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        lastCandidate = candidate;
        const tQuote = Date.now();
        try {
          const verified = await verifyExecutableRoute({
            route: candidate,
            amountIn: decision.amountIn,
            slippagePct: b.risk.slippage,
            account: live ? w.account : "paper.leef",
            snap: book,
            deadlineMs: 4_000,
          });
          const verifyMs = Date.now() - tQuote;
          timings.quoteVerifyMs += verifyMs;
          if (verified.trust !== "executable") {
            lastGateReason = "venue quote is not executable";
            journal({
              kind: "gate", gate: "entry", pass: false, attempt: i + 1,
              reason: lastGateReason, verifyMs, strategy: b.strategy, mode,
              ...routeJournalMeta(candidate, decision.amountIn, bounds.quoteUsd),
              ...ctxOf(),
              leefUsd: book.leefUsd, waxUsd: book.waxUsd,
            });
            continue;
          }
          const verdict = exactEntryVerdict({
            snap: book,
            route: candidate,
            amountIn: decision.amountIn,
            expectedOut: verified.expectedOut,
            exitRoute: fresh.best.exitRoute,
            expectedGrossPct: thesis,
            minNetEdgePct: b.risk.minNetEdgePct,
            volPerSec: realizedVolPerSec(b.series),
          });
          lastNetPct = verdict.netEdgePct;
          lastExpectedOut = verified.expectedOut;
          journal({
            kind: "gate", gate: "entry", pass: verdict.pass, attempt: i + 1,
            reason: verdict.reason, expectedOut: verified.expectedOut,
            guaranteedOut: verified.guaranteedOut, netPct: verdict.netEdgePct,
            exactness: verified.exactness, verifyMs, strategy: b.strategy, mode,
            modelOut: candidate.amountOut, venueImpactPct: verified.venueImpactPct,
            ...routeJournalMeta(candidate, decision.amountIn, bounds.quoteUsd),
            ...ctxOf(),
            leefUsd: book.leefUsd, waxUsd: book.waxUsd,
          });
          if (!verdict.pass) {
            lastGateReason = verdict.reason;
            continue;
          }
          gated = {
            route: candidate,
            quote: verified.verified[0]?.alcor,
            expectedOut: verified.expectedOut,
            netEdgePct: verdict.netEdgePct,
            reason: verdict.reason,
          };
          break;
        } catch (err) {
          // Infra failure (RPC/router down): alternates need the same venue
          // — back off rather than burn attempts.
          const msg = err instanceof Error ? err.message : "exact quote failed";
          journal({
            kind: "gate", gate: "entry", pass: false, attempt: i + 1,
            reason: `error: ${msg}`, strategy: b.strategy, mode,
            failureClass: classifyTradeError(err).code,
            ...(lastCandidate ? routeJournalMeta(lastCandidate, decision.amountIn, bounds.quoteUsd) : {}),
          });
          const reason = `Exact-quote gate: ${msg}`;
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
          b.setLastReason(reason);
          return { kind: "hold", reason };
        }
      }
      if (!gated) {
        const reason = `Exact-quote gate: ${lastGateReason}${
          candidates.length > 1 ? ` (${candidates.length} candidates vetoed)` : ""
        }`;
        // Counterfactual: the gate vetoed a concrete candidate — judge this
        // HOLD against the market in CF_HORIZON_MS. And capture the book
        // fixture so the veto is replayable against future logic.
        registerCounterfactual({
          cfKind: "entry",
          horizonMs: CF_HORIZON_MS,
          strategy: b.strategy,
          tokenIn: quoteTok,
          tokenOut: baseTok,
          amountIn: decision.amountIn,
          sizeUsd: decision.amountIn * (bounds.quoteUsd),
          poolIds: lastCandidate?.poolIds ?? [],
          venues: lastCandidate
            ? [...new Set(lastCandidate.legs.map((l) => l.venue ?? "alcor"))]
            : [],
          routeSig: lastCandidate ? routeSignature(lastCandidate) : undefined,
          predNetPct: lastNetPct,
          costsPct: thesis - lastNetPct,
          entryMarkUsd: usdPriceOf(baseTok, book) || book.leefUsd,
          holdReasonClass: "EXACT_GATE_ENTRY",
          ...ctxOf(),
        });
        captureFixture({
          kind: "gate_veto",
          book,
          strategy: b.strategy,
          mode,
          tokenIn: quoteTok,
          tokenOut: baseTok,
          amountIn: decision.amountIn,
          routes: candidates,
          gate: {
            kind: "entry",
            expectedOut: lastExpectedOut,
            minNetPct: b.risk.minNetEdgePct,
            pass: false,
            netPct: lastNetPct,
          },
          reason,
          ctx: ctxOf(),
        });
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
        b.setLastReason(reason);
        return { kind: "hold", reason };
      }
      // The gate approved THIS quote — the signer must use these memos,
      // not a fresh re-quote (gate quote A ≠ sign quote B race).
      gateQuote = gated.quote;
      decision = {
        ...decision,
        route: { ...gated.route, amountOut: gated.expectedOut },
        edge: {
          netEdgePct: gated.netEdgePct,
          netProfitUsd: (gated.netEdgePct / 100) * (decision.amountIn * (bounds.quoteUsd)),
          score: decision.edge?.score ?? 0,
        },
        reason: `${decision.reason} · ${gated.reason}`,
      };
    }
  }
  if (decision.kind === "arb") {
    const maxIn = bounds.maxIn;
    const isEcho = decision.arbKind === "volume" || (decision.arbKind == null && b.strategy === "volume");
    const floorPct = isEcho ? -b.risk.maxEchoLossPct : b.risk.minEdgePct;
    const fresh = findBestArb(
      book,
      maxIn,
      isEcho ? -b.risk.maxEchoLossPct : floorPct,
      isEcho,
      bounds.minIn,
      undefined,
      quoteTok,
      baseTok,
    );
    if (!fresh) {
      const reason = "Pre-trade arb scan found no clip in the size band";
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    decision = { ...decision, plan: fresh };
  }
  if (decision.kind === "sell") {
    const routed = bestExecutionRoute(
      book.pools,
      book.aux,
      decision.amountLeef,
      b.base || "LEEF",
      b.quote || "WAX",
    );
    if (!routed) {
      const reason = "Pre-trade sell: no executable route for this LEEF size";
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    if (routed.priceImpact * 100 > b.risk.maxImpactPct) {
      const reason = `Pre-trade sell impact ${(routed.priceImpact * 100).toFixed(1)}% above cap`;
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    decision = { ...decision, route: routed };
  }

  // Portfolio Governor: simulate the AFTER portfolio before execution. A
  // profitable strategy cannot consume operational inventory or create an
  // unusable concentration. It may resize a buy to the actually deployable
  // amount; strategy decides WHAT, governor decides HOW MUCH.
  if (decision.kind === "swap") {
    // Learned size ceiling — ACTIVE artifacts only, can only shrink. Applies
    // to swaps (incl. growth/tape); exits are never learning-gated.
    {
      const lv0 = decision.route.legs[0]?.venue ?? "alcor";
      const lp0 = decision.route.poolIds[0];
      const mult = lp0 != null ? learnedSizeCeilingMult(lv0, lp0) : 1;
      if (mult < 1) {
        const shrunk = decision.amountIn * mult;
        const rerouted = bestExecutionRoute(
          book.pools,
          book.aux,
          shrunk,
          decision.tokenIn,
          decision.tokenOut,
        );
        if (!rerouted) {
          const reason = `Learned ceiling ×${mult.toFixed(2)} left no viable route — sitting out`;
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
          b.setLastReason(reason);
          return { kind: "hold", reason };
        }
        decision = {
          ...decision,
          amountIn: shrunk,
          route: rerouted,
          reason: `${decision.reason} · learned ceiling ×${mult.toFixed(2)}`,
        };
      }
    }
    const governed = governTrade(book, balances, {
      tokenIn: decision.tokenIn,
      tokenOut: decision.tokenOut,
      amountIn: decision.amountIn,
      expectedOut: decision.route.amountOut,
      expectedNetProfitUsd: decision.opportunity?.expectedNetProfitUsd ?? 0,
      kind: "profit",
      route: decision.route,
    });
    if (!governed.allowed) {
      const reason = `Portfolio governor: ${governed.reason}`;
      registerCounterfactual({
        cfKind: "swap",
        horizonMs: CF_HORIZON_MS,
        strategy: b.strategy,
        tokenIn: decision.tokenIn,
        tokenOut: decision.tokenOut,
        amountIn: decision.amountIn,
        sizeUsd: decision.amountIn * (usdPriceOf(decision.tokenIn, book) || 0),
        poolIds: decision.route.poolIds,
        venues: [...new Set(decision.route.legs.map((l) => l.venue ?? "alcor"))],
        routeSig: routeSignature(decision.route),
        predNetPct: decision.minNetPct ?? 0,
        costsPct: 0,
        entryMarkUsd: usdPriceOf(decision.tokenOut, book),
        holdReasonClass: "GOVERNOR",
        ...ctxOf(),
      });
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    if (governed.allowedAmountIn + 1e-12 < decision.amountIn) {
      const resized = bestExecutionRoute(
        book.pools,
        book.aux,
        governed.allowedAmountIn,
        decision.tokenIn,
        decision.tokenOut,
      );
      if (!resized) {
        const reason = "Portfolio governor reserve leaves no viable next hop";
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
        b.setLastReason(reason);
        return { kind: "hold", reason };
      }
      decision = {
        ...decision,
        amountIn: governed.allowedAmountIn,
        route: resized,
        reason: `${decision.reason} · ${governed.reason}`,
      };
      // Resized before the gates ran — no gate quote can survive a resize.
      gateQuote = undefined;
    }

    // Depth guard (split-or-skip): the router splits across books when that
    // pays, so if the winning route STILL moves the market past the risk
    // cap, the position is too big for the pool — skip, don't force it.
    if (decision.route.priceImpact * 100 > risk.maxImpactPct) {
      const reason = `Too big for the book — ${(decision.route.priceImpact * 100).toFixed(1)}% impact > ${risk.maxImpactPct}% cap (already split-optimized) — skipping`;
      b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: book.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }

    // Treasure growth: the graph proposed, now the EXACT venue quote must
    // approve. Re-run the growth thesis on the real executable output for
    // this size — if the fresh quote no longer grows the treasure, HOLD
    // before any signer is touched. Candidate fallback: up to
    // MAX_GATE_ATTEMPTS ranked alternates get their own exact quote first.
    if (decision.growthPlan) {
      const growthPlan = decision.growthPlan;
      const candidates = gateCandidates(
        book,
        decision.route,
        decision.amountIn,
        decision.tokenIn,
        decision.tokenOut,
        risk.maxHops,
        risk.maxImpactPct,
      );
      let gated: { route: SwapRoute; quote: AlcorRouteQuote | undefined; expectedOut: number; reason: string } | null = null;
      let lastGateReason = "no executable route";
      let lastCandidate: SwapRoute | null = null;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        lastCandidate = candidate;
        const tQuote = Date.now();
        try {
          const verified = await verifyExecutableRoute({
            route: candidate,
            amountIn: decision.amountIn,
            slippagePct: b.risk.slippage,
            account: live ? w.account : "paper.leef",
            snap: book,
            deadlineMs: 4_000,
          });
          const verifyMs = Date.now() - tQuote;
          timings.quoteVerifyMs += verifyMs;
          if (verified.trust !== "executable") {
            lastGateReason = "venue quote is not executable";
            journal({
              kind: "gate", gate: "growth", pass: false, attempt: i + 1,
              reason: lastGateReason, verifyMs, strategy: b.strategy, mode,
              ...routeJournalMeta(candidate, decision.amountIn, usdPriceOf(decision.tokenIn, book)),
              ...ctxOf(),
              leefUsd: book.leefUsd, waxUsd: book.waxUsd,
            });
            continue;
          }
          const verdict = verifyGrowthExact(
            growthPlan,
            decision.amountIn,
            verified.expectedOut,
            book,
          );
          const exactTag = verified.exactness === "exact" ? "" : " · fresh-model venue (min-out is the hard guard)";
          journal({
            kind: "gate", gate: "growth", pass: verdict.pass, attempt: i + 1,
            reason: verdict.reason, expectedOut: verified.expectedOut,
            guaranteedOut: verified.guaranteedOut, exactness: verified.exactness,
            verifyMs, strategy: b.strategy, mode,
            modelOut: candidate.amountOut, venueImpactPct: verified.venueImpactPct,
            ...routeJournalMeta(candidate, decision.amountIn, usdPriceOf(decision.tokenIn, book)),
            ...ctxOf(),
            leefUsd: book.leefUsd, waxUsd: book.waxUsd,
          });
          if (!verdict.pass) {
            lastGateReason = verdict.reason;
            continue;
          }
          gated = {
            route: candidate,
            quote: verified.verified[0]?.alcor,
            expectedOut: verified.expectedOut,
            reason: `${verdict.reason}${exactTag}`,
          };
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "exact quote failed";
          journal({
            kind: "gate", gate: "growth", pass: false, attempt: i + 1,
            reason: `error: ${msg}`, strategy: b.strategy, mode,
            failureClass: classifyTradeError(err).code,
            ...(lastCandidate ? routeJournalMeta(lastCandidate, decision.amountIn, usdPriceOf(decision.tokenIn, book)) : {}),
          });
          const reason = `Growth exact-quote gate: ${msg}`;
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
          b.setLastReason(reason);
          return { kind: "hold", reason };
        }
      }
      if (!gated) {
        const reason = `Growth exact-quote gate: ${lastGateReason}${
          candidates.length > 1 ? ` (${candidates.length} candidates vetoed)` : ""
        }`;
        if (lastCandidate) {
          registerCounterfactual({
            cfKind: "swap",
            horizonMs: CF_HORIZON_MS,
            strategy: b.strategy,
            tokenIn: decision.tokenIn,
            tokenOut: decision.tokenOut,
            amountIn: decision.amountIn,
            sizeUsd: decision.amountIn * (usdPriceOf(decision.tokenIn, book) || 0),
            poolIds: lastCandidate.poolIds,
            venues: [...new Set(lastCandidate.legs.map((l) => l.venue ?? "alcor"))],
            routeSig: routeSignature(lastCandidate),
            predNetPct: 0,
            costsPct: 0,
            entryMarkUsd: usdPriceOf(decision.tokenOut, book),
            holdReasonClass: "EXACT_GATE_GROWTH",
            ...ctxOf(),
          });
          captureFixture({
            kind: "gate_veto",
            book,
            strategy: b.strategy,
            mode,
            tokenIn: decision.tokenIn,
            tokenOut: decision.tokenOut,
            amountIn: decision.amountIn,
            routes: candidates,
            gate: {
              kind: "growth",
              expectedOut: 0,
              pass: false,
              netPct: 0,
            },
            reason,
            ctx: ctxOf(),
          });
        }
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
        b.setLastReason(reason);
        return { kind: "hold", reason };
      }
      gateQuote = gated.quote;
      decision = {
        ...decision,
        // Paper fills and P&L settle from the exact venue quote too.
        route: { ...gated.route, amountOut: gated.expectedOut },
        reason: `${decision.reason} · ${gated.reason}`,
      };
    }

    // Universal exact-quote gate for every other swap (tape / next-hop /
    // volume tape): the venue must confirm the decision's own net floor.
    if (!decision.growthPlan && decision.minNetPct != null) {
      const minNetPct = decision.minNetPct;
      const candidates = gateCandidates(
        book,
        decision.route,
        decision.amountIn,
        decision.tokenIn,
        decision.tokenOut,
        risk.maxHops,
        risk.maxImpactPct,
      );
      let gated: { route: SwapRoute; quote: AlcorRouteQuote | undefined; expectedOut: number; reason: string } | null = null;
      let lastGateReason = "no executable route";
      let lastNetPct = 0;
      let lastExpectedOut = 0;
      let lastGuaranteedOut = 0;
      let lastCandidate: SwapRoute | null = null;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        lastCandidate = candidate;
        const tQuote = Date.now();
        try {
          const verified = await verifyExecutableRoute({
            route: candidate,
            amountIn: decision.amountIn,
            slippagePct: b.risk.slippage,
            account: live ? w.account : "paper.leef",
            snap: book,
            deadlineMs: 4_000,
          });
          const verifyMs = Date.now() - tQuote;
          timings.quoteVerifyMs += verifyMs;
          if (verified.trust !== "executable") {
            lastGateReason = "venue quote is not executable";
            journal({
              kind: "gate", gate: "swap", pass: false, attempt: i + 1,
              reason: lastGateReason, verifyMs, strategy: b.strategy, mode,
              ...routeJournalMeta(candidate, decision.amountIn, usdPriceOf(decision.tokenIn, book)),
              ...ctxOf(),
              leefUsd: book.leefUsd, waxUsd: book.waxUsd,
            });
            continue;
          }
          const verdict = exactSwapVerdict({
            snap: book,
            route: candidate,
            amountIn: decision.amountIn,
            expectedOut: verified.expectedOut,
            guaranteedOut: verified.guaranteedOut,
            minNetPct,
          });
          lastNetPct = verdict.exactNetPct;
          lastExpectedOut = verified.expectedOut;
          lastGuaranteedOut = verified.guaranteedOut;
          const venueTag = verified.exactness === "exact" ? "" : " · fresh-model venue";
          journal({
            kind: "gate", gate: "swap", pass: verdict.pass, attempt: i + 1,
            reason: verdict.reason, expectedOut: verified.expectedOut,
            guaranteedOut: verified.guaranteedOut, netPct: verdict.exactNetPct,
            exactness: verified.exactness, verifyMs, strategy: b.strategy, mode,
            modelOut: candidate.amountOut, venueImpactPct: verified.venueImpactPct,
            ...routeJournalMeta(candidate, decision.amountIn, usdPriceOf(decision.tokenIn, book)),
            ...ctxOf(),
            leefUsd: book.leefUsd, waxUsd: book.waxUsd,
          });
          if (!verdict.pass) {
            lastGateReason = verdict.reason;
            continue;
          }
          gated = {
            route: candidate,
            quote: verified.verified[0]?.alcor,
            expectedOut: verified.expectedOut,
            reason: `${verdict.reason}${venueTag}`,
          };
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "exact quote failed";
          journal({
            kind: "gate", gate: "swap", pass: false, attempt: i + 1,
            reason: `error: ${msg}`, strategy: b.strategy, mode,
            failureClass: classifyTradeError(err).code,
            ...(lastCandidate ? routeJournalMeta(lastCandidate, decision.amountIn, usdPriceOf(decision.tokenIn, book)) : {}),
          });
          const reason = `Exact-quote gate: ${msg}`;
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
          b.setLastReason(reason);
          return { kind: "hold", reason };
        }
      }
      if (!gated) {
        const reason = `Exact-quote gate: ${lastGateReason}${
          candidates.length > 1 ? ` (${candidates.length} candidates vetoed)` : ""
        }`;
        if (lastCandidate) {
          registerCounterfactual({
            cfKind: "swap",
            horizonMs: CF_HORIZON_MS,
            strategy: b.strategy,
            tokenIn: decision.tokenIn,
            tokenOut: decision.tokenOut,
            amountIn: decision.amountIn,
            sizeUsd: decision.amountIn * (usdPriceOf(decision.tokenIn, book) || 0),
            poolIds: lastCandidate.poolIds,
            venues: [...new Set(lastCandidate.legs.map((l) => l.venue ?? "alcor"))],
            routeSig: routeSignature(lastCandidate),
            predNetPct: lastNetPct,
            costsPct: 0,
            entryMarkUsd: usdPriceOf(decision.tokenOut, book),
            holdReasonClass: "EXACT_GATE_SWAP",
            ...ctxOf(),
          });
          captureFixture({
            kind: "gate_veto",
            book,
            strategy: b.strategy,
            mode,
            tokenIn: decision.tokenIn,
            tokenOut: decision.tokenOut,
            amountIn: decision.amountIn,
            routes: candidates,
            gate: {
              kind: "swap",
              expectedOut: lastExpectedOut,
              guaranteedOut: lastGuaranteedOut,
              minNetPct,
              pass: false,
              netPct: lastNetPct,
            },
            reason,
            ctx: ctxOf(),
          });
        }
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
        b.setLastReason(reason);
        return { kind: "hold", reason };
      }
      gateQuote = gated.quote;
      decision = {
        ...decision,
        route: { ...gated.route, amountOut: gated.expectedOut },
        reason: `${decision.reason} · ${gated.reason}`,
      };
    }
  }

  if (decision.kind === "buy") {
    const tRisk = Date.now();
    const governed = governTrade(book, balances, {
      tokenIn: quoteTok,
      tokenOut: baseTok,
      amountIn: decision.amountIn,
      expectedOut: decision.route.amountOut,
      expectedNetProfitUsd: decision.edge?.netProfitUsd ?? 0,
      kind: "profit",
      route: decision.route,
    });
    timings.riskMs = Date.now() - tRisk;
    if (!governed.allowed) {
      const reason = `Portfolio governor: ${governed.reason}`;
      registerCounterfactual({
        cfKind: "entry",
        horizonMs: CF_HORIZON_MS,
        strategy: b.strategy,
        tokenIn: quoteTok,
        tokenOut: baseTok,
        amountIn: decision.amountIn,
        sizeUsd: decision.amountIn * (bounds.quoteUsd),
        poolIds: decision.route.poolIds,
        venues: [...new Set(decision.route.legs.map((l) => l.venue ?? "alcor"))],
        routeSig: routeSignature(decision.route),
        predNetPct: decision.edge?.netEdgePct ?? 0,
        costsPct: 0,
        entryMarkUsd: usdPriceOf(baseTok, book) || book.leefUsd,
        holdReasonClass: "GOVERNOR",
        ...ctxOf(),
      });
      b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
      b.setLastReason(reason);
      return { kind: "hold", reason };
    }
    if (governed.allowedAmountIn + 1e-12 < decision.amountIn) {
      const resized = bestExecutionRoute(
        book.pools,
        book.aux,
        governed.allowedAmountIn,
        quoteTok,
        baseTok,
      );
      if (!resized || governed.allowedAmountIn < bounds.minIn) {
        const reason = "Portfolio governor reserve leaves no economically viable clip";
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: book.leefUsd });
        b.setLastReason(reason);
        return { kind: "hold", reason };
      }
      decision = {
        ...decision,
        amountIn: governed.allowedAmountIn,
        route: resized,
        reason: `${decision.reason} · ${governed.reason}`,
      };
      // Governor resized AFTER the exact gate — the gate-approved quote is
      // for the old size. Discard it; the signer re-quotes at the new size.
      gateQuote = undefined;
    }
  }

  // WAX resource preflight: never sign a live trade on an exhausted account.
  if (
    live &&
    (decision.kind === "buy" || decision.kind === "sell" || decision.kind === "arb" || decision.kind === "swap")
  ) {
    const block = waxResourceBlock(w.cpuPct, w.netPct, w.ramPct);
    if (block) {
      b.pushDecision({ kind: "hold", mode, reason: block, priceUsd: snap.leefUsd });
      b.setLastReason(block);
      return { kind: "hold", reason: block };
    }
  }

  try {
    if (decision.kind === "buy") {
      const minOut = decision.route.amountOut * (1 - b.risk.slippage / 100);
      let amountLeef = minOut;
      let quoteSpent = decision.amountIn;
      let txid: string | undefined;
      let note = "";
      let feeInfo: { amount: number; symbol: string } | undefined;
      let execStatus: "confirmed" | "included" | "unknown" | "paper" = live ? "unknown" : "paper";
      const tExec = Date.now();
      if (live) {
        if (exceedsMaxPositionUsd({
          snap: book,
          base: b.base || "LEEF",
          risk: b.risk,
          position: b.position,
          extraBaseAmount: amountLeef,
        })) {
          const reason = `Final check: fill would exceed $${b.risk.maxPositionUsd.toFixed(0)} max position`;
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
          b.setLastReason(reason);
          return { kind: "hold", reason };
        }
        const signingIntent: BotTradeIntent = {
          action: "buy",
          tokenIn: quoteTok,
          tokenOut: baseTok,
          amountIn: decision.amountIn,
          expectedOut: decision.route.amountOut,
          sizeUsd: decision.amountIn * bounds.quoteUsd,
          strategy: b.strategy,
          base: baseTok,
          quote: quoteTok,
          leefUsd: book.leefUsd,
          waxUsd: book.waxUsd,
          ...(decision.edge?.netEdgePct != null ? { predEdgePct: decision.edge.netEdgePct } : {}),
          ...routeIntentMeta(decision.route),
        };
        if (!beginSigning(w.account, signingIntent)) return decision;
        const tSign = Date.now();
        try {
          const exec = await signAndPushSwap({
            account: w.account,
            capitalManaged: true,
            permission: w.permission,
            route: decision.route,
            amountIn: decision.amountIn,
            slippagePct: b.risk.slippage,
            snap: book,
            preQuoted: gateQuote,
          });
          timings.signMs = Date.now() - tSign;
          timings.broadcastMs = timings.signMs;
          txid = exec.txid;
          feeInfo = exec.platformFee;
          markBroadcast(txid);
          amountLeef = exec.expectedOut > 0 ? exec.expectedOut : minOut;
          const tConf = Date.now();
          const rec = await waitForTransaction(txid, { budgetMs: 1_200, attempts: 3, delayMs: 200 });
          timings.confirmationMs = Date.now() - tConf;
          if (rec.status === "failed") {
            markFailed(txid);
            throw new Error(rec.error);
          }
          if (rec.status === "confirmed") {
            const baseMeta = metaOf(baseTok, book);
            const quoteMeta = metaOf(quoteTok, book);
            const actual = assetDelta(rec.transfers, w.account, baseMeta.symbol, baseMeta.contract);
            const spent = assetDelta(rec.transfers, w.account, quoteMeta.symbol, quoteMeta.contract);
            const exactInputDebit = matchesExactDebit(spent, decision.amountIn, quoteMeta.decimals);
            if (actual > 0 && exactInputDebit) {
              amountLeef = actual;
              quoteSpent = -spent;
              note = " · confirmed on-chain";
              execStatus = "confirmed";
            } else {
              markUnknown(txid);
              note = " · transfer details do not match the expected token pair";
              void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
            }
          } else {
            markUnknown(txid);
            note = " · broadcast, transfer reconciliation pending — not retrying";
            void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
          }
        } catch (err) {
          if (live && pendingTxid() && retainUnknownBroadcast({
            action: "buy",
            account: w.account,
            base: b.base || "LEEF",
            quote: b.quote || "WAX",
            strategy: b.strategy,
            snapshot: book,
            tokenIn: quoteTok,
            tokenOut: baseTok,
            amountIn: decision.amountIn,
            expectedOut: decision.route.amountOut,
            sizeUsd: decision.amountIn * bounds.quoteUsd,
            latencyMs: Date.now() - cycleT0,
            route: decision.route,
            predEdgePct: decision.edge?.netEdgePct,
            context: ctxOf(),
          })) return decision;
          abortSigning();
          throw err;
        }
      } else {
        // Paper fills pay the platform fee too — paper P&L must match live economics.
        const feeSpec = platformFeeOn(amountLeef, metaOf(baseTok, book));
        if (feeSpec) amountLeef -= feeSpec.amount;
        w.applyPaperFill(b.quote || "WAX", decision.amountIn, b.base || "LEEF", amountLeef);
      }
      if (live && execStatus !== "confirmed") {
        const reason = `Buy broadcast ${txid ? txid.slice(0, 10) + "…" : ""} is not yet transfer-settled. Estimated router output is not booked as a position or P&L.`;
        b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, b.stats.lastPnlUsd));
        b.clearRejectionStreak();
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd, txid });
        journal({
          kind: "execution", action: "buy", strategy: b.strategy, mode,
          tokenIn: quoteTok, tokenOut: baseTok,
          amountIn: decision.amountIn, expectedOut: decision.route.amountOut,
          txid, status: "unknown",
          predEdgePct: decision.edge?.netEdgePct,
          latencyMs: Date.now() - tExec,
          ...routeJournalMeta(decision.route, quoteSpent, bounds.quoteUsd),
          ...ctxOf(), leefUsd: snap.leefUsd, waxUsd: book.waxUsd,
        });
        return decision;
      }

      // Average into an existing position (DCA) or open a fresh one.
      // Costs are USD: quote-side spend × the quote token's oracle price,
      // base-side marks × the base token's oracle price — no WAX/LEEF wiring.
      const quoteUsdPx = bounds.quoteUsd;
      const baseUsdPx = usdPriceOf(b.base || "LEEF", book) || snap.leefUsd;
      const prev = b.position;
      const position: Position = prev
        ? {
            amountLeef: prev.amountLeef + amountLeef,
            entryUsd:
              (prev.entryCostUsd + quoteSpent * quoteUsdPx) /
              Math.max(prev.amountLeef + amountLeef, 1e-9),
            entryCostUsd: prev.entryCostUsd + quoteSpent * quoteUsdPx,
            entryWax: prev.entryWax + quoteSpent,
            since: prev.since,
            highUsd: Math.max(prev.highUsd, baseUsdPx),
            mode,
            // Weight the predicted edge by the new capital entering.
            predEdgePct:
              decision.edge != null
                ? ((prev.predEdgePct ?? decision.edge.netEdgePct) * prev.entryWax +
                    decision.edge.netEdgePct * quoteSpent) /
                  Math.max(prev.entryWax + quoteSpent, 1e-9)
                : prev.predEdgePct,
            strategy: prev.strategy ?? b.strategy,
          }
        : {
            amountLeef,
            entryUsd: baseUsdPx,
            entryCostUsd: quoteSpent * quoteUsdPx,
            entryWax: quoteSpent,
            since: Date.now(),
            highUsd: baseUsdPx,
            mode,
            predEdgePct: decision.edge?.netEdgePct,
            strategy: b.strategy,
          };
      b.setPosition(position);
      b.setGridAnchor(baseUsdPx);
      b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, b.stats.lastPnlUsd));
      b.clearRejectionStreak();
      b.pushDecision({
        kind: "buy",
        mode,
        reason: decision.reason + note,
        priceUsd: snap.leefUsd,
        txid,
      });
      if (live && execStatus === "confirmed" && txid && !markTradeStateApplied(txid)) {
        markUnknown(txid);
        const reason = "BUY fill is confirmed, but the persisted recovery marker could not be saved. Live capital remains locked.";
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
        return { kind: "hold", reason };
      }
      journal({
        kind: "execution", action: "buy", strategy: b.strategy, mode,
        tokenIn: quoteTok, tokenOut: baseTok,
        amountIn: quoteSpent, expectedOut: decision.route.amountOut,
        actualOut: amountLeef, txid, status: execStatus,
        predEdgePct: decision.edge?.netEdgePct,
        latencyMs: live ? Date.now() - tExec : undefined,
        platformFeeAmount: feeInfo?.amount,
        platformFeeToken: feeInfo?.symbol,
        platformFeeCollected:
          live && execStatus === "confirmed" && feeInfo ? true : undefined,
        ...routeJournalMeta(decision.route, quoteSpent, bounds.quoteUsd),
        ...ctxOf(),
        leefUsd: snap.leefUsd, waxUsd: book.waxUsd,
      });
      if (live && execStatus === "confirmed" && txid) {
        const released = await releaseBotCapitalAfterJournal(txid, "buy");
        if (!released) {
          const reason = "BUY transfers are confirmed, but its execution journal row is not durable. Live capital remains locked for recovery.";
          b.setLastReason(reason);
          b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
          return { kind: "hold", reason };
        }
      }
      if (live && execStatus === "confirmed") {
        noteSelfImpact(
          book,
          decision.route.poolIds[0],
          "buy",
          quoteSpent * (bounds.quoteUsd),
          quoteTok,
          baseTok,
        );
      }
      captureFixture({
        kind: "execution",
        book,
        strategy: b.strategy,
        mode,
        tokenIn: quoteTok,
        tokenOut: baseTok,
        amountIn: quoteSpent,
        routes: [decision.route],
        reason: decision.reason,
        ctx: ctxOf(),
      });
      toast({
        title: `${live ? "Live" : "Paper"} buy · ${fmtNum(amountLeef, { compact: true })} LEEF`,
        description: decision.reason + note + (txid ? ` · tx ${txid.slice(0, 10)}…` : ""),
      });
      return decision;
    }

    if (decision.kind === "sell") {
      const position = b.position;
      // Sell proceeds land in the CONFIGURED quote token (WAX by default) —
      // the confirmed delta and the USD conversion must follow it, not WAX.
      const sellQuoteMeta = metaOf(quoteTok, book);
      let quoteOut = decision.route.amountOut;
      let txid: string | undefined;
      let note = "";
      let feeInfo: { amount: number; symbol: string } | undefined;
      let execStatus: "confirmed" | "included" | "unknown" | "paper" = live ? "unknown" : "paper";
      const t0 = Date.now();
      if (live) {
        const signingIntent: BotTradeIntent = {
          action: "sell",
          tokenIn: baseTok,
          tokenOut: quoteTok,
          amountIn: decision.amountLeef,
          expectedOut: decision.route.amountOut,
          sizeUsd: decision.amountLeef * (usdPriceOf(baseTok, book) || book.leefUsd),
          strategy: b.strategy,
          base: baseTok,
          quote: quoteTok,
          leefUsd: book.leefUsd,
          waxUsd: book.waxUsd,
          ...(position?.predEdgePct != null ? { predEdgePct: position.predEdgePct } : {}),
          ...routeIntentMeta(decision.route),
        };
        if (!beginSigning(w.account, signingIntent)) return decision;
        const tSign = Date.now();
        try {
          const exec = await signAndPushSwap({
            account: w.account,
            capitalManaged: true,
            permission: w.permission,
            route: decision.route,
            amountIn: decision.amountLeef,
            slippagePct: b.risk.slippage,
            snap: book,
          });
          timings.signMs = Date.now() - tSign;
          timings.broadcastMs = timings.signMs;
          txid = exec.txid;
          feeInfo = exec.platformFee;
          markBroadcast(txid);
          if (exec.expectedOut > 0) quoteOut = exec.expectedOut;
          const tConf = Date.now();
          const rec = await waitForTransaction(txid, { budgetMs: 1_200, attempts: 3, delayMs: 200 });
          timings.confirmationMs = Date.now() - tConf;
          if (rec.status === "failed") {
            markFailed(txid);
            throw new Error(rec.error);
          }
          if (rec.status === "confirmed") {
            const baseMeta = metaOf(b.base || "LEEF", book);
            const actualIn = assetDelta(rec.transfers, w.account, baseMeta.symbol, baseMeta.contract);
            const actualOut = assetDelta(rec.transfers, w.account, sellQuoteMeta.symbol, sellQuoteMeta.contract);
            const fullPositionDebited = matchesExactDebit(actualIn, decision.amountLeef, baseMeta.decimals);
            if (fullPositionDebited && actualOut > 0) {
              quoteOut = actualOut;
              note = " · confirmed on-chain";
              execStatus = "confirmed";
            } else {
              markUnknown(txid);
              note = " · transfer details do not match the expected token pair";
              void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
            }
          } else {
            markUnknown(txid);
            note = " · broadcast, transfer reconciliation pending — not retrying";
            void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
          }
        } catch (err) {
          if (live && pendingTxid() && retainUnknownBroadcast({
            action: "sell",
            account: w.account,
            base: b.base || "LEEF",
            quote: b.quote || "WAX",
            strategy: b.strategy,
            snapshot: book,
            tokenIn: baseTok,
            tokenOut: quoteTok,
            amountIn: decision.amountLeef,
            expectedOut: decision.route.amountOut,
            sizeUsd: decision.amountLeef * (usdPriceOf(baseTok, book) || book.leefUsd),
            latencyMs: Date.now() - t0,
            route: decision.route,
            predEdgePct: position?.predEdgePct,
            context: ctxOf(),
          })) return decision;
          abortSigning();
          throw err;
        }
      } else {
        const feeSpec = platformFeeOn(quoteOut, metaOf(quoteTok, book));
        if (feeSpec) quoteOut -= feeSpec.amount;
        w.applyPaperFill(b.base || "LEEF", decision.amountLeef, b.quote || "WAX", quoteOut);
      }
      if (live && execStatus !== "confirmed") {
        const reason = `Sell broadcast ${txid ? txid.slice(0, 10) + "…" : ""} is not yet fully settled for the entire tracked position. The position and realized P&L remain unchanged.`;
        b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, b.stats.lastPnlUsd));
        b.clearRejectionStreak();
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd, txid });
        journal({
          kind: "execution", action: "sell", strategy: position?.strategy ?? b.strategy, mode,
          tokenIn: b.base || "LEEF", tokenOut: b.quote || "WAX",
          amountIn: decision.amountLeef, expectedOut: decision.route.amountOut,
          txid, status: "unknown",
          latencyMs: Date.now() - t0,
          ...routeJournalMeta(decision.route, decision.amountLeef, usdPriceOf(b.base || "LEEF", book) || book.leefUsd),
          ...ctxOf(), leefUsd: snap.leefUsd, waxUsd: book.waxUsd,
        });
        return decision;
      }
      const pnlUsd = position ? quoteOut * bounds.quoteUsd - position.entryCostUsd : 0;
      b.setPosition(null);
      b.setGridAnchor(usdPriceOf(b.base || "LEEF", book) || snap.leefUsd);
      b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, pnlUsd));
      b.recordResult(pnlUsd, equityUsd + pnlUsd, mode);
      // A successful execution breaks the consecutive-rejection run.
      b.clearRejectionStreak();
      // Calibration: predicted edge (stored at entry) vs the realized edge.
      b.recordStrategyPerf(position?.strategy ?? b.strategy, {
        pnlUsd,
        predEdgePct: position?.predEdgePct ?? null,
        realEdgePct:
          position && position.entryCostUsd > 0 ? (pnlUsd / position.entryCostUsd) * 100 : 0,
        latencyMs: live ? Date.now() - t0 : null,
      }, mode);
      b.pushDecision({
        kind: "sell",
        mode,
        reason: decision.reason + note,
        priceUsd: snap.leefUsd,
        txid,
        pnlUsd,
      });
      if (live && execStatus === "confirmed" && txid && !markTradeStateApplied(txid)) {
        markUnknown(txid);
        const reason = "SELL fill is confirmed, but the persisted recovery marker could not be saved. Live capital remains locked.";
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
        return { kind: "hold", reason };
      }
      journal({
        kind: "execution", action: "sell", strategy: position?.strategy ?? b.strategy, mode,
        tokenIn: b.base || "LEEF", tokenOut: b.quote || "WAX",
        amountIn: decision.amountLeef, expectedOut: decision.route.amountOut,
        actualOut: quoteOut, txid, status: execStatus, pnlUsd,
        platformFeeAmount: feeInfo?.amount,
        platformFeeToken: feeInfo?.symbol,
        platformFeeCollected:
          live && execStatus === "confirmed" && feeInfo ? true : undefined,
        predEdgePct: position?.predEdgePct ?? undefined,
        realEdgePct:
          position && position.entryCostUsd > 0
            ? (pnlUsd / position.entryCostUsd) * 100
            : undefined,
        latencyMs: live ? Date.now() - t0 : undefined,
        ...routeJournalMeta(
          decision.route,
          decision.amountLeef,
          usdPriceOf(b.base || "LEEF", book) || book.leefUsd,
        ),
        ...ctxOf(),
        leefUsd: snap.leefUsd, waxUsd: book.waxUsd,
      });
      if (live && execStatus === "confirmed" && txid) {
        const released = await releaseBotCapitalAfterJournal(txid, "sell");
        if (!released) {
          const reason = "SELL transfers are confirmed, but its execution journal row is not durable. Live capital remains locked for recovery.";
          b.setLastReason(reason);
          b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
          return { kind: "hold", reason };
        }
      }
      if (live && execStatus === "confirmed") {
        noteSelfImpact(
          book,
          decision.route.poolIds[0],
          "sell",
          decision.amountLeef * (usdPriceOf(b.base || "LEEF", book) || book.leefUsd),
          b.base || "LEEF",
          b.quote || "WAX",
        );
      }
      captureFixture({
        kind: "execution",
        book,
        strategy: position?.strategy ?? b.strategy,
        mode,
        tokenIn: b.base || "LEEF",
        tokenOut: b.quote || "WAX",
        amountIn: decision.amountLeef,
        routes: [decision.route],
        reason: decision.reason,
        ctx: ctxOf(),
      });
      toast({
        title: `${live ? "Live" : "Paper"} sell · ${fmtNum(quoteOut, { digits: 2 })} ${quoteTok} · ${
          pnlUsd >= 0 ? "+" : ""
        }$${pnlUsd.toFixed(2)}`,
        description: decision.reason + note + (txid ? ` · tx ${txid.slice(0, 10)}…` : ""),
        variant: pnlUsd < 0 ? "destructive" : "default",
      });
      return decision;
    }

    if (decision.kind === "swap") {
      let txid: string | undefined;
      let note = "";
      let outAmt = decision.route.amountOut;
      let feeInfo: { amount: number; symbol: string } | undefined;
      let execStatus: "confirmed" | "included" | "unknown" | "paper" = live ? "unknown" : "paper";
      const tExec = Date.now();
      if (live) {
        const signingIntent: BotTradeIntent = {
          action: "swap",
          tokenIn: decision.tokenIn,
          tokenOut: decision.tokenOut,
          amountIn: decision.amountIn,
          expectedOut: decision.route.amountOut,
          sizeUsd: decision.amountIn * (usdPriceOf(decision.tokenIn, book) || 0),
          strategy: b.strategy,
          base: baseTok,
          quote: quoteTok,
          leefUsd: book.leefUsd,
          waxUsd: book.waxUsd,
          ...(decision.opportunity?.expectedNetEdgePct != null
            ? { predEdgePct: decision.opportunity.expectedNetEdgePct }
            : {}),
          ...routeIntentMeta(decision.route),
        };
        if (!beginSigning(w.account, signingIntent)) return decision;
        try {
          const exec = await signAndPushSwap({
            account: w.account,
            capitalManaged: true,
            permission: w.permission,
            route: decision.route,
            amountIn: decision.amountIn,
            slippagePct: b.risk.slippage,
            snap: book,
            preQuoted: gateQuote,
          });
          txid = exec.txid;
          feeInfo = exec.platformFee;
          markBroadcast(txid);
          if (exec.expectedOut > 0) outAmt = exec.expectedOut;
          const rec = await waitForTransaction(txid, { budgetMs: 1_200, attempts: 3, delayMs: 200 });
          if (rec.status === "failed") {
            markFailed(txid);
            throw new Error(rec.error);
          }
          if (rec.status === "confirmed") {
            const inMeta = metaOf(decision.tokenIn, book);
            const outMeta = metaOf(decision.tokenOut, book);
            const actualIn = assetDelta(rec.transfers, w.account, inMeta.symbol, inMeta.contract);
            const actualOut = assetDelta(rec.transfers, w.account, outMeta.symbol, outMeta.contract);
            if (actualIn < 0 && actualOut > 0) {
              outAmt = actualOut;
              note = " · confirmed on-chain";
              execStatus = "confirmed";
            } else {
              markUnknown(txid);
              note = " · transfer details do not match the expected token pair";
              void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
            }
          } else {
            markUnknown(txid);
            note = " · broadcast, transfer reconciliation pending — not retrying";
            void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
          }
        } catch (err) {
          if (live && pendingTxid() && retainUnknownBroadcast({
            action: "swap",
            account: w.account,
            base: b.base || "LEEF",
            quote: b.quote || "WAX",
            strategy: b.strategy,
            snapshot: book,
            tokenIn: decision.tokenIn,
            tokenOut: decision.tokenOut,
            amountIn: decision.amountIn,
            expectedOut: decision.route.amountOut,
            sizeUsd: decision.amountIn * (usdPriceOf(decision.tokenIn, book) || 0),
            latencyMs: Date.now() - tExec,
            route: decision.route,
            predEdgePct: decision.opportunity?.expectedNetEdgePct,
            context: ctxOf(),
          })) return decision;
          abortSigning();
          throw err;
        }
      } else {
        const feeSpec = platformFeeOn(outAmt, metaOf(decision.tokenOut, book));
        if (feeSpec) outAmt -= feeSpec.amount;
        w.applyPaperFill(decision.tokenIn, decision.amountIn, decision.tokenOut, outAmt);
      }
      if (live && execStatus !== "confirmed") {
        const reason = `Swap broadcast ${txid ? txid.slice(0, 10) + "…" : ""} is awaiting transfer settlement. Router estimates are not counted as realized P&L.`;
        b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, b.stats.lastPnlUsd));
        b.clearRejectionStreak();
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd, txid });
        journal({
          kind: "execution", action: "swap", strategy: b.strategy, mode,
          tokenIn: decision.tokenIn, tokenOut: decision.tokenOut,
          amountIn: decision.amountIn, expectedOut: decision.route.amountOut,
          txid, status: "unknown", latencyMs: Date.now() - tExec,
          ...routeJournalMeta(decision.route, decision.amountIn, usdPriceOf(decision.tokenIn, book) || 0),
          ...ctxOf(), leefUsd: snap.leefUsd, waxUsd: book.waxUsd,
        });
        return decision;
      }
      const inUsd = decision.amountIn * (usdPriceOf(decision.tokenIn, book) || 0);
      const outUsd = outAmt * (usdPriceOf(decision.tokenOut, book) || 0);
      const tapePnl = outUsd - inUsd;
      b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, tapePnl));
      b.clearRejectionStreak();
      if (b.strategy === "volume" || /Volume tape|Unleashed tape/i.test(decision.reason)) {
        b.recordVolume(inUsd + outUsd, -tapePnl);
        b.recordResult(tapePnl, equityUsd + tapePnl, mode);
      }
      b.pushDecision({
        kind: "swap",
        mode,
        reason: decision.reason + note,
        priceUsd: snap.leefUsd,
        txid,
        pnlUsd: tapePnl,
      });
      if (live && execStatus === "confirmed" && txid && !markTradeStateApplied(txid)) {
        markUnknown(txid);
        const reason = "SWAP fill is confirmed, but the persisted recovery marker could not be saved. Live capital remains locked.";
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
        return { kind: "hold", reason };
      }
      journal({
        kind: "execution", action: "swap", strategy: b.strategy, mode,
        tokenIn: decision.tokenIn, tokenOut: decision.tokenOut,
        amountIn: decision.amountIn, expectedOut: decision.route.amountOut,
        actualOut: outAmt, txid, status: execStatus, pnlUsd: tapePnl,
        platformFeeAmount: feeInfo?.amount,
        platformFeeToken: feeInfo?.symbol,
        platformFeeCollected:
          live && execStatus === "confirmed" && feeInfo ? true : undefined,
        realEdgePct: inUsd > 0 ? (tapePnl / inUsd) * 100 : undefined,
        latencyMs: live ? Date.now() - tExec : undefined,
        ...routeJournalMeta(
          decision.route,
          decision.amountIn,
          usdPriceOf(decision.tokenIn, book) || 0,
        ),
        ...ctxOf(),
        leefUsd: snap.leefUsd, waxUsd: book.waxUsd,
      });
      if (live && execStatus === "confirmed" && txid) {
        const released = await releaseBotCapitalAfterJournal(txid, "swap");
        if (!released) {
          const reason = "SWAP transfers are confirmed, but its execution journal row is not durable. Live capital remains locked for recovery.";
          b.setLastReason(reason);
          b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
          return { kind: "hold", reason };
        }
      }
      if (live && execStatus === "confirmed") {
        noteSelfImpact(
          book,
          decision.route.poolIds[0],
          "swap",
          inUsd,
          decision.tokenIn,
          decision.tokenOut,
        );
      }
      captureFixture({
        kind: "execution",
        book,
        strategy: b.strategy,
        mode,
        tokenIn: decision.tokenIn,
        tokenOut: decision.tokenOut,
        amountIn: decision.amountIn,
        routes: [decision.route],
        reason: decision.reason,
        ctx: ctxOf(),
      });
      toast({
        title: `${live ? "Live" : "Unsigned"} ${decision.tokenIn}→${decision.tokenOut}`,
        description: decision.reason + note + (txid ? ` · tx ${txid.slice(0, 10)}…` : ""),
      });
      return decision;
    }

    if (decision.kind === "arb") {
      let plan = decision.plan;
      // The arb is denominated in the plan's quote token (ANY configured
      // quote — WAX by default). The USD mark comes from the risk bounds
      // (oracle-gated, fail-closed); it is never assumed to be the WAX mark.
      const qSym = plan.quoteToken.symbol.toUpperCase();
      const qContract = plan.quoteToken.contract;
      const quoteMarkUsd = bounds.quoteUsd;
      // The hard floor this arb must enforce on-chain: spread arbs enforce the
      // profit floor; volume echoes enforce the loss budget (negative floor).
      // The decision's arbKind (not the globally selected strategy) decides —
      // the auto strategy emits both kinds.
      const isEcho =
        decision.arbKind === "volume" || (decision.arbKind == null && b.strategy === "volume");
      const floorPct = isEcho ? -b.risk.maxEchoLossPct : b.risk.minEdgePct;
      {
        try {
          // Always re-quote through Alcor's CLMM router — the local
          // constant-product estimate is not what the chain will fill.
          plan = await quoteArbPlan(
            plan,
            live ? w.account : "paper.leef",
            b.risk.slippage,
            floorPct,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Alcor router failed";
          b.pushDecision({ kind: "error", mode, reason: msg, priceUsd: snap.leefUsd });
          b.setLastReason(msg);
          toast({ title: "Volume quote failed", description: msg, variant: "destructive" });
          return decision;
        }
        const costPct = (1 - plan.quoteOut / plan.quoteIn) * 100;
        if (isEcho && costPct > b.risk.maxEchoLossPct) {
          // Real round-trip cost exceeds the budget — skip, don't burn CPU.
          const reason = `Alcor round-trip costs ${costPct.toFixed(2)}% — above the ${b.risk.maxEchoLossPct}% budget`;
          b.setLastReason(reason);
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
          return { kind: "hold", reason };
        }
        const arbGuard = validateArbQuote({
          quoteIn: plan.quoteIn,
          quoteOut: plan.quoteOut,
          baseOut: plan.quotedBase ?? plan.baseMid,
          baseSold: plan.sellLegs?.reduce((s, l) => s + (parseAssetAmount(l.input) || 0), 0) ?? plan.baseMid,
          buyPoolId: plan.buyPool.id,
          sellPoolId: plan.sellPool.id,
          buyLegs: plan.buyLegs ?? [],
          sellLegs: plan.sellLegs ?? [],
          snap: book,
          minProfitPct: isEcho ? -b.risk.maxEchoLossPct : Math.max(MIN_PROFIT_ARB_NET_PCT, b.risk.minEdgePct, b.risk.minNetEdgePct),
          allowSamePool: isEcho,
        });
        if (!arbGuard.ok) {
          const reason = `Arb guardrail blocked — ${arbGuard.reason}`;
          b.setLastReason(reason);
          b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
          return { kind: "hold", reason };
        }
        // Transaction-level invariant, checked on the ENFORCED memo min-outs
        // (not the quoted output) before we ask for any signature. The signer
        // re-checks the same invariant at the signing boundary.
        if (live) {
          const floorViolation = arbFloorViolation({
            quoteIn: plan.quoteIn,
            minProfitPct: floorPct,
            buyLegs: plan.buyLegs ?? [],
            sellLegs: plan.sellLegs ?? [],
            account: w.account,
            quote: { symbol: qSym, contract: qContract },
            base: { symbol: plan.baseToken.symbol, contract: plan.baseToken.contract },
          });
          if (floorViolation) {
            const reason = `Arb blocked — ${floorViolation}`;
            b.setLastReason(reason);
            b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd });
            return { kind: "hold", reason };
          }
        }
      }
      let txid: string | undefined;
      let note = "";
      let feeInfo: { amount: number; symbol: string } | undefined;
      let execStatus: "confirmed" | "included" | "unknown" | "paper" = live ? "unknown" : "paper";
      /** Net quote-token delta read from the confirmed transaction (null = estimate). */
      let realizedQuote: number | null = null;
      const t0 = Date.now();
      if (live) {
        const signingIntent: BotTradeIntent = {
          action: "arb",
          tokenIn: qSym,
          tokenOut: qSym,
          amountIn: plan.quoteIn,
          expectedOut: plan.quoteOut,
          sizeUsd: plan.quoteIn * quoteMarkUsd,
          strategy: b.strategy,
          base: baseTok,
          quote: quoteTok,
          leefUsd: book.leefUsd,
          waxUsd: book.waxUsd,
          predEdgePct: plan.profitPct * 100,
          poolIds: [plan.buyPool.id, plan.sellPool.id],
          hops: 2,
          venues: ["alcor"],
        };
        if (!beginSigning(w.account, signingIntent)) return decision;
        const tSign = Date.now();
        try {
          const res = await signAndPushArb({
            account: w.account,
            capitalManaged: true,
            permission: w.permission,
            plan,
            minProfitPct: floorPct,
            snap,
          });
          timings.signMs = Date.now() - tSign;
          timings.broadcastMs = timings.signMs;
          txid = res.txid;
          feeInfo = res.platformFee;
          markBroadcast(txid);
          const tConf = Date.now();
          const rec = await waitForTransaction(txid, { budgetMs: 1_200, attempts: 3, delayMs: 200 });
          timings.confirmationMs = Date.now() - tConf;
          if (rec.status === "failed") {
            markFailed(txid);
            throw new Error(rec.error);
          }
          if (rec.status === "confirmed") {
            const spent = rec.transfers.some((t) => t.contract === qContract && t.symbol === qSym && t.from === w.account);
            const received = rec.transfers.some((t) => t.contract === qContract && t.symbol === qSym && t.to === w.account);
            if (spent && received) {
              realizedQuote = assetDelta(rec.transfers, w.account, qSym, qContract);
              note = " · confirmed on-chain";
              execStatus = "confirmed";
            } else {
              markUnknown(txid);
              note = " · quote-token transfers are incomplete";
              void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
            }
          } else {
            markUnknown(txid);
            note = " · broadcast, transfer reconciliation pending — not retrying";
            void pollUnknown(txid, { snapshot: book, account: w.account, base: b.base || "LEEF", quote: b.quote || "WAX", strategy: b.strategy });
          }
        } catch (err) {
          if (live && pendingTxid() && retainUnknownBroadcast({
            action: "arb",
            account: w.account,
            base: b.base || "LEEF",
            quote: b.quote || "WAX",
            strategy: b.strategy,
            snapshot: book,
            tokenIn: qSym,
            tokenOut: qSym,
            amountIn: plan.quoteIn,
            expectedOut: plan.quoteOut,
            sizeUsd: plan.quoteIn * quoteMarkUsd,
            latencyMs: Date.now() - t0,
            predEdgePct: plan.profitPct * 100,
            poolIds: [plan.buyPool.id, plan.sellPool.id],
            hops: 2,
            venues: ["alcor"],
            context: ctxOf(),
          })) return decision;
          abortSigning();
          throw err;
        }
      } else {
        // Same symbol in and out — the fill nets the profit onto the balance.
        const feeSpec = platformFeeOn(plan.quoteOut, metaOf(qSym, book));
        w.applyPaperFill(qSym, plan.quoteIn, qSym, plan.quoteOut - (feeSpec?.amount ?? 0));
      }
      if (live && execStatus !== "confirmed") {
        const reason = `Arbitrage broadcast ${txid ? txid.slice(0, 10) + "…" : ""} is awaiting exact quote-token transfer settlement. Estimated spread is not booked as realized P&L.`;
        b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, b.stats.lastPnlUsd));
        b.clearRejectionStreak();
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode, reason, priceUsd: snap.leefUsd, txid });
        journal({
          kind: "execution", action: "arb", strategy: b.strategy, mode,
          tokenIn: qSym, tokenOut: qSym, amountIn: plan.quoteIn,
          expectedOut: plan.quoteOut, txid, status: "unknown",
          predEdgePct: plan.profitPct * 100, latencyMs: Date.now() - t0,
          poolIds: [plan.buyPool.id, plan.sellPool.id], hops: 2, venues: ["alcor"],
          sizeUsd: plan.quoteIn * quoteMarkUsd,
          ...ctxOf(), leefUsd: snap.leefUsd, waxUsd: snap.waxUsd,
        });
        return decision;
      }
      const pnlUsd =
        realizedQuote != null
          ? realizedQuote * quoteMarkUsd
          : (plan.quoteOut - plan.quoteIn) * quoteMarkUsd;
      b.markTrade(adaptiveCooldownSec(b.risk.cooldownSec, b.strategy, pnlUsd));
      const arbNotionalUsd = plan.quoteIn * quoteMarkUsd;
      const arbPlatFeeUsd = (feeInfo?.amount ?? plan.quoteOut * 0.00001) * quoteMarkUsd;
      const arbLpFeeUsd = arbNotionalUsd * ((plan.buyPool.fee + plan.sellPool.fee) / 1_000_000);
      b.recordResult(pnlUsd, equityUsd + pnlUsd, mode, { lpFeesUsd: arbLpFeeUsd, platformFeeUsd: arbPlatFeeUsd });
      // A successful execution breaks the consecutive-rejection run.
      b.clearRejectionStreak();
      // Calibration: the router-quoted edge vs what the chain actually paid.
      b.recordStrategyPerf(b.strategy, {
        pnlUsd,
        predEdgePct: plan.profitPct * 100,
        realEdgePct:
          (realizedQuote != null ? realizedQuote / plan.quoteIn : plan.quoteOut / plan.quoteIn - 1) * 100,
        latencyMs: live ? Date.now() - t0 : null,
      }, mode);
      if (isEcho) {
        b.recordVolume((plan.quoteIn + plan.quoteOut) * quoteMarkUsd, -pnlUsd);
      }
      b.pushDecision({
        kind: "arb",
        mode,
        reason: decision.reason + note,
        priceUsd: snap.leefUsd,
        txid,
        pnlUsd,
      });
      if (live && execStatus === "confirmed" && txid && !markTradeStateApplied(txid)) {
        markUnknown(txid);
        const reason = "ARB fill is confirmed, but the persisted recovery marker could not be saved. Live capital remains locked.";
        b.setLastReason(reason);
        b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
        return { kind: "hold", reason };
      }
      journal({
        kind: "execution", action: "arb", strategy: b.strategy, mode,
        tokenIn: qSym, tokenOut: qSym,
        amountIn: plan.quoteIn, expectedOut: plan.quoteOut,
        actualOut: realizedQuote ?? undefined, txid, status: execStatus, pnlUsd,
        predEdgePct: plan.profitPct * 100,
        realEdgePct:
          (realizedQuote != null ? realizedQuote / plan.quoteIn : plan.quoteOut / plan.quoteIn - 1) * 100,
        platformFeeAmount: feeInfo?.amount,
        platformFeeToken: feeInfo?.symbol,
        platformFeeCollected:
          live && execStatus === "confirmed" && feeInfo ? true : undefined,
        latencyMs: live ? Date.now() - t0 : undefined,
        poolIds: [plan.buyPool.id, plan.sellPool.id],
        hops: 2,
        venues: ["alcor"],
        sizeUsd: plan.quoteIn * quoteMarkUsd,
        ...ctxOf(),
        leefUsd: snap.leefUsd, waxUsd: snap.waxUsd,
      });
      if (live && execStatus === "confirmed" && txid) {
        const released = await releaseBotCapitalAfterJournal(txid, "arb");
        if (!released) {
          const reason = "ARB transfers are confirmed, but its execution journal row is not durable. Live capital remains locked for recovery.";
          b.setLastReason(reason);
          b.pushDecision({ kind: "hold", mode: "live", reason, priceUsd: snap.leefUsd, txid });
          return { kind: "hold", reason };
        }
      }
      if (live && execStatus === "confirmed") {
        noteSelfImpact(book, plan.buyPool.id, "arb", plan.quoteIn * quoteMarkUsd, qSym, qSym);
      }
      const diff = realizedQuote ?? plan.quoteOut - plan.quoteIn;
      toast({
        title: `${live ? "Live" : "Paper"} ${isEcho ? "echo" : "arb"} · ${
          diff >= 0 ? "+" : ""
        }${fmtNum(diff, { digits: 3 })} ${qSym}`,
        description: decision.reason + note + (txid ? ` · tx ${txid.slice(0, 10)}…` : ""),
      });
      return decision;
    }
  } catch (err) {
    const { code, message } = classifyTradeError(err);
    // Failure-class evidence: the learning layer must see WHAT failed —
    // infrastructure classes never feed market-model statistics.
    journal({
      kind: "execution",
      action:
        decision.kind === "buy" || decision.kind === "sell" || decision.kind === "swap" || decision.kind === "arb"
          ? decision.kind
          : undefined,
      strategy: b.strategy,
      mode,
      failureClass: code,
      reason: `${code}: ${message}`,
      ...("route" in decision && decision.route
        ? routeJournalMeta(decision.route, "amountIn" in decision ? decision.amountIn : 0, 0)
        : {}),
      ...ctxOf(),
      leefUsd: snap.leefUsd,
      waxUsd: snap.waxUsd,
    });
    if (code === "API_RATE_LIMIT" || code === "QUOTE_FAILURE" || code === "RPC_FAILURE") {
      const backoffSec = code === "API_RATE_LIMIT" ? 180 : 30;
      rateLimitedUntil = Date.now() + backoffSec * 1_000;
      const reason = `${code}: ${message} — backing off ${backoffSec}s`;
      b.pushDecision({ kind: "error", mode, reason, priceUsd: snap.leefUsd });
      b.setLastReason(reason);
      toast({ title: toastTitleFor(code), description: reason });
      return decision;
    }
    const reason = `${code}: ${message}`;
    b.pushDecision({ kind: "error", mode, reason, priceUsd: snap.leefUsd });
    b.setLastReason(reason);
    toast({ title: toastTitleFor(code), description: message, variant: "destructive" });
    // Retry-storm guard: consecutive IDENTICAL on-chain rejections mean the
    // trade reverts deterministically — re-planning it every cycle is what
    // trips the account-level node greylist (~24h). Halt the strategy after
    // RETRY_STORM_LIMIT identical rejections; manual resume required.
    if (live && (code === "TRANSACTION_REJECTED" || code === "TRANSACTION_FAILED")) {
      const key = rejectionKey({
        message,
        strategy: b.strategy,
        pair: `${b.quote || "WAX"}/${b.base || "LEEF"}`,
      });
      if (b.noteRejection(key, { strategy: b.strategy, reason })) {
        const haltReason = `strategy halted after ${RETRY_STORM_LIMIT} identical on-chain rejections — ${message} — manual resume required`;
        b.pushDecision({ kind: "stop", mode, reason: haltReason, priceUsd: snap.leefUsd });
        b.setLastReason(haltReason);
        toast({
          title: "Strategy halted — manual resume required",
          description: haltReason,
          variant: "destructive",
        });
        return decision;
      }
    } else {
      // A different failure class breaks the consecutive identical run.
      b.clearRejectionStreak();
    }
    // Don't hammer the same dead clip next cycle — look for something else.
    const fp =
      (decision.kind === "buy" || decision.kind === "arb") && decision.opportunity
        ? decision.opportunity.fingerprint
        : opportunityFingerprint({
            kind: decision.kind,
            tokenIn: b.quote || "WAX",
            tokenOut: b.base || "LEEF",
          });
    // Infrastructure classes (QUOTE_FAILURE/RPC_FAILURE/API_RATE_LIMIT) already
    // returned above with their own rate-limit backoff; everything left gets
    // the standard dead-clip cooldown.
    markDeadOpportunity(fp, 12_000);
    return decision;
  } finally {
    const fetchTiming = lastFetchTiming();
    if (fetchTiming) {
      timings.queueWaitMs = fetchTiming.queueWaitMs;
      timings.networkMs = fetchTiming.networkMs;
      timings.parseMs = fetchTiming.parseMs;
    }
    timings.totalTradeCycleMs = Date.now() - cycleT0;
    recordCycleTimings(timings);
    setJournalCycleId(null);
  }
  return decision;
}

/**
 * Seed the price series from real recent WAX-pool fills so the engines
 * warm up in the first minutes instead of after 17 minutes of polling.
 */
function seedSeriesFromTape(snap: LeefSnapshot) {
  const b = useBot.getState();
  if (b.series.length >= 10 || snap.source !== "live" || !(snap.waxUsd > 0)) return;
  // The tape is LEEF fills — seeding it for a non-LEEF base would skew the
  // indicator warmup with the wrong asset's price history.
  if ((b.base || "LEEF").toUpperCase() !== "LEEF") return;
  const mainWaxId = [...snap.pools]
    .filter((p) => p.pair.symbol.toUpperCase() === "WAX")
    .sort((a, b2) => b2.tvlUsd - a.tvlUsd)[0]?.id;
  const points = snap.trades
    .filter((t) => t.poolId === mainWaxId && t.priceWax > 0)
    .map((t) => ({ t: t.timestamp, usd: t.priceWax * snap.waxUsd }))
    .sort((a, b2) => a.t - b2.t);
  const spaced: { t: number; usd: number }[] = [];
  for (const p of points) {
    const last = spaced[spaced.length - 1];
    if (!last || p.t - last.t > 20_000) spaced.push(p);
  }
  if (spaced.length > b.series.length) {
    useBot.setState({ series: spaced.slice(-240) });
  }
}

/**
 * Per-snapshot bot bookkeeping + evaluation driver.
 *
 * Used to live inside a React effect; now a plain function the MarketEngine
 * calls on every fresh (or on-chain patched) snapshot — the trading loop
 * keeps running no matter what the component tree does.
 */
let lastSeenSnap = "";
let prevRunning = false;
let lastProposalRefresh = 0;

export async function botOnSnapshot(snap: LeefSnapshot): Promise<void> {
  // Recovery is owned by the market loop, not the currently visible React tab.
  // This keeps unresolved locks reconciling even when the Bot desk is not mounted.
  const wallet = useWallet.getState();
  if (wallet.account && wallet.canSign()) resumeUnknownTradeRecovery(snap, wallet.account);

  const b = useBot.getState();
  const justStarted = b.running && !prevRunning;
  prevRunning = b.running;

  const identity = `${snap.fetchedAt}|${snap.spotAt ?? ""}`;
  const isNewSnap = lastSeenSnap !== identity;
  if (isNewSnap) {
    lastSeenSnap = identity;
    // Learning drivers run even when the bot is stopped: counterfactuals and
    // self-impact observations must resolve past a mid-window stop.
    if (!learningBooted()) {
      void bootLearningFromJournal();
    }
    evaluateDueCounterfactuals(snap);
    measureDueSelfImpact(snap);
    if (Date.now() - lastProposalRefresh > 10 * 60_000) {
      lastProposalRefresh = Date.now();
      refreshProposals();
    }
    // AI auto-review: the analyst reads the evidence every N trades and
    // proposes artifacts into the governor's shadow pipeline. Never per
    // trade, never blocking, never on the decision path.
    {
      const t = useTerminal.getState();
      void maybeAutoReview({
        aiEnabled: t.aiEnabled,
        running: b.running,
        trades: b.stats.trades,
        everyTrades: t.aiReviewEveryTrades,
        gatewayUrl: t.aiGatewayUrl,
      });
    }
    seedSeriesFromTape(snap);
    // The signal series tracks the BASE token's USD mark (LEEF by default,
    // but any configured base) — strategy math is generic over it.
    const baseUsd = usdPriceOf(b.base || "LEEF", snap) || snap.leefUsd;
    if (baseUsd > 0) {
      const t = Date.parse(snap.fetchedAt) || Date.now();
      const last = b.series[b.series.length - 1];
      if (!last || t - last.t > 15_000) b.pushSeries({ t, usd: baseUsd });
    }
    if (b.position && baseUsd > b.position.highUsd) {
      b.bumpPositionHigh(baseUsd);
    }
  }
  if (!b.running) return;
  if (!isNewSnap && !justStarted) return;
  if (Date.now() < rateLimitedUntil) {
    if (b.lastReason !== "rate-limited") {
      b.setLastReason(
        `Rate limited — paused until ${new Date(rateLimitedUntil).toISOString().slice(11, 19)} UTC`,
      );
    }
    return;
  }
  await runBotOnce(snap);
}
