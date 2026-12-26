export const FELLOW_VERSION = '1.0.0-beta.16'

/** The oldest Bun this release runs on. Older ones are refused by the CLI and at server boot (ADR 0043). */
export const BUN_MINIMUM = '1.5.0'

/** Whether a Bun version (`Bun.version`) is at least `BUN_MINIMUM`. Compares the numbers only, so a canary of a newer line passes. */
export function bunIsSupported(version: string): boolean {
  const parse = (text: string) => text.split('-')[0]!.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const have = parse(version)
  const need = parse(BUN_MINIMUM)
  for (let index = 0; index < 3; index++) {
    if ((have[index] ?? 0) !== (need[index] ?? 0)) return (have[index] ?? 0) > (need[index] ?? 0)
  }
  return true
}

/** The oldest PostgreSQL this release runs on. An older server is refused by `fellow migrate`, `fellow work` and `/__fellow/ready` (ADR 0063). */
export const POSTGRESQL_MINIMUM = 19

/** Whether what a server says of itself (`server_version`: `19.0 (Debian 19.0-1)`, `20devel`) is at least `POSTGRESQL_MINIMUM`. */
export const postgresqlIsSupported = (version: string): boolean => Number.parseInt(version, 10) >= POSTGRESQL_MINIMUM
