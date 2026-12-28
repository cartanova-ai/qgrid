# Provider Runtime Differences

Use this reference when comparing OpenAI, Anthropic, Grok, and Antigravity behavior, debugging provider-specific bugs, or reviewing cross-provider changes. Sources: `packages/api/src/utils/providers/{openai,anthropic,grok}/*`, `packages/api/src/application/qgrid/qgrid.dispatcher.ts`, and `references/grok-runtime.md`.

| Topic | OpenAI via Codex | Anthropic via Claude Code | Grok via grok-build fingerprint |
|---|---|---|---|
| Process lifetime | No child process; direct HTTPS/SSE or WebSocket request | Fresh `claude` process per request | No child process; direct HTTPS/SSE request |
| Worker pool | None; in-memory token pool only | None; in-memory token pool only | None; in-memory token/account pool only |
| Worker id | Legacy coordinate field carries token id | `tokenId` | Legacy coordinate field carries token id |
| Epoch | Legacy compatibility value; not a process generation | Always `0` | `-1`; not a process generation |
| Request concurrency | Responses capped per token (`QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN`, default 20) with spillover and a bounded FIFO queue; voice and Decisions uncapped | Uncapped; fresh process per request | Uncapped by default; optional `QGRID_GROK_MAX_INFLIGHT_PER_TOKEN` excludes accounts at the cap |
| Token selection | Smooth weighted RR over quota-eligible tokens; valid affinity may prefer its token | Smooth weighted RR over quota-eligible tokens per request | Smooth weighted RR after quota, on-demand, cooldown, entitlement, and capacity gates; valid affinity may prefer its token |
| Model routing | `openai/*`; qgrid strips provider prefix before provider call | `anthropic/*`; provider canonicalizes model and strips prefix/`[1m]` | `grok/*`; qgrid strips the provider prefix and looks the id up in the seeded/live catalog; an unlisted id is forwarded as-is and the upstream decides |
| Prefix-less models | Fallback not implemented | Fallback not implemented | Fallback not implemented |
| Effort vocabulary | Codex catalog levels `low`..`ultra` | Claude Code `--effort` levels `low`..`max` | Catalog levels `low`, `medium`, `high`, `xhigh`; thinking-off is unverified and rejected |
| Unsupported effort | Server drops it before the request; backend default applies | Server drops it; qgrid default `low` applies | Server drops it; catalog default applies |
| Thread/session | No provider thread retained | Fresh Claude `--session-id` per request | No provider thread retained; stable account session/agent ids are fingerprint headers |
| `sessionKey` | AI SDK derives and replays opaque `prompt_cache_key` affinity | AI SDK intentionally disables storage/replay | AI SDK derives and replays account-affine `prompt_cache_key` coordinates |
| Multi-turn | Full Responses-format history is sent on every request | Fresh spawn receives flattened full history through stream-json | Full Responses-format history is sent on every request |
| Cache key | Opaque model-scoped affinity key plus stable serialized prefix | Anthropic prefix cache via Claude Code | Opaque model-scoped affinity key, also used to derive Grok conversation ids |
| Built-in tools | Direct request includes only requested qgrid tools/options | Claude tools disabled via `--tools ""` | Captured proxy supports `web_search`/`x_search`, but qgrid's public tool path remains the shared emulation contract |
| AI SDK tools | Native Responses `function` tools, `strict: false` | Emulated via prompt envelope; not native Claude Code tools | Emulated via the strict qgrid action envelope (D8), not provider-executed function tools |
| Structured output | Strict JSON schema is sent in the direct Responses request | Schema is prompt text; consumer validation owns correctness | Strict JSON schema is sent in the direct Responses request |
| Usage accounting | Input includes cached input | Native categories are summed into total input | Responses reports cached/reasoning/context tokens and `cost_in_usd_ticks` |
| Cost source | qgrid model price fallback | Prefer Claude Code `total_cost_usd`, else qgrid fallback | Provider ticks are authoritative; catalog-seeded fallback when ticks are absent |
| Settings isolation | Per-token credentials in memory | Shared project cwd plus per-token `CLAUDE_CONFIG_DIR` | Per-token OAuth credentials and stable ids in memory |
| Streaming close | `AbortSignal` cancels selection or active transport | Abort kills the fresh child process | `AbortSignal` cancels selection or active SSE; success requires `response.completed` |
| Image input | User and tool-result images as `input_image` | Image blocks in the stdin user line; images of earlier turns are labelled `[image N]` | User and tool-result images as `input_image` (`https:`/`data:` only) |
| Media/voice | Standalone Codex Images, realtime STT/TTS, GPT-Live conversations, and native Decisions | Explicitly unsupported | Image generation/editing, async video URL jobs, STT, and TTS on `api.x.ai` |

## Antigravity via agy

The fourth route shares the Anthropic request shape (full history on every request, schema contract
as system text) but runs on a resident process, can continue a kept ACP session, and differs in these
ways. Details live in
`antigravity-agy-runtime.md`.

| Topic | Antigravity via agy |
|---|---|
| Process lifetime | One resident `agy acp --agent qgrid-acp --disable-telemetry` process per account HOME (lazy spawn, respawned on the next request after exit); one ACP session per request, or the kept session of the previous turn when the request returns its coordinate and continues it exactly |
| Conversation continuity | `threadCoord { workerId, threadId: ACP sessionId, epoch: session turns }`; a returned coordinate routes to that account and resumes the session (only the new input is sent); any mismatch falls back to a fresh session with full replay |
| Registration | One row per account; each is an `agy` login in its own HOME (`antigravity/local` = server process HOME, `antigravity/<name>` = slot under `QGRID_ANTIGRAVITY_HOME_DIR`); no secret in qgrid |
| Token selection | Smooth weighted round-robin over active accounts that pass the per-account CLI/settings and quota gates, as on Anthropic; `tokenName` targets one account without touching weighted state |
| Model routing | `antigravity/<base slug>`; qgrid sets the session `model` to the base slug and `thought_level` to the effort (never the `-low/-medium/-high` slug), and checks both echoed values |
| Effort vocabulary | Per-model table (`gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon`: `low`, `medium`, `high`, `xhigh`; `gemini-4-carbon`: `low`, `medium`, `high`); anything else is rejected, not dropped |
| Unsupported options | `verbosity`, `reasoningSummary`, `serviceTier`, image generation, `webSearch`, `thinking: false` fail with 400 |
| System prompt | Caller system appended per session through `session/new` `_meta.antigravity.systemPrompt.append`; the fixed base agent `.agents/agents/qgrid-acp/agent.md` in the isolated cwd holds only frontmatter (`tools: []`, `inheritCustomizations: false`, `excludeDefaultComponents: true`) and no body; the input travels as one ACP `resource` block so slash-command tokens are not expanded |
| Built-in tools | Removed by the base agent; any `tool_call`/`tool_call_update` update or `session/request_permission` aborts the request (permission requests are always cancelled) |
| Structured output | Prompt contract only; `--json-schema` is not used (permission gate denies the result tool) |
| Usage | ACP `inputTokens` and `cachedReadTokens` are disjoint: standard input = their sum, `cachedInputTokens = cachedReadTokens`, reasoning = `thoughtTokens`, no cache write |
| Quota | Per-account `/usage` Gemini buckets (weekly on the tested account), most-used bucket gates and is shown as the single 7d row, refreshed in the background every 60 seconds per HOME; the request path only reads the snapshot |
| Cost source | qgrid price table (public Gemini API prices), `pricing_table` |
| Settings | `agy acp` has no `--settings`, so the account HOME's `~/.gemini/antigravity-cli/settings.json` gate is the only defense: `useG1Credits: true` or `toolPermission ≠ request-review` fails registration and generation for that account closed; `permissions.allow` warns |
| Cancellation | Abort/timeout sends `session/cancel`; the process stays up for other sessions |
| Image input/output | Text only; the SDK drops user and tool-result images with a warning and image generation is rejected |

## Routing contract

Provider routing happens in `packages/api/src/application/qgrid/qgrid.dispatcher.ts`.

- `openai/<model>` routes to `OpenAIDispatcher`.
- `anthropic/<model>` routes to `AnthropicDispatcher`.
- `grok/<model>` routes to `GrokDispatcher`.
- `antigravity/<model>` routes to `AntigravityDispatcher` through the same cold-spawn branch as Anthropic, which also passes `sessionPin`.
- models without provider prefix produce "Direct LLM API fallback not implemented".

Do not silently route prefix-less Claude model names such as `claude-sonnet-4-6` to Anthropic. Tests intentionally guard against this.

## Shared contracts

All three providers return `GenerateResult` with:

- `text`
- `tokenName`
- `usage`
- `durationMs`
- optional `ttftMs`
- optional provider cost
- canonical `model`
- `threadCoord`

`qgrid.dispatcher.ts` maps this into `QueryOutput`, applies tool-call emulation, calculates fallback cost, and keeps the legacy `QgridThreadCoord` response shape for opaque OpenAI cache affinity.

OpenAI and Grok receive strictified output schemas from `buildStrictOutputSchema`; Anthropic and Antigravity receive the original schema as prompt text and only have its syntax validated.

OpenAI gets caller tools as native functions; the other providers use qgrid's shared action envelope. No provider executes the tools (`packages/api/src/application/qgrid/qgrid.dispatcher.ts`, `tool-emulation.ts`, `openai-tool-envelope.ts`).
