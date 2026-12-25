import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as fastCheck from 'fast-check'
import { closeDb, defineRoute, executeRoute, sql, z } from '../src/index'
import { arbitraryOf, edgesOf, plainest, type FastCheck } from '../src/arbitraries'
import { checkContracts, patience, type ContractsHost } from '../src/contract-check'
import { createTestApp, testIdentity, type CallOptions, type ContractFailure, type ContractsReport, type TestApp } from '../src/testing'
import type { RouteContract } from '../src/route'
import { toJsonSchema, validate } from '../src/validation'

const fetchOfBun = globalThis.fetch
// Without a cast: the compiler compares the part of fast-check this package describes with the real one.
const fc: FastCheck = fastCheck

describe('values from a contract', () => {
  const SCHEMAS: Record<string, z.ZodType> = {
    text: z.string().min(2).max(10),
    choice: z.enum(['a', 'b']),
    literal: z.literal(['x', 3, null]),
    whole: z.number().int().min(-3).max(7),
    int32: z.int32(),
    money: z.number().multipleOf(0.01).min(0).max(1000),
    decimal: z.number().gt(0).lt(1),
    id: z.uuid(),
    email: z.email(),
    url: z.url(),
    day: z.iso.date(),
    moment: z.iso.datetime(),
    hour: z.iso.time(),
    ip: z.ipv4(),
    code: z.string().regex(/^[A-Z]{2}-\d{4}$/),
    list: z.array(z.string().max(5)).min(1).max(3),
    pair: z.tuple([z.string(), z.number()]),
    record: z.record(z.string(), z.boolean()),
    optional: z.object({ a: z.string().optional(), b: z.number().nullable(), c: z.boolean().default(true) }),
    union: z.union([z.object({ kind: z.literal('a'), a: z.string() }), z.object({ kind: z.literal('b'), b: z.number() })]),
    choiceOfObjects: z.discriminatedUnion('kind', [z.object({ kind: z.literal('a') }), z.object({ kind: z.literal('b'), items: z.array(z.uuid()) })]),
    both: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number().int() })),
    strict: z.strictObject({ a: z.string() }),
    anything: z.unknown(),
    unicode: z.string().trim().min(1).max(200),
  }
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    test(`${name}: most drawn values are accepted`, async () => {
      const drawn = await fc.sample(arbitraryOf(fc, toJsonSchema(schema, 'input')), { numRuns: 200, seed: 7 })
      const refused = drawn.filter((value) => !validate(schema, value === undefined ? undefined : JSON.parse(JSON.stringify(value))).ok)
      expect(refused.length).toBeLessThan(100)
    })
  }

  test('a recursive schema ends', async () => {
    const node: z.ZodType = z.object({ name: z.string(), children: z.lazy(() => z.array(node)) })
    const drawn = await fc.sample(arbitraryOf(fc, toJsonSchema(node, 'input')), { numRuns: 100, seed: 7 })
    expect(drawn.every((value) => validate(node, JSON.parse(JSON.stringify(value))).ok)).toBe(true)
  })

  test('a given value is used for the fields of its name, and others are tried too', async () => {
    const drawn = (await fc.sample(arbitraryOf(fc, toJsonSchema(z.object({ id: z.uuid() }), 'input'), { values: { id: 'given' } }), { numRuns: 200, seed: 7 })) as { id: string }[]
    const given = drawn.filter(({ id }) => id === 'given').length
    expect(given).toBeGreaterThan(120)
    expect(given).toBeLessThan(200)
  })

  test('an input to start from has the given values, plain text and dates of these times', async () => {
    const schema = z.object({ id: z.uuid(), text: z.string().max(50), day: z.iso.date() })
    const drawn = (await fc.sample(arbitraryOf(fc, toJsonSchema(schema, 'input'), { values: { id: 'given' }, plain: true }), { numRuns: 300, seed: 7 })) as { id: string; text: string; day: string }[]
    expect(drawn.every(({ id }) => id === 'given')).toBe(true)
    expect(drawn.every(({ text }) => /^[ -~]{0,20}$/.test(text))).toBe(true)
    expect(drawn.every(({ day }) => day >= '1990' && day < '2061')).toBe(true)
  })

  /** What one change at a time makes of `value`, without the ones the contract refuses. */
  const limits = (schema: z.ZodType, value: unknown, others: unknown[] = [], given = {}) =>
    edgesOf(toJsonSchema(schema, 'input'), value, given, others)
      .map((change) => change(value))
      .filter((other) => validate(schema, other).ok)

  test('each field is put at its limits, one at a time', () => {
    const schema = z.object({ size: z.number().int().min(1).max(9), note: z.string().max(3).optional(), id: z.string() })
    expect(limits(schema, { size: 5, note: 'ab', id: 'mine' }, [], { id: 'mine' })).toEqual([
      { size: 1, note: 'ab', id: 'mine' },
      { size: 1, note: 'ab', id: 'mine' },
      { size: 9, note: 'ab', id: 'mine' },
      { size: 5, id: 'mine' },
      ...['', ' ', 'xxx', "O'N", 'a\u0000b'].map((note) => ({ size: 5, note, id: 'mine' })),
    ])
  })

  test('what the value does without has its limits too, in the parts of another value', () => {
    const address = z.object({ city: z.string().max(2), zip: z.string().regex(/^\d+$/) })
    const schema = z.object({ address: address.nullable().optional(), place: z.object({ name: z.string().max(1) }).optional(), tags: z.array(z.object({ name: z.string().min(1).max(1) })) })
    const known = [{ address: null, tags: [] }, { address: { city: 'ab', zip: '1' }, place: { name: 'p' }, tags: [{ name: 'k' }, { name: 'l' }] }]
    const found = limits(schema, { tags: [] }, known)
    expect(found).toContainEqual({ place: { name: '' }, tags: [] })
    expect(found).toContainEqual({ address: { city: '', zip: '1' }, tags: [] })
    expect(found).toContainEqual({ address: null, tags: [] })
    expect(found).toContainEqual({ tags: [{ name: ' ' }, { name: 'l' }] })
    expect(limits(schema, { tags: [] }).every((value) => !(value as { address?: object }).address)).toBe(true)
    // The change keeps what the input it is put in already has.
    const other = { address: { city: 'cd', zip: '9' }, tags: [{ name: 'm' }, { name: 'n' }] }
    const changed = edgesOf(toJsonSchema(schema, 'input'), { tags: [] }, {}, known).map((change) => change(other))
    expect(changed).toContainEqual({ ...other, address: { city: '', zip: '9' } })
    expect(changed).toContainEqual({ ...other, tags: [{ name: ' ' }, { name: 'n' }] })
    // Text with a pattern has the lookalikes the pattern takes.
    expect(limits(z.object({ number: z.string().regex(/^\d{1,12}$/) }), { number: '7' })).toEqual([{ number: '0' }, { number: '9999999999' }])
    // A body does not have to be an object.
    expect(limits(z.string().max(2), 'ab')).toContain('')
    expect(limits(z.array(z.number().int().min(4).max(5)), [4, 4])).toContainEqual([5, 4])
  })

  test('every member of a union has its limits, and so has each side of an intersection', () => {
    const union = z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), text: z.string().max(1) }), z.object({ kind: z.literal('b'), size: z.number().int().min(2).max(3) })])
    const found = limits(union, { kind: 'a', text: 'k' }, [{ kind: 'b', size: 2 }])
    expect(found).toContainEqual({ kind: 'a', text: '' })
    expect(found).toContainEqual({ kind: 'b', size: 3 })
    const both = z.intersection(z.object({ text: z.string().max(1) }), z.object({ size: z.number().int().min(2).max(3) }))
    expect(limits(both, { text: 'k', size: 2 })).toContainEqual({ text: 'k', size: 3 })
    expect(limits(both, { text: 'k', size: 2 })).toContainEqual({ text: '', size: 2 })
    // Zod joins the two sides, and another library may leave them apart.
    const apart = { allOf: [{ type: 'object', properties: { text: { type: 'string' } } }, { type: 'object', properties: { size: { type: 'integer', maximum: 3 } } }] }
    expect(edgesOf(apart, { text: 'k', size: 2 }).map((change) => change({ text: 'k', size: 2 }))).toContainEqual({ text: 'k', size: 3 })
  })

  test('the plainest value has only what the contract asks for, and what must stay', () => {
    const schema = z.object({
      name: z.string(),
      note: z.string().optional(),
      boss: z.uuid().nullable(),
      tags: z.array(z.string()),
      lines: z.array(z.object({ product: z.string(), note: z.string().optional() })).min(1),
      inner: z.object({ kept: z.string(), left: z.number().optional() }),
      row: z.string().optional(),
      rows: z.array(z.string()),
    })
    const drawn = { name: 'k', note: 'x', boss: crypto.randomUUID(), tags: ['a'], lines: [{ product: 'p', note: 'n' }], inner: { kept: 'k', left: 1 }, row: 'mine', rows: ['mine'] }
    expect(plainest(drawn, (value) => validate(schema, value).ok, (value) => JSON.stringify(value).includes('mine'))).toEqual({ name: 'k', boss: null, tags: [], lines: [{ product: 'p' }], inner: { kept: 'k' }, row: 'mine', rows: ['mine'] })
    // One of the two is asked for: the last one stays.
    const either = z.object({ mail: z.string().optional(), phone: z.string().optional() }).refine((value) => value.mail ?? value.phone)
    expect(plainest({ mail: 'm', phone: 'p' }, (value) => validate(either, value).ok, () => false)).toEqual({ phone: 'p' })
    expect(plainest(['a'], () => false, () => false)).toEqual(['a'])
  })

  test('a file cannot be drawn, and the reason says so', () => {
    expect(() => arbitraryOf(fc, toJsonSchema(z.object({ photo: z.file() }), 'input'))).toThrow('photo: takes a file')
  })
})

/** Handlers with one defect each, and the rule that must find it. */
const DEFECTS: Record<string, { rule: ContractFailure['rule']; says: string; code: string }> = {
  'empty-text': { rule: 'accepted-input', says: 'undefined', code: `method: 'POST', input: { body: z.object({ title: z.string() }) }, output: z.object({ initial: z.string() }), handler: ({ input }) => ({ initial: input.body.title[0]!.toUpperCase() })` },
  output: { rule: 'output', says: 'average', code: `method: 'POST', input: { body: z.object({ values: z.array(z.number().int().min(0).max(9)).max(5) }) }, output: z.object({ average: z.number() }), handler: ({ input }) => ({ average: input.body.values.reduce((sum, value) => sum + value, 0) / input.body.values.length })` },
  // Only a draw has other alphabets, so repeating it takes the path and not only the seed.
  rare: { rule: 'accepted-input', says: 'unlucky', code: `method: 'POST', input: { body: z.object({ text: z.string().max(10) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const { text } = input.body; if (/[^\\x00-\\x7f]/.test(text) && !text.startsWith("O'Neill")) throw new Error('unlucky'); return { ok: true } }` },
  // A row that does not exist, named by the input and not by the caller: the route owes an answer.
  foreign: { rule: 'accepted-input', says: 'department_id', code: `method: 'POST', input: { body: z.object({ department_id: z.uuid() }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { throw Object.assign(new Error('violates foreign key constraint'), { errno: '23503', detail: 'Key (department_id)=(' + input.body.department_id + ') is not present in table "departments".' }) }` },
  // Nothing is missing on this computer: the query is too slow for this input.
  slow: { rule: 'accepted-input', says: 'exceeded', code: `method: 'POST', input: { body: z.object({ text: z.string() }) }, output: z.object({ ok: z.boolean() }), handler: () => { throw new FellowError('db.timeout', 'The database query exceeded 5000ms and was canceled.', { status: 503 }) }` },
  // Any of the optional ids answers 404 before the blank name is looked at, and a drawn input has half of them.
  crowded: { rule: 'accepted-input', says: 'blank name', code: `method: 'PATCH', input: { body: z.object({ name: z.string().min(1).max(50).optional(), ...Object.fromEntries('abcdefghijklmn'.split('').map((letter) => [letter + '_id', z.uuid().nullable().optional()])) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const { name, ...ids } = input.body; if (Object.values(ids).some(Boolean)) throw errors.notFound('route.not_found', 'Not found.'); if (name?.trim() === '') throw new Error('blank name'); return { ok: true } }` },
  // The first case takes the name, and the limits of the note come after it.
  taken: { rule: 'accepted-input', says: 'quoted note', code: `method: 'POST', errors: ['fwcon.taken'], input: { body: z.object({ name: z.string().min(1).max(40), note: z.string().max(20) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const names = ((globalThis as any).fwconNames ??= new Set()); if (names.has(input.body.name)) throw errors.conflict('fwcon.taken', 'In use.'); if (input.body.note.includes("O'Neill")) throw new Error('quoted note'); names.add(input.body.name); return { ok: true } }` },
  // The pattern says what a date looks like, and not that the day exists. One of these years comes once in 300 draws.
  day: { rule: 'accepted-input', says: 'no such day', code: `method: 'POST', errors: ['fwcon.far'], input: { body: z.object({ day: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const [year, month, day] = input.body.day.split('-').map(Number) as [number, number, number]; if (year < 2000 || year > 2030) throw errors.conflict('fwcon.far', 'Not these years.'); if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) throw new Error('no such day'); return { ok: true } }` },
  // The plainest input has no address, and the limit is in one.
  nested: { rule: 'accepted-input', says: 'no city', code: `method: 'POST', input: { body: z.object({ address: z.object({ street: z.string().max(30), city: z.string().max(30) }).optional() }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (input.body.address?.city === '') throw new Error('no city'); return { ok: true } }` },
  // Empty is not a code, so the plainest input is refused, and every limit put in it would be too. With an id, it is a 404.
  coded: { rule: 'accepted-input', says: 'quoted note', code: `method: 'POST', errors: ['fwcon.taken', 'fwcon.code'], input: { body: z.object({ code: z.string().max(9), name: z.string().min(1).max(40), note: z.string().max(20), ...Object.fromEntries('abcdefghijkl'.split('').map((letter) => [letter + '_id', z.uuid().optional()])) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const { code, name, note, ...ids } = input.body; if (Object.values(ids).some(Boolean)) throw errors.notFound('route.not_found', 'Not found.'); if (!code) throw errors.conflict('fwcon.code', 'Not a code.'); const names = ((globalThis as any).fwconNames ??= new Set()); if (names.has(name)) throw errors.conflict('fwcon.taken', 'In use.'); if (note.includes("O'Neill")) throw new Error('quoted note'); names.add(name); return { ok: true } }` },
  // The route asks for one of the four, and its contract does not say so: with only what the contract asks for, it refuses all.
  either: { rule: 'accepted-input', says: 'quoted note', code: `method: 'POST', errors: ['fwcon.taken', 'fwcon.unreachable'], input: { body: z.object({ mail: z.string().optional(), phone: z.string().optional(), post: z.string().optional(), door: z.string().optional(), name: z.string().min(1).max(40), note: z.string().max(20) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const { name, note, ...ways } = input.body; if (Object.values(ways).every((way) => way === undefined)) throw errors.conflict('fwcon.unreachable', 'How to reach you?'); const names = ((globalThis as any).fwconNames ??= new Set()); if (names.has(name)) throw errors.conflict('fwcon.taken', 'In use.'); if (note.includes("O'Neill")) throw new Error('quoted note'); names.add(name); return { ok: true } }` },
  'schema-throws': { rule: 'accepted-input', says: 'JSON', code: `method: 'POST', input: { body: z.object({ filter: z.string().transform((text) => JSON.parse(text)) }) }, output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true })` },
}
const GOOD: Record<string, string> = {
  // Refuses everything, for a reason that is not in the contract.
  closed: `method: 'POST', errors: ['fwcon.closed'], input: { body: z.object(Object.fromEntries('abcdefgh'.split('').map((letter) => [letter, z.string().max(9)]))) }, output: z.object({ ok: z.boolean() }), handler: () => { throw errors.conflict('fwcon.closed', 'Closed.') }`,
  declared: `method: 'POST', errors: ['fwcon.busy'], input: { body: z.object({ size: z.number().int().min(0).max(10) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (input.body.size > 3) throw errors.conflict('fwcon.busy', 'Busy.'); return { ok: true } }`,
  named: `method: 'POST', errors: ['fwcon.taken'], input: { body: z.object({ name: z.string().min(1).max(40), note: z.string().max(20) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { const names = ((globalThis as any).fwconNames ??= new Set()); if (names.has(input.body.name)) throw errors.conflict('fwcon.taken', 'In use.'); names.add(input.body.name); return { ok: true } }`,
  picky: `method: 'POST', errors: ['fwcon.quote'], input: { body: z.object({ word: z.string().max(9) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (/['\\u0000]/.test(input.body.word)) throw errors.conflict('fwcon.quote', 'Without quotes.'); return { ok: true } }`,
  undeclared: `method: 'POST', input: { body: z.object({ size: z.number().int().min(0).max(10) }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (input.body.size > 3) throw errors.conflict('fwcon.busy', 'Busy.'); return { ok: true } }`,
  // An empty segment is another path: it never arrives here.
  slug: `method: 'GET', path: '/api/fwcon/slug/:slug', input: { params: z.object({ slug: z.string() }) }, output: z.object({ first: z.string() }), handler: ({ input }) => ({ first: input.params.slug[0]!.toUpperCase() })`,
  get: `method: 'GET', path: '/api/fwcon/get/:id', input: { params: z.object({ id: z.uuid() }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (!(globalThis as any).fwconRows?.has(input.params.id)) throw errors.notFound('route.not_found', 'Not found.'); return { ok: true } }`,
  query: `method: 'GET', input: { query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), search: z.string().max(50).optional() }) }, output: z.object({ limit: z.number() }), handler: ({ input }) => ({ limit: input.query.limit })`,
  // The row is gone after the first time: every other case needs one of its own.
  remove: `method: 'DELETE', path: '/api/fwcon/remove/:id', input: { params: z.object({ id: z.uuid() }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (!(globalThis as any).fwconRows?.delete(input.params.id)) throw errors.notFound('route.not_found', 'Not found.'); return { ok: true } }`,
  approve: `method: 'POST', path: '/api/fwcon/approve/:id', errors: ['fwcon.not_waiting'], input: { params: z.object({ id: z.uuid() }) }, output: z.object({ ok: z.boolean() }), handler: ({ input }) => { if (!(globalThis as any).fwconWaiting?.delete(input.params.id)) throw errors.conflict('fwcon.not_waiting', 'Nothing to approve.'); return { ok: true } }`,
  limited: `method: 'GET', middleware: [rateLimit({ limit: 2, window: 60 })], output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true })`,
}

const route = (name: string, code: string, extra = "access: 'public', tenant: 'none'") =>
  `import { defineRoute, errors, FellowError, rateLimit, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'fwcon.${name}', ${code.includes(' path: ') ? '' : `path: '/api/fwcon/${name}', `}${extra}, ${code} })\n`

const memory = globalThis as { fwconRows?: Set<string>; fwconWaiting?: Set<string>; fwconNames?: Set<string>; fwconServer?: string }
/** The rows of the fixture, in memory: created for each route, and again after a case that changed them. */
const seed = async (_tenant: string, name: string) => {
  const id = crypto.randomUUID()
  ;(memory.fwconRows ??= new Set()).add(id)
  if (name === 'fwcon.approve') (memory.fwconWaiting ??= new Set()).add(id)
  // Each check has a tenant of its own, without the names of the one before.
  if (['fwcon.taken', 'fwcon.coded', 'fwcon.either', 'fwcon.named'].includes(name)) memory.fwconNames = new Set()
  return { id }
}

let dir: string
let app: TestApp
let server: ReturnType<typeof Bun.serve>

beforeAll(async () => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('here') })
  memory.fwconServer = server.url.href
  dir = mkdtempSync(join(import.meta.dir, '.tmp-contracts-'))
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
  const files: Record<string, string> = {
    'package.json': '{"name":"fwcon-app","private":true,"type":"module"}',
    'modules/fwcon/module.ts': `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'fwcon', version: '0.1.0', name: 'Contracts fixture', fellow: '*', dependencies: {}, entitlements: ['fwcon.sold'], permissions: { 'fwcon.note.read': 'Read notes' } })\n`,
    ...Object.fromEntries(Object.entries(DEFECTS).map(([name, { code }]) => [`modules/fwcon/routes/${name}.ts`, route(name, code)])),
    ...Object.fromEntries(Object.entries(GOOD).map(([name, code]) => [`modules/fwcon/routes/${name}.ts`, route(name, code)])),
    'modules/fwcon/routes/guarded.ts': route('guarded', `method: 'GET', input: { params: z.object({}) }, output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true })`, "access: { permission: 'fwcon.note.read' }, tenant: 'required'"),
    'modules/fwcon/routes/digits.ts': route('digits', `method: 'POST', input: { body: z.object({ document: z.string().refine((text) => text === '529.982.247-25', 'Invalid document.') }) }, output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true })`),
    'modules/fwcon/routes/outside.ts': route('outside', `method: 'GET', output: z.object({ ok: z.boolean() }), handler: async () => ({ ok: (await fetch('https://service.example/status')).ok })`),
    'modules/fwcon/routes/outside-wrapped.ts': route('outside-wrapped', `method: 'GET', output: z.object({ ok: z.boolean() }), handler: async () => { try { return { ok: (await fetch('https://other.example/status')).ok } } catch { throw new Error('The service failed.') } }`),
    'modules/fwcon/routes/local.ts': route('local', `method: 'GET', output: z.object({ text: z.string() }), handler: async () => ({ text: await (await fetch((globalThis as any).fwconServer)).text() })`),
    'modules/fwcon/routes/photo.ts': route('photo', `method: 'POST', input: { body: z.object({ photo: z.file() }) }, output: z.object({ size: z.number() }), handler: ({ input }) => ({ size: input.body.photo.size })`),
    'modules/fwcon/routes/author.ts': route('author', `method: 'POST', output: z.object({ ok: z.boolean() }), handler: ({ identity }) => { throw Object.assign(new Error('violates foreign key constraint'), { errno: '23503', detail: 'Key (created_by)=(' + identity.subject + ') is not present in table "users".' }) }`, "access: 'authenticated', tenant: 'none'"),
    'modules/fwcon/routes/flagged.ts': route('flagged', `method: 'GET', flag: 'fwcon.new', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true })`, "access: 'authenticated', tenant: 'none'"),
    'modules/fwcon/routes/stream.ts': route('stream', `method: 'GET', contentType: 'text/event-stream', output: z.any(), handler: () => new Response(new ReadableStream({ start(controller) { controller.enqueue('data: 1\\n\\n') } }), )`),
    'modules/fwcon/routes/mailer.ts': route('mailer', `method: 'POST', input: { body: z.object({ to: z.string() }) }, output: z.object({ ok: z.boolean() }), handler: () => { throw new FellowError('fwcon.mail_unavailable', 'No mail server here.', { status: 503 }) }`),
    'modules/fwcon/config.ts': `import { defineConfig, z } from '@fellowframework/core'\nexport default defineConfig({ module: 'fwcon', schema: z.object({ FWCON_KEY: z.string() }) })\n`,
    'modules/fwcon/routes/settings.ts': `import config from '../config'\n${route('settings', `method: 'GET', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: config().FWCON_KEY !== '' })`)}`,
    'modules/fwcon/routes/browser.ts': route('browser', `method: 'POST', output: z.object({ ok: z.boolean() }), handler: ({ request }) => { if (request.headers.get('origin') !== 'https://app.example') throw errors.forbidden('fwcon.other_origin', 'Open the page first.'); return { ok: true } }`),
    'modules/fwcon/routes/key-only.ts': route('key-only', `method: 'GET', output: z.object({ ok: z.boolean() }), handler: ({ identity }) => { if (identity.via !== 'token') throw errors.forbidden('fwcon.key_only', 'Use a key.'); return { ok: true } }`, "access: 'authenticated', tenant: 'none'"),
    'modules/fwcon/routes/signed.ts': route('signed', `method: 'POST', signature: 'external', output: z.object({ ok: z.boolean() }), handler: () => ({ ok: true })`),
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  app = await createTestApp({ root: dir, moduleActivation: false })
  patience.answer = 800
})
afterAll(async () => {
  patience.answer = 10_000
  await server?.stop(true)
  await app?.close()
  rmSync(dir, { recursive: true, force: true })
  await closeDb()
})

describe('app.checkContracts', () => {
  test('finds each planted defect, says what it is, and repeats the case it prints', async () => {
    const report = await app.checkContracts({ module: 'fwcon', reportOnly: true, cases: 60, seed })
    expect(Object.fromEntries(report.failures.map((failure) => [failure.route.slice(6), failure.rule]))).toEqual(Object.fromEntries(Object.entries(DEFECTS).map(([name, { rule }]) => [name, rule])))
    for (const failure of report.failures) {
      expect(`${failure.message} ${failure.cause}`).toContain(DEFECTS[failure.route.slice(6)]!.says)
      const again = await app.checkContracts({ replay: failure.replay, reportOnly: true, seed })
      expect(again.checked).toHaveLength(1)
      expect(again.checked[0]!.cases).toBe(1)
      expect(again.failures).toMatchObject([{ route: failure.route, rule: failure.rule, input: failure.input }])
    }
  }, 60_000)

  test('fails the test by default, with the input and the way to repeat it', async () => {
    const failed = await app.checkContracts({ module: 'fwcon', cases: 60 }).then(() => '', (cause: Error) => cause.message)
    expect(failed).toStartWith(`${Object.keys(DEFECTS).length} of `)
    expect(failed).toContain('- fwcon.empty-text answers 500 internal.error to input its contract accepts\n    body: {"title":""}')
    expect(failed).toContain("replay: 'fwcon.empty-text ")
  }, 60_000)

  test('the limits of a field are always tried, whatever is drawn', async () => {
    const found = ['coded', 'crowded', 'day', 'either', 'empty-text', 'nested', 'taken']
    // The same fifteen draws each time: a test of what does not depend on luck must not depend on it either.
    using draw = spyOn(crypto, 'getRandomValues')
    for (let run = 0; run < 15; run++) {
      draw.mockImplementation(<T extends ArrayBufferView | null>(array: T): T => Object.assign(array as T & object, { 0: run }))
      const report = await app.checkContracts({ module: 'fwcon', reportOnly: true, cases: 1, seed, skip: [...Object.keys(DEFECTS).filter((name) => !found.includes(name)), 'stream'].map((name) => `fwcon.${name}`) })
      expect(report.failures).toMatchObject([
        { route: 'fwcon.coded', input: { body: { note: expect.stringContaining("O'Neill") } } },
        { route: 'fwcon.crowded', input: { body: { name: ' ' } } },
        { route: 'fwcon.day', input: { body: { day: '2023-02-30' } } },
        { route: 'fwcon.either', input: { body: { note: expect.stringContaining("O'Neill") } } },
        { route: 'fwcon.empty-text', input: { body: { title: '' } } },
        { route: 'fwcon.nested', input: { body: { address: { city: '' } } } },
        { route: 'fwcon.taken', input: { body: { note: expect.stringContaining("O'Neill") } } },
      ])
      // Nothing else is in the input that fails: the blank name is all there is to look at.
      expect(report.failures[1]!.input).toEqual({ body: { name: ' ' } })
      // The name was taken by the first case, so the note was put in another input. The text that repeats it says which.
      expect(report.failures[6]!.replay).toMatch(/^fwcon\.taken \d+ limit:0\.\d+\.[1234]$/)
      // 0 to 10 in the contract: both ends, and not only what a draw happens to give.
      expect(Object.keys(report.checked.find(({ route }) => route === 'fwcon.declared')!.answers).sort()).toEqual(['200', '409 fwcon.busy'])
    }
  }, 60_000)

  test('says what it did not check, and why', async () => {
    const report = await app.checkContracts({ module: 'fwcon', reportOnly: true, seed, skip: ['fwcon.query'] })
    const reasons = Object.fromEntries(report.notVerified.map(({ route, reason }) => [route.slice(6), reason]))
    expect(Object.keys(reasons).sort()).toEqual(['author', 'browser', 'closed', 'digits', ...(process.env.DATABASE_URL ? [] : ['flagged']), 'key-only', 'mailer', 'outside', 'outside-wrapped', 'photo', 'query', 'settings', 'signed', 'stream'])
    // The route stores who called. That user does not exist here, which is not the fault of the route.
    expect(reasons.author).toContain('return the `subject` of one in `identity`')
    expect(reasons.digits).toContain('body.document: Invalid document.')
    // Neither is true of the route: the computer the tests run on has no mail server and no key.
    expect(reasons.mailer).toBe('something it depends on is not there in the tests: No mail server here.')
    expect(reasons.settings).toBe('something it depends on is not there in the tests: Invalid configuration for module "fwcon".')
    if (reasons.flagged) expect(reasons.flagged).toContain('its flag fwcon.new is off')
    // Whether or not the handler hides that it called somebody.
    expect(reasons.outside).toStartWith('calls service.example, and')
    expect(reasons['outside-wrapped']).toStartWith('calls other.example, and')
    expect(report.checked.find(({ route }) => route === 'fwcon.local')).toMatchObject({ answers: { 200: 2 } })
    expect(reasons.photo).toContain('photo: takes a file')
    expect(reasons.stream).toContain('its answer did not end in 0.8 s')
    const checked = (name: string) => report.checked.find((entry) => entry.route === `fwcon.${name}`)
    expect(checked('query')).toBeUndefined()
    expect(checked('signed')).toBeUndefined()
    // The rate limit would have answered 429 from the third call on. Without input, two calls say all there is.
    expect(checked('limited')).toMatchObject({ cases: 2, reached: 2, answers: { 200: 2 } })
    expect(checked('guarded')).toMatchObject({ access: { anonymous: 401, withoutPermission: 403, withoutTenant: 403 }, reached: 26 })
    expect(checked('declared')!.refused).toBeGreaterThan(5)
    // 10 inputs to start from, 5 limits of each of the 8 fields and 25 drawn ones: where nothing is taken, a limit is tried once.
    expect(Object.keys(checked('closed')!.answers)).toEqual(['409 fwcon.closed'])
    expect(checked('closed')!.cases).toBeLessThanOrEqual(75)
    // 1 to start from, 5 limits of the name, 5 of the note, each again with a name nobody has, and 25 drawn ones. A drawn name
    // may be in use too, which costs up to 4 more; going on after the first one that is taken costs 12.
    expect(checked('named')!.cases).toBeLessThan(50)
    // There is no other input to put a limit in when the field is all there is.
    expect(checked('picky')!.cases).toBeLessThanOrEqual(33)
    // Another input does not bring the mail server up.
    expect(checked('mailer')!.cases).toBeLessThanOrEqual(31)
    // An error the contract does not declare is noted, and fails nothing yet.
    expect(report.undeclared).toEqual([
      { route: 'fwcon.browser', status: 403, code: 'fwcon.other_origin' },
      { route: 'fwcon.key-only', status: 403, code: 'fwcon.key_only' },
      { route: 'fwcon.mailer', status: 503, code: 'fwcon.mail_unavailable' },
      { route: 'fwcon.undeclared', status: 409, code: 'fwcon.busy' },
    ])
  }, 60_000)

  test('each route finds rows of its own, in the state it needs, and new ones after it changed them', async () => {
    const ofRemove: string[] = []
    const times: Record<string, number> = {}
    // Four in five cases use the row that exists. With a hundred, chance alone does not fail this test in a lifetime.
    const report = await app.checkContracts({
      module: 'fwcon',
      reportOnly: true,
      cases: 100,
      skip: Object.keys(DEFECTS).map((name) => `fwcon.${name}`),
      seed: async (tenant, name) => {
        const values = await seed(tenant, name)
        times[name] = (times[name] ?? 0) + 1
        if (name === 'fwcon.remove') ofRemove.push(values.id)
        return values
      },
    })
    const checked = (name: string) => report.checked.find((entry) => entry.route === `fwcon.${name}`)!
    // One row for each success, and one more for the case that came after the last one or never came.
    expect(checked('remove').answers[200]).toBeGreaterThan(50)
    expect(checked('remove').answers['404 route.not_found']).toBeGreaterThan(0)
    expect(new Set(ofRemove).size).toBeGreaterThanOrEqual(checked('remove').answers[200]!)
    expect(checked('approve').answers[200]).toBeGreaterThan(50)
    expect(report.failures).toEqual([])
    // Once is enough for a route that only reads, and for one that uses none of the rows.
    expect(times['fwcon.get']).toBe(1)
    expect(checked('get').answers[200]).toBeGreaterThan(50)
    expect(times['fwcon.undeclared']).toBe(1)
  }, 60_000)

  test('a route that never succeeds is not verified', async () => {
    const report = await app.checkContracts({ replay: undefined, module: 'fwcon', reportOnly: true, seed: async () => ({ id: crypto.randomUUID() }) })
    const reason = (name: string) => report.notVerified.find(({ route }) => route === `fwcon.${name}`)?.reason
    expect(reason('approve')).toBe('no case succeeded (26 × 409 fwcon.not_waiting), so its answer was never compared with `output`: create what it needs in `seed`, which receives the route id')
    expect(reason('remove')).toContain('26 × 404 route.not_found')
  }, 60_000)

  test('a seed that repeats unique values says so', async () => {
    let times = 0
    const once = async (tenant: string, name: string) => {
      if (name === 'fwcon.remove' && ++times > 1) throw new Error('duplicate key value violates unique constraint "notes_slug_key"')
      return seed(tenant, name)
    }
    await expect(app.checkContracts({ module: 'fwcon', reportOnly: true, seed: once })).rejects.toThrow('`seed` failed when it ran again for fwcon.remove, after a case changed the rows: duplicate key value')
    // The first time is an ordinary error of the test.
    await expect(app.checkContracts({ module: 'fwcon', seed: async () => { throw new Error('no such table') } })).rejects.toThrow(/^no such table$/)
  }, 60_000)

  test('a value given for a field makes a route with check digits verifiable', async () => {
    const report = await app.checkContracts({ module: 'fwcon', reportOnly: true, seed: async () => ({ document: '529.982.247-25' }), skip: ['fwcon.stream'] })
    expect(report.notVerified.some(({ route }) => route === 'fwcon.digits')).toBe(false)
    const form = new FormData()
    form.set('photo', new File(['x'], 'photo.png', { type: 'image/png' }))
    const withForm = await app.checkContracts({ module: 'fwcon', reportOnly: true, bodies: { 'fwcon.photo': form }, skip: ['fwcon.stream'] })
    expect(withForm.checked.find((entry) => entry.route === 'fwcon.photo')).toMatchObject({ answers: { 200: 26 } })
  }, 60_000)

  test('a caller and headers given by the test reach what the made up ones did not', async () => {
    const asked: string[] = []
    const report = await app.checkContracts({
      module: 'fwcon',
      reportOnly: true,
      headers: { origin: 'https://app.example' },
      identity: (tenant, name) => (asked.push(`${tenant} ${name}`), { subject: 'ana', ...(name === 'fwcon.key-only' && { via: 'token' as const }) }),
      skip: ['fwcon.stream'],
    })
    const reason = (name: string) => report.notVerified.find(({ route }) => route === `fwcon.${name}`)?.reason
    expect(reason('browser')).toBeUndefined()
    expect(reason('key-only')).toBeUndefined()
    // The fixture refuses every caller, so the refusal now names this one.
    expect(reason('author')).toContain('`identity`')
    expect(asked).toContain(`${report.tenant} fwcon.key-only`)
  }, 60_000)

  test('leaves the app as it was, and writes the report where the evidence looks for it', async () => {
    const file = join(dir, 'contracts.jsonl')
    process.env.FELLOW_CONTRACTS_REPORT = file
    try {
      await app.checkContracts({ module: 'fwcon', reportOnly: true, skip: Object.keys(DEFECTS).map((name) => `fwcon.${name}`) })
    } finally {
      delete process.env.FELLOW_CONTRACTS_REPORT
    }
    expect(globalThis.fetch).toBe(fetchOfBun)
    expect((JSON.parse(readFileSync(file, 'utf8').trim()) as ContractsReport).failures).toEqual([])
    expect([await app.call('fwcon.limited'), await app.call('fwcon.limited'), await app.call('fwcon.limited')].map(({ status }) => status)).toEqual([200, 200, 429])
  }, 60_000)

  test('a test that says what the outside answers has the route checked', async () => {
    globalThis.fetch = Object.assign(async () => new Response('up'), { preconnect: fetchOfBun.preconnect }) as typeof fetch
    try {
      const report = await app.checkContracts({ module: 'fwcon', reportOnly: true, skip: ['fwcon.stream'] })
      expect(report.checked.filter(({ route }) => route.startsWith('fwcon.outside')).map(({ answers }) => answers)).toEqual([{ 200: 2 }, { 200: 2 }])
      expect(report.notVerified.some(({ route }) => route.startsWith('fwcon.outside'))).toBe(false)
    } finally {
      globalThis.fetch = fetchOfBun
    }
  }, 60_000)

  test('a module without routes, or a replay of a route that is gone, is an error', async () => {
    await expect(app.checkContracts({ module: 'other' })).rejects.toThrow('no route to check in module "other"')
    await expect(app.checkContracts({ replay: 'fwcon.gone 1 start:0' })).rejects.toThrow('no route "fwcon.gone"')
    // The contract has fewer fields than when the text was printed.
    for (const name of ['limit:0.99.0', 'limit:0.0.9', 'limit:99.0.0', 'start:99', 'other']) await expect(app.checkContracts({ replay: `fwcon.declared 1 ${name}` })).rejects.toThrow('any more: its contract changed')
  })
})

describe('what only a broken pipeline does', () => {
  const contract = defineRoute({
    id: 'fwcon.broken',
    method: 'POST',
    path: '/api/x',
    access: { permission: 'fwcon.note.write' },
    tenant: 'required',
    idempotent: true,
    input: { body: z.object({ size: z.number().int().min(1).max(9) }) },
    output: z.object({ ok: z.boolean() }),
    handler: () => ({ ok: true }),
  }).contract as RouteContract
  const good = (call: CallOptions) => (!call.identity ? 401 : !call.identity.permissions.length || !call.identity.tenantId ? 403 : !validate(contract.input!.body!, call.body).ok ? 422 : 200)
  /** The answers of `answer` in the place of the pipeline. \`run\` runs the handler. */
  const check = async (answer: (call: CallOptions, run: () => void) => { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>) => {
    const routes: ContractsHost['routes'] = new Map([[contract.id, contract]])
    const report = await checkContracts(
      {
        root: dir,
        routes,
        call: async (id, call) => {
          const { status, body = {} } = await answer(call, () => void (routes.get(id) as RouteContract).handler({} as never))
          return { status, body: body as never, headers: new Headers(), bytes: new Uint8Array() }
        },
        tenant: async () => crypto.randomUUID(),
        asTenant: (_, run) => run(),
        enable: async () => undefined,
        identity: testIdentity,
      },
      { reportOnly: true },
    )
    return { ...report, said: report.failures.map(({ rule, message }) => `${rule}: ${message}`) }
  }
  const repeated = () => {
    const seen = new Set<string>()
    return (call: CallOptions) => {
      const key = call.headers!['idempotency-key']!
      return seen.has(key) || !seen.add(key)
    }
  }

  test('nothing is said of one that works', async () => {
    const again = repeated()
    const { failures, notVerified, checked } = await check((call, run) => {
      const status = good(call)
      if (status === 200 && !again(call)) run()
      return { status, body: { ok: true } }
    })
    expect({ failures, notVerified }).toEqual({ failures: [], notVerified: [] })
    expect(checked).toMatchObject([{ access: { anonymous: 401, withoutPermission: 403, withoutTenant: 403 } }])
  })

  test('an answer to who may not call, or a handler that ran for them', async () => {
    const { said } = await check(() => ({ status: 200 }))
    expect(said.slice(0, 3)).toEqual(['access: answers 200 without signing in', 'access: answers 200 without the permission fwcon.note.write', 'access: answers 200 without a tenant'])
    const ran = await check((call, run) => (run(), { status: good(call) }))
    expect(ran.said.slice(0, 3)).toEqual(['access: answers 401 without signing in', 'access: answers 403 without the permission fwcon.note.write', 'access: answers 403 without a tenant'])
  })

  test('input the contract refuses and the route takes', async () => {
    const { said } = await check((call, run) => {
      const status = good(call) === 422 ? 200 : good(call)
      if (status === 200) run()
      return { status }
    })
    expect(said).toContain('refused-input: answers 200 to input its contract refuses (no body)')
    const failing = await check((call) => ({ status: good(call) === 422 ? 500 : good(call), body: {} }))
    expect(failing.said).toEqual(['refused-input: answers 500 to input its contract refuses (no body)'])
  })

  test('a repeated Idempotency-Key that runs again, or answers something else', async () => {
    const twice = await check((call, run) => {
      if (good(call) === 200) run()
      return { status: good(call), body: { ok: true } }
    })
    expect(twice.said).toEqual(['idempotency: ran again for a repeated Idempotency-Key'])
    for (const second of [{ status: 200, body: { ok: false } }, { status: 409, body: { ok: true } }]) {
      const again = repeated()
      const { said } = await check((call, run) => {
        if (good(call) !== 200) return { status: good(call) }
        if (again(call)) return second
        run()
        return { status: 200, body: { ok: true } }
      })
      expect(said).toEqual(['idempotency: answers a repeated Idempotency-Key differently'])
    }
  })

  test('a route nobody reaches, and one there was no time to finish', async () => {
    const closed = await check((call) => ({ status: good(call) === 200 ? 403 : good(call), body: { error: { code: 'fwcon.closed' } } }))
    expect(closed.notVerified).toEqual([{ route: 'fwcon.broken', reason: `no case reached the handler (${closed.checked[0]!.cases} × 403 fwcon.closed)` }])
    /** Checks a route that takes longer than there is, in the case of this number. */
    const slowAt = async (slow: number) => {
      const again = repeated()
      let taken = 0
      const { notVerified, failures, checked } = await check(async (call, run) => {
        if (good(call) !== 200) return { status: good(call) }
        if (!again(call)) {
          run()
          if (++taken === slow) await Bun.sleep(1.4 * patience.route)
        }
        return { status: 200, body: { ok: true } }
      })
      expect(failures).toEqual([])
      return { reasons: notVerified.map(({ reason }) => reason), cases: checked[0]!.cases }
    }
    const all = await slowAt(0)
    expect(all.reasons).toEqual([])
    patience.route = 500
    try {
      // One of the limits, and one of the drawn inputs, which come last.
      for (const slow of [2, all.cases - 3]) {
        const { reasons, cases } = await slowAt(slow)
        expect(reasons).toEqual([`0.5 s were enough for ${cases} cases only`])
        expect([slow - 1, slow]).toContain(cases)
      }
    } finally {
      patience.route = 30_000
    }
  })
})

describe.skipIf(!process.env.DATABASE_URL)('with module activation', () => {
  test('the tenant of a check has what the modules ask to be contracted', async () => {
    const active = await createTestApp({ root: dir, moduleActivation: true })
    try {
      const report = await active.checkContracts({ module: 'fwcon', reportOnly: true, skip: [...Object.keys(DEFECTS), 'stream'].map((name) => `fwcon.${name}`) })
      expect(report.checked.find(({ route }) => route === 'fwcon.guarded')).toMatchObject({ answers: { 200: 26 } })
      const isolation = await active.checkIsolation({ module: 'fwcon', seed: async () => ({}) })
      expect(isolation.checked).toMatchObject([{ route: 'fwcon.guarded', status: 200 }])
      // `app.activate` still refuses what was not contracted: a test may be about exactly that.
      const { id } = await active.createTenant()
      await expect(active.activate(id)).rejects.toThrow('Missing entitlements: fwcon.sold')
    } finally {
      await active.close()
    }
  }, 60_000)
})

describe.skipIf(!process.env.DATABASE_URL)('text PostgreSQL cannot keep', () => {
  const keep = (id: string, handler: (text: string) => Promise<unknown>) =>
    defineRoute({ id, method: 'POST', path: '/api/x', access: 'public', tenant: 'none', input: { body: z.object({ lines: z.array(z.object({ text: z.string() })) }) }, output: z.any(), handler: ({ input }) => handler(input.body.lines[0]!.text) }).contract
  const send = async (contract: ReturnType<typeof keep>, text: string) => {
    const response = await executeRoute(contract, new Request('http://localhost/api/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lines: [{ text }] }) }))
    return { status: response.status, error: ((await response.json()) as { error?: { code: string; details: { source: string; issues: { path: string }[] } } }).error }
  }
  const text = keep('fwcon.text', (value) => sql`select ${value}::text as value`)
  const json = keep('fwcon.json', (value) => sql`select ${{ value }}::jsonb as value`)

  test('is the fault of the input: 422 with the field, and not 500', async () => {
    for (const [contract, value] of [[text, 'a\u0000b'], [json, 'a\u0000b'], [json, 'a\ud800b']] as const) {
      const { status, error } = await send(contract, value)
      expect(status).toBe(422)
      expect(error).toMatchObject({ code: 'validation.failed', details: { source: 'body', issues: [{ path: 'lines.0.text' }] } })
    }
    expect(await send(text, 'a🙂b')).toMatchObject({ status: 200 })
  })

  test('the same refusal for another reason is still the fault of the server', async () => {
    const own = keep('fwcon.own', () => sql`select ${'\u0000'}::text as value`)
    expect((await send(own, 'fine')).status).toBe(500)
    const cast = keep('fwcon.cast', (value) => sql`select ${value}::uuid as value`)
    expect((await send(cast, 'fine')).status).toBe(500)
  })
})
