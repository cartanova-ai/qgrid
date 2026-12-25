# OpenAI Direct Codex Runtime

Use this reference before changing OpenAI transport, concurrency, routing, prompt-cache affinity, OAuth, quota lookup, image generation, realtime voice, or cancellation.

## Source files

- Provider surface (thin): `packages/api/src/utils/providers/openai/openai-dispatcher.ts`. `OpenAIDispatcher` builds the token pool, the Responses runtime, and the voice client (`openai-voice-client.ts`), keeps the first two private, and delegates its public methods to them. Decisions is a stateless function it runs through the pool.
- Token pool shared by every OpenAI API: `openai-token-pool.ts` (`OpenAITokenPool`: weighted selection behind the quota gate, rate-limit cache, OAuth refresh, token add/update/remove, `acquireToken` for Responses slots, and `runWithToken` for non-Responses calls). Listeners registered with `onTokenInvalidated` run on refresh and removal; the Responses runtime registers its `retireClient` in its constructor. The pool owns the injected `fetch`, and the 401 check is `isOpenAIUnauthorizedError` in `openai-backend-protocol.ts`. Token selection and results use the common `MediaTokenSelection` / `MediaDispatchResult` types.
- Concurrency: `openai-concurrency.ts` (`OpenAIConcurrencyLimiter`: per-token slots and the FIFO queue; `HandshakeGate`; `OpenAICapacityError`), with env parsing in `openai-transport-config.ts`.
- Responses runtime: `openai-responses-runtime.ts` (`OpenAIResponsesRuntime`: `run`/`runDirect`, request options, the per-token direct-client cache, `inFlight`, `ImageGenerationError`).
- Native Decisions: `openai-decisions.ts`.
- Direct client and transport interface: `openai-direct-client.ts`.
- Request, identity headers, and normalized events: `openai-backend-protocol.ts`.
- SSE decoding: `openai-sse.ts`.
- Direct PKCE OAuth and refresh: `openai-oauth.ts`, `openai-refresh.ts`, `openai-callback-relay.ts`.
- Direct quota lookup: `openai-quota.ts`.
- Realtime voice (STT/TTS): `openai-realtime-protocol.ts`, `openai-voice-client.ts`.
- Provider integration and history: `packages/api/src/application/qgrid/qgrid.dispatcher.ts`, `conv-routing.ts`.

## Thinking control

`providerOptions.qgrid.thinking` reaches the Responses builder as a boolean. False overrides request/default effort and sends `reasoning: { effort: "none" }` without a reasoning summary. True uses a valid resolved effort, or explicitly sends `low` when effort is absent or unsupported, so a raw API request cannot fall back to a non-thinking backend default. Omission preserves the existing behavior: valid effort is forwarded; absent or unsupported effort leaves the backend default in effect. True and omission retain the requested reasoning summary policy. `none` belongs only to the internal wire type, not the public effort enum.

The 2026-10-10 subscription probe accepted off for `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna` (and the since-removed `gpt-5.5`); a 2026-10-27 probe also accepted it for `gpt-6.1-terra`. `gpt-6-astra` and `gpt-6.1-sol` explicitly rejected it. Other model IDs are unverified for off and are rejected locally only when false is requested. Model-access failures are not evidence of mandatory thinking. Validate terminal success and response settings, not HTTP 200 alone: errors can arrive within SSE. The same policy applies to text-model requests driving image generation, not to the image model itself.

## Adding an OpenAI model

Use this checklist whenever a model is added. A public API release does not by itself prove
availability or identical limits on qgrid's ChatGPT-subscription route.

1. Fetch the official model page and pricing table. Record the exact ID, Standard input/output,
   cache-read and cache-write prices, long-context threshold and multipliers, modalities,
   structured-output support, and reasoning restrictions. Do not infer pricing from a related model.
2. Inspect the current Codex model catalog (`~/.codex/models_cache.json`) for the exact slug,
   `supported_reasoning_levels`, and `context_window`. Separate public API specifications from
   subscription catalog values. Catalog availability is not a successful generation test.
3. Add pricing and the subscription `maxEffort` to `OPENAI_COSTS` in
   `packages/api/src/utils/providers/common/model-cost.ts`. Preserve existing historical model
   rows. The shared calculator also prices request logs; no separate dashboard price table is needed.
4. Add `openai/<slug>` to `QgridSupportedModel` in `packages/ai-sdk/src/index.types.ts` and
   `QGRID_MODEL_GROUPS` in `packages/api/src/application/qgrid/qgrid.types.ts`. That list feeds the
   `/api/qgrid/models` catalog, which the dashboard chat and voice model selectors read at runtime
   (`ModelOptions.tsx`), so no dashboard component changes are needed. The web package does not import
   the SDK model union. Keep existing defaults unless a default change is requested.
5. Verify model ID and effort propagation through SDK generation/streaming, provider dispatch,
   Responses construction, and returned model metadata. New models use the existing OpenAI
   route; do not add a second transport or enable built-in tools automatically.
6. Update the root and AI SDK README model lists, type snippets, capability/pricing tables,
   and affected skill contracts. Sync the canonical skill to its checked mirror.
7. Test prices, cache accounting, the long-context boundary, reasoning levels, and SDK request
   propagation. Run relevant provider tests, API/web/SDK type checks, SDK build, and `mise run check`.
   Report mocked tests separately from any live smoke test. Model registration does not authorize
   a release, version bump, deployment, or remote migration.

### GPT-6 Astra, Sol, Luna, GPT-6.1 Sol, GPT-6.1 Terra, GPT-6.2 Astra/Sol, and GPT-6.3 Astra

`openai/gpt-6-astra` uses the existing text generation, streaming and structured-output paths.
The model supports image input. The language-model SDK adapter forwards user-message image parts
as `input_image` (image→text); assistant image parts are dropped with an `unsupported` warning.
Image generation/editing references belong to
`generateImage({ model: qgrid.image(...), prompt: { text, images } })`; dashboard chat uses its
own raw/server image inputs.
Standard API-equivalent prices per million tokens are input $10, cached input $1, cache write
$12.50, and output $50. Above 272,000 input tokens, the full request uses 2x input/cache rates and
1.5x output rates. These are qgrid's cost estimates, not subscription billing amounts or Fast-tier prices.

Sources: [model specification](https://developers.openai.com/api/docs/models/gpt-6-astra) and
[pricing](https://developers.openai.com/api/docs/pricing), checked 2026-09-07. The public model page
lists a 1,050,000-token context window, 922,000 maximum input and 128,000 maximum output, with effort
through `max`. The Codex subscription catalog checked on the same date lists `context_window=272000`
and `low | medium | high | xhigh | max | ultra`; qgrid therefore permits `ultra` on this route.
Do not present the public 1.05M context as a verified subscription-route limit.

`openai/gpt-6-sol` and `openai/gpt-6-luna` (released 2026-09-22) use the same paths. Standard prices per
million tokens: Sol input $2, cached input $0.20, cache write $2.50, output $10; Luna input $0.10, cached
input $0.01, cache write $0.125, output $0.50. Both apply the same 272K long-context multipliers. The Codex
subscription catalog checked 2026-09-23 lists `context_window=272000` for both, effort through `ultra` for
Sol and through `max` for Luna, and default `medium`. Sources: [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol),
[Luna](https://developers.openai.com/api/docs/models/gpt-6-luna), and [pricing](https://developers.openai.com/api/docs/pricing).
The same check confirmed no price changes for Astra, GPT-5.6 Sol/Terra/Luna, or GPT-5.5.
Live generation with qgrid's exact request shape and identity headers (`codex_cli_rs/0.147.0`) succeeded for
both on 2026-09-23, while Codex CLI 0.154.0 received `400 The 'gpt-6-sol' model is not supported when using Codex
with a ChatGPT account` and its catalog fetch omitted both models until 0.156.1. The backend gate is therefore tied
to something the newer CLI sends, not to the User-Agent version alone; a Codex CLI failure does not imply a qgrid failure.

`openai/gpt-6.1-sol` (released 2026-09-29 at DevDay) uses the same paths. Standard prices per million tokens:
input $2, cached input $0.10, cache write $2.50, output $10, with the same 272K multipliers; only cached input
differs from GPT-6 Sol. The Codex subscription catalog fetched 2026-09-30 with `client_version=0.159.2` lists
`context_window=272000`, effort through `ultra`, default `low`, and text+image input. The
[model page](https://developers.openai.com/api/docs/models/gpt-6.1-sol) separately lists 1.05M context, 922K
maximum input, 128K maximum output, effort through `max`, and a 2026-04-30 knowledge cutoff. Live generation with
qgrid's exact request shape and `codex_cli_rs/0.147.0` headers succeeded on 2026-09-30, while Codex CLI 0.157.1
received `400 The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account` and 0.159.2
succeeded; the pinned User-Agent version did not need to change. The catalog now labels GPT-6 Sol
"Previous generation workhorse model" without a retirement date. Ultrafast (`service_tier: "ultrafast"`, $60 /
$6 / $300) is a public-API tier for GPT-6 Astra only; the subscription catalog exposes just the `fast` tier.
`openai/gpt-6.1-terra` (released 2026-10-26) uses the same paths. Standard prices per million tokens:
input $1, cached input $0.05, cache write $1.25, output $5, with the same 272K multipliers and the 2x Fast rate;
every rate is exactly half of GPT-6.1 Sol. The Codex subscription catalog fetched 2026-10-27 with
`client_version=0.164.0` lists `context_window=500000`, effort through `ultra`, default `low`, and text+image input;
the same fetch also raised GPT-6.1 Sol to `context_window=500000`. The
[model page](https://developers.openai.com/api/docs/models/gpt-6.1-terra) separately lists 1.05M context, 922K
maximum input, 128K maximum output, and effort `none` through `max`. On 2026-10-27, `low`, `max`, and structured
output succeeded through a local qgrid server, and a direct probe with qgrid's client accepted `effort: "none"`
with zero reasoning tokens.

`openai/gpt-6.2-astra` and `openai/gpt-6.2-sol` (released 2026-11-17) use the same paths. Standard prices per
million tokens: Astra input $8, cached input $0.40, cache write $10, output $40 (20% below GPT-6 Astra except cached
input); Sol input $2, cached input $0.10, cache write $2.50, output $10 (identical to GPT-6.1 Sol). Both apply the same
272K multipliers and the 2x Fast rate. Ultrafast is a public-API tier for both (3x Standard through 2027-02-28, 6x from
2027-03-01); qgrid does not price it. The Codex subscription catalog fetched 2026-11-18 with `client_version=0.169.0`
lists `context_window=272000` for Astra and `500000` for Sol, effort through `ultra`, default `low`, and
`multi_agent_reasoning_effort=xhigh`. The model pages
([Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra), [Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol))
list 1.05M context, 922K maximum input, 128K maximum output, structured outputs, and state that the API rejects effort
`none`. On 2026-11-18, `low`, `ultra`, and structured output succeeded for both through a local qgrid server
(Astra `ultra` once returned a transient `servers are currently overloaded` before succeeding). Thinking off was not
probed; both stay outside `THINKING_OFF_MODELS`.

`openai/gpt-6.3-astra` uses the same paths. Its Standard prices (input $8, cached input $0.40, 30-minute cache write
$10, output $40), 272K long-context rates, and 2x Fast rate are identical to GPT-6.2 Astra; it has no Ultrafast tier
([model page](https://developers.openai.com/api/docs/models/gpt-6.3-astra), [pricing](https://developers.openai.com/api/docs/pricing),
checked 2026-12-12). The public page lists 1.05M context, 922K maximum input, 128K maximum output, text, image, and
audio input, and effort `low` through `max`. The Codex subscription catalog fetched 2026-12-12 with
`client_version=0.177.3` lists `context_window=272000`, effort through `ultra` plus `persistent`, default `medium`,
`multi_agent_reasoning_effort=xhigh`, and text+image+audio input; a fetch the same day with `client_version=0.176.0`
omitted the model, so catalog visibility is client-version gated. Generation is not: on 2026-12-12, `low`, `ultra`,
structured output, and AI SDK streaming succeeded through a local qgrid server with the pinned `codex_cli_rs/0.147.0`
headers, and the response named `gpt-6.3-astra`. Thinking off was not probed; it stays outside `THINKING_OFF_MODELS`.
qgrid forwards only text and image parts, so audio input is not available through the SDK.

`persistent` is not an effort level. It is a 24-hour deadline mode
([guide](https://developers.openai.com/api/docs/guides/persistent-reasoning)): the request omits `reasoning.effort`, sets
`reasoning.experimental.persistent.deadline: "24h"`, and adds the hosted `clock` tool; responses carry
`reasoning_deadline` and `current_time_reminder` items, and the turn ends `incomplete` with
`reasoning_deadline_exceeded` when time runs out. Codex also injects a `persistent_turn_budget` instruction for it.
qgrid does not support it: it keeps hosted tools disabled, uses a 600-second default request timeout, and has no
background-response lifecycle. `OPENAI_EFFORTS` therefore stays `low` through `ultra`, and `maxEffort` for
GPT-6.3 Astra is `ultra`.

`ultra` is a Codex client mode, not a wire value: the backend rejects it with `Invalid value: 'ultra'` and accepts
effort only through `max`. Codex CLI pairs `ultra` with sub-agent delegation and sends the catalog's
`multi_agent_reasoning_effort` (`xhigh` for Astra and GPT-6.1 Sol/Terra), else `max`, else the highest supported
level. qgrid has no delegation, so it accepts `ultra` where the catalog lists it but sends `max`, the deepest
single-request reasoning; request logs keep the requested `ultra`. Before this mapping (fixed in 2.15.1) every
`ultra` request failed. Verified live for GPT-6.1 Terra and Sol on 2026-10-27.

## Existing OpenAI model pricing and limits

Checked 2026-09-23 (GPT-6.1 rows 2026-10-27, GPT-6.2 rows 2026-11-18, GPT-6.3 Astra and GPT-5.6 Sol rows 2026-12-12) against the official [Standard pricing table](https://developers.openai.com/api/docs/pricing)
and the local Codex subscription catalog. Prices are USD per million tokens:

| Model | Input | Cached input | Cache write | Output | Codex context | Maximum Codex effort |
|---|---:|---:|---:|---:|---:|---|
| GPT-6.3 Astra | 8 | 0.40 | 10 | 40 | 272K | ultra |
| GPT-6.2 Astra | 8 | 0.40 | 10 | 40 | 272K | ultra |
| GPT-6.2 Sol | 2 | 0.10 | 2.50 | 10 | 500K | ultra |
| GPT-6 Astra | 10 | 1 | 12.50 | 50 | 272K | ultra |
| GPT-6.1 Sol | 2 | 0.10 | 2.50 | 10 | 500K | ultra |
| GPT-6.1 Terra | 1 | 0.05 | 1.25 | 5 | 500K | ultra |
| GPT-6 Sol | 2 | 0.20 | 2.50 | 10 | 272K | ultra |
| GPT-6 Luna | 0.10 | 0.01 | 0.125 | 0.50 | 272K | max |
| GPT-5.6 Sol | 5 | 0.50 | 6.25 | 30 | 272K | ultra |
| GPT-5.6 Terra | 2 | 0.20 | 2.50 | 12 | 272K | ultra |
| GPT-5.6 Luna | 0.20 | 0.02 | 0.25 | 1.20 | 272K | max |
| GPT-5.5 | 5 | 0.50 | Not published | 30 | 272K | xhigh |

GPT-5.3-Codex-Spark has a 128K catalog context and effort through `xhigh`; its token pricing
remains an explicitly documented generic estimate. Retired model pricing rows remain for legacy logs.
The catalog does not establish a maximum output size. GPT-5.6 public API specifications list 1.05M
context, 922K maximum input and 128K maximum output; do not conflate them with the subscription limits.
Codex default effort is `low` for GPT-6.2 Astra/Sol, GPT-6.1 Sol/Terra and GPT-5.6 Sol, `medium` for GPT-6.3 Astra, GPT-6 Astra/Sol/Luna, and GPT-5.6 Terra/Luna.
SDK 3.3.0 removed the ids the Codex/ChatGPT route no longer serves from the SDK type, the price table, and the thinking-off list: GPT-5.5 (rejected for ChatGPT accounts on 2026-11-13), GPT-5.4 and GPT-5.4 mini (retired 2026-08-31; a 2026-12-11 request returned `The 'gpt-5.4-mini' model is not supported when using Codex with a ChatGPT account.`, which qgrid surfaces as 500), GPT-5.3 Codex, GPT-5.3 Codex Spark, and GPT-5.2. Request logs keep their stored costs; the read path never reprices them.
The SDK default remains `low` regardless of the backend default.

GPT-5.6 Sol's promotional pricing ($4 / $0.40 / $5 / $20) ended 2026-11-30; the pricing page checked 2026-12-12 lists
$5 / $0.50 / $6.25 / $30, and `model-cost.ts` uses those rates. Never guess a price change before it is published.
All OpenAI rows in `model-cost.ts` were re-verified against the pricing page on 2026-12-12; only GPT-5.6 Sol changed. Above 272K input,
GPT-6, GPT-5.6 and GPT-5.5 apply 2x input/cache and 1.5x output to the full request.

Changing the price table affects new calculations and legacy estimates that resolve rates on read.
It does not rewrite persisted request-log costs or backfill historical records. Report a historical
recalculation as a separate data change; do not silently include it in a pricing update.

## Private backend boundary

OpenAI requests go directly to `https://chatgpt.com/backend-api/codex/responses` with an HTTPS `POST`. The response is an SSE stream. Qgrid sends the subscription bearer token, ChatGPT account id, content negotiation fields, and Codex CLI `originator` and `User-Agent` identity headers.

This is a private ChatGPT backend, not a documented public API. Its URL, accepted fields, required headers, event shapes, quota response, and availability can change without notice. Unit tests use mocked HTTP/SSE fixtures. Do not describe those tests as live provider verification.

`QGRID_OPENAI_TRANSPORT=https|websocket` selects the transport once when dispatcher configuration is resolved; WebSocket is the default and other values fail fast. WebSocket mode scheme-swaps the Responses HTTPS URL to `wss` and reuses one connection for sequential requests with the same prompt-cache affinity. Requests without cache affinity use one connection each. HTTPS remains available but does not preserve prompt-cache connection affinity. Qgrid does not replay ambiguous requests. Only a definitively rejected 401 handshake may refresh credentials and reconnect once.

Each token has at most four WebSocket upgrades in CONNECTING at once (`HandshakeGate`, kept per token id by the Responses runtime so clients rebuilt after a credential refresh or re-registration share it). Further handshakes wait in FIFO order and leave on abort. The slot is released when the handshake opens, is rejected, errors, or aborts; it is never held while streaming. An upgrade that stalls for 15 seconds fails, so it cannot block the token's other handshakes. This wait happens inside the request, so it counts toward TTFT.

A handshake rejected with HTTP 403 falls back once to `OpenAIHttpsTransport` for that turn, with the same credentials, body, identity headers, and signal. This is not a replay: the backend refused the upgrade before `response.create` was sent. Each fallback logs a warning with the token name and client request id (`OpenAI WebSocket handshake rejected with HTTP 403 on ...`). A failure of the HTTPS request reaches the caller unchanged, and the next turn tries WebSocket again. One turn refreshes credentials at most once across both transports.

Socket cleanup keeps the `error` listener: `ws` emits the `terminate()` error of a still-CONNECTING socket on the next tick, and an unlistened `error` event crashes the process.

The active HTTPS/SSE request receives the composed caller/timeout signal. Qgrid never replays a POST after a transport, 429, or 5xx failure because acceptance is ambiguous. A 401 may refresh credentials and retry once because the backend rejected that attempt. Since 2.22.2 an upstream 429 (HTTP response or WebSocket handshake; `OpenAIProtocolError.status === 429`) reaches the caller as HTTP 429 on query, voice, and Decisions, with the upstream `Retry-After` when one was sent (`openaiRateLimited` via `throwGrokCallerError` in `qgrid.frame.ts`); before that it surfaced as 500. Other upstream statuses, including an unsupported-model 400, still surface as 500 because the server error handler trusts only Sonamu exceptions. On a stream the failure is an SSE `error` event with no status.

## Request and stream behavior

Every request sends `store: false`, `stream: true`, full Responses-format history, and `include: ["reasoning.encrypted_content"]`. Optional reasoning, verbosity, service tier, structured-output schema, image generation, and `prompt_cache_key` fields are added when requested.

`normalizeOpenAISSE` handles chunk boundaries and converts private backend events into qgrid's normalized text, output-item, image, usage, completion, and error events. The HTTPS transport may retry a failure only before any visible event. It refreshes credentials once on a pre-event 401. Once output is visible, an error is returned rather than replaying a request that may already have produced output.

The caller's `AbortSignal` is passed through token selection (including a pending quota lookup), the concurrency queue, the handshake wait, and `fetch`. Cancellation aborts active transport work.

## Token routing

Execution is stateless per request: take a slot on a token, send the request, release the slot. Upstream limits still surface as backend responses (429 etc.), which qgrid does not retry.

Each token runs at most `QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN` Responses requests at once (default 20, 0 is unlimited), including chat-driven and standalone images. Voice and Decisions neither take slots nor count toward the cap. The cap is per server process, so instances that share a token add up. A token at its cap is left out of weighted selection, so work spills over to tokens with headroom. A cache-affinity token at its cap also spills over; an explicit `tokenName` waits for its own token.

When no compatible token has a slot, the request joins one FIFO queue shared by all tokens (`QGRID_OPENAI_MAX_QUEUE_SIZE`, default 200; `QGRID_OPENAI_QUEUE_TIMEOUT_MS`, default 90000). `release` hands the slot to the first compatible waiter in the same synchronous step. Do not add an `await` between a release and its handoff: the queue removed in `d8ba887f` had a queue-head race from exactly that. The new owner rechecks the token's quota while holding the slot; if the token is over its threshold, the request gives the slot back and waits again in its original position with its original deadline. Waiters read the pool's live active and `quotaBlocked` state, so lifting a quota block must go through `unblock`, which offers the token to them. Queued requests do not poll quota: a token that recovers while they wait is noticed at the next quota lookup, normally a new request's.

A full queue, a queue timeout, a request `timeout` that expires in the queue, or having no active token inside its quota left to serve the waiter throws `OpenAICapacityError`. Nothing was sent upstream, so a retry is safe. `qgrid.frame.ts` answers 503 on `query`, including image requests, and the server error handler adds `Retry-After: 30`; on a stream it is an SSE `error` event whose message carries the delay. A caller abort leaves the queue as an ordinary cancellation. Queue time is spent before `runDirect` starts its clock, so request-log TTFT excludes it, but it does count toward the request `timeout`.

Selection picks among active, quota-eligible tokens: a cache-affinity-preferred token is used when eligible; otherwise smooth weighted round-robin (token weights set relative share; affinity hits do not advance weighted state). If every active token is over its quota threshold, the request fails with `QuotaThresholdExceededError`; with no active tokens it fails with `NO_OPENAI_WORKERS`.

Quota lookup failures fail open. A successful lookup over a token's configured threshold excludes that token until the cached usage is refreshed.

A quota HTTP 401 uses the same per-token refresh path as generation, then retries the GET once. Explicit permanent refresh error codes (string or nested `error.code`) mark the credentials as requiring re-login and deactivate the token through the shared auth-death path. Other lookup failures do not prove an expired login. In-flight quota lookups and cached results are scoped to a metadata generation; a subscriber credential update takes precedence over an older refresh result.

## Full-history replay and cache affinity

Qgrid no longer retains an OpenAI provider thread. It sends the full conversation history on every turn. The AI SDK derives a model-scoped opaque value from `sessionKey`; the server validates and forwards it as `prompt_cache_key`.

The legacy `threadCoord` and `runContext` shape remains for compatibility, but it carries cache affinity rather than a process or provider-thread address. Do not infer worker lifetime, thread presence, or delta-only replay from `workerId`, `threadId`, or `epoch`.

Stable affinity can improve provider prompt-cache reuse only when the serialized prefix remains stable. System prompt, tool/schema framing, message order, and model changes can still prevent a cache hit. Image generation sends full input and retains no provider conversation state.

## OAuth, identity, refresh, and quota

OpenAI browser login is implemented directly with authorization-code PKCE:

1. Generate verifier, SHA-256 challenge, and state.
2. Open a loopback callback relay on a port OpenAI registered for the Codex CLI client.
3. Build the OpenAI authorize URL with Codex CLI-compatible client, scope, originator, and simplified-flow fields.
4. Validate pending state on callback.
5. Exchange the code directly at `https://auth.openai.com/oauth/token`.
6. Parse account id and plan claims, then store access, refresh, and id tokens.

The redirect URI is not qgrid's own server address. OpenAI matches the Codex CLI client's redirect URIs by exact string and registers only `http://localhost:1455/auth/callback` and `http://localhost:1457/auth/callback`. Sending qgrid's configurable port instead makes `/oauth/authorize` fail with `invalid_authorize_request`, which the browser renders as a generic "Authentication Error / error_code: unknown_error" page before any login screen.

Loopback dashboards use automatic completion: `openai-callback-relay.ts` binds `127.0.0.1:1455` (falling back to `1457`) for the login window and 302-forwards only `code` and `state` to qgrid's own `/auth/callback` route. Both ports being busy — typically a running `codex login` — fails the local login start with a message naming them.

Remote dashboards use manual completion because the browser's `localhost` is not the qgrid server. Qgrid signs the authorize request with the registered `http://localhost:1455/auth/callback` URI without opening a server relay and returns `mode: "code"`. After login the browser may show a connection failure at that loopback URL; the user copies the full address-bar URL into the dashboard. `oauthComplete` validates the cached state, extracts only `code` and `state`, and performs the same token exchange and account replacement as the automatic callback.

Refresh posts the stored refresh token directly to the token endpoint, deduplicates concurrent refreshes, and persists rotated credentials. Generation sends Codex CLI identity headers built by `buildCodexIdentityHeaders`.

Quota is fetched directly from `https://chatgpt.com/backend-api/wham/usage` with the same identity headers. Qgrid normalizes the primary usage window and caches it for 60 seconds. This private response format has the same stability warning as the Responses endpoint.

## Usage and images

OpenAI usage reports total input, cached input, output, reasoning, and total tokens for the request. Preserve cached input as a subset of input; do not add it to input again when computing cache-hit rate.

Raw/server image requests are opt-in and non-stream to the caller. Every OpenAI image request uses standalone Images: the image model `openai/gpt-image-2`, explicit chat-model `imageGeneration: true`, and the auto chat function. These are not public language-model SDK options: SDK image generation uses `qgrid.image()` / `generateImage`. Output is PNG only. The raw `imageGenerationOptions.outputFormat` enum still accepts `jpeg`/`webp` for schema compatibility, but the API rejects them before generation. Returned bytes determine the MIME type when recognizable, with the reported format as fallback; preserve that type through qgrid content and request-log image data URLs. Image costs use reported image usage when available, otherwise the requested quality/size price table. Auto or unsupported sizes use the 1536x1024 price, and omitted quality uses medium. These are API-price estimates, not observed output settings or subscription charges.

Until 2026-11-09, explicit chat-model requests without transparency used the hosted Responses `image_generation` tool, read image usage from `response.completed.response.tool_usage.image_gen`, and stored route `codex-responses`. A 2026-11-09 live probe found that the backend passes the driver's `reasoning.effort` to that tool as `complexity`, which the effective tool model `gpt-image-2-codex` rejects for low, medium, and high (`Complexity 'low' is not supported for this image model`). The same request without effort succeeded. qgrid therefore sends explicit chat-model requests to standalone Images and no longer registers or parses the hosted tool. Older request logs may still show route `codex-responses` and JPEG/WebP output. Evidence: `docs/diagnosis/2026-11-09-gpt-image-2-6-probe.md`.

### Standalone image routes

The explicit image-model route `openai/gpt-image-2` with raw `imageGeneration: true` uses standalone Images for opaque, auto, or transparent backgrounds. It is exposed by `qgrid.image()` / AI SDK `generateImage`; the raw flag is an internal transport detail. Public `generateText` has no image-generation options. Reference inputs select `images/edits`, otherwise `images/generations`. Direct image output is PNG-only; decode and validate returned dimensions, applying the transparent-and-visible pixel requirement only when transparency was explicitly requested. Preserve returned background, quality, model, and image usage without claiming requested hints were honored. Image-model requests cannot use chat tools, structured output, auto-image mode, or streaming. The `gpt-image-2` wire identifier does not establish the serving Images version or selectable 2.5 variant.

Raw/server chat-model requests with explicit `imageGeneration: true` use Codex `images/generations` or `images/edits` for every background. The same selected subscription token, cancellation deadline, in-flight tracking, and one definitive 401 refresh apply. Use JSON content negotiation; do not reuse the Responses SSE Accept header. Never replay an ambiguous generation or fall back to opaque output/IS-Net. This explicit route runs `gpt-image-2` directly, so actual model metadata differs from the requested driver ID, ordinary driver usage stays zero, and driver controls such as effort, verbosity, and prompt cache keys are not sent. Image response usage and actual settings are preserved on `generation`; usage belongs to the first output only. Costs remain explicitly estimated from public prices.

The direct image request adapter preserves text/system context and reference images (maximum five), rejects unsupported structured/tool requests before generation, and validates PNG contents with pngjs. Explicit transparency requires both a fully transparent pixel and visible content; opaque or entirely empty results fail that requirement. Invalid or oversized results fail for every background. Returned dimensions come from the decoded PNG; qgrid never silently resizes. A 2026-09-08 live request returned 1254x1254/medium for requested 1024x1024/high. Do not promise exact size/quality enforcement. See `openai-image-generation.ts` and opt-in `transparent`/`transparent-edit` cases in the image smoke script.

### Automatic dashboard chat images

Raw `QueryInput.imageGeneration` accepts boolean or `"auto"`; these flags are absent from the public AI SDK language-model options. OpenAI dashboard chat sends `"auto"` through one non-stream POST per turn. The dispatcher registers only the qgrid-defined Responses function `generate_image`, with server-validated arguments `prompt: string`, `transparent_background: boolean`, and `num_last_images_to_include: integer` from 0 to 5. Its wire setting is `strict: false`, matching Codex: the 2026-10-14 live Astra probe failed with `strict: true` even after removing bounds, and succeeded with `strict: false` with bounds retained. Keep server-side required-field/type/range/extra-field validation. It does not register the native hosted `image_generation` tool in auto mode. The server executes the function against standalone Codex Images with `model: gpt-image-2`, using the same selected token and abort signal, without another text-driver request. Both ordinary and transparent images use this route. The client must not implement a `request_image_generation` decision loop; no public SDK tool factory is exposed.

The driver receives complete text and image history and writes a self-contained generation/edit prompt. `num_last_images_to_include: 0` starts a fresh generation, even when historical images exist. A positive count selects the last N conversation images in chronological order for editing, up to five. Do not pass all history to the Images endpoint or assume it retains previous images. Use the selected references and the function's prompt for the direct request.

Auto mode accepts text-only completion when no image tool was attempted. Explicit `true` still requires an image, and an attempted image tool that returns no complete image still fails. Caller tools and `outputSchema` are incompatible with auto mode. At most one `generate_image` call is allowed per turn. Auto image output is PNG-only; reject explicit JPEG/WebP options before generation rather than converting output or falling back to hosted Responses.

Auto image turns preserve the Responses driver model and token usage; image model, settings, and usage remain separate generation metadata. Their combined cost is a chat-driver estimate plus an image-usage estimate. If the image stage fails after the driver completed, carry that completed driver result internally so error/aborted logs still record its usage and price once. Do not attach partial image output or claim a successful image cost. Do not apply the explicit standalone route's zero-driver accounting to auto turns. Full image history is replayed on each turn without reusable provider conversation state. Global image-tool opt-in remains unchanged outside chat to preserve regular callers' tool framing and cache behavior.

Standalone Images returns PNG. Verify bytes rather than model claims, and add no format conversion. See `docs/solutions/architecture-patterns/qgrid-native-auto-image-generation-2.9.8.md`.

### Size hints and observed dimensions (2026-10-13)

`size` accepts `auto` or positive-integer WIDTHxHEIGHT hints. Keep the requested value separate from observed output metadata; do not promise exact dimensions or inject a resize. Prompt for the desired ratio. Twelve live subscription requests across hosted Responses and standalone generation/edit returned 841x1870 for 9:20, 941x1672 for 4K portrait, and 2172x724 for 4:1 (clamped to 3:1). Explicit 1152x2560 and even 1x1 hints returned 1254x1254 for a neutral prompt. These approximately 1.57MP observations are not a universal limit. Public API limits (16-pixel multiples, up to 4K) are not the private backend contract. Latest upstream Codex at `12cca49c81c8aa6a37a5cc4e39964ee3b70f9458` hardcodes `size: auto` for image generation/editing and saves bytes without resizing.

## Realtime voice (speech-to-text, text-to-speech)

Sources: `openai-realtime-protocol.ts` (wire constants, session builders, PCM helpers), `openai-voice-client.ts` (one-shot STT/TTS client), `OpenAIDispatcher.transcribe/speak`, `qgrid.frame.ts` `transcribeOpenAI`/`speakOpenAI`, plan `docs/plans/2026-10-17-openai-realtime-audio-plan.md`, matrix `docs/diagnosis/2026-10-17-openai-realtime-audio-probe.md`.

`openai/<id>` on `POST /api/qgrid/transcribe` and `/speak` runs OpenAI realtime sessions with the same ChatGPT subscription tokens as Codex. The request shape mirrors `openai/codex` main (2026-10-17); each constant in `openai-realtime-protocol.ts` cites its Codex source line. Keep that fidelity: no `OpenAI-Beta` header (the server answers `beta_api_shape_disabled` for `realtime=v1`), no `openai-alpha`, no `intent=quicksilver` query. Headers are `Authorization`, `ChatGPT-Account-Id`, `originator`, `User-Agent`, `x-session-id`, `voice-session-id`, `session-id`, `thread-id`, identical on the POST and both WebSockets.

- STT is the Codex subscription path: `POST https://chatgpt.com/backend-api/codex/realtime/calls` with `{sdp, session}` (synthetic Opus-only SDP offer; the transcription session is Codex's exact V2 shape), `201` + `Location: /v1/realtime/calls/rtc_…`, then a sideband `wss://api.openai.com/v1/realtime?call_id=…`. Per-request `language`/`prompt` and `turn_detection: null` go in a sideband `session.update`; audio goes as 1 s `input_audio_buffer.append` chunks plus one `commit`; the result is `conversation.item.input_audio_transcription.completed`. A call with no ICE connection is torn down about 30 s after creation (25 s idle fine, 31 s gone), so the client enforces a 25 s deadline from the POST. When that attempt ends in teardown (deadline, sideband closed/errored or handshake rejected before the transcript — `isSidebandTeardownError`), the client retries once on the direct `wss://api.openai.com/v1/realtime?intent=transcription` socket with the same headers and session (`OpenAIVoiceClientOptions.sttDirectFallback`, default on; 60 s bound). Server `error` events and `/calls` 4xx never trigger the fallback. The request log records `transport` (`realtime-calls` | `realtime-ws`) and `fallbackReason`; `callId` and quota headers are absent after a fallback. The direct socket is the same non-Codex path as TTS, so a 401/403 there means it was gated. Input must already be PCM16: WAV (`audio/wav`) or raw PCM (`audio/pcm;rate=…;channels=…`), downmixed and linearly resampled to 24 kHz mono like Codex's `convert_pcm16`; compressed input is a 400. The server reports no language or duration: `durationSec` is computed from the PCM sent and `language` echoes the request.
- TTS is the one deviation from Codex. The `/calls` sideband never carries `response.output_audio.delta` (media stays on RTP, verified twice), and qgrid has no RTP stack, so speech uses the direct `wss://api.openai.com/v1/realtime?model=<id>` socket, which Codex itself treats as API-key-only (`realtime_conversation.rs:1931-1955`) but which accepts the ChatGPT bearer today. The session is Codex's V2 conversational payload minus `tools`, with a verbatim-reading system prompt (labeled `# Role & Objective` / `# Rules` / `# Examples` sections with capitalized never-answer rules; the caller's `instructions` follow as `# Style`), the text wrapped in `<script>…</script>` as the one `conversation.item.create` user item, and `response.create`; the output is concatenated PCM16 24 kHz returned as WAV (default) or raw PCM. OpenAI realtime has 10 preset voices, matching the Codex v2 list (`alloy ash ballad coral echo sage shimmer verse marin cedar`, default `marin`); others fail with 400. The model's own `response.output_audio_transcript.done` and `response.done.usage` audio/text tokens are logged with the request for fidelity checks. Treat a 401/403 on this socket as the path being gated: fail with the upstream error, do not fall back.
- TTS timing (2.19.0+): realtime speech carries no timing, so `speak` with `withTimestamps` force-aligns the text to the generated PCM in process (`utils/speech-aligner.ts`; 2.17.x transcribed the audio with Grok STT instead, removed by user decision 2026-11-09). The model is MMS-FA (Meta's CTC forced aligner, 1,130 languages, CC BY-NC 4.0, adopted with that license risk accepted) converted to int8 ONNX by us (355 MB, about 640 MB resident, about 0.17 s per 6 s clip on Apple Silicon). It scores 20 ms frames of 16 kHz audio against 28 letters; a Viterbi pass walks the script's letters in order. The script is romanized (Hangul per syllable, Latin accents stripped); digits, symbols, and other scripts become a star token (log-probability 0, matches any sound), and a star also wraps the script so a spoken preamble is absorbed. Audio over 30 s is scored in 30 s windows with 2 s context. The session loads on first use and unloads after 10 idle minutes. Output keeps `timestampsSource: "aligned"`; the step log records `alignMs`. The model path is `QGRID_ALIGNER_MODEL`, else `~/.cache/qgrid/models/mms-300m-fa-int8.onnx` (where `qgrid --install-aligner` downloads it), and `onnxruntime-node` is an api devDependency kept external in the build (`tsdown.config.ts` `neverBundle`; a bundled import resolves to a missing pnpm path): the Docker image installs both in layers before Claude Code and qgrid (model from the `aligner-model-v1` GitHub release, pinned by checksum, attribution in `/opt/qgrid/models/NOTICE.md`), and the image smoke test runs one alignment. An npm or pnpm install lacks both until `qgrid --install-aligner`, which fetches the model and the pinned `onnxruntime-node`/`onnxruntime-common` tarballs straight from their URLs (SRI hashes checked), unpacks the runtime with `tar` into `~/.cache/qgrid/runtime/node_modules` keeping only this platform's binary, and never calls npm or pnpm: a pnpm v11 global install isolates each global package, so a globally installed `onnxruntime-node` was invisible to qgrid (verified 2026-11-09). The server imports `onnxruntime-node` normally and falls back to that folder through `createRequire`. The Viterbi back-pointer table is frames x (2 x tokens + 1) bytes, capped at 100 MB: both grow with the audio, so about 4 minutes of dense English (251 s at 16.7 chars/s) is the most it can time; `alignSpeech` rejects longer input before running the model. Bench (SON-589): against Grok TTS character timing, word-boundary error median 4 ms / p90 20 ms / p99 25 ms on 523 words (the STT pass: 5 / 24 / 165 ms, failing on dropped fillers like "Hmm" and code-switched lines), digit words median 9 ms / p90 63 ms; on 126 OpenAI clips it agreed with the STT pass within one frame for 96% of words.
- STT words (2.19.0+): `transcribe` aligns the OpenAI transcript to the input audio with the same aligner (`prepareRealtimeInput` PCM at 24 kHz) and returns `TranscribeOutput.words`, the shape Grok STT returns; the step log records `alignMs`, or `wordsError` when alignment fails and the transcript returns without words. Measured 2026-11-09 on Apple Silicon: 2.9 s for a 54 s clip (cold load included), 9.9 s for 3.6 min; a 4.9 min clip exceeded the table cap.
- Dispatcher: `OpenAITokenPool.runWithToken` (`OpenAIDispatcher.runVoice` before 2.22.0; Decisions shares it) selects a token with the same quota gate as Responses, refreshes once on a 401 and retries once, and invalidates the rate-limit cache afterwards. `OpenAIVoiceInputError` (unsupported audio, bad voice, empty text) becomes HTTP 400 `qgrid.openaiVoiceInvalidRequest`; everything else propagates as an upstream failure.
- Recommended OpenAI STT (2.20.0+, SON-593): `gpt-transcribe`. OpenAI shuts down `gpt-4o-mini-transcribe`, `gpt-4o-transcribe` and `whisper-1` on 2027-02-26. A transcribe request without `model` goes to Grok (`voiceProvider`), so `OPENAI_REALTIME_DEFAULT_TRANSCRIPTION_MODEL` (now `gpt-transcribe`, was Codex's `gpt-4o-mini-transcribe`) is only the OpenAI client's fallback id and the speech session's input transcription model (TTS accepted `gpt-transcribe` there, or no transcription field, on 2026-11-10). Bench 2026-11-10 through the local server (synthetic speech): `gpt-transcribe` WER 2.3% on 108 English clips and CER 4.4% on 18 Korean/English clips, full transcripts of 60 s and 229 s podcast cuts, empty text for 5 s of silence and of noise, median 4.4 s per clip; `gpt-live-transcribe` 2.8% / 5.9%, stopped at 51 of 126 words (60 s) and 73 of 491 (229 s), median 5.8 s; `gpt-4o-transcribe` 1.4% / 14.5%, failed the 229 s clip, and returned Vietnamese/Japanese phrases for silence/noise. Both successors sometimes corrected learner grammar ("we eat" → "we ate"; run to run it varies). `buildTranscriptionSession` sends qgrid's `language` to `gpt-transcribe` as `languages: [language]` (sending both is an upstream `invalid_value`; the gpt-4o family rejects `languages`; singular `language` was still honored by `gpt-transcribe` on 2026-11-10). `gpt-transcribe` also accepts `keywords`, which qgrid does not expose. The English WER gap to `gpt-4o-transcribe` is number formatting (12 of its 46 edits were "21st" → "twenty-first"). `gpt-live-transcribe` is left as is (user decision 2026-11-10: out of scope); it transcribes only about the first 30 s of one committed buffer (60 s clip: 57 words on one commit, all 129 with a commit every 10 s) and rejects server VAD ("Turn detection is not supported for this transcription model").
- Exposed ids (user decision 2026-10-17: keep every reachable id, document limits): STT `gpt-4o-mini-transcribe`, `gpt-4o-transcribe`, `gpt-transcribe` (4/4 on the matrix), `gpt-live-transcribe` and `gpt-realtime-whisper` (return about half of a 60 s clip; whisper also mangles Korean), `whisper-1` (ignores `prompt`). `gpt-realtime-whisper` rejects `prompt` upstream, so `OPENAI_TRANSCRIPTION_MODELS_WITHOUT_PROMPT` makes the client fail with a 400 before the realtime call. TTS `gpt-realtime-2.1-mini` (13/13 verbatim, default), `gpt-realtime-2.1` (12/13) on the 2026-10-17 statement texts; `gpt-realtime-1.5` (6/13, often answers instead of repeating) was removed from the server list, SDK union and READMEs on 2026-11-09 (user decision, 2.18.0). Realtime models are conversational and answer text addressed to the listener: on question-form character lines the original one-sentence prompt let `gpt-realtime-2.1` answer 7 of 12, while the current sectioned prompt with `<script>` delimiters read 12/12 on both 2.1 and 2.1-mini (`docs/diagnosis/2026-11-06-openai-realtime-tts-prompt.md`). That 12/12 was judged by the model's own transcript, which can omit a spoken preamble; on 2026-11-09 two independent STT models (gpt-4o-transcribe, Grok) judged 108 English clips (6 lines x `marin` `cedar` `ballad` x 3): 2.1 54/54, 2.1-mini 53/54 (one take opened with "Sure, let me read that out loud for you exactly as written."), and both read all 9 Korean/English mixed takes in full. gpt-4o-transcribe itself dropped the English part of 3 of 18 mixed clips that Grok STT heard in full. Keep every instruction in the system prompt: an instruction placed in the user item was read aloud. Model behavior is tracked by the live matrix (`OPENAI_LIVE=1 pnpm tsx scripts/live-openai-voice-matrix.ts`, results in `docs/diagnosis/2026-10-17-openai-realtime-audio-probe.md`). Remove an id from `OPENAI_TRANSCRIPTION_MODELS`/`OPENAI_SPEECH_MODELS`, the SDK unions, and the READMEs together when it stops passing. Unavailable on subscription (verified 2026-10-17): `/backend-api/codex/audio/transcriptions`, `/audio/speech`, `gpt-4o-mini-tts`, `tts-1*`, `gpt-transcribe` via `/codex/responses`, Responses `input_audio`. The ChatGPT-web `POST /backend-api/transcribe` works but is not used (removed from Codex in PR #16114, ignores model/language, retains uploads 30 days).

## Native Decisions (2.22.0+)

Sources: `openai-decisions.ts`, `OpenAIDispatcher.decide`, `qgrid.frame.ts` `decide`. `POST https://api.openai.com/v1/decisions` (the public API, not the Codex backend) accepts the ChatGPT OAuth access token as a plain `Authorization: Bearer`, with no `ChatGPT-Account-ID` needed (live probe 2026-11-13, Pro plan); `chatgpt.com/backend-api/codex/decisions` is 404. The only model is `gpt-6-luna`. `createOpenAIDecision` validates the wire request against OpenAI's limits (1-400 uniquely named questions, 2-255 choices, 2-10 levels, instructions required), posts with a 60 s timeout, maps HTTP errors to `OpenAIProtocolError` with `status` so `runWithToken` refreshes once on 401, and checks one answer per question. A refused question is a 200 with `{ type: "refusal", name }` (qgrid names every question, so a refusal without a name is treated as an invalid response). A timeout or cancel while reading the body surfaces as that abort, not as a malformed response. `runWithToken` runs Decisions with `refreshQuota: false`: voice re-reads quota after every call, but Decisions is high-frequency and keeps the 60 s cached lookup like Responses. At the `/decide` boundary (`decisionCallerError` in `qgrid.frame.ts`), upstream 400/413/415/422 become HTTP 400 with OpenAI's message, and 429 becomes HTTP 429 with the upstream `Retry-After` through the mapping shared by every OpenAI route; 401/403 and 5xx stay upstream failures (500). Images are validated before any call (`DecisionImageRef`): http(s) URL, or strict base64 PNG/JPEG/WebP/GIF within 19 MiB each and in total. Usage reports `cached_tokens` and `cache_write_tokens` inside `input_tokens` and `output_tokens: 0`; output is not charged. Whether calls count against the subscription quota is not measured. Not used: conversation-history items, per-question images, boolean choice values, explicit cache breakpoints, `prompt_cache_options`; the AI SDK decision call cannot express them.

## GPT-Live conversation (SON-592, 2.19.2+)

Sources: `openai-realtime-protocol.ts` (GPT-Live section), `OpenAIVoiceClient.createLiveCall`/`watchLiveSession`, `OpenAIDispatcher.startLive`, `qgrid.frame.ts` `liveCall`/`finishLiveRun`, dashboard `VoicePlayground.tsx` `LivePanel`. Probes: SON-591 (access) and SON-592 (spike), 2026-11-10, against `openai/codex` main e0370f0b06.

- Shape: the caller's own WebRTC peer (browser `RTCPeerConnection` with an `oai-events` data channel) makes the SDP offer; `POST /api/qgrid/liveCall` exchanges it and returns the answer; audio and events then flow between the caller and OpenAI. qgrid holds no media and adds no WebRTC dependency.
- Exchange: `POST https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas` with `{sdp, session: {model, instructions, audio: {output: {voice}}, delegation: {type: "client"}}}` and the Codex realtime headers plus `OpenAI-Alpha: quicksilver=v2` (Codex `realtime_request_headers`; without it the POST is 400 `invalid_quicksilver_alpha_header`). `201`, `Location: /v1/realtime/calls/rtc_…`, body = the SDP answer as `text/plain`.
- Refused on subscription: the direct sockets `wss://api.openai.com/v1/live?model=…` and the public `/v1/live/sessions` (`session.start`) answer `forbidden: Voice session access denied.` with or without the alpha header (Codex `realtime_api_key`: realtime websockets still want an API key for ChatGPT sessions). The `/calls` sideband accepts no audio-append command, so the STT trick (synthetic SDP plus sideband audio) does not carry over: a session without a media peer never advances (`audio_duration_ms` stays 0).
- Model and voices: the backend ignores `session.model` (made-up names, `gpt-realtime-2.1`, and an empty string opened sessions that held the same audio conversation; `backend_model_usage` stays empty, rechecked 2026-11-23), so qgrid sends Codex's current default `gpt-live-1.1-codex` (openai/codex b05266d6, 2026-11-13) and exposes only `openai/gpt-live-1`. The served model is presumably Codex's default but cannot be confirmed; do not add `openai/gpt-live-1.1` as a separate ID while the field is ignored. `session.context.append` is acknowledged with `session.context.appended`; `LiveCallInput.model` is a literal. Voices are Codex's v3 list (25, default `cove`; Codex added `marin` to v3 on 2026-11-13, but on 2026-11-23 a subscription session with `marin` got the `201` and never started, so qgrid leaves it out). The dashboard Live panel previews a voice with a short unlogged session whose instructions ask for one greeting; GPT-Live speaks first when told to, but only while the peer sends audio frames (a receive-only peer or an unconnected `MediaStreamDestination` got no reply), so the preview sends a zero-gain oscillator track and closes after the first assistant `turn.done`; any other voice still gets a `201` but the session never starts (sideband 404), so the client rejects it with `OpenAIVoiceInputError` (400).
- Sideband watcher: after the `201`, the client joins `wss://api.openai.com/v1/live/<rtc_id>` with the same headers and alpha, sends nothing, and keeps `turn.done` (`role`, `transcript`, `start_ms`, `end_ms`), `session.usage.updated` and `session.closed` (`reason`, `usage.audio_duration_ms`). It skips the two audio mirrors (`session.input_audio.append`, `session.output_audio.delta`, about 10 events/s). Each `turn.done` also calls the request's `onTurn` with the turns so far. The `ended` promise never rejects; it is bounded by a 2 h 5 min watch limit (`session.started` `expires_at` is two hours after creation, observed 2026-11-10; an early build assumed 20 minutes and cut longer sessions) and `OpenAIDispatcher.stop()` terminates open watchers. The caller's HTTP signal bounds only the exchange (15 s), never the session.
- Ending: the caller sends `{"type":"session.close"}` on the data channel; `session.closed` reaches both the data channel and the sideband within about 0.7 s. Closing only the peer keeps the session and its usage running about 34 s, then the sideband closes (1006) without `session.closed`; the watcher then uses the last usage update. No close endpoint exists because the data channel covers it.
- Request log: `media_kind: "live"`, created at the exchange with an empty `user_prompt` and the instructions as `system_prompt`, plus a `live_session:<callId>` tool step whose result is `{"status":"live",callId}`, not a pending step (a pending one would fall to the 30-minute tool-wait cleanup mid-conversation). After every finished turn `recordRunProgress` rewrites `response` with the conversation so far as `**role** m:ss` lines, in order, so the log reads live and a server restart keeps everything up to the last turn; a live run still running 2 h 15 min after creation lost its server and is closed by `expireStaleLiveRuns` in the stale cleanup. At the end the step result is replaced with the whole summary (turns with times), `response` holds the full conversation, `cost_usd` $0.05 per minute of `audio_duration_ms` (`liveCost`), and a sideband that failed before any turn finishes the run as `error`. No audio is stored (user decision, SON-590 DB size).
- Delegation: the session asks for `delegation: {type: "client"}` (as Codex does), so the voice model sends `delegation.created` (`item: {id, type: "delegation", target: "client", content: [input_text], handoff_id}`) for lookups or reasoning and talks filler until an answer arrives. Unanswered, it stalled for ten minutes in a debate (request log 900915). `responses` delegation, where OpenAI runs the backend, fails on subscription (`Cannot connect to host responsesapi.openai.svc.cluster.local`), and omitting `delegation` behaves as `client`. Codex answers by routing the text into its own agent thread (`route_realtime_text_input`); qgrid answers through `OpenAILiveCallRequest.onDelegation`: the frame runs `QgridDispatcher.query` on the session's `delegation.model` (default `openai/gpt-6-luna`, effort `low`; validated against `QGRID_MODELS`, the served list in `qgrid.types.ts` that the dashboard chat also offers) with `LIVE_DELEGATION_SYSTEM`, the live instructions and the conversation so far, 90 s timeout, and the watcher sends the reply as `delegation.context.append` (no channel = speakable) on the sideband. A failure is answered with a short failure note so the voice can say so. `delegation.webSearch` sets the internal `InternalQueryInput.webSearch`, which adds `{type: "web_search"}` to the direct provider request: OpenAI sends Codex's hosted `{type: "web_search", external_web_access: true}` (answered on subscription 2026-11-10: gpt-6-luna low 5.4-6.5 s with live results; gpt-5.5 is refused for ChatGPT accounts), Grok forwards its builtin; Claude Code has no such tool, so the frame rejects it with 400 and the dispatcher throws.
- Events: the summary keeps every sideband event except the audio copies and word-level text (`session.input_audio.append`, `session.output_audio.delta`, `input/output_transcript.added`, `turn.delta`), each with `atMs` since qgrid joined, plus qgrid's own `delegation.context.append` (with `ms` and the reply) or `qgrid.delegation_failed`.
- History: `LiveCallInput.history` (`{role: user|assistant|developer, text}[]`) becomes Codex's `initial_items` (`{type: "message", role, content: [{type: input_text | output_text (assistant), text}]}`). Measured on subscription 2026-11-10: up to 128 items opens a session and 129 does not (call 201, sideband 404, as for an unknown voice); a `system` role also never starts; 1,000,000 characters (100 x 10,000 or 20 x 50,000) still opened, recall at that size unmeasured. The schema caps 128 items and 1,000,000 characters; with `instructions` the frame allows 127, because the instructions take the first initial item (below). A seeded text-chat history was recalled by voice (name and dog from two text turns). The request log stores the history in `request_logs.history`, the delegation prompt puts it before the session's turns, and the session step args record `historyItems`.
- Instructions (2026-11-23): the backend does not apply `session.instructions` to GPT-Live. A deti session with only instructions (persona, English only) answered in Korean as the default assistant ("I help with ideas, writing, code") and said the setting had not reached it (request log 2182015); the same text as a `developer` initial item was followed: English replies to Korean speech, the persona's name (request log 2182016). Codex sends instructions the same way (`methods_frameless_bidi.rs` `session_json`), so `buildLiveSession` keeps the field and also seeds the text as the first initial item.
- Not exposed: caller-defined tools during a session (the caller holds only its peer to OpenAI, so qgrid has no channel to ask it to run one), commentary-channel progress.
