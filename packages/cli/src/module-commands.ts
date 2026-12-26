import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  FELLOW_VERSION,
  FellowError,
  activateModule,
  closeDb,
  deactivateModule,
  findTenant,
  grantEntitlement,
  installedModules,
  listEntitlements,
  listTenants,
  revokeEntitlement,
  setModuleStatus,
  suspendModule,
  tenantModules,
  tenantsUsing,
  moduleManifestSchema,
  toJsonSchema,
  type Tenant,
} from '@fellowframework/core'
import { loadProject, migrate, validateProject } from '@fellowframework/core/project'
import { declaredApprovals } from './agent/access'
import { findApproval, targetDigest } from './agent/approvals'
import { contractsOf } from './agent/snapshot'
import { bumpOf, bumpSatisfies, contractDelta, generateSigningKey, gitProvenance, installPackage, isDirectory, packModule, readPackageManifest, trustedKeys, verifyPackage } from './packages'
import { personConfirms } from './person'
import { EXIT, UsageError, paint, requireArg, type Command, type CommandContext, type CommandResult } from './runtime'

async function withDb(fn: () => Promise<CommandResult>): Promise<CommandResult> {
  try {
    return await fn()
  } finally {
    await closeDb()
  }
}

async function tenantOption(context: CommandContext): Promise<Tenant> {
  const key = context.flags.tenant
  if (!key || key === true) throw new UsageError('Missing --tenant <slug|id>.')
  const tenant = await findTenant(String(key))
  if (!tenant) throw new UsageError(`Tenant "${key}" not found. Run \`fellow tenant:list\`.`)
  return tenant
}

async function manifests(context: CommandContext) {
  const project = await loadProject(context.root)
  return { project, manifests: project.modules.flatMap((module) => (module.manifest ? [module.manifest] : [])) }
}

/** The newest package of a module in a directory with a version lower than `version`. */
function latestPackage(dir: string, id: string, version: string): string | null {
  if (!existsSync(dir)) return null
  const candidates = readdirSync(dir)
    .map((file) => new RegExp(`^${id}-(\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?)\\.tgz$`).exec(file))
    .filter((match): match is RegExpExecArray => !!match && Bun.semver.order(match[1]!, version) < 0)
    .sort((a, b) => Bun.semver.order(b[1]!, a[1]!))
  return candidates[0] ? join(dir, candidates[0][0]) : null
}

/** `entitlement.change`, when `approvals` in app.ts names it: a person confirms what a tenant has. Null when it may go on. */
const confirmed = async (context: CommandContext, command: string): Promise<CommandResult | null> =>
  declaredApprovals(context.root).has('entitlement.change') ? personConfirms(context, 'entitlement.change', command, 'changes what a tenant has') : null

/** A module for every tenant that does not have it. One that refuses (a dependency, an entitlement) does not stop the others. */
async function activateForAll(context: CommandContext, id: string): Promise<CommandResult> {
  const { manifests: all } = await manifests(context)
  const manifest = all.find((entry) => entry.id === id)
  if (!manifest) throw new UsageError(`Module "${id}" is not in this release.`)
  if (manifest.core) throw new UsageError(`Module "${id}" is core: every tenant has it.`)
  const tenants = await listTenants()
  const status = new Map<string, string | undefined>()
  for (const tenant of tenants) status.set(tenant.id, (await tenantModules(tenant.id)).find((row) => row.module === id)?.status)
  const missing = tenants.filter((tenant) => !status.get(tenant.id))
  const suspended = tenants.filter((tenant) => status.get(tenant.id) === 'suspended').map((tenant) => tenant.slug)
  const refusal = missing.length > 0 ? await confirmed(context, `module:activate ${id} --all-tenants`) : null
  if (refusal) return refusal
  const activated: string[] = []
  const refused: { tenant: string; code: string; reason: string }[] = []
  for (const tenant of missing) {
    try {
      await activateModule(tenant.id, id, all)
      activated.push(tenant.slug)
    } catch (cause) {
      if (!(cause instanceof FellowError)) throw cause
      refused.push({ tenant: tenant.slug, code: cause.code, reason: cause.message })
    }
  }
  return {
    exitCode: refused.length > 0 ? EXIT.FAILED : EXIT.OK,
    data: { module: id, tenants: tenants.length, activated, suspended, refused },
    text: [
      paint.green(`${id} activated for ${activated.length} of ${tenants.length} tenant(s); ${tenants.length - missing.length - suspended.length} already had it.`),
      ...(suspended.length > 0 ? [`Suspended, left as it is: ${suspended.join(', ')}.`] : []),
      ...refused.map(({ tenant, reason }) => paint.red(`${tenant}: ${reason}`)),
    ].join('\n'),
  }
}

const tenantFlag = { name: 'tenant', type: 'string' as const, description: 'Tenant slug or id.' }

export const moduleCommands: Command[] = [
  {
    name: 'module:schema',
    summary: 'JSON Schema of the module manifest (for editors, agents and registries).',
    usage: 'fellow module:schema',
    async run() {
      const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'Fellow module manifest', ...toJsonSchema(moduleManifestSchema, 'input') }
      return { data: schema, text: JSON.stringify(schema, null, 2) }
    },
  },
  {
    name: 'module:list',
    summary: 'Modules of this release and their lifecycle: installed version, status, tenants using them; --tenant shows activation for one tenant.',
    usage: 'fellow module:list [--tenant <tenant>]',
    options: [tenantFlag],
    run: (context) =>
      withDb(async () => {
        const { manifests: all } = await manifests(context)
        const installed = new Map((await installedModules()).map((row) => [row.id, row]))
        const tenant = context.flags.tenant ? await tenantOption(context) : null
        const activation = tenant ? new Map((await tenantModules(tenant.id)).map((row) => [row.module, row.status])) : null
        const rows = []
        for (const manifest of all) {
          const row = installed.get(manifest.id)
          const state = !row || row.status === 'uninstalled' ? 'available' : row.version !== manifest.version ? `pending ${row.version} → ${manifest.version}` : row.status
          rows.push({
            id: manifest.id,
            release: manifest.version,
            installed: row?.version ?? null,
            status: state,
            core: manifest.core,
            entitlements: manifest.entitlements,
            tenants: (await tenantsUsing(manifest.id)).length,
            ...(activation && { tenant: manifest.core ? 'core' : (activation.get(manifest.id) ?? 'inactive') }),
          })
        }
        const orphans = [...installed.values()].filter((row) => !all.some((m) => m.id === row.id) && row.status !== 'uninstalled').map((row) => row.id)
        return {
          data: { modules: rows, missingCode: orphans },
          text: [
            ...rows.map((r) => `${paint.bold(r.id.padEnd(16))} ${r.release.padEnd(9)} ${String(r.status).padEnd(22)} ${r.core ? 'core' : `${r.tenants} tenant(s)`}${r.tenant ? `  ${r.tenant}` : ''}`),
            ...orphans.map((id) => paint.red(`${id.padEnd(16)} installed but its code is not in this release`)),
          ].join('\n'),
        }
      }),
  },
  {
    name: 'module:upgrade',
    summary: 'Upgrade a module with updatePolicy "manual" to the version of this release (runs its migrations).',
    usage: 'fellow module:upgrade <id> [--dry-run]',
    options: [{ name: 'dry-run', type: 'boolean', description: 'Show what would change.' }],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        const { project } = await manifests(context)
        if (!project.modules.some((module) => module.id === id)) throw new UsageError(`Module "${id}" is not in this release.`)
        const result = await migrate(project, { upgrade: [id], dryRun: !!context.flags['dry-run'] })
        const change = result.modules.find((entry) => entry.module === id)
        return { data: result, text: change ? `${id}: ${change.from ?? '-'} → ${change.to} (${change.action})${context.flags['dry-run'] ? ' [dry run]' : ''}` : `${id}: nothing to do` }
      }),
  },
  ...(['disable', 'enable'] as const).map(
    (verb): Command => ({
      name: `module:${verb}`,
      summary: verb === 'disable' ? 'Disable a module for every tenant (data is kept; its routes answer 404).' : 'Re-enable a disabled module.',
      usage: `fellow module:${verb} <id>`,
      mutates: true,
      run: (context) =>
        withDb(async () => {
          const id = requireArg(context, 0, 'id')
          const refused = await confirmed(context, `module:${verb} ${id}`)
          if (refused) return refused
          await setModuleStatus(id, verb === 'disable' ? 'disabled' : 'installed')
          return { data: { module: id, status: verb === 'disable' ? 'disabled' : 'installed' }, text: `${id} ${verb}d` }
        }),
    }),
  ),
  {
    name: 'module:activate',
    summary: 'Activate a module for a tenant, or for every one (no rebuild). Dependencies must be active and entitlements granted.',
    usage: 'fellow module:activate <id> --tenant <tenant> | --all-tenants',
    options: [tenantFlag, { name: 'all-tenants', type: 'boolean', description: 'Every tenant of the registry: a module that arrived with a new release. The ones that have it, or have it suspended, stay as they are; one that it was deactivated for gets it again.' }],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        if (context.flags['all-tenants']) {
          if (context.flags.tenant !== undefined) throw new UsageError('Pass --tenant or --all-tenants, not both.')
          return activateForAll(context, id)
        }
        const tenant = await tenantOption(context)
        const refused = await confirmed(context, `module:activate ${id} --tenant ${tenant.slug}`)
        if (refused) return refused
        await activateModule(tenant.id, id, (await manifests(context)).manifests)
        return { data: { module: id, tenant: tenant.slug, status: 'active' }, text: paint.green(`${id} active for ${tenant.slug}`) }
      }),
  },
  {
    name: 'module:deactivate',
    summary: 'Deactivate a module for a tenant. Data is kept; refused while active modules depend on it.',
    usage: 'fellow module:deactivate <id> --tenant <tenant>',
    options: [tenantFlag],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        const tenant = await tenantOption(context)
        const refused = await confirmed(context, `module:deactivate ${id} --tenant ${tenant.slug}`)
        if (refused) return refused
        await deactivateModule(tenant.id, id, (await manifests(context)).manifests)
        return { data: { module: id, tenant: tenant.slug, status: 'inactive' }, text: `${id} deactivated for ${tenant.slug} (data kept)` }
      }),
  },
  {
    name: 'module:suspend',
    summary: 'Suspend (or --resume) a module for a tenant: users get 403 module.suspended.',
    usage: 'fellow module:suspend <id> --tenant <tenant> [--resume]',
    options: [tenantFlag, { name: 'resume', type: 'boolean', description: 'Resume a suspended module.' }],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        const tenant = await tenantOption(context)
        const refused = await confirmed(context, `module:suspend ${id} --tenant ${tenant.slug}${context.flags.resume ? ' --resume' : ''}`)
        if (refused) return refused
        await suspendModule(tenant.id, id, !context.flags.resume)
        return { data: { module: id, tenant: tenant.slug, status: context.flags.resume ? 'active' : 'suspended' }, text: `${id} ${context.flags.resume ? 'resumed' : 'suspended'} for ${tenant.slug}` }
      }),
  },
  {
    name: 'module:uninstall',
    summary: 'Mark a module uninstalled. Refused while any tenant uses it; needs `fellow approve module.uninstall <id>`. Tables are never dropped.',
    usage: 'fellow module:uninstall <id>',
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const id = requireArg(context, 0, 'id')
        const using = await tenantsUsing(id)
        if (using.length > 0) throw new UsageError(`Module "${id}" is active or suspended for ${using.length} tenant(s). Deactivate it everywhere first.`)
        if (!findApproval(context.root, 'module.uninstall', id, targetDigest('module.uninstall', id))) {
          return {
            exitCode: EXIT.FAILED,
            diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Uninstalling "${id}" needs a human approval.`, suggestion: `Ask a person to run \`fellow approve module.uninstall ${id}\`.`, data: { action: 'module.uninstall', target: id } }],
          }
        }
        await setModuleStatus(id, 'uninstalled')
        return {
          data: { module: id, status: 'uninstalled' },
          text: `${id} uninstalled. Its tables and data remain: export what must be kept (\`fellow tenant:export\`), then remove the code and write a reviewed migration to drop the tables.`,
        }
      }),
  },
  {
    name: 'entitlement:grant',
    summary: 'Grant an entitlement (contracted capability) to a tenant, optionally until a date.',
    usage: 'fellow entitlement:grant <key> --tenant <tenant> [--expires 2027-12-31] [--source contract-123]',
    options: [tenantFlag, { name: 'expires', type: 'string', description: 'Expiry date (ISO 8601).' }, { name: 'source', type: 'string', description: 'Where it comes from (contract, plan).' }],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const key = requireArg(context, 0, 'key')
        const tenant = await tenantOption(context)
        const expiresAt = context.flags.expires ? new Date(String(context.flags.expires)) : null
        if (expiresAt && Number.isNaN(expiresAt.getTime())) throw new UsageError('Invalid --expires date.')
        const refused = await confirmed(context, `entitlement:grant ${key} --tenant ${tenant.slug}${expiresAt ? ` --expires ${expiresAt.toISOString().slice(0, 10)}` : ''}`)
        if (refused) return refused
        await grantEntitlement(tenant.id, key, { expiresAt, source: context.flags.source ? String(context.flags.source) : undefined })
        return { data: { tenant: tenant.slug, key, expiresAt }, text: `${key} granted to ${tenant.slug}${expiresAt ? ` until ${expiresAt.toISOString().slice(0, 10)}` : ''}` }
      }),
  },
  {
    name: 'entitlement:revoke',
    summary: 'Revoke an entitlement. Modules that require it stop serving the tenant (403 module.not_entitled).',
    usage: 'fellow entitlement:revoke <key> --tenant <tenant>',
    options: [tenantFlag],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const key = requireArg(context, 0, 'key')
        const tenant = await tenantOption(context)
        const refused = await confirmed(context, `entitlement:revoke ${key} --tenant ${tenant.slug}`)
        if (refused) return refused
        await revokeEntitlement(tenant.id, key)
        return { data: { tenant: tenant.slug, key }, text: `${key} revoked from ${tenant.slug}` }
      }),
  },
  {
    name: 'entitlement:list',
    summary: "List a tenant's entitlements.",
    usage: 'fellow entitlement:list --tenant <tenant>',
    options: [tenantFlag],
    run: (context) =>
      withDb(async () => {
        const tenant = await tenantOption(context)
        const entitlements = await listEntitlements(tenant.id)
        return { data: { tenant: tenant.slug, entitlements }, text: entitlements.map((e) => `${e.key}${e.expires_at ? `  until ${new Date(e.expires_at).toISOString().slice(0, 10)}` : ''}${e.source ? paint.dim(`  ${e.source}`) : ''}`).join('\n') || 'No entitlements.' }
      }),
  },
  {
    name: 'module:keygen',
    summary: 'Create an Ed25519 key pair to sign module packages.',
    usage: 'fellow module:keygen [--name publisher] [--out .fellow/keys]',
    options: [{ name: 'name', type: 'string', description: 'Key name. Default: publisher.' }, { name: 'out', type: 'string', description: 'Directory. Default: .fellow/keys (not committed).' }],
    mutates: true,
    async run(context) {
      const keys = generateSigningKey(resolve(context.root, String(context.flags.out ?? '.fellow/keys')), String(context.flags.name ?? 'publisher'))
      return { data: keys, text: `private: ${keys.privateKey}\npublic:  ${keys.publicKey}\nfingerprint: ${keys.fingerprint}\nShare the public key; consumers copy it to .fellow/trust/ to trust your packages.` }
    },
  },
  {
    name: 'module:pack',
    summary: 'Package a module (tgz with SHA-256 of every file and an optional Ed25519 signature). Validates it first.',
    usage: 'fellow module:pack <id> [--sign .fellow/keys/publisher.key.pem] [--out dist/modules] [--previous <package.tgz>]',
    options: [
      { name: 'sign', type: 'string', description: 'Private key (PEM) to sign the package.' },
      { name: 'out', type: 'string', description: 'Output directory. Default: dist/modules.' },
      { name: 'previous', type: 'string', description: 'Previous package to check the version bump against (default: the latest older one in --out).' },
    ],
    mutates: true,
    async run(context) {
      const id = requireArg(context, 0, 'id')
      const project = await loadProject(context.root)
      const module = project.modules.find((entry) => entry.id === id)
      if (!module?.manifest) throw new UsageError(`Module "${id}" not found or without a valid manifest.`)
      const errors = validateProject(project).filter((d) => d.module === id && d.severity === 'error')
      if (errors.length > 0) return { exitCode: EXIT.FAILED, diagnostics: errors }
      const m = module.manifest
      const outDir = resolve(context.root, String(context.flags.out ?? 'dist/modules'))
      const all = await contractsOf(context.root)
      const contracts = Object.fromEntries(
        Object.entries(all ?? {}).map(([kind, entries]) => [kind, Object.fromEntries(Object.entries(entries).filter(([key]) => key === id || key.startsWith(`${id}.`)))]),
      )
      const previousFile = context.flags.previous ? resolve(context.root, String(context.flags.previous)) : latestPackage(outDir, id, m.version)
      let compatibility: { previous: string; bump: string; required: string; changes: unknown[] } | null = null
      if (previousFile) {
        const previous = await readPackageManifest(previousFile)
        const delta = contractDelta(previous.contracts, contracts)
        const bump = bumpOf(previous.module.version, m.version)
        compatibility = { previous: previous.module.version, bump, required: delta.required, changes: delta.changes }
        if (bump === 'none') throw new UsageError(`Version ${m.version} is not newer than the previous package ${previous.module.version}.`)
        if (!bumpSatisfies(bump, delta.required)) {
          return {
            exitCode: EXIT.FAILED,
            data: compatibility,
            diagnostics: [{ id: 'FW-MOD-015', severity: 'error', rule: 'contract-versioning', module: id, file: module.manifestFile, message: `Contracts changed since ${previous.module.version} in a way that needs a ${delta.required} version bump; ${m.version} is a ${bump} bump.`, suggestion: delta.required === 'major' ? 'Contracts were removed: bump the major version (or the minor before 1.0.0), or keep them deprecated.' : 'Bump the minor version.', data: compatibility }],
          }
        }
      }
      const result = await packModule(join(context.root, 'modules', id), { id: m.id, version: m.version, fellow: m.fellow, dependencies: m.dependencies, name: m.name, description: m.description, entitlements: m.entitlements }, outDir, context.flags.sign ? resolve(context.root, String(context.flags.sign)) : undefined, contracts, await gitProvenance(context.root, `fellow ${FELLOW_VERSION}`))
      return { data: { ...result, compatibility }, text: `${result.archive}\n${result.files} files, ${result.signed ? 'signed' : paint.yellow('unsigned')}${compatibility ? `\n${compatibility.changes.length} contract change(s) since ${compatibility.previous}: ${compatibility.bump} bump (needs ${compatibility.required})` : ''}\nintegrity: ${result.integrity}` }
    },
  },
  {
    name: 'module:verify',
    summary: 'Verify a module package: safe paths, file hashes and signature against trusted keys.',
    usage: 'fellow module:verify <package.tgz> [--key publisher.pub.pem] [--allow-unsigned]',
    options: [{ name: 'key', type: 'string', description: 'Additional trusted public key (PEM).' }, { name: 'allow-unsigned', type: 'boolean', description: 'Accept packages without a signature.' }],
    async run(context) {
      const archive = resolve(context.root, requireArg(context, 0, 'package'))
      const verified = await verifyPackage(archive, trustedKeys(context.root, context.flags.key ? [resolve(context.root, String(context.flags.key))] : []), { allowUnsigned: !!context.flags['allow-unsigned'] })
      const { rmSync } = await import('node:fs')
      rmSync(verified.dir, { recursive: true, force: true })
      const { dir, ...data } = verified
      return { data, text: `${paint.green('verified')} ${verified.manifest.module.id}@${verified.manifest.module.version} · ${Object.keys(verified.manifest.files).length} files · ${verified.signed ? `signed by ${verified.signer}` : paint.yellow('unsigned')}\nintegrity: ${verified.integrity}` }
    },
  },
  {
    name: 'module:add',
    summary: 'Install a verified module package into modules/<id> (then `fellow migrate`). --upgrade replaces an older version.',
    usage: 'fellow module:add <package.tgz> [--upgrade] [--key publisher.pub.pem] [--allow-unsigned]',
    options: [
      { name: 'upgrade', type: 'boolean', description: 'Replace an existing older version.' },
      { name: 'key', type: 'string', description: 'Additional trusted public key (PEM).' },
      { name: 'allow-unsigned', type: 'boolean', description: 'Accept packages without a signature.' },
    ],
    mutates: true,
    async run(context) {
      const archive = resolve(context.root, requireArg(context, 0, 'package'))
      const verified = await verifyPackage(archive, trustedKeys(context.root, context.flags.key ? [resolve(context.root, String(context.flags.key))] : []), { allowUnsigned: !!context.flags['allow-unsigned'] })
      const id = verified.manifest.module.id
      const project = await loadProject(context.root)
      const current = project.modules.find((module) => module.id === id)?.manifest?.version ?? null
      if (isDirectory(join(context.root, 'modules', id)) && !context.flags.upgrade) {
        const { rmSync } = await import('node:fs')
        rmSync(verified.dir, { recursive: true, force: true })
        throw new UsageError(`modules/${id} already exists (${current ?? 'unknown version'}). Use --upgrade to replace it with ${verified.manifest.module.version}.`)
      }
      const result = installPackage(context.root, verified, { upgrade: !!context.flags.upgrade, currentVersion: current })
      const after = validateProject(await loadProject(context.root)).filter((d) => d.module === id && d.severity === 'error')
      return {
        exitCode: after.length ? EXIT.FAILED : EXIT.OK,
        diagnostics: after,
        data: { module: id, version: verified.manifest.module.version, signer: verified.signer, integrity: verified.integrity, ...result },
        text: `${id}@${verified.manifest.module.version} added to ${result.path}${result.replaced ? ` (replaced ${result.replaced})` : ''}. Next: \`fellow migrate\`, then \`fellow module:activate ${id} --tenant <tenant>\`.`,
      }
    },
  },
]
