import { validate, type Schema, type ValidationIssue } from './validation'
import { audit, record } from './audit'
import { resolveAuth } from './auth'
import { assertAccess, runWithContext, type Identity, type SessionInfo } from './context'
import { transaction } from './db'
import { FellowError, errors, toErrorBody } from './errors'
import { answerHead } from './head'
import { clientIp, resolveSecurityHeaders, runMiddleware, type Middleware } from './middleware'
import { log } from './logger'
import { getApp } from './registry'
import { readableStack } from './stack-trace'
import { timingSafeEqual } from './session'
import { verifyTenant } from './tenants'
import { isEnabled } from './flags'
import { assertModuleAccess, assertModuleEnabled } from './lifecycle'
import { recordError } from './error-groups'
import { completeIdempotencyKey, onceInTransaction, releaseIdempotencyKey, reserveIdempotencyKey, type IdempotencyOptions, type Reservation } from './idempotency'
import { SpanKind, instruments, withRemoteParent, withSpan } from './telemetry'
import { recordMetric } from './metrics'
import { countRequest } from './operations'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/**
 * `'public'`: no authentication. `'authenticated'`: any verified identity (logout, "me").
 * `{ permission }`: an identity holding the permission (the default for business operations).
 */
export type RouteAccess = 'public' | 'authenticated' | { permission: string }

export interface InputSchemas {
  params?: Schema
  query?: Schema
  body?: Schema
}

export type AuditOption<O = unknown> =
  | boolean
  | string
  | {
      action?: string
      /** Extracts the audited resource id from the validated output and input. Defaults to `input.params.id` then `output.id`. */
      resourceId?: (output: O, input: Prepared['input']) => string | number | null | undefined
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
  /**
   * `'external'`: third-party signed webhook. Skips Fellow's `Authorization` parsing, accepts any `content-type`,
   * enforces `maxBodyBytes`, and delivers the exact `rawBody` string (plus an unconsumed `request`) to the handler.
   * Requires `access: 'public'` and `tenant: 'none'`; satisfies `FW-ROUTE-005` without `input.body`.
   */
  signature?: 'external'
  middleware?: Middleware[]
  /**
   * Audit successful executions: `true` records the contract id as the action; a string sets the action;
   * an object can also customize `resourceId`. When omitted, the resource id is taken from `input.params.id`
   * and falls back to `output.id` (for creation routes).
   */
  audit?: AuditOption
  /** Contextual authorization, after input validation: return false (or throw) to deny with 403. */
  authorize?: (context: { identity: Identity | null; input: Prepared['input']; request: Request }) => boolean | Promise<boolean>
  /** Feature flag that must be enabled for the tenant; otherwise the route answers 404. */
  flag?: string
  /** Honour the `Idempotency-Key` header: retries get the first response instead of running twice. */
  idempotent?: boolean | IdempotencyOptions
  /**
   * The handler runs in one transaction, with what the contract adds to it: its `audit`, and the answer kept for a retry
   * (`idempotent`). All of it is saved, or nothing is. Not for a handler that waits for another service: a connection and
   * the rows it changed would wait too. *Preview.*
   */
  atomic?: boolean
  /** Maximum accepted request body in bytes. Default: 1 MiB for JSON/raw, 10 MiB for multipart. */
  maxBodyBytes?: number
  /** Maximum fields and files in a multipart body. Default: 1000. More answers 413 `request.too_many_parts`. */
  maxFormParts?: number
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
  /** Exact raw request body when `signature: 'external'` is declared on the contract. */
  rawBody?: string
  /** Request passed to the handler (rebuilt with an unconsumed body for `signature: 'external'`). */
  request: Request
}

const warnedOrphans = new Set<string>()
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i

export function parseInput(schema: Schema | undefined, value: unknown, source: string): unknown {
  if (!schema) return undefined
  const result = validate(schema, value)
  if (!result.ok) throw errors.validation(source, result.issues)
  return result.value
}

/**
 * The 422 for a refusal of the database that is about the characters somebody sent. Undefined when it is not. PostgreSQL
 * keeps no NUL in `text` (22021) or `jsonb` (22P05), and no half of a surrogate pair in `jsonb` (22P02).
 */
function unstorableText(cause: unknown, input: Prepared['input'] | undefined): FellowError | undefined {
  if (!input || !/^22(?:021|P05|P02)$/.test(String((cause as { errno?: unknown } | null)?.errno))) return undefined
  const issues: ValidationIssue[] = []
  const look = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (value.includes('\u0000') || !value.isWellFormed()) issues.push({ path, code: 'invalid_format', message: 'Text with a character that cannot be stored.' })
    } else if (value && typeof value === 'object' && !(value instanceof Blob)) {
      for (const [key, item] of Object.entries(value)) {
        look(key, path)
        look(item, path ? `${path}.${key}` : key)
      }
    }
  }
  for (const source of ['params', 'query', 'body'] as const) {
    look(input[source], '')
    if (issues.length > 0) return errors.validation(source, issues)
  }
  return undefined
}

const bodyTooLarge = (max: number) => new FellowError('request.too_large', `Request body exceeds ${max} bytes.`, { status: 413, details: { maxBytes: max } })

/**
 * Reads the whole body, stopping as soon as it passes `max`. A chunked body declares no length, so the header alone
 * cannot refuse it: it is counted while it arrives, never held in memory first.
 */
async function readBytes(request: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get('content-length')
  if (Number(declared ?? 0) > max) throw bodyTooLarge(max)
  if (!request.body) return new Uint8Array()
  if (declared !== null && !request.headers.has('transfer-encoding')) {
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > max) throw bodyTooLarge(max)
    return bytes
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      throw bodyTooLarge(max)
    }
    chunks.push(value)
  }
  return new Uint8Array(Bun.concatArrayBuffers(chunks))
}

async function readRawBody(request: Request, limit?: number): Promise<{ rawText: string; buffer: ArrayBuffer }> {
  const bytes = await readBytes(request, limit ?? 1024 * 1024)
  return { rawText: new TextDecoder().decode(bytes), buffer: bytes.buffer }
}

/** Far more than a form sends; a 10 MB body of empty parts carries almost 200,000. `maxFormParts` raises it for a route. */
const MAX_FORM_PARTS = 1000

async function readForm(request: Request, contentType: string, maxBytes: number, maxParts: number): Promise<Record<string, unknown>> {
  const bytes = await readBytes(request, maxBytes)
  const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData().catch(() => {
    throw new FellowError('request.malformed_body', 'Request body is not valid multipart/form-data.', { status: 400 })
  })
  const fields = new Map<string, unknown>()
  let parts = 0
  for (const [key, value] of form.entries()) {
    if (++parts > maxParts) throw new FellowError('request.too_many_parts', `Form has more than ${maxParts} fields and files.`, { status: 413, details: { maxParts } })
    const current = fields.get(key)
    // One array per name, appended in place: copying it for every part would take time with the square of their number.
    if (Array.isArray(current)) current.push(value)
    else fields.set(key, fields.has(key) ? [current, value] : value)
  }
  return Object.fromEntries(fields)
}

async function readBody(request: Request, limits: { maxBodyBytes?: number; maxFormParts?: number }): Promise<unknown> {
  const contentType = request.headers.get('content-type') ?? ''
  if (contentType.startsWith('multipart/form-data')) {
    return readForm(request, contentType, limits.maxBodyBytes ?? 10 * 1024 * 1024, limits.maxFormParts ?? MAX_FORM_PARTS)
  }
  const max = limits.maxBodyBytes ?? 1024 * 1024
  if (Number(request.headers.get('content-length') ?? 0) > max) throw bodyTooLarge(max)
  // No body at all: the schema decides (an optional body accepts it, a required one reports the field).
  if (!contentType && request.body === null) return undefined
  if (!contentType && request.headers.get('content-length') === '0') return undefined
  if (!JSON_CONTENT_TYPE.test(contentType)) {
    throw new FellowError('request.unsupported_media_type', 'Request body must be application/json or multipart/form-data.', { status: 415 })
  }
  const text = new TextDecoder().decode(await readBytes(request, max))
  if (text === '') return undefined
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

export type PipelineRunResult = Response | { response: Response; output?: unknown }

export interface PipelineHooks<C extends BaseContract> {
  /** Runs after authentication and validation, inside the execution context. Returns the success response (or response + validated output). */
  run(prepared: Prepared, contract: C): Promise<PipelineRunResult>
  /** Converts an error into a response. Default: the JSON error body. */
  onError?(error: FellowError, requestId: string): Response | undefined | Promise<Response | undefined>
}

/**
 * The Fellow request pipeline, shared by routes and pages:
 * auth → context → global and route middleware → access → tenant → CSRF → input → handler.
 */
export async function runPipeline<C extends BaseContract>(contract: C, request: Request, options: ExecuteOptions, hooks: PipelineHooks<C>): Promise<Response> {
  const requestId = request.headers.get('x-request-id')?.slice(0, 128) || crypto.randomUUID()
  const responseHeaders = new Headers()
  const ownHeaders = new Headers()
  const finalize = (response: Response, answered = true) => {
    const headers = new Headers(response.headers)
    headers.set('x-request-id', requestId)
    for (const [name, value] of Object.entries(resolveSecurityHeaders(getApp().security))) if (!headers.has(name)) headers.set(name, value)
    for (const [name, value] of responseHeaders) headers.append(name, value)
    // What was answered to somebody is theirs: a cache on the way keeps no copy, and the browser asks again.
    if (!headers.has('cache-control') && (contract.access !== 'public' || state.identity || headers.has('set-cookie'))) headers.set('cache-control', 'private, no-cache')
    if (answered && response.status < 400) for (const [name, value] of ownHeaders) headers.set(name, value)
    return answerHead(request, new Response(response.body, { status: response.status, statusText: response.statusText, headers }))
  }

  const state: { identity: Identity | null; input?: Prepared['input'] } = { identity: null }
  const started = performance.now()
  return withRemoteParent(request.headers.get('traceparent'), () =>
    withSpan(`${contract.method} ${contract.path}`, { 'http.request.method': request.method, 'http.route': contract.path, 'fellow.route': contract.id, 'fellow.request_id': requestId }, async (span) => {
      const response = await execute()
      const elapsed = performance.now() - started
      span.setAttribute('http.response.status_code', response.status)
      instruments.requests.record(elapsed, { route: contract.id, status: response.status })
      recordMetric('requests', elapsed, { error: response.status >= 500 })
      countRequest(response.status >= 500)
      return response
    }, SpanKind.SERVER),
  )

  async function execute(): Promise<Response> {
  const ip = clientIp(request, options.ip)
  const rawParams: Record<string, string> = options.params ?? {}
  try {
    const trailingSlash = getApp().trailingSlash ?? 'ignore'
    if (trailingSlash !== 'ignore' && (request.method === 'GET' || request.method === 'HEAD')) {
      const reqUrl = new URL(request.url)
      if (trailingSlash === 'strip' && reqUrl.pathname.length > 1 && reqUrl.pathname.endsWith('/')) {
        const target = `${reqUrl.pathname.replace(/\/+$/, '') || '/'}${reqUrl.search}`
        return finalize(new Response(null, { status: 301, headers: { location: target } }))
      }
      if (
        trailingSlash === 'add' &&
        (contract as { kind?: string }).kind === 'page' &&
        !reqUrl.pathname.endsWith('/') &&
        !/\.[^/]+$/.test(reqUrl.pathname)
      ) {
        return finalize(new Response(null, { status: 301, headers: { location: `${reqUrl.pathname}/${reqUrl.search}` } }))
      }
    }

    const external = contract.signature === 'external'
    const allMiddleware = [...getApp().middleware, ...(contract.middleware ?? [])]
    const beforeAuth = allMiddleware.filter((entry) => entry.phase === 'before-auth')
    const afterAuth = allMiddleware.filter((entry) => !entry.phase || entry.phase === 'after-auth')
    const afterInput = allMiddleware.filter((entry) => entry.phase === 'after-input')

    const response = await runMiddleware(
      beforeAuth,
      { request, requestId, identity: null, routeId: contract.id, ip, params: rawParams },
      async () => {
        const auth =
          options.identity !== undefined
            ? { identity: options.identity }
            : external
              ? { identity: null }
              : await resolveAuth(request, { ip })
        const identity = (state.identity = auth.identity)
        const tenantId = contract.tenant === 'required' ? (identity?.tenantId ?? null) : null
        const context = { requestId, identity, tenantId, request, responseHeaders, ownHeaders, session: 'session' in auth ? auth.session : undefined }

        return runWithContext(context, () =>
          runMiddleware(
            afterAuth,
            { request, requestId, identity, routeId: contract.id, ip, params: rawParams },
            async () => {
          assertAccess(identity, contract.access)
          const moduleId = contract.id.split('.')[0]!
          if (getApp().moduleActivation && !warnedOrphans.has(contract.id) && !getApp().modules.some((module) => module.id === moduleId)) {
            // Without this the route answers 404 like an inactive module, and nothing says why (`fellow check`: FW-ROUTE-001).
            warnedOrphans.add(contract.id)
            log.warn('route.module_unknown', { route: contract.id, module: moduleId, hint: 'A route id must start with the id of the module that owns it.' })
          }
          if (contract.tenant === 'required') {
            if (!identity?.tenantId) throw errors.tenantRequired()
            await verifyTenant(identity.tenantId, request, getApp().tenancy ?? {})
            if (getApp().moduleActivation) await assertModuleAccess(moduleId, identity.tenantId)
          } else if (getApp().moduleActivation) {
            await assertModuleEnabled(moduleId)
          }
          checkCsrf(request, context.session)
          const url = new URL(request.url)
          let rawBody: string | undefined
          let handlerRequest = request
          let parsedBody: unknown
          if (external) {
            const { rawText, buffer } = await readRawBody(request, contract.maxBodyBytes)
            rawBody = rawText
            // Rebuild a fresh Request with an unconsumed copy of the bytes so both `rawBody` and `request.text()` work.
            handlerRequest = SAFE_METHODS.has(request.method)
              ? request
              : new Request(request.url, { method: request.method, headers: request.headers, body: buffer })
            if (contract.input?.body) {
              let json: unknown
              if (rawText !== '') {
                try {
                  json = JSON.parse(rawText)
                } catch {
                  throw new FellowError('request.malformed_body', 'Request body is not valid JSON.', { status: 400 })
                }
              }
              parsedBody = parseInput(contract.input.body, json, 'body')
            }
          } else {
            parsedBody = contract.input?.body ? parseInput(contract.input.body, await readBody(request, contract), 'body') : undefined
          }
          const input = (state.input = {
            params: parseInput(contract.input?.params, rawParams, 'params'),
            query: parseInput(contract.input?.query, Object.fromEntries(url.searchParams), 'query'),
            body: parsedBody,
          })
          const validatedParams =
            input.params && typeof input.params === 'object' ? (input.params as Record<string, unknown>) : rawParams
          return runMiddleware(
            afterInput,
            { request: handlerRequest, requestId, identity, routeId: contract.id, ip, params: validatedParams, input },
            async () => {
              if (contract.flag && !(await isEnabled(contract.flag))) throw new FellowError('route.not_found', 'Not found.', { status: 404 })
              if (contract.authorize && !(await contract.authorize({ identity, input, request: handlerRequest }))) throw errors.forbidden()
              const run = async (): Promise<{ response: Response; output?: unknown }> => {
                const ran = await hooks.run({ identity, input, rawBody, request: handlerRequest }, contract)
                return ran instanceof Response ? { response: ran } : ran
              }
              const recordAudit = async (response: Response, output: unknown) => {
                if (!contract.audit || response.status >= 400) return
                const auditCfg = typeof contract.audit === 'object' ? contract.audit : undefined
                const action = typeof contract.audit === 'string' ? contract.audit : auditCfg?.action ?? contract.id
                const rawId = auditCfg?.resourceId
                  ? auditCfg.resourceId(output, input)
                  : (input.params as { id?: unknown } | undefined)?.id ??
                    (output && typeof output === 'object' ? (output as { id?: unknown }).id : undefined)
                const resourceId = typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : null
                const resource = { type: contract.id.split('.').slice(0, 2).join('.'), id: resourceId }
                await record(action, { resource, ip, data: { route: contract.id, method: contract.method, status: response.status } }, true)
              }
              const scope = `${identity?.tenantId ?? '-'}:${identity?.subject ?? `ip:${ip}`}:${contract.id}`
              const idempotent = SAFE_METHODS.has(request.method) || !contract.idempotent ? null : contract.idempotent === true ? {} : contract.idempotent
              if (contract.atomic) {
                let refused: Response | undefined
                const once = async () => {
                  const { response, output } = await run()
                  // An answer that says it failed undoes what the handler wrote, as an error does.
                  if (response.status >= 400) throw (refused = response)
                  await recordAudit(response, output)
                  return response
                }
                try {
                  return await transaction(() => (idempotent ? onceInTransaction(request, scope, input, idempotent, once) : once()))
                } catch (cause) {
                  if (refused && cause === refused) return refused
                  throw cause
                }
              }
              const reservation: Reservation = idempotent ? await reserveIdempotencyKey(request, scope, input, idempotent) : { kind: 'none' }
              if (reservation.kind === 'replay') return reservation.response
              let ran: Awaited<ReturnType<typeof run>>
              try {
                ran = await run()
                ran.response = await completeIdempotencyKey(reservation, ran.response)
              } catch (cause) {
                await releaseIdempotencyKey(reservation)
                throw cause
              }
              await recordAudit(ran.response, ran.output)
              return ran.response
            },
          )
        },
      ),
        )
      },
    )
    return finalize(response)
  } catch (cause) {
    const error = cause instanceof FellowError ? cause : (unstorableText(cause, state.input) ?? new FellowError('internal.error', 'An unexpected error occurred.', { cause }))
    if (error.status >= 500) {
      log.error('request.failed', {
        requestId,
        route: contract.id,
        code: error.code,
        message: error.message,
        cause: error.cause instanceof Error ? (readableStack(error.cause.stack ?? '') || `${error.cause.name}: ${error.cause.message}`) : error.cause,
      })
      if (error.code === 'internal.error') await recordError(error.cause ?? error, { route: contract.id, requestId, tenantId: state.identity?.tenantId })
      try {
        getApp().onError?.(error.cause ?? error, { requestId, route: contract.id })
      } catch {
        // An error reporter must never break the response.
      }
    }
    if (error.status === 403 && state.identity?.tenantId && getApp().auditDenials !== false) {
      const deniedIdentity = state.identity
      await runWithContext({ requestId, identity: deniedIdentity, tenantId: deniedIdentity.tenantId }, () =>
        audit('access.denied', { outcome: 'denied', ip, resource: { type: 'route', id: contract.id }, data: { code: error.code, method: request.method, path: new URL(request.url).pathname } }),
      )
    }
    const custom = await hooks.onError?.(error, requestId)
    if (custom) return finalize(custom, false)
    // Internal details never leave the server.
    const safe = error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error
    return finalize(Response.json(toErrorBody(safe, requestId), { status: error.status, headers: error.headers }), false)
  }
  }
}
