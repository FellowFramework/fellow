import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FELLOW_MANIFEST } from '@fellowframework/core/manifest'

// The scratch app lives inside the workspace so that `@fellowframework/core` resolves.
const root = join(import.meta.dir, `.tmp-app-${process.pid}`)
const withIds = join(import.meta.dir, `.tmp-ids-${process.pid}`)
const bin = join(import.meta.dir, '../src/bin.ts')

async function fellow(...args: string[]) {
  const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '' } })
  const stdout = await new Response(child.stdout).text()
  const exitCode = await child.exited
  return { exitCode, stdout, result: JSON.parse(stdout) as { ok: boolean; exitCode: number; data: any; diagnostics: { id: string; file?: string }[] } }
}

beforeAll(() => {
  mkdirSync(join(root, 'modules'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"scratch","type":"module"}')
})
afterAll(() => {
  for (const dir of [root, withIds]) rmSync(dir, { recursive: true, force: true })
})

test('help describes every command in machine-readable form (compact by default, indented with --pretty)', async () => {
  const { exitCode, stdout, result } = await fellow('help')
  expect(exitCode).toBe(0)
  expect(stdout.trim()).not.toContain('\n')
  const names = result.data.commands.map((command: { name: string }) => command.name)
  expect(names).toContain('make:resource')
  expect(names).toContain('check')
  expect(result.data.exitCodes).toBeDefined()

  const pretty = await fellow('help', '--pretty')
  expect(pretty.exitCode).toBe(0)
  expect(pretty.stdout).toContain('\n  "ok": true')
  expect(pretty.result).toEqual(result)
})

test('usage errors exit with 2 and a diagnostic', async () => {
  expect((await fellow('nope')).exitCode).toBe(2)
  expect((await fellow('make:module', 'Bad-Name')).exitCode).toBe(2)
  expect((await fellow('make:resource', 'ghost.item')).exitCode).toBe(2)
  const unknownFlag = await fellow('make:module', 'x', '--whatever')
  expect(unknownFlag.exitCode).toBe(2)
  expect(unknownFlag.result.diagnostics[0]!.id).toBe('FW-CLI-001')
})

test('generators plan first, are idempotent and never overwrite silently', async () => {
  expect((await fellow('make:module', 'tasks', '--description', 'Task tracking.')).result.data.applied).toBe(true)

  const dry = await fellow('make:resource', 'tasks.task', '--fields', 'title:string,done:bool,notes:text?', '--dry-run')
  expect(dry.result.data).toMatchObject({ applied: false, dryRun: true })
  expect(dry.result.data.steps.map((step: { action: string }) => step.action)).toEqual(['update', 'create', 'create', 'create', 'create', 'create', 'create', 'create', 'create'])

  const first = await fellow('make:resource', 'tasks.task', '--fields', 'title:string,done:bool,notes:text?')
  expect(first.exitCode).toBe(0)
  const again = await fellow('make:resource', 'tasks.task', '--fields', 'title:string,done:bool,notes:text?')
  expect(again.result.data.steps.every((step: { action: string }) => step.action === 'unchanged')).toBe(true)

  const different = await fellow('make:resource', 'tasks.task', '--fields', 'title:string')
  expect(different.exitCode).toBe(1)
  expect(different.result.data.applied).toBe(false)
  expect(different.result.diagnostics.some((d) => d.id === 'FW-GEN-001')).toBe(true)
  // A changed entity must not silently produce a second migration for the same table.
  expect(different.result.data.steps.filter((step: { path: string }) => step.path.includes('/migrations/'))).toHaveLength(1)
})

test('generated code passes the architecture validator; violations fail check with exit 1', async () => {
  await fellow('make:route', 'tasks.task.archive', '--method', 'POST', '--path', '/api/tasks/:id/archive')
  await fellow('make:event', 'tasks.task.archived')
  // The route takes the id of its own entity, and the test sends one.
  const read = (file: string) => readFileSync(join(root, 'modules/tasks', file), 'utf8')
  expect(read('routes/task.archive.ts')).toContain("import { taskId } from '../entities/task'\n\nexport default")
  expect(read('routes/task.archive.ts')).toContain('params: z.object({ id: taskId })')
  expect(read('tests/task.archive.test.ts')).toContain('params: { id: crypto.randomUUID() }')
  const clean = await fellow('check', '--no-types')
  expect(clean.result.diagnostics).toEqual([])
  expect(clean.exitCode).toBe(0)

  const manifest = join(root, 'modules/tasks/module.ts')
  expect(readFileSync(manifest, 'utf8')).toContain(`'tasks.task.archive'`)
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/\s*'tasks\.task\.read'.*\n/, '\n'))
  const broken = await fellow('check', '--no-types')
  expect(broken.exitCode).toBe(1)
  expect(broken.result.diagnostics.map((d) => d.id)).toEqual(['FW-ROUTE-008', 'FW-ROUTE-008'])
})

test('intel maps the generated slice; context finds it; stack plans evolutions', async () => {
  const intel = await fellow('intel')
  expect(intel.result.data.stack.blueprint.answers.database).toBe('postgres')
  const module = intel.result.data.modules[0]
  expect(module.routes.map((route: { id: string }) => route.id)).toEqual(['tasks.task.archive', 'tasks.tasks.create', 'tasks.tasks.get', 'tasks.tasks.list'])
  expect(module.tables).toEqual(['tasks_tasks'])
  expect(module.routes[1].input.body.required).toEqual(['title', 'done'])

  const context = await fellow('context', 'archive', 'task')
  expect(context.result.data.results[0]).toMatchObject({ kind: 'route', name: 'tasks.task.archive' })

  // Fresh interview outside existing project context
  const fresh = await fellow('stack', '--fresh')
  expect(fresh.exitCode).toBe(0)
  expect(fresh.result.data.status).toBe('needs-input')
  expect(fresh.result.data.nextQuestions[0].id).toBe('kind')

  // Evolving the existing project stack produces an incremental diff
  const evolved = await fellow('stack', '--storage', 's3', '--cache', 'redis', '--ask', 'true')
  expect(evolved.exitCode).toBe(0)
  expect(evolved.result.data.status).toBe('ready')
  expect(evolved.result.data.diff.packagesToAdd.map((p: { name: string }) => p.name)).toContain('@fellowframework/ask')
  expect(evolved.result.data.diff.envToAdd.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining(['FELLOW_CACHE', 'REDIS_URL', 'FELLOW_STORAGE', 'S3_BUCKET']))
})

test('tests that cannot reach the database are reported as environment failures, not code failures', async () => {
  const { exitCode, result } = await fellow('test')
  expect(exitCode).toBe(3)
  expect(result.data.category).toBe('environment')
})

test('make:isolation creates a cross-tenant test seeded by a factory of the module', async () => {
  const { exitCode, result } = await fellow('make:isolation', 'tasks')
  expect(exitCode).toBe(0)
  expect(result.data.steps.map((step: { path: string }) => step.path)).toEqual(['modules/tasks/tests/isolation.test.ts'])
  const content = readFileSync(join(root, 'modules/tasks/tests/isolation.test.ts'), 'utf8')
  expect(content).toContain("from '../factories/task'")
  expect(content).toContain("module: 'tasks'")
  expect((await fellow('make:isolation', 'tasks', '--factory', 'ghost')).exitCode).toBe(2)
})

test('make:isolation works on a route-only module without factories and passes check', async () => {
  try {
    expect((await fellow('make:module', 'bridge')).exitCode).toBe(0)
    expect((await fellow('make:route', 'bridge.room.create', '--method', 'POST', '--path', '/api/bridge/rooms/:roomId')).exitCode).toBe(0)
    expect((await fellow('make:isolation', 'bridge', '--factory', 'missing')).exitCode).toBe(2)

    const created = await fellow('make:isolation', 'bridge')
    expect(created.exitCode).toBe(0)
    expect(created.result.data.steps.map((step: { path: string }) => step.path)).toEqual(['modules/bridge/tests/isolation.test.ts'])
    const code = readFileSync(join(root, 'modules/bridge/tests/isolation.test.ts'), 'utf8')
    expect(code).toContain("module: 'bridge'")
    expect(code).toContain('roomId: crypto.randomUUID()')
    expect(code).toContain("'bridge.room.create'")
    expect(code).not.toContain('../factories/')
    const checked = await fellow('check', '--no-types')
    const bridgeIssues = checked.result.diagnostics.filter((d) => d.file?.startsWith('modules/bridge/') && d.id !== 'FW-MOD-008')
    expect(bridgeIssues).toEqual([])
  } finally {
    rmSync(join(root, 'modules/bridge'), { recursive: true, force: true })
  }
})

test('module:pack refuses a version bump smaller than the contract change', async () => {
  const out = join(root, 'dist-test')
  const manifest = join(root, 'modules/tasks/module.ts')
  await fellow('fix') // an earlier test removed a permission on purpose
  const first = await fellow('module:pack', 'tasks', '--out', out)
  expect(first.exitCode).toBe(0)
  expect(first.result.data.signed).toBe(false)

  rmSync(join(root, 'modules/tasks/routes/task.archive.ts'))
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace("version: '0.1.0'", "version: '0.1.1'"))
  const patch = await fellow('module:pack', 'tasks', '--out', out)
  expect(patch.exitCode).toBe(1)
  expect(patch.result.diagnostics[0]!.id).toBe('FW-MOD-015')

  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace("version: '0.1.1'", "version: '0.2.0'"))
  const minor = await fellow('module:pack', 'tasks', '--out', out)
  expect(minor.exitCode).toBe(0)
  expect(minor.result.data.compatibility).toMatchObject({ previous: '0.1.0', bump: 'major', required: 'major' })
})

test('a type checker that fails without diagnostics is never reported as green', async () => {
  const { parseTypecheck } = await import('../src/commands')
  expect(parseTypecheck(0, '', '')).toEqual([])
  const typed = parseTypecheck(2, 'src/a.ts(3,5): error TS2322: Type mismatch.\n', '')
  expect(typed.map((d) => d.id)).toEqual(['TS2322'])
  const broken = parseTypecheck(127, '', 'env: node: No such file or directory')
  expect(broken).toHaveLength(1)
  expect(broken[0]!.id).toBe('FW-ENV-006')
  expect(broken[0]!.severity).toBe('error')
  expect(broken[0]!.message).toContain('node: No such file')
})

test('check runs tsc on Bun and reports real type errors', async () => {
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['typed/**/*.ts'] }))
  mkdirSync(join(root, 'typed'), { recursive: true })
  writeFileSync(join(root, 'typed/bad.ts'), 'export const count: number = "three"\n')
  const { result } = await fellow('check')
  const typeErrors = result.diagnostics.filter((d) => d.id === 'TS2322')
  expect(typeErrors).toHaveLength(1)
  expect(result.diagnostics.some((d) => d.id === 'FW-ENV-006')).toBe(false)
  // What the type checker does not read is said, not left for the reader to know.
  expect(result.data.notTypeChecked).toBeUndefined()
  mkdirSync(join(root, 'src/components'), { recursive: true })
  writeFileSync(join(root, 'src/components/Card.vue'), '<template><p>{{ missing.name }}</p></template>\n')
  expect((await fellow('check')).result.data.notTypeChecked).toEqual({ vue: 1 })
  expect((await fellow('check', '--no-types')).result.data.notTypeChecked).toBeUndefined()
  rmSync(join(root, 'src'), { recursive: true, force: true })
  rmSync(join(root, 'tsconfig.json'))
  rmSync(join(root, 'typed'), { recursive: true, force: true })
}, 60_000)

test('check runs the installed TypeScript 7.1: its stricter checks and its new syntax count', async () => {
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [], target: 'esnext', module: 'preserve', moduleResolution: 'bundler' }, include: ['typed/**/*.ts'] }))
  mkdirSync(join(root, 'typed'), { recursive: true })
  // TypeScript 7.1 refuses a constraint that distribution breaks (TS2344), and reads import attributes on ambient modules.
  writeFileSync(join(root, 'typed/strict.ts'), 'type Show<A extends number, B extends A> = `${B} extends ${A}`\nexport type Issue<A extends number, B extends A> = A extends B ? never : Show<A, B>\n')
  writeFileSync(join(root, 'typed/text.d.ts'), 'declare module "*" with { type: "text" } { const content: string; export default content }\n')
  writeFileSync(join(root, 'typed/notes.md'), 'notes\n')
  writeFileSync(join(root, 'typed/uses.ts'), 'import notes from "./notes.md" with { type: "text" }\nexport const size: number = notes\n')
  const { result } = await fellow('check')
  const types = result.diagnostics.filter((d) => d.id.startsWith('TS')).map((d) => `${d.id} ${d.file}`).sort()
  expect(types).toEqual(['TS2322 typed/uses.ts', 'TS2344 typed/strict.ts'])
  rmSync(join(root, 'tsconfig.json'))
  rmSync(join(root, 'typed'), { recursive: true, force: true })
}, 60_000)

test('make:factory infers fields from the entity when --fields is omitted', async () => {
  expect((await fellow('make:entity', 'tasks.note', '--fields', 'title:string,count:int,notes:text?')).exitCode).toBe(0)
  const fac = await fellow('make:factory', 'tasks.note')
  expect(fac.exitCode).toBe(0)
  const code = readFileSync(join(root, 'modules/tasks/factories/note.ts'), 'utf8')
  expect(code).toContain('title: `Title ${sequence}`')
  expect(code).toContain('count: sequence')
  expect(code).toContain('notes: null as string | null')
})

test('make:route --public writes a public route rate limited by IP, adds no permission, and passes check', async () => {
  const manifest = join(root, 'modules/tasks/module.ts')
  const before = readFileSync(manifest, 'utf8')
  expect((await fellow('make:route', 'tasks.task.archive2', '--limit', '5')).exitCode).toBe(2) // --limit needs --public
  expect((await fellow('make:route', 'tasks.contact.send', '--public', '--limit', '0')).exitCode).toBe(2)
  const created = await fellow('make:route', 'tasks.contact.send', '--method', 'POST', '--public', '--limit', '5')
  expect(created.exitCode).toBe(0)
  expect(readFileSync(manifest, 'utf8')).toBe(before)
  const route = readFileSync(join(root, 'modules/tasks/routes/contact.send.ts'), 'utf8')
  expect(route).toContain("access: 'public',")
  expect(route).toContain("tenant: 'none',")
  expect(route).toContain("middleware: [rateLimit({ limit: 5, window: 60, by: 'ip' })],")
  expect(route).toContain('FELLOW_TRUST_PROXY')
  const test = readFileSync(join(root, 'modules/tasks/tests/contact.send.test.ts'), 'utf8')
  expect(test).toContain('for (let request = 0; request < 5; request++)')
  expect(test).toContain('setSystemTime(new Date(')
  expect(test).toContain('expect(limited.status).toBe(429)')
  expect(test).not.toContain('testIdentity')
  const { result } = await fellow('check', '--no-types')
  expect(result.diagnostics).toEqual([])
  // Its body has no field yet, so the generated test sends none, as a caller would.
  const run = Bun.spawnSync(['bun', 'test', 'modules/tasks/tests/contact.send.test.ts'], { cwd: root, stderr: 'pipe' })
  expect({ exitCode: run.exitCode, said: run.exitCode && run.stderr.toString() }).toEqual({ exitCode: 0, said: 0 })
})

test('make:route finds the entity each path parameter names, and leaves the others as text', async () => {
  cpSync(root, withIds, { recursive: true })
  const input = async (id: string, ...args: string[]) => {
    const child = Bun.spawn(['bun', bin, 'make:route', id, ...args, '--json', '--cwd', withIds], { stdout: 'ignore', stderr: 'ignore' })
    expect(await child.exited).toBe(0)
    const route = readFileSync(join(withIds, 'modules/tasks/routes', `${id.split('.').slice(1).join('.')}.ts`), 'utf8')
    return { params: /params: z\.object\(\{ (.*?) \}\)/.exec(route)?.[1], imports: route.match(/^import \{ \w+Id \} from '[^']+'$/gm) ?? [] }
  }
  const own = "import { taskId } from '../entities/task'"
  // The resource may be written in the plural; a parameter may name the entity.
  expect(await input('tasks.tasks.close', '--path', '/api/tasks/tasks/:id/close')).toEqual({ params: 'id: taskId', imports: [own] })
  expect(await input('tasks.remark.add', '--path', '/api/tasks/:taskId/remarks/:id')).toEqual({ params: 'taskId, id: z.string().min(1)', imports: [own] })
  expect(await input('tasks.remark.list', '--path', '/api/tasks/:task_id/remarks', '--public')).toEqual({ params: 'task_id: taskId', imports: [own] })
  // Not the id of a task, and an entity written before ids had a type of their own.
  expect(await input('tasks.remark.read', '--path', '/api/tasks/remarks/:id')).toEqual({ params: 'id: z.string().min(1)', imports: [] })
  writeFileSync(join(withIds, 'modules/tasks/entities/label.ts'), "import { defineEntity, z } from '@fellowframework/core'\n\nexport const labelSchema = z.object({ id: z.uuid() })\n\nexport default defineEntity({ name: 'label', schema: labelSchema })\n")
  expect(await input('tasks.label.read', '--path', '/api/tasks/labels/:id')).toEqual({ params: 'id: z.string().min(1)', imports: [] })
})

test('make:route --permission reuses a permission the module declares and leaves module.ts alone', async () => {
  const manifest = join(root, 'modules/tasks/module.ts')
  const before = readFileSync(manifest, 'utf8')
  const existing = /'(tasks\.[a-z_.]+)':/.exec(before)![1]!
  const missing = await fellow('make:route', 'tasks.task.export', '--permission', 'tasks.task.nope')
  expect(missing.exitCode).toBe(2)
  expect(JSON.stringify(missing.result)).toContain(`It declares: ${existing}`)
  expect((await fellow('make:route', 'tasks.task.export', '--permission', existing, '--public')).exitCode).toBe(2)
  const created = await fellow('make:route', 'tasks.task.export', '--permission', existing)
  expect(created.exitCode).toBe(0)
  expect(readFileSync(manifest, 'utf8')).toBe(before)
  expect(readFileSync(join(root, 'modules/tasks/routes/task.export.ts'), 'utf8')).toContain(`access: { permission: '${existing}' },`)
  expect(readFileSync(join(root, 'modules/tasks/tests/task.export.test.ts'), 'utf8')).toContain(`testIdentity({ permissions: ['${existing}'] })`)
  const { result } = await fellow('check', '--no-types')
  expect(result.diagnostics).toEqual([])
})

test('make:page with a dotted name explains the path form instead of asking for a module', async () => {
  const dotted = await fellow('make:page', 'tasks.ata')
  expect(dotted.exitCode).toBe(2)
  const text = JSON.stringify(dotted.result)
  expect(text).toContain('fellow make:page tasks/Ata')
  expect(text).not.toContain('make:module')
})

test('make:resource takes list and JSON fields: columns, schemas, form controls and an inferred factory', async () => {
  const created = await fellow('make:resource', 'tasks.agenda', '--fields', 'title:string,tags:strings,refs:uuids?,meta:json', '--page')
  expect(created.exitCode).toBe(0)
  const migration = created.result.data.steps.find((step: { path: string }) => step.path.endsWith('_create_tasks_agendas.sql')).path as string
  const sql = readFileSync(join(root, migration), 'utf8')
  expect(sql).toContain('tags text[] not null,')
  expect(sql).toContain('refs uuid[],')
  expect(sql).toContain('meta jsonb not null,')
  const entity = readFileSync(join(root, 'modules/tasks/entities/agenda.ts'), 'utf8')
  expect(entity).toContain('tags: z.array(z.string().min(1).max(255)),')
  expect(entity).toContain('tags: z.array(z.string().trim().min(1).max(255)),')
  expect(entity).toContain('refs: z.array(z.string().trim().pipe(z.uuid())).nullable().optional(),')
  expect(entity).toContain('meta: z.union([z.record(z.string(), z.json()), z.array(z.json())]),')
  const page = readFileSync(join(root, 'modules/tasks/pages/agendas/Index.vue'), 'utf8')
  expect(page).toContain('function parseJson(text: string): unknown')
  expect(page).toContain(".split(',')")
  expect(page).toContain('tags: [], refs: null, meta: {}')
  const factory = readFileSync(join(root, 'modules/tasks/factories/agenda.ts'), 'utf8')
  expect(factory).toContain('tags: [`tags ${sequence}`],')
  expect(factory).toContain('meta: { sequence },')
  // make:factory without --fields reads the same types back from the entity file.
  const inferred = await fellow('make:factory', 'tasks.agenda', '--dry-run')
  expect(inferred.result.data.steps[0].action).toBe('unchanged')
  const { result } = await fellow('check', '--no-types')
  expect(result.diagnostics).toEqual([])
})

test('the tests of a resource called contract and the contracts test of its module are two files', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fellow-contract-'))
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, bin, ...args, '--json', '--cwd', scratch], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
    return { result: JSON.parse(await new Response(child.stdout).text()), exitCode: await child.exited }
  }
  writeFileSync(join(scratch, 'package.json'), '{ "name": "office", "type": "module", "devDependencies": { "fast-check": "^5.0.1" } }')
  mkdirSync(join(scratch, 'node_modules/@fellowframework'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../core'), join(scratch, 'node_modules/@fellowframework/core'), 'dir')
  await run('make:module', 'legal')
  // The route is there first, with the contracts test of the module.
  expect((await run('make:route', 'legal.office.show')).exitCode).toBe(0)
  const created = await run('make:resource', 'legal.contract', '--fields', 'title:string')
  expect(created).toMatchObject({ exitCode: 0, result: { data: { applied: true } } })
  const read = (file: string) => readFileSync(join(scratch, 'modules/legal/tests', file), 'utf8')
  expect(read('contracts.test.ts')).toContain("test('legal.contracts.get never crosses tenants'")
  expect(read('routes.contracts.test.ts')).toContain('.checkContracts(')
  expect((await run('make:route', 'legal.contract.sign', '--method', 'POST')).exitCode).toBe(0)
  // `make:contracts` finds the test there is, whatever its name.
  renameSync(join(scratch, 'modules/legal/tests/routes.contracts.test.ts'), join(scratch, 'modules/legal/tests/promises.test.ts'))
  expect((await run('make:contracts', 'legal', '--dry-run')).result.data.steps).toEqual([expect.objectContaining({ path: 'modules/legal/tests/promises.test.ts' })])

  // A module that already had routes and no such test: one of them may charge a card, so nobody but its author writes it.
  rmSync(join(scratch, 'modules/legal/tests/promises.test.ts'))
  const later = await run('make:route', 'legal.office.close')
  expect(later.result.data.steps.map(({ path }: { path: string }) => path)).toEqual(['modules/legal/module.ts', 'modules/legal/routes/office.close.ts', 'modules/legal/tests/office.close.test.ts'])
  expect(later.result.diagnostics).toEqual([expect.objectContaining({ id: 'FW-GEN-002', module: 'legal', suggestion: expect.stringContaining('fellow make:contracts legal') })])
  rmSync(scratch, { recursive: true, force: true })
})

test('a name that SQL reserves is refused as a field, and one that JavaScript reserves is fine for an entity', async () => {
  for (const name of ['order', 'end', 'user']) {
    const refused = await fellow('make:resource', 'tasks.word', '--fields', `title:string,${name}:string`)
    expect(refused.exitCode).toBe(2)
    expect(JSON.stringify(refused.result)).toContain('reserved word of SQL')
  }
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  for (const name of ['case', 'class', 'package']) {
    const { exitCode, result } = await fellow('make:resource', `tasks.${name}`, '--fields', 'title:string,position:int,value:number')
    expect(exitCode).toBe(0)
    for (const { path } of result.data.steps as { path: string }[]) if (path.endsWith('.ts')) expect(() => transpiler.transformSync(readFileSync(join(root, path), 'utf8'))).not.toThrow()
  }
  expect((await fellow('check', '--no-types')).result.diagnostics).toEqual([])
})

test('make:entity --table names the table (module prefix added); make:resource reuses it', async () => {
  expect((await fellow('make:entity', 'tasks.votacao', '--fields', 'nome:string', '--table', 'Votações')).exitCode).toBe(2)
  expect((await fellow('make:entity', 'tasks.votacao', '--fields', 'nome:string', '--table', 'x'.repeat(60))).exitCode).toBe(2)
  const created = await fellow('make:entity', 'tasks.votacao', '--fields', 'nome:string', '--table', 'votacoes')
  expect(created.exitCode).toBe(0)
  expect(created.result.data.steps.some((step: { path: string }) => step.path.endsWith('_create_tasks_votacoes.sql'))).toBe(true)
  expect(readFileSync(join(root, 'modules/tasks/entities/votacao.ts'), 'utf8')).toContain("table: 'tasks_votacoes'")
  const resource = await fellow('make:resource', 'tasks.votacao', '--fields', 'nome:string', '--dry-run')
  expect(resource.exitCode).toBe(0)
  expect(resource.result.data.steps.find((step: { path: string }) => step.path.endsWith('entities/votacao.ts')).action).toBe('unchanged')
  // No second migration with the English plural; route ids, paths and labels keep it (`tasks.votacaos.create`).
  expect(resource.result.data.steps.filter((step: { path: string }) => step.path.includes('/migrations/')).map((step: { path: string }) => step.path)).toEqual([
    expect.stringMatching(/_create_tasks_votacoes\.sql$/),
  ])
  // An explicit prefix is kept as written.
  const prefixed = await fellow('make:entity', 'tasks.pauta', '--fields', 'nome:string', '--table', 'tasks_pautas', '--dry-run')
  expect(prefixed.result.data.steps.some((step: { path: string }) => step.path.endsWith('_create_tasks_pautas.sql'))).toBe(true)
  const { result } = await fellow('check', '--no-types')
  expect(result.diagnostics).toEqual([])
})

test('make:resource --page and make:auth localize UI copy with --locale and help text is React-aware', async () => {
  const res = await fellow('make:resource', 'tasks.ticket', '--fields', 'subject:string', '--page', '--locale', 'pt-BR')
  expect(res.exitCode).toBe(0)
  const page = readFileSync(join(root, 'modules/tasks/pages/tickets/Index.vue'), 'utf8')
  expect(page).toContain('Criar')
  expect(page).toContain('Carregando…')
  expect(page).toContain('Nenhum registro de tickets ainda.')

  const auth = await fellow('make:auth', '--locale', 'pt-BR')
  expect(auth.exitCode).toBe(0)
  const login = readFileSync(join(root, 'modules/accounts/pages/Login.vue'), 'utf8')
  expect(login).toContain('Entrar')
  expect(login).toContain('Senha')

  const helpTypes = await fellow('help', 'types')
  expect(helpTypes.result.data.summary).toContain('React')
  const helpPage = await fellow('help', 'make:page')
  expect(helpPage.result.data.summary).toContain('.tsx')
})

test('fellow token accepts --role and encodes roles into the signed token', async () => {
  const secret = 'test-secret-with-at-least-32-characters!'
  const tenant = crypto.randomUUID()
  const env: Record<string, string | undefined> = { ...process.env, FELLOW_SECRET: secret }
  delete env.DATABASE_URL
  const child = Bun.spawn(
    ['bun', bin, 'token', '--tenant', tenant, '--permission', 'tasks.task.read', '--role', 'tasks.admin,ops.viewer', '--json', '--cwd', root],
    { stdout: 'pipe', stderr: 'pipe', env },
  )
  const stdout = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  const parsed = JSON.parse(stdout) as { ok: boolean; data: { token: string; identity: { roles: string[]; permissions: string[] } } }
  expect(parsed.ok).toBe(true)
  expect(parsed.data.identity.roles).toEqual(['tasks.admin', 'ops.viewer'])
  process.env.FELLOW_SECRET = secret
  const { resetEnv, verifyToken } = await import('@fellowframework/core')
  resetEnv()
  const verified = await verifyToken(parsed.data.token)
  expect(verified.roles).toEqual(['tasks.admin', 'ops.viewer'])
  expect(verified.permissions).toEqual(['tasks.task.read'])
})

test('fellow token keeps every repeated --permission and --role', async () => {
  const env: Record<string, string | undefined> = { ...process.env, FELLOW_SECRET: 'test-secret-with-at-least-32-characters!' }
  delete env.DATABASE_URL
  const child = Bun.spawn(
    ['bun', bin, 'token', '--tenant', crypto.randomUUID(), '--permission', 'tasks.task.read', '--permission', 'tasks.task.create,tasks.task.update', '--role', 'tasks.admin', '--role', 'ops.viewer', '--json', '--cwd', root],
    { stdout: 'pipe', stderr: 'pipe', env },
  )
  const stdout = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  const { data } = JSON.parse(stdout) as { data: { identity: { roles: string[]; permissions: string[] } } }
  expect(data.identity.permissions).toEqual(['tasks.task.read', 'tasks.task.create', 'tasks.task.update'])
  expect(data.identity.roles).toEqual(['tasks.admin', 'ops.viewer'])
})

test('fellow doctor validates every module config.ts, not only the framework variables', async () => {
  const dir = join(import.meta.dir, `.tmp-doctor-${process.pid}`)
  mkdirSync(join(dir, 'modules/billing'), { recursive: true })
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"scratch-doctor","type":"module"}')
    writeFileSync(join(dir, 'modules/billing/module.ts'), "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'billing', name: 'Billing', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n")
    writeFileSync(join(dir, 'modules/billing/public.ts'), 'export {}\n')
    writeFileSync(join(dir, 'modules/billing/config.ts'), "import { defineConfig, z } from '@fellowframework/core'\nexport default defineConfig({ module: 'billing', schema: z.object({ BILLING_API_URL: z.url(), BILLING_MODE: z.string().default('live') }) })\n")
    const doctor = async (extra: Record<string, string>) => {
      const env: Record<string, string | undefined> = { ...process.env, DATABASE_URL: '', FELLOW_SECRET: 'test-secret-with-at-least-32-characters!', ...extra }
      const child = Bun.spawn(['bun', bin, 'doctor', '--json', '--cwd', dir], { stdout: 'pipe', stderr: 'pipe', env })
      const result = JSON.parse(await new Response(child.stdout).text()) as { data: { checks: { name: string; status: string; message: string }[] } }
      return { exitCode: await child.exited, check: result.data.checks.find((check) => check.name === 'config billing') }
    }
    const missing = await doctor({ BILLING_API_URL: '' })
    expect(missing.exitCode).toBe(3)
    expect(missing.check).toMatchObject({ status: 'fail', message: expect.stringContaining('BILLING_API_URL') })
    const valid = await doctor({ BILLING_API_URL: 'https://billing.example.com' })
    expect(valid.check).toMatchObject({ status: 'ok' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fellow doctor warns when the installed Nitro is not the one this Fellow is tested with', async () => {
  const dir = join(import.meta.dir, `.tmp-doctor-nitro-${process.pid}`)
  const nitro = join(dir, 'node_modules/nitro')
  mkdirSync(nitro, { recursive: true })
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"scratch-doctor-nitro","type":"module"}')
    writeFileSync(join(nitro, 'builder.js'), 'export {}\n')
    const doctor = async (version: string) => {
      writeFileSync(join(nitro, 'package.json'), JSON.stringify({ name: 'nitro', version, exports: { './builder': './builder.js', './package.json': './package.json' } }))
      const child = Bun.spawn(['bun', bin, 'doctor', '--json', '--cwd', dir], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '' } })
      const result = JSON.parse(await new Response(child.stdout).text()) as { data: { checks: { name: string; status: string; message: string }[] } }
      return result.data.checks.find((check) => check.name === 'nitro version')
    }
    expect(await doctor('3.0.261211-rc')).toMatchObject({ status: 'warn', message: expect.stringContaining(FELLOW_MANIFEST.requirements.nitro) })
    expect(await doctor(FELLOW_MANIFEST.requirements.nitro)).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('make:auth --oidc adds the OIDC variables to .env.example once, keeping what is there', async () => {
  const dir = join(import.meta.dir, `.tmp-oidc-env-${process.pid}`)
  mkdirSync(join(dir, 'modules'), { recursive: true })
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"scratch-oidc","type":"module"}')
    writeFileSync(join(dir, '.env.example'), 'DATABASE_URL=postgres://app@localhost/app\nOIDC_ISSUER=https://id.example.org\n')
    const run = async () => {
      const child = Bun.spawn(['bun', bin, 'make:auth', '--oidc', '--json', '--cwd', dir], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '' } })
      const result = JSON.parse(await new Response(child.stdout).text()) as { data: { steps: { path: string; action: string }[] } }
      return { exitCode: await child.exited, env: result.data.steps.find((step) => step.path === '.env.example')?.action }
    }
    expect(await run()).toEqual({ exitCode: 0, env: 'update' })
    const content = readFileSync(join(dir, '.env.example'), 'utf8')
    expect(content.startsWith('DATABASE_URL=postgres://app@localhost/app\nOIDC_ISSUER=https://id.example.org\n\n# OIDC client id.\nOIDC_CLIENT_ID=\n')).toBe(true)
    expect(content.match(/^OIDC_ISSUER=/gm)?.length).toBe(1)
    expect(content).toContain('OIDC_CLIENT_SECRET=')
    expect(content).toContain('OIDC_REDIRECT_URI=http://localhost:3000/api/oidc/callback')
    // Generated mapOidcClaims must never copy tenant_id straight from token claims.
    const oidcService = readFileSync(join(dir, 'modules/oidc/services/oidc.ts'), 'utf8')
    expect(oidcService).toContain('tenantId: null')
    expect(oidcService).not.toContain('claims.tenant_id')
    // Running it again changes nothing.
    expect(await run()).toEqual({ exitCode: 0, env: undefined })
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).toBe(content)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listenFailure and parsePort classify bind errors as FW-ENV-007 (exit 3) without hiding real bugs', async () => {
  const { listenFailure, parsePort, UsageError } = await import('../src/runtime')
  expect(parsePort(undefined, 3000)).toBe(3000)
  expect(parsePort('3001', 3000)).toBe(3001)
  expect(parsePort('0', 3000)).toBe(0)
  expect(() => parsePort('abc', 3000)).toThrow(UsageError)
  expect(() => parsePort('-1', 3000)).toThrow(UsageError)
  expect(() => parsePort('70000', 3000)).toThrow(UsageError)

  const inUse = listenFailure(Object.assign(new Error('Failed to start server.'), { code: 'EADDRINUSE', syscall: 'listen' }), {
    command: 'fellow dev',
    hostname: 'localhost',
    port: 3000,
  })
  expect(inUse).toMatchObject({
    exitCode: 3,
    data: { code: 'EADDRINUSE', hostname: 'localhost', port: 3000 },
    diagnostics: [{ id: 'FW-ENV-007', severity: 'error', suggestion: expect.stringContaining('fellow dev --port 3001') }],
  })

  const wrapped = listenFailure(new Error('outer', { cause: Object.assign(new Error('busy'), { code: 'EADDRINUSE', syscall: 'listen' }) }))
  expect(wrapped?.exitCode).toBe(3)
  expect(wrapped?.diagnostics?.[0]?.id).toBe('FW-ENV-007')

  const eaccesListen = listenFailure(Object.assign(new Error('denied'), { code: 'EACCES', syscall: 'listen' }), { command: 'fellow dev', hostname: 'localhost', port: 80 })
  expect(eaccesListen?.exitCode).toBe(3)
  expect(eaccesListen?.diagnostics?.[0]?.id).toBe('FW-ENV-007')
  // Non-listen EACCES (e.g. filesystem) must not be misclassified as a port bind error.
  expect(listenFailure(Object.assign(new Error('denied'), { code: 'EACCES', syscall: 'open' }))).toBeNull()

  const notAvail = listenFailure(Object.assign(new Error('not available'), { code: 'EADDRNOTAVAIL', syscall: 'listen' }), { command: 'fellow dev', hostname: '203.0.113.1', port: 3000 })
  expect(notAvail?.exitCode).toBe(3)
  expect(notAvail?.diagnostics?.[0]?.id).toBe('FW-ENV-007')

  expect(listenFailure(new Error('unrelated internal bug'))).toBeNull()
})

test('fellow dev and registry:serve exit 3 (FW-ENV-007) with clean --json when the port is occupied', async () => {
  const scratch = join(import.meta.dir, `.tmp-dev-busy-${process.pid}`)
  const regDir = join(import.meta.dir, `.tmp-reg-busy-${process.pid}`)
  mkdirSync(join(scratch, 'modules'), { recursive: true })
  writeFileSync(join(scratch, 'package.json'), '{"name":"scratch-dev","type":"module"}')
  const blocker = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('busy') })
  const port = blocker.port!
  try {
    // 1. Invalid --port exits 2 (usage error).
    const badPort = Bun.spawn(['bun', bin, 'dev', '--cwd', scratch, '--port', 'not-a-port', '--json'], { stdout: 'pipe', stderr: 'pipe' })
    const badPayload = JSON.parse(await new Response(badPort.stdout).text()) as { exitCode: number; diagnostics: { id: string }[] }
    expect(await badPort.exited).toBe(2)
    expect(badPayload.diagnostics[0]!.id).toBe('FW-CLI-001')

    // 2. Occupied port in `fellow dev` exits 3 (FW-ENV-007), never 70 (FW-CLI-070), and keeps --json stdout pure.
    const devProc = Bun.spawn(['bun', bin, 'dev', '--cwd', scratch, '--host', '127.0.0.1', '--port', String(port), '--json'], { stdout: 'pipe', stderr: 'pipe' })
    const devStdout = await new Response(devProc.stdout).text()
    expect(await devProc.exited).toBe(3)
    const devPayload = JSON.parse(devStdout) as { ok: boolean; exitCode: number; data: { code: string; hostname: string; port: number }; diagnostics: { id: string; message: string; suggestion: string }[] }
    expect(devPayload.ok).toBe(false)
    expect(devPayload.exitCode).toBe(3)
    expect(devPayload.data).toMatchObject({ code: 'EADDRINUSE', hostname: '127.0.0.1', port })
    expect(devPayload.diagnostics[0]!.id).toBe('FW-ENV-007')
    expect(devPayload.diagnostics[0]!.message).toContain(`127.0.0.1:${port}`)
    expect(devPayload.diagnostics[0]!.suggestion).toContain(`--port ${port + 1}`)

    // 3. Occupied port in `fellow registry:serve` also exits 3 (FW-ENV-007).
    const init = Bun.spawn(['bun', bin, 'registry:init', regDir, '--json'], { stdout: 'pipe', stderr: 'pipe' })
    expect(await init.exited).toBe(0)
    const regBlocker = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('busy') })
    try {
      const regProc = Bun.spawn(['bun', bin, 'registry:serve', regDir, '--port', String(regBlocker.port), '--host', '127.0.0.1', '--json'], { stdout: 'pipe', stderr: 'pipe' })
      const regPayload = JSON.parse(await new Response(regProc.stdout).text()) as { ok: boolean; exitCode: number; diagnostics: { id: string }[] }
      expect(await regProc.exited).toBe(3)
      expect(regPayload.ok).toBe(false)
      expect(regPayload.diagnostics[0]!.id).toBe('FW-ENV-007')
    } finally {
      regBlocker.stop(true)
    }
  } finally {
    blocker.stop(true)
    rmSync(scratch, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
}, 30_000)

test('make:migration, make:page --path --component, and make:schedule broken-import diagnostics', async () => {
  const scratch = join(import.meta.dir, `.tmp-gen-ergo-${process.pid}`)
  mkdirSync(join(scratch, 'modules'), { recursive: true })
  writeFileSync(join(scratch, 'package.json'), '{"name":"gen-ergo","type":"module"}')
  const runHere = async (...args: string[]) => {
    const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', scratch], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '', FELLOW_NO_LOG: '1' } })
    const stdout = await new Response(child.stdout).text()
    return { exitCode: await child.exited, result: JSON.parse(stdout) as { ok: boolean; data: any; diagnostics: { id: string; message: string }[] } }
  }
  try {
    expect((await runHere('make:module', 'rooms', '--description', 'Rooms.')).exitCode).toBe(0)

    // 1. make:migration supports both `<module> <name>` and `<module>.<name>` plus --global and sequential numbering.
    const m1 = await runHere('make:migration', 'rooms', 'add_kind')
    expect(m1.exitCode).toBe(0)
    expect(m1.result.data.steps[0].path).toBe('modules/rooms/migrations/0001_add_kind.sql')
    expect(readFileSync(join(scratch, 'modules/rooms/migrations/0001_add_kind.sql'), 'utf8')).toContain('listTenants() + runAsTenant()')

    const m2 = await runHere('make:migration', 'rooms.add_settings', '--global')
    expect(m2.exitCode).toBe(0)
    expect(m2.result.data.steps[0].path).toBe('modules/rooms/migrations/0002_add_settings.sql')
    expect(readFileSync(join(scratch, 'modules/rooms/migrations/0002_add_settings.sql'), 'utf8')).toContain('-- fellow:global rooms_<table>')

    // 2. make:page --path --component generates typed params and reuses an existing component without conflict.
    expect((await runHere('make:page', 'rooms/Room', '--path', '/r/:code')).exitCode).toBe(0)
    expect(readFileSync(join(scratch, 'modules/rooms/routes/room.page.ts'), 'utf8')).toContain("path: '/r/:code'")
    expect(readFileSync(join(scratch, 'modules/rooms/routes/room.page.ts'), 'utf8')).toContain('code: z.string().min(1)')

    const reused = await runHere('make:page', 'rooms/Plenary', '--path', '/p/:code', '--component', 'rooms/Room')
    expect(reused.exitCode).toBe(0)
    expect(reused.result.data.steps.map((s: { path: string }) => s.path)).toEqual([
      'modules/rooms/routes/plenary.page.ts',
      'modules/rooms/tests/plenary.page.test.ts',
    ])
    expect(readFileSync(join(scratch, 'modules/rooms/routes/plenary.page.ts'), 'utf8')).toContain("component: 'rooms/Room'")
    expect(readFileSync(join(scratch, 'modules/rooms/tests/plenary.page.test.ts'), 'utf8')).toContain("params: { code: 'sample' }")

    // 3. make:schedule surfaces the exact missing symbol/file when the job fails to import.
    mkdirSync(join(scratch, 'modules/rooms/services'), { recursive: true })
    mkdirSync(join(scratch, 'modules/rooms/jobs'), { recursive: true })
    writeFileSync(join(scratch, 'modules/rooms/services/a.ts'), 'export const ok = 1\n')
    writeFileSync(
      join(scratch, 'modules/rooms/jobs/sync.ts'),
      `import { defineJob, z } from '@fellowframework/core'\nimport { missingHelper } from '../services/a'\nexport default defineJob({ name: 'rooms.sync', payload: z.object({}), async handler() { missingHelper() } })\n`,
    )
    const sched = await runHere('make:schedule', 'rooms.daily', '--job', 'rooms.sync')
    expect(sched.exitCode).toBe(2)
    expect(sched.result.diagnostics[0]!.message).toContain('modules/rooms/jobs/sync.ts')
    expect(sched.result.diagnostics[0]!.message).toContain('missingHelper')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('the image of the deployment guide has every file that migrations and workers load', async () => {
  const guide = readFileSync(join(import.meta.dir, '../../core/docs/deployment.md'), 'utf8')
  const copied = [...guide.matchAll(/^COPY --from=build \/app\/(\S+) /gm)].map((match) => match[1]!)
  expect(copied).toContain('tsconfig.json')
  const app = join(import.meta.dir, '../../../examples/records')
  // Outside the repository, where no tsconfig.json of a parent directory can answer for the missing one.
  const image = mkdtempSync(join(tmpdir(), 'fellow-image-'))
  const load = async () => {
    const child = Bun.spawn(['bun', '--no-env-file', join(import.meta.dir, '../src/bin.ts'), 'check', '--no-types', '--json'], { cwd: image, stdout: 'pipe', stderr: 'ignore' })
    const { diagnostics } = JSON.parse(await new Response(child.stdout).text()) as { diagnostics: { id: string; message: string }[] }
    return diagnostics.filter((diagnostic) => diagnostic.id === 'FW-LOAD-001').map((diagnostic) => diagnostic.message)
  }
  try {
    for (const path of copied) {
      if (path.startsWith('.output/')) continue
      if (path === 'node_modules') symlinkSync(join(app, path), join(image, path), 'dir')
      else cpSync(join(app, path), join(image, path), { recursive: true })
    }
    mkdirSync(join(image, 'src/shared'), { recursive: true })
    writeFileSync(join(image, 'src/shared/limits.ts'), 'export const MAX = 10\n')
    mkdirSync(join(image, 'modules/home/jobs'), { recursive: true })
    writeFileSync(
      join(image, 'modules/home/jobs/tidy.ts'),
      "import { defineJob, z } from '@fellowframework/core'\nimport { MAX } from '~/src/shared/limits'\nexport default defineJob({ name: 'home.note.tidy', payload: z.object({}), maxAttempts: MAX, handler: () => {} })\n",
    )
    expect(await load()).toEqual([])
    rmSync(join(image, 'tsconfig.json'))
    expect((await load()).join()).toContain("'~")
  } finally {
    rmSync(image, { recursive: true, force: true })
  }
})
