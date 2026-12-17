import path from "path";

import { getConsoleSink } from "@logtape/logtape";
import { getLogger } from "@logtape/logtape";
import { getPrettyFormatter } from "@logtape/pretty";
import { type FastifyReply, type FastifyRequest } from "fastify";
import { CachePresets, defineConfig } from "sonamu";
import { drivers as cacheDrivers, store } from "sonamu/cache";
import { z } from "zod";

import { monitLogSink } from "./application/monit/log-buffer";
import { claudeLauncherHandler } from "./application/qgrid/claude-launcher";
import {
  rescheduleExpiredTokenReminder,
  startExpiredTokenReminder,
  stopExpiredTokenReminder,
} from "./application/qgrid/expired-token-reminder";
import { chatCompletionsHandler } from "./application/qgrid/openai-compat";
import { startStaleRunCleanup, stopStaleRunCleanup } from "./application/qgrid/qgrid-run-lifecycle";
import { QgridDispatcher } from "./application/qgrid/qgrid.dispatcher";
import {
  mapRequestBodyTooLarge,
  persistGrokCredentials,
  QgridFrame,
} from "./application/qgrid/qgrid.frame";
import { REQUEST_BODY_LIMIT_BYTES } from "./application/qgrid/qgrid.types";
import { TokenSubscriber } from "./application/qgrid/token-subscriber";
import { ensureTokensTrigger } from "./application/qgrid/token-trigger-setup";
import {
  rescheduleTokenWindowKeepalive,
  startTokenWindowKeepalive,
  stopTokenWindowKeepalive,
} from "./application/qgrid/token-window-keepalive";
import { loadSettings, setSettingChangeHandler } from "./application/setting/setting.store";
import { handleServerError } from "./server-error-handler";
import { AnthropicDispatcher } from "./utils/providers/anthropic/anthropic-dispatcher";
import { agyLogins } from "./utils/providers/antigravity/agy-login";
import { AntigravityDispatcher } from "./utils/providers/antigravity/antigravity-dispatcher";
import { closeProviderHttpClient } from "./utils/providers/common/http-client";
import { GrokDispatcher, GrokRefreshCoordinator } from "./utils/providers/grok";
import { GrokMediaClient } from "./utils/providers/grok/grok-media-client";
import { GrokVoiceClient } from "./utils/providers/grok/grok-voice-client";
import { stopOpenAICallbackRelay } from "./utils/providers/openai/openai-callback-relay";
import { OpenAIDispatcher } from "./utils/providers/openai/openai-dispatcher";

// Repeated query keys arrive as arrays; the callback then treats the request as missing params.
const oauthCallbackQuerySchema = z.looseObject({
  code: z.string().optional(),
  state: z.string().optional(),
});

async function oauthCallback(request: FastifyRequest, reply: FastifyReply) {
  const { code, state } = oauthCallbackQuerySchema.safeParse(request.query).data ?? {};

  if (!code || !state) {
    return reply.redirect("/?oauth=error&reason=missing_params");
  }

  try {
    return QgridFrame.handleOAuthCallback(code, state, reply);
  } catch {
    return reply.redirect("/?oauth=error&reason=callback_failed");
  }
}

const host = process.env.HOST ?? "localhost";
const port = Number(process.env.PORT ?? 44900);

const connConfig = {
  host: process.env.SONAMU_DB_HOST ?? "localhost",
  port: Number(process.env.SONAMU_DB_PORT ?? 5432),
  user: process.env.SONAMU_DB_USER ?? "postgres",
  password: process.env.SONAMU_DB_PASSWORD ?? "postgres",
  database: process.env.SONAMU_DB_NAME ?? "qgrid",
};

export default defineConfig({
  projectName: process.env.PROJECT_NAME ?? "Qgrid",
  database: {
    defaultOptions: {
      connection: {
        ...connConfig,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
      },
      pool: {
        min: 2,
        max: 20,
        idleTimeoutMillis: 30000,
      },
    },
  },
  api: {
    dir: "api",
    timezone: "Asia/Seoul",
    route: {
      prefix: "/api",
    },
  },
  i18n: {
    defaultLocale: "ko",
    supportedLocales: ["ko", "en"],
  },
  sync: {
    targets: ["web"],
  },
  test: {
    parallel: true,
    maxWorkers: 4,
    devRunner: { enabled: true },
  },
  logging: {
    sinks: {
      console: getConsoleSink({
        formatter: getPrettyFormatter({
          timestamp: "time",
          categoryWidth: 20,
          categoryTruncate: "middle",
        }),
      }),
      // Monit 탭용 in-memory ring buffer. 포맷은 sink 별 — 콘솔 출력은 그대로다.
      monit: monitLogSink,
    },
    loggers: [
      // qgrid 로그 (요청 분배, oauth/usage API)
      { category: ["qgrid"], sinks: ["console", "monit"], lowestLevel: "info" },
      // sonamu 로그는 warning 이상만
      { category: ["sonamu"], sinks: ["console", "monit"], lowestLevel: "warning" },
      // fastify 로그 차단
      { category: ["fastify"], sinks: [], lowestLevel: "fatal" },
    ],
  },
  server: {
    listen: { port, host },
    fastify: {
      // Grok media input limits are derived from this; see MEDIA_MAX_INLINE_BYTES.
      bodyLimit: REQUEST_BODY_LIMIT_BYTES,
    },
    plugins: {
      formbody: true,
      qs: true,
      sse: true,
      // @fastify/websocket for @websocket routes (transcribeStream); without it upgrades hang.
      ws: true,
      multipart: { limits: { fileSize: 1024 * 1024 * 30 } },
      static: {
        root: path.join(import.meta.dirname, "/../", "public"),
        prefix: "/api/public",
      },
      custom: (server) => {
        server.get("/callback", oauthCallback);
        server.get("/auth/callback", oauthCallback);
        server.get("/api/qgrid/claudeLauncher", claudeLauncherHandler);
        server.post("/v1/chat/completions", chatCompletionsHandler);
      },
    },
    apiConfig: {
      contextProvider: (defaultContext, request) => {
        return {
          ...defaultContext,
          ip: request.ip,
          body: request.body,
        };
      },
      guardHandler: () => {},
      cacheControlHandler: (req) => {
        if (req.type === "api") return CachePresets.noCache;

        if (req.type === "csr") return CachePresets.shortLived;

        // Sonamu serves fingerprinted assets with its default immutable policy.
        return undefined;
      },
    },
    cache: {
      default: "main",
      stores: {
        main: store().useL1Layer(cacheDrivers.memory({ maxSize: "50mb" })),
      },
      ttl: "5m",
      prefix: "",
    },
    lifecycle: {
      onStart: async () => {
        const log = getLogger(["qgrid", "startup"]);

        // dispatcher 가 생성자에서 워커 설정을 읽으므로 그 전에 올려야 한다.
        await loadSettings();
        // 런타임 설정 소비자를 상위 계층에서 연결해 setting 모듈이 qgrid 를 역참조하지 않게 한다.
        setSettingChangeHandler((key) => {
          if (key === "slack.expiryReminderMinutes" || key === "slack.remindersEnabled") {
            rescheduleExpiredTokenReminder();
          }

          if (key === "qgrid.tokenWindowKeepaliveEnabled") {
            void rescheduleTokenWindowKeepalive();
          }
        });

        let triggerReady = true;

        try {
          await ensureTokensTrigger(connConfig);
        } catch (e) {
          triggerReady = false;
          log.warn(`trigger setup failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        const subscriber = new TokenSubscriber(connConfig, QgridDispatcher);
        QgridDispatcher.subscriber = subscriber;

        // 기동 상태를 남긴다 — HTTP 는 이미 열려 있어서, 준비 전 요청이 "잠시 후 되는지"
        // "재시도해도 안 되는지"를 구분해 응답해야 한다(503 vs 500).
        try {
          const openaiDispatcher = new OpenAIDispatcher();
          await openaiDispatcher.start();
          QgridDispatcher.openaiDispatcher = openaiDispatcher;
          QgridDispatcher.startupState.openai = "ready";
        } catch (e) {
          QgridDispatcher.startupState.openai = "failed";
          log.warn(`openai dispatcher failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        try {
          const anthropicDispatcher = new AnthropicDispatcher();
          await anthropicDispatcher.start();
          QgridDispatcher.anthropicDispatcher = anthropicDispatcher;
          QgridDispatcher.startupState.anthropic = "ready";
        } catch (e) {
          QgridDispatcher.startupState.anthropic = "failed";
          log.warn(`anthropic dispatcher failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        let grokDispatcherReady = false;

        try {
          const grokRefresher = new GrokRefreshCoordinator({ persist: persistGrokCredentials });

          const grokDispatcher = new GrokDispatcher({
            refresher: grokRefresher,
            media: new GrokMediaClient(),
            voice: new GrokVoiceClient(),
          });

          await grokDispatcher.start();
          QgridFrame.grokRefresher = grokRefresher;
          QgridDispatcher.grokDispatcher = grokDispatcher;
          QgridDispatcher.startupState.grok = "starting";
          grokDispatcherReady = true;
        } catch (e) {
          QgridDispatcher.startupState.grok = "failed";
          log.warn(`grok dispatcher failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        try {
          const antigravityDispatcher = new AntigravityDispatcher();
          await antigravityDispatcher.start();
          QgridDispatcher.antigravityDispatcher = antigravityDispatcher;
          QgridDispatcher.startupState.antigravity = "ready";
        } catch (e) {
          QgridDispatcher.startupState.antigravity = "failed";
          log.warn(`antigravity dispatcher failed: ${e instanceof Error ? e.message : String(e)}`);
        }

        let grokReconciled = false;

        subscriber.onGrokReconciled = () => {
          grokReconciled = true;

          if (grokDispatcherReady) QgridDispatcher.startupState.grok = "ready";
        };

        const started = await subscriber.start();

        if (!started) {
          await subscriber
            .reconcile()
            .catch((e) =>
              log.warn(
                `initial token reconcile failed: ${e instanceof Error ? e.message : String(e)}`,
              ),
            );
        }

        if (grokDispatcherReady && !grokReconciled) {
          QgridDispatcher.startupState.grok = "failed";
        }

        subscriber.tokenChangeHandler = () => {
          void rescheduleTokenWindowKeepalive();
        };

        startStaleRunCleanup();
        startExpiredTokenReminder();
        void startTokenWindowKeepalive();

        const anthropicCount = QgridDispatcher.anthropicDispatcher?.tokenPool.size ?? 0;
        const openaiCount = QgridDispatcher.openaiDispatcher?.countActiveTokens() ?? 0;

        log.info(`listening on http://${host}:${port}`);
        log.info(`anthropic: ${anthropicCount} tokens ready`);
        log.info(`openai: ${openaiCount} tokens ready`);
        log.info(
          `antigravity: ${QgridDispatcher.antigravityDispatcher?.tokenCount ? "registered" : "not registered"}`,
        );
        log.info(
          `subscriber: ${started ? "LISTEN active" : "degraded"}${triggerReady ? "" : ", trigger failed"}`,
        );
      },
      onShutdown: async () => {
        const log = getLogger(["qgrid", "startup"]);
        stopStaleRunCleanup();
        stopExpiredTokenReminder();
        stopTokenWindowKeepalive();
        stopOpenAICallbackRelay();
        setSettingChangeHandler(null);

        if (QgridDispatcher.subscriber) {
          QgridDispatcher.subscriber.tokenChangeHandler = null;
          QgridDispatcher.subscriber.onGrokReconciled = null;
        }

        if (QgridDispatcher.openaiDispatcher) {
          await QgridDispatcher.openaiDispatcher.stop();
        }

        if (QgridDispatcher.anthropicDispatcher) {
          await QgridDispatcher.anthropicDispatcher.stop();
        }

        const grokDispatcher = QgridDispatcher.grokDispatcher;

        if (grokDispatcher instanceof GrokDispatcher) {
          await grokDispatcher.stop();
        }

        if (QgridDispatcher.antigravityDispatcher) {
          await QgridDispatcher.antigravityDispatcher.stop();
        }

        // 대시보드 로그인은 dispatcher 없이도 시작할 수 있어 따로 정리한다.
        agyLogins.cancelAll();

        if (QgridDispatcher.subscriber) {
          await QgridDispatcher.subscriber.stop();
        }

        await closeProviderHttpClient();

        log.info("graceful shutdown");
      },
      onError: (error, _request, reply) => {
        handleServerError(mapRequestBodyTooLarge(error), reply);
      },
    },
  },
});
