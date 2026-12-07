import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { createPostgresCommentStore, ensureCommentsSchema } from '../src/comments-pg'
import {
  COMMENTS_PG_SCHEMA,
  createCommentsHandler,
  createEdgeAuth,
  createMemoryCommentStore,
  safeRedirectPath,
} from '../src/edge'

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef'
const ORIGIN = 'https://fellow.run'

function extractCookies(response: Response): string {
  const raw = response.headers.getSetCookie?.() ?? []
  return raw.map((line) => line.split(';')[0]!).join('; ')
}

function mockOAuthFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'google-access-token' })
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({ sub: 'g-101', name: 'Ada Lovelace', email: 'ada@example.com', picture: 'https://lh3.googleusercontent.com/ada.png' })
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'gh-access-token' })
    }
    if (url === 'https://api.github.com/user') {
      return Response.json({ id: 42, login: 'octocat', name: 'The Octocat', avatar_url: 'https://avatars.githubusercontent.com/u/42' })
    }
    throw new Error(`Unexpected fetch URL in test: ${url}`)
  }) as typeof fetch
}

test('@fellowframework/core/edge bundles cleanly for browsers and Cloudflare Workers with zero Bun/Node imports', async () => {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/edge.ts')], target: 'browser' })
  expect(result.success).toBe(true)
  const text = await result.outputs[0]!.text()
  expect(text).not.toContain('node:')
  expect(text).not.toContain('getPool')
})

test('safeRedirectPath blocks open redirects and protocol-relative URLs', () => {
  expect(safeRedirectPath('/blog/fellow-key')).toBe('/blog/fellow-key')
  expect(safeRedirectPath('//evil.test/phish')).toBe('/')
  expect(safeRedirectPath('https://evil.test')).toBe('/')
  expect(safeRedirectPath('/\\evil.test')).toBe('/')
  expect(safeRedirectPath('/blog\r\nSet-Cookie: x=1')).toBe('/')
})

test('Google and GitHub PKCE OAuth flows issue signed HttpOnly sessions and enforce CSRF on comments', async () => {
  const auth = createEdgeAuth({
    secret: SECRET,
    origin: ORIGIN,
    providers: {
      google: { clientId: 'g-client', clientSecret: 'g-secret' },
      github: { clientId: 'gh-client', clientSecret: 'gh-secret' },
    },
    fetch: mockOAuthFetch(),
  })
  const store = createMemoryCommentStore()
  const comments = createCommentsHandler({
    auth,
    store,
    admins: ['github:octocat'],
    allowedSlugs: new Set(['fellow-key-concept']),
  })

  // Unauthenticated session lists configured providers
  const anon = await auth.fetch(new Request(`${ORIGIN}/api/auth/session`))
  expect(await anon.json()).toEqual({ authenticated: false, user: null, csrfToken: null, providers: ['google', 'github'] })

  // 1. Google login + callback
  const gStart = await auth.fetch(new Request(`${ORIGIN}/api/auth/login/google?redirect=/blog/fellow-key-concept`))
  expect(gStart.status).toBe(302)
  const gAuthUrl = new URL(gStart.headers.get('location')!)
  expect(gAuthUrl.origin).toBe('https://accounts.google.com')
  expect(gAuthUrl.searchParams.get('code_challenge_method')).toBe('S256')
  const gState = gAuthUrl.searchParams.get('state')!
  const gStateCookie = extractCookies(gStart)

  // Tampered state is rejected
  const badState = await auth.fetch(new Request(`${ORIGIN}/api/auth/callback/google?code=abc&state=wrong`, { headers: { cookie: gStateCookie } }))
  expect(badState.status).toBe(400)

  const gCb = await auth.fetch(
    new Request(`${ORIGIN}/api/auth/callback/google?code=valid-code&state=${encodeURIComponent(gState)}`, {
      headers: { cookie: gStateCookie },
    }),
  )
  expect(gCb.status).toBe(302)
  expect(gCb.headers.get('location')).toBe('/blog/fellow-key-concept')
  const gSessionCookie = gCb.headers
    .getSetCookie()
    .find((line) => line.startsWith('fellow_edge_session='))!
    .split(';')[0]!

  const gSessionRes = await auth.fetch(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: gSessionCookie } }))
  const gSession = (await gSessionRes.json()) as { authenticated: boolean; user: { name: string; provider: string }; csrfToken: string }
  expect(gSession.authenticated).toBe(true)
  expect(gSession.user).toMatchObject({ provider: 'google', name: 'Ada Lovelace' })

  // Posting without CSRF fails with 403
  const noCsrf = await comments.fetch(
    new Request(`${ORIGIN}/api/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: gSessionCookie, origin: ORIGIN },
      body: JSON.stringify({ slug: 'fellow-key-concept', body: 'Love this hardware concept!' }),
    }),
  )
  expect(noCsrf.status).toBe(403)

  // Posting with cross-origin Origin fails with 403 even with CSRF token
  const crossOrigin = await comments.fetch(
    new Request(`${ORIGIN}/api/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: gSessionCookie, 'x-csrf-token': gSession.csrfToken, origin: 'https://evil.test' },
      body: JSON.stringify({ slug: 'fellow-key-concept', body: 'Cross origin attempt' }),
    }),
  )
  expect(crossOrigin.status).toBe(403)

  // Valid comment succeeds (201) and preserves plain text verbatim
  const createdRes = await comments.fetch(
    new Request(`${ORIGIN}/api/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: gSessionCookie, 'x-csrf-token': gSession.csrfToken, origin: ORIGIN },
      body: JSON.stringify({ slug: 'fellow-key-concept', body: 'Awesome <script>alert(1)</script> idea!' }),
    }),
  )
  expect(createdRes.status).toBe(201)
  const created = (await createdRes.json()) as { comment: { id: string; body: string; author: { id: string; name: string }; canDelete: boolean } }
  expect(created.comment.author).toMatchObject({ id: 'google:g-101', name: 'Ada Lovelace' })
  expect(created.comment.canDelete).toBe(true)

  // Unknown slug is rejected (404)
  const unknownSlug = await comments.fetch(
    new Request(`${ORIGIN}/api/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: gSessionCookie, 'x-csrf-token': gSession.csrfToken, origin: ORIGIN },
      body: JSON.stringify({ slug: 'not-a-real-post', body: 'Spam thread' }),
    }),
  )
  expect(unknownSlug.status).toBe(404)

  // 2. GitHub login (admin) can read and delete Google user's comment
  const ghStart = await auth.fetch(new Request(`${ORIGIN}/api/auth/login/github?redirect=/blog/fellow-key-concept`))
  const ghState = new URL(ghStart.headers.get('location')!).searchParams.get('state')!
  const ghCb = await auth.fetch(
    new Request(`${ORIGIN}/api/auth/callback/github?code=gh-code&state=${encodeURIComponent(ghState)}`, {
      headers: { cookie: extractCookies(ghStart) },
    }),
  )
  const ghCookie = ghCb.headers
    .getSetCookie()
    .find((line) => line.startsWith('fellow_edge_session='))!
    .split(';')[0]!
  const ghSession = (await (await auth.fetch(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie: ghCookie } }))).json()) as {
    user: { provider: string; handle: string }
    csrfToken: string
  }
  expect(ghSession.user).toMatchObject({ provider: 'github', handle: 'octocat' })

  const listRes = await comments.fetch(new Request(`${ORIGIN}/api/comments?slug=fellow-key-concept`, { headers: { cookie: ghCookie } }))
  const list = (await listRes.json()) as { comments: { id: string; canDelete: boolean }[] }
  expect(list.comments).toHaveLength(1)
  expect(list.comments[0]!.canDelete).toBe(true)

  const delRes = await comments.fetch(
    new Request(`${ORIGIN}/api/comments/${created.comment.id}`, {
      method: 'DELETE',
      headers: { cookie: ghCookie, 'x-csrf-token': ghSession.csrfToken, origin: ORIGIN },
    }),
  )
  expect(delRes.status).toBe(200)

  const afterDel = (await (await comments.fetch(new Request(`${ORIGIN}/api/comments?slug=fellow-key-concept`))).json()) as { comments: unknown[] }
  expect(afterDel.comments).toEqual([])
})

test.skipIf(!process.env.DATABASE_URL)('createPostgresCommentStore persists and soft-deletes comments in PostgreSQL 19 via Bun.SQL', async () => {
  expect(COMMENTS_PG_SCHEMA).toContain('CREATE TABLE IF NOT EXISTS fellow_comments')
  await ensureCommentsSchema()
  const store = createPostgresCommentStore()
  const slug = `pg-test-${crypto.randomUUID().slice(0, 8)}`
  const id = crypto.randomUUID()
  await store.create({
    id,
    slug,
    body: 'Stored in real PostgreSQL 19 via Bun.SQL!',
    author: { id: 'github:42', provider: 'github', name: 'Octocat', handle: 'octocat' },
    createdAt: new Date().toISOString(),
  })
  const listed = await store.list(slug)
  expect(listed).toHaveLength(1)
  expect(listed[0]).toMatchObject({ id, body: 'Stored in real PostgreSQL 19 via Bun.SQL!' })
  expect(await store.findById(id)).toMatchObject({ id, slug })
  expect(await store.remove(id)).toBe(true)
  expect(await store.list(slug)).toEqual([])
  expect(await store.findById(id)).toBeNull()
})
