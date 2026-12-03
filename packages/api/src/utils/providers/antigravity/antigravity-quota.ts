/**
 * Antigravity quota — 계정(HOME)별 `/usage` 프로브 스냅샷.
 *
 *  - 라우팅 게이트는 프로브하지 않고 `peekAntigravityQuota` 로 마지막 스냅샷만 읽는다. 스냅샷은
 *    dispatcher 의 60초 갱신 루프가 `refreshAntigravityQuota` 로 채운다.
 *  - 대시보드는 `readAntigravityQuota` 로 읽는다. 스냅샷이 60초보다 오래됐으면 그때 프로브한다.
 *  - 한 HOME 의 프로브는 동시에 하나만 돈다. 갱신 루프와 대시보드가 겹쳐도 `agy` 를 두 번 띄우지 않는다.
 *  - 미인증은 생성도 실패할 것이므로 종류를 남겨 호출자가 reauth_required 로 기록하게 하고,
 *    그 외 조회 실패는 이전 성공 스냅샷을 유지한다.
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

/** 갱신 루프가 채운 스냅샷에서 나온 결과. 미인증은 스냅샷을 지우므로 여기에 나오지 않는다. */
export type AntigravityQuotaPeek = Exclude<AntigravityQuotaResult, { kind: "auth_required" }>;

export interface AntigravityQuotaProbeOptions {
  probe?: () => Promise<AgyUsageSnapshot>;
  now?: () => number;
}

const QUOTA_CACHE_TTL_MS = 60_000;

const caches = new Map<string, { snapshot: AgyUsageSnapshot; cachedAt: number }>();
const inflight = new Map<string, Promise<AntigravityQuotaResult>>();

/**
 * `home` 은 계정 HOME. 호스트 로그인은 서버 프로세스 HOME 을 키로 쓴다. 진행 중인 프로브는 버리지
 * 않는다. quota 소진이 몰려 무효화가 연달아 와도 프로브가 하나로 모인다.
 */
export function invalidateAntigravityQuota(home: string): void {
  caches.delete(home);
}

function fromSnapshot(snapshot: AgyUsageSnapshot, cacheAgeMs: number): AntigravityQuotaPeek {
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

/** 마지막 스냅샷을 나이와 상관없이 돌려준다. 프로브하지 않으며, 스냅샷이 아직 없으면 null 이다. */
export function peekAntigravityQuota(
  home: string,
  now: () => number = Date.now,
): AntigravityQuotaPeek | null {
  const cache = caches.get(home);

  return cache ? fromSnapshot(cache.snapshot, Math.max(now() - cache.cachedAt, 0)) : null;
}

/** 스냅샷이 60초 안이면 그것을, 아니면 프로브해서 돌려준다(대시보드). */
export async function readAntigravityQuota(
  home: string,
  opts: AntigravityQuotaProbeOptions = {},
): Promise<AntigravityQuotaResult> {
  const now = opts.now ?? Date.now;
  const cache = caches.get(home);

  if (cache && now() - cache.cachedAt < QUOTA_CACHE_TTL_MS) {
    return fromSnapshot(cache.snapshot, Math.max(now() - cache.cachedAt, 0));
  }

  return refreshAntigravityQuota(home, opts);
}

/** 나이와 상관없이 프로브한다. 같은 HOME 의 프로브가 진행 중이면 그 결과를 같이 기다린다. */
export function refreshAntigravityQuota(
  home: string,
  opts: AntigravityQuotaProbeOptions = {},
): Promise<AntigravityQuotaResult> {
  const running = inflight.get(home);

  if (running) return running;

  const probing = probeQuota(home, opts).finally(() => inflight.delete(home));

  inflight.set(home, probing);

  return probing;
}

async function probeQuota(
  home: string,
  opts: AntigravityQuotaProbeOptions,
): Promise<AntigravityQuotaResult> {
  const now = opts.now ?? Date.now;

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
    const last = caches.get(home);

    if (last) return fromSnapshot(last.snapshot, Math.max(now() - last.cachedAt, 0));

    return { kind: "lookup_failed", reason: e instanceof Error ? e.message : String(e) };
  }
}
