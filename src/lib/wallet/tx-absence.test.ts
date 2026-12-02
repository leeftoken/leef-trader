import { afterEach, describe, expect, it, vi } from "vitest";
import { absenceVerdict,
  hyperionTxVerdict,
  parseHyperionAbsence,
  parseHyperionTransfers,
  type AbsenceObservation,
} from "./reconcile";
import {
  TRADE_CYCLE_STORAGE_KEY,
  beginSigning,
  forceClearLock,
  liveCapitalBlocked,
  markBroadcast,
  markNeverExecuted,
  markUnknown,
  noteTxExpiry,
  pendingTxid,
  releaseEligibleAtMs,
  restoreTradeCycleLock,
  tradeExpiresAt,
  tradePhase,
  tradeStartedAt,
} from "./trade-cycle";
import {
  ABSENCE_INDEXER_BUFFER_MS,
  FALLBACK_TX_EXPIRY_MS,
  SESSION_KEY_EXPIRE_SECONDS,
  absenceEligibleAtMs,
  effectiveTxExpiryMs,
  parseChainTimeMs,
} from "./tx-expiry";
import { transactionHeaderFromInfo } from "./antelope";
import { autoClearExpiredAbsent, expiryWindowClosed, forceClearLockWithJournal } from "./expiry-recovery";

const journalSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/leef/journal", () => ({ journal: journalSpy }));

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

// The stuck tx was broadcast ~03:40 CET (02:40 UTC) on 2026-12-02 with no recorded expiry.
const SINCE = Date.parse("2026-12-02T02:30:00Z");
const NOW_OK = Date.parse("2026-12-02T02:40:00Z");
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

describe("real short expiry (no more 75 minute lockout)", () => {
  it("session-key signer really uses a 90s expiration", () => {
    expect(SESSION_KEY_EXPIRE_SECONDS).toBe(90);
    const header = transactionHeaderFromInfo({
      chain_id: "f".repeat(64),
      head_block_time: "2026-12-02T02:30:00.500",
      last_irreversible_block_num: 100,
      last_irreversible_block_id: "00".repeat(8) + "aa".repeat(24),
    });
    expect(header.expiration).toBe(Math.floor(Date.parse("2026-12-02T02:30:00.500Z") / 1000) + SESSION_KEY_EXPIRE_SECONDS);
  });

  it("uses the recorded expiry + 60s buffer, else a 120s + 60s = 3 minute window", () => {
    const expiresAt = SINCE + 90_000;
    expect(absenceEligibleAtMs(SINCE, expiresAt)).toBe(expiresAt + ABSENCE_INDEXER_BUFFER_MS);
    expect(absenceEligibleAtMs(SINCE)).toBe(SINCE + 180_000);
    expect(FALLBACK_TX_EXPIRY_MS + ABSENCE_INDEXER_BUFFER_MS).toBe(180_000);
  });

  it("ignores a corrupt/implausible stored expiry and falls back", () => {
    expect(effectiveTxExpiryMs(SINCE, SINCE + 24 * 3_600_000)).toBe(SINCE + FALLBACK_TX_EXPIRY_MS);
    expect(effectiveTxExpiryMs(SINCE, Number.NaN)).toBe(SINCE + FALLBACK_TX_EXPIRY_MS);
    expect(effectiveTxExpiryMs(SINCE, -5)).toBe(SINCE + FALLBACK_TX_EXPIRY_MS);
  });

  it("parses zone-less chain times as UTC", () => {
    expect(parseChainTimeMs("2026-12-02T02:31:30")).toBe(Date.parse("2026-12-02T02:31:30Z"));
    expect(parseChainTimeMs(undefined)).toBeUndefined();
    expect(parseChainTimeMs("junk")).toBeUndefined();
  });
});

describe("absenceVerdict", () => {
  const both = [abs("api.waxsweden.org", SWEDEN_NOT_FOUND), abs("wax.eosusa.io", EOSUSA_NOT_FOUND)];
  const eligible = absenceEligibleAtMs(SINCE); // 02:33:00Z

  it("proves absence once two independent indexers are past expiry + buffer", () => {
    const v = absenceVerdict(TXID, eligible, NOW_OK, both);
    expect(v.status).toBe("absent");
    if (v.status === "absent") {
      expect(v.hosts).toEqual(["api.waxsweden.org", "wax.eosusa.io"]);
      expect(v.indexedThroughMs).toBe(Date.parse("2026-12-02T02:34:37.000Z"));
    }
  });

  it("stays locked while the tx could still land (in-flight safety)", () => {
    const v = absenceVerdict(TXID, eligible, eligible - 1, both);
    expect(v.status).toBe("too_early");
    if (v.status === "too_early") expect(v.eligibleAtMs).toBe(eligible);
  });

  it("requires two DISTINCT witnesses (same host twice counts once)", () => {
    const dup = [abs("api.waxsweden.org", SWEDEN_NOT_FOUND), abs("API.waxsweden.org", SWEDEN_NOT_FOUND)];
    expect(absenceVerdict(TXID, eligible, NOW_OK, dup).status).toBe("unverified");
    expect(absenceVerdict(TXID, eligible, NOW_OK, [both[0]!]).status).toBe("unverified");
    expect(absenceVerdict(TXID, eligible, NOW_OK, [both[0]!, { host: "x", result: null }]).status).toBe("unverified");
  });

  it("ignores a stale indexer that has not indexed past expiry + buffer", () => {
    const stale = abs("stale.example", { ...EOSUSA_NOT_FOUND, last_indexed_block_time: "2026-12-02T02:31:00.000" });
    expect(absenceVerdict(TXID, eligible, NOW_OK, [both[0]!, stale]).status).toBe("unverified");
  });

  it("any host that knows the tx wins over absent witnesses", () => {
    const present: AbsenceObservation = { host: "wax.cryptolions.io", result: "present" };
    expect(absenceVerdict(TXID, eligible, NOW_OK, [...both, present]).status).toBe("present");
  });

  it("refuses when the device clock disagrees with chain time", () => {
    expect(absenceVerdict(TXID, eligible, NOW_OK + 3 * 3_600_000, both).status).toBe("unverified");
  });

  it("refuses an invalid expiry", () => {
    expect(absenceVerdict(TXID, 0, NOW_OK, both).status).toBe("unverified");
    expect(absenceVerdict(TXID, Number.NaN, NOW_OK, both).status).toBe("unverified");
  });
});

function setLock(lock: Record<string, unknown>) {
  localStorage.setItem(TRADE_CYCLE_STORAGE_KEY, JSON.stringify(lock));
  restoreTradeCycleLock();
}

afterEach(() => {
  localStorage.removeItem(TRADE_CYCLE_STORAGE_KEY);
  restoreTradeCycleLock();
  journalSpy.mockClear();
});

describe("expiresAt on the lock", () => {
  it("is recorded at signing and survives broadcast, unknown and reload", () => {
    expect(beginSigning("trader.leef")).toBe(true);
    const expiresAt = Date.now() + 90_000;
    noteTxExpiry(expiresAt);
    markBroadcast(TXID);
    expect(tradeExpiresAt()).toBe(expiresAt);
    markUnknown(TXID);
    expect(tradeExpiresAt()).toBe(expiresAt);
    expect(restoreTradeCycleLock()).toBe("unknown");
    expect(tradeExpiresAt()).toBe(expiresAt);
    expect(releaseEligibleAtMs()).toBe(expiresAt + ABSENCE_INDEXER_BUFFER_MS);
  });

  it("legacy locks without expiresAt use since + 3 minutes", () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    expect(tradeExpiresAt()).toBeUndefined();
    expect(releaseEligibleAtMs()).toBe(SINCE + 180_000);
    expect(expiryWindowClosed(NOW_OK)).toBe(true);
    expect(expiryWindowClosed(SINCE + 60_000)).toBe(false);
  });

  it("noteTxExpiry is ignored without a lock", () => {
    noteTxExpiry(Date.now() + 1000);
    expect(tradeExpiresAt()).toBeUndefined();
  });

  it("re-marking the same txid never restarts the lock age", () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    markUnknown(TXID);
    markUnknown(TXID);
    expect(tradeStartedAt()).toBe(SINCE);
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    markBroadcast(TXID); // no-op for unknown, must not reset either
    expect(tradeStartedAt()).toBe(SINCE);
  });
});

describe("markNeverExecuted (auto-clear)", () => {
  const witnesses = ["api.waxsweden.org", "wax.eosusa.io"];

  it("releases the stuck tx once expiry + buffer has passed with two witnesses", () => {
    setLock({ phase: "unknown", txid: TXID, account: "trader.leef", since: SINCE });
    expect(markNeverExecuted(TXID, { witnesses, nowMs: NOW_OK })).toBe(true);
    expect(tradePhase()).toBe("idle");
    expect(liveCapitalBlocked()).toBe(false);
    expect(localStorage.getItem(TRADE_CYCLE_STORAGE_KEY)).toBeNull();
  });

  it("never releases while the tx could still land", () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE, expiresAt: SINCE + 90_000 });
    const eligible = SINCE + 90_000 + ABSENCE_INDEXER_BUFFER_MS;
    expect(markNeverExecuted(TXID, { witnesses, nowMs: eligible - 1 })).toBe(false);
    expect(liveCapitalBlocked()).toBe(true);
    expect(markNeverExecuted(TXID, { witnesses, nowMs: eligible })).toBe(true);
  });

  it("needs two distinct witnesses and the exact txid", () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    expect(markNeverExecuted(TXID, { witnesses: ["a"], nowMs: NOW_OK })).toBe(false);
    expect(markNeverExecuted(TXID, { witnesses: ["a", "A"], nowMs: NOW_OK })).toBe(false);
    expect(markNeverExecuted("b".repeat(64), { witnesses, nowMs: NOW_OK })).toBe(false);
    expect(pendingTxid()).toBe(TXID);
  });

  it("cannot release an active signing lock", () => {
    expect(beginSigning("trader.leef")).toBe(true);
    expect(markNeverExecuted(TXID, { witnesses, nowMs: NOW_OK })).toBe(false);
    expect(tradePhase()).toBe("signing");
  });
});

describe("autoClearExpiredAbsent (recovery polling + Inspect)", () => {
  const absentVerdict = { status: "absent" as const, txid: TXID, hosts: ["api.waxsweden.org", "wax.eosusa.io"], indexedThroughMs: NOW_OK, eligibleAtMs: NOW_OK - 1 };

  it("clears the lock and journals a dropped/expired entry", async () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    const r = await autoClearExpiredAbsent(TXID, { verify: async () => absentVerdict, now: () => NOW_OK });
    expect(r.cleared).toBe(true);
    expect(liveCapitalBlocked()).toBe(false);
    expect(journalSpy).toHaveBeenCalledTimes(1);
    expect(journalSpy.mock.calls[0]![0]).toMatchObject({ kind: "decision", mode: "live", txid: TXID });
    expect(String(journalSpy.mock.calls[0]![0].reason)).toContain("cleared automatically");
  });

  it("keeps the lock when the indexers cannot prove absence or the tx is present", async () => {
    for (const status of ["unverified", "present", "too_early"] as const) {
      setLock({ phase: "unknown", txid: TXID, since: SINCE });
      const verdict = status === "unverified"
        ? { status, txid: TXID, reason: "r" }
        : status === "present" ? { status, txid: TXID } : { status, txid: TXID, eligibleAtMs: NOW_OK + 1 };
      const r = await autoClearExpiredAbsent(TXID, { verify: async () => verdict, now: () => NOW_OK });
      expect(r.cleared).toBe(false);
      expect(liveCapitalBlocked()).toBe(true);
    }
    expect(journalSpy).not.toHaveBeenCalled();
  });

  it("does not clear when the lock was settled elsewhere during the lookup", async () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    const r = await autoClearExpiredAbsent(TXID, {
      verify: async () => {
        localStorage.removeItem(TRADE_CYCLE_STORAGE_KEY);
        restoreTradeCycleLock();
        return absentVerdict;
      },
      now: () => NOW_OK,
    });
    expect(r.cleared).toBe(false);
    expect(journalSpy).not.toHaveBeenCalled();
  });

  it("refuses to clear a still-in-flight tx even if a verifier wrongly says absent", async () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE, expiresAt: SINCE + 90_000 });
    const r = await autoClearExpiredAbsent(TXID, { verify: async () => absentVerdict, now: () => SINCE + 30_000 });
    expect(r.cleared).toBe(false);
    expect(liveCapitalBlocked()).toBe(true);
  });
});

describe("force clear lock (manual escape hatch)", () => {
  it("requires explicit confirmation", () => {
    setLock({ phase: "unknown", txid: TXID, since: SINCE });
    expect(forceClearLock({ confirmed: false })).toBeNull();
    expect(liveCapitalBlocked()).toBe(true);
  });

  it("clears a young unknown lock regardless of indexers and returns what it cleared", () => {
    setLock({ phase: "unknown", txid: TXID, account: "trader.leef", since: Date.now() });
    const cleared = forceClearLock({ confirmed: true });
    expect(cleared).toMatchObject({ phase: "unknown", txid: TXID, account: "trader.leef" });
    expect(liveCapitalBlocked()).toBe(false);
  });

  it("also clears interrupted-signing and corrupt-storage blocked locks", () => {
    setLock({ phase: "blocked", since: Date.now(), blockedCause: "interrupted-signing" });
    expect(forceClearLock({ confirmed: true })?.phase).toBe("blocked");
    localStorage.setItem(TRADE_CYCLE_STORAGE_KEY, "{not json");
    expect(restoreTradeCycleLock()).toBe("blocked");
    expect(forceClearLock({ confirmed: true })?.phase).toBe("blocked");
    expect(liveCapitalBlocked()).toBe(false);
  });

  it("never touches an active signing prompt or an idle lock", () => {
    expect(forceClearLock({ confirmed: true })).toBeNull();
    expect(beginSigning("trader.leef")).toBe(true);
    expect(forceClearLock({ confirmed: true })).toBeNull();
    expect(tradePhase()).toBe("signing");
  });

  it("journals a clearly labelled manual override", () => {
    setLock({ phase: "unknown", txid: TXID, since: Date.now() });
    expect(forceClearLockWithJournal()).not.toBeNull();
    expect(journalSpy).toHaveBeenCalledTimes(1);
    const entry = journalSpy.mock.calls[0]![0];
    expect(entry).toMatchObject({ kind: "decision", mode: "live", txid: TXID });
    expect(String(entry.reason)).toContain("MANUAL OVERRIDE");
    expect(forceClearLockWithJournal()).toBeNull();
    expect(journalSpy).toHaveBeenCalledTimes(1);
  });
});
