/**
 * Antigravity(`agy` CLI) provider 상수.
 *
 *  - 요청마다 fresh spawn. 시스템 프롬프트는 격리 cwd 의 `.agents/agents/` 에 쓰는 요청별 agent
 *    파일로 전달한다. `--agent` 는 경로가 아니라 이름만 받는다.
 *  - 구조화 출력은 `--json-schema` 대신 프롬프트 계약으로 전달한다. headless 권한 게이트
 *    (toolPermission=request-review)가 결과 전달 도구 `finish` 를 거부해 `structured_output` 이
 *    null 로 남는다.
 */
import path from "node:path";

import { BadRequestException } from "sonamu";

import { SD } from "../../../i18n/sd.generated";

export const ANTIGRAVITY_PROVIDER = "antigravity";

/** 유일한 등록 행 이름. (provider, name) unique index 가 싱글턴을 강제한다. */
export const ANTIGRAVITY_TOKEN_NAME = "antigravity/local";

/**
 * qgrid 가 매 spawn 에 넘기는 세션 `--settings` 플래그가 처음 생긴 버전. 워크스페이스 agent 와
 * `excludeDefaultComponents` 는 이보다 먼저 들어왔다.
 */
export const ANTIGRAVITY_MIN_AGY_VERSION = "1.5.8";
export const ANTIGRAVITY_AGY_COMMAND = "agy";

/** OpenAI/Anthropic 기본값과 같다. base slug 는 `--effort` 가 필수라 미지정 시 이 값을 쓴다. */
export const ANTIGRAVITY_DEFAULT_EFFORT = "low";

/**
 * qgrid 가 받는 Gemini base slug. CLI 는 `gemini-4-hydrogen-low` 같은 접미 slug 와 `--effort` 를 함께
 * 주면 conflict 오류를 내므로, effort 를 별도 옵션으로 두는 다른 경로와 맞춰 base slug + `--effort`
 * 형태만 쓴다. Antigravity 가 호스팅하는 Claude/GPT 모델은 범위 밖이다.
 */
export const ANTIGRAVITY_SUPPORTED_MODELS = ["gemini-4-hydrogen"] as const;

export type AntigravityModel = (typeof ANTIGRAVITY_SUPPORTED_MODELS)[number];

/**
 * 격리 cwd. 요청별 agent 파일(`.agents/agents/`)만 여기에 두고, 서버 프로세스의 작업 폴더(저장소)를
 * agy 워크스페이스로 노출하지 않는다.
 */
export const ANTIGRAVITY_CWD = "/tmp/qgrid-antigravity";

/**
 * agent 프론트매터 `tools`. 내장 도구는 `excludeDefaultComponents` 가 빼고, `finish` 는 턴을 끝내는 데
 * 필요해 남긴다. 모델이 도구를 부르면 세션 러너가 격리 위반으로 요청을 중단한다.
 */
export const ANTIGRAVITY_AGENT_TOOLS = ["finish"] as const;
export const ANTIGRAVITY_AGENT_NAME_PREFIX = "qgrid-";

export const ANTIGRAVITY_REQUIRED_PERMISSION_MODE = "request-review";

export const ANTIGRAVITY_WEEKLY_WINDOW_MINS = 7 * 24 * 60;

/**
 * 모델별로 CLI 가 받는 `--effort` 값(`agy models` 의 변형 목록). 모델마다 다를 수 있어 spawn 전에
 * 이 표로 거부해 CLI 오류 대신 지원 목록을 담은 문구를 낸다.
 */
export const ANTIGRAVITY_MODEL_EFFORTS = {
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
} as const satisfies Record<AntigravityModel, readonly string[]>;

/** 호출자가 고칠 수 있는 요청 오류(지원하지 않는 모델·effort). HTTP 400 으로 응답한다. */
export class AntigravityRequestError extends BadRequestException {
  constructor(message: string) {
    super(SD("error.detail")(message));
    this.name = "AntigravityRequestError";
  }
}

export type AntigravityEffort = (typeof ANTIGRAVITY_MODEL_EFFORTS)[AntigravityModel][number];

/** 미지정이면 기본 effort 를 쓴다. 표에 없는 값은 다른 effort 로 대체하지 않고 거부한다. */
export function resolveAntigravityEffort(
  model: AntigravityModel,
  effort: string = ANTIGRAVITY_DEFAULT_EFFORT,
): AntigravityEffort {
  const supported: readonly AntigravityEffort[] = ANTIGRAVITY_MODEL_EFFORTS[model];
  const match = supported.find((level) => level === effort);

  if (match === undefined) {
    throw new AntigravityRequestError(
      `effort "${effort}" is not supported for ${ANTIGRAVITY_PROVIDER}/${model} (supported: ${supported.join(", ")})`,
    );
  }

  return match;
}

/**
 * 요청별 agent 를 쓰는 워크스페이스 디렉토리. headless(`-p`)도 워크스페이스 `.agents/agents/` 의
 * agent 를 `--agent <name>` 으로 찾으므로 격리 cwd 안에 두어 운영자 HOME 을 건드리지 않는다.
 */
export function antigravityAgentsDir(cwd: string = ANTIGRAVITY_CWD): string {
  return path.join(cwd, ".agents", "agents");
}

/**
 * 매 spawn 에 `--settings` 로 주는 세션 한정 설정(저장되지 않는다). 세션 설정이 운영자 전역
 * settings.json 보다 우선해 도구 자동 승인과 유료 크레딧 폴백이 꺼진다. useG1Credits 의 우선순위는
 * 확인되지 않아 전역 파일 게이트(agy-cli)를 이중 안전장치로 둔다.
 */
export const ANTIGRAVITY_SESSION_SETTINGS = {
  toolPermission: "request-review",
  useG1Credits: false,
} as const;

export function canonicalAntigravityModel(model?: string): string {
  const raw = model ?? "";

  return raw.includes("/") ? raw.split("/").pop()! : raw;
}

export function isSupportedAntigravityModel(model: string): model is AntigravityModel {
  return ANTIGRAVITY_SUPPORTED_MODELS.some((supported) => supported === model);
}

/** provider prefix 를 벗긴 canonical slug 를 돌려준다. 지원 목록 밖이면 다른 모델로 대체하지 않고 거부한다. */
export function assertSupportedAntigravityModel(model?: string): AntigravityModel {
  const canonical = canonicalAntigravityModel(model);

  if (!isSupportedAntigravityModel(canonical)) {
    throw new AntigravityRequestError(
      `Unsupported antigravity model: ${model ?? "<default>"} (supported: ${ANTIGRAVITY_SUPPORTED_MODELS.join(", ")})`,
    );
  }

  return canonical;
}
