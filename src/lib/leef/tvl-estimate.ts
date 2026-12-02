import { isLeefToken, isWaxToken } from "./amm";
import { isTrustedStable } from "@/lib/market/stables";

/*
 * No pool id is ever hard-banned. Empty or near-empty SAT books (for example
 * pools 13234 and 13238 while their liquidity is still being built) are kept
 * through parsing and simply fail the ordinary dust, impact, pool-share and
 * min-out guards until real liquidity arrives — after which they become
 * routable on their own, with no code change.
 */

/**
 * Tokens whose pools get the reserve-based TVL estimate. Scoped to our own
 * SAT token on purpose: Alcor's $0 for random unpriced tokens is usually a
 * good dust signal, so widening this is a separate decision.
 */
export const ESTIMATE_TVL_TOKENS: ReadonlySet<string> = new Set(["SAT@sattoken1111"]);

/** Canonical identity of the official SAT token. */
export const SAT_TOKEN_ID = "SAT@sattoken1111";

/**
 * Official counterpart tokens Alcor cannot price against SAT and that have no
 * trusted-stable / WAX / LEEF anchor of their own. A SAT pool against one of
 * these is valued from its SAT side instead (SAT priced from the deepest
 * SAT/WAX or SAT/stable book, never from the pool being valued). Any other
 * counterpart stays at Alcor's $0 so a junk token paired with SAT cannot
 * borrow SAT's price to pass the dust filter.
 */
export const SAT_PRICED_COUNTERPARTS: ReadonlySet<string> = new Set([
  "WAXWBTC@eth.token",
  "WAXWETH@eth.token",
]);

const sideId = (t: Side): string =>
  `${String(t.symbol ?? "").toUpperCase()}@${String(t.contract ?? "").toLowerCase()}`;
export const wantsTvlEstimate = (a: Side, b: Side): boolean =>
  [a, b].some((t) => ESTIMATE_TVL_TOKENS.has(`${String(t.symbol ?? "").toUpperCase()}@${t.contract ?? ""}`));

type Side = { symbol?: string; contract?: string; quantity?: number };

/**
 * USD value of the one side of a pool we can price WITHOUT trusting that
 * pool's own quote: WAX (live WAX/USD), a trusted stable ($1), or LEEF (priced
 * from the deep main WAX/LEEF pool). 0 when neither side qualifies.
 */
export function trustedSideUsd(a: Side, b: Side, waxUsd: number, leefUsd = 0, satUsd = 0): number {
  const val = (t: Side): number => {
    const q = Number(t.quantity) || 0;
    if (!(q > 0) || !t.contract || !t.symbol) return 0;
    if (isWaxToken(t)) return waxUsd > 0 ? q * waxUsd : 0;
    if (isTrustedStable(String(t.symbol).toUpperCase(), String(t.contract))) return q;
    if (isLeefToken(t)) return leefUsd > 0 ? q * leefUsd : 0;
    return 0;
  };
  const anchored = val(a) || val(b);
  if (anchored > 0) return anchored;
  // SAT side of a SAT / official-counterpart pool (see SAT_PRICED_COUNTERPARTS).
  if (satUsd > 0) {
    const satSide = sideId(a) === SAT_TOKEN_ID ? a : sideId(b) === SAT_TOKEN_ID ? b : null;
    const other = satSide === a ? b : a;
    const q = Number(satSide?.quantity) || 0;
    if (satSide && q > 0 && SAT_PRICED_COUNTERPARTS.has(sideId(other))) return q * satUsd;
  }
  return 0;
}

/**
 * Alcor reports tvlUSD = 0 for pools it cannot price (e.g. every SAT pair),
 * which made them fall under the $5 dust filters. When Alcor has no figure,
 * estimate it from the reserves as 2 × the trusted side (same idea as the SAT
 * site). An Alcor figure > 0 is always kept as-is.
 */
export function reserveTvlUsd(
  alcorTvlUsd: number,
  a: Side,
  b: Side,
  waxUsd: number,
  leefUsd = 0,
  satUsd = 0,
): { usd: number; estimated: boolean } {
  if (alcorTvlUsd > 0 || !wantsTvlEstimate(a, b)) return { usd: Math.max(0, alcorTvlUsd), estimated: false };
  const side = trustedSideUsd(a, b, waxUsd, leefUsd, satUsd);
  return side > 0 ? { usd: 2 * side, estimated: true } : { usd: 0, estimated: false };
}
