import { afterAll, describe, expect, test } from 'bun:test'
import { z } from '@fellowframework/core/contracts'
import * as react from '../../react/src/fields'
import { formBody as reactFormBody } from '../../react/src/form'
import { createClient } from '../src/client'
import * as vue from '../src/fields'
import { formBody, useForm } from '../src/form'

const zone = process.env.TZ
afterAll(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

for (const [name, { localDateTime, dateTimeOf }] of Object.entries({ vue, react })) {
  describe(`${name}: a date and time in the zone of who types it`, () => {
    const typed = (value: string) => ({ target: { value } as unknown as EventTarget })

    test('the same instant is shown and read back in any zone', () => {
      for (const [tz, shown] of [
        ['America/Sao_Paulo', '2026-12-25T21:30'],
        ['UTC', '2026-12-26T00:30'],
        ['Asia/Kolkata', '2026-12-26T06:00'],
      ] as const) {
        process.env.TZ = tz
        expect(localDateTime('2026-12-26T00:30:00.000Z')).toBe(shown)
        expect(dateTimeOf(typed(shown))).toBe('2026-12-26T00:30:00.000Z')
      }
    })

    test('no instant is an empty field, and an empty field is no instant', () => {
      for (const nothing of [null, undefined, '', 'not a date', new Date(Number.NaN), 7]) expect(localDateTime(nothing)).toBe('')
      expect(localDateTime(new Date('2026-01-02T03:04:05Z'))).toHaveLength(16)
      expect(dateTimeOf(typed(''))).toBeNull()
    })
  })
}

test('a field that started as null and was cleared goes back to null; the others are sent as they are', () => {
  const defaults = { title: '', note: null, count: null }
  for (const body of [formBody, reactFormBody]) {
    expect(body({ title: '', note: '', count: '' }, defaults)).toEqual({ title: '', note: null, count: null })
    expect(body({ title: 'a', note: 'b', count: 0 }, defaults)).toEqual({ title: 'a', note: 'b', count: 0 })
    // Inside a group of fields too. A list and a file are sent as they are.
    const file = new File(['x'], 'x.txt')
    expect(body({ address: { street: '', geo: { lat: '' } }, tags: ['', { note: '' }], file }, { address: { street: '', geo: { lat: null } }, tags: [null], file: null })).toEqual({ address: { street: '', geo: { lat: null } }, tags: ['', { note: '' }], file })
  }
})

test('useForm validates and sends the cleared field as null', async () => {
  const sent: unknown[] = []
  const api = createClient<{ 'docs.create': { params: undefined; query: undefined; body: { title: string; pages?: number | null }; output: { ok: boolean } } }>(
    { 'docs.create': { method: 'POST', path: '/api/docs' } },
    { csrfToken: () => 't', fetch: (async (_url: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), new Response('{"ok":true}'))) as never },
  )
  const form = useForm(api, 'docs.create', { title: '', pages: null }, { schema: z.object({ title: z.string().min(1), pages: z.number().int().nullable().optional() }) })
  form.data.title = 'Plan'
  form.data.pages = 3
  form.data.pages = ''
  expect(await form.submit()).toEqual({ ok: true })
  expect(sent).toEqual([{ title: 'Plan', pages: null }])
  form.data.title = ''
  expect(await form.submit()).toBeNull()
  expect(Object.keys(form.errors)).toEqual(['title'])
  expect(sent).toHaveLength(1)
})
