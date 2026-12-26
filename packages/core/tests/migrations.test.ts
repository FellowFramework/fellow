import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeDb, getPool } from '../src'
import { loadProject, migrate, migrationStatus } from '../src/project'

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
})
