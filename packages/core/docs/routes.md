# Routes

A route is an explicit contract. Nitro does the routing; Fellow enforces the contract.

```ts
import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'records.documents.get',
  method: 'GET',
  path: '/api/records/documents/:id',
  input: { params: z.object({ id: z.uuid() }) },
  output: documentSchema,
  access: { permission: 'records.document.read' },
  tenant: 'required',
  errors: ['records.document.not_found'],
  handler: ({ input }) => getDocument(input.params.id),
})
```

## Pipeline

For every request, in this order:

1. Pre-auth middleware: global and route middleware declared with `phase: 'before-auth'` — including `rateLimit({ by: 'ip' })` automatically — runs **before** authentication so IP floods never touch PostgreSQL or an external identity provider.
2. Identity: `Authorization: Bearer <token>` (HS256 with `FELLOW_SECRET`, plus any `bearer` authenticators configured in `app.ts` such as `apiKeyBearer`, `jwksBearer`, `userinfoBearer`) first, then the session cookie (see `auth`). Routes with `signature: 'external'` skip this step so third-party webhooks can send their own `Authorization` header.
3. Execution context is created (request id, identity, tenant, session), followed by post-auth global and route middleware (`phase: 'after-auth'`, the default).
4. `access`: `'public'`, `'authenticated'` (any identity) or `{ permission }`. No identity → 401 `auth.unauthenticated`. Missing permission → 403 `auth.forbidden`.
5. `tenant: 'required'` takes the tenant from the verified identity → otherwise 403 `tenant.required`. The tenant is never read from headers, query or body.
6. CSRF: requests authenticated by a session cookie with a method other than GET/HEAD/OPTIONS need `x-csrf-token` → otherwise 403 `auth.csrf_mismatch`. Bearer tokens are exempt.
7. `input.params`, `input.query` and `input.body` are parsed (any Standard Schema, see below) → otherwise 422 `validation.failed`. Bodies are JSON (`application/json` and `+json` suffixes such as `application/webhook+json`) or `multipart/form-data` (files arrive as `File`; use `z.file()`). Bodies over `maxBodyBytes` (default 1 MiB for JSON/raw, 10 MiB for multipart) → 413 `request.too_large`, refused while they arrive even when the client declares no length. A form with more than `maxFormParts` fields and files (default 1000) → 413 `request.too_many_parts`.
8. The handler runs inside the execution context (`useTenant()`, `useIdentity()`, `sql`).
9. The result is parsed through `output`. Fields not in the schema are dropped; a mismatch is a 500 `contract.output_invalid`. `status: 204` and 3xx redirects with `null` output send no body.
10. `audit`: when enabled (`true`, a custom action string, or `{ action?, resourceId? }`), successful responses are written to `fellow_audit_log`. The audited resource id defaults to `input.params.id` and falls back to `output.id` (so `POST` creation routes automatically record the created id).

**`atomic: true`** (*Preview*) puts steps 8 to 10 in one transaction: what the handler writes, its `audit` and the answer kept for a retry
(`idempotent`) are saved together, or nothing is. An answer from 400 on saves nothing either, thrown or returned, and a retry runs again. Use
it in what changes data.

- **What waits for another service** (a payment, an AI model) should not be in it: a connection and the rows it changed would wait too. Queue
  that part with `dispatch`, which a transaction holds back until it is saved.
- **What is inside `runAsTenant()`** is saved by itself and stays when the rest is undone: another tenant is another transaction. Send that
  part in a job, with the `envelope` of the other tenant. FW-ROUTE-018 says where it happens.

## Redirects

Use `redirect(location, status?)` from `@fellowframework/core` (defaults to `302`) with `output: z.null()` (for example in OIDC login/callback routes):

```ts
import { defineRoute, redirect, z } from '@fellowframework/core'

export default defineRoute({
  id: 'oidc.login.start',
  method: 'GET',
  path: '/api/oidc/login',
  output: z.null(),
  status: 302,
  access: 'public',
  tenant: 'none',
  handler: async () => redirect((await getOidcClient().authorizationUrl()).href),
})
```

You can also set headers manually with `appendResponseHeader('location', url)` alongside `status: 302` and `output: z.null()`.

## Headers of the response

- `setResponseHeader(name, value)` puts a header in the place of the one Fellow sends or an earlier call wrote (*Preview*): the `cache-control`, the `content-security-policy` or the `x-frame-options` of one route. It is about the answer of the handler, so if the route fails, or answers with 400 or more, that goes out without it: nobody keeps an error for an hour.
- `appendResponseHeader(name, value)` adds to what is there: for `vary`, and for `set-cookie`, which `setResponseHeader` refuses because it would take out the session. A header that takes one value, sent twice, is read as one of the two, or as none.
- **`Cache-Control`:** what is not public, what a public route answers to somebody signed in and what sets a cookie go out with `private, no-cache`: no cache on the way keeps a copy, and the browser asks before using its own. A public answer goes out as the route says. Say another with `setResponseHeader('cache-control', …)`.
- A retry answered by its `Idempotency-Key` has the status and the body that were kept, and not the headers of either function.
- The security headers of every response are in `app.ts` (`security`).

## Public routes (`access: 'public'`)

A route anyone may call without logging in, such as a contact form, a guest check-in or a badge lookup, declares
`access: 'public'` and `tenant: 'none'` (a public route cannot require a tenant: FW-ROUTE-010). Without a login
there is no identity to count, so limit requests **per client IP**:

```ts
import { defineRoute, rateLimit, z } from '@fellowframework/core'

export default defineRoute({
  id: 'meetings.checkin.create',
  method: 'POST',
  path: '/api/meetings/checkin',
  input: { body: z.object({ code: z.string().length(8), name: z.string().min(1).max(120) }) },
  output: z.object({ ok: z.boolean() }),
  access: 'public',
  tenant: 'none',
  middleware: [rateLimit({ limit: 30, window: 60, by: 'ip' })],
  handler: async ({ input }) => checkIn(input.body), // the service finds the tenant from the code
})
```

`fellow make:route <module>.<resource>.<action> --public [--limit 30]` writes this route (no permission is added to
the manifest) and a test that calls it anonymously and proves the 31st request in a minute from one IP gets `429`
while another IP is unaffected. Behind a reverse proxy, set `FELLOW_TRUST_PROXY` (see [Middleware](#middleware)):
otherwise every visitor shares the proxy's IP and its budget. Validate every field in `input` and return only what a
stranger may see; when the work belongs to a tenant, resolve it in the service (from a code, a signed token) and run
it with `runAsTenant`.

## External signed webhooks (`signature: 'external'`)

Third-party webhooks often send a non-Bearer `Authorization` header (such as a provider JWT), a custom `content-type` (such as `application/webhook+json`), and require the exact raw body bytes to verify an HMAC or JWT signature. Declare `signature: 'external'` with `access: 'public'` and `tenant: 'none'` (enforced by `FW-ROUTE-012`; satisfies `FW-ROUTE-005` without `input.body`):

```ts
import { defineRoute, errors, z } from '@fellowframework/core'

export default defineRoute({
  id: 'video.webhook.receive',
  method: 'POST',
  path: '/api/video/webhook',
  signature: 'external',
  output: z.object({ ok: z.boolean() }),
  access: 'public',
  tenant: 'none',
  handler: async ({ request, rawBody }) => {
    const authHeader = request.headers.get('authorization') ?? ''
    if (!verifyProviderSignature(rawBody ?? '', authHeader)) {
      throw errors.unauthenticated('Invalid webhook signature.')
    }
    const event = JSON.parse(rawBody ?? '{}')
    await handleVideoEvent(event)
    return { ok: true }
  },
})
```

Fellow still enforces `maxBodyBytes` (413 on oversized payloads), supplies `rawBody` directly to the handler, and passes a fresh `request` whose body has not been consumed (so `await request.text()` also works).

For APIs authenticated with an external `Authorization: Bearer <token>` (OIDC/OAuth2 JWTs, opaque access tokens or API keys), do **not** use `signature: 'external'`: configure `bearer` in `app.ts` (`jwksBearer`, `userinfoBearer` or a custom `BearerAuthenticator` — see `fellow docs auth`) so routes keep full `access`, `tenant: 'required'`, RLS and audit enforcement.

## Schemas: Zod by default, any Standard Schema accepted

Generators and examples write Zod: compiled on the server it is within about 15% of the fastest library in a
route, it is the cheapest for the type checker (which `fellow check` runs on every agent iteration), coding agents know it best
and the official MCP SDK is built on it ([why Zod stays the default](adr/0019-standard-schema-compiled-zod.md#why-zod-stays-the-default)). `input.params`, `input.query`, `input.body` and `output` accept any
[Standard Schema](https://standardschema.dev) that validates synchronously, so ArkType or Valibot work too
([ADR 0019](adr/0019-standard-schema-compiled-zod.md)):

```ts
import { type } from 'arktype'

export default defineRoute({
  // ...
  input: { body: type({ title: '1 <= string <= 200' }) },
  output: type({ id: 'string.uuid', title: 'string', '+': 'delete' }), // '+': 'delete' drops undeclared keys
})
```

- On the server, Zod schemas are compiled on their first use (`z.compile`): same results, several times faster.
  `FELLOW_ZOD_COMPILE=0` turns it off.
- Validation issues keep Fellow's shape (`path`, `code`, `message`); `code` is the library's own.
- OpenAPI 3.2.1 (`fellow openapi`) and agent context need JSON Schema: Zod and ArkType provide it; wrap Valibot schemas with
  `toStandardJsonSchema` from `@valibot/to-json-schema`. Otherwise the schema is documented as `{}` (any value).
- Make an ArkType `output` drop undeclared keys (`'+': 'delete'`) and a Valibot one use `v.object` (which strips)
  rather than `v.looseObject`, so fields outside the contract never leave the server.
- `validate(schema, value)` from `@fellowframework/core` runs any of them with the same rules.

Every response carries `x-request-id` and the security headers (`x-content-type-options: nosniff`,
`x-frame-options: SAMEORIGIN`, `referrer-policy: strict-origin-when-cross-origin`).

To embed an application in a trusted portal iframe or customize headers, configure `security` in `app.ts`:

```ts
export default defineApp({
  security: {
    frameAncestors: ["'self'", 'https://portal.example.com'], // emits CSP frame-ancestors and omits X-Frame-Options
  },
  session: {
    sameSite: 'None',
    partitioned: true, // CHIPS cookie (automatically sets Secure)
  },
})
```

`frameAncestors` also accepts `'none'` (`x-frame-options: DENY` + `frame-ancestors 'none'`) and `'self'` (`SAMEORIGIN` +
`frame-ancestors 'self'`); `security.headers` overrides or removes (`false`) individual headers.

### HSTS and Content-Security-Policy

Fellow sends neither by default, because both can lock people out: HSTS makes browsers refuse plain HTTP for as long as
it says, and a policy blocks every script, image or connection it does not name. Turn them on in production:

```ts
const csp = [
  "default-src 'self'", // connections (API, real-time channels), fonts and frames
  "script-src 'self'", // stops injected scripts: pages carry their data as JSON, never as inline code
  "style-src 'self' 'unsafe-inline'", // `style` attributes and transitions of components
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

export default defineApp({
  security: {
    frameAncestors: 'self', // added to the policy
    headers:
      process.env.NODE_ENV === 'production'
        ? { 'strict-transport-security': 'max-age=31536000', 'content-security-policy': csp }
        : {}, // `fellow dev` reloads through inline scripts
  },
})
```

The pages of the `saas` template render under this policy with no violation. Add the hosts your pages use: object storage
in `img-src`, an analytics script in `script-src` and `connect-src`, a single sign-on page in `form-action` when a form
submits to a route that redirects there. To try a policy without blocking anything, send it as
`content-security-policy-report-only` first and watch the browser console. Start HSTS with a short `max-age` (`300`),
and add `includeSubDomains` only when every subdomain answers over HTTPS.

## Serving OpenAPI 3.2.1 in production (`/__fellow/openapi.json`)

The build generates the OpenAPI 3.2.1 contract from your route contracts and bundles it into `.output/` (and compiled
binaries). Enable `GET /__fellow/openapi.json` in `app.ts` (disabled by default — returns `404`):

```ts
export default defineApp({
  openapi: {
    access: 'authenticated', // default; or 'public' / { permission: 'docs.openapi.read' }
    servers: [{ url: 'https://api.example.com' }],
    include: ['/api/open/**'], // optional glob allowlist; prunes unreferenced schemas
    exclude: ['/api/open/internal'], // optional glob denylist applied after include
  },
})
```

For custom routes that serve a filtered contract from `getOpenApiDocument()`, reuse `filterOpenApiDocument(doc, { include, exclude })` from `@fellowframework/core`.

## Middleware

```ts
import { defineMiddleware, rateLimit } from '@fellowframework/core'

export const audit = defineMiddleware('records.audit', async ({ request, identity, params }, next) => {
  const response = await next()
  console.info(request.method, identity?.subject, params, response.status)
  return response
})

export const normalizeCode = defineMiddleware(
  'records.normalize',
  async ({ params, input }, next) => {
    // Runs after access, tenant, CSRF and input validation (`input` and `params` are validated).
    return next()
  },
  { phase: 'after-input' },
)

export default defineRoute({ /* ... */ middleware: [rateLimit({ limit: 10, window: 60 }), audit, normalizeCode] })
```

Middleware supports three phases via `defineMiddleware(name, handle, { phase })`:
- `'before-auth'`: before `resolveAuth` (IP rate limits; `identity` is `null`; `params` are raw path params).
- `'after-auth'` (default): after `resolveAuth`, before access/tenant/input validation (`params` are raw path params).
- `'after-input'`: after access, tenant, CSRF and input validation (`input` and `params` carry the validated values).

`rateLimit({ limit, window, by?, name?, beforeAuth? })` is a fixed window on the cache store (with several web processes, share it: `FELLOW_CACHE=postgres`),
keyed by identity when authenticated or by client IP otherwise; exceeding it gives 429 `rate_limit.exceeded` with
`Retry-After`. When `by: 'ip'` is set, `rateLimit` automatically runs in the `before-auth` phase so invalid-token
floods are cut off before `resolveAuth` calls PostgreSQL or an external IdP (pass `beforeAuth: false` to override, or
`defineMiddleware(name, handle, { phase: 'before-auth' })` for custom pre-auth middleware). A list counts each combination, and may have
fields of the input (*Preview*): `by: ['ip', 'body.email']` gives each account its own attempts, so a whole office signs in from one address.
Keep a wider limit `by: 'ip'` beside it. The client IP comes from
the socket. Behind a reverse proxy, set `FELLOW_TRUST_PROXY` to the number of proxies every request passes through
(`true` is one): the IP is then read from the right of `X-Forwarded-For`, where those proxies append what they saw,
so entries a client writes on its own (to the left) never change its rate-limit counter or the audit IP.

## Non-JSON responses, trailing slashes and HTML 404

- **Non-JSON routes (`contentType`):** set `contentType` on `defineRoute` (for example `contentType: 'application/xml; charset=utf-8'` with `output: z.string()` for `/sitemap.xml`, or `'text/plain; charset=utf-8'` for `/robots.txt`). Strings and `Uint8Array` outputs are written directly without JSON serialization, and `fellow openapi` emits the declared media type. `appendResponseHeader('content-disposition', 'attachment; filename="report.csv"')` in the handler names the download.
- **Streams and images of more than one type:** a route whose `contentType` is not JSON may return a `Response`, with `output: z.instanceof(Response)`. Its status, headers and body go out as they are (`contentType` is only the default and what OpenAPI shows), after authentication, tenant, CSRF and input validation. See `fellow docs ai` for a streaming route. A `Response` from any other route would skip the output contract, so it answers `500 contract.output_invalid` and the log says what to return instead.
- **Trailing slashes (`trailingSlash`):** set `trailingSlash: 'strip' | 'add' | 'ignore'` (default `'ignore'`) in `defineApp` to 301-redirect `GET`/`HEAD` URLs consistently while leaving `/`, non-GET methods and dotted filenames untouched.
- **Catch-all HTML 404:** when a non-API `GET`/`HEAD` route (outside `/api/`, `/_fellow/`, `/__fellow/`) throws a 404 error (`errors.notFound()`) and the browser sends `Accept: text/html`, Fellow renders the application's HTML 404 error page (`errorPage`, matching `nitro-error.ts`) while API and JSON clients keep receiving JSON errors.
- **Feature flags without a tenant:** `flag: '<module>.<flag>'` on a route or page works both with a tenant and on `tenant: 'none'` public routes (reading the global `tenant_id IS NULL` row or the flag's declared `default`).

## Files

For stored user files, return a temporary URL from `storage.temporaryUrl(path)` in a JSON route output rather than
streaming large files through a handler, and let the browser fetch it from there. On S3 it is a presigned bucket URL; on the local disk and other disks it is a
Fellow URL (`/__fellow/files/...`) signed with `FELLOW_SECRET` and served with safe headers. Authorization stays in
the route that returns the URL ([ADR 0031](adr/0031-files-reach-the-browser-through-signed-urls.md), `fellow docs services`).

## Errors

Every error response has the same shape:

```json
{ "error": { "code": "records.document.not_found", "message": "Document not found.", "requestId": "..." } }
```

Throw domain errors with `errors.notFound(code, message)`, `errors.conflict(code, message)` or
`new FellowError(code, message, { status })`. Unexpected errors are logged with the request id
and returned as a generic `internal.error`; internal details never reach the client.

## Permissions

Granted permissions support wildcards: `*` and `records.document.*`.
Every permission used by a route must be declared in the module manifest. `fellow make:route` adds one named after
the route (`records.documents.export` → permission `records.documents.export`); to guard a new route with a
permission the module already has, pass it: `fellow make:route records.documents.export --permission
records.document.read`. The generator checks that `module.ts` declares it and leaves the manifest unchanged.

## Limitations

- Adding or removing a route file makes `fellow dev` regenerate `src/fellow.gen.ts` and restart Nitro automatically; so
  does adding or removing a module manifest, listener, job, workflow, schedule or channel, and so does a saved contract
  that says another `id`, `method`, `path` or `component`. When one of them comes from a constant of another file, save
  the route too.
- A route that is not finished yet (no `handler`, no `access`) answers with an error while `fellow dev` runs, and the
  terminal says what it lacks. `fellow build` refuses it.
