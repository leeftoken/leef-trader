/**
 * Transaction-expiry constants shared by the capital lock and the chain
 * absence verifier.
 *
 * A WAX transaction can only be included in a block before its own
 * `expiration`, and mainnet caps that at `max_transaction_lifetime`
 * (3600s). The bot builds, signs and only then stamps the lock, so a lock
 * older than lifetime + margin belongs to a transaction that can no longer
 * land in any future block.
 */
export const MAX_TX_LIFETIME_MS = 60 * 60_000;

/**
 * Extra margin on top of the max lifetime. Covers LIB lag (~3 min), history
 * indexer lag and small browser/chain clock skew.
 */
export const TX_ABSENCE_SAFETY_MARGIN_MS = 15 * 60_000;

/** Earliest age of a lock at which "never executed" may even be considered. */
export const MIN_ABSENCE_LOCK_AGE_MS = MAX_TX_LIFETIME_MS + TX_ABSENCE_SAFETY_MARGIN_MS;

/** Independent history indexers that must agree the transaction is absent. */
export const MIN_ABSENCE_WITNESSES = 2;
