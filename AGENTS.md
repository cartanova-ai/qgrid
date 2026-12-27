# Repository Toolchain

- The root `mise.toml` resolves automatically from every repository subdirectory.
- Set up tools with `mise install --locked node npm:pnpm`.
- Run project tasks with `mise run <task>`.
- Run raw or package-local `node`, `npm`, `npx`, or `pnpm` commands with `mise exec -- <command>`.
- Never invoke the host Node.js toolchain directly. Commands intentionally run inside publication containers, if any, are exempt.

# Release Versioning

- Effective 2026-12-03 (3.0.0, Antigravity multi-account and resident ACP runtime): keep the major version fixed at 3 unless the user explicitly changes this policy.
- Bump the minor version when clients need to upgrade `@cartanova/qgrid-ai-sdk` to receive the change; reset patch to zero.
- Use a patch bump for every other release, including server, routing, dashboard, or operational fixes that do not require a client SDK upgrade.
- Follow this project policy rather than inferring the bump from conventional-commit type or generic SemVer rules.

# T3 orchestration in qgrid

Project-specific mapping for the global `t3-orchestration` skill when running a T3 Code control session in this repository.

## Worktrees and parallelism

- Launch code-writing worktree task sessions from the control checkout's current branch/commit (`startFromOrigin: false`), unless explicitly targeting a stacked or PR branch.
- Never run parallel code-writing task sessions on overlapping files, Sonamu generated artifacts (`packages/api/src/application/sonamu.generated.*`, `packages/web/src/services/**`, `packages/api/sonamu.lock`), migrations, or synced skill directories (`packages/cli/skills/qgrid` and `.agents/skills/qgrid`). Sequence dependent units by merging the prerequisite first.

## Control-only steps

Keep these operations in the control session (never delegate them to task sessions):

- Sonamu migration generation and execution (`mise exec -- pnpm --dir packages/api sonamu migrate generate`, applying migrations) and shared DB state changes.
- Live token or account mutations against shared databases.
- Release version bumps (`# Release Versioning`), `mise run publish:packages`, and Docker image builds or pushes.
- Pushing `main` or remote branches, and opening GitHub PRs (only when explicitly requested by the user).
- Final integration into local `main` with combined `mise run check` and `mise run test`.
- Linear issue updates/closure and settling or clearing finished task sessions.

## Cross-provider review triggers

Cross-provider review is not automatic for small, bounded fixes. Require a fresh cross-provider review task session (in addition to user or plan requests) for:

- Provider runtime or wire-contract changes (`packages/api/src/utils/providers/**`, `packages/api/src/application/qgrid/conv-routing.ts`, `packages/api/src/application/qgrid/qgrid.dispatcher.ts`).
- Public `@cartanova/qgrid-ai-sdk` contract changes (`packages/ai-sdk/src/**`).
- OAuth, credential, or account/runtime isolation changes.
- Sonamu entity or migration changes.

## Project rules

Copy this block verbatim into every task-session brief:

- The root `mise.toml` resolves automatically from every repository subdirectory. Run project tasks with `mise run <task>` and raw or package-local `node`, `npm`, `npx`, or `pnpm` commands with `mise exec -- <command>`. Never invoke the host Node.js or pnpm toolchain directly.
- Before changing code, read `.agents/skills/qgrid/SKILL.md` and the relevant reference doc for the affected path.
- When updating qgrid skills or docs, edit the canonical copy under `packages/cli/skills/qgrid` and run `mise run qgrid-docs:sync` so `.agents/skills/qgrid` stays in sync.
- Prefer `getPuri()` for Sonamu model queries; inside `@transactional` methods, all participating queries must use `getPuri()`. Never hand-author migration files for Sonamu-managed schema.
- Verify changes with `mise run check` plus targeted tests or `mise run test`. Do not infer live provider behavior from mocks or from another provider's runtime.
- Write maintained model instructions (`AGENTS.md`, `CLAUDE.md`, skill files) in English.
- Write commit-message subjects in Korean with an English conventional `type(scope):` prefix, include the associated issue number when one exists, and never include a `Claude-Session` trailer or link.
- Do not touch `main`, push branches, open PRs, run `mise run publish:packages`, mutate shared DBs or live tokens, or update Linear (the control session owns all shared-state and integration steps).
