import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeDb, getEnv, type Diagnostic } from '@fellowframework/core'
import { CLIENT_TYPES_FILE, generateClientTypes, migrationStatus, orderedMigrations, rewriteReference, type Project } from '@fellowframework/core/project'
import type { PlannedFile } from '../plan'
import type { CommandContext } from '../runtime'

const CONTRACT_EXPORTS = new Set(['z', 'defineEntity', 'defineEvent', 'FellowError', 'ErrorBody', 'EntityDefinition', 'EventDefinition', 'AsJson', 'FellowRoute', 'RouteTypes', 'FellowPage', 'PageObject'])

export interface FixOutcome {
  diagnostic: string
  file?: string
  status: 'fixed' | 'skipped'
  description: string
}

const rls = (table: string) => `
alter table ${table} enable row level security;
alter table ${table} force row level security;
create policy tenant_isolation on ${table}
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`

/** Migrations that a fix writes, in the order they run, and how each one begins. */
const NEW = {
  key_with_tenant: '-- What the references of a tenant point to: the tenant and the id, together.\n-- Each one builds an index, and nobody writes to the table meanwhile: on a large one, migrate at a quiet hour.',
  references_in_tenant: '-- A reference carries the tenant: PostgreSQL looks up a foreign key without row-level security.\n-- `no force` until the end of this migration, so that the rows already there are checked: with it, PostgreSQL sees none of\n-- them and calls the constraint valid. A row that points to another tenant stops the migration, and the error says which.\n-- Nobody uses these tables meanwhile: on large ones, migrate at a quiet hour.',
  views_in_tenant: '-- These views read with the rights of whoever asks, so row-level security holds in them.',
  foreign_key_indexes: '-- Covering indexes for foreign keys (FW-SQL-011): avoids sequential scans on parent delete/update.\n-- Each index briefly blocks writes while building: on large tables, migrate at a quiet hour.',
}

/** Migrations that have not been applied (when the database can tell). Applied migrations are never edited. */
export async function pendingMigrations(project: Project): Promise<Set<string> | null> {
  try {
    if (!getEnv().DATABASE_URL) return null
    return new Set((await migrationStatus(project, { readOnly: true })).filter((state) => state.status === 'pending').map((state) => state.file))
  } catch {
    return null
  } finally {
    await closeDb()
  }
}

/**
 * Assisted correction: turns diagnostics into file changes when the fix is mechanical and safe.
 * Fixes that need judgement (naming, missing tests, authorization decisions) are reported as skipped.
 */
export async function planFixes(context: CommandContext, project: Project, diagnostics: Diagnostic[]): Promise<{ files: PlannedFile[]; outcomes: FixOutcome[] }> {
  const files = new Map<string, PlannedFile>()
  const outcomes: FixOutcome[] = []
  const current = (path: string) => files.get(path)?.content ?? readFileSync(join(context.root, path), 'utf8')
  const write = (path: string, content: string) => files.set(path, { path, content, intent: 'update' })
  let pending: Set<string> | null | undefined

  /** New migrations, by module: what each one of `NEW` does. */
  const added = new Map<string, Map<keyof typeof NEW, Set<string>>>()
  /** The tables whose rows the new references of a module are checked against. */
  const opened = new Map<string, Set<string>>()
  const migrate = (module: string, kind: keyof typeof NEW, statement: string) => {
    const kinds = added.get(module) ?? added.set(module, new Map()).get(module)!
    ;(kinds.get(kind) ?? kinds.set(kind, new Set()).get(kind)!).add(statement)
  }
  const ownerOf = (table: string) => project.modules.find((module) => module.migrations.some((migration) => migration.analysis.creates.includes(table)))?.id

  for (const diagnostic of diagnostics) {
    const skip = (description: string) => outcomes.push({ diagnostic: diagnostic.id, file: diagnostic.file, status: 'skipped', description })
    const fixed = (description: string) => outcomes.push({ diagnostic: diagnostic.id, file: diagnostic.file, status: 'fixed', description })
    switch (diagnostic.id) {
      case 'FW-GEN-003': {
        files.set(CLIENT_TYPES_FILE, { path: CLIENT_TYPES_FILE, content: generateClientTypes(project), intent: 'update' })
        fixed('Regenerate the client types from the contracts.')
        break
      }
      case 'FW-ROUTE-008': {
        const permission = diagnostic.data?.permission as string | undefined
        if (!permission || !diagnostic.module) {
          skip('Permission name unknown.')
          break
        }
        const manifest = `modules/${diagnostic.module}/module.ts`
        const updated = addPermissionTo(current(manifest), permission)
        if (updated) {
          write(manifest, updated)
          fixed(`Declare "${permission}" in ${manifest}. Review the description.`)
        } else skip(`Could not edit the permissions of ${manifest} automatically.`)
        break
      }
      case 'FW-MIG-003': {
        const table = diagnostic.data?.table as string | undefined
        if (!table || !diagnostic.file) {
          skip('Table unknown.')
          break
        }
        pending ??= await pendingMigrations(project)
        if (!pending) {
          skip('Cannot tell whether the migration was applied (database unavailable). Applied migrations are never edited.')
          break
        }
        if (!pending.has(diagnostic.file)) {
          skip('The migration was already applied: add a new migration that enables row-level security instead.')
          break
        }
        write(diagnostic.file, `${current(diagnostic.file).trimEnd()}\n${rls(table)}`)
        fixed(`Enable and force row-level security on ${table} with a tenant isolation policy.`)
        break
      }
      case 'FW-SQL-008': {
        if (diagnostic.data?.written) {
          pending ??= await pendingMigrations(project)
          const { table, constraint } = diagnostic.data as { table: string; constraint: string }
          const now = orderedMigrations(project).map(({ file, sql }) => ({ file, sql: files.get(file)?.content ?? sql }))
          const edited = rewriteReference(now, { table, name: constraint }, (file) => !!pending?.has(file))
          for (const [file, sql] of edited ?? []) write(file, sql)
          if (edited) fixed(`Keep ${constraint} of ${table} inside the tenant, in the migration that did not run yet.`)
          else if (pending?.has(diagnostic.file!)) skip(`"${table}" may have rows, and PostgreSQL would check none of them: write it as \`fellow docs database\` shows.`)
          else skip('This migration already ran. Run `fellow migrate`, and then this command again: it writes new ones.')
          break
        }
        const { table, constraint, references, key, reference } = (diagnostic.data ?? {}) as Record<string, string | null | undefined>
        const [module, owner] = [ownerOf(table ?? ''), ownerOf(references ?? '')]
        if (!module || !owner || !reference) {
          skip('No migration of a module creates these tables.')
          break
        }
        if (key) migrate(owner, 'key_with_tenant', key)
        for (const name of new Set([table!, references!])) opened.set(module, (opened.get(module) ?? new Set()).add(name))
        migrate(module, 'references_in_tenant', reference)
        fixed(`Write the migrations that keep ${constraint} of ${table} inside the tenant.`)
        break
      }
      case 'FW-SQL-009': {
        const { view, tables } = (diagnostic.data ?? {}) as { view?: string; tables?: string[] }
        const module = diagnostic.module ?? ownerOf(tables?.[0] ?? '')
        if (!view || !module || !diagnostic.suggestion?.includes('security_invoker')) {
          skip('A materialized view has no policies: keep its result in a table with `tenant_id`.')
          break
        }
        migrate(module, 'views_in_tenant', `alter view ${view} set (security_invoker = true)`)
        fixed(`Write the migration that makes ${view} respect row-level security.`)
        break
      }
      case 'FW-SQL-011': {
        const { table, constraint, columns } = (diagnostic.data ?? {}) as { table?: string; constraint?: string; columns?: string[] }
        const module = diagnostic.module ?? ownerOf(table ?? '')
        if (!table || !module || !Array.isArray(columns) || columns.length === 0) {
          skip('No migration of a module creates this table.')
          break
        }
        const indexName = fkIndexName(table, columns)
        migrate(module, 'foreign_key_indexes', `create index if not exists ${indexName} on ${table} (${columns.join(', ')})`)
        fixed(`Write the migration that indexes ${constraint ?? table} (${columns.join(', ')}).`)
        break
      }
      case 'FW-ARCH-004': {
        if (!diagnostic.file || !existsSync(join(context.root, diagnostic.file))) {
          skip('File not found.')
          break
        }
        const code = current(diagnostic.file)
        const pattern = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+['"]@fellowframework\/core['"]/g
        let changed = code
        let unsafe = false
        for (const match of code.matchAll(pattern)) {
          const names = match[2]!.split(',').map((name) => name.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!).filter(Boolean)
          if (names.every((name) => CONTRACT_EXPORTS.has(name))) changed = changed.replace(match[0], match[0].replace('@fellowframework/core', '@fellowframework/core/contracts'))
          else unsafe = true
        }
        if (changed !== code && !unsafe) {
          write(diagnostic.file, changed)
          fixed("Import from '@fellowframework/core/contracts' (browser-safe).")
        } else skip('The component uses server-only APIs; call the server through `api` from src/fellow.gen.ts instead.')
        break
      }
      case 'FW-MOD-008':
        skip('Write the module description yourself: it documents intent.')
        break
      case 'FW-TEST-001':
        skip('Write a real test for the route (`fellow make:test`); generated placeholders would only hide the gap.')
        break
      default:
        if (diagnostic.severity === 'error') skip('No safe automatic fix. Follow the suggestion.')
    }
  }
  for (const [module, kinds] of added) {
    let number = Math.max(0, ...project.modules.find(({ id }) => id === module)!.migrations.map((migration) => Number(migration.name.slice(0, 4))))
    for (const [kind, heading] of Object.entries(NEW) as [keyof typeof NEW, string][]) {
      const written = kinds.get(kind)
      if (!written) continue
      const tables = kind === 'references_in_tenant' ? [...opened.get(module)!] : []
      const statements = [...tables.map((table) => `alter table ${table} no force row level security`), ...written, ...tables.map((table) => `alter table ${table} force row level security`)]
      const path = `modules/${module}/migrations/${String(++number).padStart(4, '0')}_${kind}.sql`
      files.set(path, { path, content: `${heading}\n\n${statements.map((statement) => `${statement};\n`).join('')}` })
    }
  }
  return { files: [...files.values()], outcomes }
}

function fkIndexName(table: string, columns: string[]): string {
  const name = `${table}_${columns.join('_')}_idx`
  if (name.length <= 63) return name
  const hash = new Bun.CryptoHasher('sha256').update(name).digest('hex').slice(0, 8)
  return `${name.slice(0, 50)}_${hash}_idx`
}

function addPermissionTo(content: string, permission: string): string | null {
  if (content.includes(`'${permission}'`)) return content
  const entry = `    '${permission}': '${permission.split('.').slice(1).join(' ')}',`
  if (/permissions:\s*\{\s*\}/.test(content)) return content.replace(/permissions:\s*\{\s*\}/, `permissions: {\n${entry}\n  }`)
  if (/permissions:\s*\{[ \t]*\n/.test(content)) return content.replace(/permissions:\s*\{[ \t]*\n/, (match) => `${match}${entry}\n`)
  return null
}
