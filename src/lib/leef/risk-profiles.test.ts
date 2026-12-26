import { describe, expect, it } from "vitest";
import { DEFAULT_GOALS, DEFAULT_RISK } from "./bot-engine";
import { shouldUpgradeLegacyWaxDefaults, WAX_HIGH_ACTIVITY_RISK, WAX_MICRO_ACTIVE_RISK } from "./risk-profiles";

describe("WAX micro active risk profile", () => {
  it("keeps profit-first cadence and strict post-fee edge floors", () => {
    expect(WAX_MICRO_ACTIVE_RISK.cooldownSec).toBe(20);
    expect(WAX_MICRO_ACTIVE_RISK.maxTradesHour).toBe(40);
    expect(WAX_MICRO_ACTIVE_RISK.minConfidence).toBeLessThan(DEFAULT_RISK.minConfidence);
    expect(WAX_MICRO_ACTIVE_RISK.minEdgePct).toBeLessThan(DEFAULT_RISK.minEdgePct);
  });

  it("keeps deterministic economic limits and zero automatic echo loss", () => {
    expect(WAX_MICRO_ACTIVE_RISK.maxImpactPct).toBe(3);
    expect(WAX_MICRO_ACTIVE_RISK.slippage).toBe(0.6);
    expect(WAX_MICRO_ACTIVE_RISK.minNetEdgePct).toBe(0.15);
    expect(WAX_MICRO_ACTIVE_RISK.maxPoolSharePct).toBe(5);
    expect(WAX_MICRO_ACTIVE_RISK.maxHops).toBe(4);
    expect(WAX_MICRO_ACTIVE_RISK.maxEchoLossPct).toBe(0);
    expect(WAX_MICRO_ACTIVE_RISK.volumeFlowGateMin).toBe(15);
    expect(DEFAULT_GOALS.maxDrawdownPct).toBeGreaterThan(0);
    expect(DEFAULT_GOALS.maxDailyLossPct).toBeGreaterThan(0);
    expect(DEFAULT_GOALS.maxConsecutiveLosses).toBe(3);
  });
});

describe("legacy WAX risk migration", () => {
  it("upgrades only the untouched legacy defaults", () => {
    const legacy = {
      ...DEFAULT_RISK,
      maxEchoLossPct: 1.5,
      volumeFlowGateMin: 0,
      minNetEdgePct: 0,
    };
    expect(shouldUpgradeLegacyWaxDefaults(legacy)).toBe(true);
    expect(shouldUpgradeLegacyWaxDefaults({ ...legacy, cooldownSec: 45 })).toBe(false);
    expect(shouldUpgradeLegacyWaxDefaults(undefined)).toBe(false);
  });
});

describe("WAX high activity risk profile", () => {
  it("raises scanning cadence while keeping profit-first guardrails", () => {
    expect(WAX_HIGH_ACTIVITY_RISK.cooldownSec).toBe(20);
    expect(WAX_HIGH_ACTIVITY_RISK.maxTradesHour).toBe(60);
    expect(WAX_HIGH_ACTIVITY_RISK.maxImpactPct).toBe(3.5);
    expect(WAX_HIGH_ACTIVITY_RISK.slippage).toBe(0.6);
    expect(WAX_HIGH_ACTIVITY_RISK.minConfidence).toBeLessThan(WAX_MICRO_ACTIVE_RISK.minConfidence);
    expect(WAX_HIGH_ACTIVITY_RISK.maxEchoLossPct).toBe(0);
    expect(WAX_HIGH_ACTIVITY_RISK.echoBudgetUsd).toBe(5);
    expect(WAX_HIGH_ACTIVITY_RISK.volumeFlowGateMin).toBe(15);
    expect(WAX_HIGH_ACTIVITY_RISK.minNetEdgePct).toBe(0.15);
    expect(WAX_HIGH_ACTIVITY_RISK.maxPoolSharePct).toBe(7.5);
  });
});
