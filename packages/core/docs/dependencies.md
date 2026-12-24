# Dependencies

Fellow keeps its runtime dependencies few and replaceable. Every direct dependency is listed here with the
reason it exists, its license, how it is updated and how Fellow would leave it.

| Dependency | Package | Why | License | Exit path |
|---|---|---|---|---|
| Bun (`>= 1.5`) | runtime | Runtime, PostgreSQL, Redis protocol (Redis, Valkey, KiviDB) and S3 clients, test runner, bundler, compiler | MIT | Node.js + `postgres`/`ioredis` adapters behind `db.ts`, `cache.ts`, `storage.ts` |
| PostgreSQL `19` (+ optional `pgvector` `0.8+`) | database (`postgres:19-alpine` / `pgvector/pgvector:pg19`) | Primary relational store, forced Row-Level Security, transactional queues/workflows, and tenant-isolated vector search (`pgvector`) | PostgreSQL | Standard SQL migrations and `Bun.SQL` queries |
| Nitro 3 (`3.0.26122300`) | `@fellowframework/core` (peer) | HTTP server, routing build, deployment presets | MIT | The pipeline (`runPipeline`) works on `Request`/`Response`; any server that speaks `Request`/`Response` |
| `@fellowframework/build` (Bun.build, `@vue/compiler-sfc`, `nitro/builder`) | application (dev) | Vue 3 SFC & React 19 `.tsx` client build, SSR server bundling, dev module server with HMR & telemetry, Nitro 3 build, all inside Bun ([ADR 0017](adr/0017-bun-nitro-without-vite.md), [ADR 0024](adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md)) | MIT | Any bundler that emits ES modules; the pages map and shell are plain files |
| Vue 3 | `@fellowframework/vue` (peer) | Vue 3 page components & SSR | MIT | Pages are a protocol (Inertia); another adapter can render them |
| `@inertiajs/vue3` | `@fellowframework/vue` (peer) | Client & SSR side of the Inertia v3 page protocol for Vue | MIT | The protocol is small and documented; a local client |
| React 19 (`react`, `react-dom`) | `@fellowframework/react` (peer) | React 19 page components & SSR | MIT | Pages are a protocol (Inertia); another adapter can render them |
| `@inertiajs/react` | `@fellowframework/react` (peer) | Client & SSR side of the Inertia v3 page protocol for React | MIT | The protocol is small and documented; a local client |
| Zod 4 | `@fellowframework/core` | Default contract library: validation (compiled with `z.compile` on the server), JSON Schema | MIT | Already replaceable per route: contracts accept any Standard Schema (ArkType, Valibot), [ADR 0019](adr/0019-standard-schema-compiled-zod.md) |
| jose | `@fellowframework/core` | JWT/JWS for tokens | MIT | WebCrypto directly |
| nodemailer | `@fellowframework/core` | SMTP mail channel | MIT-0 | The mailer is an interface; HTTP mail APIs |
| openid-client | `@fellowframework/core` | OIDC sign-in | MIT | Any certified OIDC client behind `oidc.ts` |
| `@opentelemetry/api` | `@fellowframework/core` | Neutral tracing/metrics API (no-op without an SDK) | Apache-2.0 | Removing it disables telemetry only |
| `@modelcontextprotocol/server` (official SDK v2) | `@fellowframework/cli`, `@fellowframework/ask` (`/mcp` entry only) | MCP server for agents (`fellow mcp`) and the MCP endpoint `createMcpEndpoint` | Apache-2.0 | The tools are CLI commands; another MCP implementation |
| TypeScript 7.1+ (`^7.1.2`) | development, in the application | Type intelligence for agents (`fellow inspect`, `fellow_types`, through `typescript/async`) and the types `bun check` reads. `fellow check` runs `bun check` (with `--runExternalCode` for `contentMappers`); `FELLOW_TYPECHECKER=tsc` runs the application's `tsc --noEmit` instead | Apache-2.0 | `bun check` alone: the checks stay, `inspect` and `fellow_types` go |

Optional, installed by the application only when used: the OpenTelemetry SDK and exporters (`fellow docs operations`).

## Policy

- **Adding** a runtime dependency needs an ADR: the problem, alternatives (including writing it), license,
  maintenance health and exit path. Licenses must be permissive (MIT, BSD, ISC, Apache-2.0, MIT-0).
- **Updating:** patch and minor updates are taken in Fellow patch releases after the full test suite; majors are
  evaluated in a Fellow minor release and noted in `fellow docs upgrading`. Ranges are caret ranges; the
  repository lockfile pins what was tested.
- **Security:** advisories for any dependency trigger a patch release.
- **Nitro:** stable since `3.0.26122300`, versioned by date, with its Bun builder still experimental. Fellow pins the exact
  version it was tested with and isolates it behind `@fellowframework/core/nitro`, so a breaking change touches one file.
  `fellow upgrade` moves an application to that version, and `fellow doctor` warns when another one is installed.
