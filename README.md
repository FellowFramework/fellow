<p align="center">
  <a href="https://fellow.run">
    <img src="https://raw.githubusercontent.com/FellowFramework/.github/main/assets/fellow-banner.webp" alt="Fellow Framework: never build alone. The Explorer (cyan) and the Builder (amber), the two Fellow companions." width="100%">
  </a>
</p>

<h1 align="center">Fellow Framework</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@fellowframework/core"><img src="https://img.shields.io/npm/v/@fellowframework/core/beta?style=flat-square&color=01B9E0&label=%40fellowframework%2Fcore" alt="npm version"></a>
  <a href="ROADMAP.md"><img src="https://img.shields.io/badge/1.0.0%20stable-March%2013%2C%202027-FEA800?style=flat-square" alt="1.0.0 stable — March 13, 2027"></a>
  <a href="https://github.com/FellowFramework/fellow/releases"><img src="https://img.shields.io/github/v/release/FellowFramework/fellow?include_prereleases&style=flat-square&color=00A3D7" alt="Latest release"></a>
  <a href="https://github.com/FellowFramework/fellow/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/FellowFramework/fellow/release.yml?style=flat-square&label=checks&color=00A3D7" alt="Checks"></a>
  <a href="https://fellow.run/docs"><img src="https://img.shields.io/badge/docs-fellow.run-FE682D?style=flat-square" alt="Documentation"></a>
  <a href="https://fellow.run/llms.txt"><img src="https://img.shields.io/badge/for%20agents-llms.txt-101827?style=flat-square" alt="llms.txt"></a>
  <img src="https://img.shields.io/badge/runtime-Bun-101827?style=flat-square&logo=bun&logoColor=F5F7FA" alt="Bun">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748B?style=flat-square" alt="MIT license"></a>
</p>

**Fellow is an AI-first, open-source TypeScript framework for modular, secure, multi-tenant applications. It runs on Bun, Nitro 3 and PostgreSQL, with Vue 3, Astro or React on the front end, and it is built so that coding agents and people can work on the same codebase safely.**

Every command speaks JSON with stable exit codes, every change carries evidence, and the risky ones wait for a person.

```bash
bunx @fellowframework/cli@latest new my-app --template saas
```

- Website: https://fellow.run
- Documentation: https://fellow.run/docs (the same pages ship inside the package: `fellow docs`)
- For agents: https://fellow.run/llms.txt and https://fellow.run/llms-full.txt, or `fellow mcp` in a project
- Packages: [`@fellowframework/*` on npm](https://www.npmjs.com/org/fellowframework)
- Presentation: [The case for Fellow](https://fellow.run/presentations/fellow-framework-case-for-fellow.pdf) (PDF, 19 slides; also on [SlideShare](https://www.slideshare.net/slideshow/fellow-framework-safe-ai-written-code-on-bun-nitro-3-and-postgresql-rls/289606756))
- Roadmap: [ROADMAP.md](ROADMAP.md) — **1.0.0 Stable launches March 13, 2027!**
- Changes: [CHANGELOG](CHANGELOG.md)

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Currently on **1.0.0-beta.14**: Nitro 3 is stable and the public contract is frozen, so nothing that exists breaks on the way to **1.0.0** on **March 13, 2027** ([Roadmap](ROADMAP.md) · [what the beta promises](packages/core/docs/versioning.md)). Three validations are still to do before the release candidate; they and everything else ahead are listed under [Status](#status).

## What is Fellow Framework?

Fellow turns Nitro and Bun into a development platform. You declare what the application does as contracts (routes, pages, entities, modules), and the framework enforces the rest: authentication, permissions, tenant isolation, validation of inputs and outputs.

It is called AI-first because the same contracts are readable by machines. An agent can ask the project what exists (`fellow intel`), find the right context (`fellow context`), plan a change, run the checks, and hand a person an Evidence Report of what was done. Destructive steps need a human approval bound to the exact content.

| Question | Answer |
|---|---|
| What is it for? | Business applications with several customers (tenants) in one database, built from modules |
| What does it run on? | [Bun](https://bun.sh) only (no Node.js), [Nitro 3](https://nitro.build), PostgreSQL through Bun.SQL |
| Which front ends? | Vue 3 pages over Inertia v3 + SSR with hydration ([guide](https://fellow.run/docs/vue)), React 19 pages over Inertia v3 + SSR with hydration ([guide](https://fellow.run/docs/react)), Astro sites ([guide](https://fellow.run/docs/astro)), or headless API |
| How do agents use it? | A CLI with `--json` on every command, an MCP server in each project (`.mcp.json`), a public docs MCP server at https://fellow.run/mcp, versioned docs and skills ([guide](https://fellow.run/docs/agents)) |
| How are tenants kept apart? | Explicit scoping in queries plus row-level security forced in PostgreSQL ([guide](https://fellow.run/docs/tenancy)) |
| Is it production ready? | It is in beta. Applications run in production on it and the public contract is frozen, but a module by an external author and the security review have not been done yet, and the measurement with real agents has only a [first round](benchmarks/agent/README.md). **1.0.0 Stable launches March 13, 2027** ([Roadmap](ROADMAP.md)) |
| License | MIT |

## Packages

| Package | What it is |
|---|---|
| [`@fellowframework/core`](https://www.npmjs.com/package/@fellowframework/core) | Contracts, request pipeline, tenant context, auth, database, migrations, validator, SSR runtime, operations dashboard and the documentation |
| [`@fellowframework/cli`](https://www.npmjs.com/package/@fellowframework/cli) | The `fellow` command: Stack Advisor, generators, TypeScript 7.1 type checking and type intelligence (`fellow inspect`), migrations, layered `.agents/` & `.claude/` rules/hooks/subagents, live dev/schema introspection, MCP server (24 tools) |
| [`@fellowframework/build`](https://www.npmjs.com/package/@fellowframework/build) | Vue 3 SFC & React 19 `.tsx` build, SSR server bundling, dev server with HMR & runtime telemetry, and Nitro 3 build, all on Bun |
| [`@fellowframework/vue`](https://www.npmjs.com/package/@fellowframework/vue) | Vue 3 pages over Inertia v3, optional SSR with `createSSRApp` hydration, typed client, forms, queries and SSE channels |
| [`@fellowframework/react`](https://www.npmjs.com/package/@fellowframework/react) | React 19 pages over Inertia v3, optional SSR with `hydrateRoot` hydration, typed client, forms, queries, hooks and SSE channels |
| [`@fellowframework/astro`](https://www.npmjs.com/package/@fellowframework/astro) | Astro integration (docs collection, generated agent routes, `virtual:fellow` manifest, routes as endpoints); [fellow.run](https://github.com/FellowFramework/fellow.run) is the reference example |
| [`@fellowframework/ask`](https://www.npmjs.com/package/@fellowframework/ask) | `<fellow-ask>` (11 languages), on-device Q&A, `capabilities()`, page translation, WebMCP and HTTP `/mcp` endpoints ([guide](https://fellow.run/docs/knowledge)) |

## What works today

- **Schemas your way**: contracts are Zod by default, compiled on the server (a route about 33% faster) and the language coding agents know best; they also accept any Standard Schema, such as ArkType or Valibot ([ADR 0019](packages/core/docs/adr/0019-standard-schema-compiled-zod.md)).
- **Contract routes** (`defineRoute`): authentication, permission, tenant, input and output validation enforced by the pipeline. Nitro still does the routing.
- **Two-layer multi-tenant isolation**: explicit scoping in queries and row-level security forced in PostgreSQL. The tenant comes only from the verified identity.
- **Bun.SQL** with parameterized SQL, transactions and context propagation (tenant and transaction) through `AsyncLocalStorage`.
- **Per-module migrations**: dependency order, checksums (immutable once applied), destructive migrations blocked without approval.
- **Architecture Validator**: 87 rules with stable ids, file, line and a suggested fix, including agent-first code shape rules (`fellow docs principles`).
- **`fellow check` reads the whole system**: each query against the PostgreSQL catalog, and each route without a tenant followed to the tables under row-level security ([ADR 0050](packages/core/docs/adr/0050-check-reads-the-whole-system.md)).
- **Contracts checked with drawn values** (`fellow make:contracts`): every route called with values nobody chose, compared with its contract, and the input that breaks it ([ADR 0051](packages/core/docs/adr/0051-contracts-checked-with-drawn-values.md)).
- **Search declared in the entity** (`fellow make:search`): "joao" finds "João", by any word or by the beginning, under row-level security ([ADR 0052](packages/core/docs/adr/0052-intent-declared.md)).
- **Operations declared beside the code** (`operations` in `app.ts`): how often the database is copied, who is told when something stops and how much AI may cost, compared with what happens and written in a sheet for a contract ([ADR 0053](packages/core/docs/adr/0053-operations-declared-beside-the-application.md)).
- **More access, a deploy and an entitlement wait for a person** (`fellow approve`, `fellow deploy`): `fellow build` refuses a role, a route or a login that gives more than somebody approved ([ADR 0054](packages/core/docs/adr/0054-what-waits-for-a-person.md)).
- **Project Intelligence** and **OpenAPI 3.2.1** generated from the code (`fellow openapi` and opt-in `GET /__fellow/openapi.json`), with no second source of truth.
- **CLI for people and agents**: `--json` on every command, stable exit codes, `--dry-run`, idempotent generators that show the plan before writing.
- **Vertical-slice generators**: `make:resource` creates the entity, a migration with RLS, service, routes, permissions and tests (including negative authorization and cross-tenant tests).
- **Vue 3 & React 19 front ends without Vite**: `Bun.build` for client bundles (Vue SFCs and React 19 `.tsx`), Nitro v3 for the server, state-preserving HMR, Inertia v3 pages, and opt-in SSR with client hydration (`ssr: true`, `createSSRApp` / `hydrateRoot`), all in one Bun process without Nuxt, Next.js or Node.js ([ADR 0017](packages/core/docs/adr/0017-bun-nitro-without-vite.md), [ADR 0023](packages/core/docs/adr/0023-react-inertia-native-typecheck-and-runtime-mcp.md), [ADR 0024](packages/core/docs/adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md)).
- **Module platform**: lifecycle, per-tenant activation, entitlements and signed packages (`fellow docs modules`).
- **Multi-tenant platform**: tenant registry, immutable and verifiable audit log, quotas, feature flags, retention and export (`fellow docs tenancy`).
- **Operations**: queues, durable events, workflows, cron, SSE, health, OpenTelemetry, `fellow diagnose`, auth-protected Web Operations Dashboard (`/__fellow/ops`, `/__fellow/ops.json`) and backups (`fellow docs operations`).
- **Agent-native loop**: 5-layer agent architecture for Antigravity and Claude Code (lean root + scoped `.agents/rules/` & `.claude/rules/`, 8 skills with negative triggers, deterministic `fellow hook` gates, isolated read-only subagents, `fellow agent:check`, context cost measured by `fellow agent:budget`), native `bun check` type checking (plus automatic TypeScript 7.1 `contentMappers` support), `--tests --affected`, live dev telemetry (`fellow dev:status`), read-only PostgreSQL 19 catalog + RLS introspection (`fellow schema`), 24 compact-JSON MCP tools, and 11-language + 1-hop AST `fellow context` (`fellow docs agents`).
- **Ecosystem**: `web`/`saas`/`astro`/`api`/`module` templates with `--frontend vue|react`, Stack Advisor (`fellow stack`), assistant-aware instruction files (`CLAUDE.md`, `QWEN.md`, `AGENTS.md`, `GEMINI.md`), a module registry with signatures, local trust, lockfile and provenance, `fellow upgrade`, Bun AoT default delivery (`fellow build`, plus `--profile production` and `--profile compiled`; `fellow docs publishing`, `fellow docs deployment`).

## Try it

Requirements: Bun ≥ 1.5 and PostgreSQL 19 with a role that is **not** a superuser.

New application: `bunx @fellowframework/cli@latest stack` (guided) or `bunx @fellowframework/cli@latest new my-app --template saas` (see `fellow docs getting-started`).

```bash
bun install
cp .env.example .env                 # DATABASE_URL for the framework tests
bun test packages                    # core and CLI tests
```

Reference application (`examples/records`), generated entirely by the CLI:

```bash
cd examples/records
cp .env.example .env
docker compose up -d --wait          # PostgreSQL 19 on this computer, or point .env to yours
bun fellow doctor
bun fellow migrate
bun fellow check --tests
bun fellow dev
```

Create a new vertical slice, with its module when there is none yet:

```bash
bun fellow make:resource records.document --fields title:string,summary:text?,status:string --dry-run
bun fellow make:resource records.document --fields title:string,summary:text?,status:string
bun fellow migrate
bun fellow check --tests
```

Create a person, who signs in at http://localhost:3000/login with the password it shows:

```bash
bun fellow tenant:create city-x --name "City X"
bun modules/accounts/seed.ts ana@city-x.test city-x records.clerk
```

Call the API:

```bash
TENANT=$(bun fellow tenant:list | awk '$1 == "city-x" { print $3 }')
TOKEN=$(bun fellow token --tenant "$TENANT" --permission 'records.document.*' | tail -1)
curl -X POST localhost:3000/api/records/documents \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"Memo 12/2026","status":"open"}'
```

## Layout

| Path | Contents |
|---|---|
| `packages/core` | `@fellowframework/core`: contracts, pipeline, context, auth, sessions, pages, cache, storage, notifications, database, migrations, validator, intelligence |
| `packages/vue` | `@fellowframework/vue`: Vue 3 Inertia v3 app, SSR (`@fellowframework/vue/ssr`), typed client, `useForm`, `useQuery`, `usePagination`, `useAuth`, `subscribeChannel` |
| `packages/react` | `@fellowframework/react`: React 19 Inertia v3 app, SSR (`@fellowframework/react/ssr`), typed client, `useForm`, `useQuery`, `usePagination`, `useAuth`, `useChannel` |
| `packages/astro` | `@fellowframework/astro`: Astro integration (docs collection, generated agent routes, `virtual:fellow`, routes as endpoints); https://fellow.run uses it |
| `packages/ask` | `@fellowframework/ask`: `<fellow-ask>` (11 languages), questions answered on the user's device from the application's docs and contracts; WebMCP & HTTP `/mcp` |
| `packages/core/docs` | Documentation versioned with the code, read by `fellow docs` and `fellow context` |
| `packages/cli` | `@fellowframework/cli`: the `fellow` command |
| `packages/build` | `@fellowframework/build`: client build, dev server with HMR and Nitro build, all on Bun |
| `examples/records` | Reference application |
| `packages/core/docs/adr` | Architecture decisions (shipped with the package; `fellow docs adr/0001-...`) |
| `benchmarks/agent` | Agent task benchmark (hidden acceptance tests, metrics from the CLI logs) |
| `benchmarks/profiles` | Delivery profiles and `fellow dev` on the reference application, alone or against another version |
| `benchmarks/search` | The search of an entity on 2 million rows, against `ilike` written by hand, and what it costs to a write and to a migration |
| `benchmarks/schemas` | Zod, compiled Zod, ArkType and Valibot, alone and through Fellow's pipeline |

## Roadmap to 1.0.0 Stable — March 13, 2027

**Fellow Framework 1.0.0 Stable launches on March 13, 2027.** We are building in the open, now in `beta`: every contract, diagnostic ID, CLI JSON shape and MCP tool that exists is frozen, and 1.0.0 puts them under strict semantic versioning. See the full [ROADMAP.md](ROADMAP.md) for the launch milestones and what is shipping between now and **March 13, 2027**.

## Status

| Area | Status |
|---|---|
| Foundation | Done: Nitro 3 + Bun, Vue 3 SFC & React 19 `.tsx` on `Bun.build` without Vite or Node ([ADR 0017](packages/core/docs/adr/0017-bun-nitro-without-vite.md), [ADR 0023](packages/core/docs/adr/0023-react-inertia-native-typecheck-and-runtime-mcp.md)), opt-in SSR with client hydration for both Vue 3 (`createSSRApp`) and React 19 (`hydrateRoot`) ([ADR 0024](packages/core/docs/adr/0024-ssr-hydration-multilingual-context-and-ops-dashboard.md)), Bun.SQL + PostgreSQL 19, transactions and context; production vs compiled benchmark ([ADR 0012](packages/core/docs/adr/0012-compiled-profile.md)); pages with server-rendered `document` and static export (`build --preset static`) |
| Agent-first tooling | Done: CLI, contracts, JSON and exit codes, Project Intelligence, 11-language + 1-hop AST Context Engine, versioned docs, generators, TypeScript 7.1 as the type checker and as the source of types for agents (`fellow inspect`, `fellow_types`: resolved types, references, and a check of edits before they are written; [ADR 0042](packages/core/docs/adr/0042-typescript-7-1-as-the-type-checker.md)), migrations, tests, validator, vertical slice |
| Application core, Vue & React | Done: routing, middleware, rate limiting, roles and policies, sessions with CSRF, OIDC, `accounts` module (`make:auth`), Vue 3 & React 19 pages over Inertia v3 with optional SSR hydration, generated typed client, forms and pagination, cache and rate limits shared through PostgreSQL (or Redis, Valkey, KiviDB), storage (local/S3) with upload validation and temporary URLs on every disk, notifications (mail, in-app, SMS/WhatsApp via webhook), per-module configuration, factories |
| Agent-native engineering | Done: 5-layer agent architecture (`.agents/` + `.claude/` scoped rules, 8 skills with negative triggers, deterministic `fellow hook` `PreToolUse`/`Stop` gates, isolated verifier/security/docs subagents, `fellow agent:setup` & `fellow agent:check` `FW-AGENT-001..006`, [ADR 0027](packages/core/docs/adr/0027-layered-agent-architecture.md)), Task Planner (`task:new/check`), context packs with traceable origin (BM25 across 11 languages + 1-hop AST import expansion), optional hybrid semantic context search (`fellow context --semantic`, opt-in embeddings with lexical fallback) and pgvector `vectorSearch()` under forced RLS, Evidence Report from verifiable facts, risk-based human approval bound to content, compact-JSON MCP server (24 tools including `fellow_agent_check`, `fellow_dev_status`, `fellow_schema`, `fellow_plan_stack`), assisted fixes (`fix`), Test Orchestrator (`--affected`, `--failed`, categories), advanced validator, outdated-docs detection, agent benchmark with reference solutions. **Missing:** the full real-agent benchmark matrix (the small runs with Claude Code so far are in [`benchmarks/agent`](benchmarks/agent/README.md) and [ADR 0038](packages/core/docs/adr/0038-harness-independent-guarantees-and-measured-agent-context.md)) |
| Secure multi-tenancy | Done: tenant context in HTTP, database and background-work envelopes, tenant registry (status, domain), RLS verified against the catalog (`doctor`, `schema`), cross-tenant isolation suite (`make:isolation`), contract checks with drawn values (`make:contracts`), append-only hash-chained audit log, contextual authorization, atomic quotas, feature flags with rollout, retention applied daily by the worker, per-tenant export with approval, `safeFetch` against SSRF, secret rotation, structured logs with redaction. **Missing:** an external security review |
| Business modules | Done: full manifest (events, navigation, requirements, update policy, retention), dependencies and graph, Lifecycle Manager (installation recorded by `migrate`, upgrade, deactivation, uninstall with approval), per-tenant activation without rebuild, Entitlement Engine with expiry, events that respect activation, signed packages (Ed25519) with per-file integrity and contract versioning |
| Operations & workflows | Done: PostgreSQL queue (SKIP LOCKED, retries, dead letter, idempotency) transactional with the data, durable events through an outbox, durable workflows (replayed steps, sleep, signals, timeouts, compensations, versions), per-tenant cron without duplicates, `fellow work`, Idempotency-Key on routes, jobs that start on dispatch (`LISTEN`/`NOTIFY`), SSE broadcasting across processes through PostgreSQL, with no cache server to run ([ADR 0041](packages/core/docs/adr/0041-postgresql-before-a-cache-server.md)), sent after commit, health/readiness, OpenTelemetry (API + optional SDK), slow queries, error groups, `fellow diagnose`, auth-protected Web Operations Dashboard (`/__fellow/ops`, `/__fellow/ops.json`), backup/verify/restore with approval |
| Ecosystem | Done: `web`, `saas`, `astro`, `api` and `module` templates with `--frontend vue|react` (plus `--template vue`/`react` shorthands); Stack Advisor (`fellow stack`, `fellow_plan_stack`) and lean assistant instruction files; static registry (directory or HTTPS, `registry:serve` with a token) with approved, immutable publishing, `catalog`, `module:install` with compatibility resolution, dependencies, integrity, local key trust and `fellow.lock.json`, `module:yank`, `module:outdated`; signed provenance; `upgrade:check`/`upgrade` with codemods and release notes; Bun AoT default delivery (`fellow build`, with `--profile production`, `--profile compiled` and `--trim`); publishing, versioning, upgrading, deployment and dependency guides. **Missing:** hosted public registry, key revocation, a module published by an external author |

## Known limitations

- Packages ship as TypeScript and run on Bun only.
- `nitro` is pinned to one exact version, `3.0.26122300`: it is versioned by date and its Bun builder is still experimental. `fellow upgrade` moves an application to the version Fellow was tested with.
- Adding or removing a route file makes `fellow dev` regenerate the types and restart Nitro automatically.
- The static SQL rules read text; dynamically built SQL can slip through. RLS is the final guarantee.

## FAQ

### What is Fellow Framework?
An open-source, MIT-licensed TypeScript framework for modular, multi-tenant business applications on Bun, Nitro 3 and PostgreSQL 19, with Vue 3 pages, React 19 pages (both over Inertia v3 with opt-in SSR hydration), Astro sites or a headless API. It is designed so that AI coding agents and people work on the same codebase safely: contracts declare what the application does, and the framework enforces authentication, permissions, tenant isolation and validation.

### How is Fellow different from Nuxt, Next.js or Laravel?
Those frameworks are built for people writing code. Fellow is built for people and agents operating a codebase together: every CLI command has `--json` and stable exit codes, the project describes itself (`fellow intel`, `fellow knowledge`, OpenAPI), an MCP server ships in the CLI, and risky steps such as destructive migrations need a human approval bound to the exact content. It also enforces multi-tenancy in the database with row-level security, which none of them do by default.

### Which front ends does Fellow support?
Three first-class front ends, plus headless APIs. **Vue 3** (`@fellowframework/vue`) and **React 19** (`@fellowframework/react`) both render pages over Inertia v3 with a generated typed client, forms, queries, SSE channels and opt-in SSR with client hydration (`ssr: true`), compiled by `Bun.build` + Nitro 3 without Vite or Node.js ([Vue guide](https://fellow.run/docs/vue), [React guide](https://fellow.run/docs/react)). **Astro** (`@fellowframework/astro`) loads framework docs as a content collection, generates agent routes (`/llms.txt`, `/llms-full.txt`, `.md`, `/docs.json`) and serves Fellow routes as endpoints; https://fellow.run is built with it ([Astro guide](https://fellow.run/docs/astro)).

### Why does Fellow use Zod for contracts?
For performance and for compatibility with AI tooling. Compiled on the server with `z.compile`, Zod makes a Fellow route about 33% faster and lands within about 15% of ArkType, the fastest library measured, while being the cheapest for the type checker that runs on every agent iteration (0.3 s for 150 schemas, against 1.4 s for ArkType and 0.9 s for Valibot). Zod is also what agents know best (about 438 M weekly npm downloads, against 34.5 M for Valibot and 3.1 M for ArkType), what the official MCP SDK is built on, and it emits JSON Schema natively for OpenAPI and MCP tools. Contracts still accept any Standard Schema, so a route can use ArkType or Valibot. Numbers and method: [ADR 0019](packages/core/docs/adr/0019-standard-schema-compiled-zod.md).

### Does Fellow run on Node.js?
No. Fellow runs on Bun only (≥ 1.5): the server is Nitro 3 with the Bun preset, the client is built with `Bun.build`, and the database driver is Bun.SQL. There is no Vite and no Node.js step.

### How do AI agents use a Fellow project?
Through `bun fellow mcp` (24 compact-JSON tools for the project map, Stack Advisor, 11-language + 1-hop AST ranked context, live dev server errors via `fellow_dev_status`, read-only PostgreSQL 19 schema/RLS introspection via `fellow_schema`, `.agents/` & `.claude/` validation via `fellow_agent_check`, docs, knowledge, checks and affected tests), already declared in `.mcp.json`; through the CLI with `--json`; and through the documentation shipped inside `@fellowframework/core` (`fellow docs`), the same text published at https://fellow.run/docs and https://fellow.run/llms-full.txt. Before there is a project, the public MCP server at https://fellow.run/mcp searches the docs, plans stacks and gives the commands to start (`claude mcp add --transport http fellow-docs https://fellow.run/mcp`).

### How does Fellow keep tenants apart?
Twice: queries are scoped by the tenant of the verified identity, and PostgreSQL row-level security is forced on every tenant table, so a forgotten filter still returns nothing from another tenant. `fellow doctor` verifies the policies against the database catalog. See the [tenancy guide](https://fellow.run/docs/tenancy).

### Is Fellow production ready?
Fellow is in `beta` (`1.0.0-beta.N`): applications run in production on it, and nothing in the [public contract](packages/core/docs/versioning.md) breaks from here to 1.x. Three validations have not been done yet, and the release candidate waits for them: a measurement with real agents, a module built and published by an external author, and a security review. **Fellow Framework 1.0.0 Stable launches on March 13, 2027** ([Roadmap](ROADMAP.md)); the [Status](#status) table shows what works today and what is missing.

## Transparency on AI-assisted development

Fellow is built with AI-assisted software engineering under human architecture decisions, review and testing. Every change passes the type checker, the test suite (including the database and tenant-isolation tests), the architecture validator and the documentation drift check before it is released; releases are tagged by GitHub Actions, never by hand.

## Contributing and security

- [Contributing](https://github.com/FellowFramework/.github/blob/main/CONTRIBUTING.md): Bun only, docs change with the code, Conventional Commits. Agents are welcome; the author answers for every line.
- [Security](https://github.com/FellowFramework/.github/blob/main/SECURITY.md): report vulnerabilities privately through **Security → Report a vulnerability**, never in a public issue.
- [Brand](https://github.com/FellowFramework/.github/blob/main/BRAND.md): colours and rules for the logo and the two companions.

## License

MIT, see [LICENSE](LICENSE). The Fellow name, logo and the two companions, the Explorer and the Builder, are trademarks of the project. Made by [Softagon Sistemas](https://softagon.com.br).

<p align="center"><sub><b>Never build alone.</b></sub></p>
