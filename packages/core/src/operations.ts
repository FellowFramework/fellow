import { z } from 'zod'
import { getPool, withQueryTimeout } from './db'
import { isProduction } from './config'
import { log } from './logger'
import { channelConfigured, notify } from './notification'
import { durationMs, type Operations } from './operations-definition'
import { waitingQueues } from './queue'
import { addQuotaUsage, quotaUsage, type QuotaDefinition } from './quota'
import { getApp } from './registry'
import { getTenant } from './tenants'

// ── Copies of the database ────────────────────────────────────────────────────────────────────

export interface BackupCopy {
  file: string
  bytes: number | null
  sha256: string | null
  startedAt: Date
  verifiedAt: Date | null
  /** Why it failed, or null: it is verified, or still being made. */
  error: string | null
}

export interface BackupState {
  /** The newest verified copy, and how many are kept. */
  last: BackupCopy | null
  kept: number
  /** What came after `last`: an attempt that failed, or one that is not over. */
  attempt: BackupCopy | null
  /** From when `fellow backup --due` makes the next one. */
  dueAt: Date
  /** From when its absence is a problem: `alerts.when.backupOlderThan`, or `every` and two hours. */
  lateAt: Date
}

/** A daily cron that starts a second earlier than the day before must not skip a day. */
const slack = (every: number) => Math.min(every / 20, 30 * 60_000)

export async function backupState(operations: Operations): Promise<BackupState> {
  const pool = getPool()
  // One made while a clock was ahead is a copy, and says nothing about when the next is due.
  const soon = new Date(Date.now() + 5 * 60_000)
  const newest = (verified: boolean) => pool`
    select file, bytes::float8 as bytes, sha256, started_at as "startedAt", verified_at as "verifiedAt", error from fellow_backups
    where not ${verified} or (verified_at is not null and removed_at is null and started_at < ${soon}) order by id desc limit 1` as unknown as Promise<BackupCopy[]>
  const [[last], [attempt], [{ kept }]] = (await Promise.all([
    newest(true),
    newest(false),
    pool`select count(*)::int as kept from fellow_backups where verified_at is not null and removed_at is null`,
  ])) as [BackupCopy[], BackupCopy[], [{ kept: number }]]
  // With no copy yet, the time counts from the day this database could have one.
  const [installed] = last ? [] : ((await pool`select applied_at as at from fellow_migrations where module = 'fellow' and name = '0012_operations'`) as { at: Date }[])
  const from = (last?.startedAt ?? installed?.at ?? new Date()).getTime()
  const every = durationMs(operations.backup!.every)
  const limit = operations.alerts?.when.backupOlderThan
  return {
    last: last ?? null,
    kept,
    attempt: attempt && attempt.verifiedAt === null ? attempt : null,
    dueAt: new Date(last ? from + every - slack(every) : from),
    lateAt: new Date(from + (limit ? durationMs(limit) : every + 2 * 3_600_000)),
  }
}

// ── What the worker looks at ──────────────────────────────────────────────────────────────────

interface Alert {
  /** One row per condition: `backup`, `queue:mail`, `errors`, `budget:<tenant>:2027-03`. */
  name: string
  title: string
  detail: string
  action: string
}

const MINUTES = 15
/** Fewer failures than this say nothing about a rate: one in ten requests of a quiet night is one request. */
const FAILURES = 5

const span = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 120 ? `${minutes} min` : minutes < 2880 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`
}
const when = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
const percent = (fraction: number) => `${Number((fraction * 100).toFixed(1))}%`

async function conditions(operations: Operations): Promise<Alert[]> {
  const { backupOlderThan, queueWaiting, errorRate } = operations.alerts!.when
  const found: Alert[] = []
  if (backupOlderThan) {
    const { last, attempt, lateAt } = await backupState(operations)
    if (Date.now() > lateAt.getTime()) {
      found.push({
        name: 'backup',
        title: last ? `No verified backup for ${span(Date.now() - last.startedAt.getTime())}` : 'No verified backup',
        detail: `${last ? `The newest verified copy of the database is from ${when(last.startedAt)}` : 'There is no verified copy of the database'} (limit: ${backupOlderThan}).${attempt ? ` The last attempt, at ${when(attempt.startedAt)}, ${attempt.error ? `failed: ${attempt.error}` : 'is not over'}.` : ''}`,
        action: 'Run `fellow backup --due` where the copies are made, and look at the cron that should call it.',
      })
    }
  }
  if (queueWaiting) {
    for (const { queue, ready, waitingMs } of await waitingQueues(durationMs(queueWaiting))) {
      found.push({
        name: `queue:${queue}`,
        title: `Queue "${queue}" is waiting`,
        detail: `A job has been ready for ${span(waitingMs)} (limit: ${queueWaiting}); ${ready} ${ready === 1 ? 'is' : 'are'} ready.`,
        action: 'See `fellow queue:status`: no `fellow work` serves this queue, or it has more work than workers.',
      })
    }
  }
  if (errorRate) {
    const [sum] = (await getPool()`
      select coalesce(sum(requests), 0)::int as requests, coalesce(sum(failures), 0)::int as failures
      from fellow_requests where minute > now() - make_interval(mins => ${MINUTES})`) as { requests: number; failures: number }[]
    const { requests, failures } = sum!
    if (failures >= FAILURES && failures / requests > errorRate) {
      found.push({
        name: 'errors',
        title: `${percent(failures / requests)} of the requests fail`,
        detail: `${failures} of ${requests} requests of the last ${MINUTES} minutes were answered with an error of the server (limit: ${percent(errorRate)}).`,
        action: '`fellow errors` groups them, and `fellow diagnose <fingerprint>` explains one.',
      })
    }
  }
  return found
}

/**
 * Opens an episode, or keeps the open one going. It is over when the condition was not seen for three hours, so a queue
 * that goes in and out of its limit, or `fellow work --once` called by an hourly cron, does not send one e-mail each time.
 */
export async function openAlert(alert: Alert, to: readonly string[]): Promise<void> {
  await getPool()`
    insert into fellow_alerts as kept (name, title, detail, action, pending) values (${alert.name}, ${alert.title}, ${alert.detail}, ${alert.action}, ${[...to]}::text[])
    on conflict (name) do update set
      title = excluded.title, detail = excluded.detail, action = excluded.action, seen_at = now(),
      started_at = case when kept.seen_at < now() - interval '3 hours' then now() else kept.started_at end,
      pending = case when kept.seen_at < now() - interval '3 hours' then excluded.pending else kept.pending end,
      attempts = case when kept.seen_at < now() - interval '3 hours' then 0 else kept.attempts end,
      next_attempt_at = case when kept.seen_at < now() - interval '3 hours' then now() else kept.next_attempt_at end`
}

/** An SMTP server that accepts the connection and never answers holds a message for this long, and nothing else. */
const SENDING = 30_000
/** The messages this process has on their way, by episode and address: a server may take minutes to accept one. */
const sending = new Set<string>()
/** The attempts of the first day. After it, an address that is refused is tried once a day. */
const FIRST_DAY = 28

/**
 * Sends what is open and not yet told. A process takes an episode by moving its next attempt ahead, in one short update:
 * with several workers one of them sends it, and if that one dies, or the mail server is down, another tries again, later
 * each time. An address leaves the list when the channel took its message.
 */
async function sendAlerts(application: string): Promise<void> {
  const taken = (await getPool()`
    update fellow_alerts set attempts = attempts + 1,
      next_attempt_at = now() + case when attempts < ${FIRST_DAY} then make_interval(mins => least(60, power(2, least(attempts, 6) + 1))::int) else interval '1 day' end
    where name in (select name from fellow_alerts where cardinality(pending) > 0 and next_attempt_at <= now() order by started_at limit 20 for update skip locked)
    returning name, title, detail, action, started_at, seen_at, pending`) as (Alert & { started_at: Date; seen_at: Date; pending: string[] })[]
  await Promise.all(
    taken.map(async ({ name, title, detail, action, started_at, seen_at, pending }) => {
      // The log has it too, for whoever watches the logs, and when there is no way to send.
      log.error('operations.alert', { alert: name, title, detail, action, since: started_at.toISOString() })
      if (!channelConfigured('mail')) {
        log.warn('operations.alert_not_sent', { alert: name, reason: 'The mail channel is not configured.', hint: 'Set it with configureNotifications({ mail: smtpChannel(...) }) in the boot of app.ts.' })
        return
      }
      const message = {
        subject: `[${application}] ${title}`,
        text: [detail, `First seen: ${when(started_at)}. Last seen: ${when(seen_at)}.`, action, `Sent once by \`fellow work\` of ${application}, for what \`operations.alerts\` declares in app.ts.`].join('\n\n'),
      }
      const alert = { name: 'fellow.operations.alert', payload: z.object({ subject: z.string(), text: z.string() }), channels: { mail: (mail: { subject: string; text: string }) => mail } }
      await Promise.all(
        pending.map(async (address) => {
          const own = `${name} ${address}`
          if (sending.has(own)) return
          sending.add(own)
          // Nobody waits longer than SENDING for it, and it counts whenever it is accepted.
          const told = notify({ subject: address, email: address }, alert, message)
            .then(([result]) => result!.ok && getPool()`update fellow_alerts set pending = array_remove(pending, ${address}), notified_at = now() where name = ${name}`)
            .catch((cause) => log.warn('operations.alert_not_recorded', { alert: name, error: cause }))
            .finally(() => sending.delete(own))
          let timer: Timer | undefined
          await Promise.race([told, new Promise((resolve) => (timer = setTimeout(resolve, SENDING)))]).finally(() => clearTimeout(timer))
        }),
      )
    }),
  )
}

let saidOff = false

/**
 * What `fellow work` does every minute with `operations.alerts`, and that `worker` did it. It never throws. Outside
 * production it looks at nothing: nobody copies the database of a developer, whose `.env` may have the real mail server.
 */
export async function watchOperations(application: string, worker?: string): Promise<void> {
  const operations = getApp().operations
  if (!operations?.alerts) return
  if (!isProduction()) {
    if (!saidOff) log.info('operations.alerts_off', { reason: 'NODE_ENV is not "production".' })
    saidOff = true
    return
  }
  try {
    for (const alert of await conditions(operations)) await openAlert(alert, operations.alerts.to)
    if (worker) await getPool()`update fellow_workers set watched_at = now() where id = ${worker}`
    await sendAlerts(application)
    await getPool()`delete from fellow_requests where minute < now() - interval '1 day'`
  } catch (cause) {
    log.error('operations.watch_failed', { error: cause })
  }
}

export interface OpenAlert {
  name: string
  title: string
  detail: string
  startedAt: Date
  seenAt: Date
  notifiedAt: Date | null
}

/**
 * The episodes that are not over. A ceiling that was reached lasts until its month ends, and says what a tenant spent: with
 * `tenantId`, the ones of the other tenants are left out.
 */
export async function openAlerts(tenantId: string | null = null): Promise<OpenAlert[]> {
  return (await getPool()`
    select name, title, detail, started_at as "startedAt", seen_at as "seenAt", notified_at as "notifiedAt" from fellow_alerts
    where (seen_at > now() - interval '3 hours' or name like 'budget:%:' || to_char(now() at time zone 'utc', 'YYYY-MM'))
      and (${tenantId}::text is null or not starts_with(name, 'budget:') or starts_with(name, 'budget:' || ${tenantId} || ':'))
    order by started_at`) as OpenAlert[]
}

export interface OperationsState {
  /** Null when `backup` is not declared. */
  backup: BackupState | null
  alerts: OpenAlert[]
  /** Since a worker last gave a sign of life, and since one last looked at the conditions of the alerts. Null: never. */
  worker: { silentSeconds: number | null; watchedSeconds: number | null }
}

/** What the database shows of `operations`, for the dashboard, `fellow doctor` and `fellow ops:sheet`. `tenantId` is who looks. */
export async function operationsState(operations: Operations, tenantId: string | null = null): Promise<OperationsState> {
  const [backup, alerts, silentSeconds, [watched]] = await Promise.all([
    operations.backup ? backupState(operations) : null,
    openAlerts(tenantId),
    workerSilence(),
    getPool()`select extract(epoch from now() - max(watched_at))::int as seconds from fellow_workers` as unknown as Promise<{ seconds: number | null }[]>,
  ])
  return { backup, alerts, worker: { silentSeconds, watchedSeconds: watched!.seconds } }
}

/** Forgets the episodes that ended more than `days` ago. */
export async function pruneAlerts(days: number): Promise<number> {
  return ((await getPool()`delete from fellow_alerts where seen_at < now() - make_interval(days => ${days}) returning 1`) as unknown[]).length
}

// ── Requests counted by the web processes ─────────────────────────────────────────────────────

let requests = 0
let failures = 0
let flushing: Timer | undefined

/** Counts an answer for `alerts.when.errorRate`: `fellow work` is another process, and reads the sum in the database. */
export function countRequest(failed: boolean): void {
  if (getApp().operations?.alerts?.when.errorRate === undefined || !isProduction()) return
  requests++
  if (failed) failures++
  if (flushing) return
  flushing = setTimeout(() => void flushRequests(), 60_000)
  flushing.unref()
}

/** Adds what this process counted to the current minute. What cannot be written, as when the database is down, waits. */
export async function flushRequests(): Promise<void> {
  clearTimeout(flushing)
  flushing = undefined
  if (requests === 0) return
  const counted = { requests, failures }
  requests = failures = 0
  try {
    await getPool()`
      insert into fellow_requests as kept (minute, requests, failures) values (date_trunc('minute', now()), ${counted.requests}, ${counted.failures})
      on conflict (minute) do update set requests = kept.requests + excluded.requests, failures = kept.failures + excluded.failures`
  } catch (cause) {
    requests += counted.requests
    failures += counted.failures
    log.warn('operations.count_failed', { error: cause })
  }
}

// ── Worker and cost ───────────────────────────────────────────────────────────────────────────

/** Seconds since a worker last gave a sign of life, or null when none ever did. It waits up to `timeoutMs`, if given. */
export async function workerSilence(timeoutMs = 0): Promise<number | null> {
  const [row] = (await withQueryTimeout(getPool()`select extract(epoch from now() - max(heartbeat_at))::int as seconds from fellow_workers`, timeoutMs)) as { seconds: number | null }[]
  return row?.seconds ?? null
}

/** Adds a cost to the current tenant's month. The one call that passes the ceiling tells who `alerts` names. */
export async function spend(budget: QuotaDefinition, tenantId: string, amount: number): Promise<void> {
  const total = await addQuotaUsage(budget, amount)
  const { limit, period } = await quotaUsage(budget)
  if (total < limit || total - amount >= limit) return
  const tenant = (await getTenant(tenantId).catch(() => null))?.slug ?? tenantId
  const usd = (micro: number) => `US$ ${(micro / 1_000_000).toFixed(2)}`
  log.warn('ai.budget_reached', { tenant, period, spent: usd(total), ceiling: usd(limit) })
  const alerts = getApp().operations?.alerts
  if (!alerts) return
  await openAlert(
    {
      name: `budget:${tenantId}:${period}`,
      title: `Tenant "${tenant}" reached its AI ceiling`,
      detail: `Its AI runs cost ${usd(total)} in ${period} (ceiling: ${usd(limit)}). New ones are refused with 429 until the month ends (UTC).`,
      action: 'Raise `operations.budget.ai` in app.ts for every tenant, or the limit `ai.cost.microusd` of this one.',
    },
    alerts.to,
  )
}
