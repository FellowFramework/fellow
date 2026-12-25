import { SQL } from 'bun'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { FELLOW_VERSION, closeDb, dbHealth, getPool, type Diagnostic } from '@fellowframework/core'
import { backupState, declaredOperations, durationMs, invalidOperations, loadProject, migrationStatus, openAlert, type Operations } from '@fellowframework/core/project'
import { findApproval, restoreDigest, useUpApproval } from './agent/approvals'
import { directProblem, placeOf } from './database-address'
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

interface Manifest {
  file: string
  sha256: string
  bytes: number
  schemaOnly: boolean
  /** `--due` made it, and deletes it in time. */
  due?: true
  database: string
  migrations: number | null
  fellow: string
  createdAt: string
}

/** Writes beside `path` what is known of the copy, which is still in `partial`: a copy with its own name has its manifest. */
async function writeManifest(context: CommandContext, partial: string, path: string, kind: Pick<Manifest, 'schemaOnly' | 'due'>): Promise<Manifest> {
  const migrations = await loadProject(context.root).then(migrationStatus).then((states) => states.filter((s) => s.status === 'applied').length).catch(() => null)
  const manifest: Manifest = {
    file: basename(path),
    sha256: await sha256File(partial),
    bytes: statSync(partial).size,
    ...kind,
    database: new URL(backupUrl()!).pathname.slice(1),
    migrations,
    fellow: FELLOW_VERSION,
    createdAt: new Date().toISOString(),
  }
  writeFileSync(`${path}.json`, `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/** It has the data of every tenant: only who makes it may read it. */
const beginFile = (path: string) => writeFileSync(path, '', { mode: 0o600 })

const fileName = (at: Date, schemaOnly = false) => `fellow-${at.toISOString().replace(/[:.]/g, '-')}${schemaOnly ? '-schema' : ''}.dump`
/** When the copy with this name was made, or null when `--due` does not write such a name. */
function madeAt(name: string): Date | null {
  const [, day, hours, minutes, seconds, ms] = /^fellow-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.dump$/.exec(name) ?? []
  const date = new Date(`${day}T${hours}:${minutes}:${seconds}.${ms}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}
const minute = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`

/**
 * One copy at a time, also when the cron calls again before a long one ends. The lock belongs to a connection of its own,
 * and leaves with the process, however it ends. It is asked for again every `pulse` milliseconds: a firewall or the server
 * closes a connection that says nothing for the hours a copy may take. If another process gets it in between, that one
 * discards the unfinished file of this one, which then fails.
 */
export async function hold(pulse = 20_000): Promise<{ release(): Promise<void> } | null> {
  const client = new SQL({ url: process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL!, max: 1, idleTimeout: 0, maxLifetime: 0 })
  const take = async () => ((await client`select pg_try_advisory_lock(hashtext('fellow_backups')) as held`) as { held: boolean }[])[0]!.held
  if (!(await take())) {
    await client.close()
    return null
  }
  const timer = setInterval(() => void take().catch(() => undefined), pulse)
  return {
    async release() {
      clearInterval(timer)
      await client.close()
    },
  }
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

/** Deletes the file of a copy and its manifest. False when it is still there. */
function discard(...paths: string[]): boolean {
  try {
    for (const path of paths) rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}

/** The manifest of a copy `--due` made, when both are in `out` as it left them. */
function intact(out: string, name: string): Manifest | null {
  try {
    const manifest = JSON.parse(readFileSync(join(out, `${name}.json`), 'utf8')) as Manifest
    return manifest.due && statSync(join(out, name)).size === manifest.bytes ? manifest : null
  } catch {
    return null
  }
}

interface Kept {
  id: string
  name: string
  madeAt: Date
}

/**
 * Compares the copies recorded with the directory, which is what counts: the application can write in the table, and a
 * restored database has the table of another day. Corrects the table, and returns the copies that are in `out` and the
 * names of the ones that disappeared. Whoever calls it holds the lock.
 */
async function compare(out: string, keep: number): Promise<{ there: Kept[]; lost: string[] }> {
  const rows = (await getPool()`
    select id, file, bytes::float8 as bytes, started_at as "startedAt", verified_at is not null as verified, removed_at is not null as removed
    from fellow_backups where verified_at is not null or finished_at is null order by id`) as { id: string; file: string; bytes: number | null; startedAt: Date; verified: boolean; removed: boolean }[]
  const there: Kept[] = []
  const lost: string[] = []
  for (const row of rows) {
    // Only a name is taken from the table, and only one that `--due` writes: nothing else in the disk is ever touched.
    const name = basename(row.file)
    const made = madeAt(name)
    const manifest = made && intact(out, name)
    if (manifest) {
      there.push({ id: row.id, name, madeAt: made })
      // It may be one whose process could not say that it was verified, or was on a disk that had not been mounted.
      if (!row.verified || row.removed || row.bytes !== manifest.bytes || row.startedAt.getTime() !== made.getTime()) {
        await getPool()`
          update fellow_backups set started_at = ${made}, finished_at = coalesce(finished_at, now()), verified_at = coalesce(verified_at, now()),
            removed_at = null, error = null, bytes = ${manifest.bytes}, sha256 = ${manifest.sha256} where id = ${row.id}`
      }
    } else if (!row.verified) {
      await getPool()`update fellow_backups set finished_at = now(), error = 'The process that made it was stopped.' where id = ${row.id}`
      if (made) discard(join(out, `${name}.partial`), ...(existsSync(join(out, name)) ? [] : [join(out, `${name}.json`)]))
    } else if (!row.removed) {
      await getPool()`update fellow_backups set removed_at = now() where id = ${row.id}`
      // An older one had left in its time, and is here because the database was restored.
      if (!made || Date.now() - made.getTime() <= keep) lost.push(name)
    }
  }
  return { there, lost }
}

/** Deletes the copies made more than `keep` ago, by the date in their names. It is called after a newer one was verified. */
async function removeOld(out: string, keep: number, copies: Kept[]): Promise<{ removed: string[]; stuck: string[] }> {
  const removed: string[] = []
  const stuck: string[] = []
  for (const { id, name, madeAt } of copies) {
    if (Date.now() - madeAt.getTime() <= keep) continue
    // Recorded first: a process that stops half way leaves a file, which the next one finds and deletes.
    await getPool()`update fellow_backups set removed_at = now() where id = ${id}`
    if (discard(join(out, name), join(out, `${name}.json`))) {
      removed.push(name)
      continue
    }
    await getPool()`update fellow_backups set removed_at = null where id = ${id}`
    stuck.push(name)
  }
  return { removed, stuck }
}

/** Runs `work` again for half a minute while it fails, and returns its last error. A database restarts in less. */
async function insist(work: () => Promise<unknown>): Promise<Error | null> {
  for (const pause of [1, 2, 4, 8, 15, 0]) {
    try {
      await work()
      return null
    } catch (cause) {
      if (pause === 0) return cause as Error
      await Bun.sleep(pause * 1000)
    }
  }
  return null
}

/** Makes the copy, verifies it and records how it ended. */
async function copyNow(context: CommandContext, out: string): Promise<{ path: string; bytes: number; sha256: string } | CommandResult> {
  const at = new Date()
  const file = fileName(at)
  const path = join(out, file)
  const partial = `${path}.partial`
  const [{ id }] = (await getPool()`insert into fellow_backups (file, started_at) values (${file}, ${at}) returning id`) as [{ id: string }]
  let failure: CommandResult | null
  let manifest: Manifest | undefined
  try {
    mkdirSync(out, { recursive: true })
    beginFile(partial)
    failure = (await dump(partial)) ?? (await unusable(partial, file))
    if (!failure) {
      manifest = await writeManifest(context, partial, path, { schemaOnly: false, due: true })
      renameSync(partial, path)
    }
  } catch (cause) {
    failure = failed(`The copy could not be kept: ${(cause as Error).message}`, 'Look at the disk where the copies are written.')
  }
  if (failure) {
    discard(partial, `${path}.json`)
    // With the database away too, the next call finds an attempt without an end.
    await getPool()`update fellow_backups set finished_at = now(), error = ${failure.diagnostics![0]!.message} where id = ${id}`.catch(() => undefined)
    return failure
  }
  // From here on it is a verified copy, whatever happens to its record.
  const { bytes, sha256 } = manifest!
  const unrecorded = await insist(() => getPool()`update fellow_backups set finished_at = now(), verified_at = now(), bytes = ${bytes}, sha256 = ${sha256} where id = ${id}`)
  if (unrecorded) return failed(`The copy ${file} was made and verified, and could not be recorded: ${unrecorded.message}`, 'The copy is good, and the next `fellow backup --due` records it. See why the database was away.')
  return { path, bytes, sha256 }
}

async function backupIfDue(context: CommandContext, operations: Operations): Promise<CommandResult> {
  const out = resolve(context.root, String(context.flags.out ?? 'backups'))
  const keep = durationMs(operations.backup!.keep)
  const { there, lost } = await compare(out, keep)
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
  if (!('path' in copy)) return { ...copy, diagnostics: [...diagnostics, ...copy.diagnostics!] }
  const { removed, stuck } = await removeOld(out, keep, there)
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
 * them (`foreign`). The rest is the application's.
 */
function entriesOf(listing: string): { extensions: string[]; own: string[]; foreign: string[]; empty: boolean } {
  const entries = listing.split('\n').map((line) => {
    const [, kind = '', what] = /^\d+; \d+ \d+ (EXTENSION -|COMMENT - EXTENSION|TABLE DATA|SEQUENCE SET|TABLE|SEQUENCE) (.+)$/.exec(line) ?? []
    return { line, kind, what }
  })
  const created = new Set(entries.filter(({ kind }) => kind === 'TABLE' || kind === 'SEQUENCE').map(({ what }) => what))
  const fills = ({ kind }: { kind: string }) => / (?:DATA|SET)$/.test(kind)
  return {
    extensions: entries.filter(({ kind }) => kind === 'EXTENSION -').map(({ line }) => line),
    own: entries.filter((entry) => !entry.kind.includes('EXTENSION') && (!fills(entry) || created.has(entry.what))).map(({ line }) => line),
    foreign: entries.filter((entry) => entry.kind === 'TABLE DATA' && !created.has(entry.what)).map(({ line }) => line),
    empty: entries.some(({ kind }) => kind === 'TABLE') && !entries.some(fills),
  }
}

/** The tables of extensions that have rows in the archive, such as a coordinate system somebody added to PostGIS. */
async function rowsOf(file: string, entries: string[], list: string): Promise<string[]> {
  if (entries.length === 0) return []
  writeFileSync(list, entries.join('\n'))
  const { stdout } = await runTool(['pg_restore', '--data-only', `--use-list=${list}`, '--file=-', file])
  return [...stdout.matchAll(/^COPY (.+?) \(.*FROM stdin;\n(?!\\\.)/gm)].map((match) => match[1]!)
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
          await lock?.release()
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
      const file = join(out, fileName(new Date(), schemaOnly))
      const partial = `${file}.partial`
      beginFile(partial)
      const failure = await dump(partial, schemaOnly)
      if (failure) {
        discard(partial)
        await closeDb()
        return failure
      }
      const manifest = await writeManifest(context, partial, file, { schemaOnly })
      renameSync(partial, file)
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
      // The role that runs `fellow migrate`: whoever restores owns the tables, and the one made for the copies would leave the
      // application without them.
      const database = process.env.DATABASE_URL
      if (!database) return failed('DATABASE_URL is not set.', 'Set it to the role that runs `fellow migrate`, which owns the tables.', EXIT.ENVIRONMENT)
      const place = placeOf(database)
      const problem = await directProblem()
      if (problem) return failed(problem, 'Nothing was changed. Set both to the database to restore, or leave the direct one empty: `DATABASE_DIRECT_URL= fellow restore ...`.', EXIT.ENVIRONMENT)
      if (!findApproval(context.root, 'backup.restore', target, restoreDigest(context.root, target, database)!)) {
        return {
          exitCode: EXIT.FAILED,
          diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Restoring "${target}" replaces the data of the database ${place} and needs a human approval, which is for this copy, this database and one time.`, suggestion: `Verify it with \`fellow backup:verify ${target}\`, then ask a person to run \`fellow approve backup.restore ${target}\`.`, data: { action: 'backup.restore', target, database: place } }],
        }
      }
      const url = process.env.DATABASE_DIRECT_URL || database
      const { address, env } = connection(url)
      const listing = await runTool(['pg_restore', '--list', file])
      if (listing.code !== 0) return failed(`pg_restore cannot read the archive: ${reason(listing.stderr)}`, unreadable(listing), listing.code === 127 ? EXIT.ENVIRONMENT : EXIT.FAILED)
      const { extensions, own, foreign, empty } = entriesOf(listing.stdout)
      if (empty) return failed('The copy has the tables without their rows: restoring it would empty the database.', 'Use a complete copy. To create the tables, run `fellow migrate`.')
      const scratch = mkdtempSync(join(tmpdir(), 'fellow-restore-'))
      let leftOut: string[] = []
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
          (await restore(own, ['--clean', '--if-exists'], 'Restore into an empty database and point the application to it. Over the one in use, DATABASE_URL must be the role that runs `fellow migrate`, which owns the tables, and nothing newer than the copy may refer to them.'))
        if (refused) return refused
        leftOut = await rowsOf(file, foreign, join(scratch, 'entries'))
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
      const diagnostics: Diagnostic[] = []
      if (leftOut.length > 0) {
        diagnostics.push({ id: 'FW-BACKUP-001', severity: 'warning', rule: 'backup', message: `The copy also has rows of tables that belong to extensions, and they were left out: ${leftOut.join(', ')}.`, suggestion: `Have the administrator of the database add the ones that are missing: \`pg_restore --data-only --table=<name> --file=- ${target}\` shows them.` })
      }
      try {
        useUpApproval(context.root, 'backup.restore', target)
      } catch (cause) {
        diagnostics.push({ id: 'FW-ENV-001', severity: 'warning', rule: 'environment-ready', message: `The approval was used, and could not be taken out of .fellow/approvals.json: ${(cause as Error).message}`, suggestion: 'Take it out by hand: it would let the same copy be restored again.' })
      }
      return { data: { restored: target, database: place, leftOut }, diagnostics, text: `${paint.green('Restored')} ${target} over the database ${place}. Run \`fellow doctor\`.` }
    },
  },
]
