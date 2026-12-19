import { expect, test } from 'bun:test'
import { createClient } from '../src/client'
import { useForm } from '../src/form'

test('the Vue client sends Idempotency-Key for idempotent routes and reuses it on a retry', async () => {
  const sent: (string | null)[] = []
  let fail = true
  const api = createClient<Record<string, { params: undefined; query: undefined; body: { n: number }; output: { ok: boolean } }>>(
    { 'docs.create': { method: 'POST', path: '/api/docs', idempotent: true }, 'docs.plain': { method: 'POST', path: '/api/plain' } },
    {
      csrfToken: () => 't',
      fetch: (async (_url: string, init: RequestInit) => {
        sent.push(new Headers(init.headers).get('idempotency-key'))
        if (fail) throw new TypeError('network')
        return new Response('{"ok":true}')
      }) as never,
    },
  )
  await expect(api.call('docs.create', { body: { n: 1 } })).rejects.toThrow('network')
  fail = false
  await api.call('docs.create', { body: { n: 1 } })
  await api.call('docs.create', { body: { n: 1 } })
  await api.call('docs.plain', { body: { n: 1 } })
  expect(sent[0]).toMatch(/^[0-9a-f-]{36}$/)
  expect(sent[1]).toBe(sent[0])
  expect(sent[2]).not.toBe(sent[0])
  expect(sent[3]).toBeNull()
})

test('useForm exposes errorCode from ApiError and clears it on clearErrors/reset', async () => {
  const api = createClient<Record<string, { params: undefined; query: undefined; body: { name: string }; output: { ok: boolean } }>>(
    { 'docs.create': { method: 'POST', path: '/api/docs' } },
    {
      csrfToken: () => 't',
      fetch: (async () =>
        new Response(JSON.stringify({ error: { code: 'auth.forbidden', message: 'Denied.' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })) as never,
    },
  )
  const form = useForm(api, 'docs.create', { name: 'a' })
  expect(form.errorCode.value).toBeNull()
  expect(await form.submit()).toBeNull()
  expect(form.errorCode.value).toBe('auth.forbidden')
  expect(form.errors._).toBe('Denied.')
  form.clearErrors()
  expect(form.errorCode.value).toBeNull()
  expect(await form.submit()).toBeNull()
  form.reset()
  expect(form.errorCode.value).toBeNull()
})
