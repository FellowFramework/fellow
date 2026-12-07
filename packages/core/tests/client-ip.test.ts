import { afterEach, expect, test } from 'bun:test'
import { HEARTBEAT_MS } from '../src/broadcast'
import { envSchema } from '../src/config'
import { clientIp, trustedProxyHops } from '../src/middleware'

const original = process.env.FELLOW_TRUST_PROXY
afterEach(() => {
  if (original === undefined) delete process.env.FELLOW_TRUST_PROXY
  else process.env.FELLOW_TRUST_PROXY = original
})

const request = (forwarded?: string) => new Request('http://app/', { headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } })

test('without FELLOW_TRUST_PROXY the socket address is used and X-Forwarded-For is ignored', () => {
  delete process.env.FELLOW_TRUST_PROXY
  expect(clientIp(request('6.6.6.6'), '10.0.0.2')).toBe('10.0.0.2')
  process.env.FELLOW_TRUST_PROXY = 'false'
  expect(clientIp(request('6.6.6.6'), '10.0.0.2')).toBe('10.0.0.2')
})

test('behind one proxy the client IP is the last X-Forwarded-For entry: what the client wrote to its left is ignored', () => {
  process.env.FELLOW_TRUST_PROXY = 'true'
  // nginx appends the address it saw; a forged header only adds entries to the left.
  expect(clientIp(request('203.0.113.7'), '10.0.0.2')).toBe('203.0.113.7')
  expect(clientIp(request('6.6.6.6, 203.0.113.7'), '10.0.0.2')).toBe('203.0.113.7')
  expect(clientIp(request(' 1.1.1.1 ,6.6.6.6,  203.0.113.7 '), '10.0.0.2')).toBe('203.0.113.7')
  expect(clientIp(request(), '10.0.0.2')).toBe('10.0.0.2')
  expect(clientIp(request(''), '10.0.0.2')).toBe('10.0.0.2')
})

test('a number of proxies reads that many entries from the right', () => {
  process.env.FELLOW_TRUST_PROXY = '2'
  // CDN appends the client, nginx appends the CDN.
  expect(clientIp(request('6.6.6.6, 203.0.113.7, 198.51.100.1'), '10.0.0.2')).toBe('203.0.113.7')
  // A chain shorter than the trusted proxies was written by them alone.
  expect(clientIp(request('203.0.113.7'), '10.0.0.2')).toBe('203.0.113.7')
})

test('trustedProxyHops and the environment contract accept true, false and a number only', () => {
  expect([undefined, '', 'false', '0', 'true', '1', '3', 'yes', '-1', '1.5'].map((value) => trustedProxyHops(value))).toEqual([0, 0, 0, 0, 1, 1, 3, 0, 0, 0])
  expect(envSchema.safeParse({ FELLOW_TRUST_PROXY: '2' }).success).toBe(true)
  expect(envSchema.safeParse({ FELLOW_TRUST_PROXY: 'true' }).success).toBe(true)
  expect(envSchema.safeParse({ FELLOW_TRUST_PROXY: 'yes' }).success).toBe(false)
})

test('the event stream pulse is shorter than the 10 s idle timeout of Bun.serve', () => {
  expect(HEARTBEAT_MS).toBeLessThan(10_000)
})
