import { type QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { type RequestLogListParams } from "@/services/request-log/request-log.types";
import { RequestLogService } from "@/services/services.generated";
import { RequestLogBaseListParams, RequestLogOrderBy } from "@/services/sonamu.generated";

export const PAGE_SIZE = 50;
export const UNASSIGNED = "__unassigned__";

export const logsSearchSchema = z.object({
  token: z.string().optional(),
  project: z.string().optional(),
  model: z.string().optional(),
  /** `컬럼-방향` (예: cost_usd-desc). 미지정이면 기본 정렬(id-desc). */
  sort: RequestLogOrderBy.optional(),
  /** 페이지 번호 */
  page: RequestLogBaseListParams.shape.page.default(1),
});

export type LogsSearch = z.infer<typeof logsSearchSchema>;

/** 상세 URL 은 어느 목록에서 열렸는지 함께 들고 있어야 이전/다음이 같은 순서를 따른다. */
export const requestDetailSearchSchema = logsSearchSchema.extend({ id: z.number() });

export type RequestDetailSearch = z.infer<typeof requestDetailSearchSchema>;

export function requestLogFilters(search: LogsSearch): Partial<RequestLogListParams> {
  const filters: Partial<RequestLogListParams> = {};

  if (search.token) filters.token_name = search.token;

  if (search.project === UNASSIGNED) filters.project_name_is_null = true;
  else if (search.project) filters.project_name = search.project;

  if (search.model) filters.model_name = search.model;

  return filters;
}

export function requestLogPageParams(search: LogsSearch) {
  return {
    num: PAGE_SIZE,
    page: search.page ?? 1,
    orderBy: search.sort ?? "id-desc",
    queryMode: "list" as const,
    ...requestLogFilters(search),
  };
}

export interface AdjacentRequestLogs {
  /** 목록에서 바로 윗줄. */
  previous: RequestDetailSearch | null;
  /** 목록에서 바로 아랫줄. */
  next: RequestDetailSearch | null;
}

export async function findAdjacentRequestLogs(
  queryClient: QueryClient,
  search: RequestDetailSearch,
): Promise<AdjacentRequestLogs> {
  switch (search.sort ?? "id-desc") {
    // created_at 은 insert 시점의 DB 기본값이라 id 와 순서가 같다.
    case "id-desc":
    case "created_at-desc": {
      const [previous, next] = await Promise.all([findNewer(search), findOlder(search)]);

      return { previous, next };
    }

    case "id-asc":
    case "created_at-asc": {
      const [previous, next] = await Promise.all([findOlder(search), findNewer(search)]);

      return { previous, next };
    }

    default:
      return findAdjacentInPages(queryClient, search);
  }
}

// 새 로그가 계속 쌓이면 페이지 번호가 가리키는 행이 밀린다. id 순서에서는 페이지 대신
// 현재 id 를 기준으로 찾아 건너뛰거나 되풀이되는 행이 없게 한다.
const findOlder = (search: RequestDetailSearch) =>
  findClosestById(search, { orderBy: "id-desc", sonamuFilter: { id: { lt: search.id } } });

const findNewer = (search: RequestDetailSearch) =>
  findClosestById(search, { orderBy: "id-asc", sonamuFilter: { id: { gt: search.id } } });

async function findClosestById(
  search: RequestDetailSearch,
  cursor: Pick<RequestLogListParams, "orderBy" | "sonamuFilter">,
): Promise<RequestDetailSearch | null> {
  const { rows } = await RequestLogService.getRequestLogs("P", {
    num: 1,
    page: 1,
    queryMode: "list" as const,
    ...requestLogFilters(search),
    ...cursor,
  });

  const row = rows[0];

  return row ? { ...search, id: row.id } : null;
}

async function findAdjacentInPages(
  queryClient: QueryClient,
  search: RequestDetailSearch,
): Promise<AdjacentRequestLogs> {
  const fetchIds = async (page: number, staleTime: number) => {
    const { rows } = await queryClient.fetchQuery({
      ...RequestLogService.getRequestLogsQueryOptions(
        "P",
        requestLogPageParams({ ...search, page }),
      ),
      staleTime,
    });

    return rows.map((row) => row.id);
  };

  // 현재 페이지는 사용자가 목록에서 본 순서를 그대로 쓴다.
  const ids = await fetchIds(search.page, Infinity);
  const index = ids.indexOf(search.id);

  if (index === -1) return { previous: null, next: null };

  const at = (id: number | undefined, page: number) =>
    id === undefined ? null : { ...search, id, page };

  // 목록을 연 뒤 행이 밀렸으면 인접 페이지에 이미 본 행이 섞여 온다.
  const unseenIds = async (page: number) =>
    (await fetchIds(page, 0)).filter((id) => !ids.includes(id));

  const findPrevious = async () => {
    if (index > 0) return at(ids[index - 1], search.page);

    if (search.page === 1) return null;

    return at((await unseenIds(search.page - 1)).at(-1), search.page - 1);
  };

  const findNext = async () => {
    if (index < ids.length - 1) return at(ids[index + 1], search.page);

    if (ids.length < PAGE_SIZE) return null;

    return at((await unseenIds(search.page + 1))[0], search.page + 1);
  };

  const [previous, next] = await Promise.all([findPrevious(), findNext()]);

  return { previous, next };
}
