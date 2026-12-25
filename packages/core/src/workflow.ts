import { z } from 'zod'
import { audit } from './audit'
import { captureContext, getContext, type ContextEnvelope } from './context'
import { getPool } from './db'
import { FellowError, errors } from './errors'
import { log } from './logger'
import { Later, defineJob, dispatch, tenantKey, type JobContext } from './queue'
import { withSpan } from './telemetry'

/** Durations: seconds, or `30s`, `15m`, `2h`, `3d`. */
export type Duration = number | `${number}${'s' | 'm' | 'h' | 'd'}`

export function durationSeconds(duration: Duration): number {
  if (typeof duration === 'number') return duration
  const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(duration)
  if (!match) throw new FellowError('workflow.invalid_duration', `Invalid duration "${duration}".`)
  return Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2] as 's' | 'm' | 'h' | 'd']
}

export interface WorkflowContext {
  workflowId: string
  tenantId: string | null
  /**
   * Runs `fn` once and records its result. On resume (after a restart, deploy, sleep or signal) the
   * recorded result is returned without running it again. Step names must be unique in a run.
   * `compensate` undoes the step if the workflow later fails or is cancelled (in reverse order).
   */
  step<T>(name: string, fn: () => Promise<T> | T, options?: { compensate?: (output: T) => Promise<void> | void }): Promise<T>
  /** Suspends the workflow for a duration; no process waits meanwhile. */
  sleep(name: string, duration: Duration): Promise<void>
  /**
   * Suspends until `signalWorkflow(id, name, payload)` (a human approval, a callback). Returns the
   * payload, or null when `timeout` passes first.
   */
  waitForSignal<T = unknown>(name: string, options?: { timeout?: Duration }): Promise<T | null>
}

export interface WorkflowDefinition<I extends z.ZodType = z.ZodType, O = unknown> {
  /** `<module>.<process>`, e.g. `records.document.routing`. */
  name: string
  /**
   * Definition version. Running instances keep the version they started with: keep the old
   * definition registered (another `defineWorkflow` with the same name) until they finish.
   */
  version: number
  input: I
  /** Maximum lifetime; past it the workflow fails and compensates. */
  timeout?: Duration
  /** Attempts for a failing step before the workflow fails. Default: 5. */
  maxAttempts?: number
  run: (context: WorkflowContext, input: z.output<I>) => Promise<O>
}

export type WorkflowStatus = 'running' | 'sleeping' | 'waiting' | 'completed' | 'failed' | 'cancelled'

export interface WorkflowRow {
  id: string
  tenant_id: string | null
  name: string
  version: number
  status: WorkflowStatus
  input: unknown
  output: unknown
  error: string | null
  envelope: ContextEnvelope
  waiting_for: string | null
  wake_at: Date | null
  deadline: Date | null
  cancel_requested: boolean
  created_at: Date
  updated_at: Date
}

export interface StepRow {
  workflow_id: string
  step: string
  kind: 'step' | 'sleep' | 'signal' | 'compensation'
  status: 'completed' | 'waiting' | 'failed'
  output: unknown
  error: string | null
  wake_at: Date | null
  started_at: Date
  finished_at: Date | null
}

const definitions = new Map<string, WorkflowDefinition>()
const key = (name: string, version: number) => `${name}@${version}`

export function defineWorkflow<I extends z.ZodType, O>(definition: WorkflowDefinition<I, O>): WorkflowDefinition<I, O> {
  definitions.set(key(definition.name, definition.version), definition as unknown as WorkflowDefinition)
  return definition
}

class Suspend {
  constructor(readonly status: 'sleeping' | 'waiting', readonly wakeAt: Date | null, readonly waitingFor: string | null) {}
}
/** Nothing new runs in a workflow that goes no further: it only learns what there is to undo. */
class Over {}
/** Another run took the workflow over, because this one gave no sign of life in time: it writes nothing more. */
class Lost {}

/**
 * @internal In seconds: how long a run holds its workflow after a sign of life, how often it gives one, how long it waits
 * for a branch between two steps before it stops, and for the branches on their way to what is to be undone.
 */
export const holding = { lease: 300, pulse: 60, turn: 0.1, replay: 10 }

const json = (value: unknown) => (value === undefined ? null : JSON.parse(JSON.stringify(value)))

const RUN_ATTEMPTS = 25
const runJob = defineJob({
  name: 'fellow.workflow.run',
  payload: z.object({ workflowId: z.uuid() }),
  maxAttempts: RUN_ATTEMPTS,
  backoff: 2,
  maxBackoff: 300,
  handler: ({ workflowId }, job) => advance(workflowId, job),
})

async function schedule(workflow: { id: string; envelope: ContextEnvelope }, runAt?: Date): Promise<void> {
  await dispatch(runJob, { workflowId: workflow.id }, { runAt, envelope: workflow.envelope })
}

/** Starts a workflow in the tenant of the current context. With `idempotencyKey`, a repeated start in the same tenant returns the first instance. */
export async function startWorkflow<I extends z.ZodType>(definition: WorkflowDefinition<I>, input: z.input<I>, options: { idempotencyKey?: string; startAt?: Date } = {}): Promise<{ id: string; duplicate: boolean }> {
  const parsed = definition.input.safeParse(input)
  if (!parsed.success) throw errors.validation(`workflow ${definition.name}`, parsed.error.issues)
  const envelope = captureContext()
  const id = crypto.randomUUID()
  const deadline = definition.timeout ? new Date(Date.now() + durationSeconds(definition.timeout) * 1000) : null
  const key = options.idempotencyKey == null ? null : tenantKey(envelope.tenantId, options.idempotencyKey)
  if (key !== null && envelope.tenantId) {
    // Before 1.0.0-alpha.43 keys were stored as given: an instance this tenant started then is still the first one.
    const [earlier] = (await getPool()`
      select id from fellow_workflows
      where name = ${definition.name} and idempotency_key = ${options.idempotencyKey!} and tenant_id = ${envelope.tenantId}`) as { id: string }[]
    if (earlier) return { id: earlier.id, duplicate: true }
  }
  const rows = (await getPool()`
    insert into fellow_workflows (id, tenant_id, name, version, status, input, envelope, deadline, idempotency_key)
    values (${id}, ${envelope.tenantId}, ${definition.name}, ${definition.version}, 'running', ${json(parsed.data)}, ${envelope as unknown as object}, ${deadline}, ${key})
    on conflict (name, idempotency_key) where idempotency_key is not null do nothing
    returning id`) as { id: string }[]
  if (rows.length === 0) {
    const [existing] = (await getPool()`select id from fellow_workflows where name = ${definition.name} and idempotency_key = ${key!}`) as { id: string }[]
    return { id: existing!.id, duplicate: true }
  }
  await schedule({ id, envelope }, options.startAt)
  if (envelope.tenantId) await audit('workflow.started', { resource: { type: 'workflow', id }, data: { name: definition.name, version: definition.version } })
  return { id, duplicate: false }
}

async function load(id: string): Promise<WorkflowRow> {
  const [row] = (await getPool()`select * from fellow_workflows where id = ${id}`) as WorkflowRow[]
  if (!row) throw new FellowError('workflow.not_found', 'Workflow not found.', { status: 404 })
  const tenant = getContext()?.tenantId ?? getContext()?.identity?.tenantId
  // Inside a tenant context, other tenants' workflows do not exist.
  if (tenant && row.tenant_id !== tenant) throw new FellowError('workflow.not_found', 'Workflow not found.', { status: 404 })
  return row
}

/**
 * Delivers a signal. If the workflow is waiting for it, it resumes; if it has not reached the wait yet,
 * the signal is kept and the wait returns at once. A second signal with the same name is ignored.
 */
export async function signalWorkflow(id: string, name: string, payload: unknown = null): Promise<{ delivered: boolean }> {
  const workflow = await load(id)
  if (['completed', 'failed', 'cancelled'].includes(workflow.status)) throw new FellowError('workflow.finished', `Workflow is ${workflow.status}.`, { status: 409 })
  const updated = await getPool()`
    update fellow_workflow_steps set status = 'completed', output = ${json({ value: payload })}, finished_at = now()
    where workflow_id = ${id} and step = ${name} and kind = 'signal' and status = 'waiting' returning 1`
  if (updated.length === 0) {
    const inserted = await getPool()`
      insert into fellow_workflow_steps (workflow_id, step, kind, status, output, finished_at) values (${id}, ${name}, 'signal', 'completed', ${json({ value: payload })}, now())
      on conflict (workflow_id, step) do nothing returning 1`
    if (inserted.length === 0) return { delivered: false }
  }
  if (workflow.tenant_id) await audit('workflow.signaled', { tenantId: workflow.tenant_id, resource: { type: 'workflow', id }, data: { signal: name } })
  // Always schedule: a run in progress may be about to suspend on this signal (a busy run retries).
  await schedule(workflow)
  return { delivered: true }
}

/** Requests cancellation: completed steps are compensated (in reverse order) and the workflow ends as cancelled. */
export async function cancelWorkflow(id: string): Promise<void> {
  const workflow = await load(id)
  if (['completed', 'failed', 'cancelled'].includes(workflow.status)) throw new FellowError('workflow.finished', `Workflow is ${workflow.status}.`, { status: 409 })
  // With an error beside it, what it says is that the workflow failed and is being undone.
  await getPool()`update fellow_workflows set cancel_requested = true, error = case when cancel_requested then error end, updated_at = now() where id = ${id}`
  await schedule(workflow)
}

interface Compensation {
  name: string
  output: unknown
  fn: (output: unknown) => Promise<void> | void
}

/** Runs in reverse order what undoes each step. `hold` fails when another run has the workflow. */
async function compensate(workflow: WorkflowRow, compensations: Compensation[], hold: () => Promise<void>): Promise<void> {
  for (const entry of [...compensations].reverse()) {
    const name = `compensate:${entry.name}`
    const [done] = (await getPool()`select 1 from fellow_workflow_steps where workflow_id = ${workflow.id} and step = ${name} and status = 'completed'`) as unknown[]
    if (done) continue
    await hold()
    await withSpan(`workflow.compensate ${entry.name}`, { 'fellow.workflow.id': workflow.id }, async () => entry.fn(entry.output))
    await hold()
    await getPool()`
      insert into fellow_workflow_steps (workflow_id, step, kind, status, finished_at) values (${workflow.id}, ${name}, 'compensation', 'completed', now())
      on conflict (workflow_id, step) do update set status = 'completed', finished_at = now()`
  }
}

async function end(workflow: WorkflowRow, status: 'completed' | 'failed' | 'cancelled', fields: { output?: unknown; error?: string }): Promise<void> {
  await getPool()`
    update fellow_workflows set status = ${status}, output = ${json(fields.output ?? null)}, error = ${fields.error ?? null},
      waiting_for = null, wake_at = null, locked_until = null, updated_at = now() where id = ${workflow.id}`
  if (workflow.tenant_id) await audit(`workflow.${status}`, { tenantId: workflow.tenant_id, resource: { type: 'workflow', id: workflow.id }, outcome: status === 'completed' ? 'success' : 'failure', data: { name: workflow.name, ...(fields.error && { error: fields.error }) } })
}

const messageOf = (cause: unknown) => (cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause))

/**
 * One execution of a workflow, replaying recorded steps. Runs inside the job (and its tenant context). It holds the
 * workflow while it lives, and gives a sign of it every minute, so a step may take hours: another run takes over only
 * from a process that is gone. It leaves when nothing it started is running.
 */
async function advance(id: string, job: JobContext): Promise<void> {
  // Whole milliseconds, which is what a `Date` has: the time is compared with the one read here.
  const leased = (await getPool()`
    update fellow_workflows set locked_until = date_trunc('milliseconds', now()) + make_interval(secs => ${holding.lease}),
      status = case when status in ('sleeping', 'waiting') then 'running' else status end, updated_at = now()
    where id = ${id} and status not in ('completed', 'failed', 'cancelled') and (locked_until is null or locked_until < now())
    returning *, now() as clock`) as (WorkflowRow & { locked_until: Date; clock: Date })[]
  const workflow = leased[0]
  if (!workflow) {
    const [current] = (await getPool()`select status, extract(epoch from now() - updated_at)::float8 as seconds from fellow_workflows where id = ${id}`) as { status: string; seconds: number }[]
    // Asked again soon at first, as most steps are quick, and at most once a minute while a long one runs.
    if (current && !['completed', 'failed', 'cancelled'].includes(current.status)) throw new Later(Math.min(60, Math.max(1, current.seconds / 4)))
    return
  }
  const definition = definitions.get(key(workflow.name, workflow.version))
  if (!definition) {
    await end(workflow, 'failed', { error: `workflow.version_missing: ${workflow.name}@${workflow.version} is not registered in this release.` })
    return
  }
  const steps = new Map(((await getPool()`select * from fellow_workflow_steps where workflow_id = ${id}`) as StepRow[]).map((row) => [row.step, row]))
  const used = new Set<string>()
  const compensations: Compensation[] = []
  const attempts = Math.min(definition.maxAttempts ?? 5, RUN_ATTEMPTS - 1)
  /** The clock of the database, which is also the one that decides when its job is due. */
  const now = new Date(workflow.clock)
  const began = performance.now()
  const deadline = workflow.deadline && new Date(workflow.deadline)
  const late = () => deadline !== null && deadline.getTime() - now.getTime() <= performance.now() - began
  /** Why it goes no further, if that was known when it began. */
  const over: { status: 'cancelled' | 'failed'; error?: string } | null = workflow.cancel_requested
    ? workflow.error === null ? { status: 'cancelled' } : { status: 'failed', error: workflow.error }
    : late() ? { status: 'failed', error: 'FellowError: Workflow exceeded its timeout.' } : null

  let lease = workflow.locked_until
  let lost = false
  let cancelled = false
  let last: Promise<unknown> = Promise.resolve()
  /** A sign of life, one at a time. Nobody else takes the workflow in the next minutes: what is written after it is safe. */
  const hold = (): Promise<void> => {
    const mine = last.catch(() => undefined).then(async () => {
      const [row] = (await getPool()`
        update fellow_workflows set locked_until = date_trunc('milliseconds', now()) + make_interval(secs => ${holding.lease})
        where id = ${id} and locked_until = ${lease} returning locked_until, cancel_requested`) as { locked_until: Date; cancel_requested: boolean }[]
      lost ||= !row
      if (!row) throw new Lost()
      lease = row.locked_until
      cancelled = row.cancel_requested
    })
    last = mine
    return mine
  }
  const pulse = setInterval(() => void hold().catch(() => undefined), holding.pulse * 1000)
  /** The last sign of life: after it comes only how the run ended. */
  const leave = async () => {
    clearInterval(pulse)
    await hold()
    left = true
  }
  const release = async (fields: { failed?: string; undo?: true } = {}) => {
    await leave()
    await getPool()`
      update fellow_workflows set locked_until = null, error = case when cancel_requested then error else coalesce(${fields.failed ?? null}, error) end,
        cancel_requested = cancel_requested or ${fields.undo ?? false}, updated_at = now() where id = ${id}`
  }

  /** The steps in progress, of every branch (`Promise.all`). */
  const running = new Set<Promise<unknown>>()
  const suspensions: Suspend[] = []
  /** Nothing new begins, and then nothing more is written. */
  let leaving = false
  let left = false
  /** It was found on the way that it goes no further. */
  let stopped = false
  const claimName = (name: string) => {
    if (used.has(name)) throw new FellowError('workflow.step_name_reused', `Step name "${name}" is used twice in ${workflow.name}.`, { status: 500 })
    used.add(name)
  }
  /** Before anything new. A cancellation, or the timeout, may come while the steps before it run. */
  const goOn = async () => {
    if (leaving) await new Promise(() => {}) // a branch that nobody waits for any more stays where it is
    if (lost) throw new Lost()
    stopped ||= !over && (cancelled || late())
    if (over || stopped) throw new Over()
  }
  const suspend = (...suspension: ConstructorParameters<typeof Suspend>): never => {
    suspensions.push(new Suspend(...suspension))
    throw suspensions.at(-1)
  }

  const context: WorkflowContext = {
    workflowId: id,
    tenantId: workflow.tenant_id,
    async step(name, fn, options = {}) {
      claimName(name)
      const recorded = steps.get(name)
      if (recorded?.status === 'completed') {
        if (options.compensate) compensations.push({ name, output: recorded.output, fn: options.compensate as never })
        return recorded.output as never
      }
      await goOn()
      const work = async () => {
        const output = json(await withSpan(`workflow.step ${name}`, { 'fellow.workflow.id': id, 'fellow.workflow.name': workflow.name }, async () => fn()))
        if (left) return output // it lost a race, and the workflow went on without it
        await hold()
        await getPool()`
          insert into fellow_workflow_steps (workflow_id, step, kind, status, output, finished_at) values (${id}, ${name}, 'step', 'completed', ${output}, now())
          on conflict (workflow_id, step) do update set status = 'completed', output = excluded.output, error = null, finished_at = now()`
        if (options.compensate) compensations.push({ name, output, fn: options.compensate as never })
        return output
      }
      const mine = work().finally(() => running.delete(mine))
      running.add(mine)
      return mine
    },
    async sleep(name, duration) {
      claimName(name)
      const recorded = steps.get(name)
      if (recorded?.status === 'completed') return
      await goOn()
      if (recorded?.status === 'waiting' && recorded.wake_at && new Date(recorded.wake_at) <= now) {
        await hold()
        await getPool()`update fellow_workflow_steps set status = 'completed', finished_at = now() where workflow_id = ${id} and step = ${name}`
        return
      }
      const wakeAt = recorded?.wake_at ? new Date(recorded.wake_at) : new Date(now.getTime() + durationSeconds(duration) * 1000)
      if (!recorded) await getPool()`insert into fellow_workflow_steps (workflow_id, step, kind, status, wake_at) values (${id}, ${name}, 'sleep', 'waiting', ${wakeAt}) on conflict do nothing`
      suspend('sleeping', wakeAt, null)
    },
    async waitForSignal(name, options = {}) {
      claimName(name)
      const recorded = steps.get(name)
      if (recorded?.status === 'completed') return ((recorded.output as { value?: unknown } | null)?.value ?? null) as never
      await goOn()
      if (recorded?.status === 'waiting' && recorded.wake_at && new Date(recorded.wake_at) <= now) {
        await hold()
        await getPool()`update fellow_workflow_steps set status = 'completed', output = ${json({ value: null, timedOut: true })}, finished_at = now() where workflow_id = ${id} and step = ${name} and status = 'waiting'`
        return null
      }
      const wakeAt = recorded?.wake_at ? new Date(recorded.wake_at) : options.timeout ? new Date(now.getTime() + durationSeconds(options.timeout) * 1000) : null
      if (!recorded) await getPool()`insert into fellow_workflow_steps (workflow_id, step, kind, status, wake_at) values (${id}, ${name}, 'signal', 'waiting', ${wakeAt}) on conflict do nothing`
      return suspend('waiting', wakeAt, name)
    },
  }

  const run = () => withSpan(`workflow ${workflow.name}`, { 'fellow.workflow.id': id, 'fellow.workflow.version': workflow.version }, () => definition.run(context, definition.input.parse(workflow.input)))
  /** Undoes what was done, last first, and ends. `cause` is what stopped the replay. */
  const undo = async (reason: { status: 'cancelled' | 'failed'; error?: string }, cause: unknown, failure?: string): Promise<void> => {
    const behind = () => [...steps.values()].filter((row) => row.kind === 'step' && row.status === 'completed' && !used.has(row.step)).map((row) => row.step)
    // It stops at the first step still to run, when another branch may be on its way to one that ran. What an error leaves
    // out is not lost, as it is tried again: that one waits less.
    for (const until = performance.now() + holding.replay * (cause instanceof Over ? 1000 : 100); !failure && behind().length > 0 && performance.now() < until; ) await Bun.sleep(10)
    const missed = failure ? [] : behind()
    if (!failure) {
      // An error of the code around the steps matters only if there are some it did not get to.
      if (missed.length > 0 && !(cause instanceof Over)) throw cause
      await compensate(workflow, compensations, hold)
    }
    const error = [reason.error, missed.length > 0 && `not undone, as the code did not get to them again: ${missed.join(', ')}`, failure && `compensation failed: ${failure}`].filter(Boolean).join('; ') || undefined
    if (over && error) log.error('workflow.failed', { workflowId: id, workflow: workflow.name, error })
    await leave()
    await end(workflow, failure ? 'failed' : reason.status, { error })
  }

  try {
    if (over) {
      try {
        // One attempt past the last: undoing is what stops the worker.
        if (job.attempt > RUN_ATTEMPTS) return await undo(over, null, 'its worker stopped before the end')
        await undo(over, await run().then(() => new Over(), (cause: unknown) => cause))
      } catch (cause) {
        if (cause instanceof Lost) throw cause
        if (job.attempt >= RUN_ATTEMPTS) return await undo(over, null, cause instanceof Error ? cause.message : String(cause))
        await release()
        throw cause // tried again; what is undone is recorded
      }
      return
    }
    // The last attempt of the job runs nothing: it ends a workflow whose worker always stopped after the time of the job,
    // when the job was not lost with it.
    if ((job.lost && job.attempt > attempts + 1) || job.attempt >= RUN_ATTEMPTS) {
      await release({ failed: `FellowError: Its worker stopped before the end, and not only once: ${job.attempt - 1} attempts of ${attempts}. A step may be what stops it.`, undo: true })
      return await schedule(workflow) // undoing has a job of its own, with its own attempts
    }
    const { output, cause } = await run().then((output) => ({ output, cause: null as unknown }), (cause: unknown) => ({ output: null, cause: cause ?? new Error('It failed without an error.') }))
    if (!cause && !stopped) {
      await hold()
      if (!cancelled) {
        leaving = true // a branch that lost a race may still be running
        await leave()
        return await end(workflow, 'completed', { output })
      }
    }
    // While one branch waits, the others go on. When one failed, they begin nothing new.
    if (cause instanceof Suspend) {
      for (let quiet = performance.now(); performance.now() - quiet < holding.turn * 1000; await Bun.sleep(10)) {
        if (running.size === 0) continue
        await Promise.allSettled(running)
        quiet = performance.now()
      }
    }
    leaving = true
    await Promise.allSettled(running)
    await hold()
    if (stopped || cancelled) {
      await release()
      return await schedule(workflow) // it begins again, knowing that it goes no further
    }
    if (cause instanceof Suspend) {
      const wakes = [deadline, ...suspensions.map(({ wakeAt }) => wakeAt)].filter((date) => date !== null)
      const wakeAt = wakes.length > 0 ? new Date(Math.min(...wakes.map((date) => date.getTime()))) : null
      await leave()
      await getPool()`
        update fellow_workflows set status = ${cause.status}, wake_at = ${wakeAt}, waiting_for = ${cause.waitingFor}, locked_until = null, updated_at = now() where id = ${id}`
      if (wakeAt) await schedule(workflow, wakeAt)
      return
    }
    const message = messageOf(cause)
    if (job.attempt < attempts) {
      await release({ failed: message })
      throw cause // the job retries with backoff; completed steps are replayed
    }
    log.error('workflow.failed', { workflowId: id, workflow: workflow.name, error: cause })
    try {
      await undo({ status: 'failed', error: message }, cause)
    } catch (failure) {
      if (failure instanceof Lost) throw failure
      log.warn('workflow.compensation_failed', { workflowId: id, error: failure })
      await release({ failed: message, undo: true })
      await schedule(workflow, new Date(Date.now() + 2000)) // the attempts of this job were for the work: undoing has its own
    }
  } catch (cause) {
    if (!(cause instanceof Lost)) throw cause
    log.warn('workflow.taken_over', { workflowId: id, workflow: workflow.name })
    throw new Later(1)
  } finally {
    clearInterval(pulse)
  }
}

export async function getWorkflow(id: string): Promise<WorkflowRow & { steps: StepRow[] }> {
  const workflow = await load(id)
  const steps = (await getPool()`select * from fellow_workflow_steps where workflow_id = ${id} order by started_at, step`) as StepRow[]
  return { ...workflow, steps }
}

export async function listWorkflows(filter: { status?: WorkflowStatus; name?: string; tenantId?: string; limit?: number } = {}): Promise<WorkflowRow[]> {
  const tenant = filter.tenantId ?? getContext()?.tenantId ?? getContext()?.identity?.tenantId ?? null
  return (await getPool()`
    select * from fellow_workflows
    where (${tenant}::uuid is null or tenant_id = ${tenant}::uuid)
      and (${filter.status ?? null}::text is null or status = ${filter.status ?? null})
      and (${filter.name ?? null}::text is null or name = ${filter.name ?? null})
    order by created_at desc limit ${Math.min(filter.limit ?? 50, 500)}`) as WorkflowRow[]
}

/** Workflows waiting past their wake-up time with no job to resume them (e.g. a lost job): rescheduled by the worker tick. */
export async function resumeOverdueWorkflows(): Promise<number> {
  const overdue = (await getPool()`
    select w.id, w.envelope from fellow_workflows w
    where w.status in ('sleeping', 'waiting') and w.wake_at < now() - interval '1 minute'
      and not exists (select 1 from fellow_jobs j where j.name = 'fellow.workflow.run' and j.status in ('pending', 'running') and j.payload->>'workflowId' = w.id::text)
    limit 100`) as { id: string; envelope: ContextEnvelope }[]
  for (const workflow of overdue) await schedule(workflow)
  return overdue.length
}

/** Deletes completed and cancelled workflows (with their steps) finished more than `days` ago. Failed ones are kept for inspection. */
export async function pruneWorkflows(days: number): Promise<number> {
  const rows = await getPool()`delete from fellow_workflows where status in ('completed', 'cancelled') and updated_at < now() - make_interval(days => ${days}) returning 1`
  return rows.length
}
