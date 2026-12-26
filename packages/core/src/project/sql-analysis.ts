import { pieceAt } from './sql-shape'

export interface MigrationAnalysis {
  /** Tables created by the migration. */
  creates: string[]
  /** Created tables that declare a `tenant_id` column. */
  tenantTables: string[]
  /** Tables explicitly marked as shared by all tenants with a `-- fellow:global <table>` comment. */
  globalTables: string[]
  /** Tables to vacuum after the migration, with a `-- fellow:vacuum <table>` comment: `vacuum` cannot run inside one. */
  vacuumTables: string[]
  /** Tables with row-level security both enabled and forced. */
  rlsTables: string[]
  /** Statements that destroy data or structure, or that take the isolation of a table off (`isolation`). */
  destructive: { statement: string; line: number; isolation?: boolean }[]
  /** Top-level UPDATE or DELETE statements that run without setting `app.tenant_id`. */
  dmlTargets: { action: 'update' | 'delete'; table: string; line: number; statement: string }[]
}

const digest = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')

/** What identifies the file of a migration, in every version of Fellow. */
export const migrationChecksum = (sql: string): string => digest(sql)
/** What identifies what it does. A comment that answers a warning can come later: it changes nothing in the database. */
export const statementsChecksum = (sql: string): string => digest(statementsOf(sql))

/** What was recorded of a file that had only comments when it ran, up to 1.0.0-beta.14. */
export const NOTHING_RAN = statementsChecksum('')

/** A file with only comments, and none that asks for a vacuum: somebody will still write it. A comment that nobody closed is for PostgreSQL to refuse. */
export function hasNoStatement(sql: string): boolean {
  for (let at = 0; at < sql.length; ) {
    const piece = pieceAt(sql, at)
    if (piece ? piece.kind !== 'comment' || piece.unclosed : !/[;\s]/.test(sql[at]!)) return false
    at = piece?.end ?? at + 1
  }
  return analyzeMigration(sql).vacuumTables.length === 0
}

/**
 * Whether the file is the one that ran. Before 1.0.0-beta.8 only the digest of the whole text was kept (`statements` is
 * null): then the text is looked for without the comments that answer a warning, in each way of taking them out.
 */
export function isSameMigration(sql: string, applied: { checksum: string; statements: string | null }): boolean {
  if (migrationChecksum(sql) === applied.checksum) return true
  if (applied.statements !== null) return statementsChecksum(sql) === applied.statements
  const answers = commentsOf(sql).filter(({ start, end }) => /fellow:allow\s+FW-/.test(sql.slice(start, end)))
  let left = 5000
  const found = (index: number, text: string): boolean => {
    if (left <= 0) return false
    if (index < 0) return left-- > 0 && digest(text) === applied.checksum
    // The last one is for an answer that was there when it ran.
    return [...waysOut(sql, answers[index]!), [0, 0] as const].some(([from, to]) => found(index - 1, text.slice(0, from) + text.slice(to)))
  }
  return answers.length > 0 && found(answers.length - 1, sql)
}

/** What the text may have lost when somebody took this comment out: the first is how it is written most often. */
function waysOut(sql: string, { start, end: endOfComment }: { start: number; end: number }): (readonly [from: number, to: number])[] {
  const end = sql[endOfComment - 1] === '\r' ? endOfComment - 1 : endOfComment
  const said = sql.slice(start, end)
  const block = said.startsWith('/*')
  const alone = /^(?:--|\/\*+)\s*fellow:allow/.test(said)
  const lineStart = sql.lastIndexOf('\n', start - 1) + 1
  /** The end of a line, and where the next one starts. */
  const lineAt = (at: number) => {
    const next = sql.indexOf('\n', at)
    return next < 0 ? { end: sql.length, next: sql.length } : { end: sql[next - 1] === '\r' ? next - 1 : next, next: next + 1 }
  }
  // Nothing but the text says where a reason ends and the comment that was there begins, so each line is tried.
  const ends = [{ ...lineAt(end), end }]
  while (!block && ends.length < 7 && /^[ \t]*--(?![ \t]*fellow:)/.test(sql.slice(ends.at(-1)!.next, ends.at(-1)!.next + 200))) ends.push(lineAt(ends.at(-1)!.next))
  if (alone && sql.slice(lineStart, start).trim() === '' && sql.slice(end, ends[0]!.next).trim() === '') {
    const before = sql[lineStart - 2] === '\r' ? lineStart - 2 : lineStart - 1
    return ends.flatMap(({ next }) => {
      const blank = lineAt(next)
      return [
        [lineStart, next] as const,
        // With an empty line below it, or at the end of a file that did not end with a new line.
        ...(blank.next > next && sql.slice(next, blank.end).trim() === '' ? [[lineStart, blank.next] as const] : []),
        ...(next === sql.length && before > 0 ? [[before, next] as const] : []),
      ]
    })
  }
  // After code, or at the end of a comment that was there.
  const from = alone ? start : start + said.indexOf('fellow:allow')
  let spaces = from
  while (spaces > lineStart && /[ \t]/.test(sql[spaces - 1]!)) spaces--
  const last = block && !alone ? [{ end: end - 2 - /\s*$/.exec(said.slice(0, -2))![0].length }] : ends
  return last.flatMap((line) => [...new Set([spaces, from, Math.min(from, spaces + 1)])].map((at) => [at, line.end] as const))
}

function commentsOf(sql: string, offset = 0): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = []
  for (let at = 0; at < sql.length; ) {
    const piece = pieceAt(sql, at)
    if (piece?.kind === 'comment') found.push({ start: offset + at, end: offset + piece.end })
    if (piece?.kind === 'body') found.push(...commentsOf(sql.slice(...piece.body), offset + piece.body[0]))
    at = piece?.end ?? at + 1
  }
  return found
}

/** What a migration does, without what people write around it: comments, and how many spaces and lines are between two words. */
function statementsOf(sql: string): string {
  let out = ''
  let apart = false
  for (let at = 0; at < sql.length; ) {
    const piece = pieceAt(sql, at)
    const end = piece?.end ?? at + 1
    if (piece?.kind === 'comment' || (!piece && /[\s\uFEFF]/.test(sql[at]!))) apart = true
    else {
      const text = piece?.body ? sql.slice(at, piece.body[0]) + statementsOf(sql.slice(...piece.body)) + sql.slice(piece.body[1], end) : sql.slice(at, end)
      out += apart && out ? ` ${text}` : text
      apart = false
    }
    at = end
  }
  return out
}

function stripComments(source: string): string {
  // Keeps line count intact so reported lines stay accurate.
  return source.replace(/--[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''))
}

const blank = (text: string) => text.replace(/[^\n]/g, ' ')

/**
 * Blanks the body of `create function` and `create procedure`, keeping line numbers. That code runs when the function
 * is called, with the tenant of the caller, so the tenant check of UPDATE and DELETE (FW-MIG-006) does not apply to
 * it. A `do` block runs in the migration, so it stays.
 */
function maskRoutineBodies(sql: string): string {
  const head = /\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure)\b/gi
  let out = sql
  for (let match = head.exec(sql); match; match = head.exec(sql)) {
    const rest = sql.slice(match.index)
    const quoted = /\bas\s+(\$[a-z_0-9]*\$)/i.exec(rest)
    const atomic = /\bbegin\s+atomic\b/i.exec(rest)
    const next = rest.slice(1).search(/\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure|table|trigger|index|policy)\b/i)
    const limit = next < 0 ? rest.length : next + 1
    if (quoted && quoted.index < limit && (!atomic || quoted.index < atomic.index)) {
      const start = match.index + quoted.index + quoted[0].length
      const end = sql.indexOf(quoted[1]!, start)
      if (end > start) out = out.slice(0, start) + blank(sql.slice(start, end)) + out.slice(end)
    } else if (atomic && atomic.index < limit) {
      const start = match.index + atomic.index + atomic[0].length
      const closing = /^[ \t]*end\s*;/im.exec(sql.slice(start)) ?? /\bend\s*;/i.exec(sql.slice(start))
      // `end` is replaced too, so the statements of the body do not read as the migration's own.
      if (closing) out = out.slice(0, start) + blank(sql.slice(start, start + closing.index)) + out.slice(start + closing.index)
    }
  }
  return out
}

/** `truncate` as a trigger event or as a privilege is not a statement that truncates. */
const NAMES_TRUNCATE_ONLY = /^\s*(?:create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger|grant|revoke)\b/i

const DESTRUCTIVE = [
  /\bdrop\s+table\b/i,
  /\bdrop\s+column\b/i,
  /\bdrop\s+schema\b/i,
  /\btruncate\b/i,
  /\bdelete\s+from\b/i,
  /\bmerge\s+into\b[\s\S]*\bthen\s+delete\b/i,
  /\balter\s+column\s+\S+\s+(set\s+data\s+)?type\b/i,
]

/** What lets the rows of a tenant be read by another one. */
const UNPROTECTS = /\b(disable|no\s+force)\s+row\s+level\s+security\b/i
const SEES_ALL = /\b(?:alter|create)\s+(?:role|user)\b[^;]*\s(?:bypassrls|superuser)\b/i

const name = String.raw`(?:"?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?`

/** PostgreSQL adds up the policies of a table with `or`: one that does not look at the tenant opens it, whatever the others say. */
function opensToAll(statement: string, globalTables: readonly string[]): boolean {
  // `alter policy` does not say whether the policy is restrictive, so of those only the one that Fellow writes. `fellow doctor` reads the others.
  const [, table] = new RegExp(String.raw`^\s*(?:create\s+policy\s+(?:"[^"]+"|\w+)|alter\s+policy\s+"?tenant_isolation"?)\s+on\s+(?:only\s+)?${name}`, 'i').exec(statement) ?? []
  if (!table || globalTables.includes(table.toLowerCase()) || /\bas\s+restrictive\b/i.test(statement)) return false
  const conditions = statement.split(/\b(?:using|with\s+check)\s*(?=\()/i).slice(1)
  if (conditions.length === 0) return /^\s*create/i.test(statement)
  return conditions.some((condition) => !condition.includes('app.tenant_id'))
}

const ROW_SECURITY = /\b(enable|force)\s+row\s+level\s+security\b/gi

/** The lists of names in a query, and what comes before the ones it leaves out. */
const LISTS = /(\bnot\s+|(?:<>|!=)\s*all\s*\(\s*)?(?:\bin\s*\([^)]*\)|\barray\s*\[[^\]]*\]|'\{[^}]*\}')/gi

/**
 * The loops of PL/pgSQL that go through names written in the migration, in the loop or in the variable it goes through:
 * `foreach t in array array['notes_notes', 'notes_tags'] loop execute format('alter table %I …', t)`.
 */
function loops(sql: string): { tables: string[]; body: string }[] {
  // `array['a', 'b']` and `'{a, b}'` say the same.
  const names = (text: string) => [...text.replace(/'\{([^']*)\}'/g, (_, list: string) => list.split(',').map((one) => `'${one.trim()}'`).join()).matchAll(/'(?:[a-z_]\w*\.)?([a-z_]\w*)'/gi)].map(([, table]) => table!)
  return [...sql.matchAll(/\bfor(?:each)?\s+\w+\s+in\s+([^;]*?)\bloop\b([\s\S]*?)\bend\s+loop\b/gi)].map(([, over, body]) => {
    const variable = /^array\s+(\w+)\s*$/i.exec(over!)?.[1]
    const declared = variable && new RegExp(String.raw`\b${variable}\s+(?:constant\s+)?\w+\s*\[\s*\]\s*(?::=|=|default)([^;]*)`, 'i').exec(sql)?.[1]
    // A query also names tables to leave them out, and other things (`schemaname = 'public'`): only its lists say what it goes through.
    const written = /^array\b/i.test(over!) ? declared || over! : [...over!.matchAll(LISTS)].filter(([, without]) => !without).map(([list]) => list).join()
    return { tables: names(written), body: body! }
  })
}

/** Static analysis of a migration. Heuristic by design: it reads SQL text, it does not execute it. */
export function analyzeMigration(source: string): MigrationAnalysis {
  // Structure and destructive statements are read from the whole text: a migration can call the function it creates,
  // so a `drop table` in a function body still needs approval. Only the tenant check of UPDATE and DELETE skips
  // function bodies, which run later with the tenant of the caller.
  const sql = stripComments(source)
  const outsideRoutines = maskRoutineBodies(sql)
  const creates: string[] = []
  const tenantTables: string[] = []
  for (const match of sql.matchAll(new RegExp(String.raw`create\s+table\s+(?:if\s+not\s+exists\s+)?${name}\s*\(([\s\S]*?)\)\s*;`, 'gi'))) {
    const table = match[1]!.toLowerCase()
    creates.push(table)
    if (/\btenant_id\b/i.test(match[2]!)) tenantTables.push(table)
  }
  const enabled = new Set<string>()
  const forced = new Set<string>()
  const isolates = (actions: string, tables: string[]) => {
    for (const [, verb] of actions.matchAll(ROW_SECURITY)) for (const table of tables) (verb!.toLowerCase() === 'enable' ? enabled : forced).add(table.toLowerCase())
  }
  for (const [, table, actions] of sql.matchAll(new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${name}\s+([^;]*)`, 'gi'))) isolates(actions!, [table!])
  for (const { tables, body } of loops(sql)) for (const [statement] of body.matchAll(/\balter\s+table\b[^;]*/gi)) isolates(statement, tables)
  const marked = (mark: string) => [...source.matchAll(new RegExp(String.raw`--\s*fellow:${mark}\s+([a-z_][a-z0-9_]*)`, 'gi'))].map((match) => match[1]!.toLowerCase())
  const globalTables = marked('global')
  const destructive: MigrationAnalysis['destructive'] = []
  const dmlTargets: MigrationAnalysis['dmlTargets'] = []
  const hasTenantSession = /set_config\s*\(\s*['"]app\.tenant_id['"]/i.test(sql)
  const updateRe = new RegExp(String.raw`\bupdate\s+(?:only\s+)?${name}\s+set\b`, 'gi')
  const deleteRe = new RegExp(String.raw`\bdelete\s+from\s+(?:only\s+)?${name}\b`, 'gi')
  let offset = 0
  for (const statement of sql.split(';')) {
    const leading = statement.length - statement.trimStart().length
    const line = sql.slice(0, offset + leading).split('\n').length
    const compact = statement.trim().replace(/\s+/g, ' ')
    const patterns = NAMES_TRUNCATE_ONLY.test(statement) ? DESTRUCTIVE.filter((pattern) => !pattern.source.includes('truncate')) : DESTRUCTIVE
    // A policy that goes and is written again, in the same migration, is one that changes.
    const policyOf = new RegExp(String.raw`\bdrop\s+policy\s+(?:if\s+exists\s+)?(?:"[^"]+"|\w+)\s+on\s+${name}`, 'i').exec(statement)?.[1]
    const off = UNPROTECTS.exec(statement)?.[1]?.toLowerCase()
    const opened = off && new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${name}`, 'i').exec(statement)?.[1]
    // Taken off for a statement of the migration, and put back after it: nobody else reads the table meanwhile.
    const back = opened && new RegExp(String.raw`(?:^|;)\s*alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:"?\w+"?\.)?"?${opened}\b[^;]*(?<!no\s+)\b${off === 'disable' ? 'enable' : 'force'}\s+row\s+level\s+security`, 'i').test(sql.slice(offset + statement.length))
    const isolation = (!!off && !back) || SEES_ALL.test(statement) || opensToAll(statement, globalTables) || (!!policyOf && !new RegExp(String.raw`\bcreate\s+policy\s+(?:"[^"]+"|\w+)\s+on\s+(?:only\s+)?(?:"?\w+"?\.)?"?${policyOf}\b`, 'i').test(sql))
    if (isolation || patterns.some((pattern) => pattern.test(statement))) {
      destructive.push({ statement: compact, line, ...(isolation && { isolation }) })
    }
    offset += statement.length + 1
  }
  offset = 0
  for (const statement of hasTenantSession ? [] : outsideRoutines.split(';')) {
    const leading = statement.length - statement.trimStart().length
    const line = outsideRoutines.slice(0, offset + leading).split('\n').length
    const compact = statement.trim().replace(/\s+/g, ' ')
    for (const match of statement.matchAll(updateRe)) {
      dmlTargets.push({ action: 'update', table: match[1]!.toLowerCase(), line, statement: compact })
    }
    for (const match of statement.matchAll(deleteRe)) {
      dmlTargets.push({ action: 'delete', table: match[1]!.toLowerCase(), line, statement: compact })
    }
    offset += statement.length + 1
  }
  return { creates, tenantTables, globalTables, vacuumTables: marked('vacuum'), rlsTables: [...enabled].filter((table) => forced.has(table)), destructive, dmlTargets }
}
