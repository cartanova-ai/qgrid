import { afterEach, describe, expect, it, vi } from "vitest";

import { exchangeCodeForTokens, fetchUsageWithMeta, invalidateAnthropicQuotaUsage } from "./oauth";

describe("Anthropic usage cache", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches usage again after the token cache is invalidated", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ five_hour: { utilization: 10, resets_at: null } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const accessToken = "sk-ant-oat01-cache-test-unique";

    await fetchUsageWithMeta(accessToken);
    await fetchUsageWithMeta(accessToken);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    invalidateAnthropicQuotaUsage(accessToken);
    await fetchUsageWithMeta(accessToken);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent usage lookups for the same token", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));

      return new Response(
        JSON.stringify({ five_hour: { utilization: 25, resets_at: null } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const accessToken = "sk-ant-oat01-dedup-00001";

    const [first, second] = await Promise.all([
      fetchUsageWithMeta(accessToken),
      fetchUsageWithMeta(accessToken),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.data.five_hour?.utilization).toBe(25);
    expect(second.data.five_hour?.utilization).toBe(25);
  });

  it("prevents a stale in-flight lookup from overwriting cache after invalidation", async () => {
    let resolveStale!: (response: Response) => void;
    let callCount = 0;

    const fetchMock = vi.fn(() => {
      callCount += 1;

      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveStale = resolve;
        });
      }

      return Promise.resolve(
        new Response(
          JSON.stringify({ five_hour: { utilization: 100, resets_at: null } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const accessToken = "sk-ant-oat01-race-00001";

    const stalePromise = fetchUsageWithMeta(accessToken);
    invalidateAnthropicQuotaUsage(accessToken);

    const fresh = await fetchUsageWithMeta(accessToken);
    expect(fresh.data.five_hour?.utilization).toBe(100);

    resolveStale(
      new Response(
        JSON.stringify({ five_hour: { utilization: 42, resets_at: null } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await stalePromise;

    const after = await fetchUsageWithMeta(accessToken);
    expect(after.data.five_hour?.utilization).toBe(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("exchangeCodeForTokens", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 2026-12-11 팀 조직으로 로그인해 받은 실제 응답의 모양(값은 가짜).
  const exchangeResponse = {
    token_type: "Bearer",
    access_token: "sk-ant-oat01-exchange",
    expires_in: 28800,
    refresh_token: "sk-ant-ort01-exchange",
    scope: "user:file_upload user:inference user:mcp_servers user:profile user:sessions:claude_code",
    token_uuid: "00000000-0000-0000-0000-000000000000",
    refresh_token_expires_in: 2338337,
    organization: { uuid: "org-team", name: "Team" },
    account: { uuid: "acc-person", email_address: "person@example.com" },
  };

  function stubExchange(body: unknown) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
  }

  it("reads the login organization separately from the person's account", async () => {
    stubExchange(exchangeResponse);

    await expect(exchangeCodeForTokens("code", "verifier", "state", "uri")).resolves.toMatchObject({
      accountUuid: "acc-person",
      organizationUuid: "org-team",
    });
  });

  it("leaves the organization empty when the response omits it", async () => {
    const { organization: _organization, ...withoutOrganization } = exchangeResponse;
    stubExchange(withoutOrganization);

    const tokens = await exchangeCodeForTokens("code", "verifier", "state", "uri");
    expect(tokens.organizationUuid).toBeUndefined();
  });
});
