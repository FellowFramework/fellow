import { basename, dirname, join, normalize } from 'node:path'
import type { Diagnostic } from '../diagnostics'
import { FELLOW_VERSION } from '../version'
import { existsSync, readFileSync } from 'node:fs'
import type { RouteContract } from '../route'
import { OPS_PERMISSION } from '../permissions'
import { validateCodeShape, withoutComments, withoutTexts } from './code-shape'
import { hasNoStatement } from './sql-analysis'

/** Lockfiles written by Node package managers (FW-RUNTIME-001). */
const NODE_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']
import { exportsDefault, isPage, lineOf, sortModules, type DiscoveredModule, type Project } from './discovery'

const MUTATING = new Set(['POST', 'PUT', 'PATCH'])

/** Deprecated public APIs → replacement. Removed in the next major version. */
export const DEPRECATED: Record<string, string> = {
  resolveIdentity: '`resolveAuth(request)`, which also resolves session cookies',
}

interface Router {
  createRouter(): object
  addRoute(router: object, method: string, path: string): void
}
let router: Router | null | undefined

/** Why the server does not take an address. Its router is asked: the one that Nitro installed. */
function refusedAddress(path: string): string | null {
  if (router === undefined) {
    try {
      router = require(Bun.resolveSync('rou3', dirname(Bun.resolveSync('nitro', import.meta.dir)))) as Router
    } catch {
      router = null
    }
  }
  try {
    router?.addRoute(router.createRouter(), 'GET', path)
    return null
  } catch (cause) {
    return (cause as Error).message.replace(/^rou3: /, '').replace(` (${path})`, '')
  }
}

/** A Zod schema that takes whatever comes, so nobody learns from it what goes in or out. */
function takesAnything(schema: unknown): boolean {
  const def = (schema as { _zod?: { def: { type: string; innerType?: unknown; element?: unknown; valueType?: unknown; shape?: object; catchall?: unknown } } } | undefined)?._zod?.def
  if (!def) return false
  if (def.innerType) return takesAnything(def.innerType)
  if (def.type === 'array') return takesAnything(def.element)
  if (def.type === 'record') return takesAnything(def.valueType)
  if (def.type === 'object') return Object.keys(def.shape ?? {}).length === 0 && takesAnything(def.catchall)
  return def.type === 'any' || def.type === 'unknown'
}

type ZodDefLike = { type: string; innerType?: unknown; element?: unknown; valueType?: unknown; options?: unknown[]; shape?: Record<string, unknown>; getter?: () => unknown }
const zodDef = (schema: unknown): ZodDefLike | undefined => (schema as { _zod?: { def: ZodDefLike } } | undefined)?._zod?.def

const TENANT_BODY_FIELD = /^tenant_?id$/i
const SECRET_OUTPUT_FIELD = /^(?:password(?:_?hash|_?salt)?|passwd|passphrase|secret_?hash|private_?key|api_?key_?hash|token_?hash)$/i

/** Top-level `tenant_id` / `tenantId` fields declared in a route body schema (FW-ROUTE-020). */
function tenantBodyFields(schema: unknown, seen = new WeakSet<object>()): string[] {
  const def = zodDef(schema)
  if (!def || typeof def !== 'object' || seen.has(def)) return []
  seen.add(def)
  if (def.innerType) return tenantBodyFields(def.innerType, seen)
  if (def.type === 'object' && def.shape) return Object.keys(def.shape).filter((key) => TENANT_BODY_FIELD.test(key))
  if (def.options) return [...new Set(def.options.flatMap((option) => tenantBodyFields(option, seen)))]
  return []
}

/** Credential field names exposed anywhere inside a route JSON output schema (FW-ROUTE-021). */
function secretOutputFields(schema: unknown, seen = new WeakSet<object>()): string[] {
  const def = zodDef(schema)
  if (!def || typeof def !== 'object' || seen.has(def)) return []
  seen.add(def)
  if (def.innerType) return secretOutputFields(def.innerType, seen)
  if (def.type === 'lazy' && typeof def.getter === 'function') return secretOutputFields(def.getter(), seen)
  if (def.type === 'array') return secretOutputFields(def.element, seen)
  if (def.type === 'record') return secretOutputFields(def.valueType, seen)
  if (def.options) return [...new Set(def.options.flatMap((option) => secretOutputFields(option, seen)))]
  if (def.type === 'object' && def.shape) {
    const found: string[] = []
    for (const [key, value] of Object.entries(def.shape)) {
      if (SECRET_OUTPUT_FIELD.test(key)) found.push(key)
      found.push(...secretOutputFields(value, seen))
    }
    return [...new Set(found)]
  }
  return []
}

/** Resolves an import specifier to a project-relative path when it points inside `modules/`. */
function resolveModuleImport(fromFile: string, specifier: string): string | null {
  let target: string
  if (specifier.startsWith('.')) target = normalize(join(dirname(fromFile), specifier)).split('\\').join('/')
  else {
    const index = specifier.indexOf('modules/')
    if (index < 0 || specifier.startsWith('@')) return null
    target = specifier.slice(index)
  }
  return target.startsWith('modules/') ? target : null
}

/**
 * Architecture Validator: checks the project against Fellow's structural rules.
 * Every finding has a stable id, a location and a suggested fix.
 */
const SERVER_ONLY = /^@fellowframework\/core(?:\/(?:nitro|project|testing))?$/
const IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(type\s+)?([^'"]*?)\s*from\s*['"]([^'"]+)['"]|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g

/** Imports that exist at run time: `import type` and braces with only `type` names are erased by the compiler. */
function valueImports(code: string): { specifier: string; index: number }[] {
  const found: { specifier: string; index: number }[] = []
  for (const match of code.matchAll(IMPORT)) {
    if (match[4]) found.push({ specifier: match[4], index: match.index })
    else if (!match[1]) {
      const names = /^\{([\s\S]*)\}$/.exec(match[2]!.trim())?.[1]
      const typesOnly = names !== undefined && names.split(',').map((name) => name.trim()).filter(Boolean).every((name) => name.startsWith('type '))
      if (!typesOnly) found.push({ specifier: match[3]!, index: match.index })
    }
  }
  return found
}

function resolveAppFile(root: string, from: string, specifier: string): string | null {
  const base = specifier.startsWith('~/') ? specifier.slice(2) : specifier.startsWith('.') ? normalize(join(dirname(from), specifier)) : null
  if (base === null || base.startsWith('..')) return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (/\.(ts|tsx|vue)$/.test(candidate) && existsSync(join(root, candidate))) return candidate
  }
  return null
}

/** Code of the application that is in no module and that these files import, as `lib/keys.ts`. */
function besidesModules(root: string, from: { file: string; code: string }[]): { file: string; code: string }[] {
  const known = new Set(from.map(({ file }) => file))
  const queue = [...from]
  for (const { file, code } of queue) {
    for (const { specifier } of valueImports(code)) {
      const target = resolveAppFile(root, file, specifier)
      if (!target || known.has(target) || /^(?:modules|node_modules)\//.test(target)) continue
      known.add(target)
      queue.push({ file: target, code: readFileSync(join(root, target), 'utf8') })
    }
  }
  return queue.slice(from.length)
}

/** What runs in the server: `app.ts`, the modules, and what these import from outside them. */
function serverSources(project: Project): { module?: string; file: string; code: string }[] {
  const app = join(project.root, 'app.ts')
  const sources = [{ module: undefined, file: 'app.ts', code: existsSync(app) ? readFileSync(app, 'utf8') : '' }, ...project.modules.flatMap((module) => module.sources.map((source) => ({ module: module.id, ...source })))]
  return [...sources, ...besidesModules(project.root, sources).map((source) => ({ module: undefined, ...source }))]
}

/** Integrations can enter with an API key: something calls `apiKeyBearer()`. */
export const acceptsApiKeys = (project: Project): boolean => serverSources(project).some(({ code }) => withoutTexts(code).includes('apiKeyBearer('))

/** The first server-only import a browser file reaches through value imports of other application files. */
function serverImportReached(root: string, file: string, code: string): { specifier: string; server: string; via: string; line: number } | null {
  for (const entry of valueImports(code)) {
    const first = resolveAppFile(root, file, entry.specifier)
    if (!first) continue
    const seen = new Set([file, first])
    const queue = [first]
    while (queue.length > 0 && seen.size < 400) {
      const current = queue.shift()!
      const source = readFileSync(join(root, current), 'utf8')
      for (const next of valueImports(source)) {
        if (SERVER_ONLY.test(next.specifier)) return { specifier: entry.specifier, server: next.specifier, via: current, line: code.slice(0, entry.index).split('\n').length + (code[entry.index] === '\n' ? 1 : 0) }
        const target = resolveAppFile(root, current, next.specifier)
        if (target && !seen.has(target)) {
          seen.add(target)
          queue.push(target)
        }
      }
    }
  }
  return null
}

/** What an import names. A file that is only read from disk has the name that was asked for. */
const IMPORTED = /\.(?:[cm]?[jt]sx?|vue|css|s[ac]ss|json)$/
/**
 * Files of one folder that only upper and lower case tell apart. An import leaves the extension of a script out, and Bun looks
 * the name of a file up without looking at the case: with `score.ts` and `Score.tsx`, `./score` ends in "No such file"; with
 * `score.ts` and `Score.ts`, `./Score` loads the other file and nothing is said. The name of a folder it does tell apart.
 */
function namesThatDifferInCase(root: string): Diagnostic[] {
  const seen = new Map<string, { name: string; file: string }>()
  const out: Diagnostic[] = []
  for (const dir of ['modules', 'src']) {
    if (!existsSync(join(root, dir))) continue
    for (const file of [...new Bun.Glob(`${dir}/**/*`).scanSync({ cwd: root })].sort()) {
      if (file.includes('node_modules/') || !IMPORTED.test(file)) continue
      // What an import says of a script: its path without the extension.
      const name = file.replace(/\.[cm]?[jt]sx?$/, '')
      const key = join(dirname(name), basename(name).toLowerCase())
      const other = seen.get(key)
      if (!other) seen.set(key, { name, file })
      else if (other.name !== name) {
        out.push({
          id: 'FW-ARCH-005',
          severity: 'warning',
          rule: 'names-differ-in-more-than-case',
          file,
          message: `Only upper and lower case tell this file from ${other.file}: an import of one may load the other.`,
          suggestion: 'Rename one of them.',
        })
      }
    }
  }
  return out
}

/**
 * What Nitro reads by itself in the folder of a project. A handler or a rule written there answers without sign-in, permission,
 * tenant, limits or audit, and no other check sees it: they read the routes of the modules.
 */
function besideTheFramework(root: string): Diagnostic[] {
  const config = ['nitro.config.*', '.nitrorc', '.config/nitro.*'].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root, dot: true })])
  return [
    ...config.sort().map((file): Diagnostic => ({
      id: 'FW-ARCH-006',
      severity: 'warning',
      rule: 'every-answer-goes-through-the-framework',
      file,
      message: 'Nitro reads this file beside what Fellow gives it. A handler, a plugin or a route rule written here goes around sign-in, permissions, tenant and audit.',
      suggestion: 'Write routes with `fellow make:route`, and headers with `security` in app.ts or `setResponseHeader()`. For an option of Nitro that has no place in Fellow, say which in the file: `// fellow:allow FW-ARCH-006 <reason>`.',
    })),
    ...[...new Bun.Glob('server.{js,ts,mjs,mts,tsx,jsx}').scanSync({ cwd: root })].sort().map((file): Diagnostic => ({
      id: 'FW-ARCH-006',
      severity: 'warning',
      rule: 'every-answer-goes-through-the-framework',
      file,
      message: 'For Nitro this name is the entry of the server, which would answer every URL without a route. Fellow does not let it in, so nothing runs this file.',
      suggestion: 'Write the routes in a module (`fellow make:route`), and delete the file. If it is a script of yours, give it another name.',
    })),
  ]
}

export function validateProject(project: Project): Diagnostic[] {
  const out: Diagnostic[] = [...project.diagnostics]
  const add = (diagnostic: Diagnostic) => out.push(diagnostic)
  const modules = new Map(project.modules.map((module) => [module.id, module]))
  out.push(...namesThatDifferInCase(project.root), ...besideTheFramework(project.root))
  const source = (module: DiscoveredModule, file: string) =>
    module.sources.find((entry) => entry.file === file)?.code ?? ''

  // ── Module manifests and dependency graph ────────────────────────────────
  for (const module of project.modules) {
    const manifest = module.manifest
    if (!manifest) continue
    const code = source(module, module.manifestFile)
    if (manifest.id !== module.id) {
      add({
        id: 'FW-MOD-002',
        severity: 'error',
        rule: 'module-id-matches-directory',
        module: module.id,
        file: module.manifestFile,
        line: lineOf(code, 'id:'),
        message: `Manifest id "${manifest.id}" does not match directory "${module.id}".`,
        suggestion: `Set id to "${module.id}" or rename the directory.`,
      })
    }
    if (!Bun.semver.satisfies(FELLOW_VERSION, manifest.fellow)) {
      add({
        id: 'FW-MOD-003',
        severity: 'error',
        rule: 'module-framework-compatibility',
        module: module.id,
        file: module.manifestFile,
        line: lineOf(code, 'fellow:'),
        message: `Module requires Fellow "${manifest.fellow}" but ${FELLOW_VERSION} is installed.`,
        suggestion: 'Upgrade the module or adjust the `fellow` range after verifying compatibility.',
      })
    }
    for (const [dependency, range] of Object.entries(manifest.dependencies)) {
      const target = modules.get(dependency)
      if (!target?.manifest) {
        add({
          id: 'FW-MOD-004',
          severity: 'error',
          rule: 'module-dependency-exists',
          module: module.id,
          file: module.manifestFile,
          line: lineOf(code, dependency),
          message: `Dependency "${dependency}" is not installed.`,
          suggestion: `Add module "${dependency}" to the project or remove the dependency.`,
        })
      } else if (!Bun.semver.satisfies(target.manifest.version, range)) {
        add({
          id: 'FW-MOD-005',
          severity: 'error',
          rule: 'module-dependency-compatible',
          module: module.id,
          file: module.manifestFile,
          line: lineOf(code, dependency),
          message: `Dependency "${dependency}" is at ${target.manifest.version}, which does not satisfy "${range}".`,
          suggestion: `Update "${dependency}" or widen the range after verifying compatibility.`,
        })
      }
    }
    for (const permission of Object.keys(manifest.permissions)) {
      if (!permission.startsWith(`${module.id}.`)) {
        add({
          id: 'FW-MOD-007',
          severity: 'error',
          rule: 'permission-owned-by-module',
          module: module.id,
          file: module.manifestFile,
          line: lineOf(code, permission),
          message: `Permission "${permission}" must be prefixed with "${module.id}.".`,
          suggestion: `Rename it to "${module.id}.${permission.split('.').slice(1).join('.') || permission}".`,
        })
      }
    }
  }
  for (const cycle of sortModules(project.modules).cycles) {
    const module = modules.get(cycle[0]!)!
    add({
      id: 'FW-MOD-006',
      severity: 'error',
      rule: 'no-circular-module-dependencies',
      module: module.id,
      file: module.manifestFile,
      line: lineOf(source(module, module.manifestFile), 'dependencies'),
      message: `Circular module dependency: ${cycle.join(' → ')}.`,
      suggestion: 'Break the cycle by extracting the shared contract or communicating through events.',
    })
  }

  // ── Module boundaries ────────────────────────────────────────────────────
  const tableOwner = new Map<string, string>()
  for (const module of project.modules)
    for (const migration of module.migrations) for (const table of migration.analysis.creates) tableOwner.set(table, module.id)

  for (const module of project.modules) {
    for (const file of [...module.sources, ...module.tests]) {
      for (const specifier of file.imports) {
        const target = resolveModuleImport(file.file, specifier)
        const owner = target?.split('/')[1]
        if (!target || !owner || owner === module.id) continue
        const line = lineOf(file.code, specifier)
        if (!/^modules\/[^/]+\/public(\.ts)?$/.test(target)) {
          add({
            id: 'FW-ARCH-001',
            severity: 'error',
            rule: 'no-cross-module-internal-imports',
            module: module.id,
            file: file.file,
            line,
            message: `Imports internals of module "${owner}" (${specifier}).`,
            suggestion: `Import from modules/${owner}/public.ts, or communicate through events.`,
          })
        } else if (module.manifest && !(owner in module.manifest.dependencies)) {
          add({
            id: 'FW-ARCH-002',
            severity: 'error',
            rule: 'cross-module-imports-declared',
            module: module.id,
            file: file.file,
            line,
            message: `Uses module "${owner}" without declaring it as a dependency.`,
            suggestion: `Add "${owner}" to dependencies in ${module.manifestFile}.`,
          })
        }
      }
    }
    for (const file of module.sources) {
      for (const [table, owner] of tableOwner) {
        if (owner === module.id) continue
        const match = new RegExp(String.raw`\b${table}\b`).exec(file.code)
        if (match) {
          add({
            id: 'FW-ARCH-003',
            severity: 'error',
            rule: 'no-foreign-table-access',
            module: module.id,
            file: file.file,
            line: file.code.slice(0, match.index).split('\n').length,
            message: `References table "${table}", owned by module "${owner}".`,
            suggestion: `Call a service exposed in modules/${owner}/public.ts instead of reading its tables.`,
          })
        }
      }
    }
  }

  const appFile = join(project.root, 'app.ts')
  const appCode = existsSync(appFile) ? readFileSync(appFile, 'utf8') : null
  if (appCode !== null && exportsDefault(appCode) === false) {
    add({ id: 'FW-LOAD-002', severity: 'error', rule: 'default-export-contract', file: 'app.ts', line: 1, message: 'File must default-export defineApp({...}).', suggestion: 'Export the value returned by defineApp({...}) as the default export: the application does not start without it.' })
  }

  // ── API keys ─────────────────────────────────────────────────────────────
  const askForLogin = project.modules.flatMap((module) => [
    ...module.routes.filter(({ contract }) => contract.access === 'authenticated').map(({ contract }) => String(contract.id)),
    ...module.channels.filter(({ access, permission }) => access === 'tenant' && permission === null).map(({ name }) => `channel ${name}`),
  ])
  if (askForLogin.length > 0) {
    for (const { module, file, code } of serverSources(project)) {
      if (!code.includes('apiKeyBearer(')) continue
      const read = withoutTexts(code)
      for (const call of read.matchAll(/\bapiKeyBearer\(\s*(?:(\)|\{(?:[^{}]|\{[^{}]*\})*\})|(\w+)\s*\))/g)) {
        const given = call[1] ?? new RegExp(`\\bconst\\s+${call[2]}\\b[^=\\n]*=\\s*(\\{(?:[^{}]|\\{[^{}]*\\})*\\})`).exec(read)?.[1]
        // Options that come from another place may say it there.
        if (given === undefined || /\bpermissionsOnly\b|\.\.\./.test(given)) continue
        add({
          id: 'FW-ROUTE-017',
          severity: 'warning',
          rule: 'a-key-enters-by-its-permissions',
          module,
          file,
          line: read.slice(0, call.index).split('\n').length,
          message: `An API key also enters the ${askForLogin.length} route(s) and channel(s) that ask only for a login, whatever permissions it was made with: ${askForLogin.slice(0, 5).join(', ')}${askForLogin.length > 5 ? '…' : ''}.`,
          suggestion: 'Add `permissionsOnly: true` to `apiKeyBearer`, and a key enters only where the contract names a permission that it has.',
        })
      }
    }
  }

  // ── Routes ───────────────────────────────────────────────────────────────
  const seenIds = new Map<string, string>()
  const seenPaths = new Map<string, string>()
  for (const module of project.modules) {
    for (const { file, contract, missing } of [...module.routes.map((route) => ({ ...route, missing: [] as string[] })), ...module.unfinished]) {
      const code = source(module, file)
      const at = (needle: string) => ({ module: module.id, file, line: lineOf(code, needle) })
      // These have rules of their own below.
      const unsaid = missing.filter((part) => part !== 'access' && part !== 'output' && part !== 'props')
      if (unsaid.length > 0) {
        add({
          ...at('defineRoute'),
          id: 'FW-LOAD-002',
          severity: 'error',
          rule: 'default-export-contract',
          message: `The contract has no ${unsaid.map((part) => `\`${part}\``).join(' and no ')}, or not a valid one.`,
          suggestion: 'Finish the contract: until then the route does not exist for the client, the documentation and the other tools.',
        })
        continue
      }
      const id = String(contract.id)
      if (!id.startsWith(`${module.id}.`)) {
        add({
          ...at('id:'),
          id: 'FW-ROUTE-001',
          severity: 'error',
          rule: 'route-id-namespaced',
          message: `Route id "${id}" must be prefixed with "${module.id}.".`,
          suggestion: `Rename to "${module.id}.<resource>.<action>".`,
        })
      }
      const duplicateId = seenIds.get(id)
      if (duplicateId) {
        add({
          ...at('id:'),
          id: 'FW-ROUTE-002',
          severity: 'error',
          rule: 'route-id-unique',
          message: `Route id "${id}" is already used by ${duplicateId}.`,
          suggestion: 'Give each route a unique id.',
        })
      }
      seenIds.set(id, file)
      const key = `${contract.method} ${String(contract.path).replace(/:[^/]+/g, ':param')}`
      const duplicatePath = seenPaths.get(key)
      if (duplicatePath) {
        add({
          ...at('path:'),
          id: 'FW-ROUTE-003',
          severity: 'error',
          rule: 'route-path-unique',
          message: `${contract.method} ${contract.path} is already handled by ${duplicatePath}.`,
          suggestion: 'Change the method or the path of one of the routes.',
        })
      }
      seenPaths.set(key, file)
      const refused = refusedAddress(String(contract.path))
      if (refused) {
        add({
          ...at('path:'),
          id: 'FW-ROUTE-019',
          severity: 'error',
          rule: 'route-path-valid',
          message: `The server does not take the address \`${contract.path}\`: ${refused}.`,
          suggestion: 'Write each part that changes as `:name`, such as `/api/records/documents/:id`.',
        })
      }

      const page = isPage(contract)
      if (page) {
        const subPath = contract.component.slice(module.id.length + 1)
        const expectedVue = `${module.dir}/pages/${subPath}.vue`
        const expectedReact = `${module.dir}/pages/${subPath}.tsx`
        const resolvedComponent = module.componentFiles[contract.component]
        const exists = resolvedComponent
          ? existsSync(join(project.root, resolvedComponent))
          : existsSync(join(project.root, expectedVue)) || existsSync(join(project.root, expectedReact))
        if (!contract.component.startsWith(`${module.id}/`) || !exists) {
          add({
            ...at('component:'),
            id: 'FW-PAGE-001',
            severity: 'error',
            rule: 'page-component-exists',
            message: `Page component "${contract.component}" does not exist (expected ${expectedVue} or ${expectedReact}).`,
            suggestion: `Create ${expectedVue} (Vue) or ${expectedReact} (React), or run \`fellow make:page ${contract.component}\`.`,
          })
        }
        if (missing.includes('props')) {
          add({
            ...at('definePage'),
            id: 'FW-PAGE-002',
            severity: 'error',
            rule: 'page-props-schema-required',
            message: 'Page has no props schema.',
            suggestion: 'Declare `props` with z.object({...}).',
          })
        }
      }
      if (missing.includes('output')) {
        add({
          ...at('defineRoute'),
          id: 'FW-ROUTE-004',
          severity: 'error',
          rule: 'route-output-schema-required',
          message: 'Route has no output schema.',
          suggestion: 'Declare `output` with the response schema.',
        })
      }
      if (MUTATING.has(contract.method) && !(contract as RouteContract).input?.body && (contract as RouteContract).signature !== 'external') {
        add({
          ...at('method:'),
          id: 'FW-ROUTE-005',
          severity: 'error',
          rule: 'route-input-validation-required',
          message: `${contract.method} route accepts a body without validating it.`,
          suggestion: "Declare `input.body` with a schema (use z.object({}) for an empty body), or set `signature: 'external'` for third-party signed webhooks.",
        })
      }
      if (!page && (contract as RouteContract).signature === 'external' && (contract.access !== 'public' || contract.tenant !== 'none')) {
        add({
          ...at('signature:'),
          id: 'FW-ROUTE-012',
          severity: 'error',
          rule: 'external-signature-public-only',
          message: "Route with `signature: 'external'` must declare `access: 'public'` and `tenant: 'none'`.",
          suggestion:
            "Set `access: 'public'` and `tenant: 'none'` for raw-body webhooks, or remove `signature: 'external'` and configure `bearer` in app.ts for external Authorization: Bearer tokens.",
        })
      }
      if (/:[^/]+/.test(String(contract.path)) && !contract.input?.params) {
        add({
          ...at('path:'),
          id: 'FW-ROUTE-006',
          severity: 'error',
          rule: 'route-params-validation-required',
          message: 'Route has path parameters without a params schema.',
          suggestion: 'Declare `input.params` with a schema for every path parameter.',
        })
      }
      if (contract.access !== 'public' && contract.access !== 'authenticated') {
        const permission = contract.access?.permission
        if (!permission || missing.includes('access')) {
          add({
            ...at('defineRoute'),
            id: 'FW-ROUTE-007',
            severity: 'error',
            rule: 'route-authorization-required',
            message: permission ? '`permission` is one permission, written as text. With anything else, whoever has it is refused.' : 'Route declares no server-side authorization.',
            suggestion: permission
              ? "Give the route a permission of its own, and that permission to each role that enters: `access: { permission: '...' }`."
              : "Set `access: { permission: '...' }`, or `access: 'public'` if it is intentionally open.",
          })
        } else if (module.manifest && !(permission in module.manifest.permissions)) {
          add({
            ...at(permission),
            id: 'FW-ROUTE-008',
            severity: 'error',
            rule: 'route-permission-declared',
            message: `Permission "${permission}" is not declared in the module manifest.`,
            suggestion: `Add "${permission}" to permissions in ${module.manifestFile}.`,
            data: { permission },
          })
        }
      }
      if (contract.tenant !== 'required' && contract.tenant !== 'none') {
        add({
          ...at('defineRoute'),
          id: 'FW-ROUTE-009',
          severity: 'error',
          rule: 'route-tenant-declared',
          message: 'Route does not declare its tenant requirement.',
          suggestion: "Set `tenant: 'required'` (default for business data) or `tenant: 'none'`.",
        })
      }
      if (contract.access === 'public' && contract.tenant === 'required') {
        add({
          ...at('tenant:'),
          id: 'FW-ROUTE-010',
          severity: 'error',
          rule: 'public-route-has-no-tenant',
          message: 'A public route cannot require a tenant: there is no verified identity to take it from.',
          suggestion: "Require a permission, or set `tenant: 'none'`.",
        })
      }
      const route = contract as RouteContract
      const parts: Record<string, unknown> = page
        ? { props: contract.props }
        : {
            ...((route.contentType ?? 'json').toLowerCase().includes('json') && { output: route.output }),
            ...(route.signature !== 'external' && { body: route.input?.body }),
            query: route.input?.query,
          }
      for (const [part, schema] of Object.entries(parts)) {
        if (!takesAnything(schema)) continue
        add({
          ...at(`${part}:`),
          id: 'FW-ROUTE-016',
          severity: 'warning',
          rule: 'contract-says-the-shape',
          message: `\`${part}\` of "${id}" takes anything, so the documentation, the client and the test of contracts learn nothing from it.`,
          suggestion: 'Write the fields. If the shape belongs to somebody else, say whose: `// fellow:allow FW-ROUTE-016 <reason>`.',
        })
      }
      if (!page) {
        if (contract.tenant === 'required') {
          const fields = tenantBodyFields(route.input?.body)
          if (fields.length > 0) {
            add({
              ...at('body:'),
              id: 'FW-ROUTE-020',
              severity: 'warning',
              rule: 'tenant-comes-from-identity',
              message: `Route "${id}" requires a tenant and still declares ${fields.map((field) => `\`${field}\``).join(', ')} in \`input.body\`: take the tenant from \`identity.tenantId\`, not from the client.`,
              suggestion: 'Remove the field from `input.body` and use `identity!.tenantId!`. If the route intentionally names another tenant, explain why: `// fellow:allow FW-ROUTE-020 <reason>`.',
            })
          }
        }
        if ((route.contentType ?? 'json').toLowerCase().includes('json')) {
          const exposed = secretOutputFields(route.output)
          if (exposed.length > 0) {
            add({
              ...at('output:'),
              id: 'FW-ROUTE-021',
              severity: 'warning',
              rule: 'no-credentials-in-output',
              message: `\`output\` of "${id}" exposes ${exposed.map((field) => `\`${field}\``).join(', ')}.`,
              suggestion: 'Remove credential fields from `output`. If returning one intentionally (such as a one-time setup), explain why: `// fellow:allow FW-ROUTE-021 <reason>`.',
            })
          }
        }
      }
      if (!module.tests.some((test) => test.code.includes(id))) {
        add({
          ...at('id:'),
          id: 'FW-TEST-001',
          severity: 'warning',
          rule: 'route-has-test',
          message: `No test references route "${id}".`,
          suggestion: `Add a test in ${module.dir}/tests that calls app.call('${id}', ...).`,
        })
      }
    }
  }

  // One module with a test of its contracts says that the project wants them. A call without `module` covers every route.
  const covered = project.modules.flatMap((module) => module.tests.flatMap(({ code }) => [...code.matchAll(/\.checkContracts\(([\s\S]{0,400})/g)].map((call) => /\bmodule:\s*['"]([^'"]+)['"]/.exec(call[1]!)?.[1])))
  if (covered.length > 0 && !covered.includes(undefined)) {
    for (const module of project.modules) {
      if (covered.includes(module.id) || !module.routes.some(({ contract }) => !isPage(contract))) continue
      add({
        id: 'FW-TEST-004',
        severity: 'warning',
        rule: 'module-contracts-tested',
        module: module.id,
        file: module.manifestFile,
        message: `Other modules test the contracts of their routes, and "${module.id}" does not.`,
        suggestion: `Run \`fellow make:contracts ${module.id}\`.`,
      })
    }
  }

  // ── Roles, policies, notifications, configuration ─────────────────────
  const declared = new Set(project.modules.flatMap((module) => Object.keys(module.manifest?.permissions ?? {})))
  for (const module of project.modules) {
    const manifest = module.manifest
    if (manifest) {
      const code = source(module, module.manifestFile)
      const reachable = new Set([module.id, ...Object.keys(manifest.dependencies)])
      for (const [role, definition] of Object.entries(manifest.roles)) {
        if (!role.startsWith(`${module.id}.`)) {
          add({ id: 'FW-ROLE-001', severity: 'error', rule: 'role-owned-by-module', module: module.id, file: module.manifestFile, line: lineOf(code, role), message: `Role "${role}" must be prefixed with "${module.id}.".`, suggestion: `Rename it to "${module.id}.${role.split('.').pop()}".` })
        }
        for (const permission of definition.permissions) {
          // The framework declares it, for the operations dashboard: any module may have the role that opens it.
          if (permission === OPS_PERMISSION) continue
          const owner = permission.split('.')[0]!
          const wildcard = permission.endsWith('.*')
          const known = wildcard ? [...declared].some((p) => p.startsWith(permission.slice(0, -1))) : declared.has(permission)
          if (!reachable.has(owner) || !known) {
            add({ id: 'FW-ROLE-002', severity: 'error', rule: 'role-grants-declared-permissions', module: module.id, file: module.manifestFile, line: lineOf(code, permission), message: `Role "${role}" grants "${permission}", which is not declared by this module or its dependencies.`, suggestion: 'Declare the permission in the owning module and depend on it, or remove it from the role.' })
          }
        }
      }
    }
    for (const { file, definition } of module.policies) {
      if (!String(definition.name).startsWith(`${module.id}.`)) {
        add({ id: 'FW-POLICY-001', severity: 'error', rule: 'policy-name-namespaced', module: module.id, file, line: lineOf(source(module, file), 'name:'), message: `Policy "${definition.name}" must be prefixed with "${module.id}.".`, suggestion: `Rename to "${module.id}.<entity>".` })
      }
    }
    for (const { file, definition } of module.notifications) {
      if (!String(definition.name).startsWith(`${module.id}.`)) {
        add({ id: 'FW-NOTIF-001', severity: 'error', rule: 'notification-name-namespaced', module: module.id, file, line: lineOf(source(module, file), 'name:'), message: `Notification "${definition.name}" must be prefixed with "${module.id}.".`, suggestion: `Rename to "${module.id}.<entity>.<event>".` })
      }
    }
    if (module.config) {
      const { file, definition } = module.config
      const prefix = `${module.id.toUpperCase()}_`
      const code = source(module, file)
      if (definition.module !== module.id) {
        add({ id: 'FW-CONFIG-001', severity: 'error', rule: 'config-owned-by-module', module: module.id, file, line: lineOf(code, 'module:'), message: `Config declares module "${definition.module}" inside module "${module.id}".`, suggestion: `Set module to "${module.id}".` })
      }
      for (const key of Object.keys((definition.schema as unknown as { shape: object }).shape)) {
        if (!key.startsWith(prefix)) {
          add({ id: 'FW-CONFIG-002', severity: 'error', rule: 'config-keys-prefixed', module: module.id, file, line: lineOf(code, key), message: `Configuration key "${key}" must start with "${prefix}".`, suggestion: `Rename it to "${prefix}${key}".` })
        }
      }
    }
    // Browser code must not pull the server runtime into the bundle.
    for (const component of module.components) {
      const file = module.componentFiles[component] ?? `${module.dir}/pages/${component.slice(module.id.length + 1)}.vue`
      const code = readFileSync(join(project.root, file), 'utf8')
      const match = /from\s+['"](@fellowframework\/core(?:\/(?:nitro|project|testing))?)['"]/.exec(code)
      if (match) {
        const adapter = file.endsWith('.tsx') ? '@fellowframework/react' : '@fellowframework/vue'
        add({ id: 'FW-ARCH-004', severity: 'error', rule: 'no-server-imports-in-browser', module: module.id, file, line: code.slice(0, match.index).split('\n').length, message: `Browser code imports "${match[1]}", which is server-only.`, suggestion: `Import schemas from '@fellowframework/core/contracts' and call the server through '${adapter}'.` })
      }
      // The same through a file of the application: a page that imports a value from a file that imports the server
      // runtime passes the type checker and fails only in `fellow build`.
      const reached = match ? null : serverImportReached(project.root, file, code)
      if (reached) {
        add({ id: 'FW-ARCH-004', severity: 'error', rule: 'no-server-imports-in-browser', module: module.id, file, line: reached.line, message: `Browser code imports "${reached.specifier}", which reaches the server-only "${reached.server}" through ${reached.via}.`, suggestion: `Import only types from it (\`import type\`), or move the value to a file with no server imports.` })
      }
    }
  }

  // A page with `ssr: true` registers the renderer, and without `ssr` in app.ts the global default is on: every
  // page is then rendered on the server, not only the ones that asked.
  const ssrPages = project.modules.flatMap((module) => module.routes.filter((route) => isPage(route.contract) && (route.contract as { ssr?: boolean }).ssr === true).map((route) => ({ module, route })))
  if (ssrPages.length > 0 && appCode !== null && !/\bssr\s*:/.test(appCode) && !existsSync(join(project.root, 'src/ssr.ts')) && !existsSync(join(project.root, 'src/ssr.tsx'))) {
    const { module, route } = ssrPages[0]!
    add({
      id: 'FW-PAGE-003',
      severity: 'warning',
      rule: 'page-ssr-needs-explicit-global',
      module: module.id,
      file: route.file,
      line: lineOf(source(module, route.file), 'ssr:'),
      message: `Page "${route.contract.id}" sets ssr: true and app.ts does not set \`ssr\`: every page is rendered on the server, not only this one.`,
      suggestion: 'Set `ssr: false` in app.ts to render on the server only the pages with `ssr: true`, or `ssr: true` to state that all of them are.',
    })
  }

  // ── Events ───────────────────────────────────────────────────────────────
  for (const module of project.modules) {
    for (const { file, definition } of module.events) {
      const code = source(module, file)
      if (!Number.isInteger(definition.version) || definition.version < 1) {
        add({
          id: 'FW-EVENT-001',
          severity: 'error',
          rule: 'event-versioned',
          module: module.id,
          file,
          line: lineOf(code, 'defineEvent'),
          message: `Event "${definition.name}" has no valid version.`,
          suggestion: 'Set `version` to a positive integer, starting at 1.',
        })
      }
      if (!String(definition.name).startsWith(`${module.id}.`)) {
        add({
          id: 'FW-EVENT-002',
          severity: 'error',
          rule: 'event-name-namespaced',
          module: module.id,
          file,
          line: lineOf(code, 'name:'),
          message: `Event name "${definition.name}" must be prefixed with "${module.id}.".`,
          suggestion: `Rename to "${module.id}.<entity>.<fact>".`,
        })
      }
    }
  }

  // ── Entities and migrations ──────────────────────────────────────────────
  for (const module of project.modules) {
    const forced = new Set(module.migrations.flatMap((migration) => migration.analysis.rlsTables))
    for (const { file, definition } of module.entities) {
      if (tableOwner.get(definition.table) !== module.id) {
        add({
          id: 'FW-ENTITY-001',
          severity: 'error',
          rule: 'entity-table-has-migration',
          module: module.id,
          file,
          line: lineOf(source(module, file), 'table:'),
          message: `Entity "${definition.name}" maps to table "${definition.table}", which no migration of this module creates.`,
          suggestion: `Add a migration in ${module.dir}/migrations that creates "${definition.table}".`,
        })
      }
    }
    for (const migration of module.migrations) {
      if (!/^\d{4}_[a-z0-9_]+$/.test(migration.name)) {
        add({
          id: 'FW-MIG-001',
          severity: 'error',
          rule: 'migration-name-format',
          module: module.id,
          file: migration.file,
          line: 1,
          message: 'Migration file name must be NNNN_description.sql.',
          suggestion: 'Rename the file, e.g. 0001_create_documents.sql.',
        })
      }
      if (hasNoStatement(migration.sql)) {
        add({
          id: 'FW-MIG-007',
          severity: 'warning',
          rule: 'migration-has-a-statement',
          module: module.id,
          file: migration.file,
          line: 1,
          message: 'This migration has only comments: there is nothing to apply.',
          suggestion: 'Write it, or delete the file. `fellow migrate` leaves it out until it has a statement. If an earlier version recorded it (`applied` in `fellow migrate:status`), write another in its place.',
        })
      }
      for (const table of migration.analysis.creates) {
        const line = lineOf(migration.sql, table)
        if (!table.startsWith(`${module.id}_`)) {
          add({
            id: 'FW-MIG-002',
            severity: 'error',
            rule: 'table-owned-by-module',
            module: module.id,
            file: migration.file,
            line,
            message: `Table "${table}" must be prefixed with "${module.id}_".`,
            suggestion: `Rename it to "${module.id}_${table}".`,
          })
        }
        const global = migration.analysis.globalTables.includes(table)
        if (migration.analysis.tenantTables.includes(table) && !forced.has(table) && !global) {
          add({
            id: 'FW-MIG-003',
            severity: 'error',
            rule: 'tenant-table-enforces-rls',
            module: module.id,
            file: migration.file,
            line,
            message: `Table "${table}" has tenant_id but row-level security is not enabled and forced.`,
            suggestion: `Add "alter table ${table} enable row level security;", "alter table ${table} force row level security;" and a tenant isolation policy. If the table is intentionally read across tenants, mark it with "-- fellow:global ${table}". A loop is read when the names of its tables are written in the migration; names that a query finds are not seen.`,
            data: { table },
          })
        } else if (!migration.analysis.tenantTables.includes(table) && !global) {
          add({
            id: 'FW-MIG-005',
            severity: 'warning',
            rule: 'table-declares-tenant',
            module: module.id,
            file: migration.file,
            line,
            message: `Table "${table}" has no tenant_id column, so its rows are shared across tenants.`,
            suggestion: `Add a tenant_id column with RLS, or mark it intentional with "-- fellow:global ${table}".`,
          })
        }
      }
      for (const statement of migration.analysis.destructive) {
        add({
          id: 'FW-MIG-004',
          severity: 'warning',
          rule: 'destructive-migration-needs-approval',
          module: module.id,
          file: migration.file,
          line: statement.line,
          message: `${statement.isolation ? 'Takes isolation off' : 'Destructive statement'}: ${statement.statement.slice(0, 120)}`,
          suggestion: 'Requires human approval: it only runs with `fellow migrate --allow-destructive`.',
        })
      }
      for (const dml of migration.analysis.dmlTargets) {
        if (!forced.has(dml.table)) continue
        add({
          id: 'FW-MIG-006',
          severity: 'warning',
          rule: 'rls-dml-in-migration',
          module: module.id,
          file: migration.file,
          line: dml.line,
          message: `${dml.action.toUpperCase()} on RLS-enforced table "${dml.table}" runs without app.tenant_id and affects 0 rows under FORCE ROW LEVEL SECURITY.`,
          suggestion: `Backfill tenant rows in a job or script using listTenants() + runAsTenant(), or loop over fellow_tenants calling set_config('app.tenant_id', ..., true) inside a DO $$ block.`,
          data: { table: dml.table, action: dml.action },
        })
      }
    }
  }

  const rank = { error: 0, warning: 1, info: 2 }
  // ── Deprecated APIs, manifest completeness, thin routes ────────────────
  for (const module of project.modules) {
    if (module.manifest) {
      const missing = (['name', 'description'] as const).filter((field) => !module.manifest![field]?.trim())
      if (missing.length > 0) {
        add({
          id: 'FW-MOD-008',
          severity: 'warning',
          rule: 'manifest-complete',
          module: module.id,
          file: module.manifestFile,
          message: `Manifest has no ${missing.join(' or ')}.`,
          suggestion: 'Describe what the module does: agents and the module registry rely on it.',
          data: { missing },
        })
      }
      const manifest = module.manifest
      const defined = new Set(module.events.map((event) => String(event.definition.name)))
      const published = new Set(manifest.events?.publishes ?? [])
      for (const name of defined) {
        if (!published.has(name)) {
          add({ id: 'FW-MOD-010', severity: 'warning', rule: 'manifest-events-declared', module: module.id, file: module.manifestFile, message: `Event "${name}" is not declared in events.publishes.`, suggestion: `Add '${name}' to events.publishes in the manifest: other modules and the registry read it.`, data: { event: name } })
        }
      }
      for (const name of published) {
        if (!defined.has(name)) {
          add({ id: 'FW-MOD-011', severity: 'error', rule: 'manifest-events-exist', module: module.id, file: module.manifestFile, message: `events.publishes lists "${name}", which the module does not define.`, suggestion: `Create it with \`fellow make:event ${name}\` or remove it from the manifest.`, data: { event: name } })
        }
      }
      for (const name of manifest.events?.consumes ?? []) {
        const owner = project.modules.find((other) => other.events.some((event) => event.definition.name === name))
        if (!owner || owner.id === module.id || !(owner.id in manifest.dependencies)) {
          add({ id: 'FW-MOD-012', severity: 'error', rule: 'consumed-events-from-dependencies', module: module.id, file: module.manifestFile, message: owner ? `Consumes "${name}" from "${owner.id}", which is not a dependency.` : `Consumes "${name}", which no module defines.`, suggestion: owner ? `Add "${owner.id}" to dependencies.` : 'Fix the event name or remove it from events.consumes.', data: { event: name } })
        }
      }
      const permissions = new Set(project.modules.flatMap((other) => Object.keys(other.manifest?.permissions ?? {})))
      for (const entry of manifest.navigation ?? []) {
        if (entry.permission && !permissions.has(entry.permission)) {
          add({ id: 'FW-MOD-013', severity: 'error', rule: 'navigation-permission-exists', module: module.id, file: module.manifestFile, message: `Navigation entry "${entry.label}" requires unknown permission "${entry.permission}".`, suggestion: 'Use a permission declared by a module manifest.', data: { permission: entry.permission } })
        }
      }
      if (manifest.core) {
        for (const dependency of Object.keys(manifest.dependencies)) {
          const target = project.modules.find((other) => other.id === dependency)
          if (target?.manifest && !target.manifest.core) {
            add({ id: 'FW-MOD-014', severity: 'error', rule: 'core-depends-on-core', module: module.id, file: module.manifestFile, message: `Core module depends on "${dependency}", which can be inactive for a tenant.`, suggestion: `Mark "${dependency}" as core or remove the dependency.`, data: { dependency } })
          }
        }
      }
      for (const [kind, items] of [['job', module.jobs], ['workflow', module.workflows], ['schedule', module.schedules], ['channel', module.channels]] as const) {
        for (const item of items as { file: string; name: string }[]) {
          if (!item.name.startsWith(`${module.id}.`)) {
            add({ id: 'FW-JOB-001', severity: 'error', rule: 'background-names-prefixed', module: module.id, file: item.file, message: `The ${kind} "${item.name}" must be named "${module.id}.<...>".`, suggestion: `Rename it to "${module.id}.${item.name.split('.').pop()}": names identify the owning module in queues, activation checks and diagnostics.`, data: { kind, name: item.name } })
          }
        }
      }
      const ownTables = new Set(module.migrations.flatMap((migration) => migration.analysis.creates))
      for (const policy of module.manifest.retention ?? []) {
        if (!ownTables.has(policy.table)) {
          add({
            id: 'FW-MOD-009',
            severity: 'error',
            rule: 'retention-own-table',
            module: module.id,
            file: module.manifestFile,
            message: `Retention policy targets "${policy.table}", which is not created by this module's migrations.`,
            suggestion: 'A module may only expire data of its own tables. Move the policy to the module that owns the table.',
            data: { table: policy.table },
          })
        }
      }
    }
    for (const entry of module.sources) {
      if (!entry.imports.some((specifier) => specifier.startsWith('@fellowframework/'))) continue
      for (const [name, replacement] of Object.entries(DEPRECATED)) {
        const match = new RegExp(`\\b${name}\\b`).exec(entry.code)
        if (!match) continue
        add({
          id: 'FW-DEPR-001',
          severity: 'warning',
          rule: 'no-deprecated-api',
          module: module.id,
          file: entry.file,
          line: entry.code.slice(0, match.index).split('\n').length,
          message: `"${name}" is deprecated.`,
          suggestion: `Use ${replacement}.`,
          data: { name, replacement },
        })
      }
    }
    validateCodeShape(module, add)
    for (const { file } of module.routes) {
      const code = source(module, file)
      const match = /\b(sql`|query\(|transaction\()/.exec(code)
      if (!match) continue
      add({
        id: 'FW-ROUTE-011',
        severity: 'warning',
        rule: 'thin-routes',
        module: module.id,
        file,
        line: code.slice(0, match.index).split('\n').length,
        message: 'Route runs SQL directly.',
        suggestion: `Move data access and business rules to modules/${module.id}/services and call the service from the handler.`,
      })
    }
  }

  // ── Bun-only runtime ─────────────────────────────────────────────────────
  // Harness hooks deny `npm`/`node` commands, but a shell-only agent has none: report what such a command leaves.
  for (const lockfile of NODE_LOCKFILES) {
    if (!existsSync(join(project.root, lockfile))) continue
    add({
      id: 'FW-RUNTIME-001',
      severity: 'warning',
      rule: 'bun-only',
      file: lockfile,
      line: 1,
      message: `${lockfile} comes from a Node package manager; Fellow applications run on Bun only.`,
      suggestion: 'Delete it and install with `bun install` (bun.lock is the lockfile).',
    })
  }

  return out.sort(
    (a, b) =>
      rank[a.severity] - rank[b.severity] ||
      (a.file ?? '').localeCompare(b.file ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.id.localeCompare(b.id),
  )
}
