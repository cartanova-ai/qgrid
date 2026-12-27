/**
 * @generated
 * API에서 동기화된 파일입니다. 직접 수정하지 마세요.
 */

import { z } from "zod";

// ─── Served models ───

// qgrid 가 실제로 서비스하는 텍스트 모델(provider 별 최신순).
// dispatcher 는 provider prefix 없는 모델을 라우팅하지 못하므로 항상 접두사를 포함한다.
// ai-sdk 의 QgridSupportedModel union 중 실제로 서비스되는 모델만 provider 별로 최신순 나열한다.
// sonamu sync 로 web 에 내려가 대시보드 채팅과 GPT-Live 위임 모델 선택이 쓰고, liveCall 이 위임 모델을
// 이 목록으로 검사한다. ai-sdk 와 공유하지 않으므로 모델을 추가하거나 퇴역시킬 때 ai-sdk union 도 함께 갱신한다.
export const QGRID_MODEL_GROUPS: { label: string; models: string[] }[] = [
  {
    label: "OpenAI",
    models: [
      "openai/gpt-6.3-astra",
      "openai/gpt-6.2-astra",
      "openai/gpt-6.2-sol",
      "openai/gpt-6-astra",
      "openai/gpt-6.1-sol",
      "openai/gpt-6.1-terra",
      "openai/gpt-6-sol",
      "openai/gpt-6-luna",
      "openai/gpt-5.6-terra",
      "openai/gpt-5.6-sol",
      "openai/gpt-5.6-luna",
    ],
  },
  {
    label: "Anthropic",
    models: [
      "anthropic/claude-fable-5-2",
      "anthropic/claude-fable-5-1",
      "anthropic/claude-fable-5",
      "anthropic/claude-opus-5-6",
      "anthropic/claude-opus-5-5",
      "anthropic/claude-opus-5",
      "anthropic/claude-sonnet-5-6",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-sonnet-5",
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-opus-4-8",
      "anthropic/claude-opus-4-7",
      "anthropic/claude-opus-4-6",
      "anthropic/claude-opus-4-5",
      "anthropic/claude-sonnet-4-6",
      "anthropic/claude-haiku-4-5",
    ],
  },
  {
    label: "Grok",
    // ai-sdk QgridGrokModel 의 구독 카탈로그 id(grok-4.7 이 기본). Grok 4.6/4.7 은 Build 모델로 라우팅된다.
    models: ["grok/grok-4.7", "grok/grok-4.7-build-fast", "grok/grok-4.6", "grok/grok-4.5"],
  },
  {
    label: "Antigravity",
    // 서버 호스트 `agy` CLI 가 서빙하는 Gemini base slug(effort 는 --effort 로 따로 준다).
    // 계정 플랜에 없는 모델(Neon·Carbon 은 Pro 이상)은 요청 시 400 으로 거부된다.
    models: [
      "antigravity/gemini-helium",
      "antigravity/gemini-4-hydrogen",
      "antigravity/gemini-4-neon",
      "antigravity/gemini-4-carbon",
    ],
  },
];

export const QGRID_MODELS = QGRID_MODEL_GROUPS.flatMap((group) => group.models);
const QGRID_MODEL_SET = new Set(QGRID_MODELS);

// ─── Query ───

export const Effort = z.enum(["low", "medium", "high"]);

export type Effort = z.infer<typeof Effort>;

export const QgridTool = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.unknown(),
});

export type QgridTool = z.infer<typeof QgridTool>;

// Observed image response values, distinct from requested generation hints.
export const ImageGenerationMetadata = z.object({
  route: z.enum(["codex-images", "codex-responses"]),
  model: z.string().optional(),
  background: z.string().optional(),
  quality: z.string().optional(),
  size: z.string().optional(),
  usage: z
    .object({
      input_tokens: z.number().nonnegative(),
      output_tokens: z.number().nonnegative(),
      total_tokens: z.number().nonnegative(),
      input_tokens_details: z
        .object({
          image_tokens: z.number().nonnegative(),
          text_tokens: z.number().nonnegative(),
          cached_tokens: z.number().nonnegative().optional(),
        })
        .optional(),
      output_tokens_details: z
        .object({
          image_tokens: z.number().nonnegative(),
          text_tokens: z.number().nonnegative(),
        })
        .optional(),
    })
    .optional(),
});

export type ImageGenerationMetadata = z.infer<typeof ImageGenerationMetadata>;

export const QgridContent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("tool-call"),
    toolCallId: z.string(),
    toolName: z.string(),
    input: z.string(),
  }),
  z.object({
    type: z.literal("image"),
    // Base64 image bytes; older responses without mediaType are PNG.
    data: z.string(),
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]).optional(),
    revisedPrompt: z.string().nullish(),
    generation: ImageGenerationMetadata.optional(),
  }),
]);

export type QgridContent = z.infer<typeof QgridContent>;

export const FinishReason = z.enum(["stop", "tool-calls"]);

export type FinishReason = z.infer<typeof FinishReason>;

export const Verbosity = z.enum(["low", "medium", "high"]);

export type Verbosity = z.infer<typeof Verbosity>;

export const ReasoningSummary = z.enum(["auto", "concise", "detailed", "none"]);

export type ReasoningSummary = z.infer<typeof ReasoningSummary>;

export const ServiceTier = z.enum(["fast", "flex"]);

export type ServiceTier = z.infer<typeof ServiceTier>;

export const ImageGenerationQuality = z.enum(["low", "medium", "high"]);

export type ImageGenerationQuality = z.infer<typeof ImageGenerationQuality>;

// Subscription-backend hints, not public Images API resolution guarantees.
export const ImageGenerationSize = z.union([
  z.literal("auto"),
  z
    .string()
    .regex(/^[1-9]\d*x[1-9]\d*$/)
    .refine(
      (size) => size.split("x").every((edge) => Number.isSafeInteger(Number(edge))),
      "Image dimensions must be positive safe integers",
    ),
]);

export type ImageGenerationSize = z.infer<typeof ImageGenerationSize>;

export const ImageGenerationOptions = z
  .object({
    quality: ImageGenerationQuality.optional(),
    size: ImageGenerationSize.optional(),
    background: z.enum(["auto", "opaque", "transparent"]).optional(),
    outputFormat: z.enum(["png", "jpeg", "webp"]).optional(),
  })
  .refine(
    (options) =>
      options.background !== "transparent" ||
      !options.outputFormat ||
      options.outputFormat === "png",
    { message: "Transparent image generation only supports PNG output", path: ["outputFormat"] },
  );

export type ImageGenerationOptions = z.infer<typeof ImageGenerationOptions>;

export const QgridInputPart = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string(),
    text_elements: z.array(z.never()).default([]),
  }),
  z.object({
    type: z.literal("image"),
    url: z.string(),
  }),
]);

export type QgridInputPart = z.infer<typeof QgridInputPart>;

export const MAX_QUERY_TIMEOUT_MS = 30 * 60_000;
export const QueryTimeoutMs = z.number().int().positive().max(MAX_QUERY_TIMEOUT_MS);

// ─── Run Lifecycle Context (SDK ↔ Server contract) ───

// OpenAI cache affinity 좌표(구 codex thread 좌표). prompt_cache_key 를 고정해
// OpenAI prompt caching 을 살리기 위한 핸들. 서버가 발급하고 클라가 다음 요청에 그대로 회송한다.
// 핸들 미전송 시 기존 "매 turn 새 thread + history inject" 동작으로 폴백(QgridRunContext 참조).
export const QgridThreadCoord = z.object({
  workerId: z.number(), // 고정 라우팅 (thread 는 worker 프로세스 메모리에만 존재)
  threadId: z.string(), // opaque cache affinity key = prompt_cache_key
  epoch: z.number(), // worker spawn 카운터. restart 로 thread 증발 감지
  systemHash: z.string(), // system_prompt 해시. 다른 대화 오접속 방지
});

export type QgridThreadCoord = z.infer<typeof QgridThreadCoord>;

export const QgridRunContext = z.object({
  // tool-call run을 계속할 때만 발급. 일반 대화는 threadCoord 만 왕복.
  requestLogId: z.number().optional(),
  threadCoord: QgridThreadCoord.optional(),
});

export type QgridRunContext = z.infer<typeof QgridRunContext>;

export const QgridToolResultInput = z.object({
  toolCallId: z.string(),
  toolName: z.string().optional(),
  output: z.string(),
  isError: z.boolean().optional(),
});

export type QgridToolResultInput = z.infer<typeof QgridToolResultInput>;

// Opaque per-provider namespaces forwarded to the dispatcher. Only grok/* models read `xai`;
// other providers ignore it (the AI SDK already warns and drops it for non-grok ids).
export const XaiQueryProviderOptions = z.object({
  serviceTier: z.enum(["default", "priority"]).optional(),
  parallelToolCalls: z.boolean().optional(),
});

export type XaiQueryProviderOptions = z.infer<typeof XaiQueryProviderOptions>;

export const QueryProviderOptions = z.object({
  xai: XaiQueryProviderOptions.optional(),
});

export type QueryProviderOptions = z.infer<typeof QueryProviderOptions>;

export const XaiProviderMetadata = z.object({
  costInUsdTicks: z.number().optional(),
  contextWindow: z.number().optional(),
});

export type XaiProviderMetadata = z.infer<typeof XaiProviderMetadata>;

export const QueryProviderMetadata = z.object({
  xai: XaiProviderMetadata.optional(),
});

export type QueryProviderMetadata = z.infer<typeof QueryProviderMetadata>;

export const QueryInput = z.looseObject({
  system: z.string().optional(),
  prompt: z.string(),
  input: z.array(QgridInputPart).optional(),
  model: z.string().optional(),
  timeout: QueryTimeoutMs.optional(),
  jsonSchema: z.string().optional(),
  tools: z.array(QgridTool).optional(),
  // The turn must call one of `tools`. Omitted: the model may also answer.
  toolChoice: z.literal("required").optional(),
  // Boolean literals keep Sonamu's HTTP caster from accepting "true"/"false" strings.
  thinking: z.union([z.literal(true), z.literal(false)]).optional(),
  effort: z.string().optional(),
  verbosity: Verbosity.optional(),
  reasoningSummary: ReasoningSummary.optional(),
  serviceTier: ServiceTier.optional(),
  history: z.string().optional(),
  projectName: z.string().optional(),
  // raw/dashboard와 공개 AI SDK providerOptions.qgrid.tokenName이 공유하는 지정 주소.
  tokenName: z.string().optional(),
  // SDK-derived opaque affinity. It is intentionally distinct from the caller's sessionKey.
  cacheAffinityKey: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  // 생략하면 로깅한다. false는 request log 쓰기만 끄고 dispatch/thread는 유지한다.
  logger: z.boolean().optional(),
  runContext: QgridRunContext.optional(),
  toolResults: z.array(QgridToolResultInput).optional(),
  // OpenAI only, non-stream: true requires an image; auto permits text or native image tools.
  imageGeneration: z.union([z.boolean(), z.literal("auto")]).optional(),
  // qgrid 가격 추정 및 Codex 이미지 요청 힌트. 이미지 모델은 gpt-image-2 로 고정 가정한다.
  imageGenerationOptions: ImageGenerationOptions.optional(),
  providerOptions: QueryProviderOptions.optional(),
});

export type QueryInput = z.infer<typeof QueryInput>;

export const ModelFallback = z.object({
  trigger: z.literal("refusal"),
  fromModel: z.string(),
  toModel: z.string(),
  category: z.string().optional(),
  explanation: z.string().optional(),
});

export type ModelFallback = z.infer<typeof ModelFallback>;

export const CostSource = z.enum(["provider", "pricing_table", "mixed"]);

export type CostSource = z.infer<typeof CostSource>;

export const QueryOutput = z.object({
  requestLogId: z.number().optional(),
  text: z.string(),
  content: z.array(QgridContent),
  finishReason: FinishReason,
  tokenName: z.string().optional(),
  model: z.string().optional(),
  requestedModel: z.string().optional(),
  modelFallbacks: z.array(ModelFallback).optional(),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    reasoning_tokens: z.number(),
    cache_creation_input_tokens: z.number(),
    cache_creation_5m_input_tokens: z.number().optional(),
    cache_creation_1h_input_tokens: z.number().optional(),
    cache_read_input_tokens: z.number(),
  }),
  durationMs: z.number(),
  ttftMs: z.number(),
  costUsd: z.number(),
  costSource: CostSource,
  providerMetadata: QueryProviderMetadata.optional(),
  runContext: QgridRunContext.optional(),
});

export type QueryOutput = z.infer<typeof QueryOutput>;

// ─── Stream Events ───

export const StreamEvents = z.object({
  delta: z.object({ text: z.string() }),
  toolCall: z.object({
    toolCallId: z.string(),
    toolName: z.string(),
    input: z.string(),
  }),
  done: z.object({
    requestLogId: z.number().optional(),
    text: z.string(),
    model: z.string().optional(),
    requestedModel: z.string().optional(),
    modelFallbacks: z.array(ModelFallback).optional(),
    tokenName: z.string().optional(),
    finishReason: FinishReason,
    usage: z.object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      reasoning_tokens: z.number(),
      cache_creation_input_tokens: z.number(),
      cache_creation_5m_input_tokens: z.number().optional(),
      cache_creation_1h_input_tokens: z.number().optional(),
      cache_read_input_tokens: z.number(),
    }),
    durationMs: z.number(),
    ttftMs: z.number(),
    costUsd: z.number(),
    costSource: CostSource,
    providerMetadata: QueryProviderMetadata.optional(),
    content: z.array(QgridContent),
    runContext: QgridRunContext.optional(),
  }),
  error: z.object({ message: z.string() }),
});

export type StreamEvents = z.infer<typeof StreamEvents>;

// --- Grok media and voice ---

const MiB = 1024 * 1024;

// Fastify bodyLimit for every JSON request; sonamu.config.ts reads it from here. Sized so a ~5 MB
// compressed recording still fits once a browser decodes it to the 24 kHz PCM16 WAV that OpenAI
// realtime transcription requires (19 MiB holds about 6.9 minutes).
export const REQUEST_BODY_LIMIT_BYTES = 26 * MiB;

// Media rides inside that JSON body as base64 (4 chars per 3 bytes), so a 26 MiB body carries at
// most 26 MiB x 3/4 = 19.5 MiB of decoded bytes; 0.5 MiB is left for the prompt, options and JSON
// framing. The same budget bounds the audio clip, each inline image, and the sum of a request's
// inline images, so every request the schema accepts also fits the transport.
export const MEDIA_MAX_INLINE_BYTES = 19 * MiB;
const MEDIA_MAX_INLINE_LABEL = `${MEDIA_MAX_INLINE_BYTES / MiB} MiB`;
export const MEDIA_MAX_REFERENCE_IMAGES = 5;

const IMAGE_DATA_URL_PREFIXES = [
  "data:image/png;base64,",
  "data:image/jpeg;base64,",
  "data:image/webp;base64,",
] as const;

const IMAGE_DATA_URL_TEST = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]*={0,2}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function dataUrlPayloadStart(value: string, prefixes: readonly string[]): number {
  for (const prefix of prefixes) {
    if (value.startsWith(prefix)) return prefix.length;
  }

  return -1;
}

function base64DecodedBytesAt(value: string, start: number): number {
  const len = value.length - start;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;

  return Math.floor((len * 3) / 4) - padding;
}

function base64DecodedBytes(data: string): number {
  return base64DecodedBytesAt(data, 0);
}

/** Decoded bytes of the inline (data URL) images among `refs`; https URLs cost nothing here. */
function inlineImageBytes(refs: ReadonlyArray<string | undefined>): number {
  let total = 0;

  for (const ref of refs) {
    if (ref === undefined) continue;
    const start = dataUrlPayloadStart(ref, IMAGE_DATA_URL_PREFIXES);

    if (start >= 0 && (ref.length - start) % 4 === 0) {
      total += base64DecodedBytesAt(ref, start);
    }
  }

  return total;
}

const INLINE_IMAGES_TOTAL_MESSAGE = `inline images exceed ${MEDIA_MAX_INLINE_LABEL} in total`;

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// An https URL (fetched by xAI, never by qgrid) or a base64 image data URL within
// MEDIA_MAX_INLINE_BYTES.
export const MediaImageRef = z
  .string()
  .min(1)
  .superRefine((value, ctx) => {
    if (value.startsWith("data:")) {
      const start = dataUrlPayloadStart(value, IMAGE_DATA_URL_PREFIXES);

      if (start < 0 || (value.length - start) % 4 !== 0 || !IMAGE_DATA_URL_TEST.test(value)) {
        ctx.addIssue({
          code: "custom",
          message: "image data URLs must be base64 image/png, image/jpeg or image/webp",
        });
      } else if (base64DecodedBytesAt(value, start) > MEDIA_MAX_INLINE_BYTES) {
        ctx.addIssue({
          code: "custom",
          message: `image data URL exceeds ${MEDIA_MAX_INLINE_LABEL}`,
        });
      }

      return;
    }

    if (!isHttpsUrl(value)) {
      ctx.addIssue({ code: "custom", message: "image URLs must use https or a data URL" });
    }
  });

const GrokModelId = z.string().regex(/^grok\/[A-Za-z0-9._-]+$/, "model must be grok/<id>");

// generateImages: Grok 이미지 모델 또는 agy 경로의 antigravity/nano-banana(ANTIGRAVITY_IMAGE_MODEL).
const ImageModelId = z
  .string()
  .regex(
    /^(?:grok\/[A-Za-z0-9._-]+|antigravity\/nano-banana)$/,
    "model must be grok/<id> or antigravity/nano-banana",
  );

const MediaCallOptions = {
  // Exact token address (grok/<name>), same contract as QueryInput.tokenName.
  tokenName: z.string().optional(),
  projectName: z.string().optional(),
  // false writes no request log, as for query.
  logger: z.boolean().optional(),
};

export const GenerateImagesInput = z
  .object({
    model: ImageModelId,
    prompt: z.string().min(1),
    n: z.number().int().min(1).max(3).optional(),
    aspectRatio: z.string().min(1).max(16).optional(),
    resolution: z.string().min(1).max(16).optional(),
    quality: z.string().min(1).max(16).optional(),
    outputFormat: z.enum(["png", "jpeg", "webp"]).optional(),
    // antigravity/nano-banana only: asked for in the prompt, so check images[].transparent.
    background: z.literal("transparent").optional(),
    // Present: /images/edits with these references; absent: /images/generations.
    referenceImages: z.array(MediaImageRef).min(1).max(MEDIA_MAX_REFERENCE_IMAGES).optional(),
    ...MediaCallOptions,
  })
  .refine((input) => inlineImageBytes(input.referenceImages ?? []) <= MEDIA_MAX_INLINE_BYTES, {
    message: INLINE_IMAGES_TOTAL_MESSAGE,
    path: ["referenceImages"],
  });

export type GenerateImagesInput = z.infer<typeof GenerateImagesInput>;

export const MediaCostSource = z.enum(["provider", "pricing_table"]);

export type MediaCostSource = z.infer<typeof MediaCostSource>;

export const GenerateImagesOutput = z.object({
  requestLogId: z.number().optional(),
  model: z.string(),
  tokenName: z.string(),
  images: z.array(
    z.object({
      b64: z.string(),
      mimeType: z.string(),
      revisedPrompt: z.string().optional(),
      // Only when background was requested: whether the PNG really has transparent pixels.
      transparent: z.boolean().optional(),
    }),
  ),
  usage: z.object({
    imageCount: z.number(),
    costInUsdTicks: z.number().optional(),
  }),
  // Absent when xAI reported no cost and the model has no catalog price.
  costUsd: z.number().optional(),
  costSource: MediaCostSource.optional(),
});

export type GenerateImagesOutput = z.infer<typeof GenerateImagesOutput>;

export const VideoStartInput = z
  .object({
    model: GrokModelId,
    prompt: z.string().min(1),
    duration: z.number().int().min(1).max(15).optional(),
    aspectRatio: z.string().min(1).max(16).optional(),
    resolution: z.enum(["480p", "720p", "1080p"]).optional(),
    image: MediaImageRef.optional(),
    lastFrame: MediaImageRef.optional(),
    referenceImages: z.array(MediaImageRef).min(1).max(MEDIA_MAX_REFERENCE_IMAGES).optional(),
    // edit-video and extend-video need a source video, which qgrid does not accept.
    mode: z.enum(["reference-to-video"]).optional(),
    ...MediaCallOptions,
  })
  .refine((input) => input.mode !== "reference-to-video" || input.referenceImages !== undefined, {
    message: "reference-to-video needs at least one referenceImages entry",
    path: ["referenceImages"],
  })
  // Every inline image shares the one request body.
  .refine(
    (input) =>
      inlineImageBytes([input.image, input.lastFrame, ...(input.referenceImages ?? [])]) <=
      MEDIA_MAX_INLINE_BYTES,
    { message: INLINE_IMAGES_TOTAL_MESSAGE, path: ["referenceImages"] },
  );

export type VideoStartInput = z.infer<typeof VideoStartInput>;

export const VideoStartOutput = z.object({
  // Unguessable server-side handle; polling must present the same projectName as the start.
  jobHandle: z.string(),
  model: z.string(),
  requestLogId: z.number().optional(),
});

export type VideoStartOutput = z.infer<typeof VideoStartOutput>;

export const VideoStatusInput = z.object({
  jobHandle: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  projectName: z.string().optional(),
});

export type VideoStatusInput = z.infer<typeof VideoStatusInput>;

export const VideoStatusOutput = z.object({
  status: z.enum(["pending", "done", "failed"]),
  // The upstream api.x.ai URL, returned unchanged; qgrid never fetches or stores the video.
  url: z.string().optional(),
  mimeType: z.literal("video/mp4"),
  durationSec: z.number().optional(),
  costInUsdTicks: z.number().optional(),
  costUsd: z.number().optional(),
  error: z.string().optional(),
  requestLogId: z.number().optional(),
});

export type VideoStatusOutput = z.infer<typeof VideoStatusOutput>;

// Voice endpoints accept Grok and OpenAI ids; the frame routes by prefix.
const VoiceModelId = z
  .string()
  .regex(/^(grok|openai)\/[A-Za-z0-9._-]+$/, "model must be grok/<id> or openai/<id>");

export const TranscribeInput = z.object({
  model: VoiceModelId.optional(),
  // Base64 audio bytes (no data: prefix), at most MEDIA_MAX_INLINE_BYTES decoded.
  audio: z
    .string()
    .min(1)
    .refine((value) => value.length % 4 === 0 && BASE64.test(value), "audio must be base64")
    .refine(
      (value) => base64DecodedBytes(value) <= MEDIA_MAX_INLINE_BYTES,
      `audio exceeds ${MEDIA_MAX_INLINE_LABEL}`,
    ),
  mediaType: z.string().regex(/^audio\/[A-Za-z0-9.+-]+$/, "mediaType must be audio/*"),
  language: z.string().min(1).max(16).optional(),
  // OpenAI realtime transcription only: domain vocabulary or style hint for the model.
  // Honored by gpt-4o-mini-transcribe, gpt-4o-transcribe, gpt-transcribe, gpt-live-transcribe.
  // gpt-realtime-whisper rejects it (400 before the upstream call); whisper-1 accepts it but the
  // upstream ignores it, so spelling is not steered.
  prompt: z.string().min(1).max(2_000).optional(),
  ...MediaCallOptions,
});

export type TranscribeInput = z.infer<typeof TranscribeInput>;

// ─── Streaming transcription (WebSocket /api/qgrid/transcribeStream) ───

/** One second of 24 kHz PCM16 is 48,000 bytes, 64,000 base64 characters; frames are capped there. */
const STREAM_AUDIO_MAX_BASE64 = 64_000;

export const TranscribeStreamStart = z.object({
  // openai/ only: the realtime transcription socket. Default openai/gpt-live-transcribe, the one
  // model that streams text while audio is still arriving.
  model: z
    .string()
    .regex(/^openai\/[A-Za-z0-9._-]+$/, "model must be openai/<id>")
    .optional(),
  language: z.string().min(1).max(16).optional(),
  prompt: z.string().min(1).max(2_000).optional(),
  // Mono PCM16 at this rate; 16 kHz is resampled to the upstream 24 kHz.
  sampleRate: z.union([z.literal(16_000), z.literal(24_000)]),
  // When the server ends a segment on quiet (defaults 1500 / 600 / 2000 ms): after pauseMs of quiet
  // once the segment holds minSpeechMs of speech, or after longPauseMs of quiet with any speech.
  // Callers that judge end of turn themselves can cut short (e.g. 300 / 300 / 0) and join segments.
  commit: z
    .object({
      pauseMs: z.number().int().min(200).max(5_000).optional(),
      longPauseMs: z.number().int().min(200).max(5_000).optional(),
      minSpeechMs: z.number().int().min(0).max(5_000).optional(),
    })
    .optional(),
  ...MediaCallOptions,
});

export type TranscribeStreamStart = z.infer<typeof TranscribeStreamStart>;

export const TranscribeStreamInEvents = z.object({
  // First message; audio before it is rejected.
  start: TranscribeStreamStart,
  // Base64 mono PCM16 at start.sampleRate, about 100 ms per frame, at most one second.
  audio: z.object({
    pcm: z
      .string()
      .min(1)
      .max(STREAM_AUDIO_MAX_BASE64)
      .refine((value) => value.length % 4 === 0 && BASE64.test(value), "pcm must be base64"),
  }),
  // Ends the current segment now; the server also ends segments at pauses and every 20 s.
  commit: z.object({}),
  // Finishes the stream: the last segment is committed and its transcript awaited before done.
  stop: z.object({}),
});

export type TranscribeStreamInEvents = z.infer<typeof TranscribeStreamInEvents>;

export const TranscribeStreamOutEvents = z.object({
  ready: z.object({
    model: z.string(),
    tokenName: z.string(),
    requestLogId: z.number().optional(),
  }),
  // Text appended to a segment that is still being spoken.
  delta: z.object({ segmentId: z.string(), text: z.string() }),
  // A finished segment; times are milliseconds of audio received in this stream.
  segment: z.object({
    segmentId: z.string(),
    text: z.string(),
    startMs: z.number(),
    endMs: z.number(),
  }),
  // fatal: the stream is over and the socket closes.
  error: z.object({ message: z.string(), fatal: z.boolean() }),
  done: z.object({
    audioMs: z.number(),
    segments: z.number(),
    requestLogId: z.number().optional(),
  }),
});

export type TranscribeStreamOutEvents = z.infer<typeof TranscribeStreamOutEvents>;

const TranscribedWord = z.object({
  text: z.string(),
  start: z.number(),
  end: z.number(),
});

export const TranscribeOutput = z.object({
  text: z.string(),
  language: z.string().optional(),
  durationSec: z.number().optional(),
  model: z.string(),
  tokenName: z.string(),
  requestLogId: z.number().optional(),
  // Each heard word with its [start, end] seconds. Grok times its own transcript; for OpenAI qgrid's
  // aligner places the transcript in the input audio (omitted without the aligner model, or when the
  // clip is too long to align).
  words: z.array(TranscribedWord).optional(),
});

export type TranscribeOutput = z.infer<typeof TranscribeOutput>;

// Voice ids, default first. Synced to the dashboard; the AI SDK mirrors them (voices.ts).
// OpenAI realtime speech presets (Codex v2 list, protocol.rs); the server rejects any other.
export const OPENAI_SPEECH_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
] as const;

// GPT-Live voices (Codex v3 list, RealtimeVoicesList::builtin). Any other voice still gets a 201
// from /calls, but the session never starts (sideband 404), so the server rejects it first.
export const OPENAI_LIVE_VOICES = [
  "cove",
  "juniper",
  "maple",
  "spruce",
  "ember",
  "vale",
  "breeze",
  "arbor",
  "sol",
  "aube",
  "bubbie",
  "haetsal",
  "hanul",
  "himari",
  "leher",
  "miko",
  "neer",
  "porto",
  "rindo",
  "rio",
  "rivage",
  "selva",
  "sonna",
  "tinta",
  "viola",
] as const;

// Grok /tts voices xAI lists for the subscription token (2026-11-06). Not validated: other ids
// pass through to xAI.
export const GROK_TTS_VOICES = {
  female: ["ara", "aurora", "carina", "celeste", "eve", "iris", "liora", "luna", "ursa"],
  male: [
    "altair",
    "atlas",
    "castor",
    "cosmo",
    "helios",
    "helix",
    "kepler",
    "leo",
    "lumen",
    "lux",
    "naksh",
    "orion",
    "perseus",
    "rex",
    "rigel",
    "sal",
    "sirius",
    "zagan",
    "zenith",
  ],
} as const;

export const SpeakInput = z.object({
  model: VoiceModelId.optional(),
  text: z.string().min(1).max(15_000),
  voice: z.string().min(1).max(64).optional(),
  language: z.string().min(1).max(16).optional(),
  format: z.enum(["mp3", "wav", "pcm", "mulaw", "alaw"]).optional(),
  // OpenAI realtime speech only: style guidance appended to the verbatim-repeat instruction.
  instructions: z.string().min(1).max(2_000).optional(),
  // Grok only: speaking rate, xAI's documented 0.7–1.5 (1 = normal).
  speed: z.number().min(0.7).max(1.5).optional(),
  // Per-character timing in the output (`audioTimestamps`). Grok returns it natively; for OpenAI
  // realtime (no timing data) qgrid force-aligns the text to the generated audio with its built-in
  // aligner (`timestampsSource: "aligned"`; without the aligner model, `timestampsError`).
  withTimestamps: z.boolean().optional(),
  ...MediaCallOptions,
});

export type SpeakInput = z.infer<typeof SpeakInput>;

export const SpeakOutput = z.object({
  // Base64 audio bytes.
  audio: z.string(),
  mimeType: z.string(),
  tokenName: z.string(),
  requestLogId: z.number().optional(),
  // Only with `withTimestamps`: input characters (spaces, punctuation, tags included) and the
  // `[start, end]` seconds of each, index-aligned; named as @ai-sdk/xai exposes them.
  audioTimestamps: z
    .object({
      graphChars: z.array(z.string()),
      graphTimes: z.array(z.tuple([z.number(), z.number()])),
    })
    .optional(),
  durationSec: z.number().optional(),
  // "provider" when the TTS provider timed the audio itself, "aligned" when qgrid's aligner placed
  // the text in the audio.
  timestampsSource: z.enum(["provider", "aligned"]).optional(),
  // Set when timestamps were requested but could not be produced; the audio is still returned.
  timestampsError: z.string().optional(),
});

export type SpeakOutput = z.infer<typeof SpeakOutput>;

// GPT-Live voice conversation (openai/gpt-live-1). The caller's WebRTC peer makes the SDP offer;
// qgrid exchanges it with the subscription token and returns the answer, then logs the
// conversation when the session ends. Audio flows between the caller and OpenAI only. The caller
// ends the session by sending {"type":"session.close"} on its "oai-events" data channel; a dropped
// peer keeps the session (and its billed time) running for about 30 s.
// An earlier conversation the session starts from: a past live session's turns or a text chat
// alike. Measured on the subscription route (2026-11-10): past 128 items, or with a system role,
// OpenAI accepts the call but never starts the session; 1,000,000 characters still opened.
export const LiveHistoryItem = z.object({
  role: z.enum(["user", "assistant", "developer"]),
  text: z.string().min(1),
});

export type LiveHistoryItem = z.infer<typeof LiveHistoryItem>;

export const LiveCallInput = z.object({
  model: z.literal("openai/gpt-live-1").optional(),
  sdp: z
    .string()
    .startsWith("v=0", "sdp must be an SDP offer")
    .max(64 * 1024),
  // One of the live voices (cove by default); the realtime TTS voices do not apply.
  voice: z.string().min(1).max(64).optional(),
  instructions: z.string().min(1).max(8_000).optional(),
  history: z
    .array(LiveHistoryItem)
    .max(128, "history holds at most 128 items")
    .refine(
      (items) => items.reduce((total, item) => total + item.text.length, 0) <= 1_000_000,
      "history text exceeds 1,000,000 characters",
    )
    .optional(),
  // What the voice hands off (lookups, reasoning) runs as a qgrid query on this model, chosen per
  // session: any served model in QGRID_MODELS (default openai/gpt-6-luna at low effort).
  // webSearch turns on the provider's hosted web search (openai/ and grok/ only).
  delegation: z
    .object({
      model: z
        .string()
        .refine((id) => QGRID_MODEL_SET.has(id), "model must be one of QGRID_MODELS")
        .optional(),
      effort: Effort.optional(),
      webSearch: z.boolean().optional(),
    })
    .optional(),
  ...MediaCallOptions,
});

export type LiveCallInput = z.infer<typeof LiveCallInput>;

export const LiveCallOutput = z.object({
  // The SDP answer for the caller's peer connection.
  sdp: z.string(),
  callId: z.string(),
  model: z.string(),
  voice: z.string(),
  tokenName: z.string(),
  requestLogId: z.number().optional(),
});

export type LiveCallOutput = z.infer<typeof LiveCallOutput>;

// ─── Run Lifecycle ───

export const CreateRunInput = z.object({
  userPrompt: z.string(),
  systemPrompt: z.string().optional(),
  modelName: z.string().optional(),
  effort: z.string().optional(),
  projectName: z.string().optional(),
  history: z.string().optional(),
  isStructured: z.boolean().optional(),
  jsonSchema: z.string().nullable().optional(),
});

export type CreateRunInput = z.infer<typeof CreateRunInput>;

export const AppendStepInput = z.object({
  requestLogId: z.number(),
  stepIndex: z.number(),
  type: z.enum(["generate", "tool_call"]),
  modelName: z.string().optional(),
  requestedModelName: z.string().optional(),
  fallbackCount: z.number().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(),
  cacheCreation5mTokens: z.number().optional(),
  cacheCreation1hTokens: z.number().optional(),
  costUsd: z.number().optional(),
  costSource: CostSource.optional(),
  durationMs: z.number().optional(),
  ttftMs: z.number().nullable().optional(),
  finishReason: z.string().optional(),
  reasoningText: z.string().optional(),
  reasoningTokens: z.number().optional(),
  toolCallIndex: z.number().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  toolArgs: z.string().optional(),
  toolResult: z.string().optional(),
  toolDurationMs: z.number().optional(),
  error: z.string().optional(),
});

export type AppendStepInput = z.infer<typeof AppendStepInput>;

export const FinishRunInput = z.object({
  requestLogId: z.number(),
  status: z.enum(["succeeded", "error", "aborted"]),
  response: z.string().optional(),
  tokenName: z.string().optional(),
  modelName: z.string().optional(),
  requestedModelName: z.string().optional(),
  fallbackCount: z.number().optional(),
  totalInputTokens: z.number().optional(),
  totalOutputTokens: z.number().optional(),
  totalCacheReadTokens: z.number().optional(),
  totalCacheCreationTokens: z.number().optional(),
  totalCacheCreation5mTokens: z.number().optional(),
  totalCacheCreation1hTokens: z.number().optional(),
  costUsd: z.number().optional(),
  costSource: CostSource.optional(),
  totalDurationMs: z.number().optional(),
  history: z.string().optional(),
  errorMessage: z.string().optional(),
  responseJsonOk: z.boolean().optional(),
});

export type FinishRunInput = z.infer<typeof FinishRunInput>;

// ─── Token Management ───

export const TokenStats = z.object({
  token: z.string(),
  name: z.string(),
  provider: z.string(),
  requests: z.number(),
});

export type TokenStats = z.infer<typeof TokenStats>;

export const TokenTotalCost = z.object({
  usd: z.number(),
  unknownImageCostCount: z.number(),
  unknownCostCount: z.number(),
});

export type TokenTotalCost = z.infer<typeof TokenTotalCost>;

export const TotalCostByTokenResponse = z.object({
  byToken: z.record(z.string(), TokenTotalCost),
});

export type TotalCostByTokenResponse = z.infer<typeof TotalCostByTokenResponse>;

// ─── OAuth ───

export const OAuthStartResult = z.object({
  authUrl: z.string(),
  // redirect: 브라우저 자동 복귀(루프백 접속). code: 콘솔 콜백 + 코드 붙여넣기(원격 접속).
  // OpenAI 원격 경로는 등록된 loopback callback URL 전체를 붙여넣는 code 모드를 쓴다.
  mode: z.enum(["redirect", "code"]),
});

export type OAuthStartResult = z.infer<typeof OAuthStartResult>;

// Grok device-code login (RFC 8628). The web shows userCode/verificationUri and polls
// oauthPollGrokDevice every `interval` seconds until `added` or an error.
export const GrokDeviceCodeStart = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  verificationUriComplete: z.string().optional(),
  expiresIn: z.number(),
  interval: z.number(),
});

export type GrokDeviceCodeStart = z.infer<typeof GrokDeviceCodeStart>;

export const GrokDevicePollResult = z.object({
  status: z.enum(["pending", "slow_down", "added"]),
  name: z.string().optional(),
  // Seconds to wait before the next poll; grows on slow_down.
  intervalSec: z.number().optional(),
});

export type GrokDevicePollResult = z.infer<typeof GrokDevicePollResult>;

const RateWindow = z
  .object({
    utilization: z.number().nullable(),
    resetsAt: z.string().nullable(),
    windowDurationMins: z.number().nullable().optional(),
  })
  .nullable();

export const UsageResponse = z.object({
  error: z.string().optional(),
  provider: z.string().optional(),
  fiveHour: RateWindow.optional(),
  sevenDay: RateWindow.optional(),
  // Grok: billing period label (USAGE_PERIOD_TYPE_WEEKLY|MONTHLY); the window itself is in sevenDay.
  periodType: z.string().nullable().optional(),
  tier: z.string().nullable().optional(),
  // Grok D6: on-demand billing enabled at xAI excludes the token from routing.
  onDemandExcluded: z.boolean().optional(),
  // Grok: Zero Data Retention at xAI excludes the token from video only (plan §11).
  zdrVideoExcluded: z.boolean().optional(),
  // Grok: token-window keepalive does not apply; the UI says so.
  keepaliveApplicable: z.boolean().optional(),
});

export type UsageResponse = z.infer<typeof UsageResponse>;

// ─── Health ───

export const SubscriberStatus = z.object({
  connected: z.boolean(),
  connectedAt: z.date().nullable(),
  lastReconcileAt: z.date().nullable(),
  attempt: z.number(),
});

export type SubscriberStatus = z.infer<typeof SubscriberStatus>;

export const ProviderStartupState = z.enum(["starting", "ready", "failed"]);

export type ProviderStartupState = z.infer<typeof ProviderStartupState>;

export const HealthResponse = z.object({
  status: z.string(),
  activeTokens: z.number(),
  subscriber: SubscriberStatus.nullable(),
  // HTTP 리스닝은 dispatcher 기동보다 먼저 열린다. 200 응답만으로는 요청을 처리할 수
  // 있는지 알 수 없어 provider 별 준비 상태를 함께 노출한다.
  ready: z.boolean(),
  providers: z.object({
    openai: ProviderStartupState,
    anthropic: ProviderStartupState,
    grok: ProviderStartupState.optional(),
    antigravity: ProviderStartupState.optional(),
  }),
});

export type HealthResponse = z.infer<typeof HealthResponse>;

// ─── Antigravity ───
//
// 대시보드 Antigravity 카드가 읽는 서버 `agy` CLI 상태와 계정 로그인 안내. secret 은 없다. 로그인 명령에는
// 계정 슬롯 경로가 들어가지만 운영자가 서버에서 그대로 실행해야 하는 값이다.

export const AntigravityCliStatus = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), version: z.string(), settingsWarnings: z.array(z.string()) }),
  z.object({ kind: z.literal("missing"), reason: z.string() }),
  z.object({ kind: z.literal("outdated"), version: z.string(), minVersion: z.string() }),
  // settings.json 이 qgrid 격리·비용 계약을 깬다(useG1Credits / toolPermission). 등록·생성 거부.
  z.object({
    kind: z.literal("unsafe_settings"),
    version: z.string(),
    reasons: z.array(z.string()),
  }),
]);

export type AntigravityCliStatus = z.infer<typeof AntigravityCliStatus>;

export const AntigravityStatusResponse = z.object({
  // 서버 프로세스 HOME 기준. 계정 슬롯의 settings 문제는 그 계정 요청·연결에서 드러난다.
  cli: AntigravityCliStatus.nullable(),
  // QGRID_ANTIGRAVITY_HOME_DIR 이 설정돼 계정을 여러 개 추가할 수 있는지.
  accountsEnabled: z.boolean(),
  // 계정 슬롯 행마다 서버 터미널에서 실행할 로그인 명령. 대시보드 로그인의 대안이다.
  loginCommands: z.array(z.object({ tokenId: z.number(), command: z.string() })),
});

export type AntigravityStatusResponse = z.infer<typeof AntigravityStatusResponse>;

export const AntigravityRegisterResult = z.object({
  // true 면 기존 행을 재연결(갱신)한 것이다.
  reconnected: z.boolean(),
});

export type AntigravityRegisterResult = z.infer<typeof AntigravityRegisterResult>;

export const AntigravityAccountCreated = z.object({
  tokenId: z.number(),
  // 서버(컨테이너 안)에서 실행할 로그인 명령. 대시보드 로그인의 대안이다.
  loginCommand: z.string(),
});

export type AntigravityAccountCreated = z.infer<typeof AntigravityAccountCreated>;

export const AntigravityLoginStart = z.object({
  // 새 탭에서 열 Google 로그인 URL. 로그인 뒤 받은 코드나 콜백 URL 을 completeAntigravityLogin 에 넘긴다.
  loginUrl: z.string(),
  // 대기 중인 로그인이 버려지는 시각(epoch ms).
  expiresAt: z.number(),
});

export type AntigravityLoginStart = z.infer<typeof AntigravityLoginStart>;

// ─── Model catalog (GET /api/qgrid/models) ───

// USD per 1M tokens, from the same table that prices request logs.
export const CatalogTokenPricing = z.object({
  input: z.number(),
  output: z.number(),
  cachedInput: z.number(),
  // Cache write without a TTL breakdown, then Anthropic's 5-minute and 1-hour rates.
  cacheWrite: z.number().optional(),
  cacheWrite5m: z.number().optional(),
  cacheWrite1h: z.number().optional(),
  // Over `threshold` input tokens the whole request is billed at these multipliers.
  longContext: z
    .object({
      threshold: z.number(),
      inputMultiplier: z.number(),
      cachedInputMultiplier: z.number(),
      outputMultiplier: z.number(),
    })
    .optional(),
  // Multiplier on every rate with serviceTier "fast".
  fastMultiplier: z.number().optional(),
});

export type CatalogTokenPricing = z.infer<typeof CatalogTokenPricing>;

export const CatalogTextModel = z.object({
  id: z.string(),
  provider: z.string(),
  // The provider has started and has at least one active token.
  available: z.boolean(),
  pricing: CatalogTokenPricing,
  // Reasoning effort values the model accepts, lowest first.
  efforts: z.array(z.string()),
  // Whether user-message and tool-result images reach the model (antigravity/ drops them).
  imageInput: z.boolean(),
});

export type CatalogTextModel = z.infer<typeof CatalogTextModel>;

export const CatalogSpeechModel = z.object({
  id: z.string(),
  provider: z.string(),
  available: z.boolean(),
  // USD per minute of audio; absent when the model is not in the pricing table.
  usdPerMinute: z.number().optional(),
  // Whether a transcription prompt (glossary) is accepted.
  prompt: z.boolean(),
  // Whether text streams while audio is still arriving (before the segment is committed).
  liveDraft: z.boolean(),
});

export type CatalogSpeechModel = z.infer<typeof CatalogSpeechModel>;

export const ModelCatalog = z.object({
  // query / AI SDK language models.
  text: z.array(CatalogTextModel),
  // transcribe / qgrid.transcription().
  transcription: z.array(CatalogSpeechModel),
  // WebSocket transcribeStream.
  transcriptionStream: z.array(CatalogSpeechModel),
});

export type ModelCatalog = z.infer<typeof ModelCatalog>;

// ─── Decisions (OpenAI native /v1/decisions wire format) ───
// Limits follow https://developers.openai.com/api/reference/resources/decisions/methods/create (2026-11-13).

export const OPENAI_DECISION_MODEL = "gpt-6-luna" as const;

const DECISION_IMAGE_DATA_URL_PREFIXES = [
  ...IMAGE_DATA_URL_PREFIXES,
  "data:image/gif;base64,",
] as const;

const DECISION_IMAGE_DATA_URL_TEST =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]*={0,2}$/;

function decisionInlineImageBytes(url: string): number {
  const start = dataUrlPayloadStart(url, DECISION_IMAGE_DATA_URL_PREFIXES);

  return start < 0 || (url.length - start) % 4 !== 0 ? 0 : base64DecodedBytesAt(url, start);
}

// An http(s) URL (fetched by OpenAI, never by qgrid) or a well-formed base64 PNG/JPEG/WebP/GIF data
// URL within MEDIA_MAX_INLINE_BYTES. Strict base64 also keeps `maskDataUrls` matching it in logs.
const DecisionImageRef = z.string().superRefine((value, ctx) => {
  if (/^https?:\/\//.test(value)) return;

  const start = dataUrlPayloadStart(value, DECISION_IMAGE_DATA_URL_PREFIXES);
  const b64Len = start < 0 ? 0 : value.length - start;

  if (start < 0 || b64Len === 0 || b64Len % 4 !== 0 || !DECISION_IMAGE_DATA_URL_TEST.test(value)) {
    ctx.addIssue({
      code: "custom",
      message: "Expected an HTTP(S) image URL or a base64 PNG/JPEG/WebP/GIF data URL",
    });
  } else if (base64DecodedBytesAt(value, start) > MEDIA_MAX_INLINE_BYTES) {
    ctx.addIssue({ code: "custom", message: `image data URL exceeds ${MEDIA_MAX_INLINE_LABEL}` });
  }
});

const decisionInputPart = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input_text"), text: z.string() }),
  z.object({
    type: z.literal("input_json"),
    data: z.union([z.record(z.string(), z.json()), z.array(z.record(z.string(), z.json())).min(1)]),
  }),
  z.object({
    type: z.literal("input_image"),
    image_url: DecisionImageRef,
    detail: z.enum(["low", "high", "auto", "original"]).optional(),
  }),
]);

// OpenAI rejects a question without instructions (live 2026-11-13: "Missing required parameter:
// 'questions[0].instructions'"), even though @ai-sdk/openai sends it omitted. Boolean criteria
// alone still work because they become the instructions.
const decisionQuestionBase = {
  name: z.string().min(1),
  instructions: z.string().min(1, "OpenAI Decisions requires instructions for this question"),
};

export const OpenAIDecisionQuestion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("predicate"), ...decisionQuestionBase }),
  z.object({
    type: z.literal("choice"),
    ...decisionQuestionBase,
    choices: z
      .array(z.object({ value: z.string(), description: z.string().optional() }))
      .min(2)
      .max(255),
  }),
  z.object({
    type: z.literal("score"),
    ...decisionQuestionBase,
    levels: z
      .array(z.object({ label: z.string(), description: z.string().optional() }))
      .min(2)
      .max(10),
  }),
]);

export type OpenAIDecisionQuestion = z.infer<typeof OpenAIDecisionQuestion>;

export const OpenAIDecisionRequest = z.object({
  model: z.literal(OPENAI_DECISION_MODEL),
  input: z.union([
    z.string().min(1),
    z
      .array(z.object({ role: z.literal("user"), content: z.array(decisionInputPart).min(1) }))
      .min(1),
  ]),
  questions: z
    .array(OpenAIDecisionQuestion)
    .min(1)
    .max(400)
    .refine(
      (questions) => new Set(questions.map((q) => q.name)).size === questions.length,
      "Decision question names must be unique",
    ),
  prompt_cache_key: z.string().max(64).optional(),
  safety_identifier: z.string().max(128).optional(),
});

export type OpenAIDecisionRequest = z.infer<typeof OpenAIDecisionRequest>;

const probability = z.number().min(0).max(1);

export const OpenAIDecisionAnswer = z.discriminatedUnion("type", [
  // qgrid names every question, so a refusal always names the question it declines.
  z.object({ type: z.literal("refusal"), name: z.string() }),
  z.object({ type: z.literal("predicate"), name: z.string(), probability }),
  z.object({
    type: z.literal("choice"),
    name: z.string(),
    choice: z.string(),
    probabilities: z.array(z.object({ value: z.string(), probability })),
    confidence: probability.nullish(),
  }),
  z.object({
    type: z.literal("score"),
    name: z.string(),
    score: z.number(),
    probabilities: z.array(z.object({ value: z.number().int().nonnegative(), probability })),
    confidence: probability.nullish(),
  }),
]);

export type OpenAIDecisionAnswer = z.infer<typeof OpenAIDecisionAnswer>;

const tokenCount = z.number().int().nonnegative();

/** `cached_tokens` and `cache_write_tokens` are already included in `input_tokens`. */
export const OpenAIDecisionUsage = z.object({
  input_tokens: tokenCount,
  input_tokens_details: z
    .object({ cached_tokens: tokenCount.optional(), cache_write_tokens: tokenCount.optional() })
    .nullish(),
  output_tokens: tokenCount,
  total_tokens: tokenCount.optional(),
});

export const OpenAIDecisionResult = z.object({
  model: z.string(),
  answers: z.array(OpenAIDecisionAnswer),
  // A missing or null usage must not fail a call that was already served.
  usage: OpenAIDecisionUsage.nullish(),
});

export type OpenAIDecisionResult = z.infer<typeof OpenAIDecisionResult>;

// ─── Decisions (qgrid /decide, provider-neutral) ───
// The AI SDK DecisionModelV4 call and result in JSON form. Provider layers convert to and from
// their wire format (OpenAI: openai-decisions.ts).

export const DecisionModelId = z.enum([`openai/${OPENAI_DECISION_MODEL}`]);

/** Instructions and criteria descriptions: text, or JSON the provider serializes. */
const DecisionContent = z.json();

export const DecisionStatePart = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("json"), value: z.json() }),
  // HTTP(S) URL or base64 data URL; the SDK converts AI SDK file parts to this.
  z.object({ type: z.literal("image"), url: DecisionImageRef }),
]);

export const DecisionQuestion = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    instructions: DecisionContent.nullish(),
    criteria: z.record(z.string(), DecisionContent.nullable()),
  }),
  z.object({
    type: z.literal("score"),
    instructions: DecisionContent.nullish(),
    criteria: z.array(DecisionContent.nullable()).min(1),
  }),
  z.object({
    type: z.literal("boolean"),
    instructions: DecisionContent.nullish(),
    criteria: z
      .object({ true: DecisionContent.nullish(), false: DecisionContent.nullish() })
      .nullish(),
  }),
]);

export type DecisionQuestion = z.infer<typeof DecisionQuestion>;

export const DecideInput = z.object({
  model: DecisionModelId,
  state: z
    .array(DecisionStatePart)
    .min(1)
    .refine(
      (parts) =>
        parts.reduce(
          (total, part) => total + (part.type === "image" ? decisionInlineImageBytes(part.url) : 0),
          0,
        ) <= MEDIA_MAX_INLINE_BYTES,
      INLINE_IMAGES_TOTAL_MESSAGE,
    ),
  /** Keyed by question ID; answers come back under the same IDs. */
  questions: z
    .record(z.string().min(1), DecisionQuestion)
    .refine((questions) => Object.keys(questions).length > 0, "questions must not be empty"),
  // OpenAI only: prompt cache routing key and end-user identifier.
  promptCacheKey: z.string().max(64).optional(),
  safetyIdentifier: z.string().max(128).optional(),
  ...MediaCallOptions,
});

export type DecideInput = z.infer<typeof DecideInput>;

const decisionProbabilities = z.record(z.string(), probability);

export const DecisionAnswer = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    choice: z.string(),
    probabilities: decisionProbabilities.optional(),
    confidence: probability.optional(),
  }),
  z.object({
    type: z.literal("score"),
    score: z.number(),
    /** Keyed by zero-based level index as a string. */
    probabilities: decisionProbabilities.optional(),
    confidence: probability.optional(),
  }),
  z.object({ type: z.literal("boolean"), probability }),
  z.object({ type: z.literal("refusal") }),
]);

export type DecisionAnswer = z.infer<typeof DecisionAnswer>;

export const DecideOutput = z.object({
  model: DecisionModelId,
  answers: z.record(z.string(), DecisionAnswer),
  usage: z.object({
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    /** Included in inputTokens. */
    cachedInputTokens: tokenCount,
    /** Included in inputTokens. */
    cacheWriteTokens: tokenCount,
  }),
  tokenName: z.string(),
  requestLogId: z.number().optional(),
});

export type DecideOutput = z.infer<typeof DecideOutput>;

// ─── Errors ───

export class QuotaError extends Error {
  readonly code = "QUOTA_EXHAUSTED" as const;
}

export class QuotaThresholdExceededError extends Error {
  readonly code = "QUOTA_THRESHOLD_EXCEEDED" as const;
}

export class TimeoutError extends Error {
  readonly code = "TIMEOUT" as const;
}

export class ProcessError extends Error {
  readonly code = "PROCESS_ERROR" as const;
}

// ─── Utils ───

export function maskToken(token: string): string {
  return token.length > 4 ? `...${token.slice(-4)}` : token;
}
