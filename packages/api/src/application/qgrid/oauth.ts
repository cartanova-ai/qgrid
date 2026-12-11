/**
 * OAuth 유틸 — Claude Code 소스의 OAuth 플로우 그대로 재현
 */
import { createHash, randomBytes } from "node:crypto";

import { getLogger } from "@logtape/logtape";
import { z } from "zod";

export type AnthropicUsageRaw = {
  error?: string;
  five_hour?: { utilization: number | null; resets_at: string | null } | null;
  seven_day?: { utilization: number | null; resets_at: string | null } | null;
  seven_day_overage_included?: { utilization: number | null; resets_at: string | null } | null;
};

const usageWindowSchema = z
  .object({ utilization: z.number().nullable(), resets_at: z.string().nullable() })
  .nullable()
  .optional();

const anthropicUsageRawSchema: z.ZodType<AnthropicUsageRaw> = z.looseObject({
  error: z.string().optional(),
  five_hour: usageWindowSchema,
  seven_day: usageWindowSchema,
  seven_day_overage_included: usageWindowSchema,
});

const tokenExchangeResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  expires_in: z.number(),
  scope: z.string(),
  account: z.object({ uuid: z.string(), email_address: z.string() }).optional(),
  // 로그인 때 고른 조직. account 는 사람 단위라 개인·팀 조직을 가르지 못한다.
  organization: z.object({ uuid: z.string() }).optional(),
});

// A refresh response may omit refresh_token; the caller then keeps the current one.
const tokenRefreshResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number(),
  scope: z.string(),
});

export type AnthropicUsageWithMeta = {
  data: AnthropicUsageRaw;
  cachedAt: number;
};

const logger = getLogger(["qgrid", "oauth"]);

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";

// client 허용 목록에 있는 콘솔 콜백. 인증 후 콘솔 페이지가 `code#state`를 표시하고
// 사용자가 붙여넣는 코드 플로우(Claude Code CLI와 동일)에 사용한다.
export const CONSOLE_CALLBACK_URL = "https://console.anthropic.com/oauth/code/callback";

// login 시 사용 (authorize URL)
const ALL_SCOPES = [
  "org:create_api_key",
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
];

// refresh 시 사용 (org:create_api_key 제외)
const REFRESH_SCOPES = [
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
];

function base64URLEncode(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

export interface PKCEChallenge {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

export function generatePKCE(): PKCEChallenge {
  const codeVerifier = base64URLEncode(randomBytes(32));
  const codeChallenge = base64URLEncode(createHash("sha256").update(codeVerifier).digest());
  const state = base64URLEncode(randomBytes(32));

  return { codeVerifier, codeChallenge, state };
}

export function buildAuthUrl(codeChallenge: string, state: string, redirectUri: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.append("code", "true");
  url.searchParams.append("client_id", CLIENT_ID);
  url.searchParams.append("response_type", "code");
  url.searchParams.append("redirect_uri", redirectUri);
  url.searchParams.append("scope", ALL_SCOPES.join(" "));
  url.searchParams.append("code_challenge", codeChallenge);
  url.searchParams.append("code_challenge_method", "S256");
  url.searchParams.append("state", state);

  return url.toString();
}

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
  accountUuid?: string;
  organizationUuid?: string;
  emailAddress?: string;
};

export async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  state: string,
  redirectUri: string,
): Promise<OAuthTokens> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
      state,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed (${res.status}): ${text}`);
  }

  const data = tokenExchangeResponseSchema.parse(await res.json());

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope,
    accountUuid: data.account?.uuid,
    organizationUuid: data.organization?.uuid,
    emailAddress: data.account?.email_address,
  };
}

/**
 * refresh 실패를 status 와 함께 전달한다. 호출부가 문자열 메시지를 파싱하지 않고
 * 영구 실패(400/401)를 판별할 수 있어야 하기 때문이다.
 */
export class RefreshFailedError extends Error {
  override readonly name = "RefreshFailedError";
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Token refresh failed (${status}): ${body}`);
  }

  /** 재로그인 외 복구 불가한 인증 실패인지. 일시 오류(5xx·네트워크)는 제외된다. */
  isAuthDead(): boolean {
    return this.status === 400 || this.status === 401;
  }
}

export async function refreshAccessToken(refreshToken: string): Promise<OAuthTokens> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      scope: REFRESH_SCOPES.join(" "),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new RefreshFailedError(res.status, text);
  }

  const data = tokenRefreshResponseSchema.parse(await res.json());

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope,
  };
}

const usageCache: Record<string, AnthropicUsageWithMeta> = {};
const USAGE_API_CACHE_TTL = 60_000; // 1분

export function invalidateAnthropicQuotaUsage(accessToken: string): void {
  delete usageCache[accessToken.slice(-10)];
}

export async function fetchUsage(accessToken: string): Promise<AnthropicUsageRaw> {
  return (await fetchUsageWithMeta(accessToken)).data;
}

export async function fetchUsageWithMeta(accessToken: string): Promise<AnthropicUsageWithMeta> {
  const cacheKey = accessToken.slice(-10);
  const cached = usageCache[cacheKey];

  if (cached && Date.now() - cached.cachedAt < USAGE_API_CACHE_TTL) {
    return cached;
  }

  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    const text = await res.text();

    // 파싱 시도해서 에러 메시지 추출
    let errorMessage = `Error ${res.status}`;

    try {
      const parsed = JSON.parse(text);
      errorMessage = parsed.error?.message ?? errorMessage;
    } catch {
      // 파싱 안 되면 기본 메시지
    }

    logger.warn(`${res.status}: ${errorMessage}`);

    // 이전 성공 캐시 있으면 유지
    if (cached?.data && !cached.data.error) return cached;

    // 실패도 캐시 (반복 호출 방지)
    const errorResult = { error: errorMessage };
    const entry = { data: errorResult, cachedAt: Date.now() };
    usageCache[cacheKey] = entry;

    return entry;
  }

  const data = anthropicUsageRawSchema.parse(await res.json());
  // cache invalidate
  const entry = { data, cachedAt: Date.now() };
  usageCache[cacheKey] = entry;

  return entry;
}
