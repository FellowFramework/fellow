import { appendResponseHeader, getContext, runWithContext, type Identity } from './context'
import { writer } from './audit'
import { isSecureRequest, parseCookies, serializeCookie } from './cookies'
import { getPool } from './db'
import { buildIdentity, getApp } from './registry'

export const SESSION_COOKIE = 'fellow_session'
const DEFAULT_TTL = 60 * 60 * 8
/** A session is written to at most once in this many seconds: the calls of a page would wait for each other on its row. */
const SEEN_EVERY = 60

const hash = (id: string) => new Bun.CryptoHasher('sha256').update(id).digest('hex')
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

/** What a person may do. */
export interface SessionAccess {
  /** Roles declared by module manifests (`<module>.<role>`). */
  roles?: string[]
  permissions?: string[]
  name?: string
}

interface SessionRow {
  subject: string
  tenant_id: string | null
  data: SessionAccess & { method?: string; ttl?: number }
  csrf: string
  created_at: Date
  idle: number
}

export interface StartSessionInput extends SessionAccess {
  subject: string
  tenantId: string | null
  /**
   * How the person proved who they are now (`'password'`, `'oidc'`). Comes back in `identity.signIn`. Without it, a session
   * of the same person that takes the place of another (somebody goes to another organization) is not a new sign-in: it keeps
   * the time and the method of the one before.
   */
  method?: string
}

/** A session as the sign-in saved it. */
export interface SavedSession extends SessionAccess {
  subject: string
  tenantId: string | null
  method?: string
}

export interface SessionOptions {
  /** Session lifetime in seconds. Default: `28800` (8 hours). */
  ttlSeconds?: number
  /**
   * With this, each use puts the end of the session `ttlSeconds` ahead, until this many seconds after the sign-in, and no
   * session lasts longer. Default: the end does not move. *Preview.*
   */
  maxSeconds?: number
  /**
   * What the person may do now, asked on every request with a session: it stands for the roles and permissions saved by
   * the sign-in, so a role that is taken away is gone at the next request, and not when the session ends. `null` ends the
   * session, and the session itself keeps what was saved. Runs without a tenant, as the sign-in does: one query by a key
   * is enough, and a table of the tenant needs `runAsTenant(tenantId, ...)`. *Preview.*
   */
  current?: (session: SavedSession) => SessionAccess | null | Promise<SessionAccess | null>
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
 * The cookie holds a random id; only its SHA-256 is stored. Roles are stored, and the permissions of a role are read
 * on every request. Whether the person still has the role is what `session.current` in `app.ts` answers.
 */
export async function startSession(input: StartSessionInput, options: StartSessionOptions = {}): Promise<{ csrf: string }> {
  const context = getContext()
  const db = writer()
  // Session fixation: a previous session on this request is always discarded.
  const [before] = (context?.session ? await db`delete from fellow_sessions where id_hash = ${hash(context.session.id)} returning subject, data, created_at` : []) as Pick<SessionRow, 'subject' | 'data' | 'created_at'>[]
  const same = !input.method && before?.subject === input.subject ? before : undefined
  const method = input.method ?? same?.data.method
  const defaults = getApp().session
  const ttl = options.ttlSeconds ?? defaults?.ttlSeconds ?? DEFAULT_TTL
  const sameSite = options.sameSite ?? defaults?.sameSite ?? 'Lax'
  const partitioned = options.partitioned ?? defaults?.partitioned ?? false
  const secure = isSecureRequest(context?.request) || sameSite === 'None' || partitioned
  const id = randomToken()
  const csrf = randomToken()
  const data = { roles: input.roles ?? [], permissions: input.permissions ?? [], ...(input.name && { name: input.name }), ...(method && { method }), ttl }
  const signedInAt = same?.created_at ?? null
  await db`
    insert into fellow_sessions (id_hash, subject, tenant_id, data, csrf, created_at, expires_at)
    values (${hash(id)}, ${input.subject}, ${input.tenantId}, ${data}, ${csrf}, coalesce(${signedInAt}::timestamptz, now()),
      least(now() + make_interval(secs => ${ttl}), coalesce(${signedInAt}::timestamptz, now()) + make_interval(secs => ${defaults?.maxSeconds ?? null}::float8)))`
  appendResponseHeader(
    'set-cookie',
    // The server says when a session ends. The cookie only has to last as long as the session can.
    serializeCookie(SESSION_COOKIE, id, { maxAge: Math.max(ttl, defaults?.maxSeconds ?? 0), secure, sameSite, partitioned }),
  )
  if (context) context.session = { id, csrf }
  return { csrf }
}

/** Ends the current session (logout) and clears the cookie. */
export async function endSession(): Promise<void> {
  const context = getContext()
  if (context?.session) await writer()`delete from fellow_sessions where id_hash = ${hash(context.session.id)}`
  const defaults = getApp().session
  const sameSite = defaults?.sameSite ?? 'Lax'
  const partitioned = defaults?.partitioned ?? false
  const secure = isSecureRequest(context?.request) || sameSite === 'None' || partitioned
  appendResponseHeader('set-cookie', serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure, sameSite, partitioned }))
  if (context) context.session = undefined
}

/** Ends every session of a subject (e.g. after a password change). */
export async function endSessionsOf(subject: string): Promise<void> {
  await writer()`delete from fellow_sessions where subject = ${subject}`
}

/** CSRF token of the current session, for forms and the Vue client. */
export function csrfToken(): string | null {
  return getContext()?.session?.csrf ?? null
}

/**
 * Resolves the session cookie of a request. Expired or unknown sessions resolve to null. With `seen: false` it is not a use of
 * the session, which goes on to its end as if nobody had asked.
 */
export async function resolveSession(request: Request, { seen = true }: { seen?: boolean } = {}): Promise<{ identity: Identity; session: { id: string; csrf: string } } | null> {
  const id = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE]
  if (!id || id.length > 128) return null
  const idHash = hash(id)
  const [row] = (await getPool()`
    select subject, tenant_id, data, csrf, created_at, extract(epoch from now() - last_seen_at)::float8 as idle
    from fellow_sessions where id_hash = ${idHash} and expires_at > now()`) as SessionRow[]
  if (!row) return null
  const { subject, tenant_id: tenantId, data } = row
  const { current, maxSeconds, ttlSeconds = DEFAULT_TTL } = getApp().session ?? {}
  const access = current ? await runWithContext({ requestId: crypto.randomUUID(), identity: null, tenantId: null, request }, async () => current({ subject, tenantId, roles: data.roles, permissions: data.permissions, name: data.name, method: data.method })) : data
  if (!access) {
    await getPool()`delete from fellow_sessions where id_hash = ${idHash}`
    return null
  }
  const ttl = data.ttl ?? ttlSeconds
  if (seen && row.idle >= Math.min(SEEN_EVERY, ttl / 4)) {
    await getPool()`
      update fellow_sessions set last_seen_at = now(),
        expires_at = greatest(expires_at, least(now() + make_interval(secs => ${ttl}), created_at + make_interval(secs => ${maxSeconds ?? 0})))
      where id_hash = ${idHash}`
  }
  const identity = buildIdentity({
    subject,
    tenantId,
    roles: access.roles,
    permissions: access.permissions,
    name: access.name ?? data.name,
    signIn: { at: row.created_at, ...(data.method && { method: data.method }) },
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
