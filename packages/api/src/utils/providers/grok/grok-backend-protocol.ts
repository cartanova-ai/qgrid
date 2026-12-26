import { promisify } from "node:util";
import { zstdCompress } from "node:zlib";

import { z } from "zod";

import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  jsonString,
} from "../common/provider-types";
import { type GrokReasoningEffort } from "./grok-constants";

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

export type GrokInputContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string }
  | { type: "output_text"; text: string };

export type GrokInputItem =
  | { type: "message"; role: "user" | "assistant"; content: string | GrokInputContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string; id?: string }
  | { type: "function_call_output"; call_id: string; output: string | GrokInputContentPart[] }
  | {
      type: "reasoning";
      id?: string;
      summary?: Array<{ type: "summary_text"; text: string }>;
      encrypted_content?: string;
    };

export type GrokFunctionTool = {
  type: "function";
  name: string;
  description?: string;
  parameters: JsonValue;
  strict: boolean;
};

export type GrokTool =
  | GrokFunctionTool
  | { type: "web_search" }
  | { type: "x_search" }
  // Server-side Grok Imagine tool; results arrive as `image_generation_call` output items.
  | { type: "image_generation" };

export type GrokToolChoice = "auto" | "none" | "required" | { type: "function"; name: string };

export interface GrokResponsesOptions {
  model: string;
  /** Sent as the first `input` item; grok-build never uses `instructions`. */
  systemPrompt?: string;
  /** Full conversation history; qgrid replays it every turn (`store: false`). */
  history: readonly GrokInputItem[];
  /** grok-build sends the conversation id here. */
  promptCacheKey: string;
  effort: GrokReasoningEffort;
  outputSchema?: { name?: string; schema: JsonValue };
  tools?: readonly GrokTool[];
  toolChoice?: GrokToolChoice;
  maxOutputTokens?: number;
}

export type GrokInputWireItem =
  | { type: "message"; role: "system"; content: string }
  | Exclude<GrokInputItem, { type: "reasoning" }>
  | {
      type: "reasoning";
      id?: string;
      summary: Array<{ type: "summary_text"; text: string }>;
      encrypted_content: string;
    };

export interface GrokResponsesRequest {
  include: ["reasoning.encrypted_content", "no_inline_citations"];
  input: GrokInputWireItem[];
  model: string;
  prompt_cache_key: string;
  reasoning: { effort: GrokReasoningEffort; summary: "concise" };
  store: false;
  stream: true;
  text?: {
    format: { type: "json_schema"; name: string; strict: true; schema: JsonValue };
  };
  tools?: GrokTool[];
  tool_choice?: GrokToolChoice;
  max_output_tokens?: number;
}

export const GROK_DEFAULT_OUTPUT_SCHEMA_NAME = "qgrid_output";

function replayItem(item: GrokInputItem): GrokInputWireItem | undefined {
  if (item.type !== "reasoning") return item;

  // With store:false the proxy cannot resolve a reasoning item by id; without the encrypted
  // payload (for example reasoning from another account) the item is dropped, not replayed.
  if (!item.encrypted_content) return undefined;

  const replayed: Extract<GrokInputWireItem, { type: "reasoning" }> = {
    type: "reasoning",
    summary: item.summary ?? [],
    encrypted_content: item.encrypted_content,
  };

  if (item.id) replayed.id = item.id;

  return replayed;
}

/** Builds the `/responses` body in the key order of the 1.0.60 golden capture. */
export function buildGrokResponsesRequest(options: GrokResponsesOptions): GrokResponsesRequest {
  if (!options.model) throw new TypeError("Grok model is required");

  if (!options.promptCacheKey) throw new TypeError("Grok prompt_cache_key is required");

  if (
    options.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0)
  )
    throw new TypeError("maxOutputTokens must be a positive integer");

  const input: GrokInputWireItem[] = [];

  if (options.systemPrompt)
    input.push({ type: "message", role: "system", content: options.systemPrompt });

  for (const item of options.history) {
    const wire = replayItem(item);

    if (wire) input.push(wire);
  }

  const request: GrokResponsesRequest = {
    include: ["reasoning.encrypted_content", "no_inline_citations"],
    input,
    model: options.model,
    prompt_cache_key: options.promptCacheKey,
    reasoning: { effort: options.effort, summary: "concise" },
    store: false,
    stream: true,
  };

  if (options.outputSchema) {
    request.text = {
      format: {
        type: "json_schema",
        name: options.outputSchema.name ?? GROK_DEFAULT_OUTPUT_SCHEMA_NAME,
        strict: true,
        schema: options.outputSchema.schema,
      },
    };
  }

  if (options.tools?.length) request.tools = [...options.tools];

  if (options.toolChoice !== undefined) request.tool_choice = options.toolChoice;

  if (options.maxOutputTokens !== undefined) request.max_output_tokens = options.maxOutputTokens;

  return request;
}

export interface GrokEncodedBody {
  bytes: Uint8Array<ArrayBuffer>;
  contentEncoding: "zstd" | undefined;
}

const zstdCompressAsync = promisify(zstdCompress);

/** zstd-compressed JSON body, as the 1.0.60 binary sends it (`content-encoding: zstd`). */
export async function encodeGrokRequestBody(
  body: GrokResponsesRequest,
): Promise<GrokEncodedBody & { contentEncoding: "zstd" }> {
  const compressed = await zstdCompressAsync(Buffer.from(JSON.stringify(body), "utf8"));

  const bytes =
    compressed.buffer instanceof ArrayBuffer
      ? new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength)
      : new Uint8Array(compressed);

  return {
    bytes,
    contentEncoding: "zstd",
  };
}

/** Plain JSON body; the proxy accepts it too (U0 item 1). */
export function encodeGrokRequestBodyPlain(
  body: GrokResponsesRequest,
): GrokEncodedBody & { contentEncoding: undefined } {
  return { bytes: new TextEncoder().encode(JSON.stringify(body)), contentEncoding: undefined };
}

// ---------------------------------------------------------------------------
// SSE events
// ---------------------------------------------------------------------------

export class GrokProtocolError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "GrokProtocolError";
    this.code = code;
  }
}

export interface GrokUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  numSourcesUsed?: number;
  numServerSideToolsUsed?: number;
  /** 1 tick = GROK_USD_PER_TICK USD. */
  costInUsdTicks?: number;
  /** Live context size (`context_details`), distinct from cumulative input tokens. */
  contextInputTokens?: number;
  contextOutputTokens?: number;
}

export type GrokOutputItem = { type: string } & JsonObject;

export type GrokNormalizedEvent =
  | { type: "created"; responseId?: string; model?: string }
  | { type: "text-delta"; text: string; itemId?: string }
  | { type: "reasoning-summary-delta"; text: string; itemId?: string }
  | { type: "output-item"; item: GrokOutputItem; completed: boolean }
  | {
      type: "completed";
      terminal: true;
      responseId: string;
      model?: string;
      usage?: GrokUsage;
      output?: GrokOutputItem[];
    }
  | {
      type: "incomplete";
      terminal: true;
      responseId: string;
      reason?: string;
      model?: string;
      usage?: GrokUsage;
    }
  | { type: "error"; terminal: true; error: GrokProtocolError };

const count = z.number().int().nonnegative();

const WireUsage = z.object({
  input_tokens: count.optional(),
  input_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
  output_tokens: count.optional(),
  output_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
  total_tokens: count.optional(),
  num_sources_used: count.optional(),
  num_server_side_tools_used: count.optional(),
  cost_in_usd_ticks: count.optional(),
  context_details: z
    .object({ input_tokens: count.optional(), output_tokens: count.optional() })
    .nullish(),
});

export function grokUsageFrom(usage: z.infer<typeof WireUsage>): GrokUsage {
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;

  const result: GrokUsage = {
    inputTokens,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    outputTokens,
    reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
    totalTokens: usage.total_tokens ?? inputTokens + outputTokens,
  };

  if (usage.num_sources_used !== undefined) result.numSourcesUsed = usage.num_sources_used;

  if (usage.num_server_side_tools_used !== undefined) {
    result.numServerSideToolsUsed = usage.num_server_side_tools_used;
  }

  if (usage.cost_in_usd_ticks !== undefined) result.costInUsdTicks = usage.cost_in_usd_ticks;

  if (usage.context_details?.input_tokens !== undefined) {
    result.contextInputTokens = usage.context_details.input_tokens;
  }

  if (usage.context_details?.output_tokens !== undefined) {
    result.contextOutputTokens = usage.context_details.output_tokens;
  }

  return result;
}

export interface GrokRawSSEEvent {
  event?: string;
  data: string;
}

function asOutputItem(value: JsonValue): GrokOutputItem | undefined {
  if (!isJsonObject(value)) return undefined;

  if (jsonString(value.type) === undefined) return undefined;

  // SAFETY: `value` is a JsonObject whose `type` property was verified to be a string; all nested
  // fields already came from JSON.parse so they are valid JsonValues without recursive cloning.
  return value as GrokOutputItem;
}

function optionalStringField(obj: JsonObject, key: string): string | undefined {
  const value = obj[key];

  if (value === undefined) return undefined;
  const text = jsonString(value);

  if (text === undefined) {
    throw new GrokProtocolError(`Unexpected Grok SSE event shape: ${key} must be a string`);
  }

  return text;
}

function nullishStringField(obj: JsonObject, key: string): string | undefined {
  const value = obj[key];

  if (value === undefined || value === null) return undefined;
  const text = jsonString(value);

  if (text === undefined) {
    throw new GrokProtocolError(`Unexpected Grok SSE event shape: ${key} must be a string`);
  }

  return text;
}

function optionalObjectField(obj: JsonObject, key: string): JsonObject | undefined {
  const value = obj[key];

  if (value === undefined) return undefined;

  if (!isJsonObject(value)) {
    throw new GrokProtocolError(`Unexpected Grok SSE event shape: ${key} must be an object`);
  }

  return value;
}

function nullishObjectField(obj: JsonObject, key: string): JsonObject | undefined {
  const value = obj[key];

  if (value === undefined || value === null) return undefined;

  if (!isJsonObject(value)) {
    throw new GrokProtocolError(`Unexpected Grok SSE event shape: ${key} must be an object`);
  }

  return value;
}

function parseResponseUsage(response: JsonObject | undefined): GrokUsage | undefined {
  const rawUsage = response?.usage;

  if (rawUsage === undefined || rawUsage === null) return undefined;
  const parsed = WireUsage.safeParse(rawUsage);

  if (!parsed.success) {
    throw new GrokProtocolError(`Unexpected Grok SSE event shape: ${parsed.error.message}`);
  }

  return grokUsageFrom(parsed.data);
}

function parseResponseOutput(response: JsonObject | undefined): GrokOutputItem[] | undefined {
  const rawOutput = response?.output;

  if (rawOutput === undefined) return undefined;

  if (!Array.isArray(rawOutput)) {
    throw new GrokProtocolError(
      "Unexpected Grok SSE event shape: response.output must be an array",
    );
  }

  const items: GrokOutputItem[] = [];

  for (const entry of rawOutput) {
    const item = asOutputItem(entry);

    if (!item) {
      throw new GrokProtocolError(
        "Unexpected Grok SSE event shape: response.output item must be an object with string type",
      );
    }

    items.push(item);
  }

  return items;
}

/**
 * Normalizes one SSE block. Returns `undefined` for well-formed events that carry nothing a
 * caller consumes (`response.in_progress`, part/done bookkeeping). Terminal events are
 * `response.completed | response.incomplete | response.failed | error`; the proxy does not
 * send `[DONE]`, and a `[DONE]` sentinel is ignored if one ever appears.
 */
export function normalizeGrokEvent(raw: GrokRawSSEEvent): GrokNormalizedEvent | undefined {
  if (raw.data.trim() === "[DONE]") return undefined;
  let json: JsonValue;

  try {
    // JSON.parse without a reviver yields only JSON values.
    json = JSON.parse(raw.data);
  } catch (error) {
    throw new GrokProtocolError(`Invalid Grok SSE JSON: ${String(error)}`);
  }

  if (!isJsonObject(json)) {
    throw new GrokProtocolError("Unexpected Grok SSE event shape: expected object");
  }

  // An SSE `event:` line names the type when the payload object omits it.
  const rawType = json.type;
  const type = rawType === undefined ? raw.event : jsonString(rawType);

  if (type === undefined) {
    throw new GrokProtocolError("Unexpected Grok SSE event shape: missing event type");
  }

  switch (type) {
    case "response.output_text.delta": {
      const delta = optionalStringField(json, "delta");

      if (delta === undefined) return undefined;
      const itemId = optionalStringField(json, "item_id");

      return itemId
        ? { type: "text-delta", text: delta, itemId }
        : { type: "text-delta", text: delta };
    }

    case "response.reasoning_summary_text.delta": {
      const delta = optionalStringField(json, "delta");

      if (delta === undefined) return undefined;
      const itemId = optionalStringField(json, "item_id");

      return itemId
        ? { type: "reasoning-summary-delta", text: delta, itemId }
        : { type: "reasoning-summary-delta", text: delta };
    }

    case "response.in_progress":
    case "response.content_part.added":
    case "response.content_part.done":
    case "response.output_text.done":
    case "response.reasoning_summary_part.added":
    case "response.reasoning_summary_part.done":
    case "response.reasoning_summary_text.done":
      return undefined;

    case "response.output_item.added":
    case "response.output_item.done": {
      const rawItem = json.item;

      if (rawItem === undefined) return undefined;
      const item = asOutputItem(rawItem);

      if (!item) {
        throw new GrokProtocolError(
          "Unexpected Grok SSE event shape: item must be an object with string type",
        );
      }

      return {
        type: "output-item",
        item,
        completed: type === "response.output_item.done",
      };
    }

    case "response.created": {
      const response = optionalObjectField(json, "response");
      const created: GrokNormalizedEvent = { type: "created" };
      const responseId = response ? optionalStringField(response, "id") : undefined;
      const model = response ? optionalStringField(response, "model") : undefined;

      if (responseId) created.responseId = responseId;

      if (model) created.model = model;

      return created;
    }

    case "response.completed": {
      const response = optionalObjectField(json, "response");
      const usage = parseResponseUsage(response);
      const output = parseResponseOutput(response);
      const responseId = response ? (optionalStringField(response, "id") ?? "") : "";
      const model = response ? optionalStringField(response, "model") : undefined;

      const completed: GrokNormalizedEvent = {
        type: "completed",
        terminal: true,
        responseId,
      };

      if (model) completed.model = model;

      if (usage) completed.usage = usage;

      if (output) completed.output = output;

      return completed;
    }

    case "response.incomplete": {
      const response = optionalObjectField(json, "response");
      const usage = parseResponseUsage(response);

      const incompleteDetails = response
        ? nullishObjectField(response, "incomplete_details")
        : undefined;

      const reason = incompleteDetails
        ? optionalStringField(incompleteDetails, "reason")
        : undefined;

      const responseId = response ? (optionalStringField(response, "id") ?? "") : "";
      const model = response ? optionalStringField(response, "model") : undefined;

      const incomplete: GrokNormalizedEvent = {
        type: "incomplete",
        terminal: true,
        responseId,
      };

      if (reason) incomplete.reason = reason;

      if (model) incomplete.model = model;

      if (usage) incomplete.usage = usage;

      return incomplete;
    }

    case "response.failed":
    case "error": {
      const response = optionalObjectField(json, "response");

      const nested =
        nullishObjectField(json, "error") ??
        (response ? nullishObjectField(response, "error") : undefined);

      const message =
        (nested ? optionalStringField(nested, "message") : undefined) ??
        optionalStringField(json, "message") ??
        `Grok stream ended with ${type}`;

      const code =
        (nested ? optionalStringField(nested, "code") : undefined) ??
        nullishStringField(json, "code");

      return { type: "error", terminal: true, error: new GrokProtocolError(message, code) };
    }

    default:
      return undefined;
  }
}

function parseSSEBlock(
  source: string,
  blockStart: number,
  blockEnd: number,
): GrokRawSSEEvent | undefined {
  let firstData: string | undefined;
  let extraData: string[] | undefined;
  let event: string | undefined;
  let lineStart = blockStart;

  while (lineStart <= blockEnd) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl === -1 || nl > blockEnd ? blockEnd : nl;

    if (lineEnd > lineStart && source.charCodeAt(lineStart) !== 0x3a) {
      const colon = source.indexOf(":", lineStart);
      const hasColon = colon !== -1 && colon < lineEnd;
      const field = source.slice(lineStart, hasColon ? colon : lineEnd);
      let valueStart = hasColon ? colon + 1 : lineEnd;

      if (valueStart < lineEnd && source.charCodeAt(valueStart) === 0x20) valueStart++;

      if (field === "data") {
        const value = source.slice(valueStart, lineEnd);

        if (firstData === undefined) {
          firstData = value;
        } else {
          if (!extraData) extraData = [firstData];
          extraData.push(value);
        }
      } else if (field === "event") {
        event = source.slice(valueStart, lineEnd);
      }
    }

    if (nl === -1 || nl >= blockEnd) break;
    lineStart = nl + 1;
  }

  if (firstData === undefined) return undefined;

  const parsed: GrokRawSSEEvent = { data: extraData ? extraData.join("\n") : firstData };

  if (event !== undefined) parsed.event = event;

  return parsed;
}

/** Splits a byte stream into SSE blocks across arbitrary UTF-8/chunk boundaries. */
export async function* parseGrokSSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<GrokRawSSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let cursor = 0;
  // A trailing CR may be the first half of a CRLF split across chunks; hold it back.
  let pending = "";
  let first = true;
  let completed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      let chunk = pending + decoder.decode(value, { stream: !done });
      pending = "";

      if (first && chunk.length) {
        if (chunk.startsWith("\uFEFF")) chunk = chunk.slice(1);
        first = false;
      }

      if (!done && chunk.endsWith("\r")) {
        pending = "\r";
        chunk = chunk.slice(0, -1);
      }

      if (chunk.includes("\r")) {
        chunk = chunk.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      }

      buffer += chunk;
      let index: number;

      while ((index = buffer.indexOf("\n\n", cursor)) >= 0) {
        const block = parseSSEBlock(buffer, cursor, index);
        cursor = index + 2;

        if (block) yield block;
      }

      if (cursor > 0) {
        buffer = cursor < buffer.length ? buffer.slice(cursor) : "";
        cursor = 0;
      }

      if (done) {
        completed = true;
        break;
      }
    }

    if (buffer.trim()) {
      const block = parseSSEBlock(buffer, 0, buffer.length);

      if (block) yield block;
    }
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Normalized stream that ends at the first terminal event and rejects a truncated stream. */
export async function* normalizeGrokSSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<GrokNormalizedEvent> {
  for await (const raw of parseGrokSSE(body)) {
    const event = normalizeGrokEvent(raw);

    if (!event) continue;
    yield event;

    if ("terminal" in event) return;
  }

  throw new GrokProtocolError("Grok SSE connection closed before a terminal event");
}

// ---------------------------------------------------------------------------
// Response headers and HTTP errors
// ---------------------------------------------------------------------------

type HeaderSource = Headers | Readonly<Record<string, string | undefined>>;

function headerValue(headers: HeaderSource, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);

  return key === undefined ? undefined : headers[key];
}

function integerHeader(headers: HeaderSource, name: string): number | undefined {
  const value = headerValue(headers, name)?.trim();

  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** `Retry-After` as whole seconds (delta-seconds or HTTP-date). Uncapped; callers clamp. */
export function parseRetryAfterSec(
  headers: HeaderSource,
  now: number = Date.now(),
): number | undefined {
  const value = headerValue(headers, "retry-after")?.trim();

  if (!value) return undefined;

  if (/^\d+$/.test(value)) return Number(value);
  const date = Date.parse(value);

  if (Number.isNaN(date)) return undefined;

  return Math.max(0, Math.ceil((date - now) / 1000));
}

export function parseShouldRetry(headers: HeaderSource): boolean | undefined {
  const value = headerValue(headers, "x-should-retry")?.trim().toLowerCase();

  if (value === "true") return true;

  if (value === "false") return false;

  return undefined;
}

export interface GrokResponseHeaderInfo {
  contextWindow?: number;
  maxCompletionTokens?: number;
  modelsEtag?: string;
  requestId?: string;
  rateLimitLimitTokens?: number;
  rateLimitRemainingTokens?: number;
  rateLimitLimitRequests?: number;
  rateLimitRemainingRequests?: number;
  /** `x-zero-data-retention: true`: the account has Zero Data Retention on (U0, plan §11). */
  zeroDataRetention?: boolean;
}

/** Response headers grok-build reads (client.rs:187-224) plus the observed rate-limit set. */
export function readGrokResponseHeaders(headers: HeaderSource): GrokResponseHeaderInfo {
  const zdr = headerValue(headers, "x-zero-data-retention")?.trim().toLowerCase();

  const entries: Array<[keyof GrokResponseHeaderInfo, number | string | boolean | undefined]> = [
    ["contextWindow", integerHeader(headers, "x-grok-context-window")],
    ["maxCompletionTokens", integerHeader(headers, "x-grok-max-completion-tokens")],
    ["modelsEtag", headerValue(headers, "x-models-etag")],
    ["requestId", headerValue(headers, "x-request-id")],
    ["rateLimitLimitTokens", integerHeader(headers, "x-ratelimit-limit-tokens")],
    ["rateLimitRemainingTokens", integerHeader(headers, "x-ratelimit-remaining-tokens")],
    ["rateLimitLimitRequests", integerHeader(headers, "x-ratelimit-limit-requests")],
    ["rateLimitRemainingRequests", integerHeader(headers, "x-ratelimit-remaining-requests")],
    ["zeroDataRetention", zdr === "true" ? true : zdr === "false" ? false : undefined],
  ];

  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

export type GrokHttpErrorKind =
  | "auth"
  | "version_gate"
  | "rate_limited"
  | "quota_exhausted"
  | "entitlement"
  | "content_policy"
  | "invalid_request"
  | "transient"
  | "permanent";

export interface GrokHttpErrorClassification {
  kind: GrokHttpErrorKind;
  status: number;
  retryAfterSec?: number;
  code?: string;
  message?: string;
  /** `x-should-retry` override from the server; callers must honor it over `kind`. */
  shouldRetry?: boolean;
  /** Minimum CLI version named by a 426 body. */
  minClientVersion?: string;
}

const MAX_ERROR_MESSAGE_LENGTH = 500;
const SUBSCRIPTION_CODE_PATTERN = /subscription:[a-z0-9][a-z0-9_.-]*/i;

/**
 * xAI answers 403 both for account denials and for refused content, with no documented field that
 * tells them apart. Matches a safety-check report, or a canned refusal opening the message;
 * anything else stays an entitlement failure.
 */
const CONTENT_REFUSAL_PATTERN =
  /content violates usage guidelines|\bSAFETY_CHECK_TYPE_|^i['’]m sorry, (?:but )?i can(?:['’]t|not) (?:help|assist) with (?:that|this)\b/i;

const ErrorObject = z.looseObject({
  code: z.string().optional(),
  message: z.string().optional(),
  type: z.string().optional(),
});

const ErrorBody = z.looseObject({
  code: z.string().optional(),
  message: z.string().optional(),
  error: z.union([z.string(), ErrorObject]).optional(),
});

interface GrokErrorBody {
  code?: string;
  message?: string;
}

function parseErrorBody(bodyText: string): GrokErrorBody {
  let json: JsonValue;

  try {
    // JSON.parse without a reviver yields only JSON values.
    json = JSON.parse(bodyText);
  } catch {
    return bodyText.trim() ? { message: bodyText.trim() } : {};
  }

  const parsed = ErrorBody.safeParse(json);

  if (!parsed.success) return bodyText.trim() ? { message: bodyText.trim() } : {};
  const { error } = parsed.data;
  const errorText = z.string().safeParse(error).data;
  const errorObject = ErrorObject.safeParse(error).data;
  const code = parsed.data.code ?? errorObject?.code;
  const message = errorText ?? errorObject?.message ?? parsed.data.message;
  const body: GrokErrorBody = {};

  if (code) body.code = code;

  if (message) body.message = message;

  return body;
}

/**
 * Classifies a non-2xx proxy or api.x.ai response. Pass `status = 0` for a network failure.
 * The body is not trusted to be JSON.
 */
export function classifyGrokHttpError(
  status: number,
  bodyText: string,
  headers: HeaderSource,
): GrokHttpErrorClassification {
  const body = parseErrorBody(bodyText);

  const message =
    body.message === undefined ? undefined : body.message.slice(0, MAX_ERROR_MESSAGE_LENGTH);

  const shouldRetry = parseShouldRetry(headers);
  const retryAfterSec = parseRetryAfterSec(headers);

  const base: Omit<GrokHttpErrorClassification, "kind"> = { status };

  if (body.code) base.code = body.code;

  if (message !== undefined) base.message = message;

  if (shouldRetry !== undefined) base.shouldRetry = shouldRetry;

  if (retryAfterSec !== undefined) base.retryAfterSec = retryAfterSec;

  const subscriptionCode = SUBSCRIPTION_CODE_PATTERN.exec(bodyText)?.[0];

  if (status === 401) return { kind: "auth", ...base };

  if (status === 426) {
    const minClientVersion = /\bversion\s+(\d+\.\d+\.\d+)\s+or later/i.exec(bodyText)?.[1];
    const gate: GrokHttpErrorClassification = { kind: "version_gate", ...base };

    if (minClientVersion) gate.minClientVersion = minClientVersion;

    return gate;
  }

  if (status === 429) {
    if (subscriptionCode) return { kind: "quota_exhausted", ...base, code: subscriptionCode };

    return { kind: "rate_limited", ...base };
  }

  if (status === 403) {
    const refused = CONTENT_REFUSAL_PATTERN.test(body.message ?? "");

    return { kind: refused ? "content_policy" : "entitlement", ...base };
  }

  if (status === 400 || status === 422) return { kind: "invalid_request", ...base };

  if (status === 0 || status === 408 || status >= 500) return { kind: "transient", ...base };

  return { kind: "permanent", ...base };
}
