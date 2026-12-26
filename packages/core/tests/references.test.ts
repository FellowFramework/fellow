import { expect, test } from 'bun:test'
import { carriesTenant, rewriteReference, writtenStructure } from '../src/project/references'

const read = (...sql: string[]) => writtenStructure(sql.map((text, index) => ({ file: `${index + 1}.sql`, sql: text }))).references
const short = (...sql: string[]) => read(...sql).map(({ name, columns, target, keys, after, line }) => [name, columns.join(), `${target}(${keys.join()})`, after, line])
const PEOPLE = 'create table n_people (id uuid primary key, tenant_id uuid not null);'

test('every way of writing a foreign key is read, with the name PostgreSQL gives it', () => {
  expect(short(`create table if not exists "n_notes" (
    id uuid primary key, -- references n_nothing (id), a comment; with everything
    title text default 'x, y references n_nothing (id)' check (title <> ';'),
    author_id uuid not null references public.n_people (id) on delete cascade,
    "Reader" uuid constraint reads references n_people on delete set null,
    price numeric(10, 2),
    foreign key (tenant_id, price) references n_prices (tenant_id, id) on update no action,
    constraint both foreign key (a, b) references n_pairs
  );
  alter table only n_notes add column editor_id uuid references n_people (id), add constraint edits foreign key (editor_id) references n_people (id) not valid;`)).toEqual([
    ['n_notes_author_id_fkey', 'author_id', 'n_people(id)', 'on delete cascade', 4],
    ['reads', 'Reader', 'n_people()', 'on delete set null', 5],
    ['n_notes_tenant_id_price_fkey', 'tenant_id,price', 'n_prices(tenant_id,id)', 'on update no action', 7],
    ['both', 'a,b', 'n_pairs()', '', 8],
    ['n_notes_editor_id_fkey', 'editor_id', 'n_people(id)', '', 10],
    ['edits', 'editor_id', 'n_people(id)', 'not valid', 10],
  ])
})

test('what a later migration took out, renamed or wrote again is what counts', () => {
  const first = 'create table n_a (id uuid, b_id uuid references n_b (id), c_id uuid references n_c (id));'
  expect(short(first, 'alter table n_a drop constraint n_a_b_id_fkey, add constraint n_a_b_id_fkey foreign key (tenant_id, b_id) references n_b (tenant_id, id);').map(([name, columns]) => [name, columns])).toEqual([['n_a_c_id_fkey', 'c_id'], ['n_a_b_id_fkey', 'tenant_id,b_id']])
  expect(short(first, 'alter table n_a drop column b_id; drop table if exists n_c cascade;')).toEqual([])
  expect(read(first, 'alter table n_a rename column b_id to d_id; alter table n_b rename to n_d; alter table n_a rename constraint n_a_b_id_fkey to renamed; alter table n_a rename to n_z;').map(({ table, name, columns, target }) => [table, name, columns.join(), target])[0]).toEqual(['n_z', 'renamed', 'd_id', 'n_d'])
  // What a function or a `do` block writes is text here.
  expect(short("do $$ begin execute 'alter table n_a add foreign key (x) references n_b (id)'; end $$;")).toEqual([])
})

test('a reference carries the tenant only when the tenant points to the tenant', () => {
  const of = (columns: string, keys: string) => carriesTenant(read(`create table n_a (foreign key (${columns}) references n_b (${keys}));`)[0]!)
  expect([of('tenant_id, x', 'tenant_id, id'), of('x, tenant_id', 'id, tenant_id'), of('x', 'id'), of('tenant_id, x', 'id, tenant_id')]).toEqual([true, true, false, false])
})

test('it is written again where it was, and comments stay where they were', () => {
  const rewrite = (files: string[], table: string, name: string, ran: string[] = []) => {
    const changed = rewriteReference(files.map((sql, index) => ({ file: `${index + 1}.sql`, sql })), { table, name }, (file) => !ran.includes(file))
    return changed && Object.fromEntries(changed)
  }
  const notes = `create table n_notes (
  id uuid primary key,
  parent_id uuid constraint above references n_notes on delete set null, -- the note above, if any
  person_id uuid not null references n_people (id) on delete cascade -- who; wrote it
);`
  expect(rewrite([PEOPLE, notes], 'n_notes', 'n_notes_person_id_fkey')).toEqual({
    '1.sql': 'create table n_people (id uuid primary key, tenant_id uuid not null,\n  unique (tenant_id, id));',
    '2.sql': notes.replace(' references n_people (id) on delete cascade --', ',\n  foreign key (tenant_id, person_id) references n_people (tenant_id, id) on delete cascade --'),
  })
  const above = rewrite([PEOPLE, notes], 'n_notes', 'above')!['2.sql']!
  expect(above).toContain('parent_id uuid, -- the note above, if any')
  expect(above).toContain('constraint above foreign key (tenant_id, parent_id) references n_notes (tenant_id, id) on delete set null (parent_id)')
  expect(above).toContain('unique (tenant_id, id)')
  // The other table is there already: the key goes in before the reference. One that has the key takes none.
  expect(rewrite([PEOPLE, `-- Notes.\n${notes}`], 'n_notes', 'n_notes_person_id_fkey', ['1.sql'])!['2.sql']).toStartWith('-- Notes.\nalter table n_people add unique (tenant_id, id);\n\ncreate table n_notes (')
  for (const key of ['alter table n_people add constraint k unique (id, tenant_id);', 'create unique index k on n_people (tenant_id, id);']) expect(Object.keys(rewrite([PEOPLE + key, notes], 'n_notes', 'n_notes_person_id_fkey')!)).toEqual(['2.sql'])
  expect(Object.keys(rewrite([`${PEOPLE}create unique index k on n_people (tenant_id, id) where id is null;`, notes], 'n_notes', 'n_notes_person_id_fkey')!).sort()).toEqual(['1.sql', '2.sql'])
  expect(rewrite([PEOPLE, 'create table n_a (id uuid);', 'alter table n_a add column p uuid references n_people (id) not null, add q int;'], 'n_a', 'n_a_p_fkey', ['1.sql', '2.sql'])!['3.sql']).toBe(
    'alter table n_people add unique (tenant_id, id);\n\nalter table n_a add column p uuid not null, add foreign key (tenant_id, p) references n_people (tenant_id, id), add q int;')
})

test('what ran is not touched, and neither is a new reference over rows that are there', () => {
  const add = 'alter table n_a add constraint k foreign key (p) references n_people (id);'
  const files = [PEOPLE, 'create table n_a (id uuid, p uuid);', add].map((sql, index) => ({ file: `${index + 1}.sql`, sql }))
  const rewrite = (...ran: string[]) => rewriteReference(files, { table: 'n_a', name: 'k' }, (file) => !ran.includes(file))
  expect(rewrite('1.sql', '2.sql', '3.sql')).toBeNull()
  expect(rewrite('1.sql', '2.sql')).toBeNull()
  expect(rewrite('1.sql')!.get('3.sql')).toBe(`alter table n_people add unique (tenant_id, id);\n\n${add.replace('(p) references n_people (id)', '(tenant_id, p) references n_people (tenant_id, id)')}`)
})
