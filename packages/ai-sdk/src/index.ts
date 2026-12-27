import {
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Content,
  type LanguageModelV3FilePart,
  type LanguageModelV3FinishReason,
  type LanguageModelV3FunctionTool,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3Message,
  type LanguageModelV3StreamPart,
  type LanguageModelV3StreamResult,
  type JSONObject,
  type JSONValue,
  type SharedV3ProviderMetadata,
  type SharedV3Warning,
} from "@ai-sdk/provider";
import { z } from "zod";

import { createQgridDecision } from "./decision-model";
import { createEnvelopeStreamParser } from "./envelope-stream-parser";
import { mapXaiProviderOptions, type QgridGrokEffort } from "./grok-options";
import {
  closeQgridRequestTransport,
  createQgridRequestTransport,
  qgridFetch,
  type QgridRequestInit,
} from "./http-transport";
import { createQgridImage, QGRID_MAX_INLINE_MEDIA_BYTES } from "./image-model";
import {
  queryOutputSchema,
  type QgridSupportedModel,
  type QueryOutput,
  type QgridAnthropicModel,
  type QgridAnthropicProviderConfig,
  type QgridAntigravityModel,
  type QgridAntigravityProviderConfig,
  type QgridGrokModel,
  type QgridInputPart,
  type QgridOpenAIModel,
  type QgridOpenAIProviderConfig,
  type QgridProviderConfig,
  type QgridResolvedProviderOptions,
  type QgridThreadCoord,
} from "./index.types";
import {
  DEFAULT_QGRID_EFFORT,
  DEFAULT_QGRID_SERVER_URL,
  PENDING_TOOL_RESULTS_WARNING,
  QGRID_PROVIDER_NAME,
  TEXT_STREAM_ID_PREFIX,
  THREAD_COORD_TTL_MS,
  TOP_LEVEL_SCHEMA_WARNING,
} from "./qgrid.constant";
import { createQgridRealtime } from "./realtime";
import { createQgridSpeech } from "./speech-model";
import { createQgridTranscription } from "./transcription-model";
import {
  assertImageInputFitsJsonTransport,
  bytesToBase64,
  extractPromptAndHistory,
  extractToolResultsFromHistory,
  imageUrl,
  parseSSE,
  type PromptHistoryItem,
  type QgridToolDefinition,
  sniffImageMediaType,
  toQgridTool,
} from "./utils";
import { createQgridVideo } from "./video-model";

/** `qgrid()` config for Grok models; `defaultEffort` uses the Grok catalog effort vocabulary. */
export type QgridGrokProviderConfig = Omit<QgridOpenAIProviderConfig, "defaultEffort"> & {
  /** Omitted: the server applies the model's catalog default effort. */
  defaultEffort?: QgridGrokEffort;
};

// model-scoped opaque affinity → threadCoord. The key is derived independently of this map, so
// separate qgrid() instances and processes send the same cache affinity for the same session.
// 클라이언트가 전달한 providerOptions.qgrid.sessionKey의 좌표 발급/보관/회송을 여기서 처리한다
// 모듈 레벨이라 qgrid() 인스턴스를 매 호출 새로 만들어도 공유
const threadCoordStore = new Map<string, { coord: QgridThreadCoord; expiresAt: number }>();
const CACHE_AFFINITY_NAMESPACE = "qgrid-cache-affinity-v1";
const MAX_THREAD_COORDS = 1_000;
const MAX_CLIENT_RUNS = 1_000;

// base64 of the media bytes that fit the server's request body limit.
const MAX_PROMPT_IMAGE_DATA_URL_CHARS = Math.floor((QGRID_MAX_INLINE_MEDIA_BYTES * 4) / 3);
const CLIENT_RUN_TTL_MS = 30 * 60 * 1000;

function isGrokModel(modelId: string): boolean {
  return modelId.startsWith("grok/");
}

// Grok input image URL for an image file part: an https URL is passed through, bytes become a data
// URL. Returns undefined for non-image parts and for images the backend cannot fetch.
function grokImageUrl(part: LanguageModelV3FilePart): string | undefined {
  const mediaType = part.mediaType.toLowerCase();

  if (!mediaType.startsWith("image/")) return undefined;
  const { data } = part;

  if (data instanceof URL) {
    return data.protocol === "https:" || data.protocol === "data:" ? data.href : undefined;
  }

  if (!(data instanceof Uint8Array) && /^(https:|data:)/i.test(data)) return data;

  const resolved = mediaType === "image/*" ? sniffImageMediaType(data) : mediaType;

  if (!resolved) return undefined;

  return `data:${resolved};base64,${data instanceof Uint8Array ? bytesToBase64(data) : data}`;
}

type PreparedPrompt = {
  prompt: string;
  system: string | undefined;
  history: PromptHistoryItem[];
  input?: QgridInputPart[];
  droppedImageCount: number;
  droppedFileCount: number;
};

// The current turn's images travel in `input`; those of earlier user turns and tool results are
// `input_image` parts in history. antigravity/ takes text only and drops images with a warning.
function imageUrlForModel(modelId: string) {
  if (isGrokModel(modelId)) return grokImageUrl;

  return modelId.startsWith("openai/") || modelId.startsWith("anthropic/") ? imageUrl : undefined;
}

function preparePrompt(modelId: string, messages: LanguageModelV3Message[]): PreparedPrompt {
  const { imageUrls, ...prepared } = extractPromptAndHistory(messages, {
    toImageUrl: imageUrlForModel(modelId),
  });

  assertImageInputFitsJsonTransport(imageUrls, MAX_PROMPT_IMAGE_DATA_URL_CHARS);

  return prepared;
}

type ResolvedXaiOptions = {
  warnings: SharedV3Warning[];
  effort?: QgridGrokEffort;
  promptCacheKey?: string;
};

type ToolResultPayload = { toolCallId: string; output: string; isError?: boolean };

/** `args` of `/api/qgrid/query` and `/api/qgrid/prepareStream`. */
interface QgridQueryArgs {
  prompt: string;
  model: string;
  system?: string;
  effort?: string;
  thinking?: boolean;
  input?: QgridInputPart[];
  verbosity?: string;
  reasoningSummary?: string;
  serviceTier?: string;
  timeout?: number;
  tools?: QgridToolDefinition[];
  toolChoice?: "required";
  jsonSchema?: string;
  history?: string;
  projectName?: string;
  cacheAffinityKey?: string;
  logger?: false;
  tokenName?: string;
  runContext?: NonNullable<QueryOutput["runContext"]>;
  toolResults?: ToolResultPayload[];
}

const prepareStreamOutputSchema = z.object({
  streamId: z.string(),
  // The turn's n-th tool call, counted from 0, gets the id `<prefix>_<n>`. Older servers omit it.
  toolCallIdPrefix: z.string().optional(),
});

const streamErrorSchema = z.object({ message: z.string() });

function isStringValue(value: JSONValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function parseStreamDeltaText(data: JSONValue): string {
  if (data instanceof Object && !Array.isArray(data) && "text" in data) {
    const text = data.text;

    if (isStringValue(text)) return text;
  }

  throw new Error("qgrid stream delta event must contain a string text field");
}

function resolveXaiOptions(
  modelId: string,
  options: LanguageModelV3CallOptions,
): ResolvedXaiOptions {
  const raw = options.providerOptions?.xai;

  if (!isGrokModel(modelId)) {
    return raw === undefined
      ? { warnings: [] }
      : {
          warnings: [
            {
              type: "unsupported",
              feature: "providerOptions.xai",
              details: `providerOptions.xai applies only to grok/ models and was ignored for ${modelId}.`,
            },
          ],
        };
  }

  const mapped = mapXaiProviderOptions(raw, modelId);
  const { effort, promptCacheKey } = mapped.request;

  const resolved: ResolvedXaiOptions = {
    warnings: mapped.warnings.map((warning) => ({
      type: "unsupported",
      feature: `providerOptions.xai.${warning.key}`,
      details: warning.reason,
    })),
  };

  if (effort !== undefined) resolved.effort = effort;

  if (promptCacheKey !== undefined) resolved.promptCacheKey = promptCacheKey;

  return resolved;
}

const xaiResponseMetadataSchema = z.object({
  providerMetadata: z.object({
    xai: z.object({
      costInUsdTicks: z.number().optional(),
      contextWindow: z.number().optional(),
    }),
  }),
});

/** Function tools `toolChoice` lets the model call: none of them, the named one, or all. */
function callableTools({
  tools,
  toolChoice,
}: LanguageModelV3CallOptions): LanguageModelV3FunctionTool[] | undefined {
  if (toolChoice?.type === "none") return undefined;

  return tools?.filter(
    (t): t is LanguageModelV3FunctionTool =>
      t.type === "function" && (toolChoice?.type !== "tool" || t.name === toolChoice.toolName),
  );
}

function toolCallRequired({ toolChoice }: LanguageModelV3CallOptions): boolean {
  return toolChoice?.type === "required" || toolChoice?.type === "tool";
}

function serializeObjectResponseFormat(
  responseFormat: LanguageModelV3CallOptions["responseFormat"],
): string | undefined {
  const rawSchema = responseFormat?.type === "json" ? responseFormat.schema : undefined;

  if (rawSchema === undefined) return undefined;

  const schemaType = rawSchema.type;

  if (schemaType !== "object") {
    console.warn(
      `[qgrid] responseFormat.schema top-level type is "${Array.isArray(schemaType) ? schemaType.join(",") : (schemaType ?? "unknown")}". ${TOP_LEVEL_SCHEMA_WARNING}`,
    );

    return undefined;
  }

  return JSON.stringify(rawSchema);
}

function getThreadCoord(sessionKey: string): QgridThreadCoord | undefined {
  const entry = threadCoordStore.get(sessionKey);

  if (!entry) return undefined;

  if (entry.expiresAt <= Date.now()) {
    threadCoordStore.delete(sessionKey);

    return undefined;
  }

  return entry.coord;
}

function setThreadCoord(sessionKey: string, coord: QgridThreadCoord): void {
  const now = Date.now();

  for (const [key, entry] of threadCoordStore) {
    if (entry.expiresAt > now) break;
    threadCoordStore.delete(key);
  }

  // Keep the most recently issued coordinates; the full history still works after eviction.
  threadCoordStore.delete(sessionKey);
  threadCoordStore.set(sessionKey, { coord, expiresAt: now + THREAD_COORD_TTL_MS });

  if (threadCoordStore.size > MAX_THREAD_COORDS) {
    threadCoordStore.delete(threadCoordStore.keys().next().value!);
  }
}

// Standard call options that no qgrid provider route accepts.
const UNSUPPORTED_CALL_OPTIONS = [
  "maxOutputTokens",
  "temperature",
  "stopSequences",
  "topP",
  "topK",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
] as const satisfies ReadonlyArray<keyof LanguageModelV3CallOptions>;

function providerWarnings(
  callOptions: LanguageModelV3CallOptions,
  options: QgridResolvedProviderOptions,
  droppedImageCount: number,
  droppedFileCount: number,
  xaiWarnings: SharedV3Warning[] = [],
): LanguageModelV3GenerateResult["warnings"] {
  const warnings: SharedV3Warning[] = [];

  for (const feature of UNSUPPORTED_CALL_OPTIONS) {
    if (callOptions[feature] != null) warnings.push({ type: "unsupported", feature });
  }

  for (const tool of callOptions.tools ?? []) {
    if (tool.type === "provider") {
      warnings.push({ type: "unsupported", feature: `provider-defined tool ${tool.id}` });
    }
  }

  if (toolCallRequired(callOptions) && !callableTools(callOptions)?.length) {
    warnings.push({
      type: "unsupported",
      feature: "toolChoice",
      details: "toolChoice matches no function tool in this request and was ignored.",
    });
  }

  if (options.fallbackModels !== undefined) {
    warnings.push({
      type: "unsupported",
      feature: "providerOptions.qgrid.fallbackModels",
      details:
        "fallbackModels is deprecated and ignored; qgrid does not implement model fallback routing.",
    });
  }

  if (droppedImageCount > 0) {
    warnings.push({
      type: "unsupported",
      feature: "image input",
      details: `${droppedImageCount} image part(s) were ignored. Only user-message and tool-result images on openai/, anthropic/ and grok/ models are sent; for image generation or editing, use generateImage with qgrid.image().`,
    });
  }

  if (droppedFileCount > 0) {
    warnings.push({
      type: "unsupported",
      feature: "file input",
      details: `${droppedFileCount} user-message file part(s) that are not images were ignored. Send their text or page images instead.`,
    });
  }

  return [...warnings, ...xaiWarnings];
}

async function deriveCacheAffinityKey(
  modelId: QgridSupportedModel,
  sessionKey?: string,
): Promise<string | undefined> {
  // Claude Code spawns fresh per request, so a coordinate buys nothing. Antigravity keeps the agy
  // session of the previous turn and resumes it when the coordinate comes back.
  if (!sessionKey || modelId.startsWith("anthropic/")) return undefined;

  const bytes = new TextEncoder().encode(`${CACHE_AFFINITY_NAMESPACE}\0${modelId}\0${sessionKey}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function qgridProviderMetadata(data: QueryOutput): SharedV3ProviderMetadata {
  const xai = xaiResponseMetadataSchema.safeParse(data);
  const metadata: SharedV3ProviderMetadata = {};

  if (xai.success) {
    const { costInUsdTicks, contextWindow } = xai.data.providerMetadata.xai;
    const xaiMetadata: JSONObject = {};

    if (costInUsdTicks !== undefined) xaiMetadata.costInUsdTicks = costInUsdTicks;

    if (contextWindow !== undefined) xaiMetadata.contextWindow = contextWindow;

    if (Object.keys(xaiMetadata).length > 0) metadata.xai = xaiMetadata;
  }

  const qgridMetadata: JSONObject = {};

  if (data.requestLogId !== undefined) qgridMetadata.requestLogId = data.requestLogId;
  qgridMetadata.model = data.model;
  qgridMetadata.requestedModel = data.requestedModel ?? data.model;
  qgridMetadata.modelFallbacks = data.modelFallbacks ?? [];
  qgridMetadata.tokenName = data.tokenName ?? null;
  qgridMetadata.durationMs = data.durationMs;
  qgridMetadata.costUsd = data.costUsd;
  qgridMetadata.costSource = data.costSource;
  qgridMetadata.cacheCreation5mInputTokens = data.usage.cache_creation_5m_input_tokens ?? null;
  qgridMetadata.cacheCreation1hInputTokens = data.usage.cache_creation_1h_input_tokens ?? null;
  metadata.qgrid = qgridMetadata;

  return metadata;
}

/** JSON callers often pass null for "unset"; these options treated null as absent before. */
function nullAsUnset<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform((value) => value ?? undefined);
}

const qgridProviderOptionsSchema: z.ZodType<QgridResolvedProviderOptions> = z.looseObject({
  thinking: z.boolean().optional(),
  tokenName: z.string().optional(),
  logger: nullAsUnset(z.boolean()),
  fallbackModels: nullAsUnset(z.array(z.string())),
  sessionKey: nullAsUnset(z.string()),
  effort: nullAsUnset(z.string()),
  verbosity: nullAsUnset(z.enum(["low", "medium", "high"])),
  reasoningSummary: nullAsUnset(z.enum(["auto", "concise", "detailed", "none"])),
  serviceTier: nullAsUnset(z.string()),
  timeoutMs: z.number().optional(),
});

function getQgridProviderOptions(
  options: LanguageModelV3CallOptions,
): QgridResolvedProviderOptions {
  const raw = options.providerOptions?.qgrid ?? {};

  if ("imageGeneration" in raw || "imageGenerationOptions" in raw) {
    throw new Error(
      "qgrid: imageGeneration and imageGenerationOptions were removed from language-model options. Use generateImage with qgrid.image().",
    );
  }

  const parsed = qgridProviderOptionsSchema.safeParse(raw);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
      .join("; ");

    throw new Error(`qgrid: invalid providerOptions.qgrid: ${issues}`);
  }

  const qgridOptions = parsed.data;

  if (qgridOptions.tokenName !== undefined && qgridOptions.tokenName.trim() === "") {
    throw new Error("qgrid: tokenName must not be empty");
  }

  return qgridOptions;
}

function hasAllToolResults(pendingToolCallIds: Set<string>, resultIds: Set<string>): boolean {
  if (pendingToolCallIds.size === 0) return false;

  for (const id of pendingToolCallIds) {
    if (!resultIds.has(id)) return false;
  }

  return true;
}

function toAiSdkUsage(usage: QueryOutput["usage"]) {
  const cacheRead = usage.cache_read_input_tokens;
  const cacheWrite = usage.cache_creation_input_tokens;
  const reasoning = usage.reasoning_tokens ?? 0;

  return {
    inputTokens: {
      total: usage.input_tokens,
      noCache: Math.max(usage.input_tokens - cacheRead - cacheWrite, 0),
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: usage.output_tokens,
      text: Math.max(usage.output_tokens - reasoning, 0),
      reasoning,
    },
  };
}

// 모델 ID prefix 로 오버로드해 `defaultEffort` 가 provider 어휘로 타입 검사되게 한다.
// providerOptions 는 AI SDK 가 모델과 연결해 주지 않으므로 여기가 유일한 타입 수준 강제 지점이다.
export function qgrid(
  modelId: QgridOpenAIModel,
  config?: QgridOpenAIProviderConfig,
): LanguageModelV3;
export function qgrid(
  modelId: QgridAnthropicModel,
  config?: QgridAnthropicProviderConfig,
): LanguageModelV3;
export function qgrid(
  modelId: QgridAntigravityModel,
  config?: QgridAntigravityProviderConfig,
): LanguageModelV3;
export function qgrid(modelId: QgridGrokModel, config?: QgridGrokProviderConfig): LanguageModelV3;
export function qgrid(
  modelId: QgridSupportedModel,
  config?: QgridProviderConfig | QgridGrokProviderConfig,
): LanguageModelV3 {
  const serverUrl = config?.serverUrl ?? process.env.QGRID_URL ?? DEFAULT_QGRID_SERVER_URL;

  // Grok keeps the catalog default effort unless the caller chooses one.
  const effort: string | undefined =
    config?.defaultEffort ?? (isGrokModel(modelId) ? undefined : DEFAULT_QGRID_EFFORT);

  const projectName = config?.projectName ?? process.env.QGRID_PROJECT_NAME;

  type ClientRunContext = NonNullable<QueryOutput["runContext"]>;

  type ClientRunState = {
    runContext?: ClientRunContext;
    pendingToolCallIds: Set<string>;
    expiresAt: number;
  };

  type MatchedClientRun = {
    key: string;
    runContext?: ClientRunContext;
    toolResultsPayload: Array<{ toolCallId: string; output: string; isError?: boolean }>;
  };

  const clientRuns = new Map<string, ClientRunState>();
  let anonymousClientRunId = 0;

  function clientRunKey(runContext?: ClientRunContext): string {
    if (runContext?.requestLogId !== undefined) return `request:${runContext.requestLogId}`;

    if (runContext?.threadCoord) {
      const { workerId, epoch, threadId } = runContext.threadCoord;

      return `thread:${workerId}:${epoch}:${threadId}`;
    }

    anonymousClientRunId++;

    return `anonymous:${anonymousClientRunId}`;
  }

  function sweepExpiredClientRuns(now: number) {
    for (const [key, entry] of clientRuns) {
      if (entry.expiresAt > now) break;
      clientRuns.delete(key);
    }
  }

  function rememberClientRun(runContext: ClientRunContext | undefined, toolCallIds: string[]) {
    if (toolCallIds.length === 0) return;
    const now = Date.now();
    sweepExpiredClientRuns(now);

    const key = clientRunKey(runContext);
    clientRuns.delete(key);
    clientRuns.set(key, {
      runContext,
      pendingToolCallIds: new Set(toolCallIds),
      expiresAt: now + CLIENT_RUN_TTL_MS,
    });

    if (clientRuns.size > MAX_CLIENT_RUNS) {
      const oldestKey = clientRuns.keys().next().value;

      if (oldestKey !== undefined) clientRuns.delete(oldestKey);
    }
  }

  function matchClientRun(messages: LanguageModelV3CallOptions["prompt"]): MatchedClientRun | null {
    sweepExpiredClientRuns(Date.now());

    if (clientRuns.size === 0) return null;

    const toolResults = extractToolResultsFromHistory(messages);

    if (toolResults.length === 0) return null;

    const resultIds = new Set<string>();

    for (const r of toolResults) resultIds.add(r.callId);

    for (const [key, run] of clientRuns) {
      if (hasAllToolResults(run.pendingToolCallIds, resultIds)) {
        const toolResultsPayload: Array<{ toolCallId: string; output: string; isError?: boolean }> =
          [];

        for (const r of toolResults) {
          if (run.pendingToolCallIds.has(r.callId)) {
            toolResultsPayload.push({ toolCallId: r.callId, output: r.result });
          }
        }

        return {
          key,
          runContext: run.runContext,
          toolResultsPayload,
        };
      }
    }

    if (clientRuns.size > 0) console.warn(PENDING_TOOL_RESULTS_WARNING);

    return null;
  }

  return {
    specificationVersion: "v3",
    provider: QGRID_PROVIDER_NAME,
    modelId,
    supportedUrls: {},

    async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
      const tools = callableTools(options);

      const hasTools = tools && tools.length > 0;
      const qgridOptions = getQgridProviderOptions(options);
      const xaiOptions = resolveXaiOptions(modelId, options);

      const { prompt, system, history, input, droppedImageCount, droppedFileCount } = preparePrompt(
        modelId,
        options.prompt,
      );

      const effectiveEffort =
        qgridOptions.thinking === false
          ? undefined
          : (qgridOptions.effort ?? xaiOptions.effort ?? effort);

      const verbosity = qgridOptions.verbosity;
      const reasoningSummary = qgridOptions.reasoningSummary;
      const serviceTier = qgridOptions.serviceTier;
      const timeoutMs = qgridOptions.timeoutMs;
      const logger = qgridOptions.logger;
      const tokenName = qgridOptions.tokenName;
      // 멀티턴 대화 식별자. 호출자가 자기 도메인 ID(예: 게임 세션 ID)만 넘기면,
      // thread 좌표 보관/회송은 threadCoordStore 가 내부에서 처리한다 → 클라이언트 무부담.
      // Grok: providerOptions.xai.promptCacheKey is the same affinity handle.
      const sessionKey = qgridOptions.sessionKey ?? xaiOptions.promptCacheKey;
      const cacheAffinityKey = await deriveCacheAffinityKey(modelId, sessionKey);

      // qgrid server는 object root schema만 받는다. tools 유무와 무관하게 같은 계약을 적용한다.
      const jsonSchema = serializeObjectResponseFormat(options.responseFormat);

      // follow-up 판단 + toolResults 구성
      let runContext: ClientRunContext | undefined;

      let toolResultsPayload:
        | Array<{ toolCallId: string; output: string; isError?: boolean }>
        | undefined;

      const matchedClientRun = matchClientRun(options.prompt);

      if (matchedClientRun) {
        // follow-up (tool-call 루프)
        runContext = matchedClientRun.runContext;
        toolResultsPayload = matchedClientRun.toolResultsPayload;
      }

      // 비-tool 멀티턴: sessionKey 로 저장된 좌표를 회송.
      // locally matched tool-result follow-up에는 stale session 좌표를 새로 섞지 않는다.
      const storedCoord = cacheAffinityKey ? getThreadCoord(cacheAffinityKey) : undefined;

      if (!matchedClientRun && storedCoord) {
        runContext = { threadCoord: storedCoord };
      }

      const args: QgridQueryArgs = {
        prompt,
        model: modelId,
        system,
        effort: effectiveEffort,
        thinking: qgridOptions.thinking,
      };

      if (input) args.input = input;

      if (verbosity) args.verbosity = verbosity;

      if (reasoningSummary) args.reasoningSummary = reasoningSummary;

      if (serviceTier) args.serviceTier = serviceTier;

      if (timeoutMs !== undefined) args.timeout = timeoutMs;

      if (hasTools) args.tools = tools.map(toQgridTool);

      if (hasTools && toolCallRequired(options)) args.toolChoice = "required";

      if (jsonSchema) args.jsonSchema = jsonSchema;

      if (history.length > 0) args.history = JSON.stringify(history);

      if (projectName) args.projectName = projectName;

      if (cacheAffinityKey) args.cacheAffinityKey = cacheAffinityKey;

      if (logger === false) args.logger = false;

      if (tokenName) args.tokenName = tokenName;

      if (runContext) args.runContext = runContext;

      if (toolResultsPayload) args.toolResults = toolResultsPayload;

      const request = {
        method: "POST" as const,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args }),
        signal: options.abortSignal,
      };

      const transport = createQgridRequestTransport(modelId, timeoutMs);

      const init: QgridRequestInit = transport
        ? { ...request, dispatcher: transport.dispatcher }
        : request;

      const data = await qgridFetch(`${serverUrl}/api/qgrid/query`, init, {
        operation: "query",
        serverUrl,
        transportTimeoutMs: transport?.timeoutMs,
      })
        .then(async (res) => {
          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`qgrid ${res.status}: ${text}`);
          }

          return queryOutputSchema.parse(await res.json());
        })
        .finally(() => closeQgridRequestTransport(transport));

      // 응답 변환
      const content: LanguageModelV3Content[] = [];
      let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" };

      if (data.content) {
        for (const item of data.content) {
          // 명시 분기: 미지의 variant 를 tool-call 로 오인하지 않는다.
          if (item.type === "text") {
            content.push({ type: "text", text: item.text });
          } else if (item.type === "tool-call") {
            content.push({
              type: "tool-call",
              toolCallId: item.toolCallId,
              toolName: item.toolName,
              input: item.input,
            });
          }
        }

        if (data.finishReason === "tool-calls")
          finishReason = { unified: "tool-calls", raw: "tool_call" };
      } else {
        content.push({ type: "text", text: data.text });
      }

      // client run state 업데이트
      if (matchedClientRun) clientRuns.delete(matchedClientRun.key);

      if (finishReason.unified === "tool-calls") {
        rememberClientRun(
          data.runContext,
          content.flatMap((c) => (c.type === "tool-call" ? [c.toolCallId] : [])),
        );
      }

      // sessionKey 가 있으면 발급된 좌표를 저장 → 다음 호출에 자동 회송 (thread 재사용).
      if (cacheAffinityKey && data.runContext?.threadCoord) {
        setThreadCoord(cacheAffinityKey, data.runContext.threadCoord);
      }

      return {
        content,
        finishReason,
        usage: toAiSdkUsage(data.usage),
        warnings: providerWarnings(
          options,
          qgridOptions,
          droppedImageCount,
          droppedFileCount,
          xaiOptions.warnings,
        ),
        providerMetadata: qgridProviderMetadata(data),
        response: { modelId: data.model },
      };
    },

    async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
      const tools = callableTools(options);

      const hasTools = tools && tools.length > 0;
      const qgridOptions = getQgridProviderOptions(options);
      const xaiOptions = resolveXaiOptions(modelId, options);

      const effectiveEffort =
        qgridOptions.thinking === false
          ? undefined
          : (qgridOptions.effort ?? xaiOptions.effort ?? effort);

      const verbosity = qgridOptions.verbosity;
      const reasoningSummary = qgridOptions.reasoningSummary;
      const serviceTier = qgridOptions.serviceTier;
      const timeoutMs = qgridOptions.timeoutMs;
      const logger = qgridOptions.logger;
      const tokenName = qgridOptions.tokenName;

      const { prompt, system, history, input, droppedImageCount, droppedFileCount } = preparePrompt(
        modelId,
        options.prompt,
      );

      const sessionKey = qgridOptions.sessionKey ?? xaiOptions.promptCacheKey;
      const cacheAffinityKey = await deriveCacheAffinityKey(modelId, sessionKey);

      const jsonSchema = serializeObjectResponseFormat(options.responseFormat);

      // follow-up 판단
      let runContext: ClientRunContext | undefined;

      let toolResultsPayload:
        | Array<{ toolCallId: string; output: string; isError?: boolean }>
        | undefined;

      const matchedClientRun = matchClientRun(options.prompt);

      if (matchedClientRun) {
        runContext = matchedClientRun.runContext;
        toolResultsPayload = matchedClientRun.toolResultsPayload;
      }

      // 비-tool 멀티턴: sessionKey 로 저장된 좌표를 회송. locally matched tool
      // follow-up에는 stale session 좌표를 새로 섞지 않는다.
      const storedCoord = cacheAffinityKey ? getThreadCoord(cacheAffinityKey) : undefined;

      if (!matchedClientRun && storedCoord) {
        runContext = { threadCoord: storedCoord };
      }

      const abortController = new AbortController();

      const signal = options.abortSignal
        ? AbortSignal.any([options.abortSignal, abortController.signal])
        : abortController.signal;

      const args: QgridQueryArgs = {
        prompt,
        model: modelId,
        system,
        effort: effectiveEffort,
        thinking: qgridOptions.thinking,
      };

      if (input) args.input = input;

      if (verbosity) args.verbosity = verbosity;

      if (reasoningSummary) args.reasoningSummary = reasoningSummary;

      if (serviceTier) args.serviceTier = serviceTier;

      if (timeoutMs !== undefined) args.timeout = timeoutMs;

      if (hasTools) args.tools = tools.map(toQgridTool);

      if (hasTools && toolCallRequired(options)) args.toolChoice = "required";

      if (jsonSchema) args.jsonSchema = jsonSchema;

      if (history.length > 0) args.history = JSON.stringify(history);

      if (projectName) args.projectName = projectName;

      if (cacheAffinityKey) args.cacheAffinityKey = cacheAffinityKey;

      if (logger === false) args.logger = false;

      if (tokenName) args.tokenName = tokenName;

      if (runContext) args.runContext = runContext;

      if (toolResultsPayload) args.toolResults = toolResultsPayload;

      const prepRes = await fetch(`${serverUrl}/api/qgrid/prepareStream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args }),
        signal,
      });

      if (!prepRes.ok) {
        const text = await prepRes.text().catch(() => "");
        throw new Error(`qgrid prepareStream ${prepRes.status}: ${text}`);
      }

      const { streamId, toolCallIdPrefix } = prepareStreamOutputSchema.parse(await prepRes.json());

      const streamRes = await fetch(`${serverUrl}/api/qgrid/queryStream?streamId=${streamId}`, {
        signal,
      });

      if (!streamRes.ok || !streamRes.body) {
        const text = await streamRes.text().catch(() => "");
        throw new Error(`qgrid stream ${streamRes.status}: ${text}`);
      }

      const textId = `${TEXT_STREAM_ID_PREFIX}_${Math.random().toString(36).slice(2, 10)}`;
      let textStarted = false;
      let deltaTextEmitted = false;
      const streamedToolCallIds = new Set<string>();

      let cancelled = false;
      let processing: Promise<void>;

      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          processing = processEvents(controller);
        },
        async cancel(reason) {
          cancelled = true;
          abortController.abort(reason);
          await processing;
        },
      });

      async function processEvents(
        controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
      ) {
        try {
          controller.enqueue({
            type: "stream-start",
            warnings: providerWarnings(
              options,
              qgridOptions,
              droppedImageCount,
              droppedFileCount,
              xaiOptions.warnings,
            ),
          });
          let streamCompleted = false;

          // 툴이 있으면 델타는 봉투 JSON 원문이다. 증분 파싱해 action:"answer" 로
          // 판명되는 순간부터 answer 값만 재방출하고 (SON-527), tool_call 이면 툴 인자를
          // 재방출한다. 툴 호출 id 를 미리 알 수 없는 옛 서버에서는 done 에서 한 번에 내보낸다.
          const envelopeParser = hasTools
            ? createEnvelopeStreamParser(
                jsonSchema ? "json" : "text",
                toolCallIdPrefix === undefined
                  ? undefined
                  : (event) => {
                      const id = `${toolCallIdPrefix}_${event.index}`;

                      if (event.type === "start") {
                        streamedToolCallIds.add(id);
                        controller.enqueue({
                          type: "tool-input-start",
                          id,
                          toolName: event.toolName,
                        });
                      } else if (event.type === "delta") {
                        controller.enqueue({ type: "tool-input-delta", id, delta: event.delta });
                      } else {
                        controller.enqueue({ type: "tool-input-end", id });
                      }
                    },
              )
            : undefined;

          for await (const event of parseSSE(streamRes.body!, signal)) {
            if (cancelled) return;
            signal.throwIfAborted();

            if (event.type === "delta") {
              const raw = parseStreamDeltaText(event.data);
              const parsed = envelopeParser ? envelopeParser.push(raw) : raw;
              // 도구 호출이 필수면 answer 는 서버가 오류로 거절하므로 흘리지 않는다.
              const text = args.toolChoice === "required" ? "" : parsed;

              if (text !== "") {
                if (!textStarted) {
                  controller.enqueue({ type: "text-start", id: textId });
                  textStarted = true;
                }

                controller.enqueue({
                  type: "text-delta",
                  id: textId,
                  delta: text,
                });
                deltaTextEmitted = true;
              }
            } else if (event.type === "done") {
              if (textStarted) {
                controller.enqueue({ type: "text-end", id: textId });
                textStarted = false;
              }

              const done = queryOutputSchema.parse(event.data);

              // client run state 업데이트
              if (matchedClientRun) clientRuns.delete(matchedClientRun.key);

              if (done.finishReason === "tool-calls") {
                rememberClientRun(
                  done.runContext,
                  (done.content ?? [])
                    .filter(
                      (
                        c,
                      ): c is Extract<
                        NonNullable<QueryOutput["content"]>[number],
                        { type: "tool-call" }
                      > => c.type === "tool-call",
                    )
                    .map((c) => c.toolCallId),
                );
              }

              // sessionKey 가 있으면 발급된 좌표를 저장 → 다음 호출에 자동 회송 (thread 재사용).
              if (cacheAffinityKey && done.runContext?.threadCoord) {
                setThreadCoord(cacheAffinityKey, done.runContext.threadCoord);
              }

              // AI SDK stream parts
              if (done.content) {
                for (const item of done.content) {
                  if (item.type === "text" && !deltaTextEmitted) {
                    const tid = `${TEXT_STREAM_ID_PREFIX}_${Math.random()
                      .toString(36)
                      .slice(2, 10)}`;

                    controller.enqueue({ type: "text-start", id: tid });
                    controller.enqueue({ type: "text-delta", id: tid, delta: item.text });
                    controller.enqueue({ type: "text-end", id: tid });
                  } else if (item.type === "tool-call") {
                    if (!streamedToolCallIds.has(item.toolCallId)) {
                      controller.enqueue({
                        type: "tool-input-start",
                        id: item.toolCallId,
                        toolName: item.toolName,
                      });
                      controller.enqueue({
                        type: "tool-input-delta",
                        id: item.toolCallId,
                        delta: item.input,
                      });
                      controller.enqueue({ type: "tool-input-end", id: item.toolCallId });
                    }

                    controller.enqueue({
                      type: "tool-call",
                      toolCallId: item.toolCallId,
                      toolName: item.toolName,
                      input: item.input,
                    });
                  }
                }
              }

              controller.enqueue({
                type: "response-metadata",
                modelId: done.model,
              });
              controller.enqueue({
                type: "finish",
                finishReason:
                  done.finishReason === "tool-calls"
                    ? { unified: "tool-calls", raw: "tool_call" }
                    : { unified: "stop", raw: "stop" },
                usage: toAiSdkUsage(done.usage),
                providerMetadata: qgridProviderMetadata(done),
              });
              streamCompleted = true;
              controller.close();

              return;
            } else if (event.type === "error") {
              streamCompleted = true;
              const streamError = streamErrorSchema.safeParse(event.data);

              controller.error(
                new Error(
                  streamError.success ? streamError.data.message : JSON.stringify(event.data),
                ),
              );

              return;
            }
          }

          if (!streamCompleted && !cancelled) {
            signal.throwIfAborted();
            controller.error(new Error("qgrid stream ended unexpectedly"));
          }
        } catch (e) {
          if (!cancelled) controller.error(e);
        }
      }

      return { stream };
    },
  };
}

qgrid.image = createQgridImage;

qgrid.video = createQgridVideo;

qgrid.transcription = createQgridTranscription;

qgrid.speech = createQgridSpeech;

qgrid.realtime = createQgridRealtime;

qgrid.decision = createQgridDecision;

export {
  createQgridRealtime,
  type QgridLiveRealtimeModel,
  type QgridRealtimeConfig,
  type QgridRealtimeModel,
  type QgridRealtimeProviderOptions,
} from "./realtime";

export {
  QGRID_MAX_REQUEST_BODY_BYTES,
  QgridMediaHttpError,
  type QgridAntigravityImageProviderOptions,
  type QgridGrokMediaProviderOptions,
  type QgridMediaProviderConfig,
  type QgridOpenAIMediaProviderOptions,
  type QgridXaiImageProviderOptions,
} from "./image-model";

export {
  QgridVideoGenerationError,
  QgridVideoTimeoutError,
  resumeQgridVideo,
  type QgridVideoPollOptions,
  type QgridVideoResult,
  type QgridXaiVideoProviderOptions,
} from "./video-model";

export {
  type QgridOpenAITranscriptionProviderOptions,
  type QgridXaiTranscriptionProviderOptions,
} from "./transcription-model";

export { type QgridOpenAISpeechProviderOptions } from "./speech-model";

export { type QgridOpenAIDecisionProviderOptions } from "./decision-model";

export {
  QGRID_GROK_VOICES,
  QGRID_LIVE_VOICES,
  QGRID_OPENAI_SPEECH_VOICES,
  type QgridGrokVoice,
  type QgridLiveVoice,
  type QgridOpenAISpeechVoice,
} from "./voices";

export { createQgridLogger } from "./logger";

export { QgridXaiOptionsError, type QgridGrokEffort } from "./grok-options";

export type {
  QgridImageGenerationMetadata,
  QgridImageModel,
  QgridImageProviderConfig,
  QgridImageProviderOptions,
  QgridAnthropicEffort,
  QgridAnthropicModel,
  QgridAnthropicProviderConfig,
  QgridAnthropicProviderOptions,
  QgridAntigravityEffort,
  QgridAntigravityModel,
  QgridAntigravityProviderConfig,
  QgridAntigravityProviderOptions,
  QgridDecisionModel,
  QgridGrokModel,
  QgridGrokSpeechModel,
  QgridGrokTranscriptionModel,
  QgridLoggerConfig,
  QgridOpenAIEffort,
  QgridOpenAIModel,
  QgridOpenAIProviderConfig,
  QgridOpenAIProviderOptions,
  QgridOpenAISpeechModel,
  QgridOpenAITranscriptionModel,
  QgridProviderConfig,
  QgridProviderOptions,
  QgridSpeechModel,
  QgridSupportedModel,
  QgridTranscriptionModel,
  QgridVideoModel,
  QgridXaiProviderOptions,
} from "./index.types";

export default qgrid;
