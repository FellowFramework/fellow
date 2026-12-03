import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp()
})
afterAll(() => app.close())

test('home.welcome.show renders the welcome page as HTML and over Inertia', async () => {
  const html = await app.call('home.welcome.show')
  expect(html.body).toContain('data-page="app"')
  const page = await app.call('home.welcome.show', { headers: { 'x-inertia': 'true' } })
  expect(page.body.component).toBe('home/Welcome')
})
