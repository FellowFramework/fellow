# @fellowframework/cli

The `fellow` command of [Fellow Framework](https://fellow.run): application templates, vertical-slice generators,
`fellow check`, migrations, project intelligence, task plans, evidence reports and an MCP server. Every command has
`--json` output and stable exit codes.

```bash
bunx @fellowframework/cli new my-app --template saas
cd my-app && bun install && cp .env.example .env
bun fellow migrate && bun fellow dev
```

Requires Bun >= 1.4.4 and PostgreSQL 16. Documentation: https://fellow.run/docs/cli

Pre-release: APIs may change before 1.0.0. MIT.
