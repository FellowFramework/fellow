import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { closeDb, defineEntity, getPool, runAsTenant, sql, transaction, z } from '../src'
import { CORE_MIGRATIONS } from '../src/core-migrations'
import { analyzeMigration, loadProject, migrate } from '../src/project'

test('`search` takes the text fields of the schema, and nothing else', () => {
  const schema = z.object({ id: z.uuid().brand<'x'>(), title: z.string(), summary: z.string().nullable(), kind: z.enum(['a', 'b']).optional(), size: z.number(), created_at: z.date() })
  const base = { name: 'x.y', table: 'x_y', schema }
  expect(defineEntity({ ...base, search: ['title', 'summary', 'kind'] }).search).toEqual(['title', 'summary', 'kind'])
  expect(defineEntity(base).search).toBeUndefined()
  // @ts-expect-error a number is not searched as text
  defineEntity({ ...base, search: ['size'] })
  // @ts-expect-error neither is a date
  defineEntity({ ...base, search: ['created_at'] })
  // @ts-expect-error no such field
  defineEntity({ ...base, search: ['titulo'] })
})

test('a migration names the tables to vacuum after it', () => {
  expect(analyzeMigration('-- fellow:vacuum records_documents\n--fellow:vacuum Records_Notes\nselect 1;').vacuumTables).toEqual(['records_documents', 'records_notes'])
  expect(analyzeMigration('-- fellow:global records_plans\nvacuum records_plans;').vacuumTables).toEqual([])
})

const A = '00000000-0000-4000-8000-0000000000a1'
const B = '00000000-0000-4000-8000-0000000000b2'

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fwsearch-app', private: true, type: 'module' }),
  'modules/fwsearch/module.ts': `export default { id: 'fwsearch', version: '0.1.0', name: 'Search fixture', fellow: '*', dependencies: {}, permissions: {} }\n`,
  'modules/fwsearch/migrations/0001_create.sql': `
create table fwsearch_notes (
  id uuid primary key default gen_random_uuid(), tenant_id uuid not null, title text not null, summary text,
  created_at timestamptz not null default now()
);
alter table fwsearch_notes enable row level security;
alter table fwsearch_notes force row level security;
create policy tenant_isolation on fwsearch_notes
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
do $$ begin
  perform set_config('app.tenant_id', '${A}', true);
  insert into fwsearch_notes (tenant_id, title, summary, created_at)
  select '${A}', 'Ofício nº ' || n, 'Interessada: Conceição ' || n % 50, now() - n * interval '1 minute' from generate_series(1, 5000) n;
  perform set_config('app.tenant_id', '${B}', true);
  insert into fwsearch_notes (tenant_id, title) values ('${B}', 'Ofício de São João');
end $$;
`,
  'modules/fwsearch/migrations/0002_search_fwsearch_notes.sql': `
alter table fwsearch_notes
  add column search_text text collate "C" generated always as (fellow_search_text(title, summary)) stored;
create index fwsearch_notes_search_idx on fwsearch_notes (tenant_id, search_text) include (created_at, id);
-- fellow:vacuum fwsearch_notes
-- fellow:vacuum fwsearch_gone
`,
}

const titles = (tenant: string, text: string) =>
  runAsTenant(tenant, async () => (await sql<{ title: string }>`select title from fwsearch_notes where tenant_id = ${tenant} and search_text like all (fellow_words(${text})) order by created_at desc limit 20`).map((row) => row.title))

test('a database of any encoding can read the migrations of the framework', () => {
  for (const { name, sql } of CORE_MIGRATIONS) {
    expect([name, sql.match(/[^\x00-\x7f]/g)]).toEqual([name, null])
    // PostgreSQL converts these as it reads them, also in a branch that does not run: only inside a text that a UTF8 database executes.
    expect([name, sql.replace(/\$fn\$.*?\$fn\$/gs, '').match(/U&'/g)]).toEqual([name, null])
  }
})

describe.skipIf(!process.env.DATABASE_URL)('search in the database', () => {
  let root: string
  let vacuumed: string[]
  const clean = () => getPool().unsafe(`drop table if exists fwsearch_notes; delete from fellow_migrations where module = 'fwsearch'; delete from fellow_modules where id = 'fwsearch'`).simple()
  const value = async (expression: string, ...values: unknown[]) => ((await getPool().unsafe(`select ${expression} as value`, values)) as { value: unknown }[])[0]!.value

  beforeAll(async () => {
    root = mkdtempSync(join(import.meta.dir, '.tmp-search-'))
    for (const [file, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    const project = await loadProject(root)
    // The tables of the framework first, and nothing a run that was interrupted left behind.
    await migrate({ ...project, modules: [] })
    await clean()
    ;({ vacuumed } = await migrate(project))
  })
  afterAll(async () => {
    await clean()
    rmSync(root, { recursive: true, force: true })
    await closeDb()
  })

  test('a database that went back to a copy of before migrates again, with what came later still there', async () => {
    await getPool()`delete from fellow_migrations where module = 'fellow' and name >= '0011'`
    const { applied } = await migrate({ ...(await loadProject(root)), modules: [] })
    expect(applied.map(({ name }) => name)).toEqual(['0011_search', '0012_operations'])
    expect(await value('fellow_fold($1)', 'Já')).toBe('ja')
  })

  test('a text is compared without accents, capital letters, ligatures or full-width forms', async () => {
    expect(await value('fellow_fold($1)', 'João CONCEIÇÃO ﬁm №5 ＡＢＣ')).toBe('joao conceicao fim no5 abc')
    expect(await value('fellow_fold($1)', 'Joa\u0303o')).toBe('joao')
    expect(await value('fellow_fold($1)', null)).toBeNull()
  })

  test('nor the quotes, dashes and spaces a word processor or an old system leaves', async () => {
    expect(await value('fellow_fold($1)', ' Olho d\u2019\u00c1gua \u2013 1\u00aa  Se\u00e7\u00e3o,\tn\u00b0 5 ')).toBe("olho d'agua - 1a secao, no 5")
    expect(await value('fellow_fold($1)', 'd\u00b4\u00c1gua d`\u00c1gua \u201cjo\u00ad\u00e3o\u201d\u200b')).toBe(`d'agua d'agua "joao"`)
    expect(await value('fellow_fold($1)', '\u00a0\n ')).toBe('')
  })

  test('the text of a row joins its fields, and fits in the index', async () => {
    expect(await value('fellow_search_text($1::text, null, $2::text)', 'Ata nº 5', 'São José')).toBe('ata no 5 sao jose')
    expect(await value('fellow_search_text(null, null)')).toBe('')
    // One character that becomes eighteen, and ones of four bytes.
    for (const long of ['ﷺ'.repeat(600), '😀'.repeat(5000)]) expect(await value('length(fellow_search_text($1::text))', long)).toBe(600)
    await runAsTenant(B, () => transaction(async () => {
      const [row] = await sql<{ size: number }>`insert into fwsearch_notes (tenant_id, title, summary) values (${B}, ${'😀'.repeat(255)}, ${'😀'.repeat(5000)}) returning octet_length(search_text) as size`
      // The space between the two fields, and 599 characters of four bytes: an entry of the index holds 2704.
      expect(row!.size).toBe(1 + 599 * 4)
      await sql`delete from fwsearch_notes where octet_length(search_text) > 2000`
    }))
  })

  test('what is typed becomes one pattern per word, and never a wildcard', async () => {
    expect(await value('fellow_words($1)', ' joão\u00a0da\u2003SILVA \t\n')).toEqual(['%joao%', '%da%', '%silva%'])
    expect(await value('fellow_words($1)', '100% a_b c\\d')).toEqual(['%100\\%%', '%a\\_b%', '%c\\\\d%'])
    // Folding turns the full-width forms into the plain ones, so they are escaped after it.
    expect(await value('fellow_words($1)', '％ ＿ ＼')).toEqual(['%\\%%', '%\\_%', '%\\\\%'])
    expect(await value('fellow_words($1)', '   ')).toEqual([])
  })

  test('every word is found, in any order, in the rows of the tenant only', async () => {
    expect(await titles(B, 'joao OFICIO')).toEqual(['Ofício de São João'])
    expect(await titles(A, 'joao')).toEqual([])
    expect(await titles(A, 'conceicao 4999')).toEqual(['Ofício nº 4999'])
    expect(await titles(A, '%')).toEqual([])
    expect(await titles(A, '')).toHaveLength(20)
  })

  test('the migration vacuums the table, which is when PostgreSQL reads the index without it', async () => {
    // The other name is of no table: a later migration may have dropped it.
    expect(vacuumed).toEqual(['fwsearch_notes'])
    expect(await getPool()`select relallvisible > 0 as visible from pg_class where oid = 'fwsearch_notes'::regclass`).toEqual([{ visible: true }] as never)
    expect((await migrate(await loadProject(root))).vacuumed).toEqual([])
  })
})
