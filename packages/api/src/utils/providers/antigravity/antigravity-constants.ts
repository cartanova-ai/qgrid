/**
 * Antigravity(`agy` CLI) provider 상수.
 *
 * 계약(agy 1.1.23, 2026-09-04 실측):
 *  - 로그인은 서버 호스트의 `agy` 대화형 로그인(OS Keychain)만 쓴다. qgrid 는 OAuth secret 을
 *    보관하지 않고 등록 행 `antigravity/local` 하나만 DB 에 둔다(싱글턴).
 *  - 요청마다 fresh spawn. 시스템 프롬프트는 전역 agents 디렉토리의 요청별 agent 파일로 전달한다.
 *    워크스페이스 `.agents/agents` 는 `-p` 모드에서 발견되지 않고(`.git` 유무·폴더 신뢰 무관),
 *    `--agent` 는 이름만 받는다(경로 불가).
 *  - 구조화 출력은 `--json-schema` 대신 프롬프트 계약(SON-532 와 동일)으로 전달한다. headless
 *    권한 게이트(toolPermission=request-review)가 결과 전달 도구 `finish` 를 매번 거부해
 *    `structured_output` 이 항상 null 이었고 턴만 4배로 늘었다.
 */
import path from "node:path";

export const ANTIGRAVITY_PROVIDER = "antigravity";

/** 유일한 등록 행 이름. (provider, name) unique index 가 싱글턴을 강제한다. */
export const ANTIGRAVITY_TOKEN_NAME = "antigravity/local";

/**
 * 실측·테스트된 유일한 버전. 그 이전은 `--input-format stream-json`, `/usage` JSON, 전역 agent,
 * `--disable-slash-commands` 중 일부가 없거나 검증되지 않았다.
 */
export const ANTIGRAVITY_MIN_AGY_VERSION = "1.2.11";
export const ANTIGRAVITY_AGY_COMMAND = "agy";

/** OpenAI/Anthropic 기본값과 같다. base slug 는 `--effort` 가 필수라 미지정 시 이 값을 쓴다. */
export const ANTIGRAVITY_DEFAULT_EFFORT = "low";

/**
 * `agy models` 가 나열하는 Gemini 모델의 base slug(agy 1.2.3, 2026-12-01: `gemini-4-hydrogen` 의
 * low/medium/high/xhigh 변형만 남았다). CLI 는 `gemini-4-hydrogen-low` 같은 접미 slug 와
 * `gemini-4-hydrogen --effort low` 를 모두 받지만 둘을 함께 주면 "conflicts" 오류를 낸다(1.1.23 실측).
 * qgrid 는 effort 를 별도 옵션으로 두는 다른 경로와 맞추기 위해 base slug + `--effort` 형태만 쓴다.
 * Antigravity 가 호스팅하는 Claude/GPT 모델은 V1 범위 밖이다.
 */
export const ANTIGRAVITY_SUPPORTED_MODELS = ["gemini-4-hydrogen"] as const;

export type AntigravityModel = (typeof ANTIGRAVITY_SUPPORTED_MODELS)[number];

/**
 * 격리 cwd. 비어 있는 디렉토리다 — agent 에 도구가 없어 내용은 쓰이지 않지만, 서버 프로세스의
 * 작업 폴더(저장소)를 agy 워크스페이스로 노출하지 않는다.
 */
export const ANTIGRAVITY_CWD = "/tmp/qgrid-antigravity";

/**
 * agent 프론트매터 `tools`. 빈 배열은 "미지정" 으로 읽혀 57개 도구가 전부 실린다(실측, 입력 ~20k
 * 토큰). 실행 부작용이 없는 `finish` 하나만 남겨 도구 스키마를 잘라낸다(~2.5k 토큰). 모델이 그래도
 * 도구를 부르면 세션 러너가 격리 위반으로 요청을 중단한다.
 */
export const ANTIGRAVITY_AGENT_TOOLS = ["finish"] as const;
export const ANTIGRAVITY_AGENT_NAME_PREFIX = "qgrid-";

/**
 * headless 권한 모드. `init.permission_mode` 가 이 값이 아니면 세션 러너가 프롬프트를 보내지 않고,
 * 전역 settings.json 의 `toolPermission` 이 이 값이 아니면 등록·생성이 거부된다.
 */
export const ANTIGRAVITY_REQUIRED_PERMISSION_MODE = "request-review";

/** 테스트 계정의 `/usage` 는 weekly 버킷만 줬다. Gemini 그룹의 weekly 버킷 id. */
export const ANTIGRAVITY_GEMINI_WEEKLY_BUCKET_ID = "gemini-weekly";
export const ANTIGRAVITY_WEEKLY_WINDOW_MINS = 7 * 24 * 60;

/** 일부 플랜의 5시간 창(공식 플랜 문서). shape 미실측 — 버킷 판별은 agy-cli 의 휴리스틱. */
export const ANTIGRAVITY_FIVE_HOUR_WINDOW_MINS = 5 * 60;

/**
 * 모델별로 CLI 가 받는 effort(`agy models` 의 변형 목록). 모델마다 다를 수 있어(예전 3.1 Pro 는 medium
 * 이 없었다) spawn 전에 같은 표로 거부해 CLI 오류 대신 명확한 문구를 낸다. `xhigh` 는 1.2.3 `--help`
 * 문구에는 없지만 `--effort xhigh` 실호출이 통과했다(2026-12-01).
 */
export const ANTIGRAVITY_MODEL_EFFORTS: Record<AntigravityModel, readonly string[]> = {
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
};

export function assertSupportedAntigravityEffortForModel(
  model: AntigravityModel,
  effort: string,
): void {
  const supported = ANTIGRAVITY_MODEL_EFFORTS[model];

  if (!supported.includes(effort)) {
    throw new Error(
      `effort "${effort}" is not supported for ${ANTIGRAVITY_PROVIDER}/${model} (supported: ${supported.join(", ")})`,
    );
  }
}

/**
 * 요청별 agent 를 쓰는 워크스페이스 디렉토리. agy 1.2.11 부터 headless(`-p`)도 워크스페이스
 * `.agents/agents/` 의 agent 를 `--agent <name>` 으로 찾는다(changelog, 2026-12-02 1.5.22 실측). 격리
 * cwd 안에 두어 운영자 HOME(`~/.gemini/config/agents`)을 건드리지 않는다.
 */
export function antigravityAgentsDir(cwd: string = ANTIGRAVITY_CWD): string {
  return path.join(cwd, ".agents", "agents");
}

/**
 * 매 spawn 에 `--settings` 로 주는 세션 한정 설정(저장되지 않는다). 운영자 전역 settings.json 과 무관하게
 * 도구 자동 승인과 유료 크레딧 폴백을 끈다. 1.5.22 실측: 전역 파일이 toolPermission=strict 여도 세션
 * 설정의 request-review 가 이겼다. useG1Credits 는 크레딧 없는 계정이라 관찰하지 못해 전역 파일 게이트
 * (agy-cli)를 이중 안전장치로 남긴다.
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
    throw new Error(
      `Unsupported antigravity model: ${model ?? "<default>"} (supported: ${ANTIGRAVITY_SUPPORTED_MODELS.join(", ")})`,
    );
  }

  return canonical;
}
