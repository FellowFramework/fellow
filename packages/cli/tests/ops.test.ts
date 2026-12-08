import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  expect((await fellow(app, 'make:workflow', 'reports.report.approval')).exitCode).toBe(0)
  expect((await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'reports.report.build', '--cron', 'bad')).exitCode).toBe(2)
  expect((await fellow(app, 'make:schedule', 'reports.nightly', '--job', 'billing.x')).exitCode).toBe(2)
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
