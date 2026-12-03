/**
 * Antigravity 계정별 HOME 슬롯.
 *
 * `agy` 는 로그인을 `$HOME/.gemini` 아래에 둔다(Linux 는 파일, macOS 는 Keychain). HOME 을 계정마다
 * 나누면 한 호스트에서 여러 계정을 쓸 수 있다. 슬롯은 `QGRID_ANTIGRAVITY_HOME_DIR/<slot>` 이고, 이
 * 환경변수가 있는 호스트(릴리스 이미지)에서만 켠다. macOS 는 HOME 을 바꾸면 Keychain 로그인과 충돌할 수
 * 있어 호스트 로그인 하나(`system-keychain`)만 쓴다.
 *
 * qgrid 는 슬롯 안의 로그인 파일을 읽거나 옮기지 않는다. 경로만 `agy` 에 넘긴다.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  ANTIGRAVITY_SLOT_PATTERN,
  type AntigravityCredentials,
} from "../../../application/token/token.types";

export const ANTIGRAVITY_HOME_DIR_ENV = "QGRID_ANTIGRAVITY_HOME_DIR";

/** 슬롯 기준 디렉토리. 설정되지 않았으면 계정 추가를 지원하지 않는다. */
export function antigravityHomeBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env[ANTIGRAVITY_HOME_DIR_ENV]?.trim();

  return value ? path.resolve(value) : null;
}

export class AntigravitySlotsUnavailableError extends Error {
  constructor() {
    super(
      `antigravity accounts need ${ANTIGRAVITY_HOME_DIR_ENV} (a persistent directory for per-account agy logins)`,
    );
    this.name = "AntigravitySlotsUnavailableError";
  }
}

function slotHome(base: string, slot: string): string {
  if (!ANTIGRAVITY_SLOT_PATTERN.test(slot)) throw new Error(`invalid antigravity slot: ${slot}`);

  return path.join(base, slot);
}

/** 행의 `agy` HOME. 호스트 로그인 행은 서버 프로세스 HOME 을 쓴다. */
export function resolveAntigravityHome(
  credentials: AntigravityCredentials,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (credentials.authSource === "system-keychain") return env.HOME ?? homedir();

  const base = antigravityHomeBase(env);

  if (!base) throw new AntigravitySlotsUnavailableError();

  return slotHome(base, credentials.slot);
}

export interface AntigravitySlot {
  slot: string;
  home: string;
}

/** 새 슬롯 디렉토리를 0700 으로 만든다. */
export function createAntigravitySlot(env: NodeJS.ProcessEnv = process.env): AntigravitySlot {
  const base = antigravityHomeBase(env);

  if (!base) throw new AntigravitySlotsUnavailableError();

  const slot = randomUUID();
  const home = slotHome(base, slot);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // umask 와 무관하게 다른 사용자가 로그인 파일에 닿지 못하게 한다.
  chmodSync(home, 0o700);

  return { slot, home };
}

/** 행 삭제 시 슬롯의 로그인까지 지운다. 호스트 로그인 행은 운영자 HOME 이라 건드리지 않는다. */
export function removeAntigravitySlot(
  credentials: AntigravityCredentials,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (credentials.authSource !== "agy-home") return;

  const base = antigravityHomeBase(env);

  if (!base) return;

  rmSync(slotHome(base, credentials.slot), { recursive: true, force: true });
}
