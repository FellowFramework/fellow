import { SQL } from 'bun'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { FELLOW_VERSION, closeDb, dbHealth, getPool, type Diagnostic } from '@fellowframework/core'
import { backupState, declaredOperations, durationMs, invalidOperations, loadProject, migrationStatus, openAlert, type Operations } from '@fellowframework/core/project'
import { fileDigest, findApproval } from './agent/approvals'
import { EXIT, UsageError, paint, requireArg, type Command, type CommandContext, type CommandResult } from './runtime'

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256')
  for await (const chunk of createReadStream(path)) hasher.update(chunk as Buffer)
  return hasher.digest('hex')
}

const failed = (message: string, suggestion: string, exitCode: number = EXIT.FAILED): CommandResult => ({ exitCode, diagnostics: [{ id: 'FW-BACKUP-001', severity: 'error', rule: 'backup', message, suggestion }] })
const INSTALL = 'Install the PostgreSQL client tools (pg_dump, pg_restore, psql).'
/** The line of a tool that says what went wrong, which may come after warnings. */
const reason = (stderr: string) => {
  const lines = stderr.trim().split('\n')
  return lines.find((line) => /\berror?\b/i.test(line)) ?? lines[0]!
}

interface Ran {
  code: number
  stdout: string
  stderr: string
}

/** The tools speak English whatever the language of the machine: some of their messages decide what comes next. */
const environment = (env: Record<string, string> = {}) => ({ ...process.env, LC_ALL: 'C', ...env })

async function runTool(command: string[], env: Record<string, string> = {}, input?: ReadableStream<Uint8Array>): Promise<Ran> {
  try {
    const child = Bun.spawn(command, { stdin: input ?? 'ignore', stdout: 'pipe', stderr: 'pipe', env: environment(env) })
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, stdout, stderr }
  } catch (cause) {
    return { code: 127, stdout: '', stderr: (cause as Error).message }
  }
}

/** For pg_dump and pg_restore, with the password in the environment: every user of the machine reads arguments in `ps`. */
function connection(url: string): { address: string; env: Record<string, string> } {
  const address = new URL(url)
  const password = decodeURIComponent(address.password)
  address.password = ''
  return { address: address.href, env: password ? { PGPASSWORD: password } : {} }
}

/** What to do about an archive that pg_restore does not read. */
const unreadable = ({ code, stderr }: Ran) => (code === 127 ? INSTALL : stderr.includes('unsupported version') ? 'Newer client tools made it: use those here, or newer ones.' : 'Use another backup.')

/** Backups need a role that sees every tenant's rows: the application role must not (RLS). */
const backupUrl = () => process.env.FELLOW_BACKUP_DATABASE_URL || process.env.DATABASE_URL

/** Why this process cannot copy the database, or null. */
async function cannotCopy(schemaOnly: boolean): Promise<CommandResult | null> {
  if (!backupUrl()) return failed('DATABASE_URL is not set.', 'Set DATABASE_URL or FELLOW_BACKUP_DATABASE_URL.', EXIT.ENVIRONMENT)
  if (schemaOnly || process.env.FELLOW_BACKUP_DATABASE_URL) return null
  const health = await dbHealth()
  if (!health.ok || health.bypassesRls) return null
  return failed(`Role "${health.role}" is subject to row-level security, so it cannot read every tenant's rows.`, 'Set FELLOW_BACKUP_DATABASE_URL to a role with BYPASSRLS used only for backups (never by the application), or pass --schema-only.', EXIT.ENVIRONMENT)
}

/** Runs pg_dump. Null when it worked. */
async function dump(file: string, schemaOnly = false): Promise<CommandResult | null> {
  const { address, env } = connection(backupUrl()!)
  const result = await runTool(['pg_dump', '--format=custom', '--no-owner', '--exclude-table-data=*.fellow_cache', ...(schemaOnly ? ['--schema-only'] : []), '--file', file, address], env)
  if (result.code === 0) return null
  const message = `pg_dump failed: ${reason(result.stderr)}`
  if (result.code === 127) return failed(message, INSTALL, EXIT.ENVIRONMENT)
  return failed(message, result.stderr.includes('version mismatch') ? 'This pg_dump is older than the server: install the client tools of its version, or newer.' : 'Check the role and the connection string.')
}

async function writeManifest(context: CommandContext, file: string, schemaOnly: boolean) {
  const project = await loadProject(context.root)
  const migrations = await migrationStatus(project).then((states) => states.filter((s) => s.status === 'applied').length).catch(() => null)
  const manifest = {
    file: basename(file),
    sha256: await sha256File(file),
    bytes: statSync(file).size,
    schemaOnly,
    database: new URL(backupUrl()!).pathname.slice(1),
    migrations,
    fellow: FELLOW_VERSION,
    createdAt: new Date().toISOString(),
  }
  writeFileSync(`${file}.json`, `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

const fileName = (schemaOnly = false) => `fellow-${new Date().toISOString().replace(/[:.]/g, '-')}${schemaOnly ? '-schema' : ''}.dump`
const minute = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`

/**
 * One copy at a time, also when the cron calls again before a long one ends. The lock belongs to a connection of its own,
 * and leaves with the process, however it ends.
 */
async function hold(): Promise<SQL | null> {
  const client = new SQL({ url: process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL!, max: 1, idleTimeout: 0, maxLifetime: 0 })
  const [row] = (await client`select pg_try_advisory_lock(hashtext('fellow_backups')) as held`) as { held: boolean }[]
  if (row!.held) return client
  await client.close()
  return null
}

/**
 * Reads the whole archive, and looks in it for the record written just before it was made: the copy is of this database,
 * and of now.
 */
async function unusable(path: string, file: string): Promise<CommandResult | null> {
  const whole = await runTool(['pg_restore', `--file=${devNull}`, path])
  if (whole.code !== 0) return failed(`pg_restore cannot read the copy: ${reason(whole.stderr)}`, 'Look at the disk where the copies are written.')
  const own = await runTool(['pg_restore', '--data-only', '--table=fellow_backups', '--file=-', path])
  if (own.stdout.includes(file)) return null
  return failed('The copy does not have the record made just before it.', 'Point FELLOW_BACKUP_DATABASE_URL to the database of DATABASE_URL: it leads to another one, or to a replica that is behind.')
}

/**
 * Looks for the copies recorded and returns the ones that are no longer in `out` as they were left: they stop counting. The
 * usual reason is a directory that ended with its container, and the record alone would go on saying that all is well.
 */
async function lostCopies(out: string): Promise<string[]> {
  const copies = (await getPool()`
    select id, file, bytes::float8 as bytes, removed_at is not null as removed from fellow_backups where verified_at is not null order by id`) as { id: string; file: string; bytes: number; removed: boolean }[]
  const lost: string[] = []
  for (const { id, file, bytes, removed } of copies) {
    const intact = statSync(join(out, basename(file)), { throwIfNoEntry: false })?.size === bytes
    if (intact !== removed) continue
    // One that is there again was on a disk that had not been mounted.
    await getPool()`update fellow_backups set removed_at = case when ${intact} then null else now() end where id = ${id}`
    if (!intact) lost.push(basename(file))
  }
  return lost
}

/** Deletes the file of a copy and its manifest. False when it is still there. */
function discard(...paths: string[]): boolean {
  try {
    for (const path of paths) rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}

/** Deletes the copies `--due` made more than `keep` ago. It is called after a newer one was verified. */
async function removeOld(out: string, keep: number, newest: string): Promise<{ removed: string[]; stuck: string[] }> {
  // Recorded first: a process that stops half way leaves a file, which the next one finds and deletes.
  const old = (await getPool()`
    update fellow_backups set removed_at = now()
    where verified_at is not null and removed_at is null and id <> ${newest} and started_at < now() - make_interval(secs => ${keep / 1000}) returning id, file`) as { id: string; file: string }[]
  const removed: string[] = []
  const stuck: string[] = []
  for (const { id, file } of old) {
    // Only the name is kept in the table, and only a name is taken from it: nothing outside `out` is ever deleted.
    const name = basename(file)
    if (discard(join(out, name), join(out, `${name}.json`))) {
      removed.push(name)
      continue
    }
    await getPool()`update fellow_backups set removed_at = null where id = ${id}`
    stuck.push(name)
  }
  return { removed: removed.sort(), stuck: stuck.sort() }
}

/** Makes the copy, verifies it and records how it ended. */
async function copyNow(context: CommandContext, out: string): Promise<{ id: string; path: string; bytes: number; sha256: string } | CommandResult> {
  // An attempt without an end is of a process that was stopped: this one holds the lock.
  const stopped = (await getPool()`update fellow_backups set finished_at = now(), error = 'The process that made it was stopped.' where finished_at is null returning file`) as { file: string }[]
  for (const { file } of stopped) discard(join(out, `${basename(file)}.partial`))

  const file = fileName()
  const path = join(out, file)
  const partial = `${path}.partial`
  const [{ id }] = (await getPool()`insert into fellow_backups (file) values (${file}) returning id`) as [{ id: string }]
  let failure: CommandResult | null
  try {
    mkdirSync(out, { recursive: true })
    // It has the data of every tenant: only who makes it may read it.
    writeFileSync(partial, '', { mode: 0o600 })
    failure = (await dump(partial)) ?? (await unusable(partial, file))
    if (!failure) {
      renameSync(partial, path)
      const { bytes, sha256 } = await writeManifest(context, path, false)
      await getPool()`update fellow_backups set finished_at = now(), verified_at = now(), bytes = ${bytes}, sha256 = ${sha256} where id = ${id}`
      return { id, path, bytes, sha256 }
    }
  } catch (cause) {
    failure = failed(`The copy could not be kept: ${(cause as Error).message}`, 'Look at the disk where the copies are written.')
  }
  discard(partial, path, `${path}.json`)
  await getPool()`update fellow_backups set finished_at = now(), error = ${failure.diagnostics![0]!.message} where id = ${id}`
  return failure
}

async function backupIfDue(context: CommandContext, operations: Operations): Promise<CommandResult> {
  const out = resolve(context.root, String(context.flags.out ?? 'backups'))
  const lost = await lostCopies(out)
  const diagnostics: Diagnostic[] = []
  if (lost.length > 0) {
    const message = `${lost.length === 1 ? 'A verified copy is' : `${lost.length} verified copies are`} no longer in ${out} as it was left: ${lost.join(', ')}.`
    const suggestion = 'See whether the directory outlives the container that writes in it, and who else changes it. To take copies to another machine, copy them and leave these.'
    diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-kept', message, suggestion })
    if (operations.alerts) await openAlert({ name: 'backup:lost', title: 'A copy of the database disappeared', detail: message, action: suggestion }, operations.alerts.to)
  }
  const state = await backupState(operations)
  if (state.last && Date.now() < state.dueAt.getTime()) {
    return { exitCode: diagnostics.length > 0 ? EXIT.FAILED : EXIT.OK, diagnostics, data: { due: false, last: state.last, lost, dueAt: state.dueAt }, text: `Not due: the newest verified copy is from ${minute(state.last.startedAt)}, and the next one is due from ${minute(state.dueAt)}.` }
  }
  const refused = await cannotCopy(false)
  if (refused) return { ...refused, diagnostics: [...diagnostics, ...refused.diagnostics!] }
  const copy = await copyNow(context, out)
  if (!('id' in copy)) return { ...copy, diagnostics: [...diagnostics, ...copy.diagnostics!] }
  const { removed, stuck } = await removeOld(out, durationMs(operations.backup!.keep), copy.id)
  if (stuck.length > 0) {
    diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-kept', message: `Older than ${operations.backup!.keep}, and could not be deleted from ${out}: ${stuck.join(', ')}.`, suggestion: 'Look at who owns the files. The next copy tries again.' })
  }
  const { kept, dueAt } = await backupState(operations)
  const path = relative(context.root, copy.path)
  return {
    exitCode: diagnostics.length > 0 ? EXIT.FAILED : EXIT.OK,
    diagnostics,
    data: { due: true, file: basename(copy.path), path, bytes: copy.bytes, sha256: copy.sha256, removed, lost, kept, dueAt },
    text: `${paint.green('Backup written and verified')} ${path} (${copy.bytes} bytes)${removed.length ? `; ${removed.length} older than ${operations.backup!.keep} deleted` : ''}. The next one is due from ${minute(dueAt)}.`,
  }
}

/**
 * The entries of an archive, by what may be done with them. An extension that is there stays as it is, for it may belong to
 * the administrator, and so do its tables, such as `spatial_ref_sys` of PostGIS: the archive fills them and does not create
 * them. The rest is the application's.
 */
function entriesOf(listing: string): { extensions: string[]; own: string[] } {
  const entries = listing.split('\n').map((line) => {
    const [, kind = '', what] = /^\d+; \d+ \d+ (EXTENSION -|COMMENT - EXTENSION|TABLE DATA|SEQUENCE SET|TABLE|SEQUENCE) (.+)$/.exec(line) ?? []
    return { line, kind, what }
  })
  const created = new Set(entries.filter(({ kind }) => kind === 'TABLE' || kind === 'SEQUENCE').map(({ what }) => what))
  return {
    extensions: entries.filter(({ kind }) => kind === 'EXTENSION -').map(({ line }) => line),
    own: entries.filter(({ kind, what }) => !kind.includes('EXTENSION') && (!/ (?:DATA|SET)$/.test(kind) || created.has(what))).map(({ line }) => line),
  }
}

/** From 17 on, pg_restore begins with this, and a server before 17 does not have it. */
const SETTING = 'SET transaction_timeout = 0;\n'

/** What pg_restore would do, by psql, without SETTING: the same commands, in one transaction. */
async function throughPsql(restore: string[], address: string, env: Record<string, string>): Promise<Ran> {
  const source = Bun.spawn(restore, { stdout: 'pipe', stderr: 'pipe', env: environment() })
  const complaint = new Response(source.stderr).text()
  // Looked for at the start only: after it comes the data, which passes as it is.
  let start: Buffer | null = Buffer.alloc(0)
  const commands = source.stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        if (!start) return out.enqueue(chunk)
        start = Buffer.concat([start, chunk])
        const at = start.indexOf(SETTING)
        if (at < 0 && start.length < 65_536) return
        out.enqueue(at < 0 ? start : Buffer.concat([start.subarray(0, at), start.subarray(at + SETTING.length)]))
        start = null
      },
      flush(out) {
        if (start) out.enqueue(start)
      },
    }),
  )
  const result = await runTool(['psql', '--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1', '--dbname', address], env, commands)
  if (result.code !== 0) source.kill()
  const code = await source.exited
  // An archive that ends half way never says COMMIT, and psql finds nothing wrong with that.
  return result.code !== 0 || code === 0 ? result : { ...result, code, stderr: await complaint }
}

export const backupCommands: Command[] = [
  {
    name: 'backup',
    summary: 'Back up the database with pg_dump (custom format) and write a manifest with its SHA-256. With --due, follow `operations.backup` of app.ts.',
    usage: 'fellow backup [--out backups] [--due | --schema-only]',
    options: [
      { name: 'out', type: 'string', description: 'Output directory. Default: backups.' },
      { name: 'due', type: 'boolean', description: 'Make a copy only if the last one is older than `every`, verify it, record it and delete the ones made with --due more than `keep` ago. For the server\'s cron.' },
      { name: 'schema-only', type: 'boolean', description: 'Schema without data (works with the application role).' },
    ],
    mutates: true,
    async run(context) {
      const schemaOnly = !!context.flags['schema-only']
      if (context.flags.due) {
        if (schemaOnly) throw new UsageError('--due makes complete copies: leave --schema-only out.')
        const { operations, problems, error } = await declaredOperations(context.root)
        if (error) return failed(`app.ts could not be loaded: ${error}`, 'Run `fellow check`.')
        if (problems.length > 0) return { exitCode: EXIT.FAILED, diagnostics: invalidOperations(problems) }
        if (!operations?.backup) throw new UsageError("--due follows `operations.backup` of app.ts, and this application does not declare it, such as `operations: { backup: { every: '24h', keep: '30d' } }`.")
        if (!process.env.DATABASE_URL) return failed('DATABASE_URL is not set.', 'Set it to the application role, which records the copies, and FELLOW_BACKUP_DATABASE_URL to the one that makes them.', EXIT.ENVIRONMENT)
        const health = await dbHealth()
        if (!health.ok) {
          await closeDb()
          return failed(`The database did not answer: ${health.error}`, 'Check that PostgreSQL is running and DATABASE_URL is correct.', EXIT.ENVIRONMENT)
        }
        const lock = await hold()
        try {
          return lock ? await backupIfDue(context, operations) : { data: { due: true, running: true }, text: 'Another process is making the copy.' }
        } finally {
          await lock?.close()
          await closeDb()
        }
      }
      const refused = await cannotCopy(schemaOnly)
      if (refused) {
        await closeDb()
        return refused
      }
      const out = resolve(context.root, String(context.flags.out ?? 'backups'))
      mkdirSync(out, { recursive: true })
      const file = join(out, fileName(schemaOnly))
      const failure = await dump(file, schemaOnly)
      if (failure) {
        await closeDb()
        return failure
      }
      const manifest = await writeManifest(context, file, schemaOnly)
      await closeDb()
      return { data: { ...manifest, path: relative(context.root, file) }, text: `${paint.green('Backup written')} ${relative(context.root, file)} (${manifest.bytes} bytes, sha256 ${manifest.sha256.slice(0, 16)}…)` }
    },
  },
  {
    name: 'backup:verify',
    summary: 'Verify a backup: checksum against its manifest and a readable archive (pg_restore --list).',
    usage: 'fellow backup:verify <file.dump>',
    async run(context) {
      const file = resolve(context.root, requireArg(context, 0, 'file'))
      if (!existsSync(file)) throw new UsageError(`Backup "${file}" not found.`)
      const diagnostics: Diagnostic[] = []
      const manifestFile = `${file}.json`
      const manifest = existsSync(manifestFile) ? (JSON.parse(readFileSync(manifestFile, 'utf8')) as { sha256: string }) : null
      const sha256 = await sha256File(file)
      if (!manifest) diagnostics.push({ id: 'FW-BACKUP-002', severity: 'warning', rule: 'backup-manifest', message: 'No manifest next to the backup; the checksum cannot be compared.', suggestion: 'Keep the .json manifest written by `fellow backup` with the dump.' })
      else if (manifest.sha256 !== sha256) diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-manifest', message: 'The backup does not match the checksum in its manifest: it is corrupted or was changed.', suggestion: 'Use another backup.' })
      const listing = await runTool(['pg_restore', '--list', file])
      if (listing.code !== 0) diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-readable', message: `pg_restore cannot read the archive: ${reason(listing.stderr)}`, suggestion: unreadable(listing) })
      const tables = listing.stdout.split('\n').filter((line) => / TABLE DATA /.test(line)).length
      const objects = listing.stdout.split('\n').filter((line) => line && !line.startsWith(';')).length
      const bad = diagnostics.some((d) => d.severity === 'error')
      return { exitCode: bad ? EXIT.FAILED : EXIT.OK, data: { file: relative(context.root, file), sha256, objects, tables }, diagnostics, text: bad ? '' : `${paint.green('Backup OK')} ${objects} object(s), ${tables} table(s) with data, sha256 ${sha256.slice(0, 16)}…` }
    },
  },
  {
    name: 'restore',
    summary: 'Restore a verified backup over the database (pg_restore --clean). Needs `fellow approve backup.restore <file>`.',
    usage: 'fellow restore <file.dump>',
    mutates: true,
    async run(context) {
      const file = resolve(context.root, requireArg(context, 0, 'file'))
      if (!existsSync(file)) throw new UsageError(`Backup "${file}" not found.`)
      const target = relative(context.root, file)
      if (!findApproval(context.root, 'backup.restore', target, fileDigest(context.root, target)!)) {
        return {
          exitCode: EXIT.FAILED,
          diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Restoring "${target}" replaces the current data and needs a human approval.`, suggestion: `Verify it with \`fellow backup:verify ${target}\`, then ask a person to run \`fellow approve backup.restore ${target}\`.`, data: { action: 'backup.restore', target } }],
        }
      }
      // Whoever restores owns the tables: the role made for the copies would leave the application without them.
      const url = process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL || process.env.FELLOW_BACKUP_DATABASE_URL
      if (!url) return failed('DATABASE_URL is not set.', 'Set it to the role that runs `fellow migrate`, which owns the tables.', EXIT.ENVIRONMENT)
      const { address, env } = connection(url)
      const listing = await runTool(['pg_restore', '--list', file])
      if (listing.code !== 0) return failed(`pg_restore cannot read the archive: ${reason(listing.stderr)}`, unreadable(listing), listing.code === 127 ? EXIT.ENVIRONMENT : EXIT.FAILED)
      const { extensions, own } = entriesOf(listing.stdout)
      const scratch = mkdtempSync(join(tmpdir(), 'fellow-restore-'))
      /** Null when it worked. */
      const restore = async (entries: string[], options: string[], suggestion: string) => {
        const list = join(scratch, 'entries')
        writeFileSync(list, entries.join('\n'))
        const to = (...target: string[]) => ['pg_restore', ...options, '--no-owner', '--single-transaction', `--use-list=${list}`, ...target, file]
        let result = await runTool(to('--dbname', address), env)
        // Only the name: the rest of the message is in the language of the server.
        if (result.stderr.includes('transaction_timeout')) result = await throughPsql(to('--file=-'), address, env)
        if (result.code === 0) return null
        const message = `The restore failed, and no data was changed: ${reason(result.stderr)}`
        return result.code === 127 ? failed(message, INSTALL, EXIT.ENVIRONMENT) : failed(message, suggestion)
      }
      try {
        // Without --clean: one that is missing is created, and one that is there is not touched.
        const refused =
          (extensions.length > 0 ? await restore(extensions, [], 'Have the administrator of the database install the extensions the copy uses, and try again.') : null) ??
          (await restore(own, ['--clean', '--if-exists'], 'DATABASE_URL must be the role that runs `fellow migrate`, which owns the tables that are there.'))
        if (refused) return refused
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
      return { data: { restored: target }, text: `${paint.green('Restored')} ${target}. Run \`fellow doctor\`.` }
    },
  },
]
