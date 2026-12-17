import { getLogger } from "@logtape/logtape";
import {
  api,
  asArray,
  BadRequestException,
  BaseModelClass,
  exhaustive,
  type ListResult,
  NotFoundException,
} from "sonamu";

import { SD } from "../../i18n/sd.generated";
import { fetchUsageWithMeta, invalidateAnthropicQuotaUsage } from "../qgrid/oauth";
import { type TokenLeaseSubsetKey, type TokenLeaseSubsetMapping } from "../sonamu.generated";
import { tokenLeaseLoaderQueries, tokenLeaseSubsetQueries } from "../sonamu.generated.sso";
import { TokenModel } from "../token/token.model";
import { AnthropicCredentials } from "../token/token.types";
import { aggregateLeaseModelUsages, roundQuotaPct } from "./token-lease-cost";
import {
  FinishTokenLeaseInput,
  ReportTokenLeaseInput,
  StartTokenLeaseInput,
  type StartTokenLeaseOutput,
  type TokenLeaseListParams,
  type TokenLeaseReportOutput,
  type TokenLeaseSummaryOutput,
  type TokenLeaseSummaryPair,
  TokenLeaseSummaryParams,
} from "./token-lease.types";

const logger = getLogger(["qgrid", "token-lease"]);

/** 대여 시작 시 잔여 유효시간이 2시간 미만이면 선제적으로 refresh해 긴 로컬 세션을 커버한다. */
const LEASE_REFRESH_SAFETY_MS = 2 * 60 * 60 * 1000;

/** 마지막 보고(또는 시작)로부터 15분 이상 소식이 없으면 미보고 종료(abandoned)로 전환한다. */
const STALE_LEASE_TIMEOUT_MS = 15 * 60 * 1000;

const DEFAULT_SUMMARY_DAYS = 7;

interface UsageSnapshot {
  fiveHourPct: number | null;
  fiveHourResetsAt: string | null;
  sevenDayPct: number | null;
  sevenDayResetsAt: string | null;
}

async function readUsageSnapshot(
  accessToken: string,
  options?: { invalidateFirst?: boolean },
): Promise<UsageSnapshot> {
  try {
    if (options?.invalidateFirst) {
      invalidateAnthropicQuotaUsage(accessToken);
    }

    const { data } = await fetchUsageWithMeta(accessToken);

    if (data.error) {
      return {
        fiveHourPct: null,
        fiveHourResetsAt: null,
        sevenDayPct: null,
        sevenDayResetsAt: null,
      };
    }

    return {
      fiveHourPct: roundQuotaPct(data.five_hour?.utilization),
      fiveHourResetsAt: data.five_hour?.resets_at ?? null,
      sevenDayPct: roundQuotaPct(data.seven_day?.utilization),
      sevenDayResetsAt: data.seven_day?.resets_at ?? null,
    };
  } catch (e) {
    logger.warn(`usage snapshot failed: ${e instanceof Error ? e.message : String(e)}`);

    return {
      fiveHourPct: null,
      fiveHourResetsAt: null,
      sevenDayPct: null,
      sevenDayResetsAt: null,
    };
  }
}

function matchesTokenName(storedName: string, requestedName: string): boolean {
  if (storedName === requestedName) return true;

  if (storedName === `anthropic/${requestedName}`) return true;

  const slash = storedName.indexOf("/");

  if (slash !== -1 && storedName.slice(slash + 1) === requestedName) return true;

  return false;
}

const STALE_LEASE_SWEEP_THROTTLE_MS = 30_000;

function toBigintCount(value: string | number): number {
  return Number(value);
}

class TokenLeaseModelClass extends BaseModelClass<
  TokenLeaseSubsetKey,
  TokenLeaseSubsetMapping,
  typeof tokenLeaseSubsetQueries,
  typeof tokenLeaseLoaderQueries
> {
  private lastStaleSweepAt = 0;
  private staleSweepInFlight: Promise<void> | undefined;

  constructor() {
    super("TokenLease", tokenLeaseSubsetQueries, tokenLeaseLoaderQueries);
  }

  /** 오래 갱신이 끊겼거나 토큰이 만료된 active 대여를 abandoned로 정리한다. */
  async markStaleActiveLeasesAbandoned(now?: Date): Promise<void> {
    if (now === undefined) {
      if (this.staleSweepInFlight) return this.staleSweepInFlight;

      const currentMs = Date.now();

      if (currentMs - this.lastStaleSweepAt < STALE_LEASE_SWEEP_THROTTLE_MS) return;
      this.lastStaleSweepAt = currentMs;
    }

    const runAt = now ?? new Date();
    const staleCutoff = new Date(runAt.getTime() - STALE_LEASE_TIMEOUT_MS);
    const wdb = this.getPuri("w");

    const sweep = (async () => {
      await wdb
        .table("token_leases")
        .where("status", "active")
        .whereRaw("(expires_at < ? OR COALESCE(last_reported_at, started_at) < ?)", [
          runAt,
          staleCutoff,
        ])
        .update({ status: "abandoned" });
    })();

    if (now !== undefined) {
      await sweep;

      return;
    }

    this.staleSweepInFlight = sweep;

    try {
      await sweep;
    } finally {
      if (this.staleSweepInFlight === sweep) this.staleSweepInFlight = undefined;
    }
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"], resourceName: "TokenLeases" })
  async findMany<T extends TokenLeaseSubsetKey, LP extends TokenLeaseListParams>(
    subset: T,
    rawParams?: LP,
  ): Promise<ListResult<LP, TokenLeaseSubsetMapping[T]>> {
    await this.markStaleActiveLeasesAbandoned();

    const params = {
      num: 30,
      page: 1,
      search: "borrower" as const,
      orderBy: "id-desc" as const,
      ...rawParams,
    } satisfies TokenLeaseListParams;

    const { qb } = this.getSubsetQueries(subset);

    if (params.id) {
      qb.whereIn("token_leases.id", asArray(params.id));
    }

    if (params.token_name) {
      qb.where("token_leases.token_name", params.token_name);
    }

    if (params.borrower) {
      qb.where("token_leases.borrower", params.borrower);
    }

    if (params.status) {
      qb.where("token_leases.status", params.status);
    }

    if (params.search && params.keyword && params.keyword.length > 0) {
      if (params.search === "id") {
        qb.where("token_leases.id", Number(params.keyword));
      } else if (params.search === "borrower") {
        qb.where("token_leases.borrower", "ilike", `%${params.keyword}%`);
      } else if (params.search === "token_name") {
        qb.where("token_leases.token_name", "ilike", `%${params.keyword}%`);
      } else {
        throw new BadRequestException(SD("error.unknownSearchField")(params.search));
      }
    }

    if (params.orderBy) {
      if (params.orderBy === "id-desc") {
        qb.orderBy("token_leases.id", "desc");
      } else if (params.orderBy === "started_at-desc") {
        qb.orderBy("token_leases.started_at", "desc");
        qb.orderBy("token_leases.id", "desc");
      } else {
        exhaustive(params.orderBy);
      }
    }

    return this.executeSubsetQuery({ subset, qb, params });
  }

  @api({
    httpMethod: "GET",
    clients: ["axios", "tanstack-query"],
    resourceName: "TokenLeaseSummary",
  })
  async summary(rawParams?: TokenLeaseSummaryParams): Promise<TokenLeaseSummaryOutput> {
    await this.markStaleActiveLeasesAbandoned();

    const parsed = TokenLeaseSummaryParams.parse(rawParams ?? {});
    const days = parsed.days ?? DEFAULT_SUMMARY_DAYS;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const result = await this.getPuri("r").knex.raw<{
      rows: Array<{
        borrower: string;
        token_name: string;
        lease_count: string | number;
        active_count: string | number;
        turn_count: string | number;
        input_tokens: string | number;
        output_tokens: string | number;
        cache_read_tokens: string | number;
        cache_creation_tokens: string | number;
        cost_usd: string | number;
        last_used_at: Date | string;
      }>;
    }>(
      `SELECT
        borrower,
        token_name,
        COUNT(*) AS lease_count,
        COUNT(*) FILTER (WHERE status = 'active') AS active_count,
        COALESCE(SUM(turn_count), 0) AS turn_count,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        MAX(started_at) AS last_used_at
      FROM token_leases
      WHERE started_at >= ?
      GROUP BY borrower, token_name
      ORDER BY cost_usd DESC, lease_count DESC, last_used_at DESC`,
      [since],
    );

    let totalCostUsd = 0;
    let totalLeaseCount = 0;
    let activeLeaseCount = 0;

    const pairs: TokenLeaseSummaryPair[] = result.rows.map((row) => {
      const leaseCount = toBigintCount(row.lease_count);
      const activeCount = toBigintCount(row.active_count);
      const costUsd = toBigintCount(row.cost_usd);

      const lastUsedAt =
        row.last_used_at instanceof Date
          ? row.last_used_at.toISOString()
          : String(row.last_used_at);

      totalCostUsd += costUsd;
      totalLeaseCount += leaseCount;
      activeLeaseCount += activeCount;

      return {
        borrower: row.borrower,
        tokenName: row.token_name,
        leaseCount,
        activeCount,
        turnCount: toBigintCount(row.turn_count),
        inputTokens: toBigintCount(row.input_tokens),
        outputTokens: toBigintCount(row.output_tokens),
        cacheReadTokens: toBigintCount(row.cache_read_tokens),
        cacheCreationTokens: toBigintCount(row.cache_creation_tokens),
        costUsd,
        lastUsedAt,
      };
    });

    return {
      days,
      totalCostUsd,
      totalLeaseCount,
      activeLeaseCount,
      pairs,
    };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async start(input: StartTokenLeaseInput): Promise<StartTokenLeaseOutput> {
    const parsedInput = StartTokenLeaseInput.parse(input);

    const activeTokens = await TokenModel.findActiveByProvider("A", "anthropic");

    const validTokens = activeTokens
      .filter((t) => !t.reauth_required)
      .flatMap((t) => {
        const parsed = AnthropicCredentials.safeParse(t.credentials);

        if (!parsed.success) return [];

        return [{ row: t, credentials: parsed.data }];
      });

    if (validTokens.length === 0) {
      throw new NotFoundException(SD("error.detail")("No active Anthropic tokens available"));
    }

    const chosen = validTokens.find((item) =>
      matchesTokenName(item.row.name, parsedInput.tokenName),
    );

    if (!chosen) {
      throw new NotFoundException(
        SD("error.detail")(`Active Anthropic token not found: ${parsedInput.tokenName}`),
      );
    }

    let accessToken = chosen.credentials.accessToken;
    let expiresAt = chosen.credentials.expiresAt;

    if (expiresAt - Date.now() < LEASE_REFRESH_SAFETY_MS && chosen.credentials.refreshToken) {
      try {
        const { QgridFrame } = await import("../qgrid/qgrid.frame");
        accessToken = await QgridFrame.refreshToken({
          id: chosen.row.id,
          provider: "anthropic",
          name: chosen.row.name,
          credentials: chosen.credentials,
        });

        // refreshToken이 저장한 최신 expiresAt을 다시 읽어 반환한다.
        const reloaded = await TokenModel.findById("A", chosen.row.id);
        const reloadedCreds = AnthropicCredentials.safeParse(reloaded.credentials);

        if (reloadedCreds.success) {
          accessToken = reloadedCreds.data.accessToken;
          expiresAt = reloadedCreds.data.expiresAt;
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);

        if (expiresAt <= Date.now()) {
          throw new BadRequestException(
            SD("error.detail")(`Token ${chosen.row.name} expired and refresh failed: ${msg}`),
          );
        }

        logger.warn(`proactive lease refresh failed for ${chosen.row.name}: ${msg}`);
      }
    }

    const startSnapshot = await readUsageSnapshot(accessToken);

    const now = new Date();
    const wdb = this.getPuri("w");
    wdb.ubRegister("token_leases", {
      token_id: chosen.row.id,
      token_name: chosen.row.name,
      borrower: parsedInput.borrower,
      hostname: parsedInput.hostname ?? null,
      cwd: parsedInput.cwd ?? null,
      session_id: parsedInput.sessionId ?? null,
      status: "active",
      started_at: now,
      last_reported_at: now,
      ended_at: null,
      expires_at: new Date(expiresAt),
      start_five_hour_pct: startSnapshot.fiveHourPct,
      end_five_hour_pct: null,
      start_five_hour_resets_at: startSnapshot.fiveHourResetsAt,
      end_five_hour_resets_at: null,
      start_seven_day_pct: startSnapshot.sevenDayPct,
      end_seven_day_pct: null,
      start_seven_day_resets_at: startSnapshot.sevenDayResetsAt,
      end_seven_day_resets_at: null,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cache_creation_5m_tokens: 0,
      cache_creation_1h_tokens: 0,
      cost_usd: 0,
      turn_count: 0,
      model_usage: null,
      exit_code: null,
    });

    const [leaseId] = await wdb.transaction(async (trx) => trx.ubUpsert("token_leases"));

    if (leaseId === undefined) {
      throw new Error("Failed to create token lease");
    }

    logger.info(`lease #${leaseId} started: ${parsedInput.borrower} -> ${chosen.row.name}`);

    return {
      leaseId,
      tokenId: chosen.row.id,
      tokenName: chosen.row.name,
      accessToken,
      expiresAt,
      startFiveHourPct: startSnapshot.fiveHourPct,
      startSevenDayPct: startSnapshot.sevenDayPct,
    };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async report(input: ReportTokenLeaseInput): Promise<TokenLeaseReportOutput> {
    const parsedInput = ReportTokenLeaseInput.parse(input);
    const agg = aggregateLeaseModelUsages(parsedInput.modelUsages);
    const now = new Date();
    const modelUsageJson = agg.modelUsage.length > 0 ? JSON.stringify(agg.modelUsage) : null;

    const result = await this.getPuri("w").knex.raw<{
      rows: Array<{ status: TokenLeaseReportOutput["status"] }>;
    }>(
      `UPDATE token_leases
      SET
        status = CASE WHEN status = 'ended' THEN 'ended' ELSE 'active' END,
        last_reported_at = ?,
        session_id = COALESCE(?, session_id),
        input_tokens = ?,
        output_tokens = ?,
        cache_read_tokens = ?,
        cache_creation_tokens = ?,
        cache_creation_5m_tokens = ?,
        cache_creation_1h_tokens = ?,
        cost_usd = ?,
        turn_count = ?,
        model_usage = ?::jsonb
      WHERE id = ?
      RETURNING status`,
      [
        now,
        parsedInput.sessionId ?? null,
        agg.inputTokens,
        agg.outputTokens,
        agg.cacheReadTokens,
        agg.cacheCreationTokens,
        agg.cacheCreation5mTokens,
        agg.cacheCreation1hTokens,
        agg.costUsd,
        agg.turnCount,
        modelUsageJson,
        parsedInput.leaseId,
      ],
    );

    const updated = result.rows[0];

    if (!updated) {
      throw new NotFoundException(SD("error.entityNotFound")("TokenLease", parsedInput.leaseId));
    }

    return {
      leaseId: parsedInput.leaseId,
      status: updated.status,
      costUsd: agg.costUsd,
    };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async finish(input: FinishTokenLeaseInput): Promise<TokenLeaseReportOutput> {
    const parsedInput = FinishTokenLeaseInput.parse(input);

    const rdb = this.getPuri("r");

    const existing = await rdb
      .from("token_leases")
      .where("id", parsedInput.leaseId)
      .select({
        id: "token_leases.id",
        token_id: "token_leases.token_id",
        token_name: "token_leases.token_name",
        borrower: "token_leases.borrower",
        session_id: "token_leases.session_id",
      })
      .first();

    if (!existing) {
      throw new NotFoundException(SD("error.entityNotFound")("TokenLease", parsedInput.leaseId));
    }

    const agg = aggregateLeaseModelUsages(parsedInput.modelUsages);

    // 대여 도중 토큰이 refresh되었을 수 있으므로 DB에서 최신 accessToken을 읽어 종료 스냅샷을 찍는다.
    let endSnapshot: UsageSnapshot = {
      fiveHourPct: null,
      fiveHourResetsAt: null,
      sevenDayPct: null,
      sevenDayResetsAt: null,
    };

    if (existing.token_id !== null) {
      try {
        const tokenRow = await TokenModel.findById("A", existing.token_id);
        const creds = AnthropicCredentials.safeParse(tokenRow.credentials);

        if (creds.success) {
          endSnapshot = await readUsageSnapshot(creds.data.accessToken, { invalidateFirst: true });
        }
      } catch (e) {
        logger.warn(
          `end snapshot skipped for lease #${parsedInput.leaseId}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    const now = new Date();
    const wdb = this.getPuri("w");
    await wdb
      .table("token_leases")
      .where("id", parsedInput.leaseId)
      .update({
        status: "ended",
        ended_at: now,
        last_reported_at: now,
        session_id: parsedInput.sessionId ?? existing.session_id ?? null,
        input_tokens: agg.inputTokens,
        output_tokens: agg.outputTokens,
        cache_read_tokens: agg.cacheReadTokens,
        cache_creation_tokens: agg.cacheCreationTokens,
        cache_creation_5m_tokens: agg.cacheCreation5mTokens,
        cache_creation_1h_tokens: agg.cacheCreation1hTokens,
        cost_usd: agg.costUsd,
        turn_count: agg.turnCount,
        model_usage: agg.modelUsage.length > 0 ? agg.modelUsage : null,
        exit_code: parsedInput.exitCode ?? null,
        end_five_hour_pct: endSnapshot.fiveHourPct,
        end_five_hour_resets_at: endSnapshot.fiveHourResetsAt,
        end_seven_day_pct: endSnapshot.sevenDayPct,
        end_seven_day_resets_at: endSnapshot.sevenDayResetsAt,
      });

    logger.info(
      `lease #${parsedInput.leaseId} finished: ${existing.borrower} -> ${existing.token_name} ($${(agg.costUsd / 1_000_000).toFixed(4)})`,
    );

    return {
      leaseId: parsedInput.leaseId,
      status: "ended",
      costUsd: agg.costUsd,
      endFiveHourPct: endSnapshot.fiveHourPct,
      endSevenDayPct: endSnapshot.sevenDayPct,
    };
  }
}

export const TokenLeaseModel = new TokenLeaseModelClass();
