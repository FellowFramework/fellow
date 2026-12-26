import { z } from 'zod'
import { FellowError } from './errors'

/** Environment contract of a Fellow application. Validated once, on first use. */
export const envSchema = z.object({
  DATABASE_URL: z.string().min(1).optional().describe('PostgreSQL connection URL. Must not be a superuser role.'),
  FELLOW_MIGRATE_DATABASE_URL: z
    .string()
    .min(1)
    .optional()
    .describe('PostgreSQL connection URL of the role that owns the tables, used only by the commands that change them (`fellow migrate`, `fellow restore`). The running application, in DATABASE_URL, then cannot switch off a policy or a trigger.'),
  DATABASE_DIRECT_URL: z
    .string()
    .min(1)
    .optional()
    .describe('PostgreSQL connection URL that does not go through a pooler in transaction mode, used to LISTEN and for the lock of `fellow backup --due`. Default: DATABASE_URL.'),
  FELLOW_SECRET: z
    .string()
    .min(32, 'FELLOW_SECRET must have at least 32 characters')
    .optional()
    .describe('Secret used to sign and verify access tokens (HS256).'),
  FELLOW_SECRET_PREVIOUS: z
    .string()
    .min(32)
    .optional()
    .describe('Previous FELLOW_SECRET during a rotation: still accepted to verify tokens, never used to sign.'),
  FELLOW_TRUST_PROXY: z
    .string()
    .regex(/^(?:true|false|\d+)$/, 'FELLOW_TRUST_PROXY must be true, false or the number of proxies in front of the server')
    .optional()
    .describe('Reverse proxies in front of the server that append to X-Forwarded-For: true is one, a number is that many. The client IP is read from the right of the header.'),
  FELLOW_DB_POOL_MAX: z.coerce.number().int().positive().default(10).describe('Maximum connections in the pool.'),
  FELLOW_DB_QUERY_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(0)
    .describe('Optional database query timeout in milliseconds (0 disables). Timed-out queries are canceled with query.cancel() and fail with 503 db.timeout.'),
})

export type FellowEnv = z.infer<typeof envSchema>

let cached: FellowEnv | undefined

function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== '') out[key] = value
  }
  return out
}

export function getEnv(): FellowEnv {
  if (cached) return cached
  const parsed = envSchema.safeParse(cleanEnv(process.env))
  if (!parsed.success) {
    throw new FellowError('config.invalid', 'Invalid environment configuration.', {
      details: parsed.error.issues.map((issue) => ({ variable: issue.path.join('.'), message: issue.message })),
    })
  }
  cached = parsed.data
  return cached
}

export function requireEnv<K extends keyof FellowEnv>(key: K): NonNullable<FellowEnv[K]> {
  const value = getEnv()[key]
  if (value === undefined || value === null) {
    throw new FellowError('config.missing', `Environment variable ${key} is required.`, { details: { variable: key } })
  }
  return value as NonNullable<FellowEnv[K]>
}

/** Clears the cached environment (tests only). */
export function resetEnv(): void {
  cached = undefined
}

/** Whether this process serves people: the ahead-of-time executable always does, the others say it in NODE_ENV. */
export const isProduction = (): boolean => process.env.NODE_ENV === 'production' || process.env.FELLOW_ENV === 'production'
