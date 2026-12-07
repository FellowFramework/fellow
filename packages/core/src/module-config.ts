import type { z } from 'zod'
import { FellowError } from './errors'

export interface ConfigIssue {
  variable: string
  message: string
}

export interface ModuleConfig<S extends z.ZodObject> {
  module: string
  schema: S
  /** Validated configuration. Throws `config.invalid` listing every bad variable. */
  (): z.output<S>
  /** Validates without caching; returns the problems instead of throwing. */
  check(): ConfigIssue[]
  /** Clears the cached configuration (tests only). */
  reset(): void
}

/** Treats empty string env vars (`KEY=` in `.env`) as unset so optional/defaulted fields work cleanly. */
function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== '') out[key] = value
  }
  return out
}

/**
 * Declares a module's configuration, read from environment variables.
 * Every key must start with the module prefix (`RECORDS_` for module `records`).
 * Lives in `modules/<id>/config.ts`; `fellow doctor` validates it.
 */
export function defineConfig<S extends z.ZodObject>(definition: { module: string; schema: S }): ModuleConfig<S> {
  let value: z.output<S> | undefined
  const validate = () => definition.schema.safeParse(cleanEnv(process.env))
  const issues = (): ConfigIssue[] => {
    const parsed = validate()
    return parsed.success ? [] : parsed.error.issues.map((issue) => ({ variable: issue.path.join('.'), message: issue.message }))
  }
  const read = () => {
    if (value) return value
    const parsed = validate()
    if (!parsed.success) {
      throw new FellowError('config.invalid', `Invalid configuration for module "${definition.module}".`, { details: issues() })
    }
    value = parsed.data as z.output<S>
    return value
  }
  const reset = () => {
    value = undefined
  }
  return Object.assign(read, { module: definition.module, schema: definition.schema, check: issues, reset }) as ModuleConfig<S>
}
