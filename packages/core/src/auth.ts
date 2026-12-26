import { SignJWT, createRemoteJWKSet, decodeJwt, decodeProtectedHeader, errors as joseErrors, jwtVerify } from 'jose'
import { z } from 'zod'
import { cache } from './cache'
import { getEnv, requireEnv } from './config'
import type { Identity, SessionInfo } from './context'
import { FellowError, errors } from './errors'
import { clientIp } from './middleware'
import type { OidcClaims } from './oidc'
import { buildIdentity, getApp } from './registry'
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

export interface BearerIdentity {
  /** Stable subject identifier (user or service). */
  subject: string
  /** Tenant the identity is bound to. Must come from the verified token or server-side lookup, never client input. */
  tenantId: string | null
  /** Roles declared by module manifests (`<module>.<role>`). Expanded into permissions on every request. */
  roles?: string[]
  /** Explicit permission grants in addition to role-derived permissions. */
  permissions?: string[]
  /** Optional display name, never used for authorization. */
  name?: string
  /**
   * For a program that was given some permissions, and is not a person: it enters only where the contract names a
   * permission, and `access: 'authenticated'` answers 403. *Preview.*
   */
  permissionsOnly?: boolean
}

export interface BearerAuthenticatorContext {
  /** Resolved client IP (honouring `FELLOW_TRUST_PROXY`). */
  ip: string
}

export interface ResolveAuthOptions {
  /** Resolved client IP or socket IP (used for per-IP invalid-token rate limits). */
  ip?: string
  /** Whether it is a use of the session, which `session.maxSeconds` counts. Default: `true`. */
  seen?: boolean
}

/**
 * Verifies an external `Authorization: Bearer <token>` credential and maps it to a Fellow identity.
 * Return a `BearerIdentity` to authenticate (roles expand from installed manifests), `null`/`undefined`
 * to decline the token (Fellow tries the next authenticator or returns 401), or throw a `FellowError`
 * to fail authentication immediately with that error.
 */
export type BearerAuthenticator = (
  token: string,
  request: Request,
  context?: BearerAuthenticatorContext,
) => Promise<BearerIdentity | null | undefined> | BearerIdentity | null | undefined

export interface JwksBearerClaims {
  sub: string
  iss?: string
  aud?: string | string[]
  exp?: number
  iat?: number
  nbf?: number
  jti?: string
  scope?: string
  email?: string
  email_verified?: boolean
  name?: string
  [claim: string]: unknown
}

export interface JwksBearerOptions {
  /** Expected `iss` claim (exact string or list). Also used for OIDC discovery when `jwksUri` is omitted. */
  issuer: string | string[]
  /**
   * Expected `aud` claim (exact string or list). Required to prevent cross-service token replay; pass `false`
   * only when the identity provider emits access tokens without an `aud` claim.
   */
  audience: string | string[] | false
  /** Direct JWKS endpoint URL. When omitted, discovered lazily from `<issuer>/.well-known/openid-configuration`. */
  jwksUri?: string
  /** Allowed asymmetric JWS algorithms. Defaults to RS256/384/512, PS256/384/512, ES256/384/512 and EdDSA. Symmetric (`HS*`) and `none` are rejected. */
  algorithms?: string[]
  /** Optional expected JWT `typ` header (for example `'at+jwt'`). */
  typ?: string
  /** Clock skew tolerance in seconds. Default: `5`. */
  clockTolerance?: number
  /** Network timeout in milliseconds for OIDC discovery and JWKS fetches. Default: `5000`. */
  timeoutMs?: number
  /** Allow plain `http://` only for local/test identity providers. Default: `false` (HTTPS required). */
  allowInsecureRequests?: boolean
  /** Maps verified JWT claims to a Fellow identity. Return `null` to decline (401), or throw a `FellowError` (for example 403). */
  resolve: (claims: JwksBearerClaims, request: Request) => Promise<BearerIdentity | null | undefined> | BearerIdentity | null | undefined
}

export interface UserinfoBearerOptions {
  /** OIDC issuer URL, used for discovery and same-origin verification of the discovered `userinfo_endpoint`. */
  issuer: string
  /** Direct `userinfo_endpoint` URL. When omitted, discovered lazily from `<issuer>/.well-known/openid-configuration`. */
  userinfoEndpoint?: string
  /** Cache verified userinfo claims in `cache.global` keyed by SHA-256 of the token (never the raw token). Default: `60` seconds (`0` disables caching). */
  cacheTtlSeconds?: number
  /**
   * Cache `401`/`403` rejections in `cache.global` by SHA-256 of the token to stop repeated lookups for the same
   * invalid or expired token (`5xx` and network errors are never cached). Default: `15` seconds (`0` disables).
   */
  negativeCacheTtlSeconds?: number
  /**
   * Per-IP cap on distinct invalid/rejected tokens sent to `userinfo_endpoint` per window. Valid tokens and
   * negative-cache hits do not count toward this limit; exceeding it responds 429 `rate_limit.exceeded` without
   * calling the identity provider. Default: `{ limit: 30, window: 60 }`. Pass `false` to disable.
   */
  failureLimit?: false | { limit: number; window: number }
  /** Optional cheap pre-filter; return `false` to skip this authenticator without touching cache, counters or the network. */
  match?: (token: string, request: Request) => boolean
  /** Network timeout in milliseconds for discovery and userinfo requests. Default: `5000`. */
  timeoutMs?: number
  /** Allow plain `http://` only for local/test identity providers. Default: `false` (HTTPS required). */
  allowInsecureRequests?: boolean
  /** Maps verified userinfo claims to a Fellow identity. Return `null` to decline (401), or throw a `FellowError` (for example 403). */
  resolve: (claims: OidcClaims, request: Request) => Promise<BearerIdentity | null | undefined> | BearerIdentity | null | undefined
}

const BEARER_HEADER = /^bearer\s+(\S+)$/i
const DISCOVERY_TTL_MS = 60 * 60 * 1000

const ASYMMETRIC_ALGORITHMS = new Set([
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
])

const TOKEN_REJECTION_CODES = new Set([
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_EXPIRED',
  'ERR_JWT_INVALID',
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
])

/** Shared with `createOidcClient`; not part of the public API. */
export const idpUnavailable = (cause?: unknown) =>
  new FellowError('auth.idp_unavailable', 'The identity provider could not be reached.', { status: 503, cause })

function assertHttpUrl(raw: string, label: string, allowInsecure: boolean): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch (cause) {
    throw new FellowError('auth.invalid_config', `${label} must be a valid URL.`, { cause })
  }
  const ok = url.protocol === 'https:' || (allowInsecure && url.protocol === 'http:')
  if (!ok) {
    throw new FellowError('auth.invalid_config', `${label} must use https:// (set allowInsecureRequests: true only for local or test providers).`)
  }
  return url
}

async function discoverOidcMetadata(
  issuer: string,
  timeoutMs: number,
  allowInsecure: boolean,
): Promise<{ issuer: string; jwks_uri?: unknown; userinfo_endpoint?: unknown }> {
  const discoveryUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`
  assertHttpUrl(discoveryUrl, 'issuer', allowInsecure)
  let response: Response
  try {
    response = await fetch(discoveryUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (cause) {
    throw idpUnavailable(cause)
  }
  if (!response.ok) throw idpUnavailable(new Error(`OIDC discovery returned HTTP ${response.status}.`))
  let metadata: unknown
  try {
    metadata = await response.json()
  } catch (cause) {
    throw idpUnavailable(cause)
  }
  if (typeof metadata !== 'object' || metadata === null || (metadata as { issuer?: unknown }).issuer !== issuer) {
    throw idpUnavailable(new Error('OIDC discovery issuer does not match the configured issuer.'))
  }
  return metadata as { issuer: string; jwks_uri?: unknown; userinfo_endpoint?: unknown }
}

/**
 * Verifies external asymmetric JWT Bearer tokens against an OIDC/OAuth2 provider's JWKS.
 * Enforces issuer, audience, expiry and asymmetric-only algorithms, caches JWKS across requests,
 * and returns 503 `auth.idp_unavailable` when the provider cannot be reached.
 */
export function jwksBearer(options: JwksBearerOptions): BearerAuthenticator {
  const issuers = Array.isArray(options.issuer) ? options.issuer : [options.issuer]
  if (issuers.length === 0 || issuers.some((issuer) => typeof issuer !== 'string' || !issuer.trim())) {
    throw new FellowError('auth.invalid_config', 'jwksBearer requires a non-empty issuer.')
  }
  if (Array.isArray(options.issuer) && !options.jwksUri) {
    throw new FellowError('auth.invalid_config', 'jwksBearer requires jwksUri when issuer is a list.')
  }
  if (options.audience !== false) {
    const audiences = Array.isArray(options.audience) ? options.audience : [options.audience]
    if (audiences.length === 0 || audiences.some((aud) => typeof aud !== 'string' || !aud.trim())) {
      throw new FellowError('auth.invalid_config', 'jwksBearer audience must be a non-empty string, a list of strings, or false.')
    }
  }
  const algorithms = options.algorithms ?? [...ASYMMETRIC_ALGORITHMS]
  if (algorithms.length === 0 || algorithms.some((alg) => !ASYMMETRIC_ALGORITHMS.has(alg))) {
    throw new FellowError('auth.invalid_config', 'jwksBearer only allows asymmetric JWS algorithms (RS*, PS*, ES*, EdDSA).')
  }
  const allowInsecure = options.allowInsecureRequests === true
  const timeoutMs = options.timeoutMs ?? 5_000
  if (options.jwksUri) assertHttpUrl(options.jwksUri, 'jwksUri', allowInsecure)
  else assertHttpUrl(issuers[0]!, 'issuer', allowInsecure)

  const allowedAlgorithms = new Set(algorithms)
  const allowedIssuers = new Set(issuers)
  let jwksPromise: Promise<ReturnType<typeof createRemoteJWKSet>> | undefined

  const getJwks = () => {
    if (jwksPromise) return jwksPromise
    jwksPromise = (async () => {
      let jwksUrl: URL
      if (options.jwksUri) {
        jwksUrl = assertHttpUrl(options.jwksUri, 'jwksUri', allowInsecure)
      } else {
        const metadata = await discoverOidcMetadata(issuers[0]!, timeoutMs, allowInsecure)
        if (typeof metadata.jwks_uri !== 'string' || !metadata.jwks_uri) {
          throw idpUnavailable(new Error('OIDC discovery document did not include jwks_uri.'))
        }
        try {
          jwksUrl = assertHttpUrl(metadata.jwks_uri, 'jwks_uri', allowInsecure)
        } catch (cause) {
          throw idpUnavailable(cause)
        }
      }
      return createRemoteJWKSet(jwksUrl, { timeoutDuration: timeoutMs })
    })().catch((cause) => {
      jwksPromise = undefined
      throw cause
    })
    return jwksPromise
  }

  return async (token, request) => {
    // Cheap local filter so non-JWTs or tokens for another issuer never trigger a JWKS fetch.
    if (token.split('.').length !== 3) return null
    try {
      const header = decodeProtectedHeader(token)
      if (typeof header.alg !== 'string' || !allowedAlgorithms.has(header.alg)) return null
      const unverified = decodeJwt(token)
      if (typeof unverified.iss !== 'string' || !allowedIssuers.has(unverified.iss)) return null
    } catch {
      return null
    }

    let claims: JwksBearerClaims
    try {
      const jwks = await getJwks()
      const verified = await jwtVerify(token, jwks, {
        issuer: options.issuer,
        ...(options.audience !== false && { audience: options.audience }),
        algorithms,
        ...(options.typ && { typ: options.typ }),
        clockTolerance: options.clockTolerance ?? 5,
      })
      if (typeof verified.payload.sub !== 'string' || !verified.payload.sub) return null
      claims = verified.payload as JwksBearerClaims
    } catch (cause) {
      if (cause instanceof FellowError) throw cause
      if (cause instanceof joseErrors.JOSEError && TOKEN_REJECTION_CODES.has(cause.code)) return null
      throw idpUnavailable(cause)
    }

    return options.resolve(claims, request)
  }
}

/**
 * Verifies external OIDC Bearer tokens (including opaque access tokens) against the provider's `userinfo_endpoint`.
 * Discovers the endpoint lazily (requiring the same origin as `issuer`), caches verified claims and short-lived
 * `401`/`403` rejections by SHA-256 of the token (never the raw token), caps distinct invalid-token probes per IP
 * (`failureLimit`) so floods cannot hammer the IdP, and returns 503 `auth.idp_unavailable` when the provider cannot
 * be reached.
 * Note: `userinfo_endpoint` does not check OAuth2 `aud`; prefer `jwksBearer` when the provider issues JWTs with `aud`,
 * and grant least-privilege roles or permissions in `resolve`.
 */
export function userinfoBearer(options: UserinfoBearerOptions): BearerAuthenticator {
  const allowInsecure = options.allowInsecureRequests === true
  const issuerUrl = assertHttpUrl(options.issuer, 'issuer', allowInsecure)
  const explicitEndpoint = options.userinfoEndpoint ? assertHttpUrl(options.userinfoEndpoint, 'userinfoEndpoint', allowInsecure).href : undefined
  const timeoutMs = options.timeoutMs ?? 5_000
  const cacheTtlSeconds = options.cacheTtlSeconds ?? 60
  const negativeCacheTtlSeconds = options.negativeCacheTtlSeconds ?? 15
  const failureLimit = options.failureLimit === false ? null : (options.failureLimit ?? { limit: 30, window: 60 })
  if (!Number.isFinite(cacheTtlSeconds) || cacheTtlSeconds < 0) {
    throw new FellowError('auth.invalid_config', 'userinfoBearer cacheTtlSeconds must be a non-negative number.')
  }
  if (!Number.isFinite(negativeCacheTtlSeconds) || negativeCacheTtlSeconds < 0) {
    throw new FellowError('auth.invalid_config', 'userinfoBearer negativeCacheTtlSeconds must be a non-negative number.')
  }
  if (failureLimit !== null && (!Number.isInteger(failureLimit.limit) || failureLimit.limit < 1 || !Number.isInteger(failureLimit.window) || failureLimit.window < 1)) {
    throw new FellowError('auth.invalid_config', 'userinfoBearer failureLimit must have positive integer limit and window.')
  }
  const issuerHash = new Bun.CryptoHasher('sha256').update(options.issuer).digest('hex').slice(0, 16)

  type CachedEntry = { ok: true; claims: OidcClaims } | { ok: false } | OidcClaims

  let discovered: { url: string; expiresAt: number } | undefined
  let discovering: Promise<string> | undefined

  const getEndpoint = async (): Promise<string> => {
    if (explicitEndpoint) return explicitEndpoint
    if (discovered && discovered.expiresAt > Date.now()) return discovered.url
    if (discovering) return discovering
    discovering = (async () => {
      const metadata = await discoverOidcMetadata(options.issuer, timeoutMs, allowInsecure)
      if (typeof metadata.userinfo_endpoint !== 'string' || !metadata.userinfo_endpoint) {
        throw idpUnavailable(new Error('OIDC discovery document did not include userinfo_endpoint.'))
      }
      let endpointUrl: URL
      try {
        endpointUrl = assertHttpUrl(metadata.userinfo_endpoint, 'userinfo_endpoint', allowInsecure)
      } catch (cause) {
        throw idpUnavailable(cause)
      }
      if (endpointUrl.origin !== issuerUrl.origin) {
        throw idpUnavailable(new Error('OIDC userinfo_endpoint origin does not match issuer origin.'))
      }
      discovered = { url: endpointUrl.href, expiresAt: Date.now() + DISCOVERY_TTL_MS }
      return endpointUrl.href
    })().finally(() => {
      discovering = undefined
    })
    return discovering
  }

  return async (token, request, context) => {
    if (options.match && !options.match(token, request)) return null
    const cacheKey =
      cacheTtlSeconds > 0 || negativeCacheTtlSeconds > 0
        ? `userinfo:${new Bun.CryptoHasher('sha256').update(`${options.issuer}\0${token}`).digest('hex')}`
        : null
    let claims: OidcClaims | null = null
    if (cacheKey) {
      const cached = await cache.global.get<CachedEntry>(cacheKey)
      if (cached) {
        if (cached.ok === false) {
          if (negativeCacheTtlSeconds > 0) return null
        } else if (cacheTtlSeconds > 0) {
          if (cached.ok === true && typeof cached.claims === 'object' && cached.claims !== null) {
            claims = cached.claims as OidcClaims
          } else if (typeof (cached as OidcClaims).sub === 'string' && (cached as OidcClaims).sub) {
            claims = cached as OidcClaims
          }
        }
      }
    }
    if (!claims) {
      let failKey: string | null = null
      if (failureLimit) {
        const ip = context?.ip ?? clientIp(request)
        const bucket = Math.floor(Date.now() / 1000 / failureLimit.window)
        failKey = `userinfo-fail:${issuerHash}:${ip}:${bucket}`
        const failures = (await cache.global.get<number>(failKey)) ?? 0
        if (failures >= failureLimit.limit) {
          const retryAfter = failureLimit.window - (Math.floor(Date.now() / 1000) % failureLimit.window)
          throw new FellowError('rate_limit.exceeded', 'Too many invalid authentication attempts. Try again later.', {
            status: 429,
            details: { retryAfter },
            headers: { 'retry-after': String(retryAfter) },
          })
        }
      }
      const recordRejection = async () => {
        if (cacheKey && negativeCacheTtlSeconds > 0) await cache.global.set(cacheKey, { ok: false }, negativeCacheTtlSeconds)
        if (failKey && failureLimit) await cache.global.increment(failKey, failureLimit.window)
      }
      const endpoint = await getEndpoint()
      let response: Response
      try {
        response = await fetch(endpoint, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (cause) {
        throw idpUnavailable(cause)
      }
      if (response.status === 401 || response.status === 403) {
        await recordRejection()
        return null
      }
      if (!response.ok) throw idpUnavailable(new Error(`OIDC userinfo returned HTTP ${response.status}.`))
      let parsed: unknown
      try {
        parsed = await response.json()
      } catch (cause) {
        throw idpUnavailable(cause)
      }
      if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { sub?: unknown }).sub !== 'string' || !(parsed as { sub: string }).sub) {
        await recordRejection()
        return null
      }
      claims = parsed as OidcClaims
      if (cacheKey && cacheTtlSeconds > 0) await cache.global.set(cacheKey, { ok: true, claims }, cacheTtlSeconds)
    }

    return options.resolve(claims, request)
  }
}

function isFellowTokenCandidate(token: string): boolean {
  if (token.split('.').length !== 3) return false
  try {
    const header = decodeProtectedHeader(token)
    if (header.alg !== 'HS256') return false
    return decodeJwt(token).iss === ISSUER
  } catch {
    return false
  }
}

function normalizeAuthenticators(bearer: BearerAuthenticator | BearerAuthenticator[] | undefined): BearerAuthenticator[] {
  if (!bearer) return []
  return Array.isArray(bearer) ? bearer : [bearer]
}

function toBearerIdentity(resolved: BearerIdentity): Identity {
  if (
    typeof resolved !== 'object' ||
    resolved === null ||
    typeof resolved.subject !== 'string' ||
    resolved.subject.trim().length === 0 ||
    (resolved.tenantId !== null && (typeof resolved.tenantId !== 'string' || resolved.tenantId.trim().length === 0))
  ) {
    throw new FellowError(
      'auth.invalid_identity',
      'Bearer authenticator returned an invalid identity (subject must be a non-empty string and tenantId a non-empty string or null).',
      { status: 500 },
    )
  }
  return buildIdentity({
    subject: resolved.subject,
    tenantId: resolved.tenantId,
    roles: resolved.roles,
    permissions: resolved.permissions,
    name: resolved.name,
    permissionsOnly: resolved.permissionsOnly,
    via: 'token',
  })
}

/**
 * Resolves who is calling: `Authorization: Bearer <token>` first (Fellow HS256 token and any `bearer`
 * authenticators configured in `app.ts`), then the session cookie.
 * A present but invalid bearer token is an error; a stale session cookie is simply ignored.
 */
export async function resolveAuth(request: Request, options: ResolveAuthOptions = {}): Promise<ResolvedAuth> {
  const header = request.headers.get('authorization')
  if (header) {
    const match = BEARER_HEADER.exec(header.trim())
    if (!match) throw errors.unauthenticated('Unsupported authorization scheme.')
    const token = match[1]!
    const authenticators = normalizeAuthenticators(getApp().bearer)
    if (authenticators.length === 0) return { identity: await verifyToken(token) }

    if (isFellowTokenCandidate(token) && getEnv().FELLOW_SECRET) {
      try {
        return { identity: await verifyToken(token) }
      } catch (cause) {
        if (!(cause instanceof FellowError && cause.code === 'auth.unauthenticated')) throw cause
      }
    }

    const authContext: BearerAuthenticatorContext = { ip: options.ip ?? clientIp(request) }
    for (const authenticate of authenticators) {
      const resolved = await authenticate(token, request, authContext)
      if (resolved != null) return { identity: toBearerIdentity(resolved) }
    }
    throw errors.unauthenticated('Invalid or expired access token.')
  }
  if (request.headers.get('cookie')?.includes('fellow_session=')) {
    const resolved = await resolveSession(request, options)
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
