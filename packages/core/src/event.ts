import type { z } from 'zod'
import { getContext } from './context'
import type { EventDefinition } from './event-definition'
import { errors } from './errors'
import { isModuleActive } from './lifecycle'
import { getApp } from './registry'


type Subscriber<S extends z.ZodType> = (payload: z.output<S>) => Promise<void> | void

interface Registration {
  subscriber: Subscriber<z.ZodType>
  /** Module whose listener registered it (set while the module's listeners are loaded). */
  module: string | null
  /** Durable consumers are delivered through the outbox by workers, with retries; in-process ones run inline. */
  durable: string | null
}

export interface ListenOptions {
  /**
   * Name of a durable consumer (`<module>.<purpose>`, e.g. `records.index-document`). The event is
   * recorded in the emitter's transaction and delivered by a worker, at least once, with retries and
   * dead-letter. Make the handler idempotent (`once()` helps).
   */
  durable?: string
}

const subscribers = new Map<string, Registration[]>()
let registeringModule: string | null = null

/** @internal Module whose runtime files (listeners, jobs, workflows, schedules) are being loaded. */
export function currentRegisteringModule(): string | null {
  return registeringModule
}

/**
 * Loads a module's listeners with the module recorded on each subscription, so events are not
 * delivered to modules that are inactive for the tenant. Used by the boot code and the test app.
 */
export async function loadModuleListeners(module: string, load: () => Promise<unknown>): Promise<void> {
  registeringModule = module
  try {
    await load()
  } finally {
    registeringModule = null
  }
}


export function onEvent<S extends z.ZodType>(event: EventDefinition<S>, subscriber: Subscriber<S>, options: ListenOptions = {}): void {
  const key = `${event.name}@${event.version}`
  const registration = { subscriber: subscriber as Subscriber<z.ZodType>, module: registeringModule ?? options.durable?.split('.')[0] ?? null, durable: options.durable ?? null }
  subscribers.set(key, [...(subscribers.get(key) ?? []).filter((entry) => !options.durable || entry.durable !== options.durable), registration])
  if (options.durable) consumers.set(options.durable, { key, registration })
}

const consumers = new Map<string, { key: string; registration: Registration }>()

/** @internal Durable consumer by name (used by the delivery job). */
export function durableConsumer(name: string): Registration | undefined {
  return consumers.get(name)?.registration
}

type OutboxWriter = (event: { id: string; name: string; version: number; payload: unknown }, consumers: string[]) => Promise<void>
let outbox: OutboxWriter | null = null

/** @internal Installed by the queue module: records the event and its deliveries in the current transaction. */
export function setOutboxWriter(writer: OutboxWriter): void {
  outbox = writer
}

/**
 * Validates and dispatches an event to in-process subscribers, inside the caller's
 * execution context (tenant and transaction included).
 *
 * PROVISIONAL: delivery is synchronous and not durable. The transactional outbox
 * (see `fellow docs operations`) replaces the transport without changing this contract.
 */
export async function emitEvent<S extends z.ZodType>(event: EventDefinition<S>, payload: z.input<S>): Promise<void> {
  const parsed = event.payload.safeParse(payload)
  if (!parsed.success) throw errors.validation(`event ${event.name}`, parsed.error.issues)
  const context = getContext()
  const tenantId = context?.tenantId ?? context?.identity?.tenantId
  const checkModules = getApp().moduleActivation && tenantId
  const registrations = subscribers.get(`${event.name}@${event.version}`) ?? []
  const durable = registrations.filter((entry) => entry.durable).map((entry) => entry.durable!)
  if (durable.length > 0) {
    if (!outbox) throw new Error('Durable event consumers need the queue module (import @fellowframework/core).')
    await outbox({ id: crypto.randomUUID(), name: event.name, version: event.version, payload: parsed.data }, durable)
  }
  for (const { subscriber, module, durable: isDurable } of registrations) {
    if (isDurable) continue
    if (checkModules && module && !(await isModuleActive(module, tenantId))) continue
    await subscriber(parsed.data)
  }
}

export { defineEvent, type EventDefinition } from './event-definition'
