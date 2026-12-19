import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  bootApp,
  closeDb,
  configureCache,
  defineRoute,
  endSession,
  executeRoute,
  filterOpenApiDocument,
  getPool,
  memoryStore,
  OPENAPI_PATH,
  openApiHandler,
  registerApp,
  resetApp,
  resetEnv,
  resolveSecurityHeaders,
  serializeCookie,
  setOpenApiDocument,
  signToken,
  startSession,
} from '../src'
import { loadProject, migrate } from '../src/project'
import { createTestApp } from '../src/testing'

const originalSecret = process.env.FELLOW_SECRET
const hasDb = Boolean(process.env.DATABASE_URL)

beforeEach(() => {
  process.env.FELLOW_SECRET = 'test-secret-for-openapi-and-embed-32-chars!'
  resetEnv()
  resetApp()
  configureCache(memoryStore())
  setOpenApiDocument(null)
})

afterEach(() => {
  resetApp()
  setOpenApiDocument(null)
  if (originalSecret === undefined) delete process.env.FELLOW_SECRET
  else process.env.FELLOW_SECRET = originalSecret
  resetEnv()
})

describe('OpenAPI production endpoint (/__fellow/openapi.json)', () => {
  const sampleDoc = {
    openapi: '3.2.1',
    info: { title: 'demo', version: '1.0.0' },
    tags: [{ name: 'demo', summary: 'Demo', kind: 'nav' }],
    paths: { '/api/demo/ping': { get: { operationId: 'demo.ping.show' } } },
  }

  test('is disabled by default (404) and enforces authenticated, permission, and public access modes', async () => {
    setOpenApiDocument(sampleDoc)

    // Disabled by default.
    const disabled = await openApiHandler(new Request('http://test/__fellow/openapi.json'))
    expect(disabled.status).toBe(404)
    expect(((await disabled.json()) as { error: { code: string } }).error.code).toBe('openapi.disabled')

    // Enabled with `openapi: true` defaults to `authenticated`.
    registerApp({ openapi: true })
    expect((await openApiHandler(new Request('http://test/__fellow/openapi.json'))).status).toBe(401)
    const token = await signToken({ subject: 'ana', tenantId: null, permissions: [] })
    const authed = await openApiHandler(new Request('http://test/__fellow/openapi.json', { headers: { authorization: `Bearer ${token}` } }))
    expect(authed.status).toBe(200)
    expect(authed.headers.get('cache-control')).toBe('private, no-store')
    expect(authed.headers.get('x-robots-tag')).toBe('noindex')
    expect(await authed.json()).toEqual(sampleDoc)

    // Permission-gated access.
    resetApp()
    registerApp({ openapi: { access: { permission: 'docs.openapi.read' } } })
    expect((await openApiHandler(new Request('http://test/__fellow/openapi.json', { headers: { authorization: `Bearer ${token}` } }))).status).toBe(403)
    const permittedToken = await signToken({ subject: 'ana', tenantId: null, permissions: ['docs.openapi.read'] })
    expect((await openApiHandler(new Request('http://test/__fellow/openapi.json', { headers: { authorization: `Bearer ${permittedToken}` } }))).status).toBe(200)

    // Public with title/version/servers overrides (without mutating stored doc).
    resetApp()
    registerApp({
      openapi: {
        access: 'public',
        title: 'Public API',
        version: '2.0.0',
        servers: [{ url: 'https://api.example.com', description: 'Production' }],
      },
    })
    const pub = await openApiHandler(new Request('http://test/__fellow/openapi.json'))
    expect(pub.status).toBe(200)
    expect(pub.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await pub.json()).toEqual({
      ...sampleDoc,
      info: { title: 'Public API', version: '2.0.0' },
      servers: [{ url: 'https://api.example.com', description: 'Production' }],
    })
    expect((sampleDoc.info as { title: string }).title).toBe('demo')

    // Explicitly disabled object.
    resetApp()
    registerApp({ openapi: { enabled: false } })
    expect((await openApiHandler(new Request('http://test/__fellow/openapi.json'))).status).toBe(404)
  })

  test('filterOpenApiDocument and openapi.include/exclude prune paths and unreferenced schemas', async () => {
    const richDoc = {
      openapi: '3.2.1',
      info: { title: 'demo', version: '1.0.0' },
      paths: {
        '/api/open/items': {
          get: { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenItem' } } } } } },
        },
        '/api/open/internal': {
          get: { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Secret' } } } } } },
        },
        '/api/admin/users': {
          get: { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/AdminUser' } } } } } },
        },
      },
      components: {
        schemas: {
          OpenItem: { type: 'object', properties: { nested: { $ref: '#/components/schemas/Nested' } } },
          Nested: { type: 'object', properties: { id: { type: 'string' } } },
          Secret: { type: 'object' },
          AdminUser: { type: 'object' },
        },
      },
    }
    const filtered = filterOpenApiDocument(richDoc, { include: ['/api/open/**'], exclude: ['/api/open/internal'] })
    expect(Object.keys(filtered.paths as Record<string, unknown>)).toEqual(['/api/open/items'])
    expect(Object.keys((filtered.components as { schemas: Record<string, unknown> }).schemas).sort()).toEqual(['Nested', 'OpenItem'])

    setOpenApiDocument(richDoc)
    resetApp()
    registerApp({ openapi: { access: 'public', include: ['/api/open/**'], exclude: ['/api/open/internal'] } })
    const res = await openApiHandler(new Request('http://test/__fellow/openapi.json'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(filtered)
  })

  test('createTestApp wires the generated OpenAPI 3.2.1 document to GET /__fellow/openapi.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fellow-openapi-app-'))
    mkdirSync(join(dir, 'modules/ping/routes'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ping-app', version: '1.2.3', type: 'module' }))
    writeFileSync(
      join(dir, 'modules/ping/module.ts'),
      `import { defineModule } from '${join(import.meta.dir, '../src/index.ts')}'\nexport default defineModule({ id: 'ping', name: 'Ping', description: 'Health check', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`,
    )
    writeFileSync(join(dir, 'modules/ping/public.ts'), 'export {}\n')
    writeFileSync(
      join(dir, 'modules/ping/routes/ping.get.ts'),
      `import { defineRoute, z } from '${join(import.meta.dir, '../src/index.ts')}'\nexport default defineRoute({ id: 'ping.check.get', method: 'GET', path: '/api/ping', output: z.object({ ok: z.boolean() }), access: 'public', tenant: 'none', handler: () => ({ ok: true }) })\n`,
    )
    const app = await createTestApp({ root: dir })
    try {
      expect((await app.request('GET', OPENAPI_PATH)).status).toBe(404)
      registerApp({ openapi: { access: 'public' } })
      const res = await app.request('GET', OPENAPI_PATH)
      expect(res.status).toBe(200)
      expect(res.body.openapi).toBe('3.2.1')
      expect(res.body.info).toEqual({ title: 'ping-app', version: '1.2.3' })
      expect(res.body.tags).toEqual([{ name: 'ping', summary: 'Ping', description: 'Health check', kind: 'nav' }])
      expect(res.body.paths['/api/ping']).toBeDefined()
    } finally {
      await app.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('security.frameAncestors, security.headers and session cookie options', () => {
  const ping = defineRoute({
    id: 'demo.ping.show',
    method: 'GET',
    path: '/api/demo/ping',
    output: z.object({ ok: z.boolean() }),
    access: 'public',
    tenant: 'none',
    handler: () => ({ ok: true }),
  })

  test('default headers keep x-frame-options: SAMEORIGIN; frameAncestors emits CSP and drops XFO for cross-origin lists', async () => {
    const def = await executeRoute(ping.contract, new Request('http://test/api/demo/ping'))
    expect(def.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(def.headers.get('content-security-policy')).toBeNull()

    await bootApp({ security: { frameAncestors: 'none' } })
    const none = await executeRoute(ping.contract, new Request('http://test/api/demo/ping'))
    expect(none.headers.get('x-frame-options')).toBe('DENY')
    expect(none.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")

    resetApp()
    await bootApp({ security: { frameAncestors: 'self' } })
    const self = await executeRoute(ping.contract, new Request('http://test/api/demo/ping'))
    expect(self.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(self.headers.get('content-security-policy')).toBe("frame-ancestors 'self'")

    resetApp()
    await bootApp({
      security: {
        frameAncestors: ["'self'", 'https://webmail.example.com'],
        headers: { 'content-security-policy': "default-src 'self'", 'referrer-policy': 'no-referrer' },
      },
    })
    const embed = await executeRoute(ping.contract, new Request('http://test/api/demo/ping'))
    expect(embed.headers.get('x-frame-options')).toBeNull()
    expect(embed.headers.get('content-security-policy')).toBe("default-src 'self'; frame-ancestors 'self' https://webmail.example.com")
    expect(embed.headers.get('referrer-policy')).toBe('no-referrer')

    // Rejects header injection and empty ancestor arrays at boot.
    expect(() => resolveSecurityHeaders({ frameAncestors: [] })).toThrow('must not be empty')
    expect(() => resolveSecurityHeaders({ frameAncestors: ['https://ok.example.com; evil'] })).toThrow('invalid CSP source')
    expect(() => resolveSecurityHeaders({ headers: { 'x-test': 'bad\r\nvalue' } })).toThrow('invalid header value')
    await expect(bootApp({ session: { sameSite: 'Invalid' as never } })).rejects.toThrow('session.sameSite')
    await expect(bootApp({ session: { ttlSeconds: 0 } })).rejects.toThrow('session.ttlSeconds')
  })

  test('serializeCookie emits Partitioned when enabled', () => {
    expect(serializeCookie('fellow_session', 'abc', { maxAge: 60, secure: true, sameSite: 'None', partitioned: true })).toBe(
      'fellow_session=abc; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=None; Partitioned',
    )
  })

  describe.skipIf(!hasDb)('session cookie defaults in PostgreSQL', () => {
    afterAll(async () => {
      await getPool()`delete from fellow_sessions where subject = 'fwtest-embed-user'`.catch(() => {})
      await closeDb()
    })

    test('startSession and endSession honour defineApp({ session: { sameSite: "None", partitioned: true } }) and enforce Secure', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'fellow-embed-mig-'))
      mkdirSync(join(dir, 'modules'), { recursive: true })
      try {
        await migrate(await loadProject(dir))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
      await bootApp({
        session: { sameSite: 'None', partitioned: true, ttlSeconds: 3600 },
        security: { frameAncestors: ["'self'", 'https://portal.example.com'] },
      })

      const login = defineRoute({
        id: 'embed.login.create',
        method: 'POST',
        path: '/api/embed/login',
        output: z.object({ csrf: z.string() }),
        access: 'public',
        tenant: 'none',
        handler: async () => startSession({ subject: 'fwtest-embed-user', tenantId: null }),
      })
      const logout = defineRoute({
        id: 'embed.logout.delete',
        method: 'POST',
        path: '/api/embed/logout',
        output: z.object({ ok: z.boolean() }),
        access: 'authenticated',
        tenant: 'none',
        handler: async () => {
          await endSession()
          return { ok: true }
        },
      })

      const loggedIn = await executeRoute(login.contract, new Request('http://test/api/embed/login', { method: 'POST' }))
      expect(loggedIn.status).toBe(200)
      expect(loggedIn.headers.get('x-frame-options')).toBeNull()
      expect(loggedIn.headers.get('content-security-policy')).toBe("frame-ancestors 'self' https://portal.example.com")
      const setCookie = loggedIn.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('Secure')
      expect(setCookie).toContain('SameSite=None')
      expect(setCookie).toContain('Partitioned')
      expect(setCookie).toContain('Max-Age=3600')

      const cookiePair = setCookie.split(';')[0]!
      const { csrf } = (await loggedIn.json()) as { csrf: string }
      const loggedOut = await executeRoute(
        logout.contract,
        new Request('http://test/api/embed/logout', { method: 'POST', headers: { cookie: cookiePair, 'x-csrf-token': csrf } }),
      )
      expect(loggedOut.status).toBe(200)
      const clearCookie = loggedOut.headers.get('set-cookie') ?? ''
      expect(clearCookie).toContain('Max-Age=0')
      expect(clearCookie).toContain('Secure')
      expect(clearCookie).toContain('SameSite=None')
      expect(clearCookie).toContain('Partitioned')
    })
  })
})
