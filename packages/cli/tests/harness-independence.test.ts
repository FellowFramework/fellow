import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileDigest } from '../src/agent/approvals'

// Audit: which guarantees hold when the agent runs in a harness with only a shell: no `fellow hook`
// (PreToolUse/Stop), no approval prompt, no sandbox. Shell commands themselves (DROP/TRUNCATE, `.env` edits) can only
// be intercepted by the harness and are not covered here.

const scratch = join(import.meta.dir, `.tmp-harness-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')
const migration = 'modules/integracao/migrations/0001_drop_legacy.sql'
const quietEnv = { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' }

async function fellow(...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', scratch], { stdout: 'pipe', stderr: 'pipe', env: quietEnv })
  const stdout = await new Response(child.stdout).text()
  return { exitCode: await child.exited, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics?: { id: string; file?: string }[] } }
}

/** What any shell-only agent can do: open a pseudo-terminal and answer the prompt itself. */
async function approveThroughPty(args: string[], env: Record<string, string | undefined>) {
  let sent = false
  let output = ''
  const proc = Bun.spawn(['bun', bin, ...args, '--cwd', scratch], {
    env,
    terminal: {
      cols: 120,
      rows: 30,
      data(term, data) {
        output += Buffer.from(data).toString('utf8')
        if (!sent && output.includes('Approve? [y/N]:')) {
          sent = true
          term.write('y\n')
        }
      },
    },
  })
  const exitCode = await proc.exited
  proc.terminal?.close()
  return { exitCode, output }
}

let taskId = ''

beforeAll(async () => {
  mkdirSync(join(scratch, 'modules/integracao/migrations'), { recursive: true })
  mkdirSync(join(scratch, 'modules/integracao/tests'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(scratch, 'node_modules'), 'dir')
  writeFileSync(join(scratch, 'package.json'), '{"name":"harness-independence","type":"module"}')
  writeFileSync(
    join(scratch, 'modules/integracao/module.ts'),
    `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'integracao', name: 'Integracao', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
  )
  writeFileSync(join(scratch, 'modules/integracao/public.ts'), 'export {}\n')
  const created = await fellow('task:new', 'Drop the legacy table', '--module', 'integracao', '--test', 'integracao drops legacy')
  expect(created.exitCode).toBe(0)
  taskId = created.result.data.id
  writeFileSync(join(scratch, migration), 'drop table integracao_legacy;\n')
  writeFileSync(
    join(scratch, 'modules/integracao/tests/legacy.test.ts'),
    `import { expect, test } from 'bun:test'\ntest('integracao drops legacy', () => { expect(true).toBe(true) })\n`,
  )
})
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe('guarantees without harness hooks', () => {
  // Approvals are judged without running the tests: `--no-tests` keeps this audit independent of a database.
  test('a destructive migration in a task needs a human approval', async () => {
    const evidence = await fellow('task:evidence', taskId, '--no-types', '--no-tests')
    expect(evidence.result.data.approvals).toContainEqual(expect.objectContaining({ action: 'migration.destructive', target: migration, approved: false }))
  })

  test('approve refuses a process without a terminal (FW-APPROVAL-002)', async () => {
    const piped = await fellow('approve', 'migration.destructive', migration)
    expect(piped.exitCode).toBe(2)
    expect(piped.result.diagnostics?.[0]?.id).toBe('FW-APPROVAL-002')
  })

  // Known limits. Approvals are an audit trail, not a security boundary against shell access (`fellow docs agents`):
  // an agent runs as the same OS user, so it can write any file and recompute any digest. Only the PreToolUse hook
  // (hooks.ts) stops it, and a shell-only harness has none. These tests pin today's behaviour; a change that closes
  // either gap must turn them around.
  test('known limit: an approval written straight into .fellow/approvals.json counts', async () => {
    mkdirSync(join(scratch, '.fellow'), { recursive: true })
    writeFileSync(
      join(scratch, '.fellow/approvals.json'),
      JSON.stringify([{ action: 'migration.destructive', target: migration, digest: fileDigest(scratch, migration), approvedBy: 'agent', approvedAt: new Date().toISOString() }]),
    )
    try {
      const evidence = await fellow('task:evidence', taskId, '--no-types', '--no-tests')
      expect(evidence.result.data.approvals).toContainEqual(expect.objectContaining({ action: 'migration.destructive', target: migration, approved: true }))
    } finally {
      rmSync(join(scratch, '.fellow/approvals.json'), { force: true })
    }
  })

  // The TTY check (commands.ts) cannot tell a person's terminal from a pseudo-terminal a process opens.
  test('known limit: a pseudo-terminal opened by a process passes the terminal check', async () => {
    const approved = await approveThroughPty(['approve', 'migration.destructive', migration, '--reason', 'self'], quietEnv)
    try {
      expect(approved.exitCode).toBe(0)
      expect(approved.output).toContain('Approved by')
      const evidence = await fellow('task:evidence', taskId, '--no-types', '--no-tests')
      expect(evidence.result.data.approvals).toContainEqual(expect.objectContaining({ action: 'migration.destructive', target: migration, approved: true }))
    } finally {
      rmSync(join(scratch, '.fellow/approvals.json'), { force: true })
    }
  })

  // The PreToolUse hook denies `npm`/`node` commands; without it, `fellow check` reports what they leave (FW-RUNTIME-001).
  test('fellow check reports Node package-manager lockfiles', async () => {
    writeFileSync(join(scratch, 'package-lock.json'), '{"lockfileVersion":3}\n')
    try {
      const check = await fellow('check', '--no-types')
      expect(check.result.diagnostics).toContainEqual(expect.objectContaining({ id: 'FW-RUNTIME-001', file: 'package-lock.json', severity: 'warning' }))
      expect(check.exitCode).toBe(0)
    } finally {
      rmSync(join(scratch, 'package-lock.json'), { force: true })
    }
  })
})
