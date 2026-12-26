import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { FellowError } from '@fellowframework/core'
import { analyzeMigration } from '@fellowframework/core/project'
import { withoutPassword } from '../database-address'
import { git } from '../git'
import type { ContractChange, Contracts, FileChanges, FileHashes } from './snapshot'
import { contractsOf, diffContracts, diffFiles, hashContent, hashFile, hashFiles, withoutIgnored } from './snapshot'

/** Actions that need a human decision. */
export const APPROVAL_ACTIONS = {
  'migration.destructive': 'Destructive schema or data migration',
  'auth.change': 'Change to authentication, roles or permissions',
  'entitlement.change': 'Change to module entitlements',
  'module.publish': 'Publishing a module',
  'module.uninstall': 'Uninstalling a module (its data stays until exported and expired)',
  'deploy.production': 'Production deploy',
  'tenant.cross': 'Operation across tenants',
  'secrets': 'Creation, rotation or exposure of secrets',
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
  /** Of a deploy: the commit, to say what came after it. */
  commit?: string
}

export interface RequiredApproval {
  action: ApprovalAction
  target: string
  digest: string
  why: string
  approved: boolean
  approvedBy?: string
}

export interface PendingApproval {
  action: ApprovalAction
  target: string
  digest: string
  why: string
  /** Task id whose changes require this approval, when it is one. */
  task?: string
  /** Explicit command a human can run for this approval. */
  command: string
}

export const APPROVALS_FILE = '.fellow/approvals.json'
const FILE = (root: string) => join(root, APPROVALS_FILE)
/** Two branches that approve something end on the same line of the file. */
const KEEP_BOTH = 'If git left the marks of a merge in it, keep the entries of both sides: an approval of something that is no longer there counts for nothing.'

export function readApprovals(root: string): Approval[] {
  const file = FILE(root)
  if (!existsSync(file)) return []
  let approvals: unknown
  let cause = 'it is not a list'
  try {
    approvals = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    cause = (error as Error).message
  }
  // Never an empty list: what people approved would be written over by the next one, or asked again.
  if (!Array.isArray(approvals)) throw new FellowError('approvals.unreadable', `${APPROVALS_FILE} cannot be read (${cause}). ${KEEP_BOTH}`)
  return approvals as Approval[]
}

const others = (root: string, { action, target }: { action: ApprovalAction; target: string }) => readApprovals(root).filter((entry) => !(entry.action === action && entry.target === target))
const write = (root: string, approvals: Approval[]) => writeFileSync(FILE(root), `${JSON.stringify(approvals, null, 2)}\n`)

export function recordApproval(root: string, approval: Approval): void {
  mkdirSync(dirname(FILE(root)), { recursive: true })
  write(root, [...others(root, approval), approval])
}

/** Takes back an approval that was for one time only. */
export function useUpApproval(root: string, action: ApprovalAction, target: string): void {
  write(root, others(root, { action, target }))
}

/** Why approvals cannot be recorded here, or null. It is asked before the person is: an image is often read-only. */
export function cannotRecord(root: string): string | null {
  const file = FILE(root)
  try {
    mkdirSync(dirname(file), { recursive: true })
    accessSync(existsSync(file) ? file : dirname(file), constants.W_OK)
    return null
  } catch (cause) {
    return (cause as Error).message
  }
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
  return existsSync(file) ? hashFile(file) : null
}

/** An approval to restore is for one copy over one database: the address whoever approves reads, whatever its password. */
export function restoreDigest(root: string, path: string, databaseUrl: string): string | null {
  const digest = fileDigest(root, path)
  return digest && hashContent(`${digest} over ${withoutPassword(databaseUrl)}`)
}

/** An approval of a command is for that command, on one database, one time. */
export function commandDigest(command: string, databaseUrl: string): string {
  return hashContent(`${command} on ${withoutPassword(databaseUrl)}`)
}

/** And what makes Nitro answer by itself, without the sign-in of Fellow. */
const AUTH_FILE_PATTERN = /^modules\/accounts\/|^(?:\.config\/)?(?:nitro\.\w+(?:\.\w+)?|\.nitrorc)$|(^|\/)policies\/|(^|\/)(auth|session|policies?)[^/]*\.ts$/
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)tests\/|[._](test|spec)\.[cm]?[jt]sx?$/
const ROUTE_FILE = /^modules\/[^/]+\/routes\/.+\.[cm]?[jt]sx?$/
const PUBLIC_BARREL = /^modules\/[^/]+\/public\.[cm]?[jt]sx?$/

const AUTH_CODE_SIGNALS: readonly { label: string; pattern: RegExp; credential?: boolean }[] = [
  { label: 'signToken', pattern: /\bsignToken\b/, credential: true },
  { label: 'startSession', pattern: /\bstartSession\b/, credential: true },
  { label: 'createApiKey', pattern: /\bcreateApiKey\b/, credential: true },
  { label: 'rotateApiKey', pattern: /\brotateApiKey\b/, credential: true },
  { label: 'createOidcClient', pattern: /\bcreateOidcClient\b/ },
  { label: 'createEdgeAuth', pattern: /\bcreateEdgeAuth\b/ },
  { label: 'jwksBearer', pattern: /\bjwksBearer\b/ },
  { label: 'userinfoBearer', pattern: /\buserinfoBearer\b/ },
  { label: 'apiKeyBearer', pattern: /\bapiKeyBearer\b/ },
  { label: 'buildIdentity', pattern: /\bbuildIdentity\b/ },
  { label: 'definePolicy', pattern: /\bdefinePolicy\b/ },
  { label: "signature: 'external'", pattern: /\bsignature\s*:\s*['"]external['"]/ },
]

function isAppSource(path: string): boolean {
  return SOURCE_FILE.test(path) && !TEST_FILE.test(path) && path !== 'src/fellow.gen.ts'
}

/** Strips line and block comments so JSDoc or prose mentioning auth helpers never triggers a false positive. */
export function withoutComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/.*$/gm, (_, before: string) => before)
}

function scanAuthSignals(code: string, credentialOnly = false): string[] {
  const stripped = withoutComments(code)
  return AUTH_CODE_SIGNALS.filter((signal) => (!credentialOnly || signal.credential) && signal.pattern.test(stripped)).map((signal) => signal.label)
}

function resolveLocalFile(root: string, fromRel: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = normalize(join(dirname(fromRel), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?[jt]sx?$/, '')
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (existsSync(join(root, candidate))) return candidate
  }
  return null
}

interface LocalImport {
  specifier: string
  /** Named runtime bindings imported from `specifier`, or null for default/namespace/side-effect imports. */
  names: Set<string> | null
}

function extractLocalImports(code: string): LocalImport[] {
  const stripped = withoutComments(code)
  const imports: LocalImport[] = []
  const statement = /\bimport\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]/g
  for (const match of stripped.matchAll(statement)) {
    const [, typeOnly, clause, fromSpec, sideEffectSpec] = match
    if (typeOnly) continue
    const specifier = fromSpec ?? sideEffectSpec
    if (!specifier || !specifier.startsWith('.')) continue
    if (!clause) {
      imports.push({ specifier, names: null })
      continue
    }
    const trimmed = clause.trim()
    // Pure named import `{ a, b as c }` (no default or namespace binding).
    const namedOnly = /^\{([\s\S]*)\}$/.exec(trimmed)
    if (namedOnly) {
      const names = new Set<string>()
      for (const part of namedOnly[1]!.split(',')) {
        const entry = part.trim()
        if (!entry || /^type\s+/.test(entry)) continue
        const exported = entry.split(/\s+as\s+/)[0]!.trim()
        if (exported) names.add(exported)
      }
      if (names.size > 0) imports.push({ specifier, names })
    } else {
      imports.push({ specifier, names: null })
    }
  }
  return imports
}

/** Follows only the re-exports in a module's `public.ts` that expose one of `wanted` symbols. */
function resolvePublicReexports(root: string, publicPath: string, code: string, wanted: Set<string>): string[] {
  const stripped = withoutComments(code)
  const targets: string[] = []
  const reexport = /\bexport\s+(type\s+)?(?:\*\s+from|\{([\s\S]*?)\}\s+from)\s+['"]([^'"]+)['"]/g
  for (const match of stripped.matchAll(reexport)) {
    const [, typeOnly, list, specifier] = match
    if (typeOnly || !specifier?.startsWith('.')) continue
    let matches = list === undefined // `export * from ...`
    if (list !== undefined) {
      for (const part of list.split(',')) {
        const entry = part.trim()
        if (!entry || /^type\s+/.test(entry)) continue
        const pieces = entry.split(/\s+as\s+/)
        const exported = (pieces[1] ?? pieces[0])!.trim()
        if (wanted.has(exported)) {
          matches = true
          break
        }
      }
    }
    if (!matches) continue
    const resolved = resolveLocalFile(root, publicPath, specifier)
    if (resolved) targets.push(resolved)
  }
  return targets
}

/**
 * Traces local imports from a created/modified route to detect calls to services that issue credentials
 * (`signToken` / `startSession`), even when that service already existed before the task started.
 */
function findReachedCredentialServices(root: string, routePath: string, routeCode: string): { file: string; signals: string[] }[] {
  const findings: { file: string; signals: string[] }[] = []
  const visited = new Set<string>([routePath])
  const visitedPublic = new Set<string>()
  const queue: { path: string; code: string }[] = [{ path: routePath, code: routeCode }]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const entry of extractLocalImports(current.code)) {
      const target = resolveLocalFile(root, current.path, entry.specifier)
      if (!target || !isAppSource(target) || visited.has(target)) continue
      const targetCode = readFileSync(join(root, target), 'utf8')
      if (PUBLIC_BARREL.test(target) && entry.names !== null) {
        const unseen = new Set([...entry.names].filter((name) => !visitedPublic.has(`${target}:${name}`)))
        if (unseen.size === 0) continue
        for (const name of unseen) visitedPublic.add(`${target}:${name}`)
        const direct = scanAuthSignals(targetCode, true)
        if (direct.length > 0 && !findings.some((hit) => hit.file === target)) findings.push({ file: target, signals: direct })
        for (const reexported of resolvePublicReexports(root, target, targetCode, unseen)) {
          if (!isAppSource(reexported) || visited.has(reexported)) continue
          visited.add(reexported)
          const reexportedCode = readFileSync(join(root, reexported), 'utf8')
          const signals = scanAuthSignals(reexportedCode, true)
          if (signals.length > 0) findings.push({ file: reexported, signals })
          queue.push({ path: reexported, code: reexportedCode })
        }
        continue
      }
      visited.add(target)
      const signals = scanAuthSignals(targetCode, true)
      if (signals.length > 0) findings.push({ file: target, signals })
      queue.push({ path: target, code: targetCode })
    }
  }
  return findings
}

const NON_AUTH_APP_KEYS = new Set(['ssr', 'errorPage', 'notFoundPage'])

/** `defineApp({ ... })` of an app.ts without comments: the text of each option, and the code around the call. */
export function splitDefineApp(stripped: string): { before: string; options: { key: string | null; text: string }[]; after: string } | null {
  const match = /\bexport\s+default\s+defineApp\s*\(\s*\{/.exec(stripped)
  if (!match) return null
  const start = match.index + match[0].length
  const options: { key: string | null; text: string }[] = []
  let depth = 0
  let from = start
  let quote: string | null = null
  const push = (to: number) => {
    const text = stripped.slice(from, to).trim()
    if (!text) return
    const name = /^(?:async\s+)?(?:['"]([\w$-]+)['"]|([A-Za-z_$][\w$]*))\s*(?::|\(|,|$)/.exec(text)
    options.push({ key: name ? (name[1] ?? name[2])! : null, text: text.replace(/\s+/g, ' ') })
  }
  for (let i = start; i < stripped.length; i++) {
    const ch = stripped[i]!
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' && depth === 0) {
      push(i)
      return { before: stripped.slice(0, match.index).trim(), options, after: stripped.slice(i + 1).trim() }
    } else if (ch === '}' || ch === ']' || ch === ')') depth--
    else if (ch === ',' && depth === 0) {
      push(i)
      from = i + 1
    }
  }
  return null
}

/**
 * Hashes each top-level property of `export default defineApp({ ... })` in `app.ts`.
 * Returns `null` (fail closed) when `app.ts` is missing, contains extra code, spread properties,
 * computed keys or anything that cannot be split cleanly into static keys.
 */
export function hashDefineAppKeys(root: string): Record<string, string> | null {
  const file = join(root, 'app.ts')
  if (!existsSync(file)) return null
  const split = splitDefineApp(withoutComments(readFileSync(file, 'utf8')).trim())
  if (!split || !/^\)\s*;?$/.test(split.after)) return null
  // Only allow import declarations before `export default defineApp({ ... })`.
  if (split.before.replace(/\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"][^'"]+['"]\s*;?/g, '').trim().length > 0) return null
  const keys: Record<string, string> = {}
  for (const { key, text } of split.options) {
    if (key === null) return null
    keys[key] = hashContent(text)
  }
  return keys
}

type Requirement = Omit<RequiredApproval, 'approved' | 'approvedBy'>

export interface RequiredApprovalOptions {
  /** Per-key hashes of `defineApp({...})` recorded at task baseline (optional; missing fails closed). */
  baselineAppKeys?: Record<string, string> | null
  /** What the lock on access requires (`accessRequired`), when the application has it: the files of the task are not read for it. */
  access?: Requirement[]
}

/**
 * Approvals a change needs, derived from what actually changed (not from what the agent says it did).
 * `target` for change-level approvals is the task id.
 */
export function requiredApprovals(
  root: string,
  task: string,
  files: FileChanges,
  contracts: ContractChange[],
  options: RequiredApprovalOptions = {},
): RequiredApproval[] {
  const required: Requirement[] = []
  for (const path of [...files.created, ...files.modified]) {
    if (!/^modules\/[^/]+\/migrations\/.+\.sql$/.test(path)) continue
    const sql = readFileSync(join(root, path), 'utf8')
    const destructive = analyzeMigration(sql).destructive
    if (destructive.length > 0) {
      required.push({ action: 'migration.destructive', target: path, digest: fileDigest(root, path)!, why: `${destructive[0]!.isolation ? 'Takes isolation off' : 'Destructive statement'} at line ${destructive[0]!.line}: ${destructive[0]!.statement.slice(0, 80)}` })
    }
  }
  required.push(...(options.access ?? authChanges(root, task, files, contracts, options.baselineAppKeys)))
  return required.map((entry) => {
    const approval = findApproval(root, entry.action, entry.target, entry.digest)
    return { ...entry, approved: !!approval, ...(approval && { approvedBy: approval.approvedBy }) }
  })
}

/** `auth.change` of a task in an application without the lock on access: by the files it touched and what they use. */
function authChanges(root: string, task: string, files: FileChanges, contracts: ContractChange[], baselineAppKeys: RequiredApprovalOptions['baselineAppKeys']): Requirement[] {
  // Adding an ordinary route or permission needs no approval; changing existing access rules, roles, policies,
  // authentication files or introducing credential issuance / external-signature bypasses does.
  const auth = contracts.filter(
    (change) => change.kind === 'role' || change.kind === 'policy' || ((change.kind === 'permission' || change.kind === 'access') && change.change !== 'added'),
  )
  let appChangedKeys: string[] | null = null
  const authFiles = [...files.created, ...files.modified, ...files.deleted].filter((path) => {
    if (path === 'app.ts') {
      if (files.modified.includes('app.ts') && baselineAppKeys) {
        const currentKeys = hashDefineAppKeys(root)
        if (currentKeys) {
          const allKeys = new Set([...Object.keys(baselineAppKeys), ...Object.keys(currentKeys)])
          const changed = [...allKeys].filter((key) => baselineAppKeys[key] !== currentKeys[key]).sort()
          if (changed.length > 0 && changed.every((key) => NON_AUTH_APP_KEYS.has(key))) return false
          if (changed.length > 0) appChangedKeys = changed
        }
      }
      return true
    }
    return AUTH_FILE_PATTERN.test(path)
  })
  const codeFindings = new Map<string, string>()
  const extraDigestPaths = new Set<string>()
  for (const path of [...files.created, ...files.modified]) {
    if (!isAppSource(path)) continue
    const abs = join(root, path)
    if (!existsSync(abs)) continue
    const code = readFileSync(abs, 'utf8')
    const direct = scanAuthSignals(code)
    const reasons: string[] = []
    if (direct.length > 0) reasons.push(`${path} uses ${direct.join(', ')}`)
    if (ROUTE_FILE.test(path)) {
      for (const hit of findReachedCredentialServices(root, path, code)) {
        extraDigestPaths.add(hit.file)
        reasons.push(`${path} calls credential-issuing service ${hit.file} (${hit.signals.join(', ')})`)
      }
    }
    if (reasons.length > 0) codeFindings.set(path, reasons.join('; '))
  }
  const authRelevant = auth
  const subjectPaths = [...authFiles]
  const seenPaths = new Set(subjectPaths)
  for (const path of [...codeFindings.keys(), ...extraDigestPaths].sort()) {
    if (!seenPaths.has(path)) {
      seenPaths.add(path)
      subjectPaths.push(path)
    }
  }
  if (authRelevant.length === 0 && subjectPaths.length === 0) return []
  const subject = JSON.stringify([authRelevant, subjectPaths.map((path) => [path, fileDigest(root, path)])])
  const fileReasons = [
    ...codeFindings.values(),
    ...authFiles
      .filter((path) => !codeFindings.has(path))
      .map((path) => (path === 'app.ts' && appChangedKeys ? `app.ts changed (${appChangedKeys.join(', ')})` : `${path} changed`)),
  ]
  // Every change is listed: whoever approves reads this, and a role left out is a role approved unseen.
  const why = [...authRelevant.map((change) => `${change.kind} ${change.id} ${change.change}`), ...fileReasons].join('; ')
  return [{ action: 'auth.change', target: task, digest: hashContent(subject), why }]
}

export function approverName(root: string): string {
  return git(root, ['config', 'user.name'])?.stdout.trim() || process.env.USER || 'unknown'
}

interface LiveProjectSnapshot {
  files: FileHashes
  contracts: Contracts | null
}

function readTaskBaseline(root: string, taskId: string): { files: FileHashes; contracts: Contracts | null; appKeys?: Record<string, string> | null } | null {
  const file = join(root, '.fellow', 'tasks', taskId, 'baseline.json')
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { files?: FileHashes; contracts?: Contracts | null; appKeys?: Record<string, string> | null }
    return { files: parsed.files ?? {}, contracts: parsed.contracts ?? null, ...(parsed.appKeys !== undefined && { appKeys: parsed.appKeys }) }
  } catch {
    return null
  }
}

function readTaskEvidence(root: string, taskId: string): { status?: string; approvals?: RequiredApproval[] } | null {
  const file = join(root, '.fellow', 'tasks', taskId, 'evidence.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as { status?: string; approvals?: RequiredApproval[] }
  } catch {
    return null
  }
}

/**
 * Pending approvals required by a single task against its frozen evidence snapshot (when awaiting approval) or baseline.
 * `access`: what the lock on access waits for now (`pendingAccess`), null when nothing, undefined without the lock.
 */
export async function taskPendingApprovals(root: string, taskId: string, { access, snapshot }: { access?: PendingApproval | null; snapshot?: LiveProjectSnapshot } = {}): Promise<PendingApproval[]> {
  const evidence = readTaskEvidence(root, taskId)
  if (evidence?.status === 'awaiting-approval' && Array.isArray(evidence.approvals)) {
    const frozen = access === undefined ? evidence.approvals : evidence.approvals.filter((entry) => entry.action !== 'auth.change')
    return frozen
      .filter((entry) => !findApproval(root, entry.action, entry.target, entry.digest))
      .map(({ action, target, digest, why }): PendingApproval => ({
        action,
        target,
        digest,
        why,
        task: taskId,
        command: `fellow approve ${action} ${target}`,
      }))
      .concat(access ?? [])
  }
  const baseline = readTaskBaseline(root, taskId)
  if (!baseline) return []
  const currentFiles = snapshot?.files ?? hashFiles(root)
  const currentContracts = snapshot ? snapshot.contracts : await contractsOf(root)
  return requiredApprovals(
    root,
    taskId,
    diffFiles(withoutIgnored(root, baseline.files), currentFiles),
    diffContracts(baseline.contracts, currentContracts),
    { baselineAppKeys: baseline.appKeys, ...(access !== undefined && { access: [] }) },
  )
    .filter((entry) => !entry.approved)
    .map(({ action, target, digest, why }): PendingApproval => ({
      action,
      target,
      digest,
      why,
      task: taskId,
      command: `fellow approve ${action} ${target}`,
    }))
    .concat(access ?? [])
}

/**
 * Pending approvals across active tasks (tasks whose latest Evidence Report is not `complete`).
 * Completed historical tasks are skipped so later edits to auth or migration files do not reopen them.
 * Tasks already in `awaiting-approval` keep their frozen evidence approvals until `task:evidence` is rerun.
 */
export async function findPendingApprovals(root: string, access?: PendingApproval | null): Promise<PendingApproval[]> {
  const dir = join(root, '.fellow', 'tasks')
  const first = access ? [access] : []
  if (!existsSync(dir)) return first
  const active = readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, 'plan.json')) && existsSync(join(dir, name, 'baseline.json')))
    .sort()
    .filter((id) => readTaskEvidence(root, id)?.status !== 'complete')
  if (active.length === 0) return first
  const snapshot: LiveProjectSnapshot = { files: hashFiles(root), contracts: await contractsOf(root) }
  const seen = new Set(first.map(({ action, target }) => `${action}:${target}`))
  const pending = [...first]
  for (const id of active) {
    for (const item of await taskPendingApprovals(root, id, { access, snapshot })) {
      const key = `${item.action}:${item.target}`
      if (seen.has(key)) continue
      seen.add(key)
      pending.push(item)
    }
  }
  return pending
}
