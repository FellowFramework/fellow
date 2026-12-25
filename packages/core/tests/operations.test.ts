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
  type WorkflowDefinition,
} from '../src'
import { holding } from '../src/workflow'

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

  test('the time limit of a job is let go of when the job ends', async () => {
    const job = defineJob({ name: 'ops.quick.run', queue: 'ops-quick', timeout: 77, payload: z.object({}), handler: () => undefined })
    await dispatch(job, {})
    const set = spyOn(globalThis, 'setTimeout')
    const cleared = spyOn(globalThis, 'clearTimeout')
    await runJobs({ queues: ['ops-quick'] })
    const limit = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === 77_000)]?.value as unknown
    expect(limit).toBeDefined()
    expect(cleared.mock.calls.some(([timer]) => (timer as unknown) === limit)).toBe(true)
    set.mockRestore()
    cleared.mockRestore()
  })

  test('a job that ends while the database is away is done, and not done again', async () => {
    // The database refuses the end of the job twice. A sequence counts them, as it does not go back with the refused update.
    const clean = 'drop trigger if exists fwtest_away on fellow_jobs; drop function if exists fwtest_away(); drop sequence if exists fwtest_away;'
    await getPool().unsafe(`${clean}
      create sequence fwtest_away;
      create function fwtest_away() returns trigger language plpgsql as $$ begin
        if nextval('fwtest_away') <= 2 then raise exception 'terminating connection due to administrator command' using errcode = '57P01'; end if;
        return new;
      end $$;
      create trigger fwtest_away before update on fellow_jobs for each row
        when (old.name = 'ops.away.run' and new.status <> 'running') execute function fwtest_away()`)
    try {
      let ran = 0
      const job = defineJob({ name: 'ops.away.run', queue: 'ops-away', work: 'once', payload: z.object({}), handler: () => void ran++ })
      await dispatch(job, {})
      expect(await runJobs({ queues: ['ops-away'] })).toMatchObject({ processed: 1, completed: 1 })
      expect(ran).toBe(1)
      expect((await listJobs({ name: 'ops.away.run' })).map(({ status, attempts }) => [status, attempts])).toEqual([['completed', 1]])
    } finally {
      await getPool().unsafe(clean)
    }
  })

  test('a failure does not touch a job that another worker has taken over; a job that is done stays done', async () => {
    const taken = (id: string) => getPool()`update fellow_jobs set locked_by = 'other', attempts = attempts + 1 where id = ${id}`
    const job = defineJob({ name: 'ops.slow.run', queue: 'ops-slow', payload: z.object({ fails: z.boolean() }), handler: async ({ fails }, { jobId }) => {
      await taken(jobId)
      if (fails) throw new Error('late')
    } })
    const read = async (id: string | null) => (await getPool()`select status, attempts, locked_by, last_error from fellow_jobs where id = ${id}`)[0]
    const late = await dispatch(job, { fails: true })
    expect(await runJobs({ queues: ['ops-slow'] })).toEqual({ processed: 1, completed: 0, retried: 0, dead: 0 })
    expect(await read(late.id)).toEqual({ status: 'running', attempts: 2, locked_by: 'other', last_error: null })
    const done = await dispatch(job, { fails: false })
    expect(await runJobs({ queues: ['ops-slow'] })).toMatchObject({ completed: 1 })
    expect(await read(done.id)).toMatchObject({ status: 'completed' })
  })

  test('an error whose message PostgreSQL cannot store still ends the job', async () => {
    const job = defineJob({ name: 'ops.nul.run', queue: 'ops-nul', maxAttempts: 1, payload: z.object({}), handler: () => { throw new Error('read \0 from the file') } })
    await dispatch(job, {})
    expect(await runJobs({ queues: ['ops-nul'] })).toMatchObject({ dead: 1 })
    expect((await listJobs({ name: 'ops.nul.run' }))[0]!.last_error).toBe('Error: read  from the file')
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

  test('a job declared `once` that did not begin is still to run', async () => {
    let ran = 0
    const later = { name: 'ops.refund.create', queue: 'ops-later', work: 'once' as const, payload: z.object({}), handler: () => void ran++ }
    // The new release of the site queued it, and a worker of the one before, which does not have it, took it first.
    const { id } = await dispatch(later, {})
    expect(await runJobs({ queues: ['ops-later'] })).toMatchObject({ processed: 1, retried: 1 })
    defineJob(later)
    await getPool()`update fellow_jobs set run_at = now() where id = ${id}`
    expect(await runJobs({ queues: ['ops-later'] })).toMatchObject({ processed: 1, completed: 1 })
    expect(ran).toBe(1)
    // Its payload is refused before it begins, as a corrected release may accept it.
    defineJob({ ...later, payload: z.object({ order: z.string() }) as never })
    await getPool()`insert into fellow_jobs (name, queue, payload, max_attempts) values ('ops.refund.create', 'ops-later', '{}', 5)`
    expect(await runJobs({ queues: ['ops-later'] })).toMatchObject({ processed: 1, retried: 1 })
    expect(ran).toBe(1)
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

  test('a step, a signal, an input and a result carry any JSON value, and so does a job', async () => {
    const values: z.core.util.JSONType[] = [1, 0, -1.5, true, false, null, 'text', '12', 'null', '{"a":1}', '', [], [1, 'a', null], {}, { a: [{ b: false }] }]
    let carried: unknown[] = []
    let received: unknown
    const echo = defineWorkflow({
      name: 'ops.echo.value',
      version: 1,
      input: z.json(),
      async run(ctx, input) {
        const first = await ctx.step('first', () => input)
        const signal = await ctx.waitForSignal('value')
        carried = [input, first, signal]
        return first
      },
    })
    const job = defineJob({ name: 'ops.echo.job', payload: z.json(), handler: (payload) => void (received = payload) })
    for (const value of values) {
      const { id } = await runAsTenant(tenant, () => startWorkflow(echo, value))
      await advance()
      await runAsTenant(tenant, () => signalWorkflow(id, 'value', value))
      await runAsTenant(tenant, () => dispatch(job, value))
      await advance()
      expect([carried, received]).toEqual([[value, value, value], value])
      expect(await getWorkflow(id)).toMatchObject({ status: 'completed', output: value })
    }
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

  test('past its timeout, nothing new runs and what was done is undone, also when nobody answers', async () => {
    const did: string[] = []
    const limited = defineWorkflow({
      name: 'ops.limited.wait',
      version: 1,
      input: z.object({}),
      timeout: '1h',
      async run(ctx) {
        await ctx.step('reserve', () => 'R1', { compensate: (code) => void did.push(`release:${code}`) })
        await ctx.waitForSignal('approval')
        await ctx.step('archive', () => void did.push('archive'))
      },
    })
    const wakes = async (id: string) => {
      const [row] = await getPool()`
        select extract(epoch from w.wake_at - now())::int as workflow, extract(epoch from j.run_at - now())::int as job
        from fellow_workflows w join fellow_jobs j on j.payload->>'workflowId' = w.id::text and j.status = 'pending' where w.id = ${id}` as unknown as { workflow: number; job: number }[]
      return [row!.workflow, row!.job]
    }
    const napping = defineWorkflow({ name: 'ops.napping.wait', version: 1, input: z.object({}), timeout: '1h', run: (ctx) => ctx.sleep('nap', '10m') })
    const nap = await runAsTenant(tenant, () => startWorkflow(napping, {}))
    await advance()
    for (const seconds of await wakes(nap.id)) expect(Math.abs(seconds - 600)).toBeLessThan(30) // its own time comes first
    await runAsTenant(tenant, () => cancelWorkflow(nap.id))
    await advance()

    for (const answered of [true, false]) {
      const { id } = await runAsTenant(tenant, () => startWorkflow(limited, {}))
      await advance()
      // It wakes at its timeout, as the wait has none of its own.
      for (const seconds of await wakes(id)) expect(Math.abs(seconds - 3600)).toBeLessThan(30)
      await getPool()`update fellow_workflows set deadline = now() where id = ${id}`
      if (answered) await runAsTenant(tenant, () => signalWorkflow(id, 'approval'))
      await advance()
      expect(await getWorkflow(id)).toMatchObject({ status: 'failed', error: 'FellowError: Workflow exceeded its timeout.' })
      expect(did.splice(0)).toEqual(['release:R1'])
    }
  })

  test('a step that stops its worker every time is given up, and what came before it is undone', async () => {
    const did: string[] = []
    const heavy = defineWorkflow({
      name: 'ops.heavy.convert',
      version: 1,
      input: z.object({}),
      maxAttempts: 2,
      async run(ctx) {
        await ctx.step('reserve', () => 'R1', { compensate: (code) => void did.push(`release:${code}`) })
        await ctx.step('convert', () => void did.push('convert'))
      },
    })
    const start = async () => {
      const { id } = await runAsTenant(tenant, () => startWorkflow(heavy, {}))
      // What a worker that stopped in the second step leaves behind.
      await getPool()`insert into fellow_workflow_steps (workflow_id, step, kind, status, output, finished_at) values (${id}, 'reserve', 'step', 'completed', ${'R1'}, now())`
      return id
    }
    const lose = async (id: string, attempts: number) => {
      await getPool()`update fellow_jobs set status = 'running', attempts = ${attempts}, locked_by = 'gone', locked_until = now() - interval '1 second' where name = 'fellow.workflow.run' and payload->>'workflowId' = ${id}`
      await runJobs()
    }
    const once = await start()
    await lose(once, 2) // the deploy that stopped its last attempt
    expect((await getWorkflow(once)).status).toBe('completed')
    expect(did.splice(0)).toEqual(['convert'])
    const busy = await start() // it waited for another worker to let go of the workflow, many times
    await getPool()`update fellow_jobs set attempts = 9, run_at = now() where name = 'fellow.workflow.run' and payload->>'workflowId' = ${busy}`
    await runJobs()
    expect((await getWorkflow(busy)).status).toBe('completed')
    expect(did.splice(0)).toEqual(['convert'])

    const id = await start()
    await lose(id, 3)
    expect(await getWorkflow(id)).toMatchObject({ status: 'failed', error: 'FellowError: Its worker stopped before the end, and not only once: 3 attempts of 2. A step may be what stops it.' })
    expect(did.splice(0)).toEqual(['release:R1'])

    // Undoing is what stops it: it is not tried for ever either.
    const hopeless = await start()
    await getPool()`update fellow_workflows set cancel_requested = true, error = 'Error: no' where id = ${hopeless}`
    await lose(hopeless, 25)
    expect(await getWorkflow(hopeless)).toMatchObject({ status: 'failed', error: 'Error: no; compensation failed: its worker stopped before the end' })
    expect(did).toEqual([])
  })

  test('undoing that fails is tried again, and what is undone already stays undone', async () => {
    const did: string[] = []
    let broken: 'reading' | 'undoing' | null = null
    const paid = defineWorkflow({
      name: 'ops.paid.order',
      version: 1,
      input: z.object({}),
      async run(ctx) {
        await ctx.step('reserve', () => 'R1', { compensate: () => { if (broken === 'undoing') throw new Error('the bank is away'); did.push('release') } })
        if (broken === 'reading') throw new Error('the catalog is away')
        await ctx.step('charge', () => 'C1', { compensate: () => void did.push('refund') })
        await ctx.waitForSignal('never')
      },
    })
    const { id } = await runAsTenant(tenant, () => startWorkflow(paid, {}))
    await advance()
    await runAsTenant(tenant, () => cancelWorkflow(id))
    // The code did not get to the second step: undoing only the first would leave a charge that nobody knows of.
    broken = 'reading'
    await advance()
    expect([(await getWorkflow(id)).status, did]).toEqual(['running', []])
    broken = 'undoing'
    await advance()
    expect([(await getWorkflow(id)).status, did]).toEqual(['running', ['refund']])
    broken = null
    await advance()
    expect((await getWorkflow(id)).status).toBe('cancelled')
    expect(did.splice(0)).toEqual(['refund', 'release'])

    // One that never works is said at the last attempt: the workflow was not undone, so it was not cancelled.
    const other = await runAsTenant(tenant, () => startWorkflow(paid, {}))
    await advance()
    await runAsTenant(tenant, () => cancelWorkflow(other.id))
    broken = 'undoing'
    await getPool()`update fellow_jobs set attempts = 24 where name = 'fellow.workflow.run' and status = 'pending' and payload->>'workflowId' = ${other.id}`
    await advance()
    expect(await getWorkflow(other.id)).toMatchObject({ status: 'failed', error: 'compensation failed: the bank is away' })
  })

  test('what ran in every branch is undone, also in the ones that are behind', async () => {
    const did: string[] = []
    let ready = false
    const trip = defineWorkflow({
      name: 'ops.trip.book',
      version: 1,
      input: z.object({}),
      async run(ctx) {
        const book = (name: string) => ctx.step(name, () => name, { compensate: () => void did.push(name) })
        const flight = async () => {
          for (const name of ['flight', 'seat', 'meal']) {
            await Bun.sleep(5)
            await book(name)
          }
        }
        const hotel = () => ctx.step('hotel', async () => { await Bun.sleep(150); if (!ready) throw new Error('no rooms') })
        await Promise.all([hotel(), flight()])
      },
    })
    const { id } = await runAsTenant(tenant, () => startWorkflow(trip, {}))
    await advance()
    expect((await getWorkflow(id)).steps.map(({ step }) => step)).toEqual(['flight', 'seat', 'meal'])
    await runAsTenant(tenant, () => cancelWorkflow(id))
    ready = true
    await advance()
    expect((await getWorkflow(id)).status).toBe('cancelled')
    expect(did.sort()).toEqual(['flight', 'meal', 'seat'])
  })

  test('one that asks for more attempts than its job has fails with the last of them, and always ends', async () => {
    const stubborn = defineWorkflow({ name: 'ops.stubborn.try', version: 1, input: z.object({}), maxAttempts: 40, run: () => { throw new Error('no') } })
    const after = async (attempts: number) => {
      const { id } = await runAsTenant(tenant, () => startWorkflow(stubborn, {}))
      await getPool()`update fellow_jobs set attempts = ${attempts} where name = 'fellow.workflow.run' and payload->>'workflowId' = ${id}`
      await advance()
      return await getWorkflow(id)
    }
    expect(await after(23)).toMatchObject({ status: 'failed', error: 'Error: no' })
    expect(await after(24)).toMatchObject({ status: 'failed', error: 'FellowError: Its worker stopped before the end, and not only once: 24 attempts of 24. A step may be what stops it.' })
  })

  test('undoing after the last attempt has attempts of its own, and does not forget why', async () => {
    const did: string[] = []
    let away = 2
    const paid = defineWorkflow({
      name: 'ops.paid.once',
      version: 1,
      input: z.object({}),
      maxAttempts: 1,
      async run(ctx) {
        await ctx.step('charge', () => 'C1', { compensate: async () => {
          // Whoever goes on from here, when this worker stops, does not ship what was refunded.
          expect(await getWorkflow(ctx.workflowId)).toMatchObject({ status: 'running', cancel_requested: true, error: 'Error: no truck' })
          if (away-- > 0) throw new Error('the bank is away')
          did.push('refund')
        } })
        await ctx.step('ship', () => { did.push('ship'); throw new Error('no truck') })
      },
    })
    const { id } = await runAsTenant(tenant, () => startWorkflow(paid, {}))
    await advance()
    await advance()
    expect([away, await getWorkflow(id), did]).toMatchObject([0, { status: 'running', error: 'Error: no truck' }, ['ship']])
    await advance()
    expect([await getWorkflow(id), did]).toMatchObject([{ status: 'failed', error: 'Error: no truck' }, ['ship', 'refund']])
  })

  test('what the code does not get to again cannot be undone, and is said by name', async () => {
    const changed = defineWorkflow({ name: 'ops.changed.code', version: 1, input: z.object({}), run: (ctx) => ctx.waitForSignal('never') })
    const { id } = await runAsTenant(tenant, () => startWorkflow(changed, {}))
    await getPool()`insert into fellow_workflow_steps (workflow_id, step, kind, status, finished_at) values (${id}, 'charge', 'step', 'completed', now())`
    await runAsTenant(tenant, () => cancelWorkflow(id))
    holding.replay = 0.2
    await advance()
    holding.replay = 10
    expect(await getWorkflow(id)).toMatchObject({ status: 'cancelled', error: 'not undone, as the code did not get to them again: charge' })
  })

  describe('one run at a time', () => {
    const did: string[] = []
    let gate = Promise.withResolvers<void>()
    let begun = Promise.withResolvers<void>()
    const convert = defineWorkflow({
      name: 'ops.video.convert',
      version: 1,
      input: z.object({}),
      maxAttempts: 2,
      async run(ctx) {
        await ctx.step('convert', async () => { did.push('convert'); begun.resolve(); await gate.promise }, { compensate: () => void did.push('undo convert') })
        await ctx.step('deliver', () => void did.push('deliver'))
      },
    })
    /** Starts it, and returns when its first step is running. */
    const converting = async (definition: WorkflowDefinition<z.ZodObject> = convert) => {
      did.length = 0
      gate = Promise.withResolvers()
      begun = Promise.withResolvers()
      const { id } = await runAsTenant(tenant, () => startWorkflow(definition, {}))
      const run = runJobs()
      await begun.promise
      return { id, run }
    }
    const jobsOf = async (id: string) => await getPool()`select status, attempts, locked_by from fellow_jobs where name = 'fellow.workflow.run' and payload->>'workflowId' = ${id} and status <> 'completed' order by id`
    const usual = { ...holding }
    beforeAll(() => void Object.assign(holding, { lease: 0.6, pulse: 0.15 }))
    afterAll(() => void Object.assign(holding, usual))

    test('a step may take longer than the workflow is held for, and who comes meanwhile loses no attempt', async () => {
      const { id, run } = await converting()
      for (let i = 0; i < 4; i++) {
        await Bun.sleep(300)
        await runAsTenant(tenant, () => signalWorkflow(id, `news ${i}`)) // it brings a job for the workflow
        await advance()
      }
      expect(await jobsOf(id)).toEqual([{ status: 'running', attempts: 1, locked_by: expect.any(String) }, ...Array(4).fill({ status: 'pending', attempts: 0, locked_by: null })])
      gate.resolve()
      await run
      await advance()
      expect((await getWorkflow(id)).status).toBe('completed')
      expect(did).toEqual(['convert', 'deliver'])
      expect(await jobsOf(id)).toEqual([])
    })

    test('a worker that was lost is still that after waiting', async () => {
      const { id, run } = await converting()
      await getPool()`insert into fellow_jobs (name, queue, payload, envelope, tenant_id, status, attempts, max_attempts, locked_by, locked_until) select name, queue, payload, envelope, tenant_id, 'running', 3, max_attempts, 'gone', now() - interval '1 second' from fellow_jobs where payload->>'workflowId' = ${id}`
      await advance()
      expect((await jobsOf(id))[1]).toEqual({ status: 'running', attempts: 3, locked_by: null })
      gate.resolve()
      await run
    })

    test('a run whose sign of life got no answer still has its workflow', async () => {
      const { id, run } = await converting()
      // What a connection that breaks between the write and its answer leaves behind.
      await getPool()`update fellow_workflows set locked_until = locked_until + interval '1 millisecond' where id = ${id}`
      gate.resolve()
      await run
      expect((await getWorkflow(id)).status).toBe('completed')
      expect(did).toEqual(['convert', 'deliver'])
    })

    /** Its process gave no sign of life for longer than it may, and another run has the workflow. */
    const takeOver = async (id: string) => {
      await Bun.sleep(400)
      await getPool()`update fellow_workflows set locked_until = now() + interval '1 hour' where id = ${id}`
    }

    test('a run that lost its workflow writes nothing more and begins nothing more', async () => {
      Object.assign(holding, { lease: 0.3, pulse: 60 })
      const { id, run } = await converting()
      await takeOver(id)
      gate.resolve()
      await run
      expect((await getWorkflow(id)).steps).toEqual([])
      expect(did).toEqual(['convert'])
      expect(await jobsOf(id)).toEqual([{ status: 'pending', attempts: 0, locked_by: null }])
      await getPool()`update fellow_workflows set locked_until = null where id = ${id}`
      await advance()
      expect((await getWorkflow(id)).status).toBe('completed')
      expect(did).toEqual(['convert', 'convert', 'deliver'])

      const both = await converting() // another worker has the job too
      await takeOver(both.id)
      await getPool()`update fellow_jobs set locked_by = 'another', attempts = 2 where payload->>'workflowId' = ${both.id}`
      gate.resolve()
      await both.run
      expect(await jobsOf(both.id)).toEqual([{ status: 'running', attempts: 2, locked_by: 'another' }])
      await getPool()`delete from fellow_jobs where payload->>'workflowId' = ${both.id}`
      Object.assign(holding, { lease: 0.6, pulse: 0.15 })
    })

    test('once a run finds that another one had its workflow, no branch begins anything', async () => {
      const found = Promise.withResolvers<void>()
      const { id, run } = await converting(defineWorkflow({
        ...convert,
        name: 'ops.video.tell',
        run: (ctx) => Promise.all([
          ctx.step('convert', async () => { did.push('convert'); begun.resolve(); await gate.promise }),
          found.promise.then(() => ctx.step('tell', () => void did.push('tell'))),
        ]),
      }))
      await getPool()`update fellow_workflows set locked_until = null where id = ${id}` // the other one left already
      await Bun.sleep(300) // a sign of life is due
      found.resolve()
      await Bun.sleep(20)
      gate.resolve()
      await run
      expect([did, (await getWorkflow(id)).steps]).toEqual([['convert'], []])
      await getPool()`delete from fellow_jobs where payload->>'workflowId' = ${id}`
    })

    test('a cancellation, or the timeout, that comes while a step runs lets nothing else begin', async () => {
      const last = defineWorkflow({ name: 'ops.video.last', version: 1, input: z.object({}), maxAttempts: 1, run: (ctx) => ctx.step('convert', async () => { did.push('convert'); begun.resolve(); await gate.promise }, { compensate: () => void did.push('undo convert') }) })
      for (const definition of [convert, last]) {
        const cancelled = await converting(definition)
        await runAsTenant(tenant, () => cancelWorkflow(cancelled.id))
        gate.resolve()
        await cancelled.run
        await advance()
        expect((await getWorkflow(cancelled.id)).status).toBe('cancelled')
        expect(did).toEqual(['convert', 'undo convert'])
      }

      const late = await converting(defineWorkflow({ ...convert, name: 'ops.video.late', timeout: 0.5 }))
      await Bun.sleep(600)
      gate.resolve()
      await late.run
      await advance()
      expect(await getWorkflow(late.id)).toMatchObject({ status: 'failed', error: 'FellowError: Workflow exceeded its timeout.' })
      expect(did).toEqual(['convert', 'undo convert'])
    })

    test('what the other branches are running is kept when one of them waits or fails', async () => {
      let fails = true
      const trip = defineWorkflow({
        name: 'ops.trip.branches',
        version: 1,
        input: z.object({ waits: z.boolean() }),
        async run(ctx, { waits }) {
          const flight = async () => {
            for (const name of ['flight', 'seat']) await ctx.step(name, async () => { did.push(name); await Bun.sleep(100) })
          }
          await Promise.all([waits ? ctx.waitForSignal('approval') : ctx.step('hotel', () => { if (fails) throw new Error('no rooms') }), flight()])
        },
      })
      did.length = 0
      const waiting = await runAsTenant(tenant, () => startWorkflow(trip, { waits: true }))
      await advance()
      expect((await getWorkflow(waiting.id)).status).toBe('waiting')
      expect(did).toEqual(['flight', 'seat'])
      await runAsTenant(tenant, () => signalWorkflow(waiting.id, 'approval'))
      await advance()
      expect((await getWorkflow(waiting.id)).status).toBe('completed')

      const failing = await runAsTenant(tenant, () => startWorkflow(trip, { waits: false }))
      await advance()
      expect(did.splice(0)).toEqual(['flight', 'seat', 'flight']) // what was running ended, and nothing else began
      fails = false
      await advance()
      expect((await getWorkflow(failing.id)).status).toBe('completed')
      expect(did).toEqual(['seat'])
    })

    test('a branch that begins nothing more lets go of what it holds around its steps', async () => {
      let free = 2
      const queued: (() => void)[] = []
      /** Two at a time in this process, as the usual limiters do. */
      const limit = async <T>(work: () => Promise<T>): Promise<T> => {
        if (free > 0) free--
        else await new Promise<void>((next) => queued.push(next))
        try {
          return await work()
        } finally {
          const next = queued.shift()
          if (next) next()
          else free++
        }
      }
      let fails = true
      const files = defineWorkflow({
        name: 'ops.files.convert',
        version: 1,
        input: z.object({}),
        async run(ctx) {
          const file = (name: string) => limit(() => ctx.step(name, async () => { if (name === 'b' && fails) throw new Error('no space'); await Bun.sleep(20); did.push(name) }))
          const album = () => ctx.step('album', async () => { await Bun.sleep(60); await ctx.step('cover', () => void did.push('cover')) }) // a step in a step
          await Promise.all([...['a', 'b', 'c', 'd', 'e'].map(file), album()])
        },
      })
      did.length = 0
      const { id } = await runAsTenant(tenant, () => startWorkflow(files, {}))
      await advance()
      expect(await getWorkflow(id)).toMatchObject({ status: 'running', error: 'Error: no space' })
      expect([did.splice(0), free, queued]).toEqual([['a', 'c'], 2, []]) // `c` took the place of the one that failed
      fails = false
      await advance()
      expect((await getWorkflow(id)).status).toBe('completed')
      expect(did.sort()).toEqual(['b', 'cover', 'd', 'e'])
    })

    test('a wait counts from when it begins, not from the start of the run', async () => {
      const slow = defineWorkflow({ name: 'ops.slow.ask', version: 1, input: z.object({ sleeps: z.boolean() }), async run(ctx, { sleeps }) {
        await ctx.step('convert', () => Bun.sleep(1100))
        return sleeps ? await ctx.sleep('answer', 1) : await ctx.waitForSignal('answer', { timeout: 1 })
      } })
      for (const sleeps of [true, false]) {
        const { id } = await runAsTenant(tenant, () => startWorkflow(slow, { sleeps }))
        await runJobs()
        const { status, steps } = await getWorkflow(id)
        expect(status).toBe(sleeps ? 'sleeping' : 'waiting')
        const [convert, answer] = steps
        expect(answer!.wake_at!.getTime() - convert!.finished_at!.getTime()).toBeGreaterThan(990) // one second, and not what was left of it
      }
    })

    test('a branch that takes its time between two steps is come back for while the others wait', async () => {
      const ask = defineWorkflow({
        name: 'ops.ask.approval',
        version: 1,
        input: z.object({}),
        async run(ctx) {
          const remind = async () => {
            for (const name of ['mail', 'chat']) {
              await Bun.sleep(150) // it reads who to tell
              await ctx.step(name, () => void did.push(name))
            }
            await Bun.sleep(150)
            await ctx.sleep('a day', '1d')
          }
          await Promise.all([ctx.waitForSignal('approval'), remind()])
        },
      })
      did.length = 0
      const { id } = await runAsTenant(tenant, () => startWorkflow(ask, {}))
      const state = async () => { const { status, wake_at } = await getWorkflow(id); return [status, wake_at && Math.round((wake_at.getTime() - Date.now()) / 3_600_000)] }
      await runJobs()
      expect([await state(), did]).toEqual([['waiting', null], []])
      for (let i = 0; i < 3; i++) {
        await Bun.sleep(200) // the branch gets to its step, and finds that the run left
        await runJobs()
      }
      expect([await state(), did]).toEqual([['waiting', 24], ['mail', 'chat']])
      expect(await jobsOf(id)).toEqual([{ status: 'pending', attempts: 0, locked_by: null }]) // the one that wakes it
      await runAsTenant(tenant, () => cancelWorkflow(id))
      await advance()
    })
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

  test('takes one job at a time among those that lost their worker, next to the others', async () => {
    const active = { lost: 0, fresh: 0 }
    const peak = { lost: 0, fresh: 0 }
    let ran = 0
    const job = defineJob({ name: 'ops.retake.run', queue: 'ops-retake', payload: z.object({ kind: z.enum(['lost', 'fresh']) }), async handler({ kind }) {
      peak[kind] = Math.max(peak[kind], ++active[kind])
      await Bun.sleep(60)
      active[kind]--
      ran++
    } })
    for (const kind of ['lost', 'lost', 'lost', 'fresh', 'fresh'] as const) await dispatch(job, { kind })
    await getPool()`update fellow_jobs set status = 'running', attempts = 1, locked_by = 'gone', locked_until = now() - interval '1 second' where name = 'ops.retake.run' and payload->>'kind' = 'lost'`
    const worker = startWorker({ queues: ['ops-retake'], concurrency: 5, pollMs })
    try {
      expect(await within(() => ran === 5, 5000)).toBe(true)
      expect(peak).toEqual({ lost: 1, fresh: 2 })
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

  test('takes the oldest first across its queues, by the index, however many wait', async () => {
    const ran: number[] = []
    const payload = z.object({ n: z.number() })
    const jobs = ['ops-east', 'ops-west'].map((queue) => defineJob({ name: `ops.${queue.slice(4)}.run`, queue, payload, handler: ({ n }) => void ran.push(n) }))
    for (const n of [3, 1, 4, 2]) await dispatch(jobs[n % 2]!, { n }, { runAt: new Date(Date.now() - 60_000 + n * 1000) })
    await runJobs({ queues: ['ops-east', 'ops-west'] })
    expect(ran).toEqual([1, 2, 3, 4])

    // What the worker asks of PostgreSQL, planned over a queue that is long for a table with this many rows.
    let search: [strings: string[], ...values: unknown[]] | undefined
    const pool = getPool()
    const spy = spyOn(await import('../src/db'), 'getPool').mockImplementation(
      () =>
        new Proxy(pool, {
          apply(target, self, args) {
            if (args[0].join('').includes('skip locked')) search = args as typeof search
            return Reflect.apply(target as never, self, args)
          },
        }),
    )
    await runJobs({ queues: ['ops-long', 'ops-east'] }).finally(() => spy.mockRestore())
    const [strings, ...values] = search!
    await transaction(async () => {
      await sql`insert into fellow_jobs (name, queue, payload, envelope, max_attempts) select 'ops.long.run', 'ops-long', '{}', '{}', 5 from generate_series(1, 20000)`
      await sql`analyze fellow_jobs`
      const explain = [`explain ${strings[0]}`, ...strings.slice(1)] as unknown as TemplateStringsArray
      Object.defineProperty(explain, 'raw', { value: explain }) // what makes of it a template for Bun.SQL
      const plan = (await sql<Record<string, string>>(explain, ...values)).map((row) => Object.values(row)[0]).join('\n')
      const ready = /CTE ready\n([\s\S]*?)\n\s+CTE /.exec(plan)![1]!
      expect(ready).toContain('fellow_jobs_ready_idx')
      expect(ready).not.toContain('Sort')
      throw new Error('rollback')
    }).catch((cause: Error) => expect(cause.message).toBe('rollback'))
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
