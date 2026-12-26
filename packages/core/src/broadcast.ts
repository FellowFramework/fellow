import { resolveAuth } from './auth'
import { clientIp } from './middleware'
import { assertAccess, getContext, runWithContext, type Identity } from './context'
import { afterCommit } from './db'
import { FellowError, errors, toErrorBody } from './errors'
import { answerHead } from './head'
import { isModuleActive } from './lifecycle'
import { log } from './logger'
import { NOTIFY_MAX_BYTES, listen, notify } from './notify'
import { openRedis, type RedisConnection } from './redis'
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

const CHANNEL_KEYS = new Set(['name', 'access', 'permission', 'authorize'])

export function defineChannel(definition: ChannelDefinition): ChannelDefinition {
  if (!/^[a-z][a-z0-9-]*(\.([a-z0-9-]+|\{[a-zA-Z]+\}))+$/.test(definition.name)) {
    throw new FellowError('broadcast.invalid_channel', `Channel name "${definition.name}" must be <module>.<resource>[.{param}].`)
  }
  // A permission written where it is not read (`access: { permission }`, the form of routes) would leave the channel open
  // to every member of the tenant, so anything unknown is refused instead of ignored.
  const access = definition.access as unknown
  if (access !== undefined && access !== 'tenant' && access !== 'public') {
    throw new FellowError('broadcast.invalid_access', `Channel "${definition.name}": access must be 'tenant' or 'public'. A permission goes beside it: defineChannel({ name, permission: 'module.entity.read' }).`)
  }
  const unknown = Object.keys(definition).filter((key) => !CHANNEL_KEYS.has(key))
  if (unknown.length > 0) {
    throw new FellowError('broadcast.unknown_option', `Channel "${definition.name}" has unknown option(s): ${unknown.join(', ')}. Use name, access, permission and authorize.`)
  }
  if (definition.permission !== undefined && (typeof definition.permission !== 'string' || definition.permission === '')) {
    throw new FellowError('broadcast.invalid_permission', `Channel "${definition.name}": permission must be a permission name.`)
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

/** Fan-out transport. Memory works in one process; PostgreSQL and Redis span processes and instances. */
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

const NOTIFY_CHANNEL = 'fellow_broadcast'

/** The NOTIFY payloads of one broadcast: the text itself, or numbered base64 parts when it passes PostgreSQL's limit. */
function encodeNotification(origin: string, topic: string, message: string): string[] {
  const whole = JSON.stringify([origin, topic, message])
  if (Buffer.byteLength(whole) <= NOTIFY_MAX_BYTES) return [whole]
  const bytes = Buffer.from(whole)
  const size = 5_700 // 7600 characters in base64: room for the header
  const id = crypto.randomUUID()
  const count = Math.ceil(bytes.length / size)
  return Array.from({ length: count }, (_, index) => JSON.stringify([origin, id, index, count, bytes.toString('base64', index * size, (index + 1) * size)]))
}

/**
 * `LISTEN`/`NOTIFY` on the application's own PostgreSQL: web instances and workers share channels with no other service.
 * Subscribers of the publishing process get the message directly, without waiting for the database. The listening
 * connection opens with the first subscription; a process that only publishes uses the pool.
 */
export function postgresTransport(): BroadcastTransport {
  const origin = crypto.randomUUID()
  const local = memoryTransport()
  let listening: ReturnType<typeof listen> | undefined
  // The parts of a message are sent by one statement, so they arrive in order and with nothing in between.
  let parts: { id: string; received: Buffer[] } | undefined
  const receive = (payload: string) => {
    const [from, ...rest] = JSON.parse(payload) as [string, ...unknown[]]
    if (from === origin) return
    if (rest.length === 2) return void local.publish(rest[0] as string, rest[1] as string)
    const [id, index, count, data] = rest as [string, number, number, string]
    if (index === 0) parts = { id, received: [] }
    if (parts?.id !== id || parts.received.length !== index) return void (parts = undefined)
    parts.received.push(Buffer.from(data, 'base64'))
    if (parts.received.length < count) return
    const whole = Buffer.concat(parts.received).toString()
    parts = undefined
    receive(whole)
  }
  const onNotify = (payload: string) => {
    try {
      receive(payload)
    } catch (cause) {
      log.warn('broadcast.invalid_notification', { error: cause })
    }
  }
  let ready = false
  const onReady = () => {
    parts = undefined
    // Messages sent while the connection was down are lost: browsers that reconnect run `onReconnect` and reload.
    if (ready) {
      log.warn('broadcast.relistened')
      closeEventStreams()
    }
    ready = true
  }
  return {
    async publish(topic, message) {
      await local.publish(topic, message)
      try {
        await notify(NOTIFY_CHANNEL, encodeNotification(origin, topic, message))
      } catch (cause) {
        // The data is already committed: a notification that fails must not fail the request.
        log.warn('broadcast.publish_failed', { error: cause })
      }
    },
    async subscribe(topic, listener) {
      const off = await local.subscribe(topic, listener)
      listening ??= listen(NOTIFY_CHANNEL, onNotify, onReady)
      try {
        await listening
      } catch (cause) {
        listening = undefined // the next subscription tries again
        log.warn('broadcast.listen_failed', { error: cause })
      }
      return off
    },
    async close() {
      const current = listening
      listening = undefined
      ready = false
      await (await current?.catch(() => undefined))?.unlisten()
    },
  }
}

/** Pub/sub of a server that speaks the Redis protocol (Redis, Valkey, KiviDB), on Bun's native client (one publisher and one subscriber connection per process). */
export function redisTransport(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): BroadcastTransport {
  const publisher = openRedis(url)
  let subscriber: RedisConnection | undefined
  const topics = new Map<string, { listeners: Set<(message: string) => void>; subscribed: Promise<unknown> }>()
  return {
    async publish(topic, message) {
      await publisher.use((client) => client.publish(topic, message))
    },
    async subscribe(topic, listener) {
      const { use } = (subscriber ??= openRedis(url, { subscriptions: true }))
      let entry = topics.get(topic)
      if (!entry) {
        const own = new Set<(message: string) => void>()
        // Bun keeps the function of a subscription that nobody could end, because the server was away, and calls it again
        // when the server is back: by then the listeners may be others, with a function of their own.
        const dispatch = (message: string) => {
          if (topics.get(topic)?.listeners === own) for (const receive of own) receive(message)
        }
        topics.set(topic, (entry = { listeners: own, subscribed: use((client) => client.subscribe(topic, dispatch)) }))
      }
      const { listeners, subscribed } = entry
      listeners.add(listener)
      try {
        await subscribed
      } catch (cause) {
        if (topics.get(topic) === entry) topics.delete(topic) // the next one tries again
        throw cause
      }
      return async () => {
        listeners.delete(listener)
        if (listeners.size > 0 || topics.get(topic) !== entry) return
        topics.delete(topic)
        await use((client) => client.unsubscribe(topic)).catch(() => undefined)
      }
    },
    async close() {
      publisher.close()
      subscriber?.close()
    },
  }
}

let transport: BroadcastTransport | undefined

/** Selects the transport. Default: `FELLOW_BROADCAST` (`postgres`, `redis` or `memory`), or PostgreSQL when `DATABASE_URL` is set. */
export function configureBroadcast(next: BroadcastTransport): void {
  transport = next
}

function getTransport(): BroadcastTransport {
  if (!transport) {
    const choice = process.env.FELLOW_BROADCAST || (process.env.DATABASE_URL ? 'postgres' : 'memory')
    if (choice === 'postgres') transport = postgresTransport()
    else if (choice === 'redis') transport = redisTransport()
    else if (choice === 'memory') transport = memoryTransport()
    else throw new FellowError('config.invalid', `FELLOW_BROADCAST must be postgres, redis or memory, got "${choice}".`)
  }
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

/** Closes the transport (its PostgreSQL or Redis connections). The next broadcast opens it again. */
export async function closeBroadcast(): Promise<void> {
  const current = transport
  transport = undefined
  await current?.close?.()
}

const openStreams = new Set<() => void>()
export const openStreamCount = (): number => openStreams.size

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
  assertAccess(identity, channel.permission ? { permission: channel.permission } : 'authenticated')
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

/** How long somebody who left, or lost a role, may go on hearing in a stream that was open. */
export const ASK_AGAIN_MS = 60_000

/**
 * Server-Sent Events endpoint: `GET /__fellow/events?channel=a&channel=b`.
 * Tenant channels require authentication (session cookie or bearer token) and subscribe only to the caller's tenant;
 * public channels (`access: 'public'`) authorize unauthenticated visitors through their `authorize` callback.
 * While the stream is open, who is listening is asked again every minute, as another request would, and the stream ends
 * when they may not any more.
 */
export async function eventStreamHandler(request: Request, options: { heartbeatMs?: number; askAgainMs?: number; ip?: string } = {}): Promise<Response> {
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

    const mayStillListen = async (): Promise<boolean> => {
      try {
        // A page that is only open is not somebody using it.
        const now = await resolveAuth(request, { ip, seen: false })
        const verified = new Set<string>()
        for (const { name, scope } of subscriptions) if ((await authorizeSubscription(now.identity, name, request, requestId, verified)).scope !== scope) return false
        return true
      } catch (cause) {
        // A database that did not answer says nothing about the person: the next minute asks again.
        return !(cause instanceof FellowError && cause.status < 500)
      }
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
        try {
          for (const sub of subscriptions) {
            unsubscribers.push(
              await subscribeBroadcast(sub.scope, sub.name, (message) => send(`id: ${message.id}\ndata: ${JSON.stringify(message)}\n\n`)),
            )
          }
        } catch (cause) {
          await close() // the browser hears that the stream broke, and connects again
          throw cause
        }
        let asked = performance.now()
        timer = setInterval(() => {
          send(': ping\n\n')
          if (!identity || performance.now() - asked < (options.askAgainMs ?? ASK_AGAIN_MS)) return
          asked = performance.now()
          void mayStillListen().then((may) => {
            if (!may) end()
          })
        }, options.heartbeatMs ?? HEARTBEAT_MS)
        request.signal.addEventListener('abort', end)
        // It ended while the subscriptions were still opening.
        if (!openStreams.has(end)) await close()
      },
      cancel: close,
    })
    return answerHead(request, new Response(stream, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' },
    }))
  } catch (cause) {
    await Promise.all(unsubscribers.map((unsubscribe) => unsubscribe()))
    const error = cause instanceof FellowError ? cause : new FellowError('internal.error', 'An unexpected error occurred.', { cause })
    if (error.status >= 500) log.error('broadcast.stream_failed', { requestId, message: error.message })
    return Response.json(toErrorBody(error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error, requestId), { status: error.status, headers: error.headers })
  }
}
