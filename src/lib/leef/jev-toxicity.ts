/**
 * Bot-path token screen cache for Jev CONTROL.
 *
 * Reads the same advisory screen the swap desk shows (POST /api/token-risk),
 * but off the hot path: results are prefetched without blocking, kept for the
 * screen's own 6 h horizon, and only ever READ synchronously by the Jev
 * seam. Fail-open by construction — an unavailable, slow or invalid screen
 * leaves the cache empty and nothing is blocked. Only an explicit cached
 * high-risk score can veto a candidate (see resolveJevControl).
 *
 * PURE with respect to trading: no signing, no wallet, no keys. The only
 * I/O is the first-party fetch inside ./token-risk.
 */
import type { AiCandidateSummary, AiTokenRiskFeature } from "./ai-executor";
import { fetchTokenRisk } from "./token-risk";
import {
  isKnownToken,
  parseTokenRiskRequest,
  tokenId,
  type TokenRisk,
  type TokenRiskInput,
} from "./token-risk-core";

/** How long a successful screen result is trusted. Matches the server cache. */
export const TOXICITY_TTL_MS = 6 * 3_600_000;
/** After a failed/unavailable screen, wait this long before asking again. */
export const TOXICITY_RETRY_MS = 120_000;

const results = new Map<string, { at: number; risk: TokenRisk }>();
const failedAt = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();

/** The unknown tokens a candidate touches, as valid screen inputs. */
export function candidateScreenTokens(candidate: AiCandidateSummary | undefined): TokenRiskInput[] {
  if (!candidate) return [];
  const out = new Map<string, TokenRiskInput>();
  const add = (symbol: string | undefined, contract: string | undefined): void => {
    if (!symbol || !contract) return;
    const parsed = parseTokenRiskRequest({ tokens: [{ symbol, contract }] });
    const t = parsed?.[0];
    if (!t || isKnownToken(t)) return;
    out.set(tokenId(t), t);
  };
  add(candidate.tokenIn, candidate.tokenInContract);
  add(candidate.tokenOut, candidate.tokenOutContract);
  return [...out.values()];
}

/** Cached screen results for these tokens. Expired or never-screened tokens are omitted. */
export function cachedTokenRisk(
  tokens: readonly TokenRiskInput[],
  now: number = Date.now(),
): AiTokenRiskFeature[] {
  const out: AiTokenRiskFeature[] = [];
  for (const t of tokens) {
    const id = tokenId(t);
    const hit = results.get(id);
    if (hit && now - hit.at <= TOXICITY_TTL_MS) {
      out.push({ id, copycat: hit.risk.copycat, scam: hit.risk.scam });
    }
  }
  return out;
}

/**
 * Screen any of these tokens that are unknown, uncached, not in flight and
 * not recently failed. Never throws and never blocks; the returned promise
 * settles when the screen call does, so a caller may wait on it with its
 * own bounded budget.
 */
export function prefetchTokenRisk(
  tokens: readonly TokenRiskInput[],
  now: number = Date.now(),
): Promise<void> {
  const need = tokens.filter((t) => {
    if (isKnownToken(t)) return false;
    const id = tokenId(t);
    const hit = results.get(id);
    if (hit && now - hit.at <= TOXICITY_TTL_MS) return false;
    const failed = failedAt.get(id);
    if (failed != null && now - failed < TOXICITY_RETRY_MS) return false;
    return true;
  });
  if (need.length === 0) return Promise.resolve();
  const key = need.map(tokenId).sort().join("|");
  const pending = inflight.get(key);
  if (pending) return pending;
  const run = (async () => {
    try {
      const reply = await fetchTokenRisk(need);
      const at = Date.now();
      for (const t of need) {
        const id = tokenId(t);
        const risk = reply?.[id];
        if (risk && Number.isFinite(risk.copycat) && Number.isFinite(risk.scam)) {
          results.set(id, { at, risk });
          failedAt.delete(id);
        } else {
          failedAt.set(id, at);
        }
      }
    } catch {
      const at = Date.now();
      for (const t of need) failedAt.set(tokenId(t), at);
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, run);
  return run;
}

/** Test hook: forget everything. */
export function resetTokenRiskCache(): void {
  results.clear();
  failedAt.clear();
  inflight.clear();
}
