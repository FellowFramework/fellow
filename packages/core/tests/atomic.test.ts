import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
  audit,
  bootApp,
  closeDb,
  configureCache,
  defineChannel,
  createApiKey,
  apiKeyBearer,
  defineRoute,
  defineWorkflow,
  endSessionsOf,
  eventStreamHandler,
  executeRoute,
  getContext,
  getPool,
  grantEntitlement,
  listApiKeys,
  listAudit,
  listWorkflows,
  memoryStore,
  pruneAudit,
  recentSignIn,
  registerApp,
  resetApp,
  resetChannels,
  resetEnv,
  revokeApiKey,
  runAsTenant,
  signalWorkflow,
  sql,
  startSession,
  startWorkflow,
  transaction,
  verifyAuditChain,
  type AppDefinition,
  type SessionAccess,
} from '../src'
import { testIdentity } from '../src/testing'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()

// Requires DATABASE_URL with the core migrations applied (`fellow migrate` in any app).
const enabled = !!process.env.DATABASE_URL
const tenant = crypto.randomUUID()
const modules = [
  {
    id: 'notes',
    version: '1.0.0',
    fellow: '^1.0.0-alpha.0',
    dependencies: {},
    permissions: { 'notes.note.read': 'Read', 'notes.note.write': 'Write' },
    roles: { 'notes.editor': { description: 'Edits', permissions: ['notes.note.write'] }, 'notes.reader': { description: 'Reads', permissions: ['notes.note.read'] } },
    entitlements: [],
  },
]
const start = (app: Omit<AppDefinition, 'modules'> = {}) => {
  resetApp()
  configureCache(memoryStore())
  registerApp({ modules, ...app })
}

beforeAll(async () => {
  if (!enabled) return
  await getPool().unsafe(`
    drop table if exists fwtest_atomic;
    create table fwtest_atomic (id uuid primary key default gen_random_uuid(), tenant_id uuid not null, title text not null);
    alter table fwtest_atomic enable row level security;
    alter table fwtest_atomic force row level security;
    create policy tenant_isolation on fwtest_atomic
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`)
})
beforeEach(() => start())
afterAll(async () => {
  if (enabled) {
    await getPool().unsafe('drop table if exists fwtest_atomic')
    await getPool()`delete from fellow_sessions where subject like 'fwatomic-%'`
    await getPool()`delete from fellow_api_keys where tenant_id = ${tenant}`
    await getPool()`delete from fellow_workflows where tenant_id = ${tenant}`
    await getPool()`delete from fellow_jobs where envelope->>'tenantId' = ${tenant}`
    await getPool()`delete from fellow_idempotency where scope like ${`${tenant}:%`}`
  }
  resetApp()
  await closeDb()
})

const titles = () => runAsTenant(tenant, async () => (await sql<{ title: string }>`select title from fwtest_atomic order by title`).map((row) => row.title))
const audited = (action: string) => runAsTenant(tenant, () => listAudit({ action }))

describe.skipIf(!enabled)('a change and its record', () => {
  const save = (title: string) => sql`insert into fwtest_atomic (tenant_id, title) values (${tenant}, ${title})`

  test('without `atomicAudit` the entry stays when the transaction is undone', async () => {
    await runAsTenant(tenant, () => transaction(async () => {
      await save('undone, as before')
      await audit('fwtest.before')
      throw new Error('undo')
    })).catch(() => {})
    expect(await titles()).not.toContain('undone, as before')
    expect(await audited('fwtest.before')).toHaveLength(1)
  })

  test('with it, both are saved or neither is', async () => {
    start({ atomicAudit: true })
    await runAsTenant(tenant, () => transaction(async () => {
      await save('undone')
      await audit('fwtest.undone')
      throw new Error('undo')
    })).catch(() => {})
    expect(await titles()).not.toContain('undone')
    expect(await audited('fwtest.undone')).toEqual([])

    await runAsTenant(tenant, () => transaction(async () => {
      await audit('fwtest.kept', { data: { order: 1 } })
      await save('kept')
      await audit('fwtest.kept', { data: { order: 2 } })
    }))
    expect(await titles()).toContain('kept')
    expect((await audited('fwtest.kept')).map((entry) => entry.data)).toEqual([{ order: 2 }, { order: 1 }])
    expect(await runAsTenant(tenant, verifyAuditChain)).toMatchObject({ ok: true })
  })

  test('a record that cannot be written undoes the change', async () => {
    start({ atomicAudit: true })
    const saving = runAsTenant(tenant, () => transaction(async () => {
      await save('without a record')
      await audit('fwtest.refused', { ip: 'not \u0000 text' })
    }))
    await expect(saving).rejects.toThrow()
    expect(await titles()).not.toContain('without a record')
  })

  test('what was denied is recorded even when the transaction is undone', async () => {
    start({ atomicAudit: true })
    await runAsTenant(tenant, () => transaction(async () => {
      await audit('fwtest.denied', { outcome: 'denied' })
      throw new Error('undo')
    })).catch(() => {})
    expect(await audited('fwtest.denied')).toHaveLength(1)
  })

  test('keys and workflows belong to the transaction that made them, and so does their record', async () => {
    const importNotes = defineWorkflow({ name: 'notes.import', version: 1, input: z.object({}), run: async () => {} })
    const old = await runAsTenant(tenant, () => createApiKey({ name: 'Old', permissions: ['notes.note.read'] }))
    const make = (undo: boolean) =>
      runAsTenant(tenant, () => transaction(async () => {
        const { key } = await createApiKey({ name: 'New', permissions: ['notes.note.read'] })
        expect((await listApiKeys()).map(({ name }) => name).sort()).toEqual(['New', 'Old'])
        const started = await startWorkflow(importNotes, {}, { idempotencyKey: 'import-1' })
        // It is there for who started it, before it is for the others.
        await signalWorkflow(started.id, 'ready')
        await revokeApiKey(old.key.id)
        if (undo) throw new Error('undo')
        return { key, started }
      }))
    const state = async () => ({
      keys: (await runAsTenant(tenant, () => listApiKeys())).map(({ name }) => name).sort(),
      workflows: (await listWorkflows({ name: 'notes.import', tenantId: tenant })).length,
      jobs: ((await getPool()`select count(*)::int as n from fellow_jobs where name = 'fellow.workflow.run' and envelope->>'tenantId' = ${tenant}`) as { n: number }[])[0]!.n,
      created: (await audited('api_key.created')).length,
      revoked: (await audited('api_key.revoked')).length,
      started: (await audited('workflow.started')).length,
    })
    start({ atomicAudit: true })
    const before = await state()
    await make(true).catch(() => {})
    expect(await state()).toEqual(before)
    // The key of the attempt that was undone is free: the same start is the first one.
    const { started } = await make(false)
    expect(started.duplicate).toBe(false)
    expect(await state()).toEqual({ keys: ['New'], workflows: 1, jobs: before.jobs + 2, created: before.created + 1, revoked: before.revoked + 1, started: 1 })

    // Without it, a key is saved at once and its record stays, as always. A workflow without its job is no use to anybody.
    start()
    const kept = await state()
    await runAsTenant(tenant, () => transaction(async () => {
      await createApiKey({ name: 'Kept', permissions: ['notes.note.read'] })
      await startWorkflow(importNotes, {}, { idempotencyKey: 'import-2' })
      throw new Error('undo')
    })).catch(() => {})
    expect(await state()).toMatchObject({ keys: ['Kept', 'New'], created: kept.created + 1, workflows: kept.workflows, jobs: kept.jobs })
  })

  test('what is saved at once has its record at once', async () => {
    start({ atomicAudit: true })
    await transaction(async () => {
      await grantEntitlement(tenant, 'notes.pro')
      throw new Error('undo')
    }).catch(() => {})
    expect(await getPool()`select 1 from fellow_entitlements where tenant_id = ${tenant} and key = 'notes.pro'`).toHaveLength(1)
    expect(await audited('entitlement.granted')).toHaveLength(1)
    await getPool()`delete from fellow_entitlements where tenant_id = ${tenant}`
  })

  test('a record that comes after its transaction ended is saved by itself', async () => {
    start({ atomicAudit: true })
    let late: Promise<void> | undefined
    await runAsTenant(tenant, () => transaction(async () => {
      late = Bun.sleep(30).then(() => audit('fwtest.late'))
      await save('before the late one')
    }))
    await late
    expect(await audited('fwtest.late')).toHaveLength(1)
  })

  test('many transactions of a tenant at once keep the chain whole', async () => {
    start({ atomicAudit: true })
    await Promise.all(Array.from({ length: 30 }, (_, index) => runAsTenant(tenant, () => transaction(async () => {
      await audit('fwtest.many', { data: { index } })
      await save(`many ${index}`)
    }))))
    expect(await audited('fwtest.many')).toHaveLength(30)
    expect(await runAsTenant(tenant, verifyAuditChain)).toMatchObject({ ok: true })
  })

  test('the time of an entry is the one it was written at, so the first ones are the oldest', async () => {
    start({ atomicAudit: true })
    let recorded = () => {}
    const slow = runAsTenant(tenant, () => transaction(async () => {
      await audit('fwtest.order', { data: { who: 'slow' } })
      await new Promise<void>((done) => (recorded = done))
    }))
    await Bun.sleep(20)
    await runAsTenant(tenant, () => audit('fwtest.order', { data: { who: 'fast' } }))
    recorded()
    await slow
    const entries = (await audited('fwtest.order')).reverse()
    expect(entries.map((entry) => entry.data.who)).toEqual(['fast', 'slow'])
    expect(entries[1]!.created_at.getTime()).toBeGreaterThanOrEqual(entries[0]!.created_at.getTime())
  })

  test('what a transaction without a tenant did is recorded with it, for the tenant it names', async () => {
    start({ atomicAudit: true })
    const other = crypto.randomUUID()
    const both = async (fails: boolean) => {
      await audit('fwtest.global', { tenantId: tenant })
      await audit('fwtest.global', { tenantId: other })
      if (fails) throw new Error('undo')
    }
    await transaction(() => both(true)).catch(() => {})
    expect(await audited('fwtest.global')).toEqual([])
    await transaction(() => both(false))
    for (const id of [tenant, other]) expect((await runAsTenant(id, () => listAudit({ action: 'fwtest.global' }))).map((entry) => entry.tenant_id)).toEqual([id])
  })

  test('retention deletes from the start of the chain, and never from its middle', async () => {
    const old = crypto.randomUUID()
    const left = () => runAsTenant(old, async () => (await sql<{ action: string }>`select action from fellow_audit_log order by id`).map((entry) => entry.action))
    // As before 1.0.0-beta.10, when the third could be written after the second with an older time.
    await runAsTenant(old, async () => {
      for (const [action, days] of [['first', 10], ['second', 3], ['third', 8], ['fourth', 0]] as const) {
        await sql`insert into fellow_audit_log (tenant_id, action, outcome, prev_hash, hash, created_at) values (${old}, ${action}, 'success', '', '', now() - make_interval(days => ${days}))`
      }
    })
    expect(await runAsTenant(old, () => pruneAudit(5))).toBe(1)
    expect(await left()).toEqual(['second', 'third', 'fourth'])
    expect(await runAsTenant(old, () => pruneAudit(1))).toBe(2)
    expect(await runAsTenant(old, () => pruneAudit(0))).toBe(1)
    expect(await runAsTenant(old, verifyAuditChain)).toEqual({ ok: true, entries: 0 })
  })
})

describe.skipIf(!enabled)('a route with `atomic`', () => {
  let runs = 0
  let failAfterSaving = false
  let answer: Response | undefined
  const contractOf = (atomic: boolean) =>
    defineRoute({
      id: 'notes.note.create',
      method: 'POST',
      path: '/notes',
      input: { body: z.object({ title: z.string() }) },
      output: z.object({ id: z.uuid(), run: z.number() }),
      ...(answer && { contentType: 'text/plain' }),
      access: { permission: 'notes.note.write' },
      tenant: 'required',
      status: 201,
      audit: 'fwtest.route',
      idempotent: true,
      atomic,
      handler: async ({ input }) => {
        runs++
        const [row] = await sql<{ id: string }>`insert into fwtest_atomic (tenant_id, title) values (${tenant}, ${input.body.title}) returning id`
        if (failAfterSaving) throw new Error('after saving')
        if (answer) return answer.clone() as never
        return { id: row!.id, run: runs }
      },
    }).contract
  const identity = testIdentity({ subject: 'fwatomic-ana', tenantId: tenant, permissions: ['notes.note.write'] })
  const post = (title: string, key?: string) =>
    new Request('http://x/notes', { method: 'POST', headers: { 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) }, body: JSON.stringify({ title }) })

  test('a handler that fails leaves nothing: no row, no record, no key', async () => {
    failAfterSaving = true
    try {
      const failed = await executeRoute(contractOf(true), post('half', 'k-half'), { identity })
      expect(failed.status).toBe(500)
    } finally {
      failAfterSaving = false
    }
    expect(await titles()).not.toContain('half')
    expect(await audited('fwtest.route')).toEqual([])
    const again = await executeRoute(contractOf(true), post('half', 'k-half'), { identity })
    expect(again.status).toBe(201)
    expect(again.headers.get('idempotent-replayed')).toBeNull()
    expect(await titles()).toContain('half')
    expect((await audited('fwtest.route')).map(({ actor, outcome, data }) => ({ actor, outcome, data }))).toEqual([
      { actor: 'fwatomic-ana', outcome: 'success', data: { route: 'notes.note.create', method: 'POST', status: 201 } },
    ])
  })

  test('an answer that says it failed undoes the change too, and a retry runs again', async () => {
    const entries = (await audited('fwtest.route')).length
    answer = new Response('the other service is down', { status: 502 })
    try {
      const first = runs
      for (const _ of [1, 2]) {
        const failed = await executeRoute(contractOf(true), post('refused', 'k-refused'), { identity })
        expect({ status: failed.status, text: await failed.text() }).toEqual({ status: 502, text: 'the other service is down' })
      }
      expect(runs).toBe(first + 2)
      answer = new Response('done', { status: 201 })
      expect(await (await executeRoute(contractOf(true), post('accepted', 'k-refused-2'), { identity })).text()).toBe('done')
    } finally {
      answer = undefined
    }
    expect((await titles()).filter((title) => ['refused', 'accepted'].includes(title))).toEqual(['accepted'])
    expect(await audited('fwtest.route')).toHaveLength(entries + 1)
  })

  test('a retry gets the first answer, and another request with the same key is refused', async () => {
    const first = await executeRoute(contractOf(true), post('once', 'k-once'), { identity })
    const retry = await executeRoute(contractOf(true), post('once', 'k-once'), { identity })
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await retry.json()).toEqual(await first.json())
    expect((await titles()).filter((title) => title === 'once')).toHaveLength(1)
    const other = await executeRoute(contractOf(true), post('other', 'k-once'), { identity })
    expect(other.status).toBe(422)
    expect((await other.json()).error.code).toBe('idempotency.key_reused')
    // The answer kept by a route that was not atomic yet is the same answer.
    const before = await executeRoute(contractOf(false), post('changed', 'k-changed'), { identity })
    const after = await executeRoute(contractOf(true), post('changed', 'k-changed'), { identity })
    expect(await after.json()).toEqual(await before.json())
  })

  test('retries of what was answered get the answer, even when they come together', async () => {
    expect((await executeRoute(contractOf(true), post('answered', 'k-answered'), { identity })).status).toBe(201)
    const ran = runs
    const retries = await Promise.all(Array.from({ length: 12 }, () => executeRoute(contractOf(true), post('answered', 'k-answered'), { identity })))
    expect(retries.map(({ status, headers }) => `${status} ${headers.get('idempotent-replayed')}`)).toEqual(Array(12).fill('201 true'))
    expect(runs).toBe(ran)
  })

  test('of several requests with one key at the same time, one runs', async () => {
    const answers = await Promise.all(Array.from({ length: 8 }, () => executeRoute(contractOf(true), post('race', 'k-race'), { identity })))
    const statuses = new Set(answers.map((answer) => answer.status))
    expect(statuses.has(201)).toBe(true)
    expect([...statuses].every((status) => status === 201 || status === 409)).toBe(true)
    expect((await titles()).filter((title) => title === 'race')).toHaveLength(1)
  })
})

const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20)
  expect(done()).toBe(true)
}

describe.skipIf(!enabled)('a session', () => {
  const login = (app: Omit<AppDefinition, 'modules'>, subject: string, extra: Partial<Parameters<typeof startSession>[0]> = {}, ttlSeconds?: number) => {
    start(app)
    return executeRoute(
      defineRoute({
        id: 'notes.session.create',
        method: 'POST',
        path: '/login',
        output: z.object({ csrf: z.string() }),
        access: 'public',
        tenant: 'none',
        handler: () => startSession({ subject, tenantId: tenant, roles: ['notes.editor'], name: 'Ana', ...extra }, { ttlSeconds }),
      }).contract,
      new Request('http://x/login', { method: 'POST' }),
      { identity: null },
    )
  }
  const cookieOf = (response: Response) => /fellow_session=[^;]+/.exec(response.headers.get('set-cookie')!)![0]
  const me = defineRoute({
    id: 'notes.me.show',
    method: 'GET',
    path: '/me',
    output: z.object({ permissions: z.array(z.string()), name: z.string().nullable(), method: z.string().nullable(), age: z.number().nullable() }),
    access: 'authenticated',
    tenant: 'none',
    handler: ({ identity }) => ({
      permissions: identity!.permissions,
      name: identity!.name ?? null,
      method: identity!.signIn?.method ?? null,
      age: identity!.signIn ? Date.now() - identity!.signIn.at.getTime() : null,
    }),
  }).contract
  const visit = (cookie: string) => executeRoute(me, new Request('http://x/me', { headers: { cookie } }))

  test('keeps the roles of the sign-in, unless the application says what the person may do now', async () => {
    let now: SessionAccess | null = { roles: ['notes.editor'] }
    const asked: unknown[] = []
    const cookie = cookieOf(await login({ session: { current: async (session) => {
      asked.push(session)
      // As the sign-in: without a tenant, whatever the route is.
      expect(getContext()!.tenantId).toBeNull()
      return now
    } } }, 'fwatomic-current', { method: 'password' }))

    const before = await (await visit(cookie)).json()
    expect(before).toMatchObject({ permissions: ['notes.note.write'], name: 'Ana', method: 'password' })
    expect(before.age).toBeLessThan(60_000)
    expect(asked).toEqual([{ subject: 'fwatomic-current', tenantId: tenant, roles: ['notes.editor'], permissions: [], name: 'Ana', method: 'password' }])

    now = { roles: ['notes.reader'], name: 'Ana Lima' }
    expect(await (await visit(cookie)).json()).toMatchObject({ permissions: ['notes.note.read'], name: 'Ana Lima' })

    now = null
    expect((await visit(cookie)).status).toBe(401)
    expect(await getPool()`select 1 from fellow_sessions where subject = 'fwatomic-current'`).toHaveLength(0)
    now = { roles: ['notes.editor'] }
    expect((await visit(cookie)).status).toBe(401)
  })

  const row = async (subject: string) => {
    const [found] = (await getPool()`
      select extract(epoch from expires_at - now())::float8 as left, extract(epoch from now() - last_seen_at)::float8 as idle from fellow_sessions where subject = ${subject}`) as { left: number; idle: number }[]
    return found!
  }
  /** As if the session had been there, and not used, for so long. */
  const pass = (subject: string, seconds: number) =>
    getPool()`update fellow_sessions set created_at = created_at - make_interval(secs => ${seconds}), last_seen_at = last_seen_at - make_interval(secs => ${seconds}), expires_at = expires_at - make_interval(secs => ${seconds}) where subject = ${subject}`

  test('ends when it was going to, however much it is used', async () => {
    const response = await login({}, 'fwatomic-fixed')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=28800')
    await pass('fwatomic-fixed', 3600)
    expect((await visit(cookieOf(response))).status).toBe(200)
    expect((await row('fwatomic-fixed')).left).toBeWithin(25_100, 25_201)
  })

  test('with `maxSeconds`, use puts its end ahead, until that long after the sign-in', async () => {
    const response = await login({ session: { ttlSeconds: 3600, maxSeconds: 10_000 } }, 'fwatomic-renewed')
    const cookie = cookieOf(response)
    expect(response.headers.get('set-cookie')).toContain('Max-Age=10000')
    await pass('fwatomic-renewed', 3000)
    expect((await visit(cookie)).status).toBe(200)
    expect((await row('fwatomic-renewed')).left).toBeWithin(3500, 3601)
    for (let i = 0; i < 2; i++) {
      await pass('fwatomic-renewed', 3000)
      expect((await visit(cookie)).status).toBe(200)
    }
    // 9,000 seconds after the sign-in there are 1,000 left, and not another hour.
    expect((await row('fwatomic-renewed')).left).toBeWithin(900, 1001)
    await pass('fwatomic-renewed', 1001)
    expect((await visit(cookie)).status).toBe(401)
  })

  test('no session lasts longer than `maxSeconds`, whoever starts it', async () => {
    await login({ session: { ttlSeconds: 3600, maxSeconds: 10_000 } }, 'fwatomic-long', {}, 30 * 86_400)
    expect((await row('fwatomic-long')).left).toBeWithin(9900, 10_001)
  })

  test('to go to another organization is not to sign in again', async () => {
    const other = crypto.randomUUID()
    const change = (cookie: string, input: Partial<Parameters<typeof startSession>[0]>) =>
      executeRoute(
        defineRoute({
          id: 'notes.session.change', method: 'POST', path: '/session', output: z.object({ csrf: z.string() }), access: 'public', tenant: 'none',
          handler: ({ identity }) => startSession({ subject: identity!.subject!, tenantId: other, ...input }),
        }).contract,
        new Request('http://x/session', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf } }),
        {},
      )
    const first = await login({ session: { ttlSeconds: 3600, maxSeconds: 10_000 } }, 'fwatomic-moves', { method: 'password' })
    let csrf = (await first.clone().json()).csrf as string
    await pass('fwatomic-moves', 3000)
    const moved = await change(cookieOf(first), {})
    expect(moved.status).toBe(200)
    const there = await (await visit(cookieOf(moved))).json()
    expect(there).toMatchObject({ method: 'password' })
    expect(there.age).toBeGreaterThan(2_990_000)
    expect((await visit(cookieOf(first))).status).toBe(401)
    // `maxSeconds` goes on from the first one too.
    await pass('fwatomic-moves', 3500)
    expect((await visit(cookieOf(moved))).status).toBe(200)
    expect((await row('fwatomic-moves')).left).toBeWithin(3400, 3501)

    // The password was asked for again, and this is somebody else.
    csrf = (await moved.clone().json()).csrf
    const again = await change(cookieOf(moved), { method: 'password' })
    expect((await (await visit(cookieOf(again))).json()).age).toBeLessThan(60_000)
    await pass('fwatomic-moves', 3000)
    csrf = (await again.clone().json()).csrf
    const another = await change(cookieOf(again), { subject: 'fwatomic-other' })
    expect(await (await visit(cookieOf(another))).json()).toMatchObject({ method: null, age: expect.any(Number) })
    expect((await (await visit(cookieOf(another))).json()).age).toBeLessThan(60_000)
  })

  test('a stream that is open ends when its person may not listen any more, and is not a use of the session', async () => {
    resetChannels()
    defineChannel({ name: 'notes.changes', permission: 'notes.note.write' })
    let now: SessionAccess | null = { roles: ['notes.editor'] }
    const response = await login({ session: { ttlSeconds: 3600, maxSeconds: 10_000, current: () => now } }, 'fwatomic-stream')
    const cookie = cookieOf(response)
    const open = async () => {
      const stream = await eventStreamHandler(new Request('http://x/__fellow/events?channel=notes.changes', { headers: { cookie } }), { heartbeatMs: 5, askAgainMs: 20 })
      const reader = stream.body!.getReader()
      let ended = false
      void (async () => {
        while (!(await reader.read()).done);
        ended = true
      })()
      return { status: stream.status, ended: () => ended, close: () => reader.cancel().catch(() => {}) }
    }
    const listening = await open()
    await pass('fwatomic-stream', 600)
    await Bun.sleep(120)
    expect({ status: listening.status, ended: listening.ended() }).toEqual({ status: 200, ended: false })
    expect((await row('fwatomic-stream')).idle).toBeGreaterThan(599)
    now = { roles: ['notes.reader'] }
    await until(listening.ended)

    now = { roles: ['notes.editor'] }
    const second = await open()
    await endSessionsOf('fwatomic-stream')
    await until(second.ended)
    resetChannels()
  })

  test('a session that nobody used ends in its own time', async () => {
    const cookie = cookieOf(await login({ session: { ttlSeconds: 3600, maxSeconds: 10_000 } }, 'fwatomic-idle'))
    await pass('fwatomic-idle', 3601)
    expect((await visit(cookie)).status).toBe(401)
  })

  test('is written to at most once a minute', async () => {
    const cookie = cookieOf(await login({}, 'fwatomic-seen'))
    const version = async () => ((await getPool()`select xmin::text as version from fellow_sessions where subject = 'fwatomic-seen'`) as { version: string }[])[0]!.version
    const written = await version()
    await Promise.all(Array.from({ length: 10 }, () => visit(cookie)))
    expect(await version()).toBe(written)
    await pass('fwatomic-seen', 61)
    await visit(cookie)
    expect((await row('fwatomic-seen')).idle).toBeLessThan(5)
    await endSessionsOf('fwatomic-seen')
    expect((await visit(cookie)).status).toBe(401)
  })

  test('`recentSignIn` asks who signed in long ago to do it again', async () => {
    const cookie = cookieOf(await login({}, 'fwatomic-recent'))
    const sensitive = { ...me, middleware: [recentSignIn(900)] }
    const call = (headers: Record<string, string>) => executeRoute(sensitive, new Request('http://x/me', { headers }))
    expect((await call({ cookie })).status).toBe(200)
    await pass('fwatomic-recent', 901)
    const refused = await call({ cookie })
    expect(refused.status).toBe(403)
    expect((await refused.json()).error.code).toBe('auth.sign_in_again')
    expect((await visit(cookie)).status).toBe(200)
  })
})

test('what app.ts says of a session has to make sense', async () => {
  await expect(bootApp({ session: { maxSeconds: 60 } })).rejects.toThrow('session.maxSeconds')
  await expect(bootApp({ session: { ttlSeconds: 600, maxSeconds: 60 } })).rejects.toThrow('session.maxSeconds')
  await expect(bootApp({ session: { current: {} as never } })).rejects.toThrow('session.current')
  await bootApp({ session: { ttlSeconds: 60, maxSeconds: 600, current: () => null } })
})

describe.skipIf(!enabled)('the key of an integration', () => {
  const route = (access: 'authenticated' | { permission: string }) =>
    defineRoute({ id: 'notes.note.list', method: 'GET', path: '/notes', output: z.object({ ok: z.boolean() }), access, tenant: 'required', handler: () => ({ ok: true }) }).contract
  const callWith = (secret: string, access: 'authenticated' | { permission: string }) => executeRoute(route(access), new Request('http://x/notes', { headers: { authorization: `Bearer ${secret}` } }))

  test('with `permissionsOnly` it enters only where a permission it has is named', async () => {
    const { secret } = await runAsTenant(tenant, () => createApiKey({ name: 'Reader', permissions: ['notes.note.read'] }))
    for (const options of [{}, { cacheTtlSeconds: 60 }]) {
      start({ bearer: apiKeyBearer(options) })
      expect((await callWith(secret, 'authenticated')).status).toBe(200)
      start({ bearer: apiKeyBearer({ ...options, permissionsOnly: true }) })
      for (let i = 0; i < 2; i++) {
        expect((await callWith(secret, 'authenticated')).status).toBe(403)
        expect((await callWith(secret, { permission: 'notes.note.read' })).status).toBe(200)
        expect((await callWith(secret, { permission: 'notes.note.write' })).status).toBe(403)
      }
    }
  })

  test('and listens only where one is named, or where the channel is public', async () => {
    const { secret } = await runAsTenant(tenant, () => createApiKey({ name: 'Listener', permissions: ['notes.note.read'] }))
    const listen = async (channel: string) => {
      const answer = await eventStreamHandler(new Request(`http://x/__fellow/events?channel=${channel}`, { headers: { authorization: `Bearer ${secret}` } }))
      await answer.body?.cancel()
      return answer.status
    }
    for (const [permissionsOnly, board] of [[false, 200], [true, 403]] as const) {
      start({ bearer: apiKeyBearer({ permissionsOnly }) })
      defineChannel({ name: 'notes.board' })
      defineChannel({ name: 'notes.read', permission: 'notes.note.read' })
      defineChannel({ name: 'notes.written', permission: 'notes.note.write' })
      defineChannel({ name: 'notes.open', access: 'public', authorize: () => true })
      expect([await listen('notes.board'), await listen('notes.read'), await listen('notes.written'), await listen('notes.open')]).toEqual([board, 200, 403, 200])
    }
  })
})
