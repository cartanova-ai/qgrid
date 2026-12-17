import { z } from "zod";

import { providerFetch } from "../common/http-client";
import { classifyGrokHttpError, readGrokResponseHeaders } from "./grok-backend-protocol";
import { GROK_PUBLIC_API_URL, GROK_STT_DEFAULT_MODEL } from "./grok-constants";
import { GrokHttpError, grokHttpErrorFromResponse } from "./grok-direct-client";
import { buildGrokVoiceHeaders, type GrokPlatform } from "./grok-headers";
import {
  GrokSttResponse,
  GrokTtsRequest,
  type GrokSpeechResult,
  type GrokTranscribeRequest,
  type GrokVoicePort,
} from "./grok-types";

// HTTP client for api.x.ai speech-to-text (multipart `POST /stt`) and text-to-speech (JSON
// `POST /tts`), both accepted with the subscription JWT (U0). grok-build only ships a WebSocket
// STT client, so there is no grok-build precedent for an HTTP timeout; 120 s total covers
// upload, server processing and the body download of long audio. Requests are never re-issued:
// once the body may have been sent, upstream may already be executing (and billing) it.

export const GROK_VOICE_TIMEOUT_MS = 120_000;
export const GROK_TTS_DEFAULT_VOICE = "ara";
export const GROK_TTS_DEFAULT_LANGUAGE = "en";
export const GROK_TTS_DEFAULT_FORMAT = "mp3";

// Undici / Node error codes that prove no connection existed, so no request byte left qgrid.
const CONNECT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

// Same subtype mapping as @ai-sdk/provider-utils mediaTypeToExtension.
const EXTENSION_BY_SUBTYPE: ReadonlyMap<string, string> = new Map([
  ["mpeg", "mp3"],
  ["x-wav", "wav"],
  ["opus", "ogg"],
  ["mp4", "m4a"],
  ["x-m4a", "m4a"],
]);

const MEDIA_TYPE_BY_FORMAT: ReadonlyMap<string, string> = new Map([
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["pcm", "audio/pcm"],
  ["mulaw", "audio/basic"],
  ["alaw", "audio/x-alaw-basic"],
]);

export interface GrokVoiceClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  platform?: GrokPlatform;
}

/** `speak` input: the port's request with `voice`, `language` and `format` defaulted. */
export type GrokSpeakInput = Pick<GrokTtsRequest, "text"> &
  Partial<Omit<GrokTtsRequest, "text">> & { signal?: AbortSignal };

// One link of a thrown value's cause chain; any non-null object qualifies.
const errorChainLink = z.looseObject({
  code: z.unknown().optional(),
  errors: z.unknown().optional(),
  cause: z.unknown().optional(),
});

const coded = z.looseObject({ code: z.string() });

function errorCodes(cause: unknown): string[] {
  const codes: string[] = [];
  let link = errorChainLink.safeParse(cause);

  for (let depth = 0; depth < 5 && link.success; depth++) {
    const code = z.string().safeParse(link.data.code);

    if (code.success) codes.push(code.data);
    const nested = z.array(z.unknown()).safeParse(link.data.errors);

    if (nested.success) {
      for (const inner of nested.data) {
        const innerCode = coded.safeParse(inner);

        if (innerCode.success) codes.push(innerCode.data.code);
      }
    }

    link = errorChainLink.safeParse(link.data.cause);
  }

  return codes;
}

function isConnectFailure(cause: unknown): boolean {
  const codes = errorCodes(cause);

  return codes.length > 0 && codes.every((code) => CONNECT_FAILURE_CODES.has(code));
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;

  return reason instanceof Error ? reason : new DOMException("Aborted", "AbortError");
}

/**
 * Status-0 transient error. `afterSend` failures carry `shouldRetry: false` so no layer replays a
 * POST whose body may have been executed upstream.
 */
function transportError(message: string, afterSend: boolean, cause: unknown): GrokHttpError {
  const classification = { ...classifyGrokHttpError(0, "", {}), message };

  if (afterSend) classification.shouldRetry = false;

  return new GrokHttpError(classification, "", {}, { cause });
}

// `with_timestamps: true` envelope; optional fields nullable like @ai-sdk/xai's parser.
const GrokTtsTimestampsResponse = z.object({
  audio: z.string(),
  content_type: z.string().nullish(),
  duration: z.number().nullish(),
  audio_timestamps: z
    .object({
      graph_chars: z.array(z.string()),
      graph_times: z.array(z.tuple([z.number(), z.number()])),
    })
    .nullish(),
});

function invalidBodyError(response: Response, message: string, cause?: unknown): GrokHttpError {
  return new GrokHttpError(
    { ...classifyGrokHttpError(502, "", response.headers), message, shouldRetry: false },
    "",
    readGrokResponseHeaders(response.headers),
    cause === undefined ? undefined : { cause },
  );
}

/** Decodes the `with_timestamps` JSON envelope into audio bytes plus per-character timing. */
// LAME's 1105-sample encoder delay at the 24 kHz /tts output (SON-589 measured ~46-49 ms).
const MP3_DECODER_DELAY_SEC = 1105 / 24_000;

const roundMs = (seconds: number) => Math.round(seconds * 1000) / 1000;

function toUint8ArrayView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  return new Uint8Array(bytes);
}

async function readAudioBytes(
  response: Response,
  onChunk?: () => void,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      onChunk?.();

      if (value.byteLength === 0) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);

  if (chunks.length === 1) return toUint8ArrayView(chunks[0]!);

  return toUint8ArrayView(Buffer.concat(chunks, total));
}

async function readTimestampsBody(
  response: Response,
  format: string,
  firstByteAt: number,
): Promise<GrokSpeechResult> {
  let parsed: z.infer<typeof GrokTtsTimestampsResponse>;

  try {
    parsed = GrokTtsTimestampsResponse.parse(await response.json());
  } catch (error) {
    throw invalidBodyError(response, "invalid timestamped TTS response", error);
  }

  const audio = toUint8ArrayView(Buffer.from(parsed.audio, "base64"));

  if (audio.byteLength === 0) throw invalidBodyError(response, "empty audio body");

  const result: GrokSpeechResult = {
    audio,
    mediaType:
      parsed.content_type ?? MEDIA_TYPE_BY_FORMAT.get(format) ?? "application/octet-stream",
    firstByteAt,
  };

  if (parsed.audio_timestamps) {
    // Timing refers to the audio before mp3 encoding. The mp3 has no gapless tag, so decoders keep
    // the encoder delay and play the speech later; shift the timing to match what plays.
    const shift = result.mediaType === "audio/mpeg" ? MP3_DECODER_DELAY_SEC : 0;

    result.audioTimestamps = {
      graphChars: parsed.audio_timestamps.graph_chars,
      graphTimes: parsed.audio_timestamps.graph_times.map(([start, end]): [number, number] => [
        roundMs(start + shift),
        roundMs(end + shift),
      ]),
    };
  }

  if (parsed.duration !== null && parsed.duration !== undefined)
    result.durationSec = parsed.duration;

  return result;
}

function audioExtension(mediaType: string): string {
  const subtype = mediaType.toLowerCase().split(";")[0]?.split("/")[1]?.trim() ?? "";

  return EXTENSION_BY_SUBTYPE.get(subtype) ?? (/^[a-z0-9.+-]+$/.test(subtype) ? subtype : "bin");
}

function contentMediaType(response: Response): string | undefined {
  const value = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();

  return value ? value : undefined;
}

export class GrokVoiceClient implements GrokVoicePort {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly platform: GrokPlatform | undefined;

  constructor(options: GrokVoiceClientOptions = {}) {
    this.fetchImpl = options.fetch ?? providerFetch;
    this.baseUrl = options.baseUrl ?? GROK_PUBLIC_API_URL;
    this.timeoutMs = options.timeoutMs ?? GROK_VOICE_TIMEOUT_MS;
    this.platform = options.platform;
  }

  /** Multipart `POST /stt`: `model` first, optional `language`, `file` last (xAI requirement). */
  async transcribe(bearer: string, request: GrokTranscribeRequest): Promise<GrokSttResponse> {
    if (request.audio.byteLength === 0) throw new TypeError("audio must not be empty");

    if (!/^[\w.+-]+\/[\w.+-]+/.test(request.mediaType))
      throw new TypeError("mediaType must be a type/subtype media type");
    const form = new FormData();
    form.append("model", request.model ?? GROK_STT_DEFAULT_MODEL);

    if (request.language) form.append("language", request.language);
    const filename = `audio.${audioExtension(request.mediaType)}`;
    form.append(
      "file",
      new File([toUint8ArrayView(request.audio)], filename, { type: request.mediaType }),
      filename,
    );
    // fetch sets the multipart content-type with its boundary.
    const headers = buildGrokVoiceHeaders({ bearer, platform: this.platform });

    return this.post("/stt", headers, form, request.signal, async (response) => {
      let json: unknown;

      try {
        json = await response.json();
      } catch (error) {
        throw invalidBodyError(response, "invalid JSON body", error);
      }

      // The SDK schema allows null language/duration; treat null as absent.
      const record = z.looseObject({}).safeParse(json);

      const normalized = record.success
        ? Object.fromEntries(Object.entries(record.data).filter(([, value]) => value !== null))
        : json;

      const parsed = GrokSttResponse.safeParse(normalized);

      if (!parsed.success) throw invalidBodyError(response, "invalid STT response", parsed.error);
      const { language, ...rest } = parsed.data;

      return language ? { ...rest, language } : rest;
    });
  }

  /** JSON `POST /tts` returning the raw audio bytes. `language` is required upstream (U0). */
  async speak(bearer: string, request: GrokSpeakInput): Promise<GrokSpeechResult> {
    const body = GrokTtsRequest.parse({
      text: request.text,
      voice: request.voice ?? GROK_TTS_DEFAULT_VOICE,
      language: request.language ?? GROK_TTS_DEFAULT_LANGUAGE,
      format: request.format ?? GROK_TTS_DEFAULT_FORMAT,
      with_timestamps: request.with_timestamps,
      speed: request.speed,
    });

    const headers = {
      ...buildGrokVoiceHeaders({ bearer, platform: this.platform }),
      "content-type": "application/json",
    };

    return this.post(
      "/tts",
      headers,
      JSON.stringify(body),
      request.signal,
      async (response, refreshRead) => {
        const firstByteAt = Date.now();
        const mediaType = contentMediaType(response);

        if (body.with_timestamps) return readTimestampsBody(response, body.format, firstByteAt);

        if (mediaType === "application/json" || mediaType?.startsWith("text/"))
          throw invalidBodyError(response, `expected audio, got ${mediaType}`);
        let audio: Uint8Array;

        try {
          audio = await readAudioBytes(response, refreshRead);
        } catch (error) {
          throw invalidBodyError(response, "failed to read audio body", error);
        }

        if (audio.byteLength === 0) throw invalidBodyError(response, "empty audio body");

        return {
          audio,
          mediaType:
            mediaType ?? MEDIA_TYPE_BY_FORMAT.get(body.format) ?? "application/octet-stream",
          firstByteAt,
        };
      },
    );
  }

  /**
   * One POST, never retried. The total timeout covers the response body too; a caller abort
   * rethrows the caller's reason.
   */
  private async post<T>(
    path: string,
    headers: Record<string, string>,
    body: FormData | string,
    callerSignal: AbortSignal | undefined,
    readBody: (response: Response, refreshRead: () => void) => Promise<T>,
  ): Promise<T> {
    if (callerSignal?.aborted) throw abortReason(callerSignal);
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException(`timed out after ${this.timeoutMs} ms`, "TimeoutError"));
    }, this.timeoutMs);

    const refreshRead = () => {
      timer.refresh();
    };

    const onAbort = () => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener("abort", onAbort, { once: true });

    const interrupted = (cause: unknown): Error | undefined => {
      if (callerSignal?.aborted) return abortReason(callerSignal);

      if (timedOut) return transportError(`timed out after ${this.timeoutMs} ms`, true, cause);

      return undefined;
    };

    try {
      let response: Response;

      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
      } catch (error) {
        const stop = interrupted(error);

        if (stop) throw stop;
        const message = error instanceof Error ? error.message : String(error);
        throw transportError(message, !isConnectFailure(error), error);
      }

      refreshRead();

      try {
        if (!response.ok) throw await grokHttpErrorFromResponse(response);

        return await readBody(response, refreshRead);
      } catch (error) {
        throw interrupted(error) ?? error;
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onAbort);
    }
  }
}
