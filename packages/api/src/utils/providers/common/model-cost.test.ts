import { describe, expect, it } from "vitest";

import {
  calculateCostUsd,
  getModelCosts,
  grokImageCost,
  antigravityImageCost,
  grokReportedCost,
  openaiSpeechCost,
  sttCost,
  usdFromGrokTicks,
} from "./model-cost";

describe("Gemini API cost", () => {
  // Standard paid tier, https://aistudio.google.com/docs/pricing read 2026-12-11.
  it.each([
    ["google/gemini-3.5-flash-lite", 0.3, 0.03, 2.5],
    ["google/gemini-3.1-pro-preview", 2, 0.2, 12],
    ["gemini-3-flash-preview", 0.5, 0.05, 3],
  ])("prices %s from the list price", (model, input, cached, output) => {
    expect(
      calculateCostUsd(model, { inputTokens: 100_000, cachedInputTokens: 40_000, outputTokens: 10_000 }),
    ).toBeCloseTo((60_000 * input + 40_000 * cached + 10_000 * output) / 1_000_000, 10);
  });

  it("bills a Gemini 3.1 Pro prompt over 200k tokens at the long-context rate", () => {
    expect(
      calculateCostUsd("google/gemini-3.1-pro-preview", { inputTokens: 200_001, outputTokens: 1_000 }),
    ).toBeCloseTo((200_001 * 4 + 1_000 * 18) / 1_000_000, 10);
  });
});

describe("external decision model cost", () => {
  it.each([
    ["google/gemini-decision-1", 0.1],
    ["typesafe-ai/jev-1.14.0", 0.042],
    ["typesafe-ai/jev-latest", 0.042],
  ])("prices %s from input tokens only", (model, input) => {
    expect(calculateCostUsd(model, { inputTokens: 1_000_000, outputTokens: 20 })).toBeCloseTo(input, 10);
  });
});

describe("Grok cost", () => {
  it("converts provider ticks at 1e-10 USD", () => {
    expect(usdFromGrokTicks(500_000_000)).toBe(0.05);
    expect(usdFromGrokTicks(33_760_000)).toBeCloseTo(0.003376, 12);
  });

  // Fallback rows follow https://docs.x.ai/developers/pricing as read on 2026-11-13.
  it.each([
    ["grok-4.7", 2, 0.5, 6],
    ["grok/grok-4.7", 2, 0.5, 6],
    ["grok-4.6", 2, 0.5, 6],
    ["grok-4.5", 2, 0.3, 6],
    ["grok-4.7-build-fast", 4, 1, 12],
  ])("prices %s from the list price when the provider omitted the cost", (model, input, cached, output) => {
    expect(getModelCosts(model)).toMatchObject({ inputTokens: input, cachedInputTokens: cached, outputTokens: output });
    // 100k input of which 40k cached, 10k output, below the 200k long-context threshold.
    expect(
      calculateCostUsd(model, { inputTokens: 100_000, cachedInputTokens: 40_000, outputTokens: 10_000 }),
    ).toBeCloseTo((60_000 * input + 40_000 * cached + 10_000 * output) / 1_000_000, 10);
  });

  it("bills a Grok prompt of 200k tokens or more at the long-context rate for every token", () => {
    const usage = { inputTokens: 200_000, cachedInputTokens: 0, outputTokens: 10_000 };

    // Standard models double: 200k * $4/M + 10k * $12/M.
    expect(calculateCostUsd("grok-4.7", usage)).toBeCloseTo(0.92, 10);
    expect(calculateCostUsd("grok-4.7", { ...usage, inputTokens: 199_999 })).toBeCloseTo(0.459998, 10);
    // Grok 4.7 Fast goes from $4/$12 to $6/$18.
    expect(calculateCostUsd("grok-4.7-build-fast", usage)).toBeCloseTo(1.38, 10);
  });

  it("prefers reported image ticks and falls back to the catalog per-image price", () => {
    expect(grokImageCost("grok/grok-imagine-image-2.0", 2, 700_000_000)).toEqual({
      costUsd: 0.07,
      costSource: "provider",
      ticks: 700_000_000,
    });
    expect(grokImageCost("grok-imagine-image-2.0", 2)).toEqual({
      costUsd: 0.08,
      costSource: "pricing_table",
      ticks: 800_000_000,
    });
    expect(grokImageCost("grok-imagine-image-unknown", 1)).toBeUndefined();
    expect(grokImageCost("grok-imagine-image-quality", 1)).toBeUndefined();
    expect(grokImageCost("grok-imagine-image-2.0", 1, 0)?.costUsd).toBe(0);
  });

  it.each([
    ["1k", "low", 0.04],
    ["1.5k", "low", 0.05],
    ["2k", "low", 0.06],
    ["1k", "medium", 0.06],
    ["1.5k", "medium", 0.07],
    ["2k", "medium", 0.08],
  ])("estimates 2.0 output at %s/%s", (resolution, quality, expected) => {
    expect(grokImageCost("grok-imagine-image-2.0", 1, undefined, { resolution, quality })?.costUsd).toBe(expected);
  });

  it("estimates auto edits with medium output and reference-image charges", () => {
    expect(grokImageCost("grok-imagine-image-2.0", 2, undefined, {
      resolution: "2k", quality: "auto", inputImageCount: 2,
    })?.costUsd).toBe(0.18);
    expect(grokImageCost("grok-imagine-image-2.0", 1, undefined, { inputImageCount: 1 })?.costUsd).toBe(0.07);
    expect(grokImageCost("grok-imagine-image", 2, undefined, { resolution: "2k", inputImageCount: 1 })?.costUsd).toBe(0.042);
    expect(grokImageCost("grok-imagine-image-2.0", 1, undefined, { quality: "high" })).toBeUndefined();
  });

  it("reports video/voice cost only when xAI reported it", () => {
    expect(grokReportedCost(undefined)).toBeUndefined();
    expect(grokReportedCost(0)).toEqual({ costUsd: 0, costSource: "provider", ticks: 0 });
  });
});

describe("calculateCostUsd", () => {
  it.each([
    ["gpt-6.3-astra", 2],
    ["gpt-6.2-astra", 2],
    ["gpt-6.2-sol", 0.5],
    ["gpt-6-astra", 2.6],
    ["gpt-6.1-sol", 0.5],
    ["gpt-6.1-terra", 0.25],
    ["gpt-6-sol", 0.52],
    ["gpt-6-luna", 0.026],
    ["gpt-5.6-sol", 1.4],
    ["gpt-5.6-terra", 0.56],
    ["gpt-5.6-luna", 0.056],
  ])("prices %s fast input, cached input, cache writes and output", (model, expected) => {
    expect(calculateCostUsd(`openai/${model}`, {
      inputTokens: 160_000, cachedInputTokens: 100_000,
      cacheCreationInputTokens: 40_000, outputTokens: 10_000,
    }, "fast")).toBeCloseTo(expected, 10);
  });

  it("combines Fast API rates with long-context rates, not subscription usage multipliers", () => {
    expect(calculateCostUsd("openai/gpt-6.1-sol", {
      inputTokens: 300_000, cachedInputTokens: 200_000, outputTokens: 10_000,
    }, "fast")).toBeCloseTo(1.18, 10);
  });

  it("keeps standard pricing for omitted/flex tiers and Anthropic", () => {
    const usage = { inputTokens: 1_000, outputTokens: 1_000 };
    expect(calculateCostUsd("gpt-6.1-sol", usage)).toBeCloseTo(0.012, 10);
    expect(calculateCostUsd("gpt-6.1-sol", usage, "flex")).toBeCloseTo(0.012, 10);
    expect(calculateCostUsd("claude-sonnet-5-5", usage, "fast")).toBeCloseTo(0.012, 10);
  });

  it.each([
    [272_000, 2.77],
    [272_001, 5.51502],
  ])("Astra applies the long-context rate only above 272K (%i input)", (inputTokens, expected) => {
    expect(
      calculateCostUsd("openai/gpt-6-astra", { inputTokens, outputTokens: 1_000 }),
    ).toBeCloseTo(expected, 10);
  });
  it.each([
    [100_000, 0.0105],
    [100_001, 0.0525005],
  ])("Haiku 5.5 applies the over-100K prompt tier to the whole request (%i input)", (inputTokens, expected) => {
    expect(
      calculateCostUsd("anthropic/claude-haiku-5-5", { inputTokens, outputTokens: 1_000 }),
    ).toBeCloseTo(expected, 10);
  });
  it("Haiku 5.5 over-100K tier multiplies cache read and cache write rates by 5x", () => {
    // 50K uncached × $0.50 + 1K output × $2.50 + 200K cache read × $0.05 + 50K 1h cache write × $1.
    expect(
      calculateCostUsd("anthropic/claude-haiku-5-5", {
        inputTokens: 300_000,
        outputTokens: 1_000,
        cachedInputTokens: 200_000,
        cacheCreationInputTokens: 50_000,
      }),
    ).toBeCloseTo(0.0875, 10);
  });
  it.each([
    ["gpt-6.3-astra", 8, 40, 0.4, 10],
    ["gpt-6.2-astra", 8, 40, 0.4, 10],
    ["gpt-6.2-sol", 2, 10, 0.1, 2.5],
    ["gpt-6-astra", 10, 50, 1, 12.5],
    ["gpt-6.1-sol", 2, 10, 0.1, 2.5],
    ["gpt-6.1-terra", 1, 5, 0.05, 1.25],
    ["gpt-6-sol", 2, 10, 0.2, 2.5],
    ["gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
    ["gpt-5.6-sol", 5, 30, 0.5, 6.25],
    ["gpt-5.6-terra", 2, 12, 0.2, 2.5],
    ["gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
  ])(
    "%s official OpenAI rates",
    (model, inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens) => {
      expect(getModelCosts(model)).toEqual(
        expect.objectContaining({
          inputTokens,
          outputTokens,
          cachedInputTokens,
          ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
        }),
      );
      if (cacheCreationInputTokens === undefined) {
        expect(getModelCosts(model).cacheCreationInputTokens).toBeUndefined();
      }
    },
  );

  it.each([
    // Fable 5.1 은 cache read 만 0.025x 특례($0.25), 나머지 배율은 표준과 같다.
    ["claude-fable-5-2", 8, 40, 0.2, 16],
    ["claude-fable-5-1", 10, 50, 0.25, 20],
    ["claude-fable-5", 10, 50, 1, 20],
    ["claude-haiku-4-5", 1, 5, 0.1, 2],
    ["claude-sonnet-4-6", 3, 15, 0.3, 6],
    ["claude-opus-4-5", 5, 25, 0.5, 10],
    ["claude-opus-4-6", 5, 25, 0.5, 10],
    ["claude-opus-4-7", 5, 25, 0.5, 10],
    ["claude-opus-4-8", 5, 25, 0.5, 10],
    ["claude-opus-5", 5, 25, 0.5, 10],
    // Opus 5.5 는 cache read 만 0.05x 특례($0.20), cache write 배율은 표준(5m $5 / 1h $8).
    ["claude-opus-5-5", 4, 20, 0.2, 8],
    ["claude-opus-5-6", 4, 20, 0.2, 8],
    ["claude-sonnet-5", 2, 10, 0.2, 4],
    // Sonnet 5.5 는 2026-10-07 부터 cache read 0.05x($0.10), cache write 배율은 표준(5m $2.50 / 1h $4).
    ["claude-sonnet-5-5", 2, 10, 0.1, 4],
    ["claude-sonnet-5-6", 2, 10, 0.1, 4],
    ["claude-haiku-5-5", 0.1, 0.5, 0.01, 0.2],
  ])(
    "%s official Anthropic rates for 5m/1h cache writes",
    (model, inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens) => {
      expect(getModelCosts(model)).toMatchObject({
        inputTokens,
        outputTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
        cacheCreationInputTokens5m: inputTokens * 1.25,
        cacheCreationInputTokens1h: inputTokens * 2,
      });
    },
  );

  it("Claude Sonnet 5 는 introductory $2/$10 이 정식 단가라 날짜 분기 없이 고정된다", () => {
    expect(getModelCosts("claude-sonnet-5")).toEqual({
      inputTokens: 2,
      outputTokens: 10,
      cachedInputTokens: 0.2,
      cacheCreationInputTokens: 4,
      cacheCreationInputTokens5m: 2.5,
      cacheCreationInputTokens1h: 4,
    });
  });

  it("provider prefix 와 [1m] suffix 를 제거한 canonical model 로 가격을 찾는다", () => {
    expect(getModelCosts("anthropic/claude-fable-5")).toBe(getModelCosts("claude-fable-5"));
    expect(getModelCosts("anthropic/claude-fable-5-1[1m]")).toBe(getModelCosts("claude-fable-5-1"));
    expect(getModelCosts("anthropic/claude-sonnet-4-6[1m]")).toBe(
      getModelCosts("claude-sonnet-4-6"),
    );
    expect(getModelCosts("openai/gpt-6-astra")).toBe(getModelCosts("gpt-6-astra"));
    expect(getModelCosts("openai/gpt-5.6-sol")).toBe(getModelCosts("gpt-5.6-sol"));
  });

  it.each([
    ["gpt-6.3-astra", 8, 40, 0.4, 10, 4.47],
    ["gpt-6.2-astra", 8, 40, 0.4, 10, 4.47],
    ["gpt-6.2-sol", 2, 10, 0.1, 2.5, 1.1175],
    ["gpt-6-astra", 10, 50, 1, 12.5, 5.6125],
    ["gpt-6.1-sol", 2, 10, 0.1, 2.5, 1.1175],
    ["gpt-6.1-terra", 1, 5, 0.05, 1.25, 0.55875],
    ["gpt-6-sol", 2, 10, 0.2, 2.5, 1.1225],
    ["gpt-6-luna", 0.1, 0.5, 0.01, 0.125, 0.056125],
    ["gpt-5.6-sol", 5, 30, 0.5, 6.25, 3.30625],
    ["gpt-5.6-terra", 2, 12, 0.2, 2.5, 1.3225],
    ["gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25, 0.13225],
  ])(
    "%s applies published input, output, cache-read, and cache-write pricing",
    (model, inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens, expectedCost) => {
      expect(getModelCosts(model)).toMatchObject({
        inputTokens,
        outputTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
      });

      expect(
        calculateCostUsd(model, {
          inputTokens: 100_000,
          outputTokens: 100_000,
          cachedInputTokens: 50_000,
          cacheCreationInputTokens: 25_000,
        }),
      ).toBeCloseTo(expectedCost, 10);
    },
  );

  it.each([
    ["gpt-6.3-astra", 1.82],
    ["gpt-6.2-astra", 1.82],
    ["gpt-6.2-sol", 0.455],
    ["gpt-6-astra", 2.475],
    ["gpt-6.1-sol", 0.455],
    ["gpt-6.1-terra", 0.2275],
    ["gpt-6-sol", 0.495],
    ["gpt-6-luna", 0.02475],
    ["gpt-5.6-sol", 1.245],
    ["gpt-5.6-terra", 0.498],
    ["gpt-5.6-luna", 0.0498],
  ])("%s applies the published long-context surcharge", (model, expectedCost) => {
    expect(
      calculateCostUsd(model, {
        inputTokens: 300_000,
        outputTokens: 1_000,
        cachedInputTokens: 200_000,
      }),
    ).toBeCloseTo(expectedCost, 10);
  });

  it.each([
    ["gpt-6.3-astra", 2.02],
    ["gpt-6.2-astra", 2.02],
    ["gpt-6.2-sol", 0.505],
    ["gpt-6-astra", 2.725],
    ["gpt-6.1-sol", 0.505],
    ["gpt-6.1-terra", 0.2525],
    ["gpt-6-sol", 0.545],
    ["gpt-6-luna", 0.02725],
    ["gpt-5.6-sol", 1.37],
    ["gpt-5.6-terra", 0.548],
    ["gpt-5.6-luna", 0.0548],
  ])("%s applies the long-context input multiplier to cache writes", (model, expectedCost) => {
    expect(
      calculateCostUsd(model, {
        inputTokens: 300_000,
        outputTokens: 1_000,
        cachedInputTokens: 200_000,
        cacheCreationInputTokens: 50_000,
      }),
    ).toBeCloseTo(expectedCost, 10);
  });

  it("Anthropic cache read/write 를 전체 입력에서 분리해 각각 단가를 적용한다", () => {
    const cost = calculateCostUsd("claude-sonnet-4-6", {
      inputTokens: 1_917,
      outputTokens: 161,
      cachedInputTokens: 1_024,
      cacheCreationInputTokens: 0,
    });

    expect(cost).toBeCloseTo(0.0054012, 10);
  });

  it("Anthropic cache creation 은 subscription Claude Code 기본인 1시간 write 단가를 적용한다", () => {
    const cost = calculateCostUsd("claude-sonnet-4-6", {
      inputTokens: 1_992,
      outputTokens: 187,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 1_068,
    });

    expect(cost).toBeCloseTo(0.011985, 10);
  });

  it("Anthropic cache creation 의 5분/1시간 token breakdown 을 각각 계산한다", () => {
    const cost = calculateCostUsd("claude-sonnet-4-6", {
      inputTokens: 100_000,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 80_000,
      cacheCreationInputTokens5m: 30_000,
      cacheCreationInputTokens1h: 50_000,
    });

    expect(cost).toBeCloseTo(0.4725, 10);
  });

  it("Fable input/output/cache read/1h cache write 단가를 각각 적용한다", () => {
    expect(
      calculateCostUsd("claude-fable-5", {
        inputTokens: 100_000,
        outputTokens: 100_000,
        cachedInputTokens: 50_000,
        cacheCreationInputTokens: 25_000,
      }),
    ).toBeCloseTo(5.8, 10);
  });

  it("Fable 5.1 은 cache read 만 $0.25 로 계산하고 나머지 단가는 Fable 5 와 같다", () => {
    const usage = {
      inputTokens: 100_000,
      outputTokens: 100_000,
      cachedInputTokens: 50_000,
      cacheCreationInputTokens: 25_000,
    };
    // Fable 5: 5.8. cache read 50K 가 $1 → $0.25 로 바뀌면 0.05 → 0.0125 만큼 줄어든다.
    expect(calculateCostUsd("claude-fable-5-1", usage)).toBeCloseTo(5.7625, 10);
  });

  it("Opus 5.5 는 $4/$20 에 cache read 0.05x($0.20), 1h cache write $8 을 적용한다", () => {
    // uncached 30K*$4 + output 10K*$20 + cache read 50K*$0.20 + 1h write 20K*$8 = 0.12+0.2+0.01+0.16
    expect(
      calculateCostUsd("anthropic/claude-opus-5-5", {
        inputTokens: 100_000,
        outputTokens: 10_000,
        cachedInputTokens: 50_000,
        cacheCreationInputTokens1h: 20_000,
      }),
    ).toBeCloseTo(0.49, 10);
  });

  it("Fable 의 5분/1시간 cache write 단가도 구분한다", () => {
    expect(
      calculateCostUsd("claude-fable-5", {
        inputTokens: 100_000,
        outputTokens: 100_000,
        cachedInputTokens: 50_000,
        cacheCreationInputTokens: 25_000,
        cacheCreationInputTokens5m: 10_000,
        cacheCreationInputTokens1h: 15_000,
      }),
    ).toBeCloseTo(5.725, 10);
  });

  it("Sonnet 5 는 $2/$10 단가로 cost 를 계산한다", () => {
    const usage = {
      inputTokens: 100_000,
      outputTokens: 100_000,
      cachedInputTokens: 50_000,
      cacheCreationInputTokens: 25_000,
    };
    expect(calculateCostUsd("claude-sonnet-5", usage)).toBeCloseTo(1.16, 10);
  });

  it("legacy/원시 Anthropic usage 처럼 cache 가 input 보다 커도 음수 비용을 만들지 않는다", () => {
    const cost = calculateCostUsd("claude-sonnet-4-6", {
      inputTokens: 893,
      outputTokens: 161,
      cachedInputTokens: 1_024,
      cacheCreationInputTokens: 0,
    });

    expect(cost).toBeGreaterThan(0);
    expect(cost).toBeCloseTo(0.0027222, 10);
  });

  it("[1m] suffix 는 cost lookup 에서 strip 하고 long-context 할증은 붙이지 않는다", () => {
    const base = getModelCosts("claude-sonnet-4-6");
    const suffixed = getModelCosts("claude-sonnet-4-6[1m]");
    expect(suffixed).toBe(base);
    expect(suffixed.longContext).toBeUndefined();

    const usage = {
      inputTokens: 250_000,
      outputTokens: 1_000,
      cachedInputTokens: 200_000,
      cacheCreationInputTokens: 0,
    };
    expect(calculateCostUsd("claude-sonnet-4-6[1m]", usage)).toBeCloseTo(
      calculateCostUsd("claude-sonnet-4-6", usage),
      10,
    );
  });
});

describe("voice cost", () => {
  it("prices OpenAI speech by token type and transcription by minute; unknown models stay unpriced", () => {
    // The 6-second ballad clip: 226 text in, 66 text out, 131 audio out on gpt-realtime-2.1-mini.
    const usage = { inputTokens: 226, textTokens: 66, audioTokens: 131 };

    expect(openaiSpeechCost("gpt-realtime-2.1-mini", usage)?.costUsd).toBeCloseTo(0.0029, 4);
    expect(openaiSpeechCost("gpt-realtime-9", usage)).toBeUndefined();
    expect(sttCost("openai/gpt-4o-transcribe", 30)?.costUsd).toBeCloseTo(0.003, 6);
    expect(sttCost("openai/gpt-4o-transcribe", undefined)).toBeUndefined();
  });
});

describe("Antigravity(Gemini via agy) 단가", () => {
  it("Gemini Helium 은 $1.50/$7.50, cache read $0.075 를 적용한다", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 500_000 };

    expect(calculateCostUsd("antigravity/gemini-helium", usage)).toBeCloseTo(0.75 + 0.0375 + 7.5, 6);
    expect(calculateCostUsd("google/gemini-helium", usage)).toBeCloseTo(0.75 + 0.0375 + 7.5, 6);
    expect(getModelCosts("gemini-helium").longContext).toBeUndefined();
    expect(getModelCosts("gemini-helium").cacheCreationInputTokens).toBeUndefined();
  });

  it("Gemini 4 Hydrogen 은 $1.50/$7.50, cache read $0.075 를 적용한다", () => {
    expect(
      calculateCostUsd("antigravity/gemini-4-hydrogen", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cachedInputTokens: 500_000,
      }),
    ).toBeCloseTo(0.75 + 0.0375 + 7.5, 6);
  });

  it("Gemini 4 Neon 은 $3/$15, cache read $0.15, Carbon 은 $4/$20, cache read $0.20 을 적용한다", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 500_000 };

    expect(calculateCostUsd("antigravity/gemini-4-neon", usage)).toBeCloseTo(1.5 + 0.075 + 15, 6);
    expect(calculateCostUsd("antigravity/gemini-4-carbon", usage)).toBeCloseTo(2 + 0.1 + 20, 6);
  });

  it("antigravity/nano-banana 이미지는 출력 픽셀 수로 Nano Banana 3 해상도 등급 단가를 고르고, 크기를 모르면 1K 로 본다", () => {
    expect(antigravityImageCost({ width: 1024, height: 1024 })).toEqual({ costUsd: 0.0336, costSource: "pricing_table", tier: "1k" });
    expect(antigravityImageCost({ width: 1344, height: 756 }).tier).toBe("1k");
    expect(antigravityImageCost({ width: 2048, height: 2048 }).costUsd).toBeCloseTo(0.0504, 10);
    expect(antigravityImageCost({ width: 4096, height: 4096 }).costUsd).toBeCloseTo(0.1134, 10);
    expect(antigravityImageCost(undefined).tier).toBe("1k");
  });

  it("agy 가 보고하지 않는 cache write 는 단가가 없다", () => {
    expect(getModelCosts("gemini-4-hydrogen").cacheCreationInputTokens).toBeUndefined();
  });
});
