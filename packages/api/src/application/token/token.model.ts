import { isDeepStrictEqual } from "node:util";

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
import { isProviderId, type ProviderId } from "../../utils/providers/common/provider-types";
import { type TokenSubsetKey, type TokenSubsetMapping } from "../sonamu.generated";
import { tokenLoaderQueries, tokenSubsetQueries } from "../sonamu.generated.sso";
import { type TokenCredentials, type TokenListParams, type TokenSaveParams } from "./token.types";

const logger = getLogger(["qgrid", "token"]);

const DEFAULT_QUOTA_THRESHOLD = 80;
const DEFAULT_WEIGHT = 1;
const TOKEN_AUTH_DEATH_LOCK_CLASS_ID = 719;

export type TokenUpdateFields = {
  name?: string;
  quota_threshold?: number | null;
  weight?: number;
  keepalive_enabled?: boolean;
};

// provider 별로 같은 계정을 식별하는 credentials JSONB 키들. 모든 키가 같아야 같은 계정이다.
// 재로그인 dedup 과 계정 조회가 함께 쓴다.
export const TOKEN_IDENTITY_KEYS = {
  // Anthropic 의 account 는 사람 단위라 개인·팀 조직이 같은 값을 쓴다. 조직까지 맞아야 같은 계정이다.
  anthropic: ["accountUuid", "organizationUuid"],
  // ChatGPT 의 account 는 이미 워크스페이스 단위다(사람은 chatgpt_user_id).
  openai: ["accountId"],
  grok: ["userId"],
  // `agy` 가 계정 식별자를 주지 않아 로그인 위치(HOME 슬롯)를 키로 둔다. 호스트 로그인 행은 슬롯이 없다.
  antigravity: ["slot"],
} as const satisfies Record<ProviderId, readonly string[]>;

export type TokenIdentityKey = (typeof TOKEN_IDENTITY_KEYS)[ProviderId][number];

/** 식별 키 → 값. 키 목록은 provider 의 TOKEN_IDENTITY_KEYS 와 정확히 같아야 한다. */
export type TokenIdentity = Readonly<Record<string, string>>;

export class UnknownTokenProviderError extends Error {
  readonly provider: string;

  constructor(provider: string) {
    super(`Unknown token provider: ${provider}`);
    this.name = "UnknownTokenProviderError";
    this.provider = provider;
  }
}

export function tokenIdentityKeys(provider: string): readonly TokenIdentityKey[] {
  if (!isProviderId(provider)) throw new UnknownTokenProviderError(provider);

  return TOKEN_IDENTITY_KEYS[provider];
}

/**
 * identity 를 provider 의 키 순서대로 [키, 값] 쌍으로 펼친다. SQL 에 들어가는 키는 상수에서만
 * 오고, 키가 빠지거나 남거나 값이 비면 호출부 버그라 던진다(빈 값으로 매칭하면 dedup 이 엉뚱한 행을 지운다).
 */
function identityPairs(provider: string, identity: TokenIdentity): [TokenIdentityKey, string][] {
  const keys = tokenIdentityKeys(provider);
  const known = new Set<string>(keys);
  const extra = Object.keys(identity).filter((key) => !known.has(key));

  if (extra.length > 0) {
    throw new Error(`${provider} identity has unknown keys: ${extra.join(", ")}`);
  }

  return keys.map((key) => {
    const value = identity[key];

    if (!value) throw new Error(`${provider} identity is missing ${key}`);

    return [key, value];
  });
}

function applyCreateDefaults(sp: TokenSaveParams): TokenSaveParams {
  if (sp.id !== undefined) return sp;
  const withDefaults: TokenSaveParams = { ...sp };

  if (sp.quota_threshold === undefined) withDefaults.quota_threshold = DEFAULT_QUOTA_THRESHOLD;

  if (sp.weight === undefined) withDefaults.weight = DEFAULT_WEIGHT;

  return withDefaults;
}

class TokenModelClass extends BaseModelClass<
  TokenSubsetKey,
  TokenSubsetMapping,
  typeof tokenSubsetQueries,
  typeof tokenLoaderQueries
> {
  constructor() {
    super("Token", tokenSubsetQueries, tokenLoaderQueries);
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"], resourceName: "Token" })
  async findById<T extends TokenSubsetKey>(subset: T, id: number): Promise<TokenSubsetMapping[T]> {
    const { rows } = await this.findMany(subset, { id, num: 1, page: 1, queryMode: "list" });

    if (!rows[0]) {
      throw new NotFoundException(SD("error.entityNotFound")("Token", id));
    }

    return rows[0];
  }

  async findOne<T extends TokenSubsetKey>(
    subset: T,
    listParams: TokenListParams,
  ): Promise<TokenSubsetMapping[T] | null> {
    const { rows } = await this.findMany(subset, {
      ...listParams,
      num: 1,
      page: 1,
      queryMode: "list",
    });

    return rows[0] ?? null;
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"], resourceName: "Tokens" })
  async findMany<T extends TokenSubsetKey, LP extends TokenListParams>(
    subset: T,
    rawParams?: LP,
  ): Promise<ListResult<LP, TokenSubsetMapping[T]>> {
    const params = {
      num: 24,
      page: 1,
      search: "id" as const,
      orderBy: "ord-asc" as const,
      ...rawParams,
    } satisfies TokenListParams;

    const { qb } = this.getSubsetQueries(subset);

    if (params.id) {
      qb.whereIn("tokens.id", asArray(params.id));
    }

    if (params.search && params.keyword && params.keyword.length > 0) {
      if (params.search === "id") {
        qb.where("tokens.id", Number(params.keyword));
      } else if (params.search === "name") {
        qb.where("tokens.name", "like", `%${params.keyword}%`);
      } else {
        throw new BadRequestException(SD("error.unknownSearchField")(params.search));
      }
    }

    if (params.orderBy) {
      if (params.orderBy === "id-desc") {
        qb.orderBy("tokens.id", "desc");
      } else if (params.orderBy === "ord-asc") {
        qb.orderBy("tokens.ord", "asc");
        qb.orderBy("tokens.id", "asc");
      } else {
        exhaustive(params.orderBy);
      }
    }

    return this.executeSubsetQuery({ subset, qb, params });
  }

  async findByAccountIdentifier<T extends TokenSubsetKey>(
    subset: T,
    provider: string,
    identity: TokenIdentity,
  ): Promise<TokenSubsetMapping[T][]> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.provider", provider);

    for (const [key, value] of identityPairs(provider, identity)) {
      qb.whereRaw(`tokens.credentials->>'${key}' = ?`, [value]);
    }

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 0, page: 1, queryMode: "list" },
    });

    return result.rows;
  }

  async findByProvider<T extends TokenSubsetKey>(
    subset: T,
    provider: string,
  ): Promise<TokenSubsetMapping[T][]> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.provider", provider);

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 0, page: 1, queryMode: "list" },
    });

    return result.rows;
  }

  async findActiveByProvider<T extends TokenSubsetKey>(
    subset: T,
    provider: string,
  ): Promise<TokenSubsetMapping[T][]> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.active", true);
    qb.where("tokens.provider", provider);
    qb.orderBy("tokens.ord", "asc");
    qb.orderBy("tokens.id", "asc");

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 0, page: 1, queryMode: "list" },
    });

    return result.rows;
  }

  async findActiveByProviderAndName<T extends TokenSubsetKey>(
    subset: T,
    provider: string,
    name: string,
  ): Promise<TokenSubsetMapping[T] | undefined> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.active", true);
    qb.where("tokens.provider", provider);
    qb.where("tokens.name", name);

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 1, page: 1, queryMode: "list" },
    });

    return result.rows[0];
  }

  /** active 여부와 무관한 (provider, name) 조회. unique index 가 있어 최대 한 행이다. */
  async findByProviderAndName<T extends TokenSubsetKey>(
    subset: T,
    provider: string,
    name: string,
  ): Promise<TokenSubsetMapping[T] | undefined> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.provider", provider);
    qb.where("tokens.name", name);

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 1, page: 1, queryMode: "list" },
    });

    return result.rows[0];
  }

  /** 실제 인증 만료가 확인돼 재로그인이 필요한 토큰들. 수동 비활성화는 제외한다. */
  async findReauthRequired<T extends TokenSubsetKey>(subset: T): Promise<TokenSubsetMapping[T][]> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.reauth_required", true);
    qb.orderBy("tokens.name", "asc");

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 0, page: 1, queryMode: "list" },
    });

    return result.rows;
  }

  async findActive<T extends TokenSubsetKey>(subset: T): Promise<TokenSubsetMapping[T][]> {
    const { qb } = this.getSubsetQueries(subset);
    qb.where("tokens.active", true);

    const result = await this.executeSubsetQuery({
      subset,
      qb,
      params: { num: 0, page: 1, queryMode: "list" },
    });

    return result.rows;
  }

  async save(spa: TokenSaveParams[]): Promise<number[]> {
    const wdb = this.getPuri("w");
    spa.forEach((sp) => {
      wdb.ubRegister("tokens", applyCreateDefaults(sp));
    });

    return wdb.transaction(async (trx) => {
      return trx.ubUpsert("tokens");
    });
  }

  async updateFields(id: number, fields: TokenUpdateFields): Promise<number> {
    const wdb = this.getPuri("w");

    return wdb.transaction((trx) => trx.table("tokens").where("id", id).update(fields));
  }

  async toggleActive(id: number): Promise<{ active: boolean; reauthRequired: boolean } | null> {
    const wdb = this.getPuri("w");

    return wdb.transaction(async (trx) => {
      const token = await trx
        .from("tokens")
        .select({ active: "active", reauth_required: "reauth_required" })
        .where("id", id)
        .forUpdate()
        .first();

      if (!token) return null;

      if (!token.active && token.reauth_required) {
        return { active: false, reauthRequired: true };
      }

      const active = !token.active;
      await trx.from("tokens").where("id", id).update({ active });

      return { active, reauthRequired: false };
    });
  }

  /**
   * 같은 계정의 기존 토큰을 지우고 새로 저장한다(로그인·재로그인 공통 경로).
   *
   * provider 응답에 계정 식별자가 없으면 dedup 자체가 불가능하므로 경고만 남기고
   * 중복 제거 없이 저장한다(죽은 row 가 남는다).
   */
  async replaceByAccount(
    provider: string,
    identity: TokenIdentity | undefined,
    saveParams: TokenSaveParams,
  ): Promise<void> {
    const pairs = identity ? identityPairs(provider, identity) : undefined;
    await this.getPuri("w").transaction(async (trx) => {
      let replacement = saveParams;

      if (pairs) {
        const query = trx
          .from("tokens")
          .select({
            id: "id",
            quota_threshold: "quota_threshold",
            weight: "weight",
            ord: "ord",
            keepalive_enabled: "keepalive_enabled",
          })
          .where("provider", provider);

        for (const [key, value] of pairs) {
          query.whereRaw(`credentials->>'${key}' = ?`, [value]);
        }

        const oldEntries = await query.orderBy("id", "asc").forUpdate();

        const first = oldEntries[0];

        if (first) {
          replacement = {
            ...saveParams,
            quota_threshold:
              saveParams.quota_threshold === undefined
                ? first.quota_threshold
                : saveParams.quota_threshold,
            weight: saveParams.weight ?? first.weight,
            ord: saveParams.ord ?? first.ord,
            keepalive_enabled:
              saveParams.keepalive_enabled ?? oldEntries.some((entry) => entry.keepalive_enabled),
          };
          await trx
            .from("tokens")
            .whereIn(
              "id",
              oldEntries.map((entry) => entry.id),
            )
            .delete();
        }
      } else {
        logger.warn(
          `${provider} login without account identifier: dedup skipped for ${saveParams.name ?? "unnamed"}`,
        );
      }

      trx.ubRegister("tokens", applyCreateDefaults(replacement));
      await trx.ubUpsert("tokens");
    });
  }

  /**
   * Record confirmed expiry and remove the token from routing atomically.
   * The last active token is also deactivated; its notification is urgent.
   */
  async markReauthRequired(
    id: number,
    expectedCredentials: TokenCredentials,
  ): Promise<{ marked: boolean; wasLastActive: boolean; staleCredentials: boolean }> {
    const wdb = this.getPuri("w");

    return wdb.transaction(async (trx) => {
      const token = await trx
        .from("tokens")
        .select({
          provider: "provider",
          credentials: "credentials",
          reauth_required: "reauth_required",
        })
        .where("id", id)
        .forUpdate()
        .first();

      if (!token || token.reauth_required) {
        return { marked: false, wasLastActive: false, staleCredentials: false };
      }

      if (!isDeepStrictEqual(token.credentials, expectedCredentials)) {
        return { marked: false, wasLastActive: false, staleCredentials: true };
      }

      await trx.knex.raw("SELECT pg_advisory_xact_lock(?, hashtext(?))", [
        TOKEN_AUTH_DEATH_LOCK_CLASS_ID,
        token.provider,
      ]);

      const updated = await trx.knex.raw<{ rows: { was_last_active: boolean }[] }>(
        `WITH previous AS (
           SELECT active AND NOT EXISTS (
             SELECT 1 FROM tokens peer
             WHERE peer.provider = tokens.provider AND peer.active
               AND NOT peer.reauth_required AND peer.id <> tokens.id
           ) AS was_last_active FROM tokens WHERE id = ?
         )
         UPDATE tokens
         SET reauth_required = true,
             active = false
         WHERE id = ? AND reauth_required = false
         RETURNING (SELECT was_last_active FROM previous) AS was_last_active`,
        [id, id],
      );

      const marked = updated.rows[0];

      if (!marked) return { marked: false, wasLastActive: false, staleCredentials: false };

      if (marked.was_last_active) {
        logger.error(`deactivated expired token ${id}: no usable provider tokens remain`);
      }

      return { marked: true, wasLastActive: marked.was_last_active, staleCredentials: false };
    });
  }

  /** Repair rows retained by the former last-active exception before pool reconciliation. */
  async deactivateExpiredTokens(): Promise<void> {
    await this.getPuri("w")
      .table("tokens")
      .where("reauth_required", true)
      .where("active", true)
      .update({ active: false });
  }

  /**
   * Persist refreshed credentials only when the row still exists and (if supplied) still holds
   * `expectedCredentials`, preventing an out-of-order refresh from overwriting newer tokens.
   */
  async updateCredentialsIfUnchanged(
    id: number,
    nextCredentials: TokenCredentials,
    expectedCredentials?: TokenCredentials,
  ): Promise<boolean> {
    const wdb = this.getPuri("w");

    return wdb.transaction(async (trx) => {
      const token = await trx
        .from("tokens")
        .select({ credentials: "credentials" })
        .where("id", id)
        .forUpdate()
        .first();

      if (!token) return false;

      if (
        expectedCredentials !== undefined &&
        !isDeepStrictEqual(token.credentials, expectedCredentials)
      ) {
        return false;
      }

      await trx.knex.raw(
        "UPDATE tokens SET credentials = ?::jsonb, reauth_required = false WHERE id = ?",
        [JSON.stringify(nextCredentials), id],
      );

      return true;
    });
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async reorder(ids: number[]): Promise<{ done: boolean }> {
    if (ids.length === 0) return { done: true };

    const deduped = new Map<number, number>();

    for (let i = 0; i < ids.length; i++) {
      deduped.set(ids[i]!, i);
    }

    const entries = [...deduped.entries()];
    const BATCH_SIZE = 10_000;
    const wdb = this.getPuri("w");

    const runBatches = async (knex: typeof wdb.knex) => {
      for (let offset = 0; offset < entries.length; offset += BATCH_SIZE) {
        const batch = entries.slice(offset, offset + BATCH_SIZE);
        const placeholders = batch.map(() => "(?::int, ?::int)").join(", ");
        const bindings: number[] = [];

        for (const [id, ord] of batch) {
          bindings.push(id, ord);
        }

        await knex.raw(
          `UPDATE tokens AS t SET ord = v.ord FROM (VALUES ${placeholders}) AS v(id, ord) WHERE t.id = v.id`,
          bindings,
        );
      }
    };

    if (entries.length <= BATCH_SIZE) {
      await runBatches(wdb.knex);
    } else {
      await wdb.transaction(async (trx) => {
        await runBatches(trx.knex);
      });
    }

    return { done: true };
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async del(ids: number[]): Promise<number> {
    const wdb = this.getPuri("w");
    await wdb.transaction(async (trx) => {
      return trx.table("tokens").whereIn("tokens.id", ids).delete();
    });

    return ids.length;
  }
}

export const TokenModel = new TokenModelClass();
