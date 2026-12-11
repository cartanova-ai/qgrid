/**
 * @generated
 * API에서 동기화된 파일입니다. 직접 수정하지 마세요.
 */

import { z } from "zod";

import { TokenBaseListParams, TokenBaseSchema } from "../sonamu.generated";

// ── Credentials JSONB schema (Sonamu json prop 의 id: "TokenCredentials" 가 참조) ──

export const AnthropicCredentials = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.number(),
  // 같은 사람(account)이 개인·팀 조직에 각각 로그인하면 accountUuid 는 같고 조직만 다르다.
  accountUuid: z.string(),
  organizationUuid: z.string(),
});

export type AnthropicCredentials = z.infer<typeof AnthropicCredentials>;

export const OpenAICredentials = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  idToken: z.string().optional(),
  accessTokenExpiresAt: z.number(),
  idTokenExpiresAt: z.number().optional(),
  accountId: z.string(),
  planType: z.string().optional(),
});

export type OpenAICredentials = z.infer<typeof OpenAICredentials>;

// Web-safe storage shape only. Registration and refresh validate with the strict schema in
// utils/providers/grok/grok-types.ts (at+jwt from auth.x.ai, GUID ids).
export const GrokCredentials = z.object({
  authMode: z.literal("oauth"),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.string(),
  issuer: z.literal("https://auth.x.ai"),
  clientId: z.string(),
  scopes: z.array(z.string()),
  userId: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  subscriptionTier: z.string().optional(),
});

export type GrokCredentials = z.infer<typeof GrokCredentials>;

// Antigravity 는 secret 을 저장하지 않는다. OAuth 토큰은 `agy` 가 관리하는 로그인(HOME 기준)에만 있고,
// 이 행은 "등록됨/활성/임계치/재인증 상태" 와 그 로그인의 위치만 가진다.
//  - system-keychain: 서버 프로세스 HOME 의 로그인(호스트당 하나, `antigravity/local`).
//  - agy-home: QGRID_ANTIGRAVITY_HOME_DIR 아래 계정별 HOME 슬롯. 여러 계정을 이 방식으로 둔다.
export const ANTIGRAVITY_SLOT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const AntigravityCredentials = z.union([
  z.object({ authSource: z.literal("system-keychain") }),
  z.object({
    authSource: z.literal("agy-home"),
    slot: z.string().regex(ANTIGRAVITY_SLOT_PATTERN),
  }),
]);

export type AntigravityCredentials = z.infer<typeof AntigravityCredentials>;

/** access/refresh token 을 직접 보관하는 OAuth provider(OpenAI, Anthropic, Grok). */
export const OAuthTokenCredentials = z.union([
  AnthropicCredentials,
  OpenAICredentials,
  GrokCredentials,
]);

export type OAuthTokenCredentials = z.infer<typeof OAuthTokenCredentials>;

export const TokenCredentials = z.union([
  AnthropicCredentials,
  OpenAICredentials,
  GrokCredentials,
  AntigravityCredentials,
]);

export type TokenCredentials = z.infer<typeof TokenCredentials>;

// Token - ListParams
export const TokenListParams = TokenBaseListParams;

export type TokenListParams = z.infer<typeof TokenListParams>;

const TokenQuotaThreshold = z.int().min(1).max(100).nullable();
const TokenWeight = z.int().min(1).max(100);

// Token - SaveParams
export const TokenSaveParams = TokenBaseSchema.partial({
  id: true,
  created_at: true,
  active: true,
  reauth_required: true,
  ord: true,
  quota_threshold: true,
  weight: true,
  keepalive_enabled: true,
}).extend({
  quota_threshold: TokenQuotaThreshold.optional(),
  weight: TokenWeight.optional(),
});

export type TokenSaveParams = z.infer<typeof TokenSaveParams>;
