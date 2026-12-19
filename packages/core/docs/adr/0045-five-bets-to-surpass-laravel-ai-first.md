# ADR 0045: Five architectural bets to surpass Laravel as AI-agent-first

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Laravel (12/13) has strong developer experience and first-party AI tooling (`laravel/boost`, `laravel/mcp`, Laravel AI SDK, Horizon, Pulse, Reverb). Those tools are added around a PHP framework originally designed for humans writing controllers and Eloquent queries by hand: cross-layer contracts are not statically compiled, multi-tenancy relies on query conventions, and security guidance lives primarily in markdown rules.

Fellow is built from scratch on Bun 1.5, Nitro 3, TypeScript 7.1, and PostgreSQL 19 with forced row-level security. To decisively beat Laravel as an AI-agent-first enterprise framework, Fellow must turn its single-language, single-database, single-contract architecture into concrete capabilities that reduce tokens, eliminate edit-fail-edit loops, and enforce security deterministically.

## Decisions

1. **Virtual change sandbox (`fellow simulate` / `fellow_simulate`):** Agents can validate proposed file overlays (single file or multi-file patch JSON) in an isolated temporary directory without modifying the project tree. One compact JSON response returns Architecture Validator diagnostics (`FW-*`), approval predictions (including key-level `app.ts` diffing), optional type errors, and affected tests.
2. **Native read-only query advisor (`fellow db:explain` / `fellow_db_explain`):** Paired with `fellow dev:status`, `fellow_schema`, and `fellow_errors`, Fellow runs `EXPLAIN (FORMAT JSON)` inside a rolled-back `BEGIN READ ONLY` transaction with a Bun 1.5 `query.cancel()` timeout, warning on sequential scans with filters on `FORCE ROW LEVEL SECURITY` tables and non-`LEAKPROOF` functions that block index pushdown.
3. **Multi-tenant, audited AI SDK (`@fellowframework/core/ai`):** A zero-dependency subpath (`defineAgent`, `defineAiTool`, `createAiProvider`, `openaiCompatibleProvider`) wired directly to provider failover chains (`429`/`5xx`/timeouts), per-tenant token quotas (`fellow_quotas`), automatic secret/PII redaction (`redact()` + `redactKeys`), hash-chained audit logging (`fellow_audit_log`), permission checks, and explicit human-approval gates on destructive tools.
4. **Integrated operations control plane (`/__fellow/ops`, `fellow ops:queries`, `fellow ops:cancel`):** Extends the single-binary operations dashboard with live active PostgreSQL queries (`pg_stat_activity`), safe query cancellation (`pg_cancel_backend` scoped to the current database and refusing self PIDs), and per-tenant AI run/token summaries from `fellow_audit_log`.
5. **Honest, reproducible measurement:** Every new CLI command and MCP tool is validated through `bun run docs:cli`, `fellow docs:check`, `fellow agent:budget`, and `benchmarks/agent/run.ts --reference`. Real multi-model LLM benchmarks (with rules on/off and across harnesses) remain documented separately and are never extrapolated from reference runs.

## Consequences

- Agents make fewer wasted file edits and catch RLS, architecture, approval, and index pushdown issues before committing changes.
- Enterprise teams get tenant-budgeted, redacted, audited AI execution and live query diagnostics inside the same Bun + PostgreSQL 19 deployment with no separate Redis/Horizon/Pulse stack required.
- MCP tool count grows by two (`fellow_simulate`, `fellow_db_explain`); `fellow agent:budget` tracks upfront tool schema size to keep context overhead bounded.
