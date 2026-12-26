/**
 * Finds the clauses of one SQL statement without understanding its expressions: strings, comments and quoted names are
 * skipped, and every other word is kept with its nesting depth. PostgreSQL is the one that judges the SQL; this only
 * locates what is asked of it, so a mistake here makes a question fail and never accuses a query.
 */
export interface SqlWord {
  /** Lower case, except a quoted name, which keeps its quotes. A `;` is a word too. */
  text: string
  start: number
  end: number
  /** How many parentheses or brackets are open around it. */
  depth: number
}

const NAME_START = /[A-Za-z_\u0080-\uffff]/
const NAME_PART = /[\w$\u0080-\uffff]/

/** What starts at a position and is not read as SQL, and where it ends. `body` is the text between two dollar tags. */
export type SqlPiece = { kind: 'comment' | 'text' | 'name'; end: number; body?: undefined; unclosed?: boolean } | { kind: 'body'; end: number; body: [start: number, end: number] }

export function pieceAt(sql: string, at: number): SqlPiece | null {
  const char = sql[at]
  let index = at
  if (char === "'") {
    const escapes = /[eE]/.test(sql[index - 1] ?? '') && !NAME_PART.test(sql[index - 2] ?? ' ')
    index++
    while (index < sql.length) {
      if (escapes && sql[index] === '\\') index += 2
      else if (sql[index] !== "'") index++
      else if (sql[index + 1] === "'") index += 2
      else break
    }
    return { kind: 'text', end: index + 1 }
  }
  if (char === '"') {
    index++
    while (index < sql.length && (sql[index] !== '"' || sql[index + 1] === '"')) index += sql[index] === '"' ? 2 : 1
    return { kind: 'name', end: index + 1 }
  }
  if (char === '-' && sql[at + 1] === '-') {
    // PostgreSQL ends it at either: in a file whose lines end with a carriage return alone, the next line is not of the comment.
    const line = sql.slice(at).search(/[\r\n]/)
    return { kind: 'comment', end: line < 0 ? sql.length : at + line }
  }
  if (char === '/' && sql[at + 1] === '*') {
    // PostgreSQL nests block comments.
    let open = 0
    do {
      const pair = sql.slice(index, index + 2)
      if (pair === '/*') open++
      else if (pair === '*/') open--
      index += pair === '/*' || pair === '*/' ? 2 : 1
    } while (open > 0 && index < sql.length)
    return { kind: 'comment', end: index, ...(open > 0 && { unclosed: true }) }
  }
  if (char === '$') {
    const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(at, at + 64))?.[0]
    if (!tag) return null
    const close = sql.indexOf(tag, at + tag.length)
    const end = close < 0 ? sql.length : close
    return { kind: 'body', end: Math.min(sql.length, end + tag.length), body: [at + tag.length, end] }
  }
  return null
}

export function sqlWords(sql: string): SqlWord[] {
  const found: SqlWord[] = []
  let depth = 0
  let index = 0
  while (index < sql.length) {
    const char = sql[index]!
    const piece = pieceAt(sql, index)
    if (piece) {
      if (piece.kind === 'name') found.push({ text: sql.slice(index, piece.end), start: index, end: piece.end, depth })
      index = piece.end
    } else if (char === '(' || char === '[') {
      depth++
      index++
    } else if (char === ')' || char === ']') {
      depth--
      index++
    } else if (char === ';') {
      found.push({ text: char, start: index, end: ++index, depth })
    } else if (NAME_START.test(char)) {
      const start = index
      while (index < sql.length && NAME_PART.test(sql[index]!)) index++
      found.push({ text: sql.slice(start, index).toLowerCase(), start, end: index, depth })
    } else if (/\d/.test(char)) {
      while (index < sql.length && /[\w.]/.test(sql[index]!)) index++
    } else index++
  }
  return found
}

/** What `PREPARE` accepts. Anything else (`set`, `lock`, `create`) is a command, and has no plan to check. */
const PREPARED = new Set(['select', 'values', 'table', 'insert', 'update', 'delete', 'merge'])

/** The word that says what the statement does, after a `with` list if there is one. Undefined for a command. */
export function mainStatement(words: SqlWord[]): SqlWord | undefined {
  // A set operation may start with a parenthesis: `(select …) union (select …)`.
  if (words[0]?.text !== 'with') return words[0] && PREPARED.has(words[0].text) ? words[0] : undefined
  return words.find((word, index) => index > 0 && word.depth === 0 && PREPARED.has(word.text) && words[index - 1]!.text !== 'as')
}

/** False for `select 1; select 2`: whoever sends it must not send the second one by accident. */
export function isSingleStatement(words: SqlWord[]): boolean {
  const end = words.findIndex((word) => word.text === ';')
  return end === -1 || end === words.length - 1
}

const LOCK = /^for\s+(?:no\s+key\s+update|key\s+share|update|share)\b(?:\s+of\s+[\w."]+(?:\s*,\s*[\w."]+)*)?(?:\s+(?:nowait|skip\s+locked))?/i

/** The statement without its row locks, which a read-only session refuses and which say nothing about columns. */
function withoutLocks(sql: string): string {
  let out = sql
  for (const word of sqlWords(sql).toReversed()) {
    const lock = word.text === 'for' ? LOCK.exec(sql.slice(word.start))?.[0] : undefined
    if (lock) out = out.slice(0, word.start) + out.slice(word.start + lock.length)
  }
  return out
}

/** The statement without the semicolon and the blank space around it. */
export const singleStatement = (sql: string): string => sql.trim().replace(/;\s*$/, '')

const TARGET = /^\s*(?:only\s+)?(?:\w+|"[^"]+")(?:\s*\.\s*(?:\w+|"[^"]+"))?(?:\s+as\s+(?:\w+|"[^"]+"))?/i

/**
 * A query with the same columns as `source` and no rows, so the columns can be read without running it: a `select` is
 * wrapped, and the `returning` list of a write is selected from the tables it writes to. Null when there is no such
 * query, as for a write without `returning`.
 */
export function columnsQuery(source: string): string | null {
  const sql = withoutLocks(singleStatement(source))
  const words = sqlWords(sql)
  const main = mainStatement(words)
  if (!main) return null
  if (main.text === 'select' || main.text === 'values' || main.text === 'table') return `select * from (${sql}\n) as fellow_rows limit 0`
  const top = words.filter((word) => word.depth === 0 && word.start >= main.start)
  const returning = top.findLast((word) => word.text === 'returning')
  if (!returning) return null
  /** The first clause word after `from`, leaving out the `from` of `is distinct from`. */
  const clause = (text: string, from: SqlWord) => top.find((word, index) => word.start > from.start && word.text === text && top[index - 1]?.text !== 'distinct')
  const list = (name: string, after: SqlWord) => {
    const start = clause(name, after)
    return start ? `, ${sql.slice(start.end, (clause('where', start) ?? returning).start)}` : ''
  }
  let tables: string | undefined
  if (main.text === 'insert') {
    const into = clause('into', main)
    tables = into && TARGET.exec(sql.slice(into.end))?.[0]
  } else if (main.text === 'update') {
    const set = clause('set', main)
    tables = set && sql.slice(main.end, set.start) + list('from', set)
  } else if (main.text === 'delete') {
    const from = clause('from', main)
    tables = from && sql.slice(from.end, (clause('using', from) ?? clause('where', from) ?? returning).start) + list('using', from)
  }
  if (!tables) return null
  // A table of the query with one of these names, or this alias, is the one they mean.
  const taken = new Set(sqlWords(tables).filter((word) => !/\.\s*$/.test(tables.slice(0, word.start)) && !/^\s*\./.test(tables.slice(word.end))).map((word) => word.text.replaceAll('"', '')))
  const { text, both } = beforeAndAfter(sql.slice(returning.end), taken)
  if (!both) return `${sql.slice(0, main.start)}select ${text}\nfrom ${tables} limit 0`
  const target = /^\s*(?:only\s+)?((?:\w+|"[^"]+")(?:\s*\.\s*(?:\w+|"[^"]+"))?)/i.exec(tables)?.[1]
  return `${sql.slice(0, main.start)}select ${text}\nfrom ${tables} cross join (select one as "fellow old", one as "fellow new" from ${target} as one limit 0) as fellow_row limit 0`
}

/** `returning old.status, new.*`: the row before and after the write, which a `select` reads from a row that has both. */
function beforeAndAfter(list: string, taken: ReadonlySet<string>): { text: string; both: boolean } {
  let text = list
  for (const word of sqlWords(list).toReversed()) {
    if ((word.text !== 'old' && word.text !== 'new') || taken.has(word.text) || !/^\s*\./.test(list.slice(word.end)) || /\.\s*$/.test(list.slice(0, word.start))) continue
    text = `${text.slice(0, word.start)}(fellow_row."fellow ${word.text}")${text.slice(word.end)}`
  }
  return { text, both: text !== list }
}

/** What a statement does to each of `known`, the tables of the application. */
export function tablesIn(sql: string, known: ReadonlySet<string>): { table: string; action: 'read' | 'write' }[] {
  const words = sqlWords(sql)
  const found = new Map<string, 'read' | 'write'>()
  words.forEach((word, index) => {
    const table = word.text.startsWith('"') ? word.text.slice(1, -1) : word.text
    if (!known.has(table)) return
    // `insert into t`, `update t`, `delete from t`, with or without `only` and a schema.
    let before = index - 1
    if (sql.slice(words[before]?.end ?? 0, word.start).trim() === '.') before--
    if (words[before]?.text === 'only') before--
    const verb = words[before]?.text
    const writes = verb === 'into' || (verb === 'update' && words[before - 1]?.text !== 'for' && words[before - 1]?.text !== 'key') || (verb === 'from' && words[before - 1]?.text === 'delete')
    if (writes || !found.has(table)) found.set(table, writes ? 'write' : 'read')
  })
  return [...found].map(([table, action]) => ({ table, action }))
}
