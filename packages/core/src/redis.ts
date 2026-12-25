/** How long commands wait for a server that has just gone away: a restart. */
const PATIENCE = 2000
/** How long they wait for an attempt to connect after that: a server that is back answers in less. */
const GLANCE = 250

export interface RedisConnection {
  /** Runs commands with the server there, or fails. */
  use<T>(work: (client: Bun.RedisClient) => Promise<T>): Promise<T>
  /** For good: a command that comes later fails, and does not connect again. */
  close(): void
}

/**
 * A connection that always comes back. On its own, Bun's client holds the commands of the first half minute without a
 * server, runs them late or refuses them all, and then gives up: only a new process connects again. Here a command waits
 * a moment, fails at once when the server is away for longer, and works again when it is back.
 *
 * It looks for the server when a command comes, so a script ends without closing it. With `subscriptions` nobody asks for
 * anything: the client looks for the server until it is back, and subscribes again.
 */
export function openRedis(url: string, { subscriptions = false } = {}): RedisConnection {
  const client = new Bun.RedisClient(url, { enableOfflineQueue: false, ...(subscriptions ? { maxRetries: 2 ** 31 - 1 } : { autoReconnect: false }) })
  let closed = false
  /** The attempt in progress, which every command waits for, and when it began. */
  let connecting: Promise<Error | null> | undefined
  let began = 0
  /** When the server was found to be away. */
  let since = 0
  const error = (message: string) => Object.assign(new Error(message), { code: 'ERR_REDIS_CONNECTION_CLOSED' })

  const connected = async (): Promise<void> => {
    while (!client.connected) {
      if (closed) throw error('This connection to Redis was closed.')
      since ||= performance.now()
      const patience = since + PATIENCE
      if (!connecting) {
        began = performance.now()
        connecting = client.connect().then(() => ((since = 0), null), (cause: Error) => cause).finally(() => (connecting = undefined))
      }
      const left = Math.max(patience, began + GLANCE) - performance.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = left > 0 ? await Promise.race([connecting, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), left)))]).finally(() => clearTimeout(timer)) : undefined
      if (outcome === null) continue
      // Asked again while it may be starting, and not when it said no, as to a wrong password.
      const refused = (outcome as { code?: string } | undefined)?.code === 'ERR_REDIS_AUTHENTICATION_FAILED'
      if (!outcome || refused || performance.now() > patience) throw error(`The Redis server is away: ${outcome?.message ?? 'it does not answer.'}`)
      await Bun.sleep(50)
    }
  }

  return {
    async use(work) {
      if (closed || !client.connected) await connected()
      return work(client)
    },
    close() {
      closed = true
      client.close()
    },
  }
}
