import { configureNotifications, defineApp, smtpChannel } from '@fellowframework/core'

// The types of the browser say what is there: a date arrives as text, and a form has the fields of its route.
declare module '@fellowframework/core' {
  interface AppTypes {
    datesAsText: true
    strictForms: true
  }
}

// Application-level configuration: global middleware, shared page props, notification channels.
export default defineApp({
  // Unauthenticated page visits are redirected here (see modules/accounts).
  loginPath: '/login',
  // Suspended tenants (`fellow tenant:suspend`) are refused. Add requireRegistered: true in production.
  tenancy: { verifyStatus: true },
  // Non-core modules serve only tenants where they are active: `fellow module:activate records --tenant <t>`.
  moduleActivation: true,
  // What the application says about itself (docs/ and the contracts), for <fellow-ask> and for agents:
  // GET /__fellow/knowledge.txt, here for anyone who may read documents. See `fellow docs knowledge`.
  knowledge: { sources: ['docs', 'contracts'], access: { permission: 'records.document.read' } },
  // What is asked of whoever keeps this running. `fellow ops:sheet` writes it beside what the database shows.
  operations: {
    backup: { every: '24h', keep: '30d' },
    alerts: { to: ['ops@example.org'], when: { backupOlderThan: '26h', queueWaiting: '15m', errorRate: 0.02 } },
  },
  boot() {
    const url = process.env.SMTP_URL
    if (url) configureNotifications({ mail: smtpChannel({ url, from: 'Records <records@example.org>' }) })
  },
})
