import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("commander", () => ({
  Command: class {
    name() {
      return this;
    }
    version() {
      return this;
    }
    description() {
      return this;
    }
    option() {
      return this;
    }
    action() {
      return this;
    }
    parse() {}
  },
}));

const {
  fetchLatestPackageVersion,
  findMissingRuntimeCliDependenciesAsync,
  isPortInUse,
  resolvePackageRegistry,
  warnMissingRuntimeCliDependencies,
} = await import("./cli");
const execFileMock = vi.mocked(execFile);
const execFileSyncMock = vi.mocked(execFileSync);

describe("runtime CLI dependency check", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    execFileSyncMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("claude·agy가 있으면 버전만 확인하고 설치·업데이트하지 않는다", () => {
    execFileSyncMock.mockReturnValue("1.2.3 (Claude Code)\n" as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    warnMissingRuntimeCliDependencies();

    const invocations = execFileSyncMock.mock.calls.map(([command, args]) =>
      [command, ...(args ?? [])].join(" "),
    );
    expect(invocations).toEqual(["claude --version", "agy --version"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("claude·agy가 없으면 설치하지 않고 경고만 한다", () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    warnMissingRuntimeCliDependencies();

    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.join("\n")).toContain("claude CLI not found");
    expect(warn.mock.calls.join("\n")).toContain("agy CLI not found");
  });

  it("병렬 비동기 검사에서도 누락된 런타임 CLI만 수집한다", async () => {
    execFileMock.mockImplementation(((
      command: string,
      _args: readonly string[],
      _options: object,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === "claude") {
        callback(null, "1.2.3 (Claude Code)\n", "");
      } else {
        callback(new Error("ENOENT"), "", "");
      }
    }) as never);

    const missing = await findMissingRuntimeCliDependenciesAsync();

    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(missing.map((dep) => dep.command)).toEqual(["agy"]);
  });
});

describe("fetchLatestPackageVersion", () => {
  it("npm 레지스트리 latest 엔드포인트에서 버전을 읽는다", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ version: "3.5.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const version = await fetchLatestPackageVersion(
      "@cartanova/qgrid-cli",
      "https://registry.npmjs.org/",
      fetchMock as unknown as typeof fetch,
    );

    expect(version).toBe("3.5.0");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://registry.npmjs.org/@cartanova/qgrid-cli/latest",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("HTTP 오류면 예외를 던진다", async () => {
    const fetchMock = vi.fn(async () => new Response("error", { status: 503 }));

    await expect(
      fetchLatestPackageVersion(
        "@cartanova/qgrid-cli",
        "https://registry.npmjs.org",
        fetchMock as unknown as typeof fetch,
      ),
    ).rejects.toThrow("HTTP 503");
  });
});

describe("isPortInUse", () => {
  it("사용 중인 포트와 비어 있는 포트를 구분한다", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || typeof address === "string") {
      server.close();
      throw new Error("expected numeric port");
    }

    try {
      expect(await isPortInUse(address.port, "127.0.0.1")).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(await isPortInUse(address.port, "127.0.0.1")).toBe(false);
  });

  it("HOST가 비어 있어도 localhost에 이미 떠 있는 서버 포트를 감지한다", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    const address = server.address();

    if (!address || typeof address === "string") {
      server.close();
      throw new Error("expected numeric port");
    }

    try {
      expect(await isPortInUse(address.port)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(await isPortInUse(address.port)).toBe(false);
  });

  it("HOST가 비어 있어도 ::1 전용 리스너 포트를 감지한다", async () => {
    const server = createServer();
    let listening = false;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "::1", () => {
          listening = true;
          resolve();
        });
      });
    } catch {
      server.close();
      return;
    }

    const address = server.address();
    if (!listening || !address || typeof address === "string") {
      server.close();
      return;
    }

    try {
      expect(await isPortInUse(address.port)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(await isPortInUse(address.port)).toBe(false);
  });
});

describe("resolvePackageRegistry", () => {
  it("대문자 NPM_CONFIG_REGISTRY와 .npmrc scoped 레지스트리·인증 설정을 반영한다", () => {
    const dir = mkdtempSync(join(tmpdir(), "qgrid-cli-npmrc-"));
    try {
      const homeDir = join(dir, "home");
      const cwd = join(dir, "project");
      writeFileSync(
        join(dir, "user.npmrc"),
        "@cartanova:registry=https://${REGISTRY_HOST}/npm/team/\n//registry.example.com/:_authToken=secret\n",
      );
      writeFileSync(
        join(dir, "basic-auth.npmrc"),
        "registry=https://basic.example.com/npm/\n//basic.example.com/:username=bot\n//basic.example.com/:_password=abc\n",
      );
      const customHome = mkdtempSync(join(dir, "custom-home-"));
      writeFileSync(join(customHome, ".npmrc"), "registry=https://should-not-merge.example\n");
      const emptyUserRc = join(dir, "empty.npmrc");
      writeFileSync(emptyUserRc, "");

      expect(
        resolvePackageRegistry(
          "@cartanova/qgrid-cli",
          { NPM_CONFIG_REGISTRY: "https://mirror.example" },
          { cwd, homeDir },
        ),
      ).toEqual({ registry: "https://mirror.example", hasAuth: false });

      expect(
        resolvePackageRegistry(
          "@cartanova/qgrid-cli",
          {
            NPM_CONFIG_USERCONFIG: join(dir, "user.npmrc"),
            REGISTRY_HOST: "registry.example.com",
          },
          { cwd, homeDir },
        ),
      ).toEqual({ registry: "https://registry.example.com/npm/team/", hasAuth: true });

      expect(
        resolvePackageRegistry(
          "@cartanova/qgrid-cli",
          { NPM_CONFIG_USERCONFIG: join(dir, "basic-auth.npmrc") },
          { cwd, homeDir },
        ),
      ).toEqual({ registry: "https://basic.example.com/npm/", hasAuth: true });

      // Explicit NPM_CONFIG_USERCONFIG replaces ~/.npmrc instead of merging it underneath.
      expect(
        resolvePackageRegistry(
          "@cartanova/qgrid-cli",
          { NPM_CONFIG_USERCONFIG: emptyUserRc },
          { cwd, homeDir: customHome },
        ),
      ).toEqual({ registry: "https://registry.npmjs.org", hasAuth: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
