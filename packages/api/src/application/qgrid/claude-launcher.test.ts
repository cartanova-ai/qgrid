import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";

import { afterEach, describe, expect, it } from "vitest";

import { renderClaudeLauncherScript, resolvePublicBaseUrl } from "./claude-launcher";

function sanitizePathLikeClaude(dirPath: string): string {
  return dirPath.replace(/[^a-zA-Z0-9]/g, "-");
}

function runNodeScript(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

describe("claude-launcher", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves public base URL with priority QGRID_PUBLIC_URL > forwarded > host > fallback", () => {
    expect(
      resolvePublicBaseUrl(
        { headers: { host: "localhost:44900" }, protocol: "http" },
        { QGRID_PUBLIC_URL: "https://qgrid.cartanova.ai/" },
      ),
    ).toBe("https://qgrid.cartanova.ai");

    expect(
      resolvePublicBaseUrl(
        {
          headers: {
            "x-forwarded-proto": "https, http",
            "x-forwarded-host": "qgrid.cartanova.ai, internal:44900",
            host: "localhost:44900",
          },
          protocol: "http",
        },
        {},
      ),
    ).toBe("https://qgrid.cartanova.ai");

    expect(
      resolvePublicBaseUrl(
        { headers: { host: "dev0.internal:44900" }, protocol: "http" },
        {},
      ),
    ).toBe("http://dev0.internal:44900");

    expect(resolvePublicBaseUrl({ headers: {}, protocol: "http" }, { PORT: "45000" })).toBe(
      "http://localhost:45000",
    );
  });

  it("renders syntactically valid JavaScript with safely embedded base URL", () => {
    const script = renderClaudeLauncherScript("https://qgrid.cartanova.ai");
    expect(script.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const bodyWithoutShebang = script.replace(/^#!.*\n/, "");
    expect(() => new vm.Script(bodyWithoutShebang)).not.toThrow();
    expect(script).toContain('const DEFAULT_QGRID_URL = "https://qgrid.cartanova.ai";');
  });

  it("leases a token, injects CLAUDE_CODE_OAUTH_TOKEN, deduplicates JSONL usage, and reports finish", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "qgrid-claude-test-"));
    tempDirs.push(tmp);

    const workDir = path.join(tmp, "repo");
    const configDir = path.join(tmp, "claude-config");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const requests: Array<{ path: string; auth?: string; body: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
        body,
      });

      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/tokenLease/start") {
        res.end(
          JSON.stringify({
            leaseId: 42,
            tokenId: 7,
            tokenName: "anthropic/yds",
            accessToken: "sk-ant-oat01-mock-leased-token",
            expiresAt: Date.now() + 4 * 60 * 60 * 1000,
            startFiveHourPct: 12,
            startSevenDayPct: 20,
          }),
        );
        return;
      }
      if (req.url === "/api/tokenLease/finish") {
        res.end(
          JSON.stringify({
            leaseId: 42,
            status: "ended",
            costUsd: 123_456,
            endFiveHourPct: 15,
            endSevenDayPct: 21,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const launcherPath = path.join(tmp, "qgrid-claude");
      writeFileSync(launcherPath, renderClaudeLauncherScript(baseUrl), "utf8");
      chmodSync(launcherPath, 0o755);

      const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
      const sanitizedProject = sanitizePathLikeClaude(realpathSync(workDir));
      const projectDir = path.join(configDir, "projects", sanitizedProject);

      writeFileSync(
        fakeClaudePath,
        `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const sidIdx = args.indexOf("--session-id");
const sessionId = sidIdx >= 0 ? args[sidIdx + 1] : "unknown";

// Verify token injection and stripping of conflicting auth env vars
const meta = {
  oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
  fdEnv: process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ?? null,
  args,
};
process.stdout.write(JSON.stringify(meta));

// Write main session JSONL (with duplicate streaming message.id) and a subagent JSONL
const projectDir = ${JSON.stringify(projectDir)};
fs.mkdirSync(path.join(projectDir, sessionId, "subagents"), { recursive: true });
const mainLines = [
  JSON.stringify({
    type: "assistant",
    timestamp: new Date().toISOString(),
    message: {
      id: "msg_1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 0 } },
    },
  }),
  JSON.stringify({
    type: "assistant",
    timestamp: new Date().toISOString(),
    message: {
      id: "msg_1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 100, output_tokens: 80, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 0 } },
    },
  }),
];
fs.writeFileSync(path.join(projectDir, sessionId + ".jsonl"), mainLines.join("\\n") + "\\n");

const subLines = [
  JSON.stringify({
    type: "assistant",
    timestamp: new Date().toISOString(),
    message: {
      id: "msg_sub_1",
      model: "claude-haiku-4-5-20251001",
      usage: { input_tokens: 50, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
];
fs.writeFileSync(path.join(projectDir, sessionId, "subagents", "agent-a1.jsonl"), subLines.join("\\n") + "\\n");
`,
        "utf8",
      );
      chmodSync(fakeClaudePath, 0o755);

      // Missing --qgrid-token and QGRID_TOKEN fails fast before contacting server
      const envWithoutToken = { ...process.env };
      delete envWithoutToken.QGRID_TOKEN;
      const missingTokenRes = await runNodeScript(
        launcherPath,
        ["-p", "hello"],
        {
          ...envWithoutToken,
          CLAUDE_CONFIG_DIR: configDir,
          QGRID_CLAUDE_BIN: fakeClaudePath,
        },
        workDir,
      );
      expect(missingTokenRes.code).toBe(1);
      expect(missingTokenRes.stderr).toContain("--qgrid-token <name>");
      expect(requests).toHaveLength(0);

      const res = await runNodeScript(
        launcherPath,
        ["--qgrid-user", "byeongjun", "--qgrid-token", "yds", "-p", "hello"],
        {
          ...envWithoutToken,
          CLAUDE_CONFIG_DIR: configDir,
          QGRID_CLAUDE_BIN: fakeClaudePath,
          QGRID_AUTH: "team:secret",
          ANTHROPIC_API_KEY: "should-be-stripped",
          ANTHROPIC_AUTH_TOKEN: "should-be-stripped",
          CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "9",
        },
        workDir,
      );

      expect(res.code).toBe(0);
      const childMeta = JSON.parse(res.stdout);
      expect(childMeta.oauthToken).toBe("sk-ant-oat01-mock-leased-token");
      expect(childMeta.apiKey).toBeNull();
      expect(childMeta.authToken).toBeNull();
      expect(childMeta.fdEnv).toBeNull();
      expect(childMeta.args).toContain("--session-id");
      expect(childMeta.args).toContain("-p");
      expect(childMeta.args).toContain("hello");
      expect(childMeta.args).not.toContain("--qgrid-token");
      expect(childMeta.args).not.toContain("--qgrid-user");

      expect(requests).toHaveLength(2);
      expect(requests[0]?.path).toBe("/api/tokenLease/start");
      expect(requests[0]?.auth).toBe(`Basic ${Buffer.from("team:secret").toString("base64")}`);
      expect(requests[1]?.path).toBe("/api/tokenLease/finish");

      const finishBody = requests[1]?.body as {
        input: {
          leaseId: number;
          modelUsages: Array<{ model: string; outputTokens: number; turnCount: number }>;
        };
      };
      expect(finishBody.input.leaseId).toBe(42);
      // msg_1 was deduplicated to output_tokens=80 (1 turn), plus subagent msg_sub_1 (1 turn)
      expect(finishBody.input.modelUsages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            model: "claude-opus-5-5",
            inputTokens: 100,
            outputTokens: 80,
            cacheReadTokens: 500,
            cacheCreationTokens: 200,
            cacheCreation1hTokens: 200,
            turnCount: 1,
          }),
          expect.objectContaining({
            model: "claude-haiku-4-5-20251001",
            inputTokens: 50,
            outputTokens: 40,
            turnCount: 1,
          }),
        ]),
      );

      // Verify --resume without --fork-session does NOT inject --session-id
      const resumeRes = await runNodeScript(
        launcherPath,
        ["--qgrid-token", "yds", "--resume", "prev-session"],
        {
          ...envWithoutToken,
          CLAUDE_CONFIG_DIR: configDir,
          QGRID_CLAUDE_BIN: fakeClaudePath,
          QGRID_AUTH: "team:secret",
        },
        workDir,
      );
      expect(resumeRes.code).toBe(0);
      const resumeMeta = JSON.parse(resumeRes.stdout);
      expect(resumeMeta.args).toEqual(["--resume", "prev-session"]);
      expect(resumeMeta.args).not.toContain("--session-id");
    } finally {
      server.close();
    }
  });
});
