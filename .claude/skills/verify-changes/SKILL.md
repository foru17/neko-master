---
name: verify-changes
description: Verify a code change in this repo before committing or opening a PR. Use after editing collector (backend), web (frontend), shared package, or the Go agent — picks the minimal sufficient check set per touched area.
---

# Verify Changes

Run `pnpm check` from the repo root for the full local gate. It builds shared types before checking consumers. During iteration, use the smallest set below that covers what you touched.

## By touched area

### apps/collector (backend)

```bash
pnpm --filter @neko-master/collector exec tsc --noEmit
pnpm --filter @neko-master/collector test
```

For a targeted run, filter by file and optionally by test name:

```bash
pnpm --filter @neko-master/collector exec vitest run src/modules/auth/auth.service.test.ts -t "should accept valid mixed tokens"
```

Run `pnpm --filter @neko-master/collector lint`. ESLint warns on `console.log` in collector source. Use `console.info/warn/error`.

### apps/web (frontend)

```bash
pnpm --filter @neko-master/web exec tsc --noEmit
pnpm --filter @neko-master/web lint
```

For production-impacting changes (new routes, error boundaries, next.config, i18n files) also run the full build — it catches what tsc alone misses:

```bash
pnpm --filter @neko-master/web build
```

### packages/shared

Run `pnpm check` to rebuild shared types and verify both apps compile.

### apps/agent (Go probe)

```bash
cd apps/agent
go vet ./... && go build ./... && go test ./...
sh -n nekoagent && sh -n install.sh
```

## Checklist before commit

- [ ] Checks above pass for every touched area
- [ ] New behavior has a test (collector uses Vitest; see `src/__tests__/helpers.ts` for `createTestDatabase()` / `createTestBackend()`)
- [ ] UI changes: both locales translated and dark mode checked (see the `ui-conventions` skill)
- [ ] DB writes/schema touched: run the `add-stats-dimension` / `db-conventions` checklists

Note: `.husky/pre-push` runs collector `tsc --noEmit` + web `build` when pushing to `main` — running them yourself first avoids a slow failed push.
