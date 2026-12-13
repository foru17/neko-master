# AGENTS.md

Keep repo guidance here. `CLAUDE.md` imports this file and records the UI baseline. Copilot and any future Cursor rules must defer to this file.

## Scope and Priorities

Follow this file for repo workflows and conventions unless the user instructs otherwise. Keep changes minimal and consistent with existing code. Only rename or move files when required.

## Skills (task-specific workflow guides)

Reusable process checklists live in `.claude/skills/*/SKILL.md` (plain Markdown — usable by any tool; Claude Code loads them automatically). Consult the matching one BEFORE starting these task types:

| Skill | When to use |
|---|---|
| [`verify-changes`](./.claude/skills/verify-changes/SKILL.md) | After any edit — minimal check set per touched area |
| [`add-stats-dimension`](./.claude/skills/add-stats-dimension/SKILL.md) | Any schema / stats-table / write-path change (several registries must change together) |
| [`release`](./.claude/skills/release/SKILL.md) | Version bumps, CHANGELOG, tagging, CI verification |
| [`ui-conventions`](./.claude/skills/ui-conventions/SKILL.md) | Any UI change — i18n, dark mode, three-state views |
| [`db-conventions`](./.claude/skills/db-conventions/SKILL.md) | Queries, repositories, ClickHouse topology, debugging data drift |
| [`agent-probe-dev`](./.claude/skills/agent-probe-dev/SKILL.md) | Anything under `apps/agent` (Go probe) |

## Key Contracts (violating these has caused real regressions)

1. **Rule naming**: multi-hop chains aggregate under the top-level policy group (last chain hop); only `buildRuleName` implements this. The web flow graph and gateway-rule matching key on it (regressed in v1.3.9 — see `docs/dev/deep-review-2026-07.md`).
2. **One traffic write path**: `batchUpdateTrafficStats`, one atomic outer transaction. Never add a parallel write implementation.
3. **Schema changes are multi-registry**: schema.ts + migration + retention + `deleteBackendData` + ClickHouse writer/reader parity + shared types (checklist: `add-stats-dimension` skill).
4. **CSV column dedup** uses the delimiter-aware `INSTR(','||col||',', ','||@v||',')` pattern — never bare `INSTR`.
5. **i18n + dark mode**: every user-facing string in both `messages/{zh,en}.json` (community locales such as `ru.json` are best-effort; missing keys fall back to English in `i18n/request.ts`); every light-palette Tailwind class has a `dark:` counterpart; inline SVG/chart colors switch on `resolvedTheme`.
6. **Agent protocol**: payload changes bump `AgentProtocolVersion` (Go) and the collector's minimum in the same commit.

## Code Style Guidelines

### General TypeScript Rules

- Prefer explicit types on exported APIs and `import type` for type-only imports.
- Keep strict-null and unknown-safe patterns; narrow with guards.
- Avoid `any`; if unavoidable, keep scope tiny and document briefly.
- Prefix intentionally unused variables/parameters with `_` (e.g., `_unused`).
- Prefer small pure functions for transformations and parsing logic.

### Imports and Module Boundaries

- Keep import groups logically ordered:
  1) platform/native modules,
  2) third-party packages,
  3) workspace/internal modules.
- Use relative imports with `.js` extension in ESM NodeNext packages (`collector`, `shared`).
- In web app code, prefer alias imports via `@/*` for internal modules.
- Do not create cross-app deep imports; use `@neko-master/shared` for shared contracts.

### Formatting and Layout

- Match local file style instead of forcing global formatting changes.
- Existing style is **not uniform**, even within a single package:
  - `apps/web`: double quotes and semicolons.
  - `apps/collector`: mixed — some files use single quotes, others use double quotes. Always follow the style of the file you are editing.
  - `packages/shared`: single quotes and semicolons.
- Preserve existing whitespace and line-wrap style in touched files.

### Naming Conventions

- Filenames: kebab-case (e.g., `auth.service.ts`, `use-gateway.ts`).
- React components: PascalCase exports; file names remain kebab-case.
- React hooks: `useXxx` naming.
- Types/interfaces/enums: PascalCase.
- Variables/functions: camelCase.
- Environment variables/constants: UPPER_SNAKE_CASE.
- Database-origin fields may use snake_case (`is_active`, `created_at`); preserve API contracts.

### Error Handling and Logging

- In `catch`, use `error: unknown`, then narrow via `instanceof Error`.
- Return structured API errors for HTTP handlers (e.g., `{ error: string }`) with proper status codes.
- Add contextual logs for operational failures (network, DB, background jobs).
- Use timeouts for external network calls where appropriate (`AbortSignal.timeout(...)`).
- Prefer resilient flows (`Promise.allSettled`) when partial results are acceptable.

### Backend (collector) Patterns

- Keep business logic in services; route/controller handlers should stay thin.
- Reuse repository/base-repository helpers for DB query logic.
- Maintain backend isolation by `backendId` in data paths and caches.
- For auth/security behavior, preserve cookie/token compatibility paths.
- **Fastify plugin pattern**: controllers export a `FastifyPluginAsync` function, registered in `app.ts` via `app.register(controller, { prefix: '/api/xxx' })`. Services are injected onto the Fastify instance through `declare module 'fastify'` augmentation and accessed as `fastify.xxxService`.

### Shared Package Patterns

- `packages/shared` should stay framework-agnostic and side-effect free.
- Keep shared types backward compatible when possible.
- Export shared helpers from `packages/shared/src/index.ts` intentionally.
