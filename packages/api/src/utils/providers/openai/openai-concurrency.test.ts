import { afterEach, describe, expect, it, vi } from "vitest";

import { type GenerateRequest } from "../common/provider-dispatcher";
import { type OpenAINormalizedEvent } from "./openai-backend-protocol";
import { HandshakeGate, OpenAICapacityError, OpenAIConcurrencyLimiter } from "./openai-concurrency";
import { OpenAIDispatcher } from "./openai-dispatcher";
import { type OpenAIConcurrencyConfig } from "./openai-transport-config";

const credentials = {
  accessToken: "access",
  refreshToken: "refresh",
  accessTokenExpiresAt: 1,
  accountId: "acct",
};

type Running = { tokenId: number; id: string; finish: () => void; fail: (error: Error) => void };

function setup(
  concurrency: Partial<OpenAIConcurrencyConfig> = {},
  usedPercent: (accountId: string) => number | Promise<number> = () => 0,
) {
  const running: Running[] = [];
  const started: string[] = [];
  const dispatcher = new OpenAIDispatcher("https", {
    concurrency: { maxConcurrencyPerToken: 1, maxQueueSize: 10, queueTimeoutMs: 60_000, ...concurrency },
    fetch: async (_url, init) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-ID") ?? "";
      return Response.json({
        rate_limits: { primary_window: { used_percent: await usedPercent(accountId) } },
      });
    },
    clientFactory: (_options, tokenId) => ({
      async *responses(options, signal): AsyncGenerator<OpenAINormalizedEvent> {
        const id = options.model;
        started.push(`${id}@${tokenId}`);
        await new Promise<void>((resolve, reject) => {
          running.push({ tokenId, id, finish: resolve, fail: reject });
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        yield { type: "completed", responseId: id };
      },
    }),
  });
  const send = (id: string, overrides: Partial<GenerateRequest> = {}) => {
    const result = dispatcher.generate({
      model: id,
      coldInput: [{ type: "text", text: "x", text_elements: [] }],
      ...overrides,
    });
    result.catch(() => undefined);
    return result;
  };
  const finish = (id: string) => running.find((request) => request.id === id)!.finish();
  return { dispatcher, running, started, send, finish };
}

function addToken(dispatcher: OpenAIDispatcher, id: number, threshold?: number) {
  return dispatcher.onTokenAdded(id, `t${id}`, { ...credentials, accountId: `acct${id}` }, threshold);
}

/** Lets every pending promise continuation run without moving timers. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

const PINNED = (tokenId: number) => ({ preferredTokenId: tokenId, requirePreferredToken: true });

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenAI per-token concurrency", () => {
  it("spills over to another token at the cap and queues once every token is full", async () => {
    const t = setup({ maxConcurrencyPerToken: 2 });
    await addToken(t.dispatcher, 1);
    await addToken(t.dispatcher, 2);

    // Cache affinity prefers token 1 but does not require it.
    for (const id of ["a", "b", "c", "d", "e"]) t.send(id, { preferredTokenId: 1 });
    await settle();
    expect(t.started).toEqual(["a@1", "b@1", "c@2", "d@2"]);
    expect(t.dispatcher.inFlight).toBe(4);

    t.finish("c");
    await settle();
    expect(t.started.at(-1)).toBe("e@2");
  });

  it("keeps an explicit token's request on that token while another has headroom", async () => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    await addToken(t.dispatcher, 2);
    t.send("a", PINNED(1));
    const pinned = t.send("b", PINNED(1));
    await settle();
    expect(t.started).toEqual(["a@1"]);

    // The queued pinned request does not hold up a request token 2 can serve.
    t.send("c");
    await settle();
    expect(t.started).toEqual(["a@1", "c@2"]);

    t.finish("a");
    await settle();
    t.finish("b");
    await expect(pinned).resolves.toMatchObject({ tokenName: "t1" });
  });

  it("hands a freed slot to the first compatible waiter, never to a newcomer", async () => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    await addToken(t.dispatcher, 2);
    t.send("a", PINNED(1));
    t.send("b", PINNED(2));
    await settle();
    t.send("pinned-2", PINNED(2));
    t.send("first");
    t.send("second");
    await settle();

    t.finish("a");
    t.send("newcomer");
    await settle();
    expect(t.started.slice(2)).toEqual(["first@1"]);

    t.finish("b");
    await settle();
    expect(t.started.at(-1)).toBe("pinned-2@2");
    t.finish("first");
    await settle();
    t.finish("second");
    await settle();
    expect(t.started.slice(4)).toEqual(["second@1", "newcomer@1"]);
  });

  it("never exceeds the cap or leaks a slot under mixed completions, failures, and aborts", async () => {
    const t = setup({ maxConcurrencyPerToken: 3, maxQueueSize: 200 });
    await addToken(t.dispatcher, 1);
    await addToken(t.dispatcher, 2);
    const results = Array.from({ length: 60 }, (_, i) => {
      const controller = new AbortController();
      if (i % 7 === 0) setImmediate(() => controller.abort());
      return t.send(`r${i}`, {
        abortSignal: controller.signal,
        ...(i % 3 === 0 ? PINNED((i % 2) + 1) : {}),
      });
    });
    const settled = Promise.allSettled(results);
    let peak = 0;

    for (let round = 0; round < 80; round++) {
      await settle();
      peak = Math.max(peak, t.dispatcher.inFlight);
      const request = t.running.shift();
      if (round % 5 === 0) request?.fail(new Error("upstream"));
      else request?.finish();
    }

    await settled;
    expect(peak).toBe(6);
    expect(t.dispatcher.inFlight).toBe(0);

    // Every slot is back: both tokens can fill to the cap again, and no further.
    const before = t.started.length;
    for (let i = 0; i < 8; i++) t.send(`again${i}`);
    await settle();
    expect(t.started.length - before).toBe(6);
  });

  it("drops an aborted waiter without taking a slot", async () => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    t.send("a");
    const controller = new AbortController();
    const aborted = t.send("b", { abortSignal: controller.signal });
    t.send("c");
    await settle();
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

    t.finish("a");
    await settle();
    expect(t.started).toEqual(["a@1", "c@1"]);
  });

  it("returns a slot whose new owner aborts in the same tick as the handoff", async () => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    const first = t.send("a");
    const controller = new AbortController();
    const aborted = t.send("b", { abortSignal: controller.signal });
    t.send("c");
    await settle();
    // Runs right after the first request released its slot to "b".
    void first.then(() => controller.abort());
    t.finish("a");
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    await settle();
    expect(t.started.at(-1)).toBe("c@1");
    expect(t.dispatcher.inFlight).toBe(1);
  });

  it("rejects with a capacity error when the queue is full", async () => {
    const t = setup({ maxQueueSize: 1 });
    await addToken(t.dispatcher, 1);
    t.send("a");
    t.send("b");
    await settle();
    const error = await t.send("c").catch((caught) => caught);
    expect(error).toBeInstanceOf(OpenAICapacityError);
    expect(error).toMatchObject({ reason: "queue_full", retryAfterSeconds: 30 });

    t.finish("a");
    await settle();
    expect(t.started).toEqual(["a@1", "b@1"]);
  });

  it.each([
    ["the queue timeout", { queueTimeoutMs: 20 }, {}],
    ["the request's own timeout", {}, { timeoutMs: 20 }],
  ])("rejects a waiter with a capacity error after %s", async (_label, config, overrides) => {
    const t = setup(config);
    await addToken(t.dispatcher, 1);
    t.send("a");
    await expect(t.send("b", overrides)).rejects.toMatchObject({
      name: "OpenAICapacityError",
      reason: "queue_timeout",
    });

    t.send("c");
    t.finish("a");
    await settle();
    expect(t.started).toEqual(["a@1", "c@1"]);
  });

  it("starts the TTFT clock after the queue wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = setup();
    await addToken(t.dispatcher, 1);
    t.send("a");
    const queued = t.send("b");
    await settle();
    vi.setSystemTime(Date.now() + 30_000);
    t.finish("a");
    await settle();
    t.finish("b");
    expect((await queued).durationMs).toBeLessThan(1_000);
  });

  it.each(["remove", "deactivate", "stop"])("fails waiters no active token can serve on %s", async (how) => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    await addToken(t.dispatcher, 2);
    t.send("a", PINNED(1));
    t.send("b", PINNED(2));
    const pinned = t.send("pinned", PINNED(1));
    const any = t.send("any");
    await settle();

    if (how === "remove") await t.dispatcher.onTokenRemoved(1);
    else if (how === "deactivate") t.dispatcher.onTokenDeactivated(1);
    else await t.dispatcher.stop();
    await expect(pinned).rejects.toMatchObject({ reason: "token_unavailable" });

    if (how === "stop") {
      await expect(any).rejects.toMatchObject({ reason: "token_unavailable" });
      return;
    }

    // A slot released on the gone token goes to nobody; token 2 still serves the other waiter.
    t.finish("a");
    await settle();
    expect(t.started).toEqual(["a@1", "b@2"]);
    t.finish("b");
    await settle();
    expect(t.started.at(-1)).toBe("any@2");
  });

  it("serves waiters from a token that is added or re-activated while they queue", async () => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    t.send("a");
    t.send("b");
    t.send("c");
    await settle();
    await addToken(t.dispatcher, 2);
    await settle();
    expect(t.started).toEqual(["a@1", "b@2"]);

    t.dispatcher.onTokenDeactivated(1);
    t.finish("a");
    await settle();
    expect(t.started).toHaveLength(2);
    t.dispatcher.onTokenActivated(1);
    await settle();
    expect(t.started.at(-1)).toBe("c@1");
  });

  it("does not run a waiter on a token over its quota threshold and keeps its place in line", async () => {
    const used: Record<string, number> = { acct1: 0, acct2: 90 };
    const t = setup({}, (accountId) => used[accountId]!);
    await addToken(t.dispatcher, 1);
    t.send("a");
    t.send("first");
    t.send("second");
    await settle();

    // Token 2 has a free slot but is over its threshold; it is offered to "first" and turned down.
    await addToken(t.dispatcher, 2, 80);
    await settle();
    expect(t.started).toEqual(["a@1"]);
    t.finish("a");
    await settle();
    expect(t.started).toEqual(["a@1", "first@1"]);

    // Raising the threshold makes token 2 usable for the request that is still waiting.
    await t.dispatcher.onTokenUpdated(2, "t2", { ...credentials, accountId: "acct2" }, 95);
    await settle();
    expect(t.started.at(-1)).toBe("second@2");
  });

  it("takes a free token added during its quota lookup even when no queueing is allowed", async () => {
    let answer!: (percent: number) => void;
    const t = setup({ maxQueueSize: 0 }, () => new Promise<number>((resolve) => (answer = resolve)));
    await addToken(t.dispatcher, 1, 80);
    t.send("a");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    t.send("b");
    await settle();
    await addToken(t.dispatcher, 2);
    answer(0);
    await settle();
    expect(t.started).toEqual(["a@1", "b@2"]);
  });

  describe("with token 1 busy, token 2 over quota, and a request queued", () => {
    async function queued(lookup: () => number | Promise<number>) {
      vi.useFakeTimers({ toFake: ["Date"] });
      let first = true;
      const t = setup({}, () => {
        if (!first) return lookup();
        first = false;
        return 90;
      });
      await addToken(t.dispatcher, 1);
      await addToken(t.dispatcher, 2, 80);
      t.send("a", PINNED(1));
      await settle();
      const waiter = t.send("waiter");
      await settle();
      expect(t.started).toEqual(["a@1"]);
      // Past the 60-second rate-limit cache, so the next request looks token 2 up again.
      vi.setSystemTime(Date.now() + 61_000);
      return { ...t, waiter };
    }

    it.each([
      ["recovers", () => 10],
      ["fails its lookup (fail-open)", () => Promise.reject(new Error("usage API down"))],
    ])("serves the queued request before a newcomer when token 2 %s", async (_label, lookup) => {
      const t = await queued(lookup);
      t.send("newcomer");
      await settle();
      expect(t.started).toEqual(["a@1", "waiter@2"]);
    });

    it("still serves it when the newcomer disconnects during the lookup", async () => {
      let answer!: (percent: number) => void;
      const t = await queued(() => new Promise<number>((resolve) => (answer = resolve)));
      const controller = new AbortController();
      t.send("newcomer", { abortSignal: controller.signal });
      await settle();
      controller.abort();
      await settle();
      answer(10);
      await settle();
      expect(t.started).toEqual(["a@1", "waiter@2"]);
    });

    it("fails it once token 2 is the only token left", async () => {
      const t = await queued(() => 90);
      await t.dispatcher.onTokenRemoved(1);
      await expect(t.waiter).rejects.toMatchObject({ reason: "token_unavailable" });
    });
  });

  it("sees a threshold raised while another token's lookup was still pending", async () => {
    const answers = new Map<string, (percent: number) => void>();
    const t = setup({}, (accountId) =>
      accountId === "acct2"
        ? 90
        : new Promise<number>((resolve) => answers.set(accountId, resolve)),
    );
    await addToken(t.dispatcher, 1, 80);
    await addToken(t.dispatcher, 2, 80);
    t.send("a", PINNED(1));
    t.send("b");
    await settle();
    await t.dispatcher.onTokenUpdated(2, "t2", { ...credentials, accountId: "acct2" }, 95);
    answers.get("acct1")!(0);
    await settle();
    expect(t.started).toEqual(["a@1", "b@2"]);
  });

  it.each(["remove", "deactivate"])("answers a capacity error when the granted token is gone after the quota recheck (%s)", async (how) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let answer: ((percent: number) => void) | undefined;
    let lookups = 0;
    const t = setup({}, () =>
      lookups++ === 0 ? 0 : new Promise<number>((resolve) => (answer = resolve)),
    );
    await addToken(t.dispatcher, 1, 80);
    t.send("a");
    await settle();
    const waiter = t.send("b", PINNED(1));
    await settle();
    vi.setSystemTime(Date.now() + 61_000);
    t.finish("a");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));

    if (how === "remove") await t.dispatcher.onTokenRemoved(1);
    else t.dispatcher.onTokenDeactivated(1);
    answer!(0);
    await expect(waiter).rejects.toMatchObject({ reason: "token_unavailable" });
    expect(t.started).toEqual(["a@1"]);
  });

  it("moves queued requests to the new token when a reconcile swaps the whole set", async () => {
    const t = setup();
    await addToken(t.dispatcher, 1);
    t.send("a");
    t.send("b");
    await settle();
    await t.dispatcher.replaceTokens([{ id: 2, name: "t2", credentials, weight: 1 }]);
    await settle();
    expect(t.started).toEqual(["a@1", "b@2"]);
  });

  it("gives every client of a token one handshake gate, even after the token is re-added", async () => {
    const gates: unknown[] = [];
    const d = new OpenAIDispatcher("websocket", {
      clientFactory: (options) => {
        gates.push(options.handshakeGate);
        return {
          async *responses(): AsyncGenerator<OpenAINormalizedEvent> {
            yield { type: "completed", responseId: "r" };
          },
        };
      },
    });
    const run = () => d.generate({ model: "m", coldInput: [{ type: "text", text: "x", text_elements: [] }] });
    await addToken(d, 1);
    await run();
    await d.onTokenRemoved(1);
    await addToken(d, 1);
    await run();
    expect(gates).toHaveLength(2);
    expect(gates[0]).toBeInstanceOf(HandshakeGate);
    expect(gates[1]).toBe(gates[0]);
  });

  it("runs everything at once with a cap of 0", async () => {
    const t = setup({ maxConcurrencyPerToken: 0, maxQueueSize: 0 });
    await addToken(t.dispatcher, 1);
    const results = Array.from({ length: 50 }, (_, i) => t.send(`r${i}`));
    await settle();
    expect(t.dispatcher.inFlight).toBe(50);
    t.running.forEach((request) => request.finish());
    await Promise.all(results);
    expect(t.dispatcher.inFlight).toBe(0);
  });
});

describe("OpenAIConcurrencyLimiter", () => {
  const limiterFor = (...tokenIds: number[]) =>
    new OpenAIConcurrencyLimiter(
      { maxConcurrencyPerToken: 1, maxQueueSize: 10, queueTimeoutMs: 60_000 },
      () => tokenIds.map((id) => ({ id, overQuota: false })),
    );
  const signal = new AbortController().signal;

  it("transfers a released slot before release returns", async () => {
    const limiter = limiterFor(1);
    expect(limiter.tryReserve(1)).toBe(true);
    const waiter = limiter.wait(limiter.openTicket(), undefined, signal);

    limiter.release(1);
    // Same synchronous step as the release: a newcomer must already find the slot taken.
    expect(limiter.tryReserve(1)).toBe(false);
    await expect(waiter).resolves.toBe(1);

    limiter.release(1);
    expect(limiter.tryReserve(1)).toBe(true);
  });

  it("puts a request that has to wait again back in its arrival order", async () => {
    const limiter = limiterFor(1);
    limiter.tryReserve(1);
    const early = limiter.openTicket();
    const order: string[] = [];
    const late = limiter.wait(limiter.openTicket(), undefined, signal).then(() => order.push("late"));
    const again = limiter.wait(early, undefined, signal).then(() => order.push("early"));

    limiter.release(1);
    await again;
    limiter.release(1);
    await late;
    expect(order).toEqual(["early", "late"]);
  });
});

describe("HandshakeGate", () => {
  it("admits waiters in order and skips aborted ones without losing the slot", async () => {
    const gate = new HandshakeGate(1);
    const order: string[] = [];
    await gate.enter();
    const controller = new AbortController();
    const aborted = gate.enter(controller.signal);
    const second = gate.enter().then(() => order.push("second"));
    const third = gate.enter().then(() => order.push("third"));
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(gate.tryEnter()).toBe(false);

    gate.leave();
    await second;
    expect(order).toEqual(["second"]);
    gate.leave();
    await third;
    gate.leave();
    expect(gate.tryEnter()).toBe(true);
  });
});
