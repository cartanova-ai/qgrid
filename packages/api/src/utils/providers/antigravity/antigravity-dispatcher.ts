/**
 * AntigravityDispatcher
 *
 * 등록 하나(`antigravity/local`)를 가진 fresh-spawn dispatcher. 토큰 풀·가중 선택이 없다:
 * DB 행은 "등록됨/활성/quota 임계치/재인증 상태" 의 원본이고, 실제 자격증명은 서버 호스트의
 * `agy` Keychain 로그인이다(qgrid 는 secret 을 갖지 않는다).
 *
 * - 매 요청 fresh `agy` 프로세스, 전체 history 재생(agy-session.ts). `--continue`/`--conversation`
 *   미사용, 세션 재사용 없음. threadCoord 는 shape 호환용(workerId=tokenId, threadId=conversation_id,
 *   epoch=0)이며 라우팅에 쓰이지 않는다.
 * - 생성 전 게이트: 등록(정확히 하나의 active `antigravity/local`) → 모델/effort(모델별 표) 검증 →
 *   CLI 존재·버전·전역 settings.json 게이트 → (임계치 있으면) quota(가장 소진된 창).
 *   `/usage` 프로브는 인증 확인을 겸하므로 미인증은 여기서 fail-closed 로 잡히고 행에
 *   reauth_required 를 기록한다. 계정 식별자는 CLI 가 노출하지 않아 계정 불일치 검증은 불가하다.
 * - 싱글턴 불변식은 fail-closed 다: active antigravity 행이 둘 이상이거나 이름이 고정 이름이 아니면
 *   등록을 비우고 `invalidReason` 을 남겨 요청을 거부한다(QgridFrame 도 같은 조건을 등록·수정에서 막는다).
 */
import { getLogger } from "@logtape/logtape";

import { QuotaThresholdExceededError } from "../../../application/qgrid/qgrid.types";
import { deactivateAuthDeadToken } from "../../../application/qgrid/token-death";
import { TokenModel } from "../../../application/token/token.model";
import { AntigravityCredentials } from "../../../application/token/token.types";
import { resolveAntigravityEffort } from "../common/effort";
import {
  type GenerateRequest,
  type GenerateResult,
  type GenerateStreamCallbacks,
  type ProviderDispatcher,
} from "../common/provider-dispatcher";
import {
  type AgyCliCheck,
  agyCliCheckToError,
  AntigravityAuthRequiredError,
  checkAgyCli,
} from "./agy-cli";
import { runAgySession, sweepStaleAgentDirs } from "./agy-session";
import {
  ANTIGRAVITY_DEFAULT_EFFORT,
  ANTIGRAVITY_PROVIDER,
  ANTIGRAVITY_TOKEN_NAME,
  assertSupportedAntigravityEffortForModel,
  assertSupportedAntigravityModel,
} from "./antigravity-constants";
import {
  type AntigravityQuotaResult,
  invalidateAntigravityQuota,
  readAntigravityQuota,
} from "./antigravity-quota";

const logger = getLogger(["qgrid", "antigravity-dispatcher"]);

// Anthropic 경로와 같은 기본 프로세스 타임아웃. AI SDK timeoutMs 로 요청별 재정의된다.
const DEFAULT_TIMEOUT_MS = 240_000;

// `agy --version` 과 전역 settings.json 게이트 결과의 재확인 간격. 바이너리 교체·설정 변경은 드물어
// 60초면 충분하다.
const CLI_CHECK_TTL_MS = 60_000;

export interface AntigravityRegistration {
  id: number;
  name: string;
  credentials: AntigravityCredentials;
  quotaThreshold: number | null;
}

export interface AntigravityDispatcherStatus {
  registration: { id: number; name: string; quotaThreshold: number | null } | null;
  /** 행은 있지만 inactive 인 경우의 id. 등록 없음과 구분해 오류 문구를 다르게 낸다. */
  inactiveRegistrationId: number | null;
  /** 싱글턴 불변식 위반(active 행 둘 이상 / 고정 이름 아님). null 이 아니면 요청을 거부한다. */
  invalidReason: string | null;
  cli: AgyCliCheck | null;
  cliCheckedAt: string | null;
  quota: AntigravityQuotaResult | null;
  quotaCheckedAt: string | null;
  inFlight: number;
}

export class AntigravityDispatcher implements ProviderDispatcher {
  private registration: AntigravityRegistration | null = null;
  private inactiveRegistrationId: number | null = null;
  private invalidReason: string | null = null;
  private cliCheck: { result: AgyCliCheck; checkedAt: number } | null = null;
  private lastQuota: { result: AntigravityQuotaResult; checkedAt: number } | null = null;
  private inFlightCount = 0;

  async start(): Promise<void> {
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
          },
        ];
      }),
    );

    // active 행이 없어도 고정 행이 inactive 로 남아 있을 수 있다. 재시작 뒤에도 "등록 없음" 과
    // "비활성" 을 구분해야 대시보드·오류 문구가 맞다.
    if (!this.registration && !this.invalidReason) {
      const fixed = await TokenModel.findByProviderAndName(
        "A",
        ANTIGRAVITY_PROVIDER,
        ANTIGRAVITY_TOKEN_NAME,
      );

      this.inactiveRegistrationId = fixed && !fixed.active ? fixed.id : null;
    }

    const swept = sweepStaleAgentDirs();

    if (swept.length > 0) logger.info(`removed ${swept.length} stale qgrid agent definition(s)`);

    // 부팅을 막지 않도록 CLI/로그인 확인은 백그라운드로 돌리고 결과만 status 에 남긴다. 등록 행이 전혀
    // 없으면 로그인 프로브(`/usage`)를 돌릴 이유가 없어 CLI 존재/버전/settings 게이트만 확인한다.
    const hasRow =
      this.registration !== null ||
      this.inactiveRegistrationId !== null ||
      this.invalidReason !== null;

    const probe = hasRow ? this.refreshStatus() : this.ensureCliCheck().then(() => this.status());
    void probe.then((status) => {
      if (status.cli && status.cli.kind !== "ok") {
        logger.warn(`agy CLI unavailable: ${agyCliCheckToError(status.cli)?.message}`);
      } else if (status.cli && status.cli.settingsWarnings.length > 0) {
        logger.warn(`agy settings: ${status.cli.settingsWarnings.join("; ")}`);
      }

      if (status.quota && status.quota.kind !== "ok") {
        logger.warn(`agy account check: ${status.quota.reason}`);
      }
    });
    logger.info(
      this.registration
        ? `registration loaded: ${this.registration.name}`
        : this.invalidReason
          ? `antigravity registration invalid: ${this.invalidReason}`
          : this.inactiveRegistrationId !== null
            ? `${ANTIGRAVITY_TOKEN_NAME} is registered but inactive`
            : "no antigravity registration",
    );
  }

  async stop(): Promise<void> {
    this.registration = null;
    this.inactiveRegistrationId = null;
    this.invalidReason = null;
  }

  get tokenCount(): number {
    return this.registration ? 1 : 0;
  }

  get inFlight(): number {
    return this.inFlightCount;
  }

  get tokenNames(): string[] {
    return this.registration ? [this.registration.name] : [];
  }

  status(): AntigravityDispatcherStatus {
    return {
      registration: this.registration
        ? {
            id: this.registration.id,
            name: this.registration.name,
            quotaThreshold: this.registration.quotaThreshold,
          }
        : null,
      inactiveRegistrationId: this.inactiveRegistrationId,
      invalidReason: this.invalidReason,
      cli: this.cliCheck?.result ?? null,
      cliCheckedAt: this.cliCheck ? new Date(this.cliCheck.checkedAt).toISOString() : null,
      quota: this.lastQuota?.result ?? null,
      quotaCheckedAt: this.lastQuota ? new Date(this.lastQuota.checkedAt).toISOString() : null,
      inFlight: this.inFlightCount,
    };
  }

  /** CLI·로그인·quota 를 (캐시 범위에서) 다시 확인해 status 를 갱신한다. 대시보드 카드가 호출한다. */
  async refreshStatus(opts: { force?: boolean } = {}): Promise<AntigravityDispatcherStatus> {
    const cli = await this.ensureCliCheck(opts.force);

    if (cli.kind === "ok") {
      const quota = await readAntigravityQuota({ force: opts.force });
      this.lastQuota = { result: quota, checkedAt: Date.now() };
    }

    return this.status();
  }

  // ── token events (token-subscriber 가 호출) ─────────────────────────

  /** active antigravity 행 전체(reconcile/start). 불변식 위반이면 등록을 비우고 이유를 남긴다(fail-closed). */
  replaceTokens(rows: AntigravityRegistration[]): void {
    const strays = rows.filter((row) => row.name !== ANTIGRAVITY_TOKEN_NAME);

    if (rows.length > 1 || strays.length > 0) {
      this.failClosed(
        rows.length > 1
          ? `${rows.length} active antigravity rows (${rows.map((r) => r.name).join(", ")}); exactly one row named ${ANTIGRAVITY_TOKEN_NAME} is allowed`
          : `active antigravity row "${strays[0]!.name}" is not the fixed ${ANTIGRAVITY_TOKEN_NAME} name`,
      );

      return;
    }

    this.invalidReason = null;
    this.registration = rows[0] ?? null;

    if (this.registration) this.inactiveRegistrationId = null;
  }

  onTokenAdded(row: AntigravityRegistration): void {
    this.acceptRow(row);
  }

  onTokenUpdated(row: AntigravityRegistration): void {
    this.acceptRow(row);
  }

  private acceptRow(row: AntigravityRegistration): void {
    if (row.name !== ANTIGRAVITY_TOKEN_NAME) {
      this.failClosed(
        `active antigravity row "${row.name}" is not the fixed ${ANTIGRAVITY_TOKEN_NAME} name`,
      );

      return;
    }

    this.invalidReason = null;
    this.registration = row;
    this.inactiveRegistrationId = null;
  }

  private failClosed(reason: string): void {
    this.registration = null;
    this.invalidReason = reason;
    logger.error(`antigravity registration invalid: ${reason}`);
  }

  onTokenDeactivated(id: number): void {
    if (this.registration?.id === id) this.registration = null;
    this.inactiveRegistrationId = id;
  }

  onTokenRemoved(id: number): void {
    if (this.registration?.id === id) this.registration = null;

    if (this.inactiveRegistrationId === id) this.inactiveRegistrationId = null;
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
    this.inFlightCount++;

    try {
      return await this.runInner(req, onDelta);
    } finally {
      this.inFlightCount--;
    }
  }

  private async runInner(
    req: GenerateRequest,
    onDelta: (t: string) => void,
  ): Promise<GenerateResult> {
    if (req.imageGeneration) {
      throw new Error("image generation is not supported on the antigravity route");
    }

    const registration = this.requireRegistration(req.preferredTokenId);
    // 모델·effort 는 spawn 전에 검증한다. 미지원 값은 대체하지 않고 거부한다(모델별 표 포함).
    const model = assertSupportedAntigravityModel(req.model);
    const effort = resolveAntigravityEffort(req.effort, ANTIGRAVITY_DEFAULT_EFFORT);
    assertSupportedAntigravityEffortForModel(model, effort);

    const cli = await this.ensureCliCheck();
    const cliError = agyCliCheckToError(cli);

    if (cliError) throw cliError;

    await this.gate(registration);

    logger.info(`→ ${registration.name} (model: ${model}, effort: ${effort})`);
    let session;

    try {
      session = await runAgySession(
        {
          tokenId: registration.id,
          model,
          effort,
          system: req.systemPrompt,
          timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          coldHistory: req.coldHistory,
          input: req.coldInput,
          abortSignal: req.abortSignal,
        },
        onDelta,
      );
    } catch (e) {
      if (e instanceof AntigravityAuthRequiredError) await this.markAuthRequired(registration);
      throw e;
    }

    if (session.quotaExhausted) {
      invalidateAntigravityQuota();
      throw new Error(
        `quota exhausted (${registration.name}): ${session.errorMessage ?? session.status}`,
      );
    }

    if (session.isError) {
      const body =
        session.errorMessage ?? (session.text ? session.text.slice(0, 500) : "empty response");

      throw new Error(`antigravity error (${registration.name}) [${session.status}]: ${body}`);
    }

    return {
      text: session.text,
      tokenName: registration.name,
      usage: session.usage,
      durationMs: session.durationMs,
      ttftMs: session.ttftMs,
      // CLI 는 실제 serving 모델을 따로 증명하지 않는다. 요청한 base slug 를 그대로 기록한다.
      model,
      requestedModel: model,
      threadCoord: {
        workerId: registration.id,
        threadId: session.conversationId ?? session.agentName,
        epoch: 0,
      },
    };
  }

  private requireRegistration(preferredTokenId?: number): AntigravityRegistration {
    if (this.invalidReason) {
      throw new Error(
        `antigravity registration is invalid: ${this.invalidReason}; fix the tokens table and reconnect`,
      );
    }

    if (!this.registration) {
      if (this.inactiveRegistrationId !== null) {
        throw new Error(
          `${ANTIGRAVITY_TOKEN_NAME} is inactive; activate it in the dashboard before sending antigravity requests`,
        );
      }

      throw new Error(
        `No antigravity registration; register this host's agy account in the dashboard (Tokens → Register Antigravity)`,
      );
    }

    if (preferredTokenId !== undefined && preferredTokenId !== this.registration.id) {
      throw new Error(`Preferred antigravity token ${preferredTokenId} is not available`);
    }

    return this.registration;
  }

  private async ensureCliCheck(force = false): Promise<AgyCliCheck> {
    if (!force && this.cliCheck && Date.now() - this.cliCheck.checkedAt < CLI_CHECK_TTL_MS) {
      return this.cliCheck.result;
    }

    const result = await checkAgyCli();
    this.cliCheck = { result, checkedAt: Date.now() };

    return result;
  }

  /**
   * quota 임계치 게이트. 임계치가 없으면 프로브를 건너뛴다(지연·호출 절약). 미인증·CLI 문제는 조회
   * 실패가 아니라 확정된 실패라 fail-closed, 그 외 조회 실패는 기존 규칙대로 fail-open 이다.
   */
  private async gate(registration: AntigravityRegistration): Promise<void> {
    if (registration.quotaThreshold === null || registration.quotaThreshold === undefined) return;
    const quota = await readAntigravityQuota();
    this.lastQuota = { result: quota, checkedAt: Date.now() };

    if (quota.kind === "auth_required") {
      await this.markAuthRequired(registration);
      throw new AntigravityAuthRequiredError(quota.reason);
    }

    if (quota.kind === "cli_unavailable") throw new Error(quota.reason);

    if (quota.kind === "lookup_failed") {
      logger.warn("quota_threshold gate: lookup_fail_open", {
        tokenId: registration.id,
        tokenName: registration.name,
        provider: ANTIGRAVITY_PROVIDER,
        threshold: registration.quotaThreshold,
        reason: "lookup_fail_open",
        lookupReason: quota.reason,
      });

      return;
    }

    if (quota.utilizationPct >= registration.quotaThreshold) {
      logger.info("quota_threshold gate: over_threshold", {
        tokenId: registration.id,
        tokenName: registration.name,
        provider: ANTIGRAVITY_PROVIDER,
        threshold: registration.quotaThreshold,
        cachedUtilization: quota.utilizationPct,
        cacheAge: quota.cacheAgeMs,
        reason: "over_threshold",
      });
      throw new QuotaThresholdExceededError(
        `All antigravity tokens exceeded quota threshold: ${registration.name} (threshold ${registration.quotaThreshold}%)`,
      );
    }
  }

  private async markAuthRequired(registration: AntigravityRegistration): Promise<void> {
    try {
      await deactivateAuthDeadToken(
        {
          id: registration.id,
          name: registration.name,
          provider: ANTIGRAVITY_PROVIDER,
          credentials: registration.credentials,
        },
        "antigravity:auth_required",
      );
    } catch (e) {
      logger.warn(
        `failed to record reauth_required for ${registration.name}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
