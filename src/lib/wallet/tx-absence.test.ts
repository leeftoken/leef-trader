import { afterEach, describe, expect, it } from "vitest";
import {
  absenceEligibleAtMs,
  absenceVerdict,
  hyperionTxVerdict,
  parseHyperionAbsence,
  parseHyperionTransfers,
  type AbsenceObservation,
} from "./reconcile";
import {
  TRADE_CYCLE_STORAGE_KEY,
  beginSigning,
  liveCapitalBlocked,
  markBroadcast,
  markNeverExecuted,
  markUnknown,
  pendingTxid,
  restoreTradeCycleLock,
  tradePhase,
  tradeStartedAt,
} from "./trade-cycle";
import { MIN_ABSENCE_LOCK_AGE_MS } from "./tx-expiry";

/** The stuck production transaction. */
const TXID = "49fbaee393a07ad13e0234f91f3b46862d051bc97a51c45fcfc1e06d45f26229";

/** Verbatim Hyperion not-found bodies for TXID (api.waxsweden.org / wax.eosusa.io, 2026-12-02). */
const SWEDEN_NOT_FOUND = {
  query_time_ms: 34.039,
  executed: false,
  trx_id: TXID,
  lib: 469382010,
  cached_lib: false,
  last_indexed_block: 469382097,
  last_indexed_block_time: "2026-12-02T02:34:37.000",
};
const EOSUSA_NOT_FOUND = {
  query_time_ms: 10.561,
  executed: false,
  trx_id: TXID,
  lib: 469382478,
  cached_lib: true,
  last_indexed_block: 469382578,
  last_indexed_block_time: "2026-12-02T02:38:37.500",
};

const SINCE = Date.parse("2026-12-02T00:00:00Z");
const NOW_OK = Date.parse("2026-12-02T02:40:00Z"); // 2h40 after SINCE
const abs = (host: string, raw: unknown): AbsenceObservation => {
  const absence = parseHyperionAbsence(TXID, raw);
  return { host, result: absence ? "absent" : null, ...(absence ? { absence } : {}) };
};

describe("Hyperion not-found shape (the stuck tx)", () => {
  it("is NOT transfer evidence, so the old path stayed 'unknown' forever", () => {
    expect(parseHyperionTransfers(SWEDEN_NOT_FOUND)).toBeNull();
    expect(hyperionTxVerdict(TXID, [null, null, null])).toBeNull();
  });

  it("parses as a clean absence with UTC index time", () => {
    const a = parseHyperionAbsence(TXID, SWEDEN_NOT_FOUND)!;
    expect(a.lastIndexedBlock).toBe(469382097);
    expect(a.indexedThroughMs).toBe(Date.parse("2026-12-02T02:34:37.000Z"));
  });

  it("rejects look-alikes: wrong txid, found, executed, missing progress, junk", () => {
    expect(parseHyperionAbsence(TXID, { ...SWEDEN_NOT_FOUND, trx_id: "b".repeat(64) })).toBeNull();
    expect(parseHyperionAbsence(TXID, { ...SWEDEN_NOT_FOUND, executed: true })).toBeNull();
    expect(parseHyperionAbsence(TXID, { ...SWEDEN_NOT_FOUND, actions: [{ act: {} }] })).toBeNull();
    expect(parseHyperionAbsence(TXID, { ...SWEDEN_NOT_FOUND, last_indexed_block_time: undefined })).toBeNull();
    expect(parseHyperionAbsence(TXID, { ...SWEDEN_NOT_FOUND, last_indexed_block: 0 })).toBeNull();
    expect(parseHyperionAbsence(TXID, { ...SWEDEN_NOT_FOUND, last_indexed_block_time: "garbage" })).toBeNull();
    expect(parseHyperionAbsence(TXID, null)).toBeNull();
    expect(parseHyperionAbsence(TXID, { message: "Route not found" })).toBeNull();
  });
});

describe("absenceVerdict", () => {
  const both = [abs("api.waxsweden.org", SWEDEN_NOT_FOUND), abs("wax.eosusa.io", EOSUSA_NOT_FOUND)];

  it("proves absence once two independent indexers are past the expiry window", () => {
    const v = absenceVerdict(TXID, SINCE, NOW_OK, both);
    expect(v.status).toBe("absent");
    if (v.status === "absent") {
      expect(v.hosts).toEqual(["api.waxsweden.org", "wax.eosusa.io"]);
      expect(v.indexedThroughMs).toBe(Date.parse("2026-12-02T02:34:37.000Z"));
    }
  });

  it("stays locked while the transaction could still be included (in-flight safety)", () => {
    // 10 minutes after the lock was taken: tx may still land on chain.
    const early = SINCE + 10 * 60_000;
    const v = absenceVerdict(TXID, early, early + 60_000, both);
    expect(v.status).toBe("too_early");
    if (v.status === "too_early") expect(v.eligibleAtMs).toBe(absenceEligibleAtMs(early));
    // Even exactly at expiry (no margin) it is still too early.
    expect(absenceVerdict(TXID, SINCE, SINCE + 60 * 60_000, both).status).toBe("too_early");
  });

  it("requires two DISTINCT witnesses (same host twice counts once)", () => {
    const dup = [abs("api.waxsweden.org", SWEDEN_NOT_FOUND), abs("API.waxsweden.org", SWEDEN_NOT_FOUND)];
    expect(absenceVerdict(TXID, SINCE, NOW_OK, dup).status).toBe("unverified");
    expect(absenceVerdict(TXID, SINCE, NOW_OK, [both[0]!]).status).toBe("unverified");
    expect(absenceVerdict(TXID, SINCE, NOW_OK, [both[0]!, { host: "x", result: null }]).status).toBe("unverified");
  });

  it("ignores a stale indexer that has not indexed past the expiry window", () => {
    const stale = abs("stale.example", { ...EOSUSA_NOT_FOUND, last_indexed_block_time: "2026-12-02T00:30:00.000" });
    expect(absenceVerdict(TXID, SINCE, NOW_OK, [both[0]!, stale]).status).toBe("unverified");
  });

  it("any host that knows the tx wins over absent witnesses", () => {
    const present: AbsenceObservation = { host: "wax.cryptolions.io", result: "present" };
    expect(absenceVerdict(TXID, SINCE, NOW_OK, [...both, present]).status).toBe("present");
  });

  it("refuses when the device clock disagrees with chain time", () => {
    // Device clock 3h behind chain time: `since` is not comparable.
    const skewedNow = NOW_OK + 3 * 3_600_000;
    expect(absenceVerdict(TXID, SINCE, skewedNow, both).status).toBe("unverified");
  });

  it("refuses an invalid lock start time", () => {
    expect(absenceVerdict(TXID, 0, NOW_OK, both).status).toBe("unverified");
    expect(absenceVerdict(TXID, Number.NaN, NOW_OK, both).status).toBe("unverified");
  });
});

describe("markNeverExecuted lock release", () => {
  afterEach(() => {
    localStorage.removeItem(TRADE_CYCLE_STORAGE_KEY);
    restoreTradeCycleLock();
  });

  function lockedUnknown(sinceMs: number) {
    localStorage.setItem(
      TRADE_CYCLE_STORAGE_KEY,
      JSON.stringify({ phase: "unknown", txid: TXID, account: "trader.leef", since: sinceMs }),
    );
    expect(restoreTradeCycleLock()).toBe("unknown");
  }
  const witnesses = ["api.waxsweden.org", "wax.eosusa.io"];

  it("releases an aged, twice-verified, user-confirmed lock", () => {
    lockedUnknown(SINCE);
    expect(markNeverExecuted(TXID, { witnesses, userConfirmed: true, nowMs: NOW_OK })).toBe(true);
    expect(tradePhase()).toBe("idle");
    expect(liveCapitalBlocked()).toBe(false);
    expect(localStorage.getItem(TRADE_CYCLE_STORAGE_KEY)).toBeNull();
    expect(restoreTradeCycleLock()).toBe("idle");
  });

  it("never releases without explicit user confirmation", () => {
    lockedUnknown(SINCE);
    expect(markNeverExecuted(TXID, { witnesses, userConfirmed: false, nowMs: NOW_OK })).toBe(false);
    expect(liveCapitalBlocked()).toBe(true);
  });

  it("never releases a young lock (tx may still be in flight)", () => {
    lockedUnknown(SINCE);
    const now = SINCE + MIN_ABSENCE_LOCK_AGE_MS - 1;
    expect(markNeverExecuted(TXID, { witnesses, userConfirmed: true, nowMs: now })).toBe(false);
    expect(liveCapitalBlocked()).toBe(true);
    expect(markNeverExecuted(TXID, { witnesses, userConfirmed: true, nowMs: SINCE + MIN_ABSENCE_LOCK_AGE_MS })).toBe(true);
  });

  it("needs two distinct witnesses and the exact txid", () => {
    lockedUnknown(SINCE);
    expect(markNeverExecuted(TXID, { witnesses: ["a"], userConfirmed: true, nowMs: NOW_OK })).toBe(false);
    expect(markNeverExecuted(TXID, { witnesses: ["a", "A"], userConfirmed: true, nowMs: NOW_OK })).toBe(false);
    expect(markNeverExecuted("b".repeat(64), { witnesses, userConfirmed: true, nowMs: NOW_OK })).toBe(false);
    expect(pendingTxid()).toBe(TXID);
    expect(liveCapitalBlocked()).toBe(true);
  });

  it("cannot release signing / blocked / idle locks", () => {
    expect(beginSigning("trader.leef")).toBe(true);
    expect(markNeverExecuted(TXID, { witnesses, userConfirmed: true, nowMs: NOW_OK })).toBe(false);
    expect(tradePhase()).toBe("signing");
  });
});

describe("recovery polling does not reset the lock age", () => {
  afterEach(() => {
    localStorage.removeItem(TRADE_CYCLE_STORAGE_KEY);
    restoreTradeCycleLock();
  });

  it("re-marking the same unknown txid keeps its original start time", () => {
    const old = Date.now() - 2 * 3_600_000;
    localStorage.setItem(TRADE_CYCLE_STORAGE_KEY, JSON.stringify({ phase: "unknown", txid: TXID, since: old }));
    restoreTradeCycleLock();
    markUnknown(TXID); // what pollUnknown does after every inconclusive poll
    markUnknown(TXID);
    expect(tradeStartedAt()).toBe(old);
  });

  it("still stamps a fresh lock when a broadcast first becomes unknown", () => {
    expect(beginSigning("trader.leef")).toBe(true);
    markBroadcast(TXID);
    const t0 = Date.now();
    markUnknown(TXID);
    expect(tradeStartedAt()).toBeGreaterThanOrEqual(t0 - 5);
    expect(tradePhase()).toBe("unknown");
  });
});
