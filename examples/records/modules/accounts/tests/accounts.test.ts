import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { listAudit, runAsTenant } from '@fellowframework/core'
import { createTestApp, type TestApp } from '@fellowframework/core/testing'
import { addMembership, createUser } from '../services/accounts'

let app: TestApp
const tenantA = crypto.randomUUID()
const tenantB = crypto.randomUUID()
const email = `ana-${crypto.randomUUID()}@example.test`
const password = 'correct horse battery staple'

beforeAll(async () => {
  app = await createTestApp({ migrate: true })
  const user = await createUser({ email, name: 'Ana', password })
  await addMembership(user.id, tenantA, [])
})
afterAll(() => app.close())

describe('accounts.session.create', () => {
  test('signs in, sets an HttpOnly session cookie and exposes the identity', async () => {
    const agent = app.agent()
    const login = await agent.request('POST', '/api/accounts/session', { body: { email, password } })
    expect(login.status).toBe(200)
    expect(login.body.tenant_id).toBe(tenantA)
    expect(login.headers.get('set-cookie')).toContain('HttpOnly')

    const me = await agent.request('GET', '/api/accounts/me')
    expect(me.status).toBe(200)
    expect(me.body.tenant_id).toBe(tenantA)

    const [entry] = await runAsTenant(tenantA, () => listAudit({ action: 'accounts.login', limit: 1 }))
    expect(entry).toMatchObject({ outcome: 'success', actor: login.body.user.id })
  })

  test('rejects wrong credentials without revealing which part is wrong', async () => {
    const wrong = await app.call('accounts.session.create', { body: { email, password: 'nope' }, ip: '192.0.2.1' })
    const unknown = await app.call('accounts.session.create', { body: { email: 'ghost@example.test', password }, ip: '192.0.2.1' })
    expect(wrong.status).toBe(401)
    expect(unknown.body.error.code).toBe(wrong.body.error.code)
  })

  test('asks to choose a tenant when the user belongs to several', async () => {
    const other = `multi-${crypto.randomUUID()}@example.test`
    const user = await createUser({ email: other, name: 'Multi', password })
    await addMembership(user.id, tenantA, [])
    await addMembership(user.id, tenantB, [])
    const ambiguous = await app.call('accounts.session.create', { body: { email: other, password }, ip: '192.0.2.2' })
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.body.error.details.tenants.sort()).toEqual([tenantA, tenantB].sort())
    const chosen = await app.call('accounts.session.create', { body: { email: other, password, tenant_id: tenantB }, ip: '192.0.2.2' })
    expect(chosen.body.tenant_id).toBe(tenantB)
  })

  test('throttles repeated sign-in attempts from the same address', async () => {
    setSystemTime(new Date('2030-01-01T00:00:01Z')) // one fixed-window minute for the whole test
    try {
      const statuses: number[] = []
      for (let attempt = 0; attempt < 6; attempt++) {
        statuses.push((await app.call('accounts.session.create', { body: { email, password: 'nope' }, ip: '192.0.2.99' })).status)
      }
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
    } finally {
      setSystemTime()
    }
  })
})

test('accounts.me.show requires authentication', async () => {
  expect((await app.call('accounts.me.show')).status).toBe(401)
})

describe('accounts.session.delete', () => {
  test('requires the CSRF token for session-authenticated requests, then ends the session', async () => {
    const agent = app.agent()
    const login = await agent.request('POST', '/api/accounts/session', { body: { email, password } })

    const forged = await agent.request('DELETE', '/api/accounts/session')
    expect(forged.status).toBe(403)
    expect(forged.body.error.code).toBe('auth.csrf_mismatch')

    const logout = await agent.request('DELETE', '/api/accounts/session', { headers: { 'x-csrf-token': login.body.csrf_token } })
    expect(logout.status).toBe(204)
    expect((await agent.request('GET', '/api/accounts/me')).status).toBe(401)
  })
})

test('accounts.login.show never redirects outside the site', async () => {
  for (const redirect of ['//evil.example', 'https://evil.example', '/\\evil.example']) {
    const page = await app.call('accounts.login.show', { query: { redirect }, headers: { 'x-inertia': 'true' } })
    expect(page.body.props.redirect).toBe('/')
  }
  const ok = await app.call('accounts.login.show', { query: { redirect: '/records' }, headers: { 'x-inertia': 'true' } })
  expect(ok.body.props.redirect).toBe('/records')
})
