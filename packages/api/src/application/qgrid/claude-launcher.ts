import { type FastifyReply, type FastifyRequest } from "fastify";

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;

  if (!raw) return undefined;

  return raw.split(",")[0]?.trim() || undefined;
}

function validateHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.search = "";
    parsed.hash = "";

    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function resolvePublicBaseUrl(
  request: Pick<FastifyRequest, "headers" | "protocol">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.QGRID_PUBLIC_URL?.trim();

  if (configured) {
    const valid = validateHttpUrl(configured);

    if (valid) return valid;
  }

  const proto =
    firstHeaderValue(request.headers["x-forwarded-proto"]) ?? request.protocol ?? "http";

  const host =
    firstHeaderValue(request.headers["x-forwarded-host"]) ?? firstHeaderValue(request.headers.host);

  if (host) {
    const valid = validateHttpUrl(`${proto}://${host}`);

    if (valid) return valid;
  }

  const port = env.PORT ?? "44900";

  return `http://localhost:${port}`;
}

export function renderClaudeLauncherScript(defaultBaseUrl: string): string {
  const serializedBaseUrl = JSON.stringify(defaultBaseUrl.replace(/\/+$/, ""));

  return `#!/usr/bin/env node
"use strict";

// qgrid-claude — local Claude Code launcher backed by a leased qgrid Anthropic OAuth token.
// Zero external dependencies; requires Node.js >= 18 and \`claude\` in PATH.

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

const DEFAULT_QGRID_URL = ${serializedBaseUrl};
const HEARTBEAT_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function printHelp() {
  process.stderr.write(
    [
      "Usage: qgrid-claude --qgrid-token <name> [--qgrid-user <name>] [claude options...]",
      "",
      "qgrid flags (stripped before invoking claude):",
      "  --qgrid-token <name>   Anthropic token to lease (required, or $QGRID_TOKEN)",
      "  --qgrid-user <name>    Borrower label on dashboard (optional, default: $QGRID_USER or OS user)",
      "  --qgrid-help           Show this help and exit",
      "",
      "Environment variables:",
      "  QGRID_TOKEN            Default value for --qgrid-token",
      "  QGRID_USER             Default value for --qgrid-user",
      "  QGRID_AUTH             HTTP Basic Auth (user:pass) when not stored in ~/.netrc",
      "  QGRID_URL              Override qgrid server URL (default: embedded server URL)",
      "",
      "All other arguments (including --resume, -p, --model, prompts) are passed directly to \`claude\`.",
      "",
    ].join("\\n"),
  );
}

function parseLauncherArgs(argv) {
  const opts = {
    tokenName: process.env.QGRID_TOKEN || undefined,
    user: process.env.QGRID_USER || os.userInfo().username || "unknown",
    baseUrl: (process.env.QGRID_URL || DEFAULT_QGRID_URL).replace(/\\/+$/, ""),
    auth: process.env.QGRID_AUTH || undefined,
    help: false,
  };
  const claudeArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--qgrid-help") {
      opts.help = true;
    } else if (arg === "--qgrid-token" && i + 1 < argv.length) {
      opts.tokenName = argv[++i];
    } else if (arg.startsWith("--qgrid-token=")) {
      opts.tokenName = arg.slice("--qgrid-token=".length);
    } else if (arg === "--qgrid-user" && i + 1 < argv.length) {
      opts.user = argv[++i];
    } else if (arg.startsWith("--qgrid-user=")) {
      opts.user = arg.slice("--qgrid-user=".length);
    } else {
      claudeArgs.push(arg);
    }
  }

  return { opts, claudeArgs };
}

function readNetrcAuth(hostname) {
  try {
    const netrcPath = path.join(os.homedir(), ".netrc");
    if (!fs.existsSync(netrcPath)) return null;
    const tokens = fs.readFileSync(netrcPath, "utf8").match(/\\S+/g) || [];
    let matched = false;
    let login = null;
    let password = null;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "machine") {
        if (matched && login && password) return login + ":" + password;
        matched = tokens[++i] === hostname;
        login = null;
        password = null;
      } else if (t === "default") {
        if (matched && login && password) return login + ":" + password;
        matched = false;
        login = null;
        password = null;
      } else if (matched && t === "login") {
        login = tokens[++i] || null;
      } else if (matched && t === "password") {
        password = tokens[++i] || null;
      }
    }
    if (matched && login && password) return login + ":" + password;
  } catch {
    // ignore unreadable ~/.netrc
  }
  return null;
}

function resolveRequestAuth(baseUrl, explicitAuth) {
  const parsed = new URL(baseUrl);
  let creds = explicitAuth;
  if (!creds && (parsed.username || parsed.password)) {
    creds = decodeURIComponent(parsed.username) + ":" + decodeURIComponent(parsed.password);
  }
  parsed.username = "";
  parsed.password = "";
  const cleanBaseUrl = parsed.toString().replace(/\\/+$/, "");

  if (!creds) {
    creds = readNetrcAuth(parsed.hostname);
  }

  const headers = { "Content-Type": "application/json" };
  if (creds) {
    headers.Authorization = "Basic " + Buffer.from(creds).toString("base64");
  }
  return { cleanBaseUrl, headers };
}

async function postJson(baseUrl, headers, apiPath, body) {
  const res = await fetch(baseUrl + apiPath, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error("HTTP " + res.status + " on " + apiPath + (text ? ": " + text.slice(0, 200) : ""));
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Mirrors Claude Code's sanitizePath (utils/sessionStorage.ts): replace non-alphanumeric with '-',
// truncate with djb2 hash suffix when length exceeds 200.
function djb2Hash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

function sanitizeProjectPath(dirPath) {
  const replaced = dirPath.replace(/[^a-zA-Z0-9]/g, "-");
  if (replaced.length <= 200) return replaced;
  return replaced.slice(0, 200) + "-" + djb2Hash(dirPath);
}

function resolveProjectDir(cwd) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  let resolved = cwd;
  try {
    resolved = fs.realpathSync(cwd);
  } catch {
    // keep raw cwd
  }
  return path.join(configDir, "projects", sanitizeProjectPath(resolved));
}

function inspectClaudeSessionArgs(args) {
  let hasResume = false;
  let resumeValue = null;
  let hasContinue = false;
  let explicitSessionId = null;
  let hasForkSession = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--fork-session") {
      hasForkSession = true;
    } else if (a === "-c" || a === "--continue") {
      hasContinue = true;
    } else if (a === "-r" || a === "--resume") {
      hasResume = true;
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        resumeValue = next;
        i++;
      }
    } else if (a.startsWith("--resume=")) {
      hasResume = true;
      resumeValue = a.slice("--resume=".length);
    } else if (a === "--session-id" && i + 1 < args.length) {
      explicitSessionId = args[++i];
    } else if (a.startsWith("--session-id=")) {
      explicitSessionId = a.slice("--session-id=".length);
    }
  }

  // Claude Code rejects --session-id combined with --continue or --resume (without --fork-session).
  if (explicitSessionId) {
    return { mode: "explicit", sessionId: explicitSessionId, injectedArgs: [] };
  }
  if (!hasResume && !hasContinue) {
    const id = crypto.randomUUID();
    return { mode: "injected", sessionId: id, injectedArgs: ["--session-id", id] };
  }
  if (hasForkSession) {
    const id = crypto.randomUUID();
    return { mode: "injected", sessionId: id, injectedArgs: ["--session-id", id] };
  }
  if (hasResume && resumeValue && UUID_RE.test(resumeValue)) {
    return { mode: "resume-uuid", sessionId: resumeValue, injectedArgs: [] };
  }
  return { mode: "project-scan", sessionId: null, injectedArgs: [] };
}

function collectJsonlFilesRecursively(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFilesRecursively(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function listTargetJsonlFiles(projectDir, sessionId, minMtimeMs) {
  const files = [];
  if (sessionId) {
    const mainFile = path.join(projectDir, sessionId + ".jsonl");
    if (fs.existsSync(mainFile)) files.push(mainFile);
    const subagentsDir = path.join(projectDir, sessionId, "subagents");
    if (fs.existsSync(subagentsDir)) collectJsonlFilesRecursively(subagentsDir, files);
    return files;
  }

  const all = [];
  collectJsonlFilesRecursively(projectDir, all);
  for (const f of all) {
    try {
      const stat = fs.statSync(f);
      if (minMtimeMs === null || stat.mtimeMs >= minMtimeMs - 1000) {
        files.push(f);
      }
    } catch {
      // ignore disappeared file
    }
  }
  return files;
}

function collectMessageIds(files) {
  const ids = new Set();
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\\n")) {
      if (!line || !line.includes('"usage"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.type === "assistant" && obj.message && obj.message.id) {
          ids.add(obj.message.id);
        }
      } catch {
        // ignore partial line
      }
    }
  }
  return ids;
}

function createUsageScanner() {
  return {
    files: new Map(),
    byMessageId: new Map(),
  };
}

function ingestUsageLine(line, sessionId, baselineIds, startedAtMs, byMessageId) {
  if (!line || !line.includes('"usage"')) return;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (!obj || obj.type !== "assistant" || !obj.message || !obj.message.usage) return;
  const msg = obj.message;
  const msgId = msg.id || obj.uuid;
  if (!msgId || baselineIds.has(msgId)) return;

  if (!sessionId && obj.timestamp) {
    const tsMs = Date.parse(obj.timestamp);
    if (!Number.isNaN(tsMs) && tsMs < startedAtMs - 1000) return;
  }

  const usage = msg.usage;
  const model = typeof msg.model === "string" && msg.model ? msg.model : "claude-sonnet-5-5";
  const outputTokens = Number(usage.output_tokens || 0);
  const prev = byMessageId.get(msgId);
  if (prev && prev.outputTokens > outputTokens) return;

  const cacheCreationDetail = usage.cache_creation || {};
  byMessageId.set(msgId, {
    model,
    inputTokens: Math.max(0, Math.round(Number(usage.input_tokens || 0))),
    outputTokens: Math.max(0, Math.round(outputTokens)),
    cacheReadTokens: Math.max(0, Math.round(Number(usage.cache_read_input_tokens || 0))),
    cacheCreationTokens: Math.max(0, Math.round(Number(usage.cache_creation_input_tokens || 0))),
    cacheCreation5mTokens: Math.max(
      0,
      Math.round(Number(cacheCreationDetail.ephemeral_5m_input_tokens || 0)),
    ),
    cacheCreation1hTokens: Math.max(
      0,
      Math.round(Number(cacheCreationDetail.ephemeral_1h_input_tokens || 0)),
    ),
  });
}

function readAppendedText(file, state) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (stat.size < state.offset) {
    state.offset = 0;
    state.remainder = "";
    state.decoder = new StringDecoder("utf8");
  }
  const delta = stat.size - state.offset;
  if (delta <= 0) return "";
  const buf = Buffer.allocUnsafe(delta);
  let fd;
  let bytesRead = 0;
  try {
    fd = fs.openSync(file, "r");
    while (bytesRead < delta) {
      const n = fs.readSync(fd, buf, bytesRead, delta - bytesRead, state.offset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
  state.offset += bytesRead;
  return state.decoder.write(buf.subarray(0, bytesRead));
}

function scanSessionUsage(projectDir, sessionId, baselineIds, startedAtMs, scanner, flush) {
  const files = listTargetJsonlFiles(projectDir, sessionId, sessionId ? null : startedAtMs);

  for (const file of files) {
    let state = scanner.files.get(file);
    if (!state) {
      state = { offset: 0, remainder: "", decoder: new StringDecoder("utf8") };
      scanner.files.set(file, state);
    }

    const chunk = readAppendedText(file, state);
    if (chunk === null) continue;

    if (chunk.length > 0) {
      const combined = state.remainder + chunk;
      const lines = combined.split("\\n");
      state.remainder = lines.pop() || "";
      for (const line of lines) {
        ingestUsageLine(line, sessionId, baselineIds, startedAtMs, scanner.byMessageId);
      }
    }

    if (flush) {
      const tail = state.remainder + state.decoder.end();
      if (tail) {
        for (const line of tail.split("\\n")) {
          ingestUsageLine(line, sessionId, baselineIds, startedAtMs, scanner.byMessageId);
        }
      }
      state.remainder = "";
      state.decoder = new StringDecoder("utf8");
    }
  }

  const byModel = new Map();
  for (const entry of scanner.byMessageId.values()) {
    const agg = byModel.get(entry.model);
    if (agg) {
      agg.inputTokens += entry.inputTokens;
      agg.outputTokens += entry.outputTokens;
      agg.cacheReadTokens += entry.cacheReadTokens;
      agg.cacheCreationTokens += entry.cacheCreationTokens;
      agg.cacheCreation5mTokens += entry.cacheCreation5mTokens;
      agg.cacheCreation1hTokens += entry.cacheCreation1hTokens;
      agg.turnCount += 1;
    } else {
      byModel.set(entry.model, { ...entry, turnCount: 1 });
    }
  }

  return Array.from(byModel.values());
}

function formatExpiry(expiresAtMs) {
  if (!expiresAtMs) return "";
  const mins = Math.max(0, Math.round((expiresAtMs - Date.now()) / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? h + "h " + m + "m" : m + "m";
}

async function main() {
  const { opts, claudeArgs } = parseLauncherArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (!opts.tokenName) {
    process.stderr.write(
      "[qgrid-claude] --qgrid-token <name> (or QGRID_TOKEN) is required.\\n" +
        "Usage: qgrid-claude --qgrid-token <name> [--qgrid-user <name>] [claude options...]\\n",
    );
    process.exit(1);
  }

  const { cleanBaseUrl, headers } = resolveRequestAuth(opts.baseUrl, opts.auth);
  const cwd = process.cwd();
  const projectDir = resolveProjectDir(cwd);
  const sessionPlan = inspectClaudeSessionArgs(claudeArgs);

  let lease;
  try {
    lease = await postJson(cleanBaseUrl, headers, "/api/tokenLease/start", {
      input: {
        borrower: opts.user,
        tokenName: opts.tokenName,
        hostname: os.hostname(),
        cwd,
        sessionId: sessionPlan.sessionId || undefined,
      },
    });
  } catch (err) {
    if (err && err.status === 401) {
      process.stderr.write(
        "[qgrid-claude] 401 Unauthorized from " +
          cleanBaseUrl +
          ". Set QGRID_AUTH=\\"user:pass\\" (or add credentials to ~/.netrc) and try again.\\n",
      );
    } else {
      process.stderr.write(
        "[qgrid-claude] Failed to lease token from " +
          cleanBaseUrl +
          ": " +
          (err instanceof Error ? err.message : String(err)) +
          "\\n",
      );
    }
    process.exit(1);
  }

  const startQuota =
    lease.startFiveHourPct !== null && lease.startFiveHourPct !== undefined
      ? "5h: " + lease.startFiveHourPct + "%"
      : "5h: -";
  const ttlText = formatExpiry(lease.expiresAt);
  process.stderr.write(
    "[qgrid-claude] using " +
      lease.tokenName +
      " as " +
      opts.user +
      " (" +
      startQuota +
      (ttlText ? ", TTL ~" + ttlText : "") +
      ")\\n",
  );

  // Snapshot existing message IDs before launch so resumed sessions only attribute new turns.
  const startedAtMs = Date.now();
  const baselineFiles =
    sessionPlan.mode === "injected"
      ? []
      : listTargetJsonlFiles(projectDir, sessionPlan.sessionId, null);
  const baselineIds = collectMessageIds(baselineFiles);

  const childEnv = { ...process.env };
  delete childEnv.ANTHROPIC_API_KEY;
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  delete childEnv.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
  delete childEnv.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR;
  childEnv.CLAUDE_CODE_OAUTH_TOKEN = lease.accessToken;

  const claudeBin = process.env.QGRID_CLAUDE_BIN || "claude";
  const finalArgs = [...sessionPlan.injectedArgs, ...claudeArgs];
  const child = spawn(claudeBin, finalArgs, {
    env: childEnv,
    stdio: "inherit",
  });

  // Let interactive claude handle Ctrl-C; parent waits for child exit to report final usage.
  const ignoreSigint = () => {};
  process.on("SIGINT", ignoreSigint);

  const forwardTermination = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // already exited
    }
  };
  process.on("SIGTERM", () => forwardTermination("SIGTERM"));
  process.on("SIGHUP", () => forwardTermination("SIGHUP"));

  const usageScanner = createUsageScanner();
  let reporting = false;
  const heartbeat = setInterval(async () => {
    if (reporting) return;
    reporting = true;
    try {
      const modelUsages = scanSessionUsage(
        projectDir,
        sessionPlan.sessionId,
        baselineIds,
        startedAtMs,
        usageScanner,
        false,
      );
      await postJson(cleanBaseUrl, headers, "/api/tokenLease/report", {
        input: {
          leaseId: lease.leaseId,
          sessionId: sessionPlan.sessionId || undefined,
          modelUsages,
        },
      });
    } catch {
      // best-effort heartbeat
    } finally {
      reporting = false;
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  const exitCode = await new Promise((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(
        "[qgrid-claude] Failed to launch \`" + claudeBin + "\`: " + err.message + "\\n",
      );
      resolve(1);
    });
    child.on("close", (code, signal) => {
      if (typeof code === "number") resolve(code);
      else if (signal) resolve(128);
      else resolve(0);
    });
  });

  clearInterval(heartbeat);
  process.off("SIGINT", ignoreSigint);

  try {
    const modelUsages = scanSessionUsage(
      projectDir,
      sessionPlan.sessionId,
      baselineIds,
      startedAtMs,
      usageScanner,
      true,
    );
    const finished = await postJson(cleanBaseUrl, headers, "/api/tokenLease/finish", {
      input: {
        leaseId: lease.leaseId,
        sessionId: sessionPlan.sessionId || undefined,
        modelUsages,
        exitCode,
      },
    });
    const usd = Number(finished.costUsd || 0) / 1_000_000;
    const quotaText =
      lease.startFiveHourPct != null && finished.endFiveHourPct != null
        ? " (5h: " + lease.startFiveHourPct + "% -> " + finished.endFiveHourPct + "%)"
        : "";
    process.stderr.write(
      "[qgrid-claude] ended " + lease.tokenName + " — ~$" + usd.toFixed(4) + quotaText + "\\n",
    );
  } catch (err) {
    process.stderr.write(
      "[qgrid-claude] warning: failed to report session usage: " +
        (err instanceof Error ? err.message : String(err)) +
        "\\n",
    );
  }

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    "[qgrid-claude] fatal: " + (err instanceof Error ? err.message : String(err)) + "\\n",
  );
  process.exit(1);
});
`;
}

export async function claudeLauncherHandler(request: FastifyRequest, reply: FastifyReply) {
  const baseUrl = resolvePublicBaseUrl(request);
  const script = renderClaudeLauncherScript(baseUrl);

  return reply
    .type("text/javascript; charset=utf-8")
    .header("Cache-Control", "no-store")
    .send(script);
}
