import { defineSchedule } from '@fellowframework/core'
import reminder from '../jobs/routing-reminder'

/** Every weekday at 11:00 UTC (08:00 at UTC-3), for each active tenant. */
export default defineSchedule({ name: 'records.routing-reminder', cron: '0 11 * * 1-5', job: reminder, payload: { days: 3 } })
