/**
 * agy-acp — 계정(HOME)마다 상주하는 `agy acp` 프로세스와, 요청마다 여는 ACP 세션으로 한 턴을 실행한다.
 *
 *  - 프로세스는 기본 도구를 뺀 qgrid base agent(`--agent`)로 뜬다. 요청별 system prompt 는
 *    `session/new` 의 `_meta.antigravity.systemPrompt.append` 로, 모델·effort·mode 는
 *    `session/set_config_option` 으로 세션마다 정한다.
 *  - 도구 호출(`tool_call`)이나 권한 요청이 오면 격리 위반으로 그 턴을 끊는다. 권한 요청은 항상 거절한다.
 *  - 없는 `--agent` 이름은 오류 없이 기본 agent 로 대체되고 ACP 는 어떤 agent 인지 알려 주지 않는다. 그래서
 *    spawn 직전에 base agent 파일을 다시 쓴다.
 *  - 계정이 풀에 들어오면 dispatcher 가 `warmAgyAcp` 로 프로세스와 첫 세션 비용을 미리 치른다.
 *  - `agy acp` 에는 `--settings` 가 없다. 유료 크레딧 폴백·도구 자동 승인 차단은 HOME 별 settings.json
 *    게이트(agy-cli)가 맡는다.
 * 계약 전체: packages/cli/skills/qgrid/references/antigravity-agy-runtime.md
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";

import { getLogger } from "@logtape/logtape";

import { stripFences } from "../anthropic/fence-strip";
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
import { buildAgyUserMessage } from "./agy-input";
import { AGY_QUOTA_EXHAUSTED_RE, toAgyUsageBreakdown } from "./agy-result";
import {
  ANTIGRAVITY_ACP_AGENT_NAME,
  ANTIGRAVITY_AGY_COMMAND,
  ANTIGRAVITY_CWD,
  antigravityAgentsDir,
} from "./antigravity-constants";

const logger = getLogger(["qgrid", "antigravity-acp"]);

const ACP_PROTOCOL_VERSION = 1;
const ACP_STDERR_CAP = 4096;

// ACP 가 인증 실패에 쓰는 JSON-RPC 코드. 메시지는 "Authentication required".
const ACP_AUTH_REQUIRED_CODE = -32000;

export class AgyAcpProtocolError extends Error {
  readonly code = "ANTIGRAVITY_ACP_PROTOCOL" as const;
  constructor(message: string) {
    super(message);
    this.name = "AgyAcpProtocolError";
  }
}

/** JSON-RPC 오류 응답. */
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

export interface AgyAcpDeps {
  spawn?: typeof nodeSpawn;
  command?: string;
  cwd?: string;
  agentsDir?: string;
  env?: NodeJS.ProcessEnv;
}

function isAuthRequired(cause: unknown): boolean {
  return (
    cause instanceof AgyAcpRpcError &&
    (cause.rpcCode === ACP_AUTH_REQUIRED_CODE || /authentication required/i.test(cause.message))
  );
}

/** 한 HOME 의 `agy acp` 프로세스. JSON-RPC 를 줄 단위 JSON 으로 주고받는다. */
export class AgyAcpConnection {
  readonly ready: Promise<void>;
  private readonly child: ChildProcess | null;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, SessionListener>();
  private readonly exitListeners: Array<() => void> = [];
  private nextId = 0;
  private buffer = "";
  private stderr = "";
  private closedError: Error | null = null;

  constructor(
    readonly home: string,
    deps: AgyAcpDeps = {},
  ) {
    const cwd = ensureAntigravityCwd(deps.cwd);
    const agentsDir = deps.agentsDir ?? antigravityAgentsDir(deps.cwd);
    // 없는 agent 이름은 기본 agent(도구 활성)로 조용히 대체되므로 spawn 직전에 항상 다시 쓴다.
    writeAgentFile(
      agentsDir,
      ANTIGRAVITY_ACP_AGENT_NAME,
      buildAgentDefinition(ANTIGRAVITY_ACP_AGENT_NAME),
    );

    let child: ChildProcess | null = null;
    let spawnError: Error | null = null;

    try {
      child = (deps.spawn ?? nodeSpawn)(
        deps.command ?? ANTIGRAVITY_AGY_COMMAND,
        ["acp", "--agent", ANTIGRAVITY_ACP_AGENT_NAME],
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
      this.closedError = spawnError ?? new Error("agy acp did not start");
      this.ready = Promise.reject(this.closedError);
      this.ready.catch(() => {});

      return;
    }

    child.stdout?.on("data", (d: Buffer) => this.onStdout(d.toString()));
    child.stderr?.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-ACP_STDERR_CAP);
    });
    child.stdin?.on("error", () => {
      // 자식이 먼저 죽으면 EPIPE 가 난다. close/error 핸들러가 실패를 보고한다.
    });
    child.on("error", (err) =>
      this.shutdown(isSpawnMissingError(err) ? missingCliError() : asError(err)),
    );
    child.on("close", (code) =>
      this.shutdown(
        new Error(
          `agy acp exited (code ${code ?? "null"})${this.stderr.trim() ? ` — stderr: ${this.stderr.trim()}` : ""}`,
        ),
      ),
    );

    this.ready = this.initialize();
    this.ready.catch(() => {});
  }

  get closed(): boolean {
    return this.closedError !== null;
  }

  onExit(listener: () => void): void {
    this.exitListeners.push(listener);
  }

  request(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.closedError) return Promise.reject(this.closedError);

    const id = ++this.nextId;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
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
    this.child?.stdin?.end();
    this.child?.kill();
  }

  private async initialize(): Promise<void> {
    const result = await this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });

    const capabilities = asObject(result.agentCapabilities);
    const meta = asObject(asObject(capabilities?._meta)?.antigravity);

    // system prompt 를 세션마다 넣을 수 없으면 호출자 system 이 조용히 빠진다. 시작을 거부한다.
    if (asObject(meta?.systemPrompt)?.append !== true) {
      throw new AgyAcpProtocolError(
        "agy acp does not support per-session system prompts (_meta.antigravity.systemPrompt.append); run `agy update`",
      );
    }
  }

  private write(message: JsonObject): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";

    for (const line of lines) {
      const message = parseLine(line);

      if (message) this.dispatch(message);
    }
  }

  private dispatch(message: JsonObject): void {
    const method = jsonString(message.method);
    const id = jsonNumber(message.id);

    if (method === undefined) {
      if (id === undefined) return;
      const pending = this.pending.get(id);

      if (!pending) return;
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

    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.sessions.clear();

    for (const listener of this.exitListeners) listener();
  }
}

/** HOME 별 상주 연결. 죽은 연결은 다음 요청에서 새로 띄운다(자동 재시도는 하지 않는다). */
export class AgyAcpPool {
  private readonly connections = new Map<string, AgyAcpConnection>();

  constructor(private readonly deps: AgyAcpDeps = {}) {}

  async acquire(home: string): Promise<AgyAcpConnection> {
    let connection = this.connections.get(home);

    if (!connection || connection.closed) {
      const created = new AgyAcpConnection(home, this.deps);
      this.connections.set(home, created);
      created.onExit(() => {
        if (this.connections.get(home) === created) this.connections.delete(home);
      });
      connection = created;
    }

    try {
      await connection.ready;
    } catch (e) {
      connection.close();
      throw e;
    }

    return connection;
  }

  /** 계정 제거·재연결·로그인 변경 시 그 HOME 의 프로세스를 내린다. */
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
 * ACP 세션으로 한 턴을 실행한다. 반환 형태는 기존 세션 러너와 같다.
 * @param onDelta agent_message_chunk 텍스트(스트리밍 델타). 비스트림 호출은 no-op 을 넘긴다.
 */
export async function runAgyAcpTurn(
  req: AgyTurnRequest,
  onDelta: (text: string) => void,
  pool: AgyAcpPool = agyAcpPool,
): Promise<AgyTurnResult> {
  if (req.abortSignal?.aborted) throw new Error("aborted");

  const startedAt = Date.now();
  const connection = await pool.acquire(req.home);
  const sessionId = await openSession(connection, pool, req.system ?? "");
  const ttftTracker = createTtftTracker();
  const onTrackedDelta = ttftTracker.wrapDelta(onDelta);
  let text = "";
  let violation: AntigravityIsolationError | null = null;
  let cleanupAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => connection.notify("session/cancel", { sessionId });

  try {
    await configureSession(connection, sessionId, {
      model: req.model,
      thought_level: req.effort,
      mode: "default",
    });

    const interrupted = new Promise<never>((_, reject) => {
      const stop = (error: Error) => {
        cancel();
        reject(error);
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

      timer = setTimeout(
        () => stop(new Error(`agy session timeout after ${req.timeoutMs / 1000}s`)),
        req.timeoutMs,
      );
      const onAbort = () => stop(new Error("aborted"));
      req.abortSignal?.addEventListener("abort", onAbort, { once: true });
      cleanupAbort = () => req.abortSignal?.removeEventListener("abort", onAbort);
    });

    interrupted.catch(() => {});

    ttftTracker.markStart();
    let result: JsonObject;

    try {
      result = await Promise.race([
        connection.request("session/prompt", {
          sessionId,
          prompt: [
            {
              type: "text",
              text: buildAgyUserMessage({ coldHistory: req.coldHistory, input: req.input }),
            },
          ],
        }),
        interrupted,
      ]);
    } catch (e) {
      if (violation) throw violation;

      if (isAuthRequired(e)) {
        pool.release(req.home);
        throw new AntigravityAuthRequiredError();
      }

      if (e instanceof AgyAcpRpcError) {
        return errorResult(e.message, startedAt, sessionId, ttftTracker.value());
      }

      throw e;
    }

    if (violation) throw violation;

    const stopReason = jsonString(result.stopReason) ?? "unknown";
    const usage = asObject(result.usage) ?? {};
    const isError = stopReason !== "end_turn";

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
    };
  } finally {
    clearTimeout(timer);
    cleanupAbort?.();
    connection.detachSession(sessionId);
    closeSession(connection, sessionId);
  }
}

/**
 * 그 HOME 의 상주 프로세스를 띄우고 빈 세션 하나를 열었다 닫는다. 새 프로세스의 첫 `session/new` 가
 * 유독 느려서(측정 약 1.7초, 이후 약 0.01초) 첫 요청 대신 여기서 치른다. 모델은 호출하지 않는다.
 */
export async function warmAgyAcp(home: string, pool: AgyAcpPool = agyAcpPool): Promise<void> {
  const connection = await pool.acquire(home);
  const sessionId = await openSession(connection, pool, "");

  closeSession(connection, sessionId);
}

/** `session/new` 로 세션을 연다. 미인증(-32000)은 그 HOME 의 연결을 내리고 재인증 오류로 바꾼다. */
async function openSession(
  connection: AgyAcpConnection,
  pool: AgyAcpPool,
  system: string,
): Promise<string> {
  try {
    const created = await connection.request("session/new", {
      cwd: ANTIGRAVITY_CWD,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: system } } },
    });

    const id = jsonString(created.sessionId);

    if (!id) throw new AgyAcpProtocolError("agy acp session/new returned no sessionId");

    return id;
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
  connection.request("session/close", { sessionId }).catch((cause: unknown) => {
    logger.debug(`session/close failed: ${asError(cause).message}`);
  });
}

/** 모델·effort·mode 를 정하고, 돌려받은 configOptions 로 실제 적용 값을 확인한다. */
async function configureSession(
  connection: AgyAcpConnection,
  sessionId: string,
  values: Record<string, string>,
): Promise<void> {
  for (const [configId, value] of Object.entries(values)) {
    const result = await connection.request("session/set_config_option", {
      sessionId,
      configId,
      value,
    });

    const options = Array.isArray(result.configOptions) ? result.configOptions : [];

    const applied = options
      .map((option) => asObject(option))
      .find((option) => jsonString(option?.id) === configId);

    if (jsonString(applied?.currentValue) !== value) {
      throw new AgyAcpProtocolError(
        `agy acp did not apply ${configId}=${value} (current: ${jsonString(applied?.currentValue) ?? "<missing>"})`,
      );
    }
  }
}

function errorResult(
  message: string,
  startedAt: number,
  sessionId: string,
  ttftMs: number | null,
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
  };
}

function toolName(update: JsonObject): string {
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

function asObject(value: JsonValue | undefined): JsonObject | null {
  return isJsonObject(value) ? value : null;
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
