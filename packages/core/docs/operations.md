# Operations and durable work

Fellow runs background work on PostgreSQL: there is no broker to operate. Jobs, durable event deliveries,
workflows and schedules are rows in global tables (`fellow_jobs`, `fellow_events`, `fellow_workflows`,
`fellow_workflow_steps`), claimed by workers with `FOR UPDATE SKIP LOCKED`. Everything carries the
context envelope (tenant, subject, roles, request id, trace) of whoever started it, so a worker runs the work
in that tenant: `sql()` is scoped and row-level security applies, exactly as in the request.

## Jobs

Jobs live in `modules/<module>/jobs/` and are named `<module>.<...>` (FW-JOB-001). Create one with
`fellow make:job records.document.index`.

```ts
import { defineJob, dispatch, transaction, z } from '@fellowframework/core'

export const indexDocument = defineJob({
  name: 'records.document.index',
  payload: z.object({ id: z.uuid() }),
  maxAttempts: 5,          // then the job is dead (inspect, then `fellow queue:retry`)
  backoff: 5,              // seconds, doubled per attempt, up to maxBackoff
  timeout: 60,
  async handler({ id }, context) {
    // context.tenantId is the tenant of the dispatcher
  },
})

await transaction(async () => {
  await createDocument(input)
  await dispatch(indexDocument, { id })   // queued only if the transaction commits
})
await dispatch(indexDocument, { id }, { delay: 60, idempotencyKey: `index:${id}` })
```

- **Transactional.** `dispatch` writes in the current transaction: a rollback discards the job (outbox pattern).
- **At least once.** When a worker is lost, another takes the job over after its `timeout` (five minutes at least), up to its
  attempts and one more. A worker takes these one at a time, next to its other jobs, so that one that brings it down does not
  use up the attempts of the rest. Make handlers idempotent: `once(key, fn)` runs a side effect at most once per key in the
  tenant. A job that must never repeat is `work: 'once'`, below.
- **The database may be away when a job ends.** The worker insists on recording it for as long as it holds the job.
- **Idempotency keys.** A second `dispatch` with the same `idempotencyKey`, for the same job in the same tenant, is
  ignored (`duplicate: true`). Another tenant using the same key gets its own job.
- **Retries.** Errors retry with exponential backoff. A `FellowError` with a 4xx status (except 409 and 429) is
  permanent: retrying cannot help, so the job dies at once. Unexpected failures join the error groups.
- **Inactive modules.** Jobs of a module that is inactive for the tenant are skipped.
- **Testing jobs.** Call `await runJobs({ queues, max })` from `@fellowframework/core` inside `bun test` to claim and run pending jobs synchronously without spawning `fellow work` (see `fellow docs testing`).

### What a job is for

**Preview** ([ADR 0052](adr/0052-intent-declared.md)). Say what the job does, and Fellow picks the numbers:

```ts
export default defineJob({ name: 'records.receipt.send', work: 'delivery', payload, handler })
```

| `work` | For | Attempts | Waits between them | Each attempt |
|---|---|---|---|---|
| (none) | Quick work in the database | 5 | 5 s, doubled: over in about a minute | 5 min |
| `delivery` | E-mail, webhook, message: the other side may be out for a while | 8 | 30 s, doubled: goes on for about an hour | 1 min |
| `collection` | Reading an outside source, which is slow or limits how often it is asked | 4 | 5 min, doubled: about half an hour | 15 min |
| `once` | What is expensive or must not happen twice: a charge, a paid AI run | 1 | none | 15 min |

- **A number the job sets wins:** `work: 'delivery', timeout: 180`.
- **At its time limit an attempt counts as failed, but nobody can stop a handler that is still running.** Give the limit to
  what it waits for too: `fetch(url, { signal: AbortSignal.timeout(50_000) })`.
- **`once` runs at most once.** An error ends it, and so does a worker that is lost halfway, when nobody knows how much was
  done. The job goes to the dead state with the reason, `fellow doctor` counts it, and only a person runs it again, by its
  id (`fellow queue:retry <id>`): `--dead` leaves it alone and says so, and so it does with a job this code does not have
  or whose file does not load, as nobody can tell what that one declares. It takes no `maxAttempts` and no `backoff`. What
  stops it before the handler begins, such as a worker of the release before, which does not have the job yet, is tried
  again like in any other job.
- `fellow make:job <module>.<name> --work delivery` writes it, and `fellow intel --json` lists every job with its numbers.

**From the terminal** (*Preview*), to run now what the application would queue later:

```bash
fellow queue:dispatch records.routing.reminder --tenant <tenant> --payload '{"days":7}'
fellow work --once               # runs it here; in production the worker that is running takes it
```

The payload is checked by the job before it goes to the queue. A job of a tenant runs with row-level security, as always; without `--tenant` it runs with none, and sees no row of a tenant.
A suspended tenant that you name gets its job; the scheduler, and `schedule:run`, leave those out.

## Durable events

Listeners are inline by default. A durable consumer is recorded with the transaction and delivered by workers,
once per consumer, with retries:

```ts
import { onEvent, once } from '@fellowframework/core'
import { documentCreated } from '../events/document.created'

onEvent(documentCreated, async ({ id }) => {
  await once(`search:${id}`, () => indexInSearch(id))
}, { durable: 'records.search-index' })
```

`emitEvent` inside a transaction writes `fellow_events` and one delivery job per durable consumer; nothing is
delivered if the transaction rolls back. Deliveries go through the queue (`fellow.event.deliver`).

## Workflows

A workflow is a function whose steps survive restarts. Each `ctx.step` result is stored; after a suspension the
function is replayed from the start and completed steps return their stored result instead of running again.

```ts
import { defineWorkflow, startWorkflow, signalWorkflow, z } from '@fellowframework/core'

export const routing = defineWorkflow({
  name: 'records.document.routing',
  version: 1,
  input: z.object({ documentId: z.uuid() }),
  timeout: '30d',
  async run(ctx, { documentId }) {
    const sent = await ctx.step('send-to-review', () => moveDocument(documentId, 'in_review'), {
      compensate: (result) => moveDocument(documentId, result.from),   // undone if the workflow fails or is cancelled
    })
    const decision = await ctx.waitForSignal<{ approved: boolean }>('decision', { timeout: '7d' })
    if (!decision?.approved) throw new Error('Rejected')                 // compensations run in reverse order
    await ctx.sleep('cool-down', '1h')
    await ctx.step('archive', () => moveDocument(documentId, 'archived'))
    return { previous: sent.from }
  },
})

const { id } = await startWorkflow(routing, { documentId }, { idempotencyKey: `routing:${documentId}` })
await signalWorkflow(id, 'decision', { approved: true })
```

Rules that keep replay correct:

- Side effects (database writes, calls, emails) go inside `ctx.step`. Code outside steps runs again on every replay.
- Step names are stable identifiers. Changing the order or names of steps of running instances needs a new
  `version`; keep the old version deployed until its instances finish.
- A signal sent before the workflow reaches `waitForSignal` is kept and consumed when it gets there.
- A wait counts from when the run gets to it, and one that times out returns `null`.
- A workflow past its `timeout` starts nothing new, undoes what it did and fails, also when nobody answers. When the timeout
  or a cancellation comes during a step, it waits for that step to end.
- A step may take hours. The run holds its workflow while its process lives, and no other worker begins the same step. So a
  step that never returns holds it too: give what it waits for a limit (`AbortSignal.timeout(60_000)`).
- The process says every minute that it lives, and a step that blocks it (`Bun.spawnSync`, a long loop without `await`) keeps
  it from saying so. After five minutes another worker begins that step. Use `Bun.spawn`, or a `Worker`.
- When the process stops, another worker goes on in about five minutes, and **the step that was running begins again**. So does
  one that ended while the database was away. Make each step safe to repeat: an idempotency key for a charge, `on conflict`
  for a row.
- With `Promise.all`, a branch that waits does not stop the others. When one fails, the steps that are running end and are
  kept, and nothing new begins until the next attempt: the next `ctx.step` of the other branches throws, so what they hold
  (a `finally`, a place in a limiter) is let go of. `await` every branch, for nobody sees what the others do.
- Undoing that fails is tried again, up to 25 times over an hour and a half. After that the workflow fails and its error says so.
- To undo, the function runs again over the recorded results, and what counts is what it gets to within ten seconds. A step
  it does not get to, because the code changed without a new `version`, is not undone, and the error of the workflow names it.
- A step that brings its worker down every time ends the workflow after `maxAttempts` (5) and one more, and what came before
  it is undone.
- Starting again with the same `idempotencyKey`, for the same workflow in the same tenant, returns the first instance
  (`duplicate: true`). Keys of other tenants never match.
- Inside a tenant context, other tenants' workflows do not exist (`workflow.not_found`).

The example application routes documents this way: `examples/records/modules/records/workflows/document-routing.ts`.

## Changing work that is already queued

A job, an event or a workflow written by one release may run in the next one. Before removing or renaming one:

- **A job:** keep its file until the queue is empty. When the payload changes, accept both shapes meanwhile (an optional
  field, a default). A payload the contract refuses is retried until it dies.
- **A durable consumer:** keep the name in `{ durable }` until its deliveries finish.
- **A workflow:** keep the file of the old version next to the new one until its instances finish. An instance whose
  version is gone fails as soon as it resumes.

`fellow migrate` compares what is waiting in the database with the code of the new release and warns (FW-JOB-002,
FW-JOB-003): it is the last command that runs before the switch. `fellow check` does the same in the development database.

## Schedules

```ts
import { defineSchedule } from '@fellowframework/core'
import reminder from '../jobs/routing-reminder'

export default defineSchedule({ name: 'records.routing-reminder', cron: '0 11 * * 1-5', job: reminder, payload: { days: 3 } })
```

Cron has five fields in UTC (or `@hourly`, `@daily`, `@weekly`, `@monthly`). With `tenants: 'each'` (default) the job
is queued once per active tenant where the module is active, and runs in that tenant's context; `tenants: 'none'`
queues one maintenance job without a tenant. Each run has an idempotency key per schedule, tenant and minute, so
several workers never duplicate it.

A schedule queues the same `payload` on every run, `{}` when it sets none, so it must be a payload the job accepts.
`defineSchedule` parses it with the job's payload schema when the file loads and throws `schedule.invalid_payload`
otherwise: `fellow check` reports it as FW-LOAD-001 on the schedule file, and `fellow dev`, `fellow build` and
`fellow work` stop with that error, instead of the scheduler logging `schedule.failed` at every run while nothing is
queued. A job that works on one record (`payload: z.object({ id: z.uuid() })`, what `make:job` writes) cannot be
scheduled as it is: a scheduled job usually finds its own rows (`payload: z.object({})`, or a fixed setting such as
`{ days: 3 }` above).

`fellow make:schedule <module>.<name> --job <module>.<job> [--cron '0 3 * * *'] [--tenants each|none]` writes the
file. It loads `modules/<module>/jobs/<job>.ts` first and stops with a usage error (exit 2) when that file is
missing or when its payload schema rejects `{}`, naming the fields it requires: change the job's payload, or write
the schedule with its `payload` by hand.

A job without a tenant sees **no rows** of tenant tables (row-level security): when maintenance must touch every tenant, loop over `listTenants()` and wrap each one in `runAsTenant(tenant.id, ...)`, as retention does.

`fellow schedule:list` (and the operations dashboard) also lists `fellow.retention`, the worker's daily retention
run described in [Retention](#retention).

`fellow schedule:run <name> [--tenant <tenant>]` queues it now, as the scheduler would (*Preview*): the same payload, once for each active tenant that has the module, and never twice in the same minute. It says how many jobs it queued, how many
were in the queue already, and how many tenants it left out because the module is not active. The function is `runSchedule(name, { tenantId })`.

## Workers

```bash
fellow work                      # default queue, 4 concurrent jobs, scheduler on
fellow work --queue mail,default --concurrency 8
fellow work --once               # drain what is ready and exit (cron-driven hosts, CI)
```

A job starts as soon as it is dispatched: `dispatch` signals the workers after the commit, and a worker with every slot
busy takes the next job when one frees. The worker also polls once a second, which is how it finds delayed jobs, retries
and anything whose signal was lost, so a pooler that drops notifications only costs that second.

The worker boots the application (manifests, `app.ts`, listeners, jobs, workflows, schedules, channels), records a
heartbeat in `fellow_workers`, runs the scheduler once a minute, queues the daily retention job (see
[Retention](#retention)), sends the alerts the application declares (see [Operations in app.ts](#operations-in-appts))
and reschedules workflows whose wake-up job was lost. `--no-scheduler` turns off the cron schedules, the retention and the
alerts in that worker. `SIGTERM` stops claiming, waits for running jobs and exits. Deploy web and worker processes from the
same release: a delivery for a listener the worker does not have fails with a clear error.

## Idempotent routes

```ts
export default defineRoute({ ..., method: 'POST', idempotent: true })
```

A client retrying with the same `Idempotency-Key` header gets the first response (with `idempotent-replayed: true`)
instead of running the handler twice. The key is scoped to tenant, subject and route; reusing it with a different
body is refused (422 `idempotency.key_reused`), and a retry while the first request still runs gets 409
`idempotency.in_progress`. 5xx responses release the key so the client can retry. The typed client (`api.call`,
`useForm`) sends the header by itself for routes declared `idempotent`: the same key while the same request is retried
(a double click, a network error), a new one once it succeeds or when the request changes. A `FormData` body gets a
key only when the caller passes `idempotencyKey`, which also overrides the automatic one. `idempotent: { required: true }`
makes the header mandatory; `ttlHours` sets how long responses are replayed (default 24).

## Real-time channels

```ts
// modules/records/channels/documents.ts
import { defineChannel } from '@fellowframework/core'
export default defineChannel({ name: 'records.documents', permission: 'records.document.read' })

// in a service
import { broadcast } from '@fellowframework/core'
await broadcast('records.documents', 'document.moved', { id, to: 'archived' })
```

```ts
// in a Vue page (@fellowframework/vue) or React page (@fellowframework/react also offers useChannel)
import { subscribeChannel } from '@fellowframework/vue'
subscribeChannel('records.documents', (message) => reload(), { onReconnect: reload })
```

Browsers connect to `GET /__fellow/events?channel=...` (Server-Sent Events). By default (`access: 'tenant'`), the endpoint authenticates like any route, checks the channel permission (and `authorize` with the `{param}` values of names such as `records.document.{id}`) and only ever subscribes the caller's tenant. While the stream is open the same is asked again every minute.

For unauthenticated visitors (such as a guest waiting room), declare `access: 'public'` with a mandatory `authorize` callback that verifies a guest token and returns either `{ tenantId }` (to receive tenant-scoped `broadcast()` calls for that exact channel) or `true` (for global public broadcasts):

```ts
export default defineChannel({
  name: 'meetings.waiting.{joinId}',
  access: 'public',
  authorize: async ({ params, request }) => {
    const token = new URL(request!.url).searchParams.get('token')
    const entry = token ? await verifyWaitingToken(params.joinId!, token) : null
    return entry ? { tenantId: entry.tenantId } : false
  },
})

// in the waiting-room page (@fellowframework/react or @fellowframework/vue):
subscribeChannel(`meetings.waiting.${joinId}`, onMessage, { query: { token } })
```

Inside a transaction a broadcast waits for the commit (`afterCommit`), so clients never see rolled-back data. Broadcasts are notifications without delivery guarantee: reload state on reconnect. An open stream gets a `: ping`
comment every 5 seconds, below Bun's 10-second idle timeout, so a quiet channel is not dropped; a proxy in front needs a
read timeout above that (nginx's default, 60 s, is enough) and response buffering off (the stream sends
`X-Accel-Buffering: no`).

### Across processes

With `DATABASE_URL` set, broadcasts cross processes through PostgreSQL (`LISTEN`/`NOTIFY`) with nothing to configure: a
message sent by a job in `fellow work`, or by another web instance, reaches every subscribed browser. Subscribers in the
process that publishes get it directly. Each process with subscribers keeps one connection of its own for listening.

- **Size:** any. PostgreSQL limits a notification to 8000 bytes, so a longer message travels in parts; still, prefer
  sending an id and letting the page reload the data.
- **Row-level security does not cover notifications.** Fellow delivers each one only to its tenant's channel, but any
  role that can connect to the database can `LISTEN`: one more reason to send ids instead of personal data.
- **A dropped connection** is reopened by itself. What was sent meanwhile is lost, so the open streams end, browsers
  reconnect and `onReconnect` runs.
- **PgBouncer in transaction mode** (or any pooler that shares sessions) does not deliver notifications. Point
  `DATABASE_DIRECT_URL` at PostgreSQL itself. The listening connection uses it, and so do `fellow restore` and the lock of
  `fellow backup --due`. It has to lead to the same database: `fellow doctor` compares the two.
- `FELLOW_BROADCAST=redis` (with `REDIS_URL`) uses the pub/sub of [Redis](https://redis.io), [Valkey](https://valkey.io) or [KiviDB](https://kividb.io) instead, and `memory` keeps broadcasts in the process.
  Set the same value in every process.

## Health

| Endpoint | Meaning |
|---|---|
| `GET /__fellow/health` | Liveness: the process answers. Never touches dependencies. |
| `GET /__fellow/ready` | Readiness: database (with a role subject to RLS) and cache answer. 503 while draining. |

`/__fellow/ready` also has `worker.silentSeconds`: the time since a worker last gave a sign of life, or `null` if none ever
did. `fellow work` gives one every 15 seconds, and `fellow work --once` when it ends. It never makes the answer a 503, because
the web process works without it. Have the monitor outside look at the number, with a limit above the interval of your cron if
you use `--once`: a stopped worker cannot send the alert about itself.

On `SIGTERM` the web process stops listening at once, so a new connection is refused instead of reaching a 503: take the
instance out of rotation before the signal (see [Shutdown](deployment.md#shutdown)). To fail readiness earlier, from
your own code, call `setDraining()`.

## Observability

Fellow instruments through the OpenTelemetry API: requests are server spans (with the incoming `traceparent`),
jobs, deliveries and workflow runs are spans linked to the request that started them, and metrics cover request
duration, jobs by outcome, query duration and emitted events. Without an SDK it is all a no-op. To export:

```bash
bun add @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http @opentelemetry/sdk-metrics
```

```ts
// app.ts
import { startTelemetry } from '@fellowframework/core/otel'
export default defineApp({ boot: async () => void (await startTelemetry({ serviceName: 'records' })) })
```

Single-executable builds (`fellow build`, `--profile aot`, `--profile compiled`) cannot bundle optional packages loaded
by computed `import()`, so `startTelemetry()` logs `telemetry.unavailable` and returns `{ started: false }` without
crashing. Build with `fellow build --profile production` when exporting telemetry through the OpenTelemetry SDK.

Logs are JSON lines with `requestId`, `tenantId` and `subject`. Queries slower than `FELLOW_SLOW_QUERY_MS`
(default 500) log `db.slow_query` with the statement text, never its values.

## Diagnosing failures

Unexpected errors (HTTP 500 and dead jobs) are grouped by fingerprint: error type, message with ids and numbers
removed, the first frame in application code and the route.

```bash
fellow errors                   # groups, counts, last request id
fellow diagnose <id>            # request id, fingerprint, job id or workflow id
```

`fellow diagnose` gathers the error group, the jobs, events and audit entries of the same request, the workflow
history, the file and line that raised the error, the most relevant project code, known causes for the error
signature and the next steps. `fellow doctor` also reports ready jobs with no live worker, dead jobs, overdue
workflows, recent error groups and, when `app.ts` declares them, late copies and open alerts.

## Web Operations Dashboard

Enable the built-in, auth-protected Operations Dashboard in `app.ts`:

```ts
// app.ts
import { defineApp } from '@fellowframework/core'

export default defineApp({
  opsDashboard: true, // or { permission: 'ops.view', hours: 48 }
})
```

The `saas` template comes with it on, and with the role `accounts.operator`, which opens it. In another application, give the permission to a
role of any module, for who runs the installation and not for who manages a tenant, because it shows all of them:

```ts
// modules/accounts/module.ts
roles: { 'accounts.operator': { description: 'Runs the installation.', permissions: ['fellow.ops.view'] } },
```

- Serves HTML at `GET /__fellow/ops`, JSON at `GET /__fellow/ops.json`, a live Server-Sent Events feed at
  `GET /__fellow/ops/stream`, and audited action controls at `POST /__fellow/ops/action`.
- **Disabled by default (404)** and **never public**: every request requires authentication (`401`) and the configured
  permission (default `fellow.ops.view`; `403` denials are recorded in the audit log).
- **Zero-dependency live metrics**: collects rolling-window `p50`/`p95`/`p99`, throughput (`perMinute`), and error rate
  for HTTP requests, DB queries, background jobs, and outbound HTTP via Bun 1.5's `node:diagnostics_channel`
  (`undici:request:*`) inside bounded in-process ring buffers (`METRICS_MAX_SAMPLES = 512`), rendered as inline SVG
  sparklines.
- **Hardened controls**: HTML ships with a per-response CSP script nonce (`default-src 'none'; style-src 'unsafe-inline';
  script-src 'nonce-…'; connect-src 'self'`). `POST /__fellow/ops/action` enforces `x-csrf-token` on session cookies
  (bearer tokens exempt), validates a strict allow-list (`job.retry`, `job.cancel`, `workflow.cancel`, `query.cancel`),
  logs `ops.action`, and writes an audit entry for tenant-scoped actors.
- Displays what `operations` declares beside what is seen, runtime/PostgreSQL 19 RLS role health, active DB queries, AI run/token totals, queue depths, live workers,
  dead jobs, durable workflows, cron schedules, recent error groups, installed modules and (for tenant-scoped viewers)
  audit hash-chain integrity — strictly operational metadata, never raw job payloads, cookies or secrets.

## Operations in app.ts

*Preview* until the release candidate ([ADR 0053](adr/0053-operations-declared-beside-the-application.md)). What the
application asks of whoever keeps it running is declared beside it, and compared with what happens:

```ts
// app.ts
import { configureNotifications, defineApp, smtpChannel } from '@fellowframework/core'

export default defineApp({
  operations: {
    backup: { every: '24h', keep: '30d' },
    alerts: {
      to: ['ops@example.org'],
      when: { backupOlderThan: '26h', queueWaiting: '15m', errorRate: 0.02 },
    },
    budget: { ai: { perTenantMonthlyUsd: 200 } },
  },
  boot() {
    configureNotifications({ mail: smtpChannel({ url: process.env.SMTP_URL!, from: 'records@example.org' }) })
  },
})
```

Each part and each condition is optional. A duration is a whole number of minutes, hours or days: `15m`, `24h`, `30d`.

| Where | What it does with the declaration |
|---|---|
| The boot | Refuses one that cannot be followed, such as copies that leave before the next one is made |
| `fellow check` | Refuses the same (FW-OPS-001). Warns about alerts that nothing sends (FW-OPS-002) and about a backup whose credential `.env.example` does not name (FW-OPS-003) |
| `fellow backup --due` | Makes, verifies and deletes the copies (see [Backups](#backups)) |
| `fellow work` | Looks at the conditions every minute and sends the alerts |
| `fellow doctor` | Fails when the copy is late, when the mail channel is not configured in that environment, or when no worker looked at the conditions for three hours. When none ever did, it warns during the first three hours after the `fellow migrate` that created these tables, and then fails |
| `/__fellow/ops` and `fellow intel` | Show it: the dashboard, beside what was seen |

**It is about production** (`NODE_ENV=production`, in the worker too). Outside it `fellow work` sends nothing, and
`fellow doctor` only warns: the database of a developer has no copies, and its `.env` may have the real mail server.

`deploy: { run }` says how the application goes to production, and `fellow deploy` runs it after a person approves the commit
([deployment](deployment.md#a-person-approves-the-deploy)).

In a task of an agent, a change to `operations` needs a human approval, like the rest of `app.ts` (`fellow docs agents`).

### Alerts

- **`backupOlderThan`:** there is no verified copy newer than this.
- **`queueWaiting`:** a job, in any queue, has been ready for longer than this. Nobody serves the queue, or there is more work
  than workers. A job scheduled for later is not waiting.
- **`errorRate`:** the part of the requests of the last 15 minutes that the server answered with a 5xx, when at least five
  failed. `0.02` is 2%. The web processes count, and add their counts to the database once a minute.

`fellow backup --due` tells of two more: a copy that disappeared, and old copies it did not delete because a clock looks
wrong. The ceiling on AI is the last one.

Each address gets one e-mail per episode, which is over after three hours without the condition. An address whose message was
refused is tried again after 2, 4, 8 minutes, up to one hour, and once a day after the first day. Some mail servers take
minutes to answer: while there is no answer, the message is not sent again for 15 minutes. The addresses are the ones
`app.ts` has now: after a wrong one is corrected, the right one is told of what is open, and of what nobody was told. The log
always has it (`operations.alert`), for whoever watches the logs, and says when it could not be sent
(`operations.alert_not_sent`).

With `fellow work --once` in a cron, the conditions are looked at after the queue was emptied, once per call, which ends when
the mail server answered: about two minutes later when its port is blocked. Call it at least every hour. A worker started
with `--no-scheduler`, or without `NODE_ENV=production`, does not look at them: each time somebody does is recorded, and
`fellow doctor` and the sheet say when the last one was. It is recorded without `alerts` too, so the deploy that declares the
first ones finds a worker that looks.

### The ceiling on AI

`budget.ai.perTenantMonthlyUsd` adds up what the providers report for each run of an agent (`usage.cost`), by tenant and
calendar month (UTC). Past it, `run` and `stream` answer 429 `quota.exceeded` before calling the provider, and the addresses
in `alerts` are told once. The run that passes it finishes. Each cost is recorded at once, apart from the transaction of
whoever asked: the provider charges for a run also when that transaction is undone. See `fellow docs ai`.

It is a quota, `ai.cost.microusd`, counted in millionths of a dollar. One tenant can have its own:
`fellow tenant:limits <tenant> --set ai.cost.microusd=50000000` is US$ 50.

### The operations sheet

```bash
fellow ops:sheet > operations.md                    # English
fellow ops:sheet --language pt-BR > ficha.md        # Brazilian Portuguese
```

It writes what runs, the copies, the alerts, the ceiling, the data that is deleted and when, the scheduled work and the
isolation between tenants, with what is declared beside what the database shows at that moment. It also lists what is not
declared. Run it in the production environment to attach it to a contract. `--json` has the same data.

## Backups

```bash
fellow backup --due               # for the server's cron: makes a copy only when one is due
fellow backup                     # one now: pg_dump custom format + manifest with SHA-256
fellow backup:verify backups/fellow-2026-12-03T02-00-00-000Z.dump
fellow restore backups/fellow-2026-12-03T02-00-00-000Z.dump   # needs: fellow approve backup.restore <file>
```

The application role is subject to row-level security and cannot read every tenant, so full backups use
`FELLOW_BACKUP_DATABASE_URL`: another role, which reads every row, changes nothing and is never given to the application
(FW-BACKUP-001 otherwise; `--schema-only` works with the application role). The administrator of the database creates it:

```sql
create role records_backup login bypassrls password '...' in role pg_read_all_data;
```

Point-in-time recovery (WAL archiving) belongs to the database platform and complements these logical backups.

`--due` follows `operations.backup` of `app.ts`. Let the cron of the server call it often, for instance every hour: it answers
"not due" until the newest verified copy is older than `every`, less half an hour of slack. Do so for a daily copy too: one
call per night has no second chance, and none happens on the night the clocks jump over its hour.

```bash
# crontab of the server: another container of the same image, with the credential that only it has.
# The directory belongs to the user of the image (`bun`, 1000).
17 * * * *  docker run --rm --env-file /etc/records/backup.env -v /srv/backups:/app/backups records:latest bun fellow backup --due
```

Each call compares the copies recorded before with the directory. One that is no longer there, or has another size, stops
counting, and the addresses in `alerts` are told: the usual reason is a directory that is not a volume and ended with its
container. To take copies to another machine, copy them and leave these; `keep` deletes them in time.

A run that is due, one at a time whatever calls it:

1. records the copy in `fellow_backups` with the application role (`DATABASE_URL`), and makes it with
   `FELLOW_BACKUP_DATABASE_URL`;
2. verifies it: reads the archive from beginning to end, and looks in it for the record of step 1. A copy of another
   database, or of a replica that is behind, fails here;
3. deletes the copies it made more than `keep` ago. It never touches a file it did not make.

The directory decides what is old, by the date in the name of each file and the manifest beside it. The table does not: the
application can write in it, and a database that was restored has the table of another day. A copy that was verified and
could not be recorded, because the database went away at that moment, stays, and the next call records it.

The dates are by the clock of the database. When the clock of the machine is more than five minutes away from it, the copy is
made, nothing is deleted and the addresses in `alerts` are told. The same happens when every earlier copy would go at once,
which is how a clock that jumped looks, or a cron that stopped for longer than `keep`. Look at it before the next copy, which
deletes them.

Each copy says which database made it, and only that one deletes it. Several applications may share the directory, and so may
a staging database restored from a copy of production: it says how many copies there are of another database, and leaves
them. After a restore into another database or another server, or a `pg_upgrade`, the copies made before are of a database
that is gone: delete them by hand when nobody needs them. So are they after a change in the address, in a managed service
that does not let a role read the number of its server.

It exits with 0 when the copy was made or was not due, 1 when it failed (the reason is recorded, and goes in the alert), when
an earlier copy disappeared or could not be deleted, or when a clock looks wrong, and 3 when the environment is not ready.
The files are readable only by the user who runs it.

### Restoring

`fellow restore` replaces the data of the database in `DATABASE_URL`, with the role in it: the one that runs `fellow migrate`,
for whoever restores owns the tables. `DATABASE_DIRECT_URL` is used when it leads to that same database with the same role, and
the command refuses to begin when it does not. With two database roles it restores with `FELLOW_MIGRATE_DATABASE_URL` and opens the
tables to the application again, except the ones that a migration had closed.

A person approves it first. `fellow approve` shows the name of the database that will be replaced, and the approval is for
that copy, that address (only the password may change) and one time. It is used up before the first write, and comes back only
when the restore was refused and nothing changed. Two restores of one database never run together. The approval is written in
`.fellow/`, so give all the commands in one shell of one container:

```bash
docker run --rm -it --env-file /etc/records/app.env -v /srv/backups:/app/backups records:latest sh
bun fellow backup:verify backups/fellow-2026-12-03T02-00-00-000Z.dump
bun fellow approve backup.restore backups/fellow-2026-12-03T02-00-00-000Z.dump
bun fellow restore backups/fellow-2026-12-03T02-00-00-000Z.dump
```

It creates the extensions that are missing, and the schemas they go in, when that role may. The others stay as they are, with
their schemas and the tables that are theirs. If it may not create one, have the administrator of the database install it
first. Rows that somebody added to a table of an extension, such as a coordinate system in PostGIS, are not put back, and it
says which tables have them.

Restore into an empty database, and point the application to it. Over the one in use the data is replaced too, but a table
that a later migration created stays there, and the next `fellow migrate` stops on it unless that migration says
`if not exists`. When that table refers to one in the copy, the restore is refused whole and nothing changes.

The copies made after the one that was restored are not in its table. `--due` leaves them where they are and does not delete
them: they have what the restored one does not. Delete them by hand when nobody needs them.

Restore a copy from time to time in a separate database: it is the only complete proof. Say both addresses, for `.env` may
have the ones in use: `DATABASE_URL=postgres://... DATABASE_DIRECT_URL= bun fellow restore ...`.

## Retention

Every `fellow work` applies retention once a day, so what modules declare actually happens without an outside
scheduler. From the configured UTC hour (default 3), the first worker tick queues one `fellow.retention` job on the
`default` queue; the idempotency key is the UTC date, so ten workers, or `fellow work --once` run hourly by a host's
cron, still queue it exactly once a day. The job, in one pass:

1. deletes, for every registered tenant and inside its context (row-level security applies), the rows each module's
   `retention` declares (`fellow docs tenancy`), and audits every deletion as `retention.applied`;
2. prunes the audit log of entries older than `FELLOW_AUDIT_RETENTION_DAYS`, when set (off by default). With two database roles the
   application may not remove them by itself, and the owner says how many days are kept: set the variable where `fellow migrate` runs
   too. Without that, `retention.audit_kept` is logged and the rest goes on;
3. deletes completed and cancelled jobs and workflows and fully delivered events older than
   `FELLOW_OPERATIONS_RETENTION_DAYS` (default 30), expired idempotency keys and expired sessions. Dead jobs and
   failed workflows are kept for inspection, and alerts for at least 32 days.

It retries up to 3 times like any job and logs `retention.completed` with the rows deleted per table.

```ts
// app.ts
export default defineApp({
  retention: { hour: 5 }, // from 05:00 UTC; default 3
  // retention: false,    // off: you run `fellow retention:run` on your own schedule
})
```

`fellow retention:run` does the same at once (with `--dry-run`, counts what module policies would delete and
touches nothing). A worker serving only other queues (`--queue mail`) still queues the job but does not run it: keep
one worker on `default`.
