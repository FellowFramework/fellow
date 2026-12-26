import { safeFetch } from './net'
import { log } from './logger'
import type { z } from 'zod'
import { getContext } from './context'
import { FellowError, errors } from './errors'
import { sql } from './db'
import { isProduction } from './config'

export interface Recipient {
  /** Identity subject the notification belongs to. */
  subject: string
  email?: string
  phone?: string
  name?: string
}

/** A file attached to an e-mail. A calendar invitation is an `.ics` file with a `text/calendar; method=...` type. */
export interface MailAttachment {
  filename: string
  content: string | Uint8Array
  /** MIME type. Default: guessed from the file name. */
  contentType?: string
  /** Shows an image inside `html` instead of beside the message: with `contentId: 'logo'`, write `<img src="cid:logo">`. */
  contentId?: string
}

export interface MailMessage {
  subject: string
  text: string
  html?: string
  /** Where replies go, such as the person who triggered the message: `ana@example.com` or `Ana <ana@example.com>`. */
  replyTo?: string
  /** Sender of this message (`Name <address>` or an address). Default: the channel's `from`. Your mail provider must accept it. */
  from?: string
  /** Extra headers, such as `{ 'X-SES-CONFIGURATION-SET': 'tracking' }`. Names are header tokens; values one line. */
  headers?: Record<string, string>
  attachments?: MailAttachment[]
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
/** Headers the message builds itself: setting them through `headers` would duplicate or contradict them. */
const MANAGED_HEADERS = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'reply-to', 'content-type', 'content-transfer-encoding', 'mime-version'])

/**
 * Rejects the optional mail fields a channel could not send as given: a line break in an address or header value
 * (nodemailer folds it into a garbled address such as `"ana@x.test Bcc":evil@x.test`, and a channel of your own might
 * pass it on as a new header), header names that are not tokens, and headers the message sets itself. The subject
 * is not checked: nodemailer folds its line breaks into spaces, as it always has.
 */
export function checkMailMessage(message: MailMessage): void {
  const oneLine = (field: string, value: string | undefined) => {
    if (value !== undefined && /[\r\n]/.test(value)) throw new FellowError('notification.invalid_mail', `Mail ${field} must be a single line.`)
  }
  oneLine('replyTo', message.replyTo)
  oneLine('from', message.from)
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (!HEADER_NAME.test(name)) throw new FellowError('notification.invalid_mail', `Mail header name "${name}" is not a valid header name.`)
    if (MANAGED_HEADERS.has(name.toLowerCase())) throw new FellowError('notification.invalid_mail', `Mail header "${name}" is set by the message itself: use ${name.toLowerCase() === 'reply-to' ? 'replyTo' : name.toLowerCase() === 'from' ? 'from' : 'the message fields'}.`)
    oneLine(`header "${name}"`, value)
  }
  for (const attachment of message.attachments ?? []) {
    if (!attachment.filename || /[\r\n/\\]/.test(attachment.filename)) throw new FellowError('notification.invalid_mail', `Mail attachment name "${attachment.filename}" must be a file name without path or line breaks.`)
    oneLine(`attachment "${attachment.filename}" type`, attachment.contentType)
    if (attachment.contentId !== undefined && !/^[^\s<>]+$/.test(attachment.contentId)) throw new FellowError('notification.invalid_mail', `Mail attachment "${attachment.filename}" needs a contentId without spaces, "<" or ">".`)
  }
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

/** Returned by a channel that had nowhere to send: the recipient has no address for it. */
export interface DeliverySkipped {
  skipped: 'no_address'
}

export interface Channel {
  /** Resolves when the message was handed over, or to `{ skipped }` when there was no address. Throws when it failed. */
  send(delivery: Delivery): Promise<void | DeliverySkipped>
}

export function defineNotification<S extends z.ZodType, C extends ChannelName>(definition: NotificationDefinition<S, C>): NotificationDefinition<S, C> {
  return definition
}

// ── Channels ───────────────────────────────────────────────────────────────

/**
 * Writes deliveries to the structured log, text included. Default for every channel outside production; in production
 * an unconfigured channel fails instead, because invitation and password links would end up in the log.
 */
export function logChannel(): Channel {
  return {
    async send(delivery) {
      const message = delivery.message as MailMessage
      // Attachments are logged by name and size, never by content.
      const logged = delivery.channel === 'mail' && message.attachments ? { ...message, attachments: message.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, bytes: typeof a.content === 'string' ? Buffer.byteLength(a.content) : a.content.byteLength })) } : delivery.message
      log.info('notification', { channel: delivery.channel, notification: delivery.notification, recipient: delivery.recipient.subject, message: logged })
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

/**
 * The recipient as `Name <address>` when it has a name. Nodemailer quotes or encodes the name and always delivers to
 * the address; line breaks and runs of spaces in a stored name become one space, and an empty name is left out.
 */
function mailbox(recipient: Recipient): string | { name: string; address: string } {
  const name = recipient.name?.replace(/\s+/g, ' ').trim()
  return name ? { name, address: recipient.email! } : recipient.email!
}

/**
 * E-mail over SMTP with nodemailer. `url` like `smtp://user:pass@host:587`. Sends every `MailMessage` field:
 * `replyTo`, `from` (instead of the channel's), `headers` and `attachments`, to `Name <address>` when the recipient
 * has a `name`.
 */
export function smtpChannel(options: { url: string; from: string }): Channel {
  let transport: Promise<{ sendMail(message: object): Promise<unknown> }> | undefined
  return {
    async send(delivery) {
      if (!delivery.recipient.email) return { skipped: 'no_address' }
      transport ??= import('nodemailer').then((nodemailer) => nodemailer.createTransport(options.url))
      const message = delivery.message as MailMessage
      await (await transport).sendMail({
        from: message.from ?? options.from,
        to: mailbox(delivery.recipient),
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.replyTo && { replyTo: message.replyTo }),
        ...(message.headers && { headers: message.headers }),
        ...(message.attachments && {
          attachments: message.attachments.map((attachment) => ({
            filename: attachment.filename,
            content: typeof attachment.content === 'string' ? attachment.content : Buffer.from(attachment.content),
            ...(attachment.contentType && { contentType: attachment.contentType }),
            ...(attachment.contentId && { cid: attachment.contentId }),
          })),
        }),
      })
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
      if (!delivery.recipient.phone) return { skipped: 'no_address' }
      const body = options.transform?.(delivery) ?? { to: delivery.recipient.phone, text: (delivery.message as TextMessage).text, notification: delivery.notification }
      const response = await safeFetch(options.url, { allowHosts: options.allowHosts, method: 'POST', headers: { 'content-type': 'application/json', ...options.headers }, body: JSON.stringify(body) })
      if (!response.ok) throw new Error(`Webhook channel responded ${response.status}`)
    },
  }
}

const channels: Partial<Record<ChannelName, Channel>> = {}

/** Configures channels. A channel left unconfigured writes to the log, except in production, where it fails. */
export function configureNotifications(config: Partial<Record<ChannelName, Channel>>): void {
  Object.assign(channels, config)
}

export function resetNotifications(): void {
  for (const key of Object.keys(channels)) delete channels[key as ChannelName]
}

/** Recorded results of a `notify` call, one per channel. */
export interface NotifyResult {
  channel: ChannelName
  /** The channel accepted the message. `false` when it failed (`error`) or had nowhere to send (`skipped`). */
  ok: boolean
  error?: string
  /** Nothing was sent and trying again will not help: the recipient has no e-mail or phone for this channel. */
  skipped?: 'no_address'
}

/** Whether the application set this channel. One it did not set writes to the log, or fails in production. */
export const channelConfigured = (name: ChannelName): boolean => channels[name] !== undefined

function channelFor(name: ChannelName): Channel {
  const configured = channels[name]
  if (configured) return configured
  if (isProduction()) throw new FellowError('notification.channel_not_configured', `Notification channel "${name}" is not configured: set it with configureNotifications() in app.ts.`)
  return logChannel()
}

/**
 * Sends a notification through each of its channels. The payload is validated first.
 * A failing channel does not stop the others; failures and recipients without an address are returned and logged.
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
      if (channel === 'mail') checkMailMessage(message as MailMessage)
      const outcome = await channelFor(channel).send({ channel, notification: notification.name, recipient, tenantId, message })
      if (outcome?.skipped) {
        log.warn('notification.skipped', { notification: notification.name, channel, recipient: recipient.subject, reason: outcome.skipped })
        results.push({ channel, ok: false, skipped: outcome.skipped })
      } else results.push({ channel, ok: true })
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
