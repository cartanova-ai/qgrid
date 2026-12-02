import { describe, expect, it } from "vitest";

import {
  AGY_CURRENT_HEADER,
  AGY_HISTORY_HEADER,
  buildAgyUserMessage,
  serializeAgyUserMessage,
} from "./agy-input";

describe("buildAgyUserMessage (cold history 평탄화)", () => {
  it("history 가 없으면 현재 입력 텍스트만", () => {
    expect(
      buildAgyUserMessage({ input: [{ type: "text", text: "hi", text_elements: [] }] }),
    ).toBe("hi");
  });

  it("history 는 Anthropic 어댑터와 같은 규칙으로 평탄화되어 현재 입력 앞에 붙는다", () => {
    const message = buildAgyUserMessage({
      coldHistory: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "My name is Alex." }] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Nice to meet you, Alex." }],
        },
        { type: "function_call", name: "lookup", arguments: '{"k":1}', call_id: "c1" },
        { type: "function_call_output", call_id: "c1", output: "42" },
      ],
      input: [{ type: "text", text: "What is my name?", text_elements: [] }],
    });
    expect(message).toBe(
      [
        AGY_HISTORY_HEADER,
        "User: My name is Alex.",
        "Assistant: Nice to meet you, Alex.",
        'Tool call: lookup({"k":1})',
        "Tool result: 42",
        "",
        AGY_CURRENT_HEADER,
        "What is my name?",
      ].join("\n"),
    );
  });

  it("이미지 입력 파트는 텍스트 채널이 없어 버려지고 텍스트만 남는다", () => {
    expect(
      buildAgyUserMessage({
        input: [
          { type: "text", text: "describe", text_elements: [] },
          { type: "image", url: "data:image/png;base64,AAAA" },
        ],
      }),
    ).toBe("describe");
  });
});

describe("serializeAgyUserMessage", () => {
  it("stream-json user 이벤트 한 줄 + 개행", () => {
    const line = serializeAgyUserMessage("hello\nworld");
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({ event: "user", message: { content: "hello\nworld" } });
    expect(line.trim().split("\n")).toHaveLength(1);
  });
});
