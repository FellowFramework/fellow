import { resolveAuth } from './auth'
import { clientIp } from './middleware'
import { getContext, hasPermission, runWithContext, type Identity } from './context'
import { afterCommit } from './db'
import { FellowError, errors, toErrorBody } from './errors'
import { isModuleActive } from './lifecycle'
import { log } from './logger'
import { getApp } from './registry'
import { verifyTenant } from './tenants'

export type ChannelAuthorizeResult = boolean | { tenantId: string }

/**
 * A real-time channel. The name is `<module>.<resource>` and may hold `{param}` segments,
 * e.g. `records.document.{id}`. Tenant channels (the default) are always scoped to the caller's tenant.
 * Public channels (`access: 'public'`) allow unauthenticated subscribers (e.g. a waiting room) and
 * MUST declare `authorize`, returning either `{ tenantId }` (to listen to tenant-scoped broadcasts)
 * or `true` (to listen to global public broadcasts).
 */
export interface ChannelDefinition {
  name: string
  /** `'tenant'` (default): requires an authenticated identity bound to a tenant. `'public'`: allows unauthenticated callers authorized by `authorize`. */
  access?: 'tenant' | 'public'
  /** Permission needed to subscribe (tenant channels only). */
  permission?: string
  /** Contextual check with the concrete parameters (e.g. "can this user see document 42?" or "is this guest token valid?"). */
  authorize?: (context: { identity: Identity | null; params: Record<string, string>; request?: Request }) => ChannelAuthorizeResult | Promise<ChannelAuthorizeResult>
}

interface CompiledChannel extends ChannelDefinition {
  regex: RegExp
  keys: string[]
}

const channels = new Map<string, CompiledChannel>()

export function defineChannel(definition: ChannelDefinition): ChannelDefinition {
  if (!/^[a-z][a-z0-9-]*(\.([a-z0-9-]+|\{[a-zA-Z]+\}))+$/.test(definition.name)) {
    throw new FellowError('broadcast.invalid_channel', `Channel name "${definition.name}" must be <module>.<resource>[.{param}].`)
  }
  if (definition.access === 'public') {
    if (!definition.authorize) {
      throw new FellowError('broadcast.public_requires_authorize', `Public channel "${definition.name}" must declare an authorize callback.`)
    }
    if (definition.permission) {
      throw new FellowError('broadcast.public_has_no_permission', `Public channel "${definition.name}" cannot require a permission (there may be no authenticated identity).`)
    }
  }
  const keys: string[] = []
  const pattern = definition.name
    .split('.')
    .map((part) => (part.startsWith('{') ? (keys.push(part.slice(1, -1)), '([A-Za-z0-9_-]{1,128})') : part.replace(/-/g, '\\-')))
    .join('\\.')
  channels.set(definition.name, { ...definition, regex: new RegExp(`^${pattern}$`), keys })
  return definition
}

export function listChannels(): ChannelDefinition[] {
  return [...channels.values()].map(({ name, access, permission }) => ({ name, ...(access && { access }), ...(permission && { permission }) }))
}

/** Clears channels (tests). */
export function resetChannels(): void {
  channels.clear()
}

function matchChannel(name: string): { channel: CompiledChannel; params: Record<string, string> } | null {
  for (const channel of channels.values()) {
    const found = channel.regex.exec(name)
    if (found) return { channel, params: Object.fromEntries(channel.keys.map((key, index) => [key, found[index + 1]!])) }
  }
  return null
}

export interface BroadcastMessage {
  channel: string
  event: string
  data: unknown
  id: string
  at: string
}

/** Fan-out transport. Memory works in one process; Redis pub/sub spans instances. */
export interface BroadcastTransport {
  publish(topic: string, message: string): Promise<void>
  subscribe(topic: string, listener: (message: string) => void): Promise<() => Promise<void>>
  close?(): Promise<void>
}

export function memoryTransport(): BroadcastTransport {
  const listeners = new Map<string, Set<(message: string) => void>>()
  return {
    async publish(topic, message) {
      for (const listener of listeners.get(topic) ?? []) listener(message)
    },
    async subscribe(topic, listener) {
      const set = listeners.get(topic) ?? new Set()
      set.add(listener)
      listeners.set(topic, set)
      return async () => void set.delete(listener)
    },
  }
}

/** Redis pub/sub on Bun's native client (one publisher and one subscriber connection per process). */
export function redisTransport(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): BroadcastTransport {
  const publisher = new Bun.RedisClient(url)
  let subscriber: Bun.RedisClient | undefined
  const listeners = new Map<string, Set<(message: string) => void>>()
  const dispatch = (message: string, topic: string) => {
    for (const listener of listeners.get(topic) ?? []) listener(message)
  }
  return {
    async publish(topic, message) {
      await publisher.publish(topic, message)
    },
    async subscribe(topic, listener) {
      subscriber ??= await publisher.duplicate()
      let set = listeners.get(topic)
      if (!set) {
        set = new Set()
        listeners.set(topic, set)
        await subscriber.subscribe(topic, dispatch)
      }
      set.add(listener)
      return async () => {
        set.delete(listener)
        if (set.size === 0) {
          listeners.delete(topic)
          await subscriber?.unsubscribe(topic).catch(() => undefined)
        }
      }
    },
    async close() {
      publisher.close()
      subscriber?.close()
    },
  }
}

let transport: BroadcastTransport | undefined

/** Selects the transport. Default: `FELLOW_BROADCAST=redis` uses REDIS_URL, otherwise memory. */
export function configureBroadcast(next: BroadcastTransport): void {
  transport = next
}

function getTransport(): BroadcastTransport {
  transport ??= process.env.FELLOW_BROADCAST === 'redis' ? redisTransport() : memoryTransport()
  return transport
}

const topicOf = (scope: string, channel: string) => `fellow:broadcast:${scope}:${channel}`

/**
 * Publishes an event to the subscribers of a channel. Inside a tenant context it targets that tenant;
 * outside a tenant context it targets the global `'public'` scope only when the channel is `access: 'public'`.
 * Inside a transaction it is sent only after commit, so clients never see data that was rolled back.
 * Broadcasts are notifications, not a delivery guarantee: clients reload state on reconnect.
 */
export async function broadcast(channel: string, event: string, data: unknown = null): Promise<void> {
  const found = matchChannel(channel)
  if (!found) throw new FellowError('broadcast.unknown_channel', `Channel "${channel}" is not defined.`, { status: 500 })
  const tenantId = getContext()?.tenantId
  const scope = tenantId ?? (found.channel.access === 'public' ? 'public' : null)
  if (!scope) throw errors.tenantRequired()
  const message: BroadcastMessage = { channel, event, data, id: crypto.randomUUID(), at: new Date().toISOString() }
  await afterCommit(() => getTransport().publish(topicOf(scope, channel), JSON.stringify(message)))
}

/** Closes the transport (the Redis connections). The next broadcast opens it again. */
export async function closeBroadcast(): Promise<void> {
  const current = transport
  transport = undefined
  await current?.close?.()
}

const openStreams = new Set<() => void>()

/**
 * Ends every open event stream, so a server that is shutting down does not wait for browsers that never hang up.
 * `EventSource` reconnects on its own, to an instance that is still listening.
 */
export function closeEventStreams(): void {
  for (const end of [...openStreams]) end()
}

/** Subscribes in-process (tests, server-side consumers). Returns the unsubscribe function. */
export function subscribeBroadcast(scope: string, channel: string, listener: (message: BroadcastMessage) => void): Promise<() => Promise<void>> {
  return getTransport().subscribe(topicOf(scope, channel), (raw) => listener(JSON.parse(raw) as BroadcastMessage))
}

async function authorizeSubscription(
  identity: Identity | null,
  name: string,
  request: Request,
  requestId: string,
  verifiedTenants: Set<string>,
): Promise<{ scope: string; name: string }> {
  const found = matchChannel(name)
  if (!found) throw new FellowError('broadcast.unknown_channel', `Channel "${name}" is not defined.`, { status: 404 })
  const { channel, params } = found

  const ensureTenantVerified = async (tenantId: string) => {
    if (verifiedTenants.has(tenantId)) return
    await runWithContext({ requestId, identity, tenantId, request }, async () => {
      await verifyTenant(tenantId, request, getApp().tenancy ?? {})
    })
    verifiedTenants.add(tenantId)
  }

  if (channel.access === 'public') {
    const decision = await channel.authorize!({ identity, params, request })
    if (!decision) throw errors.forbidden()
    if (typeof decision === 'object' && decision.tenantId) {
      await ensureTenantVerified(decision.tenantId)
      if (getApp().moduleActivation && !(await isModuleActive(name.split('.')[0]!, decision.tenantId))) {
        throw new FellowError('broadcast.unknown_channel', `Channel "${name}" is not defined.`, { status: 404 })
      }
      return { scope: decision.tenantId, name }
    }
    return { scope: 'public', name }
  }

  if (!identity) throw errors.unauthenticated()
  if (!identity.tenantId) throw errors.tenantRequired()
  await ensureTenantVerified(identity.tenantId)
  if (channel.permission && !hasPermission(identity, channel.permission)) throw errors.forbidden(channel.permission)
  if (getApp().moduleActivation && !(await isModuleActive(name.split('.')[0]!, identity.tenantId))) {
    throw new FellowError('broadcast.unknown_channel', `Channel "${name}" is not defined.`, { status: 404 })
  }
  if (channel.authorize && !(await channel.authorize({ identity, params, request }))) throw errors.forbidden()
  return { scope: identity.tenantId, name }
}

/**
 * Interval of the `: ping` comment on an open event stream. Bun.serve closes a connection idle for 10 s (its default
 * `idleTimeout`), and so would proxies with short read timeouts: a pulse below that keeps channels open, so nothing
 * published is lost to a reconnect.
 */
export const HEARTBEAT_MS = 5_000

/**
 * Server-Sent Events endpoint: `GET /__fellow/events?channel=a&channel=b`.
 * Tenant channels require authentication (session cookie or bearer token) and subscribe only to the caller's tenant;
 * public channels (`access: 'public'`) authorize unauthenticated visitors through their `authorize` callback.
 */
export async function eventStreamHandler(request: Request, options: { heartbeatMs?: number; ip?: string } = {}): Promise<Response> {
  const requestId = crypto.randomUUID()
  let unsubscribers: (() => Promise<void>)[] = []
  try {
    const names = [...new Set(new URL(request.url).searchParams.getAll('channel'))]
    const hasAuthHeader = request.headers.has('authorization')
    const hasSessionCookie = request.headers.get('cookie')?.includes('fellow_session=') ?? false
    const ip = clientIp(request, options.ip ?? (request as Request & { ip?: string }).ip)
    const { identity } = hasAuthHeader || hasSessionCookie ? await resolveAuth(request, { ip }) : { identity: null }

    if (names.length === 0 || names.length > 20) {
      // Preserve 401 when an unauthenticated caller hits /__fellow/events with no channels.
      if (!identity && names.length === 0) throw errors.unauthenticated()
      throw new FellowError('broadcast.channels_invalid', 'Subscribe to between 1 and 20 channels.', { status: 400 })
    }

    const verifiedTenants = new Set<string>()
    const subscriptions: { scope: string; name: string }[] = []
    for (const name of names) {
      subscriptions.push(await authorizeSubscription(identity, name, request, requestId, verifiedTenants))
    }

    const encoder = new TextEncoder()
    let timer: ReturnType<typeof setInterval> | undefined
    let end = () => {}
    const close = async () => {
      openStreams.delete(end)
      clearInterval(timer)
      const pending = unsubscribers
      unsubscribers = []
      await Promise.all(pending.map((unsubscribe) => unsubscribe().catch(() => undefined)))
    }
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        end = () => {
          void close()
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
        openStreams.add(end)
        const send = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text))
          } catch {
            void close()
          }
        }
        send(`retry: 3000\n: connected ${names.join(',')}\n\n`)
        for (const sub of subscriptions) {
          unsubscribers.push(
            await subscribeBroadcast(sub.scope, sub.name, (message) => send(`id: ${message.id}\ndata: ${JSON.stringify(message)}\n\n`)),
          )
        }
        timer = setInterval(() => send(': ping\n\n'), options.heartbeatMs ?? HEARTBEAT_MS)
        request.signal.addEventListener('abort', end)
        // It ended while the subscriptions were still opening.
        if (!openStreams.has(end)) await close()
      },
      cancel: close,
    })
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' },
    })
  } catch (cause) {
    await Promise.all(unsubscribers.map((unsubscribe) => unsubscribe()))
    const error = cause instanceof FellowError ? cause : new FellowError('internal.error', 'An unexpected error occurred.', { cause })
    if (error.status >= 500) log.error('broadcast.stream_failed', { requestId, message: error.message })
    return Response.json(toErrorBody(error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error, requestId), { status: error.status, headers: error.headers })
  }
}
