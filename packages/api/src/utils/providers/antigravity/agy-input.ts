/**
 * agy 입력 어댑터 — qgrid history/input → 단일 user 메시지.
 *
 * agy 는 `--input-format stream-json` 으로 stdin 에서 `{"event":"user","message":{"content":...}}`
 * 한 줄을 읽어 한 턴을 실행한다(EOF 후 종료, 실측). `-p <prompt>` 는 argv 한계(Linux 128KB)에
 * 걸리므로 쓰지 않는다. role 분리 재생 채널은 없어 Anthropic cold-history 어댑터와 같은 규칙으로
 * 이전 대화를 텍스트로 평탄화하고, 현재 입력을 그 뒤에 붙인다. 시스템 프롬프트는 여기 섞지 않는다
 * (agent 정의 파일로 전달 — agy-session.ts).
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

/** stream-json 입력 한 줄(JSONL). content 는 text 만 지원된다(다른 블록 타입은 agy 가 세션을 끝낸다). */
export function serializeAgyUserMessage(content: string): string {
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}
