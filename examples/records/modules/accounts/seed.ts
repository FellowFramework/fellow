// Creates a person who signs in, and their place in a tenant:
//   bun modules/accounts/seed.ts <email> <tenant slug or id> [role,role]
// It makes the password and shows it once. To choose it, set SEED_PASSWORD: on the command line, others would read it.
import { closeDb, findTenant } from '@fellowframework/core'
import { addMembership, createUser, findUserByEmail } from './services/accounts'

const [email, wanted, given = ''] = process.argv.slice(2)
if (!email?.includes('@') || !wanted) {
  console.error('Usage: bun modules/accounts/seed.ts <email> <tenant slug or id> [role,role]')
  process.exit(2)
}
const tenant = await findTenant(wanted)
if (!tenant) {
  console.error(`There is no tenant "${wanted}". Create it: bun fellow tenant:create <slug> --name "<name>"`)
  process.exit(1)
}
const roles = given.split(',').filter(Boolean)
const known = await findUserByEmail(email)
const password = process.env.SEED_PASSWORD || crypto.randomUUID()
const user = known ?? (await createUser({ email, name: email.split('@')[0]!, password }))
await addMembership(user.id, tenant.id, roles)
console.log(`${email} signs in to "${tenant.slug}"${roles.length > 0 ? ` as ${roles.join(', ')}` : ''}${known ? ', with the password they had' : ''}.`)
// To who ran this, in the terminal, and not to a log.
if (!known && !process.env.SEED_PASSWORD) process.stdout.write(`Password: ${password}\n`)
await closeDb()
