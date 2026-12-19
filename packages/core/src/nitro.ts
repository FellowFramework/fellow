import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasErrors } from './diagnostics'
import type { HttpMethod } from './route'
import { CLIENT_TYPES_FILE, buildKnowledge, buildOpenApi, detectClientAdapter, isPage, loadProject, validateProject, type Project } from './project'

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

/** Generates the virtual `#fellow/ssr` module that registers the Vue 3 or React 19 SSR renderer when enabled. */
export function ssrModuleCode(root: string, project: Project): string {
  for (const rel of ['src/ssr.tsx', 'src/ssr.ts']) {
    const abs = join(root, rel)
    if (existsSync(abs)) return `export { default } from ${JSON.stringify(abs)}\n`
  }
  if (!hasSsrEnabled(root, project)) return 'export default null\n'
  const genFile = join(root, CLIENT_TYPES_FILE)
  if (!existsSync(genFile)) return 'export default null\n'
  const adapter = detectClientAdapter(project)
  if (adapter === 'none') return 'export default null\n'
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
  return {
    handlers: handlersOf(project),
    plugins: [join(import.meta.dir, 'nitro-plugin.ts')],
    // Browser visits to unknown URLs get the application's error page (404); API and asset misses stay JSON.
    errorHandler: join(import.meta.dir, 'nitro-error.ts'),
    virtual: {
      '#fellow/app': () => bootModuleCode(project),
      '#fellow/shell': () => `export default ${JSON.stringify(pageShell(root))}`,
      '#fellow/ssr': () => ssrModuleCode(root, project),
      // Generated when the server is built: docs/ does not exist in .output, and the contracts are known here.
      '#fellow/knowledge': () => `export default ${JSON.stringify(buildKnowledge(project))}`,
      '#fellow/openapi': () => `export default ${JSON.stringify(buildOpenApi(project, projectInfo(root)))}`,
    },
  }
}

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
