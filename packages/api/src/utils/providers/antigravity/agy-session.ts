/**
 * agy-session — 요청별 fresh `agy` spawn + 요청별 agent 정의 + NDJSON 소비.
 *
 * 핵심 계약(agy 1.1.23 실측, 1.5.22 재확인):
 *  - 시스템 프롬프트 채널은 agent 본문이다. `--agent` 는 경로를 받지 않고 이름만 받는다. 1.2.11 부터
 *    headless 도 워크스페이스 `.agents/agents/` 를 찾으므로 격리 cwd 아래에 쓴다(운영자 HOME 미접촉).
 *    요청마다 고유 이름(`qgrid-<uuid>`)으로 쓰고 모든 종료 경로에서 지운다. 남은 파일은 기동 시
 *    sweepStaleAgentDirs 가 정리한다.
 *  - `excludeDefaultComponents: true` 로 기본 프롬프트 섹션과 내장 도구를 뺀다(1.2.1+).
 *  - `--settings` 로 세션 한정 toolPermission=request-review, useG1Credits=false 를 강제한다.
 *  - 프론트매터: `hidden: true`(대화형 /agents 피커 최소 노출), `mainAgent: true`, `subagent: false`,
 *    `inheritCustomizations: false`(사용자 skills/rules/plugins/subagents/MCP 차단 — 전역 GEMINI.md
 *    규칙 주입이 사라지는 것을 실측), `tools: [finish]`(도구 스키마 축소). hooks.json 은 이 스위치가
 *    덮지 않아 운영자 전역 훅은 여전히 로드된다(문서화된 잔여 위험).
 *  - `init.tools` 는 빌드 도구 목록이라 검사하지 않는다. 대신 `step_type: "tool"` 이벤트가 하나라도
 *    나오면 자식을 죽이고 격리 위반으로 실패시킨다.
 *  - 입력은 `--input-format stream-json` 으로 stdin 에 user 메시지 한 줄을 쓰고 닫는다(argv 한계 회피,
 *    630KB 실측 통과). 출력은 stream-json 이벤트를 줄 단위로 파싱한다.
 *  - `init` 이벤트는 stdin 을 읽기 전에 나온다(실측 1.1.26: 메시지 없이 stdin 을 열어 둬도 init 출력, 닫으면
 *    exit 0). 프롬프트는 `init.permission_mode` 가 request-review 임을 확인한 뒤에만 쓴다 — 운영자 전역
 *    설정이 도구를 자동 승인하는 모드면 모델이 무엇을 받기 전에 끊는다.
 *  - agent 파일은 호출자 system 프롬프트 전문을 담으므로 0700 디렉토리 / 0600 파일로 쓴다.
 *  - `--json-schema` 는 쓰지 않는다(권한 게이트가 `finish` 를 거부해 structured_output 이 null).
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { type AntigravityEffort } from "../common/effort";
import { type JsonValue, type UserInput } from "../common/provider-types";
import { createTtftTracker } from "../common/ttft";
import {
  AGY_AUTH_REQUIRED_MARKER,
  agyChildEnv,
  AntigravityAuthRequiredError,
  ensureAntigravityCwd,
  isSpawnMissingError,
  missingCliError,
} from "./agy-cli";
import { buildAgyUserMessage, serializeAgyUserMessage } from "./agy-input";
import {
  type AgyStreamResult,
  type AgyStreamState,
  handleAgyStreamLine,
} from "./agy-stream-adapter";
import {
  ANTIGRAVITY_AGENT_NAME_PREFIX,
  ANTIGRAVITY_AGENT_TOOLS,
  ANTIGRAVITY_AGY_COMMAND,
  ANTIGRAVITY_REQUIRED_PERMISSION_MODE,
  ANTIGRAVITY_SESSION_SETTINGS,
  antigravityAgentsDir,
  type AntigravityModel,
} from "./antigravity-constants";

/** agy 가 request-review 가 아닌 권한 모드로 떴다. 프롬프트를 보내기 전에 끊는다. */
export class AntigravityPermissionModeError extends Error {
  readonly code = "ANTIGRAVITY_PERMISSION_MODE" as const;
  constructor(readonly permissionMode: string | null) {
    super(
      `agy started with permission_mode ${permissionMode === null ? "<missing>" : JSON.stringify(permissionMode)}; qgrid requires "${ANTIGRAVITY_REQUIRED_PERMISSION_MODE}" (check toolPermission in ~/.gemini/antigravity-cli/settings.json)`,
    );
    this.name = "AntigravityPermissionModeError";
  }
}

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
 * 명시한다(실측: 서문 없이 스키마 계약만 주면 run_command/list_dir 시도가 나왔다).
 */
export const ANTIGRAVITY_NO_TOOLS_PREAMBLE = [
  "You are answering through the qgrid proxy on behalf of an API caller.",
  "You have no tools available: never call any tool, never read or write files, never run commands,",
  "and never ask the user a question. Answer the request directly in a single response.",
].join("\n");

export function makeAgentName(): string {
  return `${ANTIGRAVITY_AGENT_NAME_PREFIX}${randomUUID()}`;
}

/** agent.md 본문. 프론트매터 값은 고정 ASCII 라 YAML 이스케이프가 필요 없다. */
export function buildAgentDefinition(agentName: string, system?: string): string {
  const frontmatter = [
    "---",
    `name: ${agentName}`,
    "description: qgrid proxy model call (auto-generated per request, removed on completion)",
    "hidden: true",
    "mainAgent: true",
    "subagent: false",
    "inheritCustomizations: false",
    // 기본 프롬프트 섹션과 내장 도구를 뺀다(agy 1.2.1+). 1.5.22 실측: 입력 3,676 → 463 토큰,
    // 파일 읽기 요청에도 도구 단계 없이 "도구가 없다" 고 답했다. finish 는 턴 종료에 필요하다.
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

export function buildAgyArgs(opts: {
  agentName: string;
  model: AntigravityModel;
  effort: AntigravityEffort;
  timeoutMs: number;
}): Array<string> {
  return [
    // stdin stream-json 입력을 쓰는 print 모드. 프롬프트 인자는 비운다.
    "--print=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--agent",
    opts.agentName,
    "--model",
    opts.model,
    "--effort",
    opts.effort,
    "--print-timeout",
    `${Math.max(1, Math.ceil(opts.timeoutMs / 1000))}s`,
    // 프롬프트 안의 `/skill ...` 이 슬래시 명령·스킬로 확장되지 않게 한다.
    "--disable-slash-commands",
    // 세션 한정 설정: 운영자 전역 설정과 무관하게 도구 자동 승인·유료 크레딧 폴백을 끈다.
    "--settings",
    JSON.stringify(ANTIGRAVITY_SESSION_SETTINGS),
  ];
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

export function removeAgentDir(agentsDir: string, agentName: string): void {
  try {
    rmSync(agentDirFor(agentsDir, agentName), { recursive: true, force: true });
  } catch {
    // best-effort. 남으면 다음 기동의 sweep 이 지운다.
  }
}

/**
 * 비정상 종료(서버 crash 등)로 남은 `qgrid-*` agent 디렉토리를 지운다. 같은 호스트의 다른 qgrid
 * 인스턴스가 지금 쓰고 있을 수 있어 나이 기준(기본 1시간 = 요청 최대 30분의 2배)으로만 지운다.
 */
export function sweepStaleAgentDirs(
  agentsDir: string = antigravityAgentsDir(),
  maxAgeMs = 60 * 60_000,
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
    if (!entry.startsWith(ANTIGRAVITY_AGENT_NAME_PREFIX)) continue;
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

export interface AgySessionRequest {
  tokenId: number;
  model: AntigravityModel;
  effort: AntigravityEffort;
  system?: string;
  timeoutMs: number;
  coldHistory?: Array<JsonValue>;
  input: Array<UserInput>;
  abortSignal?: AbortSignal;
}

export interface AgySessionResult extends AgyStreamResult {
  agentName: string;
  workerId: number;
  ttftMs: number | null;
}

export interface AgySessionDeps {
  spawn?: typeof nodeSpawn;
  agentsDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  command?: string;
}

const STDERR_CAP = 4096;

/**
 * agy 세션 한 턴을 실행한다.
 * @param onDelta agent_response text_delta(스트리밍 델타). 비스트림 호출은 no-op 을 넘긴다.
 */
export function runAgySession(
  req: AgySessionRequest,
  onDelta: (text: string) => void,
  deps: AgySessionDeps = {},
): Promise<AgySessionResult> {
  const spawn = deps.spawn ?? nodeSpawn;
  const command = deps.command ?? ANTIGRAVITY_AGY_COMMAND;
  const agentsDir = deps.agentsDir ?? antigravityAgentsDir(deps.cwd);
  const agentName = makeAgentName();
  const workerId = req.tokenId;

  const args = buildAgyArgs({
    agentName,
    model: req.model,
    effort: req.effort,
    timeoutMs: req.timeoutMs,
  });

  const stdinPayload = serializeAgyUserMessage(
    buildAgyUserMessage({ coldHistory: req.coldHistory, input: req.input }),
  );

  return new Promise<AgySessionResult>((resolve, reject) => {
    if (req.abortSignal?.aborted) {
      reject(new Error("aborted"));

      return;
    }

    const cwd = ensureAntigravityCwd(deps.cwd);
    // agent 파일은 spawn 직전에 쓴다. 이미 취소된 요청에는 쓰지 않는다(위 abort 검사).
    writeAgentFile(agentsDir, agentName, buildAgentDefinition(agentName, req.system));
    const cleanupAgent = () => removeAgentDir(agentsDir, agentName);

    let child: ChildProcess;

    try {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd,
        env: deps.env ?? agyChildEnv(),
      });
    } catch (e) {
      cleanupAgent();
      reject(
        isSpawnMissingError(e) ? missingCliError() : e instanceof Error ? e : new Error(String(e)),
      );

      return;
    }

    let settled = false;
    let buffer = "";
    let stderrBuf = "";
    const state: AgyStreamState = {};
    const ttftTracker = createTtftTracker();
    const onTrackedDelta = ttftTracker.wrapDelta(onDelta);
    const stderrSuffix = () => (stderrBuf.trim() ? ` — stderr: ${stderrBuf.trim()}` : "");
    let cleanupAbort: (() => void) | undefined;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort?.();
      cleanupAgent();
      fn();
    };

    const fail = (error: Error, kill = true) =>
      settle(() => {
        if (kill) child.kill();
        reject(error);
      });

    const timer = setTimeout(() => {
      fail(new Error(`agy session timeout after ${req.timeoutMs / 1000}s`));
    }, req.timeoutMs);

    const onAbort = () => fail(new Error("aborted"));
    cleanupAbort = () => req.abortSignal?.removeEventListener("abort", onAbort);
    req.abortSignal?.addEventListener("abort", onAbort, { once: true });

    child.stderr?.on("data", (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString()).slice(-STDERR_CAP);

      if (stderrBuf.includes(AGY_AUTH_REQUIRED_MARKER)) fail(new AntigravityAuthRequiredError());
    });

    // 프롬프트는 init 이 permission_mode 를 증명한 뒤에만 보낸다. 그 전에 닫히면 close 핸들러가 실패를 보고한다.
    let stdinSent = false;

    const sendPrompt = () => {
      if (stdinSent) return;
      stdinSent = true;
      ttftTracker.markStart();
      child.stdin?.write(stdinPayload);
      child.stdin?.end();
    };

    child.stdout?.on("data", (d: Buffer) => {
      if (settled) return;
      buffer += d.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const outcome = handleAgyStreamLine(line, onTrackedDelta, state);

        if (outcome.type === "none") continue;

        if (outcome.type === "init") {
          if (outcome.permissionMode !== ANTIGRAVITY_REQUIRED_PERMISSION_MODE) {
            fail(new AntigravityPermissionModeError(outcome.permissionMode));

            return;
          }

          sendPrompt();
          continue;
        }

        if (outcome.type === "tool") {
          fail(new AntigravityIsolationError(outcome.toolName));

          return;
        }

        if (outcome.type === "auth_required") {
          fail(new AntigravityAuthRequiredError());

          return;
        }

        // result: 프로세스는 곧 스스로 종료한다. Anthropic 경로와 같이 종료를 기다리지 않는다.
        settle(() =>
          resolve({
            ...outcome.result,
            agentName,
            workerId,
            ttftMs: ttftTracker.value(),
          }),
        );

        return;
      }
    });

    child.on("close", (code) => {
      fail(
        new Error(`agy session closed without result (exit ${code ?? "null"})${stderrSuffix()}`),
        false,
      );
    });
    child.on("error", (err) => {
      fail(
        isSpawnMissingError(err) ? missingCliError() : new Error(`agy spawn error: ${err.message}`),
        false,
      );
    });

    child.stdin?.on("error", () => {
      // 자식이 먼저 죽으면 EPIPE 가 난다. close/error 핸들러가 실패를 보고한다.
    });
  });
}
