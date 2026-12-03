import { computed, reactive, ref, toRaw, type ComputedRef, type Ref } from 'vue'
import { ApiError, type Client, type RouteShape } from './client'

/** Anything with Zod-like `safeParse`: the same schema used on the server. */
export interface ClientSchema {
  safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }
}

export interface Form<T extends Record<string, unknown>, O> {
  data: T
  errors: Record<string, string>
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
  const defaults = structuredClone(toRaw(initial))
  const data = reactive(structuredClone(defaults)) as T
  const errors = reactive<Record<string, string>>({})
  const processing = ref(false)
  const result = ref(null) as Ref<Routes[K]['output'] | null>
  const clearErrors = () => {
    for (const key of Object.keys(errors)) delete errors[key]
  }
  const validate = () => {
    clearErrors()
    if (!options.schema) return true
    const parsed = options.schema.safeParse(toRaw(data))
    if (parsed.success) return true
    for (const issue of parsed.error.issues) errors[issue.path.map(String).join('.') || '_'] ??= issue.message
    return false
  }
  return {
    data,
    errors,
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
