import { healthHandler, readinessHandler } from './health'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppSetup } from './app'
import type { Identity } from './context'
import { configureBroadcast, memoryTransport } from './broadcast'
import { closeCache, configureCache, memoryStore } from './cache'
import { resetEnv } from './config'
import { closeDb, getPool } from './db'
import { loadModuleListeners } from './event'
import { runAsTenant } from './context'
import { FellowError } from './errors'
import { setFlag } from './flags'
import { KNOWLEDGE_PATH, knowledgeHandler, setKnowledge } from './knowledge'
import { activateModule, grantEntitlement, installedModule, recordInstalled } from './lifecycle'
import { configureNotifications, memoryChannel, type Delivery } from './notification'
import { OPENAPI_PATH, openApiHandler, setOpenApiDocument } from './openapi'
import { executePage, type FellowPage } from './page'
import { buildKnowledge, buildOpenApi, isPage, loadProject, migrate, sortModules, type DiscoveredRoute, type Project } from './project'
import { bootApp, buildIdentity, getApp, registerApp, resetApp } from './registry'
import { executeRoute, type RouteContract } from './route'
import { scopeQueues } from './queue'
import { configureStorage, FILES_PATH, memoryDisk, serveSignedFile } from './storage'
import { createTenant as registerTenant, type Tenant } from './tenants'
import { checkContracts, type ContractsOptions, type ContractsReport } from './contract-check'

export type { ContractFailure, ContractsOptions, ContractsReport } from './contract-check'

export interface CallOptions {
  params?: Record<string, string>
  query?: Record<string, string | number | boolean>
  body?: unknown
  /** Identity performing the call. Omit for an anonymous request. */
  identity?: Identity | null
  headers?: Record<string, string>
  /** Client IP seen by middleware (rate limits). Default: 127.0.0.1. */
  ip?: string
}

export interface CallResult<T = any> {
  status: number
  headers: Headers
  /** Parsed JSON, or the text of any other response. */
  body: T
  /** The body as sent: images, PDFs and other files, which text would damage. */
  bytes: Uint8Array
}

export interface Agent {
  /** Sends a request through routing with a cookie jar, like a browser. */
  request<T = any>(method: string, path: string, init?: { body?: unknown; headers?: Record<string, string> }): Promise<CallResult<T>>
  /** Cookies currently held. */
  cookies: Map<string, string>
}

export interface TestApp {
  project: Project
  /** Runs a route or page by id through the full pipeline (auth, tenant, validation, handler, output contract). */
  call<T = any>(routeId: string, options?: CallOptions): Promise<CallResult<T>>
  /** Matches `path` against every route and page, as Nitro would, and runs it. */
  request<T = any>(method: string, path: string, init?: RequestInit): Promise<CallResult<T>>
  /** A browser-like client with a cookie jar (sessions, CSRF). Each agent has its own IP unless one is given. */
  agent(options?: { ip?: string }): Agent
  /** Notifications sent during the test (memory channel on every channel). */
  notifications: Delivery[]
  /**
   * Activates non-core modules for a test tenant (records them installed first when needed).
   * With no module ids, activates every non-core module of the project in dependency order.
   */
  activate(tenantId: string, ...moduleIds: string[]): Promise<void>
  /**
   * Creates a real tenant row in `fellow_tenants` and tracks it so `app.close()` removes it (and its
   * framework metadata) automatically, preventing test tenants from accumulating in the local database.
   */
  createTenant(options?: {
    slug?: string
    name?: string
    domains?: string[]
    limits?: Record<string, number>
    settings?: Record<string, unknown>
    /** Activate non-core modules for the new tenant (`true` = all, or a list of module ids). Default: false. */
    activate?: boolean | string[]
  }): Promise<Tenant>
  /**
   * Cross-tenant check of every tenant-scoped route: `seed` creates data as tenant A and returns
   * values for path parameters (e.g. `{ id }`); each route is then called as tenant B with every
   * permission. See `IsolationOptions`.
   */
  checkIsolation(options: IsolationOptions): Promise<IsolationReport>
  /**
   * Runs every route with drawn values and compares the answers with the contract: accepted input never answers 5xx, the
   * output matches, refused input answers 4xx, who may not call never reaches the handler, and a repeated
   * `Idempotency-Key` gets the first answer. Needs `fast-check`. Cases run the real handlers. See `ContractsOptions`.
   */
  checkContracts(options?: ContractsOptions): Promise<ContractsReport>
  close(): Promise<void>
}

export interface IsolationOptions {
  /**
   * Runs as tenant A (`tenantId` is tenant A's UUID, also active via `useTenant()`).
   * Returns path parameter values (`{ id: document.id }`) for the seeded rows.
   */
  seed: (tenantId: string) => Promise<Record<string, string | number>>
  /** Limit the check to routes belonging to one module (route id prefix `<module>.`). Default: all tenant-scoped routes. */
  module?: string
  /** Bodies for mutating routes, by route id. Mutating routes without a body are skipped (validation would stop them first). */
  bodies?: Record<string, unknown>
  /** Extra values that must never appear in tenant B's responses (titles, e-mails). */
  markers?: string[]
  /** Runs as tenant A after all calls; return false when the seeded data was changed. */
  verify?: () => Promise<boolean>
  /** Route ids to leave out. */
  skip?: string[]
  /** Return the report with its leaks instead of failing. Default: false. */
  reportOnly?: boolean
}

export interface IsolationReport {
  tenants: { a: string; b: string }
  checked: { route: string; method: string; status: number }[]
  skipped: { route: string; reason: string }[]
  leaks: { route: string; status: number; reason: string }[]
}

async function checkIsolation(
  app: TestApp,
  routes: Map<string, Contract>,
  options: IsolationOptions,
  trackedTenants: Set<string>,
  activateAll: (tenantId: string) => Promise<void>,
): Promise<IsolationReport> {
  const a = crypto.randomUUID()
  const b = crypto.randomUUID()
  trackedTenants.add(a)
  trackedTenants.add(b)
  if (getApp().moduleActivation) {
    await activateAll(a)
    await activateAll(b)
  }
  const seeded = await runAsTenant(a, () => options.seed(a))
  const secrets = [...Object.values(seeded).map(String), ...(options.markers ?? [])].filter((value) => value.length >= 6)
  const intruder = testIdentity({ tenantId: b, permissions: ['*'], subject: 'isolation-intruder' })
  const report: IsolationReport = { tenants: { a, b }, checked: [], skipped: [], leaks: [] }
  for (const contract of [...routes.values()].sort((x, y) => x.id.localeCompare(y.id))) {
    if (contract.tenant !== 'required' || isPage(contract) || options.skip?.includes(contract.id)) continue
    if (options.module && !contract.id.startsWith(`${options.module}.`)) continue
    const names = [...contract.path.matchAll(/:([^/]+)/g)].map((match) => match[1]!)
    const missing = names.filter((name) => seeded[name] === undefined)
    if (missing.length > 0) {
      report.skipped.push({ route: contract.id, reason: `no seeded value for :${missing.join(', :')}` })
      continue
    }
    const mutating = !['GET', 'HEAD', 'DELETE'].includes(contract.method)
    if (mutating && !(contract.id in (options.bodies ?? {}))) {
      report.skipped.push({ route: contract.id, reason: 'mutating route without a body in options.bodies' })
      continue
    }
    const params = Object.fromEntries(names.map((name) => [name, String(seeded[name])]))
    const response = await app.call(contract.id, { identity: intruder, params, ...(mutating && { body: options.bodies![contract.id] }) })
    report.checked.push({ route: contract.id, method: contract.method, status: response.status })
    const text = typeof response.body === 'string' ? response.body : JSON.stringify(response.body ?? '')
    const ok = response.status >= 200 && response.status < 300
    if (ok && names.length > 0) report.leaks.push({ route: contract.id, status: response.status, reason: `tenant B reached tenant A's resource (${names.map((n) => `:${n}`).join(', ')})` })
    else if (ok && secrets.some((secret) => text.includes(secret))) report.leaks.push({ route: contract.id, status: response.status, reason: "tenant A's data appears in tenant B's response" })
  }
  if (options.verify && !(await runAsTenant(a, options.verify))) report.leaks.push({ route: '(verify)', status: 0, reason: "tenant A's data changed after tenant B's calls" })
  // A report nobody reads is a test that always passes.
  if (report.leaks.length > 0 && !options.reportOnly) {
    throw new FellowError('testing.tenant_leak', `Tenant isolation is broken:\n${report.leaks.map((leak) => `- ${leak.route} (${leak.status}): ${leak.reason}`).join('\n')}`, { details: report })
  }
  return report
}

type Contract = DiscoveredRoute['contract']

function compile(path: string): RegExp {
  const pattern = path
    .split('/')
    .map((part) => {
      if (part === '**') return '.*'
      if (part.startsWith('**:')) return `(?<${part.slice(3)}>.*)`
      if (part === '*') return '[^/]+'
      if (part.startsWith(':')) return `(?<${part.slice(1)}>[^/]+)`
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return new RegExp(`^${pattern}/?$`)
}

/**
 * Ranks routes to match Nitro's `rou3` precedence: non-catch-all before catch-all, then segment by segment
 * with static (3) > `:param` (2) > `*` (1) > `**` (0), then more static segments, then more segments.
 */
function segmentRank(part: string): number {
  if (part === '**' || part.startsWith('**:')) return 0
  if (part === '*') return 1
  if (part.startsWith(':')) return 2
  return 3
}

function compareRoutePrecedence(a: Contract, b: Contract): number {
  const segA = a.path.split('/').filter(Boolean)
  const segB = b.path.split('/').filter(Boolean)
  const catchA = segA.some((part) => segmentRank(part) === 0)
  const catchB = segB.some((part) => segmentRank(part) === 0)
  if (catchA !== catchB) return catchA ? 1 : -1

  const limit = Math.min(segA.length, segB.length)
  for (let i = 0; i < limit; i++) {
    const diff = segmentRank(segB[i]!) - segmentRank(segA[i]!)
    if (diff !== 0) return diff
  }
  const staticA = segA.filter((part) => segmentRank(part) === 3).length
  const staticB = segB.filter((part) => segmentRank(part) === 3).length
  if (staticA !== staticB) return staticB - staticA
  if (segA.length !== segB.length) return segB.length - segA.length
  return a.id.localeCompare(b.id)
}

/** Queue prefix of this process, and how many test apps are using it. */
const TEST_QUEUES = `test:${process.pid}:${crypto.randomUUID().slice(0, 8)}:`
let openApps = 0

async function parse(response: Response): Promise<CallResult> {
  const bytes = new Uint8Array(await response.arrayBuffer())
  const text = new TextDecoder().decode(bytes)
  let body: unknown = text
  if ((response.headers.get('content-type') ?? '').includes('json')) body = text ? JSON.parse(text) : null
  return { status: response.status, headers: response.headers, body, bytes }
}

/**
 * Loads the application for tests: modules, roles, `app.ts` and listeners are registered,
 * cache and storage run in memory and notifications are captured.
 * With `migrate: true`, pending migrations are applied first.
 *
 * Jobs go to queues of this process: `runJobs()` runs the ones this process dispatched and no others, and a
 * `fellow work` on the same database does not take them. `sharedQueues: true` uses the real queue names, for a test
 * that hands work to another process.
 */
export async function createTestApp(options: { root?: string; migrate?: boolean; moduleActivation?: boolean; sharedQueues?: boolean } = {}): Promise<TestApp> {
  const project = await loadProject(options.root)
  if (project.diagnostics.length > 0) {
    throw new FellowError('testing.project_invalid', 'Project failed to load.', { details: project.diagnostics })
  }
  // Empty counts as missing: it is how `.env.example` leaves it.
  process.env.FELLOW_SECRET ||= 'fellow-test-secret-not-for-production-use'
  resetApp()
  // Configuration is cached on first read: each test app sees the environment as it is now.
  resetEnv()
  for (const module of project.modules) module.config?.definition.reset()
  configureCache(memoryStore())
  configureBroadcast(memoryTransport())
  configureStorage(memoryDisk())
  const channel = memoryChannel()
  configureNotifications({ mail: channel, database: channel, sms: channel, whatsapp: channel })

  registerApp({ modules: project.modules.flatMap((module) => (module.manifest ? [module.manifest] : [])) })
  const pkgPath = join(project.root, 'package.json')
  const pkgInfo = (() => {
    if (!existsSync(pkgPath)) return { title: 'Fellow application', version: '0.0.0' }
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string }
      return { title: pkg.name ?? 'Fellow application', version: pkg.version ?? '0.0.0' }
    } catch {
      return { title: 'Fellow application', version: '0.0.0' }
    }
  })()
  setKnowledge(buildKnowledge(project))
  setOpenApiDocument(buildOpenApi(project, pkgInfo))
  for (const module of project.modules) {
    await loadModuleListeners(module.id, async () => {
      for (const file of module.runtime) await import(pathToFileURL(join(project.root, file)).href)
    })
  }
  const appFile = join(project.root, 'app.ts')
  if (existsSync(appFile)) await bootApp((await import(pathToFileURL(appFile).href)).default as AppSetup)
  // Respect app.ts's `moduleActivation` whenever a database is configured (so tests catch missing activations
  // or missing `core: true` instead of passing in tests and returning 404 on the real server).
  // Pure DB-less unit tests without DATABASE_URL fall back to false unless the caller explicitly opts in.
  if (options.moduleActivation !== undefined) {
    registerApp({ moduleActivation: options.moduleActivation })
  } else if (getApp().moduleActivation && !options.migrate && !process.env.DATABASE_URL) {
    registerApp({ moduleActivation: false })
  }
  if (options.migrate) await migrate(project)
  scopeQueues(options.sharedQueues ? '' : TEST_QUEUES)
  openApps++
  let closed = false

  const activate = async (tenantId: string, ...moduleIds: string[]) => {
    const ordered = sortModules(project.modules).ordered
    const targets = moduleIds.length > 0 ? ordered.filter((m) => moduleIds.includes(m.id)) : ordered
    for (const mod of targets) {
      if (!mod.manifest || mod.manifest.core) continue
      const existing = await installedModule(mod.id)
      if (!existing || existing.status !== 'installed') await recordInstalled(mod.id, mod.manifest.version)
      await activateModule(tenantId, mod.id)
    }
  }

  /** Every module, for a tenant that contracted all they ask for: a check looks at the routes, not at what was sold. */
  const activateAll = async (tenantId: string) => {
    for (const key of new Set(project.modules.flatMap((module) => module.manifest?.entitlements ?? []))) await grantEntitlement(tenantId, key, { source: 'testing' })
    await activate(tenantId)
  }

  const trackedTenants = new Set<string>()
  const routes = new Map<string, Contract>()
  for (const module of project.modules) for (const route of module.routes) routes.set(route.contract.id, route.contract)
  const table = [...routes.values()].sort(compareRoutePrecedence).map((contract) => ({ contract, regex: compile(contract.path) }))

  const run = (contract: Contract, request: Request, params: Record<string, string>, identity?: Identity | null, ip = '127.0.0.1') =>
    isPage(contract)
      ? executePage(contract as FellowPage['contract'], request, { params, identity, ip })
      : executeRoute(contract as RouteContract, request, { params, identity, ip })

  const dispatch = async (request: Request, ip?: string) => {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/__fellow/health') return parse(healthHandler())
    if (request.method === 'GET' && url.pathname === '/__fellow/ready') return parse(await readinessHandler())
    if (request.method === 'GET' && url.pathname === KNOWLEDGE_PATH) return parse(await knowledgeHandler(request, { ip }))
    if (request.method === 'GET' && url.pathname === OPENAPI_PATH) return parse(await openApiHandler(request, { ip }))
    if (url.pathname.startsWith(FILES_PATH)) return parse(await serveSignedFile(request))
    let methodMismatch = false
    for (const { contract, regex } of table) {
      const match = regex.exec(url.pathname)
      if (!match) continue
      if (contract.method !== request.method) {
        methodMismatch = true
        continue
      }
      return parse(await run(contract, request, { ...(match.groups ?? {}) }, undefined, ip))
    }
    return { status: methodMismatch ? 405 : 404, headers: new Headers(), body: null, bytes: new Uint8Array() }
  }

  const app: TestApp = {
    project,
    notifications: channel.sent,
    activate,
    async createTenant(tenantOptions = {}) {
      const slug = tenantOptions.slug ?? `test-${crypto.randomUUID().slice(0, 8)}`
      const tenant = await registerTenant({
        slug,
        name: tenantOptions.name ?? slug,
        ...(tenantOptions.domains && { domains: tenantOptions.domains }),
        ...(tenantOptions.limits && { limits: tenantOptions.limits }),
        ...(tenantOptions.settings && { settings: tenantOptions.settings }),
      })
      trackedTenants.add(tenant.id)
      if (tenantOptions.activate === true) await activate(tenant.id)
      else if (Array.isArray(tenantOptions.activate) && tenantOptions.activate.length > 0) await activate(tenant.id, ...tenantOptions.activate)
      return tenant
    },
    checkIsolation: (options) => checkIsolation(app, routes, options, trackedTenants, activateAll),
    checkContracts: (options) =>
      checkContracts(
        {
          root: project.root,
          routes,
          call: (routeId, call) => app.call(routeId, call),
          tenant: async () => {
            if (!process.env.DATABASE_URL) return crypto.randomUUID()
            const { id } = await app.createTenant()
            if (getApp().moduleActivation) await activateAll(id)
            return id
          },
          asTenant: (tenantId, run) => (tenantId ? runAsTenant(tenantId, run) : run()),
          enable: async (flag, tenantId) => (process.env.DATABASE_URL ? setFlag(flag, { tenantId, enabled: true }) : undefined),
          identity: testIdentity,
        },
        options,
      ),
    async call(routeId, call = {}) {
      const contract = routes.get(routeId)
      if (!contract) throw new Error(`Unknown route "${routeId}". Known routes: ${[...routes.keys()].join(', ') || '(none)'}`)
      const path = contract.path.replace(/:([^/]+)/g, (_, name: string) => encodeURIComponent(call.params?.[name] ?? `:${name}`))
      const url = new URL(path, 'http://fellow.test')
      for (const [key, value] of Object.entries(call.query ?? {})) url.searchParams.set(key, String(value))
      const isForm = call.body instanceof FormData
      const isRawExternal = !isPage(contract) && (contract as RouteContract).signature === 'external' && typeof call.body === 'string'
      const hasContentType = Object.keys(call.headers ?? {}).some((k) => k.toLowerCase() === 'content-type')
      const request = new Request(url, {
        method: contract.method,
        headers: { ...(call.body !== undefined && !isForm && !isRawExternal && !hasContentType && { 'content-type': 'application/json' }), ...call.headers },
        ...(call.body !== undefined && { body: isForm ? (call.body as FormData) : isRawExternal ? (call.body as string) : JSON.stringify(call.body) }),
      })
      const hasAuthHeader = Object.keys(call.headers ?? {}).some((k) => k.toLowerCase() === 'authorization' || k.toLowerCase() === 'cookie')
      const identityOpt =
        call.identity !== undefined
          ? call.identity
          : hasAuthHeader || (!isPage(contract) && (contract as RouteContract).signature === 'external')
            ? undefined
            : null
      return parse(await run(contract, request, call.params ?? {}, identityOpt, call.ip))
    },
    request: (method, path, init = {}) => dispatch(new Request(new URL(path, 'http://fellow.test'), { ...init, method })),
    agent(options = {}) {
      const cookies = new Map<string, string>()
      const ip = options.ip ?? `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`
      return {
        cookies,
        async request(method, path, init = {}) {
          const headers: Record<string, string> = { ...init.headers }
          if (cookies.size) headers.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
          if (init.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json'
          const result = await dispatch(
            new Request(new URL(path, 'http://fellow.test'), {
              method,
              headers,
              ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
            }),
            ip,
          )
          for (const line of result.headers.getSetCookie?.() ?? []) {
            const [pair, ...attributes] = line.split(';')
            const [name, value = ''] = pair!.split('=')
            if (attributes.some((attribute) => /max-age=0/i.test(attribute.trim())) || value === '') cookies.delete(name!.trim())
            else cookies.set(name!.trim(), value)
          }
          return result
        },
      }
    },
    async close() {
      if (!closed) {
        closed = true
        if (--openApps === 0) {
          scopeQueues('')
          // Nobody else can run what is left in these queues, nor in those of a run that was interrupted.
          if (process.env.DATABASE_URL) {
            await Promise.resolve()
              .then(() => getPool()`delete from fellow_jobs where starts_with(queue, ${TEST_QUEUES}) or (queue ~ '^test:[0-9]+:[0-9a-f]{8}:' and created_at < now() - interval '1 day')`)
              .catch(() => undefined)
          }
        }
      }
      if (trackedTenants.size > 0 && process.env.DATABASE_URL) {
        const ids = [...trackedTenants]
        trackedTenants.clear()
        try {
          const pool = getPool()
          for (const id of ids) {
            await pool`delete from fellow_tenant_modules where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_entitlements where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_sessions where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_api_keys where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_feature_flags where tenant_id = ${id}`.catch(() => undefined)
            // Their jobs are gone with the queues of the test, so these would wait forever.
            await pool`delete from fellow_workflows where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_events where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_notifications where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_quota_usage where tenant_id = ${id}`.catch(() => undefined)
            await pool`delete from fellow_tenants where id = ${id}`.catch(() => undefined)
          }
        } catch {
          // Best-effort cleanup: DB-less tests or custom schemas must never fail on close().
        }
      }
      await closeDb()
      await closeCache()
    },
  }
  return app
}

/** Builds an identity for tests. Each call gets a fresh random tenant unless one is given. Roles are expanded; `name` is kept. */
export function testIdentity(overrides: Partial<Identity> = {}): Identity {
  return buildIdentity({
    subject: overrides.subject ?? `user-${crypto.randomUUID()}`,
    tenantId: overrides.tenantId === undefined ? crypto.randomUUID() : overrides.tenantId,
    permissions: overrides.permissions ?? [],
    roles: overrides.roles ?? [],
    via: overrides.via ?? 'test',
    ...(overrides.name !== undefined && { name: overrides.name }),
    ...(overrides.permissionsOnly && { permissionsOnly: true }),
    signIn: overrides.signIn ?? { at: new Date() },
  })
}
