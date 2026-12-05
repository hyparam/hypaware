// @ts-check

import { JsonlSpanExporter } from './jsonl_exporters.js'
import { devTelemetryDir } from '../runtime/paths.js'
import { CliLogSpanExporter } from './cli_log.js'
import { OtlpSpanExporter, OTLP_EXPORT_TIMEOUT_MS } from './otlp_exporters.js'
import { trace, TracerProvider } from './runtime.js'

/**
 * @import { ObservabilityEnv } from '../../../src/core/observability/types.js'
 * @import { CliLogFile } from './cli_log.js'
 */

/**
 * Install a NodeTracerProvider with the exporter strategy described in
 * LLP 0021#exporter-selection:
 *
 * - With `HYP_DEV_TELEMETRY=1`: install a JSONL exporter under
 *   `<state>/dev-telemetry/traces-<pid>.jsonl` so smoke flows can
 *   assert against on-disk artifacts without a live OTLP receiver.
 * - With an explicitly configured `OTEL_EXPORTER_OTLP_ENDPOINT` (and dev telemetry
 *   off): install the OTLP HTTP exporter pointed at the endpoint.
 * - When neither is configured: no exporter is registered; the global
 *   tracer remains a no-op.
 *
 * @param {object} args
 * @param {ObservabilityEnv} args.env
 * @param {CliLogFile} [args.cliLog]
 * @param {{ attributes: Record<string, string|number|boolean> }} args.resource
 * @returns {{ provider: TracerProvider|null, exporters: object[] }}
 * @ref LLP 0021#exporter-selection [implements]: three-state JSONL / OTLP / no-op exporter choice
 */
export function installTracerProvider({ env, resource, cliLog }) {
  const exporters = []
  // @ref LLP 0638#beside-the-exporters [implements]: a local file, so it never loops into an OTLP listener and runs beside either exporter
  if (cliLog) exporters.push(new CliLogSpanExporter(cliLog))

  if (env.devTelemetry) {
    const dir = devTelemetryDir(env.stateDir)
    const jsonlExporter = new JsonlSpanExporter({ dir })
    exporters.push(jsonlExporter)
  }

  // @ref LLP 0021#self-loop-guard [constrained-by]: OTLP only when dev telemetry off; never both exporters at once
  if (!env.devTelemetry && env.otlpEndpoint) {
    const otlpExporter = new OtlpSpanExporter({
      url: env.otlpEndpoint.replace(/\/$/, '') + '/v1/traces',
      timeoutMillis: OTLP_EXPORT_TIMEOUT_MS,
    })
    exporters.push(otlpExporter)
  }

  if (exporters.length === 0) {
    return { provider: null, exporters: [] }
  }

  const provider = new TracerProvider({
    resource,
    exporters,
  })
  provider.register()
  return { provider, exporters }
}

/**
 * Resolve the active tracer for a component. Always safe to call:
 * returns the global no-op tracer when no provider is installed.
 * @param {string} component
 */
export function getTracer(component) {
  return trace.getTracer(`hypaware.${component}`)
}
