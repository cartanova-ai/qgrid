import { describe, expect, it } from "vitest";

import { decideConvRouting, decideSessionPin, issueConvContext, systemHash } from "./conv-routing";
import { type QueryInput } from "./qgrid.types";

function input(overrides: Partial<QueryInput> = {}): QueryInput {
  return {
    prompt: "hello",
    ...overrides,
  };
}

describe("decideConvRouting", () => {
  it("일반 cold 첫 turn 은 기존 prompt 를 실행 input 으로 유지한다", () => {
    const decision = decideConvRouting(input({ prompt: "first turn" }));

    expect(decision.coldInput).toEqual([{ type: "text", text: "first turn", text_elements: [] }]);
  });

  it("history 에 있는 tool 결과는 실행 input 에 다시 담지 않는다", () => {
    const decision = decideConvRouting(
      input({
        prompt: "",
        history: JSON.stringify([
          {
            type: "function_call",
            name: "getWeather",
            arguments: '{"city":"Seoul"}',
            call_id: "call_1",
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "22C and clear",
          },
        ]),
        toolResults: [
          {
            toolCallId: "call_1",
            toolName: "getWeather",
            output: "22C and clear",
          },
        ],
      }),
    );

    expect(decision.coldHistory).toHaveLength(2);
    expect(decision.coldInput).toEqual([]);
  });

  it.each([undefined, "openai"] as const)("tool 결과 뒤 user 글을 보내고, history 에 없는 결과만 붙인다 (%s)", (directProvider) => {
    const answered = JSON.stringify([
      { type: "function_call", name: "getWeather", arguments: "{}", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "22C" },
    ]);

    const decide = (history?: string, prompt = "", toolResults?: QueryInput["toolResults"]) =>
      decideConvRouting(
        input({ prompt, history, toolResults: toolResults ?? [{ toolCallId: "call_1", output: "22C" }] }),
        { directProvider },
      ).coldInput;

    expect(decide(answered)).toEqual([]);
    // A retry on a new model instance has no run to match, so it sends no toolResults.
    expect(decide(answered, "", [])).toEqual([]);
    expect(decide(answered, "stop after this", [])).toEqual([
      { type: "text", text: "stop after this", text_elements: [] },
    ]);
    expect(decide(answered, "stop after this")).toEqual([
      { type: "text", text: "stop after this", text_elements: [] },
    ]);
    expect(decide(undefined, "stop after this")).toEqual([
      { type: "text", text: "Tool result for call call_1: 22C", text_elements: [] },
      { type: "text", text: "stop after this", text_elements: [] },
    ]);
  });

  it("input 이미지가 있으면 prompt 문자열 대신 multimodal input 을 실행 input 으로 쓴다", () => {
    const decision = decideConvRouting(
      input({
        prompt: "use this as reference",
        input: [
          { type: "text", text: "use this as reference", text_elements: [] },
          { type: "image", url: "data:image/png;base64,iVBORw0KGgoBAgM" },
        ],
      }),
    );

    expect(decision.coldInput).toEqual([
      { type: "text", text: "use this as reference", text_elements: [] },
      { type: "image", url: "data:image/png;base64,iVBORw0KGgoBAgM" },
    ]);
  });

  it("텍스트 없는 이미지 input 은 prompt 를 실행 input 앞에 보존한다", () => {
    const decision = decideConvRouting(
      input({
        prompt: "use this as reference",
        input: [{ type: "image", url: "data:image/png;base64,iVBORw0KGgoBAgM" }],
      }),
    );

    expect(decision.coldInput).toEqual([
      { type: "text", text: "use this as reference", text_elements: [] },
      { type: "image", url: "data:image/png;base64,iVBORw0KGgoBAgM" },
    ]);
  });

  it("direct OpenAI는 epoch=-1 좌표를 opaque cache affinity로 해석하고 전체 history를 유지한다", () => {
    const cacheAffinityKey = "a".repeat(64);
    const model = "openai/gpt-5.5";
    const decision = decideConvRouting(
      input({
        prompt: "next",
        model,
        system: "same",
        history: JSON.stringify([{ role: "user", content: "first" }]),
        cacheAffinityKey,
        runContext: {
          threadCoord: {
            workerId: 17,
            threadId: cacheAffinityKey,
            epoch: -1,
            systemHash: systemHash("same", model),
          },
        },
      }),
      { directProvider: "openai", modelNamespace: model },
    );

    expect(decision.coldHistory).toEqual([{ role: "user", content: "first" }]);
    expect(decision.coldInput).toEqual([{ type: "text", text: "next", text_elements: [] }]);
    expect(decision.promptCacheKey).toBe(cacheAffinityKey);
    expect(decision.preferredTokenId).toBe(17);
  });

  it("direct OpenAI rejects legacy or mismatched coords but keeps the request affinity key", () => {
    const cacheAffinityKey = "b".repeat(64);
    const decision = decideConvRouting(
      input({
        model: "openai/gpt-5.5",
        cacheAffinityKey,
        runContext: {
          threadCoord: {
            workerId: 4,
            threadId: "legacy-thread",
            epoch: 3,
            systemHash: systemHash(undefined, "openai/gpt-5.5"),
          },
        },
      }),
      { directProvider: "openai", modelNamespace: "openai/gpt-5.5" },
    );

    expect(decision.promptCacheKey).toBe(cacheAffinityKey);
    expect(decision.preferredTokenId).toBeUndefined();
  });

  it("system hash separates model namespaces", () => {
    expect(systemHash("same", "openai/gpt-5.5")).not.toBe(systemHash("same", "openai/gpt-5.4"));
  });

  it("direct OpenAI 요청에 affinity key 가 없으면 cache key 를 만들지 않는다", () => {
    const decision = decideConvRouting(input({ model: "openai/gpt-5.5" }), {
      directProvider: "openai",
      modelNamespace: "openai/gpt-5.5",
    });

    expect(decision.promptCacheKey).toBeUndefined();
    expect(decision.preferredTokenId).toBeUndefined();
  });

  it("direct OpenAI/Grok 멀티스텝 tool 루프는 sessionKey 가 없어도 run-scoped cache key 와 토큰 어피니티를 유지한다", () => {
    const tools = [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }];
    const step0 = decideConvRouting(input({ model: "openai/gpt-6-luna", system: "same", tools }), {
      directProvider: "openai",
      modelNamespace: "openai/gpt-6-luna",
    });

    expect(step0.promptCacheKey).toMatch(/^[a-f0-9]{64}$/);
    expect(step0.preferredTokenId).toBeUndefined();

    const issued = issueConvContext({ workerId: 12, threadId: "upstream", epoch: 0 }, step0, 12);
    const step1 = decideConvRouting(
      input({
        model: "openai/gpt-6-luna",
        system: "same",
        tools,
        toolResults: [{ toolCallId: "c1", output: "ok" }],
        runContext: { threadCoord: issued },
      }),
      { directProvider: "openai", modelNamespace: "openai/gpt-6-luna" },
    );

    expect(step1.promptCacheKey).toBe(step0.promptCacheKey);
    expect(step1.preferredTokenId).toBe(12);
  });

  it("direct tool 루프는 64자리 hex 형식이 아닌 threadId 를 채택하지 않는다", () => {
    const model = "openai/gpt-6-luna";
    const tools = [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }];
    const decision = decideConvRouting(
      input({
        model,
        system: "same",
        tools,
        toolResults: [{ toolCallId: "c1", output: "ok" }],
        runContext: {
          threadCoord: {
            workerId: 12,
            threadId: "legacy",
            epoch: -1,
            systemHash: systemHash("same", model),
          },
        },
      }),
      { directProvider: "openai", modelNamespace: model },
    );

    expect(decision.promptCacheKey).toMatch(/^[0-9a-f]{64}$/);
    expect(decision.promptCacheKey).not.toBe("legacy");
    expect(decision.preferredTokenId).toBeUndefined();
  });

  it("direct Grok 도 epoch=-1 좌표를 같은 규칙으로 검증하고 재발급한다", () => {
    const cacheAffinityKey = "c".repeat(64);
    const model = "grok/grok-4.7";
    const decision = decideConvRouting(
      input({
        prompt: "next",
        model,
        system: "same",
        cacheAffinityKey,
        runContext: {
          threadCoord: {
            workerId: 9,
            threadId: cacheAffinityKey,
            epoch: -1,
            systemHash: systemHash("same", model),
          },
        },
      }),
      { directProvider: "grok", modelNamespace: model },
    );

    expect(decision.systemHash).toBe(systemHash("same", model));
    expect(decision.promptCacheKey).toBe(cacheAffinityKey);
    expect(decision.preferredTokenId).toBe(9);
    expect(issueConvContext({ workerId: 11, threadId: "upstream", epoch: 0 }, decision)).toEqual({
      workerId: 11,
      threadId: cacheAffinityKey,
      epoch: -1,
      systemHash: systemHash("same", model),
    });
  });

  it("OpenAI 좌표는 같은 system/model 이름이라도 Grok 요청에서 재사용되지 않는다", () => {
    const cacheAffinityKey = "d".repeat(64);
    const decision = decideConvRouting(
      input({
        model: "grok/gpt-5.5",
        system: "same",
        cacheAffinityKey,
        runContext: {
          threadCoord: {
            workerId: 3,
            threadId: cacheAffinityKey,
            epoch: -1,
            systemHash: systemHash("same", "openai/gpt-5.5"),
          },
        },
      }),
      { directProvider: "grok", modelNamespace: "grok/gpt-5.5" },
    );

    expect(decision.promptCacheKey).toBe(cacheAffinityKey);
    expect(decision.preferredTokenId).toBeUndefined();
  });

  it("directProvider 가 없으면 cache key 와 namespace 를 쓰지 않는다", () => {
    const decision = decideConvRouting(
      input({ model: "anthropic/claude-sonnet-4-6", system: "same", cacheAffinityKey: "e" }),
    );

    expect(decision.systemHash).toBe(systemHash("same"));
    expect(decision.promptCacheKey).toBeUndefined();
  });

  it("modelNamespace 가 없으면 input.model 로 namespace 를 정한다", () => {
    const decision = decideConvRouting(input({ model: "grok/grok-4.7", system: "s" }), {
      directProvider: "grok",
    });

    expect(decision.systemHash).toBe(systemHash("s", "grok/grok-4.7"));
  });
});

describe("decideSessionPin", () => {
  const coord = { workerId: 4, threadId: "sess-1", epoch: 2, systemHash: systemHash("sys") };

  it("회송 좌표를 넘기고, tool 결과 턴은 입력이 history 에 있다고 표시한다", () => {
    expect(
      decideSessionPin(
        input({ prompt: "", runContext: { threadCoord: coord }, toolResults: [{ toolCallId: "c1", output: "42" }] }),
      ),
    ).toEqual({ coord, keep: true, inputInHistory: true });
  });

  it("좌표·affinity 키·tools 중 하나라도 있으면 세션을 남기고, 아무것도 없으면 남기지 않는다", () => {
    expect(decideSessionPin(input()).keep).toBe(false);
    expect(decideSessionPin(input({ cacheAffinityKey: "a".repeat(64) }))).toEqual({
      coord: undefined,
      keep: true,
      inputInHistory: false,
    });
    expect(decideSessionPin(input({ tools: [{ name: "search", description: "", inputSchema: "{}" }] })).keep).toBe(true);
  });
});
