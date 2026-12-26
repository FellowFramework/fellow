import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { z } from 'zod'
import {
  closeDb,
  configureCache,
  configureLogger,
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
  redirect,
  registerApp,
  resetApp,
  resetEnv,
  resetNotifications,
  runAsTenant,
  smtpChannel,
  startSession,
  webhookChannel,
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

  test('a recipient without an address is not reported as notified', async () => {
    configureNotifications({
      mail: smtpChannel({ url: 'smtp://127.0.0.1:1', from: 'noreply@x.test' }),
      sms: webhookChannel({ url: 'http://127.0.0.1:1' }),
      database: memoryChannel(),
    })
    expect(await notify({ subject: 'ana' }, assigned, { title: 'Memo' })).toEqual([
      { channel: 'mail', ok: false, skipped: 'no_address' },
      { channel: 'database', ok: true },
      { channel: 'sms', ok: false, skipped: 'no_address' },
    ])
    // With an address the message is tried, and a server that is down is a failure, not a skip.
    const [mail] = await notify({ subject: 'ana', email: 'ana@x.test' }, assigned, { title: 'Memo' })
    expect(mail).toMatchObject({ channel: 'mail', ok: false, error: expect.any(String) })
    expect(mail!.skipped).toBeUndefined()
  })

  test('an unconfigured channel logs the message in development and fails in production without logging it', async () => {
    const lines: string[] = []
    const saved = { NODE_ENV: process.env.NODE_ENV, FELLOW_ENV: process.env.FELLOW_ENV }
    const invite = defineNotification({ name: 'notes.user.invited', payload: z.object({ link: z.string() }), channels: { mail: ({ link }) => ({ subject: 'Invitation', text: `Open ${link}` }) } })
    const send = () => notify({ subject: 'ana', email: 'ana@x.test' }, invite, { link: 'https://app.test/invite#the-secret' })
    resetNotifications()
    configureLogger({ write: (entry) => void lines.push(JSON.stringify(entry)) })
    try {
      expect(await send()).toEqual([{ channel: 'mail', ok: true }])
      expect(lines.join('\n')).toContain('the-secret')
      for (const variable of ['NODE_ENV', 'FELLOW_ENV'] as const) {
        lines.length = 0
        process.env[variable] = 'production'
        const [result] = await send()
        process.env[variable] = saved[variable] ?? ''
        expect(result).toMatchObject({ channel: 'mail', ok: false, error: expect.stringContaining('"mail" is not configured') })
        expect(lines.join('\n')).toContain('notes.user.invited')
        expect(lines.join('\n')).not.toContain('the-secret')
      }
    } finally {
      configureLogger()
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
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

      // An image with a contentId goes inside the page of the message, and not beside it.
      expect(raw).not.toContain('multipart/related')
      const illustrated = (contentId: string) =>
        defineNotification({
          name: 'rooms.room.illustrated',
          payload: z.object({}),
          channels: { mail: () => ({ subject: 'Logo', text: 'Logo', html: '<img src="cid:logo">', attachments: [{ filename: 'logo.png', content: new Uint8Array([137, 80, 78, 71]), contentId }] }) },
        })
      await notify({ subject: 'bia', email: 'bia@x.test' }, illustrated('logo'), {})
      expect(messages.pop()).toMatch(/multipart\/related[\s\S]*cid:logo[\s\S]*Content-I[Dd]: <logo>\s[\s\S]*/)
      const [broken] = await notify({ subject: 'bia', email: 'bia@x.test' }, illustrated('logo>\r\nX-Other: 1'), {})
      expect(broken).toMatchObject({ ok: false, error: expect.stringContaining('needs a contentId without spaces') })
      expect(messages).toHaveLength(1)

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
  /** A provider with discovery, keys and token endpoint. `code` is whatever the test registers for a nonce and challenge. */
  async function startProvider(port = 0, more: (issuer: string) => Record<string, unknown> = () => ({})) {
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
    const grants = new Map<string, { nonce: string; challenge: string }>()
    const server: Bun.Server<undefined> = Bun.serve({
      port,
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
            ...more(issuer),
          })
        }
        if (url.pathname === '/jwks') return Response.json({ keys: [jwk] })
        if (url.pathname === '/token') {
          const form = new URLSearchParams(await request.text())
          const grant = grants.get(form.get('code')!)
          const digest = Buffer.from(new Bun.CryptoHasher('sha256').update(form.get('code_verifier')!).digest()).toString('base64url')
          if (!grant || digest !== grant.challenge) return Response.json({ error: 'invalid_grant' }, { status: 400 })
          const idToken = await new SignJWT({ nonce: grant.nonce, email: 'ana@idp.test' })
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
    return {
      port: server.port!,
      issuer: `http://localhost:${server.port}`,
      /** The person signs in at the provider: returns the query string of the callback. */
      signIn(authorize: URL): string {
        const code = crypto.randomUUID()
        grants.set(code, { nonce: authorize.searchParams.get('nonce')!, challenge: authorize.searchParams.get('code_challenge')! })
        return `?code=${code}&state=${authorize.searchParams.get('state')}`
      },
      stop: () => server.stop(true),
    }
  }

  const clientFor = (issuer: string) =>
    createOidcClient({ issuer, clientId: 'fellow-app', clientSecret: 'secret', redirectUri: 'http://app.test/callback', allowInsecureRequests: true })

  /** Login and callback routes, and a browser that keeps cookies between them. */
  function appFor(oidc: ReturnType<typeof createOidcClient>, origin = 'http://app.test') {
    const login = defineRoute({
      id: 'notes.oidc.start',
      method: 'GET',
      path: '/login',
      output: z.null(),
      status: 302,
      access: 'public',
      tenant: 'none',
      handler: async () => redirect((await oidc.authorizationUrl()).href),
    })
    const callback = defineRoute({
      id: 'notes.oidc.complete',
      method: 'GET',
      path: '/callback',
      output: z.object({ sub: z.string() }),
      access: 'public',
      tenant: 'none',
      handler: async ({ request }) => ({ sub: (await oidc.callback(request.url)).sub }),
    })
    return () => {
      const jar = new Map<string, string>()
      const send = async (contract: typeof login.contract | typeof callback.contract, path: string) => {
        const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
        const response = await executeRoute(contract, new Request(`${origin}${path}`, { headers: cookie ? { cookie } : {} }), { identity: null })
        for (const line of response.headers.getSetCookie()) {
          const [name, value] = line.split(';')[0]!.split('=') as [string, string]
          if (/max-age=0/i.test(line)) jar.delete(name)
          else jar.set(name, value)
        }
        return response
      }
      return {
        jar,
        start: async () => {
          const response = await send(login.contract, '/login')
          return { response, authorize: new URL(response.headers.get('location') ?? 'http://none.test') }
        },
        complete: (query: string) => send(callback.contract, `/callback${query}`),
      }
    }
  }

  const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code

  test('authorization code + PKCE against a provider; state is single-use', async () => {
    const provider = await startProvider()
    try {
      const oidc = clientFor(provider.issuer)
      const authorize = await oidc.authorizationUrl()
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
      const callback = `http://app.test/callback${provider.signIn(authorize)}`

      const claims = await oidc.callback(callback)
      expect(claims).toMatchObject({ sub: 'idp-ana', email: 'ana@idp.test' })
      await expect(oidc.callback(callback)).rejects.toMatchObject({ code: 'auth.oidc_state_invalid' })
      await expect(oidc.callback('http://app.test/callback?code=x&state=forged')).rejects.toMatchObject({ code: 'auth.oidc_state_invalid' })
    } finally {
      provider.stop()
    }
  })

  test('says where to sign out of the provider too, and nothing when the provider has no such address', async () => {
    const leaves = await startProvider(0, (issuer) => ({ end_session_endpoint: `${issuer}/logout` }))
    const stays = await startProvider()
    try {
      const url = await clientFor(leaves.issuer).endSessionUrl({ returnTo: 'http://app.test/login', idToken: 'the-id-token' })
      expect(url!.origin + url!.pathname).toBe(`${leaves.issuer}/logout`)
      expect(Object.fromEntries(url!.searchParams)).toEqual({ post_logout_redirect_uri: 'http://app.test/login', id_token_hint: 'the-id-token', client_id: 'fellow-app' })
      expect([...(await clientFor(leaves.issuer).endSessionUrl())!.searchParams.keys()]).toEqual(['client_id'])
      // The provider does not know where `/login` is.
      const goesTo = async (returnTo: string) => (await clientFor(leaves.issuer).endSessionUrl({ returnTo }))!.searchParams.get('post_logout_redirect_uri')
      expect(await goesTo('/login')).toBe('http://app.test/login')
      // It compares the text: a whole address goes as it was registered.
      expect(await goesTo('https://app.example.org')).toBe('https://app.example.org')
      expect(await clientFor(stays.issuer).endSessionUrl({ returnTo: 'http://app.test/login' })).toBeNull()
    } finally {
      leaves.stop()
      stays.stop()
    }
  })

  test('a login only finishes in the browser that started it', async () => {
    const provider = await startProvider()
    try {
      const browser = appFor(clientFor(provider.issuer))
      const attacker = browser()
      const victim = browser()
      const { response, authorize } = await attacker.start()
      const cookie = response.headers.get('set-cookie')!
      expect(cookie).toMatch(/^fellow_oidc_[0-9a-f]{16}=[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/)
      // Neither the cookie nor what it proves can be read from the address.
      expect(authorize.href).not.toContain([...attacker.jar.values()][0]!)
      const query = provider.signIn(authorize)

      // The link prepared by the attacker, opened with no cookie, with a login of its own, and with a made-up secret.
      const refused = await victim.complete(query)
      expect([refused.status, await errorCode(refused)]).toEqual([400, 'auth.oidc_state_invalid'])
      await victim.start()
      expect((await victim.complete(query)).status).toBe(400)
      victim.jar.set([...attacker.jar.keys()][0]!, 'x'.repeat(43))
      expect((await victim.complete(query)).status).toBe(400)

      // A refusal does not spend the attempt: whoever started it still finishes, once, and the cookie goes away.
      const done = await attacker.complete(query)
      expect([done.status, await done.json()]).toEqual([200, { sub: 'idp-ana' }])
      expect(attacker.jar.size).toBe(0)
      expect((await attacker.complete(query)).status).toBe(400)
    } finally {
      provider.stop()
    }
  })

  test('two tabs sign in at once; over HTTPS the cookie is __Host- and an unprefixed one is ignored', async () => {
    const provider = await startProvider()
    try {
      const tabs = appFor(clientFor(provider.issuer))()
      const first = await tabs.start()
      const second = await tabs.start()
      expect((await tabs.complete(provider.signIn(first.authorize))).status).toBe(200)
      expect((await tabs.complete(provider.signIn(second.authorize))).status).toBe(200)

      const secure = appFor(clientFor(provider.issuer), 'https://app.test')()
      const { response, authorize } = await secure.start()
      expect(response.headers.get('set-cookie')).toMatch(/^__Host-fellow_oidc_[^;]+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/)
      const [name, value] = [...secure.jar][0]!
      secure.jar.clear()
      secure.jar.set(name.replace('__Host-', ''), value) // what a sibling subdomain could plant
      const query = provider.signIn(authorize)
      expect((await secure.complete(query)).status).toBe(400)
      secure.jar.set(name, value)
      expect((await secure.complete(query)).status).toBe(200)
    } finally {
      provider.stop()
    }
  })

  test('a login started outside a request is refused by a callback route', async () => {
    const provider = await startProvider()
    try {
      const oidc = clientFor(provider.issuer)
      const query = provider.signIn(await oidc.authorizationUrl())
      const refused = await appFor(oidc)().complete(query)
      expect([refused.status, await errorCode(refused)]).toEqual([400, 'auth.oidc_state_invalid'])
      // And one started in a request does not finish outside it.
      const { authorize } = await appFor(oidc)().start()
      await expect(oidc.callback(`http://app.test/callback${provider.signIn(authorize)}`)).rejects.toMatchObject({ code: 'auth.oidc_state_invalid' })
    } finally {
      provider.stop()
    }
  })

  test('the same client recovers when the provider comes back, on the way out and on the way back', async () => {
    const reserved = await startProvider()
    const { port, issuer } = reserved
    reserved.stop()
    const oidc = clientFor(issuer)
    const browser = appFor(oidc)()
    const down = await browser.start()
    expect([down.response.status, await errorCode(down.response)]).toEqual([503, 'auth.idp_unavailable'])

    const provider = await startProvider(port)
    try {
      const { authorize } = await browser.start()
      const query = provider.signIn(authorize)
      // Another process receives the callback while the provider is unreachable: nothing is spent, a reload finishes.
      const other = clientFor('http://localhost:1')
      const elsewhere = appFor(other)()
      for (const [name, value] of browser.jar) elsewhere.jar.set(name, value)
      expect((await elsewhere.complete(query)).status).toBe(503)
      expect((await browser.complete(query)).status).toBe(200)
    } finally {
      provider.stop()
    }
  })
})
