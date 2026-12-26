import { getPool } from '../db'
import type { Project } from './discovery'
import { orderedMigrations } from './migrations'

export interface TableIsolation {
  table: string
  rowSecurity: boolean
  forced: boolean
  policies: number
  /** A policy compares `tenant_id` with the `app.tenant_id` setting, and no other one lets the rows of everybody through. */
  tenantPolicy: boolean
  global: boolean
  ok: boolean
}

export interface IsolationReport {
  ok: boolean
  tables: TableIsolation[]
  /** Tables with a tenant_id column that the database does not isolate. */
  unprotected: string[]
}

/**
 * Reads the database catalog (not the migration files) and reports, for every table with a
 * `tenant_id` column in the current schema, whether row-level security is enabled, forced and
 * backed by a tenant policy. Tables marked `-- fellow:global` in a migration are reported but allowed.
 */
export async function tenantIsolationReport(project: Project): Promise<IsolationReport> {
  const global = new Set(orderedMigrations(project).flatMap((migration) => migration.analysis.globalTables))
  const rows = (await getPool()`
    select c.relname as table, c.relrowsecurity as row_security, c.relforcerowsecurity as forced,
      count(p.polname)::int as policies,
      coalesce(bool_or(pg_get_expr(p.polqual, p.polrelid) like '%tenant_id%' and pg_get_expr(p.polqual, p.polrelid) like '%app.tenant_id%'), false) as tenant_policy,
      array(
        select o.polname::text from pg_policy o where o.polrelid = c.oid and o.polpermissive
          and exists (select 1 from unnest(o.polroles) as r(id) where r.id = 0 or pg_has_role(r.id, 'usage'))
          and (coalesce(pg_get_expr(o.polqual, o.polrelid), pg_get_expr(o.polwithcheck, o.polrelid), 'true') not like '%app.tenant_id%'
            or pg_get_expr(o.polwithcheck, o.polrelid) not like '%app.tenant_id%')
      ) as open
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = current_schema()
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
    left join pg_policy p on p.polrelid = c.oid
    where c.relkind in ('r', 'p')
    group by c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
    order by c.relname`) as { table: string; row_security: boolean; forced: boolean; policies: number; tenant_policy: boolean; open: string[] }[]
  const tables = rows.map((row) => {
    const isGlobal = global.has(row.table)
    return {
      table: row.table,
      rowSecurity: row.row_security,
      forced: row.forced,
      policies: row.policies,
      tenantPolicy: row.tenant_policy && row.open.length === 0,
      global: isGlobal,
      ok: isGlobal || (row.row_security && row.forced && row.tenant_policy && row.open.length === 0),
    }
  })
  const unprotected = tables.filter((table) => !table.ok).map((table) => table.table)
  return { ok: unprotected.length === 0, tables, unprotected }
}
