# ADR 0036 — Pre-auth IP rate limiting, IdP abuse protection, service API keys, production OpenAPI and iframe embedding

**Status:** accepted. **Date:** 2026-12-09.

## Context

Production validation of Fellow applications integrating with external identity providers and partner portals surfaced
five gaps:

1. **Invalid-Bearer amplification against external IdPs:** `resolveAuth` ran before all middleware, so even a route
   declaring `rateLimit({ by: 'ip' })` could not stop invalid-token floods before `userinfoBearer` sent an HTTP call to
   the IdP. In addition, `userinfoBearer` cached valid claims but not `401`/`403` rejections.
2. **No built-in tenant-scoped service API keys:** applications needing revocable machine-to-machine keys scoped per
   tenant had to design their own table, hashing, revocation, rotation and audit plumbing.
3. **No runtime OpenAPI endpoint:** `fellow openapi` emitted OpenAPI 3.2.1 from the CLI, but production deployments
   (`.output/` and compiled executables, where `modules/` is not on disk) had no opt-in route to serve it.
4. **Cross-origin iframe embedding was blocked by fixed defaults:** `x-frame-options: SAMEORIGIN` and `SameSite=Lax`
   session cookies could not be relaxed declaratively for applications legitimately embedded inside a trusted portal.
5. **`fellow make:isolation` refused route-only modules:** integration or facade modules without local factories could
   not generate a cross-tenant isolation test, and `checkIsolation` could not be scoped to one module.

## Decision

1. **Pre-auth middleware phase (`phase: 'before-auth'`) and `userinfoBearer` hardening:**
   - `defineMiddleware` accepts `{ phase?: 'before-auth' | 'after-auth' }` (default `'after-auth'`). `rateLimit` sets
     `phase: 'before-auth'` automatically when `by: 'ip'` (overridable with `beforeAuth`), so `runPipeline` enforces
     IP rate limits before `resolveAuth`.
   - `userinfoBearer` adds `negativeCacheTtlSeconds` (default `15` s; caches only `401`/`403` and invalid payloads,
     never `5xx` or network errors), per-IP `failureLimit` (default `{ limit: 30, window: 60 }` on distinct invalid
     tokens, returning `429 rate_limit.exceeded` with `Retry-After` without hitting the IdP, including on `/__fellow/*`
     endpoints), and an optional `match(token, request)` fast-path predicate.
2. **Built-in tenant-scoped service API keys (`fellow_api_keys` + `apiKeyBearer`):**
   - Core migration `0009_api_keys` adds `fellow_api_keys` (marked `-- fellow:global`, excluded from `tenant:export`,
     pruned by `applyRetention`), storing only SHA-256 hashes and a non-secret display prefix.
   - `@fellowframework/core` exports `createApiKey`, `listApiKeys`, `revokeApiKey`, `rotateApiKey`, `pruneApiKeys`
     (management helpers strictly scoped to `useTenant()`, audited as `api_key.created` / `api_key.revoked`) and
     `apiKeyBearer()` (prefix fast-path `'flw_'`, instant revocation by default, throttled `last_used_at`).
   - `createApiKey`, `rotateApiKey` and `apiKeyBearer` trigger `fellow approve auth.change`.
3. **Production OpenAPI 3.2.1 endpoint (`GET /__fellow/openapi.json`):**
   - `fellowNitro` generates `#fellow/openapi` at build time (mirroring `#fellow/knowledge`), loaded into
     `setOpenApiDocument` at boot and served by `GET /__fellow/openapi.json` only when `defineApp({ openapi })` is
     enabled (default `access: 'authenticated'`; supports `'public'`, `{ permission }`, and `title`/`version`/`servers`
     overrides). `createTestApp()` wires the same endpoint for `app.request()`.
4. **Declarative framing and session cookie policies:**
   - `defineApp({ security: { frameAncestors, headers } })` controls `Content-Security-Policy: frame-ancestors` (omitting
     `x-frame-options` when an explicit ancestor list is provided, keeping `x-frame-options: SAMEORIGIN` by default)
     with strict header-injection validation at boot.
   - `defineApp({ session: { sameSite, partitioned, ttlSeconds } })` and `CookieOptions.partitioned` support
     `SameSite=None; Secure; Partitioned` (CHIPS) cookies consistently across both `startSession` and `endSession`.
5. **Factory-optional `make:isolation` and `checkIsolation({ module })`:**
   - `IsolationOptions` adds `module?: string` and passes tenant A's UUID to `seed(tenantId)`.
   - `fellow make:isolation <module>` generates a clean, `FW-ARCH-001`-compliant custom-seed isolation test when a
     module has no local factories.

## Consequences

- Existing apps keep identical secure defaults (`x-frame-options: SAMEORIGIN`, `SameSite=Lax`, `/__fellow/openapi.json`
  disabled with 404).
- Existing routes with `rateLimit({ by: 'ip' })` immediately stop floods before database or IdP lookups.
- Applications using `userinfoBearer` gain built-in protection against repeated and random invalid-token floods.

## Evidence

- `packages/core/tests/bearer.test.ts` (pre-auth `rateLimit({ by: 'ip' })`, middleware phases, `userinfoBearer`
  negative cache, per-IP `failureLimit`, `match`, `/__fellow/openapi.json` throttling).
- `packages/core/tests/openapi-and-embed.test.ts` (`/__fellow/openapi.json` access modes & overrides,
  `security.frameAncestors`, `session` `SameSite=None; Partitioned` in PostgreSQL).
- `packages/core/tests/api-keys.test.ts` (PostgreSQL 19 lifecycle, role expansion, tenant scoping, revocation + cache
  invalidation, rotation, expiration, pruning, `tenantIsolationReport` and `exportTenant` exclusion).
- `packages/cli/tests/cli.test.ts` (`make:isolation` on route-only module passing `fellow check`) and
  `packages/cli/tests/agent.test.ts` (`createApiKey`/`rotateApiKey`/`apiKeyBearer` `auth.change` approvals).
