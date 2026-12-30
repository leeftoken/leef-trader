/**
 * Read-only chain loader for the SAT trading-rewards leaderboard.
 * Reads public Hyperion history and chain tables. Never signs anything.
 */
import { fetchJson } from "@/lib/fetchJson";
import { historyPool } from "@/lib/wax/provider-pool";
import { rpcPost } from "@/lib/wallet/chain";
import { readSatStake, readSub } from "@/lib/sat/contract";
import { resolveSatTier } from "@/lib/sat/tiers";
import {
  PLATFORM_FEE_ACCOUNT,
  PLATFORM_FEE_MEMO,
  isExcluded,
  type Epoch,
  type RewardTrade,
  type WalletInfo,
} from "./trading-rewards";

type Act = {
  trx_id?: string;
  timestamp?: string;
  act?: { account?: string; name?: string; data?: Record<string, unknown> };
};

function historyHosts(): string[] {
  return historyPool
    .health()
    .filter((h) => h.status !== "disabled")
    .slice(0, 3)
    .map((h) => h.url);
}

async function historyGet(path: string): Promise<unknown> {
  let last: unknown;
  for (const host of historyHosts()) {
    try {
      return await fetchJson(host + path, { timeoutMs: 12_000, priority: "low" });
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error("no history endpoint");
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "");

function key(symbol: unknown, contract: unknown): string {
  return `${String(symbol ?? "").toUpperCase()}@${String(contract ?? "")}`;
}

function assetParts(q: unknown): { amount: number; symbol: string } | null {
  const m = /^([0-9.]+)\s+([A-Z]+)$/.exec(String(q ?? ""));
  return m ? { amount: Number(m[1]), symbol: m[2] } : null;
}

/** Turn one transaction's actions into a RewardTrade, or null if it is not a fee-proven swap. */
export function tradeFromTxActions(txid: string, timeSec: number, actions: Act[]): RewardTrade | null {
  const transfers = actions
    .filter((a) => a.act?.name === "transfer")
    .map((a) => ({ contract: String(a.act?.account ?? ""), d: a.act?.data ?? {} }));
  const fee = transfers.find(
    (t) => t.d.to === PLATFORM_FEE_ACCOUNT && t.d.memo === PLATFORM_FEE_MEMO && typeof t.d.from === "string",
  );
  if (!fee) return null;
  const trader = String(fee.d.from);
  const feeAsset = assetParts(fee.d.quantity);
  if (!feeAsset) return null;

  // Input: first transfer from the trader into a swap venue.
  const venues = new Set(["swap.alcor", "swap.box", "swap.taco"]);
  const input = transfers.find((t) => t.d.from === trader && venues.has(String(t.d.to)));
  if (!input) return null;
  const inAsset = assetParts(input.d.quantity);
  if (!inAsset) return null;

  // Output: last transfer from a venue to someone, excluding the venue-internal hops.
  const outs = transfers.filter((t) => venues.has(String(t.d.from)) && !venues.has(String(t.d.to)));
  const last = outs[outs.length - 1];
  if (!last) return null;
  const outAsset = assetParts(last.d.quantity);
  if (!outAsset) return null;

  return {
    txid,
    timeSec,
    trader,
    recipient: String(last.d.to ?? trader),
    feeAmount: feeAsset.amount,
    feeSymbol: feeAsset.symbol,
    feeContract: fee.contract,
    tokenIn: key(inAsset.symbol, input.contract),
    tokenOut: key(outAsset.symbol, last.contract),
    inputAmount: inAsset.amount,
  };
}

export async function loadEpochTrades(epoch: Epoch, maxActions = 2000): Promise<RewardTrade[]> {
  const rows: Act[] = [];
  for (let skip = 0; skip < maxActions; skip += 500) {
    const raw = (await historyGet(
      `/v2/history/get_actions?account=${PLATFORM_FEE_ACCOUNT}&filter=${encodeURIComponent("*:transfer")}` +
        `&sort=desc&limit=500&skip=${skip}&after=${encodeURIComponent(iso(epoch.startSec))}&before=${encodeURIComponent(iso(epoch.endSec))}`,
    )) as { actions?: Act[] };
    const acts = Array.isArray(raw?.actions) ? raw.actions : [];
    rows.push(...acts);
    if (acts.length < 500) break;
  }
  const txids = new Set<string>();
  for (const a of rows) {
    const d = a.act?.data ?? {};
    if (d.to === PLATFORM_FEE_ACCOUNT && d.memo === PLATFORM_FEE_MEMO && typeof d.from === "string" && !isExcluded(d.from) && a.trx_id)
      txids.add(a.trx_id);
  }
  const trades: RewardTrade[] = [];
  for (const id of [...txids].slice(0, 300)) {
    try {
      const tx = (await historyGet(`/v2/history/get_transaction?id=${id}`)) as { actions?: Act[]; timestamp?: string };
      const t = Date.parse(`${tx.timestamp ?? ""}Z`) / 1000;
      const trade = tradeFromTxActions(id, t, tx.actions ?? []);
      if (trade) trades.push(trade);
    } catch {
      /* skip unreadable tx */
    }
  }
  return trades;
}

export async function loadWalletInfo(accounts: string[]): Promise<Record<string, WalletInfo>> {
  const out: Record<string, WalletInfo> = {};
  for (const account of accounts.slice(0, 200)) {
    const info: WalletInfo = {};
    try {
      const a = (await rpcPost("/v1/chain/get_account", { account_name: account }, 8_000, "low")) as { created?: string };
      const c = Date.parse(`${a.created ?? ""}Z`) / 1000;
      if (Number.isFinite(c)) info.createdSec = c;
    } catch {
      /* unknown age: fails closed */
    }
    try {
      const [stake, sub] = await Promise.all([readSatStake(account), readSub(account)]);
      info.tier = resolveSatTier({ stakeRow: stake, sub }).tier;
    } catch {
      info.tier = "Free";
    }
    out[account] = info;
  }
  return out;
}

/** Live SAT balance of the smartatrader `rewards` bucket. */
export async function readRewardsBucketSat(): Promise<number> {
  const r = (await rpcPost(
    "/v1/chain/get_table_rows",
    { json: true, code: "smartatrader", scope: "rewards", table: "buckets", limit: 10 },
    10_000,
    "low",
  )) as { rows?: { balance?: { quantity?: string; contract?: string } }[] };
  const row = (r.rows ?? []).find((x) => x.balance?.contract === "sattoken1111");
  const n = Number(String(row?.balance?.quantity ?? "0").split(" ")[0]);
  return Number.isFinite(n) ? n : 0;
}
