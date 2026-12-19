import { cache } from './cache'
import { runAsTenant, type Identity } from './context'
import { getPool } from './db'
import { FellowError } from './errors'
import { assertModuleAccess } from './lifecycle'

export interface Tenant {
  id: string
  slug: string
  name: string
  status: 'active' | 'suspended'
  domains: string[]
  /** Per-tenant limits (quotas), e.g. `{ "records.documents": 1000 }`. */
  limits: Record<string, number>
  settings: Record<string, unknown>
  created_at: Date
  updated_at: Date
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const CACHE_TTL = 30
const cacheKey = (id: string) => `tenant:${id}`

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')
}

export async function createTenant(input: { slug: string; name: string; domains?: string[]; limits?: Record<string, number>; settings?: Record<string, unknown>; id?: string }): Promise<Tenant> {
  if (!SLUG.test(input.slug)) throw new FellowError('tenant.invalid_slug', 'Tenant slug must be lowercase letters, digits and hyphens.', { status: 422 })
  const domains = (input.domains ?? []).map(normalizeDomain)
  try {
    const [tenant] = (await getPool()`
      insert into fellow_tenants (id, slug, name, domains, limits, settings)
      values (${input.id ?? crypto.randomUUID()}, ${input.slug}, ${input.name}, ${domains}, ${input.limits ?? {}}, ${input.settings ?? {}})
      returning *`) as Tenant[]
    return tenant!
  } catch (cause) {
    if (String((cause as Error).message).includes('duplicate key')) throw new FellowError('tenant.slug_taken', `Tenant "${input.slug}" already exists.`, { status: 409 })
    throw cause
  }
}

/** Tenant by id, cached for a few seconds (status checks run on every request). */
export async function getTenant(id: string): Promise<Tenant | null> {
  const cached = await cache.global.get<Tenant | { missing: true }>(cacheKey(id))
  if (cached) return 'missing' in cached ? null : cached
  const [tenant] = (await getPool()`select * from fellow_tenants where id = ${id}`) as Tenant[]
  await cache.global.set(cacheKey(id), tenant ?? { missing: true }, CACHE_TTL)
  return tenant ?? null
}

export async function findTenant(idOrSlug: string): Promise<Tenant | null> {
  const [tenant] = (await getPool()`select * from fellow_tenants where slug = ${idOrSlug} or id::text = ${idOrSlug}`) as Tenant[]
  return tenant ?? null
}

export async function listTenants(): Promise<Tenant[]> {
  return (await getPool()`select * from fellow_tenants order by slug`) as Tenant[]
}

export async function tenantForDomain(host: string): Promise<Tenant | null> {
  const domain = normalizeDomain(host)
  const [tenant] = (await getPool()`select * from fellow_tenants where ${domain} = any(domains)`) as Tenant[]
  return tenant ?? null
}

export async function updateTenant(id: string, changes: Partial<Pick<Tenant, 'name' | 'status' | 'domains' | 'limits' | 'settings'>>): Promise<Tenant> {
  const current = await findTenant(id)
  if (!current) throw new FellowError('tenant.not_found', 'Tenant not found.', { status: 404 })
  const next = { ...current, ...changes, domains: (changes.domains ?? current.domains).map(normalizeDomain) }
  const [tenant] = (await getPool()`
    update fellow_tenants set name = ${next.name}, status = ${next.status}, domains = ${next.domains}, limits = ${next.limits}, settings = ${next.settings}, updated_at = now()
    where id = ${current.id} returning *`) as Tenant[]
  await cache.global.delete(cacheKey(current.id))
  return tenant!
}

export const suspendTenant = (id: string) => updateTenant(id, { status: 'suspended' })
export const activateTenant = (id: string) => updateTenant(id, { status: 'active' })

export interface TenancyOptions {
  /** Refuse requests for suspended tenants. Default: false (true in the application template). */
  verifyStatus?: boolean
  /** Also refuse tenants that are not in the registry. Recommended in production. */
  requireRegistered?: boolean
  /** When the request host is a registered tenant domain, the identity must belong to that tenant. */
  verifyDomain?: boolean
}

/**
 * Validates the tenant of a request against the registry and the request domain. The tenant itself
 * always comes from the verified identity; this only adds policy (status, registration, domain).
 */
export async function verifyTenant(tenantId: string, request: Request | undefined, options: TenancyOptions): Promise<void> {
  if (!options.verifyStatus && !options.requireRegistered && !options.verifyDomain) return
  let tenant: Tenant | null
  try {
    tenant = await getTenant(tenantId)
  } catch (cause) {
    // Fail closed: without the registry the policy cannot be evaluated.
    throw new FellowError('tenant.registry_unavailable', 'The tenant registry is unavailable.', { status: 503, cause })
  }
  if (!tenant && options.requireRegistered) throw new FellowError('tenant.unknown', 'Unknown tenant.', { status: 403 })
  if (tenant?.status === 'suspended') throw new FellowError('tenant.suspended', 'This organization is suspended.', { status: 403 })
  if (options.verifyDomain && request) {
    const host = request.headers.get('host') ?? new URL(request.url).host
    const owner = await tenantForDomain(host).catch(() => null)
    if (owner && owner.id !== tenantId) throw new FellowError('tenant.domain_mismatch', 'This account does not belong to the organization of this domain.', { status: 403 })
  }
}

export interface RunAsServedTenantOptions {
  /** Also require this module to be installed, active and entitled for the tenant. */
  module?: string
  /** Optional identity to bind inside the tenant context. */
  identity?: Identity | null
}

/**
 * Runs `fn` inside `tenantId` only after confirming the tenant exists, is not suspended, and (when `module` is set)
 * can be served by that module. Fail-closed for public routes or jobs acting on behalf of a tenant.
 */
export async function runAsServedTenant<T>(
  tenantId: string,
  fn: () => T | Promise<T>,
  options: RunAsServedTenantOptions = {},
): Promise<T> {
  await verifyTenant(tenantId, undefined, { verifyStatus: true, requireRegistered: true })
  if (options.module) await assertModuleAccess(options.module, tenantId)
  return await runAsTenant(tenantId, fn, options.identity ?? null)
}
