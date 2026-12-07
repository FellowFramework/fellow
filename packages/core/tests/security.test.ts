import { afterAll, expect, test } from 'bun:test'
import { configureCache, createOidcClient, isPrivateAddress, memoryStore, resetEnv, safeFetch, signToken, verifyToken } from '../src'

const original = { secret: process.env.FELLOW_SECRET, previous: process.env.FELLOW_SECRET_PREVIOUS }
afterAll(() => {
  process.env.FELLOW_SECRET = original.secret
  if (original.previous === undefined) delete process.env.FELLOW_SECRET_PREVIOUS
  else process.env.FELLOW_SECRET_PREVIOUS = original.previous
  resetEnv()
})

test('private, loopback, link-local and metadata addresses are recognized', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    expect([ip, isPrivateAddress(ip)]).toEqual([ip, true])
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111']) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false])
})

test('safeFetch blocks internal targets, including through redirects', async () => {
  for (const url of ['http://127.0.0.1/', 'http://localhost:3000/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'file:///etc/passwd', 'http://metadata.google.internal/']) {
    await expect(safeFetch(url)).rejects.toMatchObject({ code: 'net.blocked' })
  }
  const server = Bun.serve({ port: 0, fetch: (request) => (new URL(request.url).pathname === '/hop' ? Response.redirect('http://10.0.0.1/admin', 302) : new Response('ok')) })
  try {
    const allowed = { allowHosts: ['127.0.0.1'] }
    expect(await (await safeFetch(`http://127.0.0.1:${server.port}/`, allowed)).text()).toBe('ok')
    await expect(safeFetch(`http://127.0.0.1:${server.port}/hop`, allowed)).rejects.toMatchObject({ code: 'net.blocked' })
  } finally {
    server.stop(true)
  }
})

test('tokens signed with the previous secret stay valid during a rotation only', async () => {
  process.env.FELLOW_SECRET = 'old-secret-old-secret-old-secret-0000'
  delete process.env.FELLOW_SECRET_PREVIOUS
  resetEnv()
  const token = await signToken({ subject: 'ana', tenantId: null })

  process.env.FELLOW_SECRET = 'new-secret-new-secret-new-secret-1111'
  process.env.FELLOW_SECRET_PREVIOUS = 'old-secret-old-secret-old-secret-0000'
  resetEnv()
  expect((await verifyToken(token)).subject).toBe('ana')
  expect((await verifyToken(await signToken({ subject: 'bia', tenantId: null }))).subject).toBe('bia')

  delete process.env.FELLOW_SECRET_PREVIOUS
  resetEnv()
  await expect(verifyToken(token)).rejects.toMatchObject({ code: 'auth.unauthenticated' })
})

test('OIDC callback enriches sparse ID token claims from userinfo and works without clientSecret', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  const publicJwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'test-k1', alg: 'RS256', use: 'sig' }
  const b64u = (input: string | Uint8Array) =>
    Buffer.from(typeof input === 'string' ? input : input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const signIdToken = async (payload: Record<string, unknown>) => {
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-k1' }))
    const body = b64u(JSON.stringify(payload))
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${body}`)))
    return `${head}.${body}.${b64u(sig)}`
  }

  let latestNonce = ''
  let userinfoHits = 0
  let tokenRedirectUri = ''
  let issuer = ''
  const idp = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/.well-known/openid-configuration') {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        })
      }
      if (url.pathname === '/jwks') return Response.json({ keys: [publicJwk] })
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await request.text())
        tokenRedirectUri = form.get('redirect_uri') ?? ''
        const now = Math.floor(Date.now() / 1000)
        // Minimal ID token (like Zitadel default without extra scopes in ID token): only sub, no email or org claim.
        const id_token = await signIdToken({ iss: issuer, sub: 'usr-42', aud: 'public-pkce-client', iat: now, exp: now + 300, nonce: latestNonce })
        return Response.json({ access_token: 'at-live-123', token_type: 'Bearer', expires_in: 300, id_token })
      }
      if (url.pathname === '/userinfo') {
        userinfoHits++
        if (request.headers.get('authorization') !== 'Bearer at-live-123') return new Response('unauthorized', { status: 401 })
        return Response.json({ sub: 'usr-42', email: 'ana@example.test', name: 'Ana', 'urn:zitadel:iam:org:id': 'org-9' })
      }
      return new Response('not found', { status: 404 })
    },
  })
  issuer = `http://127.0.0.1:${idp.port}`
  configureCache(memoryStore())
  try {
    // Behind an HTTPS reverse proxy, redirectUri is https:// while request.url arrives over http://.
    const client = createOidcClient({ issuer, clientId: 'public-pkce-client', redirectUri: 'https://app.example.test/api/oidc/callback', allowInsecureRequests: true })
    const authUrl = await client.authorizationUrl()
    latestNonce = authUrl.searchParams.get('nonce') ?? ''
    const state = authUrl.searchParams.get('state') ?? ''
    const result = await client.exchange(`http://127.0.0.1:3000/api/oidc/callback?code=abc&state=${state}`)
    expect(tokenRedirectUri).toBe('https://app.example.test/api/oidc/callback')
    expect(userinfoHits).toBe(1)
    expect(result.accessToken).toBe('at-live-123')
    expect(result.claims).toMatchObject({ sub: 'usr-42', email: 'ana@example.test', name: 'Ana', 'urn:zitadel:iam:org:id': 'org-9' })

    const noUserinfo = createOidcClient({ issuer, clientId: 'public-pkce-client', redirectUri: 'http://localhost:3000/api/oidc/callback', allowInsecureRequests: true, userinfo: false })
    const authUrl2 = await noUserinfo.authorizationUrl()
    latestNonce = authUrl2.searchParams.get('nonce') ?? ''
    const state2 = authUrl2.searchParams.get('state') ?? ''
    const claims2 = await noUserinfo.callback(`http://localhost:3000/api/oidc/callback?code=abc&state=${state2}`)
    expect(userinfoHits).toBe(1) // skipped
    expect(claims2.sub).toBe('usr-42')
    expect(claims2.email).toBeUndefined()
  } finally {
    idp.stop(true)
  }
})
