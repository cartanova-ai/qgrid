import http from "node:http";
import { type AddressInfo } from "node:net";

import { describe, expect, it, vi } from "vitest";
import WsClient from "ws";

import { CHATGPT_CODEX_RESPONSES_URL } from "./openai-backend-protocol";
import { HandshakeGate } from "./openai-concurrency";
import {
  OpenAIDirectClient,
  type OpenAIWebSocketFactory,
  type OpenAIWebSocketLike,
} from "./openai-direct-client";

function sse(...events: object[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")),
        );
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

describe("OpenAI direct HTTPS client", () => {
  it("posts the pinned body and Codex identity without live calls", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      sse(
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { id: "r1" } },
      ),
    );
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      fetch: fetchMock,
    });

    expect(await collect(client.responses({ model: "gpt-test", history: [{ type: "message" }] }))).toEqual([
      { type: "text-delta", text: "ok" },
      { type: "completed", responseId: "r1" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(CHATGPT_CODEX_RESPONSES_URL);
    expect(init).toMatchObject({ method: "POST" });
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer access",
      "ChatGPT-Account-ID": "acct",
      originator: "codex_cli_rs",
      "x-client-request-id": expect.any(String),
    });
    expect(init?.headers).not.toHaveProperty("OpenAI-Beta");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "gpt-test",
      input: [{ type: "message" }],
      store: false,
      stream: true,
    });
  });

  it("refreshes once after 401 and uses replacement credentials", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"error":{"message":"expired"}}', { status: 401 }))
      .mockResolvedValueOnce(sse({ type: "response.completed", response: { id: "r2" } }));
    const refresh = vi.fn(async () => ({ accessToken: "new", accountId: "acct2" }));
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "old", accountId: "acct1" },
      fetch: fetchMock,
      refreshCredentials: refresh,
    });

    await collect(client.responses({ model: "gpt-test", history: [] }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer new",
      "ChatGPT-Account-ID": "acct2",
    });
    const firstHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(secondHeaders["session-id"]).toBe(firstHeaders["session-id"]);
    expect(secondHeaders["thread-id"]).toBe(firstHeaders["thread-id"]);
    expect(secondHeaders["x-client-request-id"]).toBe(firstHeaders["x-client-request-id"]);
  });

  it("never replays a POST after a rejected or ambiguous attempt", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{"error":{"message":"busy","code":"rate_limit"}}', {
          status: 429,
          headers: { "retry-after": "0" },
        }),
      )
      .mockResolvedValueOnce(sse({ type: "response.completed", response: { id: "never" } }));
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      fetch: fetchMock,
    });

    await expect(
      collect(client.responses({ model: "gpt-test", history: [] })),
    ).rejects.toThrow("busy");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes abort to fetch and does not retry an aborted request", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      await new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
      );
      throw new Error("unreachable");
    });
    const controller = new AbortController();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      fetch: fetchMock,
    });
    const result = collect(client.responses({ model: "gpt-test", history: [] }, controller.signal));
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses opaque prompt affinity as stable session and thread ids with unique request ids", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      sse({ type: "response.completed", response: { id: "r" } }),
    );
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      fetch: fetchMock,
    });
    await collect(client.responses({ model: "gpt-test", history: [], promptCacheKey: "opaque" }));
    await collect(client.responses({ model: "gpt-test", history: [], promptCacheKey: "opaque" }));
    const firstHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(firstHeaders).toMatchObject({
      "session-id": expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      "thread-id": expect.any(String),
    });
    expect(firstHeaders["thread-id"]).toBe(firstHeaders["session-id"]);
    expect(secondHeaders["session-id"]).toBe(firstHeaders["session-id"]);
    expect(secondHeaders["thread-id"]).toBe(firstHeaders["thread-id"]);
    expect(secondHeaders["x-client-request-id"]).not.toBe(firstHeaders["x-client-request-id"]);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      prompt_cache_key: firstHeaders["session-id"],
    });
  });
});

type Listener = (...args: never[]) => void;

class MockSocket implements OpenAIWebSocketLike {
  readonly listeners = new Map<string, Listener[]>();
  readonly sent: string[] = [];
  closed?: { code?: number; reason?: string };
  terminated = false;
  sendError?: Error;

  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  off(event: string, listener: Listener): this {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
    );
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    (this.listeners.get(event) ?? []).forEach((listener) => listener(...(args as never[])));
  }

  send(data: string, callback?: (error?: Error) => void): void {
    this.sent.push(data);
    callback?.(this.sendError);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }

  terminate(): void {
    this.terminated = true;
  }
}

// error 리스너는 terminate() 뒤 늦게 오는 error를 흡수하려고 cleanup 후에도 남긴다.
function nonErrorListeners(socket: MockSocket): Listener[] {
  return [...socket.listeners].flatMap(([event, listeners]) => (event === "error" ? [] : listeners));
}

function mockedWebSocket() {
  const sockets: MockSocket[] = [];
  const calls: Array<{ url: string; options: { headers?: Record<string, string> } }> = [];
  const factory: OpenAIWebSocketFactory = (url, options) => {
    const socket = new MockSocket();
    sockets.push(socket);
    calls.push({ url, options: options as { headers?: Record<string, string> } });
    return socket;
  };
  return { factory, sockets, calls };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function wsClient(factory: OpenAIWebSocketFactory): OpenAIDirectClient {
  return new OpenAIDirectClient({
    credentials: { accessToken: "access", accountId: "acct" },
    transportKind: "websocket",
    webSocketFactory: factory,
  });
}

/** 새 소켓 요청 시작 + handshake 완료까지 진행시킨다. */
async function startAffinity(
  mock: ReturnType<typeof mockedWebSocket>,
  client: OpenAIDirectClient,
  promptCacheKey: string,
) {
  const before = mock.sockets.length;
  const result = collect(client.responses({ model: "gpt", history: [], promptCacheKey }));
  await tick();
  const socket = mock.sockets[before];
  socket?.emit("open");
  await tick();
  return { result, socket: mock.sockets[mock.sockets.length - 1]! };
}

function completeSocket(socket: MockSocket, id: string): void {
  socket.emit(
    "message",
    Buffer.from(JSON.stringify({ type: "response.completed", response: { id } })),
    false,
  );
}

describe("OpenAI direct Responses WebSocket client", () => {
  it("scheme-swaps the pinned URL, sends identity headers and one response.create body", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });
    const result = collect(client.responses({ model: "gpt-test", history: [{ type: "message" }] }));
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.output_text.delta", delta: "ok" })),
      false,
    );
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r1" } })),
      false,
    );

    await expect(result).resolves.toEqual([
      { type: "text-delta", text: "ok" },
      { type: "completed", responseId: "r1" },
    ]);
    expect(mock.calls[0]).toMatchObject({
      url: "wss://chatgpt.com/backend-api/codex/responses",
      options: {
        headers: {
          Authorization: "Bearer access",
          "ChatGPT-Account-ID": "acct",
          originator: "codex_cli_rs",
          "OpenAI-Beta": "responses_websockets=2026-02-06",
        },
      },
    });
    const headers = mock.calls[0]!.options.headers!;
    expect(headers["x-client-request-id"]).toBe(headers["thread-id"]);
    expect(JSON.parse(mock.sockets[0]!.sent[0]!)).toMatchObject({
      type: "response.create",
      model: "gpt-test",
      input: [{ type: "message" }],
    });
    expect(mock.sockets[0]!.closed).toEqual({ code: 1000, reason: "response completed" });
    expect(mock.sockets[0]!.terminated).toBe(false);
    expect(nonErrorListeners(mock.sockets[0]!)).toHaveLength(0);
  });

  it("reuses one WebSocket for sequential requests with the same prompt affinity", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });

    const firstController = new AbortController();
    const first = collect(
      client.responses(
        { model: "gpt", history: [], promptCacheKey: "shared" },
        firstController.signal,
      ),
    );
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r1" } })),
      false,
    );
    await first;
    firstController.abort();

    const second = collect(
      client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }),
    );
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r2" } })),
      false,
    );
    await second;

    expect(mock.sockets).toHaveLength(1);
    expect(mock.sockets[0]!.sent).toHaveLength(2);
    expect(mock.sockets[0]!.closed).toBeUndefined();
    expect(mock.sockets[0]!.terminated).toBe(false);
  });

  it("aborts a request that reuses a pooled WebSocket", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });
    const first = collect(
      client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }),
    );
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r1" } })),
      false,
    );
    await first;

    const controller = new AbortController();
    const second = collect(
      client.responses(
        { model: "gpt", history: [], promptCacheKey: "shared" },
        controller.signal,
      ),
    );
    await tick();
    controller.abort();

    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(mock.sockets[0]!.terminated).toBe(true);
  });

  it("drops an affinity socket that the backend closed while idle and reconnects", async () => {
    const mock = mockedWebSocket();
    const client = wsClient(mock.factory);

    const first = await startAffinity(mock, client, "shared");
    completeSocket(first.socket, "r1");
    await first.result;

    // 유휴 상태에서 backend 가 소켓을 끊는다.
    first.socket.emit("close", 1006, Buffer.from("idle timeout"));

    const second = await startAffinity(mock, client, "shared");
    completeSocket(second.socket, "r2");
    await expect(second.result).resolves.toEqual([{ type: "completed", responseId: "r2" }]);
    expect(mock.sockets).toHaveLength(2);
  });

  it("never evicts an affinity socket that is still streaming", async () => {
    const mock = mockedWebSocket();
    const client = wsClient(mock.factory);

    const busy = [];
    for (let i = 0; i < 16; i++) busy.push(await startAffinity(mock, client, `key-${i}`));

    // 17번째 handshake 는 캐시가 가득 찬 상태에서 들어온다.
    const overflow = await startAffinity(mock, client, "key-16");
    completeSocket(overflow.socket, "overflow");
    await expect(overflow.result).resolves.toEqual([
      { type: "completed", responseId: "overflow" },
    ]);

    // 진행 중이던 가장 오래된 응답은 끊기지 않고 그대로 완료돼야 한다.
    expect(busy[0]!.socket.closed).toBeUndefined();
    expect(busy[0]!.socket.terminated).toBe(false);
    completeSocket(busy[0]!.socket, "r0");
    await expect(busy[0]!.result).resolves.toEqual([{ type: "completed", responseId: "r0" }]);

    for (let i = 1; i < 16; i++) {
      completeSocket(busy[i]!.socket, `r${i}`);
      await busy[i]!.result;
    }
  });

  it("isolates concurrent requests with the same prompt affinity", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });
    const first = collect(
      client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }),
    );
    mock.sockets[0]!.emit("open");
    await tick();

    const second = collect(
      client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }),
    );
    mock.sockets[1]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.output_text.delta", delta: "first" })),
      false,
    );
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r1" } })),
      false,
    );
    mock.sockets[1]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.output_text.delta", delta: "second" })),
      false,
    );
    mock.sockets[1]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r2" } })),
      false,
    );

    await expect(first).resolves.toContainEqual({ type: "text-delta", text: "first" });
    await expect(second).resolves.toContainEqual({ type: "text-delta", text: "second" });
    expect(mock.sockets).toHaveLength(2);
  });

  it("rejects an in-flight pooled request when the client closes", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });
    const first = collect(
      client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }),
    );
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r1" } })),
      false,
    );
    await first;

    const second = collect(
      client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }),
    );
    await tick();
    client.close();

    await expect(second).rejects.toThrow("event stream was closed");
  });

  it("fails binary frames and closes without a terminal event without replay", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });
    const binary = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit("message", Buffer.from([1]), true);
    await expect(binary).rejects.toThrow("unexpected binary message");
    expect(mock.sockets[0]!.terminated).toBe(true);
    expect(nonErrorListeners(mock.sockets[0]!)).toHaveLength(0);
    expect(mock.sockets).toHaveLength(1);

    const closed = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[1]!.emit("open");
    await tick();
    mock.sockets[1]!.emit("close", 1006, Buffer.from("lost"));
    await expect(closed).rejects.toThrow("closed before a terminal response event");
    expect(mock.sockets[1]!.terminated).toBe(true);
    expect(mock.sockets).toHaveLength(2);
  });

  it("terminates and removes listeners for invalid JSON, normalized errors, and send failures", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });

    const invalid = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit("message", Buffer.from("{"), false);
    await expect(invalid).rejects.toThrow("invalid JSON");

    const normalized = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[1]!.emit("open");
    await tick();
    mock.sockets[1]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.failed", error: { message: "failed" } })),
      false,
    );
    await expect(normalized).rejects.toThrow("failed");

    const sendFailure = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[2]!.sendError = new Error("send failed");
    mock.sockets[2]!.emit("open");
    await expect(sendFailure).rejects.toThrow("send failed");

    mock.sockets.forEach((socket) => {
      expect(socket.terminated).toBe(true);
      expect(nonErrorListeners(socket)).toHaveLength(0);
    });
  });

  it("terminates on iterator cancellation and when the receive buffer exceeds 1600 records", async () => {
    const mock = mockedWebSocket();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
    });

    const iterator = client.responses({ model: "gpt", history: [] })[Symbol.asyncIterator]();
    const first = iterator.next();
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.output_text.delta", delta: "one" })),
      false,
    );
    await expect(first).resolves.toMatchObject({ value: { type: "text-delta", text: "one" } });
    await iterator.return?.();
    expect(mock.sockets[0]!.terminated).toBe(true);
    expect(nonErrorListeners(mock.sockets[0]!)).toHaveLength(0);

    const overflow = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[1]!.emit("open");
    await tick();
    const ignored = Buffer.from(JSON.stringify({ type: "ignored" }));
    for (let index = 0; index < 1602; index += 1) mock.sockets[1]!.emit("message", ignored, false);
    await expect(overflow).rejects.toMatchObject({ code: "websocket_backpressure" });
    expect(mock.sockets[1]!.terminated).toBe(true);
    expect(nonErrorListeners(mock.sockets[1]!)).toHaveLength(0);
  });

  it("closes on abort and refreshes only one definitive 401 handshake rejection", async () => {
    const mock = mockedWebSocket();
    const refresh = vi.fn(async () => ({ accessToken: "new", accountId: "acct2" }));
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "old", accountId: "acct1" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
      refreshCredentials: refresh,
    });
    const result = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[0]!.emit("unexpected-response", {}, { statusCode: 401 });
    await tick();
    expect(mock.sockets[0]!.terminated).toBe(true);
    expect(mock.calls[1]?.options.headers).toMatchObject({ Authorization: "Bearer new" });
    mock.sockets[1]!.emit("open");
    await tick();
    mock.sockets[1]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "r" } })),
      false,
    );
    await result;
    expect(refresh).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const aborted = collect(
      client.responses({ model: "gpt", history: [] }, controller.signal),
    );
    mock.sockets[2]!.emit("open");
    await tick();
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(mock.sockets[2]!.terminated).toBe(true);
    expect(nonErrorListeners(mock.sockets[2]!)).toHaveLength(0);
  });

  it("opens at most four sockets at once and does not hold a handshake slot while streaming", async () => {
    const mock = mockedWebSocket();
    const client = wsClient(mock.factory);
    const results = Array.from({ length: 7 }, () => collect(client.responses({ model: "gpt", history: [] })));
    await tick();
    expect(mock.sockets).toHaveLength(4);

    // An open, a rejection, and an error each free one slot; none of the responses has finished.
    mock.sockets[0]!.emit("open");
    mock.sockets[1]!.emit("unexpected-response", {}, { statusCode: 429 });
    mock.sockets[2]!.emit("error", new Error("reset"));
    await expect(results[1]).rejects.toMatchObject({ status: 429 });
    await expect(results[2]).rejects.toThrow("reset");
    await tick();
    expect(mock.sockets).toHaveLength(7);

    for (const index of [0, 3, 4, 5, 6]) {
      if (index !== 0) mock.sockets[index]!.emit("open");
      await tick();
      completeSocket(mock.sockets[index]!, `r${index}`);
      await results[index];
    }
  });

  it("shares one token's handshake limit across clients", async () => {
    const mock = mockedWebSocket();
    const handshakeGate = new HandshakeGate(1);
    const [before, after] = ["old", "new"].map(
      (accessToken) =>
        new OpenAIDirectClient({
          credentials: { accessToken, accountId: "acct" },
          transportKind: "websocket",
          webSocketFactory: mock.factory,
          handshakeGate,
        }),
    );
    const first = collect(before!.responses({ model: "gpt", history: [] }));
    const second = collect(after!.responses({ model: "gpt", history: [] }));
    await tick();
    expect(mock.sockets).toHaveLength(1);
    mock.sockets[0]!.emit("open");
    await tick();
    expect(mock.sockets).toHaveLength(2);
    mock.sockets[1]!.emit("open");
    await tick();
    mock.sockets.forEach((socket, index) => completeSocket(socket, `r${index}`));
    await Promise.all([first, second]);
  });

  it("releases handshake slots on abort, while connecting and while waiting", async () => {
    const mock = mockedWebSocket();
    const client = wsClient(mock.factory);
    const connecting = new AbortController();
    const waiting = new AbortController();
    const start = (signal?: AbortSignal) =>
      collect(client.responses({ model: "gpt", history: [], promptCacheKey: "shared" }, signal));
    const blocked = Array.from({ length: 4 }, () => start(connecting.signal));
    const waiter = start(waiting.signal);
    const last = start();
    await tick();
    expect(mock.sockets).toHaveLength(4);

    waiting.abort();
    await expect(waiter).rejects.toMatchObject({ name: "AbortError" });
    expect(mock.sockets).toHaveLength(4);
    connecting.abort();
    for (const result of blocked) await expect(result).rejects.toMatchObject({ name: "AbortError" });
    await tick();
    expect(mock.sockets).toHaveLength(5);
    mock.sockets[4]!.emit("open");
    await tick();
    completeSocket(mock.sockets[4]!, "last");
    await expect(last).resolves.toEqual([{ type: "completed", responseId: "last" }]);
  });

  it("sends the same request once over HTTPS after a 403 handshake", async () => {
    const mock = mockedWebSocket();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      sse(
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { id: "https" } },
      ),
    );
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
      fetch: fetchMock,
    });
    const controller = new AbortController();
    const request = { model: "gpt", history: [{ type: "message" }], promptCacheKey: "shared" };
    const result = collect(client.responses(request, controller.signal));
    mock.sockets[0]!.emit("unexpected-response", {}, { statusCode: 403 });

    await expect(result).resolves.toEqual([
      { type: "text-delta", text: "ok" },
      { type: "completed", responseId: "https" },
    ]);
    expect(mock.sockets).toHaveLength(1);
    expect(mock.sockets[0]!.sent).toEqual([]);
    expect(mock.sockets[0]!.terminated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(CHATGPT_CODEX_RESPONSES_URL);
    expect(init?.signal).toBe(controller.signal);
    const { "OpenAI-Beta": _beta, ...handshakeHeaders } = mock.calls[0]!.options.headers!;
    expect(init?.headers).toEqual(handshakeHeaders);
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "gpt", input: [{ type: "message" }] });

    // The fallback covers one turn: the next one on this affinity tries WebSocket again.
    const next = await startAffinity(mock, client, "shared");
    completeSocket(next.socket, "ws");
    await expect(next.result).resolves.toEqual([{ type: "completed", responseId: "ws" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("propagates the HTTPS failure when the 403 fallback also fails", async () => {
    const mock = mockedWebSocket();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{"error":{"message":"blocked"}}', { status: 403 }));
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
      fetch: fetchMock,
    });
    const result = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[0]!.emit("unexpected-response", {}, { statusCode: 403 });
    await expect(result).rejects.toMatchObject({ message: "blocked", status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mock.sockets).toHaveLength(1);
  });

  it("refreshes credentials at most once across the handshake and its 403 fallback", async () => {
    const mock = mockedWebSocket();
    const refresh = vi.fn(async () => ({ accessToken: "new", accountId: "acct" }));
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 401 }));
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "old", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
      fetch: fetchMock,
      refreshCredentials: refresh,
    });
    const result = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[0]!.emit("unexpected-response", {}, { statusCode: 401 });
    await tick();
    mock.sockets[1]!.emit("unexpected-response", {}, { statusCode: 403 });
    await expect(result).rejects.toMatchObject({ status: 401 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]?.headers).toMatchObject({ Authorization: "Bearer new" });
  });

  it("does not fall back for a failure after response.create was sent", async () => {
    const mock = mockedWebSocket();
    const fetchMock = vi.fn<typeof fetch>();
    const client = new OpenAIDirectClient({
      credentials: { accessToken: "access", accountId: "acct" },
      transportKind: "websocket",
      webSocketFactory: mock.factory,
      fetch: fetchMock,
    });
    const result = collect(client.responses({ model: "gpt", history: [] }));
    mock.sockets[0]!.emit("open");
    await tick();
    mock.sockets[0]!.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "error", status: 403, error: { message: "forbidden" } })),
      false,
    );
    await expect(result).rejects.toThrow("forbidden");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("OpenAI direct Responses WebSocket client over real ws", () => {
  it("survives terminating a socket whose handshake was rejected", async () => {
    const statuses = [401, 429];
    const server = http.createServer();
    server.on("upgrade", (_request, socket) => {
      const status = statuses.shift() ?? 429;
      socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\n\r\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const client = new OpenAIDirectClient({
        credentials: { accessToken: "old", accountId: "acct" },
        transportKind: "websocket",
        webSocketFactory: (_url, options) => new WsClient(`ws://127.0.0.1:${port}`, options),
        refreshCredentials: async () => ({ accessToken: "new", accountId: "acct" }),
      });
      await expect(collect(client.responses({ model: "gpt", history: [] }))).rejects.toThrow(
        "handshake rejected with HTTP 429",
      );
      // ws는 CONNECTING 소켓의 terminate() error를 다음 tick에 emit한다.
      await tick();
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
      server.close();
    }
  });
});
