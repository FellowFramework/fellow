import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const bin = join(import.meta.dir, '../src/bin.ts')
const example = join(import.meta.dir, '../../../examples/records')
const scratch = join(import.meta.dir, `.tmp-ops-${process.pid}`)
const enabled = !!process.env.DATABASE_URL

async function fellow(cwd: string, ...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', cwd], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
  const stdout = await new Response(child.stdout).text()
  const exitCode = await child.exited
  return { exitCode, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; message: string }[] } }
}

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test('background work must be named after its module (FW-JOB-001)', async () => {
  mkdirSync(join(scratch, 'modules/billing/jobs'), { recursive: true })
  writeFileSync(join(scratch, 'package.json'), '{"name":"scratch-ops","type":"module"}')
  writeFileSync(join(scratch, 'modules/billing/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'billing', version: '0.1.0', fellow: '^1.0.0-alpha.0' })\n")
  writeFileSync(join(scratch, 'modules/billing/jobs/charge.ts'), "import { defineJob, z } from '@fellowframework/core'\nexport default defineJob({ name: 'charge', payload: z.object({}), handler: () => undefined })\n")
  const { exitCode, result } = await fellow(scratch, 'check', '--no-types')
  expect(exitCode).toBe(1)
  expect(result.diagnostics.find((d) => d.id === 'FW-JOB-001')?.message).toContain('"billing.<...>"')
})

describe.skipIf(!enabled)('operations commands', () => {
  test('work --once drains the queues and reports', async () => {
    const { exitCode, result } = await fellow(example, 'work', '--once')
    expect(exitCode).toBe(0)
    expect(result.data).toMatchObject({ queues: ['default'] })
  })

  test('work --once queues and runs the daily retention, and its info logs stay off the --json stdout', async () => {
    const { closeDb, getPool } = await import('@fellowframework/core')
    const key = `fellow.retention:${new Date().toISOString().slice(0, 10)}`
    try {
      if (new Date().getUTCHours() < 3) return // before the default hour the worker does not queue it
      await getPool()`delete from fellow_jobs where idempotency_key = ${key}`
      const { exitCode, result } = await fellow(example, 'work', '--once') // JSON.parse fails if a log line reaches stdout
      expect(exitCode).toBe(0)
      expect(result.data).toMatchObject({ retention: true })
      expect(await getPool()`select status from fellow_jobs where idempotency_key = ${key}`).toEqual([{ status: 'completed' }])
      expect((await fellow(example, 'work', '--once')).result.data.retention).toBe(false) // once a day
    } finally {
      await closeDb()
    }
  })

  test('queue:retry --dead leaves to a person the jobs declared `once` and the ones it does not know, and says which', async () => {
    const { closeDb, getPool } = await import('@fellowframework/core')
    const app = join(scratch, 'retry')
    mkdirSync(join(app, 'modules/billing/jobs'), { recursive: true })
    writeFileSync(join(app, 'package.json'), '{"name":"scratch-retry","type":"module"}')
    writeFileSync(join(app, 'modules/billing/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'billing', version: '0.1.0', fellow: '^1.0.0-alpha.0' })\n")
    const job = (name: string, work: string) => writeFileSync(join(app, `modules/billing/jobs/${name}.ts`), `import { defineJob, z } from '@fellowframework/core'\nexport default defineJob({ name: 'billing.retrytest.${name}', work: '${work}', payload: z.object({}), handler: () => undefined })\n`)
    job('charge', 'once')
    job('receipt', 'delivery')
    const dead = async (name: string) => String((await getPool()`insert into fellow_jobs (name, payload, envelope, status, last_error) values (${`billing.retrytest.${name}`}, '{}', '{}', 'dead', 'Error: refused') returning id`)[0].id)
    const statusOf = async (id: string) => (await getPool()`select status from fellow_jobs where id = ${id}`)[0].status
    try {
      const [charge, receipt] = [await dead('charge'), await dead('receipt')]
      const retry = async (...args: string[]) => (await fellow(app, 'queue:retry', ...args)).result.data
      expect(await retry('--dead', '--name', 'billing.retrytest.receipt')).toEqual({ retried: 1, skipped: [] })
      expect(await retry('--dead', '--name', 'billing.retrytest.charge')).toEqual({ retried: 0, skipped: [{ id: charge, name: 'billing.retrytest.charge', reason: 'once', lastError: 'Error: refused' }] })
      expect([await statusOf(charge), await statusOf(receipt)]).toEqual(['dead', 'pending'])
      expect(await retry(charge)).toEqual({ retried: 1, skipped: [] })
      expect(await statusOf(charge)).toBe('pending')
      expect((await fellow(app, 'queue:retry', charge)).exitCode).toBe(2) // not dead any more

      // In a shell without its key the file does not load, and nobody knows that the job is declared `once`.
      const refund = await dead('refund')
      writeFileSync(join(app, 'modules/billing/jobs/refund.ts'), "throw new Error('BANK_KEY is not set')\n")
      expect(await retry('--dead', '--name', 'billing.retrytest.refund')).toEqual({ retried: 0, skipped: [{ id: refund, name: 'billing.retrytest.refund', reason: 'unknown', lastError: 'Error: refused' }] })
      expect(await statusOf(refund)).toBe('dead')
    } finally {
      await getPool()`delete from fellow_jobs where name like 'billing.retrytest.%'`
      await closeDb()
    }
  })

  test('queue:status and schedule:list read the real state', async () => {
    expect((await fellow(example, 'queue:status')).result.data.workers).toBeArray()
    const schedules = (await fellow(example, 'schedule:list')).result.data.schedules
    expect(schedules.map((s: { name: string }) => s.name)).toContain('records.routing-reminder')
  })

  test('diagnose explains what it could not find', async () => {
    const { exitCode, result } = await fellow(example, 'diagnose', 'no-such-thing')
    expect(exitCode).toBe(1)
    expect(result.diagnostics[0]!.id).toBe('FW-DIAG-001')
  })

  test('diagnose says what to do with a job whose worker was lost', async () => {
    const { closeDb, getPool } = await import('@fellowframework/core')
    const [job] = (await getPool()`
      insert into fellow_jobs (name, queue, payload, status, attempts, max_attempts, last_error)
      values ('records.charge', 'ops-diagnose', '{}', 'dead', 2, 1, 'FellowError: Its worker stopped before the end, and a job declared once does not run again on its own.')
      returning id`) as { id: string }[]
    try {
      const { result } = await fellow(example, 'diagnose', String(job!.id))
      expect(result.data.causes).toHaveLength(1)
      expect(result.data.causes[0].next).toContain('fellow queue:retry')
    } finally {
      await getPool()`delete from fellow_jobs where id = ${job!.id}`
      await closeDb()
    }
  })

  test('backups: the RLS-bound role is refused, schema backups verify, tampering is caught, restore needs approval', async () => {
    const out = join(scratch, 'backups')
    if (!process.env.FELLOW_BACKUP_DATABASE_URL) {
      const refused = await fellow(example, 'backup', '--out', out)
      expect(refused.exitCode).toBe(3)
      expect(refused.result.diagnostics[0]!.id).toBe('FW-BACKUP-001')
    }
    const backup = await fellow(example, 'backup', '--schema-only', '--out', out)
    expect(backup.exitCode).toBe(0)
    const file = join(out, backup.result.data.file)
    const verified = await fellow(example, 'backup:verify', file)
    expect(verified.exitCode).toBe(0)
    expect(verified.result.data.objects).toBeGreaterThan(10)

    const restore = await fellow(example, 'restore', file)
    expect(restore.exitCode).toBe(1)
    expect(restore.result.diagnostics[0]!.id).toBe('FW-APPROVAL-001')

    appendFileSync(file, 'tampered')
    const tampered = await fellow(example, 'backup:verify', file)
    expect(tampered.exitCode).toBe(1)
    expect(tampered.result.diagnostics.map((d) => d.id)).toContain('FW-BACKUP-002')
  })
})

test('make:job, make:workflow, make:schedule and make:channel generate code that passes check', async () => {
  const app = join(scratch, 'gen')
  mkdirSync(join(app, 'modules/reports'), { recursive: true })
  writeFileSync(join(app, 'package.json'), '{"name":"scratch-gen","type":"module"}')
  writeFileSync(join(app, 'modules/reports/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'reports', version: '0.1.0', fellow: '^1.0.0-alpha.0', permissions: { 'reports.report.read': 'Read' } })\n")
  writeFileSync(join(app, 'modules/reports/public.ts'), 'export {}\n')
  expect((await fellow(app, 'make:job', 'reports.report.build')).exitCode).toBe(0)
  expect((await fellow(app, 'make:job', 'reports.report.send', '--work', 'delivery')).exitCode).toBe(0)
  expect((await fellow(app, 'make:job', 'reports.report.charge', '--work', 'once')).exitCode).toBe(0)
  expect(readFileSync(join(app, 'modules/reports/jobs/report.charge.ts'), 'utf8')).toMatch(/it waits for a person[\s\S]*\n {2}work: 'once',\n/)
  const unknown = await fellow(app, 'make:job', 'reports.report.other', '--work', 'fast')
  expect([unknown.exitCode, unknown.result.diagnostics[0]!.message]).toEqual([2, '--work takes delivery, collection, once, and not "fast".'])
  const { jobs } = (await fellow(app, 'intel')).result.data.modules.find((module: { id: string }) => module.id === 'reports')
  expect(jobs.map((job: { name: string; work: string | null; maxAttempts: number; backoff: number; timeout: number }) => [job.name, job.work, job.maxAttempts, job.backoff, job.timeout])).toEqual([
    ['reports.report.build', null, 5, 5, 300],
    ['reports.report.charge', 'once', 1, 5, 900],
    ['reports.report.send', 'delivery', 8, 30, 60],
  ])
  expect((await fellow(app, 'make:workflow', 'reports.report.approval')).exitCode).toBe(0)
  expect((await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'reports.report.build', '--cron', 'bad')).exitCode).toBe(2)
  expect((await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'billing.x')).exitCode).toBe(2)
  const missing = await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'reports.report.missing')
  expect(missing.exitCode).toBe(2)
  expect(JSON.stringify(missing.result)).toContain('modules/reports/jobs/report.missing.ts, which does not exist')
  // --job names the file after the module; the job inside may be named differently (records: routing-reminder.ts).
  writeFileSync(join(app, 'modules/reports/jobs/report-digest.ts'), "import { defineJob, z } from '@fellowframework/core'\nexport default defineJob({ name: 'reports.report.digest', payload: z.object({ days: z.number().default(7) }), handler: () => undefined })\n")
  expect((await fellow(app, 'make:schedule', 'reports.digest', '--job', 'reports.report-digest')).exitCode).toBe(0)
  expect(readFileSync(join(app, 'modules/reports/schedules/digest.ts'), 'utf8')).toContain("import job from '../jobs/report-digest'")
  // The generated job requires { id }, and a schedule queues {} on every run: refuse instead of writing a dead pair.
  const dead = await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'reports.report.build')
  expect(dead.exitCode).toBe(2)
  expect(JSON.stringify(dead.result)).toContain('needs a payload (id:')
  expect(existsSync(join(app, 'modules/reports/schedules/nightly.ts'))).toBe(false)
  // A schedule written by hand without a payload is reported by check, not silently skipped at run time.
  mkdirSync(join(app, 'modules/reports/schedules'), { recursive: true })
  writeFileSync(join(app, 'modules/reports/schedules/manual.ts'), "import { defineSchedule } from '@fellowframework/core'\nimport job from '../jobs/report.build'\nexport default defineSchedule({ name: 'reports.manual', cron: '0 3 * * *', job })\n")
  const manual = (await fellow(app, 'check', '--no-types')).result.diagnostics.filter((d) => (d as { file?: string }).file === 'modules/reports/schedules/manual.ts')
  expect(manual.map((d) => d.id)).toEqual(['FW-LOAD-001'])
  expect(manual[0]!.message).toContain('schedule')
  rmSync(join(app, 'modules/reports/schedules/manual.ts'))
  const jobFile = join(app, 'modules/reports/jobs/report.build.ts')
  writeFileSync(jobFile, readFileSync(jobFile, 'utf8').replace('id: z.uuid(),', ''))
  expect((await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'reports.report.build')).exitCode).toBe(0)
  expect(readFileSync(join(app, 'modules/reports/schedules/nightly.ts'), 'utf8')).not.toContain('tenants:')
  expect((await fellow(app, 'make:schedule', 'reports.purge', '--job', 'reports.report.build', '--tenants', 'all')).exitCode).toBe(2)
  expect((await fellow(app, 'make:schedule', 'reports.purge', '--job', 'reports.report.build', '--tenants', 'none')).exitCode).toBe(0)
  const purge = readFileSync(join(app, 'modules/reports/schedules/purge.ts'), 'utf8')
  expect(purge).toContain("tenants: 'none' })")
  expect(purge).toContain('without a tenant')
  expect(purge).not.toContain('for each active tenant')
  expect((await fellow(app, 'make:channel', 'reports.reports', '--permission', 'reports.report.read')).exitCode).toBe(0)
  const { result } = await fellow(app, 'check', '--no-types')
  expect(result.diagnostics.filter((d) => d.id.startsWith('FW-JOB') || d.id.startsWith('FW-LOAD'))).toEqual([])
})
