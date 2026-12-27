// provider 라우팅과 토큰 캐시·통계. 캐시는 TokenSubscriber가 갱신한다.

import { createHash } from "node:crypto";

import {
  BadRequestException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from "sonamu";

import { SD } from "../../i18n/sd.generated";
import { type AnthropicDispatcher } from "../../utils/providers/anthropic/anthropic-dispatcher";
import { createFenceStripTransform } from "../../utils/providers/anthropic/fence-strip";
import { type AntigravityDispatcher } from "../../utils/providers/antigravity/antigravity-dispatcher";
import { getAccessToken, isOAuthTokenCredentials } from "../../utils/providers/common/credentials";
import { calculateCostUsd } from "../../utils/providers/common/model-cost";
import {
  type GenerateRequest,
  type GenerateResult,
  type GenerateStreamCallbacks,
  type MediaDispatcher,
  type ProviderDispatcher,
  type ProviderFunctionToolDefinition,
  type StreamCallbacks,
  type VoiceDispatcher,
} from "../../utils/providers/common/provider-dispatcher";
import {
  isJsonObject,
  isProviderId,
  type JsonValue,
  type ProviderId,
} from "../../utils/providers/common/provider-types";
import {
  CALLER_SCHEMA_LIMITS,
  parseAndValidateCallerSchemasDetailed,
  serializeAndValidateDispatchSchema,
} from "../../utils/providers/common/schema-validation";
import { strictify } from "../../utils/providers/common/strictifier";
import { type GrokTokenStateSnapshot } from "../../utils/providers/grok/grok-dispatcher";
import { type OpenAIDispatcher } from "../../utils/providers/openai/openai-dispatcher";
import { ImageGenerationError } from "../../utils/providers/openai/openai-responses-runtime";
import { type TokenSubsetA } from "../sonamu.generated";
import { type TokenCredentials } from "../token/token.types";
import { decideConvRouting, decideSessionPin, issueConvContext } from "./conv-routing";
import {
  maskToken,
  ProcessError,
  type ProviderStartupState,
  type QgridTool,
  type QueryInput,
  type QueryOutput,
  type TokenStats,
} from "./qgrid.types";
import { composeSystemWithSchemaContract, isColdSpawnProvider } from "./schema-prompt";
import { type TokenSubscriber } from "./token-subscriber";
import {
  applyToolCallEmulation,
  createEnvelopeWriter,
  type EnvelopeParseCache,
  isToolCallEnvelope,
} from "./tool-emulation";
import { buildToolCallSchema } from "./tool-emulation-schema";

export type InternalQueryInput = QueryInput & {
  preferredTokenId?: number;
  requirePreferredToken?: boolean;
  onProgress?: GenerateRequest["onProgress"];
  /** Pre-validated strictified output schema from frame preflight, avoiding double normalization. */
  precomputedOutputSchema?: JsonValue | null;
  /** Streams only: the turn's n-th tool call, counted from 0, gets the id `<prefix>_<n>`. */
  toolCallIdPrefix?: string;
  /**
   * Server-side only (GPT-Live delegation): turns on the provider's hosted web search. OpenAI and
   * Grok direct models; the Claude Code runtime has no such tool.
   */
  webSearch?: boolean;
};

// qgrid 상위가 provider 에 요구하는 실행 계약. 스트리밍은 공통 ProviderDispatcher 에 아직 없어서
// 여기서 합친다.
export type StreamingProviderDispatcher = ProviderDispatcher & {
  generateStream(req: GenerateRequest, cb: GenerateStreamCallbacks): Promise<void>;
};

// TokenSubscriber 가 grok row 를 전달하는 계약. credentials 는 DB JSONB 원본이며 dispatcher 가
// 자체 스키마로 검증한다.
export type GrokTokenRow = {
  id: number;
  name: string;
  credentials: TokenCredentials;
  quotaThreshold: number | null;
  weight: number;
};

export interface GrokTokenSink {
  onTokenAdded(
    id: number,
    name: string,
    credentials: TokenCredentials,
    quotaThreshold: number | null,
    weight: number,
  ): void | Promise<void>;
  onTokenUpdated(
    id: number,
    name: string,
    credentials: TokenCredentials,
    quotaThreshold: number | null,
    weight: number,
  ): void | Promise<void>;
  onTokenRemoved(id: number): void | Promise<void>;
  replaceTokens(rows: GrokTokenRow[]): void | Promise<void>;
}

/** Observability the concrete Grok dispatcher exposes beyond routing. */
export interface GrokTokenStateSource {
  tokenStates(): GrokTokenStateSnapshot[];
  /** Refreshes stale settings, subscription, and billing lookups for the usage view. */
  refreshUsage(tokenId: number): Promise<void>;
}

/** Media, voice, and token-state reporting are optional capabilities of a Grok dispatcher. */
export type GrokProviderDispatcher = StreamingProviderDispatcher &
  GrokTokenSink &
  Partial<MediaDispatcher & VoiceDispatcher & GrokTokenStateSource>;

export type QgridDispatcherOptions = {
  grokDispatcher?: GrokProviderDispatcher | null;
};

const PROVIDER_LABELS: Record<ProviderId, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  grok: "Grok",
  antigravity: "Antigravity",
};

// Antigravity(agy acp) 경로가 전달할 곳이 없는 옵션. 조용히 버리면 호출자는 적용된 줄 알고 성공을
// 받으므로 400 으로 거부한다. thinking:false 는 agy 에 끄는 수단이 없다.
function rejectUnsupportedAntigravityOptions(input: InternalQueryInput): void {
  const present: string[] = (["verbosity", "reasoningSummary", "serviceTier"] as const).filter(
    (key) => input[key] !== undefined,
  );

  if (input.imageGeneration) present.push("imageGeneration");

  if (input.imageGenerationOptions !== undefined) present.push("imageGenerationOptions");

  if (input.webSearch) present.push("webSearch");

  if (input.thinking === false) present.push("thinking: false");

  if (present.length === 0) return;

  throw new BadRequestException(
    SD("error.detail")(`Antigravity route does not support option(s): ${present.join(", ")}`),
  );
}

export class QgridDispatcherClass {
  tokens = new Map<number, TokenSubsetA>();

  // 프로세스 시작 이후 완료된 provider generation 수. 실패/중간 시도는 제외하며,
  // 후속 tool turn도 한 generation으로 센다. 동명 토큰은 provider별로 분리한다.
  requestCounts = new Map<string, number>();

  subscriber: TokenSubscriber | null = null;

  // provider route prefix → 실행 dispatcher. 등록되지 않은 provider 는 not-ready 로 응답한다.
  readonly dispatchers = new Map<ProviderId, StreamingProviderDispatcher>();
  #openaiDispatcher: OpenAIDispatcher | null = null;
  #anthropicDispatcher: AnthropicDispatcher | null = null;
  #grokDispatcher: GrokProviderDispatcher | null = null;
  #antigravityDispatcher: AntigravityDispatcher | null = null;

  // HTTP가 dispatcher보다 먼저 열리므로 초기화 중과 초기화 실패를 구분한다.
  // grok/antigravity 는 bootstrap 이 붙기 전까지 상태가 없으며, 없으면 기동 중으로 본다.
  startupState: Record<"openai" | "anthropic", ProviderStartupState> &
    Partial<Record<"grok" | "antigravity", ProviderStartupState>> = {
    openai: "starting",
    anthropic: "starting",
  };

  constructor(options: QgridDispatcherOptions = {}) {
    if (options.grokDispatcher) this.grokDispatcher = options.grokDispatcher;
  }

  get openaiDispatcher(): OpenAIDispatcher | null {
    return this.#openaiDispatcher;
  }

  set openaiDispatcher(dispatcher: OpenAIDispatcher | null) {
    this.#openaiDispatcher = dispatcher;
    this.register("openai", dispatcher);
  }

  get anthropicDispatcher(): AnthropicDispatcher | null {
    return this.#anthropicDispatcher;
  }

  set anthropicDispatcher(dispatcher: AnthropicDispatcher | null) {
    this.#anthropicDispatcher = dispatcher;
    this.register("anthropic", dispatcher);
  }

  get grokDispatcher(): GrokProviderDispatcher | null {
    return this.#grokDispatcher;
  }

  set grokDispatcher(dispatcher: GrokProviderDispatcher | null) {
    this.#grokDispatcher = dispatcher;
    this.register("grok", dispatcher);
  }

  get antigravityDispatcher(): AntigravityDispatcher | null {
    return this.#antigravityDispatcher;
  }

  set antigravityDispatcher(dispatcher: AntigravityDispatcher | null) {
    this.#antigravityDispatcher = dispatcher;
    this.register("antigravity", dispatcher);
  }

  register(provider: ProviderId, dispatcher: StreamingProviderDispatcher | null): void {
    if (dispatcher) this.dispatchers.set(provider, dispatcher);
    else this.dispatchers.delete(provider);
  }

  // 초기화 중에는 503 + Retry-After, 초기화 실패에는 500을 반환한다.
  notReadyError(provider: ProviderId): Error {
    const label = PROVIDER_LABELS[provider];

    return this.startupState[provider] === "failed"
      ? new InternalServerErrorException(SD("qgrid.dispatcherFailed")(label))
      : new ServiceUnavailableException(SD("qgrid.dispatcherStarting")(label));
  }

  // prefix 없는/미지원 prefix 는 기존대로 ProcessError, 지원 provider 의 미등록은 not-ready.
  resolveDispatcher(input: QueryInput, provider: string | undefined): ResolvedDispatcher {
    if (!isProviderId(provider)) throw directLlmApiFallbackNotImplemented(input);
    const dispatcher = this.dispatchers.get(provider);

    if (!dispatcher || this.startupState[provider] === "failed") throw this.notReadyError(provider);

    return { provider, dispatcher };
  }

  recordCompleted(provider: string, tokenName: string): void {
    const key = `${provider}\0${tokenName}`;
    this.requestCounts.set(key, (this.requestCounts.get(key) ?? 0) + 1);
  }

  replaceCache(rows: TokenSubsetA[]): void {
    this.tokens = new Map(rows.map((r) => [r.id, r]));
  }

  getStats(): TokenStats[] {
    return [...this.tokens.values()].map((r) => ({
      token: isOAuthTokenCredentials(r.credentials)
        ? maskToken(getAccessToken(r.credentials))
        : "keychain",
      name: r.name,
      provider: r.provider,
      requests: this.requestCounts.get(`${r.provider}\0${r.name}`) ?? 0,
    }));
  }

  async query(input: InternalQueryInput, abortSignal?: AbortSignal): Promise<QueryOutput> {
    const route = parseProviderRoute(input.model);

    const outputSchema =
      input.precomputedOutputSchema !== undefined
        ? (input.precomputedOutputSchema ?? undefined)
        : buildAndValidateStrictOutputSchema(input, route.provider);

    const answerKind = input.jsonSchema ? ("json" as const) : ("text" as const);
    const { provider, dispatcher } = this.resolveDispatcher(input, route.provider);

    if (isColdSpawnProvider(provider)) {
      if (provider === "antigravity") rejectUnsupportedAntigravityOptions(input);
      else if (input.webSearch) throw new Error("web search is not available on anthropic/ models");
      const decision = decideConvRouting(input);

      const result = await dispatcher.generate({
        model: input.model,
        systemPrompt: composeSystemWithSchemaContract(input.system, input),
        thinking: input.thinking,
        effort: input.thinking === false ? undefined : input.effort,
        timeoutMs: input.timeout,
        abortSignal,
        coldInput: decision.coldInput,
        coldHistory: decision.coldHistory,
        preferredTokenId: input.preferredTokenId,
        sessionPin: decideSessionPin(input),
        imageGeneration: input.imageGeneration,
        imageGenerationOptions: input.imageGenerationOptions,
        onProgress: input.onProgress,
      });

      this.recordCompleted(provider, result.tokenName);

      return applyToolCallEmulation(toEmulationResult(result), input.tools, {
        threadCoord: issueConvContext(result.threadCoord, decision),
        answerKind,
        toolChoice: input.toolChoice,
      });
    }

    const decision = decideConvRouting(input, {
      directProvider: provider,
      modelNamespace: `${provider}/${route.model}`,
    });

    let parsedEnvelope: EnvelopeParseCache | undefined;

    const result = await dispatcher.generate({
      ...buildDirectRequest(
        input,
        provider,
        route.model,
        outputSchema,
        answerKind,
        abortSignal,
        (cache) => {
          parsedEnvelope = cache;
        },
      ),
      promptCacheKey: input.imageGeneration ? undefined : decision.promptCacheKey,
      preferredTokenId:
        input.preferredTokenId ?? (input.imageGeneration ? undefined : decision.preferredTokenId),
      coldInput: decision.coldInput,
      coldHistory: decision.coldHistory,
    });

    this.recordCompleted(provider, result.tokenName);

    // 이미지 요청은 cold-only(R8)라 재사용 좌표를 발급하지 않는다. 좌표를 실으면
    // sessionKey 소비자의 warm 좌표를 죽은 좌표로 덮어써 다음 텍스트 turn 이 cold 로 떨어진다.
    const coord = input.imageGeneration
      ? undefined
      : issueConvContext(result.threadCoord, decision, result.threadCoord.workerId);

    return applyToolCallEmulation(toEmulationResult(result, input.serviceTier), input.tools, {
      threadCoord: coord,
      images: result.images,
      answerKind,
      toolChoice: input.toolChoice,
      parsedEnvelope,
      nativeToolCalls: usesNativeTools(provider) ? (result.toolCalls ?? []) : undefined,
    });
  }

  async queryStream(
    input: InternalQueryInput,
    cb: StreamCallbacks<QueryOutput>,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const route = parseProviderRoute(input.model);

    const outputSchema =
      input.precomputedOutputSchema !== undefined
        ? (input.precomputedOutputSchema ?? undefined)
        : buildAndValidateStrictOutputSchema(input, route.provider);

    const answerKind = input.jsonSchema ? ("json" as const) : ("text" as const);
    const { provider, dispatcher } = this.resolveDispatcher(input, route.provider);

    if (isColdSpawnProvider(provider)) {
      if (provider === "antigravity") rejectUnsupportedAntigravityOptions(input);

      // 구조화 응답은 최종 텍스트와 델타 모두 코드펜스를 제거한다.
      const hasSchemaContract = input.jsonSchema !== undefined || Boolean(input.tools?.length);
      const fenceStrip = hasSchemaContract ? createFenceStripTransform() : undefined;

      const emitDelta = fenceStrip
        ? (text: string) => {
            const safe = fenceStrip.push(text);

            if (safe) cb.onDelta(safe);
          }
        : cb.onDelta;

      const decision = decideConvRouting(input);
      await dispatcher.generateStream(
        {
          model: input.model,
          systemPrompt: composeSystemWithSchemaContract(input.system, input),
          thinking: input.thinking,
          effort: input.thinking === false ? undefined : input.effort,
          coldInput: decision.coldInput,
          coldHistory: decision.coldHistory,
          preferredTokenId: input.preferredTokenId,
          sessionPin: decideSessionPin(input),
          timeoutMs: input.timeout,
          abortSignal,
          imageGeneration: input.imageGeneration,
          imageGenerationOptions: input.imageGenerationOptions,
          onProgress: input.onProgress,
        },
        {
          onDelta: emitDelta,
          onThreadId: cb.onThreadId,
          onComplete: (turnResult) => {
            this.recordCompleted(provider, turnResult.tokenName);
            // 닫는 펜스 판정 때문에 보류한 텍스트를 완료 전에 방출한다.
            const rest = fenceStrip?.flush();

            if (rest) cb.onDelta(rest);

            const issuedCoord = issueConvContext(turnResult.threadCoord, decision);
            cb.onComplete(
              applyToolCallEmulation(toEmulationResult(turnResult), input.tools, {
                threadCoord: issuedCoord,
                answerKind,
                toolChoice: input.toolChoice,
                toolCallIdPrefix: input.toolCallIdPrefix,
              }),
            );
          },
          onError: cb.onError,
        },
      );

      return;
    }

    const decision = decideConvRouting(input, {
      directProvider: provider,
      modelNamespace: `${provider}/${route.model}`,
    });

    let parsedEnvelope: EnvelopeParseCache | undefined;

    // The stream contract carries tool turns as envelope text, so native deltas are rewritten into it.
    const envelopeWriter =
      input.tools?.length && usesNativeTools(provider)
        ? createEnvelopeWriter(answerKind, cb.onDelta)
        : undefined;

    await dispatcher.generateStream(
      {
        ...buildDirectRequest(
          input,
          provider,
          route.model,
          outputSchema,
          answerKind,
          abortSignal,
          (cache) => {
            parsedEnvelope = cache;
          },
        ),
        promptCacheKey: decision.promptCacheKey,
        preferredTokenId: input.preferredTokenId ?? decision.preferredTokenId,
        coldInput: decision.coldInput,
        coldHistory: decision.coldHistory,
      },
      {
        onDelta: envelopeWriter?.text ?? cb.onDelta,
        onToolInput: envelopeWriter?.toolInput,
        onThreadId: cb.onThreadId,
        onTurnId: cb.onTurnId,
        onComplete: (turnResult) => {
          this.recordCompleted(provider, turnResult.tokenName);
          envelopeWriter?.end();
          cb.onComplete(
            applyToolCallEmulation(toEmulationResult(turnResult, input.serviceTier), input.tools, {
              threadCoord: issueConvContext(
                turnResult.threadCoord,
                decision,
                turnResult.threadCoord.workerId,
              ),
              answerKind,
              toolChoice: input.toolChoice,
              toolCallIdPrefix: input.toolCallIdPrefix,
              parsedEnvelope,
              nativeToolCalls: usesNativeTools(provider) ? (turnResult.toolCalls ?? []) : undefined,
            }),
          );
        },
        onError: cb.onError,
      },
    );
  }
}

// OpenAI takes caller tools as native functions; every other provider uses the tool envelope.
function usesNativeTools(provider: string | undefined): boolean {
  return provider === "openai";
}

// Direct provider(OpenAI, Grok) 공통 요청 필드. cache affinity 필드는 stream 여부에 따라 호출부가 채운다.
function buildDirectRequest(
  input: InternalQueryInput,
  provider: ProviderId,
  model: string,
  outputSchema: JsonValue | undefined,
  answerKind: "json" | "text",
  abortSignal: AbortSignal | undefined,
  onParsedEnvelope?: (cache: EnvelopeParseCache) => void,
): Omit<GenerateRequest, "coldInput" | "coldHistory" | "promptCacheKey" | "preferredTokenId"> {
  const request: Omit<
    GenerateRequest,
    "coldInput" | "coldHistory" | "promptCacheKey" | "preferredTokenId"
  > = {
    model,
    systemPrompt: input.system,
    outputSchema,
    stopAfterOutputMessage:
      input.tools?.length && !usesNativeTools(provider)
        ? (text) => isToolCallEnvelope(text, input.tools!, answerKind, onParsedEnvelope)
        : undefined,
    thinking: input.thinking,
    effort: input.thinking === false ? undefined : input.effort,
    verbosity: input.verbosity,
    reasoningSummary: input.reasoningSummary,
    serviceTier: input.serviceTier,
    timeoutMs: input.timeout,
    requirePreferredToken: input.requirePreferredToken,
    abortSignal,
    imageGeneration: input.imageGeneration,
    imageGenerationOptions: input.imageGenerationOptions,
    onProgress: input.onProgress,
  };

  if (input.webSearch) request.tools = [{ type: "web_search" }];

  if (input.tools?.length && usesNativeTools(provider)) {
    request.tools = [...(request.tools ?? []), ...input.tools.map(toFunctionTool)];
    request.toolChoice = input.toolChoice;
  }

  // Opaque namespaces; the Grok dispatcher reads `xai`, OpenAI ignores it.
  if (input.providerOptions?.xai) {
    request.providerOptions = { xai: { ...input.providerOptions.xai } };
  }

  return request;
}

function toFunctionTool(tool: QgridTool): ProviderFunctionToolDefinition {
  const definition: ProviderFunctionToolDefinition = {
    type: "function",
    name: tool.name,
    // SAFETY: the request arrived as JSON, and the schema pipeline has already serialized it.
    parameters: tool.inputSchema as JsonValue,
    // Strict mode rewrites optional fields and open objects, and Astra's backend rejects it.
    strict: false,
  };

  if (tool.description) definition.description = tool.description;

  return definition;
}

interface ProviderRoute {
  provider?: string;
  model: string;
}

function parseProviderRoute(model: string | undefined): ProviderRoute {
  if (!model?.includes("/")) {
    return { model: model ?? "" };
  }

  const [provider, routedModel] = model.split("/", 2);

  if (!provider || !routedModel) throw new ProcessError("unknown model");

  return { provider, model: routedModel };
}

function directLlmApiFallbackNotImplemented(input: QueryInput): ProcessError {
  return new ProcessError(
    `Direct LLM API fallback not implemented for model: ${input.model ?? "<default>"}`,
  );
}

const STRICT_SCHEMA_CACHE_MAX = 256;
const strictSchemaCache = new Map<string, JsonValue>();

function getCachedStrictSchema(key: string): JsonValue | undefined {
  const cached = strictSchemaCache.get(key);

  if (cached === undefined) return undefined;
  strictSchemaCache.delete(key);
  strictSchemaCache.set(key, cached);

  return cached;
}

function setCachedStrictSchema(key: string, value: JsonValue): void {
  if (strictSchemaCache.size >= STRICT_SCHEMA_CACHE_MAX) {
    const oldest = strictSchemaCache.keys().next().value;

    if (oldest !== undefined) strictSchemaCache.delete(oldest);
  }

  strictSchemaCache.set(key, value);
}

function strictSchemaCacheKey(
  provider: string | undefined,
  jsonSchema: string | undefined,
  tools: QueryInput["tools"],
  serializedToolSchemas: readonly string[],
  toolChoice: QueryInput["toolChoice"],
): string {
  const hash = createHash("sha256");

  const writeField = (value: string | undefined): void => {
    if (value === undefined) {
      hash.update("u;");

      return;
    }

    // Hash raw UTF-16LE code units so lone surrogates (e.g. \uD800) stay distinct from \uFFFD.
    hash.update(`s:${value.length}:`);
    hash.update(Buffer.from(value, "utf16le"));
    hash.update(";");
  };

  writeField(provider);
  writeField(jsonSchema);
  writeField(toolChoice);

  if (tools?.length) {
    hash.update(`t:${tools.length};`);

    for (let i = 0; i < tools.length; i += 1) {
      const tool = tools[i]!;
      writeField(tool.name);
      writeField(tool.description);
      writeField(serializedToolSchemas[i] ?? "");
    }
  }

  return hash.digest("hex");
}

export function buildStrictOutputSchema(
  input: Pick<QueryInput, "tools" | "jsonSchema">,
  provider?: string,
): JsonValue | undefined {
  const validated = parseAndValidateCallerSchemasDetailed(input);

  const outputSchema = input.tools?.length
    ? buildToolCallSchema(input.tools, validated.outputSchema, validated.serializedToolSchemas)
    : validated.outputSchema;

  if (!outputSchema) return undefined;

  // Boolean and other non-object schemas have nothing to tighten and pass through unchanged.
  return isJsonObject(outputSchema) ? strictify(outputSchema, { provider }) : outputSchema;
}

export function buildAndValidateStrictOutputSchema(
  input: Pick<QueryInput, "model" | "tools" | "jsonSchema" | "toolChoice">,
  provider = parseProviderRoute(input.model).provider,
): JsonValue | undefined {
  if (input.jsonSchema === undefined && !input.tools?.length) return undefined;

  if (
    !isColdSpawnProvider(provider) &&
    !input.tools?.length &&
    input.jsonSchema !== undefined &&
    Buffer.byteLength(input.jsonSchema, "utf8") <= CALLER_SCHEMA_LIMITS.maxUtf8Bytes
  ) {
    const key = strictSchemaCacheKey(provider, input.jsonSchema, undefined, [], undefined);
    const cached = getCachedStrictSchema(key);

    if (cached !== undefined) return cached;
  }

  const validated = parseAndValidateCallerSchemasDetailed(input);

  // 원본 스키마만 검증해 프롬프트로 전달하고, 응답 검증은 소비자에 맡긴다.
  if (isColdSpawnProvider(provider)) {
    return undefined;
  }

  const key = strictSchemaCacheKey(
    provider,
    input.jsonSchema,
    input.tools,
    validated.serializedToolSchemas,
    input.toolChoice,
  );

  const cached = getCachedStrictSchema(key);

  if (cached !== undefined) return cached;

  const emulatedTools = usesNativeTools(provider) ? undefined : input.tools;

  const rawSchema = emulatedTools?.length
    ? buildToolCallSchema(
        emulatedTools,
        validated.outputSchema,
        validated.serializedToolSchemas,
        input.toolChoice,
      )
    : validated.outputSchema;

  if (!rawSchema) return undefined;

  const outputSchema = isJsonObject(rawSchema) ? strictify(rawSchema, { provider }) : rawSchema;
  serializeAndValidateDispatchSchema(outputSchema);
  setCachedStrictSchema(key, outputSchema);

  return outputSchema;
}

export function completedDriverFromImageFailure(
  cause: unknown,
  serviceTier?: string,
): QueryOutput | undefined {
  if (!(cause instanceof ImageGenerationError) || !cause.completedDriver) return undefined;

  return applyToolCallEmulation(toEmulationResult(cause.completedDriver, serviceTier), undefined, {
    answerKind: "text",
  });
}

// Anthropic adapter 는 cache creation 을 inputTokens 에 포함해 표준화하고, 별도 필드에도 보존한다.
function toEmulationResult(
  result: GenerateResult,
  serviceTier?: string,
): Omit<QueryOutput, "content" | "finishReason" | "runContext"> {
  // A provider that labels its own cost (Grok ticks) is authoritative even at 0; otherwise only a
  // positive provider cost (Claude Code total_cost_usd) wins over the price table.
  const hasProviderCost =
    result.costUsd !== undefined && (result.costSource === "provider" || result.costUsd > 0);

  const emulationResult: Omit<QueryOutput, "content" | "finishReason" | "runContext"> = {
    text: result.text,
    tokenName: result.tokenName,
    model: result.model,
    requestedModel: result.requestedModel,
    modelFallbacks: result.modelFallbacks,
    usage: {
      input_tokens: result.usage.inputTokens,
      output_tokens: result.usage.outputTokens,
      reasoning_tokens: result.usage.reasoningOutputTokens,
      cache_creation_input_tokens: result.usage.cacheCreationInputTokens ?? 0,
      cache_creation_5m_input_tokens: result.usage.cacheCreationInputTokens5m,
      cache_creation_1h_input_tokens: result.usage.cacheCreationInputTokens1h,
      cache_read_input_tokens: result.usage.cachedInputTokens,
    },
    durationMs: result.durationMs,
    ttftMs: result.ttftMs ?? 0,
    costUsd: hasProviderCost
      ? result.costUsd!
      : calculateCostUsd(
          result.model,
          {
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            cachedInputTokens: result.usage.cachedInputTokens,
            cacheCreationInputTokens: result.usage.cacheCreationInputTokens ?? 0,
            cacheCreationInputTokens5m: result.usage.cacheCreationInputTokens5m,
            cacheCreationInputTokens1h: result.usage.cacheCreationInputTokens1h,
          },
          serviceTier,
        ),
    costSource: hasProviderCost ? (result.costSource ?? "provider") : "pricing_table",
  };

  if (result.providerMetadata?.xai) {
    emulationResult.providerMetadata = { xai: result.providerMetadata.xai };
  }

  return emulationResult;
}

export const QgridDispatcher = new QgridDispatcherClass();

interface ResolvedDispatcher {
  provider: ProviderId;
  dispatcher: StreamingProviderDispatcher;
}
