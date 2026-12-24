# Testing

Tests run with `bun test` and call routes through the full pipeline, without an HTTP server.

```ts
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => { app = await createTestApp({ migrate: true }) })
afterAll(() => app.close())

test('records.documents.get never crosses tenants', async () => {
  const alice = testIdentity({ permissions: ['records.document.*'] })
  const bob = testIdentity({ permissions: ['records.document.*'] })
  const created = await app.call('records.documents.create', { identity: alice, body: { title: 'A', status: 'open' } })
  const response = await app.call('records.documents.get', { identity: bob, params: { id: created.body.id } })
  expect(response.status).toBe(404)
})
```

- `app.call(routeId, { identity, params, query, body, headers, ip })` returns `{ status, headers, body, bytes }`: `body` is the parsed JSON or the text, `bytes` the response as sent (an image or a PDF).
- `app.request(method, path, init)` dispatches a raw HTTP request through path matching using the same specificity rules as Nitro's `rou3` router (static segments > `:param` > `*` > `**` catch-alls). It also serves `/__fellow/openapi.json`, `/__fellow/knowledge.txt`, and `storage.temporaryUrl` links (`/__fellow/files/...`, on the in-memory disk), so a test can follow the URL a route returns: `(await app.request('GET', body.url)).body`.
- `testIdentity()` creates an identity in a fresh random tenant id, so tests do not need to clean the database
  and can run against a shared development database. `testIdentity({ name: 'Ana' })` keeps the display name, for
  routes that show `identity.name`.
- That random tenant id is not a row of `fellow_tenants`. When a test needs a real tenant row (for retention, schedules
  or `tenancy.requireRegistered`), prefer `const tenant = await app.createTenant({ activate?: true | ['records'] })`:
  `app.close()` automatically removes every tenant created through `app.createTenant()` (and its `fellow_*` metadata) so
  test tenants never pile up in the local database. In retention tests you can also scope to specific tenants with
  `runRetention(project, { tenantIds: [tenant.id] })` (or `applyRetention(modules, { tenantIds })`).
- Omit `identity` for an anonymous call. When `identity` is omitted and `headers` includes `Authorization` or `Cookie`, `app.call()` runs `resolveAuth` (including any `bearer` authenticators configured in `app.ts`); pass `identity: null` explicitly to bypass header authentication.

## Jobs, and tests in parallel

`runJobs()` runs the jobs this test process dispatched, and only those: `createTestApp()` keeps them in queues of its
own (`app.close()` deletes what is left). A `fellow work` running on the same database does not take them, and a test does
not run jobs left by another. A test that hands work to another process asks for the real queues with
`createTestApp({ sharedQueues: true })`.

`fellow check --tests --parallel` starts one process per CPU core, all on **the same database**. Fellow splits the free
connections of the server among them (`FELLOW_DB_POOL_MAX`, unless you set it) and starts fewer processes when there are
not enough. What your tests share is yours to separate: use a random tenant (`testIdentity()`), not a fixed one, and
never clean up with a condition that matches the rows of another file, such as every account at `@example.test`.

When PostgreSQL does run out of connections, the run is reported as `infrastructure` (`FW-ENV-005`, exit code 3), not as
wrong code: change the environment and rerun before touching the code.

## Module activation in tests

When `app.ts` sets `moduleActivation: true` and tests run against a database (`migrate: true` or `DATABASE_URL` set), `createTestApp()` **respects `app.ts`** so tests fail with `404` if a non-core module was not activated — matching the real server.

- Use `await app.activate(tenantId, 'records')` (or `await app.activate(tenantId)` for all non-core modules) to activate modules for a test tenant.
- Mark always-on modules `core: true` in `module.ts`, or pass `createTestApp({ moduleActivation: false })` only when testing a module in isolation.
- `app.checkIsolation({ module?, seed(tenantId), bodies?, markers?, verify?, skip?, reportOnly? })` fails the test when another tenant reaches the seeded data (`reportOnly: true` returns the leaks instead). It automatically activates non-core modules for both test tenants when `moduleActivation: true` is enabled. Pass `module` to limit the check to one module's routes; `fellow make:isolation <module>` generates this test using a local factory when one exists, or a custom `seed(tenantId)` template for route-only integration modules without factories.

## Configuration in tests (`config.reset()`)

`getEnv()` and each module's `defineConfig` keep the first values they read. `createTestApp()` clears both, so a
variable set before it is seen. A test that changes a variable after the app exists clears the module's cache
itself, or the old value stays:

```ts
import config from '../config' // modules/billing/config.ts

test('charges in the sandbox when BILLING_MODE is sandbox', async () => {
  process.env.BILLING_MODE = 'sandbox'
  config.reset() // without it, config() returns the value an earlier test read
  const response = await app.call('billing.charges.create', { identity, body: { amount: 100 } })
  expect(response.body.sandbox).toBe(true)
})
```

`config.check()` returns the problems without throwing or caching, the same check `fellow doctor` runs for every
module. For the framework variables (`FELLOW_SECRET`, `DATABASE_URL`) call `resetEnv()` from
`@fellowframework/core`.

## Sessions and cookies (`app.agent()`)

Use `app.agent({ ip? })` for browser-like multi-request flows with an automatic cookie jar (session login, CSRF verification, logout):

```ts
const agent = app.agent()
const login = await agent.request('POST', '/api/accounts/session', { body: { email, password } })
expect(login.status).toBe(200)

// Session cookie is sent automatically on follow-up requests:
const me = await agent.request('GET', '/api/accounts/me')
expect(me.status).toBe(200)

// Unsafe session requests require the CSRF token returned at login:
const logout = await agent.request('DELETE', '/api/accounts/session', {
  headers: { 'x-csrf-token': login.body.csrf_token },
})
expect(logout.status).toBe(204)
```

## Testing background jobs (`runJobs()`)

Drain queued jobs synchronously inside tests with `runJobs()` from `@fellowframework/core` (no separate `fellow work` process needed):

```ts
import { dispatch, runAsTenant, runJobs } from '@fellowframework/core'
import indexDocument from '../jobs/document.index'

await runAsTenant(tenantId, () => dispatch(indexDocument, { id }))
const result = await runJobs({ queues: ['default'], max: 10 })
expect(result).toMatchObject({ processed: 1, completed: 1, dead: 0 })
```

## What to test for every route

Success, invalid input (422), anonymous (401), missing permission (403) and cross-tenant access.
`fellow make:resource` generates all of them. A route no test mentions raises warning `FW-TEST-001`.

## Running

- `fellow test [bun test args]`: runs tests. When `.env.test` exists in the project root, its variables override
  values that Bun loaded from `.env` (while explicit shell overrides like `DATABASE_URL=... fellow test` still win).
  Exit 1 means tests failed (code); exit 3 means they could not run (environment, e.g. database unreachable).
- `fellow check --tests`: architecture rules, the type checker (TypeScript 7.1 of the application), the comparison of the code with the database (`fellow docs diagnostics`) and tests in one command; add `--affected` during agent iteration loops to run only affected tests.
