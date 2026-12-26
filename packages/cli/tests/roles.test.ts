import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { recordApproval, restoreDigest } from '../src/agent/approvals'

const bin = join(import.meta.dir, '../src/bin.ts')
const root = join(import.meta.dir, `.tmp-roles-${process.pid}`)
/** A database of its own, and the role that owns it. The application enters with the role of DATABASE_URL. */
const owner = process.env.FELLOW_TEST_OWNER_DATABASE_URL
const application = () => {
  const url = new URL(process.env.DATABASE_URL!)
  url.pathname = new URL(owner!).pathname
  return url.href
}

const TABLE = (name: string) => `create table ${name} (id bigserial primary key, tenant_id uuid not null, title text not null);
alter table ${name} enable row level security;
alter table ${name} force row level security;
create policy tenant_isolation on ${name} using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`
const write = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
}
async function fellow(args: string[], env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([process.execPath, '--no-env-file', bin, ...args, '--json', '--cwd', root], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, FELLOW_NO_LOG: '1', FELLOW_SECRET: 'a-secret-for-tests-only-0123456789', DATABASE_URL: application(), FELLOW_MIGRATE_DATABASE_URL: owner, DATABASE_DIRECT_URL: undefined, ...env },
  })
  const { data, diagnostics } = JSON.parse(await new Response(child.stdout).text()) as { data: { applied?: { file: string }[]; checks?: { name: string; status: string; message: string; suggestion?: string }[] }; diagnostics: Diagnostic[] }
  return { exitCode: await child.exited, data, diagnostics }
}
const ownership = async (env?: Record<string, string | undefined>) => (await fellow(['doctor'], env)).data.checks!.find(({ name }) => name === 'owner of the tables')

describe.skipIf(!owner || !process.env.DATABASE_URL)('two roles', () => {
  let asOwner: SQL
  let asApplication: SQL
  const refused = (statement: string) => asApplication.unsafe(statement).then(() => 'done', (cause: { errno?: string }) => cause.errno)
  const DENIED = '42501'
  const tables = async () => ((await asOwner`select count(*)::int as n from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace`) as { n: number }[])[0]!.n

  beforeAll(async () => {
    asOwner = new SQL({ url: owner, max: 1 })
    asApplication = new SQL({ url: application(), max: 1 })
    // The owner of the database may do this, and the role of the application may not.
    await asOwner.unsafe('drop schema if exists fwroles_reports cascade; drop schema public cascade; create schema public; grant usage on schema public to public').simple()
    write({
      'package.json': '{ "name": "fwroles-app", "private": true, "type": "module" }',
      'app.ts': "import { defineApp } from '@fellowframework/core'\nexport default defineApp({})\n",
      'modules/fwroles/module.ts': "import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'fwroles', version: '0.1.0', name: 'Roles fixture', fellow: '*', dependencies: {}, permissions: {} })\n",
      'modules/fwroles/migrations/0001_create.sql': TABLE('fwroles_notes'),
    })
  })
  afterAll(async () => {
    await asOwner.close()
    await asApplication.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('a database with nothing in it yet: the doctor says what to run, and does not stop who is about to run it', async () => {
    const { data } = await fellow(['doctor'])
    const about = Object.fromEntries(data.checks!.filter(({ name }) => ['database', 'tenant isolation', 'migrations', 'modules', 'row-level security'].includes(name)).map(({ name, status, suggestion }) => [name, { status, suggestion }]))
    expect(about).toMatchObject({ database: { status: 'ok' }, 'tenant isolation': { status: 'ok' }, migrations: { status: 'warn', suggestion: 'Run `fellow migrate`.' }, modules: { status: 'warn', suggestion: 'Run `fellow migrate`.' }, 'row-level security': { status: 'ok' } })
    // The project of this file has nothing installed, and that is all that fails.
    expect(data.checks!.filter(({ status, suggestion }) => status === 'fail' && !/^Run `(?:bun install|fellow check)`/.test(suggestion ?? ''))).toEqual([])
  })

  test('nothing creates a table before the migrations, and nothing runs when the two lead to different databases', async () => {
    expect((await fellow(['migrate:status'])).exitCode).toBe(0)
    await fellow(['doctor'])
    expect((await fellow(['migrate', '--dry-run'])).exitCode).toBe(0)
    expect(await tables()).toBe(0)
    const { exitCode, diagnostics } = await fellow(['migrate'], { DATABASE_URL: process.env.DATABASE_URL })
    expect([exitCode, diagnostics[0]!.message]).toEqual([1, 'FELLOW_MIGRATE_DATABASE_URL leads to another database than DATABASE_URL. Nothing was changed.'])
    expect(await tables()).toBe(0)
  })

  test('the application reads and writes rows, and cannot change what protects them', async () => {
    const { data, diagnostics } = await fellow(['migrate'])
    expect([diagnostics, data?.applied?.at(-1)?.file]).toEqual([[], 'modules/fwroles/migrations/0001_create.sql'])
    const found = (await asApplication`
      select relname as name, pg_get_userbyid(relowner) as owner, has_table_privilege(oid, 'select') and has_table_privilege(oid, 'insert') and has_table_privilege(oid, 'update') and has_table_privilege(oid, 'delete') as writes
      from pg_class where relkind in ('r', 'p') and relnamespace = 'public'::regnamespace`) as { name: string; owner: string; writes: boolean }[]
    expect(found.length).toBeGreaterThan(15)
    expect(new Set(found.map((table) => table.owner))).toEqual(new Set([new URL(owner!).username]))
    // It knows what ran, and cannot say that something did. To the audit trail it only adds.
    expect(found.filter(({ writes }) => !writes).map(({ name }) => name).sort()).toEqual(['fellow_audit_log', 'fellow_migrations'])
    expect(await refused(`insert into fellow_migrations (module, name, checksum) values ('fwroles', '0009_never', 'x')`)).toBe(DENIED)
    const tenant = crypto.randomUUID()
    await asApplication.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenant}, true)`
      await tx`insert into fwroles_notes (tenant_id, title) values (${tenant}, 'First')`
      expect((await tx`select title from fwroles_notes`)[0]).toEqual({ title: 'First' })
    })
    expect(await asApplication`select title from fwroles_notes`).toHaveLength(0)
    for (const statement of [
      'alter table fwroles_notes disable row level security',
      'alter table fwroles_notes no force row level security',
      'drop policy tenant_isolation on fwroles_notes',
      'alter table fellow_audit_log disable trigger fellow_audit_log_immutable',
      'create or replace function fellow_audit_immutable() returns trigger language plpgsql as $$ begin return old; end $$',
      'drop table fwroles_notes',
      'truncate fwroles_notes',
      'create table fwroles_mine (id int)',
      'create schema fwroles_mine',
      'delete from fellow_audit_log',
      'update fellow_audit_log set actor = null',
      'truncate fellow_audit_log',
    ]) expect([statement, await refused(statement)]).toEqual([statement, DENIED])
    expect(await ownership()).toMatchObject({ status: 'ok' })
  })

  test('a table of a later migration is open too, unless the migration closes it', async () => {
    write({ 'modules/fwroles/migrations/0002_more.sql': `${TABLE('fwroles_tags')}${TABLE('fwroles_keys')}revoke all on fwroles_keys from "${new URL(application()).username}";\n` })
    expect((await fellow(['migrate'])).exitCode).toBe(0)
    expect(await refused('select 1 from fwroles_tags')).toBe('done')
    expect(await refused('select 1 from fwroles_keys')).toBe(DENIED)
    expect(await ownership()).toMatchObject({ status: 'ok', message: expect.stringContaining('Closed to it: fwroles_keys.') })
    // Nothing to do opens nothing, and closes what a restore opened.
    await asOwner.unsafe(`grant insert on fellow_migrations to "${new URL(application()).username}"`)
    expect(await fellow(['migrate'])).toMatchObject({ exitCode: 0, data: { applied: [] } })
    expect(await refused('select 1 from fwroles_keys')).toBe(DENIED)
    expect(await refused(`insert into fellow_migrations (module, name, checksum) values ('fwroles', '0009_never', 'x')`)).toBe(DENIED)
  })

  test('so is one in a schema of its own, and one that nobody ever decided about', async () => {
    write({ 'modules/fwroles/migrations/0003_reports.sql': 'create schema fwroles_reports;\n-- fellow:global monthly\ncreate table fwroles_reports.monthly (month date primary key, total int not null);\n' })
    // As in a copy of a database with one role: PostgreSQL has nothing written about who reads it.
    const role = `"${new URL(application()).username}"`
    await asOwner.unsafe(`alter default privileges revoke select, insert, update, delete, maintain on tables from ${role}; create table fwroles_found (id bigserial primary key)`).simple()
    expect(await refused('select 1 from fwroles_found')).toBe(DENIED)
    expect(await ownership()).toMatchObject({ status: 'warn', message: expect.stringContaining('cannot read fwroles_found') })
    expect((await fellow(['migrate'])).exitCode).toBe(0)
    expect(await refused('insert into fwroles_found default values')).toBe('done')
    expect(await refused("insert into fwroles_reports.monthly values ('2026-01-01', 1)")).toBe('done')
    expect(await refused('select 1 from fwroles_keys')).toBe(DENIED)
    expect(await ownership()).toMatchObject({ status: 'ok' })
  })

  test('the audit trail loses only what the owner said that is not kept, from its beginning', async () => {
    const tenant = crypto.randomUUID()
    const inTenant = <T>(work: (tx: SQL) => Promise<T>) => asApplication.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${tenant}, true)`
      return work(tx as unknown as SQL)
    })
    const prune = (days: number) => inTenant((tx) => tx`select fellow_audit_prune(${days})::int as rows`).then(([row]) => (row as { rows: number }).rows, (cause: Error) => cause.message)
    const left = () => inTenant(async (tx) => ((await tx`select action from fellow_audit_log order by id`) as { action: string }[]).map(({ action }) => action))
    for (const [action, days] of [['old', 40], ['recent', 20], ['new', 0]] as const) {
      await inTenant((tx) => tx`insert into fellow_audit_log (tenant_id, action, outcome, prev_hash, hash, created_at) values (${tenant}, ${action}, 'success', 'x', 'x', now() - make_interval(days => ${days}))`)
    }
    expect(await prune(0)).toBe('The audit trail is kept')
    await fellow(['migrate'], { FELLOW_AUDIT_RETENTION_DAYS: '30' })
    expect(await prune(10)).toBe('The audit trail is kept for 30 days')
    expect(await left()).toEqual(['old', 'recent', 'new'])
    expect(await prune(30)).toBe(1)
    expect(await left()).toEqual(['recent', 'new'])
    // A table of the application with the same name is not the one it reads.
    const ownTable = await inTenant(async (tx) => {
      await tx`create temp table fellow_audit_log (id bigint, created_at timestamptz)`
      return tx`select fellow_audit_prune(30)::int as rows`
    })
    expect(ownTable).toEqual([{ rows: 0 }] as never)
    // Who asks for less than the owner keeps is told, and the rest of the retention goes on.
    write({ 'prune.ts': `import { FellowError, applyRetention, closeDb, pruneAudit, runAsTenant } from '@fellowframework/core'\nconst said = await runAsTenant('${tenant}', () => pruneAudit(1)).catch((cause) => cause instanceof FellowError && cause.code)\nawait applyRetention([], { auditDays: 1 })\nconsole.log(said)\nawait closeDb()\n` })
    const asked = Bun.spawnSync([process.execPath, '--no-env-file', join(root, 'prune.ts')], { env: { ...process.env, DATABASE_URL: application(), FELLOW_NO_LOG: '1' } })
    expect([asked.stdout.toString().trim(), asked.stderr.toString()]).toEqual(['audit.kept', ''])
  })

  test('a restore opens nothing that a migration closed, and opens a copy of one role', async () => {
    const role = `"${new URL(application()).username}"`
    /** `pg_restore` of a copy with these tables, which PostgreSQL gives as they were: `open` came with its access. */
    const restore = async (listing: string, open: boolean) => {
      write({
        'copy.dump': `14; 1259 11 TABLE public fwroles_tags x\n15; 1259 12 TABLE public fwroles_keys x\n16; 0 11 TABLE DATA public fwroles_tags x\n${listing}`,
        'bin/pg_restore': `#!${process.execPath}
import { SQL } from 'bun'
const args = process.argv.slice(2)
if (args[0] === '--list') process.exit(console.log(await Bun.file(args[1]).text()))
const url = new URL(args[args.indexOf('--dbname') + 1])
url.password = encodeURIComponent(process.env.PGPASSWORD)
const sql = new SQL({ url: url.href, max: 1 })
await sql.unsafe(\`drop table fwroles_tags, fwroles_keys; create table fwroles_tags (id int); create table fwroles_keys (id int)${open ? `; grant select on fwroles_tags to ${role.replaceAll('"', '\\"')}` : ''}\`).simple()
await sql.close()
`,
      })
      chmodSync(join(root, 'bin/pg_restore'), 0o755)
      recordApproval(root, { action: 'backup.restore', target: 'copy.dump', digest: restoreDigest(root, 'copy.dump', application())!, approvedBy: 'a test', approvedAt: new Date().toISOString() })
      const { exitCode, diagnostics } = await fellow(['restore', 'copy.dump'], { PATH: `${join(root, 'bin')}:${process.env.PATH}` })
      expect([diagnostics, exitCode]).toEqual([[], 0])
    }
    const reads = async () => [await refused('select 1 from fwroles_tags'), await refused('select 1 from fwroles_keys')]
    await restore('17; 826 13 DEFAULT ACL - DEFAULT PRIVILEGES FOR TABLES owner', true)
    expect(await reads()).toEqual(['done', DENIED])
    await fellow(['migrate'])
    expect(await reads()).toEqual(['done', DENIED])
    await restore('', false)
    expect(await reads()).toEqual(['done', 'done'])
    // And what comes next is born open again.
    await asOwner.unsafe('create table fwroles_next (id int)')
    expect(await refused('insert into fwroles_next values (1)')).toBe('done')
  })

  test('an owner that may not create, and an application that may, are told with what to run', async () => {
    const [name, role] = [new URL(owner!).pathname.slice(1), new URL(application()).username]
    await asOwner.unsafe(`grant create on database ${name} to ${role}`)
    expect(await ownership()).toMatchObject({ status: 'warn', message: expect.stringContaining(`can create in the database ${name}`), suggestion: expect.stringContaining(`revoke create on database ${name} from "${role}", public;`) })
    await asOwner.unsafe(`revoke create on database ${name} from ${role}`)
    // The other way round: the role that migrates is not the one the database belongs to.
    const { exitCode, diagnostics } = await fellow(['migrate'], { DATABASE_URL: owner, FELLOW_MIGRATE_DATABASE_URL: application() })
    expect([exitCode, diagnostics[0]!.message]).toEqual([1, expect.stringContaining(`cannot create tables in the schema "public". Nothing was changed. As a superuser, in this database: alter database ${name} owner to ${role};`)])
  })

  test('the doctor says when the application owns its tables', async () => {
    expect(await ownership({ DATABASE_URL: owner, FELLOW_MIGRATE_DATABASE_URL: undefined })).toMatchObject({ status: 'warn', message: expect.stringMatching(/owns \d+ table\(s\)/) })
  })
})
