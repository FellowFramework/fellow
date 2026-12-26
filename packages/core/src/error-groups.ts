import { getPool } from './db'
import { redact } from './logger'
import { readableStack } from './stack-trace'

export interface ErrorGroup {
  fingerprint: string
  name: string
  message: string
  route: string | null
  location: string | null
  stack: string | null
  count: number
  last_request_id: string | null
  last_tenant_id: string | null
  first_seen: Date
  last_seen: Date
}

/** First stack frame in application code (not node_modules or the runtime): where the error was raised. */
export function errorLocation(error: Error, stack = readableStack(error.stack ?? '')): string | null {
  for (const line of stack.split('\n').slice(1)) {
    // From the root of the disk, or from the one of the project, as the maps of a build say it.
    const match = /(?:^at |\()((?:\/|[A-Za-z]:\\|(?:\.\.\/)*(?!node:|native:)[\w@~-][^():]*\/)[^():]+|app\.ts):(\d+):\d+\)?\s*$/.exec(line.trim())
    if (match && !match[1]!.includes('node_modules') && !/(?:^|\/)packages\/core\/src\//.test(match[1]!)) return `${match[1]}:${match[2]}`
  }
  return null
}

/** Messages with ids and numbers removed, so "Order 41 not found" and "Order 42 not found" group together. */
function template(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/"[^"]{1,80}"|'[^']{1,80}'/g, '<s>')
    .slice(0, 300)
}

let paused = false

/** Records nothing until the function it returns is called: errors provoked by a contract check are not incidents. */
export function pauseErrorRecording(): () => void {
  paused = true
  return () => {
    paused = false
  }
}

/**
 * Groups unexpected errors by fingerprint (error type, message template, origin and route) with counts and
 * the last request id, for `fellow errors` and `fellow diagnose`. Never throws.
 */
export async function recordError(cause: unknown, details: { route?: string; requestId?: string; tenantId?: string | null }): Promise<string | null> {
  if (paused) return null
  try {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    const stack = readableStack(error.stack ?? '')
    const location = errorLocation(error, stack)
    const message = String(redact(error.message))
    const fingerprint = new Bun.CryptoHasher('sha256').update(`${error.name}|${template(message)}|${location ?? ''}|${details.route ?? ''}`).digest('hex').slice(0, 16)
    await getPool()`
      insert into fellow_errors (fingerprint, name, message, route, location, stack, last_request_id, last_tenant_id)
      values (${fingerprint}, ${error.name}, ${message}, ${details.route ?? null}, ${location}, ${String(redact(stack)).slice(0, 8000)}, ${details.requestId ?? null}, ${details.tenantId ?? null})
      on conflict (fingerprint) do update set count = fellow_errors.count + 1, message = excluded.message, stack = excluded.stack,
        last_request_id = excluded.last_request_id, last_tenant_id = excluded.last_tenant_id, last_seen = now()`
    return fingerprint
  } catch {
    return null
  }
}

export async function listErrorGroups(options: { sinceHours?: number; limit?: number } = {}): Promise<ErrorGroup[]> {
  return (await getPool()`
    select * from fellow_errors where last_seen > now() - make_interval(hours => ${options.sinceHours ?? 24 * 7})
    order by last_seen desc limit ${Math.min(options.limit ?? 50, 500)}`) as ErrorGroup[]
}

export async function findErrorGroup(idOrRequest: string): Promise<ErrorGroup | null> {
  const [row] = (await getPool()`select * from fellow_errors where fingerprint = ${idOrRequest} or last_request_id = ${idOrRequest} limit 1`) as ErrorGroup[]
  return row ?? null
}
