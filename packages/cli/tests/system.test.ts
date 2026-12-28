import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { closeDb, getPool, type Diagnostic } from '@fellowframework/core'
import { checkSystem, databaseSchemaReport, loadProject, migrate, systemMap, tenantIsolationReport, waitingWork, type Project, type SystemCode, type SystemReport } from '@fellowframework/core/project'
import { systemCode } from '../src/agent/system'
import { RISK_RULES } from '../src/agent/risks'

const bin = join(import.meta.dir, '../src/bin.ts')
const DATABASE_URL = process.env.DATABASE_URL
const TENANT = '00000000-0000-4000-8000-0000000000aa'

/**
 * Every way of calling a function that this suite knows. Each route declares `tenant: 'none'`; the ones on the left
 * reach `fwsys_notes`, which belongs to a tenant, without opening one.
 */
const FORGOTTEN: Record<string, [imports: string, body: string]> = {
  inline: ['', 'return sql`select id from fwsys_notes`'],
  text: ['', "return query('select id from fwsys_notes')"],
  named: [`import { listNotes } from '../services/notes'`, 'return listNotes()'],
  renamed: [`import { listNotes as all } from '../services/notes'`, 'return all()'],
  default: [`import listNotes from '../services/notes'`, 'return listNotes()'],
  namespace: [`import * as service from '../services/notes'`, 'return service.listNotes()'],
  object: [`import { notes } from '../services/notes'`, 'return notes.list()'],
  shorthand: [`import { notes } from '../services/notes'`, 'return notes.listNotes()'],
  reexport: [`import { listNotes } from '../services'`, 'return listNotes()'],
  alias: [`import { listNotes } from '../services/notes'`, 'const load = listNotes; return load()'],
  destructured: [`import { notes } from '../services/notes'`, 'const { list } = notes; return list()'],
  dynamic: ['', `const { listNotes } = await import('../services/notes'); return listNotes()`],
  'dynamic-renamed': ['', `const { listNotes: all } = await import('../services/notes'); return all()`],
  class: [`import { NoteStore } from '../services/notes'`, 'return new NoteStore().all()'],
  factory: [`import { service } from '../services/notes'`, 'return service().read()'],
  callback: [`import { notes } from '../services/notes'`, `return Promise.all(['a', 'b'].map(notes.archive))`],
  job: [`import count from '../jobs/count'`, 'return dispatch(count, {})'],
  workflow: [`import review from '../workflows/review'`, 'return startWorkflow(review, {})'],
  event: [`import happened from '../events/happened'`, 'await emitEvent(happened, {}); return null'],
  // A route that sends a test, and is none.
  'sending.test': ['', 'return sql`select id from fwsys_notes`'],
  // The tenant is found by reading a table of a tenant, before any is open.
  'before-the-tenant': [`import { tenantOfNote, listNotes } from '../services/notes'`, 'return runAsServedTenant(await tenantOfNote(), () => listNotes())'],
}
const OPENED: typeof FORGOTTEN = {
  opened: [`import { listNotes } from '../services/notes'`, `return runAsServedTenant('${TENANT}', () => listNotes())`],
  'by-reference': [`import { listNotes } from '../services/notes'`, `return runAsTenant('${TENANT}', listNotes)`],
  wrapper: [`import { inTenant, listNotes } from '../services/notes'`, `return inTenant('${TENANT}', async () => ({ rows: await listNotes() }))`],
  transaction: [`import { listNotes } from '../services/notes'`, `return runAsTenant('${TENANT}', () => transaction(async () => listNotes()))`],
  'alias-inside': [`import { listNotes } from '../services/notes'`, `const load = listNotes; return runAsTenant('${TENANT}', load)`],
  'dynamic-inside': ['', `const { listNotes } = await import('../services/notes'); return runAsTenant('${TENANT}', () => listNotes())`],
  'local-inside': ['', `const load = async () => sql\`select id from fwsys_notes\`; return runAsTenant('${TENANT}', () => load())`],
  'job-with-envelope': [`import count from '../jobs/count'`, `return dispatch(count, {}, { envelope: { tenantId: '${TENANT}', subject: null, roles: [], requestId: 'x' } })`],
  binds: [`import { bindAndList } from '../services/notes'`, `return bindAndList('${TENANT}')`],
  shared: ['', 'return sql`select id from fwsys_plans`'],
  'only-its-type': [`import { listNotes } from '../services/notes'`, 'return [] as Awaited<ReturnType<typeof listNotes>>'],
  'looks-alike': ['', `return { text: 'select id from fwsys_notes', weight: 1 }`],
}

const route = (name: string, [imports, body]: [string, string], tenant = 'none') => `
import { defineRoute, dispatch, emitEvent, query, runAsServedTenant, runAsTenant, sql, startWorkflow, transaction, z } from '@fellowframework/core'
${imports}
export default defineRoute({
  id: 'fwsys.${name}', method: 'GET', path: '/api/fwsys/${name}', summary: 'Fixture', access: 'public', tenant: '${tenant}', output: z.any(),
  async handler() { ${body} },
})
`

const RLS = (table: string) => `
alter table ${table} enable row level security;
alter table ${table} force row level security;
create policy tenant_isolation on ${table} using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fwsys-app', private: true, type: 'module' }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'Preserve', moduleResolution: 'bundler', strict: true, noUncheckedIndexedAccess: true, skipLibCheck: true, noEmit: true, types: ['bun'] }, include: ['modules', 'src'] }),
  'src/prices.ts': `export const prices = { price: 1 }\n`,
  'modules/fwsys/module.ts': `import { defineModule } from '@fellowframework/core'
export default defineModule({ id: 'fwsys', version: '0.1.0', name: 'System fixture', description: 'Fixture', fellow: '*', dependencies: {}, events: { publishes: ['fwsys.happened'], consumes: [] }, requires: ['database'], permissions: {} })
`,
  'modules/fwsys/migrations/0001_create.sql': `
create table fwsys_notes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  title text not null,
  done boolean not null default false,
  created_at timestamptz not null default now(),
  during tstzrange, place point,
  exclude using gist (during with &&)
);
create index fwsys_notes_words_idx on fwsys_notes using gin (to_tsvector('simple', title));
create index fwsys_notes_created_idx on fwsys_notes using brin (created_at);
create index fwsys_notes_place_idx on fwsys_notes using gist (place);
${RLS('fwsys_notes')}
-- fellow:global fwsys_plans
create table fwsys_plans (id text primary key, tenant_id uuid, words text not null);
create index fwsys_plans_words_idx on fwsys_plans using gin (to_tsvector('simple', words));
create table fwsys_drafts (id uuid primary key, tenant_id uuid not null);
do $$
declare t text;
begin
  for t in select relname from pg_class where relname like 'fwsys_draft%' and relkind = 'r' loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  end loop;
end $$;
create table fwsys_people (id uuid primary key, tenant_id uuid not null, name varchar(80) not null, nickname varchar(80), text text);
${RLS('fwsys_people')}
alter table fwsys_people add column search_text text collate "C" generated always as (fellow_search_text(nickname, name, text)) stored;
create index fwsys_people_search_idx on fwsys_people (tenant_id, search_text) include (id);
-- fellow:global fwsys_places
create table fwsys_places (id uuid primary key, name varchar(80) not null);
alter table fwsys_places add column search_text text collate "C" generated always as (fellow_search_text(name)) stored;
alter table fwsys_notes add column search_text text collate "C" generated always as (fellow_search_text(title)) stored;
`,
  'modules/fwsys/migrations/0002_references.sql': `
create table fwsys_pages (id uuid primary key default uuidv7(), tenant_id uuid not null, unique (tenant_id, id),
  note_id uuid references fwsys_notes (id) on delete cascade,
  plan_id text references fwsys_plans (id));
${RLS('fwsys_pages')}
create table fwsys_lines (id uuid primary key default uuidv7(), tenant_id uuid not null, page_id uuid, size int, foreign key (tenant_id, page_id) references fwsys_pages (tenant_id, id));
${RLS('fwsys_lines')}
alter table fwsys_lines add column draft_id uuid;
alter table fwsys_lines add constraint fwsys_lines_draft foreign key (draft_id) references fwsys_drafts (id) on delete set null;
alter table fwsys_lines add constraint fwsys_lines_small check (size < 100) not valid;
alter table fwsys_lines add constraint fwsys_lines_large check (size > 0) not enforced;
create view fwsys_titles as select title from fwsys_notes;
create view fwsys_own_titles with (security_invoker = true) as select title from fwsys_notes;
create view fwsys_words as select words from fwsys_plans;
create materialized view fwsys_totals as select count(*) as total from fwsys_notes n join fwsys_drafts d on d.tenant_id = n.tenant_id;
`,
  'modules/fwsys/services/notes.ts': `
import { runAsServedTenant, sql, transaction } from '@fellowframework/core'
export async function listNotes() { return sql<{ id: string }>\`select id from fwsys_notes\` }
export default listNotes
export async function tenantOfNote() { const [row] = await sql<{ tenant_id: string }>\`select tenant_id from fwsys_notes limit 1\`; return row!.tenant_id }
export const notes = {
  list: () => listNotes(),
  listNotes,
  archive(id: string) { return sql\`update fwsys_notes set done = true where id = \${id}\` },
}
export class NoteStore {
  async all() { return listNotes() }
}
export function service() {
  return { read: async () => listNotes() }
}
/** A function of the application that opens the tenant for the one it receives. */
export function inTenant<T>(tenantId: string, work: () => Promise<T>) { return runAsServedTenant(tenantId, work) }
export const bindAndList = (tenantId: string) => transaction(async () => {
  await sql\`select set_config('app.tenant_id', \${tenantId}, true)\`
  return listNotes()
})
`,
  'modules/fwsys/services/index.ts': `export { listNotes } from './notes'\n`,
  // A test may query wrong on purpose.
  'modules/fwsys/tests/wrong.test.ts': `import { sql } from '@fellowframework/core'\nexport const wrong = () => sql\`select nothing from nowhere\`\n`,
  'modules/fwsys/jobs/count.ts': `import { defineJob, z } from '@fellowframework/core'
import { listNotes } from '../services/notes'
export default defineJob({ name: 'fwsys.count', payload: z.object({ since: z.number().optional() }), async handler() { await listNotes() } })
`,
  'modules/fwsys/workflows/review.ts': `import { defineWorkflow, z } from '@fellowframework/core'
import { listNotes } from '../services/notes'
export default defineWorkflow({ name: 'fwsys.review', version: 2, input: z.object({}), async run(ctx) { return ctx.step('read', () => listNotes()) } })
`,
  'modules/fwsys/events/happened.ts': `import { defineEvent, z } from '@fellowframework/core'
export default defineEvent({ name: 'fwsys.happened', version: 1, payload: z.object({}) })
`,
  'modules/fwsys/listeners/happened.ts': `import { onEvent } from '@fellowframework/core'
import happened from '../events/happened'
import { listNotes } from '../services/notes'
onEvent(happened, async () => { await listNotes() })
onEvent(happened, () => undefined, { durable: 'fwsys.index' })
`,
  'modules/fwsys/schedules/each.ts': `import { defineSchedule } from '@fellowframework/core'
import count from '../jobs/count'
export default defineSchedule({ name: 'fwsys.each', cron: '@daily', job: count, payload: {} })
`,
  'modules/fwsys/schedules/once.ts': `import { defineSchedule } from '@fellowframework/core'
import count from '../jobs/count'
export default defineSchedule({ name: 'fwsys.once', cron: '@daily', job: count, payload: {}, tenants: 'none' })
`,
  'modules/fwsys/routes/tenant-required.ts': route('tenant-required', [`import { listNotes } from '../services/notes'`, 'return listNotes()'], 'required'),
  'modules/fwsys/routes/reads-drafts.ts': route('reads-drafts', ['', 'return sql`select id from fwsys_drafts`']),
}
for (const [name, source] of Object.entries({ ...FORGOTTEN, ...OPENED })) FILES[`modules/fwsys/routes/${name}.ts`] = route(name, source)

function write(files: Record<string, string>): string {
  // Inside the repository, so `@fellowframework/core` and TypeScript are found like in an application.
  const root = mkdtempSync(join(import.meta.dir, '.tmp-app-system-'))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return root
}

async function withoutDatabase<T>(work: () => Promise<T>): Promise<T> {
  delete process.env.DATABASE_URL
  try {
    return await work()
  } finally {
    if (DATABASE_URL !== undefined) process.env.DATABASE_URL = DATABASE_URL
  }
}

const roots: string[] = []
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('routes that reach a tenant table', () => {
  let project: Project
  let code: SystemCode
  beforeAll(async () => {
    const root = write(FILES)
    roots.push(root)
    project = await loadProject(root)
    const read = await systemCode(project)
    expect(read.reason).toBe('')
    code = read.code!
    expect(code.unread).toEqual([])
  })
  const accused = (diagnostics: Diagnostic[], dir: string) =>
    diagnostics.filter((item) => item.id === 'FW-ROUTE-013' && item.file!.includes(`/${dir}/`)).map((item) => basename(item.file!, '.ts')).sort()

  test('are followed through every way of calling a function, and only the ones that forgot the tenant are accused', async () => {
    expect(project.diagnostics).toEqual([])
    const report = await withoutDatabase(() => checkSystem(project, code))
    expect(accused(report.diagnostics, 'routes')).toEqual(Object.keys(FORGOTTEN).sort())
    expect(accused(report.diagnostics, 'schedules')).toEqual(['once'])
    // Without a database the migrations say which tables belong to a tenant, unless a query chose them, and the rest is said to be unverified.
    expect(report.notVerified.map((item) => item.reason)).toEqual(['DATABASE_URL is not set'])
    expect(report.isolated).toBeNull()
    expect(new Set(report.diagnostics.map((item) => item.id))).toEqual(new Set(['FW-ROUTE-013', 'FW-SQL-008']))
  })

  test('the message names the table, the query and the way to it', async () => {
    const { diagnostics } = await withoutDatabase(() => checkSystem(project, code))
    const of = (name: string) => diagnostics.find((item) => item.file === `modules/fwsys/routes/${name}.ts`)!
    expect(of('job').message).toBe("GET /api/fwsys/job declares `tenant: 'none'` and reaches `fwsys_notes` without opening a tenant: under row-level security the query finds no rows. First at modules/fwsys/services/notes.ts:3, through fwsys.count → listNotes.")
    expect(of('callback').message).toContain('the write is refused')
    expect(of('inline').data).toEqual({ tables: ['fwsys_notes'], query: 'modules/fwsys/routes/inline.ts:6', path: [] })
  })

  test('the map says what each entry reads, writes and starts', () => {
    const map = new Map(systemMap(project, code).map((entry) => [entry.name, entry]))
    expect(map.get('GET /api/fwsys/callback')).toMatchObject({ kind: 'route', tenant: false, reads: [], writes: ['fwsys_notes'], through: ['archive'], starts: [] })
    expect(map.get('GET /api/fwsys/job')).toMatchObject({ reads: ['fwsys_notes'], starts: [{ kind: 'job', name: 'fwsys.count' }] })
    expect(map.get('GET /api/fwsys/workflow')).toMatchObject({ starts: [{ kind: 'workflow', name: 'fwsys.review' }] })
    expect(map.get('GET /api/fwsys/event')).toMatchObject({ reads: ['fwsys_notes'], starts: [{ kind: 'event', name: 'fwsys.happened' }] })
    expect(map.get('fwsys.each')).toMatchObject({ kind: 'schedule', tenant: true, reads: ['fwsys_notes'] })
    expect(map.get('GET /api/fwsys/shared')).toMatchObject({ reads: ['fwsys_plans'] })
  })

  test('a file the compiler does not have is said to be unverified', async () => {
    const root = write({ ...FILES, 'tsconfig.json': FILES['tsconfig.json']!.replace('"include"', '"exclude":["modules/fwsys/routes/inline.ts","modules/fwsys/listeners"],"include"') })
    roots.push(root)
    const partial = await loadProject(root)
    const { code: read } = await systemCode(partial)
    expect(read!.unread.toSorted()).toEqual(['modules/fwsys/listeners/happened.ts', 'modules/fwsys/routes/inline.ts'])
    const report = await withoutDatabase(() => checkSystem(partial, read))
    expect(report.notVerified[0]).toMatchObject({ rules: ['FW-SQL-001', 'FW-SQL-002', 'FW-ROUTE-013', 'FW-ENTITY-002'], reason: expect.stringContaining('2 file(s) of the modules were not read (modules/fwsys/listeners/happened.ts)') })
  })

  test('a project the compiler cannot open is not verified, and nobody is accused', async () => {
    const report = await withoutDatabase(async () => checkSystem(project, null, 'TypeScript is not installed'))
    // Of the database, only what the text of the migrations says.
    expect(report.diagnostics.map((item) => [item.id, item.data!.constraint])).toEqual([['FW-SQL-008', 'fwsys_pages_note_id_fkey']])
    expect(report.notVerified).toContainEqual({ rules: ['FW-SQL-001', 'FW-SQL-002', 'FW-ROUTE-013', 'FW-ENTITY-002'], reason: 'TypeScript is not installed' })
  })
})

const QUERIES = `
import { getPool, query, sql, z } from '@fellowframework/core'
type Note = { id: string; title: string; done: boolean; created_at: Date }
export const accepted = (days: number, ids: string[], when: Date | null) => sql<Note & { total: number; words: string[]; extra?: string }>\`
  select id, title, done, created_at, count(*)::int as total, array[title] as words from fwsys_notes
  where created_at > now() - make_interval(days => \${days}) and id = any(\${ids}) and created_at < coalesce(\${when}, now()) group by id\`
export const locked = (id: string) => sql<{ id: string; title: string }>\`select id, title from fwsys_notes where id = \${id} for no key update skip locked\`
export const missingColumn = (title: string) => sql\`
  select id
  from fwsys_notes
  where titulo = \${title}\`
export const noUniqueIndex = (title: string) => sql\`insert into fwsys_notes (tenant_id, title) values (gen_random_uuid(), \${title}) on conflict (title) do nothing\`
export const numberForBoolean = (value: number) => sql\`select id from fwsys_notes where done = \${value}\`
export const nobodyKnows = (value: any) => sql\`select \${value} + \${value} as sum\`
export const putTogether = (column: string) => query(\`select \${column} from fwsys_notes\`)
export const withPiece = (done: boolean) => sql\`select id from fwsys_notes where \${getPool()\`done = \${done}\`}\`
export const command = () => sql\`set constraints all immediate\`
export const twoStatements = () => sql\`select 1; select 2\`
export const temporary = () => sql\`create temporary table fwsys_batch (id uuid) on commit drop\`
export const fromTemporary = () => sql\`select id from fwsys_batch\`
export const nullIsRefused = (sizes: number[]) => sql\`select array_fill(0, \${sizes}::int[]) as zeros\`
export const nearest = () => sql\`select id from fwsys_notes order by place <-> point(0, 0) limit 5\`
export const otherRow = () => sql<{ id: string; author: string; total: number }>\`select id, count(*) as total from fwsys_notes group by id\`
export const otherReturning = (title: string) => sql<{ id: string; created_at: string }>\`insert into fwsys_notes (tenant_id, title) values (gen_random_uuid(), \${title}) returning id, created_at\`
export const changed = (id: string) => sql<{ id: string; was: boolean; done: boolean; title: number }>\`update fwsys_notes n set done = true where id = \${id} returning n.id, old.done as was, new.done, old.title\`
export const inserted = (id: string) => sql<{ id: string; made: boolean }>\`insert into fwsys_plans (id, words) values (\${id}, 'x') on conflict (id) do select for update returning id, old.id is null as made\`
export const named = () => sql\`select id, words as headline from fwsys_plans\`
export const filledIn = (rows: { words: string }[]) => rows.map(({ words, ...plan }) => ({ ...plan, size: words.length }))
export const body = z.object({ price: z.number() })
`
const ENTITY = `import { defineEntity, z } from '@fellowframework/core/contracts'
export default defineEntity({ name: 'fwsys.plan', table: 'fwsys_plans', schema: z.object({ id: z.string(), headline: z.string(), size: z.number(), weight: z.number(), price: z.number(), path: z.string() }) })
`

const searched = (name: string, table: string, search: string[]) => `import { defineEntity, z } from '@fellowframework/core/contracts'
export default defineEntity({ name: 'fwsys.${name}', table: '${table}', schema: z.object({ id: z.string(), name: z.string()${table === 'fwsys_people' ? ', nickname: z.string().nullable(), text: z.string().nullable()' : ''} }), search: ${JSON.stringify(search)} })
`
const SEARCHED = {
  'modules/fwsys/entities/person.ts': searched('person', 'fwsys_people', ['nickname', 'name', 'text']),
  'modules/fwsys/entities/person-by-name.ts': searched('person_by_name', 'fwsys_people', ['name', 'nickname', 'text']),
  'modules/fwsys/entities/place.ts': searched('place', 'fwsys_places', ['name']),
  'modules/fwsys/entities/note.ts': `import { defineEntity, z } from '@fellowframework/core/contracts'
export default defineEntity({ name: 'fwsys.note', table: 'fwsys_notes', schema: z.object({ id: z.string(), title: z.string() }), search: ['title'] })
`,
  'modules/fwsys/entities/draft.ts': `import { defineEntity, z } from '@fellowframework/core/contracts'
export default defineEntity({ name: 'fwsys.draft', table: 'fwsys_drafts', schema: z.object({ id: z.string() }), search: ['id'] })
`,
}

describe.skipIf(!DATABASE_URL)('the code against the database', () => {
  let root: string
  let project: Project
  let code: SystemCode
  let report: SystemReport
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => getPool()(strings, ...values) as unknown as Promise<Record<string, unknown>[]>
  const clean = async () => {
    await getPool().unsafe(`drop materialized view if exists fwsys_totals; drop view if exists fwsys_titles, fwsys_own_titles, fwsys_words; drop table if exists fwsys_lines, fwsys_pages, fwsys_notes, fwsys_plans, fwsys_drafts, fwsys_people, fwsys_places; delete from fellow_jobs where name like 'fwsys.%' or payload->>'consumer' like 'fwsys.%'; delete from fellow_workflows where name like 'fwsys.%'; delete from fellow_migrations where module = 'fwsys'; delete from fellow_modules where id = 'fwsys'`).simple()
  }
  // The database may have the tables of another application.
  const of = (id: string) => report.diagnostics.filter((item) => item.id === id && !(typeof item.data?.table === 'string' && !item.data.table.startsWith('fwsys_')))
  const lineIn = (text: string) => { const sql = FILES['modules/fwsys/migrations/0002_references.sql']!; return sql.slice(0, sql.indexOf(text)).split('\n').length }
  const lineOf = (text: string) => QUERIES.slice(0, QUERIES.indexOf(text)).split('\n').length

  beforeAll(async () => {
    root = write({ ...FILES, 'modules/fwsys/services/queries.ts': QUERIES, 'modules/fwsys/entities/plan.ts': ENTITY, ...SEARCHED })
    roots.push(root)
    project = await loadProject(root)
    expect(project.diagnostics).toEqual([])
    code = (await systemCode(project)).code!
    // The tables of the framework, and nothing a run that was interrupted left behind.
    await migrate(project)
    await clean()
  })
  afterAll(async () => {
    await clean()
    await closeDb()
  })

  test('is left for later while a migration is pending', async () => {
    const before = await checkSystem(project, code)
    expect(before.notVerified.map((item) => item.reason)).toEqual(['2 migration(s) are not applied to this database as written: run `fellow migrate`'])
    expect(new Set(before.diagnostics.map((item) => item.id))).toEqual(new Set(['FW-ROUTE-013', 'FW-SQL-008']))
    await migrate(project)
    report = await checkSystem(project, code)
    // What the text of the migrations said is what the catalog says, once. The text does not show the table isolated in a loop over the catalog.
    const references = (from: SystemReport) => from.diagnostics.filter((item) => item.id === 'FW-SQL-008' && String(item.data!.table).startsWith('fwsys_')).map(({ message, file, line, data }) => [message, file, line, data!.constraint]).sort()
    expect(references(before).map((item) => item[3])).toEqual(['fwsys_pages_note_id_fkey'])
    expect(references(report).filter((item) => item[3] !== 'fwsys_lines_draft')).toEqual(references(before))
    expect(references(report)).toHaveLength(2)
    expect(report.notVerified).toEqual([])
  })

  test('PostgreSQL refuses a query, and the line is the one with the mistake', () => {
    expect(of('FW-SQL-001').map((item) => [item.line, item.data!.code])).toEqual([
      [lineOf('where titulo'), '42703'],
      [lineOf('insert into fwsys_notes (tenant_id, title) values (gen_random_uuid(), ${title}) on conflict'), '42P10'],
      [lineOf('select id from fwsys_notes where done = ${value}'), '42883'],
    ])
    expect(of('FW-SQL-001').every((item) => item.severity === 'error' && item.module === 'fwsys' && item.file === 'modules/fwsys/services/queries.ts')).toBe(true)
    // A value of type `any` may be anything, a temporary table does not exist yet, a command or two statements have no
    // plan, and a text put together at run time was not read.
    expect(report.queries).toMatchObject({ refused: 3, undecided: 2, commands: 3, dynamic: 2 })
  })

  test('a row type that promises other columns is pointed out, once per query', () => {
    const found = of('FW-SQL-002')
    expect(found.map((item) => item.line)).toEqual([lineOf('select id, count(*) as total'), lineOf('returning id, created_at'), lineOf('returning n.id, old.done')])
    expect(found[0]!.message).toBe('The row type promises `author`, which the query does not return; it says `total` is `number`, and the column is bigint, which arrives as a string.')
    expect(found[1]!.message).toContain('`created_at` is `string`, and the column is timestamp with time zone, which arrives as a Date')
    expect(found.every((item) => item.severity === 'warning')).toBe(true)
  })

  test('an index that row-level security leaves unused is pointed out', () => {
    // Not the BRIN index, whose operators are LEAKPROOF, the exclusion constraint, the one that orders by distance, or the
    // index of a shared table.
    expect(of('FW-SQL-003').map((item) => item.data!.index)).toEqual(['fwsys_notes_words_idx'])
    expect(of('FW-SQL-003')[0]).toMatchObject({ severity: 'warning', module: 'fwsys', file: 'modules/fwsys/migrations/0001_create.sql', line: 11 })
  })

  test('a reference that may leave the tenant is pointed out, with the migration that holds it', async () => {
    expect(of('FW-SQL-008').map(({ data, file, line }) => [data!.table, data!.columns, data!.references, file, line])).toEqual([
      ['fwsys_lines', ['draft_id'], 'fwsys_drafts', 'modules/fwsys/migrations/0002_references.sql', lineIn('fwsys_lines_draft')],
      ['fwsys_pages', ['note_id'], 'fwsys_notes', 'modules/fwsys/migrations/0002_references.sql', 3],
    ])
    expect(of('FW-SQL-008')[1]!.message).toContain('Deleting that row deletes this one too.')
    // What it suggests works, and then there is nothing to say.
    const connection = await getPool().reserve()
    try {
      await connection`begin`
      for (const { suggestion } of of('FW-SQL-008')) await connection.unsafe(/`(alter table [^`]+)`/.exec(suggestion!)![1]!).simple()
      expect(await connection`select pg_get_constraintdef(oid) as text from pg_constraint where contype = 'f' and conrelid in ('fwsys_lines'::regclass, 'fwsys_pages'::regclass) order by 1`).toEqual([
        { text: 'FOREIGN KEY (plan_id) REFERENCES fwsys_plans(id)' },
        { text: 'FOREIGN KEY (tenant_id, draft_id) REFERENCES fwsys_drafts(tenant_id, id) ON DELETE SET NULL (draft_id)' },
        { text: 'FOREIGN KEY (tenant_id, note_id) REFERENCES fwsys_notes(tenant_id, id) ON DELETE CASCADE' },
        { text: 'FOREIGN KEY (tenant_id, page_id) REFERENCES fwsys_pages(tenant_id, id)' },
      ] as never)
    } finally {
      await connection`rollback`
      connection.release()
    }
  })

  test('a view that reads with the rights of its owner is pointed out, and a kept copy of the rows', () => {
    expect(of('FW-SQL-009').map(({ data, line }) => [data!.view, data!.tables, line])).toEqual([['fwsys_titles', ['fwsys_notes'], lineIn('view fwsys_titles')], ['fwsys_totals', ['fwsys_drafts', 'fwsys_notes'], lineIn('view fwsys_totals')]])
  })

  test('a second policy that lets everybody through is no isolation', async () => {
    const isolated = async () => [(await tenantIsolationReport(project)).unprotected.includes('fwsys_notes'), (await databaseSchemaReport(project, { table: 'fwsys_notes' })).tables[0]!.rls.ok]
    expect(await isolated()).toEqual([false, true])
    for (const policy of ['for select using (true)', 'for insert with check (true)', "using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) with check (true)"]) {
      await getPool().unsafe(`create policy support on fwsys_notes ${policy}`)
      expect([policy, ...(await isolated())]).toEqual([policy, true, false])
      await getPool().unsafe('drop policy support on fwsys_notes')
    }
    await getPool().unsafe('create policy support on fwsys_notes as restrictive for select using (length(title) > 0)')
    expect(await isolated()).toEqual([false, true])
    await getPool().unsafe('drop policy support on fwsys_notes')
  })

  test('a constraint that PostgreSQL does not hold is pointed out', () => {
    expect(of('FW-SQL-010').map(({ data, line }) => [data!.constraint, data!.enforced, line])).toEqual([['fwsys_lines_large', false, lineIn('fwsys_lines_large')], ['fwsys_lines_small', true, lineIn('fwsys_lines_small')]])
  })

  test('a foreign key without a covering index is pointed out, and its suggestion covers it', async () => {
    expect(of('FW-SQL-011').map(({ data, line }) => [data!.table, data!.columns, data!.references, data!.onDelete, line])).toEqual([
      ['fwsys_lines', ['draft_id'], 'fwsys_drafts', 'set null', lineIn('fwsys_lines_draft')],
      ['fwsys_lines', ['tenant_id', 'page_id'], 'fwsys_pages', 'no action', lineIn('foreign key (tenant_id, page_id)')],
      ['fwsys_pages', ['note_id'], 'fwsys_notes', 'cascade', 3],
      ['fwsys_pages', ['plan_id'], 'fwsys_plans', 'no action', 4],
    ])
    expect(of('FW-SQL-011')[0]!.message).toContain('sets those columns to null')
    expect(of('FW-SQL-011')[2]!.message).toContain('cascades the delete')
    const connection = await getPool().reserve()
    try {
      await connection`begin`
      for (const { suggestion } of of('FW-SQL-011')) await connection.unsafe(/`(create index [^`]+)`/.exec(suggestion!)![1]!).simple()
      const remaining = (await connection`
        select con.conname as name from pg_constraint con
        join pg_class t on t.oid = con.conrelid
        where con.contype = 'f' and t.relname like 'fwsys_%'
          and not exists (
            select 1 from pg_index ix join pg_class i on i.oid = ix.indexrelid join pg_am am on am.oid = i.relam
            where ix.indrelid = con.conrelid and ix.indisvalid and ix.indisready and ix.indpred is null
              and am.amname = 'btree' and ix.indnkeyatts >= cardinality(con.conkey)
              and (select array_agg(k::int2) from unnest(ix.indkey::int2[]) with ordinality as x(k, ord) where ord <= cardinality(con.conkey) and k > 0) @> con.conkey
          )`) as { name: string }[]
      expect(remaining).toEqual([])
      // Verify a partial index or wrong leading column does not satisfy a single-column FK.
      await connection.unsafe('drop index fwsys_lines_draft_id_idx').simple()
      await connection.unsafe('create index fwsys_lines_draft_partial_idx on fwsys_lines (draft_id) where draft_id is not null').simple()
      await connection.unsafe('create index fwsys_lines_tenant_draft_idx on fwsys_lines (tenant_id, draft_id)').simple()
      const stillMissing = (await connection`
        select con.conname as name from pg_constraint con
        join pg_class t on t.oid = con.conrelid
        where con.contype = 'f' and t.relname = 'fwsys_lines'
          and not exists (
            select 1 from pg_index ix join pg_class i on i.oid = ix.indexrelid join pg_am am on am.oid = i.relam
            where ix.indrelid = con.conrelid and ix.indisvalid and ix.indisready and ix.indpred is null
              and am.amname = 'btree' and ix.indnkeyatts >= cardinality(con.conkey)
              and (select array_agg(k::int2) from unnest(ix.indkey::int2[]) with ordinality as x(k, ord) where ord <= cardinality(con.conkey) and k > 0) @> con.conkey
          )`) as { name: string }[]
      expect(stillMissing).toEqual([{ name: 'fwsys_lines_draft' }])
    } finally {
      await connection`rollback`
      connection.release()
    }
  })

  test('an entity field without a column is pointed out, unless a query or the code fills it in', () => {
    expect(of('FW-ENTITY-002').map((item) => item.data)).toEqual([{ table: 'fwsys_plans', fields: ['price', 'path'] }])
  })

  test('a search the database does not keep as the entity declares it is pointed out, with or without the code', async () => {
    const expected = [
      ['fwsys.draft', 'table "fwsys_drafts" has no column for it', 'Run `fellow make:search fwsys.draft`, which writes the migration, and then `fellow migrate`.'],
      ['fwsys.note', 'the column of table "fwsys_notes" has no index', 'Create it in a migration: `create index on fwsys_notes (tenant_id, search_text) include (created_at, id)`.'],
      // `name` is also part of the other name: the order is the one of the columns, not of the letters.
      ['fwsys.person_by_name', 'the column of table "fwsys_people" was made from `nickname`, `name`, `text`', 'Run `fellow make:search fwsys.person_by_name`, which writes the migration, and then `fellow migrate`.'],
      ['fwsys.place', 'the column of table "fwsys_places" has no index', 'Create it in a migration: `create index on fwsys_places (search_text) include (id)`.'],
    ]
    for (const { diagnostics } of [report, await checkSystem(project, null, 'TypeScript is not installed')]) {
      const found = diagnostics.filter((item) => item.id === 'FW-ENTITY-003')
      expect(found.map(({ message, suggestion }) => [/^Entity "(.+?)"/.exec(message)![1], /, and (.+)\.$/.exec(message)![1], suggestion]).sort()).toEqual(expected)
      expect(found.every((item) => item.severity === 'warning' && item.module === 'fwsys')).toBe(true)
    }
  })

  test('the catalog knows the tables whose row-level security was enabled in a loop', () => {
    expect(report.isolated).toEqual(expect.arrayContaining(['fwsys_notes', 'fwsys_drafts']))
    expect(report.isolated).not.toContain('fwsys_plans')
    expect(of('FW-ROUTE-013').map((item) => basename(item.file!, '.ts')).sort()).toEqual([...Object.keys(FORGOTTEN), 'once', 'reads-drafts'].sort())
  })

  test('nothing was written, and the connection goes back as it was', async () => {
    expect(await sql`select count(*)::int as rows from fwsys_notes`).toEqual([{ rows: 0 }])
    const settings = await Promise.all(Array.from({ length: 10 }, () => sql`select current_setting('default_transaction_read_only') as read_only, current_setting('plan_cache_mode') as plans, (select count(*)::int from pg_prepared_statements where name like 'fellow_check%') as prepared`))
    expect(settings.flat()).toEqual(Array(10).fill({ read_only: 'off', plans: 'auto', prepared: 0 }))
  })

  test('work left in the queue is compared with the code of this release', async () => {
    const job = (name: string, payload: object, queue = 'fwsys') => sql`insert into fellow_jobs (queue, name, payload, envelope, run_at) values (${queue}, ${name}, ${payload}, '{}', now() + interval '1 day')`
    const workflow = (name: string, version: number, input: object) => sql`insert into fellow_workflows (id, name, version, status, input, envelope) values (${crypto.randomUUID()}, ${name}, ${version}, 'waiting', ${input}, '{}')`
    await job('fwsys.count', {})
    await job('fwsys.count', { since: 'yesterday' })
    await job('fwsys.gone', {})
    await job('fwsys.gone', {}, 'test:1:0a1b2c3d:fwsys')
    await job('fellow.event.deliver', { eventId: 'x', consumer: 'fwsys.index' })
    await job('fellow.event.deliver', { eventId: 'x', consumer: 'fwsys.renamed' })
    await workflow('fwsys.review', 2, {})
    await workflow('fwsys.review', 1, {})
    const { diagnostics } = await waitingWork(project)
    expect(diagnostics.filter((item) => item.message.includes('fwsys')).map((item) => [item.id, item.message])).toEqual([
      ['FW-JOB-002', expect.stringMatching(/^1 of the 2 "fwsys\.count" job\(s\) waiting in the queue have a payload this contract refuses \(since: /)],
      ['FW-JOB-002', '1 "fwsys.gone" job(s) are waiting in the queue, and no file defines that job: the worker retries each one until it gives up.'],
      ['FW-JOB-002', '1 event(s) are waiting for the consumer "fwsys.renamed", and no listener registers it: the worker retries each delivery until it gives up.'],
      ['FW-JOB-003', '1 "fwsys.review" workflow(s) in progress are at version 1, and no file defines it: they fail when they resume.'],
    ])
    // `fellow check` says the same.
    const again = await checkSystem(project, code)
    const ours = (list: typeof diagnostics) => list.filter((item) => item.id.startsWith('FW-JOB-') && item.message.includes('fwsys')).map((item) => item.message)
    expect(ours(again.diagnostics)).toEqual(ours(diagnostics))
  })

  test('fellow check, migrate and intel show it', async () => {
    const run = async (...args: string[]) => {
      const child = Bun.spawn(['bun', bin, ...args, '--json', '--cwd', root], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, FELLOW_NO_LOG: '1' } })
      return JSON.parse(await new Response(child.stdout).text()) as { exitCode: number; data: Record<string, any>; diagnostics: Diagnostic[] }
    }
    const ids = (diagnostics: Diagnostic[]) => new Set(diagnostics.map((item) => item.id))
    const check = await run('check')
    expect(check.exitCode).toBe(1)
    expect(check.data.system).toMatchObject({ queries: { refused: 3 }, notVerified: [] })
    for (const id of ['FW-SQL-001', 'FW-SQL-002', 'FW-SQL-003', 'FW-ROUTE-013', 'FW-ENTITY-002', 'FW-ENTITY-003', 'FW-JOB-002', 'FW-JOB-003']) expect(ids(check.diagnostics)).toContain(id)
    // The fixture has no type errors, and `fwsys_drafts` is protected in the catalog.
    expect([...ids(check.diagnostics)].filter((id) => id.startsWith('TS') || id === 'FW-MIG-003')).toEqual([])
    const untyped = await run('check', '--no-types')
    expect(untyped.data.system.notVerified).toEqual([{ rules: ['FW-SQL-001', 'FW-SQL-002', 'FW-ROUTE-013', 'FW-ENTITY-002', ...RISK_RULES], reason: 'the compiler was skipped (--no-types)' }])
    const migrated = await run('migrate')
    expect(migrated.exitCode).toBe(0)
    expect(ids(migrated.diagnostics)).toEqual(new Set(['FW-JOB-002', 'FW-JOB-003']))
    const intel = await run('intel', '--module', 'fwsys')
    expect(intel.data.system.find((entry: { name: string }) => entry.name === 'fwsys.count')).toMatchObject({ kind: 'job', reads: ['fwsys_notes'] })
  }, 60_000)

  test('`fellow fix` mends a reference in the migration that did not run yet, and adds none', async () => {
    const path = join(root, 'modules/fwsys/migrations/0003_tags.sql')
    const fix = (env: Record<string, string | undefined>) => Bun.spawnSync(['bun', bin, 'fix', '--id', 'FW-SQL-008', '--json'], { cwd: root, env: { ...process.env, FELLOW_NO_LOG: '1', ...env } })
    const tags = `create table fwsys_tags (
  id uuid primary key default uuidv7(),
  tenant_id uuid not null,
  note_id uuid not null references fwsys_notes (id) on delete cascade -- of which note
);
alter table fwsys_tags enable row level security, force row level security;
create policy tenant_isolation on fwsys_tags using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`
    try {
      await Bun.write(path, tags)
      // Without a database nobody knows which migrations ran, so none is changed.
      expect(fix({ DATABASE_URL: '' }).exitCode).toBe(3)
      expect(await Bun.file(path).text()).toBe(tags)
      const { data } = JSON.parse(fix({}).stdout.toString()) as { data: { outcomes: { file: string; status: string }[] } }
      const about = (file: string) => data.outcomes.filter((item) => item.file.endsWith(file)).map((item) => item.status)
      expect([about('0003_tags.sql'), about('0002_references.sql')]).toEqual([['fixed'], ['skipped']])
      expect(await Bun.file(path).text()).toBe(`alter table fwsys_notes add unique (tenant_id, id);\n\n${tags.replace(' references fwsys_notes (id) on delete cascade --', ',\n  foreign key (tenant_id, note_id) references fwsys_notes (tenant_id, id) on delete cascade --')}`)
      expect(existsSync(join(root, 'modules/fwsys/migrations/0004_references_in_tenant.sql'))).toBe(false)
      expect((await checkSystem(await loadProject(root), null, 'no code')).diagnostics.filter((item) => item.data?.table === 'fwsys_tags')).toEqual([])
    } finally {
      rmSync(path, { force: true })
    }
  }, 60_000)

  test('`fellow fix` writes migrations that check the rows already there', async () => {
    const OTHER = '00000000-0000-4000-8000-0000000000bb'
    const written = ['0003_key_with_tenant', '0004_references_in_tenant', '0005_views_in_tenant'].map((name) => `modules/fwsys/migrations/${name}.sql`)
    const fix = (id: string) => Bun.spawnSync(['bun', bin, 'fix', '--id', id, '--json'], { cwd: root, env: { ...process.env, FELLOW_NO_LOG: '1' } })
    const asTenant = (tenant: string, text: string) => getPool().begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenant}, true)`
      return tx.unsafe(text)
    }) as Promise<unknown>
    const forced = async () => ((await sql`select count(*)::int as n from pg_class where relname in ('fwsys_notes', 'fwsys_pages', 'fwsys_lines', 'fwsys_drafts') and relforcerowsecurity`) as { n: number }[])[0]!.n
    try {
      await asTenant(TENANT, `insert into fwsys_drafts (id, tenant_id) values ('${TENANT}', '${TENANT}')`)
      await asTenant(OTHER, `insert into fwsys_lines (tenant_id, draft_id) values ('${OTHER}', '${TENANT}')`)
      for (const id of ['FW-SQL-008', 'FW-SQL-009']) {
        expect(JSON.parse(fix(id).stdout.toString()).data.outcomes.filter((item: { file?: string }) => item.file).map((item: { status: string }) => item.status)).toEqual(id === 'FW-SQL-008' ? ['fixed', 'fixed'] : ['fixed', 'skipped'])
        if (id === 'FW-SQL-008') {
          // PostgreSQL says which row points to another tenant, and the tables stay isolated.
          await expect(migrate(await loadProject(root))).rejects.toMatchObject({ code: 'migrations.failed', message: expect.stringContaining(`Key (tenant_id, draft_id)=(${OTHER}, ${TENANT}) is not present in table "fwsys_drafts"`) })
          expect(await forced()).toBe(4)
          await asTenant(OTHER, 'delete from fwsys_lines')
          expect((await migrate(await loadProject(root))).applied.length).toBeGreaterThan(0)
        }
      }
      await migrate(await loadProject(root))
      expect(await forced()).toBe(4)
      const after = (await checkSystem(await loadProject(root), null, 'no code')).diagnostics
      expect(after.filter((item) => item.id === 'FW-SQL-008' && String(item.data!.table).startsWith('fwsys_'))).toEqual([])
      expect(after.filter((item) => item.id === 'FW-SQL-009').map((item) => item.data!.view)).toEqual(['fwsys_totals'])
      await expect(asTenant(OTHER, `insert into fwsys_lines (tenant_id, draft_id) values ('${OTHER}', '${TENANT}')`)).rejects.toMatchObject({ errno: '23503' })
      // FW-SQL-011 generates one index migration per owning module and clears every finding.
      const idxFix = fix('FW-SQL-011')
      expect(idxFix.exitCode).toBe(0)
      const idxOutcomes = JSON.parse(idxFix.stdout.toString()).data.outcomes as { diagnostic: string; status: string }[]
      expect(idxOutcomes.every((item) => item.diagnostic === 'FW-SQL-011' && item.status === 'fixed')).toBe(true)
      expect(idxOutcomes.length).toBeGreaterThanOrEqual(4)
      const idxFile = 'modules/fwsys/migrations/0006_foreign_key_indexes.sql'
      written.push(idxFile)
      expect(existsSync(join(root, idxFile))).toBe(true)
      const idxSql = await Bun.file(join(root, idxFile)).text()
      expect(idxSql).toContain('create index if not exists fwsys_pages_tenant_id_note_id_idx on fwsys_pages (tenant_id, note_id);')
      expect(idxSql).toContain('create index if not exists fwsys_lines_tenant_id_page_id_idx on fwsys_lines (tenant_id, page_id);')
      await migrate(await loadProject(root))
      const afterIdx = (await checkSystem(await loadProject(root), null, 'no code')).diagnostics
      expect(afterIdx.filter((item) => item.id === 'FW-SQL-011' && String(item.data!.table).startsWith('fwsys_'))).toEqual([])
    } finally {
      for (const file of written) rmSync(join(root, file), { force: true })
    }
  }, 60_000)
})
