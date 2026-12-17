/**
 * AntigravityDispatcher
 *
 * 계정마다 `agy` 로그인 HOME 이 따로 있고(antigravity-home.ts), quota 임계치를 통과한 계정 중에서
 * smooth weighted round-robin 으로 고른다. 호출자가 회송한 좌표의 세션이 그 계정에 남아 있으면 weighted
 * 선택을 건너뛰고 그 계정으로 보내 세션을 이어 쓰게 한다.
 *
 * - `/usage` 프로브가 인증 확인을 겸해 미인증 계정은 행에 reauth_required 를 기록하고, 행이 꺼지면 풀에서
 *   빠진다.
 * - CLI 가 계정 식별자를 노출하지 않아 계정 HOME 에 실제로 어느 계정이 로그인했는지는 검증할 수 없다.
 */
import { getLogger } from "@logtape/logtape";

import { QuotaThresholdExceededError } from "../../../application/qgrid/qgrid.types";
import { deactivateAuthDeadToken } from "../../../application/qgrid/token-death";
import { TokenModel } from "../../../application/token/token.model";
import { AntigravityCredentials } from "../../../application/token/token.types";
import {
  DEFAULT_CLI_SPAWN_TIMEOUT_MS,
  type GenerateRequest,
  type GenerateResult,
  type GenerateStreamCallbacks,
  type MediaDispatchResult,
  type MediaTokenSelection,
  type ProviderDispatcher,
} from "../common/provider-dispatcher";
import { SmoothWeightedRoundRobin } from "../common/smooth-weighted-round-robin";
import { agyAcpPool, runAgyAcpTurn, warmAgyAcp } from "./agy-acp";
import { AntigravityModelUnavailableError, sweepStaleAgentDirs } from "./agy-agent";
import {
  type AgyCliCheck,
  agyCliCheckToError,
  AntigravityAuthRequiredError,
  checkAgyCli,
} from "./agy-cli";
import { housekeepAgyAccount } from "./agy-housekeeping";
import {
  type AgyImageRequest,
  type AgyImageResult,
  AgyImageTurnError,
  agyImagePool,
  drainPendingImageCleanups,
  runAgyImageTurn,
} from "./agy-image";
import {
  ANTIGRAVITY_IMAGE_MODEL,
  ANTIGRAVITY_PROVIDER,
  AntigravityRequestError,
  assertSupportedAntigravityModel,
  resolveAntigravityEffort,
} from "./antigravity-constants";
import { resolveAntigravityHome } from "./antigravity-home";
import {
  invalidateAntigravityQuota,
  peekAntigravityQuota,
  refreshAntigravityQuota,
} from "./antigravity-quota";

const logger = getLogger(["qgrid", "antigravity-dispatcher"]);

// 계정별 CLI 확인(`agy --version`·settings.json)과 quota 스냅샷의 갱신 간격. 바이너리 교체·설정 변경은
// 드물어 60초면 충분하고, quota 는 다른 provider 와 같은 60초 창이다. 대시보드 status 카드의 서버 HOME
// CLI 확인도 같은 간격으로 캐시한다.
const REFRESH_INTERVAL_MS = 60_000;

const REFRESH_STAGGER_WINDOW_MS = Math.floor(REFRESH_INTERVAL_MS / 2);

// 계정 HOME 의 agy 대화 기록·로그 정리(agy-housekeeping.ts) 간격. 첫 정리는 부팅 warm-up 뒤로 미룬다.
const HOUSEKEEPING_INTERVAL_MS = 30 * 60_000;
const HOUSEKEEPING_FIRST_DELAY_MS = 60_000;

export interface AntigravityRegistration {
  id: number;
  name: string;
  credentials: AntigravityCredentials;
  quotaThreshold: number | null;
  weight: number;
}

interface PooledAccount extends AntigravityRegistration {
  home: string;
}

export interface AntigravityDispatcherStatus {
  /** 서버 프로세스 HOME 기준 CLI 확인. 계정별 settings 문제는 해당 계정 요청에서 드러난다. */
  cli: AgyCliCheck | null;
}

export class AntigravityDispatcher implements ProviderDispatcher {
  private readonly pool = new Map<number, PooledAccount>();
  private readonly weightedSelector = new SmoothWeightedRoundRobin();
  private readonly cliChecks = new Map<string, { result: AgyCliCheck; checkedAt: number }>();
  private readonly cliCheckRuns = new Map<string, Promise<AgyCliCheck>>();
  private readonly warming = new Set<string>();
  private readonly refreshStaggerTimers = new Set<NodeJS.Timeout>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private housekeepingTimer: NodeJS.Timeout | null = null;

  async start(): Promise<void> {
    const swept = sweepStaleAgentDirs();

    if (swept.length > 0) logger.info(`removed ${swept.length} stale qgrid agent definition(s)`);

    // 서버 재시작 시 NOTIFY 가 오지 않으므로 DB 에서 self-bootstrap 한다(다른 dispatcher 와 동일).
    const rows = await TokenModel.findActiveByProvider("A", ANTIGRAVITY_PROVIDER);
    this.replaceTokens(
      rows.flatMap((row) => {
        const credentials = AntigravityCredentials.safeParse(row.credentials);

        if (!credentials.success) {
          logger.warn(`skipping token ${row.name}: credentials are not Antigravity`);

          return [];
        }

        return [
          {
            id: row.id,
            name: row.name,
            credentials: credentials.data,
            quotaThreshold: row.quota_threshold,
            weight: row.weight,
          },
        ];
      }),
    );

    // 부팅을 막지 않도록 CLI 확인은 백그라운드로 돌리고 결과만 status 에 남긴다.
    void this.refreshStatus().then((status) => {
      if (status.cli && status.cli.kind !== "ok") {
        logger.warn(`agy CLI unavailable: ${agyCliCheckToError(status.cli)?.message}`);
      } else if (status.cli && status.cli.settingsWarnings.length > 0) {
        logger.warn(`agy settings: ${status.cli.settingsWarnings.join("; ")}`);
      }
    });

    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.clearRefreshStaggerTimers();
    this.refreshTimer = setInterval(() => {
      this.schedulePeriodicRefreshes();
    }, REFRESH_INTERVAL_MS);
    this.refreshTimer.unref();
    this.scheduleHousekeeping(HOUSEKEEPING_FIRST_DELAY_MS);
    logger.info(`antigravity accounts loaded: ${this.pool.size}`);
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.clearRefreshStaggerTimers();

    if (this.housekeepingTimer) clearTimeout(this.housekeepingTimer);
    this.housekeepingTimer = null;

    for (const id of this.pool.keys()) this.weightedSelector.removeToken(id);
    this.pool.clear();
    this.cliChecks.clear();
    this.cliCheckRuns.clear();
    this.weightedSelector.resetScores();
    await drainPendingImageCleanups();
    agyAcpPool.releaseAll();
    agyImagePool.releaseAll();
  }

  get tokenCount(): number {
    return this.pool.size;
  }

  status(): AntigravityDispatcherStatus {
    return { cli: this.cliChecks.get(processHome())?.result ?? null };
  }

  async refreshStatus(): Promise<AntigravityDispatcherStatus> {
    await this.cliCheck(processHome(), REFRESH_INTERVAL_MS);

    return this.status();
  }

  // ── token events (token-subscriber 가 호출) ─────────────────────────

  /** active antigravity 행 전체(reconcile/start). */
  replaceTokens(rows: AntigravityRegistration[]): void {
    const next = new Set(rows.map((row) => row.id));

    for (const id of this.pool.keys()) {
      if (!next.has(id)) this.onTokenRemoved(id);
    }

    for (const row of rows) this.onTokenUpserted(row);
  }

  /**
   * 첫 요청이 기다리지 않도록 상주 프로세스를 미리 띄우고 CLI·quota 를 바로 확인한다. 이미 떠 있는 HOME 이면
   * 빈 세션 하나를 열었다 닫는 비용뿐이다. 주기 reconcile 에서 바뀐 필드가 없는 계정은 건너뛴다.
   */
  onTokenUpserted(row: AntigravityRegistration): void {
    let home: string;

    try {
      home = resolveAntigravityHome(row.credentials);
    } catch (e) {
      logger.warn(`skipping ${row.name}: ${e instanceof Error ? e.message : String(e)}`);
      this.onTokenRemoved(row.id);

      return;
    }

    const existing = this.pool.get(row.id);

    if (existing && isSameAccount(existing, row, home)) return;

    const account = { ...row, home };
    this.pool.set(row.id, account);
    this.weightedSelector.setToken(row.id, row.weight);

    if (existing && existing.home !== home) {
      this.cleanupUnusedHome(existing.home);
    }

    this.warmAccount(account);
    void this.refreshAccount(account);
  }

  onTokenRemoved(id: number): void {
    const account = this.pool.get(id);
    this.pool.delete(id);
    this.weightedSelector.removeToken(id);

    if (account) this.cleanupUnusedHome(account.home);
  }

  /**
   * 슬롯 삭제 전에 부르지 않으면 살아 있는 agy 가 행 없는 디렉토리에 로그인 파일을 다시 쓸 수 있다. 텍스트와
   * 이미지 상주 프로세스를 함께 내린다.
   */
  releaseHome(home: string): void {
    agyAcpPool.release(home);
    agyImagePool.release(home);
  }

  // ── generation ───────────────────────────────────────────────────────

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    return this.run(req, () => {});
  }

  async generateStream(req: GenerateRequest, cb: GenerateStreamCallbacks): Promise<void> {
    try {
      const result = await this.run(req, cb.onDelta);
      cb.onThreadId?.(result.threadCoord.threadId);
      cb.onComplete(result);
    } catch (e) {
      cb.onError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private async run(req: GenerateRequest, onDelta: (t: string) => void): Promise<GenerateResult> {
    if (req.imageGeneration) {
      throw new Error("image generation is not supported on the antigravity route");
    }

    const model = assertSupportedAntigravityModel(req.model);
    const effort = resolveAntigravityEffort(model, req.effort);
    const coord = req.sessionPin?.coord;

    const account =
      (await this.pinnedAccount(req)) ?? (await this.selectAccount(req.preferredTokenId));

    req.onProgress?.({ tokenName: account.name, model });
    logger.info(`→ ${account.name} (model: ${model}, effort: ${effort})`);
    let session;

    try {
      session = await runAgyAcpTurn(
        {
          model,
          effort,
          system: req.systemPrompt,
          timeoutMs: req.timeoutMs ?? DEFAULT_CLI_SPAWN_TIMEOUT_MS,
          coldHistory: req.coldHistory,
          input: req.coldInput,
          abortSignal: req.abortSignal,
          home: account.home,
          pin: req.sessionPin && {
            resumeSessionId: coord?.workerId === account.id ? coord.threadId : undefined,
            keep: req.sessionPin.keep,
            inputInHistory: req.sessionPin.inputInHistory,
          },
        },
        onDelta,
      );
    } catch (e) {
      if (e instanceof AntigravityAuthRequiredError) await this.markAuthRequired(account);

      // 계정 플랜에 없는 모델이다. qgrid 는 계정별 모델을 추적하지 않으므로 다른 계정으로 넘기지 않고
      // 호출자가 고칠 수 있는 400 으로 돌려준다. slug 오류와 구분하도록 agy 원문을 남긴다.
      if (e instanceof AntigravityModelUnavailableError) {
        logger.warn(`${account.name} rejected model ${model}: ${e.agyMessage}`);
        throw new AntigravityRequestError(
          `${ANTIGRAVITY_PROVIDER}/${model} is not available on account ${account.name} (its Antigravity plan does not include this model); target an account whose plan includes it with tokenName`,
        );
      }

      throw e;
    }

    if (session.quotaExhausted) {
      // 새 스냅샷이 올 때까지(프로브 몇 초) 이 계정은 게이트를 fail-open 으로 통과한다. 소진된 동안의
      // 요청은 생성에서 같은 quota 오류로 끝나므로, 낡은 사용률로 막는 것보다 이쪽을 택한다.
      invalidateAntigravityQuota(account.home);
      void this.refreshQuota(account);
      throw new Error(
        `quota exhausted (${account.name}): ${session.errorMessage ?? session.status}`,
      );
    }

    if (session.isError) {
      const body =
        session.errorMessage ?? (session.text ? session.text.slice(0, 500) : "empty response");

      throw new Error(`antigravity error (${account.name}) [${session.status}]: ${body}`);
    }

    return {
      text: session.text,
      tokenName: account.name,
      usage: session.usage,
      durationMs: session.durationMs,
      ttftMs: session.ttftMs,
      // CLI 는 실제 serving 모델을 따로 증명하지 않는다. 요청한 base slug 를 그대로 기록한다.
      model,
      requestedModel: model,
      // 클라이언트가 이 좌표를 회송하면 다음 턴을 같은 계정의 같은 세션에 잇는다. epoch 는 세션의 턴 수다.
      threadCoord: {
        workerId: account.id,
        threadId: session.conversationId ?? session.agentName,
        epoch: session.sessionTurns,
      },
    };
  }

  // ── image generation (generateImages, antigravity/nano-banana) ─────

  /**
   * 이미지 한 장. 텍스트와 같은 계정 선택·quota 게이트를 쓰고, 이미지 전용 상주 프로세스에서 새 세션 하나로
   * 끝낸다. 세션을 이어 쓰지 않는다.
   */
  async generateImage(
    request: Omit<AgyImageRequest, "home"> & MediaTokenSelection,
  ): Promise<MediaDispatchResult<AgyImageResult>> {
    const account = await this.selectAccount(request.preferredTokenId);
    logger.info(`→ ${account.name} (image: ${ANTIGRAVITY_IMAGE_MODEL})`);

    try {
      const result = await runAgyImageTurn(
        {
          home: account.home,
          prompt: request.prompt,
          aspectRatio: request.aspectRatio,
          referenceImages: request.referenceImages,
          timeoutMs: request.timeoutMs,
          abortSignal: request.abortSignal,
        },
        {
          assertActive: () => {
            if (this.pool.get(account.id) !== account) {
              throw new Error(`Antigravity account ${account.name} is no longer active`);
            }
          },
        },
      );

      return { result, tokenId: account.id, tokenName: account.name };
    } catch (e) {
      if (e instanceof AntigravityAuthRequiredError) await this.markAuthRequired(account);

      // 구동 모델(Hydrogen)은 모든 플랜에 있다. 거부되면 계정 쪽 문제라 원문을 남긴다.
      if (e instanceof AntigravityModelUnavailableError) {
        throw new Error(
          `antigravity image error (${account.name}): agy rejected the image driver model ${e.model}: ${e.agyMessage}`,
          { cause: e },
        );
      }

      if (e instanceof AgyImageTurnError && e.quotaExhausted) {
        invalidateAntigravityQuota(account.home);
        void this.refreshQuota(account);
        throw new Error(`quota exhausted (${account.name}): ${e.message}`, { cause: e });
      }

      if (e instanceof AgyImageTurnError) {
        throw new Error(`antigravity image error (${account.name}): ${e.message}`, { cause: e });
      }

      throw e;
    }
  }

  /**
   * 회송된 좌표의 세션이 그 계정의 살아 있는 프로세스에 쉬고 있고 계정이 게이트를 통과하면 그 계정. 다른 계정을
   * 지정한 요청이거나 하나라도 어긋나면 undefined 를 돌려 일반 선택(새 세션)으로 보낸다. 고정 때문에 실패하지 않는다.
   */
  private async pinnedAccount(req: GenerateRequest): Promise<PooledAccount | undefined> {
    const coord = req.sessionPin?.coord;

    if (!coord) return undefined;

    if (req.preferredTokenId !== undefined && req.preferredTokenId !== coord.workerId)
      return undefined;

    const account = this.pool.get(coord.workerId);

    if (!account || (await this.admit(account)).kind !== "eligible") return undefined;

    // 게이트를 기다린 뒤에 확인해야 그사이 만료·축출된 세션 때문에 계정에 붙지 않는다.
    return agyAcpPool.isPinned(account.home, coord.threadId) ? account : undefined;
  }

  /**
   * 지정 요청은 그 계정만 판정하고 weighted 상태를 건드리지 않는다. 미지정 요청은 게이트를 통과한
   * 후보 중에서 smooth weighted round-robin 으로 고른다(Anthropic 과 같은 규칙).
   */
  private async selectAccount(preferredTokenId?: number): Promise<PooledAccount> {
    const preferred = preferredTokenId === undefined ? undefined : this.pool.get(preferredTokenId);

    if (preferredTokenId !== undefined && !preferred) {
      throw new Error(`Preferred antigravity token ${preferredTokenId} is not available`);
    }

    const candidates = preferred ? [preferred] : [...this.pool.values()];

    if (candidates.length === 0) {
      throw new Error(
        "No active antigravity account; add or reconnect one in the dashboard (Tokens)",
      );
    }

    const verdicts = await Promise.all(candidates.map((account) => this.admit(account)));
    const eligible = candidates.filter((_, i) => verdicts[i]?.kind === "eligible");

    if (eligible.length === 0) {
      const overThreshold = verdicts.flatMap((v) =>
        v.kind === "over_threshold" ? [v.detail] : [],
      );

      if (overThreshold.length > 0 && overThreshold.length === verdicts.length) {
        throw new QuotaThresholdExceededError(
          `All antigravity tokens exceeded quota threshold: ${overThreshold.join(", ")}`,
        );
      }

      const blocked = verdicts.find((v) => v.kind === "blocked");

      if (candidates.length === 1 && blocked?.kind === "blocked") throw blocked.error;

      throw new Error(
        `No antigravity account is available: ${verdicts.map((v, i) => `${candidates[i]?.name}: ${describeVerdict(v)}`).join("; ")}`,
      );
    }

    if (preferred) {
      if (this.pool.get(preferred.id) !== preferred) {
        throw new Error(`Preferred antigravity token ${preferredTokenId} is not available`);
      }

      return preferred;
    }

    const selectedId = this.weightedSelector.select(new Set(eligible.map((account) => account.id)));
    const selected = selectedId === null ? undefined : this.pool.get(selectedId);

    if (!selected) throw new Error("No active antigravity account");

    return selected;
  }

  /**
   * 갱신 루프가 남긴 결과만 읽고 프로세스를 띄우지 않는다. 단, 그 HOME 의 CLI 확인이 아직 한 번도 없으면
   * settings.json 정책을 지키기 위해 기다린다. quota 스냅샷이 없거나 조회에 실패했으면 fail-open 이다.
   */
  private async admit(account: PooledAccount): Promise<AdmissionVerdict> {
    const cliError = agyCliCheckToError(await this.cliCheck(account.home, Infinity));

    if (cliError) return { kind: "blocked", error: cliError };

    if (account.quotaThreshold === null) return { kind: "eligible" };

    const quota = peekAntigravityQuota(account.home);

    if (quota === null || quota.kind === "lookup_failed") {
      logger.warn("quota_threshold gate: lookup_fail_open", {
        tokenId: account.id,
        tokenName: account.name,
        provider: ANTIGRAVITY_PROVIDER,
        threshold: account.quotaThreshold,
        reason: "lookup_fail_open",
        lookupReason: quota?.reason ?? "not_refreshed_yet",
      });

      return { kind: "eligible" };
    }

    if (quota.utilizationPct >= account.quotaThreshold) {
      logger.info("quota_threshold gate: over_threshold", {
        tokenId: account.id,
        tokenName: account.name,
        provider: ANTIGRAVITY_PROVIDER,
        threshold: account.quotaThreshold,
        cachedUtilization: quota.utilizationPct,
        cacheAge: quota.cacheAgeMs,
        reason: "over_threshold",
      });

      return {
        kind: "over_threshold",
        detail: `${account.name} (threshold ${account.quotaThreshold}%)`,
      };
    }

    return { kind: "eligible" };
  }

  private cliCheck(home: string, maxAgeMs: number): Promise<AgyCliCheck> {
    const cached = this.cliChecks.get(home);

    if (cached && Date.now() - cached.checkedAt < maxAgeMs) return Promise.resolve(cached.result);

    const running = this.cliCheckRuns.get(home);

    if (running) return running;

    const checking = checkAgyCli({ home })
      .then((result) => {
        if (home === processHome() || this.hasHomeInPool(home)) {
          this.cliChecks.set(home, { result, checkedAt: Date.now() });
        }

        return result;
      })
      .finally(() => this.cliCheckRuns.delete(home));

    this.cliCheckRuns.set(home, checking);

    return checking;
  }

  private hasHomeInPool(home: string): boolean {
    for (const account of this.pool.values()) {
      if (account.home === home) return true;
    }

    return false;
  }

  private cleanupUnusedHome(home: string): void {
    if (this.hasHomeInPool(home)) return;

    this.releaseHome(home);

    if (home !== processHome()) {
      this.cliChecks.delete(home);
      this.cliCheckRuns.delete(home);
    }
  }

  private clearRefreshStaggerTimers(): void {
    for (const timer of this.refreshStaggerTimers) clearTimeout(timer);
    this.refreshStaggerTimers.clear();
  }

  private schedulePeriodicRefreshes(): void {
    this.clearRefreshStaggerTimers();
    const accounts = [...this.pool.values()];

    if (accounts.length === 0) return;

    for (let index = 0; index < accounts.length; index++) {
      const account = accounts[index]!;

      const delayMs =
        index === 0 ? 0 : Math.floor((index * REFRESH_STAGGER_WINDOW_MS) / accounts.length);

      if (delayMs === 0) {
        void this.refreshAccount(account);
        continue;
      }

      const timer = setTimeout(() => {
        this.refreshStaggerTimers.delete(timer);

        if (this.pool.get(account.id) === account) {
          void this.refreshAccount(account);
        }
      }, delayMs);

      timer.unref();
      this.refreshStaggerTimers.add(timer);
    }
  }

  private async refreshAccount(account: PooledAccount): Promise<void> {
    try {
      await Promise.all([this.cliCheck(account.home, 0), this.refreshQuota(account)]);
    } catch (cause: unknown) {
      logger.warn(
        `failed to refresh ${account.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  private async refreshQuota(account: PooledAccount): Promise<void> {
    if (account.quotaThreshold === null) return;

    const quota = await refreshAntigravityQuota(account.home);

    if (quota.kind === "auth_required") await this.markAuthRequired(account);
  }

  private scheduleHousekeeping(delayMs: number): void {
    if (this.housekeepingTimer) clearTimeout(this.housekeepingTimer);
    this.housekeepingTimer = setTimeout(() => {
      const homes = new Map([...this.pool.values()].map((account) => [account.home, account]));

      for (const account of homes.values()) void housekeepAgyAccount(account.credentials);
      this.scheduleHousekeeping(HOUSEKEEPING_INTERVAL_MS);
    }, delayMs);
    this.housekeepingTimer.unref();
  }

  private warmAccount(account: PooledAccount): void {
    if (this.warming.has(account.home)) return;

    this.warming.add(account.home);
    void (async () => {
      try {
        await warmAgyAcp(account.home);
      } catch (cause: unknown) {
        if (cause instanceof AntigravityAuthRequiredError) {
          await this.markAuthRequired(account);

          return;
        }

        logger.warn(
          `failed to prewarm agy acp for ${account.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      } finally {
        this.warming.delete(account.home);
      }
    })();
  }

  private async markAuthRequired(account: PooledAccount): Promise<void> {
    try {
      await deactivateAuthDeadToken(
        {
          id: account.id,
          name: account.name,
          provider: ANTIGRAVITY_PROVIDER,
          credentials: account.credentials,
        },
        "antigravity:auth_required",
      );
    } catch (e) {
      logger.warn(
        `failed to record reauth_required for ${account.name}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

type AdmissionVerdict =
  | { kind: "eligible" }
  | { kind: "over_threshold"; detail: string }
  | { kind: "blocked"; error: Error };

function describeVerdict(verdict: AdmissionVerdict): string {
  if (verdict.kind === "blocked") return verdict.error.message;

  if (verdict.kind === "over_threshold") return "over quota threshold";

  return "eligible";
}

function isSameAccount(
  existing: PooledAccount,
  row: AntigravityRegistration,
  home: string,
): boolean {
  return (
    existing.name === row.name &&
    existing.home === home &&
    existing.quotaThreshold === row.quotaThreshold &&
    existing.weight === row.weight &&
    sameAntigravityCredentials(existing.credentials, row.credentials)
  );
}

function sameAntigravityCredentials(a: AntigravityCredentials, b: AntigravityCredentials): boolean {
  if (a.authSource !== b.authSource) return false;

  if (a.authSource === "agy-home" && b.authSource === "agy-home") {
    return a.slot === b.slot;
  }

  return true;
}

function processHome(): string {
  return resolveAntigravityHome({ authSource: "system-keychain" });
}
