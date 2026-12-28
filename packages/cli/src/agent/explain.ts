import { getPool } from '@fellowframework/core'
import { isSingleStatement, mainStatement, pieceAt, sqlWords } from '@fellowframework/core/project'

export interface ExplainResult {
  readOnly: true
  tenantId: string | null
  durationMs: number
  plan: unknown
  warnings: string[]
}

const DEFAULT_EXPLAIN_TIMEOUT_MS = 5_000

const ALLOWED_STATEMENTS = new Set(['select', 'with', 'table'])
const MUTATING_KEYWORDS = new Set([
  'insert', 'update', 'delete', 'merge', 'drop', 'alter', 'create', 'truncate', 'grant', 'revoke', 'copy', 'call',
  'do', 'set', 'reset', 'vacuum', 'analyze', 'reindex', 'cluster', 'lock', 'listen', 'notify', 'unlisten', 'discard',
  'begin', 'commit', 'rollback', 'prepare', 'execute', 'deallocate',
])
const NON_FUNCTION_KEYWORDS = new Set([
  'select', 'where', 'in', 'exists', 'any', 'all', 'values', 'case', 'cast', 'coalesce', 'nullif', 'filter', 'over', 'row', 'array',
])

/**
 * Rejects anything that is not a single read-only SELECT / WITH / TABLE query.
 * Uses the shared PostgreSQL lexical scanner (`pieceAt` / `sqlWords`) so nested block comments,
 * `E'...'` escaped strings, dollar-quoted literals and quoted identifiers cannot confuse the check.
 */
export function assertReadOnlyQuery(rawSql: string): string {
  const trimmed = rawSql.trim()
  if (!trimmed) throw new Error('SQL query is required.')
  for (let at = 0; at < trimmed.length; ) {
    const piece = pieceAt(trimmed, at)
    if (piece?.kind === 'comment' && piece.unclosed) {
      throw new Error('db:explain rejected an unclosed SQL comment.')
    }
    at = piece?.end ?? at + 1
  }
  const words = sqlWords(trimmed)
  if (words.length === 0) throw new Error('SQL query is required.')
  if (!isSingleStatement(words)) {
    throw new Error('Only a single SQL statement is allowed in db:explain.')
  }
  const statement = words.at(-1)?.text === ';' ? trimmed.slice(0, words.at(-1)!.start).trim() : trimmed
  const main = mainStatement(words)
  if (!main || !ALLOWED_STATEMENTS.has(main.text)) {
    throw new Error('db:explain only accepts read-only SELECT, WITH, or TABLE queries.')
  }
  for (const word of words) {
    if (!word.text.startsWith('"') && MUTATING_KEYWORDS.has(word.text)) {
      throw new Error('db:explain rejected a mutating or session-changing SQL keyword.')
    }
  }
  return statement
}

function collectPlanNodes(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectPlanNodes(item, out)
    return out
  }
  const record = node as Record<string, unknown>
  if (typeof record['Node Type'] === 'string') out.push(record)
  if (Array.isArray(record.Plans)) collectPlanNodes(record.Plans, out)
  return out
}

function extractCalledFunctions(sql: string): string[] {
  const words = sqlWords(sql)
  const names = new Set<string>()
  for (const word of words) {
    if (word.text.startsWith('"') || word.text === ';' || NON_FUNCTION_KEYWORDS.has(word.text)) continue
    if (/^\s*\(/.test(sql.slice(word.end))) names.add(word.text)
  }
  return [...names]
}

export type ReadOnlyCancelable<T> = Promise<T> & { cancel?(): void }
export type ReadOnlyExec = {
  (strings: TemplateStringsArray, ...values: unknown[]): ReadOnlyCancelable<unknown>
  unsafe(text: string): ReadOnlyCancelable<unknown>
}

/**
 * Runs a callback with a strictly validated read-only query inside `BEGIN READ ONLY`, optional tenant binding,
 * bounded `query.cancel()` timeout, and unconditional `ROLLBACK`.
 */
export async function runReadOnlyQuery(
  rawSql: string,
  options: { tenantId?: string | null; timeoutMs?: number },
  fn: (tx: ReadOnlyExec, safeSql: string, timed: <T>(start: () => ReadOnlyCancelable<T>) => Promise<T>) => Promise<void>,
): Promise<void> {
  const safeSql = assertReadOnlyQuery(rawSql)
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_EXPLAIN_TIMEOUT_MS)
  let completed = false

  const timed = async <T>(start: () => ReadOnlyCancelable<T>): Promise<T> => {
    const queryPromise = start()
    const timer = setTimeout(() => {
      try {
        queryPromise.cancel?.()
      } catch {}
    }, timeoutMs)
    timer.unref?.()
    try {
      return await queryPromise
    } finally {
      clearTimeout(timer)
    }
  }

  await getPool().begin(async (rawTx) => {
    const tx = rawTx as unknown as ReadOnlyExec
    await tx.unsafe('set transaction read only')
    if (options.tenantId) {
      await tx`select set_config('app.tenant_id', ${options.tenantId}, true)`
    }
    await fn(tx, safeSql, timed)
    completed = true
    await tx.unsafe('rollback')
  }).catch((cause: unknown) => {
    // Expected if the inner rollback closed the implicit transaction block cleanly.
    const message = cause instanceof Error ? cause.message : String(cause)
    if (!completed || !/no transaction in progress|already rolled back/i.test(message)) throw cause
  })
}

/**
 * Runs a strictly read-only `EXPLAIN (FORMAT JSON)` inside a `BEGIN READ ONLY` transaction (always rolled back)
 * with a bounded `query.cancel()` timeout. Also warns on sequential scans over RLS-protected tables and
 * non-`LEAKPROOF` functions that PostgreSQL refuses to push down into indexes under `FORCE ROW LEVEL SECURITY`.
 */
export async function explainQuery(
  rawSql: string,
  options: { tenantId?: string | null; timeoutMs?: number } = {},
): Promise<ExplainResult> {
  const started = performance.now()
  const warnings: string[] = []
  let plan: unknown = null
  const rlsTables = new Set<string>()
  const nonLeakproofFns = new Set<string>()

  await runReadOnlyQuery(rawSql, options, async (tx, safeSql, timed) => {
    const [row] = (await timed(() => tx.unsafe(`explain (format json) ${safeSql}`))) as { 'QUERY PLAN': unknown }[]
    plan = row?.['QUERY PLAN'] ?? null

    const nodes = collectPlanNodes(plan)
    const relationNames = [...new Set(nodes.map((n) => n['Relation Name']).filter((name): name is string => typeof name === 'string'))]
    if (relationNames.length > 0) {
      const rlsRows = (await tx`
        select c.relname as name
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = current_schema()
          and c.relname = any(${relationNames})
          and c.relrowsecurity
          and c.relforcerowsecurity
      `) as { name: string }[]
      for (const row of rlsRows) rlsTables.add(row.name)
    }

    const fns = extractCalledFunctions(safeSql)
    if (fns.length > 0 && rlsTables.size > 0) {
      const fnRows = (await tx`
        select distinct proname as name
        from pg_proc
        where proname = any(${fns})
          and not proleakproof
      `) as { name: string }[]
      for (const row of fnRows) nonLeakproofFns.add(row.name)
    }
  })

  const nodes = collectPlanNodes(plan)
  for (const node of nodes) {
    const type = node['Node Type']
    const table = typeof node['Relation Name'] === 'string' ? node['Relation Name'] : null
    if (type === 'Seq Scan' && table && rlsTables.has(table) && node.Filter) {
      warnings.push(`Sequential scan with Filter on FORCE RLS table "${table}". Consider an index on a LEAKPROOF expression or generated column.`)
    }
  }
  if (nonLeakproofFns.size > 0) {
    warnings.push(
      `Non-LEAKPROOF function(s) used against FORCE RLS table(s): ${[...nonLeakproofFns].sort().join(', ')}. PostgreSQL will not push them down into index conditions under forced RLS.`,
    )
  }

  return {
    readOnly: true,
    tenantId: options.tenantId ?? null,
    durationMs: Math.round(performance.now() - started),
    plan,
    warnings,
  }
}
