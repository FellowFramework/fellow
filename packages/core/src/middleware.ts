import { cache } from './cache'
import type { Identity } from './context'
import { FellowError } from './errors'

export interface MiddlewareContext {
  request: Request
  requestId: string
  identity: Identity | null
  /** Route or page id. */
  routeId: string
  /** Client IP as reported by the server, or by X-Forwarded-For when FELLOW_TRUST_PROXY=true. */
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

export function clientIp(request: Request, serverIp?: string): string {
  if (process.env.FELLOW_TRUST_PROXY === 'true') {
    const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) return forwarded
  }
  return serverIp ?? 'unknown'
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
