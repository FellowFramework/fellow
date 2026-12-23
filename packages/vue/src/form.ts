import { computed, reactive, ref, toRaw, type ComputedRef, type Ref } from 'vue'
import { ApiError, type Client, type RouteShape } from './client'

type IssuePath = ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>

/**
 * The schema used on the server, run in the browser before submitting: any Standard Schema (Zod, ArkType,
 * Valibot...) or anything with Zod-like `safeParse`. Must validate synchronously.
 */
export type ClientSchema =
  | { readonly '~standard': { validate(value: unknown): { issues?: ReadonlyArray<{ message: string; path?: IssuePath }> } | Promise<unknown> } }
  | { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }

const segment = (part: PropertyKey | { readonly key: PropertyKey }) => String(typeof part === 'object' && part !== null ? part.key : part)

/** Issues of a client-side validation, or null when the value is valid. */
export function clientIssues(schema: ClientSchema, value: unknown): { path: string; message: string }[] | null {
  if ('~standard' in schema) {
    const result = schema['~standard'].validate(value)
    if (result instanceof Promise) throw new TypeError('useForm needs a schema that validates synchronously.')
    const issues = (result as { issues?: ReadonlyArray<{ message: string; path?: IssuePath }> }).issues
    return issues ? issues.map((issue) => ({ path: (issue.path ?? []).map(segment).join('.'), message: issue.message })) : null
  }
  const parsed = schema.safeParse(value)
  return parsed.success ? null : parsed.error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message }))
}

/**
 * Copies form values, unwrapping reactive proxies at every level: `structuredClone` refuses a proxy, `toRaw` unwraps only
 * the outer one, and values taken from page props carry them inside (`{ roles: props.roles }`).
 */
function clonePlain(value: unknown): unknown {
  const raw = toRaw(value)
  if (Array.isArray(raw)) return raw.map(clonePlain)
  if (raw && typeof raw === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
    return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, clonePlain(item)]))
  }
  return structuredClone(raw)
}

export interface Form<T extends Record<string, unknown>, O> {
  data: T
  errors: Record<string, string>
  /** Stable machine-readable error code from the last `ApiError` (e.g. `auth.forbidden`, `rate_limit.exceeded`). */
  errorCode: Ref<string | null>
  processing: Ref<boolean>
  hasErrors: ComputedRef<boolean>
  /** Last successful result. */
  result: Ref<O | null>
  /** Validates locally (when a schema is given), then submits. Resolves to the result, or null on failure. */
  submit(args?: { params?: Record<string, string> }): Promise<O | null>
  /** Validates locally without submitting. */
  validate(): boolean
  reset(): void
  clearErrors(): void
}

/**
 * Form bound to a route. Errors come from the shared schema (before submitting) and from the
 * server's `validation.failed` response, keyed by field path. Other errors land in `errors._`.
 */
export function useForm<Routes extends Record<string, RouteShape>, K extends keyof Routes & string>(
  client: Client<Routes>,
  routeId: K,
  initial: NonNullable<Routes[K]['body']> & Record<string, unknown>,
  options: { schema?: ClientSchema; params?: Record<string, string>; onSuccess?: (result: Routes[K]['output']) => void } = {},
): Form<NonNullable<Routes[K]['body']> & Record<string, unknown>, Routes[K]['output']> {
  type T = NonNullable<Routes[K]['body']> & Record<string, unknown>
  const defaults = clonePlain(initial) as T
  const data = reactive(structuredClone(defaults)) as T
  const errors = reactive<Record<string, string>>({})
  const errorCode = ref<string | null>(null)
  const processing = ref(false)
  const result = ref(null) as Ref<Routes[K]['output'] | null>
  const clearErrors = () => {
    for (const key of Object.keys(errors)) delete errors[key]
    errorCode.value = null
  }
  const validate = () => {
    clearErrors()
    if (!options.schema) return true
    const issues = clientIssues(options.schema, toRaw(data))
    if (!issues) return true
    for (const issue of issues) errors[issue.path || '_'] ??= issue.message
    return false
  }
  return {
    data,
    errors,
    errorCode,
    processing,
    result,
    hasErrors: computed(() => Object.keys(errors).length > 0),
    validate,
    clearErrors,
    reset() {
      Object.assign(data, structuredClone(defaults))
      clearErrors()
    },
    async submit(args = {}) {
      if (!validate()) return null
      processing.value = true
      try {
        const output = await (client.call as (id: string, a: object) => Promise<Routes[K]['output']>)(routeId, {
          body: toRaw(data),
          params: args.params ?? options.params,
        })
        result.value = output
        options.onSuccess?.(output)
        return output
      } catch (error) {
        if (error instanceof ApiError) {
          errorCode.value = error.code
          const fields = error.fieldErrors
          if (Object.keys(fields).length) Object.assign(errors, fields)
          else errors._ = error.message
          return null
        }
        throw error
      } finally {
        processing.value = false
      }
    },
  }
}
