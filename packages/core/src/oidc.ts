import * as client from 'openid-client'
import { cache } from './cache'
import { FellowError } from './errors'

export interface OidcOptions {
  issuer: string
  clientId: string
  clientSecret?: string
  redirectUri: string
  scopes?: string[]
  /** Only for local identity providers over plain HTTP (tests, development). */
  allowInsecureRequests?: boolean
}

export interface OidcClaims {
  sub: string
  email?: string
  name?: string
  [claim: string]: unknown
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

    /** Validates the callback (state, PKCE, nonce, ID token signature, issuer, audience) and returns the claims. */
    async callback(callbackUrl: URL | string): Promise<OidcClaims> {
      const url = new URL(callbackUrl)
      const state = url.searchParams.get('state')
      const stored = state ? await cache.global.get<{ verifier: string; nonce: string }>(`oidc:${state}`) : null
      if (!state || !stored) throw new FellowError('auth.oidc_state_invalid', 'Unknown or expired login attempt.', { status: 400 })
      await cache.global.delete(`oidc:${state}`)
      try {
        const tokens = await client.authorizationCodeGrant(await configure(), url, {
          pkceCodeVerifier: stored.verifier,
          expectedNonce: stored.nonce,
          expectedState: state,
          idTokenExpected: true,
        })
        return tokens.claims() as OidcClaims
      } catch (cause) {
        throw new FellowError('auth.oidc_failed', 'The identity provider response could not be validated.', { status: 401, cause })
      }
    },
  }
}
