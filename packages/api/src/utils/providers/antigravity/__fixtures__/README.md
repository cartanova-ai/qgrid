# agy 1.1.23 / 1.1.26 fixtures

Sanitized captures from the local `agy` CLI on macOS, 2026-09-04. Most were taken on 1.1.23; the
CLI self-updated in the background to 1.1.26 during the session (event shapes were identical). Paths
were rewritten to `/tmp/qgrid-antigravity` and one probe name was replaced. No OAuth material is
present: `agy` never prints tokens, and qgrid never stores them.

| File | Command | What it proves |
| --- | --- | --- |
| `usage.json` | `agy -p "/usage" --output-format json` | Read-only quota probe (`num_turns: 0`, zero usage), weekly buckets only, no account identity fields |
| `usage-5h.json` | same, agy 1.5.27 on a Pro account, 2026-12-09 | Gemini `weekly` and `5h` buckets side by side; an unused bucket omits `reset_time` |
| `result-unknown-model.json` | `--model no-such-model` | `status: ERROR` before any turn, catalog listed by label |

The `-p --output-format stream-json` captures from the September runtime were removed when generation
moved to the resident `agy acp` runtime (2026-12-03); the ACP protocol is covered by `agy-acp.test.ts`.
