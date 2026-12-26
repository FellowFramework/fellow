import type { SQL } from 'bun'
import { getEnv, requireEnv } from './config'
import { connect, getPool } from './db'

/** PostgreSQL refuses a NOTIFY payload of 8000 bytes or more. */
export const NOTIFY_MAX_BYTES = 7_999

/** Sends the payloads on a channel, in order and together. Outside any transaction: it never holds a caller's commit. */
export async function notify(channel: string, payloads: string[]): Promise<void> {
  await getPool()`select pg_notify(${channel}, payload) from unnest(${payloads}::text[]) with ordinality as sent(payload, position) order by position`
}

let client: { url: string; sql: SQL } | undefined

/**
 * Listens on a channel, on a connection of its own (one per process, opened by the first listener and closed with the
 * last). Bun reconnects and subscribes again when it drops; `onReady` runs each time. A pooler in transaction mode
 * does not deliver notifications: `DATABASE_DIRECT_URL` is the way around it.
 */
export function listen(channel: string, onNotify: (payload: string) => void, onReady?: () => void): Promise<SQL.ListenSubscription> {
  const url = getEnv().DATABASE_DIRECT_URL ?? requireEnv('DATABASE_URL')
  if (client?.url !== url) client = { url, sql: connect(url, { max: 1 }) }
  return client.sql.listen(channel, onNotify, onReady)
}
