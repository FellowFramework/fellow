import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { knowledgeText } from '@fellowframework/core'
import { buildKnowledge, documentSections, loadProject } from '@fellowframework/core/project'
import { capabilities, createAsk, createIndex, labelsFor, parseSections } from '../src/index'

const text = `# Shop

## Refunds

Money goes back to the card within five days.

## Refunds — Who approves

A manager approves refunds above 500.

## Shipping

Orders leave the warehouse the next morning.
`

afterEach(() => {
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel
  delete (globalThis as { Translator?: unknown }).Translator
  delete (globalThis as { Summarizer?: unknown }).Summarizer
  delete (globalThis as { LanguageDetector?: unknown }).LanguageDetector
  delete (globalThis as { document?: unknown }).document
  delete (globalThis as { navigator?: unknown }).navigator
})

test('sections are split on ## and found by meaning words, accents and plurals aside', () => {
  expect(parseSections(text).map((section) => section.title)).toEqual(['Refunds', 'Refunds — Who approves', 'Shipping'])
  const index = createIndex(text)
  expect(index.search('when do orders ship?')[0]?.title).toBe('Shipping')
  expect(index.search('quem aprova o refund?')[0]?.title).toBe('Refunds — Who approves')
  expect(index.search('weather')).toEqual([])
  expect(createIndex(text, { synonyms: { reembolso: 'refund' } }).search('reembolso')[0]?.title).toStartWith('Refunds')
})

test('createIndex tolerates typos, transpositions and prefixes while ranking exact matches higher', () => {
  const docs = `# Fellow

## Tenancy

Row-level security isolates every tenant in PostgreSQL.

## Routes

Contract routes declare access and validation schemas.

## Migrations

Immutable SQL migrations run in module dependency order.
`
  const index = createIndex(docs)
  expect(index.search('tenency')[0]?.title).toBe('Tenancy')
  expect(index.search('tennacy')[0]?.title).toBe('Tenancy')
  expect(index.search('routs')[0]?.title).toBe('Routes')
  expect(index.search('migratoin')[0]?.title).toBe('Migrations')
  expect(index.search('tenan')[0]?.title).toBe('Tenancy')
  expect(index.search('row level')[0]?.title).toBe('Tenancy')
  expect(index.search('weather')).toEqual([])
  // A short word ("now") must not false-match an unrelated longer word ("nowhere").
  expect(createIndex('## Status\n\nAvailable for now.\n').search('nowhere')).toEqual([])

  // Exact matches beat fuzzy matches.
  const exactScore = index.search('tenancy')[0]!.score
  const fuzzyScore = index.search('tenency')[0]!.score
  expect(exactScore).toBeGreaterThan(fuzzyScore)

  // Fuzzy matching can be disabled, and Section[] can be indexed directly.
  expect(createIndex(docs, { fuzzy: false }).search('tenency')).toEqual([])
  const fromSections = createIndex([
    { title: '/docs/tenancy', body: 'Tenancy isolation guide' },
    { title: '/docs/routes', body: 'Contract routes guide' },
  ])
  expect(fromSections.search('/docs/tenency')[0]?.title).toBe('/docs/tenancy')
})

test('capabilities probes WebMCP and built-in browser AI APIs safely with timeout and fallback', async () => {
  expect(await capabilities()).toEqual({
    webmcp: false,
    prompt: 'missing',
    translator: 'missing',
    summarizer: 'missing',
    detector: 'missing',
  })

  let seenTranslatorOpts: unknown
  ;(globalThis as { document?: unknown }).document = {
    documentElement: { lang: 'en' },
    modelContext: { registerTool() {} },
  }
  ;(globalThis as { navigator?: unknown }).navigator = { language: 'pt-BR' }
  ;(globalThis as { LanguageModel?: unknown }).LanguageModel = { availability: async () => 'available' }
  ;(globalThis as { Translator?: unknown }).Translator = {
    availability: async (opts: unknown) => {
      seenTranslatorOpts = opts
      return 'downloadable'
    },
  }
  ;(globalThis as { Summarizer?: unknown }).Summarizer = { availability: async () => { throw new Error('denied') } }
  ;(globalThis as { LanguageDetector?: unknown }).LanguageDetector = { availability: () => new Promise(() => {}) }

  expect(await capabilities({ timeoutMs: 25 })).toEqual({
    webmcp: true,
    prompt: 'available',
    translator: 'downloadable',
    summarizer: 'unavailable',
    detector: 'unknown',
  })
  expect(seenTranslatorOpts).toEqual({ sourceLanguage: 'en', targetLanguage: 'pt' })
})

test('without a built-in model the sections are the answer; a missing source is reported, not thrown', async () => {
  const ask = createAsk({ source: () => text })
  expect(await ask.model()).toBe('missing')
  const result = await ask.ask('how do refunds work?')
  expect(result.mode).toBe('passages')
  expect(result.reason).toBe('no-model')
  expect(result.hits[0]?.title).toStartWith('Refunds')
  expect((await ask.ask('weather')).mode).toBe('none')
  expect((await createAsk({ source: '/x', fetch: async () => new Response('no', { status: 401 }) }).ask('refunds')).mode).toBe('unavailable')
})

test('a protected source is fetched with the given fetch, and retried after a failure', async () => {
  let allowed = false
  const ask = createAsk({ source: '/k', fetch: async () => (allowed ? new Response(text) : new Response('', { status: 401 })) })
  expect(await ask.search('refunds')).toEqual([])
  allowed = true
  expect((await ask.search('refunds')).length).toBeGreaterThan(0)
})

test('with a built-in model, the answer is streamed from the sections found; a failing model falls back', async () => {
  const prompts: string[] = []
  let fail = false
  ;(globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: async () => 'available',
    create: async (options: { initialPrompts: { content: string }[] }) => {
      prompts.push(options.initialPrompts[0]!.content)
      return {
        async *promptStreaming(input: string) {
          if (fail) throw new Error('gone')
          prompts.push(input)
          yield 'Within '
          yield 'five days.'
        },
      }
    },
  }
  const ask = createAsk({ source: () => text, subject: 'the shop' })
  const seen: string[] = []
  const result = await ask.ask('when is the refund paid?', (status) => seen.push(status.state))
  expect(result).toMatchObject({ mode: 'model', text: 'Within five days.' })
  expect(prompts[0]).toContain('about the shop')
  expect(prompts[1]).toContain('## Refunds')
  expect(seen).toContain('answering')
  fail = true
  expect(await ask.ask('refund')).toMatchObject({ mode: 'passages', reason: 'model-failed' })
})

test('labels follow the language (all 11 major-economy languages) and accept overrides', () => {
  expect(labelsFor('en').submit).toBe('Ask')
  expect(labelsFor('pt-BR').submit).toBe('Perguntar')
  expect(labelsFor('es-MX').submit).toBe('Preguntar')
  expect(labelsFor('zh-CN').submit).toBe('提问')
  expect(labelsFor('de-DE').submit).toBe('Fragen')
  expect(labelsFor('ja-JP').submit).toBe('質問する')
  expect(labelsFor('hi-IN').submit).toBe('पूछें')
  expect(labelsFor('fr-FR').submit).toBe('Demander')
  expect(labelsFor('ru-RU').submit).toBe('Спросить')
  expect(labelsFor('it-IT').submit).toBe('Chiedi')
  expect(labelsFor('ko-KR').submit).toBe('질문하기')
  expect(labelsFor('xx').submit).toBe('Ask')
  expect(labelsFor('pt', { submit: 'Enviar' }).submit).toBe('Enviar')

  const multi = createIndex(`# Docs\n\n## 多租户隔离\n\nPostgreSQL RLS 隔离每个租户。\n\n## テナント認証\n\nセッションと権限を管理します。\n\n## 테넌트 권한\n\n데이터베이스 격리.\n\n## Миграции\n\nБезопасные миграции SQL.\n\n## अनुमति\n\nडेटाबेस सुरक्षा।\n`)
  expect(multi.search('多租户')[0]?.title).toBe('多租户隔离')
  expect(multi.search('テナント')[0]?.title).toBe('テナント認証')
  expect(multi.search('테넌트')[0]?.title).toBe('테넌트 권한')
  expect(multi.search('миграции')[0]?.title).toBe('Миграции')
  expect(multi.search('अनुमति')[0]?.title).toBe('अनुमति')
})

test('what the framework generates is what the search reads: docs and contracts become sections', async () => {
  expect(documentSections('# Billing\n\nIntro.\n\n## Refunds\n\n```md\n## not a heading\n```\n', 'x')).toBe('## Billing\n\nIntro.\n\n## Billing — Refunds\n\n```md\n## not a heading\n```')
  const project = await loadProject(join(import.meta.dir, '../../../examples/records'))
  const parts = buildKnowledge(project)
  const index = createIndex(knowledgeText(parts))
  const routes = project.modules.flatMap((module) => module.routes)
  expect(index.sections.filter((section) => /^(Route|Page) /.test(section.title)).length).toBe(routes.length)
  expect(index.sections.some((section) => section.title.startsWith('Module records'))).toBe(true)
  expect(createIndex(knowledgeText(parts, ['docs'])).sections.some((section) => section.title.startsWith('Route '))).toBe(false)
})

test('cross-lingual queries retrieve English version, PostgreSQL 19, and pgvector sections accurately', () => {
  const docs = [
    '# Fellow',
    '## Version and status',
    'Requirements: Bun >= 1.5, PostgreSQL 19 (postgres:19-alpine or pgvector/pgvector:pg19), Nitro 3.',
    '## Database — Supported versions and requirements',
    'PostgreSQL 19 is the recommended default database. Bun.SQL requires Bun >= 1.5.',
    '## Database — pgvector and AI-native vector search',
    'Enable CREATE EXTENSION IF NOT EXISTS vector on pgvector/pgvector:pg19 for tenant-isolated vector embeddings and HNSW search.',
    '## Multi-tenancy and security — Tenant context',
    'PostgreSQL row-level security isolates every tenant.',
    '## Testing — Running',
    'Run tests against PostgreSQL.',
  ].join('\n\n')
  const index = createIndex(docs, { extraStopWords: ['fellow'] })
  const ptHits = index.search('Qual é a versão suportada do postgresql?')
  expect(ptHits[0]?.title).toMatch(/Supported versions|Version and status/)
  expect(ptHits.slice(0, 2).map((h) => h.title)).toContain('Database — Supported versions and requirements')

  const pg19Hits = index.search('postgresql 19')
  expect(pg19Hits[0]?.title).toMatch(/Supported versions|Version and status/)

  const vecHits = index.search('busca vetorial com pgvector e embeddings')
  expect(vecHits[0]?.title).toBe('Database — pgvector and AI-native vector search')
})

test('parseSections extracts Source URLs, inherits subsection anchors (including ADRs), and rejects unsafe schemes', () => {
  const md = [
    '# Docs',
    '## Agent-native engineering\n\nSource: https://fellow.run/docs/agents\nOverview of agents.',
    '## Agent-native engineering — Human approval\n\nActions that need a human.',
    '## Agent-native engineering — Human approval\n\nDuplicate heading gets -1.',
    '## Upgrading Fellow\n\nSource: https://fellow.run/docs/upgrading\nRelease notes.',
    '## Upgrading Fellow — 1.0.0-alpha.35\n\nSimpler [y/N] confirmation.',
    '## ADR 0029 — Client IP from the right\n\nSource: https://fellow.run/docs/adr/0029-client-ip-from-the-right\nContext text.',
    '## ADR 0029 — Client IP from the right — Decision\n\nParse from the right.',
    '## Routes\n\nSource: /docs/routes\nRoutes guide.',
    '## Routes — Serving OpenAPI 3.2.1 in production (`/__fellow/openapi.json`)\n\nOpenAPI endpoint.',
    '## Unsafe\n\nSource: javascript:alert(1)\nBody stays plain.',
    '## ProtocolRelative\n\nSource: //evil.example/phish\nBody stays plain.',
  ].join('\n\n')

  const sections = parseSections(md)
  const byTitle = (t: string) => sections.find((s) => s.title === t)

  expect(byTitle('Agent-native engineering')).toEqual({
    title: 'Agent-native engineering',
    body: 'Overview of agents.',
    url: 'https://fellow.run/docs/agents',
  })
  expect(sections.filter((s) => s.title === 'Agent-native engineering — Human approval').map((s) => s.url)).toEqual([
    'https://fellow.run/docs/agents#human-approval',
    'https://fellow.run/docs/agents#human-approval-1',
  ])
  expect(byTitle('Upgrading Fellow — 1.0.0-alpha.35')?.url).toBe('https://fellow.run/docs/upgrading#100-alpha35')
  expect(byTitle('ADR 0029 — Client IP from the right — Decision')?.url).toBe('https://fellow.run/docs/adr/0029-client-ip-from-the-right#decision')
  expect(byTitle('Routes — Serving OpenAPI 3.2.1 in production (`/__fellow/openapi.json`)')?.url).toBe(
    '/docs/routes#serving-openapi-321-in-production-__fellowopenapijson',
  )
  expect(byTitle('Unsafe')?.url).toBeUndefined()
  expect(byTitle('ProtocolRelative')?.url).toBeUndefined()

  // Search hits preserve `url` and do not include raw `Source:` lines in `body`.
  const hit = createIndex(md).search('human approval')[0]!
  expect(hit.url).toBe('https://fellow.run/docs/agents#human-approval')
  expect(hit.body).not.toContain('Source:')
})

test('<fellow-ask> renders clickable source links in passages and model modes and dispatches fellow-ask-navigate', async () => {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/element.ts')], target: 'browser' })
  expect(built.success).toBe(true)

  // Minimal DOM harness so we can test FellowAskElement rendering with zero external dependencies.
  class FakeNode {
    children: FakeNode[] = []
    className = ''
    textContent = ''
    href = ''
    value = ''
    type = ''
    name = ''
    required = false
    autocomplete = ''
    placeholder = ''
    id = ''
    htmlFor = ''
    part = new Set<string>()
    attrs = new Map<string, string>()
    listeners = new Map<string, ((event: any) => void)[]>()
    tag: string
    constructor(tag: string) { this.tag = tag }
    setAttribute(k: string, v: string) { this.attrs.set(k, v) }
    getAttribute(k: string) { return this.attrs.get(k) ?? null }
    hasAttribute(k: string) { return this.attrs.has(k) }
    append(...nodes: (FakeNode | string)[]) {
      for (const n of nodes) this.children.push(typeof n === 'string' ? new FakeNode('#text') : n)
    }
    replaceChildren(...nodes: FakeNode[]) { this.children = [...nodes] }
    addEventListener(type: string, fn: (event: any) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
    }
    dispatchEvent(event: any): boolean {
      let prevented = false
      const wrapped = { ...event, preventDefault() { prevented = true } }
      for (const fn of this.listeners.get(event.type) ?? []) fn(wrapped)
      return !prevented
    }
    querySelector(sel: string): FakeNode | null {
      const match = (node: FakeNode): boolean =>
        sel.startsWith('.') ? node.className.split(' ').includes(sel.slice(1)) : node.tag === sel
      for (const child of this.children) {
        if (match(child)) return child
        const deep = child.querySelector(sel)
        if (deep) return deep
      }
      return null
    }
    findAll(tag: string): FakeNode[] {
      const out: FakeNode[] = []
      const walk = (node: FakeNode) => {
        if (node.tag === tag) out.push(node)
        for (const c of node.children) walk(c)
      }
      walk(this)
      return out
    }
  }
  class FakeHTMLElement extends FakeNode {
    shadow!: FakeNode
    constructor() { super('fellow-ask') }
    attachShadow() { return (this.shadow = new FakeNode('#shadow')) }
  }
  const origHtml = (globalThis as any).HTMLElement
  const origDoc = (globalThis as any).document
  const origCustom = (globalThis as any).customElements
  const origCustomEvent = (globalThis as any).CustomEvent
  try {
    ;(globalThis as any).HTMLElement = FakeHTMLElement
    ;(globalThis as any).CustomEvent = class { constructor(type: string, init: any = {}) { Object.assign(this, init, { type, init }) } }
    ;(globalThis as any).customElements = { get: () => true, define() {} }
    ;(globalThis as any).document = {
      documentElement: { lang: 'en' },
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (t: string) => Object.assign(new FakeNode('#text'), { textContent: t }),
    }
    const { FellowAskElement } = await import('../src/element')
    const el = new FellowAskElement() as any
    el.setAttribute('tools', 'off')
    el.options = {
      source: () =>
        '# Docs\n\n## Agents\n\nSource: https://fellow.run/docs/agents\nOverview.\n\n## Agents — Human approval\n\nNeeds a person.\n',
    }
    el.connectedCallback()

    const navEvents: any[] = []
    el.addEventListener('fellow-ask-navigate', (e: any) => navEvents.push(e.detail))

    // Passages mode (no on-device model): source headings become clickable <a> links with part="source-link".
    await el.ask('human approval')
    const links = el.shadow.findAll('a')
    expect(links.length).toBeGreaterThan(0)
    expect(links[0]!.href).toBe('https://fellow.run/docs/agents#human-approval')
    expect(links[0]!.textContent).toBe('Agents — Human approval')
    expect(links[0]!.part.has('source-link')).toBe(true)
    links[0]!.dispatchEvent({ type: 'click' })
    expect(navEvents).toEqual([{ url: 'https://fellow.run/docs/agents#human-approval', title: 'Agents — Human approval' }])

    // Model mode: cited sections in the footer are also clickable <a> links.
    ;(globalThis as any).LanguageModel = {
      availability: async () => 'available',
      create: async () => ({
        async *promptStreaming() { yield 'A person approves it.' },
      }),
    }
    await el.ask('human approval')
    const modelLinks = el.shadow.findAll('a')
    expect(modelLinks.some((a: FakeNode) => a.href === 'https://fellow.run/docs/agents#human-approval')).toBe(true)
  } finally {
    if (origHtml === undefined) delete (globalThis as any).HTMLElement
    else (globalThis as any).HTMLElement = origHtml
    if (origDoc === undefined) delete (globalThis as any).document
    else (globalThis as any).document = origDoc
    if (origCustom === undefined) delete (globalThis as any).customElements
    else (globalThis as any).customElements = origCustom
    if (origCustomEvent === undefined) delete (globalThis as any).CustomEvent
    else (globalThis as any).CustomEvent = origCustomEvent
  }
})
