import { beforeEach, describe, expect, it, vi } from "vitest";

import { type AgyUsageSnapshot, AntigravityAuthRequiredError } from "./agy-cli";
import { invalidateAntigravityQuota, readAntigravityQuota } from "./antigravity-quota";

function snapshot(remaining: number): AgyUsageSnapshot {
  return {
    groups: [
      {
        name: "Gemini Models",
        description: null,
        buckets: [
          {
            id: "gemini-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: remaining,
            resetTime: "2026-09-08T08:58:43Z",
          },
        ],
      },
    ],
  };
}

const HOME = "/home/qgrid/agy/a";

describe("readAntigravityQuota (60초 캐시)", () => {
  beforeEach(() => invalidateAntigravityQuota(HOME));

  it("프로브 결과를 weekly 사용률로 바꾸고 TTL 안에서는 재조회하지 않는다", async () => {
    const probe = vi.fn(async () => snapshot(0.75));
    let now = 1_000_000;
    const first = await readAntigravityQuota(HOME, { probe, now: () => now });
    expect(first).toEqual({
      kind: "ok",
      utilizationPct: 25,
      resetsAt: "2026-09-08T08:58:43Z",
      cacheAgeMs: 0,
    });
    now += 30_000;
    const second = await readAntigravityQuota(HOME, { probe, now: () => now });
    expect(second).toMatchObject({ kind: "ok", cacheAgeMs: 30_000 });
    expect(probe).toHaveBeenCalledTimes(1);

    now += 31_000;
    await readAntigravityQuota(HOME, { probe, now: () => now });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("invalidate 는 캐시를 폐기한다", async () => {
    const probe = vi.fn(async () => snapshot(1));
    await readAntigravityQuota(HOME, { probe });
    await readAntigravityQuota(HOME, { probe });
    expect(probe).toHaveBeenCalledTimes(1);
    invalidateAntigravityQuota(HOME);
    await readAntigravityQuota(HOME, { probe });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("미인증은 종류를 남기고 캐시를 비운다(fail-closed 재료)", async () => {
    let now = 2_000_000;
    await readAntigravityQuota(HOME, { probe: async () => snapshot(1), now: () => now });
    now += 61_000;
    const auth = await readAntigravityQuota(HOME, {
      probe: async () => {
        throw new AntigravityAuthRequiredError();
      },
      now: () => now,
    });
    expect(auth.kind).toBe("auth_required");
    const after = await readAntigravityQuota(HOME, {
      probe: async () => {
        throw new Error("network down");
      },
      now: () => now,
    });
    expect(after).toEqual({ kind: "lookup_failed", reason: "network down" });
  });

  it("일시 조회 실패는 이전 스냅샷을 유지하고, 없으면 lookup_failed 다(fail-open 재료)", async () => {
    let now = 5_000_000;
    await readAntigravityQuota(HOME, { probe: async () => snapshot(0.5), now: () => now });
    now += 61_000;
    const stale = await readAntigravityQuota(HOME, {
      probe: async () => {
        throw new Error("network down");
      },
      now: () => now,
    });
    expect(stale).toMatchObject({ kind: "ok", utilizationPct: 50, cacheAgeMs: 61_000 });

    invalidateAntigravityQuota(HOME);
    const failed = await readAntigravityQuota(HOME, {
      probe: async () => {
        throw new Error("network down");
      },
    });
    expect(failed).toEqual({ kind: "lookup_failed", reason: "network down" });
  });

  it("Gemini 버킷이 하나도 없으면 lookup_failed", async () => {
    const result = await readAntigravityQuota(HOME, { probe: async () => ({ groups: [] }) });
    expect(result).toEqual({ kind: "lookup_failed", reason: "gemini quota buckets unavailable" });
  });

  it("창이 여러 개면 가장 소진된 창을 게이트 값으로 삼는다", async () => {
    const multi: AgyUsageSnapshot = {
      groups: [
        {
          name: "Gemini Models",
          description: null,
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.75, resetTime: "2026-09-08T08:58:43Z" },
            { id: "gemini-5h", name: "5 Hour Limit Remaining", window: "5h", remainingFraction: 0.4, resetTime: "2026-09-04T12:00:00Z" },
          ],
        },
      ],
    };
    const result = await readAntigravityQuota(HOME, { probe: async () => multi });
    expect(result).toEqual({
      kind: "ok",
      utilizationPct: 60,
      resetsAt: "2026-09-04T12:00:00Z",
      cacheAgeMs: 0,
    });
  });

  it("계정 HOME 마다 캐시를 따로 둔다", async () => {
    const probeA = vi.fn(async () => snapshot(0.5));
    const probeB = vi.fn(async () => snapshot(0.9));
    invalidateAntigravityQuota("/home/qgrid/agy/b");
    await expect(readAntigravityQuota(HOME, { probe: probeA })).resolves.toMatchObject({
      utilizationPct: 50,
    });
    await expect(
      readAntigravityQuota("/home/qgrid/agy/b", { probe: probeB }),
    ).resolves.toMatchObject({ utilizationPct: 10 });
    invalidateAntigravityQuota("/home/qgrid/agy/b");
    await readAntigravityQuota(HOME, { probe: probeA });
    expect(probeA).toHaveBeenCalledTimes(1);
  });
});
