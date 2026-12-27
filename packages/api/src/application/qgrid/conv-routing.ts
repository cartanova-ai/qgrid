import { createHash, randomUUID } from "node:crypto";

/**
 * conv-routing — 대화 연속성(cache affinity) 좌표 검증/구성.
 *
 * 모든 turn은 현재 input과 전체 history를 전달한다.
 * Direct provider(OpenAI, Grok)의 epoch=-1 좌표는 system/model hash와 opaque affinity를 검증한 뒤
 * token 선택과 prompt-cache 힌트로만 사용한다.
 */
import {
  type ReuseThreadCoord,
  type SessionPinHint,
} from "../../utils/providers/common/provider-dispatcher";
import {
  isJsonObject,
  type JsonValue,
  type ProviderId,
  type UserInput,
} from "../../utils/providers/common/provider-types";
import { type QgridThreadCoord, type QueryInput, type QgridToolResultInput } from "./qgrid.types";

function parseHistoryJson(rawHistory: string): Array<JsonValue> {
  const parsed: JsonValue = JSON.parse(rawHistory);

  if (!Array.isArray(parsed)) {
    throw new TypeError("history must be a JSON array");
  }

  return parsed;
}

export function systemHash(system?: string, modelNamespace?: string): string {
  return createHash("sha256")
    .update(modelNamespace === undefined ? (system ?? "") : `${modelNamespace}\0${system ?? ""}`)
    .digest("hex")
    .slice(0, 16);
}

// tool 결과를 다음 turn 의 input text 로 변환 (provider 입력은 UserInput 만 받음).
function toolResultsToText(toolResults: QgridToolResultInput[]): string {
  const lines = toolResults.map((tr) => {
    const name = tr.toolName ? ` (${tr.toolName})` : "";
    const errMark = tr.isError ? " [error]" : "";

    return `Tool result for call ${tr.toolCallId}${name}${errMark}: ${tr.output}`;
  });

  return lines.join("\n");
}

export interface ConvDecision {
  // 매 turn의 현재 user/tool input.
  coldInput: Array<UserInput>;
  // 매 turn에 다시 전달할 전체 history.
  coldHistory?: Array<JsonValue>;
  // 이 요청 시점의 system 해시 (응답에서 thread 좌표 발급 시 사용).
  systemHash: string;
  // Direct-provider cache affinity. Presence marks the epoch=-1 coordinate semantics.
  promptCacheKey?: string;
  preferredTokenId?: number;
}

// HTTPS direct transport 로 prompt_cache_key affinity 를 쓰는 provider.
export type DirectProviderId = Extract<ProviderId, "openai" | "grok">;

const OPAQUE_AFFINITY_KEY_RE = /^[0-9a-f]{64}$/;

export interface ConvRoutingOptions {
  directProvider?: DirectProviderId;
  // 보통 `<provider>/<model>`. 같은 system 이라도 provider/model 이 다르면 좌표를 공유하지 않는다.
  modelNamespace?: string;
}

// 입력과 전체 history를 구성하고, 검증된 direct-provider cache affinity만 부가한다.
export function decideConvRouting(
  input: QueryInput,
  options: ConvRoutingOptions = {},
): ConvDecision {
  const directProvider = options.directProvider;

  const modelNamespace =
    directProvider === undefined
      ? undefined
      : (options.modelNamespace ?? input.model ?? directProvider);

  const sysHash = systemHash(input.system, modelNamespace);
  const history = input.history ? parseHistoryJson(input.history) : undefined;
  const coord = input.runContext?.threadCoord;
  const isToolLoop = Boolean(input.tools?.length) || Boolean(input.toolResults?.length);

  let cacheKey: string | undefined;
  let directCoordEligible = false;

  if (directProvider !== undefined) {
    if (input.cacheAffinityKey !== undefined) {
      cacheKey = input.cacheAffinityKey;
      directCoordEligible =
        coord?.epoch === -1 &&
        coord.systemHash === sysHash &&
        coord.threadId === input.cacheAffinityKey;
    } else if (isToolLoop) {
      if (
        coord?.epoch === -1 &&
        coord.systemHash === sysHash &&
        OPAQUE_AFFINITY_KEY_RE.test(coord.threadId)
      ) {
        cacheKey = coord.threadId;
        directCoordEligible = true;
      } else if (input.tools?.length) {
        cacheKey = createHash("sha256")
          .update(`${modelNamespace}\0toolrun\0${randomUUID()}`)
          .digest("hex");
      }
    }
  }

  return {
    coldInput: buildDeltaInput(input, history),
    coldHistory: history,
    systemHash: sysHash,
    promptCacheKey: cacheKey,
    preferredTokenId: directCoordEligible && coord ? coord.workerId : undefined,
  };
}

export function decideSessionPin(input: QueryInput): SessionPinHint {
  const coord = input.runContext?.threadCoord;

  return {
    coord,
    keep:
      coord !== undefined || input.cacheAffinityKey !== undefined || Boolean(input.tools?.length),
    inputInHistory: Boolean(input.toolResults?.length),
  };
}

// history 에 function_call_output 이 이미 있는 tool call id.
function answeredCallIds(history: Array<JsonValue>): Set<JsonValue | undefined> {
  return new Set(
    history.flatMap((item) =>
      isJsonObject(item) && item.type === "function_call_output" ? [item.call_id] : [],
    ),
  );
}

// 후속 turn 의 input. tool 결과의 자리는 history 의 tool call 바로 뒤다. 여기에는 새 user 입력만 담고
// (없으면 빈 배열), 결과는 history 에 없을 때만 text 로 붙인다.
function buildDeltaInput(input: QueryInput, history: Array<JsonValue> = []): Array<UserInput> {
  const last = history.at(-1);
  const endsWithToolResult = isJsonObject(last) && last.type === "function_call_output";

  // A client that lost its run (a retry on a new model instance) sends the history without toolResults.
  if (input.toolResults?.length || endsWithToolResult) {
    const answered = answeredCallIds(history);
    const missing = (input.toolResults ?? []).filter((result) => !answered.has(result.toolCallId));
    const hasNewInput = Boolean(input.input?.length) || input.prompt.length > 0;

    return [
      ...(missing.length > 0 ? [textInput(toolResultsToText(missing))] : []),
      ...(hasNewInput ? buildUserInput(input) : []),
    ];
  }

  return buildUserInput(input);
}

function textInput(text: string): UserInput {
  return { type: "text", text, text_elements: [] };
}

function buildUserInput(input: QueryInput): Array<UserInput> {
  if (input.input && input.input.length > 0) {
    const hasText = input.input.some((part) => part.type === "text");

    const parts: Array<UserInput> = input.input.map((part) => {
      if (part.type === "text") {
        return { type: "text", text: part.text, text_elements: part.text_elements };
      }

      return { type: "image", url: part.url };
    });

    if (!hasText && input.prompt.length > 0) {
      return [textInput(input.prompt), ...parts];
    }

    return parts;
  }

  return [textInput(input.prompt)];
}

// 응답 threadCoord + 요청 시점 정보로 다음 thread 좌표를 발급한다.
export function issueConvContext(
  threadCoord: ReuseThreadCoord,
  decision: ConvDecision,
  preferredTokenId = threadCoord.workerId,
): QgridThreadCoord {
  if (decision.promptCacheKey) {
    return {
      workerId: preferredTokenId,
      threadId: decision.promptCacheKey,
      epoch: -1,
      systemHash: decision.systemHash,
    };
  }

  return {
    workerId: threadCoord.workerId,
    threadId: threadCoord.threadId,
    epoch: threadCoord.epoch,
    systemHash: decision.systemHash,
  };
}
