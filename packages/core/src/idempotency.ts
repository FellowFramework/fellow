import { getPool, sql } from './db'
import { FellowError } from './errors'

export interface IdempotencyOptions {
  /** Hours a completed response is replayed. Default: 24. */
  ttlHours?: number
  /** Reject requests without an `Idempotency-Key` header (400). Default: false. */
  required?: boolean
}

const KEY = /^[\w.:-]{1,200}$/

function keyOf(request: Request, options: IdempotencyOptions): string | null {
  const key = request.headers.get('idempotency-key')
  if (!key) {
    if (options.required) throw new FellowError('idempotency.key_required', 'This operation requires an Idempotency-Key header.', { status: 400 })
    return null
  }
  if (!KEY.test(key)) throw new FellowError('idempotency.key_invalid', 'Idempotency-Key must have 1-200 letters, digits, "-", "_", ".", ":".', { status: 400 })
  return key
}

const hashOf = (input: unknown) => new Bun.CryptoHasher('sha256').update(JSON.stringify(input ?? null)).digest('hex')

interface Kept {
  request_hash: string
  status: string
  response_status: number
  response_body: string
  response_type: string | null
}

const inProgress = () => new FellowError('idempotency.in_progress', 'A request with this Idempotency-Key is still being processed.', { status: 409, headers: { 'retry-after': '1' } })

/** The answer that was kept for this key, for a request that is the same. */
function replay(row: Kept, hash: string): Response {
  if (row.request_hash !== hash) throw new FellowError('idempotency.key_reused', 'This Idempotency-Key was used with a different request.', { status: 422 })
  if (row.status === 'pending') throw inProgress()
  return new Response(row.response_body, { status: row.response_status, headers: { ...(row.response_type && { 'content-type': row.response_type }), 'idempotent-replayed': 'true' } })
}

export type Reservation =
  | { kind: 'none' }
  | { kind: 'reserved'; scope: string; key: string }
  | { kind: 'replay'; response: Response }

/**
 * Reserves an idempotency key for a request: the first request runs, a retry with the same key and the
 * same input gets the stored response, a different input with the same key is refused (422), and a retry
 * while the first is still running gets 409. Keys are scoped by tenant, subject and route.
 */
export async function reserveIdempotencyKey(request: Request, scope: string, input: unknown, options: IdempotencyOptions): Promise<Reservation> {
  const key = keyOf(request, options)
  if (!key) return { kind: 'none' }
  const hash = hashOf(input)
  const pool = getPool()
  await pool`delete from fellow_idempotency where scope = ${scope} and key = ${key} and expires_at < now()`
  const inserted = await pool`
    insert into fellow_idempotency (scope, key, request_hash, status, expires_at) values (${scope}, ${key}, ${hash}, 'pending', now() + make_interval(hours => ${options.ttlHours ?? 24}))
    on conflict (scope, key) do nothing returning 1`
  if (inserted.length > 0) return { kind: 'reserved', scope, key }
  const [row] = (await pool`select * from fellow_idempotency where scope = ${scope} and key = ${key}`) as Kept[]
  if (!row) return reserveIdempotencyKey(request, scope, input, options)
  return { kind: 'replay', response: replay(row, hash) }
}

/**
 * The same for a handler inside a transaction (`atomic`): the answer is saved with the change. There is no moment in which
 * the change is there and a retry would run again, and a process that dies leaves no key waiting.
 */
export async function onceInTransaction(request: Request, scope: string, input: unknown, options: IdempotencyOptions, run: () => Promise<Response>): Promise<Response> {
  const key = keyOf(request, options)
  if (!key) return run()
  const hash = hashOf(input)
  const kept = async () => (await sql<Kept>`select * from fellow_idempotency where scope = ${scope} and key = ${key} and expires_at > now()`)[0]
  // Two retries at the same time of what was answered already get the answer, both of them.
  const before = await kept()
  if (before) return replay(before, hash)
  const [lock] = await sql<{ free: boolean }>`select pg_try_advisory_xact_lock(hashtextextended(${`fellow_idempotency:${scope}:${key}`}, 0)) as free`
  if (!lock!.free) throw inProgress()
  const meanwhile = await kept()
  if (meanwhile) return replay(meanwhile, hash)
  const response = await run()
  await sql`
    insert into fellow_idempotency (scope, key, request_hash, status, response_status, response_body, response_type, expires_at)
    values (${scope}, ${key}, ${hash}, 'done', ${response.status}, ${await response.clone().text()}, ${response.headers.get('content-type')}, now() + make_interval(hours => ${options.ttlHours ?? 24}))
    on conflict (scope, key) do update set request_hash = excluded.request_hash, status = excluded.status, response_status = excluded.response_status,
      response_body = excluded.response_body, response_type = excluded.response_type, expires_at = excluded.expires_at`
  return response
}

/** Stores the response of a reserved request (2xx and 4xx are kept; on 5xx the key is released for a retry). */
export async function completeIdempotencyKey(reservation: Reservation, response: Response): Promise<Response> {
  if (reservation.kind !== 'reserved') return response
  if (response.status >= 500) {
    await releaseIdempotencyKey(reservation)
    return response
  }
  const body = await response.clone().text()
  await getPool()`
    update fellow_idempotency set status = 'done', response_status = ${response.status}, response_body = ${body}, response_type = ${response.headers.get('content-type')}
    where scope = ${reservation.scope} and key = ${reservation.key}`
  return response
}

export async function releaseIdempotencyKey(reservation: Reservation): Promise<void> {
  if (reservation.kind !== 'reserved') return
  await getPool()`delete from fellow_idempotency where scope = ${reservation.scope} and key = ${reservation.key} and status = 'pending'`.catch(() => undefined)
}

/** Deletes expired keys. */
export async function pruneIdempotencyKeys(): Promise<number> {
  return (await getPool()`delete from fellow_idempotency where expires_at < now() returning 1`).length
}
