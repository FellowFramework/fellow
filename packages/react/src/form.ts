import { useCallback, useMemo, useRef, useState } from 'react'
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

export interface SetFormData<T extends Record<string, unknown>> {
  <K extends keyof T>(key: K, value: T[K]): void
  (patch: Partial<T> | ((previous: T) => T)): void
}

export interface Form<T extends Record<string, unknown>, O> {
  data: T
  setData: SetFormData<T>
  errors: Record<string, string>
  /** Stable machine-readable error code from the last `ApiError` (e.g. `auth.forbidden`, `rate_limit.exceeded`). */
  errorCode: string | null
  processing: boolean
  hasErrors: boolean
  /** Last successful result. */
  result: O | null
  /** Validates locally (when a schema is given), then submits. Resolves to the result, or null on failure. */
  submit(args?: { params?: Record<string, string> }): Promise<O | null>
  /** Validates locally without submitting. */
  validate(): boolean
  reset(): void
  clearErrors(...fields: string[]): void
}

/**
 * React form hook bound to a typed Fellow route. Errors come from the shared schema (before submitting)
 * and from the server's `validation.failed` response, keyed by field path. Other errors land in `errors._`.
 */
export function useForm<Routes extends Record<string, RouteShape>, K extends keyof Routes & string>(
  client: Client<Routes>,
  routeId: K,
  initial: NonNullable<Routes[K]['body']> & Record<string, unknown>,
  options: { schema?: ClientSchema; params?: Record<string, string>; onSuccess?: (result: Routes[K]['output']) => void } = {},
): Form<NonNullable<Routes[K]['body']> & Record<string, unknown>, Routes[K]['output']> {
  type T = NonNullable<Routes[K]['body']> & Record<string, unknown>
  const defaultsRef = useRef<T>(structuredClone(initial))
  const [data, setDataState] = useState<T>(() => structuredClone(defaultsRef.current))
  const dataRef = useRef<T>(data)
  dataRef.current = data
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [processing, setProcessing] = useState(false)
  const [result, setResult] = useState<Routes[K]['output'] | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const setData = useCallback(
    ((first: keyof T | Partial<T> | ((previous: T) => T), second?: unknown) => {
      setDataState((previous) => {
        const next =
          typeof first === 'function'
            ? first(previous)
            : typeof first === 'object' && first !== null
              ? { ...previous, ...first }
              : { ...previous, [first]: second }
        dataRef.current = next
        return next
      })
    }) as SetFormData<T>,
    [],
  )

  const clearErrors = useCallback((...fields: string[]) => {
    if (fields.length === 0) {
      setErrors({})
      setErrorCode(null)
      return
    }
    setErrors((previous) => {
      const next = { ...previous }
      for (const field of fields) delete next[field]
      return next
    })
  }, [])

  const validate = useCallback(() => {
    const schema = optionsRef.current.schema
    if (!schema) {
      setErrors({})
      setErrorCode(null)
      return true
    }
    const issues = clientIssues(schema, dataRef.current)
    if (!issues) {
      setErrors({})
      setErrorCode(null)
      return true
    }
    const next: Record<string, string> = {}
    for (const issue of issues) next[issue.path || '_'] ??= issue.message
    setErrors(next)
    setErrorCode(null)
    return false
  }, [])

  const reset = useCallback(() => {
    const fresh = structuredClone(defaultsRef.current)
    dataRef.current = fresh
    setDataState(fresh)
    setErrors({})
    setErrorCode(null)
  }, [])

  const submit = useCallback(
    async (args: { params?: Record<string, string> } = {}) => {
      if (!validate()) return null
      setProcessing(true)
      try {
        const output = await (client.call as (id: string, a: object) => Promise<Routes[K]['output']>)(routeId, {
          body: dataRef.current,
          params: args.params ?? optionsRef.current.params,
        })
        setResult(output)
        optionsRef.current.onSuccess?.(output)
        return output
      } catch (error) {
        if (error instanceof ApiError) {
          setErrorCode(error.code)
          const fields = error.fieldErrors
          setErrors(Object.keys(fields).length ? fields : { _: error.message })
          return null
        }
        throw error
      } finally {
        setProcessing(false)
      }
    },
    [client, routeId, validate],
  )

  return useMemo(
    () => ({
      data,
      setData,
      errors,
      errorCode,
      processing,
      hasErrors: Object.keys(errors).length > 0,
      result,
      validate,
      submit,
      reset,
      clearErrors,
    }),
    [data, setData, errors, errorCode, processing, result, validate, submit, reset, clearErrors],
  )
}
