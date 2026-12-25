import { describe, expect, it } from "vitest";

import { resolveOpenAIConcurrencyConfig } from "./openai-transport-config";

describe("resolveOpenAIConcurrencyConfig", () => {
  it("uses the documented defaults and reads overrides, including 0 for unlimited", () => {
    expect(resolveOpenAIConcurrencyConfig({})).toEqual({
      maxConcurrencyPerToken: 20,
      maxQueueSize: 200,
      queueTimeoutMs: 90_000,
    });
    expect(
      resolveOpenAIConcurrencyConfig({
        QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN: "0",
        QGRID_OPENAI_MAX_QUEUE_SIZE: "0",
        QGRID_OPENAI_QUEUE_TIMEOUT_MS: "1500",
      }),
    ).toEqual({ maxConcurrencyPerToken: 0, maxQueueSize: 0, queueTimeoutMs: 1500 });
  });

  it.each([
    ["QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN", "-1"],
    ["QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN", ""],
    ["QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN", "2.5"],
    ["QGRID_OPENAI_MAX_QUEUE_SIZE", "many"],
    ["QGRID_OPENAI_QUEUE_TIMEOUT_MS", "0"],
    ["QGRID_OPENAI_QUEUE_TIMEOUT_MS", "9999999999"],
  ])("rejects %s=%j", (name, value) => {
    expect(() => resolveOpenAIConcurrencyConfig({ [name]: value })).toThrow(`Invalid ${name} value`);
  });
});
