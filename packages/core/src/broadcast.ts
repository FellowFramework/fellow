import { resolveAuth } from './auth'
import { getContext, hasPermission, runWithContext, type Identity } from './context'
import { afterCommit } from './db'
import { FellowError, errors, toErrorBody } from './errors'
import { isModuleActive } from './lifecycle'
import { log } from './logger'
import { getApp } from './registry'
import { verifyTenant } from './tenants'

/**
 * A real-time channel. The name is `<module>.<resource>` and may hold `{param}` segments,
 * e.g. `records.document.{id}`. Subscribers are always scoped to their own tenant.
 */
export interface ChannelDefinition {
  name: string
  /** Permission needed to subscribe. Channels without one accept any authenticated identity of the tenant. */
  permission?: string
  /** Contextual check with the concrete parameters (e.g. "can this user see document 42?"). */
  authorize?: (context: { identity: Identity; params: Record<string, string> }) => boolean | Promise<boolean>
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
  const keys: string[] = []
  const pattern = definition.name
    .split('.')
    .map((part) => (part.startsWith('{') ? (keys.push(part.slice(1, -1)), '([A-Za-z0-9_-]{1,128})') : part.replace(/-/g, '\\-')))
    .join('\\.')
  channels.set(definition.name, { ...definition, regex: new RegExp(`^${pattern}$`), keys })
  return definition
}

export function listChannels(): ChannelDefinition[] {
  return [...channels.values()].map(({ name, permission }) => ({ name, permission }))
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

const topicOf = (tenantId: string, channel: string) => `fellow:broadcast:${tenantId}:${channel}`

/**
 * Publishes an event to the subscribers of a channel in the current tenant. Inside a transaction
 * it is sent only after commit, so clients never see data that was rolled back.
 * Broadcasts are notifications, not a delivery guarantee: clients reload state on reconnect.
 */
export async function broadcast(channel: string, event: string, data: unknown = null): Promise<void> {
  const tenantId = getContext()?.tenantId
  if (!tenantId) throw errors.tenantRequired()
  if (!matchChannel(channel)) throw new FellowError('broadcast.unknown_channel', `Channel "${channel}" is not defined.`, { status: 500 })
  const message: BroadcastMessage = { channel, event, data, id: crypto.randomUUID(), at: new Date().toISOString() }
  await afterCommit(() => getTransport().publish(topicOf(tenantId, channel), JSON.stringify(message)))
}

/** Subscribes in-process (tests, server-side consumers). Returns the unsubscribe function. */
export function subscribeBroadcast(tenantId: string, channel: string, listener: (message: BroadcastMessage) => void): Promise<() => Promise<void>> {
  return getTransport().subscribe(topicOf(tenantId, channel), (raw) => listener(JSON.parse(raw) as BroadcastMessage))
}

async function authorizeChannel(identity: Identity, name: string): Promise<void> {
  const found = matchChannel(name)
  if (!found) throw new FellowError('broadcast.unknown_channel', `Channel "${name}" is not defined.`, { status: 404 })
  const { channel, params } = found
  if (channel.permission && !hasPermission(identity, channel.permission)) throw errors.forbidden(channel.permission)
  if (getApp().moduleActivation && !(await isModuleActive(name.split('.')[0]!, identity.tenantId!))) {
    throw new FellowError('broadcast.unknown_channel', `Channel "${name}" is not defined.`, { status: 404 })
  }
  if (channel.authorize && !(await channel.authorize({ identity, params }))) throw errors.forbidden()
}

/**
 * Server-Sent Events endpoint: `GET /__fellow/events?channel=a&channel=b`.
 * Same authentication as routes (session cookie or bearer token); every channel is authorized
 * before the stream opens, and only the caller's tenant is ever subscribed.
 */
export async function eventStreamHandler(request: Request, options: { heartbeatMs?: number } = {}): Promise<Response> {
  const requestId = crypto.randomUUID()
  let unsubscribers: (() => Promise<void>)[] = []
  try {
    const { identity } = await resolveAuth(request)
    if (!identity) throw errors.unauthenticated()
    if (!identity.tenantId) throw errors.tenantRequired()
    const tenantId = identity.tenantId
    await runWithContext({ requestId, identity, tenantId, request }, async () => {
      await verifyTenant(tenantId, request, getApp().tenancy ?? {})
    })
    const names = [...new Set(new URL(request.url).searchParams.getAll('channel'))]
    if (names.length === 0 || names.length > 20) {
      throw new FellowError('broadcast.channels_invalid', 'Subscribe to between 1 and 20 channels.', { status: 400 })
    }
    for (const name of names) await authorizeChannel(identity, name)

    const encoder = new TextEncoder()
    let timer: ReturnType<typeof setInterval> | undefined
    const close = async () => {
      clearInterval(timer)
      const pending = unsubscribers
      unsubscribers = []
      await Promise.all(pending.map((unsubscribe) => unsubscribe().catch(() => undefined)))
    }
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text))
          } catch {
            void close()
          }
        }
        send(`retry: 3000\n: connected ${names.join(',')}\n\n`)
        for (const name of names) {
          unsubscribers.push(
            await subscribeBroadcast(tenantId, name, (message) => send(`id: ${message.id}\ndata: ${JSON.stringify(message)}\n\n`)),
          )
        }
        timer = setInterval(() => send(': ping\n\n'), options.heartbeatMs ?? 15_000)
        request.signal.addEventListener('abort', () => {
          void close()
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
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
    return Response.json(toErrorBody(error.status >= 500 ? new FellowError(error.code, error.message, { status: error.status }) : error, requestId), { status: error.status })
  }
}
