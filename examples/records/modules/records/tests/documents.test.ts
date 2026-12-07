import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

const permissions = ['records.document.create', 'records.document.read']
const sample = { title: 'Sample', status: 'Sample' }

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

async function activeIdentity(perms = permissions) {
  const identity = testIdentity({ permissions: perms })
  await app.activate(identity.tenantId!, 'records')
  return identity
}

describe('records.documents', () => {
  test('records.documents.create stores and returns the document', async () => {
    const response = await app.call('records.documents.create', { identity: await activeIdentity(), body: sample })
    expect(response.status).toBe(201)
    expect(response.body).toMatchObject(sample)
    expect(response.body.id).toBeString()
    expect(response.body.tenant_id).toBeUndefined()
  })

  test('records.documents.create rejects invalid input', async () => {
    const response = await app.call('records.documents.create', { identity: await activeIdentity(), body: {} })
    expect(response.status).toBe(422)
    expect(response.body.error.code).toBe('validation.failed')
  })

  test('records.documents.create requires authentication', async () => {
    const response = await app.call('records.documents.create', { body: sample })
    expect(response.status).toBe(401)
  })

  test('records.documents.create requires the permission', async () => {
    const response = await app.call('records.documents.create', { identity: await activeIdentity(['records.document.read']), body: sample })
    expect(response.status).toBe(403)
  })

  test('records.documents.list returns only rows of the caller tenant', async () => {
    const alice = await activeIdentity()
    const bob = await activeIdentity()
    const created = await app.call('records.documents.create', { identity: alice, body: sample })

    const own = await app.call('records.documents.list', { identity: alice })
    expect(own.status).toBe(200)
    expect(own.body.items.map((item: { id: string }) => item.id)).toEqual([created.body.id])

    const other = await app.call('records.documents.list', { identity: bob })
    expect(other.body.items).toEqual([])
  })

  test('records.documents.get never crosses tenants', async () => {
    const alice = await activeIdentity()
    const bob = await activeIdentity()
    const created = await app.call('records.documents.create', { identity: alice, body: sample })

    const own = await app.call('records.documents.get', { identity: alice, params: { id: created.body.id } })
    expect(own.status).toBe(200)

    const other = await app.call('records.documents.get', { identity: bob, params: { id: created.body.id } })
    expect(other.status).toBe(404)
    expect(other.body.error.code).toBe('records.document.not_found')
  })

  test('records.documents.index renders the page for readers only', async () => {
    const page = await app.call('records.documents.index', { identity: await activeIdentity(), headers: { 'x-inertia': 'true' } })
    expect(page.status).toBe(200)
    expect(page.body.component).toBe('records/documents/Index')
    expect((await app.call('records.documents.index', { identity: await activeIdentity([]), headers: { 'x-inertia': 'true' } })).status).toBe(403)
  })
})
