# Trading Engine

The decision pipeline, as implemented. Expensive work only happens for
opportunities that survive the cheap stages.

## The multi-stage pipeline

```
STAGE 1  cheap market filter      snap.source === "live", priced book,
                                  quote age ≤ maxQuoteAgeSec
STAGE 2  opportunity detection    strategy logic on the cached 30s series
                                  + cached pool book (no network)
STAGE 3  net edge + optimal size  NetEdgeEngine over the SAME cached book —
                                  constant-product math, no network calls
STAGE 4  risk validation          impact/position/hourly caps, cooldown,
                                  drawdown/goal stops
STAGE 5  resource preflight       WAX CPU/NET/RAM (live only)
STAGE 6  fresh exact quote        Alcor CLMM router — only now do we spend
                                  an API call (arb always; swaps at sign time)
STAGE 7  execution policy         transaction policy firewall
STAGE 8  sign + broadcast         session key or external wallet
STAGE 9  confirmation + reconcile Hyperion get_transaction → actual transfers
STAGE 10 journal + calibration    decision log, predicted-vs-realized edge
```

## The decision engine

`evaluateBot(input)` is **pure**: same input → same decision, no I/O. All
network/chain effects live in `use-bot-loop.ts`. That separation is what
makes the bot testable and the desk's dry-run preview possible.

Decision kinds: `buy` (sized entry with edge verdict), `sell` (exit),
`arb` (atomic plan), `hold` (do nothing — a successful outcome), `stop`
(session goal / drawdown reached).

## Desk preview parity

The desk's dry-run preview uses wall-clock quote freshness and the same
third-party flow states and persisted echo-cost budget as the live evaluator.
A previewed candidate is still subject to any later execution-only gates,
including Jev CONTROL approval, exact venue quotes, resource checks and the
shared live-capital recovery lock. A preview is not a promise that an order
will be submitted.

## Opportunity dedup

- The bot is single-flight: one trade in flight, then a cooldown
  (`adaptiveCooldownSec`: 0.5× for spread, volume, and Unleashed; 0.75×
  for Treasure growth; 20× for DCA; ×1.5 after a losing trade; floor 10s).
- The rebalancer defers any leg that would **sell LEEF while the bot holds an
  open LEEF position** — same wallet, same market event, one actor at a time.

## Rebalancer

`src/lib/leef/rebalance.ts` — priority ladder (default:
bridged-USDC → WAX → LEEF). Dust sweep consolidates off-ladder tokens worth
≥ `minDustUsd` into the highest-priority routable ladder token; drift repair
moves value upward when a lower-rank token exceeds its geometric target share
by `driftPct`. Every leg is quoted by the Alcor router with an impact cap;
all legs execute as ONE atomic transaction. Scheduler: `intervalSec`
(default 600s).

## Profit-only Auto and arb guardrails

`DEFAULT_RISK.maxEchoLossPct` is **0** and `minNetEdgePct` is **0.15**.
Auto (`evaluateBot`, `case "auto"`) ranks profit candidates and HOLDs when
none clear. It does not fall back to a volume echo or LEEF tape. Volume
Maker is an explicit strategy, and the desk warns that it pays LP fees.
Unleashed may still add a flow-gated, spread-funded echo (`net ≥ 0`) only
when `maxEchoLossPct > 0`.

Before a live arb is signed, `validateArbQuote` (`arb-guard.ts`) refuses:

- a same-pool or overlapping-router round trip (volume echoes may set
  `allowSamePool`);
- any hop whose fee is ≥ 1% unless the gross spread is above 1.5%;
- a post-fee net below `max(0.15%, minEdgePct, minNetEdgePct)`.

Profit arbs cap the buy-leg slippage at 0.25% (`quoteArbPlan`) so leftover
base dust stays small. The on-chain min-out floor is still checked on the
memos.

## One-click presets

The bot desk applies two persisted presets. **Fee-Aware Grid** sets
strategy `grid`, `maxEchoLossPct: 0`, `minNetEdgePct` at least 0.15, and
`gridStepPct` to `max(2.5, 2 × pool fee + 1.9)` from the selected pool's
live fee. **Dip DCA** sets strategy `dca`, `maxEchoLossPct: 0`, slippage
≤ 0.6%, impact ≤ 2%, cooldown ≥ 60s, and at most 6 trades/hour.

**Farm-Boost LP Preview** is a dry run of the selected live pool
(`buildFarmBoostPreviewFromSnapshot`). It shows a 50/50 split, fee-aligned
ticks, fee-APR yield, and a worst-case entry cost. Farm incentive APR is
not in the snapshot, so it is omitted. The preview button does not
broadcast. Liquidity adds still go through the pools desk
(`signAndPushAddLiquidity`). An optional same-tx farm stake would append
`swap.alcor::stakelastpos { incentiveId }`; staking a known position is
`swap.alcor::stake { incentiveId, posId }`. Those signers exist; the
preview card does not call them.

## Failure modes (all fail closed)

Router down / unrouted → hold or error log, no trade. Stale book → hold.
Exhausted WAX resources → hold with reason. Policy violation → throw before
signing. Broadcast error → decision log + toast, no state change. Tx failed
on-chain (quorum, below) → treated as no-trade and the lock releases. Tx
status unknown → capital stays locked; the router estimate is never booked
as the fill. Wallet sync does not clear the lock or repair the position.
Three consecutive losing closes (`goals.maxConsecutiveLosses`, default 3)
return `stop` until the operator resumes. See
[Live capital recovery](#live-capital-recovery).

## Live capital recovery

One live trade at a time. The guard is `src/lib/wallet/trade-cycle.ts`,
persisted at `localStorage` key `leef-live-capital-lock-v1`. Paper mode
never takes it.

| Phase | New live trade | How it ends |
|---|---|---|
| `signing` | blocked | `abortSigning` if the prompt ends before a broadcast; otherwise the signer advances it |
| `broadcasted` / `reconciling` | blocked | confirmed transfers, a quorum failure, absence proof after expiry, or force-clear |
| `unknown` | blocked | same paths as broadcasted |
| `blocked` | blocked | interrupted-signing confirmation when there is no txid; force-clear also releases this phase |
| `idle` | allowed | the storage key is removed |

`liveCapitalBlocked()` is true for `signing`, `broadcasted`, `reconciling`,
`unknown`, and `blocked`. A second live submission is refused until that
exact lock is settled. `markConfirmed` and `markFailed` both return the lock
to `idle`; they do not leave a persisted confirmed phase.

### What a timeout actually does

`sign.ts` hashes the packed transaction **before** `push_transaction`. On
`BroadcastTimeoutError` it calls `markUnknown(txid)` and throws
`TRANSACTION_UNKNOWN`. There is one submission. The retry policy
(`retry-policy.ts`) classifies `TRANSACTION_UNKNOWN` as `retry: "none"`.
Nothing re-signs or re-broadcasts.

The bot loop (`use-bot-loop.ts`, `retainUnknownBroadcast` / `pollUnknown`)
then:

1. Writes one live `execution` journal row with `status: "unknown"` and the
   code-generated candidate (not a chain guess).
2. Polls Hyperion with `reconcileTransfersLater` (10 tries, 900 ms apart,
   15 s budget). Inclusion without parsed transfers stays unknown.
3. If the txid is still pending, waits 15 s and polls again while this tab
   is open. The timer only reads history.

Re-marking the same unknown txid does not restart `since`. Expiry is
measured from the first time the lock was taken, so a reload or another
poll cannot push the window out forever.

Any saved 64-hex txid reloads as phase `unknown`, including a broadcast
that had not finished reconciling. The saved `expiresAt`, when present and
plausible, reloads with it. Automatic resume
(`resumeUnknownTradeRecovery`) runs only in the `unknown` phase, so the
same page's in-flight `broadcasted` / `reconciling` path does not also
insert a journal row. Resume requires live mode, `canSign()`, and the
account stored on the lock when one was saved. A missing journal row is
restored from the persisted non-secret intent (`recovery-journal.ts`).
Chain activity alone never creates that row. If a live execution row for
the txid already exists, restore leaves it alone.

### Expiry: a transaction that never landed

A WAX transaction can only be included before its own `expiration`. The
session-key signer stamps `SESSION_KEY_EXPIRE_SECONDS` (90) and records
that time with `noteTxExpiry` before broadcast. An external wallet records
the expiration from the SDK's resolved transaction when it returns one.
If `expiresAt` is missing, not finite, or more than 60 minutes after
`since`, the fallback is `since + 120s` (the wallet SDK default). Absence
is eligible at that effective expiry plus `ABSENCE_INDEXER_BUFFER_MS`
(60s). With no recorded expiry the floor is 3 minutes. A session-key drop
is eligible 60s after its 90s expiration, not after an hour.

`autoClearExpiredAbsent` (`expiry-recovery.ts`) is read-only. It releases
the lock only when `absenceVerdict` is `absent`:

- no queried Hyperion host reports the transaction present;
- now is past the eligible time (the tx can no longer be included);
- at least two distinct hosts (`MIN_ABSENCE_WITNESSES`) return a clean
  not-found for this txid: `executed: false`, matching id, no actions, and
  a last-indexed block time;
- every counted witness has indexed chain time through the eligible time
  (a stale indexer does not count);
- the device clock and that indexed chain time agree within 10 minutes.

One witness, a host that knows the tx, a clock skew, or a still-open
expiry window leaves the lock in place. The check asks up to five
non-disabled history hosts and never broadcasts. While the window is
closed, `pollUnknown` tries this before it marks the tx unknown again.
On reload, resume tries it before restoring a journal row, and only after
`canSign()`. **Inspect & reconcile** calls the same function once the
connected account matches the lock.

A successful auto-clear calls `markNeverExecuted` for that exact txid,
writes a `decision` / `error` journal row naming the witness hosts, and
does not book a fill. It does not rewrite the unknown `execution` row into
a confirmed or failed fill. If the operator had left the bot running,
`resumeAfterVerifiedSettlement` may start that session again.

### What is allowed to unlock

Settlement of a transaction the chain did see is `reconcile.ts` + `chain.ts`:

- **Executed** is single-source chain truth, but a fill is booked only when
  Hyperion also returns parsed transfers. Empty transfer lists stay unknown.
- **Failed** needs agreement from at least two RPC history endpoints
  (`quorumTxStatus`) or two Hyperion indexers (`hyperionTxVerdict`). One
  failed answer, or any executed/failed disagreement, stays unknown.
- RPC `hard_fail` / `soft_fail` from that quorum releases the lock and books
  no fill.
- Confirmed transfers go through `assessUnknownExecution`
  (`recovery.ts`). Amounts come from parsed account transfers and the saved
  cost basis. The router quote is never used as the fill.
- The position update and `recoveredTxids` marker are one store write.
  `stateApplied` on the intent, or a txid already in `recoveredTxids`,
  means a reload finishes the journal only — the fill is not applied twice.
- `settleUnknownExecution` then collapses equivalent journal rows onto one
  confirmed row. The lock clears only after that, via `markConfirmed` /
  `markFailed` for that exact txid.

If the position is already verified and the saved execution rows agree with
the chain output (`liveExecutionOutcomeMatchesChain`, within `1e-12`), a
failed IndexedDB write does not keep the engine locked. Conflicting rows
still fail closed.

`assessUnknownExecution` refuses the automatic path when it cannot
reconstruct the position unambiguously. Typical blocks: no unique live
`unknown` execution row, ambiguous token contract, buy/sell that no longer
matches the configured base/quote, debit that is not the saved `amountIn`,
a paper position in the way of a live fill, a sell that is not the full
saved live position, a swap that changes the open base inventory, or an arb
that is missing either Alcor base leg. Platform-fee transfers to
`smart.ass` are excluded from the arb's swap input. Anything that fails
stays locked; the bot reason quotes the assessment.

When `pollUnknown` applies a recovered fill, it also calls
`settleRecoveredPnl` on those confirmed transfers. That books realized
P&L, estimated LP fees, the platform fee, and (for a volume strategy)
echo cost through `recordResult` / `recordVolume`. A slow indexer cannot
skip the session-loss breaker, the 3-loss auto-stop, or the echo budget.
The bot desk Net P&L card shows gross, LP fees, platform fee, and the
loss streak.

### Force-clear

Indexers can be slow, rate-limited, or split. The bot desk's **Force clear
lock (I checked waxblock.io)** is a second click. `forceClearLock` runs
only when `confirmed: true`, and only from `broadcasted`, `reconciling`,
`unknown`, or `blocked`. It does not touch `signing` or `idle`. It does
not ask the chain. `forceClearLockWithJournal` writes a `decision` /
`error` row labelled `MANUAL OVERRIDE`. If that transaction did execute,
its fill is not booked and the next live trade can run against a stale
position. Use Inspect & reconcile instead when waxblock shows the trade.

The same button is on the card for a txid-less `blocked` lock, including
`corrupt-storage`. The interrupted-signing confirmation below does not
clear a malformed record; force-clear does, and it journals the override.

### After a verified settlement

`start()` sets `resumeAfterRecovery`. `stop()` clears it, and that choice
is what gets saved — `running` itself is not persisted, so a reload always
comes back stopped until settlement finishes. A strategy halt is separate
and still needs the desk's manual resume. When the lock releases,
`resumeAfterVerifiedSettlement` starts the previous session only if the
flag is set, there is no strategy halt, and capital is no longer blocked.
The v16 migrate does not copy the flag. A save that does not carry it
falls back to resumable when the capital lock still holds a trade intent.

### Operator checks

The bot desk shows **Live · recovery locked** while `liveCapitalBlocked()`
is true. Switching to paper does not sign and does not clear the lock.

**A txid is on the card**

1. Open the waxblock.io transaction link on the card before deciding the
   trade is gone.
2. Reconnect the same WAX account in live mode. A lock saved with an
   account refuses inspection from a different one, and the Inspect button
   stays disabled until they match. The wallet account is not persisted, so
   a reload needs the session key re-imported or the Anchor / Cloud Wallet
   session restored. Session keys do not survive reload. That reconnect is
   also what restarts the 15s poll: `resumeUnknownTradeRecovery` requires
   `canSign()`.
3. **Inspect & reconcile** runs the same read immediately. It does not
   broadcast, and it does not itself check `canSign()` once the account
   matches.
4. Before the eligible time the notice names when the tx could still land
   and says it will clear automatically afterwards. After that, two clean
   not-founds clear the lock with no fill. One indexer, a clock more than
   10 minutes off chain time, or a host that still lists the tx keeps the
   lock.
5. If the notice says automatic recovery was blocked, do not delete the
   lock. The reason names the mismatch (pair, position, token contract,
   conflicting journal).

**No txid, and the card offers a confirmation**

The cause is `interrupted-signing`: a wallet prompt ended before a txid was
saved. Open the account on waxblock from the interrupted time and look for
an unexpected transfer to `swap.alcor` or a prompt that is still pending.
**Confirm unlock** calls `confirmInterruptedSigningNoBroadcast` only for
that account, only with no txid, and only for this cause.

**Malformed lock**

Unparseable storage, or a non-finite `since`, becomes
`blockedCause: "corrupt-storage"`. The confirmation button will not clear
it; the banner says the record cannot be self-cleared that way. Force-clear
still can, and it writes the manual-override journal row. Do not delete
`leef-live-capital-lock-v1` to force another trade. That skips the journal
and drops the guard against a second spend of capital whose first
transaction may still land.

## Latency

Every live close records sign→reconcile latency into the strategy's
calibration record (`latencyMsSum`). A full latency breakdown dashboard is
PLANNED; today the number is in the data, not yet in the UI.
