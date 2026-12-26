import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeDb, getPool } from '../src'
import { checkSystem, loadProject, migrate, migrationStatus } from '../src/project'
import { migrationChecksum, statementsChecksum } from '../src/project/sql-analysis'

describe.skipIf(!process.env.DATABASE_URL)('a migration that ran', () => {
  let root: string
  const FILE = 'modules/fwmig/migrations/0001_create.sql'
  const SQL = '-- The kinds of notes.\n-- fellow:global fwmig_kinds\ncreate table fwmig_kinds (code text primary key);\ninsert into fwmig_kinds values (upper(\'a\'));\n'
  const ANSWER = '-- fellow:allow FW-MIG-003 the list has no owner\n'
  const clean = () => getPool().unsafe(`drop table if exists fwmig_kinds; delete from fellow_migrations where module = 'fwmig'; delete from fellow_modules where id = 'fwmig'`).simple()
  const write = (text: string) => writeFileSync(join(root, FILE), text)
  const state = async () => (await migrationStatus(await loadProject(root))).find(({ module }) => module === 'fwmig')!.status
  // The database may have the migrations of another application, and only its own project knows what they do.
  const unknown = async () => ((await getPool()`select count(*)::int as n from fellow_migrations where module in ('fellow', 'fwmig') and to_jsonb(fellow_migrations) ->> 'statements' is null`) as { n: number }[])[0]!.n

  beforeAll(async () => {
    root = mkdtempSync(join(import.meta.dir, '.tmp-migrations-'))
    mkdirSync(join(root, 'modules/fwmig/migrations'), { recursive: true })
    writeFileSync(join(root, 'package.json'), '{ "name": "fwmig-app", "private": true, "type": "module" }')
    writeFileSync(join(root, 'modules/fwmig/module.ts'), `export default { id: 'fwmig', version: '0.1.0', name: 'Migrations fixture', fellow: '*', dependencies: {}, permissions: {} }\n`)
    write(SQL)
    const project = await loadProject(root)
    await migrate({ ...project, modules: [] })
    await clean()
    await migrate(project)
  })
  afterAll(async () => {
    await clean()
    rmSync(root, { recursive: true, force: true })
    await closeDb()
  })

  test('in a database that another version migrated, an answer written since changes nothing', async () => {
    // Before 1.0.0-beta.8 the table did not have the column.
    await getPool().unsafe('alter table fellow_migrations drop column statements')
    write(ANSWER + SQL)
    expect(await state()).toBe('applied')
    expect(await unknown()).toBeGreaterThan(10)
    await migrate(await loadProject(root), { dryRun: true })
    expect(await unknown()).toBeGreaterThan(10)

    const { applied } = await migrate(await loadProject(root))
    expect(applied).toEqual([])
    expect(await unknown()).toBe(0)
    // From here on any comment can change, and the file can go back to what it was.
    for (const text of [SQL, SQL.replace('The kinds', 'All the kinds'), `${SQL.replace('kinds of notes.', 'kinds. fellow:allow FW-MIG-003 the list has no owner')}\n/* the end */`]) {
      write(text)
      expect(await state()).toBe('applied')
    }
  })

  test('a change in what it does is refused, and nothing runs', async () => {
    write(ANSWER + SQL.replace('upper', 'lower'))
    expect(await state()).toBe('changed')
    await expect(migrate(await loadProject(root))).rejects.toMatchObject({ code: 'migrations.changed', details: { files: [FILE] } })
    write(SQL)
    expect(readFileSync(join(root, FILE), 'utf8')).toBe(SQL)
    expect(await state()).toBe('applied')
  })

  test('one that finds its table in use lets the others pass, and runs when the table is free', async () => {
    const file = 'modules/fwmig/migrations/0003_wait.sql'
    writeFileSync(join(root, file), 'alter table fwmig_kinds add column note text;\n')
    const other = await getPool().reserve()
    const waiting = async () => ((await getPool()`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like 'alter table fwmig_kinds%'`) as { n: number }[])[0]!.n
    try {
      await other`begin`
      await other`select * from fwmig_kinds`
      const running = migrate(await loadProject(root))
      while ((await waiting()) === 0) await Bun.sleep(50)
      // It gives up its place in the queue, and a query that came after it is answered.
      const started = performance.now()
      expect(await getPool()`select count(*)::int as n from fwmig_kinds`).toEqual([{ n: 1 }] as never)
      expect(performance.now() - started).toBeLessThan(6500)
      await other`rollback`
      expect((await running).applied.map((item) => item.file)).toEqual([file])
    } finally {
      await other`rollback`.catch(() => {})
      other.release()
      rmSync(join(root, file))
      await getPool().unsafe(`delete from fellow_migrations where module = 'fwmig' and name = '0003_wait'; alter table fwmig_kinds drop column if exists note`).simple()
    }
  }, 30_000)

  const LATER = 'modules/fwmig/migrations/0002_more.sql'
  const later = (text: string) => writeFileSync(join(root, LATER), text)
  const stateOfLater = async () => (await migrationStatus(await loadProject(root))).find(({ file }) => file === LATER)!.status
  const recorded = async () => ((await getPool()`select count(*)::int as n from fellow_migrations where module = 'fwmig' and name = '0002_more'`) as { n: number }[])[0]!.n

  test('a file that nobody wrote yet is not recorded, so it can still be written', async () => {
    const COMMENTS = '-- Migration: more (fwmig)\n/* to do; /* and more */ */\r\n;\n'
    for (const [text, state] of [
      [COMMENTS, 'empty'],
      ['-- a file of another time\r-- with other ends of line\r', 'empty'],
      // A comment that asks for a vacuum is something to do, once.
      ['-- fellow:vacuum fwmig_kinds\n', 'pending'],
      // PostgreSQL refuses a comment that is left open, and reads what comes after a carriage return.
      ["/* insert into fwmig_kinds values ('b');\n", 'pending'],
      ["-- more\rinsert into fwmig_kinds values ('b');\r", 'pending'],
    ] as const) {
      later(text)
      expect([text, await stateOfLater()]).toEqual([text, state])
    }
    later(COMMENTS)
    expect(await migrate(await loadProject(root), { dryRun: true })).toMatchObject({ planned: [], empty: [LATER] })
    expect(await migrate(await loadProject(root))).toMatchObject({ applied: [], empty: [LATER] })
    expect(await recorded()).toBe(0)

    later(`${COMMENTS}insert into fwmig_kinds values ('b');\n`)
    expect(await migrate(await loadProject(root))).toMatchObject({ applied: [{ file: LATER }], empty: [] })
    expect(await getPool()`select code from fwmig_kinds order by 1`).toEqual([{ code: 'A' }, { code: 'b' }])
    // It ran: from here on it is one like the others, and taking the statement out is a change.
    later(COMMENTS)
    expect([await recorded(), await stateOfLater()]).toEqual([1, 'changed'])
  })

  test('one that an earlier version recorded with only comments stays as it was, or is deleted', async () => {
    const comment = '-- Migration: more (fwmig)\n'
    await getPool()`delete from fellow_migrations where module = 'fwmig' and name = '0002_more'`
    await getPool()`insert into fellow_migrations (module, name, checksum, statements) values ('fwmig', '0002_more', ${migrationChecksum(comment)}, ${statementsChecksum(comment)})`
    later(comment)
    expect(await stateOfLater()).toBe('applied')
    // What is recorded never runs again, whatever was recorded.
    later(`${comment}insert into fwmig_kinds values ('c');\n`)
    expect(await stateOfLater()).toBe('changed')
    await expect(migrate(await loadProject(root))).rejects.toMatchObject({ code: 'migrations.changed' })
    rmSync(join(root, LATER))
    const notCompared = async () => (await checkSystem(await loadProject(root), null, 'no code')).notVerified.map(({ reason }) => reason)
    expect(await notCompared()).toEqual(['no code'])
    // One that made something is missed.
    await getPool()`update fellow_migrations set statements = 'another' where module = 'fwmig' and name = '0002_more'`
    expect(await notCompared()).toEqual(['no code', 'the database has 1 migration(s) this code does not have (fwmig/0002_more)'])
  })
})
