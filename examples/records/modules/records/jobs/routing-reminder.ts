import { audit, defineJob, sql, useTenant, z } from '@fellowframework/core'

/** Records how many documents wait for review for more than `days` days (runs per tenant, from the schedule). */
export default defineJob({
  name: 'records.routing.reminder',
  payload: z.object({ days: z.number().int().positive().default(3) }),
  async handler({ days }) {
    const [row] = await sql<{ waiting: number }>`
      select count(*)::int as waiting from records_documents
      where tenant_id = ${useTenant()} and status = 'in_review' and updated_at < now() - make_interval(days => ${days})`
    if (row && row.waiting > 0) await audit('records.routing.overdue', { data: { waiting: row.waiting, days } })
  },
})
