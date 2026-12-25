import { CORE_MIGRATIONS } from '../core-migrations'
import { getPool } from '../db'
import { recordInstalled } from '../lifecycle'
import { log } from '../logger'
import { analyzeMigration } from './sql-analysis'
import { FellowError } from '../errors'
import { sortModules, type DiscoveredMigration, type Project } from './discovery'

export interface MigrationState {
  module: string
  name: string
  file: string
  status: 'applied' | 'pending' | 'changed'
  destructive: boolean
}

type Tx = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>
  unsafe(sql: string): Promise<unknown>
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
      primary key (module, name)
    )`
}

/** Migrations in execution order: dependencies first, then by file name within each module. */
export function orderedMigrations(project: Project): DiscoveredMigration[] {
  const core: DiscoveredMigration[] = CORE_MIGRATIONS.map((migration) => ({
    module: 'fellow',
    name: migration.name,
    file: `@fellowframework/core/${migration.name}.sql`,
    sql: migration.sql,
    checksum: new Bun.CryptoHasher('sha256').update(migration.sql).digest('hex'),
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
  const applied = (found?.ok ? await getPool()`select module, name, checksum from fellow_migrations` : []) as {
    module: string
    name: string
    checksum: string
  }[]
  const index = new Map(applied.map((row) => [`${row.module}/${row.name}`, row.checksum]))
  return orderedMigrations(project).map((migration) => {
    const checksum = index.get(`${migration.module}/${migration.name}`)
    return {
      module: migration.module,
      name: migration.name,
      file: migration.file,
      status: checksum === undefined ? 'pending' : checksum === migration.checksum ? 'applied' : 'changed',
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

/**
 * Applies pending migrations, each in its own transaction, serialized by an advisory lock.
 * Refuses edited migrations and, unless explicitly allowed, destructive ones.
 */
export async function migrate(
  project: Project,
  options: { dryRun?: boolean; allowDestructive?: boolean; upgrade?: string[] } = {},
): Promise<MigrateResult> {
  const states = await migrationStatus(project)
  const modules = await planModuleChanges(project, options)
  const changed = states.filter((state) => state.status === 'changed')
  if (changed.length > 0) {
    throw new FellowError('migrations.changed', 'Applied migrations were modified. Migrations are immutable once applied.', {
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
  if (options.dryRun) return { applied: [], planned: pending, modules, vacuumed: [] }

  const byKey = new Map(orderedMigrations(project).map((migration) => [`${migration.module}/${migration.name}`, migration]))
  const applied: MigrationState[] = []
  for (const state of pending) {
    const migration = byKey.get(`${state.module}/${state.name}`)!
    try {
      await getPool().begin(async (raw) => {
        const tx = raw as unknown as Tx
        await tx`select pg_advisory_xact_lock(hashtext('fellow_migrations'))`
        const already = await tx`select 1 from fellow_migrations where module = ${migration.module} and name = ${migration.name}`
        if (already.length > 0) return
        await tx.unsafe(migration.sql)
        await tx`insert into fellow_migrations (module, name, checksum) values (${migration.module}, ${migration.name}, ${migration.checksum})`
      })
    } catch (cause) {
      throw new FellowError('migrations.failed', `Migration ${migration.file} failed: ${(cause as Error).message}`, {
        details: { file: migration.file, applied: applied.map((entry) => entry.file) },
        cause,
      })
    }
    applied.push({ ...state, status: 'applied' })
  }
  for (const change of modules) if (change.action !== 'unchanged') await recordInstalled(change.module, change.to)
  return { applied, planned: [], modules, vacuumed: await vacuum(applied.flatMap((state) => byKey.get(`${state.module}/${state.name}`)!.analysis.vacuumTables)) }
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
