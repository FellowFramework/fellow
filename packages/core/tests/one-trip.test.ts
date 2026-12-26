import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { closeDb, getPool, query, resetEnv, runAsTenant, sql } from '../src'

/** `sql` with a tenant sends its transaction at once. What could go wrong with that, against a real server. */
describe.skipIf(!process.env.DATABASE_URL)('a query of a tenant, in one round trip', () => {
  const [ONE, TWO] = [crypto.randomUUID(), crypto.randomUUID()]
  const timeout = process.env.FELLOW_DB_QUERY_TIMEOUT_MS
  const withTimeout = async (ms: number, fn: () => Promise<unknown>) => {
    process.env.FELLOW_DB_QUERY_TIMEOUT_MS = String(ms)
    resetEnv()
    try {
      return await fn()
    } finally {
      if (timeout === undefined) delete process.env.FELLOW_DB_QUERY_TIMEOUT_MS
      else process.env.FELLOW_DB_QUERY_TIMEOUT_MS = timeout
      resetEnv()
    }
  }
  const count = (tenant: string) => runAsTenant(tenant, async () => (await sql<{ n: number }>`select count(*)::int as n from fwtrip_rows`)[0]!.n)
  const forgotten = async () => ((await getPool()`select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`) as { n: number }[])[0]!.n
  const drop = () => getPool().unsafe('drop table if exists fwtrip_rows').simple()

  beforeAll(async () => {
    await drop()
    await getPool().unsafe(`
      create table fwtrip_rows (id uuid primary key default uuidv7(), tenant_id uuid not null, n int not null, unique (tenant_id, n) deferrable initially deferred);
      alter table fwtrip_rows enable row level security;
      alter table fwtrip_rows force row level security;
      create policy tenant_isolation on fwtrip_rows using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`).simple()
    for (const tenant of [ONE, TWO]) await runAsTenant(tenant, () => sql`insert into fwtrip_rows (tenant_id, n) select ${tenant}::uuid, g from generate_series(1, 50) g`)
  })
  afterAll(async () => {
    await drop()
    await closeDb()
  })

  test('is written and read back, by `sql` and by `query`', async () => {
    const rows = await runAsTenant(ONE, () => sql`insert into fwtrip_rows (tenant_id, n) values (${ONE}, 1000) returning n`)
    expect(rows).toEqual([{ n: 1000 }])
    expect(await runAsTenant(ONE, () => query('delete from fwtrip_rows where n = $1 returning n', [1000]))).toEqual([{ n: 1000 }])
    expect(await count(ONE)).toBe(50)
  })

  test('that fails undoes what it did, and says its own error', async () => {
    const run = (text: string) => runAsTenant(ONE, () => query(text))
    await expect(run(`with a as (insert into fwtrip_rows (tenant_id, n) values ('${ONE}', 777) returning n) select n / (n - 777) from a`)).rejects.toMatchObject({ errno: '22012' })
    await expect(run('select nothing from fwtrip_rows')).rejects.toMatchObject({ errno: '42703' })
    await expect(run(`insert into fwtrip_rows (tenant_id, n) values ('${TWO}', 1001)`)).rejects.toMatchObject({ errno: '42501' })
    // This one is refused only by `commit`.
    await expect(run(`insert into fwtrip_rows (tenant_id, n) values ('${ONE}', 1) returning id`)).rejects.toMatchObject({ errno: '23505' })
    expect([await count(ONE), await count(TWO), await forgotten()]).toEqual([50, 50, 0])
  })

  test('sees only its tenant, with many at once and errors among them, and leaves none in the connection', async () => {
    let wrong = 0
    await Promise.all(Array.from({ length: 2000 }, async (_, index) => {
      const tenant = index % 2 ? ONE : TWO
      try {
        const rows = await runAsTenant(tenant, () => (index % 7 ? sql<{ tenant_id: string }>`select tenant_id from fwtrip_rows limit 3` : sql<{ tenant_id: string }>`select tenant_id, 1 / 0 from fwtrip_rows`))
        if (rows.length !== 3 || rows.some((row) => row.tenant_id !== tenant)) wrong++
      } catch (cause) {
        if ((cause as { errno?: string }).errno !== '22012') wrong++
      }
    }))
    expect(wrong).toBe(0)
    const left = await Promise.all(Array.from({ length: 30 }, () => getPool()`select coalesce(current_setting('app.tenant_id', true), '') as tenant, (select count(*)::int from fwtrip_rows) as n`))
    expect(left.flat().filter((row) => row.tenant !== '' || row.n !== 0)).toEqual([])
  })

  test('that waits for a connection longer than the limit is given up, and never sent', async () => {
    const max = Number(process.env.FELLOW_DB_POOL_MAX ?? 10)
    const held = await Promise.all(Array.from({ length: max }, () => getPool().reserve()))
    try {
      const late = withTimeout(150, () => runAsTenant(ONE, () => sql`insert into fwtrip_rows (tenant_id, n) values (${ONE}, 2000)`))
      await expect(late).rejects.toMatchObject({ code: 'db.timeout' })
    } finally {
      for (const connection of held) connection.release()
    }
    await Bun.sleep(100)
    expect([await count(ONE), await forgotten()]).toEqual([50, 0])
  })

  test('a cancel that arrives late reaches no other query', async () => {
    let [timeouts, others] = [0, 0]
    await withTimeout(12, async () => {
      for (let round = 0; round < 15; round++) {
        await Promise.all(Array.from({ length: 20 }, async (_, index) => {
          try {
            await runAsTenant(ONE, () => sql`select pg_sleep(${0.008 + (index % 10) / 1000})`)
          } catch (cause) {
            if ((cause as { code?: string }).code === 'db.timeout') timeouts++
            else others++
          }
        }))
      }
    })
    expect(timeouts).toBeGreaterThan(0)
    expect(others).toBe(0)
    let stray = 0
    await Promise.all(Array.from({ length: 200 }, () => count(ONE).catch(() => stray++)))
    expect([stray, await forgotten()]).toEqual([0, 0])
  })

  test('a connection that the server ends in the middle fails that query, and the next ones work', async () => {
    const running = runAsTenant(ONE, () => sql`select pg_sleep(20), 'fwtrip' as mark`)
    const failure = expect(running).rejects.toBeDefined()
    let ended = 0
    while (ended === 0) {
      await Bun.sleep(30)
      ended = ((await getPool()`select count(pg_terminate_backend(pid))::int as n from pg_stat_activity where query like '%fwtrip%mark%' and pid <> pg_backend_pid() and usename = current_user`) as { n: number }[])[0]!.n
    }
    await failure
    const after = await Promise.allSettled(Array.from({ length: 50 }, () => count(ONE)))
    expect(after.map((item) => (item.status === 'fulfilled' ? item.value : String(item.reason)))).toEqual(Array(50).fill(50))
  }, 30_000)
})
