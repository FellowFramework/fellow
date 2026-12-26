import { pieceAt } from './sql-shape'

/** A foreign key as the migrations write it, and where. */
export interface WrittenReference {
  table: string
  columns: string[]
  target: string
  /** Empty when the migration names no column of the other table: PostgreSQL takes its primary key. */
  keys: string[]
  /** The name PostgreSQL gives it when the migration gives none. */
  name: string
  /** What it does when the other row goes, and the rest of the clause. */
  after: string
  file: string
  line: number
  /** Where it is in the file. `inline`: in the line of its column. `next`: where another item of the same list goes. */
  span: { start: number; end: number; inline: boolean; next: number; creates: boolean }
}

export interface WrittenStructure {
  references: WrittenReference[]
  /** What is unique in each table: a reference points only to that. */
  keys: { table: string; columns: string[] }[]
  /** Where another item of a new table goes. */
  created: { table: string; file: string; next: number }[]
}

const NAME = String.raw`(?:"[^"]+"|[a-z_][\w$]*)`
const TABLE = String.raw`(?:${NAME}\s*\.\s*)?(${NAME})`
const plain = (name: string) => (name.startsWith('"') ? name.slice(1, -1) : name.toLowerCase())
const names = (list: string | undefined) => (list ?? '').split(',').map((name) => name.trim()).filter(Boolean).map(plain)
const CLAUSE = new RegExp(String.raw`\breferences\s+${TABLE}(?:\s*\(([^)]*)\))?((?:\s+(?:match\s+\w+|on\s+(?:delete|update)\s+(?:no\s+action|restrict|cascade|set\s+(?:null|default)(?:\s*\([^)]*\))?)|(?:not\s+)?deferrable|initially\s+\w+|not\s+valid))*)`, 'i')

/** The same text without what is not SQL: every position stays where it was, and a quoted name stays. */
function onlySql(sql: string): string {
  let out = ''
  for (let at = 0; at < sql.length; ) {
    const piece = pieceAt(sql, at)
    const end = Math.min(sql.length, piece?.end ?? at + 1)
    out += piece && piece.kind !== 'name' ? sql.slice(at, end).replace(/[^\n]/g, ' ') : sql.slice(at, end)
    at = end
  }
  return out
}

/** The parts of a list, at the commas that are inside no parenthesis. */
function parts(sql: string, start: number, end: number): { start: number; text: string }[] {
  const found: { start: number; text: string }[] = []
  let [depth, from] = [0, start]
  for (let at = start; at <= end; at++) {
    if (at === end || (sql[at] === ',' && depth === 0)) {
      found.push({ start: from, text: sql.slice(from, at) })
      from = at + 1
    } else if (sql[at] === '(') depth++
    else if (sql[at] === ')') depth--
  }
  return found
}

const UNIQUE = new RegExp(String.raw`\b(?:unique(?:\s+nulls\s+(?:not\s+)?distinct)?|primary\s+key)\s*\(([^)]*)\)`, 'i')
const UNIQUE_INDEX = new RegExp(String.raw`^\s*create\s+unique\s+index\b[^(]*?\bon\s+(?:only\s+)?${TABLE}\s*(?:using\s+\w+\s*)?\(([^()]*)\)\s*$`, 'i')

/**
 * The foreign keys and the unique columns that are left after all the migrations, read from their text. What a `do` block
 * or a function makes is not seen: the catalog of the database says it, once the migrations ran.
 */
export function writtenStructure(migrations: readonly { file: string; sql: string }[]): WrittenStructure {
  let left: WrittenReference[] = []
  const keys: WrittenStructure['keys'] = []
  const created: WrittenStructure['created'] = []
  for (const { file, sql: source } of migrations) {
    const sql = onlySql(source)
    /** After the last thing that is SQL, and so before a comment at the end of the line. */
    const lastOf = (start: number, end: number) => start + sql.slice(start, end).trimEnd().length
    const read = (table: string, part: { start: number; text: string }, next: number, creates: boolean) => {
      const unique = UNIQUE.exec(part.text)
      if (unique) keys.push({ table, columns: names(unique[1]) })
      const clause = CLAUSE.exec(part.text)
      if (!clause) return
      const before = part.text.slice(0, clause.index)
      const own = new RegExp(String.raw`\bforeign\s+key\s*\(([^)]*)\)\s*$`, 'i').exec(before)
      const column = new RegExp(String.raw`^\s*(?:add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?)?(${NAME})`, 'i').exec(before)?.[1]
      const columns = own ? names(own[1]) : column ? [plain(column)] : []
      if (columns.length === 0) return
      const given = new RegExp(String.raw`\bconstraint\s+(${NAME})\s*${own ? String.raw`foreign\b[^]*` : ''}$`, 'i').exec(before)
      const start = part.start + (own ? own.index : (given?.index ?? clause.index))
      left.push({
        table,
        columns,
        target: plain(clause[1]!),
        keys: names(clause[2]),
        name: given ? plain(given[1]!) : `${table}_${columns.join('_')}_fkey`,
        after: clause[3]!.trim().replace(/\s+/g, ' ').toLowerCase(),
        file,
        line: sql.slice(0, part.start + clause.index).split('\n').length,
        span: { start, end: part.start + clause.index + clause[0].trimEnd().length, inline: !own, next, creates },
      })
    }
    let offset = 0
    for (const statement of sql.split(';')) {
      const start = offset
      offset += statement.length + 1
      const create = new RegExp(String.raw`^\s*create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${TABLE}\s*\(`, 'i').exec(statement)
      if (create) {
        const open = start + create[0].length
        let [at, depth] = [open, 1]
        for (; at < start + statement.length && depth > 0; at++) depth += sql[at] === '(' ? 1 : sql[at] === ')' ? -1 : 0
        if (depth > 0) continue
        const next = lastOf(open, at - 1)
        created.push({ table: plain(create[1]!), file, next })
        for (const part of parts(sql, open, at - 1)) read(plain(create[1]!), part, next, true)
        continue
      }
      const alter = new RegExp(String.raw`^\s*alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${TABLE}\s+`, 'i').exec(statement)
      if (alter) {
        const table = plain(alter[1]!)
        const renamed = new RegExp(String.raw`^rename\s+(?:(?:column\s+)?(${NAME})\s+)?to\s+(${NAME})`, 'i').exec(statement.slice(alter[0].length))
        if (renamed) {
          const [from, to] = [renamed[1] && plain(renamed[1]), plain(renamed[2]!)]
          left = left.map((one) => {
            if (!from) return { ...one, table: one.table === table ? to : one.table, target: one.target === table ? to : one.target }
            const swap = (list: string[]) => list.map((name) => (name === from ? to : name))
            return { ...one, columns: one.table === table ? swap(one.columns) : one.columns, keys: one.target === table ? swap(one.keys) : one.keys }
          })
          continue
        }
        const constraint = new RegExp(String.raw`^rename\s+constraint\s+(${NAME})\s+to\s+(${NAME})`, 'i').exec(statement.slice(alter[0].length))
        if (constraint) {
          left = left.map((one) => (one.table === table && one.name === plain(constraint[1]!) ? { ...one, name: plain(constraint[2]!) } : one))
          continue
        }
        for (const part of parts(sql, start + alter[0].length, start + statement.length)) {
          const gone = new RegExp(String.raw`^\s*drop\s+(constraint\s+|column\s+|)(?:if\s+exists\s+)?(${NAME})`, 'i').exec(part.text)
          if (!gone) read(table, part, lastOf(part.start, part.start + part.text.length), false)
          else if (/^constraint/i.test(gone[1]!)) left = left.filter((one) => one.table !== table || one.name !== plain(gone[2]!))
          else left = left.filter((one) => one.table !== table || !one.columns.includes(plain(gone[2]!)))
        }
        continue
      }
      const index = UNIQUE_INDEX.exec(statement)
      if (index) keys.push({ table: plain(index[1]!), columns: names(index[2]) })
      const dropped = new RegExp(String.raw`^\s*drop\s+table\s+(?:if\s+exists\s+)?([^;]*)`, 'i').exec(statement)
      if (dropped) {
        const tables = new Set(dropped[1]!.replace(/\b(?:cascade|restrict)\s*$/i, '').split(',').map((name) => plain(name.trim().split('.').at(-1)!)))
        left = left.filter((one) => !tables.has(one.table) && !tables.has(one.target))
      }
    }
  }
  return { references: left, keys, created }
}

/** Whether the row it points to is looked for in the tenant of the row that points. */
export const carriesTenant = (reference: Pick<WrittenReference, 'columns' | 'keys'>): boolean =>
  reference.columns.some((column, index) => column === 'tenant_id' && reference.keys[index] === 'tenant_id')

/** `set null` is for the column of the reference: the tenant of the row stays. */
export const onlyItsColumns = (after: string, columns: string): string => after.replace(/ ?\bon delete set (null|default)(?! ?\()/i, (all) => `${all} (${columns})`)

/** The reference that stays in the tenant, as a migration writes it. */
export const inTenant = ({ columns, target, keys, after }: Pick<WrittenReference, 'columns' | 'target' | 'keys' | 'after'>): string =>
  `foreign key (tenant_id, ${columns.join(', ')}) references ${target} (tenant_id, ${(keys.length > 0 ? keys : ['id']).join(', ')})${after && ` ${onlyItsColumns(after, columns.join(', '))}`}`

/**
 * The migrations with one reference written so that it stays in the tenant, in the place where it was: only for those that
 * did not run yet (`editable`). Null when the change is not mechanical.
 */
export function rewriteReference(migrations: readonly { file: string; sql: string }[], found: { table: string; name: string }, editable: (file: string) => boolean): Map<string, string> | null {
  const { references, keys, created } = writtenStructure(migrations)
  const one = references.find((reference) => reference.table === found.table && reference.name === found.name)
  if (!one || !editable(one.file)) return null
  // In a table that may have rows, PostgreSQL checks none of them while `force` holds: that takes a migration of its own.
  if (!one.span.creates && !one.span.inline && !created.some(({ table, file }) => table === one.table && editable(file))) return null
  const text = new Map(migrations.map(({ file, sql }) => [file, sql]))
  const changed = new Map<string, string>()
  const edit = (file: string, start: number, end: number, by: string) => {
    const sql = (changed.get(file) ?? text.get(file))!
    changed.set(file, sql.slice(0, start) + by + sql.slice(end))
  }
  const { start, end, inline, next, creates } = one.span
  const wanted = ['tenant_id', ...(one.keys.length > 0 ? one.keys : ['id'])]
  const target = keys.some(({ table, columns }) => table === one.target && columns.length === wanted.length && wanted.every((column) => columns.includes(column)))
    ? null
    : (created.find(({ table, file }) => table === one.target && editable(file)) ?? 'applied')
  const key = `unique (${wanted.join(', ')})`
  // From the end of the file to its beginning, so that every position still holds.
  const edits: [file: string, start: number, end: number, by: string][] = []
  if (inline) {
    const before = text.get(one.file)!.slice(0, start)
    const given = /^constraint\s+\S+\s+/i.exec(text.get(one.file)!.slice(start, end))?.[0] ?? ''
    edits.push([one.file, before.trimEnd().length, end, ''], [one.file, next, next, `,${creates ? '\n  ' : ' add '}${given.trimEnd()}${given && ' '}${inTenant(one)}`])
  } else edits.push([one.file, start, end, inTenant(one)])
  if (target === 'applied') {
    const first = text.get(one.file)!.length - onlySql(text.get(one.file)!).trimStart().length
    edits.push([one.file, first, first, `alter table ${one.target} add ${key};\n\n`])
  } else if (target) edits.push([target.file, target.next, target.next, `,\n  ${key}`])
  // At the same place, in a table that points to itself, the one that was added last goes in first.
  for (const change of edits.toSorted((a, b) => b[1] - a[1])) edit(...change)
  return changed
}
