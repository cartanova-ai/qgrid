import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgyCliUnavailableError, AntigravityAuthRequiredError } from "./agy-cli";
import {
  ANTIGRAVITY_NO_TOOLS_PREAMBLE,
  AntigravityIsolationError,
  AntigravityPermissionModeError,
  buildAgentDefinition,
  buildAgyArgs,
  runAgySession,
  sweepStaleAgentDirs,
  writeAgentFile,
} from "./agy-session";
import { ANTIGRAVITY_AGENT_NAME_PREFIX, antigravityAgentsDir } from "./antigravity-constants";

const fixture = (name: string) => readFileSync(path.join(__dirname, "__fixtures__", name), "utf8");

function fakeChild() {
  const stdin = new PassThrough();
  const written: string[] = [];
  stdin.on("data", (d: Buffer) => written.push(d.toString()));
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin,
    written,
    kill: vi.fn(),
  });
}

let agentsDir: string;
let cwd: string;

beforeEach(() => {
  agentsDir = mkdtempSync(path.join(tmpdir(), "qgrid-agy-agents-"));
  cwd = mkdtempSync(path.join(tmpdir(), "qgrid-agy-cwd-"));
});
afterEach(() => {
  rmSync(agentsDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const baseReq = {
  tokenId: 7,
  model: "gemini-4-hydrogen" as const,
  effort: "low" as const,
  system: "You are a haiku bot.",
  timeoutMs: 240_000,
  input: [{ type: "text" as const, text: "hi", text_elements: [] }],
};

describe("buildAgentDefinition (요청별 agent.md)", () => {
  it("격리 프론트매터 + Core Instructions 아래 서문과 호출자 system", () => {
    const md = buildAgentDefinition("qgrid-abc", "You are X.");
    const [, frontmatter, body] = md.split("---");
    expect(frontmatter).toContain("name: qgrid-abc");
    expect(frontmatter).toContain("hidden: true");
    expect(frontmatter).toContain("mainAgent: true");
    expect(frontmatter).toContain("subagent: false");
    expect(frontmatter).toContain("inheritCustomizations: false");
    expect(frontmatter).toContain("excludeDefaultComponents: true");
    expect(frontmatter).toMatch(/tools:\n  - finish\n/);
    expect(frontmatter).not.toContain("tools: []");
    expect(body).toContain("# Core Instructions");
    expect(body).toContain(ANTIGRAVITY_NO_TOOLS_PREAMBLE);
    expect(body?.indexOf(ANTIGRAVITY_NO_TOOLS_PREAMBLE)).toBeLessThan(body!.indexOf("You are X."));
  });

  it("system 이 없어도 도구 없음 서문은 항상 들어간다", () => {
    expect(buildAgentDefinition("qgrid-x")).toContain(ANTIGRAVITY_NO_TOOLS_PREAMBLE);
  });
});

describe("writeAgentFile", () => {
  it.skipIf(process.platform === "win32")(
    "system 프롬프트 전문이 들어가므로 0700 디렉토리 / 0600 파일로 쓴다(umask 무관)",
    () => {
      const dir = writeAgentFile(agentsDir, "qgrid-perm", "---\nname: qgrid-perm\n---\nsecret system\n");
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(dir, "agent.md")).mode & 0o777).toBe(0o600);
    },
  );
});

describe("buildAgyArgs", () => {
  it("stdin stream-json 입력·stream-json 출력·agent·base slug·effort·print-timeout·slash 비활성", () => {
    const args = buildAgyArgs({
      agentName: "qgrid-abc",
      model: "gemini-4-hydrogen",
      effort: "high",
      timeoutMs: 90_500,
    });
    expect(args).toEqual([
      "--print=",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--agent",
      "qgrid-abc",
      "--model",
      "gemini-4-hydrogen",
      "--effort",
      "high",
      "--print-timeout",
      "91s",
      "--disable-slash-commands",
      "--settings",
      '{"toolPermission":"request-review","useG1Credits":false}',
    ]);
    for (const forbidden of ["--json-schema", "--continue", "--conversation", "-c", "--dangerously-skip-permissions"]) {
      expect(args).not.toContain(forbidden);
    }
  });
});

describe("runAgySession", () => {
  it("happy: agent 파일 기록 → spawn → stdin 한 줄 → 델타/TTFT/usage → agent 파일 정리", async () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    const deltas: string[] = [];
    const promise = runAgySession(
      { ...baseReq, coldHistory: [{ type: "message", role: "user", content: [{ type: "input_text", text: "earlier" }] }] },
      (t) => deltas.push(t),
      { spawn: spawn as never, agentsDir, cwd, env: { PATH: "/usr/bin", HOME: "/Users/op" } },
    );

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(command).toBe("agy");
    expect(options.cwd).toBe(cwd);
    expect(options.env).toEqual({ PATH: "/usr/bin", HOME: "/Users/op" });
    expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    const agentName = args[args.indexOf("--agent") + 1]!;
    expect(agentName.startsWith(ANTIGRAVITY_AGENT_NAME_PREFIX)).toBe(true);
    // agent 파일은 프로세스가 읽는 동안 존재한다.
    const agentFile = path.join(agentsDir, agentName, "agent.md");
    expect(existsSync(agentFile)).toBe(true);
    expect(readFileSync(agentFile, "utf8")).toContain("You are a haiku bot.");

    // init 이 permission_mode 를 증명하기 전에는 프롬프트를 보내지 않는다.
    await new Promise((r) => setImmediate(r));
    expect(child.written).toEqual([]);

    child.stdout.write(fixture("stream-text.ndjson"));
    const result = await promise;
    await new Promise((r) => setImmediate(r));
    const stdin = JSON.parse(child.written.join("").trim());
    expect(stdin.event).toBe("user");
    expect(stdin.message.content).toContain("Prior conversation context:");
    expect(stdin.message.content).toContain("User: earlier");
    expect(stdin.message.content.endsWith("hi")).toBe(true);
    expect(deltas.join("")).toBe("pong\n");
    expect(result.text).toBe("pong");
    expect(result.workerId).toBe(7);
    expect(result.agentName).toBe(agentName);
    expect(result.ttftMs).not.toBeNull();
    expect(result.usage.inputTokens).toBe(2454);
    expect(result.isError).toBe(false);
    expect(existsSync(path.join(agentsDir, agentName))).toBe(false);
  });

  it("tool 스텝이 나오면 자식을 죽이고 격리 위반으로 실패하며 agent 파일을 지운다", async () => {
    const child = fakeChild();
    const promise = runAgySession(baseReq, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    child.stdout.write(fixture("stream-tool-attempt.ndjson"));
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(AntigravityIsolationError);
    // fixture 의 첫 tool 스텝은 --json-schema 결과 도구 `finish` 다. 어떤 도구든 첫 시도에서 끊는다.
    expect(error.toolName).toBe("finish");
    expect(error.message).toContain('tool "finish"');
    expect(child.kill).toHaveBeenCalled();
    expect(readdirSync(agentsDir)).toEqual([]);
  });

  it("init.permission_mode 가 request-review 가 아니면 프롬프트를 보내지 않고 끊는다", async () => {
    const child = fakeChild();
    const promise = runAgySession(baseReq, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    child.stdout.write(
      '{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-hydrogen","permission_mode":"auto-approve"}}\n',
    );
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(AntigravityPermissionModeError);
    expect(error.permissionMode).toBe("auto-approve");
    expect(error.message).toContain('permission_mode "auto-approve"; qgrid requires "request-review"');
    expect(child.kill).toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(child.written).toEqual([]);
    expect(readdirSync(agentsDir)).toEqual([]);

    // permission_mode 필드 자체가 없어도(구버전) 같은 이유로 끊는다.
    const child2 = fakeChild();
    const promise2 = runAgySession(baseReq, () => {}, {
      spawn: (() => child2) as never,
      agentsDir,
      cwd,
    });
    child2.stdout.write('{"event":"init","conversation_id":"c2","init":{"model":"gemini-4-hydrogen"}}\n');
    const error2 = await promise2.catch((e) => e);
    expect(error2).toBeInstanceOf(AntigravityPermissionModeError);
    expect(error2.message).toContain("permission_mode <missing>");
  });

  it("인증 요구 안내(stdout/stderr)는 재로그인 오류로 즉시 실패한다", async () => {
    const child = fakeChild();
    const promise = runAgySession(baseReq, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    child.stdout.write("Authentication required. Please visit the URL to log in:\n");
    await expect(promise).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
    expect(child.kill).toHaveBeenCalled();

    const child2 = fakeChild();
    const promise2 = runAgySession(baseReq, () => {}, {
      spawn: (() => child2) as never,
      agentsDir,
      cwd,
    });
    child2.stderr.write("Authentication required.");
    await expect(promise2).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
    expect(readdirSync(agentsDir)).toEqual([]);
  });

  it("result 없이 닫히면 exit code 와 stderr 를 실어 실패한다", async () => {
    const child = fakeChild();
    const promise = runAgySession(baseReq, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    child.stderr.write("invalid model selection");
    child.emit("close", 1);
    await expect(promise).rejects.toThrow(
      "agy session closed without result (exit 1) — stderr: invalid model selection",
    );
    expect(readdirSync(agentsDir)).toEqual([]);
  });

  it("타임아웃이면 자식을 죽이고 실패한다", async () => {
    const child = fakeChild();
    const promise = runAgySession({ ...baseReq, timeoutMs: 20 }, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    await expect(promise).rejects.toThrow("agy session timeout after 0.02s");
    expect(child.kill).toHaveBeenCalled();
    expect(readdirSync(agentsDir)).toEqual([]);
  });

  it("abort 신호는 자식을 죽이고 'aborted' 로 실패한다", async () => {
    const child = fakeChild();
    const controller = new AbortController();
    const promise = runAgySession({ ...baseReq, abortSignal: controller.signal }, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    controller.abort();
    await expect(promise).rejects.toThrow("aborted");
    expect(child.kill).toHaveBeenCalled();
    expect(readdirSync(agentsDir)).toEqual([]);
  });

  it("이미 abort 된 요청은 spawn·agent 파일 없이 실패한다", async () => {
    const controller = new AbortController();
    controller.abort();
    const spawn = vi.fn();
    await expect(
      runAgySession({ ...baseReq, abortSignal: controller.signal }, () => {}, {
        spawn: spawn as never,
        agentsDir,
        cwd,
      }),
    ).rejects.toThrow("aborted");
    expect(spawn).not.toHaveBeenCalled();
    expect(readdirSync(agentsDir)).toEqual([]);
  });

  it("바이너리 없음(ENOENT)은 missing CLI 오류다", async () => {
    const child = fakeChild();
    const promise = runAgySession(baseReq, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    child.emit("error", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(AgyCliUnavailableError);
    expect(error.kind).toBe("missing");
  });

  it("result 이후 도착한 tool/close 이벤트는 결과를 바꾸지 않는다", async () => {
    const child = fakeChild();
    const promise = runAgySession(baseReq, () => {}, {
      spawn: (() => child) as never,
      agentsDir,
      cwd,
    });
    child.stdout.write(fixture("stream-text.ndjson"));
    const result = await promise;
    child.stdout.write(
      '{"event":"step_update","step_update":{"step_type":"tool","tool_name":"run_command"}}\n',
    );
    child.emit("close", 0);
    expect(result.text).toBe("pong");
  });
});

describe("sweepStaleAgentDirs", () => {
  it("오래된 qgrid-* 디렉토리만 지우고 최근 것과 다른 agent 는 남긴다", () => {
    const stale = path.join(agentsDir, "qgrid-stale");
    const fresh = path.join(agentsDir, "qgrid-fresh");
    const other = path.join(agentsDir, "my-agent");
    for (const dir of [stale, fresh, other]) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "agent.md"), "---\nname: x\n---\n");
    }
    const twoHoursAgo = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    utimesSync(other, twoHoursAgo, twoHoursAgo);

    expect(sweepStaleAgentDirs(agentsDir)).toEqual(["qgrid-stale"]);
    expect(readdirSync(agentsDir).toSorted()).toEqual(["my-agent", "qgrid-fresh"]);
  });

  it("agents 디렉토리가 없으면 아무것도 하지 않는다", () => {
    expect(sweepStaleAgentDirs(path.join(agentsDir, "missing"))).toEqual([]);
  });
});

describe("antigravityAgentsDir", () => {
  it("요청별 agent 는 운영자 HOME 이 아니라 격리 cwd 의 워크스페이스 .agents/agents 에 쓴다", () => {
    expect(antigravityAgentsDir("/tmp/qgrid-antigravity")).toBe(
      "/tmp/qgrid-antigravity/.agents/agents",
    );
    expect(antigravityAgentsDir()).not.toContain(".gemini");
  });
});
