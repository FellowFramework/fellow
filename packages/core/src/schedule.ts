import type { z } from 'zod'
import { currentRegisteringModule } from './event'
import { FellowError } from './errors'
import { activeModules } from './lifecycle'
import { log } from './logger'
import { enqueue, type JobDefinition } from './queue'
import { getApp } from './registry'
import { retentionSchedule } from './retention'
import { listTenants, type Tenant } from './tenants'

type Field = Set<number>

const RANGES: [number, number][] = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 6], // day of week (0 = Sunday; 7 is accepted as Sunday)
]

const ALIASES: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *' }

function parseField(text: string, [min, max]: [number, number], index: number): Field {
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/') as [string, string | undefined]
    const step = stepText === undefined ? 1 : Number(stepText)
    let [from, to] = range === '*' ? [min, max] : range.includes('-') ? range.split('-').map(Number) as [number, number] : [Number(range), stepText ? max : Number(range)]
    if (index === 4) {
      if (from === 7) from = 0
      if (to === 7) to = 6
    }
    if (![from, to, step].every(Number.isInteger) || step < 1 || from < min || to > max || from > to) throw new FellowError('schedule.invalid_cron', `Invalid cron field "${text}".`)
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values
}

export interface Cron {
  expression: string
  fields: Field[]
  /** Day of month and day of week both restricted: cron matches either (POSIX rule). */
  dayOr: boolean
}

/** Parses a 5-field cron expression (minute hour day month weekday), with `*`, lists, ranges, steps and @aliases. UTC. */
export function parseCron(expression: string): Cron {
  const source = ALIASES[expression.trim()] ?? expression.trim()
  const parts = source.split(/\s+/)
  if (parts.length !== 5) throw new FellowError('schedule.invalid_cron', `Cron "${expression}" must have 5 fields.`)
  return { expression, fields: parts.map((part, index) => parseField(part, RANGES[index]!, index)), dayOr: parts[2] !== '*' && parts[4] !== '*' }
}

export function cronMatches(cron: Cron, date: Date): boolean {
  const [minute, hour, day, month, weekday] = cron.fields as [Field, Field, Field, Field, Field]
  if (!minute.has(date.getUTCMinutes()) || !hour.has(date.getUTCHours()) || !month.has(date.getUTCMonth() + 1)) return false
  const dayMatch = day.has(date.getUTCDate())
  const weekdayMatch = weekday.has(date.getUTCDay())
  return cron.dayOr ? dayMatch || weekdayMatch : dayMatch && weekdayMatch
}

/** Next minute (after `from`) matching the expression. */
export function nextRun(cron: Cron, from = new Date()): Date {
  const date = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000)
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(cron, date)) return date
    date.setTime(date.getTime() + 60_000)
  }
  throw new FellowError('schedule.never', `Cron "${cron.expression}" never matches.`)
}

export interface ScheduleDefinition<S extends z.ZodType = z.ZodType> {
  /** `<module>.<purpose>`, e.g. `records.overdue-reminders`. */
  name: string
  /** 5-field cron in UTC, or @hourly/@daily/@weekly/@monthly. */
  cron: string
  job: JobDefinition<S>
  payload?: z.input<S>
  /**
   * `each`: one job per registered tenant where the module is active, in that tenant's context.
   * `none`: one job without tenant (maintenance). Default: `each`.
   */
  tenants?: 'each' | 'none'
}

interface RegisteredSchedule extends ScheduleDefinition {
  parsed: Cron
  module: string | null
}

const schedules = new Map<string, RegisteredSchedule>()

/**
 * Registers a schedule. Throws `schedule.invalid_cron` for a bad expression and `schedule.invalid_payload` when
 * `payload` (or `{}` when omitted) fails the job's payload schema: the scheduler would queue that exact payload on
 * every run and `dispatch()` would refuse it each time, so the mistake is reported when the file loads
 * (`fellow check`, `fellow dev`, `fellow work`) instead of as a `schedule.failed` log line at run time.
 */
export function defineSchedule<S extends z.ZodType>(definition: ScheduleDefinition<S>): ScheduleDefinition<S> {
  const payload = definition.payload ?? {}
  const parsed = definition.job.payload.safeParse(payload)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join('.') || '(payload)', message: issue.message }))
    throw new FellowError(
      'schedule.invalid_payload',
      `Schedule "${definition.name}" would queue job "${definition.job.name}" with ${definition.payload === undefined ? 'no payload ({})' : 'its payload'}, which the job's payload schema rejects: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}. A schedule queues the same payload on every run: set \`payload\` in the schedule, or let the job accept it.`,
    )
  }
  schedules.set(definition.name, { ...(definition as unknown as ScheduleDefinition), parsed: parseCron(definition.cron), module: currentRegisteringModule() ?? definition.name.split('.')[0]! })
  return definition
}

/** The application's schedules, plus the worker's daily `fellow.retention` run unless `app.ts` turns it off. */
export function listSchedules(): { name: string; cron: string; job: string; tenants: 'each' | 'none'; next: Date }[] {
  const listed = [...schedules.values()].map((s) => ({ name: s.name, cron: s.cron, job: s.job.name, tenants: s.tenants ?? 'each' as const, next: nextRun(s.parsed) }))
  const retention = retentionSchedule()
  if (!retention) return listed
  const cron = `0 ${retention.hour} * * *`
  return [...listed, { name: 'fellow.retention', cron, job: 'fellow.retention', tenants: 'none', next: nextRun(parseCron(cron)) }]
}

/** What came of queueing a schedule: jobs queued, jobs that were already queued in this minute, tenants without the module. */
export interface ScheduleRun {
  queued: number
  already: number
  inactive: number
}

/** Queues the job of a schedule, for each of `tenants` or once without one. The minute is in the key: whoever asks, it is queued once in it. */
async function queueSchedule(schedule: RegisteredSchedule, tenants: Tenant[], minute: number, run: ScheduleRun): Promise<void> {
  const queue = async (tenantId: string | null) => {
    const key = ['schedule', schedule.name, ...(tenantId ? [tenantId] : []), new Date(minute * 60_000).toISOString()].join(':')
    const { duplicate } = await enqueue(schedule.job, schedule.payload ?? {}, { idempotencyKey: key, envelope: { tenantId, subject: null, roles: [], requestId: crypto.randomUUID() } })
    run[duplicate ? 'already' : 'queued']++
  }
  if ((schedule.tenants ?? 'each') === 'none') return queue(null)
  for (const tenant of tenants) {
    if (getApp().moduleActivation && schedule.module && !(await activeModules(tenant.id)).includes(schedule.module)) run.inactive++
    else await queue(tenant.id)
  }
}

const activeTenants = async () => (await listTenants()).filter((tenant) => tenant.status === 'active')

/**
 * Queues the job of one schedule now, as its hour does: for each active tenant that has the module, or once without a tenant.
 * Two calls in the same minute, or a call in the minute of its hour, queue it once. `fellow schedule:run` calls it. *Preview.*
 */
export async function runSchedule(name: string, options: { tenantId?: string } = {}): Promise<ScheduleRun> {
  const schedule = schedules.get(name)
  if (!schedule) throw new FellowError('schedule.unknown', `No schedule named "${name}" is registered.`, { status: 404 })
  if (options.tenantId && schedule.tenants === 'none') throw new FellowError('schedule.without_tenant', `Schedule "${name}" runs once, without a tenant.`, { status: 409 })
  const tenants = schedule.tenants === 'none' ? [] : (await activeTenants()).filter(({ id }) => !options.tenantId || id === options.tenantId)
  const run: ScheduleRun = { queued: 0, already: 0, inactive: 0 }
  await queueSchedule(schedule, tenants, Math.floor(Date.now() / 60_000), run)
  return run
}

let lastMinute = 0

/**
 * Dispatches the jobs due in the current minute (or `at`). Safe with many workers: each run has an
 * idempotency key per schedule, tenant and minute, so it is queued once. Called by the worker tick.
 */
export async function runDueSchedules(at = new Date(), options: { force?: boolean } = {}): Promise<number> {
  const minute = Math.floor(at.getTime() / 60_000)
  if (!options.force && minute === lastMinute) return 0
  lastMinute = minute
  const due = [...schedules.values()].filter((schedule) => cronMatches(schedule.parsed, new Date(minute * 60_000)))
  if (due.length === 0) return 0
  const tenants = due.some((schedule) => schedule.tenants !== 'none') ? await activeTenants() : []
  const run: ScheduleRun = { queued: 0, already: 0, inactive: 0 }
  for (const schedule of due) {
    try {
      await queueSchedule(schedule, tenants, minute, run)
    } catch (cause) {
      log.error('schedule.failed', { schedule: schedule.name, error: cause })
    }
  }
  return run.queued
}
