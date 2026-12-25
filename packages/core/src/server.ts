import { closeBroadcast, closeEventStreams } from './broadcast'
import { closeCache } from './cache'
import { closeDb } from './db'
import { setDraining } from './health'
import { log } from './logger'
import { flushRequests } from './operations'
import { getApp } from './registry'

/** The request as srvx (the server under Nitro) passes it on Bun. */
type ServedRequest = Request & { runtime?: { bun?: { server?: { timeout(request: Request, seconds: number): void } } } }

/** Nitro `request` hook: applies `server.idleTimeout` of app.ts. Without it, Bun's default (10 s) stands. */
export function applyIdleTimeout(request: Request): void {
  const seconds = getApp().server?.idleTimeout
  if (seconds !== undefined) (request as ServedRequest).runtime?.bun?.server?.timeout(request, seconds)
}

/** Nitro `shutdown` hook: the server stopped accepting connections and waits for the open requests. */
export function beginShutdown(): void {
  setDraining()
  closeEventStreams()
}

/** Nitro `close` hook: no request is left, or the deadline passed. A failure to close is logged, never thrown. */
export async function finishShutdown(): Promise<void> {
  let late: Timer | undefined
  await Promise.race([flushRequests(), new Promise((resolve) => (late = setTimeout(resolve, 1000)))])
  clearTimeout(late) // It would hold the process until it fired.
  const closing = { database: closeDb({ timeout: 1 }), cache: closeCache(), broadcast: closeBroadcast() }
  await Promise.all(
    Object.entries(closing).map(([name, promise]) =>
      promise.catch((cause) => log.warn('server.close_failed', { name, message: cause instanceof Error ? cause.message : String(cause) })),
    ),
  )
}
