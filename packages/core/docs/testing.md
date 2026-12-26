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
  `app.close()` automatically removes every tenant created through `app.createTenant()` (with its `fellow_*` metadata,
  events and workflows) so test tenants never pile up in the local database. In retention tests you can also scope to specific tenants with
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
wrong code: change the environment and rerun before touching the code. The same goes for a variable that the application asks for and nobody set, such as `DATABASE_URL`: `environment`, with its name (`FW-ENV-002`, exit code 3).

## Module activation in tests

When `app.ts` sets `moduleActivation: true` and tests run against a database (`migrate: true` or `DATABASE_URL` set), `createTestApp()` **respects `app.ts`** so tests fail with `404` if a non-core module was not activated — matching the real server.

- Use `await app.activate(tenantId, 'records')` (or `await app.activate(tenantId)` for all non-core modules) to activate modules for a test tenant.
- Mark always-on modules `core: true` in `module.ts`, or pass `createTestApp({ moduleActivation: false })` only when testing a module in isolation.
- `app.checkIsolation({ module?, seed(tenantId), bodies?, markers?, verify?, skip?, reportOnly? })` fails the test when another tenant reaches the seeded data (`reportOnly: true` returns the leaks instead). It automatically activates non-core modules for both test tenants when `moduleActivation: true` is enabled. Pass `module` to limit the check to one module's routes; `fellow make:isolation <module>` generates this test using a local factory when one exists, or a custom `seed(tenantId)` template for route-only integration modules without factories.

## Contracts checked with drawn values (`app.checkContracts()`)

*Preview* until the release candidate ([ADR 0051](adr/0051-contracts-checked-with-drawn-values.md)).

`app.checkContracts()` calls every route of a module with values nobody chose and compares each answer with the contract.
You write it once per module, and routes added later are covered:

```bash
bun add -d fast-check
fellow make:contracts records
```

```ts
test('the routes of records keep their contracts', async () => {
  await app.checkContracts({
    module: 'records',
    // Rows that exist, by the name of the path parameter, query or body field that points to them.
    seed: async (tenantId, route) => {
      const document = await documentFactory.create()
      if (route === 'records.documents.decide') await sendForReview(document.id)
      return { id: document.id }
    },
  })
}, 120_000)
```

| Call | What must hold |
|---|---|
| Input the contract accepts | Never 5xx, and the answer matches `output` |
| Input the contract refuses | 4xx, and the handler does not run |
| Nobody signed in, without the permission, without a tenant | 4xx, and the handler does not run |
| The same `Idempotency-Key` twice (`idempotent: true`) | The first answer, and the handler does not run again |

Every field is tried at its limits, one at a time: empty, blank, as long as allowed, with quotes, accents and markup, the
ends of a number, each choice, `null`, left out, a day that does not exist where a pattern lets it through. The rest of
the input is the plainest one the route takes. When the route refuses a limit for a reason of its own, such as a name
already in use, the limit goes into other inputs. Then 25 drawn inputs look for the combinations nobody lists.

A failure prints the input that shows it, with nothing the contract can do without, the error the answer hides and the
text that repeats only that case. This one comes from a service that trims the title, under a contract that accepts a
blank one:

```
2 of 6 route(s) do not keep their contract:
- records.documents.create the answer does not match `output`
    body: {"title":" ","status":"%"}
    cause: title: Too small: expected string to have >=1 characters
    repeat this case: replay: 'records.documents.create -1455425243 limit:0.1.0'
- records.documents.list the answer does not match `output`
    query: {"limit":"100"}
    cause: items.29.title: Too small: expected string to have >=1 characters
    repeat this case: replay: 'records.documents.list -1455425243 limit:0.1.0'
```

The second failure is what users see: one blank title, and the list answers 500 to everybody from then on.

| Option | What it is for |
|---|---|
| `seed(tenantId, route)` | Creates rows and returns their ids by name. It runs for each route, and again when a case changed the rows, so use random values where they must be unique |
| `identity(tenantId, route)` | Who calls, when a route needs a user that exists: `() => ({ subject: user.id })`. By default, a made-up user with every permission |
| `headers` | Headers of every call, such as `origin` |
| `bodies` | The body of a route, by route id, when it cannot be drawn: an upload, a rule JSON Schema does not express |
| `skip` | Route ids to leave out, such as the ones that call an AI provider |
| `cases` | Drawn inputs per route, on top of the limits. Default: 25 |
| `replay` | Repeats one case, with the text a failure prints |
| `reportOnly` | Returns the report instead of failing the test |

It returns `{ tenant, checked, notVerified, undeclared, failures }`. Read `notVerified`: it names each route that was not
checked, or only in part, and what is missing. A route whose cases all answered 404 or 409 is there, because its answer
was never compared with `output`; creating the row it needs in `seed` solves it. `undeclared` lists the domain errors a
route answered with and does not declare in `errors`. They fail nothing.

`fellow test` says it in words, because a green run says nothing of a route that refused every case it received:

```
Tests: 1/1 passed (pass)
Contracts: 5/6 route(s) verified, with 214 drawn case(s). Not verified, or only who may call and what is refused:
  records.documents.approve: no case succeeded (31 × 409 records.document.not_waiting), so its answer was never compared with `output`: create what it needs in `seed`, which receives the route id
```

`fellow check --tests` gives the count. A broken contract comes from both as an error in the file of the route, with the
input, the cause and the `replay` that repeats the case: the next run draws other values, and may well pass.

While the check runs, `fetch` refuses every address outside this computer, so drawn values reach nobody's service. To
check a route that calls one, replace `fetch` in the test with what the service answers. Clients that do not use `fetch`
(SMTP, another database) are not stopped: point them to a test server or use `skip`.

**When it fails, the contract usually says less than the code needs.** Say it in the contract, and the answer becomes a
422 that names the field:

| The contract says | The code needs |
|---|---|
| `z.string().min(1)`, and the service trims | `z.string().trim().min(1)`, in this order: with `.min(1).trim()`, a blank is accepted and stored empty |
| `z.number().int()`, for an `integer` column | `z.int32()` |
| A date as `z.string().regex(…)` | `z.iso.date()`: the expression accepts `0000-00-00` |
| An id as `z.string()` | `z.uuid()` |
| `z.string().min(2)`, for a column with `char_length(…) >= 2` | `.refine((text) => [...text].length >= 2)`: a rare letter ("𠮷") is two for `min` and one for PostgreSQL |

It checks the contract, not the business: a route that answers 200 with the wrong total passes. That is why FW-TEST-001
still asks for a test that names the route. Pages, jobs and workflows are not part of it.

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
`fellow make:resource` generates all of them. A route no test mentions raises warning `FW-TEST-001`. For values you would
not think of there is the test of contracts, which the generators write with the first route of a module when the project has
`fast-check`, as new ones do. It calls every route, so a module that already had some gets it only from `fellow make:contracts`:
its author knows which ones charge or send something, and leaves them out in `skip`.

## What a change has to pass

In a new project, `bun run check` is `fellow check --strict --tests`: rules, types, linter, written secrets, the comparison with the database and
the tests, and a warning fails it. `.github/workflows/ci.yml` runs the same for each pull request, on a PostgreSQL 19 of its own, with a role
that row-level security applies to, and then builds. `fellow make:ci` writes both in an older project:

```bash
fellow make:ci                                      # .github/workflows/ci.yml, and [lint] in bunfig.toml
bun add -d fast-check && fellow make:contracts records
```

The file is yours to edit. It goes to the top of the repository, which is where GitHub reads it: an application in `apps/api` gets
`api.yml`, which runs there, and one in `shop/api` too gets `shop-api.yml`. A `ci.yml` that somebody else wrote stays as it is, and this one is `fellow.yml`; neither
cancels the other. What `bunfig.toml` says stays too: the rules go below it. The image of PostgreSQL has the extensions that the migrations create, and the command says which one it does not know where to find. In another CI, do the same steps: a role with `nosuperuser nobypassrls`, `fellow migrate`, `bun run check`, `fellow build`.

In a new project the tables belong to a second role, which only the step of `fellow migrate` has, and the tests run without it as the application does (`fellow docs deployment`, "Two roles"). `fellow make:ci` does the same in an application whose
`.env.example` names `FELLOW_MIGRATE_DATABASE_URL`.

## Running

- `fellow test [bun test args]`: runs tests. When `.env.test` exists in the project root, its variables override
  values that Bun loaded from `.env` (while explicit shell overrides like `DATABASE_URL=... fellow test` still win).
  With another `DATABASE_URL`, the `FELLOW_MIGRATE_DATABASE_URL` and `DATABASE_DIRECT_URL` of `.env` are left out: they lead to the first one.
  Exit 1 means tests failed (code); exit 3 means they could not run (environment, e.g. database unreachable).
- `fellow check --tests`: architecture rules, the type checker (TypeScript 7.1 of the application), the comparison of the code with the database (`fellow docs diagnostics`) and tests in one command; add `--affected` during agent iteration loops to run only affected tests.
- `--aot`, in both: compiles the tests and the code they import to machine code, as `fellow build` does, and runs that (*Preview*; experimental in Bun). What differs from the interpreter shows here, and not in production. The workflow of a new project uses it.
