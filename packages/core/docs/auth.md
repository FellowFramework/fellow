# Authentication and authorization

## Identities

An `Identity` is `{ subject, tenantId, permissions, roles, via, name? }`. It comes from one of:

- **Session cookie** (browsers). `startSession({ subject, tenantId, roles })` inside a route sets
  `fellow_session` (HttpOnly, SameSite=Lax, Secure over HTTPS). The cookie holds a random id; only its SHA-256
  is stored in `fellow_sessions`. Starting a session discards the previous one (fixation). `endSession()` logs
  out; `endSessionsOf(subject)` revokes every session (after a password change); `pruneSessions()` deletes expired ones.
- **Bearer token** (APIs, integrations). `signToken({ subject, tenantId, roles, permissions })`, HS256 with `FELLOW_SECRET`.
- **OpenID Connect**. `createOidcClient({ issuer, clientId, clientSecret?, redirectUri, userinfo? })` gives `authorizationUrl()`,
  `callback(url)` and `exchange(url)`: authorization code with PKCE (`S256`); state and nonce are single-use and kept server-side for
  10 minutes; the ID token signature, issuer and audience are verified. `clientSecret` is **optional** — omit it for public PKCE clients
  (such as Zitadel or Keycloak PKCE apps). By default (`userinfo: true`), `callback(url)` also fetches the provider's `userinfo_endpoint`
  and merges those claims (e.g. `email`, `name`, organization claims) with the verified ID token claims while preserving `sub`.
  Both `callback(url)` and `exchange(url)` reconstruct the callback URL from `redirectUri` plus the incoming query parameters,
  so HTTPS reverse proxies that terminate TLS never cause `http://` `redirect_uri` mismatches.
  Use `redirect(url.href)` in login/callback routes (see `fellow docs routes`), map the claims to a user, then call `startSession`.
- **Edge OAuth (Google & GitHub)**. `@fellowframework/core/edge` exports `createEdgeAuth` (pure Web Crypto + `fetch`,
  zero Bun/Node imports — runs identically in Cloudflare Workers and Bun) with PKCE S256 for Google and GitHub,
  HMAC-SHA256 signed `HttpOnly` cookies, open-redirect protection (`safeRedirectPath`) and `x-csrf-token` verification
  ([ADR 0026](adr/0026-edge-oauth-and-fellow-comments.md)).

`fellow make:auth` creates the `accounts` module: users (argon2id via `Bun.password`), tenant memberships,
`POST /api/accounts/session` (rate limited), `DELETE /api/accounts/session`, `GET /api/accounts/me`, the `/login`
page and tests. Pass `--oidc` (`fellow make:auth --oidc`) to scaffold the `modules/oidc` PKCE module wired to
`OIDC_ISSUER`, `OIDC_CLIENT_ID`, optional `OIDC_CLIENT_SECRET`, and `OIDC_REDIRECT_URI`, and adds the variables
`.env.example` does not list yet. It is application code: edit it. Copy the new lines to `.env` and fill them in:
`fellow doctor` reports the ones still missing.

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
changing a role takes effect immediately. Routes and pages declare `access: { permission }`.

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
