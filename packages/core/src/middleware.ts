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
}

export type Next = () => Promise<Response>

export interface Middleware {
  name: string
  handle(context: MiddlewareContext, next: Next): Promise<Response>
}

/** Declares a typed middleware. It runs after authentication and before input validation and the handler. */
export function defineMiddleware(name: string, handle: Middleware['handle']): Middleware {
  return { name, handle }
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
}

/** Fixed-window rate limiting on the cache store. Responds 429 `rate_limit.exceeded` with Retry-After. */
export function rateLimit(options: RateLimitOptions): Middleware {
  return defineMiddleware('rateLimit', async (context, next) => {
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
  })
}

/** Headers applied to every Fellow response. */
export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
}
