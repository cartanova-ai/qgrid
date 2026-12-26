# Antigravity agy Runtime

Use this reference before changing the `antigravity/*` route, the resident `agy acp` runtime, the
account registration rows and HOME slots, Antigravity quota handling, or the Antigravity dashboard card.

History in brief:

- 2026-09-04 to 09-08: the first route spawned `agy -p` per request and was measured on agy
  1.1.23–1.1.26. Sanitized `/usage` and unknown-model captures remain in
  `packages/api/src/utils/providers/antigravity/__fixtures__/`; the stream-json captures were removed
  with the `-p` generation path.
- 2026-12-01: the route was re-integrated onto 2.23.x (provider registry `PROVIDER_IDS`, model
  catalog efforts, the Grok-era token paths). The dashboard chat uses the shared `low|medium|high`
  effort list; `xhigh` is reachable through the SDK and raw API.
- 2026-12-03: the single host registration became an account pool (one `agy` HOME per account), and
  generation moved from a fresh `agy -p` process per request to one resident `agy acp` process per
  account HOME that opens a new ACP session per request. Both were verified the same day on agy
  1.5.22, locally on macOS and in a locally built Linux release image with two slot accounts. The
  rationale and measurements are in `decision-rationale.md`.
- 2026-12-03 (SON-735): a clean turn's session is kept for the next turn of the same conversation, so
  the Gemini conversation cache is reused. Any doubt falls back to a fresh session and full replay.
- 2026-12-09: image generation (`generateImages` with `antigravity/nano-banana`) through a second
  resident `agy acp` process per HOME whose agent has only `generate_image`. Verified live on agy
  1.5.27 (macOS host login).
- 2026-12-03 (SON-743): IDE-oriented harness trimmed. Input goes as a `resource` block (no slash
  command expansion), the base agent has `tools: []` and no preamble, `agy acp` runs with
  `--disable-telemetry`, and slot HOMEs are cleaned periodically.

## Contents

- What Antigravity is in qgrid
- Account registration
- Process model and isolation
- Session pinning
- Spawn and env
- Disk housekeeping
- Base agent definition
- ACP turn protocol
- Structured output and tools
- Image generation
- Errors
- Quota and usage
- Models, effort, and cost
- Measured deviations from the original brief
- Known limits

## What Antigravity Is In qgrid

`antigravity/*` routes Gemini models through Google's Antigravity CLI (`agy`), driven over the Agent
Client Protocol (`agy acp`, JSON-RPC over stdio). The prefix names the runtime, not the model vendor.
Login is an `agy` Google sign-in on the qgrid server host, started from the dashboard for account
slots or from a server terminal. In the dashboard flow qgrid passes the pasted authorization code to
the waiting `agy` process and nothing else; it never stores, reads, copies, or forwards the OAuth
token. `agy` keeps its login under `$HOME/.gemini` (a file on Linux, the
Keychain on macOS), so qgrid separates accounts by giving each one its own HOME and stores only that
location.

Source files: `packages/api/src/utils/providers/antigravity/`

- `antigravity-constants.ts`: fixed names (`qgrid-acp` base agent), supported base slugs, minimum
  CLI version, paths.
- `agy-cli.ts`: `agy --version` check, settings gate, narrow child env, read-only `-p /usage` probe
  and parser.
- `agy-acp.ts`: `AgyAcpConnection` (one `agy acp` process, JSON-RPC framing, initialize check),
  `AgyAcpPool` (one connection per HOME), `runAgyAcpTurn` (resume a pinned session or open a fresh
  one, run one turn).
- `agy-session-pin.ts`: the pinned-session record, per-connection idle map (lease, TTL, LRU), and the
  pure resume decision `resumeRejection`.
- `agy-agent.ts`: base agent file, `AntigravityIsolationError`, stale agent sweep,
  `AgyTurnRequest`/`AgyTurnResult`.
- `agy-housekeeping.ts`: per-slot-HOME cleanup of saved conversations and log files.
- `agy-login.ts`: dashboard sign-in sessions (`AgyLoginSessions`, one waiting `agy acp --login` per
  token), login URL and callback parsing.
- `agy-image.ts`: `runAgyImageTurn` (one `generate_image` call on the image pool), reference files,
  reading the generated file from the session brain directory, `pngDimensions` for the cost tier.
- `agy-input.ts` / `agy-result.ts`: history flattening; usage mapping and the quota-error pattern.
- `antigravity-home.ts`: per-account HOME slots under `QGRID_ANTIGRAVITY_HOME_DIR`.
- `antigravity-quota.ts`: per-HOME `/usage` snapshot with typed failure kinds; a non-probing peek for
  the request path and one shared in-flight probe per HOME.
- `antigravity-dispatcher.ts`: account pool, per-account gates, weighted selection, generate/stream,
  status, the housekeeping timer, process release on account removal and shutdown.

## Account Registration

Credentials are a union (`token.types.ts`); neither variant holds a secret:

- `{ "authSource": "system-keychain" }`: the login in the server process HOME. It is the fixed row
  `antigravity/local`, one per host, and is the only option on a host without slots.
- `{ "authSource": "agy-home", "slot": "<uuid>" }`: a per-account HOME at
  `$QGRID_ANTIGRAVITY_HOME_DIR/<slot>` (`antigravity-home.ts`). Slot rows are named
  `antigravity/<name>`.

`/usage` and `/help` expose no account identifier, so qgrid cannot verify which Google account a HOME
holds. The account-identity key for this provider is `slot` (`TOKEN_IDENTITY_KEYS`).

Slots are enabled only when `QGRID_ANTIGRAVITY_HOME_DIR` is set. The release Docker image sets it to
`/home/node/.qgrid/antigravity`, which must be a persistent volume. On macOS a fresh HOME bypasses the
Keychain login (it starts unauthenticated) and signing a slot in could clash with the Keychain entry,
so local Mac use keeps the single host login and leaves the variable unset.

Write paths:

- `QgridFrame.addAntigravityAccount(name)` requires `QGRID_ANTIGRAVITY_HOME_DIR` (400 otherwise),
  rejects `antigravity/local` and existing names, creates a `0700` slot directory, and inserts
  `antigravity/<name>` with `active = false` and `reauth_required = true`. It returns
  `{ tokenId, loginCommand }`; the command is `env HOME=<slot home> agy acp --login`.
- `QgridFrame.startAntigravityLogin(tokenId)` signs a slot in from the dashboard. It accepts only
  `agy-home` rows (400 for `antigravity/local`, which signs in on the host with `agy`), spawns
  `agy acp --login` with that HOME, the narrow child env, and the isolated cwd over plain pipes, and
  returns `{ loginUrl, expiresAt }`. The URL is the first newline-terminated `https://accounts.google.com`
  line with a `state` parameter; none within 20 seconds, or an exit first, is a 400 and the process is
  killed. The process keeps waiting for the code. Each token has at most one waiting login: a new
  start kills the old one, the session expires after 10 minutes, `removeToken` cancels it before
  deleting the slot, and server shutdown cancels them all.
- `QgridFrame.completeAntigravityLogin(tokenId, code)` takes a bare code or the full callback URL. A
  URL must be `https://antigravity.google/oauth-callback` with a `code` and the same `state` as the
  issued login URL; anything else is rejected before writing and the session stays open. A value with
  whitespace is rejected. The trimmed value plus a newline goes to `agy` stdin, and qgrid waits up to
  60 seconds for exit. Exit 0 runs `registerAntigravity(tokenId)` below and returns its result; any
  other exit (an invalid code ends with `invalid_grant` and exit 1) or the timeout discards the session
  with `Google sign-in failed: invalid or expired code; start again`. `cancelAntigravityLogin(tokenId)`
  kills a waiting login and returns `{ cancelled }`. The URL, the pasted value, and `agy` output are
  never logged; success logs `Logged in as <redacted>`.
- The terminal fallback is the same command on the server (in Docker, prefix
  `docker exec -it <container>`), then `registerAntigravity(tokenId)`. `agy acp --login` waits for the
  code with no time limit, prints `Logged in as <account>`, and exits. It reads the code from plain
  piped stdin as well as a terminal (agy 1.5.22 on Linux, 2026-12-03). ACP `authenticate` is not an
  option because it rejects headless use with "No browser is available".
- `QgridFrame.registerAntigravity(tokenId)` verifies that HOME (`agy --version`, the settings gate
  below, then the read-only `/usage` probe) and saves the row with `reauth_required = false`. A row
  that was waiting for login or was deactivated by an auth failure becomes active; a manually
  deactivated row stays inactive. `registerAntigravity()` without `tokenId` does the same for the
  server process HOME and creates or reconnects `antigravity/local`. Both return `{ reconnected }`.
  After a successful check the HOME's resident `agy acp` process is released, so the next request
  starts one under the new login.
- `addToken` rejects `provider = antigravity` (400, points at `addAntigravityAccount` or
  `registerAntigravity`). `updateToken` rejects renaming `antigravity/local`; slot rows can be
  renamed. `removeToken` on a slot row first releases that HOME's `agy acp` process and cancels its
  waiting dashboard login (a live process could otherwise rewrite login files into the deleted slot),
  then deletes the slot directory, login included; the host login is never touched.

Row fields keep their normal meaning: `active`, `quota_threshold`, `reauth_required`, `ord`, and
`weight` (the routing share, editable in the dashboard).

Dashboard: the add modal shows "Add Antigravity account" (takes a name) when `accountsEnabled`,
otherwise "Register Antigravity (this host)". After creating an account, and on a slot card that needs
login, it shows the sign-in flow (`AntigravityLogin.tsx`): `Google 로그인 열기` starts a login and opens
the URL in a new tab, then a code input and `연결` call `completeAntigravityLogin`. Errors show inline.
A collapsed `서버 터미널에서 로그인` section keeps the login command and a `로그인 확인` button that calls
`registerAntigravity(tokenId)`. Leaving the flow cancels its waiting login. Each account card has its
own 5h and 7d quota bars (5h only when the plan has that window) and the weight and threshold
controls; `antigravity/local` keeps a `연결` button that
calls `registerAntigravity()` for its row. The token table's credential preview shows
`agy login slot` or `host agy login`.

Dispatcher (`antigravity-dispatcher.ts`):

- The pool holds active rows. Token subscriber INSERT/UPDATE/DELETE events and reconcile update it;
  cold start sweeps stale agent directories, loads active rows, and runs the server-HOME CLI check in
  the background. Every row entering the pool (boot, add, reconnect) is prewarmed: its `agy acp`
  process starts and opens and closes one empty session (no model call), which also detects a lost
  sign-in. Its CLI check and, when a threshold is set, its `/usage` snapshot refresh in the
  background. A 60-second timer repeats that refresh for every pooled account. A row whose HOME cannot be
  resolved (a slot row while `QGRID_ANTIGRAVITY_HOME_DIR` is unset) is skipped with a warning.
  Antigravity rows never trigger the Anthropic keepalive reschedule.
- When a row leaves the pool (delete or deactivation), the HOME's `agy acp` process is released
  unless another pooled account uses the same HOME. `stop()` releases every process.
- Selection follows the Anthropic rules. Each candidate passes a per-account gate that reads only
  the last background results and spawns nothing: CLI version plus `settings.json` for that HOME
  (awaited only when that HOME has never been checked), then, only when `quota_threshold` is set,
  the last `/usage` snapshot. A missing snapshot or `lookup_failed` fails open; an over-threshold
  account is excluded. A sign-in failure found by the prewarm, the refresh, or a turn marks the row
  `reauth_required`, whose deactivation removes it from the pool. Eligible accounts are chosen by
  `SmoothWeightedRoundRobin` using `weight`.
- `removeToken` takes the account out of the pool and releases its process before deleting the slot,
  so a background refresh never spawns `agy` in a slot being deleted.
- `preferredTokenId` (explicit `tokenName` targeting) admits only that account and does not touch
  the weighted state. A single blocked candidate rethrows its own error; when every candidate is over
  threshold the request fails with `QuotaThresholdExceededError`.
- Every `agy acp` process and probe gets the account HOME, so `agy` runs with `HOME=<account home>`.
- `QgridFrame.antigravityStatus()` returns `cli` (the server-HOME CLI check, 60-second cache),
  `accountsEnabled` (whether slots are enabled), and `loginCommands` (`{ tokenId, command }` for each
  slot row). Per-account quota comes from the usage API; row state comes from the token list.
- A proven sign-in failure (auth marker during a probe, or ACP "Authentication required" during a
  request) records `reauth_required = true` through the shared auth-death path. The next reconcile
  deactivates rows with `reauth_required` (as for every provider). Reconnect clears the flag.

Verified live on 2026-12-03 in a locally built release image: two separate Google accounts in two
slots reported separate quota, unpinned requests alternated between them (2.3–3.3 s each through the
ACP runtime), a threshold skip routed to the other account, logins survived container replacement on
the same volume, and removing a row stopped its `agy acp` process and deleted its slot. A fresh HOME
needed no seeding beyond the login.

## Process Model And Isolation

`AgyAcpPool` keeps at most one `agy acp --agent qgrid-acp` process per account HOME (full args in Spawn
And Env). The process is
spawned lazily by the first request for that HOME and reused by every later request. A request opens
its own ACP session and replays the full caller history, unless it continues a session kept from the
previous turn of the same conversation (see Session Pinning). The caller still sends the full history
on every request; only what qgrid sends to agy shrinks.

Lifecycle:

- A connection becomes usable only after `initialize` succeeds. If start-up fails, the connection
  is closed and the request fails.
- If the process exits, every pending JSON-RPC request on it is rejected (`agy acp exited (code N)`
  with stderr), the connection leaves the pool, and the next request for that HOME spawns a new
  process. There is no automatic retry of the failed request.
- `release(home)` closes the connection (stdin end plus kill). In-flight turns on that HOME fail with
  `agy acp connection closed`. Release happens on reconnect, on removal or deactivation of the last
  row using the HOME, on auth failure, and on dispatcher stop.
- `agy acp` exits immediately on stdin EOF or SIGTERM (measured 2026-12-03, agy 1.5.22), so it does
  not outlive the qgrid server.

Isolation, measured facts that shaped the design:

- `--agent` accepts only a name, never a path. Since 1.2.11 the CLI finds workspace
  `.agents/agents/<name>/agent.md`, so qgrid writes its one base agent under the isolated cwd
  (`/tmp/qgrid-antigravity/.agents/agents/qgrid-acp/`) and never touches the account HOME.
- A missing `--agent` name silently falls back to the default agent (11.5k input tokens, tools on),
  and ACP reports nothing about which agent loaded (measured 2026-12-03, agy 1.5.22). qgrid
  therefore rewrites the base agent file right before every spawn, and `sweepStaleAgentDirs` (boot)
  removes `qgrid-*` leftovers older than one hour but always skips `qgrid-acp`.
- `excludeDefaultComponents: true` (frontmatter, 1.2.1+) drops the CLI's default prompt sections and
  built-in tools. Measured on 1.5.22 with `Reply 2+3`: 3,676 input tokens with `tools: [finish]` alone,
  463 with `excludeDefaultComponents: true` added.
- `tools: []` empties the tool list. The `-p` path kept `tools: [finish]` because a turn without it
  never finished; under ACP a `tools: []` turn ends with `end_turn` (measured 2026-12-03, agy 1.5.22).
  The base agent has no body: the former no-tools preamble was dropped too, and six tool-tempting
  prompts (read a file, run `ls`, start a background task, web search, JSON, a long paragraph)
  produced no tool calls and no permission requests. This saves about 110 input tokens per session.
- `inheritCustomizations: false` removes the operator's skills, rules, plugins, subagents, and MCP
  servers. It does not cover `hooks.json`; operator hooks still load.
- `--include-default-customizations=false` on both resident processes backs up that frontmatter at the
  CLI level.
- `session/new` passes `mcpServers: []`, and `initialize` advertises no client file system or
  terminal (`fs.readTextFile`/`writeTextFile` false, `terminal` false).
- Any `tool_call` or `tool_call_update` session update, or any `session/request_permission`, aborts
  the turn with `AntigravityIsolationError` and sends `session/cancel` for that session. Permission
  requests are always answered with outcome `cancelled`. Other agent-to-client requests get JSON-RPC
  `-32601`.
- `agy acp` has no `--settings` flag, so `toolPermission: request-review` and `useG1Credits: false`
  can no longer be forced per session as the `-p` path did. The per-HOME settings gate is the only
  defense: `~/.gemini/antigravity-cli/settings.json` in the account HOME is read with the 60-second
  CLI check on every admission and again at registration. `useG1Credits: true` (paid AI credits
  after the plan quota, per the official credits docs) and `toolPermission` other than
  `request-review` fail closed for both registration and generation (`unsafe_settings`,
  `... is unsafe for qgrid: ...`). A non-empty `permissions.allow` is reported as a warning in status
  and logs but does not block (user decision 2026-09-08). An unparsable file counts as unsafe. qgrid
  never edits the file.
- Each session sets `mode` to `default` through `session/set_config_option` and checks the echoed
  value.
- The agent directory is `0700` and `agent.md` is `0600` (chmod after write, so umask does not widen
  them). The file holds only frontmatter; the caller system prompt travels in the session `_meta` and
  is never written to the agent file.
- cwd is `/tmp/qgrid-antigravity`; it holds only the agent files, so the server's working directory
  is never exposed as the agy workspace.

## Session Pinning

Pinning keeps the Gemini conversation cache warm. It is only an optimization: whenever qgrid cannot
prove the next request continues exactly what a kept session has seen, it closes that session and
replays the full history on a fresh one, so pinning never fails a request.

Measured on agy 1.5.22 (2026-12-03): the cache still hit after 60 s idle and was gone after 300 s
(the session still worked, uncached); a second `session/prompt` on a session mid-turn corrupted the
first turn (end_turn without usage); a cancelled prompt stays in the session context; 100 open
sessions cost about 2 MB each.

Record (`PinnedSession`, owned by the connection, dies with the process): `sessionId`, model,
effort, digest of the system actually sent in `_meta`, length and digest of the history the session
has consumed (the previous turn's incoming history), the previous turn's user text (null when it was
tool results), the raw previous reply, and the turn count.

Flow:

- `qgrid.dispatcher.ts` passes `sessionPin { coord, keep, inputInHistory }` (`decideSessionPin`).
  `keep` is true only when the caller can come back: the request carries a coordinate, a
  `cacheAffinityKey`, or tools. Otherwise the session is closed as before.
- `AntigravityDispatcher` sends the request to the coordinate's account without weighted selection
  only when no different `tokenName` target is set, the account is in the pool and passes `admit`,
  and its live connection still holds that session idle (`agyAcpPool.isPinned`). Otherwise normal
  selection and a fresh session. The coordinate is only a lookup key.
- `runAgyAcpTurn` takes (leases) the record out of the idle map. A busy or missing session means a
  fresh session; requests never queue on a session.
- `resumeRejection` accepts only when model, effort, and system digest match and the history is the
  consumed prefix (same length and digest) followed by exactly: the previous user message (same
  text, when the previous input was a user message), then the previous reply, then
  `function_call_output` items for those calls only when this request's input is those tool results
  (`inputInHistory`); results present only in history would never reach the session. The reply matches as one assistant message equal
  (trimmed) to the raw reply, its fence-stripped form, or a tool envelope's `answer` (string, or
  `JSON.stringify` for JSON answers), or as `function_call` items with the same tool names in order
  when the reply was a `tool_call` envelope. Retries (no new items), regenerations (different
  reply), and edited or trimmed history are rejected.
- A resumed turn sends only the new tool results at the end of `history` and the current input text. After a clean `end_turn` with `keep`, the record
  is updated and returned to the idle map; any other end (timeout, abort, isolation violation, RPC
  error, other stop reason) closes the session.
- A resumed turn that fails with a JSON-RPC error before any delta (not a quota error) is retried
  once on a fresh session with full replay, within the same timeout and abort signal.
- Eviction: 10-minute idle TTL (checked on access and every 60 s), a 45-minute maximum age from
  session creation (so the 1-hour conversation cleanup never reaches a live session), and at most 64
  idle sessions per connection (least recently used first) are closed; process exit or
  `release(home)` drops all.

## Spawn And Env

```text
# cwd /tmp/qgrid-antigravity, one process per account HOME
agy acp --agent qgrid-acp --disable-telemetry --include-default-customizations=false
```

Model, effort, mode, and system prompt are per session, not per process (see ACP Turn Protocol).
`--disable-telemetry` and `--include-default-customizations` are official `agy acp` flags. The login
command `agy acp --login` is unchanged. Measured on agy 1.6.4 (2026-12-25): the customizations flag left
text input at 399 tokens with and without it, and the image agent still generated and edited images.
`agy acp` exits on an unknown flag. This flag exists in 1.5.22 (the Docker pin) and 1.6.4; 1.5.10 to
1.5.21 were not checked and the changelog does not say when it arrived.

Child env is exactly `PATH`, `HOME`, `TMPDIR`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`
(`agyChildEnv(base, home)`). `HOME` is the account HOME: the server process HOME for
`antigravity/local`, or the slot directory for a slot row. A different `HOME` is a different login.
The last two variables are the non-secret transport for Linux Secret Service (the Keychain
equivalent per the official install docs); they are absent on macOS. In the release container `agy`
stored its login as a plain file under HOME. `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, and
Vertex/ADC selectors are never inherited, so a request cannot silently leave the account's login.

The request timer (`timeoutMs`, default 240 s, AI SDK `providerOptions.qgrid.timeoutMs`) and the
caller's `AbortSignal` cancel the session with `session/cancel` and fail the request; the logged
request finishes as aborted, like the Anthropic route. The process keeps running for other sessions.

## Disk Housekeeping

Every ACP session persists `<HOME>/.gemini/antigravity-cli/conversations/<id>.db` and
`brain/<id>/`, and `session/close` deletes neither (405 files, 167 MB after one day of testing). Each
`agy -p /usage` probe writes a new `log/cli-YYYYMMDD_HHMMSS.log` (about 13 KB), each ACP process an
`acp-*.log`, and `cli.log` in `antigravity-cli/` links to the newest CLI log.

`AntigravityDispatcher` owns one timer: a first pass 60 s after `start()`, then every 30 minutes,
unref'd and cleared by `stop()`. Each pass runs `housekeepAgyAccount` once per distinct pool HOME:

- `agy conversations clean --older-than 1h --yes` with `agyChildEnv(process.env, home)`. This is
  the official cleaner. Age is the `.db` last-modified time (measured on 1.5.22 with copied
  conversations). Measured on 1.5.22: the `.db` mtime does not change after the first turn, and
  `agy conversations list` shows an open session as `idle`, so the cleaner does not protect live
  sessions. Pinned sessions are therefore closed 45 minutes after creation, and a turn lasts at most
  30 minutes, so nothing in use is ever an hour old.
- `cli-*.log` and `acp-*.log` regular files in `log/` whose mtime is more than 24 hours old are
  deleted, except the `cli.log` link target. Contents are never read.
- Failures are logged and never thrown.

Only slot rows (`authSource: "agy-home"`) are cleaned. `antigravity/local` (`system-keychain`) uses
the operator's own HOME, and `agy conversations clean` has no workspace filter, so it would delete
the operator's personal conversations. That HOME is left alone.

## Base Agent Definition

```markdown
---
name: qgrid-acp
description: qgrid proxy model calls (system prompt is appended per ACP session)
hidden: true
mainAgent: true
subagent: false
inheritCustomizations: false
excludeDefaultComponents: true
tools: []
---
```

There is no body. The caller system prompt (with the schema or tool-envelope contract) is appended
per session through `_meta`. Tool calls and permission requests remain a hard abort (see Process
Model And Isolation).

## ACP Turn Protocol

`AgyAcpConnection` speaks newline-delimited JSON-RPC 2.0 on the child's stdio.

`initialize` (once per process): protocol version 1, client capabilities without file system or
terminal. The response must advertise `agentCapabilities._meta.antigravity.systemPrompt.append:
true`; otherwise the connection is refused, because the caller system prompt would be dropped
silently. This capability is not in the agy changelog, which is why it is checked at runtime. It
must also advertise `agentCapabilities.promptCapabilities.embeddedContext: true`, because the input
is sent as a `resource` block (step 3).
Measured: 0.06–0.32 s.

Per fresh session (`runAgyAcpTurn`; a resumed session skips steps 1 and 2 and sends only the new
tool results and the current input in step 3):

1. `session/new` with `{ cwd: "/tmp/qgrid-antigravity", mcpServers: [], _meta: { antigravity: {
   systemPrompt: { append: <caller system> } } } }`. The first `session/new` after start took about
   1.7 s, later ones about 0.01 s. A 46 KB system prompt was applied correctly.
2. `session/set_config_option` for `model` (base slug), `thought_level` (effort), and `mode`
   (`default`), in that order. Each response's `configOptions` must echo the requested value as
   `currentValue`, or the request fails before the prompt is sent. New sessions default to `high`
   effort, so the check matters.
3. `session/prompt` with one `resource` block, `{ type: "resource", resource: { uri:
   "qgrid://input", mimeType: "text/plain", text } }`. The text is the current user text, preceded by
   `Prior conversation context:` plus the flattened history (shared `flattenColdHistory`, same rules
   as the Anthropic adapter). A `text` block is never used: agy expands any `/plan`, `/learn`, or
   `/grill-me` token anywhere in it as an agy command (input 395 → 1,177 tokens, answer in plan
   mode), and neither `disableSlashCommands` nor `--include-default-customizations=false` stops that
   in ACP. The same text as a `resource` block is not expanded and costs about 8 more tokens
   (measured 2026-12-03, agy 1.5.22).
4. `session/update` notifications with `agent_message_chunk` stream the reply as deltas. TTFT is
   measured locally from just before `session/prompt` to the first delta.
5. The prompt result carries `stopReason` and `usage { inputTokens, cachedReadTokens, outputTokens,
   thoughtTokens }`.
6. In `finally` the session is either returned to the connection's pinned map (clean `end_turn` and
   the caller can come back) or closed with `session/close`, whose failure is only logged.

Result mapping:

- `stopReason: "end_turn"` is success. Any other stop reason is an error result with
  `status = stopReason.toUpperCase()` and `agy stopped the turn: <stopReason>`.
- A JSON-RPC error on `session/prompt` becomes an error result (`status: ERROR`); if its message
  matches the quota pattern (`AGY_QUOTA_EXHAUSTED_RE`), `quotaExhausted` is set and the dispatcher
  invalidates that HOME's quota cache.
- Thrown instead of returned: isolation violations, timeout, abort, process exit, protocol errors
  (missing `sessionId`, config not applied), and auth failures.
- Usage: `inputTokens` and `cachedReadTokens` are disjoint (measured 2026-12-03), so qgrid sums them
  into standard `inputTokens`, reports `cachedInputTokens = cachedReadTokens`,
  `reasoningOutputTokens = thoughtTokens`, `outputTokens = outputTokens`, and cache creation 0
  (`toAgyUsageBreakdown`).
- The reply text is fence-stripped, as on Anthropic. `durationMs` is local wall time including
  connection acquire.
- `threadCoord` is `{ workerId: <token id>, threadId: <ACP sessionId>, epoch: <turns the session has
  run> }`. The client returns it as the lookup key for the next turn (Session Pinning).

Auth: a signed-out HOME fails `session/new` with JSON-RPC `-32000` "Authentication required"
(measured 2026-12-03). qgrid matches that code or message on `session/new` and `session/prompt`,
releases the HOME's process, and throws `AntigravityAuthRequiredError`; the dispatcher marks the row
`reauth_required`.

Concurrency: one process serves many sessions at once. 16 concurrent requests in one process were
all correct and isolated per session (wall 16.1 s, p50 7.0 s), versus 17.7 s for 16 parallel `-p`
processes and 14.6 s with `--process-per-session` (measured 2026-12-03). Throughput is bound by the
account, not the process count, so batch throughput scales by adding accounts.

## Structured Output And Tools

`--json-schema` is not used. With the default `request-review` permission mode the CLI's result
tool `finish` was denied by the permission pre-tool hook in `-p` mode, and runs looped for four turns
(44k-65k input tokens) and ended with `structured_output: null`. Instead the schema or tool envelope
is rendered as text at the end of the caller system prompt (`schema-prompt.ts`, the same SON-532
contract as Anthropic), which reaches agy through the session `_meta` append. The server strips
fences, and `parseEnvelope` or the consumer's zod validates.

Tool calling is qgrid's emulation only; Antigravity native tools are never exposed on the text route.
The image route below is the one exception, and it exposes only `generate_image`.

## Image Generation

`QgridFrame.generateImages` routes `antigravity/nano-banana` to `AntigravityDispatcher.generateImage`,
which picks an account with the text route's rules (pool, gate, weighted selection, strict
`tokenName`) and runs `runAgyImageTurn`. No session is kept or resumed.

Process: `agyImagePool` holds a second resident process per account HOME,
`agy acp --agent qgrid-image` with the same flags as the text process, spawned lazily by the first image
request (no prewarm). `--agent` is fixed per process, so the text process cannot carry the tool. The agent file
is the base agent with `tools: [generate_image]`, rewritten before every spawn like `qgrid-acp`, and
`sweepStaleAgentDirs` never removes it. Releasing a HOME (removal, deactivation, reconnect, auth
failure, stop) closes both processes.

Turn (measured on agy 1.5.27, 2026-12-09):

1. References (at most five, decoded from data URLs by the frame) are written as `ref-<n>.<ext>` into a
   fresh `0700` directory under `/tmp/qgrid-antigravity/image-refs/`, removed in `finally`.
2. `session/new` appends a qgrid-written system prompt: call `generate_image` exactly once, pass the
   request text verbatim as `Prompt`, the given `AspectRatio` (if any), and exactly the listed
   `ImagePaths`. The caller text goes in the usual `resource` block, never in the system prompt. agy
   shows that block to the model as `Content of qgrid://input:` plus the text, and the driver
   sometimes copied that line into `Prompt` (2 of 14 calls); the system prompt now says to leave it
   out (0 of 36, measured 2026-12-09 on the tool call's arguments).
3. The session runs `gemini-4-hydrogen` at `low` effort in `default` mode (Hydrogen is on every plan).
   A request aborted while the session was being opened stops here, before the prompt.
4. The tool's arguments, observed in `tool_call`: `Prompt`, `ImageName`, `AspectRatio` (enum above),
   `ImagePaths` (local files to edit, combine, or reference). No size, transparency, model, or layer
   argument was offered. With `tools: [generate_image]` the call needed no permission, both with
   `toolPermission` unset (ACP) and with an explicit `request-review` (`agy -p --settings`, where a
   permission request would have been denied); measured on agy 1.5.27.
5. Every `tool_call`/`tool_call_update` is checked. Another tool, a second `generate_image` call,
   any `ImagePaths` entry outside the request's reference files, or any permission request aborts
   the turn with `AntigravityIsolationError` and `session/cancel`. The notification arrives after
   the tool started, so this is detection, not prevention. `ImagePaths` missing a reference, or an
   `AspectRatio` other than the requested one, would draw a different image than asked, so it
   cancels the turn with `AgyImageTurnError`.
6. The completed `tool_call_update` carries no path or bytes. agy saves the image at the top level of
   `<HOME>/.gemini/antigravity-cli/brain/<sessionId>/`; qgrid requires exactly one PNG/JPEG/WebP file
   there, sniffs the bytes, awaits `session/close`, then deletes that brain directory (the
   conversation `.db` is left to housekeeping).
7. If the tool's `Prompt` differs from the request text, it is returned as `revisedPrompt`.

Transparent background: `generate_image` still has no transparency argument (agy 1.6.2, 2026-12-23), so
`background: "transparent"` appends `Transparent background.` on its own line to the request text.
`isTransparentPng` then checks for both fully transparent and visible pixels, and the result goes out
as `images[].transparent`; a miss returns the image, because the generation is already spent. The
request log keeps the caller's prompt and records `background` in `requestedOptions`. Measured with
four prompts at 1:1: 12/12 transparent PNGs with the line, 12/12 with a long constraint text, 0/4
without either (opaque JPEGs). Clear glass came out opaque, and alpha up to 13/255 remained at
the image border.

Failures: no tool call is `AgyImageTurnError` with agy's reply excerpt. A non-`completed` tool status
carries the tool's own error, read from `rawOutput` of the failed `tool_call_update` (the driver
replies `done` even then, measured on agy 1.6.2). If it says Google's image model has no capacity
(HTTP 503, 11 of 39 calls on 2026-12-23), it is `AntigravityCapacityError`, answered as 503; qgrid
does not retry it. Any other tool error is `AgyImageTurnError`; a quota-pattern RPC error marks `quotaExhausted` (snapshot invalidated, as on text); auth
failures follow the text route.

Measured: generation 11–19 s, a 16:9 reference edit 21–39 s; outputs 1024×1024 (1:1) and 1344×756
(16:9) PNG with real alpha when transparency was asked for (opaque results were JPEG on agy 1.6.2). The frame's timeout is 240 s, under the
SDK fetch's default 300 s header wait, so the server's timeout error reaches the caller first.

Cost (`model-cost.ts` `antigravityImageCost`): the image is priced at the Nano Banana 3 Gemini API
Standard rate by the PNG's pixel count ($30/M image tokens; 1K 1,120 tokens = $0.0336, 2K $0.0504, 4K
$0.1134, 8K $0.3402), a non-PNG output as 1K, method `catalog:antigravity/nano-banana:<tier>`. Driver
tokens are logged as the row's tokens and `cost_usd` at Gemini 4 Hydrogen rates. Reference input
tokens are not reported by agy and are not priced. Both are comparison aids; the image model is not
verified.

## Errors

Each condition fails with a distinct message:

| Condition | Message prefix |
| --- | --- |
| No active account | `No active antigravity account; add or reconnect one in the dashboard (Tokens)` |
| `agy` missing on PATH | `agy CLI not found on PATH; install the Antigravity CLI (...)` |
| `agy` older than 1.5.10 | `agy <v> is older than the minimum supported 1.5.10; run \`agy update\`` |
| Account not signed in | `agy is not signed in for this account; sign in with \`agy\` on the server host (see the dashboard's login command), then reconnect` |
| `agy acp` lacks per-session system prompts | `agy acp does not support per-session system prompts (_meta.antigravity.systemPrompt.append); run \`agy update\`` |
| `agy acp` lacks resource prompt blocks | `agy acp does not accept embedded resource prompts (promptCapabilities.embeddedContext); run \`agy update\`` |
| Model, effort, or mode not applied | `agy acp did not apply <id>=<value> (current: ...)` |
| Process exited | `agy acp exited (code N) — stderr: ...` |
| Process released mid-turn | `agy acp connection closed` |
| Non-`end_turn` stop | `antigravity error (<account>) [<STOPREASON>]: agy stopped the turn: <stopReason>` |
| JSON-RPC error on the prompt | `antigravity error (<account>) [ERROR]: <message>` |
| Quota-like prompt error | `quota exhausted (<account>): <message>` |
| Timeout | `agy session timeout after <N>s` |
| Unsupported model (400) | `Unsupported antigravity model: ...` |
| Model not on the account's plan (400) | `antigravity/gemini-4-neon is not available on account antigravity/<name> (its Antigravity plan does not include this model); target an account whose plan includes it with tokenName` |
| Tool attempt or permission request | `agy attempted to call tool "run_command"; qgrid model calls must not use tools` |
| Image: reference path outside the request | `agy tried to read "/etc/hosts" as a reference image; only the request's reference images are allowed` |
| Image: Google's image model out of capacity (503) | caller: `Google's image model is temporarily out of capacity. Please retry shortly`; request log: `antigravity image model has no capacity, retry shortly: ...` |
| Image: no tool call or failed tool | `antigravity image error (<account>): agy did not call generate_image (agy replied: ...)` / `... generate_image ended with status failed: <tool error>` |
| Image: driver deviated from the request | `antigravity image error (<account>): agy passed 0 of the request's 1 reference images to generate_image` / `... agy passed AspectRatio 1:1 instead of 16:9` |
| Image: option agy cannot carry (400) | `antigravity/nano-banana does not support option(s): n, quality; ...` / `... aspectRatio must be one of ...` / `... reference images must be PNG, JPEG, or WebP data URLs whose bytes match the declared type` |
| Quota gate (every account over threshold) | `All antigravity tokens exceeded quota threshold: antigravity/a (threshold N%), antigravity/b (threshold M%)` |
| Several accounts blocked for mixed reasons | `No antigravity account is available: <name>: <reason>; ...` |
| Wrong target name | `Active token not found: antigravity/...` |
| Targeted account not in the pool | `Preferred antigravity token <id> is not available` |
| Effort outside the model's table (400) | `effort "max" is not supported for antigravity/gemini-4-hydrogen (supported: low, medium, high, xhigh)` |
| Unsafe settings in the account HOME | `~/.gemini/antigravity-cli/settings.json is unsafe for qgrid: useG1Credits is true; ...` |
| Generic add / edit | `antigravity accounts are added through addAntigravityAccount or registerAntigravity, not addToken` / `antigravity/local cannot be renamed` |
| Slots not enabled (add account) | `this server cannot hold multiple antigravity accounts: set QGRID_ANTIGRAVITY_HOME_DIR to a persistent directory` |
| Slot row without the slot base | `antigravity accounts need QGRID_ANTIGRAVITY_HOME_DIR (a persistent directory for per-account agy logins)` |
| Dashboard sign-in on `antigravity/local` | `antigravity/local uses the server host's own agy login; sign in with \`agy\` on the host, then reconnect` |
| No login URL from `agy` | `agy did not print a Google sign-in link within 20s` / `agy acp --login exited (code N) before printing a Google sign-in link` |
| Code submitted with no waiting login | `no Google sign-in is waiting for this account; start the sign-in again` |
| Callback URL from another sign-in | `the pasted URL belongs to a different sign-in; paste the URL from the latest Google sign-in link` |
| Code rejected or exchange timeout | `Google sign-in failed: invalid or expired code; start again` / `Google sign-in did not finish within 60s; start again` |
| Options the route cannot carry (400) | `Antigravity route does not support option(s): verbosity, serviceTier` |

For the `/usage` probe, which still runs `agy -p`, an unauthenticated HOME prints
`Authentication required. Please visit the URL to log in:` and waits; qgrid detects that marker only
on non-JSON stdout lines and on stderr, kills the child, and returns the sign-in error.

## Quota And Usage

`agy -p "/usage" --output-format json` is read-only (`num_turns: 0`, zero usage). It returns
`command.data.groups[].buckets[]` with `remaining_fraction`, `reset_time`, and `window`
(`agy-cli.ts` parses it with a zod schema; a bucket without `remaining_fraction` is an error). The
Hydrogen-only account measured in September exposed one Gemini bucket (`gemini-weekly`, `window:
"weekly"`). A Pro account on agy 1.5.27 (2026-12-09, `__fixtures__/usage-5h.json`) exposed
`gemini-weekly` and `gemini-5h` (`window: "5h"`); an unused bucket omits `reset_time`. qgrid takes
every bucket in the Gemini group (`id` prefix `gemini-` or the group named "Gemini") without assuming
window kinds, and the most-used one drives `utilizationPct` and the gate. For display, the quota
result also carries each window separately: `UsageResponse.fiveHour` is the `5h` bucket
(`windowDurationMins = 300`) and `sevenDay` the `weekly` bucket (`10080`), each null when absent. A
bucket with any other window still counts for the gate but is not displayed. Each account's dashboard
card shows a 5h row (when present) and a 7d row, both with the threshold line because the gate uses
whichever is higher, and no plan badge, because agy exposes no plan or tier in its official output.
Until 2026-12-09 the most-used bucket was shown under a fixed "7d" label, so a Pro account's card
switched to the 5h value and reset time whenever 5h usage exceeded weekly usage.

- Snapshot: refreshed every 60 seconds per account HOME in the background; a failed probe keeps the
  last good snapshot. A quota-style generation error drops that HOME's snapshot and re-probes at once,
  so the account fails open for the few seconds the probe takes. A dashboard read probes only when
  the snapshot is older than 60 seconds, sharing any in-flight probe.
- `quota_threshold` gates generation when any Gemini window reaches `100 - remaining% >= threshold`.
  Lookup failure is fail-open; a sign-in failure from the background probe marks the account
  `reauth_required` because generation would fail anyway. CLI problems never reach the probe: the
  CLI check runs first and fails closed for that account. The probe runs only for accounts with a
  threshold.
- `/credits` returned `no credits info found` on the tested account; qgrid never enables paid
  overages.

Prompt cache: the Gemini cache is bound to the conversation. The same 5.9k prompt in fresh `-p`
processes read 0 cached tokens every time; a second turn in one ACP session read 18,752; a new
session read 0 (measured 2026-12-03). Session pinning is what makes cache reads possible: a pinned
conversation with a 15k-token system read about 12.7k cached tokens on each later turn, a fresh
session replaying the same history read 0. ACP `usage` is per turn, not cumulative.

## Models, Effort, And Cost

Supported base slugs: `gemini-helium` and `gemini-4-hydrogen` (every plan), `gemini-4-neon` and
`gemini-4-carbon` (Pro and above; https://antigravity.google/docs/models, checked 2026-12-19).
Unlike the `gemini-4-*` slugs, Gemini Helium omits `-4-`. All four base slugs were verified directly
in `agy models` and ACP `session/new` `configOptions` on agy 1.5.31 (2026-12-19). The Gemini 3.x
slugs captured in September (`gemini-3.8-flash`, `3.7-flash`, `3.6-flash`, `3.1-pro`) are gone from
the catalog. Enterprise-only models (Argon, Gemini 3.x Flash, Gemini 3.1 Pro) are not listed.

The catalog in qgrid is fixed (`ANTIGRAVITY_SUPPORTED_MODELS`). Which of those models an account can
use depends on its plan, and agy exposes no plan, so qgrid lists every model a connected account might
serve and tracks no per-account model list (user decision 2026-12-04). When the plan lacks the model,
`session/set_config_option` `{configId: "model"}` answers JSON-RPC `-32602` `Unknown model ID:
<slug>` (measured on a Hydrogen-only account, agy 1.5.23). `configureSession` turns that answer, only
for the `model` option, into `AntigravityModelUnavailableError`. The session is closed by the usual
cleanup, and the process stays up because this is neither a process nor a sign-in failure. The
dispatcher maps the error to a 400 naming the account and logs agy's original message. It does not
retry on another account. A wrong slug produces the same agy answer as a missing plan, so the log line
is the only way to tell them apart. `agy models` on the serving host remains the way to check what an
account serves.

qgrid always sends the base slug as the session `model` and the effort as `thought_level`; suffixed
slugs (`-low`, `-medium`, ...) are never used. The per-model table `ANTIGRAVITY_MODEL_EFFORTS` is the
only effort vocabulary (`gemini-helium`, `gemini-4-hydrogen`, and `gemini-4-neon`:
`low | medium | high | xhigh`; `gemini-4-carbon`: `low | medium | high`); `resolveAntigravityEffort`
uses `low` when effort is omitted and rejects any other value with the supported list instead of
coercing it. Although the public Gemini API exposes a fifth `minimal` thinking level for
`gemini-helium`, `agy acp` 1.5.31 exposes only `low | medium | high | xhigh` and rejects `minimal`,
`none`, and `off` with JSON-RPC `-32602` (`Thinking level "minimal" is not offered for model "Gemini
Helium"`, probed 2026-12-19); `thinking: false` therefore remains unsupported on Antigravity. Live
ACP turns with `gemini-helium` at `low` and `xhigh` succeeded on agy 1.5.31 (2026-12-19). The model
catalog reads the same table. The requested base slug is recorded as both requested and serving model
because the CLI does not report a separate serving model.

Cost uses the public Gemini API Standard table in `model-cost.ts`, per 1M tokens as input / output
(output includes thinking) / cached input, flat across the context with no >200k tier. Gemini Helium
costs $1.50/$7.50/$0.075 (https://ai.google.dev/gemini-api/docs/pricing, checked 2026-12-19; 1M
unified context window, implicit caching only). Gemini 4 Hydrogen costs $1.50/$7.50/$0.075 (checked
2026-12-01). Gemini 4 Neon costs $3.00/$15.00/$0.15 and Gemini 4 Carbon $4.00/$20.00/$0.20
(https://aistudio.google.com/docs/pricing, checked 2026-12-04). Subscription usage has no real
invoice; the number is a comparison aid, `costSource = pricing_table`.

## Measured Deviations From The Original Brief

- Workspace agent → global per-request agent (workspace discovery did not work in `-p` on 1.1.23).
- `tools: []` and `init.tools` check → `tools: [finish]` + `excludeDefaultComponents: true` under `-p`, then `tools: []` again under ACP (2026-12-03), with the tool-call abort as backstop throughout.
- Global agent directory → workspace `.agents/agents/` under the isolated cwd (1.2.11+).
- `--json-schema` + `result.structured_output` → prompt-delivered contract (permission gate).
- Suffixed model slugs → base slug + separate effort.
- `inputTokens = input_tokens` → `input_tokens + cache_read_tokens` (exclusive categories).
- Five-hour window → absent on the September Hydrogen-only account, present on a Pro account
  (2026-12-09); the gate uses the most-used Gemini bucket and the dashboard shows 5h and weekly rows
  separately.
- Account metadata → none available; credentials hold the login location only.
- One host login (`antigravity/local`) → account pool with a HOME slot per account (2026-12-03).
- Terminal-only slot login ("agy reads the code only from a terminal") → dashboard sign-in over piped
  `agy acp --login`; agy 1.5.22 on Linux reads the code from piped stdin (2026-12-03).
- Fresh `agy -p` per request with a per-request agent file, `--settings`, and an
  `init.permission_mode` gate → one resident `agy acp` process per HOME with a fixed base agent,
  per-session system prompt via `_meta`, per-session config checks, and the settings-file gate as
  the only permission defense (2026-12-03).

## Known Limits

- Single host per shared database: rows point at whichever host runs the process (its HOME or its
  slot directory). Do not run two qgrid instances against one database expecting Antigravity to
  work on both.
- Slot rows need `QGRID_ANTIGRAVITY_HOME_DIR` on a persistent volume; without the variable they are
  skipped, and without persistence every container replacement signs them out.
- Operator `hooks.json` still loads; qgrid cannot disable hooks from the CLI surface.
- `agy acp` has no `--settings`, so `toolPermission` and `useG1Credits` cannot be forced per
  session. A settings-file change made after the last check can apply for up to 60 seconds before
  the gate sees it.
- `permissions.allow` rules in the account's `~/.gemini/antigravity-cli/settings.json` apply; qgrid
  surfaces them as a status warning rather than blocking. The text agent has no tools and the image
  agent only `generate_image`; permission requests are always cancelled, and any other tool call
  aborts the request. Whether the executor would run
  a tool the model names outside its list is unmeasured.
- A dead process is replaced on the next request, but the request that saw it die fails; there is no
  automatic retry. Releasing a HOME (reconnect, removal, deactivation, auth failure) fails any turn
  still running on it.
- Prompt-cache reuse needs the caller to return the coordinate (tool follow-ups, or AI SDK
  `sessionKey`). Plain multi-turn without either opens a new session per request and reads no cache.
  Pinned sessions live in the process, so a restart, a release, or 10 minutes idle loses them.
- The request timer and abort listener start with the prompt, on both routes. An `agy acp` that never
  answers `session/new` or `session/set_config_option` is not bounded by `timeoutMs` (measured
  answers take milliseconds).
- `antigravity/nano-banana` cannot pin or verify the image model; it gets whatever Antigravity serves
  the account. agy's other image features (layers, 2K+ output, upscaling, explicit transparency) are
  not reachable through `generate_image` arguments, only through prompt text.
- Housekeeping skips `antigravity/local`, so the operator HOME keeps growing with every session
  served by that row; clean it by hand with `agy conversations clean`. `agy conversations clean`
  leaves `brain/<id>/` behind (measured on 1.5.22 with a copied conversation), so that directory
  still grows slowly in slot HOMEs (about 6 MB against 170 MB of conversations in one day of
  testing). An `acp-*.log` of a process that writes nothing for 24 hours is unlinked while open.
- Linux Secret Service transport is forwarded but untested; the release container has no Secret
  Service and `agy` stores the login as a file under HOME.
- Minimum version is 1.5.10: the ACP server arrived in 1.5.0, session fixes in 1.5.1, and
  `session/cancel`/`session/close` stopping subagent work in 1.5.10 (agy changelog). Per-session
  system prompts and `promptCapabilities.embeddedContext` (resource prompt blocks, measured only on
  1.5.22) are not in the changelog and are checked at `initialize`. Workspace agents need
  1.2.11 and `excludeDefaultComponents` 1.2.1. Verified on 1.5.22.
- Provider policy: the Antigravity terms (as read on 2026-12-01) allow headless `agy` and calling it from
  another harness, but prohibit using the harness as a raw model proxy and sharing or pooling
  entitlements across users. A shared qgrid deployment is such a proxy, and putting several
  subscription accounts behind it is entitlement pooling under the sharing/pooling clause.
  Suspension affects Antigravity access for every pooled account. The operator accepts that risk.
  See `decision-rationale.md`.
- `agy` updates itself without operator action, so the version qgrid runs against can drift.
  Upstream ACP drift shows up as `initialize` refusals, `did not apply` config errors, or
  `agy acp exited` errors rather than silent behavior changes, except for a missing base agent,
  which falls back silently (hence the rewrite before every spawn).
