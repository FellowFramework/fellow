import { afterAll, beforeAll, expect, test } from 'bun:test'
import { onEvent } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'
import assigned from '../events/document.assigned'

let app: TestApp
const received: unknown[] = []
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
  onEvent(assigned, (payload) => void received.push(payload))
})
afterAll(() => app.close())

const all = ['records.document.create', 'records.document.read', 'records.document.assign']

test('acceptance: new documents have no assignee', async () => {
  const ana = testIdentity({ permissions: all })
  const created = await app.call('records.documents.create', { identity: ana, body: { title: 'Memo', status: 'open' } })
  expect(created.status).toBe(201)
  expect(created.body.assignee_id).toBeNull()
})

test('acceptance: assigning stores the assignee and emits the event', async () => {
  const ana = testIdentity({ permissions: all })
  const document = (await app.call('records.documents.create', { identity: ana, body: { title: 'Memo', status: 'open' } })).body
  const assignee = crypto.randomUUID()
  const response = await app.call('records.document.assign', { identity: ana, params: { id: document.id }, body: { assignee_id: assignee } })
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({ id: document.id, assignee_id: assignee })
  expect((await app.call('records.documents.get', { identity: ana, params: { id: document.id } })).body.assignee_id).toBe(assignee)
  expect(received).toContainEqual({ document_id: document.id, assignee_id: assignee })
  const cleared = await app.call('records.document.assign', { identity: ana, params: { id: document.id }, body: { assignee_id: null } })
  expect(cleared.body.assignee_id).toBeNull()
})

test('acceptance: invalid assignee, other tenants and missing permission are refused', async () => {
  const ana = testIdentity({ permissions: all })
  const document = (await app.call('records.documents.create', { identity: ana, body: { title: 'Memo', status: 'open' } })).body
  expect((await app.call('records.document.assign', { identity: ana, params: { id: document.id }, body: { assignee_id: 'nope' } })).status).toBe(422)
  expect((await app.call('records.document.assign', { identity: testIdentity({ permissions: all }), params: { id: document.id }, body: { assignee_id: null } })).status).toBe(404)
  expect((await app.call('records.document.assign', { identity: testIdentity({ tenantId: ana.tenantId, permissions: ['records.document.read'] }), params: { id: document.id }, body: { assignee_id: null } })).status).toBe(403)
})
