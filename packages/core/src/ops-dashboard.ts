import { audit, verifyAuditChain, type AuditVerification } from './audit'
import { resolveAuth } from './auth'
import { ASK_AGAIN_MS, HEARTBEAT_MS } from './broadcast'
import { hasPermission, runWithContext, type Identity, type SessionInfo } from './context'
import { dbHealth, getPool, sql, type DbHealth } from './db'
import { listErrorGroups, type ErrorGroup } from './error-groups'
import { FellowError, errors, toErrorBody } from './errors'
import { answerHead } from './head'
import { installedModules } from './lifecycle'
import { log } from './logger'
import { getMetricsSnapshot, type MetricSummary, type MetricsSnapshot } from './metrics'
import { clientIp } from './middleware'
import { escapeHtml } from './page'
import { operationsState, type OperationsState } from './operations'
import type { Operations } from './operations-definition'
import { OPS_PERMISSION } from './permissions'
import { cancelJob, listJobs, queueStats, retryJob, type QueueStats } from './queue'
import { getApp } from './registry'
import { listSchedules } from './schedule'
import { timingSafeEqual } from './session'
import { FELLOW_VERSION } from './version'
import { cancelWorkflow, listWorkflows, type WorkflowRow } from './workflow'

export const OPS_DASHBOARD_PATH = '/__fellow/ops'
export const OPS_DASHBOARD_JSON_PATH = '/__fellow/ops.json'
export const OPS_DASHBOARD_STREAM_PATH = '/__fellow/ops/stream'
export const OPS_DASHBOARD_ACTION_PATH = '/__fellow/ops/action'

export type OpsActionType = 'job.retry' | 'job.cancel' | 'workflow.cancel' | 'query.cancel'

const ALLOWED_OPS_ACTIONS = new Set<OpsActionType>(['job.retry', 'job.cancel', 'workflow.cancel', 'query.cancel'])

/** `opsDashboard` in `defineApp`: built-in auth-protected Web Operations Dashboard. Off unless enabled. */
export interface OpsDashboardOptions {
  /** Enable `/__fellow/ops`, `/__fellow/ops.json`, `/__fellow/ops/stream`, and `/__fellow/ops/action`. Default: true when an object is provided. */
  enabled?: boolean
  /** Permission required to view and operate the dashboard. Default: `'fellow.ops.view'`. Never public. */
  permission?: string
  /** Window in hours for recent error groups. Default: 24. */
  hours?: number
}

export interface OpsDashboardSnapshot {
  generatedAt: string
  fellow: string
  bun: string
  hours: number
  viewer: { subject: string; tenantId: string | null }
  database: (DbHealth & { configured: boolean }) | { configured: false; ok: false }
  metrics: MetricsSnapshot
  queues: QueueStats[]
  workers: { id: string; host: string; queues: string[]; heartbeatAt: string }[]
  deadJobs: { id: string; name: string; queue: string; attempts: number; lastError: string | null }[]
  workflows: { id: string; name: string; status: WorkflowRow['status']; version: number; wakeAt: string | null; updatedAt: string }[]
  schedules: { name: string; cron: string; job: string; tenants: 'each' | 'none'; next: string }[]
  errors: {
    fingerprint: string
    count: number
    name: string
    message: string
    route: string | null
    location: string | null
    lastSeen: string
  }[]
  modules: { id: string; version: string; status: string }[]
  auditChain: AuditVerification | null
  activeQueries: ActiveQuery[]
  aiRuns: { count: number; tokens: number } | null
  /** `operations` of app.ts, and what the database shows of it. Null when it is not declared. */
  operations?: { declared: Operations; state: OperationsState | null } | null
}

export interface ActiveQuery {
  pid: number
  durationMs: number
  state: string
  waitEvent: string | null
  /** Truncated query text (never bound parameter values). */
  query: string
}

/** Lists active non-idle queries in the current database (excluding this call). */
export async function listActiveQueries(options: { minMs?: number; limit?: number } = {}): Promise<ActiveQuery[]> {
  const minMs = Math.max(0, options.minMs ?? 0)
  const limit = Math.max(1, Math.min(50, options.limit ?? 20))
  const rows = (await getPool()`
    select
      pid,
      greatest(0, round(extract(epoch from (now() - query_start)) * 1000))::int as duration_ms,
      coalesce(state, 'unknown') as state,
      wait_event,
      left(regexp_replace(coalesce(query, ''), '\s+', ' ', 'g'), 240) as query
    from pg_stat_activity
    where datname = current_database()
      and pid <> pg_backend_pid()
      and state is distinct from 'idle'
      and query_start is not null
      and extract(epoch from (now() - query_start)) * 1000 >= ${minMs}
    order by query_start asc
    limit ${limit}
  `) as { pid: number; duration_ms: number; state: string; wait_event: string | null; query: string }[]
  return rows.map((row) => ({
    pid: row.pid,
    durationMs: row.duration_ms,
    state: row.state,
    waitEvent: row.wait_event,
    query: row.query,
  }))
}

/** Cancels a single running query in the current database using `pg_cancel_backend`. Refuses self or foreign-DB PIDs. */
export async function cancelActiveQuery(pid: number): Promise<{ pid: number; canceled: boolean }> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new FellowError('ops.invalid_pid', 'Process id (pid) must be a positive integer.', { status: 400 })
  }
  const [row] = (await getPool()`
    select pg_cancel_backend(pid) as canceled
    from pg_stat_activity
    where pid = ${pid}
      and datname = current_database()
      and pid <> pg_backend_pid()
  `) as { canceled: boolean }[]
  if (!row) {
    throw new FellowError('ops.query_not_found', `No active query with pid ${pid} in the current database.`, { status: 404 })
  }
  return { pid, canceled: Boolean(row.canceled) }
}

function resolveOpsConfig(): { permission: string; hours: number } | null {
  const option = getApp().opsDashboard
  if (!option) return null
  if (option === true) return { permission: OPS_PERMISSION, hours: 24 }
  if (option.enabled === false) return null
  return {
    permission: option.permission ?? OPS_PERMISSION,
    hours: Math.max(1, Math.min(720, option.hours ?? 24)),
  }
}

async function authorizeOps(
  request: Request,
  requestId: string,
  ip?: string,
  seen = true,
): Promise<{ identity: Identity; session?: SessionInfo; hours: number }> {
  const config = resolveOpsConfig()
  if (!config) throw errors.notFound('ops.disabled', 'Operations dashboard is not enabled for this application.')
  const resolvedIp = clientIp(request, ip ?? (request as Request & { ip?: string }).ip)
  const { identity, session } = await resolveAuth(request, { ip: resolvedIp, seen })
  if (!identity) throw errors.unauthenticated()
  if (!hasPermission(identity, config.permission)) {
    if (getApp().auditDenials !== false && identity.tenantId) {
      await runWithContext({ requestId, identity, tenantId: identity.tenantId }, () =>
        audit('access.denied', { outcome: 'denied', resource: { type: 'ops_dashboard', id: OPS_DASHBOARD_PATH }, data: { permission: config.permission } }),
      ).catch(() => {})
    }
    throw errors.forbidden(config.permission)
  }
  return { identity, session, hours: config.hours }
}

/** Collects an operational snapshot (metadata only, never secrets or raw job payloads). */
export async function collectOpsSnapshot(identity: Identity, hours = 24): Promise<OpsDashboardSnapshot> {
  const schedules = listSchedules().map((entry) => ({
    name: entry.name,
    cron: entry.cron,
    job: entry.job,
    tenants: entry.tenants,
    next: entry.next.toISOString(),
  }))
  const registeredModules = getApp().modules.map((m) => ({ id: m.id, version: m.version, status: 'registered' }))
  const metrics = getMetricsSnapshot()
  const declared = getApp().operations

  if (!process.env.DATABASE_URL) {
    return {
      generatedAt: new Date().toISOString(),
      fellow: FELLOW_VERSION,
      bun: Bun.version,
      hours,
      viewer: { subject: identity.subject, tenantId: identity.tenantId },
      database: { configured: false, ok: false },
      metrics,
      queues: [],
      workers: [],
      deadJobs: [],
      workflows: [],
      schedules,
      errors: [],
      modules: registeredModules,
      auditChain: null,
      activeQueries: [],
      aiRuns: null,
      operations: declared ? { declared, state: null } : null,
    }
  }

  const health = await dbHealth()
  let queues: QueueStats[] = []
  let workers: OpsDashboardSnapshot['workers'] = []
  let deadJobs: OpsDashboardSnapshot['deadJobs'] = []
  let workflows: OpsDashboardSnapshot['workflows'] = []
  let errorGroups: ErrorGroup[] = []
  let modules = registeredModules
  let auditChain: AuditVerification | null = null
  let activeQueries: ActiveQuery[] = []
  let aiRuns: OpsDashboardSnapshot['aiRuns'] = null
  let operations: OpsDashboardSnapshot['operations'] = declared ? { declared, state: null } : null

  if (health.ok) {
    try {
      const stats = await queueStats()
      queues = stats.queues
      workers = stats.workers.map((w) => ({
        id: w.id,
        host: w.host,
        queues: w.queues,
        heartbeatAt: new Date(w.heartbeat_at).toISOString(),
      }))
    } catch {}
    try {
      const dead = await listJobs({ status: 'dead', limit: 20 })
      deadJobs = dead.map((j) => ({
        id: String(j.id),
        name: j.name,
        queue: j.queue,
        attempts: j.attempts,
        lastError: j.last_error ? String(j.last_error).slice(0, 240) : null,
      }))
    } catch {}
    try {
      const rows = await listWorkflows({ limit: 20 })
      workflows = rows.map((w) => ({
        id: w.id,
        name: w.name,
        status: w.status,
        version: w.version,
        wakeAt: w.wake_at ? new Date(w.wake_at).toISOString() : null,
        updatedAt: new Date(w.updated_at).toISOString(),
      }))
    } catch {}
    try {
      errorGroups = await listErrorGroups({ sinceHours: hours, limit: 25 })
    } catch {}
    try {
      const installed = await installedModules()
      if (installed.length > 0) modules = installed.map((m) => ({ id: m.id, version: m.version, status: m.status }))
    } catch {}
    if (identity.tenantId) {
      try {
        auditChain = await runWithContext({ requestId: crypto.randomUUID(), identity, tenantId: identity.tenantId }, () => verifyAuditChain())
      } catch {}
      try {
        const [aiRow] = await runWithContext({ requestId: crypto.randomUUID(), identity, tenantId: identity.tenantId }, () =>
          sql<{ count: number; tokens: string | number }>`
            select count(*)::int as count, coalesce(sum(coalesce((data->'usage'->>'totalTokens')::bigint, 0)), 0)::bigint as tokens
            from fellow_audit_log
            where action = 'ai.run' and created_at >= now() - make_interval(hours => ${hours})
          `,
        )
        if (aiRow) aiRuns = { count: aiRow.count, tokens: Number(aiRow.tokens) }
      } catch {}
    }
    if (declared) {
      try {
        operations = { declared, state: await operationsState(declared, identity.tenantId) }
      } catch {}
    }
    try {
      activeQueries = await listActiveQueries({ minMs: 0, limit: 20 })
    } catch {}
  }

  return {
    generatedAt: new Date().toISOString(),
    fellow: FELLOW_VERSION,
    bun: Bun.version,
    hours,
    viewer: { subject: identity.subject, tenantId: identity.tenantId },
    database: { ...health, configured: true },
    metrics,
    queues,
    workers,
    deadJobs,
    workflows,
    schedules,
    errors: errorGroups.map((g) => ({
      fingerprint: g.fingerprint,
      count: g.count,
      name: g.name,
      message: g.message.slice(0, 240),
      route: g.route,
      location: g.location,
      lastSeen: new Date(g.last_seen).toISOString(),
    })),
    modules,
    auditChain,
    activeQueries,
    aiRuns,
    operations,
  }
}

/** Renders a pure server-side inline SVG sparkline with zero external assets. */
export function renderSparklineSvg(values: number[], label: string): string {
  const safeLabel = escapeHtml(label)
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0)
  if (clean.length === 0) {
    return `<svg class="spark" viewBox="0 0 120 28" role="img" aria-label="${safeLabel} (no samples)"><line x1="2" y1="24" x2="118" y2="24" stroke="currentColor" stroke-opacity="0.25" stroke-width="1"/></svg>`
  }
  const max = Math.max(...clean, 1)
  const min = Math.min(...clean, 0)
  const span = Math.max(max - min, 0.001)
  const points =
    clean.length === 1
      ? `2,${(24 - ((clean[0]! - min) / span) * 20).toFixed(1)} 118,${(24 - ((clean[0]! - min) / span) * 20).toFixed(1)}`
      : clean
          .map((value, index) => {
            const x = 2 + (index / (clean.length - 1)) * 116
            const y = 24 - ((value - min) / span) * 20
            return `${x.toFixed(1)},${y.toFixed(1)}`
          })
          .join(' ')
  return `<svg class="spark" viewBox="0 0 120 28" role="img" aria-label="${safeLabel}"><title>${safeLabel}</title><polyline fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round" points="${points}"/></svg>`
}

/** What `operations` declares in app.ts, beside what the database shows of it. */
function renderOperations({ operations, generatedAt }: OpsDashboardSnapshot): string {
  if (!operations) return ''
  const { declared, state } = operations
  const at = (date: Date) => `${new Date(date).toISOString().slice(0, 16).replace('T', ' ')} UTC`
  const row = (name: string, asked: string, seen: string) => `<tr><td>${name}</td><td>${escapeHtml(asked)}</td><td>${seen}</td></tr>`
  const unread = '<span class="dim">not read</span>'
  const backup = () => {
    if (!state?.backup) return unread
    const { last, kept, attempt, lateAt } = state.backup
    const late = new Date(lateAt) < new Date(generatedAt)
    return `<span class="badge ${late ? 'err' : last ? 'ok' : 'warn'}">${last ? at(last.startedAt) : 'no verified copy'}</span> ${kept} kept${attempt?.error ? ` · last attempt failed: ${escapeHtml(attempt.error)}` : ''}`
  }
  const when: NonNullable<Operations['alerts']>['when'] = declared.alerts?.when ?? {}
  const conditions = [
    ...(when.backupOlderThan ? [`backup older than ${when.backupOlderThan}`] : []),
    ...(when.queueWaiting ? [`job waiting for ${when.queueWaiting}`] : []),
    ...(when.errorRate ? [`${Number((when.errorRate * 100).toFixed(1))}% of requests failing`] : []),
  ]
  return `<section class="card">
    <h2>Backup, Alerts &amp; Cost</h2>
    <table><thead><tr><th></th><th>Declared in app.ts</th><th>Seen</th></tr></thead><tbody>
    ${declared.backup ? row('Backup', `every ${declared.backup.every}, kept for ${declared.backup.keep}`, backup()) : ''}
    ${declared.alerts ? row('Alerts', `${conditions.join(', ')} → ${declared.alerts.to.join(', ')}`, state ? state.alerts.map((alert) => `<span class="badge err">${escapeHtml(alert.title)}</span> since ${at(alert.startedAt)}, last seen ${at(alert.seenAt)}${alert.notifiedAt ? '' : ' · nobody was told yet'}`).join('<br>') || '<span class="badge ok">none open</span>' : unread) : ''}
    ${declared.budget?.ai ? row('AI', `US$ ${declared.budget.ai.perTenantMonthlyUsd} per tenant and month`, 'enforced before each run') : ''}
    </tbody></table>
  </section>
`
}

/** Renders the self-contained Operations Dashboard HTML with inline SVG sparklines, CSP nonce script, SSE live updates and CSRF-protected actions. */
export function renderOpsDashboardHtml(
  s: OpsDashboardSnapshot,
  options: { nonce?: string; csrfToken?: string } = {},
): string {
  const totalReady = s.queues.reduce((sum, q) => sum + q.ready, 0)
  const totalDead = s.queues.reduce((sum, q) => sum + q.dead, 0)
  const totalErrors = s.errors.reduce((sum, e) => sum + e.count, 0)
  const dbBadge = !s.database.configured
    ? '<span class="badge dim">stateless (no DB)</span>'
    : !s.database.ok
      ? `<span class="badge err">unreachable</span>`
      : s.database.bypassesRls
        ? `<span class="badge err">PG ${escapeHtml(s.database.serverVersion)} · BYPASSES RLS</span>`
        : `<span class="badge ok">PG ${escapeHtml(s.database.serverVersion)} · RLS enforced (${s.database.latencyMs ?? 0} ms)</span>`
  const auditBadge = !s.auditChain
    ? '<span class="badge dim">n/a</span>'
    : s.auditChain.ok
      ? `<span class="badge ok">valid (${s.auditChain.entries} entries)</span>`
      : `<span class="badge err">BROKEN at ${escapeHtml(s.auditChain.brokenAt?.id ?? '?')} (${escapeHtml(s.auditChain.brokenAt?.reason ?? '')})</span>`

  const metricCard = (title: string, m: MetricSummary) => `
    <div class="card">
      <div class="meta">${escapeHtml(title)} (${Math.round(s.metrics.windowMs / 60_000)}m)</div>
      <div class="kpi">${m.p95.toFixed(1)} ms <span class="meta">p95</span></div>
      ${renderSparklineSvg(m.samples, `${title} latency sparkline`)}
      <div class="meta">p50 ${m.p50.toFixed(1)} · p99 ${m.p99.toFixed(1)} ms · ${m.perMinute.toFixed(1)}/min · ${m.errorRate.toFixed(1)}% err</div>
    </div>`

  const table = (headers: string[], rows: string[][], empty: string) =>
    rows.length === 0
      ? `<p class="dim">${escapeHtml(empty)}</p>`
      : `<table><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`

  const nonceAttr = options.nonce ? ` nonce="${escapeHtml(options.nonce)}"` : ''
  const csrfMeta = options.csrfToken ? `<meta name="fellow-ops-csrf" content="${escapeHtml(options.csrfToken)}">` : ''

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${csrfMeta}
<title>Operations · Fellow Framework</title>
<style>
:root{color-scheme:light dark;--fg:#18181b;--bg:#fafafa;--card:#fff;--border:#e4e4e7;--muted:#71717a;--ok:#15803d;--warn:#b45309;--err:#b91c1c;--accent:#2563eb}
@media(prefers-color-scheme:dark){:root{--fg:#f4f4f5;--bg:#09090b;--card:#18181b;--border:#27272a;--muted:#a1a1aa;--ok:#4ade80;--warn:#fbbf24;--err:#f87171;--accent:#60a5fa}}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);line-height:1.45}
main{max-width:74rem;margin:0 auto;padding:1.5rem}
header{display:flex;flex-wrap:wrap;gap:.75rem;align-items:baseline;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:1rem;margin-bottom:1.5rem}
h1{font-size:1.35rem;margin:0}h2{font-size:1rem;margin:0 0 .75rem}
.meta{font-size:.82rem;color:var(--muted)}.dim{color:var(--muted);font-size:.88rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr));gap:.75rem;margin-bottom:1rem}
.card{background:var(--card);border:1px solid var(--border);border-radius:.5rem;padding:1rem;margin-bottom:1rem}
.kpi{font-size:1.4rem;font-weight:700;margin:.2rem 0}
.spark{display:block;width:100%;height:2rem;color:var(--accent);margin:.25rem 0}
.badge{display:inline-block;padding:.15rem .5rem;border-radius:999px;font-size:.75rem;font-weight:600;border:1px solid var(--border)}
.badge.ok{color:var(--ok);border-color:var(--ok)}.badge.warn{color:var(--warn);border-color:var(--warn)}.badge.err{color:var(--err);border-color:var(--err)}
button.ops-btn{font:inherit;font-size:.75rem;padding:.2rem .55rem;border-radius:.35rem;border:1px solid var(--border);background:transparent;color:var(--fg);cursor:pointer}
button.ops-btn:hover{border-color:var(--accent)}button.ops-btn:disabled{opacity:.5;cursor:not-allowed}
table{width:100%;border-collapse:collapse;font-size:.86rem}th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--muted);font-weight:600}code{font-family:ui-monospace,SFMono-Regular,monospace;font-size:.82rem}
a{color:inherit}
#ops-toast{font-size:.8rem;min-height:1.2rem;margin-bottom:.75rem;color:var(--muted)}
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Fellow Operations</h1>
      <div class="meta">Fellow <code>${escapeHtml(s.fellow)}</code> · Bun <code>${escapeHtml(s.bun)}</code> · ${dbBadge} · Audit ${auditBadge}</div>
    </div>
    <div class="meta">
      <span id="ops-live-status" class="badge dim">snapshot</span>
      <button type="button" id="ops-live-toggle" class="ops-btn">Live SSE</button>
      Updated <span id="ops-updated">${escapeHtml(s.generatedAt)}</span> ·
      <a href="${OPS_DASHBOARD_PATH}">Refresh</a> ·
      <a href="${OPS_DASHBOARD_JSON_PATH}">JSON</a>
    </div>
  </header>
  <div id="ops-toast" aria-live="polite"></div>

  <section class="grid">
    <div class="card"><div class="meta">Live workers</div><div class="kpi" id="kpi-workers">${s.workers.length}</div><div class="meta" id="kpi-ready">${totalReady} job(s) ready</div></div>
    <div class="card"><div class="meta">Dead jobs</div><div class="kpi" id="kpi-dead">${totalDead}</div><div class="meta"><code>fellow queue:retry --dead</code></div></div>
    <div class="card"><div class="meta">Errors (${s.hours}h)</div><div class="kpi" id="kpi-errors">${s.errors.length}</div><div class="meta" id="kpi-errors-total">${totalErrors} occurrence(s)</div></div>
    <div class="card"><div class="meta">Workflows / Schedules</div><div class="kpi" id="kpi-workflows">${s.workflows.length} / ${s.schedules.length}</div><div class="meta">${s.modules.length} module(s)</div></div>
    <div class="card"><div class="meta">Active DB Queries</div><div class="kpi" id="kpi-queries">${s.activeQueries.length}</div><div class="meta" id="kpi-ai">${s.aiRuns ? `${s.aiRuns.count} AI run(s) · ${s.aiRuns.tokens} tok` : 'AI audit n/a'}</div></div>
  </section>

  <section class="grid">
    ${metricCard('HTTP Requests', s.metrics.requests)}
    ${metricCard('DB Queries', s.metrics.queries)}
    ${metricCard('Jobs', s.metrics.jobs)}
    ${metricCard('Outbound HTTP', s.metrics.outbound)}
  </section>

  ${renderOperations(s)}
  <section class="card">
    <h2>Active Database Queries</h2>
    ${table(
      ['PID', 'Duration (ms)', 'State', 'Wait Event', 'Query', 'Action'],
      s.activeQueries.map((q) => [
        `<code>${q.pid}</code>`,
        q.durationMs >= 1000 ? `<span class="badge warn">${q.durationMs}</span>` : String(q.durationMs),
        `<code>${escapeHtml(q.state)}</code>`,
        `<code>${escapeHtml(q.waitEvent ?? '-')}</code>`,
        `<code>${escapeHtml(q.query)}</code>`,
        `<button type="button" class="ops-btn" data-ops-action="query.cancel" data-ops-id="${escapeHtml(String(q.pid))}">Cancel</button>`,
      ]),
      'No active non-idle queries.',
    )}
    <p class="meta" style="margin-top:.5rem">Diagnostics channel: <code>${s.metrics.diagnosticsChannelActive ? 'active' : 'inactive'}</code> · CLI fallback: <code>fellow ops:cancel &lt;pid&gt;</code>.</p>
  </section>

  <section class="card">
    <h2>Queues &amp; Workers</h2>
    ${table(
      ['Queue', 'Pending', 'Ready', 'Running', 'Dead', 'Oldest Ready (s)'],
      s.queues.map((q) => [
        `<code>${escapeHtml(q.queue)}</code>`,
        String(q.pending),
        String(q.ready),
        String(q.running),
        q.dead > 0 ? `<span class="badge err">${q.dead}</span>` : '0',
        String(q.oldestReadySeconds ?? 0),
      ]),
      'No queued jobs recorded.',
    )}
    ${
      s.workers.length
        ? `<p class="meta" style="margin-top:.75rem">Workers: ${s.workers.map((w) => `<code>${escapeHtml(w.id)}</code> (${escapeHtml(w.host)}, ${escapeHtml(w.queues.join(','))})`).join(' · ')}</p>`
        : ''
    }
  </section>

  <section class="card">
    <h2>Error Groups (last ${s.hours}h)</h2>
    ${table(
      ['Fingerprint', 'Count', 'Route', 'Message', 'Last Seen'],
      s.errors.map((e) => [
        `<code>${escapeHtml(e.fingerprint)}</code>`,
        String(e.count),
        `<code>${escapeHtml(e.route ?? '-')}</code>`,
        escapeHtml(e.message),
        escapeHtml(e.lastSeen),
      ]),
      'No unexpected error groups in this window.',
    )}
  </section>

  <section class="card">
    <h2>Dead Jobs</h2>
    ${table(
      ['ID', 'Job', 'Queue', 'Attempts', 'Last Error', 'Action'],
      s.deadJobs.map((j) => [
        `<code>${escapeHtml(j.id)}</code>`,
        `<code>${escapeHtml(j.name)}</code>`,
        `<code>${escapeHtml(j.queue)}</code>`,
        String(j.attempts),
        escapeHtml(j.lastError ?? '-'),
        `<button type="button" class="ops-btn" data-ops-action="job.retry" data-ops-id="${escapeHtml(j.id)}">Retry</button>`,
      ]),
      'No dead jobs.',
    )}
  </section>

  <section class="card">
    <h2>Durable Workflows</h2>
    ${table(
      ['ID', 'Workflow', 'Status', 'Version', 'Wake At', 'Updated', 'Action'],
      s.workflows.map((w) => [
        `<code>${escapeHtml(w.id)}</code>`,
        `<code>${escapeHtml(w.name)}</code>`,
        `<span class="badge ${w.status === 'failed' ? 'err' : w.status === 'completed' ? 'ok' : 'warn'}">${escapeHtml(w.status)}</span>`,
        String(w.version),
        escapeHtml(w.wakeAt ?? '-'),
        escapeHtml(w.updatedAt),
        ['completed', 'failed', 'cancelled'].includes(w.status)
          ? '<span class="dim">-</span>'
          : `<button type="button" class="ops-btn" data-ops-action="workflow.cancel" data-ops-id="${escapeHtml(w.id)}">Cancel</button>`,
      ]),
      'No workflows recorded.',
    )}
  </section>

  <section class="card">
    <h2>Cron Schedules &amp; Modules</h2>
    ${table(
      ['Schedule', 'Cron', 'Job', 'Tenants', 'Next Run'],
      s.schedules.map((sc) => [
        `<code>${escapeHtml(sc.name)}</code>`,
        `<code>${escapeHtml(sc.cron)}</code>`,
        `<code>${escapeHtml(sc.job)}</code>`,
        escapeHtml(sc.tenants),
        escapeHtml(sc.next),
      ]),
      'No schedules registered.',
    )}
    <p class="meta" style="margin-top:.75rem">Modules: ${s.modules.map((m) => `<code>${escapeHtml(m.id)}@${escapeHtml(m.version)}</code> (${escapeHtml(m.status)})`).join(' · ') || 'none'}</p>
  </section>
</main>
<script${nonceAttr}>
(() => {
  const toast = document.getElementById('ops-toast');
  const csrfMeta = document.querySelector('meta[name="fellow-ops-csrf"]');
  const csrf = csrfMeta ? csrfMeta.getAttribute('content') : '';
  const liveBtn = document.getElementById('ops-live-toggle');
  const liveStatus = document.getElementById('ops-live-status');
  let es = null;

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(text);
  };

  if (liveBtn) {
    liveBtn.addEventListener('click', () => {
      if (es) {
        es.close();
        es = null;
        liveBtn.textContent = 'Live SSE';
        if (liveStatus) { liveStatus.textContent = 'snapshot'; liveStatus.className = 'badge dim'; }
        return;
      }
      es = new EventSource('${OPS_DASHBOARD_STREAM_PATH}');
      liveBtn.textContent = 'Pause SSE';
      if (liveStatus) { liveStatus.textContent = 'connecting'; liveStatus.className = 'badge warn'; }
      es.addEventListener('snapshot', (ev) => {
        try {
          const s = JSON.parse(ev.data);
          setText('ops-updated', s.generatedAt);
          setText('kpi-workers', s.workers.length);
          setText('kpi-ready', s.queues.reduce((sum, q) => sum + q.ready, 0) + ' job(s) ready');
          setText('kpi-dead', s.queues.reduce((sum, q) => sum + q.dead, 0));
          setText('kpi-errors', s.errors.length);
          setText('kpi-errors-total', s.errors.reduce((sum, e) => sum + e.count, 0) + ' occurrence(s)');
          setText('kpi-workflows', s.workflows.length + ' / ' + s.schedules.length);
          setText('kpi-queries', s.activeQueries.length);
          if (s.aiRuns) setText('kpi-ai', s.aiRuns.count + ' AI run(s) · ' + s.aiRuns.tokens + ' tok');
          if (liveStatus) { liveStatus.textContent = 'live'; liveStatus.className = 'badge ok'; }
        } catch {}
      });
      es.onerror = () => {
        if (liveStatus) { liveStatus.textContent = 'reconnecting'; liveStatus.className = 'badge err'; }
      };
    });
  }

  document.addEventListener('click', async (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const action = target.getAttribute('data-ops-action');
    const id = target.getAttribute('data-ops-id');
    if (!action || !id) return;
    target.disabled = true;
    try {
      const headers = { 'content-type': 'application/json' };
      if (csrf) headers['x-csrf-token'] = csrf;
      const res = await fetch('${OPS_DASHBOARD_ACTION_PATH}', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action, id }),
      });
      const body = await res.json().catch(() => ({}));
      if (toast) toast.textContent = res.ok ? 'Done: ' + action + ' ' + id : 'Error: ' + (body?.error?.message || res.status);
    } catch (err) {
      if (toast) toast.textContent = 'Request failed: ' + String(err);
    } finally {
      target.disabled = false;
    }
  });
})();
</script>
</body>
</html>
`
}

function errorResponse(cause: unknown, requestId: string): Response {
  const error = cause instanceof FellowError ? cause : new FellowError('internal.error', 'An unexpected error occurred.', { cause })
  return Response.json(
    toErrorBody(error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error, requestId),
    { status: error.status, headers: error.headers },
  )
}

/** `GET /__fellow/ops` (HTML) or `GET /__fellow/ops.json` (JSON): auth + permission gated operational dashboard. */
export async function opsDashboardHandler(request: Request, format: 'html' | 'json' = 'html', options: { ip?: string } = {}): Promise<Response> {
  const requestId = crypto.randomUUID()
  try {
    const { identity, session, hours } = await authorizeOps(request, requestId, options.ip)
    const snapshot = await collectOpsSnapshot(identity, hours)
    const headers: Record<string, string> = {
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex',
    }
    if (format === 'json') return Response.json(snapshot, { headers })
    const nonce = crypto.randomUUID().replace(/-/g, '')
    return new Response(renderOpsDashboardHtml(snapshot, { nonce, csrfToken: session?.csrf }), {
      headers: {
        ...headers,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'`,
      },
    })
  } catch (cause) {
    return errorResponse(cause, requestId)
  }
}

/**
 * `GET /__fellow/ops/stream`: auth + permission gated Server-Sent Events stream of live operational snapshots. Who is
 * looking is asked again every minute, as another request would, and the stream ends when they may not any more.
 */
export async function opsDashboardStreamHandler(
  request: Request,
  options: { ip?: string; intervalMs?: number; heartbeatMs?: number; askAgainMs?: number } = {},
): Promise<Response> {
  const requestId = crypto.randomUUID()
  try {
    let { identity, hours } = await authorizeOps(request, requestId, options.ip)
    let asked = performance.now()
    ;(request as Request & { runtime?: { bun?: { server?: { timeout(req: Request, seconds: number): void } } } }).runtime?.bun?.server?.timeout(request, 0)
    const encoder = new TextEncoder()
    const intervalMs = Math.max(1_000, Math.min(60_000, options.intervalMs ?? 5_000))
    const heartbeatMs = Math.max(1_000, options.heartbeatMs ?? HEARTBEAT_MS)
    let closed = false
    let pollTimer: ReturnType<typeof setInterval> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let inFlight = false

    const close = () => {
      if (closed) return
      closed = true
      clearInterval(pollTimer)
      clearInterval(pingTimer)
      request.signal.removeEventListener('abort', close)
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            close()
          }
        }
        const pushSnapshot = async () => {
          if (closed || inFlight) return
          inFlight = true
          try {
            if (performance.now() - asked >= (options.askAgainMs ?? ASK_AGAIN_MS)) {
              const again = await authorizeOps(request, requestId, options.ip, false).catch((cause: unknown) => {
                // A database that did not answer says nothing about the person.
                if (cause instanceof FellowError && cause.status < 500) return null
                throw cause
              })
              if (!again) {
                close()
                return controller.close()
              }
              ;({ identity, hours } = again)
              asked = performance.now()
            }
            const snapshot = await collectOpsSnapshot(identity, hours)
            send(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`)
          } catch {
            send('event: error\ndata: {"error":"snapshot_failed"}\n\n')
          } finally {
            inFlight = false
          }
        }
        request.signal.addEventListener('abort', close, { once: true })
        await pushSnapshot()
        if (closed) return
        pollTimer = setInterval(() => {
          void pushSnapshot()
        }, intervalMs)
        pingTimer = setInterval(() => send(': ping\n\n'), heartbeatMs)
      },
      cancel() {
        close()
      },
    })

    return answerHead(request, new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'private, no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-robots-tag': 'noindex',
      },
    }))
  } catch (cause) {
    return errorResponse(cause, requestId)
  }
}

/** `POST /__fellow/ops/action`: auth + permission + CSRF gated, audited operational action endpoint. */
export async function opsDashboardActionHandler(request: Request, options: { ip?: string } = {}): Promise<Response> {
  const requestId = crypto.randomUUID()
  try {
    if (request.method !== 'POST') {
      throw new FellowError('ops.method_not_allowed', 'Use POST for operations actions.', { status: 405, headers: { allow: 'POST' } })
    }
    const { identity, session } = await authorizeOps(request, requestId, options.ip)
    if (session) {
      const token = request.headers.get('x-csrf-token') ?? request.headers.get('x-xsrf-token')
      if (!token || !timingSafeEqual(token, session.csrf)) throw errors.csrf()
    }
    let body: { action?: unknown; id?: unknown }
    try {
      body = (await request.json()) as { action?: unknown; id?: unknown }
    } catch {
      throw new FellowError('request.malformed_body', 'Request body is not valid JSON.', { status: 400 })
    }
    const action = typeof body?.action === 'string' ? (body.action as OpsActionType) : null
    const id = typeof body?.id === 'string' || typeof body?.id === 'number' ? String(body.id).trim() : ''
    if (!action || !ALLOWED_OPS_ACTIONS.has(action)) {
      throw new FellowError('ops.invalid_action', 'Unsupported operations action.', { status: 400 })
    }
    if (!id) {
      throw new FellowError('ops.invalid_id', 'Action target id is required.', { status: 400 })
    }

    let result: unknown
    if (action === 'job.retry') {
      result = { retried: await retryJob(id) }
    } else if (action === 'job.cancel') {
      result = { cancelled: await cancelJob(id) }
    } else if (action === 'workflow.cancel') {
      await cancelWorkflow(id)
      result = { cancelled: true }
    } else {
      if (!/^\d+$/.test(id)) throw new FellowError('ops.invalid_pid', 'Process id (pid) must be a positive integer.', { status: 400 })
      result = await cancelActiveQuery(Number(id))
    }

    log.info('ops.action', { requestId, action, targetId: id, actor: identity.subject, tenantId: identity.tenantId })
    if (identity.tenantId) {
      await runWithContext({ requestId, identity, tenantId: identity.tenantId }, () =>
        audit('ops.action', { outcome: 'success', resource: { type: 'ops_action', id }, data: { action } }),
      ).catch(() => {})
    }
    return Response.json(
      { ok: true, action, id, result },
      { headers: { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' } },
    )
  } catch (cause) {
    return errorResponse(cause, requestId)
  }
}
