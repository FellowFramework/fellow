import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { readApprovals, recordApproval, requiredApprovals } from '../src/agent/approvals'
import { buildPack } from '../src/agent/pack'
import { search } from '../src/agent/rank'
import { CONTEXT_LANGUAGES, expandQuery, scanFileSymbols, tokenize, type SearchItem } from '../src/agent/search'
import { nextTaskNumber, resolveTask } from '../src/agent/tasks'
import { contractsInWords, lastFailedFiles, parallelPlan, parseJunit, resolveTestEnv, runTests } from '../src/agent/tests'
import { UsageError, confirmInteractive, isAffirmative } from '../src/runtime'

const root = join(import.meta.dir, `.tmp-agent-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')

async function fellow(...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '' } })
  const stdout = await new Response(child.stdout).text()
  const exitCode = await child.exited
  return { exitCode, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; file?: string; message: string }[] } }
}

beforeAll(async () => {
  mkdirSync(join(root, 'modules'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"scratch","type":"module"}')
  writeFileSync(join(root, '.gitignore'), '*.log\n')
  // Its own repository: .gitignore is honoured only inside one, and CI checks the code out without git metadata.
  Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
  await fellow('make:module', 'tasks', '--description', 'Task tracking.')
  await fellow('make:route', 'tasks.task.archive', '--method', 'POST', '--path', '/api/tasks/:id/archive')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('context engine', () => {
  test('tokenizes identifiers and maps Portuguese requests to code vocabulary', () => {
    expect(tokenize('archiveDocument records.documents_list')).toEqual(['archive', 'document', 'record', 'document', 'list'])
    expect(expandQuery('arquivar documentos')).toEqual(expect.arrayContaining(['arquivar', 'archive', 'documento', 'document']))
  })

  test('ranks names above descriptions and cuts packs to the budget with traceable sources', () => {
    const items: SearchItem[] = [
      { kind: 'route', name: 'tasks.task.archive', file: 'a.ts', summary: '', text: 'archive' },
      { kind: 'docs', name: 'routes: Pipeline', file: 'fellow docs routes', summary: '', text: 'the archive of requests and a very long text '.repeat(20) },
      { kind: 'entity', name: 'billing.invoice', file: 'b.ts', summary: '', text: 'invoice' },
    ]
    expect(search(items, 'arquivar tarefa')[0]!.name).toBe('tasks.task.archive')
    expect(search(items, 'nothing-matches-this')).toEqual([])
  })

  test('a pack shows the places of each file that have the words, wherever they are, within the budget', () => {
    const file = join(root, 'pack-source.ts')
    const lines = Array.from({ length: 200 }, (_, index) => `export const line${index} = '${'x'.repeat(40)}'`)
    lines[60] = '// The invoice is sent once a month.'
    lines[150] = "export const invoiceTotal = 'invoice'"
    writeFileSync(file, lines.join('\n'))
    const items: SearchItem[] = [{ kind: 'service', name: 'line0', file: 'pack-source.ts', source: file, summary: '', text: '', symbols: ['line0'] }]
    const pack = buildPack(items, 'invoice', 4000)
    expect(pack.entries).toHaveLength(1)
    expect(pack.entries[0]!.source).toMatchObject({ file: 'pack-source.ts', lines: [58, 154], ranges: [[58, 64], [148, 154]] })
    expect(pack.entries[0]!.content).toStartWith('@@ 58\nexport const line57')
    expect(pack.entries[0]!.content).toContain('\n@@ 148\n')
    expect(pack.entries[0]!.source.sha).toHaveLength(16)
    // What is counted is what is sent, in each of the two formats.
    expect(pack.usedTokens).toBeGreaterThanOrEqual(Math.floor(JSON.stringify(pack.entries).length / 4))
    expect(buildPack(items, 'invoice', 4000, 'text').usedTokens).toBeLessThan(pack.usedTokens)
    expect(buildPack(items, 'invoice', 60)).toMatchObject({ entries: [], omitted: [{ kind: 'service', file: 'pack-source.ts' }] })
    // A file that fits is shown whole.
    writeFileSync(file, lines.slice(58, 64).join('\n'))
    expect(buildPack(items, 'invoice', 4000).entries[0]!.source).toEqual({ file: 'pack-source.ts', lines: [1, 6], sha: expect.any(String) })
  })

  test('a component that no contract names is found by what is in it, and tests and docs are only named', async () => {
    mkdirSync(join(root, 'src/components'), { recursive: true })
    writeFileSync(join(root, 'src/components/Badge.vue'), '<script setup lang="ts">\nimport { tone } from \'./tone\'\n</script>\n<template><i title="Overdue parcel">{{ tone }}</i></template>\n')
    writeFileSync(join(root, 'src/components/tone.ts'), "export const tone = 'red'\n")
    const run = async (...args: string[]) => (await fellow('context', ...args)).result.data
    try {
      const [list, pack, task] = await Promise.all([run('overdue parcel'), run('overdue parcel', '--pack'), run('archive a task', '--pack')])
      expect(list.results[0]).toMatchObject({ kind: 'component', name: 'Badge', file: 'src/components/Badge.vue' })
      expect(pack.entries.map((entry: { source: { file: string }; reason?: string }) => [entry.source.file, entry.reason])).toEqual([
        ['src/components/Badge.vue', undefined],
        ['src/components/tone.ts', 'imported-by Badge'],
      ])
      const kinds = new Set(task.entries.map((entry: { kind: string }) => entry.kind))
      expect(['test', 'docs', 'conventions'].some((kind) => kinds.has(kind))).toBe(false)
      expect(task.entries.map((entry: { source: { file: string } }) => entry.source.file)).toContain('modules/tasks/routes/task.archive.ts')
      expect(task.omitted.map((entry: { kind: string }) => entry.kind)).toEqual(expect.arrayContaining(['test', 'docs']))
    } finally {
      rmSync(join(root, 'src/components'), { recursive: true, force: true })
    }
  })

  test('supports all 11 major-economy languages and expands 1-hop AST local imports in context packs', () => {
    expect(CONTEXT_LANGUAGES).toEqual(['en', 'zh', 'de', 'ja', 'hi', 'fr', 'ru', 'it', 'pt', 'ko', 'es'])
    // Chinese, Japanese, Korean (with particles), Russian (with inflections), Hindi, German, French, Italian, Spanish
    expect(expandQuery('多租户权限隔离')).toEqual(expect.arrayContaining(['tenant', 'rls', 'permission', 'isolation']))
    expect(expandQuery('認証ページとキュー')).toEqual(expect.arrayContaining(['auth', 'page', 'queue', 'job']))
    expect(expandQuery('테넌트 권한을 페이지에')).toEqual(expect.arrayContaining(['tenant', 'permission', 'page']))
    expect(expandQuery('миграции арендатора права')).toEqual(expect.arrayContaining(['migration', 'tenant', 'permission']))
    expect(expandQuery('किरायेदार अनुमति माइग्रेशन')).toEqual(expect.arrayContaining(['tenant', 'permission', 'migration']))
    expect(expandQuery('Mandant Berechtigung löschen')).toEqual(expect.arrayContaining(['tenant', 'permission', 'delete']))
    expect(expandQuery('locataire autorisation créer')).toEqual(expect.arrayContaining(['tenant', 'permission', 'create']))
    expect(expandQuery('permesso migrazione archiviare')).toEqual(expect.arrayContaining(['permission', 'migration', 'archive']))
    expect(expandQuery('permiso migracion')).toEqual(expect.arrayContaining(['permission', 'migration']))

    const svcFile = join(root, 'svc.ts')
    const routeFile = join(root, 'route.ts')
    writeFileSync(svcFile, 'export function moveAway(id: string) { return id }\n')
    writeFileSync(routeFile, "import { moveAway } from './svc'\nexport const run = () => moveAway('1')\n")
    const scannedRoute = scanFileSymbols(root, 'route.ts', readFileSync(routeFile, 'utf8'))
    const scannedSvc = scanFileSymbols(root, 'svc.ts', readFileSync(svcFile, 'utf8'))
    expect(scannedRoute.imports).toEqual(['svc.ts'])
    expect(scannedSvc.symbols).toEqual(['moveAway'])

    const pack = buildPack(
      [
        { kind: 'route', name: 'tasks.task.archive', file: 'route.ts', source: routeFile, imports: scannedRoute.imports, symbols: scannedRoute.symbols, summary: 'POST /archive', text: 'archive task route' },
        { kind: 'service', name: 'moveAway', file: 'svc.ts', source: svcFile, symbols: scannedSvc.symbols, summary: 'helper', text: 'unrelated helper' },
      ],
      '归档任务',
      4000,
    )
    expect(pack.entries.map((entry) => entry.source.file)).toEqual(['route.ts', 'svc.ts'])
    expect(pack.entries[1]!.reason).toBe('imported-by tasks.task.archive')
  })
})

describe('task planner and evidence', () => {
  test('a new task takes the highest number plus one, so a missing task never makes two share a number', () => {
    const scratch = join(import.meta.dir, `.tmp-task-number-${process.pid}`)
    try {
      expect(nextTaskNumber(scratch)).toBe(1)
      for (const name of ['0001-a', '0003-c', '0014-n', 'notes']) mkdirSync(join(scratch, '.fellow/tasks', name), { recursive: true })
      expect(nextTaskNumber(scratch)).toBe(15)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('a skeleton plan is rejected until it is complete and traceable', async () => {
    const created = await fellow('task:new', 'Arquivar tarefas concluídas')
    expect(created.exitCode).toBe(0)
    const id = created.result.data.id as string
    expect(id).toBe('0001-arquivar-tarefas-concluidas')
    expect(created.result.data.context.map((item: { name: string }) => item.name)).toContain('tasks.task.archive')

    const empty = await fellow('task:check', id)
    expect(empty.exitCode).toBe(1)
    expect(empty.result.diagnostics.map((d) => d.id)).toEqual(expect.arrayContaining(['FW-TASK-001', 'FW-TASK-004']))

    const file = join(root, '.fellow/tasks', id, 'plan.json')
    const plan = {
      id,
      request: 'Arquivar tarefas concluídas',
      requirements: [{ id: 'R1', text: 'Done tasks can be archived.' }, { id: 'R2', text: 'Only owners archive.' }],
      ambiguities: [{ question: 'Can archived tasks be restored?', resolution: null }],
      scope: { items: [{ kind: 'route', id: 'tasks.task.archive', change: 'modify' }, { kind: 'route', id: 'billing.invoice.pay', change: 'add' }, { kind: 'entity', id: 'tasks.ghost', change: 'modify' }] as { kind: string; id: string; change: string; note?: string }[], files: [] },
      acceptance: [{ id: 'A1', criterion: 'Archiving works', requirements: ['R1'], verifiedBy: ['succeeds for an authorized identity'] }],
    }
    writeFileSync(file, JSON.stringify(plan))
    const ids = (await fellow('task:check', id)).result.diagnostics.map((d) => d.id)
    expect(ids).toEqual(expect.arrayContaining(['FW-TASK-002', 'FW-TASK-003', 'FW-TASK-005', 'FW-TASK-006']))

    plan.ambiguities[0]!.resolution = 'No.' as never
    // Modifying a route's body/handler without touching access must NOT over-predict auth.change.
    plan.scope.items = [{ kind: 'route', id: 'tasks.task.archive', change: 'modify', note: 'add optional reason field to body' }]
    plan.acceptance.push({ id: 'A2', criterion: 'Others are refused', requirements: ['R2'], verifiedBy: ['rejects anonymous and unauthorized callers'] })
    writeFileSync(file, JSON.stringify(plan))
    const ordinary = await fellow('task:check', id)
    expect(ordinary.result.diagnostics).toEqual([])
    expect(ordinary.result.data.predictedApprovals).toEqual([])

    // Modifying a route's access rules (or touching roles/policies/permissions) DOES predict auth.change.
    plan.scope.items = [{ kind: 'route', id: 'tasks.task.archive', change: 'modify', note: 'restrict access to owners' }]
    writeFileSync(file, JSON.stringify(plan))
    const valid = await fellow('task:check', id)
    expect(valid.result.diagnostics).toEqual([])
    expect(valid.result.data.predictedApprovals.map((approval: { action: string }) => approval.action)).toEqual(['auth.change'])
  })

  test('evidence is built from the diff and never claims what was not verified', async () => {
    const id = '0001-arquivar-tarefas-concluidas'
    mkdirSync(join(root, 'modules/tasks/services'), { recursive: true })
    writeFileSync(join(root, 'modules/tasks/services/archive.ts'), 'export function archiveTask() {}\n')
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(join(root, 'docs/notes.md'), '# Notes\n')
    // Build output and files .gitignore excludes are not part of the change.
    mkdirSync(join(root, 'public/_fellow'), { recursive: true })
    writeFileSync(join(root, 'public/_fellow/main-abc123.js'), 'console.log(1)\n')
    writeFileSync(join(root, 'debug.log'), 'noise\n')
    // A baseline taken by an older CLI may list such files; they are not reported as deleted either.
    const baselineFile = join(root, '.fellow/tasks', id, 'baseline.json')
    const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'))
    baseline.files['public/_fellow/old-chunk.js'] = '0'
    baseline.files['old.log'] = '0'
    writeFileSync(baselineFile, JSON.stringify(baseline))
    const evidence = await fellow('task:evidence', id, '--no-tests', '--no-types')
    expect(evidence.exitCode).toBe(1)
    const data = evidence.result.data
    expect(data.status).toBe('incomplete')
    expect(data.files.created).toEqual(['docs/notes.md', 'modules/tasks/services/archive.ts'])
    expect(data.files.deleted).toEqual([])
    expect(data.outOfScope).toEqual(['docs/notes.md'])
    expect(data.acceptance.every((criterion: { status: string }) => criterion.status === 'unverified')).toBe(true)
    expect(data.notVerified).toEqual(expect.arrayContaining(['Tests were not run (--no-tests).', 'Type checking was not run.']))
    expect(readFileSync(join(root, data.report.markdown), 'utf8')).toContain('**Status:** incomplete')
    const list = await fellow('task:list')
    expect(list.result.data.tasks[0]).toMatchObject({ id, status: 'incomplete' })
  })
})

describe('plans checked against the start of the task', () => {
  // Before the ones below: they add tables, and without a database the tests of the scratch project would not run.
  test('the evidence says which changed routes had their contract verified, and why not the others', async () => {
    const created = await fellow('task:new', 'Contar tarefas', '--module', 'tasks', '--test', 'tasks.count.show succeeds')
    const id = created.result.data.id as string
    expect((await fellow('make:route', 'tasks.count.show')).exitCode).toBe(0)
    expect((await fellow('make:route', 'tasks.count.reset', '--method', 'POST')).exitCode).toBe(0)
    const reset = join(root, 'modules/tasks/routes/count.reset.ts')
    writeFileSync(reset, readFileSync(reset, 'utf8').replace('return { ok: true }', "throw errors.conflict('tasks.count.busy', 'Busy.')").replace('import { defineRoute', 'import { defineRoute, errors'))
    const without = (await fellow('task:evidence', id)).result.data
    expect(without.notVerified).toContain('Route tasks.count.show changed and its contract was not verified (`fellow make:contracts tasks` writes the test that does it).')

    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../core/node_modules/fast-check'), join(root, 'node_modules/fast-check'), 'dir')
    const file = join(root, 'modules/tasks/tests/contracts.test.ts')
    writeFileSync(file, `import { expect, test } from 'bun:test'
import { createTestApp } from '@fellowframework/core/testing'
test('contracts', async () => {
  const app = await createTestApp()
  expect((await app.checkContracts({ module: 'tasks' })).failures).toEqual([])
  await app.close()
})
`)
    const { data } = (await fellow('task:evidence', id)).result
    const about = (route: string) => (data.notVerified as string[]).filter((line) => line.startsWith(`Route ${route} `))
    expect(about('tasks.count.show')).toEqual([])
    expect(about('tasks.count.reset')).toEqual([expect.stringMatching(/^Route tasks\.count\.reset changed and its contract was not verified: no case succeeded \(\d+ × 409 tasks\.count\.busy\)/)])
    expect(data.tests.contracts.failures).toEqual([])
    expect(readFileSync(join(root, '.fellow/tasks', id, 'evidence.md'), 'utf8')).toMatch(/Contracts: \d+ route\(s\), \d+ drawn case\(s\), 0 failure\(s\), \d+ not verified/)
    for (const path of ['routes/count.show.ts', 'routes/count.reset.ts', 'tests/count.show.test.ts', 'tests/count.reset.test.ts', 'tests/contracts.test.ts']) rmSync(join(root, 'modules/tasks', path))
  }, 60_000)

  test('what the task adds or removes is not reported as already there or missing once it is done', async () => {
    await fellow('make:route', 'tasks.task.snooze', '--method', 'POST')
    const created = await fellow('task:new', 'Lembrar tarefas atrasadas')
    const id = created.result.data.id as string
    const dir = join(root, '.fellow/tasks', id)
    const baselineText = readFileSync(join(dir, 'baseline.json'), 'utf8')
    const baseline = JSON.parse(baselineText)
    expect(baseline.$note).toContain('Not meant to be read')
    expect(Object.values(baseline.contracts.route as Record<string, string>).every((digest) => /^[0-9a-f]{16}$/.test(digest))).toBe(true)
    expect(Object.keys(baseline.contracts.route)).toContain('tasks.task.snooze')

    // Carry the plan out first, as an agent does: generators, then deleting the route the task removes.
    expect((await fellow('make:route', 'tasks.reminder.send', '--method', 'POST')).exitCode).toBe(0)
    expect((await fellow('make:entity', 'tasks.reminder', '--fields', 'note:text')).exitCode).toBe(0)
    rmSync(join(root, 'modules/tasks/routes/task.snooze.ts'))
    rmSync(join(root, 'modules/tasks/tests/task.snooze.test.ts'))
    mkdirSync(join(root, 'qa'), { recursive: true })
    writeFileSync(join(root, 'qa/check.mjs'), 'console.log("by hand")\n')
    const migration = readdirSync(join(root, 'modules/tasks/migrations')).find((file) => file.endsWith('_create_tasks_reminders.sql'))!.replace(/\.sql$/, '')
    const plan = {
      id,
      request: 'Lembrar tarefas atrasadas',
      requirements: [{ id: 'R1', text: 'Overdue tasks get a reminder.' }],
      ambiguities: [],
      scope: {
        items: [
          { kind: 'route', id: 'tasks.reminder.send', change: 'add' },
          { kind: 'entity', id: 'tasks.reminder', change: 'add' },
          { kind: 'route', id: 'tasks.task.snooze', change: 'remove' },
          { kind: 'route', id: 'tasks.task.archive', change: 'add' },
          // By file: the migration make:entity just wrote is new; the service existed before task:new.
          { kind: 'migration', id: migration, change: 'add' },
          { kind: 'service', id: 'tasks.archiveTask', change: 'add' },
        ],
        files: [],
      },
      acceptance: [{ id: 'A1', criterion: 'A reminder is sent', requirements: ['R1'], verifiedBy: ['tasks.reminder.send succeeds', 'qa/check.mjs'] }],
    }
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan))
    const check = await fellow('task:check', id)
    expect(check.exitCode).toBe(0)
    const found = check.result.diagnostics.map((d) => `${d.id} ${d.message}`)
    // Only what existed before the task started is reported, and the hand-run script is flagged.
    expect(found.filter((line) => line.startsWith('FW-TASK-005'))).toEqual([
      'FW-TASK-005 route "tasks.task.archive" already existed when the task started.',
      'FW-TASK-005 service "tasks.archiveTask" already existed when the task started.',
    ])
    expect(found.filter((line) => line.startsWith('FW-TASK-007'))).toHaveLength(1)
    expect(found.find((line) => line.startsWith('FW-TASK-007'))).toContain('"qa/check.mjs" is a file that `fellow test` does not run')

    const evidence = await fellow('task:evidence', id, '--no-tests', '--no-types')
    const notVerified = (evidence.result.data.notVerified as string[]).find((line) => line.startsWith('A1:'))
    expect(notVerified).toContain('qa/check.mjs is a file that `fellow test` does not run')
    expect(evidence.result.data.contracts).toEqual(expect.arrayContaining([{ kind: 'route', id: 'tasks.reminder.send', change: 'added' }, { kind: 'route', id: 'tasks.task.snooze', change: 'removed' }]))
    expect(evidence.result.data.contracts.filter((change: { change: string }) => change.change === 'changed')).toEqual([])
  })

  test('a small change gets a complete plan from task:new --test --module, and the usual evidence', async () => {
    expect((await fellow('task:new', 'Corrigir rótulo', '--test', 'archive')).exitCode).toBe(2) // --test needs --module
    const before = readdirSync(join(root, '.fellow/tasks')).length
    const unknown = await fellow('task:new', 'Corrigir rótulo', '--test', 'archive', '--module', 'ghost')
    expect(unknown.exitCode).toBe(2)
    expect(JSON.stringify(unknown.result)).toContain('Unknown module(s): ghost')
    expect((await fellow('task:new', 'Corrigir rótulo', '--test', 'qa/check.mjs', '--module', 'tasks')).exitCode).toBe(2)
    expect(readdirSync(join(root, '.fellow/tasks')).length).toBe(before) // nothing written for refused input

    const created = await fellow('task:new', 'Corrigir rótulo do arquivamento', '--module', 'tasks', '--test', 'tasks.task.archive succeeds', '--test=-x, with a comma')
    expect(created.exitCode).toBe(0)
    expect(created.result.data.complete).toBe(true)
    const id = created.result.data.id as string
    const plan = JSON.parse(readFileSync(join(root, '.fellow/tasks', id, 'plan.json'), 'utf8'))
    expect(plan.requirements).toEqual([{ id: 'R1', text: 'Corrigir rótulo do arquivamento' }])
    expect(plan.acceptance[0]).toMatchObject({ criterion: 'Corrigir rótulo do arquivamento', verifiedBy: ['tasks.task.archive succeeds', '-x, with a comma'] })
    expect(plan.scope.items).toEqual([{ kind: 'module', id: 'tasks', change: 'modify' }])
    const check = await fellow('task:check', id)
    expect({ exitCode: check.exitCode, diagnostics: check.result.diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })

    // A change inside the module is in scope; the evidence is the same as for a full plan.
    writeFileSync(join(root, 'modules/tasks/services/label.ts'), 'export const label = "Arquivar"\n')
    const evidence = await fellow('task:evidence', id, '--no-tests', '--no-types')
    expect(evidence.result.data.files.created).toContain('modules/tasks/services/label.ts')
    expect(evidence.result.data.outOfScope.filter((path: string) => path.startsWith('modules/tasks/'))).toEqual([])
    expect(evidence.result.data.checks.plan.valid).toBe(true)
    expect(evidence.result.data.status).toBe('incomplete') // tests were not run, so nothing is proven
  })

  test('a baseline written before compact digests compares equal to the same project', async () => {
    const { compactContracts, contractsOf, diffContracts } = await import('../src/agent/snapshot')
    const full = await contractsOf(root)
    expect(full).not.toBeNull()
    const compact = compactContracts(full)
    expect(diffContracts(full, compact)).toEqual([])
    expect(diffContracts(compact, full)).toEqual([])
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length)
  })
})

describe('assisted fixes and approvals', () => {
  test('fix plans first, then declares a missing permission', async () => {
    const manifest = join(root, 'modules/tasks/module.ts')
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/\s*'tasks\.task\.archive'.*\n/, '\n'))
    expect((await fellow('check', '--no-types')).result.diagnostics.map((d) => d.id)).toContain('FW-ROUTE-008')
    const dry = await fellow('fix', '--dry-run')
    expect(dry.result.data.outcomes).toContainEqual(expect.objectContaining({ diagnostic: 'FW-ROUTE-008', status: 'fixed' }))
    expect(readFileSync(manifest, 'utf8')).not.toContain("'tasks.task.archive'")
    expect((await fellow('fix')).exitCode).toBe(0)
    expect((await fellow('check', '--no-types')).result.diagnostics.filter((d) => d.id === 'FW-ROUTE-008')).toEqual([])
  })

  test('approvals cannot be given non-interactively', async () => {
    const result = await fellow('approve', 'migration.destructive', 'modules/tasks/module.ts')
    expect(result.exitCode).toBe(2)
    expect(result.result.diagnostics[0]!.id).toBe('FW-APPROVAL-002')
  })

  test('required approvals come from the actual change and are bound to its content', () => {
    const migration = 'modules/tasks/migrations/0009_drop_old.sql'
    mkdirSync(join(root, 'modules/tasks/migrations'), { recursive: true })
    writeFileSync(join(root, migration), 'drop table tasks_old;\n')
    const files = { created: [migration], modified: [], deleted: [] }
    const roleChange = [{ kind: 'role', id: 'tasks.manager', change: 'changed' as const }]
    const required = requiredApprovals(root, 'T1', files, roleChange)
    expect(required.map((entry) => [entry.action, entry.approved])).toEqual([
      ['migration.destructive', false],
      ['auth.change', false],
    ])
    recordApproval(root, { action: 'migration.destructive', target: migration, digest: required[0]!.digest, approvedBy: 'Ana', approvedAt: new Date().toISOString() })
    expect(requiredApprovals(root, 'T1', files, [])[0]).toMatchObject({ approved: true, approvedBy: 'Ana' })
    writeFileSync(join(root, migration), 'drop table tasks_old cascade;\n')
    expect(requiredApprovals(root, 'T1', files, [])[0]!.approved).toBe(false)
    // Adding a permission or a route is ordinary work.
    expect(requiredApprovals(root, 'T1', { created: [], modified: [], deleted: [] }, [{ kind: 'permission', id: 'tasks.task.x', change: 'added' }])).toEqual([])
    rmSync(join(root, migration))
  })

  test('code that issues credentials, configures external auth or declares signature: external requires auth.change without test or public.ts false positives', async () => {
    const scratch = join(import.meta.dir, `.tmp-auth-approvals-${process.pid}`)
    mkdirSync(join(scratch, 'modules/integracao/routes'), { recursive: true })
    mkdirSync(join(scratch, 'modules/integracao/services'), { recursive: true })
    mkdirSync(join(scratch, 'modules/integracao/tests'), { recursive: true })
    mkdirSync(join(scratch, 'modules/contas/services'), { recursive: true })
    mkdirSync(join(scratch, 'modules/tasks/policies'), { recursive: true })
    try {
      // 1. A newly added route minting a token with signToken + signature: 'external' requires auth.change.
      const tokenRoute = 'modules/integracao/routes/token.create.ts'
      writeFileSync(
        join(scratch, tokenRoute),
        `import { defineRoute, signToken, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'integracao.token.create', method: 'POST', path: '/api/integracao/token', signature: 'external', access: 'public', tenant: 'none', output: z.object({ token: z.string() }), handler: async () => ({ token: await signToken({ subject: 'u', tenantId: null }) }) })\n`,
      )
      const direct = requiredApprovals(scratch, 'T-token', { created: [tokenRoute], modified: [], deleted: [] }, [])
      expect(direct).toHaveLength(1)
      expect(direct[0]).toMatchObject({ action: 'auth.change', approved: false })
      expect(direct[0]!.why).toContain('signToken')
      expect(direct[0]!.why).toContain("signature: 'external'")

      // 2. Services introducing startSession, createOidcClient, jwksBearer, userinfoBearer, buildIdentity or definePolicy require auth.change.
      for (const [name, snippet] of [
        ['startSession', `import { startSession } from '@fellowframework/core'\nexport const go = () => startSession({ subject: 'u', tenantId: null })\n`],
        ['createOidcClient', `import { createOidcClient } from '@fellowframework/core'\nexport const c = createOidcClient({ issuer: 'https://a', clientId: 'x', redirectUri: 'https://a/cb' })\n`],
        ['jwksBearer', `import { jwksBearer } from '@fellowframework/core'\nexport const b = jwksBearer({ issuer: 'https://a', audience: 'api', resolve: () => null })\n`],
        ['userinfoBearer', `import { userinfoBearer } from '@fellowframework/core'\nexport const b = userinfoBearer({ issuer: 'https://a', resolve: () => null })\n`],
        ['definePolicy', `import { definePolicy } from '@fellowframework/core'\nexport const p = definePolicy({ name: 'integracao.x', abilities: {} })\n`],
      ] as const) {
        const svc = `modules/integracao/services/check-${name}.ts`
        writeFileSync(join(scratch, svc), snippet)
        const hits = requiredApprovals(scratch, `T-${name}`, { created: [svc], modified: [], deleted: [] }, [])
        expect(hits.map((entry) => entry.action)).toEqual(['auth.change'])
        expect(hits[0]!.why).toContain(name)
      }

      // 3. A new route calling a pre-existing credential-issuing service (direct or via public.ts) requires auth.change,
      //    and editing the pre-existing service invalidates the recorded approval digest.
      const issuerSvc = 'modules/contas/services/issuer.ts'
      const helperSvc = 'modules/contas/services/url.ts'
      const contasPublic = 'modules/contas/public.ts'
      writeFileSync(join(scratch, issuerSvc), `import { signToken } from '@fellowframework/core'\nexport const issue = () => signToken({ subject: 'u', tenantId: null })\n`)
      writeFileSync(join(scratch, helperSvc), `export const publicUrl = () => 'https://app.example'\n`)
      writeFileSync(join(scratch, contasPublic), `export { issue } from './services/issuer'\nexport { publicUrl } from './services/url'\n`)

      const indirectRoute = 'modules/integracao/routes/exchange.create.ts'
      writeFileSync(
        join(scratch, indirectRoute),
        `import { issue } from '../../contas/public'\nexport const run = () => issue()\n`,
      )
      const indirect = requiredApprovals(scratch, 'T-indirect', { created: [indirectRoute], modified: [], deleted: [] }, [])
      expect(indirect).toHaveLength(1)
      expect(indirect[0]!.why).toContain('calls credential-issuing service modules/contas/services/issuer.ts (signToken)')
      recordApproval(scratch, { action: 'auth.change', target: 'T-indirect', digest: indirect[0]!.digest, approvedBy: 'Ana', approvedAt: new Date().toISOString() })
      expect(requiredApprovals(scratch, 'T-indirect', { created: [indirectRoute], modified: [], deleted: [] }, [])[0]!.approved).toBe(true)
      writeFileSync(join(scratch, issuerSvc), `import { signToken } from '@fellowframework/core'\nexport const issue = () => signToken({ subject: 'u', tenantId: null, permissions: ['*'] })\n`)
      expect(requiredApprovals(scratch, 'T-indirect', { created: [indirectRoute], modified: [], deleted: [] }, [])[0]!.approved).toBe(false)

      // 4. Policy directory files, policy contract changes, and API key helpers require auth.change.
      const policyFile = 'modules/tasks/policies/document.ts'
      writeFileSync(join(scratch, policyFile), `export const ok = true\n`)
      expect(requiredApprovals(scratch, 'T-pol', { created: [policyFile], modified: [], deleted: [] }, []).map((entry) => entry.action)).toEqual(['auth.change'])
      expect(requiredApprovals(scratch, 'T-pol-c', { created: [], modified: [], deleted: [] }, [{ kind: 'policy', id: 'tasks.doc', change: 'changed' }]).map((entry) => entry.action)).toEqual(['auth.change'])

      const apiKeyFile = 'modules/integracao/services/keys.ts'
      writeFileSync(join(scratch, apiKeyFile), `import { createApiKey, rotateApiKey } from '@fellowframework/core'\nexport const mint = () => [createApiKey, rotateApiKey]\n`)
      const apiKeyReq = requiredApprovals(scratch, 'T-apikey', { created: [apiKeyFile], modified: [], deleted: [] }, [])
      expect(apiKeyReq).toHaveLength(1)
      expect(apiKeyReq[0]!.action).toBe('auth.change')
      expect(apiKeyReq[0]!.why).toContain('createApiKey')
      writeFileSync(join(scratch, 'app.ts'), `import { apiKeyBearer, defineApp } from '@fellowframework/core'\nexport default defineApp({ bearer: [apiKeyBearer()] })\n`)
      expect(requiredApprovals(scratch, 'T-apikey-app', { created: [], modified: ['app.ts'], deleted: [] }, []).map((entry) => entry.action)).toEqual(['auth.change'])

      // 5. No false positives: tests calling signToken, routes importing an unrelated symbol from public.ts, or comments.
      const testFile = 'modules/integracao/tests/token.test.ts'
      const safeRoute = 'modules/integracao/routes/list.get.ts'
      writeFileSync(join(scratch, testFile), `import { signToken, startSession } from '@fellowframework/core'\nexport const t = [signToken, startSession]\n`)
      writeFileSync(
        join(scratch, safeRoute),
        `// Unlike signToken or signature: 'external', this route only reads publicUrl.\nimport { publicUrl } from '../../contas/public'\nexport const run = () => publicUrl()\n`,
      )
      expect(requiredApprovals(scratch, 'T-safe', { created: [testFile, safeRoute], modified: [], deleted: [] }, [])).toEqual([])

      // 6. app.ts key-level diffing: pure rendering keys (ssr, errorPage, notFoundPage) skip auth.change;
      // security keys still require it and name the changed keys; missing baseline fails closed.
      const { hashDefineAppKeys, taskPendingApprovals } = await import('../src/agent/approvals')
      writeFileSync(join(scratch, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: true, loginPath: '/login' })\n`)
      const baselineAppKeys = hashDefineAppKeys(scratch)
      expect(baselineAppKeys).not.toBeNull()
      writeFileSync(join(scratch, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: false, loginPath: '/login' })\n`)
      expect(requiredApprovals(scratch, 'T-app-ssr', { created: [], modified: ['app.ts'], deleted: [] }, [], { baselineAppKeys })).toEqual([])
      expect(requiredApprovals(scratch, 'T-app-nobase', { created: [], modified: ['app.ts'], deleted: [] }, []).map((entry) => entry.action)).toEqual(['auth.change'])
      writeFileSync(join(scratch, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: false, loginPath: '/other' })\n`)
      const appKeyChange = requiredApprovals(scratch, 'T-app-login', { created: [], modified: ['app.ts'], deleted: [] }, [], { baselineAppKeys })
      expect(appKeyChange).toHaveLength(1)
      expect(appKeyChange[0]!.why).toContain('app.ts changed (loginPath, ssr)')
      // Who is told, how long copies are kept and what may be spent are decisions of a person too.
      const declared = (keep: string) => writeFileSync(join(scratch, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ ssr: false, operations: { backup: { every: '24h', keep: '${keep}' } } })\n`)
      declared('30d')
      const declaredKeys = hashDefineAppKeys(scratch)!
      declared('2d')
      expect(requiredApprovals(scratch, 'T-app-operations', { created: [], modified: ['app.ts'], deleted: [] }, [], { baselineAppKeys: declaredKeys })).toMatchObject([{ action: 'auth.change', why: expect.stringContaining('app.ts changed (operations)') }])

      // 7. Tasks already in awaiting-approval keep their frozen evidence approvals when later tasks edit auth files.
      const frozenTask = join(scratch, '.fellow/tasks/0001-frozen')
      mkdirSync(frozenTask, { recursive: true })
      writeFileSync(join(frozenTask, 'baseline.json'), JSON.stringify({ files: {}, contracts: null }))
      writeFileSync(
        join(frozenTask, 'evidence.json'),
        JSON.stringify({
          status: 'awaiting-approval',
          approvals: [{ action: 'auth.change', target: '0001-frozen', digest: 'd1', why: 'role notes.editor changed', approved: false }],
        }),
      )
      const frozenPending = await taskPendingApprovals(scratch, '0001-frozen')
      expect(frozenPending).toHaveLength(1)
      expect(frozenPending[0]!.why).toBe('role notes.editor changed')
      recordApproval(scratch, { action: 'auth.change', target: '0001-frozen', digest: 'd1', approvedBy: 'Ana', approvedAt: new Date().toISOString() })
      expect(await taskPendingApprovals(scratch, '0001-frozen')).toEqual([])
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('task:evidence returns awaiting-approval when a task adds a route calling signToken', async () => {
    const scratch = join(import.meta.dir, `.tmp-evidence-auth-${process.pid}`)
    mkdirSync(join(scratch, 'modules/integracao/routes'), { recursive: true })
    mkdirSync(join(scratch, 'modules/integracao/tests'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(scratch, 'node_modules'), 'dir')
    writeFileSync(join(scratch, 'package.json'), '{"name":"evidence-auth","type":"module"}')
    writeFileSync(
      join(scratch, 'modules/integracao/module.ts'),
      `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'integracao', name: 'Integracao', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
    )
    writeFileSync(join(scratch, 'modules/integracao/public.ts'), 'export {}\n')
    const runHere = async (...args: string[]) => {
      const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', scratch], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '' } })
      const stdout = await new Response(child.stdout).text()
      return { exitCode: await child.exited, result: JSON.parse(stdout) as { ok: boolean; data: any } }
    }
    try {
      const created = await runHere('task:new', 'Emitir token curto', '--module', 'integracao', '--test', 'integracao.token.create mints token')
      expect(created.exitCode).toBe(0)
      const id = created.result.data.id as string
      writeFileSync(
        join(scratch, 'modules/integracao/routes/token.create.ts'),
        `import { defineRoute, signToken, z } from '@fellowframework/core'
export default defineRoute({
  id: 'integracao.token.create',
  method: 'POST',
  path: '/api/integracao/token',
  signature: 'external',
  access: 'public',
  tenant: 'none',
  output: z.object({ token: z.string() }),
  handler: async () => ({ token: await signToken({ subject: 'u1', tenantId: null }) }),
})
`,
      )
      writeFileSync(
        join(scratch, 'modules/integracao/tests/token.create.test.ts'),
        `import { expect, test } from 'bun:test'
test('integracao.token.create mints token', () => {
  expect('integracao.token.create').toBeTruthy()
})
`,
      )
      const evidence = await runHere('task:evidence', id, '--no-types')
      expect(evidence.result.data.status).toBe('awaiting-approval')
      expect(evidence.result.data.approvals).toContainEqual(expect.objectContaining({ action: 'auth.change', approved: false }))
      expect(evidence.result.data.approvals[0].why).toContain('signToken')
      expect(evidence.result.data.approvals[0].why).toContain("signature: 'external'")

      // Interactive approval in a real PTY accepts a short task prefix (`0001`), defaults to No on Enter/`n`,
      // and approves on `y`, recording the canonical full task id so `task:evidence` becomes complete.
      const runPty = async (args: string[], reply: string) => {
        const chunks: string[] = []
        let sent = false
        const proc = Bun.spawn(['bun', bin, ...args, '--cwd', scratch], {
          env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' },
          terminal: {
            cols: 120,
            rows: 30,
            data(term, data) {
              chunks.push(Buffer.from(data).toString('utf8'))
              if (!sent && chunks.join('').includes('Approve? [y/N]:')) {
                sent = true
                term.write(reply)
              }
            },
          },
        })
        const exitCode = await proc.exited
        proc.terminal?.close()
        return { exitCode, output: chunks.join('') }
      }

      const empty = await runPty(['approve', 'auth.change', '0001'], '\n')
      expect(empty.exitCode).toBe(1)
      expect(empty.output).toContain(`target: ${id}`)
      expect(empty.output).toContain('Approve? [y/N]:')
      expect(empty.output).toContain('Not approved.')
      expect(readApprovals(scratch)).toEqual([])

      const declined = await runPty(['approve', 'auth.change', '1'], 'n\n')
      expect(declined.exitCode).toBe(1)
      expect(declined.output).toContain('Not approved.')
      expect(readApprovals(scratch)).toEqual([])

      const accepted = await runPty(['approve', 'auth.change', '0001', '--reason', 'Reviewed in PTY test'], 'y\n')
      expect(accepted.exitCode).toBe(0)
      expect(accepted.output).toContain(`target: ${id}`)
      expect(accepted.output).toContain('Recorded in .fellow/approvals.json.')
      expect(readApprovals(scratch)).toEqual([
        expect.objectContaining({ action: 'auth.change', target: id, reason: 'Reviewed in PTY test' }),
      ])

      const completed = await runHere('task:evidence', '0001', '--no-types')
      expect(completed.exitCode).toBe(0)
      expect(completed.result.data.status).toBe('complete')
      expect(completed.result.data.approvals).toContainEqual(expect.objectContaining({ action: 'auth.change', target: id, approved: true }))

      // Pending approvals listing (`approvals --pending`, `approvals --all`, `approve list`), task shorthand
      // (`approve <prefix>`), and zero-arg interactive batch approval (`approve`).
      expect((await runHere('approvals', '--pending')).result.data.pending).toEqual([])
      expect((await runHere('approve', 'list', '--pending')).result.data.pending).toEqual([])
      expect((await runHere('approve', 'list')).result.data.approvals).toHaveLength(1)

      // Start a second task that triggers BOTH `auth.change` and `migration.destructive`.
      // Task 0001 is already complete, so it must not reopen in pending approvals even when a later task edits auth code.
      const second = await runHere('task:new', 'Drop legacy token column', '--module', 'integracao', '--test', 'integracao.token.create mints token')
      expect(second.exitCode).toBe(0)
      const id2 = second.result.data.id as string
      mkdirSync(join(scratch, 'modules/integracao/migrations'), { recursive: true })
      const dropMig = 'modules/integracao/migrations/0001_drop_legacy.sql'
      writeFileSync(join(scratch, dropMig), 'drop table integracao_legacy;\n')
      writeFileSync(
        join(scratch, 'modules/integracao/routes/token.create.ts'),
        `import { defineRoute, signToken, z } from '@fellowframework/core'
export default defineRoute({
  id: 'integracao.token.create',
  method: 'POST',
  path: '/api/integracao/token',
  signature: 'external',
  access: 'public',
  tenant: 'none',
  output: z.object({ token: z.string() }),
  handler: async () => ({ token: await signToken({ subject: 'u2', tenantId: null }) }),
})
`,
      )

      const pendingList = await runHere('approvals', '--pending')
      expect(pendingList.exitCode).toBe(0)
      expect(pendingList.result.data.pending.map((p: { action: string; target: string }) => [p.action, p.target])).toEqual([
        ['migration.destructive', dropMig],
        ['auth.change', id2],
      ])
      const allList = await runHere('approve', 'list')
      expect(allList.exitCode).toBe(0)
      expect(allList.result.data.pending).toHaveLength(2)
      expect(allList.result.data.approvals).toHaveLength(1)
      expect((await runHere('approvals', '--all')).result.data).toEqual(allList.result.data)

      // Non-interactive zero-arg and task-shorthand `approve` are still rejected with FW-APPROVAL-002.
      expect((await runHere('approve')).exitCode).toBe(2)
      expect((await runHere('approve', '2')).exitCode).toBe(2)
      // Invalid combinations fail with UsageError (exit 2).
      expect((await runHere('approve', 'list', 'extra')).exitCode).toBe(2)
      expect((await runHere('approve', '--pending')).exitCode).toBe(2)
      expect((await runHere('approvals', '--pending', '--all')).exitCode).toBe(2)

      // Multi-prompt PTY helper: sends each reply as prompts appear.
      const runPtySequence = async (args: string[], replies: string[]) => {
        const chunks: string[] = []
        let sentCount = 0
        const proc = Bun.spawn(['bun', bin, ...args, '--cwd', scratch], {
          env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' },
          terminal: {
            cols: 120,
            rows: 30,
            data(term, data) {
              chunks.push(Buffer.from(data).toString('utf8'))
              const matches = chunks.join('').match(/Approve\? \[y\/N\]:/g)?.length ?? 0
              while (sentCount < matches && sentCount < replies.length) {
                term.write(replies[sentCount++]!)
              }
            },
          },
        })
        const exitCode = await proc.exited
        proc.terminal?.close()
        return { exitCode, output: chunks.join('') }
      }

      // Zero-arg `fellow approve`: approve item 1 (migration.destructive), skip item 2 (auth.change).
      const partial = await runPtySequence(['approve', '--reason', 'Reviewed batch'], ['y\n', 'n\n'])
      expect(partial.exitCode).toBe(0)
      expect(partial.output).toContain('Pending approvals (2):')
      expect(partial.output).toContain('Approved 1 of 2 pending approval(s). 1 still pending.')
      expect((await runHere('approvals', '--pending')).result.data.pending.map((p: { action: string; target: string }) => [p.action, p.target])).toEqual([
        ['auth.change', id2],
      ])

      // Task-shorthand `fellow approve 2`: infers remaining `auth.change` for task 0002 without typing the action.
      const shorthand = await runPtySequence(['approve', '2'], ['y\n'])
      expect(shorthand.exitCode).toBe(0)
      expect(shorthand.output).toContain('action: auth.change')
      expect(shorthand.output).toContain(`target: ${id2}`)
      expect(shorthand.output).toContain('Recorded in .fellow/approvals.json.')
      expect((await runHere('approvals', '--pending')).result.data.pending).toEqual([])

      // Re-running zero-arg `fellow approve` with nothing pending exits 0 cleanly.
      const nonePending = await runPtySequence(['approve'], [])
      expect(nonePending.exitCode).toBe(0)
      expect(nonePending.output).toContain('No pending approvals.')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('interactive confirmation defaults to No and resolveTask rejects ambiguous or unknown prefixes cleanly', async () => {
    for (const yes of ['y', 'Y', 'yes', 'YES', ' Yes ']) expect(isAffirmative(yes)).toBe(true)
    for (const no of ['', ' ', 'n', 'N', 'no', 'NO', 'yup', 'y x', '0037']) expect(isAffirmative(no)).toBe(false)

    const ask = async (chunks: string[], closeWithoutNewline = false) => {
      const input = new PassThrough()
      const written: string[] = []
      const pending = confirmInteractive('Approve? [y/N]: ', input, { write: (chunk: string | Uint8Array) => (written.push(String(chunk)), true) })
      for (const chunk of chunks) input.write(chunk)
      if (closeWithoutNewline) input.end()
      return { ok: await pending, prompt: written.join('') }
    }
    expect(await ask(['y\n'])).toEqual({ ok: true, prompt: 'Approve? [y/N]: ' })
    expect(await ask(['ye', 's\r\n'])).toEqual({ ok: true, prompt: 'Approve? [y/N]: ' })
    expect(await ask(['\n'])).toEqual({ ok: false, prompt: 'Approve? [y/N]: ' })
    expect(await ask([], true)).toEqual({ ok: false, prompt: 'Approve? [y/N]: ' })

    const scratch = join(import.meta.dir, `.tmp-resolve-task-${process.pid}`)
    try {
      for (const id of ['0037-public-integration', '0038-sign-in']) {
        mkdirSync(join(scratch, '.fellow/tasks', id), { recursive: true })
        writeFileSync(join(scratch, '.fellow/tasks', id, 'plan.json'), '{}')
      }
      expect(resolveTask(scratch, '0037-public-integration')).toBe('0037-public-integration')
      expect(resolveTask(scratch, '0037')).toBe('0037-public-integration')
      expect(resolveTask(scratch, '37')).toBe('0037-public-integration')
      expect(resolveTask(scratch, '0037-pub')).toBe('0037-public-integration')
      expect(() => resolveTask(scratch, '003')).toThrow(UsageError)
      expect(() => resolveTask(scratch, '9999')).toThrow(UsageError)

      const unknown = await fellow('task:evidence', '9999')
      expect(unknown.exitCode).toBe(2)
      expect(unknown.result.diagnostics[0]!.id).toBe('FW-CLI-001')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('test orchestrator', () => {
  test('parses JUnit reports with suites, failures and entities', () => {
    const cases = parseJunit(`<testsuites><testsuite name="a.test.ts"><testcase name="works" classname="suite" time="0.002" file="a.test.ts" line="3" /><testcase name="breaks" classname="" time="0.1" file="a.test.ts" line="9"><failure message="Expected: 200&#10;Received: 415" type="AssertionError" /></testcase></testsuite></testsuites>`)
    expect(cases).toEqual([
      { name: 'works', suite: 'suite', file: 'a.test.ts', line: 3, status: 'pass', timeMs: 2 },
      { name: 'breaks', suite: '', file: 'a.test.ts', line: 9, status: 'fail', timeMs: 100, message: 'Expected: 200\nReceived: 415' },
    ])
  })

  test('a parallel run shares out the connections PostgreSQL has free', () => {
    // 20 cores against a default server: 20 pools of 10 would ask for 200 of 97.
    expect(parallelPlan(20, 97)).toEqual({ workers: 17, pool: 4 })
    expect(parallelPlan(4, 97)).toEqual({ workers: 4, pool: 10 })
    expect(parallelPlan(20, 30)).toEqual({ workers: 5, pool: 4 })
    expect(parallelPlan(20, 0)).toEqual({ workers: 1, pool: 4 })
    for (const free of [10, 47, 97, 500]) for (const cores of [1, 8, 64]) {
      const { workers, pool } = parallelPlan(cores, free)
      expect(workers * (pool + 1)).toBeLessThanOrEqual(free)
    }
  })

  test('a database out of connections is never reported as wrong code, and an unrelated failure still is', async () => {
    const scratch = join(import.meta.dir, `.tmp-classify-${process.pid}`)
    const slots = 'remaining connection slots are reserved for roles with the SUPERUSER attribute'
    const run = async (files: Record<string, string>) => {
      rmSync(scratch, { recursive: true, force: true })
      mkdirSync(scratch, { recursive: true })
      writeFileSync(join(scratch, 'package.json'), JSON.stringify({ name: 'classify', type: 'module' }))
      for (const [name, body] of Object.entries(files)) writeFileSync(join(scratch, name), `import { afterAll, beforeAll, expect, test } from 'bun:test'\n${body}`)
      const { summary, diagnostics } = await runTests(scratch)
      return { category: summary.category, ids: diagnostics.map((diagnostic) => diagnostic.id).sort() }
    }
    try {
      const wrong = "test('is wrong', () => expect(1).toBe(2))\n"
      // One test met the error; another only found the data missing.
      expect(await run({ 'a.test.ts': `test('connects', () => { throw new Error('${slots}') })\n${wrong}` })).toEqual({ category: 'infrastructure', ids: ['FW-ENV-005', 'FW-ENV-005'] })
      // The file never started, so the reason is only in the output.
      expect(await run({ 'a.test.ts': `throw new Error('${slots}')\n` })).toEqual({ category: 'infrastructure', ids: ['FW-ENV-005'] })
      // A service that one test could not reach does not excuse the other.
      expect(await run({ 'a.test.ts': `test('calls out', () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1') })\n${wrong}` })).toEqual({ category: 'code', ids: ['FW-ENV-005', 'FW-TEST-002'] })
      expect(await run({ 'a.test.ts': wrong })).toEqual({ category: 'code', ids: ['FW-TEST-002'] })
      // A variable nobody set: the file did not start, and closing what never opened is not another defect.
      const unset = (name: string) => `let app: { close(): void } | undefined\nbeforeAll(() => { throw new Error('Environment variable ${name} is required.') })\nafterAll(() => app!.close())\ntest('works', () => {})\n`
      const files = { 'a.test.ts': unset('DATABASE_URL'), 'b.test.ts': "test('is right', () => {})\n" }
      expect(await run(files)).toEqual({ category: 'environment', ids: ['FW-ENV-002'] })
      expect((await runTests(scratch)).diagnostics[0]!.message).toBe('A variable is not set: DATABASE_URL. Without it, these tests cannot start: a.test.ts.')
      const both = await run({ ...files, 'b.test.ts': wrong })
      expect([both.category, both.ids.includes('FW-TEST-002')]).toEqual(['code', true])
      // A test that is wrong is said, also in the file where another one lacks the variable.
      const lacks = "test('sends', () => { throw new Error('Environment variable MAIL_KEY is required.') })\n"
      const right = { 'b.test.ts': files['b.test.ts'] }
      expect(await run({ ...right, 'a.test.ts': `${lacks}${wrong}` })).toEqual({ category: 'code', ids: ['FW-TEST-002', 'FW-TEST-002'] })
      expect((await run({ ...right, 'a.test.ts': `describe('with the application', () => {\n${unset('DATABASE_URL')}})\n${wrong}` })).category).toBe('code')
      expect(await run({ ...right, 'a.test.ts': `${lacks}${lacks.replace('sends', 'sends again')}` })).toEqual({ category: 'environment', ids: ['FW-ENV-002'] })
      expect(await run({ ...right, 'a.test.ts': "throw new Error('Environment variable MAIL_KEY is required.')\n" })).toEqual({ category: 'environment', ids: ['FW-ENV-002'] })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('a run that ends before the first test says why, and not what the one before it found', async () => {
    const scratch = join(import.meta.dir, `.tmp-stale-${process.pid}`)
    const READERS = ['CLAUDECODE', 'AGENT', 'REPL_ID', 'GITHUB_ACTIONS']
    const before = { ...process.env }
    try {
      mkdirSync(scratch, { recursive: true })
      writeFileSync(join(scratch, 'package.json'), JSON.stringify({ name: 'stale', type: 'module' }))
      writeFileSync(join(scratch, 'a.test.ts'), "import { expect, test } from 'bun:test'\ntest('is wrong', () => expect(1).toBe(2))\ntest('is right', () => expect(1).toBe(1))\n")
      expect((await runTests(scratch)).summary).toMatchObject({ category: 'code', tests: 2, failures: 1 })
      const none = await runTests(scratch, { files: ['not-there.test.ts'] })
      expect(none.summary).toMatchObject({ category: 'code', tests: 0, failures: 0 })
      expect(none.diagnostics).toMatchObject([{ id: 'FW-TEST-002', message: expect.stringMatching(/^No test ran: The following filters did not match any test files.* not-there\.test\.ts/) }])
      // `--failed` still knows what failed in the last run that there was.
      expect(lastFailedFiles(scratch)).toEqual(['a.test.ts'])
      writeFileSync(join(scratch, 'bunfig.toml'), '[test]\npreload = ["./gone.ts"]\n')
      // Bun writes one way for an agent, another for a person, and another for GitHub.
      for (const reader of [{ CLAUDECODE: '1' }, {}, { GITHUB_ACTIONS: 'true' }]) {
        for (const key of READERS) delete process.env[key]
        Object.assign(process.env, reader)
        expect({ reader, said: (await runTests(scratch)).diagnostics.map(({ message }) => message) }).toEqual({ reader, said: ['No test ran: error: preload not found: "./gone.ts"'] })
      }
    } finally {
      for (const key of READERS) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('a broken contract is told with what repeats it, and what no case reached is told too', async () => {
    const scratch = join(import.meta.dir, `.tmp-broken-${process.pid}`)
    const write = (file: string, body: string) => (mkdirSync(dirname(join(scratch, file)), { recursive: true }), writeFileSync(join(scratch, file), body))
    const route = (action: string, handler: string) =>
      write(`modules/words/routes/${action}.ts`, `import { defineRoute, errors, z } from '@fellowframework/core'
export default defineRoute({
  id: 'words.word.${action}', method: 'POST', path: '/api/words/${action}', access: 'public', tenant: 'none',
  input: { body: z.object({ word: z.string().min(1).max(12) }) }, output: z.object({ word: z.string() }), errors: ['words.word.not_found'],
  handler: ({ input }) => { ${handler} },
})
`)
    const contracts = (options = '') =>
      write('modules/words/tests/routes.contracts.test.ts', `import { test } from 'bun:test'
import { createTestApp } from '@fellowframework/core/testing'
test('the routes keep their contracts', async () => {
  const app = await createTestApp()
  try { await app.checkContracts({ module: 'words'${options} }) } finally { await app.close() }
})
`)
    try {
      write('package.json', '{"name":"broken","type":"module"}')
      symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(scratch, 'node_modules'), 'dir')
      write('app.ts', "import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n")
      write('modules/words/module.ts', "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'words', name: 'Words', version: '0.1.0', fellow: '*' })\n")
      route('keep', "if ([...input.body.word].length > 9) throw new Error('too long for the column'); return input.body")
      route('find', "throw errors.notFound('words.word.not_found', 'No such word.')")
      contracts()
      const { summary, diagnostics } = await runTests(scratch)
      expect(summary).toMatchObject({ category: 'code', tests: 1, failures: 1 })
      expect(diagnostics).toMatchObject([{ id: 'FW-TEST-002', file: 'modules/words/routes/keep.ts', message: expect.stringMatching(/^words\.word\.keep answers 500 internal\.error to input its contract accepts, body \{"word":".+"\}\. Cause: too long for the column\.$/) }])
      expect(contractsInWords(summary.contracts!, 5)).toMatch(/^Contracts: 0\/2 route\(s\) verified, with \d+ drawn case\(s\), and 1 broken\. Not verified, or only who may call and what is refused:\n {2}words\.word\.find: no case succeeded \(\d+ × 404 words\.word\.not_found\)/)
      // What is printed is enough to get the same failure, and only it.
      const replay = /`(replay: '[^']+')`/.exec(diagnostics[0]!.suggestion!)![1]!
      contracts(`, ${replay}`)
      const again = await runTests(scratch)
      expect(again.diagnostics).toEqual(diagnostics)
      expect(again.summary.contracts!.checked.map(({ route }) => route)).toEqual(['words.word.keep'])
      // A test that asks only for the report answers for it.
      contracts(', reportOnly: true')
      expect(await runTests(scratch)).toMatchObject({ summary: { category: 'pass', contracts: { failures: [{ route: 'words.word.keep' }] } }, diagnostics: [] })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)

  test('selects tests of changed modules and their dependents', async () => {
    const { affectedTests } = await import('../src/agent/tests')
    const module = (id: string, dependencies: Record<string, string> = {}) => ({ id, manifest: { dependencies }, tests: [{ file: `modules/${id}/tests/a.test.ts` }] })
    const project = { modules: [module('core'), module('sales', { core: '^1' }), module('reports', { sales: '^1' }), module('other')] } as never
    expect(affectedTests(project, ['modules/core/services/x.ts'])).toMatchObject({ all: false, modules: ['core', 'sales', 'reports'] })
    expect(affectedTests(project, ['modules/reports/x.ts']).modules).toEqual(['reports'])
    expect(affectedTests(project, ['app.ts']).all).toBe(true)
    expect(affectedTests(project, ['docs/readme.md', 'src/fellow.gen.ts', '.fellow/tasks/0001-x/plan.json', '.claude/settings.json']).files).toEqual([])
  })

  test('resolveTestEnv lets .env.test override values Bun auto-loaded from .env while preserving explicit shell overrides', () => {
    const scratch = join(import.meta.dir, `.tmp-env-test-${process.pid}`)
    try {
      mkdirSync(scratch, { recursive: true })
      writeFileSync(join(scratch, '.env'), 'DATABASE_URL=postgres://dev\nFELLOW_MIGRATE_DATABASE_URL=postgres://dev-owner\nFELLOW_SECRET=dev-secret\nONLY_DEV=1\n')
      writeFileSync(join(scratch, '.env.test'), 'DATABASE_URL=postgres://test\nFELLOW_SECRET=test-secret\nONLY_TEST=2\n')

      // Simulate Bun having loaded .env into process.env before running `fellow test`.
      const envFromDev = resolveTestEnv(scratch, { DATABASE_URL: 'postgres://dev', FELLOW_MIGRATE_DATABASE_URL: 'postgres://dev-owner', FELLOW_SECRET: 'dev-secret', ONLY_DEV: '1' })
      expect(envFromDev.DATABASE_URL).toBe('postgres://test')
      expect(envFromDev.FELLOW_SECRET).toBe('test-secret')
      expect(envFromDev.ONLY_TEST).toBe('2')
      expect(envFromDev.ONLY_DEV).toBe('1')
      // The owner of the tables of `.env` has nothing to do with the database of the tests.
      expect(envFromDev.FELLOW_MIGRATE_DATABASE_URL).toBe('')

      // Explicit shell override (different from .env) still wins over .env.test.
      const envFromShell = resolveTestEnv(scratch, { DATABASE_URL: 'postgres://explicit-shell', FELLOW_MIGRATE_DATABASE_URL: 'postgres://dev-owner', FELLOW_SECRET: 'dev-secret' })
      expect(envFromShell.DATABASE_URL).toBe('postgres://explicit-shell')
      expect(envFromShell.FELLOW_SECRET).toBe('test-secret')
      expect(envFromShell.FELLOW_MIGRATE_DATABASE_URL).toBe('')
      expect(resolveTestEnv(scratch, { DATABASE_URL: 'postgres://explicit-shell', FELLOW_MIGRATE_DATABASE_URL: 'postgres://its-owner' }).FELLOW_MIGRATE_DATABASE_URL).toBe('postgres://its-owner')
      rmSync(join(scratch, '.env.test'))
      expect(resolveTestEnv(scratch, { DATABASE_URL: 'postgres://dev', FELLOW_MIGRATE_DATABASE_URL: 'postgres://dev-owner' }).FELLOW_MIGRATE_DATABASE_URL).toBe('postgres://dev-owner')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('task:new accepts test directories and --file scope prefixes, and rejects directories with no tests', async () => {
    const scratch = join(import.meta.dir, `.tmp-task-dirs-${process.pid}`)
    try {
      mkdirSync(join(scratch, 'modules/home/tests'), { recursive: true })
      mkdirSync(join(scratch, 'modules/home/services'), { recursive: true })
      mkdirSync(join(scratch, '.agents/skills/fellow-architect'), { recursive: true })
      writeFileSync(join(scratch, 'package.json'), '{"name":"task-dirs","type":"module","version":"0.1.0"}')
      writeFileSync(join(scratch, 'modules/home/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'home', version: '1.0.0', name: 'Home', description: 'Home.', fellow: '^1.0.0-alpha.0' })\n`)
      writeFileSync(join(scratch, 'modules/home/services/helper.ts'), 'export const x = 1\n')
      writeFileSync(join(scratch, 'modules/home/tests/home.test.ts'), `import { expect, test } from 'bun:test'\ntest('home works', () => { expect(1).toBe(1) })\n`)
      const skill = (body: string) => writeFileSync(join(scratch, '.agents/skills/fellow-architect/SKILL.md'), `---\nname: fellow-architect\ndescription: Designs a feature before it is written.\n---\n\n${body}\n`)
      skill('old skill')
      Bun.spawnSync(['git', 'init', '-q'], { cwd: scratch })

      const runHere = async (...args: string[]) => {
        const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', scratch], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' } })
        const stdout = await new Response(child.stdout).text()
        return { exitCode: await child.exited, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; message: string }[] } }
      }

      // Directory with NO tests is rejected right at task:new.
      const badDir = await runHere('task:new', 'Bad dir test', '--module', 'home', '--test', 'modules/home/services')
      expect(badDir.exitCode).toBe(2)

      // Directory WITH tests + --file root files (no --module needed!) passes task:new and closes evidence cleanly with 0 outOfScope.
      const created = await runHere('task:new', 'Upgrade packages and skills', '--file', 'package.json', '--file', '.agents/skills/', '--test', 'modules/home/tests')
      expect(created.exitCode).toBe(0)
      const id = created.result.data.id as string
      writeFileSync(join(scratch, 'package.json'), '{"name":"task-dirs","type":"module","version":"0.2.0"}')
      skill('new skill')

      const ev = await runHere('task:evidence', id, '--no-types')
      expect(ev.exitCode).toBe(0)
      expect(ev.result.data.status).toBe('complete')
      expect(ev.result.data.outOfScope).toEqual([])
      expect(ev.result.data.acceptance[0]).toMatchObject({ status: 'verified', tests: ['home works'] })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

test('framework documentation and official skills only reference commands, options and APIs that exist', async () => {
  const result = await fellow('docs:check', '--framework')
  expect(result.result.diagnostics).toEqual([])
  const skills = await fellow('skills')
  expect(skills.result.data.skills.map((skill: { name: string }) => skill.name)).toEqual(['fellow-architect', 'fellow-docs', 'fellow-feature', 'fellow-fix', 'fellow-migration', 'fellow-page', 'fellow-review', 'fellow-security'])

  // Every CLI command and every declared option in `fellow help --json` must be documented in packages/core/docs/cli.md.
  const help = await fellow('help')
  const cliDoc = readFileSync(join(import.meta.dir, '../../core/docs/cli.md'), 'utf8')
  const sections = new Map<string, string>()
  for (const part of cliDoc.split(/\n(?=### `fellow )/)) {
    const match = /^### `fellow ([^`]+)`/.exec(part)
    if (match) sections.set(match[1]!, part)
  }
  const missingCommands: string[] = []
  const missingOptions: string[] = []
  for (const command of help.result.data.commands as { name: string; options: { name: string }[] }[]) {
    const body = sections.get(command.name)
    if (!body) {
      missingCommands.push(command.name)
      continue
    }
    for (const option of command.options) {
      if (!body.includes(`\`--${option.name}`)) missingOptions.push(`${command.name} --${option.name}`)
    }
  }
  expect(missingCommands).toEqual([])
  expect(missingOptions).toEqual([])
})

test('docs:check inspects explicit Markdown, text and HTML files for drifted commands, options, diagnostics and imports', async () => {
  const okHtml = join(root, 'site-ok.html')
  writeFileSync(
    okHtml,
    `<p>Fellow is great.</p><code class="cmd">fellow doctor &amp;&amp; bun fellow migrate</code><pre><code>import { defineRoute } from '@fellowframework/core'</code></pre><span class="mono">FW-TASK-001</span>\n`,
  )
  const clean = await fellow('docs:check', 'site-ok.html')
  expect(clean.exitCode).toBe(0)
  expect(clean.result.diagnostics).toEqual([])

  const badHtml = join(root, 'site-bad.html')
  writeFileSync(
    badHtml,
    `<code class="cmd">fellow nonexistent --bogus</code><span class="mono">fellow check --not-a-flag</span><p>See FW-FAKE-999</p><pre><code>import { doesNotExist } from '@fellowframework/core'</code></pre>\n`,
  )
  const broken = await fellow('docs:check', 'site-bad.html')
  expect(broken.exitCode).toBe(1)
  expect(broken.result.diagnostics.map((d) => d.id)).toEqual(expect.arrayContaining(['FW-DOCS-001', 'FW-DOCS-002', 'FW-DOCS-003', 'FW-DOCS-004']))

  // Prose is not a command, whatever else the line has as code; what is quoted belongs to the command in the quotes.
  writeFileSync(join(root, 'prose.md'), 'O que muda no fellow nas rotas: a `rota` pede login, e `fellow checar` não existe.\n\n```bash\nbun fellow approve entitlement.change "entitlement:grant records.signature --tenant town-hall"\n```\n')
  const prose = await fellow('docs:check', 'prose.md')
  expect(prose.result.diagnostics.map((d) => [d.id, d.message])).toEqual([['FW-DOCS-001', 'Documentation mentions `fellow checar`, which does not exist.']])

  const missing = await fellow('docs:check', 'does-not-exist.md')
  expect(missing.exitCode).toBe(2)
})
