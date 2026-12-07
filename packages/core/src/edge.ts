// Edge-safe OAuth (Google OIDC + GitHub OAuth 2.0 with PKCE), signed stateless cookie sessions,
// CSRF protection and contract-validated comments API. Uses pure Web Standards (fetch + crypto.subtle)
// and Zod only: zero Node.js or Bun imports, so it runs identically in Cloudflare Workers, Bun and Deno.
import { z } from 'zod'

export type EdgeOAuthProvider = 'google' | 'github'

export interface EdgeUser {
  sub: string
  provider: EdgeOAuthProvider
  name: string
  handle?: string
  email?: string
  avatarUrl?: string
}

export interface EdgeSession {
  user: EdgeUser
  csrfToken: string
  exp: number
}

export interface EdgeProviderCredentials {
  clientId: string
  clientSecret: string
  scopes?: string[]
}

export interface EdgeAuthOptions {
  /** Signing secret for session and OAuth state cookies (at least 32 characters). */
  secret: string
  /** Canonical public origin (e.g. `https://fellow.run`). Defaults to the incoming request origin. */
  origin?: string
  /** Base path of auth routes. Default: `'/api/auth'`. */
  basePath?: string
  /** Session cookie name. Default: `'fellow_edge_session'`. */
  cookieName?: string
  /** Short-lived PKCE/state cookie name. Default: `'fellow_edge_oauth'`. */
  stateCookieName?: string
  /** Session lifetime in seconds. Default: 7 days. */
  ttlSeconds?: number
  /** Configured OAuth providers. Only providers with non-empty clientId and clientSecret are enabled. */
  providers?: {
    google?: EdgeProviderCredentials
    github?: EdgeProviderCredentials
  }
  /** Custom fetch implementation (useful in tests). */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
}

export interface EdgeAuth {
  readonly basePath: string
  /** Enabled OAuth providers (those with configured credentials). */
  providers(): EdgeOAuthProvider[]
  /** Reads and verifies the signed session cookie, or returns null. */
  getSession(request: Request): Promise<EdgeSession | null>
  /** Verifies same-origin `Origin` header and constant-time `x-csrf-token` against the session. */
  verifyCsrf(request: Request, session: EdgeSession): boolean
  /** Handles `<basePath>/session`, `<basePath>/login/:provider`, `<basePath>/callback/:provider` and `<basePath>/logout`. */
  fetch(request: Request): Promise<Response>
}

export const commentSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9/-]{0,120}$/, 'Invalid comment thread slug.')

export const commentInputSchema = z.object({
  slug: commentSlugSchema,
  body: z.string().trim().min(2, 'Comment must be at least 2 characters.').max(2000, 'Comment must be at most 2000 characters.'),
})

export interface EdgeComment {
  id: string
  slug: string
  body: string
  author: {
    id: string
    provider: EdgeOAuthProvider
    name: string
    handle?: string
    avatarUrl?: string
  }
  createdAt: string
  canDelete?: boolean
}

export interface CommentStore {
  list(slug: string, limit?: number): Promise<EdgeComment[]>
  create(comment: Omit<EdgeComment, 'canDelete'>): Promise<EdgeComment>
  findById(id: string): Promise<EdgeComment | null>
  remove(id: string): Promise<boolean>
}

/** PostgreSQL 19 schema for comment storage (global table, parameterized via Bun.SQL). */
export const COMMENTS_PG_SCHEMA = `-- fellow:global fellow_comments
CREATE TABLE IF NOT EXISTS fellow_comments (
  id uuid PRIMARY KEY,
  slug text NOT NULL,
  body text NOT NULL,
  author_id text NOT NULL,
  author_provider text NOT NULL,
  author_name text NOT NULL,
  author_handle text,
  author_avatar text,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_fellow_comments_slug_created
  ON fellow_comments (slug, created_at)
  WHERE deleted_at IS NULL;`

export interface EdgeCommentsOptions {
  auth: EdgeAuth
  store: CommentStore
  /** Base path for comments routes. Default: `'/api/comments'`. */
  basePath?: string
  /** Optional list of admin identifiers (`provider:sub` or `provider:handle`, e.g. `github:octocat`). */
  admins?: string[]
  /** Optional allowlist of valid slugs (prevents spam threads on non-existent pages). */
  allowedSlugs?: ReadonlySet<string> | ((slug: string) => boolean)
  /** Optional rate limiter callback returning true when allowed. */
  rateLimit?: (key: string, request: Request) => Promise<boolean> | boolean
  /** Max comments returned per thread. Default: 100. */
  maxComments?: number
}

export interface EdgeCommentsHandler {
  readonly basePath: string
  fetch(request: Request): Promise<Response>
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null
  try {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

function randomToken(bytes = 24): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return toBase64Url(buf)
}

async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return toBase64Url(new Uint8Array(digest))
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function signJson(payload: unknown, secret: string): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)))
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(body))
  return `${body}.${toBase64Url(new Uint8Array(sig))}`
}

async function verifyJson<T>(token: string | undefined, secret: string): Promise<T | null> {
  if (!token) return null
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null
  const body = token.slice(0, dot)
  const sigBytes = fromBase64Url(token.slice(dot + 1))
  if (!sigBytes) return null
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), sigBytes.buffer as ArrayBuffer, encoder.encode(body))
  if (!ok) return null
  const raw = fromBase64Url(body)
  if (!raw) return null
  try {
    return JSON.parse(decoder.decode(raw)) as T
  } catch {
    return null
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const ba = encoder.encode(a)
  const bb = encoder.encode(b)
  if (ba.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ba.length; i++) diff |= ba[i]! ^ bb[i]!
  return diff === 0
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name) out[name] = value
  }
  return out
}

function formatCookie(name: string, value: string, options: { path: string; maxAge: number; secure: boolean }): string {
  const parts = [`${name}=${value}`, `Path=${options.path}`, `Max-Age=${options.maxAge}`, 'HttpOnly', 'SameSite=Lax']
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

/** Prevents open redirects: allows only same-origin relative paths starting with a single `/`. */
export function safeRedirectPath(raw: string | null | undefined, fallback = '/'): string {
  if (!raw) return fallback
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\') || /[\r\n]/.test(trimmed)) return fallback
  return trimmed
}

function safeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}

function normalizeBasePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

const SECURE_JSON_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(SECURE_JSON_HEADERS)
  if (extraHeaders) {
    for (const [k, v] of new Headers(extraHeaders).entries()) headers.append(k, v)
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function errorResponse(status: number, code: string, message: string, details?: unknown): Response {
  return jsonResponse({ error: { code, message, ...(details !== undefined ? { details } : {}) } }, status)
}

interface OAuthStatePayload {
  state: string
  verifier: string
  nonce?: string
  provider: EdgeOAuthProvider
  returnTo: string
  exp: number
}

/**
 * Edge-safe OAuth 2.0 / OIDC authentication handler for Google and GitHub with PKCE,
 * HMAC-SHA256 signed HttpOnly cookies and CSRF verification. Zero Node.js or Bun dependencies.
 */
export function createEdgeAuth(options: EdgeAuthOptions): EdgeAuth {
  if (!options.secret || options.secret.length < 32) {
    throw new Error('createEdgeAuth requires a signing secret of at least 32 characters.')
  }
  const basePath = normalizeBasePath(options.basePath ?? '/api/auth')
  const cookieName = options.cookieName ?? 'fellow_edge_session'
  const stateCookieName = options.stateCookieName ?? 'fellow_edge_oauth'
  const ttlSeconds = Math.max(300, options.ttlSeconds ?? 60 * 60 * 24 * 7)
  const fetcher = options.fetch ?? fetch

  const enabledProviders = (): EdgeOAuthProvider[] => {
    const list: EdgeOAuthProvider[] = []
    if (options.providers?.google?.clientId && options.providers.google.clientSecret) list.push('google')
    if (options.providers?.github?.clientId && options.providers.github.clientSecret) list.push('github')
    return list
  }

  const originFor = (request: Request) => (options.origin ? options.origin.replace(/\/+$/, '') : new URL(request.url).origin)
  const isSecure = (request: Request) => originFor(request).startsWith('https://')

  const getSession = async (request: Request): Promise<EdgeSession | null> => {
    const cookies = parseCookies(request.headers.get('cookie'))
    const payload = await verifyJson<EdgeSession>(cookies[cookieName], options.secret)
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) return null
    if (!payload.user?.sub || !payload.user?.provider || !payload.csrfToken) return null
    return payload
  }

  const verifyCsrf = (request: Request, session: EdgeSession): boolean => {
    const reqOrigin = request.headers.get('origin')
    const expectedOrigin = originFor(request)
    if (reqOrigin && reqOrigin !== expectedOrigin) return false
    const token = request.headers.get('x-csrf-token')
    if (!token) return false
    return constantTimeEqual(token, session.csrfToken)
  }

  const exchangeGoogle = async (code: string, verifier: string, redirectUri: string, creds: EdgeProviderCredentials): Promise<EdgeUser> => {
    const tokenRes = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        code,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
    })
    if (!tokenRes.ok) throw new Error(`Google token exchange failed (${tokenRes.status}).`)
    const tokens = (await tokenRes.json()) as { access_token?: string }
    if (!tokens.access_token) throw new Error('Google token response missing access_token.')

    const userRes = await fetcher('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' },
    })
    if (!userRes.ok) throw new Error(`Google userinfo failed (${userRes.status}).`)
    const profile = (await userRes.json()) as { sub?: string; name?: string; email?: string; picture?: string }
    if (!profile.sub) throw new Error('Google userinfo missing sub.')
    const name = (profile.name ?? profile.email?.split('@')[0] ?? 'Google user').trim().slice(0, 80)
    return {
      sub: String(profile.sub),
      provider: 'google',
      name,
      email: typeof profile.email === 'string' ? profile.email : undefined,
      avatarUrl: safeHttpsUrl(profile.picture),
    }
  }

  const exchangeGitHub = async (code: string, verifier: string, redirectUri: string, creds: EdgeProviderCredentials): Promise<EdgeUser> => {
    const tokenRes = await fetcher('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        code,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    })
    if (!tokenRes.ok) throw new Error(`GitHub token exchange failed (${tokenRes.status}).`)
    const tokens = (await tokenRes.json()) as { access_token?: string; error?: string }
    if (!tokens.access_token) throw new Error(`GitHub token exchange failed (${tokens.error ?? 'missing token'}).`)

    const userRes = await fetcher('https://api.github.com/user', {
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'FellowFramework',
      },
    })
    if (!userRes.ok) throw new Error(`GitHub user profile failed (${userRes.status}).`)
    const profile = (await userRes.json()) as { id?: number | string; login?: string; name?: string; email?: string; avatar_url?: string }
    if (profile.id === undefined || profile.id === null) throw new Error('GitHub profile missing id.')
    const handle = typeof profile.login === 'string' ? profile.login.trim().slice(0, 60) : undefined
    const name = (profile.name?.trim() || handle || 'GitHub user').slice(0, 80)
    return {
      sub: String(profile.id),
      provider: 'github',
      name,
      handle,
      email: typeof profile.email === 'string' ? profile.email : undefined,
      avatarUrl: safeHttpsUrl(profile.avatar_url),
    }
  }

  return {
    basePath,
    providers: enabledProviders,
    getSession,
    verifyCsrf,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const subpath = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : ''
      const secure = isSecure(request)

      if (subpath === '/session' && request.method === 'GET') {
        const session = await getSession(request)
        return jsonResponse({
          authenticated: session !== null,
          user: session?.user ?? null,
          csrfToken: session?.csrfToken ?? null,
          providers: enabledProviders(),
        })
      }

      if (subpath === '/logout' && request.method === 'POST') {
        const session = await getSession(request)
        if (session && !verifyCsrf(request, session)) {
          return errorResponse(403, 'auth.csrf_mismatch', 'Invalid CSRF token or origin.')
        }
        const headers = new Headers()
        headers.append('set-cookie', formatCookie(cookieName, '', { path: '/', maxAge: 0, secure }))
        return jsonResponse({ ok: true }, 200, headers)
      }

      const loginMatch = /^\/login\/(google|github)$/.exec(subpath)
      if (loginMatch && request.method === 'GET') {
        const provider = loginMatch[1] as EdgeOAuthProvider
        const creds = options.providers?.[provider]
        if (!creds?.clientId || !creds.clientSecret) {
          return errorResponse(404, 'auth.provider_not_configured', `OAuth provider "${provider}" is not configured.`)
        }
        const state = randomToken(24)
        const verifier = randomToken(32)
        const challenge = await sha256Base64Url(verifier)
        const nonce = provider === 'google' ? randomToken(16) : undefined
        const returnTo = safeRedirectPath(url.searchParams.get('redirect'), '/')
        const redirectUri = `${originFor(request)}${basePath}/callback/${provider}`
        const stateToken = await signJson(
          { state, verifier, nonce, provider, returnTo, exp: Math.floor(Date.now() / 1000) + 600 } satisfies OAuthStatePayload,
          options.secret,
        )

        const authUrl =
          provider === 'google'
            ? new URL('https://accounts.google.com/o/oauth2/v2/auth')
            : new URL('https://github.com/login/oauth/authorize')
        authUrl.searchParams.set('client_id', creds.clientId)
        authUrl.searchParams.set('redirect_uri', redirectUri)
        authUrl.searchParams.set('state', state)
        authUrl.searchParams.set('code_challenge', challenge)
        authUrl.searchParams.set('code_challenge_method', 'S256')
        if (provider === 'google') {
          authUrl.searchParams.set('response_type', 'code')
          authUrl.searchParams.set('scope', (creds.scopes ?? ['openid', 'profile', 'email']).join(' '))
          if (nonce) authUrl.searchParams.set('nonce', nonce)
        } else {
          authUrl.searchParams.set('scope', (creds.scopes ?? ['read:user']).join(' '))
        }

        const headers = new Headers({
          location: authUrl.href,
          'cache-control': 'private, no-store',
        })
        headers.append('set-cookie', formatCookie(stateCookieName, stateToken, { path: basePath, maxAge: 600, secure }))
        return new Response(null, { status: 302, headers })
      }

      const callbackMatch = /^\/callback\/(google|github)$/.exec(subpath)
      if (callbackMatch && request.method === 'GET') {
        const provider = callbackMatch[1] as EdgeOAuthProvider
        const creds = options.providers?.[provider]
        if (!creds?.clientId || !creds.clientSecret) {
          return errorResponse(404, 'auth.provider_not_configured', `OAuth provider "${provider}" is not configured.`)
        }
        const clearState = formatCookie(stateCookieName, '', { path: basePath, maxAge: 0, secure })
        const cookies = parseCookies(request.headers.get('cookie'))
        const stored = await verifyJson<OAuthStatePayload>(cookies[stateCookieName], options.secret)
        const state = url.searchParams.get('state')
        const code = url.searchParams.get('code')
        const oauthError = url.searchParams.get('error')

        if (oauthError) {
          const headers = new Headers({ location: safeRedirectPath(stored?.returnTo, '/'), 'cache-control': 'private, no-store' })
          headers.append('set-cookie', clearState)
          return new Response(null, { status: 302, headers })
        }

        if (!stored || !state || !code || stored.provider !== provider || stored.exp <= Math.floor(Date.now() / 1000) || !constantTimeEqual(state, stored.state)) {
          return jsonResponse({ error: { code: 'auth.oauth_state_invalid', message: 'Invalid or expired OAuth state.' } }, 400, { 'set-cookie': clearState })
        }

        const redirectUri = `${originFor(request)}${basePath}/callback/${provider}`
        try {
          const user =
            provider === 'google'
              ? await exchangeGoogle(code, stored.verifier, redirectUri, creds)
              : await exchangeGitHub(code, stored.verifier, redirectUri, creds)
          const session: EdgeSession = {
            user,
            csrfToken: randomToken(24),
            exp: Math.floor(Date.now() / 1000) + ttlSeconds,
          }
          const sessionToken = await signJson(session, options.secret)
          const headers = new Headers({ location: safeRedirectPath(stored.returnTo, '/'), 'cache-control': 'private, no-store' })
          headers.append('set-cookie', clearState)
          headers.append('set-cookie', formatCookie(cookieName, sessionToken, { path: '/', maxAge: ttlSeconds, secure }))
          return new Response(null, { status: 302, headers })
        } catch {
          return jsonResponse({ error: { code: 'auth.oauth_failed', message: 'Identity provider verification failed.' } }, 401, { 'set-cookie': clearState })
        }
      }

      return errorResponse(404, 'auth.not_found', 'Unknown authentication route.')
    },
  }
}

/** In-memory comment store for unit tests without a database. */
export function createMemoryCommentStore(): CommentStore {
  const rows = new Map<string, EdgeComment>()
  return {
    async list(slug: string, limit = 100): Promise<EdgeComment[]> {
      return [...rows.values()]
        .filter((entry) => entry.slug === slug)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, limit)
    },
    async create(comment: Omit<EdgeComment, 'canDelete'>): Promise<EdgeComment> {
      const stored: EdgeComment = { ...comment, author: { ...comment.author } }
      rows.set(comment.id, stored)
      return stored
    },
    async findById(id: string): Promise<EdgeComment | null> {
      return rows.get(id) ?? null
    },
    async remove(id: string): Promise<boolean> {
      return rows.delete(id)
    },
  }
}

function actorIdOf(user: EdgeUser): string {
  return `${user.provider}:${user.sub}`
}

function canDeleteComment(comment: EdgeComment, user: EdgeUser | null, admins: Set<string>): boolean {
  if (!user) return false
  const id = actorIdOf(user)
  if (comment.author.id === id) return true
  if (admins.has(id)) return true
  if (user.handle && admins.has(`${user.provider}:${user.handle.toLowerCase()}`)) return true
  if (user.email && admins.has(`${user.provider}:${user.email.toLowerCase()}`)) return true
  return false
}

/**
 * Contract-validated comments HTTP handler backed by `createEdgeAuth` and any `CommentStore` (PostgreSQL 19 via
 * `createPostgresCommentStore` from `@fellowframework/core`, or `createMemoryCommentStore` in tests).
 * Enforces authentication, CSRF, input validation and author-or-admin deletion.
 */
export function createCommentsHandler(options: EdgeCommentsOptions): EdgeCommentsHandler {
  const basePath = normalizeBasePath(options.basePath ?? '/api/comments')
  const admins = new Set((options.admins ?? []).map((entry) => entry.toLowerCase()))
  const maxComments = options.maxComments ?? 100
  const slugAllowed = (slug: string) => {
    if (!options.allowedSlugs) return true
    return typeof options.allowedSlugs === 'function' ? options.allowedSlugs(slug) : options.allowedSlugs.has(slug)
  }

  return {
    basePath,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const subpath = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : ''

      if ((subpath === '' || subpath === '/') && request.method === 'GET') {
        const slugParsed = commentSlugSchema.safeParse(url.searchParams.get('slug') ?? '')
        if (!slugParsed.success) return errorResponse(422, 'validation.failed', 'Invalid or missing slug query parameter.')
        if (!slugAllowed(slugParsed.data)) return errorResponse(404, 'comments.thread_not_found', 'Unknown comment thread.')
        const session = await options.auth.getSession(request)
        const comments = (await options.store.list(slugParsed.data, maxComments)).map((entry) => ({
          ...entry,
          canDelete: canDeleteComment(entry, session?.user ?? null, admins),
        }))
        return jsonResponse({ slug: slugParsed.data, comments })
      }

      if ((subpath === '' || subpath === '/') && request.method === 'POST') {
        const session = await options.auth.getSession(request)
        if (!session) return errorResponse(401, 'auth.unauthenticated', 'Sign in with Google or GitHub to comment.')
        if (!options.auth.verifyCsrf(request, session)) {
          return errorResponse(403, 'auth.csrf_mismatch', 'Invalid CSRF token or origin.')
        }
        if (options.rateLimit && !(await options.rateLimit(`comment:${actorIdOf(session.user)}`, request))) {
          return errorResponse(429, 'rate_limit.exceeded', 'Too many comments. Please wait a minute.')
        }

        let raw: unknown
        try {
          const text = await request.text()
          if (text.length > 16_384) return errorResponse(413, 'request.too_large', 'Request body is too large.')
          raw = JSON.parse(text)
        } catch {
          return errorResponse(400, 'request.invalid_json', 'Request body must be valid JSON.')
        }

        const parsed = commentInputSchema.safeParse(raw)
        if (!parsed.success) {
          return errorResponse(
            422,
            'validation.failed',
            parsed.error.issues[0]?.message ?? 'Invalid comment input.',
            parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          )
        }
        if (!slugAllowed(parsed.data.slug)) return errorResponse(404, 'comments.thread_not_found', 'Unknown comment thread.')

        const created = await options.store.create({
          id: crypto.randomUUID(),
          slug: parsed.data.slug,
          body: parsed.data.body,
          author: {
            id: actorIdOf(session.user),
            provider: session.user.provider,
            name: session.user.name,
            ...(session.user.handle ? { handle: session.user.handle } : {}),
            ...(session.user.avatarUrl ? { avatarUrl: session.user.avatarUrl } : {}),
          },
          createdAt: new Date().toISOString(),
        })
        return jsonResponse({ comment: { ...created, canDelete: true } }, 201)
      }

      const deleteMatch = /^\/([0-9a-fA-F-]{8,64})$/.exec(subpath)
      if (deleteMatch && request.method === 'DELETE') {
        const session = await options.auth.getSession(request)
        if (!session) return errorResponse(401, 'auth.unauthenticated', 'Authentication required.')
        if (!options.auth.verifyCsrf(request, session)) {
          return errorResponse(403, 'auth.csrf_mismatch', 'Invalid CSRF token or origin.')
        }
        const id = deleteMatch[1]!
        const existing = await options.store.findById(id)
        if (!existing) return errorResponse(404, 'comments.not_found', 'Comment not found.')
        if (!canDeleteComment(existing, session.user, admins)) {
          return errorResponse(403, 'auth.forbidden', 'You can only delete your own comments.')
        }
        await options.store.remove(id)
        return jsonResponse({ ok: true, id })
      }

      return errorResponse(404, 'comments.not_found', 'Unknown comments route.')
    },
  }
}
