import type { z } from 'zod'
import { audit } from './audit'
import { resolveAuth } from './auth'
import { hasPermission, runWithContext, type Identity, type SessionInfo } from './context'
import { FellowError, errors, toErrorBody } from './errors'
import { SECURITY_HEADERS, clientIp, runMiddleware, type Middleware } from './middleware'
import { log } from './logger'
import { getApp } from './registry'
import { timingSafeEqual } from './session'
import { verifyTenant } from './tenants'
import { isEnabled } from './flags'
import { assertModuleAccess } from './lifecycle'
import { recordError } from './error-groups'
import { completeIdempotencyKey, releaseIdempotencyKey, reserveIdempotencyKey, type IdempotencyOptions, type Reservation } from './idempotency'
import { SpanKind, instruments, withRemoteParent, withSpan } from './telemetry'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/**
 * `'public'`: no authentication. `'authenticated'`: any verified identity (logout, "me").
 * `{ permission }`: an identity holding the permission (the default for business operations).
 */
export type RouteAccess = 'public' | 'authenticated' | { permission: string }

export interface InputSchemas {
  params?: z.ZodType
  query?: z.ZodType
  body?: z.ZodType
}

/** What every executable contract (route or page) shares. */
export interface BaseContract {
  id: string
  method: HttpMethod
  path: string
  summary?: string
  input?: InputSchemas
  access: RouteAccess
  tenant: 'required' | 'none'
  middleware?: Middleware[]
  /**
   * Audit successful executions: `true` records the contract id as the action; a string sets the action.
   * The resource id is taken from the `id` path parameter when present.
   */
  audit?: boolean | string
  /** Contextual authorization, after input validation: return false (or throw) to deny with 403. */
  authorize?: (context: { identity: Identity | null; input: Prepared['input']; request: Request }) => boolean | Promise<boolean>
  /** Feature flag that must be enabled for the tenant; otherwise the route answers 404. */
  flag?: string
  /** Honour the `Idempotency-Key` header: retries get the first response instead of running twice. */
  idempotent?: boolean | IdempotencyOptions
  /** Maximum accepted request body in bytes. Default: 1 MiB for JSON, 10 MiB for multipart. */
  maxBodyBytes?: number
  errors?: string[]
}

export interface ExecuteOptions {
  params?: Record<string, string>
  /** Pre-resolved identity. When provided (even as null) credentials in the request are ignored. */
  identity?: Identity | null
  /** Client IP reported by the server. */
  ip?: string
}

export interface Prepared {
  identity: Identity | null
  input: { params: unknown; query: unknown; body: unknown }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function parseInput(schema: z.ZodType | undefined, value: unknown, source: string): unknown {
  if (!schema) return undefined
  const result = schema.safeParse(value)
  if (!result.success) {
    throw errors.validation(
      source,
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code, message: issue.message })),
    )
  }
  return result.data
}

async function readBody(request: Request, limit?: number): Promise<unknown> {
  const contentType = request.headers.get('content-type') ?? ''
  const multipart = contentType.startsWith('multipart/form-data')
  const max = limit ?? (multipart ? 10 * 1024 * 1024 : 1024 * 1024)
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (declared > max) {
    throw new FellowError('request.too_large', `Request body exceeds ${max} bytes.`, { status: 413, details: { maxBytes: max } })
  }
  if (multipart) {
    const form = await request.formData().catch(() => {
      throw new FellowError('request.malformed_body', 'Request body is not valid multipart/form-data.', { status: 400 })
    })
    const out: Record<string, unknown> = {}
    let total = 0
    for (const [key, value] of form.entries()) {
      total += typeof value === 'string' ? value.length : (value as Blob).size
      const current = out[key]
      out[key] = current === undefined ? value : Array.isArray(current) ? [...current, value] : [current, value]
    }
    if (total > max) throw new FellowError('request.too_large', `Request body exceeds ${max} bytes.`, { status: 413, details: { maxBytes: max } })
    return out
  }
  // No body at all: the schema decides (an optional body accepts it, a required one reports the field).
  if (!contentType && request.body === null) return undefined
  if (!contentType && request.headers.get('content-length') === '0') return undefined
  if (!contentType.includes('application/json')) {
    throw new FellowError('request.unsupported_media_type', 'Request body must be application/json or multipart/form-data.', { status: 415 })
  }
  const text = await request.text()
  if (text === '') return undefined
  if (text.length > max) throw new FellowError('request.too_large', `Request body exceeds ${max} bytes.`, { status: 413, details: { maxBytes: max } })
  try {
    return JSON.parse(text)
  } catch {
    throw new FellowError('request.malformed_body', 'Request body is not valid JSON.', { status: 400 })
  }
}

function checkCsrf(request: Request, session: SessionInfo | undefined): void {
  if (!session || SAFE_METHODS.has(request.method)) return
  const token = request.headers.get('x-csrf-token') ?? request.headers.get('x-xsrf-token')
  if (!token || !timingSafeEqual(token, session.csrf)) throw errors.csrf()
}

export interface PipelineHooks<C extends BaseContract> {
  /** Runs after authentication and validation, inside the execution context. Returns the success response. */
  run(prepared: Prepared, contract: C): Promise<Response>
  /** Converts an error into a response. Default: the JSON error body. */
  onError?(error: FellowError, requestId: string): Response | Promise<Response> | undefined
}

/**
 * The Fellow request pipeline, shared by routes and pages:
 * auth → context → global and route middleware → access → tenant → CSRF → input → handler.
 */
export async function runPipeline<C extends BaseContract>(contract: C, request: Request, options: ExecuteOptions, hooks: PipelineHooks<C>): Promise<Response> {
  const requestId = request.headers.get('x-request-id')?.slice(0, 128) || crypto.randomUUID()
  const responseHeaders = new Headers()
  const finalize = (response: Response) => {
    const headers = new Headers(response.headers)
    headers.set('x-request-id', requestId)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) if (!headers.has(name)) headers.set(name, value)
    for (const [name, value] of responseHeaders) headers.append(name, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  const started = performance.now()
  return withRemoteParent(request.headers.get('traceparent'), () =>
    withSpan(`${contract.method} ${contract.path}`, { 'http.request.method': request.method, 'http.route': contract.path, 'fellow.route': contract.id, 'fellow.request_id': requestId }, async (span) => {
      const response = await execute()
      span.setAttribute('http.response.status_code', response.status)
      instruments.requests.record(performance.now() - started, { route: contract.id, status: response.status })
      return response
    }, SpanKind.SERVER),
  )

  async function execute(): Promise<Response> {
  let identity: Identity | null = null
  const ip = clientIp(request, options.ip)
  try {
    const auth = options.identity !== undefined ? { identity: options.identity } : await resolveAuth(request)
    identity = auth.identity
    const tenantId = contract.tenant === 'required' ? (identity?.tenantId ?? null) : null
    const context = { requestId, identity, tenantId, request, responseHeaders, session: 'session' in auth ? auth.session : undefined }

    const response = await runWithContext(context, () =>
      runMiddleware(
        [...getApp().middleware, ...(contract.middleware ?? [])],
        { request, requestId, identity, routeId: contract.id, ip },
        async () => {
          if (contract.access !== 'public') {
            if (!identity) throw errors.unauthenticated()
            if (contract.access !== 'authenticated' && !hasPermission(identity, contract.access.permission)) {
              throw errors.forbidden(contract.access.permission)
            }
          }
          if (contract.tenant === 'required') {
            if (!identity?.tenantId) throw errors.tenantRequired()
            await verifyTenant(identity.tenantId, request, getApp().tenancy ?? {})
            if (getApp().moduleActivation) await assertModuleAccess(contract.id.split('.')[0]!, identity.tenantId)
          }
          checkCsrf(request, context.session)
          const url = new URL(request.url)
          const input = {
            params: parseInput(contract.input?.params, options.params ?? {}, 'params'),
            query: parseInput(contract.input?.query, Object.fromEntries(url.searchParams), 'query'),
            body: contract.input?.body ? parseInput(contract.input.body, await readBody(request, contract.maxBodyBytes), 'body') : undefined,
          }
          if (contract.flag && !(await isEnabled(contract.flag))) throw new FellowError('route.not_found', 'Not found.', { status: 404 })
          if (contract.authorize && !(await contract.authorize({ identity, input, request }))) throw errors.forbidden()
          const reservation: Reservation =
            contract.idempotent && !SAFE_METHODS.has(request.method)
              ? await reserveIdempotencyKey(request, `${identity?.tenantId ?? '-'}:${identity?.subject ?? `ip:${ip}`}:${contract.id}`, input, contract.idempotent === true ? {} : contract.idempotent)
              : { kind: 'none' }
          if (reservation.kind === 'replay') return reservation.response
          let response: Response
          try {
            response = await completeIdempotencyKey(reservation, await hooks.run({ identity, input }, contract))
          } catch (cause) {
            await releaseIdempotencyKey(reservation)
            throw cause
          }
          if (contract.audit && response.status < 400) {
            const id = (input.params as { id?: unknown } | undefined)?.id
            await audit(typeof contract.audit === 'string' ? contract.audit : contract.id, {
              resource: { type: contract.id.split('.').slice(0, 2).join('.'), id: typeof id === 'string' ? id : null },
              ip,
              data: { route: contract.id, method: contract.method, status: response.status },
            })
          }
          return response
        },
      ),
    )
    return finalize(response)
  } catch (cause) {
    const error = cause instanceof FellowError ? cause : new FellowError('internal.error', 'An unexpected error occurred.', { cause })
    if (error.status >= 500) {
      log.error('request.failed', {
        requestId,
        route: contract.id,
        code: error.code,
        message: error.message,
        cause: error.cause instanceof Error ? (error.cause.stack ?? error.cause.message) : error.cause,
      })
      if (error.code === 'internal.error') await recordError(error.cause ?? error, { route: contract.id, requestId, tenantId: identity?.tenantId })
      try {
        getApp().onError?.(error.cause ?? error, { requestId, route: contract.id })
      } catch {
        // An error reporter must never break the response.
      }
    }
    if (error.status === 403 && identity?.tenantId && getApp().auditDenials !== false) {
      await runWithContext({ requestId, identity, tenantId: identity.tenantId }, () =>
        audit('access.denied', { outcome: 'denied', ip, resource: { type: 'route', id: contract.id }, data: { code: error.code, method: request.method, path: new URL(request.url).pathname } }),
      )
    }
    const custom = await hooks.onError?.(error, requestId)
    if (custom) return finalize(custom)
    // Internal details never leave the server.
    const safe = error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error
    return finalize(Response.json(toErrorBody(safe, requestId), { status: error.status, headers: error.headers }))
  }
  }
}
