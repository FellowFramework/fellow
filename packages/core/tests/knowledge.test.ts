import { afterEach, expect, test } from 'bun:test'
import { knowledgeHandler, registerApp, resetApp, resetEnv, setKnowledge, signToken } from '../src'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()

const tenantId = '00000000-0000-4000-8000-000000000001'
const request = async (permissions?: string[]) =>
  new Request('http://x/__fellow/knowledge.txt', { headers: permissions ? { authorization: `Bearer ${await signToken({ subject: 'u1', tenantId, roles: [], permissions })}` } : {} })

setKnowledge({ title: 'shop', docs: '## Refunds\n\nFive days.', contracts: '## Route shop.refunds.create\n\n`POST /api/refunds`' })
afterEach(resetApp)

test('knowledge is not served until the application turns it on', async () => {
  expect((await knowledgeHandler(await request(['shop.read']))).status).toBe(404)
})

test('by default any signed-in user reads it, and nobody else', async () => {
  registerApp({ knowledge: {} })
  expect((await knowledgeHandler(await request())).status).toBe(401)
  const response = await knowledgeHandler(await request([]))
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(await response.text()).toBe('# shop\n\n## Refunds\n\nFive days.\n\n## Route shop.refunds.create\n\n`POST /api/refunds`\n')
})

test('a permission and the chosen sources are respected; public is cacheable', async () => {
  registerApp({ knowledge: { access: { permission: 'shop.read' } } })
  expect((await knowledgeHandler(await request(['shop.write']))).status).toBe(403)
  expect((await knowledgeHandler(await request(['shop.read']))).status).toBe(200)
  resetApp()
  registerApp({ knowledge: { sources: ['docs'], access: 'public' } })
  const response = await knowledgeHandler(await request())
  expect(response.headers.get('cache-control')).toBe('public, max-age=300')
  expect(await response.text()).not.toContain('Route shop.refunds.create')
})
