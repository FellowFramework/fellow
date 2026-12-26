import { currentTraceparent } from './telemetry'
import { AsyncLocalStorage } from 'node:async_hooks'
import { FellowError, errors } from './errors'

export interface Identity {
  /** Stable subject identifier (user or service). */
  subject: string
  /** Tenant the identity is bound to. Comes from a verified credential, never from client input. */
  tenantId: string | null
  /** Effective permissions: explicit grants plus those derived from roles. Supports `*` and `prefix.*`. */
  permissions: string[]
  /** Roles declared by module manifests (`<module>.<role>`). */
  roles?: string[]
  /** How the identity was authenticated. */
  via?: 'token' | 'session' | 'test' | 'system'
  /** Optional display name, never used for authorization. */
  name?: string
  /** Enters only where the contract names a permission: `access: 'authenticated'` answers 403. */
  permissionsOnly?: boolean
  /** When the person signed in, and how. Only of a session. */
  signIn?: { at: Date; method?: string }
}

export interface SessionInfo {
  id: string
  csrf: string
}

export interface ExecutionContext {
  requestId: string
  identity: Identity | null
  tenantId: string | null
  /** Active database transaction, if any (opaque to callers). */
  tx?: unknown
  /** Callbacks run once the active transaction commits (see `afterCommit`). */
  afterCommit?: (() => unknown)[]
  /** Adds one of the last statements of the active transaction. One that fails undoes it. False when it is too late. */
  beforeCommit?: (write: () => Promise<unknown>) => boolean
  /** Current HTTP request, when running inside one. */
  request?: Request
  /** Headers appended to the HTTP response (cookies, cache control). */
  responseHeaders?: Headers
  /** Headers that take the place of the ones of the response (see `setResponseHeader`). */
  ownHeaders?: Headers
  /** Redirect status set by `redirect()` inside a route handler. */
  redirectStatus?: 301 | 302 | 303 | 307 | 308
  /** Session attached to the request, when authenticated by cookie. */
  session?: SessionInfo
}

interface Running {
  context: ExecutionContext
  /** Transactions this work was called from and does not belong to. */
  outer: number
}

const storage = new AsyncLocalStorage<Running>()

export function runWithContext<T>(context: ExecutionContext, fn: () => T): T {
  const caller = storage.getStore()
  return storage.run({ context, outer: (caller?.outer ?? 0) + (caller?.context.tx && caller.context.tx !== context.tx ? 1 : 0) }, fn)
}

export function getContext(): ExecutionContext | undefined {
  return storage.getStore()?.context
}

/** @internal Transactions open around this code, its own among them: each keeps a connection until it ends (see `getPool`). */
export function openTransactions(): number {
  const running = storage.getStore()
  return running ? running.outer + (running.context.tx ? 1 : 0) : 0
}

/**
 * Runs `fn` bound to a tenant outside of an HTTP request (tests, jobs, scripts).
 * The caller is responsible for having validated the tenant.
 */
export function runAsTenant<T>(tenantId: string, fn: () => T, identity: Identity | null = null): T {
  const parent = getContext()
  return runWithContext({ requestId: parent?.requestId ?? crypto.randomUUID(), identity, tenantId }, fn)
}

/** Returns the validated tenant id of the current execution or throws `tenant.required`. */
export function useTenant(): string {
  const tenantId = getContext()?.tenantId
  if (!tenantId) throw errors.tenantRequired()
  return tenantId
}

/** Returns the authenticated identity of the current execution or throws `auth.unauthenticated`. */
export function useIdentity(): Identity {
  const identity = getContext()?.identity
  if (!identity) throw errors.unauthenticated()
  return identity
}

export function hasPermission(identity: Identity, permission: string): boolean {
  return identity.permissions.some(
    (granted) =>
      granted === '*' || granted === permission || (granted.endsWith('.*') && permission.startsWith(granted.slice(0, -1))),
  )
}

/** Refuses whoever the `access` of a contract does not let in. */
export function assertAccess(identity: Identity | null, access: 'public' | 'authenticated' | { permission: string }): void {
  if (access === 'public') return
  if (!identity) throw errors.unauthenticated()
  if (access === 'authenticated') {
    if (identity.permissionsOnly) throw errors.forbidden()
  } else if (!hasPermission(identity, access.permission)) throw errors.forbidden(access.permission)
}

/**
 * Appends a header to the current HTTP response: for the ones that are a list, such as `set-cookie` and `vary`. No-op outside
 * a request.
 */
export function appendResponseHeader(name: string, value: string): void {
  getContext()?.responseHeaders?.append(name, value)
}

/**
 * Sets a header of the current HTTP response, in the place of the one Fellow sends or an earlier call wrote: the
 * `content-security-policy` or the `cache-control` of one route. It is about the answer of the handler, so an error, thrown
 * or returned, goes out without it. No-op outside a request.
 */
export function setResponseHeader(name: string, value: string): void {
  if (name.toLowerCase() === 'set-cookie') throw new FellowError('response.cookie_is_a_list', 'Setting `set-cookie` would take out the cookies already in the response, the session among them. Use appendResponseHeader().')
  getContext()?.ownHeaders?.set(name, value)
}

/**
 * Sets an HTTP redirect (`Location` header + 3xx status) on the current route response and returns `null`.
 * Pairs naturally with `output: z.null()` (e.g. OIDC login/callback routes).
 */
export function redirect(location: string, status: 301 | 302 | 303 | 307 | 308 = 302): null {
  const store = getContext()
  if (store) {
    store.responseHeaders?.set('location', location)
    store.redirectStatus = status
  }
  return null
}

/**
 * Serializable snapshot of the execution context, carried by jobs, outbox messages and workflow steps
 * so that background work runs in the tenant (and on behalf of the subject) that started it.
 */
export interface ContextEnvelope {
  tenantId: string | null
  subject: string | null
  roles: string[]
  /** Correlates background work with the request that caused it. */
  requestId: string
  /** W3C trace context, so background work continues the trace of its cause. */
  traceparent?: string
}

export function captureContext(): ContextEnvelope {
  const context = getContext()
  return {
    tenantId: context?.tenantId ?? context?.identity?.tenantId ?? null,
    subject: context?.identity?.subject ?? null,
    roles: context?.identity?.roles ?? [],
    requestId: context?.requestId ?? crypto.randomUUID(),
    ...(currentTraceparent() && { traceparent: currentTraceparent() }),
  }
}

/** Identity of background work: roles from the envelope, permissions rebuilt from the current role definitions. */
export function envelopeIdentity(envelope: ContextEnvelope): Identity | null {
  return envelope.subject ? { ...expandRoles(envelope), via: 'system' } : null
}

let expandRoles: (envelope: ContextEnvelope) => Identity = (envelope) => ({ subject: envelope.subject!, tenantId: envelope.tenantId, roles: envelope.roles, permissions: [] })

/** @internal The registry installs role expansion here (avoids an import cycle). */
export function setRoleExpander(fn: (envelope: ContextEnvelope) => Identity): void {
  expandRoles = fn
}

/**
 * Runs `fn` in the context described by an envelope. Permissions are not trusted from the envelope:
 * `resolveIdentity` rebuilds them (normally from the roles, with the current role definitions).
 */
export function runWithEnvelope<T>(envelope: ContextEnvelope, fn: () => T, resolveIdentity: (envelope: ContextEnvelope) => Identity | null = envelopeIdentity): T {
  return runWithContext({ requestId: envelope.requestId, tenantId: envelope.tenantId, identity: resolveIdentity(envelope) }, fn)
}
