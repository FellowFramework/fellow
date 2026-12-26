import type { Arrived } from './as-json'
import { validate, type InferInput, type InferOutput, type Schema } from './validation'
import { getContext, type Identity } from './context'
import { FellowError } from './errors'
import { renderErrorPage } from './page'
import { runPipeline, type AuditOption, type BaseContract, type ExecuteOptions, type HttpMethod, type RouteAccess } from './pipeline'
import type { IdempotencyOptions } from './idempotency'
import type { Middleware } from './middleware'

export type { AuditOption, ExecuteOptions, HttpMethod, RouteAccess } from './pipeline'

type Infer<S> = InferOutput<S>
type InferIn<S> = InferInput<S>

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NON_HTML_PREFIXES = /^\/(?:api|_fellow|__fellow)(?:\/|$)/

export interface RouteContract<
  P extends Schema | undefined = Schema | undefined,
  Q extends Schema | undefined = Schema | undefined,
  B extends Schema | undefined = Schema | undefined,
  O extends Schema = Schema,
> {
  /** Globally unique, stable identifier: `<module>.<resource>.<action>`. */
  id: string
  method: HttpMethod
  /** Path in rou3 syntax, e.g. `/api/records/documents/:id`. */
  path: string
  summary?: string
  input?: { params?: P; query?: Q; body?: B }
  /** Response schema (any Standard Schema). The handler result is parsed through it, so undeclared fields never leak. */
  output: O
  access: RouteAccess
  /** `'required'` binds execution to the tenant of the verified identity. */
  tenant: 'required' | 'none'
  /**
   * `'external'`: third-party signed webhook. Skips Fellow's `Authorization` parsing, accepts any `content-type`,
   * and delivers the exact `rawBody` string (plus an unconsumed `request`) to the handler.
   */
  signature?: 'external'
  /** Route middleware, run after global middleware. */
  middleware?: Middleware[]
  maxBodyBytes?: number
  /** Maximum fields and files in a multipart body. Default: 1000. */
  maxFormParts?: number
  /** Success status code. Defaults to 200. */
  status?: number
  /**
   * Custom response `Content-Type` for non-JSON routes (e.g. `'application/xml; charset=utf-8'` for `/sitemap.xml`
   * or `'text/plain; charset=utf-8'` for `/robots.txt`). Strings and `Uint8Array` outputs are written directly
   * without JSON serialization, and `fellow openapi` emits this exact media type. With a type that is not JSON the
   * handler may also return a `Response` (`output: z.instanceof(Response)`), such as `toSseResponse()` of an AI agent.
   */
  contentType?: string
  /** Stable codes of the domain errors this route may return. */
  errors?: string[]
  /**
   * Audit successful executions (`true`: the route id is the action; a string sets it; an object may also customize `resourceId`).
   * The resource id defaults to `input.params.id` and falls back to `output.id` on creation routes. Denials are always audited.
   */
  audit?: AuditOption<Infer<O>>
  /** Contextual authorization after validation (ownership, state): return false to deny with 403. */
  authorize?: (args: { input: { params: Infer<P>; query: Infer<Q>; body: Infer<B> }; identity: Identity | null; request: Request }) => boolean | Promise<boolean>
  /** Feature flag (`defineFlag`) that must be on for the tenant; otherwise the route answers 404. */
  flag?: string
  /** Honour the `Idempotency-Key` header: a retried request gets the first response instead of running again. */
  idempotent?: boolean | IdempotencyOptions
  /**
   * The handler runs in one transaction, with what the contract adds to it: its `audit`, and the answer kept for a retry
   * (`idempotent`). All of it is saved, or nothing is, and an answer from 400 on saves nothing. What is inside
   * `runAsTenant()` has a transaction of its own: send it to the other tenant in a job. Not for a handler that waits for
   * another service: a connection and the rows it changed would wait too. *Preview.*
   */
  atomic?: boolean
  handler: (args: {
    input: { params: Infer<P>; query: Infer<Q>; body: Infer<B> }
    identity: Identity | null
    request: Request
    /** Exact raw request body when `signature: 'external'` is declared on the contract. */
    rawBody?: string
  }) => Promise<InferIn<O>> | InferIn<O>
}

/** Types of a route as seen by clients. */
export interface RouteTypes<P, Q, B, O> {
  params: InferIn<P>
  query: InferIn<Q>
  body: InferIn<B>
  output: Arrived<Infer<O>>
}

export interface FellowRoute<P = unknown, Q = unknown, B = unknown, O = unknown> {
  /** Nitro/h3 compatible event handler. */
  (event: { req: Request & { ip?: string }; context?: { params?: Record<string, string> } }): Promise<Response>
  contract: RouteContract
  /** Phantom type carrier for clients (`@fellowframework/vue`). Never set at runtime. */
  readonly __types?: RouteTypes<P, Q, B, O>
}

/**
 * Declares an HTTP operation as an explicit contract. The returned value is a
 * Nitro handler, so Nitro keeps doing the routing while Fellow enforces
 * authentication, authorization, tenant binding, CSRF and input/output validation.
 */
export function defineRoute<
  P extends Schema | undefined = undefined,
  Q extends Schema | undefined = undefined,
  B extends Schema | undefined = undefined,
  O extends Schema = Schema,
>(contract: RouteContract<P, Q, B, O>): FellowRoute<P, Q, B, O> {
  const erased = contract as unknown as RouteContract
  const handler = ((event) =>
    executeRoute(erased, event.req, { params: event.context?.params, ip: event.req.ip })) as FellowRoute<P, Q, B, O>
  handler.contract = erased
  return handler
}

/** Runs the full Fellow pipeline for a route. Framework-agnostic: takes a web `Request`, returns a `Response`. */
export function executeRoute(contract: RouteContract, request: Request, options: ExecuteOptions = {}): Promise<Response> {
  return runPipeline(contract as BaseContract & RouteContract, request, options, {
    async run({ identity, input, rawBody, request: handlerRequest }) {
      const result = await contract.handler({ input: input as never, identity, request: handlerRequest, ...(rawBody !== undefined && { rawBody }) })
      if ((result as unknown) instanceof Response) {
        const ready = result as unknown as Response
        // Only a route that declares another format may answer with a Response of its own (a stream, bytes): there is no
        // schema to skip. Anywhere else its content would escape the contract, or be lost: `z.any()` turns it into `{}`.
        if (contract.contentType && !contract.contentType.toLowerCase().includes('json')) {
          if (!ready.headers.has('content-type')) ready.headers.set('content-type', contract.contentType)
          return { response: ready }
        }
        throw new FellowError('contract.output_invalid', 'The operation returned a Response instead of its output.', {
          cause: `Route "${contract.id}" returned a Response. Return the value of \`output\`; for another format (stream, image, CSV) declare \`contentType\` on the route; use redirect() for a redirect and appendResponseHeader() for headers.`,
        })
      }
      const output = validate(contract.output, result)
      if (!output.ok) {
        throw new FellowError('contract.output_invalid', 'The operation produced a response that violates its contract.', {
          cause: output.issues,
        })
      }
      const redirectStatus = getContext()?.redirectStatus
      const status = redirectStatus ?? contract.status ?? 200
      const empty = status === 204 || (REDIRECT_STATUSES.has(status) && (output.value === null || output.value === undefined))
      let response: Response
      if (empty) {
        response = new Response(null, { status })
      } else if (contract.contentType) {
        const headers = { 'content-type': contract.contentType }
        const value = output.value
        if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
          response = new Response(value as BodyInit, { status, headers })
        } else if (typeof value === 'string') {
          response = new Response(value, { status, headers })
        } else if (contract.contentType.toLowerCase().includes('json')) {
          response = new Response(JSON.stringify(value ?? null), { status, headers })
        } else {
          response = new Response(String(value ?? ''), { status, headers })
        }
      } else {
        response = Response.json(output.value ?? null, { status })
      }
      return { response, output: output.value }
    },
    async onError(error) {
      // Non-API GET/HEAD routes (such as catch-all or short-link redirects) render the HTML 404 page
      // when a browser visits them with Accept: text/html, matching nitro-error.ts.
      if (error.status !== 404) return undefined
      if (request.method !== 'GET' && request.method !== 'HEAD') return undefined
      if (!(request.headers.get('accept') ?? '').includes('text/html')) return undefined
      const pathname = new URL(request.url).pathname
      if (NON_HTML_PREFIXES.test(pathname)) return undefined
      if (request.headers.has('x-inertia')) {
        return new Response(null, { status: 409, headers: { 'x-inertia-location': request.url } })
      }
      const response = await renderErrorPage(request, pathname, 404, error.code, error.message)
      response.headers.set('vary', 'Accept, X-Inertia')
      return request.method === 'HEAD' ? new Response(null, { status: 404, headers: response.headers }) : response
    },
  })
}
