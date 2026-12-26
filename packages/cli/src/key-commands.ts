// API keys of a tenant, from the terminal (ADR 0061). The key is shown once, to who runs the command.
import { closeDb, createApiKey, findTenant, hasPermission, listApiKeys, revokeApiKey, rotateApiKey, runAsTenant, tenantModules, type ApiKeyRecord, type CreatedApiKey, type Diagnostic, type Identity, type Tenant } from '@fellowframework/core'
import { acceptsApiKeys, isPage, isProduction, loadProject, OPS_PERMISSION, type Project } from '@fellowframework/core/project'
import { approverName } from './agent/approvals'
import { activatesPerTenant } from './generators'
import { nearestName, shellQuote } from './names'
import { personConfirms } from './person'
import { EXIT, UsageError, paint, requireArg, type Command, type CommandContext, type CommandResult } from './runtime'

const TENANT = { name: 'tenant', type: 'string' as const, description: 'Tenant slug or id: the key only sees its data.' }
const EXPIRES = { name: 'expires', type: 'string' as const, description: 'When it stops: a time from now (12h, 90d) or a date (2027-12-31). Default: it does not expire.' }

const listed = (value: string | boolean | undefined) => [...new Set(String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean))].sort()
const day = (date: Date) => date.toISOString().slice(0, 10)
const until = ({ expiresAt }: ApiKeyRecord) => (expiresAt ? `until ${expiresAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'does not expire')

function expiry(value: string | boolean | undefined): Date | undefined {
  if (value === undefined) return undefined
  const [, amount, unit] = /^(\d+)([hd])$/.exec(String(value)) ?? []
  const date = amount ? new Date(Date.now() + Number(amount) * (unit === 'h' ? 3_600_000 : 86_400_000)) : new Date(/^\d{4}-/.test(String(value)) ? String(value) : Number.NaN)
  if (Number.isNaN(date.getTime())) throw new UsageError(`Invalid --expires "${value}": a time from now, such as 12h or 90d, or a date, such as 2027-12-31.`)
  if (date.getTime() <= Date.now()) throw new UsageError(`Invalid --expires "${value}": it is in the past.`)
  return date
}

const opens = (permissions: string[], permission: string) => hasPermission({ permissions } as Identity, permission)

/** What modules declare, so that a key is never made for a permission that no route asks for. */
function assertDeclared(project: Project, permissions: string[], roles: string[]): void {
  const manifests = project.modules.flatMap(({ manifest }) => manifest ?? [])
  const declared = [...manifests.flatMap((manifest) => Object.keys(manifest.permissions)), OPS_PERMISSION]
  const known = manifests.flatMap((manifest) => Object.keys(manifest.roles))
  const refuse = (kind: string, name: string, names: string[]) => {
    const near = nearestName(name, names)
    throw new UsageError(`No module declares the ${kind} "${name}".${near ? ` Did you mean "${near}"?` : ''} ${names.length > 0 ? `They are: ${names.sort().join(', ')}.` : `No module has a ${kind} yet.`}`)
  }
  for (const permission of permissions) {
    if (permission === '*') throw new UsageError('A key for everything also opens the operations dashboard, which shows every tenant. Name permissions, all the ones of a module (`records.*`) or a role.')
    if (!declared.some((name) => opens([permission], name))) refuse('permission', permission, declared)
  }
  for (const role of roles) if (!known.includes(role)) refuse('role', role, known)
}

/** What the key may do, with its roles opened. */
const granted = (project: Project, { permissions, roles }: ApiKeyRecord) => [...permissions, ...project.modules.flatMap(({ manifest }) => roles.flatMap((role) => manifest?.roles[role]?.permissions ?? []))]

/** Why a request with this key would be refused, however right the key is. */
async function inTheWay(project: Project, tenant: Tenant, key: ApiKeyRecord): Promise<Diagnostic[]> {
  if (!acceptsApiKeys(project)) {
    return [
      {
        id: 'FW-KEY-001',
        severity: 'warning',
        rule: 'api-keys-accepted',
        file: 'app.ts',
        message: 'This application does not accept API keys yet: every request with this one gets 401.',
        suggestion: 'Add `bearer: [apiKeyBearer({ permissionsOnly: true })]` to `defineApp`, with `apiKeyBearer` from `@fellowframework/core`.',
      },
    ]
  }
  const active = new Set((await tenantModules(tenant.id)).flatMap(({ module, status }) => (status === 'active' ? module : [])))
  const may = granted(project, key)
  return project.modules
    .filter(({ id, manifest }) => activatesPerTenant(project.root, id) && !active.has(id) && Object.keys(manifest?.permissions ?? {}).some((permission) => opens(may, permission)))
    .map(({ id }) => ({
      id: 'FW-KEY-002',
      severity: 'warning',
      rule: 'module-active-for-the-key',
      module: id,
      message: `The module "${id}" is not active for ${tenant.slug}: its routes refuse this key.`,
      suggestion: `Run \`fellow module:activate ${id} --tenant ${tenant.slug}\`.`,
    }))
}

/** A request to try the key with, on this computer: a route that reads, that needs nothing else, and that the key opens. */
function example(project: Project, key: ApiKeyRecord, secret: string): string | undefined {
  const may = granted(project, key)
  const route = project.modules
    .flatMap((module) => module.routes)
    .find(({ contract }) => !isPage(contract) && contract.method === 'GET' && !/[:[*]/.test(contract.path) && typeof contract.access === 'object' && opens(may, contract.access.permission))
  return route && `curl -H "Authorization: Bearer ${secret}" http://localhost:${process.env.PORT ?? 3000}${route.contract.path}`
}

/** What is said of a new key, once. */
async function shown(project: Project, tenant: Tenant, { key, secret }: CreatedApiKey, more: string[] = []): Promise<CommandResult> {
  const diagnostics = await inTheWay(project, tenant, key)
  const request = isProduction() || diagnostics.length > 0 ? undefined : example(project, key, secret)
  return {
    data: { key, secret, ...(request && { example: request }) },
    diagnostics,
    text: [
      paint.green(`Key "${key.name}" of ${tenant.slug}. It is shown only now:`),
      '',
      `  ${secret}`,
      '',
      `It may: ${[...key.permissions, ...key.roles.map((role) => `everything of the role ${role}`)].join(', ')}. ${key.expiresAt ? `It works ${until(key)}` : 'It does not expire (`--expires 90d` makes one that does)'}.`,
      ...more,
      ...(request ? ['', 'With `bun fellow dev` running:', `  ${request}`] : []),
    ].join('\n'),
  }
}

/** Enters the tenant in the name of who is at the terminal: the audit log says who made a key. */
type Enter = <T>(run: () => Promise<T>) => Promise<T>

/** A person may take long to answer, and to be in the tenant is to have a transaction open: `run` asks outside, and enters for each step. */
async function withTenant(context: CommandContext, run: (tenant: Tenant, enter: Enter) => Promise<CommandResult>): Promise<CommandResult> {
  try {
    const asked = context.flags.tenant
    if (!asked) throw new UsageError('Missing --tenant <slug|id>.')
    const tenant = await findTenant(String(asked))
    if (!tenant) throw new UsageError(`Tenant "${asked}" not found. Run \`fellow tenant:list\`.`)
    const identity: Identity = { subject: `cli:${approverName(context.root)}`, tenantId: tenant.id, permissions: [], roles: [], via: 'system' }
    return await run(tenant, (step) => runAsTenant(tenant.id, step, identity))
  } finally {
    await closeDb()
  }
}

/** The key by its id, by the beginning that lists show, or whole, as who found it somewhere has it. */
async function keyArg(context: CommandContext, tenant: Tenant): Promise<ApiKeyRecord> {
  const asked = requireArg(context, 0, 'key')
  const found = (await listApiKeys()).filter(({ id, prefix }) => id === asked || asked.startsWith(prefix))
  // Never the whole key again: it goes to the history of the terminal and to the log of who called.
  if (found.length !== 1) throw new UsageError(`${found.length === 0 ? 'No key in use' : 'More than one key'} of ${tenant.slug} is "${asked.slice(0, 15)}". Run \`fellow apikey:list --tenant ${tenant.slug}\`.`)
  return found[0]!
}

const CHANGES = 'changes who can call the application'

export const keyCommands: Command[] = [
  {
    name: 'apikey:create',
    summary: 'Create an API key for a tenant and show it once. In production, or in a database of another computer, a person confirms.',
    usage: 'fellow apikey:create <name> --tenant <tenant> --permission <permission> [--role <role>] [--expires 90d]',
    options: [
      TENANT,
      { name: 'permission', type: 'string', multiple: true, description: 'What it may do: permissions of the modules, separated by commas or repeated.' },
      { name: 'role', type: 'string', multiple: true, description: 'Roles of the modules, whose permissions it gets, now and when they change.' },
      EXPIRES,
    ],
    mutates: true,
    async run(context) {
      const name = requireArg(context, 0, 'name')
      const [permissions, roles] = [listed(context.flags.permission), listed(context.flags.role)]
      if (permissions.length + roles.length === 0) throw new UsageError('Missing --permission or --role: a key may do only what it is given.')
      const expiresAt = expiry(context.flags.expires)
      const project = await loadProject(context.root)
      assertDeclared(project, permissions, roles)
      return withTenant(context, async (tenant, enter) => {
        const refused = await personConfirms(
          context,
          'secrets',
          [`apikey:create ${shellQuote(name)} --tenant ${tenant.slug}`, ...(permissions.length > 0 ? [`--permission ${permissions.join(',')}`] : []), ...(roles.length > 0 ? [`--role ${roles.join(',')}`] : []), ...(expiresAt ? [`--expires ${context.flags.expires}`] : [])].join(' '),
          CHANGES,
        )
        return refused ?? shown(project, tenant, await enter(() => createApiKey({ name, permissions, roles, ...(expiresAt && { expiresAt }) })))
      })
    },
  },
  {
    name: 'apikey:list',
    summary: 'API keys of a tenant: what each may do, when it was last used and when it ends. Never the key.',
    usage: 'fellow apikey:list --tenant <tenant> [--all]',
    options: [TENANT, { name: 'all', type: 'boolean', description: 'Also the ones that were revoked.' }],
    run: (context) =>
      withTenant(context, async (tenant, enter) => {
        const keys = await enter(() => listApiKeys({ includeRevoked: !!context.flags.all }))
        const state = (key: ApiKeyRecord) => (key.revokedAt ? `revoked ${day(key.revokedAt)}` : key.expiresAt && key.expiresAt.getTime() <= Date.now() ? `expired ${day(key.expiresAt)}` : until(key))
        return {
          data: { tenant: tenant.slug, keys },
          text:
            keys.map((key) => `${paint.bold(key.name.padEnd(20))} ${`${key.prefix}…`.padEnd(18)} ${key.lastUsedAt ? `used ${day(key.lastUsedAt)}` : 'never used'}  ${state(key)}\n  ${[...key.permissions, ...key.roles].join(', ')}  ${paint.dim(key.id)}`).join('\n') ||
            `${tenant.slug} has no API key. Create one with \`fellow apikey:create <name> --tenant ${tenant.slug} --permission <permission>\`.`,
        }
      }),
  },
  {
    name: 'apikey:rotate',
    summary: 'Replace an API key by a new one with the same name and permissions, shown once. The old one stops at once.',
    usage: 'fellow apikey:rotate <key> --tenant <tenant> [--expires 90d]',
    options: [TENANT, { ...EXPIRES, description: 'When the new one stops: a time from now (12h, 90d) or a date (2027-12-31). Default: when the old one did.' }],
    mutates: true,
    async run(context) {
      const expiresAt = expiry(context.flags.expires)
      const project = await loadProject(context.root)
      return withTenant(context, async (tenant, enter) => {
        const old = await enter(() => keyArg(context, tenant))
        if (!expiresAt && old.expiresAt && old.expiresAt.getTime() <= Date.now()) throw new UsageError(`"${old.name}" expired on ${day(old.expiresAt)}. Say when the new one stops: --expires 90d.`)
        const refused = await personConfirms(context, 'secrets', `apikey:rotate ${old.id} --tenant ${tenant.slug}${expiresAt ? ` --expires ${context.flags.expires}` : ''}`, CHANGES)
        if (refused) return refused
        const created = await enter(() => rotateApiKey(old.id, { ...(expiresAt && { expiresAt }) }))
        if (!created) throw new UsageError(`"${old.name}" was revoked meanwhile.`)
        return shown(project, tenant, created, [`The old one, ${old.prefix}…, does not work any more.`])
      })
    },
  },
  {
    name: 'apikey:revoke',
    summary: 'Revoke an API key: the next request with it gets 401.',
    usage: 'fellow apikey:revoke <key> --tenant <tenant>',
    options: [TENANT],
    mutates: true,
    run: (context) =>
      withTenant(context, async (tenant, enter) => {
        const { id, name, prefix } = await enter(() => keyArg(context, tenant))
        const refused = await personConfirms(context, 'secrets', `apikey:revoke ${id} --tenant ${tenant.slug}`, CHANGES)
        if (refused) return refused
        const revoked = await enter(() => revokeApiKey(id))
        return { exitCode: revoked ? EXIT.OK : EXIT.FAILED, data: { id, name, prefix, revoked }, text: revoked ? `${name} (${prefix}…) revoked: the next request with it gets 401.` : `${name} was revoked already.` }
      }),
  },
]
