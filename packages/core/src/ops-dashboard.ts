import { audit, verifyAuditChain, type AuditVerification } from './audit'
import { resolveAuth } from './auth'
import { hasPermission, runWithContext, type Identity } from './context'
import { dbHealth, getPool, type DbHealth } from './db'
import { listErrorGroups, type ErrorGroup } from './error-groups'
import { FellowError, errors, toErrorBody } from './errors'
import { installedModules } from './lifecycle'
import { clientIp } from './middleware'
import { escapeHtml } from './page'
import { listJobs, queueStats, type QueueStats } from './queue'
import { getApp } from './registry'
import { listSchedules } from './schedule'
import { FELLOW_VERSION } from './version'
import { listWorkflows, type WorkflowRow } from './workflow'

export const OPS_DASHBOARD_PATH = '/__fellow/ops'
export const OPS_DASHBOARD_JSON_PATH = '/__fellow/ops.json'

/** `opsDashboard` in `defineApp`: built-in auth-protected Web Operations Dashboard. Off unless enabled. */
export interface OpsDashboardOptions {
  /** Enable `/__fellow/ops` and `/__fellow/ops.json`. Default: true when an object is provided. */
  enabled?: boolean
  /** Permission required to view the dashboard. Default: `'fellow.ops.view'`. Never public. */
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
  if (option === true) return { permission: 'fellow.ops.view', hours: 24 }
  if (option.enabled === false) return null
  return {
    permission: option.permission ?? 'fellow.ops.view',
    hours: Math.max(1, Math.min(720, option.hours ?? 24)),
  }
}

async function authorizeOps(request: Request, requestId: string, ip?: string): Promise<{ identity: Identity; hours: number }> {
  const config = resolveOpsConfig()
  if (!config) throw errors.notFound('ops.disabled', 'Operations dashboard is not enabled for this application.')
  const resolvedIp = clientIp(request, ip ?? (request as Request & { ip?: string }).ip)
  const { identity } = await resolveAuth(request, { ip: resolvedIp })
  if (!identity) throw errors.unauthenticated()
  if (!hasPermission(identity, config.permission)) {
    if (getApp().auditDenials !== false && identity.tenantId) {
      await runWithContext({ requestId, identity, tenantId: identity.tenantId }, () =>
        audit('access.denied', { outcome: 'denied', resource: { type: 'ops_dashboard', id: OPS_DASHBOARD_PATH }, data: { permission: config.permission } }),
      ).catch(() => {})
    }
    throw errors.forbidden(config.permission)
  }
  return { identity, hours: config.hours }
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

  if (!process.env.DATABASE_URL) {
    return {
      generatedAt: new Date().toISOString(),
      fellow: FELLOW_VERSION,
      bun: Bun.version,
      hours,
      viewer: { subject: identity.subject, tenantId: identity.tenantId },
      database: { configured: false, ok: false },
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
        const [aiRow] = (await runWithContext({ requestId: crypto.randomUUID(), identity, tenantId: identity.tenantId }, () =>
          getPool()`
            select count(*)::int as count, coalesce(sum(coalesce((data->'usage'->>'totalTokens')::bigint, 0)), 0)::bigint as tokens
            from fellow_audit
            where action = 'ai.run' and created_at >= now() - make_interval(hours => ${hours})
          `,
        )) as { count: number; tokens: string | number }[]
        if (aiRow) aiRuns = { count: aiRow.count, tokens: Number(aiRow.tokens) }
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
  }
}

/** Renders the self-contained, zero-script-dependency Operations Dashboard HTML. Every dynamic field is escaped. */
export function renderOpsDashboardHtml(s: OpsDashboardSnapshot): string {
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

  const table = (headers: string[], rows: string[][], empty: string) =>
    rows.length === 0
      ? `<p class="dim">${escapeHtml(empty)}</p>`
      : `<table><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Operations · Fellow Framework</title>
<style>
:root{color-scheme:light dark;--fg:#18181b;--bg:#fafafa;--card:#fff;--border:#e4e4e7;--muted:#71717a;--ok:#15803d;--warn:#b45309;--err:#b91c1c}
@media(prefers-color-scheme:dark){:root{--fg:#f4f4f5;--bg:#09090b;--card:#18181b;--border:#27272a;--muted:#a1a1aa;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);line-height:1.45}
main{max-width:72rem;margin:0 auto;padding:1.5rem}
header{display:flex;flex-wrap:wrap;gap:.75rem;align-items:baseline;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:1rem;margin-bottom:1.5rem}
h1{font-size:1.35rem;margin:0}h2{font-size:1rem;margin:0 0 .75rem}
.meta{font-size:.82rem;color:var(--muted)}.dim{color:var(--muted);font-size:.88rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr));gap:.75rem;margin-bottom:1.5rem}
.card{background:var(--card);border:1px solid var(--border);border-radius:.5rem;padding:1rem;margin-bottom:1rem}
.kpi{font-size:1.5rem;font-weight:700;margin:.25rem 0}
.badge{display:inline-block;padding:.15rem .5rem;border-radius:999px;font-size:.75rem;font-weight:600;border:1px solid var(--border)}
.badge.ok{color:var(--ok);border-color:var(--ok)}.badge.warn{color:var(--warn);border-color:var(--warn)}.badge.err{color:var(--err);border-color:var(--err)}
table{width:100%;border-collapse:collapse;font-size:.86rem}th,td{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--muted);font-weight:600}code{font-family:ui-monospace,SFMono-Regular,monospace;font-size:.82rem}
a{color:inherit}
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Fellow Operations</h1>
      <div class="meta">Fellow <code>${escapeHtml(s.fellow)}</code> · Bun <code>${escapeHtml(s.bun)}</code> · ${dbBadge} · Audit ${auditBadge}</div>
    </div>
    <div class="meta">Updated ${escapeHtml(s.generatedAt)} · <a href="${OPS_DASHBOARD_PATH}">Refresh</a> · <a href="${OPS_DASHBOARD_JSON_PATH}">JSON</a></div>
  </header>

  <section class="grid">
    <div class="card"><div class="meta">Live workers</div><div class="kpi">${s.workers.length}</div><div class="meta">${totalReady} job(s) ready</div></div>
    <div class="card"><div class="meta">Dead jobs</div><div class="kpi">${totalDead}</div><div class="meta"><code>fellow queue:retry --dead</code></div></div>
    <div class="card"><div class="meta">Errors (${s.hours}h)</div><div class="kpi">${s.errors.length}</div><div class="meta">${totalErrors} occurrence(s)</div></div>
    <div class="card"><div class="meta">Workflows / Schedules</div><div class="kpi">${s.workflows.length} / ${s.schedules.length}</div><div class="meta">${s.modules.length} module(s)</div></div>
    <div class="card"><div class="meta">Active DB Queries</div><div class="kpi">${s.activeQueries.length}</div><div class="meta">${s.aiRuns ? `${s.aiRuns.count} AI run(s) · ${s.aiRuns.tokens} tok` : 'AI audit n/a'}</div></div>
  </section>

  <section class="card">
    <h2>Active Database Queries</h2>
    ${table(
      ['PID', 'Duration (ms)', 'State', 'Wait Event', 'Query'],
      s.activeQueries.map((q) => [
        `<code>${q.pid}</code>`,
        q.durationMs >= 1000 ? `<span class="badge warn">${q.durationMs}</span>` : String(q.durationMs),
        `<code>${escapeHtml(q.state)}</code>`,
        `<code>${escapeHtml(q.waitEvent ?? '-')}</code>`,
        `<code>${escapeHtml(q.query)}</code>`,
      ]),
      'No active non-idle queries.',
    )}
    <p class="meta" style="margin-top:.5rem">Cancel a runaway query with <code>fellow ops:cancel &lt;pid&gt;</code>.</p>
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
      ['ID', 'Job', 'Queue', 'Attempts', 'Last Error'],
      s.deadJobs.map((j) => [
        `<code>${escapeHtml(j.id)}</code>`,
        `<code>${escapeHtml(j.name)}</code>`,
        `<code>${escapeHtml(j.queue)}</code>`,
        String(j.attempts),
        escapeHtml(j.lastError ?? '-'),
      ]),
      'No dead jobs.',
    )}
  </section>

  <section class="card">
    <h2>Durable Workflows</h2>
    ${table(
      ['ID', 'Workflow', 'Status', 'Version', 'Wake At', 'Updated'],
      s.workflows.map((w) => [
        `<code>${escapeHtml(w.id)}</code>`,
        `<code>${escapeHtml(w.name)}</code>`,
        `<span class="badge ${w.status === 'failed' ? 'err' : w.status === 'completed' ? 'ok' : 'warn'}">${escapeHtml(w.status)}</span>`,
        String(w.version),
        escapeHtml(w.wakeAt ?? '-'),
        escapeHtml(w.updatedAt),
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
</body>
</html>
`
}

/** `GET /__fellow/ops` (HTML) or `GET /__fellow/ops.json` (JSON): auth + permission gated operational dashboard. */
export async function opsDashboardHandler(request: Request, format: 'html' | 'json' = 'html', options: { ip?: string } = {}): Promise<Response> {
  const requestId = crypto.randomUUID()
  try {
    const { identity, hours } = await authorizeOps(request, requestId, options.ip)
    const snapshot = await collectOpsSnapshot(identity, hours)
    const headers: Record<string, string> = {
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex',
    }
    if (format === 'json') return Response.json(snapshot, { headers })
    return new Response(renderOpsDashboardHtml(snapshot), {
      headers: {
        ...headers,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    })
  } catch (cause) {
    const error = cause instanceof FellowError ? cause : new FellowError('internal.error', 'An unexpected error occurred.', { cause })
    return Response.json(
      toErrorBody(error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error, requestId),
      { status: error.status, headers: error.headers },
    )
  }
}
