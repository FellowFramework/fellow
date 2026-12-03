import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { FellowError } from './errors'

function v4ToNumber(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
]

/** Whether an IP address is private, loopback, link-local, metadata or otherwise not public. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip)
  if (version === 4) {
    const value = v4ToNumber(ip)
    return V4_BLOCKED.some(([base, bits]) => (value >>> (32 - bits)) === (v4ToNumber(base) >>> (32 - bits)))
  }
  if (version === 6) {
    const lower = ip.toLowerCase()
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
    if (mapped) return isPrivateAddress(mapped[1]!)
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower) || lower.startsWith('64:ff9b:') || lower.startsWith('2001:db8')
  }
  return true
}

export interface SafeFetchOptions extends RequestInit {
  /** Hosts allowed even when they resolve to private addresses (an internal service you own). */
  allowHosts?: string[]
  /** Maximum redirects to follow; each target is validated again. Default: 3. */
  maxRedirects?: number
  /** Request timeout in milliseconds. Default: 10 000. */
  timeoutMs?: number
}

async function assertPublic(url: URL, allowHosts: string[]): Promise<void> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FellowError('net.blocked', `Scheme "${url.protocol}" is not allowed.`, { status: 400 })
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (allowHosts.includes(host)) return
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host === 'metadata.google.internal') {
    throw new FellowError('net.blocked', `Host "${host}" is not allowed.`, { status: 400 })
  }
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((entry) => entry.address)
  if (addresses.length === 0) throw new FellowError('net.unresolvable', `Host "${host}" does not resolve.`, { status: 400 })
  const blocked = addresses.find(isPrivateAddress)
  if (blocked) throw new FellowError('net.blocked', `Host "${host}" resolves to a non-public address.`, { status: 400, details: { address: blocked } })
}

/**
 * `fetch` for URLs that users or tenants can influence (webhooks, avatars, imports): only http(s),
 * only public addresses (no localhost, private networks or cloud metadata), redirects validated hop by hop,
 * and a timeout. Residual risk: DNS rebinding between the check and the connection; put egress
 * filtering in front of workers that fetch untrusted URLs.
 */
export async function safeFetch(input: string | URL, options: SafeFetchOptions = {}): Promise<Response> {
  const { allowHosts = [], maxRedirects = 3, timeoutMs = 10_000, ...init } = options
  let url = new URL(input)
  for (let hop = 0; ; hop++) {
    await assertPublic(url, allowHosts.map((host) => host.toLowerCase()))
    const response = await fetch(url, { ...init, redirect: 'manual', signal: init.signal ?? AbortSignal.timeout(timeoutMs) })
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop >= maxRedirects) throw new FellowError('net.too_many_redirects', 'Too many redirects.', { status: 502 })
      url = new URL(location, url)
      if (response.status === 303) Object.assign(init, { method: 'GET', body: undefined })
      continue
    }
    return response
  }
}
