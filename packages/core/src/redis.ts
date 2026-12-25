/** How long commands wait for a server that has just gone away: a restart. */
const PATIENCE = 2000

export interface RedisConnection {
  /** Runs commands with the server there, or fails. */
  use<T>(work: (client: Bun.RedisClient) => Promise<T>): Promise<T>
  close(): void
}

/**
 * A connection that always comes back. On its own, Bun's client holds the commands of the first half minute without a
 * server, runs them late or refuses them all, and then gives up: only a new process connects again. Here a command waits
 * a moment, fails at once when the server is away for longer, and works again when it is back.
 */
export function openRedis(url: string): RedisConnection {
  const client = new Bun.RedisClient(url, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
  let connecting: Promise<unknown> | undefined
  /** When it was found to be away, and what the server said if it was not silence. */
  let since = 0
  let reason = 'it does not answer'

  const connected = async (): Promise<void> => {
    since ||= performance.now()
    if (!connecting) {
      // Ends when the server is back, however long that takes, or when it refuses this client, such as for a wrong password.
      connecting = client.connect().then(() => (since = 0)).finally(() => (connecting = undefined))
      connecting.catch((cause) => (reason = (cause as Error).message))
    }
    const left = since + PATIENCE - performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    if (left > 0) await Promise.race([connecting, new Promise((resolve) => (timer = setTimeout(resolve, left)))]).catch(() => undefined).finally(() => clearTimeout(timer))
    if (!client.connected) throw Object.assign(new Error(`The Redis server is away: ${reason}.`), { code: 'ERR_REDIS_CONNECTION_CLOSED' })
  }

  return {
    async use(work) {
      if (!client.connected) await connected()
      return work(client)
    },
    close: () => client.close(),
  }
}
