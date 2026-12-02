import { describe, expect, it } from "vitest";
import {
  AI_QID,
  parseAiProposal,
  type AiCandidateSummary,
  type AiProposal,
  type AiProposalContext,
} from "./ai-executor";
import {
  JEV_NO_TTL_MS,
  JEV_WAIT_BUDGET_MS,
  JEV_YES_TTL_MS,
  JevVerdictCache,
  awaitWithin,
  coarseCandidateKey,
  resolveJevControl,
  withinJudgedEnvelope,
} from "./jev-cache";
import type { JevAnswers } from "./jev-client";

const KEY = "auto:buy:WAX@eosio.token:LEEF@leefmaincorp:direct:217";
const SNAP_MS = 100_000;
const SNAP_ISO = new Date(SNAP_MS).toISOString();

const candidate = (over: Partial<AiCandidateSummary> = {}): AiCandidateSummary => ({
  kind: "buy",
  key: KEY,
  tokenIn: "WAX",
  tokenInContract: "eosio.token",
  tokenOut: "LEEF",
  tokenOutContract: "leefmaincorp",
  amountIn: 10,
  amountUsd: 0.047,
  expectedOut: 1_000_000,
  expectedNetEdgePct: 1.2,
  priceImpactPct: 0.2,
  liquidityUsd: 900,
  poolIds: [217],
  hops: 1,
  ...over,
});

const ctx = (over: Partial<AiProposalContext> = {}, c: AiCandidateSummary = candidate()): AiProposalContext => ({
  snapshotFetchedAt: SNAP_ISO,
  requestedAt: SNAP_MS,
  receivedAt: SNAP_MS + 1_000,
  model: "jev-latest",
  candidateKind: "buy",
  candidateKey: KEY,
  candidate: c,
  allowedActions: ["hold", "buy"],
  confidenceFloor: 0.75,
  ...over,
});

const answers = (noul: number, extra: JevAnswers = {}): JevAnswers => ({
  [AI_QID.tradeDecision]: { type: "noul", noul },
  ...extra,
});

const proposal = (noul = 0.9, extra: JevAnswers = {}, c: AiCandidateSummary = candidate(), o: Partial<AiProposalContext> = {}): AiProposal =>
  parseAiProposal(answers(noul, extra), ctx(o, c))!;

const NOW = SNAP_MS + 2_000;

const base = (live: Parameters<typeof resolveJevControl>[0]["live"], over: Partial<Parameters<typeof resolveJevControl>[0]> = {}) =>
  resolveJevControl({
    live,
    candidateKind: "buy",
    candidateKey: KEY,
    candidate: candidate(),
    snapshotAtIso: SNAP_ISO,
    now: NOW,
    floor: 0.75,
    tokenRisk: [],
    cache: new JevVerdictCache(),
    ...over,
  });

describe("coarseCandidateKey", () => {
  it("ignores amounts and quotes but keeps kind, tokens, arb intent and pools", () => {
    const a = coarseCandidateKey(candidate())!;
    expect(coarseCandidateKey(candidate({ amountIn: 3, expectedOut: 5, key: "other" }))).toBe(a);
    expect(coarseCandidateKey(candidate({ tokenOutContract: "clone.token" }))).not.toBe(a);
    expect(coarseCandidateKey(candidate({ poolIds: [218] }))).not.toBe(a);
    expect(coarseCandidateKey(candidate({ kind: "swap" }))).not.toBe(a);
    expect(coarseCandidateKey(candidate({ arbKind: "spread" }))).not.toBe(a);
  });

  it("refuses to key a candidate without identity", () => {
    expect(coarseCandidateKey(undefined)).toBeNull();
    expect(coarseCandidateKey(candidate({ poolIds: [] }))).toBeNull();
    expect(coarseCandidateKey(candidate({ tokenInContract: undefined }))).toBeNull();
  });
});

describe("withinJudgedEnvelope", () => {
  const judged = candidate();
  it("covers the same or a smaller, no-worse candidate", () => {
    expect(withinJudgedEnvelope(judged, candidate())).toBe(true);
    expect(withinJudgedEnvelope(judged, candidate({ amountIn: 4 }))).toBe(true);
  });
  it("rejects a bigger or materially worse candidate", () => {
    expect(withinJudgedEnvelope(judged, candidate({ amountIn: 10.1 }))).toBe(false);
    expect(withinJudgedEnvelope(judged, candidate({ priceImpactPct: 0.5 }))).toBe(false);
    expect(withinJudgedEnvelope(judged, candidate({ expectedNetEdgePct: 0.5 }))).toBe(false);
    expect(withinJudgedEnvelope(judged, candidate({ liquidityUsd: 500 }))).toBe(false);
  });
  it("never accepts a negative-edge volume candidate that got worse", () => {
    const volume = candidate({ expectedNetEdgePct: -1 });
    expect(withinJudgedEnvelope(volume, candidate({ expectedNetEdgePct: -1 }))).toBe(true);
    expect(withinJudgedEnvelope(volume, candidate({ expectedNetEdgePct: -1.2 }))).toBe(false);
  });
  it("fails closed on missing sizes", () => {
    expect(withinJudgedEnvelope(candidate({ amountIn: undefined }), candidate())).toBe(false);
  });
});

describe("JevVerdictCache", () => {
  it("reuses a YES inside its TTL and envelope, then expires it", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(), 1_000);
    expect(cache.lookup(candidate({ amountIn: 5 }), 1_000 + JEV_YES_TTL_MS)?.action).toBe("buy");
    expect(cache.lookup(candidate(), 1_000 + JEV_YES_TTL_MS + 1)).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("does not reuse a YES for a bigger candidate", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(), 1_000);
    expect(cache.lookup(candidate({ amountIn: 20 }), 2_000)).toBeNull();
  });

  it("does not reuse a YES parsed under a looser floor than the current one", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(0.78, {}, candidate(), { confidenceFloor: 0.7 }), 1_000);
    expect(cache.lookup(candidate(), 2_000, 0.7)?.action).toBe("buy");
    expect(cache.lookup(candidate(), 2_000, 0.85)).toBeNull();
  });

  it("keeps a NO for its shorter TTL regardless of amount", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(0.1), 1_000);
    expect(cache.lookup(candidate({ amountIn: 99 }), 1_000 + JEV_NO_TTL_MS)?.action).toBe("hold");
    expect(cache.lookup(candidate(), 1_000 + JEV_NO_TTL_MS + 1)).toBeNull();
  });

  it("ignores empty or identity-less proposals and bounds its size", () => {
    const cache = new JevVerdictCache();
    cache.put(null);
    cache.put({ ...proposal(), candidate: undefined });
    expect(cache.size).toBe(0);
    for (let i = 0; i < 100; i++) {
      cache.put(proposal(0.9, {}, candidate({ poolIds: [i] })), 1_000);
    }
    expect(cache.size).toBeLessThanOrEqual(64);
  });
});

describe("resolveJevControl — policy", () => {
  it("accepts a usable live YES", () => {
    const out = base({ proposal: proposal(), error: null });
    expect(out.kind).toBe("accept");
    if (out.kind === "accept") {
      expect(out.source).toBe("live");
      expect(out.why).toContain("Jev accepted");
    }
  });

  it("rejects on an explicit live NO and on a sub-floor answer", () => {
    expect(base({ proposal: proposal(0.05), error: null }).kind).toBe("reject");
    const sub = base({ proposal: proposal(0.74), error: null });
    expect(sub.kind).toBe("reject");
  });

  it("rejects on a toxicity veto and on a regime veto", () => {
    const tox = base({
      proposal: proposal(0.95, { [AI_QID.toxicity]: { type: "noul", noul: 0.9 } }),
      error: null,
    });
    expect(tox.kind).toBe("reject");
    const regime = base({
      proposal: proposal(0.95, { [AI_QID.regimeFit]: { type: "noul", noul: 0.05 } }),
      error: null,
    });
    expect(regime.kind).toBe("reject");
  });

  it("FAILS OPEN on timeout, error, miss, malformed or stale answers", () => {
    const timeout = base("timeout");
    expect(timeout.kind).toBe("engine");
    expect(timeout.kind === "engine" && timeout.reason).toContain(`${JEV_WAIT_BUDGET_MS / 1000}s`);
    expect(base({ proposal: null, error: "RATE_LIMITED: slow down" }).kind).toBe("engine");
    expect(base({ proposal: null, error: null }).kind).toBe("engine");
    // stale: answer arrived long before the snapshot it is being checked against
    expect(base({ proposal: proposal(), error: null }, { snapshotAtIso: new Date(SNAP_MS + 600_000).toISOString(), now: SNAP_MS + 600_000 }).kind).toBe("engine");
    // answer for a different candidate
    expect(base({ proposal: proposal(), error: null }, { candidateKey: "something-else" }).kind).toBe("engine");
    // no snapshot time known → cannot prove freshness → engine (not a block)
    expect(base({ proposal: proposal(), error: null }, { snapshotAtIso: null }).kind).toBe("engine");
  });

  it("uses a cached YES when the live request missed the wait budget", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(), NOW - 5_000);
    const out = base("timeout", { cache });
    expect(out.kind).toBe("accept");
    if (out.kind === "accept") {
      expect(out.source).toBe("cache");
      expect(out.why).toContain("recent answer reused");
    }
  });

  it("uses a cached NO when Jev is down — a NO is never forgotten early", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(0.05), NOW - 5_000);
    const out = base({ proposal: null, error: "PROVIDER_UNAVAILABLE: down" }, { cache });
    expect(out.kind).toBe("reject");
    if (out.kind === "reject") expect(out.source).toBe("cache");
  });

  it("prefers a usable live answer over the cache", () => {
    const cache = new JevVerdictCache();
    cache.put(proposal(0.05), NOW - 5_000);
    const out = base({ proposal: proposal(0.95), error: null }, { cache });
    expect(out.kind).toBe("accept");
    if (out.kind === "accept") expect(out.source).toBe("live");
  });

  it("blocks on a cached high-risk token screen even when Jev says YES or is down", () => {
    const risky = [{ id: "FAKE@fake.token", copycat: 0.92, scam: 0.3 }];
    const yes = base({ proposal: proposal(0.99), error: null }, { tokenRisk: risky });
    expect(yes.kind).toBe("reject");
    if (yes.kind === "reject") {
      expect(yes.source).toBe("screen");
      expect(yes.reason).toContain("FAKE@fake.token");
    }
    expect(base("timeout", { tokenRisk: risky }).kind).toBe("reject");
  });

  it("does not block on a low-risk or absent screen", () => {
    expect(base({ proposal: proposal(), error: null }, { tokenRisk: [{ id: "OK@ok.token", copycat: 0.1, scam: 0.2 }] }).kind).toBe("accept");
    expect(base("timeout", { tokenRisk: [] }).kind).toBe("engine");
  });

  it("carries a size cap on accept but never a bigger-than-engine amount", () => {
    const out = base({
      proposal: proposal(0.9, { [AI_QID.sizeBucket]: { type: "choice", choice: "quarter" } }),
      error: null,
    });
    expect(out.kind).toBe("accept");
    if (out.kind === "accept") expect(out.proposal.params.sizePct).toBe("25");
  });
});

describe("awaitWithin", () => {
  it("resolves with the value when it arrives inside the budget", async () => {
    await expect(awaitWithin(Promise.resolve(7), 50)).resolves.toBe(7);
  });

  it("resolves 'timeout' when the budget elapses first, without cancelling the work", async () => {
    let finished = false;
    const slow = new Promise<number>((resolve) =>
      setTimeout(() => {
        finished = true;
        resolve(1);
      }, 60),
    );
    await expect(awaitWithin(slow, 5)).resolves.toBe("timeout");
    expect(finished).toBe(false);
    await slow;
    expect(finished).toBe(true);
  });

  it("treats a rejected promise as a miss", async () => {
    await expect(awaitWithin(Promise.reject(new Error("boom")), 50)).resolves.toBe("timeout");
  });

  it("an already-resolved promise wins even with a zero budget", async () => {
    await expect(awaitWithin(Promise.resolve("ok"), 0)).resolves.toBe("ok");
  });
});
