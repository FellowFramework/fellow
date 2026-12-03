import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'accounts',
  version: '0.1.0',
  core: true,
  name: 'Accounts',
  description: 'Users, tenant memberships and session authentication.',
  fellow: '^1.0.0-alpha.0',
  dependencies: {},
  permissions: {},
})
