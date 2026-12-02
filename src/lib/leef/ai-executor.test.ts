import { describe, expect, it } from "vitest";
import {
  AI_EXEC_CONFIDENCE_MIN,
  AI_QID,
  JEV_TOXICITY_BLOCK,
  aiSummaryOf,
  buildAiQuestions,
  buildAiCandidateKey,
  clampSizeFraction,
  describeJevDecision,
  isAiProposalFresh,
  jevConfidenceFloor,
  parseAiProposal,
  sizeFractionOf,
  tickSpacingForFee,
  type AiPoolFeature,
  type AiProposalContext,
  type AiSnapshotSummary,
} from "./ai-executor";
import type { JevAnswers } from "./jev-client";

const pool217: AiPoolFeature = {
  id: 217,
  pair: "LEEF/WAX",
  contracts: "leefmaincorp/eosio.token",
  venue: "alcor",
  feePct: 0.3,
  tickSpacing: 60,
  tvlUsd: 900,
  volume24Usd: 6.6,
  change24: 1.2,
  feeAprPct: 0.8,
  sat: false,
};

function summary(): AiSnapshotSummary {
  return {
    waxUsd: 0.0047,
    leefUsd: 1.7e-7,
    waxPerLeef: 3.6e-5,
    baseUsd: 1.7e-7,
    quoteUsd: 0.0047,
    fetchedAt: "2026-10-20T00:00:00.000Z",
    base: "LEEF",
    quote: "WAX",
    strategy: "auto",
    balances: { WAX: 120, LEEF: 5_000_000 },
    positionUsd: 0.85,
    positionAmount: 5_000_000,
    positionEntryUsd: 1.6e-7,
    positionUnrealizedPct: 6.25,
    positionHighUsd: 1.8e-7,
    positionMode: "live",
    market: {
      quoteAgeMs: 1_000,
      regime: "range",
      volatilityPct: 0.2,
      poolDislocationPct: 0.1,
      dangerScore: 10,
      dangerBand: "normal",
      deepestPoolUsd: 900,
      recentEconomicFailures: 0,
    },
    performance: { trades: 4, wins: 3, realizedUsd: 0.12, tradesThisHour: 1, startEquityUsd: 10 },
    riskLimits: {
      maxPositionUsd: 50,
      minNetEdgePct: 0.4,
      maxImpactPct: 2,
      maxQuoteAgeSec: 45,
      jevConfidenceFloor: 0.75,
    },
    topPools: [pool217],
    candidatePools: [pool217],
    candidateEconomics: {
      sizeToLiquidityPct: 5.2,
      routeFeePct: 0.3,
      minPoolFeeAprPct: 8.8,
      minPoolTvlUsd: 900,
    },
    tokenRisk: [],
    tokenUniverse: [
      { symbol: "LEEF", contract: "leefmaincorp" },
      { symbol: "WAX", contract: "eosio.token" },
    ],
    candidateKind: "preview",
    candidateKey: "dry-run",
    candidate: {
      kind: "preview",
      key: "dry-run",
      tokenIn: "WAX",
      tokenOut: "LEEF",
      amountIn: 10,
      amountUsd: 0.047,
      expectedOut: 1_000_000,
      expectedNetEdgePct: 1.2,
      priceImpactPct: 0.2,
      poolIds: [217],
      hops: 1,
    },
    allowedActions: ["hold", "buy"],
  };
}

function answers(noul = 0.9): JevAnswers {
  return { [AI_QID.tradeDecision]: { type: "noul", noul } };
}

const context: AiProposalContext = {
  snapshotFetchedAt: "1970-01-01T00:01:40.000Z",
  requestedAt: 100_000,
  receivedAt: 105_000,
  model: "jev-latest",
  candidateKind: "buy",
  candidateKey: "auto:buy:WAX@eosio.token:LEEF@leefmaincorp:direct:217",
  candidate: {
    kind: "buy",
    key: "auto:buy:WAX@eosio.token:LEEF@leefmaincorp:direct:217",
    tokenIn: "WAX",
    tokenInContract: "eosio.token",
    tokenOut: "LEEF",
    tokenOutContract: "leefmaincorp",
    amountIn: 10,
    amountUsd: 0.047,
    expectedOut: 1_000_000,
    expectedNetEdgePct: 1.2,
    priceImpactPct: 0.2,
    liquidityUsd: 900,
    poolIds: [217],
    hops: 1,
  },
  allowedActions: ["hold", "buy"],
};
const swapContext: AiProposalContext = {
  ...context,
  candidateKind: "swap",
  candidateKey: "auto:swap:WAX@eosio.token:LEEF@leefmaincorp:direct:217",
  candidate: {
    kind: "swap",
    key: "auto:swap:WAX@eosio.token:LEEF@leefmaincorp:direct:217",
    tokenIn: "WAX",
    tokenInContract: "eosio.token",
    tokenOut: "LEEF",
    tokenOutContract: "leefmaincorp",
    amountIn: 10,
    amountUsd: 0.047,
    expectedOut: 1_000_000,
    priceImpactPct: 0.2,
    poolIds: [217],
    hops: 1,
  },
  allowedActions: ["hold", "swap"],
};

describe("buildAiQuestions", () => {
  it("asks a candidate-bound trade question plus toxicity, regime fit and a size bucket for a buy", () => {
    const q = buildAiQuestions(summary());
    expect(Object.keys(q).sort()).toEqual(
      [AI_QID.tradeDecision, AI_QID.toxicity, AI_QID.regimeFit, AI_QID.sizeBucket].sort(),
    );
    expect(q[AI_QID.tradeDecision]?.type).toBe("noul");
    expect(q[AI_QID.tradeDecision]?.instructions).toContain("state.candidate");
    expect(q[AI_QID.tradeDecision]?.instructions).toMatch(/YES/);
    expect(q[AI_QID.tradeDecision]?.instructions).toMatch(/NO/);
    expect(q[AI_QID.toxicity]?.type).toBe("noul");
    expect(q[AI_QID.regimeFit]?.type).toBe("noul");
    const bucket = q[AI_QID.sizeBucket];
    expect(bucket?.type).toBe("choice");
    expect(Object.keys((bucket as { criteria: Record<string, unknown> }).criteria)).toEqual([
      "quarter",
      "half",
      "full",
    ]);
    expect(String(bucket?.instructions)).toMatch(/never enlarge/);
  });

  it("asks the size bucket for swaps but never for an atomic arb (nothing to cap)", () => {
    const swap = buildAiQuestions({
      ...summary(),
      candidateKind: "swap",
      candidateKey: swapContext.candidateKey,
      candidate: swapContext.candidate!,
      allowedActions: ["hold", "swap"],
    });
    expect(Object.keys(swap)).toContain(AI_QID.sizeBucket);

    const arb = buildAiQuestions({
      ...summary(),
      candidateKind: "arb",
      candidateKey: "volume:atomic:217>218",
      candidate: { ...summary().candidate, kind: "arb", arbKind: "volume" },
      allowedActions: ["hold", "arb"],
    });
    expect(Object.keys(arb)).not.toContain(AI_QID.sizeBucket);
    expect(arb[AI_QID.tradeDecision]?.instructions).toContain("atomic");
  });

  it("stays well inside the gateway's 32-question / 64 KB envelope", () => {
    const q = buildAiQuestions(summary());
    expect(Object.keys(q).length).toBeLessThanOrEqual(32);
    expect(JSON.stringify({ state: summary(), questions: q }).length).toBeLessThan(65_536);
  });

  it("keeps engine-owned market regime, danger, portfolio and contract context", () => {
    const s = summary();
    expect(s.market.regime).toBe("range");
    expect(s.market.dangerScore).toBe(10);
    expect(s.positionUnrealizedPct).toBe(6.25);
    expect(s.tokenUniverse).toContainEqual({ symbol: "LEEF", contract: "leefmaincorp" });
    expect(s.candidate.expectedNetEdgePct).toBe(1.2);
  });
});

describe("jevConfidenceFloor", () => {
  it("links the Jev floor to the preset's own confidence floor", () => {
    expect(jevConfidenceFloor(75)).toBe(0.85); // Conservative
    expect(jevConfidenceFloor(70)).toBe(0.75); // Balanced
    expect(jevConfidenceFloor(65)).toBe(0.75); // Standard
    expect(jevConfidenceFloor(55)).toBe(0.7); // WAX Micro Active
    expect(jevConfidenceFloor(45)).toBe(0.7); // High
    expect(jevConfidenceFloor(undefined)).toBe(AI_EXEC_CONFIDENCE_MIN);
    expect(jevConfidenceFloor(Number.NaN)).toBe(AI_EXEC_CONFIDENCE_MIN);
  });
});

describe("tickSpacingForFee", () => {
  it("maps the four Alcor fee tiers", () => {
    expect(tickSpacingForFee(10_000)).toBe(200);
    expect(tickSpacingForFee(3_000)).toBe(60);
    expect(tickSpacingForFee(500)).toBe(10);
    expect(tickSpacingForFee(100)).toBe(1);
  });
});

describe("buildAiCandidateKey", () => {
  const details = {
    tokenIn: "WAX",
    tokenInContract: "eosio.token",
    tokenOut: "LEEF",
    tokenOutContract: "leefmaincorp",
    amountIn: 10,
    amountUsd: 0.047,
    expectedOut: 1_000_000,
    expectedNetEdgePct: 1.2,
    priceImpactPct: 0.2,
    poolIds: [217],
    hops: 1,
  };

  it("binds approval identity to exact size, economics, contracts, route and strategy", () => {
    const base = buildAiCandidateKey("auto", "buy", details, "direct:217");
    expect(buildAiCandidateKey("auto", "buy", { ...details, amountIn: 11 }, "direct:217")).not.toBe(base);
    expect(buildAiCandidateKey("auto", "buy", { ...details, expectedOut: 999_999 }, "direct:217")).not.toBe(base);
    expect(buildAiCandidateKey("auto", "buy", { ...details, expectedNetEdgePct: 0.4 }, "direct:217")).not.toBe(base);
    expect(buildAiCandidateKey("auto", "buy", { ...details, liquidityUsd: 800 }, "direct:217")).not.toBe(base);
    expect(buildAiCandidateKey("auto", "buy", { ...details, tokenOutContract: "clone.token" }, "direct:217")).not.toBe(base);
    expect(buildAiCandidateKey("auto", "buy", details, "direct:218")).not.toBe(base);
    expect(buildAiCandidateKey("grid", "buy", details, "direct:217")).not.toBe(base);
  });

  it("binds atomic arb identity to its arb kind", () => {
    const volume = buildAiCandidateKey("volume", "arb", { ...details, arbKind: "volume" }, "atomic:217>218");
    const spread = buildAiCandidateKey("volume", "arb", { ...details, arbKind: "spread" }, "atomic:217>218");
    expect(volume).not.toBe(spread);
  });

  it("normalizes token identity while preserving exact numeric candidate values", () => {
    const base = buildAiCandidateKey("auto", "buy", details, "direct:217");
    const normalized = buildAiCandidateKey("auto", "buy", {
      ...details,
      tokenIn: "wax",
      tokenInContract: "EOSIO.TOKEN",
      tokenOut: "leef",
      tokenOutContract: "LEEFMAINCORP",
    }, "direct:217");
    expect(normalized).toBe(base);
  });
});

describe("parseAiProposal", () => {
  it("approves the exact engine buy candidate when Jev returns a strong yes", () => {
    const proposal = parseAiProposal(answers(0.91), context);
    expect(proposal?.action).toBe("buy");
    expect(proposal?.confidence).toBeCloseTo(0.91, 10);
    expect(proposal?.params).toEqual({});
    expect(proposal?.rationale).toContain("trade=yes");
    expect(proposal?.candidateKey).toBe(context.candidateKey);
    expect(proposal?.model).toBe("jev-latest");
  });

  it("rejects a candidate when Jev says no", () => {
    const proposal = parseAiProposal(answers(0.05), context);
    expect(proposal?.action).toBe("hold");
    expect(proposal?.rationale).toContain("trade=no");
  });

  it("fails closed below the 0.75 affirmative probability floor", () => {
    expect(parseAiProposal(answers(0.74), context)?.action).toBe("hold");
  });

  it("maps yes to the one allowed code-owned action for a swap candidate", () => {
    const proposal = parseAiProposal(answers(0.92), swapContext);
    expect(proposal?.action).toBe("swap");
    expect(proposal?.params).toEqual({ tokenIn: "WAX", tokenOut: "LEEF" });
    expect(proposal?.candidateKey).toBe(swapContext.candidateKey);
  });

  it("maps a preview yes to buy without asking the model to name the action", () => {
    const proposal = parseAiProposal(answers(0.9), context);
    expect(proposal?.action).toBe("buy");
  });

  it("rejects missing, malformed and out-of-range Noul answers", () => {
    expect(parseAiProposal({}, context)).toBeNull();
    expect(parseAiProposal({ [AI_QID.tradeDecision]: { type: "choice", choice: "buy" } }, context)).toBeNull();
    expect(parseAiProposal(answers(1.01), context)).toBeNull();
    expect(parseAiProposal(answers(-0.01), context)).toBeNull();
  });

  it("rejects an affirmative judgement without exactly one executable candidate action", () => {
    expect(parseAiProposal(answers(0.95), {
      ...context,
      allowedActions: ["hold", "buy", "swap"],
    })).toBeNull();
    expect(parseAiProposal(answers(0.95), {
      ...swapContext,
      candidate: { kind: "swap", key: "bad-candidate" },
    })).toBeNull();
  });

  it("applies the preset-linked floor and records it on the proposal", () => {
    const strict = { ...context, confidenceFloor: 0.85 };
    expect(parseAiProposal(answers(0.8), strict)?.action).toBe("hold");
    expect(parseAiProposal(answers(0.8), strict)?.blockedBy).toBe("trade");
    expect(parseAiProposal(answers(0.86), strict)?.action).toBe("buy");
    const loose = { ...context, confidenceFloor: 0.7 };
    expect(parseAiProposal(answers(0.72), loose)?.action).toBe("buy");
    expect(parseAiProposal(answers(0.72), loose)?.floor).toBe(0.7);
    // out-of-range floors are clamped, never trusted
    expect(parseAiProposal(answers(0.51), { ...context, confidenceFloor: 0.1 })?.floor).toBe(0.5);
    expect(parseAiProposal(answers(0.999), { ...context, confidenceFloor: 5 })?.floor).toBe(0.99);
  });

  it("turns the size bucket into a cap that can only shrink the candidate", () => {
    const withBucket = (choice: string) => ({
      ...answers(0.9),
      [AI_QID.sizeBucket]: { type: "choice", choice },
    });
    expect(sizeFractionOf(parseAiProposal(withBucket("full"), context))).toBe(1);
    expect(parseAiProposal(withBucket("full"), context)?.params.sizePct).toBeUndefined();
    expect(parseAiProposal(withBucket("half"), context)?.params.sizePct).toBe("50");
    expect(sizeFractionOf(parseAiProposal(withBucket("half"), context))).toBe(0.5);
    expect(sizeFractionOf(parseAiProposal(withBucket("quarter"), context))).toBe(0.25);
    // unknown / malformed buckets are ignored: no cap, never an enlargement
    expect(sizeFractionOf(parseAiProposal(withBucket("double"), context))).toBe(1);
    expect(sizeFractionOf(parseAiProposal({
      ...answers(0.9),
      [AI_QID.sizeBucket]: { type: "noul", noul: 0.9 },
    }, context))).toBe(1);
  });

  it("ignores a size bucket on an atomic arb", () => {
    const arbCtx: AiProposalContext = {
      ...context,
      candidateKind: "arb",
      candidateKey: "volume:atomic:217>218",
      candidate: {
        ...context.candidate!,
        kind: "arb",
        key: "volume:atomic:217>218",
        arbKind: "volume",
        tokenOut: "WAX",
        tokenOutContract: "eosio.token",
        poolIds: [217, 218],
        hops: 2,
      },
      allowedActions: ["hold", "arb"],
    };
    const p = parseAiProposal({ ...answers(0.9), [AI_QID.sizeBucket]: { type: "choice", choice: "quarter" } }, arbCtx);
    expect(p?.action).toBe("arb");
    expect(p?.params).toEqual({});
    expect(sizeFractionOf(p)).toBe(1);
  });

  it("vetoes on toxicity at or above the block threshold, whatever the trade answer", () => {
    const p = parseAiProposal({
      ...answers(0.99),
      [AI_QID.toxicity]: { type: "noul", noul: JEV_TOXICITY_BLOCK },
    }, context);
    expect(p?.action).toBe("hold");
    expect(p?.blockedBy).toBe("toxicity");
    expect(p?.toxicity).toBe(JEV_TOXICITY_BLOCK);
  });

  it("caps size to a quarter in the toxicity caution band and to a half on a poor regime fit", () => {
    const caution = parseAiProposal({
      ...answers(0.9),
      [AI_QID.sizeBucket]: { type: "choice", choice: "full" },
      [AI_QID.toxicity]: { type: "noul", noul: 0.55 },
    }, context);
    expect(caution?.action).toBe("buy");
    expect(sizeFractionOf(caution)).toBe(0.25);

    const poorFit = parseAiProposal({
      ...answers(0.9),
      [AI_QID.sizeBucket]: { type: "choice", choice: "full" },
      [AI_QID.regimeFit]: { type: "noul", noul: 0.3 },
    }, context);
    expect(poorFit?.action).toBe("buy");
    expect(sizeFractionOf(poorFit)).toBe(0.5);
  });

  it("vetoes an extreme regime misfit", () => {
    const p = parseAiProposal({
      ...answers(0.95),
      [AI_QID.regimeFit]: { type: "noul", noul: 0.1 },
    }, context);
    expect(p?.action).toBe("hold");
    expect(p?.blockedBy).toBe("regime");
  });

  it("never lets a missing or malformed optional answer block or enlarge", () => {
    const base = parseAiProposal(answers(0.9), context);
    const junk = parseAiProposal({
      ...answers(0.9),
      [AI_QID.toxicity]: { type: "choice", choice: "yes" },
      [AI_QID.regimeFit]: { type: "noul", noul: 7 },
      [AI_QID.sizeBucket]: { type: "choice", choice: 12 as unknown as string },
    }, context);
    expect(junk?.action).toBe("buy");
    expect(junk?.blockedBy).toBeUndefined();
    expect(sizeFractionOf(junk)).toBe(1);
    expect(junk?.confidence).toBe(base?.confidence);
  });

  it("exposes the documented affirmative confidence floor", () => {
    expect(AI_EXEC_CONFIDENCE_MIN).toBe(0.75);
  });
});

describe("isAiProposalFresh", () => {
  it("accepts a recent proposal tied to the same market snapshot", () => {
    const p = parseAiProposal(answers(), context)!;
    expect(isAiProposalFresh(p, "1970-01-01T00:01:45.000Z", 106_000)).toBe(true);
  });

  it("rejects missing source metadata, future snapshots and stale market evidence", () => {
    const p = parseAiProposal(answers(0.9), context)!;
    expect(isAiProposalFresh(
      { ...p, snapshotFetchedAt: undefined },
      "1970-01-01T00:01:45.000Z",
      106_000,
    )).toBe(false);
    const bound = parseAiProposal(answers(), context)!;
    expect(isAiProposalFresh(bound, "1970-01-01T00:04:00.000Z", 240_000)).toBe(false);
    expect(isAiProposalFresh(bound, "1970-01-01T00:01:45.000Z", 99_000)).toBe(false);
  });

  it("does not treat a response as fresh at request-start time before it has arrived", () => {
    const proposal = parseAiProposal(answers(), context)!;
    expect(isAiProposalFresh(proposal, "1970-01-01T00:01:45.000Z", context.requestedAt)).toBe(false);
    expect(isAiProposalFresh(proposal, "1970-01-01T00:01:45.000Z", context.receivedAt)).toBe(true);
  });

  it("rejects delayed, future-dated or late-arriving responses", () => {
    const delayed = parseAiProposal(answers(), { ...context, receivedAt: 140_001 })!;
    expect(isAiProposalFresh(delayed, "1970-01-01T00:01:45.000Z", 141_000)).toBe(false);
    const future = parseAiProposal(answers(), { ...context, receivedAt: 110_000 })!;
    expect(isAiProposalFresh(future, "1970-01-01T00:01:45.000Z", 109_000)).toBe(false);
  });
});


describe("atomic arb Jev judgement", () => {
  const arbContext: AiProposalContext = {
    ...context,
    candidateKind: "arb",
    candidateKey: "volume:atomic:217>218",
    candidate: {
      kind: "arb",
      key: "volume:atomic:217>218",
      arbKind: "volume",
      tokenIn: "WAX",
      tokenInContract: "eosio.token",
      tokenOut: "WAX",
      tokenOutContract: "eosio.token",
      amountIn: 10,
      amountUsd: 0.047,
      expectedOut: 9.9,
      expectedNetEdgePct: -1,
      priceImpactPct: 0.2,
      liquidityUsd: 900,
      poolIds: [217, 218],
      hops: 2,
    },
    allowedActions: ["hold", "arb"],
  };

  it("approves only the exact engine-generated atomic volume candidate", () => {
    const proposal = parseAiProposal(answers(0.94), arbContext);
    expect(proposal?.action).toBe("arb");
    expect(proposal?.candidateKey).toBe("volume:atomic:217>218");
    expect(proposal?.params).toEqual({});
  });

  it("refuses an atomic arb candidate missing exact pool evidence", () => {
    expect(parseAiProposal(answers(0.94), {
      ...arbContext,
      candidate: { ...arbContext.candidate!, poolIds: [] },
    })).toBeNull();
  });
});

describe("clampSizeFraction / sizeFractionOf", () => {
  it("clamps into [0.25, 1] and treats garbage as no cap", () => {
    expect(clampSizeFraction(0.01)).toBe(0.25);
    expect(clampSizeFraction(5)).toBe(1);
    expect(clampSizeFraction(0.6)).toBe(0.6);
    expect(clampSizeFraction(Number.NaN)).toBe(1);
    expect(sizeFractionOf(null)).toBe(1);
    expect(sizeFractionOf({ params: { sizePct: "5" } })).toBe(0.25);
    expect(sizeFractionOf({ params: { sizePct: "400" } })).toBe(1);
    expect(sizeFractionOf({ params: { sizePct: "abc" } })).toBe(1);
  });
});

describe("describeJevDecision", () => {
  it("renders an accepted, capped decision in plain language", () => {
    const p = parseAiProposal({
      ...answers(0.91),
      [AI_QID.sizeBucket]: { type: "choice", choice: "half" },
      [AI_QID.toxicity]: { type: "noul", noul: 0.1 },
    }, context)!;
    const text = describeJevDecision(p);
    expect(text).toContain("Jev accepted buy WAX→LEEF via pool 217");
    expect(text).toContain("p(yes) 0.91");
    expect(text).toContain("size 50%");
  });

  it("names the reason for each kind of rejection", () => {
    const trade = describeJevDecision(parseAiProposal(answers(0.4), { ...context, confidenceFloor: 0.85 })!);
    expect(trade).toContain("under the 0.85 floor");
    const tox = describeJevDecision(parseAiProposal({
      ...answers(0.95),
      [AI_QID.toxicity]: { type: "noul", noul: 0.9 },
    }, context)!);
    expect(tox).toContain("toxicity");
    const regime = describeJevDecision(parseAiProposal({
      ...answers(0.95),
      [AI_QID.regimeFit]: { type: "noul", noul: 0.05 },
    }, context)!);
    expect(regime).toContain("regime");
  });
});

describe("aiSummaryOf", () => {
  const snap = {
    source: "live",
    fetchedAt: new Date(0).toISOString(),
    waxUsd: 0.0047,
    leefUsd: 1.7e-7,
    waxPerLeef: 3.6e-5,
    pools: [],
    aux: [],
  } as unknown as Parameters<typeof aiSummaryOf>[0];

  it("carries the preset floor and the cached token screen, and never any secret-shaped field", () => {
    const s = aiSummaryOf(
      snap,
      {
        strategy: "auto",
        position: null,
        risk: { maxQuoteAgeSec: 45, maxPositionUsd: 50, minNetEdgePct: 0.4, maxImpactPct: 2, minConfidence: 75 },
      },
      { WAX: 10 },
      "buy",
      "key",
      { tokenIn: "WAX", tokenOut: "LEEF" },
      { tokenRisk: [{ id: "ABC@abc", copycat: 0.2, scam: 0.1 }] },
    );
    expect(s.riskLimits.jevConfidenceFloor).toBe(0.85);
    expect(s.tokenRisk).toEqual([{ id: "ABC@abc", copycat: 0.2, scam: 0.1 }]);
    expect(JSON.stringify(s)).not.toMatch(/privateKey|secret|apiKey|mnemonic/i);
  });

  it("describes SAT books and the candidate route with fee tier, depth, fee APR and size-to-liquidity", () => {
    const tok = (symbol: string, contract: string) => ({ symbol, contract, decimals: 4, quantity: 1 });
    const aux = (id: number, fee: number, a: ReturnType<typeof tok>, b: ReturnType<typeof tok>, tvlUsd: number, volume24Usd: number) => ({
      id, fee, feePct: fee / 10_000, tokenA: a, tokenB: b, tvlUsd, volume24Usd,
    });
    const richSnap = {
      ...snap,
      aux: [
        aux(9001, 3000, tok("SAT", "sattoken1111"), tok("WAX", "eosio.token"), 400, 40),
        aux(9002, 100, tok("SAT", "sattoken1111"), tok("USDT", "eosio.token"), 0, 0),
        aux(9003, 500, tok("JUNK", "junk.token"), tok("WAX", "eosio.token"), 5_000, 100),
      ],
    } as unknown as Parameters<typeof aiSummaryOf>[0];
    const s = aiSummaryOf(
      richSnap,
      { strategy: "auto", position: null, risk: { maxQuoteAgeSec: 45, maxPositionUsd: 50, minNetEdgePct: 0.4, maxImpactPct: 2 } },
      { WAX: 10 },
      "swap",
      "key",
      { tokenIn: "WAX", tokenOut: "SAT", amountUsd: 4, poolIds: [9001] },
    );
    const sat = s.topPools.find((p) => p.id === 9001)!;
    expect(sat).toMatchObject({ sat: true, venue: "alcor", feePct: 0.3, tickSpacing: 60, contracts: "sattoken1111/eosio.token" });
    // 40 USD/day × 0.3% × 365 / 400 TVL = 10.95% APR proxy
    expect(sat.feeAprPct).toBeCloseTo(10.95, 1);
    expect(s.topPools.find((p) => p.id === 9003)?.sat).toBe(false);
    expect(s.candidatePools.map((p) => p.id)).toEqual([9001]);
    expect(s.candidateEconomics).toMatchObject({ routeFeePct: 0.3, minPoolTvlUsd: 400, sizeToLiquidityPct: 1 });
    expect(s.tokenUniverse).toContainEqual({ symbol: "SAT", contract: "sattoken1111" });
    // the empty 0.01% SAT/USDT book is still reported (honestly at TVL 0, fee tier 1 tick)
    expect(s.topPools.find((p) => p.id === 9002)).toMatchObject({ tvlUsd: 0, feeAprPct: 0, tickSpacing: 1 });
  });
});

