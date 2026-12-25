/**
 * Measures the search of the reference application (`search` in `examples/records/modules/records/entities/document.ts`)
 * on a table with many tenants, through the services `fellow make:search` wrote: login of the application, forced
 * row-level security and the pool of the framework. It also says what the search costs: the migration of a table that
 * already has rows, the space and the time of a write.
 *
 *   DATABASE_URL=postgres://.../an_empty_database bun benchmarks/search/run.ts [--tenants 20] [--rows 100000] [--calls 200]
 *
 * The database must be a new one: the first measures are of the table before the search.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { closeDb, getPool, runAsTenant, sql } from '../../packages/core/src/index'
import { loadProject, migrate } from '../../packages/core/src/project/index'
import { createDocument } from '../../examples/records/modules/records/services/documents'
import { completeDocuments, searchDocuments } from '../../examples/records/modules/records/services/documents.search'

const { values } = parseArgs({ options: { tenants: { type: 'string', default: '20' }, rows: { type: 'string', default: '100000' }, calls: { type: 'string', default: '200' } } })
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to an empty database.')
const [tenantCount, perTenant, calls] = [values.tenants, values.rows, values.calls].map(Number) as [number, number, number]
const tenants = Array.from({ length: tenantCount }, () => crypto.randomUUID())
const page = { limit: 20, offset: 0 }

const at = new Date().toISOString()
const rows: { measure: string; median: number; p99?: number; found?: number; unit: string }[] = []
const sorted = (list: number[]) => list.toSorted((a, b) => a - b)
const add = (measure: string, median: number, unit: string, rest: { p99?: number; found?: number } = {}) => void rows.push({ measure, median, unit, ...rest })

async function timed(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now()
  await work()
  return performance.now() - started
}

/** One call after the other, a tenant at a time, after enough of them for PostgreSQL to settle on a plan. */
async function measure(name: string, work: () => Promise<unknown[]>): Promise<void> {
  const times: number[] = []
  let found = 0
  for (let call = -20; call < calls; call++) {
    const time = await timed(() => runAsTenant(tenants[(call + 20) % tenantCount]!, async () => void (found = (await work()).length)))
    if (call >= 0) times.push(time)
  }
  add(name, sorted(times)[Math.floor(times.length / 2)]!, 'ms', { p99: sorted(times)[Math.floor(times.length * 0.99)]!, found })
}

const project = await loadProject(resolve(import.meta.dir, '../../examples/records'))
const before = { ...project, modules: project.modules.map((module) => ({ ...module, migrations: module.migrations.filter(({ name }) => !name.includes('_search_')) })) }
await migrate(before)
const [existing] = await sql<{ rows: number }>`select count(*)::int as rows from fellow_tenants`
if (existing!.rows > 0) throw new Error('This database is in use. Create an empty one for the benchmark.')

console.error(`filling ${tenantCount} tenants with ${perTenant} documents each`)
for (const tenant of tenants) {
  await runAsTenant(tenant, () => sql`
    insert into records_documents (tenant_id, title, summary, status, created_at)
    select ${tenant},
      (array['Requerimento', 'Ofício', 'Alvará', 'Licença', 'Certidão', 'Memorando', 'Parecer', 'Recurso'])[1 + floor(random() * 8)::int]
        || ' de ' || (array['construção', 'reforma', 'funcionamento', 'localização', 'demolição', 'habitação', 'regularização', 'publicidade'])[1 + floor(random() * 8)::int]
        || ' nº ' || n || '/2026',
      'Interessado: ' || (array['João', 'José', 'Conceição', 'Antônio', 'Francisca', 'Sebastião', 'Luíza', 'Inês'])[1 + floor(random() * 8)::int]
        || ' ' || (array['da Silva', 'de Araújo', 'Gonçalves', 'Brandão', 'Magalhães', 'Simões', 'Falcão', 'Guimarães'])[1 + floor(random() * 8)::int]
        || '. Encaminhe-se à Secretaria de Administração para as providências cabíveis.',
      'registered', now() - random() * interval '5 years'
    from generate_series(1, ${perTenant}::int) n`)
}
await getPool().unsafe('vacuum (analyze) records_documents')
const [common, two, rare, none] = ['conceição', 'gonçalves alvará', `${perTenant - 7}/2026`, 'inexistente']
/** What is written without the search: it reads the table by date until it has a page, or to the end. */
const byHand = (text: string) => measure(`ilike by hand, "${text}"`, () => sql`
  select * from records_documents where title ilike ${`%${text}%`} or summary ilike ${`%${text}%`}
  order by created_at desc, id limit ${page.limit}`)
for (const text of [common, rare, none]) await byHand(text)
const writes = async (name: string) => measure(name, async () => [await createDocument({ title: 'Ofício de localização nº 7/2026', summary: 'Interessado: João da Silva. Encaminhe-se à Secretaria.', status: 'registered' })])
await writes('create a document, before the search')

add('migration that adds the search', (await timed(() => migrate(project))) / 1000, 's')
await writes('create a document, with the search')
const [size] = await runAsTenant(tenants[0]!, () => sql<{ whole: number; column: number; index: number }>`
  select pg_table_size('records_documents')::float8 as whole, pg_relation_size('records_documents_search_idx')::float8 as index,
    (select sum(pg_column_size(search_text))::float8 from records_documents) as column`)
add('table', size!.whole / 1024 ** 2, 'MB')
add('column of the search, in the table', (size!.column * tenantCount) / 1024 ** 2, 'MB')
add('index of the search', size!.index / 1024 ** 2, 'MB')

async function searches(when: string) {
  for (const text of [common, two, rare, none]) await measure(`words, "${text}"${when}`, () => searchDocuments(text, page))
  for (const text of ['licenca de c', 'l']) await measure(`start, "${text}"${when}`, () => completeDocuments(text, page))
}
await searches('')
for (const tenant of tenants) await runAsTenant(tenant, () => sql`update records_documents set status = 'archived' where id in (select id from records_documents order by id limit ${Math.floor(perTenant / 5)})`)
await searches(', a fifth of the rows changed since')

const [{ version }] = (await sql<{ version: string }>`select version()`) as [{ version: string }]
const report = { at, bun: Bun.version, postgres: /[\d.]+/.exec(version)![0], platform: `${process.platform}-${process.arch}`, cpus: navigator.hardwareConcurrency, tenants: tenantCount, rowsPerTenant: perTenant, calls, rows }
const directory = join(import.meta.dir, 'results')
mkdirSync(directory, { recursive: true })
const file = join(directory, `${at.replace(/[:.]/g, '-')}.json`)
writeFileSync(file, `${JSON.stringify(report, (_key, value) => (typeof value === 'number' ? Math.round(value * 100) / 100 : value), 2)}\n`)
console.table(Object.fromEntries(rows.map(({ measure: name, median, p99, found, unit }) => [name, { median: `${median.toFixed(1)} ${unit}`, p99: p99 === undefined ? '' : `${p99.toFixed(1)} ${unit}`, found: found ?? '' }])))
console.error(file)
await closeDb()
