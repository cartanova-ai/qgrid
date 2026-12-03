# Antigravity agy Runtime

Use this reference before changing the `antigravity/*` route, the `agy` spawn contract, the
account registration rows and HOME slots, Antigravity quota handling, or the Antigravity dashboard card.
Everything here was measured against `agy` 1.1.23 on 2026-09-04 (init-before-stdin ordering on
1.1.26, 2026-09-08); sanitized captures live in `packages/api/src/utils/providers/antigravity/__fixtures__/`
and the contract tests read them. The 2026-09-08 code-review fixes (settings gate, permission-mode
gate, owner-only agent files, JSON-first auth marker, all-window quota, OpenAI-only option rejection)
are folded into the sections below; the singleton fail-closed fix was superseded by the 2026-12-03
account pool.

The route was re-integrated onto 2.23.x on 2026-12-01 (provider registry `PROVIDER_IDS`, model
catalog efforts, and the Grok-era token paths). The dashboard chat uses the shared `low|medium|high`
effort list (`low|medium|high`); `xhigh` is reachable through the SDK and raw API. A live run on
agy 1.2.3 (2026-12-01) through `runAgySession` passed for `gemini-4-hydrogen` at low, medium, xhigh,
and with a JSON-only system prompt; per-request agent files were removed afterwards. The September
fixtures were not re-captured.

On 2026-12-03 the single host registration was replaced by an account pool: each account has its own
`agy` HOME, and the dispatcher routes across accounts like the Anthropic pool. Verified live the same
day in a locally built release image with two Google accounts in two slots (see Account Registration).

## Contents

- What Antigravity is in qgrid
- Account registration
- Process model and isolation
- Spawn args and env
- Agent definition
- Input and output adaptation
- Structured output and tools
- Errors
- Quota and usage
- Models, effort, and cost
- Measured deviations from the original brief
- Known limits

## What Antigravity Is In qgrid

`antigravity/*` routes Gemini models through Google's Antigravity CLI (`agy`) in headless print
mode. The prefix names the runtime, not the model vendor. Login is the operator's interactive
`agy` sign-in on the qgrid server host; qgrid never stores, reads, copies, or forwards the OAuth
token. `agy` keeps its login under `$HOME/.gemini` (a file on Linux, the Keychain on macOS), so qgrid
separates accounts by giving each one its own HOME and stores only that location.

Source files: `packages/api/src/utils/providers/antigravity/`

- `antigravity-constants.ts`: fixed names, supported base slugs, minimum CLI version, paths.
- `agy-cli.ts`: `agy --version` check, narrow child env, read-only `/usage` probe and parser.
- `agy-session.ts`: per-request agent file, spawn, NDJSON consumption, tool-step abort, cleanup.
- `agy-input.ts` / `agy-stream-adapter.ts`: history flattening and stream-json event parsing.
- `antigravity-home.ts`: per-account HOME slots under `QGRID_ANTIGRAVITY_HOME_DIR`.
- `antigravity-quota.ts`: 60-second `/usage` cache per HOME with typed failure kinds.
- `antigravity-dispatcher.ts`: account pool, per-account gates, weighted selection, generate/stream, status.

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
  `{ tokenId, loginCommand }`; the command is `env HOME=<slot home> agy -p /usage`.
- The operator runs that command on the server with a TTY (in Docker, prefix
  `docker exec -it <container>`). `agy` reads the authorization code only from a terminal; piped
  stdin fails immediately. Open the printed URL and paste the code back within 60 seconds.
- `QgridFrame.registerAntigravity(tokenId)` verifies that HOME (`agy --version`, the settings gate
  below, then the read-only `/usage` probe) and saves the row with `reauth_required = false`. A row
  that was waiting for login or was deactivated by an auth failure becomes active; a manually
  deactivated row stays inactive. `registerAntigravity()` without `tokenId` does the same for the
  server process HOME and creates or reconnects `antigravity/local`. Both return `{ reconnected }`.
- `addToken` rejects `provider = antigravity` (400, points at `addAntigravityAccount` or
  `registerAntigravity`). `updateToken` rejects renaming `antigravity/local`; slot rows can be
  renamed. `removeToken` on a slot row also deletes its slot directory, login included; the host
  login is never touched.

Row fields keep their normal meaning: `active`, `quota_threshold`, `reauth_required`, `ord`, and
`weight` (the routing share, editable in the dashboard).

Dashboard: the add modal shows "Add Antigravity account" (takes a name) when `accountsEnabled`,
otherwise "Register Antigravity (this host)"; after creating an account it shows the login command.
Each account card has its own 7d quota bar, the weight and threshold controls, and, while the row
needs login, the login command and a `연결` button that calls `registerAntigravity(tokenId)`. The
token table's credential preview shows `agy login slot` or `host agy login`.

Dispatcher (`antigravity-dispatcher.ts`):

- The pool holds active rows. Token subscriber INSERT/UPDATE/DELETE events and reconcile update it;
  cold start loads active rows and runs only the server-HOME CLI check in the background, with no
  `/usage` probe. A row whose HOME cannot be resolved (a slot row while `QGRID_ANTIGRAVITY_HOME_DIR`
  is unset) is skipped with a warning. Antigravity rows never trigger the Anthropic keepalive
  reschedule.
- Selection follows the Anthropic rules. Each candidate passes a per-account gate: CLI version plus
  `settings.json` for that HOME (cached 60 seconds per HOME), then, only when `quota_threshold` is
  set, the `/usage` quota for that HOME. `auth_required` marks the row `reauth_required` and excludes
  it; `lookup_failed` fails open; an over-threshold account is excluded. Eligible accounts are chosen
  by `SmoothWeightedRoundRobin` using `weight`.
- `preferredTokenId` (explicit `tokenName` targeting) admits only that account and does not touch
  the weighted state. A single blocked candidate rethrows its own error; when every candidate is over
  threshold the request fails with `QuotaThresholdExceededError`.
- Every spawn and probe passes the account HOME, so `agy` runs with `HOME=<account home>`.
- `QgridFrame.antigravityStatus()` returns `cli` (the server-HOME CLI check, 60-second cache),
  `accountsEnabled` (whether slots are enabled), and `loginCommands` (`{ tokenId, command }` for each
  slot row). Per-account quota comes from the usage API; row state comes from the token list.
- A proven sign-in failure (auth marker during a probe or a request) records
  `reauth_required = true` through the shared auth-death path. The next reconcile deactivates rows
  with `reauth_required` (as for every provider). Reconnect clears the flag.

Verified live on 2026-12-03 in a locally built release image: two separate Google accounts in two
slots reported separate quota, unpinned requests alternated between them, a threshold skip routed to
the other account, logins survived container replacement on the same volume, and removing a row
deleted its slot. A fresh HOME generated under qgrid's spawn contract (workspace agent found,
`permission_mode` `request-review`) with no seeding beyond the login.

## Process Model And Isolation

Every request spawns a fresh `agy` process; there is no worker pool, no `--continue`,
`--conversation`, or `--input-format stream-json` session reuse. Full caller history is replayed.

Measured facts that shaped the design:

- `--agent` accepts only a name, never a path. On 1.1.23 only the global directory
  `~/.gemini/config/agents/` was searched in `-p` mode. Since 1.2.11 headless runs also find workspace
  `.agents/agents/<name>/agent.md` (changelog; re-measured on 1.5.22, 2026-12-02), so qgrid writes one
  agent per request under the isolated cwd (`/tmp/qgrid-antigravity/.agents/agents/`) and never
  touches the account HOME. Files are removed on every exit path; `sweepStaleAgentDirs` removes
  `qgrid-*` leftovers older than twice the maximum request timeout (one hour) at startup.
- `excludeDefaultComponents: true` (frontmatter, 1.2.1+) drops the CLI's default prompt sections and
  built-in tools. Measured on 1.5.22 with `Reply 2+3`: 3,676 input tokens with `tools: [finish]` alone,
  463 with `excludeDefaultComponents: true` added (418 with `tools: []`). Asked to read a file or run
  `ls`, the model answered that it has no tools and no tool step occurred. Without any `tools` key the
  turn never finished (2-minute print timeout), so the agent keeps `tools: [finish]`.
- `init.tools` still advertises the build's tool list (60 on 1.5.22) and is not an isolation signal;
  the tool-step abort stays as the enforcement backstop.
- Every spawn passes `--settings '{"toolPermission":"request-review","useG1Credits":false}'`
  (session-only, never saved). `--settings '{"toolPermission":"strict"}'` was reflected in
  `init.permission_mode`, so the flag is honored. It also wins over the host file: with the host
  `settings.json` temporarily set to `toolPermission: "strict"`, a run with the session settings
  reported `request-review` (1.5.22, 2026-12-02). `useG1Credits` takes the same merge path but could
  not be observed on an account without credits, so the host settings gate below stays as a second
  line of defense.
- `inheritCustomizations: false` removes the operator's skills, rules, plugins, subagents, and MCP
  servers (the global `~/.gemini/GEMINI.md` rule stopped being injected). It does not cover
  `hooks.json`; operator hooks still load.
- Any `step_type: "tool"` event aborts the request: the child is killed and the request fails with
  `AntigravityIsolationError`. This is the enforceable replacement for the `init.tools` check.
- Headless permission mode must be `request-review`; qgrid never passes
  `--dangerously-skip-permissions`. `init` arrives before agy reads stdin (measured on 1.1.26: an
  open, empty stdin still yields `init`; closing it exits 0), so the prompt is written only after
  `init.permission_mode === "request-review"`. Any other value, or a missing field, kills the child
  with `AntigravityPermissionModeError` before the model receives anything.
- Settings gate (`~/.gemini/antigravity-cli/settings.json` in the account HOME, read with the
  60-second CLI check for that HOME and again at registration): `useG1Credits: true` (paid AI credits after the plan quota, per the
  official credits docs) and `toolPermission` other than `request-review` fail closed for both
  registration and generation (`unsafe_settings`, `... is unsafe for qgrid: ...`). A non-empty
  `permissions.allow` is reported as a warning in status and logs but does not block (user decision
  2026-09-08: the model only sees `finish`, and any tool step aborts). An unparsable file counts as
  unsafe because the gate cannot be evaluated. qgrid never edits the file.
- The per-request agent directory is `0700` and `agent.md` is `0600` (chmod after write, so umask
  does not widen them): the file holds the caller's full system prompt.
- cwd is `/tmp/qgrid-antigravity`; it holds only the per-request agent files, so the server's
  working directory is never exposed as the agy workspace.

## Spawn Args And Env

```text
agy --print=
  --input-format stream-json
  --output-format stream-json
  --agent qgrid-<uuid>
  --model <base slug>            # gemini-4-hydrogen, never the -low/-medium/... variant
  --effort <low|medium|high|xhigh>
  --print-timeout <ceil(timeoutMs/1000)>s
  --disable-slash-commands
  --settings '{"toolPermission":"request-review","useG1Credits":false}'
```

Child env is exactly `PATH`, `HOME`, `TMPDIR`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`
(`agyChildEnv(base, home)`). `HOME` is the account HOME: the server process HOME for
`antigravity/local`, or the slot directory for a slot row. A different `HOME` is a different login.
The last two variables are the non-secret transport for Linux Secret Service (the Keychain
equivalent per the official install docs); they are absent on macOS. In the release container `agy`
stored its login as a plain file under HOME. `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, and
Vertex/ADC selectors are never inherited, so a request cannot silently leave the account's login.

The request timer (`timeoutMs`, default 240 s, AI SDK `providerOptions.qgrid.timeoutMs`) kills the
child; `--print-timeout` mirrors it. `AbortSignal` kills the child and the logged request finishes
as aborted, like the Anthropic route.

## Agent Definition

```markdown
---
name: qgrid-<uuid>
description: qgrid proxy model call (auto-generated per request, removed on completion)
hidden: true
mainAgent: true
subagent: false
inheritCustomizations: false
excludeDefaultComponents: true
tools:
  - finish
---

# Core Instructions

<no-tools preamble>

<caller system prompt + schema/envelope contract>
```

The body is the system channel. The preamble tells the model it has no tools; without it the
model attempted `run_command`/`list_dir` when only a schema contract was present.

## Input And Output Adaptation

- Input: one stdin line `{"event":"user","message":{"content":...}}`, then EOF. The content is
  the current user text, preceded by `Prior conversation context:` plus the flattened history
  (same flattening rules as the Anthropic adapter, shared `flattenColdHistory`). stdin avoids the
  argv limit; a 630 KB prompt was accepted.
- Output events: `init` (ignored except for ids), `step_update` with `agent_response.text_delta`
  (streaming deltas), `step_update` with `step_type: "tool"` (abort), `result`.
- `result.status` must be `SUCCESS`; `ERROR`, `CANCELED`, `INTERRUPTED`, `INVALID`, `WAITING`, and
  `RUNNING` fail with the status in the message. `result.response` is the final text (fences
  stripped, same as Anthropic). `duration_seconds` becomes `durationMs`; TTFT is measured locally
  from stdin submission to the first delta.
- Usage: `input_tokens` and `cache_read_tokens` are exclusive categories (second turn of a
  fixture: 4381 + 16289 while `total_tokens` = 4381 + 126), so qgrid sums them into `inputTokens`,
  reports `cachedInputTokens = cache_read_tokens`, `reasoningOutputTokens = thinking_tokens`,
  `outputTokens = output_tokens` (which already includes thinking), and cache creation 0.
- `threadCoord` is `{ workerId: <token id>, threadId: conversation_id, epoch: 0 }` for shape
  compatibility only; the AI SDK does not store or replay `sessionKey` for `antigravity/*`.

## Structured Output And Tools

`--json-schema` is not used. With the default `request-review` permission mode the CLI's result
tool `finish` was denied by the permission pre-tool hook on every attempt (default agent, trusted
or untrusted workspace), and with the qgrid agent the model never reached `finish` at all; either
way runs looped for four turns (44k-65k input tokens) and ended with `structured_output: null`. Instead the
schema or tool envelope is rendered as text at the end of the agent body (`schema-prompt.ts`, the
same SON-532 contract as Anthropic), the server strips fences, and `parseEnvelope` or the
consumer's zod validates. A fixture shows a single-turn clean JSON reply under this contract.

Tool calling is qgrid's emulation only; Antigravity native tools are never exposed.

## Errors

Each condition fails with a distinct message:

| Condition | Message prefix |
| --- | --- |
| No active account | `No active antigravity account; add or reconnect one in the dashboard (Tokens)` |
| `agy` missing on PATH | `agy CLI not found on PATH; install the Antigravity CLI (...)` |
| `agy` older than 1.5.8 | `agy <v> is older than the minimum supported 1.5.8; run \`agy update\`` |
| Account not signed in | `agy is not signed in for this account; sign in with \`agy\` on the server host (see the dashboard's login command), then reconnect` |
| Unsupported model (400) | `Unsupported antigravity model: ...` |
| Tool attempt | `agy attempted to call tool "run_command"; qgrid model calls must not use tools` |
| Quota gate (every account over threshold) | `All antigravity tokens exceeded quota threshold: antigravity/a (threshold N%), antigravity/b (threshold M%)` |
| Several accounts blocked for mixed reasons | `No antigravity account is available: <name>: <reason>; ...` |
| Wrong target name | `Active token not found: antigravity/...` |
| Targeted account not in the pool | `Preferred antigravity token <id> is not available` |
| Effort outside the model's table (400) | `effort "max" is not supported for antigravity/gemini-4-hydrogen (supported: low, medium, high, xhigh)` |
| Unsafe settings in the account HOME | `~/.gemini/antigravity-cli/settings.json is unsafe for qgrid: useG1Credits is true; ...` |
| Wrong permission mode at spawn | `agy started with permission_mode "..."; qgrid requires "request-review" (...)` |
| Generic add / edit | `antigravity accounts are added through addAntigravityAccount or registerAntigravity, not addToken` / `antigravity/local cannot be renamed` |
| Slots not enabled (add account) | `this server cannot hold multiple antigravity accounts: set QGRID_ANTIGRAVITY_HOME_DIR to a persistent directory` |
| Slot row without the slot base | `antigravity accounts need QGRID_ANTIGRAVITY_HOME_DIR (a persistent directory for per-account agy logins)` |
| Options the route cannot carry (400) | `Antigravity route does not support option(s): verbosity, serviceTier` |

An unauthenticated `agy -p` prints `Authentication required. Please visit the URL to log in:` and
waits; qgrid detects that marker only on non-JSON stdout lines and on stderr (a JSON delta or result
whose text contains the same words is ordinary model output), kills the child, and returns the
sign-in error.

## Quota And Usage

`agy -p "/usage" --output-format json` is read-only (`num_turns: 0`, zero usage). It returns
`command.data.groups[].buckets[]` with `remaining_fraction`, `reset_time`, and `window`
(`agy-cli.ts` parses it with a zod schema; a bucket without `remaining_fraction` is an error). The
tested account exposed one Gemini bucket (`gemini-weekly`, `window: "weekly"`). qgrid takes every
bucket in the Gemini group (`id` prefix `gemini-` or the group named "Gemini") without assuming
window kinds, and the most-used one drives `utilizationPct` and the gate. `UsageResponse` reports
that value as `sevenDay` (`windowDurationMins = 10080`); `fiveHour` is always null. Each account's
dashboard card shows one 7d row and no plan badge, because agy exposes no plan or tier in its official output.

- Cache: 60 seconds per account HOME, invalidated for that HOME when a generation fails with a
  quota-style error or the account is reconnected.
- `quota_threshold` gates generation when any Gemini window reaches `100 - remaining% >= threshold`.
  Lookup failure is fail-open; a sign-in failure from the probe excludes that account and marks it
  `reauth_required` because generation would fail anyway. CLI problems never reach the probe: the
  CLI check runs first and fails closed for that account. The probe runs only for accounts with a
  threshold.
- `/credits` returned `no credits info found` on the tested account; qgrid never enables paid
  overages.

## Models, Effort, And Cost

Supported (`agy models` base slugs, agy 1.2.3 on 2026-12-01): `gemini-4-hydrogen`. The Gemini 3.x
slugs captured in September (`gemini-3.8-flash`, `3.7-flash`, `3.6-flash`, `3.1-pro`) are gone from
the catalog; the fixtures still carry them as historical captures. The catalog is per account and
changes upstream without notice, so `agy models` on the serving host is the source of truth. The CLI
requires `--effort` for a base slug and rejects `--effort` combined with a suffixed slug, so qgrid
always sends base slug + effort. The per-model table `ANTIGRAVITY_MODEL_EFFORTS` is the only effort
vocabulary (`gemini-4-hydrogen`: `low | medium | high | xhigh`); `resolveAntigravityEffort` uses
`low` when effort is omitted and rejects any other value with the supported list instead of coercing
it. `xhigh` is absent from the 1.2.3 `--help` text but a live `--effort xhigh` run succeeded. The
model catalog reads the same table. The requested base slug is
recorded as both requested and serving model because the CLI does not report a separate serving
model.

Cost uses the public Gemini API Standard table in `model-cost.ts`: Gemini 4 Hydrogen
$1.50/$7.50 (output includes thinking)/$0.075 cached input, flat across its 1M context (checked
2026-12-01). Subscription usage has no real invoice; the number is a comparison aid,
`costSource = pricing_table`.

## Measured Deviations From The Original Brief

- Workspace agent → global per-request agent (workspace discovery does not work in `-p`).
- `tools: []` and `init.tools` check → `tools: [finish]` + `excludeDefaultComponents: true`, with the tool-step abort as backstop.
- Global agent directory → workspace `.agents/agents/` under the isolated cwd (1.2.11+).
- `--json-schema` + `result.structured_output` → prompt-delivered contract (permission gate).
- Suffixed model slugs → base slug + `--effort`.
- `inputTokens = input_tokens` → `input_tokens + cache_read_tokens` (exclusive categories).
- Five-hour window → not observed on the test account; the gate uses the most-used Gemini bucket
  and the dashboard shows a single weekly row.
- Account metadata → none available; credentials hold the login location only.
- One host login (`antigravity/local`) → account pool with a HOME slot per account (2026-12-03).

## Known Limits

- Single host per shared database: rows point at whichever host runs the process (its HOME or its
  slot directory). Do not run two qgrid instances against one database expecting Antigravity to
  work on both.
- Slot rows need `QGRID_ANTIGRAVITY_HOME_DIR` on a persistent volume; without the variable they are
  skipped, and without persistence every container replacement signs them out.
- Operator `hooks.json` still loads; qgrid cannot disable hooks from the CLI surface.
- `permissions.allow` rules in the account's `~/.gemini/antigravity-cli/settings.json` apply; qgrid
  surfaces them as a status warning rather than blocking. The model only sees `finish`, the prompt
  is sent only under `request-review`, and any tool step aborts the request. Whether the executor
  would run a tool the model names outside its list is unmeasured.
- Linux Secret Service transport is forwarded but untested; the release container has no Secret
  Service and `agy` stores the login as a file under HOME.
- Minimum version is 1.5.8 because qgrid passes the session `--settings` flag on every spawn: the
  flag is absent from 1.2.3's `--help` and first appears in the agy changelog at 1.5.8. Workspace
  agents in headless runs need 1.2.11 and `excludeDefaultComponents` 1.2.1. Verified on 1.5.22.
  The default Agent Mode became Auto in 1.5.7, including `-p` runs; the session `--settings` keeps
  `toolPermission` at `request-review`, and the init gate still rejects any other permission mode.
- Provider policy: the Antigravity terms (as read on 2026-12-01) allow headless `agy` and calling it from
  another harness, but prohibit using the harness as a raw model proxy and sharing or pooling
  entitlements across users. A shared qgrid deployment is such a proxy, and putting several
  subscription accounts behind it is entitlement pooling under the sharing/pooling clause.
  Suspension affects Antigravity access for every pooled account. The operator accepts that risk.
  See `decision-rationale.md`.
- The September fixtures were captured on 1.1.23–1.1.26. `agy` updates itself without
  operator action, so the version qgrid runs against can drift; upstream contract drift shows up as
  fixture-test failures and `agy session closed without result` errors, not as silent behavior changes.
