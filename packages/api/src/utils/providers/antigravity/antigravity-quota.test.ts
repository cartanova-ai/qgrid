import { beforeEach, describe, expect, it, vi } from "vitest";

import { type AgyUsageSnapshot, AntigravityAuthRequiredError } from "./agy-cli";
import {
  invalidateAntigravityQuota,
  peekAntigravityQuota,
  readAntigravityQuota,
  refreshAntigravityQuota,
} from "./antigravity-quota";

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
      fiveHour: null,
      weekly: { utilizationPct: 25, resetsAt: "2026-09-08T08:58:43Z" },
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

  it("창이 여러 개면 가장 소진된 창을 게이트 값으로 삼고, 5h 와 weekly 는 창별로 따로 싣는다", async () => {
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
      fiveHour: { utilizationPct: 60, resetsAt: "2026-09-04T12:00:00Z" },
      weekly: { utilizationPct: 25, resetsAt: "2026-09-08T08:58:43Z" },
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

describe("peekAntigravityQuota / refreshAntigravityQuota (요청 경로 밖 갱신)", () => {
  beforeEach(() => invalidateAntigravityQuota(HOME));

  it("peek 은 프로브하지 않고, 스냅샷이 없으면 null, 있으면 나이와 상관없이 돌려준다", async () => {
    expect(peekAntigravityQuota(HOME)).toBeNull();
    await refreshAntigravityQuota(HOME, { probe: async () => snapshot(0.75), now: () => 1_000 });
    expect(peekAntigravityQuota(HOME, () => 1_000 + 600_000)).toMatchObject({
      kind: "ok",
      utilizationPct: 25,
      cacheAgeMs: 600_000,
    });
  });

  it("refresh 는 TTL 과 상관없이 프로브하고, 같은 HOME 의 동시 호출은 프로브 하나를 같이 기다린다", async () => {
    let finish: (value: AgyUsageSnapshot) => void = () => {};
    const probe = vi.fn(() => new Promise<AgyUsageSnapshot>((resolve) => (finish = resolve)));
    const first = refreshAntigravityQuota(HOME, { probe });
    const dashboard = readAntigravityQuota(HOME, { probe });
    finish(snapshot(0.5));
    await expect(Promise.all([first, dashboard])).resolves.toEqual([
      expect.objectContaining({ utilizationPct: 50 }),
      expect.objectContaining({ utilizationPct: 50 }),
    ]);
    expect(probe).toHaveBeenCalledTimes(1);

    await refreshAntigravityQuota(HOME, { probe: async () => snapshot(0.25) });
    expect(peekAntigravityQuota(HOME)).toMatchObject({ utilizationPct: 75 });
  });

  it("실패한 갱신은 마지막 스냅샷을 지우지 않는다", async () => {
    await refreshAntigravityQuota(HOME, { probe: async () => snapshot(0.5) });
    await refreshAntigravityQuota(HOME, {
      probe: async () => {
        throw new Error("network down");
      },
    });
    expect(peekAntigravityQuota(HOME)).toMatchObject({ kind: "ok", utilizationPct: 50 });
  });

  it("프로브 중 무효화가 연달아 와도 프로브는 하나만 돈다", async () => {
    let finish: (value: AgyUsageSnapshot) => void = () => {};
    const probe = vi.fn(() => new Promise<AgyUsageSnapshot>((resolve) => (finish = resolve)));
    const first = refreshAntigravityQuota(HOME, { probe });
    invalidateAntigravityQuota(HOME);
    const second = refreshAntigravityQuota(HOME, { probe });
    finish(snapshot(0));
    await Promise.all([first, second]);

    expect(probe).toHaveBeenCalledTimes(1);
    expect(peekAntigravityQuota(HOME)).toMatchObject({ utilizationPct: 100 });
  });
});
