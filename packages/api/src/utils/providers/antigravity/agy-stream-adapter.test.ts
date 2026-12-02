import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { AGY_AUTH_REQUIRED_MARKER } from "./agy-cli";
import {
  type AgyLineOutcome,
  type AgyStreamState,
  handleAgyStreamLine,
  toAgyUsageBreakdown,
} from "./agy-stream-adapter";

const fixtureLines = (name: string) =>
  readFileSync(path.join(__dirname, "__fixtures__", name), "utf8").split("\n");

function consume(lines: string[]) {
  const deltas: string[] = [];
  const state: AgyStreamState = {};
  const outcomes: AgyLineOutcome[] = [];
  for (const line of lines) {
    const outcome = handleAgyStreamLine(line, (t) => deltas.push(t), state);
    // init 은 모든 fixture 의 첫 줄이라 여기서는 걷어내고 전용 테스트에서 본다.
    if (outcome.type !== "none" && outcome.type !== "init") outcomes.push(outcome);
    if (outcome.type === "result" || outcome.type === "tool" || outcome.type === "auth_required") {
      break;
    }
  }
  return { deltas, state, outcomes };
}

describe("handleAgyStreamLine (stream-json 출력 어댑터)", () => {
  it("텍스트 fixture: agent_response 델타 → onDelta, result → 텍스트·usage·duration", () => {
    const { deltas, state, outcomes } = consume(fixtureLines("stream-text.ndjson"));
    expect(deltas.join("")).toBe("pong\n");
    expect(state.agent).toBe("qgrid-q9");
    expect(state.initModel).toBe("gemini-3.7-flash");
    const last = outcomes.at(-1);
    expect(last?.type).toBe("result");
    if (last?.type !== "result") throw new Error("unreachable");
    // stripFences + trim: response "pong\n" → "pong"
    expect(last.result.text).toBe("pong");
    expect(last.result.status).toBe("SUCCESS");
    expect(last.result.isError).toBe(false);
    expect(last.result.quotaExhausted).toBe(false);
    expect(last.result.numTurns).toBe(1);
    expect(last.result.durationMs).toBeGreaterThan(0);
    expect(last.result.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(last.result.usage).toEqual({
      totalTokens: 2477,
      inputTokens: 2454,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 23,
      reasoningOutputTokens: 22,
    });
  });

  it("프롬프트 스키마 계약 fixture: 한 턴에 순수 JSON 응답", () => {
    const { deltas, outcomes } = consume(fixtureLines("stream-schema-prompt.ndjson"));
    expect(deltas.join("").trim()).toBe('{"major":2,"minor":14,"patch":3}');
    const last = outcomes.at(-1);
    if (last?.type !== "result") throw new Error("expected result");
    expect(JSON.parse(last.result.text)).toEqual({ major: 2, minor: 14, patch: 3 });
  });

  it("tool 스텝은 result 전에 tool outcome 으로 즉시 보고한다(격리 위반 신호)", () => {
    // --json-schema 의 결과 전달 도구 `finish` 가 첫 tool 스텝이다(권한 게이트가 거부한 시도).
    const { outcomes } = consume(fixtureLines("stream-tool-attempt.ndjson"));
    expect(outcomes.find((o) => o.type === "tool")).toEqual({
      type: "tool",
      toolName: "finish",
      stepIndex: 2,
    });
    // tool 이 나오면 소비를 멈추므로 result 는 보고되지 않는다.
    expect(outcomes.some((o) => o.type === "result")).toBe(false);

    // 같은 fixture 를 끝까지 읽으면 실제 셸 도구 시도(run_command)도 들어 있다 — `tools: []` 가
    // 도구를 막지 못한다는 실측 증거다.
    const allTools: string[] = [];
    for (const line of fixtureLines("stream-tool-attempt.ndjson")) {
      const outcome = handleAgyStreamLine(line, () => {}, {});
      if (outcome.type === "tool") allTools.push(outcome.toolName);
    }
    expect(allTools).toContain("run_command");
  });

  it("agent + --json-schema fixture: finish 는 끝내 호출되지 않고 다른 도구 시도가 tool outcome 이다", () => {
    const { outcomes } = consume(fixtureLines("stream-json-schema-flag-denied.ndjson"));
    expect(outcomes.find((o) => o.type === "tool")).toEqual({
      type: "tool",
      toolName: "send_message",
      stepIndex: 6,
    });
  });

  it("init 은 permission_mode 를 실은 init outcome 이고 `init.tools` 는 검사 대상이 아니다", () => {
    const init = fixtureLines("stream-text.ndjson")[0]!;
    expect(JSON.parse(init).init.tools.length).toBeGreaterThan(50);
    const state: AgyStreamState = {};
    expect(handleAgyStreamLine(init, () => {}, state)).toEqual({
      type: "init",
      permissionMode: "request-review",
    });
    expect(state.permissionMode).toBe("request-review");
    expect(
      handleAgyStreamLine('{"event":"init","conversation_id":"c","init":{"model":"m"}}', () => {}, {}),
    ).toEqual({ type: "init", permissionMode: null });
  });

  it("SUCCESS 외 status 는 isError, quota 계열 문구는 quotaExhausted", () => {
    const state: AgyStreamState = {};
    const error = handleAgyStreamLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "c1",
          status: "ERROR",
          response: "",
          error: "timeout waiting for response",
          duration_seconds: 5.87,
          num_turns: 1,
          usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 0 },
        },
      }),
      () => {},
      state,
    );
    if (error.type !== "result") throw new Error("expected result");
    expect(error.result.isError).toBe(true);
    expect(error.result.quotaExhausted).toBe(false);
    expect(error.result.errorMessage).toBe("timeout waiting for response");
    expect(error.result.durationMs).toBe(5870);

    for (const status of ["CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"]) {
      const outcome = handleAgyStreamLine(
        JSON.stringify({ event: "result", result: { status, response: "partial" } }),
        () => {},
        {},
      );
      expect(outcome.type === "result" && outcome.result.isError).toBe(true);
    }

    const quota = handleAgyStreamLine(
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "weekly quota exceeded for Gemini models" },
      }),
      () => {},
      {},
    );
    expect(quota.type === "result" && quota.result.quotaExhausted).toBe(true);
  });

  it("빈 줄·깨진 JSON·알 수 없는 이벤트는 건너뛴다(none)", () => {
    expect(handleAgyStreamLine("", () => {}, {})).toEqual({ type: "none" });
    expect(handleAgyStreamLine("{not json", () => {}, {})).toEqual({ type: "none" });
    expect(handleAgyStreamLine('{"event":"heartbeat"}', () => {}, {})).toEqual({ type: "none" });
    expect(
      handleAgyStreamLine(
        '{"event":"step_update","step_update":{"step_type":"checkpoint","state":"DONE"}}',
        () => {},
        {},
      ),
    ).toEqual({ type: "none" });
  });

  it("비 JSON 인증 안내 줄은 auth_required outcome 이다", () => {
    expect(
      handleAgyStreamLine(`${AGY_AUTH_REQUIRED_MARKER}. Please visit the URL to log in:`, () => {}, {}),
    ).toEqual({ type: "auth_required" });
  });

  it("정상 JSON 델타에 같은 문구가 들어 있어도 auth_required 로 오탐하지 않는다", () => {
    const deltas: string[] = [];
    const line = JSON.stringify({
      event: "step_update",
      step_update: { step_type: "agent_response", text_delta: `${AGY_AUTH_REQUIRED_MARKER} for this API.` },
    });
    expect(handleAgyStreamLine(line, (t) => deltas.push(t), {})).toEqual({ type: "none" });
    expect(deltas).toEqual([`${AGY_AUTH_REQUIRED_MARKER} for this API.`]);
    const result = JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: `${AGY_AUTH_REQUIRED_MARKER}?`, usage: {} },
    });
    expect(handleAgyStreamLine(result, () => {}, {})).toMatchObject({
      type: "result",
      result: { text: `${AGY_AUTH_REQUIRED_MARKER}?`, isError: false },
    });
  });

  it("usage 매핑: input 과 cache_read 는 배타 카테고리라 합쳐 전체 입력으로, thinking 은 reasoning 으로", () => {
    // 멀티턴 fixture 2턴째 실측값: total_tokens(4507) = input(4381) + output(126), cache_read 별도.
    expect(
      toAgyUsageBreakdown({
        input_tokens: 4381,
        output_tokens: 126,
        thinking_tokens: 86,
        cache_read_tokens: 16289,
        total_tokens: 4507,
      }),
    ).toEqual({
      totalTokens: 20796,
      inputTokens: 20670,
      cachedInputTokens: 16289,
      cacheCreationInputTokens: 0,
      outputTokens: 126,
      reasoningOutputTokens: 86,
    });
    expect(toAgyUsageBreakdown({})).toEqual({
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
  });
});
