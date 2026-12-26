import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeDb, getEnv, type Diagnostic } from '@fellowframework/core'
import { CLIENT_TYPES_FILE, generateClientTypes, migrationStatus, type Project } from '@fellowframework/core/project'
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

/** Migrations that have not been applied (when the database can tell). Applied migrations are never edited. */
async function pendingMigrations(project: Project): Promise<Set<string> | null> {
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
  return { files: [...files.values()], outcomes }
}

function addPermissionTo(content: string, permission: string): string | null {
  if (content.includes(`'${permission}'`)) return content
  const entry = `    '${permission}': '${permission.split('.').slice(1).join(' ')}',`
  if (/permissions:\s*\{\s*\}/.test(content)) return content.replace(/permissions:\s*\{\s*\}/, `permissions: {\n${entry}\n  }`)
  if (/permissions:\s*\{[ \t]*\n/.test(content)) return content.replace(/permissions:\s*\{[ \t]*\n/, (match) => `${match}${entry}\n`)
  return null
}
