import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  apiKeyBearer,
  closeDb,
  configureCache,
  createApiKey,
  defineModule,
  defineRoute,
  executeRoute,
  getPool,
  listApiKeys,
  listAudit,
  memoryStore,
  pruneApiKeys,
  registerApp,
  resetApp,
  resetEnv,
  revokeApiKey,
  rotateApiKey,
  runAsTenant,
  useIdentity,
  useTenant,
} from '../src'
import { exportTenant, loadProject, migrate, tenantIsolationReport } from '../src/project'

const hasDb = Boolean(process.env.DATABASE_URL)
const originalSecret = process.env.FELLOW_SECRET
const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  process.env.FELLOW_SECRET = 'test-secret-for-api-keys-at-least-32-chars!'
  resetEnv()
  resetApp()
  configureCache(memoryStore())
})

afterEach(() => {
  resetApp()
  if (originalSecret === undefined) delete process.env.FELLOW_SECRET
  else process.env.FELLOW_SECRET = originalSecret
  resetEnv()
})

describe('apiKeyBearer unit checks (no database)', () => {
  test('validates options and declines non-matching tokens without touching the database', async () => {
    expect(() => apiKeyBearer({ prefix: '' })).toThrow('prefix')
    expect(() => apiKeyBearer({ cacheTtlSeconds: -1 })).toThrow('cacheTtlSeconds')
    expect(() => apiKeyBearer({ updateLastUsedIntervalSeconds: -1 })).toThrow('updateLastUsedIntervalSeconds')

    const auth = apiKeyBearer()
    // JWTs, opaque tokens and short tokens are rejected before any DB call.
    expect(await auth('eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.sig', new Request('http://test/'))).toBeNull()
    expect(await auth('opaque-oidc-token-without-prefix', new Request('http://test/'))).toBeNull()
    expect(await auth('flw_short', new Request('http://test/'))).toBeNull()

    await expect(createApiKey({ name: 'No tenant', permissions: ['demo.read'] })).rejects.toThrow()
  })
})

describe.skipIf(!hasDb)('tenant-scoped service API keys in PostgreSQL 19', () => {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'fellow-apikeys-mig-'))
  const createdTenantIds = [tenantA, tenantB]

  beforeAll(async () => {
    mkdirSync(join(scratchRoot, 'modules'), { recursive: true })
    const project = await loadProject(scratchRoot)
    await migrate(project)
  })

  afterAll(async () => {
    for (const id of createdTenantIds) {
      await getPool()`delete from fellow_api_keys where tenant_id = ${id}`.catch(() => {})
    }
    rmSync(scratchRoot, { recursive: true, force: true })
    await closeDb()
  })

  const demoModule = defineModule({
    id: 'demo',
    name: 'Demo',
    version: '0.1.0',
    fellow: '>=1.0.0-alpha.0',
    permissions: { 'demo.item.read': 'Read items', 'demo.item.write': 'Write items' },
    roles: { 'demo.integrator': { description: 'Integrator', permissions: ['demo.item.read', 'demo.item.write'] } },
  })

  const itemRoute = defineRoute({
    id: 'demo.item.read',
    method: 'GET',
    path: '/api/demo/items',
    output: z.object({ subject: z.string(), tenantId: z.string(), name: z.string().optional(), permissions: z.array(z.string()) }),
    access: { permission: 'demo.item.read' },
    tenant: 'required',
    handler: () => {
      const id = useIdentity()!
      return { subject: id.subject, tenantId: useTenant(), ...(id.name && { name: id.name }), permissions: id.permissions }
    },
  })

  test('create, authenticate with role expansion, tenant-scope listing, revoke, rotate, expire, prune, and exclude from tenant export', async () => {
    registerApp({ modules: [demoModule], bearer: [apiKeyBearer({ cacheTtlSeconds: 60, updateLastUsedIntervalSeconds: 0 })] })

    // Refuses empty scope.
    await expect(runAsTenant(tenantA, () => createApiKey({ name: 'Empty scope' }))).rejects.toThrow('at least one role or permission')

    // Create a tenant-scoped key.
    const created = await runAsTenant(tenantA, () =>
      createApiKey({ name: 'Webmail service', roles: ['demo.integrator'], subject: 'service:webmail' }),
    )
    expect(created.secret.startsWith('flw_live_')).toBe(true)
    expect(created.key.prefix.startsWith('flw_live_')).toBe(true)
    expect(created.key.prefix.length).toBeLessThan(created.secret.length)
    expect(created.key.tenantId).toBe(tenantA)
    expect(created.key.subject).toBe('service:webmail')

    // Database stores ONLY SHA-256 hash, never plaintext secret; audit never logs plaintext secret.
    const [stored] = (await getPool()`select key_hash, prefix from fellow_api_keys where id = ${created.key.id}`) as { key_hash: string; prefix: string }[]
    expect(stored!.key_hash).toHaveLength(64)
    expect(stored!.key_hash).not.toBe(created.secret)
    const auditLogs = await runAsTenant(tenantA, () => listAudit({ action: 'api_key.created' }))
    expect(auditLogs.length).toBeGreaterThan(0)
    expect(JSON.stringify(auditLogs[0])).not.toContain(created.secret)

    // Authenticates route with role expansion, tenant binding and last_used_at tracking.
    const ok = await executeRoute(itemRoute.contract, new Request('http://test/api/demo/items', { headers: { authorization: `Bearer ${created.secret}` } }))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({
      subject: 'service:webmail',
      tenantId: tenantA,
      name: 'Webmail service',
      permissions: ['demo.item.read', 'demo.item.write'],
    })
    const [afterUse] = (await getPool()`select last_used_at from fellow_api_keys where id = ${created.key.id}`) as { last_used_at: Date | null }[]
    expect(afterUse!.last_used_at).not.toBeNull()

    // Listing and revocation are strictly tenant-scoped.
    expect((await runAsTenant(tenantA, () => listApiKeys())).some((entry) => entry.id === created.key.id)).toBe(true)
    expect((await runAsTenant(tenantB, () => listApiKeys())).some((entry) => entry.id === created.key.id)).toBe(false)
    expect(await runAsTenant(tenantB, () => revokeApiKey(created.key.id))).toBe(false)

    // Rotation atomically revokes old key (invalidating positive cache!) and issues a working replacement.
    const rotated = await runAsTenant(tenantA, () => rotateApiKey(created.key.id))
    expect(rotated).not.toBeNull()
    expect(rotated!.secret).not.toBe(created.secret)
    expect(rotated!.key.subject).toBe('service:webmail')
    expect((await executeRoute(itemRoute.contract, new Request('http://test/api/demo/items', { headers: { authorization: `Bearer ${created.secret}` } }))).status).toBe(401)
    expect((await executeRoute(itemRoute.contract, new Request('http://test/api/demo/items', { headers: { authorization: `Bearer ${rotated!.secret}` } }))).status).toBe(200)

    // Revocation invalidates cache immediately.
    expect(await runAsTenant(tenantA, () => revokeApiKey(rotated!.key.id))).toBe(true)
    expect(await runAsTenant(tenantA, () => revokeApiKey(rotated!.key.id))).toBe(false)
    expect((await executeRoute(itemRoute.contract, new Request('http://test/api/demo/items', { headers: { authorization: `Bearer ${rotated!.secret}` } }))).status).toBe(401)

    // Expired key is rejected.
    const expired = await runAsTenant(tenantA, () =>
      createApiKey({ name: 'Expired key', permissions: ['demo.item.read'], expiresAt: new Date(Date.now() - 60_000) }),
    )
    expect((await executeRoute(itemRoute.contract, new Request('http://test/api/demo/items', { headers: { authorization: `Bearer ${expired.secret}` } }))).status).toBe(401)

    // fellow_api_keys is recognized as -- fellow:global by tenantIsolationReport and NEVER exported by exportTenant.
    const project = await loadProject(scratchRoot)
    const report = await tenantIsolationReport(project)
    expect(report.unprotected).not.toContain('fellow_api_keys')
    const outDir = mkdtempSync(join(tmpdir(), 'fellow-apikey-export-'))
    try {
      const manifest = await exportTenant(project, tenantA, outDir)
      expect(manifest.tables.some((entry) => entry.table === 'fellow_api_keys')).toBe(false)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }

    // Active key survives pruneApiKeys(0), while revoked/expired keys are pruned.
    const active = await runAsTenant(tenantA, () => createApiKey({ name: 'Still active', permissions: ['demo.item.read'] }))
    const pruned = await pruneApiKeys(0)
    expect(pruned).toBeGreaterThanOrEqual(3)
    expect((await runAsTenant(tenantA, () => listApiKeys())).map((entry) => entry.id)).toContain(active.key.id)
    await runAsTenant(tenantA, () => revokeApiKey(active.key.id))
    await pruneApiKeys(0)
  })
})
