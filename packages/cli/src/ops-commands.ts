import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import {
  FELLOW_VERSION,
  cancelActiveQuery,
  cancelJob,
  cancelWorkflow,
  closeDb,
  dbHealth,
  findErrorGroup,
  getPool,
  getWorkflow,
  listActiveQueries,
  listErrorGroups,
  listJobs,
  listSchedules,
  listWorkflows,
  queueStats,
  resumeOverdueWorkflows,
  retryJob,
  runAsTenant,
  runDueSchedules,
  dispatchDailyRetention,
  runJobs,
  signalWorkflow,
  sql,
  startWorker,
  type Diagnostic,
  type ErrorGroup,
  type JobRow,
  type WorkflowStatus,
} from '@fellowframework/core'
import { bootProject, buildIntelligence, loadProject, migrationStatus } from '@fellowframework/core/project'
import { fileDigest, findApproval } from './agent/approvals'
import { buildItems, search } from './agent/search'
import { EXIT, UsageError, paint, requireArg, type Command, type CommandResult } from './runtime'

async function withDb(fn: () => Promise<CommandResult>): Promise<CommandResult> {
  try {
    return await fn()
  } finally {
    await closeDb()
  }
}

const JOB_STATUSES = ['pending', 'running', 'completed', 'dead', 'cancelled'] as const
const WORKFLOW_STATUSES = ['running', 'sleeping', 'waiting', 'completed', 'failed', 'cancelled'] as const
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const statusColor = (status: string) =>
  ['completed', 'ok'].includes(status) ? paint.green(status) : ['dead', 'failed', 'cancelled'].includes(status) ? paint.red(status) : paint.yellow(status)

const jobLine = (job: JobRow) =>
  `${String(job.id).padStart(6)} ${statusColor(job.status).padEnd(19)} ${job.name.padEnd(32)} ${paint.dim(`${job.queue} · ${job.attempts}/${job.max_attempts} · ${new Date(job.run_at).toISOString()}`)}${job.last_error ? `\n         ${paint.red(job.last_error.slice(0, 200))}` : ''}`

// ── Diagnose ──────────────────────────────────────────────────────────────────────────────────

interface Finding {
  kind: 'error' | 'job' | 'workflow' | 'event' | 'audit'
  summary: string
  data: unknown
}

/** Known failure signatures and what usually causes them. */
const CAUSES: { pattern: RegExp; cause: string; next: string }[] = [
  { pattern: /relation "[^"]+" does not exist|column "[^"]+" does not exist/i, cause: 'The code expects a table or column that the database does not have: a migration is pending or was not written.', next: 'Run `fellow doctor` (migrations) and `fellow migrate`.' },
  { pattern: /row-level security|violates row-level security/i, cause: 'A write ran without a tenant, or for a different tenant than the row carries.', next: 'Run the code inside the request or job tenant context; insert `tenant_id = useTenant()`.' },
  { pattern: /permission denied for (table|schema|sequence)/i, cause: 'The application role lacks a grant on an object created by another role.', next: 'Create objects with the application role through migrations, or add the grant in a new migration.' },
  { pattern: /ECONNREFUSED|ENOTFOUND|connection (refused|closed|terminated)/i, cause: 'A service the code depends on is unreachable (database, Redis, SMTP or an external API).', next: 'Run `fellow doctor` and check the service configuration in .env.' },
  { pattern: /timed out|timeout/i, cause: 'The operation took longer than its limit (job timeout, external call or a slow query).', next: 'Look for `db.slow_query` in the logs; raise the job `timeout` or split the work into steps.' },
  { pattern: /Its worker stopped before the end/i, cause: 'The process that ran the job ended without finishing it: out of memory, `process.exit`, or a deploy that did not wait. A job declared `once` is then left for a person to decide.', next: 'Check what the job already did, and then `fellow queue:retry <id>`. If it happens again, run the job alone and look at the memory of the worker.' },
  { pattern: /No durable consumer/i, cause: 'The worker that ran the delivery did not load the module listener (old release or a module missing from the worker).', next: 'Deploy the same release to web and workers; run `fellow queue:retry --dead`.' },
  { pattern: /workflow\.version_missing|version \d+ is not deployed/i, cause: 'A running workflow was started with a version that this release no longer contains.', next: 'Keep old workflow versions deployed until their instances finish.' },
  { pattern: /contract\.output_invalid|output.*contract/i, cause: 'The handler returned data that violates the route output schema.', next: 'Compare the handler result with the `output` schema of the route.' },
  { pattern: /duplicate key value/i, cause: 'A unique constraint rejected a duplicate: a retried operation without an idempotency key, or a race.', next: 'Make the operation idempotent (`idempotent: true`, `once()` or `on conflict`).' },
]

function causesFor(texts: string[]): { cause: string; next: string }[] {
  const joined = texts.join('\n')
  return CAUSES.filter((entry) => entry.pattern.test(joined)).map(({ cause, next }) => ({ cause, next }))
}

async function diagnose(root: string, id: string): Promise<CommandResult> {
  const findings: Finding[] = []
  let tenantId: string | null = null
  let requestId: string | null = null
  const texts: string[] = []
  const locations: string[] = []
  let route: string | null = null

  const group: ErrorGroup | null = await findErrorGroup(id)
  if (group) {
    findings.push({ kind: 'error', summary: `${group.name}: ${group.message} (${group.count}× · last ${new Date(group.last_seen).toISOString()})`, data: group })
    tenantId = group.last_tenant_id
    requestId = group.last_request_id
    route = group.route
    texts.push(group.message, group.stack ?? '')
    if (group.location) locations.push(group.location)
  }
  if (/^\d+$/.test(id)) {
    const [job] = (await getPool()`select * from fellow_jobs where id = ${id}`) as JobRow[]
    if (job) {
      findings.push({ kind: 'job', summary: `job ${job.id} ${job.name}: ${job.status} after ${job.attempts}/${job.max_attempts} attempt(s)`, data: job })
      tenantId ??= job.tenant_id
      requestId ??= job.envelope?.requestId ?? null
      route ??= `job:${job.name}`
      if (job.last_error) texts.push(job.last_error)
    }
  }
  if (UUID.test(id)) {
    const workflow = await getWorkflow(id).catch(() => null)
    if (workflow) {
      const failed = workflow.steps.filter((step) => step.status === 'failed')
      findings.push({ kind: 'workflow', summary: `workflow ${workflow.name}@${workflow.version}: ${workflow.status}${workflow.waiting_for ? ` (waiting for ${workflow.waiting_for})` : ''}, ${workflow.steps.length} step(s)`, data: workflow })
      tenantId ??= workflow.tenant_id
      requestId ??= workflow.envelope?.requestId ?? null
      route ??= `workflow:${workflow.name}`
      texts.push(workflow.error ?? '', ...failed.map((step) => step.error ?? ''))
    }
  }
  // Everything the same request produced: jobs, events and audit entries.
  const request = requestId ?? (findings.length === 0 ? id : null)
  if (request) {
    const jobs = (await getPool()`select * from fellow_jobs where envelope->>'requestId' = ${request} order by id limit 20`) as JobRow[]
    for (const job of jobs) {
      if (findings.some((finding) => finding.kind === 'job' && (finding.data as JobRow).id === job.id)) continue
      findings.push({ kind: 'job', summary: `job ${job.id} ${job.name}: ${job.status}${job.last_error ? ` · ${job.last_error.slice(0, 120)}` : ''}`, data: job })
      tenantId ??= job.tenant_id
      if (job.last_error) texts.push(job.last_error)
    }
    const events = (await getPool()`select id, name, version, tenant_id, created_at from fellow_events where request_id = ${request} order by created_at limit 20`) as { id: string; name: string; tenant_id: string | null }[]
    for (const event of events) {
      findings.push({ kind: 'event', summary: `event ${event.name} (${event.id})`, data: event })
      tenantId ??= event.tenant_id
    }
    if (tenantId) {
      const entries = await runAsTenant(tenantId, () => sql<{ action: string; outcome: string; actor: string | null; created_at: Date }>`
        select id, action, outcome, actor, resource_type, resource_id, created_at from fellow_audit_log where request_id = ${request} order by id limit 20`)
      for (const entry of entries) findings.push({ kind: 'audit', summary: `audit ${entry.action} · ${entry.outcome} · ${entry.actor ?? 'system'}`, data: entry })
    }
  }
  if (findings.length === 0) {
    return {
      exitCode: EXIT.FAILED,
      diagnostics: [{ id: 'FW-DIAG-001', severity: 'error', rule: 'diagnose-target', message: `Nothing found for "${id}".`, suggestion: 'Pass a request id (x-request-id), an error fingerprint (`fellow errors`), a job id (`fellow queue:list`) or a workflow id (`fellow workflow:list`).' }],
    }
  }

  // Where to look: the frame that raised the error and the most relevant project code.
  const project = await loadProject(root)
  const files = locations.map((location) => {
    const path = location.replace(/:\d+$/, '')
    return { file: isAbsolute(path) ? relative(project.root, path) : path, line: Number(location.split(':').pop()) || null }
  })
  // Background work names the file that declares it.
  const declared = route?.startsWith('job:') || route?.startsWith('workflow:') ? route.slice(route.indexOf(':') + 1) : null
  for (const module of project.modules) {
    const owner = [...module.jobs, ...module.workflows].find((item) => item.name === declared)
    if (owner && !files.some((entry) => entry.file === owner.file)) files.push({ file: owner.file, line: null })
  }
  const scrub = (text: string) => text.split('\n')[0]!.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b\d+\b/gi, ' ').slice(0, 120)
  const query = [route?.replace(/^(job|workflow):/, '') ?? '', ...texts.map(scrub)].join(' ')
  const related = query.trim().length > 2 ? search(buildItems(project.root, buildIntelligence(project, [])), query, 5).map((result) => ({ kind: result.kind, name: result.name, file: result.file, line: result.line ?? null })) : []
  const causes = causesFor(texts)
  const stats = await queueStats()
  const operations = {
    deadJobs: stats.queues.reduce((sum, queue) => sum + queue.dead, 0),
    readyJobs: stats.queues.reduce((sum, queue) => sum + queue.ready, 0),
    workers: stats.workers.length,
  }
  const next = [
    ...causes.map((entry) => entry.next),
    ...(operations.readyJobs > 0 && operations.workers === 0 ? ['Jobs are waiting and no worker is alive: start one with `fellow work`.'] : []),
    ...files.map((entry) => `Read ${entry.file}${entry.line ? `:${entry.line}` : ''}.`),
    ...(related.length ? [`Get the code with \`fellow context ${JSON.stringify(query.slice(0, 60))} --pack\`.`] : []),
  ]
  const data = { id, requestId, tenantId, route, findings, files, related, causes, operations, next }
  return {
    data,
    text: [
      paint.bold(`Diagnosis of ${id}`),
      ...(requestId ? [paint.dim(`request ${requestId}${tenantId ? ` · tenant ${tenantId}` : ''}${route ? ` · ${route}` : ''}`)] : []),
      '',
      ...findings.map((finding) => `  ${paint.cyan(finding.kind.padEnd(8))} ${finding.summary}`),
      ...(files.length ? ['', paint.bold('Raised at'), ...files.map((entry) => `  ${entry.file}${entry.line ? `:${entry.line}` : ''}`)] : []),
      ...(related.length ? ['', paint.bold('Related code'), ...related.map((entry) => `  ${entry.kind.padEnd(10)} ${entry.name} ${paint.dim(`${entry.file}${entry.line ? `:${entry.line}` : ''}`)}`)] : []),
      ...(causes.length ? ['', paint.bold('Possible causes'), ...causes.map((entry) => `  - ${entry.cause}`)] : []),
      '',
      paint.bold('Next steps'),
      ...(next.length ? next.map((step) => `  - ${step}`) : ['  - Read the stack trace in the error group (`--json`).']),
    ].join('\n'),
  }
}

// ── Backup ────────────────────────────────────────────────────────────────────────────────────

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256')
  for await (const chunk of createReadStream(path)) hasher.update(chunk as Buffer)
  return hasher.digest('hex')
}

/** Backups need a role that sees every tenant's rows: the application role must not (RLS). */
const backupUrl = () => process.env.FELLOW_BACKUP_DATABASE_URL ?? process.env.DATABASE_URL

function backupDiagnostic(message: string, suggestion: string): Diagnostic {
  return { id: 'FW-BACKUP-001', severity: 'error', rule: 'backup', message, suggestion }
}

async function runTool(command: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code: await child.exited, stdout, stderr }
}

export const opsCommands: Command[] = [
  {
    name: 'work',
    summary: 'Run a worker: jobs, durable event deliveries, workflows, the cron scheduler, the daily data retention and overdue workflow recovery.',
    usage: 'fellow work [--queue default,mail] [--concurrency 4] [--once] [--no-scheduler]',
    options: [
      { name: 'queue', type: 'string', description: 'Comma-separated queues. Default: default.' },
      { name: 'concurrency', type: 'string', description: 'Jobs run at the same time. Default: 4.' },
      { name: 'once', type: 'boolean', description: 'Process what is ready, then exit (cron jobs, tests, CI).' },
      { name: 'no-scheduler', type: 'boolean', description: 'Do not run cron schedules or the daily retention in this worker.' },
    ],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        await bootProject(context.root)
        const queues = String(context.flags.queue ?? 'default').split(',').filter(Boolean)
        const scheduler = !context.flags['no-scheduler']
        if (context.flags.once) {
          const scheduled = scheduler ? await runDueSchedules() : 0
          const retention = scheduler ? await dispatchDailyRetention() : false
          const resumed = await resumeOverdueWorkflows()
          const totals = { processed: 0, completed: 0, retried: 0, dead: 0 }
          for (;;) {
            const result = await runJobs({ queues, max: 50 })
            for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += result[key]
            if (result.processed === 0) break
          }
          return { data: { queues, scheduled, retention, resumed, ...totals }, text: `Processed ${totals.processed} job(s): ${totals.completed} completed, ${totals.retried} retried, ${totals.dead} dead. Scheduled ${scheduled}${retention ? ' and the daily retention' : ''}, resumed ${resumed} workflow(s).` }
        }
        let lastMinute = -1
        const worker = startWorker({
          queues,
          concurrency: Number(context.flags.concurrency ?? 4),
          async onTick() {
            const minute = Math.floor(Date.now() / 60_000)
            if (minute === lastMinute) return
            lastMinute = minute
            if (scheduler) {
              await runDueSchedules()
              await dispatchDailyRetention()
            }
            await resumeOverdueWorkflows()
          },
        })
        if (!context.json) console.log(`${paint.green('Worker')} ${worker.id} on ${queues.join(', ')} · Ctrl+C to stop`)
        await new Promise<void>((resolveStop) => {
          const stop = () => resolveStop()
          process.once('SIGINT', stop)
          process.once('SIGTERM', stop)
        })
        await worker.stop()
        return { data: { worker: worker.id, stopped: true }, text: 'Worker stopped.' }
      }),
  },
  {
    name: 'queue:status',
    summary: 'Queue depth per queue (pending, ready, running, dead, oldest wait) and live workers.',
    usage: 'fellow queue:status',
    run: () =>
      withDb(async () => {
        const stats = await queueStats()
        return {
          data: stats,
          text: [
            ...(stats.queues.length ? stats.queues.map((q) => `${paint.bold(q.queue.padEnd(16))} pending ${q.pending} · ready ${q.ready} · running ${q.running} · ${q.dead ? paint.red(`dead ${q.dead}`) : 'dead 0'}${q.oldestReadySeconds ? paint.dim(` · oldest ${q.oldestReadySeconds}s`) : ''}`) : ['No jobs.']),
            '',
            stats.workers.length ? `${stats.workers.length} worker(s): ${stats.workers.map((w) => w.id).join(', ')}` : paint.yellow('No live workers. Start one with `fellow work`.'),
          ].join('\n'),
        }
      }),
  },
  {
    name: 'queue:list',
    summary: 'List jobs, newest first.',
    usage: 'fellow queue:list [--status dead] [--name records.document.index] [--limit 50]',
    options: [
      { name: 'status', type: 'string', description: `One of ${JOB_STATUSES.join(', ')}.` },
      { name: 'name', type: 'string', description: 'Job name.' },
      { name: 'limit', type: 'string', description: 'Maximum rows. Default: 50.' },
    ],
    run: (context) =>
      withDb(async () => {
        const status = context.flags.status ? String(context.flags.status) : undefined
        if (status && !(JOB_STATUSES as readonly string[]).includes(status)) throw new UsageError(`--status must be one of ${JOB_STATUSES.join(', ')}.`)
        const jobs = await listJobs({ status: status as JobRow['status'], name: context.flags.name ? String(context.flags.name) : undefined, limit: Number(context.flags.limit ?? 50) })
        return { data: { jobs }, text: jobs.map(jobLine).join('\n') || 'No jobs.' }
      }),
  },
  {
    name: 'queue:retry',
    summary: 'Put a dead or cancelled job back in the queue, or every dead job with --dead.',
    usage: 'fellow queue:retry <id> | --dead [--name <job>]',
    options: [
      { name: 'dead', type: 'boolean', description: 'Retry every dead job (optionally filtered by --name), except the ones declared `once` and the ones this code does not have: those only by id.' },
      { name: 'name', type: 'string', description: 'Only jobs with this name (with --dead).' },
    ],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        if (!context.flags.dead) {
          const id = requireArg(context, 0, 'id')
          if (!(await retryJob(id))) throw new UsageError(`Job ${id} is not dead or cancelled.`)
          return { data: { retried: 1, skipped: [] }, text: '1 job(s) queued again.' }
        }
        const { modules } = await loadProject(context.root)
        const works = new Map(modules.flatMap(({ jobs }) => jobs.map(({ name, definition }) => [name, definition.work] as const)))
        // A file that does not load here, as without its key, may be the one that says `once`.
        const reason = (name: string): 'once' | 'unknown' | null => (works.get(name) === 'once' ? 'once' : works.has(name) || name.startsWith('fellow.') ? null : 'unknown')
        const dead = await listJobs({ status: 'dead', name: context.flags.name ? String(context.flags.name) : undefined, limit: 1000 })
        let retried = 0
        for (const job of dead) if (!reason(job.name) && (await retryJob(job.id))) retried++
        const skipped = dead.filter(({ name }) => reason(name)).map(({ id, name, last_error }) => ({ id, name, reason: reason(name), lastError: last_error }))
        const why = { once: 'declared `once`: part of the work may be done already', unknown: 'no such job in this code, or its file did not load (`fellow check`)' }
        return {
          data: { retried, skipped },
          text: [
            `${retried} job(s) queued again.`,
            ...(skipped.length > 0 ? [`${skipped.length} left as they are. After checking, run each with \`fellow queue:retry <id>\`:`] : []),
            ...skipped.map(({ id, name, reason }) => `  ${id} ${name} (${why[reason!]})`),
          ].join('\n'),
        }
      }),
  },
  {
    name: 'queue:cancel',
    summary: 'Cancel a pending job.',
    usage: 'fellow queue:cancel <id>',
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        if (!(await cancelJob(id))) throw new UsageError(`Job ${id} is not pending.`)
        return { data: { id, status: 'cancelled' }, text: `Job ${id} cancelled.` }
      }),
  },
  {
    name: 'workflow:list',
    summary: 'List durable workflows, newest first.',
    usage: 'fellow workflow:list [--status waiting] [--name records.document.routing] [--tenant <uuid>] [--limit 50]',
    options: [
      { name: 'status', type: 'string', description: `One of ${WORKFLOW_STATUSES.join(', ')}.` },
      { name: 'name', type: 'string', description: 'Workflow name.' },
      { name: 'tenant', type: 'string', description: 'Tenant id.' },
      { name: 'limit', type: 'string', description: 'Maximum rows. Default: 50.' },
    ],
    run: (context) =>
      withDb(async () => {
        const status = context.flags.status ? String(context.flags.status) : undefined
        if (status && !(WORKFLOW_STATUSES as readonly string[]).includes(status)) throw new UsageError(`--status must be one of ${WORKFLOW_STATUSES.join(', ')}.`)
        const workflows = await listWorkflows({ status: status as WorkflowStatus, name: context.flags.name ? String(context.flags.name) : undefined, tenantId: context.flags.tenant ? String(context.flags.tenant) : undefined, limit: Number(context.flags.limit ?? 50) })
        return {
          data: { workflows },
          text: workflows.map((w) => `${w.id} ${statusColor(w.status).padEnd(19)} ${w.name}@${w.version}${w.waiting_for ? paint.dim(` · waiting for ${w.waiting_for}`) : ''}${w.error ? `\n  ${paint.red(w.error.slice(0, 200))}` : ''}`).join('\n') || 'No workflows.',
        }
      }),
  },
  {
    name: 'workflow:show',
    summary: 'Show a workflow with its step history.',
    usage: 'fellow workflow:show <id>',
    run: (context) =>
      withDb(async () => {
        const workflow = await getWorkflow(requireArg(context, 0, 'id'))
        return {
          data: workflow,
          text: [
            `${paint.bold(`${workflow.name}@${workflow.version}`)} ${statusColor(workflow.status)} ${paint.dim(workflow.id)}`,
            ...workflow.steps.map((step) => `  ${statusColor(step.status).padEnd(19)} ${step.kind.padEnd(12)} ${step.step}${step.error ? paint.red(` · ${step.error}`) : ''}`),
            ...(workflow.error ? [paint.red(workflow.error)] : []),
          ].join('\n'),
        }
      }),
  },
  {
    name: 'workflow:signal',
    summary: 'Send a signal (e.g. an approval) to a workflow.',
    usage: "fellow workflow:signal <id> <signal> [--data '{\"approved\":true}']",
    options: [{ name: 'data', type: 'string', description: 'JSON payload.' }],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        const name = requireArg(context, 1, 'signal')
        let payload: unknown = null
        if (context.flags.data) {
          try {
            payload = JSON.parse(String(context.flags.data))
          } catch {
            throw new UsageError('--data must be valid JSON.')
          }
        }
        const result = await signalWorkflow(id, name, payload)
        return { data: { id, signal: name, ...result }, text: result.delivered ? `Signal "${name}" delivered.` : `Signal "${name}" was already delivered.` }
      }),
  },
  {
    name: 'workflow:cancel',
    summary: 'Cancel a workflow; completed steps are compensated in reverse order.',
    usage: 'fellow workflow:cancel <id>',
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        await cancelWorkflow(id)
        return { data: { id, cancelRequested: true }, text: 'Cancellation requested; a worker compensates and ends the workflow.' }
      }),
  },
  {
    name: 'schedule:list',
    summary: 'List cron schedules declared by the modules with their next run (UTC).',
    usage: 'fellow schedule:list',
    run: (context) =>
      withDb(async () => {
        await bootProject(context.root)
        const schedules = listSchedules()
        return { data: { schedules }, text: schedules.map((s) => `${paint.bold(s.name.padEnd(36))} ${s.cron.padEnd(16)} → ${s.job} ${paint.dim(`next ${s.next.toISOString()} · tenants: ${s.tenants}`)}`).join('\n') || 'No schedules.' }
      }),
  },
  {
    name: 'errors',
    summary: 'Unexpected errors grouped by fingerprint, with counts and the last request id.',
    usage: 'fellow errors [--hours 168] [--limit 50]',
    options: [
      { name: 'hours', type: 'string', description: 'Only groups seen in the last N hours. Default: 168.' },
      { name: 'limit', type: 'string', description: 'Maximum groups. Default: 50.' },
    ],
    run: (context) =>
      withDb(async () => {
        const groups = await listErrorGroups({ sinceHours: Number(context.flags.hours ?? 168), limit: Number(context.flags.limit ?? 50) })
        return {
          data: { groups: groups.map(({ stack, ...group }) => group) },
          text: groups.map((g) => `${paint.bold(g.fingerprint)} ${String(g.count).padStart(5)}× ${g.name}: ${g.message.slice(0, 100)}\n                  ${paint.dim(`${g.route ?? '-'} · ${g.location ?? 'unknown location'} · last ${new Date(g.last_seen).toISOString()} · fellow diagnose ${g.fingerprint}`)}`).join('\n') || paint.green('No errors recorded.'),
        }
      }),
  },
  {
    name: 'diagnose',
    summary: 'Explain a failure from a request id, error fingerprint, job id or workflow id: what happened, where, related code, likely causes, next steps.',
    usage: 'fellow diagnose <request-id|fingerprint|job-id|workflow-id>',
    run: (context) => withDb(() => diagnose(context.root, requireArg(context, 0, 'id'))),
  },
  {
    name: 'backup',
    summary: 'Back up the database with pg_dump (custom format) and write a manifest with its SHA-256.',
    usage: 'fellow backup [--out backups] [--schema-only]',
    options: [
      { name: 'out', type: 'string', description: 'Output directory. Default: backups.' },
      { name: 'schema-only', type: 'boolean', description: 'Schema without data (works with the application role).' },
    ],
    mutates: true,
    async run(context) {
      const url = backupUrl()
      if (!url) return { exitCode: EXIT.ENVIRONMENT, diagnostics: [backupDiagnostic('DATABASE_URL is not set.', 'Set DATABASE_URL or FELLOW_BACKUP_DATABASE_URL.')] }
      const schemaOnly = !!context.flags['schema-only']
      if (!schemaOnly && !process.env.FELLOW_BACKUP_DATABASE_URL) {
        const health = await dbHealth()
        await closeDb()
        if (health.ok && !health.bypassesRls) {
          return {
            exitCode: EXIT.ENVIRONMENT,
            diagnostics: [backupDiagnostic(`Role "${health.role}" is subject to row-level security, so it cannot read every tenant's rows.`, 'Set FELLOW_BACKUP_DATABASE_URL to a role with BYPASSRLS used only for backups (never by the application), or pass --schema-only.')],
          }
        }
      }
      const out = resolve(context.root, String(context.flags.out ?? 'backups'))
      mkdirSync(out, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = join(out, `fellow-${stamp}${schemaOnly ? '-schema' : ''}.dump`)
      const result = await runTool(['pg_dump', '--format=custom', '--no-owner', '--exclude-table-data=*.fellow_cache', ...(schemaOnly ? ['--schema-only'] : []), '--file', file, url]).catch((cause: Error) => ({ code: 127, stdout: '', stderr: cause.message }))
      if (result.code !== 0) {
        return { exitCode: result.code === 127 ? EXIT.ENVIRONMENT : EXIT.FAILED, diagnostics: [backupDiagnostic(`pg_dump failed: ${result.stderr.trim().split('\n')[0]}`, result.code === 127 ? 'Install the PostgreSQL client tools (pg_dump, pg_restore).' : 'Check the role and the connection string.')] }
      }
      const project = await loadProject(context.root)
      const migrations = await migrationStatus(project).then((states) => states.filter((s) => s.status === 'applied').length).catch(() => null)
      await closeDb()
      const manifest = {
        file: basename(file),
        sha256: await sha256File(file),
        bytes: statSync(file).size,
        schemaOnly,
        database: new URL(url).pathname.slice(1),
        migrations,
        fellow: FELLOW_VERSION,
        createdAt: new Date().toISOString(),
      }
      writeFileSync(`${file}.json`, `${JSON.stringify(manifest, null, 2)}\n`)
      return { data: { ...manifest, path: relative(context.root, file) }, text: `${paint.green('Backup written')} ${relative(context.root, file)} (${manifest.bytes} bytes, sha256 ${manifest.sha256.slice(0, 16)}…)` }
    },
  },
  {
    name: 'backup:verify',
    summary: 'Verify a backup: checksum against its manifest and a readable archive (pg_restore --list).',
    usage: 'fellow backup:verify <file.dump>',
    async run(context) {
      const file = resolve(context.root, requireArg(context, 0, 'file'))
      if (!existsSync(file)) throw new UsageError(`Backup "${file}" not found.`)
      const diagnostics: Diagnostic[] = []
      const manifestFile = `${file}.json`
      const manifest = existsSync(manifestFile) ? (JSON.parse(readFileSync(manifestFile, 'utf8')) as { sha256: string }) : null
      const sha256 = await sha256File(file)
      if (!manifest) diagnostics.push({ id: 'FW-BACKUP-002', severity: 'warning', rule: 'backup-manifest', message: 'No manifest next to the backup; the checksum cannot be compared.', suggestion: 'Keep the .json manifest written by `fellow backup` with the dump.' })
      else if (manifest.sha256 !== sha256) diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-manifest', message: 'The backup does not match the checksum in its manifest: it is corrupted or was changed.', suggestion: 'Use another backup.' })
      const listing = await runTool(['pg_restore', '--list', file]).catch((cause: Error) => ({ code: 127, stdout: '', stderr: cause.message }))
      if (listing.code !== 0) diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-readable', message: `pg_restore cannot read the archive: ${listing.stderr.trim().split('\n')[0]}`, suggestion: 'Use another backup.' })
      const tables = listing.stdout.split('\n').filter((line) => / TABLE DATA /.test(line)).length
      const objects = listing.stdout.split('\n').filter((line) => line && !line.startsWith(';')).length
      const failed = diagnostics.some((d) => d.severity === 'error')
      return { exitCode: failed ? EXIT.FAILED : EXIT.OK, data: { file: relative(context.root, file), sha256, objects, tables }, diagnostics, text: failed ? '' : `${paint.green('Backup OK')} ${objects} object(s), ${tables} table(s) with data, sha256 ${sha256.slice(0, 16)}…` }
    },
  },
  {
    name: 'ops:queries',
    summary: 'List active non-idle PostgreSQL queries in the current database.',
    usage: 'fellow ops:queries [--min-ms 0] [--limit 20]',
    options: [
      { name: 'min-ms', type: 'string', description: 'Only include queries running at least this many milliseconds. Default: 0.' },
      { name: 'limit', type: 'string', description: 'Maximum rows to return (1-50). Default: 20.' },
    ],
    async run(context) {
      return withDb(async () => {
        const queries = await listActiveQueries({
          minMs: Number(context.flags['min-ms'] ?? 0),
          limit: Number(context.flags.limit ?? 20),
        })
        return {
          data: { queries },
          text: queries.map((q) => `${String(q.pid).padStart(7)} ${String(q.durationMs).padStart(7)}ms  ${q.state.padEnd(20)} ${q.query}`).join('\n') || 'No active queries.',
        }
      })
    },
  },
  {
    name: 'ops:cancel',
    summary: 'Cancel a single active PostgreSQL query in the current database via pg_cancel_backend.',
    usage: 'fellow ops:cancel <pid>',
    mutates: true,
    async run(context) {
      const pid = Number(requireArg(context, 0, 'pid'))
      return withDb(async () => {
        const result = await cancelActiveQuery(pid)
        return {
          data: result,
          text: result.canceled ? `${paint.green('Canceled')} query pid ${result.pid}.` : `Query pid ${result.pid} was not canceled (already finished or not permitted).`,
        }
      })
    },
  },
  {
    name: 'restore',
    summary: 'Restore a verified backup over the database (pg_restore --clean). Needs `fellow approve backup.restore <file>`.',
    usage: 'fellow restore <file.dump>',
    mutates: true,
    async run(context) {
      const file = resolve(context.root, requireArg(context, 0, 'file'))
      if (!existsSync(file)) throw new UsageError(`Backup "${file}" not found.`)
      const target = relative(context.root, file)
      if (!findApproval(context.root, 'backup.restore', target, fileDigest(context.root, target)!)) {
        return {
          exitCode: EXIT.FAILED,
          diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Restoring "${target}" replaces the current data and needs a human approval.`, suggestion: `Verify it with \`fellow backup:verify ${target}\`, then ask a person to run \`fellow approve backup.restore ${target}\`.`, data: { action: 'backup.restore', target } }],
        }
      }
      const url = backupUrl()
      if (!url) return { exitCode: EXIT.ENVIRONMENT, diagnostics: [backupDiagnostic('DATABASE_URL is not set.', 'Set FELLOW_BACKUP_DATABASE_URL.')] }
      const result = await runTool(['pg_restore', '--clean', '--if-exists', '--no-owner', '--single-transaction', '--dbname', url, file]).catch((cause: Error) => ({ code: 127, stdout: '', stderr: cause.message }))
      if (result.code !== 0) return { exitCode: EXIT.FAILED, diagnostics: [backupDiagnostic(`pg_restore failed (nothing was changed): ${result.stderr.trim().split('\n')[0]}`, 'Restore with a role that owns the objects (FELLOW_BACKUP_DATABASE_URL).')] }
      return { data: { restored: target }, text: `${paint.green('Restored')} ${target}. Run \`fellow doctor\`.` }
    },
  },
]
