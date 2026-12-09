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

class TokenLeaseModelClass extends BaseModelClass<
  TokenLeaseSubsetKey,
  TokenLeaseSubsetMapping,
  typeof tokenLeaseSubsetQueries,
  typeof tokenLeaseLoaderQueries
> {
  constructor() {
    super("TokenLease", tokenLeaseSubsetQueries, tokenLeaseLoaderQueries);
  }

  /** 오래 갱신이 끊겼거나 토큰이 만료된 active 대여를 abandoned로 정리한다. */
  async markStaleActiveLeasesAbandoned(now: Date = new Date()): Promise<void> {
    const staleCutoff = new Date(now.getTime() - STALE_LEASE_TIMEOUT_MS);
    const wdb = this.getPuri("w");

    await wdb
      .table("token_leases")
      .where("status", "active")
      .whereRaw("(expires_at < ? OR COALESCE(last_reported_at, started_at) < ?)", [
        now,
        staleCutoff,
      ])
      .update({ status: "abandoned" });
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

    const rdb = this.getPuri("r");

    const rows = await rdb.from("token_leases").where("started_at", ">=", since).select({
      borrower: "token_leases.borrower",
      token_name: "token_leases.token_name",
      status: "token_leases.status",
      started_at: "token_leases.started_at",
      input_tokens: "token_leases.input_tokens",
      output_tokens: "token_leases.output_tokens",
      cache_read_tokens: "token_leases.cache_read_tokens",
      cache_creation_tokens: "token_leases.cache_creation_tokens",
      cost_usd: "token_leases.cost_usd",
      turn_count: "token_leases.turn_count",
    });

    const grouped = new Map<string, TokenLeaseSummaryPair>();
    let totalCostUsd = 0;
    let activeLeaseCount = 0;

    for (const row of rows) {
      const key = `${row.borrower}\0${row.token_name}`;

      const startedIso =
        row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at);

      const isActive = row.status === "active";

      totalCostUsd += row.cost_usd;

      if (isActive) activeLeaseCount += 1;

      const existing = grouped.get(key);

      if (existing) {
        existing.leaseCount += 1;

        if (isActive) existing.activeCount += 1;
        existing.turnCount += row.turn_count;
        existing.inputTokens += row.input_tokens;
        existing.outputTokens += row.output_tokens;
        existing.cacheReadTokens += row.cache_read_tokens;
        existing.cacheCreationTokens += row.cache_creation_tokens;
        existing.costUsd += row.cost_usd;

        if (startedIso > existing.lastUsedAt) {
          existing.lastUsedAt = startedIso;
        }
      } else {
        grouped.set(key, {
          borrower: row.borrower,
          tokenName: row.token_name,
          leaseCount: 1,
          activeCount: isActive ? 1 : 0,
          turnCount: row.turn_count,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheCreationTokens: row.cache_creation_tokens,
          costUsd: row.cost_usd,
          lastUsedAt: startedIso,
        });
      }
    }

    const pairs = [...grouped.values()].toSorted((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;

      if (b.leaseCount !== a.leaseCount) return b.leaseCount - a.leaseCount;

      return b.lastUsedAt.localeCompare(a.lastUsedAt);
    });

    return {
      days,
      totalCostUsd,
      totalLeaseCount: rows.length,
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

    const rdb = this.getPuri("r");

    const existing = await rdb
      .from("token_leases")
      .where("id", parsedInput.leaseId)
      .select({
        id: "token_leases.id",
        status: "token_leases.status",
        session_id: "token_leases.session_id",
      })
      .first();

    if (!existing) {
      throw new NotFoundException(SD("error.entityNotFound")("TokenLease", parsedInput.leaseId));
    }

    const agg = aggregateLeaseModelUsages(parsedInput.modelUsages);
    const nextStatus = existing.status === "ended" ? "ended" : "active";
    const now = new Date();

    const wdb = this.getPuri("w");
    await wdb
      .table("token_leases")
      .where("id", parsedInput.leaseId)
      .update({
        status: nextStatus,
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
      });

    return {
      leaseId: parsedInput.leaseId,
      status: nextStatus,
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
