import { describe, expect, it, vi } from "vitest";

import {
  type GenerateRequest,
  type GenerateResult,
  type GenerateStreamCallbacks,
} from "../../utils/providers/common/provider-dispatcher";
import { type JsonValue } from "../../utils/providers/common/provider-types";
import { systemHash } from "./conv-routing";
import { OpenAIDispatcher } from "../../utils/providers/openai/openai-dispatcher";
import { ImageGenerationError } from "../../utils/providers/openai/openai-responses-runtime";
import { normalizeOpenAIEvent, type OpenAIResponsesOptions } from "../../utils/providers/openai/openai-backend-protocol";
import {
  buildAndValidateStrictOutputSchema,
  buildStrictOutputSchema,
  completedDriverFromImageFailure,
  QgridDispatcherClass,
} from "./qgrid.dispatcher";
import { QueryInput, type QueryOutput } from "./qgrid.types";
import { PNG } from "pngjs";
import { estimateImageGenerationCostMicroUsd } from "./qgrid-image-generation";
import { type TokenSubsetA } from "../sonamu.generated";

function providerResult(overrides: Partial<GenerateResult> = {}): GenerateResult {
  return {
    text: "ok",
    tokenName: "provider/test",
    usage: {
      totalTokens: 10,
      inputTokens: 5,
      cachedInputTokens: 0,
      outputTokens: 5,
      reasoningOutputTokens: 0,
    },
    durationMs: 12,
    model: "model",
    threadCoord: { workerId: 1, threadId: "sess-1", epoch: 0 },
    ...overrides,
  };
}

function deeplyNestedOutputSchema(depth: number): string {
  const nestedArray = `${'{"type":"array","items":'.repeat(depth)}{"type":"string"}${"}".repeat(depth)}`;
  return `{"type":"object","properties":{"value":${nestedArray}}}`;
}

describe("QgridDispatcherClass", () => {
  it.each([false, true])("applies Fast pricing to OpenAI query (stream=%s)", async (stream) => {
    const dispatcher = new QgridDispatcherClass();
    const result = providerResult({
      model: "gpt-6.1-sol",
      usage: { totalTokens: 2000, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 1000, reasoningOutputTokens: 0 },
    });
    dispatcher.openaiDispatcher = {
      generate: vi.fn(async () => result),
      generateStream: vi.fn(async (_req, cb) => cb.onComplete(result)),
    } as never;
    const input = { prompt: "hi", model: "openai/gpt-6.1-sol", serviceTier: "fast" as const };
    let output: QueryOutput | undefined;
    if (stream) {
      await dispatcher.queryStream(input, {
        onDelta: () => {}, onComplete: (value) => { output = value; }, onError: (error) => { throw error; },
      });
    } else {
      output = await dispatcher.query(input);
    }
    expect(output?.costUsd).toBeCloseTo(0.0221, 10);
    expect(output?.costSource).toBe("pricing_table");
  });

  it("prices only the completed chat driver from an image failure", () => {
    const error = new ImageGenerationError("incomplete", "images unavailable");
    error.completedDriver = providerResult({
      model: "gpt-6-luna", requestedModel: "gpt-6-astra", ttftMs: 4,
      usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, reasoningOutputTokens: 5 },
    });
    const result = completedDriverFromImageFailure(error)!;
    expect(result).toMatchObject({
      model: "gpt-6-luna", requestedModel: "gpt-6-astra", tokenName: "provider/test",
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10, reasoning_tokens: 5 },
      costSource: "pricing_table", finishReason: "stop", durationMs: 12, ttftMs: 4,
      content: [{ type: "text", text: "ok" }],
    });
    expect(result.costUsd).toBeCloseTo(0.0000191, 10);
    expect(completedDriverFromImageFailure(error, "fast")?.costUsd).toBeCloseTo(0.0000382, 10);
    expect(estimateImageGenerationCostMicroUsd(result, undefined)).toBeNull();
    expect(result.runContext).toBeUndefined();
    expect(completedDriverFromImageFailure(new Error("failed"))).toBeUndefined();
    expect(completedDriverFromImageFailure(new ImageGenerationError("gate", "invalid"))).toBeUndefined();
  });
  it.each([
    [false, 0, "generations"],
    [false, 2, "edits"],
    [true, 1, "edits"],
  ] as const)("auto chat uses Images %s/%s/%s and keeps both usages", async (transparent, referenceCount, endpoint) => {
    const png = new PNG({ width: 2, height: 1 });
    png.data.set([0, 0, 0, transparent ? 0 : 255, 255, 0, 0, 255]);
    const imageUsage = {
      input_tokens: 10, output_tokens: 100, total_tokens: 110,
      input_tokens_details: { text_tokens: 4, image_tokens: 6 },
    };
    const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      if (String(url).endsWith("/responses")) {
        const events = [
          { type: "response.output_item.done", item: {
            type: "function_call", call_id: "image-call", name: "generate_image",
            arguments: JSON.stringify({ prompt: "A red square", transparent_background: transparent, num_last_images_to_include: referenceCount }),
          } },
          { type: "response.completed", response: {
            id: "driver", model: "gpt-6-luna",
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          } },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({
        data: [{ b64_json: PNG.sync.write(png).toString("base64") }],
        background: transparent ? "transparent" : "opaque", quality: "medium", usage: imageUsage,
      });
    });
    const provider = new OpenAIDispatcher("https", { fetch: fetchMock });
    await provider.onTokenAdded(1, "chat-token", {
      accessToken: "test-access", refreshToken: "", accountId: "test-account", accessTokenExpiresAt: Date.now() + 60000,
    });
    const dispatcher = new QgridDispatcherClass();
    dispatcher.openaiDispatcher = provider;
    try {
      const result = await dispatcher.query({
        model: "openai/gpt-6-luna", prompt: "Draw or edit a square", imageGeneration: "auto",
        history: JSON.stringify([{ type: "message", role: "user", content: [{ type: "input_image", image_url: "https://example.com/old.png" }] }]),
        input: [{ type: "image", url: "https://example.com/new.png" }],
      });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "https://chatgpt.com/backend-api/codex/responses",
        `https://chatgpt.com/backend-api/codex/images/${endpoint}`,
      ]);
      const driverInit = fetchMock.mock.calls[0]![1]!;
      const imageInit = fetchMock.mock.calls[1]![1]!;
      expect(JSON.parse(String(driverInit.body)).tools).toEqual([
        expect.objectContaining({ type: "function", name: "generate_image" }),
      ]);
      const imageBody = JSON.parse(String(imageInit.body));
      expect(imageBody).toMatchObject({ model: "gpt-image-2", background: transparent ? "transparent" : "opaque" });
      expect(imageBody.prompt).toContain("A red square");
      expect(imageBody.prompt).not.toContain("Draw or edit a square");
      const refs = ["https://example.com/old.png", "https://example.com/new.png"].slice(-referenceCount);
      expect(imageBody.images).toEqual(referenceCount ? refs.map((image_url) => ({ image_url })) : undefined);
      expect(imageInit.signal).toBe(driverInit.signal);
      expect(new Headers(imageInit.headers).get("authorization")).toBe(new Headers(driverInit.headers).get("authorization"));
      expect(result).toMatchObject({ model: "gpt-6-luna", usage: { input_tokens: 100, output_tokens: 20 } });
      expect(result.costUsd).toBeCloseTo(0.00002, 8);
      expect(result.content.find((item) => item.type === "image")).toMatchObject({ generation: { route: "codex-images", usage: imageUsage } });
      expect(estimateImageGenerationCostMicroUsd(result, undefined)).toBe(3068);
    } finally {
      await provider.stop();
    }
  });

  it("routes the image model straight to subscription edits and keeps image usage separate", async () => {
    const png = new PNG({ width: 1, height: 1 });
    png.data.set([255, 0, 0, 255]);
    const base64 = PNG.sync.write(png).toString("base64");
    const usage = {
      input_tokens: 10, output_tokens: 100, total_tokens: 110,
      input_tokens_details: { text_tokens: 4, image_tokens: 6 },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ b64_json: base64 }], usage, background: "opaque", quality: "medium",
    })));
    const provider = new OpenAIDispatcher("https", { fetch: fetchMock });
    await provider.onTokenAdded(1, "test", {
      accessToken: "unused", refreshToken: "", accountId: "unused",
      accessTokenExpiresAt: Date.now() + 60000,
    });
    const dispatcher = new QgridDispatcherClass();
    dispatcher.openaiDispatcher = provider;
    try {
      const result = await dispatcher.query({
        model: "openai/gpt-image-2", prompt: "recolor", imageGeneration: true,
        input: [
          { type: "text", text: "recolor", text_elements: [] },
          { type: "image", url: `data:image/png;base64,${base64}` },
        ],
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledWith(
        "https://chatgpt.com/backend-api/codex/images/edits",
        expect.objectContaining({ method: "POST", signal: expect.any(AbortSignal) }),
      );
      expect(result).toMatchObject({
        model: "gpt-image-2", costUsd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        content: expect.arrayContaining([expect.objectContaining({
          type: "image", mediaType: "image/png",
          generation: { route: "codex-images", model: "gpt-image-2", background: "opaque", size: "1x1", quality: "medium", usage },
        })]),
      });
      expect(result.runContext?.threadCoord).toBeUndefined();
    } finally {
      await provider.stop();
    }
  });

  it.each(["generate", "stream"])("%s sends caller tools to OpenAI natively and returns its function calls", async (mode) => {
    const args = ['{"js":"s.replace(/\\\\s/, \\"\\")"}', '{"q":"우유 \\"1L\\""}'];
    const responses = vi.fn(async function* (_options: OpenAIResponsesOptions) {
      yield normalizeOpenAIEvent({type: "response.output_item.added", item: {id: "note", type: "message", phase: "commentary", content: []}})!;
      yield normalizeOpenAIEvent({type: "response.output_text.delta", item_id: "note", delta: "Looking it up."})!;
      yield normalizeOpenAIEvent({type: "response.output_item.done", item: {id: "note", type: "message", phase: "commentary", content: [{type: "output_text", text: "Looking it up."}]}})!;
      for (const [index, value] of args.entries()) {
        const item = {type: "function_call", call_id: `upstream_${index}`, name: "lookupMarker"};
        yield normalizeOpenAIEvent({type: "response.output_item.added", item: {...item, arguments: ""}})!;
        for (const delta of value.match(/.{1,5}/gsu)!) yield normalizeOpenAIEvent({type: "response.function_call_arguments.delta", delta})!;
        yield normalizeOpenAIEvent({type: "response.output_item.done", item: {...item, arguments: value}})!;
      }
      yield normalizeOpenAIEvent({type: "response.completed", response: {id: "r", model: "gpt-6-luna", usage: {input_tokens: 10, output_tokens: 30, total_tokens: 40}}})!;
    });
    const provider = new OpenAIDispatcher("https", {clientFactory: () => ({ responses })});
    await provider.onTokenAdded(1, "test", {accessToken: "unused", refreshToken: "", accountId: "unused", accessTokenExpiresAt: Date.now()+60000});
    const dispatcher = new QgridDispatcherClass();
    dispatcher.openaiDispatcher = provider;
    // An open object and an optional field: strict mode would rewrite both.
    const inputSchema = {type: "object", properties: {q: {type: "string"}, notes: {type: "object", additionalProperties: {}}}};
    const jsonSchema = JSON.stringify({type: "object", properties: {marker: {type: "string"}}, required: ["marker"], additionalProperties: false});
    const input = {model: "openai/gpt-6-luna", prompt: "lookup", tools: [{name: "lookupMarker", description: "Look up", inputSchema}], toolChoice: "required" as const, jsonSchema};
    const deltas: string[] = [];
    let result: QueryOutput | undefined;
    if (mode === "generate") result = await dispatcher.query(input);
    else await dispatcher.queryStream({...input, toolCallIdPrefix: "call_abc"}, {onDelta: text => deltas.push(text), onComplete: value => {result = value;}, onError: error => {throw error;}});

    const sent = responses.mock.calls[0]![0];
    expect(sent.tools).toEqual([{type: "function", name: "lookupMarker", description: "Look up", parameters: inputSchema, strict: false}]);
    expect(sent.toolChoice).toBe("required");
    expect(sent.outputSchema?.schema).toEqual(JSON.parse(jsonSchema));
    expect(result?.finishReason).toBe("tool-calls");
    expect(result?.content).toMatchObject(args.map((value) => ({type: "tool-call", toolName: "lookupMarker", input: value})));
    expect(result?.usage.output_tokens).toBe(30);

    if (mode === "stream") {
      expect(result?.content).toMatchObject([{toolCallId: "call_abc_0"}, {toolCallId: "call_abc_1"}]);
      // Clients parse the stream as the tool envelope, whichever provider served the turn.
      expect(JSON.parse(deltas.join(""))).toEqual({result: {action: "tool_call", answer: null, toolCalls: args.map((value) => ({toolName: "lookupMarker", args: value}))}});
      expect(deltas.length).toBeGreaterThan(args.length);
    }
    await provider.stop();
  });

  async function openaiToolTurn(events: JsonValue[], jsonSchema?: string) {
    const provider = new OpenAIDispatcher("https", {clientFactory: () => ({
      async *responses() {
        for (const event of events) yield normalizeOpenAIEvent(event)!;
        yield normalizeOpenAIEvent({type: "response.completed", response: {id: "r", model: "gpt-6-luna"}})!;
      },
    })});
    await provider.onTokenAdded(1, "test", {accessToken: "unused", refreshToken: "", accountId: "unused", accessTokenExpiresAt: Date.now()+60000});
    const dispatcher = new QgridDispatcherClass();
    dispatcher.openaiDispatcher = provider;
    const input = {model: "openai/gpt-6-luna", prompt: "hi", tools: [{name: "search", inputSchema: {type: "object"}}], jsonSchema};
    const deltas: string[] = [];
    let streamed: QueryOutput | undefined;
    try {
      const generated = await dispatcher.query(input);
      await dispatcher.queryStream(input, {onDelta: (delta) => deltas.push(delta), onComplete: (value) => {streamed = value;}, onError: vi.fn()});

      return {generated, streamed, deltas};
    } finally {
      await provider.stop();
    }
  }

  it.each([
    ["text", undefined, 'a "b"\n', 'a "b"\n'],
    ["json", '{"type":"object"}', '{"a":"\\n"}', {a: "\n"}],
  ])("returns a native %s answer and streams it as an answer envelope", async (_kind, jsonSchema, text, answer) => {
    const {generated, streamed, deltas} = await openaiToolTurn([...text].map((delta) => ({type: "response.output_text.delta", item_id: "m", delta})), jsonSchema);

    expect(JSON.parse(deltas.join(""))).toEqual({result: {action: "answer", answer, toolCalls: null}});
    for (const output of [generated, streamed]) {
      expect(output).toMatchObject({text, finishReason: "stop", content: [{type: "text", text}]});
    }
  });

  it("returns the native tool call when the model also writes text in the same turn", async () => {
    const item = {type: "function_call", call_id: "c", name: "search"};
    const {generated, streamed, deltas} = await openaiToolTurn([
      {type: "response.output_text.delta", item_id: "m", delta: "Searching."},
      {type: "response.output_item.added", item: {...item, arguments: ""}},
      {type: "response.function_call_arguments.delta", delta: "{}"},
      {type: "response.output_item.done", item: {...item, arguments: "{}"}},
    ]);

    expect(JSON.parse(deltas.join("")).result.answer).toBe("Searching.");
    for (const output of [generated, streamed]) {
      expect(output).toMatchObject({finishReason: "tool-calls", content: [{type: "tool-call", toolName: "search", input: "{}"}]});
    }
  });

  it("rejects a native turn that ends with neither an answer nor a tool call", async () => {
    await expect(openaiToolTurn([])).rejects.toThrow("no answer and no tool call");
  });

  it("accepts only boolean thinking values on both query and prepareStream's shared input", () => {
    for (const thinking of [true, false, undefined]) {
      expect(QueryInput.parse({ prompt: "hi", thinking }).thinking).toBe(thinking);
    }
    expect(QueryInput.safeParse({ prompt: "hi", thinking: "false" }).success).toBe(false);
  });

  it.each(["openai/gpt-6-sol", "anthropic/claude-sonnet-4-6"])(
    "forwards thinking on generate and stream, suppressing effort only for explicit off (%s)",
    async (model) => {
      const dispatcher = new QgridDispatcherClass();
      const generate = vi.fn(async () => providerResult());
      const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
        cb.onComplete(providerResult());
      });
      dispatcher.openaiDispatcher = { generate, generateStream } as never;
      dispatcher.anthropicDispatcher = { generate, generateStream } as never;
      for (const thinking of [false, true, undefined]) {
        const input = { prompt: "hi", model, thinking, effort: "high" };
        await dispatcher.query(input);
        await dispatcher.queryStream(input, { onDelta: vi.fn(), onComplete: vi.fn(), onError: vi.fn() });
        const expected = { thinking, effort: thinking === false ? undefined : "high" };
        expect(generate).toHaveBeenLastCalledWith(expect.objectContaining(expected));
        expect(generateStream).toHaveBeenLastCalledWith(expect.objectContaining(expected), expect.any(Object));
      }
    },
  );

  it("counts completed query and stream generations separately for providers sharing a token name", async () => {
    const dispatcher = new QgridDispatcherClass();
    dispatcher.replaceCache(
      ["openai", "anthropic"].map((provider, index) => ({
        id: index + 1,
        provider,
        name: "shared",
        credentials: { accessToken: "test-token" },
      }) as TokenSubsetA),
    );

    const generate = vi.fn(async () => providerResult({ tokenName: "shared" }));
    const generateStream = vi.fn(async (_request: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onComplete(providerResult({ tokenName: "shared" }));
    });
    dispatcher.openaiDispatcher = { generate, generateStream } as never;
    dispatcher.anthropicDispatcher = { generate, generateStream } as never;
    const callbacks = { onDelta: vi.fn(), onComplete: vi.fn(), onError: vi.fn() };

    await dispatcher.query({ prompt: "hi", model: "openai/gpt-5.5" });
    expect(dispatcher.getStats().map((row) => row.requests)).toEqual([1, 0]);
    await dispatcher.queryStream({ prompt: "hi", model: "openai/gpt-5.5" }, callbacks);
    await dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" });
    await dispatcher.queryStream({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" }, callbacks);
    expect(dispatcher.getStats().map((row) => row.requests)).toEqual([2, 2]);

    generate.mockRejectedValueOnce(new Error("provider failed"));
    await expect(dispatcher.query({ prompt: "hi", model: "openai/gpt-5.5" })).rejects.toThrow("provider failed");
    generateStream.mockImplementationOnce(async (_request, cb) => cb.onError(new Error("stream failed")));
    await dispatcher.queryStream({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" }, callbacks);
    expect(callbacks.onError).toHaveBeenCalledOnce();
    expect(dispatcher.getStats().map((row) => row.requests)).toEqual([2, 2]);
  });

  it("passes server-side web search to direct providers and refuses it for Claude Code", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_request: GenerateRequest) => providerResult({ tokenName: "t" }));
    dispatcher.openaiDispatcher = { generate } as never;
    dispatcher.anthropicDispatcher = { generate } as never;

    await dispatcher.query({ prompt: "news?", model: "openai/gpt-6-luna", webSearch: true });
    await dispatcher.query({ prompt: "hi", model: "openai/gpt-6-luna" });

    expect(generate.mock.calls[0]?.[0]).toMatchObject({ tools: [{ type: "web_search" }] });
    expect(generate.mock.calls[1]?.[0]).not.toHaveProperty("tools");
    await expect(
      dispatcher.query({ prompt: "news?", model: "anthropic/claude-sonnet-5", webSearch: true }),
    ).rejects.toThrow("web search is not available");
    expect(generate).toHaveBeenCalledTimes(2);
  });

  const toolsAndSchema = {
    tools: [
      {
        name: "lookup",
        description: "Look up a value",
        inputSchema: {
          type: "object",
          properties: { key: { type: "string" } },
          required: ["key"],
        },
      },
    ],
    jsonSchema: JSON.stringify({
      type: "object",
      properties: {
        result: { type: "string" },
      },
    }),
  };

  it("AnthropicDispatcher 미초기화 시 query 는 폴백 없이 실패한다", async () => {
    const dispatcher = new QgridDispatcherClass();

    await expect(
      dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it("AnthropicDispatcher 미초기화 시 queryStream 은 delta 없는 query 폴백 없이 실패한다", async () => {
    const dispatcher = new QgridDispatcherClass();

    await expect(
      dispatcher.queryStream(
        { prompt: "hi", model: "anthropic/claude-sonnet-4-6" },
        {
          onDelta: vi.fn(),
          onComplete: vi.fn(),
          onError: vi.fn(),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  // 기동 중과 초기화 실패는 클라이언트의 재시도 판단이 갈리는 지점이라 상태코드로 구분한다.
  it("기동 중 미준비는 503 으로 재시도 가능함을 알린다", async () => {
    const dispatcher = new QgridDispatcherClass();

    await expect(
      dispatcher.query({ prompt: "hi", model: "openai/gpt-5.4" }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it("초기화가 실패로 끝났으면 500 으로 재시도가 무의미함을 알린다", async () => {
    const dispatcher = new QgridDispatcherClass();
    dispatcher.startupState.openai = "failed";

    await expect(
      dispatcher.query({ prompt: "hi", model: "openai/gpt-5.4" }),
    ).rejects.toMatchObject({ statusCode: 500 });
  });

  it("provider 별로 기동 상태를 따로 본다", async () => {
    const dispatcher = new QgridDispatcherClass();
    dispatcher.startupState.openai = "failed";

    // openai 가 실패해도 anthropic 은 여전히 기동 중(재시도 가능)이다.
    await expect(
      dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it("grok without a registered dispatcher returns the Grok not-ready error", async () => {
    const dispatcher = new QgridDispatcherClass();
    dispatcher.openaiDispatcher = { generate: vi.fn(), generateStream: vi.fn() } as never;

    expect(dispatcher.dispatchers.has("grok")).toBe(false);
    await expect(dispatcher.query({ prompt: "hi", model: "grok/grok-4.7" })).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringContaining("Grok"),
    });
    await expect(
      dispatcher.queryStream(
        { prompt: "hi", model: "grok/grok-4.7" },
        { onDelta: vi.fn(), onComplete: vi.fn(), onError: vi.fn() },
      ),
    ).rejects.toMatchObject({ statusCode: 503 });

    dispatcher.startupState.grok = "failed";
    await expect(dispatcher.query({ prompt: "hi", model: "grok/grok-4.7" })).rejects.toMatchObject({
      statusCode: 500,
    });
  });

  it("an unsupported provider prefix keeps the existing ProcessError", async () => {
    const dispatcher = new QgridDispatcherClass();

    await expect(dispatcher.query({ prompt: "hi", model: "mistral/large" })).rejects.toThrow(
      /Direct LLM API fallback not implemented/,
    );
  });

  it("assigning a provider dispatcher keeps the registry in sync", () => {
    const dispatcher = new QgridDispatcherClass();
    const anthropic = { generate: vi.fn(), generateStream: vi.fn() } as never;

    dispatcher.anthropicDispatcher = anthropic;
    expect(dispatcher.dispatchers.get("anthropic")).toBe(anthropic);
    dispatcher.anthropicDispatcher = null;
    expect(dispatcher.dispatchers.has("anthropic")).toBe(false);
  });

  it.each([false, true])(
    "a constructor-injected grok dispatcher receives direct affinity requests (stream=%s)",
    async (stream) => {
      const cacheAffinityKey = "g".repeat(64);
      const result = providerResult({
        model: "grok-4.7",
        tokenName: "grok-a",
        threadCoord: { workerId: 21, threadId: "upstream", epoch: 0 },
      });
      const generate = vi.fn(async (_req: GenerateRequest) => result);
      const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) =>
        cb.onComplete(result),
      );
      const grok = {
        generate,
        generateStream,
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        onTokenAdded: vi.fn(),
        onTokenUpdated: vi.fn(),
        onTokenRemoved: vi.fn(),
        replaceTokens: vi.fn(),
      };
      const dispatcher = new QgridDispatcherClass({ grokDispatcher: grok });
      const input = { prompt: "hi", model: "grok/grok-4.7", system: "sys", cacheAffinityKey };

      let output: QueryOutput | undefined;
      if (stream) {
        await dispatcher.queryStream(input, {
          onDelta: () => {},
          onComplete: (value) => {
            output = value;
          },
          onError: (error) => {
            throw error;
          },
        });
      } else {
        output = await dispatcher.query(input);
      }

      const req = (stream ? generateStream : generate).mock.calls[0]?.[0];
      expect(req).toMatchObject({
        model: "grok-4.7",
        systemPrompt: "sys",
        promptCacheKey: cacheAffinityKey,
      });
      expect(output?.runContext?.threadCoord).toEqual({
        workerId: 21,
        threadId: cacheAffinityKey,
        epoch: -1,
        systemHash: systemHash("sys", "grok/grok-4.7"),
      });
      expect(dispatcher.requestCounts.get("grok\0grok-a")).toBe(1);
    },
  );

  it("provider prefix 없는 모델은 AnthropicDispatcher 로 암묵 라우팅하지 않는다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn();
    dispatcher.anthropicDispatcher = { generate } as never;

    await expect(dispatcher.query({ prompt: "hi", model: "claude-sonnet-4-6" })).rejects.toThrow(
      /Direct LLM API fallback not implemented/,
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it("Anthropic queryStream provider error 는 상위 onError 로 전달한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const serverError = new Error(
      "claude error (anthropic/yds): API Error: 529 Overloaded. This is a server-side issue",
    );
    const generateStream = vi.fn(async (_req, cb) => {
      cb.onError(serverError);
    });
    dispatcher.anthropicDispatcher = { generateStream } as never;

    const onDelta = vi.fn();
    const onComplete = vi.fn();
    const onError = vi.fn();
    await dispatcher.queryStream(
      { prompt: "hi", model: "anthropic/claude-sonnet-4-6" },
      { onDelta, onComplete, onError },
    );

    expect(onDelta).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(serverError);
  });

  it("OpenAI query 는 thread reuse 대신 full-history cache affinity 를 전달한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_req: GenerateRequest) => providerResult({ model: "gpt-5.5" }));
    dispatcher.openaiDispatcher = { generate } as never;

    await dispatcher.query({
      prompt: "next",
      model: "openai/gpt-5.5",
      system: "same-system",
      history: JSON.stringify([{ role: "user", content: "first" }]),
      cacheAffinityKey: "a".repeat(64),
      runContext: {
        threadCoord: {
          workerId: 1,
          threadId: "a".repeat(64),
          epoch: -1,
          systemHash: systemHash("same-system", "openai/gpt-5.5"),
        },
      },
    });

    const req = generate.mock.calls[0]![0];
    expect(req).not.toHaveProperty("reuse");
    expect(req).not.toHaveProperty("reuseInput");
    expect(req.coldHistory).toEqual([{ role: "user", content: "first" }]);
    expect(req.coldInput).toEqual([{ type: "text", text: "next", text_elements: [] }]);
    expect(req.promptCacheKey).toBe("a".repeat(64));
    expect(req.preferredTokenId).toBe(1);
  });

  it("OpenAI query 는 이름 해석으로 받은 내부 preferredTokenId 를 우선한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_req: GenerateRequest) => providerResult({ model: "gpt-5.5" }));
    dispatcher.openaiDispatcher = { generate } as never;

    await dispatcher.query({
      prompt: "targeted",
      model: "openai/gpt-5.5",
      preferredTokenId: 7,
      requirePreferredToken: true,
    });

    expect(generate.mock.calls[0]![0].preferredTokenId).toBe(7);
    expect(generate.mock.calls[0]![0].requirePreferredToken).toBe(true);
  });

  it("OpenAI response issues a four-field epoch=-1 affinity coord", async () => {
    const dispatcher = new QgridDispatcherClass();
    dispatcher.openaiDispatcher = {
      generate: vi.fn(async () =>
        providerResult({ threadCoord: { workerId: 137, threadId: "ignored", epoch: -1 } }),
      ),
    } as never;

    const result = await dispatcher.query({
      prompt: "first",
      model: "openai/gpt-5.5",
      system: "system",
      cacheAffinityKey: "c".repeat(64),
    });

    expect(result.runContext?.threadCoord).toEqual({
      workerId: 137,
      threadId: "c".repeat(64),
      epoch: -1,
      systemHash: expect.any(String),
    });
  });

  it("Anthropic query 는 실행 옵션을 전달하고 legacy reuse 필드는 제외한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_req: GenerateRequest) =>
      providerResult({ model: "claude-sonnet-4-6" }),
    );
    dispatcher.anthropicDispatcher = { generate } as never;
    const abortSignal = new AbortController().signal;

    await dispatcher.query(
      {
        prompt: "next",
        model: "anthropic/claude-sonnet-4-6",
        system: "same-system",
        timeout: 360_000,
        preferredTokenId: 7,
        imageGeneration: true,
        runContext: {
          threadCoord: {
            workerId: 1,
            threadId: "thread-1",
            epoch: 0,
            systemHash: "800ddd9ba811b821",
          },
        },
      },
      abortSignal,
    );

    const req = generate.mock.calls[0]![0];
    expect(req).toMatchObject({ timeoutMs: 360_000, preferredTokenId: 7, imageGeneration: true });
    expect(req.abortSignal).toBe(abortSignal);
    expect(req).not.toHaveProperty("reuse");
    expect(req).not.toHaveProperty("reuseInput");
    expect(req.coldInput).toEqual([{ type: "text", text: "next", text_elements: [] }]);
  });

  it("Anthropic stream 은 실행 옵션과 delta/complete 를 보존하고 legacy reuse 필드는 제외한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onDelta("d");
      cb.onComplete(providerResult({ model: "claude-sonnet-4-6" }));
    });
    dispatcher.anthropicDispatcher = { generateStream } as never;
    const abortSignal = new AbortController().signal;

    const onDelta = vi.fn();
    const onComplete = vi.fn();
    await dispatcher.queryStream(
      {
        prompt: "next",
        model: "anthropic/claude-sonnet-4-6",
        system: "same-system",
        timeout: 360_000,
        preferredTokenId: 7,
        imageGeneration: true,
        runContext: {
          threadCoord: {
            workerId: 1,
            threadId: "thread-1",
            epoch: 0,
            systemHash: "800ddd9ba811b821",
          },
        },
      },
      { onDelta, onComplete, onError: vi.fn() },
      abortSignal,
    );

    const req = generateStream.mock.calls[0]![0];
    expect(req).toMatchObject({ timeoutMs: 360_000, preferredTokenId: 7, imageGeneration: true });
    expect(req.abortSignal).toBe(abortSignal);
    expect(req).not.toHaveProperty("reuse");
    expect(req).not.toHaveProperty("reuseInput");
    expect(req.coldInput).toEqual([{ type: "text", text: "next", text_elements: [] }]);
    expect(onDelta).toHaveBeenCalledWith("d");
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "ok",
        runContext: expect.objectContaining({
          threadCoord: expect.objectContaining({ threadId: "sess-1" }),
        }),
      }),
    );
  });

  it("jsonSchema 를 required + additionalProperties:false 로 strictify 한다", () => {
    const schema = buildStrictOutputSchema({
      jsonSchema: JSON.stringify({
        type: "object",
        properties: {
          contents: {
            type: "array",
            items: {
              type: "object",
              properties: { text: { type: "string" } },
            },
          },
        },
      }),
    }) as {
      required?: string[];
      additionalProperties?: boolean;
      properties?: {
        contents?: {
          items?: { required?: string[]; additionalProperties?: boolean };
        };
      };
    };

    expect(schema.required).toEqual(["contents"]);
    expect(schema.additionalProperties).toBe(false);
    const contents = schema.properties?.contents as
      | { anyOf?: Array<{ items?: { required?: string[]; additionalProperties?: boolean } }> }
      | undefined;
    const contentsArray = contents?.anyOf?.[0];
    expect(contentsArray?.items?.required).toEqual(["text"]);
    expect(contentsArray?.items?.additionalProperties).toBe(false);
  });

  it("tools + schema composition preserves prototype-sensitive keys through serialization", () => {
    const propertyNames = ["__proto__", "constructor", "prototype"];
    const properties = JSON.parse(
      '{"__proto__":{"type":"string"},"constructor":{"type":"integer"},"prototype":{"type":"boolean"}}',
    ) as Record<string, unknown>;
    const schema = buildStrictOutputSchema({
      tools: toolsAndSchema.tools,
      jsonSchema: JSON.stringify({
        type: "object",
        properties,
        required: propertyNames,
      }),
    }) as {
      $defs?: {
        __qgrid_user_output?: {
          properties?: Record<string, unknown>;
          required?: string[];
        };
      };
    };
    const strictUserSchema = schema.$defs?.__qgrid_user_output;
    const strictProperties = strictUserSchema?.properties;

    expect(strictUserSchema?.required).toEqual(propertyNames);
    for (const propertyName of propertyNames) {
      expect(Object.prototype.hasOwnProperty.call(strictProperties, propertyName)).toBe(true);
    }

    const serialized = JSON.stringify(schema);
    expect(serialized).toContain('"__proto__":{"type":"string"}');
    expect(serialized).toContain('"constructor":{"type":"integer"}');
    expect(serialized).toContain('"prototype":{"type":"boolean"}');
  });

  it.each([
    ["schema-only", undefined, deeplyNestedOutputSchema(5_000), "jsonSchema"],
    ["tools + schema", toolsAndSchema.tools, deeplyNestedOutputSchema(5_000), "jsonSchema"],
    [
      "tools-only",
      [
        {
          name: "deepTool",
          inputSchema: JSON.parse(deeplyNestedOutputSchema(5_000)) as unknown,
        },
      ],
      undefined,
      "tools[0].inputSchema",
    ],
  ])(
    "%s 경로에서 재귀 변환 전에 과도하게 깊은 caller schema를 거부한다",
    (_label, tools, jsonSchema, errorPath) => {
      expect(() => buildStrictOutputSchema({ jsonSchema, tools })).toThrow(
        `qgrid: ${errorPath} exceeds depth limit`,
      );
      try {
        buildStrictOutputSchema({ jsonSchema, tools });
      } catch (error) {
        expect(error).not.toBeInstanceOf(RangeError);
      }
    },
  );

  // SON-532: anthropic route 는 --json-schema 를 쓰지 않는다 — CC 의 강제 없는 사후 채점이
  // 소비자 의도와 충돌해 내부 재시도 루프를 발화시켰다. 스키마는 프롬프트로 안내되고
  // 판정은 소비자(zod)가 맡으므로 provider 로는 outputSchema 를 보내지 않는다.
  // (SON-495 의 "required 유지" 교훈은 채점 전제의 규칙이었다 — 안내문에는 소비자가
  // 선언한 required 가 원형 그대로 남는다.)
  it("Anthropic route 는 outputSchema 를 provider 로 전달하지 않는다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(
      async (_req: GenerateRequest): Promise<GenerateResult> => ({
        text: '{"contents":[{"text":"ok"}]}',
        tokenName: "anthropic/test",
        usage: {
          totalTokens: 10,
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: 0,
        },
        durationMs: 12,
        costUsd: 0.01,
        model: "claude-sonnet-4-6",
        threadCoord: { workerId: 1, threadId: "sess-1", epoch: 0 },
      }),
    );
    dispatcher.anthropicDispatcher = { generate } as never;

    await dispatcher.query({
      prompt: "hi",
      model: "anthropic/claude-sonnet-4-6",
      jsonSchema: JSON.stringify({
        type: "object",
        properties: { contents: { type: "array", items: { type: "object" } } },
      }),
    });

    expect(generate.mock.calls[0]![0].outputSchema).toBeUndefined();
  });

  it("Anthropic route 도 원형 스키마의 구문·복잡도는 계속 검증한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    dispatcher.anthropicDispatcher = { generate: vi.fn() } as never;

    // 구문 오류는 provider 실행 전에 caller-fault 로 거절된다.
    await expect(
      dispatcher.query({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        jsonSchema: "{not json",
      }),
    ).rejects.toThrow("jsonSchema must contain valid JSON");

    // 복잡도 한도(depth)도 그대로 산다.
    await expect(
      dispatcher.query({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        jsonSchema: deeplyNestedOutputSchema(5_000),
      }),
    ).rejects.toThrow("exceeds depth limit");
  });

  // SON-532: 계약은 --json-schema 대신 system 말미에 텍스트로 주입된다.
  it.each(["query", "queryStream"] as const)(
    "Anthropic %s 는 스키마 계약을 system prompt 말미에 합성해 전달한다",
    async (method) => {
      const dispatcher = new QgridDispatcherClass();
      let request: GenerateRequest | undefined;

      if (method === "query") {
        const generate = vi.fn(async (req: GenerateRequest) => {
          request = req;
          return providerResult();
        });
        dispatcher.anthropicDispatcher = { generate } as never;
        await dispatcher.query({
          prompt: "hi",
          system: "You are helpful.",
          model: "anthropic/claude-sonnet-4-6",
          jsonSchema: JSON.stringify({ type: "object", properties: { a: { type: "string" } } }),
        });
      } else {
        const generateStream = vi.fn(async (req: GenerateRequest, cb: GenerateStreamCallbacks) => {
          request = req;
          cb.onComplete(providerResult());
        });
        dispatcher.anthropicDispatcher = { generateStream } as never;
        await dispatcher.queryStream(
          {
            prompt: "hi",
            system: "You are helpful.",
            model: "anthropic/claude-sonnet-4-6",
            jsonSchema: JSON.stringify({ type: "object", properties: { a: { type: "string" } } }),
          },
          { onDelta: vi.fn(), onComplete: vi.fn(), onError: vi.fn() },
        );
      }

      // 원래 system 이 앞, 계약이 말미 — 스키마 원문이 그대로 들어간다.
      expect(request?.systemPrompt).toMatch(/^You are helpful\.\n\n## Output Format/);
      expect(request?.systemPrompt).toContain('"a":{"type":"string"}');
    },
  );

  it("Anthropic tools 요청은 envelope 계약을 system 에 합성한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (req: GenerateRequest) => {
      void req;
      return providerResult({
        text: '{"result":{"action":"answer","answer":{"payload":"ok"},"toolCalls":null}}',
      });
    });
    dispatcher.anthropicDispatcher = { generate } as never;

    await dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6", ...toolsAndSchema });

    const request = generate.mock.calls[0]![0];
    expect(request.systemPrompt).toContain("## Client Tool Protocol");
    expect(request.systemPrompt).toContain('{"result": ...}');
    expect(request.systemPrompt).toContain("- lookup");
  });

  it("스키마 없는 Anthropic 요청은 system 을 그대로 둔다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_req: GenerateRequest) => providerResult());
    dispatcher.anthropicDispatcher = { generate } as never;

    await dispatcher.query({ prompt: "hi", system: "plain", model: "anthropic/claude-sonnet-4-6" });
    expect(generate.mock.calls[0]![0]!.systemPrompt).toBe("plain");

    await dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" });
    expect(generate.mock.calls[1]![0]!.systemPrompt).toBeUndefined();
  });

  it("OpenAI 요청의 system 에는 계약을 합성하지 않는다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_req: GenerateRequest) =>
      providerResult({ text: '{"a":"ok"}' }),
    );
    dispatcher.openaiDispatcher = { generate } as never;

    await dispatcher.query({
      prompt: "hi",
      system: "plain",
      model: "openai/gpt-5.5",
      jsonSchema: JSON.stringify({ type: "object", properties: { a: { type: "string" } } }),
    });

    expect(generate.mock.calls[0]![0]!.systemPrompt).toBe("plain");
  });

  // SON-532: 계약 주입 스트림의 델타에서 펜스를 벗긴다. 클라이언트(EnvelopeStreamParser,
  // partialOutputStream)는 펜스를 처리하지 못하므로 서버 책임이다.
  it("Anthropic 스트림은 계약 주입 시 델타의 코드펜스를 벗겨 방출한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onDelta("```json\n");
      cb.onDelta('{"a"');
      cb.onDelta(":1}");
      cb.onDelta("\n```");
      cb.onComplete(providerResult({ text: '{"a":1}' }));
    });
    dispatcher.anthropicDispatcher = { generateStream } as never;

    const deltas: string[] = [];
    let completed: QueryOutput | undefined;
    await dispatcher.queryStream(
      {
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        jsonSchema: JSON.stringify({ type: "object", properties: { a: { type: "number" } } }),
      },
      {
        onDelta: (t) => deltas.push(t),
        onComplete: (output) => {
          completed = output;
        },
        onError: vi.fn(),
      },
    );

    // 델타 연결 == 펜스 벗긴 전체 텍스트 == done.text (adapter 의 stripFences 와 동일 시맨틱)
    expect(deltas.join("")).toBe('{"a":1}');
    expect(completed?.text).toBe('{"a":1}');
  });

  it("Anthropic 스트림의 홀드백 잔여는 done 전에 방출된다 (내용 무손실)", async () => {
    const dispatcher = new QgridDispatcherClass();
    const events: string[] = [];
    const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onDelta('{"a":1}\n``'); // 미완성 펜스로 종료 — 닫는 펜스가 아니다
      cb.onComplete(providerResult({ text: '{"a":1}\n``' }));
    });
    dispatcher.anthropicDispatcher = { generateStream } as never;

    await dispatcher.queryStream(
      {
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        jsonSchema: JSON.stringify({ type: "object" }),
      },
      {
        onDelta: (t) => events.push(`delta:${t}`),
        onComplete: () => events.push("complete"),
        onError: vi.fn(),
      },
    );

    expect(events.join("|")).toBe('delta:{"a":1}|delta:\n``|complete');
  });

  it("계약 없는 Anthropic 스트림 델타는 무변경 통과한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onDelta("```python\ncode\n```");
      cb.onComplete(providerResult({ text: "```python\ncode\n```" }));
    });
    dispatcher.anthropicDispatcher = { generateStream } as never;

    const deltas: string[] = [];
    await dispatcher.queryStream(
      { prompt: "hi", model: "anthropic/claude-sonnet-4-6" },
      { onDelta: (t) => deltas.push(t), onComplete: vi.fn(), onError: vi.fn() },
    );

    expect(deltas.join("")).toBe("```python\ncode\n```");
  });

  it("Anthropic route 는 strict 전용 argv 64KiB 제한을 적용하지 않는다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (): Promise<GenerateResult> => providerResult());
    dispatcher.anthropicDispatcher = { generate } as never;

    // 64KiB(ARGV_SAFE_MAX_UTF8_BYTES) 초과, 전역 512KiB 미만 스키마.
    // structured 시절에는 argv 제한으로 거절됐지만 프롬프트 전달은 system 크기 분기가 흡수한다.
    const bigSchema = JSON.stringify({
      type: "object",
      description: "x".repeat(80 * 1024),
      properties: { value: { type: "string" } },
    });

    await expect(
      dispatcher.query({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        jsonSchema: bigSchema,
      }),
    ).resolves.toBeDefined();
    expect(generate).toHaveBeenCalledOnce();
  });

  it("OpenAI route 도 strictify(required 유지)한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(
      async (_req: GenerateRequest): Promise<GenerateResult> => ({
        text: '{"contents":[{"text":"ok"}]}',
        tokenName: "openai/test",
        usage: {
          totalTokens: 10,
          inputTokens: 5,
          cachedInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: 0,
        },
        durationMs: 12,
        costUsd: 0.01,
        model: "gpt-5.5",
        threadCoord: { workerId: 1, threadId: "sess-1", epoch: 0 },
      }),
    );
    dispatcher.openaiDispatcher = { generate } as never;

    await dispatcher.query({
      prompt: "hi",
      model: "openai/gpt-5.5",
      jsonSchema: JSON.stringify({
        type: "object",
        properties: { contents: { type: "array", items: { type: "object" } } },
      }),
    });

    const outputSchema = generate.mock.calls[0]![0].outputSchema as {
      required?: string[];
      additionalProperties?: boolean;
    };
    expect(outputSchema.required).toEqual(["contents"]);
    expect(outputSchema.additionalProperties).toBe(false);
  });

  it("tools + jsonSchema 를 합성하고 user $defs까지 strictify 한다", () => {
    const schema = buildStrictOutputSchema({
      tools: toolsAndSchema.tools,
      jsonSchema: JSON.stringify({
        type: "object",
        properties: { item: { $ref: "#/$defs/Item" } },
        $defs: {
          Item: {
            type: "object",
            properties: {
              value: { type: "string" },
              optionalNote: { type: "string" },
            },
            required: ["value"],
          },
        },
      }),
    }) as {
      properties?: {
        result?: {
          anyOf?: Array<{ properties?: { answer?: { $ref?: string } } }>;
        };
      };
      $defs?: {
        __qgrid_user_output?: {
          required?: string[];
          additionalProperties?: boolean;
          properties?: { item?: { anyOf?: Array<{ $ref?: string }> } };
          $defs?: {
            Item?: {
              required?: string[];
              additionalProperties?: boolean;
              properties?: { optionalNote?: { anyOf?: unknown[] } };
            };
          };
        };
      };
    };
    const userSchema = schema.$defs?.__qgrid_user_output;

    expect(schema.properties?.result?.anyOf?.[0]?.properties?.answer?.$ref).toBe(
      "#/$defs/__qgrid_user_output",
    );
    expect(userSchema).toMatchObject({
      required: ["item"],
      additionalProperties: false,
      properties: {
        item: {
          anyOf: [
            { $ref: "#/$defs/__qgrid_user_output/$defs/Item" },
            { type: "null" },
          ],
        },
      },
    });
    expect(userSchema?.$defs?.Item).toMatchObject({
      required: ["value", "optionalNote"],
      additionalProperties: false,
    });
    expect(userSchema?.$defs?.Item?.properties?.optionalNote?.anyOf).toEqual([
      { type: "string" },
      { type: "null" },
    ]);
  });

  it("tools + jsonSchema 합성 경로에서 prefixItems tuple 구성원도 strictify 한다", () => {
    const schema = buildStrictOutputSchema({
      tools: toolsAndSchema.tools,
      jsonSchema: JSON.stringify({
        type: "object",
        properties: {
          tuple: {
            type: "array",
            prefixItems: [
              {
                type: "object",
                properties: { label: { type: "string" } },
                required: ["label"],
              },
              { type: "integer" },
            ],
            minItems: 2,
            maxItems: 2,
          },
        },
        required: ["tuple"],
      }),
    }) as {
      $defs?: {
        __qgrid_user_output?: {
          properties?: {
            tuple?: {
              prefixItems?: Array<{
                required?: string[];
                additionalProperties?: boolean;
              }>;
            };
          };
        };
      };
    };

    expect(
      schema.$defs?.__qgrid_user_output?.properties?.tuple?.prefixItems?.[0],
    ).toMatchObject({
      required: ["label"],
      additionalProperties: false,
    });
  });

  it("OpenAI tools + draft-07 tuple schema를 위치 제약을 보존해 정규화한다", () => {
    const schema = buildStrictOutputSchema(
      {
        tools: toolsAndSchema.tools,
        jsonSchema: JSON.stringify({
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
          properties: {
            tuple: {
              type: "array",
              items: [
                {
                  type: "object",
                  properties: { label: { type: "string" } },
                },
                { type: "integer" },
              ],
            },
          },
          required: ["tuple"],
        }),
      },
      "openai",
    ) as {
      $defs?: {
        __qgrid_user_output?: {
          properties?: {
            tuple?: {
              items?: unknown;
              prefixItems?: unknown[];
              minItems?: number;
              maxItems?: number;
            };
          };
        };
      };
    };
    const tuple = schema.$defs?.__qgrid_user_output?.properties?.tuple;

    expect(tuple).toMatchObject({
      minItems: 2,
      maxItems: 2,
    });
    expect(Array.isArray(tuple?.items)).toBe(false);
    expect(tuple?.prefixItems).toHaveLength(2);
  });

  it("Anthropic tools + positional tuple schema는 의미를 약화하지 않고 거부한다", () => {
    expect(() =>
      buildStrictOutputSchema(
        {
          tools: toolsAndSchema.tools,
          jsonSchema: JSON.stringify({
            type: "object",
            properties: {
              tuple: {
                type: "array",
                items: [{ type: "string" }, { type: "integer" }],
              },
            },
            required: ["tuple"],
          }),
        },
        "anthropic",
      ),
    ).toThrow(/positional tuple schemas are not supported on Anthropic/);
  });

  it.each([
    ["grok", "query"],
    ["grok", "queryStream"],
    ["anthropic", "query"],
    ["anthropic", "queryStream"],
  ] as const)(
    // grok 은 composed strict envelope 를 provider 로 보내고, anthropic 은 보내지 않는다
    // (SON-532 — envelope 계약은 프롬프트로 안내). 응답 해석(emulation)은 양쪽 동일하다.
    "%s %s tools + jsonSchema 경로: outputSchema 전달 계약과 envelope 해석",
    async (provider, method) => {
      const dispatcher = new QgridDispatcherClass();
      const model =
        provider === "grok" ? "grok/grok-4.7" : "anthropic/claude-sonnet-4-6";
      let request: GenerateRequest | undefined;
      let mappedText: string | undefined;

      if (method === "query") {
        const generate = vi.fn(async (req: GenerateRequest) => {
          request = req;
          return providerResult({
            text: '{"result":{"action":"answer","answer":{"payload":"ok"},"toolCalls":null}}',
          });
        });
        if (provider === "grok") dispatcher.grokDispatcher = { generate } as never;
        else dispatcher.anthropicDispatcher = { generate } as never;

        const output = await dispatcher.query({ prompt: "hi", model, ...toolsAndSchema });
        mappedText = output.text;
      } else {
        const generateStream = vi.fn(
          async (req: GenerateRequest, cb: GenerateStreamCallbacks) => {
            request = req;
            cb.onComplete(
              providerResult({
                text: '{"result":{"action":"answer","answer":{"payload":"ok"},"toolCalls":null}}',
              }),
            );
          },
        );
        if (provider === "grok") {
          dispatcher.grokDispatcher = { generateStream } as never;
        } else {
          dispatcher.anthropicDispatcher = { generateStream } as never;
        }

        await dispatcher.queryStream(
          { prompt: "hi", model, ...toolsAndSchema },
          {
            onDelta: vi.fn(),
            onComplete: (output) => {
              mappedText = output.text;
            },
            onError: vi.fn(),
          },
        );
      }

      if (provider === "grok") {
        expect(request?.outputSchema).toMatchObject({
          properties: {
            result: {
              anyOf: [
                {
                  properties: {
                    action: { enum: ["answer"] },
                    answer: { $ref: "#/$defs/__qgrid_user_output" },
                  },
                },
                {
                  properties: {
                    action: { enum: ["tool_call"] },
                    toolCalls: { minItems: 1 },
                  },
                },
              ],
            },
          },
          $defs: {
            __qgrid_user_output: {
              type: "object",
              required: ["result"],
              additionalProperties: false,
            },
          },
        });
      } else {
        expect(request?.outputSchema).toBeUndefined();
      }
      expect(mappedText).toBe('{"payload":"ok"}');
    },
  );

  it("provider 가 산출한 costUsd 를 가격표 fallback 보다 우선한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(
      async (_req: GenerateRequest): Promise<GenerateResult> => ({
        text: "ok",
        tokenName: "anthropic/test",
        usage: {
          totalTokens: 1_110,
          inputTokens: 1_000,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 600,
          outputTokens: 110,
          reasoningOutputTokens: 0,
        },
        durationMs: 12,
        costUsd: 0.123456,
        model: "claude-sonnet-4-6",
        threadCoord: { workerId: 1, threadId: "sess-1", epoch: 0 },
      }),
    );
    dispatcher.anthropicDispatcher = { generate } as never;

    const result = await dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" });

    expect(result.costUsd).toBe(0.123456);
    expect(result.usage.cache_creation_input_tokens).toBe(600);
  });

  it("provider cost 가 0이면 Anthropic 5m/1h cache breakdown 으로 fallback cost 를 계산한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(
      async (_req: GenerateRequest): Promise<GenerateResult> => ({
        text: "ok",
        tokenName: "anthropic/test",
        usage: {
          totalTokens: 100_000,
          inputTokens: 100_000,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 80_000,
          cacheCreationInputTokens5m: 30_000,
          cacheCreationInputTokens1h: 50_000,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
        durationMs: 12,
        costUsd: 0,
        model: "claude-sonnet-4-6",
        threadCoord: { workerId: 1, threadId: "sess-1", epoch: 0 },
      }),
    );
    dispatcher.anthropicDispatcher = { generate } as never;

    const result = await dispatcher.query({ prompt: "hi", model: "anthropic/claude-sonnet-4-6" });

    expect(result.costUsd).toBeCloseTo(0.4725, 10);
    expect(result.usage.cache_creation_input_tokens).toBe(80_000);
    expect(result.usage.cache_creation_5m_input_tokens).toBe(30_000);
    expect(result.usage.cache_creation_1h_input_tokens).toBe(50_000);
    expect(result.costSource).toBe("pricing_table");
  });

  it("Fable refusal fallback은 실제 serving model과 requested model을 구분한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(
      async (_req: GenerateRequest): Promise<GenerateResult> => ({
        text: "served by opus",
        tokenName: "anthropic/test",
        usage: {
          totalTokens: 120,
          inputTokens: 100,
          cachedInputTokens: 0,
          outputTokens: 20,
          reasoningOutputTokens: 0,
        },
        durationMs: 12,
        costUsd: 0.003,
        requestedModel: "claude-fable-5",
        model: "claude-opus-4-8",
        modelFallbacks: [
          {
            trigger: "refusal",
            fromModel: "claude-fable-5",
            toModel: "claude-opus-4-8",
            category: "cyber",
          },
        ],
        threadCoord: { workerId: 1, threadId: "sess-1", epoch: 0 },
      }),
    );
    dispatcher.anthropicDispatcher = { generate } as never;

    const result = await dispatcher.query({ prompt: "hi", model: "anthropic/claude-fable-5" });

    expect(result).toMatchObject({
      model: "claude-opus-4-8",
      requestedModel: "claude-fable-5",
      costUsd: 0.003,
      costSource: "provider",
      modelFallbacks: [
        {
          trigger: "refusal",
          fromModel: "claude-fable-5",
          toModel: "claude-opus-4-8",
          category: "cyber",
        },
      ],
    });
  });

  it("provider ttftMs 를 QueryOutput.ttftMs 로 매핑하고 누락 값은 0 으로 둔다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi
      .fn()
      .mockResolvedValueOnce(providerResult({ ttftMs: 37 }))
      .mockResolvedValueOnce(providerResult());
    dispatcher.openaiDispatcher = { generate } as never;

    await expect(
      dispatcher.query({ prompt: "hi", model: "openai/gpt-5.5" }),
    ).resolves.toMatchObject({ ttftMs: 37 });
    await expect(
      dispatcher.query({ prompt: "hi", model: "openai/gpt-5.5" }),
    ).resolves.toMatchObject({ ttftMs: 0 });
  });
});

describe("QgridDispatcherClass antigravity route", () => {
  it("AntigravityDispatcher 미초기화 시 503, 초기화 실패 시 500 이며 Antigravity 라벨을 쓴다", async () => {
    const dispatcher = new QgridDispatcherClass();
    await expect(
      dispatcher.query({ prompt: "hi", model: "antigravity/gemini-4-hydrogen" }),
    ).rejects.toMatchObject({ statusCode: 503 });
    dispatcher.startupState.antigravity = "failed";
    const error = await dispatcher
      .query({ prompt: "hi", model: "antigravity/gemini-4-hydrogen" })
      .catch((e) => e);
    expect(error).toMatchObject({ statusCode: 500 });
    expect(String(error.message)).toContain("Antigravity");
  });

  it("antigravity query 는 스키마 계약을 system 에 합성하고 outputSchema 는 넘기지 않는다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async (_req: GenerateRequest) =>
      providerResult({
        tokenName: "antigravity/local",
        model: "gemini-4-hydrogen",
        text: '{"result":"ok"}',
      }),
    );
    dispatcher.antigravityDispatcher = { generate } as never;

    const result = await dispatcher.query({
      prompt: "hi",
      system: "base",
      model: "antigravity/gemini-4-hydrogen",
      jsonSchema: JSON.stringify({ type: "object", properties: { result: { type: "string" } } }),
      effort: "high",
      timeout: 5_000,
      preferredTokenId: 3,
      requirePreferredToken: true,
      runContext: {
        threadCoord: { workerId: 3, threadId: "old", epoch: 0, systemHash: systemHash("base") },
      },
    });

    const req = generate.mock.calls[0]?.[0];
    expect(req?.model).toBe("antigravity/gemini-4-hydrogen");
    expect(req?.systemPrompt).toContain("base");
    expect(req?.systemPrompt).toContain("<output-json-schema>");
    expect(req?.outputSchema).toBeUndefined();
    expect(req?.effort).toBe("high");
    expect(req?.timeoutMs).toBe(5_000);
    expect(req?.preferredTokenId).toBe(3);
    expect(result.tokenName).toBe("antigravity/local");
    expect(result.text).toBe('{"result":"ok"}');
  });

  it.each(["openai/gpt-6-luna", "grok/grok-4.7", "antigravity/gemini-4-hydrogen"])(
    "%s 는 toolChoice required 를 계약에 넣고 글로 답하면 query 와 queryStream 모두 거절한다",
    async (model) => {
      const dispatcher = new QgridDispatcherClass();
      const turn = providerResult({
        text: JSON.stringify({ result: { action: "answer", answer: "hi", toolCalls: null } }),
      });
      const generate = vi.fn(async (_req: GenerateRequest) => turn);
      const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) =>
        cb.onComplete(turn),
      );
      dispatcher.openaiDispatcher = { generate, generateStream } as never;
      dispatcher.grokDispatcher = { generate, generateStream } as never;
      dispatcher.antigravityDispatcher = { generate, generateStream } as never;
      const args = {
        prompt: "hi",
        model,
        tools: [{ name: "search", inputSchema: { type: "object" } }],
        toolChoice: "required" as const,
      };
      const onError = vi.fn();

      await expect(dispatcher.query(args)).rejects.toThrow("a tool call was required");
      await dispatcher
        .queryStream(args, { onDelta: () => {}, onComplete: () => {}, onError })
        .catch(onError);

      expect(String(onError.mock.calls[0]?.[0])).toContain("a tool call was required");
      for (const req of [generate.mock.calls[0]?.[0], generateStream.mock.calls[0]?.[0]]) {
        if (model.startsWith("openai/")) {
          expect(req).toMatchObject({ toolChoice: "required", tools: [{ name: "search" }] });
          expect(req?.outputSchema).toBeUndefined();
          continue;
        }

        const contract = req?.systemPrompt ?? JSON.stringify(req?.outputSchema);
        expect(contract).toContain('"tool_call"');
        expect(contract).not.toMatch(/"action":\s*(\{[^}]*)?"answer"/);
      }
    },
  );

  it.each(["grok/grok-4.7", "antigravity/gemini-4-hydrogen"])(
    "%s 스트림의 tool call id 는 클라이언트에 미리 알린 접두사를 쓴다",
    async (model) => {
      const dispatcher = new QgridDispatcherClass();
      const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) =>
        cb.onComplete(
          providerResult({
            text: JSON.stringify({
              result: {
                action: "tool_call",
                answer: null,
                toolCalls: [{ toolName: "search", args: "{}" }],
              },
            }),
          }),
        ),
      );
      dispatcher.grokDispatcher = { generateStream } as never;
      dispatcher.antigravityDispatcher = { generateStream } as never;
      const onComplete = vi.fn();

      await dispatcher.queryStream(
        {
          prompt: "hi",
          model,
          tools: [{ name: "search", inputSchema: { type: "object" } }],
          toolCallIdPrefix: "call_abc",
        },
        {
          onDelta: () => {},
          onComplete,
          onError: (e) => {
            throw e;
          },
        },
      );

      expect(onComplete.mock.calls[0]?.[0].content).toMatchObject([{ toolCallId: "call_abc_0" }]);
    },
  );

  it("antigravity 는 회송 좌표를 sessionPin 으로 넘기고 응답 세션 좌표를 다음 턴용으로 발급한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const turn = providerResult({ threadCoord: { workerId: 4, threadId: "sess-9", epoch: 3 } });
    const generate = vi.fn(async (_req: GenerateRequest) => turn);
    const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) =>
      cb.onComplete(turn),
    );
    dispatcher.antigravityDispatcher = { generate, generateStream } as never;
    const coord = { workerId: 4, threadId: "sess-9", epoch: 2, systemHash: systemHash("base") };
    const args = {
      prompt: "next",
      system: "base",
      model: "antigravity/gemini-4-hydrogen",
      runContext: { threadCoord: coord },
    };

    const result = await dispatcher.query(args);
    let streamed: QueryOutput | undefined;
    await dispatcher.queryStream(args, {
      onDelta: () => {},
      onComplete: (done) => {
        streamed = done;
      },
      onError: (e) => {
        throw e;
      },
    });

    for (const req of [generate.mock.calls[0]?.[0], generateStream.mock.calls[0]?.[0]]) {
      expect(req?.sessionPin).toEqual({ coord, keep: true, inputInHistory: false });
    }
    const issued = { workerId: 4, threadId: "sess-9", epoch: 3, systemHash: systemHash("base") };
    expect(result.runContext?.threadCoord).toEqual(issued);
    expect(streamed?.runContext?.threadCoord).toEqual(issued);
  });

  it("antigravity queryStream 은 계약 주입 시 델타의 코드펜스를 벗기고 잔여를 done 전에 방출한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generateStream = vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onDelta("```json\n");
      cb.onDelta('{"result":"o');
      cb.onDelta('k"}\n```');
      cb.onComplete(providerResult({ tokenName: "antigravity/local", text: '{"result":"ok"}' }));
    });
    dispatcher.antigravityDispatcher = { generateStream } as never;

    const deltas: string[] = [];
    let done: QueryOutput | undefined;
    await dispatcher.queryStream(
      {
        prompt: "hi",
        model: "antigravity/gemini-4-hydrogen",
        jsonSchema: JSON.stringify({ type: "object", properties: { result: { type: "string" } } }),
      },
      {
        onDelta: (t) => deltas.push(t),
        onComplete: (r) => {
          done = r;
        },
        onError: vi.fn(),
      },
    );

    expect(deltas.join("")).toBe('{"result":"ok"}');
    expect(done?.text).toBe('{"result":"ok"}');
    expect(generateStream.mock.calls[0]?.[0].outputSchema).toBeUndefined();
  });

  it("전달할 곳이 없는 옵션은 조용히 버리지 않고 400 으로 거부한다", async () => {
    const dispatcher = new QgridDispatcherClass();
    const generate = vi.fn(async () => providerResult());
    const generateStream = vi.fn();
    dispatcher.antigravityDispatcher = { generate, generateStream } as never;

    const error = await dispatcher
      .query({
        prompt: "hi",
        model: "antigravity/gemini-4-hydrogen",
        reasoningSummary: "auto",
        serviceTier: "flex",
        imageGenerationOptions: { size: "1024x1024" },
      })
      .catch((e) => e);
    expect(error).toMatchObject({ statusCode: 400 });
    expect(String(error.message)).toContain(
      "Antigravity route does not support option(s): reasoningSummary, serviceTier, imageGenerationOptions",
    );

    for (const extra of [{ imageGeneration: true }, { thinking: false }, { webSearch: true }]) {
      await expect(
        dispatcher.query({ prompt: "hi", model: "antigravity/gemini-4-hydrogen", ...extra }),
      ).rejects.toMatchObject({ statusCode: 400 });
    }

    const stream = await dispatcher
      .queryStream(
        { prompt: "hi", model: "antigravity/gemini-4-hydrogen", verbosity: "high" },
        { onDelta: vi.fn(), onComplete: vi.fn(), onError: vi.fn() },
      )
      .catch((e) => e);
    expect(stream).toMatchObject({ statusCode: 400 });
    expect(generate).not.toHaveBeenCalled();
    expect(generateStream).not.toHaveBeenCalled();
  });

  it("antigravity 는 anthropic 과 같이 strict 스키마를 만들지 않고 원형 구문만 검증한다", () => {
    expect(
      buildAndValidateStrictOutputSchema({
        model: "antigravity/gemini-4-hydrogen",
        jsonSchema: JSON.stringify({ type: "object", properties: {} }),
      }),
    ).toBeUndefined();
    expect(() =>
      buildAndValidateStrictOutputSchema({
        model: "antigravity/gemini-4-hydrogen",
        jsonSchema: "not json",
      }),
    ).toThrow(/valid JSON/);
  });

  it("strict schema cache does not collide when tool name and description contain null bytes", () => {
    const schemaA = buildAndValidateStrictOutputSchema({
      model: "grok/grok-4.7",
      tools: [
        {
          name: "lookup",
          description: "a\0b",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
    });
    const schemaB = buildAndValidateStrictOutputSchema({
      model: "grok/grok-4.7",
      tools: [
        {
          name: "lookup\0a",
          description: "b",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
    });

    expect(JSON.stringify(schemaA)).toContain('"lookup"');
    expect(JSON.stringify(schemaB)).toContain('"lookup\\u0000a"');
    expect(schemaA).not.toEqual(schemaB);
  });

  it("strict schema cache keeps required tool calls apart from optional ones", () => {
    const input = {
      model: "grok/grok-4.7",
      tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }],
    };
    const optional = buildAndValidateStrictOutputSchema(input);
    const required = buildAndValidateStrictOutputSchema({ ...input, toolChoice: "required" });

    expect(optional).toHaveProperty(["properties", "result", "anyOf", "length"], 2);
    expect(required).toHaveProperty(["properties", "result", "anyOf", "length"], 1);
  });

  it("strict schema cache distinguishes lone surrogates from U+FFFD", () => {
    const schemaSurrogate = buildAndValidateStrictOutputSchema({
      model: "grok/grok-4.7",
      tools: [
        {
          name: "tool_\uD800",
          description: "surrogate",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
    });
    const schemaReplacement = buildAndValidateStrictOutputSchema({
      model: "grok/grok-4.7",
      tools: [
        {
          name: "tool_\uFFFD",
          description: "surrogate",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
    });

    expect(schemaSurrogate).not.toEqual(schemaReplacement);
  });
});
