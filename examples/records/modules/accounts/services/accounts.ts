import { FellowError, audit, errors, hashPassword, sql, verifyPassword } from '@fellowframework/core'

export interface User {
  id: string
  email: string
  name: string
}

interface Membership {
  tenant_id: string
  roles: string[]
}

// Verified against when the e-mail is unknown, so response time does not reveal which accounts exist.
const DUMMY_HASH = await hashPassword(crypto.randomUUID())

export async function createUser(input: { email: string; name: string; password: string }): Promise<User> {
  const [user] = await sql<User>`
    insert into accounts_users (email, name, password_hash)
    values (${input.email.toLowerCase()}, ${input.name}, ${await hashPassword(input.password)})
    returning id, email, name`
  return user!
}

export async function findUserByEmail(email: string): Promise<User | null> {
  const [user] = await sql<User>`select id, email, name from accounts_users where email = ${email.toLowerCase()}`
  return user ?? null
}

export async function addMembership(userId: string, tenantId: string, roles: string[]): Promise<void> {
  await sql`
    insert into accounts_memberships (user_id, tenant_id, roles) values (${userId}, ${tenantId}, ${roles})
    on conflict (user_id, tenant_id) do update set roles = excluded.roles`
}

/**
 * Verifies credentials and picks the tenant to sign in to. With several memberships the caller
 * must choose one (\`accounts.tenant_selection_required\` lists them).
 */
export async function authenticate(email: string, password: string, tenantId?: string): Promise<{ user: User; membership: Membership }> {
  const [row] = await sql<User & { password_hash: string }>`
    select id, email, name, password_hash from accounts_users where email = ${email.toLowerCase()}`
  const valid = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH)
  if (!row) throw new FellowError('accounts.invalid_credentials', 'Invalid e-mail or password.', { status: 401 })

  const memberships = await sql<Membership>`
    select tenant_id, roles from accounts_memberships where user_id = ${row.id} order by created_at`
  if (!valid) {
    // Failed attempts on a known account are audited in every organization it belongs to.
    for (const entry of memberships) await audit('accounts.login', { tenantId: entry.tenant_id, actor: row.id, outcome: 'failure', resource: { type: 'accounts.user', id: row.id } })
    throw new FellowError('accounts.invalid_credentials', 'Invalid e-mail or password.', { status: 401 })
  }
  const membership = tenantId ? memberships.find((entry) => entry.tenant_id === tenantId) : memberships.length === 1 ? memberships[0] : undefined
  if (!membership) {
    if (memberships.length > 1 && !tenantId) {
      throw new FellowError('accounts.tenant_selection_required', 'Choose the organization to sign in to.', {
        status: 409,
        details: { tenants: memberships.map((entry) => entry.tenant_id) },
      })
    }
    throw errors.forbidden()
  }
  await audit('accounts.login', { tenantId: membership.tenant_id, actor: row.id, resource: { type: 'accounts.user', id: row.id } })
  return { user: { id: row.id, email: row.email, name: row.name }, membership }
}
