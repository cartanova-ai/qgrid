import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type TokenSubsetMapping } from "@/services/sonamu.generated";

import { UsageCard, UsageStateNotes } from "./UsageCard";

type Token = TokenSubsetMapping["A"];

const hooks = vi.hoisted(() => ({
  useTokens: vi.fn(),
  useTotalCostByToken: vi.fn(),
  useTotalCost: vi.fn(),
  useUsage: vi.fn(),
  useAntigravityStatus: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(), getQueryData: vi.fn(), setQueryData: vi.fn() }),
}));

vi.mock("@/services/services.generated", () => ({
  TokenService: {
    useTokens: hooks.useTokens,
    useReorderMutation: () => ({ mutate: vi.fn(), isPending: false }),
    getTokensQueryOptions: vi.fn(),
  },
  QgridService: {
    useTotalCostByToken: hooks.useTotalCostByToken,
    useTotalCost: hooks.useTotalCost,
    useUsage: hooks.useUsage,
    useAntigravityStatus: hooks.useAntigravityStatus,
    useRegisterAntigravityMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  },
}));

vi.mock("@/services/token/use-update-token-mutation", () => ({
  useUpdateTokenMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

// UsageCard imports the OAuth hook, which imports the generated client; keep it inert here.
vi.mock("./use-oauth-login-flow", () => ({
  isOAuthProvider: () => true,
  useOAuthLoginFlow: () => ({
    loadingProvider: null,
    codeEntryProvider: null,
    start: vi.fn(),
    submitCode: vi.fn(),
    reset: vi.fn(),
    completeMutation: { isPending: false, isError: false },
  }),
}));

const baseToken: Token = {
  id: 1,
  created_at: new Date("2026-10-01T00:00:00Z"),
  provider: "openai",
  credentials: {
    accessToken: "tok",
    refreshToken: "ref",
    accessTokenExpiresAt: Date.now() + 3_600_000,
    accountId: "acc",
  },
  name: "openai/main",
  active: true,
  reauth_required: false,
  ord: 0,
  quota_threshold: null,
  weight: 1,
  keepalive_enabled: false,
};

describe("UsageStateNotes", () => {
  it("labels an on-demand-excluded token", () => {
    const html = renderToStaticMarkup(<UsageStateNotes usage={{ onDemandExcluded: true }} />);
    expect(html).toContain("excluded: on-demand billing enabled");
  });
});

describe("UsageCard", () => {
  beforeEach(() => {
    for (const fn of Object.values(hooks)) fn.mockReset();
    hooks.useUsage.mockReturnValue({ data: undefined, isLoading: false, dataUpdatedAt: 0 });
    hooks.useAntigravityStatus.mockReturnValue({ data: undefined });
  });

  it("fetches costs in one totalCostByToken query and skips usage fetches for inactive or reauth tokens", () => {
    const tokens: Token[] = [
      baseToken,
      {
        ...baseToken,
        id: 2,
        provider: "grok",
        name: "grok/inactive",
        active: false,
        credentials: {
          authMode: "oauth",
          accessToken: "tok",
          refreshToken: "ref",
          expiresAt: "2026-12-31T00:00:00Z",
          issuer: "https://auth.x.ai",
          clientId: "cid",
          scopes: [],
          userId: "u",
          sessionId: "s",
          agentId: "a",
          subscriptionTier: "supergrok",
        },
      },
      { ...baseToken, id: 3, name: "openai/expired", active: true, reauth_required: true },
    ];

    hooks.useTokens.mockReturnValue({ data: { rows: tokens }, isLoading: false });
    hooks.useTotalCostByToken.mockReturnValue({
      data: {
        byToken: {
          "openai/main": { usd: 12.34, unknownImageCostCount: 0, unknownCostCount: 0 },
          "grok/inactive": { usd: 5.5, unknownImageCostCount: 0, unknownCostCount: 0 },
        },
      },
    });

    const html = renderToStaticMarkup(<UsageCard />);

    expect(hooks.useTokens).toHaveBeenCalledWith("A", {
      orderBy: "ord-asc",
      num: 0,
      queryMode: "list",
    });
    expect(hooks.useTotalCostByToken).toHaveBeenCalledTimes(1);
    expect(hooks.useTotalCost).not.toHaveBeenCalled();

    expect(hooks.useUsage).toHaveBeenCalledWith(1, { enabled: true });
    expect(hooks.useUsage).toHaveBeenCalledWith(2, { enabled: false });
    expect(hooks.useUsage).toHaveBeenCalledWith(3, { enabled: false });

    expect(html).toContain("$12.34");
    expect(html).toContain("$5.50");
    expect(html).toContain("supergrok");
    expect(html).toContain("Session expired");
  });
});
