import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeDb, getPool } from '@fellowframework/core'
import { withoutTerminal } from './terminal'

const app = join(import.meta.dir, `.tmp-run-now-${process.pid}`)
const env = { ...process.env, FELLOW_NO_LOG: '1' }
const fellow = (...args: string[]) => withoutTerminal(app, env, ...args)
const message = async (...args: string[]) => {
  const { exitCode, result } = await fellow(...args)
  expect([args, exitCode]).toEqual([args, 2])
  return result.diagnostics[0]!.message
}
// Of this run alone: the database of the tests is shared.
const [stock, orders, queue] = [`stock${process.pid}`, `orders${process.pid}`, `now-${process.pid}`]
const write = (file: string, text: string) => {
  mkdirSync(join(app, file, '..'), { recursive: true })
  writeFileSync(join(app, file), text)
}
const module = (id: string, more = '') => write(`modules/${id}/module.ts`, `import { defineModule } from '@fellowframework/core'\nexport default defineModule({ id: '${id}', name: '${id}', version: '0.1.0', fellow: '>=1.0.0-alpha.0'${more} })\n`)

beforeAll(() => {
  write('package.json', '{"name":"run-now","type":"module"}')
  write('app.ts', `import { defineApp } from '@fellowframework/core'\nexport default defineApp({ approvals: ['entitlement.change'], moduleActivation: true })\n`)
  module(stock)
  module(orders, `, dependencies: { ${stock}: '^0.1.0' }`)
  write(`modules/${stock}/jobs/count.ts`, `import { defineJob, getContext, z } from '@fellowframework/core'\nexport default defineJob({ name: '${stock}.shelf.count', queue: '${queue}', maxAttempts: 1, payload: z.object({ shelf: z.string().min(1) }), handler: ({ shelf }, { tenantId }) => { if (shelf !== 'A1' && !tenantId) throw new Error('no tenant') } })\n`)
  write(`modules/${stock}/schedules/nightly.ts`, `import { defineSchedule } from '@fellowframework/core'\nimport count from '../jobs/count'\nexport default defineSchedule({ name: '${stock}.nightly', cron: '0 3 * * *', job: count, payload: { shelf: 'all' } })\n`)
  write(`modules/${stock}/schedules/once.ts`, `import { defineSchedule } from '@fellowframework/core'\nimport count from '../jobs/count'\nexport default defineSchedule({ name: '${stock}.once', cron: '0 4 * * *', job: count, payload: { shelf: 'A1' }, tenants: 'none' })\n`)
})
afterAll(() => rmSync(app, { recursive: true, force: true }))

test('a small change may create the module it stays in', async () => {
  const ask = ['task:new', 'keep the suppliers', '--test', 'suppliers are listed']
  expect(await message(...ask, '--module', 'suppliers')).toContain('When this change creates it, say so: --new-module suppliers.')
  expect(await message(...ask, '--new-module', stock)).toBe(`${stock}: this module is there already. Pass it with --module.`)
  expect(await message(...ask, '--new-module', 'Sup-pliers')).toContain('must be lowercase')
  const { exitCode, result } = await fellow(...ask, '--module', stock, '--new-module', 'suppliers')
  expect([exitCode, result.data.complete]).toEqual([0, true])
  expect(JSON.parse(readFileSync(join(app, result.data.plan), 'utf8')).scope.items).toEqual([
    { kind: 'module', id: stock, change: 'modify' },
    { kind: 'module', id: 'suppliers', change: 'add' },
  ])
  expect((await fellow('task:check', result.data.id)).exitCode).toBe(0)
  // The plan is still right when the module is there.
  module('suppliers')
  expect((await fellow('task:check', result.data.id)).exitCode).toBe(0)
  rmSync(join(app, 'modules/suppliers'), { recursive: true })
})

describe.skipIf(!process.env.DATABASE_URL)('with a database', () => {
  const [first, second, away] = [`now-a-${process.pid}`, `now-b-${process.pid}`, `now-c-${process.pid}`]
  const jobs = () => getPool()`select payload, tenant_id is not null as tenant, status, idempotency_key as key from fellow_jobs where queue = ${queue} order by id` as Promise<{ payload: { shelf: string }; tenant: boolean; status: string; key: string | null }[]>

  beforeAll(async () => {
    expect((await fellow('migrate')).exitCode).toBe(0)
    for (const slug of [first, second, away]) expect((await fellow('tenant:create', slug, '--name', slug)).exitCode).toBe(0)
  }, 30_000)
  afterAll(async () => {
    const pool = getPool()
    await pool`delete from fellow_jobs where queue = ${queue}`
    await pool`delete from fellow_tenant_modules where module in (${stock}, ${orders})`
    await pool`delete from fellow_tenants where slug in (${first}, ${second}, ${away})`
    await pool`delete from fellow_modules where id in (${stock}, ${orders})`
    await closeDb()
  })

  test('a module goes to every tenant at once, and one that cannot have it does not stop the others', async () => {
    expect(await message('module:activate', stock, '--all-tenants', '--tenant', first)).toContain('not both')
    expect(await message('module:activate', 'nothing', '--all-tenants')).toContain('is not in this release')
    // A person confirms it where it counts, as for one tenant.
    const live = await withoutTerminal(app, { ...env, NODE_ENV: 'production' }, 'module:activate', stock, '--all-tenants')
    expect([live.exitCode, live.result.diagnostics[0]!.id]).toEqual([1, 'FW-APPROVAL-001'])

    expect((await fellow('module:activate', stock, '--tenant', first)).exitCode).toBe(0)
    expect((await fellow('module:activate', stock, '--tenant', away)).exitCode).toBe(0)
    expect((await fellow('module:suspend', stock, '--tenant', away)).exitCode).toBe(0)
    const all = await fellow('module:activate', stock, '--all-tenants')
    expect(all).toMatchObject({ exitCode: 0, result: { data: { module: stock, refused: [], suspended: [away] } } })
    expect(all.result.data.activated).toContain(second)
    expect(all.result.data.activated).not.toContain(first)
    expect((await fellow('module:activate', stock, '--all-tenants')).result.data.activated).toEqual([])

    const dependent = await fellow('module:activate', orders, '--all-tenants')
    expect(dependent.exitCode).toBe(1)
    expect(dependent.result.data.activated).toEqual(expect.arrayContaining([first, second]))
    expect(dependent.result.data.refused).toEqual([{ tenant: away, code: 'module.dependencies_inactive', reason: expect.stringContaining(stock) }])
  }, 30_000)

  test('a job runs when somebody asks, with a payload its schema accepts', async () => {
    const job = `${stock}.shelf.count`
    expect(await message('queue:dispatch', `${stock}.shelf.cont`)).toContain(`Did you mean \`${job}\`?`)
    expect(await message('queue:dispatch', job, '--payload', '{shelf}')).toBe('--payload must be valid JSON.')
    expect(await message('queue:dispatch', job)).toContain('shelf: ')
    expect(await message('queue:dispatch', job, '--payload', '{"shelf":"B2"}', '--tenant', away)).toContain('is not active for')
    const queued = await fellow('queue:dispatch', job, '--payload', '{"shelf":"B2"}', '--tenant', first)
    expect(queued).toMatchObject({ exitCode: 0, result: { data: { job, queue, tenant: first, id: expect.any(String) } } })
    expect((await fellow('queue:dispatch', job, '--payload', '{"shelf":"A1"}')).result.data.tenant).toBeNull()
    expect((await fellow('work', '--once', '--no-scheduler', '--queue', queue)).result.data).toMatchObject({ completed: 2, dead: 0 })
    expect(await jobs()).toEqual([
      { payload: { shelf: 'B2' }, tenant: true, status: 'completed', key: null },
      { payload: { shelf: 'A1' }, tenant: false, status: 'completed', key: null },
    ])
  }, 30_000)

  test('a schedule runs before its hour, for the tenants that have the module, and once in a minute', async () => {
    expect(await message('schedule:run', `${stock}.nightlly`)).toContain(`Did you mean \`${stock}.nightly\`?`)
    expect(await message('schedule:run', 'fellow.retention')).toContain('fellow retention:run')
    expect(await message('schedule:run', `${stock}.once`, '--tenant', first)).toContain('without a tenant')
    await getPool()`delete from fellow_jobs where queue = ${queue}`
    const once = [await fellow('schedule:run', `${stock}.once`), await fellow('schedule:run', `${stock}.once`)].map(({ result }) => result.data as { queued: number; already: number })
    expect(once.map(({ queued, already }) => queued + already)).toEqual([1, 1])
    // One job in each minute that the two calls saw.
    expect(once[0]!.queued + once[1]!.queued).toBe((await jobs()).length)

    await getPool()`delete from fellow_jobs where queue = ${queue}`
    const one = await fellow('schedule:run', `${stock}.nightly`, '--tenant', first)
    expect(one).toMatchObject({ exitCode: 0, result: { data: { job: `${stock}.shelf.count`, queue, queued: 1, already: 0, inactive: 0 } } })
    expect((await fellow('schedule:run', `${stock}.nightly`, '--tenant', away)).result.data).toMatchObject({ queued: 0, inactive: 1 })
    expect(await jobs()).toEqual([{ payload: { shelf: 'all' }, tenant: true, status: 'pending', key: expect.stringMatching(new RegExp(`^schedule:${stock}\\.nightly:`)) }])
    expect((await fellow('tenant:suspend', first)).exitCode).toBe(0)
    expect(await message('schedule:run', `${stock}.nightly`, '--tenant', first)).toContain('is suspended')
  }, 30_000)
})
