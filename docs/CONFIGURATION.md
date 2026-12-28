# Configuration

**There are no environment variables.** The app is fully client-side; every
knob is a persisted setting (zustand → localStorage) with a documented
default. Nothing secret is ever stored.

## Bot goals (`store/bot.ts` → `goals`, defaults in `DEFAULT_GOALS`)

| Key | Default | Meaning |
|---|---|---|
| `takeProfitPct` | 6 | Per-position take-profit, %. |
| `stopLossPct` | 4 | Per-position stop-loss, %. |
| `trailingPct` | 3 | Trailing stop arm + giveback, %. |
| `sessionGoalUsd` | 0 (off) | Stop the bot when session realized P&L reaches this USD amount. |
| `maxDrawdownPct` | 10 | Stop the bot when session equity drawdown exceeds this %. 0 = off (unsafe). |
| `maxSessionLossUsd` | 0 (derive) | Stop the bot when session **realized** P&L reaches −this USD. 0 = use `maxDailyLossPct`. |
| `maxDailyLossPct` | 3 | Session loss stop as % of session-start equity (when `maxSessionLossUsd` is 0). Persists across stop/start until stats are reset. 0 = off (unsafe). |
| `maxConsecutiveLosses` | 3 | Stop after this many closed trades with negative P&L. A zero close leaves the streak; a winner resets it. 0 = off. |

## Bot risk (`risk`, defaults in `DEFAULT_RISK`)

| Key | Default | Meaning |
|---|---|---|
| `minTradeUsd` | 0 | **Minimum** notional per new trade, USD. Converted to quote-token units at the live mark. Not a promise a $0.01 trade is executable. |
| `maxPositionUsd` | 100 | **Maximum** marked position value, USD. Remaining capacity = cap − current market value. |
| `maxImpactPct` | 3 | Reject trades above this price impact. |
| `cooldownSec` | 30 | Base cooldown; adaptive 0.5× (spread/volume/Unleashed), 0.75× (growth), 20× (DCA), ×1.5 after a loss, floor 10s. UI 10s–30m. |
| `maxTradesHour` | 20 | Hourly trade cap (UI slider 1–120). |
| `maxPoolSharePct` | 5 | Cap a position at this % of the deepest **direct** base/quote pool's TVL (fails closed on a direct pool with unknown TVL; pairs without a direct pool rely on `maxImpactPct`). 0 = off. |
| `slippage` | 0.6 | Min-out guard on swap memos (the hard limit, not the estimate). |
| `minConfidence` | 65 | Signal strategy vote threshold, %. |
| `minEdgePct` | 0.45 | Spread arb: minimum profit, enforced on-chain via memo min-outs. |
| `gridStepPct` | 2.5 | Grid step size. |
| `maxEchoLossPct` | 0 | Volume maker: max round-trip cost, enforced on-chain. 0 disables automatic fee-burn. |
| `volumeFlowGateMin` | 15 | Minutes of third-party flow required before a volume intent. 0 disables the gate. |
| `echoBudgetUsd` | 5 | Session cap on recorded echo cost. 0 disables the budget. |
| `minNetEdgePct` | 0.15 | Minimum net edge after ALL modeled costs for any entry. |
| `maxQuoteAgeSec` | 45 | Max book age a decision may act on. Runtime uses `max(this, syncSec + 15)`. |

## WAX risk profiles

The Bot desk offers **Conservative**, **Balanced**, **Standard**, **WAX Micro Active**, and **WAX High Activity** presets. Presets change the persisted risk values; they do not bypass the execution policy or exact router quote.

| Profile | Cooldown | Trades/hour | Max impact | Slippage | Min edge | Max echo loss | Min net edge | Flow gate | Pool share |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Conservative | 60s | 6 | 1% | 0.4% | 0.75% | 0 | 0.15% | 15 min | 2% |
| Balanced | 45s | 10 | 2% | 0.5% | 0.60% | 0 | 0.15% | 15 min | 3% |
| Standard | 30s | 20 | 3% | 0.6% | 0.45% | 0 | 0.15% | 15 min | 5% |
| WAX Micro Active | 20s | 40 | 3% | 0.6% | 0.25% | 0 | 0.15% | 15 min | 5% |
| WAX High Activity | 20s | 60 | 3.5% | 0.6% | 0.25% | 0 | 0.15% | 15 min | 7.5% |

Conservative also tightens goals to 8% drawdown and 2% session loss, and caps hops at 2 and quote age at 30s. Balanced caps hops at 3 and quote age at 35s. Every profile sets `maxEchoLossPct` to 0 and keeps the 3-loss stop. WAX High Activity is the faster scan, not a fee-burn mode. None of these bypass the exact Alcor quote, on-chain min-out, wallet balance, resource checks, or transaction policy.

**Fee-Aware Grid** and **Dip DCA** are separate one-click presets on the same card. They overwrite strategy plus the knobs in [STRATEGIES](./STRATEGIES.md#one-click-presets). Farm-Boost is a preview only.

## Terminal sync (`store/terminal.ts` → `syncSec`)

| Key | Default | Meaning |
|---|---|---|
| `syncSec` | 30 | Seconds between Alcor book pulls. **Live = 10**. Slider 10–60. Persisted. |

## Rebalancer (`store/portfolio.ts` → `settings`, defaults in `DEFAULT_REBALANCE`)

| Key | Default | Meaning |
|---|---|---|
| `intervalSec` | 600 | Seconds between automatic checks (desk slider 10–1800). |
| `minDustUsd` | 1 | Dust below this USD value is left alone. |
| `driftPct` | 15 | Relative drift from target share that triggers repair. |
| `maxLegs` | 3 | Max legs per atomic batch. |
| `maxLegUsdPct` | 25 | Single-leg cap as % of portfolio. |
| `reserveWax` | 2 | WAX kept back for CPU/NET. |
| `slippage` | 0.8 | Router slippage for sweep legs. |
| `maxImpactPct` | 4 | Per-leg impact cap. |
| `ladder` | `waxusdc-eth.token, wax-eosio.token, leef-leefmaincorp` | Priority ladder (Alcor token ids). |

## Cost model (`DEFAULT_COSTS` in `lib/leef/cost-model.ts`)

Not yet exposed in the UI (PLANNED); override programmatically.

| Key | Default | Meaning |
|---|---|---|
| `txCostUsd` | 0.002 | WAX CPU/NET cost per tx, USD (≈0 when staked). |
| `failureProb` | 0.03 | Probability a broadcast reverts (burns the resource cost). |
| `slippageBufferPct` | 0.05 | Expected reserve drift between quote and fill. |
| `latencySec` | 4 | Expected quote→confirm latency (decay input). |
| `decaySigma` | 1 | Sigmas of adverse drift charged over the latency window. |

## Network endpoints

Hardcoded public endpoints with per-host failover — see
[WAX.md](./WAX.md#endpoints). No API keys are required or supported.
