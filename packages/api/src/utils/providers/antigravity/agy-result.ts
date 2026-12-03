/**
 * agy 턴 결과와 usage 매핑. ACP `session/prompt` 의 usage{inputTokens, cachedReadTokens, outputTokens,
 * thoughtTokens} 를 qgrid 표준 usage 로 바꾼다.
 */
import { type ProviderTokenUsageBreakdown } from "../common/provider-dispatcher";

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
}

/**
 * agy usage → qgrid 표준 usage.
 *
 * `input_tokens` 와 `cache_read_tokens` 는 서로 배타적인 카테고리다(Anthropic 과 같은 의미). qgrid 표준
 * inputTokens 는 "전체 입력(cache read 포함)" 이라 둘을 합친다. cache write 는 CLI 가 보고하지 않으므로 0. `output_tokens` 는 thinking 을 포함한다.
 */
export function toAgyUsageBreakdown(u: AgyUsage): ProviderTokenUsageBreakdown {
  const input = u.input_tokens ?? 0;
  const cacheRead = u.cache_read_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const totalInput = input + cacheRead;

  return {
    totalTokens: totalInput + output,
    inputTokens: totalInput,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: u.thinking_tokens ?? 0,
  };
}

export interface AgyResult {
  text: string;
  usage: ProviderTokenUsageBreakdown;
  durationMs: number;
  /** SUCCESS 또는 실패 사유(ERROR, ACP stopReason 대문자). SUCCESS 외는 isError. */
  status: string;
  errorMessage?: string;
  isError: boolean;
  /** 실패 사유가 quota/rate limit 로 읽히는 경우. dispatcher 가 quota 캐시를 비우고 정직한 quota 오류로 바꾼다. */
  quotaExhausted: boolean;
  conversationId?: string;
}

// 생성 중 quota 소진의 정확한 오류 문구는 확인되지 않았다. 보수적으로 quota/rate limit 계열 문구만
// quota 로 분류하고, 나머지는 일반 provider 오류로 둔다.
export const AGY_QUOTA_EXHAUSTED_RE =
  /quota|rate[ -]?limit|resource[ _-]?exhausted|usage limit|\b429\b/i;
