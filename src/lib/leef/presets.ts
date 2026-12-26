/**
 * One-click profitable presets for LEEF Trader:
 *  - Farm-Boost LP+Stake dry-run preview (50/50 split, aligned CLMM ticks, daily yield, worst-case fees)
 *  - Fee-Aware Grid preset (minimum step >= 2.5%, auto-scaled to actual pool fee tier)
 *  - Dip DCA one-way accumulation preset (single-leg fee, zero round-trip bleed)
 */
import { DEFAULT_RISK, type BotRisk, type BotStrategy } from "./bot-engine";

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
}): FarmBoostPreview {
  const amountUsd = Math.max(0, Number(opts.amountUsd) || 0);
  const rangePct = Math.min(80, Math.max(10, Number(opts.rangePct ?? 35)));
  const spacing = alcorTickSpacing(opts.feePpm);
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
