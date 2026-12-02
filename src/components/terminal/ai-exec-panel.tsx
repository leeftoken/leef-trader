import { useEffect, useState } from "react";
import { Bot, FlaskConical, MonitorOff, ShieldAlert, Sparkles } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  aiSummaryOf,
  buildAiQuestions,
  describeJevDecision,
  jevConfidenceFloor,
  parseAiProposal,
  sizeFractionOf,
  type AiCandidateSummary,
  type AiProposal,
  type AiSnapshotSummary,
} from "@/lib/leef/ai-executor";
import { JEV_WAIT_BUDGET_MS } from "@/lib/leef/jev-cache";
import { usdPriceOf } from "@/lib/leef/cost-model";
import { bestExecutionRoute } from "@/lib/leef/route-optimizer";
import { askJev } from "@/lib/leef/jev-client";
import { journal } from "@/lib/leef/journal";
import { toast } from "@/hooks/useToast";
import { fmtNum } from "@/lib/leef/format";
import type { LeefSnapshot } from "@/lib/leef/types";
import { useBot } from "@/store/bot";
import { useTerminal } from "@/store/terminal";
import { useWallet } from "@/store/wallet";
import { cn } from "@/lib/utils";
import { useAiControl, type AiControlMode } from "./ai-control";
import { relTime, useNow } from "./use-now";

/* ------------------------------------------------------------------ */
/* Dry-run log (session-local, journaled)                               */
/* ------------------------------------------------------------------ */

type DryRun =
  | { at: number; status: "proposal"; proposal: AiProposal }
  | { at: number; status: "unavailable"; reason: string }
  | { at: number; status: "rejected"; reason: string };

/** Module-level: timestamps and journaling stay out of render scope. */
async function runJevDryRun(summary: AiSnapshotSummary): Promise<DryRun> {
  const at = Date.now();
  let questions: ReturnType<typeof buildAiQuestions>;
  try {
    questions = buildAiQuestions(summary);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "question build failed";
    journal({ kind: "ai", reason: `jev dry-run: ${reason}` });
    return { at, status: "unavailable", reason };
  }
  const res = await askJev(summary, questions);
  const receivedAt = Date.now();
  if (!res) {
    journal({ kind: "ai", reason: "jev dry-run: advisory unavailable (null response)" });
    return { at, status: "unavailable", reason: "Jev returned no answer (advisory unavailable)" };
  }
  const proposal = parseAiProposal(res.answers, {
    confidenceFloor: summary.riskLimits.jevConfidenceFloor,
    snapshotFetchedAt: summary.fetchedAt,
    requestedAt: at,
    receivedAt,
    model: res.model,
    candidateKind: summary.candidateKind,
    candidateKey: summary.candidateKey,
    candidate: summary.candidate,
    allowedActions: summary.allowedActions,
  });
  if (!proposal) {
    journal({ kind: "ai", reason: "jev dry-run: answer unusable, no proposal" });
    return { at, status: "rejected", reason: "Jev answer did not yield a usable proposal" };
  }
  journal({
    kind: "ai",
    reason: `jev dry-run: ${describeJevDecision(proposal)}`,
  });
  return { at, status: "proposal", proposal };
}

/* ------------------------------------------------------------------ */
/* Panel                                                                */
/* ------------------------------------------------------------------ */

/**
 * A real, engine-style candidate for the dry-run: the directional buy the bot
 * would price right now on the live book (its quote balance, capped to a few
 * dollars of notional so the question is about a micro-trade). Null when no
 * executable route exists — then there is honestly nothing to ask Jev about.
 */
function previewCandidate(
  snap: LeefSnapshot,
  balances: Record<string, number>,
): Omit<AiCandidateSummary, "kind" | "key"> | null {
  const b = useBot.getState();
  const quote = b.quote || "WAX";
  const base = b.base || "LEEF";
  const quoteUsd = usdPriceOf(quote, snap) || 0;
  const held = balances[quote] ?? 0;
  if (!(held > 0) || !(quoteUsd > 0)) return null;
  const amountIn = Math.min(held, 5 / quoteUsd);
  const route = bestExecutionRoute(snap.pools, snap.aux, amountIn, quote, base);
  if (!route || route.legs.length === 0 || !(route.amountOut > 0)) return null;
  const metaOf = (symbol: string): string | undefined => {
    const hit =
      snap.pools.flatMap((p) => [p.leef, p.pair]).find((t) => t.symbol.toUpperCase() === symbol.toUpperCase()) ??
      snap.aux.flatMap((p) => [p.tokenA, p.tokenB]).find((t) => t.symbol.toUpperCase() === symbol.toUpperCase());
    return hit?.contract;
  };
  return {
    tokenIn: quote,
    tokenInContract: metaOf(quote),
    tokenOut: base,
    tokenOutContract: metaOf(base),
    amountIn,
    amountUsd: amountIn * quoteUsd,
    expectedOut: route.amountOut,
    priceImpactPct: route.priceImpact * 100,
    liquidityUsd: route.tvlUsd,
    poolIds: route.poolIds,
    hops: route.legs.length,
  };
}

/** The Jev wait budget in plain seconds, for the copy below. */
const WAIT_SECONDS = JEV_WAIT_BUDGET_MS / 1000;

/**
 * Derive a Swap-desk prefill from a proposal plus live bot/wallet state.
 * Proposals carry the engine candidate's input amount and (for swaps) its
 * exact token pair. Prefills are capped by current balances. Returns null
 * when a coherent prefill can't be derived — the caller hides the button.
 */
function swapPrefill(
  p: AiProposal,
): { tokenIn: string; tokenOut: string; amountIn: string } | null {
  const b = useBot.getState();
  const quote = b.quote || "WAX";
  const base = b.base || "LEEF";
  const balances = useWallet.getState().balances();
  // Jev's size bucket is a cap on the engine amount: it can only shrink it.
  const sizePct = sizeFractionOf(p);
  if (p.action === "buy") {
    const amount = Math.min(p.candidate?.amountIn ?? balances[quote] ?? 0, balances[quote] ?? 0) * sizePct;
    return amount > 0 ? { tokenIn: quote, tokenOut: base, amountIn: String(amount) } : null;
  }
  if (p.action === "swap") {
    const tokenIn = p.params.tokenIn;
    const tokenOut = p.params.tokenOut;
    if (!tokenIn || !tokenOut || tokenIn === tokenOut) return null;
    const amountIn = Math.min(p.candidate?.amountIn ?? balances[tokenIn] ?? 0, balances[tokenIn] ?? 0) * sizePct;
    return amountIn > 0 ? { tokenIn, tokenOut, amountIn: String(amountIn) } : null;
  }
  return null;
}

const modeCopy = (mode: AiControlMode, floor: number): string =>
  mode === "off"
    ? "Zero Jev calls leave this browser."
    : mode === "suggest"
      ? "Jev proposals are advisory — you apply them by hand."
      : `Jev may say NO to, or cap the size of, an eligible engine candidate (it needs p(yes) ≥ ${floor.toFixed(2)} for your risk preset). It can never add a trade or enlarge one; engine HOLDs and every hard risk gate remain authoritative. If Jev is slow or down the engine's own verdict applies after ${WAIT_SECONDS}s.`;

/** True while this browser tab is hidden or the page is being suspended. */
function useTabHidden(): boolean {
  const [hidden, setHidden] = useState(
    typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  useEffect(() => {
    const onChange = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return hidden;
}

export function AiExecPanel({ snap }: { snap: LeefSnapshot }) {
  const { mode, persisted, setMode } = useAiControl();
  const setTab = useTerminal((s) => s.setTab);
  const setSwap = useTerminal((s) => s.setSwap);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<DryRun[]>([]);
  const now = useNow(5000);
  const botRunning = useBot((s) => s.running);
  const floor = jevConfidenceFloor(useBot((s) => s.risk.minConfidence));
  const tabHidden = useTabHidden();

  // Latest engine-produced proposal — the bot loop writes it to the
  // terminal store (ephemeral, cleared on mode change).
  const engineProposal = useTerminal((s) => s.aiProposal);
  const helperEnabled = useTerminal((s) => s.aiEnabled);
  const helperLearningMode = useTerminal((s) => s.learningMode);
  const helperReviewEvery = useTerminal((s) => s.aiReviewEveryTrades);
  const helperControl = helperEnabled && helperLearningMode === "controlled";
  const dualControlActive = mode === "control" && helperControl;

  function selectMode(m: AiControlMode) {
    if (m === "control" && mode !== "control") {
      setConfirmOpen(true); // explicit risk confirm — never set directly
      return;
    }
    setMode(m);
  }

  async function dryRun() {
    if (busy || mode === "off") return;
    setBusy(true);
    try {
      const balances = useWallet.getState().balances();
      const details = previewCandidate(snap, balances);
      if (!details) {
        setRuns((prev) => [
          { at: Date.now(), status: "unavailable" as const, reason: "no executable buy route on the live book to judge" },
          ...prev,
        ].slice(0, 20));
        return;
      }
      const run = await runJevDryRun(
        aiSummaryOf(snap, useBot.getState(), balances, "preview", "dry-run", details),
      );
      setRuns((prev) => [run, ...prev].slice(0, 20));
    } finally {
      setBusy(false);
    }
  }

  function applyProposal(p: AiProposal) {
    // One-click apply routes to the same manual trade path as any human
    // swap — the Swap desk owns execution and its gates.
    const prefill = swapPrefill(p);
    if (!prefill) return;
    setSwap(prefill);
    setTab("quotes");
  }

  const latest = runs[0]?.status === "proposal" ? runs[0].proposal : null;
  const latestPrefill = latest ? swapPrefill(latest) : null;

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-wax/10 p-2 text-wax">
            <Bot className="size-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">AI trade control</h2>
            <p className="max-w-prose text-sm text-muted-foreground">
              Jev (TypeSafe System One) reviews the engine&apos;s existing candidate and can
              say NO or cap its size; code decides.{" "}
              <span className="font-medium text-foreground">
                In CONTROL, a candidate needs p(yes) ≥ {floor.toFixed(2)} for your risk preset
              </span>
              , and every trade still passes all risk gates — freshness, bounds, size
              ceiling, exact-quote verify, portfolio governor, resource preflight, policy
              firewall and simulation — before anything is signed.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 rounded-lg border border-border px-2 py-1.5">
            <span className="text-xs text-muted-foreground">Jev</span>
            <button
              type="button"
              role="switch"
              aria-label="Jev suggestions"
              aria-checked={mode !== "off"}
              onClick={() => selectMode(mode === "off" ? "suggest" : "off")}
              className={cn(
                "min-w-14 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors",
                mode !== "off" ? "bg-leef/15 text-leef" : "bg-surface-2 text-muted-foreground",
              )}
            >
              {mode === "off" ? "OFF" : "ON"}
            </button>
          </div>
          {mode === "suggest" && (
            <Button variant="outline" size="sm" onClick={() => selectMode("control")}>
              Enable trade control
            </Button>
          )}
          {mode === "control" && (
            <Button variant="outline" size="sm" onClick={() => setMode("suggest")}>
              Trade control ON · Turn off
            </Button>
          )}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge
          variant="outline"
          className={cn(
            mode === "off" && "border-border text-subtle",
            mode === "suggest" && "border-accent/40 text-accent",
            mode === "control" && "border-warn/40 text-warn",
          )}
        >
          {mode.toUpperCase()}
        </Badge>
        <span>{modeCopy(mode, floor)}</span>
        {!persisted && (
          <span className="font-mono text-[11px] text-subtle">
            · session-only (persisted store flag lands with the core update)
          </span>
        )}
      </div>

      {mode !== "off" && (
        <div
          role="note"
          className={cn(
            "mt-3 flex items-start gap-2 rounded-lg border p-3 text-xs",
            tabHidden || (mode === "control" && !botRunning)
              ? "border-warn/40 bg-warn/5 text-warn"
              : "border-border bg-bg text-muted-foreground",
          )}
        >
          <MonitorOff className="mt-0.5 size-4 shrink-0" />
          <p>
            <span className="font-medium">Jev only works while this tab is open.</span>{" "}
            This is a browser app, not a 24/7 server: closing or suspending the tab stops the
            bot and Jev, and any open position stays on-chain unmanaged until you return.
            {tabHidden && " This tab is hidden right now — the browser may throttle or pause the bot."}
            {mode === "control" && !botRunning && " The bot is stopped, so Jev has nothing to judge."}
          </p>
        </div>
      )}

      <div className="mt-4 rounded-lg border border-border bg-bg p-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">Jev trade decisions:</span>
          <Badge variant={mode === "control" ? "warn" : "outline"}>{mode.toUpperCase()}</Badge>
          <span className="font-medium">AI Helper:</span>
          <Badge variant={helperControl ? "leef" : helperEnabled ? "outline" : "secondary"}>
            {!helperEnabled ? "OFF" : helperControl ? "CONTROLLED LEARNING" : "SUGGEST"}
          </Badge>
          {dualControlActive && <Badge variant="leef">Dual AI configuration active</Badge>}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {dualControlActive
            ? `Jev evaluates each eligible bot decision. The AI Helper reviews accumulated evidence every ${helperReviewEvery} trades and can propose learning changes; the deterministic Learning Governor shadow-tests them before promotion. The Helper is not a second per-trade approver, and neither AI can bypass execution safeguards.`
            : "The AI Helper is a strategic learning layer, not a second trade executor. CONTROLLED LEARNING lets it propose evidence-backed changes; the deterministic Learning Governor decides whether they earn promotion."}
        </p>
      </div>

      {mode !== "off" && (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {/* Proposal card */}
          <div className="rounded-lg border border-border bg-bg p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-medium">
                <Sparkles className="size-4 text-wax" />
                Jev proposal
              </h3>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void dryRun()}
                disabled={busy}
              >
                <FlaskConical className="size-4" />
                {busy ? "Running…" : "Run dry-run"}
              </Button>
            </div>

            {engineProposal ? (
              <ProposalView proposal={engineProposal} origin="engine" now={now} />
            ) : latest ? (
              <ProposalView proposal={latest} origin="dry-run" now={now} />
            ) : (
              <p className="mt-3 text-sm text-muted-foreground">
                No proposal yet. A dry-run asks Jev once, shows the typed answers, and
                touches nothing — execution stays behind CONTROL and the confidence gate.
              </p>
            )}

            {latest && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Badge
                  variant="outline"
                  className={cn(
                    latest.action !== "hold" ? "border-leef/40 text-leef" : "border-warn/40 text-warn",
                  )}
                >
                  {latest.action !== "hold"
                    ? `would pass Jev in CONTROL · size ${Math.round(sizeFractionOf(latest) * 100)}% of the engine amount`
                    : "Jev would reject this in CONTROL — advisory only"}
                </Badge>
                {mode === "suggest" && latestPrefill && (
                  <Button variant="outline" size="sm" onClick={() => applyProposal(latest)}>
                    Apply via Swap desk
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Dry-run log */}
          <div className="rounded-lg border border-border bg-bg p-4">
            <h3 className="text-sm font-medium">Dry-run log</h3>
            {runs.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">
                No dry-runs this session. Every run is also written to the evidence journal.
              </p>
            ) : (
              <ul className="mt-3 space-y-2 text-xs">
                {runs.map((r, i) => (
                  <li
                    key={`${r.at}-${i}`}
                    className="flex items-start justify-between gap-3 border-b border-border/50 pb-2 last:border-0"
                  >
                    <span className="min-w-0">
                      {r.status === "proposal" ? (
                        <>
                          <Badge variant={r.proposal.action !== "hold" ? "leef" : "warn"}>
                            {r.proposal.action}
                          </Badge>{" "}
                          <span className="text-muted-foreground">
                            {describeJevDecision(r.proposal)}
                          </span>
                        </>
                      ) : r.status === "unavailable" ? (
                        <span className="text-warn">unavailable — {r.reason}</span>
                      ) : (
                        <span className="text-muted-foreground">no usable proposal — {r.reason}</span>
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-subtle">{relTime(r.at, now)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Explicit risk confirm for CONTROL — no accidental enable. */}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <ShieldAlert className="size-5 text-warn" />
              Enable AI CONTROL?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>
                  In CONTROL, Jev reviews each already eligible engine candidate and may say NO
                  or cap its size (quarter, half or full) <span className="font-medium">with real funds</span>.
                  It needs p(yes) ≥ {floor.toFixed(2)} for your risk preset, and it also vetoes
                  copycat or toxic tokens and poor regime fits. Jev cannot create a trade when
                  the deterministic engine says HOLD, and it can never enlarge a trade.
                  If Jev is slow or unavailable, the engine&apos;s own verdict applies after{" "}
                  {WAIT_SECONDS}s — never a stalled trade.
                </p>
                <p>
                  Every AI trade passes the same gates as the deterministic bot: book
                  freshness, USD bounds, learned size ceiling, exact-quote verify, portfolio
                  governor, CPU/NET/RAM preflight, policy firewall and pre-sign simulation.
                  Below the floor, the candidate is paused and the reason is logged.
                </p>
                <p>
                  If the AI Helper is also in CONTROLLED LEARNING, it does not approve each
                  individual trade. It reviews journal evidence every {helperReviewEvery} trades
                  and proposes bounded learning artifacts; the deterministic Learning Governor
                  shadow-tests them before they can affect strategy behaviour. Jev remains the
                  fast per-cycle judge, while code retains final execution authority.
                </p>
                <p>
                  CONTROL sends a compact market summary to TypeSafe Jev via this
                  app&apos;s <span className="font-mono">/api/jev</span> proxy:
                  wallet balances, open position size/USD, strategy, and top pool
                  stats. No keys, memos, or signed transactions are included. The
                  same payload is sent in SUGGEST; OFF makes zero Jev calls.
                </p>
                <p className="text-warn">
                  You can switch back to SUGGEST or OFF at any time — OFF stops all Jev
                  calls immediately.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                // The store only grants CONTROL with an explicit confirm —
                // and can still refuse. Never close the dialog on a refusal.
                const ok = setMode("control", true);
                if (!ok) {
                  e.preventDefault();
                  toast({
                    title: "CONTROL refused",
                    description:
                      "The terminal store refused to enable AI control — the mode stays unchanged.",
                  });
                  return;
                }
                setConfirmOpen(false);
              }}
            >
              I understand — enable CONTROL
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function ProposalView({
  proposal,
  origin,
  now,
}: {
  proposal: AiProposal;
  origin: "engine" | "dry-run";
  now: number;
}) {
  return (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="accent" className="uppercase">
          {proposal.action}
        </Badge>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          p(yes) {fmtNum(proposal.pYes ?? proposal.confidence, { digits: 2 })}
          {proposal.floor != null ? ` · floor ${fmtNum(proposal.floor, { digits: 2 })}` : ""}
          {proposal.toxicity != null ? ` · toxicity ${fmtNum(proposal.toxicity, { digits: 2 })}` : ""}
          {proposal.regimeFit != null ? ` · regime fit ${fmtNum(proposal.regimeFit, { digits: 2 })}` : ""}
        </span>
        <span className="ml-auto font-mono text-[11px] text-subtle">
          {origin} · {relTime(proposal.fetchedAt, now)}
        </span>
      </div>
      <p className="text-sm">
        <span className="font-medium">Why Jev chose this: </span>
        <span className="text-muted-foreground">{describeJevDecision(proposal)}</span>
      </p>
      {proposal.rationale && (
        <p className="font-mono text-[11px] text-subtle">{proposal.rationale}</p>
      )}
      {Object.keys(proposal.params).length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground">
          {Object.entries(proposal.params).map(([k, v]) => (
            <span key={k}>
              {k}=<span className="text-foreground">{v}</span>
            </span>
          ))}
        </div>
      )}
      <details className="rounded-md border border-border bg-surface px-3 py-2">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          Jev answers (JSON)
        </summary>
        <pre className="mt-2 max-h-56 overflow-auto font-mono text-[11px] text-muted-foreground">
          {JSON.stringify(proposal.answers, null, 2)}
        </pre>
      </details>
    </div>
  );
}
