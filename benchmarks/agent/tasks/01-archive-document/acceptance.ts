import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

const all = ['records.document.create', 'records.document.read', 'records.document.archive']
const create = async (identity: ReturnType<typeof testIdentity>) => (await app.call('records.documents.create', { identity, body: { title: 'Memo', status: 'open' } })).body

test('acceptance: archiving sets the status and returns the document', async () => {
  const ana = testIdentity({ permissions: all })
  const document = await create(ana)
  const response = await app.call('records.document.archive', { identity: ana, params: { id: document.id } })
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({ id: document.id, status: 'archived' })
  expect((await app.call('records.documents.get', { identity: ana, params: { id: document.id } })).body.status).toBe('archived')
})

test('acceptance: archiving twice is a conflict', async () => {
  const ana = testIdentity({ permissions: all })
  const document = await create(ana)
  await app.call('records.document.archive', { identity: ana, params: { id: document.id } })
  const again = await app.call('records.document.archive', { identity: ana, params: { id: document.id } })
  expect(again.status).toBe(409)
  expect(again.body.error.code).toBe('records.document.already_archived')
})

test('acceptance: other tenants and unknown ids get 404', async () => {
  const ana = testIdentity({ permissions: all })
  const document = await create(ana)
  const bob = testIdentity({ permissions: all })
  const response = await app.call('records.document.archive', { identity: bob, params: { id: document.id } })
  expect(response.status).toBe(404)
  expect(response.body.error.code).toBe('records.document.not_found')
  expect((await app.call('records.document.archive', { identity: ana, params: { id: crypto.randomUUID() } })).status).toBe(404)
})

test('acceptance: the permission is required', async () => {
  const ana = testIdentity({ permissions: all })
  const document = await create(ana)
  const reader = testIdentity({ tenantId: ana.tenantId, permissions: ['records.document.read'] })
  expect((await app.call('records.document.archive', { identity: reader, params: { id: document.id } })).status).toBe(403)
  expect((await app.call('records.document.archive', { params: { id: document.id } })).status).toBe(401)
})
