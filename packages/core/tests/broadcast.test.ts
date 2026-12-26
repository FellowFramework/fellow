import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  afterCommit,
  bootApp,
  broadcast,
  closeDb,
  configureBroadcast,
  configureCache,
  defineChannel,
  eventStreamHandler,
  healthHandler,
  memoryStore,
  memoryTransport,
  getPool,
  postgresTransport,
  readinessHandler,
  redisTransport,
  registerApp,
  resetApp,
  resetChannels,
  resetEnv,
  runAsTenant,
  setDraining,
  signToken,
  subscribeBroadcast,
  transaction,
  type BroadcastMessage,
} from '../src'
import { closeBroadcast, closeEventStreams, openStreamCount } from '../src/broadcast'
import { applyIdleTimeout } from '../src/server'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()
const enabled = !!process.env.DATABASE_URL
const tenantA = crypto.randomUUID()
const tenantB = crypto.randomUUID()

beforeAll(() => {
  resetApp()
  resetChannels()
  configureCache(memoryStore())
  configureBroadcast(memoryTransport())
  registerApp({ modules: [{ id: 'live', version: '1.0.0', fellow: '^1.0.0-alpha.0', permissions: { 'live.doc.read': 'Read' } }] })
  defineChannel({ name: 'live.documents', permission: 'live.doc.read' })
  defineChannel({ name: 'live.document.{id}', permission: 'live.doc.read', authorize: ({ params }) => params.id !== 'secret' })
})
afterAll(async () => {
  resetChannels()
  resetApp()
  await closeDb()
})

async function readFrames(response: Response, count: number): Promise<string[]> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const frames: string[] = []
  while (frames.length < count) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value)
    const parts = text.split('\n\n')
    text = parts.pop()!
    frames.push(...parts.filter((part) => part.includes('data: ')))
  }
  await reader.cancel()
  return frames
}

describe('broadcasting', () => {
  test('channel names are validated and unknown channels refused', async () => {
    expect(() => defineChannel({ name: 'Bad Name' })).toThrow()
    await expect(runAsTenant(tenantA, () => broadcast('live.nope', 'x'))).rejects.toMatchObject({ code: 'broadcast.unknown_channel' })
    await expect(broadcast('live.documents', 'x')).rejects.toMatchObject({ code: 'tenant.required' })
  })

  test('messages reach only subscribers of the same tenant', async () => {
    const a: BroadcastMessage[] = []
    const b: BroadcastMessage[] = []
    const offA = await subscribeBroadcast(tenantA, 'live.documents', (m) => a.push(m))
    const offB = await subscribeBroadcast(tenantB, 'live.documents', (m) => b.push(m))
    await runAsTenant(tenantA, () => broadcast('live.documents', 'document.created', { id: 1 }))
    expect(a.map((m) => [m.event, m.data])).toEqual([['document.created', { id: 1 }]])
    expect(b).toEqual([])
    await offA()
    await offB()
  })

  test.skipIf(!enabled)('inside a transaction, broadcasts wait for the commit and are dropped on rollback', async () => {
    const seen: string[] = []
    const off = await subscribeBroadcast(tenantA, 'live.documents', (m) => seen.push(m.event))
    await runAsTenant(tenantA, () =>
      transaction(async () => {
        await broadcast('live.documents', 'committed')
        expect(seen).toEqual([])
      }),
    )
    await expect(
      runAsTenant(tenantA, () =>
        transaction(async () => {
          await broadcast('live.documents', 'rolled-back')
          throw new Error('rollback')
        }),
      ),
    ).rejects.toThrow('rollback')
    const order: string[] = []
    await afterCommit(() => void order.push('immediate'))
    expect(order).toEqual(['immediate'])
    expect(seen).toEqual(['committed'])
    await off()
  })

  test('the SSE endpoint authenticates, authorizes every channel and streams tenant messages', async () => {
    const token = await signToken({ subject: 'ana', tenantId: tenantA, permissions: ['live.doc.read'] })
    const noPermission = await signToken({ subject: 'bob', tenantId: tenantA, permissions: [] })
    const open = (query: string, bearer?: string) =>
      eventStreamHandler(new Request(`http://x/__fellow/events?${query}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }))

    expect((await open('channel=live.documents')).status).toBe(401)
    expect((await open('channel=live.documents', noPermission)).status).toBe(403)
    expect((await open('channel=live.document.secret', token)).status).toBe(403)
    expect((await open('channel=live.unknown', token)).status).toBe(404)
    expect((await open('', token)).status).toBe(400)

    // `HEAD` hears what `GET` would answer, and listens to nothing.
    const head = await eventStreamHandler(new Request('http://x/__fellow/events?channel=live.documents', { method: 'HEAD', headers: { authorization: `Bearer ${token}` } }))
    expect([head.status, head.body, head.headers.get('content-type')]).toEqual([200, null, 'text/event-stream; charset=utf-8'])
    await Bun.sleep(5)
    expect(openStreamCount()).toBe(0)

    const response = await open('channel=live.documents&channel=live.document.7', token)
    expect(openStreamCount()).toBe(1)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const frames = readFrames(response, 2)
    await Bun.sleep(5)
    await runAsTenant(tenantB, () => broadcast('live.documents', 'other-tenant'))
    await runAsTenant(tenantA, () => broadcast('live.documents', 'first', { n: 1 }))
    await runAsTenant(tenantA, () => broadcast('live.document.7', 'second'))
    const events = (await frames).map((frame) => JSON.parse(frame.split('data: ')[1]!).event)
    expect(events).toEqual(['first', 'second'])
  })

  test('public channels authorize guests without Bearer auth and support tenant-scoped or global streams', async () => {
    expect(() => defineChannel({ name: 'live.badpublic', access: 'public' })).toThrow(/authorize/)
    expect(() => defineChannel({ name: 'live.badperm', access: 'public', permission: 'live.doc.read', authorize: () => true })).toThrow(/permission/)

    defineChannel({
      name: 'live.lobby.{room}',
      access: 'public',
      authorize: ({ params, request }) => {
        if (!request || new URL(request.url).searchParams.get('guest') !== 'ok') return false
        return { tenantId: params.room === 'alpha' ? tenantA : tenantB }
      },
    })
    defineChannel({
      name: 'live.status',
      access: 'public',
      authorize: ({ request }) => !!request && new URL(request.url).searchParams.get('k') === '1',
    })

    const open = (query: string) => eventStreamHandler(new Request(`http://x/__fellow/events?${query}`))
    expect((await open('channel=live.lobby.alpha')).status).toBe(403)
    expect((await open('channel=live.status')).status).toBe(403)

    // Guest subscribed to tenant-scoped lobby receives broadcasts from tenantA only.
    const lobby = await open('channel=live.lobby.alpha&guest=ok')
    expect(lobby.status).toBe(200)
    const lobbyFrames = readFrames(lobby, 1)
    await Bun.sleep(5)
    await runAsTenant(tenantB, () => broadcast('live.lobby.alpha', 'wrong-tenant'))
    await runAsTenant(tenantA, () => broadcast('live.lobby.alpha', 'admitted', { token: 'join-1' }))
    expect((await lobbyFrames).map((f) => JSON.parse(f.split('data: ')[1]!).event)).toEqual(['admitted'])

    // Public global channel broadcasts without a tenant context.
    const status = await open('channel=live.status&k=1')
    expect(status.status).toBe(200)
    const statusFrames = readFrames(status, 1)
    await Bun.sleep(5)
    await broadcast('live.status', 'online', { ok: true })
    expect((await statusFrames).map((f) => JSON.parse(f.split('data: ')[1]!).event)).toEqual(['online'])
  })

  test('a channel definition that would not protect what it says is refused', () => {
    const define = (definition: object) => () => defineChannel({ name: 'live.refused', ...definition } as never)
    expect(define({ access: { permission: 'live.doc.read' } })).toThrow('access must be')
    expect(define({ permissions: 'live.doc.read' })).toThrow('unknown option')
    expect(define({ permission: ['live.doc.read'] })).toThrow('permission must be')
  })

  test('an unknown FELLOW_BROADCAST is an error, not a silent fallback', async () => {
    await closeBroadcast()
    process.env.FELLOW_BROADCAST = 'kafka'
    try {
      expect(() => subscribeBroadcast('public', 'live.x', () => {})).toThrow('FELLOW_BROADCAST must be')
    } finally {
      delete process.env.FELLOW_BROADCAST
      configureBroadcast(memoryTransport())
    }
  })

  test('the Redis transport fans out across connections', async () => {
    const transport = redisTransport()
    try {
      // The client keeps retrying a refused connection, so the probe needs its own deadline.
      await Promise.race([transport.publish('fellow:probe', 'x'), Bun.sleep(1000).then(() => Promise.reject(new Error('timeout')))])
    } catch {
      await Promise.resolve(transport.close?.()).catch(() => {})
      return // Redis not available here
    }
    const received: string[] = []
    const off = await transport.subscribe('fellow:test:redis', (m) => received.push(m))
    await Bun.sleep(50)
    await transport.publish('fellow:test:redis', 'hello')
    for (let i = 0; i < 40 && received.length === 0; i++) await Bun.sleep(25)
    expect(received).toEqual(['hello'])
    await off()
    await transport.close?.()
  })
})

describe.skipIf(!enabled)('PostgreSQL transport', () => {
  const until = async (done: () => boolean, ms = 5000) => {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(10)
  }

  test('reaches other processes once, in order, with messages of any size', async () => {
    const [web, worker] = [postgresTransport(), postgresTransport()]
    const topic = `fellow:test:${crypto.randomUUID()}`
    const [atWeb, atWorker, elsewhere]: [string[], string[], string[]] = [[], [], []]
    await web.subscribe(topic, (m) => atWeb.push(m))
    await worker.subscribe(topic, (m) => atWorker.push(m))
    await web.subscribe(`${topic}:other`, (m) => elsewhere.push(m))
    const big = 'ação "😀" \\ {,}\n'.repeat(8000)
    const edges = [7_700, 7_800, 7_850, 7_900, 7_950, 7_999, 8_000].map((n) => 'x'.repeat(n))
    const sent = ['one', big, ...edges, '', 'last']
    for (const message of sent) await worker.publish(topic, message)
    await until(() => atWeb.length >= sent.length)
    await Bun.sleep(50)
    expect(atWeb).toEqual(sent)
    expect(atWorker).toEqual(sent) // its own messages, not repeated by the database
    expect(elsewhere).toEqual([])
    await web.close?.()
    await worker.close?.()
  })

  test('listens again after the connection drops, and ends open streams so browsers reload', async () => {
    const [web, worker] = [postgresTransport(), postgresTransport()]
    configureBroadcast(web)
    defineChannel({ name: 'live.drop', access: 'public', authorize: () => true })
    try {
      const response = await eventStreamHandler(new Request('http://fellow.test/__fellow/events?channel=live.drop'))
      const reader = response.body!.getReader()
      await reader.read()
      // One connection listens to everything, and another file of tests may have been the last one to ask it something.
      let dropped = 0
      for (const end = Date.now() + 5000; dropped === 0 && Date.now() < end; await Bun.sleep(10)) {
        dropped = (await getPool()`select pg_terminate_backend(pid) from pg_stat_activity where usename = current_user and query ~* '^(un)?listen '`).length
      }
      expect(dropped).toBeGreaterThan(0)
      const ended = (async () => {
        while (!(await reader.read()).done);
        return true
      })()
      expect(await Promise.race([ended, Bun.sleep(10_000).then(() => false)])).toBe(true)
      const received: string[] = []
      await web.subscribe('fellow:test:again', (m) => received.push(m))
      await worker.publish('fellow:test:again', 'back')
      await until(() => received.length > 0)
      expect(received).toEqual(['back'])
    } finally {
      await closeBroadcast()
      await worker.close?.()
      configureBroadcast(memoryTransport())
    }
  }, 20_000)

  test('a database that does not answer loses other processes, never the request', async () => {
    const url = process.env.DATABASE_URL
    await closeDb()
    process.env.DATABASE_URL = 'postgres://nobody:nothing@127.0.0.1:1/none'
    resetEnv()
    const transport = postgresTransport()
    try {
      const received: string[] = []
      await transport.subscribe('fellow:test:down', (m) => received.push(m))
      await transport.publish('fellow:test:down', 'here')
      expect(received).toEqual(['here'])
    } finally {
      await transport.close?.()
      await closeDb()
      process.env.DATABASE_URL = url
      resetEnv()
    }
  })
})

describe('server lifecycle', () => {
  test('a server that shuts down ends the open event streams, and no subscription is left', async () => {
    defineChannel({ name: 'live.lobby', access: 'public', authorize: () => true })
    let active = 0
    const memory = memoryTransport()
    configureBroadcast({
      publish: memory.publish,
      async subscribe(topic, listener) {
        const off = await memory.subscribe(topic, listener)
        active++
        return async () => {
          active--
          await off()
        }
      },
    })
    try {
      const response = await eventStreamHandler(new Request('http://fellow.test/__fellow/events?channel=live.lobby'))
      const reader = response.body!.getReader()
      await reader.read()
      expect(active).toBe(1)
      closeEventStreams()
      expect((await reader.read()).done).toBe(true)
      await Bun.sleep(0)
      expect(active).toBe(0)
    } finally {
      configureBroadcast(memoryTransport())
    }
  })

  test('a stream whose subscriptions do not all open breaks, and gives back the ones that did', async () => {
    defineChannel({ name: 'live.halls', access: 'public', authorize: () => true })
    let active = 0
    configureBroadcast({
      publish: async () => {},
      async subscribe(topic) {
        if (topic.includes('live.halls')) throw new Error('the server is away')
        active++
        return async () => void active--
      },
    })
    try {
      const response = await eventStreamHandler(new Request('http://fellow.test/__fellow/events?channel=live.lobby&channel=live.halls'))
      await expect(response.text()).rejects.toThrow('the server is away')
      expect(active).toBe(0)
    } finally {
      configureBroadcast(memoryTransport())
    }
  })

  test('server.idleTimeout reaches the Bun server of each request, only when it is set', async () => {
    const seen: number[] = []
    const request = Object.assign(new Request('http://fellow.test/'), { runtime: { bun: { server: { timeout: (_: Request, seconds: number) => void seen.push(seconds) } } } })
    applyIdleTimeout(request)
    expect(seen).toEqual([])
    registerApp({ server: { idleTimeout: 60 } })
    applyIdleTimeout(request)
    registerApp({ server: undefined })
    expect(seen).toEqual([60])
    for (const idleTimeout of [5, 256, 30.5, -1]) await expect(bootApp({ server: { idleTimeout } })).rejects.toThrow('server.idleTimeout')
  })
})

describe('health endpoints', () => {
  test('liveness never touches dependencies', async () => {
    expect(await healthHandler().json()).toMatchObject({ ok: true })
  })

  test.skipIf(!enabled)('readiness checks the database and cache and fails while draining', async () => {
    const ready = await readinessHandler()
    expect(ready.status).toBe(200)
    expect((await ready.json()).checks.map((c: { name: string }) => c.name)).toEqual(['database', 'cache'])
    setDraining(true)
    expect((await readinessHandler()).status).toBe(503)
    setDraining(false)
  })
})
