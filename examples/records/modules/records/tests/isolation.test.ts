import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import documents from '../factories/document'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

test('no tenant-scoped route of records reaches another tenant', async () => {
  const report = await app.checkIsolation({
    seed: async () => {
      const document = await documents.create({ title: 'Memo confidencial do tenant A' })
      return { id: document.id }
    },
    markers: ['Memo confidencial do tenant A'],
    bodies: { 'records.documents.create': { title: 'Intruso', status: 'novo' } },
  })
  expect(report.leaks).toEqual([])
  expect(report.checked.map((check) => check.route)).toContain('records.documents.get')
})
