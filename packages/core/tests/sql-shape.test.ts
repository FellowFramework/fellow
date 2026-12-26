import { expect, test } from 'bun:test'
import { columnsQuery, isSingleStatement, mainStatement, sqlWords, tablesIn } from '../src/project/sql-shape'

const words = (sql: string) => sqlWords(sql).map((word) => word.text)
const main = (sql: string) => mainStatement(sqlWords(sql))?.text
const compact = (sql: string | null) => sql?.replace(/\s+/g, ' ').trim() ?? null

test('words leave out strings, comments and dollar quotes, and keep quoted names', () => {
  expect(words(`select 'from a' , "From" -- from b\n from c /* from d /* from e */ from f */ where x = E'it\\'s from g' and y = $$ from h $$ and z = $tag$ from i $tag$`)).toEqual(['select', '"From"', 'from', 'c', 'where', 'x', 'e', 'and', 'y', 'and', 'z'])
  // A value is not a dollar quote, and a doubled quote does not end a string.
  expect(words(`select $1 from t where a = 'it''s' and b = $2`)).toEqual(['select', 'from', 't', 'where', 'a', 'and', 'b'])
})

test('the main statement is found after a with list, and a command has none', () => {
  expect(main('select 1')).toBe('select')
  expect(main('with a as (select 1), b as materialized (delete from t returning id) update t set x = 1')).toBe('update')
  expect(main('(select 1) union (select 2)')).toBe('select')
  expect(main('set constraints all immediate')).toBeUndefined()
  expect(main('lock table t')).toBeUndefined()
  expect(main('')).toBeUndefined()
})

test('a second statement in the same text is noticed', () => {
  const single = (sql: string) => isSingleStatement(sqlWords(sql))
  expect(single('select 1')).toBe(true)
  expect(single(`select ';' as a; -- the end; really`)).toBe(true)
  expect(single('select 1; delete from t')).toBe(false)
})

test('the columns of a query are asked for without rows, locks or writes', () => {
  expect(compact(columnsQuery('select id from t order by id;'))).toBe('select * from (select id from t order by id ) as fellow_rows limit 0')
  expect(compact(columnsQuery('select id from t for no key update of t skip locked'))).toBe('select * from (select id from t ) as fellow_rows limit 0')
  expect(compact(columnsQuery(`insert into notes (title) values ($1) on conflict (id) do update set title = excluded.title returning id, title`))).toBe('select id, title from notes limit 0')
  expect(compact(columnsQuery('update notes n set title = $1 from authors a where n.id = $2 returning n.id, a.name'))).toBe('select n.id, a.name from notes n , authors a limit 0')
  expect(compact(columnsQuery('delete from notes using authors where notes.author = authors.id returning notes.id'))).toBe('select notes.id from notes , authors limit 0')
  expect(compact(columnsQuery('with old as (select id from notes) update notes set title = $1 from old where notes.id = old.id returning old.id'))).toBe('with old as (select id from notes) select old.id from notes , old limit 0')
  // The row before and after the write.
  expect(compact(columnsQuery('update only notes n set title = $1 returning old.title as was, new.*, n.old, id'))).toBe('select (fellow_row."fellow old").title as was, (fellow_row."fellow new").*, n.old, id from only notes n cross join (select one as "fellow old", one as "fellow new" from notes as one limit 0) as fellow_row limit 0')
  expect(compact(columnsQuery('update notes set title = old.title from authors as old where notes.author = old.id returning old.id, new.title'))).toContain('select old.id, (fellow_row."fellow new").title from notes , authors as old cross join')
  // `is distinct from` is an operator, not a clause.
  expect(compact(columnsQuery('update notes set seen = $1 is distinct from title where id = $2 returning seen'))).toBe('select seen from notes limit 0')
  // Without `returning` there are no columns to ask for.
  expect(columnsQuery('update notes set title = $1')).toBeNull()
  expect(columnsQuery('set constraints all immediate')).toBeNull()
})

test('the tables of a statement are read or written', () => {
  const known = new Set(['notes', 'authors', 'tags'])
  const actions = (sql: string) => Object.fromEntries(tablesIn(sql, known).map(({ table, action }) => [table, action]))
  expect(actions('select * from notes n join authors a on a.id = n.author')).toEqual({ notes: 'read', authors: 'read' })
  expect(actions('insert into notes select * from authors')).toEqual({ notes: 'write', authors: 'read' })
  expect(actions('delete from only public.notes using tags')).toEqual({ notes: 'write', tags: 'read' })
  expect(actions('update "notes" set title = (select name from authors)')).toEqual({ notes: 'write', authors: 'read' })
  expect(actions('select * from notes for update')).toEqual({ notes: 'read' })
  expect(actions(`select 'notes' -- authors`)).toEqual({})
})
