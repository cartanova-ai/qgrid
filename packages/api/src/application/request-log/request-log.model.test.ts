import { randomUUID } from "node:crypto";

import { Client, type ClientConfig } from "pg";
import { Sonamu } from "sonamu";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { afterQuery, finishRunAborted, finishRunWithError } from "../qgrid/qgrid-run-lifecycle";
import { type QueryOutput } from "../qgrid/qgrid.types";
import { providerOfModelName, RequestLogModel, UNKNOWN_MEDIA_COST_PREDICATE } from "./request-log.model";

describe("request-log provider inference", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["grok/grok-4.7", "grok"],
    ["grok/grok-imagine-image-quality", "grok"],
    ["openai/gpt-6-sol", "openai"],
    ["anthropic/claude-opus-5-5", "anthropic"],
    ["gpt-5.4", "unknown"],
    ["xai/grok-4.7", "unknown"],
    [null, "unknown"],
  ] as const)("%s -> %s", (model, provider) => {
    expect(providerOfModelName(model)).toBe(provider);
  });

  it("groups grok rows under their own provider in recent stats", async () => {
    const raw = vi.fn(async () => ({
      rows: [
        { prefix: "grok", requests: "2", errors: "1", input_tokens: "10", cache_read_tokens: "4" },
        { prefix: "openai", requests: "1", errors: "0", input_tokens: "5", cache_read_tokens: "0" },
      ],
    }));
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { knex: { raw: typeof raw } } },
      "getPuri",
    ).mockReturnValue({ knex: { raw } });

    await expect(RequestLogModel.providerStatsSince(new Date(0))).resolves.toEqual([
      { provider: "grok", requests: 2, errors: 1, inputTokens: 10, cacheReadTokens: 4 },
      { provider: "openai", requests: 1, errors: 0, inputTokens: 5, cacheReadTokens: 0 },
    ]);
    expect(raw).toHaveBeenCalledTimes(1);
  });
});

function mockQueryBuilder(rows: unknown[]) {
  const chain = {
    select: vi.fn(() => chain),
    where: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    first: vi.fn(async () => rows[0]),
  };
  return chain;
}

function mockTransactionalWritePuri(transactionPuri: unknown) {
  const transaction = vi.fn(
    async (callback: (trx: unknown) => Promise<unknown>) => callback({}),
  );
  const rootPuri = { knex: { transaction } };
  vi.spyOn(
    RequestLogModel as unknown as { getPuri: (preset: "w") => unknown },
    "getPuri",
  )
    .mockReturnValueOnce(rootPuri)
    .mockReturnValue(transactionPuri);
  return transaction;
}

function mockToolsViewQuery(row: { tools: unknown } | undefined) {
  const chain = mockQueryBuilder(row === undefined ? [] : [row]);
  const from = vi.fn(() => chain);
  vi.spyOn(
    RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
    "getPuri",
  ).mockReturnValue({ from });
  return { chain, from };
}

describe("RequestLogModel TTFT", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the first non-null generate-step ttft", async () => {
    const chain = mockQueryBuilder([{ ttft_ms: 42 }]);
    const from = vi.fn(() => chain);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    await expect(RequestLogModel.firstGenerateStepTtft(7)).resolves.toBe(42);

    expect(from).toHaveBeenCalledWith("request_log_steps");
    expect(chain.where).toHaveBeenCalledWith("request_log_id", 7);
    expect(chain.where).toHaveBeenCalledWith("type", "generate");
    expect(chain.where).toHaveBeenCalledWith("ttft_ms", "!=", null);
    expect(chain.orderBy).toHaveBeenNthCalledWith(1, "step_index", "asc");
    expect(chain.orderBy).toHaveBeenNthCalledWith(2, "id", "asc");
  });

  it("returns null when no generate step has ttft", async () => {
    const from = vi.fn(() => mockQueryBuilder([]));
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    await expect(RequestLogModel.firstGenerateStepTtft(7)).resolves.toBeNull();
  });

  it("stores server-derived ttft_ms during finishRun", async () => {
    const updateChain = { where: vi.fn(), update: vi.fn(async () => 1) };
    updateChain.where.mockReturnValue(updateChain);
    const from = vi.fn(() => updateChain);
    vi.spyOn(RequestLogModel, "firstGenerateStepTtft").mockResolvedValue(55);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    await RequestLogModel.finishRun(7, { status: "error", error_message: "boom" });

    expect(from).toHaveBeenCalledWith("request_logs");
    expect(updateChain.where).toHaveBeenCalledWith("id", 7);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        error_message: "boom",
        ttft_ms: 55,
      }),
    );
  });

  it("stores zero during finishRun when no generate step has ttft", async () => {
    const updateChain = { where: vi.fn(), update: vi.fn(async () => 1) };
    updateChain.where.mockReturnValue(updateChain);
    const from = vi.fn(() => updateChain);
    vi.spyOn(RequestLogModel, "firstGenerateStepTtft").mockResolvedValue(null);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    await RequestLogModel.finishRun(7, { status: "error", error_message: "boom" });

    expect(updateChain.where).toHaveBeenCalledWith("id", 7);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        ttft_ms: 0,
      }),
    );
  });

  it("prefers an explicit ttft_ms for runs without generate steps", async () => {
    const updateChain = { where: vi.fn(), update: vi.fn(async () => 1) };
    updateChain.where.mockReturnValue(updateChain);
    const from = vi.fn(() => updateChain);
    const derived = vi.spyOn(RequestLogModel, "firstGenerateStepTtft").mockResolvedValue(55);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    await RequestLogModel.finishRun(7, { status: "error", error_message: "boom", ttft_ms: 240 });

    expect(updateChain.where).toHaveBeenCalledWith("id", 7);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({ ttft_ms: 240 }));
    expect(derived).not.toHaveBeenCalled();
  });

  it("replaces a blank error_message with a non-empty fallback during finishRun", async () => {
    const updateChain = { where: vi.fn(), update: vi.fn(async () => 1) };
    updateChain.where.mockReturnValue(updateChain);
    const from = vi.fn(() => updateChain);
    vi.spyOn(RequestLogModel, "firstGenerateStepTtft").mockResolvedValue(null);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    await RequestLogModel.finishRun(7, { status: "error", error_message: "" });

    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        error_message: "Unknown error",
      }),
    );
  });
});

describe("RequestLogModel toolsView", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a display-ready required-first contract from the decoded JSONB value", async () => {
    const tools = [
      {
        name: "search",
        description: "Search indexed records",
        inputSchema: {
          type: "object",
          properties: {
            optionalEmpty: { type: "string", default: "" },
            requiredEnum: {
              enum: ["one", "two", "three", "four", "five", "six", "seven", "eight"],
              description: "Search mode",
            },
            requiredFalse: { type: "boolean", default: false },
            requiredZero: { type: "integer", default: 0 },
            optionalNull: { type: ["string", "null"], default: null, description: 42 },
            optionalAbsent: { type: "string", description: "Optional note" },
          },
          required: ["requiredEnum", "requiredFalse", "requiredZero"],
        },
      },
      {
        name: "ping",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
      },
    ];
    const { chain, from } = mockToolsViewQuery({ tools });

    await expect(RequestLogModel.toolsView(7)).resolves.toEqual([
      {
        name: "search",
        description: "Search indexed records",
        parameterCount: 6,
        inputZod: [
          "z.object({",
          '  requiredEnum: z.enum(["one", "two", "three", "four", "five", "six" /* +2 */]),',
          "  requiredFalse: z.boolean(), // default=false",
          "  requiredZero: z.number(), // default=0",
          '  optionalEmpty: z.string().optional(), // default=""',
          "  optionalNull: z.union([z.string(), z.null()]).optional(), // default=null",
          "  optionalAbsent: z.string().optional(),",
          "})",
        ].join("\n"),
        fullInputZod: [
          "z.object({",
          '  requiredEnum: z.enum(["one", "two", "three", "four", "five", "six", "seven", "eight"]),',
          "  requiredFalse: z.boolean(), // default=false",
          "  requiredZero: z.number(), // default=0",
          '  optionalEmpty: z.string().optional(), // default=""',
          "  optionalNull: z.union([z.string(), z.null()]).optional(), // default=null",
          "  optionalAbsent: z.string().optional(),",
          "})",
        ].join("\n"),
      },
      {
        name: "ping",
        parameterCount: 1,
        inputZod: ["z.object({", "  message: z.string(),", "})"].join("\n"),
      },
    ]);

    expect(from).toHaveBeenCalledWith("request_logs");
    expect(chain.select).toHaveBeenCalledWith({ tools: "request_logs.tools" });
    expect(chain.where).toHaveBeenCalledWith("request_logs.id", 7);
    expect(chain.first).toHaveBeenCalledTimes(1);
  });

  it("defensively decodes string storage without changing the view contract", async () => {
    mockToolsViewQuery({
      tools: JSON.stringify([
        {
          name: "lookup",
          description: "Look up one record",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
      ]),
    });

    await expect(RequestLogModel.toolsView(11)).resolves.toEqual([
      {
        name: "lookup",
        description: "Look up one record",
        parameterCount: 1,
        inputZod: ["z.object({", "  id: z.string(),", "})"].join("\n"),
      },
    ]);
  });

  // inputSchema 는 QgridTool 상 z.unknown() 이라 키 누락·null 도 wire 검증을 통과한다.
  // 하나가 터지면 map 전체가 죽어 그 요청의 tool 계약이 통째로 사라지므로 개별 정규화한다.
  it("renders unusable input schemas without failing the entire tool contract", async () => {
    mockToolsViewQuery({
      tools: [
        { name: "unknown_input", inputSchema: {} },
        { name: "empty_object_input", inputSchema: { type: "object" } },
        { name: "string_input", inputSchema: { type: "string" } },
        { name: "null_input", inputSchema: null },
        { name: "absent_input" },
      ],
    });

    await expect(RequestLogModel.toolsView(13)).resolves.toEqual([
      {
        name: "unknown_input",
        parameterCount: 0,
        inputZod: "z.unknown()",
      },
      {
        name: "empty_object_input",
        parameterCount: 0,
        inputZod: "z.object({})",
      },
      {
        name: "string_input",
        parameterCount: 0,
        inputZod: "z.string()",
      },
      {
        name: "null_input",
        parameterCount: 0,
        inputZod: "z.unknown()",
      },
      {
        name: "absent_input",
        parameterCount: 0,
        inputZod: "z.unknown()",
      },
    ]);
  });

  it.each([
    ["a missing row", undefined],
    ["null tools", { tools: null }],
    ["an empty decoded array", { tools: [] }],
    ["empty stored text", { tools: "" }],
    ["invalid stored JSON", { tools: "{broken" }],
  ])("returns an empty view for %s", async (_label, row) => {
    mockToolsViewQuery(row);

    await expect(RequestLogModel.toolsView(12)).resolves.toEqual([]);
  });
});

describe("RequestLogModel run lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps legacy external runs unstructured when metadata is omitted", async () => {
    const ubRegister = vi.fn();
    const transaction = vi.fn(
      async (cb: (trx: { ubUpsert: () => Promise<number[]> }) => Promise<number>) =>
        cb({ ubUpsert: vi.fn(async () => [16]) }),
    );
    vi.spyOn(
      RequestLogModel as unknown as {
        getPuri: () => { ubRegister: typeof ubRegister; transaction: typeof transaction };
      },
      "getPuri",
    ).mockReturnValue({ ubRegister, transaction });

    await RequestLogModel.createRun({ user_prompt: "plain text" });

    expect(ubRegister).toHaveBeenCalledWith(
      "request_logs",
      expect.objectContaining({ is_structured: false, json_schema: null }),
    );
  });

  it("stores the requested model and attached tools but no serving model when a run starts", async () => {
    const ubRegister = vi.fn();
    const transaction = vi.fn(
      async (cb: (trx: { ubUpsert: () => Promise<number[]> }) => Promise<number>) =>
        cb({ ubUpsert: vi.fn(async () => [17]) }),
    );
    vi.spyOn(
      RequestLogModel as unknown as {
        getPuri: () => { ubRegister: typeof ubRegister; transaction: typeof transaction };
      },
      "getPuri",
    ).mockReturnValue({ ubRegister, transaction });

    await expect(
      RequestLogModel.createRun({
        user_prompt: "hi",
        requested_model_name: "openai/gpt-5-codex",
        is_structured: true,
        json_schema: '{"type":"object"}',
        tools: [{ name: "getWeather", description: "Get weather", inputSchema: { type: "object" } }],
      }),
    ).resolves.toBe(17);

    expect(ubRegister).toHaveBeenCalledWith(
      "request_logs",
      expect.objectContaining({
        status: "running",
        requested_model_name: "openai/gpt-5-codex",
        model_name: null,
        is_structured: true,
        json_schema: '{"type":"object"}',
        tools: [{ name: "getWeather", description: "Get weather", inputSchema: { type: "object" } }],
      }),
    );
  });

  it("finds only stale unresolved tool-wait candidates through Puri", async () => {
    const candidateChain = {
      distinct: vi.fn(),
      join: vi.fn(),
      select: vi.fn(),
      where: vi.fn(),
      orderBy: vi.fn(),
      limit: vi.fn(async () => [{ id: 7 }]),
    };
    candidateChain.distinct.mockReturnValue(candidateChain);
    candidateChain.join.mockReturnValue(candidateChain);
    candidateChain.select.mockReturnValue(candidateChain);
    candidateChain.where.mockReturnValue(candidateChain);
    candidateChain.orderBy.mockReturnValue(candidateChain);
    const from = vi.fn(() => candidateChain);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => { from: typeof from } },
      "getPuri",
    ).mockReturnValue({ from });

    const threshold = new Date("2026-07-23T00:00:00.000Z");
    await expect(
      RequestLogModel.findStaleToolWaitingRunCandidates(threshold, 100),
    ).resolves.toEqual([7]);

    expect(candidateChain.distinct).toHaveBeenCalledWith("request_logs.id");
    expect(candidateChain.join).toHaveBeenCalledWith(
      "request_log_steps",
      "request_logs.id",
      "request_log_steps.request_log_id",
    );
    expect(candidateChain.where).toHaveBeenCalledWith("request_logs.status", "running");
    expect(candidateChain.where).toHaveBeenCalledWith("request_log_steps.type", "tool_call");
    expect(candidateChain.where).toHaveBeenCalledWith(
      "request_log_steps.created_at",
      "<",
      threshold,
    );
    expect(candidateChain.where).toHaveBeenCalledWith("request_log_steps.tool_result", null);
    expect(candidateChain.where).toHaveBeenCalledWith("request_log_steps.error", null);
    expect(candidateChain.orderBy).toHaveBeenCalledWith("request_logs.id", "asc");
    expect(candidateChain.limit).toHaveBeenCalledWith(100);
  });

  it("closes only live and stt runs still running past the threshold", async () => {
    const chain = { from: vi.fn(), where: vi.fn(), whereIn: vi.fn(), update: vi.fn(async () => 2) };
    chain.from.mockReturnValue(chain);
    chain.where.mockReturnValue(chain);
    chain.whereIn.mockReturnValue(chain);
    vi.spyOn(
      RequestLogModel as unknown as { getPuri: () => typeof chain },
      "getPuri",
    ).mockReturnValue(chain);
    const threshold = new Date("2026-11-10T00:00:00.000Z");

    await expect(RequestLogModel.expireStaleLiveRuns(threshold, "server stopped")).resolves.toBe(2);

    expect(chain.from).toHaveBeenCalledWith("request_logs");
    expect(chain.whereIn).toHaveBeenCalledWith("media_kind", ["live", "stt"]);
    expect(chain.where).toHaveBeenCalledWith("status", "running");
    expect(chain.where).toHaveBeenCalledWith("created_at", "<", threshold);
    expect(chain.update).toHaveBeenCalledWith({ status: "error", error_message: "server stopped" });
  });

  it("expires stale candidates independently", async () => {
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-07-23T01:00:00.000Z").getTime());
    const findCandidates = vi
      .spyOn(RequestLogModel, "findStaleToolWaitingRunCandidates")
      .mockResolvedValue([7, 8]);
    const tryExpire = vi
      .spyOn(RequestLogModel, "tryExpireStaleToolWaitingRun")
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await expect(
      RequestLogModel.expireStaleToolWaitingRuns(60_000, "stale tool run"),
    ).resolves.toEqual([7]);

    const threshold = new Date("2026-07-23T00:59:00.000Z");
    expect(findCandidates).toHaveBeenCalledWith(threshold, 100);
    expect(tryExpire).toHaveBeenNthCalledWith(1, 7, threshold, "stale tool run");
    expect(tryExpire).toHaveBeenNthCalledWith(2, 8, threshold, "stale tool run");
  });

  it("expires one stale run only after locking and rechecking its unresolved tool call", async () => {
    const unresolvedChain = {
      select: vi.fn(),
      where: vi.fn(),
      first: vi.fn(async () => ({ id: 101 })),
    };
    unresolvedChain.select.mockReturnValue(unresolvedChain);
    unresolvedChain.where.mockReturnValue(unresolvedChain);

    const aggregateChain = {
      select: vi.fn(),
      where: vi.fn(),
    };
    aggregateChain.select.mockReturnValue(aggregateChain);
    aggregateChain.where
      .mockReturnValueOnce(aggregateChain)
      .mockResolvedValueOnce([
        {
          id: 1,
          step_index: 0,
          input_tokens: 10,
          output_tokens: 2,
          cache_read_tokens: 3,
          cache_creation_tokens: 4,
          cache_creation_5m_tokens: 1,
          cache_creation_1h_tokens: 3,
          duration_ms: 90,
          ttft_ms: 15,
          fallback_count: 1,
          cost_usd: 250,
          cost_source: "provider",
        },
      ]);

    const updateChain = {
      where: vi.fn(),
      update: vi.fn(async () => 1),
    };
    updateChain.where.mockReturnValue(updateChain);

    const from = vi
      .fn()
      .mockReturnValueOnce(unresolvedChain)
      .mockReturnValueOnce(aggregateChain)
      .mockReturnValueOnce(updateChain);
    const raw = vi.fn(async () => ({ rows: [{ acquired: true }] }));
    const transaction = mockTransactionalWritePuri({ knex: { raw }, from });

    await expect(
      RequestLogModel.tryExpireStaleToolWaitingRun(
        7,
        new Date("2026-07-23T00:00:00.000Z"),
        "stale tool run",
      ),
    ).resolves.toBe(true);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(raw).toHaveBeenCalledWith("SELECT pg_try_advisory_xact_lock(?, ?) AS acquired", [
      718,
      7,
    ]);
    expect(raw.mock.invocationCallOrder[0]).toBeLessThan(
      unresolvedChain.first.mock.invocationCallOrder[0]!,
    );
    expect(unresolvedChain.where).toHaveBeenCalledWith("tool_result", null);
    expect(unresolvedChain.where).toHaveBeenCalledWith("error", null);
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        error_message: "stale tool run",
        input_tokens: 10,
        output_tokens: 2,
        cache_read_tokens: 3,
        cache_creation_tokens: 4,
        duration_ms: 90,
        fallback_count: 1,
        cost_usd: 250,
        cost_source: "provider",
        ttft_ms: 15,
      }),
    );
  });

  it("backfills model_name from the latest completed generate step when expiring a stale run", async () => {
    const unresolvedChain = {
      select: vi.fn(),
      where: vi.fn(),
      first: vi.fn(async () => ({ id: 101 })),
    };
    unresolvedChain.select.mockReturnValue(unresolvedChain);
    unresolvedChain.where.mockReturnValue(unresolvedChain);

    const aggregateChain = {
      select: vi.fn(),
      where: vi.fn(),
    };
    aggregateChain.select.mockReturnValue(aggregateChain);
    aggregateChain.where.mockReturnValueOnce(aggregateChain).mockResolvedValueOnce([
      {
        id: 2,
        step_index: 2,
        model_name: "openai/gpt-6-luna",
        input_tokens: 20,
        output_tokens: 5,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cache_creation_5m_tokens: null,
        cache_creation_1h_tokens: null,
        duration_ms: 80,
        ttft_ms: 12,
        fallback_count: 0,
        cost_usd: 100,
        cost_source: "pricing_table",
      },
      {
        id: 1,
        step_index: 0,
        model_name: "openai/gpt-6-sol",
        input_tokens: 10,
        output_tokens: 3,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cache_creation_5m_tokens: null,
        cache_creation_1h_tokens: null,
        duration_ms: 50,
        ttft_ms: 10,
        fallback_count: 0,
        cost_usd: 50,
        cost_source: "pricing_table",
      },
    ]);

    const updateChain = {
      where: vi.fn(),
      update: vi.fn(async () => 1),
    };
    updateChain.where.mockReturnValue(updateChain);

    const from = vi
      .fn()
      .mockReturnValueOnce(unresolvedChain)
      .mockReturnValueOnce(aggregateChain)
      .mockReturnValueOnce(updateChain);
    const raw = vi.fn(async () => ({ rows: [{ acquired: true }] }));
    mockTransactionalWritePuri({ knex: { raw }, from });

    await expect(
      RequestLogModel.tryExpireStaleToolWaitingRun(
        7,
        new Date("2026-07-23T00:00:00.000Z"),
        "stale tool run",
      ),
    ).resolves.toBe(true);

    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        model_name: "openai/gpt-6-luna",
        ttft_ms: 10,
      }),
    );
  });

  it("uses backfilled step model_name for pricing fallback when parent model_name is null", async () => {
    const unresolvedChain = {
      select: vi.fn(),
      where: vi.fn(),
      first: vi.fn(async () => ({ id: 101 })),
    };
    unresolvedChain.select.mockReturnValue(unresolvedChain);
    unresolvedChain.where.mockReturnValue(unresolvedChain);

    const aggregateChain = {
      select: vi.fn(),
      where: vi.fn(),
    };
    aggregateChain.select.mockReturnValue(aggregateChain);
    aggregateChain.where.mockReturnValueOnce(aggregateChain).mockResolvedValueOnce([
      {
        id: 1,
        step_index: 0,
        model_name: "anthropic/claude-sonnet-4-6",
        input_tokens: 1_000,
        output_tokens: 1_000,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cache_creation_5m_tokens: null,
        cache_creation_1h_tokens: null,
        duration_ms: 50,
        ttft_ms: 10,
        fallback_count: 0,
        cost_usd: 0,
        cost_source: null,
      },
    ]);

    const parentRunChain = {
      select: vi.fn(),
      where: vi.fn(),
      first: vi.fn(async () => ({ token_name: "anthropic/test", model_name: null })),
    };
    parentRunChain.select.mockReturnValue(parentRunChain);
    parentRunChain.where.mockReturnValue(parentRunChain);

    const updateChain = {
      where: vi.fn(),
      update: vi.fn(async () => 1),
    };
    updateChain.where.mockReturnValue(updateChain);

    const from = vi
      .fn()
      .mockReturnValueOnce(unresolvedChain)
      .mockReturnValueOnce(aggregateChain)
      .mockReturnValueOnce(parentRunChain)
      .mockReturnValueOnce(updateChain);
    const raw = vi.fn(async () => ({ rows: [{ acquired: true }] }));
    mockTransactionalWritePuri({ knex: { raw }, from });

    await expect(
      RequestLogModel.tryExpireStaleToolWaitingRun(
        7,
        new Date("2026-07-23T00:00:00.000Z"),
        "stale tool run",
      ),
    ).resolves.toBe(true);

    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        model_name: "anthropic/claude-sonnet-4-6",
        cost_usd: 18_000,
        cost_source: "pricing_table",
      }),
    );
  });

  it("skips a stale candidate when a follow-up already holds its lock", async () => {
    const from = vi.fn();
    const raw = vi.fn(async () => ({ rows: [{ acquired: false }] }));
    const transaction = mockTransactionalWritePuri({ knex: { raw }, from });

    await expect(
      RequestLogModel.tryExpireStaleToolWaitingRun(
        7,
        new Date("2026-07-23T00:00:00.000Z"),
        "stale tool run",
      ),
    ).resolves.toBe(false);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it("serializes a tool follow-up with stale cleanup in one transaction", async () => {
    const runChain = {
      select: vi.fn(),
      where: vi.fn(),
      first: vi.fn(async () => ({ status: "running" })),
    };
    runChain.select.mockReturnValue(runChain);
    runChain.where.mockReturnValue(runChain);

    const maxChain = {
      select: vi.fn(),
      where: vi.fn(),
      first: vi.fn(async () => ({ max_step: 4 })),
    };
    maxChain.select.mockReturnValue(maxChain);
    maxChain.where.mockReturnValue(maxChain);

    const from = vi.fn().mockReturnValueOnce(runChain).mockReturnValueOnce(maxChain);
    const raw = vi.fn(async () => undefined);
    const transaction = mockTransactionalWritePuri({ knex: { raw }, from });

    await expect(
      RequestLogModel.continueToolRun(7, [
        { toolCallId: "call-1", output: "sunny" },
        { toolCallId: "call-2", output: "failed", isError: true },
      ]),
    ).resolves.toBe(5);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(raw).toHaveBeenNthCalledWith(1, "SELECT pg_advisory_xact_lock(?, ?)", [718, 7]);
    expect(raw.mock.invocationCallOrder[0]).toBeLessThan(runChain.first.mock.invocationCallOrder[0]!);
    expect(raw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("UPDATE request_log_steps AS s"),
      ["call-1", "sunny", null, "call-2", null, "failed", 7],
    );
  });

  it.each(["error", "aborted"])("reopens a run that ended as %s for a retry", async (status) => {
    const chain = Object.assign(mockQueryBuilder([{ status, max_step: 0 }]), {
      update: vi.fn(async () => 1),
    });
    const raw = vi.fn(async () => undefined);
    mockTransactionalWritePuri({ knex: { raw }, from: vi.fn(() => chain) });

    await expect(
      RequestLogModel.continueToolRun(7, [{ toolCallId: "call-1", output: "sunny" }]),
    ).resolves.toBe(1);
    expect(chain.update).toHaveBeenCalledWith({ status: "running", error_message: null });
  });
});

describe("RequestLogModel cost provenance", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * totalCost 는 저장된 비용을 SQL SUM 한 번으로 합산한다.
   * @param confirmedTotal SUM 쿼리가 돌려줄 micro-USD 합계
   */
  function mockTotalCostQuery(confirmedTotal: number, unknownImageCostCount = 0, unknownCostCount = 0) {
    // subset qb 는 SELECT 를 비우고(clear) 집계 컬럼만 다시 얹는다 — 구현과 같은 체인.
    const sumChain = {
      where: vi.fn(),
      whereIn: vi.fn(),
      whereRaw: vi.fn(),
      clear: vi.fn(),
      select: vi.fn(),
      first: vi.fn(async () => ({ total: confirmedTotal, unknownImageCostCount, unknownCostCount })),
    };
    sumChain.where.mockReturnValue(sumChain);
    sumChain.whereIn.mockReturnValue(sumChain);
    sumChain.whereRaw.mockReturnValue(sumChain);
    sumChain.clear.mockReturnValue(sumChain);
    sumChain.select.mockReturnValue(sumChain);

    const getSubsetQueries = vi.fn().mockReturnValue({ qb: sumChain });
    vi.spyOn(
      RequestLogModel as unknown as { getSubsetQueries: typeof getSubsetQueries },
      "getSubsetQueries",
    ).mockImplementation(getSubsetQueries);
    return { sumChain, getSubsetQueries };
  }

  it("uses exact stored cost for rows with a cost source", async () => {
    mockTotalCostQuery(3_000);

    await expect(RequestLogModel.totalCost()).resolves.toEqual({
      usd: 0.003,
      unknownImageCostCount: 0,
      unknownCostCount: 0,
    });
  });

  it("counts unpriced non-token media rows separately from unknown image costs", async () => {
    const { sumChain } = mockTotalCostQuery(3_000, 2, 3);

    await expect(RequestLogModel.totalCost()).resolves.toEqual({
      usd: 0.003,
      unknownImageCostCount: 2,
      unknownCostCount: 3,
    });
    const selected = sumChain.select.mock.calls[0]?.[0];
    expect(selected).toHaveProperty("unknownCostCount");
  });

  it("limits the unknown media predicate to succeeded, unpriced, zero-token non-image rows", () => {
    for (const clause of [
      "request_logs.status = 'succeeded'",
      "request_logs.cost_usd IS NULL",
      "request_logs.cost_source IS NULL",
      "request_logs.is_image_generation = false",
      "request_logs.input_tokens = 0",
      "request_logs.output_tokens = 0",
    ]) {
      expect(UNKNOWN_MEDIA_COST_PREDICATE).toContain(clause);
    }
  });

  it("sums stored costs in one SQL query without re-pricing source-less rows", async () => {
    const { sumChain, getSubsetQueries } = mockTotalCostQuery(3_000);

    await RequestLogModel.totalCost();

    expect(getSubsetQueries).toHaveBeenCalledTimes(1);
    expect(sumChain.select).toHaveBeenCalledTimes(1);
    expect(sumChain.whereRaw).not.toHaveBeenCalled();
  });

  it("applies list filters so totals match the filtered list", async () => {
    const { sumChain } = mockTotalCostQuery(0);

    await RequestLogModel.totalCost({
      num: 0,
      page: 1,
      project_name: "deti",
      token_name: "openai/yds",
      model_name: "openai/gpt-5.5",
    });

    expect(sumChain.where).toHaveBeenCalledWith("request_logs.project_name", "deti");
    expect(sumChain.where).toHaveBeenCalledWith("request_logs.token_name", "openai/yds");
    expect(sumChain.where).toHaveBeenCalledWith("request_logs.model_name", "openai/gpt-5.5");
  });

  it("applies the unassigned-project filter", async () => {
    const { sumChain } = mockTotalCostQuery(0);

    await RequestLogModel.totalCost({ num: 0, page: 1, project_name_is_null: true });

    expect(sumChain.where).toHaveBeenCalledWith("request_logs.project_name", null);
  });
});

describe("RequestLogModel PostgreSQL", () => {
  beforeAll(async () => {
    await Sonamu.initForTesting();
  });

  it("includes image costs once and filters stored totals", async () => {
    const projectName = `cost-${randomUUID()}`;
    const ids: number[] = [];
    try {
      for (const [index, costs] of [
        { cost_usd: 5_000, image_cost_usd: 10_000, cost_source: "provider" },
        { cost_usd: 1_000, image_cost_usd: 20_000, cost_source: null },
        { cost_usd: 900_000, image_cost_usd: 700_000, cost_source: null },
        { cost_usd: 1_000, image_cost_usd: null, cost_source: "provider", is_image_generation: true },
        { cost_usd: 2_000, image_cost_usd: null, cost_source: "provider", is_image_generation: false },
        { cost_usd: 500_000, image_cost_usd: null, cost_source: "provider", is_image_generation: true },
      ].entries()) {
        const id = await RequestLogModel.createRun({
          user_prompt: "cost regression",
          project_name: index === 2 || index === 5 ? `${projectName}-other` : projectName,
        });
        ids.push(id);
        await RequestLogModel.getPuri("w").table("request_logs").where("id", id).update({
          ...costs,
          model_name: "anthropic/claude-sonnet-4-6",
          token_name: "anthropic/test",
          input_tokens: 1_000,
        });
      }

      const params = { sonamuFilter: { project_name: projectName }, num: 0, page: 1 };
      const { rows } = await RequestLogModel.findMany("C", params);
      expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([ids[0], ids[1], ids[3], ids[4]]));
      expect(rows).toHaveLength(4);
      // .03 known images + .005/.001 stored drivers + .001 hosted driver + .002 text; other project excluded.
      const total = await RequestLogModel.totalCost(params);
      expect(total.usd).toBeCloseTo(0.039, 10);
      expect(total.unknownImageCostCount).toBe(1);
    } finally {
      await RequestLogModel.del(ids);
    }
  });

  it("counts succeeded unpriced zero-token media rows as unknown cost", async () => {
    const projectName = `unknown-cost-${randomUUID()}`;
    const ids: number[] = [];
    try {
      for (const fields of [
        // counted: Grok TTS/STT without provider cost
        { status: "succeeded", cost_usd: null, cost_source: null, input_tokens: 0, output_tokens: 0 },
        // excluded: failed run, priced media, token-bearing legacy row, unknown image
        { status: "error", cost_usd: null, cost_source: null, input_tokens: 0, output_tokens: 0 },
        { status: "succeeded", cost_usd: 7_000, cost_source: "provider", input_tokens: 0, output_tokens: 0 },
        { status: "succeeded", cost_usd: null, cost_source: null, input_tokens: 10, output_tokens: 0 },
        {
          status: "succeeded",
          cost_usd: 0,
          cost_source: null,
          input_tokens: 0,
          output_tokens: 0,
          is_image_generation: true,
          image_cost_usd: null,
        },
      ] as const) {
        const id = await RequestLogModel.createRun({ user_prompt: "unknown cost", project_name: projectName });
        ids.push(id);
        await RequestLogModel.getPuri("w")
          .table("request_logs")
          .where("id", id)
          .update({ ...fields, model_name: "grok/tts", token_name: "grok/test" });
      }

      const total = await RequestLogModel.totalCost({ sonamuFilter: { project_name: projectName }, num: 0, page: 1 });
      expect(total.unknownCostCount).toBe(1);
      expect(total.unknownImageCostCount).toBe(1);
    } finally {
      await RequestLogModel.del(ids);
    }
  });

  it("prices unsourced finishRun and save costs at write time but keeps unknown media unpriced", async () => {
    const projectName = `write-cost-${randomUUID()}`;
    const ids: number[] = [];
    const read = (id: number) =>
      RequestLogModel.getPuri("r")
        .from("request_logs")
        .select({ cost_usd: "cost_usd", cost_source: "cost_source" })
        .where("id", id)
        .first();
    try {
      const priced = await RequestLogModel.createRun({ user_prompt: "priced", project_name: projectName });
      const media = await RequestLogModel.createRun({ user_prompt: "media", project_name: projectName });
      ids.push(priced, media);
      // Sonnet 4.6: 1K input × $3 + 1K output × $15 = $0.018; a source-less caller cost is re-priced.
      await RequestLogModel.finishRun(priced, {
        status: "succeeded",
        token_name: "anthropic/test",
        model_name: "claude-sonnet-4-6",
        input_tokens: 1_000,
        output_tokens: 1_000,
        cost_usd: 1,
      });
      await RequestLogModel.finishRun(media, {
        status: "succeeded",
        token_name: "grok/test",
        model_name: "grok/tts",
        input_tokens: 0,
        output_tokens: 0,
        cost_usd: null,
        cost_source: null,
      });
      expect(await read(priced)).toEqual({ cost_usd: 18_000, cost_source: "pricing_table" });
      expect(await read(media)).toEqual({ cost_usd: null, cost_source: null });

      const saved = (
        await RequestLogModel.save([
        {
          user_prompt: "saved",
          project_name: projectName,
          token_name: "anthropic/test",
          model_name: "claude-sonnet-4-6",
          input_tokens: 1_000,
          output_tokens: 1_000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          cost_usd: null,
          cost_source: null,
        } as Parameters<typeof RequestLogModel.save>[0][number],
        ])
      )[0]!;
      ids.push(saved);
      expect(await read(saved)).toEqual({ cost_usd: 18_000, cost_source: "pricing_table" });
    } finally {
      await RequestLogModel.del(ids);
    }
  });

  it("prices an expired run whose generate steps carried no cost source", async () => {
    const id = await RequestLogModel.createRun({ user_prompt: "stale external run" });
    try {
      await RequestLogModel.recordRunProgress(id, { token_name: "anthropic/test", model_name: "claude-sonnet-4-6" });
      await RequestLogModel.appendStep(id, { step_index: 0, type: "generate", input_tokens: 1_000, output_tokens: 1_000 });
      await RequestLogModel.appendStep(id, { step_index: 1, type: "tool_call", tool_call_id: "call-1", tool_name: "t" });

      await expect(
        RequestLogModel.tryExpireStaleToolWaitingRun(id, new Date(Date.now() + 60_000), "stale"),
      ).resolves.toBe(true);
      const row = await RequestLogModel.getPuri("r")
        .from("request_logs")
        .select({ cost_usd: "cost_usd", cost_source: "cost_source" })
        .where("id", id)
        .first();
      expect(row).toEqual({ cost_usd: 18_000, cost_source: "pricing_table" });
    } finally {
      await RequestLogModel.del([id]);
    }
  });

  it("lists distinct project and model names in ascending order without NULL", async () => {
    const prefix = `distinct-${randomUUID()}`;
    const ids: number[] = [];
    try {
      for (const project of [`${prefix}-b`, `${prefix}-a`, `${prefix}-b`, null]) {
        const id = await RequestLogModel.createRun({ user_prompt: "distinct", project_name: project ?? undefined });
        ids.push(id);
        await RequestLogModel.recordRunProgress(id, { model_name: `${prefix}-model` });
      }

      const projects = (await RequestLogModel.distinctProjectNames()).filter((name) => name.startsWith(prefix));
      expect(projects).toEqual([`${prefix}-a`, `${prefix}-b`]);
      expect((await RequestLogModel.distinctModelNames()).filter((name) => name.startsWith(prefix))).toEqual([
        `${prefix}-model`,
      ]);
      const all = await RequestLogModel.distinctProjectNames();
      expect(all).toEqual([...all].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    } finally {
      await RequestLogModel.del(ids);
    }
  });

  it("does not expire a run while another connection holds its follow-up lock", async () => {
    const wdb = RequestLogModel.getPuri("w");
    const client = new Client(wdb.knex.client.config.connection as ClientConfig);
    const requestLogId = 987_654_321;
    let connected = false;

    try {
      await client.connect();
      connected = true;
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [718, requestLogId]);

      const threshold = new Date(Date.now() + 60_000);
      await expect(
        RequestLogModel.tryExpireStaleToolWaitingRun(
          requestLogId,
          threshold,
          "stale tool run",
        ),
      ).resolves.toBe(false);
    } finally {
      if (connected) {
        await client.query("ROLLBACK").catch(() => {});
        await client.end().catch(() => {});
      }
    }
  });

  describe("tool run settled per turn", () => {
    const args = { prompt: "go", model: "openai/gpt-6-sol" };
    const ids: number[] = [];

    afterEach(async () => {
      await RequestLogModel.del(ids.splice(0));
    });

    function turn(finishReason: "tool-calls" | "stop", toolCallId?: string): QueryOutput {
      return {
        text: "",
        content: toolCallId
          ? [{ type: "tool-call", toolCallId, toolName: "lookup", input: "{}" }]
          : [{ type: "text", text: "done" }],
        finishReason,
        tokenName: "openai/test",
        model: "gpt-6-sol",
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          reasoning_tokens: 0,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 20,
        },
        durationMs: 1_000,
        ttftMs: toolCallId === "call-0" ? 40 : 90,
        costUsd: 0.002,
        costSource: "pricing_table",
      };
    }

    async function startSettledRun(): Promise<number> {
      const id = await RequestLogModel.createRun({
        user_prompt: "go",
        requested_model_name: args.model,
      });
      ids.push(id);
      await afterQuery(id, 0, args, turn("tool-calls", "call-0"));

      return id;
    }

    function readRun(id: number) {
      return RequestLogModel.getPuri("w")
        .from("request_logs")
        .select({
          status: "status",
          error_message: "error_message",
          response: "response",
          model_name: "model_name",
          input_tokens: "input_tokens",
          output_tokens: "output_tokens",
          cache_read_tokens: "cache_read_tokens",
          cache_creation_tokens: "cache_creation_tokens",
          cost_usd: "cost_usd",
          duration_ms: "duration_ms",
          ttft_ms: "ttft_ms",
          tool_call_count: "tool_call_count",
        })
        .where("id", id)
        .first();
    }

    /** What the parent must hold after `turns` identical turns of which `toolCalls` called a tool. */
    function totals(turns: number, toolCalls: number) {
      return {
        model_name: "openai/gpt-6-sol",
        input_tokens: 100 * turns,
        output_tokens: 10 * turns,
        cache_read_tokens: 20 * turns,
        cache_creation_tokens: 5 * turns,
        cost_usd: 2_000 * turns,
        duration_ms: 1_000 * turns,
        ttft_ms: 40,
        tool_call_count: toolCalls,
      };
    }

    it("settles every turn and reopens between them without double-counting", async () => {
      const id = await startSettledRun();
      expect(await readRun(id)).toMatchObject({ status: "succeeded", ...totals(1, 1) });

      const second = await RequestLogModel.continueToolRun(id, [
        { toolCallId: "call-0", output: "a" },
      ]);
      expect(second).toBe(1);
      expect(await readRun(id)).toMatchObject({ status: "running", ...totals(1, 1) });
      await afterQuery(id, second, args, turn("tool-calls", "call-1"));
      expect(await readRun(id)).toMatchObject({ status: "succeeded", ...totals(2, 2) });

      const third = await RequestLogModel.continueToolRun(id, [
        { toolCallId: "call-1", output: "b" },
      ]);
      expect(third).toBe(2);
      await afterQuery(id, third, args, turn("stop"));
      expect(await readRun(id)).toMatchObject({
        status: "succeeded",
        response: "done",
        ...totals(3, 2),
      });
    });

    it.each([
      ["error", (id: number) => finishRunWithError(id, "provider failed", args)],
      ["aborted", (id: number) => finishRunAborted(id, args)],
    ] as const)("keeps completed usage when a reopened run ends as %s and lets a retry finish it", async (status, finish) => {
      const id = await startSettledRun();
      await RequestLogModel.continueToolRun(id, [{ toolCallId: "call-0", output: "a" }]);
      await finish(id);

      expect(await readRun(id)).toMatchObject({ status, ...totals(1, 1) });

      const retry = await RequestLogModel.continueToolRun(id, [
        { toolCallId: "call-0", output: "a" },
      ]);
      expect(retry).toBe(1);
      await afterQuery(id, retry, args, turn("stop"));
      expect(await readRun(id)).toMatchObject({
        status: "succeeded",
        error_message: null,
        ...totals(2, 1),
      });
    });

    it("does not reopen a settled run for results it already consumed or never asked for", async () => {
      const id = await startSettledRun();

      for (const results of [[], [{ toolCallId: "unknown", output: "x" }]]) {
        await expect(RequestLogModel.continueToolRun(id, results)).rejects.toThrow(
          "already succeeded",
        );
      }

      const next = await RequestLogModel.continueToolRun(id, [
        { toolCallId: "call-0", output: "a" },
      ]);
      await afterQuery(id, next, args, turn("tool-calls", "call-1"));
      const settled = await readRun(id);

      await expect(
        RequestLogModel.continueToolRun(id, [{ toolCallId: "call-0", output: "again" }]),
      ).rejects.toThrow("already succeeded");
      expect(await readRun(id)).toEqual(settled);
    });

    it("counts each turn once when two follow-ups for the same result overlap", async () => {
      const id = await startSettledRun();
      const followUp = [{ toolCallId: "call-0", output: "a" }];

      const steps = await Promise.all([
        RequestLogModel.continueToolRun(id, followUp),
        RequestLogModel.continueToolRun(id, followUp),
      ]);
      expect(steps).toEqual([1, 1]);
      await Promise.all(steps.map((step) => afterQuery(id, step, args, turn("stop"))));

      expect(await readRun(id)).toMatchObject({ status: "succeeded", ...totals(3, 1) });
    });

    it("leaves settled runs alone and still expires a run left running by an older server", async () => {
      const settled = await startSettledRun();
      const legacy = await startSettledRun();
      await RequestLogModel.getPuri("w")
        .from("request_logs")
        .where("id", legacy)
        .update({ status: "running" });

      const expired = await RequestLogModel.expireStaleToolWaitingRuns(-60_000, "stale");
      expect(expired).toContain(legacy);
      expect(expired).not.toContain(settled);
      expect(await readRun(legacy)).toMatchObject({ status: "error", ...totals(1, 1) });
      expect(await readRun(settled)).toMatchObject({ status: "succeeded", error_message: null });
    });
  });

  it("aggregates totalCostByToken, providerStatsSince, and deduplicated continueToolRun batches in PostgreSQL", async () => {
    const tokenA = `tok-a-${randomUUID().slice(0, 8)}`;
    const tokenB = `tok-b-${randomUUID().slice(0, 8)}`;
    const since = new Date(Date.now() - 5_000);
    const ids: number[] = [];

    try {
      const id1 = await RequestLogModel.createRun({
        user_prompt: "batch stats 1",
        requested_model_name: "grok/grok-4.7",
      });
      const id2 = await RequestLogModel.createRun({
        user_prompt: "batch stats 2",
        requested_model_name: "openai/gpt-6-sol",
      });
      ids.push(id1, id2);

      await RequestLogModel.appendStep(id1, {
        step_index: 0,
        type: "tool_call",
        tool_call_id: "c1",
        tool_name: "search",
      });
      await RequestLogModel.appendStep(id1, {
        step_index: 1,
        type: "tool_call",
        tool_call_id: "c2",
        tool_name: "calc",
      });

      const nextStep = await RequestLogModel.continueToolRun(id1, [
        { toolCallId: "c1", output: "stale-first" },
        { toolCallId: "c1", output: "final-result" },
        { toolCallId: "c2", output: "boom", isError: true },
      ]);
      expect(nextStep).toBe(2);

      const steps = await RequestLogModel.getPuri("r")
        .from("request_log_steps")
        .select({ tool_call_id: "tool_call_id", tool_result: "tool_result", error: "error" })
        .where("request_log_id", id1)
        .orderBy("step_index", "asc");
      expect(steps).toEqual([
        { tool_call_id: "c1", tool_result: "final-result", error: null },
        { tool_call_id: "c2", tool_result: null, error: "boom" },
      ]);

      await RequestLogModel.finishRun(id1, {
        status: "succeeded",
        token_name: tokenA,
        model_name: "grok/grok-4.7",
        input_tokens: 100,
        output_tokens: 50,
        cache_read_tokens: 40,
        cost_usd: 12_000,
        cost_source: "provider",
        image_cost_usd: 8_000,
      });
      await RequestLogModel.finishRun(id2, {
        status: "error",
        token_name: tokenB,
        model_name: "openai/gpt-6-sol",
        input_tokens: 20,
        output_tokens: 0,
        cache_read_tokens: 5,
        cost_usd: 5_000,
        cost_source: "provider",
      });

      const byToken = await RequestLogModel.totalCostByToken();
      expect(byToken[tokenA]?.usd).toBeCloseTo(0.02, 10);
      expect(byToken[tokenB]?.usd).toBeCloseTo(0.005, 10);

      const stats = await RequestLogModel.providerStatsSince(since);
      const grokStat = stats.find((s) => s.provider === "grok");
      const openaiStat = stats.find((s) => s.provider === "openai");
      expect(grokStat?.requests).toBeGreaterThanOrEqual(1);
      expect(grokStat?.inputTokens).toBeGreaterThanOrEqual(100);
      expect(grokStat?.cacheReadTokens).toBeGreaterThanOrEqual(40);
      expect(openaiStat?.errors).toBeGreaterThanOrEqual(1);
    } finally {
      await RequestLogModel.del(ids);
    }
  });
});
