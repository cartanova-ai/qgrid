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

const CONTINUE_WITH_RESULTS = "Now continue answering the user's request using these results.";

// tool 결과를 다음 turn 의 input text 로 변환 (provider 입력은 UserInput 만 받음).
function toolResultsToText(toolResults: QgridToolResultInput[]): string {
  const lines = toolResults.map((tr) => {
    const name = tr.toolName ? ` (${tr.toolName})` : "";
    const errMark = tr.isError ? " [error]" : "";

    return `Tool result for call ${tr.toolCallId}${name}${errMark}: ${tr.output}`;
  });

  return `${lines.join("\n")}\n\n${CONTINUE_WITH_RESULTS}`;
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
    // direct provider는 history의 function_call_output을 그대로 읽는다. 같은 결과를 user 글로 또 붙이면
    // 두 번 과금되고, 다음 turn의 history에는 그 글이 없어 prompt cache prefix가 거기서 끊긴다.
    // cold-spawn provider는 user 줄만 실행하므로 결과를 user 글로 담는다.
    coldInput: buildDeltaInput(
      input,
      directProvider === undefined ? new Set() : answeredCallIds(history),
    ),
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
function answeredCallIds(history: Array<JsonValue> = []): Set<JsonValue | undefined> {
  return new Set(
    history.flatMap((item) =>
      isJsonObject(item) && item.type === "function_call_output" ? [item.call_id] : [],
    ),
  );
}

// 후속 turn 의 input. history 에 없는 tool 결과는 text 로 붙이고, 다 있으면 새 user 입력이나 계속하라는 안내만 보낸다.
function buildDeltaInput(
  input: QueryInput,
  answered: Set<JsonValue | undefined>,
): Array<UserInput> {
  if (input.toolResults && input.toolResults.length > 0) {
    const missing = input.toolResults.filter((result) => !answered.has(result.toolCallId));

    if (missing.length > 0) {
      return [{ type: "text", text: toolResultsToText(missing), text_elements: [] }];
    }

    if (!input.input?.length && input.prompt.length === 0) {
      return [{ type: "text", text: CONTINUE_WITH_RESULTS, text_elements: [] }];
    }
  }

  if (input.input && input.input.length > 0) {
    const hasText = input.input.some((part) => part.type === "text");

    const parts: Array<UserInput> = input.input.map((part) => {
      if (part.type === "text") {
        return { type: "text", text: part.text, text_elements: part.text_elements };
      }

      return { type: "image", url: part.url };
    });

    if (!hasText && input.prompt.length > 0) {
      return [{ type: "text", text: input.prompt, text_elements: [] }, ...parts];
    }

    return parts;
  }

  return [{ type: "text", text: input.prompt, text_elements: [] }];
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
