# @fellowframework/cli

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Jump into the pre-release today, build alongside your AI agents, and help shape the final 1.0.0 contracts — see the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md).

The `fellow` command of [Fellow Framework](https://fellow.run): Stack Advisor (`fellow stack`), five application
templates (`--template`) with `--frontend vue|react`, vertical-slice generators, `fellow check` (native `bun check` +
TypeScript 7.1 `contentMappers` + `--tests --affected`), migrations, live dev telemetry (`fellow dev:status`),
read-only PostgreSQL 19 schema/RLS introspection (`fellow schema`), 11-language + 1-hop AST `fellow context`, task
plans, Evidence Reports and a compact-JSON stdio MCP server (24 tools). Every command has `--json` output and stable
exit codes, so people and coding agents use the same tool.

```bash
bunx @fellowframework/cli@latest new my-app --template saas
cd my-app && bun install && cp .env.example .env
docker compose up -d --wait                            # PostgreSQL 19 on this computer, or point .env to yours
bun fellow migrate && bun fellow dev
```

```bash
bun fellow make:resource records.document --fields title:string,status:string --dry-run
bun fellow check --tests --json
```

## FAQ

### Which templates are there?
Five canonical templates (`--template`): `web` (Inertia v3 web app), `saas` (multi-tenant app plus `accounts` and
per-tenant module activation), `astro` (Astro site with `@fellowframework/astro`), `api` (headless typed API with
OpenAPI 3.2.1) and `module` (for module authors). Pass `--frontend vue` (default) or `--frontend react` to choose the
Inertia front end for `web`, `saas` and `module` (`--template vue` and `--template react` also work as shorthands for
`--template web --frontend vue|react`). Use `bunx @fellowframework/cli@latest stack` to choose a stack interactively or via
`--json`. Every server template passes `fellow check` as generated.

### How does an agent use it?
Through `--json` on every command, or through `bun fellow mcp`, a compact-JSON stdio MCP server with 24 tools (project
map, Stack Advisor, 11-language + 1-hop AST ranked context, live dev errors via `fellow_dev_status`, read-only
PostgreSQL 19 schema/RLS via `fellow_schema`, `.agents/` & `.claude/` checks via `fellow_agent_check`, docs, knowledge,
checks and affected tests), already declared in `.mcp.json` and referenced by lean generated instruction files
(`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `QWEN.md`). Before a project exists, https://fellow.run/mcp serves the docs and
Stack Advisor over Streamable HTTP ([agents guide](https://fellow.run/docs/agents)).

### What do the exit codes mean?
`0` success, `1` problems found (diagnostics, failing tests, generator conflicts), `2` invalid usage, `3`
environment not ready, `70` internal error. They are public API and never renumbered.

### What does it need?
Bun >= 1.5, plus PostgreSQL 19 with a non-superuser role for database-backed templates (`web`, `saas`, `api` and
`module`, with Vue or React). Static `astro` sites and stateless apps need no database. Reference:
https://fellow.run/docs/cli

## Version and source

**Fellow Framework 1.0.0 Stable launches on March 13, 2027!** Currently in beta (`1.0.0-beta.N`) on the road
through beta and release candidates — APIs may still evolve before 1.0.0. All `@fellowframework/*` packages share one
version, tracked in the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md) and
[CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/cli](https://github.com/FellowFramework/fellow/tree/main/packages/cli). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
