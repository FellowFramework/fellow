import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import { addMembership, createUser } from '../services/accounts'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

// Every route runs with values nobody chose. A failure prints the input and how to repeat it.
// Routes that call an AI provider or an outside service go to `skip`, and the report lists them as not verified.
test('the routes of accounts keep their contracts', async () => {
  const report = await app.checkContracts({
    module: 'accounts',
    // Somebody who exists, with this password: without it, no sign-in succeeds and its answer is not compared.
    seed: async (tenantId) => {
      const [email, password] = [`${crypto.randomUUID()}@example.test`, crypto.randomUUID()]
      const user = await createUser({ email, name: 'Ana', password })
      await addMembership(user.id, tenantId || crypto.randomUUID(), [])
      return { email, password }
    },
  })
  expect(report.checked.length).toBeGreaterThan(0)
  expect(report.notVerified).toEqual([])
}, 120_000)
