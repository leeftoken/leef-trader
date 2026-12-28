import {
  BrainCircuit,
  CirclePlay,
  CircleStop,
  Crosshair,
  Loader2,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  Sparkles,
  Waves,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Area, AreaChart, YAxis } from "recharts";
import { ChartFrame } from "./chart-frame";
import { StrategyPnlChart } from "@/components/charts/StrategyPnlChart";
import { useNow } from "./use-now";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import {
  BOT_WARMUP_POINTS,
  DEFAULT_GOALS,
  DEFAULT_RISK,
  evaluateBot,
  STRATEGIES,
  type BotStrategy,
} from "@/lib/leef/bot-engine";
import { WAX_HIGH_ACTIVITY_RISK, WAX_MICRO_ACTIVE_RISK } from "@/lib/leef/risk-profiles";
import { buildDipDcaPreset, buildFarmBoostPreviewFromSnapshot, buildFeeAwareGridPreset, findSnapshotPool, livePoolFeePct, type FarmBoostPreview } from "@/lib/leef/presets";
import { positionMarkUsd } from "@/lib/leef/risk-usd";
import { usdPriceOf } from "@/lib/leef/cost-model";
import { recoveredFillPnlUsd } from "@/lib/leef/arb-guard";
import { fmtNum, fmtUsd } from "@/lib/leef/format";
import type { LeefSnapshot } from "@/lib/leef/types";
import { hasSecret } from "@/lib/wallet/secret";
import { hasWalletSession } from "@/lib/wallet/session";
import { cn } from "@/lib/utils";
import { useBot, type BotDecisionLog } from "@/store/bot";
import { clampSyncSec, DEFAULT_SYNC_SEC, useTerminal } from "@/store/terminal";
import { useWallet } from "@/store/wallet";
import { balanceForIdentifier, markPortfolioUsd } from "@/lib/wallet/balances";
import {
  FOCUS_PRESETS,
  listBaseTokens,
  listQuoteTokens,
  suggestBotSettings,
  suggestPair,
  type AdvisorSuggestion,
} from "@/lib/leef/advisor";
import { resumeBotAfterVerifiedSettlement, resumeUnknownTradeRecovery, runBotOnce } from "./use-bot-loop";
import {
  GROWTH_MODES,
  listTreasureTokens,
  snapshotTargets,
  targetUnitPnl,
} from "@/lib/leef/growth-engine";
import { classifyRegime, dangerScore } from "@/lib/leef/regime";
import { isEconomicFailureReason } from "@/lib/wallet/trade-error";
import { holdWakeLock, releaseWakeLock } from "@/lib/market/wake-lock";
import { tokenPrice } from "@/lib/market/price-oracle";
import { aiTask, extractGrowthTargets } from "@/lib/leef/ai-analyst";
import { executionForRecovery, journal, journalAll, liveExecutionOutcomeMatchesChain, settleUnknownExecution } from "@/lib/leef/journal";
import { ensureUnknownExecutionJournal } from "@/lib/wallet/recovery-journal";
import { canConfirmInterruptedSigningNoBroadcast, confirmInterruptedSigningNoBroadcast, liveCapitalBlocked, markConfirmed, markFailed, pendingTxid, tradeAccount, tradeIntent as persistedTradeIntent, tradePhase, tradeStartedAt } from "@/lib/wallet/trade-cycle";
import { assetDelta, waitForTransaction, type ReconcileResult } from "@/lib/wallet/reconcile";
import { autoClearExpiredAbsent, forceClearLockWithJournal } from "@/lib/wallet/expiry-recovery";
import { assessUnknownExecution } from "@/lib/wallet/recovery";
import { metaOf } from "@/lib/wallet/tokens";
import { swapFlow } from "@/lib/market/swap-flow";
import { buildBotVolumeContext } from "@/lib/market/volume-context";

const KIND_VARIANT: Record<
  BotDecisionLog["kind"],
  "leef" | "accent" | "wax" | "plain" | "warn" | "sell"
> = {
  buy: "leef",
  sell: "accent",
  arb: "wax",
  swap: "accent",
  hold: "plain",
  skip: "plain",
  stop: "warn",
  error: "sell",
};

export function BotDesk({ snap }: { snap: LeefSnapshot }) {
  const b = useBot();
  // Keep the screen awake while the bot trades (recovered behavior — the old
  // trader's BackgroundService). A suspended laptop pauses a live bot.
  useEffect(() => {
    if (b.running) holdWakeLock();
    else releaseWakeLock();
    return () => releaseWakeLock();
  }, [b.running]);
  const mode = useWallet((s) => s.mode);
  const setWalletMode = useWallet((s) => s.setMode);
  const paperFaucet = useWallet((s) => s.paperFaucet);
  const account = useWallet((s) => s.account);
  const authType = useWallet((s) => s.authType);
  // A persisted UNKNOWN lock must resume read-only reconciliation after reload;
  // otherwise the user is forced to press Inspect & reconcile every time.
  useEffect(() => {
    if (mode === "live" && account) resumeUnknownTradeRecovery(snap, account);
  }, [mode, account, snap]);
  const setImportOpen = useWallet((s) => s.setImportOpen);
  const paperBalances = useWallet((s) => s.paperBalances);
  const liveBalances = useWallet((s) => s.liveBalances);
  const balances = mode === "live" ? liveBalances : paperBalances;
  const [confirmLive, setConfirmLive] = useState(false);
  const [farmPreview, setFarmPreview] = useState<FarmBoostPreview | null>(null);
  const selectedPoolId = useTerminal((s) => s.selectedPoolId);
  const selectedPool = findSnapshotPool(snap, selectedPoolId);
  const liveGridFeePct = livePoolFeePct(selectedPool);
  const liveFarmPreview = buildFarmBoostPreviewFromSnapshot(
    snap,
    selectedPoolId,
    Math.max(10, b.risk.maxPositionUsd),
    35,
  );
  const [confirmForce, setConfirmForce] = useState<"buy" | "sell" | null>(null);
  const [busyForce, setBusyForce] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryResult, setRecoveryResult] = useState<ReconcileResult | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  const [confirmNoBroadcast, setConfirmNoBroadcast] = useState(false);
  const [confirmForceClear, setConfirmForceClear] = useState(false);
  const unresolvedTxid = pendingTxid();
  const unresolvedPhase = tradePhase();
  const interruptedAccount = tradeAccount();
  const recoveryAccount = interruptedAccount ?? account;
  const recoveryAccountMatches = !interruptedAccount || interruptedAccount === account;
  const canManuallyUnlockInterrupted =
    recoveryAccountMatches && canConfirmInterruptedSigningNoBroadcast(recoveryAccount);
  const hasRecoveryLock = liveCapitalBlocked();

  async function inspectPendingSettlement() {
    if (!unresolvedTxid || recoveryBusy) return;
    if (interruptedAccount && interruptedAccount !== account) {
      setRecoveryNotice(`This transaction belongs to ${interruptedAccount}. Switch back to that wallet before inspecting settlement.`);
      return;
    }
    setRecoveryBusy(true);
    setRecoveryNotice(null);
    try {
      const result = await waitForTransaction(unresolvedTxid, { attempts: 4, delayMs: 500, budgetMs: 5_000 });
      setRecoveryResult(result);
      if (result.status === "failed") {
        markFailed(unresolvedTxid);
        const resumed = resumeBotAfterVerifiedSettlement(account);
        setRecoveryNotice(`The transaction failure was independently confirmed. The live capital lock has been released; no fill was booked.${resumed ? " Your previous bot session has resumed." : ""}`);
        return;
      }
      if (result.status !== "confirmed") {
        // "Not found" is not "not indexed yet": once the tx's real expiry
        // (+ indexer buffer) has passed and independent indexers confirm it is
        // absent, it can never land. Clear the lock automatically. Read-only.
        const cleared = await autoClearExpiredAbsent(unresolvedTxid);
        if (cleared.cleared) {
          const resumed = resumeBotAfterVerifiedSettlement(account);
          setRecoveryNotice(`This transaction expired without ever landing on-chain (absent on ${cleared.hosts.join(" and ")}). The live capital lock has been cleared automatically; no fill was booked.${resumed ? " Your previous bot session has resumed." : ""}`);
          return;
        }
        const verdict = cleared.verdict;
        if (verdict?.status === "too_early") {
          setRecoveryNotice(`The chain has no record of this transaction yet, but it could still land until it expires (about ${new Date(verdict.eligibleAtMs).toLocaleTimeString()}). It will clear automatically afterwards. Use Force clear lock if you have already checked waxblock.io.`);
        } else if (verdict?.status === "unverified") {
          setRecoveryNotice(`${verdict.reason} The lock remains in place; use Force clear lock if you have already checked waxblock.io.`);
        } else {
          setRecoveryNotice("The chain has not provided enough transfer evidence yet. The live capital lock remains in place; use Force clear lock if you have already checked waxblock.io.");
        }
        return;
      }

      const intent = persistedTradeIntent();
      // The hot-path journal is buffered and can be lost if the tab reloads
      // between broadcast confirmation and the next journal flush. Restore
      // only from the persisted signing intent; duplicate rows still fail closed.
      const journalReady = await ensureUnknownExecutionJournal(unresolvedTxid, intent, {
        deferStateAppliedSettlement: true,
      });
      const entries = await journalAll();
      const matching = entries.filter(
        (entry) => entry.kind === "execution" && entry.mode === "live" && entry.txid === unresolvedTxid,
      );
      const entry = executionForRecovery(matching);
      if (!journalReady || !entry) {
        const reason = matching.length > 1
          ? "Several live execution records match this transaction but their trade details or settlement outcomes conflict. The lock remains in place for support review."
          : !intent && matching.length === 0
            ? "No saved live execution record or persisted trade intent is available for this transaction. The lock remains in place for support review."
            : "The saved trade intent could not be restored into a verifiable live execution record. The lock remains in place for support review.";
        setRecoveryNotice(reason);
        return;
      }
      const botState = useBot.getState();
      let actualOut = 0;
      if (intent?.stateApplied) {
        // The original execution already persisted bot position/statistics.
        // Read transfer output for the journal only; never apply the fill twice.
        const outputMeta = entry.tokenOut ? metaOf(entry.tokenOut, snap) : null;
        if (!outputMeta) {
          setRecoveryNotice("The bot state was already applied, but the output-token contract is ambiguous. The lock remains in place for review.");
          return;
        }
        actualOut = assetDelta(result.transfers, account, outputMeta.symbol, outputMeta.contract);
      } else if (botState.recoveredTxids.includes(unresolvedTxid)) {
        // The position update may have completed just before a tab reload.
        // Re-derive the output amount from chain transfers, then finish the
        // audit-row update without applying the position change twice.
        const outputMeta = entry.tokenOut ? metaOf(entry.tokenOut, snap) : null;
        if (!outputMeta) {
          setRecoveryNotice("The position update was already applied, but the output-token contract is ambiguous. The lock remains in place for review.");
          return;
        }
        actualOut = assetDelta(result.transfers, account, outputMeta.symbol, outputMeta.contract);
      } else {
        const assessment = assessUnknownExecution(entry, result.transfers, {
          account,
          base: b.base || "LEEF",
          quote: b.quote || "WAX",
          strategy: b.strategy,
          position: botState.position,
          snapshot: snap,
        });
        if (!assessment.ok) {
          setRecoveryNotice(`Transaction confirmed, but automatic recovery was blocked: ${assessment.reason} The lock remains in place.`);
          return;
        }
        actualOut = assessment.actualOut;
        const entryCostUsd = botState.position?.entryCostUsd ?? null;
        // Zustand persist writes the changed position and its txid marker in
        // one state update. The marker makes a retry after reload idempotent.
        botState.applyRecoveredExecution(unresolvedTxid, assessment.nextPosition);
        const qMeta = metaOf(b.quote || "WAX", snap);
        const bMeta = metaOf(b.base || "LEEF", snap);
        if (qMeta && bMeta) {
          const recSettle = recoveredFillPnlUsd({
            action: entry.action,
            actualOut,
            quoteUsd: usdPriceOf(qMeta.symbol, snap),
            entryCostUsd,
            strategy: b.strategy,
            transfers: result.transfers,
            account,
            quoteSymbol: qMeta.symbol,
            quoteContract: qMeta.contract,
            baseSymbol: bMeta.symbol,
            baseContract: bMeta.contract,
            snap,
          });
          if (recSettle.book) {
            const eqNow = botState.stats.equity[botState.stats.equity.length - 1]?.usd ?? botState.stats.startEquityUsd;
            botState.recordResult(recSettle.pnlUsd, eqNow + recSettle.pnlUsd, "live", {
              lpFeesUsd: recSettle.lpFeesUsd,
              platformFeeUsd: recSettle.platformFeeUsd,
            });
            if (b.strategy === "volume" && recSettle.volumeUsd > 0) {
              botState.recordVolume(recSettle.volumeUsd, recSettle.echoCostUsd);
            }
          }
        }
      }

      // Always settle through the journal transaction: it also collapses
      // exact duplicate rows while preserving any already-recorded outcome.
      const journalSaved = await settleUnknownExecution(unresolvedTxid, actualOut);
      if (!journalSaved) {
        if (liveExecutionOutcomeMatchesChain(matching, unresolvedTxid, actualOut)) {
          // Chain transfers and position state are already verified. A failed
          // audit write must not freeze the entire trader when saved identity
          // and any existing realized output still agree with the chain.
          markConfirmed(unresolvedTxid);
          const resumed = resumeBotAfterVerifiedSettlement(account);
          setRecoveryNotice(`The transaction and position are verified on-chain. The evidence journal write is still pending, but its saved execution records agree with the chain. Live trading is unlocked${resumed ? " and your previous bot session has resumed" : ""}; the audit row may need repair.`);
          return;
        }
        setRecoveryNotice("The journal could not be settled and its saved execution details do not safely match the confirmed chain outcome. The live capital lock remains in place for review.");
        return;
      }
      markConfirmed(unresolvedTxid); // clear the guard only after state + journal reconciliation
      const resumed = resumeBotAfterVerifiedSettlement(account);
      setRecoveryNotice(`Recovered from confirmed on-chain transfers. Bot position state and the evidence journal are reconciled; the live capital lock is released${resumed ? " and your previous bot session has resumed" : ""}. Historical P&L was not estimated.`);
    } catch (error) {
      setRecoveryNotice(error instanceof Error ? error.message : "Recovery inspection failed. The live capital lock remains in place.");
    } finally {
      setRecoveryBusy(false);
    }
  }

  function forceClear() {
    const cleared = forceClearLockWithJournal();
    setConfirmForceClear(false);
    if (!cleared) {
      setRecoveryNotice("There was no clearable lock to release.");
      return;
    }
    const resumed = resumeBotAfterVerifiedSettlement(cleared.account ?? account ?? "");
    setRecoveryNotice(`Live capital lock force-cleared (manual override recorded in the journal).${resumed ? " Your previous bot session has resumed." : " Start with a small test clip and verify its settlement."} If this transaction did execute, its fill was not booked — check waxblock.io.`);
  }

  const liveReady = mode === "live" && (hasSecret() || hasWalletSession());
  const liveBook = snap.source === "live";
  const warmup = Math.min(b.series.length, BOT_WARMUP_POINTS);

  const equityUsd = markPortfolioUsd(snap, balances).totalUsd;
  const liveClosedTrades = Math.max(0, Number(b.stats.liveClosedTrades) || 0);
  const liveWinRate = liveClosedTrades > 0 ? (Number(b.stats.liveWins) || 0) / liveClosedTrades : null;
  const liveRealizedUsd = Number(b.stats.liveRealizedUsd) || 0;
  const paperClosedTrades = Math.max(0, Number(b.stats.paperClosedTrades) || 0);
  const paperRealizedUsd = Number(b.stats.paperRealizedUsd) || 0;

  const syncSec = useTerminal((s) => clampSyncSec(s.syncSec ?? DEFAULT_SYNC_SEC));
  const flowGuardEnabled = useTerminal((s) => s.flowGuardEnabled);
  const setFlowGuardEnabled = useTerminal((s) => s.setFlowGuardEnabled);
  const aiControl = useTerminal((s) => s.aiControl);
  const previewNow = useNow(5_000);
  const previewFlowStates = useMemo(
    () => (flowGuardEnabled ? swapFlow.tracker.allStates(previewNow) : null),
    [flowGuardEnabled, previewNow],
  );
  const previewRisk = useMemo(
    () => ({ ...b.risk, maxQuoteAgeSec: Math.max(b.risk.maxQuoteAgeSec, syncSec + 15) }),
    [b.risk, syncSec],
  );
  const previewVolumeContext = useMemo(
    () =>
      buildBotVolumeContext({
        flowStates: previewFlowStates,
        echoCostUsd: b.stats.echoCostUsd,
        quoteWindowMs: previewRisk.maxQuoteAgeSec * 1000,
      }),
    [previewFlowStates, b.stats.echoCostUsd, previewRisk.maxQuoteAgeSec],
  );
  const previewRecentFailures = useMemo(
    () =>
      b.decisions.filter(
        (d) =>
          d.kind === "error" &&
          isEconomicFailureReason(d.reason) &&
          previewNow - Date.parse(d.t) < 600_000,
      ).length,
    [b.decisions, previewNow],
  );
  /**
   * Dry-run: use wall-clock freshness and the same volume flow/budget context
   * as the execution loop. Snapshot time made old books look fresh and omitted
   * the two gates that most often explain why Volume Maker sits out.
   */
  const preview = useMemo(
    () =>
      evaluateBot({
        now: previewNow,
        snap,
        series: b.series,
        running: true,
        strategy: b.strategy,
        goals: b.goals,
        risk: previewRisk,
        position: b.position,
        gridAnchor: b.gridAnchor,
        balances,
        cooldownUntil: b.cooldownUntil,
        tradesThisHour: b.tradesThisHour,
        sessionRealizedUsd: b.stats.realizedUsd,
        sessionStartEquityUsd: b.stats.startEquityUsd,
        recentFailures: previewRecentFailures,
        flow: previewVolumeContext.flow,
        flowStates: previewVolumeContext.flowStates,
        echoCostUsd: previewVolumeContext.echoCostUsd,
        consecutiveLosses: b.stats.consecutiveLosses ?? 0,
        quote: b.quote,
        base: b.base,
        growthTargets: b.growthTargets,
        growthMode: b.growthMode,
      }),
    [snap, previewNow, b, balances, previewRisk, previewVolumeContext, previewRecentFailures],
  );

  function onStart() {
    // A halted strategy must be resumed explicitly (banner below) — the
    // plain Start button never clears a retry-storm halt.
    if (b.strategyHalt) return;
    if (liveReady && !confirmLive) {
      setConfirmLive(true);
      return;
    }
    setConfirmLive(false);
    const start: Record<string, number> = {};
    for (const t of snapshotTargets(snap, balances, b.growthTargets)) start[t.symbol] = t.amount;
    b.snapshotGrowthStart(start);
    b.snapshotSessionStart(balances);
    b.start(equityUsd);
    void runBotOnce(snap);
  }

  function onForce(kind: "buy" | "sell") {
    if (liveReady && confirmForce !== kind) {
      setConfirmForce(kind);
      return;
    }
    setConfirmForce(null);
    setBusyForce(true);
    void runBotOnce(snap, { force: kind }).finally(() => setBusyForce(false));
  }

  const strat = STRATEGIES.find((s) => s.id === b.strategy)!;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="text-base font-medium tracking-tight">AI trading bot</h2>
          <p className="text-xs text-muted-foreground">
            Connect a wallet, pick a pair, set goals, hit start. The live Alcor
            book drives every clip — no simulated LEEF bag. Unsigned mode
            quotes only; live fills need a session key or wallet prompt.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={hasRecoveryLock ? "warn" : b.running ? (liveReady ? "leef" : "accent") : "plain"}>
            {hasRecoveryLock
              ? "Live · recovery locked"
              : b.running
                ? (liveReady ? "Live · running" : "Unsigned · running")
                : "Stopped"}
          </Badge>
          <Badge variant="plain">
            {b.stats.trades} executions · {b.stats.closedTrades} closed · {b.tradesThisHour}/{b.risk.maxTradesHour} this hour
          </Badge>
          <Badge variant={b.stats.realizedUsd >= 0 ? "leef" : "sell"}>
            {b.stats.realizedUsd >= 0 ? "+" : ""}
            {fmtUsd(b.stats.realizedUsd, 2)} session
          </Badge>
        </div>
      </div>

      {hasRecoveryLock && (
        <Card className="border-amber-500/40 bg-amber-500/5 p-3 sm:p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold">Live trade recovery · capital locked</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                {unresolvedTxid
                  ? `Transaction ${unresolvedTxid.slice(0, 12)}… is ${unresolvedPhase}. Inspect chain settlement before resuming.`
                  : "A signing attempt was interrupted before a transaction ID was saved. Check wallet activity before trading again."}
              </p>
              {!unresolvedTxid && canManuallyUnlockInterrupted && (
                <div className="mt-3 space-y-2 rounded-md border border-amber-500/30 bg-background/70 p-3">
                  <p className="text-xs font-medium">
                    Interrupted at {new Date(tradeStartedAt()).toLocaleString()}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Confirm this is the same account that was connected when signing was interrupted. Inspect its history from this time onward for any outgoing token transfer to swap.alcor or any trade you did not expect. Also make sure no Anchor/Cloud Wallet signing prompt is still pending.
                  </p>
                  {recoveryAccount && (
                    <a
                      className="inline-flex text-xs font-medium underline underline-offset-4"
                      href={`https://waxblock.io/account/${encodeURIComponent(recoveryAccount)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open {recoveryAccount} on WAX explorer
                    </a>
                  )}
                  {!confirmNoBroadcast ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!account || !recoveryAccountMatches}
                      onClick={() => setConfirmNoBroadcast(true)}
                    >
                      I checked: no transaction was submitted
                    </Button>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs text-amber-600">
                        This releases the live capital lock. Do not continue if a trade appears in history, indexing is incomplete, or you are unsure.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setConfirmNoBroadcast(false)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          onClick={() => {
                            const released = confirmInterruptedSigningNoBroadcast(recoveryAccount);
                            const resumed = released && resumeBotAfterVerifiedSettlement(recoveryAccount);
                            setConfirmNoBroadcast(false);
                            setRecoveryNotice(
                              released
                                ? resumed
                                  ? "Interrupted signing lock released after your account-history confirmation. Your previous bot session has resumed."
                                  : "Interrupted signing lock released after your account-history confirmation. Start with a small test clip and verify its settlement."
                                : "The lock could not be released. It remains in place for safety.",
                            );
                          }}
                        >
                          Confirm unlock
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {!unresolvedTxid && !canManuallyUnlockInterrupted && (
                <p className="mt-2 text-xs text-amber-600">
                  {interruptedAccount && interruptedAccount !== account
                    ? `This lock belongs to ${interruptedAccount}. Switch back to that account before checking history; the current account is not sufficient.`
                    : "Connect the original wallet account and inspect its history before recovery. A malformed lock record cannot be self-cleared; request a transaction-state review."}
                </p>
              )}
              {unresolvedTxid && (
                <a
                  className="mt-2 inline-flex text-xs font-medium underline underline-offset-4"
                  href={`https://waxblock.io/transaction/${encodeURIComponent(unresolvedTxid)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  View transaction on waxblock.io
                </a>
              )}
              {unresolvedTxid && (
                <p className="mt-2 break-all rounded border border-border/60 bg-background/70 p-2 font-mono text-[11px] text-muted-foreground select-all">
                  {unresolvedTxid}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {mode === "live" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setWalletMode("paper");
                      paperFaucet();
                      setConfirmLive(false);
                      setConfirmForce(null);
                    }}
                  >
                    Switch to paper mode · test Jev safely
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setWalletMode("live");
                      setConfirmLive(false);
                    }}
                  >
                    Return to live wallet mode
                  </Button>
                )}
                <span className="text-[11px] text-muted-foreground">
                  {mode === "live"
                    ? "Paper mode uses simulated balances and the live market book. Your live wallet session is preserved; the unresolved live lock remains in place."
                    : "Paper mode cannot sign or broadcast. Jev can still evaluate live-market candidates; the unresolved live transaction remains locked."}
                </span>
              </div>
            </div>
            {unresolvedTxid && (
              <Button type="button" size="sm" variant="outline" disabled={recoveryBusy || (!!interruptedAccount && interruptedAccount !== account)} onClick={() => void inspectPendingSettlement()}>
                {recoveryBusy ? <Loader2 className="mr-2 size-3.5 animate-spin" /> : <ScanSearch className="mr-2 size-3.5" />}
                Inspect & reconcile
              </Button>
            )}
          </div>
          <div className="mt-3 space-y-2 rounded-md border border-border/60 bg-background/70 p-3">
            <p className="text-xs text-muted-foreground">
              Indexers slow, rate-limited or disagreeing? Open the transaction{recoveryAccount ? ` or ${recoveryAccount}'s history` : ""} on waxblock.io. If no trade landed (or you accept the risk), you can force-clear this lock yourself.
            </p>
            {!confirmForceClear ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setConfirmForceClear(true)}>
                Force clear lock (I checked waxblock.io)
              </Button>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-amber-600">
                  This releases the live capital lock without indexer proof and is recorded as a manual override. If the transaction did execute, its fill will not be booked and the bot may trade on a stale position. Continue only if waxblock.io shows no trade for this signing attempt.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => setConfirmForceClear(false)}>
                    Cancel
                  </Button>
                  <Button type="button" size="sm" variant="destructive" onClick={forceClear}>
                    Yes, force clear lock
                  </Button>
                </div>
              </div>
            )}
          </div>
          {recoveryResult && (
            <div className="mt-3 rounded-md border border-border/60 bg-background/70 p-3">
              <div className="text-xs font-medium">
                {recoveryResult.status === "confirmed" ? "Confirmed transaction transfer evidence" : recoveryResult.status === "failed" ? "Failure independently confirmed" : "Transaction remains unresolved"}
              </div>
              {recoveryResult.status === "confirmed" && (
                <div className="mt-2 space-y-1">
                  {recoveryResult.transfers.map((transfer, index) => (
                    <div key={`${transfer.contract}-${index}`} className="flex flex-wrap justify-between gap-x-3 text-[11px] text-muted-foreground">
                      <span>{transfer.from} → {transfer.to} · {transfer.contract}</span>
                      <span className="font-mono">{transfer.quantity}</span>
                    </div>
                  ))}
                </div>
              )}
              {recoveryResult.status === "failed" && <p className="mt-1 text-[11px] text-muted-foreground">{recoveryResult.error}</p>}
              {recoveryNotice && <p className="mt-2 text-[11px] text-muted-foreground">{recoveryNotice}</p>}
              <p className="mt-2 text-[11px] text-muted-foreground">Recovery is read-only: it never retries or broadcasts. Confirmed chain transfers and an idempotently updated position release the trading lock when saved execution details agree with the chain. If the evidence journal write itself fails, trading can resume while audit repair remains pending; conflicting execution records stay locked for review.</p>
            </div>
          )}
        </Card>
      )}
      {!hasRecoveryLock && recoveryNotice && (
        <Card className="border-border/60 bg-background/70 p-3 sm:p-4">
          <p className="text-xs text-muted-foreground">{recoveryNotice}</p>
        </Card>
      )}

      <Card className="p-3 sm:p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium">Quick setup</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Choose a profit-first risk profile. All presets disable automatic volume-echo loss-taking (maxEchoLossPct 0%), enforce a ≥0.15% post-fee net edge floor, and auto-stop after 3 consecutive losing trades.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={b.running} onClick={() => {
              b.setRisk({
                ...DEFAULT_RISK,
                maxImpactPct: 1,
                cooldownSec: 60,
                maxTradesHour: 6,
                slippage: 0.4,
                minConfidence: 75,
                minEdgePct: 0.75,
                maxEchoLossPct: 0,
                maxQuoteAgeSec: 30,
                maxHops: 2,
                maxPoolSharePct: 2,
              });
              b.setGoals({ ...DEFAULT_GOALS, maxDrawdownPct: 8, maxDailyLossPct: 2 });
            }}>Conservative</Button>
            <Button type="button" size="sm" variant="outline" disabled={b.running} onClick={() => {
              b.setRisk({
                ...DEFAULT_RISK,
                maxImpactPct: 2,
                cooldownSec: 45,
                maxTradesHour: 10,
                slippage: 0.5,
                minConfidence: 70,
                minEdgePct: 0.6,
                maxEchoLossPct: 0,
                maxQuoteAgeSec: 35,
                maxHops: 3,
                maxPoolSharePct: 3,
              });
              b.setGoals(DEFAULT_GOALS);
            }}>Balanced</Button>
            <Button type="button" size="sm" variant="outline" disabled={b.running} onClick={() => {
              b.setRisk(DEFAULT_RISK);
              b.setGoals(DEFAULT_GOALS);
            }}>Standard</Button>
            <Button type="button" size="sm" variant="outline" disabled={b.running} onClick={() => {
              b.setRisk({ ...WAX_MICRO_ACTIVE_RISK });
              b.setGoals(DEFAULT_GOALS);
            }}>WAX Micro Active</Button>
            <Button type="button" size="sm" variant="outline" disabled={b.running} onClick={() => {
              b.setRisk({ ...WAX_HIGH_ACTIVITY_RISK });
              b.setGoals(DEFAULT_GOALS);
            }}>WAX High Activity</Button>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <span className="mr-1 text-xs font-medium text-muted-foreground">1-Click Profitable Presets</span>
          <Button type="button" size="sm" variant="secondary" disabled={b.running || liveGridFeePct == null} onClick={() => {
            if (liveGridFeePct == null) return;
            const p = buildFeeAwareGridPreset(liveGridFeePct, b.risk);
            b.setStrategy(p.strategy);
            b.setRisk(p.risk);
          }}>Fee-Aware Grid (≥2.5% step)</Button>
          <Button type="button" size="sm" variant="secondary" disabled={b.running} onClick={() => {
            const p = buildDipDcaPreset(b.risk);
            b.setStrategy(p.strategy);
            b.setRisk(p.risk);
          }}>Dip DCA (1-way)</Button>
          <Button type="button" size="sm" variant="outline" disabled={!farmPreview && liveFarmPreview == null} onClick={() => {
            setFarmPreview((prev) => (prev ? null : liveFarmPreview));
          }}>Farm-Boost LP Preview</Button>
        </div>
        {farmPreview && (
          <div className="mt-2 rounded-md border border-border/60 bg-background/70 p-2.5 text-xs text-muted-foreground">
            <div className="font-medium text-foreground">
              Farm-Boost LP Dry-Run Preview — {farmPreview.pair} (Pool #{farmPreview.poolId})
            </div>
            <div className="mt-1 grid gap-1 sm:grid-cols-3 font-mono text-[11px] tabular-nums">
              <div>Size: ${farmPreview.amountUsd.toFixed(0)} (50/50) · ±{farmPreview.rangePct}%</div>
              <div>Ticks: {farmPreview.tickLower} .. {farmPreview.tickUpper}</div>
              <div>Est. yield: ${farmPreview.expectedDailyUsd.toFixed(3)}/d (${farmPreview.expectedMonthlyUsd.toFixed(2)}/mo · {farmPreview.netAprPct.toFixed(1)}% APR)</div>
            </div>
            <div className="mt-1 text-[11px]">
              Worst-case entry fee + slippage: ${farmPreview.worstCaseEntryFeeUsd.toFixed(2)} ({farmPreview.worstCaseEntryFeePct.toFixed(2)}%) · est. breakeven {Number.isFinite(farmPreview.breakevenDays) ? `${farmPreview.breakevenDays.toFixed(1)}d` : "n/a"}.
              Yield uses this pool's live fee APR. Farm incentive APR is not in the snapshot, so it is not included.
            </div>
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <span className="mr-1 text-xs text-muted-foreground">Protection switches</span>
          <Button type="button" size="sm" variant={flowGuardEnabled ? "secondary" : "outline"} aria-pressed={flowGuardEnabled} onClick={() => setFlowGuardEnabled(!flowGuardEnabled)}>
            Swap-flow guard {flowGuardEnabled ? "ON" : "OFF"}
          </Button>
          <Button type="button" size="sm" variant={b.neftyVenue ? "secondary" : "outline"} aria-pressed={b.neftyVenue} onClick={() => b.setNeftyVenue(!b.neftyVenue)}>
            Nefty route {b.neftyVenue ? "ON" : "OFF"}
          </Button>
          <span className="text-[11px] text-subtle">Risk settings are locked while the bot is running.</span>
        </div>
      </Card>

      {b.strategyHalt && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-sell/40 bg-sell/10 px-3 py-2 text-xs text-sell">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
            <div>
              <p className="font-medium">
                Strategy halted — manual resume required
              </p>
              <p className="text-sell/80">
                {b.strategyHalt.strategy} · {b.strategyHalt.reason} ·{" "}
                {new Date(b.strategyHalt.at).toLocaleTimeString()} — repeated
                identical on-chain rejections risk a 24h account greylist, so
                the bot stopped itself.
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              b.resumeStrategy();
              onStart();
            }}
          >
            <RotateCcw className="size-3.5" />
            Resume strategy
          </Button>
        </div>
      )}
      {b.running && liveReady && (
        <div className="flex items-start gap-2 rounded-lg border border-sell/30 bg-sell/10 px-3 py-2 text-xs text-sell">
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
          Live bot is spending real tokens from {account} via swap.alcor on the
          WAX blockchain.{" "}
          {authType === "key"
            ? "The in-tab key signs automatically."
            : "Your wallet will ask you to sign each trade (Cloud Wallet can whitelist it)."}
          {" "}Stops and goals are on; you can stop anytime.
        </div>
      )}
      {!liveBook && (
        <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
          The Alcor book is stale — the bot holds until live data returns.
        </div>
      )}
      {b.strategy === "volume" && (
        <div className="flex items-start gap-2 rounded-lg border border-sell/40 bg-sell/10 px-3 py-2 text-xs text-sell">
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <strong>Volume Maker warning:</strong> Intentionally pays LP fees to print volume and is expected to lose money on every round-trip. Switch to <strong>Auto</strong> or <strong>Spread arb</strong> for profit-only trading.
          </span>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-5">
        {/* ------------------------------ left rail ------------------------------ */}
        <div className="flex min-w-0 flex-col gap-5 lg:col-span-2">
          <Card className="p-4 sm:p-5">
            <div className="mb-4 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium">Engine</h3>
                <p className="text-xs text-muted-foreground">{b.lastReason}</p>
              </div>
              <span className="relative flex size-2.5">
                <span
                  className={cn(
                    "absolute inline-flex h-full w-full rounded-full opacity-70",
                    b.running && "animate-ping bg-leef",
                  )}
                />
                <span
                  className={cn(
                    "relative inline-flex size-2.5 rounded-full",
                    b.running ? "bg-leef" : "bg-surface-3",
                  )}
                />
              </span>
            </div>

            {b.running ? (
              <Button variant="danger" className="h-12 w-full text-base" onClick={() => b.stop()}>
                <CircleStop className="size-4" />
                Stop the bot
              </Button>
            ) : (
              <Button
                variant="leef"
                className="h-12 w-full text-base"
                onClick={onStart}
                disabled={!liveBook || (liveReady && hasRecoveryLock)}
              >
                <CirclePlay className="size-4" />
                {confirmLive
                  ? "Real funds will trade — click again to start LIVE"
                  : `Start ${liveReady ? "live" : "unsigned"} bot`}
              </Button>
            )}
            {confirmLive && !b.running && (
              <p className="mt-2 text-xs text-sell">
                Live mode broadcasts real swaps from {account}. Goals and stops
                stay enforced. This cannot be undone per-trade.
              </p>
            )}
            {!liveReady && (
              <Button
                variant="outline"
                className="mt-2 w-full"
                onClick={() => setImportOpen(true)}
              >
                Connect wallet for live trading
              </Button>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-subtle">
              <span>
                {warmup}/{BOT_WARMUP_POINTS} prints for the engines
              </span>
              <CooldownCountdown until={b.cooldownUntil} />
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2">
              <div
                className="h-full bg-accent transition-all"
                style={{ width: `${(warmup / BOT_WARMUP_POINTS) * 100}%` }}
              />
            </div>

            <div className="mt-4 grid grid-cols-2 gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busyForce || !liveBook || (liveReady && hasRecoveryLock)}
                onClick={() => onForce("buy")}
              >
                {confirmForce === "buy" ? "Confirm live buy" : "Buy a clip now"}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busyForce || !b.position || (liveReady && hasRecoveryLock)}
                onClick={() => onForce("sell")}
              >
                {confirmForce === "sell" ? "Confirm live sell" : "Sell position now"}
              </Button>
            </div>
          </Card>

          <Card className="p-4 sm:p-5">
            <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
              <BrainCircuit className="size-4 text-accent" />
              Strategy
            </h3>
            <p className="mb-3 text-xs text-muted-foreground">
              {strat.detail}
            </p>
            <button
              type="button"
              disabled={b.running}
              onClick={() => b.setStrategy("auto")}
              className={cn(
                "mb-3 flex w-full items-center justify-between gap-3 rounded-xl border p-3 text-left transition-colors",
                b.strategy === "auto"
                  ? "border-leef/50 bg-leef/10"
                  : "border-border bg-background hover:border-leef/40",
                b.running && "opacity-60",
              )}
            >
              <span>
                <span className="block text-sm font-semibold">Auto · recommended starting mode</span>
                <span className="block text-xs text-muted-foreground">
                  The engine ranks eligible strategy candidates using live costs, route quality and risk gates
                </span>
              </span>
              <Badge variant={b.strategy === "auto" ? "leef" : "plain"}>
                {b.strategy === "auto" ? "Active" : "Select"}
              </Badge>
            </button>
            <details className="rounded-lg border border-border px-3 py-2">
              <summary className="cursor-pointer text-sm font-medium text-muted-foreground">
                Specialist strategies ({STRATEGIES.length - 1})
              </summary>
              <div className="mt-3 flex flex-col gap-2">
                {STRATEGIES.filter((strategy) => strategy.id !== "auto").map((s) => {
                  const on = s.id === b.strategy;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={b.running}
                      onClick={() => b.setStrategy(s.id)}
                      className={cn(
                        "flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors",
                        on
                          ? "border-accent/40 bg-accent/10"
                          : "border-border bg-background text-muted-foreground hover:text-foreground",
                        b.running && "opacity-60",
                      )}
                    >
                      <span>
                        <span className={cn("block text-sm", on && "text-foreground")}>
                          {s.name}
                        </span>
                        <span className="block text-xs text-subtle">{s.tagline}</span>
                      </span>
                      <span className="hidden min-[420px]:inline-flex">
                        <Badge variant={on ? "accent" : "plain"}>{s.bestFor}</Badge>
                      </span>
                    </button>
                  );
                })}
              </div>
            </details>
          </Card>

          <details className="rounded-xl border border-border p-3">
            <summary className="cursor-pointer text-sm font-semibold">
              Goals, pair guidance and risk settings
            </summary>
            <div className="mt-4 flex flex-col gap-5">
              {b.strategy !== "unleashed" && <GoalsCard />}
              {b.strategy !== "unleashed" && b.strategy !== "growth" && <AdvisorCard snap={snap} />}
              {b.strategy === "growth" && <TreasureCard snap={snap} />}
              <RiskCard strategy={b.strategy} snap={snap} />
            </div>
          </details>
        </div>

        {/* ------------------------------ right rail ------------------------------ */}
        <div className="flex min-w-0 flex-col gap-5 lg:col-span-3">
          <Card className="border-accent/30 bg-accent/5 p-4 sm:p-5">
            <div className="flex items-center justify-between gap-2 text-xs font-medium uppercase tracking-wider text-accent">
              <span>Next evaluation · {strat.name}</span>
              <RegimeBadge snap={snap} />
            </div>
            <p className="mt-1 text-sm">
              {preview.kind === "buy" && (
                <>
                  <Crosshair className="mr-1 inline size-3.5 text-leef" />
                  Would buy with {fmtNum(preview.amountIn)} {b.quote} on {preview.route.label} ·{" "}
                  {fmtNum(preview.route.amountOut, { compact: true })} {b.base} · impact{" "}
                  {(preview.route.priceImpact * 100).toFixed(2)}%
                </>
              )}
              {preview.kind === "sell" && (
                <>
                  <Crosshair className="mr-1 inline size-3.5 text-sell" />
                  Would sell {fmtNum(preview.amountLeef, { compact: true })} {b.base} on{" "}
                  {preview.route.label} ·                   {fmtNum(preview.route.amountOut, { digits: 2 })} {b.quote}
                </>
              )}
              {preview.kind === "arb" && (
                <>
                  <Crosshair className="mr-1 inline size-3.5 text-wax" />
                  Would arb #{preview.plan.buyPool.id} → #{preview.plan.sellPool.id} ·{" "}
                  {fmtNum(preview.plan.quoteIn)} {preview.plan.quoteToken.symbol} in, est {fmtNum(preview.plan.quoteOut, { digits: 3 })} out
                </>
              )}
              {preview.kind === "swap" && (
                <>
                  <Crosshair className="mr-1 inline size-3.5 text-accent" />
                  Would swap {fmtNum(preview.amountIn, { compact: true })} {preview.tokenIn} →{" "}
                  {preview.tokenOut} on {preview.route.label}
                </>
              )}
              {(preview.kind === "hold" || preview.kind === "stop") && b.strategy !== "growth" && (
                <span className="text-muted-foreground">{preview.reason}</span>
              )}
              {(preview.kind === "hold" || preview.kind === "stop") && b.strategy === "growth" && (
                <span className="text-muted-foreground">HOLD — market is not offering enough target growth.</span>
              )}
            </p>
            {b.strategy === "growth" ? (
              <ul className="mt-2 space-y-0.5 text-xs text-subtle">
                {preview.reason.split(" · ").map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-xs text-subtle">{preview.reason}</p>
            )}
            {aiControl === "control" &&
              (preview.kind === "buy" || preview.kind === "swap" || preview.kind === "arb") && (
                <p className="mt-1 text-xs text-warn">
                  Jev CONTROL is active: this candidate still needs a fresh approval for its exact route and size before execution.
                </p>
              )}
          </Card>

          {b.strategy === "growth" && <GrowthPnlCards snap={snap} />}

          {b.strategy !== "growth" && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Card className="stat-card p-4">
              <div className="text-xs uppercase tracking-wider text-subtle">Position</div>
              {b.position ? (
                <>
                  <div className="mt-1 font-mono text-lg tabular-nums text-leef">
                    {fmtNum(b.position.amountLeef, { compact: true })} LEEF
                  </div>
                  <PositionPnl snap={snap} />
                </>
              ) : (
                <HoldingsPosition snap={snap} />
              )}
            </Card>
            <Card className="p-4">
              <div className="text-xs uppercase tracking-wider text-subtle">Net P&L (after LP fees & slippage)</div>
              <div
                className={cn(
                  "mt-1 font-mono text-lg tabular-nums",
                  liveRealizedUsd >= 0 ? "text-buy" : "text-sell",
                )}
              >
                {liveRealizedUsd >= 0 ? "+" : ""}
                {fmtUsd(liveRealizedUsd, 2)}
              </div>
              <div className="text-xs text-muted-foreground">
                {liveWinRate == null ? "No settled live outcomes yet" : `win rate ${(liveWinRate * 100).toFixed(0)}%`} · {liveClosedTrades} closed
                {" · "}loss streak {b.stats.consecutiveLosses ?? 0}/{b.goals.maxConsecutiveLosses ?? 3}
              </div>
              <div className="mt-1.5 grid grid-cols-3 gap-1 border-t border-border/50 pt-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                <div>Gross: {(b.stats.grossRealizedUsd ?? b.stats.realizedUsd) >= 0 ? "+" : ""}{fmtUsd(b.stats.grossRealizedUsd ?? b.stats.realizedUsd, 3)}</div>
                <div>LP fees: -{fmtUsd(b.stats.estLpFeesUsd ?? 0, 3)}</div>
                <div>Plat: -{fmtUsd(b.stats.estPlatformFeesUsd ?? 0, 4)}</div>
              </div>
              <div className="mt-1 text-xs text-muted-foreground">
                Paper: {paperRealizedUsd >= 0 ? "+" : ""}{fmtUsd(paperRealizedUsd, 2)} · {paperClosedTrades} closed
              </div>
            </Card>
            <Card className="p-4">
              <div className="text-xs uppercase tracking-wider text-subtle">
                {b.strategy === "volume" || (b.strategy === "unleashed" && b.stats.volumeUsd > 0)
                  ? "Volume made"
                  : "Equity"}
              </div>
              {b.strategy === "volume" || (b.strategy === "unleashed" && b.stats.volumeUsd > 0) ? (
                <>
                  <div className="mt-1 font-mono text-lg tabular-nums text-wax">
                    {fmtUsd(b.stats.volumeUsd, 2)}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {b.strategy === "volume" ? "echo" : "tape"} cost {fmtUsd(b.stats.echoCostUsd, 2)}
                    {b.stats.volumeUsd > 0
                      ? ` · ${((b.stats.echoCostUsd / b.stats.volumeUsd) * 100).toFixed(2)}¢/$`
                      : ""}
                    {" · "}
                    {b.stats.trades} clips · {fmtUsd(equityUsd, 2)}
                  </div>
                </>
              ) : (
                <>
                  <div className="mt-1 font-mono text-lg tabular-nums">{fmtUsd(equityUsd, 2)}</div>
                  <div className="text-xs text-muted-foreground">
                    start {fmtUsd(b.stats.startEquityUsd, 2)}
                  </div>
                </>
              )}
            </Card>
          </div>
          )}

          {b.strategy !== "growth" && b.stats.equity.length > 1 && (
            <Card className="p-4 sm:p-5">
              <h3 className="mb-3 text-sm font-medium">Session equity</h3>
              <ChartFrame className="h-28">
                  <AreaChart data={b.stats.equity} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="eqFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--color-leef)" stopOpacity={0.25} />
                        <stop offset="100%" stopColor="var(--color-leef)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <YAxis
                      domain={["auto", "auto"]}
                      hide
                    />
                    <Area
                      type="monotone"
                      dataKey="usd"
                      stroke="var(--color-leef)"
                      fill="url(#eqFill)"
                      strokeWidth={2}
                      dot={false}
                      isAnimationActive={false}
                    />
                  </AreaChart>
              </ChartFrame>
            </Card>
          )}

          {b.strategy !== "growth" && <StrategyPnlChart />}

          <Card className="p-4 sm:p-5">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">Decision log</h3>
                <p className="text-xs text-muted-foreground">
                  What the engines saw and did on each 30s pull.
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => b.resetSession(equityUsd)}
              >
                <RotateCcw className="size-3.5" />
                Reset session
              </Button>
            </div>
            {b.decisions.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">
                Nothing yet — start the bot and the reasoning shows up here.
              </p>
            ) : (
              <div className="flex max-h-96 flex-col gap-2 overflow-y-auto pr-1">
                {b.decisions.map((d) => (
                  <div
                    key={d.id}
                    className="rounded-lg border border-border bg-background px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-muted-foreground">
                        {new Date(d.t).toISOString().slice(11, 19)} UTC
                      </span>
                      <span className="flex items-center gap-2">
                        {d.pnlUsd != null && (
                          <span
                            className={cn(
                              "font-mono tabular-nums",
                              d.pnlUsd >= 0 ? "text-buy" : "text-sell",
                            )}
                          >
                            {d.pnlUsd >= 0 ? "+" : ""}
                            {fmtUsd(d.pnlUsd, 2)}
                          </span>
                        )}
                        <Badge variant={KIND_VARIANT[d.kind]}>
                          {d.mode} · {d.kind}
                        </Badge>
                      </span>
                    </div>
                    <div className="mt-1 text-muted-foreground">{d.reason}</div>
                    {d.txid && (
                      <a
                        className="mt-0.5 block font-mono text-accent hover:underline"
                        href={`https://waxblock.io/transaction/${d.txid}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        tx {d.txid.slice(0, 14)}…
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

/**
 * Swap-style strategies (volume / unleashed) never open a tracked
 * pair position — the card must not say "Flat" while the wallet is filling.
 * Show the base token's real wallet balance and its change this session.
 */
function HoldingsPosition({ snap }: { snap: LeefSnapshot }) {
  const base = useBot((s) => s.base) || "LEEF";
  const start = useBot((s) => s.sessionStartBalances);
  const running = useBot((s) => s.running);
  const balances = useWallet((s) => s.balances());
  const now = balanceForIdentifier(balances, snap.universe, base);
  const px = usdPriceOf(base, snap);
  const startAmount = start[base] ?? balanceForIdentifier(start, snap.universe, base);
  const delta = running && startAmount > 0 ? now - startAmount : null;
  const usdNow = now * (px || 0);
  return (
    <>
      <div className="mt-1 font-mono text-lg tabular-nums text-leef">
        {fmtNum(now, { compact: true })} {base}
      </div>
      <div className="font-mono text-xs tabular-nums text-muted-foreground">
        {fmtUsd(usdNow)}
        {delta != null && (
          <span className={delta >= 0 ? " text-buy" : " text-sell"}>
            {" "}
            {delta >= 0 ? "+" : ""}
            {fmtNum(delta, { compact: true })} {base}
            {px > 0 ? ` (${fmtUsd(delta * px)})` : ""} this session
          </span>
        )}
      </div>
      <div className="text-xs text-subtle">Holdings · swap strategies don't open pair positions</div>
    </>
  );
}

/** Ticking "next trade in Ns" countdown, isolated so only this span re-renders. */
function CooldownCountdown({ until }: { until: number }) {
  const now = useNow();
  const coolLeft = Math.max(0, Math.ceil((until - now) / 1000));
  if (coolLeft <= 0) return null;
  return <span>Next trade in {coolLeft}s</span>;
}

function RegimeBadge({ snap }: { snap: LeefSnapshot }) {
  const series = useBot((s) => s.series);
  const decisions = useBot((s) => s.decisions);
  const risk = useBot((s) => s.risk);
  const now = useNow(5000);
  const r = classifyRegime({
    series,
    poolPricesUsd: snap.pools.map((p) => p.usdPerLeef ?? 0).filter((v) => v > 0),
  });
  const danger = dangerScore({
    quoteAgeMs: Math.max(0, now - Date.parse(snap.fetchedAt)),
    maxQuoteAgeMs: Math.max(15, risk.maxQuoteAgeSec) * 1000,
    volPct: r.volPct,
    dislocationPct: r.dislocationPct,
    liquidityUsd: Math.max(0, ...snap.pools.map((p) => p.tvlUsd)),
    recentFailures: decisions.filter(
      (d) => d.kind === "error" && isEconomicFailureReason(d.reason) && now - Date.parse(d.t) < 600_000,
    ).length,
  });
  const tone =
    r.regime === "trend_down" || r.regime === "high_vol"
      ? "border-sell/40 text-sell"
      : r.regime === "dislocation"
        ? "border-warn/40 text-warn"
        : "border-leef/40 text-leef";
  const dangerTone =
    danger.band === "hold" || danger.band === "selective"
      ? "border-sell/40 text-sell"
      : danger.band === "reduced" || danger.band === "cautious"
        ? "border-warn/40 text-warn"
        : "border-border text-subtle";
  return (
    <span className="flex items-center gap-1.5">
      {r.regime !== "unknown" && (
        <span
          className={cn("rounded-full border px-2 py-0.5 font-mono normal-case tracking-normal", tone)}
          title={r.explain.join("\n")}
        >
          {r.regime}
        </span>
      )}
      <span
        className={cn("rounded-full border px-2 py-0.5 font-mono normal-case tracking-normal", dangerTone)}
        title={danger.explain.join("\n")}
      >
        danger {danger.score}
      </span>
    </span>
  );
}

function PositionPnl({ snap }: { snap: LeefSnapshot }) {
  const position = useBot((s) => s.position);
  const now = useNow(10_000);
  if (!position) return null;
  const pnlPct = (snap.leefUsd / position.entryUsd - 1) * 100;
  const valueUsd = position.amountLeef * snap.leefUsd;
  const pnlUsd = valueUsd - position.entryCostUsd;
  const heldMin = Math.max(0, Math.round((now - position.since) / 60_000));
  return (
    <>
      <div
        className={cn(
          "font-mono text-xs tabular-nums",
          pnlPct >= 0 ? "text-buy" : "text-sell",
        )}
      >
        {pnlPct >= 0 ? "+" : ""}
        {pnlPct.toFixed(2)}% · {pnlUsd >= 0 ? "+" : ""}
        {fmtUsd(pnlUsd, 2)}
      </div>
      <div className="mt-3 border-t border-border pt-2 font-mono text-xs text-subtle">
        entry ${(position.entryUsd * 1e6).toFixed(4)}/1M · {heldMin}m · {position.mode}
      </div>
    </>
  );
}

function AdvisorCard({ snap }: { snap: LeefSnapshot }) {
  const base = useBot((s) => s.base);
  const setBase = useBot((s) => s.setBase);
  const quote = useBot((s) => s.quote);
  const setQuote = useBot((s) => s.setQuote);
  const focus = useBot((s) => s.focus);
  const setFocus = useBot((s) => s.setFocus);
  const strategy = useBot((s) => s.strategy);
  const setRisk = useBot((s) => s.setRisk);
  const running = useBot((s) => s.running);
  const balances = useWallet((s) => s.balances());
  const cpuPct = useWallet((s) => s.cpuPct);
  const netPct = useWallet((s) => s.netPct);
  const ramPct = useWallet((s) => s.ramPct);
  const [scan, setScan] = useState<AdvisorSuggestion | null>(null);

  const bases = listBaseTokens(snap);
  const quotes = listQuoteTokens(snap, base);
  const focusChoices = [...new Set([...FOCUS_PRESETS, ...quotes, ...bases])];

  function runScan() {
    const pair = suggestPair(snap, balances, focus);
    setBase(pair.base);
    setQuote(pair.quote);
    setScan(
      suggestBotSettings({
        snap,
        balances,
        base: pair.base,
        quote: pair.quote,
        focus,
        strategy,
        cpuPct,
        netPct,
        ramPct,
      }),
    );
  }

  function applyScan() {
    if (!scan) return;
    setBase(scan.base);
    setQuote(scan.quote);
    setRisk(scan.risk);
    setScan(null);
  }

  function toggleFocus(sym: string) {
    if (focus.includes(sym)) setFocus(focus.filter((x) => x !== sym));
    else setFocus([...focus, sym]);
    setScan(null);
  }

  return (
    <Card className="p-4 sm:p-5">
      <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
        <ScanSearch className="size-4 text-accent" />
        Pair & wallet scan
      </h3>
      <p className="mb-3 text-xs text-muted-foreground">
        Any pair on any book — WAX/TLM, LEEF/USDC, TACO/WUF, whatever exists.
        LEEF is the default beneficiary (routes through it win near-ties; the
        volume engine prefers it when costs allow), never a requirement and
        never at a loss. Scan sizes from this wallet and CPU/NET/RAM. You apply.
      </p>
      <div className="mb-3 grid grid-cols-2 gap-2">
        <TokenSearch
          label="Base — any token"
          value={base}
          options={bases}
          disabled={running}
          onChange={(v) => {
            setBase(v);
            setScan(null);
          }}
        />
        <TokenSearch
          label="Quote — any token"
          value={quote}
          options={quotes}
          disabled={running}
          onChange={(v) => {
            setQuote(v);
            setScan(null);
          }}
        />
      </div>
      <p className="mb-1 text-xs text-muted-foreground">Focus tokens (scan bias)</p>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {focusChoices.slice(0, 12).map((sym) => {
          const on = focus.includes(sym);
          return (
            <button
              key={sym}
              type="button"
              disabled={running}
              onClick={() => toggleFocus(sym)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs",
                on ? "border-accent/50 bg-accent/15 text-foreground" : "border-border text-muted-foreground",
              )}
            >
              {sym}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={runScan} disabled={running}>
          Scan wallet & market
        </Button>
        {scan && (
          <Button type="button" variant="leef" size="sm" onClick={applyScan} disabled={running}>
            Apply {scan.base}/{scan.quote} + sizes
          </Button>
        )}
      </div>
      {scan && (
        <div className="mt-3 space-y-1.5 text-xs">
          {scan.why.map((w) => (
            <p key={w.label}>
              <span className="text-muted-foreground">{w.label}: </span>
              {w.detail}
            </p>
          ))}
          <p className="text-subtle">
            Suggested cooldown {scan.risk.cooldownSec}s · {scan.risk.maxTradesHour}/hour · impact{" "}
            {scan.risk.maxImpactPct}%
          </p>
          {scan.warnings.map((w) => (
            <p key={w} className="text-warn">
              {w}
            </p>
          ))}
        </div>
      )}
    </Card>
  );
}

function GoalsCard() {
  const goals = useBot((s) => s.goals);
  const setGoals = useBot((s) => s.setGoals);
  return (
    <Card className="p-4 sm:p-5">
      <h3 className="mb-1 text-sm font-medium">Goals &amp; guards</h3>
      <p className="mb-4 text-xs text-muted-foreground">
        Enforced on every position, any strategy. 0 disables a session guard (unsafe).
      </p>
      <div className="grid grid-cols-2 gap-3">
        <NumField
          label="Take-profit"
          suffix="%"
          value={goals.takeProfitPct}
          min={0}
          max={100}
          step={0.5}
          onChange={(takeProfitPct) => setGoals({ takeProfitPct })}
        />
        <NumField
          label="Stop-loss"
          suffix="%"
          value={goals.stopLossPct}
          min={0}
          max={100}
          step={0.5}
          onChange={(stopLossPct) => setGoals({ stopLossPct })}
        />
        <NumField
          label="Trailing stop"
          suffix="%"
          value={goals.trailingPct}
          min={0}
          max={50}
          step={0.5}
          onChange={(trailingPct) => setGoals({ trailingPct })}
        />
        <NumField
          label="Session goal"
          suffix="$"
          value={goals.sessionGoalUsd}
          min={0}
          max={10000}
          step={1}
          onChange={(sessionGoalUsd) => setGoals({ sessionGoalUsd })}
        />
        <NumField
          label="Max drawdown"
          suffix="%"
          value={goals.maxDrawdownPct}
          min={0}
          max={90}
          step={1}
          onChange={(maxDrawdownPct) => setGoals({ maxDrawdownPct })}
        />
        <NumField
          label="Session loss stop (0 = use %)"
          suffix="$"
          value={goals.maxSessionLossUsd}
          min={0}
          max={100000}
          step={1}
          onChange={(maxSessionLossUsd) => setGoals({ maxSessionLossUsd })}
        />
        <NumField
          label="Session loss stop"
          suffix="%"
          value={goals.maxDailyLossPct}
          min={0}
          max={50}
          step={0.5}
          onChange={(maxDailyLossPct) => setGoals({ maxDailyLossPct })}
        />
      </div>
      {(goals.maxDrawdownPct === 0 ||
        (goals.maxSessionLossUsd === 0 && goals.maxDailyLossPct === 0)) && (
        <p className="mt-3 rounded-md border border-sell/40 bg-sell/10 px-2 py-1 text-xs text-sell">
          {goals.maxDrawdownPct === 0 ? "Drawdown stop is OFF. " : ""}
          {goals.maxSessionLossUsd === 0 && goals.maxDailyLossPct === 0
            ? "Session loss stop is OFF. "
            : ""}
          Unsafe: nothing stops the bot on losses.
        </p>
      )}
    </Card>
  );
}

function GrowthPnlCards({ snap }: { snap: LeefSnapshot }) {
  const targets = useBot((s) => s.growthTargets);
  const start = useBot((s) => s.growthStart);
  const balances = useWallet((s) => s.balances());
  const rows = targetUnitPnl(snap, balances, targets, start);
  const equityUsd = markPortfolioUsd(snap, balances).totalUsd;
  const startEq = useBot((s) => s.stats.startEquityUsd);
  const liveClosedTrades = Math.max(0, Number(useBot((s) => s.stats.liveClosedTrades)) || 0);
  const liveWins = Math.max(0, Number(useBot((s) => s.stats.liveWins)) || 0);
  const liveRealizedUsd = Number(useBot((s) => s.stats.liveRealizedUsd)) || 0;
  const paperClosedTrades = Math.max(0, Number(useBot((s) => s.stats.paperClosedTrades)) || 0);
  const paperWins = Math.max(0, Number(useBot((s) => s.stats.paperWins)) || 0);
  const paperRealizedUsd = Number(useBot((s) => s.stats.paperRealizedUsd)) || 0;
  const liveWinRate = liveClosedTrades > 0 ? liveWins / liveClosedTrades : null;
  const paperWinRate = paperClosedTrades > 0 ? paperWins / paperClosedTrades : null;
  const valueDelta = equityUsd - startEq;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {rows.map((r) => (
        <Card key={r.symbol} className="stat-card p-4">
          <div className="text-xs uppercase tracking-wider text-subtle">{r.symbol} growth</div>
          <div className={cn("mt-1 font-mono text-lg tabular-nums", r.delta >= 0 ? "text-leef" : "text-sell")}>
            {r.delta >= 0 ? "+" : ""}
            {fmtNum(r.delta, { compact: true })}
          </div>
          <div className="text-xs text-muted-foreground">
            {fmtNum(r.now, { compact: true })} now · {fmtUsd(r.usdNow)} · {r.weight.toFixed(0)}% mix
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-leef"
              style={{ width: `${Math.min(100, Math.max(4, r.weight))}%` }}
            />
          </div>
        </Card>
      ))}
      <Card className="p-4">
        <div className="text-xs uppercase tracking-wider text-subtle">Wallet value change</div>
        <div className={cn("mt-1 font-mono text-lg tabular-nums", valueDelta >= 0 ? "text-buy" : "text-sell")}>
          {valueDelta >= 0 ? "+" : ""}
          {fmtUsd(valueDelta, 2)}
        </div>
        <div className="text-xs text-muted-foreground">
          {fmtUsd(equityUsd, 2)} current wallet value · marked change includes unrealized exposure
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          Live: {liveRealizedUsd >= 0 ? "+" : ""}{fmtUsd(liveRealizedUsd, 2)} · {liveWinRate == null ? "no settled outcomes" : `${(liveWinRate * 100).toFixed(0)}% wins`} · {liveClosedTrades} closed
        </div>
        <div className="text-xs text-muted-foreground">
          Paper: {paperRealizedUsd >= 0 ? "+" : ""}{fmtUsd(paperRealizedUsd, 2)} · {paperWinRate == null ? "no settled outcomes" : `${(paperWinRate * 100).toFixed(0)}% wins`} · {paperClosedTrades} closed
        </div>
      </Card>
    </div>
  );
}

/**
 * Module-level so timing (Date.now) and journaling live outside render scope.
 * Advisory only: returns a ranked mix for a human to apply — never trades.
 */
async function requestGrowthMix(args: {
  snap: LeefSnapshot;
  candidates: string[];
  currentTargets: { symbol: string; weight: number }[];
  balances: ReturnType<ReturnType<typeof useWallet.getState>["balances"]>;
  aiGatewayUrl: string;
}): Promise<{ pick: ReturnType<typeof extractGrowthTargets>; note: string | null }> {
  const { snap, candidates, currentTargets, balances, aiGatewayUrl } = args;
  const t0 = Date.now();
  try {
    const candData = candidates.map((symbol) => {
      const u = snap.universe.find((t) => t.symbol === symbol);
      return {
        symbol,
        tvlUsd: Math.round(u?.tvlUsd ?? 0),
        volume24Usd: Math.round(u?.volume24Usd ?? 0),
        usdPrice: u?.usdPrice ?? null,
        trusted: u?.alcorTrusted ?? false,
        scam: u?.alcorScam ?? false,
      };
    });
    const res = await aiTask(
      "strategy_analysis",
      {
        mode: "growth_target_selection",
        instruction:
          "Pick 1-5 tokens from `candidates` to ACCUMULATE over the coming weeks (a treasure mix). " +
          "Prefer liquid, venue-trusted tokens; exclude scam-flagged ones; LEEF may be included when sensible. " +
          "Reply in JSON including a `targets` array of {symbol, weight} whose weights sum to 100, plus a short `reason`.",
        currentTargets,
        walletUsd: Math.round(markPortfolioUsd(snap, balances).totalUsd * 100) / 100,
        candidates: candData,
      },
      { url: aiGatewayUrl },
    );
    journal({
      kind: "ai",
      reason: `growth_target_selection: ok · ${res.raw.slice(0, 160)}`,
      latencyMs: Date.now() - t0,
    });
    const pick = extractGrowthTargets(res.content, candidates);
    if (!pick) {
      return {
        pick: null,
        note: "The analyst answered, but no usable token mix was found in its reply. Try again or pick manually.",
      };
    }
    const reason = (res.content as { reason?: unknown })?.reason;
    return { pick, note: typeof reason === "string" ? reason.slice(0, 240) : null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "AI call failed";
    journal({ kind: "ai", reason: `growth_target_selection: failed · ${msg}`, latencyMs: Date.now() - t0 });
    return { pick: null, note: msg };
  }
}

function TreasureCard({ snap }: { snap: LeefSnapshot }) {
  const targets = useBot((s) => s.growthTargets);
  const mode = useBot((s) => s.growthMode);
  const start = useBot((s) => s.growthStart);
  const setTargets = useBot((s) => s.setGrowthTargets);
  const setMode = useBot((s) => s.setGrowthMode);
  const running = useBot((s) => s.running);
  const balances = useWallet((s) => s.balances());
  const now = snapshotTargets(snap, balances, targets);
  const choices = listTreasureTokens(snap);
  const activeMode = GROWTH_MODES.find((m) => m.id === mode) ?? GROWTH_MODES[1]!;
  const aiEnabled = useTerminal((s) => s.aiEnabled);
  const aiGatewayUrl = useTerminal((s) => s.aiGatewayUrl);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiPick, setAiPick] = useState<{ symbol: string; weight: number }[] | null>(null);
  const [aiNote, setAiNote] = useState<string | null>(null);

  /**
   * AI-assisted treasure mix: the analyst RANKS candidates from liquid
   * universe tokens; a human applies the mix. The growth engine then trades
   * it through the same deterministic gates as everything else — the AI
   * never touches the trade path.
   */
  async function askAiForMix() {
    if (aiBusy || !aiEnabled) return;
    setAiBusy(true);
    setAiPick(null);
    setAiNote(null);
    try {
      const { pick, note } = await requestGrowthMix({
        snap,
        candidates: choices.slice(0, 24),
        currentTargets: targets,
        balances,
        aiGatewayUrl,
      });
      setAiPick(pick);
      setAiNote(note);
    } finally {
      setAiBusy(false);
    }
  }

  function setSlot(i: number, symbol: string) {
    const next = targets.map((t, j) => (j === i ? { ...t, symbol } : t));
    setTargets(next);
  }
  function setWeight(i: number, weight: number) {
    const next = targets.map((t, j) => (j === i ? { ...t, weight } : t));
    setTargets(next);
  }
  function addSlot() {
    if (targets.length >= 5) return;
    const used = new Set(targets.map((t) => t.symbol));
    const extra = choices.find((c) => !used.has(c)) ?? "LEEF";
    setTargets([...targets, { symbol: extra, weight: 10 }]);
  }
  function removeSlot(i: number) {
    if (targets.length <= 1) return;
    setTargets(targets.filter((_, j) => j !== i));
  }

  const walletUsd = markPortfolioUsd(snap, balances).totalUsd;
  const targetUsd = now.reduce((s, n) => s + n.usd, 0);
  const workingUsd = Math.max(0, walletUsd - targetUsd);

  return (
    <Card className="p-4 sm:p-5">
      <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
        <BrainCircuit className="size-4 text-leef" />
        Treasure
      </h3>
      <p className="mb-3 text-xs text-muted-foreground">
        Name 1–5 assets to grow. Token count is the objective; economic value
        is a constraint. The bot never promises growth — it seeks positive
        expected target growth and HOLDs when the book does not offer it.
      </p>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {GROWTH_MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            disabled={running}
            onClick={() => setMode(m.id)}
            className={cn(
              "rounded-full border px-2.5 py-1 text-xs",
              mode === m.id
                ? "border-accent/50 bg-accent/15 text-foreground"
                : "border-border text-muted-foreground",
            )}
          >
            {m.label}
            <span className="ml-1 text-subtle">{m.hint}</span>
          </button>
        ))}
      </div>
      <p className="mb-3 text-xs text-subtle">{activeMode.detail}</p>
      <div className="space-y-2">
        {targets.map((t, i) => {
          const live = now.find((n) => n.symbol === t.symbol);
          const opened = start[t.symbol];
          const delta = live && opened != null ? live.amount - opened : null;
          const share = live ? live.sharePct : 0;
          return (
            <div key={`${t.symbol}-${i}`} className="rounded-md border border-border p-2">
              <div className="flex items-center gap-2">
                <select
                  className="h-8 flex-1 rounded-md border border-border bg-background px-2 font-mono text-xs"
                  value={t.symbol}
                  disabled={running}
                  onChange={(e) => setSlot(i, e.target.value)}
                >
                  {choices.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <Input
                  type="number"
                  className="h-8 w-16 font-mono text-xs"
                  value={Math.round(t.weight)}
                  min={1}
                  max={100}
                  disabled={running}
                  onChange={(e) => setWeight(i, Number(e.target.value) || 0)}
                />
                <span className="text-xs text-subtle">%</span>
                {targets.length > 1 && (
                  <button
                    type="button"
                    disabled={running}
                    className="text-xs text-muted-foreground hover:text-sell"
                    onClick={() => removeSlot(i)}
                  >
                    ×
                  </button>
                )}
              </div>
              <div className="mt-1 font-mono text-xs text-muted-foreground">
                {live ? `${fmtNum(live.amount, { compact: true })} · ${fmtUsd(live.usd)}` : "—"}
                {delta != null && (
                  <span className={delta >= 0 ? " text-leef" : " text-sell"}>
                    {" "}
                    {delta >= 0 ? "+" : ""}
                    {fmtNum(delta, { compact: true })}
                  </span>
                )}
                {live && (
                  <span className="text-subtle">
                    {" "}
                    · wallet {share.toFixed(0)}% vs {t.weight.toFixed(0)}%
                    {live.gapPct > 1 ? " under" : live.gapPct < -1 ? " over" : ""}
                  </span>
                )}
              </div>
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-accent/80"
                  style={{ width: `${Math.min(100, Math.max(2, share))}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {targets.length < 5 && (
          <Button variant="outline" size="sm" disabled={running} onClick={addSlot}>
            Add treasure
          </Button>
        )}
        {aiEnabled && (
          <Button
            variant="outline"
            size="sm"
            disabled={running || aiBusy}
            onClick={() => void askAiForMix()}
            title="The analyst suggests a mix from liquid, trusted universe tokens — you apply it, the engine trades it through the normal gates"
          >
            {aiBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
            {aiBusy ? "Asking…" : "Ask AI for a mix"}
          </Button>
        )}
      </div>
      {(aiPick || aiNote) && (
        <div className="mt-2 rounded-lg border border-accent/30 bg-accent/5 p-3">
          {aiPick ? (
            <>
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                {aiPick.map((t) => (
                  <Badge key={t.symbol} variant="accent" className="font-mono">
                    {t.symbol} · {Math.round(t.weight)}%
                  </Badge>
                ))}
              </div>
              {aiNote && <p className="mb-2 text-xs text-muted-foreground">{aiNote}</p>}
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="leef"
                  disabled={running}
                  onClick={() => {
                    setTargets(aiPick);
                    setAiPick(null);
                    setAiNote(null);
                  }}
                >
                  Use this mix
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAiPick(null)}>
                  Dismiss
                </Button>
              </div>
              <p className="mt-2 text-[11px] text-subtle">
                Advisory only — applying just changes the treasure list. Every trade still passes
                the deterministic net-edge, exact-quote, governor and firewall gates.
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">{aiNote}</p>
          )}
        </div>
      )}
      <p className="mt-3 border-t border-border pt-2 font-mono text-xs text-subtle">
        Working capital {fmtUsd(workingUsd)} (everything not in the mix) · wallet {fmtUsd(walletUsd)}
      </p>
    </Card>
  );
}

function RiskCard({ strategy, snap }: { strategy: BotStrategy; snap: LeefSnapshot }) {
  const risk = useBot((s) => s.risk);
  const quote = useBot((s) => s.quote);
  const position = useBot((s) => s.position);
  const setRisk = useBot((s) => s.setRisk);
  const notice = useBot((s) => s.riskMigrationNotice);
  const clearNotice = useBot((s) => s.clearRiskMigrationNotice);
  const [slidersOn, setSlidersOn] = useState(false);
  // Mount Radix sliders after first paint (measurement glitch workaround) —
  // the state flip happens in a frame callback, not synchronously in an effect.
  useEffect(() => {
    const id = requestAnimationFrame(() => setSlidersOn(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const quoteSym = (quote || "WAX").toUpperCase();
  // Same gated oracle the engine sizes with (requireTradePrice rides this):
  // never convert at a stale or non-tradeable mark the engine would refuse,
  // and never read the first same-symbol universe row (clone contracts).
  const quoteMark = tokenPrice(snap, quoteSym);
  const quoteUsd = quoteMark?.priceUsd ?? 0;
  const quoteTradeAllowed = quoteMark?.tradeAllowed ?? false;
  // For anchored stables the sizing mark can differ from the venue print —
  // show both so the conversion is never a surprise.
  const marketNote =
    quoteMark?.marketPriceUsd != null &&
    quoteUsd > 0 &&
    Math.abs(quoteMark.marketPriceUsd - quoteUsd) / quoteUsd > 0.001
      ? ` (market $${quoteMark.marketPriceUsd < 0.01 ? quoteMark.marketPriceUsd.toExponential(3) : quoteMark.marketPriceUsd.toFixed(4)})`
      : "";
  const minTok = quoteUsd > 0 ? risk.minTradeUsd / quoteUsd : 0;
  const maxTok = quoteUsd > 0 ? risk.maxPositionUsd / quoteUsd : 0;
  // Wallet check: the bot can never size above what the wallet can actually
  // spend (spendable = balance − operational reserve) nor above the position
  // cap headroom. Show the binding constraint so limits are never a surprise.
  const balances = useWallet((s) => s.balances());
  const walletQuote = balanceForIdentifier(balances, snap.universe, quoteSym);
  const walletUsd = walletQuote * quoteUsd;
  const reserveUsd = risk.operationalReserveUsd ?? 0;
  const spendableUsd = Math.max(0, walletUsd - reserveUsd);
  const base = useBot((s) => s.base);
  const positionUsd = positionMarkUsd(position, snap, base || "LEEF");
  const headroomUsd = Math.max(0, risk.maxPositionUsd - positionUsd);
  const effectiveMaxUsd = Math.max(0, Math.min(risk.maxPositionUsd, spendableUsd, headroomUsd));
  const belowMin = effectiveMaxUsd + 1e-9 < risk.minTradeUsd;
  return (
    <Card className="p-4 sm:p-5">
      <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
        <Waves className="size-4 text-accent" />
        Risk & sizing · USD value
      </h3>
      <p className="mb-4 text-xs text-muted-foreground">
        You set dollars. The engine converts to {quoteSym} at the live mark
        and still refuses trades whose costs eat the thesis.
      </p>
      {notice && (
        <p className="mb-3 rounded-md border border-warn/30 bg-warn/10 px-2 py-1.5 text-xs text-warn">
          {notice}{" "}
          <button type="button" className="underline" onClick={clearNotice}>
            dismiss
          </button>
        </p>
      )}
      <div className="space-y-3">
        <NumField
          label="Minimum trade value"
          suffix="USD"
          value={risk.minTradeUsd}
          min={0}
          max={100}
          step={1e-8}
          onChange={(minTradeUsd) =>
            setRisk({
              minTradeUsd,
              maxPositionUsd: Math.max(risk.maxPositionUsd, minTradeUsd),
            })
          }
        />
        <NumField
          label="Maximum position value"
          suffix="USD"
          value={risk.maxPositionUsd}
          min={0}
          max={10_000}
          step={0.01}
          onChange={(maxPositionUsd) =>
            setRisk({
              maxPositionUsd,
              minTradeUsd: Math.min(risk.minTradeUsd, maxPositionUsd),
            })
          }
        />
        <p className="text-xs text-muted-foreground">
          WAX is a micropayment chain — min can be $0 (one token quantum).
          Max covers $1–$100 clips. Staked CPU/NET/RAM = no transfer fee.
        </p>
        <p className="text-xs text-muted-foreground">
          {quoteUsd > 0
            ? `Current ${quoteSym}: $${quoteUsd < 0.01 ? quoteUsd.toExponential(3) : quoteUsd.toFixed(6)}${marketNote} · min ${minTok > 0 && minTok < 0.01 ? minTok.toExponential(3) : minTok.toFixed(4)} ${quoteSym} · max ${maxTok > 0 && maxTok < 0.01 ? maxTok.toExponential(3) : maxTok.toFixed(4)} ${quoteSym}`
            : `${quoteSym} has no USD mark — engine will sit out`}
          {quoteUsd > 0 && !quoteTradeAllowed && quoteMark
            ? ` · mark not tradeable — ${quoteMark.reason}`
            : ""}
        </p>
        {quoteUsd > 0 && (
          <p
            className={cn(
              "rounded-md border px-2 py-1.5 text-xs",
              belowMin
                ? "border-warn/30 bg-warn/10 text-warn"
                : "border-border bg-background text-muted-foreground",
            )}
          >
            Wallet check: {fmtNum(walletQuote)} {quoteSym} ≈ {fmtUsd(walletUsd)} · spendable{" "}
            {fmtUsd(spendableUsd)} · effective max {fmtUsd(effectiveMaxUsd)}
            {belowMin
              ? ` — below the ${fmtUsd(risk.minTradeUsd)} minimum, so no trades will fire`
              : ""}
          </p>
        )}
        {(() => {
          const st = useBot.getState();
          const spent = st.stats.echoCostUsd;
          const cap = st.risk.echoBudgetUsd ?? 0;
          if (cap <= 0 || spent < cap) return null;
          return (
            <p className="rounded-md border border-warn/30 bg-warn/10 px-2 py-1.5 text-xs text-warn">
              Echo budget spent ({fmtUsd(spent)} / {fmtUsd(cap)}) — volume intents
              are off.{" "}
              <button
                type="button"
                className="underline"
                onClick={() => st.resetSession(markPortfolioUsd(snap, useWallet.getState().balances()).totalUsd)}
              >
                Reset session
              </button>{" "}
              to clear it, or raise the budget above.
            </p>
          );
        })()}
        {strategy !== "unleashed" && (
          <>
        <Knob
          ready={slidersOn}
          label="Max price impact"
          value={risk.maxImpactPct}
          min={0.2}
          max={8}
          step={0.1}
          format={(v) => `${v.toFixed(1)}%`}
          onChange={(maxImpactPct) => setRisk({ maxImpactPct })}
        />
        <Knob
          ready={slidersOn}
          label="Max pool share"
          value={risk.maxPoolSharePct}
          min={0}
          max={25}
          step={0.5}
          format={(v) => (v === 0 ? "off" : `${v.toFixed(1)}% of TVL`)}
          onChange={(maxPoolSharePct) => setRisk({ maxPoolSharePct })}
        />
        <Knob
          ready={slidersOn}
          label="Cooldown"
          value={risk.cooldownSec}
          min={10}
          max={1800}
          step={5}
          format={(v) =>
            v < 60 ? `${v}s` : v % 60 === 0 ? `${v / 60}m` : `${Math.floor(v / 60)}m ${v % 60}s`
          }
          onChange={(cooldownSec) => setRisk({ cooldownSec })}
        />
        <Knob
          ready={slidersOn}
          label="Trades / hour"
          value={risk.maxTradesHour}
          min={1}
          max={120}
          step={1}
          format={(v) => String(v)}
          onChange={(maxTradesHour) => setRisk({ maxTradesHour })}
        />
        <Knob
          ready={slidersOn}
          label="Slippage guard"
          value={risk.slippage}
          min={0.1}
          max={3}
          step={0.1}
          format={(v) => `${v.toFixed(1)}%`}
          onChange={(slippage) => setRisk({ slippage })}
        />
          </>
        )}
        {(strategy === "signal" || strategy === "auto") && (
          <Knob
            ready={slidersOn}
            label="Min engine confidence"
            value={risk.minConfidence}
            min={20}
            max={90}
            step={1}
            format={(v) => `${v}%`}
            onChange={(minConfidence) => setRisk({ minConfidence })}
          />
        )}
        {(strategy === "spread" || strategy === "auto") && (
          <Knob
            ready={slidersOn}
            label="Min arb profit"
            value={risk.minEdgePct}
            min={0}
            max={10}
            step={0.05}
            format={(v) => `${v.toFixed(2)}%`}
            onChange={(minEdgePct) => setRisk({ minEdgePct })}
          />
        )}
        {(strategy === "grid" || strategy === "auto") && (
          <Knob
            ready={slidersOn}
            label="Grid step"
            value={risk.gridStepPct}
            min={0.5}
            max={15}
            step={0.25}
            format={(v) => `${v.toFixed(2)}%`}
            onChange={(gridStepPct) => setRisk({ gridStepPct })}
          />
        )}
        {(strategy === "volume" || strategy === "auto" || strategy === "unleashed") && (
          <Knob
            ready={slidersOn}
            label="Max echo loss per round trip"
            value={risk.maxEchoLossPct}
            min={0.1}
            max={5}
            step={0.1}
            format={(v) => `${v.toFixed(1)}%`}
            onChange={(maxEchoLossPct) => setRisk({ maxEchoLossPct })}
          />
        )}
        {(strategy === "volume" || strategy === "auto" || strategy === "unleashed") && (
          <Knob
            ready={slidersOn}
            label="Volume gate — third-party swap freshness (0 = off)"
            value={risk.volumeFlowGateMin}
            min={0}
            max={60}
            step={1}
            format={(v) => (v <= 0 ? "off" : `${Math.round(v)}m`)}
            onChange={(volumeFlowGateMin) => setRisk({ volumeFlowGateMin })}
          />
        )}
        {(strategy === "volume" || strategy === "auto" || strategy === "unleashed") && (
          <Knob
            ready={slidersOn}
            label="Session echo budget (0 = unlimited)"
            value={risk.echoBudgetUsd}
            min={0}
            max={50}
            step={1}
            format={(v) => (v <= 0 ? "unlimited" : `$${Math.round(v)}`)}
            onChange={(echoBudgetUsd) => setRisk({ echoBudgetUsd })}
          />
        )}
        <Knob
          ready={slidersOn}
          label="Max hops"
          value={risk.maxHops ?? 4}
          min={1}
          max={10}
          step={1}
          format={(v) => `${Math.round(v)} hop${Math.round(v) === 1 ? "" : "s"}`}
          onChange={(maxHops) => setRisk({ maxHops: Math.round(maxHops) })}
        />
        <p className="text-xs text-muted-foreground">
          Min/max are a band, not an order size. Each clip is picked inside
          that band from the wallet and the route — $2 here, $0.001 there.
        </p>
      </div>
    </Card>
  );
}

function formatUsdDraft(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "0";
  if (Math.abs(n) >= 1) return String(n);
  const s = n.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

function parseUsdDraft(raw: string, min: number, max: number): number | null {
  const t = raw.trim().replace(",", ".");
  if (t === "" || t === "." || t === "0." || t === "-." || t.endsWith(".")) return null;
  if (/^0\.0+$/.test(t)) return 0;
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

function NumField({
  label,
  suffix,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  suffix: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  const [draft, setDraft] = useState(() => formatUsdDraft(value));
  const [focused, setFocused] = useState(false);
  // Keep the draft in sync with external value changes while unfocused —
  // adjusted during render (the React-endorsed alternative to an effect).
  const [lastValue, setLastValue] = useState(value);
  if (value !== lastValue) {
    setLastValue(value);
    if (!focused) setDraft(formatUsdDraft(value));
  }
  return (
    <label className="block">
      <span className="mb-1 block text-xs text-muted-foreground">{label}</span>
      <span className="flex items-center gap-1 rounded-md border border-border bg-background px-2">
        <Input
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          className="h-9 border-0 bg-transparent px-0 font-mono text-sm"
          value={draft}
          min={min}
          max={max}
          step={step}
          onFocus={() => setFocused(true)}
          onChange={(e) => {
            const raw = e.target.value.replace(/[^\d.eE+-]/g, "");
            setDraft(raw);
            const n = parseUsdDraft(raw, min, max);
            if (n != null) onChange(n);
          }}
          onBlur={() => {
            setFocused(false);
            const n = parseUsdDraft(draft, min, max);
            if (n != null) {
              onChange(n);
              setDraft(formatUsdDraft(n));
            } else {
              setDraft(formatUsdDraft(value));
            }
          }}
        />
        <span className="text-xs text-subtle">{suffix}</span>
      </span>
    </label>
  );
}

function TokenSearch({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  disabled?: boolean;
  onChange: (v: string) => void;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const needle = q.trim().toLowerCase();
  const shown = (needle ? options.filter((s) => s.toLowerCase().includes(needle)) : options).slice(
    0,
    40,
  );
  return (
    <label className="relative block text-xs text-muted-foreground">
      {label}
      <Input
        type="search"
        disabled={disabled}
        placeholder={value || `Search ${label.toLowerCase()}…`}
        value={open ? q : value}
        onFocus={() => {
          setOpen(true);
          setQ("");
        }}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onBlur={() => {
          window.setTimeout(() => setOpen(false), 120);
        }}
        className="mt-1 h-9 font-mono text-sm"
        aria-label={`Search ${label}`}
        aria-expanded={open}
        autoComplete="off"
      />
      {open && !disabled && (
        <ul className="absolute z-20 mt-1 max-h-48 w-full overflow-auto rounded-md border border-border bg-background py-1 shadow-md">
          {shown.length === 0 ? (
            <li className="px-2 py-1.5 text-xs text-subtle">No match</li>
          ) : (
            shown.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  className={cn(
                    "flex w-full px-2 py-1.5 text-left font-mono text-sm",
                    s === value ? "bg-accent/15 text-foreground" : "text-foreground hover:bg-muted",
                  )}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onChange(s);
                    setQ("");
                    setOpen(false);
                  }}
                >
                  {s}
                </button>
              </li>
            ))
          )}
        </ul>
      )}
    </label>
  );
}

function Knob({
  ready,
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  ready: boolean;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  const safe = Number.isFinite(value) ? value : min;
  return (
    <label className="block">
      <span className="mb-1 flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono tabular-nums text-foreground">{format(safe)}</span>
      </span>
      {ready ? (
        <Slider
          min={min}
          max={max}
          step={step}
          value={[safe]}
          onValueChange={([v]) => {
            if (typeof v !== "number") return;
            const n = Number((Math.round(v / step) * step).toFixed(4));
            onChange(n);
          }}
          aria-label={label}
        />
      ) : (
        <div className="h-9" />
      )}
    </label>
  );
}
