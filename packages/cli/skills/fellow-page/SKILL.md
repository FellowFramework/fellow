---
name: fellow-page
description: Adds a Vue 3 or React 19 Inertia page to a Fellow module — server page contract with typed props, SSR-safe component, generated API client calls, and tests. Don't use for headless JSON API routes or Astro static pages (use fellow-feature instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Add a page

## 1. Generate

```bash
bun fellow make:page <module>/<Path> --dry-run
bun fellow make:page <module>/<Path>
```

For example `records/documents/Show`. This creates the page contract in `modules/<module>/routes/` (edit its `path`),
the component in `modules/<module>/pages/` and a test.

## 2. Props are a contract

- Declare every prop in `props`. Fields outside the schema never reach the browser.
- Load slow data with `defer(() => ...)`.
- Set `access` and `tenant` like a route. The UI hiding a button is not authorization; use policies (`abilitiesFor`) for per-record actions.

## 3. Component

- Call the server only through `api` from `~/src/fellow.gen.ts` (`useForm`, `useQuery`, `usePagination`, `useAuth` from `@fellowframework/vue` for `.vue` or `@fellowframework/react` for `.tsx`).
- Share validation with the server: import the entity schema through `@fellowframework/core/contracts`, never `@fellowframework/core`.
- When `ssr: true` is enabled in `app.ts`, keep render code SSR-safe (guard browser globals such as `window`/`document` inside effects or client-only branches).
- Handle loading, empty and error states.

## 4. Verify

```bash
bun fellow types
bun fellow check --tests --json
```

Test that the page renders for authorized users, is refused without the permission and redirects anonymous visitors.
