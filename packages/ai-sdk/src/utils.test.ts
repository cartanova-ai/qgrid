import { describe, expect, it, vi } from "vitest";

import { bytesToBase64, extractPromptAndHistory, imageUrl, parseSSE } from "./utils";

it.each(["done", "error", "eof"])("releases the SSE reader after %s", async (terminal) => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: ${terminal}\ndata: {}\n\n`));
      if (terminal === "eof") controller.close();
    },
    cancel,
  });
  for await (const event of parseSSE(body)) {
    expect(event.type).toBe(terminal);
    if (terminal !== "eof") break;
  }
  expect(body.locked).toBe(false);
  expect(cancel).toHaveBeenCalledTimes(terminal === "eof" ? 0 : 1);
});

it("parses multi-chunk SSE lines split across arbitrary chunk boundaries", async () => {
  const encoder = new TextEncoder();
  const payload =
    'event: delta\ndata: {"text":"hello world"}\n\nevent: done\ndata: {"ok":true}\n\n';
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < payload.length; i += 3) {
        controller.enqueue(encoder.encode(payload.slice(i, i + 3)));
      }
      controller.close();
    },
  });

  const events = [];
  for await (const event of parseSSE(body)) {
    events.push(event);
  }

  expect(events).toEqual([
    { type: "delta", data: { text: "hello world" } },
    { type: "done", data: { ok: true } },
  ]);
});

it("encodes a Uint8Array subarray using only its slice bounds", () => {
  const full = new Uint8Array([0x00, 0x61, 0x62, 0x63, 0xff]);
  const slice = full.subarray(1, 4);
  expect(bytesToBase64(slice)).toBe(Buffer.from("abc").toString("base64"));
});

describe("language-model conversation history", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "Draw a circle." }] },
    { role: "assistant", content: [{ type: "file", mediaType: "image/png", data: "aW1hZ2U=" }] },
    { role: "user", content: [{ type: "text", text: "Make that circle blue." }] },
  ] as const;

  it("keeps assistant images off ordinary text requests", () => {
    const result = extractPromptAndHistory(structuredClone(messages) as never);
    expect(result.droppedImageCount).toBe(1);
    expect(result.history).toHaveLength(1);
  });

  it("keeps assistant images dropped even when user images are included", () => {
    const result = extractPromptAndHistory(structuredClone(messages) as never, {
      toImageUrl: imageUrl,
    });
    expect(result.droppedImageCount).toBe(1);
    expect(result.imageUrls).toEqual([]);
  });
});
