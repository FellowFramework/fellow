import { defineRoute, endSession, z } from '@fellowframework/core'

export default defineRoute({
  id: 'accounts.session.delete',
  method: 'DELETE',
  path: '/api/accounts/session',
  summary: 'Sign out',
  output: z.null(),
  status: 204,
  access: 'authenticated',
  tenant: 'none',
  handler: async () => {
    await endSession()
    return null
  },
})
