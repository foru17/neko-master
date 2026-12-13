---
name: db-conventions
description: Data-layer invariants for the collector — SQLite patterns, transactions, time keys, backendId isolation, ClickHouse read/write topology. Use when writing queries, touching repositories, or debugging data drift.
---

# Data Layer Conventions (apps/collector)

## Invariants (breaking any of these has bitten us before)

Follow [Key Contracts](../../../AGENTS.md#key-contracts-violating-these-has-caused-real-regressions) and the [stats checklist](../add-stats-dimension/SKILL.md) for writes, rule names, CSV deduplication, UTC keys, retention and backend deletion. Scope every stats table, query and cache key by backend.

- Keep table groups in the outer transaction. Nested transactions are savepoints. Independent commits double-count on retry after a partial flush.
- Use rule type and payload only when there is no group hop (e.g. DIRECT/REJECT). Bare CSV substring checks silently drop distinct values such as `a.com` inside `aa.com`.
- Use `resolveFactTable` for range routing. Even short ranges need hourly data if minute rows have expired.

## SQLite usage

- better-sqlite3, synchronous — long scans and big transactions block the event loop shared with WS ingest. Cap query result sets (`LIMIT`), use `Map` merges instead of nested `findIndex`, and prefer prepared statements cached on the instance for hot paths.
- WAL mode with tuned pragmas is set in `modules/db/db.ts` `init()` (env-tunable: `SQLITE_CACHE_MB`, `SQLITE_WAL_AUTOCHECKPOINT_PAGES`, `SQLITE_BUSY_TIMEOUT_MS`).
- Migrations are ad-hoc in `init()` — idempotent (`IF NOT EXISTS` / try-catch ALTER / app_config flags for one-time data migrations, see `database/rule-name-cleanup.ts` as the reference pattern).

## ClickHouse topology

Read/write behavior is controlled by env flags — keep them coherent:

| Flag | Meaning |
|---|---|
| `CH_WRITE_ENABLED` | Write traffic batches to ClickHouse |
| `STATS_QUERY_SOURCE` | `sqlite` (default) / `clickhouse` / `auto` — read routing |
| `CH_ONLY_MODE=1` | Skip SQLite stats writes entirely (requires healthy CH writer) |
| `CH_STRICT_STATS=1` | Fail instead of silently falling back to SQLite reads |

Guard rails already enforced in code (`modules/stats/stats-write-mode.ts`): reduced SQLite writes require reads to actually prefer ClickHouse — don't bypass `shouldReduceSqliteWrites`/`shouldSkipSqliteStatsWrites` with ad-hoc env checks. When adding a range query, implement BOTH the SQLite repository method and the `clickhouse.reader.ts` counterpart with identical semantics, and route via a `*WithRouting` method in `stats.service.ts`.

## Partial-failure contract

`BatchBuffer.flush` returns per-group outcomes (`detailOk`/`aggOk`); the realtime store is only cleared for the groups that durably persisted. When touching flush/clear logic, preserve this contract — it is the data-loss protection added in v1.3.9.
