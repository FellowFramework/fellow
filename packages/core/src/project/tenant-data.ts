import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { audit } from '../audit'
import { applyRetention, type RetentionOptions, type RetentionResult } from '../retention'
import { runAsTenant } from '../context'
import { query } from '../db'
import { FellowError } from '../errors'
import { listTenants } from '../tenants'
import type { Project } from './discovery'
import { tenantIsolationReport } from './isolation'

/** Global tables that are never exported: they hold credentials (session hashes, API key hashes). */
const NEVER_EXPORTED = new Set(['fellow_sessions', 'fellow_api_keys'])

/** Identifiers come from validated manifests or the catalog; quoting is defense in depth. */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new FellowError('db.invalid_identifier', `Invalid identifier "${name}".`)
  return `"${name}"`
}

/**
 * Applies the retention policies of every module of the project (`retention` in the manifest) for every registered
 * tenant: `applyRetention` from `@fellowframework/core` over the project's modules. With `dryRun`, counts instead
 * of deleting.
 */
export function runRetention(project: Project, options: RetentionOptions = {}): Promise<RetentionResult[]> {
  return applyRetention(project.modules.map((module) => ({ id: module.id, retention: module.manifest?.retention ?? [] })), options)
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
