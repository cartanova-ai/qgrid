import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type RequestLogSubsetP } from "@/services/sonamu.generated";

import { buildAggregateRefreshSignature, RequestLogTable } from "./RequestLogTable";

const hooks = vi.hoisted(() => ({
  useRequestLogs: vi.fn(),
  useTotalCost: vi.fn(),
  useTokens: vi.fn(),
  useQuery: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: hooks.useQuery,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => children,
  useNavigate: () => vi.fn(),
  useRouter: () => ({ buildLocation: vi.fn() }),
}));

vi.mock("@/services/services.generated", () => {
  const empty = { data: undefined, refresh: vi.fn() };
  return {
    TokenService: { useTokens: hooks.useTokens },
    QgridService: {
      useProjectNames: () => empty,
      useModelNames: () => empty,
      useTotalCost: hooks.useTotalCost,
      totalCostQueryOptions: (params: Record<string, unknown>) => ({
        queryKey: ["Qgrid", "totalCost", params],
        queryFn: vi.fn(),
        __kind: "totalCost",
        __params: params,
      }),
    },
    RequestLogService: {
      useRequestLogs: hooks.useRequestLogs,
      getRequestLogsQueryOptions: (subset: string, params: Record<string, unknown>) => ({
        queryKey: ["RequestLog", "getRequestLogs", subset, params],
        queryFn: vi.fn(),
        __kind: params.queryMode === "count" ? "count" : "list",
        __params: params,
      }),
    },
  };
});

const row: RequestLogSubsetP = {
  id: 4242,
  created_at: new Date("2026-10-27T10:00:00Z"),
  token_name: "openai/yds",
  project_name: "deti",
  model_name: "gpt-6.1-terra",
  requested_model_name: "openai/gpt-6.1-terra",
  fallback_count: 0,
  input_tokens: 10,
  output_tokens: 5,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  cache_creation_5m_tokens: null,
  cache_creation_1h_tokens: null,
  duration_ms: 1200,
  ttft_ms: 300,
  cost_usd: 35,
  cost_source: "pricing_table",
  image_cost_usd: null,
  image_cost_method: null,
  effort: "low",
  thinking: null,
  service_tier: null,
  status: "succeeded",
  response_json_ok: null,
  tool_call_count: 0,
  is_image_generation: false,
  is_structured: false,
  media_kind: null,
};

type Query = { data?: unknown; isLoading?: boolean; isError?: boolean };

function mockQueries({ list, count, cost }: { list: Query; count: Query; cost?: Query }) {
  hooks.useQuery.mockImplementation(
    (options: { __kind?: string; __params?: { queryMode?: string } }) => ({
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
      ...(options.__kind === "totalCost"
        ? (cost ?? { data: undefined })
        : options.__params?.queryMode === "count"
          ? count
          : list),
    }),
  );
  hooks.useRequestLogs.mockImplementation((_subset: string, params: { queryMode?: string }) => ({
    isLoading: false,
    isError: false,
    isRefreshing: false,
    refresh: vi.fn(),
    ...(params.queryMode === "count" ? count : list),
  }));
}

function render() {
  return renderToStaticMarkup(
    <RequestLogTable search={{ page: 2 }} onSearchChange={() => undefined} />,
  );
}

describe("RequestLogTable", () => {
  beforeEach(() => {
    hooks.useQuery.mockReset();
    hooks.useRequestLogs.mockReset();
    hooks.useTokens.mockReset();
    hooks.useTokens.mockReturnValue({ data: undefined, refresh: vi.fn() });
    hooks.useTotalCost.mockReturnValue({ data: undefined, isError: false, refresh: vi.fn() });
  });

  it("requests rows without COUNT and the count separately with the same filters", () => {
    mockQueries({ list: { data: { rows: [row] } }, count: { data: { total: 120 } } });
    renderToStaticMarkup(
      <RequestLogTable
        search={{ page: 2, project: "deti", sort: "cost_usd-desc" }}
        onSearchChange={() => undefined}
      />,
    );

    const queryCalls = hooks.useQuery.mock.calls.map(([opts]) => opts as {
      __kind?: string;
      __params?: Record<string, unknown>;
      refetchInterval?:
        | number
        | false
        | ((query: { state: { data?: { rows: RequestLogSubsetP[] } } }) => number | false);
    });
    const listOptions = queryCalls.find((call) => call.__kind === "list");
    const countOptions = queryCalls.find((call) => call.__kind === "count");
    const costOptions = queryCalls.find((call) => call.__kind === "totalCost");
    expect(listOptions?.__params).toMatchObject({
      queryMode: "list",
      page: 2,
      orderBy: "cost_usd-desc",
      project_name: "deti",
    });
    expect(countOptions?.__params).toMatchObject({ queryMode: "count", project_name: "deti" });
    expect(countOptions?.__params).not.toHaveProperty("orderBy");
    expect(countOptions?.refetchInterval).toBe(false);
    expect(costOptions?.refetchInterval).toBe(false);
    expect(hooks.useTokens).toHaveBeenCalledWith("A", { num: 0, queryMode: "list" });

    const listRefetchInterval =
      typeof listOptions?.refetchInterval === "function" ? listOptions.refetchInterval : undefined;
    expect(
      listRefetchInterval?.({ state: { data: { rows: [{ ...row, status: "running" }] } } }),
    ).toBe(3000);
    expect(listRefetchInterval?.({ state: { data: { rows: [row] } } })).toBe(false);

    hooks.useQuery.mockClear();
    mockQueries({
      list: { data: { rows: [{ ...row, status: "running" }] } },
      count: { data: { total: 120 } },
    });
    renderToStaticMarkup(
      <RequestLogTable search={{ page: 1 }} onSearchChange={() => undefined} />,
    );
    const runningCalls = hooks.useQuery.mock.calls.map(
      ([opts]) => opts as { __kind?: string; refetchInterval?: number | false },
    );
    expect(runningCalls.find((call) => call.__kind === "count")?.refetchInterval).toBe(10_000);
    expect(runningCalls.find((call) => call.__kind === "totalCost")?.refetchInterval).toBe(10_000);
  });

  it("shows rows while the count is pending or failed, without pagination", () => {
    for (const count of [{ isLoading: true }, { isError: true }]) {
      mockQueries({ list: { data: { rows: [row] } }, count });
      const html = render();
      expect(html).toContain("gpt-6.1-terra");
      expect(html).toContain("— results");
      expect(html).not.toContain("2 / 3");
    }
  });

  it("enables 50-row pagination once the count arrives", () => {
    mockQueries({ list: { data: { rows: [row] } }, count: { data: { total: 120 } } });
    const html = render();
    expect(html).toContain("120 results");
    expect(html).toContain("2 / 3");
  });

  it("labels speech rows voice/stt and voice/tts in the Fmt column", () => {
    const rows = [
      { ...row, id: 1, media_kind: "stt" as const },
      { ...row, id: 2, media_kind: "tts" as const },
      row,
    ];
    mockQueries({ list: { data: { rows } }, count: { data: { total: 3 } } });
    const html = render();
    expect(html).toContain("voice/stt");
    expect(html).toContain("voice/tts");
    expect(html).toContain(">text<");
  });

  it("changes aggregate refresh signature on running swaps, completions, arrivals, and cost updates", () => {
    const runningA: RequestLogSubsetP = { ...row, id: 10, status: "running", cost_usd: 10 };
    const runningB: RequestLogSubsetP = { ...row, id: 11, status: "running", cost_usd: 10 };
    const sigA = buildAggregateRefreshSignature([runningA, row]);

    expect(buildAggregateRefreshSignature([{ ...runningA }, row])).toBe(sigA);
    expect(
      buildAggregateRefreshSignature([runningB, { ...runningA, status: "succeeded" as const }]),
    ).not.toBe(sigA);
    expect(buildAggregateRefreshSignature([{ ...runningA, cost_usd: 25 }, row])).not.toBe(sigA);
    expect(
      buildAggregateRefreshSignature([{ ...runningA, status: "succeeded" as const }, row]),
    ).not.toBe(sigA);
  });
});
