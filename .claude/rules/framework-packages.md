---
paths:
  - "packages/**/*.ts"
---

# Fellow Package Engineering Rules

- Runtime is Bun only. Never introduce Node.js steps or Vite.
- `packages/core/src/index.ts` must never import `./project`.
- Keep `bunConfig.target = 'bun'` in `packages/build/src/nitro.ts` for `dev` and `static`.
- Pass every dynamic value in `definePage` `document.head` / `document.body` through `escapeHtml`.
- `@fellowframework/core/edge`, `@fellowframework/core/manifest`, `@fellowframework/core/stack`, `@fellowframework/astro/headers`, and `@fellowframework/ask` must bundle for browsers/Workers with zero `bun:*` or `node:*` imports.
- Render untrusted text in Web Components (`<fellow-ask>`, `<fellow-comments>`) with `textContent` only (never `innerHTML`).
- Guard PostgreSQL 19 tests with `test.skipIf(!process.env.DATABASE_URL)` and run against a `NOSUPERUSER NOBYPASSRLS` role.
