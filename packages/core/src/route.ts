import { validate, type InferInput, type InferOutput, type Schema } from './validation'
import { getContext, type Identity } from './context'
import { FellowError } from './errors'
import { runPipeline, type AuditOption, type BaseContract, type ExecuteOptions, type HttpMethod, type RouteAccess } from './pipeline'
import type { IdempotencyOptions } from './idempotency'
import type { Middleware } from './middleware'

export type { AuditOption, ExecuteOptions, HttpMethod, RouteAccess } from './pipeline'

type Infer<S> = InferOutput<S>
type InferIn<S> = InferInput<S>

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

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
  /** Success status code. Defaults to 200. */
  status?: number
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
  output: Infer<O>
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
      const output = validate(contract.output, result)
      if (!output.ok) {
        throw new FellowError('contract.output_invalid', 'The operation produced a response that violates its contract.', {
          cause: output.issues,
        })
      }
      const redirectStatus = getContext()?.redirectStatus
      const status = redirectStatus ?? contract.status ?? 200
      const empty = status === 204 || (REDIRECT_STATUSES.has(status) && (output.value === null || output.value === undefined))
      const response = empty ? new Response(null, { status }) : Response.json(output.value ?? null, { status })
      return { response, output: output.value }
    },
  })
}
