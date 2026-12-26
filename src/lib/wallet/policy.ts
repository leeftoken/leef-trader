/**
 * Transaction policy firewall.
 *
 * Every action this app ever signs — session key, Cloud Wallet or Anchor —
 * passes through `assertActionPolicy` BEFORE a signer sees it. The signer is
 * never a generic "sign anything" primitive: an action is only allowed when
 * it is structurally exactly what the trading desks intend:
 *
 *  - token `transfer` to the Alcor AMM (`swap.alcor`), from the signing
 *    account, with a quantity whose symbol, contract AND precision match the
 *    verified token catalog, and a memo that is either an LP `deposit` or a
 *    well-formed `swapexactin#…` route paying out to the signing account;
 *  - `addliquid` / `subliquid` / `collect` on `swap.alcor`, owned by (and
 *    paying to) the signing account;
 *  - reward claims only: `swap.alcor::getreward` (well-formed incentive +
 *    position ids) and `leefrewarder::claim` for the signing account.
 *
 * Anything else — unknown contracts, unknown actions, spoofed token
 * contracts, foreign receivers, malformed memos — is rejected, so a UI or
 * strategy bug can never turn into an arbitrary on-chain action.
 *
 * `arbFloorViolation` enforces the second hard invariant: an atomic arb is
 * only signed when the sell legs' ON-CHAIN min-outs (what the chain actually
 * guarantees) sum to at least `quoteIn × (1 + minProfitPct)`. Quoted profit is
 * not proof — the memo min-outs are.
 */
import { LEEF_CONTRACT, LEEF_SYMBOL, WAX_CONTRACT, WAX_SYMBOL } from "@/lib/leef/types";
import type { LeefSnapshot } from "@/lib/leef/types";
import {
  PLATFORM_FEE_ACCOUNT,
  PLATFORM_FEE_MEMO,
} from "@/lib/leef/platform-fee";
import { DEFIBOX_SWAP, NEFTY_SWAP, TACO_SWAP, dustSafeMinOut } from "@/lib/leef/venues";
import { isAccountName, parseAsset, tokenCatalog } from "./tokens";

/** Alcor's on-chain AMM contract on WAX. Swaps execute as token transfers into it. */
export const ALCOR_SWAP_CONTRACT = "swap.alcor";

/**
 * Hard ceiling on the slippage tolerance the firewall will sign, percent.
 * The UI sliders already stop at 2.5–3%; anything larger is refused outright
 * (a bug or a tampered setting must not widen the on-chain floor).
 */
export const MAX_SLIPPAGE_PCT = 3;
const ALLOWED_SWAP_TO = new Set([ALCOR_SWAP_CONTRACT, DEFIBOX_SWAP, TACO_SWAP, NEFTY_SWAP]);

/** The only actions this app may ever call on the AMM contract itself. */
const ALCOR_AMM_ACTIONS = new Set(["addliquid", "subliquid", "collect", "getreward", "stake", "stakelastpos"]);

/** LEEF staking rewarder: `claim { user }` pays the caller's own rewards. */
export const LEEF_REWARDER = "leefrewarder";

/** SAT staking contract. Regular stakers claim their own rewards here. */
export const SAT_STAKE_CONTRACT = "smartastake1";
/** SAT token contract. A restake is a transfer to the staking contract, memo "stake". */
export const SAT_TOKEN_CONTRACT = "sattoken1111";

/** System contract for resource staking (CPU/NET). Self-stake only. */
const EOSIO_SYSTEM = "eosio";
const EOSIO_ACTIONS = new Set(["delegatebw"]);

/** Minimal token identity the policy needs — symbol + contract + precision. */
export type PolicyToken = { symbol: string; contract: string; decimals: number };

export type PolicyAction = {
  contract: string;
  name: string;
  /** Plain action data (from/to/quantity/memo for transfers). */
  plain: Record<string, unknown>;
};

/** Economic floor a non-arb Alcor swap must enforce on-chain (see PolicyContext). */
export type SwapFloor = {
  /** Approved input the user/bot sized, in tokenIn units. */
  amountIn: number;
  /** Router-quoted output, in tokenOut units. */
  expectedOut: number;
  /** Slippage tolerance the min-out sum must respect, percent. */
  slippagePct: number;
  tokenIn: PolicyToken;
  tokenOut: PolicyToken;
};

export type PolicyContext = {
  /** Snapshot-derived catalog (LEEF pools, aux pools, token universe). */
  snap?: Pick<LeefSnapshot, "pools" | "aux" | "universe">;
  /** Extra tokens the caller vouches for (e.g. the two sides of an LP pool). */
  extraTokens?: PolicyToken[];
  /**
   * Platform-fee transfers present in this action list: max allowed amount
   * per "SYMBOL@contract". The recipient is NOT read from here — the rule
   * checks the compile-time constant directly, so no caller, quote, API
   * response or AI can redirect the fee.
   */
  platformFee?: { maxByKey: Record<string, number> };
  /**
   * Non-arb Alcor swap floor, enforced at the firewall: the action list's
   * swapexactin memos must carry REAL on-chain min-outs (> 0) whose sum
   * clears `expectedOut × (1 − slippagePct/100)`, and the transfers may not
   * pull more than the approved `amountIn`. Without this, a router/proxy
   * response with a min-out-0 memo or an inflated input would sail through
   * the structural checks with zero on-chain guarantee.
   */
  swapFloor?: SwapFloor;
};

/** One parsed `swapexactin#<pools>#<receiver>#<minOut SYM@contract>#<flags>` memo. */
export type SwapMemo = {
  poolIds: number[];
  receiver: string;
  minAmount: number;
  minSymbol: string;
  minContract: string;
};

/**
 * Canonical symbol → token map for policy checks. Base tokens (WAX, LEEF, …)
 * are inserted first and can never be overridden by pool/universe data, so a
 * spoofed "LEEF" on a foreign contract can never displace leefmaincorp.
 */
function policyTokens(ctx?: PolicyContext): Map<string, PolicyToken> {
  const map = new Map<string, PolicyToken>();
  const put = (t: PolicyToken) => {
    if (!t.symbol || !t.contract) return;
    const key = t.symbol.toUpperCase();
    if (!map.has(key)) {
      map.set(key, { symbol: key, contract: t.contract, decimals: t.decimals });
    }
  };
  for (const t of tokenCatalog(ctx?.snap)) put(t); // BASE first — authoritative
  for (const p of ctx?.snap?.aux ?? []) {
    put(p.tokenA);
    put(p.tokenB);
  }
  for (const u of ctx?.snap?.universe ?? []) put(u);
  for (const t of ctx?.extraTokens ?? []) put(t);
  return map;
}

/**
 * Parse and structurally validate a swap.alcor memo. The `<receiver>`
 * placeholder is normalized against the expected account first. Returns null
 * on ANY deviation — a memo we can't fully understand is never signed.
 */
export function parseSwapMemo(raw: string, account: string): SwapMemo | null {
  const memo = raw.replaceAll("<receiver>", account).trim();
  const parts = memo.split("#");
  if (parts.length !== 5) return null;
  const [tag, poolsRaw, receiver, minRaw, flags] = parts;
  if (tag !== "swapexactin") return null;
  const poolIds = (poolsRaw ?? "").split(",").map((p) => Number(p));
  if (poolIds.length === 0 || poolIds.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (receiver !== account) return null;
  const m = (minRaw ?? "").trim().match(/^(\d+(?:\.\d+)?)\s+([A-Z0-9]+)@([a-z1-5.]{1,13})$/);
  if (!m) return null;
  const minAmount = Number(m[1]);
  if (!Number.isFinite(minAmount) || minAmount < 0) return null;
  if (!/^\d+$/.test(flags ?? "")) return null;
  return { poolIds, receiver, minAmount, minSymbol: m[2]!, minContract: m[3]! };
}

function fail(reason: string): never {
  throw new Error(`Transaction policy: ${reason}`);
}

function checkTransfer(
  action: PolicyAction,
  account: string,
  tokens: Map<string, PolicyToken>,
  feeCtx?: { maxByKey: Record<string, number> },
): void {
  const from = String(action.plain.from ?? "");
  const to = String(action.plain.to ?? "");
  const quantity = String(action.plain.quantity ?? "");
  const memo = String(action.plain.memo ?? "");

  if (from !== account) fail(`transfer from "${from}" but the signer is "${account}"`);

  // Platform fee: a transfer to the canonical fee account with the canonical
  // memo, a known token at the right contract+precision, and an amount within
  // the caller-vouched bound. Anything else to a non-AMM is rejected below.
  if (to === PLATFORM_FEE_ACCOUNT) {
    if (memo !== PLATFORM_FEE_MEMO) fail("fee transfer must carry the canonical fee memo");
    const asset = parseAsset(quantity);
    if (!asset || !(asset.amount > 0)) fail(`bad fee quantity "${quantity}"`);
    const known = tokens.get(asset!.symbol);
    if (!known) fail(`unknown fee token ${asset!.symbol}`);
    if (known!.contract !== action.contract) {
      fail(`fee token ${asset!.symbol} lives at ${known!.contract}, not ${action.contract}`);
    }
    const frac = quantity.trim().split(/\s+/)[0]?.split(".")[1] ?? "";
    if (frac.length !== known!.decimals) fail(`fee precision mismatch for ${asset!.symbol}`);
    const max = feeCtx?.maxByKey[`${asset!.symbol}@${action.contract}`];
    if (max == null) fail("fee transfer without a platform-fee policy context");
    if (asset!.amount > max + 1e-12) {
      fail(`fee ${asset!.amount} exceeds the vouched maximum ${max}`);
    }
    return;
  }

  // SAT restake: sattoken1111 transfer of SAT to smartastake1 with memo "stake".
  if (to === SAT_STAKE_CONTRACT) {
    if (action.contract !== SAT_TOKEN_CONTRACT) {
      fail(`SAT restake must use ${SAT_TOKEN_CONTRACT}, not ${action.contract}`);
    }
    if (memo !== "stake") fail('SAT restake memo must be "stake"');
    if (!/^\d+\.\d{4} SAT$/.test(quantity.trim())) {
      fail(`SAT restake quantity must be 4 decimals, got "${quantity}"`);
    }
    const sat = parseAsset(quantity);
    if (!sat || !(sat.amount > 0) || sat.symbol !== "SAT") fail(`bad SAT restake quantity "${quantity}"`);
    return;
  }

  if (!ALLOWED_SWAP_TO.has(to)) {
    fail(`transfers may only go to allowlisted AMMs, not "${to}"`);
  }
  const asset = parseAsset(quantity);
  if (!asset || !(asset.amount > 0)) fail(`bad quantity "${quantity}"`);
  const known = tokens.get(asset!.symbol);
  if (!known) fail(`unknown token ${asset!.symbol} — refusing to transfer it`);
  if (known!.contract !== action.contract) {
    fail(
      `${asset!.symbol} lives at ${known!.contract}, not ${action.contract} — possible spoof`,
    );
  }
  // The asset string's precision must match the catalog's verified precision.
  const frac = quantity.trim().split(/\s+/)[0]?.split(".")[1] ?? "";
  if (frac.length !== known!.decimals) {
    fail(
      `${asset!.symbol} precision ${frac.length} doesn't match the catalog's ${known!.decimals}`,
    );
  }

  if (memo.trim() === "deposit") return; // LP deposit leg
  if (to === DEFIBOX_SWAP) {
    const m = memo.trim().match(/^swap,(\d+),(\d+)$/);
    if (!m) fail("Defibox memo must be swap,<min_out_units>,<pair_id>");
    // Same rule as Nefty: the min-out (raw output units) must ask >= 1 unit.
    // `swap,0,<pair>` is structurally valid but guarantees nothing on-chain.
    if (!/^[1-9]\d*$/.test(m[1]!)) {
      fail("Defibox memo carries a zero min-out — no on-chain guarantee");
    }
    return;
  }
  if (to === TACO_SWAP) {
    const m = memo.trim().match(/^(\d+)(?:\.(\d+))?\s+([A-Z0-9]+)@([a-z1-5.]{1,13})$/);
    if (!m) fail("Taco memo must be `<min> SYM@contract`");
    const minToken = tokens.get(m[3]!);
    if (!minToken || minToken.contract !== m[4]) {
      fail(`Taco min-out ${m[3]}@${m[4]} isn't the verified token for that symbol`);
    }
    // The min-out asset must use the token's verified precision, otherwise
    // the contract may misread the amount (or refuse the memo).
    if ((m[2] ?? "").length !== minToken!.decimals) {
      fail(
        `Taco min-out precision ${(m[2] ?? "").length} doesn't match ${m[3]}'s ${minToken!.decimals}`,
      );
    }
    if (!/[1-9]/.test(`${m[1]}${m[2] ?? ""}`)) {
      fail("Taco memo carries a zero min-out — no on-chain guarantee");
    }
    return;
  }
  if (to === NEFTY_SWAP) {
    // Format pinned to the live contract: `swap:<CODE>,min:<rawUnits>`.
    // WaxOnEdge sends `swap:<CODE>` with NO min — a zero floor. After the C1
    // hardening every swap leg must carry a real (> 0) min-out we computed,
    // so the `,min:` clause is mandatory here and must ask ≥ 1 raw unit.
    const m = memo.trim().match(/^swap:([A-Z0-9]{1,7}),min:(\d+)$/);
    if (!m) fail("Nefty memo must be `swap:<PAIRCODE>,min:<units>`");
    if (!/^[1-9]\d*$/.test(m[2]!)) {
      fail("Nefty memo carries a zero min-out — no on-chain guarantee");
    }
    return;
  }
  const swap = parseSwapMemo(memo, account);
  if (!swap) {
    fail("transfer memo is neither an LP deposit nor a valid swapexactin route to this account");
  }
  if (!(swap!.minAmount > 0)) {
    fail("swap memo carries a zero min-out — no on-chain guarantee");
  }
  const minToken = tokens.get(swap!.minSymbol);
  if (!minToken || minToken.contract !== swap!.minContract) {
    fail(
      `swap min-out ${swap!.minSymbol}@${swap!.minContract} isn't the verified token for that symbol`,
    );
  }
}

/**
 * The signing permission must be explicit and never `owner`. Returns null
 * when acceptable, else the reason. Checked by every signer path (session
 * key AND external wallet) right next to `assertActionPolicy`.
 */
export function signingPermissionViolation(permission: string | null | undefined): string | null {
  const p = (permission ?? "").trim();
  if (!p) return "signer requires an explicit permission (no silent 'active' default)";
  if (p === "owner") return "refusing to sign with the owner permission";
  if (!/^[a-z1-5.]{1,12}$/.test(p)) return `"${p}" is not a valid permission name`;
  return null;
}

/** Throwing form of `signingPermissionViolation`. */
export function assertSigningPermission(permission: string | null | undefined): void {
  const v = signingPermissionViolation(permission);
  if (v) fail(v);
}

/**
 * Validate a whole action list against the trading policy. Throws with a
 * precise reason on the first violation; returns void when every action is
 * an allowed, well-formed trading action.
 */
export function assertActionPolicy(
  actions: PolicyAction[],
  account: string,
  ctx?: PolicyContext,
): void {
  if (!isAccountName(account)) fail(`"${account}" is not a valid WAX account name`);
  if (actions.length === 0) fail("nothing to execute");
  const tokens = policyTokens(ctx);
  for (const action of actions) {
    if (action.contract === ALCOR_SWAP_CONTRACT) {
      if (!ALCOR_AMM_ACTIONS.has(action.name)) {
        fail(`action ${action.name} on ${ALCOR_SWAP_CONTRACT} is not allowed`);
      }
      const owner = String(action.plain.owner ?? "");
      if (owner && owner !== account) fail(`${action.name} owner "${owner}" ≠ signer`);
      const recipient = String(action.plain.recipient ?? "");
      if (recipient && recipient !== account) fail(`${action.name} pays "${recipient}" ≠ signer`);
      if (action.name === "getreward" || action.name === "stake") {
        // Incentive reward claim: pays the position owner (the contract
        // requires the owner's auth). Only well-formed ids, nothing else.
        const keys = Object.keys(action.plain).sort().join(",");
        if (keys !== "incentiveId,posId") fail(`${action.name} takes exactly incentiveId + posId`);
        for (const k of ["incentiveId", "posId"] as const) {
          const v = action.plain[k];
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
            fail(`${action.name} ${k} must be a non-negative integer`);
          }
        }
      }
      if (action.name === "stakelastpos") {
        // Same-transaction farm stake of the position just created by addliquid.
        // Live ABI is only incentiveId — a posId here would be the wrong action.
        const keys = Object.keys(action.plain).sort().join(",");
        if (keys !== "incentiveId") fail("stakelastpos takes exactly incentiveId");
        const v = action.plain.incentiveId;
        if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
          fail("stakelastpos incentiveId must be a non-negative integer");
        }
      }
      continue;
    }
    // SAT staking claim: only for the signing account, and only as the first
    // half of a compound (claim, then restake the claimed SAT).
    if (action.contract === SAT_STAKE_CONTRACT) {
      if (action.name !== "claim") fail(`action ${action.name} on ${SAT_STAKE_CONTRACT} is not allowed`);
      if (Object.keys(action.plain).join(",") !== "owner") fail("SAT claim takes exactly { owner }");
      if (String(action.plain.owner ?? "") !== account) fail("SAT claim may only claim for the signing account");
      continue;
    }

    // LEEF rewarder claim: only for the signing account, no other fields.
    if (action.contract === LEEF_REWARDER) {
      if (action.name !== "claim") fail(`action ${action.name} on ${LEEF_REWARDER} is not allowed`);
      if (Object.keys(action.plain).join(",") !== "user") fail("claim takes exactly { user }");
      if (String(action.plain.user ?? "") !== account) fail("claim may only claim for the signing account");
      continue;
    }
    // Resource staking: only self-delegatebw with plain WAX quantities.
    // `transfer: true` would GIVE the stake away — never allowed.
    if (action.contract === EOSIO_SYSTEM) {
      if (!EOSIO_ACTIONS.has(action.name)) {
        fail(`action ${action.name} on ${EOSIO_SYSTEM} is not allowed`);
      }
      const from = String(action.plain.from ?? "");
      const receiver = String(action.plain.receiver ?? "");
      if (from !== account || receiver !== account) {
        fail("delegatebw may only stake from and to the signing account");
      }
      if (action.plain.transfer === true) fail("delegatebw with transfer=true gives away the stake");
      for (const field of ["stake_net_quantity", "stake_cpu_quantity"] as const) {
        const q = String(action.plain[field] ?? "");
        const asset = parseAsset(q);
        if (!asset) fail(`bad ${field} "${q}"`);
        if (asset!.symbol !== "WAX") fail(`delegatebw must stake WAX, not ${asset!.symbol}`);
        const frac = q.trim().split(/\s+/)[0]?.split(".")[1] ?? "";
        if (frac.length !== 8) fail(`WAX stake precision must be 8 decimals, got ${frac.length}`);
      }
      continue;
    }
    if (action.name !== "transfer") {
      fail(`only token transfers + AMM liquidity actions are allowed — got ${action.contract}::${action.name}`);
    }
    checkTransfer(action, account, tokens, ctx?.platformFee);
  }

  // A SAT compound is exactly claim then restake, in that order, and nothing else
  // may sneak a SAT transfer to the staking contract into an unrelated list.
  const satClaims = actions.filter((a) => a.contract === SAT_STAKE_CONTRACT && a.name === "claim");
  const satRestakes = actions.filter(
    (a) => a.name === "transfer" && String(a.plain.to ?? "") === SAT_STAKE_CONTRACT,
  );
  if (satClaims.length || satRestakes.length) {
    const paired =
      actions.length === 2 &&
      satClaims.length === 1 &&
      satRestakes.length === 1 &&
      actions[0] === satClaims[0] &&
      actions[1] === satRestakes[0];
    if (!paired) fail("SAT compound must be exactly smartastake1::claim followed by the SAT restake transfer");
  }

  // Non-arb swap floor: when the caller vouches the economics, the memos'
  // ON-CHAIN min-outs must back the quote and the transfers must stay inside
  // the approved input. Checked against the actual action list, not the
  // caller's summary.
  if (ctx?.swapFloor) {
    const legs = actions
      .filter(
        (a) => a.name === "transfer" && String(a.plain.to ?? "") === ALCOR_SWAP_CONTRACT,
      )
      .map((a) => ({
        input: String(a.plain.quantity ?? ""),
        memo: String(a.plain.memo ?? ""),
      }));
    const violation = swapFloorViolation({ floor: ctx.swapFloor, legs, account });
    if (violation) fail(violation);
  }
}

/* ------------------------------------------------------------------ */
/* Atomic-arb profit floor                                             */
/* ------------------------------------------------------------------ */

/** Structural view of a router leg — what the floor check needs. */
export type ArbLegLike = { input: string; memo: string };

/**
 * Verify the transaction-level arb invariant against the actual router legs:
 *
 *   Σ sell-leg min-outs  ≥  (Σ buy-leg inputs) × (1 + minProfitPct)
 *
 * where the min-outs are what the swap.alcor contract enforces on-chain.
 * Quoted output is NOT proof: a router quote with a slippage band can dip
 * below the configured floor, and this check is what catches that before a
 * signature exists. Returns null when the invariant holds, else the reason.
 */
export function arbFloorViolation(opts: {
  /** Total quote-token input the plan sized (ANY quote token, not just WAX). */
  quoteIn: number;
  minProfitPct: number;
  buyLegs: ArbLegLike[];
  sellLegs: ArbLegLike[];
  account: string;
  /** Quote token identity — defaults to canonical WAX. */
  quote?: { symbol: string; contract: string };
  /** Intermediate base token identity — defaults to canonical LEEF. */
  base?: { symbol: string; contract: string };
}): string | null {
  const { quoteIn, minProfitPct, buyLegs, sellLegs, account } = opts;
  const quote = {
    symbol: (opts.quote?.symbol ?? WAX_SYMBOL).toUpperCase(),
    contract: opts.quote?.contract ?? WAX_CONTRACT,
  };
  const base = {
    symbol: (opts.base?.symbol ?? LEEF_SYMBOL).toUpperCase(),
    contract: opts.base?.contract ?? LEEF_CONTRACT,
  };
  if (!(quoteIn > 0)) return "arb size must be positive";
  if (buyLegs.length === 0 || sellLegs.length === 0) {
    return "arb needs fresh Alcor router legs for both sides";
  }

  let buyIn = 0;
  for (const leg of buyLegs) {
    const input = parseAsset(leg.input);
    if (!input || input.symbol !== quote.symbol || !(input.amount > 0)) {
      return `buy leg input isn't a ${quote.symbol} amount: "${leg.input}"`;
    }
    const memo = parseSwapMemo(leg.memo, account);
    if (!memo) return "buy leg memo failed validation (pools/receiver/min-out)";
    if (memo.minSymbol !== base.symbol || memo.minContract !== base.contract) {
      return `buy leg min-out isn't ${base.symbol}@${base.contract}`;
    }
    buyIn += input.amount;
  }
  // Router splits must never pull MORE than the risk-sized clip. (Less is
  // fine — the floor below scales to the actual spend.)
  if (buyIn > quoteIn * 1.0001) {
    return `router wants to pull ${buyIn.toFixed(8)} ${quote.symbol} but the plan sized ${quoteIn.toFixed(8)} ${quote.symbol}`;
  }

  let minQuoteOut = 0;
  for (const leg of sellLegs) {
    const input = parseAsset(leg.input);
    if (!input || input.symbol !== base.symbol || !(input.amount > 0)) {
      return `sell leg input isn't a ${base.symbol} amount: "${leg.input}"`;
    }
    const memo = parseSwapMemo(leg.memo, account);
    if (!memo) return "sell leg memo failed validation (pools/receiver/min-out)";
    if (memo.minSymbol !== quote.symbol || memo.minContract !== quote.contract) {
      return `sell leg min-out isn't ${quote.symbol}@${quote.contract}`;
    }
    minQuoteOut += memo.minAmount;
  }

  const floor = buyIn * (1 + minProfitPct / 100);
  // One quote quantum (1e-8) of slack: 10 * 1.012 is 10.120000000000001 in
  // IEEE-754 — an exactly-at-floor min-out must pass, not die to float dust.
  if (minQuoteOut + 1e-8 < floor) {
    return (
      `route no longer clears the profit floor — enforced min-out ${minQuoteOut.toFixed(8)} ${quote.symbol} ` +
      `< required ${floor.toFixed(8)} ${quote.symbol} (${minProfitPct}% over ${buyIn.toFixed(4)} ${quote.symbol} in)`
    );
  }
  return null;
}

/**
 * Verify the non-arb swap invariant against the actual router legs:
 *
 *   Σ memo min-outs  ≥  expectedOut × (1 − slippagePct/100),  every min-out > 0
 *   Σ leg inputs     ≤  amountIn × 1.0001
 *
 * where the min-outs are what the swap.alcor contract enforces on-chain.
 * The router quote's numbers are NOT proof: a compromised API or proxy can
 * quote a rich `output`/`minReceived` while the memo — the only thing the
 * chain enforces — guarantees nothing, or size `swaps[].input` at the whole
 * wallet balance. Mirrors `arbFloorViolation`. Returns null when the
 * invariant holds, else the reason.
 */
export function swapFloorViolation(opts: {
  floor: SwapFloor;
  legs: ArbLegLike[];
  account: string;
}): string | null {
  const { floor, legs, account } = opts;
  if (!(floor.amountIn > 0)) return "swap size must be positive";
  if (!Number.isFinite(floor.slippagePct) || floor.slippagePct > MAX_SLIPPAGE_PCT) {
    return `slippage ${floor.slippagePct}% exceeds the ${MAX_SLIPPAGE_PCT}% hard cap`;
  }
  if (legs.length === 0) return "swap needs fresh Alcor router legs";

  let spent = 0;
  let minOut = 0;
  for (const leg of legs) {
    const input = parseAsset(leg.input);
    if (!input || input.symbol !== floor.tokenIn.symbol || !(input.amount > 0)) {
      return `swap leg input isn't a ${floor.tokenIn.symbol} amount: "${leg.input}"`;
    }
    spent += input.amount;
    const memo = parseSwapMemo(leg.memo, account);
    if (!memo) return "swap leg memo failed validation (pools/receiver/min-out)";
    if (memo.minSymbol !== floor.tokenOut.symbol || memo.minContract !== floor.tokenOut.contract) {
      return `swap leg min-out isn't ${floor.tokenOut.symbol}@${floor.tokenOut.contract}`;
    }
    if (!(memo.minAmount > 0)) {
      return "swap leg memo carries a zero min-out — no on-chain guarantee";
    }
    minOut += memo.minAmount;
  }
  // Router splits must never pull MORE than the approved amount. (Less is
  // fine — the floor above scales to the quote, not the spend.)
  if (spent > floor.amountIn * 1.0001) {
    return (
      `router wants to pull ${spent.toFixed(8)} ${floor.tokenIn.symbol} ` +
      `but only ${floor.amountIn.toFixed(8)} was approved`
    );
  }

  // The floor is the SAME ask the memos are built from (dustSafeMinOut —
  // never a fabricated number): slippage-adjusted and quantized for normal
  // trades, exactly 1 raw unit for dust outputs (waxterminal roundingSafeMin
  // lesson: a strict slippage ask below ~1000 raw units reverts on pool tick
  // rounding it cannot honor). Dust trades therefore accept any non-zero
  // execution rather than reverting — gated by size, so sandwich risk is
  // bounded to dust. Every leg's min-out must still be > 0 (checked above).
  const minFloor = dustSafeMinOut(
    floor.expectedOut,
    Math.max(0, floor.slippagePct) / 100,
    floor.tokenOut.decimals,
  );
  // One output-token quantum of slack for IEEE-754 dust (see arbFloorViolation).
  if (minOut + 1e-8 < minFloor) {
    return (
      `route no longer clears the slippage floor — enforced min-out ${minOut.toFixed(8)} ` +
      `${floor.tokenOut.symbol} < required ${minFloor.toFixed(8)} ` +
      `(${floor.slippagePct}% under the quoted ${floor.expectedOut.toFixed(8)})`
    );
  }
  return null;
}

/** Sum the on-chain-enforced min-outs of router legs (0 for unparseable legs). */
export function memoMinOutSum(legs: ArbLegLike[], account: string): number {
  let sum = 0;
  for (const leg of legs) {
    sum += parseSwapMemo(leg.memo, account)?.minAmount ?? 0;
  }
  return sum;
}
