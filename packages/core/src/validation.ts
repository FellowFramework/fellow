// Schema-library-neutral validation (ADR 0018). Contracts accept any Standard Schema (https://standardschema.dev):
// Zod (the default, used by generators and docs), ArkType, Valibot and others. Zod schemas get a compiled fast path.
import { z } from 'zod'

/** The Standard Schema v1 interface (types copied from the specification, as it recommends). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export declare namespace StandardSchemaV1 {
  interface Props<Input = unknown, Output = Input> {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown, options?: { readonly libraryOptions?: Record<string, unknown> }) => Result<Output> | Promise<Result<Output>>
    readonly types?: { readonly input: Input; readonly output: Output } | undefined
    /** Standard JSON Schema extension (Zod and ArkType implement it). */
    readonly jsonSchema?: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>
      readonly output: (options: { readonly target: string }) => Record<string, unknown>
    }
  }
  type Result<Output> = { readonly value: Output; readonly issues?: undefined } | { readonly issues: ReadonlyArray<Issue> }
  interface Issue {
    readonly message: string
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
  }
  type InferInput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['input']
  type InferOutput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['output']
}

/** Any schema a Fellow contract accepts: Zod, ArkType, Valibot or another Standard Schema library. */
export type Schema<Input = unknown, Output = Input> = StandardSchemaV1<Input, Output>
export type InferInput<S> = S extends StandardSchemaV1 ? StandardSchemaV1.InferInput<S> : undefined
export type InferOutput<S> = S extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<S> : undefined

/** A validation problem in the shape Fellow reports (422 `details.issues`, form errors). */
export interface ValidationIssue {
  path: string
  code: string
  message: string
}

export type ValidationResult<T = unknown> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] }

const isZod = (schema: unknown): schema is z.ZodType => typeof schema === 'object' && schema !== null && '_zod' in schema

// Zod schemas are compiled lazily, on their first validation, so defining hundreds of contracts costs nothing at
// boot. z.compile returns a clone with a generated fast path and falls back to Zod's runtime parser for anything
// it cannot model, so results are identical. Compilation uses `new Function`, hence server-side only.
const compiled = new WeakMap<z.ZodType, z.ZodType>()
let compileEnabled = process.env.FELLOW_ZOD_COMPILE !== '0'

/** Turns the compiled Zod fast path on or off (default on; `FELLOW_ZOD_COMPILE=0` disables it). For tests and benchmarks. */
export function setZodCompile(enabled: boolean): void {
  compileEnabled = enabled
}

function fastZod(schema: z.ZodType): z.ZodType {
  if (!compileEnabled) return schema
  let fast = compiled.get(schema)
  if (!fast) {
    try {
      fast = z.compile(schema)
    } catch {
      fast = schema
    }
    compiled.set(schema, fast)
  }
  return fast
}

const segment = (part: PropertyKey | { readonly key: PropertyKey }) => String(typeof part === 'object' && part !== null ? part.key : part)

/** Validates synchronously. Async schemas (async refinements) are refused: contracts must validate synchronously. */
export function validate<T = unknown>(schema: Schema, value: unknown): ValidationResult<T> {
  if (isZod(schema)) {
    const result = fastZod(schema).safeParse(value)
    if (result.success) return { ok: true, value: result.data as T }
    return { ok: false, issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code, message: issue.message })) }
  }
  const result = schema['~standard'].validate(value)
  if (result instanceof Promise) throw new TypeError(`Fellow contracts need synchronous schemas; this ${schema['~standard'].vendor} schema validated asynchronously.`)
  if (!result.issues) return { ok: true, value: result.value as T }
  return {
    ok: false,
    issues: result.issues.map((issue) => {
      const extra = issue as { code?: unknown; type?: unknown }
      const code = typeof extra.code === 'string' ? extra.code : typeof extra.type === 'string' ? extra.type : 'invalid'
      return { path: (issue.path ?? []).map(segment).join('.'), code, message: issue.message }
    }),
  }
}

/**
 * Converts a contract schema to JSON Schema (OpenAPI, MCP tools, agent context). Zod schemas represent dates as
 * ISO date-time strings. Other libraries go through the Standard JSON Schema extension; a schema without it, or one
 * its library cannot represent, becomes `{}` (any value), so documentation never blocks a working contract.
 */
export function toJsonSchema(schema: Schema, io: 'input' | 'output' = 'output'): Record<string, unknown> {
  let json: Record<string, unknown>
  if (isZod(schema)) {
    json = z.toJSONSchema(schema, {
      io,
      unrepresentable: 'any',
      override: (ctx) => {
        if (ctx.zodSchema._zod.def.type === 'date') {
          ctx.jsonSchema.type = 'string'
          ctx.jsonSchema.format = 'date-time'
        }
      },
    }) as Record<string, unknown>
  } else {
    const converter = schema['~standard'].jsonSchema
    try {
      json = converter ? { ...converter[io]({ target: 'draft-2020-12' }) } : {}
    } catch {
      json = {}
    }
  }
  delete json.$schema
  return json
}
