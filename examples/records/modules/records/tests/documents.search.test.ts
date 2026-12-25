import { afterAll, beforeAll, expect, test } from 'bun:test'
import { runAsTenant } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'
import documentFactory from '../factories/document'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

async function reader() {
  const identity = testIdentity({ permissions: ['records.document.read'] })
  await app.activate(identity.tenantId!, 'records')
  return identity
}

test('records.documents.search finds what people type, in their tenant only', async () => {
  const [here, elsewhere] = [await reader(), await reader()]
  await runAsTenant(here.tenantId!, async () => {
    for (const title of ['São João', '100%']) await documentFactory.create({ title })
  })
  const find = async (q: string, match = 'words', identity = here) => {
    const { body } = await app.call('records.documents.search', { identity, query: { q, match } })
    return body.items.map((item: { title: string }) => item.title).sort()
  }

  expect(await find('joao')).toEqual(['São João'])
  expect(await find('JOÃO sao')).toEqual(['São João'])
  // What was typed is text, and not a pattern: % only finds a %.
  expect(await find('%')).toEqual(['100%'])
  expect(await find('')).toEqual(['100%', 'São João'])
  expect(await find('sao', 'start')).toEqual(['São João'])
  expect(await find('joao', 'start')).toEqual([])
  expect(await find('joao', 'words', elsewhere)).toEqual([])
})
