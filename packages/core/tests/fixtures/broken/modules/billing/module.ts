import { defineModule } from '@fellowframework/core'

export default defineModule({
  id: 'billing',
  version: '0.2.0',
  fellow: '^9.0.0',
  dependencies: { ghost: '^1.0.0', sales: '^2.0.0' },
  permissions: { 'payments.pay': 'Wrong prefix' },
})
