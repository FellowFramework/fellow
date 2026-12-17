import { SQL } from 'bun'
import { getEnv, requireEnv } from './config'
import { getContext, runWithContext } from './context'
import { log } from './logger'
import { instruments } from './telemetry'

type Row = Record<string, unknown>
type Executor = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

let pool: SQL | undefined

/** Returns the shared connection pool, creating it on first use. Prefer `sql` and `transaction`. */
export function getPool(): SQL {
  pool ??= new SQL({ url: requireEnv('DATABASE_URL'), max: getEnv().FELLOW_DB_POOL_MAX })
  return pool
}

/** Closes the pool. `timeout` is how many seconds running queries have to finish (default: Bun's, 0). */
export async function closeDb(options?: { timeout?: number }): Promise<void> {
  const current = pool
  pool = undefined
  await current?.close(options)
}

async function bindTenant(tx: Executor, tenantId: string | null): Promise<void> {
  // Transaction-local setting read by row-level security policies.
  if (tenantId) await tx`select set_config('app.tenant_id', ${tenantId}, true)`
}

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
  const context = getContext() ?? { requestId: crypto.randomUUID(), identity: null, tenantId: null }
  if (context.tx) return fn()
  let pending: (() => unknown)[] = []
  const result = (await retryOnCachedPlan(async () => {
    pending = []
    return getPool().begin(async (tx) => {
      await bindTenant(tx as unknown as Executor, context.tenantId)
      return runWithContext({ ...context, tx, afterCommit: pending }, fn)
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
  try {
    return await promise
  } finally {
    const ms = performance.now() - started
    instruments.queries.record(ms)
    if (ms > Number(process.env.FELLOW_SLOW_QUERY_MS ?? 500)) log.warn('db.slow_query', { ms: Math.round(ms), query: text().replace(/\s+/g, ' ').trim().slice(0, 500) })
  }
}

function runSql<T>(strings: TemplateStringsArray, values: unknown[]): Promise<T[]> {
  const context = getContext()
  if (context?.tx) return (context.tx as Executor)(strings, ...values) as Promise<T[]>
  const maxRetries = Math.min(Math.max(getEnv().FELLOW_DB_POOL_MAX, 2), 10)
  if (context?.tenantId) {
    return retryOnCachedPlan(
      () =>
        getPool().begin(async (tx) => {
          await bindTenant(tx as unknown as Executor, context.tenantId)
          return (tx as unknown as Executor)(strings, ...values)
        }) as Promise<T[]>,
      maxRetries,
    )
  }
  return retryOnCachedPlan(() => (getPool() as unknown as Executor)(strings, ...values) as Promise<T[]>, maxRetries)
}

export interface DbHealth {
  ok: boolean
  latencyMs?: number
  role?: string
  /** True when the role can bypass row-level security (superuser or BYPASSRLS). Unsafe for applications. */
  bypassesRls?: boolean
  serverVersion?: string
  error?: string
}

export async function dbHealth(): Promise<DbHealth> {
  const started = performance.now()
  try {
    const [row] = (await getPool()`
      select current_user as role, r.rolsuper or r.rolbypassrls as bypasses_rls, current_setting('server_version') as version
      from pg_roles r where r.rolname = current_user
    `) as { role: string; bypasses_rls: boolean; version: string }[]
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      role: row?.role,
      bypassesRls: row?.bypasses_rls,
      serverVersion: row?.version,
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
  type Unsafe = { unsafe(text: string, values: unknown[]): Promise<unknown> }
  const context = getContext()
  if (context?.tx) return (context.tx as Unsafe).unsafe(text, values) as Promise<T[]>
  const maxRetries = Math.min(Math.max(getEnv().FELLOW_DB_POOL_MAX, 2), 10)
  if (context?.tenantId) {
    return retryOnCachedPlan(
      () =>
        getPool().begin(async (tx) => {
          await bindTenant(tx as unknown as Executor, context.tenantId)
          return (tx as unknown as Unsafe).unsafe(text, values)
        }) as Promise<T[]>,
      maxRetries,
    )
  }
  return retryOnCachedPlan(() => (getPool() as unknown as Unsafe).unsafe(text, values) as Promise<T[]>, maxRetries)
}
