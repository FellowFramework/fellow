---
trigger: glob
globs: "packages/**/*.ts"
description: "Package runtime isolation, Nitro Bun bundling, XSS escaping, and database test parity rules."
---

# Fellow Package Engineering Rules

- Nitro with `builder: 'bun'` targets `node` outside the `bun` preset: keep `bunConfig.target = 'bun'` in `packages/build/src/nitro.ts` for `dev` and `static`.
- In `definePage`, `document.head` and `document.body` are trusted HTML: pass every dynamic value through `escapeHtml`.
- `@fellowframework/core/edge`, `@fellowframework/core/manifest`, `@fellowframework/core/stack`, `@fellowframework/astro/headers`, and `@fellowframework/ask` must bundle cleanly for browsers and Cloudflare Workers with zero `bun:*` or `node:*` imports.
- Every Web Component (`<fellow-ask>`, `<fellow-comments>`) must render untrusted text via `textContent` (never `innerHTML`) and guard `attributeChangedCallback` until `connectedCallback` mounts.
- Tests requiring PostgreSQL 19 must guard with `test.skipIf(!process.env.DATABASE_URL)` so `bun --no-env-file test packages` mirrors CI without a database; when running with PostgreSQL 19, always use a `NOSUPERUSER NOBYPASSRLS` role.
- Keep CLI `--json`, stdio `fellow mcp`, and HTTP MCP/WebMCP outputs compact (1-line JSON by default; `--pretty` only for human CLI inspection and forbidden over MCP).
