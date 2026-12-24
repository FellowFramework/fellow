import { SQL } from 'bun'
import { requireEnv } from './config'
import { getContext } from './context'
import { FellowError } from './errors'
import { log } from './logger'

/** Minimal store contract. Values are JSON-serialized by the facade. */
export interface CacheStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
  /** Atomically increments a counter; the TTL is set when the key is created. Returns the new value. */
  increment(key: string, ttlSeconds: number): Promise<number>
  /** Sets the key only if absent. Returns true when set (used for locks and idempotency). */
  add(key: string, value: string, ttlSeconds: number): Promise<boolean>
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
  return {
    async get(key) {
      return live(key)?.value ?? null
    },
    async set(key, value, ttl) {
      data.set(key, { value, expires: expiry(ttl) })
    },
    async delete(key) {
      data.delete(key)
    },
    async increment(key, ttl) {
      const entry = live(key)
      const next = Number(entry?.value ?? 0) + 1
      data.set(key, { value: String(next), expires: entry?.expires ?? expiry(ttl) })
      return next
    },
    async add(key, value, ttl) {
      if (live(key)) return false
      data.set(key, { value, expires: expiry(ttl) })
      return true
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
  const db = new SQL({ url, max: 4 })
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
    close: () => db.close({ timeout: 1 }),
  }
}

const REDIS_INCREMENT_LUA = "local v = redis.call('INCR', KEYS[1]) if v == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return v"

/** Store on a server that speaks the Redis protocol (Redis, Valkey, KiviDB), through Bun's native client. */
export function redisStore(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): CacheStore {
  const client = new Bun.RedisClient(url)
  // `INCREX` requires Redis 8.8+ / Valkey 9.2+; older servers fall back once to an atomic Lua script.
  let supportsIncrex = true
  return {
    get: (key) => client.get(key),
    async set(key, value, ttl) {
      if (ttl) await client.send('SET', [key, value, 'EX', String(ttl)])
      else await client.set(key, value)
    },
    async delete(key) {
      await client.del(key)
    },
    async increment(key, ttl) {
      const seconds = String(Math.max(1, Math.ceil(ttl)))
      if (supportsIncrex) {
        try {
          const result = (await (client as unknown as { increx(...args: (string | number)[]): Promise<[number | string, number | string]> }).increx(
            key,
            'BYINT',
            1,
            'EX',
            seconds,
            'ENX',
          )) as [number | string, number | string]
          return Number(result[0])
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (!/unknown command.*INCREX/i.test(message)) throw cause
          supportsIncrex = false
        }
      }
      return Number(await client.send('EVAL', [REDIS_INCREMENT_LUA, '1', key, seconds]))
    },
    async add(key, value, ttl) {
      return (await client.send('SET', [key, value, 'NX', 'EX', String(ttl)])) === 'OK'
    },
    async close() {
      client.close()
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
  /** Returns the cached value or computes, stores and returns it. */
  remember<T>(key: string, ttlSeconds: number, compute: () => Promise<T> | T): Promise<T>
  increment(key: string, ttlSeconds: number): Promise<number>
  add(key: string, value: unknown, ttlSeconds: number): Promise<boolean>
}

function facade(prefix: () => string): Cache {
  const k = (key: string) => `fellow:${prefix()}:${key}`
  return {
    async get<T>(key: string) {
      const raw = await getCacheStore().get(k(key))
      return raw === null ? null : (JSON.parse(raw) as T)
    },
    set: (key, value, ttl) => getCacheStore().set(k(key), JSON.stringify(value), ttl),
    delete: (key) => getCacheStore().delete(k(key)),
    async remember<T>(key: string, ttl: number, compute: () => Promise<T> | T) {
      const raw = await getCacheStore().get(k(key))
      if (raw !== null) return JSON.parse(raw) as T
      const value = await compute()
      await getCacheStore().set(k(key), JSON.stringify(value), ttl)
      return value
    },
    increment: (key, ttl) => getCacheStore().increment(k(key), ttl),
    add: (key, value, ttl) => getCacheStore().add(k(key), JSON.stringify(value), ttl),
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
