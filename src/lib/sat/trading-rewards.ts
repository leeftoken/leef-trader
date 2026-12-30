/**
 * SAT trading-rewards campaign — pure, off-chain scoring.
 *
 * Rewards outside traders of LEEF Trader with SAT from the `smartatrader`
 * `rewards` bucket, in weekly epochs. This module only COMPUTES a dry-run
 * allocation. It never builds, signs or broadcasts a payout.
 *
 * What counts as a trade: a swap in the same transaction as the LEEF Trader
 * platform-fee transfer (fee recipient `smart.ass`, canonical fee memo).
 * The fee is 0.001% of the guaranteed output, so output ≈ fee × 100,000.
 *
 * SAT contracts are not independently audited.
 */

export const PLATFORM_FEE_RATE = 0.00001;
export const PLATFORM_FEE_ACCOUNT = "smart.ass";
export const PLATFORM_FEE_MEMO = "leef-trader platform fee (0.001%)";

/** Project, bot and treasury accounts. None of these can ever earn rewards. */
export const EXCLUDED_ACCOUNTS: readonly string[] = [
  "danishcrypto",
  "qu.ui.wam",
  "skgaw.wam",
  "mywaxgallery",
  "dustwizard42",
  "niftywarlord",
  "smart.ass",
  "smartabot111",
  "smartatrader",
  "smartafees11",
  "smartaadmin1",
  "smartastake1",
  "smartavest11",
  "smartadrop11",
  "gamebreaker1",
  "okxwalletaae",
];

export const EPOCH_SECONDS = 7 * 86_400;
/** Monday 2026-01-05 00:00 UTC — epoch anchor (a Monday). */
export const EPOCH_ANCHOR_SEC = Date.UTC(2026, 0, 5) / 1000;

export type RewardsRules = {
  /** Proposed fixed SAT budget per weekly epoch. Needs owner approval. */
  epochBudgetSat: number;
  /** Share of the live rewards bucket one epoch may use, at most. */
  maxBucketShare: number;
  /** Max share of an epoch's budget one wallet can receive. */
  perWalletCapShare: number;
  /** Opposite-direction swaps inside this window count as a round trip. */
  roundTripWindowSec: number;
  /** Minimum WAX account age at epoch end. */
  minAccountAgeSec: number;
  /** Minimum qualifying swaps in the epoch. */
  minSwaps: number;
  /** Minimum distinct UTC days with a qualifying swap. */
  minActiveDays: number;
  tierWeight: Record<"Free" | "Staker" | "Pro", number>;
};

export const DEFAULT_RULES: RewardsRules = {
  epochBudgetSat: 50,
  maxBucketShare: 0.05,
  perWalletCapShare: 0.1,
  roundTripWindowSec: 15 * 60,
  minAccountAgeSec: 7 * 86_400,
  minSwaps: 3,
  minActiveDays: 2,
  tierWeight: { Free: 1, Staker: 1.5, Pro: 2 },
};

export type Tier = "Free" | "Staker" | "Pro";

/** One LEEF Trader swap proven by a platform-fee transfer in the same tx. */
export type RewardTrade = {
  txid: string;
  /** Unix seconds. */
  timeSec: number;
  /** Account that paid the platform fee (the trader). */
  trader: string;
  /** Final recipient of the swap output, if known. */
  recipient?: string;
  feeAmount: number;
  feeSymbol: string;
  feeContract: string;
  /** Token the trader paid in, "SYMBOL@contract". */
  tokenIn: string;
  /** Token the trader received, "SYMBOL@contract". */
  tokenOut: string;
  /** Amount paid in, in tokenIn units. */
  inputAmount?: number;
  /** WAX value of the trade, if valued by the loader. */
  waxValue?: number;
};

export type WalletInfo = {
  /** Account creation time, unix seconds. Unknown = not eligible (fail closed). */
  createdSec?: number;
  tier?: Tier;
};

export type Epoch = { index: number; startSec: number; endSec: number };

export function epochAt(nowSec: number): Epoch {
  const index = Math.floor((nowSec - EPOCH_ANCHOR_SEC) / EPOCH_SECONDS);
  const startSec = EPOCH_ANCHOR_SEC + index * EPOCH_SECONDS;
  return { index, startSec, endSec: startSec + EPOCH_SECONDS };
}

/** Epoch budget: the fixed proposal, never more than maxBucketShare of the live bucket. */
export function epochPoolSat(bucketSat: number, rules: RewardsRules = DEFAULT_RULES): number {
  if (!(bucketSat > 0)) return 0;
  return floor4(Math.min(rules.epochBudgetSat, bucketSat * rules.maxBucketShare));
}

export function floor4(n: number): number {
  return Math.floor(n * 1e4 + 1e-6) / 1e4;
}

/** Trade size in units of the output token, derived from the 0.001% fee. */
export function outputFromFee(feeAmount: number): number {
  return feeAmount > 0 ? feeAmount / PLATFORM_FEE_RATE : 0;
}

export type ScoredTrade = RewardTrade & {
  /** Output-token units. */
  output: number;
  /** WAX value of the trade. */
  wax: number;
  /** WAX value left after round-trip removal. */
  netWax: number;
  roundTrip: boolean;
};

export type WalletScore = {
  account: string;
  tier: Tier;
  swaps: number;
  activeDays: number;
  roundTrips: number;
  /** Sum of sqrt(net WAX value) over trades. */
  baseScore: number;
  weight: number;
  points: number;
  rewardSat: number;
  capped: boolean;
  eligible: boolean;
  reasons: string[];
};

export type EpochResult = {
  epoch: Epoch;
  poolSat: number;
  rows: WalletScore[];
  excluded: { account: string; reason: string }[];
  totalPoints: number;
  allocatedSat: number;
  /** Always true: this is a proposal for the owner to review, never a payment. */
  dryRun: true;
};

const excludedSet = new Set(EXCLUDED_ACCOUNTS);

export function isExcluded(account: string): boolean {
  return excludedSet.has(account);
}

/**
 * WAX value of a trade: explicit value if the loader supplied one, else the
 * WAX side of the swap. A trade with no WAX side and no supplied value is
 * not valued (returns 0) and earns no points.
 */
export function tradeWaxValue(t: RewardTrade): number {
  if (t.waxValue != null && t.waxValue > 0) return t.waxValue;
  if (t.tokenOut === WAX_KEY) return outputFromFee(t.feeAmount);
  if (t.tokenIn === WAX_KEY && t.inputAmount != null && t.inputAmount > 0) return t.inputAmount;
  return 0;
}

export const WAX_KEY = "WAX@eosio.token";

/**
 * Mark round trips: for each wallet, an opposite-direction swap of the same
 * pair within the window. Both legs earn nothing.
 */
export function markRoundTrips(trades: RewardTrade[], windowSec: number): ScoredTrade[] {
  const out: ScoredTrade[] = trades
    .map((t) => {
      const wax = tradeWaxValue(t);
      return { ...t, output: outputFromFee(t.feeAmount), wax, netWax: wax, roundTrip: false };
    })
    .sort((a, b) => a.timeSec - b.timeSec);
  for (let i = 0; i < out.length; i++) {
    const a = out[i];
    for (let j = i + 1; j < out.length; j++) {
      const b = out[j];
      if (b.timeSec - a.timeSec > windowSec) break;
      if (a.trader !== b.trader || b.roundTrip) continue;
      if (!(a.tokenIn === b.tokenOut && a.tokenOut === b.tokenIn)) continue;
      a.roundTrip = true;
      b.roundTrip = true;
      break;
    }
  }
  for (const t of out) if (t.roundTrip) t.netWax = 0;
  return out;
}

export function scoreEpoch(opts: {
  trades: RewardTrade[];
  wallets?: Record<string, WalletInfo>;
  epoch: Epoch;
  bucketSat: number;
  rules?: RewardsRules;
}): EpochResult {
  const rules = opts.rules ?? DEFAULT_RULES;
  const wallets = opts.wallets ?? {};
  const poolSat = epochPoolSat(opts.bucketSat, rules);
  const excluded: { account: string; reason: string }[] = [];
  const excludedSeen = new Set<string>();

  const inEpoch = opts.trades.filter((t) => t.timeSec >= opts.epoch.startSec && t.timeSec < opts.epoch.endSec);
  const kept: RewardTrade[] = [];
  for (const t of inEpoch) {
    if (isExcluded(t.trader) || (t.recipient && isExcluded(t.recipient) && t.recipient !== PLATFORM_FEE_ACCOUNT)) {
      if (!excludedSeen.has(t.trader)) {
        excludedSeen.add(t.trader);
        excluded.push({ account: t.trader, reason: "project / bot wallet" });
      }
      continue;
    }
    if (t.recipient && t.recipient !== t.trader) {
      // Output sent to a different account: could be a self-transfer between linked wallets.
      if (!excludedSeen.has(`${t.txid}`)) {
        excludedSeen.add(t.txid);
        excluded.push({ account: t.trader, reason: `swap ${t.txid.slice(0, 8)} paid out to ${t.recipient}` });
      }
      continue;
    }
    kept.push(t);
  }

  const scored = markRoundTrips(kept, rules.roundTripWindowSec);
  const byWallet = new Map<string, ScoredTrade[]>();
  for (const t of scored) {
    const list = byWallet.get(t.trader) ?? [];
    list.push(t);
    byWallet.set(t.trader, list);
  }

  const rows: WalletScore[] = [];
  for (const [account, list] of byWallet) {
    const info = wallets[account] ?? {};
    const tier: Tier = info.tier ?? "Free";
    const days = new Set(list.filter((t) => t.netWax > 0).map((t) => Math.floor(t.timeSec / 86_400)));
    const qualifying = list.filter((t) => t.netWax > 0).length;
    const reasons: string[] = [];
    if (info.createdSec == null) reasons.push("account age unknown");
    else if (opts.epoch.endSec - info.createdSec < rules.minAccountAgeSec)
      reasons.push(`account younger than ${Math.round(rules.minAccountAgeSec / 86_400)} days`);
    if (qualifying < rules.minSwaps) reasons.push(`fewer than ${rules.minSwaps} qualifying swaps`);
    if (days.size < rules.minActiveDays) reasons.push(`active on fewer than ${rules.minActiveDays} days`);
    // sqrt per trade: many tiny trades earn less than the same volume in fewer trades,
    // and one huge trade cannot dominate.
    const baseScore = list.reduce((s, t) => s + Math.sqrt(t.netWax), 0);
    const weight = rules.tierWeight[tier];
    rows.push({
      account,
      tier,
      swaps: list.length,
      activeDays: days.size,
      roundTrips: list.filter((t) => t.roundTrip).length,
      baseScore,
      weight,
      points: reasons.length ? 0 : baseScore * weight,
      rewardSat: 0,
      capped: false,
      eligible: reasons.length === 0,
      reasons,
    });
  }

  allocate(rows, poolSat, rules.perWalletCapShare);
  rows.sort((a, b) => b.points - a.points || a.account.localeCompare(b.account));
  const totalPoints = rows.reduce((s, r) => s + r.points, 0);
  const allocatedSat = floor4(rows.reduce((s, r) => s + r.rewardSat, 0));
  return { epoch: opts.epoch, poolSat, rows, excluded, totalPoints, allocatedSat, dryRun: true };
}

/** Proportional split by points, with a per-wallet cap; capped overflow is shared by the rest. */
export function allocate(rows: WalletScore[], poolSat: number, capShare: number): void {
  const cap = poolSat * capShare;
  let remaining = poolSat;
  let open = rows.filter((r) => r.points > 0);
  for (const r of rows) {
    r.rewardSat = 0;
    r.capped = false;
  }
  for (let guard = 0; guard < rows.length + 1 && open.length && remaining > 0; guard++) {
    const pts = open.reduce((s, r) => s + r.points, 0);
    if (!(pts > 0)) break;
    const over = open.filter((r) => (remaining * r.points) / pts > cap + 1e-12);
    if (!over.length) {
      for (const r of open) r.rewardSat = (remaining * r.points) / pts;
      remaining = 0;
      break;
    }
    for (const r of over) {
      r.rewardSat = cap;
      r.capped = true;
      remaining -= cap;
    }
    open = open.filter((r) => !over.includes(r));
  }
  for (const r of rows) r.rewardSat = floor4(r.rewardSat);
}

export type PayoutDryRun = {
  dryRun: true;
  epochIndex: number;
  totalSat: number;
  transfers: { to: string; quantity: string; memo: string }[];
  warnings: string[];
};

/**
 * Build the list the owner reviews before any payout. Refuses excluded
 * accounts and totals above the epoch pool. Produces no transaction.
 */
export function buildPayoutDryRun(result: EpochResult): PayoutDryRun {
  const warnings: string[] = [];
  const transfers: PayoutDryRun["transfers"] = [];
  for (const r of result.rows) {
    if (!(r.rewardSat > 0)) continue;
    if (isExcluded(r.account) || !r.eligible) {
      warnings.push(`refused ${r.account}`);
      continue;
    }
    transfers.push({
      to: r.account,
      quantity: `${r.rewardSat.toFixed(4)} SAT`,
      memo: `LEEF Trader trading rewards epoch ${result.epoch.index}`,
    });
  }
  const totalSat = floor4(transfers.reduce((s, t) => s + Number(t.quantity.split(" ")[0]), 0));
  if (totalSat > result.poolSat + 1e-9) warnings.push("total exceeds epoch pool");
  return { dryRun: true, epochIndex: result.epoch.index, totalSat, transfers, warnings };
}
