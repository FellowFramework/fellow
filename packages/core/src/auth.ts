import { SignJWT, jwtVerify } from 'jose'
import { z } from 'zod'
import { getEnv, requireEnv } from './config'
import type { Identity, SessionInfo } from './context'
import { errors } from './errors'
import { buildIdentity } from './registry'
import { resolveSession } from './session'

const claimsSchema = z.object({
  sub: z.string().min(1),
  tenant: z.uuid().nullable().optional(),
  permissions: z.array(z.string()).default([]),
  roles: z.array(z.string()).default([]),
})

const ISSUER = 'fellow'

function secretKey(): Uint8Array {
  return new TextEncoder().encode(requireEnv('FELLOW_SECRET'))
}

/** Keys accepted for verification: the current secret, then the previous one during a rotation. */
function verificationKeys(): Uint8Array[] {
  const previous = getEnv().FELLOW_SECRET_PREVIOUS
  return [secretKey(), ...(previous ? [new TextEncoder().encode(previous)] : [])]
}

export interface TokenInput {
  subject: string
  tenantId: string | null
  permissions?: string[]
  roles?: string[]
}

/** Issues a signed access token (HS256). Roles are expanded into permissions when the token is used. */
export async function signToken(identity: TokenInput, options: { expiresIn?: string } = {}): Promise<string> {
  return new SignJWT({ tenant: identity.tenantId, permissions: identity.permissions ?? [], roles: identity.roles ?? [] })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(identity.subject)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '1h')
    .sign(secretKey())
}

export async function verifyToken(token: string): Promise<Identity> {
  let payload: unknown
  for (const key of verificationKeys()) {
    try {
      payload = (await jwtVerify(token, key, { issuer: ISSUER, algorithms: ['HS256'] })).payload
      break
    } catch {
      // Try the next key.
    }
  }
  if (payload === undefined) throw errors.unauthenticated('Invalid or expired access token.')
  const claims = claimsSchema.safeParse(payload)
  if (!claims.success) throw errors.unauthenticated('Invalid or expired access token.')
  return buildIdentity({
    subject: claims.data.sub,
    tenantId: claims.data.tenant ?? null,
    permissions: claims.data.permissions,
    roles: claims.data.roles,
    via: 'token',
  })
}

export interface ResolvedAuth {
  identity: Identity | null
  session?: SessionInfo
}

/**
 * Resolves who is calling: `Authorization: Bearer <token>` first, then the session cookie.
 * A present but invalid bearer token is an error; a stale session cookie is simply ignored.
 */
export async function resolveAuth(request: Request): Promise<ResolvedAuth> {
  const header = request.headers.get('authorization')
  if (header) {
    const [scheme, token] = header.split(' ')
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw errors.unauthenticated('Unsupported authorization scheme.')
    return { identity: await verifyToken(token) }
  }
  if (request.headers.get('cookie')?.includes('fellow_session=')) {
    const resolved = await resolveSession(request)
    if (resolved) return resolved
  }
  return { identity: null }
}

/** @deprecated Use resolveAuth. Kept for 0.1 compatibility. */
export async function resolveIdentity(request: Request): Promise<Identity | null> {
  return (await resolveAuth(request)).identity
}

/** Password hashing with Argon2id (Bun.password). */
export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: 'argon2id' })
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash).catch(() => false)
}
