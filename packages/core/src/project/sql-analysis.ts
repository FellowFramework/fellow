export interface MigrationAnalysis {
  /** Tables created by the migration. */
  creates: string[]
  /** Created tables that declare a `tenant_id` column. */
  tenantTables: string[]
  /** Tables explicitly marked as shared by all tenants with a `-- fellow:global <table>` comment. */
  globalTables: string[]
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
  const globalTables = [...source.matchAll(/--\s*fellow:global\s+([a-z_][a-z0-9_]*)/gi)].map((match) => match[1]!.toLowerCase())
  const sql = stripComments(source)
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
    if (DESTRUCTIVE.some((pattern) => pattern.test(statement))) {
      destructive.push({ statement: compact, line })
    }
    if (!hasTenantSession) {
      for (const match of statement.matchAll(updateRe)) {
        dmlTargets.push({ action: 'update', table: match[1]!.toLowerCase(), line, statement: compact })
      }
      for (const match of statement.matchAll(deleteRe)) {
        dmlTargets.push({ action: 'delete', table: match[1]!.toLowerCase(), line, statement: compact })
      }
    }
    offset += statement.length + 1
  }
  return { creates, tenantTables, globalTables, rlsTables: [...enabled].filter((table) => forced.has(table)), destructive, dmlTargets }
}
