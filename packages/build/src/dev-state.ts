import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEV_STATE_FILE = '.fellow/dev-state.json'
const MAX_EVENTS = 100
const MAX_ERRORS = 40

export type DevEventKind = 'ready' | 'reload' | 'hmr' | 'bundle' | 'route-restart' | 'error' | 'client-error'

export interface DevEvent {
  at: string
  kind: DevEventKind
  message: string
  file?: string
}

export interface DevRuntimeState {
  pid: number
  url: string
  modulePort: number | null
  startedAt: string
  updatedAt: string
  hmr: boolean
  clientReady: boolean
  serverReady: boolean
  rebuilds: number
  hotUpdates: number
  errors: DevEvent[]
  events: DevEvent[]
}

export interface DevStatusSnapshot {
  running: boolean
  stale: boolean
  state: DevRuntimeState | null
}

/** Strips credentials from URLs before persisting dev telemetry. */
export const redactDevText = (text: string): string => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')

function pushCapped<T>(list: T[], item: T, max: number): void {
  list.push(item)
  if (list.length > max) list.splice(0, list.length - max)
}

export interface DevRecorder {
  record(kind: DevEventKind, message: string, file?: string): void
  setReady(flags: { clientReady?: boolean; serverReady?: boolean; url?: string }): void
  incrementRebuilds(): void
  incrementHotUpdates(): void
  snapshot(): DevRuntimeState
  flush(): void
  cleanup(): void
}

/** Tracks live dev server health, rebuilds, HMR updates and errors in memory and in `.fellow/dev-state.json`. */
export function createDevRecorder(
  root: string,
  initial: { url: string; modulePort: number | null; hmr: boolean },
): DevRecorder {
  const now = new Date().toISOString()
  const statePath = join(root, DEV_STATE_FILE)
  const state: DevRuntimeState = {
    pid: process.pid,
    url: initial.url,
    modulePort: initial.modulePort,
    startedAt: now,
    updatedAt: now,
    hmr: initial.hmr,
    clientReady: initial.modulePort === null,
    serverReady: false,
    rebuilds: 0,
    hotUpdates: 0,
    errors: [],
    events: [],
  }

  const flush = () => {
    try {
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
    } catch {
      // Dev telemetry must never interrupt serving.
    }
  }

  const record = (kind: DevEventKind, message: string, file?: string) => {
    const clean = redactDevText(message).slice(0, 2000)
    const entry: DevEvent = { at: new Date().toISOString(), kind, message: clean, ...(file ? { file } : {}) }
    state.updatedAt = entry.at
    pushCapped(state.events, entry, MAX_EVENTS)
    if (kind === 'error' || kind === 'client-error') pushCapped(state.errors, entry, MAX_ERRORS)
    flush()
  }

  flush()

  return {
    record,
    setReady(flags) {
      if (flags.clientReady !== undefined) state.clientReady = flags.clientReady
      if (flags.serverReady !== undefined) state.serverReady = flags.serverReady
      if (flags.url !== undefined) state.url = flags.url
      state.updatedAt = new Date().toISOString()
      flush()
    },
    incrementRebuilds() {
      state.rebuilds++
      state.updatedAt = new Date().toISOString()
      flush()
    },
    incrementHotUpdates() {
      state.hotUpdates++
      state.updatedAt = new Date().toISOString()
      flush()
    },
    snapshot() {
      return { ...state, errors: [...state.errors], events: [...state.events] }
    },
    flush,
    cleanup() {
      try {
        if (!existsSync(statePath)) return
        const current = JSON.parse(readFileSync(statePath, 'utf8')) as { pid?: number }
        if (current.pid === process.pid) rmSync(statePath, { force: true })
      } catch {
        // Ignore cleanup errors on exit.
      }
    },
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Reads live state of `fellow dev` for this project. Verifies the PID is alive and, when a module
 * server port is present, queries `/_fellow/dev/@status` directly for the freshest in-memory snapshot.
 */
export async function readDevState(root: string): Promise<DevStatusSnapshot> {
  const statePath = join(root, DEV_STATE_FILE)
  if (!existsSync(statePath)) return { running: false, stale: false, state: null }
  let parsed: DevRuntimeState
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8')) as DevRuntimeState
  } catch {
    return { running: false, stale: true, state: null }
  }
  if (!isPidAlive(parsed.pid)) return { running: false, stale: true, state: parsed }
  if (parsed.modulePort) {
    try {
      const response = await fetch(`http://127.0.0.1:${parsed.modulePort}/_fellow/dev/@status`, {
        signal: AbortSignal.timeout(500),
      })
      if (response.ok) {
        const live = (await response.json()) as DevRuntimeState
        return { running: true, stale: false, state: live }
      }
    } catch {
      // Fall back to the persisted snapshot when the module server is restarting.
    }
  }
  return { running: true, stale: false, state: parsed }
}
