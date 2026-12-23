/**
 * Antigravity(`agy` CLI) provider 상수.
 *
 *  - `--agent` 는 경로가 아니라 이름만 받아, base agent 를 격리 cwd 의 `.agents/agents/` 에 둔다.
 *  - 구조화 출력은 `--json-schema` 대신 프롬프트 계약으로 전달한다. 권한 게이트가 결과 전달 도구
 *    `finish` 를 거부해 `structured_output` 이 null 로 남기 때문이다(2026-09 `-p` 실측).
 */
import path from "node:path";

import { BadRequestException } from "sonamu";

import { SD } from "../../../i18n/sd.generated";

export const ANTIGRAVITY_PROVIDER = "antigravity";

/** 서버 프로세스 HOME 의 호스트 로그인을 쓰는 고정 행 이름. 계정 슬롯 행은 `antigravity/<name>` 이다. */
export const ANTIGRAVITY_TOKEN_NAME = "antigravity/local";

/**
 * 상주 `agy acp` 런타임이 기대는 동작이 들어온 버전. ACP 서버는 1.5.0, 세션 버그 수정은 1.5.1,
 * `session/cancel`·`session/close` 가 하위 작업까지 멈추는 수정은 1.5.10. 세션별 system prompt
 * (`_meta.antigravity.systemPrompt.append`)는 changelog 에 없어 `initialize` 응답으로 매번 확인한다.
 */
export const ANTIGRAVITY_MIN_AGY_VERSION = "1.5.10";
export const ANTIGRAVITY_AGY_COMMAND = "agy";

/** OpenAI/Anthropic 기본값과 같다. base slug 는 `--effort` 가 필수라 미지정 시 이 값을 쓴다. */
export const ANTIGRAVITY_DEFAULT_EFFORT = "low";

/**
 * qgrid 가 받는 Gemini base slug. CLI 는 `gemini-4-hydrogen-low` 같은 접미 slug 와 `--effort` 를 함께
 * 주면 conflict 오류를 내므로, effort 를 별도 옵션으로 두는 다른 경로와 맞춰 base slug + `--effort`
 * 형태만 쓴다. Antigravity 가 호스팅하는 Claude/GPT 모델은 범위 밖이다.
 *
 * 계정 플랜별로 쓸 수 있는 모델이 다르다(Helium·Hydrogen 은 전 플랜, Neon·Carbon 은 Pro 이상). qgrid 는
 * 계정 플랜을 알 수 없어 연결된 계정이 서빙할 수 있는 모델을 모두 나열하고, 플랜에 없는 모델은 agy 가
 * 세션 설정에서 거부하면 400 으로 알린다. Enterprise 전용 모델(Argon, 3.x Flash, 3.1 Pro)은 나열하지 않는다.
 */
export const ANTIGRAVITY_SUPPORTED_MODELS = [
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
] as const;

export type AntigravityModel = (typeof ANTIGRAVITY_SUPPORTED_MODELS)[number];

/**
 * 격리 cwd. base agent 파일(`.agents/agents/`)만 여기에 두고, 서버 프로세스의 작업 폴더(저장소)를
 * agy 워크스페이스로 노출하지 않는다.
 */
export const ANTIGRAVITY_CWD = "/tmp/qgrid-antigravity";

export const ANTIGRAVITY_AGENT_NAME_PREFIX = "qgrid-";

export const ANTIGRAVITY_ACP_AGENT_NAME = "qgrid-acp";

/**
 * 이미지 생성용 상주 프로세스의 agent. `--agent` 는 프로세스마다 고정이라 텍스트 agent(`tools: []`)와
 * 프로세스를 나눈다. 도구는 `generate_image` 하나뿐이다.
 */
export const ANTIGRAVITY_IMAGE_AGENT_NAME = "qgrid-image";

/**
 * `generateImages` 의 모델 id(`antigravity/nano-banana`). agy 는 이미지 모델을 고르거나 알려 주지 않아
 * qgrid 가 붙인 이름이다. 실제로 어느 이미지 모델이 그렸는지는 증명하지 않는다.
 */
export const ANTIGRAVITY_IMAGE_MODEL = "nano-banana";

/** `generate_image` 를 부르는 구동 모델. 모든 플랜에 있는 Hydrogen 을 가장 낮은 effort 로 쓴다. */
export const ANTIGRAVITY_IMAGE_DRIVER_MODEL = "gemini-4-hydrogen" satisfies AntigravityModel;
export const ANTIGRAVITY_IMAGE_DRIVER_EFFORT = "low";

/** agy `generate_image` 의 AspectRatio enum(agy 1.5.27 실측). 생략하면 agy 가 1:1 로 그린다. */
export const ANTIGRAVITY_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "9:16",
  "16:9",
] as const;

export type AntigravityImageAspectRatio = (typeof ANTIGRAVITY_IMAGE_ASPECT_RATIOS)[number];

/**
 * `background: "transparent"` 요청의 프롬프트 끝에 붙인다. `generate_image` 에 투명도 인자가 없어(agy 1.6.2)
 * 프롬프트로만 요청할 수 있다. 이 한 줄로 12/12, 문구 없이는 0/4 가 투명 PNG 였다(2026-12-23 실측).
 */
export const ANTIGRAVITY_TRANSPARENT_BACKGROUND_PROMPT = "Transparent background.";

/** 참조 이미지를 요청마다 파일로 써 두는 곳. 격리 cwd 아래라 서버 작업 폴더를 노출하지 않는다. */
export function antigravityImageRefsDir(cwd: string = ANTIGRAVITY_CWD): string {
  return path.join(cwd, "image-refs");
}

export const ANTIGRAVITY_REQUIRED_PERMISSION_MODE = "request-review";

export const ANTIGRAVITY_FIVE_HOUR_WINDOW_MINS = 5 * 60;

export const ANTIGRAVITY_WEEKLY_WINDOW_MINS = 7 * 24 * 60;

/**
 * 모델별로 CLI 가 받는 `--effort` 값(`agy models` 의 변형 목록). 모델마다 다를 수 있어 spawn 전에
 * 이 표로 거부해 CLI 오류 대신 지원 목록을 담은 문구를 낸다.
 */
export const ANTIGRAVITY_MODEL_EFFORTS = {
  "gemini-helium": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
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
 * agent 파일을 두는 워크스페이스 디렉토리. `agy` 는 워크스페이스 `.agents/agents/` 의 agent 를
 * `--agent <name>` 으로 찾으므로 격리 cwd 안에 두어 운영자 HOME 을 건드리지 않는다.
 */
export function antigravityAgentsDir(cwd: string = ANTIGRAVITY_CWD): string {
  return path.join(cwd, ".agents", "agents");
}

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
