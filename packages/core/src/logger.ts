import { getContext } from './context'

type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const SENSITIVE_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|credential|private[-_]?key|csrf|session[-_]?id/i
// The same in Portuguese and Spanish, without the names that say other things too: a `credencial` is also a badge, and
// the `clave de acceso` of an invoice is public. `desenha` and `resenha` are other words, and so is `segredo de justiça`.
const SENSITIVE_KEY_PT_ES = /(?<!(?<![a-z])(?:re)?(?:de|re))senha|segredo(?![-_]?(?:de[-_]?)?justi[cç]a)|contrase[nñ]a|(chave|clave)[-_]?(de[-_]?)?(api|privada|secreta)/i
/**
 * Words that have the letters of `secret` or `pass`: the department of a city, a ticket, a passenger, a step. Only as a
 * whole word of the name, so `intercomPassword` does not lose its `comPass`; `|` is where the name has a capital.
 */
const OTHER_WORDS = /(?<!\p{L})(?:secret[aá]ri(?:[ao]s?|ados?|ats?|al)|secretar(?:y|ies)|passag(?:es?|em|ens|eir[ao]s?)|passengers?|passeios?|passiv(?:[aeo]s?|idade)|pass(?:[ao]|ad[ao])s?|compass(?:es|os?)?)(?!\p{L})/giu
let extraKeys: string[] = []

/** Field names of the application that are redacted like the built-in ones (`redactKeys` in app.ts). */
export function setRedactKeys(keys: readonly string[] = []): void {
  extraKeys = keys.map((key) => key.trim().toLowerCase()).filter(Boolean)
}

const isSecretName = (key: string): boolean => {
  const words = key.normalize('NFC').replace(/(?<=[\p{Ll}\d])(?=\p{Lu})/gu, '|').replace(OTHER_WORDS, '.')
  return SENSITIVE_KEY.test(words.replaceAll('|', '')) || SENSITIVE_KEY_PT_ES.test(words.replaceAll('|', '_'))
}

const isExtraKey = (key: string): boolean => {
  if (extraKeys.length === 0) return false
  const lower = key.toLowerCase()
  return extraKeys.some((extra) => lower.includes(extra))
}

/** A field with this name never shows its value in the logs. */
export const isSensitiveKey = (key: string): boolean => isExtraKey(key) || isSecretName(key)

/** `hasPassword: true` and `inputTokens: 812` have the name of a secret, and are not one. What the application asked to hide is hidden always. */
const saysNothing = (key: string, value: unknown) =>
  (typeof value === 'boolean' || (typeof value === 'number' && /tokens$/i.test(key))) && !isExtraKey(key)

/** Who sends the text may choose it, so none of these goes over a long one again from each of its letters: they have a limit, or one place to begin. */
const SENSITIVE_VALUE = [
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /(postgres(ql)?|redis|mysql|amqp|smtp)s?:\/\/[^:\s/]{0,256}:[^@\s]{1,4096}@/g, // credentials in URLs
  /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^@\s/?#"<>]+@/gi, // the same, of any other scheme; a token may come in the place of the user
  /\bflw_[\w-]{40,}/g, // API keys
  /\$(?:argon2(?:id|i|d)|2[abxy]|scrypt)\$[\w$,=+/.-]{20,}/g, // password hashes, under whatever name a query gives them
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
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, !saysNothing(key, item) && isSensitiveKey(key) ? '[redacted]' : redact(item, depth + 1)]))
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
