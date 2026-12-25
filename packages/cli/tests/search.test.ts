import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { closeDb, getPool, query, runAsTenant, sql, transaction } from '@fellowframework/core'
import { loadProject, migrate } from '@fellowframework/core/project'
import { systemCode } from '../src/agent/system'

const bin = join(import.meta.dir, '../src/bin.ts')
const TENANTS = Array.from({ length: 10 }, (_, index) => `00000000-0000-4000-8000-0000000000c${index}`)
const roots: string[] = []
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

/** An application with a module, inside the repository so that `@fellowframework/core` is found. */
function app(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(import.meta.dir, '.tmp-app-search-'))
  roots.push(root)
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  write('package.json', '{"name":"fwfind-app","private":true,"type":"module"}')
  write('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'Preserve', moduleResolution: 'bundler', strict: true, noUncheckedIndexedAccess: true, skipLibCheck: true, noEmit: true, types: ['bun'] }, include: ['modules'] }))
  for (const [file, text] of Object.entries(files)) write(file, text)
  const read = (file: string) => readFileSync(join(root, file), 'utf8')
  const fellow = async (...args: string[]) => {
    const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DATABASE_URL: '' } })
    const result = JSON.parse(await new Response(child.stdout).text()) as { data: { applied: boolean; steps: { path: string; action: string }[] }; diagnostics: { id: string; file?: string; message: string; suggestion?: string }[] }
    const steps = Object.fromEntries((result.data?.steps ?? []).map(({ path, action }) => [path.replace('modules/fwfind/', ''), action]))
    return { exitCode: await child.exited, ...result, steps, said: result.diagnostics.map((item) => item.message).join('\n') }
  }
  return { root, write, read, fellow }
}
const entity = (table: string, fields: string, rest = '') => `import { defineEntity, z } from '@fellowframework/core/contracts'
export const noteSchema = z.object({ ${fields} })
export type Note = z.infer<typeof noteSchema>
export default defineEntity({ name: 'fwfind.note', table: '${table}', schema: noteSchema${rest} })
`

describe('fellow make:search', () => {
  const { read, write, fellow, root } = app()
  beforeAll(async () => {
    await fellow('make:module', 'fwfind', '--description', 'Notes to find.')
    expect((await fellow('make:resource', 'fwfind.note', '--fields', 'title:string,body:text?,size:int,at:timestamp')).exitCode).toBe(0)
  })

  test('asks for the fields, and refuses what is not text', async () => {
    const without = await fellow('make:search', 'fwfind.note')
    expect(without.exitCode).toBe(2)
    expect(without.said).toBe('Say which fields people search by, the one they start typing first: --fields title,body. Text fields of fwfind.note: title, body.')
    expect((await fellow('make:search', 'fwfind.note', '--fields', 'title,size,at,id')).said).toBe('--fields takes the names of text fields, and size, at and id are not. Text fields of fwfind.note: title, body.')
    expect((await fellow('make:search', 'fwfind.ghost', '--fields', 'title')).said).toStartWith('Entity fwfind.ghost does not exist.')
    expect((await fellow('make:search', 'fwfind.note', '--fields', 'title', '--permission', 'fwfind.note.see')).exitCode).toBe(2)
  })

  test('declares the search and writes what it needs, once', async () => {
    const { exitCode, steps, diagnostics } = await fellow('make:search', 'fwfind.note', '--fields', 'title,body')
    expect({ exitCode, diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
    expect(steps).toEqual({
      'entities/note.ts': 'update',
      'migrations/0002_search_fwfind_notes.sql': 'create',
      'services/notes.search.ts': 'create',
      'routes/notes.search.ts': 'create',
      'tests/notes.search.test.ts': 'create',
    })
    expect(read('modules/fwfind/entities/note.ts')).toContain("schema: noteSchema, search: ['title', 'body'] })")
    expect(read('modules/fwfind/migrations/0002_search_fwfind_notes.sql')).toBe(`-- Search of fwfind.note by title and body, without accents or capital letters.
-- PostgreSQL keeps the column. Adding it rewrites the table, which stays locked meanwhile: on a large one, migrate at a
-- quiet hour.
alter table fwfind_notes
  add column search_text text collate "C" generated always as (fellow_search_text(title, body)) stored;

create index fwfind_notes_search_idx on fwfind_notes (tenant_id, search_text) include (created_at, id);

-- After the commit, so that the search reads the index without the table from the start.
-- fellow:vacuum fwfind_notes
`)
    expect(read('modules/fwfind/routes/notes.search.ts')).toContain("access: { permission: 'fwfind.note.read' }")
    // Not `*`: the text of the search would come with every row.
    expect(read('modules/fwfind/services/notes.search.ts').match(/select id, title, body, size, at, created_at, updated_at from fwfind_notes/g)).toHaveLength(2)
    const again = await fellow('make:search', 'fwfind.note')
    expect(again.steps).toEqual({ 'services/notes.search.ts': 'unchanged', 'routes/notes.search.ts': 'unchanged', 'tests/notes.search.test.ts': 'unchanged' })
    expect((await fellow('check')).diagnostics.filter((item) => item.id !== 'FW-GEN-003')).toEqual([])
    const intel = (await fellow('intel')) as unknown as { data: { modules: { entities: { name: string; search?: string[] }[] }[] } }
    expect(intel.data.modules[0]!.entities).toMatchObject([{ name: 'fwfind.note', search: ['title', 'body'] }])
  }, 60_000)

  test('other fields change the column, and the files nobody edited', async () => {
    write('modules/fwfind/services/notes.search.ts', `${read('modules/fwfind/services/notes.search.ts')}// A filter of ours.\n`)
    const { exitCode, steps, diagnostics } = await fellow('make:search', 'fwfind.note', '--fields', 'body,title')
    expect(exitCode).toBe(0)
    expect(steps).toEqual({ 'entities/note.ts': 'update', 'migrations/0003_search_fwfind_notes_by_body_title.sql': 'create', 'routes/notes.search.ts': 'update', 'tests/notes.search.test.ts': 'update' })
    expect(diagnostics).toMatchObject([{ id: 'FW-GEN-002', file: 'modules/fwfind/services/notes.search.ts' }])
    expect(read('modules/fwfind/services/notes.search.ts')).toEndWith('// A filter of ours.\n')
    expect(read('modules/fwfind/entities/note.ts')).toContain("search: ['body', 'title']")
    expect(read('modules/fwfind/migrations/0003_search_fwfind_notes_by_body_title.sql')).toContain('alter table fwfind_notes alter column search_text set expression as (fellow_search_text(body, title));')
    // Back to the first ones: the last migration counts, and an applied one is never written again.
    expect((await fellow('make:search', 'fwfind.note', '--fields', 'title,body')).steps).toMatchObject({ 'migrations/0004_search_fwfind_notes_by_title_body.sql': 'create' })
    expect((await fellow('make:search', 'fwfind.note', '--fields', 'body,title')).steps).toMatchObject({ 'migrations/0005_search_fwfind_notes_by_body_title.sql': 'create' })
    expect(readdirSync(join(root, 'modules/fwfind/migrations'))).toHaveLength(5)
  }, 60_000)
})

test('the reference application, whose tests run the queries, has what the command writes today', async () => {
  const child = Bun.spawn(['bun', bin, 'make:search', 'records.document', '--dry-run', '--json', '--cwd', join(import.meta.dir, '../../../examples/records')], { stdout: 'pipe', stderr: 'pipe' })
  const { data } = JSON.parse(await new Response(child.stdout).text()) as { data: { steps: { path: string; action: string }[] } }
  expect(data.steps.map(({ path, action }) => [path.replace('modules/records/', ''), action])).toEqual([['services/documents.search.ts', 'unchanged'], ['routes/documents.search.ts', 'unchanged'], ['tests/documents.search.test.ts', 'unchanged']])
})

describe('fellow make:search on what a person wrote', () => {
  const MODULE = `import { defineModule } from '@fellowframework/core'
export default defineModule({ id: 'fwfind', version: '0.1.0', name: 'Find', fellow: '*', dependencies: {}, permissions: { 'fwfind.note.see': 'See notes' } })
`
  const TABLE = 'create table fwfind_diary (id uuid primary key, tenant_id uuid not null, title text not null, written timestamptz not null);'
  const written = (fields: string, rest = '', table = TABLE) => app({ 'modules/fwfind/module.ts': MODULE, 'modules/fwfind/migrations/0001_create.sql': table, 'modules/fwfind/entities/note.ts': entity('fwfind_diary', fields, rest) })

  test('a table of another name, no date, a permission of the module, and no factory yet', async () => {
    const { fellow, read } = written('id: z.uuid(), title: z.string()', ",\n  search: [ 'title' ],\n")
    const { exitCode, steps, diagnostics } = await fellow('make:search', 'fwfind.note', '--permission', 'fwfind.note.see')
    expect({ exitCode, diagnostics }).toEqual({ exitCode: 0, diagnostics: [] })
    expect(Object.keys(steps)).toEqual(['migrations/0002_search_fwfind_diary.sql', 'factories/note.ts', 'services/notes.search.ts', 'routes/notes.search.ts', 'tests/notes.search.test.ts'])
    expect(read('modules/fwfind/migrations/0002_search_fwfind_diary.sql')).toContain('on fwfind_diary (tenant_id, search_text) include (id);')
    expect(read('modules/fwfind/services/notes.search.ts')).not.toContain('created_at')
    expect(read('modules/fwfind/routes/notes.search.ts')).toContain("permission: 'fwfind.note.see'")
  }, 30_000)

  test('a column that needs quotes has them, and a field that is not a column does not become one', async () => {
    const table = 'create table fwfind_diary (id uuid primary key, tenant_id uuid not null, "order" text not null, -- and its pages\n title text);'
    const quoted = written('id: z.uuid(), order: z.string(), title: z.string()', '', table)
    expect((await quoted.fellow('make:search', 'fwfind.note', '--fields', 'order,title', '--permission', 'fwfind.note.see')).exitCode).toBe(0)
    expect(quoted.read('modules/fwfind/migrations/0002_search_fwfind_diary.sql')).toContain('(fellow_search_text("order", title))')
    expect(quoted.read('modules/fwfind/services/notes.search.ts')).toContain('select id, "order", title from fwfind_diary')
    const computed = written('id: z.uuid(), title: z.string(), pages: z.number()', '', table)
    expect((await computed.fellow('make:search', 'fwfind.note', '--fields', 'title', '--permission', 'fwfind.note.see')).exitCode).toBe(0)
    expect(computed.read('modules/fwfind/services/notes.search.ts')).toContain('select * from fwfind_diary')
  }, 30_000)

  test('what it cannot place it says, and what it cannot search it refuses', async () => {
    const elsewhere = written('id: z.uuid(), title: z.string()')
    elsewhere.write('modules/fwfind/entities/note.ts', `import { defineEntity, z } from '@fellowframework/core/contracts'\nexport const noteSchema = z.object({ id: z.uuid(), title: z.string() })\nconst definition = { name: 'fwfind.note', table: 'fwfind_diary', schema: noteSchema }\nexport default defineEntity(definition)\n`)
    expect((await elsewhere.fellow('make:search', 'fwfind.note', '--fields', 'title', '--permission', 'fwfind.note.see')).diagnostics).toMatchObject([{ id: 'FW-GEN-002', suggestion: "Add `search: ['title']` to defineEntity in modules/fwfind/entities/note.ts." }])
    const shared = written('id: z.uuid(), title: z.string()', '', 'create table fwfind_diary (id uuid primary key, title text not null);')
    expect((await shared.fellow('make:search', 'fwfind.note', '--fields', 'title')).said).toStartWith('Table "fwfind_diary" has no tenant_id')
    const dates = written('id: z.uuid(), title: z.string(), born: z.iso.date(), seen: z.iso.datetime().nullable()')
    expect((await dates.fellow('make:search', 'fwfind.note', '--fields', 'born')).said).toEndWith('Text fields of fwfind.note: title.')
    const nameless = written('title: z.string()')
    expect((await nameless.fellow('make:search', 'fwfind.note', '--fields', 'title')).said).toStartWith('fwfind.note has no `id`')
    expect(existsSync(join(nameless.root, 'modules/fwfind/services'))).toBe(false)
  }, 30_000)
})

describe.skipIf(!process.env.DATABASE_URL)('the search it writes, in the database', () => {
  const { fellow, root } = app()
  const clean = () => getPool().unsafe(`drop table if exists fwfind_notes; delete from fellow_migrations where module = 'fwfind'; delete from fellow_modules where id = 'fwfind'`).simple()
  afterAll(async () => {
    await clean()
    await closeDb()
  })

  test('reads the index in both ways of searching, with a plan made before the value is known', async () => {
    await fellow('make:module', 'fwfind', '--description', 'Notes to find.')
    await fellow('make:resource', 'fwfind.note', '--fields', 'title:string,body:text?')
    expect((await fellow('make:search', 'fwfind.note', '--fields', 'title,body')).exitCode).toBe(0)
    const project = await loadProject(root)
    await migrate({ ...project, modules: [] })
    await clean()
    await migrate(project)
    // Several tenants: when one has the whole table, reading it all is the best plan.
    for (const tenant of TENANTS) await runAsTenant(tenant, () => sql`insert into fwfind_notes (tenant_id, title, body) select ${tenant}, 'Ofício nº ' || n, 'Conceição' from generate_series(1, 2000) n`)
    await getPool().unsafe('vacuum (analyze) fwfind_notes')

    const queries = (await systemCode(project)).code!.queries.filter((item) => item.file.endsWith('notes.search.ts')).map((item) => item.text)
    expect(queries).toHaveLength(2)
    const plans: string[] = []
    for (const [index, text] of queries.entries()) {
      const [tenant] = TENANTS as [string]
      const values = index === 0 ? `'${tenant}', '${tenant}', 'oficio 42', 20, 0` : `'${tenant}', 'oficio', 'oficio', 20, 0`
      plans.push(
        await runAsTenant(tenant, () =>
          transaction(async () => {
            await query('set local plan_cache_mode = force_generic_plan')
            await query(`prepare fwfind_plan as ${text}`)
            const lines = await query<{ 'QUERY PLAN': string }>(`explain (costs off) execute fwfind_plan (${values})`)
            await query('deallocate fwfind_plan')
            return lines.map((line) => line['QUERY PLAN']).join('\n')
          }),
        ),
      )
    }
    expect(plans[0]).toContain('Index Only Scan using fwfind_notes_search_idx on fwfind_notes')
    expect(plans[1]).toMatch(/Index Scan using fwfind_notes_search_idx on fwfind_notes\n\s+Index Cond: \(\(tenant_id = \$1\) AND \(search_text >= .+\) AND \(search_text < .+\)\)/)
  }, 60_000)
})
