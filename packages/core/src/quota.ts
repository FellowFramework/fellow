import { getContext } from './context'
import { sql, transaction } from './db'
import { FellowError } from './errors'
import { getApp } from './registry'
import { getTenant } from './tenants'

export interface QuotaDefinition {
  /** `<module>.<resource>`, e.g. `records.documents`. */
  name: string
  description: string
  /** Default limit per tenant. A tenant's `limits[name]` overrides it. */
  limit: number
  /** Counting period: `month`, `day`, or `total` (never resets, e.g. stored documents). */
  period: 'month' | 'day' | 'total'
}

const definitions = new Map<string, QuotaDefinition>()

export function defineQuota(definition: QuotaDefinition): QuotaDefinition {
  definitions.set(definition.name, definition)
  return definition
}

/** `operations.budget.ai` as a quota. It counts in millionths of a dollar, because one run costs a fraction of a cent. */
export function aiBudget(): QuotaDefinition | null {
  const usd = getApp().operations?.budget?.ai?.perTenantMonthlyUsd
  return usd === undefined ? null : { name: 'ai.cost.microusd', description: 'Cost of AI runs, in millionths of a US dollar (`operations.budget.ai`).', limit: Math.round(usd * 1_000_000), period: 'month' }
}

export function listQuotaDefinitions(): QuotaDefinition[] {
  const budget = aiBudget()
  return [...definitions.values(), ...(budget ? [budget] : [])].sort((a, b) => a.name.localeCompare(b.name))
}

function periodKey(period: QuotaDefinition['period'], now = new Date()): string {
  if (period === 'total') return 'total'
  const iso = now.toISOString()
  return period === 'month' ? iso.slice(0, 7) : iso.slice(0, 10)
}

function tenantOf(): string {
  const context = getContext()
  const tenantId = context?.tenantId ?? context?.identity?.tenantId
  if (!tenantId) throw new FellowError('tenant.required', 'Quotas require a tenant context.', { status: 403 })
  return tenantId
}

async function limitFor(quota: QuotaDefinition, tenantId: string): Promise<number> {
  const tenant = await getTenant(tenantId).catch(() => null)
  const override = tenant?.limits?.[quota.name]
  return typeof override === 'number' ? override : quota.limit
}

export interface QuotaUsage {
  quota: string
  period: string
  used: number
  limit: number
  remaining: number
}

/**
 * Consumes `amount` units of a quota for the current tenant, atomically. Throws 429 `quota.exceeded`
 * (nothing is consumed) when the limit would be passed. Runs in the caller's transaction when there is one,
 * so a rolled-back operation does not consume quota.
 */
export async function consumeQuota(quota: QuotaDefinition, amount = 1): Promise<QuotaUsage> {
  const tenantId = tenantOf()
  const limit = await limitFor(quota, tenantId)
  const period = periodKey(quota.period)
  return transaction(async () => {
    const [row] = await sql<{ used: string }>`
      insert into fellow_quota_usage (tenant_id, quota, period, used) values (${tenantId}, ${quota.name}, ${period}, ${amount})
      on conflict (tenant_id, quota, period) do update set used = fellow_quota_usage.used + ${amount}, updated_at = now()
      where fellow_quota_usage.used + ${amount} <= ${limit}
      returning used`
    if (!row || (Number(row.used) > limit)) {
      throw new FellowError('quota.exceeded', `Quota "${quota.name}" exceeded.`, { status: 429, details: { quota: quota.name, limit, period } })
    }
    const used = Number(row.used)
    return { quota: quota.name, period, used, limit, remaining: limit - used }
  })
}

/**
 * Records units that were already spent, even past the limit: what an operation really cost is known only after it ran.
 * Nothing is refused here; the next `consumeQuota` is, once the count is over the limit.
 */
export async function recordQuotaUsage(quota: QuotaDefinition, amount: number): Promise<void> {
  await addQuotaUsage(quota, amount)
}

/** `recordQuotaUsage`, with the total after it: of the calls that ran together, one sees the limit being passed. */
export async function addQuotaUsage(quota: QuotaDefinition, amount: number): Promise<number> {
  const tenantId = tenantOf()
  const [row] = await sql<{ used: string }>`
    insert into fellow_quota_usage (tenant_id, quota, period, used) values (${tenantId}, ${quota.name}, ${periodKey(quota.period)}, ${amount})
    on conflict (tenant_id, quota, period) do update set used = fellow_quota_usage.used + ${amount}, updated_at = now()
    returning used`
  return Number(row!.used)
}

/** Gives units back (e.g. a stored document was deleted, for `total` quotas). */
export async function releaseQuota(quota: QuotaDefinition, amount = 1): Promise<void> {
  const tenantId = tenantOf()
  await sql`update fellow_quota_usage set used = greatest(0, used - ${amount}), updated_at = now() where tenant_id = ${tenantId} and quota = ${quota.name} and period = ${periodKey(quota.period)}`
}

export async function quotaUsage(quota: QuotaDefinition): Promise<QuotaUsage> {
  const tenantId = tenantOf()
  const period = periodKey(quota.period)
  const limit = await limitFor(quota, tenantId)
  const [row] = await sql<{ used: string }>`select used from fellow_quota_usage where tenant_id = ${tenantId} and quota = ${quota.name} and period = ${period}`
  const used = Number(row?.used ?? 0)
  return { quota: quota.name, period, used, limit, remaining: Math.max(0, limit - used) }
}
