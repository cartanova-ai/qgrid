export type OpenAITransportKind = "https" | "websocket";

type Env = Record<string, string | undefined>;

/** OpenAI 전송 방식 선택. */
export function resolveOpenAITransportKind(env: Env = process.env): OpenAITransportKind {
  const transport = env.QGRID_OPENAI_TRANSPORT ?? "websocket";

  if (transport !== "https" && transport !== "websocket") {
    throw new Error(
      `Invalid QGRID_OPENAI_TRANSPORT value: ${transport}. Expected https or websocket.`,
    );
  }

  return transport;
}

export type OpenAIConcurrencyConfig = {
  /** 토큰당 동시 Responses 요청 수. 0 이면 무제한. */
  maxConcurrencyPerToken: number;
  /** 모든 토큰이 공유하는 대기열 길이. 0 이면 대기 없이 바로 거절한다. */
  maxQueueSize: number;
  /** AI SDK 의 non-stream fetch 가 응답 헤더를 300초까지만 기다리므로 그보다 충분히 짧아야 한다. */
  queueTimeoutMs: number;
};

/** setTimeout 은 이보다 큰 값을 1ms 로 바꾼다. */
const MAX_TIMER_MS = 2_147_483_647;

function integerEnv(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name];

  if (raw === undefined) return fallback;
  const value = Number(raw);

  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(`Invalid ${name} value: ${raw}. Expected an integer from ${min} to ${max}.`);
  }

  return value;
}

export function resolveOpenAIConcurrencyConfig(env: Env = process.env): OpenAIConcurrencyConfig {
  return {
    maxConcurrencyPerToken: integerEnv(env, "QGRID_OPENAI_MAX_CONCURRENCY_PER_TOKEN", 20, 0),
    maxQueueSize: integerEnv(env, "QGRID_OPENAI_MAX_QUEUE_SIZE", 200, 0),
    queueTimeoutMs: integerEnv(env, "QGRID_OPENAI_QUEUE_TIMEOUT_MS", 90_000, 1, MAX_TIMER_MS),
  };
}
