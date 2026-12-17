import { randomUUID } from "node:crypto";

import { Sonamu } from "sonamu";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { TokenModel } from "./token.model";

const baseToken = {
  provider: "anthropic",
  credentials: {
    accessToken: "sk-ant-oat01-test",
    refreshToken: "sk-ant-ort01-test",
    expiresAt: Date.now() + 3_600_000,
    accountUuid: "acc-1",
    organizationUuid: "org-1",
  },
  name: "tok-A",
};

type MockPuri = {
  ubRegister: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn>;
};

function mockWritePuri() {
  const ubRegister = vi.fn();
  const ubUpsert = vi.fn(async () => [1]);
  const transaction = vi.fn(
    async (cb: (trx: { ubUpsert: typeof ubUpsert }) => Promise<number[]>) =>
      cb({ ubUpsert }),
  );
  vi.spyOn(TokenModel as unknown as { getPuri: (mode: "w") => MockPuri }, "getPuri")
    .mockReturnValue({ ubRegister, transaction });

  return { ubRegister, ubUpsert, transaction };
}

describe("TokenModel.save", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies 80% quota threshold to newly created tokens by default", async () => {
    const { ubRegister } = mockWritePuri();

    await TokenModel.save([baseToken]);

    expect(ubRegister).toHaveBeenCalledWith(
      "tokens",
      expect.objectContaining({ quota_threshold: 80 }),
    );
  });

  it("preserves explicit null quota threshold on newly created tokens", async () => {
    const { ubRegister } = mockWritePuri();

    await TokenModel.save([{ ...baseToken, quota_threshold: null }]);

    expect(ubRegister).toHaveBeenCalledWith(
      "tokens",
      expect.objectContaining({ quota_threshold: null }),
    );
  });

  it("does not inject a quota threshold into existing token updates", async () => {
    const { ubRegister } = mockWritePuri();

    await TokenModel.save([{ ...baseToken, id: 1 }]);

    const saved = ubRegister.mock.calls[0]?.[1];
    expect(saved).not.toHaveProperty("quota_threshold");
  });

  it("applies weight 1 to newly created tokens by default", async () => {
    const { ubRegister } = mockWritePuri();

    await TokenModel.save([baseToken]);

    expect(ubRegister).toHaveBeenCalledWith(
      "tokens",
      expect.objectContaining({ weight: 1 }),
    );
  });

  it("preserves an explicit create weight and does not inject weight into updates", async () => {
    const { ubRegister } = mockWritePuri();

    await TokenModel.save([{ ...baseToken, weight: 4 }, { ...baseToken, id: 1 }]);

    expect(ubRegister.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ weight: 4 }));
    expect(ubRegister.mock.calls[1]?.[1]).not.toHaveProperty("weight");
  });
});

describe("TokenModel.updateFields", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("updates only the supplied columns and returns the affected row count", async () => {
    const update = vi.fn().mockResolvedValue(1);
    const where = vi.fn(() => ({ update }));
    const table = vi.fn(() => ({ where }));
    const transaction = vi.fn(async (callback: (trx: { table: typeof table }) => Promise<number>) =>
      callback({ table }),
    );
    vi.spyOn(TokenModel as unknown as { getPuri: (mode: "w") => MockPuri }, "getPuri")
      .mockReturnValue({ transaction } as unknown as MockPuri);

    await expect(TokenModel.updateFields(1, { weight: 4 })).resolves.toBe(1);

    expect(table).toHaveBeenCalledWith("tokens");
    expect(where).toHaveBeenCalledWith("id", 1);
    expect(update).toHaveBeenCalledWith({ weight: 4 });
  });
});

describe("TokenModel.replaceByAccount", () => {
  beforeAll(async () => {
    await Sonamu.initForTesting();
  });

  it("replaces duplicate account rows while preserving routing settings and renewing login state", async () => {
    const accountUuid = randomUUID();
    const credentials = { ...baseToken.credentials, accountUuid };
    const ids = await TokenModel.save([
      {
        ...baseToken,
        name: `replace-first-${accountUuid}`,
        credentials,
        active: false,
        reauth_required: true,
        ord: 9,
        quota_threshold: null,
        weight: 7,
        keepalive_enabled: false,
      },
      { ...baseToken, name: `replace-second-${accountUuid}`, credentials, keepalive_enabled: true },
    ]);
    const refreshed = { ...credentials, accessToken: "refreshed-access-token" };
    try {
      await TokenModel.replaceByAccount("anthropic", { accountUuid, organizationUuid: "org-1" }, {
        ...baseToken,
        name: `replace-first-${accountUuid}`,
        credentials: refreshed,
      });
      const rows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
        accountUuid,
        organizationUuid: "org-1",
      });
      expect(rows).toHaveLength(1);
      expect(ids).not.toContain(rows[0]!.id);
      expect(rows[0]).toMatchObject({
        credentials: refreshed,
        active: true,
        reauth_required: false,
        ord: 9,
        quota_threshold: null,
        weight: 7,
        keepalive_enabled: true,
      });
    } finally {
      const rows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
        accountUuid,
        organizationUuid: "org-1",
      });
      await TokenModel.del(rows.map((row) => row.id));
    }
  });

  it("keeps the same person's logins to different organizations as separate tokens", async () => {
    const accountUuid = randomUUID();
    const personal = { ...baseToken.credentials, accountUuid, organizationUuid: `personal-${accountUuid}` };
    const team = { ...baseToken.credentials, accountUuid, organizationUuid: `team-${accountUuid}` };
    try {
      await TokenModel.replaceByAccount(
        "anthropic",
        { accountUuid, organizationUuid: personal.organizationUuid },
        { ...baseToken, name: `org-personal-${accountUuid}`, credentials: personal },
      );
      await TokenModel.replaceByAccount(
        "anthropic",
        { accountUuid, organizationUuid: team.organizationUuid },
        { ...baseToken, name: `org-team-${accountUuid}`, credentials: team },
      );

      const personalRows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
        accountUuid,
        organizationUuid: personal.organizationUuid,
      });
      const teamRows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
        accountUuid,
        organizationUuid: team.organizationUuid,
      });
      expect(personalRows.map((row) => row.credentials)).toEqual([personal]);
      expect(teamRows.map((row) => row.credentials)).toEqual([team]);
    } finally {
      for (const { organizationUuid } of [personal, team]) {
        const rows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
          accountUuid,
          organizationUuid,
        });
        await TokenModel.del(rows.map((row) => row.id));
      }
    }
  });

  it("keeps different people in the same organization as separate tokens", async () => {
    const organizationUuid = randomUUID();
    const first = { ...baseToken.credentials, accountUuid: `first-${organizationUuid}`, organizationUuid };
    const second = { ...baseToken.credentials, accountUuid: `second-${organizationUuid}`, organizationUuid };
    try {
      for (const [label, credentials] of [["first", first], ["second", second]] as const) {
        await TokenModel.replaceByAccount(
          "anthropic",
          { accountUuid: credentials.accountUuid, organizationUuid },
          { ...baseToken, name: `member-${label}-${organizationUuid}`, credentials },
        );
      }

      for (const credentials of [first, second]) {
        const rows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
          accountUuid: credentials.accountUuid,
          organizationUuid,
        });
        expect(rows.map((row) => row.credentials)).toEqual([credentials]);
      }
    } finally {
      for (const { accountUuid } of [first, second]) {
        const rows = await TokenModel.findByAccountIdentifier("A", "anthropic", {
          accountUuid,
          organizationUuid,
        });
        await TokenModel.del(rows.map((row) => row.id));
      }
    }
  });

  it("rolls back the deletion when the replacement violates a database constraint", async () => {
    const accountUuid = randomUUID();
    const original = {
      ...baseToken,
      name: `rollback-${accountUuid}`,
      credentials: { ...baseToken.credentials, accountUuid },
      quota_threshold: 42,
      weight: 3,
      ord: 8,
      keepalive_enabled: true,
    };
    const [id] = await TokenModel.save([original]);
    try {
      await expect(
        TokenModel.replaceByAccount("anthropic", { accountUuid, organizationUuid: "org-1" }, {
          ...original,
          provider: "x".repeat(21),
        }),
      ).rejects.toThrow();
      await expect(TokenModel.findById("A", id!)).resolves.toMatchObject(original);
    } finally {
      await TokenModel.del([id!]);
    }
  });

  it("loads every active or expired token when a pool exceeds 100 accounts", async () => {
    const suffix = randomUUID();
    const ids = await TokenModel.save(
      Array.from({ length: 101 }, (_, index) => ({
        ...baseToken,
        name: `pool-${suffix}-${index}`,
        credentials: { ...baseToken.credentials, accountUuid: suffix },
        reauth_required: true,
      })),
    );
    try {
      for (const rows of [
        await TokenModel.findActive("A"),
        await TokenModel.findActiveByProvider("A", "anthropic"),
        await TokenModel.findReauthRequired("A"),
        await TokenModel.findByAccountIdentifier("A", "anthropic", {
          accountUuid: suffix,
          organizationUuid: "org-1",
        }),
      ]) {
        expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining(ids));
      }
    } finally {
      await TokenModel.del(ids);
    }
  });
});

describe("TokenModel.findActiveByProviderAndName", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("active·provider·name 세 조건으로 단일 토큰을 조회한다", async () => {
    const where = vi.fn();
    const qb = { where };
    const row = { id: 7, active: true, ...baseToken };
    vi.spyOn(
      TokenModel as unknown as { getSubsetQueries: (subset: "A") => { qb: typeof qb } },
      "getSubsetQueries",
    ).mockReturnValue({ qb });
    const executeSubsetQuery = vi
      .spyOn(
        TokenModel as unknown as {
          executeSubsetQuery: (input: unknown) => Promise<{ rows: typeof row[] }>;
        },
        "executeSubsetQuery",
      )
      .mockResolvedValue({ rows: [row] });

    await expect(
      TokenModel.findActiveByProviderAndName("A", "anthropic", "anthropic/tok-A"),
    ).resolves.toBe(row);

    expect(where.mock.calls).toEqual([
      ["tokens.active", true],
      ["tokens.provider", "anthropic"],
      ["tokens.name", "anthropic/tok-A"],
    ]);
    expect(executeSubsetQuery).toHaveBeenCalledWith(
      expect.objectContaining({ subset: "A", qb, params: { num: 1, page: 1, queryMode: "list" } }),
    );
  });
});

describe("TokenModel.findReauthRequired", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("queries auth-dead tokens instead of every inactive token", async () => {
    const where = vi.fn();
    const orderBy = vi.fn();
    const qb = { where, orderBy };
    vi.spyOn(
      TokenModel as unknown as { getSubsetQueries: (subset: "A") => { qb: typeof qb } },
      "getSubsetQueries",
    ).mockReturnValue({ qb });
    vi.spyOn(
      TokenModel as unknown as {
        executeSubsetQuery: (input: unknown) => Promise<{ rows: unknown[] }>;
      },
      "executeSubsetQuery",
    ).mockResolvedValue({ rows: [] });

    await TokenModel.findReauthRequired("A");

    expect(where).toHaveBeenCalledWith("tokens.reauth_required", true);
    expect(where).not.toHaveBeenCalledWith("tokens.active", false);
  });
});

describe("TokenModel.markReauthRequired", () => {
  beforeAll(async () => {
    await Sonamu.initForTesting();
  });

  it("repairs legacy active expired tokens without changing healthy or manually inactive tokens", async () => {
    const ids = await TokenModel.save([
      { ...baseToken, name: "legacy-expired", active: true, reauth_required: true },
      { ...baseToken, name: "healthy", active: true, reauth_required: false },
      { ...baseToken, name: "manual-inactive", active: false, reauth_required: false },
    ]);
    try {
      await TokenModel.deactivateExpiredTokens();
      await TokenModel.deactivateExpiredTokens();
      const { rows } = await TokenModel.findMany("A", { id: ids, num: 3 });
      expect(rows.find((row) => row.id === ids[0])).toMatchObject({ active: false, reauth_required: true });
      expect(rows.find((row) => row.id === ids[1])).toMatchObject({ active: true, reauth_required: false });
      expect(rows.find((row) => row.id === ids[2])).toMatchObject({ active: false, reauth_required: false });
    } finally {
      await TokenModel.del(ids);
    }
  });

  it("deactivates every expired token and rejects stale credentials", async () => {
    const suffix = randomUUID();
    const tokens = [
      {
        ...baseToken,
        name: `auth-state-a-${suffix}`,
        credentials: { ...baseToken.credentials, accountUuid: `account-a-${suffix}` },
      },
      {
        ...baseToken,
        name: `auth-state-b-${suffix}`,
        credentials: { ...baseToken.credentials, accountUuid: `account-b-${suffix}` },
      },
    ];
    const ids = await TokenModel.save(tokens);

    try {
      await expect(
        TokenModel.markReauthRequired(ids[0]!, {
          ...tokens[0]!.credentials,
          accessToken: "stale-access-token",
        }),
      ).resolves.toEqual({
        marked: false,
        wasLastActive: false,
        staleCredentials: true,
      });

      const results = await Promise.all([
        TokenModel.markReauthRequired(ids[0]!, tokens[0]!.credentials),
        TokenModel.markReauthRequired(ids[1]!, tokens[1]!.credentials),
      ]);
      expect(results.every((result) => result.marked)).toBe(true);
      expect(results.filter((result) => result.wasLastActive)).toHaveLength(1);

      const { rows } = await TokenModel.findMany("A", { id: ids, num: 2 });
      expect(rows.every((row) => row.reauth_required)).toBe(true);
      expect(rows.filter((row) => row.active)).toHaveLength(0);

      await expect(
        TokenModel.markReauthRequired(ids[0]!, tokens[0]!.credentials),
      ).resolves.toEqual({
        marked: false,
        wasLastActive: false,
        staleCredentials: false,
      });

      const inactive = rows.find((row) => !row.active)!;
      const refreshedCredentials = {
        ...inactive.credentials,
        accessToken: "refreshed-access-token",
        refreshToken: "refreshed-refresh-token",
      };
      await TokenModel.save([
        {
          id: inactive.id,
          provider: inactive.provider,
          credentials: refreshedCredentials,
          name: inactive.name,
          reauth_required: false,
        },
      ]);
      await expect(
        TokenModel.markReauthRequired(inactive.id, inactive.credentials),
      ).resolves.toEqual({
        marked: false,
        wasLastActive: false,
        staleCredentials: true,
      });

      await expect(TokenModel.toggleActive(inactive.id)).resolves.toEqual({
        active: true,
        reauthRequired: false,
      });
      await TokenModel.toggleActive(inactive.id);
      await Promise.all([
        TokenModel.toggleActive(inactive.id),
        TokenModel.markReauthRequired(inactive.id, refreshedCredentials),
      ]);
      await expect(TokenModel.findById("A", inactive.id)).resolves.toMatchObject({
        active: false,
        reauth_required: true,
      });
    } finally {
      await TokenModel.del(ids);
    }
  });
});

describe("TokenModel.updateCredentialsIfUnchanged", () => {
  it("persists credentials only when current DB credentials match expectedCredentials", async () => {
    const suffix = randomUUID();
    const initial = {
      ...baseToken.credentials,
      accessToken: "initial-access",
      refreshToken: "initial-refresh",
      accountUuid: `update-if-unchanged-${suffix}`,
    };
    const [id] = await TokenModel.save([
      {
        ...baseToken,
        name: `conditional-update-${suffix}`,
        credentials: initial,
        reauth_required: true,
      },
    ]);

    try {
      const stale = { ...initial, refreshToken: "stale-refresh" };
      const firstNext = { ...initial, accessToken: "first-access", refreshToken: "first-refresh" };
      const secondNext = {
        ...initial,
        accessToken: "second-access",
        refreshToken: "second-refresh",
      };

      await expect(
        TokenModel.updateCredentialsIfUnchanged(id!, firstNext, stale),
      ).resolves.toBe(false);

      await expect(
        TokenModel.updateCredentialsIfUnchanged(id!, secondNext, initial),
      ).resolves.toBe(true);

      // Out-of-order older refresh attempting to overwrite newer rotated credentials is rejected.
      await expect(
        TokenModel.updateCredentialsIfUnchanged(id!, firstNext, initial),
      ).resolves.toBe(false);

      await expect(TokenModel.findById("A", id!)).resolves.toMatchObject({
        credentials: secondNext,
        reauth_required: false,
      });
    } finally {
      await TokenModel.del([id!]);
    }
  });
});
