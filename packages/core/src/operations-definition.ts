import { z } from 'zod'
import type { Duration } from './workflow'

// No other runtime import: registry.ts, which almost everything imports, needs this file. What follows it is in operations.ts.

/** A length of time: `15m`, `24h`, `30d`. */
type Length = Extract<Duration, `${number}${'m' | 'h' | 'd'}`>

/** `operations` in `defineApp`: what the application asks of whoever keeps it running. *Preview.* */
export interface Operations {
  /**
   * Copies of the database. `fellow backup --due`, which the server's cron calls as often as you like, makes one when
   * the newest verified copy is older than `every`, verifies it, and deletes the ones it made more than `keep` ago.
   */
  backup?: { every: Length; keep: Length }
  /** What `fellow work` looks at every minute, in production. Each address in `to` gets one e-mail per episode. */
  alerts?: {
    to: string[]
    when: {
      /** There is no verified copy newer than this. Longer than `backup.every`. */
      backupOlderThan?: Length
      /** A job, in any queue, has been ready for longer than this. */
      queueWaiting?: Length
      /** Fraction of the requests of the last 15 minutes that the server failed to answer (5xx): `0.02` is 2%. */
      errorRate?: number
    }
  }
  /**
   * The command that puts a commit in production, run from the root of the application. `fellow deploy` runs it after a
   * person approves the commit; `fellow deploy --check` lets a script or a CI job ask whether somebody did.
   */
  deploy?: { run: string }
  /** Ceilings on what the application spends. */
  budget?: {
    /** What AI runs may cost each tenant in a calendar month (UTC), as the providers report it. Past it, they get 429. */
    ai?: { perTenantMonthlyUsd: number }
  }
}

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 }

export const durationMs = (duration: Length): number => Number.parseInt(duration, 10) * UNITS[duration.at(-1) as keyof typeof UNITS]

/** What is wrong with `operations`, one line per problem. The boot refuses what `fellow check` reports. */
export function checkOperations(operations: unknown): string[] {
  const duration = z.custom<Length>((value) => typeof value === 'string' && /^[1-9]\d{0,4}[mhd]$/.test(value), 'must be a whole number of minutes, hours or days, such as "15m", "24h" or "30d"')
  const schema = z.strictObject({
    backup: z.strictObject({ every: duration, keep: duration }).optional(),
    alerts: z
      .strictObject({
        to: z.array(z.email('must be an e-mail address')).min(1, 'needs an address'),
        when: z.strictObject({
          backupOlderThan: duration.optional(),
          queueWaiting: duration.optional(),
          errorRate: z.number().gt(0, 'must be a fraction above 0: 0.02 is 2%').lt(1, 'must be a fraction below 1: 0.02 is 2%').optional(),
        }),
      })
      .optional(),
    deploy: z.strictObject({ run: z.string().trim().min(1, 'needs the command') }).optional(),
    budget: z.strictObject({ ai: z.strictObject({ perTenantMonthlyUsd: z.number().positive('must be more than 0') }).optional() }).optional(),
  })
  const parsed = schema.safeParse(operations)
  if (!parsed.success) return parsed.error.issues.map((issue) => `${['operations', ...issue.path].join('.')}: ${issue.message}`)
  const { backup, alerts } = parsed.data
  const limit = alerts?.when.backupOlderThan
  return [
    ...(backup && durationMs(backup.keep) <= durationMs(backup.every) ? ['operations.backup.keep: must be longer than `every`, or a copy would leave as soon as the next one exists'] : []),
    ...(limit && !backup ? ['operations.alerts.when.backupOlderThan: needs `operations.backup`, which makes and records the copies'] : []),
    ...(limit && backup && durationMs(limit) <= durationMs(backup.every) ? ['operations.alerts.when.backupOlderThan: must be longer than `backup.every`, the age every copy reaches before the next one'] : []),
    ...(alerts && Object.values(alerts.when).every((value) => value === undefined) ? ['operations.alerts.when: names nothing to look at'] : []),
  ]
}
