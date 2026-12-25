import { getLogger } from "@logtape/logtape";
import { z } from "zod";

import { type GenerateProgress } from "../../utils/providers/common/provider-dispatcher";
import { formatErrorMessage } from "../request-log/format-error-message";
import { RequestLogModel, type RunProgressUpdate } from "../request-log/request-log.model";
import {
  estimateImageGenerationCostMicroUsd,
  imageGenerationCostMethod,
} from "./qgrid-image-generation";
import {
  buildImageGenerationToolSteps,
  extractInputImagesForToolArgs,
  formatResponseForLog,
  getImageParts,
} from "./qgrid-response-format";
import { type QgridRunContext, type QueryInput, type QueryOutput } from "./qgrid.types";
import { composeSystemWithSchemaContract, isColdSpawnModel } from "./schema-prompt";

export { formatErrorMessage };

const logger = getLogger(["qgrid", "run-lifecycle"]);
const STALE_RUN_THRESHOLD_MS = 30 * 60 * 1000;

// Live voice sessions expire two hours after creation and their watcher gives up five minutes
// later (OPENAI_LIVE_WATCH_LIMIT_MS); a live run still running after this lost its server.
const STALE_LIVE_RUN_THRESHOLD_MS = (2 * 60 + 15) * 60 * 1000;

const STALE_CLEANUP_INTERVAL_MS = 60 * 1000;
let staleCleanupInFlight: Promise<void> | undefined;
let lastStaleCleanupStartedAt = 0;
let staleCleanupTimer: ReturnType<typeof setInterval> | undefined;

export function startStaleRunCleanup(): void {
  if (staleCleanupTimer) return;
  staleCleanupTimer = setInterval(() => {
    triggerStaleRunCleanup();
  }, STALE_CLEANUP_INTERVAL_MS);
  staleCleanupTimer.unref?.();
}

export function stopStaleRunCleanup(): void {
  if (!staleCleanupTimer) return;
  clearInterval(staleCleanupTimer);
  staleCleanupTimer = undefined;
}

function withProviderPrefix(
  routeModel: string | undefined,
  model: string | undefined,
): string | undefined {
  if (!model) return undefined;

  if (model.includes("/")) return model;
  const slash = routeModel?.indexOf("/") ?? -1;
  const provider = slash > 0 ? routeModel?.slice(0, slash) : undefined;

  return provider ? `${provider}/${model}` : model;
}

/**
 * history는 원본 그대로 저장하기보다는, run 분석에 필요한 user/assistant 정보만 필터링해서 저장
 */
// Kept items are stored as sent; only the type/role that select them are decoded.
const StoredHistoryMessage = z.looseObject({
  type: z.literal("message"),
  role: z.enum(["user", "assistant"]),
});

type StoredHistoryMessage = z.infer<typeof StoredHistoryMessage>;

// Images in history were stored with the run that sent or generated them, and nothing reads them
// back from here: keep only their length. Base64 has no quotes or escapes, so a match is exactly one
// JSON string value.
const DATA_URL_STRING = /"data:[^",;\\]*;base64,[A-Za-z0-9+/=]*"/g;

export function maskDataUrls(rawHistory: string): string {
  if (!rawHistory.includes('"data:')) return rawHistory;

  return rawHistory.replace(DATA_URL_STRING, (match) => `"[data-url ${match.length - 2} chars]"`);
}

function filterHistoryForStorage(
  rawHistory: string | undefined,
): StoredHistoryMessage[] | undefined {
  if (!rawHistory) return undefined;

  try {
    const items = z.array(z.unknown()).parse(JSON.parse(maskDataUrls(rawHistory)));

    const filtered = items.flatMap((item) => {
      const message = StoredHistoryMessage.safeParse(item);

      return message.success ? [message.data] : [];
    });

    return filtered.length > 0 ? filtered : undefined;
  } catch {
    return undefined;
  }
}

function isParseableJson(text: string): boolean {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
}

export type RunLifecycleResult = {
  runContext?: QgridRunContext;
};

/**
 * logger-enabled query/stream 응답 전후에 호출.
 *
 * 1) beforeQuery: run 생성/계속 + tool result 완료 + stale tool-wait cleanup
 * 2) afterQuery: generate step + tool-call step + 매 turn 마감. tool-calls turn 뒤에 결과가 오면
 *    beforeQuery가 같은 run을 다시 연다.
 */
export async function beforeQuery(args: QueryInput): Promise<{
  requestLogId: number;
  stepIndex: number;
}> {
  let requestLogId: number;
  let stepIndex = 0;

  // requestLogId 가 있을 때만 기존 run 연장. threadCoord 만 있는 conv 는 새 run 으로 시작.
  // continuation 은 createRun 을 건너뛰므로 run 의 tools 는 첫 스텝 장착분으로 고정된다 —
  // AI SDK prepareStep/activeTools 로 스텝마다 툴셋이 바뀌어도 로그에는 반영되지 않는다.
  if (args.runContext?.requestLogId !== undefined) {
    requestLogId = args.runContext.requestLogId;
    // cleanup과 같은 DB advisory lock을 잡고 tool 결과 반영 + 다음 step 예약을 한
    // transaction에서 처리한다. 여러 qgrid 프로세스 사이에서도 stale expiry가
    // 도착 중인 follow-up을 error로 덮어쓰지 못한다.
    stepIndex = await RequestLogModel.continueToolRun(requestLogId, args.toolResults ?? []);
    triggerStaleRunCleanup();
  } else {
    triggerStaleRunCleanup();
    const inputImages = extractInputImagesForToolArgs(args);
    requestLogId = await RequestLogModel.createRun({
      user_prompt: args.prompt,
      system_prompt: isColdSpawnModel(args.model)
        ? composeSystemWithSchemaContract(args.system, args)
        : args.system,
      requested_model_name: args.model,
      effort: args.thinking === false ? undefined : args.effort,
      thinking: args.thinking,
      service_tier: args.model?.startsWith("openai/") ? args.serviceTier : undefined,
      project_name: args.projectName,
      history: filterHistoryForStorage(args.history),
      input_images: inputImages.length > 0 ? inputImages : undefined,
      tools: args.tools?.length ? args.tools : undefined,
      is_image_generation: args.imageGeneration === "auto" ? false : args.imageGeneration,
      json_schema: args.jsonSchema ?? null,
    });
  }

  return { requestLogId, stepIndex };
}

/**
 * Returns a dispatcher progress callback that writes the token, serving model, and TTFT onto the
 * running parent row as they become known. Coalesces rapid back-to-back updates while a write is
 * in flight so bursts flush in order with fewer DB round trips.
 */
export function runProgressRecorder(
  requestLogId: number,
  stepIndex: number,
  args: QueryInput,
): (progress: GenerateProgress) => void {
  let queued: RunProgressUpdate | null = null;
  let flushing = false;

  const flush = async (): Promise<void> => {
    flushing = true;

    try {
      while (queued !== null) {
        const batch = queued;
        queued = null;

        try {
          await RequestLogModel.recordRunProgress(requestLogId, batch);
        } catch (e) {
          logger.warn(`run progress update failed for ${requestLogId}: ${formatErrorMessage(e)}`);
        }
      }
    } finally {
      flushing = false;
    }
  };

  return (progress) => {
    const update: RunProgressUpdate = {};

    if (progress.tokenName) update.token_name = progress.tokenName;

    const modelName = withProviderPrefix(args.model, progress.model);

    if (modelName) update.model_name = modelName;

    // The run's TTFT is its first generate step's; a continued tool run keeps the stored value.
    if (progress.ttftMs !== undefined && stepIndex === 0) update.ttft_ms = progress.ttftMs;

    if (Object.keys(update).length === 0) return;

    queued = queued ? { ...queued, ...update } : update;

    if (!flushing) void flush();
  };
}

async function appendGenerateStep(
  requestLogId: number,
  stepIndex: number,
  args: QueryInput,
  result: QueryOutput,
) {
  // provider가 canonical model을 돌려줘도 요청 route 자체([1m] 등)는 보존한다.
  const requestedModelName = withProviderPrefix(
    args.model,
    args.model ?? result.requestedModel ?? result.model,
  );

  const servedModelName = withProviderPrefix(args.model, result.model);

  // generate step 기록
  await RequestLogModel.appendStep(requestLogId, {
    step_index: stepIndex,
    type: "generate",
    model_name: servedModelName,
    requested_model_name: requestedModelName,
    fallback_count: result.modelFallbacks?.length ?? 0,
    input_tokens: result.usage.input_tokens,
    output_tokens: result.usage.output_tokens,
    cache_read_tokens: result.usage.cache_read_input_tokens,
    cache_creation_tokens: result.usage.cache_creation_input_tokens,
    cache_creation_5m_tokens: result.usage.cache_creation_5m_input_tokens,
    cache_creation_1h_tokens: result.usage.cache_creation_1h_input_tokens,
    cost_usd: Math.round(result.costUsd * 1_000_000),
    cost_source: result.costSource,
    duration_ms: result.durationMs,
    ttft_ms: result.ttftMs,
    finish_reason: result.finishReason,
  });

  return { requestedModelName, servedModelName };
}

export async function afterQuery(
  requestLogId: number,
  stepIndex: number,
  args: QueryInput,
  result: QueryOutput,
): Promise<RunLifecycleResult> {
  const { requestedModelName, servedModelName } = await appendGenerateStep(
    requestLogId,
    stepIndex,
    args,
    result,
  );

  const imageParts = getImageParts(result);

  // Grok reports one provider cost for the turn that already includes its image tool calls.
  const imageCostIncluded = args.model?.startsWith("grok/") === true && imageParts.length > 0;

  const imageCostMicroUsd = imageCostIncluded
    ? 0
    : estimateImageGenerationCostMicroUsd(result, args.imageGenerationOptions);

  const callsTools = result.finishReason === "tool-calls";

  // The next turn's response replaces a tool-calls turn's, so only there do steps keep image bytes.
  const imageSteps = buildImageGenerationToolSteps(args, imageParts, stepIndex, !callsTools);

  const toolCalls = callsTools
    ? result.content.flatMap((part) => (part.type === "tool-call" ? [part] : []))
    : [];

  const extraSteps = [
    ...imageSteps,
    ...toolCalls.map((tc, i) => ({
      step_index: stepIndex,
      type: "tool_call" as const,
      tool_call_index: imageParts.length + i,
      tool_call_id: tc.toolCallId,
      tool_name: tc.toolName,
      tool_args: tc.input,
    })),
  ];

  if (extraSteps.length > 1 && RequestLogModel.appendSteps) {
    await RequestLogModel.appendSteps(requestLogId, extraSteps);
  } else {
    for (const step of extraSteps) {
      await RequestLogModel.appendStep(requestLogId, step);
    }
  }

  // tool-calls turn도 바로 마감한다. 후속 요청 없이 끝나는 호출자가 있어, 결과를 기다리면 완료된
  // run이 stale error로 남는다. 합계는 매번 전체 step에서 다시 구하므로 중복되지 않는다.
  const agg = await RequestLogModel.aggregateStepUsage(requestLogId);

  const responseText = formatResponseForLog(
    callsTools
      ? { ...result, content: result.content.filter((part) => part.type !== "image") }
      : result,
  );

  const finishParams: Parameters<typeof RequestLogModel.finishRun>[1] = {
    status: "succeeded",
    response: responseText,
    // structured 요청만 판정한다. deti 배치의 broken JSON 류를 목록에서 바로
    // 구별하기 위한 기록이며, 비structured 요청은 null 로 남는다.
    // tool-calls turn에는 아직 최종 답변이 없다.
    response_json_ok: args.jsonSchema && !callsTools ? isParseableJson(responseText) : null,
    token_name: result.tokenName,
    input_tokens: agg.input_tokens,
    output_tokens: agg.output_tokens,
    cache_read_tokens: agg.cache_read_tokens,
    cache_creation_tokens: agg.cache_creation_tokens,
    cache_creation_5m_tokens: agg.cache_creation_5m_tokens,
    cache_creation_1h_tokens: agg.cache_creation_1h_tokens,
    duration_ms: agg.duration_ms,
    // multi-step run 부모의 모델은 마지막으로 끝난 turn을 서빙한 모델이다.
    requested_model_name: requestedModelName,
    model_name: servedModelName,
    fallback_count: agg.fallback_count,
    service_tier: args.model?.startsWith("openai/") ? (args.serviceTier ?? null) : null,
    cost_usd: agg.cost_usd,
    cost_source: agg.cost_source,
  };

  // A continued turn without images keeps the image cost an earlier turn recorded.
  if (imageParts.length > 0 || stepIndex === 0) {
    finishParams.image_cost_usd = imageCostMicroUsd;
    finishParams.image_cost_method = imageCostIncluded
      ? "included:grok-provider-cost"
      : imageCostMicroUsd !== null
        ? imageGenerationCostMethod(args.imageGenerationOptions, result)
        : null;
  }

  if (stepIndex > 0) {
    finishParams.history = filterHistoryForStorage(args.history);
  }

  if (agg.first_ttft_ms !== undefined) {
    finishParams.ttft_ms = agg.first_ttft_ms ?? 0;
  }

  if (imageParts.length > 0) finishParams.is_image_generation = true;
  await RequestLogModel.finishRun(requestLogId, finishParams);

  return callsTools ? { runContext: { requestLogId } } : {};
}

export async function finishRunWithError(
  requestLogId: number,
  cause: unknown,
  args?: QueryInput,
  completedStep?: { stepIndex: number; result: QueryOutput },
): Promise<void> {
  await finishTerminalRun(requestLogId, "error", formatErrorMessage(cause), args, completedStep);
}

export async function finishRunAborted(
  requestLogId: number,
  args?: QueryInput,
  completedStep?: { stepIndex: number; result: QueryOutput },
): Promise<void> {
  await finishTerminalRun(requestLogId, "aborted", "client disconnected", args, completedStep);
}

async function finishTerminalRun(
  requestLogId: number,
  status: "error" | "aborted",
  errorMessage: string,
  args?: QueryInput,
  completedStep?: { stepIndex: number; result: QueryOutput },
): Promise<void> {
  try {
    if (completedStep && args) {
      try {
        await appendGenerateStep(requestLogId, completedStep.stepIndex, args, completedStep.result);
      } catch (e) {
        logger.error(
          `appendGenerateStep failed while finishing ${status}: ${formatErrorMessage(e)}`,
        );
      }
    }

    let aggregate: Awaited<ReturnType<typeof RequestLogModel.aggregateStepUsage>> | undefined;

    try {
      aggregate = await RequestLogModel.aggregateStepUsage(requestLogId);
    } catch (e) {
      logger.error(`aggregateStepUsage failed while finishing ${status}: ${formatErrorMessage(e)}`);
    }

    const finishParams: Parameters<typeof RequestLogModel.finishRun>[1] = {
      status,
      error_message: errorMessage,
      history: args ? filterHistoryForStorage(args.history) : undefined,
    };

    if (completedStep) {
      finishParams.token_name = completedStep.result.tokenName;

      finishParams.requested_model_name = withProviderPrefix(
        args?.model,
        args?.model ?? completedStep.result.requestedModel ?? completedStep.result.model,
      );

      finishParams.model_name = withProviderPrefix(args?.model, completedStep.result.model);
    }

    if (aggregate) {
      finishParams.input_tokens = aggregate.input_tokens;
      finishParams.output_tokens = aggregate.output_tokens;
      finishParams.cache_read_tokens = aggregate.cache_read_tokens;
      finishParams.cache_creation_tokens = aggregate.cache_creation_tokens;
      finishParams.cache_creation_5m_tokens = aggregate.cache_creation_5m_tokens;
      finishParams.cache_creation_1h_tokens = aggregate.cache_creation_1h_tokens;
      finishParams.duration_ms = aggregate.duration_ms;
      finishParams.fallback_count = aggregate.fallback_count;
      finishParams.cost_usd = aggregate.cost_usd;
      finishParams.cost_source = aggregate.cost_source;

      if (!finishParams.model_name && aggregate.last_model_name) {
        finishParams.model_name = aggregate.last_model_name;
      }
    }

    await RequestLogModel.finishRun(requestLogId, finishParams);
  } catch (e) {
    logger.error(`finishTerminalRun(${status}) failed: ${formatErrorMessage(e)}`);
  }
}

function triggerStaleRunCleanup(): void {
  if (staleCleanupInFlight) return;

  const now = Date.now();

  if (now - lastStaleCleanupStartedAt < STALE_CLEANUP_INTERVAL_MS) return;
  lastStaleCleanupStartedAt = now;

  const cleanup = performStaleRunCleanup().finally(() => {
    if (staleCleanupInFlight === cleanup) staleCleanupInFlight = undefined;
  });

  staleCleanupInFlight = cleanup;
}

async function performStaleRunCleanup(): Promise<void> {
  try {
    const errorMessage = "tool-call run: no follow-up within 30 minutes";

    const staleIds = await RequestLogModel.expireStaleToolWaitingRuns(
      STALE_RUN_THRESHOLD_MS,
      errorMessage,
    );

    const liveCount = await RequestLogModel.expireStaleLiveRuns(
      new Date(Date.now() - STALE_LIVE_RUN_THRESHOLD_MS),
      "live session or transcription stream: the server stopped before it ended",
    );

    const cleanedCount = staleIds.length + liveCount;

    if (cleanedCount > 0) {
      logger.info(`cleaned up ${cleanedCount} stale running request logs`);
    }
  } catch (e) {
    logger.error(`stale cleanup failed: ${formatErrorMessage(e)}`);
  }
}
