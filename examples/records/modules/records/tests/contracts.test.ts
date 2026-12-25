import { afterAll, beforeAll, expect, test } from 'bun:test'
import { startWorkflow } from '@fellowframework/core'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import documentFactory from '../factories/document'
import { setRoutingWorkflow } from '../services/routing'
import routing from '../workflows/document-routing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

// Every route runs with values nobody chose. A failure prints the smallest input that shows it and how to repeat it.
// Routes that call an AI provider or an outside service go to `skip`, and the report lists them as not verified.
test('the routes of records keep their contracts', async () => {
  const report = await app.checkContracts({
    module: 'records',
    // Rows that exist, by the name of the path parameter, query or body field that points to them. It runs for each
    // route: a decision needs a document that is under review.
    seed: async (_tenantId, route) => {
      const document = await documentFactory.create()
      if (route === 'records.documents.decide') await setRoutingWorkflow(document.id, (await startWorkflow(routing, { documentId: document.id, requestedBy: null })).id)
      return { id: document.id }
    },
  })
  expect(report.checked.length).toBeGreaterThan(0)
  expect(report.notVerified).toEqual([])
}, 120_000)
