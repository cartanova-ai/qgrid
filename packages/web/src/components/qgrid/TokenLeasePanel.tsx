import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, memo, useCallback, useEffect, useMemo, useState } from "react";
import CheckIcon from "~icons/lucide/check";
import ChevronDownIcon from "~icons/lucide/chevron-down";
import ChevronLeftIcon from "~icons/lucide/chevron-left";
import ChevronRightIcon from "~icons/lucide/chevron-right";
import CopyIcon from "~icons/lucide/copy";
import RefreshIcon from "~icons/lucide/refresh-cw";
import TerminalIcon from "~icons/lucide/terminal";
import XIcon from "~icons/lucide/x";

import { cacheHitRate, formatMicroUsd, microUsdToUsd } from "@/lib/cost";
import { type LeasesSearch } from "@/routes/leases";
import { TokenLeaseService } from "@/services/services.generated";
import { type TokenLeaseSubsetMapping } from "@/services/sonamu.generated";

type LeaseRow = TokenLeaseSubsetMapping["A"];

const PAGE_SIZE = 30;

const DAY_OPTIONS = [
  { days: 1 as const, label: "24시간" },
  { days: 7 as const, label: "7일" },
  { days: 30 as const, label: "30일" },
];

// Single-hue lightness ramp using declared @theme tokens (no literal hex colors).
const SERIES_COLORS = [
  "var(--color-sienna-700)",
  "var(--color-sienna-500)",
  "var(--color-sienna-400)",
  "var(--color-sienna-300)",
  "var(--color-sand-400)",
  "var(--color-sand-300)",
] as const;

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sienna-500 active:translate-y-px";

interface QuotaChange {
  text: string;
  tone: string;
}

interface BarSegment {
  seriesKey: string;
  seriesLabel: string;
  costUsd: number;
  turnCount: number;
  leaseCount: number;
  color: string;
  borrower: string;
  tokenName: string;
}

interface BarRowData {
  rowKey: string;
  rowLabel: string;
  rowTitle: string;
  totalCostUsd: number;
  activeCount: number;
  segments: BarSegment[];
}

interface HoveredSegment {
  rowLabel: string;
  seriesLabel: string;
  costUsd: number;
  sharePct: number;
  turnCount: number;
  leaseCount: number;
}

function shortTokenName(tokenName: string): string {
  const slash = tokenName.indexOf("/");

  return slash === -1 ? tokenName : tokenName.slice(slash + 1);
}

function shortModelName(model: string): string {
  return model
    .replace(/^anthropic\//, "")
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "");
}

function formatHeroCost(microUsd: number): string {
  const usd = microUsdToUsd(microUsd);

  if (usd >= 100) return `$${usd.toFixed(1)}`;

  if (usd >= 1) return `$${usd.toFixed(2)}`;

  if (usd >= 0.01) return `$${usd.toFixed(3)}`;

  return `$${usd.toFixed(4)}`;
}

function formatAxisCost(microUsd: number): string {
  const usd = microUsdToUsd(microUsd);

  if (usd === 0) return "$0";

  if (usd >= 10) return `$${usd.toFixed(0)}`;

  if (usd >= 1) return `$${usd.toFixed(2)}`;

  return `$${usd.toFixed(3)}`;
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;

  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;

  return String(value);
}

function formatNum(n: number): string {
  return n.toLocaleString();
}

function formatDateTime(value: Date | string | null | undefined): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(d.getTime())) return "—";

  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");

  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatDuration(start: Date | string, end: Date | string | null | undefined): string {
  const startMs = (start instanceof Date ? start : new Date(start)).getTime();
  const endMs = end ? (end instanceof Date ? end : new Date(end)).getTime() : Date.now();

  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return "—";

  const secs = Math.round((endMs - startMs) / 1000);

  if (secs < 60) return `${secs}초`;
  const mins = Math.floor(secs / 60);

  if (mins < 60) return `${mins}분`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;

  return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
}

function formatQuotaChange(
  startPct: number | null,
  endPct: number | null,
  startResetsAt: string | null,
  endResetsAt: string | null,
  isActive: boolean,
): QuotaChange {
  if (startPct === null && endPct === null) return { text: "—", tone: "text-sand-400" };

  if (startPct !== null && endPct === null) {
    return {
      text: isActive ? `시작 ${startPct}%` : `${startPct}% → —`,
      tone: "text-sand-500",
    };
  }

  if (startPct === null && endPct !== null) {
    return { text: `— → ${endPct}%`, tone: "text-sand-500" };
  }

  const s = startPct!;
  const e = endPct!;

  // Anthropic /api/oauth/usage의 resets_at은 같은 윈도우에서도 호출마다 초 단위 jitter가 생긴다.
  const startResetMs = startResetsAt ? Date.parse(startResetsAt) : Number.NaN;
  const endResetMs = endResetsAt ? Date.parse(endResetsAt) : Number.NaN;

  const resetsShifted =
    !Number.isNaN(startResetMs) &&
    !Number.isNaN(endResetMs) &&
    Math.abs(endResetMs - startResetMs) > 5 * 60 * 1000;

  if (resetsShifted || e < s) {
    return { text: `${s}% → ${e}% (리셋)`, tone: "text-sand-400" };
  }

  const delta = e - s;
  const text = delta > 0 ? `${s}% → ${e}% (+${delta})` : `${s}% → ${e}%`;

  return { text, tone: delta > 0 ? "text-caution-500 font-medium" : "text-sand-600" };
}

function leaseModelText(row: LeaseRow): string {
  const first = row.model_usage?.[0]?.model;

  if (!first) return "—";
  const extra = (row.model_usage?.length ?? 0) - 1;

  return extra > 0 ? `${shortModelName(first)} +${extra}` : shortModelName(first);
}

/** 데이터 끝(오른쪽)에만 최대 2px 라운드를 적용한 SVG 사각형 경로. */
function segmentPath(x: number, y: number, w: number, h: number, roundRight: boolean): string {
  const r = roundRight ? Math.min(2, w / 2, h / 2) : 0;

  if (r <= 0) {
    return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
  }

  return [
    `M${x},${y}`,
    `H${x + w - r}`,
    `Q${x + w},${y} ${x + w},${y + r}`,
    `V${y + h - r}`,
    `Q${x + w},${y + h} ${x + w - r},${y + h}`,
    `H${x}`,
    "Z",
  ].join(" ");
}

function StatusText({ status }: { status: LeaseRow["status"] }) {
  if (status === "active") {
    return <span className="text-xs font-medium text-sage-600">진행 중</span>;
  }

  if (status === "abandoned") {
    return <span className="text-xs text-sand-400">미보고</span>;
  }

  return <span className="text-xs text-sand-500">종료</span>;
}

function LoadingSkeleton() {
  return (
    <div className="panel px-6 py-6 sm:px-8 space-y-8" aria-busy="true" aria-label="불러오는 중">
      <div className="flex items-center justify-between">
        <div className="h-8 w-44 rounded-lg bg-sand-100 motion-safe:animate-pulse" />
        <div className="h-8 w-36 rounded-lg bg-sand-100 motion-safe:animate-pulse" />
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-6 pb-6 border-b border-sand-200/70">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={`stat-skel-${i}`} className="space-y-2">
            <div className="h-8 w-24 rounded bg-sand-100 motion-safe:animate-pulse" />
            <div className="h-3.5 w-20 rounded bg-sand-100 motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
      <div className="space-y-3 pb-6 border-b border-sand-200/70">
        <div className="h-4 w-32 rounded bg-sand-100 motion-safe:animate-pulse" />
        <div className="h-5 w-4/5 rounded bg-sand-100 motion-safe:animate-pulse" />
        <div className="h-5 w-2/5 rounded bg-sand-100 motion-safe:animate-pulse" />
      </div>
      <div className="space-y-2.5">
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={`row-skel-${i}`}
            className="h-9 rounded bg-sand-100 motion-safe:animate-pulse"
          />
        ))}
      </div>
    </div>
  );
}

interface LegendItem {
  key: string;
  label: string;
  color: string;
  costUsd: number;
}

const LeaseBarRows = memo(function LeaseBarRows({
  barRows,
  groupBy,
  filterToken,
  filterBorrower,
  maxRowCost,
  chartWidth,
  setTrackEl,
  onToggleToken,
  onToggleBorrower,
  onTogglePair,
  onHover,
}: {
  barRows: BarRowData[];
  groupBy: LeasesSearch["groupBy"];
  filterToken: string | undefined;
  filterBorrower: string | undefined;
  maxRowCost: number;
  chartWidth: number;
  setTrackEl: (el: HTMLDivElement | null) => void;
  onToggleToken: (tokenName: string) => void;
  onToggleBorrower: (borrower: string) => void;
  onTogglePair: (borrower: string, tokenName: string) => void;
  onHover: (segment: HoveredSegment | null) => void;
}) {
  return (
    <div className="space-y-1">
      {barRows.map((row, rowIndex) => {
        const rowSelected =
          groupBy === "token"
            ? filterToken === row.rowKey && !filterBorrower
            : filterBorrower === row.rowKey && !filterToken;

        const rowHeight = 22;
        const gapPx = 2;
        const totalScale = maxRowCost > 0 ? maxRowCost : 1;
        const usableWidth = Math.max(1, chartWidth - 2);

        // Compute pixel rectangles for each segment along the 0..maxRowCost axis
        const segmentRects: Array<{
          seg: BarSegment;
          x: number;
          w: number;
          isLast: boolean;
        }> = [];

        let cursorX = 0;

        for (let i = 0; i < row.segments.length; i++) {
          const seg = row.segments[i];
          const isLast = i === row.segments.length - 1;
          const rawW = (seg.costUsd / totalScale) * usableWidth;
          const w = seg.costUsd > 0 ? Math.max(3, rawW - (isLast ? 0 : gapPx)) : 0;

          if (w > 0) {
            segmentRects.push({ seg, x: cursorX, w, isLast });
            cursorX += w + gapPx;
          }
        }

        return (
          <div
            key={row.rowKey}
            className="grid grid-cols-[6.5rem_minmax(0,1fr)_4.75rem] items-center gap-3 h-9"
          >
            <button
              type="button"
              title={row.rowTitle}
              onClick={() =>
                groupBy === "token" ? onToggleToken(row.rowKey) : onToggleBorrower(row.rowKey)
              }
              className={`text-left text-[13px] truncate transition-colors cursor-pointer ${
                rowSelected
                  ? "font-semibold text-sienna-600"
                  : "font-medium text-sand-800 hover:text-sienna-600"
              } ${FOCUS_RING}`}
            >
              {row.rowLabel}
            </button>

            <div
              ref={rowIndex === 0 ? setTrackEl : undefined}
              className="relative h-full flex items-center"
            >
              {/* Vertical hairline gridlines at 0%, 50%, 100% */}
              <div
                className="pointer-events-none absolute inset-y-0 left-0 w-px bg-sand-200"
                aria-hidden="true"
              />
              <div
                className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-sand-200/70"
                aria-hidden="true"
              />
              <div
                className="pointer-events-none absolute inset-y-0 right-0 w-px bg-sand-200/70"
                aria-hidden="true"
              />

              <svg
                width={chartWidth}
                height={rowHeight}
                viewBox={`0 0 ${chartWidth} ${rowHeight}`}
                role="img"
                aria-label={`${row.rowLabel} 총 ${formatMicroUsd(row.totalCostUsd)}`}
                className="relative z-10 block w-full overflow-visible"
              >
                {segmentRects.map(({ seg, x, w, isLast }) => {
                  const segSelected =
                    filterBorrower === seg.borrower && filterToken === seg.tokenName;

                  const dimmed =
                    (filterBorrower !== undefined || filterToken !== undefined) &&
                    !segSelected &&
                    !rowSelected;

                  const sharePct =
                    row.totalCostUsd > 0 ? Math.round((seg.costUsd / row.totalCostUsd) * 100) : 0;

                  return (
                    <path
                      key={seg.seriesKey}
                      d={segmentPath(x, 1, w, rowHeight - 2, isLast)}
                      fill={seg.color}
                      opacity={dimmed ? 0.35 : 1}
                      role="button"
                      tabIndex={0}
                      aria-label={`${row.rowLabel} ${seg.seriesLabel} ${formatMicroUsd(seg.costUsd)} (${sharePct}%)`}
                      className="cursor-pointer transition-opacity focus-visible:outline-2 focus-visible:outline-sienna-600"
                      onMouseEnter={() =>
                        onHover({
                          rowLabel: row.rowLabel,
                          seriesLabel: seg.seriesLabel,
                          costUsd: seg.costUsd,
                          sharePct,
                          turnCount: seg.turnCount,
                          leaseCount: seg.leaseCount,
                        })
                      }
                      onMouseLeave={() => onHover(null)}
                      onFocus={() =>
                        onHover({
                          rowLabel: row.rowLabel,
                          seriesLabel: seg.seriesLabel,
                          costUsd: seg.costUsd,
                          sharePct,
                          turnCount: seg.turnCount,
                          leaseCount: seg.leaseCount,
                        })
                      }
                      onBlur={() => onHover(null)}
                      onClick={() => onTogglePair(seg.borrower, seg.tokenName)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onTogglePair(seg.borrower, seg.tokenName);
                        }
                      }}
                    />
                  );
                })}
              </svg>
            </div>

            <div
              className="text-right text-[13px] font-medium tabular-nums text-sand-800 whitespace-nowrap"
              title={formatMicroUsd(row.totalCostUsd)}
            >
              {formatHeroCost(row.totalCostUsd)}
            </div>
          </div>
        );
      })}

      {/* X-axis tick row aligned directly under bar tracks */}
      <div className="grid grid-cols-[6.5rem_minmax(0,1fr)_4.75rem] items-center gap-3 pt-1">
        <span />
        <div className="flex items-center justify-between text-[11px] tabular-nums text-sand-400">
          <span>$0</span>
          <span>{formatAxisCost(Math.round(maxRowCost / 2))}</span>
          <span>{formatAxisCost(maxRowCost)}</span>
        </div>
        <span />
      </div>
    </div>
  );
});

// hover·리사이즈 상태를 차트 영역 안에 가둬 마우스 이동이 상위 패널과 대여 이력 표를 다시 그리지 않게 한다.
function LeaseBreakdownChart({
  barRows,
  legendItems,
  maxRowCost,
  groupBy,
  filterToken,
  filterBorrower,
  onGroupByChange,
  onToggleToken,
  onToggleBorrower,
  onTogglePair,
}: {
  barRows: BarRowData[];
  legendItems: LegendItem[];
  maxRowCost: number;
  groupBy: LeasesSearch["groupBy"];
  filterToken: string | undefined;
  filterBorrower: string | undefined;
  onGroupByChange: (next: LeasesSearch["groupBy"]) => void;
  onToggleToken: (tokenName: string) => void;
  onToggleBorrower: (borrower: string) => void;
  onTogglePair: (borrower: string, tokenName: string) => void;
}) {
  const [hovered, setHovered] = useState<HoveredSegment | null>(null);
  const [chartWidth, setChartWidth] = useState(640);
  const [trackEl, setTrackEl] = useState<HTMLDivElement | null>(null);

  // SVG 막대 트랙의 실제 픽셀 폭을 추적해 2px 간격과 2px 끝단 라운드가 왜곡되지 않게 한다.
  useEffect(() => {
    if (!trackEl || typeof ResizeObserver === "undefined") return;

    const update = () => {
      const next = Math.max(160, Math.floor(trackEl.getBoundingClientRect().width));
      setChartWidth(next);
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(trackEl);

    return () => observer.disconnect();
  }, [trackEl]);

  return (
    <section aria-label="대여 비중 차트" className="py-6 border-b border-sand-200/80 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-[15px] font-semibold text-sand-900">
            {groupBy === "token" ? "토큰별 대여 비중" : "사용자별 대여 비중"}
          </h2>
          <div
            className="segmented-control inline-flex items-center"
            role="group"
            aria-label="집계 기준"
          >
            <button
              type="button"
              data-active={groupBy === "token"}
              onClick={() => onGroupByChange("token")}
              className={`h-7 px-2.5 rounded-[6px] text-xs font-medium text-sand-600 data-[active=true]:text-sand-900 transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              토큰별
            </button>
            <button
              type="button"
              data-active={groupBy === "borrower"}
              onClick={() => onGroupByChange("borrower")}
              className={`h-7 px-2.5 rounded-[6px] text-xs font-medium text-sand-600 data-[active=true]:text-sand-900 transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              사용자별
            </button>
          </div>
        </div>

        {/* Legend: swatches carry data color, text stays neutral ink */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          {legendItems.map((item) => (
            <div key={item.key} className="inline-flex items-center gap-1.5 text-xs text-sand-700">
              <span
                className="size-2.5 rounded-[2px] shrink-0"
                style={{ backgroundColor: item.color }}
                aria-hidden="true"
              />
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Interactive readout — fixed min-height prevents layout shift */}
      <div className="min-h-[18px] text-xs text-sand-500 tabular-nums">
        {hovered ? (
          <span className="text-sand-800">
            {hovered.rowLabel} / {hovered.seriesLabel}:{" "}
            <strong className="font-medium">{formatMicroUsd(hovered.costUsd)}</strong> (
            {hovered.sharePct}%, {formatNum(hovered.turnCount)}턴, {hovered.leaseCount}회)
          </span>
        ) : (
          <span>0 기준 절대 비용 비교. 막대나 이름을 클릭하면 아래 이력이 필터링됩니다.</span>
        )}
      </div>

      <LeaseBarRows
        barRows={barRows}
        groupBy={groupBy}
        filterToken={filterToken}
        filterBorrower={filterBorrower}
        maxRowCost={maxRowCost}
        chartWidth={chartWidth}
        setTrackEl={setTrackEl}
        onToggleToken={onToggleToken}
        onToggleBorrower={onToggleBorrower}
        onTogglePair={onTogglePair}
        onHover={setHovered}
      />
    </section>
  );
}

interface TokenLeasePanelProps {
  search: LeasesSearch;
  onSearchChange: (next: LeasesSearch) => void;
}

export function TokenLeasePanel({ search, onSearchChange }: TokenLeasePanelProps) {
  const { days, groupBy, token: filterToken, borrower: filterBorrower, page } = search;

  const [copied, setCopied] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const queryClient = useQueryClient();

  // 진행 중 세션이 있을 때는 30초마다 자동으로 최신 사용량을 반영한다(백그라운드 탭에서는 TanStack Query 가 자동 정지).
  const summaryQuery = useQuery({
    ...TokenLeaseService.getTokenLeaseSummaryQueryOptions({ days }),
    refetchInterval: (query) => ((query.state.data?.activeLeaseCount ?? 0) > 0 ? 30_000 : false),
  });

  const summary = summaryQuery.data;
  const activeCount = summary?.activeLeaseCount ?? 0;

  const leasesQuery = useQuery({
    ...TokenLeaseService.getTokenLeasesQueryOptions("A", {
      num: PAGE_SIZE,
      page,
      orderBy: "id-desc",
      token_name: filterToken,
      borrower: filterBorrower,
    }),
    refetchInterval: activeCount > 0 ? 30_000 : false,
  });

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://qgrid.cartanova.ai";

  const installCmd = `mkdir -p ~/.local/bin && curl -fsSL "${origin}/api/qgrid/claudeLauncher" -o ~/.local/bin/qgrid-claude && chmod +x ~/.local/bin/qgrid-claude`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(installCmd);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  const handleRefresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["TokenLease"] });
  };

  const updateSearch = useCallback(
    (patch: Partial<LeasesSearch>) => {
      onSearchChange({
        ...search,
        ...patch,
      });
    },
    [onSearchChange, search],
  );

  const toggleTokenFilter = useCallback(
    (tokenName: string) => {
      updateSearch({
        page: 1,
        borrower: undefined,
        token: filterToken === tokenName && !filterBorrower ? undefined : tokenName,
      });
    },
    [filterBorrower, filterToken, updateSearch],
  );

  const toggleBorrowerFilter = useCallback(
    (borrower: string) => {
      updateSearch({
        page: 1,
        token: undefined,
        borrower: filterBorrower === borrower && !filterToken ? undefined : borrower,
      });
    },
    [filterBorrower, filterToken, updateSearch],
  );

  const togglePairFilter = useCallback(
    (borrower: string, tokenName: string) => {
      if (filterBorrower === borrower && filterToken === tokenName) {
        updateSearch({ page: 1, borrower: undefined, token: undefined });
      } else {
        updateSearch({ page: 1, borrower, token: tokenName });
      }
    },
    [filterBorrower, filterToken, updateSearch],
  );

  const clearFilters = () => {
    updateSearch({ page: 1, borrower: undefined, token: undefined });
  };

  // Stacked horizontal bar 데이터 계산 (토큰별 또는 사용자별)
  const { barRows, legendItems, maxRowCost, totalTurns } = useMemo(() => {
    const pairs = summary?.pairs ?? [];
    const seriesTotals = new Map<string, { label: string; cost: number }>();
    let turns = 0;

    for (const pair of pairs) {
      turns += pair.turnCount;
      const seriesKey = groupBy === "token" ? pair.borrower : pair.tokenName;
      const seriesLabel = groupBy === "token" ? pair.borrower : shortTokenName(pair.tokenName);
      const prev = seriesTotals.get(seriesKey);

      if (prev) {
        prev.cost += pair.costUsd;
      } else {
        seriesTotals.set(seriesKey, { label: seriesLabel, cost: pair.costUsd });
      }
    }

    const sortedSeries = [...seriesTotals.entries()].toSorted((a, b) => b[1].cost - a[1].cost);
    const colorMap = new Map<string, string>();
    const legend: LegendItem[] = [];

    sortedSeries.forEach(([key, info], index) => {
      const color = SERIES_COLORS[Math.min(index, SERIES_COLORS.length - 1)];
      colorMap.set(key, color);
      legend.push({ key, label: info.label, color, costUsd: info.cost });
    });

    const rowMap = new Map<string, BarRowData>();

    for (const pair of pairs) {
      const rowKey = groupBy === "token" ? pair.tokenName : pair.borrower;
      const rowLabel = groupBy === "token" ? shortTokenName(pair.tokenName) : pair.borrower;
      const seriesKey = groupBy === "token" ? pair.borrower : pair.tokenName;
      const seriesLabel = groupBy === "token" ? pair.borrower : shortTokenName(pair.tokenName);

      const seg: BarSegment = {
        seriesKey,
        seriesLabel,
        costUsd: pair.costUsd,
        turnCount: pair.turnCount,
        leaseCount: pair.leaseCount,
        color: colorMap.get(seriesKey) ?? SERIES_COLORS[SERIES_COLORS.length - 1],
        borrower: pair.borrower,
        tokenName: pair.tokenName,
      };

      const existing = rowMap.get(rowKey);

      if (existing) {
        existing.totalCostUsd += pair.costUsd;
        existing.activeCount += pair.activeCount;
        existing.segments.push(seg);
      } else {
        rowMap.set(rowKey, {
          rowKey,
          rowLabel,
          rowTitle: rowKey,
          totalCostUsd: pair.costUsd,
          activeCount: pair.activeCount,
          segments: [seg],
        });
      }
    }

    const rows = [...rowMap.values()]
      .map((r) => ({
        ...r,
        segments: r.segments.toSorted((a, b) => b.costUsd - a.costUsd),
      }))
      .toSorted((a, b) => b.totalCostUsd - a.totalCostUsd);

    const maxCost = Math.max(0, ...rows.map((r) => r.totalCostUsd));

    return {
      barRows: rows,
      legendItems: legend,
      maxRowCost: maxCost,
      totalTurns: turns,
    };
  }, [summary?.pairs, groupBy]);

  const isLoading = summaryQuery.isLoading && leasesQuery.isLoading;
  const isError = summaryQuery.isError || leasesQuery.isError;
  const isRefreshing = summaryQuery.isFetching || leasesQuery.isFetching;
  const leases = leasesQuery.data?.rows ?? [];
  const totalLeases = leasesQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalLeases / PAGE_SIZE));
  const isEmpty = !summaryQuery.isLoading && (summary?.totalLeaseCount ?? 0) === 0;
  const periodLabel = days === 1 ? "최근 24시간" : `최근 ${days}일`;

  if (isLoading) {
    return <LoadingSkeleton />;
  }

  return (
    <div className="panel px-5 py-5 sm:px-8 sm:py-6">
      {/* Top Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="segmented-control inline-flex items-center"
            role="group"
            aria-label="조회 기간"
          >
            {DAY_OPTIONS.map((option) => (
              <button
                key={option.days}
                type="button"
                data-active={days === option.days}
                onClick={() => updateSearch({ days: option.days, page: 1 })}
                className={`h-8 px-3 rounded-[6px] text-xs font-medium text-sand-600 data-[active=true]:text-sand-900 transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                {option.label}
              </button>
            ))}
          </div>

          {(filterBorrower || filterToken) && (
            <button
              type="button"
              onClick={clearFilters}
              className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-sand-300/80 bg-sand-50 text-xs text-sand-800 hover:bg-sand-100 transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              <span>
                {filterBorrower && filterToken
                  ? `${filterBorrower} / ${shortTokenName(filterToken)}`
                  : filterToken
                    ? `토큰: ${shortTokenName(filterToken)}`
                    : `사용자: ${filterBorrower}`}
              </span>
              <XIcon className="size-3.5 text-sand-500" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={installOpen}
            onClick={() => setInstallOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border text-xs font-medium transition-colors active:translate-y-px cursor-pointer ${
              installOpen
                ? "border-sand-400 bg-sand-100 text-sand-900"
                : "border-sand-200 bg-white text-sand-700 hover:bg-sand-50"
            } ${FOCUS_RING}`}
          >
            <TerminalIcon className="size-3.5 text-sand-500" aria-hidden="true" />
            <span>qgrid-claude 설치</span>
          </button>

          <button
            type="button"
            onClick={handleRefresh}
            disabled={isRefreshing}
            aria-label="새로고침"
            title="새로고침"
            className={`inline-flex items-center justify-center size-8 rounded-lg border border-sand-200 text-sand-500 hover:text-sand-800 hover:bg-sand-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            <RefreshIcon
              className={isRefreshing ? "size-3.5 motion-safe:animate-spin" : "size-3.5"}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {/* Inline Disclosure: CLI Install */}
      {installOpen && (
        <div className="mt-4 -mx-5 sm:-mx-8 px-5 sm:px-8 py-4 bg-sand-50/90 border-y border-sand-200/80 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[13px] text-sand-700">
              로컬 터미널에 한 번만 설치한 뒤{" "}
              <code className="font-mono text-sand-900">
                qgrid-claude --qgrid-token &lt;이름&gt;
              </code>
              으로 실행합니다.
            </p>
            <button
              type="button"
              onClick={handleCopy}
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-sienna-500 text-white text-xs font-medium hover:bg-sienna-600 transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3.5" aria-hidden="true" />
                  <span>복사됨</span>
                </>
              ) : (
                <>
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                  <span>설치 명령 복사</span>
                </>
              )}
            </button>
          </div>

          <pre className="rounded-lg bg-sand-900 text-sand-100 text-xs font-mono px-4 py-3 overflow-x-auto leading-relaxed">
            <code>{installCmd}</code>
          </pre>

          <dl className="grid grid-cols-1 sm:grid-cols-3 gap-x-6 gap-y-2 text-xs pt-0.5">
            <div>
              <dt className="font-mono font-medium text-sand-800">--qgrid-token &lt;이름&gt;</dt>
              <dd className="text-sand-500 mt-0.5">대여할 토큰 지정 (필수, 또는 QGRID_TOKEN)</dd>
            </div>
            <div>
              <dt className="font-mono font-medium text-sand-800">--qgrid-user &lt;이름&gt;</dt>
              <dd className="text-sand-500 mt-0.5">
                대시보드 표시 사용자명 (선택, 기본 QGRID_USER 또는 OS 계정)
              </dd>
            </div>
            <div>
              <dt className="font-mono font-medium text-sand-800">
                QGRID_AUTH=&quot;user:pass&quot;
              </dt>
              <dd className="text-sand-500 mt-0.5">Basic Auth 서버 접속 시 사용 (~/.netrc 지원)</dd>
            </div>
          </dl>
        </div>
      )}

      {/* Error State */}
      {isError && (
        <div
          role="alert"
          className="mt-6 flex flex-wrap items-center justify-between gap-3 py-4 border-y border-danger-400/40 text-sm text-danger-500"
        >
          <span>토큰 대여 기록을 불러오지 못했습니다. 서버 연결을 확인하고 다시 시도하세요.</span>
          <button
            type="button"
            onClick={handleRefresh}
            className={`h-8 px-3 rounded-lg border border-danger-400/60 text-xs font-medium text-danger-500 hover:bg-sand-50 transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            다시 시도
          </button>
        </div>
      )}

      {/* Empty State */}
      {!isError && isEmpty && (
        <div className="py-12 max-w-2xl space-y-4">
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold text-sand-900">
              {periodLabel} 동안 대여 기록이 없습니다
            </h2>
            <p className="text-sm text-sand-600 leading-relaxed">
              팀원이 로컬에서 <code className="font-mono text-sand-800">qgrid-claude</code>로 Claude
              Code를 실행하면 사용자별 추정 비용과 5시간·7일 쿼터 변화가 여기에 기록됩니다.
            </p>
          </div>
          <pre className="rounded-lg bg-sand-900 text-sand-100 text-xs font-mono px-4 py-3 overflow-x-auto leading-relaxed">
            <code>{installCmd}</code>
          </pre>
          <div>
            <button
              type="button"
              onClick={handleCopy}
              className={`inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-sienna-500 text-white text-xs font-medium hover:bg-sienna-600 transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3.5" aria-hidden="true" />
                  <span>설치 명령 복사됨</span>
                </>
              ) : (
                <>
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                  <span>설치 명령 복사</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Full State */}
      {!isError && !isEmpty && summary && (
        <>
          {/* Band 1: Hero Stat Row */}
          <section
            aria-label="기간 요약"
            className="grid grid-cols-2 sm:grid-cols-4 gap-x-8 gap-y-5 pt-6 pb-6 border-b border-sand-200/80 items-end"
          >
            <div>
              <div
                className="text-[32px] leading-none font-semibold tracking-tight tabular-nums text-sand-900"
                title={formatMicroUsd(summary.totalCostUsd)}
              >
                {formatHeroCost(summary.totalCostUsd)}
              </div>
              <div className="text-[13px] text-sand-500 mt-1.5 whitespace-nowrap">
                {periodLabel} 추정 비용
              </div>
            </div>

            <div>
              <div className="text-[22px] leading-none font-medium tabular-nums text-sand-900">
                {formatNum(summary.totalLeaseCount)}
              </div>
              <div className="text-[13px] text-sand-500 mt-1.5 whitespace-nowrap">대여 세션</div>
            </div>

            <div>
              <div className="text-[22px] leading-none font-medium tabular-nums text-sand-900">
                {formatNum(totalTurns)}
              </div>
              <div className="text-[13px] text-sand-500 mt-1.5 whitespace-nowrap">총 턴</div>
            </div>

            <div>
              <div
                className={`text-[22px] leading-none font-medium tabular-nums ${
                  activeCount > 0 ? "text-sage-600" : "text-sand-400"
                }`}
              >
                {formatNum(activeCount)}
              </div>
              <div className="text-[13px] text-sand-500 mt-1.5 whitespace-nowrap">진행 중 세션</div>
            </div>
          </section>

          {/* Band 2: Supporting Chart — Inline SVG Stacked Horizontal Bars */}
          <LeaseBreakdownChart
            barRows={barRows}
            legendItems={legendItems}
            maxRowCost={maxRowCost}
            groupBy={groupBy}
            filterToken={filterToken}
            filterBorrower={filterBorrower}
            onGroupByChange={(next) => updateSearch({ groupBy: next })}
            onToggleToken={toggleTokenFilter}
            onToggleBorrower={toggleBorrowerFilter}
            onTogglePair={togglePairFilter}
          />

          {/* Band 3: The Ledger — Horizontal-Rule Table */}
          <section aria-label="대여 이력" className="pt-6 space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-[15px] font-semibold text-sand-900">대여 이력</h2>
              <p className="text-xs text-sand-500 tabular-nums">
                총 {formatNum(totalLeases)}건 (5h·7d 쿼터는 계정 전체 스냅샷)
              </p>
            </div>

            <div className="overflow-x-auto -mx-5 px-5 sm:-mx-8 sm:px-8">
              <table className="w-full min-w-[780px] text-[13px] border-collapse">
                <thead>
                  <tr className="border-b border-sand-200 text-xs font-medium text-sand-500">
                    <th className="w-7 py-2.5 pr-1 text-left whitespace-nowrap">
                      <span className="sr-only">상세</span>
                    </th>
                    <th className="py-2.5 px-2.5 text-left whitespace-nowrap">시작</th>
                    <th className="py-2.5 px-2.5 text-left whitespace-nowrap">상태</th>
                    <th className="py-2.5 px-2.5 text-left whitespace-nowrap">사용자</th>
                    <th className="py-2.5 px-2.5 text-left whitespace-nowrap">토큰</th>
                    <th className="py-2.5 px-2.5 text-left whitespace-nowrap">모델</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">턴</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">입력</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">적중</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">5h 쿼터</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">7d 쿼터</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">소요</th>
                    <th className="py-2.5 pl-2.5 text-right whitespace-nowrap">비용</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-sand-200/60">
                  {leases.length === 0 ? (
                    <tr>
                      <td colSpan={13} className="py-10 text-center text-sm text-sand-500">
                        선택한 조건에 맞는 대여 세션이 없습니다.
                      </td>
                    </tr>
                  ) : (
                    leases.map((row) => {
                      const isExpanded = expandedId === row.id;
                      const isActive = row.status === "active";

                      const fiveH = formatQuotaChange(
                        row.start_five_hour_pct,
                        row.end_five_hour_pct,
                        row.start_five_hour_resets_at,
                        row.end_five_hour_resets_at,
                        isActive,
                      );

                      const sevenD = formatQuotaChange(
                        row.start_seven_day_pct,
                        row.end_seven_day_pct,
                        row.start_seven_day_resets_at,
                        row.end_seven_day_resets_at,
                        isActive,
                      );

                      return (
                        <Fragment key={row.id}>
                          <tr
                            onClick={() => setExpandedId(isExpanded ? null : row.id)}
                            className={`transition-colors cursor-pointer hover:bg-sand-50 ${
                              isExpanded ? "bg-sand-50/80" : ""
                            }`}
                          >
                            <td className="py-3 pr-1 text-sand-400">
                              <button
                                type="button"
                                aria-expanded={isExpanded}
                                aria-label={`세션 ${row.id} 상세 보기`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedId(isExpanded ? null : row.id);
                                }}
                                className={`inline-flex items-center justify-center size-6 rounded text-sand-400 hover:text-sand-700 cursor-pointer ${FOCUS_RING}`}
                              >
                                <ChevronDownIcon
                                  className={`size-3.5 transition-transform ${
                                    isExpanded ? "rotate-0" : "-rotate-90"
                                  }`}
                                  aria-hidden="true"
                                />
                              </button>
                            </td>
                            <td className="py-3 px-2.5 tabular-nums text-sand-600 whitespace-nowrap">
                              {formatDateTime(row.started_at)}
                            </td>
                            <td className="py-3 px-2.5 whitespace-nowrap">
                              <StatusText status={row.status} />
                            </td>
                            <td className="py-3 px-2.5 font-medium text-sand-900 whitespace-nowrap">
                              {row.borrower}
                            </td>
                            <td
                              className="py-3 px-2.5 text-sand-700 whitespace-nowrap"
                              title={row.token_name}
                            >
                              {shortTokenName(row.token_name)}
                            </td>
                            <td className="py-3 px-2.5 text-sand-600 whitespace-nowrap">
                              {leaseModelText(row)}
                            </td>
                            <td className="py-3 px-2.5 text-right tabular-nums text-sand-700">
                              {formatNum(row.turn_count)}
                            </td>
                            <td
                              className="py-3 px-2.5 text-right tabular-nums text-sand-600"
                              title={formatNum(row.input_tokens)}
                            >
                              {formatCompactTokens(row.input_tokens)}
                            </td>
                            <td className="py-3 px-2.5 text-right tabular-nums text-sand-600">
                              {cacheHitRate(row)}
                            </td>
                            <td
                              className={`py-3 px-2.5 text-right tabular-nums whitespace-nowrap ${fiveH.tone}`}
                            >
                              {fiveH.text}
                            </td>
                            <td
                              className={`py-3 px-2.5 text-right tabular-nums whitespace-nowrap ${sevenD.tone}`}
                            >
                              {sevenD.text}
                            </td>
                            <td className="py-3 px-2.5 text-right tabular-nums text-sand-600 whitespace-nowrap">
                              {formatDuration(row.started_at, row.ended_at)}
                            </td>
                            <td className="py-3 pl-2.5 text-right tabular-nums font-medium text-sand-900 whitespace-nowrap">
                              {formatMicroUsd(row.cost_usd)}
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="bg-sand-50/70">
                              <td colSpan={13} className="px-8 py-4 space-y-4">
                                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-2 text-xs">
                                  <div>
                                    <dt className="font-medium text-sand-700">호스트</dt>
                                    <dd className="text-sand-600 font-mono mt-0.5 truncate">
                                      {row.hostname ?? "—"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="font-medium text-sand-700">세션 ID</dt>
                                    <dd
                                      className="text-sand-600 font-mono mt-0.5 truncate"
                                      title={row.session_id ?? undefined}
                                    >
                                      {row.session_id ?? "—"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="font-medium text-sand-700">마지막 보고</dt>
                                    <dd className="text-sand-600 tabular-nums mt-0.5">
                                      {formatDateTime(row.last_reported_at)}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="font-medium text-sand-700">토큰 만료</dt>
                                    <dd className="text-sand-600 tabular-nums mt-0.5">
                                      {formatDateTime(row.expires_at)}
                                    </dd>
                                  </div>
                                </dl>

                                {row.model_usage && row.model_usage.length > 0 && (
                                  <table className="w-full max-w-3xl text-xs border-collapse">
                                    <thead>
                                      <tr className="border-b border-sand-200 text-sand-500">
                                        <th className="py-1.5 pr-4 text-left font-medium">모델</th>
                                        <th className="py-1.5 px-3 text-right font-medium">턴</th>
                                        <th className="py-1.5 px-3 text-right font-medium">입력</th>
                                        <th className="py-1.5 px-3 text-right font-medium">출력</th>
                                        <th className="py-1.5 px-3 text-right font-medium">
                                          캐시 읽기
                                        </th>
                                        <th className="py-1.5 px-3 text-right font-medium">
                                          캐시 생성 5m
                                        </th>
                                        <th className="py-1.5 px-3 text-right font-medium">
                                          캐시 생성 1h
                                        </th>
                                        <th className="py-1.5 pl-3 text-right font-medium">비용</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-sand-200/50 tabular-nums text-sand-700">
                                      {row.model_usage.map((m) => (
                                        <tr key={m.model}>
                                          <td className="py-1.5 pr-4 font-mono text-sand-900">
                                            {m.model}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            {formatNum(m.turnCount)}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            {formatNum(m.inputTokens)}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            {formatNum(m.outputTokens)}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            {formatNum(m.cacheReadTokens)}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            {formatNum(m.cacheCreation5mTokens)}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            {formatNum(m.cacheCreation1hTokens)}
                                          </td>
                                          <td className="py-1.5 pl-3 text-right font-medium text-sand-900">
                                            {m.costUsd !== undefined
                                              ? formatMicroUsd(m.costUsd)
                                              : "—"}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-sand-200/70 text-xs text-sand-600">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => updateSearch({ page: Math.max(1, page - 1) })}
                  aria-label="이전 페이지"
                  className={`inline-flex items-center justify-center size-8 rounded-lg border border-sand-200 hover:bg-sand-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${FOCUS_RING}`}
                >
                  <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
                </button>
                <span className="tabular-nums px-1">
                  {page} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => updateSearch({ page: Math.min(totalPages, page + 1) })}
                  aria-label="다음 페이지"
                  className={`inline-flex items-center justify-center size-8 rounded-lg border border-sand-200 hover:bg-sand-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${FOCUS_RING}`}
                >
                  <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
