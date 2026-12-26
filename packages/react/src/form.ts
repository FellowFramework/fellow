import type { AppTypes } from '@fellowframework/core/contracts'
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

type Empty = '' | null | undefined

/** An application says that its forms are strict in `AppTypes`. The others have the types that forms always had. */
type Chosen<Strict, Open> = AppTypes extends { strictForms: true } ? Strict : Open

/** What a form may start from: each field of the contract with a value, or empty, and fields of its own. */
export type FormInitial<Body> = Chosen<{ [K in keyof Body]: Body[K] | Empty }, Body & Record<string, unknown>>

type Held<Value, Start> = Value | ('' extends Start ? '' : never) | (null extends Start ? '' | null : never) | (undefined extends Start ? '' | undefined : never)

/**
 * What a form holds: the fields of the contract with their types, and the ones `initial` adds. A field that starts empty
 * may be empty while somebody fills it, whatever its type. When nothing is known of `initial` (a cast, or type arguments
 * without it), the types are the ones of the contract, and other names are `unknown`.
 */
export type FormFields<Body, Initial> = Chosen<
  [Initial] extends [never]
    ? Body & Record<string, unknown>
    : [FormInitial<Body>] extends [Initial]
      ? Body & Record<string, unknown>
      : Body extends unknown
        ? { [K in keyof Body]: Held<Body[K], K extends keyof Initial ? Initial[K] : never> } & { [K in Exclude<keyof Initial, keyof Body>]: Initial[K] extends string ? string : Initial[K] }
        : never,
  Body & Record<string, unknown>
>

/** What the form sends: a field that started as `null` and has no text is `null`, because an input gives `''` when it is cleared. */
export function formBody(data: object, defaults: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => {
    const first = (defaults as Record<string, unknown>)[key]
    if (value === '' && first === null) return [key, null]
    return [key, isGroup(value) && isGroup(first) ? formBody(value, first) : value]
  }))
}

/** Fields inside a field, as `address.number`. The items of a list come and go, and have no start of their own. */
const isGroup = (value: unknown): value is object => !!value && Object.getPrototypeOf(value) === Object.prototype

export interface FormOptions<Output> {
  schema?: ClientSchema
  params?: Record<string, string>
  onSuccess?: (result: Output) => void
}

export interface SetFormData<T extends object> {
  <K extends keyof T>(key: K, value: T[K]): void
  (patch: Partial<T> | ((previous: T) => T)): void
}

export interface Form<T extends object, O> {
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
export function useForm<Routes extends Record<string, RouteShape>, K extends keyof Routes & string, Initial extends FormInitial<NonNullable<Routes[K]['body']>> = FormInitial<NonNullable<Routes[K]['body']>>>(
  client: Client<Routes>,
  routeId: K,
  initial: Initial,
  options?: FormOptions<Routes[K]['output']>,
): Form<FormFields<NonNullable<Routes[K]['body']>, Initial>, Routes[K]['output']>
export function useForm(client: Client<Record<string, RouteShape>>, routeId: string, initial: object, options: FormOptions<unknown> = {}): Form<Record<string, unknown>, unknown> {
  type T = Record<string, unknown>
  const defaultsRef = useRef<T>(structuredClone(initial) as T)
  const [data, setDataState] = useState<T>(() => structuredClone(defaultsRef.current))
  const dataRef = useRef<T>(data)
  dataRef.current = data
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [processing, setProcessing] = useState(false)
  const [result, setResult] = useState<unknown>(null)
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
    const issues = clientIssues(schema, formBody(dataRef.current, defaultsRef.current))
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
        const output = await (client.call as (id: string, args: object) => Promise<unknown>)(routeId, {
          body: formBody(dataRef.current, defaultsRef.current),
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
