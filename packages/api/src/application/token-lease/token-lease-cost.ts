import { calculateCostUsd } from "../../utils/providers/common/model-cost";
import { MICRO_USD } from "../request-log/request-log-cost";
import { type TokenLeaseModelUsage } from "./token-lease.types";

/**
 * Claude Code JSONL의 model 필드는 `claude-haiku-4-5-20251001`처럼 날짜 suffix가 붙을 수 있다.
 * `calculateCostUsd`의 `ANTHROPIC_COSTS` 테이블 키에는 날짜가 없으므로 정규화한다.
 */
export function normalizeLeaseModelName(model: string): string {
  return model
    .trim()
    .replace(/^anthropic\//, "")
    .replace(/-\d{8}$/, "");
}

export function roundQuotaPct(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;

  return Math.max(0, Math.min(100, Math.round(value)));
}

export interface AggregatedLeaseUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheCreation5mTokens: number;
  cacheCreation1hTokens: number;
  costUsd: number;
  turnCount: number;
  modelUsage: TokenLeaseModelUsage[];
}

export function aggregateLeaseModelUsages(items: TokenLeaseModelUsage[]): AggregatedLeaseUsage {
  // 같은 모델이 중복 항목으로 들어와도 하나로 병합한다.
  const merged = new Map<
    string,
    {
      model: string;
      nonCachedInput: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      cacheCreation5mTokens: number;
      cacheCreation1hTokens: number;
      turnCount: number;
    }
  >();

  for (const raw of items) {
    const model = raw.model.trim();

    if (!model) continue;

    const existing = merged.get(model);

    if (existing) {
      existing.nonCachedInput += raw.inputTokens;
      existing.outputTokens += raw.outputTokens;
      existing.cacheReadTokens += raw.cacheReadTokens;
      existing.cacheCreationTokens += raw.cacheCreationTokens;
      existing.cacheCreation5mTokens += raw.cacheCreation5mTokens;
      existing.cacheCreation1hTokens += raw.cacheCreation1hTokens;
      existing.turnCount += raw.turnCount;
    } else {
      merged.set(model, {
        model,
        nonCachedInput: raw.inputTokens,
        outputTokens: raw.outputTokens,
        cacheReadTokens: raw.cacheReadTokens,
        cacheCreationTokens: raw.cacheCreationTokens,
        cacheCreation5mTokens: raw.cacheCreation5mTokens,
        cacheCreation1hTokens: raw.cacheCreation1hTokens,
        turnCount: raw.turnCount,
      });
    }
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let cacheCreation5mTokens = 0;
  let cacheCreation1hTokens = 0;
  let costUsd = 0;
  let turnCount = 0;
  const modelUsage: TokenLeaseModelUsage[] = [];

  for (const item of merged.values()) {
    // calculateCostUsd 계약: inputTokens는 비캐시 + 캐시읽기 + 캐시생성 전체 합산값이어야 한다.
    const totalInput = item.nonCachedInput + item.cacheReadTokens + item.cacheCreationTokens;
    const normalizedModel = normalizeLeaseModelName(item.model);

    const usd = calculateCostUsd(normalizedModel, {
      inputTokens: totalInput,
      outputTokens: item.outputTokens,
      cachedInputTokens: item.cacheReadTokens,
      cacheCreationInputTokens: item.cacheCreationTokens,
      cacheCreationInputTokens5m:
        item.cacheCreation5mTokens > 0 ? item.cacheCreation5mTokens : undefined,
      cacheCreationInputTokens1h:
        item.cacheCreation1hTokens > 0 ? item.cacheCreation1hTokens : undefined,
    });

    const microUsd = Math.round(usd * MICRO_USD);

    inputTokens += totalInput;
    outputTokens += item.outputTokens;
    cacheReadTokens += item.cacheReadTokens;
    cacheCreationTokens += item.cacheCreationTokens;
    cacheCreation5mTokens += item.cacheCreation5mTokens;
    cacheCreation1hTokens += item.cacheCreation1hTokens;
    costUsd += microUsd;
    turnCount += item.turnCount;

    modelUsage.push({
      model: item.model,
      inputTokens: item.nonCachedInput,
      outputTokens: item.outputTokens,
      cacheReadTokens: item.cacheReadTokens,
      cacheCreationTokens: item.cacheCreationTokens,
      cacheCreation5mTokens: item.cacheCreation5mTokens,
      cacheCreation1hTokens: item.cacheCreation1hTokens,
      turnCount: item.turnCount,
      costUsd: microUsd,
    });
  }

  modelUsage.sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheCreation5mTokens,
    cacheCreation1hTokens,
    costUsd,
    turnCount,
    modelUsage,
  };
}
