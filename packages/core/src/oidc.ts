import * as client from 'openid-client'
import { cache } from './cache'
import { FellowError } from './errors'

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

/**
 * OpenID Connect (authorization code + PKCE) on top of `openid-client`.
 * State, nonce and code verifier are kept server-side in the cache for 10 minutes and used once.
 * Map the returned claims to your users, then call `startSession`.
 */
export function createOidcClient(options: OidcOptions) {
  let configuration: Promise<client.Configuration> | undefined
  const configure = () =>
    (configuration ??= client.discovery(
      new URL(options.issuer),
      options.clientId,
      options.clientSecret,
      options.clientSecret ? undefined : client.None(),
      options.allowInsecureRequests ? { execute: [client.allowInsecureRequests] } : undefined,
    ))

  return {
    /** Builds the provider authorization URL. Redirect the user to it. */
    async authorizationUrl(extra: Record<string, string> = {}): Promise<URL> {
      const config = await configure()
      const state = client.randomState()
      const nonce = client.randomNonce()
      const verifier = client.randomPKCECodeVerifier()
      await cache.global.set(`oidc:${state}`, { verifier, nonce }, 600)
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
     * Validates the callback (state, PKCE, nonce, ID token signature, issuer, audience), optionally enriches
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
      const stored = state ? await cache.global.get<{ verifier: string; nonce: string }>(`oidc:${state}`) : null
      if (!state || !stored) throw new FellowError('auth.oidc_state_invalid', 'Unknown or expired login attempt.', { status: 400 })
      await cache.global.delete(`oidc:${state}`)
      try {
        const config = await configure()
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

    /** Validates the callback (state, PKCE, nonce, ID token signature, issuer, audience) and returns the claims (enriched via userinfo by default). */
    async callback(callbackUrl: URL | string): Promise<OidcClaims> {
      return (await this.exchange(callbackUrl)).claims
    },
  }
}
