import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevRecorder, DEV_STATE_FILE, readDevState, redactDevText } from '../src/dev-state'
import { createModuleServer, DEV_PREFIX } from '../src/dev'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

test('dev recorder masks credentials, tracks events/errors and cleans up on exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fellow-dev-state-'))
  dirs.push(root)

  expect(redactDevText('postgres://app:secret@localhost:5432/db')).toBe('postgres://***@localhost:5432/db')

  const recorder = createDevRecorder(root, { url: 'http://localhost:3000/', modulePort: null, hmr: true })
  recorder.setReady({ clientReady: true, serverReady: true })
  recorder.record('bundle', 'pre-bundled 4 dependencies in 40 ms')
  recorder.record('error', 'failed connecting to postgres://app:topsecret@db/app', 'src/main.tsx')
  recorder.incrementRebuilds()
  recorder.incrementHotUpdates()

  expect(existsSync(join(root, DEV_STATE_FILE))).toBe(true)
  const status = await readDevState(root)
  expect(status.running).toBe(true)
  expect(status.stale).toBe(false)
  expect(status.state?.rebuilds).toBe(1)
  expect(status.state?.hotUpdates).toBe(1)
  expect(status.state?.errors).toHaveLength(1)
  expect(status.state?.errors[0]?.message).toBe('failed connecting to postgres://***@db/app')
  expect(status.state?.errors[0]?.file).toBe('src/main.tsx')

  recorder.cleanup()
  expect(existsSync(join(root, DEV_STATE_FILE))).toBe(false)
})

test('readDevState detects stale state files from exited processes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fellow-dev-stale-'))
  dirs.push(root)
  const recorder = createDevRecorder(root, { url: 'http://localhost:3000/', modulePort: null, hmr: true })
  const snapshot = { ...recorder.snapshot(), pid: 999_999_999 }
  writeFileSync(join(root, DEV_STATE_FILE), JSON.stringify(snapshot))

  const status = await readDevState(root)
  expect(status.running).toBe(false)
  expect(status.stale).toBe(true)
})

test('module server exposes /@status and accepts browser /@report errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fellow-dev-mod-'))
  dirs.push(root)
  let recorder: ReturnType<typeof createDevRecorder> | undefined
  const mod = createModuleServer(root, { hmr: true, log: () => {}, recorder: () => recorder })
  recorder = createDevRecorder(root, { url: 'http://localhost:3000/', modulePort: mod.port, hmr: true })
  try {
    const report = await fetch(`http://127.0.0.1:${mod.port}${DEV_PREFIX}/@report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'ReferenceError: boom', file: 'modules/home/pages/Welcome.tsx' }),
    })
    expect(report.status).toBe(204)

    const live = await readDevState(root)
    expect(live.running).toBe(true)
    expect(live.state?.errors).toHaveLength(1)
    expect(live.state?.errors[0]).toMatchObject({
      kind: 'client-error',
      message: 'ReferenceError: boom',
      file: 'modules/home/pages/Welcome.tsx',
    })
  } finally {
    mod.stop()
    recorder.cleanup()
  }
})
