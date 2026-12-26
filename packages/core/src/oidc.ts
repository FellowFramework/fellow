import * as client from 'openid-client'
import { idpUnavailable } from './auth'
import { cache } from './cache'
import { appendResponseHeader, getContext } from './context'
import { isSecureRequest, parseCookies, serializeCookie } from './cookies'
import { FellowError } from './errors'
import { log } from './logger'
import { getApp } from './registry'

export interface OidcOptions {
  issuer: string
  clientId: string
  /** Optional: omit for public PKCE clients (e.g. Zitadel / Keycloak / SPA-style PKCE apps without a secret). */
  clientSecret?: string
  redirectUri: string
  scopes?: string[]
  /**
   * Fetch claims from the provider's `userinfo_endpoint` and merge them with the verified ID token claims
   * (preserving the verified `sub`). Default: `true` — ensures claims like `email`, `name` and organization
   * attributes are returned even when the provider omits them from the ID token (e.g. Zitadel default).
   */
  userinfo?: boolean
  /** Only for local identity providers over plain HTTP (tests, development). */
  allowInsecureRequests?: boolean
}

export interface OidcClaims {
  sub: string
  email?: string
  name?: string
  [claim: string]: unknown
}

export interface OidcTokens {
  claims: OidcClaims
  accessToken?: string
  idToken?: string
  refreshToken?: string
  expiresIn?: number
}

const ATTEMPT_TTL = 600

interface LoginAttempt {
  verifier: string
  nonce: string
  /** SHA-256 of the secret in the browser's cookie; `null` when the attempt started outside an HTTP request. */
  browser: string | null
}

const sha256 = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex')

/**
 * The cookie that binds an attempt to the browser: one per attempt, so two tabs signing in at once do not cancel each
 * other. `Lax`, because a `Strict` cookie is not sent on the way back from the provider (`None` when the app is embedded
 * in a cross-site iframe). `__Host-` keeps a sibling subdomain from planting it; browsers require `Secure` for the prefix.
 */
function attemptCookie(state: string) {
  const session = getApp().session
  const sameSite = session?.sameSite === 'None' ? 'None' : 'Lax'
  const partitioned = session?.partitioned ?? false
  const secure = isSecureRequest(getContext()?.request) || sameSite === 'None' || partitioned
  const name = `${secure ? '__Host-' : ''}fellow_oidc_${sha256(state).slice(0, 16)}`
  return {
    read: () => parseCookies(getContext()?.request?.headers.get('cookie') ?? null)[name],
    write: (value: string, maxAge: number) => appendResponseHeader('set-cookie', serializeCookie(name, value, { maxAge, secure, sameSite, partitioned })),
  }
}

/**
 * OpenID Connect (authorization code + PKCE) on top of `openid-client`.
 * State, nonce and code verifier are kept server-side in the cache for 10 minutes and used once. The attempt is bound
 * to the browser that started it by an `HttpOnly` cookie, so a callback link prepared by someone else is refused.
 * Map the returned claims to your users, then call `startSession`.
 */
export function createOidcClient(options: OidcOptions) {
  let configuration: Promise<client.Configuration> | undefined
  const configure = () =>
    (configuration ??= client
      .discovery(
        new URL(options.issuer),
        options.clientId,
        options.clientSecret,
        options.clientSecret ? undefined : client.None(),
        options.allowInsecureRequests ? { execute: [client.allowInsecureRequests] } : undefined,
      )
      .catch((cause) => {
        // Never keep a failed discovery: the next login must reach a provider that is back.
        configuration = undefined
        throw idpUnavailable(cause)
      }))

  return {
    /**
     * Builds the provider authorization URL and binds the attempt to the current browser with a cookie on this response.
     * Call it inside the route that sends the user to the provider, on the same host as `redirectUri`.
     */
    async authorizationUrl(extra: Record<string, string> = {}): Promise<URL> {
      const config = await configure()
      const state = client.randomState()
      const nonce = client.randomNonce()
      const verifier = client.randomPKCECodeVerifier()
      const secret = getContext()?.responseHeaders ? client.randomState() : null
      if (secret) attemptCookie(state).write(secret, ATTEMPT_TTL)
      else log.warn('auth.oidc_unbound_login', { hint: 'authorizationUrl() ran outside an HTTP request, so the login is not bound to a browser and a callback route will refuse it.' })
      await cache.global.set(`oidc:${state}`, { verifier, nonce, browser: secret && sha256(secret) } satisfies LoginAttempt, ATTEMPT_TTL)
      return client.buildAuthorizationUrl(config, {
        redirect_uri: options.redirectUri,
        scope: (options.scopes ?? ['openid', 'email', 'profile']).join(' '),
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
        nonce,
        ...extra,
      })
    },

    /**
     * Validates the callback (state, browser, PKCE, nonce, ID token signature, issuer, audience), optionally enriches
     * claims via the provider's `userinfo_endpoint`, and returns both the merged claims and raw tokens.
     */
    async exchange(callbackUrl: URL | string): Promise<OidcTokens> {
      const incoming = new URL(callbackUrl)
      // Reconstruct the callback URL from the canonical `options.redirectUri` plus incoming query params.
      // Behind HTTPS reverse proxies (TLS termination), `request.url` arrives as `http://...`, which would
      // otherwise cause `openid-client` to send an `http://` redirect_uri to the token endpoint.
      const url = new URL(options.redirectUri)
      url.search = incoming.search
      const state = url.searchParams.get('state')
      const stored = state ? await cache.global.get<LoginAttempt>(`oidc:${state}`) : null
      if (!state || !stored) throw new FellowError('auth.oidc_state_invalid', 'Unknown or expired login attempt.', { status: 400 })
      // What the server stored decides, never what the callback brings. A refused callback does not spend the attempt.
      if (stored.browser || getContext()?.request) {
        const secret = attemptCookie(state).read()
        if (!stored.browser || !secret || sha256(secret) !== stored.browser) {
          throw new FellowError('auth.oidc_state_invalid', 'This login attempt was started in another browser, or on a host other than the one in `redirectUri`.', { status: 400 })
        }
      }
      const config = await configure()
      await cache.global.delete(`oidc:${state}`)
      if (stored.browser) attemptCookie(state).write('', 0)
      try {
        const tokens = await client.authorizationCodeGrant(config, url, {
          pkceCodeVerifier: stored.verifier,
          expectedNonce: stored.nonce,
          expectedState: state,
          idTokenExpected: true,
        })
        const idClaims = tokens.claims() as OidcClaims
        let claims: OidcClaims = idClaims
        if (options.userinfo !== false && tokens.access_token && config.serverMetadata().userinfo_endpoint) {
          const userInfo = await client.fetchUserInfo(config, tokens.access_token, idClaims.sub)
          claims = { ...idClaims, ...userInfo, sub: idClaims.sub }
        }
        return {
          claims,
          accessToken: tokens.access_token,
          idToken: tokens.id_token,
          refreshToken: tokens.refresh_token,
          expiresIn: tokens.expires_in,
        }
      } catch (cause) {
        throw new FellowError('auth.oidc_failed', 'The identity provider response could not be validated.', { status: 401, cause })
      }
    },

    /**
     * Where to send the browser after `endSession()` to sign out of the provider too: without it, whoever sits down next
     * enters with one click. `returnTo` (`/login` is at the host of `redirectUri`) has to be registered in the provider,
     * which may also ask for the `idToken` of `exchange()`. `null` when the provider has no such address. *Preview.*
     */
    async endSessionUrl({ returnTo, idToken }: { returnTo?: string; idToken?: string } = {}): Promise<URL | null> {
      const config = await configure()
      if (!config.serverMetadata().end_session_endpoint) return null
      return client.buildEndSessionUrl(config, { ...(returnTo && { post_logout_redirect_uri: returnTo.startsWith('/') ? new URL(returnTo, options.redirectUri).href : returnTo }), ...(idToken && { id_token_hint: idToken }) })
    },

    /** Validates the callback (state, browser, PKCE, nonce, ID token signature, issuer, audience) and returns the claims (enriched via userinfo by default). */
    async callback(callbackUrl: URL | string): Promise<OidcClaims> {
      return (await this.exchange(callbackUrl)).claims
    },
  }
}
