/**
 * Profitability & fee-burn guardrails for atomic arbitrage and recovery settlement.
 *
 * Enforces:
 *  - No same-pool round-trips on profit strategies (blocks Pool X -> Pool X bleed).
 *  - Excludes >=1.00% fee pools from profit arbs unless gross spread > 1.50%.
 *  - Strict post-fee net floor (>= +0.15% after all hop fees, impact, and platform fee).
 *  - Accurate realized P&L + volume/echo cost accounting for slow-indexed tx recovery.
 */
import { feeToPct } from "./amm";
import { usdPriceOf } from "./cost-model";
import { PLATFORM_FEE_ACCOUNT, PLATFORM_FEE_RATE } from "./platform-fee";
import type { LeefSnapshot } from "./types";
export type TransferLike = { contract: string; from: string; to: string; amount: number; symbol: string; memo?: string; quantity?: string };

export const MIN_PROFIT_ARB_NET_PCT = 0.15;
export const HIGH_FEE_POOL_PCT = 1.0;
export const HIGH_FEE_MIN_GROSS_PCT = 1.5;

export type QuotedLegLike = {
  input: string;
  output?: string;
  memo: string;
  route?: number[];
};

/** Extract Alcor pool IDs from leg.route or swapexactin#<ids>#... memo. */
export function extractPoolIdsFromLegs(legs: QuotedLegLike[]): number[] {
  const out: number[] = [];
  for (const leg of legs) {
    if (Array.isArray(leg.route) && leg.route.length > 0) {
      for (const id of leg.route) {
        if (Number.isInteger(id) && id > 0) out.push(id);
      }
      continue;
    }
    const m = /^swapexactin#([^#]+)#/i.exec(leg.memo || "");
    if (!m) continue;
    for (const tok of m[1]!.split(",")) {
      const id = Number(tok.trim());
      if (Number.isInteger(id) && id > 0) out.push(id);
    }
  }
  return out;
}

export type ArbQuoteValidation = {
  ok: boolean;
  reason: string;
  netPct: number;
  grossSpreadPct: number;
  totalHopFeePct: number;
  buyPoolIds: number[];
  sellPoolIds: number[];
};

/**
 * Validate a venue-quoted atomic arb before signing.
 * Blocks same-pool collapse, >=1% fee pool traps, and sub-floor net returns.
 */
export function validateArbQuote(opts: {
  quoteIn: number;
  quoteOut: number;
  baseOut: number;
  baseSold: number;
  buyPoolId: number;
  sellPoolId: number;
  buyLegs: QuotedLegLike[];
  sellLegs: QuotedLegLike[];
  snap: LeefSnapshot;
  minProfitPct: number;
  allowSamePool: boolean;
}): ArbQuoteValidation {
  const buyPoolIds = extractPoolIdsFromLegs(opts.buyLegs);
  const sellPoolIds = extractPoolIdsFromLegs(opts.sellLegs);
  const feeLookup = new Map<number, number>();
  for (const p of opts.snap.pools) feeLookup.set(p.id, feeToPct(p.fee));
  for (const p of opts.snap.aux ?? []) {
    if (!feeLookup.has(p.id)) feeLookup.set(p.id, feeToPct(p.fee));
  }

  const allPoolIds = [...buyPoolIds, ...sellPoolIds];
  const totalHopFeePct = allPoolIds.reduce((sum, id) => sum + (feeLookup.get(id) ?? 0.3), 0);

  // Account for 0.001% platform fee on quoteOut.
  const quoteOutAfterFee = opts.quoteOut * (1 - PLATFORM_FEE_RATE);
  // Leftover base dust (baseOut - baseSold) is valued conservatively at the sell execution price.
  const baseDust = Math.max(0, opts.baseOut - opts.baseSold);
  const sellQuotePerBase = opts.baseSold > 0 ? opts.quoteOut / opts.baseSold : 0;
  const dustQuoteEq = baseDust * sellQuotePerBase * 0.99; // 1% haircut to liquidate dust
  const effectiveQuoteOut = quoteOutAfterFee + dustQuoteEq;
  const netPct = opts.quoteIn > 0 ? (effectiveQuoteOut / opts.quoteIn - 1) * 100 : -100;
  const grossSpreadPct = netPct + totalHopFeePct;

  if (!opts.allowSamePool) {
    if (opts.buyPoolId === opts.sellPoolId) {
      return {
        ok: false,
        reason: `Same-pool round-trip blocked (#${opts.buyPoolId} -> #${opts.buyPoolId})`,
        netPct,
        grossSpreadPct,
        totalHopFeePct,
        buyPoolIds,
        sellPoolIds,
      };
    }
    const buySet = new Set(buyPoolIds);
    const overlap = sellPoolIds.filter((id) => buySet.has(id));
    if (overlap.length > 0) {
      return {
        ok: false,
        reason: `Alcor router collapsed arb into overlapping pool(s) #${overlap.join(", #")}`,
        netPct,
        grossSpreadPct,
        totalHopFeePct,
        buyPoolIds,
        sellPoolIds,
      };
    }
    const highFeePools = [...new Set(allPoolIds)].filter(
      (id) => (feeLookup.get(id) ?? 0) >= HIGH_FEE_POOL_PCT,
    );
    if (highFeePools.length > 0 && grossSpreadPct <= HIGH_FEE_MIN_GROSS_PCT) {
      return {
        ok: false,
        reason: `High-fee (>=1%) pool #${highFeePools.join(", #")} blocked: gross spread ${grossSpreadPct.toFixed(2)}% <= ${HIGH_FEE_MIN_GROSS_PCT}%`,
        netPct,
        grossSpreadPct,
        totalHopFeePct,
        buyPoolIds,
        sellPoolIds,
      };
    }
    const requiredNetPct = Math.max(MIN_PROFIT_ARB_NET_PCT, opts.minProfitPct);
    if (netPct + 1e-9 < requiredNetPct) {
      return {
        ok: false,
        reason: `Post-fee net ${netPct.toFixed(2)}% < required +${requiredNetPct.toFixed(2)}% (hop fees ${totalHopFeePct.toFixed(2)}%)`,
        netPct,
        grossSpreadPct,
        totalHopFeePct,
        buyPoolIds,
        sellPoolIds,
      };
    }
  } else if (netPct + 1e-9 < opts.minProfitPct) {
    return {
      ok: false,
      reason: `Volume round-trip net ${netPct.toFixed(2)}% breaches loss budget ${opts.minProfitPct.toFixed(2)}%`,
      netPct,
      grossSpreadPct,
      totalHopFeePct,
      buyPoolIds,
      sellPoolIds,
    };
  }

  return {
    ok: true,
    reason: `Validated arb: net ${netPct.toFixed(2)}% (hop fees ${totalHopFeePct.toFixed(2)}%)`,
    netPct,
    grossSpreadPct,
    totalHopFeePct,
    buyPoolIds,
    sellPoolIds,
  };
}

export type RecoveredSettlement = {
  pnlUsd: number;
  volumeUsd: number;
  echoCostUsd: number;
  lpFeesUsd: number;
  platformFeeUsd: number;
};

/**
 * Compute settled P&L, volume, and fees from confirmed on-chain transfers during
 * delayed recovery (pollUnknown) so daily loss limits and echo budgets never drift.
 */
export function settleRecoveredPnl(opts: {
  transfers: TransferLike[];
  account: string;
  quoteSymbol: string;
  quoteContract: string;
  baseSymbol: string;
  baseContract: string;
  snap: LeefSnapshot;
  isVolume: boolean;
  defaultFeePct?: number;
}): RecoveredSettlement {
  const qSym = opts.quoteSymbol.toUpperCase();
  const bSym = opts.baseSymbol.toUpperCase();
  const quotePx = usdPriceOf(qSym, opts.snap);
  const basePx = usdPriceOf(bSym, opts.snap);

  let quoteDelta = 0;
  let baseDelta = 0;
  let quoteVolume = 0;
  let platformFeeUsd = 0;

  for (const t of opts.transfers) {
    const sym = t.symbol.toUpperCase();
    const amt = Number(t.amount) || 0;
    if (!(amt > 0)) continue;

    const isPlatFee =
      t.from === opts.account &&
      t.to === PLATFORM_FEE_ACCOUNT &&
      /platform fee/i.test(t.memo || "");
    if (isPlatFee) {
      const px = sym === qSym ? quotePx : sym === bSym ? basePx : usdPriceOf(sym, opts.snap);
      platformFeeUsd += amt * px;
    }

    if (t.contract === opts.quoteContract && sym === qSym) {
      if (t.to === opts.account) {
        quoteDelta += amt;
        quoteVolume += amt;
      }
      if (t.from === opts.account) {
        quoteDelta -= amt;
        if (!isPlatFee) quoteVolume += amt;
      }
    } else if (t.contract === opts.baseContract && sym === bSym) {
      if (t.to === opts.account) baseDelta += amt;
      if (t.from === opts.account) baseDelta -= amt;
    }
  }

  const pnlUsd = quoteDelta * quotePx + baseDelta * basePx;
  const volumeUsd = quoteVolume * quotePx;
  const feeRate = (opts.defaultFeePct ?? 0.3) / 100;
  const lpFeesUsd = volumeUsd * feeRate;
  const echoCostUsd = opts.isVolume ? Math.max(0, -pnlUsd) : 0;

  return { pnlUsd, volumeUsd, echoCostUsd, lpFeesUsd, platformFeeUsd };
}

export type RecoveredFillPnl = {
  /** When false, the confirmed-path rules say this fill is not a closed trade. */
  book: boolean;
  pnlUsd: number;
  volumeUsd: number;
  echoCostUsd: number;
  lpFeesUsd: number;
  platformFeeUsd: number;
};

const NO_RECOVERED_PNL: RecoveredFillPnl = {
  book: false,
  pnlUsd: 0,
  volumeUsd: 0,
  echoCostUsd: 0,
  lpFeesUsd: 0,
  platformFeeUsd: 0,
};

/**
 * Realized USD P&L for a recovered live fill.
 *
 * Confirmed buys open or add to a position and do not book realized P&L.
 * Confirmed sells book proceeds minus the saved entry cost. Mark-to-market
 * of the swap (`settleRecoveredPnl`) is the wrong number for those actions:
 * a recovered losing sell looks flat, so the daily-loss and consecutive-loss
 * stops never see the loss.
 */
export function recoveredFillPnlUsd(opts: {
  action: string | undefined;
  actualOut: number;
  quoteUsd: number;
  entryCostUsd?: number | null;
  strategy?: string;
  transfers: TransferLike[];
  account: string;
  quoteSymbol: string;
  quoteContract: string;
  baseSymbol: string;
  baseContract: string;
  snap: LeefSnapshot;
}): RecoveredFillPnl {
  const action = opts.action;
  if (action === "buy" || action === "rebalance" || action == null) return NO_RECOVERED_PNL;

  if (action === "sell") {
    const entryCostUsd = Number(opts.entryCostUsd);
    if (!(opts.quoteUsd > 0) || !(opts.actualOut > 0) || !Number.isFinite(entryCostUsd) || !(entryCostUsd > 0)) {
      return NO_RECOVERED_PNL;
    }
    return {
      ...NO_RECOVERED_PNL,
      book: true,
      pnlUsd: opts.actualOut * opts.quoteUsd - entryCostUsd,
    };
  }

  if (action === "arb") {
    if (!(opts.quoteUsd > 0)) return NO_RECOVERED_PNL;
    const qSym = opts.quoteSymbol.toUpperCase();
    let quoteDelta = 0;
    let platformFeeUsd = 0;
    for (const t of opts.transfers) {
      const amt = Number(t.amount) || 0;
      if (!(amt > 0)) continue;
      const isPlatFee =
        t.from === opts.account &&
        t.to === PLATFORM_FEE_ACCOUNT &&
        /platform fee/i.test(t.memo || "");
      if (isPlatFee && t.symbol.toUpperCase() === qSym) platformFeeUsd += amt * opts.quoteUsd;
      if (t.contract === opts.quoteContract && t.symbol.toUpperCase() === qSym) {
        if (t.to === opts.account) quoteDelta += amt;
        if (t.from === opts.account) quoteDelta -= amt;
      }
    }
    const notionalUsd = Math.abs(quoteDelta) > 0 ? Math.abs(quoteDelta) * opts.quoteUsd : 0;
    return {
      book: true,
      pnlUsd: quoteDelta * opts.quoteUsd,
      volumeUsd: 0,
      echoCostUsd: 0,
      lpFeesUsd: notionalUsd * 0.003,
      platformFeeUsd,
    };
  }

  if (action === "swap") {
    if (opts.strategy !== "volume") return NO_RECOVERED_PNL;
    const settled = settleRecoveredPnl({
      transfers: opts.transfers,
      account: opts.account,
      quoteSymbol: opts.quoteSymbol,
      quoteContract: opts.quoteContract,
      baseSymbol: opts.baseSymbol,
      baseContract: opts.baseContract,
      snap: opts.snap,
      isVolume: true,
    });
    return { book: true, ...settled };
  }

  return NO_RECOVERED_PNL;
}
