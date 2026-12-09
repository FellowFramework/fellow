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

export interface RateLimitOptions {
  /** Maximum requests per window. */
  limit: number
  /** Window length in seconds. */
  window: number
  /** What a counter is attached to. Default: the identity when authenticated, otherwise the IP. */
  by?: 'identity' | 'ip' | 'tenant'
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
  const phase: MiddlewarePhase | undefined = (options.beforeAuth ?? options.by === 'ip') ? 'before-auth' : undefined
  return defineMiddleware(
    'rateLimit',
    async (context, next) => {
      const by = options.by ?? (context.identity ? 'identity' : 'ip')
      const subject =
        by === 'tenant'
          ? (context.identity?.tenantId ?? `ip:${context.ip}`)
          : by === 'identity' && context.identity
            ? `${context.identity.tenantId ?? '-'}:${context.identity.subject}`
            : `ip:${context.ip}`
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
