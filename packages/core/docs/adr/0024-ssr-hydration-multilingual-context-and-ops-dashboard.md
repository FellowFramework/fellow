# ADR 0024 — SSR with hydration (Vue 3 & React 19), TypeScript 7.1 content mappers, multilingual AST context and Web Operations Dashboard

**Status:** accepted. **Date:** 2026-12-05.

## Context

Following ADR 0023 (`@fellowframework/react`, native `bun check`, `fellow dev:status` and `fellow schema`), four
high-impact gaps remained before Fellow's planned 1.0.0 GA window alongside Bun 1.5, Nitro 3 GA and TypeScript 7.1 GA:

1. **No SSR with hydration for Vue 3 or React 19.** Public pages had to duplicate markup in `definePage`'s `document`
   hook and could not hydrate interactive Vue/React trees from server-rendered HTML.
2. **Template type checking with TypeScript 7.1 content mappers.** TypeScript 7.1 RC (`7.1.1-rc`) stabilized native
   `contentMappers` (`@vue/content-mapper`, `@astrojs/ts-content-mapper`), allowing Go-native `tsc --noEmit --runExternalCode`
   to type-check `.vue` and `.astro` templates directly without `vue-tsc` or `@astrojs/check`.
3. **English/Portuguese-only lexical context search without import-graph awareness.** `fellow context` stripped CJK
   characters (Chinese and Japanese queries returned empty results) and ranked files independently without pulling
   locally imported services or entities into `fellow context --pack`.
4. **No built-in Web Operations Dashboard.** Operators and less-technical users had to use the CLI (`fellow queue:status`,
   `fellow errors`, `fellow workflow:list`, `fellow audit --verify`) to inspect production health.

## Decision

1. **Opt-in SSR with hydration for both Vue 3 and React 19 inside Bun and Nitro 3 (no Vite, no Node.js).**
   - `@fellowframework/core` adds `setPageRenderer()`, `PageSsrResult` and `AppDefinition.ssr` (`boolean | { enabled?, strict? }`).
     When `ssr: true` is declared in `app.ts` (or a custom `src/ssr.ts(x)` exists), `fellowNitro()` emits virtual
     `#fellow/ssr` and `@fellowframework/build` configures Nitro's Bun builder with `vuePlugin({ ssr: true })` and
     `cssStubPlugin()`.
   - `@fellowframework/vue/ssr` and `@fellowframework/react/ssr` export `createFellowSsr({ pages, ... })` over Inertia v3's
     `createInertiaApp({ page, render: renderToString })`. On the browser, `createFellowApp` detects
     `data-server-rendered` on `#app` and calls `createSSRApp` (Vue) or `hydrateRoot` (React).
   - SSR errors fall back gracefully to client-side rendering (logging `page.ssr.fallback`) unless `ssr: { strict: true }`.
2. **Automatic TypeScript 7.1 `contentMappers` support in `fellow check`.**
   - When `tsconfig.json` declares `contentMappers`, `fellow check` invokes `tsc --noEmit --runExternalCode --pretty false`
     so `.vue` and `.astro` templates are checked natively alongside `.ts`/`.tsx`; otherwise it runs Bun's native
     `bun check`.
3. **Multilingual (11 languages covering the world's top 15 economies: `en`, `zh`, `de`, `ja`, `hi`, `fr`, `ru`, `it`, `pt`, `ko`, `es`) + 1-hop AST symbol/import Context Engine & `<fellow-ask>`.**
   - `packages/cli/src/agent/search.ts` tokenizes Latin, CJK (Han/Hiragana/Katakana), Hangul (with particle stripping),
     Cyrillic (with inflection matching) and Devanagari, maps engineering vocabulary across all 11 languages, scans
     TypeScript/TSX exports and local imports via `Bun.Transpiler.scan()`, and expands top `fellow context --pack`
     entries with their 1-hop imported services/entities within the token budget.
   - `@fellowframework/ask` ships built-in UI labels (`LABELS`) and Unicode section tokenization for the same 11 languages.
4. **Auth-protected Web Operations Dashboard (`/__fellow/ops` and `/__fellow/ops.json`).**
   - Off by default (404) until `opsDashboard: true` or `{ permission, hours }` is set in `app.ts`.
   - Always requires authentication (`401`) and permission (default `fellow.ops.view`; `403` denials are audited), serves
     HTML with strict CSP (`default-src 'none'; style-src 'unsafe-inline'`) and JSON with identical metadata (health,
     PostgreSQL 19 RLS role status, queues, workers, dead jobs, workflows, schedules, error groups, modules and audit
     hash-chain status) — never secrets or raw job payloads.

## Consequences

- `FELLOW_MANIFEST.notYet` drops both "Server-side rendering of Vue and React components with hydration" and "Web operations dashboard".
- Global engineering teams (English, Portuguese, Spanish, Chinese, Japanese) get native query support and tighter, symbol-linked context packs from `fellow context --pack`.
- Applications stay zero-Vite and Bun-only even with full Vue 3 and React 19 SSR + hydration.
