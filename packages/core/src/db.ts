import { SQL } from 'bun'
import { getEnv, requireEnv } from './config'
import { getContext, openTransactions, runWithContext, type ExecutionContext } from './context'
import { FellowError } from './errors'
import { log } from './logger'
import { instruments } from './telemetry'
import { recordMetric } from './metrics'
import { POSTGRESQL_MINIMUM, postgresqlIsSupported } from './version'

type Row = Record<string, unknown>
type CancelablePromise<T> = Promise<T> & { cancel?(): void }
export type Executor = (strings: TemplateStringsArray, ...values: unknown[]) => CancelablePromise<unknown>

const DEFAULT_HEALTH_TIMEOUT_MS = 3_000

/**
 * @internal Races a Bun.SQL query against a timeout. When the timer fires, it calls `query.cancel()` so PostgreSQL cancels
 * the running statement cleanly without dropping the connection, and rejects with 503 `db.timeout`.
 */
export function withQueryTimeout<T>(
  promise: CancelablePromise<T>,
  timeoutMs: number,
  cancelTarget: () => { cancel?(): void } | undefined = () => promise,
): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        cancelTarget()?.cancel?.()
      } catch {
        // Ignore cancel errors; the timeout error below is returned either way.
      }
      promise.catch(() => {})
      reject(
        new FellowError('db.timeout', `The database query exceeded ${timeoutMs}ms and was canceled.`, {
          status: 503,
          details: { timeoutMs },
        }),
      )
    }, timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (cause) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(cause)
      },
    )
  })
}

/** The shared pool, and one for what runs inside a transaction and apart from it, by how many transactions are around it. */
let pools: SQL[] = []
/** Where they lead, when it is not DATABASE_URL. */
let address: string | undefined
const DEEPEST = 3
const APART_MAX = 4

/**
 * A value for a `jsonb` column, as `${jsonText(value)}::text::jsonb`. Bun sends a number or a boolean with a type of its
 * own, which PostgreSQL does not take there.
 */
export const jsonText = (value: unknown): string | null => (value == null ? null : JSON.stringify(value))

const ADDRESSES = ['DATABASE_URL', 'FELLOW_MIGRATE_DATABASE_URL', 'DATABASE_DIRECT_URL', 'FELLOW_BACKUP_DATABASE_URL']

/** Which variable has an address that cannot be read. Never the address, which has a password. */
export const invalidAddress = (url: string): FellowError => {
  const variable = ADDRESSES.find((name) => process.env[name] === url) ?? 'DATABASE_URL'
  return new FellowError('config.invalid', `${variable} is not the address of a database, which is postgres://user:password@host:5432/name. A # / ? % or @ in the password is written as encodeURIComponent() gives it.`, { details: { variable } })
}

/** The connections of an address. Bun reads it at once, and says only that a URL is invalid. */
export function connect(url: string, options: { max?: number; idleTimeout?: number; maxLifetime?: number; connectionTimeout?: number }): SQL {
  try {
    return new SQL({ url, ...options })
  } catch {
    throw invalidAddress(url)
  }
}

/**
 * Returns the shared connection pool, creating it on first use. Prefer `sql` and `transaction`.
 *
 * Inside a transaction it is another one, of at most four connections: `audit()` and `runAsTenant()` write apart from the
 * transaction that calls them, which keeps its connection while it waits for them. From a single pool, as many
 * transactions as it has connections would wait for each other for ever.
 */
export function getPool(): SQL {
  const depth = Math.min(openTransactions(), DEEPEST)
  const max = getEnv().FELLOW_DB_POOL_MAX
  return (pools[depth] ??= connect(address ?? requireEnv('DATABASE_URL'), depth === 0 ? { max } : { max: Math.min(max, APART_MAX), idleTimeout: 30 }))
}

/** Closes the connections. `timeout` is how many seconds running queries have to finish (default: Bun's, 0). */
export async function closeDb(options?: { timeout?: number }): Promise<void> {
  const open = pools
  pools = []
  await Promise.all(open.map((pool) => pool.close(options)))
}

/**
 * Runs with the connections of another role: what `fellow migrate` does as the one that owns the tables. Everything in
 * the process goes through them meanwhile, so it is for a command, and never for a server.
 */
export async function withDatabase<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const before = { pools, address }
  pools = []
  address = url
  try {
    return await fn()
  } finally {
    const mine = pools
    pools = before.pools
    address = before.address
    await Promise.all(mine.map((pool) => pool.close()))
  }
}

async function bindTenant(tx: Executor, tenantId: string | null): Promise<void> {
  // Transaction-local setting read by row-level security policies.
  if (tenantId) await tx`select set_config('app.tenant_id', ${tenantId}, true)`
}

/** The table or the column is not there yet: this process started before `fellow migrate` ended, as in a deploy that starts both. */
export const beforeMigrate = (cause: unknown): boolean => ['42P01', '42703'].includes(String((cause as { errno?: unknown } | null)?.errno))

function isCachedPlanError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false
  const err = cause as { errno?: unknown; message?: unknown }
  return err.errno === '0A000' && typeof err.message === 'string' && err.message.includes('cached plan must not change result type')
}

async function retryOnCachedPlan<T>(fn: () => Promise<T>, maxRetries: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (cause) {
      if (attempt >= maxRetries || !isCachedPlanError(cause)) throw cause
      log.warn('db.cached_plan_retry', { attempt: attempt + 1, message: (cause as Error).message })
    }
  }
}

/**
 * Runs `fn` in a database transaction that carries the current tenant context.
 * Every `sql` call inside `fn` (at any depth) joins this transaction. Nested calls join the outer one.
 */
export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  const context: ExecutionContext = getContext() ?? { requestId: crypto.randomUUID(), identity: null, tenantId: null }
  if (context.tx) return fn()
  let pending: (() => unknown)[] = []
  const result = (await retryOnCachedPlan(async () => {
    pending = []
    return getPool().begin(async (tx) => {
      await bindTenant(tx as unknown as Executor, context.tenantId)
      const last: (() => Promise<unknown>)[] = []
      let ended = false
      const inside: ExecutionContext = { ...context, tx, afterCommit: pending, beforeCommit: (write) => !ended && last.push(write) > 0 }
      try {
        return await runWithContext(inside, async () => {
          const value = await fn()
          for (const write of last) await write()
          ended = true
          return value
        })
      } finally {
        // A `redirect()` made inside is of the response too.
        if (inside.redirectStatus) context.redirectStatus = inside.redirectStatus
      }
    })
  }, 1)) as T
  for (const callback of pending) {
    try {
      await runWithContext(context, callback)
    } catch (cause) {
      log.error('db.after_commit_failed', { message: cause instanceof Error ? cause.message : String(cause) })
    }
  }
  return result
}

/**
 * One at a time: whoever calls it with the same key, in the same tenant, waits here until this transaction ends, by commit or
 * by rollback, and then reads what it wrote. For what a row cannot protect, because it does not exist yet: the next number
 * of a series, a check over what is about to be inserted. For a table that every tenant shares, `allTenants`.
 */
export async function lock(key: string, options: { allTenants?: boolean } = {}): Promise<void> {
  const context = getContext()
  // PostgreSQL would take it and let go of it in the same statement, and nobody would wait for anything.
  if (!context?.tx) throw new FellowError('db.lock_without_transaction', `lock("${key}") lasts until the end of a transaction, and there is none here: call it inside transaction().`)
  await sql`select pg_advisory_xact_lock(hashtextextended(${`fellow_lock:${options.allTenants ? '' : (context.tenantId ?? '')}:${key}`}, 0))`
}

/**
 * Runs `fn` after the current transaction commits (never if it rolls back).
 * Outside a transaction it runs immediately. Use it for side effects that must not
 * announce uncommitted data: broadcasts, cache invalidation, external calls.
 */
export async function afterCommit(fn: () => unknown): Promise<void> {
  const queue = getContext()?.afterCommit
  if (getContext()?.tx && queue) queue.push(fn)
  else await fn()
}

/**
 * Parameterized SQL. Values are always bound, never interpolated.
 *
 * - Inside `transaction()`: joins the transaction.
 * - With a tenant context: runs in a short transaction bound to that tenant, so RLS applies.
 * - Otherwise: runs on the pool with no tenant (RLS-protected tables return no rows).
 */
export function sql<T = Row>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> {
  return timed(() => strings.reduce((text, part, index) => `${text}$${index}${part}`), runSql<T>(strings, values))
}

/** Queries slower than FELLOW_SLOW_QUERY_MS (default 500) are logged with their text (never their values). */
async function timed<T>(text: () => string, promise: Promise<T>): Promise<T> {
  const started = performance.now()
  let failed = false
  try {
    return await promise
  } catch (cause) {
    failed = true
    throw cause
  } finally {
    const ms = performance.now() - started
    instruments.queries.record(ms)
    recordMetric('queries', ms, { error: failed })
    if (ms > Number(process.env.FELLOW_SLOW_QUERY_MS ?? 500)) log.warn('db.slow_query', { ms: Math.round(ms), query: text().replace(/\s+/g, ' ').trim().slice(0, 500) })
  }
}

/**
 * One query of a tenant, in a transaction of its own: `begin`, the tenant, the query and `commit` leave together, and the
 * answers come together, so the network is crossed once and not four times. PostgreSQL runs them in order. When one fails
 * the ones after it are refused and `commit` rolls back, so a query never runs without the tenant that came before it.
 */
function inOneTrip<T>(tenantId: string, send: (connection: Executor) => Promise<unknown>, timeoutMs: number): Promise<T[]> {
  let active: CancelablePromise<unknown> | undefined
  let givenUp = false
  const run = (async () => {
    const connection = await getPool().reserve()
    try {
      // Whoever asked is gone, and got its answer: nothing was sent.
      if (givenUp) return []
      const exec = connection as unknown as Executor
      const statement = send(exec) as CancelablePromise<T[]>
      active = statement
      const answers = await Promise.allSettled([exec`begin`, exec`select set_config('app.tenant_id', ${tenantId}, true)`, statement, exec`commit`])
      active = undefined
      const failed = answers.find((answer) => answer.status === 'rejected')
      if (failed) throw failed.reason
      return (answers[2] as PromiseFulfilledResult<T[]>).value
    } finally {
      connection.release()
    }
  })() as CancelablePromise<T[]>
  return withQueryTimeout(run, timeoutMs, () => {
    givenUp = true
    return active
  })
}

function runSql<T>(strings: TemplateStringsArray, values: unknown[]): Promise<T[]> {
  const context = getContext()
  const timeoutMs = getEnv().FELLOW_DB_QUERY_TIMEOUT_MS
  if (context?.tx) return withQueryTimeout((context.tx as Executor)(strings, ...values) as CancelablePromise<T[]>, timeoutMs)
  const maxRetries = Math.min(Math.max(getEnv().FELLOW_DB_POOL_MAX, 2), 10)
  if (context?.tenantId) {
    return retryOnCachedPlan(() => inOneTrip<T>(context.tenantId!, (connection) => connection(strings, ...values), timeoutMs), maxRetries)
  }
  return retryOnCachedPlan(
    () => withQueryTimeout((getPool() as unknown as Executor)(strings, ...values) as CancelablePromise<T[]>, timeoutMs),
    maxRetries,
  )
}

export interface DbHealth {
  ok: boolean
  latencyMs?: number
  role?: string
  /** True when the role can bypass row-level security (superuser or BYPASSRLS). Unsafe for applications. */
  bypassesRls?: boolean
  serverVersion?: string
  /** True when the server is older than `POSTGRESQL_MINIMUM`. */
  tooOld?: boolean
  error?: string
}

const tooOld = (version: string) => `PostgreSQL ${version} is too old: Fellow needs PostgreSQL ${POSTGRESQL_MINIMUM} or newer.`

/** Stops what would fail half way on an older server, with a function or a clause that it does not have. */
export async function assertPostgresql(): Promise<void> {
  const [row] = (await getPool()`select current_setting('server_version') as version`) as { version: string }[]
  if (!postgresqlIsSupported(row!.version)) throw new FellowError('config.postgresql_too_old', `${tooOld(row!.version)} Nothing was changed.`, { status: 500, details: { version: row!.version, minimum: POSTGRESQL_MINIMUM } })
}

export async function dbHealth(timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS): Promise<DbHealth> {
  const started = performance.now()
  try {
    const queryPromise = getPool()`
      select current_user as role, r.rolsuper or r.rolbypassrls as bypasses_rls, current_setting('server_version') as version
      from pg_roles r where r.rolname = current_user
    ` as CancelablePromise<{ role: string; bypasses_rls: boolean; version: string }[]>
    const [row] = await withQueryTimeout(queryPromise, timeoutMs)
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      role: row?.role,
      bypassesRls: row?.bypasses_rls,
      serverVersion: row?.version,
      tooOld: !!row && !postgresqlIsSupported(row.version),
    }
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * Runs SQL text with positional parameters ($1, $2...). Same context rules as `sql`.
 * Only for statements built from validated identifiers; values must always be parameters.
 */
export function query<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  return timed(() => text, runQuery<T>(text, values))
}

function runQuery<T>(text: string, values: unknown[]): Promise<T[]> {
  type Unsafe = { unsafe(text: string, values: unknown[]): CancelablePromise<unknown> }
  const context = getContext()
  const timeoutMs = getEnv().FELLOW_DB_QUERY_TIMEOUT_MS
  if (context?.tx) return withQueryTimeout((context.tx as Unsafe).unsafe(text, values) as CancelablePromise<T[]>, timeoutMs)
  const maxRetries = Math.min(Math.max(getEnv().FELLOW_DB_POOL_MAX, 2), 10)
  if (context?.tenantId) {
    return retryOnCachedPlan(() => inOneTrip<T>(context.tenantId!, (connection) => (connection as unknown as Unsafe).unsafe(text, values), timeoutMs), maxRetries)
  }
  return retryOnCachedPlan(
    () => withQueryTimeout((getPool() as unknown as Unsafe).unsafe(text, values) as CancelablePromise<T[]>, timeoutMs),
    maxRetries,
  )
}
