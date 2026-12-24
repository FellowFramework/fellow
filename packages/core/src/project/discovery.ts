import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Diagnostic } from '../diagnostics'
import type { EntityDefinition } from '../entity'
import type { EventDefinition } from '../event'
import type { ModuleManifest } from '../module'
import type { ModuleConfig } from '../module-config'
import type { NotificationDefinition } from '../notification'
import type { PageContract } from '../page'
import type { PolicyDefinition } from '../policy'
import type { JobDefinition } from '../queue'
import type { RouteContract } from '../route'
import type { ScheduleDefinition } from '../schedule'
import type { WorkflowDefinition } from '../workflow'
import { analyzeMigration, type MigrationAnalysis } from './sql-analysis'

export interface SourceFile {
  /** Path relative to the project root. */
  file: string
  code: string
  imports: string[]
}

export type PageRouteContract = PageContract & { method: 'GET'; kind: 'page' }

export interface DiscoveredRoute {
  file: string
  contract: RouteContract | PageRouteContract
}

export const isPage = (contract: DiscoveredRoute['contract']): contract is PageRouteContract =>
  (contract as { kind?: string }).kind === 'page'

export interface DiscoveredMigration {
  module: string
  /** File name without extension; unique within the module. */
  name: string
  file: string
  sql: string
  checksum: string
  analysis: MigrationAnalysis
}

export interface DiscoveredModule {
  id: string
  /** Module directory relative to the project root. */
  dir: string
  manifestFile: string
  manifest: ModuleManifest | null
  routes: DiscoveredRoute[]
  events: { file: string; definition: EventDefinition }[]
  entities: { file: string; definition: EntityDefinition }[]
  migrations: DiscoveredMigration[]
  services: { file: string; exports: string[] }[]
  policies: { file: string; definition: PolicyDefinition<unknown, string> }[]
  notifications: { file: string; definition: NotificationDefinition<never, never> }[]
  config: { file: string; definition: ModuleConfig<never> } | null
  /** Page components (`.vue` or `.tsx`), as component names (`<module>/<path>`). */
  components: string[]
  /** Page component file paths relative to project root, keyed by component name (`<module>/<path>`). */
  componentFiles: Record<string, string>
  listeners: string[]
  /** Background work declared by the module (`jobs/`, `workflows/`, `schedules/`). */
  jobs: { file: string; name: string; queue: string; definition: JobDefinition }[]
  workflows: { file: string; name: string; version: number; definition: WorkflowDefinition }[]
  schedules: { file: string; name: string; cron: string; job: string; definition: ScheduleDefinition }[]
  /** Real-time channels (`channels/`). */
  channels: { file: string; name: string; permission: string | null }[]
  /** Files imported at boot with the module recorded (listeners, jobs, workflows, schedules). */
  runtime: string[]
  factories: string[]
  tests: SourceFile[]
  sources: SourceFile[]
  hasPublicApi: boolean
}

export interface Project {
  root: string
  modules: DiscoveredModule[]
  /** Problems found while loading (broken manifests, files that fail to import). */
  diagnostics: Diagnostic[]
}

const transpiler = new Bun.Transpiler({ loader: 'ts' })

async function glob(root: string, pattern: string): Promise<string[]> {
  const files: string[] = []
  for await (const file of new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: true })) files.push(file)
  return files.sort()
}

export function findProjectRoot(from = process.cwd()): string {
  let dir = resolve(from)
  for (;;) {
    if (existsSync(join(dir, 'modules')) && existsSync(join(dir, 'package.json'))) return dir
    const parent = resolve(dir, '..')
    if (parent === dir) return resolve(from)
    dir = parent
  }
}

/**
 * Drops a file that did not load (or exported no contract) from Bun's module cache, so the next `loadProject` in the
 * same process reads it again: `fellow dev` analyses the project on every restart, and a file saved empty first and
 * filled in afterwards would otherwise stay broken until the process ends.
 */
function forget(file: string): void {
  delete require.cache[file]
}

/**
 * Loads a Fellow project from its source of truth: the files themselves.
 * Manifests, routes, events and entities are imported; migrations are analyzed statically.
 */
export async function loadProject(root = findProjectRoot()): Promise<Project> {
  root = resolve(root)
  const project: Project = { root, modules: [], diagnostics: [] }

  const load = async <T>(file: string, module: string, what: string, valid: (value: unknown) => boolean): Promise<T | null> => {
    try {
      const loaded = (await import(pathToFileURL(join(root, file)).href)).default
      if (!valid(loaded)) {
        forget(join(root, file))
        project.diagnostics.push({
          id: 'FW-LOAD-002',
          severity: 'error',
          rule: 'default-export-contract',
          module,
          file,
          line: 1,
          message: `File must default-export ${what}.`,
          suggestion: `Export the value returned by ${what} as the default export.`,
        })
        return null
      }
      return loaded as T
    } catch (cause) {
      forget(join(root, file))
      const error = cause as { message?: string; details?: unknown }
      project.diagnostics.push({
        id: 'FW-LOAD-001',
        severity: 'error',
        rule: 'file-must-load',
        module,
        file,
        line: 1,
        message: `Failed to load: ${error?.message ?? String(cause)}${error?.details ? ` ${JSON.stringify(error.details)}` : ''}`,
        suggestion: 'Fix the error above; the file is excluded from analysis until it loads.',
      })
      return null
    }
  }

  const manifests = await glob(root, 'modules/*/module.ts')
  const dirs = new Set((await glob(root, 'modules/*/**/*')).map((file) => file.split('/')[1]!))
  for (const id of [...dirs].sort()) {
    const dir = `modules/${id}`
    const manifestFile = `${dir}/module.ts`
    const module: DiscoveredModule = {
      id,
      dir,
      manifestFile,
      manifest: null,
      routes: [],
      events: [],
      entities: [],
      migrations: [],
      services: [],
      policies: [],
      notifications: [],
      config: null,
      components: [],
      componentFiles: {},
      listeners: [],
      jobs: [],
      workflows: [],
      schedules: [],
      channels: [],
      runtime: [],
      factories: [],
      tests: [],
      sources: [],
      hasPublicApi: existsSync(join(root, dir, 'public.ts')),
    }
    project.modules.push(module)

    if (!manifests.includes(manifestFile)) {
      project.diagnostics.push({
        id: 'FW-MOD-001',
        severity: 'error',
        rule: 'module-manifest-required',
        module: id,
        file: manifestFile,
        message: `Module "${id}" has no manifest.`,
        suggestion: `Run \`fellow make:module ${id}\` or create ${manifestFile} exporting defineModule({...}).`,
      })
    } else {
      module.manifest = await load<ModuleManifest>(manifestFile, id, 'defineModule({...})', (v) => !!v && typeof (v as ModuleManifest).id === 'string')
    }

    for (const file of await glob(root, `${dir}/**/*.ts`)) {
      const code = await Bun.file(join(root, file)).text()
      let imports: string[] = []
      try {
        imports = transpiler.scanImports(code).map((entry) => entry.path)
      } catch {
        // Syntax errors surface through FW-LOAD-001 or the type checker.
      }
      const source = { file, code, imports }
      if (file.endsWith('.test.ts')) module.tests.push(source)
      else module.sources.push(source)
    }

    for (const file of await glob(root, `${dir}/routes/**/*.ts`)) {
      const route = await load<{ contract: DiscoveredRoute['contract'] }>(file, id, 'defineRoute({...}) or definePage({...})', (v) => typeof v === 'function' && !!(v as { contract?: unknown }).contract)
      if (route) module.routes.push({ file, contract: route.contract })
    }
    for (const file of await glob(root, `${dir}/events/**/*.ts`)) {
      const definition = await load<EventDefinition>(file, id, 'defineEvent({...})', (v) => !!v && typeof (v as EventDefinition).name === 'string')
      if (definition) module.events.push({ file, definition })
    }
    for (const file of await glob(root, `${dir}/entities/**/*.ts`)) {
      const definition = await load<EntityDefinition>(file, id, 'defineEntity({...})', (v) => !!v && typeof (v as EntityDefinition).table === 'string')
      if (definition) module.entities.push({ file, definition })
    }
    for (const file of await glob(root, `${dir}/services/**/*.ts`)) {
      if (file.endsWith('.test.ts')) continue
      const code = module.sources.find((source) => source.file === file)?.code ?? ''
      let exports: string[] = []
      try {
        exports = transpiler.scan(code).exports
      } catch {}
      module.services.push({ file, exports })
    }
    for (const file of await glob(root, `${dir}/policies/**/*.ts`)) {
      const definition = await load<PolicyDefinition<unknown, string>>(file, id, 'definePolicy({...})', (v) => !!v && typeof (v as PolicyDefinition<unknown, string>).abilities === 'object')
      if (definition) module.policies.push({ file, definition })
    }
    for (const file of await glob(root, `${dir}/notifications/**/*.ts`)) {
      const definition = await load<NotificationDefinition<never, never>>(file, id, 'defineNotification({...})', (v) => !!v && typeof (v as { channels?: unknown }).channels === 'object')
      if (definition) module.notifications.push({ file, definition })
    }
    if (existsSync(join(root, dir, 'config.ts'))) {
      const file = `${dir}/config.ts`
      const definition = await load<ModuleConfig<never>>(file, id, 'defineConfig({...})', (v) => typeof v === 'function' && typeof (v as ModuleConfig<never>).check === 'function')
      if (definition) module.config = { file, definition }
    }
    const vuePages = await glob(root, `${dir}/pages/**/*.vue`)
    const reactPages = await glob(root, `${dir}/pages/**/*.tsx`)
    const componentFiles: Record<string, string> = {}
    for (const file of [...vuePages, ...reactPages].sort()) {
      const name = `${id}/${file.slice(dir.length + 7).replace(/\.(vue|tsx)$/, '')}`
      componentFiles[name] = file
    }
    module.componentFiles = componentFiles
    module.components = Object.keys(componentFiles).sort()
    module.listeners = await glob(root, `${dir}/listeners/**/*.ts`)
    for (const file of await glob(root, `${dir}/jobs/**/*.ts`)) {
      const definition = await load<JobDefinition>(file, id, 'defineJob({...})', (v) => !!v && typeof (v as { handler?: unknown }).handler === 'function')
      if (definition) module.jobs.push({ file, name: definition.name, queue: definition.queue ?? 'default', definition })
    }
    for (const file of await glob(root, `${dir}/workflows/**/*.ts`)) {
      const definition = await load<WorkflowDefinition>(file, id, 'defineWorkflow({...})', (v) => !!v && typeof (v as { run?: unknown }).run === 'function')
      if (definition) module.workflows.push({ file, name: definition.name, version: definition.version, definition })
    }
    for (const file of await glob(root, `${dir}/schedules/**/*.ts`)) {
      const definition = await load<ScheduleDefinition>(file, id, 'defineSchedule({...})', (v) => !!v && typeof (v as { cron?: unknown }).cron === 'string')
      if (definition) module.schedules.push({ file, name: definition.name, cron: definition.cron, job: definition.job.name, definition })
    }
    for (const file of await glob(root, `${dir}/channels/**/*.ts`)) {
      const definition = await load<{ name: string; permission?: string }>(file, id, 'defineChannel({...})', (v) => !!v && typeof (v as { name?: unknown }).name === 'string' && !('handler' in (v as object)))
      if (definition) module.channels.push({ file, name: definition.name, permission: definition.permission ?? null })
    }
    module.runtime = [
      ...module.listeners,
      ...module.jobs.map((j) => j.file),
      ...module.workflows.map((w) => w.file),
      ...module.schedules.map((s) => s.file),
      ...module.channels.map((c) => c.file),
    ]
    module.factories = await glob(root, `${dir}/factories/**/*.ts`)
    for (const file of await glob(root, `${dir}/migrations/*.sql`)) {
      const sql = await Bun.file(join(root, file)).text()
      module.migrations.push({
        module: id,
        name: file.split('/').pop()!.replace(/\.sql$/, ''),
        file,
        sql,
        checksum: new Bun.CryptoHasher('sha256').update(sql).digest('hex'),
        analysis: analyzeMigration(sql),
      })
    }
  }
  return project
}

/** 1-based line of the first occurrence of `needle` in `code` (1 when absent). */
export function lineOf(code: string, needle: string): number {
  const index = code.indexOf(needle)
  return index < 0 ? 1 : code.slice(0, index).split('\n').length
}

export function relativeTo(root: string, file: string): string {
  return relative(root, file).split('\\').join('/')
}

/** Modules ordered so that dependencies come first. Cycles are returned separately. */
export function sortModules(modules: DiscoveredModule[]): { ordered: DiscoveredModule[]; cycles: string[][] } {
  const byId = new Map(modules.map((module) => [module.id, module]))
  const ordered: DiscoveredModule[] = []
  const cycles: string[][] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (module: DiscoveredModule, path: string[]) => {
    if (state.get(module.id) === 'done') return
    if (state.get(module.id) === 'visiting') {
      cycles.push([...path.slice(path.indexOf(module.id)), module.id])
      return
    }
    state.set(module.id, 'visiting')
    for (const dependency of Object.keys(module.manifest?.dependencies ?? {}).sort()) {
      const target = byId.get(dependency)
      if (target) visit(target, [...path, module.id])
    }
    state.set(module.id, 'done')
    ordered.push(module)
  }
  for (const module of modules) visit(module, [])
  return { ordered, cycles }
}
