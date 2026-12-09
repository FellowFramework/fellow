import { cache } from './cache'
import { getContext } from './context'
import { getPool } from './db'
import { FellowError } from './errors'

export interface FlagDefinition {
  /** `<module>.<flag>`, e.g. `records.digital_signature`. */
  name: string
  description: string
  /** Value when nothing is configured. */
  default: boolean
}

const definitions = new Map<string, FlagDefinition>()

/** Declares a feature flag (`<module>.<flag>`). Modules declare flags alongside their services or config. */
export function defineFlag(definition: FlagDefinition): FlagDefinition {
  definitions.set(definition.name, definition)
  return definition
}

export function listFlagDefinitions(): FlagDefinition[] {
  return [...definitions.values()].sort((a, b) => a.name.localeCompare(b.name))
}

interface FlagRow {
  flag: string
  tenant_id: string | null
  enabled: boolean
  rollout: number | null
}

const CACHE_TTL = 15

/** Stable bucket 0–99 for a tenant and flag: percentage rollouts do not flicker between requests. */
export function rolloutBucket(tenantId: string, flag: string): number {
  return Number(BigInt(`0x${new Bun.CryptoHasher('sha256').update(`${flag}:${tenantId}`).digest('hex').slice(0, 8)}`) % 100n)
}

async function rows(flag: string): Promise<FlagRow[]> {
  const key = `flag:${flag}`
  const cached = await cache.global.get<FlagRow[]>(key)
  if (cached) return cached
  const found = (await getPool()`select flag, tenant_id, enabled, rollout from fellow_feature_flags where flag = ${flag}`) as FlagRow[]
  await cache.global.set(key, found, CACHE_TTL)
  return found
}

/**
 * Whether a flag is on for a tenant (default: the current one, or `null` on routes with `tenant: 'none'`).
 * Precedence: tenant override (when a tenant is present), then the global setting (`tenant_id IS NULL`, with optional
 * percentage rollout when a tenant is present), then the declared default.
 */
export async function isEnabled(flag: string, tenantId: string | null = getContext()?.tenantId ?? getContext()?.identity?.tenantId ?? null): Promise<boolean> {
  const definition = definitions.get(flag)
  let configured: FlagRow[]
  try {
    configured = await rows(flag)
  } catch {
    configured = []
  }
  const own = tenantId ? configured.find((row) => row.tenant_id === tenantId) : undefined
  if (own) return own.enabled
  const global = configured.find((row) => row.tenant_id === null)
  if (global) {
    if (!global.enabled) return false
    if (global.rollout === null || global.rollout >= 100) return true
    return tenantId ? rolloutBucket(tenantId, flag) < global.rollout : false
  }
  return definition?.default ?? false
}

/** Flags enabled for the current context (tenant or global), among the declared ones. */
export async function enabledFlags(): Promise<string[]> {
  const out: string[] = []
  for (const definition of definitions.values()) if (await isEnabled(definition.name)) out.push(definition.name)
  return out.sort()
}

/** Sets a flag globally (`tenantId: null`) or for one tenant. Operators only: not tenant-scoped. */
export async function setFlag(flag: string, options: { tenantId: string | null; enabled: boolean; rollout?: number | null }): Promise<void> {
  if (options.rollout != null && (options.rollout < 0 || options.rollout > 100)) throw new FellowError('flag.invalid_rollout', 'Rollout must be between 0 and 100.', { status: 422 })
  await getPool()`
    insert into fellow_feature_flags (flag, tenant_id, enabled, rollout) values (${flag}, ${options.tenantId}, ${options.enabled}, ${options.rollout ?? null})
    on conflict (flag, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'))
    do update set enabled = excluded.enabled, rollout = excluded.rollout, updated_at = now()`
  await cache.global.delete(`flag:${flag}`)
}

export async function clearFlag(flag: string, tenantId: string | null): Promise<void> {
  await getPool()`delete from fellow_feature_flags where flag = ${flag} and tenant_id is not distinct from ${tenantId}`
  await cache.global.delete(`flag:${flag}`)
}

export async function listFlags(): Promise<FlagRow[]> {
  return (await getPool()`select flag, tenant_id, enabled, rollout from fellow_feature_flags order by flag, tenant_id nulls first`) as FlagRow[]
}
