import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Diagnostic } from '../diagnostics'
import type { EntityDefinition } from '../entity'
import { FellowError } from '../errors'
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
import { analyzeMigration, migrationChecksum, type MigrationAnalysis } from './sql-analysis'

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

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

const isSchema = (value: unknown): boolean => (typeof value === 'object' || typeof value === 'function') && value !== null && '~standard' in value

/**
 * What a contract still has to say before anything but the validator can read it. The server never answered such a route.
 * What it serves all the same (a path without `/`, a method in lower case, no `tenant`) is not refused here.
 */
export function missingIn(contract: DiscoveredRoute['contract']): string[] {
  const { id, path, method, component, access, output, props, input, handler } = contract as Partial<RouteContract & PageRouteContract>
  const page = isPage(contract)
  const said = {
    id: typeof id === 'string',
    path: typeof path === 'string',
    method: METHODS.has(String(method).toUpperCase()),
    component: !page || typeof component === 'string',
    access: access === 'public' || access === 'authenticated' || typeof access?.permission === 'string',
    // The parts the server reads. It never looked at any other one (`headers`), and a route that has it is answered.
    ...Object.fromEntries((['params', 'query', 'body'] as const).map((part) => [`input.${part}`, !input?.[part] || isSchema(input[part])])),
    output: page || isSchema(output),
    props: !page || isSchema(props),
    handler: typeof handler === 'function',
  }
  return Object.entries(said).flatMap(([part, there]) => (there ? [] : [part]))
}

export interface PackageJson {
  name?: string
  version?: string
  description?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  engines?: { bun?: string }
}

/** package.json as Bun reads it: comments, a comma at the end and a mark at the start of the file are fine. */
export function readPackageJson(root: string): PackageJson {
  const text = readFileSync(join(root, 'package.json'), 'utf8')
  let value: unknown
  try {
    value = Bun.JSONC.parse(text)
  } catch (cause) {
    // One that does not parse is an edit somebody has not finished, and not a failure of Fellow.
    throw new FellowError('project.invalid', `package.json could not be read: ${(cause as Error).message}.`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new FellowError('project.invalid', 'package.json is not an object.')
  return value
}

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
  /** Routes and pages whose contract is complete. */
  routes: DiscoveredRoute[]
  /** The ones somebody is still writing. The validator says what is missing, and nothing else reads them. */
  unfinished: (DiscoveredRoute & { missing: string[] })[]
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
  channels: { file: string; name: string; access: 'tenant' | 'public'; permission: string | null }[]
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
const hasName = (value: unknown): boolean => typeof (value as { name?: unknown } | null | undefined)?.name === 'string'

/** Whether a file exports something as its default, however it is written (CommonJS and `export =` too). `null`: its syntax is not finished. */
export function exportsDefault(code: string): boolean | null {
  try {
    return transpiler.scan(code).exports.includes('default') || /\b(?:module\.exports|exports\.default|export)\s*=/.test(code)
  } catch {
    return null
  }
}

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

let forget: (file: string) => void = () => {}

/**
 * How a file that did not load (or exported no contract) leaves Bun's module cache, so the next `loadProject` in the same
 * process reads it again. The CLI says it, and not this file, which the tests of an application import too: where a module
 * may leave the cache, `bun test --aot` compiles another program than the one that ships.
 */
export function setForget(drop: (file: string) => void): void {
  forget = drop
}

export interface LoadOptions {
  /** Called with each file before it runs. */
  onFile?: (file: string) => void
}

/**
 * Loads a Fellow project from its source of truth: the files themselves.
 * Manifests, routes, events and entities are imported; migrations are analyzed statically.
 */
export async function loadProject(root = findProjectRoot(), { onFile }: LoadOptions = {}): Promise<Project> {
  root = resolve(root)
  const project: Project = { root, modules: [], diagnostics: [] }

  const load = async <T>(file: string, module: string, what: string, valid: (value: unknown) => boolean): Promise<T | null> => {
    try {
      onFile?.(file)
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
      unfinished: [],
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
      module.manifest = await load<ModuleManifest>(manifestFile, id, 'defineModule({...})', (v) => typeof (v as ModuleManifest | null)?.id === 'string' && [(v as ModuleManifest).dependencies, (v as ModuleManifest).permissions, (v as ModuleManifest).roles].every((part) => typeof part === 'object' && part !== null))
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
      if (!route) continue
      const missing = missingIn(route.contract)
      if (missing.length > 0) module.unfinished.push({ file, contract: route.contract, missing })
      else module.routes.push({ file, contract: route.contract })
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
      const definition = await load<PolicyDefinition<unknown, string>>(file, id, 'definePolicy({...})', (v) => !!v && typeof (v as PolicyDefinition<unknown, string>).abilities === 'object' && (v as PolicyDefinition<unknown, string>).abilities !== null)
      if (definition) module.policies.push({ file, definition })
    }
    for (const file of await glob(root, `${dir}/notifications/**/*.ts`)) {
      const definition = await load<NotificationDefinition<never, never>>(file, id, 'defineNotification({...})', (v) => !!v && !!(v as { channels?: unknown }).channels && typeof (v as { channels?: unknown }).channels === 'object')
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
      const definition = await load<JobDefinition>(file, id, 'defineJob({...})', (v) => hasName(v) && typeof (v as { handler?: unknown }).handler === 'function')
      if (definition) module.jobs.push({ file, name: definition.name, queue: definition.queue ?? 'default', definition })
    }
    for (const file of await glob(root, `${dir}/workflows/**/*.ts`)) {
      const definition = await load<WorkflowDefinition>(file, id, 'defineWorkflow({...})', (v) => hasName(v) && typeof (v as { run?: unknown }).run === 'function')
      if (definition) module.workflows.push({ file, name: definition.name, version: definition.version, definition })
    }
    for (const file of await glob(root, `${dir}/schedules/**/*.ts`)) {
      const definition = await load<ScheduleDefinition>(file, id, 'defineSchedule({...})', (v) => hasName(v) && typeof (v as { cron?: unknown }).cron === 'string' && hasName((v as { job?: unknown }).job))
      if (definition) module.schedules.push({ file, name: definition.name, cron: definition.cron, job: definition.job.name, definition })
    }
    for (const file of await glob(root, `${dir}/channels/**/*.ts`)) {
      const definition = await load<{ name: string; access?: 'tenant' | 'public'; permission?: string }>(file, id, 'defineChannel({...})', (v) => !!v && typeof (v as { name?: unknown }).name === 'string' && !('handler' in (v as object)))
      if (definition) module.channels.push({ file, name: definition.name, access: definition.access ?? 'tenant', permission: definition.permission ?? null })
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
        checksum: migrationChecksum(sql),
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
