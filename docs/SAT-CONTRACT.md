# SAT treasury tab (leeftrader contract link)

Status: **deployed on WAX mainnet** (Oct 23 2026, `smartatrader` + SAT token `sattoken1111`, admin 2-of-3 `smartaadmin1`, low caps, not audited); the tab shows "not deployed" until `get_code_hash` on the account is non-zero.

- Contract source/spec: private repo `leeftoken/leef-trader-tg`, `contracts/` + `docs/CONTRACTS.md`.
- Account: `VITE_SAT_CONTRACT`, default `smartatrader` (owner choice; 12 chars, regular `newaccount`).
- Reads (`get_table_rows`): `plans`, `splits`, `buckets` (scope = bucket name), `lps`, `subs` (lower_bound = user). Alcor lock proof: `swap.alcor` `locks`.
- History (Hyperion `get_actions`, filter `<contract>:logrevenue,logsub,logswap,loglp`) — next step for an activity feed.
- Write: the user's own subscription payment, `transfer(user → contract, plan price, "sub:<plan>")`, signed in the user's existing Wharfkit session (Cloud Wallet / Anchor). No treasury actions (buyback, addlp, payout, pause) are built or signed by the web app.
- Membership: `resolveSatTier` (`src/lib/sat/tiers.ts`) reads `smartastake1::stakes` and an unexpired `smartatrader::subs` row. Staker is ≥ 10,000 SAT staked or plan 1 or 11. Pro is ≥ 100,000 SAT staked or plan 2, 3, 12, or 13. The higher of the stake tier and the plan tier wins. Unknown plan ids stay Free unless the stake qualifies. The desk shows the badge, staked SAT, and perk list. `maxStrategySlots` and the Pro `platformFeePct: 0` are display metadata; the bot engine still uses the global 0.001% platform fee and does not enforce slot caps from the tier.
- 1-Click Compound SAT re-reads the stake row and config, computes claimable units (`pending_rewards` plus unsettled `amount * (rewardIndex - paidIndex) / 1e18`), confirms the quantity, then signs `buildCompoundSatActions`: `smartastake1::claim { owner }` and `sattoken1111::transfer` to `smartastake1` memo `stake`. `smartastake1::compound` is the airdrop-fund action and is not what this button sends. SAT contracts are not independently audited; the desk says so.
- Code: `src/lib/sat/contract.ts` (+ tests), `src/lib/sat/tiers.ts`, `src/components/terminal/sat-desk.tsx`, tab `sat`.
