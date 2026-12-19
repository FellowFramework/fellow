import { redact } from '@fellowframework/core'
import { runReadOnlyQuery } from './explain'

export interface DbQueryResult {
  readOnly: true
  tenantId: string | null
  rowCount: number
  truncated: boolean
  durationMs: number
  columns: string[]
  rows: Record<string, unknown>[]
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const MAX_STRING_LENGTH = 500
const SENSITIVE_COLUMN = /(?:^|_)(?:pass(?:word|wd)?|pwd|secret|token|api_?key|private_?key|hash|salt|credential|otp|totp|ssn|cpf)(?:$|_)/i

export function assertLocalDbQueryAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (env.FELLOW_ENV === 'production' || env.NODE_ENV === 'production') {
    throw new Error('db:query is disabled in production environments (NODE_ENV / FELLOW_ENV = production).')
  }
}

/**
 * Normalizes Bun.SQL binary typed arrays (`Int32Array`, `Float32Array`) to plain JS arrays
 * (Bun follows Postgres wire format intentionally — oven-sh/bun#51179), masks sensitive columns,
 * runs `redact()` on strings/objects, and truncates long text values to keep agent token budgets small.
 */
export function sanitizeDbRow(row: Record<string, unknown>, extraSensitiveKeys: string[] = []): Record<string, unknown> {
  const extraLower = extraSensitiveKeys.map((k) => k.toLowerCase())
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    const keyLower = key.toLowerCase()
    if (SENSITIVE_COLUMN.test(keyLower) || extraLower.some((extra) => extra && keyLower.includes(extra))) {
      out[key] = '[redacted]'
      continue
    }
    out[key] = sanitizeCell(value)
  }
  return out
}

function sanitizeCell(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (value instanceof Int32Array || value instanceof Float32Array || value instanceof Int16Array || value instanceof Float64Array) {
    return Array.from(value)
  }
  if (value instanceof Uint8Array) {
    return `[bytes:${value.byteLength}]`
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') {
    const safe = String(redact(value))
    return safe.length > MAX_STRING_LENGTH ? `${safe.slice(0, MAX_STRING_LENGTH)}…` : safe
  }
  if (typeof value === 'object') return redact(value)
  return value
}

/**
 * Executes a strictly read-only SQL query inside a rolled-back `BEGIN READ ONLY` transaction with a forced
 * row limit (1..200, default 50), `query.cancel()` timeout, typed-array normalization, and redaction.
 */
export async function queryReadOnly(
  rawSql: string,
  options: { tenantId?: string | null; limit?: number; timeoutMs?: number; redactKeys?: string[] } = {},
): Promise<DbQueryResult> {
  assertLocalDbQueryAllowed()
  const rawLimit = options.limit ?? DEFAULT_LIMIT
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(rawLimit))) : DEFAULT_LIMIT
  const started = performance.now()
  let rows: Record<string, unknown>[] = []
  let truncated = false

  await runReadOnlyQuery(
    rawSql,
    { tenantId: options.tenantId, timeoutMs: options.timeoutMs },
    async (tx, safeSql, timed) => {
      const wrapped = `select * from (${safeSql}) as _fellow_q limit ${limit + 1}`
      const fetched = (await timed(() => tx.unsafe(wrapped))) as Record<string, unknown>[]
      if (fetched.length > limit) {
        truncated = true
        rows = fetched.slice(0, limit)
      } else {
        rows = fetched
      }
    },
  )

  const sanitized = rows.map((row) => sanitizeDbRow(row, options.redactKeys))
  const columns = sanitized.length > 0 ? Object.keys(sanitized[0]!) : []
  return {
    readOnly: true,
    tenantId: options.tenantId ?? null,
    rowCount: sanitized.length,
    truncated,
    durationMs: Math.round(performance.now() - started),
    columns,
    rows: sanitized,
  }
}
