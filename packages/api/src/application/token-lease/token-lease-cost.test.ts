import { describe, expect, it } from "vitest";

import {
  aggregateLeaseModelUsages,
  normalizeLeaseModelName,
  roundQuotaPct,
} from "./token-lease-cost";

describe("token-lease-cost", () => {
  it("normalizes anthropic model names by stripping provider prefix and date suffix", () => {
    expect(normalizeLeaseModelName("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(normalizeLeaseModelName("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeLeaseModelName("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  });

  it("rounds quota percentages safely and clamps to 0..100", () => {
    expect(roundQuotaPct(null)).toBeNull();
    expect(roundQuotaPct(undefined)).toBeNull();
    expect(roundQuotaPct(Number.NaN)).toBeNull();
    expect(roundQuotaPct(12.6)).toBe(13);
    expect(roundQuotaPct(-5)).toBe(0);
    expect(roundQuotaPct(120)).toBe(100);
  });

  it("aggregates per-model usage with total input semantics and cache tiers", () => {
    const agg = aggregateLeaseModelUsages([
      {
        model: "claude-haiku-4-5-20251001",
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 200_000,
        cacheCreationTokens: 50_000,
        cacheCreation5mTokens: 50_000,
        cacheCreation1hTokens: 0,
        turnCount: 3,
      },
      {
        model: "claude-haiku-4-5-20251001",
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        turnCount: 2,
      },
    ]);

    // totalInput = nonCached (200k) + cacheRead (200k) + cacheCreation (50k) = 450k
    expect(agg.inputTokens).toBe(450_000);
    expect(agg.outputTokens).toBe(20_000);
    expect(agg.cacheReadTokens).toBe(200_000);
    expect(agg.cacheCreationTokens).toBe(50_000);
    expect(agg.turnCount).toBe(5);
    expect(agg.modelUsage).toHaveLength(1);
    expect(agg.costUsd).toBeGreaterThan(0);
    expect(agg.modelUsage[0]?.costUsd).toBe(agg.costUsd);
  });
});
