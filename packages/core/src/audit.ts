import { getContext, runAsTenant } from './context'
import { sql, transaction } from './db'
import { log, redact } from './logger'

export type AuditOutcome = 'success' | 'denied' | 'failure'

export interface AuditEntry {
  id: string
  tenant_id: string
  actor: string | null
  action: string
  resource_type: string | null
  resource_id: string | null
  outcome: AuditOutcome
  ip: string | null
  request_id: string | null
  data: Record<string, unknown>
  prev_hash: string
  hash: string
  created_at: Date
}

export interface AuditInput {
  resource?: { type: string; id?: string | null }
  outcome?: AuditOutcome
  data?: Record<string, unknown>
  /** Defaults to the tenant of the current context. */
  tenantId?: string
  /** Defaults to the subject of the current identity. */
  actor?: string | null
  ip?: string | null
}

const GENESIS = '0'.repeat(64)

/** JSON with sorted keys: jsonb does not preserve key order, the hash must not depend on it. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value ?? null)
}

function digest(prev: string, row: Record<string, unknown>): string {
  return new Bun.CryptoHasher('sha256').update(prev).update(canonical(row)).digest('hex')
}

const material = (row: { tenant_id: string; actor: string | null; action: string; resource_type: string | null; resource_id: string | null; outcome: string; ip: string | null; request_id: string | null; data: unknown; created_at: string }) => ({
  tenant_id: row.tenant_id,
  actor: row.actor,
  action: row.action,
  resource_type: row.resource_type,
  resource_id: row.resource_id,
  outcome: row.outcome,
  ip: row.ip,
  request_id: row.request_id,
  data: row.data,
  created_at: row.created_at,
})

/**
 * Records an audit entry for the tenant. Entries are append-only (enforced by the database) and
 * hash-chained per tenant, so removed or altered entries are detectable with `verifyAuditChain`.
 * Written in its own transaction: an audit of a denied or failed operation survives its rollback.
 * Data is redacted. Never throws: a failure to audit is logged as an error.
 */
export async function audit(action: string, input: AuditInput = {}): Promise<void> {
  const context = getContext()
  const tenantId = input.tenantId ?? context?.tenantId ?? context?.identity?.tenantId ?? null
  const actor = input.actor !== undefined ? input.actor : (context?.identity?.subject ?? null)
  const outcome = input.outcome ?? 'success'
  if (!tenantId) {
    log.info('audit', { action, actor, outcome, resource: input.resource, data: input.data })
    return
  }
  const redactedData = (redact(input.data ?? {}) as Record<string, unknown>) ?? {}
  // Preserve numeric LLM token counters on ai.run entries (generic `token` key rule still masks all strings).
  if (action === 'ai.run' && input.data?.usage && typeof input.data.usage === 'object') {
    const rawUsage = input.data.usage as Record<string, unknown>
    const usage: Record<string, number> = {}
    for (const k of ['inputTokens', 'outputTokens', 'totalTokens', 'cost']) {
      if (typeof rawUsage[k] === 'number' && Number.isFinite(rawUsage[k])) usage[k] = rawUsage[k]
    }
    if (Object.keys(usage).length > 0) redactedData.usage = usage
  }
  const row = {
    tenant_id: tenantId,
    actor,
    action,
    resource_type: input.resource?.type ?? null,
    resource_id: input.resource?.id ?? null,
    outcome,
    ip: input.ip ?? null,
    request_id: context?.requestId ?? null,
    data: redactedData,
    created_at: new Date().toISOString(),
  }
  try {
    await runAsTenant(tenantId, () =>
      transaction(async () => {
        await sql`select pg_advisory_xact_lock(hashtext(${`fellow_audit:${tenantId}`}))`
        const [last] = await sql<{ hash: string }>`select hash from fellow_audit_log where tenant_id = ${tenantId} order by id desc limit 1`
        const prev = last?.hash ?? GENESIS
        const hash = digest(prev, material(row))
        await sql`
          insert into fellow_audit_log (tenant_id, actor, action, resource_type, resource_id, outcome, ip, request_id, data, prev_hash, hash, created_at)
          values (${row.tenant_id}, ${row.actor}, ${row.action}, ${row.resource_type}, ${row.resource_id}, ${row.outcome}, ${row.ip}, ${row.request_id}, ${row.data}, ${prev}, ${hash}, ${row.created_at})`
      }),
    )
  } catch (cause) {
    log.error('audit.write_failed', { action, tenantId, error: (cause as Error).message })
  }
}

/** Audit entries of the current tenant, newest first. */
export function listAudit(filter: { action?: string; actor?: string; resourceType?: string; resourceId?: string; outcome?: AuditOutcome; limit?: number; beforeId?: string } = {}): Promise<AuditEntry[]> {
  return sql<AuditEntry>`
    select * from fellow_audit_log
    where (${filter.action ?? null}::text is null or action = ${filter.action ?? null})
      and (${filter.actor ?? null}::text is null or actor = ${filter.actor ?? null})
      and (${filter.resourceType ?? null}::text is null or resource_type = ${filter.resourceType ?? null})
      and (${filter.resourceId ?? null}::text is null or resource_id = ${filter.resourceId ?? null})
      and (${filter.outcome ?? null}::text is null or outcome = ${filter.outcome ?? null})
      and (${filter.beforeId ?? null}::bigint is null or id < ${filter.beforeId ?? null}::bigint)
    order by id desc
    limit ${Math.min(filter.limit ?? 50, 500)}`
}

export interface AuditVerification {
  ok: boolean
  entries: number
  /** First entry whose hash or link does not match. */
  brokenAt?: { id: string; reason: 'hash' | 'link' }
}

/**
 * Recomputes the hash chain of the current tenant. The oldest remaining entry is the trust anchor
 * (retention may have pruned older ones).
 */
export async function verifyAuditChain(): Promise<AuditVerification> {
  const rows = await sql<AuditEntry & { created_at: Date }>`select * from fellow_audit_log order by id`
  let prev: string | null = null
  for (const row of rows) {
    if (prev !== null && row.prev_hash !== prev) return { ok: false, entries: rows.length, brokenAt: { id: String(row.id), reason: 'link' } }
    const expected = digest(row.prev_hash, material({ ...row, created_at: new Date(row.created_at).toISOString() }))
    if (expected !== row.hash) return { ok: false, entries: rows.length, brokenAt: { id: String(row.id), reason: 'hash' } }
    prev = row.hash
  }
  return { ok: true, entries: rows.length }
}

/** Deletes audit entries of the current tenant older than `days` (retention). Returns how many. */
export async function pruneAudit(days: number): Promise<number> {
  return transaction(async () => {
    await sql`select set_config('fellow.audit_prune', 'on', true)`
    const rows = await sql`delete from fellow_audit_log where created_at < now() - ${`${days} days`}::interval returning 1`
    return rows.length
  })
}
