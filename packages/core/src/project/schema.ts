import { dbHealth, getPool } from '../db'
import type { Project } from './discovery'
import { orderedMigrations } from './migrations'

export interface ColumnSchema {
  name: string
  type: string
  nullable: boolean
  default: string | null
  primaryKey: boolean
}

export interface IndexSchema {
  name: string
  unique: boolean
  definition: string
}

export interface ForeignKeySchema {
  name: string
  column: string
  referencesTable: string
  referencesColumn: string
}

export interface RlsPolicySchema {
  name: string
  command: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'
  permissive: boolean
  roles: string[]
  using: string | null
  withCheck: string | null
}

export interface TableSchema {
  name: string
  kind: 'table' | 'partitioned'
  global: boolean
  hasTenantId: boolean
  columns: ColumnSchema[]
  indexes: IndexSchema[]
  foreignKeys: ForeignKeySchema[]
  rls: {
    enabled: boolean
    forced: boolean
    tenantPolicy: boolean
    ok: boolean
    policies: RlsPolicySchema[]
  }
}

export interface DatabaseSchemaReport {
  schema: string
  role: string
  bypassesRls: boolean
  serverVersion: string
  summary: {
    tables: number
    tenantTables: number
    globalTables: number
    unprotected: string[]
  }
  tables: TableSchema[]
}

const POLICY_COMMANDS: Record<string, RlsPolicySchema['command']> = {
  '*': 'ALL',
  r: 'SELECT',
  a: 'INSERT',
  w: 'UPDATE',
  d: 'DELETE',
}

/**
 * Read-only PostgreSQL 19 catalog introspection for the current schema: tables, columns, indexes,
 * foreign keys and row-level security (enabled, forced and every policy expression). Returns
 * metadata only; never reads application rows.
 */
export async function databaseSchemaReport(project: Project, options: { table?: string } = {}): Promise<DatabaseSchemaReport> {
  const health = await dbHealth()
  if (!health.ok) throw new Error(health.error ?? 'Database is unreachable.')

  const pool = getPool()
  const globalTables = new Set(orderedMigrations(project).flatMap((migration) => migration.analysis.globalTables))

  const [schemaRow] = (await pool`select current_schema() as schema`) as { schema: string }[]
  const schema = schemaRow?.schema ?? 'public'

  const tableRows = (await pool`
    select c.oid::int as oid, c.relname as name, c.relkind as kind,
      c.relrowsecurity as row_security, c.relforcerowsecurity as forced
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = current_schema()
    where c.relkind in ('r', 'p')
    order by c.relname`) as { oid: number; name: string; kind: string; row_security: boolean; forced: boolean }[]

  const filteredTables = options.table ? tableRows.filter((row) => row.name === options.table) : tableRows
  if (options.table && filteredTables.length === 0) {
    throw new Error(`Table "${options.table}" does not exist in schema "${schema}". Available: ${tableRows.map((row) => row.name).join(', ') || 'none'}.`)
  }

  const columnRows = (await pool`
    select c.relname as table_name, a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
      not a.attnotnull as nullable, pg_get_expr(d.adbin, d.adrelid) as default_expr,
      exists (
        select 1 from pg_constraint con
        where con.conrelid = c.oid and con.contype = 'p' and a.attnum = any(con.conkey)
      ) as primary_key
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = current_schema()
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    where c.relkind in ('r', 'p')
    order by c.relname, a.attnum`) as {
    table_name: string
    name: string
    type: string
    nullable: boolean
    default_expr: string | null
    primary_key: boolean
  }[]

  const indexRows = (await pool`
    select t.relname as table_name, i.relname as name, ix.indisunique as is_unique, pg_get_indexdef(ix.indexrelid) as definition
    from pg_index ix
    join pg_class t on t.oid = ix.indrelid
    join pg_class i on i.oid = ix.indexrelid
    join pg_namespace n on n.oid = t.relnamespace and n.nspname = current_schema()
    where t.relkind in ('r', 'p')
    order by t.relname, i.relname`) as { table_name: string; name: string; is_unique: boolean; definition: string }[]

  const fkRows = (await pool`
    select con.conname as name, src.relname as table_name, src_att.attname as column_name,
      ref.relname as references_table, ref_att.attname as references_column
    from pg_constraint con
    join pg_class src on src.oid = con.conrelid
    join pg_namespace n on n.oid = src.relnamespace and n.nspname = current_schema()
    join pg_class ref on ref.oid = con.confrelid
    join unnest(con.conkey, con.confkey) with ordinality as cols(src_num, ref_num, ord) on true
    join pg_attribute src_att on src_att.attrelid = src.oid and src_att.attnum = cols.src_num
    join pg_attribute ref_att on ref_att.attrelid = ref.oid and ref_att.attnum = cols.ref_num
    where con.contype = 'f'
    order by src.relname, con.conname, cols.ord`) as {
    name: string
    table_name: string
    column_name: string
    references_table: string
    references_column: string
  }[]

  const policyRows = (await pool`
    select c.relname as table_name, p.polname as name, p.polcmd as cmd, p.polpermissive as permissive,
      case when p.polroles = '{0}'::oid[] then array['PUBLIC']::text[] else array(select rolname::text from pg_roles where oid = any(p.polroles) order by rolname) end as roles,
      pg_get_expr(p.polqual, p.polrelid) as using_expr,
      pg_get_expr(p.polwithcheck, p.polrelid) as check_expr
    from pg_policy p
    join pg_class c on c.oid = p.polrelid
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = current_schema()
    order by c.relname, p.polname`) as {
    table_name: string
    name: string
    cmd: string
    permissive: boolean
    roles: string[] | string
    using_expr: string | null
    check_expr: string | null
  }[]

  const groupBy = <T extends { table_name: string }>(rows: T[]) => {
    const map = new Map<string, T[]>()
    for (const row of rows) map.set(row.table_name, [...(map.get(row.table_name) ?? []), row])
    return map
  }
  const colsByTable = groupBy(columnRows)
  const indexesByTable = groupBy(indexRows)
  const fksByTable = groupBy(fkRows)
  const policiesByTable = groupBy(policyRows)

  const tables: TableSchema[] = filteredTables.map((row) => {
    const columns: ColumnSchema[] = (colsByTable.get(row.name) ?? []).map((col) => ({
      name: col.name,
      type: col.type,
      nullable: col.nullable,
      default: col.default_expr,
      primaryKey: col.primary_key,
    }))
    const indexes: IndexSchema[] = (indexesByTable.get(row.name) ?? []).map((idx) => ({
      name: idx.name,
      unique: idx.is_unique,
      definition: idx.definition,
    }))
    const foreignKeys: ForeignKeySchema[] = (fksByTable.get(row.name) ?? []).map((fk) => ({
      name: fk.name,
      column: fk.column_name,
      referencesTable: fk.references_table,
      referencesColumn: fk.references_column,
    }))
    const policies: RlsPolicySchema[] = (policiesByTable.get(row.name) ?? []).map((pol) => ({
      name: pol.name,
      command: POLICY_COMMANDS[pol.cmd] ?? 'ALL',
      permissive: pol.permissive,
      roles: Array.isArray(pol.roles) ? pol.roles : String(pol.roles).replace(/^\{|\}$/g, '').split(',').filter(Boolean),
      using: pol.using_expr,
      withCheck: pol.check_expr,
    }))
    const hasTenantId = columns.some((col) => col.name === 'tenant_id')
    const isGlobal = globalTables.has(row.name)
    const open = policies.some((pol) => pol.permissive && (pol.roles.includes('PUBLIC') || pol.roles.includes(health.role ?? '')) && ![pol.using ?? pol.withCheck ?? '', pol.withCheck ?? pol.using ?? ''].every((text) => text.includes('app.tenant_id')))
    const tenantPolicy = !open && policies.some((pol) => (pol.using ?? '').includes('tenant_id') && (pol.using ?? '').includes('app.tenant_id'))
    const rlsOk = !hasTenantId || isGlobal || (row.row_security && row.forced && tenantPolicy)
    return {
      name: row.name,
      kind: row.kind === 'p' ? 'partitioned' : 'table',
      global: isGlobal,
      hasTenantId,
      columns,
      indexes,
      foreignKeys,
      rls: {
        enabled: row.row_security,
        forced: row.forced,
        tenantPolicy,
        ok: rlsOk,
        policies,
      },
    }
  })

  const unprotected = tables.filter((table) => !table.rls.ok).map((table) => table.name)
  return {
    schema,
    role: health.role ?? 'unknown',
    bypassesRls: Boolean(health.bypassesRls),
    serverVersion: health.serverVersion ?? 'unknown',
    summary: {
      tables: tables.length,
      tenantTables: tables.filter((table) => table.hasTenantId && !table.global).length,
      globalTables: tables.filter((table) => table.global).length,
      unprotected,
    },
    tables,
  }
}
