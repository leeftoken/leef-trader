# AI Analyst

Optional second-opinion layer, powered by your own AI gateway
([Leef-signer](https://github.com/leeftoken/Leef-signer) — a Cloudflare
Worker you deploy, holding your own provider key as a Worker Secret).

```
AI desk (browser)                     your Cloudflare Worker              PPQ
  compact JSON context  ──POST /api/ai──▶  server system prompt   ──▶  deepseek
  (prices, stats,                     + forced model + JSON mode        (ZDR)
   evidence aggregates)                    + rate limit + timeout
                  ◀── chat completion (analysis JSON) ──
```

## The invariant that matters

**The AI is an analyst, never the trading engine.**

- Nothing from the gateway is on the trade path. Strategies, NetEdge, the
  exact-quote gates, the governor and the policy firewall decide and execute
  exactly as before — fully deterministically.
- The worker itself forces `"trade_authorization": false` into every
  response; the desk strips that key before display.
- Gateway down, slow, CORS-blocked or over budget → the desk shows the error;
  trading is unaffected. Client timeout 35s: the worker caps upstream
  generation at 30s (ZDR flash generates ~30–60 tok/s; a full analysis is
  6–25s). AI calls are fire-and-forget outside the trading loop, so the cap
  only ever bounds the analysis fetch — never a trade.
- Every AI call is written to the [evidence journal](./EVIDENCE.md)
  (`kind: "ai"`, task + latency + digest) so the analyst's own track record
  is auditable — but AI entries never touch per-strategy trading statistics.

## Tasks

| Task                 | Context sent (compact — scalars and short lists, never raw snapshots) |
|----------------------|------------------------------------------------------------------------|
| `market_analysis`    | LEEF/WAX marks, WAX-oracle quality, top-6 LEEF pools, last 8 tape prints, bot mode + last 5 decision reasons |
| `strategy_analysis`  | Full bot config (goals/risk), session P&L, open position, per-strategy calibration aggregates |
| `evidence_review`    | The aggregated evidence journal: per-strategy evidence + grouped gate-failure signatures |

There is also a **growth-target mix suggester** on the Bot desk's Treasure
card (`strategy_analysis` with `mode: "growth_target_selection"`): the
analyst ranks liquid, venue-trusted universe tokens into a 1–5 mix, a human
applies it, and the deterministic growth engine trades it through the same
gates as everything else.

The worker pairs `data` with its own server-side system prompt — the client
cannot inject a system prompt or pick a different model.

## Master switch + modes

The AI desk has a three-state mode control (persisted per browser):

- **OFF** — exactly zero calls leave the browser. Trading is unaffected.
- **SUGGEST** (default) — on-demand analyses; learning artifacts shadow until
  a human promotes them on the Evidence desk.
- **CONTROLLED** — the deterministic LearningGovernor may auto-promote
  artifacts that beat their baseline on fresh evidence. Still no AI
  signature authority anywhere.

## Auto-review (AI live helper)

When the bot is running and AI isn't OFF, the analyst reads the evidence
journal **every N trades** (default 8; 5/10/20 selectable on the AI desk)
and may propose typed `learning_artifacts`. Every proposal is parsed
defensively (typed schema, evidence-scoped, clamped) and governor-validated
before entering shadow — auto-review can never touch the trade path
directly. Failures are journal lines, never incidents; the engine trades on
while a review is in flight.

## Setup checklist

1. Deploy your gateway with Leef-signer (default URL preset is already in
   the desk; the URL is editable and persisted per-browser).
2. **CORS**: the worker must return `Access-Control-Allow-Origin` for THIS
   deployment's origin on both the OPTIONS preflight and the POST response —
   the desk shows the exact origin string to add when calls fail. (If every
   origin gets a headerless 200 on preflight, redeploy the worker with the
   CORS allowlist filled in — the Leef-signer wizard's Security step.)
3. Rate limit: the worker allows 20 req/min per IP; the desk budgets 18 and
   shows the remaining count.

## Troubleshooting

- **`Gateway HTTP 504 — PROVIDER_TIMEOUT`**: the upstream model did not
  answer within the worker's 30s cap. Check the model id (`PPQ_MODEL` var),
  PPQ status, or try a faster model from the `/v1/models` catalog.
- **`Unreachable / CORS` badge**: DNS/offline, or the origin is not
  allowlisted (see checklist #2).
- Health check (`GET /api/health`) validates the PPQ key without spending a
  model call — the desk pings it on open.

## Jev token screen (advisory UI, cached bot-path veto)

`POST /api/token-risk` (Vercel function `api/token-risk.ts`) asks TypeSafe's Jev model two
Noul questions per token — *likely copycat/impersonation of a well-known WAX token?* and
*likely scam/honeypot/rug pattern?* — in one batched request, 3.5 s deadline, 6 h in-memory cache.
The swap desk shows a caution (≥ 0.5) or warning (≥ 0.7) notice for the pair's tokens.

- Provider path: the shared Signer Jev gateway (`/api/judge`, the same path as `/api/jev`), so it works
  wherever Jev works. Only if the gateway fails and a legacy server env var `TYPESAFE_API_KEY` exists
  (see `.env.example`; never `VITE_`-prefixed, never sent to the browser) is the TypeSafe API called
  directly.
- The swap-desk notice never disables, sizes or alters a trade. The trade path never imports the screen
  client; the Jev CONTROL seam reads it only through `jev-toxicity.ts`, a cached, fail-open read
  (enforced in `ai-boundary.test.ts`). Unconfigured/down/timeout → `{ available: false }` → nothing
  cached, nothing blocked. Only an explicit cached score ≥ 0.7 can veto a candidate in CONTROL.
- Known tokens (WAX, LEEF, SAT on `sattoken1111`, wrapped stables, TLM, …) are never sent or flagged.

## Jev execution seam (CONTROL)

Separate from the analyst gateway: `POST /api/jev` asks TypeSafe Jev for typed judgments that
`ai-executor.ts` turns into a proposal. The full contract — questions, thresholds, size caps, the
preset-linked confidence floor, the 2.5 s wait budget and the fail-open rule — is in
[AI-CONTROL](./AI-CONTROL.md); in short:

- Jev answers up to four typed questions about **one** engine candidate: `trade_decision` (Noul,
  required), `toxicity` (Noul), `regime_fit` (Noul) and `size_bucket` (Choice: quarter / half / full,
  buy and swap only). Noul values are direct probabilities of "yes". The proposal is bound to a versioned
  fingerprint of the exact candidate (strategy, contract-aware pair, input amount, USD notional,
  expected output/edge, impact, pool liquidity, pools, hops and route).
- Default is **OFF** (zero Jev calls).
- **SUGGEST** — Jev runs on the existing background/non-blocking cadence; proposals surface on the AI
  desk, warm the verdict cache, and do not gate execution.
- **CONTROL** — the bot starts a request for the exact deterministic candidate at the beginning of the
  cycle and waits for it at the execution gate for at most 2.5 s. An explicit NO, a sub-floor answer, a
  toxicity or regime veto, or a cached high-risk token flag pauses the candidate. A usable YES (live or a
  recent cached one for the same trade) proceeds with the size cap applied. A timeout, error, malformed or
  stale answer **fails open** to the engine's own verdict — Jev can only remove or shrink a candidate,
  never enlarge one. Every candidate that proceeds still runs the unchanged gauntlet (USD bounds, learned
  ceiling, exact-quote gate, governor, resource preflight, policy firewall, simulation, sign/reconcile).
  Enabling CONTROL requires an explicit confirm dialog; the store refuses `setAiControl("control")`
  without `confirmed`.
- The CONTROL confirm dialog discloses that balances, open position size/USD, strategy, and pool stats go
  to TypeSafe. No keys.
- Jev cannot suppress a protective engine exit.

CONTROL is session-only and is deliberately excluded from `leef-terminal-sync`; a full browser reload
resets Jev to OFF and requires the explicit confirmation again. The store migration also resets any older
persisted CONTROL value to OFF. `/api/jev` is rate-limited per IP per warm instance; set `TRADER_API_TOKEN`
to require a bearer (the public web app currently calls it without one).
