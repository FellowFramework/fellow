# Changelog

All notable changes to Fellow Framework are recorded here. From the first published pre-release on, entries are
generated from [Conventional Commits](https://www.conventionalcommits.org) by semantic-release.

## 1.0.0-alpha.1 (2026-12-03)

First pre-release of Fellow 1.0. Alpha: APIs, diagnostics and CLI output may still change before 1.0.0. See
`fellow docs versioning` for the road to 1.0.0.

### Features

- **Runtime and toolchain:** Bun and Nitro v3 only, no Vite and no Node.js process. `@fellow/build` builds the
  client with `Bun.build`, drives Nitro in-process and serves `fellow dev` with state-preserving HMR.
- **Contracts:** routes and pages declared with Zod schemas; typed client and pages map generated in
  `src/fellow.gen.ts`; JSON Schema and OpenAPI from the same contracts.
- **Application core:** sessions, CSRF, OIDC, permissions, pages over the Inertia protocol with Vue 3, cache,
  storage, notifications.
- **Data:** PostgreSQL through Bun.SQL, migrations owned by modules, row-level security per tenant.
- **Multi-tenancy:** tenant registry, audit hash chain, quotas, feature flags, retention and export.
- **Modules:** lifecycle, per-tenant activation, entitlements, signed packages, a module registry and lockfile.
- **Operations:** PostgreSQL queue, outbox events, durable workflows, cron, Server-Sent Events, OpenTelemetry,
  backups.
- **Agent-first CLI:** `fellow` with JSON output and stable diagnostic ids, `fellow check`, generators, task plans,
  evidence reports, approvals, an MCP server and skills.
- **Distribution:** `web`, `saas` and `module` templates, upgrade codemods, an experimental compiled profile.

### Requirements

- Bun >= 1.4.4, PostgreSQL 16, `nitro@3.0.261103-rc` (pinned).
