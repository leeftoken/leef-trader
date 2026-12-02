/**
 * POST /api/token-risk — server-side token scam / copycat screen (Vercel function).
 *
 * Body: { tokens: [{ symbol, contract, usdPrice?, tvlUsd? }] } (max 4)
 * Reply: { available: true, results: { "SYM@contract": { copycat, scam } } }
 *        or { available: false } when the service is not configured / down.
 *
 * Provider path: the shared LEEF Signer Jev gateway (/api/judge) first — the
 * same path /api/jev uses, so the screen works wherever Jev works without a
 * second copy of the key. Only if the gateway is unreachable and a legacy
 * server env var TYPESAFE_API_KEY exists is the TypeSafe API called directly.
 * Neither a key nor an upstream body is ever returned or logged.
 *
 * Consumers: the swap desk's advisory notice, and the Jev CONTROL seam via a
 * cached, fail-open read (src/lib/leef/jev-toxicity.ts). Unavailable or slow
 * means { available: false } and nothing is blocked; only an explicit cached
 * high-risk score can veto a candidate there. This route itself never signs.
 */
import {
  buildJevRequest,
  isKnownToken,
  parseJevResponse,
  parseTokenRiskRequest,
  tokenId,
  type TokenRisk,
  type TokenRiskInput,
} from "../src/lib/leef/token-risk-core.js";
import { guard } from "./_guard.js";

declare const process: { env: Record<string, string | undefined> };

const GATEWAY_URL =
  process.env.LEEF_JEV_GATEWAY_URL ||
  process.env.TYPESAFE_BACKUP_URL ||
  "https://leef-trader-ai.leef-trader.workers.dev/api/judge";
const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
/** Whole-screen deadline across the gateway and the legacy fallback. Under the client's 4 s. */
const TIMEOUT_MS = 3_500;
const CACHE_TTL_MS = 6 * 3600_000;
const cache = new Map<string, { at: number; risk: TokenRisk }>();

// Whole-reply cache (60s) keyed by the canonical token set: repeat UI polls for
// the same tokens never re-hit the upstream quota within a minute, on top of
// the 6h per-token cache above. In-memory — per warm instance, like `cache`.
const REPLY_TTL_MS = 60_000;
const replyCache = new Map<string, { at: number; results: Record<string, TokenRisk> }>();

/** Ask the gateway, then (only if it failed) the legacy direct key. Null = unavailable. */
async function askProvider(todo: readonly TokenRiskInput[]): Promise<unknown | null> {
  const deadline = Date.now() + TIMEOUT_MS;
  const request = buildJevRequest(todo);
  const remaining = (): number => Math.max(250, deadline - Date.now());

  try {
    // The gateway fixes the model from its private manifest: send no model,
    // no Authorization header and no key.
    const res = await fetch(GATEWAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ state: request.state, questions: request.questions }),
      signal: AbortSignal.timeout(remaining()),
    });
    if (res.ok) {
      const data: unknown = await res.json().catch(() => null);
      if (data && typeof data === "object" && (data as { answers?: unknown }).answers) return data;
    }
  } catch {
    /* fall through to the legacy path */
  }

  const key = process.env.TYPESAFE_API_KEY;
  if (!key || Date.now() >= deadline) return null;
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(remaining()),
    });
    return res.ok ? await res.json().catch(() => null) : null;
  } catch {
    return null;
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export async function POST(request: Request): Promise<Response> {
  // Audit LT-2: per-IP rate limit (+ optional bearer auth when TRADER_API_TOKEN
  // is set) runs BEFORE any body parsing or upstream quota spend.
  const blocked = guard(request, { route: "token-risk" });
  if (blocked) return blocked;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
  const tokens = parseTokenRiskRequest(body);
  if (!tokens) return json({ error: "expected { tokens: [{ symbol, contract }] } (1-4 tokens)" }, 400);

  const replyKey = tokens.map(tokenId).sort().join("|");
  const cached = replyCache.get(replyKey);
  if (cached && Date.now() - cached.at < REPLY_TTL_MS) {
    return json({ available: true, results: cached.results });
  }

  const results: Record<string, TokenRisk> = {};
  const now = Date.now();
  const todo = tokens.filter((t) => {
    if (isKnownToken(t)) return false;
    const hit = cache.get(tokenId(t));
    if (hit && now - hit.at < CACHE_TTL_MS) {
      results[tokenId(t)] = hit.risk;
      return false;
    }
    return true;
  });
  if (!todo.length) {
    replyCache.set(replyKey, { at: Date.now(), results });
    return json({ available: true, results });
  }

  const upstream = await askProvider(todo);
  if (!upstream) return json({ available: false });
  const parsed = parseJevResponse(upstream, todo);
  // A reply that scored none of the requested tokens is "unavailable", not "safe".
  if (Object.keys(parsed).length === 0) return json({ available: false });
  for (const [id, risk] of Object.entries(parsed)) {
    cache.set(id, { at: now, risk });
    results[id] = risk;
  }
  replyCache.set(replyKey, { at: now, results });
  return json({ available: true, results });
}
