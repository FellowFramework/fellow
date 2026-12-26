import { requireEnv } from './config'
import { getContext } from './context'
import { connect } from './db'
import { FellowError } from './errors'
import { log } from './logger'
import { openRedis } from './redis'

/** Minimal store contract. Values are JSON-serialized by the facade. */
export interface CacheStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
  /** Atomically increments a counter; the TTL is set when the key is created. Returns the new value. */
  increment(key: string, ttlSeconds: number): Promise<number>
  /** Sets the key only if absent. Returns true when set (used for locks and idempotency). */
  add(key: string, value: string, ttlSeconds: number): Promise<boolean>
  /** Reads the key and deletes it in one step. Without it, `cache.take` decides with `add` who reads. */
  take?(key: string): Promise<string | null>
  close?(): Promise<void>
}

export function memoryStore(): CacheStore {
  const data = new Map<string, { value: string; expires: number }>()
  const live = (key: string) => {
    const entry = data.get(key)
    if (entry && entry.expires && entry.expires <= Date.now()) {
      data.delete(key)
      return undefined
    }
    return entry
  }
  const expiry = (ttl?: number) => (ttl ? Date.now() + ttl * 1000 : 0)
  let sweepAt = 1000
  const put = (key: string, value: string, expires: number) => {
    data.set(key, { value, expires })
    // Nobody asks again for the counter of a window that ended, so it has to leave without being read. Looking at every
    // entry each time their number doubles costs the same per write, however many there are.
    if (data.size < sweepAt) return
    const now = Date.now()
    for (const [old, entry] of data) if (entry.expires && entry.expires <= now) data.delete(old)
    sweepAt = Math.max(1000, data.size * 2)
  }
  return {
    async get(key) {
      return live(key)?.value ?? null
    },
    async set(key, value, ttl) {
      put(key, value, expiry(ttl))
    },
    async delete(key) {
      data.delete(key)
    },
    async increment(key, ttl) {
      const entry = live(key)
      const next = Number(entry?.value ?? 0) + 1
      put(key, String(next), entry?.expires ?? expiry(ttl))
      return next
    },
    async add(key, value, ttl) {
      if (live(key)) return false
      put(key, value, expiry(ttl))
      return true
    },
    async take(key) {
      const value = live(key)?.value ?? null
      data.delete(key)
      return value
    },
  }
}

const POSTGRES_PRUNE_MS = 60_000

/** Keys are text in an index: long ones, and ones PostgreSQL cannot store, go in as their hash. */
const postgresKey = (key: string): string =>
  key.length > 500 || key.includes('\0') ? `sha256:${new Bun.CryptoHasher('sha256').update(key).digest('hex')}` : key

/**
 * Store on the application's own PostgreSQL (`fellow_cache`, an unlogged table: fast, and emptied by a database crash).
 * It has a few connections of its own: a cache read inside a transaction must not wait for a pool that other
 * transactions, waiting for the same thing, are holding.
 */
export function postgresStore(url = requireEnv('DATABASE_URL')): CacheStore {
  const db = connect(url, { max: 4 })
  let pruned = Date.now()
  /** Deletes expired entries, at most once a minute per process and without waiting for it. */
  const prune = () => {
    if (Date.now() - pruned < POSTGRES_PRUNE_MS) return
    pruned = Date.now()
    // A materialized CTE runs once; inside `where key in (...)` the search could run again for every row of the table.
    db`
      with expired as materialized (select key from fellow_cache where expires_at <= now() limit 10000 for update skip locked)
      delete from fellow_cache using expired where fellow_cache.key = expired.key`.catch((cause: unknown) =>
      log.warn('cache.prune_failed', { error: cause }),
    )
  }
  return {
    async get(key) {
      const [row] = (await db`select value from fellow_cache where key = ${postgresKey(key)} and (expires_at is null or expires_at > now())`) as { value: string }[]
      return row?.value ?? null
    },
    async set(key, value, ttl) {
      prune()
      await db`
        insert into fellow_cache (key, value, expires_at) values (${postgresKey(key)}, ${value}, now() + make_interval(secs => ${ttl || null}::float8))
        on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`
    },
    async delete(key) {
      await db`delete from fellow_cache where key = ${postgresKey(key)}`
    },
    async increment(key, ttl) {
      prune()
      const [row] = (await db`
        insert into fellow_cache as entry (key, value, expires_at) values (${postgresKey(key)}, '1', now() + make_interval(secs => ${ttl}::float8))
        on conflict (key) do update set
          value = case when entry.expires_at <= now() then '1' else (entry.value::bigint + 1)::text end,
          expires_at = case when entry.expires_at <= now() then excluded.expires_at else entry.expires_at end
        returning value`) as { value: string }[]
      return Number(row!.value)
    },
    async add(key, value, ttl) {
      prune()
      const rows = await db`
        insert into fellow_cache as entry (key, value, expires_at) values (${postgresKey(key)}, ${value}, now() + make_interval(secs => ${ttl}::float8))
        on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at where entry.expires_at <= now()
        returning 1`
      return rows.length > 0
    },
    async take(key) {
      const [row] = (await db`delete from fellow_cache where key = ${postgresKey(key)} returning value, expires_at is null or expires_at > now() as live`) as { value: string; live: boolean }[]
      return row?.live ? row.value : null
    },
    close: () => db.close({ timeout: 1 }),
  }
}

const REDIS_TAKE_LUA = "local v = redis.call('GET', KEYS[1]) redis.call('DEL', KEYS[1]) return v"
const REDIS_INCREMENT_LUA = "local v = redis.call('INCR', KEYS[1]) if v == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return v"

/** Store on a server that speaks the Redis protocol (Redis, Valkey, KiviDB), through Bun's native client. */
export function redisStore(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): CacheStore {
  const { use, close } = openRedis(url)
  const missing = new Set<string>()
  /** A command that older servers do not have, and from the first refusal on, a Lua script that does the same. */
  const orScript = <T>(command: string, native: (client: Bun.RedisClient) => Promise<T>, script: string, ...args: string[]): Promise<T> =>
    use(async (client) => {
      if (!missing.has(command)) {
        try {
          return await native(client)
        } catch (cause) {
          if (!new RegExp(`unknown command.*${command}`, 'i').test(cause instanceof Error ? cause.message : String(cause))) throw cause
          missing.add(command)
        }
      }
      return client.send('EVAL', [script, '1', ...args]) as Promise<T>
    })
  return {
    get: (key) => use((client) => client.get(key)),
    async set(key, value, ttl) {
      await use((client) => (ttl ? client.send('SET', [key, value, 'EX', String(ttl)]) : client.set(key, value)))
    },
    async delete(key) {
      await use((client) => client.del(key))
    },
    async increment(key, ttl) {
      const seconds = String(Math.max(1, Math.ceil(ttl)))
      // Redis 8.8 and Valkey 9.2.
      const increx = async (client: Bun.RedisClient) => (await (client as unknown as { increx(...args: (string | number)[]): Promise<[number | string, number | string]> }).increx(key, 'BYINT', 1, 'EX', seconds, 'ENX'))[0]
      return Number(await orScript('INCREX', increx, REDIS_INCREMENT_LUA, key, seconds))
    },
    add: (key, value, ttl) => use(async (client) => (await client.send('SET', [key, value, 'NX', 'EX', String(ttl)])) === 'OK'),
    // Redis 6.2: distributions still install 6.0.
    take: (key) => orScript('GETDEL', (client) => client.getdel(key), REDIS_TAKE_LUA, key),
    async close() {
      close()
    },
  }
}

let store: CacheStore | undefined

/** Selects the store. Default: `FELLOW_CACHE` (`postgres`, `redis` or `memory`), or memory, which each process has for itself. */
export function configureCache(next: CacheStore): void {
  store = next
}

export function getCacheStore(): CacheStore {
  if (!store) {
    const choice = process.env.FELLOW_CACHE || 'memory'
    if (choice === 'postgres') store = postgresStore()
    else if (choice === 'redis') store = redisStore()
    else if (choice === 'memory') store = memoryStore()
    else throw new FellowError('config.invalid', `FELLOW_CACHE must be postgres, redis or memory, got "${choice}".`)
  }
  return store
}

export async function closeCache(): Promise<void> {
  await store?.close?.()
  store = undefined
}

export interface Cache {
  get<T>(key: string): Promise<T | null>
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
  /** Returns the cached value or computes, stores and returns it. Of the requests of one process that miss it at once, one computes. */
  remember<T>(key: string, ttlSeconds: number, compute: () => Promise<T> | T): Promise<T>
  increment(key: string, ttlSeconds: number): Promise<number>
  add(key: string, value: unknown, ttlSeconds: number): Promise<boolean>
  /**
   * Returns the value and deletes it in one step: of all who ask, in any process, only one gets it. For what is used
   * once, such as a login ticket or the `state` of a sign-on. *Preview.*
   */
  take<T>(key: string): Promise<T | null>
}

async function take(store: CacheStore, key: string): Promise<string | null> {
  if (store.take) return store.take(key)
  const lock = `${key}:take`
  if (!(await store.add(lock, '1', 60))) return null
  try {
    const value = await store.get(key)
    if (value !== null) await store.delete(key)
    return value
  } finally {
    await store.delete(lock)
  }
}

/** What this process is computing now, by key, as the text that is stored. */
const computing = new Map<string, Promise<string | undefined>>()

/**
 * Of the requests that miss the same key at once, one computes and the others wait for it. Not inside a transaction: who waits
 * there keeps a connection, which the one that computes may need, and what it reads is not committed yet.
 */
async function computeOnce<T>(key: string, ttl: number, compute: () => Promise<T> | T): Promise<T> {
  if (getContext()?.tx) {
    const value = await compute()
    await getCacheStore().set(key, JSON.stringify(value), ttl)
    return value
  }
  // Its failure may be of who computed it, as a permission: each one that waited then asks by itself.
  const other = computing.get(key)
  const text = other && (await other.catch(() => undefined))
  if (text !== undefined) return JSON.parse(text) as T
  let value!: T
  let mine: Promise<string | undefined> | undefined = undefined
  mine = (async () => {
    value = await compute()
    const text = JSON.stringify(value) as string | undefined
    // Deleted meanwhile: what was read before that is not kept.
    if (computing.get(key) === mine) await getCacheStore().set(key, text!, ttl)
    return text
  })()
  computing.set(key, mine)
  try {
    await mine
    return value
  } finally {
    if (computing.get(key) === mine) computing.delete(key)
  }
}

function facade(prefix: () => string): Cache {
  const k = (key: string) => `fellow:${prefix()}:${key}`
  return {
    async get<T>(key: string) {
      const raw = await getCacheStore().get(k(key))
      return raw === null ? null : (JSON.parse(raw) as T)
    },
    // Who asks from here on does not take what was being computed before.
    set: (key, value, ttl) => (computing.delete(k(key)), getCacheStore().set(k(key), JSON.stringify(value), ttl)),
    delete: (key) => (computing.delete(k(key)), getCacheStore().delete(k(key))),
    async remember<T>(key: string, ttl: number, compute: () => Promise<T> | T) {
      const raw = await getCacheStore().get(k(key))
      if (raw !== null) return JSON.parse(raw) as T
      return computeOnce(k(key), ttl, compute)
    },
    increment: (key, ttl) => getCacheStore().increment(k(key), ttl),
    add: (key, value, ttl) => getCacheStore().add(k(key), JSON.stringify(value), ttl),
    async take<T>(key: string) {
      const raw = await take(getCacheStore(), k(key))
      return raw === null ? null : (JSON.parse(raw) as T)
    },
  }
}

/**
 * Tenant-aware cache: inside a tenant context keys are isolated per tenant automatically.
 * Use `cache.global` only for data that is intentionally shared by all tenants.
 */
export const cache: Cache & { global: Cache } = Object.assign(
  facade(() => {
    const tenantId = getContext()?.tenantId
    return tenantId ? `t:${tenantId}` : 'g'
  }),
  { global: facade(() => 'g') },
)
