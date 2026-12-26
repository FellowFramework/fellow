import { audit, writer } from './audit'
import type { BearerAuthenticator, BearerIdentity } from './auth'
import { cache } from './cache'
import { getContext, useTenant } from './context'
import { afterCommit, getPool, sql, transaction } from './db'
import { FellowError } from './errors'

export const DEFAULT_API_KEY_PREFIX = 'flw_live_'
export const DEFAULT_API_KEY_MATCH_PREFIX = 'flw_'

const PREFIX_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/i
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const hashKey = (secret: string) => new Bun.CryptoHasher('sha256').update(secret).digest('hex')
const randomSecretPart = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const cacheKeyOf = (hash: string) => `apikey:${hash}`

export interface ApiKeyRecord {
  id: string
  tenantId: string
  name: string
  /** Non-secret identifying prefix shown in UIs and audit logs (for example `flw_live_Ab3dEf`). */
  prefix: string
  subject: string
  roles: string[]
  permissions: string[]
  createdBy: string | null
  lastUsedAt: Date | null
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
}

export interface CreateApiKeyInput {
  /** Human-readable name (for example `"Webmail integration"`). */
  name: string
  /** Module roles granted to this key (expanded into permissions on every request). */
  roles?: string[]
  /** Explicit permission grants in addition to `roles`. */
  permissions?: string[]
  /** Optional stable subject recorded in identity and audit logs. Defaults to `apikey:<id>`. */
  subject?: string
  /** Secret prefix. Must be 2–24 ASCII characters (`a-z`, `0-9`, `_`, `-`). Default: `'flw_live_'`. */
  prefix?: string
  /** Explicit expiration timestamp (`null` = no expiration). */
  expiresAt?: Date | null
  /** Convenience relative expiration in days (ignored when `expiresAt` is explicitly provided). */
  expiresInDays?: number
}

export interface CreatedApiKey {
  /** Stored key metadata (never includes the secret or hash). */
  key: ApiKeyRecord
  /** Plaintext secret returned **once** at creation time. Store it securely; Fellow only keeps its SHA-256 hash. */
  secret: string
}

export interface RotateApiKeyOptions {
  /** New expiration timestamp (`null` = no expiration). Omit to preserve the previous key's expiration. */
  expiresAt?: Date | null
  /** Convenience relative expiration in days. */
  expiresInDays?: number
  /** Override secret prefix for the replacement key. */
  prefix?: string
}

export interface ApiKeyBearerOptions {
  /**
   * Required token prefix for fast-path filtering (tokens without this prefix are declined immediately with zero
   * database queries). Default: `'flw_'` (matches `flw_live_...`, `flw_test_...`, etc.).
   */
  prefix?: string
  /**
   * Optional positive cache TTL in seconds in `cache.global` keyed by SHA-256 of the key. Default: `0` (always reads
   * PostgreSQL by unique `key_hash` index so revocations take effect immediately across all instances).
   */
  cacheTtlSeconds?: number
  /** Update `last_used_at` when the key authenticates a request. Default: `true`. */
  touchLastUsed?: boolean
  /** Minimum interval in seconds between `last_used_at` writes for the same key. Default: `60`. */
  updateLastUsedIntervalSeconds?: number
  /**
   * `true`: a key enters only where the contract names a permission. Without it, a key that was given one permission
   * enters every route with `access: 'authenticated'` too, which is what a person who signed in can do (`fellow check`
   * says which: FW-ROUTE-017). `false` says that this is what the application wants. *Preview.*
   */
  permissionsOnly?: boolean
}

interface ApiKeyRow {
  id: string
  tenant_id: string
  name: string
  prefix: string
  key_hash?: string
  subject: string
  roles: string[]
  permissions: string[]
  created_by: string | null
  last_used_at: Date | null
  expires_at: Date | null
  revoked_at: Date | null
  created_at: Date
}

function toRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    prefix: row.prefix,
    subject: row.subject,
    roles: row.roles ?? [],
    permissions: row.permissions ?? [],
    createdBy: row.created_by ?? null,
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
    expiresAt: row.expires_at ? new Date(row.expires_at) : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    createdAt: new Date(row.created_at),
  }
}

function validatePrefix(prefix: string): string {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new FellowError('api_key.invalid', 'API key prefix must start with a letter and be 2–24 ASCII characters (letters, digits, _ or -).', { status: 422 })
  }
  return prefix
}

function resolveExpiry(expiresAt: Date | null | undefined, expiresInDays: number | undefined): Date | null {
  if (expiresAt !== undefined) {
    if (expiresAt === null) return null
    if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
      throw new FellowError('api_key.invalid', 'expiresAt must be a valid Date or null.', { status: 422 })
    }
    return expiresAt
  }
  if (expiresInDays !== undefined) {
    if (!Number.isFinite(expiresInDays) || expiresInDays <= 0) {
      throw new FellowError('api_key.invalid', 'expiresInDays must be a positive number.', { status: 422 })
    }
    return new Date(Date.now() + expiresInDays * 86_400_000)
  }
  return null
}

function normalizeScope(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((entry) => entry.trim()).filter(Boolean))]
}

/** Inside a transaction the key is still good for the others until it ends: forgotten before, it would be kept again. */
const forget = (keyHash: string) => afterCommit(() => cache.global.delete(cacheKeyOf(keyHash)).catch(() => {}))

/**
 * Creates a tenant-scoped, revocable service API key for the active tenant (`useTenant()`).
 * Only the SHA-256 hash is stored in `fellow_api_keys`; the plaintext `secret` is returned once and audited
 * (`api_key.created`, without the secret).
 */
export async function createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey> {
  const tenantId = useTenant()
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 120) {
    throw new FellowError('api_key.invalid', 'API key name must be between 1 and 120 characters.', { status: 422 })
  }
  const roles = normalizeScope(input.roles)
  const permissions = normalizeScope(input.permissions)
  if (roles.length === 0 && permissions.length === 0) {
    throw new FellowError('api_key.invalid_scope', 'An API key must grant at least one role or permission.', { status: 422 })
  }
  const keyPrefix = validatePrefix(input.prefix ?? DEFAULT_API_KEY_PREFIX)
  const expiresAt = resolveExpiry(input.expiresAt, input.expiresInDays)
  const id = crypto.randomUUID()
  const subject = input.subject?.trim() || `apikey:${id}`
  const body = randomSecretPart()
  const secret = `${keyPrefix}${body}`
  const displayPrefix = `${keyPrefix}${body.slice(0, 6)}`
  const keyHash = hashKey(secret)
  const createdBy = getContext()?.identity?.subject ?? null

  const [row] = (await writer()`
    insert into fellow_api_keys (id, tenant_id, name, prefix, key_hash, subject, roles, permissions, created_by, expires_at)
    values (${id}, ${tenantId}, ${name}, ${displayPrefix}, ${keyHash}, ${subject}, ${roles}, ${permissions}, ${createdBy}, ${expiresAt})
    returning id, tenant_id, name, prefix, subject, roles, permissions, created_by, last_used_at, expires_at, revoked_at, created_at`) as ApiKeyRow[]

  const key = toRecord(row!)
  await audit('api_key.created', {
    resource: { type: 'api_key', id: key.id },
    data: { name: key.name, prefix: key.prefix, subject: key.subject, roles: key.roles, permissions: key.permissions, expiresAt: key.expiresAt?.toISOString() ?? null },
  })
  return { key, secret }
}

/** Lists service API keys belonging to the active tenant (`useTenant()`). Never exposes secrets or hashes. */
export async function listApiKeys(options: { includeRevoked?: boolean } = {}): Promise<ApiKeyRecord[]> {
  const tenantId = useTenant()
  const rows = (options.includeRevoked
    ? await writer()`
        select id, tenant_id, name, prefix, subject, roles, permissions, created_by, last_used_at, expires_at, revoked_at, created_at
        from fellow_api_keys where tenant_id = ${tenantId} order by created_at desc`
    : await writer()`
        select id, tenant_id, name, prefix, subject, roles, permissions, created_by, last_used_at, expires_at, revoked_at, created_at
        from fellow_api_keys where tenant_id = ${tenantId} and revoked_at is null order by created_at desc`) as ApiKeyRow[]
  return rows.map(toRecord)
}

/**
 * Revokes an active service API key belonging to the active tenant (`useTenant()`).
 * Invalidates any cached entry immediately and writes an `api_key.revoked` audit record.
 * Returns `false` when the key does not exist, belongs to another tenant, or was already revoked.
 */
export async function revokeApiKey(id: string): Promise<boolean> {
  const tenantId = useTenant()
  if (!UUID_PATTERN.test(id)) return false
  const [row] = (await writer()`
    update fellow_api_keys set revoked_at = now()
    where id = ${id} and tenant_id = ${tenantId} and revoked_at is null
    returning key_hash, name, prefix`) as { key_hash: string; name: string; prefix: string }[]
  if (!row) return false
  await forget(row.key_hash)
  await audit('api_key.revoked', {
    resource: { type: 'api_key', id },
    data: { name: row.name, prefix: row.prefix },
  })
  return true
}

/**
 * Atomically revokes an active API key of the current tenant and issues a replacement with the same name and scope.
 * Returns `null` when the key does not exist, belongs to another tenant, or was already revoked.
 */
export async function rotateApiKey(id: string, options: RotateApiKeyOptions = {}): Promise<CreatedApiKey | null> {
  const tenantId = useTenant()
  if (!UUID_PATTERN.test(id)) return null
  const createdBy = getContext()?.identity?.subject ?? null
  const rotated = await transaction(async () => {
    const [old] = (await sql`
      update fellow_api_keys set revoked_at = now()
      where id = ${id} and tenant_id = ${tenantId} and revoked_at is null
      returning id, tenant_id, name, prefix, key_hash, subject, roles, permissions, expires_at`) as (ApiKeyRow & { key_hash: string })[]
    if (!old) return null

    const inferredPrefix = old.prefix.length > 6 && PREFIX_PATTERN.test(old.prefix.slice(0, -6)) ? old.prefix.slice(0, -6) : DEFAULT_API_KEY_PREFIX
    const keyPrefix = validatePrefix(options.prefix ?? inferredPrefix)
    const expiresAt =
      options.expiresAt !== undefined || options.expiresInDays !== undefined
        ? resolveExpiry(options.expiresAt, options.expiresInDays)
        : old.expires_at
          ? new Date(old.expires_at)
          : null

    const newId = crypto.randomUUID()
    const subject = old.subject === `apikey:${old.id}` ? `apikey:${newId}` : old.subject
    const body = randomSecretPart()
    const secret = `${keyPrefix}${body}`
    const displayPrefix = `${keyPrefix}${body.slice(0, 6)}`
    const keyHash = hashKey(secret)

    const [created] = (await sql`
      insert into fellow_api_keys (id, tenant_id, name, prefix, key_hash, subject, roles, permissions, created_by, expires_at)
      values (${newId}, ${tenantId}, ${old.name}, ${displayPrefix}, ${keyHash}, ${subject}, ${old.roles ?? []}, ${old.permissions ?? []}, ${createdBy}, ${expiresAt})
      returning id, tenant_id, name, prefix, subject, roles, permissions, created_by, last_used_at, expires_at, revoked_at, created_at`) as ApiKeyRow[]
    return { old, key: toRecord(created!), secret }
  })
  if (!rotated) return null

  await forget(rotated.old.key_hash)
  await audit('api_key.revoked', {
    resource: { type: 'api_key', id },
    data: { name: rotated.old.name, prefix: rotated.old.prefix, rotatedTo: rotated.key.id },
  })
  await audit('api_key.created', {
    resource: { type: 'api_key', id: rotated.key.id },
    data: {
      name: rotated.key.name,
      prefix: rotated.key.prefix,
      subject: rotated.key.subject,
      roles: rotated.key.roles,
      permissions: rotated.key.permissions,
      expiresAt: rotated.key.expiresAt?.toISOString() ?? null,
      rotatedFrom: id,
    },
  })
  return { key: rotated.key, secret: rotated.secret }
}

/** Removes API keys revoked or expired for more than `days` days. Called by `applyRetention`. */
export async function pruneApiKeys(days = 30): Promise<number> {
  const rows = await getPool()`
    delete from fellow_api_keys
    where (revoked_at is not null and revoked_at < now() - make_interval(days => ${days}))
       or (expires_at is not null and expires_at < now() - make_interval(days => ${days}))
    returning 1`
  return rows.length
}

/**
 * Built-in `BearerAuthenticator` for tenant-scoped service API keys stored in `fellow_api_keys`.
 * Place it before remote authenticators (such as `userinfoBearer`) in `defineApp({ bearer: [apiKeyBearer(), ...] })`
 * so service keys resolve locally and never touch the external identity provider.
 */
export function apiKeyBearer(options: ApiKeyBearerOptions = {}): BearerAuthenticator {
  const prefix = options.prefix ?? DEFAULT_API_KEY_MATCH_PREFIX
  const cacheTtlSeconds = options.cacheTtlSeconds ?? 0
  const touchLastUsed = options.touchLastUsed !== false
  const touchIntervalMs = (options.updateLastUsedIntervalSeconds ?? 60) * 1000
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new FellowError('auth.invalid_config', 'apiKeyBearer prefix must be a non-empty string.')
  }
  if (!Number.isFinite(cacheTtlSeconds) || cacheTtlSeconds < 0) {
    throw new FellowError('auth.invalid_config', 'apiKeyBearer cacheTtlSeconds must be a non-negative number.')
  }
  if (!Number.isFinite(touchIntervalMs) || touchIntervalMs < 0) {
    throw new FellowError('auth.invalid_config', 'apiKeyBearer updateLastUsedIntervalSeconds must be a non-negative number.')
  }

  return async (token) => {
    if (!token.startsWith(prefix) || token.length < prefix.length + 20 || token.length > 256) return null
    const keyHash = hashKey(token)
    const key = cacheKeyOf(keyHash)

    if (cacheTtlSeconds > 0) {
      const cached = await cache.global.get<{ identity: BearerIdentity; expiresAt: number | null }>(key)
      if (cached) {
        if (cached.expiresAt !== null && cached.expiresAt <= Date.now()) {
          await cache.global.delete(key).catch(() => {})
          return null
        }
        return { ...cached.identity, permissionsOnly: options.permissionsOnly }
      }
    }

    const [row] = (await getPool()`
      select id, tenant_id, name, subject, roles, permissions, expires_at, revoked_at, last_used_at
      from fellow_api_keys
      where key_hash = ${keyHash}`) as Pick<
      ApiKeyRow,
      'id' | 'tenant_id' | 'name' | 'subject' | 'roles' | 'permissions' | 'expires_at' | 'revoked_at' | 'last_used_at'
    >[]
    if (!row || row.revoked_at) return null
    const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : null
    if (expiresAtMs !== null && expiresAtMs <= Date.now()) return null

    if (touchLastUsed) {
      const lastUsedMs = row.last_used_at ? new Date(row.last_used_at).getTime() : 0
      if (!lastUsedMs || Date.now() - lastUsedMs >= touchIntervalMs) {
        await getPool()`update fellow_api_keys set last_used_at = now() where id = ${row.id}`.catch(() => {})
      }
    }

    const identity: BearerIdentity = {
      subject: row.subject,
      tenantId: row.tenant_id,
      roles: row.roles ?? [],
      permissions: row.permissions ?? [],
      name: row.name,
      permissionsOnly: options.permissionsOnly,
    }
    if (cacheTtlSeconds > 0) {
      const ttl = expiresAtMs !== null ? Math.min(cacheTtlSeconds, Math.max(1, Math.floor((expiresAtMs - Date.now()) / 1000))) : cacheTtlSeconds
      await cache.global.set(key, { identity, expiresAt: expiresAtMs }, ttl)
    }
    return identity
  }
}
