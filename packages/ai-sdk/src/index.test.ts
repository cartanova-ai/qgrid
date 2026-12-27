import { createServer, type Server } from "node:http";

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  qgrid,
  type QgridAnthropicProviderOptions,
  type QgridAntigravityModel,
  type QgridOpenAIProviderOptions,
} from "./index";

const usage = {
  input_tokens: 10,
  output_tokens: 5,
  reasoning_tokens: 2,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 3,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const loopbackServers: Server[] = [];

afterEach(async () => {
  const open = loopbackServers.splice(0);
  open.forEach((server) => server.closeAllConnections());
  await Promise.all(
    open.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function listen(server: Server): Promise<string> {
  loopbackServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  return `http://127.0.0.1:${address.port}`;
}

// Anthropic doGenerate sends through undici's own fetch with a request-scoped dispatcher, which a
// global fetch stub does not intercept. This loopback server forwards each request to the current
// stub, so those requests reach it over a real socket and the real transport.
async function serveStubbedFetch(): Promise<{ serverUrl: string; server: Server }> {
  const server = createServer(async (req, res) => {
    if (!vi.isMockFunction(globalThis.fetch)) {
      res.writeHead(500).end("global fetch is not stubbed");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await globalThis.fetch(`http://${req.headers.host}${req.url}`, {
      method: req.method,
      headers: { "content-type": String(req.headers["content-type"] ?? "") },
      body: chunks.length > 0 ? Buffer.concat(chunks).toString() : undefined,
    });
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  return { serverUrl: await listen(server), server };
}

function tool() {
  return {
    type: "function",
    name: "getWeather",
    description: "Get weather",
    inputSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  };
}

const structuredOutputSchema = {
  type: "object",
  properties: { result: { type: "string" } },
  required: ["result"],
  additionalProperties: false,
};

function toolPrompt(callIds: string[]) {
  return [
    { role: "user", content: [{ type: "text", text: "weather" }] },
    ...callIds.flatMap((callId) => [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: callId,
            toolName: "getWeather",
            input: { city: callId },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callId,
            output: { temperature: callId },
          },
        ],
      },
    ]),
  ];
}

function sseDone(data: unknown) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify(data)}\n\n`));
      controller.close();
    },
  });
}

describe("qgrid AI SDK provider", () => {
  it.each(["consumer", "caller"] as const)("releases the SSE body on %s cancellation", async (source) => {
    const cancelBody = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel: cancelBody });
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      signals.push(init!.signal!);
      return url.includes("prepareStream")
        ? Response.json({ streamId: "cancel" })
        : new Response(body);
    }));
    const caller = new AbortController();
    const result = await qgrid("openai/gpt-6-luna").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      abortSignal: caller.signal,
    });
    const reader = result.stream.getReader();
    await reader.read(); // stream-start; the parser is waiting for the first SSE byte.
    const reason = new Error("cancel generation");
    if (source === "consumer") {
      await reader.cancel(reason);
      expect((await reader.read()).done).toBe(true);
      expect(caller.signal.aborted).toBe(false);
    } else {
      caller.abort(reason);
      await expect(reader.read()).rejects.toBe(reason);
    }
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(cancelBody).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("bounds retained session coordinates and stops replaying expired entries", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
    let lastArgs: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      lastArgs = JSON.parse(String(init?.body)).args;
      return Response.json({
        text: "ok", model: "gpt-6-luna", usage, durationMs: 1, costUsd: 0,
        runContext: { threadCoord: { threadId: lastArgs.cacheAffinityKey, workerId: 1, epoch: -1 } },
      });
    }));
    const model = qgrid("openai/gpt-6-luna");
    const generate = (id: number) => model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      providerOptions: { qgrid: { sessionKey: `bounded-cache-${id}` } },
    });
    try {
      for (let id = 0; id <= 1_000; id++) await generate(id);
      await generate(1_000);
      expect(lastArgs.runContext).toBeDefined();
      await generate(0);
      expect(lastArgs.runContext).toBeUndefined();
      clock.mockReturnValue(Date.now() + 600_001);
      await generate(1_000);
      expect(lastArgs.runContext).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["generate", "stream"] as const)(
    "forwards GPT-6 Astra and ultra effort through %s and preserves response model metadata",
    async (mode) => {
      let requestArgs: unknown;
      const response = {
        requestLogId: 41,
        text: "astra reply",
        content: [{ type: "text", text: "astra reply" }],
        finishReason: "stop",
        model: "gpt-6-astra",
        usage,
        durationMs: 50,
        costUsd: 0.001,
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.includes("/queryStream")) {
            return new Response(sseDone(response), { status: 200 });
          }
          requestArgs = JSON.parse(String(init?.body)).args;
          return new Response(
            JSON.stringify(url.includes("/prepareStream") ? { streamId: "astra" } : response),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }),
      );

      const model = qgrid("openai/gpt-6-astra");
      const options = {
        prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }],
        providerOptions: { qgrid: { effort: "ultra" } satisfies QgridOpenAIProviderOptions },
      };
      if (mode === "generate") {
        const result = await model.doGenerate(options);
        expect(result.response?.modelId).toBe("gpt-6-astra");
        expect(result.providerMetadata?.qgrid).toMatchObject({ model: "gpt-6-astra", requestLogId: 41 });
      } else {
        const result = await model.doStream(options);
        const parts = [];
        for await (const part of result.stream) {
          parts.push(part);
        }
        expect(parts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "response-metadata", modelId: "gpt-6-astra" }),
            expect.objectContaining({
              type: "finish",
              providerMetadata: expect.objectContaining({
                qgrid: expect.objectContaining({ model: "gpt-6-astra", requestLogId: 41 }),
              }),
            }),
          ]),
        );
      }
      expect(requestArgs).toMatchObject({
        model: "openai/gpt-6-astra",
        effort: "ultra",
        prompt: "hello",
      });
    },
  );

  it.each([
    { mode: "generate", thinking: false, requestedEffort: "high", expectedEffort: undefined },
    { mode: "stream", thinking: false, requestedEffort: undefined, expectedEffort: undefined },
    { mode: "generate", thinking: true, requestedEffort: "high", expectedEffort: "high" },
    { mode: "stream", thinking: true, requestedEffort: undefined, expectedEffort: "medium" },
    { mode: "generate", thinking: undefined, requestedEffort: undefined, expectedEffort: "medium" },
    { mode: "stream", thinking: undefined, requestedEffort: "high", expectedEffort: "high" },
  ] as const)("$mode forwards thinking=$thinking and resolves effort", async ({ mode, thinking, requestedEffort, expectedEffort }) => {
    let requestArgs: Record<string, unknown> = {};
    const response = { text: "OK", finishReason: "stop", model: "gpt-6-sol", usage };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/queryStream")) return new Response(sseDone(response));
      requestArgs = JSON.parse(String(init?.body)).args;
      return new Response(JSON.stringify(url.includes("/prepareStream") ? { streamId: "thinking" } : response));
    }));
    const model = qgrid("openai/gpt-6-sol", { defaultEffort: "medium" });
    const options = {
      prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }],
      providerOptions: { qgrid: { thinking, effort: requestedEffort } },
    };
    if (mode === "generate") await model.doGenerate(options);
    else {
      const result = await model.doStream(options);
      for await (const _part of result.stream) { /* consume completion */ }
    }
    if (thinking === undefined) expect(requestArgs).not.toHaveProperty("thinking");
    else expect(requestArgs.thinking).toBe(thinking);
    if (expectedEffort === undefined) expect(requestArgs).not.toHaveProperty("effort");
    else expect(requestArgs.effort).toBe(expectedEffort);
  });

  it("rejects an explicitly empty tokenName before generate or stream transport", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const model = qgrid("anthropic/claude-fable-5");
    const options = {
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      providerOptions: { qgrid: { tokenName: "" } },
    } as never;

    await expect(model.doGenerate(options)).rejects.toThrow(/tokenName must not be empty/);
    await expect(model.doStream(options)).rejects.toThrow(/tokenName must not be empty/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends QGRID_PROJECT_NAME for provider request logs", async () => {
    vi.stubEnv("QGRID_PROJECT_NAME", "deti");
    let queryBody: unknown;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/query")) {
          queryBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              text: "ok",
              model: "gpt-6-luna",
              usage,
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    await qgrid("openai/gpt-6-luna").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    } as never);

    expect(queryBody).toMatchObject({
      args: {
        projectName: "deti",
      },
    });
  });

  it("sends qgrid provider options", async () => {
    let queryBody: unknown;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/query")) {
          queryBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              text: "ok",
              model: "gpt-6-luna",
              usage,
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const result = await qgrid("openai/gpt-6-luna", { defaultEffort: "low" }).doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      providerOptions: {
        qgrid: {
          effort: "high",
          verbosity: "medium",
          reasoningSummary: "concise",
          serviceTier: "flex",
          timeoutMs: 360_000,
          logger: false,
          tokenName: "openai/yds",
          fallbackModels: ["openai/gpt-5.6-luna"],
        },
      },
    } as never);

    expect(queryBody).toMatchObject({
      args: {
        effort: "high",
        verbosity: "medium",
        reasoningSummary: "concise",
        serviceTier: "flex",
        timeout: 360_000,
        logger: false,
        tokenName: "openai/yds",
      },
    });
    expect((queryBody as { args: Record<string, unknown> }).args).not.toHaveProperty(
      "fallbackModels",
    );
    expect(result.warnings).toEqual([expect.objectContaining({
      type: "unsupported", feature: "providerOptions.qgrid.fallbackModels",
    })]);
  });

  it("sends Anthropic generate requests over a pooled dispatcher and reuses the keep-alive connection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            text: "ok",
            model: "claude-sonnet-5-5",
            usage,
            durationMs: 310_000,
            costUsd: 0.01,
            costSource: "provider",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const { serverUrl, server } = await serveStubbedFetch();
    let connections = 0;
    server.on("connection", () => {
      connections++;
    });

    const model = qgrid("anthropic/claude-sonnet-5-5", { serverUrl });
    const first = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "slow request 1" }] }],
      providerOptions: { qgrid: { timeoutMs: 600_000 } },
    } as never);
    // Let undici's fetch stream return the keep-alive socket to the pool before the next request.
    await new Promise((resolve) => setImmediate(resolve));
    const second = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "slow request 2" }] }],
      providerOptions: { qgrid: { timeoutMs: 600_000 } },
    } as never);

    expect(first.content).toEqual([{ type: "text", text: "ok" }]);
    expect(second.content).toEqual([{ type: "text", text: "ok" }]);
    expect(connections).toBe(1);
  });

  it("does not replace the dispatcher for OpenAI generate requests", async () => {
    let requestInit: RequestInit | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requestInit = init;
        return new Response(
          JSON.stringify({
            text: "ok",
            model: "gpt-5.6-terra",
            usage,
            durationMs: 50,
            costUsd: 0.001,
            costSource: "provider",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    await qgrid("openai/gpt-5.6-terra").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "fast request" }] }],
    } as never);

    expect(requestInit).not.toHaveProperty("dispatcher");
  });

  it("distinguishes connection refusal from a response headers timeout", async () => {
    const closed = createServer();
    const serverUrl = await listen(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    await expect(
      qgrid("anthropic/claude-sonnet-5-5", { serverUrl }).doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "request" }] }],
      } as never),
    ).rejects.toThrow(`qgrid query transport failed: connection refused by ${serverUrl} (ECONNREFUSED)`);
  });

  it("sends tools and maps tool-call response", async () => {
    let queryBody: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (url.includes("/query")) {
          queryBody = body;
          return new Response(
            JSON.stringify({
              text: "",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_weather",
                  toolName: "getWeather",
                  input: JSON.stringify({ city: "Seoul" }),
                },
              ],
              finishReason: "tool-calls",
              model: "gpt-6-luna",
              usage,
              durationMs: 100,
              costUsd: 0.01,
              runContext: { requestLogId: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const result = await qgrid("openai/gpt-6-luna").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
      tools: [tool()],
    } as never);

    expect(queryBody).toMatchObject({
      args: {
        prompt: "weather",
        tools: [{ name: "getWeather", description: "Get weather" }],
      },
    });
    expect((queryBody as { args: Record<string, unknown> }).args).not.toHaveProperty("logMode");
    expect((queryBody as { args: Record<string, unknown> }).args).not.toHaveProperty("jsonSchema");
    expect(result.finishReason).toEqual({ unified: "tool-calls", raw: "tool_call" });
    expect(result.usage.outputTokens).toEqual({ total: 5, text: 3, reasoning: 2 });
    expect(result.content).toEqual([
      {
        type: "tool-call",
        toolCallId: "call_weather",
        toolName: "getWeather",
        input: JSON.stringify({ city: "Seoul" }),
      },
    ]);
  });

  it("sends tools and structured output together in an exact generate payload", async () => {
    let queryArgs: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/query")) {
          queryArgs = JSON.parse(String(init?.body)).args;
          return new Response(
            JSON.stringify({
              text: '{"result":"ok"}',
              content: [{ type: "text", text: '{"result":"ok"}' }],
              finishReason: "stop",
              model: "gpt-5.6-terra",
              usage,
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    await qgrid("openai/gpt-5.6-terra").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
      tools: [tool()],
      responseFormat: { type: "json", schema: structuredOutputSchema },
    } as never);

    expect(queryArgs).toEqual({
      prompt: "weather",
      model: "openai/gpt-5.6-terra",
      effort: "low",
      tools: [
        {
          name: "getWeather",
          description: "Get weather",
          inputSchema: tool().inputSchema,
        },
      ],
      jsonSchema: JSON.stringify(structuredOutputSchema),
    });
  });

  it("keeps schema-only generate payloads free of tools", async () => {
    let queryArgs: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/query")) {
          queryArgs = JSON.parse(String(init?.body)).args;
          return new Response(
            JSON.stringify({
              text: '{"result":"ok"}',
              model: "gpt-5.6-terra",
              usage,
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    await qgrid("openai/gpt-5.6-terra").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "answer" }] }],
      responseFormat: { type: "json", schema: structuredOutputSchema },
    } as never);

    expect(queryArgs).toEqual({
      prompt: "answer",
      model: "openai/gpt-5.6-terra",
      effort: "low",
      jsonSchema: JSON.stringify(structuredOutputSchema),
    });
  });

  it("sends runContext and toolResults on tool-call follow-up", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });

        if (url.includes("/query")) {
          const prompt = body.args.prompt as string;
          if (prompt === "weather") {
            return new Response(
              JSON.stringify({
                text: "",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_1",
                    toolName: "getWeather",
                    input: '{"city":"Seoul"}',
                  },
                ],
                finishReason: "tool-calls",
                model: "gpt-6-luna",
                usage,
                durationMs: 100,
                costUsd: 0.01,
                runContext: { requestLogId: 42 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          // follow-up (stop)
          return new Response(
            JSON.stringify({
              text: '{"result":"Seoul is 22°C"}',
              content: [{ type: "text", text: '{"result":"Seoul is 22°C"}' }],
              finishReason: "stop",
              model: "gpt-6-luna",
              usage,
              durationMs: 80,
              costUsd: 0.005,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const model = qgrid("openai/gpt-6-luna", { defaultEffort: "high" });
    const providerOptions = { qgrid: { thinking: false, effort: "high" } };

    // 턴 1: tool-calls
    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
      providerOptions,
      tools: [tool()],
      responseFormat: { type: "json", schema: structuredOutputSchema },
    } as never);

    // 턴 2: follow-up with tool result
    const result = await model.doGenerate({
      prompt: toolPrompt(["call_1"]),
      providerOptions,
      tools: [tool()],
      responseFormat: { type: "json", schema: structuredOutputSchema },
    } as never);

    // follow-up 호출에 runContext + toolResults가 포함되어야 함
    const followUpQuery = calls.filter((c) => c.url.includes("/query"))[1];
    expect(followUpQuery?.body.args).toMatchObject({
      runContext: { requestLogId: 42 },
      toolResults: [{ toolCallId: "call_1" }],
    });
    expect(followUpQuery?.body.args).not.toHaveProperty("logMode");
    const queryArgs = calls
      .filter((c) => c.url.includes("/query"))
      .map((c) => c.body.args as Record<string, unknown>);
    expect(queryArgs).toHaveLength(2);
    for (const args of queryArgs) {
      expect(args.thinking).toBe(false);
      expect(args).not.toHaveProperty("effort");
    }
    expect(queryArgs[0]?.jsonSchema).toBe(JSON.stringify(structuredOutputSchema));
    expect(queryArgs[1]?.jsonSchema).toBe(JSON.stringify(structuredOutputSchema));

    // SDK는 직접 createRun/appendStep/finishRun 호출 안 함
    expect(calls.filter((c) => c.url.includes("/createRun"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/appendStep"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/finishRun"))).toHaveLength(0);

    expect(result.content).toEqual([{ type: "text", text: '{"result":"Seoul is 22°C"}' }]);
  });


  it("keeps parallel logger-disabled tool runs isolated without server run contexts", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });

        if (url.includes("/query")) {
          if (Array.isArray(body.args.toolResults)) {
            const toolCallId = body.args.toolResults[0]?.toolCallId;
            return new Response(
              JSON.stringify({
                text: `done ${toolCallId}`,
                content: [{ type: "text", text: `done ${toolCallId}` }],
                finishReason: "stop",
                model: "gpt-6-luna",
                usage,
                durationMs: 80,
                costUsd: 0.005,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          const prompt = body.args.prompt as string;
          const suffix = prompt.endsWith("a") ? "a" : "b";
          return new Response(
            JSON.stringify({
              text: "",
              content: [
                {
                  type: "tool-call",
                  toolCallId: `call_${suffix}`,
                  toolName: "getWeather",
                  input: JSON.stringify({ city: suffix }),
                },
              ],
              finishReason: "tool-calls",
              model: "gpt-6-luna",
              usage,
              durationMs: 100,
              costUsd: 0.01,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const model = qgrid("openai/gpt-6-luna");

    await Promise.all([
      model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "weather a" }] }],
        tools: [tool()],
        providerOptions: { qgrid: { logger: false } },
      } as never),
      model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "weather b" }] }],
        tools: [tool()],
        providerOptions: { qgrid: { logger: false } },
      } as never),
    ]);

    await model.doGenerate({
      prompt: toolPrompt(["call_a"]),
      tools: [tool()],
      providerOptions: { qgrid: { logger: false } },
    } as never);
    await model.doGenerate({
      prompt: toolPrompt(["call_b"]),
      tools: [tool()],
      providerOptions: { qgrid: { logger: false } },
    } as never);

    const queryBodies = calls
      .filter((c) => c.url.includes("/query"))
      .map((c) => c.body as { args: { toolResults?: Array<{ toolCallId: string }> } });
    const followUpA = queryBodies.find((body) =>
      JSON.stringify(body.args.toolResults ?? []).includes("call_a"),
    );
    const followUpB = queryBodies.find((body) =>
      JSON.stringify(body.args.toolResults ?? []).includes("call_b"),
    );

    expect(followUpA?.args).toMatchObject({
      logger: false,
      toolResults: [{ toolCallId: "call_a" }],
    });
    expect(followUpB?.args).toMatchObject({
      logger: false,
      toolResults: [{ toolCallId: "call_b" }],
    });
    expect(followUpA?.args).not.toHaveProperty("runContext");
    expect(followUpB?.args).not.toHaveProperty("runContext");
  });

  it("keeps request logging enabled by default without sending a wire override", async () => {
    let queryBody: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        if (url.includes("/query")) {
          queryBody = body;
          return new Response(
            JSON.stringify({
              text: "hello",
              content: [{ type: "text", text: "hello" }],
              finishReason: "stop",
              model: "gpt-6-luna",
              usage,
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    await qgrid("openai/gpt-6-luna").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    } as never);

    expect((queryBody as Record<string, unknown>).args).not.toHaveProperty("logMode");
    expect((queryBody as Record<string, unknown>).args).not.toHaveProperty("logger");
  });

  it("maps usage without negative noCache tokens when cache read is present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/query")) {
          return new Response(
            JSON.stringify({
              text: "cached",
              content: [{ type: "text", text: "cached" }],
              finishReason: "stop",
              model: "claude-sonnet-4-6",
              usage: {
                input_tokens: 1081,
                output_tokens: 5,
                cache_creation_input_tokens: 10,
                cache_read_input_tokens: 1068,
              },
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const { serverUrl } = await serveStubbedFetch();
    const result = await qgrid("anthropic/claude-sonnet-4-6", { serverUrl }).doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    } as never);

    expect(result.usage.inputTokens).toEqual({
      total: 1081,
      noCache: 3,
      cacheRead: 1068,
      cacheWrite: 10,
    });
  });

  it("exposes Fable refusal fallback routing and cost provenance", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/query")) {
          return new Response(
            JSON.stringify({
              text: "served by opus",
              content: [{ type: "text", text: "served by opus" }],
              finishReason: "stop",
              model: "claude-opus-4-8",
              requestedModel: "claude-fable-5",
              modelFallbacks: [
                {
                  trigger: "refusal",
                  fromModel: "claude-fable-5",
                  toModel: "claude-opus-4-8",
                  category: "cyber",
                },
              ],
              usage: {
                ...usage,
                cache_creation_5m_input_tokens: 2,
                cache_creation_1h_input_tokens: 7,
              },
              durationMs: 50,
              costUsd: 0.003,
              costSource: "provider",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const { serverUrl } = await serveStubbedFetch();
    const result = await qgrid("anthropic/claude-fable-5", { serverUrl }).doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    } as never);

    expect(result.response?.modelId).toBe("claude-opus-4-8");
    expect(result.providerMetadata?.qgrid).toMatchObject({
      model: "claude-opus-4-8",
      requestedModel: "claude-fable-5",
      costSource: "provider",
      cacheCreation5mInputTokens: 2,
      cacheCreation1hInputTokens: 7,
      modelFallbacks: [
        {
          trigger: "refusal",
          fromModel: "claude-fable-5",
          toModel: "claude-opus-4-8",
        },
      ],
    });
  });

  it("sends logger false to prepareStream", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });

        if (url.includes("/prepareStream")) {
          return new Response(JSON.stringify({ streamId: "s1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/queryStream")) {
          return new Response(
            sseDone({
              text: "streamed",
              content: [{ type: "text", text: "streamed" }],
              finishReason: "stop",
              model: "gpt-6-luna",
              usage,
              durationMs: 100,
              costUsd: 0.01,
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const result = await qgrid("openai/gpt-6-luna").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      providerOptions: {
        qgrid: { logger: false, timeoutMs: 360_000, tokenName: "openai/yds", fallbackModels: [] },
      },
    } as never);
    const parts = [];
    for await (const part of result.stream) {
      parts.push(part);
    }
    expect(parts[0]).toMatchObject({ type: "stream-start", warnings: [
      { type: "unsupported", feature: "providerOptions.qgrid.fallbackModels" },
    ] });

    const prepareCall = calls.find((c) => c.url.includes("/prepareStream"));
    expect(prepareCall?.body.args).toMatchObject({
      logger: false,
      timeout: 360_000,
      tokenName: "openai/yds",
    });
    expect(prepareCall?.body.args).not.toHaveProperty("logMode");
    expect(prepareCall?.body.args).not.toHaveProperty("fallbackModels");

    // SDK는 직접 lifecycle 호출 안 함
    expect(calls.filter((c) => c.url.includes("/createRun"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/finishRun"))).toHaveLength(0);
  });

  it("sends tools and structured output together in an exact stream prepare payload", async () => {
    let prepareArgs: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/prepareStream")) {
          prepareArgs = JSON.parse(String(init?.body)).args;
          return new Response(JSON.stringify({ streamId: "combined-schema" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/queryStream")) {
          return new Response(
            sseDone({
              text: '{"result":"ok"}',
              content: [{ type: "text", text: '{"result":"ok"}' }],
              finishReason: "stop",
              model: "gpt-5.6-terra",
              usage,
              durationMs: 50,
              costUsd: 0.001,
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const result = await qgrid("openai/gpt-5.6-terra").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
      tools: [tool()],
      responseFormat: { type: "json", schema: structuredOutputSchema },
    } as never);
    for await (const _part of result.stream) {
      // drain
    }

    expect(prepareArgs).toEqual({
      prompt: "weather",
      model: "openai/gpt-5.6-terra",
      effort: "low",
      tools: [
        {
          name: "getWeather",
          description: "Get weather",
          inputSchema: tool().inputSchema,
        },
      ],
      jsonSchema: JSON.stringify(structuredOutputSchema),
    });
  });

  it.each([
    ["generate", false, { type: "array", items: { type: "string" } }, "array"],
    ["generate", true, { type: "array", items: { type: "string" } }, "array"],
    ["stream", false, { type: "array", items: { type: "string" } }, "array"],
    ["stream", true, { type: "array", items: { type: "string" } }, "array"],
    ["generate", false, false, "unknown"],
    ["generate", true, false, "unknown"],
    ["stream", false, false, "unknown"],
    ["stream", true, false, "unknown"],
    ["generate", false, true, "unknown"],
    ["generate", true, true, "unknown"],
    ["stream", false, true, "unknown"],
    ["stream", true, true, "unknown"],
  ] as const)(
    "warns and omits unsupported top-level schemas consistently for %s (tools=%s, schema=%j)",
    async (mode, withTools, unsupportedSchema, expectedType) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let args: Record<string, unknown> | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.includes("/query") && !url.includes("/queryStream")) {
            args = JSON.parse(String(init?.body)).args;
            return new Response(
              JSON.stringify({
                text: "ok",
                content: [{ type: "text", text: "ok" }],
                finishReason: "stop",
                model: "gpt-5.6-terra",
                usage,
                durationMs: 10,
                costUsd: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/prepareStream")) {
            args = JSON.parse(String(init?.body)).args;
            return new Response(JSON.stringify({ streamId: "unsupported-schema" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.includes("/queryStream")) {
            return new Response(
              sseDone({
                text: "ok",
                content: [{ type: "text", text: "ok" }],
                finishReason: "stop",
                model: "gpt-5.6-terra",
                usage,
                durationMs: 10,
                costUsd: 0,
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 200 });
        }),
      );

      const options = {
        prompt: [{ role: "user", content: [{ type: "text", text: "answer" }] }],
        ...(withTools ? { tools: [tool()] } : {}),
        responseFormat: {
          type: "json",
          schema: unsupportedSchema,
        },
      } as never;

      if (mode === "generate") {
        await qgrid("openai/gpt-5.6-terra").doGenerate(options);
      } else {
        const result = await qgrid("openai/gpt-5.6-terra").doStream(options);
        for await (const _part of result.stream) {
          // drain
        }
      }

      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`top-level type is "${expectedType}"`),
      );
      expect(args).not.toHaveProperty("jsonSchema");
      expect(args?.tools !== undefined).toBe(withTools);
      warn.mockRestore();
    },
  );

  it("continues a logger-disabled streamed tool run without server runContext", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let streamNumber = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });

        if (url.includes("/prepareStream")) {
          return new Response(JSON.stringify({ streamId: `s${++streamNumber}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("streamId=s1")) {
          return new Response(
            sseDone({
              text: "",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_stream",
                  toolName: "getWeather",
                  input: '{"city":"Seoul"}',
                },
              ],
              finishReason: "tool-calls",
              model: "gpt-6-luna",
              usage,
              durationMs: 100,
              costUsd: 0.01,
            }),
            { status: 200 },
          );
        }
        return new Response(
          sseDone({
            text: "done",
            content: [{ type: "text", text: "done" }],
            finishReason: "stop",
            model: "gpt-6-luna",
            usage,
            durationMs: 80,
            costUsd: 0.005,
          }),
          { status: 200 },
        );
      }),
    );

    const model = qgrid("openai/gpt-6-luna");
    const first = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
      tools: [tool()],
      providerOptions: { qgrid: { logger: false } },
    } as never);
    for await (const _part of first.stream) {
      // drain so the done event records the pending client tool call
    }

    const second = await model.doStream({
      prompt: toolPrompt(["call_stream"]),
      tools: [tool()],
      providerOptions: { qgrid: { logger: false } },
    } as never);
    for await (const _part of second.stream) {
      // drain
    }

    const prepares = calls.filter((call) => call.url.includes("/prepareStream"));
    expect(prepares).toHaveLength(2);
    expect(prepares[1]?.body.args).toMatchObject({
      logger: false,
      toolResults: [{ toolCallId: "call_stream" }],
    });
    expect(prepares[1]?.body.args).not.toHaveProperty("runContext");
  });

  it("does not store or replay qgrid sessionKey threadCoord for Anthropic models", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });

        if (url.includes("/prepareStream")) {
          return new Response(JSON.stringify({ streamId: `s${calls.length}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          sseDone({
            text: "ok",
            content: [{ type: "text", text: "ok" }],
            finishReason: "stop",
            model: "claude-opus-4-8",
            tokenName: "anthropic/yds",
            usage,
            durationMs: 50,
            costUsd: 0,
            runContext: {
              threadCoord: { threadId: "anthropic-thread", workerId: 1, epoch: 0 },
            },
          }),
          { status: 200 },
        );
      }),
    );

    const model = qgrid("anthropic/claude-opus-4-8");
    const providerOptions = { qgrid: { sessionKey: "anthropic-session" } };

    for (const text of ["first", "second"]) {
      const result = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        providerOptions,
      } as never);
      const reader = result.stream.getReader();
      expect(await reader.read()).toMatchObject({ done: false, value: { type: "stream-start", warnings: [] } });
      expect(await reader.read()).toMatchObject({ done: false, value: { type: "text-start" } });
      expect(await reader.read()).toMatchObject({ done: false, value: { type: "text-delta" } });
      expect(await reader.read()).toMatchObject({ done: false, value: { type: "text-end" } });
      expect(await reader.read()).toMatchObject({
        done: false,
        value: { type: "response-metadata", modelId: "claude-opus-4-8" },
      });
      expect(await reader.read()).toMatchObject({ done: false, value: { type: "finish" } });
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    }

    const prepares = calls.filter((c) => c.url.includes("/prepareStream"));
    expect(prepares).toHaveLength(2);
    expect(prepares[0]?.body.args).not.toHaveProperty("runContext");
    expect(prepares[1]?.body.args).not.toHaveProperty("runContext");
  });

  it("stores and replays the qgrid sessionKey threadCoord for Antigravity models", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).args);
      return Response.json({
        text: "ok", model: "gemini-4-hydrogen", tokenName: "antigravity/acc", usage, durationMs: 1, costUsd: 0,
        runContext: { threadCoord: { threadId: "sess-1", workerId: 4, epoch: sent.length, systemHash: "h" } },
      });
    }));
    // Antigravity requests use the CLI-spawn undici transport, which only a loopback server intercepts.
    const { serverUrl } = await serveStubbedFetch();
    const model = qgrid("antigravity/gemini-4-hydrogen", { serverUrl });
    const providerOptions = { qgrid: { sessionKey: "antigravity-session" } };

    for (const text of ["first", "second"]) {
      await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text }] }], providerOptions } as never);
    }

    expect(sent[0]?.cacheAffinityKey).toMatch(/^[0-9a-f]{64}$/);
    expect(sent[0]).not.toHaveProperty("runContext");
    expect(sent[1]?.cacheAffinityKey).toBe(sent[0]?.cacheAffinityKey);
    expect(sent[1]?.runContext).toEqual({ threadCoord: { threadId: "sess-1", workerId: 4, epoch: 1, systemHash: "h" } });
  });

  it("derives the same opaque cache affinity across provider instances without sending sessionKey", async () => {
    const calls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        calls.push(body.args);
        return new Response(
          JSON.stringify({
            text: "ok",
            model: "gpt-6-luna",
            usage,
            durationMs: 10,
            costUsd: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const options = {
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      providerOptions: { qgrid: { sessionKey: "raw-caller-session" } },
    } as never;
    await qgrid("openai/gpt-6-luna").doGenerate(options);
    await qgrid("openai/gpt-6-luna").doGenerate(options);

    const keys = calls.map((args) => args.cacheAffinityKey);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(JSON.stringify(calls)).not.toContain("raw-caller-session");
  });

  it("scopes opaque cache affinity by canonical model", async () => {
    const keys: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const args = JSON.parse(String(init?.body)).args;
        keys.push(args.cacheAffinityKey);
        return new Response(
          JSON.stringify({ text: "ok", model: args.model, usage, durationMs: 10, costUsd: 0 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const options = {
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      providerOptions: { qgrid: { sessionKey: "shared" } },
    } as never;
    await qgrid("openai/gpt-6-luna").doGenerate(options);
    await qgrid("openai/gpt-5.6-luna").doGenerate(options);

    expect(keys[0]).not.toBe(keys[1]);
  });

  it("does not attach a pending tool run when prompt does not match pending tool calls", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        calls.push({ url, body });

        if (url.includes("/query")) {
          return new Response(
            JSON.stringify({
              text: "",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_1",
                  toolName: "getWeather",
                  input: '{"city":"Seoul"}',
                },
              ],
              finishReason: "tool-calls",
              model: "gpt-6-luna",
              usage,
              durationMs: 100,
              costUsd: 0.01,
              runContext: { requestLogId: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const model = qgrid("openai/gpt-6-luna");
    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
      tools: [tool()],
    } as never);

    // 다른 prompt로 호출 (tool result 없음) → overlap, runContext 안 보냄
    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "different" }] }],
      tools: [tool()],
    } as never);

    const secondQuery = calls.filter((c) => c.url.includes("/query"))[1];
    expect(secondQuery?.body.args).not.toHaveProperty("runContext");
    expect(secondQuery?.body.args).not.toHaveProperty("logMode");
  });

  it("rejects removed language-model image options before any request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const model = qgrid("openai/gpt-6-luna");
    for (const method of ["doGenerate", "doStream"] as const) {
      for (const options of [{ imageGeneration: true }, { imageGenerationOptions: { quality: "high" } }]) {
        await expect(model[method]({
          prompt: [{ role: "user", content: [{ type: "text", text: "draw" }] }],
          providerOptions: { qgrid: options },
        } as never)).rejects.toThrow("Use generateImage with qgrid.image()");
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("lists every Antigravity Gemini model a connected account might serve", () => {
    expectTypeOf<QgridAntigravityModel>().toEqualTypeOf<
      | "antigravity/gemini-helium"
      | "antigravity/gemini-4-hydrogen"
      | "antigravity/gemini-4-neon"
      | "antigravity/gemini-4-carbon"
    >();
  });

  it("forwards antigravity/gemini-helium and effort through generate and stream", async () => {
    const sent: Array<{ url: string; args: Record<string, unknown> }> = [];
    const response = {
      text: "ok",
      model: "gemini-helium",
      tokenName: "antigravity/local",
      usage,
      durationMs: 1,
      costUsd: 0,
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/queryStream")) {
        return new Response(sseDone(response), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      sent.push({ url, args: JSON.parse(String(init?.body)).args });
      return Response.json(url.includes("/prepareStream") ? { streamId: "helium-stream" } : response);
    }));
    const { serverUrl } = await serveStubbedFetch();
    const model = qgrid("antigravity/gemini-helium", { serverUrl });
    const prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
    const providerOptions = { qgrid: { effort: "xhigh" } };

    const generated = await model.doGenerate({ prompt, providerOptions } as never);
    const { stream } = await model.doStream({ prompt, providerOptions } as never);
    const parts: unknown[] = [];
    for await (const part of stream) parts.push(part);

    expect(sent).toHaveLength(2);
    expect(sent[0]?.args).toMatchObject({ model: "antigravity/gemini-helium", effort: "xhigh" });
    expect(sent[1]?.args).toMatchObject({ model: "antigravity/gemini-helium", effort: "xhigh" });
    expect(generated.response?.modelId).toBe("gemini-helium");
    expect(
      parts.some(
        (p) =>
          (p as { type?: string; modelId?: string }).type === "response-metadata" &&
          (p as { modelId?: string }).modelId === "gemini-helium",
      ),
    ).toBe(true);
  });

  it("exposes image controls only on the image model options", () => {
    expectTypeOf<Extract<keyof QgridOpenAIProviderOptions, "imageGeneration" | "imageGenerationOptions">>().toEqualTypeOf<never>();
  });

  describe("toolChoice", () => {
    const tools = [tool(), { ...tool(), name: "listCities" }];

    it.each([
      [undefined, ["getWeather", "listCities"], undefined],
      [{ type: "auto" }, ["getWeather", "listCities"], undefined],
      [{ type: "required" }, ["getWeather", "listCities"], "required"],
      [{ type: "tool", toolName: "listCities" }, ["listCities"], "required"],
      [{ type: "none" }, undefined, undefined],
    ])("maps %j the same way for generate and stream", async (toolChoice, names, sent) => {
      const bodies: Array<{ args: { tools?: Array<{ name: string }>; toolChoice?: string } }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)));
          return new Response("stop", { status: 500 });
        }),
      );
      const options = {
        prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
        tools,
        toolChoice,
      } as never;

      await expect(qgrid("openai/gpt-6-luna").doGenerate(options)).rejects.toThrow("500");
      await expect(qgrid("openai/gpt-6-luna").doStream(options)).rejects.toThrow("500");

      expect(bodies).toHaveLength(2);
      for (const { args } of bodies) {
        expect(args.tools?.map(({ name }) => name)).toEqual(names);
        expect(args.toolChoice).toBe(sent);
      }
    });
  });

  describe("language-model image input", () => {
    let queryBody: { args: Record<string, unknown> };
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.includes("/query")) {
            queryBody = JSON.parse(String(init?.body));
            return new Response(
              JSON.stringify({
                text: "ok",
                content: [{ type: "text", text: "ok" }],
                finishReason: "stop",
                model: "gpt-6-luna",
                usage,
                durationMs: 100,
                costUsd: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("{}", { status: 200 });
        }),
      );
    });
    const prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "earlier" },
          { type: "file", mediaType: "image/png", data: "iVBORw0KGgoBAgM" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "describe this" },
          { type: "file", mediaType: "image/jpeg", data: new Uint8Array([1, 2, 3]) },
        ],
      },
    ];

    it("sends user images to openai models as input and history input_image", async () => {
      const result = await qgrid("openai/gpt-6-luna").doGenerate({ prompt } as never);

      expect(queryBody.args).toMatchObject({
        prompt: "describe this",
        input: [
          { type: "text", text: "describe this", text_elements: [] },
          { type: "image", url: "data:image/jpeg;base64,AQID" },
        ],
      });
      expect(JSON.parse(String(queryBody.args.history))[0].content).toEqual([
        { type: "input_text", text: "earlier" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoBAgM" },
      ]);
      expect(result.warnings).toEqual([]);
    });

    it("sends user images to anthropic models as input and history input_image", async () => {
      const { serverUrl } = await serveStubbedFetch();
      const result = await qgrid("anthropic/claude-haiku-5-5", { serverUrl }).doGenerate({
        prompt,
      } as never);

      expect(JSON.stringify(queryBody.args.input)).toContain('"type":"image"');
      expect(JSON.stringify(queryBody.args.history)).toContain("input_image");
      expect(result.warnings).toEqual([]);
    });

    it("keeps a conversation going with images beyond the 9M image-edit limit", async () => {
      const { serverUrl } = await serveStubbedFetch();
      const photo = { type: "file", mediaType: "image/jpeg", data: "A".repeat(9_500_000) };
      const send = (images: unknown[]) =>
        qgrid("anthropic/claude-haiku-5-5", { serverUrl }).doGenerate({
          prompt: [{ role: "user", content: images }],
        } as never);

      await expect(send([photo])).resolves.toMatchObject({ warnings: [] });
      await expect(send([photo, photo, photo])).rejects.toThrow("too large for JSON transport");
    });

    it("drops images for antigravity models with an unsupported warning", async () => {
      const { serverUrl } = await serveStubbedFetch();
      const result = await qgrid("antigravity/gemini-helium", { serverUrl }).doGenerate({
        prompt,
      } as never);

      expect(queryBody.args.input).toBeUndefined();
      expect(String(queryBody.args.history)).not.toContain("input_image");
      expect(result.warnings).toEqual([
        expect.objectContaining({ type: "unsupported", feature: "image input" }),
      ]);
    });

    it("warns about call options and provider tools that are not sent", async () => {
      const result = await qgrid("openai/gpt-6-luna").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        temperature: 0,
        maxOutputTokens: 100,
        tools: [{ type: "provider", id: "openai.web_search", name: "web_search", args: {} }],
      } as never);

      expect(result.warnings).toEqual([
        { type: "unsupported", feature: "maxOutputTokens" },
        { type: "unsupported", feature: "temperature" },
        { type: "unsupported", feature: "provider-defined tool openai.web_search" },
      ]);
    });

    it("warns when toolChoice matches no function tool", async () => {
      const result = await qgrid("openai/gpt-6-luna").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [{ type: "function", name: "search", inputSchema: { type: "object" } }],
        toolChoice: { type: "tool", toolName: "missing" },
      } as never);

      expect(result.warnings).toEqual([
        expect.objectContaining({ type: "unsupported", feature: "toolChoice" }),
      ]);
    });

    it("warns about user files that are not images", async () => {
      const result = await qgrid("openai/gpt-6-luna").doGenerate({
        prompt: [
          {
            role: "user",
            content: [
              { type: "text", text: "summarize" },
              { type: "file", mediaType: "application/pdf", data: "JVBERi0" },
            ],
          },
        ],
      } as never);

      expect(JSON.stringify(queryBody)).not.toContain("JVBERi0");
      expect(result.warnings).toEqual([
        expect.objectContaining({ type: "unsupported", feature: "file input" }),
      ]);
    });

    it("sends user images to prepareStream for openai streaming", async () => {
      let prepareBody: { args: Record<string, unknown> } | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          prepareBody = JSON.parse(String(init?.body));
          return new Response("stop", { status: 500 });
        }),
      );

      await expect(qgrid("openai/gpt-6-luna").doStream({ prompt } as never)).rejects.toThrow(
        "prepareStream 500",
      );
      expect(prepareBody?.args.input).toEqual([
        { type: "text", text: "describe this", text_elements: [] },
        { type: "image", url: "data:image/jpeg;base64,AQID" },
      ]);
    });
  });


  // ── SON-527: 툴 사용 시 봉투 증분 파싱으로 answer 델타 재방출 ──
  describe("envelope answer delta re-emission with tools", () => {
    function stubStreamFetch(deltas: string[], done: unknown, toolCallIdPrefix?: string) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/prepareStream")) {
            return new Response(JSON.stringify({ streamId: "s-envelope", toolCallIdPrefix }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.includes("/queryStream")) {
            const encoder = new TextEncoder();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  for (const text of deltas) {
                    controller.enqueue(
                      encoder.encode(`event: delta\ndata: ${JSON.stringify({ text })}\n\n`),
                    );
                  }
                  controller.enqueue(
                    encoder.encode(`event: done\ndata: ${JSON.stringify(done)}\n\n`),
                  );
                  controller.close();
                },
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 200 });
        }),
      );
    }

    async function collectParts(options: Record<string, unknown>) {
      const result = await qgrid("openai/gpt-6-luna").doStream(options as never);
      const parts: Array<Record<string, unknown>> = [];
      for await (const part of result.stream) {
        parts.push(part as Record<string, unknown>);
      }
      return parts;
    }

    it("re-emits answer text deltas before done and skips the done full-text fallback", async () => {
      const answer = "일본 여행이라면 도현 #1333 추천해요";
      const envelope = `{"result":{"action":"answer","answer":${JSON.stringify(answer)},"toolCalls":null}}`;
      // 이스케이프/키 경계가 잘리도록 어색한 지점에서 자른 델타
      const deltas = [
        envelope.slice(0, 18),
        envelope.slice(18, 29),
        envelope.slice(29, 47),
        envelope.slice(47),
      ];
      stubStreamFetch(deltas, {
        text: answer,
        content: [{ type: "text", text: answer }],
        finishReason: "stop",
        model: "gpt-6-luna",
        usage,
        durationMs: 100,
        costUsd: 0.01,
      });

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [tool()],
      });

      const textDeltas = parts.filter((p) => p.type === "text-delta");
      expect(textDeltas.length).toBeGreaterThan(1); // done 이전 증분 방출
      expect(textDeltas.map((p) => p.delta).join("")).toBe(answer); // 중복 없이 정확히 1회
      expect(parts.filter((p) => p.type === "text-start")).toHaveLength(1);
      expect(parts.at(-1)).toMatchObject({ type: "finish" });
    });

    it("stays silent on tool_call envelopes and still maps tool-call content", async () => {
      const envelope =
        '{"result":{"action":"tool_call","answer":null,"toolCalls":[{"toolName":"getWeather","args":"{\\"city\\":\\"tokyo\\"}"}]}}';
      stubStreamFetch([envelope.slice(0, 40), envelope.slice(40)], {
        text: "",
        content: [
          { type: "tool-call", toolCallId: "qg_1", toolName: "getWeather", input: '{"city":"tokyo"}' },
        ],
        finishReason: "tool-calls",
        model: "gpt-6-luna",
        usage,
        durationMs: 100,
        costUsd: 0.01,
      });

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
        tools: [tool()],
      });

      expect(parts.filter((p) => p.type === "text-delta")).toHaveLength(0);
      expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "tool-calls" },
      });
    });

    it.each([
      ["as they arrive", "call_abc", ['{"city":', '"tokyo"}']],
      ["at once when an older server sends no id prefix", undefined, ['{"city":"tokyo"}']],
    ])("emits tool arguments %s", async (_name, toolCallIdPrefix, expectedDeltas) => {
      const envelope =
        '{"result":{"action":"tool_call","answer":null,"toolCalls":[{"toolName":"getWeather","args":"{\\"city\\":\\"tokyo\\"}"}]}}';
      const cut = envelope.indexOf('\\"tokyo');
      const id = "call_abc_0";
      stubStreamFetch(
        [envelope.slice(0, cut), envelope.slice(cut)],
        {
          text: "",
          content: [
            { type: "tool-call", toolCallId: id, toolName: "getWeather", input: '{"city":"tokyo"}' },
          ],
          finishReason: "tool-calls",
          model: "gpt-6-luna",
          usage,
          durationMs: 100,
          costUsd: 0.01,
        },
        toolCallIdPrefix,
      );

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
        tools: [tool()],
      });

      expect(parts.filter((p) => String(p.type).startsWith("tool-"))).toEqual([
        { type: "tool-input-start", id, toolName: "getWeather" },
        ...expectedDeltas.map((delta) => ({ type: "tool-input-delta", id, delta })),
        { type: "tool-input-end", id },
        { type: "tool-call", toolCallId: id, toolName: "getWeather", input: '{"city":"tokyo"}' },
      ]);
    });

    it("re-emits raw answer JSON deltas when tools and a user schema are combined", async () => {
      const answerObj = { result: "일본 여행 특집" };
      const rawAnswer = JSON.stringify(answerObj);
      const envelope = `{"result":{"action":"answer","answer":${rawAnswer},"toolCalls":null}}`;
      stubStreamFetch(
        [envelope.slice(0, 45), envelope.slice(45, 52), envelope.slice(52)],
        {
          text: rawAnswer,
          content: [{ type: "text", text: rawAnswer }],
          finishReason: "stop",
          model: "gpt-6-luna",
          usage,
          durationMs: 100,
          costUsd: 0.01,
        },
      );

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [tool()],
        responseFormat: { type: "json", schema: structuredOutputSchema },
      });

      const textDeltas = parts.filter((p) => p.type === "text-delta");
      expect(textDeltas.length).toBeGreaterThan(1);
      const streamed = textDeltas.map((p) => p.delta).join("");
      expect(streamed).toBe(rawAnswer); // raw JSON verbatim → partialOutputStream 부분 파싱 가능
      expect(JSON.parse(streamed)).toEqual(answerObj);
    });

    it("does not stream an answer the server rejects because a tool call was required", async () => {
      const answer = "완성본";
      stubStreamFetch(
        ['{"result":{"action":"answer","answer":"조각","toolCalls":null}}'],
        {
          text: answer,
          content: [{ type: "text", text: answer }],
          finishReason: "stop",
          model: "claude-sonnet-5",
          usage,
          durationMs: 100,
          costUsd: 0.01,
        },
      );

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [tool()],
        toolChoice: { type: "required" },
      });

      // Only `done` may emit text: an older server ignores the field and completes normally.
      expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual([answer]);
    });

    it("falls back to the done full-text emission when no deltas arrive", async () => {
      const answer = "델타 없는 완성본";
      stubStreamFetch([], {
        text: answer,
        content: [{ type: "text", text: answer }],
        finishReason: "stop",
        model: "gpt-6-luna",
        usage,
        durationMs: 100,
        costUsd: 0.01,
      });

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [tool()],
      });

      const textDeltas = parts.filter((p) => p.type === "text-delta");
      expect(textDeltas.map((p) => p.delta).join("")).toBe(answer);
    });

    it("falls back cleanly when a text preamble precedes the envelope (parser silent)", async () => {
      const answer = "폴백 답변";
      const envelope = `{"result":{"action":"answer","answer":${JSON.stringify(answer)},"toolCalls":null}}`;
      stubStreamFetch(["생각해 볼게요. ", envelope], {
        text: answer,
        content: [{ type: "text", text: answer }],
        finishReason: "stop",
        model: "gpt-6-luna",
        usage,
        durationMs: 100,
        costUsd: 0.01,
      });

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [tool()],
      });

      // 프리앰블 원문이 절대 새어나가면 안 되고, done 폴백이 정확히 1회 방출한다.
      const textDeltas = parts.filter((p) => p.type === "text-delta");
      expect(textDeltas.map((p) => p.delta).join("")).toBe(answer);
      expect(textDeltas.some((p) => String(p.delta).includes("생각해"))).toBe(false);
    });

    it("skips empty-string deltas without emitting empty text parts", async () => {
      const answer = "ok";
      const envelope = `{"result":{"action":"answer","answer":"ok","toolCalls":null}}`;
      stubStreamFetch(["", envelope.slice(0, 30), "", envelope.slice(30), ""], {
        text: answer,
        content: [{ type: "text", text: answer }],
        finishReason: "stop",
        model: "gpt-6-luna",
        usage,
        durationMs: 100,
        costUsd: 0.01,
      });

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        tools: [tool()],
      });

      const textDeltas = parts.filter((p) => p.type === "text-delta");
      expect(textDeltas.every((p) => p.delta !== "")).toBe(true);
      expect(textDeltas.map((p) => p.delta).join("")).toBe(answer);
    });

    it("keeps the no-tools delta path verbatim, even for envelope-looking text", async () => {
      // 툴 없는 호출은 봉투가 없으므로 파서를 태우면 안 된다 — 원문 그대로.
      const fakeEnvelopeText = '{"result":{"action":"answer","answer":"이건 그냥 본문"}}';
      stubStreamFetch([fakeEnvelopeText.slice(0, 20), fakeEnvelopeText.slice(20)], {
        text: fakeEnvelopeText,
        content: [{ type: "text", text: fakeEnvelopeText }],
        finishReason: "stop",
        model: "gpt-6-luna",
        usage,
        durationMs: 100,
        costUsd: 0.01,
      });

      const parts = await collectParts({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      });

      const textDeltas = parts.filter((p) => p.type === "text-delta");
      expect(textDeltas.map((p) => p.delta).join("")).toBe(fakeEnvelopeText);
    });

    it("runs a full streamed tool loop: silent tool_call turn, then streamed answer follow-up", async () => {
      const toolEnvelope =
        '{"result":{"action":"tool_call","answer":null,"toolCalls":[{"toolName":"getWeather","args":"{\\"city\\":\\"Seoul\\"}"}]}}';
      const answer = "서울은 맑아요";
      const answerEnvelope = `{"result":{"action":"answer","answer":${JSON.stringify(answer)},"toolCalls":null}}`;
      const encoder = new TextEncoder();
      let streamNumber = 0;

      const sseFrom = (deltas: string[], done: unknown) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const text of deltas) {
              controller.enqueue(
                encoder.encode(`event: delta\ndata: ${JSON.stringify({ text })}\n\n`),
              );
            }
            controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify(done)}\n\n`));
            controller.close();
          },
        });

      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/prepareStream")) {
            return new Response(JSON.stringify({ streamId: `s${++streamNumber}` }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.includes("streamId=s1")) {
            return new Response(
              sseFrom([toolEnvelope.slice(0, 33), toolEnvelope.slice(33)], {
                text: "",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_loop",
                    toolName: "getWeather",
                    input: '{"city":"Seoul"}',
                  },
                ],
                finishReason: "tool-calls",
                model: "gpt-6-luna",
                usage,
                durationMs: 100,
                costUsd: 0.01,
              }),
              { status: 200 },
            );
          }
          return new Response(
            sseFrom([answerEnvelope.slice(0, 41), answerEnvelope.slice(41)], {
              text: answer,
              content: [{ type: "text", text: answer }],
              finishReason: "stop",
              model: "gpt-6-luna",
              usage,
              durationMs: 80,
              costUsd: 0.005,
            }),
            { status: 200 },
          );
        }),
      );

      const model = qgrid("openai/gpt-6-luna");
      const first = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "weather" }] }],
        tools: [tool()],
      } as never);
      const firstParts: Array<Record<string, unknown>> = [];
      for await (const part of first.stream) firstParts.push(part as Record<string, unknown>);

      // 1턴: tool_call — 봉투 델타가 텍스트로 새면 안 된다.
      expect(firstParts.filter((p) => p.type === "text-delta")).toHaveLength(0);
      expect(firstParts.filter((p) => p.type === "tool-call")).toHaveLength(1);

      const second = await model.doStream({
        prompt: toolPrompt(["call_loop"]),
        tools: [tool()],
      } as never);
      const secondParts: Array<Record<string, unknown>> = [];
      for await (const part of second.stream) secondParts.push(part as Record<string, unknown>);

      // 2턴: 새 파서 인스턴스로 answer 증분 방출.
      const textDeltas = secondParts.filter((p) => p.type === "text-delta");
      expect(textDeltas.length).toBeGreaterThan(1);
      expect(textDeltas.map((p) => p.delta).join("")).toBe(answer);
    });
  });
});

describe("provider 별 effort 타입", () => {
  it("qgrid() 오버로드가 defaultEffort 를 provider 어휘로 제한한다", () => {
    expect(qgrid("openai/gpt-5.6-terra", { defaultEffort: "ultra" })).toBeDefined();
    expect(qgrid("anthropic/claude-opus-5", { defaultEffort: "max" })).toBeDefined();
    // @ts-expect-error ultra 는 Claude Code 어휘가 아니다
    expect(qgrid("anthropic/claude-opus-5", { defaultEffort: "ultra" })).toBeDefined();
    // @ts-expect-error none 은 어느 경로에도 없다
    expect(qgrid("openai/gpt-5.6-terra", { defaultEffort: "none" })).toBeDefined();
  });

  it("provider 별 옵션 타입은 effort 어휘를 나눠 검사한다", () => {
    const openai = { thinking: false, effort: "ultra", verbosity: "low" } satisfies QgridOpenAIProviderOptions;
    const anthropic = { thinking: true, effort: "max", timeoutMs: 1_000 } satisfies QgridAnthropicProviderOptions;
    // @ts-expect-error Anthropic 옵션에는 ultra 가 없다
    const wrong = { effort: "ultra" } satisfies QgridAnthropicProviderOptions;
    expect([openai, anthropic, wrong]).toHaveLength(3);
    // @ts-expect-error thinking accepts only booleans
    const invalidThinking = { thinking: "false" } satisfies QgridOpenAIProviderOptions;
    // @ts-expect-error thinking accepts only booleans for Anthropic too
    const invalidAnthropicThinking = { thinking: 0 } satisfies QgridAnthropicProviderOptions;
    expect([invalidThinking, invalidAnthropicThinking]).toHaveLength(2);
  });
});

describe("qgrid Grok language model", () => {
  type Captured = { url: string; args: Record<string, unknown> };

  function grokOutput(overrides: Record<string, unknown> = {}) {
    return {
      text: "ok",
      content: [{ type: "text", text: "ok" }],
      finishReason: "stop",
      model: "grok-4.7",
      tokenName: "grok/main",
      usage,
      durationMs: 10,
      costUsd: 0.001,
      costSource: "provider",
      providerMetadata: { xai: { costInUsdTicks: 12_345, contextWindow: 256_000 } },
      ...overrides,
    };
  }

  function stubQuery(responses: Array<Record<string, unknown>>): Captured[] {
    const calls: Captured[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const args = JSON.parse(String(init?.body)).args;
        calls.push({ url, args });
        return Response.json(responses[Math.min(calls.length - 1, responses.length - 1)]);
      }),
    );
    return calls;
  }

  const userPrompt = (text: string) => [{ role: "user", content: [{ type: "text", text }] }];

  it("accepts grok/ ids in the overload and posts to the query endpoint without a default effort", async () => {
    const calls = stubQuery([grokOutput()]);
    const model = qgrid("grok/grok-4.7", { defaultEffort: "xhigh" });
    expect(model.modelId).toBe("grok/grok-4.7");
    await model.doGenerate({ prompt: userPrompt("hi") } as never);
    await qgrid("grok/grok-4.7").doGenerate({ prompt: userPrompt("hi") } as never);

    expect(calls[0]?.url).toBe("http://localhost:44900/api/qgrid/query");
    expect(calls[0]?.args).toMatchObject({ prompt: "hi", model: "grok/grok-4.7", effort: "xhigh" });
    expect(calls[1]?.args).not.toHaveProperty("effort");
    expect(calls[1]?.args).not.toHaveProperty("providerOptions");
  });

  it("keeps current and history image parts for grok models", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();
    const calls = stubQuery([grokOutput()]);
    await qgrid("grok/grok-4.7").doGenerate({
      prompt: [
        {
          role: "user",
          content: [
            { type: "text", text: "earlier" },
            { type: "file", mediaType: "image/png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "seen" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "compare" },
            { type: "file", mediaType: "image/jpeg", data: new URL("https://example.com/a.jpg") },
            { type: "file", mediaType: "image/*", data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) },
          ],
        },
      ],
    } as never);

    const args = calls[0]!.args;
    expect(args.prompt).toBe("compare");
    expect(args.input).toEqual([
      { type: "text", text: "compare", text_elements: [] },
      { type: "image", url: "https://example.com/a.jpg" },
      { type: "image", url: "data:image/jpeg;base64,/9j/4A==" },
    ]);
    expect(JSON.parse(String(args.history))).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "earlier" },
          { type: "input_image", image_url: "data:image/png;base64,iVBORw==" },
        ],
      },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "seen" }] },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("identifies image/* base64 for grok models and drops what it cannot identify", async () => {
    const calls = stubQuery([grokOutput()]);
    const result = await qgrid("grok/grok-4.7").doGenerate({
      prompt: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "file", mediaType: "image/*", data: "/9j/4A==" },
            { type: "file", mediaType: "image/*", data: "AQID" },
            { type: "file", mediaType: "image/*", data: "http://example.com/a.jpg" },
          ],
        },
      ],
    } as never);

    expect(calls[0]?.args.input).toEqual([
      { type: "text", text: "describe", text_elements: [] },
      { type: "image", url: "data:image/jpeg;base64,/9j/4A==" },
    ]);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ type: "unsupported", feature: "image input" }),
    );
  });

  it("still drops image parts for antigravity models with a warning", async () => {
    const calls = stubQuery([grokOutput({ model: "gemini-helium", providerMetadata: undefined })]);
    const { serverUrl } = await serveStubbedFetch();
    const result = await qgrid("antigravity/gemini-helium", { serverUrl }).doGenerate({
      prompt: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "file", mediaType: "image/png", data: "iVBORw0KGgoBAgM" },
          ],
        },
      ],
    } as never);
    expect(calls[0]?.args.input).toBeUndefined();
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ type: "unsupported", feature: "image input" }),
    );
  });

  it("maps providerOptions.xai and reports rejected keys as warnings", async () => {
    const calls = stubQuery([grokOutput()]);
    const result = await qgrid("grok/grok-4.7").doGenerate({
      prompt: userPrompt("hi"),
      providerOptions: {
        xai: {
          reasoningEffort: "medium",
          store: true,
          previousResponseId: "resp_1",
          serviceTier: "priority",
          parallelToolCalls: false,
          promptCacheKey: "conv-1",
        },
      },
    } as never);

    const args = calls[0]!.args;
    expect(args.effort).toBe("medium");
    expect(args).not.toHaveProperty("providerOptions");
    expect(args).not.toHaveProperty("serviceTier");
    expect(args.cacheAffinityKey).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(args)).not.toContain("conv-1");
    expect(result.warnings).toEqual([
      { type: "unsupported", feature: "providerOptions.xai.store", details: "qgrid always sends store: false" },
      {
        type: "unsupported",
        feature: "providerOptions.xai.previousResponseId",
        details: "qgrid replays conversation history itself",
      },
      {
        type: "unsupported",
        feature: "providerOptions.xai.serviceTier",
        details: "the Grok subscription proxy's handling of serviceTier is unverified",
      },
      {
        type: "unsupported",
        feature: "providerOptions.xai.parallelToolCalls",
        details: "the Grok subscription proxy's handling of parallelToolCalls is unverified",
      },
    ]);
  });

  it("lets providerOptions.qgrid.effort win over providerOptions.xai.reasoningEffort", async () => {
    const calls = stubQuery([grokOutput()]);
    await qgrid("grok/grok-4.7").doGenerate({
      prompt: userPrompt("hi"),
      providerOptions: { qgrid: { effort: "high" }, xai: { reasoningEffort: "low" } },
    } as never);
    expect(calls[0]?.args.effort).toBe("high");
  });

  it("rejects malformed providerOptions.xai before any request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      qgrid("grok/grok-4.7").doGenerate({
        prompt: userPrompt("hi"),
        providerOptions: { xai: { reasoningEffort: "extreme" } },
      } as never),
    ).rejects.toThrow("invalid providerOptions.xai");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores providerOptions.xai on non-grok models with one warning", async () => {
    const calls = stubQuery([grokOutput({ model: "gpt-6-luna", providerMetadata: undefined })]);
    const result = await qgrid("openai/gpt-6-luna").doGenerate({
      prompt: userPrompt("hi"),
      providerOptions: { xai: { reasoningEffort: "high", store: true } },
    } as never);
    expect(calls[0]?.args.effort).toBe("low");
    expect(calls[0]?.args).not.toHaveProperty("providerOptions");
    expect(result.warnings).toEqual([
      {
        type: "unsupported",
        feature: "providerOptions.xai",
        details: "providerOptions.xai applies only to grok/ models and was ignored for openai/gpt-6-luna.",
      },
    ]);
  });

  it("surfaces providerMetadata.xai next to providerMetadata.qgrid in generate and stream", async () => {
    stubQuery([grokOutput()]);
    const generated = await qgrid("grok/grok-4.7").doGenerate({ prompt: userPrompt("hi") } as never);
    expect(generated.providerMetadata?.xai).toEqual({ costInUsdTicks: 12_345, contextWindow: 256_000 });
    expect(generated.providerMetadata?.qgrid).toMatchObject({ model: "grok-4.7", costSource: "provider" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("prepareStream")
          ? Response.json({ streamId: "grok" })
          : new Response(sseDone(grokOutput())),
      ),
    );
    const streamed = await qgrid("grok/grok-4.7").doStream({ prompt: userPrompt("hi") } as never);
    const parts: Array<{ type: string; providerMetadata?: unknown }> = [];
    const reader = streamed.stream.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
    expect(parts.find((part) => part.type === "finish")?.providerMetadata).toMatchObject({
      xai: { costInUsdTicks: 12_345, contextWindow: 256_000 },
    });
  });

  it("omits providerMetadata.xai when the server does not report it", async () => {
    stubQuery([grokOutput({ providerMetadata: undefined })]);
    const result = await qgrid("grok/grok-4.7").doGenerate({ prompt: userPrompt("hi") } as never);
    expect(result.providerMetadata).not.toHaveProperty("xai");
  });

  it("round-trips native function tools with the same wire shape as openai", async () => {
    const toolCallOutput = grokOutput({
      text: "",
      content: [
        { type: "tool-call", toolCallId: "call_1", toolName: "getWeather", input: '{"city":"call_1"}' },
      ],
      finishReason: "tool-calls",
      runContext: { requestLogId: 7 },
    });
    const calls = stubQuery([toolCallOutput, grokOutput({ text: "sunny", content: [{ type: "text", text: "sunny" }] })]);

    const grok = qgrid("grok/grok-4.7");
    const first = await grok.doGenerate({ prompt: userPrompt("weather"), tools: [tool()] } as never);
    expect(first.finishReason).toEqual({ unified: "tool-calls", raw: "tool_call" });
    expect(first.content).toEqual([
      { type: "tool-call", toolCallId: "call_1", toolName: "getWeather", input: '{"city":"call_1"}' },
    ]);

    const followUp = [
      ...userPrompt("weather"),
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call_1", toolName: "getWeather", input: { city: "call_1" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "getWeather",
            output: { type: "json", value: { temperature: "call_1" } },
          },
        ],
      },
    ];
    const second = await grok.doGenerate({ prompt: followUp, tools: [tool()] } as never);
    expect(second.content).toEqual([{ type: "text", text: "sunny" }]);
    expect(calls[1]?.args).toMatchObject({
      runContext: { requestLogId: 7 },
      toolResults: [{ toolCallId: "call_1", output: '{"temperature":"call_1"}' }],
    });
    expect(JSON.parse(String(calls[1]?.args.history))).toEqual(
      expect.arrayContaining([
        { type: "function_call", name: "getWeather", arguments: '{"city":"call_1"}', call_id: "call_1" },
        { type: "function_call_output", call_id: "call_1", output: '{"temperature":"call_1"}' },
      ]),
    );

    await qgrid("openai/gpt-6-luna").doGenerate({ prompt: userPrompt("weather"), tools: [tool()] } as never);
    expect(calls[2]?.args.tools).toEqual(calls[0]?.args.tools);
    expect(calls[0]?.args.tools).toEqual([
      { name: "getWeather", description: "Get weather", inputSchema: tool().inputSchema },
    ]);
  });

  it("maps streamed native tool calls for grok", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("prepareStream")
          ? Response.json({ streamId: "grok-tools" })
          : new Response(
              sseDone(
                grokOutput({
                  text: "",
                  content: [{ type: "tool-call", toolCallId: "call_s", toolName: "getWeather", input: "{}" }],
                  finishReason: "tool-calls",
                }),
              ),
            ),
      ),
    );
    const result = await qgrid("grok/grok-4.7").doStream({ prompt: userPrompt("weather"), tools: [tool()] } as never);
    const parts: Array<{ type: string }> = [];
    const reader = result.stream.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
    expect(parts).toContainEqual({ type: "tool-call", toolCallId: "call_s", toolName: "getWeather", input: "{}" });
    expect(parts.find((part) => part.type === "finish")).toMatchObject({
      finishReason: { unified: "tool-calls", raw: "tool_call" },
    });
  });

  it("replaces the stored threadCoord when a failover response carries a new workerId", async () => {
    const coord = (workerId: number) => ({ workerId, threadId: "k", epoch: -1, systemHash: "h" });
    const calls = stubQuery([
      grokOutput({ runContext: { threadCoord: coord(1) } }),
      grokOutput({ runContext: { threadCoord: coord(2) } }),
      grokOutput({ runContext: { threadCoord: coord(2) } }),
    ]);
    const model = qgrid("grok/grok-4.7");
    const options = { prompt: userPrompt("hi"), providerOptions: { qgrid: { sessionKey: "grok-failover" } } } as never;
    await model.doGenerate(options);
    await model.doGenerate(options);
    await model.doGenerate(options);

    expect(calls[0]?.args).not.toHaveProperty("runContext");
    expect(calls[1]?.args.runContext).toEqual({ threadCoord: coord(1) });
    expect(calls[2]?.args.runContext).toEqual({ threadCoord: coord(2) });
    expect(calls[0]?.args.cacheAffinityKey).toMatch(/^[0-9a-f]{64}$/);
  });
});
