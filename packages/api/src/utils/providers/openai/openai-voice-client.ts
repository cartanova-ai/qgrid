import crypto from "node:crypto";
import { type ClientRequest } from "node:http";

import WsClient, { type RawData } from "ws";
import { z } from "zod";

import { providerFetch } from "../common/http-client";
import { isJsonObject, jsonString } from "../common/provider-types";
import { type JsonValue, OpenAIProtocolError } from "./openai-backend-protocol";
import { type OpenAIWebSocketFactory, type OpenAIWebSocketLike } from "./openai-direct-client";
import {
  audioAppendEvent,
  audioCommitEvent,
  buildOpenAIRealtimeHeaders,
  buildSpeechInstructions,
  buildSpeechSession,
  buildLiveSession,
  buildTranscriptionSession,
  isOpenAILiveVoice,
  isOpenAIRealtimeVoice,
  liveDelegationAnswerEvent,
  liveDelegationCreatedEvent,
  liveSessionClosedEvent,
  liveTurnDoneEvent,
  type LiveHistoryMessage,
  liveUsageUpdatedEvent,
  OPENAI_LIVE_ALPHA_HEADER,
  OPENAI_LIVE_CALLS_QUERY,
  OPENAI_LIVE_DEFAULT_VOICE,
  OPENAI_LIVE_WS_URL,
  OPENAI_REALTIME_CALLS_URL,
  OPENAI_REALTIME_DEFAULT_SPEECH_MODEL,
  OPENAI_REALTIME_DEFAULT_TRANSCRIPTION_MODEL,
  OPENAI_REALTIME_DEFAULT_VOICE,
  OPENAI_REALTIME_SAMPLE_RATE,
  OPENAI_REALTIME_SYNTHETIC_SDP,
  OPENAI_REALTIME_WS_URL,
  OPENAI_TRANSCRIPTION_MODELS,
  OPENAI_TRANSCRIPTION_MODELS_WITHOUT_PROMPT,
  type OpenAIRealtimeCredentials,
  type OpenAIRealtimeHeaders,
  audioBufferCommittedEvent,
  outputAudioDeltaEvent,
  outputAudioTranscriptDoneEvent,
  transcriptionCompletedItemEvent,
  transcriptionDeltaEvent,
  transcriptionFailedItemEvent,
  prepareRealtimeInput,
  realtimeErrorEvent,
  realtimeServerEvent,
  responseCreateEvent,
  responseDoneEvent,
  sessionUpdateEvent,
  speechScriptItemEvent,
  transcriptionCompletedEvent,
  transcriptionFailedEvent,
  UnsupportedAudioError,
  wrapPcmAsWav,
} from "./openai-realtime-protocol";

// One-shot speech-to-text and text-to-speech over OpenAI realtime sessions with a ChatGPT
// subscription token. Transport shapes and their Codex sources are documented in
// openai-realtime-protocol.ts. Nothing here is retried: a realtime session that failed may
// already have consumed audio tokens.

/**
 * A /realtime/calls session with no ICE connection is torn down about 30 s after creation
 * (observed 2026-10-17: 25 s idle fine, 31 s gone). The sideband must open, stream, and
 * receive the transcript inside that window; 25 s leaves margin for the POST itself.
 */
export const OPENAI_STT_DEADLINE_MS = 25_000;

/** The direct transcription socket has no observed teardown; this bounds a hung fallback. */
export const OPENAI_STT_FALLBACK_TIMEOUT_MS = 60_000;
export const OPENAI_TTS_TIMEOUT_MS = 60_000;
export const OPENAI_LIVE_CALL_TIMEOUT_MS = 15_000;

/**
 * A live session expires two hours after creation (session.started expires_at, observed
 * 2026-11-10); this bounds a sideband that never closes.
 */
export const OPENAI_LIVE_WATCH_LIMIT_MS = (2 * 60 + 5) * 60_000;

/** Live events too frequent or bulky for the request log: audio copies and word-level text. */
const LIVE_UNLOGGED_EVENTS: ReadonlySet<string> = new Set([
  "session.input_audio.append",
  "session.output_audio.delta",
  "input_transcript.added",
  "output_transcript.added",
  "turn.delta",
]);

/** One second of 24 kHz mono PCM16 per input_audio_buffer.append. */
const APPEND_CHUNK_BYTES = OPENAI_REALTIME_SAMPLE_RATE * 2;
const MAX_BUFFERED_EVENTS = 4096;
const MAX_LIVE_LOGGED_EVENTS = 5_000;

export interface OpenAIVoiceClientOptions {
  fetch?: typeof fetch;
  webSocketFactory?: OpenAIWebSocketFactory;
  callsUrl?: string;
  realtimeWsUrl?: string;
  sttDeadlineMs?: number;
  /** Retry once on the direct transcription socket when the /calls session is torn down. */
  sttDirectFallback?: boolean;
  sttFallbackTimeoutMs?: number;
  ttsTimeoutMs?: number;
  liveWsUrl?: string;
  liveWatchLimitMs?: number;
}

/** Model for streaming transcription when the caller names none: the only one that streams text. */
export const OPENAI_STREAM_DEFAULT_TRANSCRIPTION_MODEL = "gpt-live-transcribe";

/** Bounds the socket handshake and session.update of a streaming transcription. */
export const OPENAI_STREAM_OPEN_TIMEOUT_MS = 15_000;

export type OpenAITranscriptionStreamEvent =
  | { type: "delta"; itemId: string; text: string }
  /** The commit that ended item `itemId` was accepted; commits are acknowledged in order. */
  | { type: "committed"; itemId: string }
  | { type: "completed"; itemId: string; text: string }
  | { type: "failed"; itemId: string; message: string }
  /** A server error event; the socket stays open (e.g. committing an empty buffer). */
  | { type: "error"; message: string; code?: string }
  /** The socket ended. `error` is set unless it closed normally. Always the last event. */
  | { type: "closed"; error?: Error };

export interface OpenAITranscriptionStreamRequest {
  model?: string;
  language?: string;
  prompt?: string;
  onEvent: (event: OpenAITranscriptionStreamEvent) => void;
  /** Bounds the handshake and, once open, closes the stream when aborted. */
  signal?: AbortSignal;
}

export interface OpenAITranscriptionStream {
  readonly model: string;
  /** Mono PCM16 at 24 kHz. */
  append(pcm: Uint8Array): Promise<void>;
  /** Ends the current item; its completed transcript follows. */
  commit(): Promise<void>;
  /** Drops the uncommitted buffer without transcribing it. */
  clear(): Promise<void>;
  close(): void;
}

export interface OpenAITranscribeRequest {
  audio: Uint8Array;
  mediaType: string;
  model?: string;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
}

export type OpenAITranscriptionTransport = "realtime-calls" | "realtime-ws";

export interface OpenAITranscription {
  text: string;
  /** Computed from the PCM sent, not reported by the server. */
  durationSec: number;
  /** Set on the Codex /calls path; undefined after the direct-socket fallback. */
  callId: string | undefined;
  /** x-codex-* quota headers from the /calls response; empty after the fallback. */
  quotaHeaders: CodexQuotaHeaders;
  transport: OpenAITranscriptionTransport;
  /** Why the /calls attempt was abandoned, when the fallback ran. */
  fallbackReason: string | undefined;
  /** Prepared 24 kHz mono PCM16 bytes reused by downstream forced alignment. */
  pcm?: Uint8Array;
}

export interface OpenAISpeakRequest {
  text: string;
  model?: string;
  voice?: string;
  instructions?: string;
  format?: "wav" | "pcm";
  signal?: AbortSignal;
}

export interface OpenAISpeechResult {
  audio: Uint8Array;
  mediaType: string;
  /** What the model said, from response.output_audio_transcript.done; compare with the input. */
  transcript: string;
  usage: { textTokens: number; audioTokens: number; inputTokens: number; outputTokens: number };
  /** Epoch ms of the first response.output_audio.delta. */
  firstAudioAt: number;
}

export interface OpenAILiveCallRequest {
  /** The caller's WebRTC SDP offer. */
  sdp: string;
  voice?: string;
  instructions?: string;
  /** An earlier conversation the session starts from. */
  history?: readonly LiveHistoryMessage[];
  signal?: AbortSignal;
  /** Called with the conversation so far after each finished turn; must not throw. */
  onTurn?: (turns: readonly OpenAILiveTurn[]) => void;
  /**
   * Answers a delegation (work the voice model hands to the client); the resolved text goes back
   * to the session and the voice speaks it. Without it delegations go unanswered.
   */
  onDelegation?: (delegation: OpenAILiveDelegation) => Promise<string>;
}

export interface OpenAILiveDelegation {
  itemId: string;
  /** What the voice model asks for, usually the user's request in its own words. */
  text: string;
}

/** A session event kept for the request log; audio copies and word-level text are skipped. */
export interface OpenAILiveEvent {
  /** Milliseconds since qgrid joined the sideband. */
  atMs: number;
  event: JsonValue;
}

export interface OpenAILiveTurn {
  role: string;
  transcript: string;
  /** Session time, from the session's own clock. */
  startMs: number;
  endMs: number;
}

export interface OpenAILiveSummary {
  turns: OpenAILiveTurn[];
  events: OpenAILiveEvent[];
  /** From session.closed, or the last usage update when the session ended without one. */
  audioDurationMs: number | undefined;
  /** The session.closed reason, or how the sideband ended without one. */
  endReason: string;
  /** Set when the sideband failed; the caller's session may still have run. */
  error?: string;
}

export interface OpenAILiveCall {
  /** The SDP answer for the caller's peer connection. */
  sdp: string;
  callId: string;
  quotaHeaders: CodexQuotaHeaders;
  /** Settles when the session ends; never rejects. */
  ended: Promise<OpenAILiveSummary>;
}

export class OpenAIVoiceInputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenAIVoiceInputError";
  }
}

type SocketRecord =
  | { kind: "open" }
  | { kind: "event"; event: JsonValue }
  | { kind: "close"; code: number; reason: string }
  | { kind: "error"; error: Error }
  | { kind: "rejected"; status?: number };

function rawDataText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");

  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");

  return Buffer.from(data).toString("utf8");
}

function uint8ToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function eventTypeOf(event: JsonValue): string {
  return isJsonObject(event) ? (jsonString(event.type) ?? "") : "";
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

/** Buffers socket records so the caller can await them in order; cleanup drops the listeners. */
function socketRecords(socket: OpenAIWebSocketLike, signal: AbortSignal) {
  const records: SocketRecord[] = [];
  let recordHead = 0;
  const waiters: Array<(record: SocketRecord) => void> = [];
  let active = true;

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
    else if (bufferedCount() < MAX_BUFFERED_EVENTS) records.push(record);
    else {
      active = false;
      socket.terminate();
      records.length = 0;
      recordHead = 0;
      records.push({
        kind: "error",
        error: new OpenAIProtocolError("realtime socket exceeded the receive buffer"),
      });
    }
  };

  const onOpen = () => push({ kind: "open" });

  const onMessage = (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      push({ kind: "error", error: new OpenAIProtocolError("realtime socket sent binary data") });

      return;
    }

    let parsed: JsonValue;

    try {
      // JSON.parse without a reviver yields only JSON values.
      parsed = JSON.parse(rawDataText(data));
    } catch {
      push({ kind: "error", error: new OpenAIProtocolError("realtime socket sent invalid JSON") });

      return;
    }

    push({ kind: "event", event: parsed });
  };

  const onClose = (code: number, reason: Buffer) =>
    push({ kind: "close", code, reason: reason.toString() });

  const onError = (error: Error) => push({ kind: "error", error });

  const onUnexpectedResponse = (_request: ClientRequest, response: { statusCode?: number }) =>
    push({ kind: "rejected", status: response.statusCode });

  const onAbort = () => {
    socket.terminate();
    push({ kind: "error", error: abortError(signal) });
  };

  socket.on("open", onOpen);
  socket.on("message", onMessage);
  socket.on("close", onClose);
  socket.on("error", onError);
  socket.on("unexpected-response", onUnexpectedResponse);
  signal.addEventListener("abort", onAbort, { once: true });

  return {
    next: (): Promise<SocketRecord> => {
      const buffered = dequeueRecord();

      return buffered
        ? Promise.resolve(buffered)
        : new Promise<SocketRecord>((resolve) => waiters.push(resolve));
    },
    cleanup: () => {
      active = false;
      signal.removeEventListener("abort", onAbort);
      socket.off("open", onOpen);
      socket.off("message", onMessage);
      socket.off("close", onClose);
      // The error listener stays: terminate() on a connecting socket emits "error" next tick.
      socket.off("unexpected-response", onUnexpectedResponse);
      records.length = 0;
      recordHead = 0;

      const closed: SocketRecord = {
        kind: "error",
        error: new OpenAIProtocolError("realtime socket record stream was closed"),
      };

      for (const waiter of waiters.splice(0)) waiter(closed);
    },
  };
}

function serverErrorFromEvent(event: JsonValue): OpenAIProtocolError | undefined {
  const parsed = realtimeErrorEvent.safeParse(event);

  if (!parsed.success) return undefined;
  const detail = parsed.data.error;

  return new OpenAIProtocolError(
    detail?.message ?? "realtime server error",
    detail?.code ?? detail?.type ?? undefined,
  );
}

function sendJson(socket: OpenAIWebSocketLike, event: JsonValue): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(JSON.stringify(event), (error) => (error ? reject(error) : resolve()));
  });
}

/** x-codex-* response headers, lower-cased, as the dispatcher's quota tracker reads them. */
export type CodexQuotaHeaders = ReadonlyMap<string, string>;

function codexQuotaHeaders(headers: Headers): CodexQuotaHeaders {
  const out = new Map<string, string>();

  headers.forEach((value, key) => {
    if (key.toLowerCase().startsWith("x-codex-")) out.set(key.toLowerCase(), value);
  });

  return out;
}

// chatgpt.com answers errors as {"detail": "..."} or {"detail": {"message": "..."}}.
const callErrorBody = z.object({
  detail: z.union([
    z.string().transform((message) => ({ message })),
    z.looseObject({ message: z.string().optional() }),
  ]),
});

function parseCallErrorMessage(text: string): string | undefined {
  let json: JsonValue;

  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }

  const parsed = callErrorBody.safeParse(json);

  return parsed.success ? parsed.data.detail.message : undefined;
}

async function callErrorFromResponse(response: Response): Promise<OpenAIProtocolError> {
  const text = await response.text().catch(() => "");

  const message =
    parseCallErrorMessage(text) ?? text ?? response.statusText ?? `HTTP ${response.status}`;

  return new OpenAIProtocolError(`realtime call rejected: ${message}`, undefined, response.status);
}

/** The rtc_… id at the end of a 201's Location (/v1/realtime/calls/rtc_…). */
function callIdFromLocation(location: string | null): string {
  const callId = location?.split("/").pop() ?? "";

  if (!/^rtc_[A-Za-z0-9_-]+$/.test(callId))
    throw new OpenAIProtocolError(`realtime call returned no call id (Location: ${location})`);

  return callId;
}

export class OpenAIVoiceClient {
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: OpenAIWebSocketFactory;
  private readonly callsUrl: string;
  private readonly realtimeWsUrl: string;
  private readonly sttDeadlineMs: number;
  private readonly sttDirectFallback: boolean;
  private readonly sttFallbackTimeoutMs: number;
  private readonly ttsTimeoutMs: number;
  private readonly liveWsUrl: string;
  private readonly liveWatchLimitMs: number;
  /** Open live sidebands, terminated on shutdown so they do not hold the process. */
  private readonly liveSockets = new Set<OpenAIWebSocketLike>();

  constructor(options: OpenAIVoiceClientOptions = {}) {
    this.fetchImpl = options.fetch ?? providerFetch;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url, wsOptions) => new WsClient(url, wsOptions));
    this.callsUrl = options.callsUrl ?? OPENAI_REALTIME_CALLS_URL;
    this.realtimeWsUrl = options.realtimeWsUrl ?? OPENAI_REALTIME_WS_URL;
    this.sttDeadlineMs = options.sttDeadlineMs ?? OPENAI_STT_DEADLINE_MS;
    this.sttDirectFallback = options.sttDirectFallback ?? true;
    this.sttFallbackTimeoutMs = options.sttFallbackTimeoutMs ?? OPENAI_STT_FALLBACK_TIMEOUT_MS;
    this.ttsTimeoutMs = options.ttsTimeoutMs ?? OPENAI_TTS_TIMEOUT_MS;
    this.liveWsUrl = options.liveWsUrl ?? OPENAI_LIVE_WS_URL;
    this.liveWatchLimitMs = options.liveWatchLimitMs ?? OPENAI_LIVE_WATCH_LIMIT_MS;
  }

  /**
   * STT, Codex /calls shape: POST {sdp, session} → 201 + Location rtc_…, sideband WebSocket,
   * session.update (language/prompt, manual commit), append PCM, commit, await the transcript.
   */
  async transcribe(
    credentials: OpenAIRealtimeCredentials,
    request: OpenAITranscribeRequest,
  ): Promise<OpenAITranscription> {
    if (request.audio.byteLength === 0) throw new OpenAIVoiceInputError("audio must not be empty");
    let pcm: Uint8Array;

    try {
      pcm = prepareRealtimeInput(request.audio, request.mediaType);
    } catch (error) {
      if (error instanceof UnsupportedAudioError) throw new OpenAIVoiceInputError(error.message);
      throw error;
    }

    if (pcm.byteLength === 0) throw new OpenAIVoiceInputError("audio contains no samples");
    const model = request.model ?? OPENAI_REALTIME_DEFAULT_TRANSCRIPTION_MODEL;

    if (request.prompt !== undefined && OPENAI_TRANSCRIPTION_MODELS_WITHOUT_PROMPT.has(model))
      throw new OpenAIVoiceInputError(`${model} does not accept a prompt`);
    const correlation = { threadId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
    const headers = buildOpenAIRealtimeHeaders(credentials, correlation);

    const session = buildTranscriptionSession({
      model,
      language: request.language,
      prompt: request.prompt,
      manualCommit: true,
    });

    const durationSec = pcm.byteLength / (OPENAI_REALTIME_SAMPLE_RATE * 2);

    try {
      const viaCalls = await this.transcribeViaCalls(headers, model, session, pcm, request.signal);

      return {
        ...viaCalls,
        durationSec,
        transport: "realtime-calls",
        fallbackReason: undefined,
        pcm,
      };
    } catch (error) {
      if (!(error instanceof Error) || !this.sttDirectFallback || !isSidebandTeardownError(error))
        throw error;
      // The /calls session was reclaimed before the transcript arrived (about 30 s after creation
      // with no RTP). Retry once on the direct transcription socket, which has no such window.
      const fallbackReason = error.message;
      const viaDirect = await this.transcribeViaDirectSocket(headers, session, pcm, request.signal);

      return {
        ...viaDirect,
        durationSec,
        callId: undefined,
        quotaHeaders: new Map(),
        transport: "realtime-ws",
        fallbackReason,
        pcm,
      };
    }
  }

  /** Codex subscription path: POST /realtime/calls, then the sideband socket for that call. */
  private async transcribeViaCalls(
    headers: OpenAIRealtimeHeaders,
    model: string,
    session: JsonValue,
    pcm: Uint8Array,
    callerSignal: AbortSignal | undefined,
  ): Promise<{ text: string; callId: string; quotaHeaders: CodexQuotaHeaders }> {
    const { signal, dispose } = this.deadline(callerSignal, this.sttDeadlineMs);

    try {
      // The /calls body is Codex's exact transcription session; per-request fields follow on
      // the sideband so the create request stays byte-compatible with Codex.
      const callBody = {
        sdp: OPENAI_REALTIME_SYNTHETIC_SDP,
        session: buildTranscriptionSession({ model }),
      };

      const response = await this.fetchImpl(this.callsUrl, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(callBody),
        signal,
      });

      if (response.status !== 201) {
        if (response.ok) await response.body?.cancel();
        throw await callErrorFromResponse(response);
      }

      await response.body?.cancel();
      const callId = callIdFromLocation(response.headers.get("location"));
      const quotaHeaders = codexQuotaHeaders(response.headers);

      const text = await this.runTranscriptionSocket(
        `${this.realtimeWsUrl}?call_id=${encodeURIComponent(callId)}`,
        headers,
        session,
        pcm,
        signal,
        callerSignal,
      );

      return { text, callId, quotaHeaders };
    } catch (error) {
      throw signal.aborted ? this.abortReason(callerSignal, signal, error) : error;
    } finally {
      dispose();
    }
  }

  /**
   * Direct transcription socket (wss://api.openai.com/v1/realtime?intent=transcription). Not a
   * Codex path: Codex treats this socket as API-key-only, so it is used only as the fallback.
   */
  private async transcribeViaDirectSocket(
    headers: OpenAIRealtimeHeaders,
    session: JsonValue,
    pcm: Uint8Array,
    callerSignal: AbortSignal | undefined,
  ): Promise<{ text: string }> {
    const { signal, dispose } = this.deadline(callerSignal, this.sttFallbackTimeoutMs);

    try {
      const text = await this.runTranscriptionSocket(
        `${this.realtimeWsUrl}?intent=transcription`,
        headers,
        session,
        pcm,
        signal,
        callerSignal,
      );

      return { text };
    } catch (error) {
      throw signal.aborted ? this.abortReason(callerSignal, signal, error) : error;
    } finally {
      dispose();
    }
  }

  /**
   * A long-lived transcription session on the direct socket. The /calls path cannot host one: a
   * call with no RTP peer is torn down about 30 s after creation. The direct socket stayed open for
   * a 6 min 40 s stream with 20 commits (subscription probe 2026-11-18). Commits are manual
   * because gpt-live-transcribe rejects server VAD and transcribes only about the first 30 s of a
   * single committed buffer.
   */
  async openTranscriptionStream(
    credentials: OpenAIRealtimeCredentials,
    request: OpenAITranscriptionStreamRequest,
  ): Promise<OpenAITranscriptionStream> {
    const model = request.model ?? OPENAI_STREAM_DEFAULT_TRANSCRIPTION_MODEL;

    if (!OPENAI_TRANSCRIPTION_MODELS.some((known) => known === model))
      throw new OpenAIVoiceInputError(`unsupported transcription model "${model}"`);

    if (request.prompt !== undefined && OPENAI_TRANSCRIPTION_MODELS_WITHOUT_PROMPT.has(model))
      throw new OpenAIVoiceInputError(`${model} does not accept a prompt`);
    const correlation = { threadId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
    const headers = buildOpenAIRealtimeHeaders(credentials, correlation);

    const session = buildTranscriptionSession({
      model,
      language: request.language,
      prompt: request.prompt,
      manualCommit: true,
    });

    const lifetime = new AbortController();
    const onCallerAbort = () => lifetime.abort(request.signal?.reason);

    if (request.signal?.aborted) throw abortError(request.signal);
    request.signal?.addEventListener("abort", onCallerAbort, { once: true });
    const socket = this.webSocketFactory(`${this.realtimeWsUrl}?intent=transcription`, { headers });
    const records = socketRecords(socket, lifetime.signal);
    let openTimer: NodeJS.Timeout | undefined;

    try {
      const timedOut = new Promise<never>((_, reject) => {
        openTimer = setTimeout(() => {
          socket.terminate();
          reject(new OpenAIProtocolError("realtime socket open timed out", "realtime_timeout"));
        }, OPENAI_STREAM_OPEN_TIMEOUT_MS);
      });

      await Promise.race([this.awaitOpen(records.next), timedOut]);
      await sendJson(socket, sessionUpdateEvent(session));
    } catch (error) {
      socket.terminate();
      records.cleanup();
      request.signal?.removeEventListener("abort", onCallerAbort);
      throw error;
    } finally {
      clearTimeout(openTimer);
    }

    this.liveSockets.add(socket);

    void pumpTranscriptionStream(records, request.onEvent).finally(() => {
      this.liveSockets.delete(socket);
      request.signal?.removeEventListener("abort", onCallerAbort);
    });

    return {
      model,
      append: (pcm) => sendJson(socket, audioAppendEvent(uint8ToBase64(pcm))),
      commit: () => sendJson(socket, audioCommitEvent()),
      clear: () => sendJson(socket, { type: "input_audio_buffer.clear" }),
      close: () => socket.close(1000, "done"),
    };
  }

  /** session.update → append PCM → commit → await the completed transcript. */
  private async runTranscriptionSocket(
    url: string,
    headers: OpenAIRealtimeHeaders,
    session: JsonValue,
    pcm: Uint8Array,
    signal: AbortSignal,
    callerSignal: AbortSignal | undefined,
  ): Promise<string> {
    const socket = this.webSocketFactory(url, { headers });
    const records = socketRecords(socket, signal);

    try {
      await this.awaitOpen(records.next);
      await sendJson(socket, sessionUpdateEvent(session));
      await this.streamPcm(socket, pcm);
      await sendJson(socket, audioCommitEvent());
      const text = await this.awaitTranscript(records.next);
      socket.close(1000, "done");

      return text;
    } catch (error) {
      socket.terminate();
      throw signal.aborted ? this.abortReason(callerSignal, signal, error) : error;
    } finally {
      records.cleanup();
    }
  }

  /**
   * TTS over the direct realtime socket: Codex's conversational session (minus tools), one user
   * text item, response.create, then the concatenated response.output_audio.delta payload.
   */
  async speak(
    credentials: OpenAIRealtimeCredentials,
    request: OpenAISpeakRequest,
  ): Promise<OpenAISpeechResult> {
    if (!request.text.trim()) throw new OpenAIVoiceInputError("text must not be empty");
    const voice = request.voice ?? OPENAI_REALTIME_DEFAULT_VOICE;

    if (!isOpenAIRealtimeVoice(voice))
      throw new OpenAIVoiceInputError(`unsupported voice "${voice}"`);
    const model = request.model ?? OPENAI_REALTIME_DEFAULT_SPEECH_MODEL;
    const format = request.format ?? "wav";
    const correlation = { threadId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
    const headers = buildOpenAIRealtimeHeaders(credentials, correlation);
    const { signal, dispose } = this.deadline(request.signal, this.ttsTimeoutMs);

    const socket = this.webSocketFactory(
      `${this.realtimeWsUrl}?model=${encodeURIComponent(model)}`,
      { headers },
    );

    const records = socketRecords(socket, signal);

    try {
      await this.awaitOpen(records.next);

      const session = buildSpeechSession({
        instructions: buildSpeechInstructions(request.instructions),
        voice,
      });

      await sendJson(socket, sessionUpdateEvent(session));
      await sendJson(socket, speechScriptItemEvent(request.text));
      await sendJson(socket, responseCreateEvent());
      const result = await this.awaitSpeech(records.next);
      socket.close(1000, "done");

      const pcm = result.audio;

      return {
        audio: format === "wav" ? wrapPcmAsWav(pcm) : pcm,
        mediaType: format === "wav" ? "audio/wav" : `audio/pcm;rate=${OPENAI_REALTIME_SAMPLE_RATE}`,
        transcript: result.transcript,
        usage: result.usage,
        firstAudioAt: result.firstAudioAt,
      };
    } catch (error) {
      socket.terminate();
      throw signal.aborted ? this.abortReason(request.signal, signal, error) : error;
    } finally {
      records.cleanup();
      dispose();
    }
  }

  /**
   * GPT-Live: exchanges the caller's SDP offer through /realtime/calls and starts watching the
   * call's sideband. Audio flows between the caller's peer and OpenAI; the caller ends the session
   * with {"type":"session.close"} on its data channel.
   */
  async createLiveCall(
    credentials: OpenAIRealtimeCredentials,
    request: OpenAILiveCallRequest,
  ): Promise<OpenAILiveCall> {
    const voice = request.voice ?? OPENAI_LIVE_DEFAULT_VOICE;

    if (!isOpenAILiveVoice(voice))
      throw new OpenAIVoiceInputError(`unsupported live voice "${voice}"`);
    const correlation = { threadId: crypto.randomUUID(), sessionId: crypto.randomUUID() };

    const headers = {
      ...buildOpenAIRealtimeHeaders(credentials, correlation),
      ...OPENAI_LIVE_ALPHA_HEADER,
    };

    // The caller's signal (its HTTP request) bounds only the exchange, never the session.
    const { signal, dispose } = this.deadline(request.signal, OPENAI_LIVE_CALL_TIMEOUT_MS);

    try {
      const response = await this.fetchImpl(`${this.callsUrl}?${OPENAI_LIVE_CALLS_QUERY}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          sdp: request.sdp,
          session: buildLiveSession({
            voice,
            instructions: request.instructions,
            history: request.history,
          }),
        }),
        signal,
      });

      if (response.status !== 201) {
        if (response.ok) await response.body?.cancel();
        throw await callErrorFromResponse(response);
      }

      const callId = callIdFromLocation(response.headers.get("location"));
      const sdp = await response.text();

      return {
        sdp,
        callId,
        quotaHeaders: codexQuotaHeaders(response.headers),
        ended: this.watchLiveSession(`${this.liveWsUrl}/${callId}`, headers, request),
      };
    } catch (error) {
      throw signal.aborted ? this.abortReason(request.signal, signal, error) : error;
    } finally {
      dispose();
    }
  }

  /**
   * Follows a live call's sideband until the session ends. It carries the same events as the
   * caller's data channel plus a copy of both audio streams. Finished turns, usage and the other
   * events are kept (audio copies and word-level text are skipped), and delegations are answered
   * through `onDelegation`. Never rejects.
   */
  private async watchLiveSession(
    url: string,
    headers: Record<string, string>,
    { onTurn, onDelegation }: Pick<OpenAILiveCallRequest, "onTurn" | "onDelegation">,
  ): Promise<OpenAILiveSummary> {
    const signal = AbortSignal.timeout(this.liveWatchLimitMs);
    const socket = this.webSocketFactory(url, { headers });
    const records = socketRecords(socket, signal);
    const startedAt = Date.now();
    const turns: OpenAILiveTurn[] = [];
    const events: OpenAILiveEvent[] = [];
    let audioDurationMs: number | undefined;
    let serverError: string | undefined;
    this.liveSockets.add(socket);

    const keep = (event: JsonValue) => {
      if (events.length < MAX_LIVE_LOGGED_EVENTS) {
        events.push({ atMs: Date.now() - startedAt, event });
      }
    };

    const ended = (endReason: string, error = serverError): OpenAILiveSummary =>
      error === undefined
        ? { turns, events, audioDurationMs, endReason }
        : { turns, events, audioDurationMs, endReason, error };

    // Runs beside the event loop, which must keep draining the sideband meanwhile.
    const answer = (delegation: OpenAILiveDelegation) => {
      if (!onDelegation) return;
      const asked = Date.now();

      void onDelegation(delegation)
        .then(async (reply) => {
          await sendJson(socket, liveDelegationAnswerEvent(delegation.itemId, reply));
          // qgrid's own message, logged beside the server's events.
          keep({
            type: "delegation.context.append",
            delegation_item_id: delegation.itemId,
            ms: Date.now() - asked,
            text: reply,
          });
        })
        .catch((error: Error) =>
          keep({
            type: "qgrid.delegation_failed",
            delegation_item_id: delegation.itemId,
            error: error.message,
          }),
        );
    };

    try {
      await this.awaitOpen(records.next);

      for (;;) {
        const next = await records.next();

        if (next.kind === "error") {
          return ended(
            signal.aborted ? "watch limit reached" : "sideband error",
            next.error.message,
          );
        }

        // Without session.closed: the caller dropped its peer (OpenAI ends it about 30 s later).
        if (next.kind === "close") return ended(`sideband closed (${next.code})`);

        if (next.kind !== "event") continue;
        const type = eventTypeOf(next.event);

        if (LIVE_UNLOGGED_EVENTS.has(type)) continue;
        keep(next.event);

        if (type === "delegation.created") {
          const delegation = liveDelegationCreatedEvent.safeParse(next.event);

          if (delegation.success) {
            const { id, content } = delegation.data.item;
            answer({ itemId: id, text: content.flatMap((part) => part.text ?? []).join("") });
          }

          continue;
        }

        if (type === "turn.done") {
          const turn = liveTurnDoneEvent.safeParse(next.event);

          if (turn.success) {
            const { role, transcript, start_ms, end_ms } = turn.data.turn;
            turns.push({ role, transcript, startMs: start_ms, endMs: end_ms });
            onTurn?.(turns);
          }

          continue;
        }

        if (type === "session.usage.updated") {
          const usage = liveUsageUpdatedEvent.safeParse(next.event);

          if (usage.success) audioDurationMs = usage.data.usage.audio_duration_ms;
          continue;
        }

        if (type === "session.closed") {
          const closed = liveSessionClosedEvent.safeParse(next.event);

          if (closed.success) {
            audioDurationMs = closed.data.usage?.audio_duration_ms ?? audioDurationMs;
            socket.close(1000, "done");

            return ended(closed.data.reason ?? "closed");
          }

          continue;
        }

        if (type === "error") {
          serverError = serverErrorFromEvent(next.event)?.message ?? serverError;
        }
      }
    } catch (error) {
      return ended("sideband error", error instanceof Error ? error.message : String(error));
    } finally {
      records.cleanup();
      this.liveSockets.delete(socket);
    }
  }

  /** Shutdown: ends every live watcher (each run is then logged with what it saw). */
  closeLiveSessions(): void {
    this.liveSockets.forEach((socket) => socket.terminate());
  }

  private deadline(caller: AbortSignal | undefined, ms: number) {
    const timeout = AbortSignal.timeout(ms);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;

    return { signal, dispose: () => undefined };
  }

  private abortReason(
    caller: AbortSignal | undefined,
    combined: AbortSignal,
    cause: unknown,
  ): Error {
    if (caller?.aborted) return abortError(caller);

    if (combined.aborted)
      return new OpenAIProtocolError(
        "realtime session timed out",
        "realtime_timeout",
        undefined,
        undefined,
      );

    return cause instanceof Error ? cause : new Error(String(cause));
  }

  private async awaitOpen(next: () => Promise<SocketRecord>): Promise<void> {
    const record = await next();

    switch (record.kind) {
      case "open":
        return;
      case "rejected":
        throw new OpenAIProtocolError(
          `realtime socket handshake rejected${record.status ? ` with HTTP ${record.status}` : ""}`,
          undefined,
          record.status,
        );
      case "error":
        throw record.error;
      case "close":
        throw new OpenAIProtocolError(
          `realtime socket closed before open (${record.code}${record.reason ? `: ${record.reason}` : ""})`,
        );
      case "event":
        throw new OpenAIProtocolError("realtime socket emitted an event before opening");
      default:
        throw new OpenAIProtocolError("realtime socket emitted an unknown record");
    }
  }

  private async streamPcm(socket: OpenAIWebSocketLike, pcm: Uint8Array): Promise<void> {
    for (let offset = 0; offset < pcm.byteLength; offset += APPEND_CHUNK_BYTES) {
      const chunk = pcm.subarray(offset, Math.min(offset + APPEND_CHUNK_BYTES, pcm.byteLength));
      await sendJson(socket, audioAppendEvent(uint8ToBase64(chunk)));
    }
  }

  private async awaitTranscript(next: () => Promise<SocketRecord>): Promise<string> {
    for (;;) {
      const record = await next();

      if (record.kind === "error") throw record.error;

      if (record.kind === "rejected")
        throw new OpenAIProtocolError("realtime socket rejected", undefined, record.status);

      if (record.kind === "close")
        throw new OpenAIProtocolError(
          `realtime socket closed before the transcript (${record.code}${record.reason ? `: ${record.reason}` : ""})`,
        );

      if (record.kind !== "event") continue;
      const type = eventTypeOf(record.event);

      if (type === "error") {
        const serverError = serverErrorFromEvent(record.event);

        if (serverError) throw serverError;
      } else if (type === "conversation.item.input_audio_transcription.completed") {
        const completed = transcriptionCompletedEvent.safeParse(record.event);

        if (completed.success) return completed.data.transcript;
      } else if (type === "conversation.item.input_audio_transcription.failed") {
        const failed = transcriptionFailedEvent.safeParse(record.event);

        if (failed.success)
          throw new OpenAIProtocolError(
            failed.data.error?.message ?? "transcription failed",
            failed.data.error?.code ?? undefined,
          );
      }
    }
  }

  private async awaitSpeech(next: () => Promise<SocketRecord>) {
    const chunks: Buffer[] = [];
    let transcript = "";
    let firstAudioAt = 0;

    for (;;) {
      const record = await next();

      if (record.kind === "error") throw record.error;

      if (record.kind === "rejected")
        throw new OpenAIProtocolError("realtime socket rejected", undefined, record.status);

      if (record.kind === "close")
        throw new OpenAIProtocolError(
          `realtime socket closed before response.done (${record.code}${record.reason ? `: ${record.reason}` : ""})`,
        );

      if (record.kind !== "event") continue;
      const type = eventTypeOf(record.event);

      if (type === "response.output_audio.delta") {
        const delta = outputAudioDeltaEvent.safeParse(record.event);

        if (delta.success) {
          if (chunks.length === 0) firstAudioAt = Date.now();
          chunks.push(Buffer.from(delta.data.delta, "base64"));
        }

        continue;
      }

      if (type === "response.output_audio_transcript.done") {
        const transcriptDone = outputAudioTranscriptDoneEvent.safeParse(record.event);

        if (transcriptDone.success) transcript = transcriptDone.data.transcript;
        continue;
      }

      if (type === "error") {
        const serverError = serverErrorFromEvent(record.event);

        if (serverError) throw serverError;
        continue;
      }

      if (type !== "response.done") continue;

      const done = responseDoneEvent.safeParse(record.event);

      if (!done.success) continue;
      const status = done.data.response?.status;

      if (status !== undefined && status !== "completed")
        throw new OpenAIProtocolError(
          `realtime response ${status}: ${JSON.stringify(done.data.response?.status_details ?? null)}`,
          `realtime_response_${status}`,
        );
      const audioBuf = Buffer.concat(chunks);
      const audio = new Uint8Array(audioBuf.buffer, audioBuf.byteOffset, audioBuf.byteLength);

      if (audio.byteLength === 0)
        throw new OpenAIProtocolError("realtime response carried no audio");
      const usage = done.data.response?.usage;

      return {
        audio,
        transcript,
        firstAudioAt,
        usage: {
          textTokens: usage?.output_token_details?.text_tokens ?? 0,
          audioTokens: usage?.output_token_details?.audio_tokens ?? 0,
          inputTokens: usage?.input_tokens ?? 0,
          outputTokens: usage?.output_tokens ?? 0,
        },
      };
    }
  }
}

/**
 * Failures that mean the /calls session was reclaimed (or never reachable) rather than that the
 * request was wrong: the 25 s deadline, the sideband closing or erroring before the transcript, a
 * rejected sideband handshake. Server `error` events and /calls 4xx are not teardown and never
 * trigger the fallback.
 */
export function isSidebandTeardownError(error: Error): boolean {
  if (!(error instanceof OpenAIProtocolError)) return false;

  if (error.code === "realtime_timeout") return true;

  if (error.code !== undefined) return false;

  return /closed before|handshake rejected|closed before open|record stream was closed/.test(
    error.message,
  );
}

/** Event schema export for tests that replay captured server traffic. */
export { realtimeServerEvent };

/** Forwards stream events until the socket ends, then reports `closed` exactly once. */
async function pumpTranscriptionStream(
  records: ReturnType<typeof socketRecords>,
  onEvent: (event: OpenAITranscriptionStreamEvent) => void,
): Promise<void> {
  let error: Error | undefined;

  try {
    for (;;) {
      const record = await records.next();

      if (record.kind === "error") {
        error = record.error;
        break;
      }

      if (record.kind === "close") {
        if (record.code !== 1000)
          error = new OpenAIProtocolError(
            `realtime socket closed (${record.code}${record.reason ? `: ${record.reason}` : ""})`,
          );
        break;
      }

      if (record.kind === "rejected") {
        error = new OpenAIProtocolError("realtime socket rejected", undefined, record.status);
        break;
      }

      if (record.kind !== "event") continue;
      const type = eventTypeOf(record.event);

      if (type === "conversation.item.input_audio_transcription.delta") {
        const delta = transcriptionDeltaEvent.safeParse(record.event);

        if (delta.success) {
          onEvent({ type: "delta", itemId: delta.data.item_id, text: delta.data.delta });
        }

        continue;
      }

      if (type === "input_audio_buffer.committed") {
        const committed = audioBufferCommittedEvent.safeParse(record.event);

        if (committed.success) onEvent({ type: "committed", itemId: committed.data.item_id });
        continue;
      }

      if (type === "conversation.item.input_audio_transcription.completed") {
        const completed = transcriptionCompletedItemEvent.safeParse(record.event);

        if (completed.success) {
          onEvent({
            type: "completed",
            itemId: completed.data.item_id,
            text: completed.data.transcript,
          });
        }

        continue;
      }

      if (type === "conversation.item.input_audio_transcription.failed") {
        const failed = transcriptionFailedItemEvent.safeParse(record.event);

        if (failed.success) {
          onEvent({
            type: "failed",
            itemId: failed.data.item_id,
            message: failed.data.error?.message ?? "transcription failed",
          });
        }

        continue;
      }

      if (type === "error") {
        const serverError = serverErrorFromEvent(record.event);

        if (serverError) {
          onEvent({ type: "error", message: serverError.message, code: serverError.code });
        }
      }
    }
  } finally {
    records.cleanup();
    onEvent({ type: "closed", error });
  }
}
