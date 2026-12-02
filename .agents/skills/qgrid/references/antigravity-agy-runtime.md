# Antigravity agy Runtime

Use this reference before changing the `antigravity/*` route, the `agy` spawn contract, the
singleton registration row, Antigravity quota handling, or the Antigravity dashboard card.
Everything here was measured against `agy` 1.1.23 on 2026-09-04 (init-before-stdin ordering on
1.1.26, 2026-09-08); sanitized captures live in `packages/api/src/utils/providers/antigravity/__fixtures__/`
and the contract tests read them. The 2026-09-08 code-review fixes (singleton fail-closed, host
settings gate, permission-mode gate, owner-only agent files, JSON-first auth marker, all-window quota,
OpenAI-only option rejection) are folded into the sections below.

The route was re-integrated onto 2.23.x on 2026-12-01 (provider registry `PROVIDER_IDS`, model
catalog efforts, and the Grok-era token paths). The dashboard chat uses the shared `low|medium|high`
effort list (`low|medium|high`); `xhigh` is reachable through the SDK and raw API. A live run on
agy 1.2.3 (2026-12-01) through `runAgySession` passed for `gemini-4-hydrogen` at low, medium, xhigh,
and with a JSON-only system prompt; per-request agent files were removed afterwards. The September
fixtures were not re-captured.

## Contents

- What Antigravity is in qgrid
- Singleton registration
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
`agy` sign-in on the qgrid server host (OS Keychain); qgrid never stores, reads, or forwards the
OAuth token. There is exactly one registration per qgrid host.

Source files: `packages/api/src/utils/providers/antigravity/`

- `antigravity-constants.ts`: fixed names, supported base slugs, minimum CLI version, paths.
- `agy-cli.ts`: `agy --version` check, narrow child env, read-only `/usage` probe and parser.
- `agy-session.ts`: per-request agent file, spawn, NDJSON consumption, tool-step abort, cleanup.
- `agy-input.ts` / `agy-stream-adapter.ts`: history flattening and stream-json event parsing.
- `antigravity-quota.ts`: 60-second `/usage` cache with typed failure kinds.
- `antigravity-dispatcher.ts`: registration state, gates, generate/stream, status.

## Singleton Registration

The `tokens` table holds one fixed row: `provider = antigravity`, `name = antigravity/local`.
The existing `(provider, name)` unique index enforces the singleton; no migration was needed.

- Credentials JSON is `{ "authSource": "system-keychain" }` only. `/usage` and `/help` expose no
  account identifier, so nothing else is persisted and account mismatch cannot be verified.
- `QgridFrame.registerAntigravity()` is the only write path. It runs `agy --version` plus the host
  settings gate (below), then the read-only `/usage` probe (proves the host is signed in), refuses
  while a stray active `antigravity/*` row exists, then upserts the fixed row. A second call
  reconnects the same row and clears `reauth_required`.
- The generic token APIs enforce the same invariant: `addToken` rejects `provider = antigravity`
  (400, points at `registerAntigravity`), and `updateToken` on the row rejects a rename.
- `active`, `quota_threshold`, `reauth_required`, and `ord` keep their normal meaning. `weight`
  stays at the database default and has no routing meaning. The dashboard hides the name editor
  and weight control for this row.
- The dispatcher fails closed on invariant violations: more than one active antigravity row, or an
  active row whose name is not `antigravity/local`, empties the registration and records
  `invalidReason`; requests fail with `antigravity registration is invalid: ...` until reconcile
  sees a valid set again. A missing row and an inactive row are the same state for the dispatcher:
  requests fail with one `No active antigravity/local registration` message. Cold start loads
  active rows; with none, startup runs only the CLI/settings check and skips the `/usage` sign-in
  probe.
- `QgridFrame.antigravityStatus()` feeds the dashboard card with exactly what it reads: `cli` (live
  version with `settingsWarnings`, or the missing/outdated/unsafe-settings result), `quota` (sign-in
  state and the most-used window), and `invalidReason`, all from 60-second caches. Row state comes
  from the token list. It carries no host paths. `registerAntigravity()` returns `{ reconnected }`.
- Token targeting resolves `antigravity/local` like any other token name; another `antigravity/...`
  name has no active row and fails with `Active token not found`.
- Token subscriber: active INSERT/UPDATE replaces the registration (`onTokenUpserted`; a
  non-canonical name fails closed instead), an inactive UPDATE or a DELETE clears it
  (`onTokenRemoved`), reconcile replaces from active rows. Antigravity rows never trigger the
  Anthropic keepalive reschedule.
- A proven sign-in failure (auth marker during the probe or a request) records
  `reauth_required = true` through the shared auth-death path. The next reconcile deactivates rows
  with `reauth_required` (as for every provider). Reconnect clears the flag and, for a row
  deactivated that way, turns it active again; a manually deactivated row stays inactive.

## Process Model And Isolation

Every request spawns a fresh `agy` process; there is no worker pool, no `--continue`,
`--conversation`, or `--input-format stream-json` session reuse. Full caller history is replayed.

Measured facts that shaped the design:

- `--agent` accepts only a name, never a path. On 1.1.23 only the global directory
  `~/.gemini/config/agents/` was searched in `-p` mode. Since 1.2.11 headless runs also find workspace
  `.agents/agents/<name>/agent.md` (changelog; re-measured on 1.5.22, 2026-12-02), so qgrid writes one
  agent per request under the isolated cwd (`/tmp/qgrid-antigravity/.agents/agents/`) and never
  touches the operator's HOME. Files are removed on every exit path; `sweepStaleAgentDirs` removes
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
- Host settings gate (`~/.gemini/antigravity-cli/settings.json`, read with the 60-second CLI check
  and again at registration): `useG1Credits: true` (paid AI credits after the plan quota, per the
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

Child env is exactly `PATH`, `HOME`, `TMPDIR`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`. The
last two are the non-secret transport for Linux Secret Service (the Keychain equivalent per the
official install docs); they are absent on macOS and untested live on Linux. `HOME` is required (a different `HOME` is
unauthenticated). `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, and Vertex/ADC selectors are never
inherited, so a request cannot silently leave the registered Keychain account.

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
- `threadCoord` is `{ workerId: <registration id>, threadId: conversation_id, epoch: 0 }` for shape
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
| No active row (missing or inactive) | `No active antigravity/local registration; register or activate this host's agy account in the dashboard (Tokens)` |
| `agy` missing on PATH | `agy CLI not found on PATH; install the Antigravity CLI (...)` |
| `agy` older than 1.5.8 | `agy <v> is older than the minimum supported 1.5.8; run \`agy update\`` |
| Host not signed in | `agy is not signed in on this host; run \`agy\` interactively to sign in, then reconnect antigravity/local` |
| Unsupported model (400) | `Unsupported antigravity model: ...` |
| Tool attempt | `agy attempted to call tool "run_command"; qgrid model calls must not use tools` |
| Quota gate | `All antigravity tokens exceeded quota threshold: antigravity/local (threshold N%)` |
| Wrong target name | `Active token not found: antigravity/...` |
| Effort outside the model's table (400) | `effort "max" is not supported for antigravity/gemini-4-hydrogen (supported: low, medium, high, xhigh)` |
| Unsafe host settings | `~/.gemini/antigravity-cli/settings.json is unsafe for qgrid: useG1Credits is true; ...` |
| Wrong permission mode at spawn | `agy started with permission_mode "..."; qgrid requires "request-review" (...)` |
| Invariant violation | `antigravity registration is invalid: active antigravity rows (...) break the singleton; exactly one row named antigravity/local is allowed; fix the tokens table and reconnect` |
| Generic add / edit | `antigravity is registered through registerAntigravity (host agy sign-in), not addToken` / `antigravity/local cannot be renamed` |
| Stray row at registration | `remove stray active antigravity token row(s) first: ... (only antigravity/local may exist)` |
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
that value as `sevenDay` (`windowDurationMins = 10080`); `fiveHour` is always null. The dashboard
card shows one 7d row and no plan badge, because agy exposes no plan or tier in its official output.

- Cache: 60 seconds, invalidated when a generation fails with a quota-style error.
- `quota_threshold` gates generation when any Gemini window reaches `100 - remaining% >= threshold`.
  Lookup failure is fail-open; a sign-in failure from the probe is fail-closed because generation
  would fail anyway. CLI problems never reach the probe: the CLI check runs first and fails closed.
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
- Account metadata → none available; credentials hold the discriminator only.

## Known Limits

- Single host per shared database: the row points at whichever host runs the process. Do not run
  two qgrid instances against one database expecting Antigravity to work on both.
- Operator `hooks.json` still loads; qgrid cannot disable hooks from the CLI surface.
- Operator `permissions.allow` rules in `~/.gemini/antigravity-cli/settings.json` apply; qgrid
  surfaces them as a status warning rather than blocking. The model only sees `finish`, the prompt
  is sent only under `request-review`, and any tool step aborts the request. Whether the executor
  would run a tool the model names outside its list is unmeasured.
- Linux Secret Service transport is forwarded but not smoke-tested on a Linux host.
- Minimum version is 1.5.8 because qgrid passes the session `--settings` flag on every spawn: the
  flag is absent from 1.2.3's `--help` and first appears in the agy changelog at 1.5.8. Workspace
  agents in headless runs need 1.2.11 and `excludeDefaultComponents` 1.2.1. Verified on 1.5.22.
  The default Agent Mode became Auto in 1.5.7, including `-p` runs; the session `--settings` keeps
  `toolPermission` at `request-review`, and the init gate still rejects any other permission mode.
- Provider policy: the Antigravity terms (as read on 2026-12-01) allow headless `agy` and calling it from
  another harness, but prohibit using the harness as a raw model proxy and pooling one entitlement
  across users. A shared qgrid deployment is such a proxy; the operator accepts that risk. See
  `decision-rationale.md`.
- The September fixtures were captured on 1.1.23–1.1.26. `agy` updates itself without
  operator action, so the version qgrid runs against can drift; upstream contract drift shows up as
  fixture-test failures and `agy session closed without result` errors, not as silent behavior changes.
