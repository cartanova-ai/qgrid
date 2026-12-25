import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import ArrowLeftIcon from "~icons/lucide/arrow-left";
import ChevronLeftIcon from "~icons/lucide/chevron-left";
import ChevronRightIcon from "~icons/lucide/chevron-right";

import { findAdjacentRequestLogs, type RequestDetailSearch } from "@/lib/request-log-list";

// 방향키를 스스로 쓰는 요소. 오디오 플레이어는 좌우 키로 탐색한다.
const ARROW_KEY_OWNERS =
  "input, textarea, select, audio, video, [contenteditable]:not([contenteditable='false'])";

const OPEN_OVERLAYS = "dialog[open], [data-image-viewer]";

export function RequestLogNavigation({ search }: { search: RequestDetailSearch }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data: adjacent, isError } = useQuery({
    queryKey: ["RequestLog", "adjacent", search],
    queryFn: () => findAdjacentRequestLogs(queryClient, search),
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

      if (event.target instanceof Element && event.target.closest(ARROW_KEY_OWNERS)) return;

      if (document.querySelector(OPEN_OVERLAYS)) return;

      const target =
        event.key === "ArrowLeft"
          ? adjacent?.previous
          : event.key === "ArrowRight"
            ? adjacent?.next
            : null;

      if (!target) return;
      event.preventDefault();
      void navigate({ to: "/requests/show", search: target, replace: true });
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [adjacent, navigate]);

  const { id, ...listSearch } = search;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <Link
        to="/logs"
        search={listSearch}
        className="inline-flex items-center gap-1 text-[13px] text-sand-500 hover:text-sienna-500 transition-colors"
      >
        <ArrowLeftIcon className="size-3.5" />
        Back to Logs
      </Link>
      <nav aria-label="요청 로그 이동" className="flex items-center gap-2">
        {isError && (
          <span role="alert" className="text-[11px] text-danger-500">
            Failed to load adjacent logs.
          </span>
        )}
        <StepLink current={search} target={adjacent?.previous} title="이전 로그 (←)">
          <ChevronLeftIcon className="size-3.5" />
          이전
        </StepLink>
        <span className="text-[11px] text-sand-400 tabular-nums">#{id}</span>
        <StepLink current={search} target={adjacent?.next} title="다음 로그 (→)">
          다음
          <ChevronRightIcon className="size-3.5" />
        </StepLink>
      </nav>
    </div>
  );
}

function StepLink({
  current,
  target,
  title,
  children,
}: {
  current: RequestDetailSearch;
  target: RequestDetailSearch | null | undefined;
  title: string;
  children: ReactNode;
}) {
  return (
    <Link
      to="/requests/show"
      search={target ?? current}
      // 브라우저 뒤로 가기가 지나온 로그를 되짚지 않고 바로 목록으로 가게 한다.
      replace
      disabled={!target}
      // 비활성 링크는 href 가 없다. 이웃을 찾는 동안에도 키보드 포커스를 잃지 않게 한다.
      tabIndex={0}
      title={title}
      className="inline-flex items-center gap-1 rounded-lg border border-sand-200/80 bg-sand-50/50 px-2.5 py-1 text-[12px] text-sand-700 transition hover:border-sienna-300 hover:text-sienna-500 aria-disabled:pointer-events-none aria-disabled:opacity-40"
    >
      {children}
    </Link>
  );
}
