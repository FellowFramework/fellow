import { safeFetch } from './net'
import { log } from './logger'
import type { z } from 'zod'
import { getContext } from './context'
import { errors } from './errors'
import { sql } from './db'

export interface Recipient {
  /** Identity subject the notification belongs to. */
  subject: string
  email?: string
  phone?: string
  name?: string
}

export interface MailMessage {
  subject: string
  text: string
  html?: string
}

export interface DatabaseMessage {
  title: string
  body?: string
  data?: Record<string, unknown>
}

export interface TextMessage {
  text: string
}

export interface ChannelMessages {
  mail: MailMessage
  database: DatabaseMessage
  sms: TextMessage
  whatsapp: TextMessage
}

export type ChannelName = keyof ChannelMessages

export interface NotificationDefinition<S extends z.ZodType, C extends ChannelName = ChannelName> {
  /** `<module>.<entity>.<event>`, e.g. `records.document.assigned`. */
  name: string
  payload: S
  /** One renderer per channel the notification is sent through. */
  channels: { [K in C]: (payload: z.output<S>, recipient: Recipient) => ChannelMessages[K] }
}

export interface Delivery {
  channel: ChannelName
  notification: string
  recipient: Recipient
  tenantId: string | null
  message: unknown
}

export interface Channel {
  send(delivery: Delivery): Promise<void>
}

export function defineNotification<S extends z.ZodType, C extends ChannelName>(definition: NotificationDefinition<S, C>): NotificationDefinition<S, C> {
  return definition
}

// ── Channels ───────────────────────────────────────────────────────────────

/** Writes deliveries to the structured log. Default for every channel in development. */
export function logChannel(): Channel {
  return {
    async send(delivery) {
      log.info('notification', { channel: delivery.channel, notification: delivery.notification, recipient: delivery.recipient.subject, message: delivery.message })
    },
  }
}

/** Keeps deliveries in memory. For tests: `memoryChannel().sent`. */
export function memoryChannel(): Channel & { sent: Delivery[] } {
  const sent: Delivery[] = []
  return { sent, send: async (delivery) => void sent.push(delivery) }
}

/** In-app notifications stored in `fellow_notifications`, isolated per tenant by RLS. */
export function databaseChannel(): Channel {
  return {
    async send(delivery) {
      const message = delivery.message as DatabaseMessage
      if (!delivery.tenantId) throw errors.tenantRequired()
      await sql`
        insert into fellow_notifications (tenant_id, recipient, name, title, body, data)
        values (${delivery.tenantId}, ${delivery.recipient.subject}, ${delivery.notification}, ${message.title}, ${message.body ?? null}, ${message.data ?? {}})`
    },
  }
}

/** E-mail over SMTP with nodemailer. `url` like `smtp://user:pass@host:587`. */
export function smtpChannel(options: { url: string; from: string }): Channel {
  let transport: Promise<{ sendMail(message: object): Promise<unknown> }> | undefined
  return {
    async send(delivery) {
      if (!delivery.recipient.email) return
      transport ??= import('nodemailer').then((nodemailer) => nodemailer.createTransport(options.url))
      const message = delivery.message as MailMessage
      await (await transport).sendMail({ from: options.from, to: delivery.recipient.email, subject: message.subject, text: message.text, html: message.html })
    },
  }
}

/**
 * Generic HTTP channel for SMS and WhatsApp gateways: POSTs `{ to, text, notification }` as JSON.
 * Adapt providers with `transform`.
 */
export function webhookChannel(options: {
  url: string
  headers?: Record<string, string>
  transform?: (delivery: Delivery) => unknown
  /** Hosts allowed to resolve to private addresses (an internal gateway). Others are blocked (SSRF). */
  allowHosts?: string[]
}): Channel {
  return {
    async send(delivery) {
      if (!delivery.recipient.phone) return
      const body = options.transform?.(delivery) ?? { to: delivery.recipient.phone, text: (delivery.message as TextMessage).text, notification: delivery.notification }
      const response = await safeFetch(options.url, { allowHosts: options.allowHosts, method: 'POST', headers: { 'content-type': 'application/json', ...options.headers }, body: JSON.stringify(body) })
      if (!response.ok) throw new Error(`Webhook channel responded ${response.status}`)
    },
  }
}

const channels: Partial<Record<ChannelName, Channel>> = {}

/** Configures channels. Channels left unconfigured fall back to the log channel. */
export function configureNotifications(config: Partial<Record<ChannelName, Channel>>): void {
  Object.assign(channels, config)
}

export function resetNotifications(): void {
  for (const key of Object.keys(channels)) delete channels[key as ChannelName]
}

/** Recorded results of a `notify` call, one per channel. */
export interface NotifyResult {
  channel: ChannelName
  ok: boolean
  error?: string
}

/**
 * Sends a notification through each of its channels. The payload is validated first.
 * A failing channel does not stop the others; failures are returned and logged.
 *
 * PROVISIONAL: delivery is synchronous. The durable queue will make it asynchronous with retries.
 */
export async function notify<S extends z.ZodType, C extends ChannelName>(
  recipient: Recipient,
  notification: NotificationDefinition<S, C>,
  payload: z.input<S>,
): Promise<NotifyResult[]> {
  const parsed = notification.payload.safeParse(payload)
  if (!parsed.success) throw errors.validation(`notification ${notification.name}`, parsed.error.issues)
  const tenantId = getContext()?.tenantId ?? null
  const results: NotifyResult[] = []
  for (const [channel, render] of Object.entries(notification.channels) as [C, (p: unknown, r: Recipient) => unknown][]) {
    try {
      const message = render(parsed.data, recipient)
      await (channels[channel] ?? logChannel()).send({ channel, notification: notification.name, recipient, tenantId, message })
      results.push({ channel, ok: true })
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      log.error('notification.failed', { notification: notification.name, channel, error })
      results.push({ channel, ok: false, error })
    }
  }
  return results
}

export interface StoredNotification {
  id: string
  name: string
  title: string
  body: string | null
  data: Record<string, unknown>
  read_at: Date | null
  created_at: Date
}

/** In-app notifications of a recipient in the current tenant, newest first. */
export function listNotifications(subject: string, options: { unreadOnly?: boolean; limit?: number } = {}): Promise<StoredNotification[]> {
  return sql<StoredNotification>`
    select id, name, title, body, data, read_at, created_at from fellow_notifications
    where recipient = ${subject} and (${!options.unreadOnly} or read_at is null)
    order by created_at desc limit ${options.limit ?? 50}`
}

export async function markNotificationRead(subject: string, id: string): Promise<boolean> {
  const rows = await sql`update fellow_notifications set read_at = now() where id = ${id} and recipient = ${subject} and read_at is null returning 1`
  return rows.length > 0
}
