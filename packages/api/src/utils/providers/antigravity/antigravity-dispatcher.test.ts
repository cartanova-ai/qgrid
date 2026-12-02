import { beforeEach, describe, expect, it, vi } from "vitest";

import { QuotaThresholdExceededError } from "../../../application/qgrid/qgrid.types";
import { UnsupportedAntigravityEffortError } from "../common/effort";
import { type GenerateRequest } from "../common/provider-dispatcher";
import { AgyCliUnavailableError, AntigravityAuthRequiredError } from "./agy-cli";
import { AntigravityDispatcher } from "./antigravity-dispatcher";

const {
  runAgySessionMock,
  sweepMock,
  checkAgyCliMock,
  readQuotaMock,
  invalidateQuotaMock,
  deactivateMock,
  findActiveByProviderMock,
  findByProviderAndNameMock,
} = vi.hoisted(() => {
  // isolate:false 공유 레지스트리 방어(qgrid.frame.test.ts 와 동일): 같은 fork 에서 앞선 파일이
  // agy-cli/agy-session/quota 실모듈을 캐시해 두면 아래 vi.mock 이 조용히 무시돼 실제 `agy --version`
  // 이 실행된다. import 전에 레지스트리를 비워 이 파일은 항상 mock 그래프로 시작한다.
  vi.resetModules();
  return {
    runAgySessionMock: vi.fn(),
    sweepMock: vi.fn(() => []),
    checkAgyCliMock: vi.fn(),
    readQuotaMock: vi.fn(),
    invalidateQuotaMock: vi.fn(),
    deactivateMock: vi.fn(async () => true),
    findActiveByProviderMock: vi.fn(),
    findByProviderAndNameMock: vi.fn(),
  };
});

vi.mock("@logtape/logtape", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("./agy-session", async (importActual) => {
  const actual = await importActual<typeof import("./agy-session")>();
  return { ...actual, runAgySession: runAgySessionMock, sweepStaleAgentDirs: sweepMock };
});
vi.mock("./agy-cli", async (importActual) => {
  const actual = await importActual<typeof import("./agy-cli")>();
  return { ...actual, checkAgyCli: checkAgyCliMock };
});
vi.mock("./antigravity-quota", () => ({
  readAntigravityQuota: readQuotaMock,
  invalidateAntigravityQuota: invalidateQuotaMock,
}));
vi.mock("../../../application/qgrid/token-death", () => ({
  deactivateAuthDeadToken: deactivateMock,
}));
vi.mock("../../../application/token/token.model", () => ({
  TokenModel: {
    findActiveByProvider: findActiveByProviderMock,
    findByProviderAndName: findByProviderAndNameMock,
  },
}));

const flush = () => new Promise((r) => setImmediate(r));

const registration = {
  id: 3,
  name: "antigravity/local",
  credentials: { authSource: "system-keychain" as const },
  quotaThreshold: null,
};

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
    numTurns: 1,
    status: "SUCCESS",
    isError: false,
    quotaExhausted: false,
    conversationId: "conv-1",
    agentName: "qgrid-abc",
    workerId: 3,
    ttftMs: 812,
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
  d.onTokenAdded(registration);
  return d;
}

describe("AntigravityDispatcher", () => {
  beforeEach(() => {
    runAgySessionMock.mockReset().mockResolvedValue(sessionResult());
    checkAgyCliMock.mockReset().mockResolvedValue({ kind: "ok", version: "1.1.23", settingsWarnings: [] });
    readQuotaMock.mockReset();
    invalidateQuotaMock.mockReset();
    deactivateMock.mockClear();
    findActiveByProviderMock.mockReset().mockResolvedValue([]);
    findByProviderAndNameMock.mockReset().mockResolvedValue(undefined);
    sweepMock.mockClear();
  });

  it("등록이 없으면 구분된 오류로 실패한다(spawn 없음)", async () => {
    const d = new AntigravityDispatcher();
    await expect(d.generate(baseReq())).rejects.toThrow(/No antigravity registration/);
    expect(runAgySessionMock).not.toHaveBeenCalled();
  });

  it("행은 있지만 inactive 면 '등록 없음' 과 다른 오류다", async () => {
    const d = ready();
    d.onTokenDeactivated(3);
    await expect(d.generate(baseReq())).rejects.toThrow(/antigravity\/local is inactive/);
    d.onTokenRemoved(3);
    await expect(d.generate(baseReq())).rejects.toThrow(/No antigravity registration/);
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
    expect(runAgySessionMock).not.toHaveBeenCalled();
  });

  it("effort 는 low/medium/high/xhigh 만 받고 나머지는 다른 값으로 뭉개지 않고 거부한다", async () => {
    const d = ready();
    for (const effort of ["minimal", "max", "ultra"]) {
      const error = await d.generate(baseReq({ effort })).catch((e) => e);
      expect(error).toBeInstanceOf(UnsupportedAntigravityEffortError);
    }
    expect(runAgySessionMock).not.toHaveBeenCalled();

    await d.generate(baseReq({ effort: "high" }));
    expect(runAgySessionMock.mock.calls[0]?.[0]).toMatchObject({ effort: "high", model: "gemini-4-hydrogen" });
    await d.generate(baseReq());
    expect(runAgySessionMock.mock.calls[1]?.[0]).toMatchObject({ effort: "low" });
  });

  it("전역 settings.json 이 unsafe 면(useG1Credits/toolPermission) spawn 전에 fail-closed", async () => {
    const d = ready();
    checkAgyCliMock.mockResolvedValueOnce({
      kind: "unsafe_settings",
      version: "1.1.26",
      reasons: ["useG1Credits is true"],
    });
    const error = await d.generate(baseReq()).catch((e) => e);
    expect(error).toBeInstanceOf(AgyCliUnavailableError);
    expect(error.kind).toBe("unsafe_settings");
    expect(error.message).toMatch(/settings\.json is unsafe for qgrid: useG1Credits is true/);
    expect(runAgySessionMock).not.toHaveBeenCalled();
  });

  it("CLI 없음/구버전은 각각 설치·업데이트 안내와 함께 실패한다", async () => {
    const d = ready();
    checkAgyCliMock.mockResolvedValueOnce({ kind: "missing", reason: "not found" });
    const missing = await d.generate(baseReq()).catch((e) => e);
    expect(missing).toBeInstanceOf(AgyCliUnavailableError);
    expect(missing.message).toMatch(/agy CLI not found/);

    const d2 = ready();
    checkAgyCliMock.mockResolvedValueOnce({ kind: "outdated", version: "1.0.3", minVersion: "1.1.23" });
    const outdated = await d2.generate(baseReq()).catch((e) => e);
    expect(outdated.message).toMatch(/1\.0\.3 is older than the minimum supported 1\.1\.23; run `agy update`/);
    expect(runAgySessionMock).not.toHaveBeenCalled();
  });

  it("CLI 확인 결과는 60초 캐시한다", async () => {
    const d = ready();
    await d.generate(baseReq());
    await d.generate(baseReq());
    expect(checkAgyCliMock).toHaveBeenCalledTimes(1);
  });

  it("happy: session 결과를 GenerateResult 로 매핑한다(요청 base slug 그대로, threadCoord 진단용)", async () => {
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
      threadCoord: { workerId: 3, threadId: "conv-1", epoch: 0 },
    });
    const call = runAgySessionMock.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      tokenId: 3,
      model: "gemini-4-hydrogen",
      effort: "low",
      system: "you are helpful",
      timeoutMs: 10_000,
    });
    expect(call.coldHistory).toHaveLength(1);
    expect(call.input).toEqual([{ type: "text", text: "hi", text_elements: [] }]);
  });

  it("timeoutMs 미지정 시 240초 기본값", async () => {
    await ready().generate(baseReq());
    expect(runAgySessionMock.mock.calls[0]?.[0].timeoutMs).toBe(240_000);
  });

  it("quota 임계치가 없으면 /usage 를 조회하지 않는다", async () => {
    await ready().generate(baseReq());
    expect(readQuotaMock).not.toHaveBeenCalled();
  });

  it("임계치 이상이면 QuotaThresholdExceededError, 미만이면 진행", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenAdded({ ...registration, quotaThreshold: 80 });
    readQuotaMock.mockResolvedValueOnce({ kind: "ok", utilizationPct: 80, resetsAt: null, cacheAgeMs: 0 });
    const error = await d.generate(baseReq()).catch((e) => e);
    expect(error).toBeInstanceOf(QuotaThresholdExceededError);
    expect(error.message).toBe(
      "All antigravity tokens exceeded quota threshold: antigravity/local (threshold 80%)",
    );
    expect(runAgySessionMock).not.toHaveBeenCalled();

    readQuotaMock.mockResolvedValueOnce({ kind: "ok", utilizationPct: 79.9, resetsAt: null, cacheAgeMs: 0 });
    await expect(d.generate(baseReq())).resolves.toMatchObject({ text: "pong" });
  });

  it("quota 조회 실패는 fail-open, 미인증은 fail-closed + reauth_required 기록", async () => {
    const d = new AntigravityDispatcher();
    d.onTokenAdded({ ...registration, quotaThreshold: 80 });
    readQuotaMock.mockResolvedValueOnce({ kind: "lookup_failed", reason: "network" });
    await expect(d.generate(baseReq())).resolves.toMatchObject({ text: "pong" });

    readQuotaMock.mockResolvedValueOnce({ kind: "auth_required", reason: "agy is not signed in" });
    const error = await d.generate(baseReq()).catch((e) => e);
    expect(error).toBeInstanceOf(AntigravityAuthRequiredError);
    expect(deactivateMock).toHaveBeenCalledWith(
      { id: 3, name: "antigravity/local", provider: "antigravity", credentials: registration.credentials },
      "antigravity:auth_required",
    );
    expect(runAgySessionMock).toHaveBeenCalledTimes(1);
  });

  it("생성 중 미인증도 reauth_required 를 기록하고 그대로 전파한다", async () => {
    const d = ready();
    runAgySessionMock.mockRejectedValueOnce(new AntigravityAuthRequiredError());
    await expect(d.generate(baseReq())).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
    expect(deactivateMock).toHaveBeenCalledTimes(1);
  });

  it("quota 소진 결과는 캐시를 비우고 quota 오류로 바꾼다", async () => {
    const d = ready();
    runAgySessionMock.mockResolvedValueOnce(
      sessionResult({ isError: true, quotaExhausted: true, status: "ERROR", errorMessage: "weekly quota exceeded" }),
    );
    await expect(d.generate(baseReq())).rejects.toThrow(
      "quota exhausted (antigravity/local): weekly quota exceeded",
    );
    expect(invalidateQuotaMock).toHaveBeenCalledTimes(1);
  });

  it("비성공 status 는 status 와 오류 문구를 드러내며 실패한다", async () => {
    const d = ready();
    runAgySessionMock.mockResolvedValueOnce(
      sessionResult({ isError: true, status: "ERROR", errorMessage: "timeout waiting for response" }),
    );
    await expect(d.generate(baseReq())).rejects.toThrow(
      "antigravity error (antigravity/local) [ERROR]: timeout waiting for response",
    );
    runAgySessionMock.mockResolvedValueOnce(sessionResult({ isError: true, status: "CANCELED", text: "" }));
    await expect(d.generate(baseReq())).rejects.toThrow("[CANCELED]: empty response");
  });

  it("이미지 생성은 명시적으로 거부한다", async () => {
    await expect(ready().generate(baseReq({ imageGeneration: true }))).rejects.toThrow(
      "image generation is not supported on the antigravity route",
    );
  });

  it("generateStream: 델타·threadId·complete 를 전달하고 오류는 onError 로 보낸다", async () => {
    const d = ready();
    runAgySessionMock.mockImplementationOnce(async (_req, onDelta: (t: string) => void) => {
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
    runAgySessionMock.mockRejectedValueOnce(new Error("boom"));
    await d.generateStream(baseReq(), { onDelta: vi.fn(), onComplete: vi.fn(), onError });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }));
  });

  it("inFlight 는 실행 중에만 증가한다", async () => {
    const d = ready();
    let observed = -1;
    runAgySessionMock.mockImplementationOnce(async () => {
      observed = d.inFlight;
      return sessionResult();
    });
    await d.generate(baseReq());
    expect(observed).toBe(1);
    expect(d.inFlight).toBe(0);
  });

  it("start(): DB 의 active antigravity 행을 등록으로 적재하고 잔여 agent 디렉토리를 정리한다", async () => {
    findActiveByProviderMock.mockResolvedValueOnce([
      {
        id: 3,
        name: "antigravity/local",
        credentials: { authSource: "system-keychain" },
        quota_threshold: 80,
      },
    ]);
    readQuotaMock.mockResolvedValueOnce({ kind: "ok", utilizationPct: 1, resetsAt: null, cacheAgeMs: 0 });
    const d = new AntigravityDispatcher();
    await d.start();
    expect(findActiveByProviderMock).toHaveBeenCalledWith("A", "antigravity");
    expect(sweepMock).toHaveBeenCalledTimes(1);
    expect(d.tokenCount).toBe(1);
    expect(d.tokenNames).toEqual(["antigravity/local"]);
    expect(d.status().registration).toEqual({ id: 3, name: "antigravity/local", quotaThreshold: 80 });
    // 등록이 있으면 백그라운드로 CLI + 로그인(/usage) 확인을 돌린다.
    await flush();
    expect(checkAgyCliMock).toHaveBeenCalledTimes(1);
    expect(readQuotaMock).toHaveBeenCalledTimes(1);
  });

  it("start(): 고정 행이 inactive 로만 있으면 '비활성' 으로 구분하고 로그인 프로브는 돈다", async () => {
    findByProviderAndNameMock.mockResolvedValueOnce({ id: 3, name: "antigravity/local", active: false });
    readQuotaMock.mockResolvedValueOnce({ kind: "ok", utilizationPct: 1, resetsAt: null, cacheAgeMs: 0 });
    const d = new AntigravityDispatcher();
    await d.start();
    expect(findByProviderAndNameMock).toHaveBeenCalledWith("A", "antigravity", "antigravity/local");
    expect(d.status().inactiveRegistrationId).toBe(3);
    await expect(d.generate(baseReq())).rejects.toThrow(/antigravity\/local is inactive/);
    await flush();
    expect(readQuotaMock).toHaveBeenCalledTimes(1);
  });

  it("start(): 행이 전혀 없으면 CLI 확인만 하고 /usage 로그인 프로브는 돌리지 않는다", async () => {
    const d = new AntigravityDispatcher();
    await d.start();
    await flush();
    expect(d.status().inactiveRegistrationId).toBeNull();
    expect(checkAgyCliMock).toHaveBeenCalledTimes(1);
    expect(readQuotaMock).not.toHaveBeenCalled();
    expect(d.status().cli).toEqual({ kind: "ok", version: "1.1.23", settingsWarnings: [] });
    await expect(d.generate(baseReq())).rejects.toThrow(/No antigravity registration/);
  });

  it("replaceTokens: 빈 목록이면 등록을 비우고, active 행이 둘 이상이거나 이름이 다르면 fail-closed", async () => {
    const d = ready();
    d.replaceTokens([]);
    expect(d.tokenCount).toBe(0);

    d.replaceTokens([{ ...registration, id: 9, name: "antigravity/other" }, { ...registration, id: 3 }]);
    expect(d.status().registration).toBeNull();
    expect(d.status().invalidReason).toMatch(/2 active antigravity rows \(antigravity\/other, antigravity\/local\)/);
    await expect(d.generate(baseReq())).rejects.toThrow(/antigravity registration is invalid: 2 active antigravity rows/);
    expect(runAgySessionMock).not.toHaveBeenCalled();

    d.replaceTokens([{ ...registration, id: 9, name: "antigravity/other" }]);
    expect(d.status().invalidReason).toMatch(/"antigravity\/other" is not the fixed antigravity\/local name/);

    // 정상 목록으로 돌아오면 불변식 위반이 풀린다.
    d.replaceTokens([registration]);
    expect(d.status().invalidReason).toBeNull();
    expect(d.status().registration?.id).toBe(3);
  });

  it("onTokenAdded/onTokenUpdated: 고정 이름이 아닌 행은 등록하지 않고 fail-closed", async () => {
    const d = ready();
    d.onTokenUpdated({ ...registration, name: "antigravity/renamed" });
    expect(d.status().registration).toBeNull();
    await expect(d.generate(baseReq())).rejects.toThrow(/is not the fixed antigravity\/local name/);
    d.onTokenAdded(registration);
    expect(d.status().invalidReason).toBeNull();
    await expect(d.generate(baseReq())).resolves.toMatchObject({ text: "pong" });
  });

  it("refreshStatus 는 CLI 와 quota 상태를 채운다", async () => {
    const d = ready();
    readQuotaMock.mockResolvedValueOnce({ kind: "ok", utilizationPct: 12.5, resetsAt: "2026-09-08T08:58:43Z", cacheAgeMs: 0 });
    const status = await d.refreshStatus();
    expect(status.cli).toEqual({ kind: "ok", version: "1.1.23", settingsWarnings: [] });
    expect(status.quota).toMatchObject({ kind: "ok", utilizationPct: 12.5 });
    expect(status.inFlight).toBe(0);
    expect(status.invalidReason).toBeNull();
  });
});
