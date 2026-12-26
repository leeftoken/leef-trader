/**
 * One-click profitable presets for LEEF Trader:
 *  - Farm-Boost LP+Stake dry-run preview (50/50 split, aligned CLMM ticks, daily yield, worst-case fees)
 *  - Fee-Aware Grid preset (minimum step >= 2.5%, auto-scaled to actual pool fee tier)
 *  - Dip DCA one-way accumulation preset (single-leg fee, zero round-trip bleed)
 */
import { DEFAULT_RISK, type BotRisk, type BotStrategy } from "./bot-engine";
import { feeApyPct } from "./analytics";
import type { AuxPool, LeefPool, LeefSnapshot } from "./types";

export type FarmBoostPreview = {
  poolId: number;
  pair: string;
  amountUsd: number;
  amountAUsd: number;
  amountBUsd: number;
  rangePct: number;
  tickLower: number;
  tickUpper: number;
  netAprPct: number;
  expectedDailyUsd: number;
  expectedMonthlyUsd: number;
  worstCaseEntryFeeUsd: number;
  worstCaseEntryFeePct: number;
  breakevenDays: number;
};

/** Standard Alcor CLMM tick spacing by fee tier (in ppm: 500 -> 10, 3000 -> 60, 10000 -> 200). */
export function alcorTickSpacing(feePpm: number): number {
  if (feePpm <= 500) return 10;
  if (feePpm <= 3000) return 60;
  return 200;
}

/**
 * Compute a dry-run Farm-Boost LP preview before signing:
 * expected daily/monthly yield, aligned CLMM tick bounds, and worst-case entry fees + slippage.
 */
export function buildFarmBoostPreview(opts: {
  poolId: number;
  pair: string;
  currentTick: number;
  feePpm: number;
  amountUsd: number;
  rangePct?: number;
  farmAprPct?: number;
  feeAprPct?: number;
  slippagePct?: number;
  /** Live pool tick spacing. When omitted, spacing is inferred from the fee tier. */
  tickSpacing?: number;
}): FarmBoostPreview {
  const amountUsd = Math.max(0, Number(opts.amountUsd) || 0);
  const rangePct = Math.min(80, Math.max(10, Number(opts.rangePct ?? 35)));
  const liveSpacing = Number(opts.tickSpacing);
  const spacing = Number.isFinite(liveSpacing) && liveSpacing > 0 ? liveSpacing : alcorTickSpacing(opts.feePpm);
  const halfTicks = Math.max(
    spacing,
    Math.round(Math.log(1 + rangePct / 100) / Math.log(1.0001) / spacing) * spacing,
  );
  const alignedCenter = Math.round(opts.currentTick / spacing) * spacing;
  const tickLower = alignedCenter - halfTicks;
  const tickUpper = alignedCenter + halfTicks;

  const feePct = (Number(opts.feePpm) || 3000) / 10_000;
  const slippagePct = Math.max(0.1, Number(opts.slippagePct ?? 0.6));
  // 50% of notional is swapped to balance the two sides -> 0.5 * (fee + slippage), plus LP deposit slippage buffer
  const worstCaseEntryFeePct = 0.5 * feePct + slippagePct;
  const worstCaseEntryFeeUsd = (amountUsd * worstCaseEntryFeePct) / 100;

  const netAprPct = Math.max(0, Number(opts.farmAprPct ?? 0)) + Math.max(0, Number(opts.feeAprPct ?? 0));
  const expectedDailyUsd = (amountUsd * (netAprPct / 100)) / 365;
  const expectedMonthlyUsd = expectedDailyUsd * 30;
  const breakevenDays = expectedDailyUsd > 0 ? worstCaseEntryFeeUsd / expectedDailyUsd : Infinity;

  return {
    poolId: opts.poolId,
    pair: opts.pair,
    amountUsd,
    amountAUsd: amountUsd / 2,
    amountBUsd: amountUsd / 2,
    rangePct,
    tickLower,
    tickUpper,
    netAprPct,
    expectedDailyUsd,
    expectedMonthlyUsd,
    worstCaseEntryFeeUsd,
    worstCaseEntryFeePct,
    breakevenDays,
  };
}

/**
 * Minimum profitable grid step for a pool fee tier (%):
 * Always >= 2.5%, and scales up for 1.00% fee pools so each completed grid
 * cycle clears 2 * poolFeePct + slippage with >= 1.5% net profit.
 */
export function minFeeAwareGridStepPct(poolFeePct: number): number {
  const fee = Math.max(0, Number(poolFeePct) || 0.3);
  return Math.max(2.5, Number((fee * 2 + 1.9).toFixed(2)));
}

export function buildFeeAwareGridPreset(poolFeePct = 0.3, baseRisk: BotRisk = DEFAULT_RISK): {
  strategy: BotStrategy;
  risk: BotRisk;
} {
  return {
    strategy: "grid",
    risk: {
      ...baseRisk,
      gridStepPct: minFeeAwareGridStepPct(poolFeePct),
      maxEchoLossPct: 0,
      minNetEdgePct: Math.max(0.15, baseRisk.minNetEdgePct),
      cooldownSec: Math.max(30, baseRisk.cooldownSec),
      maxTradesHour: Math.min(12, baseRisk.maxTradesHour),
    },
  };
}

export function buildDipDcaPreset(baseRisk: BotRisk = DEFAULT_RISK): {
  strategy: BotStrategy;
  risk: BotRisk;
} {
  return {
    strategy: "dca",
    risk: {
      ...baseRisk,
      maxEchoLossPct: 0,
      slippage: Math.min(0.6, baseRisk.slippage),
      maxImpactPct: Math.min(2, baseRisk.maxImpactPct),
      cooldownSec: Math.max(60, baseRisk.cooldownSec),
      maxTradesHour: Math.min(6, baseRisk.maxTradesHour),
    },
  };
}

/**
 * Alcor CLMM tick from `sqrtPriceX64`.
 * price = (sqrtPriceX64 / 2^64)^2, tick = floor(log(price) / log(1.0001)).
 * Matches `currSlot.tick` on live swap.alcor pools.
 */
export function tickFromSqrtPriceX64(sqrtPriceX64: string | number | bigint | undefined): number | null {
  if (sqrtPriceX64 == null || sqrtPriceX64 === "") return null;
  let sqrt: bigint;
  try {
    sqrt = BigInt(sqrtPriceX64);
  } catch {
    return null;
  }
  if (sqrt <= 0n) return null;
  const ratio = Number(sqrt) / 2 ** 64;
  const price = ratio * ratio;
  if (!Number.isFinite(price) || price <= 0) return null;
  return Math.floor(Math.log(price) / Math.log(1.0001));
}

type PreviewPool = {
  id: number;
  fee: number;
  feePct: number;
  tickSpacing?: number;
  sqrtPriceX64?: string;
  tvlUsd: number;
  volume24Usd: number;
  pairLabel: string;
};

function labelLeefPool(p: LeefPool): string {
  return `${p.pair.symbol}/${p.leef.symbol}`;
}

function labelAuxPool(p: AuxPool): string {
  return `${p.tokenA.symbol}/${p.tokenB.symbol}`;
}

/** The desk's selected pool, from the LEEF books or the aux books. */
export function findSnapshotPool(
  snap: Pick<LeefSnapshot, "pools" | "aux">,
  selectedPoolId: number | null | undefined,
): PreviewPool | null {
  if (selectedPoolId == null || !Number.isFinite(selectedPoolId)) return null;
  const leef = snap.pools.find((p) => p.id === selectedPoolId);
  if (leef) {
    return {
      id: leef.id,
      fee: leef.fee,
      feePct: leef.feePct,
      tickSpacing: leef.tickSpacing,
      sqrtPriceX64: leef.sqrtPriceX64,
      tvlUsd: leef.tvlUsd,
      volume24Usd: leef.volume24Usd,
      pairLabel: labelLeefPool(leef),
    };
  }
  const aux = snap.aux.find((p) => p.id === selectedPoolId);
  if (!aux) return null;
  return {
    id: aux.id,
    fee: aux.fee,
    feePct: aux.feePct,
    sqrtPriceX64: aux.sqrtPriceX64,
    tvlUsd: aux.tvlUsd,
    volume24Usd: aux.volume24Usd,
    pairLabel: labelAuxPool(aux),
  };
}

/** Live pool fee in percent (0.3 for a 3000 ppm pool, 1 for a 10000 ppm pool). */
export function livePoolFeePct(pool: { fee?: number; feePct?: number } | null | undefined): number | null {
  if (!pool) return null;
  if (typeof pool.feePct === "number" && Number.isFinite(pool.feePct) && pool.feePct > 0) return pool.feePct;
  if (typeof pool.fee === "number" && Number.isFinite(pool.fee) && pool.fee > 0) return pool.fee / 10_000;
  return null;
}

/**
 * Farm-Boost preview from the live selected pool.
 * Returns null when that pool is missing or has no usable sqrt price, rather
 * than substituting a hardcoded pool, tick, fee, or APR.
 * Farm APR is not in the snapshot, so yield uses the pool's live fee APY only.
 */
export function buildFarmBoostPreviewFromSnapshot(
  snap: Pick<LeefSnapshot, "pools" | "aux">,
  selectedPoolId: number | null | undefined,
  amountUsd: number,
  rangePct = 35,
): FarmBoostPreview | null {
  const pool = findSnapshotPool(snap, selectedPoolId);
  if (!pool) return null;
  const currentTick = tickFromSqrtPriceX64(pool.sqrtPriceX64);
  const feePpm = Number(pool.fee);
  if (currentTick == null || !Number.isFinite(feePpm) || feePpm <= 0) return null;
  const feeAprPct = feeApyPct({
    tvlUsd: pool.tvlUsd,
    volume24Usd: pool.volume24Usd,
    feePct: livePoolFeePct(pool) ?? feePpm / 10_000,
  });
  return buildFarmBoostPreview({
    poolId: pool.id,
    pair: pool.pairLabel,
    currentTick,
    feePpm,
    tickSpacing: pool.tickSpacing,
    amountUsd,
    rangePct,
    farmAprPct: 0,
    feeAprPct,
  });
}
