import { afterAll, beforeAll, expect, test } from 'bun:test'
import { activateModule, deactivateModule, grantEntitlement, moduleAccess, suspendModule } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true, moduleActivation: true })
})
afterAll(() => app.close())

test('records serves a tenant only while it is active there', async () => {
  const identity = testIdentity({ permissions: ['records.document.read'] })
  const list = () => app.call('records.documents.list', { identity })

  expect((await list()).status).toBe(404)
  await activateModule(identity.tenantId!, 'records')
  expect((await list()).status).toBe(200)

  await suspendModule(identity.tenantId!, 'records')
  expect((await list()).body.error.code).toBe('module.suspended')
  await suspendModule(identity.tenantId!, 'records', false)

  await deactivateModule(identity.tenantId!, 'records')
  expect((await list()).status).toBe(404)
  // Entitlements are unused by records; granting one does not activate anything.
  await grantEntitlement(identity.tenantId!, 'records.premium')
  expect((await list()).status).toBe(404)
})

test('core modules are always active; others start inactive', async () => {
  const tenant = crypto.randomUUID()
  expect(await moduleAccess('accounts', tenant)).toBe('ok')
  expect(await moduleAccess('records', tenant)).toBe('inactive')
})
