import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
  audit,
  captureContext,
  closeDb,
  configureCache,
  configureLogger,
  consumeQuota,
  createTenant,
  defineFlag,
  defineQuota,
  defineRoute,
  executeRoute,
  getContext,
  getPool,
  isEnabled,
  listAudit,
  log,
  memoryStore,
  quotaUsage,
  redact,
  registerApp,
  resetApp,
  resetEnv,
  rolloutBucket,
  runAsServedTenant,
  runAsTenant,
  runWithContext,
  runWithEnvelope,
  setFlag,
  signToken,
  suspendTenant,
  transaction,
  activateTenant,
  updateTenant,
  verifyAuditChain,
} from '../src'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()

const enabled = !!process.env.DATABASE_URL
const suffix = crypto.randomUUID().slice(0, 8)
let tenantA = ''
let tenantB = ''

beforeAll(async () => {
  resetApp()
  configureCache(memoryStore())
  registerApp({
    modules: [{ id: 'notes', version: '1.0.0', fellow: '^1.0.0-alpha.0', dependencies: {}, permissions: { 'notes.note.write': 'Write' }, roles: {}, entitlements: [] }],
    tenancy: { verifyStatus: true, requireRegistered: true, verifyDomain: true },
  })
  if (enabled) {
    tenantA = (await createTenant({ slug: `fwtest-a-${suffix}`, name: 'A', domains: [`a-${suffix}.test`] })).id
    tenantB = (await createTenant({ slug: `fwtest-b-${suffix}`, name: 'B' })).id
  }
})
afterAll(async () => {
  if (enabled) {
    await getPool()`delete from fellow_feature_flags where flag like 'fwtest.%'`
    await getPool()`delete from fellow_tenants where slug like ${`fwtest-%-${suffix}`}`
  }
  resetApp()
  await closeDb()
})

describe('logger', () => {
  test('redacts secrets by key and by value and carries the context', () => {
    expect(redact({ password: 'x', nested: { apiKey: 'k' }, url: 'postgres://u:pw@h/db', header: 'Bearer abcdefghijklmnop' })).toEqual({
      password: '[redacted]',
      nested: { apiKey: '[redacted]' },
      url: 'post[redacted]h/db',
      header: 'Bearer [redacted]',
    })
    const entries: Record<string, unknown>[] = []
    configureLogger({ write: (entry) => entries.push(entry) })
    runWithContext({ requestId: 'r1', tenantId: 't1', identity: null }, () => log.info('x.happened', { token: 'secret', n: 1 }))
    expect(entries[0]).toMatchObject({ level: 'info', event: 'x.happened', requestId: 'r1', tenantId: 't1', token: '[redacted]', n: 1 })
    configureLogger()
  })

  test('the credentials of a URL are hidden, whatever its scheme and what comes before it', () => {
    for (const url of ['redis://:pl4nted@h:6379/0', 'rediss://u:pl4nted@h', 'url_postgres://u:pl4nted@h/db', 'https://bot:pl4nted@git.example.org/x.git', 'mongodb+srv://u:pl4nted@h', 'smtp://a%40b:pl4nted@h:587', 'https://pl4nted@git.example.org/x.git', '1https://u:pl4nted@h']) {
      expect(redact(`could not reach ${url} now`)).toEqual(expect.not.stringContaining('pl4nted'))
    }
    const shown = [JSON.stringify({ origin: 'https://app.example.org:8443', email: 'ana@example.org' }), '<https://example.org:8443> ana@example.org', 'http://localhost:3000/find?email=ana@example.org', 'http://[::1]:3000/@fs/a.ts', 'https://example.org/@team', 'postgres://h/db', 'at 10:30 write to ana@example.org']
    expect(redact(shown)).toEqual(shown)
  })

  test('a long text takes its time once, whatever it is made of', () => {
    // Going over it again from each letter, 200 thousand letters took ten seconds, and the server answered nobody meanwhile.
    for (const part of ['a', 'aB3', 'redis://a:', 'x://a:', '-eyJaaaaaaaa', 'eyJaaaaaaaa.', 'eyJaaaaaaaa.-', 'Bearer ', '$2a$', 'flw_', '://', ':@', 'a:']) {
      const text = part.repeat(200_000 / part.length)
      const started = performance.now()
      redact(text)
      expect([part, performance.now() - started < 1500]).toEqual([part, true])
    }
  })

  test('a password hash and a key of this API are hidden by what they are, under any name and inside a text', async () => {
    const [argon2, bcrypt] = await Promise.all([Bun.password.hash('x'), Bun.password.hash('x', { algorithm: 'bcrypt', cost: 4 })])
    const key = `flw_live_${'aB3-_'.repeat(9).slice(0, 43)}`
    const hidden = JSON.stringify(redact({ p: argon2, q: bcrypt, r: key, message: `refused ${key} for ${argon2}`, list: [key, bcrypt] }))
    for (const secret of [argon2, bcrypt, key]) for (const part of [secret, secret.slice(-20), secret.slice(12, 32)]) expect(hidden).not.toContain(part)
    // What a person sees of a key (its beginning), a price and a sum of a file are not secrets.
    const shown = { prefix: 'flw_live_aB3-_x', price: '$2,50', sha256: 'a'.repeat(64) }
    expect(redact(shown)).toEqual(shown)
  })

  test('redactKeys in app.ts adds field names of the application, in any language', () => {
    expect(redact({ cpf: 'x', nome: 'Ana' })).toEqual({ cpf: 'x', nome: 'Ana' })
    registerApp({ redactKeys: ['cpf', 'Convite'] })
    expect(redact({ cpf: 'x', cpf_da_mae: 'y', conviteAceito: 'k', nome: 'Ana', dentro: { CPF: 'z' } })).toEqual({ cpf: '[redacted]', cpf_da_mae: '[redacted]', conviteAceito: '[redacted]', nome: 'Ana', dentro: { CPF: '[redacted]' } })
    registerApp({ redactKeys: [] })
    expect(redact({ cpf: 'x' })).toEqual({ cpf: 'x' })
  })

  test('the names of a secret in Portuguese and Spanish are hidden without saying so, and look-alikes are not', () => {
    const hidden = ['senha', 'nova_senha', 'hashDeSenha', 'SENHA', 'hashdesenha', 'segredo', 'segredoCliente', 'contraseña', 'contrasena_nueva', 'chavePrivada', 'chave_api', 'chaveDeApi', 'clave-secreta', 'secretariaToken']
    expect(redact(Object.fromEntries(hidden.map((key) => [key, 'x'])))).toEqual(Object.fromEntries(hidden.map((key) => [key, '[redacted]'])))
    const shown = { desenha: 'x', resenha: 'x', chave_de_acesso_nfe: 'x', claveAcceso: 'x', palabraClave: 'x', credencial: 'x', segredoDeJustica: 'S', secretaria: 'x', secretary: 'x', passageiro: 'x', senha_alterada: true, password: false, usage: { inputTokens: 812, outputTokens: 40 } }
    expect(redact(shown)).toEqual(shown)
    // A number can be the secret itself, and so can text in a field of tokens.
    expect(redact({ password: 1234, refresh_tokens: 'x' })).toEqual({ password: '[redacted]', refresh_tokens: '[redacted]' })
  })

  test('no word around the name of a secret shows it, and neither does a boolean that the application hides', () => {
    const around = ['', 'standby', 'intercom', 'ruby', 'secretaria', 'passo', 'passageiro', 'passivo', 'compass', 'user', 'my', 'de', 'again', 'code', 'eight', 'os', 'iv', 'agem', 'engine']
    const secrets = ['password', 'pass', 'passphrase', 'secret', 'token', 'api_key', 'credential', 'cookie', 'senha', 'segredo']
    const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)
    const styles: ((parts: string[]) => string)[] = [
      (parts) => parts.join('_'),
      (parts) => parts.join('-').toUpperCase(),
      (parts) => parts.map((part, n) => (n === 0 ? part : part.split('_').map(capital).join(''))).join(''),
    ]
    const names = around.flatMap((before) => around.flatMap((after) => secrets.flatMap((secret) => styles.map((style) => style([before, secret, after].filter(Boolean))))))
    expect(names.length).toBeGreaterThan(10_000)
    expect(names.filter((name) => redact({ [name]: 'x' }) && (redact({ [name]: 'x' }) as Record<string, string>)[name] === 'x')).toEqual([])
    // Written together there is no word to tell apart, and it stays hidden.
    for (const name of ['standbypassword', 'STANDBYPASSWORD', 'passagain', 'secretariapassword', 'bypassCode', 'x-vercel-protection-bypass']) expect(redact({ [name]: 'x' })).toEqual({ [name]: '[redacted]' })
    for (const name of ['passos', 'PASSO_ATUAL', 'passo1', 'mesesPassados', 'secretáriaId', 'secretarias', 'passageiros', 'compass', 'valorPassivo']) expect(redact({ [name]: 'x' })).toEqual({ [name]: 'x' })
    registerApp({ redactKeys: ['hiv', 'tokens_left'] })
    expect(redact({ hiv: true, hiv_result: false, tokens_left: 3, isPassword: true })).toEqual({ hiv: '[redacted]', hiv_result: '[redacted]', tokens_left: '[redacted]', isPassword: true })
    registerApp({ redactKeys: [] })
  })
})

describe('context envelopes', () => {
  test('carry tenant, subject and request id into background work; permissions are rebuilt, not trusted', () => {
    const envelope = runWithContext(
      { requestId: 'req-1', tenantId: null, identity: { subject: 'ana', tenantId: 't9', roles: ['notes.editor'], permissions: ['*'] } },
      captureContext,
    )
    expect(envelope).toEqual({ tenantId: 't9', subject: 'ana', roles: ['notes.editor'], requestId: 'req-1' })
    const seen = runWithEnvelope(envelope, () => getContext(), (e) => ({ subject: e.subject!, tenantId: e.tenantId, roles: e.roles, permissions: [] }))
    expect(seen).toMatchObject({ requestId: 'req-1', tenantId: 't9', identity: { subject: 'ana', permissions: [] } })
  })
})

describe('feature flags', () => {
  test('rollout buckets are deterministic and spread', () => {
    expect(rolloutBucket('t1', 'f')).toBe(rolloutBucket('t1', 'f'))
    const buckets = new Set(Array.from({ length: 200 }, (_, i) => rolloutBucket(`t${i}`, 'f')))
    expect(buckets.size).toBeGreaterThan(50)
  })

  test.skipIf(!enabled)('tenant override > global (with rollout) > default', async () => {
    const flag = defineFlag({ name: `fwtest.sig_${suffix}`, description: 'Signature', default: false })
    expect(await isEnabled(flag.name, tenantA)).toBe(false)
    await setFlag(flag.name, { tenantId: null, enabled: true })
    expect(await isEnabled(flag.name, tenantA)).toBe(true)
    await setFlag(flag.name, { tenantId: tenantA, enabled: false })
    expect(await isEnabled(flag.name, tenantA)).toBe(false)
    expect(await isEnabled(flag.name, tenantB)).toBe(true)
    await setFlag(flag.name, { tenantId: null, enabled: true, rollout: 0 })
    expect(await isEnabled(flag.name, tenantB)).toBe(false)
    await expect(setFlag(flag.name, { tenantId: null, enabled: true, rollout: 101 })).rejects.toMatchObject({ code: 'flag.invalid_rollout' })
  })
})

/** Raw SQL as a tenant (bypassing the framework), the way an attacker with a connection would. */
const asTenant = (tenantId: string, statement: string) =>
  getPool().begin(async (tx) => {
    await tx`select set_config('app.tenant_id', ${tenantId}, true)`
    return tx.unsafe(statement)
  })

describe.skipIf(!enabled)('audit log', () => {
  test('entries are tenant-scoped, redacted, hash-chained and append-only', async () => {
    await runAsTenant(tenantA, async () => {
      await audit('notes.note.create', { resource: { type: 'notes.note', id: '1' }, actor: 'ana', data: { title: 'x', password: 'p' } })
      await audit('notes.note.delete', { resource: { type: 'notes.note', id: '1' }, actor: 'ana' })
    })
    const entries = await runAsTenant(tenantA, () => listAudit())
    expect(entries.map((e) => e.action)).toEqual(['notes.note.delete', 'notes.note.create'])
    expect(entries[1]!.data).toEqual({ title: 'x', password: '[redacted]' })
    expect(entries[0]!.prev_hash).toBe(entries[1]!.hash)
    expect(await runAsTenant(tenantB, () => listAudit())).toEqual([])
    expect(await runAsTenant(tenantA, () => verifyAuditChain())).toEqual({ ok: true, entries: 2 })

    await expect(asTenant(tenantA, `update fellow_audit_log set actor = 'eve'`)).rejects.toThrow(/append-only/)
    await expect(asTenant(tenantA, 'delete from fellow_audit_log')).rejects.toThrow(/append-only/)
  })

  test('is written from inside more transactions than the pool has connections, and none waits for another for ever', async () => {
    const max = process.env.FELLOW_DB_POOL_MAX
    await closeDb()
    process.env.FELLOW_DB_POOL_MAX = '1'
    resetEnv()
    try {
      // Two transactions that keep their connection, one inside the other, and the entry written apart from both.
      const one = () => runAsTenant(tenantA, () => transaction(() => runAsTenant(tenantA, () => transaction(() => audit('notes.note.read', { actor: 'ana' })))))
      const all = Promise.all(Array.from({ length: 5 }, one))
      expect(await Promise.race([all.then(() => 'ended'), Bun.sleep(8000).then(() => 'waiting')])).toBe('ended')
      expect((await runAsTenant(tenantA, () => listAudit())).filter((entry) => entry.action === 'notes.note.read')).toHaveLength(5)
    } finally {
      await closeDb()
      if (max === undefined) delete process.env.FELLOW_DB_POOL_MAX
      else process.env.FELLOW_DB_POOL_MAX = max
      resetEnv()
    }
  }, 15_000)

  test('tampering that bypasses the trigger is detected by the chain', async () => {
    await runAsTenant(tenantB, () => audit('notes.note.create', { actor: 'bob' }))
    await runAsTenant(tenantB, () => audit('notes.note.update', { actor: 'bob' }))
    const pool = getPool()
    await pool.unsafe('alter table fellow_audit_log disable trigger fellow_audit_log_immutable')
    try {
      await asTenant(tenantB, `update fellow_audit_log set actor = 'mallory' where action = 'notes.note.create'`)
    } finally {
      await pool.unsafe('alter table fellow_audit_log enable trigger fellow_audit_log_immutable')
    }
    const result = await runAsTenant(tenantB, () => verifyAuditChain())
    expect(result).toMatchObject({ ok: false, brokenAt: { reason: 'hash' } })
  })
})

describe.skipIf(!enabled)('quotas', () => {
  test('consume atomically up to the tenant limit; overrides come from the tenant registry', async () => {
    const docs = defineQuota({ name: `fwtest.docs_${suffix}`, description: 'Documents', limit: 2, period: 'month' })
    await runAsTenant(tenantA, async () => {
      expect((await consumeQuota(docs)).remaining).toBe(1)
      expect((await consumeQuota(docs)).remaining).toBe(0)
      await expect(consumeQuota(docs)).rejects.toMatchObject({ code: 'quota.exceeded', status: 429 })
      expect((await quotaUsage(docs)).used).toBe(2)
    })
    await updateTenant(tenantB, { limits: { [docs.name]: 5 } })
    const results = await runAsTenant(tenantB, () => Promise.allSettled(Array.from({ length: 8 }, () => consumeQuota(docs))))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5)
    await expect(consumeQuota(docs)).rejects.toMatchObject({ code: 'tenant.required' })
  })
})

describe.skipIf(!enabled)('request pipeline', () => {
  const flag = defineFlag({ name: `fwtest.beta_${suffix}`, description: 'Beta', default: false })
  const route = defineRoute({
    id: 'notes.notes.create',
    method: 'POST',
    path: '/notes/:id',
    input: { params: z.object({ id: z.string() }), body: z.object({ title: z.string(), mine: z.boolean() }) },
    output: z.object({ ok: z.boolean() }),
    access: { permission: 'notes.note.write' },
    tenant: 'required',
    audit: true,
    authorize: ({ input }) => input.body.mine,
    handler: () => ({ ok: true }),
  })
  const beta = defineRoute({ id: 'notes.beta.get', method: 'GET', path: '/beta', output: z.object({}), access: 'authenticated', tenant: 'required', flag: flag.name, handler: () => ({}) })
  const call = async (tenantId: string, contract: typeof route.contract | typeof beta.contract, body?: unknown, host = 'api.test') => {
    const token = await signToken({ subject: 'ana', tenantId, permissions: ['notes.note.write'] })
    const request = new Request(`http://${host}/notes/7`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, host, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return executeRoute(contract, request, { params: { id: '7' } })
  }

  test('successful audited routes and denials land in the audit log', async () => {
    expect((await call(tenantA, route.contract, { title: 't', mine: true })).status).toBe(200)
    const denied = await call(tenantA, route.contract, { title: 't', mine: false })
    expect(denied.status).toBe(403)
    const [last, previous] = await runAsTenant(tenantA, () => listAudit({ limit: 2 }))
    expect(last).toMatchObject({ action: 'access.denied', outcome: 'denied', actor: 'ana' })
    expect(previous).toMatchObject({ action: 'notes.notes.create', outcome: 'success', resource_id: '7' })
  })

  test('suspended, unknown and foreign-domain tenants are refused', async () => {
    await suspendTenant(tenantB)
    expect(await (await call(tenantB, route.contract, { title: 't', mine: true })).json()).toMatchObject({ error: { code: 'tenant.suspended' } })
    await activateTenant(tenantB)
    expect((await call(tenantB, route.contract, { title: 't', mine: true })).status).toBe(200)
    expect(await (await call(crypto.randomUUID(), route.contract, { title: 't', mine: true })).json()).toMatchObject({ error: { code: 'tenant.unknown' } })
    const foreign = await call(tenantB, route.contract, { title: 't', mine: true }, `a-${suffix}.test`)
    expect(await foreign.json()).toMatchObject({ error: { code: 'tenant.domain_mismatch' } })
  })

  test('routes behind a disabled flag do not exist', async () => {
    expect((await call(tenantA, beta.contract)).status).toBe(404)
    await setFlag(flag.name, { tenantId: tenantA, enabled: true })
    expect((await call(tenantA, beta.contract)).status).toBe(200)
  })
})

describe.skipIf(!enabled)('retention and export', () => {
  test('retention deletes old rows per tenant; export writes every tenant row with a verifiable manifest', async () => {
    const { exportTenant, runRetention } = await import('../src/project')
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    await getPool().unsafe(`
      drop table if exists fwtest_events;
      create table fwtest_events (id serial primary key, tenant_id uuid not null, created_at timestamptz not null);
      alter table fwtest_events enable row level security;
      alter table fwtest_events force row level security;
      create policy tenant_isolation on fwtest_events
        using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
        with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`)
    const out = mkdtempSync(join(tmpdir(), 'fellow-export-'))
    try {
      for (const tenantId of [tenantA, tenantB]) {
        await asTenant(tenantId, `insert into fwtest_events (tenant_id, created_at) values ('${tenantId}', now() - interval '90 days'), ('${tenantId}', now())`)
      }
      const project = { root: '.', modules: [{ id: 'fwtest', migrations: [], manifest: { retention: [{ table: 'fwtest_events', days: 30, column: 'created_at', description: 'Events' }] } }] } as never
      const dry = await runRetention(project, { dryRun: true })
      expect(dry.filter((r) => r.table === 'fwtest_events' && r.rows > 0).map((r) => r.rows)).toEqual([1, 1])
      await runRetention(project)
      expect(await asTenant(tenantA, 'select count(*)::int as n from fwtest_events')).toEqual([{ n: 1 }])
      expect(await runAsTenant(tenantA, () => listAudit({ action: 'retention.applied' }))).toHaveLength(1)

      const manifest = await exportTenant({ root: '.', modules: [] } as never, tenantA, out)
      const events = manifest.tables.find((t) => t.table === 'fwtest_events')!
      expect(events.rows).toBe(1)
      const content = readFileSync(join(out, events.file), 'utf8')
      expect(JSON.parse(content.trim()).tenant_id).toBe(tenantA)
      expect(new Bun.CryptoHasher('sha256').update(content).digest('hex')).toBe(events.sha256)
      expect(manifest.tables.some((t) => t.table === 'fellow_sessions')).toBe(false)
      expect(await runAsTenant(tenantA, () => listAudit({ action: 'tenant.exported' }))).toHaveLength(1)
    } finally {
      rmSync(out, { recursive: true, force: true })
      await getPool().unsafe('drop table if exists fwtest_events')
    }
  })
  test('fellow work queues fellow.retention once a day from the UTC hour, and the job applies the registered manifests', async () => {
    const { dispatchDailyRetention, listSchedules, resetDailyRetention, runJobs } = await import('../src')
    const key = 'fellow.retention:2199-01-01'
    await getPool().unsafe(`
      drop table if exists fwtest_daily;
      create table fwtest_daily (id serial primary key, tenant_id uuid not null, created_at timestamptz not null);
      alter table fwtest_daily enable row level security;
      alter table fwtest_daily force row level security;
      create policy tenant_isolation on fwtest_daily
        using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
        with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`)
    await getPool()`delete from fellow_jobs where idempotency_key = ${key}`
    registerApp({
      modules: [{ id: 'fwdaily', version: '1.0.0', fellow: '^1.0.0-alpha.0', retention: [{ table: 'fwtest_daily', days: 7, description: 'Daily test rows' }] }],
      retention: { hour: 4 },
    })
    try {
      await asTenant(tenantA, `insert into fwtest_daily (tenant_id, created_at) values ('${tenantA}', now() - interval '8 days'), ('${tenantA}', now())`)
      resetDailyRetention()
      expect(await dispatchDailyRetention(new Date('2199-01-01T03:59:00Z'))).toBe(false) // before the hour
      expect(await dispatchDailyRetention(new Date('2199-01-01T04:00:00Z'))).toBe(true)
      expect(await dispatchDailyRetention(new Date('2199-01-01T04:01:00Z'))).toBe(false) // already queued here
      resetDailyRetention() // another worker, or the next `fellow work --once`
      expect(await dispatchDailyRetention(new Date('2199-01-01T05:00:00Z'))).toBe(false)
      expect(await getPool()`select count(*)::int as n from fellow_jobs where idempotency_key = ${key}`).toEqual([{ n: 1 }])
      expect(listSchedules().find((schedule) => schedule.name === 'fellow.retention')).toMatchObject({ cron: '0 4 * * *', job: 'fellow.retention', tenants: 'none' })

      for (let round = 0; round < 10; round++) if ((await runJobs({ queues: ['default'], max: 50 })).processed === 0) break
      expect(await getPool()`select status from fellow_jobs where idempotency_key = ${key}`).toEqual([{ status: 'completed' }])
      expect(await asTenant(tenantA, 'select count(*)::int as n from fwtest_daily')).toEqual([{ n: 1 }])

      registerApp({ retention: false })
      resetDailyRetention()
      expect(await dispatchDailyRetention(new Date('2199-01-02T12:00:00Z'))).toBe(false)
      expect(listSchedules().some((schedule) => schedule.name === 'fellow.retention')).toBe(false)
    } finally {
      registerApp({ retention: undefined })
      await getPool()`delete from fellow_jobs where idempotency_key = ${key}`
      await getPool().unsafe('drop table if exists fwtest_daily')
    }
  })
})

describe.skipIf(!enabled)('runAsServedTenant', () => {
  test('refuses unknown and suspended tenants, and allows active ones', async () => {
    const unknownId = crypto.randomUUID()
    await expect(runAsServedTenant(unknownId, async () => 'nope')).rejects.toMatchObject({ code: 'tenant.unknown', status: 403 })
    await suspendTenant(tenantB)
    try {
      await expect(runAsServedTenant(tenantB, async () => 'nope')).rejects.toMatchObject({ code: 'tenant.suspended', status: 403 })
    } finally {
      await activateTenant(tenantB)
    }
    expect(await runAsServedTenant(tenantA, async () => getContext()?.tenantId)).toBe(tenantA)
  })
})
