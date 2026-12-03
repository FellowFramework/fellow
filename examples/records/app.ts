import { defineApp } from '@fellowframework/core'

// Application-level configuration: global middleware, shared page props, notification channels.
export default defineApp({
  // Unauthenticated page visits are redirected here (see modules/accounts).
  loginPath: '/login',
  // Suspended tenants (`fellow tenant:suspend`) are refused. Add requireRegistered: true in production.
  tenancy: { verifyStatus: true },
  // Non-core modules serve only tenants where they are active: `fellow module:activate records --tenant <t>`.
  moduleActivation: true,
})
