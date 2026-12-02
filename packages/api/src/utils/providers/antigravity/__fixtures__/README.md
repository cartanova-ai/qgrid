# agy 1.1.23 / 1.1.26 fixtures

Sanitized captures from the local `agy` CLI on macOS, 2026-09-04. Most were taken on 1.1.23; the
CLI self-updated in the background to 1.1.26 during the session, and
`stream-json-input-history.ndjson` was captured on 1.1.26 (event shapes were identical). Paths
were rewritten to `/tmp/qgrid-antigravity` and one probe name was replaced. No OAuth material is
present: `agy` never prints tokens, and qgrid never stores them.

| File | Command | What it proves |
| --- | --- | --- |
| `usage.json` | `agy -p "/usage" --output-format json` | Read-only quota probe (`num_turns: 0`, zero usage), weekly buckets only, no account identity fields |
| `models.txt` | `agy models` (stdout) | `slug\tlabel` lines; Gemini base slugs have `-low/-medium/-high` variants |
| `stream-text.ndjson` | global agent (`tools: [finish]`) + `--model gemini-3.7-flash --effort low` | `init.tools` still lists 57 build tools while input tokens drop to ~2.5k; text_delta/result shape |
| `stream-json-input-history.ndjson` | `--print= --input-format stream-json` with one stdin message | One-shot stdin turn works and exits after EOF; flattened history is retained |
| `stream-schema-prompt.ndjson` | agent body carries the JSON schema contract | Clean single-turn JSON without `--json-schema` |
| `stream-tool-attempt.ndjson` | workspace agent (`tools: []`) + `--json-schema` | `tools: []` is ignored: `finish` denied three times by the permission gate, then the model attempts `run_command`; run ends `ERROR` |
| `stream-json-schema-flag-denied.ndjson` | global agent (`inheritCustomizations: false`) + `--json-schema` | `finish` never called; model attempts `send_message`/`list_dir` (denied) and ends `SUCCESS` with `structured_output: null` after 4 turns |
| `result-unknown-model.json` | `--model no-such-model` | `status: ERROR` before any turn, catalog listed by label |
| `result-invalid-effort.json` | `--effort xhigh` | CLI vocabulary is `low, medium, high` |
| `result-effort-conflict.json` | `--model gemini-3.7-flash-low --effort high` | Suffix slug and `--effort` conflict; qgrid sends base slug + `--effort` |
