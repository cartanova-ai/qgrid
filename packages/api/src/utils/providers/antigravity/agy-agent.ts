/**
 * 운영자 전역 hooks.json 은 agent 프론트매터로 막을 수 없어 그대로 로드된다(잔여 위험).
 * 계약 전체: packages/cli/skills/qgrid/references/antigravity-agy-runtime.md
 */
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MAX_QUERY_TIMEOUT_MS } from "../../../application/qgrid/qgrid.types";
import { type JsonValue, type UserInput } from "../common/provider-types";
import { type AgyResult } from "./agy-result";
import {
  ANTIGRAVITY_ACP_AGENT_NAME,
  ANTIGRAVITY_AGENT_NAME_PREFIX,
  ANTIGRAVITY_IMAGE_AGENT_NAME,
  antigravityAgentsDir,
  type AntigravityEffort,
  type AntigravityModel,
} from "./antigravity-constants";

export class AntigravityIsolationError extends Error {
  readonly code = "ANTIGRAVITY_ISOLATION_VIOLATION" as const;
  constructor(
    readonly toolName: string,
    detail?: string,
  ) {
    super(
      detail ??
        `agy attempted to call tool "${toolName}"; qgrid model calls must not use tools, so the request was aborted`,
    );
    this.name = "AntigravityIsolationError";
  }
}

/**
 * 이 계정의 agy 가 세션 모델 설정을 거부했다(측정 agy 1.5.23: 플랜에 없는 모델은 JSON-RPC -32602
 * `Unknown model ID: <slug>`). 계정 이름을 아는 dispatcher 가 호출자 오류(400)로 바꾼다.
 */
export class AntigravityModelUnavailableError extends Error {
  readonly code = "ANTIGRAVITY_MODEL_UNAVAILABLE" as const;
  constructor(
    readonly model: string,
    readonly agyMessage: string,
  ) {
    super(`agy rejected model ${model}: ${agyMessage}`);
    this.name = "AntigravityModelUnavailableError";
  }
}

/** Google 쪽 이미지 모델 용량이 부족하다. 요청이나 계정 문제가 아니라 잠시 뒤 다시 하면 되므로 503 으로 응답한다. */
export class AntigravityCapacityError extends Error {
  readonly code = "ANTIGRAVITY_CAPACITY" as const;
  constructor(readonly agyMessage: string) {
    super(`antigravity image model has no capacity, retry shortly: ${agyMessage}`);
    this.name = "AntigravityCapacityError";
  }
}

/**
 * 상주 ACP 프로세스의 base agent. 기본 프롬프트 섹션과 내장 도구를 빼고 도구 목록도 비운다. ACP 턴은 도구 없이도
 * end_turn 으로 끝나고(측정 agy 1.5.22), 도구 없음 서문 없이도 도구를 부추기는 프롬프트에서 도구 호출이
 * 없었다. 호출자 system 은 세션마다 `_meta` 로 붙으므로 본문은 비운다.
 *
 * 이미지 agent 는 `tools: [generate_image]` 만 연다. 이 구성으로 ACP 턴이 권한 요청 없이 이미지를 그렸다
 * (측정 agy 1.5.27, toolPermission 미설정과 명시적 request-review 모두 — qgrid 설정 게이트가 받는 두 상태).
 */
export function buildAgentDefinition(agentName: string, tools: readonly string[] = []): string {
  return [
    "---",
    `name: ${agentName}`,
    "description: qgrid proxy model calls (system prompt is appended per ACP session)",
    "hidden: true",
    "mainAgent: true",
    "subagent: false",
    "inheritCustomizations: false",
    "excludeDefaultComponents: true",
    `tools: [${tools.join(", ")}]`,
    "---",
    "",
  ].join("\n");
}

const RESIDENT_AGENT_NAMES = new Set([ANTIGRAVITY_ACP_AGENT_NAME, ANTIGRAVITY_IMAGE_AGENT_NAME]);

export function agentDirFor(agentsDir: string, agentName: string): string {
  return path.join(agentsDir, agentName);
}

export const AGENT_DIR_MODE = 0o700;
export const AGENT_FILE_MODE = 0o600;

/** agy 가 이 파일로 도구·프롬프트 구성을 정하므로 소유자만 읽고 쓰게 한다. umask 에 좌우되지 않게 chmod 로 고정한다. */
export function writeAgentFile(agentsDir: string, agentName: string, content: string): string {
  const dir = agentDirFor(agentsDir, agentName);
  mkdirSync(dir, { recursive: true, mode: AGENT_DIR_MODE });
  chmodSync(dir, AGENT_DIR_MODE);
  const file = path.join(dir, "agent.md");
  writeFileSync(file, content, { mode: AGENT_FILE_MODE });
  chmodSync(file, AGENT_FILE_MODE);

  return dir;
}

/**
 * 요청별 agent 파일을 쓰던 qgrid 나 비정상 종료가 남긴 `qgrid-*` agent 디렉토리를 지운다. 같은 호스트의 다른 qgrid
 * 인스턴스가 지금 쓰고 있을 수 있어 요청 최대 시간의 2배보다 오래된 것만 지운다.
 */
export function sweepStaleAgentDirs(
  agentsDir: string = antigravityAgentsDir(),
  maxAgeMs = 2 * MAX_QUERY_TIMEOUT_MS,
  now: number = Date.now(),
): Array<string> {
  let entries: Array<string>;

  try {
    entries = readdirSync(agentsDir);
  } catch {
    return [];
  }

  const removed: Array<string> = [];

  for (const entry of entries) {
    // 상주 ACP 프로세스의 agent 는 지우지 않는다(없으면 기본 agent 로 조용히 대체된다).
    if (!entry.startsWith(ANTIGRAVITY_AGENT_NAME_PREFIX) || RESIDENT_AGENT_NAMES.has(entry)) {
      continue;
    }

    const dir = path.join(agentsDir, entry);

    try {
      if (now - statSync(dir).mtimeMs < maxAgeMs) continue;
      rmSync(dir, { recursive: true, force: true });
      removed.push(entry);
    } catch {
      // 다른 인스턴스가 동시에 지웠거나 권한 문제 — 무시.
    }
  }

  return removed;
}

export interface AgyTurnRequest {
  model: AntigravityModel;
  effort: AntigravityEffort;
  system?: string;
  timeoutMs: number;
  coldHistory?: Array<JsonValue>;
  input: Array<UserInput>;
  abortSignal?: AbortSignal;
  /** 계정 HOME. 호스트 로그인 행은 서버 프로세스 HOME. */
  home: string;
  /** 같은 대화의 세션 고정. 없으면 요청마다 세션을 열고 닫는다. */
  pin?: AgySessionPin;
}

export interface AgySessionPin {
  /** 이어 쓸 세션 id(클라이언트가 회송한 좌표의 threadId). 연결이 가진 기록을 찾는 키일 뿐이다. */
  resumeSessionId?: string;
  /** 깨끗하게 끝난 턴의 세션을 남겨 둔다. 호출자가 다음 턴으로 돌아올 수 있을 때만 켠다. */
  keep: boolean;
  /** 이번 입력(tool 결과)을 클라이언트가 history 에도 function_call_output 으로 붙였다. */
  inputInHistory: boolean;
}

export interface AgyTurnResult extends AgyResult {
  agentName: string;
  ttftMs: number | null;
  /** 이 턴을 실행한 세션의 누적 턴 수(새 세션이면 1). */
  sessionTurns: number;
}
