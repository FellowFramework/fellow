import { getCacheStore } from './cache'
import { dbHealth } from './db'
import { workerSilence } from './operations'
import { getApp } from './registry'

export interface ReadinessCheck {
  name: string
  ok: boolean
  latencyMs?: number
  error?: string
}

let draining = false

/** Marks the instance as draining: readiness fails so load balancers stop sending traffic before shutdown. */
export function setDraining(value = true): void {
  draining = value
}

/** Liveness: the process answers. Never touches dependencies, so a slow database does not restart pods. */
export function healthHandler(): Response {
  return Response.json({ ok: true, version: getApp().version ?? null, uptimeSeconds: Math.round(process.uptime()) }, { headers: { 'cache-control': 'no-store' } })
}

/** Readiness: the database answers with a role that respects row-level security, and the cache answers. */
export async function readinessChecks(): Promise<ReadinessCheck[]> {
  const db = await dbHealth()
  const checks: ReadinessCheck[] = [
    { name: 'database', ok: db.ok && !db.bypassesRls && !db.tooOld, latencyMs: db.latencyMs, error: db.error ?? (db.bypassesRls ? 'role bypasses row-level security' : db.tooOld ? `PostgreSQL ${db.serverVersion} is too old` : undefined) },
  ]
  const started = performance.now()
  try {
    await getCacheStore().get('fellow:ready')
    checks.push({ name: 'cache', ok: true, latencyMs: Math.round(performance.now() - started) })
  } catch (cause) {
    checks.push({ name: 'cache', ok: false, error: cause instanceof Error ? cause.message : String(cause) })
  }
  if (draining) checks.push({ name: 'draining', ok: false, error: 'instance is shutting down' })
  return checks
}

export async function readinessHandler(): Promise<Response> {
  const checks = await readinessChecks()
  const ok = checks.every((check) => check.ok)
  // A worker that stopped does not take the web process out of rotation: whoever watches from outside reads how long it
  // has been silent. It is also who sends the alerts, so nobody inside can tell.
  const silentSeconds = checks[0]!.ok ? await workerSilence(1000).catch(() => null) : null
  // Error texts stay out of the public answer; operators read them with `fellow doctor`.
  return Response.json(
    { ok, checks: checks.map(({ name, ok, latencyMs }) => ({ name, ok, latencyMs })), worker: { silentSeconds } },
    { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } },
  )
}
