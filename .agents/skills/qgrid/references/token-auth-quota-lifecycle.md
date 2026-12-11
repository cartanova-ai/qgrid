# Token Auth Quota Lifecycle

Use this reference before changing token storage, OAuth flows, token activation, token subscriber behavior, quota thresholds, usage APIs, or provider token routing.

## Contents

- Source files
- Token table contract
- Token APIs
- Anthropic OAuth flow
- OpenAI OAuth and refresh flow
- Grok OAuth, refresh, and quota flow
- Antigravity account registration
- Token sync and reconcile
- Provider runtime consequences
- Quota threshold semantics
- Explicit token targeting
- Token window keepalive

## Source Files

- Token model/types: `packages/api/src/application/token/token.model.ts`, `token.types.ts`, `token.entity.json`.
- qgrid API frame and OAuth endpoints: `packages/api/src/application/qgrid/qgrid.frame.ts`.
- Anthropic OAuth utilities and usage API: `packages/api/src/application/qgrid/oauth.ts`.
- Token DB trigger setup: `packages/api/src/application/qgrid/token-trigger-setup.ts`.
- Token subscriber: `packages/api/src/application/qgrid/token-subscriber.ts`.
- OpenAI direct OAuth/refresh/quota: `packages/api/src/utils/providers/openai/openai-oauth.ts`, `openai-refresh.ts`, `openai-quota.ts`.
- Anthropic quota: `packages/api/src/utils/providers/anthropic/anthropic-quota.ts`.
- Grok OAuth/refresh/quota: `packages/api/src/utils/providers/grok/grok-oauth.ts`, `grok-refresh.ts`, `grok-quota.ts`.
- Provider token event handlers: `openai-token-pool.ts` (behind `openai-dispatcher.ts`), `anthropic-dispatcher.ts`, `grok-dispatcher.ts`.

## Token Table Contract

`tokens` stores:

- `provider`: provider string such as `openai`, `anthropic`, `grok`, or `antigravity`.
- `credentials`: JSONB credentials.
- `name`: display/logging name.
- `active`: whether provider dispatchers may use it.
- `reauth_required`: whether a permanent refresh failure proved that OAuth login must be repeated.
- `ord`: dashboard ordering.
- `quota_threshold`: nullable integer percentage, validated as 1..100 when present.
- `weight`: non-null integer 1..100, database default 1. Relative share for weighted round-robin routing of new requests. Weight does not enable or disable a token; that stays on `active`.

On creation, the database defaults `reauth_required = false`; `TokenModel.save` also applies `quota_threshold = 80` and `weight = 1` independently for any field not provided (skipped entirely when `id` is present).
`TokenModel.save` is internal only; callers use the curated qgrid token APIs so they cannot write lifecycle fields directly.

Account re-login reads, deletes, and replaces matching token rows in one explicit Puri transaction. A failed insert rolls back deletion. The oldest matching row supplies quota threshold (including null), weight, and dashboard order unless the caller explicitly supplies them; keepalive stays enabled if any replaced row enabled it. The new login still receives a new ID and resets active/reauth state. Internal full-pool reads use unlimited list mode rather than a 100-row page.

Dashboard credential previews must tolerate credentials without `accessToken` rather than crashing on `.length`. Antigravity rows have none: `agy-home` rows display `agy login slot` and `system-keychain` rows display `host agy login` (`packages/web/src/lib/token-label.ts`).

OpenAI credentials:

```ts
{
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  accessTokenExpiresAt: number;
  idTokenExpiresAt?: number;
  accountId: string;
  planType?: string;
}
```

Anthropic credentials:

```ts
{
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountUuid: string;
  organizationUuid: string;
}
```

`accountUuid` identifies the person; `organizationUuid` identifies the organization chosen at login (personal plan or team). The same person signed into a personal and a team organization has one `accountUuid` and two `organizationUuid` values. Both come from the code-exchange response (`account.uuid`, `organization.uuid`). A login whose response has no organization is refused rather than stored.

Grok credentials (`packages/api/src/utils/providers/grok/grok-types.ts`):

```ts
{
  authMode: "oauth";
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  issuer: "https://auth.x.ai";
  clientId: string;
  scopes: string[];
  userId: string;
  sessionId: string;
  agentId: string;
  subscriptionTier?: string;
}
```

Antigravity credentials (no secret; the login lives in the `agy` HOME the row points at):

```ts
| { authSource: "system-keychain" } // server process HOME, fixed row antigravity/local
| { authSource: "agy-home"; slot: string } // UUID slot under QGRID_ANTIGRAVITY_HOME_DIR
```

Duplicate account replacement is account-identifier based (`TOKEN_IDENTITY_KEYS` in `packages/api/src/application/token/token.model.ts`). Every listed key must match:

- OpenAI: `credentials.accountId` (the ChatGPT workspace account, not the person).
- Anthropic: `credentials.accountUuid` + `credentials.organizationUuid`. `accountUuid` alone would merge a person's personal and team logins into one row.
- Grok: `credentials.userId`.
- Antigravity: `credentials.slot` (agy exposes no account identifier; the host-login row has no slot).

## Token APIs

`QgridFrame` exposes token APIs:

- `addToken(provider, credentials, name)`: saves a token directly.
- `updateToken(id, name?, quotaThreshold?, weight?)`: partial field update through `TokenModel.updateFields`; omitted fields preserve stored values, so one control cannot overwrite another control's setting. `weight` is validated as an integer 1..100. The web client uses a hand-written `useUpdateTokenMutation` hook instead of the generated tanstack-mutation client for this endpoint.
- `removeToken(id)`: deletes token row.
- `toggleToken(id)`: atomically flips `active`; it refuses to reactivate a token with `reauth_required = true`, because only OAuth can restore a dead login.
- `stats()`: reports dispatcher cache stats.
- `health()`: reports active token cache count and subscriber status.
- `usage(tokenId?)`: returns provider usage/rate-limit summary.

When updating a token, preserve existing provider and credentials unless intentionally rotating credentials.

## Anthropic OAuth Flow

Anthropic OAuth is implemented directly in qgrid.

1. `oauthStart(name)` generates PKCE verifier/challenge/state.
2. qgrid builds the Claude OAuth authorize URL with Claude Code-like scopes.
3. Pending state is cached under `oauth:state:<state>` for 5 minutes.
4. `/callback` calls `handleOAuthCallback(code, state, reply)`.
5. qgrid exchanges the code for tokens.
6. Existing Anthropic tokens with the same `accountUuid` and `organizationUuid` are deleted.
7. qgrid saves a new `provider: "anthropic"` token.

The Anthropic OAuth client enforces a redirect-URI allowlist: loopback (`http://localhost:*/callback`) and the console callback (`https://console.anthropic.com/oauth/code/callback`) only — arbitrary public URLs cannot be registered. qgrid therefore picks the flow per request from the `Origin` header (falling back to `X-Forwarded-Host`/`Host`):

- Loopback origin: redirect flow — the callback returns to the request-derived base URL (`mode: "redirect"`).
- Remote origin: code flow — `redirect_uri` is the console callback; after login the console page shows `code#state`, which the user pastes into the dashboard and `oauthComplete` exchanges (`mode: "code"`, same flow as Claude Code CLI).
- No HTTP context (direct calls/tests): falls back to `http://localhost:${PORT}/callback`.

Refresh:

- `refreshToken(token)` uses the stored refresh token and `refreshAccessToken`.
- Refreshed credentials are saved back through `TokenModel.save`.
- `usage()` refreshes expired Anthropic access tokens before usage lookup when a refresh token exists.
- `AnthropicDispatcher` also preemptively refreshes when expiration is within 60 seconds.

Usage/quota:

- Usage API is `https://api.anthropic.com/api/oauth/usage`.
- qgrid caches Anthropic usage by access-token suffix for 60 seconds.
- The configured quota threshold applies only to `five_hour.utilization`. The shared
  `seven_day.utilization` and Fable-only `seven_day_overage_included.utilization` block only at
  100%, independently of the configured threshold.
- Usage lookup failure is fail-open for routing.

## OpenAI OAuth And Refresh Flow

OpenAI OAuth is implemented directly with authorization-code PKCE.

Browser registration:

1. `oauthStartOpenAI(name)` generates verifier, SHA-256 challenge, and state.
2. qgrid stores pending state and builds the OpenAI authorize URL with Codex CLI-compatible client, scope, simplified-flow, and originator fields.
3. The callback validates state and exchanges the code directly at `https://auth.openai.com/oauth/token`.
4. qgrid parses account id and plan claims from the returned JWTs.
5. Existing OpenAI tokens with the same `accountId` are deleted.
6. qgrid saves the access, refresh, and id tokens as a new `provider: "openai"` token.

Completion follows the request origin. Loopback dashboards use a temporary relay on the Codex client's registered 1455/1457 callback ports. Remote dashboards cannot reach that server-side loopback, so qgrid returns `mode: "code"`; after authentication the user pastes the full `localhost:1455/auth/callback?code=...&state=...` URL into the dashboard, and `oauthComplete` validates the pending state and performs the same exchange.

Refresh:

- qgrid posts the stored refresh token directly to the OpenAI token endpoint through `handleChatgptAuthTokensRefresh(tokenId)`.
- Refresh is deduplicated per token with an in-flight promise.
- Refresh has a 5-second minimum interval; too-soon calls read current DB credentials.
- Refresh token rotation is saved immediately. If DB save fails after rotation, treat it as token-death risk because the old refresh token may already be invalid.

Usage/quota:

- OpenAI quota threshold uses direct `GET https://chatgpt.com/backend-api/wham/usage` with Codex CLI identity headers.
- Rate limit data is cached for 60 seconds.
- Threshold uses primary `usedPercent`.
- Usage lookup failure is fail-open for routing.

## Grok OAuth, Refresh, And Quota Flow

Grok supports two OAuth entry paths (`grok-oauth.ts`, `packages/api/src/application/qgrid/qgrid.frame.ts`):

1. Browser PKCE uses xAI OIDC discovery, a random `127.0.0.1` callback, the grok-build client id/scopes/referrer, and code-paste completion from either a full callback URL or bare code.
2. Device code starts at `auth.x.ai/oauth2/device/code` and polls the token endpoint at the returned interval; `slow_down` adds five seconds.

The resulting access token must be an `at+jwt` issued by `auth.x.ai`. Qgrid confirms identity through `/user?include=subscription` and stores `userId` as the account identity key (`grok-oauth.ts`, `grok-types.ts`, `token.model.ts`).

Refresh starts 300 seconds plus stable 0–60 second jitter before expiry, is single-flight per token, keeps the previous refresh token when xAI does not rotate it, and persists rotated credentials before exposing them. `invalid_grant` and `invalid_client` require re-login; other failures remain transient. A generation 401 permits one forced refresh and same-token retry (`grok-refresh.ts`, `grok-dispatcher.ts`).

Quota and spending controls use two proxy reads (`grok-quota.ts`, `grok-dispatcher.ts`):

| Read | Routing fields | Cache/failure policy |
|---|---|---|
| `/billing?format=credits` | camelCase `config.creditUsagePercent`, weekly `currentPeriod`, prepaid balance | 60-second cache; lookup failure fails open |
| `/settings` | `on_demand_enabled`, minimum client version, feature/tier flags | 60-second cache; `true` excludes the account under D6; lookup failure fails open |

The observed weekly billing window begins at subscription start, not a calendar boundary (`docs/diagnosis/2026-10-16-grok-live-probe.md`). Quota exhaustion blocks only the affected request class until period end (one-hour fallback); a fresh below-threshold billing read clears blocks (`grok-dispatcher.ts`).

## Antigravity Account Registration

Antigravity has no OAuth flow in qgrid. Each account is an `agy` login in its own HOME; qgrid stores
only the location. Two credential shapes exist:

- The host login (`system-keychain`): the server process HOME, kept as the fixed row
  `antigravity/local`. The operator signs into `agy` on the host, then the dashboard's "Register
  Antigravity (this host)" calls `QgridFrame.registerAntigravity()` with no arguments, which creates
  or reconnects that row. It cannot be renamed.
- Account slots (`agy-home`): enabled only when `QGRID_ANTIGRAVITY_HOME_DIR` is set (the release image
  sets it; macOS hosts leave it unset because a changed HOME bypasses the Keychain login). The
  dashboard's "Add Antigravity account" calls `QgridFrame.addAntigravityAccount(name)`, which creates
  a `0700` slot directory and an inactive row `antigravity/<name>` with `reauth_required = true`, and
  returns `{ tokenId, loginCommand }`. The dashboard then signs the slot in:
  `startAntigravityLogin(tokenId)` runs `agy acp --login` for that HOME and returns the Google URL, and
  `completeAntigravityLogin(tokenId, code)` passes the pasted code or callback URL to it and, on
  success, runs `registerAntigravity(tokenId)` (`antigravity-agy-runtime.md`). The terminal fallback
  is `env HOME=<slot home> agy acp --login` on the server (Docker: `docker exec -it <container> ...`),
  then `registerAntigravity(tokenId)` from the card's `로그인 확인` button.

Both registration paths verify the target HOME before saving:

1. `agy --version` must be present and at least the minimum version (no auto-install or upgrade), and
   that HOME's `~/.gemini/antigravity-cli/settings.json` must not set `useG1Credits: true` or a
   `toolPermission` other than `request-review` (fail-closed; `permissions.allow` only warns).
2. The read-only `agy -p "/usage" --output-format json` probe must succeed in that HOME; an
   "Authentication required" marker fails the call with sign-in guidance.
3. The row is saved with `reauth_required = false`. A row waiting for login or deactivated by an auth
   failure becomes active; a manually deactivated row stays inactive. The HOME's resident `agy acp`
   process is released so the next request starts under the new login.

The generic `addToken` rejects `provider = antigravity`. `removeToken` on a slot row releases that
HOME's `agy acp` process, then deletes the slot directory with its login.

Row semantics: `active`, `quota_threshold`, and `weight` behave as for other providers; the
dispatcher routes across active accounts with smooth weighted round-robin. A proven sign-in failure
during a probe or request (ACP `-32000` "Authentication required") records `reauth_required = true` through the shared auth-death path;
reconnecting clears it. `QgridFrame.antigravityStatus()` returns the server-HOME CLI check, whether
slots are enabled (`accountsEnabled`), and the login command for each slot row (`loginCommands`);
row state comes from the token list and per-account quota from the usage API. The subscriber
adds an account to the dispatcher pool on active INSERT/UPDATE and removes it on an inactive UPDATE
or DELETE; removal also stops the HOME's `agy acp` process when no other pooled account uses it. With no active account requests fail with
`No active antigravity account; add or reconnect one in the dashboard (Tokens)`. Antigravity changes
never reschedule the Anthropic keepalive.

Quota threshold uses every Gemini bucket from that account's `/usage` (`100 - remaining%` of the
most-used bucket; weekly on the tested account). The dispatcher refreshes it in the background every
60 seconds per HOME and the request path only reads the last snapshot. A missing snapshot or lookup
failure is fail-open; a sign-in failure from the background probe marks the account
`reauth_required`, and CLI problems are rejected by the per-HOME CLI check. See
`antigravity-agy-runtime.md` for the full runtime contract.

## Token Sync And Reconcile

On server start, qgrid creates PostgreSQL triggers for `tokens_changed`.

Triggers notify on:

- INSERT
- DELETE
- UPDATE when `active`, `reauth_required`, `credentials`, `provider`, `name`, or `quota_threshold` changes.
- UPDATE when `weight` changes, through a separate `tokens_weight_changed_upd` trigger owned by the versioned migration `20260710090000_alter_tokens_add_weight.ts`. The boot-time setup SQL intentionally leaves `weight` out of its WHEN clause (test-enforced in `token-trigger-setup.test.ts`) so exactly one trigger fires per weight-only change.

`TokenSubscriber`:

- connects to PostgreSQL and `LISTEN`s on `tokens_changed`;
- reconnects with jittered exponential backoff up to 30 seconds;
- runs periodic reconcile every 10 minutes because LISTEN/NOTIFY can miss changes while disconnected;
- replaces dispatcher cache from `TokenModel.findActive("A")`;
- serializes notification handling and reconcile through an internal operation chain, so dispatcher updates (now awaited, including weight propagation) apply in arrival order;
- passes `weight` through add, update, and reconcile calls for both provider dispatchers.

On DELETE or missing row:

- remove from `QgridDispatcher.tokens`;
- call OpenAI `onTokenRemoved`;
- call Anthropic `onTokenRemoved`;
- call Grok `onTokenRemoved`.

OpenAI row changes:

- active INSERT: `onTokenAdded` adds the token to the pool (there are no workers to spawn).
- active UPDATE: `onTokenUpdated`, then `onTokenActivated`.
- inactive row: `onTokenDeactivated`.
- reconcile uses `replaceTokens`, which removes absent tokens, updates existing tokens, adds new tokens, and activates rows present in active DB set (it sets `active: true` itself; before 2.22.0 it went through `onTokenUpdated`, which keeps the pool's previous `active`, so a missed re-activation NOTIFY left the token out until restart).
- `setToken` returns early when name, credentials, threshold, weight, and active are all unchanged. Before 2.22.0 every reconcile bumped every token's generation, which closed and rebuilt each Responses client (and its WebSocket) and cleared the quota cache and over-threshold state every 10 minutes.
- startup loads through `TokenModel.findActiveByProvider("A", "openai")`. Before 2.22.0 it used `findMany("A")`, whose default page is 24 rows across every provider, so later OpenAI tokens were missing until the first reconcile.

Anthropic row changes:

- active INSERT: add to in-memory pool.
- active UPDATE: update in-memory pool.
- inactive row: remove from pool.
- reconcile uses active Anthropic rows to replace the in-memory pool.

Grok row changes (`packages/api/src/application/qgrid/token-subscriber.ts`, `grok-dispatcher.ts`):

- active INSERT/UPDATE: validate credentials and upsert account metadata plus selector weight.
- inactive or deleted row: remove it from the in-memory pool and weighted selector.
- reconcile uses active Grok rows to replace the in-memory pool.

## Provider Runtime Consequences

OpenAI token changes create, update, deactivate, or remove in-memory credential metadata.

- Weight-only changes update token metadata and reset the weighted selector's scores.
- Credential changes replace the direct client's credentials without spawning a process.
- If no active OpenAI tokens remain, queued OpenAI requests are rejected.

Anthropic token changes only affect the in-memory token pool because every request fresh-spawns Claude Code.

Grok token changes update the in-memory OAuth credentials, quota/settings cache generation, and weighted selector. Grok has no child process; media and chat reserve the selected account for the request (`grok-dispatcher.ts`).

## Auth-Dead Detection And Token Registration

When a refresh fails in a way that only re-login can fix, qgrid removes the token from routing instead of letting every subsequent request 401.

- Detection lives at the existing refresh failure points, not a background scanner. OpenAI classifies on the error code (`refresh_token_expired`, `refresh_token_reused`, `refresh_token_invalidated`) regardless of HTTP status; Anthropic treats refresh 400/401 as auth-dead.
- Before deactivating, qgrid locks the token row and confirms the full credentials used by the failed attempt still match the stored credentials. A successful concurrent refresh therefore wins without a stale failure killing the rotated login. `QgridFrame.refreshToken` also dedups concurrent refreshes per token.
- Auth death is one conditional `reauth_required=false → true` transaction. Provider-scoped advisory locking serializes the last-active decision, and the update always sets `active=false`, including for the last active token. The process whose update affects a row is the only one that sends the Slack death notification, so a shared database produces exactly one alert per event. Manual active toggles never set `reauth_required`, and an expired inactive token cannot be reactivated without completing OAuth.
- A successful refresh clears a concurrent stale `reauth_required` mark but preserves `active`, so it never overrides an operator's manual inactive choice.
- The provider's last active token is also deactivated. Its ordinary `세션 만료` notification is urgent and explains that no usable tokens remain; retaining a confirmed expired login cannot keep the provider usable. The persisted flag gates repeat alerts across instances. Startup and periodic subscriber reconciliation deactivate legacy rows with both `reauth_required=true` and `active=true` before loading the routing pool.
- The dashboard shows `Session expired` only when `reauth_required=true`, including inactive tokens. Usage errors such as a one-off 401 or a transient refresh failure show `Unavailable`; error-message text is not a second expiry classifier.
- The other notification is registration: every completed login sends one alert, whether the account is new or replacing an existing row through the account dedup. Manually toggling a token back to active is not a registration and sends nothing.
- Quiet hours suppress non-urgent Slack notifications: weekends, plus 20:00–08:00 on weekdays, in `Asia/Seoul`. All three parts are settings (`slack.quietFromHour`, `slack.quietUntilHour`, `slack.notifyOnWeekends`), defaulting to that window. The hour is computed through `Intl` with an explicit timezone rather than `getHours()` — dev0 runs in UTC, where "20:00" would land at 05:00 Korean time. Expiry alerts repeat, so one dropped in quiet hours returns on the first cycle of the next working window. The last-active-token death alert sets `urgent: true` and ignores quiet hours: it means that provider has no usable login, which cannot wait for the next working day.
- `slack.enabled` exists because holidays cannot be expressed as a recurring rule — substitute holidays, one-off national days, and company closures change every year, so an operator turns notifications off directly instead. It gates the same non-urgent path as quiet hours, which keeps the escape hatch for pool-empty alerts identical in both mechanisms.
- Background notifications are fail-open: unset `SLACK_BOT_TOKEN`/`SLACK_CHANNEL_ID` is a silent no-op, and send failures (including HTTP 200 with `ok:false`) only warn. Manual reminder sends opt into failure propagation: missing configuration, Slack rejection, and network failure become readable API errors, and a sent count is returned only after successful delivery. Payloads and errors never include the raw provider response body.
- `expired-token-reminder.ts` repeats the session-expiry alert only for tokens with `reauth_required = true`; manually inactive tokens are not expired sessions. It reuses the same `세션 만료` title rather than inventing a second name — there is one event, so a differently-named alert would read as a separate problem. It runs once at startup and then every `SLACK_EXPIRY_REMINDER_INTERVAL_MINUTES` (unset or 0 disables), batches every expired token into one message, and sends nothing when none require re-login. The startup run matters because a restart is exactly when someone is watching, and waiting a full interval to learn a token is already dead is backwards; the cost is one extra alert per restart — a periodic "all clear" trains people to ignore the channel.
- Owners are mentioned through `SLACK_USER_MAP` (`tokenName:SlackUserId`) on every token notification, not just the reminder. The map is explicit rather than resolved through `users.list`: Slack handles diverge from token names often enough (`haze`→`haze.lee`, `byeongjun`→`potados`) that auto-matching drops the mention silently, and an alert nobody is tagged in has no one to act on it. Shared accounts are left out of the map on purpose and appear by name only. Each instance sends its own reminder — unlike deactivation there is no state change to gate on, and a few duplicates a day cost less than a locking scheme.

## Quota Threshold Semantics

`quota_threshold` is a routing gate, not a hard external-provider guarantee.

- Null disables the configurable threshold, but Anthropic and Grok still check weekly exhaustion.
- Anthropic applies the configured threshold to 5-hour usage and a fixed 100% cap to weekly usage.
- Grok exposes only weekly usage and uses a fixed 100% cap; its stored threshold is not applied.
- OpenAI applies the configured threshold to its primary usage window, currently weekly.
- Lookup failure is fail-open.
- Individual over-threshold tokens are excluded from selection.
- OpenAI keeps this exclusion as an in-memory `quota-blocked` runtime state without changing the
  token's persisted `active` value or stopping its workers. It logs `over_threshold` only when a
  token enters the blocked state, skips that token during normal burst scale-up, and logs
  `recovered` once a later quota check falls below the threshold. Metadata generations prevent an
  in-flight lookup from restoring a block after a threshold or lifecycle change. The state is not
  persisted across server restarts.
- Grok also keeps weekly-cap and exhaustion blocks in memory. Its exhaustion block is request-class
  scoped, and `/settings.on_demand_enabled = true` independently excludes the entire account
  (`packages/api/src/utils/providers/grok/grok-dispatcher.ts`).
- If all ready/eligible tokens are over threshold, qgrid throws `QuotaThresholdExceededError`.
- Log messages use `quota_threshold gate` with reasons such as `over_threshold`, `lookup_fail_open`, and `all_exceeded`.

## Explicit Token Targeting

`tokenName` addresses one exact token instead of letting the router choose. It is resolved at the qgrid frame boundary into the dispatcher's existing `preferredTokenId`, so dispatchers stay provider-neutral and no second targeting contract exists.

- Resolution requires an active token matching both provider and name. The provider is read from the name prefix (`anthropic/yds`), and `tokens` carries a `(provider, name)` unique index so the address is unambiguous. For Antigravity any active account name is valid (`antigravity/local` or `antigravity/<name>`).
- A targeted request never falls back. Missing, inactive, or over-threshold targets fail rather than silently serving from another account — the whole point of addressing a token is that the answer comes from that account.
- Targeted selection does not consume weighted round-robin state. Without that guarantee, background targeting such as keepalive would skew the token distribution of ordinary traffic.
- Targeting is distinct from cache affinity. Affinity sets `preferredTokenId` as a preference and still falls back when the token is ineligible; explicit targeting adds `requirePreferredToken` so the same field becomes strict. The Anthropic path only ever receives explicit targeting — affinity coordinates are not forwarded there, so making it strict cannot break affinity behavior.
- Exposure boundary: raw qgrid callers and AI SDK consumers can pass `tokenName`; the AI SDK sends
  it from `providerOptions.qgrid.tokenName` on both generate and stream. Callers that omit it keep
  weighted round-robin routing, while an explicitly empty SDK value fails before transport.

## Token Window Keepalive

Anthropic's 5-hour usage window anchors on the first request, so an unused token has no window at all — `five_hour.resets_at` is null until something is sent, and windows are per-account and independent. The practical cost is that starting work starts the clock: burn the quota in two hours and the remaining three are dead.

Keepalive breaks that coupling by burning the window clock during idle time. Every keepalive-enabled active Anthropic token gets one cheap request as soon as its window expires, so windows always run and a workday lands mid-window rather than on a boundary. Across an eight-hour day this raises the number of windows the day can touch from a fixed 2 to an expected 2.6.

The keepalive request uses `anthropic/claude-haiku-5-5`, `thinking: false`, `effort: "low"`, and the prompt `Reply OK.`. Thinking is disabled because this request only opens the usage window; the false policy overrides the supplied effort and uses the provider's low-effort off path. Haiku 5.5 off requires Claude Code >=2.1.295. The model constant lives in `token-window-keepalive.ts`; changing it does not change the scheduler or opt-in gates below.

- Since 2.8.0 (`ea7feb3`) keepalive is opt-in at two levels. The runner instance must have env `QGRID_TOKEN_WINDOW_KEEPALIVE_ENABLED=true` (default off; set it on one instance per shared DB), and a token is a target only when `tokens.keepalive_enabled` is `true` (default `false`, toggled in the dashboard settings panel). The global setting `qgrid.tokenWindowKeepaliveEnabled` is a kill switch (`false` disables everything), not a substitute for either gate. In 2.7.6 every instance fired for every active token.
- Operational trap: the 2.8.0 migration adds `keepalive_enabled` as default `false` without backfilling existing tokens. After upgrading, both the runner env and the per-token toggles must be set, or keepalive silently schedules zero tokens. This happened on dev0 after the 2026-08-31 self-update; a lingering 2.7.6 instance masked it until 2026-09-01. Diagnose with `GET /api/setting/listSettings` (`keepaliveRunnerEnabled`), `GET /api/token/findMany?subset=A` (`keepalive_enabled`), and the latest request log under project `qgrid-token-window-keepalive`.
- The next fire is scheduled from the token's real `resetsAt` rather than a fixed five-hour timer, so a provider-side change to the window length is followed automatically.
- Per-token fire guards prevent repeats: 61 seconds after a successful fire (the usage API caches for a minute, so an immediate re-read would still show the old window) and five hours after a failure. Guards survive rescheduling — only timers are replaced — and the guard is recorded before the request is sent so a reschedule mid-flight cannot fire a second time.
- Rescheduling happens only when target-set membership changes (active/provider). Credential rotation updates the token row and fires the change notification, but it does not change membership and must not trigger a sweep; otherwise every OAuth refresh would re-poll usage for every token.
- Only runner instances fire. If more than one instance is marked as runner, a ping into an already-open window does nothing, so the duplicate is harmless and cheaper than a locking scheme — the same reasoning the expiry reminder uses.
- Fires are logged under the `qgrid-token-window-keepalive` project name so they can be excluded from traffic statistics.
- Known limits: the first sweep after boot has no concurrency cap, so N empty windows mean N simultaneous fires; and a failed fire costs that token five hours of window misalignment.
