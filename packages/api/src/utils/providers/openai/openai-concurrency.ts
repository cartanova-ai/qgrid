import { type OpenAIConcurrencyConfig } from "./openai-transport-config";

/** Matches the `Retry-After` that `server-error-handler.ts` puts on every 503. */
const CAPACITY_RETRY_AFTER_SECONDS = 30;

const CAPACITY_MESSAGES = {
  queue_full: "too many requests are already waiting",
  queue_timeout: "no token slot became free in time",
  token_unavailable: "no usable token is left for this request",
} as const;

export type OpenAICapacityReason = keyof typeof CAPACITY_MESSAGES;

/** The request was never sent upstream, so the caller can retry it safely. */
export class OpenAICapacityError extends Error {
  readonly code = "OPENAI_CAPACITY" as const;
  readonly retryAfterSeconds = CAPACITY_RETRY_AFTER_SECONDS;

  constructor(readonly reason: OpenAICapacityReason) {
    super(
      `OpenAI token capacity unavailable: ${CAPACITY_MESSAGES[reason]}; retry after ${CAPACITY_RETRY_AFTER_SECONDS}s`,
    );
    this.name = "OpenAICapacityError";
  }
}

export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

/** A request's place in line. It keeps its arrival order and deadline when it has to wait again. */
export type QueueTicket = {
  readonly sequence: number;
  readonly deadline: number;
  admitted: boolean;
};

type Waiter = {
  sequence: number;
  pinnedTokenId: number | undefined;
  grant: (tokenId: number) => void;
  fail: (error: Error) => void;
};

/**
 * Per-token in-flight counts and one FIFO queue shared by every token. A pinned waiter takes only
 * its own token; the others take any active token inside its quota threshold.
 *
 * Invariant: no token has headroom while a waiter could take it. Whatever frees headroom or makes
 * a token usable calls `offer` in the same synchronous step, so a slot reaches its next owner
 * before any other request can run. Never add an `await` between a release and its `offer`.
 */
export class OpenAIConcurrencyLimiter {
  private readonly inFlight = new Map<number, number>();
  private readonly waiters: Waiter[] = [];
  private readonly maxPerToken: number;
  private nextSequence = 0;

  constructor(
    private readonly config: OpenAIConcurrencyConfig,
    /** Read live on every decision, so waiters never act on an outdated copy. */
    private readonly activeTokens: () => Array<{ id: number; overQuota: boolean }>,
  ) {
    this.maxPerToken =
      config.maxConcurrencyPerToken === 0
        ? Number.POSITIVE_INFINITY
        : config.maxConcurrencyPerToken;
  }

  openTicket(): QueueTicket {
    return {
      sequence: this.nextSequence++,
      deadline: Date.now() + this.config.queueTimeoutMs,
      admitted: false,
    };
  }

  hasHeadroom(tokenId: number): boolean {
    return (this.inFlight.get(tokenId) ?? 0) < this.maxPerToken;
  }

  tryReserve(tokenId: number): boolean {
    if (!this.hasHeadroom(tokenId)) return false;
    this.inFlight.set(tokenId, (this.inFlight.get(tokenId) ?? 0) + 1);

    return true;
  }

  /** Call exactly once per reserved or granted slot. */
  release(tokenId: number): void {
    const remaining = (this.inFlight.get(tokenId) ?? 0) - 1;

    if (remaining > 0) this.inFlight.set(tokenId, remaining);
    else this.inFlight.delete(tokenId);
    this.offer(tokenId);
  }

  /** Resolves with the token whose slot now belongs to the caller. */
  async wait(
    ticket: QueueTicket,
    pinnedTokenId: number | undefined,
    signal: AbortSignal,
  ): Promise<number> {
    if (signal.aborted) throw abortError(signal);
    const candidates = this.candidates(pinnedTokenId);

    if (candidates.length === 0) throw new OpenAICapacityError("token_unavailable");

    // A token can become usable while the caller is still checking the quota of others.
    const free = candidates.find((tokenId) => this.tryReserve(tokenId));

    if (free !== undefined) return free;

    if (!ticket.admitted && this.waiters.length >= this.config.maxQueueSize) {
      throw new OpenAICapacityError("queue_full");
    }

    ticket.admitted = true;

    return new Promise<number>((resolve, reject) => {
      const leaveQueue = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
      };

      const waiter: Waiter = {
        sequence: ticket.sequence,
        pinnedTokenId,
        grant: (tokenId) => {
          leaveQueue();
          resolve(tokenId);
        },
        fail: (error) => {
          leaveQueue();
          reject(error);
        },
      };

      // The request's own timeout expiring in the queue is a capacity failure, not a cancellation.
      const onAbort = () => {
        const error = abortError(signal);
        waiter.fail(
          error.name === "TimeoutError" ? new OpenAICapacityError("queue_timeout") : error,
        );
      };

      const timer = setTimeout(
        () => waiter.fail(new OpenAICapacityError("queue_timeout")),
        Math.max(0, ticket.deadline - Date.now()),
      );

      signal.addEventListener("abort", onAbort, { once: true });
      const next = this.waiters.findIndex((other) => other.sequence > waiter.sequence);
      this.waiters.splice(next === -1 ? this.waiters.length : next, 0, waiter);
    });
  }

  /** Gives the token's free slots to the first waiters that can take them. */
  offer(tokenId: number): void {
    while (this.hasHeadroom(tokenId)) {
      const waiter = this.waiters.find(({ pinnedTokenId }) =>
        this.candidates(pinnedTokenId).includes(tokenId),
      );

      if (!waiter) return;
      this.tryReserve(tokenId);
      waiter.grant(tokenId);
    }
  }

  /** Fails the waiters that no active token inside its quota can serve. */
  failStranded(): void {
    const stranded = this.waiters.filter(
      ({ pinnedTokenId }) => this.candidates(pinnedTokenId).length === 0,
    );

    for (const waiter of stranded) waiter.fail(new OpenAICapacityError("token_unavailable"));
  }

  private candidates(pinnedTokenId: number | undefined): number[] {
    return this.activeTokens().flatMap(({ id, overQuota }) =>
      (pinnedTokenId === undefined ? !overQuota : id === pinnedTokenId) ? [id] : [],
    );
  }
}

const MAX_CONCURRENT_HANDSHAKES = 4;

/**
 * Caps how many WebSocket upgrades one token has in CONNECTING at once. A slot covers only the
 * handshake, never the response stream.
 */
export class HandshakeGate {
  private connecting = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit = MAX_CONCURRENT_HANDSHAKES) {}

  tryEnter(): boolean {
    if (this.connecting >= this.limit) return false;
    this.connecting++;

    return true;
  }

  enter(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));

    if (this.tryEnter()) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };

      const onAbort = () => {
        this.waiters.splice(this.waiters.indexOf(grant), 1);
        reject(abortError(signal!));
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  /** Hands the slot straight to the next waiter, so `connecting` changes only when none waits. */
  leave(): void {
    const next = this.waiters.shift();

    if (next) next();
    else this.connecting--;
  }
}
