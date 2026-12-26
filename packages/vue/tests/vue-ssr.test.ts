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

test('the component gets the same values on the server as in the browser: a date is its text', async () => {
  const seen: unknown[] = []
  const Record = defineComponent({
    props: ['at', 'items'],
    setup(props) {
      seen.push(props.at, (props.items as { at: unknown }[])[0]!.at)
      return () => h('time', String(props.at).slice(0, 10))
    },
  })
  registerApp({ ssr: { enabled: true, strict: true } })
  setPageRenderer(createFellowSsr({ pages: { 'home/Record': async () => ({ default: Record }) } }))
  const at = new Date('2026-12-25T12:00:00Z')
  const page = definePage({
    id: 'home.record.show',
    path: '/record',
    component: 'home/Record',
    props: z.object({ at: z.date(), items: z.array(z.object({ at: z.date() })) }),
    access: 'public',
    tenant: 'none',
    handler: () => ({ at, items: [{ at }] }),
  })
  const html = await (await executePage(page.contract, new Request('http://localhost/record'))).text()
  const inBrowser = JSON.parse(html.match(/<script data-page="app" type="application\/json">(.*?)<\/script>/s)![1]!) as { props: { at: string } }
  expect(seen).toEqual([inBrowser.props.at, inBrowser.props.at])
  expect(html).toContain('<time>2026-12-25</time>')
})
