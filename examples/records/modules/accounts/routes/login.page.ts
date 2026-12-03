import { definePage, z } from '@fellowframework/core'

// Only same-site relative paths are accepted, so the login page cannot be used as an open redirect.
const safeRedirect = z
  .string()
  .regex(/^\/(?![/\\])/)
  .optional()
  .catch(undefined)

export default definePage({
  id: 'accounts.login.show',
  path: '/login',
  component: 'accounts/Login',
  summary: 'Sign-in page',
  input: { query: z.object({ redirect: safeRedirect }) },
  props: z.object({ redirect: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: ({ input }) => ({ redirect: input.query.redirect ?? '/' }),
})
