# ADR 0026 — Edge-safe OAuth (Google & GitHub), `<fellow-comments>` and `noindexPrefixes`

**Status:** accepted. **Date:** 2026-12-05.

## Context

`fellow.run` is the public reference example of Fellow with Astro on Cloudflare Workers (`ASSETS` + `/mcp`). Adding an
R&D blog with comments restricted to users authenticated via Google or GitHub exposed three gaps in Fellow:

1. **Runtime boundary on Cloudflare Workers.** `@fellowframework/core`'s main entry imports Bun APIs (`Bun.SQL`,
   `Bun.password`) and cannot run inside `workerd`, while `createOidcClient` uses `openid-client` + server cache and
   does not cover GitHub OAuth 2.0.
2. **First-party comments without third-party widgets.** Embedding third-party comment trackers or hosted auth widgets
   would contradict Fellow's "Fellow first" rule and leak visitor data.
3. **Selective indexing.** Pre-1.0 R&D sections (such as `/blog`) need deterministic `noindex` enforcement at both HTML
   and HTTP header layers without affecting indexed `/` and `/docs/*` pages.

## Decision

1. **Add `@fellowframework/core/edge` (pure Web Standards + Zod, zero Node.js or Bun imports).**
   - `createEdgeAuth`: PKCE S256 OAuth flows for **Google** (OIDC + `userinfo`) and **GitHub** (OAuth 2.0 + `/user`),
     single-use HMAC-SHA256 signed state cookie (`HttpOnly; SameSite=Lax`), stateless HMAC-SHA256 signed session cookie,
     open-redirect prevention (`safeRedirectPath`) and same-origin + constant-time `x-csrf-token` validation.
   - `createCommentsHandler`: Zod-validated plain-text comments (`commentInputSchema`), verified-author binding (never
     trusting author fields from the request body), author-or-admin deletion, optional slug allowlist and rate-limit
     hook, backed by `CommentStore` with built-in PostgreSQL 19 storage (`createPostgresCommentStore` +
     `ensureCommentsSchema` via Fellow's `Bun.SQL` pool in `@fellowframework/core`) and `createMemoryCommentStore` for
     unit tests. No external database services (no Cloudflare D1, no third-party SaaS).
2. **Add `<fellow-comments>` (`@fellowframework/ask/comments`).**
   - Zero-dependency custom element (compiled to `dist/comments.js`) that talks to `createEdgeAuth` and
     `createCommentsHandler`, renders every user-supplied string strictly via `textContent` (zero XSS), and degrades
     cleanly when OAuth providers are not yet configured.
3. **Add `noindexPrefixes` to `applyAgentHeaders` (`@fellowframework/astro/headers`).**
   - Emits `X-Robots-Tag: noindex, nofollow` on matching prefixes (e.g. `['/blog']`) while keeping all other pages
     indexed normally.

## Consequences

- Both Bun servers and Cloudflare Workers share one first-party OAuth + comments contract with zero third-party auth
  SDKs or comment widgets.
- `fellow.run` validates Google/GitHub OAuth, CSRF, PostgreSQL 19 persistence via `Bun.SQL`, `<fellow-comments>` and
  selective `noindex` end to end as Fellow's live laboratory — 100% on Fellow's own stack.
