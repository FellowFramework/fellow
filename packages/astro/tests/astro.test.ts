import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineRoute, FELLOW_MANIFEST, z } from '@fellowframework/core'
import fellow, {
  agentLinkHeaders,
  applyAgentHeaders,
  docsNavigation,
  docsTopics,
  fellowDocs,
  fellowEndpoint,
  fillTemplate,
  frameworkManifest,
  frameworkVersion,
  htmlPathForMarkdown,
  linkTopic,
  markdownPathForHtml,
  readTopic,
  renderDocsJson,
  renderIndexMarkdown,
  renderLlmsFullTxt,
  renderLlmsTxt,
  renderSitemapXml,
  renderStaticHeaders,
} from '../src'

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
  expect(entries.get('pages')!.data).toMatchObject({ title: 'Pages', group: 'Build' })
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

test('the integration exposes version, manifest and fill as virtual:fellow and injects the agent routes', () => {
  let vite: { plugins: { resolveId(source: string): string | undefined; load(id: string): string | undefined }[] } | undefined
  const injected: { pattern: string; entrypoint: string | URL; prerender?: boolean }[] = []
  const middlewares: { order: string; entrypoint: string | URL }[] = []
  const hook = fellow({ indexMarkdown: '# Home {{version}}\n' }).hooks['astro:config:setup'] as unknown as (options: unknown) => void
  hook({
    config: { root: new URL(`file://${root}/`), site: 'https://fellow.run' },
    updateConfig: (config: { vite: typeof vite }) => (vite = config.vite),
    injectRoute: (route: (typeof injected)[number]) => injected.push(route),
    addMiddleware: (mid: (typeof middlewares)[number]) => middlewares.push(mid),
  })
  const plugin = vite!.plugins[0]!
  const virtualCode = plugin.load(plugin.resolveId('virtual:fellow')!)!
  expect(virtualCode).toContain(`export const version = ${JSON.stringify(frameworkVersion(root))}`)
  expect(virtualCode).toContain('export const manifest =')
  expect(virtualCode).toContain('export const fill =')
  expect(plugin.load(plugin.resolveId('virtual:fellow:options')!)).toContain('"base":"/docs"')
  expect(plugin.resolveId('vue')).toBeUndefined()
  expect(injected.map((route) => route.pattern)).toEqual(['/llms.txt', '/llms-full.txt', '/docs/[...slug].md', '/docs.json', '/sitemap.xml', '/index.md'])
  expect(injected.every((route) => route.prerender === true)).toBe(true)
  expect(middlewares).toHaveLength(1)
})

test('routes: false disables injected routes and middleware; user routes in src/pages are never shadowed', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fellow-astro-'))
  try {
    mkdirSync(join(scratch, 'src/pages'), { recursive: true })
    writeFileSync(join(scratch, 'src/pages/sitemap.xml.ts'), 'export const GET = () => new Response("")\n')

    const injected: string[] = []
    const middlewares: unknown[] = []
    const hook = fellow({ root }).hooks['astro:config:setup'] as unknown as (options: unknown) => void
    hook({
      config: { root: new URL(`file://${scratch}/`) },
      updateConfig() {},
      injectRoute: (route: { pattern: string }) => injected.push(route.pattern),
      addMiddleware: (mid: unknown) => middlewares.push(mid),
    })
    // User's own src/pages/sitemap.xml.ts is respected and not shadowed by an injected route.
    expect(injected).toContain('/llms.txt')
    expect(injected).not.toContain('/sitemap.xml')
    expect(middlewares).toHaveLength(1)

    const disabled: string[] = []
    const offHook = fellow({ root, routes: false }).hooks['astro:config:setup'] as unknown as (options: unknown) => void
    offHook({
      config: { root: new URL(`file://${root}/`) },
      updateConfig() {},
      injectRoute: (route: { pattern: string }) => disabled.push(route.pattern),
      addMiddleware: () => disabled.push('middleware'),
    })
    expect(disabled).toEqual([])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('frameworkManifest, fillTemplate and agent route renderers derive everything from installed core', async () => {
  const manifest = frameworkManifest(root)
  expect(manifest).toEqual(FELLOW_MANIFEST)

  const filled = fillTemplate('v{{version}} · {{mcpToolCount}} tools · {{validatorRuleCount}} rules · {{unknown}}', manifest)
  expect(filled).toBe(`v${manifest.version} · ${manifest.mcp.tools.length} tools · ${manifest.validator.rules} rules · {{unknown}}`)

  const llms = renderLlmsTxt({ root, site: 'https://fellow.run' })
  expect(llms).toContain(manifest.version)
  expect(llms).toContain('https://fellow.run/docs/astro.md')

  const full = renderLlmsFullTxt({ root, site: 'https://fellow.run' })
  expect(full).toContain('## Astro')
  expect(full).toContain('Source: https://fellow.run/docs/astro')
  expect(full).toContain('## Astro — The integration')
  const { parseSections } = await import('../../ask/src/search')
  const parsedSections = parseSections(full)
  expect(parsedSections.length).toBeGreaterThan(20)
  expect(parsedSections.every((section) => section.url?.startsWith('https://fellow.run/docs/'))).toBe(true)
  expect(parsedSections.find((section) => section.title === 'Agent-native engineering — Human approval')?.url).toBe('https://fellow.run/docs/agents#human-approval')
  expect(parsedSections.find((section) => section.title === 'ADR 0029 — The client IP is read from the right of X-Forwarded-For — Decision')?.url).toBe('https://fellow.run/docs/adr/0029-client-ip-from-the-right#decision')

  const docsJson = JSON.parse(renderDocsJson({ root })) as { version: string; manifest: typeof manifest; pages: { id: string }[] }
  expect(docsJson.version).toBe(manifest.version)
  expect(docsJson.manifest.mcp.tools).toEqual(manifest.mcp.tools)
  expect(docsJson.pages.length).toBe(docsTopics(root).length)

  const sitemap = renderSitemapXml({ root, site: 'https://fellow.run', include: ['/about'], exclude: ['/docs/astro'] })
  expect(sitemap).toContain('<loc>https://fellow.run/</loc>')
  expect(sitemap).toContain('<loc>https://fellow.run/about</loc>')
  expect(sitemap).not.toContain('<loc>https://fellow.run/docs/astro</loc>')

  expect(renderIndexMarkdown({ root, template: 'Version {{version}} ({{mcpToolCount}} MCP tools)' })).toBe(`Version ${manifest.version} (${manifest.mcp.tools.length} MCP tools)`)

  const headers = renderStaticHeaders({ root, site: 'https://fellow.run', indexMarkdown: true })
  expect(headers).toContain('Link: </index.md>; rel="alternate"; type="text/markdown"')
  expect(headers).toContain('/docs/astro\n  Link: </docs/astro.md>; rel="alternate"; type="text/markdown"')
  expect(headers).toContain('/docs/astro.md\n  Link: <https://fellow.run/docs/astro>; rel="canonical"')
})

test('agentLinkHeaders and applyAgentHeaders attach alternate Markdown and canonical links without duplicates', () => {
  expect(htmlPathForMarkdown('/docs/adr/0001-x.md')).toBe('/docs/adr/0001-x')
  expect(htmlPathForMarkdown('/index.md')).toBe('/')
  expect(htmlPathForMarkdown('/llms.txt')).toBeNull()
  expect(markdownPathForHtml('/docs/routes')).toBe('/docs/routes.md')
  expect(markdownPathForHtml('/', { indexMarkdown: true })).toBe('/index.md')
  expect(markdownPathForHtml('/docs')).toBeNull()

  expect(agentLinkHeaders('/docs/routes', { site: 'https://fellow.run' })).toEqual([
    '</llms.txt>; rel="alternate"; type="text/plain"; title="llms.txt"',
    '</docs/routes.md>; rel="alternate"; type="text/markdown"',
  ])
  expect(agentLinkHeaders('/docs/routes.md', { site: 'https://fellow.run' })).toEqual(['<https://fellow.run/docs/routes>; rel="canonical"'])
  expect(agentLinkHeaders('/assets/site.css')).toEqual([])

  const existing = new Response('<html></html>', { headers: { link: '</llms.txt>; rel="alternate"; type="text/plain"' } })
  const updated = applyAgentHeaders(existing, '/docs/routes', { site: 'https://fellow.run' })
  const link = updated.headers.get('link') ?? ''
  expect(link.match(/<\/llms\.txt>/g)).toHaveLength(1)
  expect(link).toContain('</docs/routes.md>; rel="alternate"; type="text/markdown"')
  expect(applyAgentHeaders(new Response('not found', { status: 404 }), '/docs/missing').headers.get('link')).toBeNull()

  const blogRes = applyAgentHeaders(new Response('<html></html>'), '/blog/fellow-key-concept', { site: 'https://fellow.run', noindexPrefixes: ['/blog'] })
  expect(blogRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  const blogIndexRes = applyAgentHeaders(new Response('<html></html>'), '/blog', { site: 'https://fellow.run', noindexPrefixes: ['/blog'] })
  expect(blogIndexRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  const docsRes = applyAgentHeaders(new Response('<html></html>'), '/docs/routes', { site: 'https://fellow.run', noindexPrefixes: ['/blog'] })
  expect(docsRes.headers.get('x-robots-tag')).toBeNull()
})

test('headers.ts bundles for edge/browser runtimes without Node or Bun imports', async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/headers.ts')], target: 'browser' })
  expect(result.success).toBe(true)
  expect(readFileSync(join(import.meta.dir, '../src/headers.ts'), 'utf8')).not.toContain('node:')
})
