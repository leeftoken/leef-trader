# Strategies

Strategies live in `src/lib/leef/bot-engine.ts` (`evaluateBot`).
Entries are sized by the [NetEdgeEngine](./NET_EDGE.md) and then scored by
the common Opportunity engine (`src/lib/leef/opportunity.ts`). Strategies
propose intent; they never skip the shared gate. Auto is the orchestrator
that ranks already-scored opportunities by expected value
(`net × execProb × freshness × inventory × calibration`) — not by headline
percent. Exits are never edge-gated (risk actions must always fire).

**Any pair is tradable.** Base and quote accept any liquid universe token
(WAX as base, LEEF as quote, TACO/WUF — whatever books exist). LEEF is the
default beneficiary — LEEF-touching routes win near-ties
(`preferLeefNearTies`, 0.5% band) and the volume engine prefers it when
costs allow — never a requirement, never at a loss, never at market-crashing
impact (the depth guard splits or skips). The manual Quotes desk swaps any
liquid universe token, including same-token round trips (cycles) which are
venue-verified with a guaranteed-no-loss floor before signing.

**Learning-aware sizing.** Governor-promoted artifacts from the evidence
journal can adjust the deterministic math within hard clamps: realized
slippage estimates (0.02–0.75%) feed the cost model, and size ceilings can
shrink (never grow) when a size bucket is proven destructive. Details:
[PHASE2_LEARNING_AUDIT](./PHASE2_LEARNING_AUDIT.md).

**AI assistance.** The analyst reviews strategy config on demand (AI desk)
and auto-reviews the evidence journal every N trades (default 8, settable
5/10/20), proposing typed learning artifacts that shadow-test before they
can affect anything. It never signs, never gates, never trades. Details:
[AI](./AI.md).

## Regime engine + exact-quote gate (Strategy V2 layer)

**Regime engine** (`src/lib/leef/regime.ts`): one deterministic
classification per evaluation from the bot's 30s print series plus the
cross-pool book — `dislocation` (pools disagree ≥ 0.35% — arb territory,
directional entries damped), `trend_up` / `trend_down` (EMA8 vs EMA21
separation measured in units of per-print volatility), `high_vol` /
`low_vol`, `range`, `unknown` (warming up — no vetoes). Every strategy
reads the same verdict:

- **trend_down**: signal buys off, DCA vetoed (never average into a
  downtrend), mean-reversion needs a 3-print hook (falling-knife filter),
  grid damped, spread arb boosted.
- **range**: mean-reversion and grid boosted, signal damped.
- **high_vol**: arb boosted, DCA and growth clips damped.
- **dislocation**: arb boosted most; everything directional damped.
- Regime weights feed Auto's candidate ranking via strategy confidence, so
  the ensemble favors the engine that fits the market. **Vetoes only ever
  suppress entries — exits always fire.**

**Danger score** (`dangerScore` in `regime.ts`): one unified 0–100 defensive
number every strategy shares — book staleness, per-print volatility,
cross-pool disagreement, thin liquidity, and recent execution errors.
Bands: 0–20 normal · 20–40 cautious (0.9× size) · 40–60 reduced (0.8×) ·
60–80 selective (0.5×) · 80+ HOLD (entries only; stop-loss, take-profit,
trailing and manual sells still fire). No strategy may override it.

**One volatility source.** Regime, grid and the cost model all derive from
`realizedVolPerSec` (cost-model.ts) scaled to the observed print cadence —
they cannot disagree about the same tape.

**Regime confidence = agreement, not age.** Sample count only sets the
ceiling. Decisiveness (distance past the classification threshold) and
cross-pool agreement scale it; a 200-print ambiguous tape is not a
confident regime.

**Quote exactness** (`QuoteExactness` in `quote-verify.ts`): `exact` =
Alcor's swapRouter computed the quote (CLMM truth). `fresh_model` =
Defibox/Taco fresh on-chain reserves through the venue's own CP formula —
the contract's math, but reserve drift between read and execution is
unpriced, and the min-out memo is the hard guard. Routes mixing venues are
`fresh_model`. The decision log labels non-exact executions. Route-level
`guaranteedOut` comes only from `combineGuaranteedOut` (splits SUM leg
min-outs; hops take the final leg's) — regression-tested.

**Universal exact-quote gate** (`src/lib/leef/exact-gate.ts` +
`verifyExecutableRoute` in the loop): the route graph prices with
constant-product math, but Alcor is a CLMM — the local quote is never the
execution truth. Before any signer is touched, every entry re-runs its own
thesis on the fresh executable venue quote for the exact size:

- **buy** → `exactEntryVerdict`: exact entry execution cost + modeled exit
  vs the strategy's expected gross and `minNetEdgePct`.
- **swap (growth)** → `verifyGrowthExact`: the treasure-growth firewall on
  exact target deltas.
- **swap (tape / next-hop / volume-x)** → `exactSwapVerdict`: exact net %
  vs the decision's floor (profit ≥ 0, tape ≥ −loss budget), including the
  chain-guaranteed min-out worst case.
- **arb** → already exact: `quoteArbPlan` re-quotes both legs through the
  Alcor router and enforces the profit floor on-chain in the memos.

If the exact quote fails the thesis, the trade dies as HOLD. The four
quantities are modeled separately: expected output, guaranteed (min-out)
output, execution input, and the on-chain protected floor.

**Treasure growth** is different: it does not trade a pair. It grows 1–5
named assets. See [below](#treasure-growth--dont-trade-pairs-grow-assets).

## One-click presets

The bot desk has three controls under **1-Click Profitable Presets**
(`src/lib/leef/presets.ts`). They change strategy and risk settings, or show
a preview. They do not skip the net-edge gate, the exact-quote gate, or the
policy firewall. Risk settings stay locked while the bot is running, and the
Fee-Aware Grid and Dip DCA buttons are disabled in that state.

### Fee-Aware Grid

Sets strategy to `grid` and rewrites risk from the **selected pool's live fee**:

- `gridStepPct` = `max(2.5, feePct × 2 + 1.9)`, so a 0.30% pool steps 2.5%
  and a 1.00% pool steps 3.9%.
- `maxEchoLossPct` = 0
- `minNetEdgePct` = at least 0.15
- `cooldownSec` = at least 30
- `maxTradesHour` = at most 12

The button stays disabled when the selected pool has no usable fee. It does
not assume the old 0.30% default.

### Dip DCA

Sets strategy to `dca` for one-way accumulation:

- `maxEchoLossPct` = 0
- `slippage` = at most 0.6
- `maxImpactPct` = at most 2
- `cooldownSec` = at least 60
- `maxTradesHour` = at most 6

Existing tighter values are kept. The preset does not place an order by itself.

### Farm-Boost LP preview

**Farm-Boost LP Preview** is a dry run. It does not add liquidity and does
not stake. The preview uses the selected pool from the live snapshot: pool
id, pair, fee, tick spacing, and the tick derived from `sqrtPriceX64`. If
that pool is missing or has no usable sqrt price, the button stays disabled.
It does not substitute pool 217 or a hardcoded tick.

Defaults: notional = `max(10, risk.maxPositionUsd)`, range ±35% (clamped to
10–80%). Ticks are aligned to the pool's live tick spacing, or to the fee-tier
spacing when the snapshot has none (500 ppm → 10, 3000 ppm → 60, otherwise
200). The 50/50 split, worst-case entry fee, daily/monthly yield, and
breakeven days are estimates. Yield uses that pool's live **fee APR only**.
Farm incentive APR is not in the snapshot, so the preview says it is omitted.

The signing helpers can stake a farm position: `signAndPushStakePosition`
calls `swap.alcor::stake { incentiveId, posId }`, and
`signAndPushAddLiquidity` can append `swap.alcor::stakelastpos { incentiveId }`
so a newly created position is staked in the same transaction. The current
liquidity desk add flow does not pass a farm incentive, and the Farm-Boost
button does not call those helpers.

## Strategy matrix

| Strategy | Entry logic | Exit logic | Cost awareness | Liquidity awareness | Verdict |
|---|---|---|---|---|---|
| Signal rider | 7-indicator vote (BB/MACD/RSI/EMA/Stoch/VWAP) flips bullish with confidence ≥ `minConfidence` (65) **on two consecutive prints** | vote flips sell, TP, SL, trailing | ✅ full cost model via NetEdgeEngine | ✅ impact cap + edge sizing | KEEP (edge-gated since Phase 2b) |
| Mean reversion | RSI ≤ 30 **and** %B ≤ 0.1 (tag of the lower band) **and** BB width ≥ 2× round-trip cost | RSI ≥ 62 or %B ≥ 0.9, plus guards | ✅ expected move = 70% of measured distance to midline | ✅ same | KEEP |
| Spread arb | two WAX books diverge ≥ `minEdgePct` (0.45%) + slippage headroom; **both legs must be hot/fresh pools** | atomic — same transaction | ✅ exact: Alcor CLMM re-quote, on-chain min-out floor | ✅ router legs carry real depth | KEEP (floor now enforced on the actual memos) |
| Grid stepper | price drops one adaptive step below the anchor (step sized off the **book's actual fee tier**, not a hardcoded 0.3%). The Fee-Aware Grid preset raises the step to at least 2.5% from the selected pool's live fee | price rises one step above the anchor sell | ✅ expected = 80% of one step vs round-trip costs | ✅ same | KEEP |
| DCA accumulator | every ~5 min (20× adaptive cooldown) until position cap; **refuses clips when the accumulated bag's exit route already exceeds the impact cap**. The Dip DCA preset sets one-way risk (`maxEchoLossPct` 0, longer cooldown, fewer trades per hour) | TP / SL / trailing | ✅ entries still must clear net edge | ✅ same + exit-impact preflight | KEEP |
| Volume maker | atomic WAX→LEEF→WAX echo when round-trip cost ≤ `maxEchoLossPct` **and third-party flow is fresh (≤ `volumeFlowGateMin`) and the `$` echo budget is unspent** | atomic — same transaction | ✅ exact quote + on-chain loss-budget floor | ✅ router legs | KEEP (flow-gated + budget-bounded; not wash trading — see below) |
| Unleashed | widest candidate mix (arb, echo, tape, next-hop, signal, meanrev) **EV-ranked through the shared opportunity gate — never random**; admissible = profit intents + flow-gated spread-funded echoes | per-candidate exits | ✅ every candidate is scored (`selectBestOpportunity`) or dropped | ✅ same | KEEP (identity = breadth, not dice) |
| Treasure growth | maximize 1–5 target token counts from whatever you hold (direct, multi-hop, cycle); **regime-weighted, ≥5pp mix gap to convert** | HOLD unless expected target growth clears the firewall | ✅ fees, impact, value-drop cap, harvest floor | ✅ exec probability + impact cap | KEEP (objective = target units, not USD) |

## Notes on hard thresholds (and why they exist)

- `BOT_WARMUP_POINTS = 34` prints — enough for the 26-period MACD slow EMA
  plus signal line to be defined before the vote is trusted.
- `MIN_LEEF_BACKING = 1,000,000` LEEF (`amm.ts`) — pools thinner than this
  misquote routes and can't absorb even micro clips.
- `maxEchoLossPct = 1.5%` default — two 0.3% fee tiers plus impact typically
  cost 0.6–1.5%; below that the echo would always revert.
- `minNetEdgePct = 0.1%` default — WAX micropayments: dust net wins count,
  but the floor is not zero; the engine still refuses negative-EV
  directional entries. Volume is gated by `maxEchoLossPct` (LP-fee budget)
  plus the flow gate below, not by a dollar profit floor.
- `maxQuoteAgeSec = 45s` — the book refreshes every 30s; 45s tolerates
  exactly one missed pull, then fails closed. Freshness keys off
  `max(fetchedAt, spotAt)` (fix F0): a hot pool re-read from chain 2s ago
  never scores as stale just because the last full API pull is old.
  Freshness is per-SNAPSHOT (a hot-pool patch freshens the whole snapshot);
  the bound is per-pool: arb requires both legs hot, the volume gate needs
  per-pool third-party flow, and the exact-quote gate re-reads the involved
  rows from chain before signing.
- `volumeFlowGateMin = 10` — volume intents (echo, volume, volume-x tape)
  require a THIRD-PARTY swap on every involved pool within this window and
  FAIL CLOSED to HOLD when flow data is unavailable. On a chain where the
  median swap is $0.005 and pools see 45-minute droughts, printing tape on
  a dead book buys nothing. Flow never gates profit intents (arb, signal…).
- `echoBudgetUsd = $5` — session cap on `stats.echoCostUsd`; once spent,
  volume intents stop until the session resets.
- `minConfidence = 65` + 2-print confirmation — on dead books the price
  series is a step function and one print can fake a confident vote, so
  signal entries require the blend to vote BUY on two consecutive prints.
- `minEdgePct = 0.45%` — quote→sign latency is 2–4s and the arb is enforced
  on-chain, so a higher floor only skips dust. Both arb legs must be
  hot/fresh pools (recently table-read): stale aux books create phantom
  spreads.
- `GROWTH_MIX_GAP_MIN_PP = 5pp` — growth converts/rebalances only toward a
  treasure whose wallet gap is at least 5 percentage points; near-balanced
  wallets don't churn fees.

## Volume maker is not wash trading

The echo is a real economic trade: it pays the spread and fees out of a
user-configured budget, enforced **on-chain** (the return leg's min-out makes
the transaction revert if the round trip would cost more than the budget).
When a cross-pool spread exists, the echo can be net-profitable. It never
hides its cost: `volumeUsd` and `echoCostUsd` are tracked separately in the
bot stats. Per the project philosophy, volume is never the objective
function — the budget exists so volume, when it happens, is bought at a
known, bounded price.

**Flow gate (2026-09 discipline pass).** Echoes/tape additionally require
evidence the book is alive: a third-party swap on every involved pool within
`volumeFlowGateMin` minutes (default 10), with the bot's own swaps excluded
from the flow tracker, and a session echo budget (`echoBudgetUsd`, default
$5) that stops volume intents once spent. No flow data → FAIL CLOSED to
HOLD. This applies to volume intents only; profit intents (arb, signal,
meanrev, grid, path/cycle, growth) are never flow-gated. Unleashed keeps
its wide candidate mix but routes every candidate through the same scoring
+ reject gate as Auto and picks the highest expected value — the dice are
gone; the only admissible volume intent there is a flow-gated,
spread-funded (net ≥ 0) echo.

## Predicted vs realized edge (calibration)

Every closed trade records, per strategy: predicted net edge at entry,
realized edge at exit, P&L, win/loss, and execution latency
(`stats.byStrategy`). After 3+ fills, `calibrationHaircut = clamp(realized/predicted, 0.3, 1.15)`
haircuts that strategy's expected value so a thesis that promised +0.8% and
delivered +0.1% no longer wins the Auto ranking. This is adaptive
calibration, not an LLM in the loop.

## Treasure growth — don't trade pairs. Grow assets.

`src/lib/leef/growth-engine.ts` (`planGrowthAction`). The user names 1–5
treasures and a mix (e.g. LEEF 60 / WAX 30 / TLM 10) plus a mode:

| Mode | Clip | Acquire drop cap | Harvest floor | Idea |
|---|---|---|---|---|
| Max | ~85% of a holding | 2.4% | 0.35% | Deploy working capital when a strong opportunity appears |
| Balanced (default) | ~55% | 1.2% | 0.75% | Protect a reserve; seek edge, don't chase it |
| Compound | ~22% | 0.85% | 1.1% | Tiny conversions and cycles. Small edges, rebuilt every fill |

**Objective:** weighted target-token growth (target units), haircut by
execution probability, quote freshness, impact **and the market regime
weight** (`regimeWeight(regime, "growth")` — wired into `regimeFactor`;
high-vol regimes scale candidates down, uptrends up). Mix gaps are
**wallet-relative** ("LEEF 70%" = 70% of the whole portfolio), so a wallet
full of USDC shows a huge LEEF gap — that working capital is exactly what
the engine wants to deploy. Underweight treasures score higher. Converts
and rebalances require a destination gap of at least **5 percentage
points** (`GROWTH_MIX_GAP_MIN_PP`) — near-balanced wallets don't churn fees.

**Exact-quote gate (graph proposes, venue decides):** the candidate's
growth thesis is re-run on the fresh venue quote for the exact size before
any signer is touched (`verifyGrowthExact` in the loop, via
`verifyExecutableRoute`). If the real output no longer grows the treasure
within the firewall caps, the trade dies as HOLD. The GrowthScore shown in
the UI is display-only — the firewall is the permission layer,
expectedGrowth is the ranking key.

**Constraint (anti-destruction):** never execute just because the token
count goes up. A fair AMM convert into treasure may pay the LP fee
(`acquireDropCapPct`); dumping treasure, harvesting, or thin-book impact
must still clear a tighter value-drop cap, impact cap, exec floor and
minimum expected growth. Harvesting a target (LEEF → … → more LEEF)
requires a cycle gain above the mode's harvest floor — directional risk
is explicit.

**HOLD is a successful decision.** The desk prints a why:

```
HOLD
Best opportunity: WAX → LEEF (convert)
Expected growth units $0.0012
Blocked: execution probability 41% < required 55%
No trade.
```

Execution still uses the existing swap path (fresh Alcor quote, governor,
policy, no rebroadcast). After every fill the market graph is rebuilt.

The engine never promises that the token will grow. It continuously seeks
positive expected target growth and chooses HOLD when the book does not
offer a sufficiently strong opportunity.

## Adaptive cooldown

`adaptiveCooldownSec`: spread/volume re-arm at 0.5× base (atomic round trips
are self-contained), DCA at 2× (slow by design), any strategy at 1.5× after
a losing trade. Hard floor: 10s — matches the Live book pull.
