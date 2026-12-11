/**
 * @generated
 * API에서 동기화된 파일입니다. 직접 수정하지 마세요.
 */

/* oxlint-disable */

import { z } from "zod";

import { zArrayable, SonamuQueryMode, ApplySonamuFilter } from "./sonamu.shared";

// CustomScalar: HistoryItems
const HistoryItems = z.array(
  z.object({
    type: z.string(),
    role: z.string().optional(),
    content: z.unknown().optional(),
    name: z.string().optional(),
    arguments: z.string().optional(),
    call_id: z.string().optional(),
    output: z.string().optional(),
  }),
);
type HistoryItems = z.infer<typeof HistoryItems>;

// CustomScalar: InputImages
const InputImages = z.array(
  z.object({
    mediaType: z.string().optional(),
    data: z.string().optional(),
    url: z.string().optional(),
    byteSize: z.number().optional(),
  }),
);
type InputImages = z.infer<typeof InputImages>;

// CustomScalar: TokenCredentials
const TokenCredentials = z.union([
  z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    expiresAt: z.number(),
    accountUuid: z.string(),
    organizationUuid: z.string(),
  }),
  z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    idToken: z.string().optional(),
    accessTokenExpiresAt: z.number(),
    idTokenExpiresAt: z.number().optional(),
    accountId: z.string(),
    planType: z.string().optional(),
  }),
  z.object({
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
  }),
  z.union([
    z.object({
      authSource: z.literal("system-keychain"),
    }),
    z.object({
      authSource: z.literal("agy-home"),
      slot: z.string(),
    }),
  ]),
]);
type TokenCredentials = z.infer<typeof TokenCredentials>;

// CustomScalar: TokenLeaseModelUsages
const TokenLeaseModelUsages = z.array(
  z.object({
    model: z.string(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number().default(0),
    cacheCreationTokens: z.number().default(0),
    cacheCreation5mTokens: z.number().default(0),
    cacheCreation1hTokens: z.number().default(0),
    turnCount: z.number().default(0),
    costUsd: z.number().optional(),
  }),
);
type TokenLeaseModelUsages = z.infer<typeof TokenLeaseModelUsages>;

// CustomScalar: ToolDefinitions
const ToolDefinitions = z.array(
  z.object({
    name: z.string(),
    description: z.string().optional(),
    inputSchema: z.unknown(),
  }),
);
type ToolDefinitions = z.infer<typeof ToolDefinitions>;

// Enums: RequestLog
export const RequestLogOrderBy = z
  .enum([
    "id-desc",
    "id-asc",
    "created_at-desc",
    "created_at-asc",
    "ttft_ms-desc",
    "ttft_ms-asc",
    "duration_ms-desc",
    "duration_ms-asc",
    "input_tokens-desc",
    "input_tokens-asc",
    "output_tokens-desc",
    "output_tokens-asc",
    "cache_read_tokens-desc",
    "cache_read_tokens-asc",
    "cache_creation_tokens-desc",
    "cache_creation_tokens-asc",
    "cost_usd-desc",
    "cost_usd-asc",
  ])
  .describe("RequestLogOrderBy");
export type RequestLogOrderBy = z.infer<typeof RequestLogOrderBy>;
export const RequestLogOrderByLabel = {
  "id-desc": "ID최신순",
  "id-asc": "ID오래된순",
  "created_at-desc": "등록일시최신순",
  "created_at-asc": "등록일시오래된순",
  "ttft_ms-desc": "TTFT긴순",
  "ttft_ms-asc": "TTFT짧은순",
  "duration_ms-desc": "소요시간긴순",
  "duration_ms-asc": "소요시간짧은순",
  "input_tokens-desc": "입력토큰많은순",
  "input_tokens-asc": "입력토큰적은순",
  "output_tokens-desc": "출력토큰많은순",
  "output_tokens-asc": "출력토큰적은순",
  "cache_read_tokens-desc": "캐시읽기많은순",
  "cache_read_tokens-asc": "캐시읽기적은순",
  "cache_creation_tokens-desc": "캐시생성많은순",
  "cache_creation_tokens-asc": "캐시생성적은순",
  "cost_usd-desc": "비용높은순",
  "cost_usd-asc": "비용낮은순",
};
export const RequestLogSearchField = z
  .enum(["id", "token_name", "user_prompt"])
  .describe("RequestLogSearchField");
export type RequestLogSearchField = z.infer<typeof RequestLogSearchField>;
export const RequestLogSearchFieldLabel = {
  id: "ID",
  token_name: "토큰이름",
  user_prompt: "사용자 프롬프트",
};
export const RequestLogStatus = z
  .enum(["running", "succeeded", "error", "aborted"])
  .describe("RequestLogStatus");
export type RequestLogStatus = z.infer<typeof RequestLogStatus>;
export const RequestLogStatusLabel = {
  running: "실행 중",
  succeeded: "성공",
  error: "에러",
  aborted: "중단",
};
export const RequestLogMediaKind = z
  .enum(["image", "video", "stt", "tts", "live", "decision"])
  .describe("RequestLogMediaKind");
export type RequestLogMediaKind = z.infer<typeof RequestLogMediaKind>;
export const RequestLogMediaKindLabel = {
  image: "이미지",
  video: "비디오",
  stt: "음성 인식",
  tts: "음성 합성",
  live: "실시간 대화",
  decision: "판정",
};

// Enums: RequestLogStep
export const RequestLogStepType = z.enum(["generate", "tool_call"]).describe("RequestLogStepType");
export type RequestLogStepType = z.infer<typeof RequestLogStepType>;
export const RequestLogStepTypeLabel = { generate: "LLM 생성", tool_call: "Tool 호출" };
export const RequestLogStepOrderBy = z.enum(["id-asc"]).describe("RequestLogStepOrderBy");
export type RequestLogStepOrderBy = z.infer<typeof RequestLogStepOrderBy>;
export const RequestLogStepOrderByLabel = { "id-asc": "ID순" };
export const RequestLogStepSearchField = z.enum(["id"]).describe("RequestLogStepSearchField");
export type RequestLogStepSearchField = z.infer<typeof RequestLogStepSearchField>;
export const RequestLogStepSearchFieldLabel = { id: "ID" };

// Enums: Setting
export const SettingOrderBy = z.enum(["key-asc"]).describe("SettingOrderBy");
export type SettingOrderBy = z.infer<typeof SettingOrderBy>;
export const SettingOrderByLabel = { "key-asc": "키순" };
export const SettingSearchField = z.enum(["key"]).describe("SettingSearchField");
export type SettingSearchField = z.infer<typeof SettingSearchField>;
export const SettingSearchFieldLabel = { key: "키" };

// Enums: Token
export const TokenOrderBy = z.enum(["id-desc", "ord-asc"]).describe("TokenOrderBy");
export type TokenOrderBy = z.infer<typeof TokenOrderBy>;
export const TokenOrderByLabel = { "id-desc": "ID최신순", "ord-asc": "순서순" };
export const TokenSearchField = z.enum(["id", "name"]).describe("TokenSearchField");
export type TokenSearchField = z.infer<typeof TokenSearchField>;
export const TokenSearchFieldLabel = { id: "ID", name: "이름" };

// Enums: TokenLease
export const TokenLeaseStatus = z
  .enum(["active", "ended", "abandoned"])
  .describe("TokenLeaseStatus");
export type TokenLeaseStatus = z.infer<typeof TokenLeaseStatus>;
export const TokenLeaseStatusLabel = { active: "진행중", ended: "종료", abandoned: "미보고 종료" };
export const TokenLeaseOrderBy = z
  .enum(["id-desc", "started_at-desc"])
  .describe("TokenLeaseOrderBy");
export type TokenLeaseOrderBy = z.infer<typeof TokenLeaseOrderBy>;
export const TokenLeaseOrderByLabel = { "id-desc": "최신순", "started_at-desc": "시작시각순" };
export const TokenLeaseSearchField = z
  .enum(["id", "borrower", "token_name"])
  .describe("TokenLeaseSearchField");
export type TokenLeaseSearchField = z.infer<typeof TokenLeaseSearchField>;
export const TokenLeaseSearchFieldLabel = { id: "ID", borrower: "사용자", token_name: "토큰명" };

// BaseSchema: RequestLog
export const RequestLogBaseSchema = z.object({
  id: z.int(),
  created_at: z.date(),
  token_name: z.string().max(100).nullable(),
  project_name: z.string().max(50).nullable(),
  model_name: z.string().max(255).nullable(),
  requested_model_name: z.string().max(255).nullable(),
  fallback_count: z.int().nullable(),
  user_prompt: z.string().nullable(),
  system_prompt: z.string().nullable(),
  response: z.string(),
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_tokens: z.int(),
  cache_creation_tokens: z.int(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  duration_ms: z.int(),
  ttft_ms: z.int(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
  image_cost_usd: z.int().nullable(),
  image_cost_method: z.string().max(100).nullable(),
  service_tier: z.string().max(20).nullable(),
  effort: z.string().max(10).nullable(),
  thinking: z.boolean().nullable(),
  history: HistoryItems.nullable(),
  input_images: InputImages.nullable(),
  tools: ToolDefinitions.nullable(),
  json_schema: z.string().nullable(),
  status: RequestLogStatus,
  error_message: z.string().nullable(),
  response_json_ok: z.boolean().nullable(),
  tool_call_count: z.int(),
  is_image_generation: z.boolean(),
  is_structured: z.boolean(),
  media_kind: RequestLogMediaKind.nullable(),
});
export type RequestLogBaseSchema = z.infer<typeof RequestLogBaseSchema> & {
  readonly __hasDefault__: readonly [
    "created_at",
    "token_name",
    "project_name",
    "model_name",
    "requested_model_name",
    "fallback_count",
    "user_prompt",
    "system_prompt",
    "response",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "cache_creation_5m_tokens",
    "cache_creation_1h_tokens",
    "duration_ms",
    "ttft_ms",
    "cost_usd",
    "cost_source",
    "image_cost_usd",
    "image_cost_method",
    "service_tier",
    "effort",
    "thinking",
    "history",
    "input_images",
    "tools",
    "json_schema",
    "status",
    "error_message",
    "response_json_ok",
    "tool_call_count",
    "is_image_generation",
    "is_structured",
    "media_kind",
    "id",
  ];
  readonly __json__: readonly ["history", "input_images", "tools"];
};

// BaseSchema: RequestLogStep
export const RequestLogStepBaseSchema = z.object({
  id: z.int(),
  created_at: z.date(),
  request_log_id: z.int(),
  step_index: z.int(),
  type: RequestLogStepType,
  model_name: z.string().max(255).nullable(),
  requested_model_name: z.string().max(255).nullable(),
  fallback_count: z.int().nullable(),
  input_tokens: z.int().nullable(),
  output_tokens: z.int().nullable(),
  cache_read_tokens: z.int().nullable(),
  cache_creation_tokens: z.int().nullable(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
  duration_ms: z.int().nullable(),
  ttft_ms: z.int().nullable(),
  finish_reason: z.string().max(20).nullable(),
  reasoning_text: z.string().nullable(),
  reasoning_tokens: z.int().nullable(),
  tool_call_index: z.int().nullable(),
  tool_call_id: z.string().max(100).nullable(),
  tool_name: z.string().max(100).nullable(),
  tool_args: z.string().nullable(),
  tool_result: z.string().nullable(),
  tool_duration_ms: z.int().nullable(),
  error: z.string().nullable(),
});
export type RequestLogStepBaseSchema = z.infer<typeof RequestLogStepBaseSchema> & {
  readonly __hasDefault__: readonly [
    "created_at",
    "model_name",
    "requested_model_name",
    "fallback_count",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "cache_creation_5m_tokens",
    "cache_creation_1h_tokens",
    "cost_usd",
    "cost_source",
    "duration_ms",
    "ttft_ms",
    "finish_reason",
    "reasoning_text",
    "reasoning_tokens",
    "tool_call_index",
    "tool_call_id",
    "tool_name",
    "tool_args",
    "tool_result",
    "tool_duration_ms",
    "error",
    "id",
  ];
};

// BaseSchema: Setting
export const SettingBaseSchema = z.object({
  id: z.int(),
  created_at: z.date(),
  key: z.string().max(100),
  value: z.string(),
  updated_at: z.date().nullable(),
});
export type SettingBaseSchema = z.infer<typeof SettingBaseSchema> & {
  readonly __hasDefault__: readonly ["created_at", "updated_at", "id"];
};

// BaseSchema: Token
export const TokenBaseSchema = z.object({
  id: z.int(),
  created_at: z.date(),
  provider: z.string().max(20),
  credentials: TokenCredentials,
  name: z.string(),
  active: z.boolean(),
  reauth_required: z.boolean(),
  ord: z.int(),
  quota_threshold: z.int().nullable(),
  weight: z.int(),
  keepalive_enabled: z.boolean(),
});
export type TokenBaseSchema = z.infer<typeof TokenBaseSchema> & {
  readonly __hasDefault__: readonly [
    "created_at",
    "active",
    "reauth_required",
    "ord",
    "quota_threshold",
    "weight",
    "keepalive_enabled",
    "id",
  ];
  readonly __json__: readonly ["credentials"];
};

// BaseSchema: TokenLease
export const TokenLeaseBaseSchema = z.object({
  id: z.int(),
  created_at: z.date(),
  token_id: z.int().nullable(),
  token_name: z.string().max(100),
  borrower: z.string().max(100),
  hostname: z.string().max(120).nullable(),
  cwd: z.string().max(500).nullable(),
  session_id: z.string().max(120).nullable(),
  status: TokenLeaseStatus,
  started_at: z.date(),
  last_reported_at: z.date().nullable(),
  ended_at: z.date().nullable(),
  expires_at: z.date().nullable(),
  start_five_hour_pct: z.int().nullable(),
  end_five_hour_pct: z.int().nullable(),
  start_five_hour_resets_at: z.string().max(64).nullable(),
  end_five_hour_resets_at: z.string().max(64).nullable(),
  start_seven_day_pct: z.int().nullable(),
  end_seven_day_pct: z.int().nullable(),
  start_seven_day_resets_at: z.string().max(64).nullable(),
  end_seven_day_resets_at: z.string().max(64).nullable(),
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_tokens: z.int(),
  cache_creation_tokens: z.int(),
  cache_creation_5m_tokens: z.int(),
  cache_creation_1h_tokens: z.int(),
  cost_usd: z.int(),
  turn_count: z.int(),
  model_usage: TokenLeaseModelUsages.nullable(),
  exit_code: z.int().nullable(),
});
export type TokenLeaseBaseSchema = z.infer<typeof TokenLeaseBaseSchema> & {
  readonly __hasDefault__: readonly [
    "created_at",
    "token_id",
    "hostname",
    "cwd",
    "session_id",
    "status",
    "started_at",
    "last_reported_at",
    "ended_at",
    "expires_at",
    "start_five_hour_pct",
    "end_five_hour_pct",
    "start_five_hour_resets_at",
    "end_five_hour_resets_at",
    "start_seven_day_pct",
    "end_seven_day_pct",
    "start_seven_day_resets_at",
    "end_seven_day_resets_at",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "cache_creation_5m_tokens",
    "cache_creation_1h_tokens",
    "cost_usd",
    "turn_count",
    "model_usage",
    "exit_code",
    "id",
  ];
  readonly __json__: readonly ["model_usage"];
};

// BaseListParams: RequestLog
export const RequestLogBaseListParams = z
  .object({
    num: z.number().int().nonnegative(),
    page: z.number().int().min(1),
    search: RequestLogSearchField,
    keyword: z.string(),
    orderBy: RequestLogOrderBy,
    queryMode: SonamuQueryMode,
    id: zArrayable(z.number().int().positive()),
    sonamuFilter: z.custom<ApplySonamuFilter<RequestLogBaseSchema, never, never>>(),
    token_name: z.string().max(100).nullable(),
    project_name: z.string().max(50).nullable(),
    model_name: z.string().max(255).nullable(),
  })
  .partial();
export type RequestLogBaseListParams = z.infer<typeof RequestLogBaseListParams>;

// BaseListParams: RequestLogStep
export const RequestLogStepBaseListParams = z
  .object({
    num: z.number().int().nonnegative(),
    page: z.number().int().min(1),
    search: RequestLogStepSearchField,
    keyword: z.string(),
    orderBy: RequestLogStepOrderBy,
    queryMode: SonamuQueryMode,
    id: zArrayable(z.number().int().positive()),
    sonamuFilter: z.custom<ApplySonamuFilter<RequestLogStepBaseSchema, never, never>>(),
    request_log_id: z.int(),
  })
  .partial();
export type RequestLogStepBaseListParams = z.infer<typeof RequestLogStepBaseListParams>;

// BaseListParams: Setting
export const SettingBaseListParams = z
  .object({
    num: z.number().int().nonnegative(),
    page: z.number().int().min(1),
    search: SettingSearchField,
    keyword: z.string(),
    orderBy: SettingOrderBy,
    queryMode: SonamuQueryMode,
    id: zArrayable(z.number().int().positive()),
    sonamuFilter: z.custom<ApplySonamuFilter<SettingBaseSchema, never, never>>(),
    key: z.string().max(100),
  })
  .partial();
export type SettingBaseListParams = z.infer<typeof SettingBaseListParams>;

// BaseListParams: Token
export const TokenBaseListParams = z
  .object({
    num: z.number().int().nonnegative(),
    page: z.number().int().min(1),
    search: TokenSearchField,
    keyword: z.string(),
    orderBy: TokenOrderBy,
    queryMode: SonamuQueryMode,
    id: zArrayable(z.number().int().positive()),
    sonamuFilter: z.custom<ApplySonamuFilter<TokenBaseSchema, never, never>>(),
  })
  .partial();
export type TokenBaseListParams = z.infer<typeof TokenBaseListParams>;

// BaseListParams: TokenLease
export const TokenLeaseBaseListParams = z
  .object({
    num: z.number().int().nonnegative(),
    page: z.number().int().min(1),
    search: TokenLeaseSearchField,
    keyword: z.string(),
    orderBy: TokenLeaseOrderBy,
    queryMode: SonamuQueryMode,
    id: zArrayable(z.number().int().positive()),
    sonamuFilter: z.custom<ApplySonamuFilter<TokenLeaseBaseSchema, never, never>>(),
    token_name: z.string().max(100),
    borrower: z.string().max(100),
    status: TokenLeaseStatus,
  })
  .partial();
export type TokenLeaseBaseListParams = z.infer<typeof TokenLeaseBaseListParams>;

// Subsets: RequestLog
export const RequestLogSubsetA = z.object({
  id: z.int(),
  created_at: z.date(),
  token_name: z.string().max(100).nullable(),
  project_name: z.string().max(50).nullable(),
  model_name: z.string().max(255).nullable(),
  requested_model_name: z.string().max(255).nullable(),
  fallback_count: z.int().nullable(),
  user_prompt: z.string().nullable(),
  system_prompt: z.string().nullable(),
  response: z.string(),
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_tokens: z.int(),
  cache_creation_tokens: z.int(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  duration_ms: z.int(),
  ttft_ms: z.int(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
  image_cost_usd: z.int().nullable(),
  image_cost_method: z.string().max(100).nullable(),
  effort: z.string().max(10).nullable(),
  thinking: z.boolean().nullable(),
  service_tier: z.string().max(20).nullable(),
  history: HistoryItems.nullable(),
  input_images: InputImages.nullable(),
  tools: ToolDefinitions.nullable(),
  status: RequestLogStatus,
  response_json_ok: z.boolean().nullable(),
  error_message: z.string().nullable(),
  tool_call_count: z.int(),
  is_image_generation: z.boolean(),
  is_structured: z.boolean(),
  media_kind: RequestLogMediaKind.nullable(),
});
export type RequestLogSubsetA = z.infer<typeof RequestLogSubsetA>;
export const RequestLogSubsetP = z.object({
  id: z.int(),
  created_at: z.date(),
  token_name: z.string().max(100).nullable(),
  project_name: z.string().max(50).nullable(),
  model_name: z.string().max(255).nullable(),
  requested_model_name: z.string().max(255).nullable(),
  fallback_count: z.int().nullable(),
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_tokens: z.int(),
  cache_creation_tokens: z.int(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  duration_ms: z.int(),
  ttft_ms: z.int(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
  image_cost_usd: z.int().nullable(),
  image_cost_method: z.string().max(100).nullable(),
  effort: z.string().max(10).nullable(),
  thinking: z.boolean().nullable(),
  service_tier: z.string().max(20).nullable(),
  status: RequestLogStatus,
  response_json_ok: z.boolean().nullable(),
  tool_call_count: z.int(),
  is_image_generation: z.boolean(),
  is_structured: z.boolean(),
  media_kind: RequestLogMediaKind.nullable(),
});
export type RequestLogSubsetP = z.infer<typeof RequestLogSubsetP>;
export const RequestLogSubsetC = z.object({
  id: z.int(),
  token_name: z.string().max(100).nullable(),
  model_name: z.string().max(255).nullable(),
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_tokens: z.int(),
  cache_creation_tokens: z.int(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
});
export type RequestLogSubsetC = z.infer<typeof RequestLogSubsetC>;
export type RequestLogSubsetMapping = {
  A: RequestLogSubsetA;
  P: RequestLogSubsetP;
  C: RequestLogSubsetC;
};
export const RequestLogSubsetKey = z.enum(["A", "P", "C"]);
export type RequestLogSubsetKey = z.infer<typeof RequestLogSubsetKey>;

// Subsets: RequestLogStep
export const RequestLogStepSubsetA = z.object({
  id: z.int(),
  created_at: z.date(),
  step_index: z.int(),
  type: RequestLogStepType,
  model_name: z.string().max(255).nullable(),
  requested_model_name: z.string().max(255).nullable(),
  fallback_count: z.int().nullable(),
  input_tokens: z.int().nullable(),
  output_tokens: z.int().nullable(),
  cache_read_tokens: z.int().nullable(),
  cache_creation_tokens: z.int().nullable(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
  duration_ms: z.int().nullable(),
  ttft_ms: z.int().nullable(),
  finish_reason: z.string().max(20).nullable(),
  reasoning_text: z.string().nullable(),
  reasoning_tokens: z.int().nullable(),
  tool_call_index: z.int().nullable(),
  tool_call_id: z.string().max(100).nullable(),
  tool_name: z.string().max(100).nullable(),
  tool_args: z.string().nullable(),
  tool_result: z.string().nullable(),
  tool_duration_ms: z.int().nullable(),
  error: z.string().nullable(),
});
export type RequestLogStepSubsetA = z.infer<typeof RequestLogStepSubsetA>;
export const RequestLogStepSubsetT = z.object({
  id: z.int(),
  created_at: z.date(),
  step_index: z.int(),
  type: RequestLogStepType,
  model_name: z.string().max(255).nullable(),
  requested_model_name: z.string().max(255).nullable(),
  fallback_count: z.int().nullable(),
  input_tokens: z.int().nullable(),
  output_tokens: z.int().nullable(),
  cache_read_tokens: z.int().nullable(),
  cache_creation_tokens: z.int().nullable(),
  cache_creation_5m_tokens: z.int().nullable(),
  cache_creation_1h_tokens: z.int().nullable(),
  cost_usd: z.int().nullable(),
  cost_source: z.string().max(20).nullable(),
  duration_ms: z.int().nullable(),
  ttft_ms: z.int().nullable(),
  finish_reason: z.string().max(20).nullable(),
  reasoning_tokens: z.int().nullable(),
  tool_call_index: z.int().nullable(),
  tool_call_id: z.string().max(100).nullable(),
  tool_name: z.string().max(100).nullable(),
  tool_duration_ms: z.int().nullable(),
  error: z.string().nullable(),
});
export type RequestLogStepSubsetT = z.infer<typeof RequestLogStepSubsetT>;
export const RequestLogStepSubsetI = z.object({
  id: z.int(),
  tool_args: z.string().nullable(),
});
export type RequestLogStepSubsetI = z.infer<typeof RequestLogStepSubsetI>;
export type RequestLogStepSubsetMapping = {
  A: RequestLogStepSubsetA;
  T: RequestLogStepSubsetT;
  I: RequestLogStepSubsetI;
};
export const RequestLogStepSubsetKey = z.enum(["A", "T", "I"]);
export type RequestLogStepSubsetKey = z.infer<typeof RequestLogStepSubsetKey>;

// Subsets: Setting
export const SettingSubsetA = z.object({
  id: z.int(),
  created_at: z.date(),
  key: z.string().max(100),
  value: z.string(),
  updated_at: z.date().nullable(),
});
export type SettingSubsetA = z.infer<typeof SettingSubsetA>;
export type SettingSubsetMapping = {
  A: SettingSubsetA;
};
export const SettingSubsetKey = z.enum(["A"]);
export type SettingSubsetKey = z.infer<typeof SettingSubsetKey>;

// Subsets: Token
export const TokenSubsetA = z.object({
  id: z.int(),
  created_at: z.date(),
  provider: z.string().max(20),
  credentials: TokenCredentials,
  name: z.string(),
  active: z.boolean(),
  reauth_required: z.boolean(),
  ord: z.int(),
  quota_threshold: z.int().nullable(),
  weight: z.int(),
  keepalive_enabled: z.boolean(),
});
export type TokenSubsetA = z.infer<typeof TokenSubsetA>;
export type TokenSubsetMapping = {
  A: TokenSubsetA;
};
export const TokenSubsetKey = z.enum(["A"]);
export type TokenSubsetKey = z.infer<typeof TokenSubsetKey>;

// Subsets: TokenLease
export const TokenLeaseSubsetA = z.object({
  id: z.int(),
  created_at: z.date(),
  token_name: z.string().max(100),
  borrower: z.string().max(100),
  hostname: z.string().max(120).nullable(),
  cwd: z.string().max(500).nullable(),
  session_id: z.string().max(120).nullable(),
  status: TokenLeaseStatus,
  started_at: z.date(),
  last_reported_at: z.date().nullable(),
  ended_at: z.date().nullable(),
  expires_at: z.date().nullable(),
  start_five_hour_pct: z.int().nullable(),
  end_five_hour_pct: z.int().nullable(),
  start_five_hour_resets_at: z.string().max(64).nullable(),
  end_five_hour_resets_at: z.string().max(64).nullable(),
  start_seven_day_pct: z.int().nullable(),
  end_seven_day_pct: z.int().nullable(),
  start_seven_day_resets_at: z.string().max(64).nullable(),
  end_seven_day_resets_at: z.string().max(64).nullable(),
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_tokens: z.int(),
  cache_creation_tokens: z.int(),
  cache_creation_5m_tokens: z.int(),
  cache_creation_1h_tokens: z.int(),
  cost_usd: z.int(),
  turn_count: z.int(),
  model_usage: TokenLeaseModelUsages.nullable(),
  exit_code: z.int().nullable(),
  token_id: z.int().nullable(),
});
export type TokenLeaseSubsetA = z.infer<typeof TokenLeaseSubsetA>;
export type TokenLeaseSubsetMapping = {
  A: TokenLeaseSubsetA;
};
export const TokenLeaseSubsetKey = z.enum(["A"]);
export type TokenLeaseSubsetKey = z.infer<typeof TokenLeaseSubsetKey>;
