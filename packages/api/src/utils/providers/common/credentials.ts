import {
  type AnthropicCredentials,
  type AntigravityCredentials,
  type OAuthTokenCredentials,
  type OpenAICredentials,
  type TokenCredentials,
} from "../../../application/token/token.types";

// Antigravity 행은 OAuth secret 을 갖지 않는다(서버 호스트 Keychain 참조 전용).
export function isAntigravityCredentials(creds: TokenCredentials): creds is AntigravityCredentials {
  return "authSource" in creds;
}

export function isOAuthTokenCredentials(creds: TokenCredentials): creds is OAuthTokenCredentials {
  return "accessToken" in creds;
}

export function getAccessToken(creds: TokenCredentials): string {
  if (!isOAuthTokenCredentials(creds)) {
    throw new Error("credentials have no access token (Keychain-backed provider)");
  }

  return creds.accessToken;
}

export function getRefreshToken(creds: TokenCredentials): string | undefined {
  return isOAuthTokenCredentials(creds) ? creds.refreshToken : undefined;
}

export function getExpiresAt(creds: TokenCredentials): number {
  // Grok credentials (authMode "oauth") store RFC 3339; an unparseable value reads as expired.
  if ("authMode" in creds) {
    const parsed = Date.parse(creds.expiresAt);

    return Number.isNaN(parsed) ? 0 : parsed;
  }

  if ("expiresAt" in creds) return creds.expiresAt;

  if ("accessTokenExpiresAt" in creds) return creds.accessTokenExpiresAt;

  throw new Error("credentials have no expiry (Keychain-backed provider)");
}

export function isAnthropicCredentials(creds: TokenCredentials): creds is AnthropicCredentials {
  return "accountUuid" in creds;
}

export function isOpenAICredentials(creds: TokenCredentials): creds is OpenAICredentials {
  return "accountId" in creds;
}
