/**
 * Jev verdict cache + hot-path policy.
 *
 * PURE and testable: no I/O, no signing, no keys. Two jobs:
 *
 *  1. Stale-while-revalidate. Every completed Jev answer is remembered for a
 *     short TTL under a COARSE candidate identity (kind, token contracts,
 *     arb intent, ordered pool ids). A later cycle that proposes the same
 *     trade — same or smaller, no worse economics — can reuse the answer
 *     while a fresh request refreshes the cache in the background.
 *
 *  2. One decision function, `resolveJevControl`, that turns "what happened
 *     to the Jev request this cycle" into accept / reject / engine:
 *
 *       explicit NO, sub-floor answer, toxicity or regime veto  → reject
 *       cached token screen flags a token at/above the veto      → reject
 *       usable YES (live, or a still-valid cached YES)           → accept
 *       timeout, error, malformed or stale answer, no cache      → engine
 *
 *     `engine` is the fail-open outcome: the deterministic candidate goes on
 *     to the unchanged gauntlet exactly as it would with Jev OFF. Jev being
 *     slow or down never stalls or pauses an otherwise legal trade; it can
 *     only ever say NO, never YES-by-default and never "bigger".
 */
import {
  AI_PROPOSAL_MAX_AGE_MS,
  JEV_TOXICITY_BLOCK,
  describeJevDecision,
  isAiProposalFresh,
  type AiCandidateKind,
  type AiCandidateSummary,
  type AiProposal,
  type AiTokenRiskFeature,
} from "./ai-executor";

/** Longest the execution gate will wait for Jev before it applies the fallback. */
export const JEV_WAIT_BUDGET_MS = 2_500;
/** How long a cached YES may be reused for an equal-or-smaller, no-worse candidate. */
export const JEV_YES_TTL_MS = 30_000;
/** How long a cached NO keeps blocking the same trade. Shorter: it errs on the safe side. */
export const JEV_NO_TTL_MS = 20_000;
export const JEV_CACHE_MAX_ENTRIES = 64;

/**
 * Coarse candidate identity: what is being traded and through which pools,
 * without the amounts and quotes that change every cycle. Null when the
 * candidate lacks the identity needed to match it safely.
 */
export function coarseCandidateKey(c: AiCandidateSummary | undefined): string | null {
  if (!c || !c.tokenIn || !c.tokenInContract || !c.tokenOut || !c.tokenOutContract) return null;
  if (!Array.isArray(c.poolIds) || c.poolIds.length === 0) return null;
  return JSON.stringify([
    c.kind,
    c.arbKind ?? null,
    `${c.tokenIn.toUpperCase()}@${c.tokenInContract.toLowerCase()}`,
    `${c.tokenOut.toUpperCase()}@${c.tokenOutContract.toLowerCase()}`,
    c.poolIds,
  ]);
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * A cached YES only covers a candidate that is no bigger and no worse than
 * the one Jev actually judged: same-or-smaller size, impact within a small
 * tolerance, net edge not meaningfully lower, liquidity not meaningfully
 * thinner. Anything outside this envelope is a new question for Jev.
 */
export function withinJudgedEnvelope(
  judged: AiCandidateSummary,
  now: AiCandidateSummary,
): boolean {
  if (!finite(judged.amountIn) || !finite(now.amountIn)) return false;
  if (now.amountIn > judged.amountIn * 1.0001) return false;
  if (finite(judged.priceImpactPct) && finite(now.priceImpactPct)) {
    if (now.priceImpactPct > judged.priceImpactPct * 1.25 + 0.05) return false;
  }
  if (finite(judged.expectedNetEdgePct) && finite(now.expectedNetEdgePct)) {
    const tol = judged.expectedNetEdgePct > 0 ? Math.max(0.05, judged.expectedNetEdgePct * 0.25) : 0;
    if (now.expectedNetEdgePct < judged.expectedNetEdgePct - tol) return false;
  }
  if (finite(judged.liquidityUsd) && finite(now.liquidityUsd)) {
    if (now.liquidityUsd < judged.liquidityUsd * 0.8) return false;
  }
  return true;
}

type Entry = { proposal: AiProposal; storedAt: number };

export class JevVerdictCache {
  private readonly entries = new Map<string, Entry>();

  /** Remember a completed answer. Answers without candidate identity are not cached. */
  put(proposal: AiProposal | null | undefined, now: number = Date.now()): void {
    if (!proposal || !proposal.candidate || !proposal.model) return;
    const key = coarseCandidateKey(proposal.candidate);
    if (!key) return;
    this.entries.delete(key); // re-insert so Map order is recency order
    this.entries.set(key, { proposal, storedAt: now });
    while (this.entries.size > JEV_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * A still-valid answer for this candidate, or null. A YES is reused only
   * inside its judged envelope and only if it was parsed under a floor at
   * least as strict as `minFloor` (so loosening the preset can never
   * resurrect an older, stricter-judged YES as if it passed the new bar —
   * and tightening it can never reuse a YES that would now fail).
   */
  lookup(
    candidate: AiCandidateSummary,
    now: number = Date.now(),
    minFloor = 0,
  ): AiProposal | null {
    const key = coarseCandidateKey(candidate);
    if (!key) return null;
    const entry = this.entries.get(key);
    if (!entry) return null;
    const p = entry.proposal;
    const isNo = p.action === "hold";
    const ttl = isNo ? JEV_NO_TTL_MS : JEV_YES_TTL_MS;
    const age = now - entry.storedAt;
    if (age < 0 || age > ttl || age > AI_PROPOSAL_MAX_AGE_MS) {
      this.entries.delete(key);
      return null;
    }
    if (isNo) return p;
    if (!p.candidate || !withinJudgedEnvelope(p.candidate, candidate)) return null;
    if (typeof p.floor === "number" && p.floor + 1e-9 < minFloor) return null;
    return p;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Shared by the SUGGEST poll (warms it) and the CONTROL gate (reads it). */
export const jevCache = new JevVerdictCache();

/** Result of the candidate-bound request started at the top of the cycle. */
export type JevLiveResult = { proposal: AiProposal | null; error: string | null };

export type JevControlOutcome =
  | {
      kind: "accept";
      proposal: AiProposal;
      source: "live" | "cache";
      /** Plain-language line for the decision log. */
      why: string;
    }
  | {
      kind: "reject";
      proposal: AiProposal | null;
      source: "live" | "cache" | "screen";
      reason: string;
      why: string;
    }
  | {
      /** Fail-open: no usable Jev answer, so the engine's own verdict stands. */
      kind: "engine";
      reason: string;
      why: string;
    };

export interface ResolveJevControlInput {
  /** The in-flight request's result, or "timeout" when it missed the wait budget. */
  live: JevLiveResult | "timeout";
  candidateKind: AiCandidateKind;
  candidateKey: string;
  candidate: AiCandidateSummary;
  /** Freshest snapshot time the engine is acting on, ISO 8601. */
  snapshotAtIso: string | null;
  now: number;
  /** The risk preset's Jev floor. */
  floor: number;
  /** Cached screen results for the candidate's unknown tokens. */
  tokenRisk: readonly AiTokenRiskFeature[];
  cache?: JevVerdictCache;
}

/**
 * Decide what Jev's side of one CONTROL cycle means. Pure; see the module
 * header for the policy. Never returns anything that enlarges the engine's
 * candidate: `accept` carries the proposal whose `sizePct` (if any) is a cap.
 */
export function resolveJevControl(input: ResolveJevControlInput): JevControlOutcome {
  const cache = input.cache ?? jevCache;

  // 1. Cached token screen: an explicit high-risk flag blocks even when Jev
  //    is slow, down or says YES. Unscreened tokens never block (fail-open).
  const flagged = input.tokenRisk.find((t) => Math.max(t.copycat, t.scam) >= JEV_TOXICITY_BLOCK);
  if (flagged) {
    const reason = `token screen flags ${flagged.id} (copycat ${flagged.copycat.toFixed(2)}, scam ${flagged.scam.toFixed(2)})`;
    return { kind: "reject", proposal: null, source: "screen", reason, why: `Rejected — ${reason}` };
  }

  // 2. A usable live answer wins.
  const live = input.live === "timeout" ? null : input.live;
  const p = live?.proposal ?? null;
  const usable =
    p != null &&
    input.snapshotAtIso != null &&
    isAiProposalFresh(p, input.snapshotAtIso, input.now, AI_PROPOSAL_MAX_AGE_MS) &&
    p.candidateKind === input.candidateKind &&
    p.candidateKey === input.candidateKey;
  if (usable && p) return fromProposal(p, "live");

  // 3. Otherwise a still-valid cached answer for the same trade.
  const cached = cache.lookup(input.candidate, input.now, input.floor);
  if (cached) return fromProposal(cached, "cache");

  // 4. Nothing usable → fail open to the deterministic engine.
  const detail =
    input.live === "timeout"
      ? `no Jev answer within ${JEV_WAIT_BUDGET_MS / 1000}s`
      : live?.error
        ? `Jev unavailable (${live.error})`
        : p
          ? "Jev answer was stale or did not match this candidate"
          : "no Jev answer for this candidate";
  return {
    kind: "engine",
    reason: detail,
    why: `Jev gave no usable answer (${detail}) — engine rules applied`,
  };
}

function fromProposal(p: AiProposal, source: "live" | "cache"): JevControlOutcome {
  const why = `${describeJevDecision(p)}${source === "cache" ? " (recent answer reused)" : ""}`;
  if (p.action === "hold") {
    return { kind: "reject", proposal: p, source, reason: why, why };
  }
  return { kind: "accept", proposal: p, source, why };
}

/**
 * Await `promise` for at most `budgetMs`. Resolves "timeout" if the budget
 * elapses first; the original promise keeps running (and keeps populating
 * the cache) — nothing is cancelled and nothing is awaited twice.
 */
export function awaitWithin<T>(promise: Promise<T>, budgetMs: number): Promise<T | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), Math.max(0, budgetMs));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        // A rejected request is a miss, handled by the caller's fail-open path.
        resolve("timeout");
      },
    );
  });
}
