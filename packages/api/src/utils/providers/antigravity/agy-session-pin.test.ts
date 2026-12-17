import { describe, expect, it } from "vitest";

import { type JsonValue } from "../common/provider-types";
import {
  checkResume,
  digestHistory,
  digestSystem,
  type PinnedSession,
  type PinnedTurn,
  resumeRejection,
} from "./agy-session-pin";

const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const call = (name: string, id: string) => ({ type: "function_call", name, arguments: "{}", call_id: id });
const output = (id: string) => ({ type: "function_call_output", call_id: id, output: "42" });

const TOOL_CALL = '{"result":{"action":"tool_call","answer":null,"toolCalls":[{"toolName":"search","args":"{}"}]}}';

/** history 를 받아 reply 로 끝난 직후의 세션 기록. */
function pinned(history: JsonValue[], overrides: Partial<PinnedSession> = {}): PinnedSession {
  return {
    sessionId: "sess-1",
    model: "gemini-4-hydrogen",
    effort: "low",
    systemDigest: digestSystem("sys"),
    historyLength: history.length,
    historyDigest: digestHistory(history),
    lastUserText: "U2",
    lastReply: "A2",
    turns: 2,
    createdAt: 0,
    ...overrides,
  };
}

function next(history: JsonValue[], overrides: Partial<PinnedTurn> = {}): PinnedTurn {
  return {
    model: "gemini-4-hydrogen",
    effort: "low",
    systemDigest: digestSystem("sys"),
    history,
    inputInHistory: false,
    ...overrides,
  };
}

const prior = [user("U1"), assistant("A1")];

describe("resumeRejection", () => {
  it.each([
    ["다음 user 턴", pinned(prior), next([...prior, user("U2"), assistant("A2")])],
    ["앞뒤 공백만 다른 응답", pinned(prior), next([...prior, user("U2"), assistant("  A2\n")])],
    ["펜스를 벗긴 응답", pinned(prior, { lastReply: "```json\n{\"a\":1}\n```" }), next([...prior, user("U2"), assistant('{"a":1}')])],
    [
      "answer envelope 의 answer(text·JSON)",
      pinned(prior, { lastReply: '{"result":{"action":"answer","answer":{"b":2},"toolCalls":null}}' }),
      next([...prior, user("U2"), assistant('{"b":2}')]),
    ],
    [
      "tool_call 뒤 tool 결과 입력",
      pinned(prior, { lastReply: TOOL_CALL }),
      next([...prior, user("U2"), call("search", "c1"), output("c1")], { inputInHistory: true }),
    ],
    ["tool_call 뒤 결과 없이 새 질문", pinned(prior, { lastReply: TOOL_CALL }), next([...prior, user("U2"), call("search", "c1")])],
    [
      "tool 결과 턴 뒤 답",
      pinned([...prior, user("U2"), call("search", "c1"), output("c1")], { lastUserText: null }),
      next([...prior, user("U2"), call("search", "c1"), output("c1"), assistant("A2")]),
    ],
  ])("이어 쓴다: %s", (_, session, turn) => {
    expect(resumeRejection(session, turn)).toBeNull();
    expect(checkResume(session, turn)).toEqual({
      rejection: null,
      historyDigest: digestHistory(turn.history),
    });
  });

  it.each([
    ["모델·effort 변경", pinned(prior), next([...prior, user("U2"), assistant("A2")], { effort: "high" }), "model_changed"],
    ["system 변경", pinned(prior), next([...prior, user("U2"), assistant("A2")], { systemDigest: digestSystem("other") }), "system_changed"],
    ["이미 본 턴의 재시도", pinned(prior), next(prior), "no_new_turn"],
    ["앞 history 편집", pinned(prior), next([user("U1"), assistant("edited"), user("U2"), assistant("A2")]), "history_changed"],
    ["앞 history 잘라내기", pinned(prior), next([assistant("A1"), user("U2"), assistant("A2"), user("U3")]), "history_changed"],
    ["마지막 입력 편집", pinned(prior), next([...prior, user("U2 edited"), assistant("A2")]), "input_changed"],
    ["재생성된 응답", pinned(prior), next([...prior, user("U2"), assistant("A2 regenerated")]), "reply_changed"],
    ["텍스트 응답 자리에 function_call", pinned(prior), next([...prior, user("U2"), call("search", "c1")]), "reply_changed"],
    ["다른 이름의 function_call", pinned(prior, { lastReply: TOOL_CALL }), next([...prior, user("U2"), call("fetch", "c1")]), "reply_changed"],
    [
      "모르는 call_id 의 결과",
      pinned(prior, { lastReply: TOOL_CALL }),
      next([...prior, user("U2"), call("search", "c1"), output("c9")], { inputInHistory: true }),
      "unexpected_items",
    ],
    [
      "입력에 실리지 않고 history 에만 있는 tool 결과",
      pinned(prior, { lastReply: TOOL_CALL }),
      next([...prior, user("U2"), call("search", "c1"), output("c1")]),
      "unexpected_items",
    ],
    ["응답 뒤 남는 항목", pinned(prior), next([...prior, user("U2"), assistant("A2"), user("U3")]), "unexpected_items"],
  ])("새 세션으로 보낸다: %s", (_, session, turn, reason) => {
    expect(resumeRejection(session, turn)).toBe(reason);
  });
});
