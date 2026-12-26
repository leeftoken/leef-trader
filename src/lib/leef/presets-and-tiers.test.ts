import { describe, expect, it } from "vitest";
import {
  alcorTickSpacing,
  buildDipDcaPreset,
  buildFarmBoostPreview,
  buildFeeAwareGridPreset,
  minFeeAwareGridStepPct,
} from "./presets";
import { buildCompoundSatAction, SAT_STAKE_CONTRACT } from "@/lib/sat/contract";
import { resolveSatTier, SAT_PRO_THRESHOLD, SAT_STAKER_THRESHOLD } from "@/lib/sat/tiers";
import { assertActionPolicy, ALCOR_SWAP_CONTRACT } from "@/lib/wallet/policy";
import { packAlcorStake } from "@/lib/wallet/antelope";

describe("Farm-Boost LP, Fee-Aware Grid, and Dip DCA presets", () => {
  it("computes accurate Farm-Boost LP dry-run preview with aligned ticks and worst-case fees", () => {
    expect(alcorTickSpacing(500)).toBe(10);
    expect(alcorTickSpacing(3000)).toBe(60);
    expect(alcorTickSpacing(10_000)).toBe(200);

    const preview = buildFarmBoostPreview({
      poolId: 11912,
      pair: "WAXWBTC/LEEF",
      currentTick: 1050,
      feePpm: 10_000,
      amountUsd: 100,
      rangePct: 40,
      farmAprPct: 80,
      feeAprPct: 5,
      slippagePct: 0.6,
    });
    expect(preview.amountAUsd).toBe(50);
    expect(preview.amountBUsd).toBe(50);
    expect(Math.abs(preview.tickLower % 200)).toBe(0);
    expect(Math.abs(preview.tickUpper % 200)).toBe(0);
    expect(preview.tickUpper).toBeGreaterThan(preview.tickLower);
    expect(preview.netAprPct).toBe(85);
    expect(preview.expectedDailyUsd).toBeCloseTo(85 / 365, 4);
    expect(preview.worstCaseEntryFeeUsd).toBeGreaterThan(0);
    expect(preview.breakevenDays).toBeGreaterThan(0);
  });

  it("enforces >=2.5% minimum grid step and scales for 1% fee pools", () => {
    expect(minFeeAwareGridStepPct(0.05)).toBe(2.5);
    expect(minFeeAwareGridStepPct(0.3)).toBe(2.5);
    expect(minFeeAwareGridStepPct(1.0)).toBeGreaterThanOrEqual(3.9);

    const grid = buildFeeAwareGridPreset(0.3);
    expect(grid.strategy).toBe("grid");
    expect(grid.risk.gridStepPct).toBeGreaterThanOrEqual(2.5);
    expect(grid.risk.maxEchoLossPct).toBe(0);

    const dca = buildDipDcaPreset();
    expect(dca.strategy).toBe("dca");
    expect(dca.risk.maxEchoLossPct).toBe(0);
  });
});

describe("SAT Free / Staker / Pro tiers & 1-click Compound SAT", () => {
  it("resolves Free, Staker, and Pro from smartastake1 stake and smartatrader subs", () => {
    const nowSec = 1_800_000_000;
    expect(resolveSatTier({ nowSec }).tier).toBe("Free");
    expect(resolveSatTier({ stakeRow: { owner: "alice.wam", amount: SAT_STAKER_THRESHOLD * 1e4 }, nowSec }).tier).toBe("Staker");
    expect(resolveSatTier({ stakeRow: { owner: "alice.wam", amount: SAT_PRO_THRESHOLD * 1e4 }, nowSec }).tier).toBe("Pro");
    expect(resolveSatTier({ sub: { user: "alice.wam", plan: 1, expires: nowSec + 3600 }, nowSec }).tier).toBe("Staker");
    expect(resolveSatTier({ sub: { user: "alice.wam", plan: 2, expires: nowSec + 3600 }, nowSec }).tier).toBe("Pro");
    expect(resolveSatTier({ sub: { user: "alice.wam", plan: 2, expires: nowSec - 10 }, nowSec }).tier).toBe("Free");
  });

  it("builds exact smartastake1::compound { account } action", () => {
    const act = buildCompoundSatAction({ actor: "alice.wam", permission: "active" });
    expect(act.account).toBe(SAT_STAKE_CONTRACT);
    expect(act.name).toBe("compound");
    expect(act.data).toEqual({ account: "alice.wam" });
  });
});

describe("wallet policy & binary packing for swap.alcor::stake", () => {
  it("allows well-formed swap.alcor::stake and rejects malformed payloads", () => {
    const bytes = packAlcorStake({ incentiveId: 4173, posId: 157621 });
    expect(bytes.length).toBe(16);

    expect(() =>
      assertActionPolicy(
        [{ contract: ALCOR_SWAP_CONTRACT, name: "stake", plain: { incentiveId: 4173, posId: 157621 } }],
        "alice.wam",
      ),
    ).not.toThrow();

    expect(() =>
      assertActionPolicy(
        [{ contract: ALCOR_SWAP_CONTRACT, name: "stake", plain: { incentiveId: -1, posId: 157621 } }],
        "alice.wam",
      ),
    ).toThrow(/non-negative integer/i);

    expect(() =>
      assertActionPolicy(
        [{ contract: ALCOR_SWAP_CONTRACT, name: "stake", plain: { incentiveId: 4173, posId: 157621, extra: 1 } }],
        "alice.wam",
      ),
    ).toThrow("takes exactly incentiveId + posId");
  });
});
