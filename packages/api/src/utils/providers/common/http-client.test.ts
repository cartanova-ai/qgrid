import http from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { closeProviderHttpClient, providerFetch } from "./http-client";

describe("providerFetch", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await closeProviderHttpClient();
  });

  it("reuses a keep-alive TCP socket across sequential requests and streams responses", async () => {
    let connections = 0;

    const server = http.createServer((req, res) => {
      if (req.url === "/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => {
          res.end("data: two\n\n");
        }, 15);

        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain", "X-Test": "ok" });
      res.end("hello");
    });

    server.keepAliveTimeout = 60_000;
    server.on("connection", () => {
      connections += 1;
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const r1 = await providerFetch(`http://127.0.0.1:${port}/ping`);
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-test")).toBe("ok");
      expect(await r1.text()).toBe("hello");

      await new Promise((resolve) => setTimeout(resolve, 25));

      const r2 = await providerFetch(`http://127.0.0.1:${port}/stream`);
      expect(r2.status).toBe(200);
      expect(await r2.text()).toBe("data: one\n\ndata: two\n\n");
      expect(connections).toBe(1);
    } finally {
      await closeProviderHttpClient();
      server.close();
    }
  });

  it("delegates to globalThis.fetch when tests stub fetch", async () => {
    const stub = vi.fn(async () => new Response("stubbed", { status: 201 }));
    vi.stubGlobal("fetch", stub);

    const res = await providerFetch("https://example.invalid/test", { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("stubbed");
    expect(stub).toHaveBeenCalledWith("https://example.invalid/test", { method: "POST" });
  });
});
