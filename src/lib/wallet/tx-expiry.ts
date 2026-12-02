/**
 * Transaction-expiry constants shared by the capital lock and the chain
 * absence verifier.
 *
 * A WAX transaction can only be included in a block before its own
 * `expiration`. leef-trader's own signer uses SESSION_KEY_EXPIRE_SECONDS and
 * Cloud Wallet / Anchor sessions use the wallet SDK default (~120s), so a
 * dropped broadcast is provably dead within a few minutes — not an hour.
 */

/** Expiry the session-key signer stamps on every transaction (sign.ts). */
export const SESSION_KEY_EXPIRE_SECONDS = 90;

/** Fallback expiry window when a lock has no recorded expiresAt (wallet SDK default). */
export const FALLBACK_TX_EXPIRY_MS = 120_000;

/**
 * Buffer after expiry before absence counts: lets the final blocks reach the
 * history indexers. 120s fallback expiry + 60s buffer = the 3 minute floor.
 */
export const ABSENCE_INDEXER_BUFFER_MS = 60_000;

/** Device clock vs indexer chain time must agree within this to trust a browser-clock `since`. */
export const CLOCK_TOLERANCE_MS = 10 * 60_000;

/** Independent history indexers that must agree the transaction is absent. */
export const MIN_ABSENCE_WITNESSES = 2;

/** Ignore a stored expiresAt this far beyond `since` — it is corrupt, use the fallback. */
const MAX_PLAUSIBLE_EXPIRY_MS = 60 * 60_000;

/**
 * Effective expiry (ms epoch) of a locked tx: the real recorded expiration
 * when plausible, otherwise since + FALLBACK_TX_EXPIRY_MS.
 */
export function effectiveTxExpiryMs(sinceMs: number, expiresAtMs?: number): number {
  if (
    typeof expiresAtMs === "number" &&
    Number.isFinite(expiresAtMs) &&
    expiresAtMs > 0 &&
    expiresAtMs <= sinceMs + MAX_PLAUSIBLE_EXPIRY_MS
  ) {
    return expiresAtMs;
  }
  return sinceMs + FALLBACK_TX_EXPIRY_MS;
}

/** Earliest time absence from the indexers may be treated as "never executed". */
export function absenceEligibleAtMs(sinceMs: number, expiresAtMs?: number): number {
  return effectiveTxExpiryMs(sinceMs, expiresAtMs) + ABSENCE_INDEXER_BUFFER_MS;
}

/** Parse a chain time like "2026-12-02T03:00:00" (UTC, no zone) to ms epoch. */
export function parseChainTimeMs(value: unknown): number | undefined {
  const text = typeof value === "string" ? value : value != null ? String(value) : "";
  if (!text) return undefined;
  const stamped = /(?:Z|[+-]\d\d:?\d\d)$/.test(text) ? text : `${text}Z`;
  const ms = Date.parse(stamped);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}
