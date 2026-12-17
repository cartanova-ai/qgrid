import { describe, expect, it } from "vitest";

import { normalizeOpenAISSE, parseOpenAISSE } from "./openai-sse";

function chunks(...values: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(encoder.encode(value));
      controller.close();
    },
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of iterable) result.push(value);
  return result;
}

describe("OpenAI SSE parser", () => {
  it("handles split UTF-8, CRLF, comments, and multiline data", async () => {
    const source = ': ping\r\ndata: {"type":"response.output_text.delta"\r\ndata: ,"delta":"hé"}\r\n\r\n';
    const bytes = new TextEncoder().encode(source);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    expect(await collect(parseOpenAISSE(stream))).toEqual([
      { type: "response.output_text.delta", delta: "hé" },
    ]);
  });

  it("normalizes deltas and requires response.completed before DONE", async () => {
    const body = chunks(
      'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
      'data: {"type":"response.completed","response":{"id":"r1"}}\n\ndata: [DONE]\n\n',
    );
    expect(await collect(normalizeOpenAISSE(body))).toEqual([
      { type: "text-delta", text: "hello" },
      { type: "completed", responseId: "r1" },
    ]);
  });

  it("rejects truncated streams", async () => {
    await expect(
      collect(normalizeOpenAISSE(chunks('data: {"type":"response.created"}\n\n'))),
    ).rejects.toThrow("closed before a terminal event");
  });

  it("keeps concurrent SSE parsers isolated across interleaved yields", async () => {
    const streamA = parseOpenAISSE(
      chunks('data: {"stream":"A","n":1}\n\ndata: {"stream":"A","n":2}\n\n'),
    );
    const streamB = parseOpenAISSE(
      chunks(
        'data: {"stream":"B","padding":"xxxxxxxxxxxxxxxxxxxxxxxxxxxx","n":1}\n\ndata: {"stream":"B","n":2}\n\n',
      ),
    );

    expect((await streamA.next()).value).toEqual({ stream: "A", n: 1 });
    expect((await streamB.next()).value).toEqual({
      stream: "B",
      padding: "xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      n: 1,
    });
    expect((await streamA.next()).value).toEqual({ stream: "A", n: 2 });
    expect((await streamB.next()).value).toEqual({ stream: "B", n: 2 });
    expect((await streamA.next()).done).toBe(true);
    expect((await streamB.next()).done).toBe(true);
  });
});
