# Authentication and authorization

Server-side sessions with CSRF, signed bearer tokens, service API keys, OIDC/SSO, external JWKS/userinfo authenticators, and per-request role expansion — ready out of the box without extra auth packages.

## Identities

An `Identity` is `{ subject, tenantId, permissions, roles, via, name?, signIn? }`. It comes from one of:

- **Session cookie** (browsers). `startSession({ subject, tenantId, roles })` inside a route sets
  `fellow_session` (`HttpOnly`, `SameSite=Lax` by default, `Secure` over HTTPS). The cookie holds a random id; only its
  SHA-256 is stored in `fellow_sessions`. Starting a session discards the previous one (fixation). `endSession()` logs
  out; `endSessionsOf(subject)` revokes every session (after a password change); `pruneSessions()` deletes expired ones.
  For applications legitimately embedded inside a trusted cross-site iframe (paired with `security.frameAncestors` in
  `app.ts`), configure `session: { sameSite: 'None', partitioned: true, ttlSeconds? }` in `defineApp` — Fellow
  automatically enforces `Secure` and applies the same `SameSite` and `Partitioned` (CHIPS) attributes on `endSession()`.
- **Bearer token** (APIs, integrations). `signToken({ subject, tenantId, roles, permissions })` (HS256 with
  `FELLOW_SECRET`), tenant-scoped service API keys (`apiKeyBearer()`), or an external Bearer authenticator configured
  via `bearer` in `app.ts` (`jwksBearer`, `userinfoBearer` or a custom function; see below).
- **OpenID Connect**. `createOidcClient({ issuer, clientId, clientSecret?, redirectUri, userinfo? })` gives `authorizationUrl()`,
  `callback(url)` and `exchange(url)`: authorization code with PKCE (`S256`); state and nonce are single-use and kept server-side for
  10 minutes; the ID token signature, issuer and audience are verified. `clientSecret` is **optional** — omit it for public PKCE clients
  (such as Zitadel or Keycloak PKCE apps). By default (`userinfo: true`), `callback(url)` also fetches the provider's `userinfo_endpoint`
  and merges those claims (e.g. `email`, `name`, organization claims) with the verified ID token claims while preserving `sub`.
  Both `callback(url)` and `exchange(url)` reconstruct the callback URL from `redirectUri` plus the incoming query parameters,
  so HTTPS reverse proxies that terminate TLS never cause `http://` `redirect_uri` mismatches.
  **The login finishes only in the browser that started it.** `authorizationUrl()` sets a short-lived `HttpOnly`,
  `SameSite=Lax` cookie (`__Host-fellow_oidc_…` over HTTPS, one per attempt) on the current response, and the callback
  refuses any other browser with `400 auth.oidc_state_invalid`; without it, a callback link prepared by someone else
  would sign the victim in to the attacker's account. Two things follow: call both methods directly in route handlers
  (not inside `runAsTenant`, a job or a script, where there is no response to carry the cookie), and start the login on
  the same host as `redirectUri` (`localhost` and `127.0.0.1`, or `www.` and the bare domain, are different hosts). An
  application served on several hosts (one domain per tenant, for example) sends the person to that host first:

  ```ts
  handler: async ({ request }) => {
    const url = new URL(request.url)
    const main = new URL(config().OIDC_REDIRECT_URI)
    // `direct` marks the second pass, so a proxy that rewrites `Host` never causes a redirect loop.
    if (request.headers.get('host') !== main.host && !url.searchParams.has('direct')) {
      url.searchParams.set('direct', '1')
      return redirect(`${main.origin}${url.pathname}${url.search}`)
    }
    return redirect((await getOidcClient().authorizationUrl()).href)
  },
  ```

  With more than one web process, share the cache (`FELLOW_CACHE=postgres` or `redis`): the attempt lives there, and in the
  default `memory` a callback that reaches another process is refused as unknown, with the same `auth.oidc_state_invalid`.

  When the provider cannot be reached both methods throw `503 auth.idp_unavailable`; nothing is remembered, so the next
  attempt works as soon as the provider is back, and a callback that hit the outage can be reloaded.
  Use `redirect(url.href)` in login/callback routes (see `fellow docs routes`), map the claims to a user, then call `startSession`.
  `endSession()` ends the session here and not in the provider, where the next person at the same browser enters with one click:
  `endSessionUrl({ returnTo?, idToken? })` gives the address that ends both, or `null` when the provider has none (*Preview*). `returnTo`
  has to be registered in the provider, and `/login` is taken at the host of `redirectUri`.
- **Edge OAuth (Google & GitHub)**. `@fellowframework/core/edge` exports `createEdgeAuth` (pure Web Crypto + `fetch`,
  zero Bun/Node imports — runs identically in Cloudflare Workers and Bun) with PKCE S256 for Google and GitHub,
  HMAC-SHA256 signed `HttpOnly` cookies, open-redirect protection (`safeRedirectPath`) and `x-csrf-token` verification
  ([ADR 0026](adr/0026-edge-oauth-and-fellow-comments.md)).

`fellow make:auth` creates the `accounts` module: users (argon2id via `Bun.password`), tenant memberships,
`POST /api/accounts/session` (rate limited), `DELETE /api/accounts/session`, `GET /api/accounts/me`, the `/login`
page and tests. A role that is taken away is gone at the next request, and each account has its own attempts at the sign-in.
Pass `--oidc` (`fellow make:auth --oidc`) to scaffold the `modules/oidc` PKCE module wired to
`OIDC_ISSUER`, `OIDC_CLIENT_ID`, optional `OIDC_CLIENT_SECRET`, and `OIDC_REDIRECT_URI`, and adds the variables
`.env.example` does not list yet. It is application code: edit it. Copy the new lines to `.env` and fill them in:
`fellow doctor` reports the ones still missing. The generated `mapOidcClaims()` leaves `tenantId: null` on purpose —
never derive a session's tenant directly from a token claim; resolve it from a database mapping table so an identity
provider user or newly created organization can never pick which tenant they enter.

## A role that is taken away

*Preview.* A session keeps the roles that the sign-in saved. With `session.current` in `app.ts`, the application says on every request
what the person may do now: a role that is taken away is gone at the next one, and `null` ends the session.

```ts
import { defineApp, sql } from '@fellowframework/core'

export default defineApp({
  session: {
    current: async ({ subject, tenantId }) => {
      const [membership] = await sql<{ roles: string[] }>`
        select roles from accounts_memberships where user_id = ${subject} and tenant_id = ${tenantId}`
      return membership ?? null
    },
    ttlSeconds: 30 * 60, // ends after half an hour without use
    maxSeconds: 10 * 60 * 60, // and ten hours after the sign-in in any case
  },
})
```

- It receives the session as it was saved (`subject`, `tenantId`, `roles`, `permissions`, `name`, `method`), and giving it back keeps what it
  says: for people whose roles come from the provider of the sign-in, for example.
- It runs without a tenant, as the sign-in does. One query by a key is enough; a table with row-level security needs
  `runAsTenant(tenantId, ...)`, and costs a transaction on every request.
- Without `maxSeconds` the session ends `ttlSeconds` after the sign-in, used or not. With it, each use puts the end ahead.
- A real-time channel and the operations dashboard stay open for hours, so who is there is asked again every minute, and the stream ends when
  they may not any more. An open page alone does not count as use.
- `fellow make:auth` writes it (`currentMembership` in `modules/accounts/public.ts`).

`identity.signIn` has when the person signed in and how (`method` of `startSession`). Before what deserves to be sure of who is there (a
signature, a new password, an API key), ask for a recent one: older than that, the answer is `403 auth.sign_in_again`. Say `method`
(`'password'`, `'oidc'`) at each sign-in: a session started without it, to change the tenant of who is already in, keeps the time and the
method of the one it replaces.

```ts
export default defineRoute({ /* ... */ middleware: [recentSignIn(5 * 60)] })
```

## External Bearer tokens (`bearer` in `app.ts`)

When another service, mobile app or identity provider sends its own `Authorization: Bearer <token>`, configure `bearer`
in `app.ts` instead of working around it with `signature: 'external'`. Every route, page, real-time channel
(`/__fellow/events`), `/__fellow/knowledge.txt` and `/__fellow/ops` then runs through the normal pipeline with full
permission checks, `tenant: 'required'`, RLS, `verifyTenant`, `moduleActivation`, auditing and CSRF exemption
([ADR 0034](adr/0034-external-bearer-authenticators.md)).

### OIDC / OAuth2 JWTs (`jwksBearer`)

For providers that issue asymmetric JWT access tokens (RS256/PS256/ES256/EdDSA), use `jwksBearer`. It discovers
`jwks_uri` lazily from `<issuer>/.well-known/openid-configuration` (or takes an explicit `jwksUri`), caches and rotates
keys, enforces `issuer`, `audience`, expiry and asymmetric-only algorithms (`HS*` and `none` are rejected), and
short-circuits non-JWTs or other issuers locally without a network call:

```ts
import { defineApp, errors, jwksBearer } from '@fellowframework/core'

export default defineApp({
  bearer: jwksBearer({
    issuer: process.env.OIDC_ISSUER!,
    audience: process.env.OIDC_AUDIENCE!,
    async resolve(claims) {
      if (claims.email_verified !== true) throw errors.forbidden('accounts.email_unverified', 'Verify your email first.')
      const tenantId = await resolveTenantForOrg(claims['org_id'])
      return { subject: claims.sub, tenantId, roles: ['records.clerk'], name: claims.name }
    },
  }),
})
```

### Opaque OIDC access tokens (`userinfoBearer`)

Some OIDC providers issue opaque access tokens by default, or only expose email and organization claims on
`userinfo_endpoint`. `userinfoBearer` discovers `userinfo_endpoint` lazily (requiring the same origin as `issuer` and
HTTPS unless `allowInsecureRequests: true`), caches verified claims in `cache.global` keyed by the token's SHA-256 hash
(never the raw token; default 60 seconds), and protects the IdP from invalid-token floods:

- **Negative cache (`negativeCacheTtlSeconds`, default `15` s, `0` disables):** `401`/`403` rejections are cached under
  the same SHA-256 key so repeated calls with an expired or invalid token hit the IdP only once. `5xx` responses and
  network errors are never cached.
- **Per-IP invalid-token cap (`failureLimit`, default `{ limit: 30, window: 60 }`, `false` disables):** counts only
  distinct uncached `401`/`403` failures per client IP (valid tokens behind NAT and negative-cache hits do not consume
  quota). Exceeding the cap returns `429 rate_limit.exceeded` with `Retry-After` without calling the IdP, protecting
  both application routes and `/__fellow/*` endpoints ([ADR 0036](adr/0036-pre-auth-rate-limits-service-api-keys-and-production-openapi.md)).
- **Fast-path pre-filter (`match`):** optional `(token, request) => boolean` predicate to skip tokens belonging to
  another authenticator without touching cache, failure counters or the network.

```ts
import { defineApp, userinfoBearer } from '@fellowframework/core'

export default defineApp({
  bearer: userinfoBearer({
    issuer: process.env.OIDC_ISSUER!,
    cacheTtlSeconds: 60,
    negativeCacheTtlSeconds: 15,
    failureLimit: { limit: 30, window: 60 },
    async resolve(claims) {
      const tenantId = await resolveTenantForOrg(claims['org_id'])
      return { subject: claims.sub, tenantId, permissions: ['records.document.read'], name: claims.name }
    },
  }),
})
```

`userinfo_endpoint` does not check OAuth2 `aud` (audience): prefer `jwksBearer` when your provider can emit JWT access
tokens with `aud`, and keep the roles or permissions returned by `resolve` narrowly scoped.

### Service API keys (`apiKeyBearer`)

For who integrates with the application from another system: a credential of one tenant, with its own permissions, that you can revoke, and no
external identity provider. The application accepts them with one line, which new projects of `--template api` have:

```ts
import { apiKeyBearer, defineApp, userinfoBearer } from '@fellowframework/core'

// Local authenticators (apiKeyBearer, jwksBearer) before the remote ones (userinfoBearer):
export default defineApp({
  bearer: [apiKeyBearer({ permissionsOnly: true }), userinfoBearer({ issuer: process.env.OIDC_ISSUER!, resolve })],
})
```

From the terminal (*Preview*):

```bash
fellow apikey:create "City of X" --tenant acme --permission records.document.read --expires 90d
fellow apikey:list --tenant acme                 # what each may do, when it was last used, when it ends
fellow apikey:rotate flw_live_Ab3dEf --tenant acme   # a new one in its place: the old one stops at once
fellow apikey:revoke flw_live_Ab3dEf --tenant acme
```

The key is shown once, to who runs the command, with a request to try it. Fellow keeps only its SHA-256 and its beginning, which is how the
list shows it and how you name it (its id, or the whole key when somebody found it somewhere, also work). `--permission` and `--role` take names that
the modules declare, and refuse the others; `records.*` is every permission of a module. Without `--expires` the key does not expire, and the
command says so. When something would refuse the key, such as a module that is not active for the tenant, that is said too.

In production, or in a database of another computer, these commands wait for a person: at the terminal, or before, with
`fellow approve secrets "<command>"`, for one time. It is the command that refuses, so it holds also for an agent without hooks. Who runs it sees
the key: in production, run it yourself and not through an agent. No MCP tool makes or shows a key
([ADR 0061](adr/0061-api-keys-from-the-terminal.md)). The logs hide keys that begin with `flw_`. With a `prefix` of your own, keep them out of what you log.

From the code, for a screen where each customer makes its own:

```ts
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey } from '@fellowframework/core'

// In a route or service of the tenant (`useTenant()`):
const { key, secret } = await createApiKey({ name: 'Webmail integration', roles: ['records.clerk'], expiresInDays: 90 })
// `secret` (`flw_live_...`) is returned once.
const keys = await listApiKeys()
const replacement = await rotateApiKey(key.id)
await revokeApiKey(replacement!.key.id)
```

- **`permissionsOnly: true`** (*Preview*)**:** a key enters only where the contract names a permission. Without it, a key made with one
  permission also enters every route with `access: 'authenticated'`, which may be the one that creates keys, and listens to every channel
  without a `permission`: FW-ROUTE-017 says which they are. `false` says that this is what the application wants.
- `apiKeyBearer({ prefix?, cacheTtlSeconds?, touchLastUsed?, updateLastUsedIntervalSeconds? })` short-circuits any
  token not starting with `prefix` (`'flw_'` by default) with zero database queries, reads `fellow_api_keys` by its
  unique `key_hash` index (instant revocation across instances by default), and throttles `last_used_at` updates to
  once per minute.
- `createApiKey`, `listApiKeys`, `revokeApiKey` and `rotateApiKey` always require and scope to `useTenant()`, write
  `api_key.created` / `api_key.revoked` audit entries (never logging the secret), and `fellow_api_keys` is never
  included in `fellow tenant:export`. Daily retention (`fellow work`) prunes expired and revoked keys via
  `pruneApiKeys`.
- Code that starts to use `createApiKey`, `rotateApiKey` or `apiKeyBearer` waits for a person
  ([Access a person approved](#access-a-person-approved)).

### Custom authenticators and chaining

`bearer` accepts any `BearerAuthenticator` function `(token, request, context?) => BearerIdentity | null` — or an array
of them tried in order (for example `[apiKeyBearer(), jwksBearer(...)]`; put cheap local checks before remote ones).
Fellow's built-in `FELLOW_SECRET` HS256 tokens (`signToken` / `fellow token`) stay accepted automatically alongside
configured authenticators.

- Return `{ subject, tenantId, roles?, permissions?, name?, permissionsOnly? }` to authenticate (`roles` are expanded from installed
  manifests on every request, and `via` is `'token'`). **Never read `tenantId` from request headers, query or body**:
  derive it only from verified token claims or a server-side lookup.
- Return `null` (or `undefined`) when an authenticator does not recognize or accept the token; Fellow tries the next
  authenticator and returns `401 auth.unauthenticated` if none accepts it. A present but invalid `Authorization` header
  never falls back to the session cookie.
- Throw a `FellowError` (such as `errors.forbidden(...)`) to stop the chain and return that exact error. Provider
  outages in `jwksBearer` and `userinfoBearer` return `503 auth.idp_unavailable`.
- Reserve `signature: 'external'` on a route for third-party signed webhooks that send a non-Bearer `Authorization`
  header or require `rawBody` for HMAC verification (`fellow docs routes`).

## CSRF

Requests authenticated by the session cookie with an unsafe method must send the session's token in
`x-csrf-token`. Pages receive it as the `csrfToken` prop and `@fellowframework/vue` and `@fellowframework/react` send it
automatically. Bearer tokens are not sent by browsers on their own, so they are exempt.

## Roles and permissions

Modules declare permissions and roles in the manifest:

```ts
permissions: { 'records.document.read': 'Read documents', 'records.document.create': 'Create documents' },
roles: { 'records.clerk': { description: 'Registers documents', permissions: ['records.document.*'] } },
```

Sessions and tokens store roles; permissions are expanded from the installed manifests on every request, so
changing what a role may do takes effect immediately. Taking a role from a person does too with `session.current`. Routes and pages declare `access: { permission }`.

## Policies (per record)

```ts
export default definePolicy<Document, 'view' | 'update'>({
  name: 'records.document',
  abilities: {
    view: () => true,
    update: (identity, document) => document.owner === identity.subject && document.status !== 'archived',
  },
})
```

`policy.authorize('update', document)` throws 403 `records.document.update`; `policy.can(...)` returns a
boolean; `policy.abilitiesFor(document)` returns every ability, to send to the page for the UI.
The UI only hides actions; the server always decides.

## Access a person approved

*Preview.* An application that says `approvals: ['auth.change']` in `app.ts` is not built with more access than a person
approved. New applications say it:

```ts
import { defineApp } from '@fellowframework/core'

export default defineApp({ approvals: ['auth.change'] })
```

What was approved is in `.fellow/access.json`, which anybody can read: what each role may do, whom each route, page and
channel answers, the lines that refuse somebody, and digests of the code that signs people in, of the policies and of the
options of `app.ts` that decide access.

| It waits for a person | It does not |
|---|---|
| A new role, or one that gains a permission | A role that loses one |
| A new public route | A new route that asks for a login or a permission |
| A route that opens, asks for another permission or stops asking for the tenant | A route that starts to ask for a login |
| A line with `hasPermission`, `errors.forbidden`, `policy.authorize` or a 401 or 403 that leaves its module | One that is added |
| Code that opens a session, compares a password or issues a credential, when it changes, begins or leaves | The same code moved to another file, or a comment in it |
| A policy that changes | A new module without any of these |
| `bearer`, `middleware`, `tenancy`, `security` and the other options of `app.ts` that decide access | `loginPath`, `errorPage`, `ssr` |

- **While the code is written,** `fellow check` says what waits, as a warning (FW-APPROVAL-003). It fails with `--strict`.
- **`fellow approve`,** in a terminal, shows the same list and writes `.fellow/access.json` and `.fellow/approvals.json`. Commit both.
- **`fellow build` refuses** what is still waiting (FW-APPROVAL-001). It builds to the end first, so whoever ran it knows that
  the code compiles, and then removes `.output/`.

`.fellow/access.json` is a ceiling. The application may give less at any time, and going back to what was approved asks
nothing. Editing the file does not approve anything: it has to be the one the approval vouches for.

`fellow new` records what the template gives as the starting point. In an application that exists, the first
`fellow approve auth.change` turns the lock on, and the option in `app.ts` makes a build without the two files refuse too, as in an
image whose `.dockerignore` leaves `.fellow/` out ([deployment](deployment.md#container-dockerfile)).

It reads the code, and has the limits of that. The functions a login calls are not followed, and neither is SQL. It is a control of the
process, and not a barrier against whoever has a shell ([ADR 0054](adr/0054-what-waits-for-a-person.md)).
