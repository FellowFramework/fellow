import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'billing.open',
  method: 'GET',
  path: '/api/billing/open',
  output: z.object({ ok: z.boolean() }),
  access: 'public',
  tenant: 'required',
  handler: () => ({ ok: true }),
})
