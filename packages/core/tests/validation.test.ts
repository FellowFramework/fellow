// Standard Schema support and the compiled Zod fast path (ADR 0018).
import { afterAll, expect, test } from 'bun:test'
import { toStandardJsonSchema } from '@valibot/to-json-schema'
import { type } from 'arktype'
import * as v from 'valibot'
import { z } from 'zod'
import { defineRoute, executeRoute, resetEnv, setZodCompile, toJsonSchema, validate, type Identity } from '../src'
import { clientIssues } from '../../vue/src/form'

process.env.FELLOW_SECRET = 'test-secret-with-at-least-32-characters!'
resetEnv()
afterAll(() => setZodCompile(true))

const tenantId = '7d0c4c7e-3a2b-4d86-9c53-0f1a2b3c4d5e'
const identity: Identity = { subject: 'ana', tenantId, permissions: ['notes.note.create'] }

// Zod features whose semantics the compiled path must keep: coercion, defaults, transforms, refinements,
// stripping of unknown keys, optional and nullable fields, unions, arrays and nested objects.
const zodSchema = z.object({
  id: z.coerce.number().int().positive(),
  title: z.string().trim().min(1).max(20),
  slug: z.string().transform((s) => s.toLowerCase()),
  status: z.enum(['draft', 'published']).default('draft'),
  tags: z.array(z.string().min(1)).max(3),
  due: z.coerce.date().optional(),
  owner: z.object({ email: z.email(), name: z.string().nullable() }),
  kind: z.union([z.literal('a'), z.number()]),
  range: z.object({ from: z.number(), to: z.number() }).refine((r) => r.from <= r.to, 'from must not exceed to'),
})

const cases: unknown[] = [
  { id: '7', title: '  Hello ', slug: 'ABC', tags: ['x'], owner: { email: 'a@b.co', name: null }, kind: 'a', range: { from: 1, to: 2 }, extra: 'stripped' },
  { id: 3, title: 'T', slug: 's', status: 'published', tags: [], due: '2026-12-04', owner: { email: 'a@b.co', name: 'Ana' }, kind: 5, range: { from: 0, to: 0 } },
  { id: -1, title: '', slug: 1, status: 'gone', tags: ['', 'b', 'c', 'd'], owner: { email: 'nope' }, kind: true, range: { from: 3, to: 1 } },
  { id: 'abc', title: 'x'.repeat(30), slug: 'ok', tags: 'not-array', owner: null, kind: 'b', range: {} },
  null,
  'string',
]

test('the compiled Zod path returns exactly what the Zod runtime returns, valid and invalid', () => {
  for (const value of cases) {
    setZodCompile(false)
    const runtime = validate(zodSchema, value)
    setZodCompile(true)
    const compiled = validate(zodSchema, value)
    expect(compiled).toEqual(runtime)
  }
  const ok = validate<{ title: string; slug: string; status: string }>(zodSchema, cases[0])
  expect(ok.ok && ok.value).toMatchObject({ title: 'Hello', slug: 'abc', status: 'draft' })
  expect(ok.ok && 'extra' in ok.value).toBe(false)
})

const arkBody = type({ text: '1 <= string <= 20', 'tags?': 'string[] <= 3' })
const valibotBody = v.object({ text: v.pipe(v.string(), v.minLength(1), v.maxLength(20)), tags: v.optional(v.array(v.string())) })

function routeWith(body: Parameters<typeof defineRoute>[0]['input'] extends infer I ? (I extends { body?: infer B } ? B : never) : never, output = z.object({ text: z.string() })) {
  return defineRoute({
    id: 'notes.notes.create',
    method: 'POST',
    path: '/api/notes',
    input: { body },
    output,
    access: { permission: 'notes.note.create' },
    tenant: 'required',
    handler: ({ input }) => ({ text: (input.body as { text: string }).text, secret: 'never leaves' }),
  })
}
const post = (route: ReturnType<typeof routeWith>, body: unknown) =>
  executeRoute(route.contract, new Request('http://x/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { identity })

for (const [name, schema] of [['ArkType', arkBody], ['Valibot', valibotBody]] as const) {
  test(`a route validates its body with ${name} through the same pipeline`, async () => {
    const route = routeWith(schema)
    const ok = await post(route, { text: 'hello' })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ text: 'hello' })
    const bad = await post(route, { text: '' })
    expect(bad.status).toBe(422)
    const body = (await bad.json()) as { error: { code: string; details: { source: string; issues: { path: string; code: string; message: string }[] } } }
    expect(body.error.code).toBe('validation.failed')
    expect(body.error.details.source).toBe('body')
    expect(body.error.details.issues).toEqual([expect.objectContaining({ path: 'text', message: expect.any(String), code: expect.any(String) })])
  })
}

test('an ArkType output schema strips undeclared fields like Zod does', async () => {
  const route = routeWith(arkBody, type({ text: 'string', '+': 'delete' }) as never)
  const response = await post(route, { text: 'hi' })
  expect(await response.json()).toEqual({ text: 'hi' })
})

test('JSON Schema comes from Zod, from the Standard JSON Schema extension, or is permissive', () => {
  expect(toJsonSchema(z.object({ at: z.date() }))).toEqual({ type: 'object', properties: { at: { type: 'string', format: 'date-time' } }, required: ['at'], additionalProperties: false })
  expect(toJsonSchema(arkBody, 'input')).toMatchObject({ type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 20 } }, required: ['text'] })
  expect(toJsonSchema(toStandardJsonSchema(valibotBody), 'input')).toMatchObject({ type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 20 } }, required: ['text'] })
  // Plain Valibot has no JSON Schema extension; ArkType morphs have no JSON Schema equivalent: both become `{}`.
  expect(toJsonSchema(valibotBody)).toEqual({})
  expect(toJsonSchema(type('string.date.parse'))).toEqual({})
})

test('asynchronous schemas are refused with a clear message', () => {
  const asyncSchema = v.pipeAsync(v.string(), v.checkAsync(async () => true))
  expect(() => validate(asyncSchema, 'x')).toThrow('synchronous')
})

test('useForm reports the same field errors with Zod, ArkType and Valibot', () => {
  const zodForm = z.object({ text: z.string().min(1), tags: z.array(z.string().min(1)) })
  const arkForm = type({ text: 'string >= 1', tags: '(string >= 1)[]' })
  const valibotForm = v.object({ text: v.pipe(v.string(), v.minLength(1)), tags: v.array(v.pipe(v.string(), v.minLength(1))) })
  for (const schema of [zodForm, arkForm, valibotForm]) {
    expect(clientIssues(schema, { text: 'ok', tags: ['a'] })).toBeNull()
    expect(clientIssues(schema, { text: '', tags: ['a', ''] })?.map((issue) => issue.path)).toEqual(['text', 'tags.1'])
  }
  // The legacy safeParse shape keeps working.
  expect(clientIssues({ safeParse: () => ({ success: false, error: { issues: [{ path: ['x'], message: 'bad' }] } }) }, {})).toEqual([{ path: 'x', message: 'bad' }])
})
