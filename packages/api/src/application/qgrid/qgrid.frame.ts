import crypto from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { getLogger } from "@logtape/logtape";
import { type FastifyReply, type FastifyRequest } from "fastify";
import {
  api,
  BadRequestException,
  BaseFrameClass,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  SoException,
  Sonamu,
  stream,
  websocket,
  type WebSocketContext,
} from "sonamu";
import { getCacheManagerRef } from "sonamu/cache";
import { z } from "zod";

import { type LocalizedString, SD } from "../../i18n/sd.generated";
import { AntigravityCapacityError } from "../../utils/providers/antigravity/agy-agent";
import {
  agyCliCheckToError,
  AntigravityAuthRequiredError,
  checkAgyCli,
  probeAgyUsage,
} from "../../utils/providers/antigravity/agy-cli";
import {
  isTransparentPng,
  pngDimensions,
  sniffImageMediaType,
} from "../../utils/providers/antigravity/agy-image";
import { agyLogins } from "../../utils/providers/antigravity/agy-login";
import {
  ANTIGRAVITY_FIVE_HOUR_WINDOW_MINS,
  ANTIGRAVITY_IMAGE_ASPECT_RATIOS,
  ANTIGRAVITY_IMAGE_DRIVER_MODEL,
  ANTIGRAVITY_IMAGE_MODEL,
  ANTIGRAVITY_TRANSPARENT_BACKGROUND_PROMPT,
  ANTIGRAVITY_PROVIDER,
  ANTIGRAVITY_TOKEN_NAME,
  ANTIGRAVITY_WEEKLY_WINDOW_MINS,
} from "../../utils/providers/antigravity/antigravity-constants";
import {
  antigravityHomeBase,
  createAntigravitySlot,
  removeAntigravitySlot,
  resolveAntigravityHome,
} from "../../utils/providers/antigravity/antigravity-home";
import {
  invalidateAntigravityQuota,
  readAntigravityQuota,
} from "../../utils/providers/antigravity/antigravity-quota";
import {
  getAccessToken,
  getExpiresAt,
  getRefreshToken,
} from "../../utils/providers/common/credentials";
import {
  type AntigravityImageCost,
  antigravityImageCost,
  calculateCostUsd,
  type GrokMediaCost,
  grokImageCost,
  grokReportedCost,
  grokSpeechCost,
  liveCost,
  openaiDecisionCost,
  openaiSpeechCost,
  sttCost,
  type VoiceCost,
} from "../../utils/providers/common/model-cost";
import {
  type MediaDispatcher,
  type MediaTokenSelection,
  type VoiceDispatcher,
} from "../../utils/providers/common/provider-dispatcher";
import { isProviderId, type JsonValue } from "../../utils/providers/common/provider-types";
import { CallerSchemaValidationError } from "../../utils/providers/common/schema-validation";
import {
  GROK_IMAGE_DEFAULT_MODEL,
  GROK_STT_DEFAULT_MODEL,
  GROK_VIDEO_DEFAULT_MODEL,
  GrokCapabilityUnavailableError,
  GrokCapacityError,
  GrokInvalidRequestError,
  GrokNoWorkersError,
  GrokOnDemandExcludedError,
  GrokRateLimitedError,
  GrokZdrVideoUnavailableError,
  completeGrokOAuth,
  GrokCredentials as StrictGrokCredentials,
  GrokOAuthError,
  type GrokRefreshCoordinator,
  type GrokTokenStateSnapshot,
  pollGrokDeviceCode,
  startGrokDeviceCode,
  startGrokOAuth,
} from "../../utils/providers/grok";
import { GrokHttpError } from "../../utils/providers/grok/grok-direct-client";
import {
  decodeGrokImages,
  GrokContentPolicyError,
  summarizeGrokVideoStatus,
} from "../../utils/providers/grok/grok-media-client";
import {
  GROK_TTS_DEFAULT_FORMAT,
  GROK_TTS_DEFAULT_LANGUAGE,
  GROK_TTS_DEFAULT_VOICE,
} from "../../utils/providers/grok/grok-voice-client";
import { OpenAIProtocolError } from "../../utils/providers/openai/openai-backend-protocol";
import {
  OPENAI_CALLBACK_PORTS,
  openAICallbackRedirectUri,
  startOpenAICallbackRelay,
} from "../../utils/providers/openai/openai-callback-relay";
import { OpenAICapacityError } from "../../utils/providers/openai/openai-concurrency";
import {
  decisionIssues,
  fromOpenAIDecisionResult,
  toOpenAIDecisionRequest,
} from "../../utils/providers/openai/openai-decisions";
import { type OpenAIDispatcher } from "../../utils/providers/openai/openai-dispatcher";
import {
  buildOpenAIAuthUrl,
  exchangeOpenAICode,
  generateOpenAIPKCE,
} from "../../utils/providers/openai/openai-oauth";
import {
  OPENAI_LIVE_DEFAULT_VOICE,
  OPENAI_LIVE_MODEL,
  OPENAI_REALTIME_DEFAULT_SPEECH_MODEL,
  OPENAI_REALTIME_DEFAULT_TRANSCRIPTION_MODEL,
  OPENAI_REALTIME_DEFAULT_VOICE,
  OPENAI_REALTIME_SAMPLE_RATE,
  prepareRealtimeInput,
  wrapPcmAsWav,
} from "../../utils/providers/openai/openai-realtime-protocol";
import {
  type OpenAILiveDelegation,
  type OpenAILiveSummary,
  type OpenAILiveTurn,
  OPENAI_STREAM_DEFAULT_TRANSCRIPTION_MODEL,
  OpenAIVoiceInputError,
} from "../../utils/providers/openai/openai-voice-client";
import { alignSpeech } from "../../utils/speech-aligner";
import { wordsFromCharTimestamps } from "../../utils/speech-alignment";
import {
  type FinishRunParams,
  MICRO_USD,
  RequestLogModel,
  type RequestLogStepFields,
} from "../request-log/request-log.model";
import { type HistoryItems, type RequestLogListParams } from "../request-log/request-log.types";
import { type TokenSubsetA } from "../sonamu.generated";
import { buildModelCatalog } from "./model-catalog";
import { type StreamOutEvent, TranscribeStreamSession } from "./transcribe-stream";

/** Fields token refresh reads; dispatchers pass their pooled view of a token. */
type RefreshableToken = Pick<TokenSubsetA, "id" | "name" | "provider" | "credentials">;

import { TokenModel, type TokenUpdateFields } from "../token/token.model";
import {
  AntigravityCredentials,
  GrokCredentials as StoredGrokCredentials,
  TokenCredentials,
  type TokenSaveParams,
} from "../token/token.types";
import {
  CONSOLE_CALLBACK_URL,
  type AnthropicUsageRaw,
  buildAuthUrl,
  exchangeCodeForTokens,
  fetchUsage,
  generatePKCE,
  refreshAccessToken,
  RefreshFailedError,
} from "./oauth";
import { CODEX_IMAGE_GENERATION_MODEL } from "./qgrid-image-generation";
import { imagePlaceholderForLog } from "./qgrid-response-format";
import {
  afterQuery,
  beforeQuery,
  finishRunAborted,
  finishRunWithError,
  maskDataUrls,
  runProgressRecorder,
} from "./qgrid-run-lifecycle";
import {
  buildAndValidateStrictOutputSchema,
  completedDriverFromImageFailure,
  type InternalQueryInput,
  QgridDispatcher,
} from "./qgrid.dispatcher";
import {
  type QueryInput,
  type AntigravityAccountCreated,
  type AntigravityLoginStart,
  type AntigravityRegisterResult,
  type AntigravityStatusResponse,
  type AppendStepInput,
  type CreateRunInput,
  DecideInput,
  type DecideOutput,
  type FinishRunInput,
  GenerateImagesInput,
  type GenerateImagesOutput,
  LiveCallInput,
  TranscribeStreamInEvents,
  TranscribeStreamOutEvents,
  TranscribeStreamStart,
  type LiveCallOutput,
  type LiveHistoryItem,
  OpenAIDecisionRequest,
  SpeakInput,
  type SpeakOutput,
  TranscribeInput,
  type TranscribeOutput,
  VideoStartInput,
  type VideoStartOutput,
  VideoStatusInput,
  type VideoStatusOutput,
  type GrokDeviceCodeStart,
  type GrokDevicePollResult,
  type HealthResponse,
  type ModelCatalog,
  type OAuthStartResult,
  type QueryOutput,
  type QgridRunContext,
  type QgridThreadCoord,
  REQUEST_BODY_LIMIT_BYTES,
  StreamEvents,
  type TokenStats,
  type TotalCostByTokenResponse,
  type UsageResponse,
} from "./qgrid.types";
import { deactivateAuthDeadToken, notifyTokenAdded } from "./token-death";
import { ToolSchemaCompositionError } from "./tool-emulation-schema";

interface PendingStreamEntry {
  args: InternalQueryInput;
  precomputedOutputSchema: JsonValue | null;
  expiry: ReturnType<typeof setTimeout>;
  expiresAt: number;
  estimatedBytes: number;
}

const PENDING_STREAM_TTL_MS = 30_000;
const PENDING_STREAMS_MAX_ENTRIES = 256;
const PENDING_STREAMS_MAX_BYTES = 128 * 1024 * 1024;
const pendingStreams = new Map<string, PendingStreamEntry>();
let pendingStreamsBytes = 0;

function estimatePendingStreamBytes(
  args: QueryInput,
  precomputedOutputSchema: JsonValue | null,
): number {
  const argsBytes = Buffer.byteLength(JSON.stringify(args), "utf8");

  if (precomputedOutputSchema === null) return argsBytes;

  return argsBytes + Buffer.byteLength(JSON.stringify(precomputedOutputSchema), "utf8");
}

function deletePendingStream(streamId: string): PendingStreamEntry | undefined {
  const entry = pendingStreams.get(streamId);

  if (!entry) return undefined;
  clearTimeout(entry.expiry);
  pendingStreams.delete(streamId);
  pendingStreamsBytes = Math.max(0, pendingStreamsBytes - entry.estimatedBytes);

  return entry;
}

function pruneExpiredPendingStreams(now: number): void {
  for (const [id, entry] of pendingStreams) {
    if (entry.expiresAt > now) break;
    deletePendingStream(id);
  }
}

function storePendingStream(
  streamId: string,
  args: InternalQueryInput,
  precomputedOutputSchema: JsonValue | null,
): void {
  const estimatedBytes = estimatePendingStreamBytes(args, precomputedOutputSchema);

  if (estimatedBytes > PENDING_STREAMS_MAX_BYTES) {
    throw new BadRequestException(
      SD("error.detail")("prepared stream payload exceeds pending stream memory limit"),
    );
  }

  const now = Date.now();
  pruneExpiredPendingStreams(now);

  if (
    pendingStreams.size >= PENDING_STREAMS_MAX_ENTRIES ||
    pendingStreamsBytes + estimatedBytes > PENDING_STREAMS_MAX_BYTES
  ) {
    throw new ServiceUnavailableException(
      SD("error.detail")("too many prepared streams in flight; retry shortly"),
    );
  }

  const expiry = setTimeout(() => {
    deletePendingStream(streamId);
  }, PENDING_STREAM_TTL_MS);

  expiry.unref?.();
  pendingStreams.set(streamId, {
    args,
    precomputedOutputSchema,
    expiry,
    expiresAt: now + PENDING_STREAM_TTL_MS,
    estimatedBytes,
  });
  pendingStreamsBytes += estimatedBytes;
}

const PendingOAuth = z.object({
  codeVerifier: z.string(),
  name: z.string(),
  redirectUri: z.string(),
  provider: z.enum(["anthropic", "openai", "grok"]),
});

type PendingOAuth = z.infer<typeof PendingOAuth>;

const OAUTH_STATE_PREFIX = "oauth:state:";
const OAUTH_STATE_TTL = "5m";
const OAUTH_STATE_TTL_MS = 5 * 60_000;

// A bare pasted Grok code carries no state, so it binds to the newest pending Grok login.
const GROK_LATEST_STATE_KEY = "oauth:grok:latest";
const GROK_DEVICE_PREFIX = "oauth:grok:device:";

const PendingGrokDevice = z.object({
  name: z.string(),
  interval: z.number(),
  expiresAtMs: z.number(),
});

type PendingGrokDevice = z.infer<typeof PendingGrokDevice>;

function unixSecondsToIso(seconds: number | null | undefined): string | null {
  return seconds === null || seconds === undefined ? null : new Date(seconds * 1000).toISOString();
}

async function setOAuthState(state: string, data: PendingOAuth): Promise<void> {
  const cache = getCacheManagerRef();

  if (!cache) throw new Error("CacheManager not initialized");
  await cache.set({
    key: `${OAUTH_STATE_PREFIX}${state}`,
    value: JSON.stringify(data),
    ttl: OAUTH_STATE_TTL,
  });
}

async function getOAuthState(state: string): Promise<PendingOAuth | undefined> {
  const cache = getCacheManagerRef();

  if (!cache) throw new Error("CacheManager not initialized");
  const raw = await cache.get<string>({ key: `${OAUTH_STATE_PREFIX}${state}` });

  if (!raw) return undefined;

  return PendingOAuth.safeParse(JSON.parse(raw)).data;
}

async function deleteOAuthState(state: string): Promise<void> {
  const cache = getCacheManagerRef();

  if (!cache) return;
  await cache.delete({ key: `${OAUTH_STATE_PREFIX}${state}` });
}

async function setGrokLatestState(state: string): Promise<void> {
  const cache = getCacheManagerRef();

  if (!cache) throw new Error("CacheManager not initialized");
  await cache.set({ key: GROK_LATEST_STATE_KEY, value: state, ttl: OAUTH_STATE_TTL });
}

async function getGrokLatestState(): Promise<string | undefined> {
  const cache = getCacheManagerRef();

  if (!cache) throw new Error("CacheManager not initialized");

  return (await cache.get<string>({ key: GROK_LATEST_STATE_KEY })) ?? undefined;
}

async function setGrokDeviceState(deviceCode: string, data: PendingGrokDevice): Promise<void> {
  const cache = getCacheManagerRef();

  if (!cache) throw new Error("CacheManager not initialized");
  const ttlSec = Math.max(1, Math.ceil((data.expiresAtMs - Date.now()) / 1000));
  await cache.set({
    key: `${GROK_DEVICE_PREFIX}${deviceCode}`,
    value: JSON.stringify(data),
    ttl: `${ttlSec}s`,
  });
}

async function getGrokDeviceState(deviceCode: string): Promise<PendingGrokDevice | undefined> {
  const cache = getCacheManagerRef();

  if (!cache) throw new Error("CacheManager not initialized");
  const raw = await cache.get<string>({ key: `${GROK_DEVICE_PREFIX}${deviceCode}` });

  if (!raw) return undefined;
  const data = PendingGrokDevice.safeParse(JSON.parse(raw)).data;

  return data && data.expiresAtMs > Date.now() ? data : undefined;
}

async function deleteGrokDeviceState(deviceCode: string): Promise<void> {
  const cache = getCacheManagerRef();

  if (!cache) return;
  await cache.delete({ key: `${GROK_DEVICE_PREFIX}${deviceCode}` });
}

function grokOAuthBadRequest(cause: unknown): never {
  if (cause instanceof GrokOAuthError) {
    throw new BadRequestException(SD("qgrid.grokLoginFailed")(cause.message));
  }

  throw cause;
}

// The usage view waits this long for a lookup refresh; a slower one still fills the cache.
const GROK_USAGE_REFRESH_WAIT_MS = 3_000;

async function refreshGrokUsage(tokenId: number): Promise<void> {
  const refresh = QgridDispatcher.grokDispatcher?.refreshUsage?.(tokenId);

  if (!refresh) return;

  const settled = (async () => {
    try {
      await refresh;
    } catch (e) {
      logger.warn(
        `grok usage refresh failed for token ${tokenId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  })();

  await Promise.race([settled, sleep(GROK_USAGE_REFRESH_WAIT_MS)]);
}

function grokTokenSnapshot(tokenId: number): GrokTokenStateSnapshot | undefined {
  // Token-state reporting is optional on the routing port; the concrete GrokDispatcher has it.
  return QgridDispatcher.grokDispatcher?.tokenStates?.().find((state) => state.id === tokenId);
}

/** Stores refreshed Grok credentials; the token subscriber pushes the row to the dispatcher. */
export async function persistGrokCredentials(
  tokenId: number,
  next: StrictGrokCredentials,
  previous?: StrictGrokCredentials,
): Promise<boolean> {
  const credentials = StrictGrokCredentials.parse(next);

  return TokenModel.updateCredentialsIfUnchanged(tokenId, credentials, previous);
}

const trustedLoopbackBase = () => `http://localhost:${process.env.PORT ?? "44900"}`;

function isRemoteOAuthRequest(): boolean {
  try {
    const { headers } = Sonamu.getContext();
    const origin = headers.origin;
    const forwarded = headers["x-forwarded-host"];
    const rawHost = Array.isArray(forwarded) ? forwarded[0] : (forwarded ?? headers.host);

    const host = origin
      ? new URL(origin).hostname
      : new URL(`http://${rawHost ?? "localhost"}`).hostname;

    return !new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(host);
  } catch {}

  return false;
}

// Anthropic's remote/manual flow uses its fixed console callback. Headers may select between two
// allowlisted URIs, but never contribute authority or path bytes to either URI.
interface OAuthRedirect {
  redirectUri: string;
  mode: "redirect" | "code";
}

function resolveOAuthRedirect(): OAuthRedirect {
  if (isRemoteOAuthRequest()) {
    return { redirectUri: CONSOLE_CALLBACK_URL, mode: "code" };
  }

  return { redirectUri: `${trustedLoopbackBase()}/callback`, mode: "redirect" };
}

function parsePastedOAuthResult(input: string): { code: string; state: string } | null {
  const trimmed = input.trim();

  try {
    const callback = new URL(trimmed);
    const code = callback.searchParams.get("code")?.trim() ?? "";
    const state = callback.searchParams.get("state")?.trim() ?? "";

    if (code && state) return { code, state };
  } catch {}

  const separatorAt = trimmed.indexOf("#");
  const code = separatorAt > 0 ? trimmed.slice(0, separatorAt).trim() : "";
  const state = separatorAt > 0 ? trimmed.slice(separatorAt + 1).trim() : "";

  return code && state ? { code, state } : null;
}

function rejectImageGenerationStream(args: QueryInput): void {
  if (!args.imageGeneration && args.model !== `openai/${CODEX_IMAGE_GENERATION_MODEL}`) return;
  throw new BadRequestException(
    SD("error.detail")(
      "qgrid: imageGeneration is not supported with streaming; use query or generateImage with qgrid.image() instead.",
    ),
  );
}

function rejectInvalidImageQuery(args: QueryInput): void {
  const standalone = args.model === `openai/${CODEX_IMAGE_GENERATION_MODEL}`;
  // OpenAI chat models also run explicit image requests through standalone Images.
  const openaiImage = args.imageGeneration === true && args.model?.startsWith("openai/") === true;

  if (!standalone && !openaiImage && args.imageGeneration !== "auto") return;

  if (standalone && args.imageGeneration !== true) {
    throw new BadRequestException(
      SD("error.detail")(
        "qgrid: the image model requires imageGeneration: true; use qgrid.image() with generateImage.",
      ),
    );
  }

  if (args.tools?.length || args.jsonSchema !== undefined) {
    throw new BadRequestException(
      SD("error.detail")(
        "qgrid: OpenAI and automatic image generation do not support caller tools or structured output.",
      ),
    );
  }

  if (
    args.imageGenerationOptions?.outputFormat &&
    args.imageGenerationOptions.outputFormat !== "png"
  ) {
    throw new BadRequestException(
      SD("error.detail")("qgrid: OpenAI and automatic image generation only support PNG output."),
    );
  }
}

// anthropic 은 --json-schema 를 쓰지 않으므로(SON-532) strict 변환·argv 제한 없이 원형의
// 구문·복잡도만 검증된다 — provider 분기는 buildAndValidateStrictOutputSchema 가 소유한다.
function rejectInvalidCallerSchemas(args: QueryInput): JsonValue | null {
  if (args.jsonSchema === undefined && !args.tools?.length) return null;

  try {
    return buildAndValidateStrictOutputSchema(args) ?? null;
  } catch (error) {
    if (
      error instanceof CallerSchemaValidationError ||
      error instanceof ToolSchemaCompositionError
    ) {
      throw new BadRequestException(SD("error.detail")(error.message));
    }

    // 잘못된 keyword 형태(anyOf 를 객체로 보내는 등)는 파이프라인에서 untyped 오류로 나오므로,
    // 타입 좁히기 대신 Error 전체를 caller-fault 400 으로 매핑한다(계약 테스트로 고정됨).
    if (error instanceof Error) {
      throw new BadRequestException(
        SD("error.detail")(`qgrid: caller schema cannot be normalized: ${error.message}`),
      );
    }

    throw error;
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function base64ToUint8(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");

  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function resolveTokenName(args: QueryInput): Promise<InternalQueryInput> {
  if (!args.tokenName) return args;

  const tokenProvider = args.tokenName.split("/", 1)[0];
  const modelProvider = args.model?.split("/", 1)[0];

  if (!isProviderId(tokenProvider)) {
    throw new BadRequestException(SD("error.detail")(`Invalid token name: ${args.tokenName}`));
  }

  if (modelProvider !== tokenProvider) {
    throw new BadRequestException(
      SD("error.detail")("Token provider does not match model provider"),
    );
  }

  const token = await TokenModel.findActiveByProviderAndName("A", tokenProvider, args.tokenName);

  if (!token) {
    throw new BadRequestException(SD("error.detail")(`Active token not found: ${args.tokenName}`));
  }

  return { ...args, preferredTokenId: token.id, requirePreferredToken: true };
}

interface HttpDisconnectHandle {
  signal: AbortSignal;
  dispose: () => void;
}

function createHttpDisconnectHandle(externalSignal?: AbortSignal): HttpDisconnectHandle {
  const abortController = new AbortController();
  let requestRaw: FastifyRequest["raw"] | undefined;
  let responseRaw: FastifyReply["raw"] | undefined;

  try {
    const ctx = Sonamu.getContext();
    requestRaw = ctx.request?.raw;

    if (ctx.transport === "http") responseRaw = ctx.reply.raw;
  } catch {
    // Direct frame calls (for example unit tests) do not have an HTTP context.
  }

  const abort = () => abortController.abort();

  const abortOnIncompleteResponseClose = () => {
    if (!responseRaw?.writableEnded) abort();
  };

  requestRaw?.once("aborted", abort);
  responseRaw?.once("close", abortOnIncompleteResponseClose);
  externalSignal?.addEventListener("abort", abort, { once: true });

  if (
    externalSignal?.aborted ||
    requestRaw?.aborted ||
    (responseRaw?.destroyed && !responseRaw.writableEnded)
  ) {
    abort();
  }

  return {
    signal: abortController.signal,
    dispose: () => {
      requestRaw?.removeListener("aborted", abort);
      responseRaw?.removeListener("close", abortOnIncompleteResponseClose);
      externalSignal?.removeEventListener("abort", abort);
    },
  };
}

const logger = getLogger(["qgrid"]);
const oauthLogger = getLogger(["qgrid", "oauth"]);

// per-token refresh dedup — 회전 겹침으로 인한 사망 오판을 막는다.
const inflightAnthropicRefresh = new Map<number, Promise<string>>();

// --- Grok media and voice ---

const mediaLogger = getLogger(["qgrid", "media"]);

type MediaKind = "image" | "video" | "stt" | "tts" | "live" | "decision";

const MEDIA_TOOL_NAMES: Record<MediaKind, string> = {
  image: "image_generation",
  video: "video_generation",
  stt: "transcription",
  tts: "speech",
  live: "live_session",
  decision: "decision",
};

function grokNotReady(): Error {
  return QgridDispatcher.startupState.grok === "failed"
    ? new InternalServerErrorException(SD("qgrid.dispatcherFailed")("Grok"))
    : new ServiceUnavailableException(SD("qgrid.dispatcherStarting")("Grok"));
}

function grokMedia(): MediaDispatcher {
  const dispatcher = QgridDispatcher.grokDispatcher;
  const generateImages = dispatcher?.generateImages;
  const editImages = dispatcher?.editImages;
  const startVideo = dispatcher?.startVideo;
  const getVideo = dispatcher?.getVideo;

  if (
    !dispatcher ||
    QgridDispatcher.startupState.grok === "failed" ||
    !generateImages ||
    !editImages ||
    !startVideo ||
    !getVideo
  ) {
    throw grokNotReady();
  }

  return {
    generateImages: generateImages.bind(dispatcher),
    editImages: editImages.bind(dispatcher),
    startVideo: startVideo.bind(dispatcher),
    getVideo: getVideo.bind(dispatcher),
  };
}

function grokVoice(): VoiceDispatcher {
  const dispatcher = QgridDispatcher.grokDispatcher;
  const transcribe = dispatcher?.transcribe;
  const speak = dispatcher?.speak;

  if (!dispatcher || QgridDispatcher.startupState.grok === "failed" || !transcribe || !speak) {
    throw grokNotReady();
  }

  return { transcribe: transcribe.bind(dispatcher), speak: speak.bind(dispatcher) };
}

function openaiVoice(): OpenAIDispatcher {
  const dispatcher = QgridDispatcher.openaiDispatcher;

  if (!dispatcher) {
    throw QgridDispatcher.startupState.openai === "failed"
      ? new InternalServerErrorException(SD("qgrid.dispatcherFailed")("OpenAI"))
      : new ServiceUnavailableException(SD("qgrid.dispatcherStarting")("OpenAI"));
  }

  return dispatcher;
}

type VoiceProvider = "grok" | "openai";

/** Voice endpoints route by model prefix; no model means Grok, the original provider. */
function voiceProvider(model: string | undefined): VoiceProvider {
  return model?.startsWith("openai/") ? "openai" : "grok";
}

class TooManyRequestsException extends SoException {
  constructor(message: LocalizedString) {
    super(429, message);
  }
}

/** Sets `Retry-After` on the HTTP reply when its headers are still open. */
function setRetryAfter(retryAfterSec: number): void {
  let reply: FastifyReply | undefined;

  try {
    const ctx = Sonamu.getContext();

    if (ctx.transport === "http") reply = ctx.reply;
  } catch {
    // Direct frame calls (for example unit tests) have no HTTP context and no header to set.
  }

  // An SSE stream has already sent its headers; the error event then carries the delay alone.
  if (reply && !reply.raw.headersSent) reply.header("Retry-After", String(retryAfterSec));
}

/**
 * Every Grok token is cooling down. A 429 rather than a 503: the server error handler pins 503's
 * Retry-After to its startup interval, while this delay comes from the upstream cooldown.
 */
function grokRateLimited(error: GrokRateLimitedError): TooManyRequestsException {
  setRetryAfter(error.retryAfterSec);

  return new TooManyRequestsException(SD("qgrid.grokRateLimited")(error.retryAfterSec));
}

/**
 * OpenAI answered 429 (HTTP response or WebSocket handshake). qgrid does not retry it on another
 * token because acceptance is ambiguous, so the caller gets the 429 and the upstream delay when
 * one was sent, on text, voice, and Decisions alike.
 */
function openaiRateLimited(error: OpenAIProtocolError): TooManyRequestsException {
  if (error.retryAfterMs !== undefined) setRetryAfter(Math.ceil(error.retryAfterMs / 1000));

  return new TooManyRequestsException(SD("qgrid.openaiRateLimited")(error.message));
}

const DECISION_CALLER_FAULT_STATUSES = new Set([400, 413, 415, 422]);

/**
 * OpenAI's verdict on a Decisions request qgrid could not pre-validate (an unreachable image URL,
 * rejected content) answers 400. Its 429 is mapped with every other OpenAI 429 in
 * `throwGrokCallerError`. Credential (401/403) and server failures stay upstream failures.
 */
function decisionCallerError(cause: Error): Error {
  return cause instanceof OpenAIProtocolError &&
    cause.status !== undefined &&
    DECISION_CALLER_FAULT_STATUSES.has(cause.status)
    ? new BadRequestException(SD("qgrid.invalidInput")(cause.message))
    : cause;
}

/**
 * Caller-fault Grok errors become 400/429/503 at the chat and media boundaries, and an OpenAI
 * upstream 429 stays a 429; a full or timed-out OpenAI queue is a 503; other upstream and
 * provider failures propagate unchanged (500 by the server error handler). "No eligible token for
 * this request class" (no workers, in-flight cap, on-demand D6, ZDR video) is a 503, not a server
 * fault; every token cooling down is a 429 with the soonest retry delay.
 */
function throwGrokCallerError(cause: unknown): never {
  if (cause instanceof GrokInvalidRequestError) {
    throw new BadRequestException(SD("qgrid.grokInvalidRequest")(cause.message));
  }

  if (cause instanceof OpenAIVoiceInputError) {
    throw new BadRequestException(SD("qgrid.openaiVoiceInvalidRequest")(cause.message));
  }

  if (cause instanceof GrokContentPolicyError) {
    throw new BadRequestException(SD("qgrid.grokContentPolicy")(cause.message));
  }

  if (cause instanceof GrokHttpError && cause.classification.kind === "content_policy") {
    throw new BadRequestException(
      SD("qgrid.grokContentPolicy")(cause.classification.message ?? cause.message),
    );
  }

  if (cause instanceof GrokCapabilityUnavailableError) {
    throw new ServiceUnavailableException(SD("qgrid.grokCapabilityUnavailable")(cause.message));
  }

  if (cause instanceof GrokOnDemandExcludedError) {
    throw new ServiceUnavailableException(
      SD("qgrid.grokOnDemandExcluded")(cause.tokenNames.join(", ")),
    );
  }

  if (cause instanceof GrokZdrVideoUnavailableError) {
    throw new ServiceUnavailableException(
      SD("qgrid.grokZdrVideoUnavailable")(cause.tokenNames.join(", ")),
    );
  }

  if (cause instanceof GrokCapacityError) {
    throw new ServiceUnavailableException(SD("qgrid.grokCapacity"));
  }

  if (cause instanceof AntigravityCapacityError) {
    throw new ServiceUnavailableException(SD("qgrid.antigravityImageCapacity"));
  }

  // No setRetryAfter: the server error handler puts the same 30 seconds on every 503.
  if (cause instanceof OpenAICapacityError) {
    throw new ServiceUnavailableException(SD("error.detail")(cause.message));
  }

  if (cause instanceof GrokRateLimitedError) throw grokRateLimited(cause);

  if (cause instanceof OpenAIProtocolError && cause.status === 429) throw openaiRateLimited(cause);

  if (cause instanceof GrokNoWorkersError) {
    throw new ServiceUnavailableException(SD("qgrid.grokNoWorkers")(cause.message));
  }

  throw cause;
}

class PayloadTooLargeException extends SoException {
  constructor(message: LocalizedString) {
    super(413, message);
  }
}

const MiB = 1024 * 1024;

/**
 * Fastify rejects a body over `bodyLimit` before routing with FST_ERR_CTP_BODY_TOO_LARGE, which is
 * not a Sonamu exception and would otherwise answer 500. The server error handler applies this
 * first so the caller gets a Sonamu 413.
 */
export function mapRequestBodyTooLarge(error: Error): Error {
  if ("code" in error && error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
    return new PayloadTooLargeException(
      SD("qgrid.requestBodyTooLarge")(REQUEST_BODY_LIMIT_BYTES / MiB),
    );
  }

  return error;
}

// Sonamu's generated validator does not carry zod refinements (size, https, base64), so media
// endpoints re-validate with the full schema.
function parseMediaInput<S extends z.ZodType>(schema: S, value: z.input<S>): z.infer<S> {
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");

    throw new BadRequestException(SD("qgrid.invalidInput")(detail));
  }

  return parsed.data;
}

async function resolveGrokTokenSelection(
  tokenName: string | undefined,
): Promise<MediaTokenSelection> {
  return resolveMediaTokenSelection("grok", tokenName);
}

async function resolveMediaTokenSelection(
  provider: VoiceProvider | typeof ANTIGRAVITY_PROVIDER,
  tokenName: string | undefined,
): Promise<MediaTokenSelection> {
  if (!tokenName) return {};

  if (!tokenName.startsWith(`${provider}/`)) {
    throw new BadRequestException(
      SD("error.detail")("Token provider does not match model provider"),
    );
  }

  const token = await TokenModel.findActiveByProviderAndName("A", provider, tokenName);

  if (!token) {
    throw new BadRequestException(SD("error.detail")(`Active token not found: ${tokenName}`));
  }

  return { preferredTokenId: token.id, requirePreferredToken: true };
}

interface RoutedModelId {
  id: string;
  route: string;
}

function routeModelId(model: string | undefined, fallback: string): RoutedModelId {
  return routeProviderModelId("grok", model, fallback);
}

function routeProviderModelId(
  provider: VoiceProvider,
  model: string | undefined,
  fallback: string,
): RoutedModelId {
  const prefix = `${provider}/`;
  const id = model ? model.slice(prefix.length) : fallback;

  return { id, route: `${prefix}${id}` };
}

type GeneratedImage = GenerateImagesOutput["images"][number];

/** Adds the provider thread coordinate to the lifecycle run context without dropping either. */
function mergeRunContext(
  lifecycle: QgridRunContext | undefined,
  threadCoord: QgridThreadCoord | undefined,
): QgridRunContext | undefined {
  if (!lifecycle && !threadCoord) return undefined;
  const runContext: QgridRunContext = { ...lifecycle };

  if (threadCoord) runContext.threadCoord = threadCoord;

  return runContext;
}

function microUsd(usd: number | undefined): number | undefined {
  return usd === undefined ? undefined : Math.round(usd * MICRO_USD);
}

/** Reference-image log metadata: a URL, or a data URL's media type and size (plus bytes). */
type ImageRefLog = { url: string } | { mediaType: string; data?: string; byteSize: number };

/** Reference-image log metadata. Data URLs keep their bytes only when `withData` (images). */
function describeImageRefs(refs: string[], withData: boolean): ImageRefLog[] {
  return refs.map((ref) => {
    if (!ref.startsWith("data:")) return { url: ref };
    const comma = ref.indexOf(",");

    if (comma < 0) return { url: ref };
    const header = ref.slice(5, comma);
    const semi = header.indexOf(";base64");

    if (semi <= 0 || semi + 7 !== header.length) return { url: ref };
    const mediaType = header.slice(0, semi);
    const b64Len = ref.length - (comma + 1);
    const padding = ref.endsWith("==") ? 2 : ref.endsWith("=") ? 1 : 0;
    const byteSize = Math.max(0, Math.floor((b64Len * 3) / 4) - padding);

    return withData ? { mediaType, data: ref.slice(comma + 1), byteSize } : { mediaType, byteSize };
  });
}

function imageTagForLog(b64: string, mimeType: string, alt: string | undefined): string {
  const safeAlt = (alt ?? "generated image").replace(/[&"<>]/g, (ch) => `&#${ch.charCodeAt(0)};`);

  return `<img src="data:${mimeType};base64,${b64}" alt="${safeAlt}" />`;
}

type MediaLogStart = {
  kind: MediaKind;
  model: string;
  prompt?: string;
  buildPrompt?: () => string;
  projectName?: string;
  /** OpenAI speech style instructions or STT prompt, shown as the run's system prompt. */
  systemPrompt?: string;
  /** The earlier conversation a live session starts from. */
  history?: HistoryItems;
  buildHistory?: () => HistoryItems | undefined;
};

// Creating the running row is a precondition of a logged provider call, as for query.
async function startMediaRun(
  loggerEnabled: boolean | undefined,
  start: MediaLogStart,
): Promise<number | undefined> {
  if (loggerEnabled === false) return undefined;

  return RequestLogModel.createRun({
    user_prompt: start.buildPrompt ? start.buildPrompt() : (start.prompt ?? ""),
    system_prompt: start.systemPrompt,
    requested_model_name: start.model,
    project_name: start.projectName,
    is_image_generation: start.kind === "image",
    media_kind: start.kind,
    history: start.buildHistory ? start.buildHistory() : start.history,
  });
}

/** JSON-serializable log arguments; `undefined` members are dropped by JSON.stringify. */
type MediaLogArg = string | number | boolean | null | undefined | MediaLogArg[] | MediaLogArgs;

type MediaLogArgs = { [key: string]: MediaLogArg };

/** Image step arguments; cost and reference images are recorded only when known. */
type ImageStepArgs = {
  kind: "image";
  prompt: string;
  model: string;
  requestedOptions: MediaLogArgs;
  imageCount: number;
  /** antigravity/nano-banana: generate_image 를 부른 Gemini 모델. */
  driverModel?: string;
  costSource?: string;
  costInUsdTicks?: number;
  inputImages?: ImageRefLog[];
};

/** Video step arguments; reference images are recorded only when supplied. */
type VideoStepArgs = {
  kind: "video";
  prompt: string;
  model: string;
  requestedOptions: MediaLogArgs;
  inputImages?: ImageRefLog[];
};

type MediaLogSteps = Array<{ toolCallId: string; args: MediaLogArgs; result?: string }>;

type MediaLogSuccess = {
  kind: MediaKind;
  model: string;
  tokenName: string;
  durationMs: number;
  response: string;
  steps: MediaLogSteps;
  cost?: GrokMediaCost | VoiceCost | AntigravityImageCost;
  /** antigravity/nano-banana: 구동 모델 토큰 비용. 이미지 행의 cost_usd 이고, 이미지 비용은 따로 둔다. */
  driverCostUsd?: number;
  /** Speech only: time to the first audio byte, measured from the same start as `durationMs`. */
  ttftMs?: number;
  /** Token-billed media (Decisions); other media keep zero token counts. */
  usage?: Pick<
    FinishRunParams,
    "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_creation_tokens"
  >;
  /** A provider call that returned but failed for the caller (a Decisions refusal). */
  errorMessage?: string;
};

// Voice rows embed browser-playable audio (TTS output in the response, STT input in the user
// prompt) so the request-log detail page can play it, as image rows embed their images. Other
// formats (raw PCM, mu-law, A-law) keep the byte-count placeholder.
const LOG_PLAYABLE_AUDIO = /^audio\/(wav|x-wav|wave|mpeg|mp3|mp4|ogg|webm|flac)$/;

function audioForLog(b64: string, mimeType: string, byteLength: number): string {
  const base = mimeType.split(";")[0]!.trim().toLowerCase();

  return LOG_PLAYABLE_AUDIO.test(base)
    ? `<audio src="data:${base};base64,${b64}"></audio>`
    : `[audio ${mimeType} ${byteLength} bytes]`;
}

function mediaToolSteps(
  kind: MediaKind,
  steps: MediaLogSteps,
  durationMs: number,
): RequestLogStepFields[] {
  return steps.map((step, index) => {
    const fields: RequestLogStepFields = {
      step_index: 0,
      type: "tool_call",
      tool_call_index: index,
      tool_call_id: step.toolCallId,
      tool_name: MEDIA_TOOL_NAMES[kind],
      tool_args: JSON.stringify(step.args),
    };

    if (step.result !== undefined) fields.tool_result = step.result;
    fields.tool_duration_ms = durationMs;

    return fields;
  });
}

// Image cost follows the image-generation columns (driver cost 0); video and voice cost is the
// row's own cost. An unknown cost stays NULL rather than a guessed 0.
type MediaCostFields = Pick<FinishRunParams, "cost_usd" | "cost_source"> &
  Partial<Pick<FinishRunParams, "is_image_generation" | "image_cost_usd" | "image_cost_method">>;

function mediaCostFields({
  kind,
  model,
  cost,
  driverCostUsd,
}: Omit<MediaLogSuccess, "steps">): MediaCostFields {
  if (kind === "image") {
    return {
      cost_usd: microUsd(driverCostUsd) ?? 0,
      cost_source: cost?.costSource ?? null,
      is_image_generation: true,
      image_cost_usd: microUsd(cost?.costUsd) ?? null,
      image_cost_method: imageCostMethod(model, cost),
    };
  }

  return { cost_usd: microUsd(cost?.costUsd) ?? null, cost_source: cost?.costSource ?? null };
}

function imageCostMethod(model: string, cost: MediaLogSuccess["cost"]): string | null {
  if (!cost) return null;

  if ("tier" in cost) return `catalog:${model}:${cost.tier}`;

  return `${cost.costSource === "provider" ? "reported" : "catalog"}:${model}:ticks=${cost.ticks}`;
}

function mediaFinishFields(success: Omit<MediaLogSuccess, "steps">): FinishRunParams {
  return {
    status: "succeeded",
    response: success.response,
    token_name: success.tokenName,
    requested_model_name: success.model,
    model_name: success.model,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    ...success.usage,
    duration_ms: success.durationMs,
    ...(success.ttftMs !== undefined && { ttft_ms: success.ttftMs }),
    ...mediaCostFields(success),
    ...(success.errorMessage !== undefined && {
      status: "error",
      error_message: success.errorMessage,
    }),
  };
}

// Logging after a successful provider call is best-effort and never replaces the result.
async function finishMediaRun(
  requestLogId: number | undefined,
  success: MediaLogSuccess,
): Promise<void> {
  if (requestLogId === undefined) return;

  try {
    const steps = mediaToolSteps(success.kind, success.steps, success.durationMs);

    if (steps.length > 1) {
      await RequestLogModel.appendSteps(requestLogId, steps);
    } else if (steps.length === 1) {
      await RequestLogModel.appendStep(requestLogId, steps[0]!);
    }

    await RequestLogModel.finishRun(requestLogId, mediaFinishFields(success));
  } catch (e) {
    mediaLogger.error(
      `${success.kind} request log failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function failMediaRun(
  requestLogId: number | undefined,
  cause: unknown,
  aborted: boolean,
): Promise<void> {
  if (requestLogId === undefined) return;

  try {
    await RequestLogModel.finishRun(requestLogId, {
      status: aborted ? "aborted" : "error",
      error_message: aborted
        ? "client disconnected"
        : cause instanceof Error
          ? cause.message
          : String(cause),
    });
  } catch (e) {
    mediaLogger.error(`media request log failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * One provider call against an open media run. A failure closes the run as error (or aborted on
 * client disconnect) and surfaces as the caller-facing Grok error; success leaves the run open.
 */
async function dispatchMediaCall<T>(
  requestLogId: number | undefined,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const disconnect = createHttpDisconnectHandle();
  let result: T;

  try {
    result = await call(disconnect.signal);
  } catch (e) {
    await failMediaRun(requestLogId, e, disconnect.signal.aborted);
    throwGrokCallerError(e);
  } finally {
    disconnect.dispose();
  }

  return result;
}

/** `firstOutputAt` is the epoch-ms first audio byte; the endpoint turns it into `ttftMs`. */
type MediaRunLog = Omit<MediaLogSuccess, "kind" | "model" | "durationMs" | "ttftMs"> & {
  firstOutputAt?: number;
};

/**
 * A one-shot media endpoint: open the run, make the provider call, then log the result. `dispatch`
 * returns the endpoint output and what the run records about it.
 */
async function runMediaEndpoint<T>(
  start: MediaLogStart & { logger: boolean | undefined },
  dispatch: (
    signal: AbortSignal,
    requestLogId: number | undefined,
  ) => Promise<{ output: T; log?: MediaRunLog }>,
): Promise<T> {
  const requestLogId = await startMediaRun(start.logger, start);
  const startedAt = Date.now();

  const { output, log: rawLog } = await dispatchMediaCall(requestLogId, (signal) =>
    dispatch(signal, requestLogId),
  );

  if (requestLogId !== undefined && rawLog !== undefined) {
    const { firstOutputAt, ...log } = rawLog;
    await finishMediaRun(requestLogId, {
      ...log,
      kind: start.kind,
      model: start.model,
      durationMs: Date.now() - startedAt,
      ...(firstOutputAt !== undefined && { ttftMs: Math.max(0, firstOutputAt - startedAt) }),
    });
  }

  return output;
}

// 실측 11~40초. SDK 의 fetch(undici)는 응답 헤더를 기본 300초까지만 기다리므로, 서버의 시간 초과 오류가 그보다
// 먼저 닿도록 텍스트 기본값과 같은 240초로 둔다.
const ANTIGRAVITY_IMAGE_TIMEOUT_MS = 240_000;

const ANTIGRAVITY_IMAGE_DATA_URL_PREFIXES = [
  ["data:image/png;base64,", "image/png"],
  ["data:image/jpeg;base64,", "image/jpeg"],
  ["data:image/webp;base64,", "image/webp"],
] as const;

function parseAntigravityImageDataUrl(
  ref: string,
): { mediaType: string; bytes: Uint8Array } | null {
  for (const [prefix, mediaType] of ANTIGRAVITY_IMAGE_DATA_URL_PREFIXES) {
    if (ref.startsWith(prefix)) {
      return { mediaType, bytes: base64ToUint8(ref.slice(prefix.length)) };
    }
  }

  return null;
}

/**
 * antigravity/nano-banana: 계정의 이미지 전용 agy 프로세스가 generate_image 를 한 번 부른다. agy 도구가 받는
 * 값은 프롬프트·비율·참조 이미지뿐이라 나머지 옵션은 400 으로 거부한다. 투명 배경은 프롬프트로 요청한다. 서버가 호출자 대신 URL 을 받으러 가지
 * 않도록 참조 이미지는 data URL 만 받는다.
 */
async function generateAntigravityImages(
  input: GenerateImagesInput,
): Promise<GenerateImagesOutput> {
  const route = `${ANTIGRAVITY_PROVIDER}/${ANTIGRAVITY_IMAGE_MODEL}`;
  const unsupported: string[] = [];

  if (input.n !== undefined && input.n !== 1) unsupported.push("n");

  if (input.resolution !== undefined) unsupported.push("resolution");

  if (input.quality !== undefined) unsupported.push("quality");

  if (input.outputFormat !== undefined) unsupported.push("outputFormat");

  if (unsupported.length) {
    throw new BadRequestException(
      SD("error.detail")(
        `${route} does not support option(s): ${unsupported.join(", ")}; it returns one image per call at the size agy chooses`,
      ),
    );
  }

  const aspectRatio = ANTIGRAVITY_IMAGE_ASPECT_RATIOS.find((ratio) => ratio === input.aspectRatio);

  if (input.aspectRatio !== undefined && aspectRatio === undefined) {
    throw new BadRequestException(
      SD("error.detail")(
        `${route} aspectRatio must be one of ${ANTIGRAVITY_IMAGE_ASPECT_RATIOS.join(", ")}`,
      ),
    );
  }

  const refs = input.referenceImages ?? [];

  const referenceImages = refs.map((ref) => {
    const parsed = parseAntigravityImageDataUrl(ref);

    // agy 는 파일 내용을 읽으므로 선언한 형식과 실제 바이트가 같아야 한다.
    if (!parsed || sniffImageMediaType(parsed.bytes) !== parsed.mediaType) {
      throw new BadRequestException(
        SD("error.detail")(
          `${route} reference images must be PNG, JPEG, or WebP data URLs whose bytes match the declared type`,
        ),
      );
    }

    return parsed;
  });

  const dispatcher = QgridDispatcher.antigravityDispatcher;

  if (!dispatcher) throw QgridDispatcher.notReadyError(ANTIGRAVITY_PROVIDER);
  const selection = await resolveMediaTokenSelection(ANTIGRAVITY_PROVIDER, input.tokenName);

  const start = {
    kind: "image",
    model: route,
    prompt: input.prompt,
    projectName: input.projectName,
    logger: input.logger,
  } as const;

  return runMediaEndpoint(start, async (signal, requestLogId) => {
    const dispatched = await dispatcher.generateImage({
      prompt:
        input.background === "transparent"
          ? `${input.prompt}\n${ANTIGRAVITY_TRANSPARENT_BACKGROUND_PROMPT}`
          : input.prompt,
      aspectRatio,
      referenceImages,
      timeoutMs: ANTIGRAVITY_IMAGE_TIMEOUT_MS,
      abortSignal: signal,
      ...selection,
    });

    const { result } = dispatched;
    const b64 = uint8ToBase64(result.bytes);
    const cost = antigravityImageCost(pngDimensions(result.bytes));
    const driverCostUsd = calculateCostUsd(ANTIGRAVITY_IMAGE_DRIVER_MODEL, result.usage);
    const image: GeneratedImage = { b64, mimeType: result.mediaType };

    if (result.revisedPrompt !== undefined) image.revisedPrompt = result.revisedPrompt;

    // 투명 배경은 프롬프트로만 요청하므로 보장되지 않는다. 이미 쓴 생성이라 실패시키지 않고 결과를 알린다.
    if (input.background === "transparent") {
      image.transparent = await isTransparentPng(result.bytes);
    }

    // 호출자가 보는 비용은 이미지 추정과 구동 모델 토큰의 합이다. 요청 로그에는 둘을 나눠 기록한다.
    const output: GenerateImagesOutput = {
      model: route,
      tokenName: dispatched.tokenName,
      images: [image],
      usage: { imageCount: 1 },
      costUsd: cost.costUsd + driverCostUsd,
      costSource: cost.costSource,
    };

    if (requestLogId === undefined) return { output };
    output.requestLogId = requestLogId;

    const args: ImageStepArgs = {
      kind: "image",
      prompt: input.prompt,
      model: route,
      requestedOptions: { aspectRatio, background: input.background },
      imageCount: 1,
      driverModel: `${ANTIGRAVITY_PROVIDER}/${ANTIGRAVITY_IMAGE_DRIVER_MODEL}`,
      costSource: cost.costSource,
    };

    if (refs.length) args.inputImages = describeImageRefs(refs, true);

    const log: MediaRunLog = {
      tokenName: dispatched.tokenName,
      cost,
      driverCostUsd,
      usage: {
        input_tokens: result.usage.inputTokens,
        output_tokens: result.usage.outputTokens,
        cache_read_tokens: result.usage.cachedInputTokens,
        cache_creation_tokens: 0,
      },
      response: imageTagForLog(b64, result.mediaType, result.revisedPrompt),
      steps: [
        {
          toolCallId: "image_generation:0:0",
          args,
          // The run's response already holds this image.
          result: imagePlaceholderForLog(result.mediaType, b64),
        },
      ],
    };

    return { output, log };
  });
}

// Video jobs (plan 5.7): an unguessable handle maps to the token that started the job. Polls go
// only to that token. The owner is the caller identity request logs already carry (projectName);
// qgrid has no authenticated caller id, so the 128-bit handle is the actual capability.
const VIDEO_JOB_TTL_MS = 24 * 60 * 60_000;
const VIDEO_JOB_MAX = 10_000;

type VideoJob = {
  tokenId: number;
  tokenName: string;
  requestId: string;
  owner: string | null;
  model: string;
  createdAt: number;
  requestLogId?: number;
  final?: VideoStatusOutput;
};

const videoJobs = new Map<string, VideoJob>();

function pruneVideoJobs(now: number): void {
  for (const [handle, job] of videoJobs) {
    if (now - job.createdAt < VIDEO_JOB_TTL_MS && videoJobs.size <= VIDEO_JOB_MAX) break;
    videoJobs.delete(handle);
  }
}

function videoToolCallId(job: Pick<VideoJob, "requestId">): string {
  return `video_generation:${job.requestId}`;
}

// Resolves the pending video step and finishes the run. Best-effort: a run already expired by
// stale cleanup only loses its late result.
async function finishVideoRun(
  job: VideoJob,
  final: VideoStatusOutput,
  cost: GrokMediaCost | undefined,
): Promise<void> {
  if (job.requestLogId === undefined) return;

  try {
    await RequestLogModel.continueToolRun(job.requestLogId, [
      {
        toolCallId: videoToolCallId(job),
        output: JSON.stringify({
          status: final.status,
          url: final.url,
          durationSec: final.durationSec,
          costInUsdTicks: final.costInUsdTicks,
          error: final.error,
        }),
        isError: final.status === "failed",
      },
    ]);

    const fields = mediaFinishFields({
      kind: "video",
      model: job.model,
      tokenName: job.tokenName,
      durationMs: Date.now() - job.createdAt,
      response: final.url ?? "",
      cost,
    });

    await RequestLogModel.finishRun(
      job.requestLogId,
      final.status === "done"
        ? fields
        : { ...fields, status: "error", error_message: final.error ?? "video generation failed" },
    );
  } catch (e) {
    mediaLogger.error(`video request log failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const GROK_TTS_LOG_MODEL = "grok/tts";

/**
 * OpenAI realtime transcription (openai/<id>): /realtime/calls + sideband, the Codex shape. The
 * server reports no language; `durationSec` is computed from the PCM qgrid sent.
 */
async function transcribeOpenAI(input: TranscribeInput): Promise<TranscribeOutput> {
  const dispatcher = openaiVoice();
  const selection = await resolveMediaTokenSelection("openai", input.tokenName);

  const { id, route } = routeProviderModelId(
    "openai",
    input.model,
    OPENAI_REALTIME_DEFAULT_TRANSCRIPTION_MODEL,
  );

  const audio = base64ToUint8(input.audio);

  const start = {
    kind: "stt",
    model: route,
    buildPrompt: () => audioForLog(input.audio, input.mediaType, audio.byteLength),
    systemPrompt: input.prompt,
    projectName: input.projectName,
    logger: input.logger,
  } as const;

  return runMediaEndpoint(start, async (signal, requestLogId) => {
    const dispatched = await dispatcher.transcribe({
      audio,
      mediaType: input.mediaType,
      model: id,
      language: input.language,
      prompt: input.prompt,
      signal,
      ...selection,
    });

    const { text, durationSec, callId, transport, fallbackReason } = dispatched.result;

    const output: TranscribeOutput = {
      text,
      durationSec,
      model: route,
      tokenName: dispatched.tokenName,
    };

    if (input.language) output.language = input.language;

    if (requestLogId !== undefined) output.requestLogId = requestLogId;
    let alignMs: number | undefined;
    let wordsError: string | undefined;

    // Realtime transcription carries no timing: the in-process aligner places the transcript in the
    // input audio. Best-effort like speech timing: without it the transcript returns with no words.
    try {
      const alignStart = performance.now();
      const pcm = dispatched.result.pcm ?? prepareRealtimeInput(audio, input.mediaType);
      const timestamps = await alignSpeech(pcm, OPENAI_REALTIME_SAMPLE_RATE, text);
      output.words = wordsFromCharTimestamps(timestamps);
      alignMs = Math.round(performance.now() - alignStart);
    } catch (error) {
      wordsError = error instanceof Error ? error.message : String(error);
    }

    if (requestLogId === undefined) return { output };

    const log: MediaRunLog = {
      tokenName: output.tokenName,
      response: output.text,
      cost: sttCost(route, durationSec),
      steps: [
        {
          toolCallId: "transcription:0",
          args: {
            kind: "stt",
            model: route,
            transport,
            fallbackReason,
            mediaType: input.mediaType,
            audioBytes: audio.byteLength,
            language: input.language,
            prompt: input.prompt,
            durationSec,
          },
          result: JSON.stringify({
            text,
            durationSec,
            callId,
            alignMs,
            wordsError,
            // Word timing of the input audio, as returned to the caller.
            words: output.words,
          }),
        },
      ],
    };

    return { output, log };
  });
}

/**
 * OpenAI realtime speech (openai/<id>): a conversational realtime model repeating the text over
 * the direct realtime socket. Output is PCM16 24 kHz, wrapped as WAV unless `format` is pcm.
 */
async function speakOpenAI(input: SpeakInput): Promise<SpeakOutput> {
  const dispatcher = openaiVoice();
  const selection = await resolveMediaTokenSelection("openai", input.tokenName);

  const { id, route } = routeProviderModelId(
    "openai",
    input.model,
    OPENAI_REALTIME_DEFAULT_SPEECH_MODEL,
  );

  if (input.format !== undefined && input.format !== "wav" && input.format !== "pcm") {
    throw new BadRequestException(
      SD("qgrid.openaiVoiceInvalidRequest")(
        `format ${input.format} is not available; realtime speech returns wav or pcm`,
      ),
    );
  }

  if (input.speed !== undefined) {
    throw new BadRequestException(
      SD("qgrid.openaiVoiceInvalidRequest")("speed is available only on Grok speech"),
    );
  }

  const request = {
    text: input.text,
    model: id,
    voice: input.voice ?? OPENAI_REALTIME_DEFAULT_VOICE,
    instructions: input.instructions,
    format: input.format,
  };

  const start = {
    kind: "tts",
    model: route,
    prompt: input.text,
    systemPrompt: input.instructions,
    projectName: input.projectName,
    logger: input.logger,
  } as const;

  return runMediaEndpoint(start, async (signal, requestLogId) => {
    const dispatched = await dispatcher.speak({ ...request, signal, ...selection });
    const { audio, mediaType, transcript, usage, firstAudioAt } = dispatched.result;

    const output: SpeakOutput = {
      audio: uint8ToBase64(audio),
      mimeType: mediaType,
      tokenName: dispatched.tokenName,
    };

    if (requestLogId !== undefined) output.requestLogId = requestLogId;

    let alignMs: number | undefined;

    if (input.withTimestamps) {
      // Realtime speech carries no timing: the in-process aligner places the script in the audio.
      try {
        const alignStart = performance.now();
        // 44-byte WAV header (wrapPcmAsWav), then PCM16 mono at the realtime sample rate.
        const pcm = mediaType === "audio/wav" ? audio.subarray(44) : audio;
        output.audioTimestamps = await alignSpeech(pcm, OPENAI_REALTIME_SAMPLE_RATE, input.text);
        output.durationSec = pcm.byteLength / 2 / OPENAI_REALTIME_SAMPLE_RATE;
        output.timestampsSource = "aligned";
        alignMs = Math.round(performance.now() - alignStart);
      } catch (error) {
        // The speech itself succeeded; timing is best-effort and its failure is reported, not thrown.
        output.timestampsError = error instanceof Error ? error.message : String(error);
      }
    }

    if (requestLogId === undefined) return { output };

    const logAudio = mediaType === "audio/wav" ? output.audio : uint8ToBase64(wrapPcmAsWav(audio));

    const log: MediaRunLog = {
      tokenName: output.tokenName,
      response: audioForLog(logAudio, "audio/wav", audio.byteLength),
      firstOutputAt: firstAudioAt,
      cost: openaiSpeechCost(id, usage),
      steps: [
        {
          toolCallId: "speech:0",
          args: {
            kind: "tts",
            model: route,
            transport: "realtime-ws",
            voice: request.voice,
            format: request.format ?? "wav",
            instructions: input.instructions,
            withTimestamps: input.withTimestamps,
            characters: input.text.length,
          },
          result: JSON.stringify({
            mimeType: mediaType,
            audioBytes: audio.byteLength,
            transcript,
            usage,
            alignMs,
            timestampsError: output.timestampsError,
            // Word timing for the request-log detail player.
            words: output.audioTimestamps && wordsFromCharTimestamps(output.audioTimestamps),
          }),
        },
      ],
    };

    return { output, log };
  });
}

const OPENAI_LIVE_ROUTE = `openai/${OPENAI_LIVE_MODEL}`;

/** Session time as m:ss. */
function sessionClock(ms: number): string {
  const seconds = Math.floor(ms / 1000);

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The conversation as the run's response: each finished turn with its session time. */
function liveTranscript(turns: readonly OpenAILiveTurn[]): string {
  return turns
    .map((turn) => `**${turn.role}** ${sessionClock(turn.startMs)}  \n${turn.transcript.trim()}`)
    .join("\n\n");
}

function liveProgressRecorder(requestLogId: number): (turns: readonly OpenAILiveTurn[]) => void {
  let latestTurns: readonly OpenAILiveTurn[] | null = null;
  let flushing = false;

  const flush = async (): Promise<void> => {
    flushing = true;

    try {
      while (latestTurns !== null) {
        const snapshot = latestTurns;
        latestTurns = null;

        try {
          await RequestLogModel.recordRunProgress(requestLogId, {
            response: liveTranscript(snapshot),
          });
        } catch (e) {
          mediaLogger.warn(`live progress failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      flushing = false;
    }
  };

  return (turns) => {
    latestTurns = turns;

    if (!flushing) void flush();
  };
}

const LIVE_DELEGATION_DEFAULTS = { model: "openai/gpt-6-luna", effort: "low" } as const;

// The voice keeps talking while it waits; a stuck backend still has to end.
const LIVE_DELEGATION_TIMEOUT_MS = 90_000;

const LIVE_DELEGATION_SYSTEM =
  "You work behind a real-time voice assistant. It hands you what it cannot answer on its own, and it says your reply aloud. Reply with exactly what it should say: short, natural spoken language in the language of the conversation, with no markdown, lists, links or citations.";

type LiveDelegationOptions = { model: string; effort: string; webSearch: boolean };

/**
 * The backend sees the conversation so far, the seeded history first, as Codex's agent has it in
 * its own thread.
 */
function delegationPrompt(
  history: readonly LiveHistoryItem[],
  turns: readonly OpenAILiveTurn[],
  request: string,
): string {
  const conversation = [
    ...history.map((item) => `${item.role}: ${item.text.trim()}`),
    ...turns.map((turn) => `${turn.role}: ${turn.transcript.trim()}`),
  ].join("\n");

  return [
    conversation && `Conversation so far:\n${conversation}`,
    `Request from the voice assistant:\n${request}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Answers the voice model's delegations with a qgrid query on the chosen model and, when the run
 * is logged, records each as a `delegation` tool step beside the session step.
 */
function liveDelegationHandler(
  options: LiveDelegationOptions,
  instructions: string | undefined,
  history: readonly LiveHistoryItem[],
  turnsSoFar: () => readonly OpenAILiveTurn[],
  log: { requestLogId: number; costs: { delegationUsd: number } } | undefined,
  sessionSignal: AbortSignal,
): (delegation: OpenAILiveDelegation) => Promise<string> {
  let callIndex = 0;

  return async ({ itemId, text }) => {
    const startedAt = Date.now();
    let reply: string;
    let outcome: Pick<RequestLogStepFields, "tool_result" | "error">;

    try {
      const result = await QgridDispatcher.query(
        {
          prompt: delegationPrompt(history, turnsSoFar(), text),
          system: [
            LIVE_DELEGATION_SYSTEM,
            instructions && `The voice assistant's instructions:\n${instructions}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
          model: options.model,
          effort: options.effort,
          webSearch: options.webSearch,
          timeout: LIVE_DELEGATION_TIMEOUT_MS,
        },
        sessionSignal,
      );

      reply = result.text;

      if (log) log.costs.delegationUsd += result.costUsd;

      outcome = {
        tool_result: JSON.stringify({
          answer: result.text,
          model: result.model,
          tokenName: result.tokenName,
          usage: result.usage,
          costUsd: result.costUsd,
        }),
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // The voice adapts this to the conversation instead of stalling on an unanswered request.
      reply = `The backend could not answer (${message}). Tell the user briefly that you could not get it.`;
      outcome = { error: message };
    }

    if (log) {
      callIndex += 1;

      const step: RequestLogStepFields = {
        step_index: 0,
        type: "tool_call",
        tool_call_index: callIndex,
        tool_call_id: `delegation:${itemId}`,
        tool_name: "delegation",
        tool_args: JSON.stringify({ request: text, ...options }),
        tool_duration_ms: Date.now() - startedAt,
        ...outcome,
      };

      void RequestLogModel.appendStep(log.requestLogId, step).catch((e: Error) =>
        mediaLogger.error(`live delegation log failed: ${e.message}`),
      );
    }

    return reply;
  };
}

type LiveRun = {
  requestLogId: number;
  toolCallId: string;
  tokenName: string;
  startedAt: number;
  costs: { delegationUsd: number };
};

// Replaces the session step's result with the summary and finishes the run when the session ends.
// Best-effort, as for video: the session already happened, so a failure only loses the record.
async function finishLiveRun(run: LiveRun, summary: OpenAILiveSummary): Promise<void> {
  try {
    await RequestLogModel.continueToolRun(run.requestLogId, [
      { toolCallId: run.toolCallId, output: JSON.stringify(summary), isError: false },
    ]);

    // The session's audio time plus every delegation's backend call.
    const audio = liveCost(OPENAI_LIVE_ROUTE, summary.audioDurationMs);
    const costUsd = (audio?.costUsd ?? 0) + run.costs.delegationUsd;

    const fields = mediaFinishFields({
      kind: "live",
      model: OPENAI_LIVE_ROUTE,
      tokenName: run.tokenName,
      durationMs: Date.now() - run.startedAt,
      response: liveTranscript(summary.turns),
      cost: audio || costUsd ? { costUsd, costSource: "pricing_table" } : undefined,
    });

    // A sideband that failed before any turn says nothing about the session; record why.
    await RequestLogModel.finishRun(
      run.requestLogId,
      summary.error !== undefined && summary.turns.length === 0
        ? { ...fields, status: "error", error_message: summary.error }
        : fields,
    );
  } catch (e) {
    mediaLogger.error(`live request log failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Streams end themselves at two hours, under the live stale sweep threshold for running stt rows. */
const TRANSCRIBE_STREAM_MAX_MS = 2 * 60 * 60 * 1000;

type TranscribeStreamRun = {
  session: TranscribeStreamSession;
  route: string;
  model: string;
  sampleRate: number;
  input: TranscribeStreamStart;
  /** The token of the most recent (re)open. */
  token: { name: string };
  requestLogId: number | undefined;
  startedAt: number;
  finished: boolean;
  timer?: NodeJS.Timeout;
};

async function startTranscribeStream(
  params: TranscribeStreamStart,
  publish: (out: StreamOutEvent) => void,
): Promise<TranscribeStreamRun> {
  const input = parseMediaInput(TranscribeStreamStart, params);
  const dispatcher = openaiVoice();
  const selection = await resolveMediaTokenSelection("openai", input.tokenName);

  const { id, route } = routeProviderModelId(
    "openai",
    input.model,
    OPENAI_STREAM_DEFAULT_TRANSCRIPTION_MODEL,
  );

  const requestLogId = await startMediaRun(input.logger, {
    kind: "stt",
    model: route,
    prompt: "",
    systemPrompt: input.prompt,
    projectName: input.projectName,
  });

  const token = { name: "" };

  // Every (re)open picks a token the usual way and refreshes a 401 once.
  const session = new TranscribeStreamSession(
    async (onEvent) => {
      const opened = await dispatcher.startTranscriptionStream({
        model: id,
        language: input.language,
        prompt: input.prompt,
        onEvent,
        ...selection,
      });

      token.name = opened.tokenName;

      return opened.result;
    },
    publish,
    input.commit,
  );

  const run: TranscribeStreamRun = {
    session,
    route,
    model: id,
    sampleRate: input.sampleRate,
    input,
    token,
    requestLogId,
    startedAt: Date.now(),
    finished: false,
  };

  try {
    await run.session.start();
  } catch (e) {
    await failMediaRun(requestLogId, e, false);
    throw e instanceof OpenAIVoiceInputError
      ? new BadRequestException(SD("qgrid.invalidInput")(e.message))
      : e;
  }

  return run;
}

async function finishTranscribeStream(
  run: TranscribeStreamRun,
  publishDone:
    | ((done: { audioMs: number; segments: number; requestLogId?: number }) => void)
    | undefined,
): Promise<void> {
  if (run.finished) return;
  run.finished = true;
  clearTimeout(run.timer);

  if (publishDone) await run.session.stop();
  else run.session.abort();

  const audioMs = Math.round(run.session.audioMs);
  const segments = run.session.segments;
  publishDone?.({
    audioMs,
    segments: segments.length,
    ...(run.requestLogId !== undefined && { requestLogId: run.requestLogId }),
  });

  if (run.requestLogId === undefined) return;

  if (!run.token.name) {
    await failMediaRun(
      run.requestLogId,
      new Error("stream ended before the upstream opened"),
      true,
    );

    return;
  }

  await finishMediaRun(run.requestLogId, {
    kind: "stt",
    model: run.route,
    tokenName: run.token.name,
    durationMs: Date.now() - run.startedAt,
    response: segments.map((s) => s.text).join("\n"),
    cost: sttCost(run.route, audioMs / 1000),
    steps: [
      {
        toolCallId: "transcription:stream",
        args: {
          kind: "stt",
          model: run.route,
          transport: "realtime-ws-stream",
          sampleRate: run.sampleRate,
          ...(run.input.commit && { commit: run.input.commit }),
          language: run.input.language,
          prompt: run.input.prompt,
          audioMs,
          segments: segments.length,
          endedBy: publishDone ? "stop" : "disconnect",
        },
        result: JSON.stringify({ segments }),
      },
    ],
  });
}

class QgridFrameClass extends BaseFrameClass {
  constructor() {
    super("Qgrid");
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async query(args: QueryInput): Promise<QueryOutput> {
    return this.executeQuery(args);
  }

  async executeQuery(args: QueryInput, externalSignal?: AbortSignal): Promise<QueryOutput> {
    rejectInvalidImageQuery(args);
    const precomputedOutputSchema = rejectInvalidCallerSchemas(args);
    const resolvedArgs = await resolveTokenName(args);

    const dispatchBase: InternalQueryInput = {
      ...resolvedArgs,
      precomputedOutputSchema,
    };

    const disconnect = createHttpDisconnectHandle(externalSignal);

    try {
      if (resolvedArgs.logger === false) {
        try {
          return await QgridDispatcher.query(dispatchBase, disconnect.signal);
        } catch (e) {
          throwGrokCallerError(e);
        }
      }

      const { requestLogId, stepIndex } = await beforeQuery(resolvedArgs);
      let result: QueryOutput;

      try {
        result = await QgridDispatcher.query(
          {
            ...dispatchBase,
            onProgress: runProgressRecorder(requestLogId, stepIndex, resolvedArgs),
          },
          disconnect.signal,
        );
      } catch (e) {
        const completedDriver = completedDriverFromImageFailure(e, resolvedArgs.serviceTier);

        const completedStep = completedDriver
          ? ([{ stepIndex, result: completedDriver }] as const)
          : ([] as const);

        if (disconnect.signal.aborted) {
          await finishRunAborted(requestLogId, resolvedArgs, ...completedStep);
        } else {
          await finishRunWithError(
            requestLogId,
            e instanceof Error ? e.message : String(e),
            resolvedArgs,
            ...completedStep,
          );
        }

        throwGrokCallerError(e);
      }

      try {
        const lifecycle = await afterQuery(requestLogId, stepIndex, resolvedArgs, result);

        if (disconnect.signal.aborted) {
          await finishRunAborted(requestLogId, resolvedArgs);
        }

        // tool-call requestLogId와 provider threadCoord는 서로 독립적으로 유지한다.
        const threadCoord = result.runContext?.threadCoord;

        const runContext = mergeRunContext(lifecycle.runContext, threadCoord);

        return { ...result, requestLogId, runContext };
      } catch (e) {
        logger.error(`query afterQuery failed: ${e instanceof Error ? e.message : String(e)}`);

        if (disconnect.signal.aborted) {
          await finishRunAborted(requestLogId, resolvedArgs);
        } else {
          await finishRunWithError(
            requestLogId,
            e instanceof Error ? e.message : String(e),
            resolvedArgs,
          );
        }

        // provider 응답은 성공했으므로 로깅 장애가 생성 결과를 덮어쓰지 않는다.
        return { ...result, requestLogId };
      }
    } finally {
      disconnect.dispose();
    }
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async prepareStream(args: QueryInput): Promise<{ streamId: string }> {
    rejectImageGenerationStream(args);
    const precomputedOutputSchema = rejectInvalidCallerSchemas(args);
    const resolvedArgs = await resolveTokenName(args);
    const streamId = crypto.randomUUID();
    storePendingStream(streamId, resolvedArgs, precomputedOutputSchema);

    return { streamId };
  }

  @stream({ type: "sse", events: StreamEvents })
  async queryStream(streamId: string): Promise<void> {
    const pending = deletePendingStream(streamId);

    if (!pending) throw new Error("invalid or expired streamId");
    const { args, precomputedOutputSchema } = pending;
    rejectImageGenerationStream(args);

    const ctx = Sonamu.getContext();
    const sse = ctx.createSSE(StreamEvents);
    let streamResult: QueryOutput | undefined;
    let streamError: Error | undefined;
    let clientClosed = false;
    const abortController = new AbortController();

    sse.onClose(() => {
      clientClosed = true;
      abortController.abort();
    });

    let runInfo: { requestLogId: number; stepIndex: number } | undefined;

    if (args.logger !== false) {
      // provider 실행 전 running row 생성에 실패하면 logged 요청으로 진행하지 않는다.
      runInfo = await beforeQuery(args);
    }

    // beforeQuery DB 작업 중 close를 놓치지 않고 provider 실행 전에 마감한다.
    if (clientClosed || sse.closed) {
      if (runInfo) await finishRunAborted(runInfo.requestLogId, args);
      await sse.end();

      return;
    }

    const dispatchBase: InternalQueryInput = {
      ...args,
      precomputedOutputSchema,
    };

    try {
      await QgridDispatcher.queryStream(
        runInfo
          ? {
              ...dispatchBase,
              onProgress: runProgressRecorder(runInfo.requestLogId, runInfo.stepIndex, args),
            }
          : dispatchBase,
        {
          onDelta: (text) => {
            if (!clientClosed && !sse.closed) sse.publish("delta", { text });
          },
          onComplete: (result) => {
            streamResult = result;
          },
          onError: (err) => {
            streamError = err;
          },
        },
        abortController.signal,
      );
    } catch (e) {
      streamError = e instanceof Error ? e : new Error(String(e));
    }

    // provider 결과가 없는 close는 즉시 aborted로 마감한다.
    if (clientClosed && !streamResult) {
      if (runInfo) await finishRunAborted(runInfo.requestLogId, args);
      await sse.end();

      return;
    }

    // dispatcher 완료 후 lifecycle 처리 (await 안전)
    if (streamResult) {
      // dispatcher 가 실은 thread 재사용 좌표는 logger 설정과 무관하게 회송한다.
      const threadCoord = streamResult.runContext?.threadCoord;

      let runContext: QgridRunContext | undefined =
        threadCoord === undefined ? undefined : { threadCoord };

      if (runInfo) {
        try {
          // close 후 도착한 결과도 step/usage는 남기되, 아래에서 최종 status를 aborted로 덮어쓴다.
          const lifecycle = await afterQuery(
            runInfo.requestLogId,
            runInfo.stepIndex,
            args,
            streamResult,
          );

          runContext = mergeRunContext(lifecycle.runContext, threadCoord);

          // afterQuery가 진행되는 사이 client가 닫힌 경우 완료 상태를 aborted로 되돌린다.
          if (clientClosed) {
            await finishRunAborted(runInfo.requestLogId, args);
            await sse.end();

            return;
          }
        } catch (e) {
          logger.error(`stream afterQuery failed: ${e instanceof Error ? e.message : String(e)}`);
          await finishRunWithError(
            runInfo.requestLogId,
            e instanceof Error ? e.message : String(e),
            args,
          );

          if (clientClosed) {
            await finishRunAborted(runInfo.requestLogId, args);
            await sse.end();

            return;
          }
        }
      }

      if (!clientClosed && !sse.closed) {
        const done: QueryOutput = { ...streamResult };

        if (runInfo) done.requestLogId = runInfo.requestLogId;
        done.runContext = runContext;
        sse.publish("done", done);
      }
    } else if (streamError) {
      if (runInfo) await finishRunWithError(runInfo.requestLogId, streamError.message, args);

      if (!clientClosed && !sse.closed) sse.publish("error", { message: streamError.message });
    } else if ((clientClosed || sse.closed) && runInfo) {
      await finishRunAborted(runInfo.requestLogId, args);
    }

    await sse.end();
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async createRun(input: CreateRunInput): Promise<{ requestLogId: number }> {
    const requestLogId = await RequestLogModel.createRun({
      user_prompt: input.userPrompt,
      requested_model_name: input.modelName,
      effort: input.effort,
      project_name: input.projectName,
      system_prompt: input.systemPrompt,
      history: input.history ? JSON.parse(input.history) : undefined,
      is_structured: input.isStructured,
      json_schema: input.jsonSchema,
    });

    return { requestLogId };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async appendStep(input: AppendStepInput): Promise<{ stepId: number }> {
    const stepId = await RequestLogModel.appendStep(input.requestLogId, {
      step_index: input.stepIndex,
      type: input.type,
      model_name: input.modelName,
      requested_model_name: input.requestedModelName,
      fallback_count: input.fallbackCount,
      input_tokens: input.inputTokens,
      output_tokens: input.outputTokens,
      cache_read_tokens: input.cacheReadTokens,
      cache_creation_tokens: input.cacheCreationTokens,
      cache_creation_5m_tokens: input.cacheCreation5mTokens,
      cache_creation_1h_tokens: input.cacheCreation1hTokens,
      cost_usd: input.costUsd === undefined ? undefined : Math.round(input.costUsd * MICRO_USD),
      cost_source: input.costSource,
      duration_ms: input.durationMs,
      ttft_ms: input.ttftMs ?? null,
      finish_reason: input.finishReason,
      reasoning_text: input.reasoningText,
      reasoning_tokens: input.reasoningTokens,
      tool_call_index: input.toolCallIndex,
      tool_call_id: input.toolCallId,
      tool_name: input.toolName,
      tool_args: input.toolArgs,
      tool_result: input.toolResult,
      tool_duration_ms: input.toolDurationMs,
      error: input.error,
    });

    return { stepId };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async finishRun(input: FinishRunInput): Promise<{ ok: boolean }> {
    await RequestLogModel.finishRun(input.requestLogId, {
      status: input.status,
      response: input.response,
      token_name: input.tokenName,
      model_name: input.modelName,
      requested_model_name: input.requestedModelName,
      fallback_count: input.fallbackCount,
      input_tokens: input.totalInputTokens,
      output_tokens: input.totalOutputTokens,
      cache_read_tokens: input.totalCacheReadTokens,
      cache_creation_tokens: input.totalCacheCreationTokens,
      cache_creation_5m_tokens: input.totalCacheCreation5mTokens,
      cache_creation_1h_tokens: input.totalCacheCreation1hTokens,
      cost_usd: input.costUsd === undefined ? undefined : Math.round(input.costUsd * MICRO_USD),
      cost_source: input.costSource,
      duration_ms: input.totalDurationMs,
      history: input.history ? JSON.parse(input.history) : undefined,
      error_message: input.errorMessage,
      response_json_ok: input.responseJsonOk,
    });

    return { ok: true };
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async stats(): Promise<TokenStats[]> {
    return QgridDispatcher.getStats();
  }

  // 화면의 목록 필터를 그대로 받아 같은 조건의 합계를 돌려준다 — 목록과 비용이
  // 서로 다른 모수를 보면 사용자에게는 숫자가 어긋난 것으로 읽힌다.
  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async totalCost(
    params?: RequestLogListParams,
  ): Promise<{ usd: number; unknownImageCostCount: number; unknownCostCount: number }> {
    return RequestLogModel.totalCost(params);
  }

  private totalCostByTokenCache: {
    expiresAt: number;
    data: Record<string, { usd: number; unknownImageCostCount: number; unknownCostCount: number }>;
  } | null = null;

  private totalCostByTokenInflight: Promise<
    Record<string, { usd: number; unknownImageCostCount: number; unknownCostCount: number }>
  > | null = null;

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async totalCostByToken(): Promise<TotalCostByTokenResponse> {
    const now = Date.now();

    if (this.totalCostByTokenCache && this.totalCostByTokenCache.expiresAt > now) {
      return { byToken: this.totalCostByTokenCache.data };
    }

    if (!this.totalCostByTokenInflight) {
      const pending = RequestLogModel.totalCostByToken()
        .then((data) => {
          this.totalCostByTokenCache = { data, expiresAt: Date.now() + 15_000 };

          return data;
        })
        .finally(() => {
          if (this.totalCostByTokenInflight === pending) this.totalCostByTokenInflight = null;
        });

      this.totalCostByTokenInflight = pending;
    }

    return { byToken: await this.totalCostByTokenInflight };
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async projectNames(): Promise<{ names: string[] }> {
    return { names: await RequestLogModel.distinctProjectNames() };
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async modelNames(): Promise<{ names: string[] }> {
    return { names: await RequestLogModel.distinctModelNames() };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async addToken(
    provider: string,
    credentials: TokenCredentials,
    name: string,
  ): Promise<{ added: boolean }> {
    if (provider === ANTIGRAVITY_PROVIDER) {
      throw new BadRequestException(
        SD("error.detail")(
          "antigravity accounts are added through addAntigravityAccount or registerAntigravity, not addToken",
        ),
      );
    }

    await TokenModel.save([
      {
        provider,
        credentials,
        name,
      },
    ]);

    return { added: true };
  }

  @api({ httpMethod: "POST", clients: ["axios"] })
  async updateToken(
    id: number,
    name?: string,
    quotaThreshold?: number | null,
    weight?: number,
    keepaliveEnabled?: boolean,
  ): Promise<{ updated: boolean }> {
    if (
      quotaThreshold !== undefined &&
      quotaThreshold !== null &&
      (!Number.isInteger(quotaThreshold) || quotaThreshold < 1 || quotaThreshold > 100)
    ) {
      throw new BadRequestException(
        SD("error.detail")("quotaThreshold must be an integer between 1 and 100, or null"),
      );
    }

    if (weight !== undefined && (!Number.isInteger(weight) || weight < 1 || weight > 100)) {
      throw new BadRequestException(
        SD("error.detail")("weight must be an integer between 1 and 100"),
      );
    }

    const patch: TokenUpdateFields = {};

    if (name !== undefined) patch.name = name;

    if (quotaThreshold !== undefined) patch.quota_threshold = quotaThreshold;

    if (weight !== undefined) patch.weight = weight;

    if (keepaliveEnabled !== undefined) patch.keepalive_enabled = keepaliveEnabled;

    if (Object.keys(patch).length === 0) return { updated: false };

    // 호스트 로그인 행(antigravity/local)은 registerAntigravity 가 이름으로 찾으므로 바꿀 수 없다.
    const existing = await TokenModel.findOne("A", { id });

    if (
      existing?.provider === ANTIGRAVITY_PROVIDER &&
      existing.name === ANTIGRAVITY_TOKEN_NAME &&
      name !== undefined &&
      name !== ANTIGRAVITY_TOKEN_NAME
    ) {
      throw new BadRequestException(
        SD("error.detail")(`${ANTIGRAVITY_TOKEN_NAME} cannot be renamed`),
      );
    }

    const updated = await TokenModel.updateFields(id, patch);

    return { updated: updated > 0 };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async removeToken(id: number): Promise<{ removed: boolean }> {
    const entry = await TokenModel.findOne("A", { id });

    if (!entry) return { removed: false };
    await TokenModel.del([entry.id]);

    if (entry.provider === ANTIGRAVITY_PROVIDER) {
      const credentials = AntigravityCredentials.safeParse(entry.credentials);

      if (credentials.success) {
        try {
          // 살아 있는 agy acp 가 지운 슬롯에 로그인 파일을 다시 쓰지 않도록 먼저 내린다. 행 삭제 NOTIFY 를
          // 기다리지 않고 풀에서 바로 빼서, 그 사이 갱신 루프가 지우는 슬롯에 agy 를 띄우지 않게 한다.
          QgridDispatcher.antigravityDispatcher?.onTokenRemoved(entry.id);
          agyLogins.cancel(entry.id);
          QgridDispatcher.antigravityDispatcher?.releaseHome(
            resolveAntigravityHome(credentials.data),
          );
          removeAntigravitySlot(credentials.data);
        } catch (e) {
          logger.warn(
            `failed to remove antigravity login slot of ${entry.name}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }

    return { removed: true };
  }

  /**
   * 토큰 활성화/비활성화 토글 DB의 active 필드 업데이트
   */
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async toggleToken(id: number): Promise<{ active: boolean }> {
    const result = await TokenModel.toggleActive(id);

    if (!result) return { active: false };

    if (result.reauthRequired) {
      throw new BadRequestException(SD("error.detail")("Re-login required"));
    }

    return { active: result.active };
  }

  /**
   * `agy` 로그인을 확인해 행을 켠다.
   *  - tokenId 가 있으면 그 행(계정 슬롯 또는 호스트 로그인)을 재연결한다.
   *  - 없으면 서버 프로세스 HOME 의 로그인을 고정 행 `antigravity/local` 로 등록·재연결한다.
   */
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async registerAntigravity(tokenId?: number): Promise<AntigravityRegisterResult> {
    if (tokenId !== undefined) {
      const row = await TokenModel.findOne("A", { id: tokenId });
      const credentials = AntigravityCredentials.safeParse(row?.credentials);

      if (!row || row.provider !== ANTIGRAVITY_PROVIDER || !credentials.success) {
        throw new BadRequestException(
          SD("error.detail")(`antigravity token ${tokenId} does not exist`),
        );
      }

      await verifyAntigravityLogin(antigravityHomeOrBadRequest(credentials.data));

      const reconnect: TokenSaveParams = {
        id: row.id,
        provider: ANTIGRAVITY_PROVIDER,
        credentials: credentials.data,
        name: row.name,
        reauth_required: false,
      };

      // 로그인 대기·인증 만료로 꺼진 행은 다시 켠다. 수동 비활성 행은 그대로 둔다.
      if (row.reauth_required) reconnect.active = true;

      await TokenModel.save([reconnect]);
      logger.info(`antigravity account reconnected (id=${row.id})`);
      notifyTokenAdded(row.name, ANTIGRAVITY_PROVIDER);

      return { reconnected: true };
    }

    const credentials: AntigravityCredentials = { authSource: "system-keychain" };
    await verifyAntigravityLogin(resolveAntigravityHome(credentials));

    const existing = await TokenModel.findByProviderAndName(
      "A",
      ANTIGRAVITY_PROVIDER,
      ANTIGRAVITY_TOKEN_NAME,
    );

    if (existing) {
      // ord/quota_threshold/weight 는 보존하고 재연결 사실(reauth_required 해제)을 기록한다. 인증 만료로
      // 표시된 행은 reconcile 이 이미 비활성화했으므로 다시 켠다. 수동 비활성 행은 그대로 둔다.
      const reconnect: TokenSaveParams = {
        id: existing.id,
        provider: ANTIGRAVITY_PROVIDER,
        credentials,
        name: ANTIGRAVITY_TOKEN_NAME,
        reauth_required: false,
      };

      if (existing.reauth_required) reconnect.active = true;

      await TokenModel.save([reconnect]);
      logger.info(`antigravity host login reconnected (id=${existing.id})`);
      notifyTokenAdded(ANTIGRAVITY_TOKEN_NAME, ANTIGRAVITY_PROVIDER);

      return { reconnected: true };
    }

    const [newId] = await TokenModel.save([
      { provider: ANTIGRAVITY_PROVIDER, credentials, name: ANTIGRAVITY_TOKEN_NAME },
    ]);

    logger.info(`antigravity host login registered (id=${newId})`);
    notifyTokenAdded(ANTIGRAVITY_TOKEN_NAME, ANTIGRAVITY_PROVIDER);

    return { reconnected: false };
  }

  /**
   * 계정 슬롯을 만들고 로그인 대기 행을 추가한다. 대시보드는 이어서 startAntigravityLogin 으로 Google 로그인을
   * 시작한다. 서버 터미널에서 돌려준 명령으로 로그인한 뒤 registerAntigravity(tokenId) 로 연결해도 된다.
   */
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async addAntigravityAccount(name: string): Promise<AntigravityAccountCreated> {
    if (!antigravityHomeBase()) {
      throw new BadRequestException(
        SD("error.detail")(
          "this server cannot hold multiple antigravity accounts: set QGRID_ANTIGRAVITY_HOME_DIR to a persistent directory",
        ),
      );
    }

    const trimmed = name.trim();

    const tokenName = trimmed.startsWith(`${ANTIGRAVITY_PROVIDER}/`)
      ? trimmed
      : `${ANTIGRAVITY_PROVIDER}/${trimmed}`;

    if (
      trimmed.length === 0 ||
      tokenName === `${ANTIGRAVITY_PROVIDER}/` ||
      tokenName === ANTIGRAVITY_TOKEN_NAME
    ) {
      throw new BadRequestException(
        SD("error.detail")(`choose an account name other than ${ANTIGRAVITY_TOKEN_NAME}`),
      );
    }

    if (await TokenModel.findByProviderAndName("A", ANTIGRAVITY_PROVIDER, tokenName)) {
      throw new BadRequestException(SD("error.detail")(`${tokenName} already exists`));
    }

    const { slot, home } = createAntigravitySlot();

    const [tokenId] = await TokenModel.save([
      {
        provider: ANTIGRAVITY_PROVIDER,
        credentials: { authSource: "agy-home", slot },
        name: tokenName,
        // 로그인 전이라 라우팅에서 빼고 대시보드에 로그인 안내를 띄운다.
        active: false,
        reauth_required: true,
      },
    ]);

    if (tokenId === undefined) throw new Error("antigravity account was not saved");

    logger.info(`antigravity account created (id=${tokenId}), waiting for login`);

    return { tokenId, loginCommand: antigravityLoginCommand(home) };
  }

  /**
   * 계정 슬롯의 Google 로그인을 시작한다. 서버에서 `agy acp --login` 을 띄워 로그인 URL 을 돌려주고 코드를
   * 기다리게 둔다. 토큰마다 하나이며 다시 시작하면 이전 것을 버린다. 10분 뒤 만료된다.
   */
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async startAntigravityLogin(tokenId: number): Promise<AntigravityLoginStart> {
    return agyLogins.start(tokenId, await antigravitySlotHome(tokenId));
  }

  /**
   * Google 로그인 뒤 받은 인증 코드나 콜백 URL 을 대기 중인 agy 에 넘긴다. agy 가 로그인을 마치면
   * registerAntigravity(tokenId) 와 같은 확인을 거쳐 행을 켠다. 붙여넣은 값은 저장하거나 기록하지 않는다.
   */
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async completeAntigravityLogin(
    tokenId: number,
    code: string,
  ): Promise<AntigravityRegisterResult> {
    await antigravitySlotHome(tokenId);
    await agyLogins.complete(tokenId, code);

    return this.registerAntigravity(tokenId);
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async cancelAntigravityLogin(tokenId: number): Promise<{ cancelled: boolean }> {
    return { cancelled: agyLogins.cancel(tokenId) };
  }

  /** 대시보드 Antigravity 카드용 — 서버 CLI 상태(60초 캐시)와 계정별 로그인 명령. */
  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async antigravityStatus(): Promise<AntigravityStatusResponse> {
    const live = await QgridDispatcher.antigravityDispatcher?.refreshStatus();
    const rows = await TokenModel.findByProvider("A", ANTIGRAVITY_PROVIDER);

    return {
      cli: live?.cli ?? null,
      accountsEnabled: antigravityHomeBase() !== null,
      loginCommands: rows.flatMap((row) => {
        const credentials = AntigravityCredentials.safeParse(row.credentials);

        if (!credentials.success || credentials.data.authSource !== "agy-home") return [];

        try {
          return [
            {
              tokenId: row.id,
              command: antigravityLoginCommand(resolveAntigravityHome(credentials.data)),
            },
          ];
        } catch {
          return [];
        }
      }),
    };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async oauthStart(name: string): Promise<OAuthStartResult> {
    const { codeVerifier, codeChallenge, state } = generatePKCE();

    const { redirectUri, mode } = resolveOAuthRedirect();
    const authUrl = buildAuthUrl(codeChallenge, state, redirectUri);

    await setOAuthState(state, { codeVerifier, name, redirectUri, provider: "anthropic" });

    return { authUrl, mode };
  }

  // 원격 접속의 수동 완료: Anthropic `code#state` 또는 OpenAI callback URL을 받아 교환한다.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async oauthComplete(pastedCode: string): Promise<{ added: boolean; name: string }> {
    const result = parsePastedOAuthResult(pastedCode);

    if (!result) {
      // Grok accepts a bare authorization code, which carries no state (grok-build login.rs).
      const grokState = await getGrokLatestState();
      const grokPending = grokState ? await getOAuthState(grokState) : undefined;

      if (grokState && grokPending?.provider === "grok" && pastedCode.trim()) {
        await deleteOAuthState(grokState);
        await this.completeGrokLogin(pastedCode, grokState, grokPending);

        return { added: true, name: grokPending.name };
      }

      throw new BadRequestException(
        SD("error.detail")(
          "expected the callback URL or code shown after login, in code#state form",
        ),
      );
    }

    const { code, state } = result;

    const pending = await getOAuthState(state);

    if (!pending) {
      throw new BadRequestException(
        SD("error.detail")("login session not found or expired — start the login again"),
      );
    }

    await deleteOAuthState(state);

    if (pending.provider === "openai") {
      await this.completeOpenAILogin(code, pending);
    } else if (pending.provider === "grok") {
      // completeGrokOAuth re-checks the pasted URL's state against the stored one.
      await this.completeGrokLogin(pastedCode, state, pending);
    } else {
      await this.completeAnthropicLogin(code, state, pending);
    }

    return { added: true, name: pending.name };
  }

  // 교환 + 계정 중복 제거 + 저장 — redirect 콜백과 코드 붙여넣기 플로우가 공유한다.
  async completeAnthropicLogin(code: string, state: string, pending: PendingOAuth): Promise<void> {
    const tokens = await exchangeCodeForTokens(
      code,
      pending.codeVerifier,
      state,
      pending.redirectUri,
    );

    // 조직이 없으면 개인·팀을 가를 수 없어 저장하지 않는다. 빈 값으로 저장하면 조직 없는
    // 다른 로그인과 같은 계정으로 묶여 서로를 지운다.
    if (!tokens.organizationUuid) {
      throw new BadRequestException(
        SD("error.detail")("Anthropic login response did not include an organization"),
      );
    }

    const identity = tokens.accountUuid
      ? { accountUuid: tokens.accountUuid, organizationUuid: tokens.organizationUuid }
      : undefined;

    await TokenModel.replaceByAccount("anthropic", identity, {
      provider: "anthropic",
      credentials: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt ?? 0,
        accountUuid: tokens.accountUuid ?? "",
        organizationUuid: tokens.organizationUuid,
      },
      name: pending.name,
    });

    notifyTokenAdded(pending.name, "anthropic");
  }

  async completeOpenAILogin(code: string, pending: PendingOAuth): Promise<void> {
    const creds = await exchangeOpenAICode(code, pending.codeVerifier, pending.redirectUri);
    const identity = creds.accountId ? { accountId: creds.accountId } : undefined;
    await TokenModel.replaceByAccount("openai", identity, {
      provider: "openai",
      credentials: creds,
      name: pending.name,
    });
    logger.info(`OpenAI token saved for ${pending.name}`);
    notifyTokenAdded(pending.name, "openai");
  }

  async completeGrokLogin(codeOrUrl: string, state: string, pending: PendingOAuth): Promise<void> {
    let credentials: StrictGrokCredentials;

    try {
      credentials = await completeGrokOAuth({
        codeOrUrl,
        verifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        state,
      });
    } catch (error) {
      grokOAuthBadRequest(error);
    }

    await this.saveGrokToken(credentials, pending.name);
  }

  // Registration rejects anything that is not an xAI OAuth at+jwt (API keys, opaque tokens).
  async saveGrokToken(candidate: StrictGrokCredentials, name: string): Promise<void> {
    const parsed = StrictGrokCredentials.safeParse(candidate);

    if (!parsed.success) {
      throw new BadRequestException(SD("qgrid.grokNotOAuthToken"));
    }

    const identity = parsed.data.userId ? { userId: parsed.data.userId } : undefined;
    await TokenModel.replaceByAccount("grok", identity, {
      provider: "grok",
      credentials: parsed.data,
      name,
    });
    logger.info(`Grok token saved for ${name}`);
    notifyTokenAdded(name, "grok");
  }

  async handleOAuthCallback(code: string, state: string, reply: FastifyReply): Promise<void> {
    const pending = await getOAuthState(state);

    if (!pending) {
      logger.warn("oauth callback: invalid_state");

      return reply.redirect("/?oauth=error&reason=invalid_state");
    }

    await deleteOAuthState(state);

    try {
      if (pending.provider === "openai") {
        await this.completeOpenAILogin(code, pending);
      } else if (pending.provider === "grok") {
        await this.completeGrokLogin(code, state, pending);
      } else {
        await this.completeAnthropicLogin(code, state, pending);
      }

      return reply.redirect(`/?oauth=success&name=${encodeURIComponent(pending.name)}`);
    } catch {
      logger.warn("oauth callback failed", {
        provider: pending.provider,
        reason: "exchange_failed",
      });

      return reply.redirect("/?oauth=error&reason=exchange_failed");
    }
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async oauthStartOpenAI(name: string): Promise<OAuthStartResult> {
    const { codeVerifier, codeChallenge, state } = generateOpenAIPKCE();
    const mode = isRemoteOAuthRequest() ? "code" : "redirect";
    let redirectUri: string;

    if (mode === "code") {
      // OpenAI accepts only the Codex CLI's registered loopback URI. On a remote dashboard the
      // browser cannot reach the server's loopback, so the user pastes the resulting callback URL.
      redirectUri = openAICallbackRedirectUri(OPENAI_CALLBACK_PORTS[0]);
    } else {
      try {
        redirectUri = await startOpenAICallbackRelay(trustedLoopbackBase(), OAUTH_STATE_TTL_MS);
      } catch {
        throw new BadRequestException(
          SD("error.detail")(
            `OpenAI login needs local port ${OPENAI_CALLBACK_PORTS.join(" or ")} — close any running \`codex login\` and retry`,
          ),
        );
      }
    }

    const authUrl = buildOpenAIAuthUrl(codeChallenge, state, redirectUri);
    await setOAuthState(state, { codeVerifier, name, redirectUri, provider: "openai" });

    return { authUrl, mode };
  }

  // Grok's registered redirect is a random 127.0.0.1 loopback port that qgrid does not serve, so
  // the user always pastes the resulting callback URL (or the bare code) into oauthComplete.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async oauthStartGrok(name: string): Promise<OAuthStartResult> {
    const state = crypto.randomBytes(32).toString("base64url");
    let started;

    try {
      started = await startGrokOAuth({ state });
    } catch (error) {
      grokOAuthBadRequest(error);
    }

    await setOAuthState(state, {
      codeVerifier: started.verifier,
      name,
      redirectUri: started.redirectUri,
      provider: "grok",
    });
    await setGrokLatestState(state);

    return { authUrl: started.authorizeUrl, mode: "code" };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async oauthStartGrokDevice(name: string): Promise<GrokDeviceCodeStart> {
    let device;

    try {
      device = await startGrokDeviceCode();
    } catch (error) {
      grokOAuthBadRequest(error);
    }

    await setGrokDeviceState(device.deviceCode, {
      name,
      interval: device.interval,
      expiresAtMs: Date.now() + device.expiresIn * 1000,
    });

    return device;
  }

  // One poll per call; the web waits intervalSec between calls.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async oauthPollGrokDevice(deviceCode: string): Promise<GrokDevicePollResult> {
    const pending = await getGrokDeviceState(deviceCode);

    if (!pending) {
      throw new BadRequestException(
        SD("error.detail")("login session not found or expired — start the login again"),
      );
    }

    let result;

    try {
      result = await pollGrokDeviceCode({ deviceCode, interval: pending.interval });
    } catch (error) {
      if (error instanceof GrokOAuthError && !error.options.retryable) {
        await deleteGrokDeviceState(deviceCode);
      }

      grokOAuthBadRequest(error);
    }

    if (result.status === "pending") {
      const slowDown = result.interval > pending.interval;

      if (slowDown) await setGrokDeviceState(deviceCode, { ...pending, interval: result.interval });

      return { status: slowDown ? "slow_down" : "pending", intervalSec: result.interval };
    }

    await deleteGrokDeviceState(deviceCode);
    await this.saveGrokToken(result.credentials, pending.name);

    return { status: "added", name: pending.name };
  }

  // Grok image generation, plus antigravity/nano-banana through agy (OpenAI images stay on
  // query/qgrid.image()). With referenceImages Grok goes to /images/edits.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async generateImages(params: GenerateImagesInput): Promise<GenerateImagesOutput> {
    const input = parseMediaInput(GenerateImagesInput, params);

    if (input.model.startsWith(`${ANTIGRAVITY_PROVIDER}/`)) return generateAntigravityImages(input);

    if (input.background !== undefined) {
      throw new BadRequestException(
        SD("error.detail")(`${input.model} does not support option(s): background`),
      );
    }

    const media = grokMedia();
    const selection = await resolveGrokTokenSelection(input.tokenName);
    const { id, route } = routeModelId(input.model, GROK_IMAGE_DEFAULT_MODEL);
    const refs = input.referenceImages ?? [];

    const start = {
      kind: "image",
      model: route,
      prompt: input.prompt,
      projectName: input.projectName,
      logger: input.logger,
    } as const;

    return runMediaEndpoint(start, async (signal, requestLogId) => {
      const request = {
        model: id,
        prompt: input.prompt,
        n: input.n,
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        quality: input.quality,
        outputFormat: input.outputFormat,
        signal,
        ...selection,
      };

      const dispatched = refs.length
        ? await media.editImages({ ...request, images: refs })
        : await media.generateImages(request);

      const decoded = decodeGrokImages(dispatched.result, { validated: true });

      const cost = grokImageCost(id, decoded.images.length, decoded.costInUsdTicks, {
        resolution: input.resolution,
        quality: input.quality,
        inputImageCount: refs.length,
      });

      const output: GenerateImagesOutput = {
        model: route,
        tokenName: dispatched.tokenName,
        images: decoded.images.map((image) => {
          const generated: GeneratedImage = {
            b64: uint8ToBase64(image.bytes),
            mimeType: image.mediaType,
          };

          if (image.revisedPrompt) generated.revisedPrompt = image.revisedPrompt;

          return generated;
        }),
        usage: { imageCount: decoded.images.length },
      };

      if (decoded.costInUsdTicks !== undefined) {
        output.usage.costInUsdTicks = decoded.costInUsdTicks;
      }

      if (cost) {
        output.costUsd = cost.costUsd;
        output.costSource = cost.costSource;
      }

      if (requestLogId === undefined) return { output };
      output.requestLogId = requestLogId;

      const log: MediaRunLog = {
        tokenName: output.tokenName,
        cost,
        response: output.images
          .map((image) => imageTagForLog(image.b64, image.mimeType, image.revisedPrompt))
          .join("\n"),
        steps: output.images.map((image, index) => {
          const args: ImageStepArgs = {
            kind: "image",
            prompt: input.prompt,
            model: route,
            requestedOptions: {
              n: input.n,
              aspectRatio: input.aspectRatio,
              resolution: input.resolution,
              quality: input.quality,
              outputFormat: input.outputFormat,
            },
            imageCount: output.usage.imageCount,
          };

          if (cost) {
            args.costSource = cost.costSource;
            args.costInUsdTicks = cost.ticks;
          }

          // Reference images are stored once, on the first output step.
          if (index === 0 && refs.length) args.inputImages = describeImageRefs(refs, true);

          return {
            toolCallId: `image_generation:0:${index}`,
            args,
            // The run's response already holds this image.
            result: imagePlaceholderForLog(image.mimeType, image.b64),
          };
        }),
      };

      return { output, log };
    });
  }

  // Starts a Grok video job. Poll videoStatus with the returned handle and the same projectName.
  // The run stays open after a successful start (a pending tool step), so only the provider call
  // goes through dispatchMediaCall; videoStatus finishes the run on a terminal status.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async videoStart(params: VideoStartInput): Promise<VideoStartOutput> {
    const input = parseMediaInput(VideoStartInput, params);
    const media = grokMedia();
    const selection = await resolveGrokTokenSelection(input.tokenName);
    const { id, route } = routeModelId(input.model, GROK_VIDEO_DEFAULT_MODEL);

    const requestLogId = await startMediaRun(input.logger, {
      kind: "video",
      model: route,
      prompt: input.prompt,
      projectName: input.projectName,
    });

    const startedAt = Date.now();

    const started = await dispatchMediaCall(requestLogId, (signal) =>
      media.startVideo({
        model: id,
        prompt: input.prompt,
        duration: input.duration,
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        image: input.image,
        lastFrame: input.lastFrame,
        referenceImages: input.referenceImages,
        mode: input.mode,
        signal,
        ...selection,
      }),
    );

    const now = Date.now();
    pruneVideoJobs(now);
    const jobHandle = crypto.randomBytes(16).toString("base64url");

    const job: VideoJob = {
      tokenId: started.tokenId,
      tokenName: started.tokenName,
      requestId: started.result.request_id,
      owner: input.projectName ?? null,
      model: route,
      createdAt: now,
    };

    if (requestLogId !== undefined) job.requestLogId = requestLogId;

    videoJobs.set(jobHandle, job);

    if (requestLogId !== undefined) {
      // The pending tool step keeps the run open; an abandoned job is expired by stale cleanup.
      const refs = [
        ...(input.image ? [input.image] : []),
        ...(input.lastFrame ? [input.lastFrame] : []),
        ...(input.referenceImages ?? []),
      ];

      const args: VideoStepArgs = {
        kind: "video",
        prompt: input.prompt,
        model: route,
        requestedOptions: {
          duration: input.duration,
          aspectRatio: input.aspectRatio,
          resolution: input.resolution,
          mode: input.mode,
        },
      };

      if (refs.length) args.inputImages = describeImageRefs(refs, false);

      const [step] = mediaToolSteps(
        "video",
        [{ toolCallId: videoToolCallId(job), args }],
        now - startedAt,
      );

      try {
        await RequestLogModel.appendStep(requestLogId, step!);
      } catch (e) {
        mediaLogger.error(
          `video request log failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    const output: VideoStartOutput = { jobHandle, model: route };

    if (requestLogId !== undefined) output.requestLogId = requestLogId;

    return output;
  }

  // Polls the token that started the job. A terminal status is cached so the run is logged once.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async videoStatus(params: VideoStatusInput): Promise<VideoStatusOutput> {
    const input = parseMediaInput(VideoStatusInput, params);
    pruneVideoJobs(Date.now());
    const job = videoJobs.get(input.jobHandle);

    // A foreign owner gets the same 404 as an unknown handle, so handles cannot be probed.
    if (!job || job.owner !== (input.projectName ?? null)) {
      throw new NotFoundException(SD("qgrid.videoJobNotFound"));
    }

    if (job.final) return job.final;

    const media = grokMedia();
    const disconnect = createHttpDisconnectHandle();
    let summary: ReturnType<typeof summarizeGrokVideoStatus>;
    let durationSec: number | undefined;

    try {
      const polled = await media.getVideo(job.tokenId, job.requestId, disconnect.signal);
      summary = summarizeGrokVideoStatus(polled.result);
      durationSec = polled.result.video?.duration ?? undefined;
    } catch (e) {
      if (!(e instanceof GrokContentPolicyError)) throwGrokCallerError(e);
      summary = { status: "failed", mimeType: "video/mp4", error: e.message };
    } finally {
      disconnect.dispose();
    }

    // An overlapping poll may have finished the job while this one awaited upstream.
    if (job.final) return job.final;

    const status: VideoStatusOutput = { status: summary.status, mimeType: "video/mp4" };

    if (job.requestLogId !== undefined) status.requestLogId = job.requestLogId;

    if (summary.status === "pending") return status;

    const cost = grokReportedCost(summary.usageTicks);
    const final = status;

    if (summary.url) final.url = summary.url;

    if (durationSec !== undefined) final.durationSec = durationSec;

    if (cost) {
      final.costInUsdTicks = cost.ticks;
      final.costUsd = cost.costUsd;
    }

    if (summary.error) final.error = summary.error;

    // Set before finishVideoRun's await: overlapping polls return this result instead of logging again.
    job.final = final;
    await finishVideoRun(job, final, cost);

    return final;
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async transcribe(params: TranscribeInput): Promise<TranscribeOutput> {
    const input = parseMediaInput(TranscribeInput, params);
    const provider = voiceProvider(input.model);

    if (provider === "openai") return transcribeOpenAI(input);
    const voice = grokVoice();
    const selection = await resolveGrokTokenSelection(input.tokenName);
    const { id, route } = routeModelId(input.model, GROK_STT_DEFAULT_MODEL);
    const audio = base64ToUint8(input.audio);

    const start = {
      kind: "stt",
      model: route,
      buildPrompt: () => audioForLog(input.audio, input.mediaType, audio.byteLength),
      projectName: input.projectName,
      logger: input.logger,
    } as const;

    return runMediaEndpoint(start, async (signal, requestLogId) => {
      const dispatched = await voice.transcribe({
        audio,
        mediaType: input.mediaType,
        model: id,
        language: input.language,
        signal,
        ...selection,
      });

      const { text, language, duration, words } = dispatched.result;

      const output: TranscribeOutput = { text, model: route, tokenName: dispatched.tokenName };

      if (language) output.language = language;

      if (duration !== undefined) output.durationSec = duration;

      if (words) output.words = words.map((w) => ({ text: w.text, start: w.start, end: w.end }));

      if (requestLogId === undefined) return { output };
      output.requestLogId = requestLogId;

      const log: MediaRunLog = {
        tokenName: output.tokenName,
        response: output.text,
        cost: sttCost(route, output.durationSec),
        steps: [
          {
            toolCallId: "transcription:0",
            args: {
              kind: "stt",
              model: route,
              mediaType: input.mediaType,
              audioBytes: audio.byteLength,
              language: input.language,
              durationSec: output.durationSec,
            },
            result: JSON.stringify({
              text: output.text,
              language: output.language,
              durationSec: output.durationSec,
              // Word timing of the input audio, as returned to the caller.
              words: output.words,
            }),
          },
        ],
      };

      return { output, log };
    });
  }

  // /tts takes no model; `model` only labels the request log.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async speak(params: SpeakInput): Promise<SpeakOutput> {
    const input = parseMediaInput(SpeakInput, params);

    if (voiceProvider(input.model) === "openai") return speakOpenAI(input);

    const voice = grokVoice();
    const selection = await resolveGrokTokenSelection(input.tokenName);
    const route = input.model ?? GROK_TTS_LOG_MODEL;

    const request = {
      text: input.text,
      voice: input.voice ?? GROK_TTS_DEFAULT_VOICE,
      language: input.language ?? GROK_TTS_DEFAULT_LANGUAGE,
      format: input.format ?? GROK_TTS_DEFAULT_FORMAT,
      with_timestamps: input.withTimestamps,
      speed: input.speed,
    };

    const start = {
      kind: "tts",
      model: route,
      prompt: input.text,
      projectName: input.projectName,
      logger: input.logger,
    } as const;

    return runMediaEndpoint(start, async (signal, requestLogId) => {
      const dispatched = await voice.speak({ ...request, signal, ...selection });
      const audioBytes = dispatched.result.audio.byteLength;

      const output: SpeakOutput = {
        audio: uint8ToBase64(dispatched.result.audio),
        mimeType: dispatched.result.mediaType,
        tokenName: dispatched.tokenName,
      };

      if (dispatched.result.audioTimestamps) {
        output.audioTimestamps = dispatched.result.audioTimestamps;
        output.timestampsSource = "provider";
      }

      if (dispatched.result.durationSec !== undefined) {
        output.durationSec = dispatched.result.durationSec;
      }

      if (requestLogId === undefined) return { output };
      output.requestLogId = requestLogId;

      const log: MediaRunLog = {
        tokenName: output.tokenName,
        response: audioForLog(output.audio, output.mimeType, audioBytes),
        firstOutputAt: dispatched.result.firstByteAt,
        cost: grokSpeechCost(input.text.length),
        steps: [
          {
            toolCallId: "speech:0",
            args: {
              kind: "tts",
              model: route,
              voice: request.voice,
              language: request.language,
              format: request.format,
              withTimestamps: input.withTimestamps,
              speed: input.speed,
              characters: input.text.length,
            },
            result: JSON.stringify({
              mimeType: output.mimeType,
              audioBytes,
              durationSec: output.durationSec,
              // Word timing for the request-log detail player.
              words: output.audioTimestamps && wordsFromCharTimestamps(output.audioTimestamps),
            }),
          },
        ],
      };

      return { output, log };
    });
  }

  /**
   * Decisions in the provider-neutral AI SDK shape; the OpenAI layer converts both ways. A refused
   * question still returns 200 with a refusal answer, and the run closes as error because AI SDK
   * fails the whole call.
   */
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async decide(params: DecideInput): Promise<DecideOutput> {
    const input = parseMediaInput(DecideInput, params);
    // Provider limits (e.g. at least two choices) surface as 400 before any log or token use.
    const wire = OpenAIDecisionRequest.safeParse(toOpenAIDecisionRequest(input));

    if (!wire.success) {
      throw new BadRequestException(
        SD("qgrid.invalidInput")(decisionIssues(wire.error, Object.keys(input.questions))),
      );
    }

    const request = wire.data;
    const dispatcher = openaiVoice();
    const selection = await resolveMediaTokenSelection("openai", input.tokenName);
    const [onlyPart] = input.state;

    const start = {
      kind: "decision",
      model: input.model,
      buildPrompt: () =>
        input.state.length === 1 && onlyPart?.type === "text"
          ? onlyPart.text
          : maskDataUrls(JSON.stringify(input.state)),
      systemPrompt: input.logger === false ? undefined : JSON.stringify(input.questions),
      projectName: input.projectName,
      logger: input.logger,
    } as const;

    return runMediaEndpoint(start, async (signal, requestLogId) => {
      const dispatched = await dispatcher
        .decide({ ...request, signal, prevalidated: true, ...selection })
        .catch((error: Error) => {
          throw decisionCallerError(error);
        });

      const { answers, usage } = fromOpenAIDecisionResult(input.questions, dispatched.result);

      const output: DecideOutput = {
        model: input.model,
        answers,
        usage,
        tokenName: dispatched.tokenName,
      };

      if (requestLogId === undefined) return { output };
      output.requestLogId = requestLogId;

      const answersJson = JSON.stringify(answers);

      const refused = Object.entries(answers).flatMap(([id, answer]) =>
        answer.type === "refusal" ? [id] : [],
      );

      const log: MediaRunLog = {
        tokenName: dispatched.tokenName,
        response: answersJson,
        cost: openaiDecisionCost(usage),
        usage: {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          cache_read_tokens: usage.cachedInputTokens,
          cache_creation_tokens: usage.cacheWriteTokens,
        },
        steps: [
          {
            toolCallId: "decision:0",
            // The questions exactly as OpenAI received them; the run's system prompt keeps ours.
            args: {
              kind: "decision",
              model: input.model,
              upstreamQuestions: JSON.stringify(request.questions),
              promptCacheKey: input.promptCacheKey,
            },
            result: answersJson,
          },
        ],
      };

      if (refused.length > 0) log.errorMessage = `Decision refused: ${refused.join(", ")}`;

      return { output, log };
    });
  }

  // GPT-Live: exchanges the caller's WebRTC offer and returns the answer at once. The run stays
  // running for the whole session (up to two hours), its conversation rewritten after each turn;
  // a run left behind by a server restart is closed by the live stale sweep.
  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async liveCall(params: LiveCallInput): Promise<LiveCallOutput> {
    const input = parseMediaInput(LiveCallInput, params);

    // The instructions also go out as the first initial item (buildLiveSession), so with them the
    // caller's history may take one item fewer than OpenAI's 128.
    if (input.instructions && (input.history?.length ?? 0) > 127) {
      throw new BadRequestException(
        SD("qgrid.invalidInput")("history holds at most 127 items when instructions are set"),
      );
    }

    const dispatcher = openaiVoice();
    const selection = await resolveMediaTokenSelection("openai", input.tokenName);
    const voice = input.voice ?? OPENAI_LIVE_DEFAULT_VOICE;

    const delegation: LiveDelegationOptions = {
      model: input.delegation?.model ?? LIVE_DELEGATION_DEFAULTS.model,
      effort: input.delegation?.effort ?? LIVE_DELEGATION_DEFAULTS.effort,
      webSearch: input.delegation?.webSearch ?? false,
    };

    if (
      delegation.webSearch &&
      (delegation.model.startsWith("anthropic/") || delegation.model.startsWith("antigravity/"))
    ) {
      throw new BadRequestException(
        SD("qgrid.invalidInput")("delegation.webSearch is available on openai/ and grok/ models"),
      );
    }

    const requestLogId = await startMediaRun(input.logger, {
      kind: "live",
      model: OPENAI_LIVE_ROUTE,
      prompt: "",
      systemPrompt: input.instructions,
      projectName: input.projectName,
      buildHistory: () =>
        input.history?.map(({ role, text }) => ({ type: "message", role, content: text })),
    });

    const startedAt = Date.now();
    const costs = { delegationUsd: 0 };
    const progress = requestLogId === undefined ? undefined : liveProgressRecorder(requestLogId);
    const sessionAbort = new AbortController();
    let turnsSoFar: readonly OpenAILiveTurn[] = [];

    const started = await dispatchMediaCall(requestLogId, (signal) =>
      dispatcher.startLive({
        sdp: input.sdp,
        voice,
        instructions: input.instructions,
        history: input.history,
        onTurn: (turns) => {
          turnsSoFar = turns;
          progress?.(turns);
        },
        onDelegation: liveDelegationHandler(
          delegation,
          input.instructions,
          input.history ?? [],
          () => turnsSoFar,
          requestLogId === undefined ? undefined : { requestLogId, costs },
          sessionAbort.signal,
        ),
        signal,
        ...selection,
      }),
    );

    const { sdp, callId, ended } = started.result;
    void ended.finally(() => sessionAbort.abort());

    if (requestLogId !== undefined) {
      const toolCallId = `live_session:${callId}`;

      const args = {
        kind: "live",
        model: OPENAI_LIVE_ROUTE,
        voice,
        instructions: input.instructions,
        historyItems: input.history?.length ?? 0,
        delegation,
        transport: "webrtc",
        callId,
      };

      // Not a pending step (that would fall to the 30-minute tool-wait cleanup): the result says
      // the session is live until the summary replaces it.
      const result = JSON.stringify({ status: "live", callId });

      const [step] = mediaToolSteps("live", [{ toolCallId, args, result }], Date.now() - startedAt);

      try {
        await RequestLogModel.appendStep(requestLogId, step!);
        await RequestLogModel.recordRunProgress(requestLogId, { token_name: started.tokenName });
      } catch (e) {
        mediaLogger.error(`live request log failed: ${e instanceof Error ? e.message : String(e)}`);
      }

      const run = { requestLogId, toolCallId, tokenName: started.tokenName, startedAt, costs };
      void ended.then((summary) => finishLiveRun(run, summary));
    }

    const output: LiveCallOutput = {
      sdp,
      callId,
      model: OPENAI_LIVE_ROUTE,
      voice,
      tokenName: started.tokenName,
    };

    if (requestLogId !== undefined) output.requestLogId = requestLogId;

    return output;
  }

  // Streaming speech-to-text (openai/ only). The client sends start, then ~100 ms PCM frames,
  // and gets text deltas while a segment is spoken and a segment event when it ends. One request
  // log row covers the whole stream; it is written when the stream ends.
  @websocket({
    outEvents: TranscribeStreamOutEvents,
    inEvents: TranscribeStreamInEvents,
    heartbeat: 20_000,
    description: "Streams microphone audio and returns live transcript deltas and segments.",
  })
  async transcribeStream(
    ctx: WebSocketContext<TranscribeStreamOutEvents, TranscribeStreamInEvents>,
  ): Promise<void> {
    const ws = ctx.ws;
    let run: TranscribeStreamRun | undefined;
    let startAttempted = false;
    let closed = false;
    let closeRequested = false;
    let rejectingAudio = false;

    const closeSocket = () => {
      if (closed || closeRequested) return;
      closeRequested = true;
      ws.close();
    };

    // Events can still arrive from the upstream pump after the client left; never throw there.
    const publish: typeof ws.publish = (event, data) => {
      if (closed) return;

      try {
        ws.publish(event, data);
      } catch (e) {
        mediaLogger.warn(
          `transcribeStream publish failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    };

    const end = async (withDone: boolean) => {
      if (run && !run.finished) {
        await finishTranscribeStream(run, withDone ? (done) => publish("done", done) : undefined);
      }

      closeSocket();
    };

    // Handlers run in arrival order; audio frames must reach the upstream in that order too.
    let queue: Promise<void> = Promise.resolve();

    const serial = (task: () => Promise<void>) => {
      queue = queue.then(task).catch((e) => {
        mediaLogger.error(`transcribeStream: ${e instanceof Error ? e.message : String(e)}`);
        publish("error", { message: e instanceof Error ? e.message : String(e), fatal: false });
      });
    };

    ws.onMessage("start", (input) =>
      serial(async () => {
        if (startAttempted) return;
        startAttempted = true;

        try {
          run = await startTranscribeStream(input, (out) => {
            if (out.event === "delta") publish("delta", out.data);
            else if (out.event === "segment") publish("segment", out.data);
            else {
              publish("error", out.data);

              // The session gave up (reconnect failed); finish with what was transcribed.
              if (out.data.fatal) serial(() => end(true));
            }
          });
        } catch (e) {
          publish("error", { message: e instanceof Error ? e.message : String(e), fatal: true });
          closeSocket();

          return;
        }

        // The client left or overflowed while the upstream was opening: close it now rather than at 2 hours.
        if (closed || rejectingAudio) {
          await end(false);

          return;
        }

        publish("ready", {
          model: run.route,
          tokenName: run.token.name,
          ...(run.requestLogId !== undefined && { requestLogId: run.requestLogId }),
        });
        run.timer = setTimeout(() => {
          publish("error", { message: "stream reached the 2 hour limit", fatal: true });
          serial(() => end(true));
        }, TRANSCRIBE_STREAM_MAX_MS);
      }),
    );

    const MAX_QUEUED_AUDIO_FRAMES = 50;
    let queuedAudioFrames = 0;

    ws.onMessage("audio", ({ pcm }) => {
      if (closed || rejectingAudio || run?.finished) return;

      if (queuedAudioFrames >= MAX_QUEUED_AUDIO_FRAMES) {
        rejectingAudio = true;
        publish("error", {
          message: "audio stream queue overflow; upstream cannot keep up",
          fatal: true,
        });
        // Run immediately instead of queueing behind a stalled upstream audio write.
        void end(true).catch((e) => {
          mediaLogger.error(
            `transcribeStream overflow end failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        });

        return;
      }

      queuedAudioFrames += 1;

      serial(async () => {
        queuedAudioFrames = Math.max(0, queuedAudioFrames - 1);

        if (closed || rejectingAudio) return;

        if (!run) throw new Error("send start before audio");

        if (run.finished) return;
        // Copy into a fresh buffer: Buffer.from(base64) may sit at an odd pool offset, which an
        // Int16Array view cannot start at.
        const bytes = Buffer.from(pcm, "base64");
        const samples = new Int16Array(Math.floor(bytes.byteLength / 2));
        new Uint8Array(samples.buffer).set(bytes.subarray(0, samples.byteLength));
        await run.session.audio(samples, run.sampleRate);
      });
    });

    ws.onMessage("commit", () =>
      serial(async () => {
        if (run && !run.finished) await run.session.commit();
      }),
    );

    ws.onMessage("stop", () => serial(() => end(true)));

    ws.onClose(() => {
      closed = true;

      // A client that leaves without stop still gets its stream logged with what was transcribed.
      if (run && !run.finished) void finishTranscribeStream(run, undefined);
    });

    await ws.waitForClose();
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async usage(tokenId?: number): Promise<UsageResponse> {
    const entry = tokenId
      ? await TokenModel.findOne("A", { id: tokenId })
      : (await TokenModel.findActiveByProvider("A", "anthropic")).at(-1);

    if (!entry) return { error: "NOT_FOUND" };

    if (entry.reauth_required) return { error: "re-login required" };

    if (entry.provider === "openai") {
      if (!entry.active) {
        return { provider: "openai", fiveHour: null, sevenDay: null };
      }

      try {
        const raw = await QgridDispatcher.openaiDispatcher?.getRateLimitsByTokenId(entry.id);
        const rl = raw?.data.rateLimits;

        return {
          provider: "openai",
          fiveHour: rl?.primary
            ? {
                utilization: rl.primary.usedPercent,
                resetsAt: unixSecondsToIso(rl.primary.resetsAt),
                windowDurationMins: rl.primary.windowDurationMins,
              }
            : null,
          sevenDay: rl?.secondary
            ? {
                utilization: rl.secondary.usedPercent,
                resetsAt: unixSecondsToIso(rl.secondary.resetsAt),
                windowDurationMins: rl.secondary.windowDurationMins,
              }
            : null,
        };
      } catch (e) {
        return { error: `OpenAI usage failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }

    if (entry.provider === "grok") {
      // Refresh stale lookups (60 s cache) so a token without traffic still reports usage.
      if (entry.active) await refreshGrokUsage(entry.id);

      const snapshot = entry.active ? grokTokenSnapshot(entry.id) : undefined;
      const billing = snapshot?.lastBilling;
      const storedTier = StoredGrokCredentials.safeParse(entry.credentials).data?.subscriptionTier;

      return {
        provider: "grok",
        fiveHour: null,
        sevenDay: billing
          ? { utilization: billing.utilizationPct, resetsAt: billing.periodEnd }
          : null,
        periodType: billing?.periodType ?? null,
        tier: snapshot?.lastTier ?? storedTier ?? null,
        onDemandExcluded: snapshot?.onDemandExcluded ?? false,
        zdrVideoExcluded: snapshot?.zdrVideoExcluded ?? false,
        keepaliveApplicable: false,
      };
    }

    if (entry.provider === ANTIGRAVITY_PROVIDER) {
      if (!entry.active) {
        return { provider: ANTIGRAVITY_PROVIDER, fiveHour: null, sevenDay: null };
      }

      const credentials = AntigravityCredentials.safeParse(entry.credentials);

      if (!credentials.success) return { error: "credentials are not Antigravity" };

      let home: string;

      try {
        home = resolveAntigravityHome(credentials.data);
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }

      const quota = await readAntigravityQuota(home);

      if (quota.kind !== "ok") return { error: quota.reason };

      return {
        provider: ANTIGRAVITY_PROVIDER,
        fiveHour: quota.fiveHour
          ? {
              utilization: quota.fiveHour.utilizationPct,
              resetsAt: quota.fiveHour.resetsAt,
              windowDurationMins: ANTIGRAVITY_FIVE_HOUR_WINDOW_MINS,
            }
          : null,
        sevenDay: quota.weekly
          ? {
              utilization: quota.weekly.utilizationPct,
              resetsAt: quota.weekly.resetsAt,
              windowDurationMins: ANTIGRAVITY_WEEKLY_WINDOW_MINS,
            }
          : null,
        keepaliveApplicable: false,
      };
    }

    if (entry.provider !== "anthropic") {
      return { error: `usage API not supported for provider: ${entry.provider}` };
    }

    let accessToken = getAccessToken(entry.credentials);
    const isExpired = getExpiresAt(entry.credentials) < Date.now();

    if (isExpired && getRefreshToken(entry.credentials)) {
      try {
        accessToken = await this.refreshToken(entry);
      } catch (e) {
        oauthLogger.warn(
          `refresh failed for ${entry.name}: ${e instanceof Error ? e.message : String(e)}`,
        );

        return { error: "Token refresh failed; usage is unavailable" };
      }
    }

    const raw = await fetchUsage(accessToken);

    if (raw.error && getRefreshToken(entry.credentials)) {
      try {
        accessToken = await this.refreshToken(entry);
        const retried = await fetchUsage(accessToken);

        if (retried.error) return { error: retried.error };

        return convertAnthropicUsage(retried);
      } catch (e) {
        oauthLogger.warn(
          `refresh failed for ${entry.name}: ${e instanceof Error ? e.message : String(e)}`,
        );

        return { error: "Token refresh failed; usage is unavailable" };
      }
    }

    if (raw.error) return { error: raw.error };

    return convertAnthropicUsage(raw);
  }

  // 동시 refresh 가 회전을 겹치면 뒤늦은 호출이 이미 폐기된 refresh token 을 쓰게 되어
  // 멀쩡한 토큰이 사망으로 오판된다. openai-refresh.ts 와 같은 per-token dedup 을 둔다.
  async refreshToken(token: RefreshableToken): Promise<string> {
    if (token.provider === "grok") return this.refreshGrokToken(token);
    const inflight = inflightAnthropicRefresh.get(token.id);

    if (inflight) return inflight;

    const promise = this.doRefreshToken(token);
    inflightAnthropicRefresh.set(token.id, promise);

    try {
      return await promise;
    } finally {
      inflightAnthropicRefresh.delete(token.id);
    }
  }

  // Set by bootstrap; the same coordinator the GrokDispatcher uses, so refreshes are single-flight.
  grokRefresher: GrokRefreshCoordinator | null = null;

  async refreshGrokToken(token: RefreshableToken): Promise<string> {
    if (!this.grokRefresher) throw new Error("Grok refresher not initialized");
    const current = StrictGrokCredentials.parse(token.credentials);

    const next = await this.grokRefresher.refresh(token.id, current, (creds, previous) =>
      persistGrokCredentials(token.id, creds, previous),
    );

    return next.accessToken;
  }

  async doRefreshToken(token: RefreshableToken): Promise<string> {
    const callerAccessToken = getAccessToken(token.credentials);
    const callerExpiresAt = getExpiresAt(token.credentials);
    const latest = await TokenModel.findOne("A", { id: token.id }).catch(() => null);
    const creds = latest?.credentials ?? token.credentials;
    const latestAccessToken = getAccessToken(creds);
    const latestExpiresAt = getExpiresAt(creds);

    if (
      latest &&
      (latestAccessToken !== callerAccessToken || latestExpiresAt > callerExpiresAt) &&
      latestExpiresAt > Date.now() + 60_000
    ) {
      return latestAccessToken;
    }

    const rt = getRefreshToken(creds);

    if (!rt) throw new Error("No refresh token");

    let refreshed;

    try {
      refreshed = await refreshAccessToken(rt);
    } catch (e) {
      if (e instanceof RefreshFailedError && e.isAuthDead()) {
        await deactivateAuthDeadToken({ ...token, credentials: creds }, `anthropic:${e.status}`);
      }

      throw e;
    }

    const updated = TokenCredentials.parse({
      ...creds,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt,
    });

    await TokenModel.save([
      {
        id: token.id,
        provider: token.provider,
        credentials: updated,
        name: token.name,
        reauth_required: false,
      },
    ]);

    if (token.provider === "anthropic") {
      const dispatcher = QgridDispatcher.anthropicDispatcher;
      const pooled = dispatcher?.tokenPool.get(token.id);
      const parsedAnthropic = updated && "organizationUuid" in updated ? updated : undefined;

      if (dispatcher && pooled && parsedAnthropic) {
        dispatcher.onTokenUpdated(
          token.id,
          pooled.name,
          parsedAnthropic,
          pooled.quotaThreshold,
          pooled.weight,
        );
      }
    }

    return refreshed.accessToken;
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async health(): Promise<HealthResponse> {
    const providers = { ...QgridDispatcher.startupState };

    return {
      status: "ok",
      activeTokens: QgridDispatcher.tokens.size,
      subscriber: QgridDispatcher.subscriber?.status() ?? null,
      // provider 별 라우팅이라 하나만 준비돼도 그 provider 요청은 처리된다.
      ready: Object.values(providers).includes("ready"),
      providers,
    };
  }

  // Models by task with prices and capabilities; `available` means the provider has started and
  // holds an active token, so a request would be routed now.
  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async models(): Promise<ModelCatalog> {
    const withTokens = new Set([...QgridDispatcher.tokens.values()].map((t) => t.provider));

    return buildModelCatalog(
      (provider) =>
        isProviderId(provider) &&
        QgridDispatcher.dispatchers.has(provider) &&
        withTokens.has(provider),
    );
  }
}

export const QgridFrame = new QgridFrameClass();

function convertAnthropicUsage(raw: AnthropicUsageRaw): UsageResponse {
  return {
    provider: "anthropic",
    fiveHour: raw.five_hour
      ? { utilization: raw.five_hour.utilization, resetsAt: raw.five_hour.resets_at }
      : null,
    sevenDay: raw.seven_day
      ? { utilization: raw.seven_day.utilization, resetsAt: raw.seven_day.resets_at }
      : null,
  };
}

async function verifyAntigravityLogin(home: string): Promise<void> {
  const cli = await checkAgyCli({ home });

  if (cli.kind !== "ok") {
    throw new BadRequestException(
      SD("error.detail")(agyCliCheckToError(cli)?.message ?? "agy CLI unavailable"),
    );
  }

  try {
    await probeAgyUsage({ home });
  } catch (e) {
    const message =
      e instanceof AntigravityAuthRequiredError
        ? e.message
        : `agy account verification failed: ${e instanceof Error ? e.message : String(e)}`;

    throw new BadRequestException(SD("error.detail")(message));
  }

  invalidateAntigravityQuota(home);
  // 로그인이 바뀌었을 수 있으니 그 HOME 의 상주 프로세스를 내려 다음 요청이 새로 띄우게 한다.
  QgridDispatcher.antigravityDispatcher?.releaseHome(home);
}

/** 대시보드 로그인은 계정 슬롯만 받는다. antigravity/local 은 운영자 HOME 의 로그인이라 서버에서 직접 한다. */
async function antigravitySlotHome(tokenId: number): Promise<string> {
  const row = await TokenModel.findOne("A", { id: tokenId });
  const credentials = AntigravityCredentials.safeParse(row?.credentials);

  if (!row || row.provider !== ANTIGRAVITY_PROVIDER || !credentials.success) {
    throw new BadRequestException(
      SD("error.detail")(`antigravity token ${tokenId} does not exist`),
    );
  }

  if (credentials.data.authSource !== "agy-home") {
    throw new BadRequestException(
      SD("error.detail")(
        `${row.name} uses the server host's own agy login; sign in with \`agy\` on the host, then reconnect`,
      ),
    );
  }

  return antigravityHomeOrBadRequest(credentials.data);
}

function antigravityHomeOrBadRequest(credentials: AntigravityCredentials): string {
  try {
    return resolveAntigravityHome(credentials);
  } catch (e) {
    throw new BadRequestException(SD("error.detail")(e instanceof Error ? e.message : String(e)));
  }
}

/**
 * 대시보드 로그인(startAntigravityLogin)을 쓸 수 없을 때 서버 터미널에서 돌리는 명령. 컨테이너라면
 * `docker exec -it <container>` 를 앞에 붙인다. 코드 입력 시간 제한이 없고 로그인한 계정을 출력한 뒤 끝난다.
 */
function antigravityLoginCommand(home: string): string {
  return `env HOME=${home} agy acp --login`;
}
