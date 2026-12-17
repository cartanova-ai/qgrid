import { generateSpeech } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { qgrid } from "./index";

// MPEG frame header so AI SDK detects audio/mpeg.
const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00, 0x00, 0x00]);

function mockSpeak() {
  const fetchMock = vi.fn(async () =>
    Response.json({ audio: mp3.toString("base64"), mimeType: "audio/mpeg", tokenName: "grok/main", requestLogId: 3 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("qgrid.speech with AI SDK generateSpeech", () => {
  it("maps voice, language and outputFormat to the speak body and returns audio bytes", async () => {
    vi.stubEnv("QGRID_URL", "https://qgrid.example");
    const fetchMock = mockSpeak();
    const result = await generateSpeech({
      model: qgrid.speech("grok/grok-tts", { projectName: "voice" }),
      text: "Hello",
      voice: "ara",
      language: "en",
      outputFormat: "mp3",
      providerOptions: { qgrid: { tokenName: "grok/main" } },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://qgrid.example/api/qgrid/speak");
    expect(JSON.parse(String(init.body))).toEqual({
      params: {
        model: "grok/grok-tts",
        text: "Hello",
        voice: "ara",
        language: "en",
        format: "mp3",
        projectName: "voice",
        tokenName: "grok/main",
      },
    });
    expect(Buffer.from(result.audio.uint8Array)).toEqual(mp3);
    expect(result.audio.mediaType).toBe("audio/mpeg");
    expect(result.warnings).toEqual([]);
    expect(result.providerMetadata.qgrid).toEqual({ mediaType: "audio/mpeg", tokenName: "grok/main", requestLogId: 3 });
  });

  it("does not expose Node's shared Buffer slab on small speech payloads", async () => {
    const clip = Buffer.alloc(2_048, 0x2a);
    clip.set([0xff, 0xfb, 0x90, 0x64], 0);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          audio: clip.toString("base64"),
          mimeType: "audio/mpeg",
          tokenName: "grok/main",
        }),
      ),
    );

    const result = await generateSpeech({
      model: qgrid.speech("grok/grok-tts"),
      text: "Hello",
    });

    expect(result.audio.uint8Array.byteLength).toBe(2_048);
    expect(result.audio.uint8Array.byteOffset).toBe(0);
    expect(result.audio.uint8Array.buffer.byteLength).toBe(2_048);
  });

  it("omits unset fields so server defaults apply, passes speed, and warns on unsupported settings", async () => {
    const fetchMock = mockSpeak();
    const result = await generateSpeech({
      model: qgrid.speech("grok/grok-tts"),
      text: "Hello",
      outputFormat: "flac",
      speed: 1.2,
      instructions: "calm",
      providerOptions: { xai: { sampleRate: 24000 } },
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).params).toEqual({ model: "grok/grok-tts", text: "Hello", speed: 1.2, format: "mp3" });
    expect(result.warnings.map((w) => ("feature" in w ? w.feature : w.message))).toEqual([
      "outputFormat",
      "instructions",
      "providerOptions.xai.sampleRate",
    ]);
  });

  it("honors xai.withTimestamps and returns the character timing in qgrid metadata", async () => {
    const audioTimestamps = { graphChars: ["H", "i"], graphTimes: [[0.08, 0.2], [0.2, 0.5]] };
    const fetchMock = vi.fn(async () =>
      Response.json({
        audio: mp3.toString("base64"),
        mimeType: "audio/mpeg",
        tokenName: "grok/main",
        audioTimestamps,
        durationSec: 0.5,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await generateSpeech({
      model: qgrid.speech("grok/grok-tts"),
      text: "Hi",
      providerOptions: { xai: { withTimestamps: true } },
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).params).toMatchObject({ withTimestamps: true });
    expect(result.warnings).toEqual([]);
    expect(result.providerMetadata.qgrid).toMatchObject({ audioTimestamps, duration: 0.5 });
  });

  it("rejects over-long text before transport", async () => {
    const fetchMock = mockSpeak();
    await expect(generateSpeech({ model: qgrid.speech("grok/grok-tts"), text: "a".repeat(15_001), maxRetries: 0 }))
      .rejects.toThrow("limited to 15000 characters");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("qgrid.speech with openai/ models", () => {
  it("asks for aligned timestamps with qgrid.withTimestamps and warns when they are unavailable", async () => {
    const wav = Buffer.from("RIFF0000WAVEfmt ");
    const audioTimestamps = { graphChars: ["H", "i"], graphTimes: [[0.1, 0.2], [0.2, 0.3]] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          audio: wav.toString("base64"),
          mimeType: "audio/wav",
          tokenName: "openai/main",
          audioTimestamps,
          durationSec: 0.4,
          timestampsSource: "aligned",
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          audio: wav.toString("base64"),
          mimeType: "audio/wav",
          tokenName: "openai/main",
          timestampsError: "grok down",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const model = qgrid.speech("openai/gpt-realtime-2.1-mini");
    const providerOptions = { qgrid: { withTimestamps: true } };

    const aligned = await generateSpeech({ model, text: "Hi", providerOptions });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).params).toMatchObject({ withTimestamps: true });
    expect(aligned.providerMetadata.qgrid).toMatchObject({ audioTimestamps, duration: 0.4, timestampsSource: "aligned" });
    expect(aligned.warnings).toEqual([]);

    const failed = await generateSpeech({ model, text: "Hi", providerOptions });
    expect(failed.providerMetadata.qgrid).toMatchObject({ timestampsError: "grok down" });
    expect(failed.warnings).toEqual([{ type: "other", message: "timestamps unavailable: grok down" }]);
  });

  it("maps voice, instructions and outputFormat; warns like @ai-sdk/openai for language and speed", async () => {
    vi.stubEnv("QGRID_URL", "https://qgrid.example");
    const wav = Buffer.from("RIFF0000WAVEfmt ");
    const fetchMock = vi.fn(async () =>
      Response.json({ audio: wav.toString("base64"), mimeType: "audio/wav", tokenName: "openai/main" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await generateSpeech({
      model: qgrid.speech("openai/gpt-realtime-2.1-mini"),
      text: "Hello",
      voice: "cedar",
      language: "en",
      speed: 1.2,
      outputFormat: "mp3",
      providerOptions: { openai: { instructions: "warm", speed: 1.5 } },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://qgrid.example/api/qgrid/speak");
    expect(JSON.parse(String(init.body))).toEqual({
      params: {
        model: "openai/gpt-realtime-2.1-mini",
        text: "Hello",
        voice: "cedar",
        format: "wav",
        instructions: "warm",
      },
    });
    expect(result.audio.uint8Array).toEqual(new Uint8Array(wav));
    expect(result.warnings).toEqual([
      expect.objectContaining({ feature: "outputFormat", details: expect.stringContaining("Using wav instead") }),
      expect.objectContaining({ feature: "language", details: expect.stringContaining("do not support language selection") }),
      expect.objectContaining({ feature: "speed" }),
      expect.objectContaining({ feature: "providerOptions.openai.speed" }),
    ]);
  });

  it("prefers the top-level instructions over openai.instructions and passes pcm through", async () => {
    vi.stubEnv("QGRID_URL", "https://qgrid.example");
    const fetchMock = vi.fn(async () =>
      Response.json({ audio: Buffer.from([0, 0]).toString("base64"), mimeType: "audio/pcm;rate=24000", tokenName: "openai/main" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await generateSpeech({
      model: qgrid.speech("openai/gpt-realtime-2.1-mini"),
      text: "Hello",
      instructions: "calm",
      outputFormat: "pcm",
      providerOptions: { openai: { instructions: "ignored" } },
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).params).toMatchObject({ format: "pcm", instructions: "calm" });
    expect(result.warnings).toEqual([]);
    expect(result.providerMetadata.qgrid).toMatchObject({ mediaType: "audio/pcm;rate=24000" });
  });
});
