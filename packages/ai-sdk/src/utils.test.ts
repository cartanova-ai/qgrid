import { describe, expect, it, vi } from "vitest";

import { bytesToBase64, extractPromptAndHistory, extractToolResultsFromHistory, imageUrl, parseSSE } from "./utils";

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
  it("keeps every system message in order", () => {
    const { system } = extractPromptAndHistory([
      { role: "system", content: "first" },
      { role: "system", content: "second" },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    expect(system).toBe("first\n\nsecond");
  });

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

describe("imageUrl media type", () => {
  it.each([
    { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], mediaType: "image/png" },
    { bytes: [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46], mediaType: "image/jpeg" },
    { bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00], mediaType: "image/gif" },
    { bytes: [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00], mediaType: "image/webp" },
    { bytes: [0x01, 0x02, 0x03], mediaType: "image/png" },
  ])("labels image/* bytes and base64 as $mediaType", ({ bytes, mediaType }) => {
    const data = new Uint8Array(bytes);
    const base64 = bytesToBase64(data);
    const url = `data:${mediaType};base64,${base64}`;

    expect(imageUrl({ type: "file", mediaType: "image/*", data })).toBe(url);
    expect(imageUrl({ type: "file", mediaType: "IMAGE/*", data: base64 })).toBe(url);
  });

  it("keeps an explicit media type", () => {
    const data = new Uint8Array([0xff, 0xd8, 0xff]);

    expect(imageUrl({ type: "file", mediaType: "image/webp", data })).toBe(
      "data:image/webp;base64,/9j/",
    );
  });
});

describe("tool-result images", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "open" }] },
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "open_photo", input: {} }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "open_photo",
          output: {
            type: "content",
            value: [
              { type: "text", text: "1000x800" },
              { type: "file-data", data: "QUJD", mediaType: "image/jpeg" },
            ],
          },
        },
      ],
    },
  ];

  it("sends them as input_image when images are included", () => {
    const result = extractPromptAndHistory(messages as never, { toImageUrl: imageUrl });
    expect(result.history.at(-1)).toEqual({
      type: "function_call_output",
      call_id: "c1",
      output: [
        { type: "input_text", text: "1000x800" },
        { type: "input_image", image_url: "data:image/jpeg;base64,QUJD" },
      ],
    });
    expect(result.imageUrls).toEqual(["data:image/jpeg;base64,QUJD"]);
  });

  it("keeps the caller's order and marks an image it cannot send", () => {
    const value = [
      { type: "file-data", data: "QUJD", mediaType: "image/jpeg" },
      { type: "text", text: "back" },
      { type: "file-data", data: "REVG", mediaType: "image/tiff" },
    ];
    const content = [{ type: "tool-result", toolCallId: "c1", toolName: "open_photo", output: { type: "content", value } }];

    const result = extractPromptAndHistory([{ role: "tool", content }] as never, {
      toImageUrl: (part) => (part.mediaType === "image/tiff" ? undefined : imageUrl(part)),
    });

    expect(result.history).toMatchObject([
      {
        output: [
          { type: "input_image", image_url: "data:image/jpeg;base64,QUJD" },
          { type: "input_text", text: "back" },
          { type: "input_text", text: "[image]" },
        ],
      },
    ]);
    expect(result.droppedImageCount).toBe(1);
  });

  it("drops them with a count otherwise, and never leaks base64 into text", () => {
    const result = extractPromptAndHistory(messages as never);
    expect(result.history.at(-1)).toMatchObject({ output: "1000x800\n[image]" });
    expect(result.droppedImageCount).toBe(1);
    expect(extractToolResultsFromHistory(messages as never)[0]?.result).toBe("1000x800\n[image]");
  });
});
