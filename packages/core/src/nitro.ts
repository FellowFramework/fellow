import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasErrors } from './diagnostics'
import type { HttpMethod } from './route'
import { buildKnowledge, loadProject, validateProject, type Project } from './project'

export interface NitroHandlerEntry {
  route: string
  method: HttpMethod
  handler: string
}

async function loadChecked(root: string): Promise<Project> {
  const project = await loadProject(root)
  const blocking = validateProject(project).filter((d) => d.severity === 'error' && /^FW-(LOAD|ROUTE-00[23])/.test(d.id))
  if (hasErrors(blocking)) {
    throw new Error(
      `Fellow: cannot register routes.\n${blocking.map((d) => `  ${d.id} ${d.file}:${d.line ?? 1} ${d.message}`).join('\n')}\nRun \`fellow check\` for details.`,
    )
  }
  return project
}

/** Framework endpoints: liveness, readiness, the Server-Sent Events stream and the application's knowledge. */
export const FRAMEWORK_HANDLERS: NitroHandlerEntry[] = [
  { route: '/__fellow/health', method: 'GET', handler: join(import.meta.dir, 'handlers/health.ts') },
  { route: '/__fellow/ready', method: 'GET', handler: join(import.meta.dir, 'handlers/ready.ts') },
  { route: '/__fellow/events', method: 'GET', handler: join(import.meta.dir, 'handlers/events.ts') },
  { route: '/__fellow/knowledge.txt', method: 'GET', handler: join(import.meta.dir, 'handlers/knowledge.ts') },
]

function handlersOf(project: Project): NitroHandlerEntry[] {
  return [
    ...FRAMEWORK_HANDLERS,
    ...project.modules.flatMap((module) =>
      module.routes.map(({ file, contract }) => ({ route: contract.path, method: contract.method, handler: join(project.root, file) })),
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

/**
 * Nitro configuration for a Fellow application: route and page handlers from the module
 * contracts, plus a boot plugin that registers modules, `app.ts`, listeners and the page shell.
 *
 * Refuses to start when routes fail to load or collide, so a broken application never boots.
 */
export async function fellowNitro(root = process.cwd()) {
  const project = await loadChecked(root)
  return {
    handlers: handlersOf(project),
    plugins: [join(import.meta.dir, 'nitro-plugin.ts')],
    virtual: {
      '#fellow/app': () => bootModuleCode(project),
      '#fellow/shell': () => `export default ${JSON.stringify(pageShell(root))}`,
      // Generated when the server is built: docs/ does not exist in .output, and the contracts are known here.
      '#fellow/knowledge': () => `export default ${JSON.stringify(buildKnowledge(project))}`,
    },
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
