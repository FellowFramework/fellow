import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  FellowError,
  applyRetention,
  closeDb,
  collectOpsSnapshot,
  configureLogger,
  configureNotifications,
  createTenant,
  defineJob,
  defineRoute,
  dispatch,
  executeRoute,
  getPool,
  listQuotaDefinitions,
  queueStats,
  readinessHandler,
  registerApp,
  renderOpsDashboardHtml,
  resetApp,
  resetNotifications,
  runAsTenant,
  startWorker,
  transaction,
  z,
  type Delivery,
  type Operations,
} from '../src'
import { defineAgent } from '../src/ai'
import { backupState, countRequest, flushRequests, operationsState, watchOperations, workerSilence } from '../src/operations'
import { checkOperations } from '../src/operations-definition'
import { scopeQueues } from '../src/queue'
import { aiBudget, quotaUsage } from '../src/quota'
import { bootApp } from '../src/registry'

const enabled = !!process.env.DATABASE_URL
const alerts = (when: NonNullable<Operations['alerts']>['when'], to = ['ops@x.test']): Operations => ({ backup: { every: '24h', keep: '30d' }, alerts: { to, when } })

describe('what app.ts may declare', () => {
  test('the type has the units of the other durations, without the seconds', () => {
    // @ts-expect-error A copy is not made every few seconds.
    void ({ backup: { every: '30s', keep: '30d' } } satisfies Operations)
    // @ts-expect-error A number has no unit.
    void ({ backup: { every: 24, keep: '30d' } } satisfies Operations)
  })

  test.each<[string, unknown, string | null]>([
    ['everything', { backup: { every: '24h', keep: '30d' }, alerts: { to: ['a@x.test'], when: { backupOlderThan: '26h', queueWaiting: '15m', errorRate: 0.02 } }, budget: { ai: { perTenantMonthlyUsd: 200 } } }, null],
    ['nothing', {}, null],
    ['one condition is enough', { alerts: { to: ['a@x.test'], when: { queueWaiting: '15m' } } }, null],
    ['a unit that does not exist', { backup: { every: '24 hours', keep: '30d' } }, 'operations.backup.every: must be a whole number of minutes, hours or days'],
    ['zero', { backup: { every: '0h', keep: '30d' } }, 'operations.backup.every'],
    ['a number', { backup: { every: 24, keep: '30d' } }, 'operations.backup.every'],
    ['copies that leave before the next one', { backup: { every: '24h', keep: '1d' } }, 'operations.backup.keep: must be longer than `every`'],
    ['an age every copy reaches', { ...alerts({ backupOlderThan: '24h' }) }, 'must be longer than `backup.every`'],
    ['the age of copies nobody makes', { alerts: { to: ['a@x.test'], when: { backupOlderThan: '26h' } } }, 'needs `operations.backup`'],
    ['alerts about nothing', { alerts: { to: ['a@x.test'], when: {} } }, 'operations.alerts.when: names nothing to look at'],
    ['alerts to nobody', { alerts: { to: [], when: { queueWaiting: '15m' } } }, 'operations.alerts.to: needs an address'],
    ['an address that is not one', { alerts: { to: ['ops'], when: { queueWaiting: '15m' } } }, 'operations.alerts.to.0: must be an e-mail address'],
    ['a percentage', { alerts: { to: ['a@x.test'], when: { errorRate: 2 } } }, 'operations.alerts.when.errorRate: must be a fraction below 1'],
    ['a ceiling of zero', { budget: { ai: { perTenantMonthlyUsd: 0 } } }, 'operations.budget.ai.perTenantMonthlyUsd: must be more than 0'],
    ['a name with a typo', { backups: { every: '24h', keep: '30d' } }, 'operations: Unrecognized key: "backups"'],
  ])('%s', async (_, operations, problem) => {
    const problems = checkOperations(operations)
    const boot = bootApp({ operations: operations as Operations })
    if (problem === null) {
      expect(problems).toEqual([])
      await boot
    } else {
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain(problem)
      await expect(boot).rejects.toThrow(problem)
    }
    resetApp()
  })
})

describe.skipIf(!enabled)('operations that are declared', () => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const environment = process.env.NODE_ENV
  let sent: Delivery[] = []
  const lines: string[] = []

  const clean = async () => {
    for (const table of ['fellow_backups', 'fellow_alerts', 'fellow_requests']) await getPool().unsafe(`delete from ${table}`)
  }
  beforeAll(clean)
  beforeEach(() => {
    process.env.NODE_ENV = 'production'
    sent = []
    lines.length = 0
    scopeQueues(`decl-${suffix}:`)
    configureLogger({ write: (entry) => void lines.push(JSON.stringify(entry)) })
    configureNotifications({ mail: { send: async (delivery) => void sent.push(delivery) } })
  })
  afterEach(async () => {
    process.env.NODE_ENV = environment
    await clean()
    await getPool()`delete from fellow_jobs where queue like ${`decl-${suffix}:%`}`
    scopeQueues('')
    configureLogger()
    resetNotifications()
    resetApp()
  })
  afterAll(closeDb)

  const copy = (hoursAgo: number, fields: { verified?: boolean; error?: string; removed?: boolean } = {}) =>
    getPool()`
      insert into fellow_backups (file, bytes, sha256, started_at, finished_at, verified_at, error, removed_at)
      select ${`c-${hoursAgo}.dump`}, 1024, 'abc', at, at, case when ${fields.verified ?? true} then at end, ${fields.error ?? null}, case when ${fields.removed ?? false} then at end
      from (select now() - make_interval(secs => ${hoursAgo * 3600}) as at) as t`
  const messages = () => sent.map((delivery) => ({ to: delivery.recipient.email, ...(delivery.message as { subject: string; text: string }) }))

  describe('copies', () => {
    const operations = { backup: { every: '24h', keep: '30d' } } satisfies Operations
    const hoursFromNow = (date: Date) => (date.getTime() - Date.now()) / 3_600_000

    test('the first is due at once, and late two hours after the day it was asked for', async () => {
      const [{ at }] = (await getPool()`select applied_at as at from fellow_migrations where module = 'fellow' and name = '0012_operations'`) as [{ at: Date }]
      const state = await backupState(operations)
      expect(state).toMatchObject({ last: null, kept: 0, attempt: null })
      expect(state.dueAt).toEqual(at)
      expect(state.lateAt.getTime() - at.getTime()).toBe(26 * 3_600_000)
    })

    test('the next is due a little before `every`, and what is late is said by the alert, or by `every`', async () => {
      await copy(10)
      const state = await backupState(operations)
      expect(state.last).toMatchObject({ file: 'c-10.dump', bytes: 1024, sha256: 'abc' })
      expect(hoursFromNow(state.dueAt)).toBeCloseTo(13.5, 1) // half an hour of slack: a daily cron never skips a day
      expect(hoursFromNow(state.lateAt)).toBeCloseTo(16, 1)
      expect(hoursFromNow((await backupState(alerts({ backupOlderThan: '48h' }))).lateAt)).toBeCloseTo(38, 1)
      expect(hoursFromNow((await backupState({ backup: { every: '1h', keep: '1d' } })).dueAt)).toBeCloseTo(-9.05, 1) // 3 minutes of it, for one made every hour
    })

    test('only a verified copy counts, and only what came after it is the last attempt', async () => {
      await copy(50, { verified: false, error: 'old' })
      await copy(40)
      await copy(30, { removed: true })
      expect(await backupState(operations)).toMatchObject({ last: { file: 'c-40.dump' }, kept: 1, attempt: null })
      await copy(5, { verified: false, error: 'pg_dump failed: no space' })
      expect(await backupState(operations)).toMatchObject({ last: { file: 'c-40.dump' }, kept: 1, attempt: { file: 'c-5.dump', error: 'pg_dump failed: no space' } })
    })

    test('one made while the clock was ahead does not put off the next', async () => {
      await copy(30)
      await copy(-48)
      const state = await backupState(operations)
      expect(state).toMatchObject({ last: { file: 'c-30.dump' }, kept: 2 })
      expect(hoursFromNow(state.dueAt)).toBeLessThan(0)
      await copy(-0.05) // three minutes: two machines are never at the same instant
      expect((await backupState(operations)).last!.file).toBe('c--0.05.dump')
    })
  })

  describe('alerts', () => {
    test('an episode is told once to each address, and the next one again', async () => {
      registerApp({ operations: alerts({ backupOlderThan: '26h' }, ['a@x.test', 'b@x.test']) })
      await copy(25)
      await watchOperations('records')
      expect(sent).toEqual([]) // within the limit

      await getPool()`update fellow_backups set started_at = now() - interval '27 hours'`
      await copy(1, { verified: false, error: 'pg_dump failed: no space' })
      await Promise.all([watchOperations('records'), watchOperations('records')]) // two workers
      await watchOperations('records')
      expect(messages().map((message) => message.to).sort()).toEqual(['a@x.test', 'b@x.test'])
      expect(messages()[0]!.subject).toBe('[records] No verified backup for 27 h')
      expect(messages()[0]!.text).toContain('(limit: 26h). The last attempt, at')
      expect(messages()[0]!.text).toContain('failed: pg_dump failed: no space.')
      expect(messages()[0]!.text).toContain('Run `fellow backup --due`')
      expect(lines.filter((line) => line.includes('operations.alert"'))).toHaveLength(1)
      const [open] = (await operationsState(alerts({ backupOlderThan: '26h' }))).alerts
      expect(open).toMatchObject({ name: 'backup', title: 'No verified backup for 27 h' })
      expect(open!.notifiedAt).toBeInstanceOf(Date)

      // It went away for less than three hours: the same episode, seen again. Nobody is left to tell, and the log had it once.
      await getPool()`update fellow_alerts set started_at = now() - interval '5 hours', seen_at = now() - interval '170 minutes', next_attempt_at = now()`
      await watchOperations('records')
      expect(sent).toHaveLength(2)
      expect(lines.filter((line) => line.includes('operations.alert"'))).toHaveLength(1)
      const [same] = (await operationsState(alerts({ backupOlderThan: '26h' }))).alerts
      expect((Date.now() - same!.startedAt.getTime()) / 3_600_000).toBeCloseTo(5, 1)
      expect(Date.now() - same!.seenAt.getTime()).toBeLessThan(5000)
      // For longer: another one.
      await getPool()`update fellow_alerts set seen_at = now() - interval '181 minutes'`
      expect((await operationsState(alerts({ backupOlderThan: '26h' }))).alerts).toEqual([])
      configureNotifications({ mail: { send: async () => Promise.reject(new Error('421 try later')) } })
      await watchOperations('records')
      expect((await operationsState(alerts({ backupOlderThan: '26h' }))).alerts[0]!.notifiedAt).toBeNull() // of the one before, somebody was
      configureNotifications({ mail: { send: async (delivery) => void sent.push(delivery) } })
      await getPool()`update fellow_alerts set next_attempt_at = now()`
      await watchOperations('records')
      expect(sent).toHaveLength(4)
    })

    test('an address whose message was refused is tried again, later each time, and the others are not', async () => {
      let down = true
      const tried: string[] = []
      configureNotifications({
        mail: {
          send: async (delivery) => {
            tried.push(delivery.recipient.email!)
            if (down && delivery.recipient.email === 'b@x.test') throw new Error('550 mailbox full')
            sent.push(delivery)
          },
        },
      })
      registerApp({ operations: alerts({ backupOlderThan: '26h' }, ['a@x.test', 'b@x.test']) })
      await copy(27)
      const waits: number[] = []
      for (let attempt = 0; attempt < 7; attempt++) {
        await watchOperations('records')
        await watchOperations('records') // not before its time
        const [row] = (await getPool()`select told, extract(epoch from next_attempt_at - now())::float8 as wait from fellow_alerts`) as { told: string[]; wait: number }[]
        expect(row!.told).toEqual(['a@x.test'])
        waits.push(Math.round(row!.wait / 60))
        await getPool()`update fellow_alerts set next_attempt_at = now()`
      }
      expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60])
      expect(tried).toEqual(['a@x.test', ...Array(7).fill('b@x.test')])
      // From the second day on, once a day.
      const [{ total }] = (await getPool()`select sum(least(60, power(2, least(n, 6) + 1)))::int as total from generate_series(0, 27) as n`) as [{ total: number }]
      expect(total / 60).toBeWithin(23, 25)
      const wait = async (attempts: number) => {
        await getPool()`update fellow_alerts set attempts = ${attempts}, next_attempt_at = now()`
        await watchOperations('records')
        return Math.round((await getPool()`select extract(epoch from next_attempt_at - now())::float8 / 60 as wait from fellow_alerts`)[0].wait)
      }
      expect([await wait(27), await wait(28)]).toEqual([60, 1440])
      await getPool()`update fellow_alerts set next_attempt_at = now()`
      down = false
      await watchOperations('records')
      await getPool()`update fellow_alerts set next_attempt_at = now()`
      await watchOperations('records')
      expect(messages().map((message) => message.to)).toEqual(['a@x.test', 'b@x.test'])
    })

    test('a mail server slower than the wait gets the message once, and it counts when it is accepted', async () => {
      const accepted: (() => void)[] = []
      configureNotifications({ mail: { send: (delivery) => new Promise<void>((resolve) => void (sent.push(delivery), accepted.push(resolve))) } })
      registerApp({ operations: alerts({ backupOlderThan: '26h' }) })
      await copy(27)
      const real = globalThis.setTimeout
      const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((work: () => void, ms: number) => real(work, ms === 30_000 ? 5 : ms)) as typeof setTimeout)
      const row = async () => (await getPool()`select told, notified_at is not null as notified, round(extract(epoch from next_attempt_at - now()) / 60)::int as wait from fellow_alerts`)[0]
      try {
        // Nobody tries again while it has no answer, whichever process asks.
        await watchOperations('records')
        await watchOperations('records')
        expect(await row()).toEqual({ told: [], notified: false, wait: 15 })
        expect(sent).toHaveLength(1)
        accepted[0]!()
        while (!(await row()).notified) await Bun.sleep(5)
        await getPool()`update fellow_alerts set next_attempt_at = now()`
        await watchOperations('records')
        expect(await row()).toMatchObject({ told: ['ops@x.test'], notified: true })
        expect(sent).toHaveLength(1)

        // The next episode is another message. `fellow work --once` has nobody after it, and waits for the answer.
        await getPool()`update fellow_alerts set seen_at = now() - interval '4 hours'`
        const once = watchOperations('records', 'once', { last: true })
        while (sent.length < 2) await Bun.sleep(5)
        await Bun.sleep(50)
        expect(await row()).toMatchObject({ told: [] })
        accepted[1]!()
        await once
        expect(await row()).toMatchObject({ told: ['ops@x.test'] })
      } finally {
        timers.mockRestore()
      }
    })

    test('who is told is who app.ts names now, of what is not over', async () => {
      configureNotifications({
        mail: {
          send: async (delivery) => {
            if (delivery.recipient.email === 'wrong@x.test') throw new Error('550 no such user')
            sent.push(delivery)
          },
        },
      })
      registerApp({ operations: alerts({ backupOlderThan: '26h' }, ['wrong@x.test']) })
      await copy(27)
      await watchOperations('records')
      const tomorrow = async (to: string[], seen = 'now()') => {
        registerApp({ operations: alerts({ errorRate: 0.5 }, to) })
        await getPool().unsafe(`update fellow_alerts set next_attempt_at = now(), seen_at = ${seen}`)
        await watchOperations('records')
        return messages().map((message) => message.to)
      }
      // The address is corrected after the condition ended: nobody had been told.
      expect(await tomorrow(['ops@x.test'], "now() - interval '4 hours'")).toEqual(['ops@x.test'])
      // Another one is added: it gets what is open, and not what is over.
      expect(await tomorrow(['ops@x.test', 'late@x.test'], "now() - interval '4 hours'")).toEqual(['ops@x.test'])
      expect(await tomorrow(['ops@x.test', 'late@x.test'])).toEqual(['ops@x.test', 'late@x.test'])
      expect(await tomorrow(['late@x.test'])).toEqual(['ops@x.test', 'late@x.test'])
    })

    test('that somebody looks at the conditions is recorded, and stays when the worker is another', async () => {
      const seconds = async () => (await operationsState(alerts({}))).worker.watchedSeconds
      await getPool()`delete from fellow_workers`
      const first = startWorker({ queues: [`none-${suffix}`] })
      const second = `next-${suffix}`
      try {
        while ((await getPool()`select 1 from fellow_workers where id = ${first.id}`).length === 0) await Bun.sleep(20)
        expect(await seconds()).toBeNull()
        // Also with nothing declared: alerts declared later find who looks.
        registerApp({})
        await watchOperations('records', first.id)
        expect(await seconds()).toBeLessThan(5)
        expect(lines.filter((line) => line.includes('operations.watch_failed'))).toEqual([])
        await getPool()`update fellow_workers set watched_at = null`
        registerApp({ operations: alerts({ backupOlderThan: '26h' }) })
        await copy(27)
        // It counts when the conditions were looked at, whether or not the message could leave.
        configureNotifications({ mail: { send: () => Promise.reject(new Error('down')) } })
        await watchOperations('records', first.id)
        expect(await seconds()).toBeLessThan(5)
        // And does not when they could not be.
        await getPool()`update fellow_workers set watched_at = now() - interval '2 hours'`
        await getPool().unsafe('alter table fellow_backups rename to fellow_backups_away')
        await watchOperations('records', first.id)
        await getPool().unsafe('alter table fellow_backups_away rename to fellow_backups')
        await first.stop()
        // One that does not look at them, as with --no-scheduler, says when the last one did.
        const another = startWorker({ queues: [second] })
        while ((await getPool()`select 1 from fellow_workers where id = ${first.id}`).length > 0) await Bun.sleep(20)
        expect(await seconds()).toBeWithin(7190, 7210)
        await another.stop()
      } finally {
        await getPool()`delete from fellow_workers`
      }
    })

    test('outside production nothing is looked at, counted or sent', async () => {
      process.env.NODE_ENV = 'development'
      registerApp({ operations: alerts({ backupOlderThan: '26h', errorRate: 0.1 }) })
      await copy(27)
      for (let i = 0; i < 6; i++) countRequest(true)
      await flushRequests()
      await watchOperations('records')
      await watchOperations('records')
      expect(sent).toEqual([])
      expect((await getPool()`select 1 from fellow_requests`).length + (await getPool()`select 1 from fellow_alerts`).length).toBe(0)
      expect(lines.filter((line) => line.includes('operations.alerts_off'))).toHaveLength(1)
    })

    test('without a mail channel the log has it, says nobody was told, and the message waits', async () => {
      resetNotifications()
      registerApp({ operations: alerts({ backupOlderThan: '26h' }) })
      await copy(27)
      await watchOperations('records')
      expect(lines.some((line) => line.includes('operations.alert"') && line.includes('No verified backup for 27 h'))).toBe(true)
      expect(lines.some((line) => line.includes('operations.alert_not_sent'))).toBe(true)
      expect(lines.some((line) => line.includes('notification.failed'))).toBe(false)
      expect((await operationsState(alerts({}))).alerts[0]!.notifiedAt).toBeNull()
      expect([...(await getPool()`select round(extract(epoch from next_attempt_at - now()) / 60)::int as wait from fellow_alerts`)]).toEqual([{ wait: 2 }])
      configureNotifications({ mail: { send: async (delivery) => void sent.push(delivery) } })
      await getPool()`update fellow_alerts set next_attempt_at = now()`
      await watchOperations('records')
      expect(sent).toHaveLength(1)
    })

    test('a queue that nobody serves is one episode, whatever comes in after', async () => {
      const mail = defineJob({ name: `decl.mail-${suffix}`, queue: 'mail', payload: z.object({}), handler: () => undefined })
      const envelope = { tenantId: null, subject: null, roles: [], requestId: crypto.randomUUID() }
      registerApp({ operations: { alerts: { to: ['ops@x.test'], when: { queueWaiting: '15m' } } } })
      await dispatch(mail, {}, { envelope })
      await dispatch(mail, {}, { envelope, delay: 3600 })
      await watchOperations('records')
      expect(sent).toEqual([]) // just queued
      // One that is running, and one of another application on the same database.
      await getPool()`insert into fellow_jobs (name, queue, payload, run_at, status) values ('x', ${`decl-${suffix}:busy`}, '{}', now() - interval '1 hour', 'running'), ('x', ${`other-${suffix}:mail`}, '{}', now() - interval '1 hour', 'pending')`
      try {
        await watchOperations('records')
        expect(sent).toEqual([])
      } finally {
        await getPool()`delete from fellow_jobs where queue in (${`decl-${suffix}:busy`}, ${`other-${suffix}:mail`})`
      }
      await getPool()`update fellow_jobs set run_at = run_at - interval '20 minutes' where queue = ${`decl-${suffix}:mail`}`
      await watchOperations('records')
      await dispatch(mail, {}, { envelope })
      await watchOperations('records')
      expect(messages()).toHaveLength(1)
      expect(messages()[0]).toMatchObject({ subject: '[records] Queue "mail" is waiting' })
      expect(messages()[0]!.text).toContain('A job has been ready for 20 min (limit: 15m); 1 is ready.')
    })

    test('failures of the server are counted by the web process and read by the worker', async () => {
      const route = defineRoute({
        id: 'decl.answer.get',
        method: 'GET',
        path: '/api/decl/answer',
        access: 'public',
        tenant: 'none',
        input: { query: z.object({ fail: z.string() }) },
        output: z.object({}),
        handler: ({ input }) => {
          if (input.query.fail === 'server') throw new Error('broken')
          if (input.query.fail === 'user') throw new FellowError('records.refused', 'No.', { status: 409 })
          return {}
        },
      })
      const call = async (fail: string, times: number) => {
        for (let i = 0; i < times; i++) await executeRoute(route.contract, new Request(`http://localhost/api/decl/answer?fail=${fail}`))
      }
      const counted = async () => {
        await flushRequests()
        return (await getPool()`select coalesce(sum(requests), 0)::int as requests, coalesce(sum(failures), 0)::int as failures from fellow_requests`)[0]
      }
      await call('server', 1)
      expect(await counted()).toEqual({ requests: 0, failures: 0 }) // nobody asked

      registerApp({ operations: { alerts: { to: ['ops@x.test'], when: { errorRate: 0.1 } } } })
      await call('server', 4)
      await call('user', 6)
      expect(await counted()).toEqual({ requests: 10, failures: 4 })
      await watchOperations('records')
      expect(sent).toEqual([]) // 40%, of four requests

      await call('server', 1)
      expect(await counted()).toEqual({ requests: 11, failures: 5 })
      await watchOperations('records')
      expect(messages()[0]).toMatchObject({ subject: '[records] 45.5% of the requests fail' })
      expect(messages()[0]!.text).toContain('5 of 11 requests of the last 15 minutes were answered with an error of the server (limit: 10%).')

      // As many failures, in ten times the requests, are within the limit.
      await clean()
      await getPool()`insert into fellow_requests values (now() - interval '1 minute', 110, 5)`
      await watchOperations('records')
      expect(sent).toHaveLength(1)

      // Only the last 15 minutes count, and a day later the counts are gone.
      await clean()
      await getPool()`insert into fellow_requests values (now() - interval '16 minutes', 10, 10), (now() - interval '25 hours', 10, 10)`
      await watchOperations('records')
      expect(sent).toHaveLength(1)
      expect(await counted()).toEqual({ requests: 10, failures: 10 })
    })

    test('counts that could not be written wait for the next minute', async () => {
      registerApp({ operations: { alerts: { to: ['ops@x.test'], when: { errorRate: 0.1 } } } })
      await getPool().unsafe('alter table fellow_requests rename to fellow_requests_away')
      try {
        countRequest(true)
        await flushRequests()
        expect(lines.some((line) => line.includes('operations.count_failed'))).toBe(true)
      } finally {
        await getPool().unsafe('alter table fellow_requests_away rename to fellow_requests')
      }
      countRequest(false)
      await flushRequests()
      expect((await getPool()`select requests, failures from fellow_requests`)[0]).toEqual({ requests: 2, failures: 1 })
    })

    test('a problem of its own never stops the worker', async () => {
      registerApp({ operations: alerts({ backupOlderThan: '26h' }) })
      const pool = spyOn(await import('../src/db'), 'getPool').mockImplementation(() => {
        throw new Error('no database')
      })
      try {
        await watchOperations('records')
      } finally {
        pool.mockRestore()
      }
      expect(lines.some((line) => line.includes('operations.watch_failed') && line.includes('no database'))).toBe(true)
    })

    test('episodes that ended long ago are deleted with the other records', async () => {
      await getPool()`insert into fellow_alerts (name, title, detail, action, seen_at) values ('old', '', '', '', now() - interval '33 days'), ('month', '', '', '', now() - interval '31 days')`
      const results = await applyRetention([], { operationsDays: 7, tenantIds: [] })
      expect(results.find((result) => result.table === 'fellow_alerts')).toMatchObject({ days: 32, rows: 1 })
      expect(await getPool()`select name from fellow_alerts`).toEqual([{ name: 'month' }])
    })
  })

  test('a worker that stopped is not alive, and its last sign of life still counts', async () => {
    const mine = (id: string) => getPool()`select extract(epoch from now() - heartbeat_at)::float8 as age, stopped_at is not null as stopped from fellow_workers where id = ${id}`
    await getPool()`insert into fellow_workers (id, host, queues, heartbeat_at, stopped_at) values (${`lost-${suffix}`}, 'x', '{}', now() - interval '2 hours', null), (${`left-${suffix}`}, 'x', '{}', now(), now())`
    const worker = startWorker({ queues: [`none-${suffix}`] })
    while ((await mine(worker.id)).length === 0) await Bun.sleep(20)
    expect((await queueStats()).workers.map((entry) => entry.id)).toContain(worker.id)
    await getPool()`update fellow_workers set heartbeat_at = now() - interval '14 seconds' where id = ${worker.id}`
    await worker.stop()
    const [stopped] = await mine(worker.id)
    expect(stopped.stopped).toBe(true)
    expect(stopped.age).toBeLessThan(5)
    expect((await queueStats()).workers.map((entry) => entry.id)).not.toContain(worker.id)
    expect(await workerSilence()).toBeLessThan(5)
    expect([await mine(`lost-${suffix}`), await mine(`left-${suffix}`)]).toEqual([[], []])

    await getPool()`update fellow_workers set heartbeat_at = now() - interval '300 seconds' where heartbeat_at > now() - interval '300 seconds'`
    const ready = await readinessHandler()
    expect(ready.status).toBe(200) // the web process answers all the same
    expect((await ready.json()).worker.silentSeconds).toBeWithin(299, 310)
    // It does not wait for a table that somebody locked.
    await getPool().begin(async (tx) => {
      await tx`lock table fellow_workers in access exclusive mode`
      const asked = performance.now()
      const answer = await readinessHandler()
      expect([answer.status, (await answer.json()).worker.silentSeconds]).toEqual([200, null])
      expect(performance.now() - asked).toBeWithin(900, 3000)
    })
    await getPool()`delete from fellow_workers where id = ${worker.id}`
  })

  test('the dashboard shows what is declared beside what is seen', async () => {
    const identity = { subject: 'ops', tenantId: null, permissions: ['fellow.ops.view'] }
    expect((await collectOpsSnapshot(identity)).operations).toBeNull()
    expect(renderOpsDashboardHtml(await collectOpsSnapshot(identity))).not.toContain('Backup, Alerts')

    registerApp({ operations: { ...alerts({ backupOlderThan: '26h', queueWaiting: '15m', errorRate: 0.02 }), budget: { ai: { perTenantMonthlyUsd: 200 } } } })
    await copy(30)
    await copy(2, { verified: false, error: 'pg_dump failed: <disk>' })
    configureNotifications({ mail: { send: () => Promise.reject(new Error('down')) } })
    await watchOperations('records')
    const snapshot = await collectOpsSnapshot(identity)
    expect(snapshot.operations).toMatchObject({ declared: { backup: { every: '24h' } }, state: { backup: { kept: 1 } } })
    expect(snapshot.operations!.state!.alerts.map((alert) => [alert.name, alert.notifiedAt])).toEqual([['backup', null]])
    const html = renderOpsDashboardHtml(snapshot)
    expect(html).toContain('every 24h, kept for 30d')
    expect(html).toMatch(/<span class="badge err">\S+ \S+ UTC<\/span> 1 kept/) // it is late
    expect(html).toContain('last attempt failed: pg_dump failed: &lt;disk&gt;')
    expect(html).toContain('backup older than 26h, job waiting for 15m, 2% of requests failing → ops@x.test')
    expect(html).toMatch(/No verified backup for 30 h<\/span> since \S+ \S+ UTC, last seen \S+ \S+ UTC · nobody was told yet/)
    expect(html).toContain('US$ 200 per tenant and month')
  })

  test('what a tenant spent is shown to its own people, and to who sees every tenant', async () => {
    registerApp({ operations: { ...alerts({ queueWaiting: '15m' }), budget: { ai: { perTenantMonthlyUsd: 200 } } } })
    const [one, two] = [crypto.randomUUID(), crypto.randomUUID()]
    await getPool()`
      insert into fellow_alerts (name, title, detail, action) select 'budget:' || id || ':' || to_char(now() at time zone 'utc', 'YYYY-MM'), 'Tenant ' || id, '', '' from unnest(${[one, two]}::uuid[]) as id
      union all select 'queue:mail', 'Queue "mail" is waiting', '', ''`
    const shown = async (tenantId: string | null) => (await collectOpsSnapshot({ subject: 'ops', tenantId, permissions: ['fellow.ops.view'] })).operations!.state!.alerts.map((alert) => alert.title).sort()
    expect(await shown(one)).toEqual(['Queue "mail" is waiting', `Tenant ${one}`])
    expect(await shown(null)).toEqual(['Queue "mail" is waiting', ...[one, two].map((id) => `Tenant ${id}`).sort()])
  })

  describe('the ceiling on AI', () => {
    const provider = (cost: number | undefined, extra: { fail?: boolean } = {}) => {
      const calls = { count: 0 }
      return {
        calls,
        provider: {
          name: 'p',
          model: 'm',
          generate: async () => {
            calls.count++
            if (extra.fail) throw new FellowError('ai.bad', 'bad', { status: 400 })
            return { text: 'ok', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, ...(cost !== undefined && { cost }) } }
          },
          async *stream() {
            calls.count++
            yield { type: 'delta' as const, text: 'one' }
            yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, ...(cost !== undefined && { cost }) } }
          },
        },
      }
    }
    const tenantWith = (limits: Record<string, number> = {}) => createTenant({ slug: `decl-${crypto.randomUUID().slice(0, 8)}`, name: 'Decl', limits })
    const spent = (tenantId: string) => runAsTenant(tenantId, async () => (await quotaUsage(aiBudget()!)).used)
    const declare = (usd: number) => bootApp({ operations: { ...alerts({ backupOlderThan: '26h' }), budget: { ai: { perTenantMonthlyUsd: usd } } } })

    test('is counted in what the providers report, refuses before the call, and is told once', async () => {
      const tenant = await tenantWith()
      const other = await tenantWith()
      const { calls, provider: paid } = provider(0.0042)
      // Defined before app.ts is loaded, as agents are.
      const agent = defineAgent({ id: `budget-${suffix}`, provider: paid })
      await declare(0.01)
      expect(listQuotaDefinitions().map((quota) => quota.name)).toContain('ai.cost.microusd')

      await agent.run('hello', { tenantId: tenant.id })
      for await (const _ of agent.stream('hello', { tenantId: tenant.id })) void 0
      expect(await spent(tenant.id)).toBe(8400)
      expect((await getPool()`select name from fellow_alerts`).length).toBe(0)
      await agent.run('hello', { tenantId: tenant.id }) // passes it: the answer was already paid for
      expect(await spent(tenant.id)).toBe(12600)
      expect(calls.count).toBe(3)
      await expect(agent.run('hello', { tenantId: tenant.id })).rejects.toMatchObject({ code: 'quota.exceeded', status: 429 })
      const events = []
      for await (const event of agent.stream('hello', { tenantId: tenant.id })) events.push(event)
      expect(events).toMatchObject([{ type: 'error', code: 'quota.exceeded' }])
      expect(calls.count).toBe(3)
      await agent.run('hello', { tenantId: other.id }) // each tenant has its own
      await agent.run('hello', { tenantId: null }) // and what runs for none has no ceiling

      await copy(1)
      await watchOperations('records')
      await watchOperations('records')
      expect(messages()).toHaveLength(1)
      expect(messages()[0]!.subject).toBe(`[records] Tenant "${tenant.slug}" reached its AI ceiling`)
      expect(messages()[0]!.text).toContain('(ceiling: US$ 0.01)')
      // It is open until its month ends, although nobody sees it again.
      await getPool()`update fellow_alerts set seen_at = now() - interval '5 hours'`
      expect((await operationsState(alerts({}))).alerts).toHaveLength(1)
    })

    test('is charged also when the transaction of whoever asked is undone, and holds nobody until it ends', async () => {
      const tenant = await tenantWith()
      const agent = defineAgent({ id: `undone-${suffix}`, provider: provider(0.004).provider })
      await declare(100)
      const within = (work: () => Promise<unknown>) => runAsTenant(tenant.id, () => transaction(work))
      await expect(
        within(async () => {
          await agent.run('hello')
          await agent.run('hello')
          // Another run of the tenant, while this transaction goes on.
          await agent.run('hello', { tenantId: tenant.id })
          throw new Error('undone')
        }),
      ).rejects.toThrow('undone')
      expect(await spent(tenant.id)).toBe(12_000)

      // Nobody waits for it: with the first still open, the charge of the second is already there.
      const [charged, end] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      const open = within(async () => {
        await agent.run('hello')
        charged.resolve()
        await end.promise
      })
      await charged.promise
      await within(() => agent.run('hello'))
      expect(await spent(tenant.id)).toBe(20_000)
      end.resolve()
      await open
    })

    test('a tenant may have its own, in the same unit', async () => {
      const tenant = await tenantWith({ 'ai.cost.microusd': 5000 })
      const agent = defineAgent({ id: `own-${suffix}`, provider: provider(0.004).provider })
      await declare(100)
      await agent.run('hello', { tenantId: tenant.id })
      await agent.run('hello', { tenantId: tenant.id })
      await expect(agent.run('hello', { tenantId: tenant.id })).rejects.toMatchObject({ code: 'quota.exceeded' })
    })

    test('one e-mail, when many runs pass it together', async () => {
      const tenant = await tenantWith()
      // Nobody answers before the six are inside: one that asks after the ceiling was spent is refused, and rightly.
      const { provider: inner } = provider(0.004)
      const together = Promise.withResolvers<void>()
      let inside = 0
      const generate = async () => {
        if (++inside === 6) together.resolve()
        await together.promise
        return inner.generate()
      }
      const agent = defineAgent({ id: `together-${suffix}`, provider: { ...inner, generate } })
      await declare(0.01)
      await copy(1)
      await Promise.all(Array.from({ length: 6 }, () => agent.run('hello', { tenantId: tenant.id })))
      expect(await spent(tenant.id)).toBe(24000)
      expect(lines.filter((line) => line.includes('ai.budget_reached'))).toHaveLength(1)
      await watchOperations('records')
      expect(messages()).toHaveLength(1)
    })

    test('a provider that does not say its cost is said once, and nothing is refused', async () => {
      const tenant = await tenantWith()
      const agent = defineAgent({ id: `silent-${suffix}`, provider: provider(undefined).provider })
      await declare(0.01)
      await agent.run('hello', { tenantId: tenant.id })
      await agent.run('hello', { tenantId: tenant.id })
      expect(lines.filter((line) => line.includes('ai.cost_unknown'))).toHaveLength(1)
      expect(await spent(tenant.id)).toBe(0)
    })

    test('an answer already paid for is not lost because the charge failed', async () => {
      const tenant = await tenantWith()
      const agent = defineAgent({ id: `lost-${suffix}`, provider: provider(0.004).provider })
      await declare(0.01)
      const charge = spyOn(await import('../src/quota'), 'addQuotaUsage').mockImplementation(() => Promise.reject(new Error('no database')))
      try {
        expect((await agent.run('hello', { tenantId: tenant.id })).text).toBe('ok')
      } finally {
        charge.mockRestore()
      }
      expect(lines.some((line) => line.includes('ai.budget_charge_failed'))).toBe(true)
    })

    test('without a declaration nothing is counted', async () => {
      const tenant = await tenantWith()
      await defineAgent({ id: `free-${suffix}`, provider: provider(5).provider }).run('hello', { tenantId: tenant.id })
      expect((await runAsTenant(tenant.id, () => getPool()`select 1 from fellow_quota_usage where quota = 'ai.cost.microusd' and tenant_id = ${tenant.id}`)).length).toBe(0)
    })
  })
})
