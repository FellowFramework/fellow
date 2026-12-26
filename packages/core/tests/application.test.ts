import { heapStats } from 'bun:jsc'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  cache,
  configureCache,
  defer,
  defineConfig,
  definePage,
  definePolicy,
  defineRoute,
  escapeHtml,
  executePage,
  executeRoute,
  localDisk,
  memoryStore,
  type CacheStore,
  postgresStore,
  closeDb,
  getPool,
  transaction,
  rateLimit,
  redisStore,
  registerApp,
  resetApp,
  resetEnv,
  runAsTenant,
  configureStorage,
  memoryDisk,
  storage,
  validateUpload,
  setPageShell,
  sniffContentType,
  type Identity,
} from '../src'
import { testIdentity } from '../src/testing'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()

const tenant = crypto.randomUUID()
const reader: Identity = { subject: 'ana', tenantId: tenant, permissions: ['notes.note.read'] }

beforeAll(() => {
  resetApp()
  configureCache(memoryStore())
  registerApp({
    modules: [
      {
        id: 'notes',
        version: '1.0.0',
        fellow: '^1.0.0-alpha.0',
        dependencies: {},
        permissions: { 'notes.note.read': 'Read', 'notes.note.write': 'Write' },
        roles: { 'notes.editor': { description: 'Edits notes', permissions: ['notes.note.*'] } },
        entitlements: [],
      },
    ],
  })
})
afterAll(() => resetApp())

/** Of twenty that ask at once, in two processes, one gets the value; an expired one is nobody's. */
async function takesOnce(stores: [CacheStore, CacheStore], key: string) {
  const [store] = stores
  await store.set(key, 'ticket', 60)
  const taken = await Promise.all(Array.from({ length: 20 }, (_, i) => stores[i % 2]!.take!(key)))
  expect(taken.filter((value) => value !== null)).toEqual(['ticket'])
  expect(await store.get(key)).toBeNull()
  await store.set(key, 'late', 1)
  await Bun.sleep(1100)
  expect(await store.take!(key)).toBeNull()
}

describe('cache', () => {
  test('a value is taken once, by one caller, also from a store of the application that has no `take`', async () => {
    const memory = memoryStore()
    await takesOnce([memory, memory], 'ticket')
    const { take: _, ...own } = memoryStore()
    for (const store of [memoryStore(), own]) {
      configureCache(store)
      const [a, b] = [crypto.randomUUID(), crypto.randomUUID()]
      for (const round of [1, 2]) {
        await runAsTenant(a, () => cache.set('ticket', { round }, 60))
        expect(await runAsTenant(b, () => cache.take('ticket'))).toBeNull()
        const taken = await runAsTenant(a, () => Promise.all(Array.from({ length: 10 }, () => cache.take('ticket'))))
        expect(taken.filter(Boolean)).toEqual([{ round }])
      }
    }
    configureCache(memoryStore())
  })

  test('the memory store lets go of what expired, also when nobody asks for it again', async () => {
    const store = memoryStore()
    const objects = () => (Bun.gc(true), heapStats().objectTypeCounts.Object ?? 0)
    const before = objects()
    // A rate limit has one counter per window: none of these is ever read again.
    for (let window = 0; window < 50_000; window++) await store.increment(`ratelimit:ip:192.0.2.1:${window}`, 0.001)
    expect(objects() - before).toBeLessThan(10_000)
    await store.set('kept', 'without a TTL')
    await store.set('later', 'v', 60)
    for (let window = 0; window < 5_000; window++) await store.increment(`again:${window}`, 0.001)
    expect([await store.get('kept'), await store.get('later')]).toEqual(['without a TTL', 'v'])
  })

  test('of those that miss the same key at once, one computes, and none takes what is of another', async () => {
    const [one, two] = [crypto.randomUUID(), crypto.randomUUID()]
    let runs = 0
    const slow = (value: unknown) => async () => (runs++, await Bun.sleep(15), value)
    const ask = (tenant: string, key: string, compute: () => Promise<unknown>) => runAsTenant(tenant, () => cache.remember(key, 60, compute))
    const rows = (await Promise.all(Array.from({ length: 30 }, (_, index) => ask(index % 2 ? one : two, 'once', slow({ of: index % 2 ? 'one' : 'two' }))))) as { of: string }[]
    expect([runs, rows.every((row, index) => row.of === (index % 2 ? 'one' : 'two'))]).toEqual([2, true])
    // Each has a copy of its own to change.
    expect(rows[0]).not.toBe(rows[2])

    // Who computes fails, as somebody without permission would: the others ask by themselves.
    const failing = ask(one, 'fails', async () => (await Bun.sleep(5), Promise.reject(new Error('not yours'))))
    const other = ask(one, 'fails', async () => 'mine')
    await expect(failing).rejects.toThrow('not yours')
    expect(await other).toBe('mine')

    // Deleted while it was being computed: who asks later does not get it, and it is not kept.
    const before = ask(one, 'stale', slow('old'))
    await Bun.sleep(5)
    await runAsTenant(one, () => cache.delete('stale'))
    expect(await ask(one, 'stale', slow('new'))).toBe('new')
    expect([await before, await runAsTenant(one, () => cache.get('stale'))]).toEqual(['old', 'new'])
  })

  test('isolates keys per tenant and supports remember/increment/add', async () => {
    const a = crypto.randomUUID()
    const b = crypto.randomUUID()
    await runAsTenant(a, () => cache.set('k', { v: 'a' }))
    expect(await runAsTenant(b, () => cache.get('k'))).toBeNull()
    expect(await runAsTenant(a, () => cache.get('k'))).toEqual({ v: 'a' })
    let computed = 0
    const compute = () => ++computed
    expect(await cache.remember('r', 60, compute)).toBe(1)
    expect(await cache.remember('r', 60, compute)).toBe(1)
    expect(await cache.increment('n', 60)).toBe(1)
    expect(await cache.increment('n', 60)).toBe(2)
    expect(await cache.add('lock', 1, 60)).toBe(true)
    expect(await cache.add('lock', 1, 60)).toBe(false)
  })

  test.skipIf(!process.env.REDIS_URL)('redis store implements the same contract', async () => {
    const store = redisStore(process.env.REDIS_URL)
    const key = `fellow-test:${crypto.randomUUID()}`
    expect(await store.increment(key, 5)).toBe(1)
    expect(await store.increment(key, 5)).toBe(2)
    expect(await store.add(`${key}:l`, 'x', 5)).toBe(true)
    expect(await store.add(`${key}:l`, 'x', 5)).toBe(false)
    await store.set(`${key}:s`, 'v', 5)
    expect(await store.get(`${key}:s`)).toBe('v')
    const other = redisStore(process.env.REDIS_URL)
    await takesOnce([store, other], `${key}:t`)
    await other.close?.()
    await store.close?.()
  })
})

describe.skipIf(!process.env.DATABASE_URL)('PostgreSQL cache store', () => {
  const key = `fellow-test:${crypto.randomUUID()}`
  afterAll(async () => {
    await getPool()`delete from fellow_cache where key like ${`${key}%`}`
    await closeDb()
  })

  test('implements the same contract, and entries expire', async () => {
    const store = postgresStore()
    expect(await store.get(`${key}:none`)).toBeNull()
    await store.set(`${key}:s`, '{"a":"é"}')
    expect(await store.get(`${key}:s`)).toBe('{"a":"é"}')
    await store.set(`${key}:s`, 'v', 0.2)
    expect(await store.increment(`${key}:n`, 0.2)).toBe(1)
    expect(await store.increment(`${key}:n`, 60)).toBe(2) // the TTL is the one of the first increment
    expect(await store.add(`${key}:l`, 'x', 0.2)).toBe(true)
    expect(await store.add(`${key}:l`, 'y', 0.2)).toBe(false)
    expect(await store.get(`${key}:l`)).toBe('x')
    await Bun.sleep(300)
    expect(await store.get(`${key}:s`)).toBeNull()
    expect(await store.increment(`${key}:n`, 60)).toBe(1)
    expect(await store.add(`${key}:l`, 'z', 60)).toBe(true)
    await store.delete(`${key}:l`)
    expect(await store.get(`${key}:l`)).toBeNull()
    const long = `${key}:${'k'.repeat(5000)}`
    await store.set(long, 'long', 5)
    expect(await store.get(long)).toBe('long')
    await store.delete(long)
    await store.close?.()
  })

  test('counts exactly and gives a lock to one caller, across processes', async () => {
    const [a, b] = [postgresStore(), postgresStore()]
    const counts = await Promise.all(Array.from({ length: 100 }, (_, i) => (i % 2 ? a : b).increment(`${key}:c`, 60)))
    expect(Math.max(...counts)).toBe(100)
    expect(new Set(counts).size).toBe(100)
    const locks = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).add(`${key}:lock`, '1', 60)))
    expect(locks.filter(Boolean)).toHaveLength(1)
    await takesOnce([a, b], `${key}:ticket`)
    await a.close?.()
    await b.close?.()
  })

  test('answers inside transactions that hold every connection of the pool', async () => {
    const store = postgresStore()
    const work = Promise.all(Array.from({ length: 30 }, () => transaction(async () => (await Bun.sleep(5), store.increment(`${key}:t`, 60)))))
    const result = await Promise.race([work, Bun.sleep(4000).then(() => 'blocked' as const)])
    expect(result).not.toBe('blocked')
    expect(await store.get(`${key}:t`)).toBe('30')
    await store.close?.()
  })
})

describe('routes', () => {
  const limited = defineRoute({
    id: 'notes.notes.ping',
    method: 'GET',
    path: '/api/notes/ping',
    output: z.object({ ok: z.boolean() }),
    access: 'public',
    tenant: 'none',
    middleware: [rateLimit({ limit: 2, window: 60 })],
    handler: () => ({ ok: true }),
  })

  test('rate limits per client with Retry-After, and sets security headers', async () => {
    const ip = `192.0.2.${Math.floor(Math.random() * 200)}`
    const call = () => executeRoute(limited.contract, new Request('http://x/api/notes/ping'), { identity: null, ip })
    const first = await call()
    expect(first.headers.get('x-content-type-options')).toBe('nosniff')
    expect(first.headers.get('x-ratelimit-remaining')).toBe('1')
    await call()
    const third = await call()
    expect(third.status).toBe(429)
    expect(third.headers.get('retry-after')).toBeString()
    const other = await executeRoute(limited.contract, new Request('http://x/api/notes/ping'), { identity: null, ip: '198.51.100.7' })
    expect(other.status).toBe(200)
  })

  test('attempts are counted for each account, so an office behind one address still signs in', async () => {
    const signIn = defineRoute({
      id: 'accounts.session.create',
      method: 'POST',
      path: '/login',
      input: { body: z.object({ email: z.string(), name: z.string().optional() }) },
      output: z.object({ ok: z.boolean() }),
      access: 'public',
      tenant: 'none',
      middleware: [rateLimit({ limit: 6, window: 60, by: 'ip' }), rateLimit({ limit: 2, window: 60, by: ['ip', 'body.email'] })],
      handler: () => ({ ok: true }),
    })
    const office = '203.0.113.9'
    const as = async (email: string, ip = office) =>
      (await executeRoute(signIn.contract, new Request('http://x/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) }), { identity: null, ip })).status
    expect([await as('ana@example.org'), await as(' ANA@example.org '), await as('ana@example.org')]).toEqual([200, 200, 429])
    expect([await as('bruno@example.org'), await as('ana@example.org', '203.0.113.10')]).toEqual([200, 200])
    // Whoever tries one password in many accounts meets the other limit: this is the 5th and 6th of the address.
    expect([await as('carla@example.org'), await as('davi@example.org'), await as('eva@example.org')]).toEqual([200, 200, 429])

    // A field that did not come does not make one counter for everybody.
    const byName = defineRoute({ ...signIn.contract, id: 'accounts.named.create', middleware: [rateLimit({ limit: 1, window: 60, by: 'body.name' })] })
    const unnamed = async (ip: string) =>
      (await executeRoute(byName.contract, new Request('http://x/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a"}' }), { identity: null, ip })).status
    expect([await unnamed('203.0.113.1'), await unnamed('203.0.113.2'), await unnamed('203.0.113.1')]).toEqual([200, 200, 429])
    expect(() => rateLimit({ limit: 1, window: 60, by: 'body.email', beforeAuth: true })).toThrow('before the authentication')
  })

  test("roles expand into permissions; 'authenticated' needs only an identity", async () => {
    const write = defineRoute({
      id: 'notes.notes.write',
      method: 'POST',
      path: '/api/notes',
      input: { body: z.object({}) },
      output: z.object({ ok: z.boolean() }),
      access: { permission: 'notes.note.write' },
      tenant: 'required',
      handler: () => ({ ok: true }),
    })
    const request = () => new Request('http://x/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect((await executeRoute(write.contract, request(), { identity: testIdentity({ roles: ['notes.editor'] }) })).status).toBe(200)
    expect((await executeRoute(write.contract, request(), { identity: testIdentity({ roles: ['other.role'] }) })).status).toBe(403)

    const me = defineRoute({ id: 'notes.me', method: 'GET', path: '/me', output: z.string(), access: 'authenticated', tenant: 'none', handler: ({ identity }) => identity!.subject })
    expect((await executeRoute(me.contract, new Request('http://x/me'), { identity: testIdentity({ subject: 'x' }) })).status).toBe(200)
    expect((await executeRoute(me.contract, new Request('http://x/me'), { identity: null })).status).toBe(401)
  })

  test('a POST without a body is accepted when the body schema is optional, and reported when it is required', async () => {
    const action = defineRoute({ id: 'notes.notes.touch', method: 'POST', path: '/api/notes/touch', input: { body: z.object({ note: z.string() }).optional() }, output: z.object({ ok: z.boolean() }), access: 'public', tenant: 'none', handler: () => ({ ok: true }) })
    expect((await executeRoute(action.contract, new Request('http://x/api/notes/touch', { method: 'POST' }), { identity: null })).status).toBe(200)
    const strict = defineRoute({ ...action.contract, id: 'notes.notes.touch2', input: { body: z.object({ note: z.string() }) } } as never)
    const missing = await executeRoute(strict.contract, new Request('http://x/api/notes/touch', { method: 'POST' }), { identity: null })
    expect(missing.status).toBe(422)
    const wrongType = await executeRoute(strict.contract, new Request('http://x/api/notes/touch', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }), { identity: null })
    expect(wrongType.status).toBe(415)
  })

  test('accepts multipart bodies validated by schema and enforces body size limits', async () => {
    const upload = defineRoute({
      id: 'notes.files.upload',
      method: 'POST',
      path: '/api/files',
      input: { body: z.object({ title: z.string(), file: z.file() }) },
      output: z.object({ title: z.string(), size: z.number() }),
      access: 'public',
      tenant: 'none',
      maxBodyBytes: 1024,
      handler: ({ input }) => ({ title: input.body.title, size: input.body.file.size }),
    })
    const form = new FormData()
    form.set('title', 'hello')
    form.set('file', new File(['abc'], 'a.txt', { type: 'text/plain' }))
    const ok = await executeRoute(upload.contract, new Request('http://x/api/files', { method: 'POST', body: form }), { identity: null })
    expect(await ok.json()).toEqual({ title: 'hello', size: 3 })

    const big = new FormData()
    big.set('title', 'big')
    big.set('file', new File(['x'.repeat(4096)], 'b.txt'))
    const tooBig = await executeRoute(upload.contract, new Request('http://x/api/files', { method: 'POST', body: big }), { identity: null })
    expect(tooBig.status).toBe(413)
  })

  describe('bodies built to exhaust the server', () => {
    const collect = (options: { maxBodyBytes?: number; maxFormParts?: number } = {}) =>
      defineRoute({
        id: 'notes.files.collect',
        method: 'POST',
        path: '/api/collect',
        input: { body: z.record(z.string(), z.union([z.string(), z.array(z.string())])) },
        output: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
        access: 'public',
        tenant: 'none',
        ...options,
        handler: ({ input }) => input.body,
      }).contract
    const send = (contract: ReturnType<typeof collect>, init: RequestInit) => executeRoute(contract, new Request('http://x/api/collect', { method: 'POST', ...init }), { identity: null })
    const form = (parts: [string, string][]) => {
      const body = new FormData()
      for (const [name, value] of parts) body.append(name, value)
      return body
    }
    const repeated = (count: number) => form(Array.from({ length: count }, (_, index) => ['tag', String(index)]))

    test('repeated fields keep their order, and a form past the part limit answers 413', async () => {
      const tags = Array.from({ length: 1000 }, (_, index) => String(index))
      expect(await (await send(collect(), { body: repeated(1000) })).json()).toEqual({ tag: tags })
      const refused = await send(collect(), { body: repeated(1001) })
      expect([refused.status, await refused.json()]).toEqual([413, { error: expect.objectContaining({ code: 'request.too_many_parts', details: { maxParts: 1000 } }) }])
      expect((await send(collect({ maxFormParts: 1500 }), { body: repeated(1001) })).status).toBe(200)
      expect((await send(collect({ maxFormParts: 2 }), { body: form([['a', '1'], ['b', '2'], ['c', '3']]) })).status).toBe(413)
    })

    test('a field named like an object member is only a field', async () => {
      const response = await send(collect(), { body: form([['constructor', 'a'], ['toString', 'b'], ['toString', 'c']]) })
      expect(await response.json()).toEqual({ constructor: 'a', toString: ['b', 'c'] } as never)
    })

    test('a body with no declared length is refused while it arrives, not after it is in memory', async () => {
      const chunk = new TextEncoder().encode('x'.repeat(1024))
      for (const type of ['application/json', 'multipart/form-data; boundary=b']) {
        let pulled = 0
        let cancelled = false
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => (++pulled > 10_000 ? controller.close() : controller.enqueue(chunk)),
          cancel: () => void (cancelled = true),
        })
        const response = await send(collect({ maxBodyBytes: 8 * 1024 }), { body, headers: { 'content-type': type } })
        expect([type, response.status]).toEqual([type, 413])
        expect(pulled).toBeLessThan(20)
        expect(cancelled).toBe(true)
      }
    })

    test('a server refuses chunked uploads past the limit and keeps answering', async () => {
      const contract = collect({ maxBodyBytes: 64 * 1024 })
      const server = Bun.serve({ port: 0, fetch: (request) => executeRoute(contract, request, { identity: null }) })
      try {
        const chunked = (chunks: number) =>
          fetch(server.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: (async function* () {
              yield '{"a":"'
              for (let index = 0; index < chunks; index++) yield 'x'.repeat(16 * 1024)
              yield '"}'
            })() as never,
          }).then((response) => response.status, () => 'closed')
        expect(await chunked(2)).toBe(200)
        expect([413, 'closed']).toContain(await chunked(64))
        expect(await chunked(2)).toBe(200)
      } finally {
        server.stop(true)
      }
    })
  })
})

describe('policies', () => {
  const policy = definePolicy<{ owner: string; status: string }, 'view' | 'update'>({
    name: 'notes.note',
    abilities: {
      view: () => true,
      update: (identity, note) => note.owner === identity.subject && note.status !== 'archived',
    },
  })

  test('decide per record and authorize with 403', async () => {
    const note = { owner: 'ana', status: 'open' }
    expect(await policy.can('update', note, reader)).toBe(true)
    expect(await policy.can('update', { ...note, owner: 'bob' }, reader)).toBe(false)
    expect(await policy.abilitiesFor({ ...note, status: 'archived' }, reader)).toEqual({ view: true, update: false })
    await expect(policy.authorize('update', { ...note, owner: 'bob' }, reader)).rejects.toMatchObject({ code: 'auth.forbidden', status: 403 })
  })
})

describe('pages (Inertia protocol)', () => {
  let stats = 0
  const page = definePage({
    id: 'notes.notes.index',
    path: '/notes',
    component: 'notes/Index',
    props: z.object({ title: z.string(), stats: z.object({ count: z.number() }) }),
    access: { permission: 'notes.note.read' },
    tenant: 'required',
    handler: () => ({ title: '</script><script>alert(1)</script>', stats: defer(() => ({ count: ++stats })), secret: 'never' }),
  })
  const visit = (headers: Record<string, string> = {}) => executePage(page.contract, new Request('http://x/notes', { headers }), { identity: reader })

  test('first visit returns HTML with an escaped page object and deferred props listed', async () => {
    const response = await visit()
    const html = await response.text()
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(html).not.toContain('</script><script>alert(1)')
    const json = JSON.parse(/<script data-page="app" type="application\/json">(.*?)<\/script>/.exec(html)![1]!)
    expect(json.component).toBe('notes/Index')
    expect(json.props.title).toBe('</script><script>alert(1)</script>')
    expect(json.props.secret).toBeUndefined()
    expect(json.props.auth.subject).toBe('ana')
    expect(json.deferredProps).toEqual({ default: ['stats'] })
    expect(stats).toBe(0)
  })

  test('document: server-rendered title, head and body on first visits only, with escaping left explicit', async () => {
    const guide = definePage({
      id: 'notes.guide.show',
      path: '/guide',
      component: 'notes/Guide',
      props: z.object({ title: z.string(), html: z.string() }),
      access: 'public',
      tenant: 'none',
      handler: () => ({ title: 'Costs & <b>$1</b>', html: '<h1>Costs $& more</h1>' }),
      document: ({ props }) => ({
        title: props.title,
        head: `<meta name="description" content="${escapeHtml(props.title)}">`,
        body: `<main>${props.html}</main>`,
      }),
    })
    setPageShell(async () => '<html><head><title>app</title></head><body><div id="app"></div></body></html>')
    try {
      const html = await (await executePage(guide.contract, new Request('http://x/guide'))).text()
      expect(html).toContain('<title>Costs &amp; &lt;b&gt;$1&lt;/b&gt;</title>')
      expect(html).not.toContain('<title>app</title>')
      expect(html).toContain('<meta name="description" content="Costs &amp; &lt;b&gt;$1&lt;/b&gt;"></head>')
      expect(html).toContain('</script><div id="app"><main><h1>Costs $& more</h1></main></div>')
      const inertia = await executePage(guide.contract, new Request('http://x/guide', { headers: { 'x-inertia': 'true' } }))
      expect(inertia.headers.get('content-type')).toContain('application/json')
      expect(Object.keys((await inertia.json()).props)).toEqual(expect.arrayContaining(['title', 'html']))
    } finally {
      setPageShell(async () => '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>')
    }
  })

  test('partial reloads resolve only requested props; version mismatch forces a reload', async () => {
    const partial = await visit({ 'x-inertia': 'true', 'x-inertia-partial-component': 'notes/Index', 'x-inertia-partial-data': 'stats' })
    const body = await partial.json()
    expect(body.props.stats).toEqual({ count: 1 })
    expect(body.props.title).toBeUndefined()
    const stale = await visit({ 'x-inertia': 'true', 'x-inertia-version': 'old' })
    expect(stale.status).toBe(409)
    expect(stale.headers.get('x-inertia-location')).toBe('http://x/notes')
  })

  test('unauthenticated visits redirect to the login page when configured', async () => {
    registerApp({ loginPath: '/login' })
    const response = await executePage(page.contract, new Request('http://x/notes?a=1'), { identity: null })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login?redirect=%2Fnotes%3Fa%3D1')
    const forbidden = await executePage(page.contract, new Request('http://x/notes'), { identity: testIdentity() })
    expect(forbidden.status).toBe(403)
    expect(await forbidden.text()).toContain('"component":"fellow/Error"')
    // The same refusal in an Inertia visit is an Inertia response with the error page, not a JSON error in a modal.
    const inertia = await executePage(page.contract, new Request('http://x/notes', { headers: { 'x-inertia': 'true' } }), { identity: testIdentity() })
    expect([inertia.status, inertia.headers.get('x-inertia')]).toEqual([403, 'true'])
    expect(await inertia.json()).toMatchObject({ component: 'fellow/Error', url: '/notes', props: { status: 403, code: 'auth.forbidden', auth: null } })
  })

  test('errorPage in app.ts replaces fellow/Error for page errors and for unknown URLs', async () => {
    const { renderNotFoundPage } = await import('../src/page')
    const builtIn = await renderNotFoundPage(new Request('http://x/missing?q=1'))
    expect(builtIn.status).toBe(404)
    expect(await builtIn.text()).toContain('{"component":"fellow/Error","props":{"auth":null,"csrfToken":null,"errors":{},"navigation":[],"status":404,"code":"http.not_found","message":"Page not found."},"url":"/missing"')
    // The error page gets the anonymous shared props, so an app layout can render; a failing share() does not hide it.
    registerApp({ errorPage: 'notes/Error', share: ({ identity }) => ({ brand: 'Notes', signedIn: !!identity }) })
    try {
      const custom = await (await renderNotFoundPage(new Request('http://x/missing'))).text()
      expect(custom).toContain('"component":"notes/Error"')
      expect(custom).toContain('"brand":"Notes","signedIn":false')
      registerApp({ share: () => { throw new Error('boom') } })
      expect((await renderNotFoundPage(new Request('http://x/missing'))).status).toBe(404)
      const forbidden = await executePage(page.contract, new Request('http://x/notes'), { identity: testIdentity() })
      expect(forbidden.status).toBe(403)
      expect(await forbidden.text()).toContain('"component":"notes/Error"')
    } finally {
      registerApp({ errorPage: undefined, share: undefined })
    }
  })
})

describe('storage', () => {
  test('scopes files per tenant and rejects path traversal', async () => {
    configureStorage(memoryDisk())
    const a = crypto.randomUUID()
    await runAsTenant(a, () => storage.put('docs/a.txt', 'hello'))
    expect(await runAsTenant(a, async () => (await storage.get('docs/a.txt'))?.text())).toBe('hello')
    expect(await runAsTenant(crypto.randomUUID(), () => storage.exists('docs/a.txt'))).toBe(false)
    expect(await runAsTenant(a, () => storage.list())).toEqual(['docs/a.txt'])
    await expect(runAsTenant(a, () => storage.put('../b/x.txt', 'x'))).rejects.toMatchObject({ code: 'storage.invalid_path' })
    await expect(storage.put('x.txt', 'x')).rejects.toMatchObject({ code: 'tenant.required' })
  })

  test('local disk never writes outside its root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fellow-storage-'))
    const disk = localDisk(root)
    await disk.put('tenants/t/a.txt', 'ok')
    expect(await (await disk.get('tenants/t/a.txt'))!.text()).toBe('ok')
    await expect(disk.put('../escape.txt', 'no')).rejects.toMatchObject({ code: 'storage.invalid_path' })
    expect(await disk.list('tenants')).toEqual(['tenants/t/a.txt'])
  })

  test('upload validation trusts bytes, not the declared type', async () => {
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], 'a.png', { type: 'image/png' })
    const fakePdf = new File(['<script>alert(1)</script>'], 'a.pdf', { type: 'application/pdf' })
    expect(await sniffContentType(png)).toBe('image/png')
    expect((await validateUpload(png, { maxBytes: 100, types: ['image/png'] })).type).toBe('image/png')
    await expect(validateUpload(fakePdf, { maxBytes: 100, types: ['application/pdf'] })).rejects.toMatchObject({ code: 'validation.failed' })
    await expect(validateUpload(png, { maxBytes: 4, types: ['image/png'] })).rejects.toMatchObject({ code: 'validation.failed' })
  })
})

describe('module configuration', () => {
  test('validates prefixed variables and reports every problem', () => {
    const config = defineConfig({
      module: 'notes',
      schema: z.object({
        NOTES_LIMIT: z.coerce.number().int().min(1),
        NOTES_MODE: z.enum(['a', 'b']).default('a'),
        NOTES_SECRET: z.string().min(1).optional(),
      }),
    })
    process.env.NOTES_LIMIT = 'zero'
    expect(config.check().map((issue) => issue.variable)).toEqual(['NOTES_LIMIT'])
    expect(() => config()).toThrow('Invalid configuration for module "notes"')
    // Empty string env vars (e.g. `KEY=` in `.env`) behave as unset for optional/defaulted fields.
    process.env.NOTES_LIMIT = '5'
    process.env.NOTES_MODE = ''
    process.env.NOTES_SECRET = ''
    expect(config()).toEqual({ NOTES_LIMIT: 5, NOTES_MODE: 'a', NOTES_SECRET: undefined })
    // Empty string on a required field still fails validation.
    config.reset()
    process.env.NOTES_LIMIT = ''
    expect(config.check().map((issue) => issue.variable)).toEqual(['NOTES_LIMIT'])
    delete process.env.NOTES_LIMIT
    delete process.env.NOTES_MODE
    delete process.env.NOTES_SECRET
  })
})
