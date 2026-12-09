# ADR 0037 — Agent-first contract completions and the product boundary

**Status:** accepted. **Date:** 2026-12-09.

## Context

Building multi-product applications on Fellow exposed two distinct kinds of friction:

1. **Contract gaps that cause unnecessary agent correction cycles:**
   - `redirect()` worked in `defineRoute` but was ignored in `definePage`;
   - routes could only serialize JSON (preventing declarative `/sitemap.xml` or `/robots.txt`), and non-API catch-all routes returned JSON `404` even to browsers accepting `text/html`;
   - middleware had neither route `params` nor a post-validation phase, forcing manual URL parsing;
   - `definePage` had no per-page `ssr` toggle, `document.head` appended duplicate `<meta name="description">` / `<link rel="canonical">` tags instead of overriding `index.html`, and `defineApp` had no `trailingSlash` policy;
   - `TestApp.request()` matched routes in registration order instead of Nitro's `rou3` precedence, `fellow test` let Bun's auto-loaded `.env` shadow `.env.test`, and test-created tenants accumulated in the local database;
   - rolling `ALTER TABLE ... ADD COLUMN` migrations caused live Bun.SQL pools to fail with PostgreSQL `0A000` (`cached plan must not change result type`) until a connection reset;
   - SQL migrations with bare `UPDATE`/`DELETE` on `FORCE ROW LEVEL SECURITY` tables silently affected zero rows without warning;
   - `fellow upgrade` left `.fellow/stack.json` on the creation version, `make:migration` did not exist, `make:page` could not set `--path` or reuse `--component`, `make:schedule` hid broken job imports behind opaque errors, `task:new` rejected root-only `--file` tasks and diverged from `task:evidence` on test directories, and `task:check` predicted `auth.change` for every modified route.
2. **A deeper architectural question:** should Fellow introduce a first-class **`product`** concept (grouping public and tenant-scoped routes for apps that host several verticals in one codebase)?

## Decision

1. **Do NOT add a `product` primitive to Fellow.**
   - By Principle 1 (KISS — one way to do each thing, ADR 0014), Fellow already provides three orthogonal primitives: **modules** (`defineModule`: domain boundary, data, permissions, lifecycle), **entitlements** (what a tenant contracted), and **feature flags** (`defineFlag` / `contract.flag`: global or per-tenant switches that already work on `tenant: 'none'` routes).
   - Adding a fourth `product` concept would duplicate parts of `module` and `flag`, expand documentation and skills, and create chronic ambiguity for coding agents (*"should this be a module, a product, or a flag?"*). Multi-product domain models (brands, verticals, prefixes, discriminated rows) belong in application code.
   - Instead, close the real runtime inconsistency in the existing module model: when `moduleActivation: true`, `fellow module:disable <id>` (and `updating` / `uninstalled` status) now also applies to `tenant: 'none'` public routes and pages via `assertModuleEnabled()`.
   - Keep `FW-ARCH-001` strict across modules; application-wide shared UI components live in `src/components/` rather than reaching into another module's `pages/`.

2. **Complete the existing runtime, testing, and CLI contracts without adding new concepts:**
   - **Routes & pages:** `defineRoute({ contentType })` emits raw text/XML/binary responses and exact OpenAPI 3.2.1 media types; non-API `GET`/`HEAD` routes returning 404 render the HTML error page when `Accept: text/html` (matching `nitro-error.ts`); `definePage` honours `redirect()` before props validation, supports per-page `ssr?: boolean`, and deduplicates `<meta name>`, `<meta property>` and `<link rel="canonical">` against `index.html`; `defineApp({ trailingSlash: 'ignore' | 'strip' | 'add' })` enforces canonical URLs.
   - **Middleware:** `MiddlewareContext` always carries `params`, and `defineMiddleware(..., { phase: 'after-input' })` runs after access, tenant, CSRF and input validation with typed `input` and validated `params`.
   - **Database & migrations:** `sql`, `query` and outer `transaction` automatically retry on PostgreSQL `0A000` (`cached plan must not change result type`) so `ADD COLUMN` migrations do not break live pools; `validateProject` emits `FW-MIG-006` when a migration runs `UPDATE`/`DELETE` on an RLS-enforced table without `set_config('app.tenant_id', ...)`.
   - **Testing & retention:** `TestApp.request()` ranks routes with `rou3` precedence (static > `:param` > `*` > `**`); `app.createTenant()` tracks created tenants and cleans them up on `app.close()`; `applyRetention()` / `runRetention()` / `fellow retention:run --tenant` accept `tenantIds`; `fellow test` lets `.env.test` override `.env`-loaded values while preserving explicit shell overrides.
   - **CLI ergonomics:** add `fellow make:migration <module> <name> [--global]`; add `--path` and `--component` to `fellow make:page`; unpack Bun import/resolve/aggregate errors in `make:schedule`; update `.fellow/stack.json` in `fellow upgrade`; accept test directories and `--file` scope prefixes in `task:new` / `fellow_task_new`; refine `task:check` `auth.change` predictions so ordinary route body/handler edits do not trigger false alarms.

## Consequences

- Agents encounter fewer surprises between what a contract implies and what the runtime, test runner, and CLI actually do, without enlarging Fellow's conceptual vocabulary.
- Multi-product apps keep modelling product metadata in their own modules while relying on `module:disable`, `contract.flag`, `make:page --path --component`, `redirect()` on pages, and `src/components/`.
- Explicit column lists remain recommended over `SELECT *` in zero-downtime migrations even with automatic `0A000` recovery.

## Evidence

`packages/core/tests/agent-ergonomics.test.ts` (including live PostgreSQL 19 `0A000` recovery, global `module:disable` on `tenant: 'none'`, `app.createTenant()` cleanup, `applyRetention({ tenantIds })`, `FW-MIG-006`, `TestApp` route precedence, non-JSON routes, HTML 404, page `redirect()`/`ssr`/`document.head`, `after-input` middleware and `trailingSlash`) and CLI tests in `packages/cli/tests/{agent,cli,registry}.test.ts`.
