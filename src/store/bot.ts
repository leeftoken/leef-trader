import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_GOALS,
  DEFAULT_RISK,
  type BotGoals,
  type BotRisk,
  type BotStrategy,
  type Position,
  type PricePoint,
} from "@/lib/leef/bot-engine";
import { migrateRiskToUsd } from "@/lib/leef/risk-usd";
import { migrateSaferRiskDefaults } from "@/lib/leef/risk-defaults-migration";
import {
  shouldUpgradeLegacyWaxDefaults,
  WAX_MICRO_ACTIVE_RISK,
} from "@/lib/leef/risk-profiles";
import {
  DEFAULT_GROWTH_TARGETS,
  normalizeTargets,
  type GrowthMode,
  type GrowthTarget,
} from "@/lib/leef/growth-engine";
import { journal } from "@/lib/leef/journal";
import {
  trackRejection,
  type RejectionStreak,
} from "@/lib/leef/retry-storm";
import { setNeftyVenueEnabled } from "@/lib/leef/venue-adapters";
import { liveCapitalBlocked, tradeIntent as persistedTradeIntent } from "@/lib/wallet/trade-cycle";

export type BotDecisionKind = "buy" | "sell" | "arb" | "swap" | "hold" | "skip" | "stop" | "error";

export type BotDecisionLog = {
  id: string;
  t: string;
  kind: BotDecisionKind;
  mode: "paper" | "live";
  reason: string;
  priceUsd: number;
  txid?: string;
  pnlUsd?: number;
};

/** Per-strategy calibration record — predicted vs realized edge. */
export type StrategyPerf = {
  trades: number;
  wins: number;
  pnlUsd: number;
  /** Sum of predicted net edges at entry, percent (÷ trades = mean prediction). */
  predEdgePctSum: number;
  /** Sum of realized net edges at exit, percent (÷ trades = mean realized). */
  realEdgePctSum: number;
  /** Sum of execution latencies (sign→reconcile), ms. */
  latencyMsSum: number;
};

export type BotStats = {
  /** Submitted actions/executions; this is not the win-rate denominator. */
  trades: number;
  /** Closed, settled outcomes with realized P&L. */
  closedTrades: number;
  wins: number;
  realizedUsd: number;
  liveClosedTrades: number;
  liveWins: number;
  liveRealizedUsd: number;
  paperClosedTrades: number;
  paperWins: number;
  paperRealizedUsd: number;
  /** Volume maker: gross USD notional cycled through the books. */
  volumeUsd: number;
  /** Volume maker: net USD cost of echo round trips (negative = profit). */
  echoCostUsd: number;
  /** Last closed trade's P&L — feeds the adaptive cooldown (anti-tilt). */
  lastPnlUsd: number;
  /** Consecutive losing closed trades (feeds 3-loss auto-stop). */
  consecutiveLosses: number;
  /** Cumulative gross realized P&L before estimated LP & platform fees. */
  grossRealizedUsd: number;
  /** Cumulative estimated LP swap fees & slippage (USD). */
  estLpFeesUsd: number;
  /** Cumulative platform fees (0.001%, USD). */
  estPlatformFeesUsd: number;
  /** Calibration memory per strategy id (LIVE fills only). */
  byStrategy: Record<string, StrategyPerf>;
  /**
   * Paper-mode calibration memory, kept strictly separate: paper fills never
   * revert and fill at model prices, so they must NOT move live calibration
   * (calibrationHaircut feeds live EV ranking).
   */
  byStrategyPaper: Record<string, StrategyPerf>;
  startedAt: number;
  startEquityUsd: number;
  equity: { t: number; usd: number }[];
};

const MAX_SERIES = 240; // 2h of 30s prints
const MAX_LOG = 60;

type BotState = {
  running: boolean;
  /** Prior live/paper session intent, used only after verified lock recovery. */
  resumeAfterRecovery: boolean;
  strategy: BotStrategy;
  /** Asset being accumulated (usually LEEF). */
  base: string;
  /** Quote token for trades (WAX, WAXUSDC, USDT, PARAUSD, …). */
  quote: string;
  /** Tokens to bias the scan toward. Empty = no extra bias. */
  focus: string[];
  /** 1–5 treasures the growth strategy tries to increase. */
  growthTargets: GrowthTarget[];
  growthMode: GrowthMode;
  /** Snapshot of target amounts at session start (for growth P&L). */
  growthStart: Record<string, number>;
  /** Full wallet snapshot at session start — swap-style strategies (volume,
   *  unleashed) never open a tracked Position, so the position card
   *  shows holdings delta vs this instead of a fake "Flat". */
  sessionStartBalances: Record<string, number>;
  goals: BotGoals;
  risk: BotRisk;
  position: Position | null;
  /** Txids whose recovered effects have already been atomically applied to the position state. */
  recoveredTxids: string[];
  gridAnchor: number | null;
  stats: BotStats;
  series: PricePoint[];
  decisions: BotDecisionLog[];
  cooldownUntil: number;
  hourWindowStart: number;
  tradesThisHour: number;
  lastReason: string;
  /** One-shot notice after migrating WAX clip/max → USD value. */
  riskMigrationNotice: string | null;
  /**
   * NeftyBlocks venue kill-switch (persisted, default ON). The swap.nefty
   * table schema is reverse-engineered — flipping this off pulls Nefty books
   * out of discovery/routing without a redeploy.
   */
  neftyVenue: boolean;
  /**
   * Retry-storm guard: set when one strategy produced RETRY_STORM_LIMIT
   * identical consecutive on-chain rejections. Persisted so a reload cannot
   * silently resume the storm — the user must explicitly resume.
   */
  strategyHalt: { strategy: string; reason: string; at: number } | null;
  /** Consecutive-rejection streak (session-only, never persisted). */
  rejectionStreak: RejectionStreak | null;

  start: (equityUsd: number) => void;
  stop: (reason?: string) => void;
  /** Resume a previously active session only after settlement was verified. */
  resumeAfterVerifiedSettlement: () => boolean;
  setStrategy: (s: BotStrategy) => void;
  setBase: (q: string) => void;
  setQuote: (q: string) => void;
  setFocus: (tokens: string[]) => void;
  setGrowthTargets: (t: GrowthTarget[]) => void;
  setGrowthMode: (m: GrowthMode) => void;
  snapshotGrowthStart: (amounts: Record<string, number>) => void;
  snapshotSessionStart: (amounts: Record<string, number>) => void;
  setGoals: (p: Partial<BotGoals>) => void;
  setRisk: (p: Partial<BotRisk>) => void;
  pushSeries: (p: PricePoint) => void;
  pushDecision: (d: Omit<BotDecisionLog, "id" | "t">) => void;
  markTrade: (cooldownSec: number) => void;
  setPosition: (p: Position | null) => void;
  /** Idempotently persist an on-chain recovery and its resulting position. */
  applyRecoveredExecution: (txid: string, position: Position | null) => void;
  setGridAnchor: (usd: number | null) => void;
  bumpPositionHigh: (usd: number) => void;
  recordResult: (pnlUsd: number, equityUsd: number, mode: "live" | "paper", costs?: { lpFeesUsd?: number; platformFeeUsd?: number }) => void;
  recordVolume: (volumeUsd: number, costUsd: number) => void;
  /** Calibration: record one closed trade under the strategy that opened it.
   *  `mode` splits paper fills from live — paper never touches live calibration. */
  recordStrategyPerf: (
    strategy: string,
    r: { pnlUsd: number; predEdgePct: number | null; realEdgePct: number; latencyMs: number | null },
    mode?: "live" | "paper",
  ) => void;
  resetSession: (equityUsd: number) => void;
  setLastReason: (s: string) => void;
  clearRiskMigrationNotice: () => void;
  setNeftyVenue: (on: boolean) => void;
  /**
   * Record one on-chain rejection (retry-storm guard). Returns true when the
   * streak just tripped the limit — the store then halts the strategy AND
   * stops the bot (fail-closed: nothing else pushes until a manual resume).
   */
  noteRejection: (key: string, info: { strategy: string; reason: string }) => boolean;
  /** Success or a user action breaks the consecutive-rejection run. */
  clearRejectionStreak: () => void;
  /** Manual resume: clears the halt flag and the streak. */
  resumeStrategy: () => void;
};

const freshStats = (equityUsd: number): BotStats => ({
  trades: 0,
  closedTrades: 0,
  wins: 0,
  realizedUsd: 0,
  liveClosedTrades: 0,
  liveWins: 0,
  liveRealizedUsd: 0,
  paperClosedTrades: 0,
  paperWins: 0,
  paperRealizedUsd: 0,
  volumeUsd: 0,
  echoCostUsd: 0,
  lastPnlUsd: 0,
  consecutiveLosses: 0,
  grossRealizedUsd: 0,
  estLpFeesUsd: 0,
  estPlatformFeesUsd: 0,
  byStrategy: {},
  byStrategyPaper: {},
  startedAt: Date.now(),
  startEquityUsd: equityUsd,
  equity: [{ t: Date.now(), usd: equityUsd }],
});

export const useBot = create<BotState>()(
  persist(
    (set, get) => ({
      running: false,
      // Legacy locks with a recoverable bot intent should resume after verified settlement.
      resumeAfterRecovery: liveCapitalBlocked() && !!persistedTradeIntent(),
      strategy: "auto",
      base: "LEEF",
      quote: "WAX",
      focus: ["LEEF", "WAX"],
      growthTargets: [...DEFAULT_GROWTH_TARGETS],
      growthMode: "balanced",
      growthStart: {},
      sessionStartBalances: {},
      goals: { ...DEFAULT_GOALS },
      risk: { ...DEFAULT_RISK },
      position: null,
      recoveredTxids: [],
      gridAnchor: null,
      stats: freshStats(0),
      series: [],
      decisions: [],
      cooldownUntil: 0,
      hourWindowStart: Date.now(),
      tradesThisHour: 0,
      lastReason: "Bot is stopped",
      riskMigrationNotice: null,
      neftyVenue: true,
      strategyHalt: null,
      rejectionStreak: null,

      start: (equityUsd) =>
        set((s) => ({
          running: true,
          resumeAfterRecovery: true,
          stats:
            s.stats.trades === 0 && s.stats.realizedUsd === 0
              ? freshStats(equityUsd)
              : { ...s.stats, consecutiveLosses: 0 },
          lastReason: "Bot running — scanning each 30s book pull",
        })),
      stop: (reason) =>
        set({ running: false, resumeAfterRecovery: false, lastReason: reason ?? "Bot stopped" }),
      resumeAfterVerifiedSettlement: () => {
        const s = get();
        if (!s.resumeAfterRecovery || s.strategyHalt || liveCapitalBlocked()) return false;
        set({
          running: true,
          lastReason: "Verified transaction recovery complete — previous trading session resumed",
        });
        return true;
      },
      setStrategy: (strategy) =>
        set({ strategy, gridAnchor: null, lastReason: `Strategy: ${strategy}` }),
      setBase: (base) => {
        const next = base.toUpperCase();
        // Any token may be base — LEEF is the default bias, never a
        // requirement. Picking the current quote just flips the pair.
        set((s) => ({
          base: next,
          quote: s.quote === next ? s.base : s.quote,
          gridAnchor: null,
          lastReason: `Base: ${next}`,
        }));
      },
      setQuote: (quote) => {
        const next = quote.toUpperCase();
        set((s) => ({
          quote: next,
          base: s.base === next ? s.quote : s.base,
          gridAnchor: null,
          lastReason: `Quote: ${next}`,
        }));
      },
      setFocus: (focus) =>
        set({
          focus: [...new Set(focus.map((s) => s.toUpperCase()))].slice(0, 8),
        }),
      setGrowthTargets: (t) => set({ growthTargets: normalizeTargets(t) }),
      setGrowthMode: (growthMode) => set({ growthMode }),
      snapshotGrowthStart: (growthStart) => set({ growthStart }),
      snapshotSessionStart: (sessionStartBalances) => set({ sessionStartBalances }),
      setGoals: (p) => set((s) => ({ goals: { ...s.goals, ...p } })),
      setRisk: (p) => set((s) => ({ risk: { ...s.risk, ...p } })),
      pushSeries: (p) =>
        set((s) => ({
          series: [...s.series, p].slice(-MAX_SERIES),
        })),
      pushDecision: (d) => {
        // Evidence journal: the full decision trail (incl. HOLD reasons) —
        // the in-memory log above is capped at MAX_LOG for the UI only.
        journal({
          kind: "decision",
          strategy: get().strategy,
          mode: d.mode,
          decision: d.kind,
          reason: d.reason,
          priceUsd: d.priceUsd,
          txid: d.txid,
          pnlUsd: d.pnlUsd,
        });
        set((s) => ({
          decisions: [
            {
              ...d,
              id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
              t: new Date().toISOString(),
            },
            ...s.decisions,
          ].slice(0, MAX_LOG),
        }));
      },
      markTrade: (cooldownSec) => {
        const now = Date.now();
        const s = get();
        const hourStart = now - s.hourWindowStart > 3_600_000 ? now : s.hourWindowStart;
        const trades = hourStart === now ? 1 : s.tradesThisHour + 1;
        set({
          hourWindowStart: hourStart,
          tradesThisHour: trades,
          cooldownUntil: now + Math.max(10, cooldownSec) * 1000,
          stats: { ...s.stats, trades: s.stats.trades + 1 },
        });
      },
      setPosition: (position) => set({ position }),
      applyRecoveredExecution: (txid, position) =>
        set((s) =>
          s.recoveredTxids.includes(txid)
            ? {}
            : {
                position,
                recoveredTxids: [...s.recoveredTxids, txid].slice(-100),
                lastReason: `Recovered confirmed on-chain transaction ${txid.slice(0, 10)}…; position state reconciled.`,
              },
        ),
      setGridAnchor: (gridAnchor) => set({ gridAnchor }),
      bumpPositionHigh: (usd) =>
        set((s) =>
          s.position && usd > s.position.highUsd
            ? { position: { ...s.position, highUsd: usd } }
            : {},
        ),
      recordResult: (pnlUsd, equityUsd, mode, costs) =>
        set((s) => {
          const lpFees = Math.max(0, costs?.lpFeesUsd ?? 0);
          const platFees = Math.max(0, costs?.platformFeeUsd ?? 0);
          const prevConsec = s.stats.consecutiveLosses ?? 0;
          const nextConsec = pnlUsd < 0 ? prevConsec + 1 : pnlUsd > 0 ? 0 : prevConsec;
          return {
          stats: {
            ...s.stats,
            // Combined totals remain useful for wallet-wide session context.
            // Mode-specific totals prevent a paper win being shown as live P&L.
            realizedUsd: (s.stats.realizedUsd ?? 0) + pnlUsd,
            closedTrades: (s.stats.closedTrades ?? 0) + 1,
            wins: (s.stats.wins ?? 0) + (pnlUsd > 0 ? 1 : 0),
            liveClosedTrades:
              (s.stats.liveClosedTrades ?? 0) + (mode === "live" ? 1 : 0),
            liveWins:
              (s.stats.liveWins ?? 0) + (mode === "live" && pnlUsd > 0 ? 1 : 0),
            liveRealizedUsd:
              (s.stats.liveRealizedUsd ?? 0) + (mode === "live" ? pnlUsd : 0),
            paperClosedTrades:
              (s.stats.paperClosedTrades ?? 0) + (mode === "paper" ? 1 : 0),
            paperWins:
              (s.stats.paperWins ?? 0) + (mode === "paper" && pnlUsd > 0 ? 1 : 0),
            paperRealizedUsd:
              (s.stats.paperRealizedUsd ?? 0) + (mode === "paper" ? pnlUsd : 0),
            lastPnlUsd: pnlUsd,
            consecutiveLosses: nextConsec,
            grossRealizedUsd: (s.stats.grossRealizedUsd ?? s.stats.realizedUsd ?? 0) + pnlUsd + lpFees + platFees,
            estLpFeesUsd: (s.stats.estLpFeesUsd ?? 0) + lpFees,
            estPlatformFeesUsd: (s.stats.estPlatformFeesUsd ?? 0) + platFees,
            equity: [...s.stats.equity, { t: Date.now(), usd: equityUsd }].slice(-120),
          },
        };
        }),
      recordStrategyPerf: (strategy, r, mode = "live") => {
        // Evidence journal: per-trade calibration (the store keeps only the
        // aggregates; the journal keeps each predicted-vs-realized pair).
        journal({
          kind: "calibration",
          strategy: mode === "paper" ? `paper:${strategy}` : strategy,
          pnlUsd: r.pnlUsd,
          predEdgePct: r.predEdgePct ?? undefined,
          realEdgePct: r.realEdgePct,
          latencyMs: r.latencyMs ?? undefined,
        });
        set((s) => {
          // Paper fills never revert and fill at model prices — they are
          // tracked apart and NEVER feed the live calibration haircut.
          const map = mode === "paper" ? "byStrategyPaper" : "byStrategy";
          const prev = s.stats[map][strategy] ?? {
            trades: 0,
            wins: 0,
            pnlUsd: 0,
            predEdgePctSum: 0,
            realEdgePctSum: 0,
            latencyMsSum: 0,
          };
          return {
            stats: {
              ...s.stats,
              [map]: {
                ...s.stats[map],
                [strategy]: {
                  trades: prev.trades + 1,
                  wins: prev.wins + (r.pnlUsd > 0 ? 1 : 0),
                  pnlUsd: prev.pnlUsd + r.pnlUsd,
                  predEdgePctSum: prev.predEdgePctSum + (r.predEdgePct ?? 0),
                  realEdgePctSum: prev.realEdgePctSum + r.realEdgePct,
                  latencyMsSum: prev.latencyMsSum + (r.latencyMs ?? 0),
                },
              },
            },
          };
        });
      },
      recordVolume: (volumeUsd, costUsd) =>
        set((s) => ({
          stats: {
            ...s.stats,
            volumeUsd: s.stats.volumeUsd + volumeUsd,
            echoCostUsd: s.stats.echoCostUsd + costUsd,
          },
        })),
      resetSession: (equityUsd) =>
        set({
          stats: freshStats(equityUsd),
          decisions: [],
          position: null,
          gridAnchor: null,
          tradesThisHour: 0,
          hourWindowStart: Date.now(),
          cooldownUntil: 0,
          lastReason: "Session reset",
        }),
      setLastReason: (lastReason) => set({ lastReason }),
      clearRiskMigrationNotice: () => set({ riskMigrationNotice: null }),
      setNeftyVenue: (on) => {
        setNeftyVenueEnabled(on);
        set({ neftyVenue: on, lastReason: on ? "Nefty venue enabled" : "Nefty venue disabled" });
      },
      noteRejection: (key, info) => {
        const { streak, halted } = trackRejection(get().rejectionStreak, key);
        if (halted && !get().strategyHalt) {
          // Fail-closed: stop the whole bot — this account is one retry loop
          // away from a 24h node-side greylist. Manual resume required.
          set({
            rejectionStreak: streak,
            strategyHalt: { strategy: info.strategy, reason: info.reason, at: Date.now() },
            running: false,
            lastReason: `Strategy halted — ${info.reason} (manual resume required)`,
          });
        } else {
          set({ rejectionStreak: streak });
        }
        return halted;
      },
      clearRejectionStreak: () => set({ rejectionStreak: null }),
      resumeStrategy: () =>
        set({
          strategyHalt: null,
          rejectionStreak: null,
          lastReason: "Strategy halt cleared — manual resume",
        }),
    }),
    {
      name: "leef-bot-v1",
      // Versioned + merging migrate: fields added to the schema after a user
      // saved state (e.g. risk.minNetEdgePct, stats.byStrategy) get filled
      // from defaults instead of crashing selectors with undefined.
      // v11: stats.byStrategyPaper — paper/live calibration split. The merge
      // below ({ ...freshStats(0), ...p.stats }) fills it for old saves.
      // v12: strategyHalt — persisted retry-storm halt flag (null for old saves).
      // v13: safer risk defaults.
      // v14: distinguish executed transactions from settled closed outcomes.
      // Legacy win counters have no trustworthy denominator, so reset them.
      // v15: persist txids already applied by the explicit recovery flow.
      // v16: apply the bounded WAX Micro Active defaults to untouched v15 saves.
      version: 16,
      migrate: (persisted, version) => {
        const p = (
          persisted && typeof persisted === "object" ? persisted : {}
        ) as Partial<{
          strategy: BotStrategy;
          base: string;
          quote: string;
          focus: string[];
          growthTargets?: GrowthTarget[];
          growthMode?: GrowthMode;
          growthStart?: Record<string, number>;
          goals: Partial<BotGoals>;
          risk: Partial<BotRisk> & { clipWax?: number; maxPositionWax?: number };
          position: Position | null;
          gridAnchor: number | null;
          stats: BotStats;
          series: PricePoint[];
          decisions: BotDecisionLog[];
          recoveredTxids?: string[];
        }>;
        const usd = migrateRiskToUsd(p.risk);
        const safer = version < 13 ? migrateSaferRiskDefaults(p.goals, p.risk) : null;
        const waxMicroUpgrade =
          version < 16 &&
          (p.base ?? "LEEF").toUpperCase() === "LEEF" &&
          (p.quote ?? "WAX").toUpperCase() === "WAX" &&
          shouldUpgradeLegacyWaxDefaults(p.risk)
            ? WAX_MICRO_ACTIVE_RISK
            : null;
        const { clipWax: _c, maxPositionWax: _m, ...restRisk } = (p.risk ?? {}) as Record<string, unknown>;
        void _c;
        void _m;
        return {
          // volume-extreme was removed; its tape mode lives in volume maker.
          strategy: p.strategy === ("volume-x" as unknown as BotStrategy) ? "volume" : (p.strategy ?? "auto"),
          base: typeof p.base === "string" && p.base ? p.base.toUpperCase() : "LEEF",
          quote: typeof p.quote === "string" && p.quote ? p.quote.toUpperCase() : "WAX",
          focus: Array.isArray(p.focus) ? p.focus.map((s) => String(s).toUpperCase()) : ["LEEF", "WAX"],
          growthTargets: Array.isArray(p.growthTargets)
            ? normalizeTargets(p.growthTargets)
            : [...DEFAULT_GROWTH_TARGETS],
          growthMode: p.growthMode === "max" || p.growthMode === "compound" ? p.growthMode : "balanced",
          growthStart: p.growthStart && typeof p.growthStart === "object" ? p.growthStart : {},
          sessionStartBalances: {},
          goals: { ...DEFAULT_GOALS, ...(p.goals ?? {}), ...(safer?.goals ?? {}) },
          risk: {
            ...DEFAULT_RISK,
            ...(restRisk as Partial<BotRisk>),
            ...(safer?.risk ?? {}),
            ...(waxMicroUpgrade ?? {}),
            minTradeUsd: usd.minTradeUsd,
            maxPositionUsd: usd.maxPositionUsd,
            operationalReserveUsd: usd.operationalReserveUsd,
            maxHops:
              typeof (restRisk as { maxHops?: unknown }).maxHops === "number"
                ? Math.min(10, Math.max(1, (restRisk as { maxHops: number }).maxHops))
                : DEFAULT_RISK.maxHops,
          },
          position: p.position ?? null,
          recoveredTxids: Array.isArray(p.recoveredTxids)
            ? p.recoveredTxids.filter((txid): txid is string => typeof txid === "string" && /^[a-f0-9]{64}$/i.test(txid)).slice(-100)
            : [],
          gridAnchor: p.gridAnchor ?? null,
          stats:
            p.stats && typeof p.stats === "object"
              ? {
                  ...freshStats(0),
                  ...p.stats,
                  closedTrades:
                    version >= 14 && Number.isFinite((p.stats as BotStats).closedTrades)
                      ? Math.max(0, (p.stats as BotStats).closedTrades)
                      : 0,
                  wins: version >= 14 ? Math.max(0, Number((p.stats as BotStats).wins) || 0) : 0,
                  liveClosedTrades:
                    version >= 14 ? Math.max(0, Number((p.stats as BotStats).liveClosedTrades) || 0) : 0,
                  liveWins:
                    version >= 14 ? Math.max(0, Number((p.stats as BotStats).liveWins) || 0) : 0,
                  paperClosedTrades:
                    version >= 14 ? Math.max(0, Number((p.stats as BotStats).paperClosedTrades) || 0) : 0,
                  paperWins:
                    version >= 14 ? Math.max(0, Number((p.stats as BotStats).paperWins) || 0) : 0,
                }
              : freshStats(0),
          series: Array.isArray(p.series) ? p.series : [],
          decisions: Array.isArray(p.decisions) ? p.decisions : [],
          riskMigrationNotice: [
            usd.notice,
            safer?.notice,
            waxMicroUpgrade
              ? "WAX Micro Active profile applied to untouched defaults: 10s book polling/cooldown, 60 trades/hour, and a 1.5% per-echo loss ceiling with the existing $5 session budget."
              : null,
          ].filter(Boolean).join(" ") || null,
          // Forward-safe: future version bumps must not silently re-enable the
          // venue for a user who switched it off (default ON only when unset).
          neftyVenue: (p as { neftyVenue?: unknown }).neftyVenue !== false,
          strategyHalt: (() => {
            const h = (p as { strategyHalt?: unknown }).strategyHalt;
            if (
              h &&
              typeof h === "object" &&
              typeof (h as { strategy?: unknown }).strategy === "string" &&
              typeof (h as { reason?: unknown }).reason === "string" &&
              typeof (h as { at?: unknown }).at === "number"
            ) {
              return h as { strategy: string; reason: string; at: number };
            }
            return null;
          })(),
        };
      },
      partialize: (s) => ({
        // Never persist `running` — a reload always stops the bot (the live
        // key is in-memory only, so it could not sign anyway).
        strategy: s.strategy,
        base: s.base,
        quote: s.quote,
        focus: s.focus,
        growthTargets: s.growthTargets,
        growthMode: s.growthMode,
        growthStart: s.growthStart,
        sessionStartBalances: s.sessionStartBalances,
        goals: s.goals,
        risk: s.risk,
        position: s.position,
        recoveredTxids: s.recoveredTxids.slice(-100),
        gridAnchor: s.gridAnchor,
        stats: s.stats,
        series: s.series.slice(-MAX_SERIES),
        decisions: s.decisions.slice(0, 30),
        riskMigrationNotice: s.riskMigrationNotice,
        neftyVenue: s.neftyVenue,
        // Persist only the operator intent to resume after verified settlement; never persist `running`.
        resumeAfterRecovery: s.resumeAfterRecovery,
        // Persisted: a reload must never silently resume a retry storm.
        strategyHalt: s.strategyHalt,
      }),
      // Keep the venue-adapter kill-switch in sync with the persisted
      // setting after rehydrate (and on fresh defaults).
      onRehydrateStorage: () => (state) => {
        setNeftyVenueEnabled(state?.neftyVenue !== false);
      },
    },
  ),
);
