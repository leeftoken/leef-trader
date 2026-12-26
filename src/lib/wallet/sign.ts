import type { ArbPlan } from "@/lib/leef/bot-engine";
import type { LeefSnapshot, SwapRoute } from "@/lib/leef/types";
import { dustSafeMinOut, isDustOutput, swapContractOf, venueOfPoolId } from "@/lib/leef/venues";
import { verifyExecutableRoute } from "@/lib/leef/quote-verify";
import { crossCheckAlcorQuote, type OnchainCheckMode } from "@/lib/leef/onchain-check";
import { TradeError, classifyTradeError } from "./trade-error";
import { simulatePackedTransaction, type SimulationMode } from "./simulate";
import { fetchAlcorRoute, parseAssetAmount, type AlcorRouteQuote } from "./alcor-route";
import {
  delegateBwData,
  packAddLiquid,
  packAlcorGetReward,
  packAlcorStake,
  packAlcorStakeLastPos,
  packCollect,
  packDelegateBw,
  packRewarderClaim,
  packSubLiquid,
  packTransaction,
  packedTransactionBody,
  packTransferData,
  signingDigest,
  transactionHeaderFromInfo,
  transactionIdOf,
  type AddLiquidData,
  type ChainInfo,
  type CollectData,
  type SubLiquidData,
  type TransferActionData,
} from "./antelope";
import { BroadcastTimeoutError, fetchBalances, getChainInfo, pushSigned } from "./chain";
import { markBroadcast, markInterruptedSigning, markUnknown, noteTxExpiry } from "./trade-cycle";
import { parseChainTimeMs, SESSION_KEY_EXPIRE_SECONDS } from "./tx-expiry";
import {
  ALCOR_SWAP_CONTRACT,
  arbFloorViolation,
  assertActionPolicy,
  assertSigningPermission,
  memoMinOutSum,
  swapFloorViolation,
  type PolicyContext,
} from "./policy";
import {
  PLATFORM_FEE_ACCOUNT,
  PLATFORM_FEE_MEMO,
  platformFeeOn,
} from "@/lib/leef/platform-fee";
import { hasSecret, signDigest } from "./secret";
import { walletSession } from "./session";
import { formatAsset, parseAsset, metaOf } from "./tokens";

export { ALCOR_SWAP_CONTRACT };

type TransferSpec = { tokenContract: string; to: string; quantity: string; memo: string };

export type SwapExecution = {
  txid: string;
  /** Total expected output in tokenOut units (router quote — see note in trade.ts). */
  expectedOut: number;
  /** The platform fee appended to this transaction (absent when it floors to 0). */
  platformFee?: { amount: number; symbol: string; contract: string };
};

function allAlcor(route: SwapRoute): boolean {
  return route.legs.every((l) => (l.venue ?? venueOfPoolId(l.poolId)) === "alcor");
}

/**
 * Dust-safe min-out rewrite (waxterminal roundingSafeMin lesson): when the
 * expected output is below ~1000 raw units, a slippage-adjusted memo min-out
 * is precision noise the pool's tick rounding cannot honor — the swap REVERTS
 * on-chain ("Received lower than minTokenOut: 30, poolId: 7801"). For dust
 * outputs we ask exactly 1 raw unit instead: the trade accepts any non-zero
 * execution rather than reverting. Gated by size, so sandwich risk is bounded
 * to dust (< 1000 raw units ≈ sub-cent). Returns null when the memo is not a
 * well-formed swapexactin paying `tokenOut` — the caller fails closed.
 */
function dustSafeAlcorMemo(
  memo: string,
  tokenOut: { symbol: string; contract: string; decimals: number },
): string | null {
  const parts = memo.split("#");
  if (parts.length !== 5) return null;
  const min = parts[3]!.trim().match(/^(\d+(?:\.\d+)?)\s+([A-Z0-9]+)@([a-z1-5.]{1,13})$/);
  if (!min) return null;
  if (min[2] !== tokenOut.symbol.toUpperCase() || min[3] !== tokenOut.contract) return null;
  const oneUnit = (1 / 10 ** tokenOut.decimals).toFixed(tokenOut.decimals);
  parts[3] = `${oneUnit} ${min[2]}@${min[3]}`;
  return parts.join("#");
}

/**
 * Rewrite every router memo's min-out to the 1-unit dust ask. Throws when any
 * memo is unparseable — a dust trade signs only fully understood memos.
 */
function dustRewriteMemos(
  memos: string[],
  tokenOut: { symbol: string; contract: string; decimals: number },
): string[] {
  return memos.map((m) => {
    const rewritten = dustSafeAlcorMemo(m, tokenOut);
    if (!rewritten) {
      throw new TradeError("QUOTE_FAILURE", "dust-safe rewrite met an unparseable router memo");
    }
    return rewritten;
  });
}

/**
 * Alcor-only routes still requote through Alcor's CLMM router (executable
 * truth). Defibox/Taco legs use on-chain CP min-out memos — there is no
 * equivalent public router. Mixed routes are sequential transfers in one tx.
 */
async function buildTransfers(opts: {
  account: string;
  route: SwapRoute;
  amountIn: number;
  slippagePct: number;
  snap: LeefSnapshot;
  /**
   * The exact quote the economic gate just approved. When present and fresh,
   * we sign THESE memos — re-quoting at sign time would create a race where
   * the gate approved quote A but the chain sees quote B.
   */
  preQuoted?: AlcorRouteQuote;
  /** On-chain cross-check of Alcor router quotes (see onchain-check.ts). Default "warn". */
  onchainCheck?: OnchainCheckMode;
  /** Route price-impact allowance for the cross-check's lower band, percent. Default 5. */
  maxImpactPct?: number;
}): Promise<{ transfers: TransferSpec[]; expectedOut: number; guaranteedOut: number }> {
  const tokenIn = metaOf(
    opts.route.tokenInContract ? `${opts.route.tokenIn}@${opts.route.tokenInContract}` : opts.route.tokenIn,
    opts.snap,
  );
  const tokenOut = metaOf(
    opts.route.tokenOutContract ? `${opts.route.tokenOut}@${opts.route.tokenOutContract}` : opts.route.tokenOut,
    opts.snap,
  );

  const isCycle =
    opts.route.tokenIn.toUpperCase() === opts.route.tokenOut.toUpperCase();
  if (allAlcor(opts.route) && !isCycle) {
    // Sign the gate-approved quote when we have it; otherwise fetch fresh.
    // A cached memo can carry a min-out the market no longer clears, which
    // the chain reverts — but a quote the gate approved seconds ago IS the
    // economically evaluated one.
    // Cycles never take this path: the Alcor router rejects input===output
    // (403), so cycles verify + build leg-by-leg below.
    const quote =
      opts.preQuoted ??
      (await fetchAlcorRoute({
        tokenInId: tokenIn.alcorId,
        tokenOutId: tokenOut.alcorId,
        amount: opts.amountIn,
        slippagePct: opts.slippagePct,
        receiver: opts.account,
        maxHops: Math.min(10, Math.max(2, opts.route.legs.length)),
        decimalsIn: tokenIn.decimals,
      }));
    const expectedOut = parseAssetAmount(quote.output) || opts.route.amountOut;
    const outScale = 10 ** tokenOut.decimals;
    if (Math.floor(expectedOut * outScale) <= 0) {
      throw new TradeError(
        "MIN_OUT_FAILED",
        `Output rounds to 0 ${tokenOut.symbol} — trade too small to execute`,
      );
    }
    // Dust outputs (roundingSafeMin): ask exactly 1 raw unit per leg — the
    // router's slippage-adjusted min is unattainable at this size and the
    // swap would revert. quote-verify computed the same 1-unit ask, so the
    // gate-approved guarantee and the signed memos stay identical.
    const dust = isDustOutput(expectedOut, tokenOut.decimals);
    const transfers = quote.swaps.map((s) => ({
      tokenContract: tokenIn.contract,
      to: ALCOR_SWAP_CONTRACT,
      quantity: s.input,
      memo: s.memo.replaceAll("<receiver>", opts.account),
    }));
    if (dust) {
      for (const t of transfers) t.memo = dustRewriteMemos([t.memo], tokenOut)[0]!;
    }
    for (const t of transfers) {
      const a = parseAsset(t.quantity);
      if (!a || !(a.amount > 0)) {
        throw new TradeError("MIN_OUT_FAILED", `Invalid amount "${t.quantity}"`);
      }
    }
    // Sign-time guarantee check on the ACTUAL memos being signed: every leg's
    // on-chain min-out must parse and be > 0, the summed min-outs must clear
    // the slippage floor under the quote, and the legs may not pull more than
    // the approved amountIn. The quote's own numbers are not proof.
    const floorViolation = swapFloorViolation({
      floor: {
        amountIn: opts.amountIn,
        expectedOut,
        slippagePct: opts.slippagePct,
        tokenIn,
        tokenOut,
      },
      legs: transfers.map((t) => ({ input: t.quantity, memo: t.memo })),
      account: opts.account,
    });
    if (floorViolation) throw new TradeError("QUOTE_FAILURE", floorViolation);
    // A missing/unparseable minReceived fails closed — it is never invented
    // from expectedOut (that would fabricate the guarantee the fee and the
    // gate then rely on). Dust routes are the roundingSafeMin exception: the
    // guarantee is exactly what the rewritten memos ask — 1 raw unit per leg.
    const guaranteedOut = dust
      ? transfers.length * dustSafeMinOut(expectedOut, opts.slippagePct / 100, tokenOut.decimals)
      : parseAssetAmount(quote.minReceived);
    if (!(guaranteedOut > 0)) {
      throw new TradeError(
        "QUOTE_FAILURE",
        "Alcor quote carried no parseable minReceived — refusing to sign without an on-chain floor",
      );
    }
    // Independent chain-truth bound: the quote, minReceived and memos all
    // came from one HTTP response, so cross-check them against the memo's
    // pools read straight from swap.alcor via RPC. Dust trades are skipped
    // (their 1-unit ask is deliberately far under spot).
    const mode = opts.onchainCheck ?? "warn";
    if (mode !== "off" && !dust) {
      const check = crossCheckAlcorQuote({
        swaps: transfers.map((t) => ({ input: t.quantity, memo: t.memo })),
        account: opts.account,
        tokenIn,
        tokenOut,
        expectedOut,
        guaranteedOut: memoMinOutSum(
          transfers.map((t) => ({ input: t.quantity, memo: t.memo })),
          opts.account,
        ),
        slippagePct: opts.slippagePct,
        maxImpactPct: opts.maxImpactPct ?? 5,
      });
      if (mode === "enforce") {
        const res = await check;
        if (!res.ok) throw new TradeError("QUOTE_FAILURE", `On-chain cross-check: ${res.reason}`);
      } else {
        // Warn mode: never adds latency or blocks — observe and report only,
        // so the tolerance can be tuned from evidence before enforcing.
        void check.then((res) => {
          if (!res.ok) console.warn(`[onchain-check] would reject: ${res.reason}`);
        });
      }
    }
    return { transfers, expectedOut, guaranteedOut };
  }

  const verified = await verifyExecutableRoute({
    route: opts.route,
    amountIn: opts.amountIn,
    slippagePct: opts.slippagePct,
    account: opts.account,
    snap: opts.snap,
    deadlineMs: 4_000,
  });
  if (verified.trust !== "executable") {
    throw new TradeError("MODEL_ONLY", "Venue quote is model-only — not signing");
  }
  const transfers: TransferSpec[] = [];
  for (let i = 0; i < opts.route.legs.length; i++) {
    const leg = opts.route.legs[i]!;
    const v = verified.verified[i];
    const venue = leg.venue ?? venueOfPoolId(leg.poolId);
    const tin = metaOf(leg.tokenIn, opts.snap);
    if (venue === "alcor") {
      const quote = v?.alcor;
      if (!quote) {
        throw new TradeError("VENUE_UNAVAILABLE", "Alcor leg missing fresh quote");
      }
      // Dust leg (roundingSafeMin): quote-verify verified a 1-unit ask for
      // this leg — sign exactly that, not the router's unattainable strict min.
      const tout = metaOf(leg.tokenOut, opts.snap);
      const legDust = v != null && isDustOutput(v.amountOut, tout.decimals);
      for (const s of quote.swaps) {
        const memo = s.memo.replaceAll("<receiver>", opts.account);
        transfers.push({
          tokenContract: tin.contract,
          to: ALCOR_SWAP_CONTRACT,
          quantity: s.input,
          memo: legDust ? dustRewriteMemos([memo], tout)[0]! : memo,
        });
      }
      continue;
    }
    const memo = v?.memo;
    if (!memo) {
      throw new TradeError("MODEL_ONLY", `${venue} leg has no fresh executable memo`);
    }
    transfers.push({
      tokenContract: tin.contract,
      to: swapContractOf(venue),
      quantity: formatAsset(v.amountIn, tin),
      memo,
    });
  }
  return { transfers, expectedOut: verified.expectedOut, guaranteedOut: verified.guaranteedOut };
}

/** An action in both worlds: plain fields for wallet UIs, packed bytes for the local signer. */
type ActionSpec = {
  contract: string;
  name: string;
  plain: Record<string, unknown>;
  dataBytes: Uint8Array;
};

async function dispatchActions(opts: {
  account: string;
  permission: string;
  actions: ActionSpec[];
  policy?: PolicyContext;
  /** True when the bot loop or shared capital coordinator owns lock lifecycle. */
  capitalManaged?: boolean;
  /** Pre-broadcast compute_transaction simulation (session-key path). Default "auto". */
  simulate?: SimulationMode;
}): Promise<{ txid: string }> {
  // Policy firewall: EVERY action list — session key, Cloud Wallet or Anchor —
  // is validated before a signer ever sees it. The signer is never asked to
  // sign an arbitrary transaction.
  assertActionPolicy(opts.actions, opts.account, opts.policy);

  // External wallet (Cloud Wallet / Anchor): the wallet builds, signs and
  // broadcasts — and prompts the user for each transaction.
  const sess = walletSession();
  if (sess) {
    const actor = String(sess.actor);
    const permission = String(sess.permission);
    // Wallets sign with their own session permission — never owner.
    assertSigningPermission(permission);
    let result: unknown;
    try {
      result = await sess.transact({
        actions: opts.actions.map((a) => ({
          account: a.contract,
          name: a.name,
          authorization: [{ actor, permission }],
          data: a.plain,
        })),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A clear user cancellation is a definitive pre-broadcast outcome.
      // All other wallet errors are ambiguous: Anchor/Cloud Wallet owns the
      // broadcast boundary and may have submitted before its response failed.
      if (/user (?:rejected|cancelled|canceled|declined|denied)|(?:rejected|cancelled|canceled|declined) by (?:the )?user/i.test(message)) {
        throw new TradeError("SIGNING_FAILURE", message);
      }
      if (opts.capitalManaged) markInterruptedSigning();
      throw new TradeError(
        "TRANSACTION_UNKNOWN",
        `External wallet returned no definitive transaction result. Inspect account history before another live trade. ${message}`,
      );
    }
    const response = (
      result as { response?: { transaction_id?: string; processed?: { id?: string } } }
    ).response;
    if (opts.capitalManaged) {
      // Wallet SDKs resolve the transaction they signed, including its expiration.
      const expiresAt = parseChainTimeMs(
        (result as { resolved?: { transaction?: { expiration?: unknown } } }).resolved?.transaction?.expiration,
      );
      if (expiresAt) noteTxExpiry(expiresAt);
    }
    const txid = response?.transaction_id ?? response?.processed?.id;
    if (!txid) {
      if (opts.capitalManaged) markInterruptedSigning();
      throw new TradeError(
        "TRANSACTION_UNKNOWN",
        "External wallet completed without returning a transaction id. Inspect account history before another live trade.",
      );
    }
    // Persist as soon as the wallet returns the id, before control returns to
    // the bot loop. This closes the response→caller reload window.
    if (opts.capitalManaged) markBroadcast(txid);
    return { txid };
  }

  if (!hasSecret()) throw new Error("Connect a wallet or import a session key first");
  // Session key: the permission must be explicit (resolved at import) and
  // never owner. Checked before any chain read or signature.
  assertSigningPermission(opts.permission);

  const rawInfo = (await getChainInfo()) as ChainInfo;
  const header = transactionHeaderFromInfo(rawInfo, SESSION_KEY_EXPIRE_SECONDS);
  // Remember the REAL expiration so a dropped broadcast can be auto-cleared
  // minutes (not an hour) later, once the tx can provably no longer land.
  if (opts.capitalManaged) noteTxExpiry(header.expiration * 1000);
  if (typeof rawInfo.chain_id !== "string" || rawInfo.chain_id.length !== 64) {
    throw new Error("Chain info did not include a valid chain_id");
  }

  const packedTx = packTransaction({
    ...header,
    actions: opts.actions.map((a) => ({
      account: a.contract,
      name: a.name,
      actor: opts.account,
      permission: opts.permission,
      dataBytes: a.dataBytes,
    })),
  });

  // Pre-broadcast simulation: run the exact transaction read-only on an
  // assertion-enforcing node BEFORE signing. A contract assert (min-out not
  // met, overdrawn balance, paused pool…) refuses the trade without spending
  // CPU. Unreachable simulators only block in "require" mode — the on-chain
  // min-outs still protect the trade in "auto".
  const simMode = opts.simulate ?? "auto";
  if (simMode !== "off") {
    const sim = await simulatePackedTransaction(packedTx);
    if (!sim.ok && sim.kind === "assert") {
      const classified = classifyTradeError(new Error(sim.reason));
      throw new TradeError(
        classified.code === "UNKNOWN" ? "TRANSACTION_REJECTED" : classified.code,
        `Simulation refused the transaction (${new URL(sim.node).host}): ${sim.reason}`,
      );
    }
    if (!sim.ok && simMode === "require") {
      throw new TradeError("RPC_FAILURE", `Simulation required but unavailable: ${sim.reason}`);
    }
  }

  // Transaction id is sha256(packed_trx) — known BEFORE broadcast, so a
  // network timeout can be reconciled by txid instead of guessed at.
  const txid = transactionIdOf(packedTx);
  const digest = signingDigest(rawInfo.chain_id, packedTx);
  const signature = signDigest(digest);
  try {
    const pushed = await pushSigned(packedTransactionBody(packedTx, [signature]));
    // Save the transaction id at the signer boundary before returning control
    // to the bot loop; a page reload in the next microtask must still recover it.
    if (opts.capitalManaged) markBroadcast(pushed.txid);
    return pushed;
  } catch (err) {
    if (err instanceof BroadcastTimeoutError) {
      // The node never answered — the transaction may still land. Lock the
      // capital as UNKNOWN with the known txid, but do NOT release it here.
      // Only the bot loop can reconcile chain evidence AND update its saved
      // position + execution journal before releasing the capital lock.
      // NEVER re-sign, NEVER re-broadcast, NEVER duplicate-spend.
      if (opts.capitalManaged) markUnknown(txid);
      throw new TradeError(
        "TRANSACTION_UNKNOWN",
        `Broadcast timed out — tracking tx ${txid} on-chain; not resubmitting`,
      );
    }
    throw err;
  }
}

function transferSpec(contract: string, data: TransferActionData): ActionSpec {
  return {
    contract,
    name: "transfer",
    plain: { from: data.from, to: data.to, quantity: data.quantity, memo: data.memo },
    dataBytes: packTransferData(data),
  };
}

async function signAndPushTransfers(opts: {
  account: string;
  permission: string;
  transfers: { contract: string; data: TransferActionData }[];
  policy?: PolicyContext;
  capitalManaged?: boolean;
}): Promise<{ txid: string }> {
  // Wallet sessions sign as the wallet's own actor — normalize `from` to it.
  const sess = walletSession();
  const from = sess ? String(sess.actor) : opts.account;
  return await dispatchActions({
    account: from,
    permission: opts.permission,
    actions: opts.transfers.map((t) =>
      transferSpec(t.contract, { ...t.data, from }),
    ),
    policy: opts.policy,
    capitalManaged: opts.capitalManaged,
  });
}

/**
 * Sign and broadcast a swap on the WAX blockchain.
 *
 * Alcor's AMM executes swaps as plain token transfers to `swap.alcor` whose
 * memo encodes the pool route, receiver and minimum output — exactly how
 * alcor-ui submits them. The session key signs locally; only the signed
 * transaction leaves the browser.
 */
export async function signAndPushSwap(opts: {
  account: string;
  /** Permission the session key authorizes on the account. */
  permission: string;
  route: SwapRoute;
  amountIn: number;
  slippagePct: number;
  snap: LeefSnapshot;
  /** Gate-approved quote — sign these memos, not a fresh re-quote. */
  preQuoted?: AlcorRouteQuote;
  /** On-chain cross-check of Alcor router quotes: "off" | "warn" (default) | "enforce". */
  onchainCheck?: OnchainCheckMode;
  /** Price-impact allowance used by the cross-check's lower band, percent (default 5). */
  maxImpactPct?: number;
  /** True only when called by the deterministic bot execution loop. */
  capitalManaged?: boolean;
}): Promise<SwapExecution> {
  const { transfers, expectedOut, guaranteedOut } = await buildTransfers(opts);
  // Platform fee: once, on the guaranteed output, inside the same atomic
  // transaction (a reverted trade reverts the fee too). Precision-floored;
  // skipped when it rounds to zero units.
  const tokenOut = metaOf(opts.route.tokenOut, opts.snap);
  const tokenIn = metaOf(opts.route.tokenIn, opts.snap);
  // Firewall-level economic floor for pure Alcor swaps (mixed/cycle routes
  // chain through venue-verified leg min-outs instead — see buildTransfers).
  const isCycle =
    opts.route.tokenIn.toUpperCase() === opts.route.tokenOut.toUpperCase();
  const swapFloor =
    allAlcor(opts.route) && !isCycle
      ? {
          amountIn: opts.amountIn,
          expectedOut,
          slippagePct: opts.slippagePct,
          tokenIn,
          tokenOut,
        }
      : undefined;
  const fee = platformFeeOn(guaranteedOut, tokenOut);
  const feeTransfers = fee
    ? [
        {
          contract: fee.token.contract,
          data: {
            from: opts.account,
            to: fee.recipient,
            quantity: fee.quantity,
            memo: PLATFORM_FEE_MEMO,
          },
        },
      ]
    : [];
  const { txid } = await signAndPushTransfers({
    account: opts.account,
    permission: opts.permission,
    transfers: [
      ...transfers.map((t) => ({
        contract: t.tokenContract,
        data: {
          from: opts.account,
          to: t.to,
          quantity: t.quantity,
          memo: t.memo,
        },
      })),
      ...feeTransfers,
    ],
    policy: {
      snap: opts.snap,
      platformFee: fee
        ? { maxByKey: { [`${fee.token.symbol.toUpperCase()}@${fee.token.contract}`]: fee.amount } }
        : undefined,
      swapFloor,
    },
    capitalManaged: opts.capitalManaged,
  });
  return {
    txid,
    expectedOut,
    platformFee: fee
      ? { amount: fee.amount, symbol: fee.token.symbol.toUpperCase(), contract: fee.token.contract }
      : undefined,
  };
}

export type BatchLeg = {
  /** Token contract to transfer from (e.g. "eosio.token"). */
  contract: string;
  /** Asset string, e.g. "10.00000000 WAX". */
  quantity: string;
  /** Ready swap.alcor memo from the Alcor router. */
  memo: string;
  /** Transfer target — defaults to the Alcor swap contract; fee legs target the fee account. */
  to?: string;
};

/** Precision carried by an Antelope asset string ("1.00000000 WAX" → 8). */
function precisionOfAsset(quantity: string): number {
  const frac = quantity.trim().split(" ")[0]?.split(".")[1];
  return frac ? frac.length : 0;
}

/**
 * Dust-safe batch memo rewrite: the sweep/batch path historically signed the
 * router's slippage-adjusted min-out verbatim. When that ask is dust
 * (< DUST_MIN_OUT_RAW_UNITS raw units) the pool's tick rounding cannot honor
 * it and the whole atomic batch REVERTS — the same failure the single-swap
 * path already rewrites to a 1-unit ask (sign.ts dustRewriteMemos). The memo
 * min-out's own string carries the output token's precision and identity, so
 * no catalog lookup is needed. Memos that are not swapexactin-shaped, or
 * whose min-out is not dust, pass through untouched.
 */
function dustSafeBatchMemo(memo: string): string {
  const parts = memo.split("#");
  if (parts.length !== 5) return memo;
  const min = parts[3]!.trim().match(/^(\d+(?:\.\d+)?)\s+([A-Z0-9]+)@([a-z1-5.]{1,13})$/);
  if (!min) return memo;
  const decimals = (min[1]!.split(".")[1] ?? "").length;
  if (!isDustOutput(Number(min[1]), decimals)) return memo;
  const rewritten = dustSafeAlcorMemo(memo, {
    symbol: min[2]!,
    contract: min[3]!,
    decimals,
  });
  if (!rewritten) {
    throw new TradeError("QUOTE_FAILURE", "dust-safe rewrite met an unparseable router memo");
  }
  return rewritten;
}

/**
 * Fail-closed revalidation of a batch plan against LIVE balances, immediately
 * before signing. Sweep plans are sized on balances at planning time; a plan
 * that outlives a balance change reverts with `overdrawn balance`
 * deterministically and forever (failed pushes never consume balance) — the
 * retry-storm this guard exists to prevent. Also drops legs whose amount is
 * below the token's 1-unit quantum (the chain rejects them as invalid
 * amounts) and applies the dust-safe min-out rewrite the batch path lacked.
 *
 * Fail-closed rules:
 *  - an unparseable quantity aborts the whole batch (never sign what we
 *    cannot reason about);
 *  - summed spend per token above the live balance aborts the whole batch
 *    with INSUFFICIENT_BALANCE so the caller re-plans instead of pushing a
 *    stale plan;
 *  - if every leg is sub-quantum dust, there is nothing to execute.
 */
async function revalidateBatchLegs(opts: {
  account: string;
  legs: BatchLeg[];
}): Promise<BatchLeg[]> {
  const kept: BatchLeg[] = [];
  const spend = new Map<string, { symbol: string; contract: string; amount: number; decimals: number }>();
  for (const leg of opts.legs) {
    const a = parseAsset(leg.quantity);
    if (!a || !(a.amount > 0)) {
      throw new TradeError(
        "MIN_OUT_FAILED",
        `Batch leg has an unparseable quantity "${leg.quantity}" — not signing`,
      );
    }
    const decimals = precisionOfAsset(leg.quantity);
    // Sub-quantum leg: below 1 raw unit the transfer is an invalid amount
    // on-chain. Skip it — an atomic batch must not revert over dust.
    if (Math.floor(a.amount * 10 ** decimals + 1e-9) < 1) continue;
    const key = `${a.symbol}@${leg.contract}`;
    const agg = spend.get(key) ?? { symbol: a.symbol, contract: leg.contract, amount: 0, decimals };
    agg.amount += a.amount;
    spend.set(key, agg);
    kept.push({
      ...leg,
      memo: leg.to === PLATFORM_FEE_ACCOUNT ? leg.memo : dustSafeBatchMemo(leg.memo),
    });
  }
  if (kept.length === 0) {
    throw new TradeError(
      "MIN_OUT_FAILED",
      "Every batch leg rounded below the token's 1-unit quantum — nothing to execute",
    );
  }
  // Live re-check: the plan was sized on possibly-stale balances. One fresh
  // read per involved token; any overdraw aborts before signing.
  const fresh = await fetchBalances(
    opts.account,
    [...spend.values()].map((s) => ({
      symbol: s.symbol,
      contract: s.contract,
      decimals: s.decimals,
      alcorId: `${s.symbol.toLowerCase()}-${s.contract}`,
    })),
  );
  for (const [key, s] of spend) {
    const symbol = key.split("@")[0]!;
    const balance = fresh[symbol] ?? 0;
    if (Math.floor(s.amount * 10 ** s.decimals + 1e-9) > Math.floor(balance * 10 ** s.decimals + 1e-9)) {
      throw new TradeError(
        "INSUFFICIENT_BALANCE",
        `Stale batch plan: needs ${s.amount.toFixed(s.decimals)} ${key} but the wallet holds ${balance.toFixed(s.decimals)} — re-planning instead of pushing`,
      );
    }
  }
  return kept;
}

/**
 * Broadcast several independent swap transfers as ONE atomic transaction.
 * Used by the rebalancer: every leg spends tokens the wallet already holds,
 * and if any leg's min-out fails, the whole batch reverts. Platform-fee legs
 * (to = the fee account, canonical memo) travel in the same transaction —
 * a reverted sweep collects nothing.
 */
export async function signAndPushBatch(opts: {
  account: string;
  permission: string;
  legs: BatchLeg[];
  /** Snapshot the legs were planned against — feeds the policy token catalog. */
  snap: LeefSnapshot;
  /** True when the bot loop or shared capital coordinator owns lock lifecycle. */
  capitalManaged?: boolean;
}): Promise<{ txid: string }> {
  if (opts.legs.length === 0) throw new Error("Nothing to execute");
  const legs = await revalidateBatchLegs({ account: opts.account, legs: opts.legs });
  // Vouch the fee amounts the caller computed via platformFeeOn: the firewall
  // pins recipient + memo + token identity + precision against this context.
  const maxByKey: Record<string, number> = {};
  let hasFee = false;
  for (const l of legs) {
    if (l.to !== PLATFORM_FEE_ACCOUNT) continue;
    const a = parseAsset(l.quantity);
    if (!a) continue;
    maxByKey[`${a.symbol}@${l.contract}`] = a.amount;
    hasFee = true;
  }
  return await signAndPushTransfers({
    account: opts.account,
    permission: opts.permission,
    transfers: legs.map((l) => ({
      contract: l.contract,
      data: {
        from: opts.account,
        to: l.to ?? ALCOR_SWAP_CONTRACT,
        quantity: l.quantity,
        memo: l.to === PLATFORM_FEE_ACCOUNT ? l.memo : l.memo.replaceAll("<receiver>", opts.account),
      },
    })),
    policy: { snap: opts.snap, platformFee: hasFee ? { maxByKey } : undefined },
    capitalManaged: opts.capitalManaged,
  });
}

/**
 * Atomic two-leg arbitrage in a single WAX transaction:
 *
 *   1. transfer QUOTE → swap.alcor   (buy the base via the router's legs)
 *   2. transfer BASE  → swap.alcor   (sell it via the router's legs)
 *
 * Actions run sequentially inside one transaction, so leg 2 spends the base
 * leg 1 just bought. If any leg's min-out fails, the WHOLE transaction
 * reverts and the wallet never moves. Works for any configured quote token
 * (plan.quoteToken) — WAX is just the default.
 *
 * Two hard invariants are enforced BEFORE anything is signed:
 *
 *  - Router legs only. The local constant-product estimate is never turned
 *    into a live transaction — no legs, no trade.
 *  - Transaction-level profit floor: the sell legs' on-chain min-outs (what
 *    swap.alcor actually guarantees) must sum to at least
 *    quoteIn × (1 + minProfitPct). A quoted profit with a slippage band that
 *    can dip below the floor is rejected here, at the signing boundary.
 */
export async function signAndPushArb(opts: {
  account: string;
  permission: string;
  plan: ArbPlan;
  /** Hard profit floor the sell legs must enforce on-chain, percent. */
  minProfitPct: number;
  snap: LeefSnapshot;
  /** True only when called by the deterministic bot execution loop. */
  capitalManaged?: boolean;
}): Promise<{
  txid: string;
  /** The platform fee appended to this transaction (absent when it floors to 0). */
  platformFee?: { amount: number; symbol: string; contract: string };
}> {
  const plan = opts.plan;

  if (!plan.buyLegs?.length || !plan.sellLegs?.length) {
    throw new Error(
      "Live arb needs fresh Alcor router legs — the local estimate is never used for real execution",
    );
  }

  // Platform fee on the GUARANTEED sell-side output (min-out sum) — the
  // number the chain enforces, not the quote. The profit floor is then
  // enforced NET of fee: the guaranteed output must cover stake + fee +
  // floor, or nothing is signed. Fee and floor are denominated in the plan's
  // quote token (ANY configured quote, not just WAX).
  const quoteTok = plan.quoteToken;
  // Arb plans may carry stale or venue-derived precision. Resolve the token
  // identity against the authoritative snapshot/catalog before formatting a
  // fee asset; WAX must always be 8dp, regardless of planner metadata.
  const feeToken = metaOf(`${quoteTok.symbol}@${quoteTok.contract}`, opts.snap);
  const guaranteedQuote = memoMinOutSum(
    plan.sellLegs.map((l) => ({ input: l.input, memo: l.memo })),
    opts.account,
  );
  const fee = platformFeeOn(guaranteedQuote, feeToken);

  const violation = arbFloorViolation({
    quoteIn: plan.quoteIn + (fee?.amount ?? 0),
    minProfitPct: opts.minProfitPct,
    buyLegs: plan.buyLegs,
    sellLegs: plan.sellLegs,
    account: opts.account,
    quote: { symbol: quoteTok.symbol, contract: quoteTok.contract },
    base: { symbol: plan.baseToken.symbol, contract: plan.baseToken.contract },
  });
  if (violation) throw new Error(violation);

  const transfers = [
    ...plan.buyLegs.map((l) => ({
      contract: quoteTok.contract,
      data: {
        from: opts.account,
        to: ALCOR_SWAP_CONTRACT,
        quantity: l.input,
        memo: l.memo.replaceAll("<receiver>", opts.account),
      },
    })),
    ...plan.sellLegs.map((l) => ({
      contract: plan.baseToken.contract,
      data: {
        from: opts.account,
        to: ALCOR_SWAP_CONTRACT,
        quantity: l.input,
        memo: l.memo.replaceAll("<receiver>", opts.account),
      },
    })),
    ...(fee
      ? [
          {
            contract: quoteTok.contract,
            data: {
              from: opts.account,
              to: fee.recipient,
              quantity: fee.quantity,
              memo: PLATFORM_FEE_MEMO,
            },
          },
        ]
      : []),
  ];
  const { txid } = await signAndPushTransfers({
    account: opts.account,
    permission: opts.permission,
    transfers,
    policy: {
      snap: opts.snap,
      platformFee: fee ? { maxByKey: { [`${quoteTok.symbol.toUpperCase()}@${quoteTok.contract}`]: fee.amount } } : undefined,
    },
    capitalManaged: opts.capitalManaged,
  });
  return {
    txid,
    platformFee: fee ? { amount: fee.amount, symbol: quoteTok.symbol, contract: quoteTok.contract } : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Resource staking (eosio::delegatebw, self-stake only)                */
/* ------------------------------------------------------------------ */

/**
 * Stake WAX for CPU/NET. Goes through the SAME policy firewall as every
 * trade action: only self-stake (from === receiver === signer), plain WAX
 * at 8dp, and never transfer=true (which would give the stake away).
 */
export async function signAndPushStakeCpu(opts: {
  account: string;
  permission: string;
  waxAmount: number;
}): Promise<{ txid: string }> {
  const owner = walletSession() ? String(walletSession()!.actor) : opts.account;
  const data = delegateBwData(owner, opts.waxAmount);
  return await dispatchActions({
    account: owner,
    permission: opts.permission,
    actions: [
      {
        contract: "eosio",
        name: "delegatebw",
        plain: { ...data },
        dataBytes: packDelegateBw(data),
      },
    ],
  });
}

/* ------------------------------------------------------------------ */
/* Reward claims (claim only — never stake / unstake / lock)            */
/* ------------------------------------------------------------------ */

/**
 * Claim LEEF staking rewards (`leefrewarder::claim`) and/or Alcor farm
 * incentives (`swap.alcor::getreward`) in ONE transaction. Goes through the
 * policy firewall like every action: the rewarder claim must be for the
 * signer, getreward only takes well-formed ids.
 */
export async function signAndPushClaimRewards(opts: {
  account: string;
  permission: string;
  claims: (
    | { contract: "leefrewarder"; name: "claim"; data: { user: string } }
    | { contract: "swap.alcor"; name: "getreward"; data: { incentiveId: number; posId: number } }
  )[];
}): Promise<{ txid: string }> {
  if (opts.claims.length === 0) throw new Error("Nothing to claim");
  const sess = walletSession();
  const owner = sess ? String(sess.actor) : opts.account;
  return await dispatchActions({
    account: owner,
    permission: opts.permission,
    actions: opts.claims.map((c) =>
      c.contract === "leefrewarder"
        ? {
            contract: c.contract,
            name: c.name,
            plain: { user: owner },
            dataBytes: packRewarderClaim(owner),
          }
        : {
            contract: c.contract,
            name: c.name,
            plain: { incentiveId: c.data.incentiveId, posId: c.data.posId },
            dataBytes: packAlcorGetReward(c.data),
          },
    ),
  });
}

/* ------------------------------------------------------------------ */
/* Liquidity positions (Alcor AMM, full-range)                          */
/* ------------------------------------------------------------------ */

/**
 * Add liquidity: deposit both tokens, then addliquid.
 * Mirrors alcor-ui: transfer ×2 with memo "deposit" + addliquid action.
 */
export async function signAndPushAddLiquidity(opts: {
  account: string;
  permission: string;
  poolId: number;
  tokenA: { contract: string; symbol: string; decimals: number };
  tokenB: { contract: string; symbol: string; decimals: number };
  amountA: number;
  amountB: number;
  tickLower: number;
  tickUpper: number;
  /** Slippage buffer for the min bounds, percent. */
  slippagePct: number;
  /**
   * Optional Alcor farm incentive to stake in the same transaction.
   * A position created by `addliquid` gets its id on chain, so this appends
   * `swap.alcor::stakelastpos { incentiveId }` (live ABI), not `stake` with a
   * caller-supplied posId. Stake an already-known position with
   * `signAndPushStakePosition`.
   */
  stake?: { incentiveId: number };
}): Promise<{ txid: string }> {
  const owner = walletSession() ? String(walletSession()!.actor) : opts.account;
  const amountA = formatAsset(opts.amountA, opts.tokenA);
  const amountB = formatAsset(opts.amountB, opts.tokenB);
  const minA = formatAsset(opts.amountA * (1 - opts.slippagePct / 100), opts.tokenA);
  const minB = formatAsset(opts.amountB * (1 - opts.slippagePct / 100), opts.tokenB);

  const addData: AddLiquidData = {
    poolId: opts.poolId,
    owner,
    tokenADesired: amountA,
    tokenBDesired: amountB,
    tickLower: opts.tickLower,
    tickUpper: opts.tickUpper,
    tokenAMin: minA,
    tokenBMin: minB,
    deadline: 0,
  };

  return await dispatchActions({
    account: owner,
    permission: opts.permission,
    actions: [
      transferSpec(opts.tokenA.contract, {
        from: owner,
        to: ALCOR_SWAP_CONTRACT,
        quantity: amountA,
        memo: "deposit",
      }),
      transferSpec(opts.tokenB.contract, {
        from: owner,
        to: ALCOR_SWAP_CONTRACT,
        quantity: amountB,
        memo: "deposit",
      }),
      {
        contract: ALCOR_SWAP_CONTRACT,
        name: "addliquid",
        plain: { ...addData },
        dataBytes: packAddLiquid(addData),
      },
      ...(opts.stake
        ? [
            {
              contract: ALCOR_SWAP_CONTRACT,
              name: "stakelastpos" as const,
              plain: { incentiveId: opts.stake.incentiveId },
              dataBytes: packAlcorStakeLastPos({ incentiveId: opts.stake.incentiveId }),
            },
          ]
        : []),
    ],
    policy: { extraTokens: [opts.tokenA, opts.tokenB] },
  });
}

/**
 * Remove liquidity: subliquid (+ collect everything at 100%).
 * Mirrors alcor-ui's removal flow on swap.alcor.
 */
export async function signAndPushRemoveLiquidity(opts: {
  account: string;
  permission: string;
  poolId: number;
  tickLower: number;
  tickUpper: number;
  /** Position liquidity units to burn. */
  liquidity: bigint;
  collectAll: boolean;
  /** Token metas — used for the zero min-bounds and the collect caps. */
  tokenA: { symbol: string; decimals: number };
  tokenB: { symbol: string; decimals: number };
  /** Max bounds for the collect call — pool reserves work as safe caps. */
  tokenAMax: string;
  tokenBMax: string;
}): Promise<{ txid: string }> {
  const owner = walletSession() ? String(walletSession()!.actor) : opts.account;

  const subData: SubLiquidData = {
    poolId: opts.poolId,
    owner,
    liquidity: opts.liquidity,
    tickLower: opts.tickLower,
    tickUpper: opts.tickUpper,
    // Min bounds of zero — same as alcor-ui's removal.
    tokenAMin: formatAsset(0, opts.tokenA),
    tokenBMin: formatAsset(0, opts.tokenB),
    deadline: 0,
  };
  const collectData: CollectData = {
    poolId: opts.poolId,
    owner,
    recipient: owner,
    tickLower: opts.tickLower,
    tickUpper: opts.tickUpper,
    tokenAMax: opts.tokenAMax,
    tokenBMax: opts.tokenBMax,
  };

  const actions: ActionSpec[] = [
    {
      contract: ALCOR_SWAP_CONTRACT,
      name: "subliquid",
      plain: { ...subData, liquidity: String(opts.liquidity) },
      dataBytes: packSubLiquid(subData),
    },
  ];
  if (opts.collectAll) {
    actions.push({
      contract: ALCOR_SWAP_CONTRACT,
      name: "collect",
      plain: { ...collectData },
      dataBytes: packCollect(collectData),
    });
  }
  return await dispatchActions({
    account: owner,
    permission: opts.permission,
    actions,
    policy: {},
  });
}

/** Stake an Alcor LP position into an active farm (`swap.alcor::stake`). */
export async function signAndPushStakePosition(opts: {
  account: string;
  permission: string;
  incentiveId: number;
  posId: number;
}): Promise<{ txid: string }> {
  const owner = walletSession() ? String(walletSession()!.actor) : opts.account;
  return await dispatchActions({
    account: owner,
    permission: opts.permission,
    actions: [
      {
        contract: ALCOR_SWAP_CONTRACT,
        name: "stake",
        plain: { incentiveId: opts.incentiveId, posId: opts.posId },
        dataBytes: packAlcorStake({ incentiveId: opts.incentiveId, posId: opts.posId }),
      },
    ],
  });
}
