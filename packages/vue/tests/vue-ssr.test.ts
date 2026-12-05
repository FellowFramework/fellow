import { afterEach, expect, test } from 'bun:test'
import { defineComponent, h } from 'vue'
import { definePage, executePage, registerApp, resetApp, setPageRenderer, z } from '@fellowframework/core'
import { Head } from '../src/index'
import { createFellowSsr } from '../src/ssr'

afterEach(() => {
  setPageRenderer(null)
  resetApp()
})

test('createFellowSsr renders Vue 3 Inertia v3 pages with data-server-rendered and Head tags', async () => {
  const Welcome = defineComponent({
    props: { app: { type: String, required: true } },
    setup(props) {
      return () => h('main', [h(Head, { title: 'Home' }), h('h1', `Welcome ${props.app}`)])
    },
  })

  registerApp({ ssr: true })
  setPageRenderer(
    createFellowSsr({
      pages: { 'home/Welcome': async () => ({ default: Welcome }) },
      title: (t) => `${t} · Fellow`,
    }),
  )

  const page = definePage({
    id: 'home.welcome.show',
    path: '/',
    component: 'home/Welcome',
    props: z.object({ app: z.string() }),
    access: 'public',
    tenant: 'none',
    handler: () => ({ app: 'VueSSR' }),
  })

  const res = await executePage(page.contract, new Request('http://localhost/'))
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('data-server-rendered="true"')
  expect(html).toContain('<h1>Welcome VueSSR</h1>')
  expect(html).toContain('Home · Fellow')
  expect(html).toContain('data-page="app"')
})
