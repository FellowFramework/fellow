import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { knowledgeText } from '@fellowframework/core'
import { buildKnowledge, documentSections, loadProject } from '@fellowframework/core/project'
import { createAsk, createIndex, labelsFor, parseSections } from '../src/index'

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
})

test('sections are split on ## and found by meaning words, accents and plurals aside', () => {
  expect(parseSections(text).map((section) => section.title)).toEqual(['Refunds', 'Refunds — Who approves', 'Shipping'])
  const index = createIndex(text)
  expect(index.search('when do orders ship?')[0]?.title).toBe('Shipping')
  expect(index.search('quem aprova o refund?')[0]?.title).toBe('Refunds — Who approves')
  expect(index.search('weather')).toEqual([])
  expect(createIndex(text, { synonyms: { reembolso: 'refund' } }).search('reembolso')[0]?.title).toStartWith('Refunds')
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

test('labels follow the language and accept overrides', () => {
  expect(labelsFor('pt-BR').submit).toBe('Perguntar')
  expect(labelsFor('de').submit).toBe('Ask')
  expect(labelsFor('pt', { submit: 'Enviar' }).submit).toBe('Enviar')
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
