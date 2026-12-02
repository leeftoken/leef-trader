# Jev + AI Helper control model

This document describes how the two AI controls in Leef Trader behave, and it is kept in step with the code (`src/lib/leef/ai-executor.ts`, `src/lib/leef/jev-cache.ts`, `src/lib/leef/jev-toxicity.ts`, and the seam in `src/components/terminal/use-bot-loop.ts`). They are complementary controls, not two independent trade executors. The contracts are not independently audited.

## Authority model

1. **Deterministic trading engine** creates and sizes candidate opportunities, calculates route economics, and owns protective exits.
2. **Jev / TypeSafe System One** judges one existing eligible buy, swap, or atomic arbitrage candidate. It can **accept, cap or reject** it. It cannot create a trade from HOLD, choose another token pair, choose a route, enlarge any trade, resize an arb, or sign.
3. **AI Helper** (PPQ model through the Leef-signer Worker) performs slower strategic evidence review. In CONTROLLED LEARNING it can propose bounded learning artifacts; the deterministic Learning Governor decides whether they survive shadow evaluation and promotion. It is never on the per-trade path.
4. **Execution gauntlet** remains the only transaction authority: fresh execution state, size and edge checks, exact-quote / `min_out`, max impact, pool-share cap, position cap, session drawdown, daily loss, cooldown, the portfolio governor, resource preflight, the policy firewall, simulation, signing and reconciliation. Jev changes none of these and the wallet stays non-custodial, trade-only.

## What Jev CONTROL does, cycle by cycle

When the engine produces a buy, swap or arb candidate:

1. A request for that exact candidate starts immediately (after at most a 0.6 s look-up of the cached token screen).
2. At the execution gate the cycle waits for the answer for **at most 2.5 s from the request start** (`JEV_WAIT_BUDGET_MS`). The request keeps running after the budget and still fills the cache.
3. `resolveJevControl` turns the outcome into one of three results:

| Situation | Result |
|---|---|
| Explicit NO: `trade_decision` p(yes) under the preset floor, a toxicity veto, or an extreme regime misfit | **Rejected**: the candidate is paused and the reason is logged. |
| The cached token screen flags a token on the candidate at or above 0.7 (copycat or scam) | **Rejected**, even if Jev says YES or is down. |
| A usable live YES, or a recent cached YES for the same trade | **Accepted**, with the size cap applied. |
| Timeout, 429/5xx, network error, malformed or stale answer, no usable cached answer | **Fail-open**: the engine's own verdict stands and the candidate continues to the unchanged gauntlet, exactly as it would with Jev OFF. Journaled, not spammed into the decision log. |

Jev being slow or down therefore never stalls a legal trade, and Jev can only ever remove or shrink a candidate: a missing answer cannot make a trade bigger or riskier than the engine proposed. Protective sells and stops are engine-owned and bypass the Jev seam.

### Stale-while-revalidate cache

Every parsed answer (accept or reject) is remembered under a coarse trade identity: kind, token contracts, arb intent and ordered pool IDs. The SUGGEST poll warms it too. A later cycle for the same trade can reuse it while a fresh request refreshes it:

- A cached **YES** lives 30 s and applies only to an equal-or-smaller candidate with no materially worse impact, edge or liquidity than the one Jev judged. It is never reused if it was judged under a looser confidence floor than the current preset's.
- A cached **NO** lives 20 s and blocks the same trade regardless of amount.
- Anything outside that envelope is a new question for Jev.

## The structured decision

Jev answers up to four independent typed questions about the one candidate, in a single request (no more than 32 questions and 64 KB per request):

| Question | Type | Effect |
|---|---|---|
| `trade_decision` | Noul | Required. p(yes) below the preset floor is NO. |
| `toxicity` | Noul | At or above 0.7: veto. At or above 0.5: size capped to a quarter. |
| `regime_fit` | Noul | Below 0.15: veto. Below 0.4: size capped to a half. |
| `size_bucket` | Choice (quarter / half / full) | Buy and swap only. A cap on the engine amount (25% / 50% / 100%). |

Only `trade_decision` is required. A missing or malformed optional answer is ignored: it never blocks and never enlarges. The size cap is always clamped to `[0.25, 1.0]` and applied as `engineAmount × fraction`, so it can only shrink the candidate; if the capped amount falls under the deterministic minimum trade the candidate is paused. Atomic arb has no size to cap.

The state Jev sees includes the deterministic candidate (token contracts, amount, USD notional, expected output and net edge, impact, liquidity, pool IDs, hops), the pools that route crosses (fee tier, tick spacing, TVL, 24 h volume, fee APR proxy, whether either side is SAT), the deepest books across venues plus the SAT books, size-to-liquidity, the cached token-screen scores for unknown tokens, regime, danger, position, session results and risk limits. No keys, memos or signed transactions.

### Confidence floor follows the risk preset

The floor is derived from the active preset's own engine confidence floor so the two can never disagree about selectivity:

| Preset | Engine floor | Jev floor |
|---|---|---|
| Conservative | 75% | 0.85 |
| Balanced / Standard | 70% / 65% | 0.75 |
| WAX Micro Active / High | 55% / 45% | 0.70 |

The Jev floor only filters Jev's answer. It never relaxes an engine gate. p(yes) is a software threshold, **not proof of real-world accuracy**; calibration must be measured from outcomes.

### Why Jev chose this

Each CONTROL decision writes a plain-language line (`describeJevDecision`) to the decision log and the evidence journal, for example *"Jev accepted buy WAX→LEEF via pool 217 · p(yes) 0.91 · floor 0.75 · size 50%"*, or the reason for a rejection (under the floor, toxicity, regime fit, token screen). The AI desk shows the same line next to the typed answers.

## Token screen on the bot path

The same advisory screen the swap desk uses (`POST /api/token-risk`, routed through the shared Signer Jev gateway, with a legacy direct key only as a server-side fallback) feeds the bot through `jev-toxicity.ts`: results are prefetched without blocking, cached for six hours, and only an explicit cached high-risk score (0.7 or above) can veto a candidate. Known tokens (WAX, LEEF, SAT on `sattoken1111`, stables and so on) are never screened. If the screen is down, slow or unconfigured the cache stays empty and nothing is blocked.

## Pools 13234 and 13238

These two pools are no longer permanently banned. They are treated like any other pool: the existing dust filters, liquidity and impact limits, pool-share cap and `min_out` apply, and tiny pools stay out until they grow.

## AI Helper learning contract

The Helper receives aggregate execution evidence, pool profiles and the structured Jev history. `jevEvidence` now contains:

- proposal counts and mean model-reported confidence by action and regime;
- `control`: CONTROL gate verdicts (accept / reject / fail-open), vetoes by source (live, cache, token screen), the mean accepted size cap, and, for rejected candidates, the counterfactual outcome label (`TRUE_HOLD` / `FALSE_HOLD` / `NEUTRAL_HOLD`) when one exists;
- `attribution`: realized PnL paired with Jev verdicts, from matching execution records only. A swap or arb is attributed by its own cycle; a sell is attributed to the buy that opened the position (the bot holds one position at a time); a sell with no buy in the journal window is `unattributed`. Live and paper are reported separately.

Treat attribution as evidence to inspect, not proof that Jev caused a result: samples are small and confidence is uncalibrated.

The Helper may propose only the bounded learning artifact types supported by the Learning Governor (`POOL_SLIPPAGE_PROFILE`, `POOL_SIZE_MULTIPLIER`). The Governor validates, shadow-tests and controls promotion. The Helper cannot edit hard risk limits, wallet permissions, signing logic or transaction policy.

## What CONTROL needs to run

Jev CONTROL runs inside the browser bot loop. **It only works while the tab is open and the bot is running.** Closing or suspending the tab stops trading and Jev, and an open position stays on-chain, unmanaged, until you come back. The AI desk shows this honestly and warns when the tab is hidden or the bot is stopped.

## Operating recommendation

1. Validate the configuration in paper mode and replay recorded market fixtures.
2. Run Jev in SUGGEST against live data and review its candidate judgements and dry-runs.
3. Enable Jev CONTROL only when the verdicts, size caps and fail-open lines in the journal behave as expected.
4. Enable AI Helper CONTROLLED LEARNING after sufficient execution evidence exists.
5. Review the Jev evidence (verdicts, vetoes and their counterfactuals, attribution), promoted artifacts, realised slippage, net edge and drawdown regularly.

Jev CONTROL is session-only: it is not persisted, and a full browser reload returns it to OFF. Any previously persisted CONTROL setting is reset to OFF by the v3 store migration. The AI Helper learning mode may remain configured across reloads because it only submits bounded proposals to the deterministic governor.

Never interpret the two AI controls as permission to bypass deterministic limits or to change live wallet authority. Production deployment and key/permission changes are separate release decisions.
