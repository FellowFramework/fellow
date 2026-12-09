# ADR 0034 — External Bearer authenticators and credential-issuing approval detection

**Status:** accepted. **Date:** 2026-12-09.

## Context

- `resolveAuth` only verified `Authorization: Bearer <token>` JWTs signed with `FELLOW_SECRET` (`HS256`, `iss: 'fellow'`).
  Applications integrating with an external identity provider (OIDC/OAuth2 providers issuing JWKS JWTs or opaque
  access tokens) or another internal product had no hook to authenticate external Bearer tokens inside Fellow's
  request pipeline.
- The only workaround was declaring `signature: 'external'` (`access: 'public'`, `tenant: 'none'`, `FW-ROUTE-012`),
  which was built for third-party signed webhooks that need `rawBody`. Using it for APIs disables `access`,
  `tenant: 'required'`, automatic RLS binding, `verifyTenant` (suspended/unregistered tenant checks),
  `moduleActivation`, `audit` actor attribution, `idempotent`, OpenAPI security metadata, and framework endpoints
  (`/__fellow/events`, `/__fellow/knowledge.txt`, `/__fellow/ops`). Alternatively, an application had to write a
  token-exchange route calling `signToken`, adding a round-trip and minting extra credentials.
- In the same workflow, a newly added route calling `signToken` (with `signature: 'external'`) in a non-`accounts`
  module passed `fellow task:evidence` as `complete` without requiring `fellow approve auth.change`, because
  `requiredApprovals` inspected only contract modifications and English file-name patterns (`modules/accounts/**`,
  `*auth*`, `*session*`, `*policy*`, `app.ts`) rather than credential-issuing code.

## Decision

### 1. External Bearer authenticators (`bearer` in `defineApp`)

- `AppDefinition` (`app.ts`) accepts `bearer?: BearerAuthenticator | BearerAuthenticator[]`.
- A `BearerAuthenticator` is `(token: string, request: Request) => Promise<BearerIdentity | null | undefined> | BearerIdentity | null | undefined`,
  where `BearerIdentity` is `{ subject, tenantId, roles?, permissions?, name? }`.
- In `resolveAuth(request)`:
  - `Authorization` headers are parsed strictly as `Bearer <token>` (case-insensitive scheme, single token). A present
    but invalid header never falls back to the session cookie.
  - When `bearer` authenticators are configured, Fellow still accepts its own `HS256` (`iss: 'fellow'`) tokens when
    `FELLOW_SECRET` is set (checked via a local fast-path so external JWTs and opaque tokens never run HMAC
    verification), keeping `fellow token` and operational tooling working.
  - Configured authenticators run in order: returning `null`/`undefined` passes to the next authenticator (or ends in
    `401 auth.unauthenticated`); returning a `BearerIdentity` validates `subject`/`tenantId` and builds an `Identity`
    via `buildIdentity` (`via: 'token'`), expanding `roles` from installed manifests; throwing a `FellowError` (such as
    `403` for an unverified email) stops the chain and propagates that error.
- Two ready-made helpers ship in `@fellowframework/core`:
  - `jwksBearer(options)`: verifies asymmetric JWTs (`RS*`, `PS*`, `ES*`, `EdDSA` only; rejects `HS*` and `none`)
    against an OIDC/OAuth2 provider's JWKS (explicit `jwksUri` or lazy OIDC discovery with issuer validation and
    failure recovery), enforcing `issuer`, `audience` (required unless explicitly `false`), `exp` and optional `typ`.
    Pre-filters non-JWTs and other issuers locally before touching the network.
  - `userinfoBearer(options)`: verifies OIDC access tokens (including opaque tokens) against `userinfo_endpoint`
    (explicit or lazily discovered, enforcing same-origin with `issuer` and HTTPS unless `allowInsecureRequests: true`),
    caching verified claims in `cache.global` keyed by SHA-256 of `${issuer}\0${token}` (never storing raw tokens).
  - Both helpers return `null` on token rejection (`401`) and throw `503 auth.idp_unavailable` when the provider
    cannot be reached, running `resolve(claims, request)` outside the verification `try/catch` so domain errors
    propagate cleanly.
- `app.call()` in `@fellowframework/core/testing` now runs `resolveAuth` whenever `identity` is omitted and
  `Authorization` or `Cookie` headers are passed (explicit `identity: null` still overrides).
- `signature: 'external'` remains unchanged and dedicated to raw-body third-party webhooks.

### 2. Code-level `auth.change` detection in `requiredApprovals`

- `requiredApprovals` inspects created and modified non-test source files (comments stripped) for credential issuance
  and authentication boundaries: `signToken`, `startSession`, `createOidcClient`, `createEdgeAuth`, `jwksBearer`,
  `userinfoBearer`, `buildIdentity`, `definePolicy` and `signature: 'external'`.
- Created and modified routes are traced through local imports (following only the specific imported symbols across
  another module's `public.ts`, so unrelated re-exports never cause false positives) to catch routes calling an
  existing service that invokes `signToken` or `startSession`.
- Policy directory paths (`**/policies/**`) and `kind === 'policy'` contract changes also trigger `auth.change`, and
  `fellow approve` applies `withoutIgnored` to the task baseline so its approval digest always matches `task:evidence`.

## Consequences

- Routes, pages, SSE channels (`/__fellow/events`), `/__fellow/knowledge.txt` and `/__fellow/ops` all authenticate
  external Bearer tokens through one pipeline while retaining permissions, RLS, `verifyTenant`, `moduleActivation`,
  auditing, idempotency and CSRF exemption.
- Configuring `bearer` in `app.ts` automatically requires `auth.change` approval.
- `userinfo_endpoint` does not enforce OAuth2 `aud` (audience): applications using `userinfoBearer` should prefer
  `jwksBearer` when the provider can issue JWT access tokens with `aud`, and otherwise grant least-privilege roles or
  permissions in `resolve`.
- Any task adding or editing code that mints tokens/sessions or bypasses `Authorization` via `signature: 'external'`
  now pauses in `awaiting-approval` until a human runs `fellow approve auth.change <task>`.

## Evidence

- `packages/core/tests/bearer.test.ts` (`defineApp({ bearer })`, role expansion, coexistence with `signToken`,
  `jwksBearer` with simulated OIDC/JWKS server and outage recovery, `userinfoBearer` with same-origin enforcement and
  SHA-256 caching, framework handlers and `createTestApp` / `app.call`).
- `packages/cli/tests/agent.test.ts` (`signToken`, `startSession`, `signature: 'external'`, transitive service tracing
  through `public.ts` without false positives, test files excluded, `policies/` and digest invalidation).
