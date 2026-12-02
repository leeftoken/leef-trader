import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchTokenRisk = vi.fn();
vi.mock("./token-risk", () => ({ fetchTokenRisk: (...a: unknown[]) => fetchTokenRisk(...a) }));

import {
  TOXICITY_RETRY_MS,
  TOXICITY_TTL_MS,
  cachedTokenRisk,
  candidateScreenTokens,
  prefetchTokenRisk,
  resetTokenRiskCache,
} from "./jev-toxicity";

const tok = (symbol: string, contract: string) => ({ symbol, contract });

beforeEach(() => {
  fetchTokenRisk.mockReset();
  resetTokenRiskCache();
});

describe("candidateScreenTokens", () => {
  it("returns only unknown tokens with valid symbol/contract shapes", () => {
    const out = candidateScreenTokens({
      kind: "swap",
      key: "k",
      tokenIn: "WAX",
      tokenInContract: "eosio.token",
      tokenOut: "ZZZZ",
      tokenOutContract: "zzzztoken111",
    });
    expect(out.map((t) => `${t.symbol}@${t.contract}`)).toEqual(["ZZZZ@zzzztoken111"]);
  });

  it("never screens the official SAT / LEEF / WAX tokens, and drops malformed ids", () => {
    expect(
      candidateScreenTokens({
        kind: "swap",
        key: "k",
        tokenIn: "SAT",
        tokenInContract: "sattoken1111",
        tokenOut: "LEEF",
        tokenOutContract: "leefmaincorp",
      }),
    ).toEqual([]);
    expect(
      candidateScreenTokens({
        kind: "swap",
        key: "k",
        tokenIn: "BAD9",
        tokenInContract: "BAD CONTRACT!",
        tokenOut: "WAX",
        tokenOutContract: "eosio.token",
      }),
    ).toEqual([]);
    expect(candidateScreenTokens(undefined)).toEqual([]);
  });
});

describe("prefetchTokenRisk / cachedTokenRisk", () => {
  it("stores a successful screen and serves it until the TTL", async () => {
    fetchTokenRisk.mockResolvedValue({ "ZZZZ@zzzztoken111": { copycat: 0.8, scam: 0.2 } });
    const t = tok("ZZZZ", "zzzztoken111");
    await prefetchTokenRisk([t], 1_000);
    expect(cachedTokenRisk([t], Date.now())).toEqual([{ id: "ZZZZ@zzzztoken111", copycat: 0.8, scam: 0.2 }]);
    expect(cachedTokenRisk([t], Date.now() + TOXICITY_TTL_MS + 1_000)).toEqual([]);
  });

  it("is fail-open: an unavailable screen leaves nothing cached and does not throw", async () => {
    fetchTokenRisk.mockResolvedValue(null);
    const t = tok("YYYY", "yyyytoken111");
    await expect(prefetchTokenRisk([t])).resolves.toBeUndefined();
    expect(cachedTokenRisk([t])).toEqual([]);
    fetchTokenRisk.mockRejectedValue(new Error("network"));
    await expect(prefetchTokenRisk([tok("XXXX", "xxxxtoken111")])).resolves.toBeUndefined();
    expect(cachedTokenRisk([tok("XXXX", "xxxxtoken111")])).toEqual([]);
  });

  it("backs off after a failure instead of hammering the screen", async () => {
    fetchTokenRisk.mockResolvedValue(null);
    const t = tok("WWWW", "wwwwtoken111");
    const t0 = Date.now();
    await prefetchTokenRisk([t], t0);
    await prefetchTokenRisk([t], t0 + 1_000);
    expect(fetchTokenRisk).toHaveBeenCalledTimes(1);
    await prefetchTokenRisk([t], t0 + TOXICITY_RETRY_MS + 1);
    expect(fetchTokenRisk).toHaveBeenCalledTimes(2);
  });

  it("does not call out for known or already-cached tokens and de-duplicates in-flight requests", async () => {
    fetchTokenRisk.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ "VVVV@vvvvtoken111": { copycat: 0.1, scam: 0.1 } }), 10)),
    );
    await prefetchTokenRisk([tok("WAX", "eosio.token")]);
    expect(fetchTokenRisk).not.toHaveBeenCalled();
    const t = tok("VVVV", "vvvvtoken111");
    await Promise.all([prefetchTokenRisk([t]), prefetchTokenRisk([t])]);
    expect(fetchTokenRisk).toHaveBeenCalledTimes(1);
    await prefetchTokenRisk([t]);
    expect(fetchTokenRisk).toHaveBeenCalledTimes(1);
  });

  it("ignores a non-finite score", async () => {
    fetchTokenRisk.mockResolvedValue({ "UUUU@uuuutoken111": { copycat: Number.NaN, scam: 0.1 } });
    const t = tok("UUUU", "uuuutoken111");
    await prefetchTokenRisk([t]);
    expect(cachedTokenRisk([t])).toEqual([]);
  });
});
