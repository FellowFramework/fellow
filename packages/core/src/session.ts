import { appendResponseHeader, getContext, type Identity } from './context'
import { isSecureRequest, parseCookies, serializeCookie } from './cookies'
import { getPool } from './db'
import { buildIdentity, getApp } from './registry'

export const SESSION_COOKIE = 'fellow_session'
const DEFAULT_TTL = 60 * 60 * 8

const hash = (id: string) => new Bun.CryptoHasher('sha256').update(id).digest('hex')
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

interface SessionRow {
  subject: string
  tenant_id: string | null
  data: { roles?: string[]; permissions?: string[]; name?: string }
  csrf: string
  expires_at: Date
}

export interface StartSessionInput {
  subject: string
  tenantId: string | null
  roles?: string[]
  permissions?: string[]
  name?: string
}

export interface SessionOptions {
  /** Session lifetime in seconds. Default: `28800` (8 hours). */
  ttlSeconds?: number
  /**
   * Cookie `SameSite` attribute. Default: `'Lax'`.
   * Use `'None'` (automatically paired with `Secure`; combine with `partitioned: true` for CHIPS) only when
   * the application is embedded in a cross-site iframe alongside `security.frameAncestors`.
   */
  sameSite?: 'Lax' | 'Strict' | 'None'
  /** Add the `Partitioned` (CHIPS) cookie attribute (automatically sets `Secure`). Default: `false`. */
  partitioned?: boolean
}

export interface StartSessionOptions {
  ttlSeconds?: number
  sameSite?: 'Lax' | 'Strict' | 'None'
  partitioned?: boolean
}

/**
 * Starts a server-side session and sets the session cookie on the current response.
 * The cookie holds a random id; only its SHA-256 is stored. Roles are stored, permissions
 * are derived from them on every request, so role changes apply immediately.
 */
export async function startSession(input: StartSessionInput, options: StartSessionOptions = {}): Promise<{ csrf: string }> {
  const context = getContext()
  // Session fixation: a previous session on this request is always discarded.
  if (context?.session) await getPool()`delete from fellow_sessions where id_hash = ${hash(context.session.id)}`
  const defaults = getApp().session
  const ttl = options.ttlSeconds ?? defaults?.ttlSeconds ?? DEFAULT_TTL
  const sameSite = options.sameSite ?? defaults?.sameSite ?? 'Lax'
  const partitioned = options.partitioned ?? defaults?.partitioned ?? false
  const secure = isSecureRequest(context?.request) || sameSite === 'None' || partitioned
  const id = randomToken()
  const csrf = randomToken()
  const data = { roles: input.roles ?? [], permissions: input.permissions ?? [], ...(input.name && { name: input.name }) }
  await getPool()`
    insert into fellow_sessions (id_hash, subject, tenant_id, data, csrf, expires_at)
    values (${hash(id)}, ${input.subject}, ${input.tenantId}, ${data}, ${csrf}, now() + ${`${ttl} seconds`}::interval)`
  appendResponseHeader(
    'set-cookie',
    serializeCookie(SESSION_COOKIE, id, { maxAge: ttl, secure, sameSite, partitioned }),
  )
  if (context) context.session = { id, csrf }
  return { csrf }
}

/** Ends the current session (logout) and clears the cookie. */
export async function endSession(): Promise<void> {
  const context = getContext()
  if (context?.session) await getPool()`delete from fellow_sessions where id_hash = ${hash(context.session.id)}`
  const defaults = getApp().session
  const sameSite = defaults?.sameSite ?? 'Lax'
  const partitioned = defaults?.partitioned ?? false
  const secure = isSecureRequest(context?.request) || sameSite === 'None' || partitioned
  appendResponseHeader('set-cookie', serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure, sameSite, partitioned }))
  if (context) context.session = undefined
}

/** Ends every session of a subject (e.g. after a password change). */
export async function endSessionsOf(subject: string): Promise<void> {
  await getPool()`delete from fellow_sessions where subject = ${subject}`
}

/** CSRF token of the current session, for forms and the Vue client. */
export function csrfToken(): string | null {
  return getContext()?.session?.csrf ?? null
}

/** Resolves the session cookie of a request. Expired or unknown sessions resolve to null. */
export async function resolveSession(request: Request): Promise<{ identity: Identity; session: { id: string; csrf: string } } | null> {
  const id = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE]
  if (!id || id.length > 128) return null
  const [row] = (await getPool()`
    update fellow_sessions set last_seen_at = now()
    where id_hash = ${hash(id)} and expires_at > now()
    returning subject, tenant_id, data, csrf, expires_at`) as SessionRow[]
  if (!row) return null
  const identity = buildIdentity({
    subject: row.subject,
    tenantId: row.tenant_id,
    roles: row.data.roles,
    permissions: row.data.permissions,
    name: row.data.name,
    via: 'session',
  })
  return { identity, session: { id, csrf: row.csrf } }
}

/** Removes expired sessions. The worker's daily retention run calls it (`applyRetention`). */
export async function pruneSessions(): Promise<number> {
  const rows = await getPool()`delete from fellow_sessions where expires_at <= now() returning 1`
  return rows.length
}

export function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index++) diff |= left[index]! ^ right[index]!
  return diff === 0
}
