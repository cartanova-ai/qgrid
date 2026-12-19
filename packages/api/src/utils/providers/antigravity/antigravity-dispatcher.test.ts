import { beforeEach, describe, expect, it, vi } from "vitest";

import { QuotaThresholdExceededError } from "../../../application/qgrid/qgrid.types";
import { type GenerateRequest } from "../common/provider-dispatcher";
import { AntigravityModelUnavailableError } from "./agy-agent";
import { AgyCliUnavailableError, AntigravityAuthRequiredError } from "./agy-cli";
import { AntigravityDispatcher } from "./antigravity-dispatcher";

const {
  runAgyAcpTurnMock,
  sweepMock,
  checkAgyCliMock,
  peekQuotaMock,
  refreshQuotaMock,
  invalidateQuotaMock,
  deactivateMock,
  findActiveByProviderMock,
  acpReleaseMock,
  acpReleaseAllMock,
  acpIsPinnedMock,
  warmMock,
  housekeepMock,
  runAgyImageTurnMock,
  imageReleaseMock,
  imageReleaseAllMock,
  AgyImageTurnErrorMock,
} = vi.hoisted(() => {
  // isolate:false 공유 레지스트리 방어(qgrid.frame.test.ts 와 동일): 같은 fork 에서 앞선 파일이
  // agy-cli/agy-acp/quota 실모듈을 캐시해 두면 아래 vi.mock 이 조용히 무시돼 실제 `agy --version`
  // 이 실행된다. import 전에 레지스트리를 비워 이 파일은 항상 mock 그래프로 시작한다.
  vi.resetModules();
  return {
    runAgyAcpTurnMock: vi.fn(),
    sweepMock: vi.fn(() => []),
    checkAgyCliMock: vi.fn(),
    peekQuotaMock: vi.fn(),
    refreshQuotaMock: vi.fn(),
    invalidateQuotaMock: vi.fn(),
    deactivateMock: vi.fn(async () => true),
    findActiveByProviderMock: vi.fn(),
    acpReleaseMock: vi.fn(),
    acpReleaseAllMock: vi.fn(),
    acpIsPinnedMock: vi.fn(),
    warmMock: vi.fn(),
    housekeepMock: vi.fn(async () => []),
    runAgyImageTurnMock: vi.fn(),
    imageReleaseMock: vi.fn(),
    imageReleaseAllMock: vi.fn(),
    // 실모듈은 import 시점에 mock 된 agy-acp 의 AgyAcpPool 을 만들므로 오류 클래스까지 mock 으로 둔다.
    AgyImageTurnErrorMock: class extends Error {
      constructor(
        message: string,
        readonly quotaExhausted = false,
      ) {
        super(message);
      }
    },
  };
});

vi.mock("@logtape/logtape", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("./agy-agent", async (importActual) => {
  const actual = await importActual<typeof import("./agy-agent")>();
  return { ...actual, sweepStaleAgentDirs: sweepMock };
});
vi.mock("./agy-acp", () => ({
  runAgyAcpTurn: runAgyAcpTurnMock,
  warmAgyAcp: warmMock,
  agyAcpPool: { release: acpReleaseMock, releaseAll: acpReleaseAllMock, isPinned: acpIsPinnedMock },
}));
vi.mock("./agy-image", () => ({
  runAgyImageTurn: runAgyImageTurnMock,
  agyImagePool: { release: imageReleaseMock, releaseAll: imageReleaseAllMock },
  drainPendingImageCleanups: vi.fn(async () => undefined),
  AgyImageTurnError: AgyImageTurnErrorMock,
}));
// 실모듈은 `agy conversations clean --yes` 를 실행한다. 테스트가 이 머신의 agy 기록을 지우지 않게 항상 mock 한다.
vi.mock("./agy-housekeeping", () => ({ housekeepAgyAccount: housekeepMock }));
vi.mock("./agy-cli", async (importActual) => {
  const actual = await importActual<typeof import("./agy-cli")>();
  return { ...actual, checkAgyCli: checkAgyCliMock };
});
vi.mock("./antigravity-quota", () => ({
  peekAntigravityQuota: peekQuotaMock,
  refreshAntigravityQuota: refreshQuotaMock,
  invalidateAntigravityQuota: invalidateQuotaMock,
}));
vi.mock("../../../application/qgrid/token-death", () => ({
  deactivateAuthDeadToken: deactivateMock,
}));
vi.mock("../../../application/token/token.model", () => ({
  TokenModel: {
    findActiveByProvider: findActiveByProviderMock,
  },
}));

const flush = () => new Promise((r) => setImmediate(r));

function okQuota(utilizationPct: number) {
  return { kind: "ok", utilizationPct, fiveHour: null, weekly: null, cacheAgeMs: 0 };
}

const registration = {
  id: 3,
  name: "antigravity/local",
  credentials: { authSource: "system-keychain" as const },
  quotaThreshold: null,
  weight: 1,
};

const SLOT_A = "11111111-1111-4111-8111-111111111111";
const SLOT_B = "22222222-2222-4222-8222-222222222222";
const HOME_BASE = "/var/lib/qgrid/agy";

function slotAccount(id: number, slot: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `antigravity/acc${id}`,
    credentials: { authSource: "agy-home" as const, slot },
    quotaThreshold: null,
    weight: 1,
    ...overrides,
  };
}

function sessionResult(overrides: Record<string, unknown> = {}) {
  return {
    text: "pong",
    usage: {
      totalTokens: 2477,
      inputTokens: 2454,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 23,
      reasoningOutputTokens: 22,
    },
    durationMs: 3323,
    status: "SUCCESS",
    isError: false,
    quotaExhausted: false,
    conversationId: "conv-1",
    agentName: "qgrid-abc",
    ttftMs: 812,
    sessionTurns: 1,
    ...overrides,
  };
}

function baseReq(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    model: "antigravity/gemini-4-hydrogen",
    systemPrompt: "you are helpful",
    coldInput: [{ type: "text", text: "hi", text_elements: [] }],
    ...overrides,
  };
}

function ready(): AntigravityDispatcher {
  const d = new AntigravityDispatcher();
  d.onTokenUpserted(registration);
  return d;
}

describe("AntigravityDispatcher", () => {
  beforeEach(() => {
    runAgyAcpTurnMock.mockReset().mockResolvedValue(sessionResult());
    checkAgyCliMock.mockReset().mockResolvedValue({ kind: "ok", version: "1.5.22", settingsWarnings: [] });
    peekQuotaMock.mockReset().mockReturnValue(null);
    refreshQuotaMock.mockReset().mockResolvedValue(okQuota(10));
    invalidateQuotaMock.mockReset();
    deactivateMock.mockClear();
    findActiveByProviderMock.mockReset().mockResolvedValue([]);
    sweepMock.mockClear();
    warmMock.mockReset().mockResolvedValue(undefined);
    acpIsPinnedMock.mockReset().mockReturnValue(false);
    housekeepMock.mockClear();
    vi.stubEnv("HOME", "/home/qgrid");
    vi.stubEnv("QGRID_ANTIGRAVITY_HOME_DIR", HOME_BASE);
  });

  it("active 계정이 없으면 추가·재연결 안내와 함께 실패한다(spawn 없음)", async () => {
    const d = new AntigravityDispatcher();
    await expect(d.generate(baseReq())).rejects.toThrow(
      "No active antigravity account; add or reconnect one in the dashboard (Tokens)",
    );

    const removed = ready();
    removed.onTokenRemoved(3);
    await expect(removed.generate(baseReq())).rejects.toThrow(/No active antigravity account/);
    expect(runAgyAcpTurnMock).not.toHaveBeenCalled();
  });

  it("지정 토큰이 등록 id 와 다르면 대체하지 않고 실패한다", async () => {
    const d = ready();
    await expect(d.generate(baseReq({ preferredTokenId: 99 }))).rejects.toThrow(
      "Preferred antigravity token 99 is not available",
    );
    await expect(d.generate(baseReq({ preferredTokenId: 3 }))).resolves.toMatchObject({
      tokenName: "antigravity/local",
    });
  });

  it("지원 목록 밖 모델(Antigravity 호스팅 Claude 포함)은 spawn 전에 거부한다", async () => {
    const d = ready();
    await expect(d.generate(baseReq({ model: "antigravity/claude-sonnet-4-6" }))).rejects.toThrow(
      /Unsupported antigravity model/,
    );
    await expect(d.generate(baseReq({ model: "antigravity/gemini-4-hydrogen-low" }))).rejects.toThrow(
      /Unsupported antigravity model/,
    );
    expect(runAgyAcpTurnMock).not.toHaveBeenCalled();
  });

  it("지원하지 않는 모델·effort 는 호출자 오류(400)로 거부한다", async () => {
    const d = ready();
    await expect(d.generate(baseReq({ model: "antigravity/unknown" }))).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(d.generate(baseReq({ effort: "max" }))).rejects.toMatchObject({ statusCode: 400 });
  });

  it("effort 는 low/medium/high/xhigh 만 받고 나머지는 다른 값으로 뭉개지 않고 거부한다", async () => {
    const d = ready();
    for (const effort of ["minimal", "max", "ultra", ""]) {
      await expect(d.generate(baseReq({ effort }))).rejects.toThrow(
        `effort "${effort}" is not supported for antigravity/gemini-4-hydrogen (supported: low, medium, high, xhigh)`,
      );
    }
    expect(runAgyAcpTurnMock).not.toHaveBeenCalled();

    await d.generate(baseReq({ effort: "high" }));
    expect(runAgyAcpTurnMock.mock.calls[0]?.[0]).toMatchObject({ effort: "high", model: "gemini-4-hydrogen" });
    await d.generate(baseReq());
    expect(runAgyAcpTurnMock.mock.calls[1]?.[0]).toMatchObject({ effort: "low" });
  });

  it("effort 표는 모델마다 다르다: Helium·Neon 은 xhigh 를 받고 Carbon 은 400 으로 거부한다", async () => {
    const d = ready();
    await d.generate(baseReq({ model: "antigravity/gemini-helium", effort: "xhigh" }));
    expect(runAgyAcpTurnMock.mock.calls[0]?.[0]).toMatchObject({ effort: "xhigh", model: "gemini-helium" });

    await expect(
      d.generate(baseReq({ model: "antigravity/gemini-helium", effort: "minimal" })),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(
        'effort "minimal" is not supported for antigravity/gemini-helium (supported: low, medium, high, xhigh)',
      ),
    });
    await expect(d.generate(baseReq({ model: "antigravity/gemini-helium-low" }))).rejects.toThrow(
      /Unsupported antigravity model/,
    );

    await d.generate(baseReq({ model: "antigravity/gemini-4-neon", effort: "xhigh" }));
    expect(runAgyAcpTurnMock.mock.calls[1]?.[0]).toMatchObject({ effort: "xhigh", model: "gemini-4-neon" });

    const error = await d
      .generate(baseReq({ model: "antigravity/gemini-4-carbon", effort: "xhigh" }))
      .catch((e) => e);
    expect(error).toMatchObject({ statusCode: 400 });
    expect(error.message).toContain(
      'effort "xhigh" is not supported for antigravity/gemini-4-carbon (supported: low, medium, high)',
    );
    expect(runAgyAcpTurnMock).toHaveBeenCalledTimes(2);
  });

  it("계정 플랜에 없는 모델은 query·stream 모두 계정 이름을 담은 400 으로 돌려주고 계정을 건드리지 않는다", async () => {
    const d = ready();
    const rejected = new AntigravityModelUnavailableError("gemini-4-carbon", "Unknown model ID: gemini-4-carbon");
    const message =
      "antigravity/gemini-4-carbon is not available on account antigravity/local (its Antigravity plan does not include this model); target an account whose plan includes it with tokenName";
    runAgyAcpTurnMock.mockRejectedValueOnce(rejected).mockRejectedValueOnce(rejected);

    const error = await d.generate(baseReq({ model: "antigravity/gemini-4-carbon" })).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 400 });
    expect(error.message).toBe(message);

    const onError = vi.fn();
    const onComplete = vi.fn();
    await d.generateStream(baseReq({ model: "antigravity/gemini-4-carbon" }), {
      onDelta: vi.fn(),
      onComplete,
      onError,
    });
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ statusCode: 400, message });
    expect(deactivateMock).not.toHaveBeenCalled();
    expect(acpReleaseMock).not.toHaveBeenCalled();
    expect(runAgyAcpTurnMock).toHaveBeenCalledTimes(2);
  });

  it("전역 settings.json 이 unsafe 면(useG1Credits/toolPermission) spawn 전에 fail-closed", async () => {
    // CLI 확인은 계정이 풀에 들어올 때 돈다.
    checkAgyCliMock.mockResolvedValueOnce({
      kind: "unsafe_settings",
      version: "1.5.22",
      reasons: ["useG1Credits is true"],
    });
    const d = ready();
    const error = await d.generate(baseReq()).catch((e) => e);
    expect(error).toBeInstanceOf(AgyCliUnavailableError);
    expect(error.kind).toBe("unsafe_settings");
    expect(error.message).toMatch(/settings\.json is unsafe for qgrid: useG1Credits is true/);
    expect(runAgyAcpTurnMock).not.toHaveBeenCalled();
  });

  it("CLI 없음/구버전은 각각 설치·업데이트 안내와 함께 실패한다", async () => {
    checkAgyCliMock.mockResolvedValueOnce({ kind: "missing", reason: "not found" });
    const d = ready();
    const missing = await d.generate(baseReq()).catch((e) => e);
    expect(missing).toBeInstanceOf(AgyCliUnavailableError);
    expect(missing.message).toMatch(/agy CLI not found/);

    checkAgyCliMock.mockResolvedValueOnce({ kind: "outdated", version: "1.0.3", minVersion: "1.5.8" });
    const d2 = ready();
    const outdated = await d2.generate(baseReq()).catch((e) => e);
    expect(outdated.message).toMatch(/1\.0\.3 is older than the minimum supported 1\.5\.8; run `agy update`/);
    expect(runAgyAcpTurnMock).not.toHaveBeenCalled();
  });

  it("CLI 확인은 계정이 들어올 때 하고, 요청은 진행 중이거나 남은 결과를 읽는다", async () => {
    const d = ready();
    await d.generate(baseReq());
    await d.generate(baseReq());
    expect(checkAgyCliMock).toHaveBeenCalledTimes(1);
  });

  it("happy: session 결과를 GenerateResult 로 매핑한다(요청 base slug 그대로, epoch 는 세션 턴 수)", async () => {
    const d = ready();
    const result = await d.generate(baseReq({ timeoutMs: 10_000, coldHistory: [{ type: "message", role: "user", content: [] }] }));
    expect(result).toEqual({
      text: "pong",
      tokenName: "antigravity/local",
      usage: sessionResult().usage,
      durationMs: 3323,
      ttftMs: 812,
      model: "gemini-4-hydrogen",
      requestedModel: "gemini-4-hydrogen",
      threadCoord: { workerId: 3, threadId: "conv-1", epoch: 1 },
    });
    const call = runAgyAcpTurnMock.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      model: "gemini-4-hydrogen",
      effort: "low",
      system: "you are helpful",
      timeoutMs: 10_000,
      // 호스트 로그인 행은 서버 프로세스 HOME 을 쓴다.
      home: "/home/qgrid",
    });
    expect(call.coldHistory).toHaveLength(1);
    expect(call.input).toEqual([{ type: "text", text: "hi", text_elements: [] }]);
  });

  it("timeoutMs 미지정 시 240초 기본값", async () => {
    await ready().generate(baseReq());
    expect(runAgyAcpTurnMock.mock.calls[0]?.[0].timeoutMs).toBe(240_000);
  });

  it("quota 임계치가 없으면 /usage 를 조회하지 않는다", async () => {
    await ready().generate(baseReq());
    expect(refreshQuotaMock).not.toHaveBeenCalled();
    expect(peekQuotaMock).not.toHaveBeenCalled();
  });

  it("요청 경로는 남은 스냅샷만 읽고 /usage 를 프로브하지 않는다", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenUpserted({ ...registration, quotaThreshold: 80 });
    await flush();
    expect(refreshQuotaMock).toHaveBeenCalledTimes(1);
    peekQuotaMock.mockReturnValue(okQuota(10));

    await d.generate(baseReq());
    await d.generate(baseReq());
    expect(peekQuotaMock).toHaveBeenCalledWith("/home/qgrid");
    expect(refreshQuotaMock).toHaveBeenCalledTimes(1);
    expect(checkAgyCliMock).toHaveBeenCalledTimes(1);
  });

  it("임계치 이상이면 QuotaThresholdExceededError, 미만이면 진행", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenUpserted({ ...registration, quotaThreshold: 80 });
    peekQuotaMock.mockReturnValueOnce(okQuota(80));
    const error = await d.generate(baseReq()).catch((e) => e);
    expect(error).toBeInstanceOf(QuotaThresholdExceededError);
    expect(error.message).toBe(
      "All antigravity tokens exceeded quota threshold: antigravity/local (threshold 80%)",
    );
    expect(runAgyAcpTurnMock).not.toHaveBeenCalled();

    peekQuotaMock.mockReturnValueOnce(okQuota(79.9));
    await expect(d.generate(baseReq())).resolves.toMatchObject({ text: "pong" });
  });

  it("스냅샷이 아직 없거나 조회에 실패했으면 fail-open 이다", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenUpserted({ ...registration, quotaThreshold: 80 });
    peekQuotaMock.mockReturnValueOnce(null);
    await expect(d.generate(baseReq())).resolves.toMatchObject({ text: "pong" });
    peekQuotaMock.mockReturnValueOnce({ kind: "lookup_failed", reason: "network" });
    await expect(d.generate(baseReq())).resolves.toMatchObject({ text: "pong" });
    expect(runAgyAcpTurnMock).toHaveBeenCalledTimes(2);
  });

  it("계정이 들어올 때 /usage 가 미인증이면 reauth_required 를 기록한다", async () => {
    refreshQuotaMock.mockResolvedValueOnce({ kind: "auth_required", reason: "agy is not signed in" });
    const d = new AntigravityDispatcher();
    d.onTokenUpserted({ ...registration, quotaThreshold: 80 });
    await flush();
    expect(deactivateMock).toHaveBeenCalledWith(
      { id: 3, name: "antigravity/local", provider: "antigravity", credentials: registration.credentials },
      "antigravity:auth_required",
    );
  });

  it("60초 갱신 루프가 CLI·quota 를 새로 받고 미인증을 기록하며, stop 은 루프를 멈춘다", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    try {
      findActiveByProviderMock.mockResolvedValueOnce([
        { id: 4, name: "antigravity/acc4", credentials: { authSource: "agy-home", slot: SLOT_A }, quota_threshold: 80, weight: 1 },
      ]);
      const d = new AntigravityDispatcher();
      await d.start();
      await flush();
      const cliChecks = checkAgyCliMock.mock.calls.length;
      expect(refreshQuotaMock).toHaveBeenCalledTimes(1);
      expect(deactivateMock).not.toHaveBeenCalled();

      refreshQuotaMock.mockResolvedValueOnce({ kind: "auth_required", reason: "agy is not signed in" });
      vi.advanceTimersByTime(60_000);
      await flush();
      expect(refreshQuotaMock).toHaveBeenCalledTimes(2);
      expect(checkAgyCliMock.mock.calls.length).toBe(cliChecks + 1);
      expect(deactivateMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: 4, name: "antigravity/acc4" }),
        "antigravity:auth_required",
      );

      await d.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("부팅 1분 뒤와 그 뒤 30분마다 HOME 별로 한 번씩 정리하고, stop 은 정리를 멈춘다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      findActiveByProviderMock.mockResolvedValueOnce([
        { id: 3, name: "antigravity/local", credentials: { authSource: "system-keychain" }, quota_threshold: null, weight: 1 },
        { id: 4, name: "antigravity/acc4", credentials: { authSource: "agy-home", slot: SLOT_A }, quota_threshold: null, weight: 1 },
      ]);
      const d = new AntigravityDispatcher();
      await d.start();
      // 같은 HOME 을 가리키는 행이 둘이어도 한 번만 정리한다.
      d.onTokenUpserted(slotAccount(5, SLOT_A));
      expect(housekeepMock).not.toHaveBeenCalled();

      vi.advanceTimersByTime(60_000);
      // 호스트 로그인 행은 정리 모듈이 건너뛴다(agy-housekeeping.test.ts).
      expect(housekeepMock.mock.calls).toEqual([
        [{ authSource: "system-keychain" }],
        [{ authSource: "agy-home", slot: SLOT_A }],
      ]);

      vi.advanceTimersByTime(30 * 60_000);
      expect(housekeepMock).toHaveBeenCalledTimes(4);

      await d.stop();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(30 * 60_000);
      expect(housekeepMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("생성 중 미인증도 reauth_required 를 기록하고 그대로 전파한다", async () => {
    const d = ready();
    runAgyAcpTurnMock.mockRejectedValueOnce(new AntigravityAuthRequiredError());
    await expect(d.generate(baseReq())).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
    expect(deactivateMock).toHaveBeenCalledTimes(1);
  });

  it("quota 소진 결과는 캐시를 비우고 바로 다시 프로브하며 quota 오류로 바꾼다", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenUpserted({ ...registration, quotaThreshold: 80 });
    await flush();
    peekQuotaMock.mockReturnValue(okQuota(10));
    runAgyAcpTurnMock.mockResolvedValueOnce(
      sessionResult({ isError: true, quotaExhausted: true, status: "ERROR", errorMessage: "weekly quota exceeded" }),
    );
    await expect(d.generate(baseReq())).rejects.toThrow(
      "quota exhausted (antigravity/local): weekly quota exceeded",
    );
    expect(invalidateQuotaMock).toHaveBeenCalledWith("/home/qgrid");
    expect(refreshQuotaMock).toHaveBeenCalledTimes(2);
  });

  it("비성공 status 는 status 와 오류 문구를 드러내며 실패한다", async () => {
    const d = ready();
    runAgyAcpTurnMock.mockResolvedValueOnce(
      sessionResult({ isError: true, status: "ERROR", errorMessage: "timeout waiting for response" }),
    );
    await expect(d.generate(baseReq())).rejects.toThrow(
      "antigravity error (antigravity/local) [ERROR]: timeout waiting for response",
    );
    runAgyAcpTurnMock.mockResolvedValueOnce(sessionResult({ isError: true, status: "CANCELED", text: "" }));
    await expect(d.generate(baseReq())).rejects.toThrow("[CANCELED]: empty response");
  });

  it("이미지 생성은 명시적으로 거부한다", async () => {
    await expect(ready().generate(baseReq({ imageGeneration: true }))).rejects.toThrow(
      "image generation is not supported on the antigravity route",
    );
  });

  it("generateStream: 델타·threadId·complete 를 전달하고 오류는 onError 로 보낸다", async () => {
    const d = ready();
    runAgyAcpTurnMock.mockImplementationOnce(async (_req, onDelta: (t: string) => void) => {
      onDelta("po");
      onDelta("ng");
      return sessionResult();
    });
    const deltas: string[] = [];
    const onComplete = vi.fn();
    const onThreadId = vi.fn();
    await d.generateStream(baseReq(), {
      onDelta: (t) => deltas.push(t),
      onComplete,
      onThreadId,
      onError: vi.fn(),
    });
    expect(deltas).toEqual(["po", "ng"]);
    expect(onThreadId).toHaveBeenCalledWith("conv-1");
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ text: "pong" }));

    const onError = vi.fn();
    runAgyAcpTurnMock.mockRejectedValueOnce(new Error("boom"));
    await d.generateStream(baseReq(), { onDelta: vi.fn(), onComplete: vi.fn(), onError });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }));
  });

  it("start(): DB 의 active antigravity 행을 등록으로 적재하고 잔여 agent 디렉토리를 정리한다", async () => {
    findActiveByProviderMock.mockResolvedValueOnce([
      {
        id: 3,
        name: "antigravity/local",
        credentials: { authSource: "system-keychain" },
        quota_threshold: 80,
        weight: 1,
      },
    ]);
    const d = new AntigravityDispatcher();
    await d.start();
    expect(findActiveByProviderMock).toHaveBeenCalledWith("A", "antigravity");
    expect(sweepMock).toHaveBeenCalledTimes(1);
    expect(d.tokenCount).toBe(1);
    // 부팅을 막지 않고 백그라운드로 CLI·quota 를 확인한다.
    await flush();
    expect(checkAgyCliMock).toHaveBeenCalledWith({ home: "/home/qgrid" });
    expect(refreshQuotaMock).toHaveBeenCalledWith("/home/qgrid");
    await d.stop();
  });

  it("start()·계정 추가는 HOME 마다 상주 프로세스를 한 번씩 미리 띄운다(진행 중이면 다시 띄우지 않는다)", async () => {
    findActiveByProviderMock.mockResolvedValueOnce([
      { id: 4, name: "antigravity/acc4", credentials: { authSource: "agy-home", slot: SLOT_A }, quota_threshold: null, weight: 1 },
    ]);
    let finishWarm = () => {};
    warmMock.mockImplementationOnce(() => new Promise<void>((resolve) => (finishWarm = resolve)));
    const d = new AntigravityDispatcher();
    await d.start();
    expect(warmMock).toHaveBeenCalledWith(`${HOME_BASE}/${SLOT_A}`);

    // 같은 HOME 이 아직 데워지는 중이면 재upsert 는 아무것도 하지 않는다.
    d.onTokenUpserted(slotAccount(4, SLOT_A, { weight: 2 }));
    d.onTokenUpserted(slotAccount(5, SLOT_B));
    expect(warmMock.mock.calls.map((call) => call[0])).toEqual([
      `${HOME_BASE}/${SLOT_A}`,
      `${HOME_BASE}/${SLOT_B}`,
    ]);

    finishWarm();
    await flush();
    d.onTokenUpserted(slotAccount(4, SLOT_A));
    expect(warmMock).toHaveBeenCalledTimes(3);
  });

  it("미리 띄우다 미인증이면 reauth_required 를 기록하고, 다른 실패는 삼킨다", async () => {
    warmMock.mockRejectedValueOnce(new AntigravityAuthRequiredError());
    const d = new AntigravityDispatcher();
    d.onTokenUpserted(slotAccount(4, SLOT_A));
    await flush();
    expect(deactivateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 4, name: "antigravity/acc4" }),
      "antigravity:auth_required",
    );

    warmMock.mockRejectedValueOnce(new Error("agy acp exited (code 1)"));
    d.onTokenUpserted(slotAccount(5, SLOT_B));
    await flush();
    expect(deactivateMock).toHaveBeenCalledTimes(1);
  });

  it("replaceTokens: 목록에 없는 계정은 빼고 나머지는 갱신하며 바뀐 게 없는 계정은 재확인하지 않는다", async () => {
    const d = ready();
    d.replaceTokens([slotAccount(4, SLOT_A, { quotaThreshold: 80 }), slotAccount(5, SLOT_B)]);
    await flush();
    expect(d.tokenCount).toBe(2);

    const cliBefore = checkAgyCliMock.mock.calls.length;
    const quotaBefore = refreshQuotaMock.mock.calls.length;
    const warmBefore = warmMock.mock.calls.length;
    d.replaceTokens([slotAccount(4, SLOT_A, { quotaThreshold: 80 }), slotAccount(5, SLOT_B)]);
    await flush();
    expect(checkAgyCliMock.mock.calls.length).toBe(cliBefore);
    expect(refreshQuotaMock.mock.calls.length).toBe(quotaBefore);
    expect(warmMock.mock.calls.length).toBe(warmBefore);

    d.replaceTokens([]);
    expect(d.tokenCount).toBe(0);
  });

  it("다계정 60초 주기 갱신은 동시에 프로브하지 않고 분산한다", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });

    try {
      findActiveByProviderMock.mockResolvedValueOnce([
        { id: 4, name: "antigravity/acc4", credentials: { authSource: "agy-home", slot: SLOT_A }, quota_threshold: 80, weight: 1 },
        { id: 5, name: "antigravity/acc5", credentials: { authSource: "agy-home", slot: SLOT_B }, quota_threshold: 80, weight: 1 },
      ]);
      const d = new AntigravityDispatcher();
      await d.start();
      await flush();
      expect(refreshQuotaMock).toHaveBeenCalledTimes(2);
      refreshQuotaMock.mockClear();

      vi.advanceTimersByTime(60_000);
      await flush();
      expect(refreshQuotaMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(15_000);
      await flush();
      expect(refreshQuotaMock).toHaveBeenCalledTimes(2);

      await d.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("계정 슬롯 행은 그 HOME 으로 spawn 하고 가중치대로 번갈아 고른다", async () => {
    const d = new AntigravityDispatcher();
    d.replaceTokens([slotAccount(4, SLOT_A, { weight: 2 }), slotAccount(5, SLOT_B)]);
    const picked: string[] = [];

    for (let i = 0; i < 3; i++) picked.push((await d.generate(baseReq())).tokenName);

    expect(picked.sort()).toEqual(["antigravity/acc4", "antigravity/acc4", "antigravity/acc5"]);
    const homes = runAgyAcpTurnMock.mock.calls.map((call) => call[0].home);
    expect(new Set(homes)).toEqual(new Set([`${HOME_BASE}/${SLOT_A}`, `${HOME_BASE}/${SLOT_B}`]));
    // settings.json 게이트가 계정 HOME 마다 다르므로 CLI 확인도 HOME 별로 한다.
    expect(checkAgyCliMock).toHaveBeenCalledWith({ home: `${HOME_BASE}/${SLOT_A}` });
    expect(checkAgyCliMock).toHaveBeenCalledWith({ home: `${HOME_BASE}/${SLOT_B}` });
  });

  it("회송된 좌표의 세션이 남아 있고 게이트를 통과하면 weighted 선택을 건너뛰고 그 계정에 이어 쓴다", async () => {
    const d = new AntigravityDispatcher();
    d.replaceTokens([slotAccount(4, SLOT_A), slotAccount(5, SLOT_B, { weight: 100 })]);
    acpIsPinnedMock.mockImplementation((home: string, sessionId: string) => home.endsWith(SLOT_A) && sessionId === "sess-a");
    runAgyAcpTurnMock.mockResolvedValue(sessionResult({ conversationId: "sess-a", sessionTurns: 3 }));
    const sessionPin = { coord: { workerId: 4, threadId: "sess-a", epoch: 2 }, keep: true, inputInHistory: true };

    for (let i = 0; i < 3; i++) {
      await expect(d.generate(baseReq({ sessionPin }))).resolves.toMatchObject({
        tokenName: "antigravity/acc4",
        threadCoord: { workerId: 4, threadId: "sess-a", epoch: 3 },
      });
    }

    expect(runAgyAcpTurnMock.mock.calls[0]?.[0]).toMatchObject({
      home: `${HOME_BASE}/${SLOT_A}`,
      pin: { resumeSessionId: "sess-a", keep: true, inputInHistory: true },
    });
  });

  it("좌표 계정이 게이트에 막히거나 세션이 없거나 다른 계정을 지정하면 일반 선택에 새 세션으로 보낸다", async () => {
    const d = new AntigravityDispatcher();
    d.replaceTokens([slotAccount(4, SLOT_A, { quotaThreshold: 80 }), slotAccount(5, SLOT_B)]);
    acpIsPinnedMock.mockReturnValue(true);
    const sessionPin = { coord: { workerId: 4, threadId: "sess-a", epoch: 1 }, keep: true, inputInHistory: false };

    peekQuotaMock.mockImplementation((home: string) => (home.endsWith(SLOT_A) ? okQuota(95) : okQuota(10)));
    await expect(d.generate(baseReq({ sessionPin }))).resolves.toMatchObject({ tokenName: "antigravity/acc5" });
    expect(runAgyAcpTurnMock.mock.calls.at(-1)?.[0].pin).toEqual({ resumeSessionId: undefined, keep: true, inputInHistory: false });

    peekQuotaMock.mockReturnValue(okQuota(10));
    await expect(d.generate(baseReq({ sessionPin, preferredTokenId: 5 }))).resolves.toMatchObject({ tokenName: "antigravity/acc5" });

    // 세션이 사라진(만료·재시작) 좌표는 계정을 붙들지 않는다.
    acpIsPinnedMock.mockReturnValue(false);
    const picked = new Set<string>();

    for (let i = 0; i < 4; i++) picked.add((await d.generate(baseReq({ sessionPin }))).tokenName);

    expect(picked).toEqual(new Set(["antigravity/acc4", "antigravity/acc5"]));
  });

  it("임계치를 넘은 계정은 빼고 나머지로 보낸다", async () => {
    const d = new AntigravityDispatcher();
    d.replaceTokens([
      slotAccount(4, SLOT_A, { quotaThreshold: 80 }),
      slotAccount(5, SLOT_B, { quotaThreshold: 80 }),
    ]);
    peekQuotaMock.mockImplementation((home: string) =>
      home.endsWith(SLOT_A) ? okQuota(95) : okQuota(10),
    );
    await expect(d.generate(baseReq())).resolves.toMatchObject({ tokenName: "antigravity/acc5" });

    peekQuotaMock.mockImplementation(() => okQuota(90));
    await expect(d.generate(baseReq())).rejects.toThrow(
      "All antigravity tokens exceeded quota threshold: antigravity/acc4 (threshold 80%), antigravity/acc5 (threshold 80%)",
    );
  });

  it("슬롯 기준 디렉토리가 없으면 슬롯 행은 풀에 넣지 않는다", () => {
    vi.stubEnv("QGRID_ANTIGRAVITY_HOME_DIR", "");
    const d = new AntigravityDispatcher();
    d.replaceTokens([registration, slotAccount(4, SLOT_A)]);
    expect(d.tokenCount).toBe(1);
  });

  it("refreshStatus 는 서버 HOME 기준 CLI 상태를 채운다", async () => {
    const status = await ready().refreshStatus();
    expect(status).toEqual({ cli: { kind: "ok", version: "1.5.22", settingsWarnings: [] } });
  });

  it("마지막 계정이 빠지면 그 HOME 의 상주 프로세스를 내리고, stop 은 모두 내린다", async () => {
    const d = new AntigravityDispatcher();
    d.replaceTokens([slotAccount(4, SLOT_A), slotAccount(5, SLOT_B)]);
    d.onTokenRemoved(4);
    expect(acpReleaseMock).toHaveBeenCalledWith(`${HOME_BASE}/${SLOT_A}`);
    expect(imageReleaseMock).toHaveBeenCalledWith(`${HOME_BASE}/${SLOT_A}`);
    await d.stop();
    expect(acpReleaseAllMock).toHaveBeenCalled();
    expect(imageReleaseAllMock).toHaveBeenCalled();
  });

  it("generateImage: 고른 계정의 HOME 으로 이미지 턴을 돌리고, quota 오류는 스냅샷을 버리며 다른 실패에는 계정 이름을 붙인다", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenUpserted({ ...registration, quotaThreshold: 80 });
    await flush();
    const image = { bytes: new Uint8Array([1]), mediaType: "image/png", usage: {}, durationMs: 9 };
    runAgyImageTurnMock.mockReset().mockResolvedValueOnce(image);
    const request = { prompt: "an apple", aspectRatio: "1:1" as const, referenceImages: [], timeoutMs: 1_000 };

    await expect(d.generateImage(request)).resolves.toEqual({ result: image, tokenId: 3, tokenName: "antigravity/local" });
    expect(runAgyImageTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({ ...request, home: "/home/qgrid" }),
      expect.objectContaining({ assertActive: expect.any(Function) }),
    );

    runAgyImageTurnMock.mockRejectedValueOnce(new AgyImageTurnErrorMock("RESOURCE_EXHAUSTED", true));
    await expect(d.generateImage(request)).rejects.toThrow("quota exhausted (antigravity/local): RESOURCE_EXHAUSTED");
    expect(invalidateQuotaMock).toHaveBeenCalledWith("/home/qgrid");

    runAgyImageTurnMock.mockRejectedValueOnce(new AgyImageTurnErrorMock("agy did not call generate_image"));
    await expect(d.generateImage(request)).rejects.toThrow(
      "antigravity image error (antigravity/local): agy did not call generate_image",
    );
  });
});
