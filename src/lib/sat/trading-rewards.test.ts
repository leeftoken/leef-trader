import { describe, expect, it } from "vitest";
import {
  DEFAULT_RULES,
  EXCLUDED_ACCOUNTS,
  buildPayoutDryRun,
  epochAt,
  epochPoolSat,
  markRoundTrips,
  scoreEpoch,
  type RewardTrade,
} from "./trading-rewards";
import { tradeFromTxActions } from "./trading-rewards-chain";

const epoch = epochAt(Date.UTC(2026, 11, 30) / 1000);
const old = epoch.startSec - 400 * 86_400;
let seq = 0;

function trade(p: Partial<RewardTrade> & { trader: string; timeSec: number }): RewardTrade {
  seq += 1;
  return {
    txid: seq.toString(16).padStart(16, "0"),
    recipient: p.trader,
    feeAmount: 0.001,
    feeSymbol: "WAX",
    feeContract: "eosio.token",
    tokenIn: "LEEF@leefmaincorp",
    tokenOut: "WAX@eosio.token",
    ...p,
  };
}

describe("trading rewards", () => {
  it("uses Monday-to-Monday weekly epochs", () => {
    expect(new Date(epoch.startSec * 1000).getUTCDay()).toBe(1);
    expect(epoch.endSec - epoch.startSec).toBe(7 * 86_400);
  });

  it("caps the epoch pool at 5% of the live bucket", () => {
    expect(epochPoolSat(1435.4478)).toBe(50);
    expect(epochPoolSat(400)).toBe(20);
    expect(epochPoolSat(0)).toBe(0);
  });

  it("never rewards project wallets", () => {
    const trades = EXCLUDED_ACCOUNTS.flatMap((a) =>
      [0, 1, 2].map((d) => trade({ trader: a, timeSec: epoch.startSec + d * 86_400 + 100 })),
    );
    const res = scoreEpoch({ trades, epoch, bucketSat: 1435.4478 });
    expect(res.rows).toHaveLength(0);
    expect(res.excluded.length).toBe(EXCLUDED_ACCOUNTS.length);
  });

  it("removes both legs of a round trip inside the window", () => {
    const t0 = epoch.startSec + 1000;
    const marked = markRoundTrips(
      [
        trade({ trader: "alice", timeSec: t0 }),
        trade({ trader: "alice", timeSec: t0 + 300, tokenIn: "WAX@eosio.token", tokenOut: "LEEF@leefmaincorp", inputAmount: 100 }),
        trade({ trader: "alice", timeSec: t0 + 7200 }),
      ],
      DEFAULT_RULES.roundTripWindowSec,
    );
    expect(marked.filter((m) => m.roundTrip)).toHaveLength(2);
    expect(marked.find((m) => m.timeSec === t0 + 7200)?.netWax).toBeGreaterThan(0);
  });

  it("applies minimum activity, account age, tier weights and the per-wallet cap", () => {
    const trades: RewardTrade[] = [];
    for (const [acct, n] of [["alice", 3], ["bob", 3], ["carol", 3], ["dave", 40], ["erin", 1]] as const) {
      for (let i = 0; i < n; i++) trades.push(trade({ trader: acct, timeSec: epoch.startSec + (i % 3) * 86_400 + i * 4000 + 50, feeAmount: 0.01 }));
    }
    const wallets = {
      alice: { createdSec: old, tier: "Free" as const },
      bob: { createdSec: old, tier: "Pro" as const },
      carol: { createdSec: epoch.endSec - 86_400, tier: "Free" as const },
      dave: { createdSec: old, tier: "Free" as const },
      erin: { createdSec: old, tier: "Free" as const },
    };
    const res = scoreEpoch({ trades, wallets, epoch, bucketSat: 1435.4478 });
    const by = Object.fromEntries(res.rows.map((r) => [r.account, r]));
    expect(by.carol.eligible).toBe(false);
    expect(by.erin.eligible).toBe(false);
    expect(by.bob.points).toBeCloseTo(by.alice.points * 2, 6);
    expect(by.dave.rewardSat).toBeLessThanOrEqual(res.poolSat * 0.1 + 1e-9);
    expect(res.allocatedSat).toBeLessThanOrEqual(res.poolSat + 1e-9);
    const dry = buildPayoutDryRun(res);
    expect(dry.dryRun).toBe(true);
    expect(dry.transfers.every((t) => !EXCLUDED_ACCOUNTS.includes(t.to))).toBe(true);
    expect(dry.warnings).toHaveLength(0);
  });

  it("ignores swaps that pay out to another account", () => {
    const trades = [0, 1, 2].map((d) => trade({ trader: "alice", recipient: "bob", timeSec: epoch.startSec + d * 86_400 + 10 }));
    const res = scoreEpoch({ trades, wallets: { alice: { createdSec: old } }, epoch, bucketSat: 1000 });
    expect(res.rows).toHaveLength(0);
  });

  it("parses a real fee-proven LEEF Trader swap", () => {
    const tx = [
      { act: { account: "eosio.token", name: "transfer", data: { from: "mattcheweeee", to: "swap.alcor", quantity: "25.76388157 WAX", memo: "swapexactin#1015#mattcheweeee#552746.8606 LEEF@leefmaincorp#0" } } },
      { act: { account: "leefmaincorp", name: "transfer", data: { from: "swap.alcor", to: "mattcheweeee", quantity: "557168.8355 LEEF", memo: "Swap tokenOut - Pool ID #1015" } } },
      { act: { account: "leefmaincorp", name: "transfer", data: { from: "mattcheweeee", to: "smart.ass", quantity: "7.5749 LEEF", memo: "leef-trader platform fee (0.001%)" } } },
    ];
    const t = tradeFromTxActions("abc", 1, tx);
    expect(t?.trader).toBe("mattcheweeee");
    expect(t?.tokenIn).toBe("WAX@eosio.token");
    expect(t?.tokenOut).toBe("LEEF@leefmaincorp");
    expect(t?.inputAmount).toBeCloseTo(25.76388157);
  });
});
