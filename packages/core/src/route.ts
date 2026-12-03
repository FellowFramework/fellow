import type { z } from 'zod'
import type { Identity } from './context'
import { FellowError } from './errors'
import { runPipeline, type BaseContract, type ExecuteOptions, type HttpMethod, type RouteAccess } from './pipeline'
import type { IdempotencyOptions } from './idempotency'
import type { Middleware } from './middleware'

export type { ExecuteOptions, HttpMethod, RouteAccess } from './pipeline'

type Infer<S> = S extends z.ZodType ? z.output<S> : undefined
type InferIn<S> = S extends z.ZodType ? z.input<S> : undefined

export interface RouteContract<
  P extends z.ZodType | undefined = z.ZodType | undefined,
  Q extends z.ZodType | undefined = z.ZodType | undefined,
  B extends z.ZodType | undefined = z.ZodType | undefined,
  O extends z.ZodType = z.ZodType,
> {
  /** Globally unique, stable identifier: `<module>.<resource>.<action>`. */
  id: string
  method: HttpMethod
  /** Path in rou3 syntax, e.g. `/api/records/documents/:id`. */
  path: string
  summary?: string
  input?: { params?: P; query?: Q; body?: B }
  /** Response schema. The handler result is parsed through it, so undeclared fields never leak. */
  output: O
  access: RouteAccess
  /** `'required'` binds execution to the tenant of the verified identity. */
  tenant: 'required' | 'none'
  /** Route middleware, run after global middleware. */
  middleware?: Middleware[]
  maxBodyBytes?: number
  /** Success status code. Defaults to 200. */
  status?: number
  /** Stable codes of the domain errors this route may return. */
  errors?: string[]
  /** Audit successful executions (`true`: the route id is the action; a string sets it). Denials are always audited. */
  audit?: boolean | string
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
  }) => Promise<z.input<O>> | z.input<O>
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
  P extends z.ZodType | undefined = undefined,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  O extends z.ZodType = z.ZodType,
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
    async run({ identity, input }) {
      const result = await contract.handler({ input: input as never, identity, request })
      const output = contract.output.safeParse(result)
      if (!output.success) {
        throw new FellowError('contract.output_invalid', 'The operation produced a response that violates its contract.', {
          cause: output.error,
        })
      }
      const status = contract.status ?? 200
      return status === 204 ? new Response(null, { status }) : Response.json(output.data ?? null, { status })
    },
  })
}
