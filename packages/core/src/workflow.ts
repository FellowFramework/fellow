import { z } from 'zod'
import { audit } from './audit'
import { captureContext, getContext, type ContextEnvelope } from './context'
import { getPool, jsonText, type Executor } from './db'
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
  readonly status: 'sleeping' | 'waiting'
  readonly wakeAt: Date | null
  readonly waitingFor: string | null
  constructor(status: 'sleeping' | 'waiting', wakeAt: Date | null, waitingFor: string | null) {
    this.status = status
    this.wakeAt = wakeAt
    this.waitingFor = waitingFor
  }
}
/**
 * Nothing new runs in a workflow that goes no further: it only learns what there is to undo. Bun prints the message when
 * nobody waits for the branch that gets it.
 */
class Over extends Error {
  constructor() {
    super('This run of the workflow begins nothing more. When Bun prints this, nobody waits for the branch that got it: `await` it, or put it in `Promise.all`.')
  }
}
/** Another run took the workflow over, because this one gave no sign of life in time: it writes nothing more. */
class Lost {}

/**
 * @internal In seconds: how long a run holds its workflow after a sign of life, how often it gives one, how long it waits
 * for a branch between two steps when another one waits (it comes back for one that takes longer), and for the branches on
 * their way to what is to be undone.
 */
export const holding = { lease: 300, pulse: 60, turn: 0.002, replay: 10 }

/** As it comes back from the database. */
const json = (value: unknown) => JSON.parse(jsonText(value) ?? 'null')

const RUN_ATTEMPTS = 25
const runJob = defineJob({
  name: 'fellow.workflow.run',
  payload: z.object({ workflowId: z.uuid(), turn: z.number().optional() }),
  maxAttempts: RUN_ATTEMPTS,
  backoff: 2,
  maxBackoff: 300,
  handler: ({ workflowId, turn }, job) => advance(workflowId, job, turn),
})

/**
 * What starts, signals or cancels a workflow is saved by the transaction it is in, as the job that runs it is: with the two
 * apart, a transaction that was undone left a workflow that nobody would run, and a second start with its key found it.
 */
const here = (): Executor => (getContext()?.tx as Executor | undefined) ?? getPool()

async function schedule(workflow: { id: string; envelope: ContextEnvelope }, runAt?: Date, turn?: number): Promise<void> {
  await dispatch(runJob, { workflowId: workflow.id, turn }, { runAt, envelope: workflow.envelope })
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
    const [earlier] = (await here()`
      select id from fellow_workflows
      where name = ${definition.name} and idempotency_key = ${options.idempotencyKey!} and tenant_id = ${envelope.tenantId}`) as { id: string }[]
    if (earlier) return { id: earlier.id, duplicate: true }
  }
  const rows = (await here()`
    insert into fellow_workflows (id, tenant_id, name, version, status, input, envelope, deadline, idempotency_key)
    values (${id}, ${envelope.tenantId}, ${definition.name}, ${definition.version}, 'running', ${jsonText(parsed.data) ?? 'null'}::text::jsonb, ${envelope as unknown as object}, ${deadline}, ${key})
    on conflict (name, idempotency_key) where idempotency_key is not null do nothing
    returning id`) as { id: string }[]
  if (rows.length === 0) {
    const [existing] = (await here()`select id from fellow_workflows where name = ${definition.name} and idempotency_key = ${key!}`) as { id: string }[]
    return { id: existing!.id, duplicate: true }
  }
  await schedule({ id, envelope }, options.startAt)
  if (envelope.tenantId) await audit('workflow.started', { resource: { type: 'workflow', id }, data: { name: definition.name, version: definition.version } })
  return { id, duplicate: false }
}

async function load(id: string): Promise<WorkflowRow> {
  const [row] = (await here()`select * from fellow_workflows where id = ${id}`) as WorkflowRow[]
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
  const updated = (await here()`
    update fellow_workflow_steps set status = 'completed', output = ${json({ value: payload })}, finished_at = now()
    where workflow_id = ${id} and step = ${name} and kind = 'signal' and status = 'waiting' returning 1`) as unknown[]
  if (updated.length === 0) {
    const inserted = (await here()`
      insert into fellow_workflow_steps (workflow_id, step, kind, status, output, finished_at) values (${id}, ${name}, 'signal', 'completed', ${json({ value: payload })}, now())
      on conflict (workflow_id, step) do nothing returning 1`) as unknown[]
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
  await here()`update fellow_workflows set cancel_requested = true, error = case when cancel_requested then error end, updated_at = now() where id = ${id}`
  await schedule(workflow)
}

interface Compensation {
  name: string
  output: unknown
  fn: (output: unknown) => Promise<void> | void
}

const messageOf = (cause: unknown) => (cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause))

/**
 * One execution of a workflow, replaying recorded steps. Runs inside the job (and its tenant context). It holds the
 * workflow while it lives, and gives a sign of it every minute, so a step may take hours: another run takes over only
 * from a process that is gone. It leaves when nothing it started is running.
 */
async function advance(id: string, job: JobContext, turn = holding.turn): Promise<void> {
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
  const steps = new Map(((await getPool()`select * from fellow_workflow_steps where workflow_id = ${id}`) as StepRow[]).map((row) => [row.step, row]))
  const used = new Set<string>()
  const compensations: Compensation[] = []
  const attempts = Math.min(definition?.maxAttempts ?? 5, RUN_ATTEMPTS - 1)
  const began = performance.now()
  /** The time of the database, which is also what decides when its job is due. */
  const now = () => new Date(workflow.clock).getTime() + performance.now() - began
  const deadline = workflow.deadline && new Date(workflow.deadline)
  const late = () => deadline !== null && deadline.getTime() <= now()
  /** Why it goes no further, if that was known when it began. */
  const over: { status: 'cancelled' | 'failed'; error?: string } | null = workflow.cancel_requested
    ? workflow.error === null ? { status: 'cancelled' } : { status: 'failed', error: workflow.error }
    : late() ? { status: 'failed', error: 'FellowError: Workflow exceeded its timeout.' } : null

  let lease = workflow.locked_until
  /** It is still of this run: the last sign of life is its own, or the answer to that one was lost and the time of the one before has not run out. */
  const held = () => getPool()`(locked_until = ${lease} or (locked_until is not null and now() < ${lease}))`
  let lost = false
  let cancelled = false
  let last: Promise<unknown> = Promise.resolve()
  /** A sign of life, one at a time, and in the same statement the step that ended: only who has the workflow writes. */
  const hold = (step: { name: string | null; kind: StepRow['kind']; output?: unknown } = { name: null, kind: 'step' }): Promise<void> => {
    const mine = last.catch(() => undefined).then(async () => {
      const [row] = (await getPool()`
        with held as (
          update fellow_workflows set locked_until = date_trunc('milliseconds', now()) + make_interval(secs => ${holding.lease})
          where id = ${id} and ${held()} returning id, locked_until, cancel_requested
        ), kept as (
          insert into fellow_workflow_steps (workflow_id, step, kind, status, output, finished_at)
          select id, ${step.name}::text, ${step.kind}::text, 'completed', ${jsonText(step.output)}::text::jsonb, now() from held where ${step.name}::text is not null
          on conflict (workflow_id, step) do update set status = 'completed', output = excluded.output, error = null, finished_at = now()
        )
        select locked_until, cancel_requested from held`) as { locked_until: Date; cancel_requested: boolean }[]
      lost ||= !row
      if (!row) throw new Lost()
      lease = row.locked_until
      cancelled = row.cancel_requested
    })
    last = mine
    return mine
  }
  const pulse = setInterval(() => void hold().catch(() => undefined), holding.pulse * 1000)
  /** The last thing a run writes, if the workflow is still its own. False when it was cancelled meanwhile. */
  const leave = async (write: () => Promise<unknown[]>): Promise<boolean> => {
    const mine = last.catch(() => undefined).then(write)
    last = mine
    if ((await mine).length > 0) return (left = true)
    await hold() // fails when another run has it
    return false
  }
  const end = async (status: 'completed' | 'failed' | 'cancelled', { output, error }: { output?: unknown; error?: string }): Promise<boolean> => {
    const ended = await leave(() => getPool()`
      update fellow_workflows set status = ${status}, output = ${jsonText(output)}::text::jsonb, error = ${error ?? null},
        waiting_for = null, wake_at = null, locked_until = null, updated_at = now()
      where id = ${id} and ${held()} and (${status !== 'completed'} or not cancel_requested) returning 1`)
    if (ended && workflow.tenant_id) await audit(`workflow.${status}`, { tenantId: workflow.tenant_id, resource: { type: 'workflow', id }, outcome: status === 'completed' ? 'success' : 'failure', data: { name: workflow.name, ...(error && { error }) } })
    return ended
  }
  /** Lets go of it, for another attempt. With `failed`, why; with `undoing`, that attempt only undoes what was done. */
  const release = (failed: string | null = null, undoing = false) => leave(() => getPool()`
    update fellow_workflows set locked_until = null, error = coalesce(${failed}::text, error), cancel_requested = cancel_requested or ${undoing}, updated_at = now()
    where id = ${id} and ${held()} and (${failed === null} or not cancel_requested) returning 1`)
  /** It failed. That is written before anything is undone, which a job of its own does: whoever goes on from here only undoes. */
  const fail = async (failed: string, cause: unknown = failed) => {
    if (await release(failed, true)) log.error('workflow.failed', { workflowId: id, workflow: workflow.name, error: cause })
    else await release()
    await schedule(workflow)
  }

  /** The steps in progress, of every branch (`Promise.all`). */
  const running = new Set<Promise<unknown>>()
  const suspensions: Suspend[] = []
  /** Nothing new begins, and then nothing more is written. */
  let leaving = false
  let left = false
  /** It left because every branch it knew of waits. */
  let suspended = false
  /** It was found on the way that it goes no further. */
  let stopped = false
  const claimName = (name: string) => {
    if (used.has(name)) throw new FellowError('workflow.step_name_reused', `Step name "${name}" is used twice in ${workflow.name}.`, { status: 500 })
    used.add(name)
  }
  /** Before anything new. A cancellation, or the timeout, may come while the steps before it run. */
  const goOn = async () => {
    if (leaving) {
      // The others wait, and this branch was still on its way here: the workflow comes back for it, with more time.
      const back = suspended && turn < 30
      suspended = false
      if (back) await schedule(workflow, undefined, Math.min(30, turn * 10)).catch(() => undefined)
      throw new Over() // nobody waits for this one any more, and what it holds around its steps is let go of
    }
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
        await hold({ name, kind: 'step', output })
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
      if (recorded?.status === 'waiting' && recorded.wake_at && new Date(recorded.wake_at).getTime() <= now()) return await hold({ name, kind: 'sleep' })
      const wakeAt = recorded?.wake_at ? new Date(recorded.wake_at) : new Date(now() + durationSeconds(duration) * 1000)
      if (!recorded) await getPool()`insert into fellow_workflow_steps (workflow_id, step, kind, status, wake_at) values (${id}, ${name}, 'sleep', 'waiting', ${wakeAt}) on conflict do nothing`
      suspend('sleeping', wakeAt, null)
    },
    async waitForSignal(name, options = {}) {
      claimName(name)
      const recorded = steps.get(name)
      if (recorded?.status === 'completed') return ((recorded.output as { value?: unknown } | null)?.value ?? null) as never
      await goOn()
      if (recorded?.status === 'waiting' && recorded.wake_at && new Date(recorded.wake_at).getTime() <= now()) {
        await hold()
        await getPool()`update fellow_workflow_steps set status = 'completed', output = ${json({ value: null, timedOut: true })}, finished_at = now() where workflow_id = ${id} and step = ${name} and status = 'waiting'`
        return null
      }
      const wakeAt = recorded?.wake_at ? new Date(recorded.wake_at) : options.timeout ? new Date(now() + durationSeconds(options.timeout) * 1000) : null
      if (!recorded) await getPool()`insert into fellow_workflow_steps (workflow_id, step, kind, status, wake_at) values (${id}, ${name}, 'signal', 'waiting', ${wakeAt}) on conflict do nothing`
      return suspend('waiting', wakeAt, name)
    },
  }

  const run = () => withSpan(`workflow ${workflow.name}`, { 'fellow.workflow.id': id, 'fellow.workflow.version': workflow.version }, () => definition!.run(context, definition!.input.parse(workflow.input)))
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
      for (const { name, output, fn } of compensations.reverse()) {
        const undone = `compensate:${name}`
        if (steps.get(undone)?.status === 'completed') continue
        if (lost) throw new Lost()
        await withSpan(`workflow.compensate ${name}`, { 'fellow.workflow.id': id }, async () => fn(output))
        await hold({ name: undone, kind: 'compensation' })
      }
    }
    const error = [reason.error, missed.length > 0 && `not undone, as the code did not get to them again: ${missed.join(', ')}`, failure && `compensation failed: ${failure}`].filter(Boolean).join('; ') || undefined
    await end(failure ? 'failed' : reason.status, { error })
    if (error && error !== workflow.error) log.error('workflow.failed', { workflowId: id, workflow: workflow.name, error })
  }

  try {
    if (!definition) {
      await end('failed', { error: `workflow.version_missing: ${workflow.name}@${workflow.version} is not registered in this release.` })
      return
    }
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
      return await fail(`FellowError: Its worker stopped before the end, and not only once: ${job.attempt - 1} attempts of ${attempts}. A step may be what stops it.`)
    }
    const { output, cause } = await run().then((output) => ({ output, cause: null as unknown }), (cause: unknown) => ({ output: null, cause: cause ?? new Error('It failed without an error.') }))
    if (!cause && !stopped) {
      leaving = true // a branch that lost a race may still be running
      if (await end('completed', { output })) return
      stopped = true
    }
    // While one branch waits, the others go on. When one failed, they begin nothing new.
    if (cause instanceof Suspend) {
      for (let quiet = performance.now(); performance.now() - quiet < turn * 1000; ) {
        await Bun.sleep(1)
        if (running.size === 0) continue
        await Promise.allSettled(running)
        quiet = performance.now()
      }
      suspended = true
    }
    leaving = true
    await Promise.allSettled(running)
    if (cause instanceof Suspend && !stopped) {
      const wakes = [deadline, ...suspensions.map(({ wakeAt }) => wakeAt)].filter((date) => date !== null)
      const wakeAt = wakes.length > 0 ? new Date(Math.min(...wakes.map((date) => date.getTime()))) : null
      const waits = await leave(() => getPool()`
        update fellow_workflows set status = ${cause.status}, wake_at = ${wakeAt}, waiting_for = ${cause.waitingFor}, locked_until = null, updated_at = now()
        where id = ${id} and ${held()} and not cancel_requested returning 1`)
      if (waits) return wakeAt ? await schedule(workflow, wakeAt) : undefined
      stopped = true
    }
    const message = messageOf(cause)
    if (!stopped && job.attempt < attempts) {
      if (await release(message)) throw cause // the job retries with backoff; completed steps are replayed
      stopped = true
    }
    if (stopped) {
      suspended = false
      await release()
      return await schedule(workflow) // it begins again, knowing that it goes no further
    }
    await fail(message, cause)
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
  const steps = (await here()`select * from fellow_workflow_steps where workflow_id = ${id} order by started_at, step`) as StepRow[]
  return { ...workflow, steps }
}

export async function listWorkflows(filter: { status?: WorkflowStatus; name?: string; tenantId?: string; limit?: number } = {}): Promise<WorkflowRow[]> {
  const tenant = filter.tenantId ?? getContext()?.tenantId ?? getContext()?.identity?.tenantId ?? null
  return (await here()`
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
