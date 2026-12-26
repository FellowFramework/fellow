import { recordError } from './error-groups'
import { hostname } from 'node:os'
import { z as zod, type z } from 'zod'
import { captureContext, getContext, runWithEnvelope, type ContextEnvelope } from './context'
import { beforeMigrate, afterCommit, getPool, jsonText, sql, transaction } from './db'
import { FellowError, errors } from './errors'
import { currentRegisteringModule, durableConsumer, setOutboxWriter } from './event'
import { isModuleActive } from './lifecycle'
import { log } from './logger'
import { listen, notify } from './notify'
import { getApp } from './registry'
import { SpanKind, instruments, withRemoteParent, withSpan } from './telemetry'
import { recordMetric } from './metrics'

export interface JobContext {
  jobId: string
  attempt: number
  /** Tenant of the work (from the envelope captured at dispatch), or null. */
  tenantId: string | null
  /** @internal The worker of the attempt before was lost, and nobody knows how far it got. */
  lost?: boolean
}

/** @internal Thrown by a handler whose work another worker holds: the job comes back in `seconds`, and this time does not count. */
export class Later extends Error {
  readonly seconds: number
  constructor(seconds: number) {
    super(`Another worker holds it: the job comes back in ${Math.round(seconds)} s.`)
    this.seconds = seconds
  }
}

/** The numbers a job runs with. */
export interface JobNumbers {
  maxAttempts: number
  backoff: number
  maxBackoff: number
  timeout: number
}

const DEFAULTS: JobNumbers = { maxAttempts: 5, backoff: 5, maxBackoff: 3600, timeout: 300 }
const WORK = {
  /** The other side may be out for an hour: eight attempts reach it, and none of them holds the worker. */
  delivery: { maxAttempts: 8, backoff: 30, timeout: 60 },
  /** A source that is slow, or that limits how often it is asked: few attempts, far apart. */
  collection: { maxAttempts: 4, backoff: 300, timeout: 900 },
  /** Neither an error nor a lost worker runs it again. */
  once: { maxAttempts: 1, timeout: 900 },
} satisfies Record<string, Partial<JobNumbers>>

/** What a job is for. */
export type JobWork = keyof typeof WORK

export interface JobDefinition<S extends z.ZodType = z.ZodType> {
  /** `<module>.<entity>.<action>`, e.g. `records.document.index`. */
  name: string
  payload: S
  /** Queue name. Workers choose the queues they serve. Default: `default`. */
  queue?: string
  /**
   * What the job is for, which decides the numbers below: `delivery` (e-mail, webhook, message), `collection` (reads an
   * outside source) or `once` (expensive, or that must not happen twice). A number set here wins. *Preview.*
   */
  work?: JobWork
  /** Attempts before the job goes to the dead-letter state. Default: 5. */
  maxAttempts?: number
  /** Exponential backoff: base delay in seconds (doubled each attempt, with jitter), capped by `maxBackoff`. Default: 5 s, max 1 h. */
  backoff?: number
  maxBackoff?: number
  /** Seconds a worker holds the job before another may take it over. Default: 300. */
  timeout?: number
  handler: (payload: z.output<S>, context: JobContext) => Promise<void> | void
}

interface RegisteredJob extends JobDefinition {
  module: string | null
}

const jobs = new Map<string, RegisteredJob>()

/** What the job sets, then what its `work` brings, then the defaults. */
export function jobNumbers(job: Pick<JobDefinition, 'work' | keyof JobNumbers>): JobNumbers {
  const numbers = { ...DEFAULTS, ...(job.work && WORK[job.work]) }
  return { maxAttempts: job.maxAttempts ?? numbers.maxAttempts, backoff: job.backoff ?? numbers.backoff, maxBackoff: job.maxBackoff ?? numbers.maxBackoff, timeout: job.timeout ?? numbers.timeout }
}

/** Declares a job. Modules keep them in `jobs/*.ts`; they are loaded at boot and by workers. */
export function defineJob<S extends z.ZodType>(definition: JobDefinition<S>): JobDefinition<S> {
  if (definition.work === 'once' && (definition.maxAttempts ?? definition.backoff ?? definition.maxBackoff) !== undefined) {
    throw new FellowError('job.invalid', `Job "${definition.name}" is declared \`once\`, which is a single attempt: remove \`maxAttempts\` and \`backoff\`, or remove \`work\`.`)
  }
  jobs.set(definition.name, { ...(definition as unknown as JobDefinition), module: definition.name.startsWith('fellow.') ? null : currentRegisteringModule() ?? definition.name.split('.')[0]! })
  return definition
}

export function getJob(name: string): RegisteredJob | undefined {
  return jobs.get(name)
}

export interface DispatchOptions {
  /** Delay in seconds. */
  delay?: number
  runAt?: Date
  /** A second dispatch with the same key (for the same job, in the same tenant) is ignored. */
  idempotencyKey?: string
  /** Override the envelope (tenant, subject, roles). Default: the current context. */
  envelope?: ContextEnvelope
}

export interface Dispatched {
  id: string | null
  /** True when an earlier dispatch with the same idempotency key exists. */
  duplicate: boolean
}

/** A key as stored: prefixed with its tenant, so equal keys of two tenants never meet in the unique index. */
export const tenantKey = (tenantId: string | null, key: string): string => (tenantId ? `${tenantId}:${key}` : key)

/**
 * Queues a job. Inside `transaction()` the job is committed (or rolled back) with the transaction:
 * work is never queued for data that was not saved. The tenant, subject and trace travel with it.
 */
export async function dispatch<S extends z.ZodType>(job: JobDefinition<S>, payload: z.input<S>, options: DispatchOptions = {}): Promise<Dispatched> {
  const { idempotencyKey: key } = options
  if (key == null) return enqueue(job, payload, options)
  const envelope = options.envelope ?? captureContext()
  if (envelope.tenantId) {
    // Before 1.0.0-alpha.43 keys were stored as given: a job this tenant queued then is still a duplicate.
    const [earlier] = await sql`select 1 from fellow_jobs where name = ${job.name} and idempotency_key = ${key} and tenant_id = ${envelope.tenantId}`
    if (earlier) return { id: null, duplicate: true }
  }
  return enqueue(job, payload, { ...options, envelope, idempotencyKey: tenantKey(envelope.tenantId, key) })
}

let scope = ''

/**
 * Keeps the jobs of this process apart from everyone else's in the same database: every queue name is stored with the
 * prefix, and only this process claims it. `createTestApp` sets it, so test files that run in parallel, or next to a
 * `fellow work`, never take each other's jobs. An empty prefix restores the shared queues. Not part of the public API.
 */
export function scopeQueues(prefix: string): void {
  scope = prefix
}

const stored = (queue: string) => `${scope}${queue}`
const unscoped = (queue: string) => (scope && queue.startsWith(scope) ? queue.slice(scope.length) : queue)

const WAKE_CHANNEL = 'fellow_jobs'
const announced = new WeakMap<object, Set<string>>()

/**
 * Tells idle workers that a queue has work, once per transaction and after it commits: a NOTIFY inside the transaction
 * would hold a cluster-wide lock until the commit ends. Workers poll anyway, so a lost signal only costs the poll interval.
 */
async function wakeWorkers(queue: string): Promise<void> {
  const context = getContext()
  if (context?.tx && context.afterCommit) {
    const queues = announced.get(context.afterCommit) ?? new Set()
    if (queues.has(queue)) return
    announced.set(context.afterCommit, queues.add(queue))
  }
  await afterCommit(() => notify(WAKE_CHANNEL, [queue]).catch((cause) => log.warn('queue.wake_failed', { error: cause })))
}

/** `dispatch` with the idempotency key stored as given: for the framework's own keys, unique across tenants already. */
export async function enqueue<S extends z.ZodType>(job: JobDefinition<S>, payload: z.input<S>, options: DispatchOptions = {}): Promise<Dispatched> {
  const parsed = job.payload.safeParse(payload)
  if (!parsed.success) throw errors.validation(`job ${job.name}`, parsed.error.issues)
  const envelope = options.envelope ?? captureContext()
  const runAt = options.runAt ?? new Date(Date.now() + (options.delay ?? 0) * 1000)
  const rows = await sql<{ id: string }>`
    insert into fellow_jobs (tenant_id, queue, name, payload, envelope, max_attempts, run_at, idempotency_key)
    values (${envelope.tenantId}, ${stored(job.queue ?? 'default')}, ${job.name}, ${jsonText(parsed.data) ?? 'null'}::text::jsonb, ${envelope as unknown as object}, ${job.work === 'once' ? DEFAULTS.maxAttempts : jobNumbers(job).maxAttempts}, ${runAt}, ${options.idempotencyKey ?? null})
    on conflict (name, idempotency_key) where idempotency_key is not null do nothing
    returning id`
  if (!rows[0]) return { id: null, duplicate: true }
  if (runAt.getTime() <= Date.now()) await wakeWorkers(stored(job.queue ?? 'default'))
  return { id: String(rows[0].id), duplicate: false }
}

export interface JobRow {
  id: string
  tenant_id: string | null
  queue: string
  name: string
  payload: unknown
  envelope: ContextEnvelope
  status: 'pending' | 'running' | 'completed' | 'dead' | 'cancelled'
  attempts: number
  max_attempts: number
  run_at: Date
  last_error: string | null
  created_at: Date
  finished_at: Date | null
}

function backoffSeconds(job: RegisteredJob | undefined, attempt: number): number {
  const { backoff, maxBackoff } = jobNumbers(job ?? {})
  const delay = Math.min(maxBackoff, backoff * 2 ** (attempt - 1))
  return Math.round(delay * (0.8 + Math.random() * 0.4))
}

/** Seconds a worker may hold a job before another takes it over: its own timeout and a margin, five minutes at least. */
const LEASE = DEFAULTS.timeout + 30
const leaseOf = (job: RegisteredJob | undefined) => Math.max(LEASE, jobNumbers(job ?? {}).timeout + 30)
function longerLeases(): Record<string, number> {
  return Object.fromEntries([...jobs.values()].map((job) => [job.name, leaseOf(job)] as const).filter(([, seconds]) => seconds > LEASE))
}

/** A job this worker holds. `lost` when it was running and its worker did not finish it. */
type ClaimedJob = JobRow & { locked_by: string; lost: boolean }

/** Why a job whose worker was lost does not run again, or null. */
function interrupted(row: ClaimedJob, job: RegisteredJob): string | null {
  if (!row.lost) return null
  if (job.work === 'once') return 'Its worker stopped before the end, and a job declared `once` does not run again on its own.'
  // Only a lost worker goes past the attempts. One more is for the deploy that stopped the last of them.
  return row.attempts > row.max_attempts + 1 ? `Its worker stopped before the end, and not only once: ${row.attempts - 1} attempts of ${row.max_attempts}. The job may be what stops it.` : null
}

/**
 * Claims ready jobs, and at most `lost` whose worker died, skipping rows other workers hold. The searches are materialized
 * CTEs because each must run once: as `where id in (select ...)`, PostgreSQL runs it again for every row of a table it
 * believes is small, and each run skips the rows already locked and claims others, past the limit. Each queue is searched
 * on its own because then the index gives the oldest first: with `queue = any(...)`, every waiting job is sorted each time.
 */
async function claim(workerId: string, queues: string[], limit: number, lost: 0 | 1): Promise<ClaimedJob[]> {
  return (await getPool()`
    with lost as materialized (
      select id, run_at from fellow_jobs
      where queue = any(${queues}) and status = 'running' and locked_until < now()
      order by run_at limit ${lost}
      for update skip locked
    ), ready as materialized (
      select job.id, job.run_at from unnest(${queues}::text[]) as wanted (queue), lateral (
        select id, run_at from fellow_jobs
        where queue = wanted.queue and status = 'pending' and run_at <= now()
        order by run_at limit ${limit}
        for update skip locked
      ) job
    ), taken as materialized (
      select * from (select id, run_at, true as lost from lost union all select id, run_at, false from ready) found
      order by lost desc, run_at limit ${limit}
    )
    update fellow_jobs set status = 'running', attempts = attempts + 1, locked_by = ${workerId},
      locked_until = now() + make_interval(secs => coalesce((${longerLeases()}::jsonb ->> fellow_jobs.name)::float8, ${LEASE}))
    from taken where fellow_jobs.id = taken.id
    returning fellow_jobs.*, taken.lost`) as ClaimedJob[]
}

/**
 * Writes how a job ended, again and again while this worker holds it: the work is done already, and a database that is
 * away for a while must not make it look undone.
 */
async function insist<T>(row: ClaimedJob, until: number, write: () => Promise<T>): Promise<T> {
  for (let pause = 250; ; pause = Math.min(pause * 2, 5000)) {
    try {
      return await write()
    } catch (cause) {
      // What PostgreSQL refuses for what it says (class 22, data; 42, names and permissions) it refuses again.
      if (/^(22|42)/.test(String((cause as { errno?: unknown }).errno)) || performance.now() + pause > until) throw cause
      log.warn('job.end_not_recorded', { jobId: row.id, job: row.name, error: cause })
      await Bun.sleep(pause)
    }
  }
}

/** `began` is false when what failed came before the handler. `until` is when the worker no longer holds the job. */
async function finish(row: ClaimedJob, error: unknown, began: boolean, until: number): Promise<'completed' | 'retry' | 'dead' | 'skipped'> {
  const definition = jobs.get(row.name)
  if (!error) {
    // Also when another worker has taken the job over meanwhile: it is done.
    await insist(row, until, () => getPool()`update fellow_jobs set status = 'completed', finished_at = now(), locked_by = null, locked_until = null, last_error = null where id = ${row.id}`)
    return 'completed'
  }
  if (error instanceof Later) {
    // One that lost its worker is still that until it runs: it stays with nobody, to be taken over once more.
    await insist(row, until, () => getPool()`
      update fellow_jobs set status = ${row.lost ? 'running' : 'pending'}, attempts = attempts - 1, locked_by = null,
        run_at = now() + make_interval(secs => ${error.seconds}), locked_until = case when ${row.lost} then now() + make_interval(secs => ${error.seconds}) end
      where id = ${row.id} and status = 'running' and locked_by = ${row.locked_by} and attempts = ${row.attempts}`)
    return 'retry'
  }
  // PostgreSQL has no NUL in a text.
  const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replaceAll('\0', '')
  const permanent = error instanceof FellowError && error.status < 500 && error.status !== 409 && error.status !== 429
  const over = permanent || row.attempts >= row.max_attempts || (definition?.work === 'once' && (began || row.lost))
  // A failure counts only for the worker that still holds the job.
  const [held] = await insist(row, until, () => over
    ? getPool()`
      update fellow_jobs set status = 'dead', finished_at = now(), locked_by = null, locked_until = null, last_error = ${message}
      where id = ${row.id} and status = 'running' and locked_by = ${row.locked_by} and attempts = ${row.attempts} returning 1`
    : getPool()`
      update fellow_jobs set status = 'pending', locked_by = null, locked_until = null, last_error = ${message},
        run_at = now() + make_interval(secs => ${backoffSeconds(definition, row.attempts)})
      where id = ${row.id} and status = 'running' and locked_by = ${row.locked_by} and attempts = ${row.attempts} returning 1`)
  if (!held) return 'skipped'
  if (!over) return 'retry'
  // Unexpected failures join the error groups read by `fellow errors` and `fellow diagnose`.
  if (!permanent) await recordError(error, { route: `job:${row.name}`, requestId: row.envelope?.requestId, tenantId: row.tenant_id })
  return 'dead'
}

/** Runs one claimed job in the tenant context of its envelope. */
async function execute(row: ClaimedJob): Promise<'completed' | 'retry' | 'dead' | 'skipped'> {
  const definition = jobs.get(row.name)
  const started = performance.now()
  const envelope = row.envelope?.requestId ? row.envelope : { tenantId: row.tenant_id, subject: null, roles: [], requestId: crypto.randomUUID() }
  let error: unknown = null
  let began = false
  let limit: ReturnType<typeof setTimeout> | undefined
  await withRemoteParent(envelope.traceparent, () =>
    withSpan(`job ${row.name}`, { 'fellow.job.id': String(row.id), 'fellow.job.attempt': row.attempts, 'fellow.tenant': row.tenant_id ?? '' }, async () =>
      runWithEnvelope(envelope, async () => {
        try {
          if (!definition) throw new FellowError('job.unknown', `No job named "${row.name}" is registered in this worker.`, { status: 500 })
          const stopped = interrupted(row, definition)
          if (stopped) throw new FellowError('job.interrupted', stopped, { status: 500 })
          if (definition.module && row.tenant_id && getApp().moduleActivation && !(await isModuleActive(definition.module, row.tenant_id))) {
            throw new FellowError('module.inactive', `Module "${definition.module}" is not active for the tenant.`, { status: 409 })
          }
          const payload = definition.payload.parse(row.payload)
          const timeout = jobNumbers(definition).timeout * 1000
          began = true
          await Promise.race([
            definition.handler(payload, { jobId: String(row.id), attempt: row.attempts, tenantId: row.tenant_id, lost: row.lost }),
            new Promise((_, reject) => {
              limit = setTimeout(() => reject(new FellowError('job.timeout', `Job exceeded ${timeout / 1000}s.`, { status: 504 })), timeout)
              limit.unref?.()
            }),
          ])
        } catch (cause) {
          error = cause
        } finally {
          clearTimeout(limit)
        }
      }),
    SpanKind.CONSUMER),
  )
  const outcome = await finish(row, error, began, started + leaseOf(definition) * 1000)
  if (error instanceof Later) error = null // nothing went wrong
  if (error) log[outcome === 'dead' ? 'error' : 'warn'](outcome === 'skipped' ? 'job.taken_over' : `job.${outcome}`, { jobId: row.id, job: row.name, attempt: row.attempts, tenantId: row.tenant_id, error })
  const jobElapsed = performance.now() - started
  instruments.jobs.add(1, { job: row.name, outcome })
  instruments.jobDuration.record(jobElapsed, { job: row.name })
  recordMetric('jobs', jobElapsed, { error: Boolean(error) })
  return outcome
}

/**
 * Processes ready jobs until none is left (or `max` jobs ran). Deterministic: used by tests and by
 * `fellow work --once`. Delayed jobs are not waited for.
 */
export async function runJobs(options: { queues?: string[]; max?: number; workerId?: string } = {}): Promise<{ processed: number; completed: number; retried: number; dead: number }> {
  const workerId = options.workerId ?? `once:${hostname()}:${process.pid}`
  const queues = (options.queues ?? [...new Set(['default', ...[...jobs.values()].map((job) => job.queue ?? 'default')])]).map(stored)
  const totals = { processed: 0, completed: 0, retried: 0, dead: 0 }
  while (totals.processed < (options.max ?? Infinity)) {
    const batch = await claim(workerId, queues, 1, 1)
    if (batch.length === 0) break
    const outcome = await execute(batch[0]!)
    totals.processed++
    if (outcome === 'completed') totals.completed++
    else if (outcome === 'retry') totals.retried++
    else if (outcome === 'dead') totals.dead++
  }
  return totals
}

export interface Worker {
  id: string
  stop(): Promise<void>
}

/**
 * Starts a long-running worker: runs up to `concurrency` jobs at a time and records a heartbeat (`fellow doctor` warns
 * when jobs wait and no worker is alive). It claims work when a `dispatch` signals it and when a busy slot frees, and
 * polls every `pollMs` for delayed jobs, retries and lost signals.
 * `onTick` runs once per poll interval (the scheduler and the workflow timer use it).
 */
export function startWorker(options: { queues?: string[]; concurrency?: number; pollMs?: number; onTick?: () => Promise<void> } = {}): Worker {
  const id = `${hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`
  const queues = [...new Set(options.queues ?? ['default'])].map(stored)
  const concurrency = options.concurrency ?? 4
  let running = 0
  /** Jobs that lost their worker run one at a time here: if one of them is what stops it, the others are not lost again. */
  let retaking = false
  let stopped = false
  const pollMs = options.pollMs ?? 1000
  // `signaled` keeps a signal that arrives while the loop is claiming, so it is not slept through.
  let signaled = false
  let wake: (() => void) | null = null
  const wakeUp = () => {
    signaled = true
    wake?.()
  }
  const idle = async () => {
    if (signaled || stopped) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs)
      wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
    wake = null
  }
  let signals: Awaited<ReturnType<typeof listen>> | undefined
  let subscribing: Promise<void> | undefined
  // Never awaited by the loop: without signals the worker still polls.
  const subscribe = () =>
    (subscribing ??= Promise.resolve()
      .then(() => listen(WAKE_CHANNEL, (queue) => queues.includes(queue) && wakeUp(), wakeUp))
      .then(async (subscription) => {
        if (stopped) await subscription.unlisten()
        else signals = subscription
      })
      .catch((cause) => log.warn('worker.listen_failed', { error: cause }))
      .finally(() => (subscribing = undefined)))
  const inflight = new Set<Promise<unknown>>()
  let waiting = false
  const waitsForMigrate = () => {
    if (!waiting) log.info('worker.waits_for_migrate', { hint: 'The tables of this version are not there yet: `fellow migrate` creates them.' })
    waiting = true
  }
  const heartbeat = () =>
    getPool()`
      insert into fellow_workers (id, host, queues, watched_at) values (${id}, ${hostname()}, ${queues}, (select max(watched_at) from fellow_workers))
      on conflict (id) do update set heartbeat_at = now()`.catch((cause) => (beforeMigrate(cause) ? waitsForMigrate() : log.warn('worker.heartbeat_failed', { error: cause })))
  const loop = async () => {
    await heartbeat()
    // The rows of workers that ended: this one has just given a newer sign of life.
    await getPool()`delete from fellow_workers where stopped_at is not null or heartbeat_at < now() - interval '1 hour'`.catch(() => undefined)
    void subscribe()
    let lastBeat = Date.now()
    let lastTick = 0
    while (!stopped) {
      try {
        if (Date.now() - lastBeat > 15_000) {
          await heartbeat()
          if (!signals) void subscribe()
          lastBeat = Date.now()
        }
        if (options.onTick && Date.now() - lastTick >= pollMs) {
          lastTick = Date.now()
          await options.onTick()
        }
        signaled = false
        const free = concurrency - running
        const batch = free > 0 ? await claim(id, queues, free, retaking ? 0 : 1) : []
        for (const row of batch) {
          running++
          if (row.lost) retaking = true
          const task = execute(row)
            .catch((cause) => log.error('worker.job_failed', { jobId: row.id, job: row.name, error: cause }))
            .finally(() => {
              if (row.lost) retaking = false
              // At capacity the loop sleeps with jobs possibly waiting: a free slot must wake it.
              if (running-- >= concurrency || row.lost) wakeUp()
              inflight.delete(task)
            })
          inflight.add(task)
        }
        if (batch.length === 0 || running >= concurrency) await idle()
      } catch (cause) {
        log.error('worker.loop_failed', { error: cause })
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    }
  }
  const done = loop()
  log.info('worker.started', { worker: id, queues, concurrency })
  return {
    id,
    async stop() {
      stopped = true
      wake?.()
      await done
      await signals?.unlisten().catch(() => undefined)
      await Promise.allSettled(inflight)
      await getPool()`update fellow_workers set heartbeat_at = now(), stopped_at = now() where id = ${id}`.catch(() => undefined)
      log.info('worker.stopped', { worker: id })
    },
  }
}

/** The sign of life of `fellow work --once`, which is gone before anybody looks: one row, of a worker that stopped. */
export async function workedOnce(queues: string[]): Promise<void> {
  await getPool()`
    insert into fellow_workers (id, host, queues, stopped_at) values ('once', ${hostname()}, ${queues.map(stored)}, now())
    on conflict (id) do update set host = excluded.host, queues = excluded.queues, heartbeat_at = now(), stopped_at = now()`.catch((cause) => log.warn('worker.heartbeat_failed', { error: cause }))
}

export async function listJobs(filter: { status?: JobRow['status']; name?: string; tenantId?: string; limit?: number } = {}): Promise<JobRow[]> {
  const rows = (await getPool()`
    select * from fellow_jobs
    where (${filter.status ?? null}::text is null or status = ${filter.status ?? null})
      and (${filter.name ?? null}::text is null or name = ${filter.name ?? null})
      and (${filter.tenantId ?? null}::uuid is null or tenant_id = ${filter.tenantId ?? null}::uuid)
    order by id desc limit ${Math.min(filter.limit ?? 50, 1000)}`) as JobRow[]
  return rows.map((row) => ({ ...row, queue: unscoped(row.queue) }))
}

/** Puts a dead (or cancelled) job back in the queue with a fresh attempt budget. */
export async function retryJob(id: string): Promise<boolean> {
  const rows = await getPool()`update fellow_jobs set status = 'pending', attempts = 0, run_at = now(), finished_at = null, last_error = null where id = ${id} and status in ('dead', 'cancelled') returning id`
  return rows.length > 0
}

export async function cancelJob(id: string): Promise<boolean> {
  const rows = await getPool()`update fellow_jobs set status = 'cancelled', finished_at = now() where id = ${id} and status = 'pending' returning id`
  return rows.length > 0
}

export interface QueueStats {
  queue: string
  pending: number
  ready: number
  running: number
  dead: number
  oldestReadySeconds: number | null
}

export async function queueStats(): Promise<{ queues: QueueStats[]; workers: { id: string; host: string; queues: string[]; heartbeat_at: Date }[] }> {
  const queues = (await getPool()`
    select queue,
      count(*) filter (where status = 'pending')::int as pending,
      count(*) filter (where status = 'pending' and run_at <= now())::int as ready,
      count(*) filter (where status = 'running')::int as running,
      count(*) filter (where status = 'dead')::int as dead,
      extract(epoch from now() - min(run_at) filter (where status = 'pending' and run_at <= now()))::int as "oldestReadySeconds"
    from fellow_jobs group by queue order by queue`) as QueueStats[]
  const workers = (await getPool()`select id, host, queues, heartbeat_at from fellow_workers where heartbeat_at > now() - interval '60 seconds' and stopped_at is null order by id`) as never
  return { queues: queues.map((entry) => ({ ...entry, queue: unscoped(entry.queue) })), workers }
}

/** Queues with a job that has been ready for longer than `ms`. It is asked every minute: it reads the pending jobs only. */
export async function waitingQueues(ms: number): Promise<{ queue: string; ready: number; waitingMs: number }[]> {
  const rows = (await getPool()`
    select queue, count(*)::int as ready, (extract(epoch from now() - min(run_at)) * 1000)::float8 as "waitingMs"
    from fellow_jobs where status = 'pending' and run_at <= now() and starts_with(queue, ${scope})
    group by queue having min(run_at) < now() - make_interval(secs => ${ms / 1000}) order by queue`) as { queue: string; ready: number; waitingMs: number }[]
  return rows.map((row) => ({ ...row, queue: unscoped(row.queue) }))
}

/** Deletes completed and cancelled jobs older than `days` (dead jobs are kept for inspection). */
export async function pruneJobs(days: number): Promise<number> {
  const rows = await getPool()`delete from fellow_jobs where status in ('completed', 'cancelled') and finished_at < now() - make_interval(days => ${days}) returning 1`
  return rows.length
}

// ── Transactional outbox for durable event consumers ──────────────────────────────────────────


const deliverEvent = defineJob({
  name: 'fellow.event.deliver',
  payload: zod.object({ eventId: zod.string(), consumer: zod.string() }),
  maxAttempts: 8,
  async handler({ eventId, consumer }) {
    const registration = durableConsumer(consumer)
    if (!registration) throw new FellowError('event.consumer_unknown', `No durable consumer "${consumer}" is registered in this worker.`, { status: 500 })
    const [event] = (await getPool()`select payload from fellow_events where id = ${eventId}`) as { payload: unknown }[]
    if (!event) return // pruned by retention
    const tenantId = captureContext().tenantId
    if (registration.module && tenantId && getApp().moduleActivation && !(await isModuleActive(registration.module, tenantId))) return
    await registration.subscriber(event.payload)
  },
})

setOutboxWriter(async (event, consumers) => {
  const envelope = captureContext()
  await sql`insert into fellow_events (id, tenant_id, name, version, payload, request_id) values (${event.id}, ${envelope.tenantId}, ${event.name}, ${event.version}, ${jsonText(event.payload) ?? 'null'}::text::jsonb, ${envelope.requestId})`
  for (const consumer of consumers) await enqueue(deliverEvent, { eventId: event.id, consumer }, { idempotencyKey: `${event.id}:${consumer}`, envelope })
  instruments.events.add(1, { event: event.name })
})

/** Event log of the current tenant (durable events), newest first. */
export async function listEvents(filter: { name?: string; limit?: number } = {}): Promise<{ id: string; name: string; version: number; payload: unknown; request_id: string | null; created_at: Date }[]> {
  const tenantId = captureContext().tenantId
  return (await getPool()`
    select id, name, version, payload, request_id, created_at from fellow_events
    where tenant_id is not distinct from ${tenantId} and (${filter.name ?? null}::text is null or name = ${filter.name ?? null})
    order by created_at desc limit ${Math.min(filter.limit ?? 50, 500)}`) as never
}

/**
 * Runs `fn` once per key (per tenant), for idempotent consumers and jobs: a repeated delivery returns
 * without running it again. Key and `fn` share one transaction: if `fn` fails, the key is not kept.
 * Side effects outside the database (e-mail, HTTP) can still repeat if the process dies mid-way.
 */
export async function once(key: string, fn: () => Promise<void>, options: { ttlDays?: number } = {}): Promise<boolean> {
  const scope = `once:${captureContext().tenantId ?? 'global'}`
  return transaction(async () => {
    const inserted = await sql`
      insert into fellow_idempotency (scope, key, request_hash, status, expires_at) values (${scope}, ${key}, '', 'done', now() + make_interval(days => ${options.ttlDays ?? 30}))
      on conflict (scope, key) do nothing returning 1`
    if (inserted.length === 0) return false
    await fn()
    return true
  })
}

/** Deletes outbox events older than `days` whose deliveries all finished. */
export async function pruneEvents(days: number): Promise<number> {
  const rows = await getPool()`
    delete from fellow_events e where e.created_at < now() - make_interval(days => ${days})
      and not exists (select 1 from fellow_jobs j where j.name = 'fellow.event.deliver' and j.status in ('pending', 'running', 'dead') and j.payload->>'eventId' = e.id::text)
    returning 1`
  return rows.length
}
