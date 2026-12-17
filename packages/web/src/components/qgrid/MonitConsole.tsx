import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import RefreshIcon from "~icons/lucide/refresh-cw";

import { cacheHitRate } from "@/lib/cost";
import { type MonitSearch } from "@/routes/monit";
import { type MonitLogChunk, type MonitLogEntry } from "@/services/monit/monit.types";
import { MonitService } from "@/services/services.generated";

const POLL_INTERVAL_MS = 1_000;
const STALE_AFTER_MS = 5_000;

// 재시작이 누적돼도 클라이언트 메모리가 무한히 자라지 않도록 미러를 캡한다.
const MIRROR_CAP = 4_000;

// 바닥에서 이 거리 안이면 라이브 출력을 따라가는 중으로 본다.
const SCROLL_END_THRESHOLD_PX = 80;

type LineItem =
  | { kind: "log"; key: number; entry: MonitLogEntry }
  | { kind: "restart"; key: number; processStartedAt: number }
  | { kind: "dropped"; key: number; count: number };

const NO_ITEMS: readonly LineItem[] = [];

type MonitSnapshot = {
  items: readonly LineItem[];
  processStartedAt: number;
  vitals: MonitLogChunk["vitals"];
  inFlightSamples: readonly number[];
};

// 폴링한 청크를 React 상태 밖에서 누적한다. query 함수가 청크를 합치고 불변 스냅샷을 돌려주므로
// 렌더링은 query 데이터만 읽는다.
class MonitLogMirror {
  private cursor: number | undefined;
  private epoch: number | undefined;
  private lastKey = 0;
  private items: readonly LineItem[] = NO_ITEMS;
  private inFlightSamples: readonly number[] = [];

  async poll(): Promise<MonitSnapshot> {
    const chunk = await MonitService.monitLogs(this.cursor);

    this.merge(chunk);
    // 폴(1초)마다 한 샘플.
    this.inFlightSamples = appendSample(this.inFlightSamples, chunk.vitals.openaiInFlight);

    return {
      items: this.items,
      processStartedAt: chunk.processStartedAt,
      vitals: chunk.vitals,
      inFlightSamples: this.inFlightSamples,
    };
  }

  private nextKey(): number {
    this.lastKey += 1;

    return this.lastKey;
  }

  private merge(chunk: MonitLogChunk): void {
    let base = this.items;
    const appended: LineItem[] = [];

    if (this.epoch !== undefined && chunk.processStartedAt !== this.epoch) {
      // 서버 재시작 — seq 공간이 리셋됐으므로 미러도 리셋한다 (AE1).
      base = NO_ITEMS;
      appended.push({
        kind: "restart",
        key: this.nextKey(),
        processStartedAt: chunk.processStartedAt,
      });
    } else if (chunk.dropped > 0) {
      appended.push({ kind: "dropped", key: this.nextKey(), count: chunk.dropped });
    }

    this.epoch = chunk.processStartedAt;
    this.cursor = chunk.nextCursor;

    const lastSeq = base.findLast((item): item is LineItem & { kind: "log" } => item.kind === "log")
      ?.entry.seq;

    for (const entry of chunk.entries) {
      // 커서가 중복을 막지만, 경계 중복은 방어적으로 한 번 더 거른다 (AE4).
      if (lastSeq !== undefined && entry.seq <= lastSeq) continue;
      appended.push({ kind: "log", key: this.nextKey(), entry });
    }

    if (appended.length === 0) return;
    const next = [...base, ...appended];

    this.items = next.length > MIRROR_CAP ? next.slice(-MIRROR_CAP) : next;
  }
}

const LEVEL_RANK = new Map<string, number>(
  Object.entries({
    trace: 0,
    debug: 1,
    info: 2,
    warning: 3,
    error: 4,
    fatal: 5,
  }),
);

const LEVEL_LABEL = new Map<string, string>(
  Object.entries({
    trace: "TRC",
    debug: "DBG",
    info: "INF",
    warning: "WRN",
    error: "ERR",
    fatal: "FTL",
  }),
);

const TIME_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatTime(epochMs: number): string {
  return TIME_FORMATTER.format(new Date(epochMs));
}

function categoryLabel(category: string[]): string {
  return category.join("·");
}

// 폴링(1초)마다 한 샘플 — 2분 창이면 추세를 읽기에 충분하고 메모리는 상수다.
const SPARK_CAP = 120;

function appendSample(samples: readonly number[], value: number): number[] {
  return [...samples, value].slice(-SPARK_CAP);
}

// 인라인 스파크라인 — 값의 절대 눈금은 옆의 숫자가 맡고, 여기는 추세만 그린다.
// 단일 시리즈라 범례 불필요, 색은 중립(sand)로 두고 상태색은 숫자 쪽이 표현한다.
const SPARK_WIDTH = 56;
const SPARK_HEIGHT = 14;

function Sparkline({ values }: { values: readonly number[] }) {
  if (values.length < 2) return null;
  const width = SPARK_WIDTH;
  const height = SPARK_HEIGHT;
  const max = Math.max(...values, 1);
  const step = width / (SPARK_CAP - 1);
  const startX = width - (values.length - 1) * step;

  const points = values
    .map((v, i) => {
      const x = startX + i * step;
      // 1px 여백을 위·아래로 확보해 0/최댓값 라인이 잘리지 않게 한다.
      const y = height - 1 - (v / max) * (height - 2);

      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0"
      aria-hidden="true"
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        className="text-sand-300"
      />
    </svg>
  );
}

// 토큰별 쿼터 게이지 — dispatcher 의 60초 캐시 스냅샷이라 실측 지연이 있을 수 있다.
// 채움색은 평상시 중립, threshold 도달/차단 시에만 상태색(caution)을 쓴다.
function QuotaGauge({
  usedPercent,
  threshold,
  blocked,
}: {
  usedPercent: number | null;
  threshold: number | null;
  blocked: boolean;
}) {
  if (usedPercent === null) return null;
  const clamped = Math.max(0, Math.min(usedPercent, 100));
  const over = blocked || (threshold !== null && usedPercent >= threshold);

  return (
    <span className="inline-flex items-center gap-1">
      <span className="relative inline-block h-[4px] w-9 overflow-hidden rounded-full bg-sand-100">
        <span
          className={clsx(
            "absolute inset-y-0 left-0 rounded-full",
            over ? "bg-caution-500" : "bg-sand-400",
          )}
          style={{ width: `${clamped}%` }}
        />
        {threshold !== null && (
          <span
            className="absolute inset-y-0 w-px bg-sand-500"
            style={{ left: `${Math.min(threshold, 100)}%` }}
          />
        )}
      </span>
      <span
        className={clsx(
          "font-mono text-[10px] tabular-nums",
          over ? "font-semibold text-caution-500" : "text-sand-500",
        )}
      >
        {Math.round(usedPercent)}%
      </span>
    </span>
  );
}

const EMPTY_SAMPLES: readonly number[] = [];

// 정적 서버 정보·1시간 통계·라이브 vitals 를 로그 목록과 분리해 1초/30초 갱신이
// 4,000줄 로그 뷰포트 재조정을 유발하지 않게 한다.
function MonitVitalsHeader({
  vitals,
  inFlightSamples,
}: {
  vitals: MonitLogChunk["vitals"] | undefined;
  inFlightSamples: readonly number[];
}) {
  // 프로세스 정적 정보 — 폴링 없이 1회. 라이브 카운트는 로그 폴링에 편승해 도착한다.
  const infoQuery = useQuery({ ...MonitService.monitInfoQueryOptions(), staleTime: Infinity });
  const info = infoQuery.data;

  // 최근 1시간 집계 — request_logs 를 타므로 로그 폴링(1초)과 분리해 30초 주기.
  const statsQuery = useQuery({
    ...MonitService.monitStatsQueryOptions(),
    refetchInterval: 30_000,
    retry: false,
  });

  const stats = statsQuery.data;

  return (
    <>
      {info && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-sand-100 bg-sand-50/60 px-4 py-2 text-[11px] text-sand-600 sm:px-5">
          <span>
            server <span className="font-mono text-sand-800">{info.serverUrl}</span>
          </span>
          <span>
            db{" "}
            <span className="font-mono text-sand-800">
              {info.dbHost}/{info.dbName}
            </span>
          </span>
          <span>
            openai transport{" "}
            <span className="font-mono text-sand-800">{info.openai.transport}</span>
          </span>
          {vitals && (
            <>
              <span className="inline-flex items-center gap-1.5">
                openai in-flight{" "}
                <span className="font-mono text-sand-800">{vitals.openaiInFlight}</span>
                <Sparkline values={inFlightSamples} />
              </span>
              {vitals.anthropicTokenCount > 0 && (
                <span>
                  anthropic running{" "}
                  <span className="font-mono text-sand-800">{vitals.anthropicInFlight}</span>
                </span>
              )}
            </>
          )}
          {/* providerStatsSince 는 최근 1시간에 행이 있던 provider 만 내려준다. */}
          {stats?.providers.map((p) => (
            <span key={p.provider} className="text-sand-500">
              1h {p.provider} <span className="font-mono text-sand-700">{p.requests}</span> req
              {p.errors > 0 && (
                <>
                  {" · "}
                  <span className="font-mono font-semibold text-caution-500">{p.errors}</span> err
                </>
              )}
              {" · hit "}
              <span className="font-mono text-sand-700">
                {cacheHitRate({
                  input_tokens: p.inputTokens,
                  cache_read_tokens: p.cacheReadTokens,
                })}
              </span>
            </span>
          ))}
        </div>
      )}

      {vitals &&
        (vitals.openaiQuotaByToken.length > 0 || vitals.anthropicTokenNames.length > 0) && (
          <div className="space-y-1.5 border-b border-sand-100 px-4 py-2.5 sm:px-5">
            {vitals.openaiQuotaByToken.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-[4.5rem] shrink-0 text-[10px] font-medium uppercase tracking-[0.08em] text-sand-400">
                  openai
                </span>
                {vitals.openaiQuotaByToken.map((quota) => {
                  const quotaTitle =
                    quota.usedPercent === null
                      ? "quota not sampled yet"
                      : `quota ${Math.round(quota.usedPercent)}%${
                          quota.threshold !== null ? ` / threshold ${quota.threshold}%` : ""
                        }${quota.resetsAt ? ` · resets ${formatTime(quota.resetsAt)}` : ""}`;

                  return (
                    <span
                      key={quota.name}
                      title={`${quota.name} · ${quotaTitle}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-sand-200 bg-white px-2 py-1"
                    >
                      <span className="font-mono text-[11px] text-sand-600">
                        {quota.name.split("/").pop()}
                      </span>
                      <QuotaGauge
                        usedPercent={quota.usedPercent}
                        threshold={quota.threshold}
                        blocked={quota.blocked}
                      />
                      {quota.blocked && (
                        <span className="rounded-full bg-caution-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-caution-500">
                          quota
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
            {vitals.anthropicTokenNames.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-[4.5rem] shrink-0 text-[10px] font-medium uppercase tracking-[0.08em] text-sand-400">
                  anthropic
                </span>
                {vitals.anthropicTokenNames.map((name) => (
                  <span
                    key={name}
                    title={name}
                    className="inline-flex items-baseline rounded-md border border-sand-200 bg-white px-2 py-1 font-mono text-[11px] text-sand-600"
                  >
                    {name.split("/").pop()}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
    </>
  );
}

// 새 로그 줄이 없을 때는 items 참조가 유지되므로 memo 로 4,000줄 diff 를 건너뛴다.
const MonitLogViewport = memo(function MonitLogViewport({
  items,
  level,
  hasFirstData,
  firstLoadFailed,
  processStartedAt,
  errorMessage,
  onRetry,
}: {
  items: readonly LineItem[];
  level: MonitSearch["level"];
  hasFirstData: boolean;
  firstLoadFailed: boolean;
  processStartedAt: number | undefined;
  errorMessage: string | undefined;
  onRetry: () => void;
}) {
  const visible = useMemo(() => {
    if (level === "all") return items;

    return items.filter((item) => {
      if (item.kind !== "log") return true;

      switch (level) {
        case "warn":
          return (LEVEL_RANK.get(item.entry.level) ?? 2) >= 3;
        case "error":
          return (LEVEL_RANK.get(item.entry.level) ?? 2) >= 4;
        default:
          return true;
      }
    });
  }, [items, level]);

  const parentRef = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  // 스크롤 이벤트마다 아래 layout effect 를 다시 돌리지 않도록 추적 여부를 ref 로도 둔다.
  const followRef = useRef(true);

  const handleScroll = () => {
    const element = parentRef.current;

    if (!element) return;

    const following =
      element.scrollHeight - element.scrollTop - element.clientHeight <= SCROLL_END_THRESHOLD_PX;

    followRef.current = following;
    setAtEnd(following);
  };

  const scrollToEnd = () => {
    const element = parentRef.current;

    if (element) element.scrollTop = element.scrollHeight;
  };

  // 라이브 출력을 따라가는 중이면 새 줄이 그려진 직후 바닥에 고정한다.
  useLayoutEffect(() => {
    const element = parentRef.current;

    if (element && followRef.current && visible.length > 0) {
      element.scrollTop = element.scrollHeight;
    }
  }, [visible]);

  return (
    <div className="relative">
      <div
        ref={parentRef}
        onScroll={handleScroll}
        role="log"
        aria-label="Server process logs"
        tabIndex={0}
        className="main-scroll h-[calc(100vh-232px)] min-h-[320px] overflow-y-auto bg-sand-900 px-4 py-3 font-mono text-[12px] leading-[1.6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sienna-400"
      >
        {firstLoadFailed ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-sand-400">
            <p className="text-[12px]">
              Could not reach the qgrid server — is it running?
              {errorMessage && (
                <span className="block text-center text-[11px] text-sand-500">{errorMessage}</span>
              )}
            </p>
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 rounded-md border border-sand-600 px-2.5 py-1.5 text-[11px] font-medium text-sand-300 transition-colors hover:bg-sand-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sienna-400"
            >
              <RefreshIcon className="size-3" />
              Retry now
            </button>
          </div>
        ) : !hasFirstData ? (
          <div className="flex h-full items-center justify-center text-[12px] text-sand-500">
            Connecting to server logs…
          </div>
        ) : visible.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[12px] text-sand-500">
            {items.length === 0
              ? `No log lines yet — waiting for activity since ${
                  processStartedAt !== undefined ? formatTime(processStartedAt) : "startup"
                }.`
              : "No lines match the current filters."}
          </div>
        ) : (
          // 미러는 MIRROR_CAP 줄로 제한된다. 화면 밖 줄은 content-visibility 로 렌더링을 건너뛴다.
          <div className="w-full">
            {visible.map((item) => (
              <div
                key={item.key}
                className="[content-visibility:auto] [contain-intrinsic-size:auto_20px]"
              >
                <LogLine item={item} />
              </div>
            ))}
          </div>
        )}
      </div>

      {hasFirstData && !firstLoadFailed && !atEnd && (
        <button
          type="button"
          onClick={scrollToEnd}
          className="absolute bottom-4 right-5 inline-flex items-center gap-1.5 rounded-full border border-sand-600 bg-sand-800/90 px-3 py-1.5 text-[11px] font-medium text-sand-200 shadow-lg backdrop-blur transition-colors hover:bg-sand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sienna-400"
        >
          ↓ Jump to live
        </button>
      )}
    </div>
  );
});

export function MonitConsole({
  search,
  onSearchChange,
}: {
  search: MonitSearch;
  onSearchChange: (next: MonitSearch) => void;
}) {
  const [mirror] = useState(() => new MonitLogMirror());
  const [staleAt, setStaleAt] = useState(0);

  const query = useQuery({
    // 안정된 queryKey — 커서를 key 에 실으면 커서가 바뀔 때마다 즉시 refetch 되어
    // 1초 간격이 붕괴한다. 커서는 미러가 들고 있다.
    queryKey: ["Monit", "monitLogs"],
    queryFn: () => mirror.poll(),
    refetchInterval: POLL_INTERVAL_MS,
    retry: false,
    // 스냅샷은 미러가 새로 만들므로 4,000줄을 매 폴마다 깊게 비교할 필요가 없다.
    structuralSharing: false,
  });

  const snapshot = query.data;
  const items = snapshot?.items ?? NO_ITEMS;
  const vitals = snapshot?.vitals;
  const processStartedAt = snapshot?.processStartedAt;
  const lastUpdated = query.dataUpdatedAt;

  // stale 판정 — 2초 주기 interval 대신 마지막 갱신 시각 기준으로 단발 timeout 만 예약한다.
  useEffect(() => {
    if (lastUpdated <= 0) return;

    const remaining = Math.max(0, lastUpdated + STALE_AFTER_MS - Date.now());
    const timer = window.setTimeout(() => setStaleAt(lastUpdated), remaining);

    return () => window.clearTimeout(timer);
  }, [lastUpdated]);

  const isStale =
    items.length > 0 && (query.isRefetchError || (lastUpdated > 0 && staleAt === lastUpdated));

  const refetchRef = useRef(query.refetch);
  useEffect(() => {
    refetchRef.current = query.refetch;
  }, [query.refetch]);

  const handleRetry = useCallback(() => {
    void refetchRef.current();
  }, []);

  const hasFirstData = lastUpdated > 0;
  const firstLoadFailed = !hasFirstData && query.isError;
  const errorMessage = query.error instanceof Error ? query.error.message : undefined;

  return (
    <section className="panel overflow-hidden">
      <header className="panel-header flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 sm:px-5">
        <h2 className="text-[13px] font-semibold tracking-[-0.01em] text-sand-800">Server logs</h2>
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-sand-700">
          <span
            className={clsx(
              "size-1.5 rounded-full",
              isStale || firstLoadFailed
                ? "bg-danger-400"
                : "bg-sienna-500 motion-safe:animate-pulse",
            )}
          />
          {firstLoadFailed ? "Disconnected" : isStale ? "Stale" : hasFirstData ? "Live" : "…"}
        </span>
        {processStartedAt !== undefined && (
          <span className="text-[11px] text-sand-500">
            ephemeral · resets on restart · since {formatTime(processStartedAt)}
          </span>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="segmented-control inline-flex" role="tablist" aria-label="Log filter">
            {(
              [
                { value: "all", label: "All" },
                { value: "warn", label: "Warn+" },
                { value: "error", label: "Err+" },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                data-active={search.level === option.value}
                onClick={() => onSearchChange({ ...search, level: option.value })}
                className="rounded-[6px] px-2.5 py-1 text-[11px] font-medium text-sand-500 transition-colors hover:text-sand-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sienna-300 data-[active=true]:text-sand-900"
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <MonitVitalsHeader
        vitals={vitals}
        inFlightSamples={snapshot?.inFlightSamples ?? EMPTY_SAMPLES}
      />

      <MonitLogViewport
        items={items}
        level={search.level}
        hasFirstData={hasFirstData}
        firstLoadFailed={firstLoadFailed}
        processStartedAt={processStartedAt}
        errorMessage={errorMessage}
        onRetry={handleRetry}
      />
    </section>
  );
}

// 폴링마다 목록 전체가 다시 렌더링되므로 바뀌지 않은 줄은 건너뛴다.
const LogLine = memo(function LogLine({ item }: { item: LineItem }) {
  if (item.kind === "restart") {
    return (
      <div className="py-1 text-center text-[11px] text-caution-400">
        ── process restarted · {formatTime(item.processStartedAt)} ──
      </div>
    );
  }

  if (item.kind === "dropped") {
    return (
      <div className="py-1 text-center text-[11px] italic text-sand-500">
        ── {item.count} lines dropped (buffer overflow) ──
      </div>
    );
  }

  const { entry } = item;

  return (
    <div className="whitespace-pre-wrap break-words text-sand-200">
      <span className="text-sand-500">{formatTime(entry.timestamp)}</span>{" "}
      <span
        className={clsx(
          "font-semibold",
          entry.level === "fatal" || entry.level === "error"
            ? "text-danger-400"
            : entry.level === "warning"
              ? "text-caution-400"
              : "text-sand-400",
        )}
      >
        {LEVEL_LABEL.get(entry.level) ?? entry.level.slice(0, 3).toUpperCase()}
      </span>{" "}
      <span className="text-sienna-300">{categoryLabel(entry.category)}</span>{" "}
      <span>{entry.text}</span>
    </div>
  );
});
