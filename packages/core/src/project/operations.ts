import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Diagnostic } from '../diagnostics'
import { checkOperations, type Operations } from '../operations-definition'
import { lineOf, type Project } from './discovery'

export interface DeclaredOperations {
  /** What app.ts declares, valid or not. Null when it declares nothing, or could not be read. */
  operations: Operations | null
  problems: string[]
  /** Why app.ts could not be read. */
  error: string | null
}

/** `operations` of app.ts, without running its `boot`. */
export async function declaredOperations(root: string): Promise<DeclaredOperations> {
  const file = join(root, 'app.ts')
  if (!existsSync(file)) return { operations: null, problems: [], error: null }
  try {
    const operations = ((await import(pathToFileURL(file).href)) as { default?: { operations?: Operations } }).default?.operations
    return { operations: operations ?? null, problems: operations === undefined ? [] : checkOperations(operations), error: null }
  } catch (cause) {
    return { operations: null, problems: [], error: (cause as Error).message.split('\n')[0]! }
  }
}

export const OPERATIONS_RULES = ['FW-OPS-001', 'FW-OPS-002', 'FW-OPS-003']

/** FW-OPS-001: what the boot refuses. */
export function invalidOperations(problems: string[], line?: number): Diagnostic[] {
  return problems.map((problem) => ({
    id: 'FW-OPS-001',
    severity: 'error' as const,
    rule: 'operations-can-be-followed',
    file: 'app.ts',
    ...(line && { line }),
    message: `The application does not start with this declaration: ${problem}.`,
    suggestion: 'See `fellow docs operations`, "Operations in app.ts".',
  }))
}

/**
 * What `operations` asks for and the project does not have: a channel to send the alerts, and the credential of the
 * copies among the variables whoever installs the application is told to set.
 */
export async function operationsDiagnostics(project: Project): Promise<{ diagnostics: Diagnostic[]; notVerified: { rules: string[]; reason: string }[] }> {
  const file = join(project.root, 'app.ts')
  const code = existsSync(file) ? readFileSync(file, 'utf8') : ''
  // An app.ts that cannot say `operations` is not loaded: the check does not start to depend on it.
  if (!/\boperations\b/.test(code) && /\bdefineApp\s*\(\s*\{/.test(code)) return { diagnostics: [], notVerified: [] }
  const { operations, problems, error } = code ? await declaredOperations(project.root) : { operations: null, problems: [], error: null }
  if (error) return { diagnostics: [], notVerified: [{ rules: OPERATIONS_RULES, reason: `app.ts could not be loaded (${error})` }] }
  const line = lineOf(code, /\boperations\s*[:,}]/.exec(code)?.[0] ?? 'operations')
  const diagnostics = invalidOperations(problems, line)
  if (!operations || problems.length > 0) return { diagnostics, notVerified: [] }
  if (operations.alerts && !(await configuresNotifications(project, code))) {
    diagnostics.push({
      id: 'FW-OPS-002',
      severity: 'warning',
      rule: 'alerts-have-a-channel',
      file: 'app.ts',
      line,
      message: 'The application declares alerts, and nothing in it configures the channel they are sent by.',
      suggestion: 'Call `configureNotifications({ mail: smtpChannel({ url, from }) })` in `boot`. In production a channel that is not configured fails.',
    })
  }
  const example = join(project.root, '.env.example')
  if (operations.backup && !(existsSync(example) && readFileSync(example, 'utf8').includes('FELLOW_BACKUP_DATABASE_URL'))) {
    diagnostics.push({
      id: 'FW-OPS-003',
      severity: 'warning',
      rule: 'backups-have-a-credential',
      file: '.env.example',
      message: 'The application declares backups, and `.env.example` does not name FELLOW_BACKUP_DATABASE_URL: the application role is subject to row-level security and cannot copy the rows of every tenant.',
      suggestion: 'Add `FELLOW_BACKUP_DATABASE_URL=` to `.env.example`: a role with BYPASSRLS, set only where `fellow backup --due` runs.',
    })
  }
  return { diagnostics, notVerified: [] }
}

async function configuresNotifications(project: Project, app: string): Promise<boolean> {
  const calls = (code: string) => /\bconfigureNotifications\s*\(/.test(code)
  if (calls(app) || project.modules.some((module) => module.sources.some((source) => calls(source.code)))) return true
  // Outside app.ts and the modules, the call may be in any directory app.ts imports from.
  for (const pattern of ['*.ts', '{src,lib,config,server}/**/*.ts']) {
    for await (const path of new Bun.Glob(pattern).scan({ cwd: project.root })) {
      if (!path.includes('node_modules') && calls(await Bun.file(join(project.root, path)).text())) return true
    }
  }
  return false
}
