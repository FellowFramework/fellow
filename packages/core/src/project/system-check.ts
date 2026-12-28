import { join } from 'node:path'
import type { ReservedSQL } from 'bun'
import type { z } from 'zod'
import { dbHealth, getPool } from '../db'
import type { Diagnostic } from '../diagnostics'
import { durableConsumer, loadModuleListeners } from '../event'
import type { Project } from './discovery'
import { loadFile } from './files'
import { migrationStatus, orderedMigrations } from './migrations'
import { operationsDiagnostics } from './operations'
import { databaseSchemaReport, type DatabaseSchemaReport, type RlsPolicySchema } from './schema'
import { carriesTenant, inTenant, onlyItsColumns, writtenStructure } from './references'
import { NOTHING_RAN } from './sql-analysis'
import { columnsQuery, isSingleStatement, mainStatement, singleStatement, sqlWords, tablesIn } from './sql-shape'

/** How the driver sends a value: with a type, or `inferred` by PostgreSQL from the query. `unknown`: the code does not say. */
export type SentAs = 'boolean' | 'integer' | 'bigint' | 'inferred' | 'unknown'

/** What the driver returns for a column. */
export type ValueKind = 'boolean' | 'number' | 'string' | 'date' | 'array'

export interface RowField {
  name: string
  optional: boolean
  /** The type as the code writes it. */
  type: string
  /** Kinds of value the type can hold. */
  accepts: ValueKind[]
}

export interface CodeQuery {
  /** Relative to the project root. */
  file: string
  line: number
  /** What PostgreSQL receives, with `$1`, `$2` where the code puts values. */
  text: string
  values: SentAs[]
  /** The columns its row type promises. */
  row?: RowField[]
}

export interface CodeEntry {
  kind: 'route' | 'page' | 'schedule' | 'job' | 'workflow'
  /** `GET /api/records/documents`, or the name of the schedule, job or workflow. */
  name: string
  module: string
  file: string
  /** It starts inside a tenant. */
  tenant: boolean
  queries: {
    /** Position in `SystemCode.queries`. */
    query: number
    /** The entry starts inside a tenant, or a function on the way opens one. */
    inTenant: boolean
    /** Functions between the entry and the query. */
    path: string[]
  }[]
  /** Work it sets in motion. */
  starts: { kind: 'job' | 'workflow' | 'event'; name: string }[]
}

/** What the application asks of the database, as `fellow check` reads it from the code. */
export interface SystemCode {
  queries: CodeQuery[]
  /** Calls of `query()` whose text is put together at run time. */
  dynamic: { file: string; line: number }[]
  entries: CodeEntry[]
  /** Names each module gives to values, outside its contracts: `{ ...row, rules: parse(row.rules_json) }`, `… as rules`. */
  given: Map<string, ReadonlySet<string>>
  /** Contracts and listeners that were not read: `tsconfig.json` leaves the file out, or it has no `export default` of its own. */
  unread: string[]
}

export interface SystemReport {
  diagnostics: Diagnostic[]
  /**
   * Queries PostgreSQL accepted (`checked`) and refused, and the ones nobody judged: `undecided` (a refusal that may be
   * about a value of unknown type, or about the moment), `commands` (`set`, several statements in one text) and
   * `dynamic` (text put together at run time).
   */
  queries: { checked: number; refused: number; undecided: number; commands: number; dynamic: number }
  /** Row types compared with the columns, of the ones the code writes. */
  rows: { typed: number; compared: number }
  /** Routes, pages and schedules without a tenant whose calls were followed to the tables. */
  withoutTenant: number
  /** Jobs and workflows waiting in the queue that were compared with the code. */
  waiting: number
  /** Tables with row-level security enabled, forced and tied to the tenant, by the catalog. Null without a database. */
  isolated: string[] | null
  /** What was left out, and why. Empty for an application that keeps nothing in a database. */
  notVerified: { rules: string[]; reason: string }[]
  ms: number
}

const CODE_RULES = ['FW-SQL-001', 'FW-SQL-002', 'FW-ROUTE-013', 'FW-ENTITY-002']
const DATABASE_RULES = ['FW-SQL-001', 'FW-SQL-002', 'FW-SQL-003', 'FW-SQL-008', 'FW-SQL-009', 'FW-SQL-010', 'FW-SQL-011', 'FW-ENTITY-002', 'FW-ENTITY-003', 'FW-JOB-002', 'FW-JOB-003']
/** A database that answers slowly (another continent, a busy server) must not hold `fellow check` for minutes. */
const LIMIT_MS = 15_000

/**
 * Crosses what the code asks with what the database has, in a read-only session. Queries are prepared and planned, not
 * run; the ones with a row type are asked for their columns with `limit 0`, which returns before reading a table. The
 * only rows read are the jobs and workflows that wait in the queue. `code` is null, with the reason, when the code
 * could not be read.
 */
export async function checkSystem(project: Project, code: SystemCode | null, reason = ''): Promise<SystemReport> {
  const started = performance.now()
  const report: SystemReport = {
    diagnostics: [],
    queries: { checked: 0, refused: 0, undecided: 0, commands: 0, dynamic: code?.dynamic.length ?? 0 },
    rows: { typed: code?.queries.filter((query) => query.row).length ?? 0, compared: 0 },
    withoutTenant: 0,
    waiting: 0,
    isolated: null,
    notVerified: [],
    ms: 0,
  }
  const moduleOf = (file: string) => /^modules\/([^/]+)\//.exec(file)?.[1]
  const add = (diagnostic: Diagnostic) => {
    const module = diagnostic.module ?? (diagnostic.file ? moduleOf(diagnostic.file) : undefined)
    report.diagnostics.push(module ? { ...diagnostic, module } : diagnostic)
  }
  const operations = await operationsDiagnostics(project)
  operations.diagnostics.forEach(add)
  report.notVerified.push(...operations.notVerified)
  const usesDatabase = !!code?.queries.length || project.modules.some((module) => module.migrations.length + module.entities.length + module.jobs.length + module.workflows.length > 0)
  if (!usesDatabase) return report
  if (!code) report.notVerified.push({ rules: CODE_RULES, reason })
  else if (code.unread.length > 0) report.notVerified.push({ rules: CODE_RULES, reason: `${code.unread.length} file(s) of the modules were not read (${code.unread[0]!}): \`tsconfig.json\` has to include them, each with its own \`export default\`` })

  let schema: DatabaseSchemaReport | null = null
  let missing = await databaseMissing(project)
  if (!missing) {
    try {
      schema = await databaseSchemaReport(project)
      report.isolated = schema.tables.filter(({ hasTenantId, rls }) => hasTenantId && rls.enabled && rls.forced && rls.tenantPolicy).map((table) => table.name)
      await readOnly(async (connection) => {
        if (code) await checkQueries(connection, code, report, add, started + LIMIT_MS)
        await checkIndexes(connection, project, code, add)
        await checkStructure(connection, project, add)
        if (code) checkEntities(project, code, schema!, add)
        await checkSearch(connection, project, add)
        report.waiting = await checkWaiting(connection, project, add, { registeredOnly: true })
      })
    } catch (cause) {
      missing = `the database stopped answering (${(cause as Error).message})`
    }
  }
  if (missing) checkWrittenReferences(project, add)
  if (missing) report.notVerified.push({ rules: code ? DATABASE_RULES : DATABASE_RULES.filter((rule) => !CODE_RULES.includes(rule)), reason: missing })
  if (code) checkTenants(code, schema ? isolationOf(schema) : isolationWritten(project), report, add)
  report.ms = Math.round(performance.now() - started)
  return report
}

/** One connection that cannot write and does not wait for locks, as it was before when it goes back to the pool. */
async function readOnly<T>(work: (connection: ReservedSQL) => Promise<T>): Promise<T> {
  const connection = await getPool().reserve()
  try {
    await connection.unsafe("set default_transaction_read_only = on; set statement_timeout = '10s'; set lock_timeout = '2s'").simple()
    return await work(connection)
  } finally {
    await connection.unsafe('reset default_transaction_read_only; reset statement_timeout; reset lock_timeout; reset plan_cache_mode').simple().catch(() => undefined)
    connection.release()
  }
}

/** Why the database cannot be compared with the code, or null when it can. */
async function databaseMissing(project: Project): Promise<string | null> {
  if (!process.env.DATABASE_URL) return 'DATABASE_URL is not set'
  const health = await dbHealth()
  if (!health.ok) return `the database did not answer (${health.error})`
  try {
    const states = await migrationStatus(project, { readOnly: true })
    const pending = states.filter((state) => state.status === 'pending' || state.status === 'changed').length
    if (pending > 0) return `${pending} migration(s) are not applied to this database as written: run \`fellow migrate\``
    // A module that was removed leaves its migrations and tables behind, which this code never mentions.
    const migrations = orderedMigrations(project)
    const modules = new Set(migrations.map((migration) => migration.module))
    const known = new Set(migrations.map((migration) => `${migration.module}/${migration.name}`))
    // One that was recorded with only comments, and that somebody deleted since, made nothing.
    const applied = (await getPool()`select module, name from fellow_migrations as ran where to_jsonb(ran) ->> 'statements' is distinct from ${NOTHING_RAN}`) as { module: string; name: string }[]
    const ahead = applied.filter((row) => modules.has(row.module) && !known.has(`${row.module}/${row.name}`))
    if (ahead.length > 0) return `the database has ${ahead.length} migration(s) this code does not have (${ahead[0]!.module}/${ahead[0]!.name})`
  } catch (cause) {
    return `the migrations of this database could not be read (${(cause as Error).message})`
  }
  return null
}

// ── Queries and row types ──────────────────────────────────────────────

interface PostgresError {
  errno?: string
  message: string
  hint?: string
  position?: string
}

const PG_TYPE: Record<SentAs, string> = { boolean: 'boolean', integer: 'integer', bigint: 'bigint', inferred: 'unknown', unknown: 'unknown' }
/** Refusals about types: with a value whose type the code does not say, they may be about the value and not the query. */
const ABOUT_TYPES = new Set(['42883', '42725', '42804', '42846', '42P18', '42P08', '22P02'])
/** Classes of errors that come from the statement itself. Anything else (a lock, a timeout, a privilege) is about the moment. */
const ABOUT_THE_QUERY = /^(?:42|3F|22|0A)/
const NO_PRIVILEGE = '42501'
const NO_TABLE = '42P01'

async function checkQueries(connection: ReservedSQL, code: SystemCode, report: SystemReport, add: (diagnostic: Diagnostic) => void, deadline: number): Promise<void> {
  const ask = async (text: string): Promise<{ result: { columns?: { name: string; type: number }[] } } | { refusal: PostgresError }> => {
    try {
      return { result: (await connection.unsafe(text)) as never }
    } catch (cause) {
      return { refusal: cause as PostgresError }
    }
  }
  await connection.unsafe('set plan_cache_mode = force_generic_plan')
  const types = new Map(((await connection`
    select t.oid::int as oid, t.typcategory as category, format_type(t.oid, null) as name from pg_type t where t.typrelid = 0`) as { oid: number; category: string; name: string }[]).map((type) => [type.oid, type]))
  // Tables that only exist while the application runs cannot be known here.
  const temporary = new Set(code.queries.flatMap((query) => [...query.text.matchAll(/\bcreate\s+(?:(?:global|local)\s+)?(?:temp|temporary|unlogged)?\s*table\s+(?:if\s+not\s+exists\s+)?"?(\w+)/gi)].map((match) => match[1]!.toLowerCase())))

  const prepared: string[] = []
  /** Prepares `text` with the types the driver sends. `execute` runs it, or explains it, with every value null. */
  const prepare = async (sent: string[], text: string) => {
    const name = `fellow_check_${prepared.length + 1}`
    const prefix = `prepare ${name}${sent.length ? `(${sent.join(', ')})` : ''} as `
    const answer = await ask(prefix + text)
    if ('refusal' in answer) return { ...answer, at: answer.refusal.position ? Number(answer.refusal.position) - 1 - prefix.length : 0 }
    prepared.push(name)
    return { execute: `execute ${name}${sent.length ? `(${sent.map(() => 'null').join(', ')})` : ''}` }
  }

  for (const [index, query] of code.queries.entries()) {
    if (performance.now() > deadline) {
      report.notVerified.push({ rules: ['FW-SQL-001', 'FW-SQL-002'], reason: `the database answers slowly: ${code.queries.length - index} of ${code.queries.length} queries were left out after ${LIMIT_MS / 1000} seconds` })
      break
    }
    const words = sqlWords(query.text)
    if (!mainStatement(words) || !isSingleStatement(words)) {
      report.queries.commands++
      continue
    }
    const text = singleStatement(query.text)
    // Some refusals, like an `on conflict` without a unique index, only show up in the plan. `explain` plans the
    // statement and does not run it.
    const checked = await prepare(query.values.map((value) => PG_TYPE[value]), text)
    const planned = 'refusal' in checked ? checked : await ask(`explain ${checked.execute}`)
    if ('refusal' in planned) {
      const { errno = '', message, hint } = planned.refusal
      const table = errno === NO_TABLE ? /"(?:\w+\.)?(\w+)"/.exec(message)?.[1] : undefined
      const undecided = !ABOUT_THE_QUERY.test(errno) || errno === NO_PRIVILEGE || (table && temporary.has(table)) || (ABOUT_TYPES.has(errno) && query.values.includes('unknown'))
      if (undecided) {
        report.queries.undecided++
        continue
      }
      report.queries.refused++
      add({
        id: 'FW-SQL-001',
        severity: 'error',
        rule: 'query-accepted-by-postgresql',
        file: query.file,
        line: query.line + linesBefore(query.text, 'refusal' in checked ? checked.at : 0),
        message: `PostgreSQL refuses this query: ${message}.`,
        suggestion: hint ?? 'Fix the query, or add the migration it depends on and run `fellow migrate`.',
        data: { code: errno, query: compact(text) },
      })
      continue
    }
    report.queries.checked++
    if (query.row) await compareRow(query, query.row)
  }
  // By name: `deallocate all` would take the driver's own statements with them.
  if (prepared.length > 0) await connection.unsafe(prepared.map((name) => `deallocate ${name}`).join('; ')).simple()

  async function compareRow(query: CodeQuery, row: RowField[]): Promise<void> {
    const asked = columnsQuery(query.text)
    if (!asked) return
    // A value left out with the clause it was in still needs a type.
    const empty = await prepare(query.values.map((value, index) => (new RegExp(String.raw`\$${index + 1}(?!\d)`).test(asked) ? PG_TYPE[value] : 'text')), asked)
    if ('refusal' in empty) return
    const answer = await ask(empty.execute)
    if ('refusal' in answer || !answer.result.columns) return
    report.rows.compared++
    const columns = new Map(answer.result.columns.map((column) => [column.name, column.type]))
    const absent = row.filter((field) => !field.optional && !columns.has(field.name))
    const wrong = row.flatMap((field) => {
      const type = types.get(columns.get(field.name) ?? -1)
      const kind = type && kindOf(type)
      return kind && !field.accepts.includes(kind) ? [{ field, type, kind }] : []
    })
    if (absent.length === 0 && wrong.length === 0) return
    const parts = [
      ...(absent.length ? [`promises ${list(absent.map((field) => field.name))}, which the query does not return`] : []),
      ...wrong.map(({ field, type, kind }) => `says \`${field.name}\` is \`${field.type}\`, and the column is ${type.name}, which arrives as ${ARRIVES[kind]}`),
    ]
    add({
      id: 'FW-SQL-002',
      severity: 'warning',
      rule: 'row-type-matches-columns',
      file: query.file,
      line: query.line,
      message: `The row type ${parts.join('; it ')}.`,
      suggestion: absent.length ? 'Select the columns, or promise only the ones the query returns (`Pick<Row, …>`).' : 'Fix the type, or cast the column in SQL (`count(*)::int`).',
      data: { missing: absent.map((field) => field.name), different: wrong.map(({ field, type }) => ({ field: field.name, type: field.type, column: type.name })) },
    })
  }
}

const compact = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 300)
const linesBefore = (text: string, position: number) => text.trimStart().slice(0, Math.max(0, position)).split('\n').length - 1 + (text.slice(0, text.length - text.trimStart().length).split('\n').length - 1)
const list = (names: string[]) => names.map((name) => `\`${name}\``).join(', ')
const ARRIVES: Record<ValueKind, string> = { boolean: 'a boolean', number: 'a number', string: 'a string', date: 'a Date', array: 'an array' }

/** What the Bun driver returns for a type, or null for one it does not matter to compare (`jsonb`, `bytea`). */
function kindOf({ category, name }: { category: string; name: string }): ValueKind | null {
  if (category === 'A') return 'array'
  if (name === 'boolean') return 'boolean'
  if (['smallint', 'integer', 'oid', 'real', 'double precision'].includes(name)) return 'number'
  if (['date', 'timestamp without time zone', 'timestamp with time zone'].includes(name)) return 'date'
  // 64-bit integers and `numeric` do not fit a JavaScript number, so they arrive as text.
  return ['json', 'jsonb', 'bytea'].includes(name) || category === 'P' || category === 'X' ? null : 'string'
}

// ── Indexes that row-level security leaves unused ──────────────────────

/**
 * Under row-level security, PostgreSQL uses an operator as an index condition only when its function is `LEAKPROOF`:
 * any other could show a row to the query before the policy hides it. No operator of a GIN, GiST or BRIN index on
 * text, `tsvector`, arrays or shapes is, so such an index is never used to filter.
 */
async function checkIndexes(connection: ReservedSQL, project: Project, code: SystemCode | null, add: (diagnostic: Diagnostic) => void): Promise<void> {
  const rows = (await connection`
    select t.relname as table, i.relname as index, am.amname as method,
      exists (
        select 1 from unnest(ix.indclass::oid[]) as k(class)
        join pg_opclass oc on oc.oid = k.class
        join pg_amop ao on ao.amopfamily = oc.opcfamily and ao.amopmethod = i.relam and ao.amoppurpose = 's'
        join pg_operator op on op.oid = ao.amopopr
        join pg_proc fn on fn.oid = op.oprcode and fn.proleakproof
      ) as filters,
      exists (
        select 1 from unnest(ix.indclass::oid[]) as k(class)
        join pg_opclass oc on oc.oid = k.class
        join pg_amop ao on ao.amopfamily = oc.opcfamily and ao.amopmethod = i.relam and ao.amoppurpose = 's'
      ) as searches,
      array(
        select distinct op.oprname::text from unnest(ix.indclass::oid[]) as k(class)
        join pg_opclass oc on oc.oid = k.class
        join pg_amop ao on ao.amopfamily = oc.opcfamily and ao.amopmethod = i.relam and ao.amoppurpose = 'o'
        join pg_operator op on op.oid = ao.amopopr
      ) as orders
    from pg_index ix
    join pg_class i on i.oid = ix.indexrelid
    join pg_am am on am.oid = i.relam
    join pg_class t on t.oid = ix.indrelid
    join pg_namespace n on n.oid = t.relnamespace and n.nspname = current_schema()
    where t.relrowsecurity and t.relforcerowsecurity and am.amname <> 'btree'
      and not ix.indisunique and not ix.indisexclusion
    order by 1, 2`) as { table: string; index: string; method: string; filters: boolean; searches: boolean; orders: string[] }[]
  for (const row of rows) {
    if (row.filters || !row.searches) continue
    // Ordering by distance (`order by place <-> $1`) is not a filter, and may use the index.
    if (row.orders.some((operator) => code?.queries.some((query) => query.text.includes(operator)))) continue
    const migration = project.modules.flatMap((module) => module.migrations).findLast((item) => new RegExp(String.raw`\b${row.index}\b`, 'i').test(item.sql))
    add({
      id: 'FW-SQL-003',
      severity: 'warning',
      rule: 'index-usable-under-rls',
      ...(migration ? { module: migration.module, file: migration.file, line: migration.sql.slice(0, migration.sql.search(new RegExp(String.raw`\b${row.index}\b`, 'i'))).split('\n').length } : {}),
      message: `Index "${row.index}" (${row.method}) is not used to filter "${row.table}": under row-level security PostgreSQL only takes LEAKPROOF operators into an index, and this one has none.`,
      suggestion: 'Drop it in a new migration, or keep it only if something reads the table without row-level security. `fellow docs database` says what an index can do under row-level security.',
      data: { table: row.table, index: row.index, method: row.method },
    })
  }
}

// ── What the tables let through ────────────────────────────────────────

/** Where the migrations write something: the last place, which is the one in force. */
function written(project: Project, pattern: RegExp): Pick<Diagnostic, 'module' | 'file' | 'line'> {
  const migration = project.modules.flatMap((module) => module.migrations).findLast((item) => pattern.test(item.sql))
  return migration ? { module: migration.module, file: migration.file, line: migration.sql.slice(0, migration.sql.search(pattern)).split('\n').length } : {}
}

const leavesTenant = (table: string, columns: string, target: string, after: string) =>
  `"${table}" (${columns}) may point to a row of "${target}" of another tenant: PostgreSQL looks up a foreign key without row-level security.${after.includes('on delete cascade') ? ' Deleting that row deletes this one too.' : ''}`

/** The same question asked to the text of the migrations, before they run: then the answer is an edit, and not two migrations more. */
function checkWrittenReferences(project: Project, add: (diagnostic: Diagnostic) => void): void {
  const { read: isolated } = isolationWritten(project)
  for (const reference of writtenStructure(orderedMigrations(project)).references) {
    const { table, target, columns, name, after, file, line } = reference
    if (!isolated.has(table) || !isolated.has(target) || carriesTenant(reference)) continue
    add({
      id: 'FW-SQL-008',
      severity: 'warning',
      rule: 'reference-stays-in-the-tenant',
      file,
      line,
      message: leavesTenant(table, columns.join(', '), target, after),
      suggestion: `Before this migration runs, write \`${inTenant(reference)}\` in its place, with \`unique (tenant_id, ${reference.keys.join(', ') || 'id'})\` in "${target}": \`fellow fix --id FW-SQL-008\` does it. After it ran, the same command writes new migrations.`,
      data: { table, constraint: name, columns, references: target, written: true },
    })
  }
}

/**
 * Row-level security is about the rows a query reads and writes. PostgreSQL looks up the other end of a foreign key
 * without it, a view reads with the rights of its owner, and a materialized view keeps a copy that no policy covers.
 */
async function checkStructure(connection: ReservedSQL, project: Project, add: (diagnostic: Diagnostic) => void): Promise<void> {
  const isolated = (table: string) => `${table}.relrowsecurity and ${table}.relforcerowsecurity and exists (select 1 from pg_attribute where attrelid = ${table}.oid and attname = 'tenant_id' and not attisdropped)`
  const references = (await connection.unsafe(`
    select t.relname as table, r.relname as target, con.conname as name, pg_get_constraintdef(con.oid) as definition,
      array(select a.attname::text from unnest(con.conkey) with ordinality k(n, place) join pg_attribute a on a.attrelid = t.oid and a.attnum = k.n order by place) as columns,
      array(select a.attname::text from unnest(con.confkey) with ordinality k(n, place) join pg_attribute a on a.attrelid = r.oid and a.attnum = k.n order by place) as keys,
      exists (
        select 1 from pg_constraint u where u.conrelid = r.oid and u.contype in ('p', 'u') and cardinality(u.conkey) = cardinality(con.confkey) + 1
          and u.conkey @> con.confkey and (select attnum from pg_attribute where attrelid = r.oid and attname = 'tenant_id') = any(u.conkey)
      ) as ready
    from pg_constraint con
    join pg_class t on t.oid = con.conrelid
    join pg_class r on r.oid = con.confrelid
    join pg_namespace n on n.oid = t.relnamespace and n.nspname = current_schema()
    where con.contype = 'f' and con.conparentid = 0 and ${isolated('t')} and ${isolated('r')}
    order by 1, 2, 3`)) as { table: string; target: string; name: string; definition: string; columns: string[]; keys: string[]; ready: boolean }[]
  for (const row of references) {
    if (row.columns.some((column, index) => column === 'tenant_id' && row.keys[index] === 'tenant_id')) continue
    const [columns, keys] = [row.columns.join(', '), row.keys.join(', ')]
    // What it does when the other row goes stays as it was. `set null` is for the column of the reference: the tenant of the row stays.
    const after = onlyItsColumns(row.definition.replace(/^FOREIGN KEY \(.*?\) REFERENCES .*?\(.*?\)/, '').replace(/ MATCH FULL| NOT VALID/g, '').toLowerCase(), columns)
    const key = row.ready ? null : `alter table ${row.target} add unique (tenant_id, ${keys})`
    const reference = `alter table ${row.table} drop constraint ${row.name}, add constraint ${row.name} foreign key (tenant_id, ${columns}) references ${row.target} (tenant_id, ${keys})${after}`
    add({
      id: 'FW-SQL-008',
      severity: 'warning',
      rule: 'reference-stays-in-the-tenant',
      ...written(project, new RegExp(String.raw`\breferences\s+(?:"?\w+"?\.)?"?${row.target}\b(?<=\btable\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?"?${row.table}\b[^;]*)`, 'i')),
      message: leavesTenant(row.table, columns, row.target, after),
      suggestion: `Run \`fellow fix --id FW-SQL-008\`, which writes the migrations and has PostgreSQL check the rows already there: \`${key ? `${key}; ` : ''}${reference};\`.`,
      data: { table: row.table, constraint: row.name, columns: row.columns, references: row.target, key, reference },
    })
  }

  const views = (await connection.unsafe(`
    select distinct v.relname as view, v.relkind = 'm' as kept, t.relname as table
    from pg_class v
    join pg_namespace n on n.oid = v.relnamespace and n.nspname = current_schema()
    join pg_rewrite w on w.ev_class = v.oid
    join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = w.oid and d.refclassid = 'pg_class'::regclass
    join pg_class t on t.oid = d.refobjid and t.relkind in ('r', 'p')
    where (v.relkind = 'm' or (v.relkind = 'v' and not coalesce((select option_value::boolean from pg_options_to_table(v.reloptions) where option_name = 'security_invoker'), false)))
      and ${isolated('t')}
      and not exists (select 1 from pg_depend e where e.classid = 'pg_class'::regclass and e.objid = v.oid and e.deptype = 'e')
    order by 1, 3`)) as { view: string; kept: boolean; table: string }[]
  for (const [view, rows] of Map.groupBy(views, (row) => row.view)) {
    const { kept } = rows[0]!
    add({
      id: 'FW-SQL-009',
      severity: 'warning',
      rule: 'view-respects-the-tenant',
      ...written(project, new RegExp(String.raw`\bview\s+(?:if\s+not\s+exists\s+)?(?:"?\w+"?\.)?"?${view}\b`, 'i')),
      message: kept
        ? `Materialized view "${view}" keeps rows of ${list(rows.map((row) => row.table))}, and no policy covers what it keeps: whoever reads it reads every tenant.`
        : `View "${view}" reads ${list(rows.map((row) => row.table))} with the rights of its owner: where the owner is a superuser, it shows every tenant.`,
      suggestion: kept ? 'Keep the result in a table with `tenant_id` and row-level security, written by a job for each tenant.' : `Run \`fellow fix --id FW-SQL-009\`, or write \`alter view ${view} set (security_invoker = true)\` in a new migration.`,
      data: { view, tables: rows.map((row) => row.table) },
    })
  }

  const loose = (await connection`
    select t.relname as table, con.conname as name, con.conenforced as enforced
    from pg_constraint con join pg_class t on t.oid = con.conrelid
    join pg_namespace n on n.oid = t.relnamespace and n.nspname = current_schema()
    where con.conparentid = 0 and con.contype in ('c', 'f', 'n') and not (con.conenforced and con.convalidated)
    order by 1, 2`) as { table: string; name: string; enforced: boolean }[]
  for (const { table, name, enforced } of loose) {
    add({
      id: 'FW-SQL-010',
      severity: 'warning',
      rule: 'constraint-holds',
      ...written(project, new RegExp(String.raw`\b${name}\b`, 'i')),
      message: enforced ? `Constraint "${name}" of "${table}" holds for new rows only: nobody has checked the ones that were there.` : `Constraint "${name}" of "${table}" is \`not enforced\`: PostgreSQL accepts rows that break it.`,
      suggestion: enforced ? `In a new migration: \`alter table ${table} validate constraint ${name}\`. It reads the table without stopping who writes to it.` : `Remove \`not enforced\`, or the constraint: \`alter table ${table} alter constraint ${name} enforced\` checks the rows and holds from then on.`,
      data: { table, constraint: name, enforced },
    })
  }

  const ON_DELETE: Record<string, string> = { c: 'cascade', n: 'set null', d: 'set default', r: 'restrict', a: 'no action' }
  const unindexed = (await connection.unsafe(`
    select t.relname as table, r.relname as target, con.conname as name, con.confdeltype::text as on_delete,
      array(select a.attname::text from unnest(con.conkey) with ordinality k(n, place) join pg_attribute a on a.attrelid = t.oid and a.attnum = k.n order by place) as columns
    from pg_constraint con
    join pg_class t on t.oid = con.conrelid
    join pg_class r on r.oid = con.confrelid
    join pg_namespace n on n.oid = t.relnamespace and n.nspname = current_schema()
    where con.contype = 'f' and con.conparentid = 0 and t.relkind in ('r', 'p')
      and t.relname not like 'fellow_%'
      and not exists (
        select 1
        from pg_index ix
        join pg_class i on i.oid = ix.indexrelid
        join pg_am am on am.oid = i.relam
        where ix.indrelid = con.conrelid
          and ix.indisvalid
          and ix.indisready
          and ix.indpred is null
          and (am.amname = 'btree' or (am.amname = 'hash' and cardinality(con.conkey) = 1))
          and ix.indnkeyatts >= cardinality(con.conkey)
          and (
            select array_agg(k::int2)
            from unnest(ix.indkey::int2[]) with ordinality as x(k, ord)
            where ord <= cardinality(con.conkey) and k > 0
          ) @> con.conkey
      )
    order by 1, 2, 3`)) as { table: string; target: string; name: string; on_delete: string; columns: string[] }[]
  for (const row of unindexed) {
    const columns = row.columns.join(', ')
    const onDelete = ON_DELETE[row.on_delete] ?? row.on_delete
    const actionNote = row.on_delete === 'c' ? ' and cascades the delete' : row.on_delete === 'n' ? ' and sets those columns to null' : row.on_delete === 'd' ? ' and sets those columns to their default' : ''
    const indexName = `${row.table}_${row.columns.join('_')}_idx`
    add({
      id: 'FW-SQL-011',
      severity: 'warning',
      rule: 'foreign-key-has-index',
      ...written(project, new RegExp(String.raw`\breferences\s+(?:"?\w+"?\.)?"?${row.target}\b(?<=\btable\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?"?${row.table}\b[^;]*)`, 'i')),
      message: `Foreign key "${row.name}" on "${row.table}" (${columns}) referencing "${row.target}" has no covering index: deleting or updating a referenced row of "${row.target}" scans "${row.table}" sequentially${actionNote}.`,
      suggestion: `Run \`fellow fix --id FW-SQL-011\`, or create it in a new migration: \`create index ${indexName} on ${row.table} (${columns});\`.`,
      data: { table: row.table, constraint: row.name, columns: row.columns, references: row.target, onDelete },
    })
  }
}

// ── Entities ───────────────────────────────────────────────────────────

function checkEntities(project: Project, code: SystemCode, schema: DatabaseSchemaReport, add: (diagnostic: Diagnostic) => void): void {
  const tables = new Map(schema.tables.map((table) => [table.name, new Set(table.columns.map((column) => column.name))]))
  for (const module of project.modules) {
    for (const { file, definition } of module.entities) {
      const columns = tables.get(definition.table)
      const shape = (definition.schema as z.ZodObject).shape as Record<string, unknown> | undefined
      if (!columns || !shape) continue
      const given = code.given.get(module.id)
      const absent = Object.keys(shape).filter((field) => !columns.has(field) && !given?.has(field))
      if (absent.length === 0) continue
      add({
        id: 'FW-ENTITY-002',
        severity: 'warning',
        rule: 'entity-fields-have-columns',
        module: module.id,
        file,
        message: `Entity "${definition.name}" has ${list(absent)}, which nothing fills in: table "${definition.table}" has no such column, and the code of the module gives the name to nothing it reads.`,
        suggestion: 'Add the column in a migration, name it where the table is read (`select … as field`), or remove the field.',
        data: { table: definition.table, fields: absent },
      })
    }
  }
}

/** The columns PostgreSQL keeps for `search`, compared with the fields the entities declare now. */
async function checkSearch(connection: ReservedSQL, project: Project, add: (diagnostic: Diagnostic) => void): Promise<void> {
  const entities = project.modules.flatMap((module) => module.entities.filter(({ definition }) => definition.search?.length).map((entity) => ({ ...entity, module: module.id })))
  if (entities.length === 0) return
  const kept = (await connection`
    select t.relname as table, pg_get_expr(d.adbin, d.adrelid) as expression,
      array(
        select a.attname::text from pg_depend dep
        join pg_attribute a on a.attrelid = dep.refobjid and a.attnum = dep.refobjsubid
        where dep.refobjid = d.adrelid and dep.refobjsubid <> c.attnum
          and dep.classid = 'pg_attrdef'::regclass and dep.objid = d.oid
      ) as columns,
      exists (
        select 1 from pg_index ix join pg_class i on i.oid = ix.indexrelid join pg_am am on am.oid = i.relam
        where ix.indrelid = d.adrelid and c.attnum = any(ix.indkey) and am.amname = 'btree' and ix.indisvalid
      ) as indexed,
      array(select attname::text from pg_attribute where attrelid = d.adrelid and not attisdropped) as every
    from pg_attrdef d
    join pg_attribute c on c.attrelid = d.adrelid and c.attnum = d.adnum and c.attgenerated = 's' and c.attname = 'search_text'
    join pg_class t on t.oid = d.adrelid
    join pg_namespace n on n.oid = t.relnamespace and n.nspname = current_schema()`) as { table: string; expression: string; columns: string[]; indexed: boolean; every: string[] }[]
  for (const { file, definition, module } of entities) {
    const column = kept.find((row) => row.table === definition.table)
    // The order counts: a search by the beginning of the text looks at the first field. `::text` is a cast, not a column.
    const place = (name: string) => column!.expression.search(new RegExp(String.raw`(?<![\w$:])${name}(?![\w$])`))
    const fields = column?.columns.toSorted((a, b) => place(a) - place(b))
    const declared = [...definition.search!]
    const same = !!fields && Bun.deepEquals(fields, declared)
    if (same && column!.indexed) continue
    const has = (name: string) => column?.every.includes(name)
    add({
      id: 'FW-ENTITY-003',
      severity: 'warning',
      rule: 'entity-search-is-in-the-database',
      module,
      file,
      message: `Entity "${definition.name}" is searched by ${list(declared)}, and ${
        !fields ? `table "${definition.table}" has no column for it` : !same ? `the column of table "${definition.table}" was made from ${list(fields)}` : `the column of table "${definition.table}" has no index`
      }.`,
      suggestion:
        same && fields
          ? `Create it in a migration: \`create index on ${definition.table} (${has('tenant_id') ? 'tenant_id, ' : ''}search_text) include (${has('created_at') ? 'created_at, ' : ''}id)\`.`
          : `Run \`fellow make:search ${definition.name}\`, which writes the migration, and then \`fellow migrate\`.`,
      data: { table: definition.table, declared, column: fields ?? null },
    })
  }
}

// ── Work that is already waiting ───────────────────────────────────────

/** Queues of a test run (`createTestApp`): what is left in them belongs to no release. */
const TEST_QUEUE = '^test:[0-9]+:[0-9a-f]{8}:'
/** How many waiting payloads of each job are compared with its contract. */
const SAMPLE = 200

/**
 * Jobs, events and workflows left by the release that is running, against the code of this one. `fellow check` does it
 * in the development database, and `fellow migrate` in the production one, before the new release takes over.
 */
export async function waitingWork(project: Project): Promise<{ waiting: number; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = []
  // A dry run on an empty database: there is no queue yet.
  const [found] = (await getPool()`select to_regclass('fellow_jobs') is not null and to_regclass('fellow_workflows') is not null and to_regclass('fellow_tenants') is not null as ok`) as { ok: boolean }[]
  if (!found?.ok) return { waiting: 0, diagnostics }
  return { waiting: await readOnly((connection) => checkWaiting(connection, project, (diagnostic) => diagnostics.push(diagnostic), { registeredOnly: false })), diagnostics }
}

async function checkWaiting(connection: ReservedSQL, project: Project, add: (diagnostic: Diagnostic) => void, options: { registeredOnly: boolean }): Promise<number> {
  const jobs = new Map(project.modules.flatMap((module) => module.jobs.map((job) => [job.name, job] as const)))
  const workflows = new Map(project.modules.flatMap((module) => module.workflows.map((workflow) => [`${workflow.name}@${workflow.version}`, workflow] as const)))
  let waiting = 0

  // Tests leave work of tenants nobody registered, which no worker of a release would see.
  const queued = (await connection`
    select name, count(*)::int as total, to_jsonb((array_agg(payload order by id desc))[1:${SAMPLE}::int]) as payloads
    from fellow_jobs
    where status in ('pending', 'running') and queue !~ ${TEST_QUEUE} and not starts_with(name, 'fellow.')
      and (not ${options.registeredOnly} or tenant_id is null or exists (select 1 from fellow_tenants where fellow_tenants.id = fellow_jobs.tenant_id))
    group by name order by name`) as { name: string; total: number; payloads: unknown[] }[]
  for (const { name, total, payloads } of queued) {
    waiting += total
    const job = jobs.get(name)
    if (!job) {
      add({
        id: 'FW-JOB-002',
        severity: 'warning',
        rule: 'waiting-jobs-have-code',
        message: `${total} "${name}" job(s) are waiting in the queue, and no file defines that job: the worker retries each one until it gives up.`,
        suggestion: 'Keep the job until the queue is empty, or cancel what is waiting (`fellow jobs`).',
        data: { job: name, waiting: total },
      })
      continue
    }
    const refused = payloads.map((payload) => job.definition.payload.safeParse(payload)).filter((result) => !result.success)
    if (refused.length === 0) continue
    add({
      id: 'FW-JOB-002',
      severity: 'warning',
      rule: 'waiting-jobs-have-code',
      file: job.file,
      message: `${share(refused.length, payloads.length, total)} "${name}" job(s) waiting in the queue have a payload this contract refuses (${firstIssue(refused[0]!)}).`,
      suggestion: 'Accept both shapes until the queue is empty: make the new field optional, or give it a default.',
      data: { job: name, waiting: total, refused: refused.length },
    })
  }

  const deliveries = (await connection`
    select payload->>'consumer' as consumer, count(*)::int as total
    from fellow_jobs
    where status in ('pending', 'running') and queue !~ ${TEST_QUEUE} and name = 'fellow.event.deliver'
      and (not ${options.registeredOnly} or tenant_id is null or exists (select 1 from fellow_tenants where fellow_tenants.id = fellow_jobs.tenant_id))
    group by 1 order by 1`) as { consumer: string; total: number }[]
  if (deliveries.length > 0) {
    // Listeners say their consumer's name when they load, which nothing else in this command needs.
    for (const module of project.modules) {
      await loadModuleListeners(module.id, async () => {
        for (const file of module.listeners) await loadFile(project.root, file)
      })
    }
  }
  for (const { consumer, total } of deliveries) {
    waiting += total
    if (durableConsumer(consumer)) continue
    add({
      id: 'FW-JOB-002',
      severity: 'warning',
      rule: 'waiting-jobs-have-code',
      message: `${total} event(s) are waiting for the consumer "${consumer}", and no listener registers it: the worker retries each delivery until it gives up.`,
      suggestion: 'Keep the name of a durable consumer (`onEvent(…, { durable })`) until its deliveries finish.',
      data: { consumer, waiting: total },
    })
  }

  const running = (await connection`
    select name, version, count(*)::int as total, to_jsonb((array_agg(input order by created_at desc))[1:${SAMPLE}::int]) as inputs
    from fellow_workflows
    where status in ('running', 'sleeping', 'waiting')
      and (not ${options.registeredOnly} or tenant_id is null or exists (select 1 from fellow_tenants where fellow_tenants.id = fellow_workflows.tenant_id))
    group by name, version order by name, version`) as { name: string; version: number; total: number; inputs: unknown[] }[]
  for (const { name, version, total, inputs } of running) {
    waiting += total
    const workflow = workflows.get(`${name}@${version}`)
    const refused = workflow ? inputs.map((input) => workflow.definition.input.safeParse(input)).filter((result) => !result.success) : []
    if (workflow && refused.length === 0) continue
    add({
      id: 'FW-JOB-003',
      severity: 'warning',
      rule: 'running-workflows-have-code',
      ...(workflow ? { file: workflow.file } : {}),
      message: workflow
        ? `${share(refused.length, inputs.length, total)} "${name}" workflow(s) in progress have an input that version ${version} now refuses (${firstIssue(refused[0]!)}): they fail when they resume.`
        : `${total} "${name}" workflow(s) in progress are at version ${version}, and no file defines it: they fail when they resume.`,
      suggestion: workflow ? 'Leave the input of a version as it was, and write the change as a new version.' : 'Keep the file of the old version next to the new one until its workflows finish.',
      data: { workflow: name, version, waiting: total },
    })
  }
  return waiting
}

/** `3 of the 12`, or `at least 200 of the 5000` when only a sample was compared and all of it failed. */
const share = (refused: number, compared: number, total: number) => `${refused === compared && total > compared ? 'At least ' : ''}${refused} of the ${total}`
const firstIssue = (result: { error?: z.ZodError }) => {
  const issue = result.error!.issues[0]!
  return `${issue.path.join('.') || 'payload'}: ${issue.message}`
}

// ── The map ────────────────────────────────────────────────────────────

export interface SystemMapEntry {
  kind: CodeEntry['kind']
  name: string
  module: string
  file: string
  tenant: boolean
  /** Functions between the entry and its queries. */
  through: string[]
  reads: string[]
  writes: string[]
  starts: CodeEntry['starts']
}

/** What each route, page, schedule, job and workflow reads, writes and starts, for `fellow intel`. */
export function systemMap(project: Project, code: SystemCode): SystemMapEntry[] {
  const tables = new Set(orderedMigrations(project).flatMap((migration) => migration.analysis.creates))
  const used = code.queries.map((query) => tablesIn(query.text, tables))
  return code.entries.map(({ queries, ...entry }) => {
    const touched = queries.flatMap((item) => used[item.query]!)
    const named = (action: 'read' | 'write') => [...new Set(touched.filter((item) => item.action === action).map((item) => item.table))].sort()
    return { ...entry, through: [...new Set(queries.flatMap((item) => item.path))], reads: named('read'), writes: named('write') }
  })
}

// ── Tenants ────────────────────────────────────────────────────────────

/** Tables a query without a tenant cannot read, and those it cannot write. */
interface Isolation {
  read: Set<string>
  write: Set<string>
}

const byTenant = (expression: string | null) => !!expression && expression.includes('app.tenant_id') && !/\bor\b/i.test(expression)

function isolationOf(schema: DatabaseSchemaReport): Isolation {
  const needs = (commands: RlsPolicySchema['command'][], expression: (policy: RlsPolicySchema) => string | null) => {
    const tables = schema.tables.filter((table) => {
      if (!table.rls.enabled || !table.rls.forced) return false
      const policies = table.rls.policies.filter((policy) => policy.permissive && commands.includes(policy.command))
      return policies.length > 0 && policies.every((policy) => byTenant(expression(policy)))
    })
    return new Set(tables.map((table) => table.name))
  }
  return {
    read: needs(['ALL', 'SELECT'], (policy) => policy.using),
    write: needs(['ALL', 'INSERT', 'UPDATE', 'DELETE'], (policy) => policy.withCheck ?? policy.using),
  }
}

/** The same from the migrations, for a project without a database at hand. */
function isolationWritten(project: Project): Isolation {
  const migrations = orderedMigrations(project)
  const tables = new Set(migrations.flatMap((migration) => migration.analysis.rlsTables))
  for (const migration of migrations) {
    for (const table of migration.analysis.globalTables) tables.delete(table)
    for (const [, table, rest] of migration.sql.replace(/--[^\n]*/g, '').matchAll(/\bcreate\s+policy\s+\S+\s+on\s+"?(\w+)"?([^;]*);/gi)) {
      if (!/\bas\s+restrictive\b/i.test(rest!) && !byTenant(rest!)) tables.delete(table!.toLowerCase())
    }
  }
  return { read: tables, write: tables }
}

function checkTenants(code: SystemCode, isolation: Isolation, report: SystemReport, add: (diagnostic: Diagnostic) => void): void {
  const known = new Set([...isolation.read, ...isolation.write])
  for (const entry of code.entries) {
    if (entry.tenant || entry.kind === 'job' || entry.kind === 'workflow') continue
    report.withoutTenant++
    const reached = entry.queries.filter((item) => !item.inTenant).flatMap((item) => {
      const query = code.queries[item.query]!
      const table = tablesIn(query.text, known).find(({ table, action }) => isolation[action].has(table))
      return table ? [{ ...table, query, path: item.path }] : []
    })
    const first = reached[0]
    if (!first) continue
    const tables = [...new Set(reached.map((item) => item.table))]
    add({
      id: 'FW-ROUTE-013',
      severity: 'warning',
      rule: 'tenant-open-before-isolated-table',
      module: entry.module,
      file: entry.file,
      message: `${entry.kind === 'schedule' ? `Schedule "${entry.name}" runs once, for no tenant,` : `${entry.name} declares \`tenant: 'none'\``} and reaches ${list(tables)} without opening a tenant: under row-level security ${first.action === 'read' ? 'the query finds no rows' : 'the write is refused'}. First at ${first.query.file}:${first.query.line}${first.path.length ? `, through ${first.path.join(' → ')}` : ''}.`,
      suggestion: entry.kind === 'schedule' ? "Declare `tenants: 'each'`, or open the tenant in the job with `runAsServedTenant(tenantId, () => …)`." : "Open the tenant around the call with `runAsServedTenant(tenantId, () => …)`, or declare `tenant: 'required'`.",
      data: { tables, query: `${first.query.file}:${first.query.line}`, path: first.path },
    })
  }
}
