import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  antigravityHomeBase,
  createAntigravitySlot,
  removeAntigravitySlot,
  resolveAntigravityHome,
} from "./antigravity-home";

const SLOT = "11111111-1111-4111-8111-111111111111";

describe("antigravity HOME slots", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function base(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "qgrid-agy-home-"));
    dirs.push(dir);

    return dir;
  }

  it("호스트 로그인은 서버 HOME, 슬롯은 기준 디렉토리 아래 경로로 푼다", () => {
    const env = { HOME: "/home/qgrid", QGRID_ANTIGRAVITY_HOME_DIR: "/var/lib/qgrid/agy" };
    expect(resolveAntigravityHome({ authSource: "system-keychain" }, env)).toBe("/home/qgrid");
    expect(resolveAntigravityHome({ authSource: "agy-home", slot: SLOT }, env)).toBe(
      `/var/lib/qgrid/agy/${SLOT}`,
    );
  });

  it("기준 디렉토리가 없으면 슬롯을 풀지도 만들지도 않는다", () => {
    expect(antigravityHomeBase({})).toBeNull();
    expect(() => resolveAntigravityHome({ authSource: "agy-home", slot: SLOT }, {})).toThrow(
      /QGRID_ANTIGRAVITY_HOME_DIR/,
    );
    expect(() => createAntigravitySlot({})).toThrow(/QGRID_ANTIGRAVITY_HOME_DIR/);
  });

  it("UUID 가 아닌 슬롯(경로 이탈)은 거부한다", () => {
    const env = { QGRID_ANTIGRAVITY_HOME_DIR: "/var/lib/qgrid/agy" };
    expect(() => resolveAntigravityHome({ authSource: "agy-home", slot: "../../etc" }, env)).toThrow(
      /invalid antigravity slot/,
    );
  });

  it("슬롯을 0700 으로 만들고, 행 삭제 시 슬롯만 지운다", () => {
    const env = { QGRID_ANTIGRAVITY_HOME_DIR: base() };
    const { slot, home } = createAntigravitySlot(env);
    expect(statSync(home).mode & 0o777).toBe(0o700);

    removeAntigravitySlot({ authSource: "system-keychain" }, env);
    expect(existsSync(home)).toBe(true);

    removeAntigravitySlot({ authSource: "agy-home", slot }, env);
    expect(existsSync(home)).toBe(false);
  });
});
