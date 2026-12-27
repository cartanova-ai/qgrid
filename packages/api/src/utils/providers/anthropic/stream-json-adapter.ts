/**
 * Claude CLI stream-json adapter.
 *
 * Input: qgrid history/input -> Claude JSONL stdin.
 * Output: Claude JSONL stdout -> qgrid deltas + final result metadata.
 *
 * Previous conversation items are flattened into one assistant context line.
 * The only executable user line is the current input. Images of earlier items ride in that line too,
 * labelled `[image N]` as the context text refers to them.
 */

import { z } from "zod";

import {
  type ModelFallback,
  type ProviderTokenUsageBreakdown,
} from "../common/provider-dispatcher";
import {
  isJsonObject,
  type JsonObject,
  jsonNumber,
  jsonString,
  type JsonValue,
  type UserInput,
} from "../common/provider-types";
import { stripFences } from "./fence-strip";

// ── 입력 어댑터 ────────────────────────────────────────────────────

type ClaudeContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
    };

// Claude stream-json 입력 한 줄(JSONL). Envelope fields are added in claude-session.
export interface ClaudeStreamJsonLine {
  type: "user" | "assistant";
  message: {
    role: "user" | "assistant";
    content: Array<ClaudeContentBlock>;
  };
}

// CLI 는 user 줄이 있어야 실행된다. 새 user 입력이 없는 tool 결과 turn 은 이 안내로 잇는다.
const CONTINUE_WITH_RESULTS = "Now continue answering the user's request using these results.";

export function userInputToText(input: Array<UserInput>): string {
  if (input.length === 0) return CONTINUE_WITH_RESULTS;

  return input.flatMap((i) => (i.type === "text" ? [i.text] : [])).join("\n");
}

function textBlock(text: string): Array<ClaudeContentBlock> {
  return [{ type: "text", text }];
}

function imageBlock(url: string): ClaudeContentBlock {
  const [, mediaType, data] = /^data:([^;,]+)(?:;[^;,]*)*;base64,(.*)$/is.exec(url) ?? [];

  if (mediaType === undefined || data === undefined) {
    return { type: "image", source: { type: "url", url } };
  }

  return { type: "image", source: { type: "base64", media_type: mediaType.toLowerCase(), data } };
}

function userInputBlocks(input: Array<UserInput>): Array<ClaudeContentBlock> {
  if (!input.some((part) => part.type === "image")) return textBlock(userInputToText(input));

  return input.flatMap((part) => {
    if (part.type === "image") return [imageBlock(part.url)];

    return part.type === "text" ? textBlock(part.text) : [];
  });
}

// OpenAI Responses item(coldHistory item) 최소 shape.
// extractPromptAndHistory(ai-sdk/utils.ts) 가 만드는 형식:
//   { type:"message", role:"user", content:[{type:"input_text", text}, {type:"input_image", image_url}] }
//   { type:"message", role:"assistant", content:[{type:"output_text", text}] }
//   { type:"function_call", name, arguments, call_id }
//   { type:"function_call_output", call_id, output } (output 은 문자열이거나 user content 와 같은 배열)
type ResponseItem = JsonObject;

function asObject(v: JsonValue | undefined): ResponseItem | null {
  return isJsonObject(v) ? v : null;
}

// 평탄화한 text 와, 그 안에서 `[image N]` 으로 가리키는 N 번째 이미지 URL.
export function flattenColdHistory(coldHistory: Array<JsonValue>) {
  const parts: Array<string> = [];
  const images: Array<string> = [];

  const contentText = (content: JsonValue | undefined): string => {
    if (!Array.isArray(content)) return "";

    return content
      .map((c) => {
        const obj = asObject(c);
        const imageUrl = obj?.type === "input_image" ? jsonString(obj.image_url) : undefined;

        if (imageUrl) return `[image ${images.push(imageUrl)}]`;

        return (obj && jsonString(obj.text)) ?? "";
      })
      .filter(Boolean)
      .join("\n");
  };

  for (const raw of coldHistory) {
    const item = asObject(raw);

    if (!item) continue;

    if (item.type === "message" && item.role === "assistant") {
      parts.push(`Assistant: ${contentText(item.content)}`);
    } else if (item.type === "message" && item.role === "user") {
      parts.push(`User: ${contentText(item.content)}`);
    } else if (item.type === "function_call") {
      const callId = jsonString(item.call_id) ?? "";
      const name = jsonString(item.name) ?? "";
      const args = jsonString(item.arguments) ?? JSON.stringify(item.arguments ?? {});

      parts.push(`Tool call ${callId}: ${name}(${args})`);
    } else if (item.type === "function_call_output") {
      const callId = jsonString(item.call_id) ?? "";

      const output = Array.isArray(item.output)
        ? contentText(item.output)
        : (jsonString(item.output) ?? JSON.stringify(item.output ?? ""));

      parts.push(`Tool result for call ${callId}: ${output}`);
    }
  }

  return { text: parts.join("\n"), images };
}

export function buildStreamJsonInput(opts: {
  coldHistory?: Array<JsonValue>;
  input: Array<UserInput>;
}): Array<ClaudeStreamJsonLine> {
  const lines: Array<ClaudeStreamJsonLine> = [];
  const { text, images } = flattenColdHistory(opts.coldHistory ?? []);

  if (text) {
    lines.push({
      type: "assistant",
      message: {
        role: "assistant",
        content: textBlock(`Prior conversation context:\n${text}`),
      },
    });
  }

  const historyImages = images.flatMap((url, index) => [
    ...textBlock(`[image ${index + 1}]`),
    imageBlock(url),
  ]);

  const blocks = [...historyImages, ...userInputBlocks(opts.input)];
  const hasImage = blocks.some((block) => block.type === "image");

  // API 는 빈 text block 을 400 으로 거부한다. 이미지가 있으면 빼도 보낼 내용이 남는다.
  const content = hasImage
    ? blocks.filter((block) => block.type !== "text" || block.text !== "")
    : blocks;

  lines.push({ type: "user", message: { role: "user", content } });

  return lines;
}

export function serializeStreamJsonInput(lines: Array<ClaudeStreamJsonLine>): string {
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

// ── 출력 어댑터 ────────────────────────────────────────────────────
//
// Claude stdout(JSONL)을 qgrid deltas + final result 로 변환한다.

// Usage fields are read only when they hold numbers; anything else counts as absent.
const optionalCount = z.number().optional().catch(undefined);

const ClaudeUsage = z.object({
  input_tokens: optionalCount,
  output_tokens: optionalCount,
  cache_creation_input_tokens: optionalCount,
  cache_read_input_tokens: optionalCount,
  cache_creation: z
    .object({ ephemeral_5m_input_tokens: optionalCount, ephemeral_1h_input_tokens: optionalCount })
    .optional()
    .catch(undefined),
});

type ClaudeUsage = z.infer<typeof ClaudeUsage>;

export interface ClaudeStreamResult {
  text: string;
  usage: ProviderTokenUsageBreakdown;
  durationMs: number;
  costUsd: number;
  // quota 소진("You've hit ...") 감지. dispatcher 가 QuotaError 로 변환.
  quotaExhausted: boolean;
  // result.is_error / terminal model_error 등. dispatcher 가 에러로 변환.
  isError: boolean;
  // 진단용: CC result 라인의 subtype("success" | "error_max_turns" | ...) 과 terminal_reason.
  // isError 판정 사유를 에러 메시지에 드러내기 위해 보존한다(SON-495).
  subtype?: string;
  terminalReason?: string;
  // 실제 최종 응답을 만든 모델. Fable refusal fallback 때 requested model 과 다르다.
  servedModel?: string;
  stopReason?: string;
  refusal?: {
    category?: string;
    explanation?: string;
  };
  modelFallbacks?: Array<ModelFallback>;
}

export interface ClaudeStreamJsonState {
  structuredOutputText?: string;
  servedModel?: string;
  stopReason?: string;
  refusal?: {
    category?: string;
    explanation?: string;
  };
  modelFallbacks?: Array<ModelFallback>;
  refusalWithoutFallback?: boolean;
}

// Anthropic usage 4 카테고리 → TokenUsageBreakdown.
// Anthropic native usage 는 input/cache_creation/cache_read 를 서로 배타적인 카테고리로 준다.
// 반면 qgrid 내부 표준(TokenUsageBreakdown)과 cost 계산은 inputTokens 를 "전체 입력
// (= non-cache input + cache creation + cache read)" 으로 취급하고 cachedInputTokens/cacheCreationInputTokens
// 를 그중 각 몫으로 다시 표시한다(OpenAI/Codex usage 와 같은 의미). 따라서 여기서 합쳐 표준화한다.
function toUsageBreakdown(u: ClaudeUsage): ProviderTokenUsageBreakdown {
  const input = u.input_tokens ?? 0;
  const cacheCreate = u.cache_creation_input_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const totalInput = input + cacheCreate + cacheRead;
  const cacheCreate5m = u.cache_creation?.ephemeral_5m_input_tokens;
  const cacheCreate1h = u.cache_creation?.ephemeral_1h_input_tokens;

  const usage: ProviderTokenUsageBreakdown = {
    totalTokens: totalInput + output,
    inputTokens: totalInput,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: cacheCreate,
    outputTokens: output,
    reasoningOutputTokens: 0,
  };

  if (cacheCreate5m !== undefined) usage.cacheCreationInputTokens5m = cacheCreate5m;

  if (cacheCreate1h !== undefined) usage.cacheCreationInputTokens1h = cacheCreate1h;

  return usage;
}

function structuredOutputToolUseText(j: ResponseItem): string | undefined {
  const message = asObject(j.message);
  const content = message?.content;

  if (!Array.isArray(content)) return undefined;

  for (const raw of content) {
    const block = asObject(raw);

    if (!block) continue;

    if (
      block.type === "tool_use" &&
      block.name === "StructuredOutput" &&
      block.input !== undefined
    ) {
      return JSON.stringify(block.input);
    }
  }

  return undefined;
}

function canonicalEventModel(model: string): string {
  const withoutProvider = model.startsWith("anthropic/") ? model.slice("anthropic/".length) : model;

  return withoutProvider.replace(/\[1m\]$/, "");
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return jsonString(value) || undefined;
}

function recordFallback(state: ClaudeStreamJsonState | undefined, fallback: ModelFallback): void {
  if (!state) return;

  const normalized: ModelFallback = {
    ...fallback,
    fromModel: canonicalEventModel(fallback.fromModel),
    toModel: canonicalEventModel(fallback.toModel),
  };

  const existing = state.modelFallbacks?.find(
    (item) =>
      item.trigger === normalized.trigger &&
      item.fromModel === normalized.fromModel &&
      item.toModel === normalized.toModel,
  );

  if (existing) {
    existing.category ??= normalized.category;
    existing.explanation ??= normalized.explanation;
  } else {
    (state.modelFallbacks ??= []).push(normalized);
  }

  state.servedModel = normalized.toModel;
  state.refusalWithoutFallback = false;
}

function updateRoutingFromUsage(
  usage: ResponseItem | null,
  state: ClaudeStreamJsonState | undefined,
): void {
  if (!state || !usage || !Array.isArray(usage.iterations)) return;

  let previousModel: string | undefined;

  for (const raw of usage.iterations) {
    const iteration = asObject(raw);

    if (!iteration) continue;
    const model = optionalString(iteration.model);
    const type = optionalString(iteration.type);

    if (!model) continue;
    const canonicalModel = canonicalEventModel(model);

    if (type === "fallback_message" && previousModel) {
      recordFallback(state, {
        trigger: "refusal",
        fromModel: previousModel,
        toModel: canonicalModel,
      });
    }

    previousModel = canonicalModel;
    state.servedModel = canonicalModel;
  }
}

function updateRoutingFromMessage(
  message: ResponseItem | null,
  state: ClaudeStreamJsonState | undefined,
): void {
  if (!state || !message) return;
  const model = optionalString(message.model);
  const canonicalModel = model ? canonicalEventModel(model) : undefined;

  if (canonicalModel) state.servedModel = canonicalModel;
  const stopReason = optionalString(message.stop_reason);

  if (stopReason) {
    state.stopReason = stopReason;

    if (stopReason === "refusal") state.refusalWithoutFallback = true;
    else if (state.modelFallbacks?.some((fallback) => fallback.toModel === canonicalModel)) {
      state.refusalWithoutFallback = false;
    }
  }

  const stopDetails = asObject(message.stop_details);

  if (stopDetails?.type === "refusal" || stopReason === "refusal") {
    state.refusal = {
      category: optionalString(stopDetails?.category),
      explanation: optionalString(stopDetails?.explanation),
    };
  }

  updateRoutingFromUsage(asObject(message.usage), state);
}

// Processes one Claude stdout JSONL line. Returns final result on result event.
export function handleStreamJsonLine(
  line: string,
  onDelta: (text: string) => void,
  opts?: { structuredOutput?: boolean; state?: ClaudeStreamJsonState },
): ClaudeStreamResult | null {
  const structuredOutput = opts?.structuredOutput ?? false;
  const state = opts?.state;
  const trimmed = line.trim();

  if (!trimmed) return null;

  let parsed: JsonValue;

  try {
    // JSON.parse without a reviver yields only JSON values.
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  // Every Claude stream-json line is an object; other JSON values carry no event.
  const j = asObject(parsed) ?? {};

  if (j.type === "stream_event") {
    const event = asObject(j.event);

    if (event?.type === "message_start") {
      updateRoutingFromMessage(asObject(event.message), state);
    } else if (event?.type === "message_delta") {
      const delta = asObject(event.delta);
      const stopReason = optionalString(delta?.stop_reason);

      if (state && stopReason) {
        state.stopReason = stopReason;

        if (stopReason === "refusal") state.refusalWithoutFallback = true;
      }
    }

    if (event && event.type === "content_block_delta") {
      const delta = asObject(event.delta);

      if (delta) {
        if (structuredOutput) {
          const partialJson = jsonString(delta.partial_json);

          if (delta.type === "input_json_delta" && partialJson !== undefined) onDelta(partialJson);
        } else {
          const deltaText = jsonString(delta.text);

          if (delta.type === "text_delta" && deltaText !== undefined) onDelta(deltaText);
        }
      }
    }

    return null;
  }

  if (j.type === "system") {
    const subtype = optionalString(j.subtype);

    if (subtype === "model_refusal_fallback") {
      const fromModel = optionalString(j.originalModel) ?? optionalString(j.original_model);
      const toModel = optionalString(j.fallbackModel) ?? optionalString(j.fallback_model);

      if (fromModel && toModel) {
        recordFallback(state, {
          trigger: "refusal",
          fromModel,
          toModel,
          category:
            optionalString(j.apiRefusalCategory) ??
            optionalString(j.api_refusal_category) ??
            optionalString(j.refusalCategory) ??
            optionalString(j.refusal_category),
          explanation:
            optionalString(j.apiRefusalExplanation) ??
            optionalString(j.api_refusal_explanation) ??
            optionalString(j.refusalExplanation) ??
            optionalString(j.refusal_explanation),
        });
      }
    } else if (subtype === "model_refusal_no_fallback" && state) {
      const originalModel = optionalString(j.originalModel) ?? optionalString(j.original_model);

      if (originalModel) state.servedModel = canonicalEventModel(originalModel);
      state.stopReason = "refusal";
      state.refusalWithoutFallback = true;
      state.refusal = {
        category:
          optionalString(j.apiRefusalCategory) ??
          optionalString(j.api_refusal_category) ??
          optionalString(j.refusalCategory) ??
          optionalString(j.refusal_category),
        explanation:
          optionalString(j.apiRefusalExplanation) ??
          optionalString(j.api_refusal_explanation) ??
          optionalString(j.refusalExplanation) ??
          optionalString(j.refusal_explanation),
      };
    }

    return null;
  }

  if (j.type === "assistant") {
    updateRoutingFromMessage(asObject(j.message), state);

    if (structuredOutput && state && state.structuredOutputText === undefined) {
      const text = structuredOutputToolUseText(j);

      if (text !== undefined) state.structuredOutputText = text;
    }

    return null;
  }

  if (j.type === "result") {
    const subtype = jsonString(j.subtype);
    const terminalReason = jsonString(j.terminal_reason);

    const resultSucceeded =
      j.is_error !== true &&
      terminalReason !== "model_error" &&
      (subtype === undefined || subtype === "success");

    let text: string;
    const preservedStructuredOutput = structuredOutput ? state?.structuredOutputText : undefined;

    // Claude Code는 StructuredOutput 스키마 검증 실패 후 내부 재시도를 할 수 있다. assistant
    // 이벤트의 첫 tool input은 거절된 시도일 수 있으므로, 성공 result가 제공한 최종 검증값을
    // 우선한다. 첫 입력 보존값은 max_turns/retry 초과처럼 성공 result가 없는 진단 경로용이다.
    if (structuredOutput && resultSucceeded && j.structured_output !== undefined) {
      text = JSON.stringify(j.structured_output);
    } else if (preservedStructuredOutput !== undefined) {
      text = preservedStructuredOutput;
    } else if (j.structured_output !== undefined) {
      text = JSON.stringify(j.structured_output);
    } else {
      text = stripFences(jsonString(j.result) ?? "");
    }

    const rawUsage = asObject(j.usage) ?? {};
    updateRoutingFromUsage(rawUsage, state);
    const resultModel = optionalString(j.model);

    if (state && resultModel && !state.servedModel) {
      state.servedModel = canonicalEventModel(resultModel);
    }

    const resultStopReason = optionalString(j.stop_reason);

    if (state && resultStopReason) {
      state.stopReason = resultStopReason;

      if (resultStopReason === "refusal") state.refusalWithoutFallback = true;
    }

    const usage = toUsageBreakdown(ClaudeUsage.parse(rawUsage));
    const quotaExhausted = text.startsWith("You've hit");

    // SON-495: 비정상 종료(error_max_structured_output_retries 등)는 정직하게 에러로 처리한다.
    // CC structured output 은 constrained decoding 이 아니라 "tool input 생성 후 사후 AJV 검증"이라
    // 모델이 가끔 placeholder($PARAMETER_NAME)·거부("just kidding")·필드 누락(advance) 같은 발작/
    // 불완전 출력을 낸다. 이를 "거의 맞았으니 살리자"고 흘리면 클라이언트 검증에서 깨지거나(필드 누락)
    // 쓰레기가 새어 나간다(실측 11674/11675). 알려진 best practice(refusal/degenerate output 은 살리지
    // 말고 graceful error)대로, subtype != success 는 그대로 에러로 둔다. 클라이언트가 그 턴을 실패로
    // 다루게 한다(스트림이라 자동 재시도 없음 — 시간 2배 방지).
    const isError =
      j.is_error === true ||
      j.terminal_reason === "model_error" ||
      (subtype !== undefined && subtype !== "success") ||
      state?.refusalWithoutFallback === true;

    return {
      text,
      usage,
      durationMs: jsonNumber(j.duration_ms) ?? 0,
      costUsd: jsonNumber(j.total_cost_usd) ?? 0,
      quotaExhausted,
      isError,
      subtype,
      terminalReason,
      servedModel: state?.servedModel,
      stopReason: state?.stopReason,
      refusal: state?.refusal,
      modelFallbacks: state?.modelFallbacks,
    };
  }

  return null;
}
