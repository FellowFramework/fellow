import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { z } from 'zod'
import {
  bootApp,
  configureCache,
  defineChannel,
  defineMiddleware,
  defineRoute,
  errors,
  eventStreamHandler,
  executeRoute,
  jwksBearer,
  knowledgeHandler,
  memoryStore,
  openApiHandler,
  opsDashboardHandler,
  rateLimit,
  registerApp,
  resetApp,
  resetChannels,
  resetEnv,
  setKnowledge,
  setOpenApiDocument,
  signToken,
  userinfoBearer,
  type CacheStore,
} from '../src'
import { createTestApp } from '../src/testing'

const original = { secret: process.env.FELLOW_SECRET, previous: process.env.FELLOW_SECRET_PREVIOUS }
const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'

const docsModule = {
  id: 'docs',
  version: '1.0.0',
  fellow: '^1.0.0-alpha.0',
  permissions: {
    'docs.doc.read': 'Read documents',
    'docs.doc.write': 'Write documents',
    'fellow.ops.view': 'View operations dashboard',
  },
  roles: {
    'docs.editor': { description: 'Edits documents', permissions: ['docs.doc.*'] },
    'docs.reader': { description: 'Reads documents', permissions: ['docs.doc.read'] },
    'docs.ops': { description: 'Operations', permissions: ['fellow.ops.view'] },
  },
}

const createDoc = defineRoute({
  id: 'docs.doc.create',
  method: 'POST',
  path: '/api/docs',
  input: { body: z.object({ title: z.string().min(1) }) },
  output: z.object({
    title: z.string(),
    subject: z.string(),
    tenantId: z.string(),
    via: z.string().optional(),
    name: z.string().optional(),
    permissions: z.array(z.string()),
  }),
  access: { permission: 'docs.doc.write' },
  tenant: 'required',
  handler: ({ input, identity }) => ({
    title: input.body.title,
    subject: identity!.subject,
    tenantId: identity!.tenantId!,
    via: identity!.via,
    name: identity!.name,
    permissions: identity!.permissions,
  }),
})

const postDoc = (headers: Record<string, string> = {}) =>
  executeRoute(
    createDoc.contract,
    new Request('http://x/api/docs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ title: 'Minutes' }),
    }),
  )

beforeEach(() => {
  process.env.FELLOW_SECRET = 'bearer-test-secret-with-at-least-32-chars!'
  delete process.env.FELLOW_SECRET_PREVIOUS
  resetEnv()
  resetApp()
  resetChannels()
  configureCache(memoryStore())
  registerApp({ modules: [docsModule], auditDenials: false })
})

afterEach(() => {
  resetApp()
  resetChannels()
})

afterAll(() => {
  process.env.FELLOW_SECRET = original.secret
  if (original.previous === undefined) delete process.env.FELLOW_SECRET_PREVIOUS
  else process.env.FELLOW_SECRET_PREVIOUS = original.previous
  resetEnv()
})

describe('defineApp({ bearer }) and resolveAuth', () => {
  test('authenticates external bearer tokens, expands roles, binds tenant, exempts CSRF and coexists with Fellow HS256 tokens', async () => {
    registerApp({
      bearer: (token) => {
        if (token === 'ext-editor') return { subject: 'usr-ext', tenantId: tenantA, roles: ['docs.editor'], name: 'Ana' }
        if (token === 'ext-reader') return { subject: 'usr-read', tenantId: tenantA, roles: ['docs.reader'] }
        if (token === 'ext-no-tenant') return { subject: 'usr-global', tenantId: null, roles: ['docs.editor'] }
        return null
      },
    })

    // External token succeeds on POST without CSRF header, with role expansion and display name.
    const ok = await postDoc({ authorization: 'Bearer ext-editor' })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({
      title: 'Minutes',
      subject: 'usr-ext',
      tenantId: tenantA,
      via: 'token',
      name: 'Ana',
      permissions: ['docs.doc.*'],
    })

    // Missing permission -> 403; missing tenant -> 403; unknown token -> 401.
    expect((await postDoc({ authorization: 'Bearer ext-reader' })).status).toBe(403)
    expect((await postDoc({ authorization: 'Bearer ext-no-tenant' })).status).toBe(403)
    expect((await postDoc({ authorization: 'Bearer unknown' })).status).toBe(401)

    // Fellow HS256 tokens keep working alongside external authenticators (including secret rotation).
    const fellowJwt = await signToken({ subject: 'usr-fellow', tenantId: tenantB, roles: ['docs.editor'] })
    const fellowRes = await postDoc({ authorization: `Bearer ${fellowJwt}` })
    expect(fellowRes.status).toBe(200)
    expect((await fellowRes.json()).subject).toBe('usr-fellow')

    process.env.FELLOW_SECRET_PREVIOUS = process.env.FELLOW_SECRET
    process.env.FELLOW_SECRET = 'rotated-secret-with-at-least-32-characters!'
    resetEnv()
    expect((await postDoc({ authorization: `Bearer ${fellowJwt}` })).status).toBe(200)
  })

  test('chains multiple authenticators, propagates FellowError immediately, and fails closed on invalid headers or identities', async () => {
    const called: string[] = []
    registerApp({
      bearer: [
        (token) => {
          called.push('first')
          if (token === 'unverified') throw errors.forbidden('accounts.email_unverified', 'Confirm your email.')
          if (token === 'boom') throw new Error('database unreachable')
          if (token === 'bad-id') return { subject: '   ', tenantId: tenantA }
          return token === 'from-first' ? { subject: 'a', tenantId: tenantA, roles: ['docs.editor'] } : null
        },
        (token) => {
          called.push('second')
          return token === 'from-second' ? { subject: 'b', tenantId: tenantB, roles: ['docs.editor'] } : null
        },
      ],
    })

    const second = await postDoc({ authorization: 'Bearer from-second' })
    expect(second.status).toBe(200)
    expect((await second.json()).subject).toBe('b')
    expect(called).toEqual(['first', 'second'])

    // FellowError stops the chain and surfaces its exact status/code.
    called.length = 0
    const forbidden = await postDoc({ authorization: 'Bearer unverified' })
    expect(forbidden.status).toBe(403)
    expect((await forbidden.json()).error.code).toBe('accounts.email_unverified')
    expect(called).toEqual(['first'])

    // Unexpected errors are 500 internal.error (not masked as 401).
    const origError = console.error
    console.error = () => {}
    try {
      const crashed = await postDoc({ authorization: 'Bearer boom' })
      expect(crashed.status).toBe(500)
      expect((await crashed.json()).error.code).toBe('internal.error')

      const badId = await postDoc({ authorization: 'Bearer bad-id' })
      expect(badId.status).toBe(500)
      expect((await badId.json()).error.code).toBe('auth.invalid_identity')
    } finally {
      console.error = origError
    }

    // Malformed Authorization headers fail with 401 and never fall back to a session cookie.
    expect((await postDoc({ authorization: 'Basic dXNlcjpwYXNz', cookie: 'fellow_session=fake' })).status).toBe(401)
    expect((await postDoc({ authorization: 'Bearer from-first extra' })).status).toBe(401)
    expect((await postDoc({ authorization: 'Bearer invalid', cookie: 'fellow_session=fake' })).status).toBe(401)

    // bootApp rejects non-function bearer configuration.
    await expect(bootApp({ bearer: 'invalid' as never })).rejects.toThrow(/bearer in app\.ts/)
  })

  test('external bearer authenticators work with knowledge, ops dashboard and SSE channels, while signature: external still bypasses auth', async () => {
    registerApp({
      knowledge: { access: { permission: 'docs.doc.read' } },
      opsDashboard: true,
      bearer: (token) => {
        if (token === 'tok-reader') return { subject: 'reader', tenantId: tenantA, roles: ['docs.reader'] }
        if (token === 'tok-ops') return { subject: 'ops', tenantId: tenantA, roles: ['docs.ops'] }
        return null
      },
    })
    setKnowledge({ title: 'Docs', docs: '## Guide\nHello', contracts: '' })
    defineChannel({ name: 'docs.updates', permission: 'docs.doc.read' })

    const knowledge = await knowledgeHandler(new Request('http://x/__fellow/knowledge.txt', { headers: { authorization: 'Bearer tok-reader' } }))
    expect(knowledge.status).toBe(200)
    expect(await knowledge.text()).toContain('Hello')

    const ops = await opsDashboardHandler(new Request('http://x/__fellow/ops.json', { headers: { authorization: 'Bearer tok-ops' } }), 'json')
    expect(ops.status).toBe(200)
    expect((await ops.json()).viewer).toEqual({ subject: 'ops', tenantId: tenantA })

    const sse = await eventStreamHandler(new Request('http://x/__fellow/events?channel=docs.updates', { headers: { authorization: 'Bearer tok-reader' } }))
    expect(sse.status).toBe(200)
    await sse.body?.cancel()

    const webhook = defineRoute({
      id: 'docs.hook.receive',
      method: 'POST',
      path: '/api/docs/hook',
      signature: 'external',
      access: 'public',
      tenant: 'none',
      output: z.object({ auth: z.string(), raw: z.string() }),
      handler: ({ request, rawBody }) => ({ auth: request.headers.get('authorization') ?? '', raw: rawBody ?? '' }),
    })
    const hookRes = await executeRoute(
      webhook.contract,
      new Request('http://x/api/docs/hook', { method: 'POST', headers: { authorization: 'Bearer anything-raw' }, body: '{"ok":1}' }),
    )
    expect(hookRes.status).toBe(200)
    expect(await hookRes.json()).toEqual({ auth: 'Bearer anything-raw', raw: '{"ok":1}' })
  })
})

describe('jwksBearer', () => {
  test('verifies RS256/ES256 tokens via OIDC discovery, caches JWKS, recovers from outages and enforces issuer, audience and algorithm rules', async () => {
    const rsa = await generateKeyPair('RS256')
    const ec = await generateKeyPair('ES256')
    const rsaJwk = { ...(await exportJWK(rsa.publicKey)), kid: 'rsa-1', alg: 'RS256', use: 'sig' }
    const ecJwk = { ...(await exportJWK(ec.publicKey)), kid: 'ec-1', alg: 'ES256', use: 'sig' }
    const rogue = await generateKeyPair('RS256')

    let discoveryHits = 0
    let jwksHits = 0
    let discoveryDown = true
    let issuer = ''

    const idp = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === '/.well-known/openid-configuration') {
          discoveryHits++
          if (discoveryDown) return new Response('unavailable', { status: 503 })
          return Response.json({ issuer, jwks_uri: `${issuer}/jwks` })
        }
        if (pathname === '/jwks') {
          jwksHits++
          return Response.json({ keys: [rsaJwk, ecJwk] })
        }
        return new Response('not found', { status: 404 })
      },
    })
    issuer = `http://127.0.0.1:${idp.port}`

    try {
      const sign = async (
        claims: Record<string, unknown>,
        opts: { key?: CryptoKey; alg?: string; kid?: string; typ?: string; iss?: string; aud?: string; exp?: string | number } = {},
      ) =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'rsa-1', ...(opts.typ && { typ: opts.typ }) })
          .setIssuer(opts.iss ?? issuer)
          .setAudience(opts.aud ?? 'docs-api')
          .setIssuedAt()
          .setExpirationTime(opts.exp ?? '5m')
          .sign(opts.key ?? rsa.privateKey)

      registerApp({
        bearer: jwksBearer({
          issuer,
          audience: 'docs-api',
          allowInsecureRequests: true,
          resolve(claims) {
            if (claims.email_verified === false) throw errors.forbidden('accounts.email_unverified', 'Email not verified.')
            return { subject: claims.sub, tenantId: tenantA, roles: ['docs.editor'], name: claims.name }
          },
        }),
      })

      const validRsa = await sign({ sub: 'usr-1', name: 'Ana', email_verified: true })

      // Transient discovery failure surfaces 503 and clears the failed promise so the next call recovers.
      const origError = console.error
      console.error = () => {}
      try {
        const outage = await postDoc({ authorization: `Bearer ${validRsa}` })
        expect(outage.status).toBe(503)
        expect((await outage.json()).error.code).toBe('auth.idp_unavailable')
      } finally {
        console.error = origError
      }

      discoveryDown = false
      const res1 = await postDoc({ authorization: `Bearer ${validRsa}` })
      expect(res1.status).toBe(200)
      expect(await res1.json()).toMatchObject({ subject: 'usr-1', tenantId: tenantA, name: 'Ana' })

      // ES256 token works against the same cached JWKS (no extra discovery or JWKS fetch).
      const validEc = await sign({ sub: 'usr-2', name: 'Bia' }, { key: ec.privateKey, alg: 'ES256', kid: 'ec-1' })
      const res2 = await postDoc({ authorization: `Bearer ${validEc}` })
      expect(res2.status).toBe(200)
      expect((await res2.json()).subject).toBe('usr-2')
      expect(discoveryHits).toBe(2) // 1 failed + 1 succeeded, cached thereafter
      expect(jwksHits).toBe(1)

      // Domain FellowError thrown inside resolve() propagates as 403.
      const unverified = await sign({ sub: 'usr-3', email_verified: false })
      const res403 = await postDoc({ authorization: `Bearer ${unverified}` })
      expect(res403.status).toBe(403)
      expect((await res403.json()).error.code).toBe('accounts.email_unverified')

      // Token rejections return 401; opaque tokens, wrong issuer and HS256 do not hit JWKS.
      const hitsBefore = jwksHits
      expect((await postDoc({ authorization: 'Bearer opaque-not-a-jwt' })).status).toBe(401)
      expect((await postDoc({ authorization: `Bearer ${await sign({ sub: 'x' }, { iss: 'https://other.example' })}` })).status).toBe(401)
      const hs = await new SignJWT({ sub: 'x' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(issuer)
        .setAudience('docs-api')
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode('some-other-secret-that-is-32-chars-long!'))
      expect((await postDoc({ authorization: `Bearer ${hs}` })).status).toBe(401)
      expect(jwksHits).toBe(hitsBefore)

      // Expired, wrong audience, wrong signature key, unknown kid -> 401.
      expect((await postDoc({ authorization: `Bearer ${await sign({ sub: 'x' }, { exp: Math.floor(Date.now() / 1000) - 60 })}` })).status).toBe(401)
      expect((await postDoc({ authorization: `Bearer ${await sign({ sub: 'x' }, { aud: 'other-service' })}` })).status).toBe(401)
      expect((await postDoc({ authorization: `Bearer ${await sign({ sub: 'x' }, { key: rogue.privateKey, kid: 'rsa-1' })}` })).status).toBe(401)
      expect((await postDoc({ authorization: `Bearer ${await sign({ sub: 'x' }, { kid: 'missing-kid' })}` })).status).toBe(401)

      // Explicit jwksUri supports multiple issuers and typ validation.
      registerApp({
        bearer: jwksBearer({
          issuer: [issuer, 'https://second.example'],
          audience: 'docs-api',
          jwksUri: `${issuer}/jwks`,
          typ: 'at+jwt',
          allowInsecureRequests: true,
          resolve: (claims) => ({ subject: claims.sub, tenantId: tenantB, roles: ['docs.editor'] }),
        }),
      })
      expect((await postDoc({ authorization: `Bearer ${validRsa}` })).status).toBe(401) // missing typ: at+jwt
      const typed = await sign({ sub: 'usr-typed' }, { typ: 'at+jwt' })
      expect((await postDoc({ authorization: `Bearer ${typed}` })).status).toBe(200)
    } finally {
      idp.stop(true)
    }
  })

  test('validates jwksBearer configuration eagerly', () => {
    expect(() => jwksBearer({ issuer: 'http://example.test', audience: 'api', resolve: () => null })).toThrow(/https:\/\//)
    expect(() => jwksBearer({ issuer: ['https://a.test', 'https://b.test'], audience: 'api', resolve: () => null })).toThrow(/jwksUri/)
    expect(() => jwksBearer({ issuer: 'https://a.test', audience: 'api', algorithms: ['HS256'], resolve: () => null })).toThrow(/asymmetric/)
    expect(() => jwksBearer({ issuer: 'https://a.test', audience: '', resolve: () => null })).toThrow(/audience/)
  })
})

describe('userinfoBearer', () => {
  test('discovers same-origin userinfo_endpoint, caches claims by SHA-256 (never raw token), and handles 401, 403 and 503', async () => {
    let discoveryHits = 0
    let userinfoHits = 0
    let issuer = ''
    let crossOrigin = false

    const idp = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === '/.well-known/openid-configuration') {
          discoveryHits++
          return Response.json({
            issuer,
            userinfo_endpoint: crossOrigin ? 'https://evil.example/userinfo' : `${issuer}/userinfo`,
          })
        }
        if (pathname === '/userinfo') {
          userinfoHits++
          const auth = request.headers.get('authorization')
          if (auth === 'Bearer opaque-ok') return Response.json({ sub: 'u-1', email: 'ana@example.test', email_verified: true, name: 'Ana' })
          if (auth === 'Bearer opaque-unverified') return Response.json({ sub: 'u-2', email: 'b@example.test', email_verified: false })
          if (auth === 'Bearer opaque-outage') return new Response('error', { status: 500 })
          return new Response('unauthorized', { status: 401 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    issuer = `http://127.0.0.1:${idp.port}`

    const base = memoryStore()
    const writtenKeys: string[] = []
    const spyStore: CacheStore = {
      ...base,
      set(key, value, ttl) {
        writtenKeys.push(key)
        return base.set(key, value, ttl)
      },
    }
    configureCache(spyStore)

    try {
      registerApp({
        bearer: userinfoBearer({
          issuer,
          allowInsecureRequests: true,
          cacheTtlSeconds: 60,
          resolve(claims) {
            if (claims.email_verified !== true) throw errors.forbidden('accounts.email_unverified', 'Confirm your email.')
            return { subject: claims.sub, tenantId: tenantA, roles: ['docs.editor'], name: claims.name }
          },
        }),
      })

      const first = await postDoc({ authorization: 'Bearer opaque-ok' })
      expect(first.status).toBe(200)
      expect(await first.json()).toMatchObject({ subject: 'u-1', tenantId: tenantA, name: 'Ana' })

      // Second call uses SHA-256 cache entry without hitting the IdP again, and raw token never appears in cache keys.
      const second = await postDoc({ authorization: 'Bearer opaque-ok' })
      expect(second.status).toBe(200)
      expect(discoveryHits).toBe(1)
      expect(userinfoHits).toBe(1)
      expect(writtenKeys).toHaveLength(1)
      expect(writtenKeys[0]).toStartWith('fellow:g:userinfo:')
      expect(writtenKeys[0]).not.toContain('opaque-ok')

      // Domain 403 propagates; invalid token returns 401; provider 500 returns 503.
      const unverified = await postDoc({ authorization: 'Bearer opaque-unverified' })
      expect(unverified.status).toBe(403)
      expect((await unverified.json()).error.code).toBe('accounts.email_unverified')

      expect((await postDoc({ authorization: 'Bearer opaque-bad' })).status).toBe(401)

      const origError = console.error
      console.error = () => {}
      try {
        const outage = await postDoc({ authorization: 'Bearer opaque-outage' })
        expect(outage.status).toBe(503)
        expect((await outage.json()).error.code).toBe('auth.idp_unavailable')

        // Cross-origin userinfo_endpoint in discovery is rejected with 503.
        crossOrigin = true
        registerApp({
          bearer: userinfoBearer({
            issuer,
            allowInsecureRequests: true,
            cacheTtlSeconds: 0,
            resolve: (claims) => ({ subject: claims.sub, tenantId: tenantA, roles: ['docs.editor'] }),
          }),
        })
        const rejected = await postDoc({ authorization: 'Bearer opaque-ok' })
        expect(rejected.status).toBe(503)
        expect((await rejected.json()).error.code).toBe('auth.idp_unavailable')
      } finally {
        console.error = origError
      }

      // HTTPS required by default.
      expect(() => userinfoBearer({ issuer: 'http://example.test', resolve: () => null })).toThrow(/https:\/\//)
    } finally {
      idp.stop(true)
    }
  })
})

describe('createTestApp with app.ts bearer', () => {
  const dir = join(import.meta.dir, `.tmp-bearer-app-${process.pid}`)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('app.call() and app.request() run resolveAuth when Authorization header is passed without explicit identity', async () => {
    mkdirSync(join(dir, 'modules/ext/routes'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'bearer-app', type: 'module' }))
    writeFileSync(
      join(dir, 'app.ts'),
      `import { defineApp } from '@fellowframework/core'
export default defineApp({
  bearer: (token) => (token === 'valid-ext' ? { subject: 'ext-user', tenantId: '${tenantA}', roles: ['ext.member'], name: 'Carla' } : null),
})
`,
    )
    writeFileSync(
      join(dir, 'modules/ext/module.ts'),
      `import { defineModule } from '@fellowframework/core'
export default defineModule({
  id: 'ext',
  name: 'External',
  version: '0.1.0',
  fellow: '>=1.0.0-alpha.0',
  permissions: { 'ext.item.create': 'Create items' },
  roles: { 'ext.member': { description: 'Member', permissions: ['ext.item.create'] } },
})
`,
    )
    writeFileSync(join(dir, 'modules/ext/public.ts'), 'export {}\n')
    writeFileSync(
      join(dir, 'modules/ext/routes/item.create.ts'),
      `import { defineRoute, z } from '@fellowframework/core'
export default defineRoute({
  id: 'ext.item.create',
  method: 'POST',
  path: '/api/ext/items',
  input: { body: z.object({ label: z.string() }) },
  output: z.object({ label: z.string(), subject: z.string(), tenantId: z.string(), name: z.string().optional() }),
  access: { permission: 'ext.item.create' },
  tenant: 'required',
  handler: ({ input, identity }) => ({ label: input.body.label, subject: identity!.subject, tenantId: identity!.tenantId!, name: identity!.name }),
})
`,
    )

    const app = await createTestApp({ root: dir })
    try {
      const viaCall = await app.call('ext.item.create', {
        headers: { authorization: 'Bearer valid-ext' },
        body: { label: 'one' },
      })
      expect(viaCall.status).toBe(200)
      expect(viaCall.body).toEqual({ label: 'one', subject: 'ext-user', tenantId: tenantA, name: 'Carla' })

      // Explicit identity: null overrides Authorization header.
      const forcedAnon = await app.call('ext.item.create', {
        identity: null,
        headers: { authorization: 'Bearer valid-ext' },
        body: { label: 'two' },
      })
      expect(forcedAnon.status).toBe(401)

      const viaRequest = await app.request('POST', '/api/ext/items', {
        headers: { 'content-type': 'application/json', authorization: 'Bearer valid-ext' },
        body: JSON.stringify({ label: 'three' }),
      })
      expect(viaRequest.status).toBe(200)
      expect(viaRequest.body).toEqual({ label: 'three', subject: 'ext-user', tenantId: tenantA, name: 'Carla' })

      expect((await app.call('ext.item.create', { headers: { authorization: 'Bearer wrong' }, body: { label: 'x' } })).status).toBe(401)
    } finally {
      await app.close()
    }
  })
})

describe('pre-auth IP rate limiting and userinfoBearer abuse protection', () => {
  test('rateLimit({ by: "ip" }) runs before resolveAuth so invalid-token floods never reach the IdP', async () => {
    let userinfoHits = 0
    const idp = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({ issuer: url.origin, userinfo_endpoint: `${url.origin}/userinfo` })
        }
        if (url.pathname === '/userinfo') {
          userinfoHits++
          return new Response('unauthorized', { status: 401 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    try {
      const issuer = `http://127.0.0.1:${idp.port}`
      registerApp({
        bearer: userinfoBearer({
          issuer,
          allowInsecureRequests: true,
          negativeCacheTtlSeconds: 0,
          failureLimit: false,
          resolve: (claims) => ({ subject: claims.sub, tenantId: tenantA, roles: ['demo.user'] }),
        }),
      })
      const limitedRoute = defineRoute({
        id: 'demo.preauth.get',
        method: 'GET',
        path: '/api/demo/preauth',
        output: z.object({ ok: z.boolean() }),
        access: 'authenticated',
        tenant: 'required',
        middleware: [rateLimit({ limit: 2, window: 60, by: 'ip' })],
        handler: () => ({ ok: true }),
      })

      // First 2 requests from the same IP hit the IdP and get 401.
      expect((await executeRoute(limitedRoute.contract, new Request('http://test/api/demo/preauth', { headers: { authorization: 'Bearer fake-1' } }), { ip: '198.51.100.10' })).status).toBe(401)
      expect((await executeRoute(limitedRoute.contract, new Request('http://test/api/demo/preauth', { headers: { authorization: 'Bearer fake-2' } }), { ip: '198.51.100.10' })).status).toBe(401)
      expect(userinfoHits).toBe(2)

      // 3rd request from the same IP is stopped BEFORE resolveAuth -> 429 and ZERO new IdP calls.
      const blocked = await executeRoute(limitedRoute.contract, new Request('http://test/api/demo/preauth', { headers: { authorization: 'Bearer fake-3' } }), { ip: '198.51.100.10' })
      expect(blocked.status).toBe(429)
      expect(blocked.headers.get('retry-after')).toBeTruthy()
      expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe('rate_limit.exceeded')
      expect(userinfoHits).toBe(2)

      // A different IP still has its own budget.
      expect((await executeRoute(limitedRoute.contract, new Request('http://test/api/demo/preauth', { headers: { authorization: 'Bearer fake-4' } }), { ip: '198.51.100.11' })).status).toBe(401)
      expect(userinfoHits).toBe(3)
    } finally {
      idp.stop(true)
    }
  })

  test('defineMiddleware supports explicit before-auth and after-auth phases in order', async () => {
    const order: string[] = []
    registerApp({
      bearer: async (token) => {
        order.push('auth')
        return token === 'good' ? { subject: 'u1', tenantId: tenantA } : null
      },
      middleware: [
        defineMiddleware('after-global', async (ctx, next) => {
          order.push(`after:${ctx.identity?.subject ?? 'none'}`)
          return next()
        }),
        defineMiddleware(
          'before-global',
          async (ctx, next) => {
            order.push(`before:${ctx.identity?.subject ?? 'none'}`)
            return next()
          },
          { phase: 'before-auth' },
        ),
      ],
    })
    const route = defineRoute({
      id: 'demo.phases.get',
      method: 'GET',
      path: '/api/demo/phases',
      output: z.object({ ok: z.boolean() }),
      access: 'authenticated',
      tenant: 'required',
      handler: () => {
        order.push('handler')
        return { ok: true }
      },
    })
    const res = await executeRoute(route.contract, new Request('http://test/api/demo/phases', { headers: { authorization: 'Bearer good' } }))
    expect(res.status).toBe(200)
    expect(order).toEqual(['before:none', 'auth', 'after:u1', 'handler'])
  })

  test('userinfoBearer negative-caches 401/403 (never 5xx), enforces per-IP failureLimit, and honours match()', async () => {
    let userinfoHits = 0
    let failServer = false
    const idp = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({ issuer: url.origin, userinfo_endpoint: `${url.origin}/userinfo` })
        }
        if (url.pathname === '/userinfo') {
          userinfoHits++
          if (failServer) return new Response('down', { status: 502 })
          if (request.headers.get('authorization') === 'Bearer good-opaque') {
            return Response.json({ sub: 'u-good', email: 'good@example.com' })
          }
          return new Response('invalid', { status: 401 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    try {
      const issuer = `http://127.0.0.1:${idp.port}`
      expect(() =>
        userinfoBearer({ issuer, allowInsecureRequests: true, negativeCacheTtlSeconds: -1, resolve: () => null }),
      ).toThrow('negativeCacheTtlSeconds')
      expect(() =>
        userinfoBearer({ issuer, allowInsecureRequests: true, failureLimit: { limit: 0, window: 60 }, resolve: () => null }),
      ).toThrow('failureLimit')

      registerApp({
        openapi: { access: 'authenticated' },
        bearer: userinfoBearer({
          issuer,
          allowInsecureRequests: true,
          cacheTtlSeconds: 60,
          negativeCacheTtlSeconds: 15,
          failureLimit: { limit: 2, window: 60 },
          match: (token) => !token.startsWith('flw_'),
          resolve: (claims) => ({ subject: claims.sub, tenantId: tenantA, roles: ['demo.user'] }),
        }),
      })
      setOpenApiDocument({ openapi: '3.2.1', info: { title: 't', version: '1.0.0' }, paths: {} })

      const route = defineRoute({
        id: 'demo.userinfo.get',
        method: 'GET',
        path: '/api/demo/items',
        output: z.object({ ok: z.boolean() }),
        access: 'authenticated',
        tenant: 'required',
        handler: () => ({ ok: true }),
      })

      // 1. match() returning false skips cache, failureLimit and network completely.
      expect((await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer flw_live_something' } }), { ip: '198.51.100.20' })).status).toBe(401)
      expect(userinfoHits).toBe(0)

      // 2. Repeated invalid token hits IdP ONCE, then is served from negative cache (counts as 1 failure total).
      expect((await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer bad-repeat' } }), { ip: '198.51.100.20' })).status).toBe(401)
      expect((await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer bad-repeat' } }), { ip: '198.51.100.20' })).status).toBe(401)
      expect((await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer bad-repeat' } }), { ip: '198.51.100.20' })).status).toBe(401)
      expect(userinfoHits).toBe(1)

      // 3. 5xx outage is NEVER negative-cached and does not count as an invalid token failure.
      failServer = true
      expect((await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer good-opaque' } }), { ip: '198.51.100.20' })).status).toBe(503)
      failServer = false
      const recovered = await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer good-opaque' } }), { ip: '198.51.100.20' })
      expect(recovered.status).toBe(200)
      expect(userinfoHits).toBe(3) // 1 bad-repeat + 1 502 + 1 recovered good-opaque

      // 4. Second distinct invalid token hits failureLimit=2; third distinct invalid token gets 429 WITHOUT calling IdP!
      expect((await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer bad-random-2' } }), { ip: '198.51.100.20' })).status).toBe(401)
      expect(userinfoHits).toBe(4)

      const throttled = await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer bad-random-3' } }), { ip: '198.51.100.20' })
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('retry-after')).toBeTruthy()
      expect(userinfoHits).toBe(4)

      // 5. Framework endpoints (/ __fellow/openapi.json, /__fellow/events) share the same per-IP failureLimit protection!
      const throttledOpenApi = await openApiHandler(new Request('http://test/__fellow/openapi.json', { headers: { authorization: 'Bearer bad-random-4' } }), { ip: '198.51.100.20' })
      expect(throttledOpenApi.status).toBe(429)
      expect(throttledOpenApi.headers.get('retry-after')).toBeTruthy()
      expect(userinfoHits).toBe(4)

      // 6. Cached valid token from the SAME IP (NAT user) still succeeds!
      const natUser = await executeRoute(route.contract, new Request('http://test/api/demo/items', { headers: { authorization: 'Bearer good-opaque' } }), { ip: '198.51.100.20' })
      expect(natUser.status).toBe(200)
      expect(userinfoHits).toBe(4)
    } finally {
      setOpenApiDocument(null)
      idp.stop(true)
    }
  })
})
