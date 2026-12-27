import { Buffer } from "node:buffer";

import { getLogger } from "@logtape/logtape";
import { z } from "zod";

import {
  type ProviderToolCall,
  type ToolInputEvent,
} from "../../utils/providers/common/provider-dispatcher";
import { jsonString, type JsonValue } from "../../utils/providers/common/provider-types";

// 응답(모델 출력) envelope 의 자원 한도. caller 스키마 전처리 한도(CALLER_SCHEMA_LIMITS)와 값이
// 같아 보여도 서로 다른 자원을 지키는 독립 상수다 — 스키마 깊이는 인스턴스 깊이를 bound 하지
// 않으므로(재귀 $ref 허용) 캘러 한도를 조정해도 응답 수용 기준이 따라 움직여선 안 된다.
const STRUCTURED_ENVELOPE_LIMITS = {
  maxUtf8Bytes: 512 * 1024,
  maxNodes: 20_000,
  maxDepth: 132,
} as const;

import {
  type ImageGenerationMetadata,
  type QgridContent,
  type QgridThreadCoord,
  type QgridTool,
  type QueryInput,
  type QueryOutput,
} from "./qgrid.types";

const logger = getLogger(["qgrid", "tool-emulation"]);

type EmulationResult = Omit<QueryOutput, "content" | "finishReason" | "runContext">;

type ToolCall = { toolName: string; args: string };

// envelope 는 {result: <union>} 한 겹 구조 — 스키마 근거는 tool-emulation-schema.ts 참조.
// answer 타입만 요청 형태에 따라 다르다: tools-only 는 string(그대로 반환),
// tools+jsonSchema 는 사용자 스키마의 JSON 값(JSON.stringify 로 반환).
function buildEnvelopeSchema(answerKind: AnswerKind) {
  return z.strictObject({
    result: z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("answer"),
        answer:
          answerKind === "text"
            ? z.string()
            : z.unknown().refine((answer) => answer !== null && answer !== undefined, {
                message: "answer must be non-null",
              }),
        toolCalls: z.null(),
      }),
      z.strictObject({
        action: z.literal("tool_call"),
        answer: z.null(),
        toolCalls: z
          .array(
            z.strictObject({
              toolName: z.string(),
              args: z.string(),
            }),
          )
          .min(1),
      }),
    ]),
  });
}

const TEXT_ENVELOPE = buildEnvelopeSchema("text");
const JSON_ENVELOPE = buildEnvelopeSchema("json");

type EnvelopeResponse =
  | { action: "answer"; answer: JsonValue; toolCalls: null }
  | { action: "tool_call"; answer: null; toolCalls: ToolCall[] };

export class ToolCallEmulationError extends Error {
  constructor(message: string) {
    super(`tool-call emulation: ${message}`);
    this.name = "ToolCallEmulationError";
  }
}

// Preserve image bytes and the provider's resolved MIME type.
interface EmulationImage {
  data: string;
  mediaType?: Extract<QgridContent, { type: "image" }>["mediaType"];
  revisedPrompt?: string | null;
  generation?: ImageGenerationMetadata;
}

// answer 인코딩 종류. envelope 디코더는 한 벌이고 이 값은 answer 브랜치의 타입과
// 최종 직렬화(text: 그대로 / json: JSON.stringify)만 가른다.
export type AnswerKind = "text" | "json";

export type ParsedToolEnvelope = EnvelopeResponse;

export interface EnvelopeParseCache {
  text: string;
  parsed: ParsedToolEnvelope;
}

interface ToolCallEmulationOptions {
  threadCoord?: QgridThreadCoord;
  images?: EmulationImage[];
  // 필수: 호출부가 answer 인코딩을 항상 명시해야 한다 (input.jsonSchema 유무로 판정).
  answerKind: AnswerKind;
  toolChoice?: QueryInput["toolChoice"];
  toolCallIdPrefix?: string;
  parsedEnvelope?: EnvelopeParseCache;
  // Set when the provider took `tools` natively: `result.text` is then the answer, not an envelope.
  nativeToolCalls?: ProviderToolCall[];
}

export function applyToolCallEmulation(
  result: EmulationResult,
  tools: QgridTool[] | undefined,
  options: ToolCallEmulationOptions,
): QueryOutput {
  const { threadCoord, images, answerKind, toolChoice, parsedEnvelope, nativeToolCalls } = options;

  const toolCallIdPrefix =
    options.toolCallIdPrefix ?? `call_${Math.random().toString(36).slice(2, 10)}`;

  const runContext = threadCoord ? { threadCoord } : undefined;

  if (!tools?.length) {
    return answerOutput(result, result.text, images, runContext);
  }

  if (nativeToolCalls) {
    if (nativeToolCalls.length) {
      const toolCalls = nativeToolCalls.map(({ toolName, input }) => ({ toolName, args: input }));

      return toolCallOutput(result, toolCalls, toolCallIdPrefix, images, runContext);
    }

    if (toolChoice === "required") throw missingToolCallError();

    // Commentary is left out of `text`, so a turn of commentary alone ends up here.
    if (!result.text) throw new ToolCallEmulationError("the model gave no answer and no tool call");

    return answerOutput(result, result.text, images, runContext);
  }

  const parsed =
    parsedEnvelope && parsedEnvelope.text === result.text
      ? parsedEnvelope.parsed
      : parseEnvelope(result.text, tools, answerKind);

  if (parsed.action === "tool_call") {
    return toolCallOutput(result, parsed.toolCalls, toolCallIdPrefix, images, runContext);
  }

  // Cold-spawn providers get the contract as prompt text only, so the model can still break it.
  if (toolChoice === "required") throw missingToolCallError();

  const textAnswer =
    answerKind === "text" ? jsonString(parsed.answer) : JSON.stringify(parsed.answer);

  if (textAnswer === undefined) {
    throw new ToolCallEmulationError("invalid tool envelope: answer must be a string");
  }

  return answerOutput(result, textAnswer, images, runContext);
}

function missingToolCallError(): ToolCallEmulationError {
  return new ToolCallEmulationError("a tool call was required, but the model answered");
}

function escapeJsonString(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/**
 * Rewrites a native text or tool-call stream as envelope text, the stream format qgrid clients
 * parse for every provider. A turn is either an answer or tool calls, as in the envelope itself.
 */
export function createEnvelopeWriter(answerKind: AnswerKind, write: (text: string) => void) {
  const answerQuote = answerKind === "text" ? '"' : "";
  let action: EnvelopeResponse["action"] | undefined;

  return {
    text(delta: string): void {
      if (action === "tool_call") return;

      if (!action) write(`{"result":{"action":"answer","answer":${answerQuote}`);
      action = "answer";
      write(answerKind === "text" ? escapeJsonString(delta) : delta);
    },

    toolInput(event: ToolInputEvent): void {
      if (action === "answer") return;

      if (event.type === "start") {
        write(action ? "," : '{"result":{"action":"tool_call","answer":null,"toolCalls":[');
        action = "tool_call";
        write(`{"toolName":${JSON.stringify(event.toolName)},"args":"`);
      } else if (event.type === "delta") {
        write(escapeJsonString(event.delta));
      } else {
        write('"}');
      }
    },

    end(): void {
      if (action === "answer") write(`${answerQuote},"toolCalls":null}}`);

      if (action === "tool_call") write("]}}");
    },
  };
}

export function isToolCallEnvelope(
  text: string,
  tools: QgridTool[],
  answerKind: AnswerKind,
  onParsed?: (cache: EnvelopeParseCache) => void,
): boolean {
  const parsed = parseEnvelope(text, tools, answerKind);
  onParsed?.({ text, parsed });

  return parsed.action === "tool_call";
}

function parseEnvelope(text: string, tools: QgridTool[], answerKind: AnswerKind) {
  let value: JsonValue;

  if (Buffer.byteLength(text, "utf8") > STRUCTURED_ENVELOPE_LIMITS.maxUtf8Bytes) {
    throw new ToolCallEmulationError(
      `tool envelope exceeds UTF-8 byte limit of ${STRUCTURED_ENVELOPE_LIMITS.maxUtf8Bytes}`,
    );
  }

  try {
    value = JSON.parse(text);
  } catch (error) {
    // 관용 폴백 없음. grok 은 envelope 이 structured output 으로 강제되므로 여기 도달한
    // 비 JSON 은 버그다. anthropic 은 계약을 프롬프트로만 안내하므로(SON-532) 비 JSON 이
    // "예상 가능한 모델 실패"지만, 그래도 구제하지 않는다 — 과거의 텍스트 구제는 퇴화
    // 봉투를 답변으로 흘려보내 조용한 오염을 만들었다(2026-07 medpath, 13.5k 건).
    // 정직한 실패가 보여야 소비자가 재시도하거나 근본 원인을 고친다.
    // 진단에는 위반 원문의 머리가 필요하다(SON-495 전례) — parse 에러 위치만으로는
    // "프로즈로 답했는지 / 펜스가 남았는지 / JSON 이 잘렸는지"를 구분할 수 없다.
    const head = JSON.stringify(text.slice(0, 200));
    logger.warn(
      `tool envelope parse failed: ${error instanceof Error ? error.message : String(error)}; head=${head}`,
    );
    throw new ToolCallEmulationError(
      `invalid tool envelope (response is not JSON — the model ignored the envelope contract; retry is the caller's decision): ${error instanceof Error ? error.message : String(error)}; response head: ${head}`,
    );
  }

  assertStructuredEnvelopeComplexity(value);
  const schema = answerKind === "text" ? TEXT_ENVELOPE : JSON_ENVELOPE;
  const validation = schema.safeParse(value);

  if (!validation.success) {
    const issue = validation.error.issues[0];
    const path = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
    const detail = issue?.message ?? "unknown validation issue";
    // valid JSON 이지만 계약 위반인 경우에도 원문 머리를 남긴다 — zod 경로만으로는
    // "키 생략인지 / 래퍼로 감쌌는지 / 타입이 틀렸는지"의 실물을 볼 수 없다.
    const head = JSON.stringify(text.slice(0, 200));
    logger.warn(`tool envelope validation failed${path}: ${detail}; head=${head}`);
    throw new ToolCallEmulationError(
      `invalid tool envelope${path}: ${detail}; response head: ${head}`,
    );
  }

  // SAFETY: schema.safeParse(value) succeeded above, so value matches { result: EnvelopeResponse }.
  // Zod clones JSON objects and drops own "__proto__" keys, so the validated raw value is returned
  // to preserve the caller's exact structured answer.
  const response = (value as { result: EnvelopeResponse }).result;

  if (response.action === "tool_call") {
    const unknownTool = findUnknownTool(response.toolCalls, tools);

    if (unknownTool !== undefined) {
      throw new ToolCallEmulationError(`unknown emulated tool: ${unknownTool}`);
    }
  }

  return response;
}

function toolCallOutput(
  result: EmulationResult,
  toolCalls: ToolCall[],
  toolCallIdPrefix: string,
  images: EmulationImage[] | undefined,
  runContext: QueryOutput["runContext"],
): QueryOutput {
  return {
    ...result,
    content: appendImages(
      toolCalls.map((toolCall, index) => ({
        type: "tool-call",
        toolCallId: `${toolCallIdPrefix}_${index}`,
        toolName: toolCall.toolName,
        input: toolCall.args,
      })),
      images,
    ),
    finishReason: "tool-calls",
    runContext,
  };
}

function answerOutput(
  result: EmulationResult,
  text: string,
  images: EmulationImage[] | undefined,
  runContext: QueryOutput["runContext"],
): QueryOutput {
  return {
    ...result,
    text,
    content: appendImages([{ type: "text", text }], images),
    finishReason: "stop",
    runContext,
  };
}

function findUnknownTool(toolCalls: ToolCall[], tools: QgridTool[]): string | undefined {
  const knownToolNames = new Set(tools.map((tool) => tool.name));

  return toolCalls.find((toolCall) => !knownToolNames.has(toolCall.toolName))?.toolName;
}

function appendImages(content: QgridContent[], images?: EmulationImage[]): QgridContent[] {
  if (!images?.length) return content;

  return [
    ...content,
    ...images.map((image): QgridContent => {
      const part: Extract<QgridContent, { type: "image" }> = {
        type: "image",
        data: image.data,
        revisedPrompt: image.revisedPrompt ?? null,
      };

      if (image.mediaType) part.mediaType = image.mediaType;

      if (image.generation) part.generation = image.generation;

      return part;
    }),
  ];
}

function assertStructuredEnvelopeComplexity(root: JsonValue): void {
  const maxDepth = STRUCTURED_ENVELOPE_LIMITS.maxDepth;
  const stack: Array<{ value: JsonValue | undefined; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;

    if (nodes > STRUCTURED_ENVELOPE_LIMITS.maxNodes) {
      throw new ToolCallEmulationError(
        `structured-output envelope exceeds node limit of ${STRUCTURED_ENVELOPE_LIMITS.maxNodes}`,
      );
    }

    if (current.depth > maxDepth) {
      throw new ToolCallEmulationError(
        `structured-output envelope exceeds depth limit of ${maxDepth}`,
      );
    }

    // JSON.parse turns out-of-range literals such as 1e999 into ±Infinity; it never yields NaN.
    if (current.value === Infinity || current.value === -Infinity) {
      throw new ToolCallEmulationError("answer must be valid JSON");
    }

    // Only JSON arrays and objects are Object instances; primitives and null are leaves.
    if (!(current.value instanceof Object)) continue;

    for (const value of Object.values(current.value)) {
      stack.push({ value, depth: current.depth + 1 });
    }
  }
}
