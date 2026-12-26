import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineJob, dispatch, getPool, listJobs, runJobs, z } from '../src'
import { scopeQueues } from '../src/queue'
import { createTestApp, testIdentity } from '../src/testing'

const dir = join(import.meta.dir, `.tmp-testing-config-${process.pid}`)
afterAll(() => {
  delete process.env.FWCFG_MODE
  rmSync(dir, { recursive: true, force: true })
})

test('createTestApp clears cached module configuration, so a test app sees the current environment', async () => {
  mkdirSync(join(dir, 'modules/fwcfg/routes'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../../examples/records/node_modules'), join(dir, 'node_modules'), 'dir')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'testing-config', type: 'module' }))
  writeFileSync(join(dir, 'modules/fwcfg/module.ts'), `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: 'fwcfg', name: 'Config', version: '0.1.0', fellow: '>=1.0.0-alpha.0' })\n`)
  writeFileSync(join(dir, 'modules/fwcfg/public.ts'), 'export {}\n')
  writeFileSync(
    join(dir, 'modules/fwcfg/config.ts'),
    `import { defineConfig, z } from '@fellowframework/core'\nexport default defineConfig({ module: 'fwcfg', schema: z.object({ FWCFG_MODE: z.string().default('live') }) })\n`,
  )
  writeFileSync(
    join(dir, 'modules/fwcfg/routes/mode.get.ts'),
    `import { defineRoute, z } from '@fellowframework/core'\nimport config from '../config'\nexport default defineRoute({ id: 'fwcfg.mode', method: 'GET', path: '/api/fwcfg/mode', access: 'public', tenant: 'none', output: z.object({ mode: z.string() }), handler: () => ({ mode: config().FWCFG_MODE }) })\n`,
  )

  process.env.FWCFG_MODE = 'first'
  // Empty is how `.env.example` leaves the secret: the test app signs with one of its own.
  const secret = process.env.FELLOW_SECRET
  process.env.FELLOW_SECRET = ''
  const first = await createTestApp({ root: dir })
  expect(process.env.FELLOW_SECRET).toHaveLength('fellow-test-secret-not-for-production-use'.length)
  if (secret) process.env.FELLOW_SECRET = secret
  expect((await first.call('fwcfg.mode')).body).toEqual({ mode: 'first' })
  await first.close()

  process.env.FWCFG_MODE = 'second'
  const second = await createTestApp({ root: dir })
  expect((await second.call('fwcfg.mode')).body).toEqual({ mode: 'second' })
  await second.close()
})

test('a test app serves storage.temporaryUrl links, so a route that returns one can be followed in tests', async () => {
  writeFileSync(
    join(dir, 'modules/fwcfg/routes/file.get.ts'),
    `import { defineRoute, storage, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'fwcfg.file', method: 'GET', path: '/api/fwcfg/file', access: 'public', tenant: 'none', output: z.object({ url: z.string() }), handler: async () => {\n  await storage.global.put('notes/hello.txt', 'hello', { contentType: 'text/plain' })\n  return { url: storage.global.temporaryUrl('notes/hello.txt', 60) }\n} })\n`,
  )
  const app = await createTestApp({ root: dir })
  try {
    const { url } = (await app.call('fwcfg.file')).body as { url: string }
    expect(url).toStartWith('/__fellow/files/global/notes/hello.txt?')
    const file = await app.request('GET', url)
    expect(file.status).toBe(200)
    expect(file.body).toBe('hello')
    expect(file.headers.get('content-disposition')).toStartWith('inline;')
    expect((await app.request('GET', url.replace('hello.txt', 'other.txt'))).status).toBe(403)
  } finally {
    await app.close()
  }
})

test('a test reads the bytes of a response, and a tenant leak fails it', async () => {
  const routes = join(dir, 'modules/fwcfg/routes')
  writeFileSync(join(routes, 'logo.get.ts'), `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'fwcfg.logo', method: 'GET', path: '/api/fwcfg/logo', access: 'public', tenant: 'none', contentType: 'image/png', output: z.instanceof(Uint8Array), handler: () => new Uint8Array([137, 80, 255, 0]) })\n`)
  writeFileSync(join(routes, 'note.get.ts'), `import { defineRoute, z } from '@fellowframework/core'\nexport default defineRoute({ id: 'fwcfg.note', method: 'GET', path: '/api/fwcfg/notes/:id', input: { params: z.object({ id: z.string() }) }, access: 'authenticated', tenant: 'required', output: z.object({ id: z.string() }), handler: ({ input }) => ({ id: input.params.id }) })\n`)
  const app = await createTestApp({ root: dir, moduleActivation: false })
  try {
    expect([...(await app.call('fwcfg.logo')).bytes]).toEqual([137, 80, 255, 0])
    const json = await app.call('fwcfg.mode')
    expect(JSON.parse(new TextDecoder().decode(json.bytes))).toEqual(json.body)
    // The route answers whoever asks for the id: every tenant reads the note of any other.
    const seed = async () => ({ id: 'note-of-tenant-a' })
    await expect(app.checkIsolation({ seed })).rejects.toThrow('fwcfg.note (200)')
    expect((await app.checkIsolation({ seed, reportOnly: true })).leaks).toHaveLength(1)
    expect((await app.checkIsolation({ seed, skip: ['fwcfg.note'] })).leaks).toEqual([])
  } finally {
    await app.close()
  }
})

test.skipIf(!process.env.DATABASE_URL)('jobs of a test app are run by its own process only, and leave with it', async () => {
  const ran: string[] = []
  const job = defineJob({ name: 'fwcfg.note.send', payload: z.object({ note: z.string() }), handler: ({ note }) => void ran.push(note) })
  const storedQueue = async (id: string) => {
    const [row] = (await getPool()`select queue, status from fellow_jobs where id = ${id}`) as { queue: string; status: string }[]
    return row
  }
  const app = await createTestApp({ root: dir })
  const { id } = await dispatch(job, { note: 'mine' })
  const stored = await storedQueue(id!)
  expect(stored!.queue).toMatch(/^test:\d+:[0-9a-f]{8}:default$/)
  expect((await listJobs({ name: job.name }))[0]).toMatchObject({ id, queue: 'default' })

  // What a `fellow work` or another test process sees: its queues do not include this job.
  scopeQueues('')
  await runJobs({ queues: ['default'] })
  expect(ran).toEqual([])
  scopeQueues(stored!.queue.slice(0, -'default'.length))
  expect(await runJobs()).toMatchObject({ processed: 1, completed: 1 })
  expect(ran).toEqual(['mine'])
  await app.close()
  expect(await storedQueue(id!)).toBeUndefined()

  const shared = await createTestApp({ root: dir, sharedQueues: true })
  const handed = await dispatch(job, { note: 'shared' }, { delay: 3600 })
  expect((await storedQueue(handed.id!))!.queue).toBe('default')
  await getPool()`delete from fellow_jobs where id = ${handed.id}`
  await shared.close()
})

test('testIdentity keeps the display name, so a route that shows identity.name can be tested', () => {
  expect(testIdentity({ name: 'Ana' }).name).toBe('Ana')
  expect('name' in testIdentity()).toBe(false)
})
