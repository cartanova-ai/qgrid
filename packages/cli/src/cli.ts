#!/usr/bin/env node
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { Command } from "commander";
import { z } from "zod";

import { applyQgridDatabaseEnv } from "./database-env";
import { pnpmGlobalBinDir, runSelfUpdate, SELF_UPDATE_CHECK_TIMEOUT_MS } from "./self-update";

const REGISTRY_VERSION_TIMEOUT_MS = 5_000;
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

const packageVersionSchema = z.object({ version: z.string().trim().min(1) });

function readCliPackage(): z.infer<typeof packageVersionSchema> {
  const packageJsonPath = join(import.meta.dirname, "..", "package.json");

  try {
    return packageVersionSchema.parse(JSON.parse(readFileSync(packageJsonPath, "utf-8")));
  } catch (error) {
    throw new Error(`qgrid CLI cannot read its version from ${packageJsonPath}`, { cause: error });
  }
}

const pkg = readCliPackage();

const RUNTIME_CLI_DEPENDENCIES = [
  {
    command: "claude",
    label: "Claude Code",
    missingReason: "Anthropic tokens require Claude Code.",
    installGuide: "https://code.claude.com/docs/en/setup",
  },
  {
    // 선택 기능이다. 없거나 오래되면 서버가 Antigravity 등록·요청만 안내와 함께 거부한다.
    command: "agy",
    label: "Antigravity CLI (then sign in with `agy`)",
    missingReason:
      "Antigravity registration (antigravity/* models) needs the agy CLI on this host.",
    installGuide: "https://antigravity.google/docs/cli",
  },
] as const;

function commandVersion(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return execFileSync(command, ["--version"], {
      encoding: "utf-8",
      env,
      stdio: "pipe",
      timeout: SELF_UPDATE_CHECK_TIMEOUT_MS,
    }).trim();
  } catch {
    return null;
  }
}

function commandVersionAsync(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      ["--version"],
      {
        encoding: "utf-8",
        env,
        timeout: SELF_UPDATE_CHECK_TIMEOUT_MS,
      },
      (error, stdout) => {
        if (error) {
          resolve(null);

          return;
        }

        const trimmed = stdout.trim();
        resolve(trimmed.length > 0 ? trimmed : null);
      },
    );
  });
}

function readNpmConfigEnv(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const lowerTarget = `npm_config_${targetKey.toLowerCase()}`;

  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lowerTarget && value && value.trim().length > 0) {
      return value.trim();
    }
  }

  return undefined;
}

function expandNpmrcEnv(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
    const resolved = env[name];

    return resolved !== undefined ? resolved : match;
  });
}

function parseNpmrc(content: string, env: NodeJS.ProcessEnv): Map<string, string> {
  const entries = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");

    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = expandNpmrcEnv(line.slice(eq + 1).trim(), env);

    if (key && value) entries.set(key, value);
  }

  return entries;
}

function registryHostKey(registryUrl: string): string | null {
  try {
    const parsed = new URL(registryUrl);
    const pathname = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;

    return `//${parsed.host}${pathname}`;
  } catch {
    return null;
  }
}

const AUTH_SUFFIXES = [":_authtoken", ":_auth", ":_password", ":username"] as const;
const GLOBAL_AUTH_KEYS = new Set(["_authtoken", "_auth", "_password", "username"]);

function hasRegistryAuth(
  entries: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv,
  registryUrl: string,
): boolean {
  const hostPrefix = registryHostKey(registryUrl)?.toLowerCase() ?? null;

  for (const [envKey, envValue] of Object.entries(env)) {
    if (!envValue || !envValue.trim()) continue;
    const lowerEnv = envKey.toLowerCase();

    if (!lowerEnv.startsWith("npm_config_")) continue;
    const configKey = lowerEnv.slice("npm_config_".length);

    if (GLOBAL_AUTH_KEYS.has(configKey)) return true;

    if (hostPrefix && configKey.startsWith("//")) {
      for (const suffix of AUTH_SUFFIXES) {
        if (!configKey.endsWith(suffix)) continue;
        const prefix = configKey.slice(0, -suffix.length);
        const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;

        if (hostPrefix.startsWith(normalized)) return true;
      }
    }
  }

  for (const key of entries.keys()) {
    const lower = key.toLowerCase();

    if (GLOBAL_AUTH_KEYS.has(lower)) return true;

    if (!hostPrefix || !lower.startsWith("//")) continue;

    for (const suffix of AUTH_SUFFIXES) {
      if (!lower.endsWith(suffix)) continue;
      const prefix = lower.slice(0, -suffix.length);
      const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;

      if (hostPrefix.startsWith(normalized)) return true;
    }
  }

  return false;
}

export interface ResolvedPackageRegistry {
  registry: string;
  hasAuth: boolean;
}

export function resolvePackageRegistry(
  packageName: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { cwd?: string; homeDir?: string } = {},
): ResolvedPackageRegistry {
  const scope = packageName.startsWith("@") ? packageName.split("/", 1)[0] : undefined;
  const scopedKey = scope ? `${scope}:registry` : undefined;
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const userConfig = readNpmConfigEnv(env, "userconfig");

  const rcPaths = [userConfig ?? join(home, ".npmrc"), join(cwd, ".npmrc")];

  const mergedRc = new Map<string, string>();

  for (const rcPath of new Set(rcPaths)) {
    if (!existsSync(rcPath)) continue;

    try {
      for (const [k, v] of parseNpmrc(readFileSync(rcPath, "utf-8"), env)) {
        mergedRc.set(k, v);
      }
    } catch {}
  }

  const registry =
    (scopedKey ? readNpmConfigEnv(env, scopedKey) : undefined) ??
    (scopedKey ? mergedRc.get(scopedKey) : undefined) ??
    readNpmConfigEnv(env, "registry") ??
    mergedRc.get("registry") ??
    DEFAULT_NPM_REGISTRY;

  return { registry, hasAuth: hasRegistryAuth(mergedRc, env, registry) };
}

function npmViewLatestVersion(
  packageName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "npm",
      ["view", packageName, "version"],
      {
        encoding: "utf-8",
        env,
        timeout: REGISTRY_VERSION_TIMEOUT_MS,
      },
      (error, stdout) => {
        if (error) {
          reject(error);

          return;
        }

        const version = stdout.trim();

        if (!version) {
          reject(new Error(`empty version returned by npm view ${packageName}`));

          return;
        }

        resolve(version);
      },
    );
  });
}

export async function fetchLatestPackageVersion(
  packageName: string,
  registryBase?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let effectiveRegistry = registryBase;

  if (effectiveRegistry === undefined) {
    const resolved = resolvePackageRegistry(packageName);

    if (resolved.hasAuth) return npmViewLatestVersion(packageName);
    effectiveRegistry = resolved.registry;
  }

  const base = effectiveRegistry.endsWith("/") ? effectiveRegistry.slice(0, -1) : effectiveRegistry;

  const response = await fetchImpl(`${base}/${packageName}/latest`, {
    headers: { Accept: "application/vnd.npm.install-v1+json, application/json" },
    signal: AbortSignal.timeout(REGISTRY_VERSION_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from npm registry`);
  }

  return packageVersionSchema.parse(await response.json()).version;
}

const DEFAULT_PORT_PROBE_HOSTS = ["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"] as const;

function probePortOnHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();

    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        resolve(true);

        return;
      }

      if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") {
        resolve(false);

        return;
      }

      reject(error);
    });

    server.once("listening", () => {
      server.close(() => resolve(false));
    });

    server.listen(port, host);
  });
}

export async function isPortInUse(port: number, host?: string): Promise<boolean> {
  const hosts = !host || host === "localhost" ? DEFAULT_PORT_PROBE_HOSTS : [host];

  for (const probeHost of hosts) {
    if (await probePortOnHost(port, probeHost)) return true;
  }

  return false;
}

function lookupPortPid(port: string): string | null {
  try {
    const pid = execFileSync("lsof", ["-ti", `:${port}`], {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: 2_000,
    }).trim();

    return pid.length > 0 ? pid : null;
  } catch {
    return null;
  }
}

function commandPath(command: string): string {
  try {
    return execFileSync("which", [command], {
      encoding: "utf-8",
      stdio: "pipe",
      timeout: SELF_UPDATE_CHECK_TIMEOUT_MS,
    }).trim();
  } catch {
    return "";
  }
}

function warnMissingDependency(dep: (typeof RUNTIME_CLI_DEPENDENCIES)[number]): void {
  console.warn(`Warning: ${dep.command} CLI not found. ${dep.missingReason}`);
  console.warn(`Install ${dep.label}: ${dep.installGuide}`);
}

/** 런타임 CLI는 사용하는 쪽이 설치·업데이트를 관리한다. qgrid는 없을 때 경고만 한다. */
export function warnMissingRuntimeCliDependencies(): void {
  for (const dep of RUNTIME_CLI_DEPENDENCIES) {
    if (commandVersion(dep.command)) continue;

    warnMissingDependency(dep);
  }
}

export async function findMissingRuntimeCliDependenciesAsync(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<(typeof RUNTIME_CLI_DEPENDENCIES)[number]>> {
  const results = await Promise.all(
    RUNTIME_CLI_DEPENDENCIES.map(async (dep) => ({
      dep,
      version: await commandVersionAsync(dep.command, env),
    })),
  );

  return results.filter((entry) => !entry.version).map((entry) => entry.dep);
}

function normalizePort(value: string): string {
  const numeric = Number(value);

  if (!/^\d+$/.test(value) || numeric < 1 || numeric > 65_535) {
    console.error(`Invalid port: ${value}`);
    process.exit(1);
  }

  return value;
}

const program = new Command();

program
  .name("qgrid")
  .version(pkg.version)
  .description("Qgrid — LLM subscription token proxy server")
  .option("--db <url>", "PostgreSQL connection URL (e.g. postgres://user:pw@host:port/dbname)")
  .option("-p, --port <port>", "server port (default: 44900)")
  .option("--skip-update", "skip qgrid self-update check")
  .option(
    "--install-aligner",
    "download the speech aligner model and install onnxruntime-node, then exit",
  )
  .action(async (opts) => {
    if (opts.installAligner) {
      try {
        const { installSpeechAligner } = await import("./aligner");
        await installSpeechAligner();
        process.exit(0);
      } catch (e) {
        console.error("Speech aligner install failed:", e instanceof Error ? e.message : e);
        process.exit(1);
      }
    }

    const serverPort = normalizePort(opts.port ?? "44900");

    try {
      const inUse = await isPortInUse(Number(serverPort), process.env.HOST);

      if (inUse) {
        const pid = lookupPortPid(serverPort);
        const suffix = pid ? ` (PID ${pid})` : "";
        console.error(`Error: Port ${serverPort} is already in use${suffix}.`);
        console.error(`Stop that process or choose a port explicitly with --port.`);
        process.exit(1);
      }
    } catch {}

    const missingDepsPromise = findMissingRuntimeCliDependenciesAsync(process.env);

    const latestVersionPromise = opts.skipUpdate
      ? null
      : fetchLatestPackageVersion("@cartanova/qgrid-cli").then(
          (version) => ({ ok: true as const, version }),
          (cause: unknown) => ({ ok: false as const, cause }),
        );

    if (latestVersionPromise) {
      const latestResult = await latestVersionPromise;

      const outcome = runSelfUpdate(
        {
          packageName: "@cartanova/qgrid-cli",
          currentVersion: pkg.version,
          args: process.argv.slice(2),
          env: process.env,
          userAgent: process.env.npm_config_user_agent,
        },
        {
          latestVersion: () => {
            if (!latestResult.ok) throw latestResult.cause;

            return latestResult.version;
          },
          commandPath,
          commandVersion,
          pnpmGlobalBinDir,
          spawn: (command, args, options) => spawnSync(command, args, options),
          log: console.log,
          warn: console.warn,
          error: console.error,
        },
      );

      if (outcome.kind === "exit") process.exit(outcome.exitCode);
    }

    const missingDeps = await missingDepsPromise;

    for (const dep of missingDeps) {
      warnMissingDependency(dep);
    }

    const { warnMissingSpeechAligner } = await import("./aligner");
    warnMissingSpeechAligner();

    // --db가 최우선이며, Qgrid의 공개 DB 환경변수로 정규화한 뒤 Sonamu 내부 env로 복사한다.
    if (opts.db) {
      const m = opts.db.match(/^postgres(?:ql)?:\/\/([^:]+):(.+)@([^:]+):(\d+)\/(.+)$/);

      if (!m) {
        console.error("Invalid DB URL format. Expected: postgres://user:password@host:port/dbname");
        process.exit(1);
      }

      const [, user, password, host, port, dbName] = m;
      process.env.QGRID_DB_HOST = host;
      process.env.QGRID_DB_PORT = normalizePort(port);
      process.env.QGRID_DB_USER = user;
      process.env.QGRID_DB_PASSWORD = password;
      process.env.QGRID_DB_NAME = dbName;
    }

    applyQgridDatabaseEnv(process.env);
    process.env.PORT = serverPort;

    process.env.NODE_ENV ||= "production";

    if (process.env.NODE_ENV !== "staging" && process.env.NODE_ENV !== "production") {
      console.error(
        `Error: Packaged qgrid supports NODE_ENV=staging or production, received "${process.env.NODE_ENV}"`,
      );
      process.exit(1);
    }

    const bundlePath = join(import.meta.dirname, "..", "bundle");
    const serverEntry = join(bundlePath, "dist", "index.js");

    if (!existsSync(serverEntry)) {
      console.error(`Error: Server bundle not found at ${serverEntry}`);
      console.error("Reinstall: npm i -g @cartanova/qgrid-cli");
      process.exit(1);
    }

    process.env.INIT_CWD = bundlePath;

    // DB connection pre-check
    const dbHost = process.env.SONAMU_DB_HOST ?? "localhost";
    const dbPort = process.env.SONAMU_DB_PORT ?? "5432";
    const dbUser = process.env.SONAMU_DB_USER ?? "postgres";
    const dbPassword = process.env.SONAMU_DB_PASSWORD ?? "postgres";
    const dbName = process.env.SONAMU_DB_NAME ?? "qgrid";

    try {
      const pg = await import("pg");

      const client = new pg.default.Client({
        host: dbHost,
        port: Number(dbPort),
        user: dbUser,
        password: dbPassword,
        database: dbName,
        connectionTimeoutMillis: 5000,
      });

      await client.connect();
      await client.end();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`Error: Cannot connect to PostgreSQL at ${dbHost}:${dbPort}/${dbName}`);
      console.error(`error:  ${message}`);

      if (message.includes("timeout expired")) {
        console.error(
          `cannot connect to the database server. Please check if the database is running and accessible.`,
        );
      }

      console.error(`\nProvide DB connection via --db flag or QGRID_DB_* env vars:`);
      console.error(`  qgrid --db postgres://user:password@host:port/dbname`);
      process.exit(1);
    }

    try {
      await import(serverEntry);
    } catch (e) {
      console.error("Failed to start server:", e instanceof Error ? (e.stack ?? e.message) : e);
      process.exit(1);
    }
  });

program.parse();
