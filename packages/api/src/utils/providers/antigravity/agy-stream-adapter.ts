/**
 * agy `--output-format stream-json` 출력 어댑터.
 *
 * NDJSON 이벤트(1.1.23 실측 fixture: __fixtures__/*.ndjson):
 *  - `init`: conversation_id, init.{model, cwd, agent, tools[], permission_mode}. `init.tools` 는
 *    agent 설정과 무관한 빌드 도구 목록(항상 57개)이라 격리 신호로 쓰지 않는다.
 *  - `step_update`: step_type user_input | agent_response | tool | checkpoint. agent_response 의
 *    text_delta 가 스트리밍 델타다. `tool` 스텝은 도구 호출 시도 — qgrid 요청에서는 격리 위반이다.
 *  - `result`: status(SUCCESS 외는 실패), response(이번 턴 최종 텍스트), error, duration_seconds,
 *    num_turns, usage{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}.
 */
import { z } from "zod";

import { stripFences } from "../anthropic/fence-strip";
import { type ProviderTokenUsageBreakdown } from "../common/provider-dispatcher";
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  jsonNumber,
  jsonString,
} from "../common/provider-types";
import { AGY_AUTH_REQUIRED_MARKER } from "./agy-cli";

export const AGY_SUCCESS_STATUS = "SUCCESS";

// Usage fields are read only when they hold numbers; anything else counts as absent.
const optionalCount = z.number().optional().catch(undefined);

const AgyUsage = z.object({
  input_tokens: optionalCount,
  output_tokens: optionalCount,
  thinking_tokens: optionalCount,
  cache_read_tokens: optionalCount,
  total_tokens: optionalCount,
});

type AgyUsage = z.infer<typeof AgyUsage>;

/**
 * agy usage → qgrid 표준 usage.
 *
 * 실측(멀티턴 fixture 2턴째: input 4381, cache_read 16289, total 4507 = input + output)에서
 * `input_tokens` 와 `cache_read_tokens` 는 서로 배타적인 카테고리다(Anthropic 과 같은 의미).
 * qgrid 표준 inputTokens 는 "전체 입력(cache read 포함)" 이라 둘을 합친다. cache write 는 CLI 가
 * 보고하지 않으므로 0. `output_tokens` 는 thinking 을 포함한다(실측: output 120 / thinking 117).
 */
export function toAgyUsageBreakdown(u: AgyUsage): ProviderTokenUsageBreakdown {
  const input = u.input_tokens ?? 0;
  const cacheRead = u.cache_read_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const totalInput = input + cacheRead;

  return {
    totalTokens: totalInput + output,
    inputTokens: totalInput,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: u.thinking_tokens ?? 0,
  };
}

export interface AgyStreamResult {
  text: string;
  usage: ProviderTokenUsageBreakdown;
  durationMs: number;
  numTurns: number;
  /** result.status 원문. SUCCESS 외(ERROR/CANCELED/INTERRUPTED/INVALID/WAITING/RUNNING)는 isError. */
  status: string;
  errorMessage?: string;
  isError: boolean;
  /** 실패 사유가 quota/rate limit 로 읽히는 경우. dispatcher 가 quota 캐시를 비우고 정직한 quota 오류로 바꾼다. */
  quotaExhausted: boolean;
  conversationId?: string;
}

export interface AgyStreamState {
  conversationId?: string;
  initModel?: string;
  agent?: string;
  permissionMode?: string | null;
}

export type AgyLineOutcome =
  | { type: "none" }
  /** init 이벤트. 세션 러너는 permission_mode 를 검증한 뒤에야 프롬프트를 stdin 에 쓴다. */
  | { type: "init"; permissionMode: string | null }
  | { type: "tool"; toolName: string; stepIndex: number | null }
  | { type: "auth_required" }
  | { type: "result"; result: AgyStreamResult };

const NONE: AgyLineOutcome = { type: "none" };

// 생성 중 quota 소진의 정확한 오류 문구는 실측하지 못했다(주간 한도가 남아 있었다). 보수적으로
// quota/rate limit 계열 문구만 quota 로 분류하고, 나머지는 일반 provider 오류로 둔다.
const QUOTA_EXHAUSTED_RE = /quota|rate[ -]?limit|resource[ _-]?exhausted|usage limit|\b429\b/i;

function asObject(v: JsonValue | undefined): JsonObject | null {
  return isJsonObject(v) ? v : null;
}

function optionalString(value: JsonValue | undefined): string | undefined {
  const text = jsonString(value);

  return text ? text : undefined;
}

/** stdout 한 줄을 처리한다. 델타는 onDelta 로 흘리고, tool 스텝·인증 요구·result 를 outcome 으로 돌려준다. */
export function handleAgyStreamLine(
  line: string,
  onDelta: (text: string) => void,
  state: AgyStreamState,
): AgyLineOutcome {
  const trimmed = line.trim();

  if (!trimmed) return NONE;

  let parsed: JsonValue;

  try {
    // JSON.parse without a reviver yields only JSON values.
    parsed = JSON.parse(trimmed);
  } catch {
    // 미인증 agy 는 JSON 이 아닌 안내문("Authentication required. Please visit the URL...")을 stdout 에
    // 쓰고 로그인을 기다린다. 마커는 비 JSON 진단 줄에서만 본다 — 모델 응답 델타(정상 JSON)에 같은
    // 문구가 들어 있어도 오탐하지 않는다. 그 외 깨진 줄은 건너뛴다.
    if (trimmed.includes(AGY_AUTH_REQUIRED_MARKER)) return { type: "auth_required" };

    return NONE;
  }

  // Every agy stream-json line is an object; other JSON values carry no event.
  const j = asObject(parsed) ?? {};

  if (j.event === "init") {
    const init = asObject(j.init);
    state.conversationId = optionalString(j.conversation_id) ?? state.conversationId;
    state.initModel = optionalString(init?.model);
    state.agent = optionalString(init?.agent);
    state.permissionMode = optionalString(init?.permission_mode) ?? null;

    return { type: "init", permissionMode: state.permissionMode };
  }

  if (j.event === "step_update") {
    const step = asObject(j.step_update);

    if (!step) return NONE;
    state.conversationId = optionalString(step.conversation_id) ?? state.conversationId;

    if (step.step_type === "tool") {
      const toolInfo = asObject(step.tool_info);

      return {
        type: "tool",
        toolName: optionalString(step.tool_name) ?? optionalString(toolInfo?.name) ?? "unknown",
        stepIndex: jsonNumber(step.step_index) ?? null,
      };
    }

    if (step.step_type === "agent_response") {
      const delta = optionalString(step.text_delta);

      if (delta !== undefined) onDelta(delta);
    }

    return NONE;
  }

  if (j.event === "result") {
    const result = asObject(j.result);

    if (!result) return NONE;
    const status = optionalString(result.status) ?? "UNKNOWN";
    const errorMessage = optionalString(result.error);
    const isError = status !== AGY_SUCCESS_STATUS;
    const rawUsage = AgyUsage.catch({}).parse(asObject(result.usage) ?? {});

    return {
      type: "result",
      result: {
        text: stripFences(optionalString(result.response) ?? ""),
        usage: toAgyUsageBreakdown(rawUsage),
        durationMs: Math.round((jsonNumber(result.duration_seconds) ?? 0) * 1000),
        numTurns: jsonNumber(result.num_turns) ?? 0,
        status,
        errorMessage,
        isError,
        quotaExhausted: isError && QUOTA_EXHAUSTED_RE.test(errorMessage ?? ""),
        conversationId: optionalString(result.conversation_id) ?? state.conversationId,
      },
    };
  }

  return NONE;
}
