/**
 * agy agent 파일과 턴 계약. 상주 `agy acp` 프로세스는 기본 도구를 뺀 base agent(agent.md)로 뜨고,
 * 요청별 system prompt 는 ACP 세션 `_meta` 로 덧붙인다(agy-acp.ts).
 * 운영자 전역 hooks.json 은 agent 프론트매터로 막을 수 없어 여전히 로드된다(잔여 위험).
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
  ANTIGRAVITY_AGENT_TOOLS,
  antigravityAgentsDir,
  type AntigravityEffort,
  type AntigravityModel,
} from "./antigravity-constants";

export class AntigravityIsolationError extends Error {
  readonly code = "ANTIGRAVITY_ISOLATION_VIOLATION" as const;
  constructor(readonly toolName: string) {
    super(
      `agy attempted to call tool "${toolName}"; qgrid model calls must not use tools, so the request was aborted`,
    );
    this.name = "AntigravityIsolationError";
  }
}

/**
 * 호출자 system 앞에 항상 붙는 서문. 도구 스키마는 `finish` 만 남지만 모델이 도구 사용을 시도하지 않게
 * 명시한다. 서문 없이 스키마 계약만 주면 모델이 run_command/list_dir 를 시도한다.
 */
export const ANTIGRAVITY_NO_TOOLS_PREAMBLE = [
  "You are answering through the qgrid proxy on behalf of an API caller.",
  "You have no tools available: never call any tool, never read or write files, never run commands,",
  "and never ask the user a question. Answer the request directly in a single response.",
].join("\n");

export function buildAgentDefinition(agentName: string, system?: string): string {
  const frontmatter = [
    "---",
    `name: ${agentName}`,
    "description: qgrid proxy model calls (system prompt is appended per ACP session)",
    "hidden: true",
    "mainAgent: true",
    "subagent: false",
    "inheritCustomizations: false",
    // 기본 프롬프트 섹션과 내장 도구를 뺀다.
    "excludeDefaultComponents: true",
    "tools:",
    ...ANTIGRAVITY_AGENT_TOOLS.map((tool) => `  - ${tool}`),
    "---",
  ].join("\n");

  const body =
    system && system.trim().length > 0
      ? `${ANTIGRAVITY_NO_TOOLS_PREAMBLE}\n\n${system}`
      : ANTIGRAVITY_NO_TOOLS_PREAMBLE;

  return `${frontmatter}\n\n# Core Instructions\n\n${body}\n`;
}

export function agentDirFor(agentsDir: string, agentName: string): string {
  return path.join(agentsDir, agentName);
}

export const AGENT_DIR_MODE = 0o700;
export const AGENT_FILE_MODE = 0o600;

/** 호출자 system 프롬프트 전문이 들어가므로 소유자 전용 권한으로 쓴다. umask 에 좌우되지 않게 chmod 로 고정한다. */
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
 * 이전 버전(요청별 agent 파일)이나 비정상 종료로 남은 `qgrid-*` agent 디렉토리를 지운다. 같은 호스트의 다른 qgrid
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
    // 상주 ACP 프로세스의 base agent 는 지우지 않는다(없으면 기본 agent 로 조용히 대체된다).
    if (!entry.startsWith(ANTIGRAVITY_AGENT_NAME_PREFIX) || entry === ANTIGRAVITY_ACP_AGENT_NAME) {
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
