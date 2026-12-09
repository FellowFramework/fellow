import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { z } from 'zod'
import {
  closeDb,
  configureCache,
  configureNotifications,
  createOidcClient,
  databaseChannel,
  defineEntity,
  defineFactory,
  defineNotification,
  defineRoute,
  endSession,
  executeRoute,
  getPool,
  listNotifications,
  markNotificationRead,
  memoryChannel,
  memoryStore,
  notify,
  registerApp,
  resetApp,
  resetEnv,
  resetNotifications,
  runAsTenant,
  smtpChannel,
  startSession,
} from '../src'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()

// Requires DATABASE_URL with the core migrations applied (`fellow migrate` in any app).
const enabled = !!process.env.DATABASE_URL
const tenant = crypto.randomUUID()

beforeAll(async () => {
  resetApp()
  configureCache(memoryStore())
  registerApp({
    modules: [
      {
        id: 'notes',
        version: '1.0.0',
        fellow: '^1.0.0-alpha.0',
        dependencies: {},
        permissions: { 'notes.note.write': 'Write' },
        roles: { 'notes.editor': { description: 'Edits', permissions: ['notes.note.write'] } },
        entitlements: [],
      },
    ],
  })
  if (enabled) {
    await getPool().unsafe(`
      drop table if exists fwtest_notes;
      create table fwtest_notes (id serial primary key, tenant_id uuid not null, title text not null, pinned boolean not null);
      alter table fwtest_notes enable row level security;
      alter table fwtest_notes force row level security;
      create policy tenant_isolation on fwtest_notes
        using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
        with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`)
  }
})
afterAll(async () => {
  if (enabled) {
    await getPool().unsafe('drop table if exists fwtest_notes')
    await getPool()`delete from fellow_sessions where subject like 'fwtest-%'`
  }
  resetNotifications()
  resetApp()
  await closeDb()
})

describe.skipIf(!enabled)('sessions and CSRF', () => {
  const login = defineRoute({
    id: 'notes.session.create',
    method: 'POST',
    path: '/login',
    input: { body: z.object({ subject: z.string() }) },
    output: z.object({ csrf: z.string() }),
    access: 'public',
    tenant: 'none',
    handler: ({ input }) => startSession({ subject: input.body.subject, tenantId: tenant, roles: ['notes.editor'] }),
  })
  const write = defineRoute({
    id: 'notes.notes.create',
    method: 'POST',
    path: '/notes',
    input: { body: z.object({}) },
    output: z.object({ subject: z.string(), permissions: z.array(z.string()) }),
    access: { permission: 'notes.note.write' },
    tenant: 'required',
    handler: ({ identity }) => ({ subject: identity!.subject, permissions: identity!.permissions }),
  })
  const logout = defineRoute({
    id: 'notes.session.delete',
    method: 'DELETE',
    path: '/login',
    output: z.null(),
    access: 'authenticated',
    tenant: 'none',
    status: 204,
    handler: async () => {
      await endSession()
      return null
    },
  })
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`http://x${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

  test('a session cookie authenticates, roles expand, writes require the CSRF token, logout revokes', async () => {
    const response = await executeRoute(login.contract, post('/login', { subject: 'fwtest-ana' }), { identity: null })
    const cookie = response.headers.get('set-cookie')!
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    const sessionId = /fellow_session=([^;]+)/.exec(cookie)![1]!
    const { csrf } = await response.json()

    // Only the hash of the cookie is stored.
    const [stored] = await getPool()`select id_hash from fellow_sessions where subject = 'fwtest-ana'`
    expect(stored.id_hash).not.toBe(sessionId)

    const withCookie = { cookie: `fellow_session=${sessionId}` }
    const noToken = await executeRoute(write.contract, post('/notes', {}, withCookie), {})
    expect(noToken.status).toBe(403)
    expect((await noToken.json()).error.code).toBe('auth.csrf_mismatch')

    const ok = await executeRoute(write.contract, post('/notes', {}, { ...withCookie, 'x-csrf-token': csrf }), {})
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ subject: 'fwtest-ana', permissions: ['notes.note.write'] })

    const out = await executeRoute(logout.contract, new Request('http://x/login', { method: 'DELETE', headers: { ...withCookie, 'x-csrf-token': csrf } }), {})
    expect(out.status).toBe(204)
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
    const after = await executeRoute(write.contract, post('/notes', {}, { ...withCookie, 'x-csrf-token': csrf }), {})
    expect(after.status).toBe(401)
  })

  test('bearer tokens do not need CSRF tokens (not sent automatically by browsers)', async () => {
    const { signToken } = await import('../src')
    const token = await signToken({ subject: 'fwtest-api', tenantId: tenant, roles: ['notes.editor'] })
    const response = await executeRoute(write.contract, post('/notes', {}, { authorization: `Bearer ${token}` }), {})
    expect(response.status).toBe(200)
  })
})

describe('notifications', () => {
  const assigned = defineNotification({
    name: 'notes.note.assigned',
    payload: z.object({ title: z.string() }),
    channels: {
      mail: (payload) => ({ subject: `Assigned: ${payload.title}`, text: payload.title }),
      database: (payload) => ({ title: payload.title }),
      sms: (payload) => ({ text: payload.title }),
    },
  })

  test('validates payloads, renders per channel and isolates channel failures', async () => {
    const mail = memoryChannel()
    configureNotifications({ mail, database: memoryChannel(), sms: { send: async () => Promise.reject(new Error('gateway down')) } })
    const results = await runAsTenant(tenant, () => notify({ subject: 'ana', email: 'ana@x.test' }, assigned, { title: 'Memo 1' }))
    expect(results).toEqual([
      { channel: 'mail', ok: true },
      { channel: 'database', ok: true },
      { channel: 'sms', ok: false, error: 'gateway down' },
    ])
    expect(mail.sent[0]).toMatchObject({ tenantId: tenant, message: { subject: 'Assigned: Memo 1' } })
    await expect(notify({ subject: 'ana' }, assigned, { title: 1 } as never)).rejects.toMatchObject({ code: 'validation.failed' })
  })

  test('the SMTP channel sends reply-to, sender, headers and attachments, and refuses header injection', async () => {
    // A minimal SMTP server: enough of the protocol for nodemailer to hand over one message.
    const messages: string[] = []
    const envelope: string[] = []
    const server = Bun.listen<{ inData: boolean; buffer: string }>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { inData: false, buffer: '' }
          socket.write('220 test ESMTP\r\n')
        },
        data(socket, chunk) {
          socket.data.buffer += chunk.toString()
          let end: number
          while ((end = socket.data.buffer.indexOf('\r\n')) >= 0) {
            const line = socket.data.buffer.slice(0, end)
            socket.data.buffer = socket.data.buffer.slice(end + 2)
            if (socket.data.inData) {
              if (line === '.') {
                socket.data.inData = false
                socket.write('250 queued\r\n')
              } else messages[messages.length - 1] += `${line}\n`
              continue
            }
            const command = line.slice(0, 4).toUpperCase()
            if (command === 'RCPT') envelope.push(line)
            if (command === 'DATA') {
              socket.data.inData = true
              messages.push('')
              socket.write('354 go on\r\n')
            } else if (command === 'QUIT') {
              socket.write('221 bye\r\n')
              socket.end()
            } else socket.write('250 ok\r\n')
          }
        },
      },
    })
    try {
      const invite = defineNotification({
        name: 'rooms.room.invited',
        payload: z.object({ room: z.string(), host: z.string(), replyTo: z.string() }),
        channels: {
          mail: (payload) => ({
            subject: `Convite: ${payload.room}`,
            text: `Entre na sala ${payload.room}.`,
            replyTo: payload.replyTo,
            from: 'Sala <sala@x.test>',
            headers: { 'X-SES-CONFIGURATION-SET': 'tracking' },
            attachments: [{ filename: 'convite.ics', content: 'BEGIN:VCALENDAR\r\nMETHOD:PUBLISH\r\nEND:VCALENDAR\r\n', contentType: 'text/calendar; method=PUBLISH' }],
          }),
        },
      })
      configureNotifications({ mail: smtpChannel({ url: `smtp://127.0.0.1:${server.port}`, from: 'noreply@x.test' }) })
      const sent = await notify({ subject: 'bia', email: 'bia@x.test' }, invite, { room: 'Pauta', host: 'Ana', replyTo: 'Ana <ana@x.test>' })
      expect(sent).toEqual([{ channel: 'mail', ok: true }])
      expect(messages).toHaveLength(1)
      const raw = messages[0]!
      expect(raw).toContain('From: Sala <sala@x.test>')
      expect(raw).toContain('Reply-To: Ana <ana@x.test>')
      expect(raw).toMatch(/^X-SES-Configuration-Set: tracking$/im) // header names are case-insensitive; nodemailer normalises them
      expect(raw).toContain('text/calendar; method=PUBLISH')
      expect(raw).toContain('filename=convite.ics')
      expect(raw).toMatch(/^To: bia@x\.test$/m)

      // A recipient with a name gets `Name <address>`; a stored name is folded onto one line and quoted when needed,
      // and the message is still delivered to the address alone.
      await notify({ subject: 'bia', email: 'bia@x.test', name: 'Silva,\r\n  Bia' }, invite, { room: 'Pauta', host: 'Ana', replyTo: 'ana@x.test' })
      expect(messages[1]).toMatch(/^To: "Silva, Bia" <bia@x\.test>$/m)
      expect(envelope.at(-1)).toBe('RCPT TO:<bia@x.test>')
      await notify({ subject: 'bia', email: 'bia@x.test', name: '  ' }, invite, { room: 'Pauta', host: 'Ana', replyTo: 'ana@x.test' })
      expect(messages[2]).toMatch(/^To: bia@x\.test$/m)
      messages.length = 1

      // A line break in a value would start new headers: the message is refused before it reaches the server.
      const injected = await notify({ subject: 'bia', email: 'bia@x.test' }, invite, { room: 'Pauta', host: 'Ana', replyTo: 'ana@x.test\r\nBcc: everyone@x.test' })
      expect(injected[0]).toMatchObject({ channel: 'mail', ok: false })
      expect(injected[0]!.error).toContain('replyTo must be a single line')
      expect(messages).toHaveLength(1)
    } finally {
      server.stop(true)
    }
  })

  test('mail headers the message sets itself cannot be overridden through headers', async () => {
    const mail = memoryChannel()
    configureNotifications({ mail })
    const sneaky = defineNotification({ name: 'notes.note.sneaky', payload: z.object({}), channels: { mail: () => ({ subject: 'x', text: 'x', headers: { 'Reply-To': 'other@x.test' } }) } })
    const [result] = await notify({ subject: 'ana', email: 'ana@x.test' }, sneaky, {})
    expect(result).toMatchObject({ ok: false })
    expect(result!.error).toContain('use replyTo')
    expect(mail.sent).toEqual([])
  })

  test.skipIf(!enabled)('the database channel stores in-app notifications isolated per tenant', async () => {
    configureNotifications({ mail: memoryChannel(), sms: memoryChannel(), database: databaseChannel() })
    await runAsTenant(tenant, () => notify({ subject: 'fwtest-ana' }, assigned, { title: 'Memo 2' }))
    const [item] = await runAsTenant(tenant, () => listNotifications('fwtest-ana', { unreadOnly: true }))
    expect(item!.title).toBe('Memo 2')
    expect(await runAsTenant(crypto.randomUUID(), () => listNotifications('fwtest-ana'))).toEqual([])
    expect(await runAsTenant(tenant, () => markNotificationRead('fwtest-ana', item!.id))).toBe(true)
    expect(await runAsTenant(tenant, () => listNotifications('fwtest-ana', { unreadOnly: true }))).toEqual([])
  })
})

describe.skipIf(!enabled)('factories', () => {
  const note = defineEntity({ name: 'notes.note', table: 'fwtest_notes', schema: z.object({ id: z.number(), tenant_id: z.string(), title: z.string(), pinned: z.boolean() }) })
  const factory = defineFactory(note, ({ sequence }) => ({ title: `Note ${sequence}`, pinned: false }))

  test('creates deterministic rows inside the current tenant only', async () => {
    factory.restart()
    expect(factory.make()).toEqual({ title: 'Note 1', pinned: false })
    const rows = await runAsTenant(tenant, () => factory.createMany(2, (index) => ({ pinned: index === 0 })))
    expect(rows.map((row) => [row.title, row.pinned, row.tenant_id])).toEqual([
      ['Note 2', true, tenant],
      ['Note 3', false, tenant],
    ])
    await expect(factory.create()).rejects.toMatchObject({ code: 'tenant.required' })
  })
})

describe('OpenID Connect', () => {
  test('authorization code + PKCE against a provider; state is single-use', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
    let nonce = ''
    let challenge = ''
    const server: Bun.Server<undefined> = Bun.serve({
      port: 0,
      async fetch(request): Promise<Response> {
        const url = new URL(request.url)
        const issuer: string = `http://localhost:${server.port}`
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
          })
        }
        if (url.pathname === '/jwks') return Response.json({ keys: [jwk] })
        if (url.pathname === '/token') {
          const form = new URLSearchParams(await request.text())
          const verifier = form.get('code_verifier')!
          const digest = Buffer.from(new Bun.CryptoHasher('sha256').update(verifier).digest()).toString('base64url')
          if (form.get('code') !== 'the-code' || digest !== challenge) return Response.json({ error: 'invalid_grant' }, { status: 400 })
          const idToken = await new SignJWT({ nonce, email: 'ana@idp.test' })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(issuer)
            .setAudience('fellow-app')
            .setSubject('idp-ana')
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(privateKey)
          return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken, expires_in: 300 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    try {
      const oidc = createOidcClient({
        issuer: `http://localhost:${server.port}`,
        clientId: 'fellow-app',
        clientSecret: 'secret',
        redirectUri: 'http://app.test/callback',
        allowInsecureRequests: true,
      })
      const authorize = await oidc.authorizationUrl()
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
      nonce = authorize.searchParams.get('nonce')!
      challenge = authorize.searchParams.get('code_challenge')!
      const state = authorize.searchParams.get('state')!
      const callback = `http://app.test/callback?code=the-code&state=${state}`

      const claims = await oidc.callback(callback)
      expect(claims).toMatchObject({ sub: 'idp-ana', email: 'ana@idp.test' })
      await expect(oidc.callback(callback)).rejects.toMatchObject({ code: 'auth.oidc_state_invalid' })
      await expect(oidc.callback('http://app.test/callback?code=x&state=forged')).rejects.toMatchObject({ code: 'auth.oidc_state_invalid' })
    } finally {
      server.stop(true)
    }
  })
})
