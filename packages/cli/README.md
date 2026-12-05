# @fellowframework/cli

The `fellow` command of [Fellow Framework](https://fellow.run): application templates, vertical-slice generators,
`fellow check`, migrations, project intelligence, task plans, evidence reports and an MCP server. Every command has
`--json` output and stable exit codes, so people and coding agents use the same tool.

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
`web` (a Vue application), `saas` (web plus accounts and per-tenant module activation) and `module` (for module
authors). Every template passes `fellow check` as generated.

### How does an agent use it?
Through `--json` on every command, or through `bun fellow mcp`, an MCP server (stdio) with tools for the project
map, ranked context, docs, knowledge, checks and tests, already declared in the `.mcp.json` of new applications.
Before a project exists, https://fellow.run/mcp serves the docs over MCP ([agents guide](https://fellow.run/docs/agents)).

### What do the exit codes mean?
`0` success, `1` problems found (diagnostics, failing tests, generator conflicts), `2` invalid usage, `3`
environment not ready, `70` internal error. They are public API and never renumbered.

### What does it need?
Bun >= 1.4.4 and PostgreSQL 19 with a role that is not a superuser. Reference: https://fellow.run/docs/cli

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/cli](https://github.com/FellowFramework/fellow/tree/main/packages/cli). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.
