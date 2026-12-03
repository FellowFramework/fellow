// Creates a user with a membership. Usage:
//   bun modules/accounts/seed.ts <email> <password> <tenant-uuid> [role,role]
import { closeDb } from '@fellowframework/core'
import { addMembership, createUser, findUserByEmail } from './services/accounts'

const [email, password, tenantId, roles = ''] = process.argv.slice(2)
if (!email || !password || !tenantId) {
  console.error('Usage: bun modules/accounts/seed.ts <email> <password> <tenant-uuid> [role,role]')
  process.exit(2)
}
const user = (await findUserByEmail(email)) ?? (await createUser({ email, name: email.split('@')[0]!, password }))
await addMembership(user.id, tenantId, roles.split(',').filter(Boolean))
console.log(JSON.stringify({ user, tenantId, roles: roles.split(',').filter(Boolean) }))
await closeDb()
