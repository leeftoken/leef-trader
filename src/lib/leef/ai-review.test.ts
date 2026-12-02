import { describe, expect, it } from "vitest";
import { buildJevEvidence } from "./ai-review";
import type { JournalEntry } from "./journal";

function jevEntry(over: Partial<JournalEntry> = {}): JournalEntry {
  return {
    ts: 1_000,
    kind: "ai",
    aiSource: "jev",
    aiModel: "jev-latest",
    aiSnapshotAt: "2026-11-15T12:00:00.000Z",
    decision: "buy",
    confidence: 0.8,
    strategy: "auto",
    mode: "paper",
    regime: "range",
    volPct: 0.2,
    dangerScore: 12,
    ...over,
  };
}

describe("buildJevEvidence", () => {
  it("summarizes only structured Jev proposals by action and market regime", () => {
    const evidence = buildJevEvidence([
      jevEntry(),
      jevEntry({ ts: 2_000, decision: "sell", confidence: 0.9, regime: "trend_down" }),
      jevEntry({ ts: 3_000, confidence: 0.6 }),
      jevEntry({ aiSource: "helper", decision: "buy", confidence: 1 }),
      { ts: 4_000, kind: "execution", action: "buy", pnlUsd: 1 },
    ]) as {
      totalProposals: number;
      byAction: Record<string, { count: number; meanReportedConfidence: number | null }>;
      byRegime: Record<string, { count: number; meanReportedConfidence: number | null }>;
      recent: { at: number; action?: string }[];
    };

    expect(evidence.totalProposals).toBe(3);
    expect(evidence.byAction.buy.count).toBe(2);
    expect(evidence.byAction.buy.meanReportedConfidence).toBeCloseTo(0.7);
    expect(evidence.byAction.sell.count).toBe(1);
    expect(evidence.byRegime.range.count).toBe(2);
    expect(evidence.recent[0]?.at).toBe(3_000);
    expect(evidence.recent[0]?.action).toBe("buy");
  });

  it("returns an explicit empty evidence summary when Jev has not proposed anything", () => {
    const evidence = buildJevEvidence([]) as { totalProposals: number; recent: unknown[] };
    expect(evidence.totalProposals).toBe(0);
    expect(evidence.recent).toEqual([]);
  });

  describe("control verdicts and PnL attribution", () => {
    const gate = (cycleId: string, ts: number, over: Partial<JournalEntry> = {}): JournalEntry => ({
      ts,
      kind: "gate",
      gate: "ai",
      aiSource: "jev",
      aiVerdict: "accept",
      aiVerdictSource: "live",
      aiSizePct: 50,
      pass: true,
      cycleId,
      mode: "live",
      ...over,
    });
    const exec = (cycleId: string, ts: number, over: Partial<JournalEntry> = {}): JournalEntry => ({
      ts,
      kind: "execution",
      cycleId,
      mode: "live",
      status: "confirmed",
      action: "swap",
      ...over,
    });
    type Ev = {
      control: {
        gateVerdicts: Record<string, number>;
        rejectionsBySource: Record<string, number>;
        rejectionOutcomes: Record<string, number>;
        meanAcceptedSizeCapPct: number | null;
      };
      attribution: Record<"live" | "paper", Record<string, { trades: number; wins: number; realizedPnlUsd: number }>>;
    };

    it("attributes swap/arb PnL to its own cycle and a sell to the buy that opened the position", () => {
      const ev = buildJevEvidence([
        gate("c1", 1),
        exec("c1", 2, { action: "swap", pnlUsd: 0.4 }),
        gate("c2", 3, { aiVerdict: "engine", aiVerdictSource: undefined, aiSizePct: undefined }),
        exec("c2", 4, { action: "arb", pnlUsd: -0.1 }),
        exec("c3", 5, { action: "swap", pnlUsd: 0.2 }), // no Jev gate that cycle
        gate("c4", 6, { aiSizePct: 100 }),
        exec("c4", 7, { action: "buy" }),
        exec("c5", 8, { action: "sell", pnlUsd: 1.5 }),
        exec("c6", 9, { action: "sell", pnlUsd: -0.3 }), // no buy before it → unattributed
      ]) as unknown as Ev;
      const live = ev.attribution.live;
      expect(live.jevAccepted).toEqual({ trades: 2, wins: 2, realizedPnlUsd: 1.9 });
      expect(live.jevFailOpen).toEqual({ trades: 1, wins: 0, realizedPnlUsd: -0.1 });
      expect(live.engineOnly).toEqual({ trades: 1, wins: 1, realizedPnlUsd: 0.2 });
      expect(live.unattributed).toEqual({ trades: 1, wins: 0, realizedPnlUsd: -0.3 });
      expect(ev.control.gateVerdicts).toEqual({ accept: 2, reject: 0, engine: 1 });
      expect(ev.control.meanAcceptedSizeCapPct).toBe(75);
    });

    it("never mixes live and paper and skips unknown or PnL-less executions", () => {
      const ev = buildJevEvidence([
        gate("c1", 1, { mode: "paper" }),
        exec("c1", 2, { mode: "paper", status: "paper", action: "swap", pnlUsd: 2 }),
        gate("c2", 3),
        exec("c2", 4, { status: "unknown", action: "swap", pnlUsd: 9 }),
        exec("c2", 5, { action: "swap" }),
        exec("c2", 6, { action: "swap", pnlUsd: Number.NaN }),
      ]) as unknown as Ev;
      expect(ev.attribution.paper.jevAccepted.realizedPnlUsd).toBe(2);
      expect(ev.attribution.live.jevAccepted.trades).toBe(0);
    });

    it("counts vetoes by source and labels them with the counterfactual outcome when one exists", () => {
      const ev = buildJevEvidence([
        gate("r1", 1, { aiVerdict: "reject", aiVerdictSource: "live", pass: false }),
        gate("r2", 2, { aiVerdict: "reject", aiVerdictSource: "screen", pass: false }),
        gate("r3", 3, { aiVerdict: "reject", aiVerdictSource: "cache", pass: false }),
        { ts: 10, kind: "counterfactual", cycleId: "r1", cfLabel: "TRUE_HOLD" },
        { ts: 11, kind: "counterfactual", cycleId: "r2", cfLabel: "FALSE_HOLD" },
        { ts: 12, kind: "counterfactual", cycleId: "other", cfLabel: "TRUE_HOLD" },
      ]) as unknown as Ev;
      expect(ev.control.gateVerdicts.reject).toBe(3);
      expect(ev.control.rejectionsBySource).toEqual({ live: 1, cache: 1, screen: 1 });
      expect(ev.control.rejectionOutcomes).toEqual({
        TRUE_HOLD: 1,
        FALSE_HOLD: 1,
        NEUTRAL_HOLD: 0,
        unlabeled: 1,
      });
      expect(ev.control.meanAcceptedSizeCapPct).toBeNull();
    });
  });
});
