import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { getPool, listSchedules, runJobs, runAsTenant, subscribeBroadcast, type BroadcastMessage } from '@fellowframework/core'
import { createTestApp, testIdentity, type TestApp } from '@fellowframework/core/testing'

let app: TestApp
beforeAll(async () => {
  app = await createTestApp({ migrate: true })
})
afterAll(() => app.close())

/** Runs the queue until it is idle: the routing workflow advances in jobs. */
async function drain() {
  for (let i = 0; i < 10; i++) {
    await getPool()`update fellow_jobs set run_at = now() where name = 'fellow.workflow.run' and status = 'pending'`
    if ((await runJobs()).processed === 0) return
  }
}

async function setup() {
  const clerk = testIdentity({ permissions: ['records.document.create', 'records.document.read', 'records.document.route'] })
  await app.activate(clerk.tenantId!, 'records')
  const reviewer = testIdentity({ tenantId: clerk.tenantId, permissions: ['records.document.read', 'records.document.decide'] })
  return { clerk, reviewer }
}

const statusOf = async (app: TestApp, identity: ReturnType<typeof testIdentity>, id: string) =>
  (await app.call('records.documents.get', { identity, params: { id } })).body.status

describe('records document routing (durable workflow)', () => {
  test('a document sent for review and approved is archived, with its history and live updates', async () => {
    const { clerk, reviewer } = await setup()
    const doc = (await app.call('records.documents.create', { identity: clerk, body: { title: 'Memo 12/2026', status: 'registered' } })).body
    const live: BroadcastMessage[] = []
    const off = await subscribeBroadcast(clerk.tenantId!, 'records.documents', (m) => live.push(m))

    const started = await app.call('records.documents.route', { identity: clerk, params: { id: doc.id }, body: { note: 'For review' }, headers: { 'idempotency-key': `route-${doc.id}` } })
    expect(started.status).toBe(202)
    expect(started.body.started).toBe(true)
    const again = await app.call('records.documents.route', { identity: clerk, params: { id: doc.id } })
    expect(again.body).toEqual({ workflowId: started.body.workflowId, started: false })

    await drain()
    expect(await statusOf(app, clerk, doc.id)).toBe('in_review')

    expect((await app.call('records.documents.decide', { identity: clerk, params: { id: doc.id }, body: { approved: true } })).status).toBe(403)
    const decided = await app.call('records.documents.decide', { identity: reviewer, params: { id: doc.id }, body: { approved: true, note: 'Approved' } })
    expect(decided.status).toBe(202)
    await drain()

    expect(await statusOf(app, clerk, doc.id)).toBe('archived')
    const history = await app.call('records.documents.movements', { identity: clerk, params: { id: doc.id } })
    expect(history.body.items.map((m: { from_status: string; to_status: string; note: string }) => [m.from_status, m.to_status, m.note])).toEqual([
      ['registered', 'in_review', 'For review'],
      ['in_review', 'archived', 'Approved'],
    ])
    expect(live.map((m) => m.data)).toEqual([
      { id: doc.id, from: 'registered', to: 'in_review' },
      { id: doc.id, from: 'in_review', to: 'archived' },
    ])
    await off()
  })

  test('a rejected document returns to its previous status (compensation)', async () => {
    const { clerk, reviewer } = await setup()
    const doc = (await app.call('records.documents.create', { identity: clerk, body: { title: 'Requerimento', status: 'registered' } })).body
    expect((await app.call('records.documents.decide', { identity: reviewer, params: { id: doc.id }, body: { approved: false } })).body.error.code).toBe('records.document.not_in_review')
    await app.call('records.documents.route', { identity: clerk, params: { id: doc.id } })
    await drain()
    await app.call('records.documents.decide', { identity: reviewer, params: { id: doc.id }, body: { approved: false, note: 'Falta assinatura' } })
    for (let i = 0; i < 6; i++) {
      await getPool()`update fellow_workflows set locked_until = null where tenant_id = ${clerk.tenantId}`
      await drain()
    }
    expect(await statusOf(app, clerk, doc.id)).toBe('registered')
    const finished = await app.call('records.documents.decide', { identity: reviewer, params: { id: doc.id }, body: { approved: true } })
    expect(finished.body.error.code).toBe('workflow.finished')
  })

  test('the history of another tenant document is not found', async () => {
    const { clerk } = await setup()
    const doc = (await app.call('records.documents.create', { identity: clerk, body: { title: 'Interno', status: 'registered' } })).body
    const stranger = testIdentity({ permissions: ['records.document.read'] })
    await app.activate(stranger.tenantId!, 'records')
    expect((await app.call('records.documents.movements', { identity: stranger, params: { id: doc.id } })).status).toBe(404)
    expect(await runAsTenant(stranger.tenantId!, () => app.call('records.documents.movements', { identity: stranger, params: { id: doc.id } }).then((r) => r.status))).toBe(404)
  })

  test('the reminder schedule is registered for every tenant', () => {
    expect(listSchedules().find((s) => s.name === 'records.routing-reminder')).toMatchObject({ cron: '0 11 * * 1-5', job: 'records.routing.reminder', tenants: 'each' })
  })
})
