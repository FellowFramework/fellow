import { resolve } from 'node:path'
import {
  activateTenant,
  closeDb,
  createTenant,
  findTenant,
  listAudit,
  listFlags,
  listTenants,
  retentionOptionsFromEnv,
  runAsTenant,
  setFlag,
  clearFlag,
  suspendTenant,
  updateTenant,
  verifyAuditChain,
  type Tenant,
} from '@fellowframework/core'
import { exportTenant, loadProject, runRetention } from '@fellowframework/core/project'
import { findApproval, tenantDigest } from './agent/approvals'
import { EXIT, UsageError, paint, requireArg, type Command, type CommandContext, type CommandResult } from './runtime'

async function withDb(fn: () => Promise<CommandResult>): Promise<CommandResult> {
  try {
    return await fn()
  } finally {
    await closeDb()
  }
}

async function tenantArg(context: CommandContext, index = 0): Promise<Tenant> {
  const key = requireArg(context, index, 'tenant')
  const tenant = await findTenant(key)
  if (!tenant) throw new UsageError(`Tenant "${key}" not found. Run \`fellow tenant:list\`.`)
  return tenant
}

const row = (tenant: Tenant) => `${paint.bold(tenant.slug.padEnd(24))} ${tenant.status === 'active' ? paint.green('active   ') : paint.red('suspended')} ${tenant.id}  ${tenant.name}${tenant.domains.length ? paint.dim(`  ${tenant.domains.join(', ')}`) : ''}`

export const tenancyCommands: Command[] = [
  {
    name: 'tenant:create',
    summary: 'Register a tenant (organization) in the tenant registry.',
    usage: 'fellow tenant:create <slug> --name "City of X" [--domain a.example,b.example] [--id <uuid>]',
    options: [
      { name: 'name', type: 'string', description: 'Display name.' },
      { name: 'domain', type: 'string', description: 'Comma-separated domains that belong to the tenant.' },
      { name: 'id', type: 'string', description: 'Use an existing tenant id (e.g. data created before the registry).' },
    ],
    mutates: true,
    run: (context) =>
      withDb(async () => {
        const slug = requireArg(context, 0, 'slug')
        if (!context.flags.name) throw new UsageError('Missing --name.')
        const tenant = await createTenant({
          slug,
          name: String(context.flags.name),
          domains: context.flags.domain ? String(context.flags.domain).split(',').filter(Boolean) : [],
          ...(context.flags.id && { id: String(context.flags.id) }),
        })
        return { data: tenant, text: row(tenant) }
      }),
  },
  {
    name: 'tenant:list',
    summary: 'List registered tenants.',
    usage: 'fellow tenant:list',
    run: () =>
      withDb(async () => {
        const tenants = await listTenants()
        return { data: { tenants }, text: tenants.map(row).join('\n') || 'No tenants registered.' }
      }),
  },
  {
    name: 'tenant:suspend',
    summary: 'Suspend a tenant: its users get 403 tenant.suspended (with tenancy.verifyStatus).',
    usage: 'fellow tenant:suspend <tenant>',
    mutates: true,
    run: (context) => withDb(async () => {
      const tenant = await suspendTenant((await tenantArg(context)).id)
      return { data: tenant, text: row(tenant) }
    }),
  },
  {
    name: 'tenant:activate',
    summary: 'Reactivate a suspended tenant.',
    usage: 'fellow tenant:activate <tenant>',
    mutates: true,
    run: (context) => withDb(async () => {
      const tenant = await activateTenant((await tenantArg(context)).id)
      return { data: tenant, text: row(tenant) }
    }),
  },
  {
    name: 'tenant:limits',
    summary: 'Show or set per-tenant quota limits (overrides the quota defaults).',
    usage: 'fellow tenant:limits <tenant> [--set records.documents=1000,...] [--unset records.documents]',
    options: [
      { name: 'set', type: 'string', description: 'Comma-separated quota=limit pairs.' },
      { name: 'unset', type: 'string', description: 'Comma-separated quotas to reset to the default.' },
    ],
    mutates: true,
    run: (context) => withDb(async () => {
      let tenant = await tenantArg(context)
      if (context.flags.set || context.flags.unset) {
        const limits = { ...tenant.limits }
        for (const pair of String(context.flags.set ?? '').split(',').filter(Boolean)) {
          const [name, value] = pair.split('=')
          if (!name || !value || !Number.isInteger(Number(value)) || Number(value) < 0) throw new UsageError(`Invalid limit "${pair}". Use quota=integer.`)
          limits[name] = Number(value)
        }
        for (const name of String(context.flags.unset ?? '').split(',').filter(Boolean)) delete limits[name]
        tenant = await updateTenant(tenant.id, { limits })
      }
      return { data: { tenant: tenant.slug, limits: tenant.limits }, text: Object.entries(tenant.limits).map(([k, v]) => `${k} = ${v}`).join('\n') || 'No overrides (quota defaults apply).' }
    }),
  },
  {
    name: 'tenant:export',
    summary: "Export all of a tenant's data as NDJSON with a manifest (counts, SHA-256). Needs a human approval: fellow approve tenant.cross <tenant-id>.",
    usage: 'fellow tenant:export <tenant> [--out storage/exports/<slug>-<date>]',
    options: [{ name: 'out', type: 'string', description: 'Output directory.' }],
    mutates: true,
    run: (context) => withDb(async () => {
      const tenant = await tenantArg(context)
      if (!findApproval(context.root, 'tenant.cross', tenant.id, tenantDigest(tenant.id))) {
        return {
          exitCode: EXIT.FAILED,
          diagnostics: [{ id: 'FW-APPROVAL-001', severity: 'error', rule: 'approval-required', message: `Exporting tenant "${tenant.slug}" needs a human approval.`, suggestion: `Ask a person to run \`fellow approve tenant.cross ${tenant.id}\`.`, data: { action: 'tenant.cross', target: tenant.id } }],
        }
      }
      const project = await loadProject(context.root)
      const out = resolve(context.root, String(context.flags.out ?? `storage/exports/${tenant.slug}-${new Date().toISOString().slice(0, 10)}`))
      const manifest = await exportTenant(project, tenant.id, out)
      return { data: { out, ...manifest }, text: `${manifest.tables.map((t) => `${t.table.padEnd(32)} ${String(t.rows).padStart(7)} rows`).join('\n')}\n${paint.green(`Exported to ${out}`)}` }
    }),
  },
  {
    name: 'flag:set',
    summary: 'Turn a feature flag on or off, globally or for one tenant, with an optional percentage rollout.',
    usage: 'fellow flag:set <flag> (--on|--off|--clear) [--tenant <tenant>] [--rollout 25]',
    options: [
      { name: 'on', type: 'boolean', description: 'Enable.' },
      { name: 'off', type: 'boolean', description: 'Disable.' },
      { name: 'clear', type: 'boolean', description: 'Remove the setting (fall back to the global setting or the default).' },
      { name: 'tenant', type: 'string', description: 'Tenant slug or id. Omit for the global setting.' },
      { name: 'rollout', type: 'string', description: 'Percentage of tenants (0-100), global settings only.' },
    ],
    mutates: true,
    run: (context) => withDb(async () => {
      const flag = requireArg(context, 0, 'flag')
      const modes = (['on', 'off', 'clear'] as const).filter((mode) => context.flags[mode])
      if (modes.length !== 1) throw new UsageError('Use exactly one of --on, --off or --clear.')
      const tenantId = context.flags.tenant ? (await tenantArg({ ...context, args: [String(context.flags.tenant)] })).id : null
      if (context.flags.rollout !== undefined && tenantId) throw new UsageError('--rollout applies to the global setting only.')
      if (modes[0] === 'clear') await clearFlag(flag, tenantId)
      else await setFlag(flag, { tenantId, enabled: modes[0] === 'on', rollout: context.flags.rollout !== undefined ? Number(context.flags.rollout) : null })
      return { data: { flag, tenantId, mode: modes[0] }, text: `${flag} ${modes[0]} ${tenantId ? `for ${context.flags.tenant}` : 'globally'}` }
    }),
  },
  {
    name: 'flag:list',
    summary: 'List feature flag settings.',
    usage: 'fellow flag:list',
    run: () => withDb(async () => {
      const flags = await listFlags()
      return { data: { flags }, text: flags.map((f) => `${f.flag.padEnd(36)} ${f.enabled ? paint.green('on ') : paint.red('off')} ${f.tenant_id ?? 'global'}${f.rollout != null ? ` rollout ${f.rollout}%` : ''}`).join('\n') || 'No flags set (declared defaults apply).' }
    }),
  },
  {
    name: 'audit',
    summary: "List a tenant's audit log, or verify its hash chain with --verify.",
    usage: 'fellow audit <tenant> [--action x] [--actor y] [--limit 50] [--verify]',
    options: [
      { name: 'action', type: 'string', description: 'Filter by action.' },
      { name: 'actor', type: 'string', description: 'Filter by actor (subject).' },
      { name: 'limit', type: 'string', description: 'Maximum entries. Default: 50.' },
      { name: 'verify', type: 'boolean', description: 'Recompute the hash chain and report tampering.' },
    ],
    run: (context) => withDb(async () => {
      const tenant = await tenantArg(context)
      if (context.flags.verify) {
        const result = await runAsTenant(tenant.id, () => verifyAuditChain())
        return {
          exitCode: result.ok ? EXIT.OK : EXIT.FAILED,
          data: result,
          diagnostics: result.ok ? [] : [{ id: 'FW-AUDIT-001', severity: 'error', rule: 'audit-chain', message: `Audit chain of "${tenant.slug}" is broken at entry ${result.brokenAt!.id} (${result.brokenAt!.reason}).`, suggestion: 'Entries were altered or removed outside the framework. Investigate database access.', data: result.brokenAt }],
          text: result.ok ? paint.green(`Audit chain intact (${result.entries} entries).`) : '',
        }
      }
      const entries = await runAsTenant(tenant.id, () => listAudit({ action: context.flags.action as string | undefined, actor: context.flags.actor as string | undefined, limit: Number(context.flags.limit ?? 50) }))
      return {
        data: { entries },
        text: entries.map((e) => `${new Date(e.created_at).toISOString()} ${e.outcome === 'success' ? '' : paint.red(`[${e.outcome}] `)}${paint.bold(e.action)} ${e.actor ?? '-'}${e.resource_type ? ` ${e.resource_type}:${e.resource_id ?? ''}` : ''}`).join('\n') || 'No entries.',
      }
    }),
  },
  {
    name: 'retention:run',
    summary: 'Apply module retention policies for every tenant (or selected --tenant ids/slugs) now, FELLOW_AUDIT_RETENTION_DAYS to the audit log and FELLOW_OPERATIONS_RETENTION_DAYS (default 30) to finished jobs, workflows and events. `fellow work` already does it once a day.',
    usage: 'fellow retention:run [--dry-run] [--tenant <id|slug>]',
    options: [
      { name: 'dry-run', type: 'boolean', description: 'Count rows that would be deleted.' },
      { name: 'tenant', type: 'string', multiple: true, description: 'Limit retention to specific tenant id(s) or slug(s) (repeatable).' },
    ],
    mutates: true,
    run: (context) => withDb(async () => {
      const project = await loadProject(context.root)
      const tenantIds = (context.lists?.tenant ?? []).flatMap((entry) => entry.split(',')).map((entry) => entry.trim()).filter(Boolean)
      const results = await runRetention(project, {
        dryRun: !!context.flags['dry-run'],
        ...(tenantIds.length > 0 && { tenantIds }),
        ...retentionOptionsFromEnv(),
      })
      return { data: { dryRun: !!context.flags['dry-run'], results }, text: results.map((r) => `${r.tenant.padEnd(20)} ${r.table.padEnd(32)} ${r.days}d  ${r.rows} row(s)${context.flags['dry-run'] ? ' would be deleted' : ' deleted'}`).join('\n') || 'No retention policies.' }
    }),
  },
]
