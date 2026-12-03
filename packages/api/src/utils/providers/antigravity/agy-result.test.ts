import { describe, expect, it } from "vitest";

import { AGY_QUOTA_EXHAUSTED_RE, toAgyUsageBreakdown } from "./agy-result";

describe("agy result mapping", () => {
  it("usage 매핑: input 과 cache_read 는 배타 카테고리라 합쳐 전체 입력으로, thinking 은 reasoning 으로", () => {
    // 멀티턴 2턴째 실측값: input(4381)과 cache_read(16289)는 겹치지 않는다.
    expect(
      toAgyUsageBreakdown({
        input_tokens: 4381,
        output_tokens: 126,
        thinking_tokens: 86,
        cache_read_tokens: 16289,
      }),
    ).toEqual({
      totalTokens: 20796,
      inputTokens: 20670,
      cachedInputTokens: 16289,
      cacheCreationInputTokens: 0,
      outputTokens: 126,
      reasoningOutputTokens: 86,
    });
    expect(toAgyUsageBreakdown({})).toEqual({
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
  });

  it("quota·rate limit 계열 문구만 quota 소진으로 본다", () => {
    expect(AGY_QUOTA_EXHAUSTED_RE.test("RESOURCE_EXHAUSTED: weekly quota exceeded")).toBe(true);
    expect(AGY_QUOTA_EXHAUSTED_RE.test("429 Too Many Requests")).toBe(true);
    expect(AGY_QUOTA_EXHAUSTED_RE.test("model returned an empty response")).toBe(false);
  });
});
