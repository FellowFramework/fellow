import { expect, test } from 'bun:test'
import { z } from 'zod'
import { defineRoute, errors, executeRoute, getContext, resetEnv, signToken, type Identity } from '../src'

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
