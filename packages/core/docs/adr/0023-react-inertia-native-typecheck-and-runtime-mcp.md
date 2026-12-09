# ADR 0023 — React 19 Inertia v3 adapter, native `bun check`, TypeScript 7.1 RC evaluation and live runtime MCP tools

**Status:** accepted; amended by [ADR 0035](0035-separate-templates-from-frontend.md) (`--frontend react` applies to `web`, `saas` and `module`, with `--template react` kept as a shorthand). **Date:** 2026-12-05.

## Context

Three friction points stood between Fellow Framework and best-in-class agent-operated engineering reliability:

1. **React pages over Inertia v3.** `definePage` already spoke the Inertia v3 protocol on the server, and `react@19.3.1` built cleanly under `Bun.build` without Vite, yet React applications had no `@fellowframework/react` adapter, no `.tsx` page discovery or generators, and no typed React hooks (`useForm`, `useQuery`, `usePagination`, `useAuth`, `useChannel`).
2. **Type-checking latency in agent loops.** Every `fellow check` shelled out to `bun --bun tsc --noEmit` (TypeScript 5.9), taking ~3.1 seconds on the Fellow monorepo even though Bun 1.4.4+ ships a native multi-core Go-based type checker (`bun check`) that verifies the same 161+ files in ~0.10 seconds (~26× faster). Meanwhile, TypeScript 7.1 RC (`7.1.1-rc`, released December 4, 2026) introduced stabilized Go-native compiler APIs (`typescript/ast`, `typescript/sync`, `typescript/async`) and the Framework Content Mapper protocol (`contentmapper.schema.json`).
3. **Runtime awareness for agents over MCP.** `fellow mcp` exposed project maps, context packs, validators, generators, tasks and database error groups, but could neither inspect live `fellow dev` bundling/browser errors nor introspect live PostgreSQL 19 catalog metadata and row-level security policies read-only.

## Decision

1. **Ship `@fellowframework/react` as a first-class Inertia v3 adapter.**
   - `packages/react` mirrors `@fellowframework/vue` on top of `@inertiajs/react@^3.11.0` and `react@^19.3.1`: `createFellowApp`, `createClient`, `ApiError`, `useForm`, `useQuery`, `usePagination`, `useAuth`, `useChannel`, `subscribeChannel`, `ErrorPage` and Inertia v3 re-exports (`Head`, `Link`, `router`, `usePage`, `Deferred`, `WhenVisible`, `useHttp`, `usePoll`, `usePrefetch`, `useRemember`, `setLayoutProps`, `resetLayoutProps`). The same Inertia v3 re-exports are added to `@fellowframework/vue` for parity.
   - `@fellowframework/core` discovers both `.vue` and `.tsx` pages (`module.componentFiles`), validates both with `FW-PAGE-001` and `FW-ARCH-004`, and generates `src/fellow.gen.ts` against `@fellowframework/react` or `@fellowframework/vue` automatically.
   - `fellow make:page`, `fellow make:resource --page`, `fellow make:auth` and `fellow new --template react` generate `.tsx` Inertia pages automatically in React projects.
2. **Make Bun's native `bun check` the primary type checker in `fellow check`, and evaluate TypeScript 7.1 RC.**
   - `fellow check` invokes `bun check --pretty=false -p tsconfig.json` on Bun >= 1.4.0 (~26× faster on this monorepo: `118 ms` vs `3,079 ms` for `tsc 5.9`), with automatic fallback to `bun --bun tsc --noEmit` when `FELLOW_TYPECHECKER=tsc` or on older Bun.
   - `fellow check --tests --affected` (and `fellow_check({ tests: true, affected: true })`) runs architecture validation, full fast type checking and only tests affected by git changes.
   - **TypeScript 7.1 RC (`7.1.1-rc`) evaluation:** Verified cleanly (`EXIT=0`) on both the Fellow monorepo (`349 ms`, ~8.8× faster than `tsc 5.9`) and `fellow-run-site` (`127 ms`), confirming Fellow's `tsconfig.json` (`module: "Preserve"`, `moduleResolution: "bundler"`, `verbatimModuleSyntax: true`) is already TypeScript 7 clean. Templates keep `typescript@^5.9.0` for now because `@astrojs/check` still declares `peerDependencies.typescript: "^5.0.0 || ^6.0.0"` while Astro/Vue language servers adopt TypeScript 7.1's new Content Mapper protocol (`contentmapper.schema.json`). Once TypeScript 7.1 reaches GA and framework content mappers land, Fellow can typecheck `.vue` and `.astro` templates natively and build AST symbol graphs via `typescript/ast`.
3. **Add live dev telemetry and read-only PostgreSQL 19 schema/RLS introspection to CLI and MCP.**
   - `startDev` in `@fellowframework/build` maintains a secret-redacted ring buffer of build/HMR/server/browser errors and events in `.fellow/dev-state.json`, exposed live over `/_fellow/dev/@status` (with browser errors reported via `/_fellow/dev/@report`), queried by `fellow dev:status` and `fellow_dev_status`.
   - `databaseSchemaReport` in `@fellowframework/core/project` inspects PostgreSQL 19 system catalogs read-only (tables, columns, indexes, foreign keys, `relrowsecurity`, `relforcerowsecurity` and `pg_policy` expressions — never application rows), exposed by `fellow schema` and `fellow_schema`.

## Consequences

- Agents and developers get identical end-to-end typed Inertia v3 ergonomics in both Vue 3 and React 19.3 without Vite or Node.js.
- Agent verification loops drop type-checking overhead from seconds to ~100 ms with zero additional dependencies.
- Agents can diagnose live dev-server/browser errors and inspect actual PostgreSQL 19 RLS policies directly through read-only MCP tools.
- Server-side rendering with hydration (both Vue and React) remains explicitly documented as not yet built; public SEO pages continue using `definePage`'s `document` hook and `--preset static` (ADR 0018).
