import crypto from "node:crypto";
import { type ClientRequest } from "node:http";

import { getLogger } from "@logtape/logtape";
import WsClient, { type ClientOptions, type RawData } from "ws";
import { z } from "zod";

import { providerFetch } from "../common/http-client";
import {
  buildCodexIdentityHeaders,
  buildOpenAIResponsesRequest,
  CHATGPT_CODEX_RESPONSES_URL,
  type JsonValue,
  normalizeOpenAIEvent,
  OpenAIProtocolError,
  type OpenAINormalizedEvent,
  type OpenAIResponsesOptions,
  type OpenAIResponsesRequest,
  retryAfterMsFromHeader,
} from "./openai-backend-protocol";
import { abortError, HandshakeGate } from "./openai-concurrency";
import {
  buildStandaloneImageRequest,
  readStandaloneImageResponse,
} from "./openai-image-generation";
import { normalizeOpenAISSE, type OpenAIEventStream } from "./openai-sse";

const logger = getLogger(["qgrid", "openai-direct-client"]);

export interface OpenAIDirectCredentials {
  accessToken: string;
  accountId: string;
}

export interface OpenAITransportRequest {
  body: OpenAIResponsesRequest;
  signal?: AbortSignal;
  sessionId: string;
  threadId: string;
  clientRequestId: string;
}

export interface OpenAIResponsesTransport {
  stream(request: OpenAITransportRequest): OpenAIEventStream;
  close?(): void;
}

export interface OpenAIHttpsTransportOptions {
  credentials: OpenAIDirectCredentials;
  fetch?: typeof fetch;
  refreshCredentials?: () => Promise<OpenAIDirectCredentials>;
}

export interface OpenAIWebSocketLike {
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(
    event: "unexpected-response",
    listener: (request: ClientRequest, response: { statusCode?: number }) => void,
  ): this;
  off(event: string, listener: (...args: never[]) => void): this;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

export type OpenAIWebSocketFactory = (url: string, options: ClientOptions) => OpenAIWebSocketLike;

export interface OpenAIWebSocketTransportOptions extends OpenAIHttpsTransportOptions {
  webSocketFactory?: OpenAIWebSocketFactory;
  /** Shared by every client of one token; a transport without one paces only itself. */
  handshakeGate?: HandshakeGate;
  /** Names the token in diagnostics. */
  tokenName?: string;
}

type SocketRecord =
  | { kind: "open" }
  | { kind: "message"; data: RawData; isBinary: boolean }
  | { kind: "close"; code: number; reason: string }
  | { kind: "error"; error: Error }
  | { kind: "rejected"; status?: number };

const MAX_BUFFERED_SOCKET_RECORDS = 1600;
const AFFINITY_IDLE_TTL_MS = 5 * 60_000;

// A stalled upgrade would otherwise hold its handshake slot until the request timeout.
const HANDSHAKE_TIMEOUT_MS = 15_000;

function websocketUrl(url: string): string {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch (error) {
    throw new OpenAIProtocolError(`Invalid OpenAI Responses URL: ${String(error)}`);
  }

  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";

  return parsed.toString();
}

function rawDataText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");

  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");

  return Buffer.from(data).toString("utf8");
}

function socketEvents(socket: OpenAIWebSocketLike, initialSignal?: AbortSignal) {
  const records: SocketRecord[] = [];
  let recordHead = 0;
  const waiters: Array<(record: SocketRecord) => void> = [];
  let active = true;
  let boundSignal: AbortSignal | undefined;

  const bufferedCount = () => records.length - recordHead;

  const dequeueRecord = (): SocketRecord | undefined => {
    if (recordHead >= records.length) return undefined;
    const item = records[recordHead]!;
    recordHead += 1;

    if (recordHead === records.length) {
      records.length = 0;
      recordHead = 0;
    } else if (recordHead >= 64 && recordHead * 2 >= records.length) {
      records.splice(0, recordHead);
      recordHead = 0;
    }

    return item;
  };

  const push = (record: SocketRecord) => {
    if (!active) return;
    const waiter = waiters.shift();

    if (waiter) waiter(record);
    else if (bufferedCount() < MAX_BUFFERED_SOCKET_RECORDS) records.push(record);
    else {
      active = false;
      records.length = 0;
      recordHead = 0;
      socket.terminate();

      const overflow = {
        kind: "error" as const,
        error: new OpenAIProtocolError(
          `OpenAI WebSocket exceeded the ${MAX_BUFFERED_SOCKET_RECORDS}-record receive buffer`,
          "websocket_backpressure",
        ),
      };

      const overflowWaiter = waiters.shift();

      if (overflowWaiter) overflowWaiter(overflow);
      else records.push(overflow);
    }
  };

  const onOpen = () => push({ kind: "open" });
  const onMessage = (data: RawData, isBinary: boolean) => push({ kind: "message", data, isBinary });

  const onClose = (code: number, reason: Buffer) =>
    push({ kind: "close", code, reason: reason.toString() });

  const onError = (error: Error) => push({ kind: "error", error });

  const onUnexpectedResponse = (_request: ClientRequest, response: { statusCode?: number }) =>
    push({ kind: "rejected", status: response.statusCode });

  socket.on("open", onOpen);
  socket.on("message", onMessage);
  socket.on("close", onClose);
  socket.on("error", onError);
  socket.on("unexpected-response", onUnexpectedResponse);

  const onAbort = () => {
    socket.terminate();
    push({ kind: "error", error: abortError(boundSignal!) });
  };

  const attachAbort = (signal?: AbortSignal) => {
    boundSignal?.removeEventListener("abort", onAbort);
    boundSignal = signal;

    if (!signal) return;

    if (signal.aborted) {
      onAbort();

      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
  };

  const detachAbort = () => {
    boundSignal?.removeEventListener("abort", onAbort);
    boundSignal = undefined;
  };

  attachAbort(initialSignal);

  return {
    next: () => {
      const nextRecord = dequeueRecord();

      return nextRecord
        ? Promise.resolve(nextRecord)
        : new Promise<SocketRecord>((resolve) => waiters.push(resolve));
    },
    cleanup: () => {
      active = false;
      detachAbort();
      socket.off("open", onOpen);
      socket.off("message", onMessage);
      socket.off("close", onClose);
      // error 리스너는 남긴다(active=false라 push는 no-op). CONNECTING 소켓의 terminate()는
      // 다음 tick에 error를 emit하므로, 떼어 두면 Unhandled 'error'로 프로세스가 죽는다.
      socket.off("unexpected-response", onUnexpectedResponse);
      records.length = 0;
      recordHead = 0;

      const closed = {
        kind: "error" as const,
        error: new OpenAIProtocolError("OpenAI WebSocket event stream was closed"),
      };

      waiters.splice(0).forEach((waiter) => waiter(closed));
    },
    attachAbort,
    detachAbort,
  };
}

function cacheAffinityUuid(key: string): string {
  const hex = crypto.createHash("sha256").update(key).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);

  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

type OpenConnection = {
  socket: OpenAIWebSocketLike;
  events: ReturnType<typeof socketEvents>;
};

/** The backend refused the upgrade, so `response.create` was never sent. */
type RejectedHandshake = { rejection: OpenAIProtocolError };

type AffinityConnection = OpenConnection & {
  lastUsedAt: number;
  closed?: boolean;
};

export class OpenAIWebSocketTransport implements OpenAIResponsesTransport {
  static readonly MAX_AFFINITY_CONNECTIONS = 16;
  credentials: OpenAIDirectCredentials;
  readonly refreshCredentials?: () => Promise<OpenAIDirectCredentials>;
  readonly webSocketFactory: OpenAIWebSocketFactory;
  readonly affinityConnections = new Map<string, AffinityConnection>();
  readonly busyAffinities = new Set<string>();
  readonly handshakeGate: HandshakeGate;

  constructor(private readonly options: OpenAIWebSocketTransportOptions) {
    this.credentials = options.credentials;
    this.handshakeGate = options.handshakeGate ?? new HandshakeGate();
    this.refreshCredentials = options.refreshCredentials;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url, wsOptions) => new WsClient(url, wsOptions));
  }

  close(): void {
    this.affinityConnections.forEach(({ socket, events }) => {
      events.cleanup();
      socket.close(1000, "transport closed");
    });
    this.affinityConnections.clear();
    this.busyAffinities.clear();
  }

  private pruneExpiredIdleConnections(now: number): void {
    for (const [key, entry] of this.affinityConnections) {
      if (this.busyAffinities.has(key)) continue;

      if (entry.closed || now - entry.lastUsedAt >= AFFINITY_IDLE_TTL_MS) {
        this.affinityConnections.delete(key);
        entry.events.cleanup();

        if (!entry.closed) entry.socket.close(1000, "affinity idle expired");
      }
    }
  }

  // 유휴 연결만 축출한다. 전부 사용 중이면 false를 반환해 일회성 소켓으로 처리한다.
  rememberAffinityConnection(threadId: string, connection: AffinityConnection): boolean {
    this.pruneExpiredIdleConnections(Date.now());

    if (
      !this.affinityConnections.has(threadId) &&
      this.affinityConnections.size >= OpenAIWebSocketTransport.MAX_AFFINITY_CONNECTIONS
    ) {
      const idleKey = [...this.affinityConnections.keys()].find(
        (key) => !this.busyAffinities.has(key),
      );

      if (idleKey === undefined) return false;
      const idle = this.affinityConnections.get(idleKey)!;
      idle.events.cleanup();
      idle.socket.close(1000, "affinity cache evicted");
      this.affinityConnections.delete(idleKey);
    }

    this.affinityConnections.delete(threadId);
    this.affinityConnections.set(threadId, connection);

    // 유휴 상태에서 backend 가 끊은 소켓을 다음 요청이 집어들지 않도록 캐시에서 제거한다.
    const drop = () => {
      connection.closed = true;

      if (this.busyAffinities.has(threadId)) return;

      if (this.affinityConnections.get(threadId) !== connection) return;
      this.affinityConnections.delete(threadId);
      connection.events.cleanup();
    };

    connection.socket.on("close", drop);
    connection.socket.on("error", drop);

    return true;
  }

  /** Opens a socket under the token's handshake limit. */
  private async connect(
    request: OpenAITransportRequest,
  ): Promise<OpenConnection | RejectedHandshake> {
    if (!this.handshakeGate.tryEnter()) await this.handshakeGate.enter(request.signal);

    try {
      if (request.signal?.aborted) throw abortError(request.signal);

      const socket = this.webSocketFactory(websocketUrl(CHATGPT_CODEX_RESPONSES_URL), {
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        headers: {
          ...buildCodexIdentityHeaders(this.credentials.accessToken, this.credentials.accountId, {
            sessionId: request.sessionId,
            threadId: request.threadId,
            clientRequestId: request.clientRequestId,
          }),
          "OpenAI-Beta": "responses_websockets=2026-02-06",
        },
      });

      const events = socketEvents(socket, request.signal);
      const handshake = await events.next();

      if (handshake.kind === "open") return { socket, events };
      events.cleanup();
      socket.terminate();

      if (handshake.kind === "rejected") {
        return {
          rejection: new OpenAIProtocolError(
            `OpenAI WebSocket handshake rejected${handshake.status ? ` with HTTP ${handshake.status}` : ""}`,
            undefined,
            handshake.status,
          ),
        };
      }

      if (handshake.kind === "error") throw handshake.error;

      throw new OpenAIProtocolError("OpenAI WebSocket closed before the handshake completed");
    } finally {
      this.handshakeGate.leave();
    }
  }

  async *stream(request: OpenAITransportRequest): AsyncGenerator<OpenAINormalizedEvent> {
    let refreshed = false;

    while (true) {
      if (request.signal?.aborted) throw abortError(request.signal);
      const now = Date.now();
      this.pruneExpiredIdleConnections(now);
      const hasAffinity = request.body.prompt_cache_key !== undefined;
      const retainConnection = hasAffinity && !this.busyAffinities.has(request.threadId);

      if (retainConnection) this.busyAffinities.add(request.threadId);
      const entry = retainConnection ? this.affinityConnections.get(request.threadId) : undefined;

      if (entry?.closed) {
        this.affinityConnections.delete(request.threadId);
        entry.events.cleanup();
      }

      const cached = entry?.closed ? undefined : entry;

      if (cached) {
        cached.lastUsedAt = now;
        this.affinityConnections.delete(request.threadId);
        this.affinityConnections.set(request.threadId, cached);
      }

      let retained = retainConnection;
      let connection: OpenConnection | undefined = cached;
      let completed = false;

      try {
        if (connection) {
          connection.events.attachAbort(request.signal);
        } else {
          const opened = await this.connect(request);

          if ("rejection" in opened) {
            const { rejection } = opened;

            if (rejection.status === 401 && !refreshed && this.refreshCredentials) {
              this.credentials = await this.refreshCredentials();
              refreshed = true;
              continue;
            }

            if (rejection.status !== 403) throw rejection;
            logger.warn(
              `OpenAI WebSocket handshake rejected with HTTP 403 on ${this.options.tokenName ?? "unnamed token"}; sending request ${request.clientRequestId} over HTTPS`,
            );

            yield* new OpenAIHttpsTransport({
              credentials: this.credentials,
              fetch: this.options.fetch,
              refreshCredentials: refreshed ? undefined : this.refreshCredentials,
            }).stream(request);

            return;
          }

          connection = opened;

          if (retainConnection) {
            retained = this.rememberAffinityConnection(request.threadId, {
              ...connection,
              lastUsedAt: Date.now(),
            });
          }
        }

        const { socket, events } = connection;

        await new Promise<void>((resolve, reject) => {
          socket.send(JSON.stringify({ type: "response.create", ...request.body }), (error) =>
            error ? reject(error) : resolve(),
          );
        });

        while (true) {
          const record = await events.next();

          if (record.kind === "message") {
            if (record.isBinary) {
              throw new OpenAIProtocolError("OpenAI WebSocket sent an unexpected binary message");
            }

            let raw: JsonValue;

            try {
              // JSON.parse without a reviver yields only JSON values.
              raw = JSON.parse(rawDataText(record.data));
            } catch {
              throw new OpenAIProtocolError("OpenAI WebSocket sent invalid JSON");
            }

            const event = normalizeOpenAIEvent(raw);

            if (!event) continue;

            if (event.type === "completed") {
              completed = true;

              if (retained) {
                events.detachAbort();
                const current = this.affinityConnections.get(request.threadId);

                if (current) current.lastUsedAt = Date.now();
              } else {
                socket.close(1000, "response completed");
              }

              yield event;

              return;
            }

            yield event;

            if (event.type === "error") throw event.error;
          } else if (record.kind === "error") {
            throw record.error;
          } else if (record.kind === "close") {
            throw new OpenAIProtocolError(
              `OpenAI WebSocket closed before a terminal response event (${record.code}${record.reason ? `: ${record.reason}` : ""})`,
            );
          } else {
            throw new OpenAIProtocolError("OpenAI WebSocket emitted an unexpected handshake event");
          }
        }
      } finally {
        if (connection && (!completed || !retained)) {
          if (retained) this.affinityConnections.delete(request.threadId);
          connection.events.cleanup();

          if (!completed) connection.socket.terminate();
        }

        if (retainConnection) this.busyAffinities.delete(request.threadId);
      }
    }
  }
}

// OpenAI error bodies carry `error` as a string or as { message, code }; mistyped fields are ignored.
const openAIErrorBodySchema = z.looseObject({
  error: z.unknown().optional(),
  message: z.string().optional().catch(undefined),
  code: z.string().optional().catch(undefined),
});

const openAIErrorDetailSchema = z.looseObject({
  message: z.string().optional().catch(undefined),
  code: z.string().optional().catch(undefined),
});

function requestsTransparentImage(
  imageGeneration: OpenAIResponsesOptions["imageGeneration"],
): boolean {
  return (
    imageGeneration !== undefined &&
    imageGeneration !== true &&
    imageGeneration !== false &&
    imageGeneration.background === "transparent"
  );
}

async function responseError(response: Response): Promise<OpenAIProtocolError> {
  const text = await response.text().catch(() => "");
  let message = text || response.statusText || `HTTP ${response.status}`;
  let code: string | undefined;

  try {
    const parsed = openAIErrorBodySchema.safeParse(JSON.parse(text));

    if (parsed.success) {
      const error = parsed.data.error;
      const errorDetail = openAIErrorDetailSchema.safeParse(error).data;
      message =
        errorDetail?.message ?? parsed.data.message ?? z.string().safeParse(error).data ?? message;
      code = errorDetail?.code ?? parsed.data.code;
    }
  } catch {
    code = undefined;
  }

  return new OpenAIProtocolError(
    message,
    code,
    response.status,
    retryAfterMsFromHeader(response.headers.get("retry-after")),
  );
}

export class OpenAIHttpsTransport implements OpenAIResponsesTransport {
  credentials: OpenAIDirectCredentials;
  readonly fetchImpl: typeof fetch;
  readonly refreshCredentials?: () => Promise<OpenAIDirectCredentials>;

  constructor(options: OpenAIHttpsTransportOptions) {
    this.credentials = options.credentials;
    this.fetchImpl = options.fetch ?? providerFetch;
    this.refreshCredentials = options.refreshCredentials;
  }

  async *stream(request: OpenAITransportRequest): AsyncGenerator<OpenAINormalizedEvent> {
    let refreshed = false;
    const serializedBody = JSON.stringify(request.body);

    while (true) {
      const response = await this.fetchImpl(CHATGPT_CODEX_RESPONSES_URL, {
        method: "POST",
        headers: buildCodexIdentityHeaders(
          this.credentials.accessToken,
          this.credentials.accountId,
          {
            sessionId: request.sessionId,
            threadId: request.threadId,
            clientRequestId: request.clientRequestId,
          },
        ),
        body: serializedBody,
        signal: request.signal,
      });

      if (response.status === 401 && !refreshed && this.refreshCredentials) {
        await response.body?.cancel();
        this.credentials = await this.refreshCredentials();
        refreshed = true;
        continue;
      }

      if (!response.ok) throw await responseError(response);

      if (!response.body) throw new OpenAIProtocolError("OpenAI response had no body");

      for await (const event of normalizeOpenAISSE(response.body)) {
        yield event;
      }

      return;
    }
  }
}

export interface OpenAIDirectClientOptions extends OpenAIWebSocketTransportOptions {
  transport?: OpenAIResponsesTransport;
  transportKind?: "https" | "websocket";
}

export class OpenAIDirectClient {
  readonly transport: OpenAIResponsesTransport;
  imageCredentials: OpenAIDirectCredentials;

  constructor(readonly options: OpenAIDirectClientOptions) {
    this.imageCredentials = options.credentials;
    this.transport =
      options.transport ??
      (options.transportKind === "websocket"
        ? new OpenAIWebSocketTransport(options)
        : new OpenAIHttpsTransport(options));
  }

  responses(options: OpenAIResponsesOptions, signal?: AbortSignal): OpenAIEventStream {
    // Hosted Responses image tools turn driver reasoning effort into an unsupported
    // `complexity` (2026-11-09 probe), so every image request uses standalone Images.
    if (options.model === "gpt-image-2" || options.imageGeneration) {
      return this.standaloneImages(options, signal);
    }

    const clientRequestId = crypto.randomUUID();

    const affinityId = options.promptCacheKey
      ? cacheAffinityUuid(options.promptCacheKey)
      : clientRequestId;

    return this.transport.stream({
      body: buildOpenAIResponsesRequest(
        options.promptCacheKey ? { ...options, promptCacheKey: affinityId } : options,
      ),
      signal,
      sessionId: affinityId,
      // promptCacheKey is already a one-way SDK affinity value, never a raw sessionKey.
      threadId: affinityId,
      clientRequestId,
    });
  }

  async *standaloneImages(
    options: OpenAIResponsesOptions,
    signal?: AbortSignal,
  ): OpenAIEventStream {
    const request = buildStandaloneImageRequest(options);
    const requestId = crypto.randomUUID();
    const serializedBody = JSON.stringify(request.body);

    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();

      const response = await (this.options.fetch ?? providerFetch)(request.url, {
        method: "POST",
        headers: {
          ...buildCodexIdentityHeaders(
            this.imageCredentials.accessToken,
            this.imageCredentials.accountId,
          ),
          Accept: "application/json",
          "x-codex-image-turn-id": requestId,
        },
        body: serializedBody,
        signal,
      });

      if (response.status === 401 && attempt === 0 && this.options.refreshCredentials) {
        await response.body?.cancel();
        this.imageCredentials = await this.options.refreshCredentials();
        continue;
      }

      if (!response.ok) throw await responseError(response);

      const images = await readStandaloneImageResponse(
        response,
        requestsTransparentImage(options.imageGeneration),
      );

      signal?.throwIfAborted();
      yield* images;
      const firstImage = images[0];
      yield {
        type: "completed",
        responseId: requestId,
        model: firstImage?.type === "image" ? firstImage.generation?.model : "gpt-image-2",
      };

      return;
    }
  }

  close(): void {
    this.transport.close?.();
  }
}
