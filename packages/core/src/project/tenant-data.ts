import { pruneEvents, pruneJobs } from '../queue'
import { pruneWorkflows } from '../workflow'
import { pruneIdempotencyKeys } from '../idempotency'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { audit, pruneAudit } from '../audit'
import { runAsTenant } from '../context'
import { query } from '../db'
import { FellowError } from '../errors'
import { listTenants } from '../tenants'
import type { Project } from './discovery'
import { tenantIsolationReport } from './isolation'

/** Global tables that are never exported: they hold credentials (session hashes). */
const NEVER_EXPORTED = new Set(['fellow_sessions'])

/** Identifiers come from validated manifests or the catalog; quoting is defense in depth. */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new FellowError('db.invalid_identifier', `Invalid identifier "${name}".`)
  return `"${name}"`
}

export interface RetentionResult {
  tenant: string
  module: string
  table: string
  days: number
  rows: number
}

/**
 * Applies the retention policies of every module (`retention` in the manifest) for every registered
 * tenant, inside that tenant's context (RLS applies). With `dryRun`, counts instead of deleting.
 * `auditDays` also prunes the audit log (from `FELLOW_AUDIT_RETENTION_DAYS`).
 */
export async function runRetention(project: Project, options: { dryRun?: boolean; auditDays?: number; operationsDays?: number } = {}): Promise<RetentionResult[]> {
  const results: RetentionResult[] = []
  const tenants = await listTenants()
  for (const tenant of tenants) {
    for (const module of project.modules) {
      for (const policy of module.manifest?.retention ?? []) {
        const rows = await runAsTenant(tenant.id, async () => {
          const where = `where ${ident(policy.column)} < now() - make_interval(days => $1)`
          const found = options.dryRun
            ? await query<{ count: string }>(`select count(*) from ${ident(policy.table)} ${where}`, [policy.days])
            : await query(`delete from ${ident(policy.table)} ${where} returning 1`, [policy.days])
          const count = options.dryRun ? Number((found[0] as { count: string }).count) : found.length
          if (!options.dryRun && count > 0) await audit('retention.applied', { resource: { type: 'table', id: policy.table }, actor: 'fellow:retention', data: { days: policy.days, rows: count } })
          return count
        })
        results.push({ tenant: tenant.slug, module: module.id, table: policy.table, days: policy.days, rows })
      }
    }
    if (options.auditDays && !options.dryRun) {
      const rows = await runAsTenant(tenant.id, () => pruneAudit(options.auditDays!))
      results.push({ tenant: tenant.slug, module: 'fellow', table: 'fellow_audit_log', days: options.auditDays, rows })
    }
  }
  // Operational records of every tenant: finished jobs and workflows, delivered events, expired idempotency keys.
  if (!options.dryRun) {
    const days = options.operationsDays ?? 30
    results.push(
      { tenant: '*', module: 'fellow', table: 'fellow_jobs', days, rows: await pruneJobs(days) },
      { tenant: '*', module: 'fellow', table: 'fellow_workflows', days, rows: await pruneWorkflows(days) },
      { tenant: '*', module: 'fellow', table: 'fellow_events', days, rows: await pruneEvents(days) },
      { tenant: '*', module: 'fellow', table: 'fellow_idempotency', days: 0, rows: await pruneIdempotencyKeys() },
    )
  }
  return results
}

export interface ExportManifest {
  tenant: string
  exportedAt: string
  tables: { table: string; file: string; rows: number; sha256: string }[]
}

/**
 * Exports every row that belongs to a tenant as NDJSON, one file per table, plus `manifest.json`
 * with counts and SHA-256 of each file. Tenant tables are read inside the tenant context (RLS);
 * global tables with a tenant_id column are filtered by it. The export itself is audited.
 */
export async function exportTenant(project: Project, tenantId: string, outDir: string): Promise<ExportManifest> {
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw new FellowError('tenant.invalid_id', 'Tenant id must be a UUID.', { status: 422 })
  const report = await tenantIsolationReport(project)
  mkdirSync(outDir, { recursive: true })
  const manifest: ExportManifest = { tenant: tenantId, exportedAt: new Date().toISOString(), tables: [] }
  for (const table of report.tables) {
    if (NEVER_EXPORTED.has(table.table)) continue
    const rows = table.global
      ? await query(`select * from ${ident(table.table)} where tenant_id = $1`, [tenantId])
      : await runAsTenant(tenantId, () => query(`select * from ${ident(table.table)}`))
    const content = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '')
    const file = `${table.table}.ndjson`
    writeFileSync(join(outDir, file), content)
    manifest.tables.push({ table: table.table, file, rows: rows.length, sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex') })
  }
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await audit('tenant.exported', { tenantId, actor: 'fellow:cli', data: { tables: manifest.tables.length, rows: manifest.tables.reduce((sum, t) => sum + t.rows, 0) } })
  return manifest
}
