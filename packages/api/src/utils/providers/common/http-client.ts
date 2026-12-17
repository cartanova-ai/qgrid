import {
  Agent,
  FormData as UndiciFormData,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from "undici";

// Node's default undici Agent closes idle keep-alive sockets after 4 s, forcing a fresh TCP+TLS
// handshake between conversational turns and tool-loop steps. A shared 60 s keep-alive pool with
// long headers/body budgets reuses warm connections to chatgpt.com, api.x.ai, and api.anthropic.com
// while each call bounds its own lifetime via AbortSignal.
const PROVIDER_KEEP_ALIVE_TIMEOUT_MS = 60_000;
const PROVIDER_KEEP_ALIVE_MAX_TIMEOUT_MS = 300_000;
const PROVIDER_HEADERS_TIMEOUT_MS = 600_000;

const nativeFetch = globalThis.fetch;

let sharedAgent: Agent | null = null;

function getProviderAgent(): Agent {
  if (!sharedAgent) {
    sharedAgent = new Agent({
      keepAliveTimeout: PROVIDER_KEEP_ALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: PROVIDER_KEEP_ALIVE_MAX_TIMEOUT_MS,
      headersTimeout: PROVIDER_HEADERS_TIMEOUT_MS,
      bodyTimeout: 0,
    });
  }

  return sharedAgent;
}

function toUndiciInit(init: RequestInit | undefined, dispatcher: Agent): UndiciRequestInit {
  const out: UndiciRequestInit = { dispatcher };

  if (!init) return out;

  if (init.method !== undefined) out.method = init.method;

  if (init.redirect !== undefined) out.redirect = init.redirect;

  if (init.signal !== undefined && init.signal !== null) out.signal = init.signal;

  if (init.headers !== undefined) {
    if (init.headers instanceof Headers) {
      const entries: Record<string, string> = {};
      init.headers.forEach((value, key) => {
        entries[key] = value;
      });
      out.headers = entries;
    } else {
      out.headers = init.headers;
    }
  }

  if (init.body !== undefined && init.body !== null) {
    if (
      init.body instanceof Uint8Array ||
      init.body instanceof ArrayBuffer ||
      init.body instanceof URLSearchParams ||
      Object.prototype.toString.call(init.body) === "[object String]"
    ) {
      // SAFETY: All four checked body shapes are directly accepted by undici's BodyInit.
      out.body = init.body as UndiciRequestInit["body"];
    } else if (init.body instanceof FormData) {
      // Node's global FormData and npm undici's FormData use separate internal brands; copy entries
      // into undici's FormData so multipart boundaries and File payloads serialize intact.
      const form = new UndiciFormData();
      init.body.forEach((value, key) => {
        if (value instanceof Blob) {
          form.append(key, value, value instanceof File ? value.name : undefined);
        } else {
          form.append(key, value);
        }
      });
      out.body = form;
    } else if (init.body instanceof Blob) {
      // SAFETY: Node's global Blob satisfies undici's runtime Blob body serialization.
      out.body = init.body as UndiciRequestInit["body"];
    }
  }

  return out;
}

/**
 * Shared provider HTTP fetch with 60 s keep-alive pooling. Delegates to `globalThis.fetch` whenever
 * tests stub global fetch, and pairs the undici Agent with same-package `undici.fetch` so it stays
 * compatible across Node 22, 24, and 26.
 */
export const providerFetch: typeof fetch = async (input, init) => {
  if (globalThis.fetch !== nativeFetch) {
    return globalThis.fetch(input, init);
  }

  const url = input instanceof Request ? input.url : input;
  const response = await undiciFetch(url, toUndiciInit(init, getProviderAgent()));
  const headers = new Headers();
  response.headers.forEach((value, key) => {
    headers.append(key, value);
  });

  // SAFETY: undici's ReadableStream<Uint8Array> is the exact WHATWG stream accepted by Node's Response.
  const body =
    response.status === 204 || response.status === 205 || response.status === 304
      ? null
      : (response.body as BodyInit | null);

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

export async function closeProviderHttpClient(): Promise<void> {
  const agent = sharedAgent;
  sharedAgent = null;

  if (agent) await agent.close().catch(() => undefined);
}
