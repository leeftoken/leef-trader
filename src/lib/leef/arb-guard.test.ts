import { describe, expect, it } from "vitest";
import {
  extractPoolIdsFromLegs,
  HIGH_FEE_MIN_GROSS_PCT,
  MIN_PROFIT_ARB_NET_PCT,
  recoveredFillPnlUsd,
  settleRecoveredPnl,
  validateArbQuote,
} from "./arb-guard";
import { DEFAULT_GOALS, DEFAULT_RISK, evaluateBot, findArb } from "./bot-engine";
import { LEEF_CONTRACT, WAX_CONTRACT, type LeefPool, type LeefSnapshot } from "./types";

function makePool(id: number, waxQty: number, leefQty: number, fee = 3000): LeefPool {
  const usdPerWax = 0.003;
  const usdPerLeef = (waxQty / leefQty) * usdPerWax;
  return {
    id,
    fee,
    feePct: fee / 10_000,
    pair: { symbol: "WAX", contract: WAX_CONTRACT, decimals: 8, quantity: waxQty },
    leef: { symbol: "LEEF", contract: LEEF_CONTRACT, decimals: 4, quantity: leefQty },
    tvlUsd: waxQty * usdPerWax * 2,
    volume24Usd: 50,
    volumeWeekUsd: 200,
    volumeUsdMonth: 800,
    volumeUsd90: 2000,
    volumeLeef24: 1_000_000,
    volumePair24: 50,
    priceA: leefQty / waxQty,
    priceB: waxQty / leefQty,
    usdPerLeef,
    usdPerPair: usdPerWax,
    spotAt: Date.now(),
  } as unknown as LeefPool;
}

function makeSnap(pools: LeefPool[]): LeefSnapshot {
  const now = Date.now();
  return {
    asOf: new Date(now).toISOString(),
    updatedAt: now,
    fetchedAt: new Date(now).toISOString(),
    waxConfidence: 1,
    source: "live",
    waxUsd: 0.003,
    leefUsd: pools[0]?.usdPerLeef ?? 0.00000014,
    pools,
    aux: [],
    universe: [],
  } as unknown as LeefSnapshot;
}

describe("arb-guard profitability guardrails", () => {
  it("extracts pool IDs from both leg.route and swapexactin memos", () => {
    expect(
      extractPoolIdsFromLegs([
        { input: "10 WAX", memo: "swapexactin#217#alice#100 LEEF@leefmaincorp#0" },
        { input: "100 LEEF", memo: "swapexactin#314,10491#alice#10 WAX@eosio.token#0" },
        { input: "5 WAX", memo: "x", route: [11912, 8425] },
      ]),
    ).toEqual([217, 314, 10491, 11912, 8425]);
  });

  it("blocks same-pool round-trips (#217 -> #217) on profit strategies", () => {
    const snap = makeSnap([makePool(217, 200_000, 4_400_000_000, 3000)]);
    const res = validateArbQuote({
      quoteIn: 100,
      quoteOut: 99.4,
      baseOut: 2_200_000,
      baseSold: 2_200_000,
      buyPoolId: 217,
      sellPoolId: 217,
      buyLegs: [{ input: "100.00000000 WAX", memo: "swapexactin#217#user#2190000 LEEF@leefmaincorp#0" }],
      sellLegs: [{ input: "2190000.0000 LEEF", memo: "swapexactin#217#user#99 WAX@eosio.token#0" }],
      snap,
      minProfitPct: MIN_PROFIT_ARB_NET_PCT,
      allowSamePool: false,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/Same-pool round-trip blocked/i);
  });

  it("blocks Alcor router collapsing cross-pool arb into overlapping pools", () => {
    const snap = makeSnap([
      makePool(217, 200_000, 4_400_000_000, 3000),
      makePool(10272, 10_000, 220_000_000, 500),
    ]);
    const res = validateArbQuote({
      quoteIn: 100,
      quoteOut: 100.3,
      baseOut: 2_200_000,
      baseSold: 2_200_000,
      buyPoolId: 10272,
      sellPoolId: 217,
      // Router collapsed both legs onto pool 217
      buyLegs: [{ input: "100.00000000 WAX", memo: "swapexactin#217#user#2190000 LEEF@leefmaincorp#0" }],
      sellLegs: [{ input: "2190000.0000 LEEF", memo: "swapexactin#217#user#100 WAX@eosio.token#0" }],
      snap,
      minProfitPct: MIN_PROFIT_ARB_NET_PCT,
      allowSamePool: false,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/overlapping pool/i);
  });

  it("blocks >=1.00% fee pools unless gross spread exceeds 1.50%", () => {
    const snap = makeSnap([
      makePool(217, 200_000, 4_400_000_000, 3000),
      makePool(1015, 100_000, 2_200_000_000, 10_000), // 1.00% fee
    ]);
    // Gross spread = 0.18% net + 1.30% hop fees = 1.48% <= 1.50% -> MUST block
    const blocked = validateArbQuote({
      quoteIn: 100,
      quoteOut: 100.18,
      baseOut: 2_200_000,
      baseSold: 2_200_000,
      buyPoolId: 217,
      sellPoolId: 1015,
      buyLegs: [{ input: "100.00000000 WAX", memo: "swapexactin#217#user#2200000 LEEF@leefmaincorp#0" }],
      sellLegs: [{ input: "2200000.0000 LEEF", memo: "swapexactin#1015#user#100.18 WAX@eosio.token#0" }],
      snap,
      minProfitPct: MIN_PROFIT_ARB_NET_PCT,
      allowSamePool: false,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.grossSpreadPct).toBeLessThanOrEqual(HIGH_FEE_MIN_GROSS_PCT);
    expect(blocked.reason).toMatch(/High-fee/i);

    // Gross spread = 0.50% net + 1.30% hop fees = 1.80% > 1.50% -> allowed
    const passed = validateArbQuote({
      quoteIn: 100,
      quoteOut: 100.5,
      baseOut: 2_200_000,
      baseSold: 2_200_000,
      buyPoolId: 217,
      sellPoolId: 1015,
      buyLegs: [{ input: "100.00000000 WAX", memo: "swapexactin#217#user#2200000 LEEF@leefmaincorp#0" }],
      sellLegs: [{ input: "2200000.0000 LEEF", memo: "swapexactin#1015#user#100.50 WAX@eosio.token#0" }],
      snap,
      minProfitPct: MIN_PROFIT_ARB_NET_PCT,
      allowSamePool: false,
    });
    expect(passed.ok).toBe(true);
  });

  it("enforces >= +0.15% post-fee net floor on profit arbs", () => {
    const snap = makeSnap([
      makePool(217, 200_000, 4_400_000_000, 3000),
      makePool(10272, 100_000, 2_200_000_000, 500),
    ]);
    const tooThin = validateArbQuote({
      quoteIn: 100,
      quoteOut: 100.08,
      baseOut: 2_200_000,
      baseSold: 2_200_000,
      buyPoolId: 10272,
      sellPoolId: 217,
      buyLegs: [{ input: "100.00000000 WAX", memo: "swapexactin#10272#user#2200000 LEEF@leefmaincorp#0" }],
      sellLegs: [{ input: "2200000.0000 LEEF", memo: "swapexactin#217#user#100.08 WAX@eosio.token#0" }],
      snap,
      minProfitPct: 0,
      allowSamePool: false,
    });
    expect(tooThin.ok).toBe(false);
    expect(tooThin.reason).toMatch(/Post-fee net/i);

    const healthy = validateArbQuote({
      quoteIn: 100,
      quoteOut: 100.25,
      baseOut: 2_200_000,
      baseSold: 2_200_000,
      buyPoolId: 10272,
      sellPoolId: 217,
      buyLegs: [{ input: "100.00000000 WAX", memo: "swapexactin#10272#user#2200000 LEEF@leefmaincorp#0" }],
      sellLegs: [{ input: "2200000.0000 LEEF", memo: "swapexactin#217#user#100.25 WAX@eosio.token#0" }],
      snap,
      minProfitPct: 0.15,
      allowSamePool: false,
    });
    expect(healthy.ok).toBe(true);
  });

  it("excludes 1.00% pools in findArb when gross spread <= 1.50%", () => {
    // Pool 217 at 22,000 LEEF/WAX (0.30%), Pool 1015 at 21,700 LEEF/WAX (1.00%) -> ~1.38% gross
    const snap = makeSnap([
      makePool(217, 200_000, 4_400_000_000, 3000),
      makePool(1015, 200_000, 4_340_000_000, 10_000),
    ]);
    expect(findArb(snap, 10, 0, false)).toBeNull();
  });

  it("books a recovered sell against the saved entry cost, not swap mark-to-market", () => {
    // Position was opened at ~100 WAX. The book later halved, and the sell
    // recovered 50 WAX. Current marks make that swap look flat.
    const snap = makeSnap([makePool(217, 200_000, 8_800_000_000, 3000)]);
    const sellTransfers = [
      { contract: LEEF_CONTRACT, from: "trader1.wam", to: "swap.alcor", quantity: "2200000.0000 LEEF", amount: 2_200_000, symbol: "LEEF", memo: "swapexactin#217#..." },
      { contract: WAX_CONTRACT, from: "swap.alcor", to: "trader1.wam", quantity: "50.00000000 WAX", amount: 50, symbol: "WAX", memo: "Swap tokenOut" },
    ];
    const marked = settleRecoveredPnl({
      account: "trader1.wam",
      quoteSymbol: "WAX",
      quoteContract: WAX_CONTRACT,
      baseSymbol: "LEEF",
      baseContract: LEEF_CONTRACT,
      snap,
      isVolume: false,
      transfers: sellTransfers,
    });
    expect(Math.abs(marked.pnlUsd)).toBeLessThan(0.01);

    const recovered = recoveredFillPnlUsd({
      action: "sell",
      actualOut: 50,
      quoteUsd: snap.waxUsd,
      entryCostUsd: 100 * snap.waxUsd,
      strategy: "auto",
      transfers: sellTransfers,
      account: "trader1.wam",
      quoteSymbol: "WAX",
      quoteContract: WAX_CONTRACT,
      baseSymbol: "LEEF",
      baseContract: LEEF_CONTRACT,
      snap,
    });
    expect(recovered.book).toBe(true);
    expect(recovered.pnlUsd).toBeCloseTo(50 * snap.waxUsd - 100 * snap.waxUsd, 8);

    const buy = recoveredFillPnlUsd({
      action: "buy",
      actualOut: 2_200_000,
      quoteUsd: snap.waxUsd,
      entryCostUsd: null,
      strategy: "auto",
      transfers: [
        { contract: WAX_CONTRACT, from: "trader1.wam", to: "swap.alcor", quantity: "100.00000000 WAX", amount: 100, symbol: "WAX", memo: "swapexactin#217#..." },
        { contract: LEEF_CONTRACT, from: "swap.alcor", to: "trader1.wam", quantity: "2200000.0000 LEEF", amount: 2_200_000, symbol: "LEEF", memo: "Swap tokenOut" },
      ],
      account: "trader1.wam",
      quoteSymbol: "WAX",
      quoteContract: WAX_CONTRACT,
      baseSymbol: "LEEF",
      baseContract: LEEF_CONTRACT,
      snap,
    });
    expect(buy.book).toBe(false);
  });

  it("books realized P&L, echo cost, and platform fee from slow-indexed recovery transfers", () => {
    const snap = makeSnap([makePool(217, 200_000, 4_400_000_000, 3000)]);
    const res = settleRecoveredPnl({
      account: "trader1.wam",
      quoteSymbol: "WAX",
      quoteContract: WAX_CONTRACT,
      baseSymbol: "LEEF",
      baseContract: LEEF_CONTRACT,
      snap,
      isVolume: true,
      transfers: [
        { contract: WAX_CONTRACT, from: "trader1.wam", to: "swap.alcor", quantity: "100.00000000 WAX", amount: 100, symbol: "WAX", memo: "swapexactin#217#..." },
        { contract: LEEF_CONTRACT, from: "swap.alcor", to: "trader1.wam", quantity: "2200000.0000 LEEF", amount: 2_200_000, symbol: "LEEF", memo: "Swap tokenOut" },
        { contract: LEEF_CONTRACT, from: "trader1.wam", to: "swap.alcor", quantity: "2200000.0000 LEEF", amount: 2_200_000, symbol: "LEEF", memo: "swapexactin#217#..." },
        { contract: WAX_CONTRACT, from: "swap.alcor", to: "trader1.wam", quantity: "99.40000000 WAX", amount: 99.4, symbol: "WAX", memo: "Swap tokenOut" },
        { contract: WAX_CONTRACT, from: "trader1.wam", to: "smart.ass", quantity: "0.00099400 WAX", amount: 0.000994, symbol: "WAX", memo: "leef-trader platform fee (0.001%)" },
      ],
    });
    expect(res.pnlUsd).toBeLessThan(0);
    expect(res.echoCostUsd).toBeCloseTo(-res.pnlUsd, 6);
    expect(res.volumeUsd).toBeCloseTo(199.4 * 0.003, 4);
    expect(res.platformFeeUsd).toBeCloseTo(0.000994 * 0.003, 8);
    expect(res.lpFeesUsd).toBeGreaterThan(0);
  });

  it("auto-stops after 3 consecutive losing trades", () => {
    const snap = makeSnap([makePool(217, 200_000, 4_400_000_000, 3000)]);
    const d = evaluateBot({
      snap,
      series: [],
      running: true,
      strategy: "auto",
      goals: { ...DEFAULT_GOALS, maxConsecutiveLosses: 3 },
      risk: DEFAULT_RISK,
      position: null,
      gridAnchor: null,
      balances: { WAX: 500, LEEF: 10_000_000 },
      cooldownUntil: 0,
      tradesThisHour: 0,
      sessionRealizedUsd: -0.05,
      sessionStartEquityUsd: 0,
      consecutiveLosses: 3,
      now: Date.now(),
    });
    expect(d.kind).toBe("stop");
    expect(d.reason).toMatch(/3 consecutive losing trades/i);
  });

  it("Auto strategy holds instead of falling back to losing volume-echo round-trips", () => {
    const snap = makeSnap([makePool(217, 200_000, 4_400_000_000, 3000)]);
    const d = evaluateBot({
      snap,
      series: [],
      running: true,
      strategy: "auto",
      goals: DEFAULT_GOALS,
      // Even if user previously had maxEchoLossPct > 0 and volumeFlowGateMin = 0, Auto must HOLD
      risk: { ...DEFAULT_RISK, maxEchoLossPct: 1.5, volumeFlowGateMin: 0 },
      position: null,
      gridAnchor: null,
      balances: { WAX: 500, LEEF: 0 },
      cooldownUntil: 0,
      tradesThisHour: 0,
      sessionRealizedUsd: 0,
      sessionStartEquityUsd: 0,
      consecutiveLosses: 0,
      now: Date.now(),
    });
    expect(d.kind).toBe("hold");
  });
});
