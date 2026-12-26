import { DEFAULT_RISK, type BotRisk } from "./bot-engine";

/**
 * Active WAX micro-market preset: profit-only defaults (no automatic
 * fee-burning volume echoes), strict post-fee net edge floor, and flow
 * discipline if Volume Maker is explicitly enabled.
 */
export const WAX_MICRO_ACTIVE_RISK: BotRisk = {
  ...DEFAULT_RISK,
  maxImpactPct: 3,
  cooldownSec: 20,
  maxTradesHour: 40,
  slippage: 0.6,
  minConfidence: 60,
  minEdgePct: 0.25,
  maxEchoLossPct: 0,
  echoBudgetUsd: DEFAULT_RISK.echoBudgetUsd,
  volumeFlowGateMin: 15,
  minNetEdgePct: 0.15,
  maxQuoteAgeSec: DEFAULT_RISK.maxQuoteAgeSec,
  maxHops: 4,
  maxPoolSharePct: 5,
};

/**
 * Higher-activity WAX preset for users who want faster scanning on liquid
 * books while keeping profit-only guardrails (no automatic volume echo,
 * >=0.15% post-fee net edge floor, and 15-min flow gate on explicit volume).
 */
export const WAX_HIGH_ACTIVITY_RISK: BotRisk = {
  ...WAX_MICRO_ACTIVE_RISK,
  maxImpactPct: 3.5,
  cooldownSec: 20,
  maxTradesHour: 60,
  slippage: 0.6,
  minConfidence: 55,
  minEdgePct: 0.25,
  maxEchoLossPct: 0,
  echoBudgetUsd: 5,
  volumeFlowGateMin: 15,
  minNetEdgePct: 0.15,
  maxPoolSharePct: 7.5,
};

/**
 * Upgrade legacy pre-guardrail WAX defaults to the safe profit-first profile.
 * Any user who customized a risk knob keeps their own profile.
 */
export function shouldUpgradeLegacyWaxDefaults(risk: Partial<BotRisk> | undefined): boolean {
  if (!risk) return false;
  const legacyDefaults: Partial<BotRisk> = {
    maxImpactPct: 3,
    cooldownSec: 30,
    maxTradesHour: 20,
    slippage: 0.6,
    minConfidence: 65,
    minEdgePct: 0.45,
    maxEchoLossPct: 1.5,
    volumeFlowGateMin: 0,
    echoBudgetUsd: 5,
    minNetEdgePct: 0,
    maxQuoteAgeSec: 45,
    maxHops: 4,
    maxPoolSharePct: 5,
  };
  return Object.entries(legacyDefaults).every(([key, value]) => risk[key as keyof BotRisk] === value);
}
