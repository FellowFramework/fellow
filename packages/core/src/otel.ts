import { log } from './logger'

/**
 * Starts the OpenTelemetry Node SDK when it is installed, exporting traces and metrics over OTLP
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME` and the other standard variables apply).
 * Call it first thing at boot (`app.ts` boot hook or the worker entry). Without the SDK it logs and does nothing,
 * so the framework never forces a telemetry vendor or dependency on an application.
 *
 *   bun add @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http
 */
export async function startTelemetry(options: { serviceName?: string } = {}): Promise<{ started: boolean; shutdown: () => Promise<void> }> {
  const noop = { started: false, shutdown: async () => undefined }
  if (process.env.OTEL_SDK_DISABLED === 'true') return noop
  // Module names in variables: bundlers must not try to resolve optional dependencies.
  const names = ['@opentelemetry/sdk-node', '@opentelemetry/exporter-trace-otlp-http', '@opentelemetry/exporter-metrics-otlp-http', '@opentelemetry/sdk-metrics']
  try {
    const [sdkNode, traceExporter, metricExporter, sdkMetrics] = await Promise.all(names.map((name) => import(name)))
    const sdk = new sdkNode.NodeSDK({
      serviceName: options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'fellow-app',
      traceExporter: new traceExporter.OTLPTraceExporter(),
      metricReader: new sdkMetrics.PeriodicExportingMetricReader({ exporter: new metricExporter.OTLPMetricExporter() }),
    })
    sdk.start()
    log.info('telemetry.started', { service: options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'fellow-app' })
    return { started: true, shutdown: () => sdk.shutdown() }
  } catch (cause) {
    log.warn('telemetry.unavailable', { message: 'OpenTelemetry SDK packages are not installed; telemetry stays disabled.', missing: cause instanceof Error ? cause.message : String(cause) })
    return noop
  }
}
