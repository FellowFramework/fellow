import { afterAll, beforeAll, expect, test } from 'bun:test'
import { closeDb, dbHealth, FellowError, getPool, resetEnv, runAsTenant, sql, transaction } from '../src'

// Requires DATABASE_URL pointing to a non-superuser role (see .env.example).
const enabled = !!process.env.DATABASE_URL
const tenantA = crypto.randomUUID()
const tenantB = crypto.randomUUID()
const policy = `nullif(current_setting('app.tenant_id', true), '')::uuid`

beforeAll(async () => {
  if (!enabled) return
  await getPool().unsafe(`
    drop table if exists fwtest_items;
    create table fwtest_items (id serial primary key, tenant_id uuid not null, label text not null);
    alter table fwtest_items enable row level security;
    alter table fwtest_items force row level security;
    create policy tenant_isolation on fwtest_items using (tenant_id = ${policy}) with check (tenant_id = ${policy});
  `)
})
afterAll(async () => {
  if (enabled) await getPool().unsafe('drop table if exists fwtest_items')
  await closeDb()
})

const insert = (tenant: string, label: string) => sql`insert into fwtest_items (tenant_id, label) values (${tenant}, ${label})`
// Deliberately unscoped: isolation must hold even when the developer forgets the WHERE clause.
const labels = async () => (await sql<{ label: string }>`select label from fwtest_items order by id`).map((row) => row.label)

test.skipIf(!enabled)('the application role cannot bypass row-level security', async () => {
  const health = await dbHealth()
  expect(health.ok).toBe(true)
  expect(health.bypassesRls).toBe(false)
})

test.skipIf(!enabled)('rows are visible only inside their tenant, even for unscoped queries', async () => {
  await runAsTenant(tenantA, () => insert(tenantA, 'a1'))
  await runAsTenant(tenantB, () => insert(tenantB, 'b1'))

  expect(await runAsTenant(tenantA, labels)).toEqual(['a1'])
  expect(await runAsTenant(tenantB, labels)).toEqual(['b1'])
  expect(await labels()).toEqual([]) // no tenant context: nothing is visible
})

test.skipIf(!enabled)('a tenant cannot write rows for another tenant', async () => {
  await expect(runAsTenant(tenantB, () => insert(tenantA, 'forged'))).rejects.toThrow(/row-level security/)
  expect(await runAsTenant(tenantA, labels)).toEqual(['a1'])
})

test.skipIf(!enabled)('transactions roll back on error and nested calls join the outer one', async () => {
  const attempt = runAsTenant(tenantA, () =>
    transaction(async () => {
      await insert(tenantA, 'a2')
      await transaction(async () => {
        await insert(tenantA, 'a3')
        expect(await labels()).toEqual(['a1', 'a2', 'a3']) // same transaction sees its own writes
      })
      throw new Error('abort')
    }),
  )
  await expect(attempt).rejects.toThrow('abort')
  expect(await runAsTenant(tenantA, labels)).toEqual(['a1'])
})

test.skipIf(!enabled)('the tenant setting does not leak between pooled connections', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => runAsTenant(i % 2 ? tenantA : tenantB, labels)))
  expect(results.every((rows, i) => rows[0] === (i % 2 ? 'a1' : 'b1') && rows.length === 1)).toBe(true)
  expect(await labels()).toEqual([])
  const [row] = await sql<{ tenant: string | null }>`select nullif(current_setting('app.tenant_id', true), '') as tenant`
  expect(row!.tenant).toBeNull()
})

test.skipIf(!enabled)('timed-out queries are canceled with query.cancel() and fail with 503 db.timeout', async () => {
  const previous = process.env.FELLOW_DB_QUERY_TIMEOUT_MS
  process.env.FELLOW_DB_QUERY_TIMEOUT_MS = '100'
  resetEnv()
  try {
    let caught: unknown
    try {
      await sql`select pg_sleep(5)`
    } catch (cause) {
      caught = cause
    }
    expect(caught).toBeInstanceOf(FellowError)
    expect((caught as FellowError).code).toBe('db.timeout')
    expect((caught as FellowError).status).toBe(503)

    // Tenant-scoped query cancellation inside begin()
    let tenantCaught: unknown
    try {
      await runAsTenant(tenantA, () => sql`select pg_sleep(5)`)
    } catch (cause) {
      tenantCaught = cause
    }
    expect(tenantCaught).toBeInstanceOf(FellowError)
    expect((tenantCaught as FellowError).code).toBe('db.timeout')
    expect((tenantCaught as FellowError).status).toBe(503)

    // Pool stays healthy after cancellation
    const [ok] = await sql<{ ok: number }>`select 1 as ok`
    expect(ok?.ok).toBe(1)
  } finally {
    if (previous === undefined) delete process.env.FELLOW_DB_QUERY_TIMEOUT_MS
    else process.env.FELLOW_DB_QUERY_TIMEOUT_MS = previous
    resetEnv()
  }
})
