import { definePage, z } from '@fellow/core'

export default definePage({
  id: 'home.welcome.show',
  path: '/',
  component: 'home/Welcome',
  props: z.object({ app: z.string() }),
  access: 'public',
  tenant: 'none',
  handler: () => ({ app: 'records' }),
})
