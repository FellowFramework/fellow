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
  /** Statements that destroy data or structure. */
  destructive: { statement: string; line: number }[]
  /** Top-level UPDATE or DELETE statements that run without setting `app.tenant_id`. */
  dmlTargets: { action: 'update' | 'delete'; table: string; line: number; statement: string }[]
}

function stripComments(source: string): string {
  // Keeps line count intact so reported lines stay accurate.
  return source.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''))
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
  /\balter\s+column\s+\S+\s+(set\s+data\s+)?type\b/i,
]

const name = String.raw`(?:"?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?`

/** Static analysis of a migration. Heuristic by design: it reads SQL text, it does not execute it. */
export function analyzeMigration(source: string): MigrationAnalysis {
  const marked = (mark: string) => [...source.matchAll(new RegExp(String.raw`--\s*fellow:${mark}\s+([a-z_][a-z0-9_]*)`, 'gi'))].map((match) => match[1]!.toLowerCase())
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
  for (const match of sql.matchAll(new RegExp(String.raw`alter\s+table\s+(?:only\s+)?${name}\s+(enable|force)\s+row\s+level\s+security`, 'gi'))) {
    ;(match[2]!.toLowerCase() === 'enable' ? enabled : forced).add(match[1]!.toLowerCase())
  }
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
    if (patterns.some((pattern) => pattern.test(statement))) {
      destructive.push({ statement: compact, line })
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
  return { creates, tenantTables, globalTables: marked('global'), vacuumTables: marked('vacuum'), rlsTables: [...enabled].filter((table) => forced.has(table)), destructive, dmlTargets }
}
