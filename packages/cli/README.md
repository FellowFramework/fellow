# @fellowframework/cli

The `fellow` command of [Fellow Framework](https://fellow.run): Stack Advisor (`fellow stack`), six application
templates, vertical-slice generators, `fellow check` (native `bun check` + TypeScript 7.1 `contentMappers` +
`--tests --affected`), migrations, live dev telemetry (`fellow dev:status`), read-only PostgreSQL 19 schema/RLS
introspection (`fellow schema`), 11-language + 1-hop AST `fellow context`, task plans, Evidence Reports and a
compact-JSON stdio MCP server (19 tools). Every command has `--json` output and stable exit codes, so people and coding
agents use the same tool.

```bash
bunx @fellowframework/cli new my-app --template saas
cd my-app && bun install && cp .env.example .env
bun fellow migrate && bun fellow dev
```

```bash
bun fellow make:resource records.document --fields title:string,status:string --dry-run
bun fellow check --tests --json
```

## FAQ

### Which templates are there?
Six: `web` (Vue 3 Inertia v3), `saas` (multi-tenant Vue 3 plus `accounts` and per-tenant module activation), `react`
(React 19.3 Inertia v3 with `@fellowframework/react`), `astro` (Astro site with `@fellowframework/astro`), `api`
(headless typed API) and `module` (for module authors). Use `bunx @fellowframework/cli stack` to choose one interactively
or via `--json`. Every server template passes `fellow check` as generated.

### How does an agent use it?
Through `--json` on every command, or through `bun fellow mcp`, a compact-JSON stdio MCP server with 19 tools (project
map, Stack Advisor, 11-language + 1-hop AST ranked context, live dev errors via `fellow_dev_status`, read-only
PostgreSQL 19 schema/RLS via `fellow_schema`, docs, knowledge, checks and affected tests), already declared in
`.mcp.json` and referenced by lean generated instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `QWEN.md`).
Before a project exists, https://fellow.run/mcp serves the docs and Stack Advisor over Streamable HTTP
([agents guide](https://fellow.run/docs/agents)).

### What do the exit codes mean?
`0` success, `1` problems found (diagnostics, failing tests, generator conflicts), `2` invalid usage, `3`
environment not ready, `70` internal error. They are public API and never renumbered.

### What does it need?
Bun >= 1.4.4, plus PostgreSQL 19 with a non-superuser role for database-backed templates (`web`, `saas`, `api`, `module`
or database-backed `react` apps). Static `astro` sites and stateless apps need no database. Reference:
https://fellow.run/docs/cli

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/cli](https://github.com/FellowFramework/fellow/tree/main/packages/cli). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
