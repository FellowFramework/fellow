import { expect, test } from 'bun:test'
import { z } from 'zod'
import { appendResponseHeader, configureLogger, defineRoute, errors, executeRoute, getContext, listAudit, redirect, resetEnv, runAsTenant, setResponseHeader, signToken, transaction, type Identity } from '../src'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()

const tenantId = '7d0c4c7e-3a2b-4d86-9c53-0f1a2b3c4d5e'
const identity: Identity = { subject: 'ana', tenantId, permissions: ['notes.note.*'] }

const route = defineRoute({
  id: 'notes.notes.update',
  method: 'PUT',
  path: '/api/notes/:id',
  input: {
    params: z.object({ id: z.coerce.number().int() }),
    query: z.object({ notify: z.enum(['yes', 'no']).default('no') }),
    body: z.object({ text: z.string().min(1) }),
  },
  output: z.object({ id: z.number(), text: z.string(), notify: z.string(), tenant: z.string() }),
  access: { permission: 'notes.note.update' },
  tenant: 'required',
  handler: ({ input }) => {
    if (input.body.text === 'boom') throw new Error('database password is hunter2')
    if (input.body.text === 'missing') throw errors.notFound('notes.note.not_found')
    return { id: input.params.id, text: input.body.text, notify: input.query.notify, tenant: getContext()!.tenantId!, secret: 'never leaves' }
  },
})

test('a Response is sent by a route of another format and refused by a JSON route', async () => {
  const lines: Record<string, unknown>[] = []
  const get = (contract: Partial<Parameters<typeof defineRoute>[0]>) =>
    executeRoute(defineRoute({ id: 'notes.files.show', method: 'GET', path: '/api/file', access: 'public', tenant: 'none', output: z.any(), handler: () => null, ...contract } as never).contract, new Request('http://x/api/file'), { identity: null })
  const webp = () => new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: { 'content-type': 'image/webp' } })

  const image = await get({ contentType: 'image/png', output: z.instanceof(Response), handler: webp })
  expect([image.status, image.headers.get('content-type'), image.headers.get('x-content-type-options'), [...new Uint8Array(await image.arrayBuffer())]]).toEqual([206, 'image/webp', 'nosniff', [1, 2, 3]])
  const untyped = await get({ contentType: 'image/png', handler: () => new Response(new Uint8Array([1])) })
  expect(untyped.headers.get('content-type')).toBe('image/png')

  configureLogger({ write: (entry) => void lines.push(entry) })
  try {
    for (const contentType of [undefined, 'application/problem+json']) {
      const refused = await get({ contentType, handler: webp })
      expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([500, 'contract.output_invalid'])
    }
    expect(JSON.stringify(lines)).toContain('declare `contentType`')
  } finally {
    configureLogger()
  }

  const csv = await get({ contentType: 'text/csv', output: z.string(), handler: () => (appendResponseHeader('content-disposition', 'attachment; filename="a.csv"'), 'a;b') })
  expect([csv.headers.get('content-disposition'), await csv.text()]).toEqual(['attachment; filename="a.csv"', 'a;b'])
})

test('what was answered to somebody is not for a cache on the way, and what is public is as the route says', async () => {
  const ask = async (access: 'public' | 'authenticated', who: Identity | null, handler: () => unknown = () => 'x') => {
    const { contract } = defineRoute({ id: 'notes.files.show', method: 'GET', path: '/api/file', access, tenant: 'none', output: z.string(), contentType: 'text/plain', handler: handler as () => string })
    const response = await executeRoute(contract, new Request('http://x/api/file'), { identity: who })
    return [response.status, response.headers.get('cache-control')]
  }
  expect(await ask('public', null)).toEqual([200, null])
  expect(await ask('authenticated', identity)).toEqual([200, 'private, no-cache'])
  expect(await ask('authenticated', null)).toEqual([401, 'private, no-cache'])
  // A public page that says the name of who is signed in.
  expect(await ask('public', identity)).toEqual([200, 'private, no-cache'])
  expect(await ask('authenticated', identity, () => new Response('x', { headers: { 'cache-control': 'private, max-age=60' } }))).toEqual([200, 'private, max-age=60'])
  expect(await ask('authenticated', identity, () => (setResponseHeader('cache-control', 'no-store'), 'x'))).toEqual([200, 'no-store'])
})

test('HEAD ends the stream that the handler of GET opened, and keeps its headers', async () => {
  let ended = 0
  const stream = () => new Response(new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(1)), cancel: () => void ended++ }), { headers: { 'content-type': 'text/event-stream' } })
  const { contract } = defineRoute({ id: 'notes.files.show', method: 'GET', path: '/api/file', access: 'public', tenant: 'none', output: z.string(), contentType: 'text/event-stream', handler: stream as never })
  const head = await executeRoute(contract, new Request('http://x/api/file', { method: 'HEAD' }), { identity: null })
  expect([head.status, head.body, head.headers.get('content-type'), ended]).toEqual([200, null, 'text/event-stream', 1])
  const get = await executeRoute(contract, new Request('http://x/api/file'), { identity: null })
  expect([!!get.body, ended]).toEqual([true, 1])
  await get.body!.cancel()
})

test('a route sets a header in place of the one that is there, and an error goes out without it', async () => {
  const get = async (handler: () => unknown) => {
    const response = await executeRoute(
      defineRoute({ id: 'notes.files.show', method: 'GET', path: '/api/file', access: 'public', tenant: 'none', output: z.string(), contentType: 'text/html', handler: handler as () => string }).contract,
      new Request('http://x/api/file'),
      { identity: null },
    )
    return [response.status, ...['x-frame-options', 'cache-control', 'vary', 'set-cookie'].map((name) => response.headers.get(name))]
  }
  const headers = () => {
    setResponseHeader('Cache-Control', 'no-store')
    setResponseHeader('cache-control', 'public, max-age=60')
    setResponseHeader('X-Frame-Options', 'DENY')
    appendResponseHeader('vary', 'accept')
    appendResponseHeader('vary', 'cookie')
    appendResponseHeader('set-cookie', 'seen=1')
    return '<p>'
  }
  expect(await get(() => '<p>')).toEqual([200, 'SAMEORIGIN', null, null, null])
  expect(await get(headers)).toEqual([200, 'DENY', 'public, max-age=60', 'accept, cookie', 'seen=1'])
  // A page that could not be made is not to be kept for a minute; the cookie is still of who asked.
  const lost = () => {
    headers()
    throw errors.notFound('notes.file.not_found')
  }
  expect(await get(lost)).toEqual([404, 'SAMEORIGIN', 'private, no-cache', 'accept, cookie', 'seen=1'])
  // The same when the route returns it, as it does with the answer of another service.
  const passedOn = (status: number) => () => (headers(), new Response('upstream', { status }))
  expect(await get(passedOn(502))).toEqual([502, 'SAMEORIGIN', 'private, no-cache', 'accept, cookie', 'seen=1'])
  expect(await get(passedOn(206))).toEqual([206, 'DENY', 'public, max-age=60', 'accept, cookie', 'seen=1'])
  configureLogger({ write: () => {} })
  try {
    expect((await get(() => (setResponseHeader('Set-Cookie', 'a=1'), '<p>')))[0]).toBe(500)
  } finally {
    configureLogger()
  }
  setResponseHeader('x-anything', 'outside a request nothing happens')
})

const call = (body: unknown, options: { identity?: Identity | null; headers?: Record<string, string>; url?: string } = {}) =>
  executeRoute(
    route.contract,
    new Request(options.url ?? 'http://x/api/notes/7', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify(body),
    }),
    { params: { id: '7' }, ...('identity' in options && { identity: options.identity }) },
  )

test('validates input, binds the tenant and strips fields outside the output contract', async () => {
  const response = await call({ text: 'hello' }, { identity })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ id: 7, text: 'hello', notify: 'no', tenant: tenantId })
  expect(response.headers.get('x-request-id')).toBeString()
})

test('authenticates through a signed bearer token and rejects tampered ones', async () => {
  const token = await signToken(identity)
  expect((await call({ text: 'hi' }, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200)
  expect((await call({ text: 'hi' }, { headers: { authorization: `Bearer ${token.slice(0, -2)}xx` } })).status).toBe(401)
  expect((await call({ text: 'hi' })).status).toBe(401)
})

test('the tenant comes only from the verified identity, never from the request', async () => {
  const response = await call({ text: 'hi', tenant_id: 'other' }, { identity, headers: { 'x-tenant-id': 'other' }, url: 'http://x/api/notes/7?tenant=other' })
  expect((await response.json()).tenant).toBe(tenantId)
})

test('rejects missing permission, missing tenant and invalid input with stable codes', async () => {
  const code = async (response: Promise<Response>) => [(await response).status, (await (await response).json()).error.code]
  expect(await code(call({ text: 'hi' }, { identity: { ...identity, permissions: ['notes.note.read'] } }))).toEqual([403, 'auth.forbidden'])
  expect(await code(call({ text: 'hi' }, { identity: { ...identity, tenantId: null } }))).toEqual([403, 'tenant.required'])
  expect(await code(call({ text: '' }, { identity }))).toEqual([422, 'validation.failed'])
  expect(await code(call({ text: 'hi' }, { identity, url: 'http://x/api/notes/7?notify=maybe' }))).toEqual([422, 'validation.failed'])
  expect(await code(call({ text: 'missing' }, { identity }))).toEqual([404, 'notes.note.not_found'])
  expect(errors.forbidden()).toMatchObject({ status: 403, code: 'auth.forbidden', details: undefined })
  expect(errors.forbidden('notes.note.delete')).toMatchObject({ status: 403, code: 'auth.forbidden', details: { permission: 'notes.note.delete' } })
  expect(errors.forbidden('notes.locked', 'This note is locked.')).toMatchObject({ status: 403, code: 'notes.locked', message: 'This note is locked.' })
})

test('unexpected errors become a generic 500 without leaking internals', async () => {
  const original = console.error
  const logged: string[] = []
  console.error = (line: string) => void logged.push(line)
  try {
    const response = await call({ text: 'boom' }, { identity })
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(JSON.parse(text).error.code).toBe('internal.error')
    expect(text).not.toContain('hunter2')
    expect(logged.join()).toContain('hunter2') // still available to operators
  } finally {
    console.error = original
  }
})

test('a defined route is a Nitro-compatible handler carrying its contract', async () => {
  const response = await route({
    req: new Request('http://x/api/notes/9', { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${await signToken(identity)}` }, body: '{"text":"ok"}' }),
    context: { params: { id: '9' } },
  })
  expect((await response.json()).id).toBe(9)
  expect(route.contract.id).toBe('notes.notes.update')
})

test('external signed webhook routes bypass Bearer auth, accept vendor +json content types and expose rawBody', async () => {
  const webhook = defineRoute({
    id: 'hooks.video.receive',
    method: 'POST',
    path: '/api/hooks/video',
    access: 'public',
    tenant: 'none',
    signature: 'external',
    maxBodyBytes: 64,
    output: z.object({ ok: z.boolean(), rawLen: z.number(), auth: z.string(), same: z.boolean() }),
    handler: async ({ request, rawBody }) => ({
      ok: true,
      rawLen: rawBody?.length ?? -1,
      auth: request.headers.get('authorization') ?? '',
      same: rawBody === (await request.text()),
    }),
  })
  const payload = '{"event":"room_finished"}'
  const rawJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJod2sifQ.sig'
  const response = await executeRoute(
    webhook.contract,
    new Request('http://x/api/hooks/video', {
      method: 'POST',
      headers: { authorization: rawJwt, 'content-type': 'application/webhook+json' },
      body: payload,
    }),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: true, rawLen: payload.length, auth: rawJwt, same: true })

  // Size limit still applies on external webhooks.
  const tooBig = await executeRoute(
    webhook.contract,
    new Request('http://x/api/hooks/video', {
      method: 'POST',
      headers: { authorization: rawJwt, 'content-type': 'application/webhook+json' },
      body: 'x'.repeat(65),
    }),
  )
  expect(tooBig.status).toBe(413)

  // Standard JSON routes also accept RFC 6839 +json content types.
  const vendorJson = await call({ text: 'vendor' }, { identity, headers: { 'content-type': 'application/vnd.api+json; charset=utf-8' } })
  expect(vendorJson.status).toBe(200)
  expect((await vendorJson.json()).text).toBe('vendor')
})

test('redirect() emits a 3xx response with Location header and empty body', async () => {
  const go = defineRoute({
    id: 'notes.notes.go',
    method: 'GET',
    path: '/go',
    access: 'public',
    tenant: 'none',
    output: z.null(),
    handler: () => redirect('/target'),
  })
  const temp = defineRoute({
    id: 'notes.notes.temp',
    method: 'GET',
    path: '/temp',
    access: 'public',
    tenant: 'none',
    output: z.null(),
    handler: () => redirect('https://example.test/sso', 307),
  })
  const r1 = await executeRoute(go.contract, new Request('http://x/go'))
  expect(r1.status).toBe(302)
  expect(r1.headers.get('location')).toBe('/target')
  expect(await r1.text()).toBe('')

  const r2 = await executeRoute(temp.contract, new Request('http://x/temp'))
  expect(r2.status).toBe(307)
  expect(r2.headers.get('location')).toBe('https://example.test/sso')
  expect(await r2.text()).toBe('')
})

test.skipIf(!process.env.DATABASE_URL)('redirect() inside a transaction is of the response too', async () => {
  const save = defineRoute({
    id: 'notes.notes.save',
    method: 'POST',
    path: '/save',
    access: 'public',
    tenant: 'none',
    output: z.null(),
    handler: () => transaction(() => transaction(async () => redirect('/saved', 303))),
  })
  const response = await executeRoute(save.contract, new Request('http://x/save', { method: 'POST' }))
  expect([response.status, response.headers.get('location'), await response.text()]).toEqual([303, '/saved', ''])
})

test.skipIf(!process.env.DATABASE_URL)('audit records the created resource id from output.id and custom resourceId', async () => {
  const auditTenant = crypto.randomUUID()
  const auditIdentity: Identity = { subject: 'auditor', tenantId: auditTenant, permissions: ['notes.note.*'] }
  const createdId = crypto.randomUUID()
  const createRoute = defineRoute({
    id: 'notes.notes.create',
    method: 'POST',
    path: '/api/notes',
    input: { body: z.object({ text: z.string() }) },
    output: z.object({ id: z.string(), text: z.string() }),
    access: { permission: 'notes.note.create' },
    tenant: 'required',
    audit: true,
    handler: ({ input }) => ({ id: createdId, text: input.body.text }),
  })
  const customRoute = defineRoute({
    id: 'notes.notes.issue',
    method: 'POST',
    path: '/api/notes/issue',
    input: { body: z.object({ code: z.string() }) },
    output: z.object({ code: z.string() }),
    access: { permission: 'notes.note.create' },
    tenant: 'required',
    audit: { action: 'notes.custom.issued', resourceId: (output) => output.code },
    handler: ({ input }) => ({ code: input.body.code }),
  })

  const r1 = await executeRoute(
    createRoute.contract,
    new Request('http://x/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"hello"}' }),
    { identity: auditIdentity },
  )
  expect(r1.status).toBe(200)

  const r2 = await executeRoute(
    customRoute.contract,
    new Request('http://x/api/notes/issue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"DOC-42"}' }),
    { identity: auditIdentity },
  )
  expect(r2.status).toBe(200)

  const entries = await runAsTenant(auditTenant, () => listAudit())
  const byAction = new Map(entries.map((entry) => [entry.action, entry]))
  expect(byAction.get('notes.notes.create')).toMatchObject({ resource_type: 'notes.notes', resource_id: createdId })
  expect(byAction.get('notes.custom.issued')).toMatchObject({ resource_type: 'notes.notes', resource_id: 'DOC-42' })
})
