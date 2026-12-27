# Qgrid

**English** · [한국어](./README.ko.md)

**Use your LLM subscription tokens like an API.** Qgrid is an LLM proxy server that exposes OpenAI, Anthropic, xAI (Grok), and Google Antigravity subscription credits as an HTTP API.

Call GPT-6, Claude Opus, Gemini 4, Grok, and more on a **flat-rate subscription** instead of pay-as-you-go API keys. Pool the quotas of N accounts and distribute requests in parallel.

---

## How it differs from other subscription proxies

Existing subscription-token proxies (claude-proxy and the like) are **single-turn text proxies** — they invoke a CLI once and return text. Subscription tokens aren't usable through an official API, only through the CLI/app, and a bare CLI invocation doesn't support API features like tool calls, structured output, or multi-turn agent loops.

Qgrid solves this with an AI SDK `LanguageModelV3` custom provider over four subscription-backed runtimes:

- **OpenAI** — Direct HTTPS requests to `https://chatgpt.com/backend-api/codex/responses`, with streaming responses decoded from SSE. Qgrid sends Codex CLI identity headers and replays the full conversation history on every turn. An opaque key derived from `sessionKey` supplies prompt-cache affinity without retaining provider threads.
- **Anthropic** — Claude Code in `stream-json` mode. Qgrid spawns a fresh, isolated process per request and replays the full conversation history, so multi-turn works without persistent sessions.
- **Grok (xAI)** — Direct requests with one xAI subscription OAuth token: the Grok chat proxy (`cli-chat-proxy.grok.com`) for text, and `api.x.ai` for images, video, speech-to-text, and text-to-speech. Qgrid replays the conversation history itself.
- **Antigravity** — Runs the signed-in `agy` CLI on the server host as one resident `agy acp` process per account `HOME` slot, routes across accounts by weight, and pins clean ACP sessions for multi-turn Gemini cache reuse.

As a result:

- **Tool Calling** — The AI SDK's `tools` option works as-is across all four providers. The server sends tools to OpenAI as native functions and emulates tool calls through structured output for the others, and the AI SDK manages tool execution.
- **Multi-step Agent Loop** — `stopWhen` and `maxSteps` automatically repeat tool-call → tool execution → next turn. You can build agents on a subscription token.
- **Structured Output** — Request a JSON schema with `Output.object({ schema })`. OpenAI and Grok enforce it through constrained decoding; Anthropic and Antigravity deliver the caller's original schema as prompt guidance in plain text mode (no `--json-schema` scoring or hidden retries), strip code fences, and rely on validation in the consumer's zod. Non-conforming output fails honestly instead of returning broken JSON.
- **Prompt Caching** — Pass a `sessionKey` to derive stable, opaque prompt-cache affinity on OpenAI and Grok while Qgrid replays the full history on every request, or to pin and resume the ACP session on Antigravity.
- **Streaming** — Real-time text streaming over SSE via the [Sonamu Framework](https://github.com/cartanova-ai/sonamu).

---

## Why Qgrid?

- **Zero API key cost** — Reuse the OpenAI, Anthropic, xAI, and Antigravity subscriptions you already pay for. No separate pay-as-you-go API key required.
- **Tool Calling + Agent Loop** — Run tool calls and multi-step agent loops on a subscription token. Not just a plain text proxy.
- **AI SDK compatible** — Swap a single `model` line in your existing code. `generateText`, `streamText`, structured output, and tool calls all work.
  ```ts
  model: qgrid("openai/gpt-6-luna")  // just change this
  ```
- **Pool N subscriptions** — Combine teammates' subscription accounts for parallel processing. Smooth weighted routing distributes requests across tokens, while per-token quota thresholds exclude overloaded tokens.
- **Request Log dashboard** — Inspect token usage, cost, cache hits, TTFT, tool-call traces, and reasoning for every request in real time through a web UI.
- **Image generation** — Use AI SDK `generateImage` with `qgrid.image()` for direct subscription-backed generation and editing. Dashboard chat offers an image tool automatically and uses the same Images endpoints for ordinary and transparent output.
- **Video and voice** — Grok video with `experimental_generateVideo`; speech-to-text and text-to-speech on Grok and OpenAI with `transcribe` and `generateSpeech`; GPT-Live voice conversations over WebRTC.
- **Decisions** — AI SDK `experimental_decide` on OpenAI Decisions (`gpt-6-luna`): choices, scores, and true/false probabilities without generating text.
- **OpenAI + Anthropic + Grok + Antigravity** — Register subscription accounts for all four. One-click OAuth login for OpenAI, Anthropic, and Grok, plus dashboard or terminal `agy` Google sign-in for Antigravity.

---

## Quick Start

### 1. Run the server

```bash
npm i -g @cartanova/qgrid-cli
```

Qgrid requires PostgreSQL to store OAuth tokens and request logs. If you already have a reachable PostgreSQL, connect to it directly; otherwise you can spin one up with Docker:

```bash
docker run --name qgrid-postgres \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=qgrid \
  -p 5432:5432 \
  -d postgres:18

qgrid --db postgres://postgres:postgres@localhost:5432/qgrid
```

Open the dashboard at `http://localhost:44900` → register tokens (OAuth login).

> All authentication follows each provider's OAuth flow.
> PostgreSQL is required to persist the token received on successful login (**postgres:18**).

### 2. Install the SDK

```bash
pnpm add @cartanova/qgrid-ai-sdk
```

### 3. Change a single line of code

```diff
 import { generateText } from "ai";
-import { openai } from "@ai-sdk/openai";
+import { qgrid } from "@cartanova/qgrid-ai-sdk";

 const { text } = await generateText({
-  model: openai("gpt-6-luna"),
+  model: qgrid("openai/gpt-6-luna"),
   prompt: "What's the weather in Seoul?",
 });
```

Your existing AI SDK code stays the same. Change only `model` and requests go through the Qgrid server using your subscription token.

### 4. (Optional) Add the logger to another provider

If you're already using the google/openai provider directly, **add one line** to see logs in the dashboard:

```diff
+import { createQgridLogger } from "@cartanova/qgrid-ai-sdk";

 const { text } = await generateText({
   model: google("gemini-3-flash"),
   prompt: "A complex question",
+  telemetry: createQgridLogger({ serverUrl: "http://localhost:44900" }),
 });
```

---

## Architecture

- **OpenAI** — Calls `https://chatgpt.com/backend-api/codex/responses` directly. The default `QGRID_OPENAI_TRANSPORT=websocket` mode scheme-swaps that URL to `wss` and reuses a connection for sequential requests with the same prompt-cache affinity. Requests without cache affinity use one connection each. `QGRID_OPENAI_TRANSPORT=https` remains available but does not preserve prompt-cache connection affinity. Qgrid does not replay ambiguous requests. Only a definitively rejected 401 handshake may refresh credentials and reconnect once. Requests run uncapped; new work uses smooth weighted routing across eligible tokens. Invalid selector values fail during dispatcher configuration.
- **Anthropic** — Spawns a fresh, isolated Claude Code process per request (`stream-json` in/out) with per-token config isolation. Conversation history is replayed each turn; OAuth tokens are refreshed automatically.
- **Grok** — Calls the xAI subscription endpoints directly with smooth weighted routing across tokens. `QGRID_GROK_MAX_INFLIGHT_PER_TOKEN` optionally caps concurrent requests per token.
- **Antigravity** — Keeps one resident `agy acp` process per account `HOME` slot (`QGRID_ANTIGRAVITY_HOME_DIR`) with smooth weighted routing across accounts. Qgrid stores only the slot path and never stores Antigravity OAuth tokens.
- **Other OpenAI APIs** — Realtime voice, GPT-Live, and Decisions share the OpenAI token pool (selection, quota gate, OAuth refresh) with the Responses route. Decisions calls the public `api.openai.com/v1/decisions` endpoint with the subscription token.
- **Quota threshold** — Each token has a utilization threshold (default 80%). Tokens over the threshold are excluded from routing until their rolling window recovers.
- **Request Log** — Records each request's generate steps, tool-call steps, reasoning, token usage, cache metrics, TTFT, and cost in the DB. View them in the dashboard.

> **Private backend notice:** The OpenAI route uses ChatGPT's private Codex backend rather than a documented public API. Its URL, request fields, identity-header requirements, SSE events, quota response, and availability may change without notice. This migration is covered by mocked protocol and transport tests; it is not a claim of verification against a live provider account.

---

## SDK Usage

For detailed usage, see the [`@cartanova/qgrid-ai-sdk` README](./packages/ai-sdk/README.md).

### Text generation

```typescript
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  instructions: "You are an academic paper summarizer.",
  prompt: paperText,
});
```

### Structured Output

```typescript
const { output } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  prompt: paperText,
  output: Output.object({
    schema: z.object({
      title: z.string(),
      authors: z.array(z.string()),
      keyFindings: z.array(z.string()),
    }),
  }),
});
```

### Streaming

```typescript
const { textStream } = streamText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "Explain the benefits of TypeScript",
});

for await (const chunk of textStream) {
  process.stdout.write(chunk);
}
```

### Tool Calling

```typescript
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "What's the weather in Seoul?",
  tools: {
    getWeather: tool({
      description: "Get the current weather for a city",
      inputSchema: z.object({ city: z.string() }),
      execute: async ({ city }) => ({ temperature: 22, condition: "sunny" }),
    }),
  },
  stopWhen: isStepCount(3),
});
```

### Prompt caching (sessionKey)

```typescript
// Replay full history with stable opaque prompt-cache affinity (OpenAI)
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: nextTurn,
  providerOptions: { qgrid: { sessionKey: "chat-room-42" } },
});
```

### Image generation

```typescript
import { generateImage } from "ai";
import { qgrid, type QgridImageProviderOptions } from "@cartanova/qgrid-ai-sdk";

// Calls the subscription Images endpoint directly, without a chat model
const { image, usage, providerMetadata } = await generateImage({
  model: qgrid.image("openai/gpt-image-2"),
  prompt: "An illustration of a whale flying through space",
  providerOptions: {
    qgrid: { background: "opaque" } satisfies QgridImageProviderOptions,
  },
});

image.uint8Array; // Returned PNG bytes
usage.inputTokens; // Image-model usage
providerMetadata.qgrid?.images[0]; // requestLogId, generation settings and detailed usage
```

The model ID is Codex's request identifier, not proof of the serving image-model version. Standard top-level `size` and flat `providerOptions.qgrid.quality` are hints, not exact-output guarantees. Describe the desired ratio in the prompt and read observed settings from `providerMetadata.qgrid.images[].generation`; qgrid does not resize output. Image usage is priced separately with public API rates, without a chat-driver cost. See the [SDK image contract](packages/ai-sdk/README.md#image-generation) for options, limitations, and the estimate fallback when usage is absent.

Reference editing uses the standard image prompt:

```typescript
const { image } = await generateImage({
  model: qgrid.image("openai/gpt-image-2"),
  prompt: {
    text: "Use this image as a style reference and create a poster",
    images: [referenceImageBytes],
  },
});
```

Up to five PNG/JPEG/WebP references are supported. Compress or resize large inline photos before sending them; oversized inputs are rejected. `generateText` has no image-generation options and does not support general vision. Dashboard `qgrid_chat` retains its separate automatic image routing.

### Decisions

```typescript
import { experimental_decide as decide } from "ai";

// Probabilities instead of text: no output tokens are charged
const { answers } = await decide({
  model: qgrid.decision("openai/gpt-6-luna"),
  state: "I was charged twice for my order. Please refund it!",
  questions: {
    department: {
      type: "choice",
      instructions: "Which team should handle this?",
      criteria: { billing: "Payments and refunds", other: "Anything else" },
    },
    refund: { type: "boolean", instructions: "The customer asks for money back." },
  },
});

answers.department.choice; // "billing"
answers.refund.probability; // 0.99
```

AI SDK marks `experimental_decide` experimental. See the [SDK Decisions section](packages/ai-sdk/README.md#decisions-openai-experimental) for question types, limits, and options.

### Grok, video, and voice

`grok/*` text models, Grok images and video, speech-to-text and text-to-speech on Grok and OpenAI, and GPT-Live conversations use the matching AI SDK functions with `qgrid.image()`, `qgrid.video()`, `qgrid.transcription()`, `qgrid.speech()`, and `qgrid.realtime()`. See [Using Grok](packages/ai-sdk/README.md#using-grok) in the SDK README.

---

## CLI

```bash
npm i -g @cartanova/qgrid-cli

qgrid --db postgres://user:password@host:port/dbname
qgrid --db postgres://... -p 3000  # specify port
```

Installing the CLI also syncs the qgrid agent skill for coding agents — into `~/.codex/skills/qgrid` and `~/.claude/skills/qgrid` on a global install, or into the project's `.agents/skills` and `.claude/skills` on a project install. See the [`@cartanova/qgrid-cli` README](./packages/cli/README.md) for details.

You can configure the DB with environment variables:

```bash
export QGRID_DB_HOST=dev.example.com
export QGRID_DB_PORT=5432
export QGRID_DB_USER=postgres
export QGRID_DB_PASSWORD=postgres
export QGRID_DB_NAME=qgrid
qgrid
```

The CLI translates the public `QGRID_DB_*` settings into Sonamu's internal
`SONAMU_DB_*` variables. Only source deployments that run `packages/api`
without the CLI use `SONAMU_DB_*` directly. Use `NODE_ENV=staging` for a remote
non-production environment such as dev0 and `NODE_ENV=production` for
production. The profile does not create a database; `QGRID_DB_NAME` selects the
database explicitly.

---

## Team usage (shared DB)

When teammates point at the same PostgreSQL, they share the token pool:

```bash
# On each teammate's machine
qgrid --db postgres://user:pw@dev.example.com:5432/qgrid

# In each teammate's project
QGRID_URL=http://localhost:44900
QGRID_PROJECT_NAME=my-service   # labels request logs per project
```

In the dashboard you can filter the whole team's request logs by project — set `QGRID_PROJECT_NAME` in each project so workloads stay distinguishable as traffic grows.

With server and AI SDK 2.10.0+, `generateText` returns the request-log ID at `result.finalStep.providerMetadata?.qgrid?.requestLogId`. For `streamText`, consume the stream and read `(await result.finalStep).providerMetadata?.qgrid?.requestLogId`. Raw query responses and stream `done` events expose top-level `requestLogId`. Logging-disabled requests omit the field.

---

## Supported models

| Provider | Models |
|---|---|
| OpenAI | `openai/gpt-6.3-astra`, `openai/gpt-6.2-astra`, `openai/gpt-6.2-sol`, `openai/gpt-6-astra`, `openai/gpt-6.1-sol`, `openai/gpt-6.1-terra`, `openai/gpt-6-sol`, `openai/gpt-6-luna`, `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, `openai/gpt-5.6-luna` |
| Anthropic | `anthropic/claude-fable-5-2`, `anthropic/claude-fable-5-1`, `anthropic/claude-fable-5`, `anthropic/claude-opus-5-6`, `anthropic/claude-opus-5-5`, `anthropic/claude-opus-5`, `anthropic/claude-sonnet-5-6`, `anthropic/claude-sonnet-5-5`, `anthropic/claude-sonnet-5`, `anthropic/claude-haiku-5-5`, `anthropic/claude-opus-4-8`, `anthropic/claude-opus-4-7`, `anthropic/claude-opus-4-6`, `anthropic/claude-opus-4-5`, `anthropic/claude-sonnet-4-6`, `anthropic/claude-haiku-4-5` |
| Grok | `grok/grok-4.7`, `grok/grok-4.7-build-fast`, `grok/grok-4.6`, `grok/grok-4.5` (other `grok/<id>` values are forwarded unchanged) |
| Antigravity | `antigravity/gemini-helium`, `antigravity/gemini-4-hydrogen`, `antigravity/gemini-4-neon`, `antigravity/gemini-4-carbon` (runs the server's signed-in `agy` CLI as a resident ACP process per account; several accounts are routed by weight. Helium and Hydrogen are on every plan, while Neon and Carbon need a Pro or higher Antigravity plan, and an account without the model answers 400. Enterprise-only models are not listed) |

> The table lists the text models the server serves. SDK 3.3.0 removed the retired ids the subscription routes no longer serve (`openai/gpt-5.5`, `openai/gpt-5.4`, `openai/gpt-5.4-mini`, `openai/gpt-5.3-codex`, `openai/gpt-5.3-codex-spark`, `openai/gpt-5.2`, `anthropic/claude-sonnet-4-5`, `anthropic/claude-sonnet-4`, `anthropic/claude-opus-4-1`, `anthropic/claude-opus-4`, `anthropic/claude-sonnet-4-7`).

Other model types use their own factories:

| Use | Factory | Models |
|---|---|---|
| Images | `qgrid.image()` | `openai/gpt-image-2`, `grok/grok-imagine-image`, `grok/grok-imagine-image-2.0`, `antigravity/nano-banana` |
| Video | `qgrid.video()` | `grok/grok-imagine-video`, `grok/grok-imagine-video-1.5`, `grok/grok-imagine-video-1.5-lite` |
| Speech-to-text | `qgrid.transcription()` | `grok/grok-voice-transcribe-2.0`, `openai/gpt-transcribe` (recommended), and the other OpenAI ids in the SDK README |
| Text-to-speech | `qgrid.speech()` | `grok/grok-tts`, `openai/gpt-realtime-2.1-mini`, `openai/gpt-realtime-2.1` |
| Live voice | `qgrid.realtime()` | `openai/gpt-live-1` |
| Decisions | `qgrid.decision()` | `openai/gpt-6-luna` |
| Streaming speech-to-text | WebSocket `/api/qgrid/transcribeStream` (no SDK factory yet) | `openai/gpt-live-transcribe` (default) |

> Streaming speech-to-text keeps one OpenAI realtime transcription session open for the whole stream. Messages are Sonamu envelopes `{"event": ..., "data": ...}`. Send `start` (`sampleRate` 16000 or 24000, optional `model`, `language`, `prompt`, `tokenName`, `projectName`, `logger`), then `audio` frames (`{pcm}`: base64 mono PCM16, about 100 ms each), optionally `commit` to end a segment, and `stop` to finish. The server answers `ready`, `delta` (text appended to the segment being spoken), `segment` (a finished segment with `startMs`/`endMs` in stream audio time), `error` (`fatal` ends the stream), and `done`. It ends a segment at a 0.6 s pause after 1.5 s of speech, at any 2 s pause, or every 20 s, and drops audio that stays quiet for 1 s; `startMs` is where speech starts and segment ids are opaque. Two streams on one token ran at once (2026-11-18). `gpt-live-transcribe` streams the first text about 1.3 s after speech starts; in one probe (2026-11-18) it did not apply `prompt` spelling, so use `qgrid.transcription("openai/gpt-transcribe")` on the recording for the final transcript. One request log row covers the stream; streams end at 2 hours.

> `claude-fable-5-2`, `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5`, `claude-sonnet-4-6`, `claude-opus-4-6`, and `claude-opus-4-8` automatically run with a 1M-token context window. Omitting thinking preserves the adaptive defaults of Fable 5.2/5.1/5, Opus 5.6/5.5/5, Sonnet 5.6/5.5, and Haiku 5.5; `effort` controls depth. `providerOptions.qgrid.thinking: false` ignores effort and disables pre-answer thinking on supported models. Unsupported or unverified models return errors; update SDK and server together. Off for Haiku 5.5 and Sonnet 5.5 requires Claude Code 2.1.295 or newer; Sonnet may retain thinking between tools. Opus 5.6 and Sonnet 5.6 always think and reject `thinking: false`. Claude Code 2.1.354 or newer is recommended for requests over 200K tokens. See [supported models and runtime limits](packages/ai-sdk/README.md#provider-options). Fable 5.2 (released 2026-11-09) costs $8/$40 per 1M tokens with cache reads at $0.20 (0.025x). Fable 5.1 shares Fable 5's $10/$50 per-1M-token pricing but bills cache reads at $0.25 instead of $1. Opus 5.6 and Sonnet 5.6 (released 2026-12-21) cost the same as Opus 5.5 and Sonnet 5.5. Opus 5.5 (released 2026-09-22) costs $4/$20 per 1M tokens with cache reads at $0.20 (0.05x); Opus 5 stays at $5/$25. Sonnet 5.5 (released 2026-09-28) keeps Sonnet 5's $2/$10; its cache reads were halved to $0.10 (0.05x) on 2026-10-07. Haiku 5.5 (released 2026-10-07) is priced by prompt length: $0.10/$0.50 per 1M tokens with cache reads at $0.01 for prompts up to 100K tokens, and 5x those rates ($0.50/$2.50, cache reads $0.05) applied to the whole request once the prompt exceeds 100K tokens.

### GPT-6 specifications

| Model | Context (Codex catalog) | Max output (public API) | Input / cached input / cache write / output per 1M tokens |
|---|---:|---:|---:|
| `openai/gpt-6.3-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6-astra` | 272K | 128K | $10 / $1 / $12.50 / $50 |
| `openai/gpt-6.1-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6.1-terra` | 500K | 128K | $1 / $0.05 / $1.25 / $5 |
| `openai/gpt-6-sol` | 272K | 128K | $2 / $0.20 / $2.50 / $10 |
| `openai/gpt-6-luna` | 272K | 128K | $0.10 / $0.01 / $0.125 / $0.50 |

The Codex catalog fetched on 2026-09-23 advertises a 272K context window for Astra, Sol, and Luna. Astra and Sol support reasoning effort through `ultra`; Luna supports it through `max`. The backend default is `medium` for all three, while qgrid's SDK defaults to `low`; select an effort explicitly to override it. The public API model pages for [Astra](https://developers.openai.com/api/docs/models/gpt-6-astra), [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol), and [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) separately list a 1.05M context window, 922K maximum input, 128K maximum output, and reasoning effort through `max` (no `ultra`). Those public limits do not establish the subscription route's limits. [Standard API pricing](https://developers.openai.com/api/docs/pricing) is used for qgrid's cost estimate: cache writes cost 1.25x the uncached input rate, and input over 272K tokens applies 2x input/cache and 1.5x output rates to the full request. GPT-6 Sol and Luna (released 2026-09-22) are priced at half of GPT-5.6 Sol and Luna; existing model prices were re-verified on 2026-09-23 and did not change. [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) (released 2026-09-29) keeps GPT-6 Sol's prices except cached input at $0.10; the Codex catalog fetched on 2026-09-30 lists a 272K context window, effort through `ultra`, and a `low` backend default, and a live generation through qgrid's request shape succeeded the same day. [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) (released 2026-10-26) costs exactly half of GPT-6.1 Sol ($1 / $0.05 / $1.25 / $5) with the same 272K multipliers; the Codex catalog fetched on 2026-10-27 lists a 500K context window, effort through `ultra`, and a `low` backend default, and live generation, structured output, and thinking off succeeded through qgrid the same day. The same catalog now lists a 500K context window for GPT-6.1 Sol as well. `openai/gpt-5.5` is retired from the Codex/ChatGPT route (announced for 2026-10-14; a live request on 2026-11-13 was rejected for ChatGPT accounts) and is not in qgrid's served list; use `openai/gpt-6.1-sol` or `openai/gpt-6-luna`.

[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra) and [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) were released on 2026-11-17. Astra costs 20% less than GPT-6 Astra on input, output, and cache writes, with cached input at $0.40; Sol keeps GPT-6.1 Sol's prices. Both use the same 272K long-context multipliers and the 2x Fast rate. The Codex catalog fetched on 2026-11-18 lists a 272K context window for Astra and 500K for Sol, effort through `ultra`, and a `low` backend default. On 2026-11-18, `low`, `ultra`, and structured output succeeded for both through a local qgrid server. Thinking off is unverified for both; the public model pages state that the API rejects effort `none`.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) has the same Standard, long-context, and 2x Fast prices as GPT-6.2 Astra; it has no Ultrafast tier. The Codex catalog fetched on 2026-12-12 with client 0.177.3 lists a 272K context window, effort through `ultra` plus a `persistent` mode, and a `medium` backend default; a fetch the same day with client 0.176.0 omitted the model. qgrid accepts effort through `ultra` and does not support `persistent`: it is not an effort level but a 24-hour deadline mode that sends `reasoning.experimental.persistent` with the hosted `clock` tool and no effort. The public model page lists 1.05M context, 922K maximum input, 128K maximum output, and text, image, and audio input; qgrid forwards only text and image parts. On 2026-12-12, `low`, `ultra`, structured output, and SDK streaming succeeded through a local qgrid server with qgrid's pinned `codex_cli_rs/0.147.0` headers; thinking off was not probed.

### GPT-5.6 specifications

| Model | Context (Codex catalog) | Max output (public API) | Input / cached input / cache write / output per 1M tokens |
|---|---:|---:|---:|
| `openai/gpt-5.6-sol` | 272K | 128K | $5 / $0.50 / $6.25 / $30 |
| `openai/gpt-5.6-terra` | 272K | 128K | $2 / $0.20 / $2.50 / $12 |
| `openai/gpt-5.6-luna` | 272K | 128K | $0.20 / $0.02 / $0.25 / $1.20 |

The Codex catalog fetched on 2026-09-07 advertises a 272K context window for all three models. Sol and Terra support reasoning effort through `ultra`; Luna supports it through `max`. Backend defaults are `low` for Sol and `medium` for Terra and Luna, while qgrid's SDK defaults to `low` for all three. The public API model pages for [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol), [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra), and [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna) separately list 1.05M context, 922K maximum input, and 128K maximum output; these do not establish the subscription route's limits.

Qgrid uses [Standard API pricing](https://developers.openai.com/api/docs/pricing) for cost estimates. Sol's promotional pricing ($4 / $0.40 / $5 / $20) ended on 2026-11-30; the table shows the rate listed on the pricing page on 2026-12-12. Input over 272K tokens applies 2x input/cache and 1.5x output rates to the full request. Cache writes cost 1.25x the uncached input rate.

---

## Environment variables

| Variable | Description | Default |
|---|---|---|
| `QGRID_URL` | Qgrid server address (SDK) | `http://localhost:44900` |
| `QGRID_PROJECT_NAME` | Request log project name (SDK/logger). Enables per-project filtering in the dashboard | (empty) |
| `HOST` | Server listen host. A non-loopback value exposes the dashboard and admin APIs | `localhost` |
| `NODE_ENV` | Sonamu runtime profile: `development`, `test`, `staging`, or `production`. Use `staging` for remote non-production API deployments | `development` for direct API; `production` for CLI |
| `QGRID_DB_HOST` | PostgreSQL host (CLI) | `localhost` |
| `QGRID_DB_PORT` | PostgreSQL port (CLI) | `5432` |
| `QGRID_DB_USER` | PostgreSQL user (CLI) | `postgres` |
| `QGRID_DB_PASSWORD` | PostgreSQL password (CLI) | `postgres` |
| `QGRID_DB_NAME` | Database name (CLI) | `qgrid` |
| `QGRID_OPENAI_TRANSPORT` | OpenAI Responses transport: `websocket` or `https` | `websocket` |
| `QGRID_GROK_MAX_INFLIGHT_PER_TOKEN` | Cap on concurrent Grok requests per token. Unset means uncapped | — |
| `QGRID_ANTIGRAVITY_HOME_DIR` | Base directory for per-account Antigravity `HOME` slots. Unset uses only the host `antigravity/local` login | (none) |
| `QGRID_ALIGNER_MODEL` | Path to the speech aligner model (see the CLI README) | `~/.cache/qgrid/models/mms-300m-fa-int8.onnx` |
| `SLACK_BOT_TOKEN` | Slack bot token for token-expiry notifications. Unset disables notifications | — |
| `SLACK_CHANNEL_ID` | Slack channel that receives those notifications | — |
| `SLACK_EXPIRY_REMINDER_INTERVAL_MINUTES` | Minutes between repeats of the session-expiry alert. Unset or 0 disables | — |
| `SLACK_USER_MAP` | `tokenName:SlackUserId` pairs; mapped tokens are mentioned by owner | — |

> Qgrid does not add a separate authentication guard to dashboard APIs. Keep `HOST` on loopback unless access is protected by a trusted network or reverse proxy. A public bind exposes every admin endpoint, including the Monit tab's server log feed.
>
> When running `packages/api` directly, set the same values with Sonamu's native `SONAMU_DB_*` variables.

---

## Package structure

```
packages/
├── ai-sdk/  ← @cartanova/qgrid-ai-sdk (AI SDK 7 provider + logger)
├── api/     ← Sonamu server (QgridDispatcher, Request Log, OAuth)
├── web/     ← Dashboard React app (TanStack Router + Query)
└── cli/     ← @cartanova/qgrid-cli (bundles the server)
```

---

## Prerequisites

- Node.js >= 22
- PostgreSQL
- Docker (if running PostgreSQL locally as a container)
- [Claude Code](https://www.anthropic.com/claude-code) (for Anthropic models)
- [Antigravity CLI (`agy`)](https://antigravity.google/docs/cli) (for Antigravity models)

---

## Notes

- **OpenAI models**: use the direct private Codex Responses backend. Sampling parameters like `temperature` and `maxOutputTokens` are not supported by this route.
- **Anthropic models**: Claude Code based. Requires OAuth login. Tool calling and object structured output are supported; OpenAI-style `sessionKey` cache affinity does not apply because every request runs in a fresh process.
- **Grok models**: xAI subscription based. Options follow the `@ai-sdk/xai` names under `providerOptions.xai`; token names carry the `grok/` prefix.
- **Antigravity models**: resident `agy acp` runtime. Text input only; rejects `thinking: false`, image generation, and web search.
- **Structured output on Anthropic and Antigravity**: unlike codex (constrained decoding), the Anthropic and Antigravity routes have no enforcement mechanism. Qgrid renders the caller's original schema — and the tool envelope contract when tools are present — as text at the end of the system prompt, runs the CLI in plain text mode, and strips code fences from the reply. The response is JSON text guided by the schema, not server-validated JSON: **validate it with your own schema (the AI SDK's `Output.object` zod does this automatically)**. Non-conforming output surfaces as an explicit validation failure on your side instead of hidden CLI retries.
- **Positional tuples (OpenAI)**: OpenAI normalizes and enforces positional tuple constraints in supported positive schema positions. Tuples in negative, conditional, or otherwise non-normalizable positions fail with HTTP 400 instead of being rewritten with changed semantics. References from those positions are rejected for the same reason; definitions are normalized globally. Tuple nodes must explicitly use `type: "array"`; nullable tuples use `anyOf`. The Anthropic and Antigravity routes deliver the schema as prompt text without rewriting, so these restrictions do not apply there.
- **Schema references (OpenAI)**: structured schemas accept only local root-relative JSON Pointer `$ref` values targeting the document root or a chain of `$defs`/`definitions` entry roots. References into properties, tuple internals, conditionals, or literal values fail with HTTP 400 because normalization can move or rewrite those targets. Resource IDs, anchors, external refs, dynamic refs, and recursive refs are also rejected. The Anthropic and Antigravity routes pass the schema through verbatim, so any `$ref` form the model can read is accepted.
- **Schema budget**: output/tool schema serialization, tool names, descriptions, JSON escaping, and composition framing share one aggregate 512 KiB UTF-8 budget.
- **Quota management**: Subscription rate limits apply (5-hour / 7-day rolling window). Each token has a quota threshold (default 80%) that excludes it from routing when exceeded; tokens can also be disabled manually in the dashboard.
