import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { buildIntelligence, loadProject } from '@fellowframework/core/project'

const SKIP = new Set(['node_modules', '.output', '.nitro', '.fellow', '.git', 'dist', 'storage', '.vite'])

export type FileHashes = Record<string, string>

export const hashContent = (content: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(content).digest('hex').slice(0, 16)

/** Content hashes of every source file in the project (generated and dependency folders excluded). */
export function hashFiles(root: string): FileHashes {
  const files: FileHashes = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      if (SKIP.has(entry) || entry === '.env' || entry.startsWith('.tmp-')) continue
      const path = join(dir, entry)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile() && stat.size < 2_000_000) files[relative(root, path).replaceAll('\\', '/')] = hashContent(readFileSync(path))
    }
  }
  if (existsSync(root)) walk(root)
  return files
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
      for (const entity of module.entities) contracts.entity![entity.name] = JSON.stringify({ table: entity.table, schema: entity.schema })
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

export interface ContractChange {
  kind: string
  id: string
  change: 'added' | 'removed' | 'changed'
}

export function diffContracts(before: Contracts | null, after: Contracts | null): ContractChange[] {
  if (!before || !after) return []
  const changes: ContractChange[] = []
  for (const kind of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[kind] ?? {}
    const b = after[kind] ?? {}
    for (const id of Object.keys(b).sort()) {
      if (!(id in a)) changes.push({ kind, id, change: 'added' })
      else if (a[id] !== b[id]) changes.push({ kind, id, change: 'changed' })
    }
    for (const id of Object.keys(a).sort()) if (!(id in b)) changes.push({ kind, id, change: 'removed' })
  }
  return changes
}

/** Module that owns a project file, or null for application-level files. */
export const moduleOfFile = (path: string): string | null => /^modules\/([^/]+)\//.exec(path)?.[1] ?? null
