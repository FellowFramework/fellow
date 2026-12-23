import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  activateModule,
  closeDb,
  configureCache,
  deactivateModule,
  defineEvent,
  emitEvent,
  getApp,
  getPool,
  grantEntitlement,
  listAudit,
  loadModuleListeners,
  memoryStore,
  moduleAccess,
  onEvent,
  recordInstalled,
  registerApp,
  resetApp,
  revokeEntitlement,
  runAsTenant,
  setModuleStatus,
} from '../src'
import { planModuleChanges } from '../src/project'
import { createTestApp } from '../src/testing'

const enabled = !!process.env.DATABASE_URL
const manifest = (id: string, extra: Record<string, unknown> = {}) => ({ id, version: '1.0.0', fellow: '^1.0.0-alpha.0', ...extra })

beforeAll(async () => {
  resetApp()
  configureCache(memoryStore())
  registerApp({
    moduleActivation: true,
    modules: [manifest('fwtest_base'), manifest('fwtest_paid', { dependencies: { fwtest_base: '^1.0.0' }, entitlements: ['fwtest.paid'] }), manifest('fwtest_core', { core: true })],
  })
  if (enabled) for (const id of ['fwtest_base', 'fwtest_paid', 'fwtest_core']) await recordInstalled(id, '1.0.0')
})
afterAll(async () => {
  if (enabled) {
    await getPool()`delete from fellow_entitlements where key like 'fwtest.%'`
    await getPool()`delete from fellow_modules where id like 'fwtest_%'`
  }
  resetApp()
  await closeDb()
})

describe.skipIf(!enabled)('module lifecycle', () => {
  test('migrate refuses downgrades and manual upgrades unless requested', async () => {
    const project = (version: string, updatePolicy = 'auto') =>
      ({ root: '.', modules: [{ id: 'fwtest_base', migrations: [], manifest: { ...manifest('fwtest_base'), version, dependencies: {}, updatePolicy } }] }) as never
    await expect(planModuleChanges(project('0.9.0'))).rejects.toMatchObject({ code: 'module.downgrade' })
    await expect(planModuleChanges(project('1.1.0', 'manual'))).rejects.toMatchObject({ code: 'module.manual_upgrade' })
    expect((await planModuleChanges(project('1.1.0', 'manual'), { upgrade: ['fwtest_base'] }))[0]).toMatchObject({ action: 'upgrade', from: '1.0.0', to: '1.1.0' })
    expect((await planModuleChanges(project('1.0.0')))[0]!.action).toBe('unchanged')
  })

  test('activation per tenant follows dependencies and entitlements; everything is audited', async () => {
    const tenant = crypto.randomUUID()
    expect(await moduleAccess('fwtest_core', tenant)).toBe('ok')
    expect(await moduleAccess('fwtest_paid', tenant)).toBe('inactive')
    await expect(activateModule(tenant, 'fwtest_paid')).rejects.toMatchObject({ code: 'module.dependencies_inactive' })
    await activateModule(tenant, 'fwtest_base')
    await expect(activateModule(tenant, 'fwtest_paid')).rejects.toMatchObject({ code: 'module.not_entitled' })
    await grantEntitlement(tenant, 'fwtest.paid')
    await activateModule(tenant, 'fwtest_paid')
    expect(await moduleAccess('fwtest_paid', tenant)).toBe('ok')

    await expect(deactivateModule(tenant, 'fwtest_base')).rejects.toMatchObject({ code: 'module.has_dependents' })

    // The CLI passes the manifests it read: no application is booted, so the registry is empty.
    const { modules } = getApp()
    resetApp()
    try {
      const other = crypto.randomUUID()
      await expect(activateModule(other, 'fwtest_paid', modules)).rejects.toMatchObject({ code: 'module.dependencies_inactive' })
      await activateModule(other, 'fwtest_base', modules)
      await grantEntitlement(other, 'fwtest.paid')
      await activateModule(other, 'fwtest_paid', modules)
      await expect(deactivateModule(other, 'fwtest_base', modules)).rejects.toMatchObject({ code: 'module.has_dependents' })
    } finally {
      registerApp({ moduleActivation: true, modules })
    }
    await revokeEntitlement(tenant, 'fwtest.paid')
    expect(await moduleAccess('fwtest_paid', tenant)).toBe('not_entitled')
    await grantEntitlement(tenant, 'fwtest.paid', { expiresAt: new Date(Date.now() - 1000) })
    expect(await moduleAccess('fwtest_paid', tenant)).toBe('not_entitled')

    await setModuleStatus('fwtest_base', 'disabled')
    expect(await moduleAccess('fwtest_base', tenant)).toBe('disabled')
    await setModuleStatus('fwtest_base', 'installed')

    const actions = (await runAsTenant(tenant, () => listAudit())).map((entry) => entry.action).reverse()
    expect(actions).toEqual(['module.activated', 'entitlement.granted', 'module.activated', 'entitlement.revoked', 'entitlement.granted'])
  })

  test('events are not delivered to listeners of modules inactive for the tenant', async () => {
    const happened = defineEvent({ name: 'fwtest_base.thing.happened', version: 1, payload: z.object({ n: z.number() }) })
    const received: string[] = []
    await loadModuleListeners('fwtest_paid', async () => onEvent(happened, () => void received.push('paid')))
    await loadModuleListeners('fwtest_core', async () => onEvent(happened, () => void received.push('core')))
    const tenant = crypto.randomUUID()
    await runAsTenant(tenant, () => emitEvent(happened, { n: 1 }))
    expect(received).toEqual(['core'])
  })

  test('createTestApp enforces app.ts moduleActivation by default when DB is active and activates via app.activate()', async () => {
    const dir = join(import.meta.dir, `.tmp-activation-${process.pid}`)
    mkdirSync(join(dir, 'modules/fwtest_live/routes'), { recursive: true })
    let app: Awaited<ReturnType<typeof createTestApp>> | undefined
    try {
      symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'activation-test', type: 'module' }))
      writeFileSync(join(dir, 'app.ts'), `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ moduleActivation: true })\n`)
      writeFileSync(
        join(dir, 'modules/fwtest_live/module.ts'),
        `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'fwtest_live', name: 'Live', version: '0.1.0', fellow: '>=1.0.0-alpha.0', permissions: { 'fwtest_live.ping': 'Ping' } })\n`,
      )
      writeFileSync(
        join(dir, 'modules/fwtest_live/routes/ping.get.ts'),
        `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'fwtest_live.ping', method: 'GET', path: '/api/fwtest-live/ping', access: { permission: 'fwtest_live.ping' }, tenant: 'required', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true }) })\n`,
      )

      app = await createTestApp({ root: dir })
      const tenant = crypto.randomUUID()
      const identity = { subject: 'ana', tenantId: tenant, permissions: ['fwtest_live.ping'] }

      // Without activating the non-core module for the tenant, the route returns 404 just like in production.
      const before = await app.call('fwtest_live.ping', { identity })
      expect(before.status).toBe(404)

      await app.activate(tenant, 'fwtest_live')
      const after = await app.call('fwtest_live.ping', { identity })
      expect(after.status).toBe(200)
      expect(after.body).toEqual({ ok: true })
    } finally {
      // An app left open keeps the job queues of the whole process, and the next test file sees them.
      await app?.close()
      await getPool()`delete from fellow_modules where id = 'fwtest_live'`
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
