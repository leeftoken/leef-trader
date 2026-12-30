import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { loadEpochTrades, loadWalletInfo, readRewardsBucketSat } from "@/lib/sat/trading-rewards-chain";
import {
  DEFAULT_RULES,
  EXCLUDED_ACCOUNTS,
  buildPayoutDryRun,
  epochAt,
  epochPoolSat,
  scoreEpoch,
} from "@/lib/sat/trading-rewards";

const fmt = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const sat = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });

/** Public, read-only SAT trading-rewards campaign page. */
export function RewardsPage() {
  const [nowSec] = useState(() => Date.now() / 1000);
  const epoch = epochAt(nowSec);
  const bucket = useQuery({ queryKey: ["rewards-bucket"], queryFn: readRewardsBucketSat, refetchInterval: 60_000 });
  const board = useQuery({
    queryKey: ["rewards-board", epoch.index],
    queryFn: async () => {
      const [trades, bucketSat] = await Promise.all([loadEpochTrades(epoch), readRewardsBucketSat()]);
      const accounts = [...new Set(trades.map((t) => t.trader))];
      const wallets = await loadWalletInfo(accounts);
      return scoreEpoch({ trades, wallets, epoch, bucketSat });
    },
    staleTime: 5 * 60_000,
  });

  const bucketSat = bucket.data;
  const pool = bucketSat != null ? epochPoolSat(bucketSat) : null;
  const result = board.data;
  const dry = result ? buildPayoutDryRun(result) : null;
  const r = DEFAULT_RULES;

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-4 text-sm">
      <header className="space-y-1">
        <h1 className="text-lg font-semibold">SAT trading rewards</h1>
        <p className="text-muted-foreground">
          A weekly SAT reward for outside traders who swap through LEEF Trader. Proposal under review: nothing is paid
          out until the owner approves the budget and each epoch's payout list.{" "}
          <Link to="/" className="underline">Back to the trader</Link> · Community{" "}
          <a className="underline" href="https://t.me/leefmaincorp" target="_blank" rel="noreferrer">t.me/leefmaincorp</a>
        </p>
      </header>

      <section className="grid gap-3 sm:grid-cols-3">
        <div className="rounded border p-3">
          <div className="text-muted-foreground">Current epoch #{epoch.index}</div>
          <div>{fmt(epoch.startSec)} → {fmt(epoch.endSec)}</div>
        </div>
        <div className="rounded border p-3">
          <div className="text-muted-foreground">Rewards bucket (smartatrader, live)</div>
          <div className="font-mono">{bucketSat != null ? `${sat(bucketSat)} SAT` : bucket.isError ? "unavailable" : "loading…"}</div>
        </div>
        <div className="rounded border p-3">
          <div className="text-muted-foreground">This epoch's pool (proposed)</div>
          <div className="font-mono">{pool != null ? `${sat(pool)} SAT` : "…"}</div>
          <div className="text-xs text-muted-foreground">
            {r.epochBudgetSat} SAT fixed, capped at {r.maxBucketShare * 100}% of the bucket
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="font-medium">Rules</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>Only swaps made through LEEF Trader count. A swap counts when the 0.001% platform fee is paid in the same transaction.</li>
          <li>Each trade is valued in WAX. Points per trade are the square root of that WAX value, so bigger trades earn more, but less than proportionally, and one whale cannot take the pool.</li>
          <li>Round trips: if you swap a pair one way and back the other way within {r.roundTripWindowSec / 60} minutes, both swaps earn nothing. Swaps whose output goes to a different account do not count.</li>
          <li>Project, bot and treasury wallets never earn: {EXCLUDED_ACCOUNTS.join(", ")}.</li>
          <li>To qualify, a wallet must be at least {r.minAccountAgeSec / 86_400} days old at the end of the epoch, with at least {r.minSwaps} qualifying swaps on at least {r.minActiveDays} different days.</li>
          <li>SAT tiers raise your points: Free ×{r.tierWeight.Free}, Staker (10k SAT staked) ×{r.tierWeight.Staker}, Pro (100k SAT staked) ×{r.tierWeight.Pro}.</li>
          <li>The pool is split in proportion to points. No wallet gets more than {r.perWalletCapShare * 100}% of the epoch pool; anything above the cap is shared by the other eligible wallets.</li>
          <li>Epochs run weekly, Monday 00:00 UTC to Monday 00:00 UTC. After each epoch the list is published as a dry run, and payouts happen only after the owner approves them.</li>
          <li>The rewards come only from the smartatrader rewards bucket. The locked 100M SAT is never touched.</li>
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-medium">Leaderboard (live, provisional)</h2>
        {board.isLoading && <p className="text-muted-foreground">Reading chain history…</p>}
        {board.isError && <p className="text-muted-foreground">Chain history is unavailable right now.</p>}
        {result && (
          <>
            <div className="overflow-x-auto rounded border">
              <table className="w-full text-left">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="p-2">#</th><th className="p-2">Wallet</th><th className="p-2">Tier</th>
                    <th className="p-2">Swaps</th><th className="p-2">Days</th><th className="p-2">Round trips</th>
                    <th className="p-2">Points</th><th className="p-2">Est. SAT</th><th className="p-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.length === 0 && (
                    <tr><td className="p-2 text-muted-foreground" colSpan={9}>No outside-trader swaps through LEEF Trader in this epoch yet.</td></tr>
                  )}
                  {result.rows.map((row, i) => (
                    <tr key={row.account} className="border-t">
                      <td className="p-2">{i + 1}</td>
                      <td className="p-2 font-mono">{row.account}</td>
                      <td className="p-2">{row.tier}</td>
                      <td className="p-2">{row.swaps}</td>
                      <td className="p-2">{row.activeDays}</td>
                      <td className="p-2">{row.roundTrips}</td>
                      <td className="p-2">{row.points.toFixed(2)}</td>
                      <td className="p-2 font-mono">{sat(row.rewardSat)}</td>
                      <td className="p-2">{row.eligible ? (row.capped ? "eligible (capped)" : "eligible") : row.reasons.join("; ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-muted-foreground">
              Provisional dry run: {dry ? sat(dry.totalSat) : "0"} SAT allocated of {sat(result.poolSat)} SAT.
              {result.excluded.length > 0 && ` ${result.excluded.length} excluded entr${result.excluded.length === 1 ? "y" : "ies"} (project wallets or output sent to another account).`}
            </p>
          </>
        )}
      </section>

      <p className="text-xs text-muted-foreground">
        The SAT contracts (sattoken1111, smartatrader, smartastake1) are not independently audited. Rewards are not a
        promise of profit or value. Not financial advice.
      </p>
    </main>
  );
}

export default RewardsPage;
