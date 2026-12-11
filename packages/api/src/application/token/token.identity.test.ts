import { describe, expect, it } from "vitest";

import { TokenModel, tokenIdentityKeys, UnknownTokenProviderError } from "./token.model";

describe("tokenIdentityKeys", () => {
  it.each([
    // Anthropic 의 account 는 사람 단위라 개인·팀 조직을 가르려면 조직까지 필요하다.
    ["anthropic", ["accountUuid", "organizationUuid"]],
    ["openai", ["accountId"]],
    ["grok", ["userId"]],
  ] as const)("%s accounts are identified by credentials.%j", (provider, keys) => {
    expect(tokenIdentityKeys(provider)).toEqual(keys);
  });

  it.each(["", "mistral", "constructor", "__proto__", "Grok"])(
    "rejects unknown provider %j with a typed error",
    (provider) => {
      expect(() => tokenIdentityKeys(provider)).toThrow(UnknownTokenProviderError);
    },
  );
});

describe("TokenModel.replaceByAccount identity validation", () => {
  const saveParams = {
    provider: "anthropic",
    credentials: {
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: 0,
      accountUuid: "acc-1",
      organizationUuid: "org-1",
    },
    name: "tok",
  };

  // 검증은 DB 접근 전에 일어나므로 DB 없이 확인할 수 있다.
  it.each([
    [{ accountUuid: "acc-1" }, /missing organizationUuid/],
    [{ accountUuid: "acc-1", organizationUuid: "" }, /missing organizationUuid/],
    [{ accountUuid: "acc-1", organizationUuid: "org-1", email: "x" }, /unknown keys: email/],
  ])("rejects an incomplete or unexpected identity %j", async (identity, message) => {
    await expect(TokenModel.replaceByAccount("anthropic", identity, saveParams)).rejects.toThrow(
      message,
    );
  });
});
