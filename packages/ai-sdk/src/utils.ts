import {
  type JSONSchema7,
  type JSONValue,
  type LanguageModelV3FilePart,
  type LanguageModelV3FunctionTool,
  type LanguageModelV3Message,
} from "@ai-sdk/provider";
import { type ModelMessage, type SystemModelMessage } from "ai";
import { z } from "zod";

import {
  type AppendStepInput,
  type CreateRunInput,
  type FinishRunInput,
  type QgridInputPart,
} from "./index.types";

const DEFAULT_LOG_TIMEOUT_MS = 5_000;

const createRunOutputSchema = z.object({ requestLogId: z.number() });
const appendStepOutputSchema = z.object({ stepId: z.number() });
const finishRunOutputSchema = z.object({ ok: z.boolean() });

// API helpers
export async function createRun(
  serverUrl: string,
  body: CreateRunInput,
  signal?: AbortSignal,
): Promise<{ requestLogId: number }> {
  const requestSignal = signal ?? AbortSignal.timeout(DEFAULT_LOG_TIMEOUT_MS);

  const res = await fetch(`${serverUrl}/api/qgrid/createRun`, {
    signal: requestSignal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: body }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`qgrid createRun ${res.status}${text ? `: ${text}` : ""}`);
  }

  return createRunOutputSchema.parse(await res.json());
}

export async function appendStep(
  serverUrl: string,
  body: AppendStepInput,
  signal?: AbortSignal,
): Promise<{ stepId: number }> {
  const requestSignal = signal ?? AbortSignal.timeout(DEFAULT_LOG_TIMEOUT_MS);

  const res = await fetch(`${serverUrl}/api/qgrid/appendStep`, {
    signal: requestSignal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: body }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`qgrid appendStep ${res.status}${text ? `: ${text}` : ""}`);
  }

  return appendStepOutputSchema.parse(await res.json());
}

export async function finishRun(
  serverUrl: string,
  body: FinishRunInput,
  signal?: AbortSignal,
): Promise<{ ok: boolean }> {
  const requestSignal = signal ?? AbortSignal.timeout(DEFAULT_LOG_TIMEOUT_MS);

  const res = await fetch(`${serverUrl}/api/qgrid/finishRun`, {
    signal: requestSignal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: body }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`qgrid finishRun ${res.status}${text ? `: ${text}` : ""}`);
  }

  return finishRunOutputSchema.parse(await res.json());
}

/**
 * Decodes an AI SDK payload (tool input, tool output, tool error) into request-log text. JSON
 * cannot encode every JavaScript value (cycles, BigInt, bare undefined); those fall back to String().
 */
export const loggedPayloadText = z.unknown().transform((payload): string => {
  try {
    const json = JSON.stringify(payload);

    return json === undefined ? String(payload) : json;
  } catch {
    return String(payload);
  }
});

/** Like loggedPayloadText, but keeps strings verbatim (tool arguments that are already JSON text). */
export const toolPayloadText = z.union([z.string(), loggedPayloadText]);

export interface QgridToolDefinition {
  name: string;
  description?: string;
  inputSchema: JSONSchema7;
}

// Tool helpers
export function toQgridTool(tool: LanguageModelV3FunctionTool): QgridToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

type ToolResultOutput = Extract<
  Extract<LanguageModelV3Message, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>["output"];

type ToolContentPart = Extract<ToolResultOutput, { type: "content" }>["value"][number];

function toolContentImagePart(part: ToolContentPart): LanguageModelV3FilePart | undefined {
  if (part.type === "image-url") return { type: "file", data: part.url, mediaType: "image/*" };

  if (part.type !== "image-data" && part.type !== "file-data") return undefined;

  const file: LanguageModelV3FilePart = {
    type: "file",
    data: part.data,
    mediaType: part.mediaType,
  };

  return isImagePart(file) ? file : undefined;
}

function toolOutputImageParts(output: ToolResultOutput): LanguageModelV3FilePart[] {
  if (output.type !== "content") return [];

  return output.value.flatMap((part) => toolContentImagePart(part) ?? []);
}

/** Tool output as text. Images become "[image]": their base64 is unreadable to a model as text. */
function toolOutputText(output: ToolResultOutput): string {
  if (!("value" in output)) return JSON.stringify(output);

  if (output.type !== "content" || toolOutputImageParts(output).length === 0) {
    return toolPayloadText.parse(output.value);
  }

  return output.value.map(toolContentText).join("\n");
}

function toolContentText(part: ToolContentPart): string {
  if (part.type === "text") return part.text;

  return toolContentImagePart(part) ? "[image]" : toolPayloadText.parse(part);
}

/** Tool output as `input_text` and `input_image` parts in the caller's order, like `@ai-sdk/openai`. */
function toolOutputParts(output: ToolResultOutput, toImageUrl: ToImageUrl): ResponsesUserPart[] {
  if (output.type !== "content") return [];

  return output.value.map((part) => {
    const image = toolContentImagePart(part);
    const url = image && toImageUrl(image);

    return url
      ? { type: "input_image", image_url: url }
      : { type: "input_text", text: toolContentText(part) };
  });
}

type ToolCallWithResult = {
  callId: string;
  toolName: string;
  args: string;
  result: string;
};

export function extractToolResultsFromHistory(
  messages: LanguageModelV3Message[],
): ToolCallWithResult[] {
  const calls = new Map<string, { toolName: string; args: string }>();
  const results = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if ("type" in part && part.type === "tool-call") {
          calls.set(part.toolCallId, {
            toolName: part.toolName,
            args: toolPayloadText.parse(part.input),
          });
        }
      }
    } else if (msg.role === "tool") {
      for (const part of msg.content) {
        if ("type" in part && part.type === "tool-result") {
          const id = "toolCallId" in part ? part.toolCallId : "";

          results.set(id, toolOutputText(part.output));
        }
      }
    }
  }

  const out: ToolCallWithResult[] = [];

  for (const [callId, call] of calls) {
    if (results.has(callId)) {
      out.push({ callId, toolName: call.toolName, args: call.args, result: results.get(callId)! });
    }
  }

  return out;
}

// SSE parser
export type SSEEvent = { type: string; data: JSONValue };

// A data line that is not JSON is not a qgrid event; the parser skips it.
function parseSseData(raw: string): JSONValue | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let scanOffset = 0;
  let eventType = "";

  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };

  signal?.addEventListener("abort", cancel, { once: true });

  try {
    signal?.throwIfAborted();

    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      const decoded = decoder.decode(value, { stream: true });

      if (decoded.length === 0) continue;
      buffer += decoded;

      let newlineIdx = buffer.indexOf("\n", scanOffset);

      if (newlineIdx === -1) {
        scanOffset = buffer.length;
        continue;
      }

      let lineStart = 0;

      while (newlineIdx !== -1) {
        const line = buffer.slice(lineStart, newlineIdx);

        if (line.startsWith("event: ")) {
          eventType = line.slice(7).trim();
        } else if (line.startsWith("data: ")) {
          const raw = line.slice(6);
          const data = parseSseData(raw);

          if (data !== undefined) yield { type: eventType || "message", data };

          eventType = "";
        }

        lineStart = newlineIdx + 1;
        newlineIdx = buffer.indexOf("\n", lineStart);
      }

      buffer = lineStart === buffer.length ? "" : buffer.slice(lineStart);
      scanOffset = buffer.length;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);

    try {
      await reader.cancel();
    } catch {
      // An aborted or failed fetch body may already be errored.
    } finally {
      reader.releaseLock();
    }
  }
}

type PromptTextPart = { type: "input_text"; text: string };

type ResponsesUserPart = PromptTextPart | { type: "input_image"; image_url: string };

/** Responses-style history item replayed to the qgrid server. */
export type PromptHistoryItem =
  | {
      type: "message";
      role: "user";
      content: ResponsesUserPart[];
    }
  | { type: "message"; role: "assistant"; content: Array<{ type: "output_text"; text: string }> }
  | { type: "function_call"; name: string; arguments: string; call_id: string }
  | { type: "function_call_output"; call_id: string; output: string | ResponsesUserPart[] };

type ExtractPromptAndHistoryResult = {
  prompt: string;
  system: string | undefined;
  history: PromptHistoryItem[];
  /** Current user turn parts; present only when it carries an image. */
  input?: QgridInputPart[];
  imageUrls: string[];
  droppedImageCount: number;
  droppedFileCount: number;
};

type UserContent = Extract<LanguageModelV3Message, { role: "user" }>["content"];

type MessagePart = Extract<
  LanguageModelV3Message,
  { role: "user" | "assistant" }
>["content"][number];

type ToImageUrl = (part: LanguageModelV3FilePart) => string | undefined;

interface PromptParts {
  text: string;
  parts: ResponsesUserPart[];
  imageUrls: string[];
  droppedImageCount: number;
  droppedFileCount: number;
}

// Prompt helpers
// User and tool-result images are forwarded as the URL that toImageUrl returns and dropped without one;
// assistant images are always dropped.
export function extractPromptAndHistory(
  messages: LanguageModelV3Message[],
  options: { toImageUrl?: ToImageUrl } = {},
): ExtractPromptAndHistoryResult {
  const toImageUrl = options.toImageUrl ?? (() => undefined);
  const imageUrls: string[] = [];
  let droppedImageCount = 0;
  let droppedFileCount = 0;
  let system: string | undefined;
  const nonSystem: LanguageModelV3Message[] = [];

  const extractUser = (content: UserContent) => {
    const extracted = extractPromptParts(content, toImageUrl);
    imageUrls.push(...extracted.imageUrls);
    droppedImageCount += extracted.droppedImageCount;
    droppedFileCount += extracted.droppedFileCount;

    return extracted;
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      system = system === undefined ? msg.content : `${system}\n\n${msg.content}`;
    } else {
      nonSystem.push(msg);
    }
  }

  if (nonSystem.length === 0) {
    return { prompt: "", system, history: [], imageUrls, droppedImageCount, droppedFileCount };
  }

  const last = nonSystem[nonSystem.length - 1];
  let prompt = "";
  let input: QgridInputPart[] | undefined;

  if (last.role === "user") {
    const extracted = extractUser(last.content);
    prompt = extracted.text;
    input = inputPartsFromPromptParts(extracted.parts);
  }

  const historyEnd = last.role === "user" ? nonSystem.length - 1 : nonSystem.length;

  const history: PromptHistoryItem[] = [];

  for (let i = 0; i < historyEnd; i++) {
    const msg = nonSystem[i];

    if (msg.role === "user") {
      const extracted = extractUser(msg.content);
      const content = extracted.parts;
      history.push({
        type: "message",
        role: "user",
        content: content.length > 0 ? content : [{ type: "input_text", text: extracted.text }],
      });
    } else if (msg.role === "assistant") {
      for (const part of msg.content) {
        if ("text" in part) {
          history.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: part.text }],
          });
        } else if ("toolName" in part && part.type === "tool-call") {
          history.push({
            type: "function_call",
            name: part.toolName,
            arguments: toolPayloadText.parse(part.input),
            call_id: part.toolCallId,
          });
        } else if (isImagePart(part)) {
          droppedImageCount++;
        }
      }
    } else if (msg.role === "tool") {
      for (const part of msg.content) {
        if ("toolName" in part && part.type === "tool-result") {
          const parts = toolOutputParts(part.output, toImageUrl);
          const urls = parts.flatMap((p) => (p.type === "input_image" ? [p.image_url] : []));
          imageUrls.push(...urls);
          droppedImageCount += toolOutputImageParts(part.output).length - urls.length;

          history.push({
            type: "function_call_output",
            call_id: ("toolCallId" in part ? part.toolCallId : "") ?? "",
            output: urls.length > 0 ? parts : toolOutputText(part.output),
          });
        }
      }
    }
  }

  const result: ExtractPromptAndHistoryResult = {
    prompt,
    system,
    history,
    imageUrls,
    droppedImageCount,
    droppedFileCount,
  };

  if (input) result.input = input;

  return result;
}

function extractPromptParts(content: UserContent, toImageUrl: ToImageUrl): PromptParts {
  const parts: ResponsesUserPart[] = [];
  const texts: string[] = [];
  const imageUrls: string[] = [];
  let droppedImageCount = 0;
  let droppedFileCount = 0;

  for (const part of content) {
    if ("text" in part) {
      parts.push({ type: "input_text", text: part.text });
      texts.push(part.text);
    } else if (isImagePart(part)) {
      const url = toImageUrl(part);

      if (url) {
        parts.push({ type: "input_image", image_url: url });
        imageUrls.push(url);
      } else {
        droppedImageCount++;
      }
    } else {
      droppedFileCount++;
    }
  }

  return { text: texts.join("\n"), parts, imageUrls, droppedImageCount, droppedFileCount };
}

function inputPartsFromPromptParts(parts: ResponsesUserPart[]): QgridInputPart[] | undefined {
  if (!parts.some((part) => part.type === "input_image")) return undefined;

  return parts.flatMap((part): QgridInputPart[] => {
    if (part.type === "input_image") return [{ type: "image", url: part.image_url }];

    return part.text ? [{ type: "text", text: part.text, text_elements: [] }] : [];
  });
}

function isImagePart(part: MessagePart): part is LanguageModelV3FilePart {
  return part.type === "file" && part.mediaType.toLowerCase().startsWith("image/");
}

const IMAGE_SIGNATURES: ReadonlyArray<{
  mediaType: string;
  bytes: readonly number[];
  base64: string;
}> = [
  { mediaType: "image/png", bytes: [0x89, 0x50, 0x4e, 0x47], base64: "iVBORw0KGgo" },
  { mediaType: "image/jpeg", bytes: [0xff, 0xd8, 0xff], base64: "/9j/" },
  { mediaType: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38], base64: "R0lGOD" },
  { mediaType: "image/webp", bytes: [0x52, 0x49, 0x46, 0x46], base64: "UklGR" },
];

export function sniffImageMediaType(data: Uint8Array | string): string | undefined {
  return IMAGE_SIGNATURES.find(({ bytes, base64 }) =>
    data instanceof Uint8Array
      ? bytes.every((byte, index) => data[index] === byte)
      : data.startsWith(base64),
  )?.mediaType;
}

// AI SDK image file part → URL the Responses API accepts (data:/http(s):), else undefined.
export function imageUrl(part: LanguageModelV3FilePart): string | undefined {
  const { data } = part;

  if (data instanceof URL) return /^https?:$/i.test(data.protocol) ? data.toString() : undefined;

  // Anthropic rejects a media type that does not match the bytes.
  const mediaType =
    part.mediaType.toLowerCase() === "image/*"
      ? (sniffImageMediaType(data) ?? "image/png")
      : part.mediaType;

  if (data instanceof Uint8Array) return `data:${mediaType};base64,${bytesToBase64(data)}`;

  if (/^(https?:|data:)/i.test(data)) return data;

  // Any other scheme is not base64 payload.
  return /^[a-z][a-z0-9+.-]*:/i.test(data) ? undefined : `data:${mediaType};base64,${data}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }

  const chunkSize = 0x8000;
  let binary = "";

  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }

  return btoa(binary);
}

const MAX_IMAGE_INPUT_DATA_URL_CHARS = 9_000_000;

export function assertImageInputFitsJsonTransport(
  imageUrls: string[],
  maxDataUrlChars = MAX_IMAGE_INPUT_DATA_URL_CHARS,
): void {
  const maxLabel = `${Math.floor(maxDataUrlChars / 1_000_000)}M`;
  let totalDataUrlChars = 0;

  for (const url of imageUrls) {
    if (!url.toLowerCase().startsWith("data:")) continue;
    totalDataUrlChars += url.length;

    if (url.length > maxDataUrlChars) {
      throw new Error(
        `qgrid: image input is too large for JSON transport (${url.length} chars). Compress or resize it before passing it to qgrid, for example as WebP/JPEG under ${maxLabel} total base64 data-url chars.`,
      );
    }
  }

  if (totalDataUrlChars > maxDataUrlChars) {
    throw new Error(
      `qgrid: image inputs are too large for JSON transport (${totalDataUrlChars} total chars). Compress or resize them before passing them to qgrid, for example as WebP/JPEG under ${maxLabel} total base64 data-url chars.`,
    );
  }
}

// --- shared helpers (used by both index.ts and logger.ts) ---

function extractTextContent(content: ModelMessage["content"]): string {
  if (!Array.isArray(content)) return content;
  const parts: string[] = [];

  for (const part of content) {
    if (part.type === "text") parts.push(part.text);
  }

  return parts.join("\n");
}

const primitiveErrorSchema = z.union([z.string(), z.number(), z.nan(), z.boolean(), z.bigint()]);

/** Formats an error cause (thrown value, abort reason, AI SDK error field) for a request log. */
export function getErrorMessage(cause: unknown): string {
  if (cause instanceof Error) return String(cause);

  if (cause === undefined || cause === null) return "unknown error";
  const primitive = primitiveErrorSchema.safeParse(cause);

  if (primitive.success) return String(primitive.data);

  try {
    return JSON.stringify(cause) ?? "unknown error";
  } catch {
    return "unknown error";
  }
}

// AI SDK telemetry delivers a string prompt as a trailing user message.
export function extractUserPrompt(messages: ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg?.role === "user") {
      return extractTextContent(msg.content);
    }
  }

  return "";
}

export function extractSystemPrompt(
  system: string | SystemModelMessage | SystemModelMessage[] | undefined,
): string | undefined {
  if (system === undefined || Array.isArray(system)) return undefined;

  // A string primitive is not an Object instance; a SystemModelMessage is.
  return system instanceof Object ? system.content : system;
}

type StoredHistoryMessage = {
  type: "message";
  role: "user" | "assistant";
  content: Array<{ type: "input_text" | "output_text"; text: string }>;
};

export function serializeHistory(messages: ModelMessage[] | undefined): string | undefined {
  if (!messages || messages.length === 0) return undefined;
  const sliced = messages.at(-1)?.role === "user" ? messages.slice(0, -1) : messages;
  const history: StoredHistoryMessage[] = [];

  for (const msg of sliced) {
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractTextContent(msg.content);

    if (text.length === 0) continue;
    history.push({
      type: "message",
      role: msg.role,
      content: [{ type: msg.role === "user" ? "input_text" : "output_text", text }],
    });
  }

  if (history.length === 0) return undefined;

  return JSON.stringify(history);
}

export function filterHistoryForStorage(history: PromptHistoryItem[]): string | undefined {
  const filtered = history.filter((item) => item.type === "message");

  return filtered.length > 0 ? JSON.stringify(filtered) : undefined;
}
