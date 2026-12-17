/**
 * agy CLI 어댑터 — 버전 확인, 읽기 전용 `/usage` 프로브, 자식 환경 구성.
 *
 * 생성(상주 `agy acp`, agy-acp.ts)과 등록/quota 경로가 같은 계약을 쓴다:
 *  - 자식 환경은 PATH/HOME/TMPDIR 과 Linux Secret Service 전송 변수(DBUS_SESSION_BUS_ADDRESS,
 *    XDG_RUNTIME_DIR)만 넘긴다. HOME 은 `~/.gemini` 설정과 로그인의 기준이다(계정 슬롯은 HOME 만
 *    바꿔 계정을 나눈다. macOS 는 로그인이 Keychain 에 있어 HOME 을 바꾸면 미인증), GEMINI_API_KEY·GOOGLE_GEMINI_BASE_URL·Vertex/ADC 선택자는 넘기지 않아 등록된
 *    로그인 계정 밖으로 요청이 새지 않는다.
 *  - HOME 을 넘기는 이상 자식은 운영자의 `~/.gemini/antigravity-cli/settings.json` 도 읽는다. 유료
 *    크레딧 폴백(useG1Credits)과 request-review 가 아닌 toolPermission 은 등록·생성 모두에서
 *    fail-closed 로 거부하고, permissions.allow 규칙은 경고로만 노출한다.
 *  - 미인증 상태의 `/usage` 프로브(`agy -p`)는 인증 URL 을 출력하고 대기한다(즉시 실패하지 않는다).
 *    첫 출력에서 "Authentication required" 를 보면 자식을 죽이고 재로그인 오류로 바꾼다.
 */
import {
  type ChildProcess,
  execFile as nodeExecFile,
  spawn as nodeSpawn,
} from "node:child_process";
import { mkdirSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { isJsonObject, type JsonObject, type JsonValue } from "../common/provider-types";
import {
  ANTIGRAVITY_AGY_COMMAND,
  ANTIGRAVITY_CWD,
  ANTIGRAVITY_MIN_AGY_VERSION,
  ANTIGRAVITY_REQUIRED_PERMISSION_MODE,
} from "./antigravity-constants";

export const AGY_AUTH_REQUIRED_MARKER = "Authentication required";

export const ANTIGRAVITY_AUTH_REQUIRED_MESSAGE =
  "agy is not signed in for this account; sign in with `agy` on the server host (see the dashboard's login command), then reconnect";

export const ANTIGRAVITY_CLI_INSTALL_HINT =
  "install the Antigravity CLI (https://antigravity.google/docs/cli) so `agy` is on PATH";

export const ANTIGRAVITY_CLI_UPDATE_HINT = "run `agy update`";

/** 오류 문구용 표기. 절대 경로(운영자 HOME)를 API 응답에 싣지 않는다. */
export const ANTIGRAVITY_SETTINGS_DISPLAY_PATH = "~/.gemini/antigravity-cli/settings.json";

export class AgyCliUnavailableError extends Error {
  readonly code = "ANTIGRAVITY_CLI_UNAVAILABLE" as const;
  constructor(
    readonly kind: "missing" | "outdated" | "unsafe_settings",
    message: string,
  ) {
    super(message);
    this.name = "AgyCliUnavailableError";
  }
}

export class AntigravityAuthRequiredError extends Error {
  readonly code = "ANTIGRAVITY_AUTH_REQUIRED" as const;
  constructor(message: string = ANTIGRAVITY_AUTH_REQUIRED_MESSAGE) {
    super(message);
    this.name = "AntigravityAuthRequiredError";
  }
}

// ── 환경 ─────────────────────────────────────────────────────────────

/**
 * DBUS_SESSION_BUS_ADDRESS/XDG_RUNTIME_DIR 은 Linux 에서 Secret Service(Keychain 대응) 에 닿는 비밀 아닌
 * 전송 변수다. 빠지면 로그인이 있어도 자식이 자격증명을 못 읽는다. macOS 에는 보통 없어 무해하다.
 */
const CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
] as const;

export function agyChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  home?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const key of CHILD_ENV_KEYS) {
    const value = base[key];

    if (value !== undefined) env[key] = value;
  }

  if (home !== undefined) env.HOME = home;

  return env;
}

let cwdEnsured = false;

export function ensureAntigravityCwd(cwd: string = ANTIGRAVITY_CWD): string {
  if (cwd === ANTIGRAVITY_CWD && cwdEnsured) return cwd;
  mkdirSync(cwd, { recursive: true });

  if (cwd === ANTIGRAVITY_CWD) cwdEnsured = true;

  return cwd;
}

export async function ensureAntigravityCwdAsync(cwd: string = ANTIGRAVITY_CWD): Promise<string> {
  if (cwd === ANTIGRAVITY_CWD && cwdEnsured) return cwd;
  await mkdir(cwd, { recursive: true });

  if (cwd === ANTIGRAVITY_CWD) cwdEnsured = true;

  return cwd;
}

const ErrorWithCode = z.looseObject({ code: z.string() });

function errorCode(cause: unknown): string | undefined {
  return ErrorWithCode.safeParse(cause).data?.code;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function isSpawnMissingError(cause: unknown): boolean {
  return errorCode(cause) === "ENOENT";
}

export function missingCliError(): AgyCliUnavailableError {
  return new AgyCliUnavailableError(
    "missing",
    `agy CLI not found on PATH; ${ANTIGRAVITY_CLI_INSTALL_HINT}`,
  );
}

export function outdatedCliError(version: string, minVersion: string): AgyCliUnavailableError {
  return new AgyCliUnavailableError(
    "outdated",
    `agy ${version} is older than the minimum supported ${minVersion}; ${ANTIGRAVITY_CLI_UPDATE_HINT}`,
  );
}

// ── 버전 ─────────────────────────────────────────────────────────────

export function parseAgyVersion(output: string | null | undefined): string | null {
  return output?.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);

  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);

    if (diff !== 0) return diff < 0 ? -1 : 1;
  }

  return 0;
}

export function isAgyVersionSupported(
  version: string,
  minVersion: string = ANTIGRAVITY_MIN_AGY_VERSION,
): boolean {
  return compareVersions(version, minVersion) >= 0;
}

export type AgyCliCheck =
  | { kind: "ok"; version: string; settingsWarnings: string[] }
  | { kind: "missing"; reason: string }
  | { kind: "outdated"; version: string; minVersion: string }
  | { kind: "unsafe_settings"; version: string; reasons: string[] };

export function unsafeSettingsError(reasons: string[]): AgyCliUnavailableError {
  return new AgyCliUnavailableError(
    "unsafe_settings",
    `${ANTIGRAVITY_SETTINGS_DISPLAY_PATH} is unsafe for qgrid: ${reasons.join("; ")}`,
  );
}

export function agyCliCheckToError(check: AgyCliCheck): AgyCliUnavailableError | null {
  if (check.kind === "missing") return missingCliError();

  if (check.kind === "outdated") return outdatedCliError(check.version, check.minVersion);

  if (check.kind === "unsafe_settings") return unsafeSettingsError(check.reasons);

  return null;
}

// ── 호스트 settings.json 게이트 ──────────────────────────────────────

function asRecord(value: JsonValue | undefined): JsonObject | null {
  return isJsonObject(value) ? value : null;
}

export function agySettingsPath(home: string = homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "settings.json");
}

/** 파일이 없으면 null(agy 기본값). JSON 이 깨져 있으면 던진다 — 검증 불가라 호출자가 unsafe 로 다룬다. */
export async function readAgySettings(
  file: string = agySettingsPath(),
): Promise<JsonObject | null> {
  let raw: string;

  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }

  // JSON.parse without a reviver yields only JSON values.
  const decoded: JsonValue = JSON.parse(raw);
  const parsed = asRecord(decoded);

  if (!parsed) throw new Error("settings.json is not a JSON object");

  return parsed;
}

export interface AgySettingsCheck {
  /** 하나라도 있으면 등록·생성 모두 거부한다(fail-closed). */
  unsafe: string[];
  /** 차단하지 않고 status/로그로만 노출한다. */
  warnings: string[];
}

/**
 * 운영자 전역 설정 중 qgrid 격리·비용 계약을 깨는 값을 가려낸다.
 *  - `useG1Credits: true`: 플랜 quota 소진 뒤 개인 AI 크레딧을 자동 소비한다(공식 문서). qgrid 는 유료
 *    폴백을 절대 켜지 않으므로 거부.
 *  - `toolPermission` ≠ request-review: 도구를 권한 요청 없이 자동 승인할 수 있다. `agy acp` 에는
 *    세션 한정 `--settings` 가 없어 이 게이트가 유일한 방어선이다.
 *  - `permissions.allow`: 규칙이 있으면 agy 가 존중한다(공식 문서). base agent 의 도구 목록이 비어 있고
 *    tool_call 은 턴을 끊으므로 차단하지 않고 경고만 남긴다.
 */
export function checkAgySettings(settings: JsonObject | null): AgySettingsCheck {
  const unsafe: string[] = [];
  const warnings: string[] = [];

  if (!settings) return { unsafe, warnings };

  if (settings.useG1Credits === true) {
    unsafe.push(
      "useG1Credits is true (paid AI credits would be consumed once the plan quota is exhausted); set it to false",
    );
  }

  const toolPermission = settings.toolPermission;

  if (toolPermission !== undefined && toolPermission !== ANTIGRAVITY_REQUIRED_PERMISSION_MODE) {
    unsafe.push(
      `toolPermission is ${JSON.stringify(toolPermission)}; qgrid requires "${ANTIGRAVITY_REQUIRED_PERMISSION_MODE}"`,
    );
  }

  const allow = asRecord(settings.permissions)?.allow;

  const allowObject = asRecord(allow);

  const allowCount = Array.isArray(allow)
    ? allow.length
    : allowObject
      ? Object.keys(allowObject).length
      : 0;

  if (allowCount > 0) {
    warnings.push(
      `permissions.allow has ${allowCount} rule(s); agy honors them — qgrid agents expose no tools except generate_image on the image route and abort the turn on any other tool call`,
    );
  }

  return { unsafe, warnings };
}

export interface CheckAgyCliDeps {
  execFile?: typeof nodeExecFile;
  env?: NodeJS.ProcessEnv;
  command?: string;
  timeoutMs?: number;
  minVersion?: string;
  /** 계정 슬롯 HOME. 없으면 서버 프로세스 HOME. settings.json 게이트도 이 HOME 기준이다. */
  home?: string;
  /** 테스트용. 기본은 `home` 의 settings.json. */
  settingsPath?: string;
}

const AGY_VERSION_CACHE_TTL_MS = 5 * 60_000;

type VersionProbeResult =
  | { kind: "version"; version: string }
  | { kind: "missing"; reason: string };

interface VersionCacheEntry {
  version?: string;
  expiresAt: number;
  inFlight?: Promise<VersionProbeResult>;
}

// 호스트 바이너리 버전은 계정 HOME 과 무관하므로 execFile + (command, PATH) 기준으로 공유 캐시·single-flight 한다.
// 실패(missing/outdated)는 캐시하지 않아 설치·업데이트 직후 다음 확인에서 바로 회복된다.
const versionCacheByExec = new WeakMap<typeof nodeExecFile, Map<string, VersionCacheEntry>>();

function getVersionCacheEntry(execFile: typeof nodeExecFile, key: string): VersionCacheEntry {
  let byKey = versionCacheByExec.get(execFile);

  if (!byKey) {
    byKey = new Map();
    versionCacheByExec.set(execFile, byKey);
  }

  let entry = byKey.get(key);

  if (!entry) {
    entry = { expiresAt: 0 };
    byKey.set(key, entry);
  }

  return entry;
}

function runVersionExec(
  execFile: typeof nodeExecFile,
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<VersionProbeResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      ["--version"],
      {
        env,
        timeout: timeoutMs,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          const reason = isSpawnMissingError(error)
            ? "agy CLI not found on PATH"
            : `agy --version failed: ${error.message}`;

          resolve({ kind: "missing", reason });

          return;
        }

        const version = parseAgyVersion(String(stdout));

        if (!version) {
          resolve({ kind: "missing", reason: "agy --version returned no version" });

          return;
        }

        resolve({ kind: "version", version });
      },
    );
  });
}

async function resolveHostAgyVersion(
  execFile: typeof nodeExecFile,
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  minVersion: string,
): Promise<VersionProbeResult> {
  const cacheKey = `${command}\0${env.PATH ?? ""}`;
  const entry = getVersionCacheEntry(execFile, cacheKey);

  if (
    entry.version !== undefined &&
    Date.now() < entry.expiresAt &&
    isAgyVersionSupported(entry.version, minVersion)
  ) {
    return { kind: "version", version: entry.version };
  }

  if (entry.inFlight) return entry.inFlight;

  const probe = runVersionExec(execFile, command, env, timeoutMs)
    .then((result) => {
      if (result.kind === "version" && isAgyVersionSupported(result.version, minVersion)) {
        entry.version = result.version;
        entry.expiresAt = Date.now() + AGY_VERSION_CACHE_TTL_MS;
      } else {
        entry.version = undefined;
        entry.expiresAt = 0;
      }

      return result;
    })
    .finally(() => {
      entry.inFlight = undefined;
    });

  entry.inFlight = probe;

  return probe;
}

/**
 * `agy --version` 으로 설치 여부와 최소 버전을 확인하고, 통과하면 전역 settings.json 게이트를 적용한다.
 * 설치·업그레이드·설정 파일 수정은 하지 않는다.
 */
export async function checkAgyCli(deps: CheckAgyCliDeps = {}): Promise<AgyCliCheck> {
  const execFile = deps.execFile ?? nodeExecFile;
  const command = deps.command ?? ANTIGRAVITY_AGY_COMMAND;
  const minVersion = deps.minVersion ?? ANTIGRAVITY_MIN_AGY_VERSION;
  const env = deps.env ?? agyChildEnv(process.env, deps.home);

  const probe = await resolveHostAgyVersion(
    execFile,
    command,
    env,
    deps.timeoutMs ?? 10_000,
    minVersion,
  );

  if (probe.kind === "missing") return probe;

  if (!isAgyVersionSupported(probe.version, minVersion)) {
    return { kind: "outdated", version: probe.version, minVersion };
  }

  let settings: AgySettingsCheck;

  try {
    settings = checkAgySettings(
      await readAgySettings(deps.settingsPath ?? agySettingsPath(deps.home ?? homedir())),
    );
  } catch (e) {
    settings = {
      unsafe: [`${ANTIGRAVITY_SETTINGS_DISPLAY_PATH} could not be parsed: ${errorMessage(e)}`],
      warnings: [],
    };
  }

  if (settings.unsafe.length > 0) {
    return { kind: "unsafe_settings", version: probe.version, reasons: settings.unsafe };
  }

  return { kind: "ok", version: probe.version, settingsWarnings: settings.warnings };
}

// ── /usage 프로브 ────────────────────────────────────────────────────

export interface AgyUsageBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime: string | null;
}

export interface AgyUsageGroup {
  name: string;
  description: string | null;
  buckets: AgyUsageBucket[];
}

export interface AgyUsageSnapshot {
  groups: AgyUsageGroup[];
}

const AgyUsageRoot = z.object({
  status: z.string().catch(""),
  error: z.string().catch(""),
  command: z
    .object({ name: z.literal("usage"), data: z.object({ groups: z.array(z.unknown()) }) })
    .nullable()
    .catch(null),
});

const AgyUsageGroupRaw = z.object({
  name: z.string(),
  description: z.string().nullable().catch(null),
  buckets: z.array(z.unknown()).catch([]),
});

const AgyUsageBucketRaw = z.object({
  id: z.string().catch(""),
  name: z.string().catch(""),
  window: z.string().catch(""),
  remaining_fraction: z.number().nullable().catch(null),
  reset_time: z.string().nullable().catch(null),
});

/**
 * `agy -p "/usage" --output-format json` 의 stdout 을 해석한다. 출력 shape:
 * `{ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name, description,
 *   buckets: [{ id, name, window, remaining_fraction, reset_time }] }] } }, usage: {...0}, num_turns: 0 }`
 * 모델 턴을 소비하지 않는다(usage 전부 0, num_turns 0). 계정 식별 정보는 들어 있지 않다.
 */
export function parseAgyUsageOutput(stdout: string): AgyUsageSnapshot {
  const trimmed = stdout.trim();

  if (trimmed.includes(AGY_AUTH_REQUIRED_MARKER)) throw new AntigravityAuthRequiredError();
  let parsed: JsonValue;

  try {
    // JSON.parse without a reviver yields only JSON values.
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("agy /usage returned non-JSON output");
  }

  const root = AgyUsageRoot.safeParse(parsed);

  if (!root.success) throw new Error("agy /usage returned a non-object payload");

  if (root.data.status !== "SUCCESS") {
    throw new Error(`agy /usage failed: ${root.data.error || root.data.status || "no status"}`);
  }

  if (!root.data.command) throw new Error("agy /usage payload has no usage groups");

  const groups: AgyUsageGroup[] = [];

  for (const rawGroup of root.data.command.data.groups) {
    const group = AgyUsageGroupRaw.safeParse(rawGroup);

    if (!group.success) continue;
    const buckets: AgyUsageBucket[] = [];

    for (const rawBucket of group.data.buckets) {
      const bucket = AgyUsageBucketRaw.safeParse(rawBucket);

      if (!bucket.success) continue;

      if (bucket.data.remaining_fraction === null) {
        throw new Error(`agy /usage bucket ${bucket.data.id} has no remaining_fraction`);
      }

      buckets.push({
        id: bucket.data.id,
        name: bucket.data.name,
        window: bucket.data.window,
        remainingFraction: bucket.data.remaining_fraction,
        resetTime: bucket.data.reset_time,
      });
    }

    groups.push({ name: group.data.name, description: group.data.description, buckets });
  }

  return { groups };
}

/** Gemini 그룹의 모든 quota 버킷. 창 종류를 가정하지 않고 전부 돌려주어 게이트가 가장 소진된 창을 보게 한다. */
export function geminiQuotaBuckets(snapshot: AgyUsageSnapshot): AgyUsageBucket[] {
  const byId = snapshot.groups.flatMap((g) => g.buckets).filter((b) => b.id.startsWith("gemini-"));

  if (byId.length > 0) return byId;

  return snapshot.groups.find((g) => /gemini/i.test(g.name))?.buckets ?? [];
}

/** remaining_fraction(0..1) → 사용률 %(0..100, 소수 첫째 자리). */
export function utilizationPctFromBucket(bucket: AgyUsageBucket): number {
  const used = Math.min(Math.max(1 - bucket.remainingFraction, 0), 1) * 100;

  return Math.round(used * 10) / 10;
}

export interface ProbeAgyUsageDeps {
  spawn?: typeof nodeSpawn;
  /** 계정 슬롯 HOME. 없으면 서버 프로세스 HOME. */
  home?: string;
  env?: NodeJS.ProcessEnv;
  command?: string;
  cwd?: string;
  timeoutMs?: number;
}

const PROBE_STDOUT_CAP = 256 * 1024;
const PROBE_STDERR_CAP = 4 * 1024;

/**
 * 읽기 전용 `/usage` 프로브. 등록 검증(로그인 여부)과 quota 조회가 이 하나를 공유한다.
 * 미인증이면 인증 URL 출력 대기에 빠지므로 첫 출력에서 감지해 즉시 종료한다.
 */
export function probeAgyUsage(deps: ProbeAgyUsageDeps = {}): Promise<AgyUsageSnapshot> {
  const spawn = deps.spawn ?? nodeSpawn;
  const command = deps.command ?? ANTIGRAVITY_AGY_COMMAND;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const cwd = ensureAntigravityCwd(deps.cwd);
  const env = deps.env ?? agyChildEnv(process.env, deps.home);

  return new Promise((resolve, reject) => {
    let child: ChildProcess;

    try {
      child = spawn(
        command,
        [
          "-p",
          "/usage",
          "--output-format",
          "json",
          "--print-timeout",
          `${Math.ceil(timeoutMs / 1000)}s`,
        ],
        { stdio: ["ignore", "pipe", "pipe"], cwd, env },
      );
    } catch (e) {
      reject(isSpawnMissingError(e) ? missingCliError() : asError(e));

      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    // agy 자체 --print-timeout 이 먼저 발동하도록 우리 타이머는 조금 뒤에 둔다.
    const timer = setTimeout(() => {
      settle(() => {
        child.kill();
        reject(new Error(`agy /usage probe timed out after ${Math.ceil(timeoutMs / 1000)}s`));
      });
    }, timeoutMs + 5_000);

    const stderrSuffix = () => (stderr.trim() ? ` — stderr: ${stderr.trim()}` : "");

    const checkAuthMarker = () => {
      if (
        !stdout.includes(AGY_AUTH_REQUIRED_MARKER) &&
        !stderr.includes(AGY_AUTH_REQUIRED_MARKER)
      ) {
        return;
      }

      settle(() => {
        child.kill();
        reject(new AntigravityAuthRequiredError());
      });
    };

    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < PROBE_STDOUT_CAP) stdout += d.toString();
      checkAuthMarker();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-PROBE_STDERR_CAP);
      checkAuthMarker();
    });
    child.on("error", (err) => {
      settle(() => reject(isSpawnMissingError(err) ? missingCliError() : err));
    });
    child.on("close", () => {
      settle(() => {
        try {
          resolve(parseAgyUsageOutput(stdout));
        } catch (e) {
          if (e instanceof AntigravityAuthRequiredError) reject(e);
          else reject(new Error(`${errorMessage(e)}${stderrSuffix()}`));
        }
      });
    });
  });
}
