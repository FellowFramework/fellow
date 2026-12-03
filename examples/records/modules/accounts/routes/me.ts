import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'accounts.me.show',
  method: 'GET',
  path: '/api/accounts/me',
  summary: 'Current identity',
  output: z.object({
    subject: z.string(),
    name: z.string().nullable(),
    tenant_id: z.string().nullable(),
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
  }),
  access: 'authenticated',
  tenant: 'none',
  handler: ({ identity }) => ({
    subject: identity!.subject,
    name: identity!.name ?? null,
    tenant_id: identity!.tenantId,
    roles: identity!.roles ?? [],
    permissions: identity!.permissions,
  }),
})
