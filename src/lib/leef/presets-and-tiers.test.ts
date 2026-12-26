import { describe, expect, it } from "vitest";
import {
  alcorTickSpacing,
  buildDipDcaPreset,
  buildFarmBoostPreview,
  buildFarmBoostPreviewFromSnapshot,
  buildFeeAwareGridPreset,
  livePoolFeePct,
  tickFromSqrtPriceX64,
  minFeeAwareGridStepPct,
} from "./presets";
import {
  buildCompoundSatActions,
  claimableSatUnits,
  formatSatAsset,
  SAT_STAKE_CONTRACT,
  SAT_TOKEN_CONTRACT,
} from "@/lib/sat/contract";
import { resolveSatTier, SAT_PRO_THRESHOLD, SAT_STAKER_THRESHOLD } from "@/lib/sat/tiers";
import { assertActionPolicy, ALCOR_SWAP_CONTRACT } from "@/lib/wallet/policy";
import { packAlcorStake, packAlcorStakeLastPos } from "@/lib/wallet/antelope";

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

  it("builds the 2-action claim + transfer(memo: stake) bundle for regular stakers", () => {
    const acts = buildCompoundSatActions({
      actor: "alice.wam",
      permission: "active",
      claimableUnits: 123_456n,
    });
    expect(acts).toHaveLength(2);
    expect(acts[0]).toEqual({
      account: SAT_STAKE_CONTRACT,
      name: "claim",
      authorization: [{ actor: "alice.wam", permission: "active" }],
      data: { owner: "alice.wam" },
    });
    expect(acts[1]).toEqual({
      account: SAT_TOKEN_CONTRACT,
      name: "transfer",
      authorization: [{ actor: "alice.wam", permission: "active" }],
      data: {
        from: "alice.wam",
        to: SAT_STAKE_CONTRACT,
        quantity: "12.3456 SAT",
        memo: "stake",
      },
    });
    expect(acts.some((a) => a.name === "compound")).toBe(false);
  });

  it("builds no compound actions when claimable SAT is zero", () => {
    expect(buildCompoundSatActions({ actor: "alice.wam", claimableUnits: 0n })).toEqual([]);
    expect(formatSatAsset(1n)).toBe("0.0001 SAT");
  });

  it("counts unsettled staking rewards as claimable SAT", () => {
    // pending_rewards is 0 until claim settles; 10,000.0000 SAT staked with a
    // reward-index delta of 1e18 accrues 10,000.0000 SAT.
    const units = claimableSatUnits(
      {
        owner: "alice.wam",
        amount: "100000000",
        paid_hi: 0,
        paid_lo: "0",
        pending_rewards: 0,
      },
      { rpt_hi: 0, rpt_lo: "1000000000000000000" },
    );
    expect(units).toBe(100_000_000n);
    expect(formatSatAsset(units)).toBe("10000.0000 SAT");
  });

  it("allows the paired SAT claim + restake and rejects smartastake1::compound", () => {
    const acts = buildCompoundSatActions({
      actor: "alice.wam",
      permission: "active",
      claimableUnits: 50_000n,
    });
    expect(() =>
      assertActionPolicy(
        acts.map((a) => ({ contract: a.account, name: a.name, plain: a.data })),
        "alice.wam",
      ),
    ).not.toThrow();

    expect(() =>
      assertActionPolicy(
        [{ contract: SAT_STAKE_CONTRACT, name: "compound", plain: { account: "alice.wam" } }],
        "alice.wam",
      ),
    ).toThrow(/not allowed/);

    expect(() =>
      assertActionPolicy(
        [{ contract: SAT_STAKE_CONTRACT, name: "claim", plain: { owner: "alice.wam" } }],
        "alice.wam",
      ),
    ).toThrow(/exactly smartastake1::claim followed by the SAT restake/);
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


describe("PR 98 Bugbot follow-ups", () => {
  it("derives the live CLMM tick from sqrtPriceX64", () => {
    // Pool 217 currSlot on 2026-12-26: sqrtPriceX64 27272759895009700214, tick 7820.
    expect(tickFromSqrtPriceX64("27272759895009700214")).toBe(7820);
    // Pool 12361: sqrtPriceX64 100770360454522205, tick -104202.
    expect(tickFromSqrtPriceX64("100770360454522205")).toBe(-104202);
    expect(tickFromSqrtPriceX64("0")).toBeNull();
    expect(tickFromSqrtPriceX64(undefined)).toBeNull();
  });

  it("builds the Farm-Boost preview from the selected pool, not hardcoded pool 217", () => {
    const snap = {
      pools: [
        {
          id: 1015,
          fee: 10000,
          feePct: 1,
          leef: { symbol: "LEEF", contract: "leefmaincorp", decimals: 4, quantity: 1 },
          pair: { symbol: "WAX", contract: "eosio.token", decimals: 8, quantity: 1 },
          leefIsA: false,
          tvlUsd: 1000,
          volume24Usd: 100,
          volumeWeekUsd: 0,
          volumeUsdMonth: 0,
          volumeUsd90: 0,
          volumeLeef24: 0,
          volumePair24: 0,
          change24: 0,
          changeWeek: 0,
          liquidity: "1",
          pairPerLeef: 1,
          leefPerPair: 1,
          waxPerLeef: 1,
          usdPerLeef: 1,
          sqrtPriceX64: "27208638456762288737",
          tickSpacing: 200,
        },
      ],
      aux: [],
    };
    const preview = buildFarmBoostPreviewFromSnapshot(snap, 1015, 100, 35);
    expect(preview).not.toBeNull();
    expect(preview!.poolId).toBe(1015);
    expect(preview!.pair).toBe("WAX/LEEF");
    expect(preview!.tickLower).not.toBe(preview!.tickUpper);
    expect(Math.abs(preview!.tickLower % 200)).toBe(0);
    expect(Math.abs(preview!.tickUpper % 200)).toBe(0);
    // fee APY = 100 * 1% * 365 / 1000 * 100 = 36.5, and farm APR is not invented
    expect(preview!.netAprPct).toBeCloseTo(36.5, 5);
    expect(buildFarmBoostPreviewFromSnapshot(snap, 217, 100, 35)).toBeNull();
    expect(buildFarmBoostPreviewFromSnapshot(snap, null, 100, 35)).toBeNull();
  });

  it("reads the selected pool fee tier for the fee-aware grid", () => {
    const pool = { fee: 10000, feePct: 1 };
    expect(livePoolFeePct(pool)).toBe(1);
    expect(livePoolFeePct({ fee: 3000, feePct: 0.3 })).toBe(0.3);
    expect(livePoolFeePct(null)).toBeNull();
    const grid = buildFeeAwareGridPreset(livePoolFeePct(pool)!, undefined);
    expect(grid.risk.gridStepPct).toBeGreaterThanOrEqual(3.9);
    const tight = buildFeeAwareGridPreset(0.3);
    expect(grid.risk.gridStepPct).toBeGreaterThan(tight.risk.gridStepPct);
  });

  it("keeps unknown subscription plans on Free unless the SAT stake qualifies", () => {
    const nowSec = 1_800_000_000;
    expect(resolveSatTier({ sub: { user: "alice.wam", plan: 99, expires: nowSec + 3600 }, nowSec }).tier).toBe("Free");
    expect(resolveSatTier({ sub: { user: "alice.wam", plan: Number.NaN, expires: nowSec + 3600 }, nowSec }).tier).toBe("Free");
    expect(
      resolveSatTier({
        sub: { user: "alice.wam", plan: 99, expires: nowSec + 3600 },
        stakeRow: { owner: "alice.wam", amount: SAT_STAKER_THRESHOLD * 1e4 },
        nowSec,
      }).tier,
    ).toBe("Staker");
    expect(
      resolveSatTier({
        sub: { user: "alice.wam", plan: 99, expires: nowSec + 3600 },
        stakeRow: { owner: "alice.wam", amount: SAT_PRO_THRESHOLD * 1e4 },
        nowSec,
      }).tier,
    ).toBe("Pro");
  });

  it("packs and allows stakelastpos with only incentiveId", () => {
    const bytes = packAlcorStakeLastPos({ incentiveId: 4173 });
    expect(bytes.length).toBe(8);
    expect(() =>
      assertActionPolicy(
        [{ contract: ALCOR_SWAP_CONTRACT, name: "stakelastpos", plain: { incentiveId: 4173 } }],
        "alice.wam",
      ),
    ).not.toThrow();
    expect(() =>
      assertActionPolicy(
        [{ contract: ALCOR_SWAP_CONTRACT, name: "stakelastpos", plain: { incentiveId: 4173, posId: 1 } }],
        "alice.wam",
      ),
    ).toThrow(/exactly incentiveId/);
    expect(() =>
      assertActionPolicy(
        [{ contract: ALCOR_SWAP_CONTRACT, name: "stakelastpos", plain: { incentiveId: -1 } }],
        "alice.wam",
      ),
    ).toThrow(/non-negative integer/);
  });
});
