/**
 * Expiry-based recovery for a live capital lock whose transaction never landed.
 *
 * Read-only against the chain. Automatic path: once the tx's real expiration
 * (+ indexer buffer) has passed and independent history indexers confirm it is
 * absent, the lock is released and a journal row records it. Manual path:
 * forceClearLockWithJournal() for when indexers are slow/rate-limited/disagree.
 */
import { journal } from "@/lib/leef/journal";
import { verifyTransactionAbsence, type AbsenceVerdict } from "./reconcile";
import {
  forceClearLock,
  markNeverExecuted,
  pendingTxid,
  releaseEligibleAtMs,
  type ClearedLock,
} from "./trade-cycle";

export type ExpiredClearResult =
  | { cleared: true; txid: string; hosts: string[]; verdict: AbsenceVerdict }
  | { cleared: false; verdict: AbsenceVerdict | null };

const inFlight = new Set<string>();

/** True once the pending tx can no longer land and absence checks are worth running. */
export function expiryWindowClosed(nowMs = Date.now()): boolean {
  const at = releaseEligibleAtMs();
  return at != null && nowMs >= at;
}

/**
 * If the locked tx has expired and ≥2 indexers confirm it absent, clear the
 * lock and journal it. Never clears while a node knows the tx, while it could
 * still land, or on a single witness.
 */
export async function autoClearExpiredAbsent(
  txid: string,
  opts?: { verify?: typeof verifyTransactionAbsence; now?: () => number },
): Promise<ExpiredClearResult> {
  if (pendingTxid() !== txid) return { cleared: false, verdict: null };
  const eligibleAt = releaseEligibleAtMs();
  if (eligibleAt == null) return { cleared: false, verdict: null };
  if (inFlight.has(txid)) return { cleared: false, verdict: null };
  inFlight.add(txid);
  try {
    const now = opts?.now ?? Date.now;
    const verdict = await (opts?.verify ?? verifyTransactionAbsence)(txid, eligibleAt, { now });
    if (verdict.status !== "absent") return { cleared: false, verdict };
    // Re-check after the awaits: the lock may have been settled meanwhile.
    if (pendingTxid() !== txid) return { cleared: false, verdict };
    if (!markNeverExecuted(txid, { witnesses: verdict.hosts, nowMs: now() })) {
      return { cleared: false, verdict };
    }
    journal({
      kind: "decision",
      decision: "error",
      mode: "live",
      txid,
      reason: `Dropped/expired transaction ${txid.slice(0, 12)}… cleared automatically: not found on ${verdict.hosts.join(", ")} after its expiry window, so it can never execute. Capital lock released; no fill was booked.`,
    });
    return { cleared: true, txid, hosts: verdict.hosts, verdict };
  } catch {
    return { cleared: false, verdict: null };
  } finally {
    inFlight.delete(txid);
  }
}

/**
 * Manual two-click override. Clears the lock regardless of indexer state and
 * records a clearly labelled manual-override journal entry.
 */
export function forceClearLockWithJournal(): ClearedLock | null {
  const cleared = forceClearLock({ confirmed: true });
  if (!cleared) return null;
  journal({
    kind: "decision",
    decision: "error",
    mode: "live",
    ...(cleared.txid ? { txid: cleared.txid } : {}),
    reason: `MANUAL OVERRIDE: owner force-cleared the live capital lock (${cleared.phase}${cleared.txid ? `, tx ${cleared.txid.slice(0, 12)}…` : ""}) after checking waxblock.io, without indexer proof. If this tx did execute, its fill was not booked.`,
  });
  return cleared;
}
