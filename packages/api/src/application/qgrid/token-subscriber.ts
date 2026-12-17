/** tokens_changed LISTEN subscriber. */
import { getLogger } from "@logtape/logtape";
import { Client, type ClientConfig } from "pg";
import { z } from "zod";

import { type TokenSubsetA } from "../sonamu.generated";
import { TokenModel } from "../token/token.model";
import {
  AnthropicCredentials,
  AntigravityCredentials,
  OpenAICredentials,
} from "../token/token.types";
import { type QgridDispatcherClass } from "./qgrid.dispatcher";
import { type SubscriberStatus } from "./qgrid.types";

const logger = getLogger(["qgrid", "subscriber"]);

const TOKENS_CHANGED = "tokens_changed";
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;
const CONNECTION_TIMEOUT_MS = 5_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 30_000;

const NotifyPayload = z.object({ op: z.enum(["INSERT", "UPDATE", "DELETE"]), id: z.number() });

type CredentialRow = Pick<TokenSubsetA, "name" | "credentials">;

function openAICredentialsOf(row: CredentialRow): OpenAICredentials | undefined {
  const parsed = OpenAICredentials.safeParse(row.credentials);

  if (!parsed.success) logger.warn(`skipping token ${row.name}: credentials are not OpenAI`);

  return parsed.data;
}

function antigravityCredentialsOf(row: CredentialRow): AntigravityCredentials | undefined {
  const parsed = AntigravityCredentials.safeParse(row.credentials);

  if (!parsed.success) logger.warn(`skipping token ${row.name}: credentials are not Antigravity`);

  return parsed.data;
}

function anthropicCredentialsOf(row: CredentialRow): AnthropicCredentials | undefined {
  const parsed = AnthropicCredentials.safeParse(row.credentials);

  if (!parsed.success) logger.warn(`skipping token ${row.name}: credentials are not Anthropic`);

  return parsed.data;
}

export class TokenSubscriber {
  client: Client | null = null;
  reconcileTimer: NodeJS.Timeout | null = null;
  reconnectTimer: NodeJS.Timeout | null = null;
  shutdownRequested = false;
  attempt = 0;
  connectedAt: Date | null = null;
  lastReconcileAt: Date | null = null;
  operationChain: Promise<void> = Promise.resolve();
  tokenChangeHandler: (() => void) | null = null;
  onGrokReconciled: (() => void) | null = null;

  constructor(
    public connConfig: ClientConfig,
    public dispatcher: QgridDispatcherClass,
  ) {}

  notifyTokensChanged(): void {
    try {
      this.tokenChangeHandler?.();
    } catch (error) {
      logger.warn(
        `token change handler failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async start(): Promise<boolean> {
    this.shutdownRequested = false;
    this.ensureReconcileTimer();

    try {
      await this.connectAndReconcile();

      return true;
    } catch (e) {
      logger.warn(
        `subscriber start failed: ${e instanceof Error ? e.message : String(e)}, scheduling retry`,
      );
      this.retryLater();

      return false;
    }
  }

  async stop(): Promise<void> {
    this.shutdownRequested = true;

    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    await this.closeClient();
  }

  status(): SubscriberStatus {
    return {
      connected: this.client !== null && this.reconnectTimer === null,
      connectedAt: this.connectedAt,
      lastReconcileAt: this.lastReconcileAt,
      attempt: this.attempt,
    };
  }

  ensureReconcileTimer(): void {
    if (this.reconcileTimer) return;

    // LISTEN/NOTIFY 는 끊긴 동안 유실될 수 있어 주기적으로 DB 기준으로 맞춘다.
    this.reconcileTimer = setInterval(() => {
      this.reconcile().catch((e) =>
        logger.warn(`periodic reconcile failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    }, RECONCILE_INTERVAL_MS);
  }

  async connectAndReconcile(): Promise<void> {
    await this.connectAndListen();
    await this.reconcile();
    this.attempt = 0;
  }

  async connectAndListen(): Promise<void> {
    const client = new Client({
      ...this.connConfig,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      application_name: "qgrid-listener",
    });

    client.on("error", (e) => {
      logger.warn(`subscriber error: ${e.message}`);
      this.retryLater();
    });
    client.on("end", () => {
      if (!this.shutdownRequested) this.retryLater();
    });
    client.on("notification", (msg) => {
      if (msg.channel !== TOKENS_CHANGED || !msg.payload) return;
      this.handleNotification(msg.payload).catch((e) =>
        logger.warn(`handle NOTIFY failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    });

    try {
      await client.connect();
      await client.query("SET statement_timeout = 0");
      await client.query("SET idle_in_transaction_session_timeout = 0");
      await client.query(`LISTEN ${client.escapeIdentifier(TOKENS_CHANGED)}`);
    } catch (e) {
      client.removeAllListeners();
      await client.end().catch(() => {});
      throw e;
    }

    this.client = client;
    this.connectedAt = new Date();
    logger.info(`subscribed to ${TOKENS_CHANGED}`);
  }

  retryLater(): void {
    if (this.shutdownRequested) return;

    if (this.reconnectTimer) return;

    void this.closeClient();
    this.attempt += 1;
    const cap = Math.min(BACKOFF_BASE_MS * 2 ** this.attempt, BACKOFF_CAP_MS);
    const delay = Math.floor(Math.random() * cap);
    logger.info(`reconnecting in ${delay}ms (attempt ${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectAndReconcile().catch((e) => {
        logger.warn(`subscriber reconnect failed: ${e instanceof Error ? e.message : String(e)}`);
        this.retryLater();
      });
    }, delay);
  }

  async closeClient(): Promise<void> {
    const client = this.client;

    if (!client) return;

    this.client = null;
    client.removeAllListeners();
    await client.end().catch(() => {});
  }

  async handleNotification(payloadJson: string): Promise<void> {
    return this.enqueueOperation(() => this.handleNotificationNow(payloadJson));
  }

  async handleNotificationNow(payloadJson: string): Promise<void> {
    const payload = NotifyPayload.parse(JSON.parse(payloadJson));

    const previousRow = this.tokenChangeHandler
      ? this.dispatcher.tokens.get(payload.id)
      : undefined;

    const wasKeepaliveTarget = previousRow?.active === true && previousRow.provider === "anthropic";

    if (payload.op === "DELETE") {
      this.dispatcher.tokens.delete(payload.id);
      await this.dispatcher.openaiDispatcher
        ?.onTokenRemoved(payload.id)
        .catch((e) =>
          logger.warn(`openai token remove failed: ${e instanceof Error ? e.message : String(e)}`),
        );
      // 삭제된 토큰의 provider를 모를 수 있으므로 모든 풀에서 제거한다.
      this.dispatcher.anthropicDispatcher?.onTokenRemoved(payload.id);
      this.dispatcher.antigravityDispatcher?.onTokenRemoved(payload.id);
      await this.removeGrokToken(payload.id);
      logger.info(`NOTIFY ${payload.op} id=${payload.id} → removed from cache`);

      if (previousRow === undefined || wasKeepaliveTarget) this.notifyTokensChanged();

      return;
    }

    const row = await TokenModel.findOne("A", { id: payload.id });

    if (!row) {
      this.dispatcher.tokens.delete(payload.id);
      await this.dispatcher.openaiDispatcher
        ?.onTokenRemoved(payload.id)
        .catch((e) =>
          logger.warn(`openai token remove failed: ${e instanceof Error ? e.message : String(e)}`),
        );
      this.dispatcher.anthropicDispatcher?.onTokenRemoved(payload.id);
      this.dispatcher.antigravityDispatcher?.onTokenRemoved(payload.id);
      await this.removeGrokToken(payload.id);
      logger.info(`NOTIFY ${payload.op} id=${payload.id} → missing, removed from cache`);

      if (previousRow === undefined || wasKeepaliveTarget) this.notifyTokensChanged();

      return;
    }

    this.dispatcher.tokens.set(payload.id, row);

    if (row.provider === "openai") {
      const creds = openAICredentialsOf(row);
      const openaiDispatcher = this.dispatcher.openaiDispatcher;

      if (creds === undefined) {
        openaiDispatcher?.onTokenDeactivated(payload.id);
      } else if (payload.op === "INSERT" && row.active) {
        await openaiDispatcher
          ?.onTokenAdded(payload.id, row.name, creds, row.quota_threshold, row.weight)
          .catch((e) =>
            logger.warn(`openai token add failed: ${e instanceof Error ? e.message : String(e)}`),
          );
      } else if (row.active) {
        if (openaiDispatcher) {
          await openaiDispatcher
            .onTokenUpdated(payload.id, row.name, creds, row.quota_threshold, row.weight)
            .then(() => openaiDispatcher.onTokenActivated(payload.id))
            .catch((e) =>
              logger.warn(
                `openai token update failed: ${e instanceof Error ? e.message : String(e)}`,
              ),
            );
        }
      } else {
        openaiDispatcher?.onTokenDeactivated(payload.id);
      }
    } else if (row.provider === "anthropic") {
      const creds = anthropicCredentialsOf(row);

      if (creds === undefined) {
        this.dispatcher.anthropicDispatcher?.onTokenRemoved(payload.id);
      } else if (payload.op === "INSERT" && row.active) {
        this.dispatcher.anthropicDispatcher?.onTokenAdded(
          payload.id,
          row.name,
          creds,
          row.quota_threshold,
          row.weight,
        );
      } else if (row.active) {
        this.dispatcher.anthropicDispatcher?.onTokenUpdated(
          payload.id,
          row.name,
          creds,
          row.quota_threshold,
          row.weight,
        );
      } else {
        this.dispatcher.anthropicDispatcher?.onTokenRemoved(payload.id);
      }
    } else if (row.provider === "grok") {
      const grokDispatcher = this.dispatcher.grokDispatcher;

      if (grokDispatcher) {
        await Promise.resolve()
          .then(() => {
            if (payload.op === "INSERT" && row.active) {
              return grokDispatcher.onTokenAdded(
                payload.id,
                row.name,
                row.credentials,
                row.quota_threshold,
                row.weight,
              );
            }

            if (row.active) {
              return grokDispatcher.onTokenUpdated(
                payload.id,
                row.name,
                row.credentials,
                row.quota_threshold,
                row.weight,
              );
            }

            return grokDispatcher.onTokenRemoved(payload.id);
          })
          .catch((e) =>
            logger.warn(`grok token sync failed: ${e instanceof Error ? e.message : String(e)}`),
          );
      }
    } else if (row.provider === "antigravity") {
      const antigravityDispatcher = this.dispatcher.antigravityDispatcher;
      const credentials = antigravityCredentialsOf(row);

      if (!credentials || !row.active) {
        antigravityDispatcher?.onTokenRemoved(payload.id);
      } else {
        antigravityDispatcher?.onTokenUpserted({
          id: row.id,
          name: row.name,
          credentials,
          quotaThreshold: row.quota_threshold,
          weight: row.weight,
        });
      }
    }

    logger.info(`NOTIFY ${payload.op} id=${payload.id} (${row.name}) active=${row.active}`);
    const isKeepaliveTarget = row.active && row.provider === "anthropic";

    const keepaliveFlagChanged =
      isKeepaliveTarget &&
      previousRow !== undefined &&
      previousRow.keepalive_enabled !== row.keepalive_enabled;

    if (wasKeepaliveTarget !== isKeepaliveTarget || keepaliveFlagChanged) {
      this.notifyTokensChanged();
    }
  }

  async reconcile(): Promise<void> {
    return this.enqueueOperation(() => this.reconcileNow());
  }

  async reconcileNow(): Promise<void> {
    const previousAnthropicKeepalive = this.tokenChangeHandler
      ? new Map(
          [...this.dispatcher.tokens.values()].flatMap((row) =>
            row.active && row.provider === "anthropic" ? [[row.id, row.keepalive_enabled]] : [],
          ),
        )
      : null;

    await TokenModel.deactivateExpiredTokens();
    const rows = await TokenModel.findActive("A");
    this.dispatcher.replaceCache(rows);

    const anthropicRows: Array<{
      id: number;
      name: string;
      credentials: AnthropicCredentials;
      quotaThreshold: number | null;
      weight: number;
    }> = [];

    const anthropicKeepalive = new Map<number, boolean | undefined>();

    const openaiRows: Array<{
      id: number;
      name: string;
      credentials: OpenAICredentials;
      quotaThreshold: number | null;
      weight: number;
    }> = [];

    const antigravityRows: Array<{
      id: number;
      name: string;
      credentials: AntigravityCredentials;
      quotaThreshold: number | null;
      weight: number;
    }> = [];

    const grokRows: Array<{
      id: number;
      name: string;
      credentials: TokenSubsetA["credentials"];
      quotaThreshold: number | null;
      weight: number;
    }> = [];

    for (const r of rows) {
      if (r.provider === "anthropic") {
        const credentials = anthropicCredentialsOf(r);

        if (credentials !== undefined) {
          anthropicRows.push({
            id: r.id,
            name: r.name,
            credentials,
            quotaThreshold: r.quota_threshold,
            weight: r.weight,
          });
          anthropicKeepalive.set(r.id, r.keepalive_enabled);
        }
      } else if (r.provider === "openai") {
        const credentials = openAICredentialsOf(r);

        if (credentials !== undefined) {
          openaiRows.push({
            id: r.id,
            name: r.name,
            credentials,
            quotaThreshold: r.quota_threshold,
            weight: r.weight,
          });
        }
      } else if (r.provider === "antigravity") {
        const credentials = antigravityCredentialsOf(r);

        if (credentials !== undefined) {
          antigravityRows.push({
            id: r.id,
            name: r.name,
            credentials,
            quotaThreshold: r.quota_threshold,
            weight: r.weight,
          });
        }
      } else if (r.provider === "grok") {
        grokRows.push({
          id: r.id,
          name: r.name,
          credentials: r.credentials,
          quotaThreshold: r.quota_threshold,
          weight: r.weight,
        });
      }
    }

    this.dispatcher.anthropicDispatcher?.replaceTokens(anthropicRows);

    await this.dispatcher.openaiDispatcher
      ?.replaceTokens(openaiRows)
      .catch((e) =>
        logger.warn(`openai reconcile failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    this.dispatcher.antigravityDispatcher?.replaceTokens(antigravityRows);
    const grokDispatcher = this.dispatcher.grokDispatcher;

    if (grokDispatcher) {
      try {
        await Promise.resolve().then(() => grokDispatcher.replaceTokens(grokRows));
        this.onGrokReconciled?.();
      } catch (e) {
        logger.warn(`grok reconcile failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    this.lastReconcileAt = new Date();

    if (
      previousAnthropicKeepalive &&
      (previousAnthropicKeepalive.size !== anthropicRows.length ||
        anthropicRows.some(
          (row) =>
            !previousAnthropicKeepalive.has(row.id) ||
            previousAnthropicKeepalive.get(row.id) !== anthropicKeepalive.get(row.id),
        ))
    ) {
      this.notifyTokensChanged();
    }
  }

  // Grok dispatcher 는 선택적으로 주입된다. 동기/비동기 구현 모두의 실패를 격리한다.
  async removeGrokToken(id: number): Promise<void> {
    const grokDispatcher = this.dispatcher.grokDispatcher;

    if (!grokDispatcher) return;
    await Promise.resolve()
      .then(() => grokDispatcher.onTokenRemoved(id))
      .catch((e) =>
        logger.warn(`grok token remove failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  }

  enqueueOperation(operation: () => Promise<void>): Promise<void> {
    const next = this.operationChain.then(operation, operation);
    this.operationChain = next.catch(() => {});

    return next;
  }
}
