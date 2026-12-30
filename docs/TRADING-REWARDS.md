# SAT trading-rewards campaign (proposal)

> Proposal for owner review. Nothing is paid out by this code. The SAT contracts
> (sattoken1111, smartatrader, smartastake1) are not independently audited.

Public page: `/rewards` on leef-trader.vercel.app. Community: t.me/leefmaincorp.

## Goal
Bring real outside traders and volume to LEEF Trader, which supports LEEF and SAT.
Rewards go only to external wallets.

## Funding
- Source: the `rewards` bucket of `smartatrader` only. The locked 100M SAT is never touched.
- Live bucket on 2026-12-30: 1,435.4478 SAT (plus 44.54 WAX, not used).
- Proposed epoch budget: **50 SAT per weekly epoch**, and never more than 5% of the live
  bucket balance at scoring time. At the current balance that is 50 SAT a week, about
  29 weeks of runway if the bucket is not refilled.

## Epochs
Weekly, Monday 00:00 UTC to Monday 00:00 UTC.

## What counts
A swap counts only if the LEEF Trader platform fee (0.001%, to `smart.ass`, canonical memo)
is paid in the same transaction. Each trade is valued in WAX (the WAX side of the swap).

## Formula
- Trade points = sqrt(WAX value of the trade), summed over the wallet's qualifying trades.
- Wallet points = trade points x tier weight: Free 1.0, Staker 1.5, Pro 2.0
  (tiers from PR #98: Staker at 10k SAT staked, Pro at 100k SAT staked, or an active plan).
- Reward = epoch pool x wallet points / total points.
- Per-wallet cap: 10% of the epoch pool. Overflow is shared by the other eligible wallets.

## Anti-wash rules
- Excluded project/bot wallets: danishcrypto, qu.ui.wam, skgaw.wam, mywaxgallery, dustwizard42,
  niftywarlord, smart.ass, smartabot111, smartatrader, smartafees11, smartaadmin1, smartastake1,
  smartavest11, smartadrop11, gamebreaker1, okxwalletaae.
- Round trips: opposite-direction swaps of the same pair by the same wallet within 15 minutes
  both earn nothing.
- Self-trades: a swap whose output is sent to a different account does not count.
- Minimum account age: 7 days at epoch end (unknown age = not eligible).
- Minimum activity: 3 qualifying swaps on at least 2 different UTC days in the epoch.
- Square-root scoring limits whales and dust-trade splitting gains.

## Payout (separate, owner-approved)
Scoring is off-chain and read-only. `buildPayoutDryRun` produces a list of
`{ to, quantity, memo }` for the owner to review. Nothing is signed or sent.

Important on-chain constraint: `smartatrader::rewardpay` always sends SAT to `smartastake1`
(memo `reward`, the staking reward pot). It cannot pay individual traders. The admin-only
`payout` action can send a bucket balance only to whitelisted destinations (today only
`smartafees11`). Live limits: at most 1% of a bucket per action and 5% per UTC day.
So paying traders directly needs an owner decision, for example:
1. whitelist a dedicated rewards distributor account and pay it from the bucket with the
   admin `payout`, then distribute the approved list from there; or
2. add a contract action that pays a list of traders (needs a contract change and review).
Until then the campaign stays a dry-run leaderboard.
