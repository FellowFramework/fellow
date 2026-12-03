import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'payments.pay',
  method: 'POST',
  path: '/api/billing/invoices/:id/pay',
  output: z.object({ ok: z.boolean() }),
  access: { permission: 'billing.invoice.pay' },
  tenant: 'required',
  handler: () => ({ ok: true }),
})
