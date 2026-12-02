/**
 * Transaction reconciliation.
 *
 * A broadcast txid is NOT a fill. After every live trade we confirm inclusion
 * then read actual token transfers. Those deltas — not the router's quote —
 * update positions, P&L and the journal.
 *
 * Fast path: RPC /v1/history/get_transaction (block inclusion).
 * Fallback: Hyperion /v2/history/get_transaction (transfer parse).
 *
 * Statuses:
 *  - confirmed: the tx executed AND transfer actions were parsed.
 *  - failed:    the tx is on-chain but did not execute (nothing moved).
 *  - unknown:   inclusion may be known, but transfer evidence is not available.
 *               NEVER treat inclusion-only as a completed fill. NEVER retry.
 */
import { fetchJson } from "@/lib/fetchJson";
import { getTransactionStatus } from "./chain";
import { historyPool } from "@/lib/wax/provider-pool";
import { parseAsset } from "./tokens";
import { MAX_TX_LIFETIME_MS, MIN_ABSENCE_WITNESSES, TX_ABSENCE_SAFETY_MARGIN_MS } from "./tx-expiry";

export type TxTransfer = {
  contract: string;
  from: string;
  to: string;
  quantity: string;
  amount: number;
  symbol: string;
  memo: string;
};

export type ReconcileResult =
  | { status: "confirmed"; txid: string; transfers: TxTransfer[] }
  | { status: "failed"; txid: string; error: string }
  | { status: "unknown"; txid: string };

type HyperionAction = {
  /** The action's own ordinal in the transaction trace. */
  action_ordinal?: unknown;
  /** Hyperion's parent action ordinal; notification fragments share this value. */
  creator_action_ordinal?: unknown;
  act?: {
    account?: unknown;
    name?: unknown;
    data?: unknown;
  };
};

/**
 * Pure: pull every token transfer out of a Hyperion get_transaction response.
 * Returns null when the response doesn't look like an indexed transaction
 * (not found yet, wrong shape) so callers keep polling.
 */
export function parseHyperionTransfers(
  raw: unknown,
): { executed: boolean; transfers: TxTransfer[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as { executed?: unknown; actions?: unknown };
  if (!Array.isArray(root.actions) || root.actions.length === 0) return null;
  const executed = root.executed !== false;
  const transfers: TxTransfer[] = [];
  const rows = root.actions as HyperionAction[];
  const ordinal = (value: unknown): string | null =>
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
      ? String(value)
      : null;
  const transferSignature = (row: HyperionAction): string | null => {
    const act = row?.act;
    const data = act?.data as Record<string, unknown> | undefined;
    if (act?.name !== "transfer" || !data) return null;
    return [
      String(act.account ?? ""),
      String(data.from ?? ""),
      String(data.to ?? ""),
      String(data.quantity ?? ""),
      String(data.memo ?? ""),
    ].join("|");
  };

  // Hyperion includes the root action and can also include a notification
  // trace for that same transfer. Root actions have creator ordinal 0, which
  // is shared by every top-level action — treating 0 as a unique key drops
  // legitimate separate route transfers. Index root transfers by their own
  // action ordinal, then suppress only a notification whose parent root has
  // the exact same transfer payload. Distinct root transfers (even identical
  // ones) remain distinct.
  const rootTransferSignatures = new Map<string, string>();
  for (const row of rows) {
    const ownOrdinal = ordinal(row?.action_ordinal);
    const creatorOrdinal = ordinal(row?.creator_action_ordinal);
    const signature = transferSignature(row);
    if (ownOrdinal && (creatorOrdinal == null || creatorOrdinal === "0") && signature) {
      rootTransferSignatures.set(ownOrdinal, signature);
    }
  }

  const seenRootOrdinals = new Set<string>();
  const seenNotificationRows = new Set<string>();
  for (const row of rows) {
    const act = row?.act;
    if (!act || act.name !== "transfer") continue;
    const ownOrdinal = ordinal(row?.action_ordinal);
    const creatorOrdinal = ordinal(row?.creator_action_ordinal);
    const signature = transferSignature(row);

    if (creatorOrdinal && creatorOrdinal !== "0") {
      // Skip a notification copy only when its parent root action is itself
      // present and has the same transfer payload.
      if (signature && rootTransferSignatures.get(creatorOrdinal) === signature) continue;
      // Older providers may omit action_ordinal. In that case retain the
      // historical same-parent duplicate collapse without merging distinct
      // rows that carry separate action ordinals.
      const duplicateKey = ownOrdinal
        ? `parent:${creatorOrdinal}:action:${ownOrdinal}`
        : `parent:${creatorOrdinal}:payload:${signature ?? ""}`;
      if (seenNotificationRows.has(duplicateKey)) continue;
      seenNotificationRows.add(duplicateKey);
    } else if (ownOrdinal) {
      if (seenRootOrdinals.has(ownOrdinal)) continue;
      seenRootOrdinals.add(ownOrdinal);
    }
    const contract = typeof act.account === "string" ? act.account : "";
    const data = (act.data ?? {}) as Record<string, unknown>;
    const from = typeof data.from === "string" ? data.from : "";
    const to = typeof data.to === "string" ? data.to : "";
    const quantity = typeof data.quantity === "string" ? data.quantity : "";
    const memo = typeof data.memo === "string" ? data.memo : "";
    if (!contract || !from || !to || !quantity) continue;
    const asset = parseAsset(quantity);
    if (!asset) continue;
    transfers.push({
      contract,
      from,
      to,
      quantity,
      amount: asset.amount,
      symbol: asset.symbol,
      memo,
    });
  }
  return { executed, transfers };
}

/**
 * Net balance delta for one token from the account's perspective:
 * incoming minus outgoing. Positive = received.
 */
/**
 * A positive output alone does not prove that the intended input amount was
 * fully debited. Require an exact negative delta within one raw token unit.
 */
export function matchesExactDebit(
  actualDelta: number,
  expectedAmount: number,
  decimals: number,
): boolean {
  if (
    !Number.isFinite(actualDelta) ||
    !Number.isFinite(expectedAmount) ||
    expectedAmount <= 0 ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 18
  ) return false;
  const oneRawUnit = 1 / 10 ** decimals;
  return actualDelta < 0 && Math.abs(-actualDelta - expectedAmount) <= oneRawUnit + 1e-12;
}

export function assetDelta(
  transfers: TxTransfer[],
  account: string,
  symbol: string,
  contract?: string,
): number {
  let delta = 0;
  for (const t of transfers) {
    if (t.symbol !== symbol) continue;
    if (contract && t.contract !== contract) continue;
    if (t.to === account) delta += t.amount;
    if (t.from === account) delta -= t.amount;
  }
  return delta;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Verdict over the per-host Hyperion parses. Executed stays single-source
 * (the transfer evidence is the cross-check); a FAILED verdict unlocks
 * capital, so it requires ≥2 agreeing indexers — one stale or malicious
 * Hyperion must never flip a landed tx to "failed".
 * Exported pure for regression tests.
 */
export function hyperionTxVerdict(
  txid: string,
  parsed: ({ executed: boolean; transfers: TxTransfer[] } | null)[],
): ReconcileResult | null {
  const found = parsed.filter((p): p is { executed: boolean; transfers: TxTransfer[] } => p != null);
  const good = found.find((p) => p.executed && p.transfers.length > 0);
  if (good) return { status: "confirmed", txid, transfers: good.transfers };
  if (found.filter((p) => !p.executed).length >= 2) {
    return { status: "failed", txid, error: "Transaction failed on-chain — nothing moved" };
  }
  return null;
}

async function hyperionOnce(txid: string): Promise<ReconcileResult | null> {
  const hosts = historyPool
    .health()
    .filter((e) => e.status !== "disabled")
    .slice(0, 3);
  const parsed = await Promise.all(
    hosts.map(async (e) => {
      try {
        const raw = await fetchJson(
          `${e.url}/v2/history/get_transaction?id=${encodeURIComponent(txid)}`,
          {
            timeoutMs: 5_000,
            priority: "high",
            context: { operation: "Hyperion tx lookup", endpoint: `${e.url}/v2/history/get_transaction`, params: { id: txid } },
          },
        );
        return parseHyperionTransfers(raw);
      } catch {
        return null; /* host down / not indexed yet */
      }
    }),
  );
  return hyperionTxVerdict(txid, parsed);
}

/**
 * Confirm inclusion as quickly as the chain will tell us.
 *
 * 1. RPC history status (block inclusion) — usually sub-second after land.
 * 2. Hyperion for transfer parse (needed for exact fill amounts).
 *
 * Default budget is short on the HOT path (~1.2s). If RPC inclusion is
 * visible before Hyperion transfer indexing, the result remains UNKNOWN.
 * Callers must keep the capital lock and must not book estimated P&L.
 */
export async function waitForTransaction(
  txid: string,
  opts?: { attempts?: number; delayMs?: number; budgetMs?: number },
): Promise<ReconcileResult> {
  const budgetMs = opts?.budgetMs ?? 1_200;
  const attempts = Math.max(1, opts?.attempts ?? 3);
  const delayMs = Math.max(80, opts?.delayMs ?? 250);
  const t0 = Date.now();

  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(delayMs);
    if (Date.now() - t0 > budgetMs) break;

    const rpc = await getTransactionStatus(txid);
    if (rpc === "hard_fail" || rpc === "soft_fail") {
      return { status: "failed", txid, error: "Transaction failed on-chain — nothing moved" };
    }

    const hyp = await hyperionOnce(txid);
    if (hyp) return hyp;

    // RPC inclusion without parsed transfers is not enough to settle a fill.
    // Keep polling within this budget; if indexing still lags, return UNKNOWN
    // so callers retain the capital lock and do not book the router estimate.
  }
  return { status: "unknown", txid };
}

/**
 * Background transfer parse after a fast inclusion confirm. Never retries
 * the original transaction — only reads history.
 */
export async function reconcileTransfersLater(
  txid: string,
  opts?: { attempts?: number; delayMs?: number; budgetMs?: number },
): Promise<ReconcileResult> {
  const attempts = Math.max(1, opts?.attempts ?? 8);
  const delayMs = Math.max(100, opts?.delayMs ?? 800);
  const budgetMs = Math.max(delayMs, opts?.budgetMs ?? 12_000);
  const startedAt = Date.now();

  // RPC inclusion can precede Hyperion's indexing of token transfer actions.
  // Poll history itself before treating the transaction as reconciled.
  for (let i = 0; i < attempts && Date.now() - startedAt < budgetMs; i += 1) {
    if (i > 0) await sleep(delayMs);
    const history = await hyperionOnce(txid);
    if (history?.status === "failed") return history;
    if (history?.status === "confirmed" && history.transfers.length > 0) return history;
  }

  // An empty transfer list is not evidence of a settled trade.
  return await waitForTransaction(txid, {
    attempts: 1,
    delayMs,
    budgetMs: Math.max(1_200, budgetMs),
  });
}

/* ------------------------------------------------------------------------ *
 * Absence verification (expired / never-executed transactions)
 *
 * Hyperion answers a lookup for a txid it has never seen with
 *   { executed: false, trx_id, lib, last_indexed_block, last_indexed_block_time }
 * and NO `actions`. parseHyperionTransfers() deliberately returns null for
 * that shape ("keep polling"), which is right while a fresh tx may still be
 * indexing — but it left a tx that never landed (broadcast dropped, expired,
 * rejected by a node) locked forever, because nothing ever turned "not found"
 * into a verdict. This section does that, strictly read-only and only when
 * the transaction can no longer be included in a block.
 * ------------------------------------------------------------------------ */

export type HyperionAbsence = {
  /** Last block the indexer has processed. */
  lastIndexedBlock: number;
  /** Chain time (ms epoch) of that block — the indexer has seen everything before it. */
  indexedThroughMs: number;
  lib: number;
};

/**
 * Pure: recognise Hyperion's "transaction not found" answer for exactly this
 * txid. Returns null for anything else (found, errors, wrong txid, no index
 * progress information) so absence is never inferred from a bad response.
 */
export function parseHyperionAbsence(txid: string, raw: unknown): HyperionAbsence | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as {
    executed?: unknown;
    trx_id?: unknown;
    actions?: unknown;
    lib?: unknown;
    last_indexed_block?: unknown;
    last_indexed_block_time?: unknown;
  };
  if (root.executed !== false) return null;
  if (typeof root.trx_id !== "string" || root.trx_id.toLowerCase() !== txid.toLowerCase()) return null;
  if (root.actions !== undefined && !(Array.isArray(root.actions) && root.actions.length === 0)) return null;
  const lib = Number(root.lib);
  const lastIndexedBlock = Number(root.last_indexed_block);
  if (!Number.isFinite(lib) || lib <= 0 || !Number.isFinite(lastIndexedBlock) || lastIndexedBlock <= 0) return null;
  if (typeof root.last_indexed_block_time !== "string") return null;
  // Hyperion prints UTC without a zone suffix.
  const stamp = /(?:Z|[+-]\d\d:?\d\d)$/.test(root.last_indexed_block_time)
    ? root.last_indexed_block_time
    : `${root.last_indexed_block_time}Z`;
  const indexedThroughMs = Date.parse(stamp);
  if (!Number.isFinite(indexedThroughMs)) return null;
  return { lastIndexedBlock, indexedThroughMs, lib };
}

export type AbsenceObservation = {
  host: string;
  /** "present": the host knows the tx (any actions). "absent": clean not-found. null: error/unusable. */
  result: "present" | "absent" | null;
  absence?: HyperionAbsence;
};

export type AbsenceVerdict =
  | {
      status: "absent";
      txid: string;
      hosts: string[];
      /** Chain time every witness had indexed through. */
      indexedThroughMs: number;
      eligibleAtMs: number;
    }
  | { status: "too_early"; txid: string; eligibleAtMs: number }
  | { status: "present"; txid: string }
  | { status: "unverified"; txid: string; reason: string };

/** Earliest chain time at which a lock stamped at `sinceMs` can be judged. */
export function absenceEligibleAtMs(sinceMs: number): number {
  return sinceMs + MAX_TX_LIFETIME_MS + TX_ABSENCE_SAFETY_MARGIN_MS;
}

/**
 * Pure verdict. "absent" requires ALL of:
 *  - no host reports the tx (any "present" -> normal reconciliation applies);
 *  - at least MIN_ABSENCE_WITNESSES distinct hosts return a clean not-found;
 *  - every counted witness has indexed chain time past
 *    since + max tx lifetime + safety margin (so the tx can no longer land,
 *    and anything that did land is far behind LIB and would be indexed);
 *  - the browser clock agrees with chain time (otherwise `since` is not
 *    comparable with the indexers' chain time).
 */
export function absenceVerdict(
  txid: string,
  sinceMs: number,
  nowMs: number,
  observations: AbsenceObservation[],
): AbsenceVerdict {
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) {
    return { status: "unverified", txid, reason: "The lock has no valid start time, so expiry cannot be proven." };
  }
  if (observations.some((o) => o.result === "present")) return { status: "present", txid };

  const eligibleAtMs = absenceEligibleAtMs(sinceMs);
  if (nowMs < eligibleAtMs) return { status: "too_early", txid, eligibleAtMs };

  const witnesses = new Map<string, HyperionAbsence>();
  for (const o of observations) {
    if (o.result !== "absent" || !o.absence) continue;
    if (o.absence.indexedThroughMs < eligibleAtMs) continue;
    witnesses.set(o.host.toLowerCase(), o.absence);
  }
  if (witnesses.size < MIN_ABSENCE_WITNESSES) {
    return {
      status: "unverified",
      txid,
      reason: `Only ${witnesses.size} of the required ${MIN_ABSENCE_WITNESSES} independent history nodes confirmed this transaction is absent after its expiry window.`,
    };
  }
  const indexedThroughMs = Math.min(...[...witnesses.values()].map((w) => w.indexedThroughMs));
  if (Math.abs(nowMs - indexedThroughMs) > TX_ABSENCE_SAFETY_MARGIN_MS) {
    return {
      status: "unverified",
      txid,
      reason: "Your device clock and the chain/indexer time disagree by more than 15 minutes, so the expiry window cannot be trusted.",
    };
  }
  return { status: "absent", txid, hosts: [...witnesses.keys()], indexedThroughMs, eligibleAtMs };
}

/**
 * Read-only: ask several independent Hyperion hosts whether `txid` exists and
 * judge whether it provably never executed. Never retries or broadcasts.
 */
export async function verifyTransactionAbsence(
  txid: string,
  sinceMs: number,
  opts?: { maxHosts?: number; now?: () => number },
): Promise<AbsenceVerdict> {
  const hosts = historyPool
    .health()
    .filter((e) => e.status !== "disabled")
    .slice(0, Math.max(MIN_ABSENCE_WITNESSES, opts?.maxHosts ?? 5));
  const observations = await Promise.all(
    hosts.map(async (e): Promise<AbsenceObservation> => {
      let host = e.url;
      try {
        host = new URL(e.url).hostname;
      } catch {
        /* keep raw url */
      }
      try {
        const raw = await fetchJson(
          `${e.url}/v2/history/get_transaction?id=${encodeURIComponent(txid)}`,
          {
            timeoutMs: 6_000,
            priority: "high",
            context: { operation: "Hyperion tx absence check", endpoint: `${e.url}/v2/history/get_transaction`, params: { id: txid } },
          },
        );
        const absence = parseHyperionAbsence(txid, raw);
        if (absence) return { host, result: "absent", absence };
        const found = parseHyperionTransfers(raw);
        const rows = (raw as { actions?: unknown } | null)?.actions;
        if (found || (Array.isArray(rows) && rows.length > 0)) return { host, result: "present" };
        return { host, result: null };
      } catch {
        return { host, result: null };
      }
    }),
  );
  return absenceVerdict(txid, sinceMs, (opts?.now ?? Date.now)(), observations);
}
