import { AUDIT_OLDER_THAN } from '../audit'
import { CORE_MIGRATIONS } from '../core-migrations'
import { assertPostgresql, getPool, withDatabase } from '../db'
import { recordInstalled } from '../lifecycle'
import { log } from '../logger'
import { retentionOptionsFromEnv } from '../retention'
import { analyzeMigration, hasNoStatement, isSameMigration, migrationChecksum, statementsChecksum } from './sql-analysis'
import { FellowError } from '../errors'
import { sortModules, type DiscoveredMigration, type Project } from './discovery'

export interface MigrationState {
  module: string
  name: string
  file: string
  /** `empty`: it has only comments. There is nothing to run, and it is not recorded, or nobody could write it afterwards. */
  status: 'applied' | 'pending' | 'changed' | 'empty'
  destructive: boolean
}

type Tx = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>
  unsafe(sql: string, values?: unknown[]): Promise<unknown>
}

async function ensureTable(): Promise<void> {
  // `create table if not exists` needs CREATE on the schema even when the table is there: a role with data privileges
  // only (the application's, when another role runs the migrations) must still be able to read the state.
  const [found] = (await getPool()`select to_regclass('fellow_migrations') is not null as ok`) as { ok: boolean }[]
  if (found?.ok) return
  await getPool()`
    create table if not exists fellow_migrations (
      module text not null,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now(),
      statements text,
      primary key (module, name)
    )`
}

/**
 * What the migrations that ran do, for the versions before 1.0.0-beta.8 kept only the digest of the file. From then on a
 * comment can change in any of them.
 */
async function recordStatements(project: Project): Promise<void> {
  const [found] = (await getPool()`select exists (select 1 from pg_attribute where attrelid = 'fellow_migrations'::regclass and attname = 'statements' and not attisdropped) as ok`) as { ok: boolean }[]
  if (!found?.ok) await getPool()`alter table fellow_migrations add column if not exists statements text`
  const without = (await getPool()`select module, name from fellow_migrations where statements is null`) as { module: string; name: string }[]
  if (without.length === 0) return
  const names = new Set(without.map((row) => `${row.module}/${row.name}`))
  const known = orderedMigrations(project).filter((migration) => names.has(`${migration.module}/${migration.name}`)).map((migration) => ({ module: migration.module, name: migration.name, statements: statementsChecksum(migration.sql) }))
  await getPool()`
    update fellow_migrations as ran set statements = file.statements
    from jsonb_to_recordset(${JSON.stringify(known)}::text::jsonb) as file(module text, name text, statements text)
    where ran.module = file.module and ran.name = file.name and ran.statements is null`
}

/** Migrations in execution order: dependencies first, then by file name within each module. */
export function orderedMigrations(project: Project): DiscoveredMigration[] {
  const core: DiscoveredMigration[] = CORE_MIGRATIONS.map((migration) => ({
    module: 'fellow',
    name: migration.name,
    file: `@fellowframework/core/${migration.name}.sql`,
    sql: migration.sql,
    checksum: migrationChecksum(migration.sql),
    analysis: analyzeMigration(migration.sql),
  }))
  return [...core, ...sortModules(project.modules).ordered.flatMap((module) =>
    [...module.migrations].sort((a, b) => a.name.localeCompare(b.name)),
  )]
}

/** `readOnly` creates nothing: in a database `fellow migrate` never touched, every migration is pending. */
export async function migrationStatus(project: Project, options: { readOnly?: boolean } = {}): Promise<MigrationState[]> {
  if (!options.readOnly) await ensureTable()
  const [found] = (await getPool()`select to_regclass('fellow_migrations') is not null as ok`) as { ok: boolean }[]
  // The column of the statements arrives with the first `fellow migrate` of 1.0.0-beta.8.
  const applied = (found?.ok ? await getPool()`select module, name, checksum, to_jsonb(ran) ->> 'statements' as statements from fellow_migrations as ran` : []) as {
    module: string
    name: string
    checksum: string
    statements: string | null
  }[]
  const index = new Map(applied.map((row) => [`${row.module}/${row.name}`, row]))
  return orderedMigrations(project).map((migration) => {
    const ran = index.get(`${migration.module}/${migration.name}`)
    return {
      module: migration.module,
      name: migration.name,
      file: migration.file,
      status: ran ? (isSameMigration(migration.sql, ran) ? 'applied' : 'changed') : hasNoStatement(migration.sql) ? 'empty' : 'pending',
      destructive: migration.analysis.destructive.length > 0,
    }
  })
}

export interface ModuleChange {
  module: string
  from: string | null
  to: string
  action: 'install' | 'upgrade' | 'unchanged'
}

export interface MigrateResult {
  applied: MigrationState[]
  /** What would run; filled on dry runs. */
  planned: MigrationState[]
  /** Module lifecycle changes (installed or upgraded versions). */
  modules: ModuleChange[]
  /** Tables vacuumed after the migrations (`-- fellow:vacuum <table>`). */
  vacuumed: string[]
  /** Files with only comments, left for when they have a statement. */
  empty: string[]
}

/**
 * Compares the modules of this release with the installed versions. Downgrades are refused;
 * modules with `updatePolicy: 'manual'` only upgrade when listed in `upgrade` (`fellow module:upgrade`).
 */
export async function planModuleChanges(project: Project, options: { upgrade?: string[] } = {}): Promise<ModuleChange[]> {
  const [exists] = (await getPool()`select to_regclass('fellow_modules') is not null as ok`) as { ok: boolean }[]
  const installed = new Map<string, string>()
  if (exists?.ok) for (const row of (await getPool()`select id, version from fellow_modules where status <> 'uninstalled'`) as { id: string; version: string }[]) installed.set(row.id, row.version)
  const changes: ModuleChange[] = []
  for (const module of sortModules(project.modules).ordered) {
    const manifest = module.manifest
    if (!manifest) continue
    const from = installed.get(manifest.id) ?? null
    if (from === null) {
      changes.push({ module: manifest.id, from, to: manifest.version, action: 'install' })
      continue
    }
    const order = Bun.semver.order(manifest.version, from)
    if (order === 0) {
      changes.push({ module: manifest.id, from, to: manifest.version, action: 'unchanged' })
      continue
    }
    if (order < 0) {
      throw new FellowError('module.downgrade', `Module "${manifest.id}" ${manifest.version} is older than the installed ${from}. Downgrades are not supported: deploy a newer version.`, { status: 409, details: { module: manifest.id, installed: from, release: manifest.version } })
    }
    if (manifest.updatePolicy === 'manual' && !options.upgrade?.includes(manifest.id)) {
      throw new FellowError('module.manual_upgrade', `Module "${manifest.id}" upgrades manually (${from} → ${manifest.version}). Run \`fellow module:upgrade ${manifest.id}\`.`, { status: 409, details: { module: manifest.id, installed: from, release: manifest.version } })
    }
    changes.push({ module: manifest.id, from, to: manifest.version, action: 'upgrade' })
  }
  return changes
}

interface MigrateOptions {
  dryRun?: boolean
  allowDestructive?: boolean
  upgrade?: string[]
}

/** Who answers at the end of the current connections: the same database has the same number in the same server. */
const whoAnswers = async () =>
  ((await getPool()`select current_user as role, extract(epoch from pg_postmaster_start_time()) || ' ' || oid as id from pg_database where datname = current_database()`) as { role: string; id: string }[])[0]!

/**
 * Runs as the role that owns the tables, when FELLOW_MIGRATE_DATABASE_URL says which one: then the running application
 * reads and writes rows, and cannot switch off a policy, a trigger or the history of the audit. `application` is the
 * role of DATABASE_URL, or `null` when it is the same.
 */
export async function asOwner<T>(fn: (application: string | null) => Promise<T>): Promise<T> {
  const url = process.env.FELLOW_MIGRATE_DATABASE_URL
  if (!url || url === process.env.DATABASE_URL) return fn(null)
  const application = await whoAnswers()
  return withDatabase(url, async () => {
    const owner = await whoAnswers()
    if (owner.id !== application.id) {
      throw new FellowError('migrations.other_database', 'FELLOW_MIGRATE_DATABASE_URL leads to another database than DATABASE_URL. Nothing was changed.', { status: 409 })
    }
    return fn(owner.role === application.role ? null : application.role)
  })
}

export interface TableAccess {
  /** How many tables there are, in every schema of the application. */
  tables: number
  /** Tables the role of the application owns: it can also change what protects them. */
  owned: string[]
  /** Tables it cannot read, and nobody decided so: the next `fellow migrate` opens them. */
  closed: string[]
  /** Tables it cannot read because a migration closed them. */
  kept: string[]
  /** Where it can create tables, functions or schemas, which would be its own: `schema public`, `database records`. */
  creates: string[]
}

/** Not the schemas of PostgreSQL, nor what extensions brought. */
const OURS = `nspname !~ '^pg_' and nspname <> 'information_schema'`
const notOfExtension = (catalog: string) => `not exists (select 1 from pg_depend where classid = '${catalog}'::regclass and objid = c.oid and deptype = 'e')`

/** What the role of DATABASE_URL can do with the tables of the application. */
export async function tableAccess(): Promise<TableAccess> {
  const tables = (await getPool().unsafe(`
    select case when n.oid = current_schema()::regnamespace then relname else nspname || '.' || relname end as name, pg_has_role(current_user, relowner, 'member') as owned,
      has_schema_privilege(n.oid, 'usage') and has_table_privilege(c.oid, 'select') as readable, relacl is not null and has_schema_privilege(n.oid, 'usage') as decided
    from pg_class c join pg_namespace n on n.oid = relnamespace
    where relkind in ('r', 'p') and not relispartition and ${OURS} and ${notOfExtension('pg_class')} order by n.oid <> current_schema()::regnamespace, 1`)) as { name: string; owned: boolean; readable: boolean; decided: boolean }[]
  const places = (await getPool().unsafe(`
    select format('schema %I', nspname) as name from pg_namespace c where ${OURS} and has_schema_privilege(oid, 'create') and not pg_has_role(current_user, nspowner, 'member') and ${notOfExtension('pg_namespace')}
    union all
    select format('database %I', datname) from pg_database where datname = current_database() and has_database_privilege(oid, 'create') and not pg_has_role(current_user, datdba, 'member') order by 1 desc`)) as { name: string }[]
  const names = (of: (table: (typeof tables)[number]) => boolean) => tables.filter(of).map(({ name }) => name)
  return {
    tables: tables.length,
    owned: names(({ owned }) => owned),
    closed: names(({ readable, decided }) => !readable && !decided),
    kept: names(({ readable, decided }) => !readable && decided),
    creates: places.map(({ name }) => name),
  }
}

/** The commands a query wrote, one by one: their names are quoted by the database. */
async function runWritten(tx: Tx, text: string, ...values: unknown[]): Promise<void> {
  for (const { command } of (await tx.unsafe(text, values)) as { command: string }[]) await tx.unsafe(command)
}

const ROWS = `'select, insert, update, delete, maintain'`
const NUMBERS = `'usage, select, update'`

/** `grant`: what the owner creates from now on is born open to the role, in any schema. `revoke`: it is born closed. */
const newOnes = (tx: Tx, role: string, verb: 'grant' | 'revoke') =>
  runWritten(tx, `
    select format('alter default privileges ${verb} %s on %s ${verb === 'grant' ? 'to' : 'from'} %I', what, on_what, $1::text) as command
    from (values (${ROWS}, 'tables'), (${NUMBERS}, 'sequences'), ('usage', 'schemas')) as open(what, on_what)`, role)

/** What there is and never had its access decided, as in a copy of a database with one role: PostgreSQL has nothing written about it. */
const UNDECIDED = `
  select case relkind when 'S' then 'sequence' else 'table' end as kind, format('%I.%I', nspname, relname) as name
  from pg_class c join pg_namespace n on n.oid = relnamespace
  where relacl is null and relkind in ('r', 'p', 'v', 'm', 'f', 'S') and ${OURS} and pg_has_role(current_user, relowner, 'usage') and ${notOfExtension('pg_class')}
  union all
  select 'schema', format('%I', nspname) from pg_namespace c where nspacl is null and ${OURS} and pg_has_role(current_user, nspowner, 'usage') and ${notOfExtension('pg_namespace')}`

/**
 * What the role of the application may do: rows of tables and numbers of sequences, never the tables themselves. What a
 * migration takes back with `revoke` stays closed.
 */
async function openTo(tx: Tx, role: string): Promise<void> {
  await newOnes(tx, role, 'grant')
  await runWritten(tx, `select format('grant %s on %s %s to %I', case kind when 'table' then ${ROWS} when 'sequence' then ${NUMBERS} else 'usage' end, kind, name, $1::text) as command from (${UNDECIDED}) as undecided`, role)
}

/**
 * Two tables of Fellow are not for the application to change. What was applied, it reads. To the audit trail it adds, and what
 * it deletes goes through a function of the owner, which knows how many days are kept (`FELLOW_AUDIT_RETENTION_DAYS`
 * where `fellow migrate` runs) and begins at the oldest entry.
 */
async function keepOwn(tx: Tx, role: string): Promise<void> {
  const [there] = (await tx`select to_regclass('fellow_migrations') is not null as history, to_regclass('fellow_audit_log') is not null as audit, current_schema() as schema`) as { history: boolean; audit: boolean; schema: string }[]
  if (there!.history) {
    await runWritten(tx, `select format(command, $1::text) as command from (values ('grant select on fellow_migrations to %I'), ('revoke insert, update, delete, truncate on fellow_migrations from %I')) as own(command)`, role)
  }
  if (!there!.audit) return
  const days = retentionOptionsFromEnv().auditDays || null
  await runWritten(tx, `
    select format(command, $1::text, $2::text) as command from (values
      ('revoke update, delete, truncate on fellow_audit_log from %1$I'),
      ('create or replace function fellow_audit_prune(days integer) returns bigint language plpgsql security definer set search_path = %2$I, pg_temp as $prune$
declare removed bigint;
begin
  if ${days === null} or days < ${days ?? 0} then
    raise exception using errcode = ''FW001'', message = ''The audit trail is kept${days === null ? '' : ` for ${days} days`}'';
  end if;
  perform set_config(''fellow.audit_prune'', ''on'', true);
  delete from fellow_audit_log where ${AUDIT_OLDER_THAN('days').replaceAll("'", "''")};
  get diagnostics removed = row_count;
  return removed;
end $prune$'),
      ('revoke all on function fellow_audit_prune(integer) from public'),
      ('grant execute on function fellow_audit_prune(integer) to %1$I')) as own(command)`, role, there!.schema)
}

const alone = async (work: (tx: Tx) => Promise<void>) => {
  await getPool().begin(async (raw) => {
    const tx = raw as unknown as Tx
    await tx`select pg_advisory_xact_lock(hashtext('fellow_migrations'))`
    await work(tx)
  })
}

/**
 * Around a restore, which creates the tables again: what is in force for new tables would open the ones a migration closed.
 * It is taken out before `restore`, and put back after it whatever happened. `decided` is whether the tables are now the ones
 * of a copy of a database with two roles: there, one with nothing written about its access is one that was closed.
 */
export async function restoring<T>(restore: () => Promise<T>, decided: (result: T) => boolean): Promise<T> {
  await asOwner(async (application) => {
    if (application) await alone((tx) => newOnes(tx, application, 'revoke'))
  })
  let closed = false
  try {
    const result = await restore()
    closed = decided(result)
    return result
  } finally {
    await asOwner(async (application) => {
      if (!application) return
      await alone(async (tx) => {
        // Written down as closed, so that no `fellow migrate` takes it for one nobody decided about.
        if (closed) await runWritten(tx, `select format('revoke all on %s %s from %I', kind, name, $1::text) as command from (${UNDECIDED}) as undecided where kind <> 'schema'`, application)
        await openTo(tx, application)
        await keepOwn(tx, application)
      })
    })
  }
}

/** A database that already existed when the owner got a role of its own may still belong to somebody else. */
async function canCreate(application: string): Promise<void> {
  const [answer] = (await getPool()`
    select has_schema_privilege(current_schema(), 'create') as ok, current_user as owner, current_schema() as schema, format('alter database %1$I owner to %2$I; revoke create on schema %3$I from %4$I, public; revoke create on database %1$I from %4$I, public;', current_database(), current_user, current_schema(), ${application}::text) as command`) as { ok: boolean; owner: string; schema: string; command: string }[]
  if (answer!.ok) return
  throw new FellowError('migrations.cannot_create', `The role "${answer!.owner}" of FELLOW_MIGRATE_DATABASE_URL cannot create tables in the schema "${answer!.schema}". Nothing was changed. As a superuser, in this database: ${answer!.command}`, { status: 409 })
}

/**
 * Applies pending migrations, each in its own transaction, serialized by an advisory lock.
 * Refuses edited migrations and, unless explicitly allowed, destructive ones.
 */
export async function migrate(project: Project, options: MigrateOptions = {}): Promise<MigrateResult> {
  return asOwner((application) => apply(project, options, application))
}

async function apply(project: Project, options: MigrateOptions, application: string | null): Promise<MigrateResult> {
  await assertPostgresql()
  const states = await migrationStatus(project, { readOnly: options.dryRun })
  const modules = await planModuleChanges(project, options)
  const changed = states.filter((state) => state.status === 'changed')
  if (changed.length > 0) {
    throw new FellowError('migrations.changed', 'Applied migrations were modified. Migrations are immutable once applied: put the files back, and write the change in a new one.', {
      status: 409,
      details: { files: changed.map((state) => state.file) },
    })
  }
  const pending = states.filter((state) => state.status === 'pending')
  const destructive = pending.filter((state) => state.destructive)
  if (destructive.length > 0 && !options.allowDestructive && !options.dryRun) {
    throw new FellowError(
      'migrations.destructive_requires_approval',
      'Pending migrations contain destructive statements and require human approval (--allow-destructive).',
      { status: 409, details: { files: destructive.map((state) => state.file) } },
    )
  }
  const empty = states.filter((state) => state.status === 'empty').map((state) => state.file)
  if (options.dryRun) return { applied: [], planned: pending, modules, vacuumed: [], empty }
  await recordStatements(project)

  const byKey = new Map(orderedMigrations(project).map((migration) => [`${migration.module}/${migration.name}`, migration]))
  if (application) {
    await canCreate(application)
    await alone(async (tx) => {
      await openTo(tx, application)
      await keepOwn(tx, application)
    })
  }
  const applied: MigrationState[] = []
  for (const state of pending) {
    const migration = byKey.get(`${state.module}/${state.name}`)!
    try {
      await withoutQueueing(migration.file, () => getPool().begin(async (raw) => {
        const tx = raw as unknown as Tx
        await tx`select pg_advisory_xact_lock(hashtext('fellow_migrations'))`
        const already = await tx`select 1 from fellow_migrations where module = ${migration.module} and name = ${migration.name}`
        if (already.length > 0) return
        await tx.unsafe(`set local lock_timeout = '${LOCK_SECONDS}s'`)
        await tx.unsafe(migration.sql)
        await tx`insert into fellow_migrations (module, name, checksum, statements) values (${migration.module}, ${migration.name}, ${migration.checksum}, ${statementsChecksum(migration.sql)})`
      }))
    } catch (cause) {
      // Which row points to nothing. Not of other errors: the detail of a repeated value has the value.
      const { errno, detail } = cause as { errno?: unknown; detail?: string }
      const row = errno === '23503' && detail ? ` ${detail}` : ''
      throw new FellowError('migrations.failed', `Migration ${migration.file} failed: ${(cause as Error).message}${row}`, {
        details: { file: migration.file, applied: applied.map((entry) => entry.file) },
        cause,
      })
    }
    applied.push({ ...state, status: 'applied' })
  }
  if (application && applied.length > 0) await alone((tx) => keepOwn(tx, application))
  for (const change of modules) if (change.action !== 'unchanged') await recordInstalled(change.module, change.to)
  return { applied, planned: [], modules, vacuumed: await vacuum(applied.flatMap((state) => byKey.get(`${state.module}/${state.name}`)!.analysis.vacuumTables)), empty }
}

const LOCK_SECONDS = 5
const LOCK_TRIES = 12
/** `lock_not_available` */
const NO_LOCK = '55P03'

/**
 * A migration that waits for a table makes every query that comes after it wait too, and the application stops for as long as one
 * forgotten transaction lasts. It waits a little, lets them pass, and tries again: nothing of it was applied.
 */
async function withoutQueueing(file: string, run: () => Promise<unknown>): Promise<void> {
  for (let left = LOCK_TRIES - 1; ; left--) {
    try {
      return void (await run())
    } catch (cause) {
      if ((cause as { errno?: unknown }).errno !== NO_LOCK || left === 0) throw cause
      const [oldest] = (await getPool()`
        select pid, usename as role, application_name as application, extract(epoch from now() - xact_start)::int as seconds from pg_stat_activity
        where datname = current_database() and xact_start is not null and pid <> pg_backend_pid() order by xact_start limit 1`) as { pid: number; role: string; application: string; seconds: number }[]
      log.warn('migrations.table_in_use', { file, attemptsLeft: left, oldestTransaction: oldest ?? null, hint: 'The migration waits for a transaction that uses the table. It tries again, and lets the application work meanwhile.' })
      await Bun.sleep(1000)
    }
  }
}

/**
 * Until a table that was rewritten is vacuumed, PostgreSQL does not read an index without the table, and autovacuum waits
 * for a fifth of the rows to change. A failure leaves the application slower, and not broken: the migrations are applied.
 */
async function vacuum(names: string[]): Promise<string[]> {
  if (names.length === 0) return []
  const tables = (await getPool()`select relname as name from pg_class where relkind = 'r' and relnamespace = current_schema()::regnamespace and relname = any(${names}) order by 1`) as { name: string }[]
  const done: string[] = []
  for (const { name } of tables) {
    try {
      await getPool().unsafe(`vacuum (analyze) "${name}"`)
      done.push(name)
    } catch (cause) {
      log.warn('migrations.vacuum_failed', { table: name, error: cause, hint: `Run \`vacuum (analyze) ${name}\` when the database is quiet.` })
    }
  }
  return done
}
