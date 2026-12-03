import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgyLoginError, AgyLoginSessions, parseAgyLoginUrl } from "./agy-login";

const STATE = "st4te-abc";
const LOGIN_URL = `https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=${STATE}&code_challenge=c`;
const PROMPT = `Open this link in a browser to log in with Google:\n${LOGIN_URL}\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`;

function fakeAgy() {
  const stdin = new PassThrough();
  const written: string[] = [];
  stdin.on("data", (d: Buffer) => written.push(d.toString()));
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      child.emit("close", null);
      return true;
    }),
  });
  return { child, written, exit: (code: number) => child.emit("close", code) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function expectLoginError(promise: Promise<unknown>, kind: AgyLoginError["kind"]) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AgyLoginError);
  expect((error as AgyLoginError).kind).toBe(kind);
}

describe("AgyLoginSessions", () => {
  let cwd: string;
  let agys: ReturnType<typeof fakeAgy>[];
  let spawn: ReturnType<typeof vi.fn>;

  const sessions = (overrides: ConstructorParameters<typeof AgyLoginSessions>[0] = {}) =>
    new AgyLoginSessions({
      spawn: spawn as never,
      env: { PATH: "/usr/bin", HOME: "/home/op", GEMINI_API_KEY: "leak" },
      cwd,
      now: () => 1_000,
      ...overrides,
    });

  /** start 를 부르고 agy 가 로그인 안내를 찍게 한다. */
  async function started(logins: AgyLoginSessions, tokenId = 12) {
    const pending = logins.start(tokenId, "/slots/a");
    agys.at(-1)!.child.stdout.write(PROMPT);
    return pending;
  }

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "qgrid-agy-login-"));
    agys = [];
    spawn = vi.fn(() => {
      const agy = fakeAgy();
      agys.push(agy);
      return agy.child;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("슬롯 HOME 으로 agy acp --login 을 띄우고 출력의 Google 로그인 URL 과 만료 시각을 돌려준다", async () => {
    const logins = sessions();
    const pending = logins.start(12, "/slots/a");
    // URL 줄이 두 조각으로 나뉘어 들어와도 줄 끝까지 기다렸다 읽는다.
    agys[0]!.child.stdout.write(PROMPT.slice(0, 80));
    await flush();
    agys[0]!.child.stdout.write(PROMPT.slice(80));

    await expect(pending).resolves.toEqual({ loginUrl: LOGIN_URL, expiresAt: 1_000 + 10 * 60_000 });
    expect(spawn).toHaveBeenCalledWith("agy", ["acp", "--login"], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
      env: { PATH: "/usr/bin", HOME: "/slots/a" },
    });
    expect(agys[0]!.child.kill).not.toHaveBeenCalled();
  });

  it("20초 안에 로그인 URL 이 없으면 프로세스를 죽이고 시작 오류", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = sessions().start(12, "/slots/a");
    const outcome = expectLoginError(pending, "start_failed");
    await vi.advanceTimersByTimeAsync(20_000);
    await outcome;
    expect(agys[0]!.child.kill).toHaveBeenCalled();
  });

  it("URL 을 찍기 전에 끝나면 시작 오류", async () => {
    const pending = sessions().start(12, "/slots/a");
    agys[0]!.exit(1);
    await expectLoginError(pending, "start_failed");
  });

  it("같은 토큰으로 다시 시작하면 이전 프로세스를 죽이고 새 세션에만 코드를 쓴다", async () => {
    const logins = sessions();
    await started(logins);
    await started(logins);
    expect(agys[0]!.child.kill).toHaveBeenCalled();

    const done = logins.complete(12, "4/code");
    await flush();
    agys[1]!.exit(0);
    await expect(done).resolves.toBeUndefined();
    expect(agys[0]!.written).toEqual([]);
    expect(agys[1]!.written).toEqual(["4/code\n"]);
  });

  it("10분이 지나면 대기 프로세스를 죽이고 제출은 다시 시작하라는 오류", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logins = sessions();
    await started(logins);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(agys[0]!.child.kill).toHaveBeenCalled();
    await expectLoginError(logins.complete(12, "4/code"), "not_started");
  });

  it("콜백 URL 의 state 가 다르면 agy 에 쓰지 않고 거부하며 세션은 남는다", async () => {
    const logins = sessions();
    await started(logins);
    await expectLoginError(
      logins.complete(12, "https://antigravity.google/oauth-callback?code=4/c&state=other"),
      "state_mismatch",
    );
    await expectLoginError(
      logins.complete(12, `https://evil.example/oauth-callback?code=4/c&state=${STATE}`),
      "invalid_input",
    );
    await flush();
    expect(agys[0]!.written).toEqual([]);
    expect(agys[0]!.child.kill).not.toHaveBeenCalled();

    const callback = `https://antigravity.google/oauth-callback?code=4/c&state=${STATE}`;
    const done = logins.complete(12, `  ${callback}  `);
    await flush();
    agys[0]!.exit(0);
    await expect(done).resolves.toBeUndefined();
    expect(agys[0]!.written).toEqual([`${callback}\n`]);
  });

  it("교환이 실패(exit 1)하면 세션을 버리고 다시 시작하라는 오류", async () => {
    const logins = sessions();
    await started(logins);
    const done = logins.complete(12, "bogus");
    agys[0]!.child.stdout.write(
      "couldn't log in: token exchange failed: oauth2: \"invalid_grant\" \"Bad Request\"\n",
    );
    await flush();
    agys[0]!.exit(1);
    await expectLoginError(done, "exchange_failed");
    await expectLoginError(logins.complete(12, "4/code"), "not_started");
  });

  it("교환이 60초 안에 끝나지 않으면 프로세스를 죽이고 오류", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logins = sessions();
    await started(logins);
    const done = expectLoginError(logins.complete(12, "4/code"), "exchange_failed");
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(agys[0]!.child.kill).toHaveBeenCalled();
  });

  it("공백이 섞인 값과 진행 중인 제출은 쓰지 않고 거부한다", async () => {
    const logins = sessions();
    await started(logins);
    await expectLoginError(logins.complete(12, "4/a\n4/b"), "invalid_input");
    const done = logins.complete(12, "4/code");
    await expectLoginError(logins.complete(12, "4/again"), "busy");
    await flush();
    agys[0]!.exit(0);
    await done;
    expect(agys[0]!.written).toEqual(["4/code\n"]);
  });

  it("cancelAll 은 대기 중인 모든 로그인을 죽인다", async () => {
    const logins = sessions();
    await started(logins, 12);
    await started(logins, 13);
    logins.cancelAll();
    expect(agys.every((agy) => agy.child.kill.mock.calls.length > 0)).toBe(true);
    await expectLoginError(logins.complete(13, "4/code"), "not_started");
  });
});

describe("parseAgyLoginUrl", () => {
  it("accounts.google.com 의 state 가 있는 URL 만 받는다", () => {
    expect(parseAgyLoginUrl(PROMPT)).toEqual({ loginUrl: LOGIN_URL, state: STATE });
    expect(parseAgyLoginUrl("https://evil.example/auth?state=x\n")).toBeNull();
    expect(parseAgyLoginUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=x\n")).toBeNull();
  });
});
