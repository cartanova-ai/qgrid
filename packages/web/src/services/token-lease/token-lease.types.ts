/**
 * @generated
 * API에서 동기화된 파일입니다. 직접 수정하지 마세요.
 */

import { z } from "zod";

import { TokenLeaseBaseListParams, TokenLeaseBaseSchema } from "../sonamu.generated";

export const TokenLeaseModelUsage = z.object({
  model: z.string().min(1).max(255),
  /** 비캐시 input_tokens (Anthropic JSONL 원본 값) */
  inputTokens: z.int().min(0),
  outputTokens: z.int().min(0),
  cacheReadTokens: z.int().min(0).default(0),
  cacheCreationTokens: z.int().min(0).default(0),
  cacheCreation5mTokens: z.int().min(0).default(0),
  cacheCreation1hTokens: z.int().min(0).default(0),
  turnCount: z.int().min(0).default(0),
  /** 서버가 계산한 모델별 추정 비용 (micro-USD) */
  costUsd: z.int().min(0).optional(),
});

export type TokenLeaseModelUsage = z.infer<typeof TokenLeaseModelUsage>;

export const TokenLeaseModelUsages = z.array(TokenLeaseModelUsage);

export type TokenLeaseModelUsages = z.infer<typeof TokenLeaseModelUsages>;

export const TokenLeaseListParams = TokenLeaseBaseListParams;

export type TokenLeaseListParams = z.infer<typeof TokenLeaseListParams>;

export const TokenLeaseSaveParams = TokenLeaseBaseSchema.partial({
  id: true,
  created_at: true,
  status: true,
  started_at: true,
  input_tokens: true,
  output_tokens: true,
  cache_read_tokens: true,
  cache_creation_tokens: true,
  cache_creation_5m_tokens: true,
  cache_creation_1h_tokens: true,
  cost_usd: true,
  turn_count: true,
});

export type TokenLeaseSaveParams = z.infer<typeof TokenLeaseSaveParams>;

export const StartTokenLeaseInput = z.object({
  borrower: z.string().trim().min(1).max(100),
  tokenName: z.string().trim().min(1).max(100),
  hostname: z.string().trim().max(120).optional(),
  cwd: z.string().trim().max(500).optional(),
  sessionId: z.string().trim().max(120).optional(),
});

export type StartTokenLeaseInput = z.infer<typeof StartTokenLeaseInput>;

export const StartTokenLeaseOutput = z.object({
  leaseId: z.int(),
  tokenId: z.int(),
  tokenName: z.string(),
  accessToken: z.string(),
  expiresAt: z.number(),
  startFiveHourPct: z.int().nullable(),
  startSevenDayPct: z.int().nullable(),
});

export type StartTokenLeaseOutput = z.infer<typeof StartTokenLeaseOutput>;

export const ReportTokenLeaseInput = z.object({
  leaseId: z.int(),
  sessionId: z.string().trim().max(120).optional(),
  modelUsages: z.array(TokenLeaseModelUsage),
});

export type ReportTokenLeaseInput = z.infer<typeof ReportTokenLeaseInput>;

export const FinishTokenLeaseInput = z.object({
  leaseId: z.int(),
  sessionId: z.string().trim().max(120).optional(),
  modelUsages: z.array(TokenLeaseModelUsage),
  exitCode: z.int().nullable().optional(),
});

export type FinishTokenLeaseInput = z.infer<typeof FinishTokenLeaseInput>;

export const TokenLeaseReportOutput = z.object({
  leaseId: z.int(),
  status: z.enum(["active", "ended", "abandoned"]),
  costUsd: z.int(),
  endFiveHourPct: z.int().nullable().optional(),
  endSevenDayPct: z.int().nullable().optional(),
});

export type TokenLeaseReportOutput = z.infer<typeof TokenLeaseReportOutput>;

export const TokenLeaseSummaryParams = z.object({
  days: z.int().min(1).max(365).optional(),
});

export type TokenLeaseSummaryParams = z.infer<typeof TokenLeaseSummaryParams>;

export const TokenLeaseSummaryPair = z.object({
  borrower: z.string(),
  tokenName: z.string(),
  leaseCount: z.int(),
  activeCount: z.int(),
  turnCount: z.int(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheCreationTokens: z.number(),
  costUsd: z.number(),
  lastUsedAt: z.string(),
});

export type TokenLeaseSummaryPair = z.infer<typeof TokenLeaseSummaryPair>;

export const TokenLeaseSummaryOutput = z.object({
  days: z.int(),
  totalCostUsd: z.number(),
  totalLeaseCount: z.int(),
  activeLeaseCount: z.int(),
  pairs: z.array(TokenLeaseSummaryPair),
});

export type TokenLeaseSummaryOutput = z.infer<typeof TokenLeaseSummaryOutput>;
