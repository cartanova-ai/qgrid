# @cartanova/qgrid-ai-sdk

**English** · [한국어](./README.ko.md)

AI SDK 7 custom provider for [qgrid](https://github.com/cartanova-ai/Qgrid), implementing the `LanguageModelV3` / `ImageModelV3` specification that AI SDK 7 accepts.

**Without changing your existing AI SDK code, swap a single `model` line to get subscription-token pooling across N tokens + the request log dashboard.**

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

If you already use another provider (google, openai, ...) directly, add **a single logger line** to see every agent step (generate, tool-call, reasoning) in the qgrid dashboard.

```diff
 const { text } = await generateText({
   model: google("gemini-3-flash"),
   prompt: "A complex question",
+  telemetry: createQgridLogger({ serverUrl: "http://localhost:44900" }),
 });
```

## Install

```bash
pnpm add @cartanova/qgrid-ai-sdk
```

Peer dependencies: `ai@^7.0.148`, `@ai-sdk/provider@^4.0.31`

## Quick start

```typescript
import { generateText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "What's the weather in Seoul?",
});
```

A qgrid server (`http://localhost:44900`) must be running.

The OpenAI server route calls the private ChatGPT Codex Responses backend directly over HTTPS/SSE. That backend is undocumented and may change without notice; qgrid's mocked protocol tests are not live-provider verification.

## Usage
>
> Before you start: all client-side usage is identical to the [AI SDK](https://ai-sdk.dev/docs/ai-sdk-core).

### Text generation

```typescript
import { generateText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  instructions: "You are an academic paper summarizer.",
  prompt: paperText,
});
```

### Structured Output
>
> See the [AI SDK structured output guide](https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data)

```typescript
import { generateText, Output } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";
import { z } from "zod";

const { output } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  instructions: "Extract the paper metadata.",
  prompt: paperText,
  output: Output.object({
    schema: z.object({
      title: z.string(),
      authors: z.array(z.string()),
      keyFindings: z.array(z.string()),
    }),
  }),
});

console.log(output.title, output.authors);
```

Schemas with a top-level `object` are forwarded to the server. If the top level is not an
`object` (e.g. array), the AI SDK falls back to client-side parsing and a warning is logged.

> **Note for Anthropic and Antigravity models:** enforcement differs by provider. OpenAI/codex constrains
> decoding to the schema, so non-conforming output is rare. The Anthropic and Antigravity routes have no
> enforcement mechanism: qgrid delivers your original schema as prompt guidance at the end of
> the system prompt, the CLI generates plain text, and the server only strips code fences.
> The reply is schema-guided JSON text, **not server-validated JSON** — validation happens in
> this SDK via your zod schema (`Output.object` does this automatically), and a non-conforming
> reply surfaces as an explicit validation error on your side instead of hidden server retries.
> Raw HTTP consumers calling the qgrid API without this SDK must validate the response
> themselves.

### Streaming

```typescript
import { streamText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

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
import { generateText, isStepCount, tool } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";
import { z } from "zod";

const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "What's the weather in Seoul?",
  tools: {
    getWeather: tool({
      description: "Get the current weather for a city",
      inputSchema: z.object({ city: z.string() }),
      execute: async ({ city }) => {
        return { temperature: 22, condition: "sunny" };
      },
    }),
  },
  stopWhen: isStepCount(3),
});
```

Tool calls work through the qgrid server's structured output emulation.
The AI SDK manages tool execution; qgrid handles only each turn's LLM call.
Executable tools require a bounded `stopWhen` so the AI SDK continues after a
tool-call step and asks the model for the final response.

Tools can be combined with `Output.object`:

```typescript
import { generateText, Output, isStepCount, tool } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";
import { z } from "zod";

const { output } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  prompt: "Look up Seoul's weather and return a forecast.",
  tools: {
    getWeather: tool({
      description: "Get the current weather for a city",
      inputSchema: z.object({ city: z.string() }),
      execute: async ({ city }) => ({ city, temperature: 22 }),
    }),
  },
  stopWhen: isStepCount(3),
  output: Output.object({
    schema: z.object({
      city: z.string(),
      summary: z.string(),
    }),
  }),
});
```

qgrid 2.5.4 constrains every model turn with a composed action envelope. Tool-call
turns remain AI SDK tool calls, while the final `answer` is constrained by the
user schema and returned as `output`. Keep a bounded `stopWhen`; otherwise AI SDK
stops after its default first step and cannot produce the final structured output.
This requires both qgrid server 2.5.4 and `@cartanova/qgrid-ai-sdk` 2.5.4.

AI SDK `toolChoice` is supported on every language model. `required` and
`{ type: "tool", toolName }` need an upgraded qgrid server; older servers ignore
them. `anthropic/` and `antigravity/` models get `required` as prompt text, so a
reply without a tool call fails the request instead of being returned as text.

### Provider Options

All qgrid-specific options go under the `providerOptions.qgrid` namespace. (Not `providerOptions.openai`.)
AI SDK types the outer `providerOptions` as a generic JSON record, so apply the exported
`QgridProviderOptions` type to the nested `qgrid` value with `satisfies`. This preserves
literal inference and catches misspelled or invalid qgrid options at compile time.

```typescript
import { generateText } from "ai";
import { qgrid, type QgridProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  prompt: "Analyze this complex problem",
  providerOptions: {
    qgrid: {
      effort: "high",
      reasoningSummary: "concise",
      verbosity: "medium",
    } satisfies QgridProviderOptions,
  },
});
```

| Option | Values | Applies to | Description |
| --- | --- | --- | --- |
| `tokenName` | provider-prefixed token name | both providers | Strictly targets one active token, such as `anthropic/yds`. The prefix must match the model provider; empty, missing, inactive, or over-threshold targets fail without fallback |
| `logger` | `boolean` | both providers | qgrid request logging. Defaults to `true`; `false` disables request-log persistence for this generation without disabling client tools or multi-step continuation |
| `sessionKey` | `string` | OpenAI, Grok (Grok also accepts `providerOptions.xai.promptCacheKey`), and Antigravity; not Anthropic | Multi-turn conversation identifier used to derive opaque prompt-cache affinity while replaying full history (see [below](#multi-turn-prompt-cache-sessionkey)) |
| `thinking` | `boolean` | Both providers | Omit to preserve existing model behavior. `true` enables thinking with effort; `false` ignores request effort and config `defaultEffort`. Unsupported models or runtimes return an error |
| `effort` | OpenAI: `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` \| `"ultra"` | OpenAI only (`QgridOpenAIProviderOptions`) | Reasoning depth on the ChatGPT-subscription Codex route. GPT-6/6.2/6.3 Astra, GPT-6/6.1/6.2 Sol, GPT-6.1 Terra, and GPT-5.6 Sol/Terra support effort through `"ultra"`, which qgrid sends to the backend as `"max"` (Codex's ultra adds sub-agent delegation that qgrid does not run); GPT-6 Luna and GPT-5.6 Luna support it through `"max"`; a value the model does not support is silently ignored by the server and the backend default applies. `"none"`/`"minimal"` are not public effort values; use `thinking: false` to disable thinking. GPT-6.3 Astra's Codex `persistent` mode is a 24-hour deadline mode, not an effort, and is not supported |
| `effort` | Anthropic: `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` | Anthropic only (`QgridAnthropicProviderOptions`) | Claude Code `--effort` levels. Values outside this set are silently ignored and qgrid's default (`"low"`) applies; per-model limits (for example no `"xhigh"` on Sonnet 4.6) are handled by Claude Code |
| `verbosity` | `"low"` \| `"medium"` \| `"high"` | OpenAI only | Response text verbosity |
| `reasoningSummary` | `"auto"` \| `"concise"` \| `"detailed"` \| `"none"` | OpenAI only | Reasoning summary output mode |
| `serviceTier` | `string` | OpenAI only | OpenAI/codex service tier |
| `timeoutMs` | positive integer, max `1_800_000` | Anthropic, Antigravity | Server-side CLI process timeout in milliseconds (Claude Code or agy). The SDK's non-stream HTTP budget is 60 seconds longer. Defaults to 240 seconds |
| `fallbackModels` | `string[]` | deprecated | Ignored compatibility field; emits an unsupported-option warning. Remove it from callers. Unrelated to Claude Code's Fable refusal fallback |

```typescript
await generateText({
  model: qgrid("anthropic/claude-fable-5"),
  prompt,
  providerOptions: {
    qgrid: { tokenName: "anthropic/yds" } satisfies QgridProviderOptions,
  },
});
```

`tokenName` works the same way with `streamText`.

```typescript
providerOptions: {
  qgrid: { thinking: false, effort: "high" } satisfies QgridProviderOptions,
}
```

`thinking: false` ignores `high` in this example and applies to generate, stream, and tool follow-up requests. `true` does not guarantee thinking tokens on every response. **Update the server and SDK together:** older servers may ignore the new field. Disabling support depends on the model and Claude Code runtime. Sonnet 5.5's `between_tools` mode disables pre-answer thinking but can retain thinking blocks between tools; off requests for Haiku 5.5 and Sonnet 5.5 require Claude Code 2.1.295 or newer.

Thinking-off policy snapshot (2026-10-10; Claude Code investigation baseline 2.1.295):

| Provider | Off-capable model IDs in the current policy |
| --- | --- |
| OpenAI | `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` |
| Anthropic | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-haiku-4-5`, `claude-sonnet-4-6`, `claude-sonnet-5`, `claude-opus-4-5`, `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5` |

Use the usual `openai/` or `anthropic/` prefix with these IDs. Explicitly rejected by the backend: `gpt-6-astra`, `gpt-6.1-sol`, `claude-fable-5`, `claude-fable-5-1`, `claude-opus-5-5`, `claude-opus-5-6`, and `claude-sonnet-5-6` (the last two checked on 2026-12-22). Native delivery for Haiku 5.5 and Sonnet 5.5 was verified with Claude Code 2.1.295. For their off requests, the server checks the CLI version and returns an input error if it is older than 2.1.295 or cannot be determined. Other model IDs are unverified for off; model-access failures do not prove mandatory thinking. These restrictions apply only to explicit false.

AI SDK's top-level `timeout` remains the overall client-side budget and is converted to an
`AbortSignal` before the custom provider runs. It does not expose the numeric timeout to qgrid.
Use `providerOptions.qgrid.timeoutMs` when the qgrid server's Claude Code process needs a different
limit. Anthropic `generateText` requests use a request-scoped Undici dispatcher without changing global process
state; its `headersTimeout` and `bodyTimeout` are set to `timeoutMs + 60_000`. For example, a
600-second server limit gets a 660-second HTTP transport budget, allowing the server's explicit
timeout response to arrive before the client transport gives up. A client abort or disconnected
non-streaming HTTP request also terminates the server-side provider execution.

### Multi-turn prompt cache (sessionKey)

For multi-turn conversations, pass a caller-side domain ID (game session ID, chat room ID, ...) as `sessionKey`. The SDK derives a model-scoped opaque affinity key; qgrid sends it as `prompt_cache_key` and replays the complete conversation history on every request. No provider thread or process session is retained.

```typescript
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: nextTurnPrompt,
  providerOptions: { qgrid: { sessionKey: "game-session-123" } },
});
```

- The SDK's internal affinity-coordinate entry expires after 10 minutes idle; deriving the same affinity key does not depend on that entry.
- Ignored for `anthropic/*` models; Claude Code uses its own prefix-cache behavior.
- On `antigravity/*` models the SDK returns the previous turn's coordinate, and the server keeps the
  `agy` session of that turn so Gemini's conversation cache is reused when the next turn continues
  it exactly. Any mismatch falls back to replaying the full history on a fresh session.

### Image Generation

Use standard AI SDK `generateImage` with `qgrid.image()` for image generation and reference
editing. This calls the Codex subscription Images endpoint directly, without an Astra/Luna
chat driver. Update the server and SDK together to versions supporting this interface.

`openai/gpt-image-2` is the Codex wire request identifier, not a guarantee of Images 2.0
serving weights. OpenAI announced Images 2.5 in Codex, but Flare/Sunburst selection is not
established on this subscription endpoint. When the response omits its model, metadata falls
back to the requested identifier; that fallback is not evidence of the serving version.

```typescript
import { generateImage } from "ai";
import { qgrid, type QgridImageProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { image, usage, providerMetadata } = await generateImage({
  model: qgrid.image("openai/gpt-image-2", { projectName: "deti" }),
  prompt: "Create a portrait poster",
  providerOptions: {
    qgrid: { background: "opaque" } satisfies QgridImageProviderOptions,
  },
});

image.uint8Array; // Returned PNG bytes
usage.inputTokens; // Image-model input tokens, not chat-model usage
providerMetadata.qgrid?.images[0]; // requestLogId and generation settings/detailed usage
```

Prefer `QGRID_PROJECT_NAME=deti` for the project-wide label. The image factory accepts
`serverUrl` and `projectName`. `providerOptions.qgrid` takes flat image options: `quality`,
`background`, `outputFormat: "png"`, `tokenName`, and `logger`. Standard `size` belongs at
the `generateImage` top level, not inside the provider options.

Reference editing uses the standard image prompt. Pass `Buffer`, `Uint8Array`, base64 image
data, or an HTTPS URL string in `images`. References select `/images/edits`; omitting them selects
`/images/generations`. Compress or resize large reference photos before sending them; oversized
inline image inputs are rejected before transport.

```typescript
const { image } = await generateImage({
  model: qgrid.image("openai/gpt-image-2"),
  prompt: { text: "Keep this character and create a poster", images: [referenceImageBytes] },
});
```

- Up to five PNG/JPEG/WebP references per request; output is PNG. Masks and JPEG/WebP output are unsupported.
- AI SDK splits `n` into one-image calls. Do not override `maxImagesPerCall` to bypass that backend limit.
- `size` and `quality` are hints: the subscription backend can choose different values. Read observed settings from metadata. `aspectRatio` and `seed` are unsupported and return AI SDK warnings; describe the desired ratio in the prompt.
- `usage` contains the image response's token usage. Detailed input categories are preserved under `providerMetadata.qgrid.images[]`. The server records an API-price estimate from this usage, or falls back to per-image pricing when usage is absent. There is no separate chat-driver cost.
- `logger: false` disables request logging only. Cancellation uses standard `abortSignal`.

For transparent output, set the flat option `background: "transparent"` and describe transparency
in the prompt. Remove green-screen or other background instructions and preserve the returned PNG
alpha when saving. Fully opaque, entirely empty, or invalid PNG results fail explicitly; qgrid does
not remove backgrounds or resize output. Apply any final crop/resize policy in the consuming app.

`generateText` and `streamText` use the language-model interface, which has no image-generation
options. Image input (image→text) works on `openai/`, `anthropic/` and `grok/` models: image parts in
user messages and tool results are sent to the model. `antigravity/` models and assistant-message images drop image parts and report an
`unsupported` warning in `result.warnings`. User-message files that are not images, such as PDFs, are
not sent either and report the same kind of warning. Use
`generateImage` references when the intended result is a generated or edited image. Dashboard
`qgrid_chat` registers an internal image tool by default: its chat model decides whether to
generate an image, writes a self-contained prompt, and selects up to five recent conversation
images for editing. The server calls subscription Images directly for ordinary and transparent
output, then combines separate chat and image usage estimates in the request log. Chat may
still return text only. No public SDK image-tool factory is required; automatic chat images
are PNG-only, like `generateImage`.

### Antigravity images (`antigravity/nano-banana`)

`qgrid.image("antigravity/nano-banana")` generates or edits one image per call with the image tool
of the Antigravity CLI (`agy`) on an Antigravity account registered in qgrid. `nano-banana` is
qgrid's name for it: agy does not let callers choose the image model or report which model drew the
image, so the account gets whatever image model Antigravity serves it.

```typescript
import { generateImage } from "ai";
import { qgrid, type QgridAntigravityImageProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { image } = await generateImage({
  model: qgrid.image("antigravity/nano-banana"),
  prompt: { text: "Make the apple green", images: [appleBytes] },
  aspectRatio: "16:9",
  providerOptions: {
    qgrid: { tokenName: "antigravity/main" } satisfies QgridAntigravityImageProviderOptions,
  },
});
```

- `aspectRatio` accepts `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16`, and `16:9`; other values fail
  before the request. agy chooses the size (about 1K: 1024×1024 at 1:1, 1344×756 at 16:9 in tests).
  `size` and `seed` return `unsupported` warnings, and masks fail. Ask for colors or fonts in the
  prompt.
- `providerOptions.qgrid.background: "transparent"` asks for a transparent PNG. agy has no setting
  for it, so the server adds one line to the prompt and then checks the returned image. If the image
  is not transparent, you still get it, with a warning and
  `providerMetadata.qgrid.images[].transparent: false`. Clear glass comes out opaque, and faint
  alpha can remain in the background, so trim with a threshold rather than `alpha > 0`.
- Up to five reference images, as bytes or data URLs. URLs fail because the server does not fetch
  them for agy.
- `n` greater than 1 runs one request per image.
- A Gemini model on the account (Gemini 4 Hydrogen, low effort) calls the tool and is told to pass
  the prompt unchanged. If it changed the prompt anyway, the tool's prompt is in
  `providerMetadata.qgrid.images[].revisedPrompt`.
- `providerMetadata.qgrid.images[].costUsd` is an estimate for comparison: the Nano Banana 3 Gemini
  API price for the output resolution ($0.0336 for a 1K image) plus the driver model's tokens. The
  request log records the two separately.
- `providerOptions.qgrid` takes `background`, `tokenName` (`antigravity/<name>`), and `logger`.
- When Google's image model is out of capacity, the request fails within a few seconds with HTTP 503.
  The account is fine; retry shortly.
- A request takes about 10 to 40 seconds, longer on an account's first image request while agy starts.

## Using Grok

qgrid routes `grok/*` models through an xAI subscription token (plans: Plus, Premium, Super, Ultra) registered in the qgrid
dashboard (Grok sign-in). Token names carry the `grok/` prefix, for example `grok/main`. Every
Grok model accepts the same factory config as the other models: `serverUrl` (default
`QGRID_URL`) and `projectName` (default `QGRID_PROJECT_NAME`). Update the server and SDK together.

| Factory | Model ids | AI SDK function |
| --- | --- | --- |
| `qgrid(id)` | `grok/grok-4.7` (default catalog model), `grok/grok-4.7-build-fast`, `grok/grok-4.6`, `grok/grok-4.5`, any other `grok/<id>` | `generateText`, `streamText` |
| `qgrid.image(id)` | `grok/grok-imagine-image`, `grok/grok-imagine-image-2.0` | `generateImage` |
| `qgrid.video(id)` | `grok/grok-imagine-video`, `grok/grok-imagine-video-1.5`, `grok/grok-imagine-video-1.5-lite` | `experimental_generateVideo` |
| `qgrid.transcription(id)` | `grok/grok-voice-transcribe-2.0`; OpenAI subscription: `openai/gpt-transcribe` (recommended), `openai/gpt-live-transcribe`, `openai/gpt-realtime-whisper`; `openai/gpt-4o-mini-transcribe`, `openai/gpt-4o-transcribe`, `openai/whisper-1` until OpenAI shuts them down on 2027-02-26 | `transcribe` |
| `qgrid.speech(id)` | `grok/grok-tts` (the id only labels the request log); OpenAI subscription: `openai/gpt-realtime-2.1-mini`, `openai/gpt-realtime-2.1` | `generateSpeech` |
| `qgrid.realtime(id)` (2.20.0+; browser: `createQgridRealtime` from `@cartanova/qgrid-ai-sdk/realtime`) | `openai/gpt-live-1` | `experimental_useRealtime` (experimental, WebRTC) |
| `qgrid.decision(id)` (2.22.0+) | `openai/gpt-6-luna` | `experimental_decide` (experimental) |

qgrid forwards a language-model id that is not in its catalog unchanged instead of rejecting it,
as it does for OpenAI; the subscription backend decides. It may serve a different model, so check
the response model in the request log (or the result's response metadata) to see which one ran.

Options use the `@ai-sdk/xai` names under `providerOptions.xai`, so code written for
`@ai-sdk/xai` keeps compiling. qgrid-only settings (`tokenName` with the `grok/` prefix, `logger`)
stay under `providerOptions.qgrid`. Malformed values throw before any request; well-formed
options qgrid cannot honor are dropped with an AI SDK `unsupported` warning.

### Grok text

```typescript
import { generateText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { text, finalStep } = await generateText({
  model: qgrid("grok/grok-4.7"),
  prompt: "Summarize this release note",
  providerOptions: { xai: { reasoningEffort: "high", promptCacheKey: "session-42" } },
});
finalStep.providerMetadata?.xai?.costInUsdTicks; // 1 tick = 1e-10 USD
```

Grok language models keep user image parts (https URLs or inline bytes) instead of dropping them.

| `providerOptions.xai` key | Language model handling |
| --- | --- |
| `promptCacheKey` | Faithful: the same cache-affinity handle as `providerOptions.qgrid.sessionKey` |
| `serviceTier` | Unsupported: the Grok subscription proxy's handling is unverified (a raw API request with it gets a 400) |
| `parallelToolCalls` | Unsupported: the Grok subscription proxy's handling is unverified (a raw API request with it gets a 400) |
| `reasoningEffort` | Transformed to qgrid `effort`, validated against the model's `low`/`medium`/`high`/`xhigh` set; `none` is unsupported because the route always reasons |
| `store` | Unsupported: qgrid always sends `store: false` |
| `previousResponseId` | Unsupported: qgrid replays conversation history itself |
| `include` | Unsupported: qgrid fixes the include list itself |
| `maxTurns` | Unsupported: qgrid does not run server-side agentic turns |
| `user`, `safetyIdentifier` | Unsupported: qgrid does not forward end-user identifiers |

### Grok media options

| Model | Faithful | Transformed | Unsupported (warning) |
| --- | --- | --- | --- |
| Image | `n` (up to 3 per call), `aspectRatio`, `xai.resolution` (`1k`/`1.5k`/`2k`), `xai.quality`, `xai.aspect_ratio` (used when `aspectRatio` is unset) | reference `images` become `referenceImages` (edit endpoint); `xai.output_format` becomes `outputFormat` and must be `png`, `jpeg`, or `webp` | `size`, `seed`, `mask`, `xai.sync_mode`, `xai.user` |
| Video | `duration` (integer 1-15), `aspectRatio`, `xai.resolution` (`480p`/`720p`/`1080p`), `xai.mode: "reference-to-video"` (the only supported mode; needs `xai.referenceImageUrls`), `xai.pollIntervalMs`, `xai.pollTimeoutMs` | `resolution` `WxH` is mapped as in `@ai-sdk/xai` (`1280x720` to `720p`); prompt `image` becomes the start frame; `xai.referenceImageUrls` (up to 5, not 7) become `referenceImages`; `xai.lastFrame` (qgrid extension, `grok-imagine-video-1.5` only) | `fps`, `seed`, `xai.keyframes`, `xai.storageOptions`, `xai.referenceVoiceIds`, `xai.user`. `xai.mode` `edit-video`/`extend-video` and `xai.videoUrl` throw |
| Transcription | `xai.language` | audio bytes become base64 and `mediaType` loses its parameters (`audio/webm;codecs=opus` to `audio/webm`) | every other `xai` key (`audioFormat`, `sampleRate`, `format`, `diarize`, `keyterm`, ...) |
| Speech | `voice`, `language`, `speed` (0.7-1.5, 2.18.0+), `xai.withTimestamps` | `outputFormat` becomes `format` (`mp3`, `wav`, `pcm`, `mulaw`, `alaw`; anything else falls back to `mp3` with a warning, as in `@ai-sdk/xai`) | `instructions`, every other `xai` key (`sampleRate`, `bitRate`, `replace`, ...) |

**Request size.** The qgrid server accepts JSON bodies up to 26 MiB. Inline media travels as
base64, which grows by a third, so the server caps inline audio, each inline image, and all
inline images of one request together (video: `image` + `lastFrame` + references) at 19 MiB
decoded (2.19.0+; earlier servers and SDKs use 10 MiB and 7 MiB). The SDK rejects larger input before transport; a server 413 surfaces as the same size
error. Compress the input, or pass an https image URL where the option accepts one.

### Grok images

Use `grok-imagine-image-2.0` for generation and editing. Its `quality` values are `low`, `medium`,
and `auto`; omission uses `auto` (currently low for generation, medium for editing).

```typescript
import { generateImage } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { images, providerMetadata } = await generateImage({
  model: qgrid.image("grok/grok-imagine-image-2.0"),
  prompt: "A lighthouse at dusk, oil painting",
  n: 2,
  aspectRatio: "16:9",
  providerOptions: { xai: { resolution: "2k", quality: "low", output_format: "jpeg" } },
});
images[0].mediaType; // "image/jpeg"
providerMetadata.xai?.images[0]; // revisedPrompt and the call's costInUsdTicks
providerMetadata.qgrid?.images[0]; // mediaType, tokenName, requestLogId, costUsd
```

`generateImage` merges only the `images` arrays of batched calls, so each call's cost rides on
its first image entry.

### Grok video

```typescript
import { experimental_generateVideo as generateVideo } from "ai";
import { qgrid, QgridVideoTimeoutError, resumeQgridVideo } from "@cartanova/qgrid-ai-sdk";

try {
  const { video, providerMetadata } = await generateVideo({
    model: qgrid.video("grok/grok-imagine-video-1.5", { projectName: "studio" }),
    prompt: "A paper boat drifting down a rain gutter",
    duration: 6,
    aspectRatio: "16:9",
    providerOptions: { xai: { resolution: "720p" } },
  });
  providerMetadata.xai?.videoUrl; // the api.x.ai URL
  video.uint8Array; // downloaded by AI SDK in this process, not by qgrid
} catch (error) {
  if (error instanceof QgridVideoTimeoutError) {
    const { videos } = await resumeQgridVideo(error.jobHandle, { projectName: "studio" });
    videos[0]; // { type: "url", url, mediaType: "video/mp4" }
  } else {
    throw error;
  }
}
```

- The model calls `videoStart`, then polls `videoStatus` every 5 s within a 300 s budget (override with `xai.pollIntervalMs` / `xai.pollTimeoutMs`). The budget also cuts off a status request still in flight, so the call ends with `QgridVideoTimeoutError` on time. `abortSignal` stops polling; the upstream job keeps running.
- `projectName` is required to be identical for start and status: the server only answers a job handle to the project that started it. Set it once on the factory or through `QGRID_PROJECT_NAME`; pass the same value to `resumeQgridVideo`.
- The result is `{ type: "url", url, mediaType: "video/mp4" }`, exactly as `@ai-sdk/xai` returns it. The URL points at `api.x.ai` storage; qgrid never fetches, proxies, or stores the video. `experimental_generateVideo` downloads it from the calling process; pass a custom `download` to keep only the URL.
- AI SDK v3 video models only have `doGenerate` (no `doStart`/`doStatus`). `resumeQgridVideo(jobHandle, options)` is the qgrid way to continue a timed-out job; the handle is also in `providerMetadata.qgrid.jobHandle` and on `QgridVideoTimeoutError` / `QgridVideoGenerationError`.
- Video generation was verified live on a non-ZDR account (default clip is 8 s; pass the top-level `duration` option of `experimental_generateVideo` to change it). Zero Data Retention accounts are refused by xAI and are skipped for video.
- Video is not routed to Zero Data Retention accounts: xAI requires an `output.upload_url` for them, which qgrid does not support. When every token is ZDR the call fails with HTTP 503; turn off the data-retention opt-out at xAI or add a non-ZDR account.

### Grok transcription and speech

```typescript
import { readFile } from "node:fs/promises";
import {
  generateSpeech,
  transcribe,
} from "ai";
import { qgrid, type QgridGrokVoice } from "@cartanova/qgrid-ai-sdk";

const transcript = await transcribe({
  model: qgrid.transcription("grok/grok-voice-transcribe-2.0"),
  audio: await readFile("meeting.mp3"),
  providerOptions: { xai: { language: "en" } },
});
transcript.text;
transcript.durationInSeconds;

const speech = await generateSpeech({
  model: qgrid.speech("grok/grok-tts"),
  text: "Your build is ready.",
  voice: "ara" satisfies QgridGrokVoice,
  language: "en",
  outputFormat: "mp3",
});
speech.audio.uint8Array;
```

- `transcribe` detects the audio type from its bytes and falls back to `audio/wav`; the server rejects anything that is not `audio/*`. Transcripts carry one segment per heard word (`segments: [{ text, startSecond, endSecond }]`): Grok times them itself (2.17.0+); for OpenAI the server force-aligns the transcript to the audio with its built-in aligner (server 2.19.0+), adding about 5% of the clip length to the request. OpenAI segments are empty when the server lacks the aligner or the clip is too long to align (about 4 minutes of dense speech).
- Speech text is limited to 15,000 characters. Unset `voice`, `language` and `outputFormat` use the server defaults `ara`, `en` and `mp3`. All 28 voices the subscription token lists (9 female, 19 male, such as `ara`, `eve`, `rex`; exported as `QGRID_GROK_VOICES`, type `QgridGrokVoice`; every voice list also comes from `@cartanova/qgrid-ai-sdk/voices` (2.21.0+), an import-free entry for browser and React Native code) were generated live in English as mp3 on 2026-11-09; other languages (including `@ai-sdk/xai`'s `auto`) and codecs are passed through but unverified. Speech tags from xAI's list (`[pause]`, `[laugh]`, `<whisper>...</whisper>`, ...) were not read aloud in a 2026-11 check; ElevenLabs-style emotion tags such as `[deadpan]` are not in that list. `speed` is the speaking rate (1 is normal; the server rejects values outside 0.7-1.5). The server's audio MIME type is in `providerMetadata.qgrid.mediaType`; AI SDK's `speech.audio.mediaType` is sniffed from the bytes.
- Word timing: `providerOptions: { xai: { withTimestamps: true } }` (2.16.0+, Grok) or `providerOptions: { qgrid: { withTimestamps: true } }` (2.17.0+, Grok or OpenAI) returns per-character timing in `providerMetadata.qgrid.audioTimestamps`: `graphChars` (input characters, spaces, punctuation and speech tags included) and the index-aligned `graphTimes` `[start, end]` seconds, plus `providerMetadata.qgrid.duration`. The shape matches what `@ai-sdk/xai` puts under `providerMetadata.xai`. `providerMetadata.qgrid.timestampsSource` is `"provider"` for Grok, which times its own audio, and `"aligned"` for OpenAI, whose audio the server force-aligns to the text with its built-in aligner (server 2.19.0+; earlier servers used a Grok STT pass). The aligner ships in the qgrid Docker image and `qgrid --install-aligner` installs it on an npm or pnpm install; a server without it returns `timestampsError`, as does speech longer than the aligner's limit (about 4 minutes of dense speech; the error states the limit for that script). If the timing step fails the audio is still returned, with `timestampsError` in the metadata and an AI SDK warning. Text normalization gives an expanded token's whole span to its first character. Grok's mp3 carries no gapless tag, so players keep the encoder delay; since server 2.19.0 qgrid adds those 46 ms to Grok timing so it matches what plays (raw `@ai-sdk/xai` values are 46 ms earlier).

### OpenAI transcription and speech (ChatGPT subscription)

`openai/` voice ids run on OpenAI realtime sessions with the same ChatGPT subscription tokens qgrid uses for Codex: transcription through the Codex `/realtime/calls` flow, speech through a realtime conversational model that repeats the text verbatim (there is no `gpt-4o-mini-tts` or `tts-1` on subscription). Options follow `@ai-sdk/openai` under `providerOptions.openai`; `providerOptions.qgrid.tokenName` must carry the `openai/` prefix.

```typescript
import { type QgridOpenAISpeechVoice } from "@cartanova/qgrid-ai-sdk";

const transcript = await transcribe({
  model: qgrid.transcription("openai/gpt-transcribe"),
  audio: await readFile("meeting.wav"), // PCM16 WAV or raw PCM only
  providerOptions: { openai: { language: "en", prompt: "qgrid, Codex" } },
});

const speech = await generateSpeech({
  model: qgrid.speech("openai/gpt-realtime-2.1-mini"),
  text: "Your build is ready.",
  voice: "marin" satisfies QgridOpenAISpeechVoice,
  outputFormat: "wav",
  providerOptions: { openai: { instructions: "Calm and brisk." } },
});
```

| Model | Faithful (`@ai-sdk/openai` names) | Transformed | Unsupported (warning) |
| --- | --- | --- | --- |
| Transcription | `openai.language` (sent as the list `languages` to `gpt-transcribe`), `openai.prompt` (not on `gpt-realtime-whisper`, which rejects it with HTTP 400; accepted but ignored upstream on `whisper-1`) | input must be PCM16 WAV (`audio/wav`) or raw PCM (`audio/pcm;rate=…;channels=…`); mp3/webm/ogg are rejected by the server with HTTP 400 until a decoder lands. `durationInSeconds` is computed from the audio sent; `language` echoes the request (the realtime session reports neither); `segments` carries aligned word timing (server 2.19.0+) | `openai.temperature`, `openai.include`, `openai.timestampGranularities`, `openai.responseFormat`, `openai.chunkingStrategy`, `openai.streaming` |
| Speech | `voice` (default `marin`; Codex v2 list `alloy ash ballad coral echo sage shimmer verse marin cedar`, exported as `QGRID_OPENAI_SPEECH_VOICES`; others fail with HTTP 400), `instructions` / `openai.instructions` (style guidance appended to the verbatim-repeat prompt) | `outputFormat` `wav` (default, PCM16 24 kHz) or `pcm`; anything else falls back to `wav` with a warning, as `@ai-sdk/openai` falls back to `mp3` | `language`, `speed`, `openai.speed` |

- Each transcription first runs on the Codex realtime call with a 25 s budget (the call is torn down about 30 s after creation); if that window closes before the transcript arrives, the server retries once on the direct realtime transcription socket (up to 60 s). The 19 MiB inline limit holds about 6.9 min of 24 kHz mono WAV. A 6.7 min English clip finished on the first path in about 20 s; a 6.4 min clip that produced a longer transcript missed the window and finished on the retry after 52 s.
- Speech is a conversational model reading text, not a TTS model. qgrid's prompt tells it to read only the text inside `<script>` tags and never answer it. Verbatim fidelity was verified on short English sentences and on question-form English character lines. The model's own transcript of what it said is logged with the request for comparison, but for mixed Korean/English text a matching transcript did not guarantee intelligible English audio.
- Use `openai/gpt-transcribe`. OpenAI shuts down `gpt-4o-mini-transcribe`, `gpt-4o-transcribe` and `whisper-1` on 2027-02-26. On a 2026-11-10 bench of synthetic speech, `gpt-transcribe` matched `gpt-4o-transcribe` on 108 English clips (the gap was number formatting such as "twenty-first" for "21st"), cut the character error rate on 18 Korean/English mixed clips from 14.5% to 4.4%, transcribed a 229 s clip that `gpt-4o-transcribe` failed, and returned nothing for silence or noise where `gpt-4o-transcribe` invented phrases. It sometimes corrects a learner's grammar ("we eat chicken" came back as "we ate chicken"), so do not grade grammar from the transcript alone.
- Per-model behavior is recorded in the server repository's `docs/diagnosis/2026-10-17-openai-realtime-audio-probe.md`. Known limits on 2026-10-17: `gpt-live-transcribe` and `gpt-realtime-whisper` returned roughly half of a 60 s clip (use them for short utterances); `gpt-realtime-whisper` rejects `openai.prompt` (the server answers HTTP 400 before any upstream call); `whisper-1` accepts but ignores `openai.prompt`. For speech, `gpt-realtime-2.1-mini` repeated every test text verbatim (13/13), `gpt-realtime-2.1` paraphrased once (12/13); `gpt-realtime-1.5` often answered the text instead of repeating it (6/13) and was removed in 2.18.0. On 2026-11-06, with the current prompt, `gpt-realtime-2.1` and `gpt-realtime-2.1-mini` both read 12/12 question-form character lines verbatim (the earlier prompt let `gpt-realtime-2.1` answer 7/12). On 2026-11-09, judged by two independent STT models over 108 English clips (6 lines, voices `marin` `cedar` `ballad`, 3 takes each), `gpt-realtime-2.1` read 54/54 and `gpt-realtime-2.1-mini` 53/54: one take began with "Sure, let me read that out loud for you exactly as written." Both read every Korean/English mixed line in full (9/9 each). The model's own logged transcript does not show such a preamble, so when fidelity matters, check the audio with STT or `withTimestamps` (its alignment skips the extra words) instead of the transcript.

### OpenAI live voice conversation (GPT-Live)

Server 2.19.2+ runs `openai/gpt-live-1` conversations on a ChatGPT subscription token. GPT-Live listens and speaks at the same time, so it is a conversation, not speech generation.

The audio never passes through qgrid. The browser's own WebRTC peer makes an SDP offer, your server sends it to `POST /api/qgrid/liveCall`, and the browser applies the SDP answer that comes back. Audio and events then flow between the browser and OpenAI. qgrid logs the conversation text and the session's audio time; it stores no audio.

#### With AI SDK's experimental realtime runtime (SDK 2.20.0+)

`qgrid.realtime("openai/gpt-live-1")` is an AI SDK `Experimental_RealtimeModelV4`. AI SDK's realtime session (`experimental_useRealtime` in `@ai-sdk/react`, `ai` 7.0.102+) then owns the microphone, playback, the WebRTC peer and the data channel; your server route only exchanges the SDP. The API is experimental in AI SDK and may change between `ai` releases.

```tsx
// Browser: import from the /realtime entry, which carries no Node-only code.
import { createQgridRealtime } from "@cartanova/qgrid-ai-sdk/realtime";
import { experimental_useRealtime } from "@ai-sdk/react";

// Module scope: the hook starts a new session whenever it gets a new model object.
const model = createQgridRealtime("openai/gpt-live-1");

function LiveConversation() {
  // No sessionConfig: the server route sets the voice and instructions.
  const realtime = experimental_useRealtime({ model, api: { session: "/api/live" } });

  return (
    <>
      <button onClick={() => realtime.connect()}>Start</button>
      <button onClick={() => realtime.close()}>End</button>
      <p>{realtime.status}: {realtime.session?.usage?.seconds ?? 0} s</p>
      {realtime.session?.transcripts.map((part, i) => (
        <span key={i}>{part.speaker === "user" ? "🧑 " : ""}{part.delta}</span>
      ))}
    </>
  );
}
```

```typescript
// Your server route: the hook posts { sdp, sessionConfig } and expects { sdp, sessionId }.
import { qgrid, type QgridLiveVoice, type QgridRealtimeProviderOptions } from "@cartanova/qgrid-ai-sdk";

app.post("/api/live", async (req, res) => {
  const answer = await qgrid.realtime("openai/gpt-live-1").doCreateWebRTCSession({
    sdp: req.body.sdp,
    // Set on the server; the browser's sessionConfig is not trusted.
    sessionConfig: {
      voice: "cove" satisfies QgridLiveVoice,
      instructions: "You are a friendly English tutor.",
      providerOptions: {
        qgrid: { delegation: { model: "openai/gpt-6-luna", webSearch: true } } satisfies QgridRealtimeProviderOptions,
      },
    },
  });
  res.json(answer); // { sdp, sessionId, requestLogId }
});
```

- `providerOptions.qgrid` (`QgridRealtimeProviderOptions`): `delegation`, `history`, `tokenName` and `logger`, the same fields as the HTTP `params` below. `sessionConfig.voice` and `sessionConfig.instructions` map to `voice` and `instructions`; other `sessionConfig` fields are not sent. Set them in the server call rather than in the hook: the hook starts a new session whenever it gets a new `sessionConfig` object, so an inline object would restart the session on every render. `serverUrl` and `projectName` come from `createQgridRealtime(id, config)` or `QGRID_URL` / `QGRID_PROJECT_NAME`.
- qgrid answers the voice's delegations on the server, so each `delegation-created` event has `target: "provider"`: there is nothing for the app to send back. The session reports no `delegationMode`: AI SDK's runtime rejects `"provider"`, and `"client"` would mean the app must answer.
- Supported commands: `close()` (sends `session.close` and waits for the final usage) and `sendEvent({ type: "context-append", content, delegationId })`, which adds text the voice can use (`delegationId: null` for the whole session). Microphone mute, session updates and the other commands throw `UnsupportedFunctionalityError`.
- Events: `session.transcripts` holds the spoken text as `transcript-fragment` events (`speaker`, `delta`, `startMs`, `endMs`); fragments are pieces of a turn, not whole turns. `session.usage.seconds` is the session's audio time. The raw GPT-Live events are in each event's `raw`.

#### Without AI SDK (HTTP)

```typescript
// Browser
const pc = new RTCPeerConnection();
const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
mic.getTracks().forEach((track) => pc.addTrack(track));
pc.addEventListener("track", (event) => {
  speaker.srcObject = new MediaStream([event.track]); // an <audio autoplay> element
});

const events = pc.createDataChannel("oai-events");
events.addEventListener("message", (event) => console.log(JSON.parse(event.data)));

const offer = await pc.createOffer();
await pc.setLocalDescription(offer);
const { sdp } = await fetch("/live", { method: "POST", body: offer.sdp }).then((r) => r.json());
await pc.setRemoteDescription({ type: "answer", sdp });

// To end: closing only the peer keeps the session, and its billed time, running for about 30 s.
events.send(JSON.stringify({ type: "session.close" }));

// Your server
app.post("/live", async (req, res) => {
  const response = await fetch(`${QGRID_URL}/api/qgrid/liveCall`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      params: { sdp: req.body, voice: "cove", instructions: "You are a friendly English tutor.", projectName: "my-app" },
    }),
  });
  res.status(response.status).json(await response.json());
});
```

- Delegation: GPT-Live hands what it cannot answer itself (lookups, reasoning) to the client and keeps talking until the answer arrives. qgrid answers it, as Codex answers with its own agent: it runs the request as a qgrid query on the session's delegation model, with the conversation so far, and the voice speaks the reply. Choose per session with `params.delegation`: `model` (any model qgrid serves, the list the dashboard chat offers: `QGRID_MODELS` in the server's `qgrid.types.ts`; default `openai/gpt-6-luna`; others are rejected with HTTP 400), `effort` (`low` default, `medium`, `high`) and `webSearch` (the provider's hosted web search, `openai/` and `grok/` only; off by default). A failed delegation is answered with a short failure note so the voice can say so instead of waiting. Each delegation is logged as a `delegation` tool step, and its backend cost is added to the run's cost.
- Instructions: on the subscription route GPT-Live does not apply the session's `instructions` (checked 2026-11-23: a session with only instructions answered as the default assistant). The server still sends `instructions` and also puts the same text first in the initial items as a `developer` message, so with instructions `history` takes at most 127 items.
- History: `params.history` starts the session from an earlier conversation, `[{ role: "user" | "assistant" | "developer", text }]`, oldest first. It can be a past live session's turns or a text chat alike; the voice and its delegations treat it as what was already said. At most 128 items (127 with `instructions`) and 1,000,000 characters: past 128 items, or with any other role, OpenAI accepts the call but never starts the session, so the server answers HTTP 400 first. To carry a conversation across sessions (or reconnect after a dropped network), pass the previous session's turns.
- Request `params`: `sdp` (the offer, required), `voice`, `instructions`, `history`, `delegation`, and the usual `tokenName` (`openai/` prefix), `projectName` and `logger`. `model` may be omitted or `openai/gpt-live-1`; any other value is rejected with HTTP 400.
- Response: `sdp` (the answer), `callId`, `model`, `voice`, `tokenName` and `requestLogId`. The request log stays `running` for the whole session and its conversation, with each turn's session time, is rewritten after every finished turn, so it can be read while the session runs. When the session ends the run is finished with a cost estimate of $0.05 per minute of session audio (the API list price).
- Voices (`QGRID_LIVE_VOICES`, type `QgridLiveVoice`, also from the `/realtime` entry): `cove` (default) `juniper maple spruce ember vale breeze arbor sol aube bubbie haetsal hanul himari leher miko neer porto rindo rio rivage selva sonna tinta viola`. The realtime speech voices (`marin` and others) do not apply; the server rejects them with HTTP 400, because OpenAI would accept the call and then never start the session.
- Data channel events: `turn.created`, `turn.delta` and `turn.done` carry each turn's `role` and `transcript` as it is spoken; `session.usage.updated` and `session.closed` carry `usage.audio_duration_ms`. A session ends on its own two hours after it starts.
- Call the endpoint from your server, not from the browser: qgrid has no caller authentication and sends no CORS headers.
- The upstream ignores the requested model name, so the serving model cannot be confirmed; Codex itself sends `gpt-live-1.1-codex` (its default since 2026-11-13), as qgrid does, so the session presumably runs GPT-Live 1.1. Caller-defined tools are not exposed: the voice's delegations run on qgrid's chosen model only.

## Decisions (OpenAI, experimental)

Server and SDK 2.22.0+ run AI SDK's `experimental_decide` on OpenAI Decisions (`gpt-6-luna`) with a ChatGPT subscription token. Decisions returns probabilities instead of text: a choice with its distribution, a score over ordered levels, or the probability that a statement is true. It does not generate text, so output tokens are not charged.

```typescript
import { experimental_decide as decide } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const result = await decide({
  model: qgrid.decision("openai/gpt-6-luna"),
  state: "I was charged twice for my order. Please refund it!",
  questions: {
    department: {
      type: "choice",
      instructions: "Which team should handle this?",
      criteria: { billing: "Payments and refunds", shipping: "Delivery", other: "Anything else" },
    },
    urgency: { type: "score", instructions: "How urgent is this?", criteria: ["Low", "Medium", "High"] },
    refund: { type: "boolean", instructions: "The customer asks for money back." },
  },
  providerOptions: { openai: { promptCacheKey: "support-routing-v1" } },
});

result.answers.department.choice; // "billing"
result.answers.department.probabilities; // { billing: 1, shipping: 0, other: 0 }
result.providerMetadata?.qgrid?.requestLogId;
```

- Question types: `choice`, `score`, `boolean`. `box` is not supported. State parts: text, JSON, and PNG/JPEG/WebP/GIF images. `experimental_decide` downloads a URL file part in your process and the image goes to qgrid inline, so the 19 MiB inline media limit applies to URLs too.
- OpenAI requires `instructions` on `choice` and `score` questions; without them the server answers HTTP 400 naming the question ID. A `boolean` question may use `criteria` alone.
- OpenAI limits: 1-400 questions, 2-255 choices, 2-10 score levels.
- `providerOptions.openai` honors `promptCacheKey` and `safetyIdentifier` (`QgridOpenAIDecisionProviderOptions`). `maxOutputTokens`, `reasoning`, and other OpenAI keys produce an `unsupported` warning. `providerOptions.qgrid` takes `tokenName` and `logger`.
- `providerMetadata.qgrid` holds `tokenName`, `requestLogId`, per-question `confidence`, `cachedInputTokens`, and `cacheWriteTokens`.
- A refused question makes AI SDK throw `Experimental_DecisionRefusalError`; the request log closes as an error.
- OpenAI rounds probabilities and scores to two decimals; the model declares that rounding, so AI SDK accepts distributions that sum to 0.99.
- Requires `ai@^7.0.148` and `@ai-sdk/provider@^4.0.31`. AI SDK marks decisions experimental and may change them in patch releases. Whether a call counts against the subscription quota has not been measured.

## Telemetry Logger

With qgrid server and SDK 2.10.0+, read the parent request-log ID from `result.finalStep.providerMetadata?.qgrid?.requestLogId` after `generateText`. For `streamText`, consume the stream first, then read `(await result.finalStep).providerMetadata?.qgrid?.requestLogId`. Raw API query responses and stream `done` events expose the same ID as top-level `requestLogId`. The field is omitted with `logger: false` or an older server. Tool-run steps share the parent ID; it is not continuation state. This metadata applies to the qgrid provider, not external providers using the telemetry logger below.

To use the same request log dashboard with models that don't go through the qgrid provider (direct google/openai calls), pass `createQgridLogger` to `telemetry`.

```typescript
import { generateText } from "ai";
import { google } from "@ai-sdk/google";
import { createQgridLogger } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: google("gemini-3-flash"),
  prompt: "Hello",
  telemetry: createQgridLogger({
    serverUrl: "http://localhost:44900",
  }),
});
```

Parallel calls, run separation, and telemetry activation are handled automatically.

With SDK 3.3.0+, the logger also records `experimental_decide` calls on external decision models, such as Gemini Decisions or TypeSafe Jev. Each decision becomes one run that holds the state, the questions, and the answers. The logger writes the run only after the decision returns and does not wait for qgrid, so the decision's latency is unchanged. A run that is still being written when the process exits is lost.

```typescript
import { experimental_decide as decide } from "ai";
import { google } from "@ai-sdk/google";
import { createQgridLogger } from "@cartanova/qgrid-ai-sdk";

const logger = createQgridLogger({ serverUrl: "http://localhost:44900" });

const { answers } = await decide({
  model: google.decisionModel("gemini-decision-1"),
  state: "Learner is saying: Yes, I do.",
  questions: { done: { type: "boolean", instructions: "Is the learner's turn finished?" } },
  telemetry: logger,
});
```

### Logger configuration

```typescript
createQgridLogger({
  serverUrl: string;           // qgrid server address (required)
  projectName?: string;        // request_logs.project_name (default: QGRID_PROJECT_NAME env var)
  tokenName?: string;          // request_logs.token_name (default: "external")
  staleRunTimeoutMs?: number;  // watchdog timeout (default: 30 min, or the AI SDK timeout plus a grace period; 0 disables)
  onLogError?: (error: Error) => void;  // logging-failure callback
});
```

Everything except `serverUrl` is optional. With defaults in place, passing only `serverUrl` works.

The logger records generate/tool-call steps and usage, but not the attached tool definitions
(name/description/inputSchema) — the dashboard's "Tools" section appears only for requests that
go through the qgrid provider.

To opt one generation out of request logging, set `providerOptions.qgrid.logger` to `false`.
The same option works for qgrid-provider calls and for external-provider calls observed by
`createQgridLogger`; tool execution and multi-step continuation still work normally.

```typescript
import { type QgridProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: google("gemini-3-flash"),
  prompt: "Do not persist this request",
  providerOptions: {
    qgrid: { logger: false } satisfies QgridProviderOptions,
  },
  telemetry: createQgridLogger({ serverUrl: "http://localhost:44900" }),
});
```

External-provider request logs store model names as `provider/modelId`. If the provider reports
a different served model in the AI SDK response metadata, step and final log rows record that
observed model while retaining the requested model separately. This does not alter the AI SDK
runtime `response.modelId`. AI SDK adapter suffixes are normalized to the base provider, for
example `openai.responses` to `openai` and `anthropic.messages` to `anthropic`.

### Using alongside the qgrid provider

The `qgrid()` provider has its own lifecycle, so the logger automatically suppresses itself for qgrid calls. Mixing the qgrid provider and other providers in the same code does not double-log.

## Supported models

```typescript
type QgridSupportedModel =
  // OpenAI (direct private Codex Responses backend)
  | "openai/gpt-6.3-astra"
  | "openai/gpt-6.2-astra"
  | "openai/gpt-6.2-sol"
  | "openai/gpt-6-astra"
  | "openai/gpt-6.1-sol"
  | "openai/gpt-6.1-terra"
  | "openai/gpt-6-sol"
  | "openai/gpt-6-luna"
  | "openai/gpt-5.6-sol"
  | "openai/gpt-5.6-terra"
  | "openai/gpt-5.6-luna"
  // Anthropic
  | "anthropic/claude-fable-5-2"
  | "anthropic/claude-fable-5-1"
  | "anthropic/claude-fable-5"
  | "anthropic/claude-haiku-4-5"
  | "anthropic/claude-sonnet-4-6"
  | "anthropic/claude-sonnet-5"
  | "anthropic/claude-opus-4-5"
  | "anthropic/claude-opus-4-6"
  | "anthropic/claude-opus-4-7"
  | "anthropic/claude-opus-4-8"
  | "anthropic/claude-opus-5"
  | "anthropic/claude-opus-5-6"
  | "anthropic/claude-opus-5-5"
  | "anthropic/claude-sonnet-5-6"
  | "anthropic/claude-sonnet-5-5"
  | "anthropic/claude-haiku-5-5"
  | "antigravity/gemini-helium"
  | "antigravity/gemini-4-hydrogen"
  | "antigravity/gemini-4-neon"
  | "antigravity/gemini-4-carbon"
```

`antigravity/*` models run through the Antigravity CLI (`agy`) on the qgrid server, signed in to one
or more Antigravity accounts. They are base slugs: choose the reasoning tier with
`providerOptions.qgrid.effort` (`low | medium | high | xhigh`; `gemini-4-carbon` stops at `high`). Requests are routed across the active
accounts by weight like other providers; `tokenName` targets one active Antigravity account by name
(for example `antigravity/local` or `antigravity/<name>`), and `sessionKey` keeps the next turn on
the same `agy` session (see [above](#multi-turn-prompt-cache-sessionkey)). The route takes text only and rejects `thinking: false`, image generation, and web
search. For images on Antigravity accounts, use `qgrid.image("antigravity/nano-banana")` (see
[Antigravity images](#antigravity-images-antigravitynano-banana)).

Which Gemini models an account can use depends on its Antigravity plan: `gemini-helium` and
`gemini-4-hydrogen` are on every plan, while `gemini-4-neon` and `gemini-4-carbon` need Pro or above.
qgrid cannot see an account's plan, so it lists all four and does not track models per account. If
the account a request lands on does not include the model, the request fails with HTTP 400 naming
that account; use `tokenName` to target an account whose plan includes it. Enterprise-only models
(Argon, Gemini 3.x Flash, Gemini 3.1 Pro) are not listed.

SDK 3.3.0 removed the ids the subscription routes no longer serve: `openai/gpt-5.5` (use `openai/gpt-6.1-sol` or `openai/gpt-6-luna`), `openai/gpt-5.4` and `openai/gpt-5.4-mini` (use `openai/gpt-5.6-terra` and `openai/gpt-5.6-luna`), `openai/gpt-5.3-codex`, `openai/gpt-5.3-codex-spark`, `openai/gpt-5.2`, `anthropic/claude-sonnet-4-5` (use `anthropic/claude-sonnet-5-5`), `anthropic/claude-sonnet-4`, `anthropic/claude-opus-4-1`, `anthropic/claude-opus-4`, and `anthropic/claude-sonnet-4-7`, which was never in Anthropic's catalog. Requests for them already failed at the backend. Grok text ids (`grok/grok-4.7`, `grok/grok-4.7-build-fast`, `grok/grok-4.6`, `grok/grok-4.5`) are a separate type, `QgridGrokModel`; see [Using Grok](#using-grok).

### GPT-6 specifications

| Model | Context (Codex catalog) | Max output (public API) | Input / cached input / cache write / output per 1M tokens |
| --- | ---: | ---: | ---: |
| `openai/gpt-6.3-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6-astra` | 272K | 128K | $10 / $1 / $12.50 / $50 |
| `openai/gpt-6.1-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6.1-terra` | 500K | 128K | $1 / $0.05 / $1.25 / $5 |
| `openai/gpt-6-sol` | 272K | 128K | $2 / $0.20 / $2.50 / $10 |
| `openai/gpt-6-luna` | 272K | 128K | $0.10 / $0.01 / $0.125 / $0.50 |

The Codex catalog fetched on 2026-09-23 advertises a 272K context window for Astra, Sol, and Luna. Astra and Sol support reasoning effort through `ultra`; Luna supports it through `max`. The backend default is `medium` for all three, while qgrid's SDK defaults to `low`; select an effort explicitly to override it. The public API model pages for [Astra](https://developers.openai.com/api/docs/models/gpt-6-astra), [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol), and [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) separately list a 1.05M context window, 922K maximum input, 128K maximum output, and reasoning effort through `max` (no `ultra`). Those public limits do not establish the subscription route's limits. [Standard API pricing](https://developers.openai.com/api/docs/pricing) is used for qgrid's cost estimate: cache writes cost 1.25x the uncached input rate, and input over 272K tokens applies 2x input/cache and 1.5x output rates to the full request. GPT-6 Sol and Luna (released 2026-09-22) are priced at half of GPT-5.6 Sol and Luna; existing model prices were re-verified on 2026-09-23 and did not change. [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) (released 2026-09-29) keeps GPT-6 Sol's prices except cached input at $0.10; the Codex catalog fetched on 2026-09-30 lists a 272K context window, effort through `ultra`, and a `low` backend default, and a live generation through qgrid's request shape succeeded the same day. [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) (released 2026-10-26) costs exactly half of GPT-6.1 Sol ($1 / $0.05 / $1.25 / $5) with the same 272K multipliers; the Codex catalog fetched on 2026-10-27 lists a 500K context window, effort through `ultra`, and a `low` backend default, and live generation, structured output, and thinking off succeeded through qgrid the same day. The same catalog now lists a 500K context window for GPT-6.1 Sol as well.

[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra) and [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) were released on 2026-11-17. Astra costs 20% less than GPT-6 Astra on input, output, and cache writes, with cached input at $0.40; Sol keeps GPT-6.1 Sol's prices. Both use the same 272K long-context multipliers and the 2x Fast rate. The Codex catalog fetched on 2026-11-18 lists a 272K context window for Astra and 500K for Sol, effort through `ultra`, and a `low` backend default. On 2026-11-18, `low`, `ultra`, and structured output succeeded for both through a local qgrid server. Thinking off is unverified for both; the public model pages state that the API rejects effort `none`.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) has the same Standard, long-context, and 2x Fast prices as GPT-6.2 Astra; it has no Ultrafast tier. The Codex catalog fetched on 2026-12-12 with client 0.177.3 lists a 272K context window, effort through `ultra` plus a `persistent` mode, and a `medium` backend default; a fetch the same day with client 0.176.0 omitted the model. qgrid accepts effort through `ultra` and does not support `persistent`: it is not an effort level but a 24-hour deadline mode that sends `reasoning.experimental.persistent` with the hosted `clock` tool and no effort. The public model page lists 1.05M context, 922K maximum input, 128K maximum output, and text, image, and audio input; qgrid forwards only text and image parts. On 2026-12-12, `low`, `ultra`, structured output, and SDK streaming succeeded through a local qgrid server with qgrid's pinned `codex_cli_rs/0.147.0` headers; thinking off was not probed.

### GPT-5.6 specifications

| Model | Context (Codex catalog) | Max output (public API) | Input / cached input / cache write / output per 1M tokens |
| --- | ---: | ---: | ---: |
| `openai/gpt-5.6-sol` | 272K | 128K | $5 / $0.50 / $6.25 / $30 |
| `openai/gpt-5.6-terra` | 272K | 128K | $2 / $0.20 / $2.50 / $12 |
| `openai/gpt-5.6-luna` | 272K | 128K | $0.20 / $0.02 / $0.25 / $1.20 |

The Codex catalog fetched on 2026-09-07 advertises a 272K context window for all three models. Sol and Terra support reasoning effort through `ultra`; Luna supports it through `max`. Backend defaults are `low` for Sol and `medium` for Terra and Luna, while qgrid's SDK defaults to `low` for all three. The public API model pages for [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol), [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra), and [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna) separately list 1.05M context, 922K maximum input, and 128K maximum output; these do not establish the subscription route's limits.

Qgrid uses [Standard API pricing](https://developers.openai.com/api/docs/pricing) for cost estimates. Sol's promotional pricing ($4 / $0.40 / $5 / $20) ended on 2026-11-30; the table shows the rate listed on the pricing page on 2026-12-12. Input over 272K tokens applies 2x input/cache and 1.5x output rates to the full request. Cache writes cost 1.25x the uncached input rate.

`anthropic/claude-fable-5` has a 1M context window and 128K max output. Its standard prices per 1M tokens are $10 input, $1 cache read, $12.50 five-minute cache write, $20 one-hour cache write, and $50 output. qgrid preserves Claude's 5m/1h cache-creation breakdown and prices each TTL separately; only legacy responses without that breakdown fall back to the one-hour TTL automatically selected by Claude Code on subscription OAuth. Fable requires always-on adaptive thinking, so qgrid preserves adaptive thinking for this model.

`anthropic/claude-fable-5-2` (released 2026-11-09) has the same 1M context window, 128K max output, and always-on adaptive thinking as Fable 5.1. Its prices per 1M tokens are $8 input, $0.20 cache read (0.025x the input price, the same multiplier as Fable 5.1), $10 five-minute cache write, $16 one-hour cache write, and $40 output. The API docs state that its thinking cannot be turned off, so qgrid rejects `thinking: false` before spawning.

`anthropic/claude-fable-5-1` (released 2026-09-01) shares Fable 5's 1M context window, 128K max output, always-on adaptive thinking, and $10 input / $50 output pricing. Its cache reads cost $0.25 per 1M tokens (0.025x the input price) instead of Fable 5's $1; cache writes stay at $12.50 (5m) and $20 (1h). Fable 5.1's API-level breaking changes (forced `tool_choice` rejection, model-bound thinking blocks) do not affect qgrid, which runs Claude Code with tools disabled and replays history as flattened text in a fresh process.

`anthropic/claude-opus-5` has a default 1M context window and 128K max output. Its prices per 1M tokens are $5 input, $0.50 cache read, $6.25 five-minute cache write, $10 one-hour cache write, and $25 output. Omitting thinking preserves Opus 5's default adaptive behavior. `thinking: false` ignores effort and internally uses low with disabled thinking.

`anthropic/claude-opus-5-6` and `anthropic/claude-sonnet-5-6` (released 2026-12-21) have a 1M context window and 128K max output at the same prices as their 5.5 predecessors. Per 1M tokens, Opus 5.6 costs $4 input, $0.20 cache read, $5 five-minute cache write, $8 one-hour cache write, and $20 output; Sonnet 5.6 costs $2, $0.10, $2.50, $4, and $10. Adaptive thinking is always on for both. Unlike Sonnet 5.5, Sonnet 5.6 also rejects `between_tools`, so qgrid rejects `thinking: false` for both before spawning; use `effort: "low"` to minimize thinking. The API default effort is `medium`, but qgrid always sends an effort (SDK default `low`). Claude Code 2.1.354 or newer is recommended on the server for requests over 200K tokens: 2.1.296 runs these models but treats them as having a 200K context window.

`anthropic/claude-opus-5-5` (released 2026-09-22) has a 1M context window and 128K max output. Its prices per 1M tokens are $4 input, $0.20 cache read (0.05x the input price), $5 five-minute cache write, $8 one-hour cache write, and $20 output. Adaptive thinking is always on and cannot be disabled, so qgrid preserves it and uses `effort` to control depth, as it does for Fable. Opus 5.5's API-level breaking changes (forced `tool_choice` rejection, model-bound thinking blocks) do not affect qgrid for the same reason as Fable 5.1. Opus 5 pricing did not change.

`anthropic/claude-sonnet-5-5` (released 2026-09-28) has a 1M context window and 128K max output at Sonnet 5's base prices: $2 input, $2.50 five-minute cache write, $4 one-hour cache write, and $10 output per 1M tokens. Its cache reads cost $0.10 (0.05x the input price, the same multiplier as Opus 5.5) since Anthropic halved them from $0.20 on 2026-10-07; qgrid prices each request at the rate current when it runs, so logs from before that date keep the $0.20 estimate. Omission preserves adaptive defaults. With Claude Code 2.1.295 or newer, `thinking: false` delivers `between_tools`, disabling pre-answer thinking while allowing thinking blocks between tools.

`anthropic/claude-haiku-5-5` (released 2026-10-07) has a 1M context window and 128K max output, and is the only current Claude model priced by prompt length. For prompts up to 100K tokens it costs $0.10 input, $0.01 cache read, $0.125 five-minute cache write, $0.20 one-hour cache write, and $0.50 output per 1M tokens; once the prompt exceeds 100K tokens, every rate is 5x ($0.50 / $0.05 / $0.625 / $1 / $2.50) and applies to the whole request, which qgrid models with the same whole-request long-context rule it uses for GPT-6. Adaptive thinking is on by default with a `medium` API default effort. Omission preserves adaptive defaults with effort (SDK default `low`). With Claude Code 2.1.295 or newer, `thinking: false` uses native request settings to deliver disabled thinking and low effort. Haiku 5.5 uses the Claude 4.7+ tokenizer, so the same text counts roughly 30% more tokens than on Haiku 4.5.

Claude Code may automatically retry a Fable safety refusal on another Opus model; the current CLI picks Opus 5 or Opus 4.8 by refusal category. In that case, the AI SDK response's `response.modelId` and `providerMetadata.qgrid.model` identify Opus as the actual serving model. `providerMetadata.qgrid.requestedModel` remains Fable, and `providerMetadata.qgrid.modelFallbacks` contains the refusal fallback history. The metadata also exposes `costSource` and the 5m/1h cache-write token split.


## Configuration

```typescript
qgrid(modelId, {
  serverUrl?: string;      // qgrid server address (default: QGRID_URL env var, then http://localhost:44900)
  defaultEffort?: ...;     // default effort (default: "low"); typed per provider from the model id prefix
  projectName?: string;    // request_logs.project_name (default: QGRID_PROJECT_NAME env var)
});
```

`qgrid()` is overloaded on the model id prefix, so `defaultEffort` accepts `QgridOpenAIEffort` for `openai/*` models and `QgridAnthropicEffort` for `anthropic/*` models. `providerOptions.qgrid` cannot be linked to the model by the AI SDK types, so `QgridProviderOptions` is the union of `QgridOpenAIProviderOptions` and `QgridAnthropicProviderOptions`; use the provider-specific type with `satisfies` when you know the provider.

If multiple projects/workflows share one qgrid server, set `QGRID_PROJECT_NAME`. It lets you filter request logs by project in the dashboard and compare token/cost/cache metrics per workload. The config-level `projectName` is an override for callers that need a different label.

## Environment variables

| Variable | Description | Default |
| --- | --- | --- |
| `QGRID_URL` | qgrid server address | `http://localhost:44900` |
| `QGRID_PROJECT_NAME` | request log project name (provider and logger) | (empty) |

## Notes

- Sampling parameters such as `temperature` and `maxOutputTokens` are ignored because the OpenAI private Codex route and the Anthropic Claude Code route do not accept them through qgrid. Each one passed, and each provider-defined tool, reports an `unsupported` warning.
- Structured output is server-enforced only for top-level `object` schemas. Top-level `array` falls back to client-side parsing.
- Combining `tools` with `Output.object` requires qgrid server and AI SDK 2.5.4 or later.
- AI SDK/Zod positional tuples emitted as Draft-7 `items: [...]` are normalized
  in supported positive schema positions before OpenAI dispatch and their
  positional constraints are enforced. An omitted tuple tail is treated as
  fixed-length; an explicitly unrestricted `additionalItems: true` tail is
  rejected with HTTP 400. Tuples in negative, conditional, or otherwise
  non-normalizable schema positions are also rejected instead of being
  rewritten with changed semantics. References from those positions are
  rejected for the same reason because definitions are normalized globally.
  Tuple nodes must explicitly
  declare `type: "array"`; express nullable tuples with an `anyOf` array/null
  branch.
- Structured schemas accept only local root-relative JSON Pointer `$ref` values
  targeting the document root or a chain of `$defs`/`definitions` entry roots.
  References into properties, tuple internals, conditionals, or literal values
  fail with HTTP 400 because normalization can move or rewrite those targets.
  Resource IDs, anchors, external refs, dynamic refs, and recursive refs are
  also rejected.
- Output/tool schema serialization, tool names, descriptions, JSON escaping,
  and composition framing share an aggregate 512 KiB UTF-8 preprocessing
  budget. Schema values also share a 20,000-node budget and have a maximum
  depth of 128 per schema. Invalid or over-budget inputs fail with HTTP 400
  before provider execution.
- The Anthropic route delivers the schema as prompt text without rewriting it,
  so the tuple and `$ref` restrictions above do not apply there; only the
  size, node, and depth budgets are checked. The former 64 KiB argument limit
  no longer applies.

## Repository testing

Run `mise run test` for DB-free API, SDK, CLI, and dashboard (web) tests. The OAuth relay test uses a local loopback port; no provider credentials are needed. Run `mise exec -- pnpm --dir packages/api test:db` separately with the prepared PostgreSQL test template. The API's `test` command still runs both suites.

Real-provider E2E is opt-in and requires an isolated qgrid server with registered tokens:

```bash
QGRID_REAL_PROVIDER_ACCEPTANCE=1 QGRID_URL=http://localhost:44900 QGRID_MODEL=openai/gpt-6.1-sol \
  mise exec -- pnpm --dir packages/ai-sdk e2e
```

The default suite checks text, streaming, and tool-plus-structured output, following returned request-log IDs to persisted results. Set an Anthropic model for that route, or use a comma-separated model list to explicitly run both. `e2e:tools-output` is a focused structured-output regression probe; `e2e:logger` checks native logging is not duplicated by telemetry. All live commands consume quota and require the same explicit opt-in/server/model settings. They are not part of ordinary CI, do not retry failures automatically, and do not delete server logs.

Keep new tests focused on observable contracts or concrete regressions. Preserve failure-path, cost, and data-integrity checks; consolidate duplicate happy paths instead of adding more mocks or a new test harness. Missing DB/provider infrastructure means unverified, not passed.

## Requirements

- Node.js >= 22
- AI SDK 7 (`ai@^7.0.148`, `@ai-sdk/provider@^4.0.31`)
- A running qgrid server

### Upgrading to AI SDK 7

- Pass the logger as `telemetry: createQgridLogger(...)` instead of `experimental_telemetry`.
- Drop `metadata.qgridRunId`. The logger keys each run by AI SDK's per-call `callId`, so one logger can serve concurrent calls.
- Read the request-log ID from `result.finalStep.providerMetadata`. AI SDK 7 keeps the top-level `providerMetadata` only as a deprecated alias.
