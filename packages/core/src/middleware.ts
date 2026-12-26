import { cache } from './cache'
import type { Identity } from './context'
import { FellowError } from './errors'

export interface MiddlewareContext {
  request: Request
  requestId: string
  identity: Identity | null
  /** Route or page id. */
  routeId: string
  /** Client IP as reported by the server, or from X-Forwarded-For (read from the right) when FELLOW_TRUST_PROXY is set. */
  ip: string
  /** Route path parameters (raw before validation; validated object in `phase: 'after-input'`). */
  params: Record<string, unknown>
  /** Validated `{ params, query, body }` input, populated when the middleware runs in `phase: 'after-input'`. */
  input?: { params: unknown; query: unknown; body: unknown }
}

export type Next = () => Promise<Response>

export type MiddlewarePhase = 'before-auth' | 'after-auth' | 'after-input'

export interface Middleware {
  name: string
  /**
   * When the middleware runs in the pipeline. Default: `'after-auth'`.
   * - `'before-auth'`: before `resolveAuth` (IP rate limits; `identity` is `null`).
   * - `'after-auth'`: after `resolveAuth`, before access/tenant/input validation (`params` are raw path params).
   * - `'after-input'`: after access, tenant, CSRF and input validation (`input` and `params` are validated).
   */
  phase?: MiddlewarePhase
  handle(context: MiddlewareContext, next: Next): Promise<Response>
}

/**
 * Declares a typed middleware. Runs after authentication by default (`phase: 'after-auth'`).
 * Pass `{ phase: 'before-auth' }` to run before `resolveAuth` or `{ phase: 'after-input' }` to run after access and input validation.
 */
export function defineMiddleware(name: string, handle: Middleware['handle'], options?: { phase?: MiddlewarePhase }): Middleware {
  return options?.phase ? { name, phase: options.phase, handle } : { name, handle }
}

export function runMiddleware(stack: readonly Middleware[], context: MiddlewareContext, last: Next): Promise<Response> {
  const dispatch = (index: number): Promise<Response> =>
    index < stack.length ? stack[index]!.handle(context, () => dispatch(index + 1)) : last()
  return dispatch(0)
}

/**
 * The client IP. Without `FELLOW_TRUST_PROXY` it is the socket address. Behind proxies, `X-Forwarded-For` is read
 * from the right: each proxy appends the address it received the request from, and anything to the left of what
 * the trusted proxies wrote came from the client and can be forged. `FELLOW_TRUST_PROXY=true` trusts one proxy
 * (the last entry); a number trusts that many (`2` for a CDN in front of nginx: the second entry from the right).
 */
export function clientIp(request: Request, serverIp?: string): string {
  const hops = trustedProxyHops()
  if (hops > 0) {
    const chain = (request.headers.get('x-forwarded-for') ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
    // A shorter chain means a proxy did not append: every entry present was written by a trusted proxy.
    if (chain.length > 0) return chain[Math.max(0, chain.length - hops)]!
  }
  return serverIp ?? 'unknown'
}

/** Proxies trusted to append to X-Forwarded-For: `true` is 1, a positive integer is that many, anything else 0. */
export function trustedProxyHops(value = process.env.FELLOW_TRUST_PROXY): number {
  const raw = value?.trim()
  if (raw === 'true') return 1
  return raw && /^\d+$/.test(raw) ? Math.min(Number(raw), 32) : 0
}

/** Who is calling, or a field of the validated input (`body.email`). */
export type RateLimitSource = 'identity' | 'ip' | 'tenant' | `${'body' | 'query' | 'params'}.${string}`

export interface RateLimitOptions {
  /** Maximum requests per window. */
  limit: number
  /** Window length in seconds. */
  window: number
  /**
   * What a counter is attached to. Default: the identity when authenticated, otherwise the IP. A list counts each
   * combination: `['ip', 'body.email']` gives every account its own attempts, so an office behind one address still
   * signs in. Keep a wider limit `by: 'ip'` beside it, for whoever tries one password in many accounts. With a field of
   * the input it runs after the validation. *Preview: the list and the fields.*
   */
  by?: RateLimitSource | RateLimitSource[]
  /** Counter namespace. Default: the route id (each route has its own budget). */
  name?: string
  /**
   * Run before `resolveAuth` so floods are stopped before touching the database or an external identity provider.
   * Default: `true` when `by: 'ip'`, `false` otherwise.
   */
  beforeAuth?: boolean
}

/** Fixed-window rate limiting on the cache store. Responds 429 `rate_limit.exceeded` with Retry-After. */
export function rateLimit(options: RateLimitOptions): Middleware {
  const sources = [options.by ?? []].flat()
  const ofInput = sources.some((source) => source.includes('.'))
  if (ofInput && options.beforeAuth) throw new FellowError('app.invalid', 'rateLimit cannot count by a field of the input before the authentication: the input is not validated yet.')
  const phase: MiddlewarePhase | undefined = ofInput ? 'after-input' : (options.beforeAuth ?? (sources.length > 0 && sources.every((source) => source === 'ip'))) ? 'before-auth' : undefined
  return defineMiddleware(
    'rateLimit',
    async (context, next) => {
      const subject = (sources.length > 0 ? sources : [context.identity ? 'identity' : 'ip'] as const)
        .map((by) => {
          if (by.includes('.')) {
            const value = by.split('.').reduce<unknown>((inside, key) => (inside as Record<string, unknown> | null | undefined)?.[key], context.input)
            // A field that did not come is not one counter for everybody.
            if (value === undefined || value === null || value === '') return `ip:${context.ip}`
            // The same account however it is written, and never the address of a person in the cache.
            return `${by}:${new Bun.CryptoHasher('sha256').update(String(value).trim().toLowerCase()).digest('hex')}`
          }
          if (by === 'tenant' && context.identity?.tenantId) return context.identity.tenantId
          if (by === 'identity' && context.identity) return `${context.identity.tenantId ?? '-'}:${context.identity.subject}`
          return `ip:${context.ip}`
        })
        .join('|')
      const window = Math.floor(Date.now() / 1000 / options.window)
      const key = `ratelimit:${options.name ?? context.routeId}:${subject}:${window}`
      const count = await cache.global.increment(key, options.window)
      const remaining = Math.max(0, options.limit - count)
      if (count > options.limit) {
        const retryAfter = options.window - (Math.floor(Date.now() / 1000) % options.window)
        throw new FellowError('rate_limit.exceeded', 'Too many requests. Try again later.', {
          status: 429,
          details: { retryAfter },
          headers: { 'retry-after': String(retryAfter) },
        })
      }
      const response = await next()
      response.headers.set('x-ratelimit-limit', String(options.limit))
      response.headers.set('x-ratelimit-remaining', String(remaining))
      return response
    },
    phase ? { phase } : undefined,
  )
}

/**
 * For what deserves to be sure of who is there (a signature, a new password, a key): a session whose sign-in is older
 * than `seconds` gets 403 `auth.sign_in_again`, and so does a token. *Preview.*
 */
export function recentSignIn(seconds: number): Middleware {
  return defineMiddleware('recentSignIn', async ({ identity }, next) => {
    const at = identity?.signIn?.at.getTime() ?? 0
    if (identity && Date.now() - at > seconds * 1000) throw new FellowError('auth.sign_in_again', 'Sign in again to do this.', { status: 403 })
    return next()
  })
}

/** Headers applied to every Fellow response by default. */
export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
}

export interface SecurityOptions {
  /**
   * Controls iframe embedding via `Content-Security-Policy: frame-ancestors ...`.
   * - Omit (default): keeps `x-frame-options: SAMEORIGIN`.
   * - `'none'`: sends `x-frame-options: DENY` and `content-security-policy: frame-ancestors 'none'`.
   * - `'self'`: sends `x-frame-options: SAMEORIGIN` and `content-security-policy: frame-ancestors 'self'`.
   * - `string[]`: explicit allowed ancestor sources (for example `["'self'", 'https://portal.example.com']`);
   *   sends `content-security-policy: frame-ancestors ...` and omits `x-frame-options` so browsers allow those origins.
   */
  frameAncestors?: 'none' | 'self' | string[]
  /** Extra or overridden security headers applied to responses; set a header to `false` to omit a default. */
  headers?: Record<string, string | false>
}

const INVALID_CSP_TOKEN = /[\s;,\r\n\0]/
const INVALID_HEADER_VALUE = /[\r\n\0]/
const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/

/** Resolves the effective security headers for an application from `defineApp({ security })`. */
export function resolveSecurityHeaders(security?: SecurityOptions): Record<string, string> {
  const out: Record<string, string> = { ...SECURITY_HEADERS }
  if (!security) return out

  let frameDirective: string | null = null
  if (security.frameAncestors !== undefined) {
    if (security.frameAncestors === 'none') {
      out['x-frame-options'] = 'DENY'
      frameDirective = "frame-ancestors 'none'"
    } else if (security.frameAncestors === 'self') {
      out['x-frame-options'] = 'SAMEORIGIN'
      frameDirective = "frame-ancestors 'self'"
    } else if (Array.isArray(security.frameAncestors)) {
      if (security.frameAncestors.length === 0) {
        throw new Error("Fellow: security.frameAncestors in app.ts must not be empty (use 'none' to block all framing).")
      }
      const sources = security.frameAncestors.map((raw) => {
        if (typeof raw !== 'string') throw new Error('Fellow: security.frameAncestors entries must be strings.')
        const token = raw.trim()
        if (!token || INVALID_CSP_TOKEN.test(token)) {
          throw new Error(`Fellow: invalid CSP source "${raw}" in security.frameAncestors.`)
        }
        return token === 'self' ? "'self'" : token === 'none' ? "'none'" : token
      })
      delete out['x-frame-options']
      frameDirective = `frame-ancestors ${sources.join(' ')}`
    } else {
      throw new Error("Fellow: security.frameAncestors in app.ts must be 'none', 'self', or an array of CSP sources.")
    }
  }

  if (security.headers) {
    for (const [rawName, value] of Object.entries(security.headers)) {
      const name = rawName.toLowerCase()
      if (!VALID_HEADER_NAME.test(name)) throw new Error(`Fellow: invalid header name "${rawName}" in security.headers.`)
      if (value === false) {
        delete out[name]
      } else {
        if (typeof value !== 'string' || INVALID_HEADER_VALUE.test(value)) {
          throw new Error(`Fellow: invalid header value for "${rawName}" in security.headers.`)
        }
        out[name] = value
      }
    }
  }

  if (frameDirective) {
    const existing = out['content-security-policy']
    if (!existing) out['content-security-policy'] = frameDirective
    else if (!/\bframe-ancestors\b/i.test(existing)) out['content-security-policy'] = `${existing.replace(/;\s*$/, '')}; ${frameDirective}`
  }

  return out
}
