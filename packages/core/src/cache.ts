import { getContext } from './context'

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

/** Redis store on Bun's native client. */
export function redisStore(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): CacheStore {
  const client = new Bun.RedisClient(url)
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
      const value = await client.incr(key)
      if (value === 1) await client.expire(key, ttl)
      return value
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

/** Selects the store. Default: `FELLOW_CACHE=redis` uses REDIS_URL, anything else uses memory (single process only). */
export function configureCache(next: CacheStore): void {
  store = next
}

export function getCacheStore(): CacheStore {
  store ??= process.env.FELLOW_CACHE === 'redis' ? redisStore() : memoryStore()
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
