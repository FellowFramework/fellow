import { z } from 'zod'
import { pruneApiKeys } from './api-keys'
import { audit, pruneAudit } from './audit'
import { runAsTenant } from './context'
import { query } from './db'
import { FellowError } from './errors'
import { pruneIdempotencyKeys } from './idempotency'
import { log } from './logger'
import { pruneAlerts } from './operations'
import { defineJob, dispatch, pruneEvents, pruneJobs } from './queue'
import { getApp } from './registry'
import { pruneSessions } from './session'
import { listTenants } from './tenants'
import { pruneWorkflows } from './workflow'

/** A retention policy as declared in a module manifest (`retention`). */
export interface RetentionPolicy {
  table: string
  days: number
  column: string
  description: string
}

export interface RetentionResult {
  tenant: string
  module: string
  table: string
  days: number
  rows: number
}

export interface RetentionOptions {
  /** Count the rows that would be deleted instead of deleting them. Framework records are left alone. */
  dryRun?: boolean
  /** Limit per-tenant retention and audit pruning to specific tenant ids or slugs (useful in tests and targeted runs). Default: every tenant. */
  tenantIds?: readonly string[]
  /** Also prune the audit log of every tenant (`FELLOW_AUDIT_RETENTION_DAYS`). Off unless set; `0` is off too. */
  auditDays?: number
  /** Age of finished jobs, workflows and delivered events to delete (`FELLOW_OPERATIONS_RETENTION_DAYS`). Default: 30; `0` deletes every finished one. */
  operationsDays?: number
}

/** `auditDays` and `operationsDays` from `FELLOW_AUDIT_RETENTION_DAYS` and `FELLOW_OPERATIONS_RETENTION_DAYS`. */
export function retentionOptionsFromEnv(env: Record<string, string | undefined> = process.env): Pick<RetentionOptions, 'auditDays' | 'operationsDays'> {
  const days = (name: string) => {
    const raw = env[name]?.trim()
    if (!raw) return undefined
    if (!/^\d+$/.test(raw)) throw new FellowError('config.invalid', `${name} must be a whole number of days, got "${raw}".`)
    return Number(raw)
  }
  return { auditDays: days('FELLOW_AUDIT_RETENTION_DAYS'), operationsDays: days('FELLOW_OPERATIONS_RETENTION_DAYS') }
}

/** Identifiers come from validated manifests; quoting is defense in depth. */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new FellowError('db.invalid_identifier', `Invalid identifier "${name}".`)
  return `"${name}"`
}

/**
 * Applies the retention policies of `modules` (each module's `retention`) for every registered tenant, inside that
 * tenant's context (RLS applies), and audits every deletion as `retention.applied`. Then prunes the audit log when
 * `auditDays` is set, and Fellow's own records: finished jobs and workflows, delivered events, expired idempotency
 * keys and expired sessions. Used by `fellow retention:run` and by the daily `fellow.retention` job of `fellow work`.
 */
export async function applyRetention(modules: readonly { id: string; retention?: readonly RetentionPolicy[] }[], options: RetentionOptions = {}): Promise<RetentionResult[]> {
  const results: RetentionResult[] = []
  const allTenants = await listTenants()
  const filter = options.tenantIds ? new Set(options.tenantIds) : null
  const tenants = filter ? allTenants.filter((tenant) => filter.has(tenant.id) || filter.has(tenant.slug)) : allTenants
  let kept = false
  for (const tenant of tenants) {
    for (const module of modules) {
      for (const policy of module.retention ?? []) {
        const rows = await runAsTenant(tenant.id, async () => {
          const where = `where ${ident(policy.column)} < now() - make_interval(days => $1)`
          const found = options.dryRun
            ? await query<{ count: string }>(`select count(*) from ${ident(policy.table)} ${where}`, [policy.days])
            : await query(`delete from ${ident(policy.table)} ${where} returning 1`, [policy.days])
          const count = options.dryRun ? Number((found[0] as { count: string }).count) : found.length
          if (!options.dryRun && count > 0) await audit('retention.applied', { resource: { type: 'table', id: policy.table }, actor: 'fellow:retention', data: { days: policy.days, rows: count } })
          return count
        })
        results.push({ tenant: tenant.slug, module: module.id, table: policy.table, days: policy.days, rows })
      }
    }
    if (options.auditDays && !options.dryRun && !kept) {
      const { auditDays: days } = options
      try {
        const rows = await runAsTenant(tenant.id, () => pruneAudit(days))
        results.push({ tenant: tenant.slug, module: 'fellow', table: 'fellow_audit_log', days, rows })
      } catch (cause) {
        // The owner of the tables keeps it for longer, and the rest of the retention has nothing to do with that.
        if (!(cause instanceof FellowError && cause.code === 'audit.kept')) throw cause
        kept = true
        log.warn('retention.audit_kept', { message: cause.message })
      }
    }
  }
  // Operational records of every tenant: finished jobs and workflows, delivered events, expired keys and sessions.
  if (!options.dryRun) {
    const days = options.operationsDays ?? 30
    results.push(
      { tenant: '*', module: 'fellow', table: 'fellow_jobs', days, rows: await pruneJobs(days) },
      { tenant: '*', module: 'fellow', table: 'fellow_workflows', days, rows: await pruneWorkflows(days) },
      { tenant: '*', module: 'fellow', table: 'fellow_events', days, rows: await pruneEvents(days) },
      { tenant: '*', module: 'fellow', table: 'fellow_idempotency', days: 0, rows: await pruneIdempotencyKeys() },
      { tenant: '*', module: 'fellow', table: 'fellow_sessions', days: 0, rows: await pruneSessions() },
      { tenant: '*', module: 'fellow', table: 'fellow_api_keys', days, rows: await pruneApiKeys(days) },
      // Not before 32 days: the ceiling of a month is told once in that month.
      { tenant: '*', module: 'fellow', table: 'fellow_alerts', days: Math.max(days, 32), rows: await pruneAlerts(Math.max(days, 32)) },
    )
  }
  return results
}

// ── The daily run in `fellow work` ─────────────────────────────────────────

/** Default UTC hour from which the worker runs retention each day. */
export const DEFAULT_RETENTION_HOUR = 3

/** When the worker runs retention, from `retention` in `app.ts`; null when it is turned off (`retention: false`). */
export function retentionSchedule(): { hour: number } | null {
  const setting = getApp().retention
  if (setting === false) return null
  const hour = setting?.hour ?? DEFAULT_RETENTION_HOUR
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new FellowError('config.invalid', `retention.hour in app.ts must be a whole UTC hour from 0 to 23, got ${hour}.`)
  }
  return { hour }
}

/** The job `fellow work` queues once a day (UTC) to apply retention. It runs on the `default` queue. */
export const retentionJob = defineJob({
  name: 'fellow.retention',
  payload: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  maxAttempts: 3,
  timeout: 3600,
  async handler({ date }) {
    const results = await applyRetention(getApp().modules, retentionOptionsFromEnv())
    const deleted = results.reduce((total, result) => total + result.rows, 0)
    log.info('retention.completed', { date, deleted, tables: results.filter((result) => result.rows > 0).map((result) => `${result.tenant}:${result.table}=${result.rows}`) })
  },
})

let queuedFor: string | null = null

/**
 * Queues the day's `fellow.retention` job once it is past the configured UTC hour and it was not queued yet that
 * day. The idempotency key is the UTC date, so any number of workers, and `fellow work --once` run hourly by an
 * outside cron, queue it exactly once a day. Returns whether this call queued it.
 */
export async function dispatchDailyRetention(now = new Date()): Promise<boolean> {
  const schedule = retentionSchedule()
  if (!schedule || now.getUTCHours() < schedule.hour) return false
  const date = now.toISOString().slice(0, 10)
  if (queuedFor === date) return false
  const result = await dispatch(retentionJob, { date }, { idempotencyKey: `fellow.retention:${date}`, envelope: { tenantId: null, subject: null, roles: [], requestId: crypto.randomUUID() } })
  queuedFor = date
  return !result.duplicate
}

/** Forgets the day already queued by this process (tests only). */
export function resetDailyRetention(): void {
  queuedFor = null
}
