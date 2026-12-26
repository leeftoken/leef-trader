/**
 * SAT Membership Tiers (Free / Staker / Pro) resolved from on-chain
 * smartastake1::stakes and smartatrader::subs tables.
 */
import { toEpochSec, type SatStakeRow, type Sub } from "./contract";

export type SatTierName = "Free" | "Staker" | "Pro";

export const SAT_STAKER_THRESHOLD = 10_000;
export const SAT_PRO_THRESHOLD = 100_000;

const PLAN_TIER: Record<number, SatTierName> = {
  1: "Staker",
  11: "Staker",
  2: "Pro",
  12: "Pro",
  3: "Pro",
  13: "Pro",
};

export const SAT_TIER_META: Record<
  SatTierName,
  { maxStrategySlots: number; platformFeePct: number; perks: string[] }
> = {
  Free: {
    maxStrategySlots: 1,
    platformFeePct: 0.001,
    perks: [
      "1 active strategy slot & manual swaps",
      "Farm-Boost LP dry-run preview",
      "Public Telegram commands (/price, /pools, /farms, /arb)",
    ],
  },
  Staker: {
    maxStrategySlots: 3,
    platformFeePct: 0.001,
    perks: [
      "3 strategy slots + Fee-Aware Grid & Dip DCA presets",
      "Read-only Telegram DM alerts (out-of-range LP & claimable rewards)",
      "SAT Staker badge",
    ],
  },
  Pro: {
    maxStrategySlots: 99,
    platformFeePct: 0,
    perks: [
      "Unlimited strategy slots & 1-click Farm-Boost LP+stake",
      "Multi-pool net-positive arb alerts & 1-click claim-all",
      "0% platform fee & SAT Pro badge",
    ],
  },
};

export type ResolvedSatTier = {
  tier: SatTierName;
  via: string;
  stakedSat: number;
  pendingRewardsWax: number;
  subActive: boolean;
  subPlan: number | null;
  subExpiresSec: number | null;
  maxStrategySlots: number;
  platformFeePct: number;
  perks: string[];
};

export function resolveSatTier(opts: {
  sub?: Sub | null;
  stakeRow?: SatStakeRow | null;
  nowSec?: number;
}): ResolvedSatTier {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const stakedSat = opts.stakeRow ? Number(opts.stakeRow.amount || 0) / 1e4 : 0;
  const pendingRewardsWax = opts.stakeRow ? Number(opts.stakeRow.pending_rewards || 0) / 1e8 : 0;

  const stakeTier: SatTierName =
    stakedSat >= SAT_PRO_THRESHOLD
      ? "Pro"
      : stakedSat >= SAT_STAKER_THRESHOLD
        ? "Staker"
        : "Free";

  const expSec = opts.sub ? toEpochSec(opts.sub.expires) : 0;
  const subActive = !!opts.sub && expSec > nowSec;
  // Unknown or malformed plan ids stay Free. A qualifying on-chain SAT stake
  // can still raise the result to Staker or Pro below.
  const subTier: SatTierName = subActive ? (PLAN_TIER[Number(opts.sub!.plan)] ?? "Free") : "Free";

  const rank: Record<SatTierName, number> = { Free: 0, Staker: 1, Pro: 2 };
  const tier: SatTierName = rank[stakeTier] >= rank[subTier] ? stakeTier : subTier;
  const via =
    tier === "Free"
      ? "none"
      : rank[stakeTier] >= rank[subTier] && stakeTier !== "Free"
        ? `SAT stake (${stakedSat.toLocaleString("en-US", { maximumFractionDigits: 0 })} SAT)`
        : `smartatrader plan #${opts.sub!.plan}`;

  const meta = SAT_TIER_META[tier];
  return {
    tier,
    via,
    stakedSat,
    pendingRewardsWax,
    subActive,
    subPlan: subActive ? Number(opts.sub!.plan) : null,
    subExpiresSec: subActive ? expSec : null,
    maxStrategySlots: meta.maxStrategySlots,
    platformFeePct: meta.platformFeePct,
    perks: meta.perks,
  };
}
