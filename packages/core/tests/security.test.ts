import { afterAll, expect, test } from 'bun:test'
import { isPrivateAddress, resetEnv, safeFetch, signToken, verifyToken } from '../src'

const original = { secret: process.env.FELLOW_SECRET, previous: process.env.FELLOW_SECRET_PREVIOUS }
afterAll(() => {
  process.env.FELLOW_SECRET = original.secret
  if (original.previous === undefined) delete process.env.FELLOW_SECRET_PREVIOUS
  else process.env.FELLOW_SECRET_PREVIOUS = original.previous
  resetEnv()
})

test('private, loopback, link-local and metadata addresses are recognized', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    expect([ip, isPrivateAddress(ip)]).toEqual([ip, true])
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111']) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false])
})

test('safeFetch blocks internal targets, including through redirects', async () => {
  for (const url of ['http://127.0.0.1/', 'http://localhost:3000/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'file:///etc/passwd', 'http://metadata.google.internal/']) {
    await expect(safeFetch(url)).rejects.toMatchObject({ code: 'net.blocked' })
  }
  const server = Bun.serve({ port: 0, fetch: (request) => (new URL(request.url).pathname === '/hop' ? Response.redirect('http://10.0.0.1/admin', 302) : new Response('ok')) })
  try {
    const allowed = { allowHosts: ['127.0.0.1'] }
    expect(await (await safeFetch(`http://127.0.0.1:${server.port}/`, allowed)).text()).toBe('ok')
    await expect(safeFetch(`http://127.0.0.1:${server.port}/hop`, allowed)).rejects.toMatchObject({ code: 'net.blocked' })
  } finally {
    server.stop(true)
  }
})

test('tokens signed with the previous secret stay valid during a rotation only', async () => {
  process.env.FELLOW_SECRET = 'old-secret-old-secret-old-secret-0000'
  delete process.env.FELLOW_SECRET_PREVIOUS
  resetEnv()
  const token = await signToken({ subject: 'ana', tenantId: null })

  process.env.FELLOW_SECRET = 'new-secret-new-secret-new-secret-1111'
  process.env.FELLOW_SECRET_PREVIOUS = 'old-secret-old-secret-old-secret-0000'
  resetEnv()
  expect((await verifyToken(token)).subject).toBe('ana')
  expect((await verifyToken(await signToken({ subject: 'bia', tenantId: null }))).subject).toBe('bia')

  delete process.env.FELLOW_SECRET_PREVIOUS
  resetEnv()
  await expect(verifyToken(token)).rejects.toMatchObject({ code: 'auth.unauthenticated' })
})
