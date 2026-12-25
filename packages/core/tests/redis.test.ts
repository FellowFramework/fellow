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
      case 'PUBLISH':
        for (const listener of subscribers.get(args[0]!) ?? []) listener.write(`>3\r\n${bulk('message')}${bulk(args[0])}${bulk(args[1])}`)
        return `:${subscribers.get(args[0]!)?.size ?? 0}\r\n`
      default:
        return `-ERR unknown command '${command}'\r\n`
    }
  }
  let listener: Bun.TCPSocketListener<unknown> | undefined
  const start = (port = 0) => {
    listener = Bun.listen<unknown>({
      hostname: '127.0.0.1',
      port,
      socket: {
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
      expect(said).toBe('The Redis server is away: it does not answer.')
      expect(ms).toBeLessThan(2600)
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

  test('is never given up on: the client of Bun, with its own numbers, stops trying after half a minute', () => {
    const made = spyOn(Bun, 'RedisClient').mockImplementation((() => ({})) as never)
    redisStore('redis://127.0.0.1:1')
    const [url, options] = made.mock.calls[0] as unknown as [string, Bun.RedisOptions]
    made.mockRestore()
    expect(url).toBe('redis://127.0.0.1:1')
    expect(options).toEqual({ enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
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
})
