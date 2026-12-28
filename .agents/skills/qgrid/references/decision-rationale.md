# Decision Rationale

Use this reference when the question is "why is qgrid designed this way?" or before changing an established runtime contract. Current code is the source of truth for behavior; repo docs are the source of truth for the decision trail.

Do not copy these notes blindly into implementation. Use them to find the relevant docs, then inspect the current code and tests.

## Contents

- AI SDK provider boundary
- Tool calling and request-log lifecycle
- OpenAI/Codex runtime
- Anthropic/Claude Code runtime
- Grok (xAI subscription) runtime
- Antigravity/agy runtime
- Token sync and quota thresholds
- Weighted token routing
- Request logs, metrics, and dashboard
- CLI packaging and server boot
- Image generation

## AI SDK Provider Boundary

Sources:

- `docs/plans/2026-05-07-feat-qgrid-ai-sdk-provider-plan.md`
- `docs/solutions/conventions/qgrid-provider-options-boundary.md`
- `docs/plans/2026-05-26-refactor-ai-sdk-wrapper-correlation-boundary-plan.md`

Key decisions:

- `packages/ai-sdk` is the active public SDK. The v1 SDK (`packages/sdk`) was deprecated in 2026-05 and removed from the repository in 2026-07; it remains only as a deprecated npm artifact.
- qgrid's AI SDK provider follows the AI SDK `LanguageModelV3` contract. Generic usage belongs to AI SDK docs; qgrid-specific docs should focus on qgrid routing, logging, cache/session behavior, and `providerOptions.qgrid`.
- qgrid-specific options live under `providerOptions.qgrid`, not under provider-specific namespaces such as `providerOptions.openai`. Consumers should not need to branch on Codex versus Claude internals.
- AI SDK exposes the outer `providerOptions` as a generic JSON record. `QgridProviderOptions` intentionally types the nested `providerOptions.qgrid` value, and examples should apply `satisfies` there to restore qgrid-specific inference without replacing AI SDK's outer contract.
- AI SDK's standard `timeout` owns the client-side total budget and reaches custom providers only as an `AbortSignal`. `providerOptions.qgrid.timeoutMs` separately owns the Anthropic server-side Claude process timer. For non-stream calls, the qgrid SDK may derive its own request-scoped Undici header/body budget from that explicit qgrid value (`timeoutMs + 60s`), but must not mutate the global dispatcher or pretend the original AI SDK timeout number is available.
- A request-scoped undici `Agent` is always sent through undici's own `fetch` from the same package, never through the runtime's built-in `fetch`. The built-in `fetch` uses the undici bundled with Node, and dispatchers from another undici major fail its handler check: Node 26 (undici 8) rejected the SDK's undici 6 `Agent` with `UND_ERR_INVALID_ARG` ("invalid onError method"), and undici 8 dispatchers fail the same way on Node 22 and 24 (`docs/plans/2026-10-22-ai-sdk-v7-node26-migration-plan.md`).
- The SDK targets AI SDK 7 but keeps its V3 model implementations, which AI SDK 7 adapts. `createQgridLogger` keys runs by the AI SDK 7 telemetry `callId`, which replaced the v6-era `metadata.qgridRunId` keying and overlap quarantine. Since Sonamu 0.13 the api and cli packages are on AI SDK 7 too.
- `projectName` is provider config/payload camelCase. `project_name` is the Sonamu/database request-log column. Prefer `QGRID_PROJECT_NAME` as the project-wide default so request logs and metrics remain filterable at volume.
- `fallbackModels` may exist as a typed future option, but it is not a server wire contract until the server implements fallback routing. Do not forward it as behavior just because the type exists.
- Fable refusal fallback is an upstream Claude Code safety path to another Opus model (currently Opus 5 or Opus 4.8 by refusal category), not qgrid's reserved `fallbackModels` feature or Claude Code's overload-only `--fallback-model` flag. qgrid observes and reports the actual route and provider cost; it must not retry again or hardcode the target.
- The SDK should stay a thin adapter. Server APIs own request-log lifecycle, provider dispatch, structured-output emulation, and provider runtime details.
- Request logging defaults to enabled. `providerOptions.qgrid.logger: false` is the single per-generation opt-out for both native qgrid logs and `createQgridLogger` telemetry logs; it must not alter generation or tool behavior.

## Thinking Control

Source: `docs/plans/2026-10-10-001-feat-thinking-control-plan.md`.

- Use the independent `providerOptions.qgrid.thinking?: boolean` switch. False makes effort irrelevant; do not reject the combination or expose a cross-provider `effort: "none"` value.
- Preserve omitted-option behavior. Reject unsupported and runtime-unverified off requests before token acquisition/spawn, without fallback. Backend capability and Claude Code delivery are separate evidence.
- Use one Anthropic CLI thinking policy instead of overlapping environment suppressors. Preserve the OAuth env allowlist, token-specific config, empty settings, isolated cwd, memory/CLAUDE.md/skills/workflow disabling, tools, attribution, and 1M policy. These isolation controls prevent previously observed cross-request context injection and account metadata leakage.
- Haiku/Sonnet 5.5 use a narrowly computed native `CLAUDE_CODE_EXTRA_BODY` thinking field, guarded by Claude Code >=2.1.295. Do not inherit that variable, expose arbitrary body overrides, add a transport, or add a relay. Sonnet's `between_tools` exception remains visible: it turns off pre-answer thinking but can retain thinking blocks between tools.

## Tool Calling And Request-Log Lifecycle

Sources:

- `docs/plans/2026-05-07-feat-qgrid-ai-sdk-provider-plan.md`
- `docs/plans/2026-05-20-feat-request-log-run-lifecycle-api-plan.md`
- `docs/plans/2026-05-26-refactor-ai-sdk-wrapper-correlation-boundary-plan.md`
- `docs/solutions/tooling-decisions/anthropic-structured-stream-keep-required-and-fail-honestly.md`

Key decisions:

- Tool calling goes through structured-output emulation on Grok, Anthropic, and Antigravity, and through native `function` tools on OpenAI. In both cases the AI SDK loop executes tools and sends follow-up turns.
- OpenAI moved from emulation to native functions on 2026-12-28. In the envelope, `args` is a JSON string inside JSON, so a model writing code has to escape every backslash and quote twice, and it often failed: 191 of 15,930 logged tool calls held broken JSON. Twelve such turns were sent again on `openai/gpt-6.1-terra`, 54 runs per method: broken arguments in code-carrying tools went from 5 of 40 calls to 0 of 49, and unparseable envelopes from 3 to 0.
  - Two recorded conversations replayed over 9 turns, twice each, used 24% and 29% less input. Uncached input went from 13.6k to 11.9k tokens in one and from 7.7k to 9.9k in the other. Requests sharing instructions and tools but starting a new conversation hit the prompt cache less often (1 of 16 against 11 of 16), yet read no more uncached input on average (2,238 against 2,425 tokens).
  - The model picks different tools: more turns saved directly instead of running code first, and turns held fewer parallel calls. Which is better was not measured, and no other model was.
  - Only the request branches on the provider (`usesNativeTools` in `qgrid.dispatcher.ts`). The OpenAI runtime answers in the envelope (`openai-tool-envelope.ts`), so decoding, streaming, and the SDK stay shared. The alternative, native calls as the common form with emulation inside each other provider, would change the stream format, the SDK, and every provider.
  - Why emulation was chosen for OpenAI at first is not recorded. A guess: qgrid then used the Codex protocol (2026-05), and direct Responses transport came later (2026-08).
- In the envelope, tools and `jsonSchema` share one provider structured-output slot by composing
  an action envelope on every turn. Its final `answer` branch embeds the user's
  schema; its `tool_call` branch carries emulated AI SDK calls. This keeps final
  output constrained even when tools are available but never called.
- Final output is identified by `action: "answer"`, not by tool presence or turn
  count. Tools-only and tools-plus-schema responses use the same strict envelope
  decoder. Tools-only answers return the validated string verbatim; structured
  answers are serialized as JSON text for AI SDK `Output.object` parsing.
  Malformed envelopes fail instead of being rescued as text.
- AI SDK `toolChoice` maps to what qgrid already has: `none` and a named tool
  only change which tools the SDK sends, so the wire carries just
  `toolChoice: "required"`, which becomes `tool_choice` on OpenAI and drops the
  envelope's answer variant elsewhere.
- Tool-call request logs are a multi-step run: create run, append generate/tool steps, then settle the run after every turn. This makes AI SDK multi-step behavior visible in the dashboard instead of logging only one opaque completion.
- Tool results update the existing `tool_call` step by `request_log_id + tool_call_id`. They are not logged as a second unrelated completion row.
- A `tool-calls` turn settles its run as `succeeded` at once, and a follow-up reopens it (user decision 2026-12-25). Before that the run stayed `running` until its follow-up, so runs ending on a terminal tool showed zero usage and turned into `error` after 30 minutes. No new status was added: the server cannot know whether a result will come, and a separate waiting state would leave finished runs open again.
- The server infers single-turn completion versus a continued tool run from context and finish reason. The removed caller-selected `logMode` contract must not be recreated.
- `runContext.requestLogId` is intentionally direct. qgrid SDK and server are in the same product boundary, so an opaque indirection was not worth the complexity.
- Lifecycle endpoints remain public because `createQgridLogger` records non-qgrid AI SDK calls into qgrid logs without forcing those calls through the qgrid provider.
- Structured-output failures should fail honestly. Especially on Claude Code, partial or invalid structured output must not be rescued into a fake success.
- Streaming with tools re-emits `answer` deltas by incrementally parsing the
  envelope client-side (SDK 2.6.10, SON-527). The server forwards emulated
  envelope deltas unchanged and rewrites OpenAI's native deltas into the same
  envelope text, so published SDKs keep working; the SDK parser is preview-only and the strict
  server decoder still owns the final result. Silence-on-anomaly plus the done
  full-text fallback means the worst case degrades to the old hold-everything
  behavior, never to leaked envelope text. See
  `references/tool-calling-and-multiturn.md` (Streaming With Tools).

## OpenAI Direct Codex Runtime

Key decisions:

- OpenAI uses direct HTTPS `POST` to the private ChatGPT Codex Responses backend and decodes SSE. It does not spawn Codex child processes.
- Direct PKCE OAuth, refresh, and `wham/usage` quota lookup replace delegated runtime calls. Generation and quota requests send Codex CLI identity headers.
- Responses requests are capped per token, with spillover and a bounded FIFO queue. The worker-era permit/queue layer was removed on 2026-08-14 because no local resource justified a cap, but production batch traffic then opened hundreds of simultaneous WebSocket upgrades on one token and the backend answered HTTP 403. The default of 20 comes from the 2026-07-15 benchmark (SON-503): 10-15 requests per token was the sweet spot and 20 the ceiling.
- Slot handoff is synchronous. The removed queue awaited inside its drain and raced on the queue head.
- A WebSocket handshake 403 falls back once to HTTPS because the request body has not been sent yet. Failures after `response.create` are still never replayed.
- Every turn sends full Responses-format history. A model-scoped opaque value derived from `sessionKey` is forwarded as `prompt_cache_key`; it is not a provider thread address.
- `AbortSignal` cancellation covers token selection (including the quota lookup), the queue, and the active transport.
- An OpenAI upstream 429 is answered as 429 (2.22.2), like Grok's all-tokens-cooling-down case: the caller should back off, and qgrid does not retry on another token because acceptance is ambiguous. Other upstream statuses stay 500 so an upstream 401 or 400 is not presented as the caller's own fault; Decisions is the exception for 400-class verdicts on the request it could not pre-validate.
- The transport interface is independent of HTTPS; the WebSocket transport (`QGRID_OPENAI_TRANSPORT=websocket`, the current default) uses the same dispatcher behavior.
- The backend is private and unstable. Mocked protocol tests do not establish live provider compatibility.
- OpenAI cached tokens are included in `input_tokens`. Cache-hit denominator is `input_tokens`, not `input + cache_read + cache_creation`.

## Anthropic/Claude Code Runtime

Sources:

- `docs/brainstorms/2026-06-16-anthropic-provider-revival-problem-definition.md`
- `docs/plans/2026-06-24-001-refactor-anthropic-cold-only-routing-plan.md`
- `docs/solutions/integration-issues/claude-cli-drops-assistant-role-in-stream-json.md`
- `docs/solutions/tooling-decisions/anthropic-structured-stream-keep-required-and-fail-honestly.md`
- `docs/plans/2026-06-23-001-feat-anthropic-1m-context-plan.md`
- `docs/solutions/security-issues/claude-cli-anthropic-api-key-leak-audit.md`
- `docs/solutions/security-issues/qgrid-cross-user-context-leak-via-claude-settings-sources.md`
- `docs/solutions/integration-issues/claude-code-oauth-tokens-share-prompt-cache.md`

Key decisions:

- Anthropic is an internal Claude subscription OAuth path. The API-key provider was not pursued because it does not serve qgrid's subscription-pooling value.
- Anthropic is cold-only. It does not use OpenAI `sessionKey` affinity because Claude Code prompt cache is prefix-based and AI SDK consumers already send full message history for each step.
- The shared `threadCoord` response shape may still appear for provider symmetry, but AI SDK storage/replay is disabled for `anthropic/*` models.
- Claude Code `stream-json` drops structural assistant role replay in the outbound API payload. qgrid flattens prior history into text because structural role replay through the CLI is not reliable.
- **qgrid does not pass `--json-schema` to Claude Code (SON-532, 2026-08).** CC's mode is not
  constrained decoding — it creates a `StructuredOutput` tool, scores the free-form output with
  AJV afterwards, and retries internally on mismatch with no off switch. The strictified scoring
  schema contradicted consumer intent (nullish frozen into required), so correct-per-instructions
  outputs were rejected and retried invisibly: deti transcripts showed 2–4 round trips, 216–512 s,
  and 4.7–9.1× billed output per call, collapsed into one request-log row. Schemas and the tool
  envelope now travel as text at the end of the system prompt (`schema-prompt.ts`, consumer's
  original schema, no strictify), the server strips fences only (`fence-strip.ts`), and validation
  is consumer zod / `parseEnvelope`. Honest failure on violations is unchanged.
- Historical note (SON-495, superseded by SON-532 and removed from `claude-session.ts`):
  `MAX_STRUCTURED_OUTPUT_RETRIES=1` means one attempt (never set 0), and the retry pin was scoped to
  **streaming** structured calls only — SON-495's latency argument does not hold for non-streaming
  `generate`, where pinning produced a 39.6% failure rate for `deti_production` on Opus 4.8 (dev0,
  2026-07).
- 1M context support is measured per model and is a mitigation, not a guarantee. It reduces compaction/hang frequency for huge prompts, but does not make every structured prompt reliable.
- Spawn env must be whitelisted. Never pass inherited `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `ANTHROPIC_BASE_URL` unless intentionally building an API-key/proxy path.
- `--setting-sources project` is required for shared-service isolation. User/local Claude settings can load hooks or memory and leak context across requests.
- Claude Code OAuth prompt cache sharing across tokens in the same workspace is an observed cost behavior, not a product contract. Monitor it; do not promise it.

## OpenAI Realtime Voice

Sources: `docs/plans/2026-10-17-openai-realtime-audio-plan.md`, `docs/diagnosis/2026-10-17-openai-realtime-audio-probe.md`, `docs/diagnosis/2026-11-06-openai-realtime-tts-prompt.md`, `packages/api/src/utils/providers/openai/openai-realtime-protocol.ts`.

- STT mirrors Codex’s subscription path (`/realtime/calls` + sideband) rather than the simpler ChatGPT-web `/backend-api/transcribe`: the latter was removed from Codex (PR #16114), ignores model/language/prompt, and retains uploads for 30 days.
- TTS uses the direct realtime socket, which Codex treats as API-key-only, because the `/calls` sideband carries no audio and qgrid has no RTP stack. It is the one deliberate non-Codex path; a 401/403 there means the path is gated and must fail, not fall back.
- The TTS prompt is a sectioned system prompt (role, capitalized never-answer rules, sample exchanges) with only the text, inside `<script>` tags, as the user item. The realtime models are conversational: the original one-sentence prompt let `gpt-realtime-2.1` answer 7 of 12 question-form lines, and a read-aloud instruction placed in the user item was spoken by both models. The structure follows the OpenAI Realtime Prompting Guide and the prompt engineering guide's XML delimiters; the wording is qgrid's own.
- No image-model ids were added for GPT-Image-2.5: the subscription Images route ignores the `model` field (a nonsense id returns 200 with identical usage, hosted tools echo `gpt-image-2-codex`). Re-check by sending a nonsense id; a 400 means selection became real. Rechecked 2026-11-09 for GPT-Image-2.6 Flare/Sunburst: still 200 with identical usage, and C2PA metadata names only `ChatGPT / gpt-image` (`docs/diagnosis/2026-11-09-gpt-image-2-6-probe.md`).
- Model ids are candidates pruned by the live matrix, not promises from the catalog: raw probes passed, but only the production client through qgrid decides what ships.
- GPT-Live (SON-592) is a conversation, not TTS, and its subscription route carries audio only over WebRTC media: the direct `/v1/live` sockets refuse the token and the `/calls` sideband accepts no audio. Rather than add a server-side WebRTC stack, qgrid brokers the caller's SDP offer (the shape OpenAI recommends for browsers) and watches the sideband, so the browser's native `RTCPeerConnection` does the media and qgrid holds no audio.
- GPT-Live request logs keep text and time only, no audio (user decision 2026-11-10, after SON-590 traced dev0's 72 GB to logged media). The conversation is rewritten on the running row after every turn, not only at the end (user decision 2026-11-10): conversations run to the two-hour session limit, so an end-only log was invisible for that long and lost entirely on a server restart. One row per session, not one step per turn, so a session reads as one conversation.
- qgrid answers GPT-Live delegations itself (user decision 2026-11-10): unanswered, the voice only stalls, OpenAI-run `responses` delegation fails on subscription, and Codex does the same with its own agent. The model, effort and web search are per-session choices because some conversations need tools and some do not; the default `openai/gpt-6-luna` at low effort (user's pick) keeps the spoken wait short. Any qgrid model works because the request goes through the ordinary query routing. Caller-defined tools were left out: the caller's only live channel is its peer to OpenAI.
- The live session ends from the caller's data channel (`session.close`), not a qgrid close endpoint: it reaches OpenAI in under a second and covers external apps too. A dropped peer is left to OpenAI, which ends the session about 30 s later.

## OpenAI Decisions

- Decisions is OpenAI-only (2026-11-13). Anthropic and xAI document no decision endpoint, and neither exposes token logprobs on current models (xAI ignores them on `grok-4.20`+). AI SDK emulates Anthropic with prompted estimates and no distributions; qgrid does not add that emulation, so a qgrid probability is always a native one.
- The qgrid `/decide` API is provider-neutral (the AI SDK decision call in JSON), and the OpenAI provider layer converts both ways (user decision 2026-11-13). An OpenAI-shaped API was rejected because it would expose one provider's wire format at the API boundary and break deployed SDKs when a second provider (Google, Perplexity) arrives; this matches `transcribe`, which routes `openai/` and `grok/` by model prefix.
- Missing instructions on `choice` and `score` questions are a 400, not a synthesized default sentence: a default would change the judgment silently, and OpenAI itself rejects the omission. A `boolean` question may rely on its criteria, which become the instructions.

## Grok (xAI Subscription) Runtime

Sources:

- `docs/plans/2026-10-16-grok-provider-integration-plan.md`
- `docs/diagnosis/2026-10-16-grok-live-probe.md`
- `packages/api/src/utils/providers/grok/*`
- `packages/api/src/application/qgrid/qgrid.dispatcher.ts`

Key decisions:

- **D1 — accepted terms risk:** The user accepted the risk of using an xAI subscription token from a non-official client and authorized the bounded live probe. This is recorded acceptance, not a claim that xAI permits every deployment.
- **D2 — reproduce grok-build:** Qgrid sends the full installed grok-build fingerprint. `GROK_BUILD_VERSION` is a source pin, not an environment override; changing it requires a new installed-binary capture, golden fixture, build id, and fingerprint test.
- **D3 — subscription OAuth only:** Grok tokens must be `at+jwt` OAuth credentials issued by `auth.x.ai`. Raw xAI API keys are outside qgrid's subscription-pooling purpose.
- **D4 — URL video delivery:** Return the upstream `api.x.ai` video URL in the AI SDK URL result. Qgrid does not download, proxy, or persist video bytes.
- **D5 — no new workspace package:** Grok runtime code lives under `packages/api/src/utils/providers/grok/`; SDK adapters stay in `packages/ai-sdk/src/`.
- **D6 — exclude on-demand billing:** An account with `/settings.on_demand_enabled = true` is ineligible. There is no per-token override because the exclusion closes accidental paid usage.
- **D7 — shared weighted routing:** Grok uses the common `SmoothWeightedRoundRobin` with `tokens.weight`, after quota, on-demand, cooldown, entitlement, and optional in-flight gates.
- **D8 — preserve tool emulation:** Grok remains on qgrid's shared strict action-envelope tool contract. The provider can emit native function calls, but qgrid callers continue to receive the same emulated AI SDK multi-step lifecycle as the other routes. OpenAI left the envelope on 2026-12-28 because of broken arguments; Grok was not measured for that.

Current implementation evidence is in `grok-constants.ts`, `grok-dispatcher.ts`, `grok-oauth.ts`, `grok-media-client.ts`, `packages/api/src/application/qgrid/qgrid.frame.ts`, and `qgrid.dispatcher.ts`. See `references/grok-runtime.md` for operational details and unverified gaps.

## Antigravity/agy Runtime

Sources:

- `packages/api/src/utils/providers/antigravity/__fixtures__/README.md` (2026-09-04 measurements on agy 1.1.23)
- `packages/api/src/utils/providers/antigravity/agy-acp.ts` and `agy-acp.test.ts` (resident ACP runtime, 2026-12-03)
- `references/antigravity-agy-runtime.md`

Key decisions:

- The prefix is `antigravity/*` because it names the runtime (agy), not the model vendor. V1 serves Gemini base slugs only (currently `gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`); Antigravity-hosted Claude/GPT models are out of scope.
- Runtime choice (user decision 2026-12-01): the agy-spawn route was revived on top of 2.23 instead of the Google OAuth direct-HTTP branch (`codex/antigravity-direct-http`). The Antigravity terms page (undated) read on 2026-12-01 differed from the 2026-11-30 read and now explicitly allows headless `agy` and calling it from another harness, but still prohibit using its OAuth credentials outside the official runtime (which the direct-HTTP route does), using the harness as a raw model proxy, and pooling one entitlement across users. Running agy as a shared qgrid backend remains a provider-policy risk the operator accepts; the enforcement stated in the terms is suspension of Antigravity access with an appeal path, not of the whole Google account.
- Accounts are persisted as normal `tokens` rows so active/threshold/weight/reauth/logging attribution reuse existing machinery. The OAuth secret stays in the `agy` login under each account's HOME; qgrid stores only the location and never reads, copies, or forwards the login files, and a shared database cannot make the rows portable across hosts.
- Single registration replaced by an account pool (2026-12-03). Until then qgrid allowed exactly one row, `antigravity/local`, backed by the host's `agy` sign-in, and failed closed on any other active row. In a Linux container `agy` stores its login as a plain file under `$HOME/.gemini`, so giving each account its own HOME (`QGRID_ANTIGRAVITY_HOME_DIR/<slot>`) isolates accounts without touching tokens. This was verified live in a locally built release image: two Google accounts in two slots reported separate quota, alternated under round-robin, a threshold skip routed to the other account, and logins survived container replacement on the same volume. A fresh HOME needed no seeding. macOS keeps the single host login because changing HOME bypasses the Keychain entry. Pooling several subscription accounts behind one shared proxy is entitlement pooling under the terms' sharing/pooling clause, and a suspension would hit Antigravity access for every pooled account; the operator accepts that risk.
- (Superseded 2026-12-03, see the ACP entry below.) The system prompt traveled as a per-request agent file because `--agent` takes only a name and agy has no system-prompt flag. On 1.1.23 only the global `~/.gemini/config/agents/` directory worked in `-p` mode; since 1.2.11 the file lives under the isolated cwd's `.agents/agents/` instead, so the operator's HOME is untouched (re-measured 2026-12-02). Files were removed on every exit path and stale ones swept at boot.
- Built-in tools and default prompt sections are removed with `excludeDefaultComponents: true` (1.2.1+; input fell from 3,676 to 463 tokens on 1.5.22), keeping `tools: [finish]` because a `-p` turn could not end without it (superseded under ACP, see the SON-743 entry below). The tool-step abort remains as a backstop. Until 2026-12-03 every `-p` spawn also forced `toolPermission: request-review` and `useG1Credits: false` through session `--settings` (first in agy 1.5.8, then the minimum version); `agy acp` has no such flag, so the per-HOME settings gate is now the only defense.
- Resident `agy acp` runtime replaced per-request `agy -p` (2026-12-03, agy 1.5.22, measured locally and in the Linux release image). Cold start dominated the old path: a short prompt took about 5.6 s end to end, of which about 3 s was process start (init arrived around 3 s) and about 2 s was the model. With one `agy acp` process per account HOME, `initialize` takes 0.06–0.32 s once, the first `session/new` about 1.7 s and later ones about 0.01 s, and requests through the server took 1.7–3.7 s. The caller system prompt moved to the session `_meta.antigravity.systemPrompt.append` (a 46 KB prompt applied correctly), so the per-request agent file and its cleanup went away; one fixed base agent `qgrid-acp` remains and is rewritten before every spawn because an unknown `--agent` name silently falls back to the default agent with tools on. `initialize` must advertise the append capability or the connection is refused. The minimum version became 1.5.10 (ACP server 1.5.0, session fixes 1.5.1, cancel/close stopping subagents 1.5.10). The loss is per-session `--settings`: `agy acp` has no such flag, so the per-HOME settings gate on every admission is the only defense against paid-credit fallback and auto-approved tools. The login command also moved to `agy acp --login`, which waits for the code without a time limit, where `-p /usage` gave up after 60 s.
- Only stage 1 (process reuse) was built; stage 2 (session reuse) was not. The Gemini prompt cache is bound to the conversation: the same 5.9k prompt in fresh `-p` processes read 0 cached tokens every time, a second turn in one ACP session read 18,752, and a new session read 0. Cache reuse would need conversation-to-session affinity across requests, with its own routing and lifecycle, so qgrid still opens one session per request and replays full history.
- IDE-oriented harness trimmed (SON-743, 2026-12-03, agy 1.5.22), using only official agy mechanisms. Input goes as one ACP `resource` block instead of a `text` block, because agy expands any `/plan`, `/learn`, or `/grill-me` token in a text block as a command (395 → 1,177 input tokens, plan-mode answer) and neither `disableSlashCommands` nor `--include-default-customizations=false` stops it in ACP; the resource block is not expanded and costs about 8 tokens. `initialize` must advertise `promptCapabilities.embeddedContext`. The base agent is `tools: []` with no body: ACP turns end with `end_turn` without `finish`, and without the no-tools preamble six tool-tempting prompts produced no tool calls (about 110 tokens saved per session). `agy acp` runs with `--disable-telemetry`. Every session leaves a conversation database that `session/close` keeps, and every `/usage` probe a log file, so the dispatcher runs `agy conversations clean --older-than 1h --yes` and prunes day-old `cli-*`/`acp-*` logs every 30 minutes in slot HOMEs only; `antigravity/local` is the operator's HOME and the cleaner has no workspace filter.
- Batch throughput is bound by the account, not by process count. 16 concurrent requests in one ACP process were all correct and isolated per session (wall 16.1 s, p50 7.0 s), against 17.7 s for 16 parallel `-p` processes and 14.6 s with `--process-per-session`. qgrid therefore keeps one process per HOME and scales batch throughput by adding accounts.
- Structured output uses the SON-532 prompt contract, not `--json-schema`: under the default headless permission mode the CLI's `finish` result tool is denied, leaving `structured_output` null after four wasted turns.
- Effort comes from one per-model table (`gemini-helium`, `gemini-4-hydrogen`, and `gemini-4-neon`: `low | medium | high | xhigh`, xhigh added with Gemini 4 Hydrogen on agy 1.2.3; `gemini-4-carbon`: `low | medium | high`) and is rejected with a plain error listing the supported values rather than coerced when out of vocabulary; models are base slugs with `--effort` because the CLI rejects suffixed slugs combined with `--effort`.
- Options the route cannot carry (`verbosity`, `reasoningSummary`, `serviceTier`, image generation, `webSearch`, `thinking: false`) fail with 400 instead of being dropped (user decision 2026-09-08). The Anthropic route keeps its existing behavior.
- Image generation on Antigravity accounts (2026-12-09, user decision): a separate public image model `antigravity/nano-banana` on `generateImages`, like Grok images, instead of opening tools on the text route. The text agent stays `tools: []`; a second resident process per HOME runs an agent with only `generate_image`, because `--agent` is per process. The name is a label the user chose: agy exposes no image-model selection or report. Dashboard chat integration was deferred. References are inline only so the server never fetches URLs for agy, and `ImagePaths` outside the request's reference files abort the turn, because a shared proxy must not let a caller's prompt upload server files. Cost reuses the Gemini API Nano Banana 3 table as a comparison aid.
- Transparent background on `antigravity/nano-banana` (2026-12-23, user decision): `background: "transparent"` appends one line to the prompt, since agy has no such argument and the short line did as well as a long one (12/12 each). It is best effort: a non-transparent result is returned with a warning instead of failing, unlike the OpenAI route, whose endpoint takes the option natively.
- Cost uses the public Gemini API price table (user decision 2026-09-04) so dashboard totals stay comparable across providers. The model list is hardcoded and went stale within three months (Gemini 3.x → Gemini 4 Hydrogen); a live `agy models` catalog is a possible follow-up.
- Plan-gated models are listed for every account (user decision 2026-12-04). Gemini 4 Neon and Carbon need a Pro or higher plan, and agy exposes no plan or per-account model list in its official output, so qgrid lists every model a connected account might serve instead of tracking models per account. When the plan lacks the model, agy rejects the session's model setting with JSON-RPC `-32602` `Unknown model ID` (measured on a Hydrogen-only account, agy 1.5.23); qgrid closes that session, keeps the process, and answers 400 naming the account without failing over, so the caller picks an account with `tokenName`. Enterprise-only models (Argon, Gemini 3.x Flash, Gemini 3.1 Pro) are not listed.

## Token Sync And Quota Thresholds

Sources:

- `docs/plans/2026-05-02-feat-token-sync-via-pg-listen-notify-plan.md`
- `docs/brainstorms/2026-06-30-token-quota-threshold-requirements.md`
- `docs/plans/2026-06-30-001-feat-token-quota-threshold-plan.md`

Key decisions:

- Token changes propagate with PostgreSQL `LISTEN/NOTIFY` plus periodic reconcile. Reconcile is kept because notifications can be missed during disconnects.
- Trigger setup is boot-time idempotent SQL, not a raw migration file, because the Sonamu migration directory is managed and raw files can conflict.
- Trigger payloads stay small (`op`, `id`). Dispatchers reload token rows instead of trusting a large notification body.
- The token subscriber disables statement/idle timeouts for `LISTEN` and uses reconnect backoff.
- `quota_threshold` is a routing guardrail, not a load balancer. It prevents an individual token from crossing a configured utilization percentage; it does not equalize traffic.
- Threshold values are nullable integers from 1 to 100. `0` is not valid; `100` means exclude only at full utilization.
- Provider criteria differ by quota window: Anthropic applies the configured threshold only to
  `five_hour.utilization`; shared and Fable-specific weekly usage block only at 100%. Grok has
  only weekly usage and blocks at 100% regardless of its stored threshold. OpenAI applies the
  configured threshold to `primary.usedPercent`, currently its weekly window.
- Threshold gates are by token id, not token name. Names are display/logging labels and can change.
- Token window keepalive is opt-in at two levels since 2.8.0 (`ea7feb3`): an instance fires only with env `QGRID_TOKEN_WINDOW_KEEPALIVE_ENABLED=true`, and only for tokens with `keepalive_enabled = true`. The runner gate exists because developer instances sharing the production DB fired duplicate pings under the 2.7.6 default-on switch; the per-token flag lets shared or credit-metered accounts stay out. The cost is that upgrades start with zero targets until both are set.
- Lookup failure is fail-open with logs/metrics. Hard failure happens only when usage was read successfully and the token is over threshold.
- OpenAI applies the gate during token selection. An affinity-preferred token over threshold must fall back to another eligible token when possible.

## Weighted Token Routing

Sources:

- `docs/brainstorms/2026-07-10-weighted-token-routing-requirements.md`
- `docs/plans/2026-07-10-weighted-token-routing-plan.md`

Key decisions:

- `tokens.weight` is a per-token integer from 1 to 100 defaulting to 1. It is a relative routing share for new requests, not an enable/disable switch. Weight 0 is invalid; disabling a token stays on `active`.
- Both providers share one smooth weighted round-robin selector in the provider common layer. The selector knows only token ids, weights, and current scores. Dispatchers own quota, lifecycle, and worker availability, and pass in only the eligible token id set per selection. Do not teach the selector about credentials, workers, or queues.
- The quota threshold gate runs before weighted selection. An over-threshold token receives no weighted assignment regardless of weight, and the schedule is computed from the remaining eligible tokens.
- OpenAI cache affinity prefers its prior token whenever that token remains eligible; otherwise routing uses weighted selection.
- An OpenAI token at its concurrency cap is excluded from that selection and does not reset schedule state. A slot handed over from the queue does not advance the weighted schedule. Anthropic has no cap, so busyness never excludes its tokens.
- Candidate collection, selector mutation, and worker acquisition must run without an intervening `await`. A weighted score is consumed only when the dispatcher can commit the assignment synchronously; this is what keeps concurrent Anthropic selections spread correctly.
- Selector scores reset when token topology or configured weights change. Temporary ineligibility from quota or busy workers only excludes the token from that selection's candidate set and does not reset schedule state.
- Weight-change notification is owned by the versioned migration trigger (`tokens_weight_changed_upd`); the boot-time trigger setup SQL intentionally excludes `weight` from its WHEN clause, and a test pins this so exactly one trigger fires per weight-only change.
- The token subscriber serializes notification and reconcile handling through an operation chain because weight propagation made dispatcher updates awaited; out-of-order token events could otherwise apply stale weights.
- Required migrations moved from a soft-fail `onStart` step to a hard-fail `bootstrapServer` order (init → migrate → listen). Dispatchers must never boot against a schema missing `tokens.weight`.
- `updateToken` became a partial field update (`TokenModel.updateFields`) so the dashboard weight control cannot overwrite name or quota threshold edits happening elsewhere.
- Explicit scope boundaries: no per-model, per-project, per-request, or time-varying weights, and no automatic weight adjustment from remaining quota, latency, cost, errors, or worker counts.

## Request Logs, Metrics, And Dashboard

Sources:

- `docs/plans/2026-05-21-feat-qgrid-logger-telemetry-integration-plan.md`
- `docs/brainstorms/2026-07-01-request-log-ttft-metric-requirements.md`
- `docs/solutions/logic-errors/qgrid-prompt-cache-hit-rate-metric-miscalculation.md`
- `docs/solutions/performance-issues/sonamu-findmany-aggregate-slowdown.md`
- `docs/solutions/performance-issues/qgrid-request-logs-subset-and-distinct-query-optimization.md`

Key decisions:

- The dashboard/logging layer is a core qgrid value, not an incidental web UI. It lets operators see cost, cache, TTFT, token routing, tool steps, and project-level workloads.
- `createQgridLogger` exists so teams can keep using native AI SDK providers while still recording those calls in qgrid request logs. It should not throw into user code.
- New log model identities use the existing `requested_model_name` and `model_name` fields in `provider/model` form, including external-provider telemetry logs. There is no separate provider column and no backfill of legacy prefixless rows.
- A running parent has no confirmed serving model for its current turn. Store its requested route separately, leave `model_name` null on a new run, and make dashboard running-state rendering depend on `status` rather than placeholder model text.
- Request-log TTFT is the first generate-step TTFT. It intentionally measures generation responsiveness, not queue time or full request latency.
- Cache-hit metrics must be derived consistently from normalized provider accounting. Keep metric logic centralized when possible.
- Request-log list queries should avoid large text/blob columns unless the UI needs them. The list view is for scanning, not payload archival.
- Aggregate endpoints can intentionally duplicate filters in raw SQL instead of reusing `findMany`. Materializing full rows for aggregates was measured as too slow.
- Project-name filters matter at scale. Encourage `QGRID_PROJECT_NAME` so dashboards can distinguish workloads without inspecting prompts.
- Setup agents are part of the intended local qgrid workflow. They should ask for or add a project label during setup because retroactively untangling anonymous request logs is expensive once multiple projects or workflows share a qgrid server.

## CLI Packaging And Server Boot

Sources:

- `docs/plans/2026-04-06-feat-package-split-sdk-cli-plan.md`
- `docs/plans/2026-04-13-refactor-cli-bundle-rollback-plan.md`
- `references/cli-env-and-server-boot.md`

Key decisions:

- CLI and SDK were split so AI consumers do not install Sonamu, database, and runtime-server dependencies just to call qgrid.
- The CLI is a direct Node/bundle runner, not a Docker wrapper. Docker was removed to keep `npm i -g ...` plus `qgrid start` usable without local Docker setup.
- CLI user-facing configuration is intentionally small: database connection, port, public callback URL, server URL, and project name. Bundle bootstrapping details are implementation internals.
- The CLI checks for `claude` only and warns when it is missing: Anthropic execution is delegated to that local binary, while OpenAI and Grok are called directly.
- The dashboard version should follow the CLI package version because the dashboard is shipped by the CLI bundle, not as an independently versioned web product.
- qgrid skills ship with the CLI package, not a separate skills package. qgrid cannot be used with the AI SDK alone; a local qgrid CLI server is required, so CLI install is the right moment to sync `.agents/skills/qgrid` and `.claude/skills/qgrid` into the consuming project.
- Sonamu 0.11 (2.11.0) keeps qgrid-side workarounds instead of pinning back: the API build sets `NODE_ENV=production` (SON-567), CI creates an empty `packages/api/.env`, and `.oxlintrc.json` disables `no-unnecessary-type-assertion` for Sonamu's lint temp files (SON-564). Remove each workaround once the matching Sonamu issue ships. Peer ranges that upstream packages have not widened yet are allowed per parent in `pnpm-workspace.yaml` `peerDependencyRules.allowedVersions`, with the reason next to each entry.
- Sonamu 0.13: the workspace catalog mirrors Sonamu's `catalog` and `catalogs` exactly; qgrid-only entries sit in a marked block after it. `ioredis` stays a cli/api dependency because `sonamu/cache` statically imports bentocache's Redis driver even for memory-only caching. With Sonamu 0.13's `ioredis@^6` against bentocache's `^5` peer, npm never finishes a project-local install of the CLI tarball, while `npm i -g` (users, release image) resolves in seconds, so the CI smoke test installs globally (`docs/plans/2026-10-22-ai-sdk-v7-node26-migration-plan.md`).

## Image Generation

Sources:

- `docs/brainstorms/2026-07-05-qgrid-image-generation-requirements.md`
- `docs/plans/2026-07-05-001-feat-codex-image-generation-plan.md`
- `docs/brainstorms/2026-07-06-qgrid-image-persistence-requirements.md`
- `docs/brainstorms/2026-07-06-codex-image-cost-estimate.md`
- `docs/solutions/architecture-patterns/qgrid-native-auto-image-generation-2.9.8.md`

Key decisions:

- Image generation is OpenAI/Codex-only and request-level opt-in outside dashboard chat. Chat explicitly opts into raw `imageGeneration: "auto"` each turn. Auto mode registers one internal `generate_image` function and calls standalone Images for ordinary and transparent backgrounds. Raw explicit chat-model `imageGeneration: true` also uses standalone Images for every background (2026-11-09). The hosted Responses image tool began receiving the driver's reasoning effort as an unsupported `complexity` and failing; one route keeps behavior predictable at the cost of JPEG/WebP output. Public SDK image requests use `qgrid.image()` / `generateImage` and standalone Images for any background, following AI SDK's separate `ImageModelV3` contract. The language-model SDK has no image-generation options; the former boolean and nested options are removed without deprecated shims. Do not add a public image-tool factory or globally enable image tools for other callers: that would change their tool framing and cache behavior.
- It is non-stream only. Codex returns completed base64 image payloads, not useful image deltas.
- Image turns send full input directly and retain no provider conversation state. This prevents base64 payloads from entering reusable state.
- qgrid performs preflight capability/model gates. Raw `imageGeneration: true` requires an image; `"auto"` allows normal text replies but still rejects attempted image generation without a completed image. Public `generateImage` requires one direct Images output per provider call; AI SDK batches requests for `n` outputs.
- Raw returned images are inline base64 content parts. The image SDK maps them to AI SDK `image`/`images` and takes references through standard `prompt: { text, images }`, with JSON data URL size guarding and HTTPS reference URL support. The language SDK forwards user-message images to `openai/` and `grok/` models as image input (image→text) and drops other image parts with an AI SDK `unsupported` warning.
- Raw/server `imageGenerationOptions` supports quality, size, and background. The public image SDK uses flat `QgridImageProviderOptions` and standard top-level `size`. The subscription backend can ignore size and quality hints. Put desired ratios in the prompt, report observed output settings, and never silently resize. Reported image usage is priced at public token rates; without it, use the requested quality/size table with a default-size price for auto/custom hints. Preserve observed settings separately from pricing assumptions. No background-removal fallback is allowed.
- qgrid does not manage generated or reference images as durable assets through a `generated_images` table or object-storage layer. Current request logs keep each image once as an inline data URL: generated images in `response`, with synthetic `image_generation` steps holding size placeholders (2.19.1+, SON-590); current-turn input images (image→text and image references) live in `request_logs.input_images`; older image-generation logs keep them only in the first synthetic step's `tool_args.inputImages`.
- Image cost is stored separately in `request_logs.image_cost_usd`; `request_logs.cost_usd` remains the Codex driver model token cost. Image costs use reported image usage at public token rates, or per-image quality/size estimates when usage is absent. Auto/custom sizes fall back to the 1536x1024 price; omitted quality uses medium. Rows and totals display combined costs as dollar amounts without Cost labels, without Known/Estimated labels or pricing disclaimers. Existing stored null costs are not backfilled; `totalCost.unknownImageCostCount` remains for API compatibility.
- Inspect current plans, tests, and implementation before changing behavior; the Codex tool surface can change underneath qgrid.

The current chat design registers `generate_image` for both ordinary and transparent images instead of splitting native hosted generation from a transparent-only function. The driver decides whether an image is needed, writes a self-contained prompt, and chooses `transparent_background` and `num_last_images_to_include` (0–5). Zero references starts a fresh image; a positive count selects only the last N conversation images, preserving their chronological order. The server executes the standalone request with the same token and cancellation signal without a second text-driver request. Routing belongs to the server; the chat only sends context and displays results. This preserves conversational interpretation while sharing direct Images execution with explicit SDK generation.

Image edits need complete prior image bytes, not just text history or an assumption that the backend remembers earlier outputs. Chat replays uploaded and generated images, representing generated images as user visual references because assistant `input_image` blocks are invalid. Image previews report actual extension, decoded byte size, and natural dimensions. Uploaded images describe the existing resized JPEG sent to the model; generated images retain their returned bytes.

Model labels show requested model to image model using serving metadata or the image model encoded in the logged cost method. The cost-method fallback remains an accounting assumption, not new evidence of the upstream model version. The UI has no image-generation or assumption badge and never fixes the name to `gpt-image-2.5`. The `gpt-image-2` wire ID also does not prove Images 2.0 serving weights or selectable 2.5 variants. Auto image logs retain driver identity and token costs separately from image metadata/cost; explicit `imageGeneration: true` and direct `qgrid.image()` requests have no driver cost. Older hosted-route logs (`codex-responses`) keep their recorded driver costs.

Prompt wording alone is not a reliable format control: a 2026-09-29 hosted-route probe returned PNG for a WebP prompt and WebP with explicit `outputFormat: "webp"`. Model prose contradicted the output and must not be used as evidence. All OpenAI image routes are PNG-only and reject explicit non-PNG options. Do not infer format from chat prose or introduce post-generation conversion or a hosted fallback.
