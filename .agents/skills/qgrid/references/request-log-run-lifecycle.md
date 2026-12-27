# Request Log Run Lifecycle

Use this reference when changing request logging, tool-call loop logging, telemetry logger integration, request log steps, or dashboard metrics.

## Logging switch

qgrid query and stream inputs support `logger?: boolean`:

- Omitted or `true`: request logging is enabled. This is the default.
- `false`: the generation creates zero qgrid request-log parent or step rows.

The AI SDK exposes the switch as `providerOptions.qgrid.logger`. `logger: false` changes observability only: generation, streaming, AI SDK tool execution, tool-result continuation, and provider thread coordination remain active. The SDK keeps pending tool-call correlation locally when no request-log id exists.

`logMode` has been removed. The wire schema no longer special-cases it, so a stray `logMode` key is silently ignored like any unknown key — it must not appear in new code. Migrate old callers as follows:

- Omitted mode or `"auto"`: remove it; omit `logger` or use `logger: true`.
- `"run"`: remove it; the server infers tool-run lifecycle.
- `"none"`: replace it with `logger: false`.

## Server-inferred lifecycle

For every logger-enabled initial qgrid query or stream, the server owns the lifecycle:

1. Create one parent request log with `status = running` before provider execution.
2. Execute the provider call.
3. Append the generate step and any pending tool-call steps.
4. Aggregate all generate steps of the run and settle the parent as `succeeded`, whether the provider finished normally or with tool calls.
5. If it finished with tool calls, also return the request-log id in `runContext` so a follow-up can continue the run.

A `tool-calls` turn settles immediately because many runs end there: a terminal tool such as `answer(...)`, or a caller that starts a new prompt instead of sending the result. Its row has the usage, cost, and serving model of every turn so far, a `response` without tool calls or image bytes (normally empty), and `response_json_ok = NULL`. A `succeeded` row can therefore hold `tool_call` steps whose `tool_result` is `NULL`; that means qgrid received no result, not that the run failed.

A tool-result follow-up carries the returned `runContext` and tool results. `RequestLogModel.continueToolRun` reopens the settled parent (`succeeded` → `running`) and completes the pending tool steps in one transaction, then the turn appends its generate step and settles the parent again. Callers do not select a single-request or run mode.

- Reopening a `succeeded` run requires a supplied result that a tool call of the run's latest step still waits for. A repeated follow-up, or one sent after the final answer, is rejected with `already succeeded`. An `error` or `aborted` run gave its caller no answer, so a follow-up is a retry and reopens it.
- A parent that is already `running` accepts the follow-up without that check. This covers rows left open by servers that did not settle `tool-calls` turns, live sessions, and two overlapping follow-ups for the same result. Overlapping follow-ups share a step index, each records its own generate step, and the last one to finish sets the status.
- Reopening keeps the recorded totals. Each settle recomputes them from the generate steps instead of adding to the parent, and `tool_call_count` grows only in the transaction that inserts tool steps, so nothing is counted twice. A continued turn without images leaves the image cost of an earlier turn unchanged.

Errors and client aborts finish the same parent as `error` or `aborted` and roll up usage, cost, fallback count, and cost provenance from every generate step that completed before termination (backfilling `model_name` from the latest completed generate step when not already set). Error formatting (`formatErrorMessage`) unwraps `AggregateError` sub-errors, `cause`, `code`, and `Error.name` so `error_message` is never persisted as an empty string. SSE client closure is authoritative regardless of the provider's abort error text; if a provider result arrives after closure, record its step usage and then leave the parent `aborted` without publishing `done`.

While the provider runs, dispatchers report facts as soon as they are known through `GenerateRequest.onProgress`, and `runProgressRecorder` writes them onto the parent only while it is still `running` (`RequestLogModel.recordRunProgress`): `token_name` after token selection (again on failover), `model_name` when the provider names the serving model (Grok `response.created`; Anthropic records the requested model at selection; OpenAI reports its model only at completion), and `ttft_ms` at the first delta of the run's first step. Writes are ordered and best-effort: a failure only logs. Usage, tokens, cost, and duration arrive with the final usage and stay at their defaults until then. The dashboard shows running rows with the requested → serving model and a running badge, and the list and detail pages poll every 3 seconds while a run is in progress.

Creating the initial `running` row is a precondition for a logger-enabled provider call. Once the provider has succeeded, however, a failure while appending or finalizing logs is best-effort: report the logging error and preserve the generated text/stream result instead of making logging failure replace a successful model result.

Stale cleanup applies only to `running` parents: rows left open by servers that did not settle `tool-calls` turns, pending media steps such as video jobs, and reopened runs that received only some of their tool results. It must target old runs that still have unresolved tool-call steps; a long provider request with no pending tool call is not stale merely because its parent row is still running. Cleanup and arriving tool follow-ups share a PostgreSQL transaction advisory lock per request-log id and recheck the unresolved step after acquiring it, so cleanup cannot overwrite an in-flight follow-up across server processes.
Candidate discovery is only a hint, ordering oldest stale runs first (`request_logs.id ASC`, default batch cap `100` per pass); each candidate is rechecked and finalized in its own short Sonamu `@transactional` write operation. Use `getPuri("w")` throughout that operation so the advisory lock, aggregate reads, and terminal update stay on the same transaction connection. Expiry backfills `model_name` from the latest completed generate step (and passes the resolved model into pricing fallback when step cost provenance is absent) so expired tool-waiting runs do not remain `model_name: null`.

## Tool-call loop

Since 2.10.0, the frame returns the parent `requestLogId` at the top level of successful query responses and stream `done` events, including terminal text responses. It retains the allocated ID if logging postprocessing fails after provider success. The field is absent with `logger: false`. Tool-run steps share the ID, while `runContext.requestLogId` remains reserved for continuing pending tool calls. SDK callers read `result.finalStep.providerMetadata.qgrid.requestLogId` (AI SDK 7 keeps top-level `providerMetadata` only as a deprecated alias); streaming metadata becomes available at completion. Delta and error events are unchanged.

The AI SDK provider tracks pending tool-call IDs. When the next AI SDK call contains all required tool results, it sends the existing logging `runContext` when one was returned and sends the tool results. With `logger: false`, it still correlates the pending calls locally and continues the generation without a request-log id.

qgrid converts tool results into continuation input for providers. Cold fallback still includes a "continue using these results" text input.

Tool calls come from native functions on OpenAI and from qgrid structured-output emulation elsewhere; the log looks the same. The lifecycle records the generate step, pending tool-call step rows, tool results on follow-up, and the final generate step. For full semantics, read `tool-calling-and-multiturn.md`.

## Provider and model storage

New request logs store routed model identity in the existing model fields; they do not add a separate provider column:

- While the parent is running, `requested_model_name` is the full requested id such as `openai/gpt-5.6-terra` and `model_name` is `NULL`. A reopened tool run keeps the values of its last settled turn until the next turn reports its own.
- Completed parent and generate-step model values use full `provider/model` ids.
- `requested_model_name` preserves the exact requested route, including modifiers such as Anthropic `[1m]`; `model_name` is the actual canonical serving route. They differ after a Fable refusal fallback, for example requested Fable versus serving Opus.
- A settled multi-step parent uses the latest settled turn's requested and serving models. It never stores the literal model value `mixed`; usage and cost still aggregate across steps, and `cost_source` may be `mixed`.
- Public qgrid `QueryOutput.model` and AI SDK response model metadata continue to report the provider runtime model without changing their response contract. Do not copy that prefixless response value directly into server-native storage.
- `createQgridLogger` combines the telemetry model provider and model id for the requested value, and qualifies the observed step/final response model with that provider. AI SDK adapter ids such as `openai.responses` and `anthropic.messages` are normalized to their base provider before storage. Avoid duplicating a prefix when the model id already starts with the same provider.

This is a forward-only storage normalization. Do not backfill legacy prefixless rows, and do not invent a new `provider` column. Dashboard and query consumers must tolerate both legacy prefixless values and new prefixed values. Treat `status` as authoritative: a running row may not have a confirmed serving model yet, so the dashboard shows the requested model (and the serving model once the provider reports it) with a running badge rather than treating the missing model as an error.

Provider-qualified ids widen `model_name` and `requested_model_name` from 50 to 255 characters on both request-log entities. Generate and apply the normal Sonamu schema migration before running the new server. Do not hand-edit generated types, hand-author a derivable migration, or rewrite existing model values as part of that width migration.

## Requested service tier (2.10.7+)

Native OpenAI query/stream logs store the requested `serviceTier` in nullable `request_logs.service_tier`: `fast`, `flex`, or `NULL` when omitted. Other providers and external telemetry logger calls leave it `NULL`. Creation records the initial turn's tier; every settled turn, including a `tool-calls` turn, replaces it with that turn's tier alongside its model. Error/aborted runs retain the last recorded tier; this is not a per-step tier history.

The list and detail subsets expose this field. Show a filled lightning icon in `#1877F2` after the model display only when the stored value is `fast`, with the accessible label and tooltip `Fast 모드`. Do not mark `flex` or `NULL` as fast.

This records caller intent, not the service tier confirmed by the upstream response. The OpenAI transport sends `fast` as `service_tier: "priority"`. Existing rows remain `NULL`; this means unrecorded, not proof of default mode. Do not infer historical tiers from model names, latency, or cost. Apply the generated service-tier migration before using the updated log queries.

Each new generate step stores its tier-aware API-equivalent cost; the parent sums those step costs, including runs whose tier changes between turns. Do not multiply the parent total again based on its final `service_tier`. See `prompt-cache-and-usage.md` for pricing scope.

## Usage fields

The dashboard total includes driver `cost_usd` and `image_cost_usd` once each. Both the stored sum and legacy driver-price adjustment apply the same normalized Sonamu filters as the list. The `/api/qgrid/stats` `requests` field is an in-memory count of completed provider generations since process start, separated by provider and token name; tool follow-up generations count separately. It is not a persisted lifetime count or a count of failed attempts.

Stored request log usage uses qgrid-standard semantics:

- `input_tokens`: total input, including cache read/write.
- `cache_read_tokens`: cached input read.
- `cache_creation_tokens`: prompt cache write input.
- `cache_creation_5m_tokens` / `cache_creation_1h_tokens`: nullable Anthropic TTL breakdown.
- `output_tokens`: output tokens.
- `cost_usd`: integer micro-USD in DB; displayed USD is `cost_usd / 1_000_000`.
- `cost_source`: `provider`, `pricing_table`, or `mixed`. New rows keep the cost calculated at request time.
- `fallback_count`: number of observed model fallbacks in the run/step.
- `image_cost_usd`: integer micro-USD estimate for Codex image generation output.
- `image_cost_method`: string such as `assumed:gpt-image-2:medium:1536x1024:png`.

OpenAI uses the completed Responses event's per-request usage fields.

Anthropic normalizes native mutually exclusive categories by summing input + cache creation + cache read into total input. Prefer positive Claude Code `total_cost_usd`; otherwise calculate from the actual serving model and TTL split.

For image requests, keep `cost_usd` as the Codex driver model token cost. Explicit image requests, whether a chat model with `imageGeneration: true` or `qgrid.image()`, call standalone Images, run no driver, and report zero driver usage/cost. Older hosted-route rows (`codex-responses`) recorded image usage from `response.tool_usage.image_gen` alongside the driver's usage. Auto image turns preserve the Responses driver model and usage for every background while keeping standalone image usage/settings separately. Image usage and actual settings are preserved as `observedGeneration` alongside `requestedOptions` in the synthetic tool log. Price reported image usage at public token rates; only fall back to requested quality/size estimates when usage is absent. Display combined driver and image costs as dollar amounts without Cost labels; omit pricing disclaimers and cost-source metadata from the dashboard. Treat `image_cost_usd` as an API-price estimate, not subscription billing.

For `imageGeneration: "auto"`, set `is_image_generation` only when returned content actually contains an image; offering the `generate_image` function is not sufficient. Keep stored `model_name` as the driver for auto image turns and older hosted-route rows. Dashboard requested-to-image labels can derive the image model from serving/image-cost metadata without changing the stored driver or adding image-generation/assumption badges.

If the auto image stage fails or is cancelled after the chat driver has completed, preserve the completed driver result as internal failure metadata. The frame converts it with the same usage/pricing mapper used on success; terminal logging writes one generate step before aggregating the run and retains the actual/requested model and token. The parent remains `error` or `aborted` with the original error message. Do not write a completed image step, invent an image cost, expose failure metadata in the HTTP error, or record this step again on success. A driver that never completed and a direct image-only call have no completed chat usage to retain. `logger: false` still creates no logs. Log-writing failures must not replace the original generation failure.

Input images are not stored in `request_logs.user_prompt`; that field remains the text prompt. `beforeQuery` stores the current turn's `args.input` images on the run as `request_logs.input_images` (`{ mediaType, data, byteSize }` or `{ url }`), for text and image runs alike. Each image is stored once (2.19.1+, SON-590; dev0 had 27 GB of step results duplicating responses). `request_logs.history` keeps earlier-turn messages with every base64 data URL replaced by `[data-url N chars]`: nothing reads history images back, and the detail view shows only history text. The synthetic `image_generation` step's `tool_args.inputImages` keeps `{ mediaType, byteSize }` (or a non-data `url`) without base64, because `input_images` holds the bytes; only the first output step carries `inputImages`. A synthetic step's `tool_result` is `[image <mime> N bytes, shown in the response]` when the run's response carries that image, which is every step except one ending in `tool-calls` (that one keeps the `<img>` tag). The `generateImage` endpoint (Grok media) also stores placeholders as step results, but keeps reference images in step `tool_args.inputImages`, its only copy, since media runs do not fill `input_images`. Rows written before this keep their duplicates.

## Media fields

- `media_kind`: nullable enum (`image`, `video`, `stt`, `tts`, `live`, `decision`) written at `createRun` by `startMediaRun` from the media endpoint's kind; text and chat runs keep NULL (chat-generated images are marked only by `is_image_generation`). The list `Fmt` column reads it, so any new media endpoint must open its run through `startMediaRun` or set it explicitly.
- Live runs (`live`, 2.19.2+): one row per GPT-Live session, `running` for the whole session (up to two hours). The `live_session` tool step is written with a `{"status":"live"}` result rather than pending, because the 30-minute tool-wait cleanup matches pending tool steps; `recordRunProgress` (which writes only to running rows) rewrites `response` with the conversation after every turn, and the session's end replaces the step result with the summary (turns, kept events, usage, end reason) and finishes the run. Each answered delegation is appended as its own `delegation` tool step (`tool_call_index` 1, 2, ...; args: request, model, effort, webSearch; result: answer, serving model, token, usage, cost; or `error`), written as it completes, and the run's `cost_usd` is the session audio estimate plus every delegation's query cost. A session started from `history` stores it in the run's `history` column as `{type: "message", role, content}` items, which the detail page's History section shows. `expireStaleLiveRuns` closes live runs still running 2 h 15 min after creation (their server stopped mid-session) in the same stale cleanup pass. No audio is stored.
- Speech `response`: browser-playable audio is embedded as an `<audio>` data URL (see `sonamu-api-web-flow.md`); speech `ttft_ms` is the first audio byte, passed explicitly to `finishRun` because media runs have no generate step to derive it from.

- Voice cost (2.17.1+): subscription voice calls have no per-call bill, so `cost_usd` records the public API list-price estimate with `cost_source: "pricing_table"` (`model-cost.ts`, prices checked 2026-11-09): OpenAI realtime speech from its response usage per token type (cached input is not split out, so all input is charged as uncached text; the in-process timing alignment costs nothing, 2.19.0+); transcription per minute of audio (OpenAI's published per-minute estimates, Grok $0.10/hour); Grok TTS $15 per 1M input characters. Unknown model ids stay unpriced (NULL). The detail page labels the figure "Voice" instead of "Driver". OpenAI speech rows store the caller's style `instructions`, and OpenAI transcription rows the STT `prompt`, as `system_prompt` (2.17.1+); the detail page titles that panel "Style instructions" or "Prompt".

- Decision runs (`decision`, 2.22.0+): `user_prompt` is the state (a single text part as plain text, otherwise JSON with data URLs masked), `system_prompt` the neutral questions JSON (the detail page titles it "Questions"), `response` the neutral answers JSON. One `decision` tool step records the questions exactly as OpenAI received them (`upstreamQuestions`). Unlike other media rows, the run stores token usage (`input_tokens`, `cache_read_tokens` from `cached_tokens`, `cache_creation_tokens` from `cache_write_tokens`; both already included in `input_tokens`) through `MediaLogSuccess.usage`. `cost_usd` uses `gpt-6-luna` input and cached-input rates with output free (`openaiDecisionCost`); the cache-write rate is Luna's table rate, not confirmed for Decisions. A response containing a refusal is returned to the caller as 200 but closes the run as `error` with `Decision refused: <ids>` (`MediaLogSuccess.errorMessage`), because AI SDK fails the whole call. Known gap: when the upstream call succeeds but its answers fail conversion (an answer type that does not match the question), the run closes as `error` without token usage or cost, because the media failure path records only the message.

## Structured output fields

Structured output requests (those carrying a `jsonSchema`) persist three related fields:

- `json_schema`: the raw JSON Schema text of the request contract. Stored at `createRun`, exposed only through the server-side `responseTypeTs` conversion API (compact `type` declaration + reconstructed zod expression); the detail subset does not carry the raw text. For cold-spawn routes (`anthropic/*` and `antigravity/*`), `beforeQuery` also stores the composed `composeSystemWithSchemaContract` text (schema and/or client tool protocol) in `request_logs.system_prompt`.
- `is_structured`: boolean written at `createRun` from `json_schema` presence. Exists so the list subset can distinguish structured vs plain rows without shipping schema text; it is denormalized, so any future path that writes `json_schema` must set it too.
- `response_json_ok`: tri-state verdict written at the succeeded `finishRun`. `true`/`false` = structured response parsed/failed `JSON.parse`; `null` = non-structured request, a run last settled by a `tool-calls` turn, error/aborted run, or a row written before the column existed. The list keeps the `broken` badge for explicit `false` but exposes no dedicated filter.

Reconstructed zod output cannot contain `refine`/`transform` logic — those are lost when the client serializes the schema. Rows written by servers older than 2.7.2 have all three fields empty/false/null.

## Tool definition fields

Requests carrying tools persist `tools` as `QgridTool[]` — `{ name, description?, inputSchema }`, exactly what the SDK's `toQgridTool` extracts. There is no per-tool output contract: the AI SDK provider boundary (`LanguageModelV3FunctionTool`) defines only `type`, `name`, `description?`, `inputSchema`, `inputExamples?`, and `strict?`. `tool()`'s `outputSchema` validates execution results client-side and never crosses into a provider call, so exposing it would require changing the SDK call site, the wire, and persistence together.

`inputSchema` is `z.unknown()` on the wire, so an absent key or a `null` value passes validation even though the SDK always fills `{}`. The `toolsView` projection normalizes each entry to an empty schema rather than trusting the shape — one unusable entry must not blank the whole request's tool contract.

`toolsView` is a display projection, not a second source of truth: it returns `name`, `description`, `parameterCount`, a display-only compact zod shape, and a full zod shape only when enum shortening actually changed the text. Validation constraints (`pattern`, `format`, `minLength`, `maximum`) are dropped on purpose — the detail screen answers what a tool accepts, not how input is validated. Actual call arguments stay in the step rows, so the projection covers tools that were attached but never called.

## Legacy normalization

`RequestLogModel` normalizes legacy Anthropic rows where stored `input_tokens` may not include cache read/write. Rows with `cost_source = NULL` are legacy and can be repriced from the current table; rows with a source retain their exact stored cost across price/promotion changes.

## TTFT

TTFT is tracked by wrapping the first provider delta:

- OpenAI: first `response.output_text.delta` from the direct Responses stream.
- Anthropic: first text or structured partial JSON delta.
- Grok: first text delta of the chat attempt.

The same first-delta value is reported as run progress, so a running row shows TTFT before the response completes; the final value replaces it.

If missing, qgrid maps TTFT to `0` in `QueryOutput` and nullable/optional places as appropriate.

## Logger integration

`packages/ai-sdk/src/logger.ts` lets non-qgrid providers write logs into qgrid through the public lifecycle endpoints. It skips model provider `qgrid` to avoid double logging and skips any generation with `providerOptions.qgrid.logger: false`. Therefore one disabled generation produces neither native qgrid logs nor `createQgridLogger` telemetry logs. Each run is keyed by the AI SDK 7 telemetry `callId` and finishes on exactly one of `onEnd`, `onError`, or `onAbort`. Preserve its stale-run fallback for generations that start but never report a terminal event, such as an unconsumed stream.

External decisions (`experimental_decide`, 3.3.0+) take a different path. Their start is only kept in memory, and after the call ends the logger sends `createRun` and `finishRun` without awaiting them, because AI SDK awaits telemetry callbacks and a blocking write would delay the decision. There is no running row, appended step, or stale-run watchdog for a decision. Cost comes from the pricing table: `gemini-decision-1` and the `jev-` family bill input tokens only.

External structured output is detected from AI SDK telemetry's `output.responseFormat`, before provider-specific request projection. The logger sends optional `isStructured` and serialized `jsonSchema` fields on `createRun`; the server stores them in the existing `is_structured` and `json_schema` columns. On a succeeded structured run, `finishRun` may also carry `responseJsonOk`, which records JSON parseability only. Omitted fields retain the legacy unstructured defaults, and the native qgrid provider continues to own its existing server-side lifecycle without telemetry duplication.
