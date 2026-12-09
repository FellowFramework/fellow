export interface CookieOptions {
  maxAge?: number
  path?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  /** Sets the CHIPS `Partitioned` attribute (for cross-site iframes; requires `Secure`). */
  partitioned?: boolean
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const name = part.slice(0, index).trim()
    if (!name || name in out) continue
    try {
      out[name] = decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      // Ignore malformed cookies.
    }
  }
  return out
}

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? '/'}`]
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`)
  if (options.httpOnly ?? true) parts.push('HttpOnly')
  if (options.secure) parts.push('Secure')
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`)
  if (options.partitioned) parts.push('Partitioned')
  return parts.join('; ')
}

/** Cookies are `Secure` in production and whenever the request came over HTTPS. */
export function isSecureRequest(request?: Request): boolean {
  return process.env.NODE_ENV === 'production' || request?.url.startsWith('https:') === true
}
