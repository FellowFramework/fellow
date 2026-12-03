import { expect, test } from 'bun:test'
import { configureLogger } from '../src'
import { startTelemetry } from '../src/otel'

test('startTelemetry is a logged no-op without the SDK installed', async () => {
  const lines: { event: string }[] = []
  configureLogger({ write: (entry) => void lines.push(entry as { event: string }) })
  const result = await startTelemetry({ serviceName: 'test' })
  configureLogger()
  expect(result.started).toBe(false)
  expect(lines.map((l) => l.event)).toContain('telemetry.unavailable')
})
