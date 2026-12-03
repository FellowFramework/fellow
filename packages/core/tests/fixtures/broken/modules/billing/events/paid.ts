import { defineEvent, z } from '@fellow/core'

export default defineEvent({ name: 'invoice.paid', version: 0, payload: z.object({ id: z.string() }) })
