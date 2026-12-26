import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { takeAllowed } from '../src/agent/allow'
import { fileDigest, recordApproval } from '../src/agent/approvals'
import { lintSection } from '../src/ci'

const bin = join(import.meta.dir, '..', 'src', 'bin.ts')
const root = join(import.meta.dir, `.tmp-check-${process.pid}`)

function write(file: string, text: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), text)
}

const fellow = (...args: string[]) => fellowWith({}, ...args)
async function fellowWith(env: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn([process.execPath, bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1', ...env } })
  const stdout = await new Response(child.stdout).text()
  return { exitCode: await child.exited, ...(JSON.parse(stdout) as { data: any; diagnostics: Diagnostic[] }) }
}

const route = (does: string) => `import { ${does.includes('FellowError') ? 'FellowError, ' : ''}defineRoute, z } from '@fellowframework/core'
import { deliver } from '../services/deliver'

export default defineRoute({
  id: 'notes.note.send',
  method: 'POST',
  path: '/api/notes/send',
  summary: 'Send a note',
  input: { body: z.object({ to: z.string() }) },
  output: z.object({ ok: z.boolean() }),
  access: 'authenticated',
  tenant: 'none',
  handler: async ({ input }) => {
    ${does}
    return { ok: true }
  },
})
`

beforeAll(() => {
  write('package.json', JSON.stringify({ name: 'check', private: true, type: 'module', devDependencies: { 'fast-check': '^5.0.1' } }))
  write('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'Preserve', moduleResolution: 'bundler', lib: ['ESNext', 'DOM'], strict: true, skipLibCheck: true, noEmit: true, types: ['bun'] }, include: ['modules'] }))
  write('modules/notes/module.ts', "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'notes', version: '1.0.0', name: 'Notes', description: 'Notes people send to each other.', fellow: '^1.0.0-alpha.0' })\n")
  write('modules/notes/tests/note.send.test.ts', "import { expect, test } from 'bun:test'\n// 'notes.note.send' is tried here.\ntest('sends', () => expect(1).toBe(1))\n")
  mkdirSync(join(root, 'node_modules'))
  symlinkSync(realpathSync(join(import.meta.dir, '../../core/node_modules/fast-check')), join(root, 'node_modules/fast-check'))
  write('modules/notes/services/deliver.ts', 'export async function deliver(to: string): Promise<void> {\n  await Bun.sleep(to.length)\n}\n')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('the linter inside `fellow check`', () => {
  test('is not asked for: nothing is said of it', async () => {
    write('modules/notes/routes/note.send.ts', route('deliver(input.body.to)'))
    const { exitCode, data, diagnostics } = await fellow('check')
    expect({ exitCode, linted: data.linted, diagnostics }).toEqual({ exitCode: 0, linted: undefined, diagnostics: [] })
  })

  test('finds the `await` somebody forgot, and `--strict` refuses it', async () => {
    write('bunfig.toml', lintSection(false))
    const { exitCode, diagnostics } = await fellow('check', '--strict')
    expect(exitCode).toBe(1)
    expect(diagnostics).toEqual([expect.objectContaining({ id: 'FW-LINT-001', severity: 'warning', rule: '@typescript-eslint/no-floating-promises', file: 'modules/notes/routes/note.send.ts', line: 14 })])
    expect((await fellow('check')).exitCode).toBe(0)
  })

  test('says how many files it read when there is nothing wrong', async () => {
    write('modules/notes/routes/note.send.ts', route('await deliver(input.body.to)'))
    const { exitCode, data, diagnostics } = await fellow('check', '--strict')
    expect({ exitCode, linted: data.linted, diagnostics }).toEqual({ exitCode: 0, linted: 4, diagnostics: [] })
  })

  test('lets an error that was caught be thrown again, and refuses a text', async () => {
    const file = 'modules/notes/services/deliver.ts'
    const deliver = readFileSync(join(root, file), 'utf8')
    write(file, `${deliver}export const retry = (run: () => Promise<number>) =>\n  run().catch((error: unknown) => (error instanceof TypeError ? run() : Promise.reject(error)))\n`)
    const caught = (await fellow('check')).diagnostics
    write(file, `${deliver}export const retry = (run: () => Promise<number>) => run().catch(() => Promise.reject('no answer'))\n`)
    const text = (await fellow('check')).diagnostics
    write(file, deliver)
    expect({ caught, text }).toEqual({ caught: [], text: [expect.objectContaining({ id: 'FW-LINT-001', rule: '@typescript-eslint/prefer-promise-reject-errors', file })] })
  })

  test('never takes a linter that read nothing for code without mistakes', async () => {
    write('bunfig.toml', '[lint]\nignorePatterns = ["**"]\n')
    expect((await fellow('check')).diagnostics).toEqual([expect.objectContaining({ id: 'FW-LINT-002', severity: 'warning', file: 'bunfig.toml' })])
    write('bunfig.toml', '[lint.rules]\n"no-such-rule" = "error"\n')
    expect((await fellow('check')).diagnostics).toEqual([expect.objectContaining({ id: 'FW-LINT-002' })])
    write('bunfig.toml', lintSection(false))
  })
})

test('a computer without git (the image of Bun has none) reads the project too', async () => {
  const { exitCode, diagnostics } = await fellowWith({ PATH: dirname(process.execPath) }, 'check')
  expect({ exitCode, diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
})

test('without the compiler, the check says which rules did not run', async () => {
  const { data } = await fellow('check', '--no-types')
  expect(data.system.notVerified).toEqual([{ rules: expect.arrayContaining(['FW-SQL-005', 'FW-CODE-007', 'FW-CODE-008']), reason: 'the compiler was skipped (--no-types)' }])
})

test('an error a route answers with and does not declare is said after the tests of contracts', async () => {
  write('modules/notes/routes/note.send.ts', route("if (input.body.to.length > 3) throw new FellowError('note.closed', 'The note is closed.', { status: 409 })\n    await deliver(input.body.to)"))
  expect((await fellow('make:contracts', 'notes')).exitCode).toBe(0)
  const message = 'notes.note.send answered 409 `note.closed`, and its contract does not say that it may.'
  const { exitCode, diagnostics } = await fellow('check', '--tests')
  expect({ exitCode, diagnostics }).toEqual({ exitCode: 0, diagnostics: [expect.objectContaining({ id: 'FW-ROUTE-014', severity: 'warning', file: 'modules/notes/routes/note.send.ts', message })] })
  expect((await fellow('check', '--tests', '--strict')).exitCode).toBe(1)

  // Somebody answers it in the code, with the reason.
  write('modules/notes/routes/note.send.ts', `// fellow:allow FW-ROUTE-014 the partner reads this code from the message\n${route("if (input.body.to.length > 3) throw new FellowError('note.closed', 'The note is closed.', { status: 409 })\n    await deliver(input.body.to)")}`)
  const answered = await fellow('check', '--tests', '--strict')
  expect({ exitCode: answered.exitCode, diagnostics: answered.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
  expect(answered.data.allowed).toEqual([{ id: 'FW-ROUTE-014', file: 'modules/notes/routes/note.send.ts', line: 1, message, reason: 'the partner reads this code from the message' }])
})

describe('a warning answered in the code', () => {
  const FILE = 'modules/notes/services/answered.ts'
  const warning = (over: Partial<Diagnostic> = {}): Diagnostic => ({ id: 'FW-SQL-006', severity: 'warning', rule: 'one-query-for-a-list', file: FILE, line: 3, message: 'A query for each item.', ...over })
  const answers = (text: string, over: Partial<Diagnostic> = {}) => {
    write(FILE, text)
    return takeAllowed(root, [warning(over)]).allowed.map(({ line, reason }) => ({ line, reason }))
  }

  test('on the line, or in the comment above it, with the reason', () => {
    expect(answers('\n\nfor (const id of ids) await get(id) // fellow:allow FW-SQL-006 at most five parts')).toEqual([{ line: 3, reason: 'at most five parts' }])
    expect(answers('\n// fellow:allow FW-SQL-006: at most five parts\nfor (const id of ids) await get(id)')).toEqual([{ line: 2, reason: 'at most five parts' }])
    expect(answers('/**\n * fellow:allow FW-SQL-006 at most five parts */\nfor (const id of ids) await get(id)')).toEqual([{ line: 2, reason: 'at most five parts' }])
    expect(answers('\n-- fellow:allow FW-MIG-003 the list of countries has no owner\ncreate table countries ()', { id: 'FW-MIG-003' })).toEqual([{ line: 2, reason: 'the list of countries has no owner' }])
  })

  test('as people write a comment: in several lines, for two rules, in a file of Windows', () => {
    expect(answers('// fellow:allow FW-SQL-006\n// a request has at most five parts\nfor (const id of ids) await get(id)')).toEqual([{ line: 1, reason: 'a request has at most five parts' }])
    expect(answers('// fellow:allow FW-SQL-006 at most five parts,\n// as the form says\nfor (const id of ids) await get(id)')).toEqual([{ line: 1, reason: 'at most five parts, as the form says' }])
    expect(answers('\n// fellow:allow FW-CODE-008, FW-SQL-006 at most five parts\nfor (const id of ids) await get(id)')).toEqual([{ line: 2, reason: 'at most five parts' }])
    expect(answers('\r\n// fellow:allow FW-SQL-006 at most five parts\r\nfor (const id of ids) await get(id)\r\n')).toEqual([{ line: 2, reason: 'at most five parts' }])
  })

  test('anywhere in the file, when the warning is about all of it', () => {
    expect(answers('const a = 1\n\n\n// fellow:allow FW-SQL-006 at most five parts\n', { line: undefined })).toEqual([{ line: 4, reason: 'at most five parts' }])
    expect(answers('const a = 1\n\n\n// fellow:allow FW-CODE-006 the seed calls it by its name\n', { id: 'FW-CODE-006', line: 1 })).toEqual([{ line: 4, reason: 'the seed calls it by its name' }])
    // `make:migration` begins the file with a comment of its own.
    expect(answers('-- Migration: later (notes)\n\n-- fellow:allow FW-MIG-007 it ran like this in every database\n', { id: 'FW-MIG-007', line: 1 })).toEqual([{ line: 3, reason: 'it ran like this in every database' }])
    expect(answers('export {}\n// fellow:allow FW-ARCH-005 the other one is only read by the seed\n', { id: 'FW-ARCH-005', line: undefined })).toEqual([{ line: 2, reason: 'the other one is only read by the seed' }])
  })

  test('above the statement or the loop that the warning is in, however long it is', async () => {
    const loop = (comment: string) => `import { query } from '@fellowframework/core'

export async function deliver(to: string): Promise<void> {
  const ids = to.split(',')
  ${comment}
  for (const id of ids) {
    if (id === '') continue

    await query(
      \`select 1
         from generate_series(1, 2) as n
        where $1 = n::text\`,
      [id],
    )
  }
}
`
    rmSync(join(root, FILE))
    // Who reads waits for each of them.
    write('modules/notes/routes/note.send.ts', route('await deliver(input.query.to)').replace("'POST'", "'GET'").replace('input: { body:', 'input: { query:'))
    const of = async (comment: string) => {
      write('modules/notes/services/deliver.ts', loop(comment))
      const { data, diagnostics } = await fellow('check')
      return { said: diagnostics.filter(({ id }) => id === 'FW-SQL-006').map(({ line }) => line), allowed: data.allowed }
    }
    expect(await of('// One by one.')).toEqual({ said: [9], allowed: undefined })
    expect(await of('// fellow:allow FW-SQL-006 a note has few parts')).toEqual({ said: [], allowed: [expect.objectContaining({ id: 'FW-SQL-006', line: 5, reason: 'a note has few parts' })] })
  })

  test('a migration that destroys data is answered by who approves it, and by no comment', () => {
    const file = 'modules/notes/migrations/0002_drop.sql'
    write(file, '-- fellow:allow FW-MIG-004 nobody uses this table any more\ndrop table notes_old;\n')
    const drop = warning({ id: 'FW-MIG-004', file, line: 2 })
    expect(takeAllowed(root, [drop])).toEqual({ diagnostics: [drop], allowed: [] })
    recordApproval(root, { action: 'migration.destructive', target: file, digest: fileDigest(root, file)!, reason: 'copied to the archive', approvedBy: 'Ana', approvedAt: '2026-12-25T12:00:00.000Z' })
    expect(takeAllowed(root, [drop]).allowed).toEqual([expect.objectContaining({ id: 'FW-MIG-004', reason: 'approved by Ana: copied to the archive' })])
    // The approval is of what the file had.
    write(file, 'drop table notes_old;\ndrop table notes_notes;\n')
    expect(takeAllowed(root, [drop]).allowed).toEqual([])
    rmSync(join(root, '.fellow'), { recursive: true, force: true })
    rmSync(join(root, file))
  })

  test('is not answered without a reason, by another rule, from far away or by a text', () => {
    expect(answers('\n// fellow:allow FW-SQL-006\nfor (const id of ids) await get(id)')).toEqual([])
    expect(answers('\n// fellow:allow FW-SQL-006 ok\nfor (const id of ids) await get(id)')).toEqual([])
    expect(answers('\n// fellow:allow FW-SQL-005 at most five parts\nfor (const id of ids) await get(id)')).toEqual([])
    expect(answers('// fellow:allow FW-SQL-006 at most five parts\n\nfor (const id of ids) await get(id)')).toEqual([])
    expect(answers("\n\nconst text = 'fellow:allow FW-SQL-006 at most five parts'")).toEqual([])
  })

  test('is not answered when it is an error, or waits for a person or the environment', () => {
    const comment = (id: string) => `\n// fellow:allow ${id} because I say that it is\nfor (const id of ids) await get(id)`
    expect(answers(comment('FW-SQL-006'), { severity: 'error' })).toEqual([])
    for (const id of ['FW-APPROVAL-003', 'FW-ENV-002', 'FW-LINT-001', 'FW-DEPLOY-001', 'FW-AGENT-004']) expect(answers(comment(id), { id })).toEqual([])
  })
})
