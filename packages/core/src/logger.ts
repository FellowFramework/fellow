import { getContext } from './context'

type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const SENSITIVE_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|credential|private[-_]?key|csrf|session[-_]?id/i
let extraKeys: string[] = []

/** Field names of the application that are redacted like the built-in ones (`redactKeys` in app.ts). */
export function setRedactKeys(keys: readonly string[] = []): void {
  extraKeys = keys.map((key) => key.trim().toLowerCase()).filter(Boolean)
}

const isSensitiveKey = (key: string): boolean => {
  if (SENSITIVE_KEY.test(key)) return true
  if (extraKeys.length === 0) return false
  const lower = key.toLowerCase()
  return extraKeys.some((extra) => lower.includes(extra))
}

const SENSITIVE_VALUE = [
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b(postgres(ql)?|redis|mysql|amqp|smtp)s?:\/\/[^:\s/]+:[^@\s]+@/g, // credentials in URLs
]

/** Removes secrets from a value before it is logged or stored (logs, audit data, error details). */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth]'
  if (typeof value === 'string') {
    let out = value
    for (const pattern of SENSITIVE_VALUE) out = out.replace(pattern, (match) => `${match.slice(0, match.indexOf(' ') > 0 ? match.indexOf(' ') + 1 : 4)}[redacted]`)
    return out.length > 4000 ? `${out.slice(0, 4000)}…` : out
  }
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redact(item, depth + 1))
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, isSensitiveKey(key) ? '[redacted]' : redact(item, depth + 1)]))
  }
  return value
}

export interface LogSink {
  write(entry: Record<string, unknown>): void
}

const defaultSink: LogSink = {
  write(entry) {
    const line = JSON.stringify(entry)
    if (entry.level === 'error' || entry.level === 'warn') console.error(line)
    else console.info(line)
  },
}

let sink = defaultSink

/** Replaces where logs go (tests, log shippers). Without an argument, restores the default (stdout/stderr JSON lines). */
export function configureLogger(next?: LogSink): void {
  sink = next ?? defaultSink
}

/** Drops every entry until the function it returns is called (contract checks provoke errors by the hundred). */
export function muteLogger(): () => void {
  const before = sink
  sink = { write() {} }
  return () => {
    sink = before
  }
}

function write(level: Level, event: string, fields: Record<string, unknown> = {}) {
  const minimum = (process.env.FELLOW_LOG_LEVEL as Level | undefined) ?? 'info'
  if (ORDER[level] < (ORDER[minimum] ?? 20)) return
  const context = getContext()
  sink.write({
    time: new Date().toISOString(),
    level,
    event,
    ...(context?.requestId && { requestId: context.requestId }),
    ...((context?.tenantId ?? context?.identity?.tenantId) && { tenantId: context?.tenantId ?? context?.identity?.tenantId }),
    ...(context?.identity?.subject && { subject: context.identity.subject }),
    ...(redact(fields) as Record<string, unknown>),
  })
}

/**
 * Structured logger. Every entry carries the request id, tenant and subject of the current context,
 * and fields are redacted (passwords, tokens, cookies, credentials in URLs).
 */
export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => write('debug', event, fields),
  info: (event: string, fields?: Record<string, unknown>) => write('info', event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => write('warn', event, fields),
  error: (event: string, fields?: Record<string, unknown>) => write('error', event, fields),
}
