/**
 * AntigravityDispatcher
 *
 * 계정 풀을 가진 fresh-spawn dispatcher. 계정마다 `agy` 로그인 HOME 이 따로 있고(antigravity-home.ts),
 * 다른 provider 처럼 quota 임계치를 통과한 계정 중에서 smooth weighted round-robin 으로 고른다.
 * 계정마다 상주하는 `agy acp` 프로세스에 새 세션을 열어 전체 history 를 재생한다(agy-acp.ts). 호출자가 회송한
 * 좌표의 세션이 그 계정에 남아 있으면 weighted 선택을 건너뛰고 그 계정으로 보내 세션을 이어 쓰게 한다.
 * 프로세스는 계정이 풀에 들어올 때(부팅·추가·재연결) 미리 띄운다.
 *
 * - 생성 전 게이트: 모델/effort(모델별 표) → 계정 선택(계정 HOME 기준 CLI 존재·버전·settings.json,
 *   임계치가 있으면 quota) → 생성. 게이트는 프로세스를 띄우지 않고 마지막 확인 결과만 읽는다.
 * - CLI 확인과 `/usage` 프로브는 계정이 풀에 들어올 때와 60초 갱신 루프에서 돈다. `/usage` 가 인증
 *   확인을 겸해 미인증 계정은 행에 reauth_required 를 기록하고, 행이 꺼지면 풀에서 빠진다.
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
  type ProviderDispatcher,
} from "../common/provider-dispatcher";
import { SmoothWeightedRoundRobin } from "../common/smooth-weighted-round-robin";
import { agyAcpPool, runAgyAcpTurn, warmAgyAcp } from "./agy-acp";
import { sweepStaleAgentDirs } from "./agy-agent";
import {
  type AgyCliCheck,
  agyCliCheckToError,
  AntigravityAuthRequiredError,
  checkAgyCli,
} from "./agy-cli";
import {
  ANTIGRAVITY_PROVIDER,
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
  private refreshTimer: NodeJS.Timeout | null = null;

  async start(): Promise<void> {
    const swept = sweepStaleAgentDirs();

    if (swept.length > 0) logger.info(`removed ${swept.length} stale qgrid agent definition(s)`);

    // 서버 재시작 시 NOTIFY 가 오지 않으므로 DB 에서 self-bootstrap 한다(다른 dispatcher 와 동일).
    // 적재된 계정마다 onTokenUpserted 가 상주 프로세스를 미리 띄우고 CLI·quota 를 백그라운드로 확인한다.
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
    this.refreshTimer = setInterval(() => {
      for (const account of this.pool.values()) void this.refreshAccount(account);
    }, REFRESH_INTERVAL_MS);
    this.refreshTimer.unref();
    logger.info(`antigravity accounts loaded: ${this.pool.size}`);
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;

    for (const id of this.pool.keys()) this.weightedSelector.removeToken(id);
    this.pool.clear();
    this.weightedSelector.resetScores();
    agyAcpPool.releaseAll();
  }

  get tokenCount(): number {
    return this.pool.size;
  }

  status(): AntigravityDispatcherStatus {
    return { cli: this.cliChecks.get(processHome())?.result ?? null };
  }

  /** 서버 프로세스 HOME 기준 CLI 상태를 (캐시 범위에서) 다시 확인한다. 대시보드 카드가 호출한다. */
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
   * active 행의 INSERT/UPDATE. HOME 을 풀 수 없는 행(슬롯 기준 디렉토리 미설정)은 풀에 넣지 않는다.
   * 풀에 넣은 계정은 상주 프로세스를 미리 띄우고(이미 떠 있으면 빈 세션 하나를 열었다 닫는 비용뿐이다)
   * 첫 요청이 기다리지 않도록 CLI·quota 를 바로 확인한다.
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

    const account = { ...row, home };
    this.pool.set(row.id, account);
    this.weightedSelector.setToken(row.id, row.weight);
    this.warmAccount(account);
    void this.refreshAccount(account);
  }

  /** 행 삭제·비활성화. 그 HOME 을 쓰는 다른 계정이 없으면 상주 프로세스도 내린다. */
  onTokenRemoved(id: number): void {
    const account = this.pool.get(id);
    this.pool.delete(id);
    this.weightedSelector.removeToken(id);

    if (account && ![...this.pool.values()].some((other) => other.home === account.home)) {
      agyAcpPool.release(account.home);
    }
  }

  /**
   * 로그인 상태가 바뀐 HOME(재연결, 슬롯 삭제 직전)의 상주 프로세스를 내린다. 다음 요청이 새 로그인으로
   * 다시 띄운다. 슬롯 삭제 전에 부르지 않으면 살아 있는 agy 가 행 없는 디렉토리에 로그인 파일을 다시 쓸 수 있다.
   */
  releaseHome(home: string): void {
    agyAcpPool.release(home);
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

      // 단일 후보면 그 원인(CLI·인증 오류)을 그대로 돌려준다.
      const blocked = verdicts.find((v) => v.kind === "blocked");

      if (candidates.length === 1 && blocked?.kind === "blocked") throw blocked.error;

      throw new Error(
        `No antigravity account is available: ${verdicts.map((v, i) => `${candidates[i]?.name}: ${describeVerdict(v)}`).join("; ")}`,
      );
    }

    if (preferred) return preferred;

    const selectedId = this.weightedSelector.select(new Set(eligible.map((account) => account.id)));
    const selected = selectedId === null ? undefined : this.pool.get(selectedId);

    if (!selected) throw new Error("No active antigravity account");

    return selected;
  }

  /**
   * 계정 하나의 게이트. 갱신 루프가 남긴 결과만 읽고 프로세스를 띄우지 않는다. 단, 그 HOME 의 CLI
   * 확인이 아직 한 번도 없으면 settings.json 정책을 지키기 위해 기다린다. CLI/settings 실패는 그 계정을
   * 막고, quota 스냅샷이 없거나 조회에 실패했으면 기존 규칙대로 fail-open 이다.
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

  /** `maxAgeMs` 보다 오래된 결과만 다시 확인한다. 같은 HOME 의 확인이 진행 중이면 그 결과를 기다린다. */
  private cliCheck(home: string, maxAgeMs: number): Promise<AgyCliCheck> {
    const cached = this.cliChecks.get(home);

    if (cached && Date.now() - cached.checkedAt < maxAgeMs) return Promise.resolve(cached.result);

    const running = this.cliCheckRuns.get(home);

    if (running) return running;

    const checking = checkAgyCli({ home })
      .then((result) => {
        this.cliChecks.set(home, { result, checkedAt: Date.now() });

        return result;
      })
      .finally(() => this.cliCheckRuns.delete(home));

    this.cliCheckRuns.set(home, checking);

    return checking;
  }

  /** 계정의 CLI 확인과 quota 스냅샷을 새로 받는다. 실패는 기록만 한다. */
  private async refreshAccount(account: PooledAccount): Promise<void> {
    try {
      await Promise.all([this.cliCheck(account.home, 0), this.refreshQuota(account)]);
    } catch (cause: unknown) {
      logger.warn(
        `failed to refresh ${account.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  /** 임계치가 있는 계정만 `/usage` 를 프로브한다. 미인증이면 행에 reauth_required 를 남긴다. */
  private async refreshQuota(account: PooledAccount): Promise<void> {
    if (account.quotaThreshold === null) return;

    const quota = await refreshAntigravityQuota(account.home);

    if (quota.kind === "auth_required") await this.markAuthRequired(account);
  }

  /** HOME 별로 동시에 하나만 돈다. 실패는 기록만 하고, 미인증이면 행에 reauth_required 를 남긴다. */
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

function processHome(): string {
  return resolveAntigravityHome({ authSource: "system-keychain" });
}
