import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { analyzeMigration } from '@fellowframework/core/project'
import type { ContractChange, FileChanges } from './snapshot'
import { hashContent } from './snapshot'

/** Actions that need a human decision. */
export const APPROVAL_ACTIONS = {
  'migration.destructive': 'Destructive schema or data migration',
  'auth.change': 'Change to authentication, roles or permissions',
  'entitlement.change': 'Change to module entitlements',
  'module.publish': 'Publishing a module',
  'module.uninstall': 'Uninstalling a module (its data stays until exported and expired)',
  'deploy.production': 'Production deploy',
  'tenant.cross': 'Operation across tenants',
  'secrets': 'Rotation or exposure of secrets',
  'backup.restore': 'Restoring a backup over the current data',
} as const

export type ApprovalAction = keyof typeof APPROVAL_ACTIONS

export interface Approval {
  action: ApprovalAction
  /** What is approved: a migration file, a task id, a module id. */
  target: string
  /** Hash of the approved content. Changing the content invalidates the approval. */
  digest: string
  approvedBy: string
  approvedAt: string
  reason?: string
}

export interface RequiredApproval {
  action: ApprovalAction
  target: string
  digest: string
  why: string
  approved: boolean
  approvedBy?: string
}

const FILE = (root: string) => join(root, '.fellow', 'approvals.json')

export function readApprovals(root: string): Approval[] {
  const file = FILE(root)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Approval[]) : []
}

export function recordApproval(root: string, approval: Approval): void {
  const all = readApprovals(root).filter((entry) => !(entry.action === approval.action && entry.target === approval.target))
  all.push(approval)
  mkdirSync(dirname(FILE(root)), { recursive: true })
  writeFileSync(FILE(root), `${JSON.stringify(all, null, 2)}\n`)
}

export function findApproval(root: string, action: ApprovalAction, target: string, digest: string): Approval | undefined {
  return readApprovals(root).find((entry) => entry.action === action && entry.target === target && entry.digest === digest)
}

/** Digest that binds an approval to a named target that is not a file (a module id). */
export function targetDigest(action: string, target: string): string {
  return hashContent(`${action}:${target}`)
}

/** Digest that binds a `tenant.cross` approval to one tenant id. */
export function tenantDigest(tenantId: string): string {
  return hashContent(`tenant.cross:${tenantId}`)
}

/** Digest of a file in the project, used to bind approvals of migrations to their exact content. */
export function fileDigest(root: string, path: string): string | null {
  const file = join(root, path)
  return existsSync(file) ? hashContent(readFileSync(file)) : null
}

/**
 * Approvals a change needs, derived from what actually changed (not from what the agent says it did).
 * `target` for change-level approvals is the task id.
 */
export function requiredApprovals(root: string, task: string, files: FileChanges, contracts: ContractChange[]): RequiredApproval[] {
  const required: Omit<RequiredApproval, 'approved' | 'approvedBy'>[] = []
  for (const path of [...files.created, ...files.modified]) {
    if (!/^modules\/[^/]+\/migrations\/.+\.sql$/.test(path)) continue
    const sql = readFileSync(join(root, path), 'utf8')
    const destructive = analyzeMigration(sql).destructive
    if (destructive.length > 0) {
      required.push({ action: 'migration.destructive', target: path, digest: fileDigest(root, path)!, why: `Destructive statement at line ${destructive[0]!.line}: ${destructive[0]!.statement.slice(0, 80)}` })
    }
  }
  // Adding a route or permission is ordinary work; changing or removing existing access rules is not.
  const auth = contracts.filter((change) => change.kind === 'role' || ((change.kind === 'permission' || change.kind === 'access') && change.change !== 'added'))
  const authFiles = [...files.created, ...files.modified, ...files.deleted].filter((path) => /^modules\/accounts\//.test(path) || /(^|\/)(auth|session|policies?)[^/]*\.ts$/.test(path) || path === 'app.ts')
  const authRelevant = auth
  if (authRelevant.length > 0 || authFiles.length > 0) {
    const subject = JSON.stringify([authRelevant, authFiles.map((path) => [path, fileDigest(root, path)])])
    required.push({
      action: 'auth.change',
      target: task,
      digest: hashContent(subject),
      why: [...authRelevant.map((change) => `${change.kind} ${change.id} ${change.change}`), ...authFiles.map((path) => `${path} changed`)].slice(0, 6).join('; '),
    })
  }
  return required.map((entry) => {
    const approval = findApproval(root, entry.action, entry.target, entry.digest)
    return { ...entry, approved: !!approval, ...(approval && { approvedBy: approval.approvedBy }) }
  })
}

export async function approverName(root: string): Promise<string> {
  const child = Bun.spawn(['git', 'config', 'user.name'], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
  const name = (await new Response(child.stdout).text()).trim()
  return name || process.env.USER || 'unknown'
}
