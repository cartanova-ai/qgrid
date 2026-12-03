/**
 * agy 입력 어댑터 — qgrid history/input → 단일 user 메시지.
 *
 * ACP `session/prompt` 에 텍스트 블록 하나로 보낸다. role 분리 재생 채널은 없어 Anthropic cold-history
 * 어댑터와 같은 규칙으로 이전 대화를 텍스트로 평탄화하고, 현재 입력을 그 뒤에 붙인다. 시스템 프롬프트는
 * 여기 섞지 않는다(세션 `_meta` 로 전달 — agy-acp.ts).
 */
import { flattenColdHistory, userInputToText } from "../anthropic/stream-json-adapter";
import { type JsonValue, type UserInput } from "../common/provider-types";

export const AGY_HISTORY_HEADER = "Prior conversation context:";
export const AGY_CURRENT_HEADER = "Current user message:";

export function buildAgyUserMessage(opts: {
  coldHistory?: Array<JsonValue>;
  input: Array<UserInput>;
}): string {
  const current = userInputToText(opts.input);

  const flattened =
    opts.coldHistory && opts.coldHistory.length > 0 ? flattenColdHistory(opts.coldHistory) : "";

  if (!flattened) return current;

  return `${AGY_HISTORY_HEADER}\n${flattened}\n\n${AGY_CURRENT_HEADER}\n${current}`;
}
