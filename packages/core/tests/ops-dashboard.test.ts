import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  METRICS_MAX_SAMPLES,
  audit,
  collectOpsSnapshot,
  computeSeriesSummary,
  createTenant,
  getMetricsSnapshot,
  opsDashboardActionHandler,
  opsDashboardHandler,
  opsDashboardStreamHandler,
  recordMetric,
  registerApp,
  renderOpsDashboardHtml,
  renderSparklineSvg,
  resetApp,
  resetEnv,
  resetMetrics,
  signToken,
} from '../src/index'

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

beforeEach(() => {
  resetMetrics()
})

afterEach(() => {
  resetApp()
  resetMetrics()
})

test('metrics ring buffer computes percentiles, error rate, throughput and wraps cleanly', () => {
  const now = 1_700_000_000_000
  for (let i = 1; i <= 100; i += 1) {
    recordMetric('requests', i, { error: i > 90, at: now - 10_000 })
  }
  const summary = computeSeriesSummary('requests', 60_000, now)
  expect(summary.count).toBe(100)
  expect(summary.errorCount).toBe(10)
  expect(summary.errorRate).toBe(10)
  expect(summary.p50).toBe(50)
  expect(summary.p95).toBe(95)
  expect(summary.p99).toBe(99)
  expect(summary.perMinute).toBe(100)
  expect(summary.samples.length).toBeLessThanOrEqual(32)

  // Overflow ring buffer and ensure only latest METRICS_MAX_SAMPLES are retained.
  for (let i = 0; i < METRICS_MAX_SAMPLES + 50; i += 1) {
    recordMetric('queries', 10 + (i % 5), { at: now })
  }
  expect(computeSeriesSummary('queries', 60_000, now).count).toBe(METRICS_MAX_SAMPLES)
})

test('renderSparklineSvg handles empty, single-point, multi-point and escapes labels', () => {
  const empty = renderSparklineSvg([], 'Latency <script>alert(1)</script>')
  expect(empty).toContain('<line')
  expect(empty).not.toContain('<script>')
  expect(empty).toContain('&lt;script&gt;')

  const single = renderSparklineSvg([12], 'Single')
  expect(single).toContain('<polyline')

  const multi = renderSparklineSvg([5, 10, 20, 4], 'Multi')
  expect(multi).toContain('<polyline')
  expect(multi).toContain('<title>Multi</title>')
})

test('Web Operations Dashboard is disabled by default (404) and enforces auth + permission + CSP nonce', async () => {
  process.env.FELLOW_SECRET = SECRET
  const originalDb = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  resetEnv()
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

    // 3. Permitted caller gets hardened HTML with CSP nonce and matching JSON snapshot.
    const opsToken = await signToken({ subject: 'ops-admin', tenantId: null, permissions: ['fellow.ops.view'] })
    const htmlRes = await opsDashboardHandler(
      new Request('http://localhost/__fellow/ops', { headers: { authorization: `Bearer ${opsToken}` } }),
      'html',
    )
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    const csp = htmlRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'self'")
    const nonceMatch = csp.match(/script-src 'nonce-([a-f0-9]+)'/)
    expect(nonceMatch).not.toBeNull()
    expect(htmlRes.headers.get('x-robots-tag')).toBe('noindex')
    const html = await htmlRes.text()
    expect(html).toContain('Fellow Operations')
    expect(html).toContain('home@0.1.0')
    expect(html).toContain(`<script nonce="${nonceMatch![1]}">`)
    expect(html).toContain('Live SSE')

    const jsonRes = await opsDashboardHandler(
      new Request('http://localhost/__fellow/ops.json', { headers: { authorization: `Bearer ${opsToken}` } }),
      'json',
    )
    expect(jsonRes.status).toBe(200)
    const json = (await jsonRes.json()) as {
      viewer: { subject: string }
      modules: { id: string }[]
      database: { configured: boolean }
      metrics: { requests: { count: number } }
    }
    expect(json.viewer.subject).toBe('ops-admin')
    expect(json.modules.map((m) => m.id)).toEqual(['home'])
    expect(json.database.configured).toBe(false)
    expect(typeof json.metrics.requests.count).toBe('number')
  } finally {
    if (originalDb !== undefined) process.env.DATABASE_URL = originalDb
    resetEnv()
  }
})

test('opsDashboardStreamHandler emits SSE snapshot and closes cleanly on abort', async () => {
  process.env.FELLOW_SECRET = SECRET
  const originalDb = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  resetEnv()
  resetApp()
  registerApp({
    opsDashboard: true,
    modules: [{ id: 'home', version: '0.1.0', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} }],
  })
  try {
    const anon = await opsDashboardStreamHandler(new Request('http://localhost/__fellow/ops/stream'))
    expect(anon.status).toBe(401)

    const opsToken = await signToken({ subject: 'ops-admin', tenantId: null, permissions: ['fellow.ops.view'] })
    const ac = new AbortController()
    const res = await opsDashboardStreamHandler(
      new Request('http://localhost/__fellow/ops/stream', {
        headers: { authorization: `Bearer ${opsToken}` },
        signal: ac.signal,
      }),
      { intervalMs: 5_000, heartbeatMs: 5_000 },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')

    const reader = res.body!.getReader()
    const first = await reader.read()
    const text = new TextDecoder().decode(first.value)
    expect(text).toContain('event: snapshot')
    expect(text).toContain('"subject":"ops-admin"')
    ac.abort()
    await reader.cancel()

    // Who is looking is asked again: the stream ends when they may not any more.
    let permissions = ['fellow.ops.view']
    registerApp({ opsDashboard: true, bearer: [(token) => (token === 'by-hand' ? { subject: 'ops-guest', tenantId: null, permissions } : null)], modules: [] })
    const watching = await opsDashboardStreamHandler(new Request('http://localhost/__fellow/ops/stream', { headers: { authorization: 'Bearer by-hand' } }), { intervalMs: 1_000, heartbeatMs: 5_000, askAgainMs: 0 })
    const watched = watching.body!.getReader()
    for (const _ of [1, 2]) expect(new TextDecoder().decode((await watched.read()).value)).toContain('"subject":"ops-guest"')
    permissions = []
    expect(await watched.read()).toEqual({ done: true, value: undefined })
  } finally {
    if (originalDb !== undefined) process.env.DATABASE_URL = originalDb
    resetEnv()
  }
})

test('opsDashboardActionHandler enforces method, auth, permission and strict action validation', async () => {
  process.env.FELLOW_SECRET = SECRET
  resetEnv()
  resetApp()
  registerApp({
    opsDashboard: true,
    modules: [{ id: 'home', version: '0.1.0', fellow: '>=1.0.0-alpha.0', dependencies: {}, permissions: {} }],
  })

  const getRes = await opsDashboardActionHandler(new Request('http://localhost/__fellow/ops/action', { method: 'GET' }))
  expect(getRes.status).toBe(405)

  const anonRes = await opsDashboardActionHandler(
    new Request('http://localhost/__fellow/ops/action', { method: 'POST', body: JSON.stringify({ action: 'job.retry', id: '1' }) }),
  )
  expect(anonRes.status).toBe(401)

  const noPermToken = await signToken({ subject: 'u1', tenantId: null, permissions: ['home.read'] })
  const forbiddenRes = await opsDashboardActionHandler(
    new Request('http://localhost/__fellow/ops/action', {
      method: 'POST',
      headers: { authorization: `Bearer ${noPermToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'job.retry', id: '1' }),
    }),
  )
  expect(forbiddenRes.status).toBe(403)

  const opsToken = await signToken({ subject: 'ops-admin', tenantId: null, permissions: ['fellow.ops.view'] })
  const invalidAction = await opsDashboardActionHandler(
    new Request('http://localhost/__fellow/ops/action', {
      method: 'POST',
      headers: { authorization: `Bearer ${opsToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'db.drop', id: '1' }),
    }),
  )
  expect(invalidAction.status).toBe(400)

  const invalidPid = await opsDashboardActionHandler(
    new Request('http://localhost/__fellow/ops/action', {
      method: 'POST',
      headers: { authorization: `Bearer ${opsToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'query.cancel', id: 'not-a-pid' }),
    }),
  )
  expect(invalidPid.status).toBe(400)
})

test('renderOpsDashboardHtml escapes untrusted error text, queries and renders action controls safely', () => {
  const html = renderOpsDashboardHtml(
    {
      generatedAt: '2026-12-05T12:00:00Z',
      fellow: '1.0.0-alpha.55',
      bun: '1.5.0',
      hours: 24,
      viewer: { subject: 'admin', tenantId: null },
      database: { configured: false, ok: false },
      metrics: getMetricsSnapshot(),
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
    },
    { nonce: 'abc123', csrfToken: 'csrf"bad' },
  )
  expect(html).not.toContain('<script>alert(1)</script>')
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  expect(html).not.toContain('<img src=x onerror=alert(1)>')
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  expect(html).not.toContain('<script>evil()</script>')
  expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;')
  expect(html).toContain('3 AI run(s) · 420 tok')
  expect(html).toContain('data-ops-action="query.cancel" data-ops-id="42"')
  expect(html).toContain('data-ops-action="job.retry" data-ops-id="1"')
  expect(html).toContain('<meta name="fellow-ops-csrf" content="csrf&quot;bad">')
  expect(html).toContain('<script nonce="abc123">')
})

const hasDb = Boolean(process.env.DATABASE_URL)

;(hasDb ? test : test.skip)('collectOpsSnapshot aggregates tenant-scoped ai.run tokens from fellow_audit_log under RLS', async () => {
  process.env.FELLOW_SECRET = SECRET
  resetEnv()
  const slug = `ops-ai-${crypto.randomUUID().slice(0, 8)}`
  const tenant = await createTenant({ slug, name: 'Ops AI Test' })
  await audit('ai.run', {
    tenantId: tenant.id,
    actor: 'ops-admin',
    data: { provider: 'mock', model: 'm', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cost: 0.002 } },
  })
  const snapshot = await collectOpsSnapshot({ subject: 'ops-admin', tenantId: tenant.id, permissions: ['fellow.ops.view'] }, 24)
  expect(snapshot.aiRuns).not.toBeNull()
  expect(snapshot.aiRuns!.count).toBeGreaterThanOrEqual(1)
  expect(snapshot.aiRuns!.tokens).toBeGreaterThanOrEqual(150)
})
