import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { defineRoute, z } from '@fellowframework/core'
import fellow, { docsNavigation, docsTopics, fellowDocs, fellowEndpoint, frameworkVersion, linkTopic, readTopic } from '../src'

// In the monorepo, node_modules/@fellowframework/core is the workspace package itself.
const root = join(import.meta.dir, '..')

test('the documentation of the installed core is listed in reading order, with nothing left out', () => {
  const topics = docsTopics(root)
  expect(topics.map((topic) => topic.order)).toEqual(topics.map((_, index) => index))
  expect(docsNavigation(root).map((group) => group.label)).toEqual(expect.arrayContaining(['Start', 'Front ends', 'Decisions']))
  expect(topics.find((topic) => topic.slug === 'astro')).toMatchObject({ title: 'Astro', group: 'Front ends' })
  expect(topics.every((topic) => readTopic(topic.slug, root) !== null && topic.title.length > 0)).toBe(true)
  expect(readTopic('../package', root)).toBeNull()
  expect(frameworkVersion(root)).toMatch(/^\d+\.\d+\.\d+/)
})

test('linkTopic points documents at site pages and leaves code blocks alone', () => {
  const known = new Set(['routes', 'pages', 'adr/0017-bun-nitro-without-vite'])
  const markdown = ['See [ADR](adr/0017-bun-nitro-without-vite.md#decision), `fellow docs routes` and [`fellow docs pages`](x.md).', '```bash', 'cat adr/0017.md # `fellow docs routes`', '```', '[src](../src/page.ts) `fellow docs missing`'].join('\n')
  const linked = linkTopic('pages', markdown, known, { base: '/docs/' })
  expect(linked).toContain('[ADR](/docs/adr/0017-bun-nitro-without-vite#decision)')
  expect(linked).toContain('[`fellow docs routes`](/docs/routes)')
  expect(linked).toContain('cat adr/0017.md # `fellow docs routes`')
  expect(linked).toContain('[src](https://github.com/FellowFramework/fellow/blob/main/packages/core/src/page.ts) `fellow docs missing`')
  expect(linkTopic('adr/0001-x', '[next](0017-bun-nitro-without-vite.md)', known)).toBe('[next](/docs/adr/0017-bun-nitro-without-vite)')
})

test('fellowDocs fills the collection store with linked Markdown and rendered HTML', async () => {
  const entries = new Map<string, { id: string; data: Record<string, unknown>; body?: string; rendered?: { html: string } }>()
  await fellowDocs({ root }).load({
    store: { clear: () => entries.clear(), set: (entry: never) => entries.set((entry as { id: string }).id, entry) },
    renderMarkdown: async (markdown: string) => ({ html: Bun.markdown.html(markdown) }),
    generateDigest: (value: string) => String(Bun.hash(value)),
    logger: { info() {} },
    config: { root: new URL(`file://${root}/`) },
  } as never)
  expect(entries.size).toBe(docsTopics(root).length)
  expect(entries.get('pages')!.data).toMatchObject({ title: 'Pages and Vue', group: 'Build' })
  expect(entries.get('pages')!.rendered!.html).toContain('<a href="/docs/vue"><code>fellow docs vue</code></a>')
})

test('fellowEndpoint runs a Fellow route with the parameters and address Astro provides', async () => {
  const route = defineRoute({
    id: 'notes.echo.show',
    method: 'GET',
    path: '/api/echo/:word',
    input: { params: z.object({ word: z.string() }) },
    output: z.object({ word: z.string() }),
    access: 'public',
    tenant: 'none',
    handler: ({ input }) => ({ word: input.params.word, leaked: true }),
  })
  const GET = fellowEndpoint(route)
  const response = await GET({ request: new Request('http://site.test/api/echo/hi'), params: { word: 'hi', rest: undefined }, clientAddress: '203.0.113.9' })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ word: 'hi' })
  const prerendering = { request: new Request('http://site.test/api/echo/yo'), params: { word: 'yo' }, get clientAddress(): string { throw new Error('not available') } }
  expect((await GET(prerendering)).status).toBe(200)
})

test('the integration exposes the framework version as virtual:fellow', () => {
  let vite: { plugins: { resolveId(source: string): string | undefined; load(id: string): string | undefined }[] } | undefined
  const hook = fellow().hooks['astro:config:setup'] as unknown as (options: unknown) => void
  hook({ config: { root: new URL(`file://${root}/`) }, updateConfig: (config: { vite: typeof vite }) => (vite = config.vite) })
  const plugin = vite!.plugins[0]!
  expect(plugin.load(plugin.resolveId('virtual:fellow')!)).toBe(`export const version = ${JSON.stringify(frameworkVersion(root))}`)
  expect(plugin.resolveId('vue')).toBeUndefined()
})
