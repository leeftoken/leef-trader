/**
 * Live-trade state machine.
 *
 * SIGNING  — exclusive; only one signer in flight.
 * BROADCASTED / RECONCILING — market scans may continue; no new live trade
 *   that could spend the same capital.
 * UNKNOWN  — NEVER submit another live trade. Poll until capital is known.
 * FAILED / CONFIRMED — unlock.
 *
 * Paper mode never takes the capital lock.
 */
import { absenceEligibleAtMs, MIN_ABSENCE_WITNESSES } from "./tx-expiry";

export type TradePhase =
  | "idle"
  | "preparing"
  | "quoted"
  | "signing"
  | "broadcasted"
  | "reconciling"
  | "confirmed"
  | "failed"
  | "unknown"
  | "blocked";

export type CycleTimings = {
  snapshotFetchMs: number;
  poolRefreshMs: number;
  tradeHistoryMs: number;
  venueDiscoveryMs: number;
  queueWaitMs: number;
  networkMs: number;
  parseMs: number;
  priceOracleMs: number;
  routeSearchMs: number;
  sizeOptimizationMs: number;
  netEdgeMs: number;
  quoteMs: number;
  /** Exact venue-quote re-verification (growth firewall) before sign. */
  quoteVerifyMs: number;
  riskMs: number;
  policyMs: number;
  signMs: number;
  broadcastMs: number;
  confirmationMs: number;
  totalTradeCycleMs: number;
  candidateCount: number;
  routeCount: number;
  quoteCount: number;
  rejectedCandidates: number;
};

export const emptyTimings = (): CycleTimings => ({
  snapshotFetchMs: 0,
  poolRefreshMs: 0,
  tradeHistoryMs: 0,
  venueDiscoveryMs: 0,
  queueWaitMs: 0,
  networkMs: 0,
  parseMs: 0,
  priceOracleMs: 0,
  routeSearchMs: 0,
  sizeOptimizationMs: 0,
  netEdgeMs: 0,
  quoteMs: 0,
  quoteVerifyMs: 0,
  riskMs: 0,
  policyMs: 0,
  signMs: 0,
  broadcastMs: 0,
  confirmationMs: 0,
  totalTradeCycleMs: 0,
  candidateCount: 0,
  routeCount: 0,
  quoteCount: 0,
  rejectedCandidates: 0,
});

export type BotTradeIntent = {
  action: "buy" | "sell" | "swap" | "arb";
  tokenIn: string;
  tokenOut: string;
  amountIn: number;
  expectedOut: number;
  sizeUsd: number;
  strategy: string;
  base: string;
  quote: string;
  leefUsd: number;
  waxUsd: number;
  predEdgePct?: number;
  poolIds?: number[];
  hops?: number;
  venues?: string[];
  /** True only after the deterministic bot state updates were persisted for this fill. */
  stateApplied?: boolean;
};

type Lock = {
  phase: TradePhase;
  txid?: string;
  account?: string;
  intent?: BotTradeIntent;
  since: number;
  /**
   * Real on-chain expiration (ms epoch) of the signed transaction, when the
   * signer knew it. After it passes (+ indexer buffer) the tx can no longer land.
   */
  expiresAt?: number;
  /** Why a txid-less blocked lock exists; corrupt storage is never user-clearable. */
  blockedCause?: "interrupted-signing" | "corrupt-storage";
};

function validText(value: unknown, maxLength = 128): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

/** Accept only the small, non-secret candidate fields needed for safe reload recovery. */
function normalizeTradeIntent(value: unknown): BotTradeIntent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (
    (v.action !== "buy" && v.action !== "sell" && v.action !== "swap" && v.action !== "arb") ||
    !validText(v.tokenIn, 128) ||
    !validText(v.tokenOut, 128) ||
    !validText(v.strategy, 64) ||
    !validText(v.base, 64) ||
    !validText(v.quote, 64)
  ) return undefined;

  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  if (
    !finite(v.amountIn) || v.amountIn <= 0 ||
    !finite(v.expectedOut) || v.expectedOut <= 0 ||
    !finite(v.sizeUsd) || v.sizeUsd < 0 ||
    !finite(v.leefUsd) || v.leefUsd < 0 ||
    !finite(v.waxUsd) || v.waxUsd < 0
  ) return undefined;

  const intent: BotTradeIntent = {
    action: v.action,
    tokenIn: v.tokenIn.trim(),
    tokenOut: v.tokenOut.trim(),
    amountIn: v.amountIn,
    expectedOut: v.expectedOut,
    sizeUsd: v.sizeUsd,
    strategy: v.strategy.trim(),
    base: v.base.trim(),
    quote: v.quote.trim(),
    leefUsd: v.leefUsd,
    waxUsd: v.waxUsd,
  };
  if (v.stateApplied !== undefined) {
    if (typeof v.stateApplied !== "boolean") return undefined;
    intent.stateApplied = v.stateApplied;
  }
  if (v.predEdgePct !== undefined) {
    if (!finite(v.predEdgePct)) return undefined;
    intent.predEdgePct = v.predEdgePct;
  }
  if (v.poolIds !== undefined) {
    if (
      !Array.isArray(v.poolIds) ||
      v.poolIds.length > 16 ||
      !v.poolIds.every((id) => Number.isInteger(id) && (id as number) >= 0)
    ) return undefined;
    intent.poolIds = [...v.poolIds] as number[];
  }
  if (v.hops !== undefined) {
    if (!Number.isInteger(v.hops) || (v.hops as number) < 1 || (v.hops as number) > 10) {
      return undefined;
    }
    intent.hops = v.hops as number;
  }
  if (v.venues !== undefined) {
    if (
      !Array.isArray(v.venues) ||
      v.venues.length > 16 ||
      !v.venues.every((venue) => validText(venue, 64))
    ) return undefined;
    intent.venues = v.venues.map((venue) => (venue as string).trim());
  }
  return intent;
}

function savedIntent(saved: Partial<Lock>): Pick<Lock, "intent"> {
  const intent = normalizeTradeIntent(saved.intent);
  return intent ? { intent } : {};
}

function savedExpiry(saved: Partial<Lock>): Pick<Lock, "expiresAt"> {
  const at = saved.expiresAt;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? { expiresAt: at } : {};
}

const carryExpiry = (l: Lock): Pick<Lock, "expiresAt"> =>
  l.expiresAt != null ? { expiresAt: l.expiresAt } : {};

export const TRADE_CYCLE_STORAGE_KEY = "leef-live-capital-lock-v1";

function readSavedLock(): Lock {
  try {
    if (typeof localStorage === "undefined") return { phase: "idle", since: 0 };
    const raw = localStorage.getItem(TRADE_CYCLE_STORAGE_KEY);
    if (!raw) return { phase: "idle", since: 0 };
    const saved = JSON.parse(raw) as Partial<Lock>;
    if (!Number.isFinite(saved.since) || typeof saved.since !== "number") {
      return { phase: "blocked", since: Date.now(), blockedCause: "corrupt-storage" };
    }
    if (typeof saved.txid === "string" && /^[a-f0-9]{64}$/i.test(saved.txid)) {
      return {
        phase: "unknown",
        txid: saved.txid,
        ...(typeof saved.account === "string" && saved.account ? { account: saved.account } : {}),
        ...savedIntent(saved),
        ...savedExpiry(saved),
        since: saved.since,
      };
    }
    // Preserve a corrupt-storage quarantine across reloads. Older, valid
    // txid-less signing records are treated as interrupted wallet prompts.
    const blockedCause = saved.blockedCause === "corrupt-storage"
      ? "corrupt-storage"
      : "interrupted-signing";
    return {
      phase: "blocked",
      ...(typeof saved.account === "string" && saved.account ? { account: saved.account } : {}),
      ...savedIntent(saved),
      ...savedExpiry(saved),
      since: saved.since,
      blockedCause,
    };
  } catch {
    return { phase: "blocked", since: Date.now(), blockedCause: "corrupt-storage" };
  }
}

function persistLock(next: Lock): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (next.phase === "idle" || next.phase === "failed") {
      localStorage.removeItem(TRADE_CYCLE_STORAGE_KEY);
      return;
    }
    localStorage.setItem(TRADE_CYCLE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be unavailable in private or restricted browser contexts.
    // The in-memory lock still protects this tab.
  }
}

let lock: Lock = readSavedLock();
let lastTimings: CycleTimings = emptyTimings();

export function lastCycleTimings(): CycleTimings {
  return lastTimings;
}

export function recordCycleTimings(t: CycleTimings): void {
  lastTimings = t;
}

export function tradePhase(): TradePhase {
  return lock.phase;
}

export function pendingTxid(): string | undefined {
  return lock.txid;
}

/** Time the current/last live signing attempt began, for recovery review. */
export function tradeStartedAt(): number {
  return lock.since;
}

/** Account associated with the pending live signing attempt, when saved. */
export function tradeAccount(): string | undefined {
  return lock.account;
}

/** Non-secret candidate metadata persisted for safe read-only recovery after reload. */
export function tradeIntent(): BotTradeIntent | undefined {
  return lock.intent;
}

/**
 * Persist that the bot's position/statistics mutation already reflects this
 * exact confirmed txid. Reload recovery then finishes Journal/lock settlement
 * without applying the same fill to bot state a second time.
 */
export function markTradeStateApplied(txid: string): boolean {
  if (
    lock.txid !== txid ||
    (lock.phase !== "broadcasted" && lock.phase !== "reconciling" && lock.phase !== "unknown") ||
    !lock.intent
  ) return false;
  lock = {
    ...lock,
    intent: { ...lock.intent, stateApplied: true },
  };
  persistLock(lock);
  return true;
}

/** True when a new LIVE transaction must not be submitted. */
export function liveCapitalBlocked(): boolean {
  return (
    lock.phase === "signing" ||
    lock.phase === "broadcasted" ||
    lock.phase === "reconciling" ||
    lock.phase === "unknown" ||
    lock.phase === "blocked"
  );
}

export function beginSigning(account?: string, intent?: BotTradeIntent): boolean {
  if (liveCapitalBlocked()) return false;
  const normalizedIntent = normalizeTradeIntent(intent);
  // A bot-managed caller supplies intent; reject malformed metadata before
  // signing rather than create a broadcast that cannot be reconstructed safely.
  if (intent !== undefined && !normalizedIntent) return false;
  lock = {
    phase: "signing",
    ...(account?.trim() ? { account: account.trim() } : {}),
    ...(normalizedIntent ? { intent: normalizedIntent } : {}),
    since: Date.now(),
  };
  persistLock(lock);
  return true;
}

export function markBroadcast(txid: string): void {
  // dispatchActions is also used by non-bot wallet screens. Only a bot cycle
  // that acquired the signing lock may claim the shared bot capital lock.
  if (lock.phase !== "signing" && !(lock.phase === "broadcasted" && lock.txid === txid)) return;
  lock = {
    phase: "broadcasted",
    txid,
    ...(lock.account ? { account: lock.account } : {}),
    ...(lock.intent ? { intent: lock.intent } : {}),
    ...carryExpiry(lock),
    since: lock.phase === "broadcasted" && lock.txid === txid ? lock.since : Date.now(),
  };
  persistLock(lock);
}

/** Preserve the lock when an external wallet outcome is ambiguous and gave no txid. */
export function markInterruptedSigning(): void {
  if (lock.phase !== "signing") return;
  lock = {
    phase: "blocked",
    ...(lock.account ? { account: lock.account } : {}),
    ...(lock.intent ? { intent: lock.intent } : {}),
    ...carryExpiry(lock),
    since: lock.since,
    blockedCause: "interrupted-signing",
  };
  persistLock(lock);
}

export function markReconciling(txid: string): void {
  if (
    lock.phase !== "broadcasted" &&
    !(lock.phase === "reconciling" && lock.txid === txid)
  ) return;
  if (lock.txid && lock.txid !== txid) return;
  lock = {
    phase: "reconciling",
    txid,
    ...(lock.account ? { account: lock.account } : {}),
    ...(lock.intent ? { intent: lock.intent } : {}),
    ...carryExpiry(lock),
    since: lock.phase === "reconciling" && lock.txid === txid ? lock.since : Date.now(),
  };
  persistLock(lock);
}

function canSettleLock(txid: string): boolean {
  return (
    /^[a-f0-9]{64}$/i.test(txid) &&
    lock.txid === txid &&
    (lock.phase === "broadcasted" || lock.phase === "reconciling" || lock.phase === "unknown")
  );
}

/** Release only the exact live transaction whose position/journal was reconciled. */
export function markConfirmed(txid: string): void {
  if (!canSettleLock(txid)) return;
  lock = { phase: "idle", since: Date.now() };
  persistLock(lock);
}

/** Release only the exact live transaction independently confirmed failed. */
export function markFailed(txid: string): void {
  if (!canSettleLock(txid)) return;
  lock = { phase: "idle", since: Date.now() };
  persistLock(lock);
}

/**
 * Record the REAL on-chain expiration (ms epoch) of the transaction about to
 * be signed/broadcast. Call before markBroadcast/markUnknown; ignored unless
 * a bot-owned lock exists.
 */
export function noteTxExpiry(expiresAtMs: number): void {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return;
  if (lock.phase !== "signing" && lock.phase !== "broadcasted" && lock.phase !== "reconciling" && lock.phase !== "unknown") return;
  lock = { ...lock, expiresAt: expiresAtMs };
  persistLock(lock);
}

/** Recorded real tx expiration of the current lock, if known. */
export function tradeExpiresAt(): number | undefined {
  return lock.expiresAt;
}

/**
 * Earliest time (ms epoch) at which the current txid lock may be auto-cleared
 * on proof of absence: real expiry (or since + 120s fallback) + indexer buffer.
 */
export function releaseEligibleAtMs(): number | undefined {
  if (!lock.txid || !Number.isFinite(lock.since) || lock.since <= 0) return undefined;
  return absenceEligibleAtMs(lock.since, lock.expiresAt);
}

/**
 * Release a lock whose transaction provably NEVER executed: its expiry (plus
 * the indexer buffer) has passed and independent history indexers all confirmed
 * it absent. Automatic — no click needed. Defence in depth: re-checks the lock
 * itself, not just the caller:
 *  - only the exact locked txid, in a broadcast/reconciling/unknown phase;
 *  - now must be past the lock's own expiry + buffer;
 *  - at least MIN_ABSENCE_WITNESSES distinct witnesses must be supplied.
 */
export function markNeverExecuted(
  txid: string,
  evidence: { witnesses: string[]; nowMs?: number },
): boolean {
  if (!canSettleLock(txid)) return false;
  const distinct = new Set(evidence.witnesses.map((w) => w.trim().toLowerCase()).filter(Boolean));
  if (distinct.size < MIN_ABSENCE_WITNESSES) return false;
  const now = evidence.nowMs ?? Date.now();
  const eligibleAt = releaseEligibleAtMs();
  if (eligibleAt == null || now < eligibleAt) return false;
  lock = { phase: "idle", since: now };
  persistLock(lock);
  return true;
}

export type ClearedLock = {
  phase: TradePhase;
  txid?: string;
  account?: string;
  since: number;
  expiresAt?: number;
};

/**
 * Manual escape hatch: the owner checked an explorer and wants the lock gone,
 * even when indexers are slow, rate-limited or disagree. Requires explicit
 * confirmation. Clears broadcast/reconciling/unknown locks and txid-less
 * blocked locks (including corrupt storage). Never touches an active signing
 * prompt or an idle lock. Returns the cleared lock for the override journal
 * entry, or null when nothing was cleared.
 */
export function forceClearLock(opts: { confirmed: boolean }): ClearedLock | null {
  if (opts.confirmed !== true) return null;
  if (
    lock.phase !== "broadcasted" &&
    lock.phase !== "reconciling" &&
    lock.phase !== "unknown" &&
    lock.phase !== "blocked"
  ) return null;
  const cleared: ClearedLock = {
    phase: lock.phase,
    ...(lock.txid ? { txid: lock.txid } : {}),
    ...(lock.account ? { account: lock.account } : {}),
    since: lock.since,
    ...(lock.expiresAt != null ? { expiresAt: lock.expiresAt } : {}),
  };
  lock = { phase: "idle", since: Date.now() };
  persistLock(lock);
  return cleared;
}

/** Capital may have moved. Do not retry. Keep the txid. */
export function markUnknown(txid: string): void {
  // Only a bot-owned signing/broadcast cycle may hold the bot capital lock.
  // A non-bot UI action cannot create or overwrite one by using the shared signer.
  if (
    lock.phase !== "signing" &&
    !(lock.phase === "broadcasted" && lock.txid === txid) &&
    !(lock.phase === "reconciling" && lock.txid === txid) &&
    !(lock.phase === "unknown" && lock.txid === txid)
  ) return;
  lock = {
    phase: "unknown",
    txid,
    ...(lock.account ? { account: lock.account } : {}),
    ...(lock.intent ? { intent: lock.intent } : {}),
    ...carryExpiry(lock),
    // Re-marking the SAME unknown tx (every read-only recovery poll does this)
    // must not restart its age: expiry-based release measures from the first
    // time the lock was taken, otherwise a reload or poll would reset it forever.
    since: lock.txid === txid && lock.since > 0 ? lock.since : Date.now(),
  };
  persistLock(lock);
}

export function abortSigning(): void {
  if (lock.phase === "signing") {
    lock = { phase: "idle", since: Date.now() };
    persistLock(lock);
  }
}

/**
 * Explicit operator acknowledgement after inspecting wallet/account history.
 * This never clears a lock with a txid, an active signing attempt, or corrupt
 * storage. The UI must only call it after the user confirms no trade landed.
 */
export function canConfirmInterruptedSigningNoBroadcast(account?: string): boolean {
  const requestedAccount = account?.trim();
  return (
    lock.phase === "blocked" &&
    !lock.txid &&
    lock.blockedCause === "interrupted-signing" &&
    !!requestedAccount &&
    (!lock.account || lock.account === requestedAccount)
  );
}

export function confirmInterruptedSigningNoBroadcast(account?: string): boolean {
  if (!canConfirmInterruptedSigningNoBroadcast(account)) {
    return false;
  }
  lock = { phase: "idle", since: Date.now() };
  persistLock(lock);
  return true;
}

export function unknownBlockReason(): string | null {
  if (lock.phase === "blocked" && !lock.txid) {
    return lock.blockedCause === "corrupt-storage"
      ? "The saved live-trade lock is malformed — manual support review is required; do not clear it"
      : "A prior wallet signing attempt was interrupted — inspect wallet activity before submitting another trade";
  }
  if (lock.phase !== "unknown" || !lock.txid) return null;
  return `Previous tx ${lock.txid.slice(0, 10)}… is UNKNOWN / unresolved — not submitting another trade until settlement is reconciled`;
}

/** Refresh the in-memory guard from browser storage (also useful after app mount). */
export function restoreTradeCycleLock(): TradePhase {
  lock = readSavedLock();
  return lock.phase;
}
