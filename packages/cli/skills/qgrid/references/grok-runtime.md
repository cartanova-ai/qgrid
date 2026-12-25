# Grok Direct Runtime

Use this reference before changing Grok chat transport, fingerprinting, OAuth, quota routing, media, voice, cost accounting, or retry behavior.

## Source files

- Fingerprint constants and headers: `packages/api/src/utils/providers/grok/grok-constants.ts`, `grok-headers.ts`.
- Chat protocol, transport, models, and dispatch: `grok-backend-protocol.ts`, `grok-direct-client.ts`, `grok-models.ts`, `grok-dispatcher.ts`.
- OAuth, refresh, billing, and settings: `grok-oauth.ts`, `grok-refresh.ts`, `grok-quota.ts`.
- Image/video and voice clients: `grok-media-client.ts`, `grok-voice-client.ts`.
- API limits and endpoints: `packages/api/src/application/qgrid/qgrid.types.ts`, `qgrid.frame.ts`.
- Probe evidence and design decisions: `docs/diagnosis/2026-10-16-grok-live-probe.md`, `docs/plans/2026-10-16-grok-provider-integration-plan.md`.

## Hosts and fingerprint

Grok uses the same xAI subscription OAuth bearer on two hosts, but the header families are not interchangeable (`grok-constants.ts`, `grok-headers.ts`):

| Host | Operations | Identity headers |
| --- | --- | --- |
| `https://cli-chat-proxy.grok.com/v1` | `/responses`, `/settings`, `/models`, `/billing`, `/user` | `grok-shell/1.0.60 (<os>; <arch>)`, client version and identifier, client mode, and the proxy auth headers. `/responses` also sends the captured `x-grok-*` conversation headers, trace context, loop guards, and zstd encoding. |
| `https://api.x.ai/v1` | image generation/editing, video start/status, STT, TTS | Media uses `xai-grok-build/1.0.60`; voice uses the shell user agent. Both send the client version and identifier, but never the proxy auth trio. |

D2 requires the installed grok-build fingerprint. `GROK_BUILD_VERSION` is pinned to `1.0.60` and `GROK_BUILD_COMMIT` to build `01a8e1c591c0`; the golden request came from the installed binary, not the older public source (`grok-constants.ts`, `grok-headers.test.ts`, `docs/diagnosis/2026-10-16-grok-live-probe.md`).

Handle the pin like OpenAI's `CODEX_CLI_VERSION`: keep it as a source constant with no runtime override. To bump it:

1. Edit `GROK_BUILD_VERSION` in `grok-constants.ts`.
2. Run the newly installed grok-build binary through an intercepting proxy and re-capture the redacted golden request fixture.
3. Update `GROK_BUILD_COMMIT` with that binary's build id.
4. Run `grok-headers.test.ts` and the golden fingerprint test before release.

The proxy treats the client version as a floor. The 2026-10-16 probe saw `/settings.min_client_version = 1.0.13`; a lower client received HTTP 426. The dispatcher trips a chat-only fast gate for 10 minutes and reports the bump routine (`docs/diagnosis/2026-10-16-grok-live-probe.md`, `grok-dispatcher.ts`).

## OAuth, credentials, and refresh

Grok login uses OIDC discovery under `https://auth.x.ai`, public client id `b1a00492-073a-47ea-816f-4c329264a828`, S256 PKCE, `referrer=grok-build`, and these frozen scopes: `openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write` (`grok-constants.ts`, `grok-oauth.ts`).

Browser login uses a random `127.0.0.1` callback and accepts either the full callback URL or a pasted bare code. Qgrid exposes this as code-paste completion because it does not serve the random callback. Device login uses `/oauth2/device/code`, polls `/oauth2/token` at the returned interval, and adds five seconds after `slow_down` (`grok-oauth.ts`, `packages/api/src/application/qgrid/qgrid.frame.ts`).

Stored credentials contain OAuth access/refresh tokens, RFC 3339 expiry, issuer, client id, scopes, `userId`, stable session/agent ids, and an optional tier. Registration accepts only an `at+jwt` issued by `auth.x.ai`; the post-login `/user` lookup resolves the account (`grok-types.ts`, `grok-oauth.ts`). `userId` is the token identity key, so signing in again replaces the prior row for the same account while preserving token settings (`packages/api/src/application/token/token.model.ts`).

Refresh starts 300 seconds plus stable 0–60 second per-account jitter before expiry, coalesces concurrent refreshes, persists before publishing credentials, and retains the old refresh token when xAI does not rotate it. Only `invalid_grant` and `invalid_client` require a new login; network errors, 429, 5xx, and unknown OAuth errors remain transient. An upstream 401 permits one forced refresh and one same-token retry (`grok-refresh.ts`, `grok-dispatcher.ts`).

## Quota, billing, and token selection

`/billing?format=credits` is camelCase: qgrid reads `config.creditUsagePercent`, `config.currentPeriod`, and `config.prepaidBalance.val`. The observed period was seven days anchored at subscription start. Results are cached for 60 seconds; lookup failure fails open (`grok-quota.ts`, `grok-dispatcher.ts`, `docs/diagnosis/2026-10-16-grok-live-probe.md`).

The response is protobuf JSON, which omits zero-valued scalars: a period without measurable usage arrives without `creditUsagePercent`, so qgrid reads the missing field as 0%. Observed on a Free account on 2026-10-21, where the field stayed absent even after a small request. The period is fixed (it existed before the token's first request and did not move after one), so token-window keepalive does not apply to Grok; xAI documents one weekly pool and no short rolling window.

Every routing prefetch reads billing, even without a configured threshold. Grok exposes only weekly
usage: accounts are excluded at 100%, and the stored configurable threshold is not applied.
Dashboard usage (`QgridFrame.usage`) calls the same prefetch through `refreshUsage` and waits up to
3 seconds. The 60-second lookup cache bounds the xAI calls.

D6 excludes accounts when `/settings.on_demand_enabled` is `true`; `null`, `false`, or absence allows routing. Billing does not carry this field. D7 selects eligible accounts through the shared `SmoothWeightedRoundRobin`, using `tokens.weight`; a valid cache-affinity token remains preferred. `QGRID_GROK_MAX_INFLIGHT_PER_TOKEN` optionally excludes accounts at the cap, while omission leaves Grok uncapped (`grok-quota.ts`, `grok-dispatcher.ts`, `packages/api/src/utils/providers/common/smooth-weighted-round-robin.ts`).

## Failure and failover rules

The dispatcher implements the plan §5.4 state machine (`grok-backend-protocol.ts`, `grok-direct-client.ts`, `grok-dispatcher.ts`, `grok-media-client.ts`):

| Condition | State and retry behavior |
| --- | --- |
| 429 with `Retry-After` | Set a request-class cooldown, capped at 120 seconds; fail over within the hop budget. If every candidate is cooling down, wait once for at most 30 seconds, then return a rate-limit error. |
| 429 exhaustion | Block the request class until the billing period ends, or one hour when the end is unavailable; invalidate billing and fail over. |
| 403 content refusal (`content_policy`) | The caller gets HTTP 400 (`qgrid.grokContentPolicy`), as for a media moderation block; `queryStream` sends its usual SSE `error` event. No refresh, failover, or token block for any request class. Recognized by message text only: `Content violates usage guidelines`, `SAFETY_CHECK_TYPE_*` (both from grok-build's source), or a message opening with a canned refusal such as `I'm sorry, I can't help with that request` (live probe 2026-12-25, `grok-4.7`). |
| Any other 403 (`entitlement`) | Chat fails permanently without refresh or failover (HTTP 500). Public API sets a one-hour entitlement block for that request class and may fail over once. An unrecognized refusal wording also lands here. |
| HTTP 426 | Trip the chat-only version gate. Media and voice remain available. |
| 401 | Refresh once and retry the same account; a second 401 marks it for re-authentication and may fail over. |
| `x-should-retry: false` | Return the error without retry or failover. |
| Chat 5xx/connect/idle failure | Fail over only before any event was forwarded and before upstream execution was observed. |
| Media/voice transport failure | Fail over only for a classified pre-send connection failure. Never replay a sent POST or a timeout that may have executed upstream. |

## Chat, tools, usage, and cost

Chat sends complete Responses-format history over HTTPS/SSE. It preserves image data/HTTPS inputs, strict structured output, prompt-cache affinity, reasoning effort, and the fixed include/store fields captured from grok-build. A stream succeeds only after `response.completed` (`grok-backend-protocol.ts`, `grok-direct-client.ts`, `grok-dispatcher.ts`, `docs/diagnosis/2026-10-16-grok-live-probe.md`).

D8 keeps qgrid's shared structured-output tool emulation: caller tools become the strict action envelope, the AI SDK executes returned tool calls, and a follow-up turn replays results. Do not replace this with Grok-native function execution without reopening the cross-provider contract (`packages/api/src/application/qgrid/qgrid.dispatcher.ts`, `tool-emulation.ts`, `tool-emulation-schema.ts`).

Provider `cost_in_usd_ticks` is authoritative, including zero; one tick is `1e-10` USD. If ticks are absent, qgrid uses catalog-seeded language/image prices and marks `costSource: "pricing_table"`; reported ticks use `costSource: "provider"` (`grok-dispatcher.ts`, `packages/api/src/utils/providers/common/model-cost.ts`, `docs/diagnosis/2026-10-16-grok-live-probe.md`).

## Media and voice

Qgrid exposes image generation/editing, asynchronous video start/status, transcription, and speech through `api.x.ai`. Reference images select `/images/edits`; video uses `/videos/generations` and `/videos/{request_id}`; voice uses multipart `/stt` and JSON `/tts` (`grok-media-client.ts`, `grok-voice-client.ts`, `packages/api/src/application/qgrid/qgrid.frame.ts`).

TTS timestamps (2.16.0+): `withTimestamps: true` on `speak` sends `with_timestamps: true`, and `/tts` then answers with a JSON envelope (`audio` base64, `content_type`, `duration`, `audio_timestamps.graph_chars` / `graph_times`) instead of raw bytes; the client decodes it and `speak` returns `audioTimestamps` (`graphChars`, `graphTimes`, character-level `[start, end]` seconds), `durationSec`, and `timestampsSource: "provider"`. Verified with the subscription token on 2026-11-09 (42 characters for a 42-character line, 0.87 s to the response).

TTS voices and delivery: the subscription token lists 28 `/tts` voices (9 female, 19 male), and all 28 generated English mp3 on 2026-11-09 (the dashboard samples); other languages and codecs are unverified. The body's `voice` is accepted as an alias of xAI's documented `voice_id`. Tags from xAI's speech-tag list (`[pause]`, `[long-pause]`, `[laugh]`, `<whisper>`, `<slow>`, `<soft>`) are performed, not read aloud; ElevenLabs-style emotion tags such as `[deadpan]` are not in the list. `speed` (2.18.0+, xAI's documented 0.7-1.5, enforced by `SpeakInput`) passes through to `/tts`: one line ran 6.91 / 4.79 / 3.23 s at 0.7 / 1.0 / 1.5 on 2026-11-09. OpenAI realtime speech rejects `speed` with HTTP 400, and the SDK still warns `unsupported` for it there.

STT words (2.17.0+): `/stt` sends word-level `words` (`text`, `start`, `end`; `speaker` with diarize) by default; `transcribe` returns them as `TranscribeOutput.words` (`text`, `start`, `end` only). Against Grok TTS timing of the same clip, 17/17 words matched with a median boundary difference of 46 ms (p90 67 ms, in 0.5 s. The constant ~45 ms offset is not STT lag: the Grok TTS mp3 has no LAME/Xing gapless tag, so a decoder keeps the ~46 ms encoder delay and the audio starts later than `audioTimestamps` say (SON-589 bench, where an independent aligner showed the same offset). Since 2.19.0 the Grok client adds that delay (1105 samples at 24 kHz, 46 ms) to every time in mp3 responses (`grok-voice-client.ts`), so timing matches the decoded audio (residual against the aligner: 3 ms); earlier servers returned the raw xAI timing.

OpenAI speech timing no longer touches Grok (2.19.0+; 2.17.x ran a Grok STT pass): see `openai-codex-runtime.md`, Realtime voice.

Language-model fallback prices (`GROK_COSTS` in `model-cost.ts`, used only when a response omits
ticks) follow the public list re-read on 2026-11-13 (https://docs.x.ai/developers/pricing):
`grok-4.7` and `grok-4.6` $2 / $0.50 cached / $6 per 1M tokens, `grok-4.5` $2 / $0.30 / $6, and a
prompt of 200k tokens or more bills the whole request at 2x. `grok-4.7-build-fast` uses the page's
"Grok 4.7 Fast pricing (Grok Build only)" rates, $4 / $1 / $12 and 1.5x of that from 200k (re-read
2026-12-12; not offered on the public API); the page names no model id, so that mapping is an inference
from the name.

Image generation and editing default to `grok-imagine-image-2.0`; the public SDK lists it and
`grok-imagine-image` (1.0). Quality omission passes through as upstream `auto`, currently low for
generation and medium for editing. Reported ticks remain authoritative. Without ticks, image cost
uses the active model's output resolution/quality and input-image count at the official API rates
(verified 2026-10-25). Unknown price combinations remain unknown; retired models have no estimate.

Chat turns also accept `imageGeneration` (the dashboard chat sends `"auto"`): the dispatcher adds the proxy's server-side `{ "type": "image_generation" }` tool, and completed `image_generation_call` items (base64 JPEG, Grok Imagine) become `GenerateResult.images`, so generation and edits of earlier images work inside a conversation. `imageGenerationOptions` (OpenAI quality/size/background) is rejected. The turn's provider-reported cost already includes the image, so the request log stores `image_cost_usd = 0` with `image_cost_method = "included:grok-provider-cost"`. Verified 2026-10-21 through the subscription proxy; the model occasionally answers "I'll do it" without calling the tool (1 of 5 edit attempts).

Inline audio, each inline image, and the aggregate inline images in one request are capped at 19 MiB decoded, inside a 26 MiB JSON body limit (2.19.0+). The server maps Fastify's oversized-body error to HTTP 413 (`packages/api/src/application/qgrid/qgrid.types.ts`, `qgrid.frame.ts`).

Video starts return a random 128-bit in-memory job handle. Handles expire after 24 hours, polling stays pinned to the starting token, and `projectName` must match the owner supplied at start. A started job is already admitted and billed, so `getVideo` polls with `ungated: true`: it checks only credential state (inactive, reauth, refresh failure) and skips the quota-threshold, cooldown, in-flight, on-demand, and ZDR gates that admit new requests. After the upstream poll returns, `videoStatus` re-checks `job.final`, so overlapping polls of a finished job write the request log once and return the same result. D4 returns the upstream `api.x.ai` video URL unchanged; qgrid does not fetch, proxy, or store the bytes (`qgrid.frame.ts`, `grok-media-client.ts`, `packages/ai-sdk/README.md`).

**ZDR and video.** xAI refuses `POST /v1/videos/generations` for Zero Data Retention accounts with HTTP 400 `invalid_request`: "Zero Data Retention teams must provide output.upload_url for video generation." The dispatcher therefore keeps a per-token `zdr` state and excludes `zdr === true` tokens from video only; chat, image, STT, and TTS still route. The primary signal is `codingDataRetentionOptOut` on `GET /user?include=subscription`, re-read on the 60 s prefetch with settings; `x-zero-data-retention: true` on a chat-proxy response confirms it, but its absence never clears it. Unknown state, or a failed `/user` read with no prior value, routes (fail open). If a video start still gets the ZDR 400, the token is marked ZDR, video is entitlement-blocked for an hour, and the start fails over under the media rules. With no eligible video token the caller gets `GrokZdrVideoUnavailableError` (HTTP 503) naming the tokens; usage exposes `zdrVideoExcluded`. Both signals were inferred from one account (plan §11). grok-build's remedy, a user-owned S3 presigned `output.upload_url`, is not implemented (`grok-dispatcher.ts`, `grok-quota.ts`).

## Known gaps and residual risks

- **Verified 2026-10-16:** video generation succeeded through the SDK once the account's data-retention opt-out was off (8 s H.264 mp4 on vidgen.x.ai, $0.64; plan section 11). ZDR accounts are refused upstream and are excluded from the video class (see ZDR and video).
- Node/undici adds headers such as `accept-language` and `sec-fetch-mode` that the captured reqwest client did not send. Transport fingerprinting remains residual risk 10; D1/D2 do not authorize anti-detection work (`docs/plans/2026-10-16-grok-provider-integration-plan.md`, risk 10).
- **Unverified:** The capture pins chat header order. Media header order has not been verified through an installed-binary capture (`grok-headers.ts`, `docs/diagnosis/2026-10-16-grok-live-probe.md`).
- **Observed 2026-10-16, not represented in the catalog fixture:** `grok-composer` ids silently remapped to `grok-4.5-build`. Treat the returned serving model as authoritative; the captured catalog itself lists only the four documented model ids (`docs/diagnosis/2026-10-16-grok-live-probe.md`, `grok-models.ts`).
- `QGRID_GROK_LIVE_TOKEN_ID` is reserved by the plan for opt-in live tests and must stay unset in ordinary/CI runs; no current server runtime behavior depends on it (`docs/plans/2026-10-16-grok-provider-integration-plan.md`, §7).
