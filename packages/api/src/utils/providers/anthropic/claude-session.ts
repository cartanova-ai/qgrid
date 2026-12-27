/**
 * claude-session — Claude CLI 세션 spawn + QgridThreadCoord 매핑 + per-session 락.
 *
 * 멀티턴: 매 호출 fresh `--session-id <uuid>`로 실행한다. 입력은 어댑터가 만든 JSONL 을
 * stdin 으로 흘리고(`--input-format stream-json`), 출력은 파서로 처리한다.
 *
 * 핵심 계약:
 *  - coord 는 임의 저장이 아니라 기존 QgridThreadCoord{workerId,threadId,epoch,systemHash} 에
 *    매핑한다. threadId=세션 uuid, epoch=0 고정(worker restart 개념 없음), workerId=token 기반
 *    안정 합성, systemHash=요청 system 해시. issueConvContext/decideConvRouting 과 round-trip.
 *  - withSessionLock 은 exported primitive 로 유지한다. 기본 경로에서는 매 호출 새 session-id 라
 *    사실상 no-contention 이지만, 직접 호출자/테스트의 직렬화 보장은 보존한다.
 *  - stream-json 직렬화 시 SDK envelope(uuid/session_id/parent_tool_use_id) decorate.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

import { type JsonValue, type TokenUsageBreakdown, type UserInput } from "../common/provider-types";
import { ARGV_SAFE_MAX_UTF8_BYTES } from "../common/schema-validation";
import { createTtftTracker } from "../common/ttft";
import {
  ANTHROPIC_CLAUDE_CWD,
  anthropicConfigDir,
  ANTHROPIC_DISALLOWED_TOOLS,
  assertSupportedOneMillionSuffix,
  canonicalAnthropicModel,
  needsCli1mSuffix,
  supports1MContext,
} from "./anthropic-constants";
import { assertAnthropicThinkingRuntime, resolveAnthropicThinking } from "./anthropic-thinking";
import {
  buildStreamJsonInput,
  type ClaudeStreamJsonState,
  type ClaudeStreamJsonLine,
  type ClaudeStreamResult,
  handleStreamJsonLine,
} from "./stream-json-adapter";

// ── per-session 락 ─────────────────────────────────────────────────

// session-id 단위 직렬화 primitive. 기본 경로에서는 매 호출 새 uuid 라 사실상 no-op 이지만,
// 같은 session-id 를 직접 쓰는 호출자는 여전히 직렬화 보장을 받는다.
const sessionChains = new Map<string, Promise<unknown>>();

export async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionChains.get(sessionId) ?? Promise.resolve();
  // 이전 turn 의 성패와 무관하게 직렬 체인을 잇는다.
  const next = prev.then(fn, fn);

  // tail: 성패 무관 settle 되는 핸들. 이걸 맵에 두고, finally 에서 "여전히 내가 끝"일 때만 삭제.
  // (set 직후 undefined 검사로 하면 절대 삭제 안 돼 세션 id 가 누수됨 — tail 일치 검사로 회피.)
  const tail = next.then(
    () => {},
    () => {},
  );

  sessionChains.set(sessionId, tail);

  try {
    return await next;
  } finally {
    // 그 사이 다른 turn 이 체인을 이어받았으면 tail 이 교체돼 있다 — 그때는 삭제하지 않는다.
    if (sessionChains.get(sessionId) === tail) sessionChains.delete(sessionId);
  }
}

// ── coord 매핑 ──────────────────────────────────────────────────────

// token 기반 안정 workerId 합성. Anthropic 은 worker pool 이 없으므로 tokenId 를 그대로 쓴다.
export function makeAnthropicWorkerId(tokenId: number): number {
  return tokenId;
}

// ── envelope decorate ──────────────────────────────────────────────

// stream-json 입력 라인에 SDK envelope 부착 후 직렬화. session 소유자인 여기서 한다.
export function decorateAndSerialize(
  lines: Array<ClaudeStreamJsonLine>,
  sessionId: string,
): string {
  return (
    lines
      .map((line) =>
        JSON.stringify({
          ...line,
          session_id: sessionId,
          uuid: randomUUID(),
          parent_tool_use_id: null,
        }),
      )
      .join("\n") + "\n"
  );
}

// ── spawn + consume ────────────────────────────────────────────────

export interface ClaudeSessionRequest {
  tokenId: number;
  token: string; // OAuth access token
  model: string;
  system?: string;
  effort?: string;
  thinking?: boolean;
  timeoutMs: number;
  coldHistory?: Array<JsonValue>;
  input: Array<UserInput>;
  abortSignal?: AbortSignal;
  includePartialMessages?: boolean;
  /** Called once with the measured TTFT when the first delta arrives. */
  onTtft?: (ttftMs: number) => void;
}

export interface ClaudeSessionResult extends ClaudeStreamResult {
  sessionId: string;
  workerId: number;
  ttftMs: number | null;
}

// per-token CLAUDE_CONFIG_DIR 보장(격리). 경로 규칙은 anthropicConfigDir(순수 함수)이 소유 —
// 여기선 그 경로에 빈 settings 를 깔아 claude-mem hook 등을 차단한다. (R10 격리)
// 이 seed 파일은 claude-mem hook / 사용자 설정 오염 차단을 위한 격리 경계다. 매 호출마다 다시 써서
// 외부 변조·삭제 후에도 다음 실행에서 self-healing 되도록 기존 semantics 를 유지한다.
export function ensureConfigDir(tokenId: number): string {
  const dir = anthropicConfigDir(tokenId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/.claude.json`, "{}");
  writeFileSync(`${dir}/settings.json`, "{}");

  return dir;
}

async function ensureConfigDirAsync(tokenId: number): Promise<string> {
  const dir = anthropicConfigDir(tokenId);
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(`${dir}/.claude.json`, "{}"),
    writeFile(`${dir}/settings.json`, "{}"),
  ]);

  return dir;
}

let cwdEnsured = false;

async function ensureCwdAsync(): Promise<void> {
  if (cwdEnsured) return;
  await mkdir(`${ANTHROPIC_CLAUDE_CWD}/.claude`, { recursive: true });
  await writeFile(`${ANTHROPIC_CLAUDE_CWD}/.claude/settings.json`, "{}");
  cwdEnsured = true;
}

function cleanupSpawnFile(filePath: string | undefined): void {
  if (!filePath) return;
  void unlink(filePath).catch(() => {});
}

const SIGKILL_ESCALATION_MS = 5_000;

function terminateChildProcess(child: ChildProcess): void {
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }

  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  }, SIGKILL_ESCALATION_MS);

  killTimer.unref?.();
  child.once("exit", () => clearTimeout(killTimer));
}

// spawn args 구성. 멀티턴/격리/structured 모드 반영.
export function applyOneMillionSuffix(model: string, needsSuffix: boolean): string {
  const base = canonicalAnthropicModel(model);

  return needsSuffix ? `${base}[1m]` : base;
}

export function oneMillionEnv(supported: boolean): { CLAUDE_CODE_DISABLE_1M_CONTEXT?: "1" } {
  return supported ? {} : { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" };
}

// Linux 단일 argv 인자 한계(MAX_ARG_STRLEN = PAGE_SIZE×32 = 128KB, 커널 하드코딩 상수)
// 시스템 프롬프트가 이를 넘으면 execve 가 E2BIG 로 거부된다. deti 등 대형 프롬프트는 실측
// 평균 343KB·최대 485KB(opus-4-8)라 일상적으로 초과한다. 한계의 절반(64KB)을 임계값으로 잡아
// UTF-8 멀티바이트·예측 못 한 여유분까지 안전 마진을 둔다.
export const SYSTEM_PROMPT_ARGV_MAX_BYTES = ARGV_SAFE_MAX_UTF8_BYTES;

export function buildClaudeArgs(opts: {
  model: string;
  // 시스템 프롬프트 전달은 크기로 분기한다(호출부가 결정):
  //  - 작으면 system(inline) → --system-prompt <text> (파일 I/O 없음, 기존 경로)
  //  - 크면 systemPromptFile(경로) → --system-prompt-file <path> (argv 한계 회피)
  // --system-prompt-file 은 --system-prompt 와 동일하게 default 를 replace 한다(append 아님 —
  // R7 격리 보존, 실측 확인). 둘 다 없으면 빈 --system-prompt(default 23k 주입 방지).
  system?: string;
  systemPromptFile?: string;
  effort?: string;
  thinking?: boolean;
  sessionId: string;
  needsOneMillionSuffix?: boolean;
  includePartialMessages?: boolean;
}): Array<string> {
  const thinking = resolveAnthropicThinking(opts.model, opts.thinking, opts.effort);

  // 시스템 프롬프트: 파일 경로가 오면 --system-prompt-file, 아니면 inline --system-prompt.
  // (호출부가 크기로 분기해 둘 중 하나만 채운다. 둘 다 없으면 빈 --system-prompt.)
  const systemArgs = opts.systemPromptFile
    ? ["--system-prompt-file", opts.systemPromptFile]
    : ["--system-prompt", opts.system ?? ""];

  return [
    "-p",
    "--tools",
    "",
    "--disallowedTools",
    ...ANTHROPIC_DISALLOWED_TOOLS,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    ...(opts.includePartialMessages ? ["--include-partial-messages"] : []),
    "--permission-mode",
    "bypassPermissions",
    "--setting-sources",
    "project",
    // 호스트·플러그인·MCP 커스터마이징 차단. `--bare` 는 CLAUDE_CODE_OAUTH_TOKEN 을 읽지 않아 쓸 수 없다.
    "--safe-mode",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--no-chrome",
    "--model",
    applyOneMillionSuffix(opts.model, opts.needsOneMillionSuffix ?? false),
    // inline [System] 금지 — 정식 채널만(R7). 생략 시 CC default(23k) 주입되므로 반드시 명시.
    // 크기에 따라 --system-prompt(작음) / --system-prompt-file(큼)로 분기(systemArgs).
    ...systemArgs,
    // One CLI control owns thinking; no competing adaptive/budget environment overrides.
    ...(thinking.mode ? ["--thinking", thinking.mode] : []),
    "--effort",
    thinking.effort,
    "--disable-slash-commands",
    // 매 호출 fresh session 이라 --resume 할 일이 없다. transcript 를 디스크에 남기지 않는다.
    "--no-session-persistence",
    "--session-id",
    opts.sessionId,
  ];
}

/**
 * Claude 세션을 spawn 해 한 turn 을 실행한다. per-session 락으로 직렬화된다.
 * @param onDelta 점진 텍스트 delta(streamText).
 */
export function runClaudeSession(
  req: ClaudeSessionRequest,
  onDelta: (text: string) => void,
): Promise<ClaudeSessionResult> {
  // 정규화 규칙은 canonicalAnthropicModel 이 단독 소유 — dispatcher 가 이미 canonical 을 넘기지만,
  // 직접 호출(테스트/미래 caller) 대비 방어적으로 한 번 더 통과시킨다(이미 canonical 이면 no-op).
  assertSupportedOneMillionSuffix(req.model);
  const model = canonicalAnthropicModel(req.model);
  const thinking = resolveAnthropicThinking(model, req.thinking, req.effort);
  assertAnthropicThinkingRuntime(thinking.extraBody);
  const supportsOneMillion = supports1MContext(model);
  const needsOneMillionSuffix = needsCli1mSuffix(model);
  const sessionId = randomUUID();
  const workerId = makeAnthropicWorkerId(req.tokenId);

  return withSessionLock(sessionId, async () => {
    if (req.abortSignal?.aborted) {
      throw new Error("aborted");
    }

    const [, configDir] = await Promise.all([ensureCwdAsync(), ensureConfigDirAsync(req.tokenId)]);

    if (req.abortSignal?.aborted) {
      throw new Error("aborted");
    }

    // 시스템 프롬프트를 크기로 분기: 128KB(argv 한계)의 절반을 넘으면 파일로 넘겨 E2BIG 회피.
    // 작은 프롬프트는 파일 I/O 없이 기존 inline 경로를 그대로 쓴다(대부분의 호출).
    const system = req.system ?? "";
    const useSystemPromptFile = Buffer.byteLength(system, "utf8") > SYSTEM_PROMPT_ARGV_MAX_BYTES;

    const systemPromptFile = useSystemPromptFile
      ? `${configDir}/system-prompt-${sessionId}.txt`
      : undefined;

    if (systemPromptFile) await writeFile(systemPromptFile, system);

    const args = buildClaudeArgs({
      model,
      system: useSystemPromptFile ? undefined : req.system,
      systemPromptFile,
      effort: req.effort,
      thinking: req.thinking,
      sessionId,
      needsOneMillionSuffix,
      includePartialMessages: req.includePartialMessages,
    });

    const inputLines = buildStreamJsonInput({
      coldHistory: req.coldHistory,
      input: req.input,
    });

    const stdinPayload = decorateAndSerialize(inputLines, sessionId);

    return new Promise<ClaudeSessionResult>((resolve, reject) => {
      if (req.abortSignal?.aborted) {
        cleanupSpawnFile(systemPromptFile);
        reject(new Error("aborted"));

        return;
      }

      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        CLAUDE_CODE_OAUTH_TOKEN: req.token,
        CLAUDE_CONFIG_DIR: configDir,
      };

      if (thinking.extraBody) env.CLAUDE_CODE_EXTRA_BODY = thinking.extraBody;

      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
      Object.assign(env, oneMillionEnv(supportsOneMillion));
      env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
      env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = "1";
      env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS = "1";
      env.CLAUDE_CODE_DISABLE_POLICY_SKILLS = "1";
      env.CLAUDE_CODE_DISABLE_WORKFLOWS = "1";
      env.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";

      const child = spawn("claude", args, {
        // stderr 도 캡처: invalid OAuth / 잘못된 플래그 / CLI 검증 실패가
        // "closed without result" 로 뭉개지지 않게 close/error 에 stderr 를 실어 보낸다.
        stdio: ["pipe", "pipe", "pipe"],
        cwd: ANTHROPIC_CLAUDE_CWD,
        env,
      });

      let settled = false;
      let buffer = "";
      let scanOffset = 0;
      const stdoutDecoder = new StringDecoder("utf8");
      const streamState: ClaudeStreamJsonState = {};
      const ttftTracker = createTtftTracker();
      let ttftReported = false;

      const onTrackedDelta = ttftTracker.wrapDelta((text) => {
        const ttftMs = ttftTracker.value();

        if (!ttftReported && ttftMs !== null) {
          ttftReported = true;
          req.onTtft?.(ttftMs);
        }

        onDelta(text);
      });

      // bounded stderr 버퍼(최근 ~4KB만 유지 — 무한 누적 방지).
      let stderrBuf = "";
      const STDERR_CAP = 4096;
      child.stderr?.on("data", (d: Buffer) => {
        stderrBuf = (stderrBuf + d.toString()).slice(-STDERR_CAP);
      });
      const stderrSuffix = () => (stderrBuf.trim() ? ` — stderr: ${stderrBuf.trim()}` : "");

      let cleanupAbort: (() => void) | undefined;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupAbort?.();
        cleanupSpawnFile(systemPromptFile);
        terminateChildProcess(child);
        reject(new Error(`Claude session timeout after ${req.timeoutMs / 1000}s`));
      }, req.timeoutMs);

      const finish = (result: ClaudeStreamResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupAbort?.();
        cleanupSpawnFile(systemPromptFile);
        resolve({ ...result, sessionId, workerId, ttftMs: ttftTracker.value() });
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupAbort?.();
        cleanupSpawnFile(systemPromptFile);
        terminateChildProcess(child);
        reject(new Error("aborted"));
      };

      cleanupAbort = () => req.abortSignal?.removeEventListener("abort", onAbort);
      req.abortSignal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (d: Buffer) => {
        if (settled) return;
        const decoded = stdoutDecoder.write(d);

        if (decoded.length === 0) return;
        buffer += decoded;

        let newlineIdx = buffer.indexOf("\n", scanOffset);

        if (newlineIdx === -1) {
          scanOffset = buffer.length;

          return;
        }

        let lineStart = 0;

        while (newlineIdx !== -1) {
          const line = buffer.slice(lineStart, newlineIdx);

          const result = handleStreamJsonLine(line, onTrackedDelta, {
            state: streamState,
          });

          if (result) {
            finish(result);

            return;
          }

          lineStart = newlineIdx + 1;
          newlineIdx = buffer.indexOf("\n", lineStart);
        }

        buffer = lineStart === buffer.length ? "" : buffer.slice(lineStart);
        scanOffset = buffer.length;
      });

      child.on("close", () => {
        if (settled) return;

        const tail = buffer + stdoutDecoder.end();

        if (tail.length > 0) {
          const result = handleStreamJsonLine(tail, onTrackedDelta, { state: streamState });

          if (result) {
            finish(result);

            return;
          }
        }

        settled = true;
        clearTimeout(timer);
        cleanupAbort?.();
        cleanupSpawnFile(systemPromptFile);
        reject(new Error(`Claude session closed without result${stderrSuffix()}`));
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupAbort?.();
        cleanupSpawnFile(systemPromptFile);
        reject(new Error(`Claude session spawn error: ${err.message}`));
      });

      // CLI 가 입력을 다 읽기 전에 종료·중단되면 쓰기가 EPIPE 로 실패한다. 리스너가 없으면 서버
      // 프로세스가 죽는다. 실패 원인은 stderr 에 있으므로 요청은 close 경로가 끝낸다.
      child.stdin?.on("error", () => {});

      // stdin 으로 입력 JSONL 흘리고 닫는다.
      ttftTracker.markStart();
      child.stdin?.write(stdinPayload);
      child.stdin?.end();
    });
  });
}

// usage 재노출(테스트 편의).
export type { TokenUsageBreakdown };
