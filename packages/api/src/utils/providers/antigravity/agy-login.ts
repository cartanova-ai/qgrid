/**
 * agy-login — 대시보드에서 계정 슬롯 하나를 Google 로그인시키는 대기 세션.
 *
 * `agy acp --login` 은 TTY 없이 파이프로 돌아간다(1.5.22 Linux 실측). stdout 에 Google 로그인 URL 을 찍고
 * stdin 한 줄(인증 코드 또는 콜백 URL 전체)을 시간 제한 없이 기다린다. 받은 값을 교환해 성공하면
 * `Logged in as <account>` 를 찍고 0 으로, 실패하면 `couldn't log in: ...` 을 찍고 1 로 끝난다.
 *
 * 토큰마다 대기 세션은 하나다. 새로 시작하면 이전 프로세스를 죽인다. 로그인 URL, 붙여넣은 값, agy 의
 * 원문 출력은 로그에 남기지 않는다. 로그인 파일은 agy 가 슬롯 HOME 에 직접 쓰며 qgrid 는 읽지 않는다.
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";

import { getLogger } from "@logtape/logtape";
import { BadRequestException } from "sonamu";

import { type AntigravityLoginStart } from "../../../application/qgrid/qgrid.types";
import { SD } from "../../../i18n/sd.generated";
import { agyChildEnv, ensureAntigravityCwd, isSpawnMissingError, missingCliError } from "./agy-cli";
import { ANTIGRAVITY_AGY_COMMAND } from "./antigravity-constants";

const logger = getLogger(["qgrid", "antigravity-login"]);

export const AGY_LOGIN_URL_TIMEOUT_MS = 20_000;
export const AGY_LOGIN_EXCHANGE_TIMEOUT_MS = 60_000;
export const AGY_LOGIN_TTL_MS = 10 * 60_000;

const GOOGLE_AUTH_HOST = "accounts.google.com";
const CALLBACK_HOST = "antigravity.google";
const CALLBACK_PATH = "/oauth-callback";
const OUTPUT_CAP = 64 * 1024;
const INPUT_MAX_LENGTH = 8 * 1024;

export type AgyLoginErrorKind =
  | "not_started"
  | "busy"
  | "invalid_input"
  | "state_mismatch"
  | "start_failed"
  | "exchange_failed";

/** 운영자가 고칠 수 있는 로그인 오류. 메시지에는 로그인 URL 이나 붙여넣은 값을 싣지 않는다. */
export class AgyLoginError extends BadRequestException {
  constructor(
    readonly kind: AgyLoginErrorKind,
    message: string,
  ) {
    super(SD("error.detail")(message));
    this.name = "AgyLoginError";
  }
}

interface PendingLogin {
  child: ChildProcess;
  state: string;
  phase: "awaiting_code" | "submitting";
  expiryTimer: NodeJS.Timeout;
  /** 종료 코드. 시그널로 끝나면 null. */
  exited: Promise<number | null>;
  output: () => string;
}

export interface AgyLoginDeps {
  spawn?: typeof nodeSpawn;
  env?: NodeJS.ProcessEnv;
  command?: string;
  cwd?: string;
  now?: () => number;
  urlTimeoutMs?: number;
  exchangeTimeoutMs?: number;
  ttlMs?: number;
}

export class AgyLoginSessions {
  private readonly pending = new Map<number, PendingLogin>();
  /** URL 을 기다리는 중인 프로세스. 같은 토큰으로 다시 시작하면 이것도 죽인다. */
  private readonly starting = new Map<number, ChildProcess>();

  constructor(private readonly deps: AgyLoginDeps = {}) {}

  /** 그 토큰의 이전 대기 세션을 죽이고 새 `agy acp --login` 을 띄워 로그인 URL 을 돌려준다. */
  async start(tokenId: number, home: string): Promise<AntigravityLoginStart> {
    this.cancel(tokenId);

    const ttlMs = this.deps.ttlMs ?? AGY_LOGIN_TTL_MS;
    const expiresAt = (this.deps.now ?? Date.now)() + ttlMs;
    let child: ChildProcess;

    try {
      child = (this.deps.spawn ?? nodeSpawn)(
        this.deps.command ?? ANTIGRAVITY_AGY_COMMAND,
        ["acp", "--login"],
        {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: ensureAntigravityCwd(this.deps.cwd),
          env: agyChildEnv(this.deps.env ?? process.env, home),
        },
      );
    } catch (e) {
      throw startError(e);
    }

    // 죽은 자식에 쓰면 EPIPE 가 난다. 처리하지 않으면 서버 프로세스가 내려간다.
    child.stdin?.on("error", () => {});

    let output = "";

    const append = (chunk: Buffer) => {
      if (output.length < OUTPUT_CAP) output += chunk.toString();
    };

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    this.starting.set(tokenId, child);

    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });

    let issued: { loginUrl: string; state: string };

    try {
      issued = await waitForLoginUrl(
        () => output,
        exited,
        child,
        this.deps.urlTimeoutMs ?? AGY_LOGIN_URL_TIMEOUT_MS,
      );
    } catch (e) {
      child.kill();
      throw e;
    } finally {
      if (this.starting.get(tokenId) === child) this.starting.delete(tokenId);
    }

    const session: PendingLogin = {
      child,
      state: issued.state,
      phase: "awaiting_code",
      expiryTimer: setTimeout(() => {
        if (this.pending.get(tokenId) !== session) return;
        logger.info(`antigravity login for token ${tokenId} expired`);
        this.discard(tokenId, session);
      }, ttlMs),
      exited,
      output: () => output,
    };

    session.expiryTimer.unref();
    this.pending.set(tokenId, session);

    void exited.then(() => {
      // 대기 중에 스스로 끝난 프로세스는 다음 제출이 "다시 시작" 안내를 받도록 지운다.
      if (this.pending.get(tokenId) === session && session.phase === "awaiting_code") {
        this.discard(tokenId, session);
      }
    });

    return { loginUrl: issued.loginUrl, expiresAt };
  }

  /**
   * 붙여넣은 값을 agy 에 넘기고 교환 결과를 기다린다. 콜백 URL 의 host·path·state 가 틀리면 쓰기 전에
   * 거부하고 세션은 남긴다(다시 붙여넣을 수 있다). 교환 실패·시간 초과면 세션을 버린다.
   */
  async complete(tokenId: number, input: string): Promise<void> {
    const session = this.pending.get(tokenId);

    if (!session) {
      throw new AgyLoginError(
        "not_started",
        "no Google sign-in is waiting for this account; start the sign-in again",
      );
    }

    if (session.phase === "submitting") {
      throw new AgyLoginError("busy", "this account's sign-in code is already being checked");
    }

    const line = loginInputLine(input, session.state);
    session.phase = "submitting";

    session.child.stdin?.write(`${line}\n`);

    const timeoutMs = this.deps.exchangeTimeoutMs ?? AGY_LOGIN_EXCHANGE_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;

    const code = await Promise.race([
      session.exited,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);

    clearTimeout(timer);
    this.discard(tokenId, session);

    if (code === 0) {
      logger.info(`antigravity login for token ${tokenId}: ${redactedStatus(session.output())}`);

      return;
    }

    if (code === "timeout") {
      logger.warn(`antigravity login for token ${tokenId} timed out exchanging the code`);
      throw new AgyLoginError(
        "exchange_failed",
        `Google sign-in did not finish within ${Math.round(timeoutMs / 1000)}s; start again`,
      );
    }

    logger.warn(`antigravity login for token ${tokenId} failed (exit ${code ?? "signal"})`);
    throw new AgyLoginError(
      "exchange_failed",
      "Google sign-in failed: invalid or expired code; start again",
    );
  }

  cancel(tokenId: number): boolean {
    const starting = this.starting.get(tokenId);

    if (starting) {
      this.starting.delete(tokenId);
      starting.kill();
    }

    const session = this.pending.get(tokenId);

    if (session) this.discard(tokenId, session);

    return starting !== undefined || session !== undefined;
  }

  cancelAll(): void {
    for (const child of this.starting.values()) child.kill();
    this.starting.clear();

    for (const [tokenId, session] of this.pending) this.discard(tokenId, session);
  }

  has(tokenId: number): boolean {
    return this.pending.has(tokenId);
  }

  private discard(tokenId: number, session: PendingLogin): void {
    clearTimeout(session.expiryTimer);

    if (this.pending.get(tokenId) === session) this.pending.delete(tokenId);

    session.child.kill();
  }
}

export const agyLogins = new AgyLoginSessions();

/**
 * agy 출력에서 Google 로그인 URL 을 찾는다. 줄이 잘려 들어올 수 있어 줄바꿈으로 끝난 줄만 본다.
 * 대시보드가 이 URL 을 새 탭으로 열므로 `https://accounts.google.com` 이고 `state` 가 있는 것만 받는다.
 */
export function parseAgyLoginUrl(output: string): { loginUrl: string; state: string } | null {
  const lines = output.split("\n").slice(0, -1);

  for (const line of lines) {
    const candidate = line.trim().match(/https:\/\/\S+/)?.[0];

    if (!candidate) continue;

    const url = safeUrl(candidate);

    if (!url || url.protocol !== "https:" || url.hostname !== GOOGLE_AUTH_HOST) continue;

    const state = url.searchParams.get("state");

    if (state) return { loginUrl: candidate, state };
  }

  return null;
}

/**
 * 붙여넣은 값을 agy 에 쓸 한 줄로 만든다. 콜백 URL 이면 `https://antigravity.google/oauth-callback` 이고
 * code 가 있으며 state 가 발급한 URL 의 것과 같아야 한다. 아니면 공백 없는 코드 하나여야 한다.
 */
export function loginInputLine(input: string, expectedState: string): string {
  const value = input.trim();

  if (value.length === 0 || value.length > INPUT_MAX_LENGTH || /\s/.test(value)) {
    throw new AgyLoginError(
      "invalid_input",
      "paste the authorization code or the full URL of the page you landed on",
    );
  }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;

  const url = safeUrl(value);

  if (
    !url ||
    url.protocol !== "https:" ||
    url.hostname !== CALLBACK_HOST ||
    url.pathname !== CALLBACK_PATH ||
    !url.searchParams.get("code")
  ) {
    throw new AgyLoginError(
      "invalid_input",
      `the pasted URL is not the https://${CALLBACK_HOST}${CALLBACK_PATH} page with a code; paste that page's full URL or just the code`,
    );
  }

  if (url.searchParams.get("state") !== expectedState) {
    throw new AgyLoginError(
      "state_mismatch",
      "the pasted URL belongs to a different sign-in; paste the URL from the latest Google sign-in link",
    );
  }

  return value;
}

function waitForLoginUrl(
  output: () => string,
  exited: Promise<number | null>,
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ loginUrl: string; state: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", check);
      child.stderr?.off("data", check);
      fn();
    };

    const check = () => {
      const issued = parseAgyLoginUrl(output());

      if (issued) settle(() => resolve(issued));
    };

    const timer = setTimeout(() => {
      settle(() =>
        reject(
          new AgyLoginError(
            "start_failed",
            `agy did not print a Google sign-in link within ${Math.round(timeoutMs / 1000)}s`,
          ),
        ),
      );
    }, timeoutMs);

    child.once("error", (e) => settle(() => reject(startError(e))));
    child.stdout?.on("data", check);
    child.stderr?.on("data", check);
    void exited.then((code) =>
      settle(() =>
        reject(
          new AgyLoginError(
            "start_failed",
            `agy acp --login exited (code ${code ?? "signal"}) before printing a Google sign-in link`,
          ),
        ),
      ),
    );
  });
}

function startError(cause: unknown): AgyLoginError {
  const reason = isSpawnMissingError(cause)
    ? missingCliError().message
    : cause instanceof Error
      ? cause.message
      : String(cause);

  return new AgyLoginError("start_failed", `could not start agy acp --login: ${reason}`);
}

/** 마지막 상태 줄만 남기고 계정은 가린다. */
function redactedStatus(output: string): string {
  const last = output.trim().split("\n").pop()?.trim() ?? "";

  return /^Logged in as\b/.test(last) ? "Logged in as <redacted>" : "exited 0";
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
