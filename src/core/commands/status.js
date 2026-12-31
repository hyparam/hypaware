// @ts-check

import fsp from 'node:fs/promises'
import os from 'node:os'

import { Attr, withSpan } from '../observability/index.js'
import { collectHypAwareStatus, describeMaintenanceSkipReasons, sourceHealth } from '../daemon/status.js'
import { parseCoreCommandArgv } from '../cli/command_args.js'
import { sanitizeLabel } from '../util/json_util.js'
import { compareStrings } from '../util/compare_strings.js'
import { ENV_VAR_NAME } from '../daemon/launchd_env.js'
import { formatFirstSyncDeadline } from '../usage-policy/first_sync_hold.js'
import { productStatus } from '../product_telemetry/commands.js'
import { versionInfo } from './misc.js'
import { HOSTED_CODEX_PICKS } from '../cli/wizard/codex_cloud.js'
import { resolveClientSettingsPath } from '../daemon/client_settings_path.js'

/** @param {string} name */
function recordClientCommand(name) {
  return HOSTED_CODEX_PICKS.includes(name) ? 'hyp setup' : `hyp client attach ${printable(name)}`
}

/**
 * @import { AiGatewayCapability, CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { HypAwareStatusReport, ServiceState, SourceHealth } from '../../../src/core/daemon/types.js'
 * @import { ExtendedSinkRegistry, ExtendedSourceRegistry } from '../../../src/core/registry/types.js'
 */

/**
 * `hyp status [--verbose] [--json]`
 *
 * Renders the V1 install state (config path, daemon install/run
 * state, active plugins, source/sink/client status, cache + retention
 * window, recent error count) and any diagnostics + repair
 * suggestions surfaced by the Phase 8 collector.
 *
 * Span: `status.render`. Attributes match the bead contract
 * (`source_count`, `sink_count`, `cache_size_bytes`,
 * `oldest_partition_date`, `daemon_state`, `diagnostics_count`) and
 * also carry the legacy attributes (`client_count`, `retention_days`)
 * that earlier smokes assert on.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runStatus(argv, ctx) {
  const parsed = parseCoreCommandArgv('status', argv, ctx)
  if (!parsed.ok) return parsed.code
  const json = parsed.params.json === true

  const sources = /** @type {ExtendedSourceRegistry} */ (ctx.sources)
  const sinks = /** @type {ExtendedSinkRegistry} */ (ctx.sinks)

  const runtimeClientNames = listClientNames(ctx)

  const report = await collectHypAwareStatus({
    env: ctx.env,
    runtime: {
      sources,
      sinks,
      capabilities: ctx.capabilities,
      query: ctx.query,
      storage: ctx.storage,
    },
  })

  // Source/sink lists from the report are the canonical set. The
  // walkthrough smoke checks for plugin names in stdout, so we lean
  // on the report's `sources`/`sinks` arrays which include both
  // contributions and running state.
  const sourceRows = report.sources
  const sinkRows = report.sinks
  const clientNames = runtimeClientNames.length > 0
    ? runtimeClientNames
    : report.clients
      .filter((c) => c.configured)
      .map((c) => c.name)
      .sort()
  const registeredDatasets = ctx.query.listDatasets()
  const datasets = registeredDatasets.length > 0
    ? registeredDatasets
    : inferDatasetsFromPlugins(report.activePlugins)

  return withSpan(
    'status.render',
    {
      [Attr.COMPONENT]: 'status',
      [Attr.OPERATION]: 'status.render',
      source_count: sourceRows.length,
      sink_count: sinkRows.length,
      client_count: clientNames.length,
      dataset_count: datasets.length,
      cache_size_bytes: report.cache.totalBytes,
      oldest_partition_date: report.cache.oldestDate ?? '',
      retention_days: report.retention.days,
      active_plugin_count: report.activePlugins.length,
      daemon_state: report.daemon.state ?? (report.daemon.running ? 'running' : 'stopped'),
      diagnostics_count: report.diagnostics.length,
      overall: report.overall,
      format: json ? 'json' : 'text',
      status: 'ok',
    },
    async () => {
      if (json) {
        const payload = renderStatusJson({
          report,
          clientNames,
          datasets,
          cacheRoot: ctx.storage.cacheRoot,
          info: versionInfo(ctx.env),
        })
        ctx.stdout.write(JSON.stringify({ ...payload, product_telemetry: productStatus(ctx.env) }, null, 2) + '\n')
        return 0
      }
      const render = parsed.params.verbose === true ? renderStatusText : renderStatusSummary
      const renderArgs = {
        report,
        idle: await idleClients(report, ctx.env),
        clientNames,
        datasets,
        cacheRoot: ctx.storage.cacheRoot,
        stdout: ctx.stdout,
        env: ctx.env,
        info: versionInfo(ctx.env),
      }
      render(renderArgs)
      const telemetry = productStatus(ctx.env)
      if (parsed.params.verbose === true || telemetry.collection !== 'off') {
        ctx.stdout.write(`product telemetry: ${telemetry.collection} (hyp telemetry status; hyp telemetry preview)\n`)
      }
      return 0
    },
    { component: 'status' }
  )
}

/**
 * Narrow client projection of the same snapshot `hyp status` uses. This is
 * intentionally not a second attach probe or config reader: adding another
 * client surface must not create two answers to whether a client is attached.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 * @ref LLP 0248#client-status [implements]: client status projects the overall status collector
 */
export async function runClientStatus(argv, ctx) {
  const parsed = parseCoreCommandArgv('client status', argv, ctx)
  if (!parsed.ok) return parsed.code
  const json = parsed.params.json === true

  const report = await collectHypAwareStatus({
    env: ctx.env,
    runtime: {
      sources: /** @type {ExtendedSourceRegistry} */ (ctx.sources),
      sinks: /** @type {ExtendedSinkRegistry} */ (ctx.sinks),
      capabilities: ctx.capabilities,
      query: ctx.query,
      storage: ctx.storage,
    },
  })
  const requested = typeof parsed.params.client === 'string' ? parsed.params.client : undefined
  const clients = requested
    ? report.clients.filter((client) => client.name === requested)
    : report.clients
  if (requested && clients.length === 0) {
    ctx.stderr.write(`hyp client status: unknown client '${requested}'\n`)
    return 1
  }

  const rows = projectClientStatus(report, clients)

  if (json) {
    ctx.stdout.write(JSON.stringify({ clients: rows }, null, 2) + '\n')
    return 0
  }
  if (rows.length === 0) {
    ctx.stdout.write('No clients are configured or detected.\n')
    return 0
  }
  renderClientStatusText(rows, ctx.stdout)
  return 0
}

/**
 * Project client-focused facts out of the same status report used by
 * `hyp status`. The projection reads listener details already persisted in the
 * report's source snapshot and never probes settings, transcripts, or a live
 * endpoint itself.
 *
 * @param {HypAwareStatusReport} report
 * @param {HypAwareStatusReport['clients']} clients
 * @ref LLP 0248#client-status [implements]: one overall snapshot supplies attach, endpoint, activity, and recorder-health facts
 */
export function projectClientStatus(report, clients) {
  return clients.map((client) => {
    const health = report.captureHealth.find((entry) => entry.client === client.name)
    const listener = listenerEndpointFromReport(report, health?.source ?? null)
    const clientTelemetryEndpoint = client.telemetryPort !== undefined
      ? `http://127.0.0.1:${client.telemetryPort}`
      : null
    const endpointDrift = client.telemetryPort !== undefined && listener.port !== null
      ? client.telemetryPort !== listener.port
      : null

    return {
      name: client.name,
      ...(client.capture ? { capture: client.capture } : {}),
      configured: client.configured,
      recording: client.configured && client.recording !== false,
      attachable: client.attachable !== false,
      attached: client.attached,
      mode: client.mode ?? null,
      provenance: report.layered
        ? (report.layered.centralPlugins.includes(client.plugin) ? 'central' : 'local')
        : 'local',
      settings_path: client.settingsPath ?? null,
      version: client.version ?? null,
      port: client.port ?? null,
      telemetry_endpoint: clientTelemetryEndpoint,
      listener_endpoint: listener.endpoint,
      endpoint_drift: endpointDrift,
      capture_health: health
        ? {
          source: health.source,
          last_event_at: health.lastEventAt,
          last_transcript_activity_at: health.lastTranscriptActivityAt,
          attached_at: health.attachedAt,
          listener_started_at: health.listenerStartedAt,
          gap_seconds: Math.round(health.gapMs / 1000),
          state: health.state,
        }
        : null,
      error: client.error ?? null,
      recent_entrypoints: report.recentEntrypoints
        .filter((entry) => entry.clientName === client.name)
        .map((entry) => ({
          entrypoint: entry.entrypoint,
          last_seen: entry.lastSeen,
          rows: entry.rows,
        })),
    }
  })
}

/**
 * @param {ReturnType<typeof projectClientStatus>} rows
 * @param {{ write(chunk: string): unknown }} stdout
 */
export function renderClientStatusText(rows, stdout) {
  stdout.write('Clients:\n')
  for (const row of rows) {
    const attach = row.attachable
      ? row.attached
        ? (row.mode ? `attached (${row.mode})` : 'attached')
        : 'not attached'
      : 'attach n/a'
    stdout.write(`  ${row.name}: ${row.recording ? 'recording' : 'not recording'}, ${attach}${row.provenance === 'central' ? ', managed' : ''}\n`)
    if (row.configured && !row.recording) stdout.write(`    to record it again: ${recordClientCommand(row.name)}\n`)
    if (row.telemetry_endpoint || row.listener_endpoint) {
      const clientEndpoint = row.telemetry_endpoint ?? 'unknown client endpoint'
      const listenerEndpoint = row.listener_endpoint ?? 'listener not running'
      const drift = row.endpoint_drift === true ? ' [endpoint drift]' : ''
      stdout.write(`    telemetry: ${clientEndpoint} -> ${listenerEndpoint}${drift}\n`)
    }
    if (row.capture_health) {
      const events = row.capture_health.last_event_at ?? 'none'
      const transcripts = row.capture_health.last_transcript_activity_at ?? 'none'
      // `unknown` is the bounded confirmation read declining to answer, and
      // the line says so rather than picking a side (LLP 0536 #rendering).
      const gap = row.capture_health.state === 'gap'
        ? ' [capture gap]'
        : row.capture_health.state === 'unknown' ? ' [capture unconfirmed]' : ''
      stdout.write(`    capture: ${row.capture_health.state}; last event ${events}; last transcript activity ${transcripts}${gap}\n`)
    }
    if (row.capture) renderOllamaCapture(row.capture, stdout, '    ')
    if (row.error) stdout.write(`    error: ${row.error}\n`)
    for (const entry of row.recent_entrypoints) {
      stdout.write(`    recent: ${entry.entrypoint}, ${entry.rows} row${entry.rows === 1 ? '' : 's'}, ${entry.last_seen}\n`)
    }
  }
}

/**
 * The automatic Codex migrations (the scheduled sweep and the reconciler's
 * attach) record their restart requirement only in the daemon log, and no
 * persisted field says whether one ran or whether Codex was running at the
 * time. So the note is conditional and shows for every recording
 * transcript-mode Codex, which is the one row that is attach n/a with a
 * probe declared.
 * @ref LLP 0429#migration: running Codex clients must restart to reload their provider configuration
 */
const CODEX_RESTART_NOTE = 'If Codex was running when capture mode changed, restart it to use the new mode.'

/**
 * @param {HypAwareStatusReport['clients'][number] | undefined} client
 * @returns {boolean}
 */
function needsCodexRestartNote(client) {
  return client?.name === 'codex' && client.configured && client.recording !== false && client.attachable === false
}

/**
 * Where the recorder's listener is bound, read from the report's source
 * snapshot.
 *
 * Liveness-gated, exactly like the `client_telemetry_stale` diagnostic in
 * `hyp status` (src/core/daemon/status.js): "the listener is bound to X" is
 * not a claim a dead daemon's persisted snapshot can support, and a restart
 * is what moves an ephemeral port back. Without the gate, `hyp client status`
 * boots with no plugins, falls back to the last `status.json`, and reports
 * `[endpoint drift]` for a stopped daemon while `hyp status` correctly stays
 * silent, so the two surfaces this projection exists to reconcile disagree.
 *
 * @param {HypAwareStatusReport} report
 * @param {string | null} sourceName
 * @returns {{ endpoint: string | null, port: number | null }}
 * @ref LLP 0248#client-status [implements]: the projection reports what the overall status collector would report, drift gate included
 */
function listenerEndpointFromReport(report, sourceName) {
  if (!sourceName) return { endpoint: null, port: null }
  if (!report.daemon?.running) return { endpoint: null, port: null }
  const source = report.sources.find((entry) => entry.name === sourceName)
  if (!source?.details || typeof source.details !== 'object') return { endpoint: null, port: null }
  const details = /** @type {Record<string, unknown>} */ (source.details)
  const host = typeof details.listen_host === 'string' ? details.listen_host : null
  const port = typeof details.listen_port === 'number' && Number.isInteger(details.listen_port)
    ? details.listen_port
    : null
  return {
    endpoint: host !== null && port !== null ? `http://${host}:${port}` : null,
    port,
  }
}

// Claude attachments in these modes are captured through the gateway, not by
// the plugin's own telemetry listener, so that listener's error leaves them Recording.
const GATEWAY_ROUTED_MODES = new Set(['proxy', 'base_url'])

/**
 * Compact status uses the existing report, without additional probes or reads.
 * `idle` is the one fact it is handed beside the report (see {@link idleClients}).
 * @param {{ report: HypAwareStatusReport, stdout: { write(chunk: string): unknown }, info?: ReturnType<typeof versionInfo>, idle?: ReadonlySet<string> }} args
 */
// @ref LLP 0455#compact-view [implements]: policy and actionable health lead; inventory stays in --verbose
export function renderStatusSummary({ report, stdout, info, idle = new Set() }) {
  const clients = new Map(report.clients.map((c) => [c.name, c]))
  const health = new Map(report.captureHealth.map((c) => [c.client, c]))
  const syncing = new Set(report.clientSync?.syncing)
  const localOnly = new Set(report.clientSync?.localOnly)
  const names = new Set(report.clients.filter((c) => c.configured || c.attached || c.error).map((c) => c.name))
  for (const name of syncing) names.add(name)
  for (const name of localOnly) names.add(name)

  const { needsAttention, degraded } = statusAttention(report, idle)
  // A source reporting trouble is listed in the attention block; the row of
  // the client it captures for does not also read Recording beside it
  // (#3243). Same predicate as that block, read from the status file only.
  // @ref LLP 0474#diagnostics [constrained-by]: status reads the reported source snapshots and their lastError, never a dataset or a retained stamp
  const troubled = report.sources.filter((s) => sourceHealthLine(sourceHealth(s.health)) !== undefined)
  const troubledPlugins = new Set(troubled.map((s) => s.plugin))
  const troubledNames = new Set(troubled.map((s) => s.name))
  /** @param {string} name @param {HypAwareStatusReport['clients'][number] | undefined} client */
  const troubledFor = (name, client) => client ? troubledPlugins.has(client.plugin) : troubledNames.has(name)

  // @ref LLP 0455#verdict-headline [implements]: the verdict rides on the existing heading, so the two-state cue keeps its words
  stdout.write(`HypAware · ${needsAttention ? `Needs attention${degraded ? ' (degraded)' : ''}` : 'Healthy'}\n\n`)
  // @ref LLP 0455#identity [implements]: which install answered and which gateway it forwards as lead the compact view
  if (info) stdout.write(`  Version    ${info.version} · ${info.platform} ${info.arch}\n`)
  stdout.write(`  Gateway    ${describeGateways(report.gateways)}\n`)
  const daemon = report.daemon.running
    ? (report.daemon.state && report.daemon.state !== 'healthy' ? printable(report.daemon.state) : 'Running')
    : 'Not running'
  stdout.write(`  Daemon     ${daemon}\n`)
  const bytes = report.cache.totalBytes
  const unit = bytes >= 1e9 ? 'GB' : bytes >= 1e6 ? 'MB' : bytes >= 1e3 ? 'KB' : 'B'
  const divisor = unit === 'GB' ? 1e9 : unit === 'MB' ? 1e6 : unit === 'KB' ? 1e3 : 1
  stdout.write(`  Storage    ${unit === 'GB' ? (bytes / divisor).toFixed(1) : Math.round(bytes / divisor)} ${unit} · ${report.retention.days}-day retention\n`)
  const sharingUnknown = centralSharingUnknown(report)
  stdout.write(`  Sharing    ${report.layered?.hasCentral ? 'Organization sync configured'
    : sharingUnknown ? 'Unknown (organization config could not be read)' : 'No organization sync'}\n`)
  renderSharingNotices(report, stdout)
  if (report.selfUpdate?.line) stdout.write(`  ${printable(report.selfUpdate.line, MAX_ERROR_CHARS)}\n`)
  if (report.selfUpdate?.note) stdout.write(`  ${printable(report.selfUpdate.note, MAX_ERROR_CHARS)}\n`)
  if (report.assetCoverage) stdout.write(`  ${printable(report.assetCoverage, MAX_ERROR_CHARS)}\n`)
  for (const s of report.sources) {
    const line = sourceSummaryLine(s)
    if (line) stdout.write(`  ${line}\n`)
  }

  stdout.write('\n  Clients                 Status                           Data\n')
  if (names.size === 0) stdout.write('    None configured\n')
  /** @type {string[]} */
  const notRecording = []
  for (const name of names) {
    const client = clients.get(name)
    const capture = health.get(name)
    // One state per client (LLP 0466): recording, or not. "Settings missing"
    // is the one contradiction, a client that should be recording whose
    // wiring is gone, and the attention block carries its warning.
    // @ref LLP 0466#status [implements]: a detached client reads "Not recording", with a hint and no warning
    if (client && client.configured && client.recording === false) notRecording.push(name)
    const state = client?.error ? 'Could not check'
      : client && client.configured && client.recording === false ? (HOSTED_CODEX_PICKS.includes(name) ? 'Not connected' : 'Not recording')
      : client?.capture ? describeOllamaCapture(client.capture)
      : capture?.state === 'gap' ? 'Telemetry may be interrupted'
      : capture?.state === 'unknown' ? (idle.has(name) ? 'No activity yet' : 'Capture unconfirmed')
      : client?.attached ? (troubledFor(name, client) && !GATEWAY_ROUTED_MODES.has(client.mode ?? '') ? 'Capture unconfirmed'
        : `Recording${client.mode ? ` (${printable(client.mode)})` : ''}`)
      : client?.attachable !== false && client?.configured ? 'Settings missing'
      // A probe-less source listed only by its sharing policy has no client
      // row, and it records whenever it is listed.
      : !client || client.configured ? (troubledFor(name, client) ? 'Capture unconfirmed' : 'Recording')
      : 'Not recording'
    // A missing policy on an enrolled host is unknown, never permission to sync,
    // and so is any policy on a host whose central layer cannot be read.
    const sharing = localOnly.has(name) ? 'Local only' : syncing.has(name) ? 'Sync'
      : report.layered?.hasCentral || sharingUnknown ? 'Unknown' : 'Local only'
    stdout.write(`  ${printable(name, 22).padEnd(22)}  ${state.padEnd(31)}  ${sharing}\n`)
  }
  if (syncing.size > 0) stdout.write('\n  Sync = organization sharing policy, not delivery confirmation.\n')
  for (const name of notRecording) {
    stdout.write(`\n  To record ${printable(name)} again: ${recordClientCommand(name)}\n`)
  }
  if (needsCodexRestartNote(clients.get('codex'))) stdout.write(`\n  ${CODEX_RESTART_NOTE}\n`)

  const ollama = report.clients.find(c => c.name === 'ollama')
  if (ollama?.capture) renderOllamaCapture(ollama.capture, stdout, '  ')

  renderStatusAttention(report, stdout, idle)
  stdout.write('\nMore details: hyp status --verbose\n')
}

/**
 * Configured clients the text views read as "No activity yet" rather than
 * "Capture unconfirmed": today Codex alone (issue #3080). Its transcript lane
 * answers `unknown` when no row was ever captured (LLP 0546), which is also
 * what a Codex that was never run on this machine looks like. It counts as
 * unused only when the line is that lane's (no telemetry source), no row was
 * ever captured, no history import is failing, and its sessions directory is
 * missing or empty. One directory read, first entry only; an unreadable
 * directory counts as used, so the warning stays.
 *
 * The report keeps `state: 'unknown'` and `--json` is unchanged: this is a
 * text reading of that answer, not a fourth state.
 *
 * @ref LLP 0455#compact-view [implements]: an unknown answer with no row and no sign of use reads "No activity yet" and needs no attention
 * @param {HypAwareStatusReport} report
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Set<string>>}
 */
export async function idleClients(report, env) {
  /** @type {Set<string>} */
  const idle = new Set()
  const codex = report.captureHealth.find((c) => c.client === 'codex')
  if (!codex || codex.state !== 'unknown' || codex.source !== null || codex.lastEventAt !== null) return idle
  if (report.diagnostics.some((d) => d.kind === 'backfill_failed')) return idle
  let sessions
  try {
    sessions = resolveClientSettingsPath('codex', '.codex/sessions', env, env.HOME ?? os.homedir(), { field: 'sessions' })
  } catch {
    return idle
  }
  try {
    const dir = await fsp.opendir(sessions)
    let entry
    try {
      entry = await dir.read()
    } finally {
      await dir.close()
    }
    if (entry !== null) return idle
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return idle
  }
  idle.add('codex')
  return idle
}

/**
 * @param {HypAwareStatusReport} report
 * @param {ReadonlySet<string>} [idle] clients that read "No activity yet" (see {@link idleClients})
 */
function statusAttention(report, idle = new Set()) {
  const sourceProblems = report.sources.flatMap((s) => {
    const reported = sourceHealth(s.health)
    const line = sourceHealthLine(reported)
    return line ? [`${printable(s.name)}: ${printable(reported?.lastError, MAX_ERROR_CHARS) || line}`] : []
  })
  const actions = report.clientActions?.actions.filter((a) => a.state !== 'done' && a.state !== 'n/a') ?? []
  const gaps = report.captureHealth.filter((c) => c.state === 'gap')
  const recording = new Set(report.clients.filter(c => c.configured && c.recording !== false).map(c => c.name))
  const unconfirmed = report.captureHealth.filter((c) => c.state === 'unknown' &&
    recording.has(c.client) && !idle.has(c.client))
  const needsAttention = report.overall !== 'healthy' || report.diagnostics.length > 0 ||
    sourceProblems.length > 0 || gaps.length > 0 || unconfirmed.length > 0 || actions.length > 0 ||
    report.cacheFlushFailuresTotal > 0 || report.clients.some((c) => c.error || c.capture?.state === 'failed') || !report.daemon.running
  // The verdict and the severity that produces it: an error-severity
  // diagnostic is what degrades `overall`, so reading both keeps the heading
  // from reading as an advisory on a report whose verdict contradicts its own
  // breakdown. Both are the collector's enums, never transcribed from
  // `status.json`, and the heading prints a literal rather than either value.
  const degraded = report.overall !== 'healthy' || report.diagnostics.some((d) => d.severity === 'error')

  return { sourceProblems, actions, gaps, unconfirmed, needsAttention, degraded }
}

/**
 * Both text views lead readers to the same warnings and primary next steps.
 * @param {HypAwareStatusReport} report
 * @param {{ write(chunk: string): unknown }} stdout
 * @param {ReadonlySet<string>} [idle]
 */
function renderStatusAttention(report, stdout, idle = new Set()) {
  const { sourceProblems, actions, gaps, unconfirmed, needsAttention } = statusAttention(report, idle)
  if (needsAttention) {
    stdout.write('\nAttention\n')
    if (!report.daemon.running) stdout.write('  ! Daemon is not running.\n')
    // A service file naming a program that is gone is fixed by a reinstall;
    // a restart starts the same dead path (issue #3079).
    const programMissing = report.diagnostics.some((d) => d.kind === 'daemon_program_missing')
    for (const c of gaps) {
      const events = c.lastEventAt === null ? 'no telemetry received yet' : `last telemetry ${formatEntrypointAge(c.lastEventAt)}`
      const activity = c.lastTranscriptActivityAt === null ? 'no transcript activity seen' : `transcripts active ${formatEntrypointAge(c.lastTranscriptActivityAt)}`
      stdout.write(`  ! ${printable(c.client)}: ${activity}; ${events}.\n`)
      stdout.write(`    Next: ${programMissing ? 'hyp daemon install' : 'hyp daemon restart'}\n`)
    }
    for (const c of unconfirmed) {
      const reason = c.lastEventAt === null ? 'no captured row has been verified' : 'the latest check could not confirm recording'
      stdout.write(`  ! ${printable(c.client)}: capture is unconfirmed; ${reason}.\n`)
      if (c.client === 'codex') stdout.write('    Next: hyp backfill codex --dry-run\n')
    }
    for (const d of report.diagnostics) {
      if (d.kind === 'capture_gap' && gaps.length > 0) continue
      const message = d.kind === 'maintenance_partitions_skipped' && report.maintenance
        ? `Cache maintenance left ${report.maintenance.skippedTotal} partition${report.maintenance.skippedTotal === 1 ? '' : 's'} fragmented (${formatEntrypointAge(report.maintenance.tickAt)}).`
        : printable(d.message, MAX_ERROR_CHARS)
      stdout.write(`  ! ${message}\n`)
      if (d.repair[0]) stdout.write(`    Next: ${printable(d.repair[0], MAX_ERROR_CHARS)}\n`)
    }
    for (const problem of sourceProblems) stdout.write(`  ! ${problem}\n`)
    for (const c of report.clients) {
      if (c.error) stdout.write(`  ! ${printable(c.name)}: ${printable(c.error, MAX_ERROR_CHARS)}\n`)
    }
    for (const a of actions) {
      stdout.write(`  ! ${printable(a.kind)} ${printable(a.requestKey)}: ${printable(a.state)}${a.reason ? ` (${printable(a.reason, MAX_ERROR_CHARS)})` : ''}\n`)
      if (a.state === 'refused') stdout.write(`    Next: hyp client attach ${printable(a.requestKey)} (after fixing the cause)\n`)
    }
    // Preserve the bounded failure evidence and attempt tense from LLP 0330.
    const failures = report.cacheFlushFailures.slice(0, MAX_CACHE_FLUSH_FAILURES)
    for (const f of failures) {
      stdout.write(`    ${printable(f.table, 80)}: last flush attempt failed ${formatEntrypointAge(f.failedAt)}: ${printable(f.errorMessage, MAX_FLUSH_FAILURE_CHARS)}${f.stillCoolingDown ? ' [refresh cooling down]' : ''}\n`)
    }
    if (report.cacheFlushFailuresTotal > failures.length) {
      stdout.write(`    ... and ${report.cacheFlushFailuresTotal - failures.length} more tables (hyp status --json lists them all)\n`)
    }
  } else {
    stdout.write('\nNo issues detected.\n')
  }
  stdout.write('\n  Coverage: only selected sources are recorded (hyp setup).\n')
  if (report.clients.some(c => c.name === 'codex' && c.configured) &&
      !report.activePlugins?.includes('@hypaware/codex-cloud')) {
    stdout.write('\n  Local Codex capture does not cover Codex Cloud or ChatGPT Work. Select those sources with hyp setup to record hosted chats.\n')
  }
}

/**
 * Privacy notices stay visible in both text views.
 * @param {HypAwareStatusReport} report
 * @param {{ write(chunk: string): unknown }} stdout
 * @param {string} [indent]
 */
function renderSharingNotices(report, stdout, indent = '  ') {
  // Never-silent withholding (LLP 0069 R9): only rendered when a directory
  // is actually excluded, so an ordinary host's text output is unchanged.
  if (report.usagePolicy && report.usagePolicy.localOnlyDirCount > 0) {
    stdout.write(
      `${indent}local-only:      withholding ${report.usagePolicy.localOnlyDirCount} directories from forwarding (recorded locally)\n`
    )
  }

  // What happens the next time the user works somewhere new (LLP 0200).
  // Enrolled hosts only: on a machine with no server the question has no
  // stakes and the hook is inert (LLP 0106 #enrolled-only), so a solo
  // host's text output is unchanged. Both modes are stated - the default
  // is the one with data consequences, so it is exactly the one that must
  // not be silent.
  if (report.layered?.hasCentral && report.usagePolicy) {
    stdout.write(
      report.usagePolicy.folderAskPending
        ? `${indent}new folders:     asked about once each, and still collected (set on an older version; the daemon applies "not collected until you answer" when it next starts)\n`
        : report.usagePolicy.folderAsk === 'sync'
        ? `${indent}new folders:     sync without asking (\`hyp privacy folders ask\` to collect nothing from a new folder until you answer)\n`
        // @ref LLP 0622#copy [implements]: status names what the ask does to collection, not only that it asks
        : `${indent}new folders:     not collected until you answer (\`hyp privacy set <path> sync|local-only|ignore\`; \`hyp privacy folders sync\` to stop waiting)\n`
    )
  }

  // Never-silent first-sync hold (LLP 0100 R9): only rendered while a hold is
  // actually live, so an ordinary (never-enrolled, or past-deadline) host's
  // text output is unchanged.
  if (report.firstSyncHoldDeadline !== null) {
    stdout.write(
      `${indent}first sync:      held until ${formatFirstSyncDeadline(report.firstSyncHoldDeadline)} (review with the hypaware-privacy skill; \`hyp sync\` sends it now)\n`
    )
  } else if (report.firstSyncRelease) {
    const release = report.firstSyncRelease
    stdout.write(`${indent}first sync:      released early by ${release.hyp_confirmed_by} at ${formatFirstSyncDeadline(Date.parse(release.ts))} (last release; human approval unverified)\n`)
  }
}

/**
 * Render the V1 status report as a stable JSON shape. Consumers may
 * pin keys without dispatching on platform; missing values surface as
 * `null` rather than being omitted, so smoke assertions can probe
 * specific fields directly.
 *
 * Excludes any `@hypaware/central` and `@hypaware/gascity` keys per
 * V1 contract (Phase 8 bead): the V1 surface must not require either.
 *
 * @param {{
 *   report: HypAwareStatusReport,
 *   clientNames: string[],
 *   datasets: { name: string, plugin: string }[],
 *   cacheRoot: string,
 *   info?: ReturnType<typeof versionInfo>,
 * }} args
 */
export function renderStatusJson({ report, clientNames, datasets, cacheRoot, info }) {
  const gateways = report.gateways ?? []
  return {
    overall: report.overall,
    // Which install answered and the gateway id it forwards under. Additive:
    // `gateway_id` is null on a host that never enrolled or has no id yet.
    // @ref LLP 0455#identity [implements]: --json carries the same identity the text views print
    identity: {
      version: info?.version ?? null,
      node: info?.node ?? null,
      platform: info?.platform ?? null,
      arch: info?.arch ?? null,
      hyp_home: info?.hypHome ?? null,
      gateway_id: gateways.find((g) => g.gatewayId !== null)?.gatewayId ?? null,
      gateways: gateways.map((g) => ({ sink: g.sink, gateway_id: g.gatewayId, state: g.state })),
    },
    config: {
      path: report.configPath,
      exists: report.configExists,
      valid: report.configValid,
    },
    // V1 stable shape: array of `{name}` so consumers can pin keys
    // without needing to know the version. The collector currently
    // does not track per-plugin version (Phase 2 set version on each
    // entry but it was always 'unknown'); keeping the field reserved
    // lets later phases populate it without breaking smokes. On a
    // centrally-managed host each entry also carries its layer
    // provenance (LLP 0031).
    active_plugins: report.activePlugins.map((name) => ({
      name,
      ...(report.layered
        ? { provenance: report.layered.centralPlugins.includes(name) ? 'central' : 'local' }
        : {}),
    })),
    daemon: {
      installed: report.daemon.installed,
      loaded: report.daemon.loaded,
      running: report.daemon.running,
      state: report.daemon.state ?? 'unknown',
      pid: report.daemon.pid ?? null,
      mode: report.daemon.mode ?? null,
      run_id: report.daemon.runId ?? null,
      platform: report.daemon.platform,
      ...(report.daemon.processes ? { processes: report.daemon.processes } : {}),
      ...(report.daemon.error ? { error: report.daemon.error } : {}),
    },
    ...(report.selfUpdate ? { self_update: report.selfUpdate.json } : {}),
    // The state here is the collector's, the same value the text plane prints,
    // and not the word `status.json` recorded: a source whose daemon is not
    // running is not started, on either plane. The dead run's own last write
    // stays readable, byte-exact, from `hyp daemon status --json` (#1416).
    // @ref LLP 0385#sources-state-is-a-verdict [implements]: --json is a machine rendering of this report, not a second data source with different epistemics
    sources: report.sources.map((s) => {
      const health = sourceHealthJson(sourceHealth(s.health))
      const summary = summaryLineOf(s)
      return {
        name: s.name,
        plugin: s.plugin,
        state: s.state,
        ...(report.layered
          ? { provenance: report.layered.centralPlugins.includes(s.plugin) ? 'central' : 'local' }
          : {}),
        ...(s.error ? { error: s.error } : {}),
        ...(health ? { health } : {}),
        ...(summary !== undefined ? { summary_line: summary } : {}),
      }
    }),
    sinks: report.sinks.map((s) => ({
      instance: s.instance,
      plugin: s.plugin,
      kind: s.kind,
      ...(report.layered
        ? { provenance: report.layered.centralSinks.includes(s.instance) ? 'central' : 'local' }
        : {}),
      ...(s.lastTickAt ? { last_tick_at: s.lastTickAt } : {}),
      ...(s.lastSuccessAt ? { last_success_at: s.lastSuccessAt } : {}),
    })),
    // Backwards-compatible shape: array of registered client names.
    // Phase 8 attach detail lives under `client_attach`.
    clients: clientNames,
    client_attach: report.clients.map((c) => ({
      name: c.name,
      configured: c.configured,
      recording: c.configured && c.recording !== false,
      // `attached` stays a boolean for every row so a consumer can keep
      // pinning it; `attachable: false` is what says the boolean carries no
      // information for this client (#544).
      attachable: c.attachable !== false,
      attached: c.attached,
      ...(report.layered
        ? { provenance: report.layered.centralPlugins.includes(c.plugin) ? 'central' : 'local' }
        : {}),
      ...(c.settingsPath ? { settings_path: c.settingsPath } : {}),
      ...(c.version ? { version: c.version } : {}),
      ...(c.port ? { port: c.port } : {}),
      // The attach mode the marker records (`base_url` / `proxy` / `otel`),
      // so a machine can be seen to be on the third mode without opening
      // the settings file (LLP 0258's consequence).
      ...(c.mode ? { mode: c.mode } : {}),
      ...(c.error ? { error: c.error } : {}),
    })),
    // Picked clients grouped by provenance (LLP 0132 #never-silent). Null on
    // a solo host with no central layer, so the V1 JSON shape is unchanged.
    client_sync: report.clientSync
      ? { syncing: report.clientSync.syncing, local_only: report.clientSync.localOnly }
      : null,
    // Client surfaces the daemon's gateway actually produced rows for (LLP
    // 0164). Always an array so a consumer can pin the key; empty means "no
    // daemon has recorded any", which is not the same as "no traffic ever" -
    // the cache is the durable record, this is only the activity signal.
    // @ref LLP 0164#status-reads-it-from-the-status-file [implements]: --json carries the machine-readable last-seen list
    recent_entrypoints: report.recentEntrypoints.map((e) => ({
      entrypoint: e.entrypoint,
      client_name: e.clientName,
      last_seen: e.lastSeen,
      rows: e.rows,
    })),
    // What the daemon's last maintenance tick deliberately left fragmented
    // (LLP 0228). Null until a daemon has reported a tick: absent is "no tick
    // has said", which is not "nothing is frozen".
    maintenance: report.maintenance
      ? {
        tick_at: report.maintenance.tickAt,
        partitions_visited: report.maintenance.partitionsVisited,
        skipped_total: report.maintenance.skippedTotal,
        reasons: report.maintenance.reasons,
        skipped: report.maintenance.partitions.map((p) => ({
          dataset: p.dataset,
          partition: p.partition,
          reason: p.reason,
          ...(p.dataFiles !== undefined ? { data_files: p.dataFiles } : {}),
          ...(p.failedAt ? { failed_at: p.failedAt } : {}),
        })),
      }
      : null,
    // Capture health per otel-attached client (LLP 0257 S17). Always an
    // array so a consumer can pin the key; empty means no configured client
    // is otel-attached, which keeps the pre-otel payload shape unchanged.
    // Timestamps follow the null-not-omitted contract: `last_event_at:
    // null` is the actionable answer ("attached, nothing ever arrived"),
    // not a missing field.
    // @ref LLP 0257#status-and-health [implements]: --json carries the machine-readable comparison the text line renders
    capture_health: report.captureHealth.map((c) => ({
      client: c.client,
      source: c.source,
      last_event_at: c.lastEventAt,
      last_transcript_activity_at: c.lastTranscriptActivityAt,
      attached_at: c.attachedAt,
      listener_started_at: c.listenerStartedAt,
      gap_seconds: Math.round(c.gapMs / 1000),
      state: c.state,
    })),
    // The machine copy of the capture-health section's flush-failure lines
    // (LLP 0322). Always an array, empty on a healthy install, and uncapped:
    // the text plane names at most eight and points its overflow line here,
    // so this array must carry every failing table or the pointer is a lie.
    //
    // `error_message` is the value plane and the rendered line is the prose
    // plane, the split LLP 0225 settled: no character is stripped or escaped
    // out of this one, so a program reading it gets the bytes the stamp
    // holds. Each entry is bounded even so, and the comment must not claim
    // otherwise: `readFlushFailure` clamps at 512 on the way in, because the
    // stamp is a file this process may not have written, and `table` is a
    // display label that `sanitizeLabel` has already cleaned and clamped
    // upstream.
    // @ref LLP 0330#capture-health-line [implements]: the stamp rides --json as two stable keys
    cache_flush_failures: report.cacheFlushFailures.map((f) => ({
      table: f.table,
      failed_at: f.failedAt,
      error_message: f.errorMessage,
      still_cooling_down: f.stillCoolingDown,
    })),
    // The exact count beside the list. Equal to the array's length now that
    // the array is uncapped, and kept as the stable key the text plane's
    // overflow arithmetic reads; the equality is an invariant.
    cache_flush_failures_total: report.cacheFlushFailuresTotal,
    datasets: datasets.map((d) => ({ name: d.name, plugin: d.plugin })),
    cache: {
      dir: cacheRoot,
      retention_days: report.retention.days,
      retention_source: report.retention.source,
      size_bytes: report.cache.totalBytes,
      oldest_partition_date: report.cache.oldestDate,
    },
    recent_error_count: report.recentErrorCount,
    // Machine-local local-only directory withholding (LLP 0069 R9). Null
    // only when the exclusion list itself could not be read (see the
    // `local_only_list_unreadable` diagnostic).
    usage_policy: report.usagePolicy
      ? {
        local_only_dir_count: report.usagePolicy.localOnlyDirCount,
        folder_ask: report.usagePolicy.folderAsk,
      }
      : null,
    // Pending first-sync export hold (LLP 0101 / LLP 0100 R9): null once the
    // hold has expired or was never written, exactly matching the sink
    // driver's own fail-open read of the marker.
    first_sync_release: report.firstSyncRelease ?? null,
    first_sync_hold: report.firstSyncHoldDeadline !== null
      ? {
        deadline: new Date(report.firstSyncHoldDeadline).toISOString(),
        deadline_ms: report.firstSyncHoldDeadline,
      }
      : null,
    // Two-layer provenance (LLP 0031). Null on a host that never joined,
    // so the V1 JSON shape is unchanged for ordinary installs.
    config_layers: report.layered
      ? {
        central: true,
        central_plugins: report.layered.centralPlugins,
        central_sinks: report.layered.centralSinks,
        central_query_ignored: report.layered.centralQueryIgnored,
        local_not_applied: report.layered.drops.map((d) => ({
          section: d.section,
          key: d.key,
          reason: d.reason,
          ...(d.detail ? { detail: d.detail } : {}),
        })),
      }
      : null,
    // Remote-config apply state (LLP 0025). All-null until the gateway
    // applies its first centrally-served config.
    remote_config: report.remoteConfig
      ? {
        running_etag: report.remoteConfig.runningEtag,
        probation: report.remoteConfig.probation
          ? {
            etag: report.remoteConfig.probation.etag,
            applied_at: report.remoteConfig.probation.applied_at,
            until: report.remoteConfig.probation.until,
          }
          : null,
        last_rollback: report.remoteConfig.lastRollback,
        bad_etag: report.remoteConfig.badEtag,
      }
      : null,
    // Client-action reconciler state (LLP 0036 / 0041). Null until a
    // backfill-on-join target is configured or a pass has run; a `failed`
    // entry is informational and never affects `overall`.
    client_actions: report.clientActions
      ? report.clientActions.actions.map((a) => ({
        kind: a.kind,
        request_key: a.requestKey,
        state: a.state,
        ...(a.rows !== undefined ? { rows: a.rows } : {}),
        ...(a.at ? { at: a.at } : {}),
        ...(a.reason ? { reason: a.reason } : {}),
        ...(a.lastAttempt ? { last_attempt: a.lastAttempt } : {}),
        ...(a.attempts !== undefined ? { attempts: a.attempts } : {}),
      }))
      : null,
    // Proxy-mode trust (LLP 0237 / LLP 0239). Additive: the key is emitted on
    // every platform, and is `null` wherever the question does not apply (not
    // darwin, or no CA), following this renderer's null-not-omitted contract
    // rather than leaving an ordinary install's payload byte-identical to V1.
    // `ca_trusted` / `launchd_env_set` are tri-state: `null` means the probe
    // could not run, which a consumer must not read as "not trusted".
    // @ref LLP 0237#consequences [implements]: --json carries the trust state next to the CA fingerprint
    // @ref LLP 0238#consequences [implements]: and the full permitted host set the grant covers
    proxy_trust: report.proxyTrust
      ? {
        ca_fingerprint: report.proxyTrust.caFingerprint,
        permitted_hosts: report.proxyTrust.hosts,
        ca_trusted: report.proxyTrust.trusted,
        launchd_env_set: report.proxyTrust.launchdEnvSet,
        // Whether the CA is live or residue, which neither probe above can
        // answer and which decides whether purging it is safe. Tri-state like
        // its siblings: `null` means the config could not be read, which a
        // consumer must not read as "proxy_mode is off".
        proxy_mode_configured: report.proxyTrust.proxyModeConfigured,
      }
      : null,
    diagnostics: report.diagnostics.map((d) => ({
      severity: d.severity,
      kind: d.kind,
      message: d.message,
      repair: d.repair,
      ...(d.pointer ? { pointer: d.pointer } : {}),
    })),
  }
}

/**
 * A source's own report of itself, as the machine plane spells it: the
 * validated fields under this surface's snake_case spelling.
 *
 * @param {SourceHealth | undefined} health
 * @returns {Record<string, unknown> | undefined}
 * @ref LLP 0394#health-rides-beside-state [implements]: the reported fields reach an operator, under their published names
 */
function sourceHealthJson(health) {
  if (!health) return undefined
  return {
    ...(health.state !== undefined ? { state: health.state } : {}),
    ...(health.message !== undefined ? { message: health.message } : {}),
    ...(health.rowsWritten !== undefined ? { rows_written: health.rowsWritten } : {}),
    ...(health.lastError !== undefined ? { last_error: health.lastError } : {}),
  }
}

/**
 * A source's own one-line summary (`details.summary_line`), when it publishes
 * one and is running. Unlike the health line, it prints in every state,
 * healthy included. Any source may publish one. A source that is not running is skipped, because its line was
 * written by a run that is gone and would describe a past state as current.
 *
 * @param {{ state?: string, details?: object }} source
 * @returns {string | undefined} the raw recorded line, for --json
 * @ref LLP 0491#scope [implements]: keep the generic source summary independent of graph replication
 */
function summaryLineOf(source) {
  if (source.state !== 'started') return undefined
  const details = source.details
  if (!details || typeof details !== 'object') return undefined
  const line = /** @type {Record<string, unknown>} */ (details).summary_line
  return typeof line === 'string' && line.trim() !== '' ? line : undefined
}

/**
 * {@link summaryLineOf}, made safe for a terminal.
 *
 * @param {{ state?: string, details?: object }} source
 * @returns {string | undefined}
 */
function sourceSummaryLine(source) {
  const line = summaryLineOf(source)
  return line === undefined ? undefined : printable(line, MAX_ERROR_CHARS) || undefined
}

/**
 * The one text line a source's own report earns, or nothing.
 *
 * Only a source saying something is wrong prints: a `lastError`, or a state
 * of `degraded`, `error` or `stopped`. Every healthy install reports a
 * `message` and a `rowsWritten` on every tick, and a line per source per
 * run would bury the block this is meant to make legible; those two stay on
 * the machine plane, which is read by something that can filter.
 *
 * @param {SourceHealth | undefined} health
 * @returns {string | undefined}
 * @ref LLP 0394#quiet-when-healthy [implements]: the text plane speaks only for a source reporting trouble
 */
function sourceHealthLine(health) {
  if (!health) return undefined
  const state = health.state ?? ''
  const lastError = printable(health.lastError, MAX_ERROR_CHARS)
  if (!lastError && state !== 'degraded' && state !== 'error' && state !== 'stopped') return undefined
  const detail = lastError || printable(health.message, MAX_ERROR_CHARS)
  return `reports ${state || 'a failure'}${detail ? `: ${detail}` : ''}`
}

/**
 * How much of an `error` line a hostile file may spend. Wider than a label's
 * 120, because unlike a name this carries a real error message - typically an
 * fs or parser error naming a full path - and the clamp exists to stop the
 * line being bloated, not to bound an identifier. Cutting a path short is the
 * one way this cleaning could cost a reader an answer.
 */
const MAX_ERROR_CHARS = 400

/**
 * A string on its way into the text surface, made safe to print.
 *
 * `renderStatusText` is the last point before a terminal, and not everything
 * it interpolates was written by this build. Several of these strings were
 * read back out of `status.json` (`daemon.state`, `daemon.mode`, and - with
 * no runtime attached - every `sources[]` / `sinks[]` entry), and that file
 * is a *file*: core cannot assume the daemon that wrote it was this version,
 * this build, or well behaved. The remote-config block prints etags authored
 * by whatever server the install joined, read back through a local state file
 * that nothing validates; the client block prints an attach probe's error,
 * which for a settings file that is not valid JSON is `JSON.parse`'s message
 * and therefore quotes an excerpt of that file verbatim. Any of them can
 * carry an escape sequence that repaints the operator's screen or a newline
 * that forges a plausible extra status line.
 *
 * Cleaning happens *here* rather than in the collector because `--json`
 * renders the same values for a program, which escapes for itself and must
 * receive what was actually recorded (LLP 0225): escaping is a render's job,
 * and only of the render a person reads. That is not merely a display
 * nicety, either - `sources[].name` and `sinks[].instance` are identity keys
 * as well as `--json` contract, and cleaning at the interpolation closes the
 * terminal path while leaving both intact, including the raw values the
 * provenance lookups below match on.
 *
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 * @ref LLP 0225#decision [implements]: the text surface escapes what a person reads; --json stays byte-exact
 * @ref LLP 0164#status-reads-it-from-the-status-file [constrained-by]: what core reads back out of status.json is cleaned at the last point before render, whichever field it came from
 */
function printable(value, max) {
  return sanitizeLabel(value, max) ?? ''
}

/**
 * How much of a flush failure's message the capture-health line quotes. Wider
 * than `sanitizeLabel`'s default because this value is a sentence rather than
 * a name, and still bounded because it is one line among many.
 */
const MAX_FLUSH_FAILURE_CHARS = 200

/**
 * How many failing tables the text plane names. A terminal legibility bound
 * and only that, which is why it lives here beside the renderer rather than
 * in the collector: the exact total rides beside the list, and `--json`
 * carries every entry, because it is where this cap's overflow line points.
 * @ref LLP 0330#count-beside-cap [implements]: the cap bounds the terminal block, never the incident or the machine plane
 */
const MAX_CACHE_FLUSH_FAILURES = 8

/**
 * Render the V1 status report as human-friendly text. Mirrors the
 * JSON shape but groups sections and surfaces diagnostics + repair
 * suggestions at the bottom.
 *
 * @param {{
 *   report: HypAwareStatusReport,
 *   clientNames: string[],
 *   datasets: { name: string, plugin: string }[],
 *   cacheRoot: string,
 *   stdout: { write(chunk: string): unknown },
 *   env?: NodeJS.ProcessEnv,
 *   info?: ReturnType<typeof versionInfo>,
 *   idle?: ReadonlySet<string>,
 * }} args
 */
export function renderStatusText({ report, clientNames, datasets, cacheRoot, stdout, env, info, idle = new Set() }) {
  const section = (/** @type {string} */ label) => stdout.write(`\n  ${label}:\n`)
  stdout.write('hypaware\n')
  stdout.write(`  overall:  ${report.overall}\n`)
  if (info) {
    stdout.write(`  version:  ${info.version} (node ${info.node}, ${info.platform} ${info.arch})\n`)
    stdout.write(`  hyp_home: ${info.hypHome}\n`)
  }
  stdout.write(`  gateway:  ${describeGateways(report.gateways)}\n`)
  const configState = report.configExists
    ? (report.configValid ? 'ok' : 'invalid')
    : 'missing'
  stdout.write(`  config:   ${report.configPath} (${configState})\n`)

  const daemonLine = describeDaemon(report.daemon)
  stdout.write(`  daemon:   ${daemonLine}\n`)

  // Quiet when healthy: the line appears only when self-update is off,
  // skipped, degraded, or a newer release is waiting.
  if (report.selfUpdate?.line) {
    stdout.write(`  ${report.selfUpdate.line}\n`)
  }
  if (report.selfUpdate?.note) {
    stdout.write(`  ${printable(report.selfUpdate.note, MAX_ERROR_CHARS)}\n`)
  }
  if (report.assetCoverage) {
    stdout.write(`  ${printable(report.assetCoverage, MAX_ERROR_CHARS)}\n`)
  }

  renderStatusAttention(report, stdout, idle)

  section('active plugins')
  if (report.activePlugins.length === 0) {
    stdout.write('    (none - no config or no plugins selected)\n')
  } else {
    // The list is the configured set, so a plugin that did not activate still
    // belongs on it, tagged: unqualified, the line claims it is running when
    // some or all of what it contributes is not. How much is not, the reason,
    // and the repair are in the diagnostics block.
    //
    // "did not activate", not "failed to activate": one of the two doors into
    // this set is a plugin the dependency resolver eliminated, which never ran
    // a line of its own code to fail in (issue #1580). The wording is the one
    // `hyp plugin list` already uses for the same set on the same install.
    const failed = new Set(report.failedPlugins)
    for (const name of report.activePlugins) {
      const tag = failed.has(name) ? '  [did not activate]' : ''
      stdout.write(`    - ${name}${provenanceTag(report.layered, isCentralPlugin(report.layered, name))}${tag}\n`)
    }
  }

  section('sources')
  if (report.sources.length === 0) {
    stdout.write('    (none)\n')
  } else {
    for (const s of report.sources) {
      stdout.write(`    - ${printable(s.name)}  (${printable(s.plugin)})  [${printable(s.state)}]${provenanceTag(report.layered, isCentralPlugin(report.layered, s.plugin))}\n`)
      const summary = sourceSummaryLine(s)
      if (summary) stdout.write(`        ${summary}\n`)
      const health = sourceHealthLine(sourceHealth(s.health))
      if (health) stdout.write(`        ${health}\n`)
    }
  }

  section('sinks')
  if (report.sinks.length === 0) {
    // No sink rows on a host whose central layer cannot be read is not a
    // known absence: that layer may name destinations this report cannot see.
    stdout.write(centralSharingUnknown(report)
      ? '    (none visible - organization config could not be read)\n'
      : '    (none - keeping captured data local only)\n')
  } else {
    for (const s of report.sinks) {
      // A row recovered from the status file and backed by no live handle
      // carries no plugin or kind (issue #2494): name what is known, never `(, )`.
      const meta = [printable(s.plugin), printable(s.kind)].filter(Boolean).join(', ')
      stdout.write(`    - ${printable(s.instance)}${meta ? `  (${meta})` : ''}${provenanceTag(report.layered, isCentralSink(report.layered, s.instance))}\n`)
    }
  }

  section('clients')
  // A probe that could not answer at all carries `error`, and the text surface
  // is where a human reads status. Collapsing such a client into `(none)`, or
  // printing it as a bare `not attached`, restores exactly the wrong negative
  // indistinguishable from a right one that the `error` field exists to end -
  // and an unresolvable client is typically not `configured`, so the collapse
  // would otherwise catch it. `--json` already carries the field.
  // @ref LLP 0045#settings_file-is-home-relative-and-a-violation-is-loud [implements]: a probe error is loud on the text surface too, not only under --json
  if (clientNames.length === 0 && report.clients.every((c) => !c.configured && !c.error)) {
    stdout.write('    (none)\n')
  } else {
    // Surface the union of registered clients (from the gateway) and
    // configured/attached clients (from the report). Each line shows
    // configured + attached state so a missing attach jumps out.
    const seen = new Set()
    for (const c of report.clients) {
      seen.add(c.name)
      const state = []
      state.push(c.configured ? 'configured' : 'not in config')
      // @ref LLP 0466#status [implements]: the verbose row names the recording state beside the attach facts
      if (c.configured && c.recording === false) state.push('not recording')
      // A client with no attach probe has no attach state to report: printing
      // `not attached` for it invites a `hyp client attach` that is a documented
      // no-op and can never change the line (#544). Where there is an attach,
      // the marker's mode rides the attached state (`attached (otel)`), so a
      // machine that just migrated modes is visibly on the new one from the
      // surface a human reads, not only under --json (LLP 0258's consequence,
      // completed by the LLP 0262 migration). Markers that predate modes carry
      // none and keep the bare word. The mode goes through `printable` because
      // it is read back off the client's own settings file, which a hand edit
      // can fill with anything: an unsanitized value here would let a settings
      // file drive the operator's terminal, which is what LLP 0225 exists to
      // stop. A value that sanitizes away entirely leaves the bare word.
      // @ref LLP 0229#status-derives-by-the-same-gate [implements]: the clients row says attach n/a, not "not attached", for a probe-less client
      // @ref LLP 0225#one-vocabulary [implements]: a label lifted off disk is stripped before it reaches the terminal
      const mode = printable(c.mode)
      state.push(
        c.attachable === false
          ? 'attach n/a'
          : c.attached
            ? (mode ? `attached (${mode})` : 'attached')
            : 'not attached'
      )
      stdout.write(`    - ${c.name}  [${state.join(', ')}]${provenanceTag(report.layered, isCentralPlugin(report.layered, c.plugin))}\n`)
      if (c.configured && c.recording === false) stdout.write(`        to record it again: ${recordClientCommand(c.name)}\n`)
      if (needsCodexRestartNote(c)) stdout.write(`        ${CODEX_RESTART_NOTE}\n`)
      // The probe's error is not this build's prose: a settings file that is
      // not valid JSON surfaces here as `JSON.parse`'s message, which echoes
      // an excerpt of the file back. The client wrote that file, so it is
      // cleaned on the way into the line.
      if (c.error) stdout.write(`        error: ${printable(c.error, MAX_ERROR_CHARS)}\n`)
    }
    for (const name of clientNames) {
      if (seen.has(name)) continue
      stdout.write(`    - ${name}  [registered]\n`)
    }
  }

  // Never-silent client sync split (LLP 0188 #never-silent): on an enrolled
  // host the configured sources divide into what forwards (`syncing`, the
  // default for everything) and what the user opted out (`local-only`), so
  // a withheld source is never invisible. Null (a solo host) leaves the V1
  // surface unchanged.
  if (report.clientSync) {
    const list = (/** @type {string[]} */ names) => (names.length > 0 ? names.join(' · ') : '(none)')
    stdout.write(
      `    syncing: ${list(report.clientSync.syncing)} - local-only: ${list(report.clientSync.localOnly)}\n`
    )
  } else if (centralSharingUnknown(report)) {
    stdout.write('    syncing: unknown - local-only: unknown (organization config could not be read)\n')
  }

  // Which client surfaces have actually produced rows, and when (LLP 0164).
  // This is the line that answers "did Claude Desktop's 3p route land?"
  // without a query. It counts gateway entrypoints, so it names only clients
  // whose traffic crosses the gateway: Codex left that path in LLP 0429 and
  // Claude Code in LLP 0262, and neither appears here any more. Rendered only when
  // the daemon recorded something, so an install that has never captured
  // keeps the V1 text surface unchanged; the entrypoint strings are printed
  // verbatim because they are the client's to choose, and they are the exact
  // values a follow-up `ai_gateway_messages` query filters on.
  // @ref LLP 0164#status-reads-it-from-the-status-file [implements]: hyp status names recent client surfaces and their age
  if (report.recentEntrypoints.length > 0) {
    section('recent clients')
    for (const e of report.recentEntrypoints) {
      const client = e.clientName ? `  (${e.clientName})` : ''
      stdout.write(
        `    - ${e.entrypoint}${client}  last seen ${formatEntrypointAge(e.lastSeen)}, ${e.rows} row${e.rows === 1 ? '' : 's'}\n`
      )
    }
  }

  // Capture health for otel-attached clients (LLP 0257 S17): the line that
  // answers "is the telemetry path keeping up with what the client itself is
  // doing?", which no other line can be read for - `recent clients` above
  // only knows what WAS captured, and a silent capture gap is precisely rows
  // that never arrived. Rendered only when a configured client is
  // otel-attached, so every other install's text surface is unchanged; the
  // `[telemetry may be interrupted]` tag points at the diagnostics block, which carries the
  // repair.
  // @ref LLP 0257#status-and-health [implements]: hyp status renders last event seen vs last transcript activity
  //
  // The same section carries the other way capture stops reaching the query
  // cache: rows that were captured fine and then failed the spool-to-cache
  // flush. LLP 0322 gave that failure a stamp and a cooldown, and a query
  // inside the window is told the cache may be stale with no way to learn
  // why short of reading spool internals. This is the line that says why.
  // It sits beside the otel lines rather than beside `cache size` because
  // it is the same question those answer - is what was captured reaching the
  // place queries read? - and deliberately nowhere near the freshness
  // timestamp, which quotes the last write that actually happened and would
  // become a lie if a failed attempt fed it.
  // Two refs because the two documents hold different ends. LLP 0330 decides
  // that the stamp is rendered here, on this line and in `--json` (LLP 0322
  // deliberately did not: `#degrade-reaches-the-signals` scopes its signal to
  // the span status code and `queryRunsTotal`). LLP 0322 constrains the shape
  // the line has to hold to: it may say why a retry is paced and it may not
  // read as a write that happened, which is why the line quotes an attempt
  // and sits nowhere near the freshness timestamp.
  // @ref LLP 0330#capture-health-line [implements]: the stamp renders on the capture-health line
  // @ref LLP 0322#what-the-stamp-is-not [constrained-by]: a rendered stamp stays a reason for a paced retry, never a freshness claim
  if (report.captureHealth.length > 0 || report.cacheFlushFailures.length > 0) {
    section('capture health')
    for (const c of report.captureHealth) {
      const tag = c.state === 'gap'
        ? '  [telemetry may be interrupted]'
        : c.state === 'unknown' ? (idle.has(c.client) ? '  [no activity yet]' : '  [capture unconfirmed]') : ''
      // A marker-less client captures by transcript sweep, not telemetry: its
      // entry's one timestamp is the newest cached row, and it has no
      // transcript-activity comparison to show.
      // @ref LLP 0546#newest-partition: the transcript lane's entry carries the newest cached row
      if (report.clients.some((r) => r.name === c.client && !r.attachable)) {
        const rows = c.lastEventAt !== null
          ? `last captured row ${formatEntrypointAge(c.lastEventAt)}`
          : 'no captured rows yet'
        stdout.write(`    - ${c.client}  ${rows}${tag}\n`)
        continue
      }
      const events = c.lastEventAt !== null
        ? `last event ${formatEntrypointAge(c.lastEventAt)}`
        : 'no events yet'
      const transcripts = c.lastTranscriptActivityAt !== null
        ? `last transcript activity ${formatEntrypointAge(c.lastTranscriptActivityAt)}`
        : 'no transcript activity'
      stdout.write(`    - ${c.client}  ${events}, ${transcripts}${tag}\n`)
    }
    const namedFailures = report.cacheFlushFailures.slice(0, MAX_CACHE_FLUSH_FAILURES)
    for (const f of namedFailures) {
      // Through `printable` like every other collector-sourced string on this
      // surface: the stamp is a file on disk written by some other process,
      // so its message reaches a TTY with no guarantee of being short,
      // printable, or single-line. `--json` still carries it byte-exact.
      const why = printable(f.errorMessage, MAX_FLUSH_FAILURE_CHARS) || 'no error message was recorded'
      const tag = f.stillCoolingDown ? '  [refresh cooling down]' : ''
      stdout.write(`    - cache flush (${printable(f.table, 80)})  last attempt failed ${formatEntrypointAge(f.failedAt)}: ${why}${tag}\n`)
    }
    // The count beside the capped list, as the maintenance block does below:
    // the list is bounded, the size of the incident is not. Nine failing
    // tables and forty failing tables are different incidents, and this
    // section exists to answer which one is happening.
    //
    // Both halves of that block's shape now. LLP 0228#last-tick-only pairs
    // the count with a pointer to where the rest are listed, and the
    // maintenance line spends it on `hyp query maintain --dry-run`. This one
    // spends it on `hyp status --json`, which carries every failing table
    // because the machine plane is uncapped.
    // @ref LLP 0330#count-beside-cap [implements]: the overflow line's pointer goes to the uncapped machine plane
    const unnamed = report.cacheFlushFailuresTotal - namedFailures.length
    if (unnamed > 0) {
      stdout.write(`    ... and ${unnamed} more table${unnamed === 1 ? '' : 's'} whose last flush failed (hyp status --json lists them all)\n`)
    }
  }

  // Proxy mode's two invisible preconditions (LLP 0237, LLP 0239). Rendered
  // only where the question applies - macOS with a CA on disk - so an ordinary
  // install's text output is unchanged and a Linux host is never told about a
  // keychain it does not have. This is the line that answers "the password
  // dialog was cancelled last month" and "the CA was re-minted and the
  // keychain still trusts the old one", neither of which any other line here
  // can be read for.
  //
  // The permitted hosts are named here and not only in the attach dialog: the
  // grant covers every provider host the product can intercept, so on an
  // install that captures Claude alone it is wider than anything the config
  // shows, and after attach this is the only place it can be re-read.
  // @ref LLP 0237#consequences [implements]: the trust state is reported next to the CA fingerprint, so a cancelled dialog is diagnosable without re-running attach
  // @ref LLP 0238#consequences [implements]: hyp status names all permitted hosts, so the standing grant stays informed and not just the moment it was asked for
  // @ref LLP 0239#terminals-predating-attach [implements]: and next to it, whether the launchd environment carries the variable
  if (report.proxyTrust) {
    section('proxy trust')
    stdout.write(`    ca fingerprint: ${report.proxyTrust.caFingerprint}\n`)
    stdout.write(`    permitted:      ${describePermittedHosts(report.proxyTrust.hosts)}\n`)
    stdout.write(`    login keychain: ${describeCaTrust(report.proxyTrust.trusted)}\n`)
    stdout.write(`    launchd env:    ${describeLaunchdEnv(report.proxyTrust.launchdEnvSet)}\n`)
    // Three facts with no verb is what this block used to be, and since
    // LLP 0262 the claude attach neither installs nor reads either mechanism,
    // so nothing else on the machine names what acts on them. What the note
    // may say depends on whether the CA is live: `proxy_mode: true` has the
    // gateway re-mint and present it on every start, so a purge there is not
    // tidying up, it is deleting the key the running interception terminates
    // TLS with. Residue gets the purge; live proxy capture gets told what
    // still depends on the CA and nothing to run; a config we could not read
    // gets neither, because "cannot tell" is not "safe to delete".
    //
    // The live branch names no client: `proxy_mode` is retained for codex,
    // claude-desktop, openclaw, hermes, and raw SDK traffic, so the client
    // this CA is actually serving here is not knowable from the trust state.
    // The residue branch has to name one, because `hyp client detach` takes a
    // client; that command detaches it as well as purging, which the note
    // states rather than leaving the user to discover it.
    // @ref LLP 0262#migration [implements]: the CA and any trust it was granted outlive the migration and end at `detach --purge`, never at another attach
    if (report.proxyTrust.proxyModeConfigured === null) {
      stdout.write(
        '    note:           the config could not be read, so whether this CA is live or residue is unknown\n'
      )
      stdout.write(
        '                    fix the config first: purging a CA a proxy_mode gateway presents breaks capture\n'
      )
    } else if (report.proxyTrust.proxyModeConfigured) {
      stdout.write(
        '    note:           proxy_mode is on, so the gateway still terminates TLS with this CA\n'
      )
      stdout.write(
        '                    the clients captured through the proxy need it; turn proxy_mode off before purging\n'
      )
    } else {
      stdout.write(
        '    note:           only proxy_mode capture uses this CA, and no plugin here is configured for it\n'
      )
      stdout.write(
        "                    'hyp client detach claude --purge' removes the CA, its keychain trust, and the launchd env\n"
      )
      stdout.write(
        '                    it detaches claude on the way, so re-attach it afterwards to keep capturing\n'
      )
    }
  }

  const ollama = report.clients.find(c => c.name === 'ollama')
  if (ollama?.capture) renderOllamaCapture(ollama.capture, stdout, '    ')

  section('storage')
  stdout.write(`    cache:           ${cacheRoot}\n`)
  stdout.write(
    `    cache retention: ${report.retention.days} days${
      report.retention.source === 'default' ? ' (default)' : ''
    }\n`
  )
  stdout.write(`    cache size:      ${report.cache.totalBytes} bytes\n`)
  stdout.write(`    datasets:        ${datasets.length}\n`)
  stdout.write(`    recent errors:   ${report.recentErrorCount} (24h retained history, includes recovered failures)\n`)

  if (report.usagePolicy?.localOnlyDirCount || (report.layered?.hasCentral && report.usagePolicy) || report.firstSyncHoldDeadline !== null) {
    section('sharing')
    renderSharingNotices(report, stdout, '    ')
  }

  // Partitions the daemon's last maintenance tick deliberately left
  // fragmented (LLP 0228). Rendered only when there are some, like every
  // other conditional block here, so an ordinary install's text surface is
  // unchanged. `formatEntrypointAge` is the file's coarse-age formatter (it
  // is named for its first caller): the question is "is this tick's answer
  // hours or weeks old?", not the exact instant.
  // @ref LLP 0228#status-file-is-the-surface [implements]: hyp status is where an operator who never runs `hyp query maintain` finds a frozen partition
  if (report.maintenance && report.maintenance.skippedTotal > 0) {
    const m = report.maintenance
    const breakdown = describeMaintenanceSkipReasons(m.reasons)
    section('maintenance')
    stdout.write(
      `    ${m.skippedTotal} of ${m.partitionsVisited} partitions left fragmented, as of the tick ${formatEntrypointAge(m.tickAt)} (${breakdown})\n`
    )
    for (const p of m.partitions) {
      // The count is the one the recorded rewrite ran over, not the live one:
      // the sentence is about that rewrite, and `hyp query maintain` draws the
      // same distinction.
      const detail =
        p.reason === 'compaction_attempt_failed'
          ? (p.failedAt ? `  the retry failed at ${p.failedAt}` : '')
          : (p.dataFiles !== undefined ? `  the last rewrite of ${p.dataFiles} files reduced nothing` : '')
      stdout.write(`    - ${p.dataset}/${p.partition}  [${p.reason}]${detail}\n`)
    }
    const unnamed = m.skippedTotal - m.partitions.length
    if (unnamed > 0) {
      stdout.write(`    ... and ${unnamed} more (hyp query maintain --dry-run lists them all)\n`)
    }
  }

  // Local entries the central layer overrides (LLP 0031): dropped at
  // merge, listed here with their reason. Loud, but not an outage signal.
  // The gateway runs fine on the central config.
  if (report.layered && (report.layered.drops.length > 0 || report.layered.centralQueryIgnored)) {
    section('local config (not applied)')
    for (const d of report.layered.drops) {
      const reason = d.reason === 'collides_with_central' ? 'managed by your team' : d.reason.replace(/_/g, ' ')
      const why = d.detail ? `${reason}: ${d.detail.replace(/_/g, ' ')}` : reason
      stdout.write(`    - ${d.section}.${d.key}  (${why})\n`)
    }
    if (report.layered.centralQueryIgnored) {
      stdout.write('    - query settings from your team ignored (query is local-only)\n')
    }
  }

  // Remote-config section appears only once the gateway has state to
  // show. A never-joined install keeps the V1 status surface.
  const rc = report.remoteConfig
  if (rc && (rc.runningEtag || rc.probation || rc.lastRollback || rc.badEtag)) {
    // Every value in this block is remote-authored or read back out of a
    // local state file that nothing validates, and all of it is display-only
    // here, so all of it is cleaned at the interpolation. An etag is whatever
    // the joined server put in the header; a `reason` and a timestamp are
    // this build's own vocabulary only if this build wrote the file.
    section('remote config')
    if (rc.runningEtag) stdout.write(`    running etag:  ${printable(rc.runningEtag)}\n`)
    if (rc.probation) {
      stdout.write(`    probation:     ${printable(rc.probation.etag)} until ${printable(rc.probation.until)}\n`)
    }
    if (rc.lastRollback) {
      stdout.write(`    last rollback: ${printable(rc.lastRollback.etag)} at ${printable(rc.lastRollback.at)} (${printable(rc.lastRollback.reason)})\n`)
    }
    if (rc.badEtag) {
      stdout.write(`    bad etag:      ${printable(rc.badEtag.etag)} (${printable(rc.badEtag.reason)})\n`)
    }
  }

  // Client-action reconciler section (LLP 0036 / 0041). Appears only once a
  // backfill-on-join target is configured or a pass has run; a `failed`
  // line is loud but informational. It never degrades `overall`.
  if (report.clientActions && report.clientActions.actions.length > 0) {
    section('client actions')
    for (const a of report.clientActions.actions) {
      // Through `printable` like the Attention line above: every string on this
      // row comes off a marker file, not from this build. `requestKey` is a
      // marker name or a configured plugin and `kind` a marker store, while
      // `reason`, `last_attempt` and `at` are read out of marker JSON behind a
      // `typeof === 'string'` guard alone. Those two identifiers keep the label
      // default like every other name on this surface; the reason and the two
      // timestamps are unclamped, because at 120 characters the reason would be
      // cut shorter than the Attention line already prints it and a timestamp is
      // only useful exact. `state`, `rows` and `attempts` need nothing: they are
      // literals of this build and numbers.
      let detail = ''
      if (a.state === 'done') {
        const bits = []
        if (a.rows !== undefined) bits.push(`${a.rows} rows`)
        if (a.at) bits.push(`at ${printable(a.at, Infinity)}`)
        if (bits.length > 0) detail = `  (${bits.join(', ')})`
      } else if (a.state === 'failed') {
        const bits = []
        if (a.reason) bits.push(printable(a.reason, Infinity))
        if (a.lastAttempt) bits.push(`last attempt ${printable(a.lastAttempt, Infinity)}`)
        if (a.attempts !== undefined) bits.push(`${a.attempts} attempt${a.attempts === 1 ? '' : 's'}`)
        if (bits.length > 0) detail = `  (${bits.join(', ')})`
      } else if (a.state === 'refused') {
        // The repair hint is unconditional, unlike the reason bits it follows:
        // the hint is the whole point of the state (a refusal is terminal until
        // the user acts), so a marker that carries no readable `reason` must
        // still say what to do rather than render a bare `[refused]`, which is
        // the attention signal without the action.
        // @ref LLP 0186#hyp-status-attention-needed-surface [implements]: distinct bracketed state plus a concrete next step, not a repeated generic retry line
        const bits = []
        if (a.reason) bits.push(printable(a.reason, Infinity))
        const repair = `run 'hyp client attach ${printable(a.requestKey)}' after fixing the cause`
        detail = bits.length > 0 ? `  (${bits.join(', ')})  ${repair}` : `  ${repair}`
      }
      stdout.write(`    - ${printable(a.kind)} ${printable(a.requestKey)}  [${a.state}]${detail}\n`)
    }
  }

  if (report.diagnostics.length > 0) {
    section('diagnostics')
    for (const [index, d] of report.diagnostics.entries()) {
      if (index > 0) stdout.write('\n')
      const tag = d.severity === 'error' ? 'ERROR' : 'WARN '
      // Through `printable` like the Attention line above: a diagnostic's strings
      // are not all this build's own. An unreadable config reaches `message` as
      // `JSON.parse`'s excerpt of the file, a repair names config-supplied values,
      // and `kind` is only nearly a closed set: `V1DiagnosticKind` spells one entry
      // `gateway_missing_${string}_upstream`, and that `${string}` is a plugin
      // manifest's `contributes.client.required_upstreams[0]`, which the manifest
      // validator accepts opaquely and the catalog copies verbatim. The prose is
      // unclamped because clamping is the Attention line's job, and `printable`'s
      // 120-character default would cut real diagnostics shorter here than the
      // summary already prints them; `kind` keeps that default, like every other
      // identifier on this surface.
      stdout.write(`    [${tag}] ${printable(d.kind)}: ${printable(d.message, Infinity)}\n`)
      for (const repair of d.repair) {
        stdout.write(`        repair: ${printable(repair, Infinity)}\n`)
      }
    }
  }
  stdout.write('\n')
}

/**
 * The keychain half of the `proxy trust` block. A bare state, with no repair
 * attached: the repair used to be `hyp client attach claude`, and since LLP 0262 that
 * attach writes an OTEL settings block and touches neither the keychain nor
 * the launchd environment, so naming it would point the user at a command that
 * cannot change this line. Nor does an untrusted CA break Remote Control any
 * more: the OTEL attach repoints no base URL, so the inbound channel the trust
 * grant existed for never meets the proxy. What does act on the CA is named
 * once, by the block itself. `null` is a probe that could not run, which is a
 * different answer from "not trusted" and says so.
 *
 * @ref LLP 0262#requirements [constrained-by]: R6 - the base URL is never repointed, so Remote Control no longer rests on this trust
 * @param {boolean | null} trusted
 * @returns {string}
 */
function describeCaTrust(trusted) {
  if (trusted === true) return 'trusted'
  if (trusted === false) return 'not trusted'
  return 'unknown - the keychain probe could not run'
}

/**
 * The host set the trust grant covers. Printed as the certificate's own
 * permitted subtrees, in the order the DER carries them, so the line is the
 * grant rather than a restatement of the configured providers.
 *
 * An empty set is not "no hosts": a CA carrying no `dNSName` constraint at
 * all can vouch for anything, which is the one reading the user most needs,
 * so it is named rather than rendered as a blank line. HypAware's own mint
 * never produces one (LLP 0238#full-provider-constraints), so this arm only
 * fires for a foreign or damaged certificate at the CA path. That same
 * certificate is why `collectProxyTrust` sanitizes the entries before they
 * reach here: they are bytes off disk, not strings we wrote.
 *
 * @param {string[]} hosts
 * @returns {string}
 */
function describePermittedHosts(hosts) {
  if (hosts.length === 0) return 'no dNSName constraints found - this CA is not host-limited'
  return hosts.join(', ')
}

/**
 * The launchd half of the `proxy trust` block. Same tri-state, and the same
 * reason for stating rather than prescribing: nothing sets `NODE_USE_SYSTEM_CA`
 * on this machine any more, so an unset variable has no repair to carry.
 *
 * @param {boolean | null} set
 * @returns {string}
 */
function describeLaunchdEnv(set) {
  if (set === true) return `${ENV_VAR_NAME}=1 set`
  if (set === false) return `${ENV_VAR_NAME} not set`
  return 'unknown - the launchctl probe could not run'
}

/**
 * Human-readable age of a `recent clients` entry. Coarse on purpose: the
 * question the line answers is "was that just now, or last week?", and a
 * precise timestamp would invite reading the value as a query bound it is
 * not (the durable record is the cache). A future timestamp - a status file
 * written under a clock that has since gone backwards - reads as `just now`
 * rather than a negative age.
 *
 * @param {string} lastSeen ISO timestamp
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatEntrypointAge(lastSeen, nowMs = Date.now()) {
  const thenMs = Date.parse(lastSeen)
  if (Number.isNaN(thenMs)) return 'at an unreadable time'
  const deltaSec = Math.floor((nowMs - thenMs) / 1000)
  if (deltaSec < 60) return 'just now'
  const minutes = Math.floor(deltaSec / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

/**
 * Whether the report cannot establish this host's sharing at all: the
 * collector found a central layer it could not read, which leaves
 * `layered` and `clientSync` null exactly as on a host that never joined.
 * Read off the collector's own `config_central_unreadable` diagnostic, so
 * the text views and `--json` rest on the same evidence and nothing here
 * probes the disk again.
 *
 * @param {HypAwareStatusReport} report
 * @returns {boolean}
 */
// @ref LLP 0455#compact-view [implements]: an unreadable central layer is Unknown sharing, never No organization sync or Local only
function centralSharingUnknown(report) {
  return report.diagnostics.some((d) => d.kind === 'config_central_unreadable')
}

/**
 * Per-entry layer provenance tag for `hyp status` text: `[managed]` for
 * entries the org's central layer owns, and nothing for the user's own
 * entries (or on a host that never joined). Used for plugin, source,
 * sink, and client lines. Sources and clients inherit their owning
 * plugin's layer.
 *
 * @param {HypAwareStatusReport['layered']} layered
 * @param {boolean} isCentral
 * @returns {string}
 * @ref LLP 0031#status-provenance [implements]: org-owned plugin/source/sink/client lines are tagged; the user's own are the untagged default
 */
function provenanceTag(layered, isCentral) {
  return layered && isCentral ? '  [managed]' : ''
}

/**
 * @param {HypAwareStatusReport['layered']} layered
 * @param {string} plugin
 * @returns {boolean}
 */
function isCentralPlugin(layered, plugin) {
  return !!layered && layered.centralPlugins.includes(plugin)
}

/**
 * @param {HypAwareStatusReport['layered']} layered
 * @param {string} instance
 * @returns {boolean}
 */
function isCentralSink(layered, instance) {
  return !!layered && layered.centralSinks.includes(instance)
}

/**
 * The `daemon:` line. `state` is the collector's verdict: it starts as the
 * snapshot's value, and `collectHypAwareStatus` overrides it to `degraded` on
 * a stale heartbeat. `mode` is read straight out of `status.json` when the
 * pid file did not already supply it, and `error` can quote the file's
 * own bytes back: a `status.json` that is not valid JSON surfaces here as
 * `JSON.parse`'s message, which echoes an excerpt of the input verbatim. All
 * three are cleaned on the way into the line. `pid` needs no cleaning -
 * `readPidFile` rejects a non-number.
 *
 * @param {ServiceState} daemon
 */
function describeDaemon(daemon) {
  const parts = []
  parts.push(daemon.installed ? 'installed' : 'not installed')
  if (daemon.installed) parts.push(daemon.loaded ? 'loaded' : 'not loaded')
  parts.push(daemon.running ? 'running' : 'not running')
  // `status.json` outlives the process that wrote it, so with nothing running
  // this is an exited daemon's last boot verdict; unlabelled, `state=healthy`
  // reads as present tense beside `overall: degraded` on a machine capturing
  // nothing (issue #1392). A live process keeps the plain label: there the
  // state is the collector's verdict whenever the snapshot is that process's
  // own, and a live daemon that never reached `healthy` has only its
  // `starting` / `degraded` snapshot to say so. A live pid paired with an
  // earlier run's snapshot (a crash-loop, or a pid the OS reissued) is still
  // transcribed in the present tense: `snapshotIsThisProcess` decides that in
  // the collector and does not reach this line, so it is not this line's to fix.
  // @ref LLP 0348#stale-heartbeat-is-unresponsive [implements]: a snapshot left by an exited daemon is a record, not a claim about now
  if (daemon.state) parts.push(`${daemon.running ? 'state' : 'last state'}=${printable(daemon.state)}`)
  if (daemon.pid) parts.push(`pid=${daemon.pid}`)
  if (daemon.mode) parts.push(`mode=${printable(daemon.mode)}`)
  if (daemon.error) parts.push(`error=${printable(daemon.error, MAX_ERROR_CHARS)}`)
  return parts.join(', ')
}

/**
 * The intrinsic registry is the superset: gateway adapters delegate their
 * registration into it, and an endpoint-free adapter registers only there,
 * where the gateway capability's `listClients` filters it out. Reading the
 * capability first would drop every endpoint-free client from the line. The
 * capability stays as the fallback for a host that predates `ctx.clients`.
 *
 * @param {CommandRunContext} ctx
 * @returns {string[]}
 * @ref LLP 0306#endpoint-free-clients [implements]: status lists clients from the intrinsic registry, not the gateway capability
 */
export function listClientNames(ctx) {
  if (ctx.clients) return ctx.clients.listClients().map((c) => c.name).sort()
  if (!ctx.capabilities.has('hypaware.ai-gateway')) return []
  /** @type {AiGatewayCapability} */
  const gateway = ctx.capabilities.require('hyp-core/status', 'hypaware.ai-gateway', '^2.0.0')
  return gateway.listClients().map((c) => c.name).sort()
}

/**
 * `hyp status` intentionally avoids activating configured plugins so
 * the command does not bind local listeners just to render a report.
 * When no live query registry exists, infer the V1 bundled datasets
 * from the config-backed active plugin set.
 *
 * @param {string[]} activePlugins
 * @returns {{ name: string, plugin: string }[]}
 */
function inferDatasetsFromPlugins(activePlugins) {
  const active = new Set(activePlugins)
  /** @type {{ name: string, plugin: string }[]} */
  const datasets = []
  if (active.has('@hypaware/ai-gateway')) {
    datasets.push({ name: 'ai_gateway_messages', plugin: '@hypaware/ai-gateway' })
  }
  if (active.has('@hypaware/otel')) {
    datasets.push(
      { name: 'logs', plugin: '@hypaware/otel' },
      { name: 'metrics', plugin: '@hypaware/otel' },
      { name: 'traces', plugin: '@hypaware/otel' }
    )
  }
  return datasets.sort((a, b) => compareStrings(a.name, b.name))
}

/** @param {HypAwareStatusReport['clients'][number]['capture']} capture */
function describeOllamaCapture(capture) {
  return capture?.state === 'ready' ? 'Ready; no conversation traffic'
    : capture?.state === 'observed' ? 'Observed; capture pending'
    : capture?.state === 'persisted' ? 'Capture persisted'
    : capture?.state === 'failed' ? 'Capture failed'
    : capture?.state === 'disabled' ? 'Not recording' : 'Capture unconfirmed'
}

/**
 * @ref LLP 0474#diagnostics [implements]: default and client status share cheap route, append and bounded failure evidence
 * @param {NonNullable<HypAwareStatusReport['clients'][number]['capture']>} capture
 * @param {{ write(chunk: string): unknown }} stdout
 * @param {string} indent
 */
function renderOllamaCapture(capture, stdout, indent) {
  stdout.write(`${indent}Ollama: ${describeOllamaCapture(capture)}\n`)
  stdout.write(`${indent}  Configured capture root: ${printable(capture.configuredRoot ?? 'unknown', 2048)}\n`)
  stdout.write(`${indent}  Live capture root${capture.routeConfirmed ? '' : ' (unconfirmed)'}: ${printable(capture.captureRoot ?? 'none', 2048)}\n`)
  if (capture.lastPersisted) stdout.write(`${indent}  ${capture.historical ? 'Historical' : 'Last'} persisted capture: ${capture.lastPersisted}\n`)
  const earlierFailure = capture.lastPersisted && capture.lastFailed && capture.lastPersisted > capture.lastFailed
  if (capture.lastFailed) stdout.write(`${indent}  ${capture.historical ? 'Historical failure' : earlierFailure ? 'Earlier capture failure' : 'Capture failure'}: ${capture.reason ?? 'unconfirmed'} at ${capture.lastFailed}\n`)
  stdout.write(`${indent}  Next: ${capture.next}\n`)
}

/**
 * One line naming the gateway id(s) this host forwards under. The id is read
 * from a file, so it is cleaned like any other value read back off disk.
 *
 * @param {HypAwareStatusReport['gateways']} gateways
 * @returns {string}
 */
function describeGateways(gateways = []) {
  if (gateways.length === 0) return 'Not enrolled'
  return gateways.map((g) => {
    const value = g.state === 'issued' ? printable(g.gatewayId)
      : g.state === 'pending' ? 'Pending (not issued yet)'
      : g.state === 'other_server' ? 'Enrolled with another server'
      : 'Unreadable identity'
    return gateways.length > 1 ? `${value} (${printable(g.sink)})` : value
  }).join(', ')
}
