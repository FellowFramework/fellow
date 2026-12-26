import { subscribe, unsubscribe } from 'node:diagnostics_channel'

export type MetricSeries = 'requests' | 'queries' | 'jobs' | 'outbound'

export interface MetricSummary {
  count: number
  errorCount: number
  errorRate: number
  p50: number
  p95: number
  p99: number
  perMinute: number
  /** Chronological recent durations (ms), capped for sparkline rendering. */
  samples: number[]
}

export interface MetricsSnapshot {
  windowMs: number
  generatedAt: string
  diagnosticsChannelActive: boolean
  requests: MetricSummary
  queries: MetricSummary
  jobs: MetricSummary
  outbound: MetricSummary
}

interface Sample {
  at: number
  ms: number
  error: boolean
}

export const METRICS_MAX_SAMPLES = 512
export const METRICS_SPARKLINE_POINTS = 32
export const METRICS_DEFAULT_WINDOW_MS = 5 * 60_000

class RingBuffer {
  private readonly items: (Sample | undefined)[]
  private head = 0
  private size = 0
  private readonly capacity: number

  constructor(capacity: number) {
    this.capacity = capacity
    this.items = new Array<Sample | undefined>(capacity)
  }

  push(sample: Sample): void {
    this.items[this.head] = sample
    this.head = (this.head + 1) % this.capacity
    if (this.size < this.capacity) this.size += 1
  }

  since(cutoff: number, until: number): Sample[] {
    const out: Sample[] = []
    const start = (this.head - this.size + this.capacity) % this.capacity
    for (let i = 0; i < this.size; i += 1) {
      const item = this.items[(start + i) % this.capacity]
      if (item && item.at >= cutoff && item.at <= until) out.push(item)
    }
    return out
  }

  clear(): void {
    this.items.fill(undefined)
    this.head = 0
    this.size = 0
  }
}

const buffers: Record<MetricSeries, RingBuffer> = {
  requests: new RingBuffer(METRICS_MAX_SAMPLES),
  queries: new RingBuffer(METRICS_MAX_SAMPLES),
  jobs: new RingBuffer(METRICS_MAX_SAMPLES),
  outbound: new RingBuffer(METRICS_MAX_SAMPLES),
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return round2(sorted[idx]!)
}

function downsample(values: number[], maxPoints: number): number[] {
  if (values.length <= maxPoints) return values.map(round2)
  const out: number[] = []
  const step = (values.length - 1) / (maxPoints - 1)
  for (let i = 0; i < maxPoints; i += 1) {
    out.push(round2(values[Math.round(i * step)]!))
  }
  return out
}

/** Records a latency sample (ms) into the bounded in-process ring buffer. */
export function recordMetric(series: MetricSeries, ms: number, options: { error?: boolean; at?: number } = {}): void {
  if (!Number.isFinite(ms) || ms < 0) return
  buffers[series].push({
    at: options.at ?? Date.now(),
    ms,
    error: Boolean(options.error),
  })
}

/** Computes percentiles, throughput, error rate and sparkline points for one metric series. */
export function computeSeriesSummary(series: MetricSeries, windowMs = METRICS_DEFAULT_WINDOW_MS, now = Date.now()): MetricSummary {
  const safeWindowMs = Math.max(1_000, windowMs)
  const samples = buffers[series].since(now - safeWindowMs, now)
  const count = samples.length
  if (count === 0) {
    return { count: 0, errorCount: 0, errorRate: 0, p50: 0, p95: 0, p99: 0, perMinute: 0, samples: [] }
  }
  let errorCount = 0
  const rawDurations: number[] = []
  for (const s of samples) {
    if (s.error) errorCount += 1
    rawDurations.push(s.ms)
  }
  const sorted = [...rawDurations].sort((a, b) => a - b)
  const minutes = safeWindowMs / 60_000
  return {
    count,
    errorCount,
    errorRate: round2((errorCount / count) * 100),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    perMinute: round2(count / minutes),
    samples: downsample(rawDurations, METRICS_SPARKLINE_POINTS),
  }
}

/** Returns a rolling-window snapshot across all built-in operational metric series. */
export function getMetricsSnapshot(windowMs = METRICS_DEFAULT_WINDOW_MS, now = Date.now()): MetricsSnapshot {
  return {
    windowMs: Math.max(1_000, windowMs),
    generatedAt: new Date(now).toISOString(),
    diagnosticsChannelActive: dcSubscribed,
    requests: computeSeriesSummary('requests', windowMs, now),
    queries: computeSeriesSummary('queries', windowMs, now),
    jobs: computeSeriesSummary('jobs', windowMs, now),
    outbound: computeSeriesSummary('outbound', windowMs, now),
  }
}

/** Clears all recorded in-process metrics (intended for tests). */
export function resetMetrics(): void {
  buffers.requests.clear()
  buffers.queries.clear()
  buffers.jobs.clear()
  buffers.outbound.clear()
}

let dcSubscribed = false
const outboundStarts = new WeakMap<object, number>()

const onCreate = (message: unknown) => {
  const req = (message as { request?: object } | null)?.request
  if (req && typeof req === 'object') outboundStarts.set(req, performance.now())
}

const onHeaders = (message: unknown) => {
  const payload = message as { request?: object; response?: { statusCode?: number } } | null
  if (!payload?.request || typeof payload.request !== 'object') return
  const started = outboundStarts.get(payload.request)
  if (started === undefined) return
  outboundStarts.delete(payload.request)
  const status = payload.response?.statusCode ?? 0
  recordMetric('outbound', performance.now() - started, { error: status >= 500 })
}

const onError = (message: unknown) => {
  const req = (message as { request?: object } | null)?.request
  if (!req || typeof req !== 'object') return
  const started = outboundStarts.get(req)
  if (started === undefined) return
  outboundStarts.delete(req)
  recordMetric('outbound', performance.now() - started, { error: true })
}

/**
 * Idempotently subscribes to Bun 1.5's `node:diagnostics_channel` outbound HTTP channels
 * (`undici:request:*`). Safe no-op if channels are unavailable.
 */
export function startDiagnosticsChannelMetrics(): boolean {
  if (dcSubscribed) return true
  try {
    subscribe('undici:request:create', onCreate)
    subscribe('undici:request:headers', onHeaders)
    subscribe('undici:request:error', onError)
    dcSubscribed = true
    return true
  } catch {
    return false
  }
}

/** Unsubscribes from `node:diagnostics_channel` metrics listeners. */
export function stopDiagnosticsChannelMetrics(): void {
  if (!dcSubscribed) return
  try {
    unsubscribe('undici:request:create', onCreate)
    unsubscribe('undici:request:headers', onHeaders)
    unsubscribe('undici:request:error', onError)
  } catch {}
  dcSubscribed = false
}

// Enable low-overhead outbound HTTP tracing automatically when supported by the runtime.
startDiagnosticsChannelMetrics()
