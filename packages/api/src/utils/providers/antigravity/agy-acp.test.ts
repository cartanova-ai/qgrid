import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgyAcpPool, AgyAcpProtocolError, runAgyAcpTurn, warmAgyAcp } from "./agy-acp";
import { AntigravityAuthRequiredError } from "./agy-cli";
import { AntigravityCapacityError, AntigravityIsolationError, AntigravityModelUnavailableError } from "./agy-agent";
import {
  AGY_IMAGE_TOOL,
  agyBrainDir,
  AgyImageTurnError,
  drainPendingImageCleanups,
  pngDimensions,
  runAgyImageTurn,
} from "./agy-image";
import { AGY_HISTORY_HEADER } from "./agy-input";
import { ANTIGRAVITY_ACP_AGENT_NAME, ANTIGRAVITY_IMAGE_AGENT_NAME } from "./antigravity-constants";

type Message = Record<string, any>;
type Handler = (msg: Message, server: FakeServer) => void;

/** 줄 단위 JSON-RPC 로 `agy acp` 를 흉내 내는 가짜 자식 프로세스. */
class FakeServer {
  readonly received: Message[] = [];
  readonly kill = vi.fn(() => this.exit(null));
  readonly child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: () => void };
  private buffer = "";

  constructor(private readonly handler: Handler) {
    const stdin = new PassThrough();
    this.child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin,
      kill: this.kill,
    });
    stdin.on("data", (d: Buffer) => {
      this.buffer += d.toString();
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        this.received.push(msg);
        this.handler(msg, this);
      }
    });
  }

  send(msg: Message): void {
    this.child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  }

  reply(msg: Message, result: Message): void {
    this.send({ id: msg.id, result });
  }

  fail(msg: Message, code: number, message: string): void {
    this.send({ id: msg.id, error: { code, message } });
  }

  update(sessionId: string, update: Message): void {
    this.send({ method: "session/update", params: { sessionId, update } });
  }

  exit(code: number | null): void {
    this.child.emit("close", code);
  }

  methods(): string[] {
    return this.received.map((m) => m.method).filter(Boolean);
  }
}

const SID = "sess-1";

function configEcho(msg: Message) {
  return { configOptions: [{ id: msg.params.configId, currentValue: msg.params.value }] };
}

/** 정상 동작하는 ACP 서버. onPrompt 로 턴 중 동작을 바꾼다. */
function acpServer(onPrompt: (msg: Message, server: FakeServer) => void, overrides: Partial<Record<string, Handler>> = {}): Handler {
  return (msg, server) => {
    const custom = overrides[msg.method];

    if (custom) return custom(msg, server);

    switch (msg.method) {
      case "initialize":
        return server.reply(msg, {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: { embeddedContext: true },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        });
      case "session/new":
        return server.reply(msg, { sessionId: SID });
      case "session/set_config_option":
        return server.reply(msg, configEcho(msg));
      case "session/prompt":
        return onPrompt(msg, server);
      case "session/close":
        return server.reply(msg, {});
      default:
        return undefined;
    }
  };
}

const finishTurn = (msg: Message, server: FakeServer) => {
  server.update(SID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "po" } });
  server.update(SID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ng" } });
  server.reply(msg, {
    stopReason: "end_turn",
    usage: { inputTokens: 470, cachedReadTokens: 30, outputTokens: 20, thoughtTokens: 15 },
  });
};

let cwd: string;
let servers: FakeServer[];

function poolWith(handler: Handler): AgyAcpPool {
  const spawn = vi.fn(() => {
    const server = new FakeServer(handler);
    servers.push(server);

    return server.child;
  });

  // SAFETY: the fake child implements the ChildProcess surface agy-acp uses (stdio streams, events, kill).
  return new AgyAcpPool({ spawn: spawn as never, cwd, command: "agy" });
}

const req = {
  home: "/var/lib/qgrid/agy/a",
  model: "gemini-4-hydrogen" as const,
  effort: "low" as const,
  system: "Answer briefly.",
  timeoutMs: 5_000,
  input: [{ type: "text" as const, text: "hi", text_elements: [] }],
};

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "qgrid-acp-cwd-"));
  servers = [];
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("runAgyAcpTurn", () => {
  it("세션을 열어 system·모델·effort·mode 를 정하고, 델타와 usage 를 돌려준 뒤 세션을 닫는다", async () => {
    const pool = poolWith(acpServer(finishTurn));
    const deltas: string[] = [];
    const result = await runAgyAcpTurn(req, (t) => deltas.push(t), pool);

    expect(deltas).toEqual(["po", "ng"]);
    expect(result).toMatchObject({
      text: "pong",
      status: "SUCCESS",
      isError: false,
      quotaExhausted: false,
      conversationId: SID,
      agentName: ANTIGRAVITY_ACP_AGENT_NAME,
      usage: { inputTokens: 500, cachedInputTokens: 30, outputTokens: 20, reasoningOutputTokens: 15 },
    });

    const server = servers[0]!;
    const created = server.received.find((m) => m.method === "session/new");
    expect(created?.params._meta).toEqual({ antigravity: { systemPrompt: { append: "Answer briefly." } } });
    const config = server.received
      .filter((m) => m.method === "session/set_config_option")
      .map((m) => [m.params.configId, m.params.value]);
    expect(config).toEqual([
      ["model", "gemini-4-hydrogen"],
      ["thought_level", "low"],
      ["mode", "default"],
    ]);
    // text 블록은 `/plan` 같은 토큰을 agy 명령으로 펼치므로 입력은 resource 블록 하나로 간다.
    const prompt = server.received.find((m) => m.method === "session/prompt");
    expect(prompt?.params.prompt).toEqual([
      { type: "resource", resource: { uri: "qgrid://input", mimeType: "text/plain", text: "hi" } },
    ]);
    await vi.waitFor(() => expect(server.methods()).toContain("session/close"));
  });

  it("base agent 파일을 spawn 직전에 쓰고 그 이름으로 띄운다", async () => {
    const spawn = vi.fn(() => {
      const server = new FakeServer(acpServer(finishTurn));
      servers.push(server);

      return server.child;
    });
    // SAFETY: see poolWith.
    const pool = new AgyAcpPool({ spawn: spawn as never, cwd, command: "agy" });
    await runAgyAcpTurn(req, () => {}, pool);

    expect(spawn).toHaveBeenCalledWith(
      "agy",
      ["acp", "--agent", ANTIGRAVITY_ACP_AGENT_NAME, "--disable-telemetry", "--include-default-customizations=false"],
      expect.objectContaining({ cwd }),
    );
    const agentFile = path.join(cwd, ".agents", "agents", ANTIGRAVITY_ACP_AGENT_NAME, "agent.md");
    expect(readFileSync(agentFile, "utf8")).toContain("excludeDefaultComponents: true");
  });

  it("같은 HOME 은 프로세스 하나를 재사용한다", async () => {
    const pool = poolWith(acpServer(finishTurn));
    await runAgyAcpTurn(req, () => {}, pool);
    await runAgyAcpTurn(req, () => {}, pool);
    await runAgyAcpTurn({ ...req, home: "/var/lib/qgrid/agy/b" }, () => {}, pool);

    expect(servers).toHaveLength(2);
    expect(pool.size).toBe(2);
  });

  it("세션별 system prompt 를 지원하지 않는 agy 는 시작을 거부한다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        initialize: (msg, server) => server.reply(msg, { protocolVersion: 1, agentCapabilities: {} }),
      }),
    );
    await expect(runAgyAcpTurn(req, () => {}, pool)).rejects.toBeInstanceOf(AgyAcpProtocolError);
    expect(servers[0]!.kill).toHaveBeenCalled();
  });

  it("resource 블록을 받지 않는 agy 는 시작을 거부한다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        initialize: (msg, server) =>
          server.reply(msg, {
            protocolVersion: 1,
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          }),
      }),
    );
    await expect(runAgyAcpTurn(req, () => {}, pool)).rejects.toThrow("promptCapabilities.embeddedContext");
    expect(servers[0]!.methods()).not.toContain("session/prompt");
  });

  it("설정 값이 적용되지 않으면 프롬프트를 보내지 않는다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        "session/set_config_option": (msg, server) =>
          server.reply(msg, { configOptions: [{ id: msg.params.configId, currentValue: "high" }] }),
      }),
    );
    await expect(runAgyAcpTurn(req, () => {}, pool)).rejects.toThrow(
      "agy acp did not apply model=gemini-4-hydrogen (current: high)",
    );
    expect(servers[0]!.methods()).not.toContain("session/prompt");
  });

  it("플랜에 없는 모델(-32602 Unknown model ID)은 모델 거부로 실패하고, 세션만 닫고 프로세스는 남긴다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        "session/set_config_option": (msg, server) =>
          msg.params.configId === "model" && msg.params.value === "gemini-4-neon"
            ? server.fail(msg, -32602, "Unknown model ID: gemini-4-neon")
            : server.reply(msg, configEcho(msg)),
      }),
    );
    const error = await runAgyAcpTurn({ ...req, model: "gemini-4-neon" }, () => {}, pool).catch((e) => e);

    expect(error).toBeInstanceOf(AntigravityModelUnavailableError);
    expect(error).toMatchObject({ model: "gemini-4-neon", agyMessage: "Unknown model ID: gemini-4-neon" });
    const server = servers[0]!;
    expect(server.methods()).not.toContain("session/prompt");
    await vi.waitFor(() => expect(server.methods()).toContain("session/close"));
    expect(server.kill).not.toHaveBeenCalled();

    await expect(runAgyAcpTurn(req, () => {}, pool)).resolves.toMatchObject({ status: "SUCCESS" });
    expect(servers).toHaveLength(1);
  });

  it("모델이 아닌 설정의 -32602 는 모델 거부로 바꾸지 않는다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        "session/set_config_option": (msg, server) =>
          msg.params.configId === "thought_level"
            ? server.fail(msg, -32602, "Invalid value")
            : server.reply(msg, configEcho(msg)),
      }),
    );
    const error = await runAgyAcpTurn(req, () => {}, pool).catch((e) => e);

    expect(error).not.toBeInstanceOf(AntigravityModelUnavailableError);
    expect(error.message).toBe("Invalid value");
  });

  it("도구 호출이 오면 턴을 취소하고 격리 위반으로 실패한다", async () => {
    const pool = poolWith(
      acpServer((msg, server) => {
        server.update(SID, { sessionUpdate: "tool_call", name: "run_command", status: "in_progress" });
        setTimeout(() => server.reply(msg, { stopReason: "cancelled" }), 5);
      }),
    );
    const error = await runAgyAcpTurn(req, () => {}, pool).catch((e) => e);

    expect(error).toBeInstanceOf(AntigravityIsolationError);
    expect(error.message).toContain('"run_command"');
    expect(servers[0]!.methods()).toContain("session/cancel");
  });

  it("권한 요청은 항상 거절하고 격리 위반으로 실패한다", async () => {
    const pool = poolWith(
      acpServer((msg, server) => {
        server.send({
          id: 99,
          method: "session/request_permission",
          params: { sessionId: SID, toolCall: { name: "write_file" } },
        });
        setTimeout(() => server.reply(msg, { stopReason: "cancelled" }), 5);
      }),
    );
    const error = await runAgyAcpTurn(req, () => {}, pool).catch((e) => e);

    expect(error).toBeInstanceOf(AntigravityIsolationError);
    const answer = servers[0]!.received.find((m) => m.id === 99 && !m.method);
    expect(answer?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("미인증(-32000)은 재인증 오류로 바꾸고 그 HOME 의 프로세스를 내린다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        "session/new": (msg, server) => server.fail(msg, -32000, "Authentication required"),
      }),
    );
    await expect(runAgyAcpTurn(req, () => {}, pool)).rejects.toBeInstanceOf(
      AntigravityAuthRequiredError,
    );
    expect(servers[0]!.kill).toHaveBeenCalled();
    expect(pool.size).toBe(0);
  });

  it("end_turn 이 아닌 종료는 오류 결과, quota 문구 오류는 quotaExhausted", async () => {
    const refused = poolWith(acpServer((msg, server) => server.reply(msg, { stopReason: "refusal" })));
    await expect(runAgyAcpTurn(req, () => {}, refused)).resolves.toMatchObject({
      isError: true,
      status: "REFUSAL",
      quotaExhausted: false,
    });

    const exhausted = poolWith(
      acpServer((msg, server) => server.fail(msg, -32603, "RESOURCE_EXHAUSTED: weekly quota exceeded")),
    );
    await expect(runAgyAcpTurn(req, () => {}, exhausted)).resolves.toMatchObject({
      isError: true,
      quotaExhausted: true,
      errorMessage: "RESOURCE_EXHAUSTED: weekly quota exceeded",
    });
  });

  it("타임아웃과 abort 는 세션을 취소하고 실패한다", async () => {
    const hang = () => {};
    const timedOut = poolWith(acpServer(hang));
    await expect(runAgyAcpTurn({ ...req, timeoutMs: 20 }, () => {}, timedOut)).rejects.toThrow(
      "agy session timeout",
    );
    expect(servers[0]!.methods()).toContain("session/cancel");

    const controller = new AbortController();
    const aborted = poolWith(acpServer(() => setTimeout(() => controller.abort(), 5)));
    await expect(
      runAgyAcpTurn({ ...req, abortSignal: controller.signal }, () => {}, aborted),
    ).rejects.toThrow("aborted");
  });

  it("턴 중 프로세스가 죽으면 실패하고, 다음 요청은 새 프로세스를 띄운다", async () => {
    let first = true;
    const pool = poolWith(
      acpServer((msg, server) => {
        if (first) {
          first = false;
          server.exit(1);

          return;
        }

        finishTurn(msg, server);
      }),
    );
    await expect(runAgyAcpTurn(req, () => {}, pool)).rejects.toThrow("agy acp exited (code 1)");
    await expect(runAgyAcpTurn(req, () => {}, pool)).resolves.toMatchObject({ text: "pong" });
    expect(servers).toHaveLength(2);
  });

  it("release 는 그 HOME 의 프로세스를 내린다", async () => {
    const pool = poolWith(acpServer(finishTurn));
    await runAgyAcpTurn(req, () => {}, pool);
    pool.release(req.home);

    expect(servers[0]!.kill).toHaveBeenCalled();
    expect(pool.size).toBe(0);
  });

  it("이미 abort 된 요청은 프로세스를 띄우지 않는다", async () => {
    const controller = new AbortController();
    controller.abort();
    const pool = poolWith(acpServer(finishTurn));
    await expect(
      runAgyAcpTurn({ ...req, abortSignal: controller.signal }, () => {}, pool),
    ).rejects.toThrow("aborted");
    expect(servers).toHaveLength(0);
  });

  it("바이너리가 없으면(ENOENT) CLI 설치 안내로 실패한다", async () => {
    const spawn = vi.fn(() => {
      throw Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    });
    // SAFETY: see poolWith.
    const pool = new AgyAcpPool({ spawn: spawn as never, cwd, command: "agy" });
    await expect(runAgyAcpTurn(req, () => {}, pool)).rejects.toThrow(/agy CLI not found/);
  });

  it("session/new 가 이미 원하는 configOptions 를 보고하면 중복 set_config_option RPC 를 건너뛴다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        "session/new": (msg, server) =>
          server.reply(msg, {
            sessionId: SID,
            configOptions: [
              { id: "model", currentValue: "gemini-4-hydrogen" },
              { id: "thought_level", currentValue: "high" },
              { id: "mode", currentValue: "default" },
            ],
          }),
      }),
    );

    await expect(runAgyAcpTurn(req, () => {}, pool)).resolves.toMatchObject({ text: "pong" });
    const configCalls = servers[0]!.received
      .filter((m) => m.method === "session/set_config_option")
      .map((m) => [m.params.configId, m.params.value]);
    expect(configCalls).toEqual([["thought_level", "low"]]);
  });

  it("청크 경계로 쪼개진 멀티바이트 UTF-8 출력도 깨지지 않고 디코딩한다", async () => {
    const pool = poolWith(
      acpServer((msg, server) => {
        const line = Buffer.from(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: SID, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "안녕🚀" } } },
          })}\n`,
          "utf8",
        );
        const splitAt = line.indexOf(0xec) + 1;
        server.child.stdout.write(line.subarray(0, splitAt));
        server.child.stdout.write(line.subarray(splitAt));
        server.reply(msg, { stopReason: "end_turn", usage: {} });
      }),
    );

    await expect(runAgyAcpTurn(req, () => {}, pool)).resolves.toMatchObject({ text: "안녕🚀" });
  });

  it("session/new 대기 중 abort 되거나 타임아웃이 나면 즉시 실패한다", async () => {
    const controller = new AbortController();
    const abortPool = poolWith(
      acpServer(finishTurn, {
        "session/new": () => setTimeout(() => controller.abort(), 5),
      }),
    );
    await expect(
      runAgyAcpTurn({ ...req, abortSignal: controller.signal }, () => {}, abortPool),
    ).rejects.toThrow("aborted");

    const timeoutPool = poolWith(
      acpServer(finishTurn, {
        "session/new": () => {},
      }),
    );
    await expect(runAgyAcpTurn({ ...req, timeoutMs: 20 }, () => {}, timeoutPool)).rejects.toThrow(
      "agy session timeout",
    );
  });

  it("close 시 SIGTERM 으로 안 죽는 자식은 유예 뒤 SIGKILL 로 종료한다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const killSignals: Array<string | undefined> = [];
    const pool = new AgyAcpPool({
      spawn: (() => {
        const server = new FakeServer(acpServer(finishTurn));
        server.child.kill = vi.fn((sig?: string) => {
          killSignals.push(sig);
        }) as never;
        servers.push(server);

        return server.child;
      }) as never,
      cwd,
      command: "agy",
    });

    await runAgyAcpTurn(req, () => {}, pool);
    pool.release(req.home);
    expect(killSignals).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(3_000);
    expect(killSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

function pinServer(onPrompt: Handler = replyText("pong")): Handler {
  let created = 0;

  return acpServer(onPrompt, {
    "session/new": (msg, server) => server.reply(msg, { sessionId: `sess-${++created}` }),
  });
}

function replyText(text: string, stopReason = "end_turn"): Handler {
  return (msg, server) => {
    server.update(msg.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    server.reply(msg, { stopReason, usage: { inputTokens: 10, outputTokens: 2 } });
  };
}

const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const noop = () => {};

function turn(history: Message[], text: string, resumeSessionId?: string, inputInHistory = false) {
  return {
    ...req,
    coldHistory: history,
    input: [{ type: "text" as const, text, text_elements: [] }],
    pin: { resumeSessionId, keep: true, inputInHistory },
  };
}

/** [세션 id, 보낸 텍스트] */
function prompts(server: FakeServer): Array<[string, string]> {
  return server.received
    .filter((m) => m.method === "session/prompt")
    .map((m) => [m.params.sessionId, m.params.prompt[0].resource.text]);
}

function closed(server: FakeServer): string[] {
  return server.received.filter((m) => m.method === "session/close").map((m) => m.params.sessionId);
}

describe("runAgyAcpTurn 세션 고정", () => {
  it("깨끗한 턴의 세션을 남겨 두고, 대화를 이어 가는 다음 턴에는 새 입력만 보낸다", async () => {
    const pool = poolWith(pinServer());
    await expect(runAgyAcpTurn(turn([], "U1"), noop, pool)).resolves.toMatchObject({
      conversationId: "sess-1",
      sessionTurns: 1,
    });
    await expect(
      runAgyAcpTurn(turn([user("U1"), assistant("pong")], "U2", "sess-1"), noop, pool),
    ).resolves.toMatchObject({ text: "pong", conversationId: "sess-1", sessionTurns: 2 });

    const server = servers[0]!;
    expect(prompts(server)).toEqual([
      ["sess-1", "U1"],
      ["sess-1", "U2"],
    ]);
    expect(server.methods().filter((m) => m === "session/new")).toHaveLength(1);
    expect(server.methods().filter((m) => m === "session/set_config_option")).toHaveLength(3);
    expect(closed(server)).toEqual([]);
  });

  it("tool 루프: tool_call envelope 뒤 tool 결과와, answer envelope 뒤 다음 질문을 같은 세션에 잇는다", async () => {
    const replies = [
      '{"result":{"action":"tool_call","answer":null,"toolCalls":[{"toolName":"search","args":"{}"}]}}',
      '```json\n{"result":{"action":"answer","answer":"found it","toolCalls":null}}\n```',
      "bye",
    ];
    const pool = poolWith(pinServer((msg, server) => replyText(replies.shift()!)(msg, server)));
    const call = { type: "function_call", name: "search", arguments: "{}", call_id: "call_1" };
    const output = { type: "function_call_output", call_id: "call_1", output: "42" };

    await runAgyAcpTurn(turn([], "U1"), noop, pool);
    await runAgyAcpTurn(turn([user("U1"), call, output], "continue", "sess-1", true), noop, pool);
    const last = await runAgyAcpTurn(
      turn([user("U1"), call, output, assistant("found it")], "U2", "sess-1"),
      noop,
      pool,
    );

    expect(last).toMatchObject({ text: "bye", conversationId: "sess-1", sessionTurns: 3 });
    expect(prompts(servers[0]!).map(([, text]) => text)).toEqual(["U1", "Tool result for call call_1: 42\n\ncontinue", "U2"]);
  });

  it("재시도·재생성처럼 이어 갈 수 없는 history 는 그 세션을 닫고 새 세션에 전체 history 를 재생한다", async () => {
    const pool = poolWith(pinServer());
    await runAgyAcpTurn(turn([], "U1"), noop, pool);

    // 같은 턴의 재시도: 세션은 이미 U1 을 봤다.
    await expect(runAgyAcpTurn(turn([], "U1", "sess-1"), noop, pool)).resolves.toMatchObject({
      conversationId: "sess-2",
      sessionTurns: 1,
    });
    // 재생성: 클라이언트 history 의 응답이 세션이 낸 응답과 다르다.
    await expect(
      runAgyAcpTurn(turn([user("U1"), assistant("edited")], "U2", "sess-2"), noop, pool),
    ).resolves.toMatchObject({ conversationId: "sess-3" });

    const server = servers[0]!;
    await vi.waitFor(() => expect(closed(server)).toEqual(["sess-1", "sess-2"]));
    const replayed = prompts(server).at(-1)!;
    expect(replayed[0]).toBe("sess-3");
    expect(replayed[1]).toContain(AGY_HISTORY_HEADER);
    expect(replayed[1]).toContain("Assistant: edited");
  });

  it("빌려 간 세션은 비어 있어 같은 좌표의 동시 요청은 새 세션으로 간다", async () => {
    let held: (() => void) | undefined;
    const pool = poolWith(
      pinServer((msg, server) => {
        // 이어 쓰는 첫 요청의 턴을 붙잡아 두 요청이 겹치게 한다.
        if (msg.params.sessionId === "sess-1" && msg.params.prompt[0].resource.text === "U2" && !held) {
          held = () => replyText("pong")(msg, server);

          return;
        }

        replyText("pong")(msg, server);
      }),
    );
    await runAgyAcpTurn(turn([], "U1"), noop, pool);
    const next = turn([user("U1"), assistant("pong")], "U2", "sess-1");
    const first = runAgyAcpTurn(next, noop, pool);
    await vi.waitFor(() => expect(held).toBeDefined());
    const second = await runAgyAcpTurn(next, noop, pool);
    held!();

    expect(second.conversationId).toBe("sess-2");
    await expect(first).resolves.toMatchObject({ conversationId: "sess-1", sessionTurns: 2 });
    expect(prompts(servers[0]!).filter(([id]) => id === "sess-1")).toHaveLength(2);
  });

  it("타임아웃·end_turn 이 아닌 종료로 끝난 세션은 닫고 남기지 않는다", async () => {
    let behavior: Handler = replyText("pong");
    const pool = poolWith(pinServer((msg, server) => behavior(msg, server)));
    const next = turn([user("U1"), assistant("pong")], "U2", "sess-1");
    await runAgyAcpTurn(turn([], "U1"), noop, pool);

    behavior = () => {};
    await expect(runAgyAcpTurn({ ...next, timeoutMs: 20 }, noop, pool)).rejects.toThrow("agy session timeout");
    const server = servers[0]!;
    expect(server.methods()).toContain("session/cancel");
    await vi.waitFor(() => expect(closed(server)).toEqual(["sess-1"]));
    expect(pool.isPinned(req.home, "sess-1")).toBe(false);

    behavior = replyText("partial", "max_tokens");
    await expect(runAgyAcpTurn(turn([], "U1"), noop, pool)).resolves.toMatchObject({
      conversationId: "sess-2",
      isError: true,
    });
    await vi.waitFor(() => expect(closed(server)).toEqual(["sess-1", "sess-2"]));
    expect(pool.isPinned(req.home, "sess-2")).toBe(false);
  });

  it("이어 쓰던 세션이 출력 없이 RPC 오류로 끝나면 새 세션에 전체 history 를 재생해 성공한다", async () => {
    const pool = poolWith(
      pinServer((msg, server) => {
        if (msg.params.sessionId === "sess-1" && msg.params.prompt[0].resource.text === "U2") {
          return server.fail(msg, -32603, "session not found");
        }

        replyText("pong")(msg, server);
      }),
    );
    await runAgyAcpTurn(turn([], "U1"), noop, pool);
    await expect(
      runAgyAcpTurn(turn([user("U1"), assistant("pong")], "U2", "sess-1"), noop, pool),
    ).resolves.toMatchObject({ text: "pong", isError: false, conversationId: "sess-2", sessionTurns: 1 });
    expect(prompts(servers[0]!).at(-1)?.[1]).toContain(AGY_HISTORY_HEADER);
  });

  it("10분 쉰 세션과 연결당 64개를 넘는 오래된 세션은 닫고, 프로세스가 죽으면 기록을 버린다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pool = poolWith(pinServer());
    await runAgyAcpTurn(turn([], "U1"), noop, pool);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await expect(
      runAgyAcpTurn(turn([user("U1"), assistant("pong")], "U2", "sess-1"), noop, pool),
    ).resolves.toMatchObject({ conversationId: "sess-2" });
    const server = servers[0]!;
    await vi.waitFor(() => expect(closed(server)).toEqual(["sess-1"]));

    for (let i = 0; i < 64; i++) await runAgyAcpTurn(turn([], "U1"), noop, pool);

    // sess-2..sess-66 중 가장 오래 쉰 sess-2 가 밀려난다.
    await vi.waitFor(() => expect(closed(server)).toEqual(["sess-1", "sess-2"]));
    expect(pool.isPinned(req.home, "sess-3")).toBe(true);

    server.exit(1);
    expect(pool.isPinned(req.home, "sess-3")).toBe(false);
  });

  it("계속 이어 써도 연 지 45분이 지난 세션은 대화 기록 정리 전에 닫고 새 세션으로 간다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pool = poolWith(pinServer());
    await runAgyAcpTurn(turn([], "U1"), noop, pool);
    let history: Message[] = [user("U1"), assistant("pong")];

    // 9분 간격으로 이어 쓰면 쉬는 시간 TTL 에는 걸리지 않는다.
    for (const [i, input] of ["U2", "U3", "U4", "U5"].entries()) {
      vi.setSystemTime(Date.now() + 9 * 60_000);
      await expect(runAgyAcpTurn(turn(history, input, "sess-1"), noop, pool)).resolves.toMatchObject({
        conversationId: "sess-1",
        sessionTurns: i + 2,
      });
      history = [...history, user(input), assistant("pong")];
    }

    // 연 지 45분째 요청은 이어 쓰지 않는다. 세션을 닫고 새 세션에서 history 를 재생한다.
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await expect(runAgyAcpTurn(turn(history, "U6", "sess-1"), noop, pool)).resolves.toMatchObject({
      conversationId: "sess-2",
      sessionTurns: 1,
    });
    await vi.waitFor(() => expect(closed(servers[0]!)).toEqual(["sess-1"]));
    expect(prompts(servers[0]!).at(-1)?.[1]).toContain(AGY_HISTORY_HEADER);
  });

  it("돌아올 수단이 없는 요청(keep 없음)은 세션을 남기지 않는다", async () => {
    const pool = poolWith(pinServer());
    await runAgyAcpTurn({ ...turn([], "U1"), pin: { keep: false, inputInHistory: false } }, noop, pool);
    await vi.waitFor(() => expect(closed(servers[0]!)).toEqual(["sess-1"]));
  });
});

describe("warmAgyAcp", () => {
  it("프로세스를 띄워 빈 system 세션을 열고 닫으며 모델은 부르지 않는다. 다음 턴은 그 프로세스를 쓴다", async () => {
    const pool = poolWith(acpServer(finishTurn));
    await warmAgyAcp(req.home, pool);

    const server = servers[0]!;
    await vi.waitFor(() => expect(server.methods()).toEqual(["initialize", "session/new", "session/close"]));
    const created = server.received.find((m) => m.method === "session/new");
    expect(created?.params._meta).toEqual({ antigravity: { systemPrompt: { append: "" } } });

    await runAgyAcpTurn(req, () => {}, pool);
    expect(servers).toHaveLength(1);
  });

  it("미인증(-32000)은 재인증 오류로 바꾸고 그 HOME 의 프로세스를 내린다", async () => {
    const pool = poolWith(
      acpServer(finishTurn, {
        "session/new": (msg, server) => server.fail(msg, -32000, "Authentication required"),
      }),
    );
    await expect(warmAgyAcp(req.home, pool)).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
    expect(servers[0]!.kill).toHaveBeenCalled();
    expect(pool.size).toBe(0);
  });
});

describe("runAgyImageTurn", () => {
  // 1x1 PNG
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64");
  let home: string;
  let refsDir: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "qgrid-agy-home-"));
    refsDir = path.join(cwd, "image-refs");
  });
  afterEach(async () => {
    await drainPendingImageCleanups();
    rmSync(home, { recursive: true, force: true });
  });

  function imagePool(handler: Handler) {
    const spawn = vi.fn(() => {
      const server = new FakeServer(handler);
      servers.push(server);

      return server.child;
    });
    // SAFETY: see poolWith.
    const pool = new AgyAcpPool({
      spawn: spawn as never,
      cwd,
      command: "agy",
      agent: { name: ANTIGRAVITY_IMAGE_AGENT_NAME, tools: [AGY_IMAGE_TOOL] },
    });

    return { spawn, pool };
  }

  /** session/new 의 system 에 적힌 참조 이미지 경로. */
  function systemRefPaths(server: FakeServer): string[] {
    const system: string = server.received.find((m) => m.method === "session/new")?.params._meta.antigravity.systemPrompt.append;

    return [...(system.match(/ImagePaths: exactly these files[^\n]*/)?.[0].matchAll(/"([^"]+)"/g) ?? [])].map((m) => m[1]!);
  }

  /** generate_image 를 한 번 부르고 brain 디렉토리에 이미지를 저장한 뒤 턴을 끝낸다. */
  function drawImage(args: (server: FakeServer) => Message) {
    return (msg: Message, server: FakeServer) => {
      const rawInput = args(server);
      server.update(SID, { sessionUpdate: "tool_call", toolCallId: "call-1", name: AGY_IMAGE_TOOL, status: "in_progress", rawInput });
      const dir = agyBrainDir(home, SID);
      mkdirSync(path.join(dir, ".system_generated"), { recursive: true });
      writeFileSync(path.join(dir, "green_apple_1796779593702.png"), PNG);
      server.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "call-1", name: AGY_IMAGE_TOOL, status: "completed", rawInput });
      server.reply(msg, { stopReason: "end_turn", usage: { inputTokens: 2_800, cachedReadTokens: 0, outputTokens: 300, thoughtTokens: 0 } });
    };
  }

  const imageReq = {
    prompt: "Make the apple green",
    aspectRatio: "16:9" as const,
    referenceImages: [{ bytes: new Uint8Array(PNG), mediaType: "image/png" }],
    timeoutMs: 5_000,
  };

  it("이미지 agent 로 띄워 참조 파일 경로를 system 에 적고, brain 디렉토리의 이미지를 읽은 뒤 그 디렉토리와 참조 파일을 지운다", async () => {
    let refBytes: Buffer | undefined;
    const { spawn, pool } = imagePool(
      acpServer(
        drawImage((server) => {
          const paths = systemRefPaths(server);
          refBytes = readFileSync(paths[0]!);

          return { AspectRatio: "16:9", ImageName: "green_apple", ImagePaths: paths, Prompt: "A green apple" };
        }),
      ),
    );
    const result = await runAgyImageTurn({ ...imageReq, home }, { pool, refsDir });

    expect(spawn).toHaveBeenCalledWith("agy", ["acp", "--agent", ANTIGRAVITY_IMAGE_AGENT_NAME, "--disable-telemetry", "--include-default-customizations=false"], expect.objectContaining({ cwd }));
    const agentFile = path.join(cwd, ".agents", "agents", ANTIGRAVITY_IMAGE_AGENT_NAME, "agent.md");
    expect(readFileSync(agentFile, "utf8")).toContain("tools: [generate_image]");

    const server = servers[0]!;
    const system: string = server.received.find((m) => m.method === "session/new")?.params._meta.antigravity.systemPrompt.append;
    expect(system).toContain('AspectRatio: "16:9"');
    expect(refBytes).toEqual(PNG);
    const config = server.received.filter((m) => m.method === "session/set_config_option").map((m) => [m.params.configId, m.params.value]);
    expect(config).toEqual([["model", "gemini-4-hydrogen"], ["thought_level", "low"], ["mode", "default"]]);
    // 호출자 텍스트는 system 과 섞지 않고 resource 블록 하나로 보낸다.
    expect(server.received.find((m) => m.method === "session/prompt")?.params.prompt).toEqual([
      { type: "resource", resource: { uri: "qgrid://input", mimeType: "text/plain", text: "Make the apple green" } },
    ]);

    expect(Buffer.from(result.bytes)).toEqual(PNG);
    expect(result).toMatchObject({ mediaType: "image/png", revisedPrompt: "A green apple", usage: { inputTokens: 2_800, outputTokens: 300 } });
    await vi.waitFor(() => {
      expect(server.methods()).toContain("session/close");
      expect(existsSync(agyBrainDir(home, SID))).toBe(false);
      expect(readdirSync(refsDir)).toEqual([]);
    });
  });

  it.each([
    ["참조 이미지가 아닌 경로", { name: AGY_IMAGE_TOOL, rawInput: { Prompt: "x", ImageName: "x", ImagePaths: ["/etc/hosts"] } }, "/etc/hosts"],
    ["generate_image 가 아닌 도구", { name: "run_command", rawInput: { CommandLine: "ls" } }, '"run_command"'],
  ])("%s 를 쓰려는 도구 호출은 턴을 취소하고 격리 위반으로 실패한다", async (_label, call, expected) => {
    const { pool } = imagePool(
      acpServer((msg, server) => {
        server.update(SID, { sessionUpdate: "tool_call", toolCallId: "call-1", status: "in_progress", ...call });
        setTimeout(() => server.reply(msg, { stopReason: "cancelled" }), 5);
      }),
    );
    const error = await runAgyImageTurn({ ...imageReq, home }, { pool, refsDir }).catch((e) => e);

    expect(error).toBeInstanceOf(AntigravityIsolationError);
    expect(error.message).toContain(expected);
    expect(servers[0]!.methods()).toContain("session/cancel");
    await vi.waitFor(() => expect(readdirSync(refsDir)).toEqual([]));
  });

  it.each([
    ["참조 이미지를 빠뜨림", { AspectRatio: "16:9", Prompt: "x", ImageName: "x" }, "agy passed 0 of the request's 1 reference images"],
    ["비율을 바꿈", { AspectRatio: "1:1", Prompt: "x", ImageName: "x", ImagePaths: "REFS" }, "agy passed AspectRatio 1:1 instead of 16:9"],
  ])("구동 모델이 %s 요청과 다른 이미지가 되므로 턴을 취소하고 실패한다", async (_label, args, expected) => {
    const { pool } = imagePool(
      acpServer((msg, server) => {
        const rawInput = { ...args, ...("ImagePaths" in args ? { ImagePaths: systemRefPaths(server) } : {}) };
        server.update(SID, { sessionUpdate: "tool_call", toolCallId: "call-1", name: AGY_IMAGE_TOOL, status: "in_progress", rawInput });
        setTimeout(() => server.reply(msg, { stopReason: "cancelled" }), 5);
      }),
    );
    const error = await runAgyImageTurn({ ...imageReq, home }, { pool, refsDir }).catch((e) => e);

    expect(error).toBeInstanceOf(AgyImageTurnError);
    expect(error.message).toContain(expected);
    expect(servers[0]!.methods()).toContain("session/cancel");
  });

  it("세션을 설정하는 동안 끊긴 요청은 프롬프트를 보내지 않는다", async () => {
    const controller = new AbortController();
    const { pool } = imagePool(
      acpServer(drawImage(() => ({ Prompt: "x", ImageName: "x" })), {
        "session/set_config_option": (msg, server) => {
          controller.abort();
          server.reply(msg, configEcho(msg));
        },
      }),
    );
    const error = await runAgyImageTurn({ ...imageReq, referenceImages: [], home, abortSignal: controller.signal }, { pool, refsDir }).catch((e) => e);

    expect(error.message).toBe("aborted");
    expect(servers[0]!.methods()).not.toContain("session/prompt");
  });

  it("generate_image 를 부르지 않고 끝난 턴은 agy 답을 담아 실패한다", async () => {
    const { pool } = imagePool(
      acpServer((msg, server) => {
        server.update(SID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can't draw that." } });
        server.reply(msg, { stopReason: "end_turn", usage: {} });
      }),
    );
    const error = await runAgyImageTurn({ ...imageReq, referenceImages: [], home }, { pool, refsDir }).catch((e) => e);

    expect(error).toBeInstanceOf(AgyImageTurnError);
    expect(error.message).toBe("agy did not call generate_image (agy replied: I can't draw that.)");
    expect(error.quotaExhausted).toBe(false);
  });

  it.each([
    ["용량 부족", "image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server", AntigravityCapacityError, "No capacity available for model gemini-nano-banana-3"],
    ["그 밖의 오류", 'failed to read image file "/x.png"', AgyImageTurnError, 'generate_image ended with status failed: failed to read image file "/x.png"'],
  ])("도구가 실패하면 rawOutput 의 이유를 담는다 (%s)", async (_label, rawOutput, errorClass, expected) => {
    const { pool } = imagePool(
      acpServer((msg, server) => {
        const call = { toolCallId: "call-1", name: AGY_IMAGE_TOOL, rawInput: { Prompt: "x", ImageName: "x", AspectRatio: "16:9" } };
        server.update(SID, { sessionUpdate: "tool_call", ...call, status: "in_progress" });
        server.update(SID, { sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput });
        server.update(SID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
        server.reply(msg, { stopReason: "end_turn", usage: {} });
      }),
    );
    const error = await runAgyImageTurn({ ...imageReq, referenceImages: [], home }, { pool, refsDir }).catch((e) => e);

    expect(error).toBeInstanceOf(errorClass);
    expect(error.message).toContain(expected);
  });

  it("quota 문구의 RPC 오류는 quotaExhausted 로 실패한다", async () => {
    const { pool } = imagePool(acpServer((msg, server) => server.fail(msg, -32603, "RESOURCE_EXHAUSTED: quota exceeded")));
    const error = await runAgyImageTurn({ ...imageReq, home }, { pool, refsDir }).catch((e) => e);

    expect(error).toBeInstanceOf(AgyImageTurnError);
    expect(error.quotaExhausted).toBe(true);
  });

  it("취소된 session/new 의 늦은 응답이 오면 고아 세션을 닫는다", async () => {
    const controller = new AbortController();
    let replyLateSession!: () => void;
    const { pool } = imagePool(
      acpServer(drawImage(() => ({ Prompt: "x", ImageName: "x" })), {
        "session/new": (msg, server) => {
          replyLateSession = () => server.reply(msg, { sessionId: "late-session-1" });
          controller.abort();
        },
      }),
    );

    const error = await runAgyImageTurn(
      { ...imageReq, referenceImages: [], home, abortSignal: controller.signal },
      { pool, refsDir },
    ).catch((e) => e);

    expect(error.message).toBe("aborted");
    replyLateSession();

    await vi.waitFor(() => {
      const closeCall = servers[0]!.received.find((m) => m.method === "session/close");
      expect(closeCall?.params).toEqual({ sessionId: "late-session-1" });
    });
  });

  it("이미지 session/prompt 가 취소된 뒤 응답이 없어도 pending 맵이 누적되지 않는다", async () => {
    const { pool } = imagePool(
      acpServer(() => {
        // Intentionally never reply to session/prompt.
      }),
    );

    for (let i = 0; i < 3; i += 1) {
      const controller = new AbortController();
      const pending = runAgyImageTurn(
        { ...imageReq, referenceImages: [], home, abortSignal: controller.signal },
        { pool, refsDir },
      );
      await vi.waitFor(() =>
        expect(servers[0]!.received.filter((m) => m.method === "session/prompt")).toHaveLength(i + 1),
      );
      controller.abort();
      await expect(pending).rejects.toThrow("aborted");
    }

    const conn = await pool.acquire(home);
    expect((conn as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0);
  });
});

describe("pngDimensions", () => {
  it("PNG IHDR 의 가로·세로를 읽고 PNG 가 아니면 undefined", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64");

    expect(pngDimensions(png)).toEqual({ width: 1, height: 1 });
    expect(pngDimensions(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBeUndefined();
  });
});
