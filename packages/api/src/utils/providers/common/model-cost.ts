/**
 * 모델별 토큰 가격 테이블 + cost 계산.
 *
 * claude code 와 동일 패턴: 클라이언트에서 가격 테이블로 직접 계산.
 * 가격 단위: USD per 1M tokens.
 *
 * OpenAI 모델 목록은 OpenAI 모델 문서와 현재 지원 목록을 기준으로 관리한다.
 *
 * @see https://platform.openai.com/docs/pricing
 * @see https://platform.claude.com/docs/en/about-claude/pricing
 * @see https://ai.google.dev/gemini-api/docs/pricing
 */

import { GROK_USD_PER_TICK } from "../grok/grok-constants";
import { type OpenAIEffort } from "./effort";

export interface ModelCosts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** TTL breakdown 이 없는 usage 에 적용할 cache write fallback 단가. */
  cacheCreationInputTokens?: number;
  cacheCreationInputTokens5m?: number;
  cacheCreationInputTokens1h?: number;
  /**
   * long-context 할증. 전체 입력 토큰(input_tokens, cache_read 포함)이 threshold 초과 시
   * 초과분만이 아니라 요청 전체(full session)에 배율 적용.
   */
  longContext?: {
    threshold: number;
    inputMultiplier: number;
    cachedInputMultiplier: number;
    outputMultiplier: number;
  };
}

// ── OpenAI ─────────────────────────────────────────────────────────
//
// Standard pricing re-verified 2026-12-12 for every OpenAI row below (GPT-5.6 Sol 프로모션 종료 단가만 변경): https://developers.openai.com/api/docs/pricing
// 신모델 출시마다 단가가 바뀌므로 모델 추가 시 반드시 공식 페이지 재확인해야함

// OpenAI long-context 할증: 272K 초과 시 input 2x / cached 2x / output 1.5x — 초과분만이 아닌 세션 전체에 적용됨
// @see https://developers.openai.com/api/docs/models/gpt-5.5 ("prompts with >272K input tokens")
const LONG_CONTEXT_272K: NonNullable<ModelCosts["longContext"]> = {
  threshold: 272_000,
  inputMultiplier: 2,
  cachedInputMultiplier: 2,
  outputMultiplier: 1.5,
};

// OpenAI 모델 카탈로그. 단가와 함께 Codex 백엔드가 모델별로 받는 최대 reasoning effort 를 한 곳에 둔다.
// maxEffort 출처: ~/.codex/models_cache.json 의 supported_reasoning_levels (2026-09-07 확인).
// 미기재 모델은 xhigh 까지만 받는다. 카탈로그의 `persistent` 는 effort 가 아니라 24시간 deadline 과
// hosted clock tool 을 쓰는 별도 모드라 상한 계산에서 뺀다.
type OpenAIModelSpec = ModelCosts & { maxEffort?: OpenAIEffort };

const OPENAI_COSTS = new Map<string, OpenAIModelSpec>(
  Object.entries({
    // GPT-6.3 Astra: Standard API pricing verified 2026-12-12, GPT-6.2 Astra 와 모든 단가가 같다.
    // Codex 카탈로그(2026-12-12, client 0.177.3)는 low~ultra 와 persistent 를 허용하고 기본 effort 는 medium,
    // context_window 는 272K 다. qgrid 의 요청 형태 + codex_cli_rs/0.147.0 헤더로 2026-12-12 구독 경로 라이브 생성 성공.
    // @see https://developers.openai.com/api/docs/models/gpt-6.3-astra
    "gpt-6.3-astra": {
      maxEffort: "ultra",
      inputTokens: 8,
      outputTokens: 40,
      cachedInputTokens: 0.4,
      cacheCreationInputTokens: 10,
      longContext: LONG_CONTEXT_272K,
    },
    // GPT-6.2 Astra, Sol (2026-11-17 출시): Standard API pricing verified 2026-11-18.
    // Astra 는 GPT-6 Astra 대비 input/output/cache write 20% 인하, cached input $0.40. Sol 은 GPT-6.1 Sol 과 같다.
    // Codex 카탈로그(2026-11-18, client 0.169.0)는 둘 다 ultra 까지 허용하고 기본 effort 는 low,
    // context_window 는 Astra 272K, Sol 500K 다.
    // @see https://developers.openai.com/api/docs/models/gpt-6.2-astra
    // @see https://developers.openai.com/api/docs/models/gpt-6.2-sol
    "gpt-6.2-astra": {
      maxEffort: "ultra",
      inputTokens: 8,
      outputTokens: 40,
      cachedInputTokens: 0.4,
      cacheCreationInputTokens: 10,
      longContext: LONG_CONTEXT_272K,
    },
    "gpt-6.2-sol": {
      maxEffort: "ultra",
      inputTokens: 2,
      outputTokens: 10,
      cachedInputTokens: 0.1,
      cacheCreationInputTokens: 2.5,
      longContext: LONG_CONTEXT_272K,
    },
    // GPT-6 Astra: Standard API-equivalent pricing, verified 2026-09-07.
    // Codex subscription catalog supports ultra; the public API lists only through max.
    // @see https://developers.openai.com/api/docs/models/gpt-6-astra
    // @see https://developers.openai.com/api/docs/pricing
    "gpt-6-astra": {
      maxEffort: "ultra",
      inputTokens: 10,
      outputTokens: 50,
      cachedInputTokens: 1,
      cacheCreationInputTokens: 12.5,
      longContext: LONG_CONTEXT_272K,
    },
    // GPT-6.1 Sol (2026-09-29 DevDay 출시): Standard API pricing verified 2026-09-30. GPT-6 Sol 과 같고 cached input 만 절반.
    // Codex 카탈로그(2026-09-30)는 ultra 까지 허용하고 기본 effort 는 low 다(GPT-6 Sol 은 medium).
    // qgrid 의 요청 형태 + codex_cli_rs/0.147.0 헤더로 2026-09-30 구독 경로 라이브 생성 성공.
    // @see https://developers.openai.com/api/docs/models/gpt-6.1-sol
    "gpt-6.1-sol": {
      maxEffort: "ultra",
      inputTokens: 2,
      outputTokens: 10,
      cachedInputTokens: 0.1,
      cacheCreationInputTokens: 2.5,
      longContext: LONG_CONTEXT_272K,
    },
    // GPT-6.1 Terra (2026-10-26 출시): Standard API pricing verified 2026-10-27. GPT-6.1 Sol 의 정확히 절반 단가.
    // Codex 카탈로그(2026-10-27, client 0.164.0)는 ultra 까지 허용하고 기본 effort 는 low 다.
    // @see https://developers.openai.com/api/docs/models/gpt-6.1-terra
    "gpt-6.1-terra": {
      maxEffort: "ultra",
      inputTokens: 1,
      outputTokens: 5,
      cachedInputTokens: 0.05,
      cacheCreationInputTokens: 1.25,
      longContext: LONG_CONTEXT_272K,
    },
    // GPT-6 Sol, Luna (2026-09-22 출시): Standard API pricing verified 2026-09-23. GPT-5.6 Sol/Luna 의 절반 단가.
    // Codex 카탈로그(2026-09-23)는 Sol 에 ultra, Luna 에 max 까지 허용하고 기본 effort 는 둘 다 medium 이다.
    // @see https://developers.openai.com/api/docs/models/gpt-6-sol
    // @see https://developers.openai.com/api/docs/models/gpt-6-luna
    "gpt-6-sol": {
      maxEffort: "ultra",
      inputTokens: 2,
      outputTokens: 10,
      cachedInputTokens: 0.2,
      cacheCreationInputTokens: 2.5,
      longContext: LONG_CONTEXT_272K,
    },
    "gpt-6-luna": {
      maxEffort: "max",
      inputTokens: 0.1,
      outputTokens: 0.5,
      cachedInputTokens: 0.01,
      cacheCreationInputTokens: 0.125,
      longContext: LONG_CONTEXT_272K,
    },
    // GPT-5.6 Sol, Terra, Luna. cache write 단가는 외부 logger/manual usage 입력을 위해
    // 유지한다. 현재 OpenAI 응답 usage 에 cache write 토큰 필드가 없으면 비용은 0으로 계산된다.
    // @see https://developers.openai.com/api/docs/models/gpt-5.6-sol
    // @see https://developers.openai.com/api/docs/models/gpt-5.6-terra
    // @see https://developers.openai.com/api/docs/models/gpt-5.6-luna
    // Sol's promotional $4/$20 pricing ended 2026-11-30. The pricing page checked 2026-12-12 lists
    // $5/$30, cached $0.50 and 30m cache write $6.25.
    "gpt-5.6-sol": {
      maxEffort: "ultra",
      inputTokens: 5,
      outputTokens: 30,
      cachedInputTokens: 0.5,
      cacheCreationInputTokens: 6.25,
      longContext: LONG_CONTEXT_272K,
    },
    "gpt-5.6-terra": {
      maxEffort: "ultra",
      inputTokens: 2,
      outputTokens: 12,
      cachedInputTokens: 0.2,
      cacheCreationInputTokens: 2.5,
      longContext: LONG_CONTEXT_272K,
    },
    "gpt-5.6-luna": {
      maxEffort: "max",
      inputTokens: 0.2,
      outputTokens: 1.2,
      cachedInputTokens: 0.02,
      cacheCreationInputTokens: 0.25,
      longContext: LONG_CONTEXT_272K,
    },
  }),
);

// ── Anthropic ───────────────────────────────────────────────────────

function anthropicCosts(
  inputTokens: number,
  outputTokens: number,
  overrides: Pick<Partial<ModelCosts>, "cachedInputTokens" | "longContext"> = {},
): ModelCosts {
  const costs: ModelCosts = {
    inputTokens,
    outputTokens,
    // 표준 cache read 는 base input 의 0.1x. Fable 5.1 처럼 공식 특례 단가가 있으면 override 한다.
    cachedInputTokens: overrides.cachedInputTokens ?? inputTokens / 10,
    // Claude Code subscription OAuth 는 1h TTL 을 자동 선택한다. 구버전처럼 응답에
    // TTL breakdown 이 없을 때만 이 1h 단가를 fallback 으로 사용한다.
    cacheCreationInputTokens: inputTokens * 2,
    cacheCreationInputTokens5m: inputTokens * 1.25,
    cacheCreationInputTokens1h: inputTokens * 2,
  };

  // Haiku 5.5 처럼 프롬프트 길이 티어가 있는 모델만 long-context 배율을 가진다.
  if (overrides.longContext) costs.longContext = overrides.longContext;

  return costs;
}

// 가격 출처: https://platform.claude.com/docs/en/about-claude/pricing (2026-11-23 재확인, 아래 행 모두 변동 없음.
// 2026-10-07 에 Sonnet 5.5 cache read 가 $0.20→$0.10(0.05x)으로 인하됐다)
const ANTHROPIC_COSTS = new Map<string, ModelCosts>(
  Object.entries({
    // Fable 5.2 (2026-11-09 출시): $8/$40. cache read 는 Fable 5.1 과 같은 0.025x($0.20) 특례,
    // cache write 는 표준 배율($10/$16). 1M 컨텍스트, adaptive thinking 상시(끌 수 없음).
    // @see https://platform.claude.com/docs/en/models/fable-5-2/overview
    "claude-fable-5-2": anthropicCosts(8, 40, { cachedInputTokens: 0.2 }),
    // Fable 5.1 (2026-09-01 출시): input/output 은 Fable 5 와 같고 cache read 만 0.025x($0.25) 특례.
    // @see https://platform.claude.com/docs/en/models/fable-5-1/overview
    "claude-fable-5-1": anthropicCosts(10, 50, { cachedInputTokens: 0.25 }),
    "claude-fable-5": anthropicCosts(10, 50),
    sonnet: anthropicCosts(3, 15),
    "claude-haiku-4-5": anthropicCosts(1, 5),
    "claude-sonnet-4-6": anthropicCosts(3, 15),
    "claude-opus-4-5": anthropicCosts(5, 25),
    "claude-opus-4-6": anthropicCosts(5, 25),
    "claude-opus-4-7": anthropicCosts(5, 25),
    "claude-opus-4-8": anthropicCosts(5, 25),
    "claude-opus-5": anthropicCosts(5, 25),
    // Opus 5.6 (2026-12-21 출시): 모든 단가가 Opus 5.5 와 같다. 1M 컨텍스트, adaptive thinking 상시(끌 수 없음).
    // @see https://platform.claude.com/docs/en/models/opus-5-6/overview (2026-12-22 확인)
    "claude-opus-5-6": anthropicCosts(4, 20, { cachedInputTokens: 0.2 }),
    // Opus 5.5 (2026-09-22 출시): $4/$20. cache read 는 0.05x($0.20) 특례, cache write 는 표준 배율($5/$8).
    // @see https://platform.claude.com/docs/en/models/opus-5-5/overview
    "claude-opus-5-5": anthropicCosts(4, 20, { cachedInputTokens: 0.2 }),
    // Sonnet 5 의 introductory $2/$10 이 정식 단가로 확정됐다. 2026-09-01 에 예정됐던 $3/$15 인상은
    // 취소됐으므로 날짜 분기 없이 고정 단가로 계산한다.
    "claude-sonnet-5": anthropicCosts(2, 10),
    // Sonnet 5.6 (2026-12-21 출시): 모든 단가가 Sonnet 5.5 와 같다. Sonnet 5.5 와 달리 thinking 을 끌 수 없다.
    // @see https://platform.claude.com/docs/en/models/sonnet-5-6/overview (2026-12-22 확인)
    "claude-sonnet-5-6": anthropicCosts(2, 10, { cachedInputTokens: 0.1 }),
    // Sonnet 5.5 (2026-09-28 출시): Sonnet 5 와 같은 $2/$10. cache read 는 출시 시 표준 0.1x($0.20)였다가
    // 2026-10-07 Haiku 5.5 출시와 함께 Opus 5.5 와 같은 0.05x($0.10)로 인하됐다(API 릴리스 노트). 비용은 요청 시점
    // 단가로 기록되므로 날짜 분기 없이 현행 단가만 둔다. cache write 는 표준 배율($2.50/$4).
    // @see https://platform.claude.com/docs/en/release-notes/overview (2026-10-07)
    "claude-sonnet-5-5": anthropicCosts(2, 10, { cachedInputTokens: 0.1 }),
    // Haiku 5.5 (2026-10-07 출시): 프롬프트 길이 티어 단가. 100K 이하 $0.10/$0.50, cache read 0.1x($0.01),
    // cache write 5m $0.125 / 1h $0.20. 입력이 100K 를 넘으면 input/cache read/cache write/output 모두 5x
    // ($0.50/$0.05/$0.625·$1/$2.50)가 요청 전체에 적용된다. 1M 컨텍스트 모델 중 유일하게 길이별 단가를 쓴다.
    // @see https://platform.claude.com/docs/en/models/haiku-5-5/overview
    "claude-haiku-5-5": anthropicCosts(0.1, 0.5, {
      longContext: {
        threshold: 100_000,
        inputMultiplier: 5,
        cachedInputMultiplier: 5,
        outputMultiplier: 5,
      },
    }),
  }),
);

// 가격표에 없는 모델의 추정 단가.
const DEFAULT_COSTS: ModelCosts = { inputTokens: 3, outputTokens: 15, cachedInputTokens: 0.3 };

// -- Grok (xAI) --
//
// Fallback only. Grok chat, image and video responses report `usage.cost_in_usd_ticks`, which is
// authoritative (costSource "provider"); these rows price a response that omitted it.
// Source: api.x.ai/v1/language-models and /image-generation-models read with the subscription JWT
// in the 2026-10-16 live probe. One tick is 1e-10 USD (grok-4.7 lists 20000/5000/60000 ticks per
// input/cached/output token against the public $2/$0.50/$6 per million).
const GROK_TICKS_PER_USD = Math.round(1 / GROK_USD_PER_TICK);

/** USD for a provider-reported `cost_in_usd_ticks` amount. */
export function usdFromGrokTicks(ticks: number): number {
  return ticks / GROK_TICKS_PER_USD;
}

// ticks per token -> USD per 1M tokens.
function usdPerMillionFromGrokTicks(ticks: number): number {
  return (ticks * 1_000_000) / GROK_TICKS_PER_USD;
}

function grokTokenCosts(input: number, cached: number, output: number): ModelCosts {
  return {
    inputTokens: usdPerMillionFromGrokTicks(input),
    cachedInputTokens: usdPerMillionFromGrokTicks(cached),
    outputTokens: usdPerMillionFromGrokTicks(output),
  };
}

// Public list prices re-read 2026-11-13 (https://docs.x.ai/developers/pricing): a prompt of 200k
// tokens or more bills every token of the request at 2x.
const GROK_LONG_CONTEXT_200K: NonNullable<ModelCosts["longContext"]> = {
  threshold: 199_999,
  inputMultiplier: 2,
  cachedInputMultiplier: 2,
  outputMultiplier: 2,
};

// "Grok 4.7 Fast pricing (Grok Build only)" on the same page (re-read 2026-12-12): $4/$1/$12 below
// 200k and $6/$1.50/$18 from 200k; it is not offered on the public API. The page names no model id;
// mapping it to the subscription catalog id `grok-4.7-build-fast` is an inference from the name.
const GROK_FAST_LONG_CONTEXT_200K: NonNullable<ModelCosts["longContext"]> = {
  threshold: 199_999,
  inputMultiplier: 1.5,
  cachedInputMultiplier: 1.5,
  outputMultiplier: 1.5,
};

const GROK_COSTS = new Map<string, ModelCosts>(
  Object.entries({
    "grok-4.7": {
      ...grokTokenCosts(20_000, 5_000, 60_000),
      longContext: GROK_LONG_CONTEXT_200K,
    },
    "grok-4.7-build-fast": {
      ...grokTokenCosts(40_000, 10_000, 120_000),
      longContext: GROK_FAST_LONG_CONTEXT_200K,
    },
    "grok-4.6": {
      ...grokTokenCosts(20_000, 5_000, 60_000),
      longContext: GROK_LONG_CONTEXT_200K,
    },
    // Cached input is $0.30, not the $0.50 of 4.6 and 4.7.
    "grok-4.5": {
      ...grokTokenCosts(20_000, 3_000, 60_000),
      longContext: GROK_LONG_CONTEXT_200K,
    },
  }),
);

// Per-image ticks from https://docs.x.ai/developers/pricing (2026-10-25).
const GROK_IMAGE_PRICE_TICKS = new Map<
  string,
  { input: number; output: Readonly<Record<string, number>> }
>([
  [
    "grok-imagine-image",
    {
      input: 20_000_000,
      output: { "1k": 200_000_000, "2k": 200_000_000 },
    },
  ],
  [
    "grok-imagine-image-2.0",
    {
      input: 100_000_000,
      output: {
        "1k:low": 400_000_000,
        "1.5k:low": 500_000_000,
        "2k:low": 600_000_000,
        "1k:medium": 600_000_000,
        "1.5k:medium": 700_000_000,
        "2k:medium": 800_000_000,
      },
    },
  ],
]);

export interface GrokMediaCost {
  costUsd: number;
  costSource: "provider" | "pricing_table";
  /** Ticks reported by xAI, or the catalog-price estimate in ticks. */
  ticks: number;
}

/**
 * Prefer reported ticks; otherwise price output quality/resolution and input images separately.
 * Unknown models or price combinations have no estimate.
 */
export function grokImageCost(
  model: string,
  imageCount: number,
  reportedTicks?: number,
  options: { resolution?: string; quality?: string; inputImageCount?: number } = {},
): GrokMediaCost | undefined {
  if (reportedTicks !== undefined) return grokReportedCost(reportedTicks);
  const id = model.split("/").pop() ?? model;
  const prices = GROK_IMAGE_PRICE_TICKS.get(id);

  if (!prices) return undefined;
  const inputImageCount = options.inputImageCount ?? 0;
  const resolution = options.resolution ?? "1k";
  const defaultQuality = inputImageCount > 0 ? "medium" : "low";

  const quality = options.quality && options.quality !== "auto" ? options.quality : defaultQuality;

  const priceKey = id === "grok-imagine-image-2.0" ? `${resolution}:${quality}` : resolution;

  const perImage = Object.hasOwn(prices.output, priceKey) ? prices.output[priceKey] : undefined;

  if (perImage === undefined) return undefined;
  const ticks = perImage * imageCount + prices.input * inputImageCount;

  return { costUsd: usdFromGrokTicks(ticks), costSource: "pricing_table", ticks };
}

/** Video/voice cost: only a provider-reported amount; there is no catalog estimate. */
export function grokReportedCost(reportedTicks: number | undefined): GrokMediaCost | undefined {
  return reportedTicks === undefined
    ? undefined
    : { costUsd: usdFromGrokTicks(reportedTicks), costSource: "provider", ticks: reportedTicks };
}

// ── Antigravity (Gemini via agy) ────────────────────────────────────
//
// 구독 경로라 실제 청구액은 아니지만, 다른 provider 와 같은 축에서 비교하기 위해 Gemini API 공개
// Standard 단가를 적용한다. 출처: https://ai.google.dev/gemini-api/docs/pricing (2026-12-01 확인)
// output 단가는 thinking 토큰을 포함하고, 컨텍스트 길이와 무관한 단일 단가다.
// cache write(storage 과금)는 agy usage 가 보고하지 않으므로 단가를 두지 않는다.
// Gemini Developer API Standard paid tier, verified 2026-12-03: https://aistudio.google.com/docs/pricing
// Output includes thinking tokens (ACP outputTokens already counts them). Context caching is implicit only.
const ANTIGRAVITY_COSTS = new Map<string, ModelCosts>(
  Object.entries({
    // Gemini Helium: Standard paid tier table, verified 2026-12-19. Flat across 1M context, implicit caching only.
    "gemini-helium": { inputTokens: 1.5, outputTokens: 7.5, cachedInputTokens: 0.075 },
    "gemini-4-hydrogen": { inputTokens: 1.5, outputTokens: 7.5, cachedInputTokens: 0.075 },
    // Neon·Carbon: same Standard paid tier table, verified 2026-12-04. No >200k tier.
    "gemini-4-neon": { inputTokens: 3, outputTokens: 15, cachedInputTokens: 0.15 },
    "gemini-4-carbon": { inputTokens: 4, outputTokens: 20, cachedInputTokens: 0.2 },
  }),
);

// antigravity/nano-banana 이미지 1장. agy 는 이미지 모델을 알려 주지 않으므로 Nano Banana 3 의 Gemini
// Developer API Standard 단가를 비교용으로 가정한다: image output $30/1M tokens, 1K 1,120 · 2K 1,680 · 4K 3,780 ·
// 8K 11,340 tokens/image. 출처: https://aistudio.google.com/docs/pricing (2026-12-09 확인). 참조 이미지 입력
// 토큰은 agy 가 보고하지 않아 넣지 않는다.
const NANO_BANANA_USD_PER_OUTPUT_TOKEN = 30 / 1_000_000;

const NANO_BANANA_TIERS = [
  { tier: "1k", edge: 1024, outputTokens: 1_120 },
  { tier: "2k", edge: 2048, outputTokens: 1_680 },
  { tier: "4k", edge: 4096, outputTokens: 3_780 },
  { tier: "8k", edge: 8192, outputTokens: 11_340 },
] as const;

export interface AntigravityImageCost {
  costUsd: number;
  costSource: "pricing_table";
  /** 가정한 해상도 등급. 크기를 읽지 못하면 실측 출력(1K)으로 본다. */
  tier: (typeof NANO_BANANA_TIERS)[number]["tier"];
}

/**
 * 출력 픽셀 수로 해상도 등급을 고른다. 1K 등급은 비율마다 약 1MP 다(1024×1024, 1344×768 등).
 * agy 실측 출력은 1024×1024, 1344×756 이었다(agy 1.5.27).
 */
export function antigravityImageCost(
  size: { width: number; height: number } | undefined,
): AntigravityImageCost {
  const pixels = size ? size.width * size.height : 0;

  const tier =
    NANO_BANANA_TIERS.find(({ edge }) => pixels <= edge * edge * 1.1) ??
    NANO_BANANA_TIERS[NANO_BANANA_TIERS.length - 1]!;

  return {
    costUsd: tier.outputTokens * NANO_BANANA_USD_PER_OUTPUT_TOKEN,
    costSource: "pricing_table",
    tier: tier.tier,
  };
}

/** Codex 백엔드가 이 모델에 허용하는 최대 effort. 카탈로그에 없는 모델은 xhigh 까지다. */
export function openaiModelMaxEffort(model: string): OpenAIEffort {
  return OPENAI_COSTS.get(model)?.maxEffort ?? "xhigh";
}

// Gemini Developer API models called directly and recorded through createQgridLogger.
// Standard paid tier from https://aistudio.google.com/docs/pricing, read 2026-12-11.
// gemini-3-flash-preview bills audio input at $1.00; request logs carry no modality, so text applies.
// Gemini Decision 1: $0.10/1M input, output not billed (blog.google Gemini Decisions API, 2026-11-11).
const GEMINI_API_COSTS = new Map<string, ModelCosts>(
  Object.entries({
    "gemini-3.5-flash-lite": { inputTokens: 0.3, outputTokens: 2.5, cachedInputTokens: 0.03 },
    // $4 / $18 / $0.40 for prompts over 200k tokens.
    "gemini-3.1-pro-preview": {
      inputTokens: 2,
      outputTokens: 12,
      cachedInputTokens: 0.2,
      longContext: {
        threshold: 200_000,
        inputMultiplier: 2,
        cachedInputMultiplier: 2,
        outputMultiplier: 1.5,
      },
    },
    "gemini-3-flash-preview": { inputTokens: 0.5, outputTokens: 3, cachedInputTokens: 0.05 },
    "gemini-decision-1": { inputTokens: 0.1, outputTokens: 0, cachedInputTokens: 0.1 },
  }),
);

// TypeSafe Jev: $0.042/1M input (typesafe.ai/pricing, read 2026-12-11). Responses name a
// versioned model (jev-1.14.0), so the whole jev- family shares the row.
const JEV_COSTS: ModelCosts = { inputTokens: 0.042, outputTokens: 0, cachedInputTokens: 0.042 };

export function getModelCosts(model: string): ModelCosts {
  const normalizedModel = (model.split("/").pop() ?? model).replace(/\[1m\]$/i, "");

  return (
    OPENAI_COSTS.get(normalizedModel) ??
    ANTHROPIC_COSTS.get(normalizedModel) ??
    GROK_COSTS.get(normalizedModel) ??
    ANTIGRAVITY_COSTS.get(normalizedModel) ??
    GEMINI_API_COSTS.get(normalizedModel) ??
    (normalizedModel.startsWith("jev-") ? JEV_COSTS : undefined) ??
    DEFAULT_COSTS
  );
}

// Verified Fast API rates for the currently served Codex models (2026-12-12).
// Applies to all token categories and long context; not the 2.5x subscription quota multiplier.
// https://developers.openai.com/api/docs/pricing
const OPENAI_FAST_MULTIPLIERS = new Map<string, number>(
  Object.entries({
    "gpt-6.3-astra": 2,
    "gpt-6.2-astra": 2,
    "gpt-6.2-sol": 2,
    "gpt-6-astra": 2,
    "gpt-6.1-sol": 2,
    "gpt-6.1-terra": 2,
    "gpt-6-sol": 2,
    "gpt-6-luna": 2,
    "gpt-5.6-sol": 2,
    "gpt-5.6-terra": 2,
    "gpt-5.6-luna": 2,
  }),
);

/** Rate multiplier for serviceTier "fast"; undefined when the model has no fast tier. */
export function openaiFastMultiplier(model: string): number | undefined {
  return OPENAI_FAST_MULTIPLIERS.get(model.split("/").pop() ?? model);
}

export function calculateCostUsd(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheCreationInputTokens5m?: number;
    cacheCreationInputTokens1h?: number;
  },
  serviceTier?: string,
): number {
  const costs = getModelCosts(model);
  const cachedInput = usage.cachedInputTokens ?? 0;
  const cacheCreationInput5m = Math.max(usage.cacheCreationInputTokens5m ?? 0, 0);
  const cacheCreationInput1h = Math.max(usage.cacheCreationInputTokens1h ?? 0, 0);

  const cacheCreationInput = Math.max(
    usage.cacheCreationInputTokens ?? 0,
    cacheCreationInput5m + cacheCreationInput1h,
  );

  const classifiedCacheCreationInput5m = Math.min(cacheCreationInput5m, cacheCreationInput);

  const classifiedCacheCreationInput1h = Math.min(
    cacheCreationInput1h,
    cacheCreationInput - classifiedCacheCreationInput5m,
  );

  const unclassifiedCacheCreationInput =
    cacheCreationInput - classifiedCacheCreationInput5m - classifiedCacheCreationInput1h;

  const nonCachedInput = Math.max(usage.inputTokens - cachedInput - cacheCreationInput, 0);

  // long-context 할증: 전체 입력(input_tokens, cache 포함)이 threshold 초과 시 요청 전체에 배율 적용
  const lc = costs.longContext;
  const isLongContext = lc !== undefined && usage.inputTokens > lc.threshold;
  const inputRate = costs.inputTokens * (isLongContext ? lc.inputMultiplier : 1);
  const cachedRate = costs.cachedInputTokens * (isLongContext ? lc.cachedInputMultiplier : 1);

  const cacheCreationFallbackRate =
    (costs.cacheCreationInputTokens ?? costs.inputTokens) *
    (isLongContext ? lc.inputMultiplier : 1);

  const cacheCreation5mRate =
    (costs.cacheCreationInputTokens5m ?? costs.cacheCreationInputTokens ?? costs.inputTokens) *
    (isLongContext ? lc.inputMultiplier : 1);

  const cacheCreation1hRate =
    (costs.cacheCreationInputTokens1h ?? costs.cacheCreationInputTokens ?? costs.inputTokens) *
    (isLongContext ? lc.inputMultiplier : 1);

  const outputRate = costs.outputTokens * (isLongContext ? lc.outputMultiplier : 1);

  const standardCost =
    (nonCachedInput / 1_000_000) * inputRate +
    (usage.outputTokens / 1_000_000) * outputRate +
    (cachedInput / 1_000_000) * cachedRate +
    (unclassifiedCacheCreationInput / 1_000_000) * cacheCreationFallbackRate +
    (classifiedCacheCreationInput5m / 1_000_000) * cacheCreation5mRate +
    (classifiedCacheCreationInput1h / 1_000_000) * cacheCreation1hRate;

  const normalizedModel = model.split("/").pop() ?? model;

  return (
    standardCost *
    (serviceTier === "fast" ? (OPENAI_FAST_MULTIPLIERS.get(normalizedModel) ?? 1) : 1)
  );
}

/** A voice call priced from the public API list price; subscription calls have no per-call bill. */
export type VoiceCost = { costUsd: number; costSource: "pricing_table"; ticks?: undefined };

// Public API list prices, checked 2026-11-09. OpenAI realtime speech: USD per 1M tokens (the usage
// does not split cached input, so all input is charged as uncached text).
const OPENAI_SPEECH_PRICES = new Map([
  ["gpt-realtime-2.1", { textIn: 4, textOut: 24, audioOut: 64 }],
  ["gpt-realtime-2.1-mini", { textIn: 0.6, textOut: 2.4, audioOut: 20 }],
]);

// Transcription, USD per minute of audio (OpenAI's published per-minute estimates; Grok $0.10/hour).
const STT_USD_PER_MINUTE = new Map([
  ["openai/gpt-4o-transcribe", 0.006],
  ["openai/gpt-4o-mini-transcribe", 0.003],
  ["openai/gpt-transcribe", 0.0045],
  ["openai/gpt-live-transcribe", 0.017],
  ["openai/gpt-realtime-whisper", 0.017],
  ["openai/whisper-1", 0.006],
  ["grok/grok-voice-transcribe-2.0", 0.1 / 60],
]);

// GPT-Live, USD per minute of session audio (OpenAI active rate, billed per second; checked 2026-12-12).
// The $0.02 standby rate applies only while inference is paused in a session configured for standby
// (session.wake_policy / idle_timeout_s). qgrid's session payload sets neither, so inference stays
// active for the whole session and all reported audio time is billed at the active rate. The wire
// model gpt-live-1.1-codex has the same active rate as gpt-live-1.
const LIVE_USD_PER_MINUTE = new Map([["openai/gpt-live-1", 0.05]]);

const GROK_TTS_USD_PER_CHARACTER = 15 / 1_000_000;

const priced = (costUsd: number): VoiceCost => ({ costUsd, costSource: "pricing_table" });

/** OpenAI realtime speech from its response usage; unknown models stay unpriced. */
export function openaiSpeechCost(
  model: string,
  usage: { inputTokens: number; textTokens: number; audioTokens: number },
): VoiceCost | undefined {
  const price = OPENAI_SPEECH_PRICES.get(model);

  if (!price) return undefined;

  return priced(
    (usage.inputTokens * price.textIn +
      usage.textTokens * price.textOut +
      usage.audioTokens * price.audioOut) /
      1_000_000,
  );
}

/**
 * Native Decisions on gpt-6-luna: Luna's input and cached-input rates; output is not charged
 * (https://developers.openai.com/api/docs/guides/decisions). The guide (checked 2026-12-12) states that
 * cache-read and cache-write rates match the standard gpt-6-luna prompt caching rates.
 */
export function openaiDecisionCost(usage: {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
}): VoiceCost {
  return priced(
    calculateCostUsd("gpt-6-luna", {
      inputTokens: usage.inputTokens,
      outputTokens: 0,
      cachedInputTokens: usage.cachedInputTokens,
      cacheCreationInputTokens: usage.cacheWriteTokens,
    }),
  );
}

/** USD per minute of audio for a transcription route such as "openai/gpt-transcribe". */
export function sttUsdPerMinute(route: string): number | undefined {
  return STT_USD_PER_MINUTE.get(route);
}

/** Transcription by audio length; unknown models or a missing duration stay unpriced. */
export function sttCost(route: string, durationSec: number | undefined): VoiceCost | undefined {
  const perMinute = STT_USD_PER_MINUTE.get(route);

  return perMinute === undefined || durationSec === undefined
    ? undefined
    : priced((perMinute * durationSec) / 60);
}

/** A live session by the audio time the session reported; unknown time stays unpriced. */
export function liveCost(
  route: string,
  audioDurationMs: number | undefined,
): VoiceCost | undefined {
  const perMinute = LIVE_USD_PER_MINUTE.get(route);

  return perMinute === undefined || audioDurationMs === undefined
    ? undefined
    : priced((perMinute * audioDurationMs) / 60_000);
}

/** Grok `/tts` by input characters. */
export function grokSpeechCost(characters: number): VoiceCost {
  return priced(characters * GROK_TTS_USD_PER_CHARACTER);
}
