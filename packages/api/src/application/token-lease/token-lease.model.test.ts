import { randomUUID } from "node:crypto";

import { Sonamu } from "sonamu";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as oauth from "../qgrid/oauth";
import { TokenModel } from "../token/token.model";
import { TokenLeaseModel } from "./token-lease.model";

describe("TokenLeaseModel", () => {
  beforeAll(async () => {
    await Sonamu.initForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts, reports, finishes, and summarizes a token lease end-to-end", async () => {
    const suffix = randomUUID().slice(0, 8);
    const tokenName = `anthropic/lease-test-${suffix}`;
    const borrower = `tester-${suffix}`;

    const [tokenId] = await TokenModel.save([
      {
        provider: "anthropic",
        name: tokenName,
        active: true,
        reauth_required: false,
        credentials: {
          accessToken: `sk-ant-oat01-lease-test-${suffix}`,
          refreshToken: `sk-ant-ort01-lease-test-${suffix}`,
          expiresAt: Date.now() + 6 * 60 * 60 * 1000,
          accountUuid: `acc-${suffix}`,
          organizationUuid: `org-${suffix}`,
        },
      },
    ]);

    const fetchUsageMock = vi
      .spyOn(oauth, "fetchUsageWithMeta")
      .mockResolvedValueOnce({
        data: {
          five_hour: { utilization: 14, resets_at: "2026-12-09T10:00:00Z" },
          seven_day: { utilization: 25, resets_at: "2026-12-15T00:00:00Z" },
        },
        cachedAt: Date.now(),
      })
      .mockResolvedValueOnce({
        data: {
          five_hour: { utilization: 21, resets_at: "2026-12-09T10:00:00Z" },
          seven_day: { utilization: 26, resets_at: "2026-12-15T00:00:00Z" },
        },
        cachedAt: Date.now(),
      });
    const invalidateSpy = vi.spyOn(oauth, "invalidateAnthropicQuotaUsage");

    let leaseId: number | undefined;
    try {
      const started = await TokenLeaseModel.start({
        borrower,
        tokenName: `lease-test-${suffix}`,
        hostname: "test-mac",
        cwd: "/tmp/project",
        sessionId: `sess-${suffix}`,
      });
      leaseId = started.leaseId;

      expect(started.tokenId).toBe(tokenId);
      expect(started.tokenName).toBe(tokenName);
      expect(started.startFiveHourPct).toBe(14);
      expect(started.startSevenDayPct).toBe(25);

      const reported = await TokenLeaseModel.report({
        leaseId,
        modelUsages: [
          {
            model: "claude-opus-5-5",
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 20_000,
            cacheCreationTokens: 5_000,
            cacheCreation5mTokens: 0,
            cacheCreation1hTokens: 5_000,
            turnCount: 2,
          },
        ],
      });
      expect(reported.status).toBe("active");
      expect(reported.costUsd).toBeGreaterThan(0);

      const finished = await TokenLeaseModel.finish({
        leaseId,
        exitCode: 0,
        modelUsages: [
          {
            model: "claude-opus-5-5",
            inputTokens: 2_000,
            outputTokens: 1_200,
            cacheReadTokens: 40_000,
            cacheCreationTokens: 5_000,
            cacheCreation5mTokens: 0,
            cacheCreation1hTokens: 5_000,
            turnCount: 4,
          },
        ],
      });

      expect(finished.status).toBe("ended");
      expect(finished.endFiveHourPct).toBe(21);
      expect(finished.endSevenDayPct).toBe(26);
      expect(finished.costUsd).toBeGreaterThan(reported.costUsd);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(fetchUsageMock).toHaveBeenCalledTimes(2);

      const list = await TokenLeaseModel.findMany("A", { id: leaseId, num: 1 });
      expect(list.rows).toHaveLength(1);
      expect(list.rows[0]).toMatchObject({
        id: leaseId,
        borrower,
        token_name: tokenName,
        status: "ended",
        start_five_hour_pct: 14,
        end_five_hour_pct: 21,
        turn_count: 4,
        exit_code: 0,
      });
      expect(list.rows[0]?.model_usage).toHaveLength(1);

      const summary = await TokenLeaseModel.summary({ days: 7 });
      const pair = summary.pairs.find(
        (p) => p.borrower === borrower && p.tokenName === tokenName,
      );
      expect(pair).toMatchObject({
        borrower,
        tokenName,
        leaseCount: 1,
        activeCount: 0,
        turnCount: 4,
        costUsd: finished.costUsd,
      });
    } finally {
      if (leaseId !== undefined) {
        await TokenLeaseModel.getPuri("w").table("token_leases").where("id", leaseId).delete();
      }
      if (tokenId !== undefined) {
        await TokenModel.del([tokenId]);
      }
    }
  });
});
