import { afterEach, expect, test } from 'bun:test'
import { opsDashboardHandler, registerApp, renderOpsDashboardHtml, resetApp, resetEnv, signToken } from '../src/index'

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

afterEach(() => {
  resetApp()
})

test('Web Operations Dashboard is disabled by default (404) and enforces auth + permission when enabled', async () => {
  process.env.FELLOW_SECRET = SECRET
  const originalDb = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  resetEnv()
  // The registry is per process: start empty whatever test file ran before this one.
  resetApp()
  try {
    // 1. Disabled by default.
    const disabled = await opsDashboardHandler(new Request('http://localhost/__fellow/ops'), 'html')
    expect(disabled.status).toBe(404)

    // 2. Enabled: rejects anonymous (401) and insufficient permission (403).
    registerApp({
      opsDashboard: true,
      modules: [{ id: 'home', version: '0.1.0', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} }],
    })
    const anon = await opsDashboardHandler(new Request('http://localhost/__fellow/ops'), 'html')
    expect(anon.status).toBe(401)

    const noPermToken = await signToken({ subject: 'u1', tenantId: null, permissions: ['home.read'] })
    const forbidden = await opsDashboardHandler(
      new Request('http://localhost/__fellow/ops', { headers: { authorization: `Bearer ${noPermToken}` } }),
      'html',
    )
    expect(forbidden.status).toBe(403)

    // 3. Permitted caller gets hardened HTML and matching JSON snapshot.
    const opsToken = await signToken({ subject: 'ops-admin', tenantId: null, permissions: ['fellow.ops.view'] })
    const htmlRes = await opsDashboardHandler(
      new Request('http://localhost/__fellow/ops', { headers: { authorization: `Bearer ${opsToken}` } }),
      'html',
    )
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(htmlRes.headers.get('x-robots-tag')).toBe('noindex')
    const html = await htmlRes.text()
    expect(html).toContain('Fellow Operations')
    expect(html).toContain('home@0.1.0')

    const jsonRes = await opsDashboardHandler(
      new Request('http://localhost/__fellow/ops.json', { headers: { authorization: `Bearer ${opsToken}` } }),
      'json',
    )
    expect(jsonRes.status).toBe(200)
    const json = (await jsonRes.json()) as { viewer: { subject: string }; modules: { id: string }[]; database: { configured: boolean } }
    expect(json.viewer.subject).toBe('ops-admin')
    expect(json.modules.map((m) => m.id)).toEqual(['home'])
    expect(json.database.configured).toBe(false)
  } finally {
    if (originalDb !== undefined) process.env.DATABASE_URL = originalDb
    resetEnv()
  }
})

test('renderOpsDashboardHtml escapes untrusted error text to prevent XSS', () => {
  const html = renderOpsDashboardHtml({
    generatedAt: '2026-12-05T12:00:00Z',
    fellow: '1.0.0-alpha.15',
    bun: '1.5.0',
    hours: 24,
    viewer: { subject: 'admin', tenantId: null },
    database: { configured: false, ok: false },
    queues: [],
    workers: [],
    deadJobs: [{ id: '1', name: 'bad.job', queue: 'default', attempts: 3, lastError: '<script>alert(1)</script>' }],
    workflows: [],
    schedules: [],
    errors: [{ fingerprint: 'abc', count: 2, name: 'Error', message: '<img src=x onerror=alert(1)>', route: '/x', location: null, lastSeen: '2026-12-05T12:00:00Z' }],
    modules: [],
    auditChain: null,
    activeQueries: [{ pid: 42, durationMs: 1200, state: 'active', waitEvent: null, query: '<script>evil()</script>' }],
    aiRuns: { count: 3, tokens: 420 },
  })
  expect(html).not.toContain('<script>alert(1)</script>')
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  expect(html).not.toContain('<img src=x onerror=alert(1)>')
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  expect(html).not.toContain('<script>evil()</script>')
  expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;')
  expect(html).toContain('3 AI run(s) · 420 tok')
})
