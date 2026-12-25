import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { redisStore, redisTransport } from '../src'

/** The part of a Redis server that these tests need: it can go away and come back at the same address. */
function fakeRedis() {
  const values = new Map<string, string>()
  const subscribers = new Map<string, Set<Bun.Socket<unknown>>>()
  const bulk = (value: string | undefined) => (value === undefined ? '_\r\n' : `$${value.length}\r\n${value}\r\n`)
  const answer = (socket: Bun.Socket<unknown>, [command = '', ...args]: string[]): string => {
    switch (command.toUpperCase()) {
      case 'HELLO':
        return args.includes('AUTH') && args.at(args.indexOf('AUTH') + 2) !== 'right' ? '-WRONGPASS invalid username-password pair\r\n' : '%1\r\n+server\r\n+redis\r\n'
      case 'GET':
        return bulk(values.get(args[0]!))
      case 'SET':
        values.set(args[0]!, args[1]!)
        return '+OK\r\n'
      case 'SUBSCRIBE': {
        for (const topic of args) subscribers.set(topic, (subscribers.get(topic) ?? new Set()).add(socket))
        return args.map((topic) => `>3\r\n${bulk('subscribe')}${bulk(topic)}:1\r\n`).join('')
      }
      case 'UNSUBSCRIBE':
        for (const topic of args) subscribers.get(topic)?.delete(socket)
        return args.map((topic) => `>3\r\n${bulk('unsubscribe')}${bulk(topic)}:0\r\n`).join('')
      case 'PUBLISH':
        for (const listener of subscribers.get(args[0]!) ?? []) listener.write(`>3\r\n${bulk('message')}${bulk(args[0])}${bulk(args[1])}`)
        return `:${subscribers.get(args[0]!)?.size ?? 0}\r\n`
      default:
        return `-ERR unknown command '${command}'\r\n`
    }
  }
  let listener: Bun.TCPSocketListener<unknown> | undefined
  let connections = 0
  const start = (port = 0) => {
    listener = Bun.listen<unknown>({
      hostname: '127.0.0.1',
      port,
      socket: {
        open: () => void connections++,
        data(socket, data) {
          // Each command comes whole, as a list of texts.
          const lines = data.toString().split('\r\n')
          for (let i = 0; lines[i]?.startsWith('*'); ) {
            const count = Number(lines[i]!.slice(1))
            socket.write(answer(socket, Array.from({ length: count }, (_, k) => lines[i + 2 + k * 2]!)))
            i += 1 + count * 2
          }
        },
      },
    })
    return listener.port
  }
  const port = start()
  return {
    url: (password = '') => `redis://${password && `:${password}@`}127.0.0.1:${port}`,
    stop() {
      listener?.stop(true)
      subscribers.clear()
    },
    start: () => start(port),
    connections: () => connections,
    listening: (topic: string) => subscribers.get(topic)?.size ?? 0,
  }
}

const open: (() => unknown)[] = []
afterEach(async () => {
  for (const close of open.splice(0)) await close()
})
const took = async (work: () => Promise<unknown>) => {
  const started = performance.now()
  const said = await work().then((value) => value, (cause) => (cause as Error).message)
  return { said, ms: performance.now() - started }
}
const eventually = async (done: () => Promise<boolean> | boolean) => {
  for (const end = performance.now() + 6000; performance.now() < end; await Bun.sleep(20)) if (await done()) return true
  return false
}

describe('a Redis server that goes away', () => {
  test('is waited for while it restarts', async () => {
    const server = fakeRedis()
    const store = redisStore(server.url())
    open.push(() => store.close!(), server.stop)
    await store.set('a', '1')
    server.stop()
    await Bun.sleep(30)
    setTimeout(server.start, 400)
    const { said, ms } = await took(() => store.get('a'))
    expect(said).toBe('1')
    expect(ms).toBeGreaterThan(300)
  })

  test('for longer does not hold anybody, and is used again when it is back', async () => {
    const server = fakeRedis()
    const store = redisStore(server.url())
    open.push(() => store.close!(), server.stop)
    await store.set('a', '1')
    server.stop()
    await Bun.sleep(30)
    // All who ask in the beginning wait the same moment.
    const first = await Promise.all([1, 2, 3].map(() => took(() => store.get('a'))))
    for (const { said, ms } of first) {
      expect(said).toStartWith('The Redis server is away: ')
      expect(ms).toBeWithin(1500, 2600)
    }
    const later = await took(() => store.get('a'))
    expect(later.said).toStartWith('The Redis server is away')
    expect(later.ms).toBeLessThan(50)
    server.start()
    expect(await eventually(async () => (await took(() => store.get('a'))).said === '1')).toBe(true)
    // The next time it goes away, it is waited for again.
    server.stop()
    await Bun.sleep(30)
    setTimeout(server.start, 400)
    expect((await took(() => store.get('a'))).said).toBe('1')
  }, 15_000)

  test('is never given up on by the subscriptions, which nobody asks for: the client of Bun, with its own numbers, stops after half a minute', async () => {
    const made = spyOn(Bun, 'RedisClient').mockImplementation((() => ({ connected: true, subscribe: async () => 1, get: async () => null })) as never)
    await redisStore('redis://127.0.0.1:1').get('a')
    await redisTransport('redis://127.0.0.1:1').subscribe('page', () => {})
    const options = (made.mock.calls as unknown as [string, Bun.RedisOptions][]).map(([, given]) => given)
    made.mockRestore()
    expect(options).toEqual([{ enableOfflineQueue: false, autoReconnect: false }, { enableOfflineQueue: false, autoReconnect: false }, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 }])
  })

  test('does not keep alive a script that used the cache and did not close it', async () => {
    const script = `const { redisStore } = await import(${JSON.stringify(`${import.meta.dir}/../src`)}); console.log(await redisStore('redis://127.0.0.1:1').get('a').catch((cause) => cause.message))`
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', script], { stdout: 'pipe', stderr: 'inherit', timeout: 15_000 })
    expect(await new Response(child.stdout).text()).toStartWith('The Redis server is away: ')
    expect(await child.exited).toBe(0) // null when the time limit stopped it
  }, 20_000)

  test('is not looked for again after the connection was closed', async () => {
    const server = fakeRedis()
    const store = redisStore(server.url())
    open.push(server.stop)
    await store.set('a', '1')
    await store.close!()
    expect((await took(() => store.get('a'))).said).toBe('This connection to Redis was closed.')
    await Bun.sleep(50)
    expect(server.connections()).toBe(1)
  })

  test('says why when it refuses the client, and is asked again', async () => {
    const server = fakeRedis()
    const store = redisStore(server.url('wrong'))
    open.push(() => store.close!(), server.stop)
    for (const _ of [1, 2]) {
      const { said, ms } = await took(() => store.get('a'))
      expect(said).toContain('WRONGPASS')
      expect(ms).toBeLessThan(1000)
    }
  })

  test('gives the subscriptions back, also the ones that failed meanwhile', async () => {
    const server = fakeRedis()
    const transport = redisTransport(server.url())
    open.push(() => transport.close!(), server.stop)
    const received: string[] = []
    const listen = (topic: string) => took(() => transport.subscribe(topic, (message) => void received.push(message)))
    await listen('before')
    await transport.publish('before', 'one')
    expect(await eventually(() => received.length === 1)).toBe(true)
    server.stop()
    await Bun.sleep(30)
    expect((await listen('during')).said).toStartWith('The Redis server is away')
    server.start()
    expect(await eventually(async () => typeof (await listen('during')).said === 'function')).toBe(true)
    const both = async () => {
      await transport.publish('before', 'two').catch(() => undefined)
      await transport.publish('during', 'three').catch(() => undefined)
      return received.includes('two') && received.includes('three')
    }
    expect(await eventually(both)).toBe(true)
  }, 20_000)

  test('gives each message once to who came after the last listener left without it', async () => {
    const server = fakeRedis()
    const transport = redisTransport(server.url())
    open.push(() => transport.close!(), server.stop)
    const received: string[] = []
    const leave = await transport.subscribe('page', () => void received.push('to who left'))
    server.stop()
    await Bun.sleep(30)
    await leave()
    server.start()
    expect(await eventually(() => server.listening('page') === 1)).toBe(true) // Bun subscribed again on its own
    const leaveToo = await transport.subscribe('page', (message) => void received.push(message))
    await transport.publish('page', 'one')
    await transport.publish('page', 'two')
    expect(await eventually(() => received.includes('two'))).toBe(true)
    expect(received).toEqual(['one', 'two'])
    await leaveToo()
    expect(server.listening('page')).toBe(0)
  }, 20_000)
})
