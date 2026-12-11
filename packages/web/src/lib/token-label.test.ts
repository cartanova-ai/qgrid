import { describe, expect, it } from "vitest";

import { type TokenCredentials } from "@/services/token/token.types";

import { maskAccessToken } from "./token-label";

function anthropicCredentials(accessToken: string): TokenCredentials {
  return { accessToken, refreshToken: "refresh", expiresAt: 0, accountUuid: "account", organizationUuid: "org" };
}

describe("token credential labels", () => {
  it("preserves OAuth token masking", () => {
    expect(maskAccessToken(anthropicCredentials("abcdefgh12345678wxyz"))).toBe(
      "abcdefgh...wxyz",
    );
    expect(maskAccessToken(anthropicCredentials("short-token"))).toBe("short-token");
  });

  it("shows a placeholder for an empty access token", () => {
    expect(maskAccessToken(anthropicCredentials(""))).toBe("—");
  });

  it("names the antigravity login location instead of a secret", () => {
    expect(maskAccessToken({ authSource: "system-keychain" })).toBe("host agy login");
    expect(
      maskAccessToken({ authSource: "agy-home", slot: "11111111-1111-4111-8111-111111111111" }),
    ).toBe("agy login slot");
  });
});
