import { z } from 'zod'
import { FellowError } from './errors'

/** Environment contract of a Fellow application. Validated once, on first use. */
export const envSchema = z.object({
  DATABASE_URL: z.string().min(1).optional().describe('PostgreSQL connection URL. Must not be a superuser role.'),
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
  FELLOW_DB_POOL_MAX: z.coerce.number().int().positive().default(10).describe('Maximum connections in the pool.'),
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
