import { SpanKind, SpanStatusCode, context as otelContext, metrics, propagation, trace, type Attributes, type Span } from '@opentelemetry/api'

/**
 * OpenTelemetry instrumentation through the vendor-neutral API. Without an SDK registered (see
 * `fellow docs operations`), every call is a no-op. With one, requests, jobs, events, workflow steps
 * and slow queries become spans and metrics, correlated across processes through the context envelope.
 */
export const tracer = trace.getTracer('fellow')
const meter = metrics.getMeter('fellow')

export const instruments = {
  requests: meter.createHistogram('fellow.http.server.duration', { unit: 'ms', description: 'Route and page execution time' }),
  jobs: meter.createCounter('fellow.jobs.processed', { description: 'Jobs processed by outcome' }),
  jobDuration: meter.createHistogram('fellow.jobs.duration', { unit: 'ms' }),
  queries: meter.createHistogram('fellow.db.query.duration', { unit: 'ms' }),
  events: meter.createCounter('fellow.events.emitted'),
}

/** Runs `fn` in a span; errors mark the span and are rethrown. */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>, kind: SpanKind = SpanKind.INTERNAL): Promise<T> {
  return tracer.startActiveSpan(name, { attributes, kind }, async (span) => {
    try {
      return await fn(span)
    } catch (cause) {
      span.recordException(cause as Error)
      span.setStatus({ code: SpanStatusCode.ERROR, message: (cause as Error)?.message })
      throw cause
    } finally {
      span.end()
    }
  })
}

/** W3C trace context of the active span, to carry into jobs and workflows. */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {}
  propagation.inject(otelContext.active(), carrier)
  return carrier.traceparent
}

/** Continues a trace from a stored traceparent (or from request headers). */
export function withRemoteParent<T>(traceparent: string | undefined | null, fn: () => T): T {
  if (!traceparent) return fn()
  const parent = propagation.extract(otelContext.active(), { traceparent })
  return otelContext.with(parent, fn)
}

export { SpanKind }
