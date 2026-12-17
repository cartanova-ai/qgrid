/**
 * agy-housekeeping — 계정 슬롯 HOME 에 쌓이는 agy 대화 기록과 로그 파일을 정리한다.
 *
 *  - ACP 세션마다 `<HOME>/.gemini/antigravity-cli/conversations/<id>.db` 가 남고 `session/close` 는 지우지
 *    않는다. 공식 정리 명령 `agy conversations clean` 에 맡긴다. 나이는 마지막 수정 시각 기준이다(측정 1.5.22).
 *  - `/usage` 프로브(`agy -p`)와 ACP 프로세스는 실행마다 `log/` 에 `cli-*.log`·`acp-*.log` 를 새로 쓴다. 이름과
 *    mtime 만 보고 지우며 내용은 읽지 않는다.
 *  - 호스트 로그인 행(`system-keychain`)의 HOME 은 운영자 자신의 HOME 이다. `agy conversations clean` 에는
 *    워크스페이스 필터가 없어 운영자의 개인 대화까지 지우므로 건드리지 않는다.
 */
import { execFile as nodeExecFile } from "node:child_process";
import { lstat, readdir, readlink, unlink } from "node:fs/promises";
import path from "node:path";

import { getLogger } from "@logtape/logtape";

import { type AntigravityCredentials } from "../../../application/token/token.types";
import { agyChildEnv, ensureAntigravityCwdAsync } from "./agy-cli";
import { ANTIGRAVITY_AGY_COMMAND } from "./antigravity-constants";
import { resolveAntigravityHome } from "./antigravity-home";

const logger = getLogger(["qgrid", "antigravity-housekeeping"]);

/**
 * 나이는 `.db` mtime 이고, 측정상 첫 턴 뒤로는 바뀌지 않으며 열린 세션도 idle 로 잡힌다. 그래서 고정 세션은
 * 연 지 45분이면 닫는다(agy-session-pin.ts PINNED_MAX_AGE_MS). 한 턴은 길어야 30분이라 1시간이면 쓰는 중인
 * 대화에 닿지 않는다.
 */
export const AGY_CONVERSATION_MAX_AGE = "1h";
export const AGY_LOG_MAX_AGE_MS = 24 * 60 * 60_000;

const AGY_LOG_FILE_RE = /^(?:cli|acp)-.+\.log$/;
const CLEAN_TIMEOUT_MS = 60_000;

export interface AgyHousekeepingDeps {
  execFile?: typeof nodeExecFile;
  env?: NodeJS.ProcessEnv;
  command?: string;
  cwd?: string;
  now?: number;
}

/**
 * 계정 슬롯 HOME 하나를 정리한다. 실패는 기록만 하고 던지지 않는다.
 * @returns 지운 로그 파일 이름. 호스트 로그인 행이라 건너뛰면 null.
 */
export async function housekeepAgyAccount(
  credentials: AntigravityCredentials,
  deps: AgyHousekeepingDeps = {},
): Promise<Array<string> | null> {
  if (credentials.authSource !== "agy-home") return null;

  const env = deps.env ?? process.env;
  let home: string;

  try {
    home = resolveAntigravityHome(credentials, env);
  } catch (cause: unknown) {
    logger.warn(`skipping agy housekeeping: ${errorMessage(cause)}`);

    return null;
  }

  await cleanConversations(home, env, deps);

  return pruneLogs(path.join(home, ".gemini", "antigravity-cli"), deps.now ?? Date.now());
}

async function cleanConversations(
  home: string,
  env: NodeJS.ProcessEnv,
  deps: AgyHousekeepingDeps,
): Promise<void> {
  const execFile = deps.execFile ?? nodeExecFile;
  let cwd: string;

  try {
    cwd = await ensureAntigravityCwdAsync(deps.cwd);
  } catch (cause: unknown) {
    logger.warn(`agy conversations clean failed for ${home}: ${errorMessage(cause)}`);

    return;
  }

  return new Promise((resolve) => {
    try {
      execFile(
        deps.command ?? ANTIGRAVITY_AGY_COMMAND,
        ["conversations", "clean", "--older-than", AGY_CONVERSATION_MAX_AGE, "--yes"],
        {
          cwd,
          env: agyChildEnv(env, home),
          timeout: CLEAN_TIMEOUT_MS,
          encoding: "utf8",
        },
        (error, stdout) => {
          if (error) {
            logger.warn(`agy conversations clean failed for ${home}: ${error.message}`);
          } else {
            const deleted = String(stdout).match(/^Deleted .+$/m)?.[0];

            if (deleted) logger.info(`agy conversations clean (${home}): ${deleted}`);
          }

          resolve();
        },
      );
    } catch (cause: unknown) {
      logger.warn(`agy conversations clean failed for ${home}: ${errorMessage(cause)}`);
      resolve();
    }
  });
}

/** `cli.log` 심볼릭 링크가 가리키는 최신 로그는 agy 가 쓰고 있을 수 있어 남긴다. */
async function pruneLogs(cliDir: string, now: number): Promise<Array<string>> {
  const logDir = path.join(cliDir, "log");
  let current: string | undefined;

  try {
    current = path.resolve(cliDir, await readlink(path.join(cliDir, "cli.log")));
  } catch {
    // 링크가 없으면 지킬 파일도 없다.
  }

  let entries: Array<string>;

  try {
    entries = await readdir(logDir);
  } catch {
    return [];
  }

  const removed: Array<string> = [];

  for (const entry of entries) {
    if (!AGY_LOG_FILE_RE.test(entry)) continue;

    const file = path.join(logDir, entry);

    if (file === current) continue;

    try {
      const stat = await lstat(file);

      if (!stat.isFile() || now - stat.mtimeMs < AGY_LOG_MAX_AGE_MS) continue;
      await unlink(file);
      removed.push(entry);
    } catch (cause: unknown) {
      logger.debug(`could not remove agy log ${file}: ${errorMessage(cause)}`);
    }
  }

  if (removed.length > 0) logger.info(`removed ${removed.length} agy log file(s) under ${logDir}`);

  return removed;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
