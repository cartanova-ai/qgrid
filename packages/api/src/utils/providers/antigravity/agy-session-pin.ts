/**
 * agy-session-pin — 같은 대화의 다음 턴을 같은 ACP 세션에 잇기 위한 세션 기록과 이어 쓰기 판정.
 *
 * Gemini 캐시는 세션(대화)에 묶여, 새 세션에 history 를 다시 재생하면 매 턴 캐시가 0 이다. 그래서 깨끗하게
 * 끝난 턴의 세션을 그 HOME 의 연결에 남겨 두고, 다음 요청의 history 가 그 세션이 본 대화를 정확히 이어 갈 때만
 * 새 입력만 보낸다. 조금이라도 어긋나면 그 세션을 닫고 새 세션에 전체 history 를 재생한다. 고정은 최적화일
 * 뿐이고 정확성은 재생 경로가 보장한다.
 */
import { createHash, type Hash } from "node:crypto";

import { z } from "zod";

import { stripFences } from "../anthropic/fence-strip";
import {
  type JsonObject,
  type JsonValue,
  isJsonObject,
  jsonString,
} from "../common/provider-types";

// 측정(agy 1.5.22): 60초 쉰 세션은 캐시가 맞고 300초 쉰 세션은 안 맞는다. 만료된 세션도 새 세션 재생과 비용이
// 같으므로 TTL 은 메모리만 묶는다(열린 세션 하나 약 2MB).
export const PINNED_IDLE_TTL_MS = 10 * 60_000;
export const MAX_PINNED_PER_CONNECTION = 64;

// 측정(agy 1.5.22): 대화 `.db` 의 mtime 은 첫 턴 뒤로 바뀌지 않고 `agy conversations list` 는 열린 세션도 idle 로
// 본다. 1시간 기준 정리(agy-housekeeping.ts)가 쓰는 중인 세션을 지우지 않도록 수명을 그보다 짧게 끊는다.
export const PINNED_MAX_AGE_MS = 45 * 60_000;

/** 깨끗한 턴 뒤 남겨 둔 세션. 프로세스가 죽으면 세션과 함께 사라진다. */
export interface PinnedSession {
  readonly sessionId: string;
  readonly model: string;
  readonly effort: string;
  /** `session/new` 의 `_meta` 로 실제 보낸 system 의 해시. */
  readonly systemDigest: string;
  /** 세션이 본 history 는 마지막 턴이 받은 history 전체다. 그 길이와 해시. */
  readonly historyLength: number;
  readonly historyDigest: string;
  /** 마지막 턴 입력이 user 메시지였으면 그 텍스트. tool 결과였으면 이미 history 에 있어 null. */
  readonly lastUserText: string | null;
  /** 마지막 턴의 원문 응답(펜스 제거 전). */
  readonly lastReply: string;
  /** 이 세션이 실행한 턴 수. 발급 좌표의 epoch 가 된다. */
  readonly turns: number;
  /** 세션을 연 시각(ms). */
  readonly createdAt: number;
}

export interface PinnedTurn {
  model: string;
  effort: string;
  systemDigest: string;
  history: ReadonlyArray<JsonValue>;
  /** 이번 입력이 tool 결과이고 클라이언트가 그것을 history 에도 function_call_output 으로 붙였다. */
  inputInHistory: boolean;
}

export type ResumeRejection =
  | "model_changed"
  | "system_changed"
  | "no_new_turn"
  | "history_changed"
  | "input_changed"
  | "reply_changed"
  | "unexpected_items";

/**
 * 연결 하나의 쉬고 있는 세션들. 맵 삽입 순서가 마지막 사용 순서다. 빌리면(`take`) 맵에서 빠지므로 같은 세션을
 * 동시에 쓰려는 요청은 찾지 못하고 새 세션으로 간다(측정: 진행 중인 세션에 두 번째 prompt 를 보내면 첫 턴이
 * 깨진다).
 */
export class PinnedSessions {
  private readonly idle = new Map<string, { session: PinnedSession; idleSince: number }>();

  constructor(private readonly closeSession: (sessionId: string) => void) {}

  take(sessionId: string): PinnedSession | undefined {
    this.sweep();
    const entry = this.idle.get(sessionId);

    if (!entry) return undefined;
    this.idle.delete(sessionId);

    return entry.session;
  }

  has(sessionId: string): boolean {
    this.sweep();

    return this.idle.has(sessionId);
  }

  put(session: PinnedSession): void {
    this.idle.delete(session.sessionId);

    if (Date.now() - session.createdAt >= PINNED_MAX_AGE_MS) {
      this.closeSession(session.sessionId);

      return;
    }

    this.idle.set(session.sessionId, { session, idleSince: Date.now() });

    for (const sessionId of this.idle.keys()) {
      if (this.idle.size <= MAX_PINNED_PER_CONNECTION) break;
      this.evict(sessionId);
    }
  }

  /** 삽입 순서가 쉬기 시작한 순서라 처음 만난 살아 있는 세션에서 멈춘다. */
  sweep(): void {
    const now = Date.now();

    for (const [sessionId, entry] of this.idle) {
      if (now - entry.idleSince < PINNED_IDLE_TTL_MS) break;
      this.evict(sessionId);
    }

    for (const [sessionId, entry] of this.idle) {
      if (now - entry.session.createdAt >= PINNED_MAX_AGE_MS) this.evict(sessionId);
    }
  }

  /** 프로세스가 죽어 세션도 사라졌다. 닫을 대상이 없으므로 기록만 버린다. */
  clear(): void {
    this.idle.clear();
  }

  private evict(sessionId: string): void {
    this.idle.delete(sessionId);
    this.closeSession(sessionId);
  }
}

export type ResumeCheckResult =
  | { rejection: ResumeRejection }
  | { rejection: null; historyDigest: string };

/**
 * 이 세션에 새 입력만 보내도 되는지 판정하고, 이어 쓸 수 있으면 prefix 해시를 이어 계산한 전체 history
 * 해시를 함께 돌려준다.
 *
 * history 는 세션이 본 prefix(길이·해시 동일) 뒤에 정확히 다음만 붙어야 한다.
 *  1. 마지막 입력이 user 메시지였으면 그 메시지(텍스트 동일).
 *  2. 마지막 응답. 텍스트 응답은 assistant 메시지 하나(원문·펜스 제거본·envelope answer 중 하나와 동일),
 *     tool_call envelope 은 같은 이름·순서의 function_call 들.
 *  3. (2 가 function_call 이고 이번 입력이 tool 결과면) 그 call_id 들의 function_call_output 들. 클라이언트가
 *     history 에도 붙인 이번 입력이다. 입력에 실리지 않은 결과가 history 에만 있으면 세션이 그 결과를 못 보므로
 *     거절한다.
 * 재시도(새 항목 없음), 재생성(응답이 다름), history 편집·잘라내기(prefix 불일치)는 모두 거절된다.
 */
export function checkResume(session: PinnedSession, turn: PinnedTurn): ResumeCheckResult {
  if (session.model !== turn.model || session.effort !== turn.effort) {
    return { rejection: "model_changed" };
  }

  if (session.systemDigest !== turn.systemDigest) return { rejection: "system_changed" };

  if (turn.history.length <= session.historyLength) return { rejection: "no_new_turn" };

  const hash = createHash("sha256");
  updateHistoryHash(hash, turn.history, 0, session.historyLength);

  if (hash.copy().digest("hex") !== session.historyDigest) {
    return { rejection: "history_changed" };
  }

  let next = session.historyLength;
  const end = turn.history.length;

  if (session.lastUserText !== null) {
    const echo = asObject(turn.history[next++]);

    if (!isMessage(echo, "user") || itemText(echo) !== session.lastUserText.trim()) {
      return { rejection: "input_changed" };
    }
  }

  const reply = clientReply(session.lastReply);

  if (reply.kind === "text") {
    const item = asObject(turn.history[next++]);

    if (!isMessage(item, "assistant") || !reply.texts.has(itemText(item))) {
      return { rejection: "reply_changed" };
    }
  } else {
    const callIds = new Set<string>();

    for (const toolName of reply.toolNames) {
      const item = asObject(turn.history[next++]);

      if (item?.type !== "function_call" || jsonString(item.name) !== toolName) {
        return { rejection: "reply_changed" };
      }

      callIds.add(jsonString(item.call_id) ?? "");
    }

    while (turn.inputInHistory && next < end) {
      const item = asObject(turn.history[next]);

      if (item?.type !== "function_call_output") break;

      if (!callIds.has(jsonString(item.call_id) ?? "")) return { rejection: "unexpected_items" };
      next++;
    }
  }

  if (next !== end) return { rejection: "unexpected_items" };

  // 이미 검증한 prefix 해시 상태를 이어 tail 만 추가로 해시한다(전체 history 재해시 없음).
  updateHistoryHash(hash, turn.history, session.historyLength, end);

  return { rejection: null, historyDigest: hash.digest("hex") };
}

export function resumeRejection(session: PinnedSession, turn: PinnedTurn): ResumeRejection | null {
  return checkResume(session, turn).rejection;
}

export function digestSystem(system: string): string {
  return sha256(system);
}

export function digestHistory(history: ReadonlyArray<JsonValue>): string {
  const hash = createHash("sha256");
  updateHistoryHash(hash, history, 0, history.length);

  return hash.digest("hex");
}

function updateHistoryHash(
  hash: Hash,
  history: ReadonlyArray<JsonValue>,
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i++) {
    const encoded = JSON.stringify(history[i]) ?? "null";
    hash.update(`${encoded.length}:`);
    hash.update(encoded);
  }
}

// tool 계약이 붙은 요청의 응답은 qgrid 가 envelope(tool-emulation.ts)을 풀어 클라이언트에 준다. answer 는
// text 계약이면 문자열 그대로, JSON 계약이면 JSON.stringify 한 값이다.
const ToolEnvelope = z.object({
  result: z.discriminatedUnion("action", [
    z.object({ action: z.literal("answer"), answer: z.json() }),
    z.object({
      action: z.literal("tool_call"),
      toolCalls: z.array(z.object({ toolName: z.string() })).min(1),
    }),
  ]),
});

type ClientReply =
  | { kind: "text"; texts: Set<string> }
  | { kind: "tool_call"; toolNames: string[] };

/** 원문 응답이 클라이언트 history 에 돌아올 수 있는 모양. 비교는 앞뒤 공백을 뺀 텍스트로 한다. */
function clientReply(raw: string): ClientReply {
  const stripped = stripFences(raw);
  const envelope = ToolEnvelope.safeParse(parseJson(stripped)).data?.result;

  if (envelope?.action === "tool_call") {
    return { kind: "tool_call", toolNames: envelope.toolCalls.map((call) => call.toolName) };
  }

  const texts = new Set([raw.trim(), stripped.trim()]);

  if (envelope?.action === "answer") {
    const text = z.string().safeParse(envelope.answer);
    texts.add((text.success ? text.data : JSON.stringify(envelope.answer)).trim());
  }

  return { kind: "text", texts };
}

function isMessage(item: JsonObject | null | undefined, role: string): item is JsonObject {
  return item?.type === "message" && item.role === role;
}

/** history 메시지의 텍스트. SDK 는 user 텍스트 파트를 줄바꿈으로 이어 prompt 를 만든다. */
function itemText(item: JsonObject): string {
  const content = Array.isArray(item.content) ? item.content : [];

  return content
    .flatMap((part) => {
      const text = jsonString(asObject(part)?.text);

      return text ? [text] : [];
    })
    .join("\n")
    .trim();
}

function parseJson(text: string): JsonValue | undefined {
  try {
    // JSON.parse without a reviver yields only JSON values.
    const value: JsonValue = JSON.parse(text);

    return value;
  } catch {
    return undefined;
  }
}

function asObject(value: JsonValue | undefined): JsonObject | null {
  return isJsonObject(value) ? value : null;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
