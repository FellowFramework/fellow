import { closeSync, openSync, readSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { buildIntelligence, loadProject } from '@fellowframework/core/project'

const SKIP = new Set(['node_modules', '.output', '.nitro', '.fellow', '.git', 'dist', 'storage', '.vite'])

export type FileHashes = Record<string, string>

export const hashContent = (content: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(content).digest('hex').slice(0, 16)

/** `hashContent` of a file, read in pieces: a copy of a database may not fit in memory. */
export function hashFile(path: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  const piece = Buffer.allocUnsafe(4 * 1024 * 1024)
  const file = openSync(path, 'r')
  try {
    for (let read = readSync(file, piece); read > 0; read = readSync(file, piece)) hasher.update(piece.subarray(0, read))
  } finally {
    closeSync(file)
  }
  return hasher.digest('hex').slice(0, 16)
}

/**
 * Content hashes of every source file in the project: dependency and generated folders are skipped, and inside a git
 * repository so is everything `.gitignore` excludes (build output such as `public/_fellow/`, local files).
 */
export function hashFiles(root: string): FileHashes {
  const files: FileHashes = {}
  if (!existsSync(root)) return files
  const kept = notIgnored(root)
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      if (SKIP.has(entry) || entry === '.env' || entry.startsWith('.tmp-')) continue
      const path = join(dir, entry)
      const rel = relative(root, path).replaceAll('\\', '/')
      if (rel === 'public/_fellow') continue
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile() && stat.size < 2_000_000 && (!kept || kept.has(rel))) files[rel] = hashContent(readFileSync(path))
    }
  }
  walk(root)
  return files
}

/** Files git tracks or would track (untracked but not ignored), relative to `root`; null outside a repository or without git. */
function notIgnored(root: string): Set<string> | null {
  try {
    // A project inside a repository that ignores the project's own folder: nothing would be left to compare.
    if (Bun.spawnSync(['git', 'check-ignore', '-q', '.'], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode === 0) return null
    const result = Bun.spawnSync(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
    if (result.exitCode !== 0) return null
    return new Set(result.stdout.toString().split('\0').filter(Boolean))
  } catch {
    return null
  }
}

/**
 * Drops from a stored snapshot what `hashFiles` now leaves out (build output, files `.gitignore` excludes), so a
 * baseline taken by an older CLI does not report them as deleted.
 */
export function withoutIgnored(root: string, files: FileHashes): FileHashes {
  const paths = Object.keys(files).filter((path) => path !== 'public/_fellow' && !path.startsWith('public/_fellow/'))
  let ignored = new Set<string>()
  try {
    if (paths.length > 0 && Bun.spawnSync(['git', 'check-ignore', '-q', '.'], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode !== 0) {
      const result = Bun.spawnSync(['git', 'check-ignore', '--stdin', '-z'], { cwd: root, stdin: new TextEncoder().encode(paths.join('\0')), stdout: 'pipe', stderr: 'ignore' })
      // 0: some paths are ignored, 1: none; anything else (no repository, no git) keeps every path.
      if (result.exitCode === 0) ignored = new Set(result.stdout.toString().split('\0').filter(Boolean))
    }
  } catch {
    // git is not installed: keep every path
  }
  return Object.fromEntries(paths.filter((path) => !ignored.has(path)).map((path) => [path, files[path]!]))
}

export interface FileChanges {
  created: string[]
  modified: string[]
  deleted: string[]
}

export function diffFiles(before: FileHashes, after: FileHashes): FileChanges {
  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  for (const [path, hash] of Object.entries(after)) {
    if (!(path in before)) created.push(path)
    else if (before[path] !== hash) modified.push(path)
  }
  for (const path of Object.keys(before)) if (!(path in after)) deleted.push(path)
  return { created, modified, deleted }
}

/** Contract surface of the application: what other code, clients and modules depend on. */
export type Contracts = Record<string, Record<string, string>>

export async function contractsOf(root: string): Promise<Contracts | null> {
  try {
    const project = await loadProject(root)
    const intel = buildIntelligence(project)
    const contracts: Contracts = { route: {}, page: {}, access: {}, entity: {}, event: {}, permission: {}, role: {}, policy: {}, notification: {}, module: {} }
    for (const module of intel.modules) {
      contracts.module![module.id] = JSON.stringify({ version: module.version, dependencies: module.dependencies, publicApi: module.publicApi })
      for (const route of module.routes) {
        const { file, line, tests, summary, ...contract } = route
        contracts.route![route.id] = JSON.stringify(contract)
        contracts.access![route.id] = JSON.stringify({ access: route.access, tenant: route.tenant })
      }
      for (const page of module.pages) {
        const { file, tests, ...contract } = page
        contracts.page![page.id] = JSON.stringify(contract)
        contracts.access![page.id] = JSON.stringify({ access: page.access, tenant: page.tenant })
      }
      for (const entity of module.entities) contracts.entity![entity.name] = JSON.stringify({ table: entity.table, schema: entity.schema, search: entity.search })
      for (const event of module.events) contracts.event![`${event.name}@${event.version}`] = JSON.stringify(event.payload)
      for (const [permission, description] of Object.entries(module.permissions)) contracts.permission![permission] = JSON.stringify(description)
      for (const [role, definition] of Object.entries(module.roles)) contracts.role![role] = JSON.stringify(definition)
      for (const policy of module.policies) contracts.policy![policy.name] = JSON.stringify(policy.abilities)
      for (const notification of module.notifications) contracts.notification![notification.name] = JSON.stringify(notification.channels)
    }
    return contracts
  } catch {
    return null
  }
}

/**
 * The baseline form of a contract surface: one 16-hex digest per element instead of its JSON (a task baseline went
 * from ~100 KB to a few KB per contract kind). Change detection only compares values, so nothing is lost.
 */
export function compactContracts(contracts: Contracts | null): Contracts | null {
  if (!contracts) return null
  return Object.fromEntries(Object.entries(contracts).map(([kind, entries]) => [kind, Object.fromEntries(Object.entries(entries).map(([id, value]) => [id, digestOf(value)]))]))
}

/** A contract value as a digest: baselines written before 1.0.0-alpha.30 stored the JSON itself. */
const digestOf = (value: string) => (/^[0-9a-f]{16}$/.test(value) ? value : hashContent(value))

export interface ContractChange {
  kind: string
  id: string
  change: 'added' | 'removed' | 'changed'
}

/** Elements added, removed or changed between two surfaces; either side may be compact (`compactContracts`). */
export function diffContracts(before: Contracts | null, after: Contracts | null): ContractChange[] {
  if (!before || !after) return []
  const changes: ContractChange[] = []
  for (const kind of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[kind] ?? {}
    const b = after[kind] ?? {}
    for (const id of Object.keys(b).sort()) {
      if (!(id in a)) changes.push({ kind, id, change: 'added' })
      else if (digestOf(a[id]!) !== digestOf(b[id]!)) changes.push({ kind, id, change: 'changed' })
    }
    for (const id of Object.keys(a).sort()) if (!(id in b)) changes.push({ kind, id, change: 'removed' })
  }
  return changes
}

/** Module that owns a project file, or null for application-level files. */
export const moduleOfFile = (path: string): string | null => /^modules\/([^/]+)\//.exec(path)?.[1] ?? null
