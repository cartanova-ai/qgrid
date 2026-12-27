/**
 * agy-acp — 계정(HOME)마다 상주하는 `agy acp` 프로세스의 ACP 세션으로 한 턴을 실행한다.
 *
 *  - 기본은 요청마다 세션을 열어 전체 history 를 재생하고 닫는다. 호출자가 다음 턴으로 돌아올 수 있으면 깨끗한
 *    턴의 세션을 남겨 두고, 그 대화를 정확히 이어 가는 다음 요청에는 새 입력만 보낸다(agy-session-pin.ts).
 *    Gemini 캐시가 세션에 묶여 있어서다. 이어 갈 수 없으면 언제나 새 세션 재생으로 돌아간다.
 *  - 프로세스는 기본 도구를 뺀 qgrid base agent(`--agent`)로 뜬다. 요청별 system prompt 는
 *    `session/new` 의 `_meta.antigravity.systemPrompt.append` 로, 모델·effort·mode 는
 *    `session/set_config_option` 으로 세션마다 정한다.
 *  - 도구 호출(`tool_call`)이나 권한 요청이 오면 격리 위반으로 그 턴을 끊는다. 권한 요청은 항상 거절한다.
 *  - `agy acp` 에는 `--settings` 가 없다. 유료 크레딧 폴백·도구 자동 승인 차단은 HOME 별 settings.json
 *    게이트(agy-cli)가 맡는다.
 * 계약 전체: packages/cli/skills/qgrid/references/antigravity-agy-runtime.md
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { getLogger } from "@logtape/logtape";

import { stripFences } from "../anthropic/fence-strip";
import { userInputToText } from "../anthropic/stream-json-adapter";
import {
  type JsonObject,
  type JsonValue,
  isJsonObject,
  jsonNumber,
  jsonString,
} from "../common/provider-types";
import { createTtftTracker } from "../common/ttft";
import {
  type AgyTurnRequest,
  type AgyTurnResult,
  AntigravityIsolationError,
  AntigravityModelUnavailableError,
  buildAgentDefinition,
  writeAgentFile,
} from "./agy-agent";
import {
  agyChildEnv,
  AntigravityAuthRequiredError,
  ensureAntigravityCwd,
  isSpawnMissingError,
  missingCliError,
} from "./agy-cli";
import { buildAgyResumeMessage, buildAgyUserMessage } from "./agy-input";
import { AGY_QUOTA_EXHAUSTED_RE, toAgyUsageBreakdown } from "./agy-result";
import {
  checkResume,
  digestHistory,
  digestSystem,
  type PinnedSession,
  PinnedSessions,
  type PinnedTurn,
} from "./agy-session-pin";
import {
  ANTIGRAVITY_ACP_AGENT_NAME,
  ANTIGRAVITY_AGY_COMMAND,
  ANTIGRAVITY_CWD,
  antigravityAgentsDir,
} from "./antigravity-constants";

const logger = getLogger(["qgrid", "antigravity-acp"]);

const ACP_PROTOCOL_VERSION = 1;
const ACP_STDERR_CAP = 4096;
const PIN_SWEEP_INTERVAL_MS = 60_000;
const ACP_INITIALIZE_TIMEOUT_MS = 30_000;
const ACP_SETUP_TIMEOUT_MS = 30_000;
const ACP_CLOSE_TIMEOUT_MS = 5_000;
const ACP_SIGKILL_GRACE_MS = 3_000;
const ACP_CANCELLED_NEW_SESSION_MAX = 256;
const ACP_CANCELLED_NEW_SESSION_TTL_MS = 10 * 60_000;

// ACP 가 인증 실패에 쓰는 JSON-RPC 코드. 메시지는 "Authentication required".
const ACP_AUTH_REQUIRED_CODE = -32000;

// 세션 설정 값 거부(JSON-RPC invalid params). 모델 설정에서는 계정 플랜에 없는 모델이다.
const ACP_INVALID_PARAMS_CODE = -32602;

export class AgyAcpProtocolError extends Error {
  readonly code = "ANTIGRAVITY_ACP_PROTOCOL" as const;
  constructor(message: string) {
    super(message);
    this.name = "AgyAcpProtocolError";
  }
}

export class AgyAcpRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "AgyAcpRpcError";
  }
}

interface SessionListener {
  onUpdate: (update: JsonObject) => void;
  onPermissionRequest: (toolCall: JsonObject | null) => void;
}

interface Pending {
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
}

/** 프로세스가 띄울 agent. 기본은 도구 없는 텍스트 agent 다. */
export interface AgyAcpAgent {
  name: string;
  tools: readonly string[];
}

const TEXT_AGENT: AgyAcpAgent = { name: ANTIGRAVITY_ACP_AGENT_NAME, tools: [] };

export interface AgyAcpDeps {
  spawn?: typeof nodeSpawn;
  command?: string;
  cwd?: string;
  agentsDir?: string;
  env?: NodeJS.ProcessEnv;
  agent?: AgyAcpAgent;
  initializeTimeoutMs?: number;
}

export interface AgyAcpRequestOptions {
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  timeoutMessage?: string;
  unref?: boolean;
}

export interface OpenedAgySession {
  sessionId: string;
  configValues: Map<string, string>;
}

export interface ConfigureSessionOptions {
  deadlineAt?: number;
  abortSignal?: AbortSignal;
  timeoutMessage?: string;
  initialConfigValues?: ReadonlyMap<string, string>;
}

export function isAuthRequired(cause: unknown): boolean {
  return (
    cause instanceof AgyAcpRpcError &&
    (cause.rpcCode === ACP_AUTH_REQUIRED_CODE || /authentication required/i.test(cause.message))
  );
}

/** 한 HOME 의 `agy acp` 프로세스. JSON-RPC 를 줄 단위 JSON 으로 주고받는다. */
export class AgyAcpConnection {
  readonly ready: Promise<void>;
  /** 이 프로세스에 남겨 둔 세션. 프로세스와 함께 사라진다. */
  readonly pins = new PinnedSessions((sessionId) => closeSession(this, sessionId));
  private readonly child: ChildProcess | null;
  private readonly initializeTimeoutMs: number;
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly cancelledNewSessionIds = new Map<number, number>();
  private readonly sessions = new Map<string, SessionListener>();
  private readonly exitListeners: Array<() => void> = [];
  private nextId = 0;
  private buffer = "";
  private stderr = "";
  private exited = false;
  private closedError: Error | null = null;

  constructor(
    readonly home: string,
    deps: AgyAcpDeps = {},
  ) {
    this.initializeTimeoutMs = deps.initializeTimeoutMs ?? ACP_INITIALIZE_TIMEOUT_MS;
    const cwd = ensureAntigravityCwd(deps.cwd);
    const agentsDir = deps.agentsDir ?? antigravityAgentsDir(deps.cwd);
    const agent = deps.agent ?? TEXT_AGENT;
    // 없는 agent 이름은 오류 없이 기본 agent(도구 활성)로 대체되고 ACP 로는 어떤 agent 인지 알 수 없어,
    // spawn 직전에 항상 다시 쓴다.
    writeAgentFile(agentsDir, agent.name, buildAgentDefinition(agent.name, agent.tools));

    let child: ChildProcess | null = null;
    let spawnError: Error | null = null;

    try {
      child = (deps.spawn ?? nodeSpawn)(
        deps.command ?? ANTIGRAVITY_AGY_COMMAND,
        [
          "acp",
          "--agent",
          agent.name,
          "--disable-telemetry",
          "--include-default-customizations=false",
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          cwd,
          env: deps.env ?? agyChildEnv(process.env, home),
        },
      );
    } catch (e) {
      spawnError = isSpawnMissingError(e) ? missingCliError() : asError(e);
    }

    this.child = child;

    if (!child || spawnError) {
      this.exited = true;
      this.closedError = spawnError ?? new Error("agy acp did not start");
      this.ready = Promise.reject(this.closedError);
      this.ready.catch(() => {});

      return;
    }

    child.stdout?.on("data", (d: Buffer) => this.onStdout(this.stdoutDecoder.write(d)));
    child.stderr?.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + this.stderrDecoder.write(d)).slice(-ACP_STDERR_CAP);
    });
    child.stdin?.on("error", () => {
      // 자식이 먼저 죽으면 EPIPE 가 난다. close/error 핸들러가 실패를 보고한다.
    });
    child.on("exit", () => this.markExited());
    child.on("error", (err) => {
      this.markExited();
      this.shutdown(isSpawnMissingError(err) ? missingCliError() : asError(err));
    });
    child.on("close", (code) => {
      this.markExited();
      this.shutdown(
        new Error(
          `agy acp exited (code ${code ?? "null"})${this.stderr.trim() ? ` — stderr: ${this.stderr.trim()}` : ""}`,
        ),
      );
    });

    this.ready = this.initialize();
    this.ready.catch(() => {});
    this.sweepTimer = setInterval(() => {
      this.pins.sweep();
      this.sweepCancelledNewSessions();
    }, PIN_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  get closed(): boolean {
    return this.closedError !== null;
  }

  onExit(listener: () => void): void {
    this.exitListeners.push(listener);
  }

  request(method: string, params: JsonObject, options?: AgyAcpRequestOptions): Promise<JsonObject> {
    if (this.closedError) return Promise.reject(this.closedError);

    if (options?.abortSignal?.aborted) return Promise.reject(new Error("aborted"));

    const id = ++this.nextId;

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }

        if (onAbort && options?.abortSignal) {
          options.abortSignal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };

      const finishResolve = (result: JsonObject) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      if (options?.timeoutMs !== undefined) {
        const timeoutMs = Math.max(0, options.timeoutMs);
        timer = setTimeout(() => {
          this.pending.delete(id);

          if (method === "session/new") this.trackCancelledNewSession(id);

          finishReject(
            new Error(
              options.timeoutMessage ?? `agy acp ${method} timed out after ${timeoutMs / 1000}s`,
            ),
          );
        }, timeoutMs);

        if (options.unref) timer.unref();
      }

      if (options?.abortSignal) {
        onAbort = () => {
          this.pending.delete(id);

          if (method === "session/new") this.trackCancelledNewSession(id);

          finishReject(new Error("aborted"));
        };

        options.abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve: finishResolve, reject: finishReject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private trackCancelledNewSession(id: number): void {
    const now = Date.now();
    this.sweepCancelledNewSessions(now);

    while (this.cancelledNewSessionIds.size >= ACP_CANCELLED_NEW_SESSION_MAX) {
      const oldest = this.cancelledNewSessionIds.keys().next().value;

      if (oldest === undefined) break;
      this.cancelledNewSessionIds.delete(oldest);
    }

    this.cancelledNewSessionIds.set(id, now);
  }

  private sweepCancelledNewSessions(now: number = Date.now()): void {
    for (const [id, cancelledAt] of this.cancelledNewSessionIds) {
      if (now - cancelledAt < ACP_CANCELLED_NEW_SESSION_TTL_MS) break;
      this.cancelledNewSessionIds.delete(id);
    }
  }

  notify(method: string, params: JsonObject): void {
    if (this.closedError) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  attachSession(sessionId: string, listener: SessionListener): void {
    this.sessions.set(sessionId, listener);
  }

  detachSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  close(): void {
    if (this.closedError) return;
    this.shutdown(new Error("agy acp connection closed"));
    const child = this.child;

    if (!child) return;

    child.stdin?.end();
    child.kill("SIGTERM");

    if (!this.exited && this.killTimer === undefined) {
      this.killTimer = setTimeout(() => {
        this.killTimer = undefined;

        if (this.exited) return;

        try {
          child.kill("SIGKILL");
        } catch {}
      }, ACP_SIGKILL_GRACE_MS);
      this.killTimer.unref();
    }
  }

  private markExited(): void {
    this.exited = true;

    if (this.killTimer !== undefined) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
  }

  private async initialize(): Promise<void> {
    const result = await this.request(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      { timeoutMs: this.initializeTimeoutMs },
    );

    const capabilities = asObject(result.agentCapabilities);
    const meta = asObject(asObject(capabilities?._meta)?.antigravity);

    // system prompt 를 세션마다 넣을 수 없으면 호출자 system 이 조용히 빠진다. 시작을 거부한다.
    if (asObject(meta?.systemPrompt)?.append !== true) {
      throw new AgyAcpProtocolError(
        "agy acp does not support per-session system prompts (_meta.antigravity.systemPrompt.append); run `agy update`",
      );
    }

    // 입력을 text 블록으로 보내면 `/plan` 같은 토큰이 agy 명령으로 펼쳐진다. resource 블록을 받지 못하면 시작을 거부한다.
    if (asObject(capabilities?.promptCapabilities)?.embeddedContext !== true) {
      throw new AgyAcpProtocolError(
        "agy acp does not accept embedded resource prompts (promptCapabilities.embeddedContext); run `agy update`",
      );
    }
  }

  private write(message: JsonObject): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private onStdout(chunk: string): void {
    if (!chunk) return;
    this.buffer += chunk;
    let start = 0;

    for (;;) {
      const newline = this.buffer.indexOf("\n", start);

      if (newline === -1) break;
      const line = this.buffer.slice(start, newline);
      start = newline + 1;
      const message = parseLine(line);

      if (message) this.dispatch(message);

      if (this.closedError) {
        this.buffer = "";

        return;
      }
    }

    if (start > 0) {
      this.buffer = start < this.buffer.length ? this.buffer.slice(start) : "";
    }
  }

  private dispatch(message: JsonObject): void {
    const method = jsonString(message.method);
    const id = jsonNumber(message.id);

    if (method === undefined) {
      if (id === undefined) return;
      const pending = this.pending.get(id);

      if (!pending) {
        if (this.cancelledNewSessionIds.delete(id) && !message.error) {
          const lateSessionId = jsonString(asObject(message.result)?.sessionId);

          if (lateSessionId) closeSession(this, lateSessionId);
        }

        return;
      }

      this.pending.delete(id);
      const error = asObject(message.error);

      if (error) {
        pending.reject(
          new AgyAcpRpcError(
            jsonNumber(error.code) ?? 0,
            jsonString(error.message) ?? "agy acp error",
          ),
        );
      } else {
        pending.resolve(asObject(message.result) ?? {});
      }

      return;
    }

    const params = asObject(message.params) ?? {};

    if (method === "session/update") {
      const update = asObject(params.update);
      const sessionId = jsonString(params.sessionId);

      if (update && sessionId) this.sessions.get(sessionId)?.onUpdate(update);

      return;
    }

    if (message.id === undefined) return;

    if (method === "session/request_permission") {
      // qgrid 요청은 도구를 쓰지 않는다. 항상 거절하고 그 세션에 격리 위반을 알린다.
      this.write({
        jsonrpc: "2.0",
        id: message.id,
        result: { outcome: { outcome: "cancelled" } },
      });
      const sessionId = jsonString(params.sessionId);

      if (sessionId) {
        this.sessions.get(sessionId)?.onPermissionRequest(asObject(params.toolCall));
      }

      return;
    }

    this.write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `qgrid does not support ${method}` },
    });
  }

  private shutdown(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    clearInterval(this.sweepTimer);

    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.cancelledNewSessionIds.clear();
    this.sessions.clear();
    this.pins.clear();

    for (const listener of this.exitListeners) listener();
  }
}

/** 죽은 연결은 다음 요청에서 새로 띄운다(자동 재시도는 하지 않는다). */
export class AgyAcpPool {
  private readonly connections = new Map<string, AgyAcpConnection>();

  constructor(private readonly deps: AgyAcpDeps = {}) {}

  async acquire(home: string, options?: AgyAcpRequestOptions): Promise<AgyAcpConnection> {
    if (options?.abortSignal?.aborted) throw new Error("aborted");

    let connection = this.connections.get(home);

    if (!connection || connection.closed) {
      const created = new AgyAcpConnection(home, this.deps);
      this.connections.set(home, created);
      created.onExit(() => {
        if (this.connections.get(home) === created) this.connections.delete(home);
      });
      created.ready.catch(() => {
        created.close();
      });
      connection = created;
    }

    await waitForReady(connection, options);

    return connection;
  }

  /** 그 HOME 의 살아 있는 프로세스에 이 세션이 쉬고 있는지. 빌리지는 않는다. */
  isPinned(home: string, sessionId: string): boolean {
    const connection = this.connections.get(home);

    return connection !== undefined && !connection.closed && connection.pins.has(sessionId);
  }

  release(home: string): void {
    this.connections.get(home)?.close();
    this.connections.delete(home);
  }

  releaseAll(): void {
    for (const connection of this.connections.values()) connection.close();
    this.connections.clear();
  }

  get size(): number {
    return this.connections.size;
  }
}

export const agyAcpPool = new AgyAcpPool();

/**
 * @param onDelta agent_message_chunk 텍스트(스트리밍 델타). 비스트림 호출은 no-op 을 넘긴다.
 */
export async function runAgyAcpTurn(
  req: AgyTurnRequest,
  onDelta: (text: string) => void,
  pool: AgyAcpPool = agyAcpPool,
): Promise<AgyTurnResult> {
  if (req.abortSignal?.aborted) throw new Error("aborted");

  const startedAt = Date.now();
  const deadlineAt = startedAt + req.timeoutMs;
  const timeoutMessage = `agy session timeout after ${req.timeoutMs / 1000}s`;

  const connection = await pool.acquire(req.home, {
    abortSignal: req.abortSignal,
    timeoutMs: remainingMs(deadlineAt),
    timeoutMessage,
  });

  const needsPin = Boolean(req.pin && (req.pin.keep || req.pin.resumeSessionId));

  const turn: PinnedTurn | null = needsPin
    ? {
        model: req.model,
        effort: req.effort,
        systemDigest: digestSystem(req.system ?? ""),
        history: req.coldHistory ?? [],
        inputInHistory: req.pin?.inputInHistory ?? false,
      }
    : null;

  const resumed = turn ? takeResumable(connection, req, turn) : undefined;

  if (resumed && turn) {
    try {
      return await promptSession(connection, pool, req, onDelta, {
        sessionId: resumed.session.sessionId,
        previousTurns: resumed.session.turns,
        createdAt: resumed.session.createdAt,
        resumed: true,
        turn,
        resumedHistoryDigest: resumed.historyDigest,
        startedAt,
        deadlineAt,
        timeoutMessage,
      });
    } catch (e) {
      if (!(e instanceof PinnedSessionFailed)) throw e;
      logger.info(
        `pinned session ${resumed.session.sessionId} failed (${e.message}); replaying history on a fresh session`,
      );
    }
  }

  const opened = await openSession(connection, pool, req.system ?? "", {
    abortSignal: req.abortSignal,
    timeoutMs: remainingMs(deadlineAt),
    timeoutMessage,
  });

  return promptSession(connection, pool, req, onDelta, {
    sessionId: opened.sessionId,
    initialConfigValues: opened.configValues,
    previousTurns: 0,
    createdAt: Date.now(),
    resumed: false,
    turn,
    startedAt,
    deadlineAt,
    timeoutMessage,
  });
}

/** 이어 쓰던 세션이 아무 출력 없이 RPC 오류로 끝났다. 고정 때문에 요청이 실패하면 안 되므로 새 세션으로 다시 한다. */
class PinnedSessionFailed extends Error {}

interface ResumedPin {
  session: PinnedSession;
  historyDigest: string;
}

/** 회송된 세션을 빌려 이어 쓸 수 있는지 본다. 이어 쓸 수 없으면 그 세션을 닫는다. */
function takeResumable(
  connection: AgyAcpConnection,
  req: AgyTurnRequest,
  turn: PinnedTurn,
): ResumedPin | undefined {
  const sessionId = req.pin?.resumeSessionId;

  if (!sessionId) return undefined;

  const pinned = connection.pins.take(sessionId);

  if (!pinned) {
    logger.info(
      `pinned session ${sessionId} is gone or busy; replaying history on a fresh session`,
    );

    return undefined;
  }

  const check = checkResume(pinned, turn);

  if (check.rejection) {
    logger.info(
      `pinned session ${sessionId} rejected (${check.rejection}); replaying history on a fresh session`,
    );
    closeSession(connection, sessionId);

    return undefined;
  }

  logger.info(`resuming pinned session ${sessionId} (turn ${pinned.turns + 1})`);

  return { session: pinned, historyDigest: check.historyDigest };
}

interface SessionTurn {
  sessionId: string;
  initialConfigValues?: ReadonlyMap<string, string>;
  previousTurns: number;
  /** 세션을 연 시각. 고정 세션 최대 수명(PINNED_MAX_AGE_MS)의 기준이다. */
  createdAt: number;
  /** 이어 쓰는 세션이면 설정을 건너뛰고 새 입력만 보낸다. */
  resumed: boolean;
  turn: PinnedTurn | null;
  resumedHistoryDigest?: string;
  startedAt: number;
  deadlineAt: number;
  timeoutMessage: string;
}

/**
 * 세션 하나로 턴을 실행한다. 깨끗한 end_turn 이고 호출자가 남겨 두길 원하면 세션을 연결에 돌려놓고, 그 밖의
 * 모든 끝(타임아웃·abort·격리 위반·RPC 오류·end_turn 이 아닌 종료)은 세션을 닫는다. 취소된 prompt 도 세션
 * 문맥에 남기 때문이다.
 */
async function promptSession(
  connection: AgyAcpConnection,
  pool: AgyAcpPool,
  req: AgyTurnRequest,
  onDelta: (text: string) => void,
  {
    sessionId,
    initialConfigValues,
    previousTurns,
    createdAt,
    resumed,
    turn,
    resumedHistoryDigest,
    startedAt,
    deadlineAt,
    timeoutMessage,
  }: SessionTurn,
): Promise<AgyTurnResult> {
  const ttftTracker = createTtftTracker();
  const onTrackedDelta = ttftTracker.wrapDelta(onDelta);
  let text = "";
  let violation: AntigravityIsolationError | null = null;
  let cleanupAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let keep: PinnedSession | null = null;

  const cancel = () => connection.notify("session/cancel", { sessionId });

  try {
    // 이어 쓰던 세션이 실패해 새 세션을 여는 동안 abort 됐을 수 있다.
    if (req.abortSignal?.aborted) throw new Error("aborted");

    if (!resumed) {
      await configureSession(
        connection,
        sessionId,
        {
          model: req.model,
          thought_level: req.effort,
          mode: "default",
        },
        {
          deadlineAt,
          abortSignal: req.abortSignal,
          timeoutMessage,
          initialConfigValues,
        },
      );
    }

    const promptCancel = new AbortController();

    const interrupted = new Promise<never>((_, reject) => {
      const stop = (error: Error) => {
        cancel();
        reject(error);
        promptCancel.abort();
      };

      connection.attachSession(sessionId, {
        onUpdate: (update) => {
          const kind = jsonString(update.sessionUpdate);

          if (kind === "agent_message_chunk") {
            const chunk = jsonString(asObject(update.content)?.text);

            if (chunk) {
              text += chunk;
              onTrackedDelta(chunk);
            }

            return;
          }

          if (kind === "tool_call" || kind === "tool_call_update") {
            violation ??= new AntigravityIsolationError(toolName(update));
            stop(violation);
          }
        },
        onPermissionRequest: (toolCall) => {
          violation ??= new AntigravityIsolationError(toolName(toolCall ?? {}));
          stop(violation);
        },
      });

      // 새 세션으로 다시 시도해도 요청 전체의 마감은 그대로다.
      timer = setTimeout(() => stop(new Error(timeoutMessage)), remainingMs(deadlineAt));
      const onAbort = () => stop(new Error("aborted"));
      req.abortSignal?.addEventListener("abort", onAbort, { once: true });
      cleanupAbort = () => req.abortSignal?.removeEventListener("abort", onAbort);
    });

    interrupted.catch(() => {});

    ttftTracker.markStart();
    let result: JsonObject;

    const buildMessage = resumed ? buildAgyResumeMessage : buildAgyUserMessage;
    const prompt = buildMessage({ coldHistory: req.coldHistory, input: req.input });

    const promptRequest = connection.request(
      "session/prompt",
      { sessionId, prompt: [promptBlock(prompt)] },
      { abortSignal: promptCancel.signal },
    );

    promptRequest.catch(() => {});

    try {
      result = await Promise.race([promptRequest, interrupted]);
    } catch (e) {
      if (violation) throw violation;

      if (isAuthRequired(e)) {
        pool.release(req.home);
        throw new AntigravityAuthRequiredError();
      }

      if (e instanceof AgyAcpRpcError) {
        // 이어 쓰던 세션이 아직 아무것도 내보내지 않았으면 새 세션에 재생한다. quota 오류는 새 세션도 같다.
        if (resumed && text === "" && !AGY_QUOTA_EXHAUSTED_RE.test(e.message)) {
          throw new PinnedSessionFailed(e.message);
        }

        return errorResult(e.message, startedAt, sessionId, ttftTracker.value(), previousTurns + 1);
      }

      throw e;
    }

    if (violation) throw violation;

    const stopReason = jsonString(result.stopReason) ?? "unknown";
    const usage = asObject(result.usage) ?? {};
    const isError = stopReason !== "end_turn";

    if (!isError && req.pin?.keep && turn) {
      keep = {
        sessionId,
        model: turn.model,
        effort: turn.effort,
        systemDigest: turn.systemDigest,
        historyLength: turn.history.length,
        historyDigest: resumedHistoryDigest ?? digestHistory(turn.history),
        lastUserText: req.pin.inputInHistory ? null : userInputToText(req.input),
        lastReply: text,
        turns: previousTurns + 1,
        createdAt,
      };
    }

    return {
      text: stripFences(text),
      usage: toAgyUsageBreakdown({
        input_tokens: jsonNumber(usage.inputTokens),
        cache_read_tokens: jsonNumber(usage.cachedReadTokens),
        output_tokens: jsonNumber(usage.outputTokens),
        thinking_tokens: jsonNumber(usage.thoughtTokens),
      }),
      durationMs: Date.now() - startedAt,
      status: isError ? stopReason.toUpperCase() : "SUCCESS",
      errorMessage: isError ? `agy stopped the turn: ${stopReason}` : undefined,
      isError,
      quotaExhausted: false,
      conversationId: sessionId,
      agentName: ANTIGRAVITY_ACP_AGENT_NAME,
      ttftMs: ttftTracker.value(),
      sessionTurns: previousTurns + 1,
    };
  } finally {
    clearTimeout(timer);
    cleanupAbort?.();
    connection.detachSession(sessionId);

    if (keep && !connection.closed) connection.pins.put(keep);
    else closeSession(connection, sessionId);
  }
}

/**
 * 그 HOME 의 상주 프로세스를 띄우고 빈 세션 하나를 열었다 닫는다. 새 프로세스의 첫 `session/new` 가
 * 유독 느려서(측정 약 1.7초, 이후 약 0.01초) 첫 요청 대신 여기서 치른다. 모델은 호출하지 않는다.
 */
export async function warmAgyAcp(home: string, pool: AgyAcpPool = agyAcpPool): Promise<void> {
  const connection = await pool.acquire(home, { timeoutMs: ACP_SETUP_TIMEOUT_MS });
  const opened = await openSession(connection, pool, "", { timeoutMs: ACP_SETUP_TIMEOUT_MS });

  closeSession(connection, opened.sessionId);
}

export async function openSession(
  connection: AgyAcpConnection,
  pool: AgyAcpPool,
  system: string,
  options?: AgyAcpRequestOptions,
): Promise<OpenedAgySession> {
  try {
    const created = await connection.request(
      "session/new",
      {
        cwd: ANTIGRAVITY_CWD,
        mcpServers: [],
        _meta: { antigravity: { systemPrompt: { append: system } } },
      },
      options,
    );

    const id = jsonString(created.sessionId);

    if (!id) throw new AgyAcpProtocolError("agy acp session/new returned no sessionId");

    return {
      sessionId: id,
      configValues: extractConfigValues(created.configOptions),
    };
  } catch (e) {
    if (isAuthRequired(e)) {
      // 로그인 상태가 바뀌어도 같은 프로세스가 반영하는지 확인되지 않아 연결을 내린다.
      pool.release(connection.home);
      throw new AntigravityAuthRequiredError();
    }

    throw e;
  }
}

/** 응답을 기다리지 않는다. 닫기 실패는 그 세션만의 문제라 기록만 한다. */
function closeSession(connection: AgyAcpConnection, sessionId: string): void {
  connection
    .request("session/close", { sessionId }, { timeoutMs: ACP_CLOSE_TIMEOUT_MS, unref: true })
    .catch((cause: unknown) => {
      logger.debug(`session/close failed: ${asError(cause).message}`);
    });
}

export async function configureSession(
  connection: AgyAcpConnection,
  sessionId: string,
  values: Record<string, string>,
  options?: ConfigureSessionOptions,
): Promise<void> {
  const current = new Map(options?.initialConfigValues);

  for (const [configId, value] of Object.entries(values)) {
    if (options?.abortSignal?.aborted) throw new Error("aborted");

    if (current.get(configId) === value) continue;

    let result: JsonObject;

    try {
      result = await connection.request(
        "session/set_config_option",
        {
          sessionId,
          configId,
          value,
        },
        {
          abortSignal: options?.abortSignal,
          timeoutMs:
            options?.deadlineAt !== undefined ? remainingMs(options.deadlineAt) : undefined,
          timeoutMessage: options?.timeoutMessage,
        },
      );
    } catch (e) {
      // 프로세스·인증 문제가 아니다. 세션은 호출자의 finally 가 닫고 연결은 그대로 둔다.
      if (configId === "model" && isUnknownModel(e)) {
        throw new AntigravityModelUnavailableError(value, e.message);
      }

      throw e;
    }

    // 모델이 바뀌면 agy 가 기본 thought_level 을 초기화할 수 있으므로 응답에 명시된 값만 신뢰한다.
    if (configId === "model") current.delete("thought_level");

    const returned = extractConfigValues(result.configOptions);

    for (const [id, currentValue] of returned) current.set(id, currentValue);

    const appliedValue = returned.get(configId);

    if (appliedValue !== value) {
      throw new AgyAcpProtocolError(
        `agy acp did not apply ${configId}=${value} (current: ${appliedValue ?? "<missing>"})`,
      );
    }
  }
}

function extractConfigValues(raw: JsonValue | undefined): Map<string, string> {
  const values = new Map<string, string>();

  if (!Array.isArray(raw)) return values;

  for (const option of raw) {
    const obj = asObject(option);
    const id = jsonString(obj?.id);
    const currentValue = jsonString(obj?.currentValue);

    if (id !== undefined && currentValue !== undefined) values.set(id, currentValue);
  }

  return values;
}

function remainingMs(deadlineAt: number): number {
  return Math.max(0, deadlineAt - Date.now());
}

function waitForReady(connection: AgyAcpConnection, options?: AgyAcpRequestOptions): Promise<void> {
  if (!options?.abortSignal && options?.timeoutMs === undefined) {
    return connection.ready;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }

      if (onAbort && options.abortSignal) {
        options.abortSignal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
    };

    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    if (options.timeoutMs !== undefined) {
      const timeoutMs = Math.max(0, options.timeoutMs);
      timer = setTimeout(
        () =>
          done(() =>
            reject(
              new Error(
                options.timeoutMessage ?? `agy acp initialize timed out after ${timeoutMs / 1000}s`,
              ),
            ),
          ),
        timeoutMs,
      );
    }

    if (options.abortSignal) {
      onAbort = () => done(() => reject(new Error("aborted")));
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    connection.ready.then(
      () => done(resolve),
      (err) => done(() => reject(err)),
    );
  });
}

function isUnknownModel(cause: unknown): cause is AgyAcpRpcError {
  return (
    cause instanceof AgyAcpRpcError &&
    (cause.rpcCode === ACP_INVALID_PARAMS_CODE || /unknown model/i.test(cause.message))
  );
}

function errorResult(
  message: string,
  startedAt: number,
  sessionId: string,
  ttftMs: number | null,
  sessionTurns: number,
): AgyTurnResult {
  return {
    text: "",
    usage: toAgyUsageBreakdown({}),
    durationMs: Date.now() - startedAt,
    status: "ERROR",
    errorMessage: message,
    isError: true,
    quotaExhausted: AGY_QUOTA_EXHAUSTED_RE.test(message),
    conversationId: sessionId,
    agentName: ANTIGRAVITY_ACP_AGENT_NAME,
    ttftMs,
    sessionTurns,
  };
}

/**
 * 사용자 메시지를 resource 블록 하나로 싣는다. text 블록은 어디에 있든 `/plan`·`/learn`·`/grill-me` 토큰을 agy
 * 명령으로 펼쳐(측정 agy 1.5.22: 입력 395 → 1,177 토큰, plan mode 응답) 호출자 텍스트가 바뀐다. 설정으로는 끌 수
 * 없고 resource 블록은 펼치지 않는다.
 */
export function promptBlock(text: string): JsonObject {
  return { type: "resource", resource: { uri: "qgrid://input", mimeType: "text/plain", text } };
}

export function toolName(update: JsonObject): string {
  return jsonString(update.name) ?? jsonString(update.title) ?? "unknown";
}

function parseLine(line: string): JsonObject | null {
  if (!line.trim()) return null;

  try {
    // JSON.parse without a reviver yields only JSON values.
    const value: JsonValue = JSON.parse(line);

    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function asObject(value: JsonValue | undefined): JsonObject | null {
  return isJsonObject(value) ? value : null;
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
