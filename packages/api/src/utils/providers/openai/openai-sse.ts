import {
  type JsonValue,
  normalizeOpenAIEvent,
  OpenAIProtocolError,
  type OpenAINormalizedEvent,
} from "./openai-backend-protocol";

export interface OpenAIEventStream extends AsyncIterable<OpenAINormalizedEvent> {}

function parseBlock(block: string): JsonValue | undefined {
  const data: string[] = [];

  for (const line of block.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) {
    if (line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    let value = separator < 0 ? "" : line.slice(separator + 1);

    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "data") data.push(value);
  }

  if (!data.length) return undefined;
  const payload = data.join("\n");

  if (payload === "[DONE]") return payload;

  try {
    // JSON.parse without a reviver yields only JSON values.
    const parsed: JsonValue = JSON.parse(payload);

    return parsed;
  } catch (error) {
    throw new OpenAIProtocolError(`Invalid OpenAI SSE JSON: ${String(error)}`);
  }
}

const SSE_DELIMITER = /\r\n\r\n|\n\n|\r\r/g;

/** Parses arbitrary UTF-8/chunk boundaries and all complete SSE event blocks. */
export async function* parseOpenAISSE(body: ReadableStream<Uint8Array>): AsyncGenerator<JsonValue> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let scanOffset = 0;
  let reachedEof = false;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) reachedEof = true;
      const decoded = decoder.decode(value, { stream: !done });

      if (decoded.length > 0) {
        const prevLen = buffer.length;
        buffer += decoded;
        SSE_DELIMITER.lastIndex = Math.max(scanOffset, prevLen - 3);

        let blockStart = 0;
        let match: RegExpExecArray | null;

        while ((match = SSE_DELIMITER.exec(buffer)) !== null) {
          const block = buffer.slice(blockStart, match.index);
          blockStart = match.index + match[0].length;
          const parsed = parseBlock(block);

          if (parsed !== undefined) yield parsed;
        }

        if (blockStart > 0) {
          buffer = blockStart === buffer.length ? "" : buffer.slice(blockStart);
          scanOffset = 0;
        } else {
          scanOffset = Math.max(0, buffer.length - 3);
        }
      }

      if (done) break;
    }

    if (buffer.trim()) {
      const parsed = parseBlock(buffer);

      if (parsed !== undefined) yield parsed;
    }
  } finally {
    if (!reachedEof) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Converts wire events and enforces exactly one successful terminal response. */
export async function* normalizeOpenAISSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<OpenAINormalizedEvent> {
  let terminal = false;

  for await (const raw of parseOpenAISSE(body)) {
    if (raw === "[DONE]") {
      if (!terminal) throw new OpenAIProtocolError("OpenAI stream ended before response.completed");

      return;
    }

    if (terminal) throw new OpenAIProtocolError("OpenAI stream emitted an event after termination");
    const event = normalizeOpenAIEvent(raw);

    if (!event) continue;

    if (event.type === "error") {
      terminal = true;
      yield event;

      return;
    }

    if (event.type === "completed") terminal = true;
    yield event;
  }

  if (!terminal)
    throw new OpenAIProtocolError("OpenAI SSE connection closed before a terminal event");
}
