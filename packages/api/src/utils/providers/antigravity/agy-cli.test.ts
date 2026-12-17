import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AGY_AUTH_REQUIRED_MARKER,
  AgyCliUnavailableError,
  agyChildEnv,
  agyCliCheckToError,
  AntigravityAuthRequiredError,
  checkAgyCli,
  checkAgySettings,
  compareVersions,
  geminiQuotaBuckets,
  isAgyVersionSupported,
  parseAgyUsageOutput,
  parseAgyVersion,
  probeAgyUsage,
  utilizationPctFromBucket,
} from "./agy-cli";
import { ANTIGRAVITY_MIN_AGY_VERSION } from "./antigravity-constants";

const fixture = (name: string) => readFileSync(path.join(__dirname, "__fixtures__", name), "utf8");
// 실제 운영자 HOME 의 settings.json 을 읽지 않도록 모든 checkAgyCli 호출에 없는 경로를 준다.
const NO_SETTINGS = path.join(__dirname, "__fixtures__", "no-such-settings.json");
const versionExec = (stdout: string) =>
  vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: Function) => cb(null, stdout));

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  return child;
}

describe("agyChildEnv (자식 환경 화이트리스트)", () => {
  it("PATH/HOME/TMPDIR 과 Linux Secret Service 전송 변수만 넘기고 provider 인증 env 는 버린다", () => {
    const env = agyChildEnv({
      PATH: "/usr/bin",
      HOME: "/Users/op",
      TMPDIR: "/tmp",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      GEMINI_API_KEY: "leak",
      GOOGLE_GEMINI_BASE_URL: "https://x",
      GOOGLE_APPLICATION_CREDENTIALS: "/adc.json",
      ANTHROPIC_API_KEY: "leak",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/op",
      TMPDIR: "/tmp",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
  });
});

describe("checkAgySettings (전역 settings.json 게이트)", () => {
  it("파일 없음/무해한 값은 통과", () => {
    expect(checkAgySettings(null)).toEqual({ unsafe: [], warnings: [] });
    expect(
      checkAgySettings({ trustedWorkspaces: ["/x"], toolPermission: "request-review", useG1Credits: false }),
    ).toEqual({ unsafe: [], warnings: [] });
  });

  it("useG1Credits: true 와 request-review 가 아닌 toolPermission 은 unsafe", () => {
    const check = checkAgySettings({ useG1Credits: true, toolPermission: "auto-approve" });
    expect(check.unsafe).toHaveLength(2);
    expect(check.unsafe[0]).toMatch(/useG1Credits is true/);
    expect(check.unsafe[1]).toMatch(/toolPermission is "auto-approve"; qgrid requires "request-review"/);
    expect(check.warnings).toEqual([]);
  });

  it("permissions.allow 규칙은 차단하지 않고 경고만 남긴다", () => {
    expect(checkAgySettings({ permissions: { allow: ["run_command:git status"] } })).toEqual({
      unsafe: [],
      warnings: [expect.stringMatching(/permissions\.allow has 1 rule\(s\)/)],
    });
    expect(checkAgySettings({ permissions: { allow: [] } }).warnings).toEqual([]);
  });
});

describe("버전 확인", () => {
  it("parseAgyVersion 은 `agy --version` 출력의 semver 만 뽑는다", () => {
    expect(parseAgyVersion("1.1.23\n")).toBe("1.1.23");
    expect(parseAgyVersion("agy version 1.0.3")).toBe("1.0.3");
    expect(parseAgyVersion("")).toBeNull();
    expect(parseAgyVersion(null)).toBeNull();
  });

  it("compareVersions / isAgyVersionSupported 는 숫자 단위로 비교한다", () => {
    expect(compareVersions("1.1.23", "1.1.23")).toBe(0);
    expect(compareVersions("1.0.3", "1.1.23")).toBe(-1);
    expect(compareVersions("1.2.0", "1.1.23")).toBe(1);
    expect(isAgyVersionSupported("1.5.9")).toBe(false);
    expect(isAgyVersionSupported("1.5.10")).toBe(true);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(isAgyVersionSupported("1.0.3")).toBe(false);
    expect(isAgyVersionSupported(ANTIGRAVITY_MIN_AGY_VERSION)).toBe(true);
  });

  it("checkAgyCli: ok / outdated / missing 을 구분한다", async () => {
    await expect(
      checkAgyCli({ execFile: versionExec("1.5.10\n") as never, settingsPath: NO_SETTINGS }),
    ).resolves.toEqual({ kind: "ok", version: "1.5.10", settingsWarnings: [] });

    await expect(
      checkAgyCli({ execFile: versionExec("1.0.3\n") as never, settingsPath: NO_SETTINGS }),
    ).resolves.toEqual({
      kind: "outdated",
      version: "1.0.3",
      minVersion: ANTIGRAVITY_MIN_AGY_VERSION,
    });

    const missing = vi.fn((_c: string, _a: string[], _o: unknown, cb: Function) =>
      cb(Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" })),
    );
    await expect(
      checkAgyCli({ execFile: missing as never, settingsPath: NO_SETTINGS }),
    ).resolves.toMatchObject({ kind: "missing" });
  });

  it("checkAgyCli: 호스트 `agy --version` 결과를 HOME 간 공유 캐시·single-flight 하고 실패는 재시도한다", async () => {
    let calls = 0;
    const sharedExec = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
      calls++;
      setImmediate(() => cb(null, "1.5.22\n"));
    });

    const [a, b] = await Promise.all([
      checkAgyCli({ execFile: sharedExec as never, home: "/tmp/home-a", settingsPath: NO_SETTINGS }),
      checkAgyCli({ execFile: sharedExec as never, home: "/tmp/home-b", settingsPath: NO_SETTINGS }),
    ]);
    const c = await checkAgyCli({
      execFile: sharedExec as never,
      home: "/tmp/home-c",
      settingsPath: NO_SETTINGS,
    });
    expect([a, b, c]).toEqual([
      { kind: "ok", version: "1.5.22", settingsWarnings: [] },
      { kind: "ok", version: "1.5.22", settingsWarnings: [] },
      { kind: "ok", version: "1.5.22", settingsWarnings: [] },
    ]);
    expect(calls).toBe(1);

    let flakyCalls = 0;
    const flakyExec = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
      flakyCalls++;
      if (flakyCalls === 1) cb(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      else cb(null, "1.5.22\n");
    });
    await expect(
      checkAgyCli({ execFile: flakyExec as never, settingsPath: NO_SETTINGS }),
    ).resolves.toMatchObject({ kind: "missing" });
    await expect(
      checkAgyCli({ execFile: flakyExec as never, settingsPath: NO_SETTINGS }),
    ).resolves.toMatchObject({ kind: "ok", version: "1.5.22" });
    expect(flakyCalls).toBe(2);
  });

  describe("checkAgyCli settings 게이트(임시 settings.json)", () => {
    let dir: string;
    const write = (content: string) => {
      dir = mkdtempSync(path.join(tmpdir(), "qgrid-agy-settings-"));
      const file = path.join(dir, "settings.json");
      writeFileSync(file, content);
      return file;
    };
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("useG1Credits: true 면 버전이 맞아도 unsafe_settings", async () => {
      const settingsPath = write(JSON.stringify({ useG1Credits: true }));
      await expect(
        checkAgyCli({ execFile: versionExec("1.5.22") as never, settingsPath }),
      ).resolves.toEqual({
        kind: "unsafe_settings",
        version: "1.5.22",
        reasons: [expect.stringMatching(/useG1Credits is true/)],
      });
    });

    it("permissions.allow 는 ok 에 경고로 실린다", async () => {
      const settingsPath = write(JSON.stringify({ permissions: { allow: ["a", "b"] } }));
      await expect(
        checkAgyCli({ execFile: versionExec("1.5.22") as never, settingsPath }),
      ).resolves.toEqual({
        kind: "ok",
        version: "1.5.22",
        settingsWarnings: [expect.stringMatching(/permissions\.allow has 2 rule\(s\)/)],
      });
    });

    it("깨진 JSON 은 검증 불가라 unsafe_settings", async () => {
      const settingsPath = write("{ not json");
      await expect(
        checkAgyCli({ execFile: versionExec("1.5.22") as never, settingsPath }),
      ).resolves.toMatchObject({
        kind: "unsafe_settings",
        reasons: [expect.stringMatching(/could not be parsed/)],
      });
    });
  });

  it("agyCliCheckToError 는 설치·업데이트·설정 안내가 든 구분된 오류를 만든다", () => {
    expect(agyCliCheckToError({ kind: "ok", version: "1.5.22", settingsWarnings: [] })).toBeNull();
    const unsafe = agyCliCheckToError({
      kind: "unsafe_settings",
      version: "1.5.22",
      reasons: ["useG1Credits is true", 'toolPermission is "auto"'],
    });
    expect(unsafe?.kind).toBe("unsafe_settings");
    expect(unsafe?.message).toBe(
      '~/.gemini/antigravity-cli/settings.json is unsafe for qgrid: useG1Credits is true; toolPermission is "auto"',
    );
    const missing = agyCliCheckToError({ kind: "missing", reason: "x" });
    expect(missing).toBeInstanceOf(AgyCliUnavailableError);
    expect(missing?.kind).toBe("missing");
    expect(missing?.message).toContain("antigravity.google/docs/cli");
    const outdated = agyCliCheckToError({ kind: "outdated", version: "1.0.3", minVersion: "1.5.8" });
    expect(outdated?.kind).toBe("outdated");
    expect(outdated?.message).toContain("agy update");
    expect(outdated?.message).toContain("1.0.3");
  });
});

describe("parseAgyUsageOutput (/usage JSON, fixture 기반)", () => {
  it("weekly 버킷 그룹을 해석하고 Gemini 버킷을 고른다", () => {
    const snapshot = parseAgyUsageOutput(fixture("usage.json"));
    expect(snapshot.groups.map((g) => g.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
    const [bucket, ...rest] = geminiQuotaBuckets(snapshot);
    expect(rest).toEqual([]);
    expect(bucket).toEqual({
      id: "gemini-weekly",
      name: "Weekly Limit Remaining",
      window: "weekly",
      remainingFraction: 1,
      resetTime: "2026-09-08T08:58:43Z",
    });
    expect(utilizationPctFromBucket(bucket!)).toBe(0);
  });

  it("Pro 계정의 weekly 와 5h Gemini 버킷을 둘 다 돌려준다", () => {
    const snapshot = parseAgyUsageOutput(fixture("usage-5h.json"));
    expect(
      geminiQuotaBuckets(snapshot).map((b) => [b.id, b.window, utilizationPctFromBucket(b), b.resetTime]),
    ).toEqual([
      ["gemini-weekly", "weekly", 38.2, "2026-12-13T05:24:19Z"],
      ["gemini-5h", "5h", 69.2, "2026-12-09T05:59:27Z"],
    ]);
  });

  it("remaining_fraction 을 사용률 % 로 바꾼다(소수 첫째 자리)", () => {
    expect(
      utilizationPctFromBucket({
        id: "gemini-weekly",
        name: "",
        window: "weekly",
        remainingFraction: 0.97,
        resetTime: null,
      }),
    ).toBe(3);
    expect(
      utilizationPctFromBucket({
        id: "gemini-weekly",
        name: "",
        window: "weekly",
        remainingFraction: 0.1234,
        resetTime: null,
      }),
    ).toBe(87.7);
  });

  it("gemini- id 버킷이 없으면 Gemini 그룹의 버킷으로 폴백한다", () => {
    const snapshot = {
      groups: [
        {
          name: "Gemini Models",
          description: null,
          buckets: [
            { id: "other", name: "", window: "weekly", remainingFraction: 0.5, resetTime: null },
          ],
        },
      ],
    };
    expect(geminiQuotaBuckets(snapshot).map((b) => b.remainingFraction)).toEqual([0.5]);
    expect(geminiQuotaBuckets({ groups: [] })).toEqual([]);
  });

  it("ERROR status / 비 JSON / 인증 요구 출력은 각각 구분된 오류다", () => {
    expect(() => parseAgyUsageOutput(fixture("result-unknown-model.json"))).toThrow(
      /agy \/usage failed: invalid model selection/,
    );
    expect(() => parseAgyUsageOutput("not json")).toThrow(/non-JSON/);
    expect(() =>
      parseAgyUsageOutput(`${AGY_AUTH_REQUIRED_MARKER}. Please visit the URL to log in:`),
    ).toThrow(AntigravityAuthRequiredError);
    expect(() => parseAgyUsageOutput('{"status":"SUCCESS","command":{"name":"help"}}')).toThrow(
      /no usage groups/,
    );
  });

  it("이름 없는 그룹·객체가 아닌 버킷은 건너뛰고, remaining_fraction 이 없는 버킷은 거부한다", () => {
    const payload = (buckets: unknown[]) =>
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: { groups: [{ description: "no name", buckets: [] }, { name: "Gemini Models", buckets }] },
        },
      });
    expect(parseAgyUsageOutput(payload(["x", { id: "gemini-weekly", remaining_fraction: 0.5 }]))).toEqual({
      groups: [
        {
          name: "Gemini Models",
          description: null,
          buckets: [{ id: "gemini-weekly", name: "", window: "", remainingFraction: 0.5, resetTime: null }],
        },
      ],
    });
    expect(() => parseAgyUsageOutput(payload([{ id: "gemini-weekly" }]))).toThrow(
      "agy /usage bucket gemini-weekly has no remaining_fraction",
    );
  });
});

describe("probeAgyUsage (읽기 전용 프로브)", () => {
  it("spawn 인자·격리 cwd·환경을 고정하고 stdout JSON 을 해석한다", async () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    const promise = probeAgyUsage({
      spawn: spawn as never,
      cwd: path.join(__dirname, "__fixtures__"),
      env: { PATH: "/usr/bin", HOME: "/Users/op" },
    });
    expect(spawn).toHaveBeenCalledWith(
      "agy",
      ["-p", "/usage", "--output-format", "json", "--print-timeout", "30s"],
      expect.objectContaining({
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: "/usr/bin", HOME: "/Users/op" },
      }),
    );
    child.stdout.write(fixture("usage.json"));
    child.emit("close", 0);
    const snapshot = await promise;
    expect(geminiQuotaBuckets(snapshot).map((b) => b.id)).toEqual(["gemini-weekly"]);
  });

  it("인증 요구 안내가 보이면 자식을 죽이고 재로그인 오류로 실패한다(대기하지 않음)", async () => {
    const child = fakeChild();
    const promise = probeAgyUsage({
      spawn: (() => child) as never,
      cwd: path.join(__dirname, "__fixtures__"),
    });
    child.stdout.write(`${AGY_AUTH_REQUIRED_MARKER}. Please visit the URL to log in:\n  https://accounts.google.com/...\n`);
    await expect(promise).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
    expect(child.kill).toHaveBeenCalled();
  });

  it("바이너리가 없으면(ENOENT) missing CLI 오류로 실패한다", async () => {
    const child = fakeChild();
    const promise = probeAgyUsage({
      spawn: (() => child) as never,
      cwd: path.join(__dirname, "__fixtures__"),
    });
    child.emit("error", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(AgyCliUnavailableError);
    expect(error.kind).toBe("missing");
  });

  it("result 없이 닫히면 stderr 를 실어 실패한다", async () => {
    const child = fakeChild();
    const promise = probeAgyUsage({
      spawn: (() => child) as never,
      cwd: path.join(__dirname, "__fixtures__"),
    });
    child.stderr.write("boom");
    child.emit("close", 1);
    await expect(promise).rejects.toThrow(/non-JSON output — stderr: boom/);
  });
});
