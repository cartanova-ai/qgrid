import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGY_LOG_MAX_AGE_MS, housekeepAgyAccount } from "./agy-housekeeping";

const SLOT = "11111111-1111-4111-8111-111111111111";

let root: string;
let env: NodeJS.ProcessEnv;

/** `<home>/.gemini/antigravity-cli/log/` 에 로그를 만들고 `cli.log` 를 `current` 로 잇는다. */
function seedLogs(home: string, files: Record<string, number>, current: string): string {
  const cliDir = path.join(home, ".gemini", "antigravity-cli");
  const logDir = path.join(cliDir, "log");
  mkdirSync(logDir, { recursive: true });

  for (const [name, ageMs] of Object.entries(files)) {
    const file = path.join(logDir, name);
    writeFileSync(file, "x");
    const at = (Date.now() - ageMs) / 1000;
    utimesSync(file, at, at);
  }

  symlinkSync(path.join("log", current), path.join(cliDir, "cli.log"));

  return logDir;
}

function cleanSucceeds() {
  return vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) =>
    cb(null, "Deleted 2 conversation(s), reclaimed 900.0 KB.\n"),
  );
}

const old = AGY_LOG_MAX_AGE_MS + 60_000;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "qgrid-agy-housekeeping-"));
  env = {
    PATH: "/usr/bin",
    HOME: path.join(root, "operator"),
    QGRID_ANTIGRAVITY_HOME_DIR: path.join(root, "slots"),
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("housekeepAgyAccount", () => {
  it("계정 슬롯 HOME 의 오래된 대화를 agy 로 지우고, 하루 지난 cli/acp 로그만 지운다(cli.log 대상은 남긴다)", async () => {
    const home = path.join(root, "slots", SLOT);
    const logDir = seedLogs(
      home,
      {
        "cli-20261201_100000.log": old,
        "acp-server-20261201_100000-42.log": old,
        "acp-front-20261201_100000-43.log": old,
        "cli-20261201_110000.log": old,
        "cli-20261203_130000.log": 60_000,
        "notes.txt": old,
      },
      "cli-20261201_110000.log",
    );
    const execFile = cleanSucceeds();

    const removed = await housekeepAgyAccount(
      { authSource: "agy-home", slot: SLOT },
      // SAFETY: the fake implements the callback form of execFile that agy-housekeeping calls.
      { execFile: execFile as never, env, cwd: root },
    );

    expect(execFile).toHaveBeenCalledWith(
      "agy",
      ["conversations", "clean", "--older-than", "1h", "--yes"],
      expect.objectContaining({ env: { PATH: "/usr/bin", HOME: home } }),
      expect.any(Function),
    );
    expect(removed?.toSorted()).toEqual([
      "acp-front-20261201_100000-43.log",
      "acp-server-20261201_100000-42.log",
      "cli-20261201_100000.log",
    ]);
    expect(readdirSync(logDir).toSorted()).toEqual([
      "cli-20261201_110000.log",
      "cli-20261203_130000.log",
      "notes.txt",
    ]);
  });

  it("호스트 로그인 행은 운영자 HOME 이라 agy 를 부르지 않고 파일도 건드리지 않는다", async () => {
    const logDir = seedLogs(env.HOME!, { "cli-20261201_100000.log": old }, "cli-20261201_100000.log");
    writeFileSync(path.join(logDir, "cli-20261130_100000.log"), "x");
    const at = (Date.now() - old) / 1000;
    utimesSync(path.join(logDir, "cli-20261130_100000.log"), at, at);
    const execFile = cleanSucceeds();

    // SAFETY: see above.
    await expect(
      housekeepAgyAccount({ authSource: "system-keychain" }, { execFile: execFile as never, env, cwd: root }),
    ).resolves.toBeNull();

    expect(execFile).not.toHaveBeenCalled();
    expect(readdirSync(logDir)).toHaveLength(2);
  });

  it("agy 정리가 실패해도 던지지 않고 로그 정리는 계속한다", async () => {
    const home = path.join(root, "slots", SLOT);
    seedLogs(home, { "cli-20261201_100000.log": old, "cli-20261203_130000.log": 0 }, "cli-20261203_130000.log");
    const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) =>
      cb(new Error("spawn agy ENOENT"), ""),
    );

    await expect(
      // SAFETY: see above.
      housekeepAgyAccount({ authSource: "agy-home", slot: SLOT }, { execFile: execFile as never, env, cwd: root }),
    ).resolves.toEqual(["cli-20261201_100000.log"]);
  });
});
