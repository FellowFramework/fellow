import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import {
  cancelWorkflow,
  closeDb,
  configureCache,
  cronMatches,
  defineEvent,
  defineJob,
  defineRoute,
  defineSchedule,
  defineWorkflow,
  dispatch,
  emitEvent,
  executeRoute,
  getPool,
  getWorkflow,
  listErrorGroups,
  listJobs,
  listSchedules,
  memoryStore,
  nextRun,
  onEvent,
  once,
  parseCron,
  registerApp,
  resetApp,
  resetEnv,
  retryJob,
  runAsTenant,
  runDueSchedules,
  runJobs,
  signToken,
  signalWorkflow,
  startWorker,
  startWorkflow,
  transaction,
  createTenant,
  sql,
} from '../src'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()
const enabled = !!process.env.DATABASE_URL
const tenant = crypto.randomUUID()
const suffix = crypto.randomUUID().slice(0, 8)

beforeAll(async () => {
  resetApp()
  configureCache(memoryStore())
  registerApp({ modules: [{ id: 'ops', version: '1.0.0', fellow: '^1.0.0-alpha.0', permissions: { 'ops.thing.write': 'Write' } }] })
  if (enabled) {
    await getPool()`delete from fellow_jobs where name like 'ops.%' or (name like 'fellow.%' and status <> 'completed')`
    await getPool().unsafe(`
      drop table if exists fwtest_ops;
      create table fwtest_ops (id serial primary key, tenant_id uuid not null, label text not null);
      alter table fwtest_ops enable row level security;
      alter table fwtest_ops force row level security;
      create policy tenant_isolation on fwtest_ops
        using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
        with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`)
  }
})
afterAll(async () => {
  if (enabled) {
    await getPool().unsafe('drop table if exists fwtest_ops')
    await getPool()`delete from fellow_jobs where tenant_id = ${tenant} or name like 'ops.%'`
    await getPool()`delete from fellow_workflows where tenant_id = ${tenant}`
    await getPool()`delete from fellow_tenants where slug = ${`ops-${suffix}`}`
  }
  resetApp()
  await closeDb()
})

describe('cron', () => {
  test('parses fields, steps, ranges and aliases; computes the next run (UTC)', () => {
    const every15 = parseCron('*/15 9-17 * * 1-5')
    expect(cronMatches(every15, new Date('2026-12-07T09:30:00Z'))).toBe(true) // Monday
    expect(cronMatches(every15, new Date('2026-12-06T09:30:00Z'))).toBe(false) // Sunday
    expect(nextRun(parseCron('@daily'), new Date('2026-12-03T10:00:00Z')).toISOString()).toBe('2026-12-04T00:00:00.000Z')
    expect(() => parseCron('61 * * * *')).toThrow()
    expect(() => parseCron('* * *')).toThrow()
  })

  test('a schedule whose payload the job rejects fails when it is defined, not on every run', () => {
    const job = defineJob({ name: 'ops.cleanup.run', payload: z.object({ id: z.uuid() }), handler: () => undefined })
    let error: { code?: string; message?: string } = {}
    try {
      defineSchedule({ name: 'ops.cleanup', cron: '0 3 * * *', job })
    } catch (cause) {
      error = cause as typeof error
    }
    expect(error.code).toBe('schedule.invalid_payload')
    expect(error.message).toContain('"ops.cleanup.run" with no payload ({})')
    expect(error.message).toContain('id: ')
    expect(() => defineSchedule({ name: 'ops.cleanup', cron: '0 3 * * *', job, payload: { id: 'not-a-uuid' } })).toThrow('with its payload, which the job')
    expect(listSchedules().some((s) => s.name === 'ops.cleanup')).toBe(false)
    const fixed = defineSchedule({ name: 'ops.cleanup', cron: '0 3 * * *', job, payload: { id: crypto.randomUUID() } })
    expect(fixed.name).toBe('ops.cleanup')
  })
})

describe.skipIf(!enabled)('jobs', () => {
  test('run in the tenant context of the dispatch, retry with backoff, then go to the dead-letter state', async () => {
    const seen: (string | null)[] = []
    let failures = 2
    const job = defineJob({
      name: 'ops.thing.process',
      payload: z.object({ label: z.string() }),
      maxAttempts: 3,
      backoff: 0,
      async handler({ label }, context) {
        seen.push(context.tenantId)
        if (label === 'flaky' && failures-- > 0) throw new Error('temporary')
        if (label === 'broken') throw new Error('always')
        await sql`insert into fwtest_ops (tenant_id, label) values (${context.tenantId}, ${label})`
      },
    })
    await runAsTenant(tenant, async () => {
      await dispatch(job, { label: 'ok' })
      await dispatch(job, { label: 'flaky' })
      await dispatch(job, { label: 'broken' })
    })
    for (let i = 0; i < 4; i++) await runJobs({ queues: ['default'] })
    expect(seen.every((value) => value === tenant)).toBe(true)
    expect((await runAsTenant(tenant, () => sql<{ label: string }>`select label from fwtest_ops order by label`)).map((r) => r.label)).toEqual(['flaky', 'ok'])
    const [dead] = await listJobs({ status: 'dead', name: 'ops.thing.process' })
    expect(dead).toMatchObject({ attempts: 3, last_error: 'Error: always' })
    expect(await retryJob(dead!.id)).toBe(true)
    expect((await listJobs({ status: 'pending', name: 'ops.thing.process' })).length).toBe(1)
    await getPool()`update fellow_jobs set status = 'cancelled' where name = 'ops.thing.process' and status = 'pending'`
  })

  test('`work` decides the attempts, the wait and the time a worker holds the job; a number the job sets wins', async () => {
    const seen: Record<string, number> = {}
    const held = async (context: { jobId: string }) => {
      const [row] = await getPool()`select name, extract(epoch from locked_until - now())::float8 as seconds from fellow_jobs where id = ${context.jobId}` as unknown as { name: string; seconds: number }[]
      seen[row!.name] = Math.round(row!.seconds / 10) * 10
      throw new Error('out of service')
    }
    const base = { queue: 'ops-work', payload: z.object({}), handler: (_: unknown, context: { jobId: string }) => held(context) }
    for (const job of [
      defineJob({ ...base, name: 'ops.work.plain' }),
      defineJob({ ...base, name: 'ops.work.delivery', work: 'delivery' }),
      defineJob({ ...base, name: 'ops.work.collection', work: 'collection' }),
      defineJob({ ...base, name: 'ops.work.patient', work: 'delivery', maxAttempts: 3, backoff: 1000, timeout: 600 }),
      defineJob({ ...base, name: 'ops.work.short', work: 'collection', maxBackoff: 60 }),
    ]) await dispatch(job, {})
    const timers = spyOn(globalThis, 'setTimeout')
    await runJobs({ queues: ['ops-work'] })
    const limits = timers.mock.calls.map(([, ms]) => ms)
    timers.mockRestore()
    expect(limits).toEqual(expect.arrayContaining([300_000, 60_000, 900_000, 600_000]))
    const rows = (await getPool()`select name, status, max_attempts as attempts, extract(epoch from run_at - now())::float8 as wait from fellow_jobs where queue like '%ops-work' order by name`) as { name: string; status: string; attempts: number; wait: number }[]
    expect(rows.map(({ name, status, attempts }) => [name, status, attempts])).toEqual([['ops.work.collection', 'pending', 4], ['ops.work.delivery', 'pending', 8], ['ops.work.patient', 'pending', 3], ['ops.work.plain', 'pending', 5], ['ops.work.short', 'pending', 4]])
    // The wait is drawn within a fifth of the base, so that jobs that failed together do not come back together.
    for (const [index, base] of [300, 30, 1000, 5, 60].entries()) {
      expect(rows[index]!.wait).toBeGreaterThan(base * 0.8 - 2)
      expect(rows[index]!.wait).toBeLessThan(base * 1.2 + 1)
    }
    expect(seen).toEqual({ 'ops.work.collection': 930, 'ops.work.delivery': 330, 'ops.work.patient': 630, 'ops.work.plain': 330, 'ops.work.short': 930 })
    for (const numbers of [{ maxAttempts: 3 }, { backoff: 60 }, { maxBackoff: 60 }]) {
      expect(() => defineJob({ ...base, name: 'ops.work.contradiction', work: 'once', ...numbers })).toThrow('is declared `once`, which is a single attempt')
    }
  })

  /** What a worker that was killed leaves behind. */
  const lose = (id: string | null, attempts: number) => getPool()`update fellow_jobs set status = 'running', attempts = ${attempts}, locked_by = 'gone', locked_until = now() - interval '1 second' where id = ${id}`

  test('a job declared `once` never runs again on its own, not even when its worker is lost', async () => {
    const [{ started }] = (await getPool()`select now() as started`) as [{ started: Date }]
    let ran = 0
    const job = defineJob({ name: 'ops.charge.create', queue: 'ops-once', work: 'once', payload: z.object({ fails: z.boolean() }), handler: ({ fails }) => {
      ran++
      if (fails) throw new Error('refused by the bank')
    } })
    const failed = await dispatch(job, { fails: true })
    expect(await runJobs({ queues: ['ops-once'] })).toMatchObject({ processed: 1, dead: 1 })
    expect(ran).toBe(1)

    // Queued by a release in which it was not declared `once` yet.
    const before = await dispatch(job, { fails: true })
    await getPool()`update fellow_jobs set max_attempts = 5 where id = ${before.id}`
    expect(await runJobs({ queues: ['ops-once'] })).toMatchObject({ processed: 1, dead: 1 })
    expect(ran).toBe(2)
    await getPool()`delete from fellow_jobs where id = ${before.id}`

    const lost = await dispatch(job, { fails: false })
    await lose(lost.id, 1)
    expect(await runJobs({ queues: ['ops-once'] })).toMatchObject({ processed: 1, dead: 1 })
    expect(ran).toBe(2)
    const dead = await listJobs({ status: 'dead', name: 'ops.charge.create' })
    expect(dead.map((row) => [row.id, row.last_error])).toEqual([
      [lost.id!, 'FellowError: Its worker stopped before the end, and a job declared `once` does not run again on its own.'],
      [failed.id!, 'Error: refused by the bank'],
    ])
    const groups = (await listErrorGroups()).filter((group) => group.route === 'job:ops.charge.create' && new Date(group.last_seen) >= started)
    expect(groups).toHaveLength(2)

    // A person decides that it may.
    expect(await retryJob(lost.id!)).toBe(true)
    expect(await runJobs({ queues: ['ops-once'] })).toMatchObject({ processed: 1, completed: 1 })
    expect(ran).toBe(3)
  })

  test('a job that stops its worker every time is given up after its attempts, and one more', async () => {
    let ran = 0
    const job = defineJob({ name: 'ops.poison.run', queue: 'ops-poison', maxAttempts: 2, payload: z.object({}), handler: () => void ran++ })
    const { id } = await dispatch(job, {})
    await lose(id, 2)
    expect(await runJobs({ queues: ['ops-poison'] })).toMatchObject({ completed: 1 })
    await lose(id, 3)
    expect(await runJobs({ queues: ['ops-poison'] })).toMatchObject({ processed: 1, dead: 1 })
    expect(ran).toBe(1)
    const [dead] = await listJobs({ status: 'dead', name: 'ops.poison.run' })
    expect(dead!.last_error).toBe('FellowError: Its worker stopped before the end, and not only once: 3 attempts of 2. The job may be what stops it.')
  })

  test('jobs dispatched in a rolled-back transaction never run; idempotency keys deduplicate', async () => {
    const job = defineJob({ name: 'ops.thing.noop', payload: z.object({}), handler: () => undefined })
    await expect(
      runAsTenant(tenant, () =>
        transaction(async () => {
          await dispatch(job, {})
          throw new Error('rollback')
        }),
      ),
    ).rejects.toThrow('rollback')
    expect(await listJobs({ name: 'ops.thing.noop' })).toEqual([])
    const first = await runAsTenant(tenant, () => dispatch(job, {}, { idempotencyKey: 'k1' }))
    const second = await runAsTenant(tenant, () => dispatch(job, {}, { idempotencyKey: 'k1' }))
    expect([first.duplicate, second.duplicate]).toEqual([false, true])
    await runJobs()
  })

  test('idempotency keys belong to a tenant: the same key in another tenant is a new job', async () => {
    const other = crypto.randomUUID()
    const ran: (string | null)[] = []
    const job = defineJob({ name: 'ops.thing.numbered', payload: z.object({}), handler: (_, context) => void ran.push(context.tenantId) })
    const send = (id: string) => runAsTenant(id, () => dispatch(job, {}, { idempotencyKey: 'order:15' }))
    expect([(await send(tenant)).duplicate, (await send(other)).duplicate]).toEqual([false, false])
    expect([(await send(tenant)).duplicate, (await send(other)).duplicate]).toEqual([true, true])
    // A key stored before 1.0.0-alpha.43 (without the tenant) is still a duplicate, for its own tenant only.
    await getPool()`insert into fellow_jobs (tenant_id, name, status, idempotency_key) values (${tenant}, ${job.name}, 'completed', 'order:16')`
    const old = (id: string) => runAsTenant(id, () => dispatch(job, {}, { idempotencyKey: 'order:16', delay: 3600 }))
    expect([(await old(tenant)).duplicate, (await old(other)).duplicate]).toEqual([true, false])
    // `null` (an optional column passed through) means no key, as before.
    const none = () => runAsTenant(tenant, () => dispatch(job, {}, { idempotencyKey: null as never, delay: 3600 }))
    expect([(await none()).duplicate, (await none()).duplicate]).toEqual([false, false])
    const global = () => dispatch(job, {}, { idempotencyKey: 'order:15' })
    expect([(await global()).duplicate, (await global()).duplicate]).toEqual([false, true])
    await runJobs()
    expect(new Set(ran)).toEqual(new Set([tenant, other, null]))
    expect(ran.length).toBe(3)
  })
})

describe.skipIf(!enabled)('durable events (transactional outbox)', () => {
  test('are recorded with the transaction and delivered once per consumer by workers', async () => {
    const created = defineEvent({ name: 'ops.thing.created', version: 1, payload: z.object({ label: z.string() }) })
    const delivered: string[] = []
    let fail = true
    onEvent(created, async ({ label }) => {
      if (fail) {
        fail = false
        throw new Error('consumer down')
      }
      await once(`indexed:${label}`, async () => void delivered.push(label))
    }, { durable: 'ops.index' })

    await expect(runAsTenant(tenant, () => transaction(async () => {
      await emitEvent(created, { label: 'lost' })
      throw new Error('rollback')
    }))).rejects.toThrow()
    await runAsTenant(tenant, () => transaction(() => emitEvent(created, { label: 'kept' })))
    expect(delivered).toEqual([]) // not inline
    await runJobs()
    await getPool()`update fellow_jobs set run_at = now() where name = 'fellow.event.deliver' and status = 'pending'`
    await runJobs()
    expect(delivered).toEqual(['kept'])
  })
})

describe.skipIf(!enabled)('durable workflows', () => {
  const calls: string[] = []
  const routing = defineWorkflow({
    name: 'ops.document.routing',
    version: 1,
    input: z.object({ doc: z.string() }),
    async run(ctx, input) {
      const reserved = await ctx.step('reserve', () => (calls.push(`reserve:${input.doc}`), 'R1'), { compensate: (id) => void calls.push(`release:${id}`) })
      const decision = await ctx.waitForSignal<{ approved: boolean }>('approval', { timeout: '3d' })
      if (!decision?.approved) throw new Error('rejected')
      await ctx.sleep('cooldown', 1)
      await ctx.step('archive', () => void calls.push('archive'))
      return { reserved }
    },
  })

  const advance = async () => {
    await getPool()`update fellow_jobs set run_at = now() where name = 'fellow.workflow.run' and status = 'pending'`
    await runJobs()
  }

  test('survive suspension: steps run once, signals resume, sleeps wake up, the result is kept', async () => {
    calls.length = 0
    const { id } = await runAsTenant(tenant, () => startWorkflow(routing, { doc: 'D1' }, { idempotencyKey: 'D1' }))
    expect((await runAsTenant(tenant, () => startWorkflow(routing, { doc: 'D1' }, { idempotencyKey: 'D1' }))).duplicate).toBe(true)
    await advance()
    expect((await getWorkflow(id)).status).toBe('waiting')
    await advance() // nothing to do while waiting
    await runAsTenant(tenant, () => signalWorkflow(id, 'approval', { approved: true }))
    await advance()
    expect((await getWorkflow(id)).status).toBe('sleeping')
    await getPool()`update fellow_workflow_steps set wake_at = now() - interval '1 second' where workflow_id = ${id} and step = 'cooldown'`
    await advance()
    const done = await getWorkflow(id)
    expect(done).toMatchObject({ status: 'completed', output: { reserved: 'R1' } })
    expect(calls).toEqual(['reserve:D1', 'archive'])
    expect(done.steps.map((s) => `${s.step}:${s.status}`)).toEqual(['reserve:completed', 'approval:completed', 'cooldown:completed', 'archive:completed'])
    await expect(runAsTenant(crypto.randomUUID(), () => getWorkflow(id))).rejects.toMatchObject({ code: 'workflow.not_found' })
  })

  test('idempotency keys belong to a tenant: another tenant never gets the first one\'s instance', async () => {
    const other = crypto.randomUUID()
    const start = (id: string) => runAsTenant(id, () => startWorkflow(routing, { doc: 'D9' }, { idempotencyKey: 'routing:15' }))
    const mine = await start(tenant)
    const theirs = await start(other)
    try {
      expect(theirs.duplicate).toBe(false)
      expect(theirs.id).not.toBe(mine.id)
      expect(await start(other)).toEqual({ id: theirs.id, duplicate: true })
      expect(await start(tenant)).toEqual({ id: mine.id, duplicate: true })
      // An instance started before 1.0.0-alpha.43 has the key as given: its tenant still gets it back.
      await getPool()`update fellow_workflows set idempotency_key = 'routing:15' where id = ${mine.id}`
      expect(await start(tenant)).toEqual({ id: mine.id, duplicate: true })
    } finally {
      await getPool()`delete from fellow_jobs where name = 'fellow.workflow.run' and payload->>'workflowId' in (${mine.id}, ${theirs.id})`
      await getPool()`delete from fellow_workflows where id in (${mine.id}, ${theirs.id})`
    }
  })

  test('failures and cancellations compensate completed steps', async () => {
    calls.length = 0
    const rejected = await runAsTenant(tenant, () => startWorkflow(routing, { doc: 'D2' }))
    await advance()
    await runAsTenant(tenant, () => signalWorkflow(rejected.id, 'approval', { approved: false }))
    for (let i = 0; i < 6; i++) {
      await getPool()`update fellow_workflows set locked_until = null where id = ${rejected.id}`
      await advance()
    }
    expect(await getWorkflow(rejected.id)).toMatchObject({ status: 'failed', error: 'Error: rejected' })
    expect(calls).toEqual(['reserve:D2', 'release:R1'])

    calls.length = 0
    const cancelled = await runAsTenant(tenant, () => startWorkflow(routing, { doc: 'D3' }))
    await advance()
    await runAsTenant(tenant, () => cancelWorkflow(cancelled.id))
    await advance()
    expect((await getWorkflow(cancelled.id)).status).toBe('cancelled')
    expect(calls).toEqual(['reserve:D3', 'release:R1'])
  })
})

describe.skipIf(!enabled)('scheduler', () => {
  test('queues one job per active tenant and minute, even with several schedulers', async () => {
    const t = await createTenant({ slug: `ops-${suffix}`, name: 'Ops' })
    const ran: (string | null)[] = []
    const job = defineJob({ name: 'ops.report.build', payload: z.object({}), handler: (_, context) => void ran.push(context.tenantId) })
    defineSchedule({ name: 'ops.nightly-report', cron: '0 3 * * *', job })
    const at = new Date('2026-12-04T03:00:20Z')
    const first = await runDueSchedules(at, { force: true })
    const second = await runDueSchedules(at, { force: true })
    expect(first).toBeGreaterThanOrEqual(1)
    expect(second).toBe(0)
    await runJobs()
    expect(ran).toContain(t.id)
    expect(await runDueSchedules(new Date('2026-12-04T03:01:00Z'), { force: true })).toBe(0)
  })

  test('queues the payload the schedule sets, as the job parses it', async () => {
    await createTenant({ slug: `ops-digest-${suffix}`, name: 'Ops digest' })
    const days: number[] = []
    const job = defineJob({ name: 'ops.digest.send', payload: z.object({ days: z.number().int() }), handler: (payload) => void days.push(payload.days) })
    defineSchedule({ name: 'ops.weekly-digest', cron: '0 4 * * 1', job, payload: { days: 7 } })
    expect(await runDueSchedules(new Date('2026-12-07T04:00:10Z'), { force: true })).toBeGreaterThanOrEqual(1)
    await runJobs()
    expect(days.length).toBeGreaterThanOrEqual(1)
    expect(new Set(days)).toEqual(new Set([7]))
  })
})

describe.skipIf(!enabled)('worker', () => {
  // The poll interval is far above every deadline here: only a signal can make these pass.
  const pollMs = 60_000
  const within = async (done: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(5)
    return done()
  }

  test('starts a job when it is dispatched, and only after the transaction commits', async () => {
    let ran = 0
    const job = defineJob({ name: 'ops.wake.run', queue: 'ops-wake', payload: z.object({}), handler: () => void ran++ })
    const worker = startWorker({ queues: ['ops-wake'], pollMs })
    try {
      await Bun.sleep(300) // idle, listening
      await dispatch(job, {})
      expect(await within(() => ran === 1, 3000)).toBe(true)
      await Bun.sleep(100)
      await transaction(async () => {
        await dispatch(job, {})
        await dispatch(job, {})
        await Bun.sleep(150)
        expect(ran).toBe(1)
      })
      expect(await within(() => ran === 3, 3000)).toBe(true)
    } finally {
      await worker.stop()
    }
  }, 15_000)

  test('a freed slot takes the next job at once', async () => {
    let ran = 0
    let active = 0
    let peak = 0
    const job = defineJob({
      name: 'ops.burst.run',
      queue: 'ops-burst',
      payload: z.object({}),
      async handler() {
        peak = Math.max(peak, ++active)
        await Bun.sleep(5)
        active--
        ran++
      },
    })
    for (let i = 0; i < 20; i++) await dispatch(job, {})
    const worker = startWorker({ queues: ['ops-burst'], concurrency: 2, pollMs })
    try {
      expect(await within(() => ran === 20, 5000)).toBe(true)
      expect(peak).toBe(2)
    } finally {
      await worker.stop()
    }
  }, 15_000)

  test('claims no more jobs than it asked for, even when PostgreSQL believes the queue is small', async () => {
    const job = defineJob({ name: 'ops.claim.run', queue: 'ops-claim', payload: z.object({}), handler: () => undefined })
    // Statistics of a small table bring the plan that runs the search for ready jobs once per row of the table.
    await getPool()`analyze fellow_jobs`
    for (let i = 0; i < 20; i++) await dispatch(job, {})
    expect(await runJobs({ queues: ['ops-claim'], max: 1 })).toMatchObject({ processed: 1, completed: 1 })
    const left = (await getPool()`select status, count(*)::int as jobs from fellow_jobs where name = 'ops.claim.run' group by status order by status`) as { status: string; jobs: number }[]
    expect([...left]).toEqual([{ status: 'completed', jobs: 1 }, { status: 'pending', jobs: 19 }])
    expect(await runJobs({ queues: ['ops-claim'] })).toMatchObject({ processed: 19, completed: 19 })
  })

  test('polls without signals, and runs onTick once per interval', async () => {
    let ran = 0
    let ticks = 0
    const job = defineJob({ name: 'ops.delayed.run', queue: 'ops-delayed', payload: z.object({}), handler: () => void ran++ })
    await dispatch(job, {}, { delay: 0.4 })
    const worker = startWorker({ queues: ['ops-delayed'], pollMs: 100, onTick: async () => void ticks++ })
    try {
      expect(await within(() => ran === 1, 4000)).toBe(true)
      expect(ticks).toBeGreaterThanOrEqual(3)
      expect(ticks).toBeLessThanOrEqual(8)
    } finally {
      await worker.stop()
    }
  }, 15_000)
})

describe.skipIf(!enabled)('idempotent routes', () => {
  let count = 0
  const create = defineRoute({
    id: 'ops.things.create',
    method: 'POST',
    path: '/things',
    input: { body: z.object({ label: z.string() }) },
    output: z.object({ n: z.number() }),
    access: { permission: 'ops.thing.write' },
    tenant: 'required',
    idempotent: true,
    status: 201,
    handler: () => ({ n: ++count }),
  })

  test('a retried request with the same key gets the first response; a different body is refused', async () => {
    const token = await signToken({ subject: 'ana', tenantId: tenant, permissions: ['ops.thing.write'] })
    const send = (key: string, body: unknown) =>
      executeRoute(create.contract, new Request('http://x/things', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) }), {})
    const key = `key-${crypto.randomUUID()}`
    const first = await send(key, { label: 'a' })
    const replay = await send(key, { label: 'a' })
    expect([first.status, await first.json()]).toEqual([201, { n: 1 }])
    expect([replay.status, await replay.json(), replay.headers.get('idempotent-replayed')]).toEqual([201, { n: 1 }, 'true'])
    expect((await (await send(key, { label: 'b' })).json()).error.code).toBe('idempotency.key_reused')
    expect(await (await send(`other-${key}`, { label: 'a' })).json()).toEqual({ n: 2 })
  })
})
