import { record, type AuditInput } from './audit'
import { cache } from './cache'
import { getContext } from './context'
import { getPool } from './db'
import { FellowError } from './errors'
import type { ModuleManifest } from './module'
import { getApp } from './registry'

export type ModuleStatus = 'installed' | 'disabled' | 'updating' | 'uninstalled'
export type TenantModuleStatus = 'active' | 'suspended'

export interface InstalledModule {
  id: string
  version: string
  status: ModuleStatus
  installed_at: Date
  updated_at: Date
}

export interface Entitlement {
  tenant_id: string
  key: string
  expires_at: Date | null
  source: string | null
  granted_at: Date
}

/**
 * What a tenant has is saved at once, and its record with it, also inside a transaction: what comes next in the same request
 * asks for it on another connection.
 */
const recorded = (action: string, input: AuditInput) => record(action, input, false)

/** Why a module cannot serve a tenant. `ok` when it can. */
export type ModuleAccess = 'ok' | 'not_installed' | 'disabled' | 'updating' | 'inactive' | 'suspended' | 'not_entitled'

const CACHE_TTL = 15
const accessKey = (tenantId: string) => `modules:${tenantId}`

function manifestOf(id: string, manifests: ModuleManifest[] = getApp().modules): ModuleManifest | undefined {
  return manifests.find((manifest) => manifest.id === id)
}

export async function installedModules(): Promise<InstalledModule[]> {
  return (await getPool()`select * from fellow_modules order by id`) as InstalledModule[]
}

export async function installedModule(id: string): Promise<InstalledModule | null> {
  const [row] = (await getPool()`select * from fellow_modules where id = ${id}`) as InstalledModule[]
  return row ?? null
}

/** Records a module as installed at a version (used by `fellow migrate` and `module:upgrade`). */
export async function recordInstalled(id: string, version: string): Promise<void> {
  await getPool()`
    insert into fellow_modules (id, version, status) values (${id}, ${version}, 'installed')
    on conflict (id) do update set version = excluded.version,
      status = case when fellow_modules.status = 'disabled' then 'disabled' else 'installed' end, updated_at = now()`
  await invalidateModuleCache()
}

export async function setModuleStatus(id: string, status: ModuleStatus): Promise<void> {
  const rows = await getPool()`update fellow_modules set status = ${status}, updated_at = now() where id = ${id} returning id`
  if (rows.length === 0) throw new FellowError('module.not_installed', `Module "${id}" is not installed. Run \`fellow migrate\`.`, { status: 404 })
  await invalidateModuleCache()
}

/** Changes in the module tables are visible to other processes after at most CACHE_TTL seconds. */
async function invalidateModuleCache(tenantId?: string): Promise<void> {
  if (tenantId) {
    await cache.global.delete(accessKey(tenantId))
    return
  }
  await cache.global.delete('modules:global')
  const previous = (await cache.global.get<number>('modules:epoch')) ?? 0
  await cache.global.set('modules:epoch', Math.max(Date.now(), previous + 1), 0)
}

interface TenantSnapshot {
  epoch: number
  installed: Record<string, ModuleStatus>
  activations: Record<string, TenantModuleStatus>
  entitlements: string[]
}

async function snapshot(tenantId: string): Promise<TenantSnapshot> {
  const epoch = (await cache.global.get<number>('modules:epoch')) ?? 0
  const cached = await cache.global.get<TenantSnapshot>(accessKey(tenantId))
  if (cached && cached.epoch === epoch) return cached
  const pool = getPool()
  const [installed, activations, entitlements] = await Promise.all([
    pool`select id, status from fellow_modules` as Promise<{ id: string; status: ModuleStatus }[]>,
    pool`select module, status from fellow_tenant_modules where tenant_id = ${tenantId}` as Promise<{ module: string; status: TenantModuleStatus }[]>,
    pool`select key from fellow_entitlements where tenant_id = ${tenantId} and (expires_at is null or expires_at > now())` as Promise<{ key: string }[]>,
  ])
  const value: TenantSnapshot = {
    epoch,
    installed: Object.fromEntries(installed.map((row) => [row.id, row.status])),
    activations: Object.fromEntries(activations.map((row) => [row.module, row.status])),
    entitlements: entitlements.map((row) => row.key),
  }
  await cache.global.set(accessKey(tenantId), value, CACHE_TTL)
  return value
}

/** Whether a module may serve a tenant: installed and enabled, active for the tenant and every entitlement granted. */
export async function moduleAccess(moduleId: string, tenantId: string, manifests: ModuleManifest[] = getApp().modules): Promise<ModuleAccess> {
  const manifest = manifestOf(moduleId, manifests)
  if (!manifest) return 'not_installed'
  const state = await snapshot(tenantId)
  const status = state.installed[moduleId]
  if (!status || status === 'uninstalled') return 'not_installed'
  if (status === 'disabled') return 'disabled'
  if (status === 'updating') return 'updating'
  if (!manifest.core) {
    const activation = state.activations[moduleId]
    if (!activation) return 'inactive'
    if (activation === 'suspended') return 'suspended'
  }
  if (manifest.entitlements.some((key) => !state.entitlements.includes(key))) return 'not_entitled'
  return 'ok'
}

interface GlobalSnapshot {
  epoch: number
  installed: Record<string, ModuleStatus>
}

async function globalSnapshot(): Promise<GlobalSnapshot> {
  const epoch = (await cache.global.get<number>('modules:epoch')) ?? 0
  const cached = await cache.global.get<GlobalSnapshot>('modules:global')
  if (cached && cached.epoch === epoch) return cached
  const installed = (await getPool()`select id, status from fellow_modules`) as { id: string; status: ModuleStatus }[]
  const value: GlobalSnapshot = {
    epoch,
    installed: Object.fromEntries(installed.map((row) => [row.id, row.status])),
  }
  await cache.global.set('modules:global', value, CACHE_TTL)
  return value
}

/**
 * Checks global module availability for non-core routes/pages without a tenant (`tenant: 'none'`) when `moduleActivation` is on.
 * Core modules are always active. Globally disabled or uninstalled non-core modules return 404; updating modules return 503.
 */
export async function assertModuleEnabled(moduleId: string): Promise<void> {
  if (manifestOf(moduleId)?.core) return
  const state = await globalSnapshot()
  const status = state.installed[moduleId]
  if (status === 'disabled' || status === 'uninstalled') throw new FellowError('route.not_found', 'Not found.', { status: 404 })
  if (status === 'updating') throw new FellowError('module.updating', 'This module is being updated. Try again shortly.', { status: 503 })
}

/** Throws the error a request gets when a module cannot serve the tenant. Inactive modules look absent (404). */
export async function assertModuleAccess(moduleId: string, tenantId: string): Promise<void> {
  const access = await moduleAccess(moduleId, tenantId)
  if (access === 'ok') return
  if (access === 'suspended') throw new FellowError('module.suspended', 'This module is suspended for your organization.', { status: 403 })
  if (access === 'not_entitled') throw new FellowError('module.not_entitled', 'Your organization has not contracted this module.', { status: 403 })
  if (access === 'updating') throw new FellowError('module.updating', 'This module is being updated. Try again shortly.', { status: 503 })
  throw new FellowError('route.not_found', 'Not found.', { status: 404 })
}

/** Ids of the modules that can serve the current (or given) tenant. */
export async function activeModules(tenantId: string | null = getContext()?.tenantId ?? getContext()?.identity?.tenantId ?? null): Promise<string[]> {
  if (!tenantId) return getApp().modules.filter((m) => m.core).map((m) => m.id)
  const out: string[] = []
  for (const manifest of getApp().modules) if ((await moduleAccess(manifest.id, tenantId)) === 'ok') out.push(manifest.id)
  return out
}

export async function isModuleActive(moduleId: string, tenantId?: string): Promise<boolean> {
  const tenant = tenantId ?? getContext()?.tenantId ?? getContext()?.identity?.tenantId
  return tenant ? (await moduleAccess(moduleId, tenant)) === 'ok' : false
}

function dependentsOf(id: string, manifests: ModuleManifest[]): ModuleManifest[] {
  return manifests.filter((manifest) => id in manifest.dependencies)
}

/**
 * Activates a module for a tenant. Requires it installed and enabled, every dependency already able to
 * serve the tenant, and its entitlements granted. Never runs migrations: code and schema come from the release.
 */
export async function activateModule(tenantId: string, id: string, manifests: ModuleManifest[] = getApp().modules): Promise<void> {
  const manifest = manifestOf(id, manifests)
  if (!manifest) throw new FellowError('module.unknown', `Module "${id}" is not part of this release.`, { status: 404 })
  if (manifest.core) throw new FellowError('module.core', `Module "${id}" is core: it is always active.`, { status: 409 })
  const installed = await installedModule(id)
  if (!installed || installed.status === 'uninstalled') throw new FellowError('module.not_installed', `Module "${id}" is not installed. Run \`fellow migrate\`.`, { status: 409 })
  if (installed.status !== 'installed') throw new FellowError('module.unavailable', `Module "${id}" is ${installed.status}.`, { status: 409 })
  await invalidateModuleCache(tenantId)
  const blocked: string[] = []
  for (const dependency of Object.keys(manifest.dependencies)) {
    if (!manifestOf(dependency, manifests)) continue
    if ((await moduleAccess(dependency, tenantId, manifests)) !== 'ok') blocked.push(dependency)
  }
  if (blocked.length > 0) throw new FellowError('module.dependencies_inactive', `Activate the dependencies first: ${blocked.join(', ')}.`, { status: 409, details: { dependencies: blocked } })
  const state = await snapshot(tenantId)
  const missing = manifest.entitlements.filter((key) => !state.entitlements.includes(key))
  if (missing.length > 0) throw new FellowError('module.not_entitled', `Missing entitlements: ${missing.join(', ')}.`, { status: 409, details: { entitlements: missing } })
  await getPool()`
    insert into fellow_tenant_modules (tenant_id, module, status) values (${tenantId}, ${id}, 'active')
    on conflict (tenant_id, module) do update set status = 'active', updated_at = now()`
  await invalidateModuleCache(tenantId)
  await recorded('module.activated', { tenantId, resource: { type: 'module', id }, data: { version: installed.version } })
}

/** Deactivates a module for a tenant. Data is kept. Refused while active modules depend on it. */
export async function deactivateModule(tenantId: string, id: string, manifests: ModuleManifest[] = getApp().modules): Promise<void> {
  const manifest = manifestOf(id, manifests)
  if (manifest?.core) throw new FellowError('module.core', `Module "${id}" is core: it cannot be deactivated.`, { status: 409 })
  await invalidateModuleCache(tenantId)
  const dependents: string[] = []
  for (const dependent of dependentsOf(id, manifests)) if ((await moduleAccess(dependent.id, tenantId, manifests)) === 'ok' && !dependent.core) dependents.push(dependent.id)
  if (dependents.length > 0) throw new FellowError('module.has_dependents', `Deactivate first: ${dependents.join(', ')}.`, { status: 409, details: { dependents } })
  await getPool()`delete from fellow_tenant_modules where tenant_id = ${tenantId} and module = ${id}`
  await invalidateModuleCache(tenantId)
  await recorded('module.deactivated', { tenantId, resource: { type: 'module', id } })
}

/** Suspends (or resumes) a module for a tenant, e.g. for non-payment. Users get 403 `module.suspended`. */
export async function suspendModule(tenantId: string, id: string, suspended = true): Promise<void> {
  const rows = await getPool()`update fellow_tenant_modules set status = ${suspended ? 'suspended' : 'active'}, updated_at = now() where tenant_id = ${tenantId} and module = ${id} returning 1`
  if (rows.length === 0) throw new FellowError('module.inactive', `Module "${id}" is not active for this tenant.`, { status: 409 })
  await invalidateModuleCache(tenantId)
  await recorded(suspended ? 'module.suspended' : 'module.resumed', { tenantId, resource: { type: 'module', id } })
}

export async function tenantModules(tenantId: string): Promise<{ module: string; status: TenantModuleStatus; activated_at: Date }[]> {
  return (await getPool()`select module, status, activated_at from fellow_tenant_modules where tenant_id = ${tenantId} order by module`) as never
}

/** Tenants for which a module is active or suspended. */
export async function tenantsUsing(id: string): Promise<string[]> {
  return ((await getPool()`select tenant_id from fellow_tenant_modules where module = ${id}`) as { tenant_id: string }[]).map((row) => row.tenant_id)
}

// Entitlements: what a tenant contracted. Keys are free-form, declared by modules (`entitlements` in the manifest).

export async function grantEntitlement(tenantId: string, key: string, options: { expiresAt?: Date | null; source?: string } = {}): Promise<void> {
  await getPool()`
    insert into fellow_entitlements (tenant_id, key, expires_at, source) values (${tenantId}, ${key}, ${options.expiresAt ?? null}, ${options.source ?? null})
    on conflict (tenant_id, key) do update set expires_at = excluded.expires_at, source = excluded.source, granted_at = now()`
  await invalidateModuleCache(tenantId)
  await recorded('entitlement.granted', { tenantId, resource: { type: 'entitlement', id: key }, data: { expiresAt: options.expiresAt?.toISOString() ?? null, source: options.source ?? null } })
}

export async function revokeEntitlement(tenantId: string, key: string): Promise<void> {
  await getPool()`delete from fellow_entitlements where tenant_id = ${tenantId} and key = ${key}`
  await invalidateModuleCache(tenantId)
  await recorded('entitlement.revoked', { tenantId, resource: { type: 'entitlement', id: key } })
}

export async function listEntitlements(tenantId: string): Promise<Entitlement[]> {
  return (await getPool()`select * from fellow_entitlements where tenant_id = ${tenantId} order by key`) as Entitlement[]
}

/** Whether the current (or given) tenant holds a valid entitlement. */
export async function hasEntitlement(key: string, tenantId: string | null = getContext()?.tenantId ?? getContext()?.identity?.tenantId ?? null): Promise<boolean> {
  if (!tenantId) return false
  return (await snapshot(tenantId)).entitlements.includes(key)
}
