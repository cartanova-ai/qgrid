/**
 * Antigravity quota — `/usage` 프로브의 60초 캐시.
 *
 * 계정(HOME)마다 캐시를 따로 둔다. 다른 provider 와 같은 60초 창을 쓰고, 생성 중 quota 소진
 * 오류가 나면 dispatcher 가 그 계정만 invalidate 해 다음 요청이 다시 조회한다. 미인증은 생성도 실패할 것이므로
 * 종류를 남겨 라우팅에서 fail-closed 로 다루고, 그 외 조회 실패는 기존 규칙대로 fail-open 이다.
 */
import {
  type AgyUsageSnapshot,
  AntigravityAuthRequiredError,
  geminiQuotaBuckets,
  probeAgyUsage,
  utilizationPctFromBucket,
} from "./agy-cli";

export type AntigravityQuotaResult =
  | {
      kind: "ok";
      /** Gemini 그룹 버킷 중 가장 소진된 창의 사용률. 게이트는 이 값을 본다(어느 창이든 넘으면 차단). */
      utilizationPct: number;
      resetsAt: string | null;
      cacheAgeMs: number;
    }
  | { kind: "lookup_failed"; reason: string }
  | { kind: "auth_required"; reason: string };

const QUOTA_CACHE_TTL_MS = 60_000;

const caches = new Map<string, { snapshot: AgyUsageSnapshot; cachedAt: number }>();

/** `home` 은 계정 HOME. 호스트 로그인은 서버 프로세스 HOME 을 키로 쓴다. */
export function invalidateAntigravityQuota(home: string): void {
  caches.delete(home);
}

function fromSnapshot(snapshot: AgyUsageSnapshot, cacheAgeMs: number): AntigravityQuotaResult {
  const buckets = geminiQuotaBuckets(snapshot);

  if (buckets.length === 0) {
    return { kind: "lookup_failed", reason: "gemini quota buckets unavailable" };
  }

  const worst = buckets.reduce((a, b) =>
    utilizationPctFromBucket(b) > utilizationPctFromBucket(a) ? b : a,
  );

  return {
    kind: "ok",
    utilizationPct: utilizationPctFromBucket(worst),
    resetsAt: worst.resetTime,
    cacheAgeMs,
  };
}

export async function readAntigravityQuota(
  home: string,
  opts: {
    probe?: () => Promise<AgyUsageSnapshot>;
    now?: () => number;
  } = {},
): Promise<AntigravityQuotaResult> {
  const now = opts.now ?? Date.now;
  const cache = caches.get(home);

  if (cache && now() - cache.cachedAt < QUOTA_CACHE_TTL_MS) {
    return fromSnapshot(cache.snapshot, Math.max(now() - cache.cachedAt, 0));
  }

  try {
    const snapshot = await (opts.probe ?? (() => probeAgyUsage({ home })))();
    caches.set(home, { snapshot, cachedAt: now() });

    return fromSnapshot(snapshot, 0);
  } catch (e) {
    if (e instanceof AntigravityAuthRequiredError) {
      caches.delete(home);

      return { kind: "auth_required", reason: e.message };
    }

    // 일시 장애면 이전 성공 스냅샷을 유지한다(Anthropic usage 캐시와 같은 태도).
    if (cache) return fromSnapshot(cache.snapshot, Math.max(now() - cache.cachedAt, 0));

    return { kind: "lookup_failed", reason: e instanceof Error ? e.message : String(e) };
  }
}
