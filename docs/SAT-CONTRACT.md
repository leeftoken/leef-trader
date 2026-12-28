# SAT treasury tab (leeftrader contract link)

Status: **deployed on WAX mainnet** (Oct 23 2026, `smartatrader` + SAT token `sattoken1111`, admin 2-of-3 `smartaadmin1`, low caps, not audited); the tab shows "not deployed" until `get_code_hash` on the account is non-zero.

SAT staking is a separate live contract, `smartastake1`. Override the defaults with `VITE_SAT_CONTRACT`, `VITE_SAT_TOKEN_CONTRACT`, and `VITE_SAT_STAKE_CONTRACT`.

- Contract source/spec: private repo `leeftoken/leef-trader-tg`, `contracts/` + `docs/CONTRACTS.md`.
- Account: `VITE_SAT_CONTRACT`, default `smartatrader` (owner choice; 12 chars, regular `newaccount`).
- Reads (`get_table_rows`): `plans`, `splits`, `buckets` (scope = bucket name), `lps`, `subs` (lower_bound = user), plus `smartastake1` `stakes` and `config`. Alcor lock proof: `swap.alcor` `locks`.
- History (Hyperion `get_actions`, filter `<contract>:logrevenue,logsub,logswap,loglp`) — next step for an activity feed.
- Writes, both signed in the user's existing WharfKit session (Cloud Wallet / Anchor):
  - Subscription: `transfer(user → smartatrader, plan price, "sub:<plan>")`.
  - Compound: one transaction with `smartastake1::claim { owner }` and then `sattoken1111::transfer` to `smartastake1` with memo `stake`. See [Compound](#compound).
- No treasury actions (buyback, addlp, payout, pause) are built or signed by the web app.
- Code: `src/lib/sat/contract.ts`, `src/lib/sat/tiers.ts` (+ tests), `src/components/terminal/sat-desk.tsx`, tab `sat`.

## Membership tier

`resolveSatTier` reads the connected account's `smartastake1` stake and `smartatrader` subscription. The higher of the two results wins. An expired subscription does not count.

| Tier | Stake | Active plan ids |
|---|---|---|
| Free | below 10,000 SAT, and no qualifying plan | none, or an unknown / malformed plan id |
| Staker | ≥ 10,000 SAT | 1 or 11 |
| Pro | ≥ 100,000 SAT | 2, 3, 12, or 13 |

SAT uses 4 decimals, so the stake thresholds are `amount / 1e4`. An unknown plan id stays Free unless the stake itself qualifies. The desk shows the badge, the reason (`via`), staked SAT, and the perk list from `SAT_TIER_META`.

Those perk lines are display copy. `maxStrategySlots` and the Pro `platformFeePct: 0` value are returned by `resolveSatTier`, but the bot and the platform-fee module do not read them. The live platform fee remains the compile-time 0.001% in [PLATFORM FEE](./PLATFORM_FEE.md).

## Compound

`smartastake1::compound` is restricted to the airdrop fund, so a regular staker cannot call it. **1-Click Compound SAT** builds this pair instead:

1. `smartastake1::claim { owner }` for the signing account
2. `sattoken1111::transfer` of the claimable SAT to `smartastake1`, memo `stake`, quantity with 4 decimals

The button is disabled when nothing is claimable. Immediately before the confirm dialog, the desk re-reads `stakes` and `config`. Claimable SAT is stored `pending_rewards` plus the unsettled accrual `amount × (rewardIndex − paidIndex) / 1e18`. `pending_rewards` alone is stale until claim settles. A zero claimable amount builds no actions.

The SAT desk submits the pair with `session.transact`. That path requires a connected Cloud Wallet or Anchor session. `assertActionPolicy` accepts exactly this two-action order and rejects a standalone `claim`, a standalone SAT transfer to `smartastake1`, or `smartastake1::compound`. Paths that go through `dispatchActions` enforce that check before a signer sees the list.
