import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { findAdjacentRequestLogs, requestLogPageParams } from "./request-log-list";

interface Log {
  id: number;
  cost_usd: number;
  token_name: string;
}

interface ListParams {
  num: number;
  page: number;
  orderBy: string;
  token_name?: string;
  sonamuFilter?: { id: { lt?: number; gt?: number } };
}

const server = vi.hoisted(() => ({ logs: [] as Log[] }));

// findMany 와 같은 필터·정렬(동점은 id 내림차순)·페이징을 메모리에서 재현한다.
vi.mock("@/services/services.generated", () => {
  const getRequestLogs = async (_subset: string, params: ListParams) => {
    const direction = params.orderBy.endsWith("-asc") ? 1 : -1;
    const column = params.orderBy.startsWith("cost_usd") ? "cost_usd" : "id";
    const { lt = Infinity, gt = -Infinity } = params.sonamuFilter?.id ?? {};

    const rows = server.logs
      .filter((log) => !params.token_name || log.token_name === params.token_name)
      .filter((log) => log.id < lt && log.id > gt)
      .toSorted((a, b) => (a[column] - b[column]) * direction || b.id - a.id)
      .slice((params.page - 1) * params.num, params.page * params.num);

    return { rows };
  };

  return {
    RequestLogService: {
      getRequestLogs,
      getRequestLogsQueryOptions: (subset: string, params: ListParams) => ({
        queryKey: ["RequestLog", "getRequestLogs", subset, params],
        queryFn: () => getRequestLogs(subset, params),
      }),
    },
  };
});

function log(id: number, patch: Partial<Log> = {}): Log {
  return { id, cost_usd: id, token_name: "openai/a", ...patch };
}

function logs(count: number): Log[] {
  return Array.from({ length: count }, (_, index) => log(index + 1));
}

describe("findAdjacentRequestLogs", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient();
  });

  it("follows the row above and the row below in the default newest-first order", async () => {
    server.logs = logs(3);

    expect(await findAdjacentRequestLogs(queryClient, { id: 2, page: 1 })).toEqual({
      previous: { id: 3, page: 1 },
      next: { id: 1, page: 1 },
    });
  });

  it("reverses with an ascending sort", async () => {
    server.logs = logs(3);
    const search = { id: 2, page: 1, sort: "id-asc" as const };

    expect(await findAdjacentRequestLogs(queryClient, search)).toEqual({
      previous: { ...search, id: 1 },
      next: { ...search, id: 3 },
    });
  });

  it("has no neighbor past either end of the list", async () => {
    server.logs = logs(3);

    for (const sort of ["id-desc", "cost_usd-desc"] as const) {
      const first = await findAdjacentRequestLogs(queryClient, { id: 3, page: 1, sort });
      const last = await findAdjacentRequestLogs(queryClient, { id: 1, page: 1, sort });
      expect([first.previous, first.next?.id]).toEqual([null, 2]);
      expect([last.previous?.id, last.next]).toEqual([2, null]);
    }
  });

  it("skips logs that the list filters exclude and keeps the filters", async () => {
    server.logs = [log(1), log(2, { token_name: "openai/b" }), log(3)];
    const search = { id: 3, page: 1, token: "openai/a" };

    expect((await findAdjacentRequestLogs(queryClient, search)).next).toEqual({
      ...search,
      id: 1,
    });
  });

  it("does not repeat or skip rows when more than a page of new logs arrives", async () => {
    server.logs = logs(100);
    queryClient.setQueryData(
      ["RequestLog", "getRequestLogs", "P", requestLogPageParams({ page: 1 })],
      { rows: logs(100).toReversed().slice(0, 50) },
    );
    server.logs = logs(170);

    const adjacent = await findAdjacentRequestLogs(queryClient, { id: 51, page: 1 });
    expect([adjacent.previous?.id, adjacent.next?.id]).toEqual([52, 50]);
  });

  it("crosses page boundaries in both directions with a value sort", async () => {
    server.logs = logs(120);
    const sort = "cost_usd-desc" as const;

    const lastOfFirst = await findAdjacentRequestLogs(queryClient, { id: 71, page: 1, sort });
    expect(lastOfFirst.next).toEqual({ id: 70, page: 2, sort });

    const firstOfSecond = await findAdjacentRequestLogs(queryClient, { id: 70, page: 2, sort });
    expect(firstOfSecond.previous).toEqual({ id: 71, page: 1, sort });
  });

  it("has no next page when the last page is exactly full", async () => {
    server.logs = logs(100);
    const search = { id: 1, page: 2, sort: "cost_usd-desc" as const };

    expect((await findAdjacentRequestLogs(queryClient, search)).next).toBeNull();
  });

  it("skips already seen rows that shifted into the next page of a value sort", async () => {
    server.logs = logs(100);
    const search = { id: 100, page: 1, sort: "cost_usd-desc" as const };
    await findAdjacentRequestLogs(queryClient, search);
    server.logs = [...logs(100), log(101), log(102)];

    const adjacent = await findAdjacentRequestLogs(queryClient, { ...search, id: 51 });
    expect(adjacent.next).toEqual({ ...search, id: 50, page: 2 });
  });
});
