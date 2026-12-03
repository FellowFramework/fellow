import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

const permissions = ['records.document.create', 'records.document.read']

test('acceptance: status filters the list, pagination still applies', async () => {
  const ana = testIdentity({ permissions })
  for (const [title, status] of [['a', 'open'], ['b', 'closed'], ['c', 'open'], ['d', 'open']]) {
    await app.call('records.documents.create', { identity: ana, body: { title, status } })
  }
  const open = await app.call('records.documents.list', { identity: ana, query: { status: 'open' } })
  expect(open.status).toBe(200)
  expect(open.body.items.map((item: { title: string }) => item.title).sort()).toEqual(['a', 'c', 'd'])
  const page = await app.call('records.documents.list', { identity: ana, query: { status: 'open', limit: 2, offset: 2 } })
  expect(page.body.items).toHaveLength(1)
  const all = await app.call('records.documents.list', { identity: ana })
  expect(all.body.items).toHaveLength(4)
  const other = await app.call('records.documents.list', { identity: testIdentity({ permissions }), query: { status: 'open' } })
  expect(other.body.items).toEqual([])
})
