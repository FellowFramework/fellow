import type { BearerAuthenticator } from './auth'
import type { KnowledgeOptions } from './knowledge'
import type { OpenApiOptions } from './openapi'
import { checkOperations, type Operations } from './operations-definition'
import type { OpsDashboardOptions } from './ops-dashboard'
import { setRoleExpander, type Identity } from './context'
import { FellowError } from './errors'
import { setRedactKeys } from './logger'
import { resolveSecurityHeaders, type Middleware, type SecurityOptions } from './middleware'
import { moduleManifestSchema, type ModuleManifest, type ModuleManifestInput } from './module'
import type { SessionOptions } from './session'
import type { TenancyOptions } from './tenants'

export interface ShareContext {
  identity: Identity | null
  request: Request
}

export interface SsrOptions {
  /** Enable server-side rendering of pages on first visit with client hydration. Default: true when object is passed. */
  enabled?: boolean
  /** Throw on SSR errors instead of falling back to client-side rendering. Default: false. */
  strict?: boolean
}

export interface ServerOptions {
  /**
   * Seconds a request may go without sending a byte before Bun closes its connection, with no response: 0 (never) or
   * 10 to 255. Default: Bun's, 10. Raise it when a route takes longer than that to answer.
   */
  idleTimeout?: number
}

export interface AppDefinition {
  /** Installed module manifests (roles, permissions, versions). */
  modules?: (ModuleManifest | ModuleManifestInput)[]
  /**
   * External `Authorization: Bearer <token>` authenticators, tried in order after Fellow's built-in HS256 token.
   * Return `{ subject, tenantId, roles?, permissions?, name?, permissionsOnly? }` (roles expand from installed manifests),
   * `null` to decline the token, or throw a `FellowError` to fail immediately.
   */
  bearer?: BearerAuthenticator | BearerAuthenticator[]
  /** Middleware applied to every route and page, before route middleware. */
  middleware?: Middleware[]
  /** Props shared with every page (merged over the built-in `auth` and `csrfToken`). */
  share?: (context: ShareContext) => Record<string, unknown> | Promise<Record<string, unknown>>
  /** Where unauthenticated page visits are redirected. Default: no redirect (401). */
  loginPath?: string
  /**
   * Page component (`<module>/<Page>`) rendered for page errors and for browser visits to URLs that no route or
   * page handles (404). It receives `status`, `code` and `message`. Default: the built-in `fellow/Error`.
   */
  errorPage?: string
  /** Asset version for page visits. A mismatch forces a full reload. */
  version?: string
  /**
   * Field names of the application whose values never reach logs, audit data or error details, besides the built-in
   * ones (`password`, `secret`, `token`, ...): for names in another language, such as `['senha', 'segredo']`. A field
   * is redacted when its name contains one of them, whatever the case.
   */
  redactKeys?: string[]
  /** Tenant policy applied to every route and page that requires a tenant. */
  tenancy?: TenancyOptions
  /**
   * Per-tenant module activation: routes and pages of a non-core module answer only for tenants where it is
   * installed, active and entitled (`fellow module:activate`). Default: false (every installed module serves every tenant).
   */
  moduleActivation?: boolean
  /** Record every 403 of an identity bound to a tenant in the audit log (`access.denied`). Default: true. */
  auditDenials?: boolean
  /**
   * `audit()` of what succeeded, called inside `transaction()`, is saved by that transaction: the change and its record
   * are both there, or neither is. Without it the entry is written apart: it stays when the transaction is undone, and a
   * failure to write it is only logged. New applications have it. *Preview.* See `atomic` of a route.
   */
  atomicAudit?: boolean
  /**
   * Serve what the application knows about itself (`docs/` and the contracts) at `/__fellow/knowledge.txt`, for
   * `<fellow-ask>` and for agents. Off unless set. See `fellow docs knowledge`.
   */
  knowledge?: KnowledgeOptions
  /**
   * Serve the build-time OpenAPI 3.2.1 document at `/__fellow/openapi.json` (generated from route contracts, works
   * in `.output/` and compiled binaries). Off unless set; defaults to `access: 'authenticated'`.
   */
  openapi?: boolean | OpenApiOptions
  /**
   * Response security headers, including iframe embedding via `frameAncestors` (`'none'`, `'self'`, or an explicit
   * list of allowed ancestor origins). Defaults to `x-frame-options: SAMEORIGIN`.
   */
  security?: SecurityOptions
  /**
   * Server-side sessions: how long they last (`ttlSeconds`, `maxSeconds`), what the person may do now (`current`), and
   * the cookie (`sameSite`, `partitioned` for CHIPS cross-site embeds).
   * Defaults to `sameSite: 'Lax'`, `partitioned: false`, `ttlSeconds: 28800`.
   */
  session?: SessionOptions
  /**
   * Trailing slash handling for `GET`/`HEAD` requests:
   * - `'ignore'` (default): accept both `/path` and `/path/`.
   * - `'strip'`: 301-redirect `/path/` → `/path` (preserving query string; `/` is untouched).
   * - `'add'`: 301-redirect page URLs without an extension `/path` → `/path/`.
   */
  trailingSlash?: 'ignore' | 'strip' | 'add'
  /**
   * Server-side rendering of Vue 3 and React 19 Inertia pages with client hydration (`hydrateRoot` / `createSSRApp`).
   * Pass `true` (or `{ strict: true }`) to render first visits on the server in Bun/Nitro 3 without Vite.
   */
  ssr?: boolean | SsrOptions
  /**
   * Built-in auth-protected Web Operations Dashboard at `/__fellow/ops` and `/__fellow/ops.json`
   * (queues, workers, dead jobs, workflows, schedules, error groups and audit chain). Off unless set.
   */
  opsDashboard?: boolean | OpsDashboardOptions
  /**
   * Data retention run by the worker. Every day, from `hour` (UTC, default 3), `fellow work` queues one
   * `fellow.retention` job that deletes what each module's `retention` declares, prunes the audit log when
   * `FELLOW_AUDIT_RETENTION_DAYS` is set, and removes Fellow's finished jobs, workflows, delivered events, expired
   * idempotency keys and sessions (`FELLOW_OPERATIONS_RETENTION_DAYS`, default 30). `false` turns it off, for
   * deployments that run `fellow retention:run` on their own schedule. See `fellow docs operations`.
   */
  retention?: false | { hour?: number }
  /**
   * What waits for a person, besides the actions that always do. New applications declare it. *Preview.*
   * - `auth.change`: `fellow build` refuses code that gives more access than `.fellow/access.json`, which a person
   *   approves with `fellow approve` (`fellow docs auth`).
   * - `entitlement.change`: the commands that turn a module on or off, or grant and revoke an entitlement, ask first,
   *   except in development with a database of the same computer (`fellow docs modules`).
   */
  approvals?: ('auth.change' | 'entitlement.change')[]
  /**
   * What the application asks of whoever keeps it running: copies of the database (`fellow backup --due`), alerts by
   * e-mail (`fellow work`) and a ceiling on the cost of AI. `fellow ops:sheet` writes it down. *Preview.* See
   * `fellow docs operations`.
   */
  operations?: Operations
  /** HTTP server of the web process. See `fellow docs deployment`. */
  server?: ServerOptions
  /** Called for every unexpected (5xx) error, after it was logged. */
  onError?: (error: unknown, details: { requestId: string; route?: string }) => void
}

interface App extends Required<Pick<AppDefinition, 'middleware'>>, Omit<AppDefinition, 'modules' | 'middleware'> {
  modules: ModuleManifest[]
}

let app: App = { modules: [], middleware: [] }

/** Registers the application. Called once at boot (Nitro plugin or test app). Later calls merge. */
export function registerApp(definition: AppDefinition): void {
  app = {
    ...app,
    ...definition,
    modules: [...app.modules.filter((m) => !definition.modules?.some((d) => d.id === m.id)), ...(definition.modules ?? []).map((m) => moduleManifestSchema.parse(m))],
    middleware: [...app.middleware, ...(definition.middleware ?? [])],
  }
  setRedactKeys(app.redactKeys)
}

export function getApp(): Readonly<App> {
  return app
}

/** Runs `run` with parts of the app replaced, and puts them back (tests only). */
export async function withApp<T>(parts: Partial<App>, run: () => Promise<T>): Promise<T> {
  const before = app
  app = { ...app, ...parts }
  try {
    return await run()
  } finally {
    app = before
  }
}

/** Clears the registry (tests only). */
export function resetApp(): void {
  setRedactKeys()
  app = { modules: [], middleware: [] }
}

/** Expands roles into permissions using the roles declared by installed modules. Unknown roles grant nothing. */
export function resolveRoles(roles: readonly string[]): string[] {
  const out = new Set<string>()
  for (const role of roles) {
    for (const module of app.modules) {
      for (const permission of module.roles[role]?.permissions ?? []) out.add(permission)
    }
  }
  return [...out]
}

/** Builds an identity with effective permissions = explicit grants ∪ role permissions. */
export function buildIdentity(input: {
  subject: string
  tenantId: string | null
  permissions?: string[]
  roles?: string[]
  via?: Identity['via']
  name?: string
  permissionsOnly?: boolean
  signIn?: Identity['signIn']
}): Identity {
  const roles = input.roles ?? []
  return {
    subject: input.subject,
    tenantId: input.tenantId,
    roles,
    permissions: [...new Set([...(input.permissions ?? []), ...resolveRoles(roles)])],
    via: input.via,
    ...(input.name && { name: input.name }),
    ...(input.permissionsOnly && { permissionsOnly: true }),
    ...(input.signIn && { signIn: input.signIn }),
  }
}

/** Applies an `app.ts` definition: registers it, then runs its `boot` hook. */
export async function bootApp(setup: AppDefinition & { boot?: () => void | Promise<void> }): Promise<void> {
  const { boot, ...definition } = setup
  const hour = definition.retention ? definition.retention.hour : undefined
  if (hour !== undefined && (!Number.isInteger(hour) || hour < 0 || hour > 23)) {
    throw new FellowError('app.invalid', `retention.hour in app.ts must be a whole UTC hour from 0 to 23, got ${hour}.`)
  }
  if (definition.bearer !== undefined) {
    const list = Array.isArray(definition.bearer) ? definition.bearer : [definition.bearer]
    if (list.some((fn) => typeof fn !== 'function')) {
      throw new FellowError('app.invalid', 'bearer in app.ts must be a BearerAuthenticator function or an array of functions.')
    }
  }
  if (definition.security !== undefined) {
    resolveSecurityHeaders(definition.security)
  }
  if (definition.session) {
    const { sameSite, ttlSeconds, maxSeconds, current, partitioned } = definition.session
    if (sameSite !== undefined && sameSite !== 'Lax' && sameSite !== 'Strict' && sameSite !== 'None') {
      throw new FellowError('app.invalid', `session.sameSite in app.ts must be 'Lax', 'Strict' or 'None', got ${String(sameSite)}.`)
    }
    if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)) {
      throw new FellowError('app.invalid', `session.ttlSeconds in app.ts must be a positive number, got ${String(ttlSeconds)}.`)
    }
    if (maxSeconds !== undefined && !(Number.isFinite(maxSeconds) && maxSeconds >= (ttlSeconds ?? 28_800))) {
      throw new FellowError('app.invalid', `session.maxSeconds in app.ts must be a number of seconds, and not less than session.ttlSeconds, got ${String(maxSeconds)}.`)
    }
    if (current !== undefined && typeof current !== 'function') {
      throw new FellowError('app.invalid', 'session.current in app.ts must be a function.')
    }
    if (partitioned !== undefined && typeof partitioned !== 'boolean') {
      throw new FellowError('app.invalid', 'session.partitioned in app.ts must be a boolean.')
    }
  }
  if (definition.trailingSlash !== undefined && definition.trailingSlash !== 'ignore' && definition.trailingSlash !== 'strip' && definition.trailingSlash !== 'add') {
    throw new FellowError('app.invalid', `trailingSlash in app.ts must be 'ignore', 'strip' or 'add', got ${String(definition.trailingSlash)}.`)
  }
  if (definition.operations !== undefined) {
    const problems = checkOperations(definition.operations)
    if (problems.length > 0) throw new FellowError('app.invalid', `app.ts declares operations that cannot be followed. ${problems.join('. ')}.`)
  }
  const idleTimeout = definition.server?.idleTimeout
  if (idleTimeout !== undefined && idleTimeout !== 0 && (!Number.isInteger(idleTimeout) || idleTimeout < 10 || idleTimeout > 255)) {
    throw new FellowError('app.invalid', `server.idleTimeout in app.ts must be 0 (no limit) or a whole number of seconds from 10 to 255, got ${String(idleTimeout)}.`)
  }
  registerApp(definition)
  await boot?.()
}

setRoleExpander((envelope) => buildIdentity({ subject: envelope.subject!, tenantId: envelope.tenantId, roles: envelope.roles, via: 'system' }))
