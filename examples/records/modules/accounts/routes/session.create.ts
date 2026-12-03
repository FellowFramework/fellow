import { defineRoute, rateLimit, startSession, z } from '@fellowframework/core'
import { authenticate } from '../services/accounts'

export default defineRoute({
  id: 'accounts.session.create',
  method: 'POST',
  path: '/api/accounts/session',
  summary: 'Sign in with e-mail and password',
  input: {
    body: z.object({ email: z.email(), password: z.string().min(1).max(200), tenant_id: z.uuid().optional() }),
  },
  output: z.object({
    user: z.object({ id: z.uuid(), email: z.string(), name: z.string() }),
    tenant_id: z.uuid(),
    csrf_token: z.string(),
  }),
  access: 'public',
  tenant: 'none',
  middleware: [rateLimit({ limit: 5, window: 60, by: 'ip' })],
  errors: ['accounts.invalid_credentials', 'accounts.tenant_selection_required'],
  handler: async ({ input }) => {
    const { user, membership } = await authenticate(input.body.email, input.body.password, input.body.tenant_id)
    const { csrf } = await startSession({ subject: user.id, tenantId: membership.tenant_id, roles: membership.roles, name: user.name })
    return { user, tenant_id: membership.tenant_id, csrf_token: csrf }
  },
})
