import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify, { type FastifyError } from "fastify";
import { PNG } from "pngjs";
import { BadRequestException, ServiceUnavailableException, Sonamu } from "sonamu";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SD } from "../../i18n/sd.generated";
import { handleServerError } from "../../server-error-handler";
import { AntigravityAuthRequiredError } from "../../utils/providers/antigravity/agy-cli";
import { AntigravityCapacityError } from "../../utils/providers/antigravity/agy-agent";
import { AgyLoginError } from "../../utils/providers/antigravity/agy-login";
import { mapRequestBodyTooLarge, QgridFrame } from "./qgrid.frame";
import { QgridDispatcher, QgridDispatcherClass } from "./qgrid.dispatcher";
import {
  GenerateImagesInput,
  MEDIA_MAX_INLINE_BYTES,
  QueryInput,
  REQUEST_BODY_LIMIT_BYTES,
  TranscribeInput,
  VideoStartInput,
} from "./qgrid.types";
import {
  GROK_OAUTH_CLIENT_ID,
  GROK_OAUTH_SCOPES,
  type GrokCredentials,
  GrokCapacityError,
  GrokInvalidRequestError,
  GrokNoWorkersError,
  GrokOAuthError,
  GrokOnDemandExcludedError,
  GrokRateLimitedError,
  GrokZdrVideoUnavailableError,
} from "../../utils/providers/grok";
import { GrokHttpError } from "../../utils/providers/grok/grok-direct-client";
import { OpenAIProtocolError } from "../../utils/providers/openai/openai-backend-protocol";
import { OpenAICapacityError } from "../../utils/providers/openai/openai-concurrency";
import { ImageGenerationError } from "../../utils/providers/openai/openai-responses-runtime";
import type {
  GenerateRequest,
  GenerateResult,
  GenerateStreamCallbacks,
} from "../../utils/providers/common/provider-dispatcher";

const {
  findOneMock,
  findManyMock,
  findActiveByProviderAndNameMock,
  toggleActiveMock,
  saveMock,
  updateFieldsMock,
  requestLogSaveMock,
  requestLogCreateRunMock,
  requestLogFinishRunMock,
  appendStepMock,
  appendStepsMock,
  continueToolRunMock,
  recordRunProgressMock,
  dispatcherQueryMock,
  dispatcherQueryStreamMock,
  beforeQueryMock,
  afterQueryMock,
  finishRunWithErrorMock,
  finishRunAbortedMock,
  getRateLimitsByTokenIdMock,
  replaceByAccountMock,
  completeGrokOAuthMock,
  startGrokDeviceCodeMock,
  pollGrokDeviceCodeMock,
  findByProviderAndNameMock,
  findByProviderMock,
  delMock,
  findActiveByProviderMock,
  checkAgyCliMock,
  probeAgyUsageMock,
  readAntigravityQuotaMock,
  antigravityRefreshStatusMock,
  antigravityReleaseHomeMock,
  antigravityTokenRemovedMock,
} = vi.hoisted(() => {
  // isolate:false 공유 레지스트리 방어: 같은 fork 에서 앞선 파일이 request-log/token/
  // run-lifecycle 실모듈을 캐시해 두면 아래 vi.mock 들이 조용히 무시된다(실 DB 호출로
  // 폭발). import 보다 먼저 레지스트리를 비워 이 파일은 항상 mock 그래프로 시작한다.
  vi.resetModules();
  return {
    findOneMock: vi.fn(),
    findManyMock: vi.fn(),
    findActiveByProviderAndNameMock: vi.fn(),
    toggleActiveMock: vi.fn(),
    saveMock: vi.fn(),
    updateFieldsMock: vi.fn(),
    requestLogSaveMock: vi.fn(),
    requestLogCreateRunMock: vi.fn(),
    requestLogFinishRunMock: vi.fn(),
    appendStepMock: vi.fn(),
    appendStepsMock: vi.fn(),
    continueToolRunMock: vi.fn(),
    recordRunProgressMock: vi.fn(),
    dispatcherQueryMock: vi.fn(),
    dispatcherQueryStreamMock: vi.fn(),
    beforeQueryMock: vi.fn(),
    afterQueryMock: vi.fn(),
    finishRunWithErrorMock: vi.fn(),
    finishRunAbortedMock: vi.fn(),
    getRateLimitsByTokenIdMock: vi.fn(),
    replaceByAccountMock: vi.fn(),
    completeGrokOAuthMock: vi.fn(),
    startGrokDeviceCodeMock: vi.fn(),
    pollGrokDeviceCodeMock: vi.fn(),
    findByProviderAndNameMock: vi.fn(),
    findByProviderMock: vi.fn(),
    delMock: vi.fn(),
    findActiveByProviderMock: vi.fn(),
    checkAgyCliMock: vi.fn(),
    probeAgyUsageMock: vi.fn(),
    readAntigravityQuotaMock: vi.fn(),
    antigravityRefreshStatusMock: vi.fn(),
    antigravityReleaseHomeMock: vi.fn(),
    antigravityTokenRemovedMock: vi.fn(),
  };
});

vi.mock("../../utils/providers/antigravity/agy-cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/providers/antigravity/agy-cli")>()),
  checkAgyCli: checkAgyCliMock,
  probeAgyUsage: probeAgyUsageMock,
}));

// 대기 중인 agy 로그인 프로세스는 agy-login.test.ts 가 다룬다. 여기서는 frame 의 연결만 본다.
const agyLoginsMock = vi.hoisted(() => ({
  start: vi.fn(),
  complete: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("../../utils/providers/antigravity/agy-login", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/providers/antigravity/agy-login")>()),
  agyLogins: agyLoginsMock,
}));

vi.mock("../../utils/providers/antigravity/antigravity-quota", () => ({
  readAntigravityQuota: readAntigravityQuotaMock,
  invalidateAntigravityQuota: vi.fn(),
}));

// OAuth pending state lives in the cache; a Map stub supports the round trip.
vi.mock("sonamu/cache", () => {
  const store = new Map<string, string>();
  return {
    getCacheManagerRef: () => ({
      set: async ({ key, value }: { key: string; value: string }) => {
        store.set(key, value);
      },
      get: async ({ key }: { key: string }) => store.get(key),
      delete: async ({ key }: { key: string }) => {
        store.delete(key);
      },
    }),
  };
});

// The aligner needs the MMS-FA model; its own tests cover the alignment itself.
const alignSpeechMock = vi.hoisted(() => vi.fn());

vi.mock("../../utils/speech-aligner", () => ({ alignSpeech: alignSpeechMock }));

// Token exchange and device endpoints hit xAI; startGrokOAuth stays real (fetch is stubbed).
vi.mock("../../utils/providers/grok", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/providers/grok")>()),
  completeGrokOAuth: completeGrokOAuthMock,
  startGrokDeviceCode: startGrokDeviceCodeMock,
  pollGrokDeviceCode: pollGrokDeviceCodeMock,
}));

vi.mock("../request-log/request-log.model", () => ({
  MICRO_USD: 1_000_000,
  RequestLogModel: {
    save: requestLogSaveMock,
    createRun: requestLogCreateRunMock,
    finishRun: requestLogFinishRunMock,
    appendStep: appendStepMock,
    appendSteps: appendStepsMock,
    continueToolRun: continueToolRunMock,
    recordRunProgress: recordRunProgressMock,
  },
}));

vi.mock("../token/token.model", () => ({
  TokenModel: {
    findOne: findOneMock,
    findMany: findManyMock,
    findActiveByProviderAndName: findActiveByProviderAndNameMock,
    findActiveByProvider: findActiveByProviderMock,
    findByProviderAndName: findByProviderAndNameMock,
    findByProvider: findByProviderMock,
    del: delMock,
    toggleActive: toggleActiveMock,
    save: saveMock,
    updateFields: updateFieldsMock,
    replaceByAccount: replaceByAccountMock,
  },
}));

// QgridFrame의 token-death 연결은 이 스위트의 관심사가 아니다. isolate:false 워커에서
// 부분 TokenModel mock으로 token-death 실제 모듈을 먼저 캐시하지 않도록 경계를 끊는다.
vi.mock("./token-death", () => ({
  deactivateAuthDeadToken: vi.fn(),
  notifyTokenAdded: vi.fn(),
}));

vi.mock("./qgrid.dispatcher", async (importOriginal) => {
  const original = await importOriginal<typeof import("./qgrid.dispatcher")>();
  return {
    ...original,
    QgridDispatcher: {
      query: dispatcherQueryMock,
      queryStream: dispatcherQueryStreamMock,
      openaiDispatcher: {
        getRateLimitsByTokenId: getRateLimitsByTokenIdMock,
      },
      grokDispatcher: null,
      antigravityDispatcher: {
        refreshStatus: antigravityRefreshStatusMock,
        releaseHome: antigravityReleaseHomeMock,
        onTokenRemoved: antigravityTokenRemovedMock,
      },
      startupState: { openai: "starting", anthropic: "starting" },
      tokens: new Map(),
      subscriber: null,
    },
  };
});

vi.mock("./qgrid-run-lifecycle", async () => {
  const { formatErrorMessage } = await import("../request-log/format-error-message");
  return {
    beforeQuery: beforeQueryMock,
    afterQuery: afterQueryMock,
    finishRunWithError: finishRunWithErrorMock,
    finishRunAborted: finishRunAbortedMock,
    formatErrorMessage,
    runProgressRecorder: () => () => {},
  };
});

const tokenEntry = {
  id: 1,
  created_at: new Date("2026-06-30T00:00:00.000Z"),
  provider: "anthropic",
  credentials: {
    accessToken: "sk-ant-oat01-test",
    refreshToken: "sk-ant-ort01-test",
    expiresAt: Date.now() + 3_600_000,
    accountUuid: "acc-1",
    organizationUuid: "org-1",
  },
  name: "tok-A",
  active: true,
  reauth_required: false,
  ord: 0,
  quota_threshold: null,
  weight: 1,
  keepalive_enabled: false,
};

describe("QgridFrame.toggleToken", () => {
  beforeEach(() => {
    toggleActiveMock.mockReset();
  });

  it("does not reactivate a token whose login has expired", async () => {
    toggleActiveMock.mockResolvedValue({ active: false, reauthRequired: true });

    await expect(QgridFrame.toggleToken(1)).rejects.toThrow("Re-login required");
  });

  it("reactivates a manually disabled token without requiring login", async () => {
    toggleActiveMock.mockResolvedValue({ active: true, reauthRequired: false });

    await expect(QgridFrame.toggleToken(1)).resolves.toEqual({ active: true });
  });
});

function deeplyNestedInputSchema(depth: number): unknown {
  return JSON.parse(`${"[".repeat(depth)}0${"]".repeat(depth)}`) as unknown;
}

describe("QgridFrame.updateToken", () => {
  beforeEach(() => {
    findOneMock.mockReset();
    saveMock.mockReset();
    saveMock.mockResolvedValue([1]);
    updateFieldsMock.mockReset().mockResolvedValue(1);
    requestLogSaveMock.mockReset();
    requestLogSaveMock.mockResolvedValue([1]);
    appendStepMock.mockReset();
    appendStepMock.mockResolvedValue(1);
    appendStepsMock.mockReset();
    appendStepsMock.mockResolvedValue([1]);
    dispatcherQueryMock.mockReset();
    findActiveByProviderAndNameMock.mockReset();
  });

  it("rejects quota thresholds outside bounds before updating", async () => {
    await expect(QgridFrame.updateToken(1, "tok-A", 0)).rejects.toThrow(
      "quotaThreshold must be an integer between 1 and 100, or null",
    );

    expect(updateFieldsMock).not.toHaveBeenCalled();
  });

  it("updates only the supplied quota threshold", async () => {
    await expect(QgridFrame.updateToken(1, "tok-A", 80)).resolves.toEqual({ updated: true });

    expect(updateFieldsMock).toHaveBeenCalledWith(1, {
      name: "tok-A",
      quota_threshold: 80,
    });
  });

  it("rejects invalid weights before updating", async () => {
    await expect(QgridFrame.updateToken(1, "tok-A", undefined, 0)).rejects.toThrow(
      "weight must be an integer between 1 and 100",
    );

    expect(updateFieldsMock).not.toHaveBeenCalled();
  });

  it("updates only the supplied weight", async () => {
    await expect(QgridFrame.updateToken(1, undefined, undefined, 4)).resolves.toEqual({
      updated: true,
    });

    expect(updateFieldsMock).toHaveBeenCalledWith(1, { weight: 4 });
  });

  it("updates only the supplied keepalive switch", async () => {
    await expect(QgridFrame.updateToken(1, undefined, undefined, undefined, true)).resolves.toEqual({
      updated: true,
    });

    expect(updateFieldsMock).toHaveBeenCalledWith(1, { keepalive_enabled: true });
  });

  it("reports a missing token from the atomic update result", async () => {
    updateFieldsMock.mockResolvedValueOnce(0);

    await expect(QgridFrame.updateToken(404, undefined, undefined, 4)).resolves.toEqual({
      updated: false,
    });
  });
});

describe("QgridFrame.query request logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    beforeQueryMock.mockReset().mockResolvedValue({ requestLogId: 41, stepIndex: 0 });
    afterQueryMock.mockReset().mockResolvedValue({});
    finishRunWithErrorMock.mockReset();
    finishRunAbortedMock.mockReset();
    dispatcherQueryMock.mockReset();
    findActiveByProviderAndNameMock.mockReset();
  });

  function queryOutput() {
    return {
      text: "hello",
      content: [{ type: "text", text: "hello" }],
      finishReason: "stop",
      tokenName: "tok-A",
      model: "gpt-5-codex",
      usage: {
        input_tokens: 5,
        output_tokens: 7,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      durationMs: 120,
      ttftMs: 39,
      costUsd: 0.001,
      costSource: "pricing_table",
      runContext: {
        threadCoord: {
          workerId: 1,
          threadId: "thread-1",
          epoch: 2,
          systemHash: "system-hash",
        },
      },
    };
  }

  it("creates a run before dispatch when logger is omitted", async () => {
    const order: string[] = [];
    beforeQueryMock.mockImplementationOnce(async () => {
      order.push("before");
      return { requestLogId: 41, stepIndex: 0 };
    });
    dispatcherQueryMock.mockImplementationOnce(async () => {
      order.push("dispatch");
      return queryOutput();
    });
    afterQueryMock.mockImplementationOnce(async () => {
      order.push("after");
      return {};
    });

    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const result = await QgridFrame.query(args);

    expect(order).toEqual(["before", "dispatch", "after"]);
    expect(beforeQueryMock).toHaveBeenCalledWith(args);
    expect(afterQueryMock).toHaveBeenCalledWith(41, 0, args, expect.objectContaining({ text: "hello" }));
    expect(result.runContext).toEqual(queryOutput().runContext);
    expect(result.requestLogId).toBe(41);
  });

  it("tokenName 을 활성 토큰 id 로 해석해 지정 요청으로 전달한다", async () => {
    findActiveByProviderAndNameMock.mockResolvedValueOnce({
      ...tokenEntry,
      id: 17,
      name: "anthropic/tok-A",
    });
    dispatcherQueryMock.mockResolvedValueOnce(queryOutput());

    await QgridFrame.query({
      prompt: "hi",
      model: "anthropic/claude-sonnet-4-6",
      tokenName: "anthropic/tok-A",
    });

    expect(findActiveByProviderAndNameMock).toHaveBeenCalledWith(
      "A",
      "anthropic",
      "anthropic/tok-A",
    );
    expect(dispatcherQueryMock).toHaveBeenCalledWith(
      expect.objectContaining({ preferredTokenId: 17, requirePreferredToken: true }),
      expect.any(AbortSignal),
    );
  });

  it("tokenName 에 해당하는 활성 토큰이 없으면 대체 없이 실패한다", async () => {
    findActiveByProviderAndNameMock.mockResolvedValueOnce(undefined);

    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        tokenName: "anthropic/missing",
      }),
    ).rejects.toThrow("Active token not found: anthropic/missing");

    expect(dispatcherQueryMock).not.toHaveBeenCalled();
    expect(beforeQueryMock).not.toHaveBeenCalled();
  });

  it("tokenName provider 와 model provider 가 다르면 조회 전에 실패한다", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        tokenName: "openai/tok-A",
      }),
    ).rejects.toThrow("Token provider does not match model provider");

    expect(findActiveByProviderAndNameMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("persists an immediate tools+schema structured answer as final JSON text", async () => {
    const output = {
      ...queryOutput(),
      text: '{"result":"ok"}',
      content: [{ type: "text" as const, text: '{"result":"ok"}' }],
    };
    dispatcherQueryMock.mockResolvedValueOnce(output);
    const args = {
      prompt: "answer",
      model: "openai/gpt-5.6-terra",
      tools: [{ name: "lookup", inputSchema: { type: "object" } }],
      jsonSchema: JSON.stringify({
        type: "object",
        properties: { result: { type: "string" } },
        required: ["result"],
      }),
    };

    await expect(QgridFrame.query(args)).resolves.toMatchObject({
      text: '{"result":"ok"}',
      content: [{ type: "text", text: '{"result":"ok"}' }],
      finishReason: "stop",
    });
    expect(beforeQueryMock).toHaveBeenCalledWith(args);
    expect(afterQueryMock).toHaveBeenCalledWith(41, 0, args, output);
    expect(finishRunWithErrorMock).not.toHaveBeenCalled();
  });

  it("does not create or update logs when logger is false", async () => {
    const output = queryOutput();
    dispatcherQueryMock.mockResolvedValueOnce(output);

    await expect(
      QgridFrame.query({ prompt: "hi", model: "openai/gpt-5-codex", logger: false }),
    ).resolves.toEqual(output);

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(afterQueryMock).not.toHaveBeenCalled();
    expect(finishRunWithErrorMock).not.toHaveBeenCalled();
  });

  it("merges a tool run id with the provider thread coordinate", async () => {
    dispatcherQueryMock.mockResolvedValueOnce(queryOutput());
    afterQueryMock.mockResolvedValueOnce({ runContext: { requestLogId: 41 } });

    const result = await QgridFrame.query({ prompt: "hi", model: "openai/gpt-5-codex" });

    expect(result.runContext).toEqual({
      requestLogId: 41,
      threadCoord: queryOutput().runContext.threadCoord,
    });
  });

  it("finishes the pre-created run when provider execution fails", async () => {
    const error = new Error("provider failed");
    dispatcherQueryMock.mockRejectedValueOnce(error);
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };

    await expect(QgridFrame.query(args)).rejects.toThrow("provider failed");

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(41, error, args);
  });

  it("passes AggregateError directly to finishRunWithError without collapsing empty message", async () => {
    const cause = new AggregateError([new Error("ECONNREFUSED 127.0.0.1")], "");
    dispatcherQueryMock.mockRejectedValueOnce(cause);
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };

    await expect(QgridFrame.query(args)).rejects.toBe(cause);

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(41, cause, args);
  });

  it.each([true, false])("answers an OpenAI upstream 429 as 429 and leaves other upstream statuses alone (logger %s)", async (logger) => {
    const args = { prompt: "hi", model: "openai/gpt-6-luna", logger };
    dispatcherQueryMock.mockRejectedValueOnce(new OpenAIProtocolError("Rate limit reached", "rate_limit_exceeded", 429, 7_000));
    await expect(QgridFrame.query(args)).rejects.toMatchObject({ statusCode: 429, message: expect.stringContaining("Rate limit reached") });
    dispatcherQueryMock.mockRejectedValueOnce(new OpenAIProtocolError("server exploded", undefined, 500));
    await expect(QgridFrame.query(args)).rejects.toBeInstanceOf(OpenAIProtocolError);
    dispatcherQueryMock.mockRejectedValueOnce(new OpenAIProtocolError("bad token", undefined, 401));
    await expect(QgridFrame.query(args)).rejects.toBeInstanceOf(OpenAIProtocolError);
  });

  it.each([
    [{}, true],
    [{}, false],
    [{ imageGeneration: true as const }, true],
  ])("answers an OpenAI capacity failure as a retryable 503 (%j, logger %s)", async (options, logger) => {
    const cause = new OpenAICapacityError("queue_full");
    dispatcherQueryMock.mockRejectedValueOnce(cause);
    const args = { prompt: "hi", model: "openai/gpt-6-luna", logger, ...options };
    const error = await QgridFrame.query(args).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error).toMatchObject({ statusCode: 503, message: SD("error.detail")(cause.message) });
    if (logger) expect(finishRunWithErrorMock).toHaveBeenCalledWith(41, cause, args);

    const header = vi.fn();
    const reply = { header, status: vi.fn(() => ({ send: vi.fn() })) };
    handleServerError(error as Error, reply as never);
    expect(header).toHaveBeenCalledWith("Retry-After", String(cause.retryAfterSeconds));
  });

  it.each(["error", "abort", "logger-disabled"])("handles completed driver accounting on image %s", async (mode) => {
    const requestRaw = Object.assign(new EventEmitter(), { aborted: false });
    const responseRaw = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });
    vi.spyOn(Sonamu, "getContext").mockReturnValue({
      transport: "http", request: { raw: requestRaw }, reply: { raw: responseRaw },
    } as never);
    const error = new ImageGenerationError("incomplete", "image failed");
    error.completedDriver = {
      text: "drawing", tokenName: "one", model: "gpt-6-luna", durationMs: 20, ttftMs: 2,
      threadCoord: { workerId: 1, threadId: "", epoch: -1 },
      usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 120 },
    };
    dispatcherQueryMock.mockImplementationOnce(async () => {
      if (mode === "abort") { responseRaw.destroyed = true; responseRaw.emit("close"); }
      throw error;
    });
    const args = {
      prompt: "draw", model: "openai/gpt-6-luna", imageGeneration: "auto" as const,
      serviceTier: "fast" as const,
      ...(mode === "logger-disabled" ? { logger: false } : {}),
    };
    await expect(QgridFrame.query(args)).rejects.toBe(error);
    expect(afterQueryMock).not.toHaveBeenCalled();
    if (mode === "logger-disabled") {
      expect(beforeQueryMock).not.toHaveBeenCalled();
      expect(finishRunWithErrorMock).not.toHaveBeenCalled();
      expect(finishRunAbortedMock).not.toHaveBeenCalled();
    } else {
      const completedStep = expect.objectContaining({
        stepIndex: 0,
        result: expect.objectContaining({
          model: "gpt-6-luna", tokenName: "one", costUsd: 0.00004,
          usage: expect.objectContaining({ input_tokens: 100, output_tokens: 20 }),
        }),
      });
      if (mode === "abort") expect(finishRunAbortedMock).toHaveBeenCalledWith(41, args, completedStep);
      else expect(finishRunWithErrorMock).toHaveBeenCalledWith(41, error, args, completedStep);
    }
  });

  it("marks an incoherent structured envelope failure as a request-log error", async () => {
    const error = new Error(
      "tool-call emulation: structured response envelope is missing required keys: toolCalls",
    );
    dispatcherQueryMock.mockRejectedValueOnce(error);
    const args = {
      prompt: "answer",
      model: "anthropic/claude-sonnet-4-6",
      tools: [{ name: "lookup", inputSchema: { type: "object" } }],
      jsonSchema: JSON.stringify({ type: "object", properties: {} }),
    };

    await expect(QgridFrame.query(args)).rejects.toThrow(error.message);
    expect(finishRunWithErrorMock).toHaveBeenCalledWith(41, error, args);
    expect(afterQueryMock).not.toHaveBeenCalled();
  });

  it("aborts provider execution and marks the run aborted when the HTTP response closes early", async () => {
    const requestRaw = Object.assign(new EventEmitter(), { aborted: false });
    const responseRaw = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
    });
    vi.spyOn(Sonamu, "getContext").mockReturnValue({
      transport: "http",
      request: { raw: requestRaw },
      reply: { raw: responseRaw },
    } as never);
    let providerSignal: AbortSignal | undefined;
    dispatcherQueryMock.mockImplementationOnce(
      (_args: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          providerSignal = signal;
          signal.addEventListener("abort", () => reject(new Error("provider aborted")), {
            once: true,
          });
        }),
    );
    const args = { prompt: "hi", model: "anthropic/claude-opus-5" };

    const queryPromise = QgridFrame.query(args);
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    responseRaw.destroyed = true;
    responseRaw.emit("close");

    await expect(queryPromise).rejects.toThrow("provider aborted");
    expect(providerSignal?.aborted).toBe(true);
    expect(finishRunAbortedMock).toHaveBeenCalledWith(41, args);
    expect(finishRunWithErrorMock).not.toHaveBeenCalled();
    expect(requestRaw.listenerCount("aborted")).toBe(0);
    expect(responseRaw.listenerCount("close")).toBe(0);
  });

  it("returns the provider result when afterQuery persistence fails", async () => {
    const output = queryOutput();
    const persistError = new Error("request log unavailable");
    dispatcherQueryMock.mockResolvedValueOnce(output);
    afterQueryMock.mockRejectedValueOnce(persistError);
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };

    await expect(QgridFrame.query(args)).resolves.toEqual({ ...output, requestLogId: 41 });

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(41, persistError, args);
  });

  it.each([
    ["malformed JSON", '{"type":"object"'],
    ["unsupported top-level array schema", '{"type":"array","items":{"type":"string"}}'],
  ])("returns a deterministic 400 before logging or dispatch for %s", async (_label, jsonSchema) => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.5",
        jsonSchema,
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("qgrid: jsonSchema"),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a deeply nested tools-only schema before logging or dispatch", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.5",
        tools: [{ name: "deepTool", inputSchema: deeplyNestedInputSchema(256) }],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("tools[0].inputSchema exceeds depth limit"),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an unsupported composed-schema reference before logging or dispatch", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.5",
        tools: [{ name: "lookup", inputSchema: { type: "object" } }],
        jsonSchema: JSON.stringify({
          $id: "urn:example:answer",
          type: "object",
          properties: { answer: { type: "string" } },
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("$id is not supported"),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a malformed normalization keyword before logging or dispatch", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.5",
        jsonSchema: JSON.stringify({
          type: "object",
          anyOf: {},
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("caller schema cannot be normalized"),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an unrestricted positional tuple before logging or dispatch", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.6-terra",
        jsonSchema: JSON.stringify({
          type: "object",
          properties: {
            tuple: {
              type: "array",
              items: [{ type: "string" }],
              additionalItems: true,
            },
          },
          required: ["tuple"],
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("unrestricted tuple rest is not supported"),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  // SON-532: anthropic 은 strictify 를 거치지 않으므로 strict 변환이 다루지 못하던 형태
  // (positional tuple 등)도 거절 사유가 아니다 — 원형 그대로 프롬프트에 안내된다.
  it.each([
    [
      "positional tuple",
      {
        type: "object",
        properties: {
          tuple: { type: "array", items: [{ type: "string" }, { type: "integer" }] },
        },
        required: ["tuple"],
      },
    ],
    [
      "tuple nested under not",
      { type: "object", not: { type: "array", items: [{ type: "string" }] } },
    ],
    [
      "prefixItems tuple with missing type",
      {
        type: "object",
        properties: { tuple: { prefixItems: [{ type: "string" }, { type: "integer" }] } },
        required: ["tuple"],
      },
    ],
    [
      "prefixItems tuple with nullable union type",
      {
        type: "object",
        properties: {
          tuple: {
            type: ["array", "null"],
            prefixItems: [{ type: "string" }, { type: "integer" }],
          },
        },
        required: ["tuple"],
      },
    ],
  ] as const)(
    "accepts an Anthropic schema with %s and proceeds to dispatch (SON-532)",
    async (_label, schema) => {
      beforeQueryMock.mockResolvedValueOnce({ requestLogId: 41, stepIndex: 0 });
      dispatcherQueryMock.mockResolvedValueOnce(queryOutput());
      afterQueryMock.mockResolvedValueOnce({});

      await expect(
        QgridFrame.query({
          prompt: "hi",
          model: "anthropic/claude-opus-4-8",
          jsonSchema: JSON.stringify(schema),
        }),
      ).resolves.toMatchObject({ text: "hello" });

      expect(dispatcherQueryMock).toHaveBeenCalledOnce();
    },
  );

  it("returns 400 for an OpenAI tuple under not instead of changing negative semantics", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.6-terra",
        jsonSchema: JSON.stringify({
          type: "object",
          not: {
            type: "array",
            items: [{ type: "string" }],
          },
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(
        "positional tuple schemas are not supported in this schema position",
      ),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a definition referenced under not before globally normalizing it", async () => {
    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "openai/gpt-5.6-terra",
        jsonSchema: JSON.stringify({
          type: "object",
          $defs: {
            Forbidden: {
              type: "object",
              properties: { value: { const: 0 } },
              required: ["value"],
            },
          },
          not: { $ref: "#/$defs/Forbidden" },
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(
        "schema references are not supported in this schema position",
      ),
    });

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a literal JSON value",
      {
        type: "object",
        properties: {
          payload: { $ref: "#/$defs/Carrier/enum/0" },
        },
        required: ["payload"],
        $defs: {
          Carrier: {
            enum: [{ type: "object", properties: { value: { type: "string" } } }],
          },
        },
      },
      "$ref target must be the document root or a definition root",
    ],
    [
      "a conditional schema position",
      {
        type: "object",
        properties: {
          payload: { $ref: "#/if" },
        },
        required: ["payload"],
        if: {
          type: "object",
          properties: { secret: { type: "string" } },
        },
      },
      "$ref target must be the document root or a definition root",
    ],
  ] as const)(
    "returns 400 for an OpenAI ref targeting %s before logging or dispatch",
    async (_label, schema, message) => {
      await expect(
        QgridFrame.query({
          prompt: "hi",
          model: "openai/gpt-5.6-terra",
          jsonSchema: JSON.stringify(schema),
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining(message),
      });

      expect(beforeQueryMock).not.toHaveBeenCalled();
      expect(dispatcherQueryMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing", undefined],
    ["nullable union", ["array", "null"]],
  ] as const)(
    "returns 400 for an OpenAI positional tuple with %s type before logging or dispatch",
    async (_label, type) => {
      await expect(
        QgridFrame.query({
          prompt: "hi",
          model: "openai/gpt-5.6-terra",
          jsonSchema: JSON.stringify({
            type: "object",
            properties: {
              tuple: {
                ...(type === undefined ? {} : { type }),
                items: [{ type: "string" }, { type: "integer" }],
              },
            },
            required: ["tuple"],
          }),
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining(
          'positional tuple schemas must declare type "array"',
        ),
      });

      expect(beforeQueryMock).not.toHaveBeenCalled();
      expect(dispatcherQueryMock).not.toHaveBeenCalled();
    },
  );

  // SON-532: argv 64KiB 제한은 --json-schema 전용이었다. 프롬프트 전달은 system 크기
  // 분기(--system-prompt-file)가 흡수하므로 전역 복잡도 한도만 남는다.
  it("accepts an Anthropic schema that exceeds the old argv size limit (SON-532)", async () => {
    beforeQueryMock.mockResolvedValueOnce({ requestLogId: 41, stepIndex: 0 });
    dispatcherQueryMock.mockResolvedValueOnce(queryOutput());
    afterQueryMock.mockResolvedValueOnce({});

    await expect(
      QgridFrame.query({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        tools: [
          {
            name: "lookup",
            description: "x".repeat(64 * 1024),
            inputSchema: { type: "object" },
          },
        ],
        jsonSchema: JSON.stringify({
          type: "object",
          properties: { answer: { type: "string" } },
        }),
      }),
    ).resolves.toMatchObject({ text: "hello" });

    expect(dispatcherQueryMock).toHaveBeenCalledOnce();
  });

  it("accepts logger: false in the wire schema", () => {
    expect(QueryInput.safeParse({ prompt: "hi", logger: false }).success).toBe(true);
  });

  it.each([
    { imageGeneration: undefined },
    { imageGeneration: "auto" as const },
    { imageGeneration: true, tools: [{ name: "lookup", inputSchema: { type: "object" } }] },
    { imageGeneration: true, jsonSchema: '{"type":"object"}' },
    { imageGeneration: true, imageGenerationOptions: { outputFormat: "webp" as const } },
  ])("rejects unsupported standalone image requests before logging: %j", async (options) => {
    await expect(QgridFrame.query({
      prompt: "draw", model: "openai/gpt-image-2", ...options,
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it.each(["auto" as const, true].flatMap((imageGeneration) => [
    { imageGeneration, imageGenerationOptions: { outputFormat: "webp" as const } },
    { imageGeneration, tools: [{ name: "lookup", inputSchema: { type: "object" } }] },
    { imageGeneration, jsonSchema: '{"type":"object"}' },
  ]))("rejects unsupported OpenAI chat-model image controls before logging: %j", async (options) => {
    await expect(QgridFrame.query({
      prompt: "draw", model: "openai/gpt-6-luna", ...options,
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(dispatcherQueryMock).not.toHaveBeenCalled();
  });

  it("accepts bounded positive integer timeout values only", () => {
    expect(QueryInput.safeParse({ prompt: "hi", timeout: 360_000 }).success).toBe(true);
    expect(QueryInput.safeParse({ prompt: "hi", timeout: 0 }).success).toBe(false);
    expect(QueryInput.safeParse({ prompt: "hi", timeout: 1.5 }).success).toBe(false);
    expect(QueryInput.safeParse({ prompt: "hi", timeout: 1_800_001 }).success).toBe(false);
  });
});

describe("QgridFrame.prepareStream", () => {
  beforeEach(() => {
    dispatcherQueryMock.mockReset();
    requestLogSaveMock.mockReset();
  });

  it("rejects an image model without a streaming image flag", async () => {
    await expect(QgridFrame.prepareStream({
      prompt: "draw", model: "openai/gpt-image-2",
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  it.each([true, "auto"] as const)("rejects imageGeneration=%s before creating an SSE stream", async (imageGeneration) => {
    await expect(
      QgridFrame.prepareStream({
        prompt: "draw",
        model: "openai/gpt-5-codex",
        imageGeneration,
      }),
    ).rejects.toThrow(/imageGeneration is not supported with streaming/);

    expect(dispatcherQueryMock).not.toHaveBeenCalled();
    expect(requestLogSaveMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid schema before allocating a stream id", async () => {
    await expect(
      QgridFrame.prepareStream({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        jsonSchema: "null",
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'qgrid: jsonSchema top-level type must be "object"',
    });
  });

  it("accepts an Anthropic tuple under patternProperties and allocates a stream id (SON-532)", async () => {
    const { streamId } = await QgridFrame.prepareStream({
      prompt: "hi",
      model: "anthropic/claude-opus-4-8",
      jsonSchema: JSON.stringify({
        type: "object",
        patternProperties: {
          "^tuple$": {
            type: "array",
            prefixItems: [{ type: "string" }],
          },
        },
      }),
    });

    expect(streamId).toEqual(expect.any(String));
  });

  it("returns 400 for a deeply nested tool schema before allocating a stream id", async () => {
    await expect(
      QgridFrame.prepareStream({
        prompt: "hi",
        model: "anthropic/claude-sonnet-4-6",
        tools: [{ name: "deepTool", inputSchema: deeplyNestedInputSchema(256) }],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("tools[0].inputSchema exceeds depth limit"),
    });
  });

  // strict 합성 시절엔 $defs rebase 때문에 named anchor $ref 를 거절해야 했다.
  // 프롬프트 전달은 원문을 그대로 안내하므로 재작성이 없고 거절 사유도 사라진다(SON-532).
  it("accepts a named-anchor $ref on Anthropic and allocates a stream id (SON-532)", async () => {
    const { streamId } = await QgridFrame.prepareStream({
      prompt: "hi",
      model: "anthropic/claude-sonnet-4-6",
      tools: [{ name: "lookup", inputSchema: { type: "object" } }],
      jsonSchema: JSON.stringify({
        type: "object",
        properties: { answer: { $ref: "#named-anchor" } },
      }),
    });

    expect(streamId).toEqual(expect.any(String));
  });

  it("accepts an Anthropic schema beyond the old argv limit and allocates a stream id (SON-532)", async () => {
    const { streamId } = await QgridFrame.prepareStream({
      prompt: "hi",
      model: "anthropic/claude-sonnet-4-6",
      tools: [
        {
          name: "lookup",
          description: "x".repeat(64 * 1024),
          inputSchema: { type: "object" },
        },
      ],
    });

    expect(streamId).toEqual(expect.any(String));
  });
});

describe("QgridFrame raw lifecycle API", () => {
  it("maps the requested model and structured metadata through the external createRun API", async () => {
    requestLogCreateRunMock.mockReset().mockResolvedValue(81);
    const jsonSchema = JSON.stringify({
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    });

    await expect(
      QgridFrame.createRun({
        userPrompt: "hi",
        modelName: "google/gemini-3-flash",
        projectName: "external",
        isStructured: true,
        jsonSchema,
      }),
    ).resolves.toEqual({ requestLogId: 81 });

    expect(requestLogCreateRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requested_model_name: "google/gemini-3-flash",
        is_structured: true,
        json_schema: jsonSchema,
      }),
    );
    expect(requestLogCreateRunMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ model_name: expect.anything() }),
    );
  });

  it("passes optional response JSON validity through the external finishRun API", async () => {
    requestLogFinishRunMock.mockReset().mockResolvedValue(undefined);

    await QgridFrame.finishRun({
      requestLogId: 82,
      status: "succeeded",
      response: '{"answer":"ok"}',
      tokenName: "external",
      responseJsonOk: true,
    });

    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      82,
      expect.objectContaining({ response_json_ok: true }),
    );
  });
});

describe("QgridFrame.queryStream request logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    beforeQueryMock.mockReset().mockResolvedValue({ requestLogId: 52, stepIndex: 0 });
    afterQueryMock.mockReset().mockResolvedValue({});
    finishRunWithErrorMock.mockReset();
    finishRunAbortedMock.mockReset();
    dispatcherQueryStreamMock.mockReset();
  });

  function streamOutput() {
    return {
      text: "hello",
      content: [{ type: "text", text: "hello" }],
      finishReason: "stop",
      tokenName: "tok-A",
      model: "gpt-5-codex",
      usage: {
        input_tokens: 5,
        output_tokens: 7,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      durationMs: 120,
      ttftMs: 39,
      costUsd: 0.001,
      costSource: "pricing_table",
      runContext: {
        threadCoord: {
          workerId: 1,
          threadId: "thread-1",
          epoch: 2,
          systemHash: "system-hash",
        },
      },
    };
  }

  function installSseContext() {
    let closeHandler: (() => void) | undefined;
    const sse = {
      closed: false,
      publish: vi.fn(),
      onClose: vi.fn((handler: () => void) => {
        closeHandler = handler;
      }),
      end: vi.fn(async () => {}),
      triggerClose: () => closeHandler?.(),
    };
    vi.spyOn(Sonamu, "getContext").mockReturnValue({
      createSSE: vi.fn(() => sse),
    } as never);
    return sse;
  }

  it("creates the running row before starting provider streaming", async () => {
    const order: string[] = [];
    const sse = installSseContext();
    beforeQueryMock.mockImplementationOnce(async () => {
      order.push("before");
      return { requestLogId: 52, stepIndex: 0 };
    });
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (
        _args: unknown,
        callbacks: { onComplete: (result: ReturnType<typeof streamOutput>) => void },
      ) => {
      order.push("dispatch");
      callbacks.onComplete(streamOutput());
      },
    );
    afterQueryMock.mockImplementationOnce(async () => {
      order.push("after");
      return {};
    });
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId, toolCallIdPrefix } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(order).toEqual(["before", "dispatch", "after"]);
    expect(dispatcherQueryStreamMock.mock.calls[0]?.[0]).toMatchObject({ toolCallIdPrefix });
    expect(sse.publish).toHaveBeenCalledWith(
      "done",
      expect.objectContaining({ requestLogId: 52, runContext: streamOutput().runContext }),
    );
  });

  it("captures client close while beforeQuery is pending and skips provider dispatch", async () => {
    const sse = installSseContext();
    let beforeQueryStarted!: () => void;
    let resolveBeforeQuery!: (value: { requestLogId: number; stepIndex: number }) => void;
    const started = new Promise<void>((resolve) => {
      beforeQueryStarted = resolve;
    });
    beforeQueryMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBeforeQuery = resolve;
          beforeQueryStarted();
        }),
    );
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    const streamPromise = QgridFrame.queryStream(streamId);
    await started;
    expect(sse.onClose).toHaveBeenCalledOnce();
    sse.triggerClose();
    resolveBeforeQuery({ requestLogId: 52, stepIndex: 0 });
    await streamPromise;

    expect(finishRunAbortedMock).toHaveBeenCalledWith(52, args);
    expect(dispatcherQueryStreamMock).not.toHaveBeenCalled();
    expect(sse.end).toHaveBeenCalledOnce();
  });

  it("publishes the provider result when afterQuery persistence fails", async () => {
    const sse = installSseContext();
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (
        _args: unknown,
        callbacks: { onComplete: (result: ReturnType<typeof streamOutput>) => void },
      ) => {
        callbacks.onComplete(streamOutput());
      },
    );
    const persistError = new Error("request log unavailable");
    afterQueryMock.mockRejectedValueOnce(persistError);
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(52, persistError, args);
    expect(sse.publish).toHaveBeenCalledWith(
      "done",
      expect.objectContaining({ text: "hello", runContext: streamOutput().runContext }),
    );
    expect(sse.publish).not.toHaveBeenCalledWith("error", expect.anything());
  });

  it("publishes an error when provider execution fails while the client is connected", async () => {
    const sse = installSseContext();
    const error = new Error("provider failed");
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (_args: unknown, callbacks: { onError: (error: Error) => void }) => {
        callbacks.onError(error);
      },
    );
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(52, error, args);
    expect(finishRunAbortedMock).not.toHaveBeenCalled();
    expect(sse.publish).toHaveBeenCalledWith("error", { message: "provider failed" });
  });

  it("preserves AggregateError sub-errors in queryStream logging and SSE error event", async () => {
    const sse = installSseContext();
    const cause = new AggregateError([new Error("ECONNREFUSED 127.0.0.1")], "");
    dispatcherQueryStreamMock.mockRejectedValueOnce(cause);
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(52, cause, args);
    expect(sse.publish).toHaveBeenCalledWith("error", {
      message: "AggregateError: ECONNREFUSED 127.0.0.1",
    });
  });

  it("publishes an OpenAI capacity failure with its retry delay in the message", async () => {
    const sse = installSseContext();
    const cause = new OpenAICapacityError("queue_timeout");
    dispatcherQueryStreamMock.mockRejectedValueOnce(cause);
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(finishRunWithErrorMock).toHaveBeenCalledWith(52, cause, args);
    expect(sse.publish).toHaveBeenCalledWith("error", {
      message: expect.stringContaining("retry after 30s"),
    });
  });

  it.each([
    ["grok", "grok/grok-4.7", "grok-4.7"],
    ["anthropic", "anthropic/claude-sonnet-4-6", "claude-sonnet-4-6"],
  ] as const)(
    "finishes a malformed %s structured stream through the real dispatcher without hanging",
    async (provider, requestedModel, servedModel) => {
      const sse = installSseContext();
      const { QgridDispatcherClass } =
        await vi.importActual<typeof import("./qgrid.dispatcher")>("./qgrid.dispatcher");
      const dispatcher = new QgridDispatcherClass();
      const generateStream = vi.fn(
        async (
          _request: unknown,
          callbacks: {
            onComplete: (result: {
              text: string;
              tokenName: string;
              usage: {
                totalTokens: number;
                inputTokens: number;
                cachedInputTokens: number;
                outputTokens: number;
                reasoningOutputTokens: number;
              };
              durationMs: number;
              model: string;
              threadCoord: { workerId: number; threadId: string; epoch: number };
            }) => void;
          },
        ) => {
          // 실제 provider adapter 완료 지점: toolCalls 누락 envelope가 dispatcher mapper에서 throw.
          callbacks.onComplete({
            text: '{"action":"answer","answer":{"result":"ok"}}',
            tokenName: `${provider}/test`,
            usage: {
              totalTokens: 10,
              inputTokens: 5,
              cachedInputTokens: 0,
              outputTokens: 5,
              reasoningOutputTokens: 0,
            },
            durationMs: 12,
            model: servedModel,
            threadCoord: { workerId: 1, threadId: "thread-malformed", epoch: 0 },
          });
        },
      );
      if (provider === "grok") {
        dispatcher.grokDispatcher = { generateStream } as never;
      } else {
        dispatcher.anthropicDispatcher = { generateStream } as never;
      }
      dispatcherQueryStreamMock.mockImplementationOnce((args, callbacks, signal) =>
        dispatcher.queryStream(args, callbacks, signal),
      );

      const args = {
        prompt: "answer",
        model: requestedModel,
        tools: [{ name: "lookup", inputSchema: { type: "object" } }],
        jsonSchema: JSON.stringify({
          type: "object",
          properties: { result: { type: "string" } },
        }),
      };
      const { streamId } = await QgridFrame.prepareStream(args);

      await expect(QgridFrame.queryStream(streamId)).resolves.toBeUndefined();

      expect(generateStream).toHaveBeenCalledOnce();
      expect(finishRunWithErrorMock).toHaveBeenCalledWith(
        52,
        expect.objectContaining({ message: expect.stringContaining("invalid tool envelope") }),
        args,
      );
      const streamError = finishRunWithErrorMock.mock.calls[0]?.[1] as Error;
      expect(afterQueryMock).not.toHaveBeenCalled();
      expect(sse.publish).toHaveBeenCalledWith("error", { message: streamError.message });
      expect(sse.end).toHaveBeenCalledOnce();
    },
  );

  it("marks the run aborted on close regardless of the provider error message", async () => {
    const sse = installSseContext();
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (
        _args: unknown,
        callbacks: { onError: (error: Error) => void },
        signal: AbortSignal,
      ) => {
        expect(signal.aborted).toBe(false);
        sse.triggerClose();
        expect(signal.aborted).toBe(true);
        callbacks.onError(new Error("provider connection reset"));
      },
    );
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(finishRunAbortedMock).toHaveBeenCalledWith(52, args);
    expect(finishRunWithErrorMock).not.toHaveBeenCalled();
    expect(sse.publish).not.toHaveBeenCalled();
  });

  it("records a provider result after close but finishes the run as aborted", async () => {
    const sse = installSseContext();
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (
        _args: unknown,
        callbacks: { onComplete: (result: ReturnType<typeof streamOutput>) => void },
      ) => {
        sse.triggerClose();
        callbacks.onComplete(streamOutput());
      },
    );
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    await QgridFrame.queryStream(streamId);

    expect(afterQueryMock).toHaveBeenCalledWith(52, 0, args, streamOutput());
    expect(finishRunAbortedMock).toHaveBeenCalledWith(52, args);
    expect(sse.publish).not.toHaveBeenCalled();
  });

  it("marks the run aborted when the client closes before afterQuery commits", async () => {
    const sse = installSseContext();
    let afterQueryStarted!: () => void;
    let resolveAfterQuery!: (value: object) => void;
    const started = new Promise<void>((resolve) => {
      afterQueryStarted = resolve;
    });
    afterQueryMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAfterQuery = resolve;
          afterQueryStarted();
        }),
    );
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (
        _args: unknown,
        callbacks: { onComplete: (result: ReturnType<typeof streamOutput>) => void },
      ) => {
        callbacks.onComplete(streamOutput());
      },
    );
    const args = { prompt: "hi", model: "openai/gpt-5-codex" };
    const { streamId } = await QgridFrame.prepareStream(args);

    const streamPromise = QgridFrame.queryStream(streamId);
    await started;
    sse.triggerClose();
    resolveAfterQuery({});
    await streamPromise;

    expect(finishRunAbortedMock).toHaveBeenCalledWith(52, args);
    expect(sse.publish).not.toHaveBeenCalledWith("done", expect.anything());
  });

  it("streams with thread context but no log writes when logger is false", async () => {
    const sse = installSseContext();
    dispatcherQueryStreamMock.mockImplementationOnce(
      async (
        _args: unknown,
        callbacks: { onComplete: (result: ReturnType<typeof streamOutput>) => void },
      ) => {
        callbacks.onComplete(streamOutput());
      },
    );
    const { streamId } = await QgridFrame.prepareStream({
      prompt: "hi",
      model: "openai/gpt-5-codex",
      logger: false,
    });

    await QgridFrame.queryStream(streamId);

    expect(beforeQueryMock).not.toHaveBeenCalled();
    expect(afterQueryMock).not.toHaveBeenCalled();
    expect(finishRunWithErrorMock).not.toHaveBeenCalled();
    expect(sse.onClose).toHaveBeenCalledOnce();
    expect(sse.publish).toHaveBeenCalledWith(
      "done",
      expect.objectContaining({ runContext: streamOutput().runContext }),
    );
  });
});

describe("QgridFrame.usage", () => {
  beforeEach(() => {
    findOneMock.mockReset();
    findManyMock.mockReset();
    findActiveByProviderMock.mockReset();
    getRateLimitsByTokenIdMock.mockReset();
  });

  it("does not fetch usage for confirmed expired tokens", async () => {
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      provider: "openai",
      active: false,
      reauth_required: true,
    });
    await expect(QgridFrame.usage(1)).resolves.toEqual({ error: "re-login required" });
    expect(findOneMock).toHaveBeenCalledWith("A", { id: 1 });
    expect(findManyMock).not.toHaveBeenCalled();
    expect(getRateLimitsByTokenIdMock).not.toHaveBeenCalled();
  });

  it("does not label transient refresh failures as expired sessions", async () => {
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      provider: "anthropic",
      credentials: {
        accessToken: "access", refreshToken: "refresh", expiresAt: 0, accountUuid: "account", organizationUuid: "org",
      },
    });
    vi.spyOn(QgridFrame, "refreshToken").mockRejectedValueOnce(new Error("network timeout"));
    await expect(QgridFrame.usage(1)).resolves.toEqual({
      error: "Token refresh failed; usage is unavailable",
    });
  });

  it("returns empty usage for inactive OpenAI tokens without asking for workers", async () => {
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      provider: "openai",
      credentials: {
        accessToken: "access",
        refreshToken: "refresh",
        accountId: "account",
      },
      active: false,
    });

    await expect(QgridFrame.usage(1)).resolves.toEqual({
      provider: "openai",
      fiveHour: null,
      sevenDay: null,
    });
    expect(getRateLimitsByTokenIdMock).not.toHaveBeenCalled();
  });

  it("returns the provider-reported OpenAI window duration", async () => {
    findOneMock.mockResolvedValueOnce({ ...tokenEntry, provider: "openai", active: true });
    getRateLimitsByTokenIdMock.mockResolvedValueOnce({
      data: {
        rateLimits: {
          primary: { usedPercent: 11, resetsAt: 1_784_000_000, windowDurationMins: 10_080 },
          secondary: null,
        },
      },
    });

    await expect(QgridFrame.usage(1)).resolves.toEqual({
      provider: "openai",
      fiveHour: {
        utilization: 11,
        resetsAt: new Date(1_784_000_000 * 1_000).toISOString(),
        windowDurationMins: 10_080,
      },
      sevenDay: null,
    });
  });
});

function grokJwtSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function grokCredentials(overrides: Partial<GrokCredentials> = {}): GrokCredentials {
  return {
    authMode: "oauth",
    accessToken: `${grokJwtSegment({ alg: "ES256", typ: "at+jwt" })}.${grokJwtSegment({
      iss: "https://auth.x.ai",
      sub: "11111111-0000-4000-8000-000000000001",
      exp: 2_000_000_000,
    })}.c2ln`,
    refreshToken: "grok-refresh-1",
    expiresAt: "2030-01-01T00:00:00Z",
    issuer: "https://auth.x.ai",
    clientId: GROK_OAUTH_CLIENT_ID,
    scopes: [...GROK_OAUTH_SCOPES],
    userId: "11111111-0000-4000-8000-000000000001",
    sessionId: "22222222-0000-4000-8000-000000000001",
    agentId: "33333333-0000-4000-8000-000000000001",
    subscriptionTier: "Super",
    ...overrides,
  };
}

describe("QgridFrame Grok registration and routing", () => {
  beforeEach(() => {
    // Discovery fails offline, so startGrokOAuth uses the fixed xAI endpoints.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    replaceByAccountMock.mockReset().mockResolvedValue([1]);
    completeGrokOAuthMock.mockReset();
    startGrokDeviceCodeMock.mockReset();
    pollGrokDeviceCodeMock.mockReset();
    findManyMock.mockReset();
    beforeQueryMock.mockReset().mockResolvedValue({ requestLogId: 51, stepIndex: 0 });
    afterQueryMock.mockReset().mockResolvedValue({});
    dispatcherQueryMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.assign(QgridDispatcher, { grokDispatcher: null });
    delete QgridDispatcher.startupState.grok;
  });

  async function startGrokLogin(name: string) {
    const result = await QgridFrame.oauthStartGrok(name);
    const url = new URL(result.authUrl);
    return { result, url, state: url.searchParams.get("state") ?? "" };
  }

  it("oauthStartGrok returns an xAI authorize URL with the Grok client id in paste mode", async () => {
    const { result, url, state } = await startGrokLogin("grok-a");

    expect(result.mode).toBe("code");
    expect(url.origin).toBe("https://auth.x.ai");
    expect(url.searchParams.get("client_id")).toBe(GROK_OAUTH_CLIENT_ID);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(state.length).toBeGreaterThan(20);
  });

  it("oauthComplete binds a bare code to the pending Grok login and stores Grok credentials", async () => {
    const { url, state } = await startGrokLogin("grok-a");
    const credentials = grokCredentials();
    completeGrokOAuthMock.mockResolvedValueOnce(credentials);

    await expect(QgridFrame.oauthComplete("  bare-code-123  ")).resolves.toEqual({
      added: true,
      name: "grok-a",
    });

    expect(completeGrokOAuthMock).toHaveBeenCalledWith(
      expect.objectContaining({
        codeOrUrl: "  bare-code-123  ",
        state,
        redirectUri: url.searchParams.get("redirect_uri"),
        verifier: expect.any(String),
      }),
    );
    expect(replaceByAccountMock).toHaveBeenCalledWith("grok", { userId: credentials.userId }, {
      provider: "grok",
      credentials,
      name: "grok-a",
    });
    // The pending login is single-use.
    await expect(QgridFrame.oauthComplete("bare-code-123")).rejects.toThrow("code#state");
  });

  it("oauthComplete accepts the pasted callback URL by its state", async () => {
    const { url, state } = await startGrokLogin("grok-b");
    completeGrokOAuthMock.mockResolvedValueOnce(grokCredentials());
    const pasted = `${url.searchParams.get("redirect_uri")}?code=abc&state=${state}`;

    await expect(QgridFrame.oauthComplete(pasted)).resolves.toEqual({ added: true, name: "grok-b" });
    expect(completeGrokOAuthMock).toHaveBeenCalledWith(
      expect.objectContaining({ codeOrUrl: pasted, state }),
    );
  });

  it("oauthComplete rejects an exchange that does not yield an at+jwt", async () => {
    await startGrokLogin("grok-a");
    completeGrokOAuthMock.mockRejectedValueOnce(
      new GrokOAuthError("invalid_access_token", "access token is not an at+jwt"),
    );

    await expect(QgridFrame.oauthComplete("bare-code")).rejects.toThrow(
      SD("qgrid.grokLoginFailed")("access token is not an at+jwt"),
    );
    expect(replaceByAccountMock).not.toHaveBeenCalled();
  });

  it("refuses to store API-key shaped credentials", async () => {
    await startGrokLogin("grok-a");
    completeGrokOAuthMock.mockResolvedValueOnce(grokCredentials({ accessToken: "xai-api-key" }));

    await expect(QgridFrame.oauthComplete("bare-code")).rejects.toThrow(
      SD("qgrid.grokNotOAuthToken"),
    );
    expect(replaceByAccountMock).not.toHaveBeenCalled();
  });

  it("rejects a bare code when no Grok login is pending", async () => {
    await expect(QgridFrame.oauthComplete("orphan-code")).rejects.toThrow("code#state");
    expect(completeGrokOAuthMock).not.toHaveBeenCalled();
  });

  it("device code login polls pending, slow_down, then added", async () => {
    startGrokDeviceCodeMock.mockResolvedValueOnce({
      deviceCode: "dev-1",
      userCode: "ABCD-EFGH",
      verificationUri: "https://accounts.x.ai/device",
      expiresIn: 600,
      interval: 5,
    });
    const credentials = grokCredentials();
    pollGrokDeviceCodeMock
      .mockResolvedValueOnce({ status: "pending", interval: 5 })
      .mockResolvedValueOnce({ status: "pending", interval: 10 })
      .mockResolvedValueOnce({ status: "complete", credentials });

    await expect(QgridFrame.oauthStartGrokDevice("grok-dev")).resolves.toMatchObject({
      userCode: "ABCD-EFGH",
      interval: 5,
    });
    await expect(QgridFrame.oauthPollGrokDevice("dev-1")).resolves.toEqual({
      status: "pending",
      intervalSec: 5,
    });
    await expect(QgridFrame.oauthPollGrokDevice("dev-1")).resolves.toEqual({
      status: "slow_down",
      intervalSec: 10,
    });
    await expect(QgridFrame.oauthPollGrokDevice("dev-1")).resolves.toEqual({
      status: "added",
      name: "grok-dev",
    });

    expect(pollGrokDeviceCodeMock).toHaveBeenLastCalledWith({ deviceCode: "dev-1", interval: 10 });
    expect(replaceByAccountMock).toHaveBeenCalledWith("grok", { userId: credentials.userId }, {
      provider: "grok",
      credentials,
      name: "grok-dev",
    });
    await expect(QgridFrame.oauthPollGrokDevice("dev-1")).rejects.toThrow("expired");
  });

  it("device code polling drops the login when the user denies it", async () => {
    startGrokDeviceCodeMock.mockResolvedValueOnce({
      deviceCode: "dev-2",
      userCode: "WXYZ",
      verificationUri: "https://accounts.x.ai/device",
      expiresIn: 600,
      interval: 5,
    });
    pollGrokDeviceCodeMock.mockRejectedValueOnce(
      new GrokOAuthError("access_denied", "authorization denied by the user"),
    );

    await QgridFrame.oauthStartGrokDevice("grok-dev");
    await expect(QgridFrame.oauthPollGrokDevice("dev-2")).rejects.toThrow("denied");
    await expect(QgridFrame.oauthPollGrokDevice("dev-2")).rejects.toThrow("expired");
    expect(pollGrokDeviceCodeMock).toHaveBeenCalledTimes(1);
  });

  it("query with grok/<model> reaches the registered Grok dispatcher", async () => {
    const generate = vi.fn(async () => ({
      text: "grok says hi",
      tokenName: "grok-a",
      usage: {
        totalTokens: 3,
        inputTokens: 2,
        cachedInputTokens: 0,
        outputTokens: 1,
        reasoningOutputTokens: 0,
      },
      durationMs: 5,
      model: "grok-4.7",
      threadCoord: { workerId: 1, threadId: "t", epoch: 0 },
    }));
    const routing = new QgridDispatcherClass({
      grokDispatcher: {
        generate,
        generateStream: vi.fn(),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        onTokenAdded: vi.fn(),
        onTokenUpdated: vi.fn(),
        onTokenRemoved: vi.fn(),
        replaceTokens: vi.fn(),
      },
    });
    dispatcherQueryMock.mockImplementationOnce(
      (input: Parameters<typeof routing.query>[0], signal?: AbortSignal) =>
        routing.query(input, signal),
    );

    const result = await QgridFrame.query({ prompt: "hi", model: "grok/grok-4.7" });

    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ model: "grok-4.7" }));
    expect(result.text).toBe("grok says hi");
  });

  it("usage refreshes Grok lookups first and reports billing without keepalive", async () => {
    const credentials = grokCredentials();
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      id: 9,
      provider: "grok",
      name: "grok-a",
      credentials,
    });
    let refreshed = false;
    const refreshUsage = vi.fn(async () => {
      refreshed = true;
    });
    Object.assign(QgridDispatcher, {
      grokDispatcher: {
        refreshUsage,
        tokenStates: () => [
          {
            id: 9,
            name: "grok-a",
            lastBilling: refreshed && {
              utilizationPct: 42,
              periodType: "USAGE_PERIOD_TYPE_WEEKLY",
              periodEnd: "2030-01-08T00:00:00Z",
              fetchedAt: 1,
            },
            onDemandExcluded: true,
            zdrVideoExcluded: true,
            lastTier: "Ultra",
          },
        ],
      },
    });

    await expect(QgridFrame.usage(9)).resolves.toEqual({
      provider: "grok",
      fiveHour: null,
      sevenDay: { utilization: 42, resetsAt: "2030-01-08T00:00:00Z" },
      periodType: "USAGE_PERIOD_TYPE_WEEKLY",
      tier: "Ultra",
      onDemandExcluded: true,
      zdrVideoExcluded: true,
      keepaliveApplicable: false,
    });
    expect(refreshUsage).toHaveBeenCalledWith(9);
  });

  it("usage falls back to the stored tier before the first billing fetch", async () => {
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      id: 9,
      provider: "grok",
      name: "grok-a",
      credentials: grokCredentials(),
    });

    await expect(QgridFrame.usage(9)).resolves.toMatchObject({
      provider: "grok",
      sevenDay: null,
      tier: "Super",
      onDemandExcluded: false,
      zdrVideoExcluded: false,
      keepaliveApplicable: false,
    });
  });

  it("health includes the Grok startup state", async () => {
    QgridDispatcher.startupState.grok = "ready";

    const health = await QgridFrame.health();

    expect(health.providers.grok).toBe("ready");
    expect(health.ready).toBe(true);
  });
});


// ─── U11: Grok media/voice endpoints, providerOptions/providerMetadata, tool emulation ───

type FakeGrok = Record<string, ReturnType<typeof vi.fn>>;

function grokTurn(overrides: Partial<GenerateResult> = {}): GenerateResult {
  return {
    text: "grok says hi",
    tokenName: "grok/a",
    usage: {
      totalTokens: 30,
      inputTokens: 20,
      cachedInputTokens: 5,
      outputTokens: 10,
      reasoningOutputTokens: 2,
      contextTokens: 30,
    },
    durationMs: 5,
    ttftMs: 2,
    model: "grok-4.7",
    threadCoord: { workerId: 7, threadId: "t", epoch: -1 },
    costUsd: 0.000_338,
    costSource: "provider" as const,
    providerMetadata: { xai: { costInUsdTicks: 3_380_000, contextWindow: 256_000 } },
    ...overrides,
  };
}

function directProvider(result: GenerateResult) {
  return {
    generate: vi.fn(async (_req: GenerateRequest) => result),
    generateStream: vi.fn(async (_req: GenerateRequest, cb: GenerateStreamCallbacks) => {
      cb.onDelta(result.text);
      cb.onComplete(result);
    }),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    onTokenAdded: vi.fn(),
    onTokenUpdated: vi.fn(),
    onTokenRemoved: vi.fn(),
    replaceTokens: vi.fn(),
  };
}

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString("base64");

describe("QgridFrame Grok media and voice (U11)", () => {
  let grok: FakeGrok;

  beforeEach(() => {
    requestLogCreateRunMock.mockReset().mockResolvedValue(77);
    requestLogFinishRunMock.mockReset().mockResolvedValue(undefined);
    appendStepMock.mockReset().mockResolvedValue(1);
    continueToolRunMock.mockReset().mockResolvedValue(1);
    findActiveByProviderAndNameMock.mockReset();
    grok = {
      generateImages: vi.fn(),
      editImages: vi.fn(),
      startVideo: vi.fn(),
      getVideo: vi.fn(),
      transcribe: vi.fn(),
      speak: vi.fn(),
    };
    Object.assign(QgridDispatcher, { grokDispatcher: grok });
  });

  afterEach(() => {
    Object.assign(QgridDispatcher, { grokDispatcher: null });
  });

  it("generateImages routes grok/* to the Grok dispatcher and returns b64 plus the reported cost", async () => {
    grok.editImages!.mockResolvedValueOnce({
      result: {
        data: [{ b64_json: PNG_B64, mime_type: "image/png", revised_prompt: "a cat" }],
        usage: { cost_in_usd_ticks: 500_000_000 },
      },
      tokenId: 3,
      tokenName: "grok/a",
    });
    findActiveByProviderAndNameMock.mockResolvedValueOnce({ id: 3 });
    const ref = "data:image/png;base64," + PNG_B64;

    const out = await QgridFrame.generateImages({
      model: "grok/grok-imagine-image-2.0",
      prompt: "cat",
      n: 1,
      aspectRatio: "1:1",
      referenceImages: [ref],
      tokenName: "grok/a",
      projectName: "proj",
    });

    expect(grok.generateImages).not.toHaveBeenCalled();
    expect(grok.editImages).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "grok-imagine-image-2.0",
        prompt: "cat",
        n: 1,
        aspectRatio: "1:1",
        images: [ref],
        preferredTokenId: 3,
        requirePreferredToken: true,
      }),
    );
    expect(out).toEqual({
      model: "grok/grok-imagine-image-2.0",
      tokenName: "grok/a",
      images: [{ b64: PNG_B64, mimeType: "image/png", revisedPrompt: "a cat" }],
      usage: { imageCount: 1, costInUsdTicks: 500_000_000 },
      costUsd: 0.05,
      costSource: "provider",
      requestLogId: 77,
    });
    expect(requestLogCreateRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requested_model_name: "grok/grok-imagine-image-2.0",
        project_name: "proj",
        is_image_generation: true,
      }),
    );
    const step = appendStepMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(step).toMatchObject({ type: "tool_call", tool_name: "image_generation" });
    expect(JSON.parse(step.tool_args as string)).toMatchObject({
      kind: "image",
      imageCount: 1,
      costInUsdTicks: 500_000_000,
      costSource: "provider",
      inputImages: [{ mediaType: "image/png", data: PNG_B64 }],
    });
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        status: "succeeded",
        token_name: "grok/a",
        model_name: "grok/grok-imagine-image-2.0",
        cost_usd: 0,
        cost_source: "provider",
        is_image_generation: true,
        image_cost_usd: 50_000,
        image_cost_method: "reported:grok/grok-imagine-image-2.0:ticks=500000000",
      }),
    );
  });

  it("generateImages falls back to the catalog estimate when xAI reports no ticks", async () => {
    grok.generateImages!.mockResolvedValueOnce({
      result: { data: [{ b64_json: PNG_B64 }, { b64_json: PNG_B64 }] },
      tokenId: 3,
      tokenName: "grok/a",
    });

    const out = await QgridFrame.generateImages({ model: "grok/grok-imagine-image-2.0", prompt: "x", n: 2, resolution: "2k", quality: "medium", logger: false });

    expect(out.costUsd).toBeCloseTo(0.16, 12);
    expect(out.costSource).toBe("pricing_table");
    expect(out.images.map((image) => image.mimeType)).toEqual(["image/png", "image/png"]);
    expect(out.requestLogId).toBeUndefined();
    expect(requestLogCreateRunMock).not.toHaveBeenCalled();
  });

  it("generateImages estimates auto edits including reference-image cost", async () => {
    grok.editImages!.mockResolvedValueOnce({
      result: { data: [{ b64_json: PNG_B64 }] },
      tokenId: 3,
      tokenName: "grok/a",
    });
    const out = await QgridFrame.generateImages({
      model: "grok/grok-imagine-image-2.0", prompt: "edit", resolution: "2k",
      referenceImages: [`data:image/png;base64,${PNG_B64}`], logger: false,
    });
    expect(out.costUsd).toBeCloseTo(0.09, 12);
    expect(out.costSource).toBe("pricing_table");
  });

  it.each([
    [{ model: "openai/gpt-image-2", prompt: "x" }, "model"],
    [{ model: "grok/grok-imagine-image", prompt: "x", background: "transparent" as const }, "does not support option(s): background"],
    [{ model: "grok/grok-imagine-image", prompt: "x", referenceImages: ["http://example.com/a.png"] }, "https"],
    [{ model: "grok/grok-imagine-image", prompt: "x", referenceImages: ["data:image/gif;base64,R0lG"] }, "image/png"],
    [
      {
        model: "grok/grok-imagine-image",
        prompt: "x",
        referenceImages: ["data:image/png;base64," + "A".repeat(28 * 1024 * 1024)],
      },
      "19 MiB",
    ],
  ])("generateImages rejects invalid input %#", async (input, message) => {
    await expect(QgridFrame.generateImages(input)).rejects.toThrow(message);
    expect(grok.generateImages).not.toHaveBeenCalled();
    expect(grok.editImages).not.toHaveBeenCalled();
  });

  describe("antigravity/nano-banana", () => {
    // 1x1 PNG: 크기를 읽어 1K 등급으로 가격을 매긴다.
    const ONE_PIXEL_PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
      "base64",
    );
    let generateImage: ReturnType<typeof vi.fn>;
    let previous: unknown;

    beforeEach(() => {
      generateImage = vi.fn();
      previous = QgridDispatcher.antigravityDispatcher;
      Object.assign(QgridDispatcher, { antigravityDispatcher: { generateImage } });
    });

    afterEach(() => {
      Object.assign(QgridDispatcher, { antigravityDispatcher: previous });
    });

    it("runs the agy image turn on the targeted account and logs driver tokens apart from the image estimate", async () => {
      generateImage.mockResolvedValueOnce({
        result: {
          bytes: new Uint8Array(ONE_PIXEL_PNG),
          mediaType: "image/png",
          revisedPrompt: "a green apple",
          usage: { totalTokens: 3_100, inputTokens: 2_800, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 },
          durationMs: 11_000,
        },
        tokenId: 5,
        tokenName: "antigravity/main",
      });
      findActiveByProviderAndNameMock.mockResolvedValueOnce({ id: 5 });

      const out = await QgridFrame.generateImages({
        model: "antigravity/nano-banana",
        prompt: "make it green",
        aspectRatio: "16:9",
        referenceImages: ["data:image/png;base64," + PNG_B64],
        tokenName: "antigravity/main",
      });

      expect(generateImage).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "make it green",
          aspectRatio: "16:9",
          referenceImages: [{ mediaType: "image/png", bytes: new Uint8Array(Buffer.from(PNG_B64, "base64")) }],
          timeoutMs: 240_000,
          preferredTokenId: 5,
          requirePreferredToken: true,
        }),
      );
      // 2,800 input × $1.50/M + 300 output × $7.50/M = $0.00645 (Hydrogen), 1K image $0.0336.
      expect(out).toMatchObject({
        model: "antigravity/nano-banana",
        tokenName: "antigravity/main",
        images: [{ b64: ONE_PIXEL_PNG.toString("base64"), mimeType: "image/png", revisedPrompt: "a green apple" }],
        usage: { imageCount: 1 },
        costSource: "pricing_table",
        requestLogId: 77,
      });
      expect(out.costUsd).toBeCloseTo(0.04005, 8);
      const step = appendStepMock.mock.calls[0]![1] as Record<string, unknown>;
      expect(JSON.parse(step.tool_args as string)).toMatchObject({
        model: "antigravity/nano-banana",
        driverModel: "antigravity/gemini-4-hydrogen",
        requestedOptions: { aspectRatio: "16:9" },
        inputImages: [{ mediaType: "image/png", data: PNG_B64 }],
      });
      expect(requestLogFinishRunMock).toHaveBeenCalledWith(
        77,
        expect.objectContaining({
          status: "succeeded",
          model_name: "antigravity/nano-banana",
          input_tokens: 2_800,
          output_tokens: 300,
          cost_usd: 6_450,
          image_cost_usd: 33_600,
          image_cost_method: "catalog:antigravity/nano-banana:1k",
        }),
      );
    });

    it.each([
      ["transparent PNG", [0, 255], "image/png", true],
      ["RGBA PNG without a transparent pixel", [255, 255], "image/png", false],
      ["JPEG", null, "image/jpeg", false],
    ] as const)("background: asks in the prompt and reports whether the result is transparent (%s)", async (_label, alphas, mediaType, transparent) => {
      const png = new PNG({ width: 2, height: 1 });
      alphas?.forEach((alpha, i) => png.data.set([200, 30, 30, alpha], i * 4));
      const bytes = new Uint8Array(alphas ? PNG.sync.write(png) : [0xff, 0xd8, 0xff]);
      generateImage.mockResolvedValueOnce({
        result: {
          bytes,
          mediaType,
          usage: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
          durationMs: 1,
        },
        tokenId: 5,
        tokenName: "antigravity/main",
      });

      const out = await QgridFrame.generateImages({ model: "antigravity/nano-banana", prompt: "a cat", background: "transparent" });

      expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({ prompt: "a cat\nTransparent background." }));
      expect(out.images[0]).toMatchObject({ mimeType: mediaType, transparent });
      const step = appendStepMock.mock.calls[0]![1] as Record<string, unknown>;
      expect(JSON.parse(step.tool_args as string)).toMatchObject({ prompt: "a cat", requestedOptions: { background: "transparent" } });
    });

    it("answers an image model capacity failure as a retryable 503", async () => {
      generateImage.mockRejectedValueOnce(new AntigravityCapacityError("HTTP 503: No capacity available"));
      const error = await QgridFrame.generateImages({ model: "antigravity/nano-banana", prompt: "x" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error).toMatchObject({ statusCode: 503, message: SD("qgrid.antigravityImageCapacity") });
    });

    it.each([
      [{ n: 2 }, "does not support option(s): n"],
      [{ quality: "high", outputFormat: "png" as const }, "does not support option(s): quality, outputFormat"],
      [{ aspectRatio: "21:9" }, "aspectRatio must be one of 1:1, 2:3, 3:2, 3:4, 4:3, 9:16, 16:9"],
      [{ referenceImages: ["https://example.com/a.png"] }, "reference images must be PNG, JPEG, or WebP data URLs"],
      [{ referenceImages: ["data:image/png;base64,"] }, "whose bytes match the declared type"],
      [{ referenceImages: ["data:image/png;base64," + Buffer.from("hello world!").toString("base64")] }, "whose bytes match the declared type"],
      [{ model: "antigravity/gemini-4-hydrogen" }, "model must be grok/<id> or antigravity/nano-banana"],
    ])("rejects what agy generate_image cannot carry before any agy call %#", async (overrides, message) => {
      await expect(
        QgridFrame.generateImages({ model: "antigravity/nano-banana", prompt: "x", ...overrides }),
      ).rejects.toThrow(message);
      expect(generateImage).not.toHaveBeenCalled();
    });
  });

  it("caps inline media so every accepted request fits the JSON body limit", () => {
    // Largest base64 string whose decoded size is exactly the inline budget.
    const b64 = (bytes: number) => Buffer.alloc(bytes).toString("base64");
    const atLimit = "data:image/png;base64," + b64(MEDIA_MAX_INLINE_BYTES);
    const overLimit = "data:image/png;base64," + b64(MEDIA_MAX_INLINE_BYTES + 1);
    const half = "data:image/png;base64," + b64(MEDIA_MAX_INLINE_BYTES / 2 + 1);

    const largest = { model: "grok/grok-imagine-image", prompt: "x".repeat(4096), referenceImages: [atLimit] };
    expect(GenerateImagesInput.safeParse(largest).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThan(REQUEST_BODY_LIMIT_BYTES);
    expect(GenerateImagesInput.safeParse({ ...largest, referenceImages: [overLimit] }).success).toBe(false);
    // The aggregate counts every inline image of the request, not just each one.
    const split = GenerateImagesInput.safeParse({ ...largest, referenceImages: [half, half] });
    expect(split.success).toBe(false);
    expect(split.error?.issues.map((issue) => issue.message)).toContain("inline images exceed 19 MiB in total");
    expect(
      VideoStartInput.safeParse({ model: "grok/grok-imagine-video", prompt: "x", image: half, lastFrame: half }).success,
    ).toBe(false);

    // qgrid has no source-video input, and reference-to-video needs reference images.
    const video = { model: "grok/grok-imagine-video", prompt: "x" };
    for (const mode of ["edit-video", "extend-video"]) {
      expect(VideoStartInput.safeParse({ ...video, mode }).success).toBe(false);
    }
    const noReferences = VideoStartInput.safeParse({ ...video, mode: "reference-to-video" });
    expect(noReferences.error?.issues.map((issue) => issue.path.join("."))).toEqual(["referenceImages"]);
    expect(
      VideoStartInput.safeParse({ ...video, mode: "reference-to-video", referenceImages: ["https://x/r.png"] })
        .success,
    ).toBe(true);

    const audio = { audio: b64(MEDIA_MAX_INLINE_BYTES), mediaType: "audio/wav" };
    expect(TranscribeInput.safeParse(audio).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(audio))).toBeLessThan(REQUEST_BODY_LIMIT_BYTES);
    expect(TranscribeInput.safeParse({ ...audio, audio: b64(MEDIA_MAX_INLINE_BYTES + 1) }).success).toBe(false);
  });

  it("answers an oversize JSON body with a Sonamu 413 instead of a 500", async () => {
    const server = Fastify({ bodyLimit: REQUEST_BODY_LIMIT_BYTES });
    // Fastify 5 types handler errors as unknown; Sonamu's lifecycle.onError passes an Error.
    server.setErrorHandler<FastifyError>((error, _request, reply) => {
      handleServerError(mapRequestBodyTooLarge(error), reply);
    });
    server.post("/media", async () => ({ ok: true }));
    try {
      const payload = JSON.stringify({ audio: "A".repeat(REQUEST_BODY_LIMIT_BYTES), mediaType: "audio/wav" });
      const tooLarge = await server.inject({
        method: "POST",
        url: "/media",
        headers: { "content-type": "application/json" },
        payload,
      });
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json()).toEqual({ name: "Error", message: SD("qgrid.requestBodyTooLarge")(26) });

      const ok = await server.inject({ method: "POST", url: "/media", payload: { ok: true } });
      expect(ok.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("videoStart answers GrokZdrVideoUnavailableError as 503 and logs the provider message", async () => {
    const zdr = new GrokZdrVideoUnavailableError(["grok/a"]);
    grok.startVideo!.mockRejectedValueOnce(zdr);

    const error = await QgridFrame.videoStart({ model: "grok/grok-imagine-video-1.5", prompt: "x" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error).toMatchObject({ statusCode: 503, message: SD("qgrid.grokZdrVideoUnavailable")("grok/a") });
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, { status: "error", error_message: zdr.message });
  });

  it("generateImages records a failed provider call as an error run", async () => {
    grok.generateImages!.mockRejectedValueOnce(new Error("upstream 500"));

    await expect(QgridFrame.generateImages({ model: "grok/grok-imagine-image", prompt: "x" })).rejects.toThrow("upstream 500");

    expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, { status: "error", error_message: "upstream 500" });
  });

  it("generateImages formats AggregateError sub-errors when failing a media run", async () => {
    const cause = new AggregateError([new Error("ECONNREFUSED 127.0.0.1")], "");
    grok.generateImages!.mockRejectedValueOnce(cause);

    await expect(
      QgridFrame.generateImages({ model: "grok/grok-imagine-image", prompt: "x" }),
    ).rejects.toBe(cause);

    expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, {
      status: "error",
      error_message: "AggregateError: ECONNREFUSED 127.0.0.1",
    });
  });

  it("videoStart/videoStatus polls the starting token, checks the owner, and passes the URL through", async () => {
    grok.startVideo!.mockResolvedValueOnce({ result: { request_id: "req-1" }, tokenId: 9, tokenName: "grok/b" });
    const url = "https://vidgen.x.ai/abc/video.mp4?sig=opaque";
    grok.getVideo!
      .mockResolvedValueOnce({ result: { status: "pending" }, tokenId: 9, tokenName: "grok/b" })
      .mockResolvedValueOnce({
        result: { status: "done", video: { url, duration: 6 }, usage: { cost_in_usd_ticks: 2_000_000_000 } },
        tokenId: 9,
        tokenName: "grok/b",
      });

    const started = await QgridFrame.videoStart({
      model: "grok/grok-imagine-video-1.5",
      prompt: "waves",
      duration: 6,
      resolution: "720p",
      projectName: "proj",
    });
    expect(started.jobHandle).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(started).toMatchObject({ model: "grok/grok-imagine-video-1.5", requestLogId: 77 });
    expect(grok.startVideo).toHaveBeenCalledWith(
      expect.objectContaining({ model: "grok-imagine-video-1.5", duration: 6, resolution: "720p" }),
    );
    expect(appendStepMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({ type: "tool_call", tool_name: "video_generation", tool_call_id: "video_generation:req-1" }),
    );
    expect(appendStepMock.mock.calls[0]![1]).not.toHaveProperty("tool_result");

    // A different owner, or no owner, sees the same 404 as an unknown handle.
    await expect(QgridFrame.videoStatus({ jobHandle: started.jobHandle, projectName: "other" })).rejects.toThrow(SD("qgrid.videoJobNotFound"));
    await expect(QgridFrame.videoStatus({ jobHandle: started.jobHandle })).rejects.toThrow(SD("qgrid.videoJobNotFound"));
    await expect(QgridFrame.videoStatus({ jobHandle: "A".repeat(22), projectName: "proj" })).rejects.toThrow(SD("qgrid.videoJobNotFound"));
    expect(grok.getVideo).not.toHaveBeenCalled();

    await expect(QgridFrame.videoStatus({ jobHandle: started.jobHandle, projectName: "proj" })).resolves.toEqual({
      status: "pending",
      mimeType: "video/mp4",
      requestLogId: 77,
    });
    const done = await QgridFrame.videoStatus({ jobHandle: started.jobHandle, projectName: "proj" });
    expect(done).toEqual({
      status: "done",
      url,
      mimeType: "video/mp4",
      durationSec: 6,
      costInUsdTicks: 2_000_000_000,
      costUsd: 0.2,
      requestLogId: 77,
    });
    expect(grok.getVideo).toHaveBeenCalledWith(9, "req-1", expect.any(AbortSignal));

    // The terminal result is cached: no further upstream poll, no second log write.
    await expect(QgridFrame.videoStatus({ jobHandle: started.jobHandle, projectName: "proj" })).resolves.toEqual(done);
    expect(grok.getVideo).toHaveBeenCalledTimes(2);
    expect(continueToolRunMock).toHaveBeenCalledTimes(1);
    expect(continueToolRunMock).toHaveBeenCalledWith(77, [
      expect.objectContaining({ toolCallId: "video_generation:req-1", isError: false }),
    ]);
    expect(requestLogFinishRunMock).toHaveBeenCalledTimes(1);
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        status: "succeeded",
        response: url,
        token_name: "grok/b",
        model_name: "grok/grok-imagine-video-1.5",
        cost_usd: 200_000,
        cost_source: "provider",
      }),
    );
  });

  it("videoStatus logs a terminal result once when polls overlap", async () => {
    grok.startVideo!.mockResolvedValueOnce({ result: { request_id: "req-1" }, tokenId: 9, tokenName: "grok/b" });
    let release!: () => void;
    const upstream = new Promise<void>((resolve) => (release = resolve));
    grok.getVideo!.mockImplementation(async () => {
      await upstream;
      return { result: { status: "done", video: { url: "https://x/v.mp4" } }, tokenId: 9, tokenName: "grok/b" };
    });
    const { jobHandle } = await QgridFrame.videoStart({ model: "grok/grok-imagine-video-1.5", prompt: "x" });

    const polls = [QgridFrame.videoStatus({ jobHandle }), QgridFrame.videoStatus({ jobHandle })];
    release();
    const [first, second] = await Promise.all(polls);

    expect(grok.getVideo).toHaveBeenCalledTimes(2);
    expect(second).toEqual(first);
    expect(continueToolRunMock).toHaveBeenCalledTimes(1);
    expect(requestLogFinishRunMock).toHaveBeenCalledTimes(1);
  });

  it("videoStatus reports a content-policy block as a failed job", async () => {
    grok.startVideo!.mockResolvedValueOnce({ result: { request_id: "req-2" }, tokenId: 9, tokenName: "grok/b" });
    grok.getVideo!.mockResolvedValueOnce({
      result: { status: "done", video: { url: "https://x/v.mp4", respect_moderation: false } },
      tokenId: 9,
      tokenName: "grok/b",
    });
    const { jobHandle } = await QgridFrame.videoStart({ model: "grok/grok-imagine-video-1.5", prompt: "x" });

    const status = await QgridFrame.videoStatus({ jobHandle });

    expect(status).toMatchObject({ status: "failed", mimeType: "video/mp4" });
    expect(status.url).toBeUndefined();
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, expect.objectContaining({ status: "error" }));
  });

  it("transcribe decodes base64 audio and returns the transcript", async () => {
    grok.transcribe!.mockResolvedValueOnce({
      result: {
        text: "hello there",
        language: "en",
        duration: 1.5,
        words: [
          { text: "hello", start: 0.1, end: 0.5, confidence: 0.9 },
          { text: "there", start: 0.6, end: 1.0 },
        ],
      },
      tokenId: 3,
      tokenName: "grok/a",
    });
    const audio = Buffer.from("RIFFfakewav").toString("base64");

    const out = await QgridFrame.transcribe({ audio, mediaType: "audio/wav", language: "en" });

    expect(out).toEqual({
      text: "hello there",
      language: "en",
      durationSec: 1.5,
      model: "grok/grok-voice-transcribe-2.0",
      tokenName: "grok/a",
      requestLogId: 77,
      // Word timing passes through without provider-only extras.
      words: [
        { text: "hello", start: 0.1, end: 0.5 },
        { text: "there", start: 0.6, end: 1.0 },
      ],
    });
    const request = grok.transcribe!.mock.calls[0]![0] as { audio: Uint8Array; mediaType: string; model: string };
    expect(Buffer.from(request.audio).toString()).toBe("RIFFfakewav");
    expect(request).toMatchObject({ mediaType: "audio/wav", model: "grok-voice-transcribe-2.0" });
    // Priced at the Grok STT list price: $0.10/hour × 1.5 s ≈ 42 micro-USD.
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({ status: "succeeded", response: "hello there", cost_usd: 42, cost_source: "pricing_table" }),
    );
    // The input audio is kept playable in the user prompt, as TTS output is in the response.
    expect(requestLogCreateRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ user_prompt: `<audio src="data:audio/wav;base64,${audio}"></audio>`, media_kind: "stt" }),
    );
  });

  it("transcribe rejects non-base64 and non-audio input before dispatch", async () => {
    await expect(QgridFrame.transcribe({ audio: "not base64!", mediaType: "audio/wav" })).rejects.toThrow("base64");
    await expect(QgridFrame.transcribe({ audio: "AAAA", mediaType: "video/mp4" })).rejects.toThrow("audio/*");
    expect(grok.transcribe).not.toHaveBeenCalled();
  });

  it("speak applies the /tts defaults and returns base64 audio", async () => {
    const bytes = new Uint8Array([0xff, 0xfb, 1, 2]);
    grok.speak!.mockResolvedValueOnce({ result: { audio: bytes, mediaType: "audio/mpeg" }, tokenId: 3, tokenName: "grok/a" });

    const out = await QgridFrame.speak({ text: "hi" });

    expect(grok.speak).toHaveBeenCalledWith(
      expect.objectContaining({ text: "hi", voice: "ara", language: "en", format: "mp3" }),
    );
    expect(out).toEqual({
      audio: Buffer.from(bytes).toString("base64"),
      mimeType: "audio/mpeg",
      tokenName: "grok/a",
      requestLogId: 77,
    });
    expect(Buffer.from(out.audio, "base64")).toEqual(Buffer.from(bytes));
    // Priced at the Grok TTS list price: $15 per 1M characters × 2 characters = 30 micro-USD.
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({ status: "succeeded", cost_usd: 30, cost_source: "pricing_table" }),
    );
  });

  it("speak logs a tts row with playable audio and time to first byte", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 10_000 });
    const bytes = new Uint8Array([0xff, 0xfb, 1, 2]);
    grok.speak!.mockResolvedValueOnce({
      result: { audio: bytes, mediaType: "audio/mpeg", firstByteAt: 10_250 },
      tokenId: 3,
      tokenName: "grok/a",
    });

    await QgridFrame.speak({ text: "hi" });
    vi.useRealTimers();

    expect(requestLogCreateRunMock).toHaveBeenCalledWith(expect.objectContaining({ media_kind: "tts" }));
    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        response: `<audio src="data:audio/mpeg;base64,${Buffer.from(bytes).toString("base64")}"></audio>`,
        ttft_ms: 250,
      }),
    );
  });

  it("speak passes withTimestamps to Grok and returns the character timing", async () => {
    const audioTimestamps = { graphChars: ["h", "i"], graphTimes: [[0, 0.1], [0.1, 0.3]] as Array<[number, number]> };
    grok.speak!.mockResolvedValueOnce({
      result: { audio: new Uint8Array([1, 2]), mediaType: "audio/mpeg", audioTimestamps, durationSec: 0.3 },
      tokenId: 3,
      tokenName: "grok/a",
    });

    const out = await QgridFrame.speak({ text: "hi", withTimestamps: true });

    expect(grok.speak).toHaveBeenCalledWith(expect.objectContaining({ with_timestamps: true }));
    expect(out).toMatchObject({ audioTimestamps, durationSec: 0.3, timestampsSource: "provider" });
    // The step result keeps word timing for the request-log detail player.
    const step = appendStepMock.mock.calls.at(-1)![1] as { tool_result: string };
    expect(JSON.parse(step.tool_result).words).toEqual([{ text: "hi", start: 0, end: 0.3 }]);
  });

  describe("OpenAI speech withTimestamps", () => {
    // 0.5 s of silence: 44-byte header + 24,000 bytes of PCM16 at 24 kHz.
    const wav = new Uint8Array(44 + 24_000);
    let openaiSpeak: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      openaiSpeak = vi.fn().mockResolvedValue({
        result: { audio: wav, mediaType: "audio/wav", transcript: "Hi there.", usage: {}, firstAudioAt: Date.now() },
        tokenName: "openai/a",
      });
      Object.assign(QgridDispatcher, { openaiDispatcher: { speak: openaiSpeak } });
    });

    it("aligns the script in the generated audio without calling Grok", async () => {
      const audioTimestamps = { graphChars: Array.from("Hi"), graphTimes: [[0.1, 0.15], [0.15, 0.2]] };
      alignSpeechMock.mockResolvedValueOnce(audioTimestamps);

      const out = await QgridFrame.speak({
        model: "openai/gpt-realtime-2.1-mini",
        text: "Hi there.",
        instructions: "Speak warmly.",
        withTimestamps: true,
      });

      // The style instructions are kept as the run's system prompt for the request log.
      expect(requestLogCreateRunMock).toHaveBeenCalledWith(expect.objectContaining({ system_prompt: "Speak warmly." }));
      // PCM after the 44-byte WAV header, at the realtime sample rate.
      expect(alignSpeechMock).toHaveBeenCalledWith(wav.subarray(44), 24_000, "Hi there.");
      expect(grok.transcribe).not.toHaveBeenCalled();
      expect(out).toMatchObject({ timestampsSource: "aligned", durationSec: 0.5, audioTimestamps });
    });

    it("keeps the OpenAI STT prompt as the run's system prompt", async () => {
      const transcribe = vi.fn().mockResolvedValue({
        result: { text: "hi", durationSec: 0.5, callId: "c", transport: "realtime-calls" },
        tokenName: "openai/a",
      });
      Object.assign(QgridDispatcher, { openaiDispatcher: { speak: openaiSpeak, transcribe } });

      await QgridFrame.transcribe({
        model: "openai/gpt-4o-transcribe",
        audio: Buffer.from(wav).toString("base64"),
        mediaType: "audio/wav",
        prompt: "qgrid, Kuma",
      });

      expect(requestLogCreateRunMock).toHaveBeenCalledWith(expect.objectContaining({ system_prompt: "qgrid, Kuma", media_kind: "stt" }));
    });

    describe("OpenAI transcription word timing", () => {
      // 0.5 s of raw PCM16 at the realtime sample rate.
      const pcm = new Uint8Array(24_000);
      const transcribeOnce = () => {
        const transcribe = vi.fn().mockResolvedValue({
          result: { text: "hi", durationSec: 0.5, callId: "c", transport: "realtime-calls" },
          tokenName: "openai/a",
        });
        Object.assign(QgridDispatcher, { openaiDispatcher: { transcribe } });

        return QgridFrame.transcribe({
          model: "openai/gpt-4o-transcribe",
          audio: Buffer.from(pcm).toString("base64"),
          mediaType: "audio/pcm",
        });
      };
      const stepResult = () => JSON.parse((appendStepMock.mock.calls.at(-1)![1] as { tool_result: string }).tool_result);

      it("aligns the transcript in the input audio", async () => {
        alignSpeechMock.mockResolvedValueOnce({ graphChars: Array.from("hi"), graphTimes: [[0.1, 0.2], [0.2, 0.3]] });

        const out = await transcribeOnce();

        expect(alignSpeechMock).toHaveBeenCalledWith(pcm, 24_000, "hi");
        expect(out.words).toEqual([{ text: "hi", start: 0.1, end: 0.3 }]);
        expect(stepResult().words).toEqual(out.words);
      });

      it("returns the transcript without words when alignment fails", async () => {
        alignSpeechMock.mockRejectedValueOnce(new Error("speech is too long to align"));

        const out = await transcribeOnce();

        expect(out).toMatchObject({ text: "hi" });
        expect(out.words).toBeUndefined();
        expect(stepResult().wordsError).toBe("speech is too long to align");
      });
    });

    it("still returns the audio when the timing step fails", async () => {
      alignSpeechMock.mockRejectedValueOnce(new Error("speech aligner model is not installed"));

      const out = await QgridFrame.speak({ model: "openai/gpt-realtime-2.1-mini", text: "Hi there.", withTimestamps: true });

      expect(out.audio).toBe(Buffer.from(wav).toString("base64"));
      expect(out.audioTimestamps).toBeUndefined();
      expect(out.timestampsError).toBe("speech aligner model is not installed");
    });
  });

  describe("OpenAI Decisions", () => {
    const questions = {
      dept: { type: "choice" as const, instructions: "Which team?", criteria: { billing: "Payments", other: null } },
      angry: { type: "boolean" as const, instructions: "The customer is upset." },
    };
    const usage = { input_tokens: 2_000, input_tokens_details: { cached_tokens: 1_000, cache_write_tokens: 0 }, output_tokens: 0 };
    const decideWith = (answers: object[]) => {
      const decide = vi.fn().mockResolvedValue({ result: { model: "gpt-6-luna", answers, usage }, tokenName: "openai/a" });
      Object.assign(QgridDispatcher, { openaiDispatcher: { decide } });
      return decide;
    };
    const call = (overrides: object = {}) =>
      QgridFrame.decide({ model: "openai/gpt-6-luna", state: [{ type: "text", text: "charged twice" }], questions, ...overrides });

    it("converts to the OpenAI wire request and returns neutral answers with token usage and cost", async () => {
      const decide = decideWith([
        { type: "choice", name: "dept", choice: "billing", probabilities: [{ value: "billing", probability: 0.9 }, { value: "other", probability: 0.1 }], confidence: 0.85 },
        { type: "predicate", name: "angry", probability: 0.8 },
      ]);

      const out = await call({ promptCacheKey: "k" });

      expect(decide).toHaveBeenCalledWith(expect.objectContaining({
        model: "gpt-6-luna",
        input: [{ role: "user", content: [{ type: "input_text", text: "charged twice" }] }],
        questions: [
          { type: "choice", name: "dept", instructions: "Which team?", choices: [{ value: "billing", description: "Payments" }, { value: "other" }] },
          { type: "predicate", name: "angry", instructions: "The customer is upset." },
        ],
        prompt_cache_key: "k",
      }));
      expect(out).toEqual({
        model: "openai/gpt-6-luna",
        answers: {
          dept: { type: "choice", choice: "billing", probabilities: { billing: 0.9, other: 0.1 }, confidence: 0.85 },
          angry: { type: "boolean", probability: 0.8 },
        },
        usage: { inputTokens: 2_000, outputTokens: 0, cachedInputTokens: 1_000, cacheWriteTokens: 0 },
        tokenName: "openai/a",
        requestLogId: 77,
      });
      expect(requestLogCreateRunMock).toHaveBeenCalledWith(expect.objectContaining({ media_kind: "decision", user_prompt: "charged twice", system_prompt: JSON.stringify(questions) }));
      // 1,000 uncached at $0.10/M + 1,000 cached at $0.01/M = $0.00011; output is free.
      expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, expect.objectContaining({
        status: "succeeded", input_tokens: 2_000, cache_read_tokens: 1_000, output_tokens: 0, cost_usd: 110, response: JSON.stringify(out.answers),
      }));
    });

    it("returns a refusal answer but closes the run as error", async () => {
      decideWith([{ type: "refusal", name: "dept" }, { type: "predicate", name: "angry", probability: 0.8 }]);

      const out = await call();

      expect(out.answers.dept).toEqual({ type: "refusal" });
      expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, expect.objectContaining({ status: "error", error_message: "Decision refused: dept" }));
    });

    it("answers OpenAI's verdict on the request as 400 or 429 and leaves other upstream failures alone", async () => {
      const failWith = (status: number, retryAfterMs?: number) => {
        const decide = vi.fn().mockRejectedValue(new OpenAIProtocolError("upstream said no", "code", status, retryAfterMs));
        Object.assign(QgridDispatcher, { openaiDispatcher: { decide } });
      };

      failWith(400);
      await expect(call()).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("upstream said no") });
      // The run still closes as an error.
      expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, expect.objectContaining({ status: "error" }));
      failWith(429, 7_000);
      await expect(call()).rejects.toMatchObject({ statusCode: 429 });
      failWith(403);
      await expect(call()).rejects.toBeInstanceOf(OpenAIProtocolError);
      failWith(500);
      await expect(call()).rejects.toBeInstanceOf(OpenAIProtocolError);
    });

    it("rejects a malformed or oversized inline image with 400 before logging or dispatch", async () => {
      const decide = decideWith([]);
      const image = (url: string) => call({ state: [{ type: "image", url }] });

      await expect(image("data:image/png;base64,AAAA\nAAAA")).rejects.toMatchObject({ statusCode: 400 });
      await expect(image("data:image/png;base64,AAA")).rejects.toMatchObject({ statusCode: 400 });
      await expect(image("data:application/pdf;base64,AAAA")).rejects.toMatchObject({ statusCode: 400 });
      await expect(image("ftp://example.com/a.png")).rejects.toMatchObject({ statusCode: 400 });
      expect(requestLogCreateRunMock).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    });

    it("rejects a request outside OpenAI limits with 400 before logging or dispatch", async () => {
      const decide = decideWith([]);

      await expect(call({ questions: { dept: { type: "choice", instructions: "Team?", criteria: { only: null } } } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("questions.dept.choices") });
      // OpenAI requires instructions; the error names the caller's question ID, not an array index.
      await expect(call({ questions: { ...questions, tone: { type: "score", criteria: ["low", "high"] } } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("questions.tone.instructions") });
      expect(requestLogCreateRunMock).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    });
  });

  describe("GPT-Live call", () => {
    type Summary = { turns: object[]; audioDurationMs?: number; endReason: string; error?: string };
    let endSession: (summary: Summary) => void;
    let startLive: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      recordRunProgressMock.mockReset().mockResolvedValue(undefined);
      dispatcherQueryMock.mockReset();
      const ended = new Promise<Summary>((resolve) => (endSession = resolve));
      startLive = vi.fn().mockResolvedValue({
        result: { sdp: "v=0 answer", callId: "rtc_x", quotaHeaders: new Map(), ended },
        tokenName: "openai/a",
      });
      Object.assign(QgridDispatcher, { openaiDispatcher: { startLive } });
    });

    afterEach(() => {
      Object.assign(QgridDispatcher, { openaiDispatcher: null });
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("answers at once, fills the running log turn by turn, and finishes it at the end", async () => {
      const out = await QgridFrame.liveCall({ sdp: "v=0 offer", instructions: "Be brief.", projectName: "p" });

      expect(out).toEqual({
        sdp: "v=0 answer",
        callId: "rtc_x",
        model: "openai/gpt-live-1",
        voice: "cove",
        tokenName: "openai/a",
        requestLogId: 77,
      });
      expect(startLive).toHaveBeenCalledWith(
        expect.objectContaining({ sdp: "v=0 offer", voice: "cove", instructions: "Be brief." }),
      );
      expect(requestLogCreateRunMock).toHaveBeenCalledWith(
        expect.objectContaining({ media_kind: "live", system_prompt: "Be brief.", requested_model_name: "openai/gpt-live-1" }),
      );
      // A resolved step: a pending one would fall to the 30-minute tool-wait cleanup.
      expect(appendStepMock).toHaveBeenCalledWith(
        77,
        expect.objectContaining({
          tool_name: "live_session",
          tool_call_id: "live_session:rtc_x",
          tool_result: JSON.stringify({ status: "live", callId: "rtc_x" }),
        }),
      );
      expect(recordRunProgressMock).toHaveBeenCalledWith(77, { token_name: "openai/a" });

      // The watcher reports each finished turn; the running row's conversation follows it.
      const { onTurn } = startLive.mock.calls[0]![0] as { onTurn: (turns: object[]) => void };
      onTurn([{ role: "user", transcript: "Hi there?", startMs: 600, endMs: 5800 }]);
      await settle();
      expect(recordRunProgressMock).toHaveBeenLastCalledWith(77, { response: "**user** 0:00  \nHi there?" });
      expect(requestLogFinishRunMock).not.toHaveBeenCalled();

      const summary = {
        turns: [
          { role: "user", transcript: "Hi there?", startMs: 600, endMs: 5800 },
          { role: "assistant", transcript: " Hello!", startMs: 65_600, endMs: 69_400 },
        ],
        audioDurationMs: 60_000,
        endReason: "client_request",
      };
      endSession(summary);
      await settle();

      expect(continueToolRunMock).toHaveBeenCalledWith(77, [
        { toolCallId: "live_session:rtc_x", output: JSON.stringify(summary), isError: false },
      ]);
      expect(requestLogFinishRunMock).toHaveBeenCalledWith(
        77,
        expect.objectContaining({
          status: "succeeded",
          token_name: "openai/a",
          response: "**user** 0:00  \nHi there?\n\n**assistant** 1:05  \nHello!",
          // One minute of session audio at $0.05/min.
          cost_usd: 50_000,
          cost_source: "pricing_table",
        }),
      );
    });

    type LiveHooks = {
      onTurn: (turns: object[]) => void;
      onDelegation: (delegation: { itemId: string; text: string }) => Promise<string>;
    };

    const hooks = () => startLive.mock.calls[0]![0] as LiveHooks;

    it("answers delegations with a query on the session's model and logs each as a step", async () => {
      await QgridFrame.liveCall({
        sdp: "v=0 offer",
        instructions: "Be a tutor.",
        delegation: { model: "grok/grok-4.7", effort: "medium", webSearch: true },
      });
      dispatcherQueryMock.mockResolvedValueOnce({
        text: "Here is today's news.",
        model: "grok-4.7",
        tokenName: "grok/a",
        usage: { input_tokens: 10, output_tokens: 5 },
        costUsd: 0.002,
      });

      hooks().onTurn([{ role: "user", transcript: "What's new?", startMs: 0, endMs: 1000 }]);
      const reply = await hooks().onDelegation({ itemId: "item_d", text: "Look up the news" });

      expect(reply).toBe("Here is today's news.");
      expect(dispatcherQueryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "grok/grok-4.7",
          effort: "medium",
          webSearch: true,
          prompt: "Conversation so far:\nuser: What's new?\n\nRequest from the voice assistant:\nLook up the news",
          system: expect.stringContaining("The voice assistant's instructions:\nBe a tutor."),
        }),
        expect.any(AbortSignal),
      );
      const delegationSignal = dispatcherQueryMock.mock.calls[0]![1] as AbortSignal;
      expect(delegationSignal.aborted).toBe(false);
      expect(appendStepMock).toHaveBeenLastCalledWith(
        77,
        expect.objectContaining({
          tool_name: "delegation",
          tool_call_id: "delegation:item_d",
          tool_call_index: 1,
          tool_result: expect.stringContaining("Here is today's news."),
        }),
      );

      // The run's cost is the session audio plus every delegation's backend call.
      endSession({ turns: [], audioDurationMs: 60_000, endReason: "client_request" });
      await settle();
      expect(delegationSignal.aborted).toBe(true);
      expect(requestLogFinishRunMock).toHaveBeenCalledWith(77, expect.objectContaining({ cost_usd: 52_000 }));
    });

    it("starts from a history, logs it, and gives it to delegations before the session's turns", async () => {
      const history = [
        { role: "user" as const, text: "My dog is Kuma." },
        { role: "assistant" as const, text: "Kuma is a lovely name." },
      ];

      await QgridFrame.liveCall({ sdp: "v=0 offer", history });

      expect(startLive).toHaveBeenCalledWith(expect.objectContaining({ history }));
      expect(requestLogCreateRunMock).toHaveBeenCalledWith(
        expect.objectContaining({
          history: [
            { type: "message", role: "user", content: "My dog is Kuma." },
            { type: "message", role: "assistant", content: "Kuma is a lovely name." },
          ],
        }),
      );

      dispatcherQueryMock.mockResolvedValueOnce({ text: "ok", usage: {}, costUsd: 0 });
      hooks().onTurn([{ role: "user", transcript: "What's his name?", startMs: 0, endMs: 1 }]);
      await hooks().onDelegation({ itemId: "item_d", text: "Recall the dog's name" });

      expect(dispatcherQueryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt:
            "Conversation so far:\nuser: My dog is Kuma.\nassistant: Kuma is a lovely name.\nuser: What's his name?\n\nRequest from the voice assistant:\nRecall the dog's name",
        }),
        expect.any(AbortSignal),
      );

      // Past 128 items OpenAI never starts the session, so qgrid refuses first.
      const tooLong = Array.from({ length: 129 }, () => ({ role: "user" as const, text: "hi" }));
      await expect(QgridFrame.liveCall({ sdp: "v=0", history: tooLong })).rejects.toMatchObject({
        statusCode: 400,
      });
      // The instructions take one initial item, so with them 128 history items are too many.
      const full = tooLong.slice(1);
      await expect(
        QgridFrame.liveCall({ sdp: "v=0", instructions: "Be brief.", history: full }),
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it("tells the voice when a delegation fails instead of leaving it waiting", async () => {
      await QgridFrame.liveCall({ sdp: "v=0 offer" });
      dispatcherQueryMock.mockRejectedValueOnce(new Error("quota exceeded"));

      const reply = await hooks().onDelegation({ itemId: "item_d", text: "Look up the news" });

      expect(dispatcherQueryMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: "openai/gpt-6-luna", effort: "low", webSearch: false }),
        expect.any(AbortSignal),
      );
      expect(reply).toContain("could not answer (quota exceeded)");
      expect(appendStepMock).toHaveBeenLastCalledWith(
        77,
        expect.objectContaining({ tool_name: "delegation", error: "quota exceeded" }),
      );
    });

    it("rejects an unserved delegation model or anthropic web search before logging or dispatch", async () => {
      await expect(
        QgridFrame.liveCall({ sdp: "v=0", delegation: { model: "openai/gpt-5.5" } }),
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        QgridFrame.liveCall({
          sdp: "v=0",
          delegation: { model: "anthropic/claude-sonnet-5", webSearch: true },
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(requestLogCreateRunMock).not.toHaveBeenCalled();
      expect(startLive).not.toHaveBeenCalled();
    });

    it("records a sideband that failed before any turn as an error run", async () => {
      await QgridFrame.liveCall({ sdp: "v=0 offer", voice: "hanul" });
      endSession({ turns: [], endReason: "sideband error", error: "handshake rejected with HTTP 404" });
      await settle();

      expect(requestLogFinishRunMock).toHaveBeenCalledWith(
        77,
        expect.objectContaining({ status: "error", error_message: "handshake rejected with HTTP 404" }),
      );
    });

    it("rejects any model but openai/gpt-live-1 before logging or dispatch", async () => {
      await expect(
        QgridFrame.liveCall({ model: "openai/gpt-realtime-2.1", sdp: "v=0" } as never),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(requestLogCreateRunMock).not.toHaveBeenCalled();
      expect(startLive).not.toHaveBeenCalled();
    });
  });

  it("speak keeps the byte-count placeholder for audio a browser cannot play", async () => {
    grok.speak!.mockResolvedValueOnce({
      result: { audio: new Uint8Array(6), mediaType: "audio/pcm" },
      tokenId: 3,
      tokenName: "grok/a",
    });

    await QgridFrame.speak({ text: "hi", format: "pcm" });

    expect(requestLogFinishRunMock).toHaveBeenCalledWith(
      77,
      expect.objectContaining({ response: "[audio audio/pcm 6 bytes]" }),
    );
  });

  it("media endpoints answer not-ready when no Grok media dispatcher is registered", async () => {
    Object.assign(QgridDispatcher, { grokDispatcher: null });
    await expect(QgridFrame.speak({ text: "hi" })).rejects.toThrow(SD("qgrid.dispatcherStarting")("Grok"));
    expect(requestLogCreateRunMock).not.toHaveBeenCalled();
  });
});

describe("QgridFrame Grok query contract (U11)", () => {
  beforeEach(() => {
    beforeQueryMock.mockReset().mockResolvedValue({ requestLogId: 61, stepIndex: 0 });
    afterQueryMock.mockReset().mockResolvedValue({});
    dispatcherQueryMock.mockReset();
    dispatcherQueryStreamMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards providerOptions.xai and surfaces providerMetadata.xai with the provider cost", async () => {
    const grok = directProvider(grokTurn());
    const routing = new QgridDispatcherClass({ grokDispatcher: grok });
    dispatcherQueryMock.mockImplementationOnce((input: Parameters<typeof routing.query>[0], signal?: AbortSignal) =>
      routing.query(input, signal),
    );

    const out = await QgridFrame.query({
      prompt: "hi",
      model: "grok/grok-4.7",
      providerOptions: { xai: { serviceTier: "priority", parallelToolCalls: false } },
    });

    expect(grok.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "grok-4.7",
        providerOptions: { xai: { serviceTier: "priority", parallelToolCalls: false } },
      }),
    );
    expect(out).toMatchObject({
      requestLogId: 61,
      costUsd: 0.000_338,
      costSource: "provider",
      providerMetadata: { xai: { costInUsdTicks: 3_380_000, contextWindow: 256_000 } },
    });
  });

  it("keeps a reported zero-tick cost authoritative and prices a tickless turn from the catalog", async () => {
    const zero = directProvider(grokTurn({ costUsd: 0, providerMetadata: { xai: { costInUsdTicks: 0 } } }));
    const zeroOut = await new QgridDispatcherClass({ grokDispatcher: zero }).query({ prompt: "hi", model: "grok/grok-4.7" });
    expect(zeroOut).toMatchObject({ costUsd: 0, costSource: "provider" });

    const tickless = directProvider(grokTurn({ costUsd: undefined, costSource: undefined, providerMetadata: undefined }));
    const ticklessOut = await new QgridDispatcherClass({ grokDispatcher: tickless }).query({ prompt: "hi", model: "grok/grok-4.7" });
    // 15 uncached input * $2/M + 5 cached * $0.5/M + 10 output * $6/M
    expect(ticklessOut.costSource).toBe("pricing_table");
    expect(ticklessOut.costUsd).toBeCloseTo((15 * 2 + 5 * 0.5 + 10 * 6) / 1_000_000, 15);
    expect(ticklessOut.providerMetadata).toBeUndefined();
  });

  it("publishes providerMetadata.xai on the stream done event", async () => {
    const grok = directProvider(grokTurn());
    const routing = new QgridDispatcherClass({ grokDispatcher: grok });
    dispatcherQueryStreamMock.mockImplementationOnce(
      (input: Parameters<typeof routing.queryStream>[0], cb: Parameters<typeof routing.queryStream>[1], signal?: AbortSignal) =>
        routing.queryStream(input, cb, signal),
    );
    const sse = { closed: false, publish: vi.fn(), onClose: vi.fn(), end: vi.fn(async () => {}) };
    vi.spyOn(Sonamu, "getContext").mockReturnValue({ createSSE: vi.fn(() => sse) } as never);

    const { streamId } = await QgridFrame.prepareStream({
      prompt: "hi",
      model: "grok/grok-4.7",
      providerOptions: { xai: { serviceTier: "default" } },
    });
    await QgridFrame.queryStream(streamId);

    expect(grok.generateStream).toHaveBeenCalledWith(
      expect.objectContaining({ providerOptions: { xai: { serviceTier: "default" } } }),
      expect.anything(),
    );
    expect(sse.publish).toHaveBeenCalledWith(
      "done",
      expect.objectContaining({
        requestLogId: 61,
        costSource: "provider",
        providerMetadata: { xai: { costInUsdTicks: 3_380_000, contextWindow: 256_000 } },
      }),
    );
  });

  it.each([true, false])(
    "answers a Grok caller-validation error as 400, logged run=%s",
    async (logged) => {
      const grok = directProvider(grokTurn());
      const invalid = new GrokInvalidRequestError("Unsupported Grok history item at index 0");
      grok.generate.mockRejectedValueOnce(invalid);
      const routing = new QgridDispatcherClass({ grokDispatcher: grok });
      dispatcherQueryMock.mockImplementationOnce((input: Parameters<typeof routing.query>[0], signal?: AbortSignal) =>
        routing.query(input, signal),
      );

      const error = await QgridFrame.query({
        prompt: "hi",
        model: "grok/grok-4.7",
        history: "[{}]",
        ...(logged ? {} : { logger: false }),
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error).toMatchObject({
        statusCode: 400,
        message: SD("qgrid.grokInvalidRequest")(invalid.message),
      });
      if (logged) {
        // The run keeps the provider's own message.
        expect(finishRunWithErrorMock).toHaveBeenCalledWith(61, invalid, expect.anything());
      }
    },
  );

  it("keeps Grok upstream failures as server errors", async () => {
    const grok = directProvider(grokTurn());
    const upstream = new Error("grok upstream 502");
    grok.generate.mockRejectedValueOnce(upstream);
    const routing = new QgridDispatcherClass({ grokDispatcher: grok });
    dispatcherQueryMock.mockImplementationOnce((input: Parameters<typeof routing.query>[0], signal?: AbortSignal) =>
      routing.query(input, signal),
    );

    await expect(QgridFrame.query({ prompt: "hi", model: "grok/grok-4.7" })).rejects.toBe(upstream);
  });

  it.each([
    [new GrokOnDemandExcludedError(["grok-a", "grok-b"]), SD("qgrid.grokOnDemandExcluded")("grok-a, grok-b")],
    [new GrokCapacityError(), SD("qgrid.grokCapacity")],
    [new GrokNoWorkersError(), SD("qgrid.grokNoWorkers")("NO_GROK_WORKERS")],
  ])("answers a Grok no-eligible-token error as 503 (%s)", async (excluded, message) => {
    const grok = directProvider(grokTurn());
    grok.generate.mockRejectedValueOnce(excluded);
    const routing = new QgridDispatcherClass({ grokDispatcher: grok });
    dispatcherQueryMock.mockImplementationOnce((input: Parameters<typeof routing.query>[0], signal?: AbortSignal) =>
      routing.query(input, signal),
    );

    const error = await QgridFrame.query({ prompt: "hi", model: "grok/grok-4.7" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error).toMatchObject({ statusCode: 503, message });
  });

  it.each([true, false])("answers a Grok content refusal as 400 and leaves an entitlement 403 alone (logger %s)", async (logger) => {
    const args = { prompt: "hi", model: "grok/grok-4.7", logger };
    const message = "I'm sorry, I can't help with that request.";
    dispatcherQueryMock.mockRejectedValueOnce(new GrokHttpError({ kind: "content_policy", status: 403, message }, message));
    await expect(QgridFrame.query(args)).rejects.toMatchObject({ statusCode: 400, message: SD("qgrid.grokContentPolicy")(message) });

    const entitlement = new GrokHttpError({ kind: "entitlement", status: 403 }, "");
    dispatcherQueryMock.mockRejectedValueOnce(entitlement);
    await expect(QgridFrame.query(args)).rejects.toBe(entitlement);
  });

  it("answers GrokRateLimitedError as 429 with the cooldown in Retry-After", async () => {
    const header = vi.fn();
    const responseRaw = Object.assign(new EventEmitter(), { headersSent: false, writableEnded: false });
    vi.spyOn(Sonamu, "getContext").mockReturnValue({
      transport: "http",
      request: { raw: Object.assign(new EventEmitter(), { aborted: false }) },
      reply: { raw: responseRaw, header },
    } as never);
    const grok = directProvider(grokTurn());
    grok.generate.mockRejectedValueOnce(new GrokRateLimitedError(42));
    const routing = new QgridDispatcherClass({ grokDispatcher: grok });
    dispatcherQueryMock.mockImplementationOnce((input: Parameters<typeof routing.query>[0], signal?: AbortSignal) =>
      routing.query(input, signal),
    );

    const error = await QgridFrame.query({ prompt: "hi", model: "grok/grok-4.7", logger: false }).catch(
      (e: unknown) => e,
    );

    expect(error).toMatchObject({ statusCode: 429, message: SD("qgrid.grokRateLimited")(42) });
    expect(header).toHaveBeenCalledWith("Retry-After", "42");

    // The server error handler keeps a Sonamu 429 and does not pin a 503 Retry-After over it.
    const reply = { header: vi.fn(), status: vi.fn(), send: vi.fn() };
    reply.status.mockReturnValue(reply);
    handleServerError(error as Error, reply as never);
    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply.header).not.toHaveBeenCalled();
  });

  it("keeps grok tools on the structured-output emulation while openai takes them natively (D8)", async () => {
    const tools = [
      {
        name: "get_weather",
        description: "weather",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    ];
    const envelope = JSON.stringify({
      result: { action: "tool_call", answer: null, toolCalls: [{ toolName: "get_weather", args: '{"city":"Seoul"}' }] },
    });
    const grok = directProvider(grokTurn({ text: envelope }));
    const openai = directProvider(grokTurn({
      text: "", model: "gpt-6-sol", providerMetadata: undefined,
      toolCalls: [{ toolCallId: "upstream", toolName: "get_weather", input: '{"city":"Seoul"}' }],
    }));
    const routing = new QgridDispatcherClass({ grokDispatcher: grok });
    routing.openaiDispatcher = openai as never;

    const grokOut = await routing.query({ prompt: "weather?", model: "grok/grok-4.7", tools });
    const openaiOut = await routing.query({ prompt: "weather?", model: "openai/gpt-6-sol", tools });

    const grokReq = grok.generate.mock.calls[0]![0];
    const openaiReq = openai.generate.mock.calls[0]![0];
    // No native tool plumbing: the envelope schema is the only tool contract on the wire.
    expect(grokReq.tools).toBeUndefined();
    expect(JSON.stringify(grokReq.outputSchema)).toContain('"tool_call"');
    expect(openaiReq.outputSchema).toBeUndefined();
    expect(openaiReq.stopAfterOutputMessage).toBeUndefined();
    expect(openaiReq.tools).toMatchObject([{ type: "function", name: "get_weather", strict: false }]);
    expect(typeof grokReq.stopAfterOutputMessage).toBe("function");
    for (const out of [grokOut, openaiOut]) {
      expect(out.finishReason).toBe("tool-calls");
      expect(out.content).toEqual([
        { type: "tool-call", toolCallId: expect.stringMatching(/^call_/), toolName: "get_weather", input: '{"city":"Seoul"}' },
      ]);
    }

    // Follow-up with tool results continues the existing way and decodes the answer envelope.
    const answer = JSON.stringify({ result: { action: "answer", answer: "Sunny", toolCalls: null } });
    grok.generate.mockResolvedValueOnce(grokTurn({ text: answer }));
    const followUp = await routing.query({
      prompt: "weather?",
      model: "grok/grok-4.7",
      tools,
      toolResults: [{ toolCallId: "call_1", toolName: "get_weather", output: "sunny, 21C" }],
    });
    expect(followUp).toMatchObject({ finishReason: "stop", text: "Sunny" });
    const followReq = grok.generate.mock.calls[1]![0];
    expect(JSON.stringify(followReq.coldInput)).toContain("sunny, 21C");
  });
});

describe("QgridFrame antigravity registration", () => {
  beforeEach(() => {
    checkAgyCliMock.mockReset().mockResolvedValue({ kind: "ok", version: "1.5.22", settingsWarnings: [] });
    probeAgyUsageMock.mockReset().mockResolvedValue({ groups: [] });
    findByProviderAndNameMock.mockReset().mockResolvedValue(undefined);
    findActiveByProviderMock.mockReset().mockResolvedValue([]);
    findOneMock.mockReset();
    updateFieldsMock.mockReset().mockResolvedValue(1);
    saveMock.mockReset().mockResolvedValue([11]);
  });

  it("addToken 은 antigravity 를 받지 않는다(전용 등록 경로만)", async () => {
    await expect(
      QgridFrame.addToken("antigravity", { authSource: "system-keychain" }, "antigravity/other"),
    ).rejects.toThrow(/added through addAntigravityAccount or registerAntigravity/);
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("updateToken 은 antigravity/local 의 이름 변경을 거부하고 quota_threshold 는 허용한다", async () => {
    findOneMock.mockResolvedValue({ ...tokenEntry, id: 4, provider: "antigravity", name: "antigravity/local" });
    await expect(QgridFrame.updateToken(4, "antigravity/renamed")).rejects.toThrow(
      "antigravity/local cannot be renamed",
    );
    expect(updateFieldsMock).not.toHaveBeenCalled();
    await expect(QgridFrame.updateToken(4, "antigravity/local", 70)).resolves.toEqual({ updated: true });
    expect(updateFieldsMock).toHaveBeenCalledWith(4, { name: "antigravity/local", quota_threshold: 70 });
  });

  it("전역 settings.json 이 unsafe 면 행을 쓰지 않고 이유와 함께 400", async () => {
    checkAgyCliMock.mockResolvedValueOnce({
      kind: "unsafe_settings",
      version: "1.5.22",
      reasons: ["useG1Credits is true"],
    });
    await expect(QgridFrame.registerAntigravity()).rejects.toThrow(
      /settings\.json is unsafe for qgrid: useG1Credits is true/,
    );
    expect(probeAgyUsageMock).not.toHaveBeenCalled();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("첫 등록은 고정 이름 행을 secret 없이 만든다", async () => {
    await expect(QgridFrame.registerAntigravity()).resolves.toEqual({ reconnected: false });
    expect(findByProviderAndNameMock).toHaveBeenCalledWith("A", "antigravity", "antigravity/local");
    expect(saveMock).toHaveBeenCalledWith([
      {
        provider: "antigravity",
        credentials: { authSource: "system-keychain" },
        name: "antigravity/local",
      },
    ]);
  });

  it("인증 만료로 비활성화된 행은 재연결 때 다시 활성화한다", async () => {
    findByProviderAndNameMock.mockResolvedValueOnce({
      ...tokenEntry,
      id: 4,
      provider: "antigravity",
      active: false,
      reauth_required: true,
    });
    await QgridFrame.registerAntigravity();
    expect(saveMock).toHaveBeenCalledWith([
      expect.objectContaining({ id: 4, reauth_required: false, active: true }),
    ]);
  });

  it("두 번째 등록은 같은 행의 재연결이며 reauth_required 를 해제한다", async () => {
    findByProviderAndNameMock.mockResolvedValueOnce({ ...tokenEntry, id: 4, provider: "antigravity" });
    await expect(QgridFrame.registerAntigravity()).resolves.toEqual({ reconnected: true });
    expect(saveMock).toHaveBeenCalledWith([
      {
        id: 4,
        provider: "antigravity",
        credentials: { authSource: "system-keychain" },
        name: "antigravity/local",
        reauth_required: false,
      },
    ]);
  });

  it("CLI 없음/구버전이면 행을 쓰지 않고 안내와 함께 400", async () => {
    checkAgyCliMock.mockResolvedValueOnce({ kind: "missing", reason: "not found" });
    await expect(QgridFrame.registerAntigravity()).rejects.toThrow(/agy CLI not found/);
    checkAgyCliMock.mockResolvedValueOnce({ kind: "outdated", version: "1.0.3", minVersion: "1.5.8" });
    await expect(QgridFrame.registerAntigravity()).rejects.toThrow(/agy update/);
    expect(probeAgyUsageMock).not.toHaveBeenCalled();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("호스트가 미로그인이면 재로그인 안내와 함께 400", async () => {
    probeAgyUsageMock.mockRejectedValueOnce(new AntigravityAuthRequiredError());
    await expect(QgridFrame.registerAntigravity()).rejects.toThrow(/not signed in for this account/);
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("antigravityStatus 는 CLI 상태와 계정 슬롯 행의 로그인 명령을 싣는다", async () => {
    vi.stubEnv("QGRID_ANTIGRAVITY_HOME_DIR", "/var/lib/qgrid/agy");
    antigravityRefreshStatusMock.mockResolvedValueOnce({
      cli: { kind: "ok", version: "1.5.22", settingsWarnings: [] },
    });
    findByProviderMock.mockResolvedValueOnce([
      { ...tokenEntry, id: 4, provider: "antigravity", credentials: { authSource: "system-keychain" } },
      {
        ...tokenEntry,
        id: 5,
        provider: "antigravity",
        credentials: { authSource: "agy-home", slot: ANTIGRAVITY_TEST_SLOT },
      },
    ]);
    await expect(QgridFrame.antigravityStatus()).resolves.toEqual({
      cli: { kind: "ok", version: "1.5.22", settingsWarnings: [] },
      accountsEnabled: true,
      loginCommands: [
        {
          tokenId: 5,
          command: `env HOME=/var/lib/qgrid/agy/${ANTIGRAVITY_TEST_SLOT} agy acp --login`,
        },
      ],
    });
    vi.unstubAllEnvs();
  });
});

const ANTIGRAVITY_TEST_SLOT = "11111111-1111-4111-8111-111111111111";

describe("QgridFrame antigravity accounts", () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "qgrid-frame-agy-"));
    vi.stubEnv("QGRID_ANTIGRAVITY_HOME_DIR", base);
    checkAgyCliMock.mockReset().mockResolvedValue({ kind: "ok", version: "1.5.22", settingsWarnings: [] });
    probeAgyUsageMock.mockReset().mockResolvedValue({ groups: [] });
    findByProviderAndNameMock.mockReset().mockResolvedValue(undefined);
    findOneMock.mockReset();
    saveMock.mockReset().mockResolvedValue([12]);
    delMock.mockReset().mockResolvedValue(1);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("계정 추가는 0700 슬롯과 로그인 대기 행을 만들고 로그인 명령을 돌려준다", async () => {
    const created = await QgridFrame.addAntigravityAccount("team");
    expect(created.tokenId).toBe(12);
    const saved = saveMock.mock.calls[0]?.[0]?.[0];
    expect(saved).toMatchObject({
      provider: "antigravity",
      name: "antigravity/team",
      active: false,
      reauth_required: true,
      credentials: { authSource: "agy-home" },
    });
    const home = path.join(base, saved.credentials.slot);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(created.loginCommand).toBe(`env HOME=${home} agy acp --login`);
  });

  it("기준 디렉토리가 없거나 이름이 겹치면 400", async () => {
    findByProviderAndNameMock.mockResolvedValueOnce({ ...tokenEntry, id: 7 });
    await expect(QgridFrame.addAntigravityAccount("antigravity/team")).rejects.toThrow(
      "antigravity/team already exists",
    );
    await expect(QgridFrame.addAntigravityAccount("local")).rejects.toThrow(
      /other than antigravity\/local/,
    );
    vi.stubEnv("QGRID_ANTIGRAVITY_HOME_DIR", "");
    await expect(QgridFrame.addAntigravityAccount("team")).rejects.toThrow(
      /set QGRID_ANTIGRAVITY_HOME_DIR/,
    );
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("tokenId 로 연결하면 그 슬롯의 로그인을 확인하고 행을 켠다", async () => {
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      id: 12,
      provider: "antigravity",
      name: "antigravity/team",
      active: false,
      reauth_required: true,
      credentials: { authSource: "agy-home", slot: ANTIGRAVITY_TEST_SLOT },
    });
    await expect(QgridFrame.registerAntigravity(12)).resolves.toEqual({ reconnected: true });
    const home = path.join(base, ANTIGRAVITY_TEST_SLOT);
    expect(checkAgyCliMock).toHaveBeenCalledWith({ home });
    expect(probeAgyUsageMock).toHaveBeenCalledWith({ home });
    // 새 로그인을 반영하도록 그 HOME 의 상주 agy acp 를 내린다.
    expect(antigravityReleaseHomeMock).toHaveBeenCalledWith(home);
    expect(saveMock).toHaveBeenCalledWith([
      expect.objectContaining({ id: 12, reauth_required: false, active: true }),
    ]);
  });

  it("슬롯 로그인이 없으면 행을 켜지 않고 400", async () => {
    findOneMock.mockResolvedValueOnce({
      ...tokenEntry,
      id: 12,
      provider: "antigravity",
      credentials: { authSource: "agy-home", slot: ANTIGRAVITY_TEST_SLOT },
    });
    probeAgyUsageMock.mockRejectedValueOnce(new AntigravityAuthRequiredError());
    await expect(QgridFrame.registerAntigravity(12)).rejects.toThrow(/not signed in/);
    expect(saveMock).not.toHaveBeenCalled();
  });

  const slotRow = {
    ...tokenEntry,
    id: 12,
    provider: "antigravity",
    name: "antigravity/team",
    active: false,
    reauth_required: true,
    credentials: { authSource: "agy-home", slot: ANTIGRAVITY_TEST_SLOT },
  };

  it("대시보드 로그인 시작은 그 슬롯 HOME 으로 agy 로그인을 띄우고 URL 을 돌려준다", async () => {
    findOneMock.mockResolvedValueOnce(slotRow);
    agyLoginsMock.start.mockResolvedValueOnce({ loginUrl: "https://accounts.google.com/x", expiresAt: 5 });
    await expect(QgridFrame.startAntigravityLogin(12)).resolves.toEqual({
      loginUrl: "https://accounts.google.com/x",
      expiresAt: 5,
    });
    expect(agyLoginsMock.start).toHaveBeenCalledWith(12, path.join(base, ANTIGRAVITY_TEST_SLOT));
  });

  it("호스트 로그인 행(antigravity/local)은 대시보드 로그인을 거부한다", async () => {
    findOneMock.mockResolvedValue({
      ...tokenEntry,
      id: 4,
      provider: "antigravity",
      name: "antigravity/local",
      credentials: { authSource: "system-keychain" },
    });
    await expect(QgridFrame.startAntigravityLogin(4)).rejects.toThrow(/server host's own agy login/);
    await expect(QgridFrame.completeAntigravityLogin(4, "4/code")).rejects.toThrow(
      /server host's own agy login/,
    );
    expect(agyLoginsMock.start).not.toHaveBeenCalled();
    expect(agyLoginsMock.complete).not.toHaveBeenCalled();
  });

  it("로그인을 마치면 registerAntigravity 와 같은 확인을 거쳐 행을 켠다", async () => {
    findOneMock.mockResolvedValue(slotRow);
    agyLoginsMock.complete.mockResolvedValueOnce(undefined);
    await expect(QgridFrame.completeAntigravityLogin(12, "4/code")).resolves.toEqual({
      reconnected: true,
    });
    const home = path.join(base, ANTIGRAVITY_TEST_SLOT);
    expect(agyLoginsMock.complete).toHaveBeenCalledWith(12, "4/code");
    expect(probeAgyUsageMock).toHaveBeenCalledWith({ home });
    expect(saveMock).toHaveBeenCalledWith([
      expect.objectContaining({ id: 12, reauth_required: false, active: true }),
    ]);
  });

  it("코드 교환이 실패하면 그 오류를 돌려주고 행을 건드리지 않는다", async () => {
    findOneMock.mockResolvedValue(slotRow);
    agyLoginsMock.complete.mockRejectedValueOnce(
      new AgyLoginError("exchange_failed", "Google sign-in failed: invalid or expired code; start again"),
    );
    await expect(QgridFrame.completeAntigravityLogin(12, "bogus")).rejects.toThrow(
      /invalid or expired code/,
    );
    expect(probeAgyUsageMock).not.toHaveBeenCalled();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("계정 행을 지우면 슬롯도 지우고, 계정 행 이름은 바꿀 수 있다", async () => {
    const { slot } = await QgridFrame.addAntigravityAccount("team").then(
      () => saveMock.mock.calls[0]?.[0]?.[0].credentials,
    );
    const home = path.join(base, slot);
    const row = {
      ...tokenEntry,
      id: 12,
      provider: "antigravity",
      name: "antigravity/team",
      credentials: { authSource: "agy-home", slot },
    };
    findOneMock.mockResolvedValueOnce(row);
    await expect(QgridFrame.updateToken(12, "antigravity/renamed")).resolves.toEqual({
      updated: true,
    });
    findOneMock.mockResolvedValueOnce(row);
    await expect(QgridFrame.removeToken(12)).resolves.toEqual({ removed: true });
    expect(antigravityTokenRemovedMock).toHaveBeenCalledWith(12);
    // 대기 중인 로그인이 지운 슬롯에 로그인 파일을 쓰지 않게 한다.
    expect(agyLoginsMock.cancel).toHaveBeenCalledWith(12);
    expect(antigravityReleaseHomeMock).toHaveBeenCalledWith(home);
    expect(existsSync(home)).toBe(false);
  });
});

describe("QgridFrame antigravity token targeting", () => {
  beforeEach(() => {
    findActiveByProviderAndNameMock.mockReset();
    dispatcherQueryMock.mockReset().mockResolvedValue({
      text: "ok",
      content: [{ type: "text", text: "ok" }],
      finishReason: "stop",
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        reasoning_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      durationMs: 1,
      ttftMs: 0,
      costUsd: 0,
      costSource: "pricing_table",
    });
  });

  it("antigravity/local 은 strict 지정으로 해석된다", async () => {
    findActiveByProviderAndNameMock.mockResolvedValueOnce({ id: 5 });
    await QgridFrame.query({
      prompt: "hi",
      model: "antigravity/gemini-4-hydrogen",
      tokenName: "antigravity/local",
      logger: false,
    });
    expect(findActiveByProviderAndNameMock).toHaveBeenCalledWith("A", "antigravity", "antigravity/local");
    expect(dispatcherQueryMock).toHaveBeenCalledWith(
      expect.objectContaining({ preferredTokenId: 5, requirePreferredToken: true }),
      expect.anything(),
    );
  });
});

describe("QgridFrame.usage for antigravity", () => {
  beforeEach(() => {
    findOneMock.mockReset();
    readAntigravityQuotaMock.mockReset();
  });

  const antigravityEntry = {
    ...tokenEntry,
    id: 4,
    provider: "antigravity",
    name: "antigravity/local",
    credentials: { authSource: "system-keychain" },
  };

  it("Gemini 5h 창은 fiveHour, weekly 창은 sevenDay 로 따로 싣는다", async () => {
    findOneMock.mockResolvedValueOnce(antigravityEntry);
    readAntigravityQuotaMock.mockResolvedValueOnce({
      kind: "ok",
      utilizationPct: 69.2,
      fiveHour: { utilizationPct: 69.2, resetsAt: "2026-12-09T05:59:27Z" },
      weekly: { utilizationPct: 38.2, resetsAt: "2026-12-13T05:24:19Z" },
      cacheAgeMs: 0,
    });
    vi.stubEnv("HOME", "/home/qgrid");
    await expect(QgridFrame.usage(4)).resolves.toEqual({
      provider: "antigravity",
      fiveHour: { utilization: 69.2, resetsAt: "2026-12-09T05:59:27Z", windowDurationMins: 300 },
      sevenDay: { utilization: 38.2, resetsAt: "2026-12-13T05:24:19Z", windowDurationMins: 10_080 },
      keepaliveApplicable: false,
    });
    // 호스트 로그인 행은 서버 HOME 의 quota 를 읽는다.
    expect(readAntigravityQuotaMock).toHaveBeenCalledWith("/home/qgrid");
    vi.unstubAllEnvs();
  });

  it("inactive 면 조회 없이 빈 창, 조회 실패는 사유를 error 로 돌려준다", async () => {
    findOneMock.mockResolvedValueOnce({ ...antigravityEntry, active: false });
    await expect(QgridFrame.usage(4)).resolves.toEqual({
      provider: "antigravity",
      fiveHour: null,
      sevenDay: null,
    });
    expect(readAntigravityQuotaMock).not.toHaveBeenCalled();

    findOneMock.mockResolvedValueOnce(antigravityEntry);
    readAntigravityQuotaMock.mockResolvedValueOnce({ kind: "auth_required", reason: "agy is not signed in" });
    await expect(QgridFrame.usage(4)).resolves.toEqual({ error: "agy is not signed in" });
  });
});

describe("QgridFrame.transcribeStream queue overflow", () => {
  it("51개 오디오 프레임이 큐를 초과하면 fatal 오류를 전송하고 소켓을 닫는다", async () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const published: Array<{ event: string; data: unknown }> = [];
    let closeCalls = 0;
    let resolveClose: (() => void) | undefined;
    let onCloseCb: (() => void) | undefined;

    const ws = {
      onMessage: (event: string, cb: (payload: unknown) => void) => {
        handlers.set(event, cb);
      },
      onClose: (cb: () => void) => {
        onCloseCb = cb;
      },
      publish: (event: string, data: unknown) => {
        published.push({ event, data });
      },
      close: () => {
        closeCalls += 1;
        onCloseCb?.();
        resolveClose?.();
      },
      waitForClose: () =>
        new Promise<void>((resolve) => {
          resolveClose = resolve;
        }),
    };

    const streamPromise = QgridFrame.transcribeStream({ ws } as never);
    const onAudio = handlers.get("audio")!;

    for (let i = 0; i < 51; i += 1) {
      onAudio({ pcm: "AAAA" });
    }

    await streamPromise;

    expect(published).toContainEqual({
      event: "error",
      data: {
        message: "audio stream queue overflow; upstream cannot keep up",
        fatal: true,
      },
    });
    expect(closeCalls).toBe(1);
  });
});
