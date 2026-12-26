import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasErrors } from './diagnostics'
import { FellowError } from './errors'
import type { HttpMethod, RouteContract } from './route'
import { CLIENT_TYPES_FILE, buildKnowledge, buildOpenApi, detectClientAdapter, isPage, loadProject, validateProject, type Project } from './project'
import { missingIn, type DiscoveredRoute, type LoadOptions, type PageRouteContract } from './project/discovery'

export interface NitroHandlerEntry {
  route: string
  method: HttpMethod
  handler: string
}

/** What `fellow dev` keeps of a route, to know when a saved file asks for more than running its handler again. */
export interface RouteState {
  /** Path of the file, relative to the root. */
  file: string
  /** What the server and the types of the client took from the contract: its id, where it answers and what it shows. */
  says: string
  /** What the contract still lacks. */
  missing: string[]
}

/** What a development server is made of, read in another process: the generated modules are text. */
export interface DevParts {
  handlers: NitroHandlerEntry[]
  virtual: Record<string, string>
  routes: RouteState[]
}

/** What the reader (`nitro-read.ts`) sends. */
export type DevAnswer = DevParts | { routes: RouteState[] } | { failed: { code: string; message: string } }

export function routeState(file: string, contract: DiscoveredRoute['contract'], missing = missingIn(contract)): RouteState {
  const { kind, id, method, path, component, ssr } = contract as Partial<RouteContract & PageRouteContract>
  return { file, says: JSON.stringify([kind, id, method, path, component, ssr]), missing }
}

/**
 * Loads the project, and refuses it when a route does not load, is hidden by another one, has an address the router does not
 * take, or a contract that is not finished. In development the ones somebody is still writing do not stop the others (`writing`).
 */
async function loadChecked(root: string, { writing = false, onFile }: { writing?: boolean; onFile?: LoadOptions['onFile'] } = {}): Promise<Project> {
  const project = await loadProject(root, { onFile })
  const unfinished = new Set(writing ? project.modules.flatMap((module) => module.unfinished.map(({ file }) => file)) : [])
  const blocking = validateProject(project).filter((d) => d.severity === 'error' && /^FW-(LOAD|ROUTE-(00[2347]|019)|PAGE-002)/.test(d.id) && !unfinished.has(d.file ?? ''))
  if (hasErrors(blocking)) {
    throw new FellowError(
      'project.invalid',
      `Fellow: cannot register routes.\n${blocking.map((d) => `  ${d.id} ${d.file}:${d.line ?? 1} ${d.message}`).join('\n')}\nRun \`fellow check\` for details.`,
    )
  }
  return project
}

/** What the reader answers about the whole application. */
export async function devParts(root: string, onFile: (file: string) => void): Promise<DevParts> {
  const project = await loadChecked(root, { writing: true, onFile })
  const { '#fellow/shell': _written, ...virtual } = virtualModules(root, project)
  return {
    handlers: handlersOf(project, true),
    virtual: Object.fromEntries(Object.entries(virtual).map(([name, code]) => [name, code()])),
    routes: project.modules.flatMap((module) => [...module.routes, ...module.unfinished].map(({ file, contract }) => routeState(file, contract))),
  }
}

/** How long, in ms, one file of the application may take to load. */
const PATIENCE = 10_000

/** Runs the reader and gives its answer. The process ends with it, whatever the application left running there. */
async function readApart<T extends DevAnswer>(root: string, files: string[], signal: AbortSignal | undefined): Promise<Exclude<T, { failed: unknown }>> {
  signal?.throwIfAborted()
  const { promise, resolve } = Promise.withResolvers<DevAnswer>()
  const fail = (message: string) => resolve({ failed: { code: 'project.invalid', message } })
  let at = 'The application'
  const late = setTimeout(() => fail(`${at} did not finish loading in ${PATIENCE / 1000} seconds: something at its top waits for what does not come, or never ends.`), PATIENCE)
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'nitro-read.ts'), root, ...files], {
    cwd: root,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    signal,
    killSignal: 'SIGKILL',
    ipc(message: DevAnswer | { at: string }) {
      if (!('at' in message)) return resolve(message)
      at = message.at
      late.refresh()
    },
  })
  void child.exited.then(() => fail(`${at} ends the process that loads it.`))
  const answer = await promise
  clearTimeout(late)
  child.kill('SIGKILL')
  signal?.throwIfAborted()
  if ('failed' in answer) throw new FellowError(answer.failed.code, answer.failed.message)
  return answer as Exclude<T, { failed: unknown }>
}

/**
 * What `fellow dev` starts its server with. The application is read in a process of its own, because this one lives longer
 * than what the files say.
 */
export async function readApplication(root: string, signal?: AbortSignal) {
  const { handlers, virtual, routes } = await readApart<DevParts>(root, [], signal)
  return {
    routes,
    nitro: {
      ...nitroOf(handlers),
      virtual: { ...Object.fromEntries(Object.entries(virtual).map(([name, code]) => [name, () => code])), '#fellow/shell': () => shellModule(root) } as ReturnType<typeof virtualModules>,
    },
  }
}

/** What the contracts of these files say now. One that does not load is left out: the bundler says why. */
export async function readRoutes(root: string, files: string[], signal?: AbortSignal): Promise<RouteState[]> {
  const there = files.filter((file) => existsSync(join(root, file)))
  return there.length === 0 ? [] : (await readApart<{ routes: RouteState[] }>(root, there, signal)).routes
}

/**
 * Framework endpoints: liveness, readiness, SSE stream, application knowledge, the Web Operations Dashboard and
 * signed file downloads (`storage.temporaryUrl` on disks that cannot presign).
 */
export const FRAMEWORK_HANDLERS: NitroHandlerEntry[] = [
  { route: '/__fellow/health', method: 'GET', handler: join(import.meta.dir, 'handlers/health.ts') },
  { route: '/__fellow/ready', method: 'GET', handler: join(import.meta.dir, 'handlers/ready.ts') },
  { route: '/__fellow/events', method: 'GET', handler: join(import.meta.dir, 'handlers/events.ts') },
  { route: '/__fellow/knowledge.txt', method: 'GET', handler: join(import.meta.dir, 'handlers/knowledge.ts') },
  { route: '/__fellow/openapi.json', method: 'GET', handler: join(import.meta.dir, 'handlers/openapi.ts') },
  { route: '/__fellow/ops', method: 'GET', handler: join(import.meta.dir, 'handlers/ops.ts') },
  { route: '/__fellow/ops.json', method: 'GET', handler: join(import.meta.dir, 'handlers/ops-json.ts') },
  { route: '/__fellow/ops/stream', method: 'GET', handler: join(import.meta.dir, 'handlers/ops-stream.ts') },
  { route: '/__fellow/ops/action', method: 'POST', handler: join(import.meta.dir, 'handlers/ops-action.ts') },
  { route: '/__fellow/files/**', method: 'GET', handler: join(import.meta.dir, 'handlers/files.ts') },
]

function handlersOf(project: Project, dev = false): NitroHandlerEntry[] {
  return [
    ...FRAMEWORK_HANDLERS,
    ...project.modules.flatMap((module) =>
      [...module.routes, ...(dev ? module.unfinished.filter(({ missing }) => !missing.includes('path') && !missing.includes('method')) : [])].map(({ file, contract }) => ({
        route: contract.path,
        method: contract.method,
        handler: join(project.root, file),
      })),
    ),
  ]
}

/** Generates the code that registers the application at boot: manifests, `app.ts` and listeners. */
export function bootModuleCode(project: Project): string {
  const lines = [`import { registerApp, bootApp, loadModuleListeners } from '@fellowframework/core'`]
  const manifests: string[] = []
  const listeners: string[] = []
  project.modules.forEach((module, index) => {
    if (!module.manifest) return
    lines.push(`import m${index} from ${JSON.stringify(join(project.root, module.manifestFile))}`)
    manifests.push(`m${index}`)
    if (module.runtime.length > 0) {
      const imports = module.runtime.map((listener) => `await import(${JSON.stringify(join(project.root, listener))})`).join('; ')
      listeners.push(`  await loadModuleListeners(${JSON.stringify(module.id)}, async () => { ${imports} })`)
    }
  })
  const appFile = join(project.root, 'app.ts')
  if (existsSync(appFile)) lines.push(`import app from ${JSON.stringify(appFile)}`)
  lines.push(`registerApp({ modules: [${manifests.join(', ')}] })`)
  lines.push('export default (async () => {', ...listeners, `  await bootApp(${existsSync(appFile) ? 'app' : '{}'})`, '})()')
  return lines.join('\n')
}

/** True when the project opts into SSR via `src/ssr.ts(x)`, `ssr: true` in `app.ts`, or `ssr: true` on any page. */
export function hasSsrEnabled(root: string, project?: Project): boolean {
  if (existsSync(join(root, 'src/ssr.tsx')) || existsSync(join(root, 'src/ssr.ts'))) return true
  if (project?.modules.some((m) => m.routes.some((r) => isPage(r.contract) && (r.contract as { ssr?: boolean }).ssr === true))) {
    return true
  }
  const appFile = join(root, 'app.ts')
  if (!existsSync(appFile)) return false
  const code = readFileSync(appFile, 'utf8')
  return /\bssr\s*:\s*(?:true|\{)/.test(code) && !/\bssr\s*:\s*\{[^}]*\benabled\s*:\s*false/.test(code)
}

/** What `#fellow/ssr` is when the server draws no component. For the packages of Fellow: it is not part of the public contract. */
export const NO_SSR = 'export default null\n'

/** Generates the virtual `#fellow/ssr` module that registers the Vue 3 or React 19 SSR renderer when enabled. */
export function ssrModuleCode(root: string, project: Project): string {
  for (const rel of ['src/ssr.tsx', 'src/ssr.ts']) {
    const abs = join(root, rel)
    if (existsSync(abs)) return `export { default } from ${JSON.stringify(abs)}\n`
  }
  if (!hasSsrEnabled(root, project)) return NO_SSR
  const genFile = join(root, CLIENT_TYPES_FILE)
  if (!existsSync(genFile)) return NO_SSR
  const adapter = detectClientAdapter(project)
  if (adapter === 'none') return NO_SSR
  const ssrPkg = adapter === 'react' ? '@fellowframework/react/ssr' : '@fellowframework/vue/ssr'
  return `import { createFellowSsr } from '${ssrPkg}'\nimport { pages } from ${JSON.stringify(genFile)}\nexport default createFellowSsr({ pages })\n`
}

/**
 * Nitro configuration for a Fellow application: route and page handlers from the module
 * contracts, plus a boot plugin that registers modules, `app.ts`, listeners and the page shell.
 *
 * Refuses to start when routes fail to load or collide, so a broken application never boots.
 */
export async function fellowNitro(root = process.cwd()) {
  const project = await loadChecked(root)
  return { ...nitroOf(handlersOf(project)), virtual: virtualModules(root, project) }
}

const nitroOf = (handlers: NitroHandlerEntry[]) => ({
  handlers,
  plugins: [join(import.meta.dir, 'nitro-plugin.ts')],
  // Browser visits to unknown URLs get the application's error page (404); API and asset misses stay JSON.
  errorHandler: join(import.meta.dir, 'nitro-error.ts'),
})

const shellModule = (root: string) => `export default ${JSON.stringify(pageShell(root))}`

const virtualModules = (root: string, project: Project) => ({
  '#fellow/app': () => bootModuleCode(project),
  '#fellow/shell': () => shellModule(root),
  '#fellow/ssr': () => ssrModuleCode(root, project),
  // Generated when the server is built: docs/ does not exist in .output, and the contracts are known here.
  '#fellow/knowledge': () => `export default ${JSON.stringify(buildKnowledge(project))}`,
  '#fellow/openapi': () => `export default ${JSON.stringify(buildOpenApi(project, projectInfo(root)))}`,
})

function projectInfo(root: string): { title: string; version: string } {
  const file = join(root, 'package.json')
  if (!existsSync(file)) return { title: 'Fellow application', version: '0.0.0' }
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string }
    return { title: pkg.name ?? 'Fellow application', version: pkg.version ?? '0.0.0' }
  } catch {
    return { title: 'Fellow application', version: '0.0.0' }
  }
}

/** Written by `@fellowframework/build` (client build or dev server); the default shell keeps API-only apps working. */
export const SHELL_FILE = '.fellow/shell.html'
const DEFAULT_SHELL = '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>'

function pageShell(root: string): string {
  const file = join(root, SHELL_FILE)
  return existsSync(file) ? readFileSync(file, 'utf8') : DEFAULT_SHELL
}

/**
 * Paths that a static build (`fellow build --preset static`) renders to HTML files: public pages without a
 * tenant and without path parameters. Pages with parameters are found by following the links of these.
 */
export async function prerenderRoutes(root = process.cwd()): Promise<string[]> {
  const project = await loadChecked(root)
  return project.modules
    .flatMap((module) => module.routes.map((route) => route.contract as { kind?: string; path: string; access: unknown; tenant: string }))
    .filter((contract) => contract.kind === 'page' && contract.access === 'public' && contract.tenant === 'none' && !/[:*]/.test(contract.path))
    .map((contract) => contract.path)
    .sort()
}

/** Route handlers only. Prefer `fellowNitro()`, which also boots the application. */
export async function fellowHandlers(root = process.cwd()): Promise<NitroHandlerEntry[]> {
  return handlersOf(await loadChecked(root))
}
