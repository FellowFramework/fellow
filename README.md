<p align="center">
  <a href="https://fellow.run">
    <img src="https://raw.githubusercontent.com/FellowFramework/.github/main/assets/fellow-banner.webp" alt="Fellow Framework: never build alone. The Explorer (cyan) and the Builder (amber), the two Fellow companions." width="100%">
  </a>
</p>

<h1 align="center">Fellow Framework</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@fellowframework/core"><img src="https://img.shields.io/npm/v/@fellowframework/core/alpha?style=flat-square&color=01B9E0&label=%40fellowframework%2Fcore" alt="npm version"></a>
  <a href="https://github.com/FellowFramework/fellow/releases"><img src="https://img.shields.io/github/v/release/FellowFramework/fellow?include_prereleases&style=flat-square&color=FEA800" alt="Latest release"></a>
  <a href="https://github.com/FellowFramework/fellow/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/FellowFramework/fellow/release.yml?style=flat-square&label=checks&color=00A3D7" alt="Checks"></a>
  <a href="https://fellow.run/docs"><img src="https://img.shields.io/badge/docs-fellow.run-FE682D?style=flat-square" alt="Documentation"></a>
  <a href="https://fellow.run/llms.txt"><img src="https://img.shields.io/badge/for%20agents-llms.txt-101827?style=flat-square" alt="llms.txt"></a>
  <img src="https://img.shields.io/badge/runtime-Bun-101827?style=flat-square&logo=bun&logoColor=F5F7FA" alt="Bun">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748B?style=flat-square" alt="MIT license"></a>
</p>

**Fellow is an AI-first, open-source TypeScript framework for modular, secure, multi-tenant applications. It runs on Bun, Nitro 3 and PostgreSQL, with Vue 3, Astro or React on the front end, and it is built so that coding agents and people can work on the same codebase safely.**

Every command speaks JSON with stable exit codes, every change carries evidence, and the risky ones wait for a person.

```bash
bunx @fellowframework/cli new my-app --template saas
```

- Website: https://fellow.run
- Documentation: https://fellow.run/docs (the same pages ship inside the package: `fellow docs`)
- For agents: https://fellow.run/llms.txt and https://fellow.run/llms-full.txt, or `fellow mcp` in a project
- Packages: [`@fellowframework/*` on npm](https://www.npmjs.com/org/fellowframework)
- Changes: [CHANGELOG](CHANGELOG.md)

Version **1.0.0-alpha.13**, a pre-release. The public launch will be 1.0.0, after validation and once stable Nitro 3 and Bun releases are out ([versioning strategy](packages/core/docs/adr/0013-versioning-strategy.md)). What does not exist yet is listed under [Status](#status).

## What is Fellow Framework?

Fellow turns Nitro and Bun into a development platform. You declare what the application does as contracts (routes, pages, entities, modules), and the framework enforces the rest: authentication, permissions, tenant isolation, validation of inputs and outputs.

It is called AI-first because the same contracts are readable by machines. An agent can ask the project what exists (`fellow intel`), find the right context (`fellow context`), plan a change, run the checks, and hand a person an Evidence Report of what was done. Destructive steps need a human approval bound to the exact content.

| Question | Answer |
|---|---|
| What is it for? | Business applications with several customers (tenants) in one database, built from modules |
| What does it run on? | [Bun](https://bun.sh) only (no Node.js), [Nitro 3](https://nitro.build), PostgreSQL through Bun.SQL |
| Which front ends? | Vue 3 pages over Inertia ([guide](https://fellow.run/docs/vue)), Astro sites ([guide](https://fellow.run/docs/astro)), any other as an API client ([React](https://fellow.run/docs/react)) |
| How do agents use it? | A CLI with `--json` on every command, an MCP server in each project (`.mcp.json`), a public docs MCP server at https://fellow.run/mcp, versioned docs and skills ([guide](https://fellow.run/docs/agents)) |
| How are tenants kept apart? | Explicit scoping in queries plus row-level security forced in PostgreSQL ([guide](https://fellow.run/docs/tenancy)) |
| Is it production ready? | Not yet: it is an alpha. APIs may change before 1.0.0 |
| License | MIT |

## Packages

| Package | What it is |
|---|---|
| [`@fellowframework/core`](https://www.npmjs.com/package/@fellowframework/core) | Contracts, request pipeline, tenant context, auth, database, migrations, validator, and the documentation |
| [`@fellowframework/cli`](https://www.npmjs.com/package/@fellowframework/cli) | The `fellow` command: generators, checks, migrations, MCP server |
| [`@fellowframework/build`](https://www.npmjs.com/package/@fellowframework/build) | Client build, dev server with HMR and Nitro build, all on Bun |
| [`@fellowframework/vue`](https://www.npmjs.com/package/@fellowframework/vue) | Vue 3 pages, typed client, forms and queries |
| [`@fellowframework/astro`](https://www.npmjs.com/package/@fellowframework/astro) | Astro integration; [fellow.run](https://github.com/FellowFramework/fellow.run) is the reference example |
| [`@fellowframework/ask`](https://www.npmjs.com/package/@fellowframework/ask) | `<fellow-ask>`: questions answered on the user's device from the application's own docs and contracts ([guide](https://fellow.run/docs/knowledge)) |

## What works today

- **Schemas your way**: contracts are Zod by default, compiled on the server (a route about 33% faster) and the language coding agents know best; they also accept any Standard Schema, such as ArkType or Valibot ([ADR 0019](packages/core/docs/adr/0019-standard-schema-compiled-zod.md)).
- **Contract routes** (`defineRoute`): authentication, permission, tenant, input and output validation enforced by the pipeline. Nitro still does the routing.
- **Two-layer multi-tenant isolation**: explicit scoping in queries and row-level security forced in PostgreSQL. The tenant comes only from the verified identity.
- **Bun.SQL** with parameterized SQL, transactions and context propagation (tenant and transaction) through `AsyncLocalStorage`.
- **Per-module migrations**: dependency order, checksums (immutable once applied), destructive migrations blocked without approval.
- **Architecture Validator**: 53 rules with stable ids, file, line and a suggested fix, including agent-first code shape rules (`fellow docs principles`).
- **Project Intelligence** and **OpenAPI 3.1** generated from the code, with no second source of truth.
- **CLI for people and agents**: `--json` on every command, stable exit codes, `--dry-run`, idempotent generators that show the plan before writing.
- **Vertical-slice generators**: `make:resource` creates the entity, a migration with RLS, service, routes, permissions and tests (including negative authorization and cross-tenant tests).
- **Vue 3 front end without Vite**: `Bun.build` for the client, Nitro v3 for the server, state-preserving HMR, all in one Bun process, without Nuxt ([ADR 0017](packages/core/docs/adr/0017-bun-nitro-without-vite.md)).
- **Module platform**: lifecycle, per-tenant activation, entitlements and signed packages (`fellow docs modules`).
- **Multi-tenant platform**: tenant registry, immutable and verifiable audit log, quotas, feature flags, retention and export (`fellow docs tenancy`).
- **Operations**: queues, durable events, workflows, cron, SSE, health, OpenTelemetry, `fellow diagnose` and backups (`fellow docs operations`).
- **Ecosystem**: `web`/`saas`/`astro`/`react`/`api`/`module` templates, Stack Advisor (`fellow stack`), assistant-aware instruction files (`CLAUDE.md`, `QWEN.md`, `AGENTS.md`, `GEMINI.md`), a module registry with signatures, local trust, lockfile and provenance, `fellow upgrade`, compiled profile (`fellow docs publishing`, `fellow docs deployment`).

## Try it

Requirements: Bun ≥ 1.4.4 and PostgreSQL 19 with a role that is **not** a superuser.

New application: `bunx @fellowframework/cli stack` (guided) or `bunx @fellowframework/cli new my-app --template saas` (see `fellow docs getting-started`).

```bash
bun install
cp .env.example .env                 # DATABASE_URL for the framework tests
bun test packages                    # core and CLI tests
```

Reference application (`examples/records`), generated entirely by the CLI:

```bash
cd examples/records
cp .env.example .env                 # DATABASE_URL and FELLOW_SECRET
bun fellow doctor
bun fellow migrate
bun fellow check --tests
bun fellow dev
```

Create a new vertical slice:

```bash
bun fellow make:module records
bun fellow make:resource records.document --fields title:string,summary:text?,status:string --dry-run
bun fellow make:resource records.document --fields title:string,summary:text?,status:string
bun fellow migrate
bun fellow check --tests
```

Create a user and sign in at http://localhost:3000/login:

```bash
bun modules/accounts/seed.ts ana@city-x.test strong-password-123 11111111-1111-4111-8111-111111111111 records.clerk
```

Call the API:

```bash
TOKEN=$(bun fellow token --tenant 11111111-1111-4111-8111-111111111111 --permission 'records.document.*' | tail -1)
curl -X POST localhost:3000/api/records/documents \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"Memo 12/2026","status":"open"}'
```

## Layout

| Path | Contents |
|---|---|
| `packages/core` | `@fellowframework/core`: contracts, pipeline, context, auth, sessions, pages, cache, storage, notifications, database, migrations, validator, intelligence |
| `packages/vue` | `@fellowframework/vue`: Inertia app, typed client, `useForm`, `useQuery`, `usePagination`, `useAuth` |
| `packages/astro` | `@fellowframework/astro`: Astro integration (docs as a content collection, routes as endpoints); https://fellow.run uses it |
| `packages/ask` | `@fellowframework/ask`: `<fellow-ask>`, questions answered on the user's device from the application's docs and contracts; search for browser agents (WebMCP) |
| `packages/core/docs` | Documentation versioned with the code, read by `fellow docs` and `fellow context` |
| `packages/cli` | `@fellowframework/cli`: the `fellow` command |
| `packages/build` | `@fellowframework/build`: client build, dev server with HMR and Nitro build, all on Bun |
| `examples/records` | Reference application |
| `packages/core/docs/adr` | Architecture decisions (shipped with the package; `fellow docs adr/0001-...`) |
| `benchmarks/agent` | Agent task benchmark (hidden acceptance tests, metrics from the CLI logs) |
| `benchmarks/profiles` | Production vs compiled profile comparison |
| `benchmarks/schemas` | Zod, compiled Zod, ArkType and Valibot, alone and through Fellow's pipeline |

## Status

| Area | Status |
|---|---|
| Foundation | Nitro 3 + Bun, Vue SFC on Bun.build without Vite or Node ([ADR 0017](packages/core/docs/adr/0017-bun-nitro-without-vite.md)), Bun.SQL + PostgreSQL, transactions and context: tested; production vs compiled benchmark ([ADR 0012](packages/core/docs/adr/0012-compiled-profile.md)); pages with a server-rendered `document` and static export (`build --preset static`). **Missing:** SSR of Vue components with hydration; a React adapter |
| Agent-first tooling | CLI, contracts, JSON and exit codes, Project Intelligence, lexical Context Engine, versioned docs, generators, validation, migrations, tests, validator, vertical slice: done |
| Application core & Vue | Done: routing, middleware, rate limiting, roles and policies, sessions with CSRF, OIDC, `accounts` module (`make:auth`), Vue pages over the Inertia protocol, generated typed client, forms and pagination, cache (memory/Redis), storage (local/S3) with upload validation, notifications (mail, in-app, SMS/WhatsApp via webhook), per-module configuration, factories |
| Agent-native engineering | Done: Task Planner (`task:new/check`), context packs with traceable origin (BM25 + pt/en synonyms), Evidence Report from verifiable facts, risk-based human approval bound to content, MCP (official SDK), versioned official skills, assisted fixes (`fix`), Test Orchestrator (`--affected`, `--failed`, categories), advanced validator, outdated-docs detection, agent benchmark with reference solutions. **Missing:** semantic search with embeddings; measurement with real agents |
| Secure multi-tenancy | Done: tenant context in HTTP, database and background-work envelopes, tenant registry (status, domain), RLS verified against the catalog (`doctor`), cross-tenant isolation suite (`make:isolation`), append-only hash-chained audit log, contextual authorization, atomic quotas, feature flags with rollout, retention, per-tenant export with approval, `safeFetch` against SSRF, secret rotation, structured logs with redaction |
| Business modules | Done: full manifest (events, navigation, requirements, update policy, retention), dependencies and graph, Lifecycle Manager (installation recorded by `migrate`, upgrade, deactivation, uninstall with approval), per-tenant activation without rebuild, Entitlement Engine with expiry, events that respect activation, signed packages (Ed25519) with per-file integrity and contract versioning |
| Operations & workflows | Done: PostgreSQL queue (SKIP LOCKED, retries, dead letter, idempotency) transactional with the data, durable events through an outbox, durable workflows (replayed steps, sleep, signals, timeouts, compensations, versions), per-tenant cron without duplicates, `fellow work`, Idempotency-Key on routes, SSE broadcasting (memory/Redis) sent after commit, health/readiness, OpenTelemetry (API + optional SDK), slow queries, error groups, `fellow diagnose`, backup/verify/restore with approval. **Missing:** web operations dashboard |
| Ecosystem | Done: `web`, `saas`, `astro`, `react`, `api` and `module` templates; Stack Advisor (`fellow stack`, `fellow_plan_stack`) and lean assistant instruction files; static registry (directory or HTTPS, `registry:serve` with a token) with approved, immutable publishing, `catalog`, `module:install` with compatibility resolution, dependencies, integrity, local key trust and `fellow.lock.json`, `module:yank`, `module:outdated`; signed provenance; `upgrade:check`/`upgrade` with codemods and release notes; compiled profile (`build --profile compiled`); publishing, versioning, upgrading, deployment and dependency guides. **Missing:** hosted public registry, key revocation |

## Known limitations

- Packages ship as TypeScript and run on Bun only.
- `nitro` is pinned to `3.0.261103-rc`: the `3.0.0` published on npm is old and incompatible ([ADR 0001](packages/core/docs/adr/0001-nitro-bun-vite.md)).
- Adding or removing a route file makes `fellow dev` regenerate the types and restart Nitro automatically.
- The static SQL rules read text; dynamically built SQL can slip through. RLS is the final guarantee.

## FAQ

### What is Fellow Framework?
An open-source, MIT-licensed TypeScript framework for modular, multi-tenant business applications on Bun, Nitro 3 and PostgreSQL, with Vue 3 pages, Astro sites or a React app on its API. It is designed so that AI coding agents and people work on the same codebase safely: contracts declare what the application does, and the framework enforces authentication, permissions, tenant isolation and validation.

### How is Fellow different from Nuxt, Next.js or Laravel?
Those frameworks are built for people writing code. Fellow is built for people and agents operating a codebase together: every CLI command has `--json` and stable exit codes, the project describes itself (`fellow intel`, `fellow knowledge`, OpenAPI), an MCP server ships in the CLI, and risky steps such as destructive migrations need a human approval bound to the exact content. It also enforces multi-tenancy in the database with row-level security, which none of them do by default.

### Which front ends does Fellow support?
Three, each with a guide that says plainly what exists. **Vue 3** is the first-class one: pages over the Inertia protocol, a generated typed client, forms and queries ([guide](https://fellow.run/docs/vue)). **Astro** has an integration that reads the docs as a content collection and serves routes as endpoints; https://fellow.run is built with it ([guide](https://fellow.run/docs/astro)). **React** works today as a client of a Fellow API, with types from OpenAPI and the same Zod schemas; a React page adapter does not exist yet ([guide](https://fellow.run/docs/react)).

### Why does Fellow use Zod for contracts?
For performance and for compatibility with AI tooling. Compiled on the server with `z.compile`, Zod makes a Fellow route about 33% faster and lands within about 15% of ArkType, the fastest library measured, while being the cheapest for the type checker that runs on every agent iteration (0.3 s for 150 schemas, against 1.4 s for ArkType and 0.9 s for Valibot). Zod is also what agents know best (about 438 M weekly npm downloads, against 34.5 M for Valibot and 3.1 M for ArkType), what the official MCP SDK is built on, and it emits JSON Schema natively for OpenAPI and MCP tools. Contracts still accept any Standard Schema, so a route can use ArkType or Valibot. Numbers and method: [ADR 0019](packages/core/docs/adr/0019-standard-schema-compiled-zod.md).

### Does Fellow run on Node.js?
No. Fellow runs on Bun only (≥ 1.4.4): the server is Nitro 3 with the Bun preset, the client is built with `Bun.build`, and the database driver is Bun.SQL. There is no Vite and no Node.js step.

### How do AI agents use a Fellow project?
Through `bun fellow mcp` (tools for the project map, ranked context, docs, knowledge, checks and tests), which new applications declare in `.mcp.json`; through the CLI with `--json`; and through the documentation shipped inside `@fellowframework/core` (`fellow docs`), the same text published at https://fellow.run/docs and https://fellow.run/llms-full.txt. Before there is a project, the public MCP server at https://fellow.run/mcp searches the docs and gives the commands to start (`claude mcp add --transport http fellow-docs https://fellow.run/mcp`).

### How does Fellow keep tenants apart?
Twice: queries are scoped by the tenant of the verified identity, and PostgreSQL row-level security is forced on every tenant table, so a forgotten filter still returns nothing from another tenant. `fellow doctor` verifies the policies against the database catalog. See the [tenancy guide](https://fellow.run/docs/tenancy).

### Is Fellow production ready?
Not yet. It is an alpha (`1.0.0-alpha.N`) and APIs may change before 1.0.0. The [Status](#status) table says what exists and what does not.

## Transparency on AI-assisted development

Fellow is built with AI-assisted software engineering under human architecture decisions, review and testing. Every change passes the type checker, the test suite (including the database and tenant-isolation tests), the architecture validator and the documentation drift check before it is released; releases are tagged by GitHub Actions, never by hand.

## Contributing and security

- [Contributing](https://github.com/FellowFramework/.github/blob/main/CONTRIBUTING.md): Bun only, docs change with the code, Conventional Commits. Agents are welcome; the author answers for every line.
- [Security](https://github.com/FellowFramework/.github/blob/main/SECURITY.md): report vulnerabilities privately through **Security → Report a vulnerability**, never in a public issue.
- [Brand](https://github.com/FellowFramework/.github/blob/main/BRAND.md): colours and rules for the logo and the two companions.

## License

MIT, see [LICENSE](LICENSE). The Fellow name, logo and the two companions, the Explorer and the Builder, are trademarks of the project. Made by [Softagon Sistemas](https://softagon.com.br).

<p align="center"><sub><b>Never build alone.</b></sub></p>
