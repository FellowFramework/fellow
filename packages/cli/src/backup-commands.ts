import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { FELLOW_VERSION, closeDb, dbHealth, getPool, type Diagnostic } from '@fellowframework/core'
import { backupState, connect, declaredOperations, durationMs, invalidOperations, loadProject, migrationStatus, openAlert, restoring, type Operations } from '@fellowframework/core/project'
import { findApproval, recordApproval, restoreDigest, useUpApproval, type Approval } from './agent/approvals'
import { addressOf, databaseId, directProblem, ownerProblem, placeOf } from './database-address'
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
  const address = addressOf(url)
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
  /** With `due`: the database that made it, and the only one that deletes it. */
  databaseId?: string
  database: string
  migrations: number | null
  fellow: string
  createdAt: string
}

type Kind = Pick<Manifest, 'schemaOnly' | 'due' | 'databaseId'>

/** Writes beside `path` what is known of the copy, which is still in `partial`: a copy with its own name has its manifest. */
async function writeManifest(context: CommandContext, partial: string, path: string, kind: Kind): Promise<Manifest> {
  const migrations = await loadProject(context.root).then((project) => migrationStatus(project, { readOnly: true })).then((states) => states.filter((s) => s.status === 'applied').length).catch(() => null)
  const manifest: Manifest = {
    file: basename(path),
    sha256: await sha256File(partial),
    bytes: statSync(partial).size,
    ...kind,
    database: addressOf(backupUrl()!).pathname.slice(1),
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
 * The first name from `at` on that no copy has: two applications may share the directory, and the minute of the cron. The
 * unfinished file takes it, as only one process can create that.
 */
export function reserve(out: string, at: Date, schemaOnly = false): { path: string; at: Date } {
  for (; ; at = new Date(at.getTime() + 1)) {
    const path = join(out, fileName(at, schemaOnly))
    try {
      mkdirSync(out, { recursive: true })
    } catch {
      return { path, at } // whoever writes the copy finds the same problem, and says it
    }
    try {
      writeFileSync(`${path}.partial`, '', { mode: 0o600, flag: 'wx' })
    } catch (cause) {
      if ((cause as { code?: string }).code === 'EEXIST') continue
      return { path, at }
    }
    if (!existsSync(path)) return { path, at }
    discard(`${path}.partial`)
  }
}

/**
 * One copy at a time, also when the cron calls again before a long one ends, and with another `key` one restore. The lock
 * belongs to a connection of its own, and leaves with the process, however it ends. It is asked for again every `pulse`
 * milliseconds: a firewall or the server closes a connection that says nothing for the hours a copy may take. If another
 * process gets it in between, that one discards the unfinished file of this one, which then fails.
 */
export async function hold(pulse = 20_000, key = 'fellow_backups'): Promise<{ release(): Promise<void> } | null> {
  const client = connect(process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL!, { max: 1, idleTimeout: 0, maxLifetime: 0, connectionTimeout: 10 })
  const take = async () => ((await client`select pg_try_advisory_lock(hashtext(${key})) as held`) as { held: boolean }[])[0]!.held
  // With a limit: on a connection that went silent, the last question never has an answer.
  const close = () => client.close({ timeout: 5 })
  const held = await take().catch(async (cause) => {
    await close()
    throw cause
  })
  if (!held) {
    await close()
    return null
  }
  const timer = setInterval(() => void take().catch(() => undefined), pulse)
  return {
    async release() {
      clearInterval(timer)
      await close()
    },
  }
}

/**
 * Reads the whole archive, and looks in it for the record written just before it was made: the copy is of this database,
 * and of now.
 */
async function unusable(path: string, file: string, self: string): Promise<CommandResult | null> {
  const whole = await runTool(['pg_restore', `--file=${devNull}`, path])
  if (whole.code !== 0) return failed(`pg_restore cannot read the copy: ${reason(whole.stderr)}`, 'Look at the disk where the copies are written.')
  const own = await runTool(['pg_restore', '--data-only', '--table=fellow_backups', '--file=-', path])
  if (own.stdout.includes(`${file}\t${self}\t`)) return null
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

/** Makes the copy `path` with its manifest, or leaves nothing of it. `check` says why one is not good. */
async function writeCopy(context: CommandContext, path: string, kind: Kind, check?: (partial: string) => Promise<CommandResult | null>): Promise<Manifest | CommandResult> {
  const partial = `${path}.partial`
  let failure: CommandResult | null
  try {
    mkdirSync(dirname(path), { recursive: true })
    beginFile(partial)
    failure = (await dump(partial, kind.schemaOnly)) ?? (check ? await check(partial) : null)
    if (!failure) {
      const manifest = await writeManifest(context, partial, path, kind)
      renameSync(partial, path)
      return manifest
    }
  } catch (cause) {
    failure = failed(`The copy could not be kept: ${(cause as Error).message}`, 'Look at the disk where the copies are written.')
  }
  discard(partial, `${path}.json`)
  return failure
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
  /** How long ago it was made, in milliseconds. */
  age: number
}

interface Compared {
  /** The copies of this database that are in the directory. */
  there: Kept[]
  /** The ones that disappeared before their time. Whoever tells of them records that they left. */
  lost: Omit<Kept, 'age'>[]
  /** How many copies in the directory another database made with `--due`. */
  others: number
}

/**
 * Compares the copies recorded with the directory, which is what counts: the application can write in the table, and a
 * restored database has the table of another day, or of the database it came from, whose copies are not its own. Corrects
 * the table. Whoever calls it holds the lock.
 */
async function compare(out: string, keep: number, now: Date, self: string): Promise<Compared> {
  const rows = (await getPool()`
    select id, file, database_id as "databaseId", bytes::float8 as bytes, started_at as "startedAt", verified_at is not null as verified, removed_at is not null as removed
    from fellow_backups where verified_at is not null or finished_at is null order by id`) as { id: string; file: string; databaseId: string | null; bytes: number | null; startedAt: Date; verified: boolean; removed: boolean }[]
  const there: Kept[] = []
  const lost: Compared['lost'] = []
  for (const row of rows) {
    // Only a name is taken from the table, and only one that `--due` writes: nothing else in the disk is ever touched.
    const name = basename(row.file)
    const made = madeAt(name)
    const age = made ? now.getTime() - made.getTime() : 0
    const manifest = made && intact(out, name)
    if ((manifest ? manifest.databaseId : (row.databaseId ?? self)) !== self) {
      if (row.removed) continue
      await getPool()`
        update fellow_backups set removed_at = now(), finished_at = coalesce(finished_at, now()), error = case when verified_at is null then 'It is a copy of another database.' end where id = ${row.id}`
    } else if (manifest) {
      there.push({ id: row.id, name, age })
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
      // An older one had left in its time, and is here because the database was restored.
      if (age > keep) await leave(row.id)
      else lost.push({ id: row.id, name })
    }
  }
  return { there, lost, others: madeIn(out).filter(({ databaseId }) => databaseId !== self).length }
}

/** The manifests of the copies `--due` made in this directory, whoever called it. None in one that cannot be read. */
function madeIn(out: string): Manifest[] {
  try {
    return readdirSync(out).flatMap((name) => (madeAt(name) && intact(out, name)) || [])
  } catch {
    return []
  }
}

/** Records that a copy is no longer in the directory. */
const leave = (id: string) => getPool()`update fellow_backups set removed_at = now() where id = ${id}`

/** Deletes copies, after a newer one was verified. */
async function remove(out: string, copies: Kept[]): Promise<{ removed: string[]; stuck: string[] }> {
  const removed: string[] = []
  const stuck: string[] = []
  for (const { id, name } of copies) {
    // Recorded first: a process that stops half way leaves a file, which the next one finds and deletes.
    await leave(id)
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

/** Makes the copy, verifies it and records how it ended. `now` is the time of the database, and so is the one in its name. */
async function copyNow(context: CommandContext, out: string, now: Date, self: string): Promise<{ path: string; bytes: number; sha256: string } | CommandResult> {
  const { path, at } = reserve(out, now)
  const file = basename(path)
  await getPool()`insert into fellow_backups (file, database_id, started_at) values (${file}, ${self}, ${at})`.catch((cause) => {
    discard(`${path}.partial`)
    throw cause
  })
  const copy = await writeCopy(context, path, { schemaOnly: false, due: true, databaseId: self }, (partial) => unusable(partial, file, self))
  if (!('sha256' in copy)) {
    // With the database away too, the next call finds an attempt without an end.
    await getPool()`update fellow_backups set finished_at = now(), error = ${copy.diagnostics![0]!.message} where file = ${file}`.catch(() => undefined)
    return copy
  }
  // From here on it is a verified copy, whatever happens to its record, which a restore in the meantime takes away.
  const { bytes, sha256 } = copy
  const unrecorded = await insist(async () => {
    const recorded = (await getPool()`update fellow_backups set finished_at = now(), verified_at = now(), bytes = ${bytes}, sha256 = ${sha256}, error = null where file = ${file} returning id`) as unknown[]
    if (recorded.length === 0) await getPool()`insert into fellow_backups (file, database_id, bytes, sha256, started_at, finished_at, verified_at) values (${file}, ${self}, ${bytes}, ${sha256}, ${at}, now(), now())`
  })
  if (unrecorded) return failed(`The copy ${file} was made and verified, and could not be recorded: ${unrecorded.message}`, 'The copy is good, and the next `fellow backup --due` records it. See why the database was away.')
  return { path, bytes, sha256 }
}

/** Two clocks further apart than this do not agree on how old a copy is. */
const APART = 5 * 60_000

async function backupIfDue(context: CommandContext, operations: Operations): Promise<CommandResult> {
  const out = resolve(context.root, String(context.flags.out ?? 'backups'))
  const keep = durationMs(operations.backup!.keep)
  const self = await databaseId()
  // The clock of the database, for every machine that makes copies of it, or reads how old they are.
  const [{ now }] = (await getPool()`select now() as now`) as [{ now: Date }]
  const here = new Date()
  const { there, lost: gone, others } = await compare(out, keep, now, self)
  const lost = gone.map(({ name }) => name)
  const diagnostics: Diagnostic[] = []
  const problem = (message: string, suggestion: string) => diagnostics.push({ id: 'FW-BACKUP-002', severity: 'error', rule: 'backup-kept', message, suggestion })
  /** For whoever reads what the cron says, and for the addresses in `alerts`. */
  const tell = async (name: string, title: string, message: string, suggestion: string) => {
    problem(message, suggestion)
    if (operations.alerts) await openAlert({ name, title, detail: message, action: suggestion })
  }
  if (lost.length > 0) {
    const message = `${lost.length === 1 ? 'A verified copy is' : `${lost.length} verified copies are`} no longer in ${out} as it was left: ${lost.join(', ')}.`
    await tell('backup:lost', 'A copy of the database disappeared', message, 'See whether the directory outlives the container that writes in it, and who else changes it. To take copies to another machine, copy them and leave these.')
    // After it was told: a process that stops before leaves it to the next one.
    for (const { id } of gone) await leave(id)
  }
  const state = await backupState(operations)
  const theirs = others === 0 ? '' : ` ${others} in the directory ${others === 1 ? 'is a copy' : 'are copies'} of another database, and it is for that one, or a person, to delete ${others === 1 ? 'it' : 'them'}.`
  if (state.last && now.getTime() < state.dueAt.getTime()) {
    return { exitCode: diagnostics.length > 0 ? EXIT.FAILED : EXIT.OK, diagnostics, data: { due: false, last: state.last, lost, others, dueAt: state.dueAt }, text: `Not due: the newest verified copy is from ${minute(state.last.startedAt)}, and the next one is due from ${minute(state.dueAt)}.${theirs}` }
  }
  const refused = await cannotCopy(false)
  if (refused) return { ...refused, diagnostics: [...diagnostics, ...refused.diagnostics!] }
  const copy = await copyNow(context, out, now, self)
  if (!('path' in copy)) return { ...copy, diagnostics: [...diagnostics, ...copy.diagnostics!] }
  let old = there.filter(({ age }) => age > keep)
  const unsure = 'No old copy of the database was deleted'
  if (Math.abs(now.getTime() - here.getTime()) > APART) {
    await tell('backup:clock', unsure, `It is ${minute(here)} on this machine and ${minute(now)} in the database, so no copy was deleted: one of the two clocks is wrong.`, 'Set the clocks. The next copy deletes the ones whose time passed.')
    old = []
  } else if (old.length > 0 && old.length === there.length) {
    await tell('backup:clock', unsure, `Every earlier copy is older than ${operations.backup!.keep}, and none was deleted: a clock that jumped looks the same.`, 'See whether the date of this machine is right, and why no copy was made for so long. The next copy deletes them.')
    old = []
  }
  const { removed, stuck } = await remove(out, old)
  if (stuck.length > 0) problem(`Older than ${operations.backup!.keep}, and could not be deleted from ${out}: ${stuck.join(', ')}.`, 'Look at who owns the files. The next copy tries again.')
  const { kept, dueAt } = await backupState(operations)
  const path = relative(context.root, copy.path)
  return {
    exitCode: diagnostics.length > 0 ? EXIT.FAILED : EXIT.OK,
    diagnostics,
    data: { due: true, file: basename(copy.path), path, bytes: copy.bytes, sha256: copy.sha256, removed, lost, others, kept, dueAt },
    text: `${paint.green('Backup written and verified')} ${path} (${copy.bytes} bytes)${removed.length ? `; ${removed.length} older than ${operations.backup!.keep} deleted` : ''}. The next one is due from ${minute(dueAt)}.${theirs}`,
  }
}

/**
 * The entries of an archive, by what may be done with them. An extension that is there stays as it is, for it may belong to
 * the administrator, and so do its tables, such as `spatial_ref_sys` of PostGIS: the archive fills them and does not create
 * them (`foreign`). The rest is the application's.
 */
function entriesOf(listing: string): { extensions: string[]; own: string[]; foreign: string[]; empty: boolean; twoRoles: boolean } {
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
    // What `fellow migrate` leaves in force for the tables to come, when another role owns them.
    twoRoles: /^\d+; \d+ \d+ DEFAULT ACL - DEFAULT PRIVILEGES FOR TABLES /m.test(listing),
  }
}

/**
 * The schemas an archive puts extensions in, with their entries in its listing, which does not say where an extension goes:
 * `creation` has the commands that pg_restore would run for them. Such a schema stays as the extension does, for neither can
 * be dropped without the other.
 */
function homesOf(creation: string, listing: string): { name: string; entries: string[] }[] {
  const written = new Set([...creation.matchAll(/^CREATE EXTENSION .* WITH SCHEMA (.+);$/gm)].map((match) => match[1]!))
  written.delete('public') // it is in every database, and pg_restore does not drop it
  return [...written].map((identifier) => {
    const name = identifier.startsWith('"') ? identifier.slice(1, -1).replaceAll('""', '"') : identifier
    const starts = [`SCHEMA - ${name} `, ...['COMMENT', 'ACL', 'SECURITY LABEL'].map((kind) => `${kind} - SCHEMA ${identifier} `)]
    return { name, entries: listing.split('\n').filter((line) => starts.some((start) => line.replace(/^\d+; \d+ \d+ /, '').startsWith(start))) }
  })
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
      const { path: file } = reserve(resolve(context.root, String(context.flags.out ?? 'backups')), new Date(), schemaOnly)
      const manifest = await writeCopy(context, file, { schemaOnly })
      await closeDb()
      if (!('sha256' in manifest)) return manifest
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
      if (!database) return failed('DATABASE_URL is not set.', 'Set it to the role of the application, and FELLOW_MIGRATE_DATABASE_URL to the one that owns the tables, if there is one.', EXIT.ENVIRONMENT)
      const place = placeOf(database)
      const owner = process.env.FELLOW_MIGRATE_DATABASE_URL
      const wrong = owner ? await ownerProblem() : await directProblem({ sameRole: true })
      if (wrong) return failed(wrong, owner ? 'Nothing was changed. Set FELLOW_MIGRATE_DATABASE_URL to the role that owns the tables of DATABASE_URL, without the pooler.' : 'Nothing was changed. Set both to the database to restore, with the role that runs `fellow migrate`, or leave the direct one empty: `DATABASE_DIRECT_URL= fellow restore ...`.', EXIT.ENVIRONMENT)
      const digest = restoreDigest(context.root, target, database)!
      const approved = () => findApproval(context.root, 'backup.restore', target, digest)
      const notApproved: CommandResult = {
        exitCode: EXIT.FAILED,
        diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Restoring "${target}" replaces the data of the database ${place} and needs a human approval, which is for this copy, this database and one time.`, suggestion: `Verify it with \`fellow backup:verify ${target}\`, then ask a person to run \`fellow approve backup.restore ${target}\`.`, data: { action: 'backup.restore', target, database: place } }],
      }
      if (!approved()) return notApproved
      const { address, env } = connection(owner || process.env.DATABASE_DIRECT_URL || database)
      const listing = await runTool(['pg_restore', '--list', file])
      if (listing.code !== 0) return failed(`pg_restore cannot read the archive: ${reason(listing.stderr)}`, unreadable(listing), listing.code === 127 ? EXIT.ENVIRONMENT : EXIT.FAILED)
      const { extensions, own, foreign, empty, twoRoles } = entriesOf(listing.stdout)
      if (empty) return failed('The copy has the tables without their rows: restoring it would empty the database.', 'Use a complete copy. To create the tables, run `fellow migrate`.')
      const scratch = mkdtempSync(join(tmpdir(), 'fellow-restore-'))
      const list = join(scratch, 'entries')
      let leftOut: string[] = []
      let lock: Awaited<ReturnType<typeof hold>> = null
      /** Null when it worked. */
      const restore = async (approval: Approval, entries: string[], options: string[], suggestion: string) => {
        writeFileSync(list, entries.join('\n'))
        const to = (...target: string[]) => ['pg_restore', ...options, '--no-owner', '--single-transaction', `--use-list=${list}`, ...target, file]
        let result = await runTool(to('--dbname', address), env)
        // Only the name: the rest of the message is in the language of the server.
        if (result.stderr.includes('transaction_timeout')) result = await throughPsql(to('--file=-'), address, env)
        if (result.code === 0) return null
        const { code, stderr } = result
        // One transaction: an error undoes it. Only a tool that was killed, or that lost the server at the end, does not know.
        const undone = !options.includes('--clean') || code === 127 || code === 3 || (code === 1 && !stderr.includes('could not commit'))
        if (!undone) return failed(`The restore was interrupted, and may have replaced the data: ${reason(stderr) || `exit ${code}`}`, 'Look at the database first. Another restore needs another approval.')
        try {
          recordApproval(context.root, approval)
        } catch {
          // Then a person approves it again.
        }
        const message = `The restore failed, and no data was changed: ${reason(stderr)}`
        return code === 127 ? failed(message, INSTALL, EXIT.ENVIRONMENT) : failed(message, suggestion)
      }
      try {
        writeFileSync(list, extensions.join('\n'))
        const homes = extensions.length > 0 ? homesOf((await runTool(['pg_restore', `--use-list=${list}`, '--file=-', file])).stdout, listing.stdout) : []
        let there: string[]
        try {
          lock = await hold(undefined, 'fellow_restore')
          there = ((await getPool()`select nspname as name from pg_namespace`) as { name: string }[]).map(({ name }) => name)
        } catch (cause) {
          return failed(`The database ${place} did not answer: ${(cause as Error).message}`, 'Nothing was changed. Check that PostgreSQL is running and DATABASE_URL is correct.', EXIT.ENVIRONMENT)
        }
        if (!lock) return failed(`Another \`fellow restore\` is replacing the data of the database ${place}.`, 'Nothing was changed by this one. Wait for the other to end.')
        // Asked again now that nobody else restores, and used up before the first write: whatever happens next, it was for
        // one time.
        const approval = approved()
        if (!approval) return notApproved
        try {
          useUpApproval(context.root, 'backup.restore', target)
        } catch (cause) {
          return failed(`The approval could not be taken out of .fellow/approvals.json, and would serve again: ${(cause as Error).message}`, 'Nothing was changed. Run it where that file can be written.', EXIT.ENVIRONMENT)
        }
        const missing = homes.filter(({ name }) => !there.includes(name)).flatMap(({ entries }) => entries)
        const theirs = homes.flatMap(({ entries }) => entries)
        // Without --clean: one that is missing is created, and one that is there is not touched.
        const refused = await restoring(
          async () =>
            (extensions.length > 0 ? await restore(approval, [...missing, ...extensions], [], 'Have the administrator of the database install the extensions the copy uses, and try again.') : null) ??
            (await restore(approval, own.filter((line) => !theirs.includes(line)), ['--clean', '--if-exists'], 'Restore into an empty database and point the application to it. Over the one in use, the role has to be the one that runs `fellow migrate`, which owns the tables, and nothing newer than the copy may refer to them.')),
          (problem) => problem === null && twoRoles,
        )
        if (refused) return refused
        leftOut = await rowsOf(file, foreign, list)
      } finally {
        rmSync(scratch, { recursive: true, force: true })
        await lock?.release()
        await closeDb()
      }
      const diagnostics: Diagnostic[] = []
      if (leftOut.length > 0) {
        diagnostics.push({ id: 'FW-BACKUP-001', severity: 'warning', rule: 'backup', message: `The copy also has rows of tables that belong to extensions, and they were left out: ${leftOut.join(', ')}.`, suggestion: `Have the administrator of the database add the ones that are missing: \`pg_restore --data-only --table=<name> --file=- ${target}\` shows them.` })
      }
      return { data: { restored: target, database: place, leftOut }, diagnostics, text: `${paint.green('Restored')} ${target} over the database ${place}. Run \`fellow doctor\`.` }
    },
  },
]
