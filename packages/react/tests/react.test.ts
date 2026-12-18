import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { definePage, executePage, registerApp, resetApp, setPageRenderer } from '@fellowframework/core'
import { z } from '@fellowframework/core/contracts'
import { createFellowSsr } from '../src/ssr'
import {
  ApiError,
  Deferred,
  ErrorPage,
  Head,
  Link,
  WhenVisible,
  clientIssues,
  createClient,
  createFellowApp,
  resetLayoutProps,
  router,
  setCsrfSource,
  setLayoutProps,
  subscribeChannel,
  useAuth,
  useChannel,
  useForm,
  useHttp,
  usePage,
  usePagination,
  usePoll,
  usePrefetch,
  useQuery,
  useRemember,
} from '../src/index'

test('exports Fellow React hooks and Inertia v3 primitives', () => {
  for (const fn of [
    createFellowApp,
    createClient,
    useAuth,
    useForm,
    useQuery,
    usePagination,
    useChannel,
    subscribeChannel,
    ErrorPage,
    Head,
    Link,
    Deferred,
    WhenVisible,
    usePage,
    useHttp,
    usePoll,
    usePrefetch,
    useRemember,
    setLayoutProps,
    resetLayoutProps,
  ]) {
    expect(fn).toBeDefined()
  }
  expect(router).toBeDefined()
})

test('createClient builds URLs, injects CSRF tokens on mutations and parses 422 field errors', async () => {
  const seen: { url: string; method?: string; headers?: Record<string, string>; body?: unknown }[] = []
  setCsrfSource(() => 'tok_react_123')
  const client = createClient<{
    'items.get': { params: { id: string }; query: { expand?: string }; body: undefined; output: { id: string } }
    'items.create': { params: undefined; query: undefined; body: { title: string }; output: { id: string } }
  }>(
    {
      'items.get': { method: 'GET', path: '/api/items/:id' },
      'items.create': { method: 'POST', path: '/api/items' },
    },
    {
      baseUrl: 'https://app.test',
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        seen.push({ url: String(url), method: init?.method, headers, body: init?.body })
        if (init?.method === 'POST' && String(init.body).includes('bad')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'validation.failed',
                message: 'Invalid input',
                requestId: 'req_1',
                details: { issues: [{ path: 'title', message: 'Required' }] },
              },
            }),
            { status: 422 },
          )
        }
        return new Response(JSON.stringify({ id: '42' }), { status: 200 })
      }) as typeof fetch,
    },
  )

  expect(client.url('items.get', { params: { id: 'a/b' }, query: { expand: 'meta' } })).toBe('https://app.test/api/items/a%2Fb?expand=meta')
  expect(await client.call('items.get', { params: { id: '42' }, query: {} })).toEqual({ id: '42' })
  expect(seen[0]!.headers?.['x-csrf-token']).toBeUndefined()

  expect(await client.call('items.create', { body: { title: 'Hello' } })).toEqual({ id: '42' })
  expect(seen[1]!.headers?.['x-csrf-token']).toBe('tok_react_123')

  let caught: unknown
  try {
    await client.call('items.create', { body: { title: 'bad' } })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ApiError)
  const apiErr = caught as ApiError
  expect(apiErr.status).toBe(422)
  expect(apiErr.code).toBe('validation.failed')
  expect(apiErr.requestId).toBe('req_1')
  expect(apiErr.fieldErrors).toEqual({ title: 'Required' })
})

test('clientIssues validates synchronously against Zod / Standard Schema', () => {
  const schema = z.object({ title: z.string().min(3), count: z.number().int().min(1) })
  expect(clientIssues(schema, { title: 'ok!', count: 2 })).toBeNull()
  const issues = clientIssues(schema, { title: 'x', count: 0 })
  expect(issues?.map((i) => i.path)).toEqual(['title', 'count'])
})

test('ErrorPage renders status, code, message and optional requestId', () => {
  const html = renderToStaticMarkup(ErrorPage({ status: 403, code: 'auth.forbidden', message: 'Forbidden', requestId: 'req_99' }))
  expect(html).toContain('403')
  expect(html).toContain('auth.forbidden')
  expect(html).toContain('Forbidden')
  expect(html).toContain('req_99')
})

test('@fellowframework/react bundles cleanly for browsers without server code', async () => {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, '../src/index.ts')],
    target: 'browser',
    jsx: { development: false },
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  expect(result.success).toBe(true)
  const code = await result.outputs[0]!.text()
  expect(code).not.toContain('getPool')
  expect(code).not.toMatch(/from\s+["'](?:node|bun):/)
})

afterEach(() => {
  setPageRenderer(null)
  resetApp()
})

test('createFellowSsr renders React 19 Inertia v3 pages with data-server-rendered and Head tags, and falls back gracefully on error', async () => {
  const Welcome = ({ app }: { app: string }) =>
    createElement('main', null, createElement(Head, { title: 'Studio' }), createElement('h1', null, `Hello ${app}`))

  registerApp({ ssr: true })
  setPageRenderer(
    createFellowSsr({
      pages: {
        'home/Welcome': async () => ({ default: Welcome }),
        'home/Broken': async () => ({
          default: () => {
            throw new Error('browser-only global accessed during SSR')
          },
        }),
      },
      title: (t) => `${t} · Fellow`,
    }),
  )

  const okPage = definePage({
    id: 'home.welcome.show',
    path: '/',
    component: 'home/Welcome',
    props: z.object({ app: z.string() }),
    access: 'public',
    tenant: 'none',
    handler: () => ({ app: 'ReactSSR' }),
  })
  const res = await executePage(okPage.contract, new Request('http://localhost/'))
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('data-server-rendered="true"')
  expect(html).toContain('<h1>Hello ReactSSR</h1>')
  expect(html).toContain('Studio · Fellow')
  expect(html).toContain('data-page="app"')

  // Non-strict SSR falls back cleanly to client-side mount when a component throws.
  const brokenPage = definePage({
    id: 'home.broken.show',
    path: '/broken',
    component: 'home/Broken',
    props: z.object({}),
    access: 'public',
    tenant: 'none',
    handler: () => ({}),
  })
  const fallback = await executePage(brokenPage.contract, new Request('http://localhost/broken'))
  expect(fallback.status).toBe(200)
  const fallbackHtml = await fallback.text()
  expect(fallbackHtml).toContain('data-page="app"')
  expect(fallbackHtml).not.toContain('data-server-rendered="true"')
})

test('the client sends Idempotency-Key for idempotent routes: same key on a retry, a new one after success or a change', async () => {
  const sent: (string | null)[] = []
  let fail = true
  const api = createClient<Record<string, { params: undefined; query: undefined; body: { n: number }; output: { ok: boolean } }>>(
    { 'docs.create': { method: 'POST', path: '/api/docs', idempotent: true }, 'docs.plain': { method: 'POST', path: '/api/plain' } },
    {
      csrfToken: () => 't',
      fetch: (async (_url: string, init: RequestInit) => {
        sent.push(new Headers(init.headers).get('idempotency-key'))
        if (fail) throw new TypeError('network')
        return new Response('{"ok":true}', { status: 200 })
      }) as never,
    },
  )
  await expect(api.call('docs.create', { body: { n: 1 } })).rejects.toThrow('network')
  fail = false
  await api.call('docs.create', { body: { n: 1 } }) // the retry: same key
  await api.call('docs.create', { body: { n: 1 } }) // after success: a new request, a new key
  await api.call('docs.create', { body: { n: 2 } })
  await api.call('docs.plain', { body: { n: 1 } })
  await api.call('docs.plain', { body: { n: 1 }, idempotencyKey: 'mine-1' })
  expect(sent[0]).toMatch(/^[0-9a-f-]{36}$/)
  expect(sent[1]).toBe(sent[0])
  expect(new Set([sent[0], sent[2], sent[3]]).size).toBe(3)
  expect(sent.slice(4)).toEqual([null, 'mine-1'])
})

test('idempotency keys: one per request in parallel, kept while the first still runs, dropped on a stored refusal, no randomUUID needed', async () => {
  const sent: { n: number; key: string | null }[] = []
  let answer: (n: number) => Response = () => new Response('{"ok":true}')
  const api = createClient<Record<string, { params: undefined; query: undefined; body: { n: number }; output: { ok: boolean } }>>(
    { 'docs.create': { method: 'POST', path: '/api/docs', idempotent: true } },
    {
      csrfToken: () => 't',
      fetch: (async (_url: string, init: RequestInit) => {
        const n = (JSON.parse(String(init.body)) as { n: number }).n
        sent.push({ n, key: new Headers(init.headers).get('idempotency-key') })
        await new Promise((resolve) => setTimeout(resolve, 5))
        return answer(n)
      }) as never,
    },
  )
  const original = crypto.randomUUID
  ;(crypto as { randomUUID?: unknown }).randomUUID = undefined
  try {
    answer = () => new Response('{"error":{"code":"idempotency.in_progress","message":"x"}}', { status: 409 })
    await Promise.allSettled([api.call('docs.create', { body: { n: 1 } }), api.call('docs.create', { body: { n: 2 } })])
    await Promise.allSettled([api.call('docs.create', { body: { n: 1 } }), api.call('docs.create', { body: { n: 2 } })])
    const keyOf = (n: number) => sent.filter((item) => item.n === n).map((item) => item.key)
    expect(keyOf(1)[0]).toMatch(/^[0-9a-f]{32}$/)
    expect(keyOf(1)[1]).toBe(keyOf(1)[0])
    expect(keyOf(2)[1]).toBe(keyOf(2)[0])
    expect(keyOf(1)[0]).not.toBe(keyOf(2)[0])
    // A 409 of the application is stored under the key: sending it again must use a new one.
    answer = () => new Response('{"error":{"code":"docs.conflict","message":"x"}}', { status: 409 })
    await api.call('docs.create', { body: { n: 3 } }).catch(() => undefined)
    await api.call('docs.create', { body: { n: 3 } }).catch(() => undefined)
    expect(keyOf(3)[0]).not.toBe(keyOf(3)[1])
  } finally {
    crypto.randomUUID = original
  }
})
