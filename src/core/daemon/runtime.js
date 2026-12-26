// @ts-check

import process from 'node:process'
import { createProductClient, productAdapters } from '../product_telemetry/client.js'
import { errorCode, productEvent } from '../product_telemetry/collection.js'

import {
  Attr,
  buildAttrs,
  getKernelInstruments,
  getLogger,
  getTracer,
  installObservability,
  runRoot,
  SpanStatusCode,
  withSpan,
} from '../observability/index.js'
import { readObservabilityEnv } from '../observability/env.js'
import { createConfigControl } from '../config/apply.js'
import { buildConfigApplyDeps } from '../config/apply_deps.js'
import { createActionReconciler } from '../config/action_reconciler.js'
import { attachHandler, telemetryListenPorts } from '../config/action_attach.js'
import { backfillHandler } from '../config/action_backfill.js'
import { bootKernel, resolveLayeredConfigForDaemon } from '../runtime/boot.js'
import { createSinkDriver } from '../sinks/driver.js'
import { diagnosticEntries, readDiagnosticRecord } from '../sinks/diagnostic_history.js'
import { sinkInstanceName } from '../registry/sinks.js'
import { materializeSinks } from '../sinks/materialize.js'
import { sanitizeLabel } from '../util/json_util.js'
import { createBackfillSweepDriver } from './backfill_sweep.js'
import { BOOT_FAILED_WARNING_PREFIX, MAX_ACTIVATION_MESSAGE_CHARS, SINK_MATERIALIZE_FAILED_WARNING_PREFIX, recordFailedPlugins } from './boot_failure.js'
import { addressInUse, probePortOwner } from './port_owner.js'
import {
  clearControlRequests,
  watchControlRequests,
  writeControlRequest,
} from './control.js'
import {
  clearPidFile,
  clearStalePidFile,
  processIsAlive,
  readPidFile,
  writePidFile,
} from './pid.js'
import { DAEMON_STOP_TIMEOUT_MS } from './service_ops.js'
import { openDaemonLog } from './logs.js'
import { listRecordedFolders } from '../query/recorded_folders.js'
import { adoptLegacyFolderAsk } from '../usage-policy/classification.js'
import { createUsagePolicyResolver, localOnlyListPath, rememberRecordedFolders } from '../usage-policy/index.js'
import { readSourceIdentity, readStatusFile, sourceHealth, summarizeMaintenanceSkips, writeStatusFile } from './status.js'
import { sharedListenerDiagnostic } from './status/sinks.js'
import { pidFilePath, processingStateRoot, settleStateLayout, sinkOutboxDir, stateRootOf, statusFilePath } from '../runtime/paths.js'
import {
  detectSupervisor,
  readSelfPackageIdentity,
  runSelfUpdatePass,
  versionBootedBefore,
  writeSelfUpdateState,
} from '../update/self_update.js'

/**
 * @import { AiGatewayCapability, ClientRegistry, JsonObject, SourceStatus } from '../../../hypaware-plugin-kernel-types.js'
 * @import { KernelRuntime } from '../../../src/core/runtime/types.js'
 * @import { BootKernelResult } from '../../../src/core/runtime/types.js'
 * @import { ClientDescriptor } from '../../../src/core/types.js'
 * @import { ActionHandler } from '../../../src/core/config/types.js'
 */

/**
 * @import {
 *   DaemonStatus,
 *   SourceHealth,
 *   SourceSnapshot,
 *   SinkSnapshot,
 *   DaemonHandle,
 *   RunDaemonOptions,
 * } from '../../../src/core/daemon/types.js'
 */

const DEFAULT_TICK_INTERVAL_MS = 60_000
const MIN_TICK_INTERVAL_MS = 25

/**
 * How long a source's `status()` may take before a probe gives up on it.
 * `status()` is plugin code and the kernel contract puts no bound on it, so a
 * probe that never settles hangs whichever path awaits it. On the tick path a
 * hang is silent and total - `persist()` is downstream of the refresh, so
 * *every* field in `status.json` freezes, not just that source's, while the
 * daemon goes on reporting itself healthy; and the shutdown refresh would hang
 * `hyp daemon stop` with it. At boot it is worse: `startConfiguredSources`
 * awaits one source at a time, so one hung probe stops the daemon from ever
 * reaching `persist()` - no daemon, no status file, no error (issue #1508).
 * Well under the tick interval floor so a slow probe cannot overlap itself
 * into the next tick.
 */
const SOURCE_STATUS_TIMEOUT_MS = 5000

/**
 * Race a source's `status()` promise against `SOURCE_STATUS_TIMEOUT_MS`. Both
 * probes go through here, so boot and the tick give up at the same point and
 * report the same message, and there is one bound to change rather than two.
 *
 * The plugin's promise cannot be cancelled, only abandoned: `Promise.race`
 * keeps its own handler on it, so a rejection arriving after the timeout has
 * won is still handled rather than taking the daemon down as an unhandled
 * rejection. The timer is cleared however the race settles, so a probe that
 * answers leaves nothing pending.
 *
 * `keepAlive` is the one thing the two callers do not agree on, because the
 * daemon unrefs its own timers (the tick interval included) and stays alive on
 * its handles instead. On the tick path the timer must not be one of those
 * handles: a probe still outstanding when the daemon is asked to stop would
 * hold the process open past its own shutdown. At boot the daemon has none of
 * its own yet - the control watcher installs at the tail of `runDaemon`, after
 * every source has started - and an earlier source's own handle (a gateway's
 * listening socket, say) is not something this probe can rely on: it depends
 * on start order and on that source having bound one at all. So an unref'd
 * wait here can still empty the event loop and exit the process mid-boot,
 * which is the same "no daemon, no status file" outcome the bound exists to
 * prevent, only sooner. Neither direction is observable through `runDaemon`,
 * so both are pinned by a test against this function, which is why it is
 * exported.
 *
 * @param {Promise<unknown>} probe
 * @param {{ keepAlive?: boolean }} [opts]
 * @returns {Promise<unknown>}
 */
function withStatusTimeout(probe, { keepAlive = false } = {}) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  return Promise.race([
    probe,
    new Promise((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`status probe exceeded ${SOURCE_STATUS_TIMEOUT_MS}ms`)),
        SOURCE_STATUS_TIMEOUT_MS
      )
      if (!keepAlive && typeof timer.unref === 'function') timer.unref()
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * The `details` a source reported, as a value the kernel owns.
 *
 * `details` is free-form by contract (`JsonObject`), so unlike the health
 * fields beside it there is nothing to validate it against: all the status
 * file asks of it is that it can be written. The round trip is that check and
 * the copy at once. Every getter and every `toJSON` the plugin hung anywhere
 * in the tree fires here, inside the try that already holds the plugin's
 * promise, so a `details` the kernel cannot serialize is a probe that failed
 * and takes the same path as one that threw or timed out. Passing the plugin's
 * object on unread instead only moves that code to the `JSON.stringify` inside
 * `persist()`, which sits on no guard at all: the status file stops being
 * written while the daemon runs on, so `hyp status` reports boot-time data
 * with nothing anywhere saying why (issue #1505).
 *
 * Serializing to nothing is not the same as failing to serialize. A value
 * `JSON.stringify` drops rather than throws on (a function, a `toJSON` that
 * returns `undefined`) is a source that reported no readable detail, not a
 * probe that broke: it is the answer-that-omits-`details` the refresh already
 * has a rule for, and the health beside it is still worth recording. Parsing
 * that `undefined` back would instead throw a `SyntaxError` on the string
 * `'undefined'` and take the whole answer down with it.
 *
 * @param {SourceStatus | null | undefined} reported
 * @returns {JsonObject | undefined}
 * @ref LLP 0394#health-rides-beside-state [implements]: a details the kernel cannot read is recorded no more than a health it cannot read
 */
function reportedDetails(reported) {
  const details = reported?.details
  if (details === undefined) return undefined
  const text = JSON.stringify(details)
  if (text === undefined) return undefined
  return /** @type {JsonObject} */ (JSON.parse(text))
}

/**
 * The client-action handlers the daemon constructs its reconciler with, in the
 * order the reconciler runs them: **attach first, then backfill**. The
 * reconciler runs handlers serially and `backfillHandler.perform()` awaits a
 * (possibly multi-minute) `hyp backfill` subprocess, so attach, an in-process
 * settings write, must lead, or live capture is stranded behind the historical
 * import. Exported so the ordering is a unit-testable invariant.
 *
 * @type {ActionHandler[]}
 * @ref LLP 0045#module--seam-breakdown-independently-mergeable-tasks [implements]: register [attachHandler, backfillHandler], attach first so live capture leads the backfill subprocess
 */
export const DEFAULT_ACTION_HANDLERS = [attachHandler, backfillHandler]

/**
 * Exit code a foreground daemon uses to request its own relaunch after
 * a staged config apply or rollback (EX_TEMPFAIL, "try again"). The
 * service managers relaunch on any exit (`KeepAlive` /
 * `Restart=always`); foreground invokers (smoke harness, dev shells)
 * loop on this specific code.
 * @ref LLP 0017#staged-restart-for-config-replacement [implements]: a foreground daemon cannot relaunch itself; the invoker loops on this code
 */
export const DAEMON_RESTART_EXIT_CODE = 75

/**
 * How long a restart shutdown may run before the process exits by force.
 * Generous: an in-flight reconcile pass gets to finish its import and a
 * slow sink close gets its budget. It is not a tuning knob for graceful
 * shutdown, it is the ceiling on how long attached clients can be refused
 * by a daemon that has stopped listening but not yet exited.
 */
export const RESTART_EXIT_DEADLINE_MS = 120_000

/**
 * Boot the kernel, start every configured source, and run sink ticks
 * on a fixed cadence. Returns a `DaemonHandle` the caller can use to
 * `stop()` the daemon or read the latest `snapshot()` (both used by
 * the smoke flow to drive a deterministic start/stop without sending
 * real OS signals into the test process).
 *
 * Lifecycle (all under a single `daemon.run` root span):
 *
 *  1. `daemon.run` opens; PID + status file written with state
 *     `starting`.
 *  2. `bootKernel({ mode: 'daemon' })` activates the configured
 *     plugins. The `kernel.boot` child span lands inside `daemon.run`.
 *  3. For each registered source not yet started by its plugin's
 *     `activate()`, the daemon calls `kernel.sources.start(name, ctx)`
 *     using the per-plugin activation context captured on the runtime.
 *  4. Once every configured source returns a `StartedSource`, status
 *     flips to `healthy`. Failures degrade the state to `degraded`
 *     but do not abort the daemon. Operators get a partial system.
 *  5. A 60s (or `tickIntervalMs`) loop dispatches due sink instances
 *     and independently requests `daemon.bookkeeping`. Dispatch emits
 *     the daemon tick counter; actual instance exports open
 *     `sink.export_batch` spans.
 *  6. SIGTERM / SIGINT / a `stop.request` control file /
 *     `handle.stop()` flip the daemon into `stopping`, stop every
 *     source (each one inside a `source.stop` span), close the daemon
 *     log, write `stopped`, and remove the PID file. `daemon.shutdown`
 *     is the explicit child span the smoke greps for.
 *  7. SIGHUP / a `reload.request` control file / `handle.reload()`
 *     re-runs config diff: removed sources stop, new sources start,
 *     unchanged sources `reload()`. The control files (LLP 0300) are
 *     the win32 transport for both verbs; on POSIX signals remain
 *     primary and the file channel is a second door.
 *
 * The smoke harness opts out of signal handlers via
 * `installSignalHandlers: false` so multiple smoke runs can share
 * a process without trampling each other's SIGTERM handler.
 *
 * @param {RunDaemonOptions} [opts]
 * @returns {Promise<DaemonHandle>}
 * @ref LLP 0017#the-primary-daemon [implements]: boots kernel, starts sources, runs the sink tick loop, reloads on SIGHUP
 */
export async function runDaemon(opts = {}) {
  const env = opts.env ?? process.env
  const obsEnv = readObservabilityEnv(env)
  const hypHome = opts.hypHome ?? obsEnv.hypHome
  const stateRoot = stateRootOf(hypHome)
  const runtimeStateRoot = opts.runtimeStateRoot ?? stateRoot
  const tickIntervalMs = clampTickInterval(opts.tickIntervalMs)
  const installSignals = opts.installSignalHandlers !== false
  const runId = opts.runId ?? obsEnv.devRunId ?? `daemon-${process.pid}-${Date.now()}`
  const mode = opts.foreground === false ? 'detached' : 'foreground'
  const startedAtMs = Date.now()
  const product = createProductClient({ env: { ...env, HYP_HOME: hypHome }, role: 'daemon' })
  const lifecycle = (transition, outcome, error_code = 'other') => {
    const event = productEvent('daemon.lifecycle', { transition, outcome, error_code })
    if (event) product.emit([event])
  }
  lifecycle('start', 'success')

  installObservability()
  const log = getLogger('daemon')
  const instruments = getKernelInstruments()
  const fileLog = openDaemonLog({ stateRoot: runtimeStateRoot, runId, mode })

  /** @type {DaemonStatus} */
  const status = {
    state: 'starting',
    pid: process.pid,
    startedAt: new Date(startedAtMs).toISOString(),
    uptimeMs: 0,
    runId,
    mode,
    sources: [],
    sinks: [],
  }
  // Not a fresh map: `hyp status` warns while a destination holds an export
  // failure no later success has answered (LLP 0453), so a boot that started
  // every destination at "never succeeded" would re-raise a warning on one
  // that had already recovered, and nothing could clear it afterwards.
  // @ref LLP 0453#warning-rule [implements]: historical success survives daemon exit, so the warning is defined against a stable point
  const sinkSnapshots = recoverSinkSnapshots(runtimeStateRoot)
  // The first write below lands before any plugin activates, so leaving the
  // literal's empty list makes the boot erase what it has just recovered
  // (issue #2359). Copied, so the written rows never alias the map the tick
  // mutates in place.
  status.sinks = [...sinkSnapshots.values()].map((row) => ({ ...row }))
  /** @type {NodeJS.Timeout | null} */
  let tickHandle = null
  /** @type {((reason: 'signal'|'manual'|'restart'|'control') => Promise<number>) | null} */
  let triggerShutdown = null
  let shutdownInFlight = false
  /** @type {((value: number) => void) | null} */
  let resolveDone = null
  /** @type {Promise<number>} */
  const done = new Promise((resolve) => { resolveDone = resolve })
  /** @type {(() => Promise<void>) | null} */
  let triggerReload = null
  /** @type {{ close(): void } | null} */
  let controlWatcher = null
  // Forward reference to the client-action reconcile scheduler. It can only
  // be built after `boot` resolves (it needs the effective config + the
  // kernel backfill registry), but the confirmation-edge hook below is wired
  // into `configControl` before boot, so the hook calls through this ref and
  // an edge that fires before the scheduler exists is recovered by the
  // after-activation already-confirmed pass (mirrors `pendingRestart`).
  /** @type {((reason: string) => void) | null} */
  let scheduleReconcile = null
  let healthyAtMs = 0

  // Stale control requests are consumed before the PID file goes down: a
  // `stop.request` that survived a crash or a hard kill is an instruction to
  // a daemon that no longer exists, and must not stop this boot on sight.
  // Best-effort per file, and it cannot block the boot. A leftover the clear
  // could not remove (win32 EPERM/EBUSY from a dying writer, a directory
  // squatting on the name) is handed to the watcher below as stale: if the
  // failure was transient the watcher will be able to consume the file
  // later, and without the handoff it would mistake that leftover for a
  // live request and stop the freshly booted daemon.
  // @ref LLP 0300#boot-clears-stale [implements]: leftovers are cleared, or recorded so they can never dispatch
  const staleControlRequests = clearControlRequests(runtimeStateRoot)
  for (const [request, info] of Object.entries(staleControlRequests)) {
    fileLog.warn('daemon.control_clear_failed', { request, message: info.message })
  }

  // PID file is written before any plugin activation: that way a
  // crash during `bootKernel` still leaves something `daemon stop`
  // can detect (rather than the operator wondering where the daemon
  // went).
  writePidFile(runtimeStateRoot, {
    pid: process.pid,
    startedAt: status.startedAt,
    runId,
    mode,
  })
  writeStatusFile(runtimeStateRoot, status)
  fileLog.info('daemon.starting', { config_path: opts.configPath ?? null })

  // As the processing child, the layout is the gateway's decision: this process
  // can restart alone, and must not move files from under a live gateway.
  if (runtimeStateRoot === stateRoot) {
    settleStateLayout(stateRoot, { daemon: true, bootedBefore: versionBootedBefore(stateRoot), log: fileLog })
  }

  // What this process loaded. Read once, at boot: the global root can be
  // replaced underneath a running daemon, and the updater has to compare
  // the registry against the code that is actually running, not the code
  // on disk, or a replaced root reads as "up to date" while the daemon
  // stays on the old version. Read before the config apply engine is
  // created, which stamps it on a probation this host could not confirm.
  // @ref LLP 0365#running-version-is-tracked [implements]: the daemon records the version it booted; the updater compares against it
  /** @type {string | undefined} */
  let runningVersion
  try {
    runningVersion = readSelfPackageIdentity().version
  } catch { /* an install mid-replacement; the disk version stands in */ }

  // ----- Config apply engine (LLP 0025 / LLP 0031) -----
  // Created before bootKernel so probation expiry is evaluated before
  // any plugin activates: a kernel-killing-but-valid config that
  // crashloops under the service manager may never live long enough
  // for an in-process timer to fire. The central-layer slots, pointer,
  // and join seed all live under `<stateRoot>/state/`: the
  // engine derives every path from `stateRoot` and never touches the
  // user-owned local layer (`hypaware-config.json`).
  // An apply can land while the daemon is still wiring up (the pull
  // loop's immediate pull races the tail of runDaemon), so a restart
  // request before triggerShutdown exists is parked, not dropped.
  let pendingRestart = false
  const configControl = createConfigControl({
    stateRoot,
    requestRestart: (reason) => {
      fileLog.info('daemon.restart_requested', { hyp_reason: reason })
      if (triggerShutdown) {
        void triggerShutdown('restart')
      } else {
        pendingRestart = true
      }
    },
    // The confirmation edge (probation active→cleared on the first
    // authenticated poll): the running config is now the confirmed one, so
    // schedule one reconcile pass. The pull loop's immediate pull can race
    // the tail of runDaemon, so an edge before the scheduler is wired is
    // dropped here and recovered by the after-activation already-confirmed
    // pass (probation is cleared by then), same race handling as
    // `pendingRestart`.
    // @ref LLP 0041#when-the-reconciler-runs-lifecycle-integration [implements]: the daemon wires onConfirmed to schedule a reconcile pass per confirmation edge; apply.js stays ignorant of the reconciler
    onConfirmed: () => {
      if (scheduleReconcile) scheduleReconcile('confirm-edge')
    },
    clientVersion: runningVersion,
  })
  const bootEval = await configControl.evaluateAtBoot()
  if (bootEval.action !== 'none') {
    fileLog.warn('daemon.config_probation_boot_action', { action: bootEval.action })
  }

  /**
   * Persist the status snapshot to disk and update the gauge.
   * @param {Partial<DaemonStatus>} [patch]
   */
  function persist(patch) {
    if (patch) Object.assign(status, patch)
    status.uptimeMs = healthyAtMs === 0 ? 0 : Math.max(0, Date.now() - healthyAtMs)
    instruments.daemonUptimeMs.record(status.uptimeMs, {
      hyp_daemon_state: status.state,
    })
    writeStatusFile(runtimeStateRoot, status)
  }

  /** @type {BootKernelResult} */
  let boot
  /** @type {SourceSnapshot[]} */
  let sourceSnapshots
  try {
    const result = await runRoot(
      'daemon.run',
      {
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'daemon.run',
        [Attr.DEV_RUN_ID]: runId,
        hyp_home: hypHome,
        daemon_mode: mode,
        status: 'ok',
      },
      async () => {
        const booted = await bootKernel({
          hypHome,
          configPath: opts.configPath,
          mode: 'daemon',
          runId,
          env,
          configControl,
        })
        const snapshots = await startConfiguredSources({
          runtime: booted.runtime,
          log,
          fileLog,
        })
        return { booted, snapshots }
      },
      { component: 'daemon' }
    )
    boot = result.booted
    sourceSnapshots = result.snapshots
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    fileLog.error('daemon.boot_failed', { message })
    lifecycle('ready', 'failure', errorCode(err) ?? 'startup_failed')
    product.close()
    persist({ state: 'degraded', warnings: [`${BOOT_FAILED_WARNING_PREFIX}: ${message}`] })
    clearPidFile(runtimeStateRoot)
    await fileLog.close()
    throw err
  }

  status.configPath = boot.configPath ?? undefined
  // @ref LLP 0633#listen-warning [implements]: logged at start, never blocks the boot
  if (boot.config) {
    const shared = await sharedListenerDiagnostic(stateRoot, boot.config, sourceSnapshots).catch(() => null)
    if (shared) {
      fileLog.warn('daemon.shared_listener', {
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'daemon.shared_listener_check',
        status: 'warning',
        message: shared.message,
      })
    }
  }
  // A plugin that did not come up leaves no source, no sink and no command
  // behind, so every other line of this snapshot reads as it would on a boot
  // nobody configured it for. Recorded on both surfaces this process owns: the
  // file log a support bundle carries, and the snapshot `hyp status` reads.
  //
  // `unsatisfied` alongside `activations` because a throw is only one of the
  // doors: a plugin the dependency resolver eliminated never reaches
  // `activatePlugins`, so it leaves no activation record to find (issue #1580).
  const failedPlugins = recordFailedPlugins({
    activations: boot.activations,
    unsatisfied: boot.unsatisfiedRequirements,
    log: fileLog,
  })
  if (failedPlugins.length > 0) status.failedPlugins = failedPlugins
  status.sources = sourceSnapshots
  const anySourceFailed = sourceSnapshots.some((s) => s.state === 'failed')
  product.setAdapters(productAdapters(boot.config?.plugins ?? []))
  lifecycle('ready', anySourceFailed ? 'degraded' : 'success')
  if (sourceSnapshots.length === 0 || anySourceFailed) {
    status.state = anySourceFailed ? 'degraded' : 'healthy'
  } else {
    status.state = 'healthy'
  }
  // Dated whatever the aggregate above said: this is the instant the daemon
  // starts serving, and `healthyAt + uptimeMs` is the last-write time every
  // staleness reader derives, so a boot that lands `degraded` has to date its
  // writes too or nothing can tell whether it is still ticking (issue #1417).
  // @ref LLP 0386#serving-dates-the-write [implements]: the pair dates the run of a daemon that is serving, not the verdict on its boot
  healthyAtMs = Date.now()
  status.healthyAt = new Date(healthyAtMs).toISOString()

  // Attach apply-time deps before any sink materializes: the central
  // sink's pull loop may deliver a document immediately after its
  // bootstrap, and `stage()` refuses to run without a validator. The
  // watchdog re-arms here on every relaunch that boots mid-probation.
  // The live per-plugin config registry is threaded in so apply-time
  // validation actually runs the section validators the active plugins
  // registered (e.g. claude/codex `backfill` blocks). Without it the
  // per-plugin validators are dead in production: a served config with a
  // malformed `backfill` block would be accepted instead of rolled back.
  // @ref LLP 0037#per-plugin-config-kernel-generic-reconciler [implements]: apply-time validation dispatches to the source plugin's own config-section validator
  configControl.attachApplyDeps(
    buildConfigApplyDeps({ stateRoot, configRegistry: boot.runtime.configRegistry })
  )
  configControl.armProbationWatchdog()

  // ----- Kernel self-update (LLP 0309) -----
  // Cache the effective auto_update flag so the import-light pre-boot
  // lane (bin/hypaware.js) can honor the off switch without parsing
  // config layers.
  // @ref LLP 0309#config-key [implements]: the booted daemon caches the effective flag for the pre-boot lane
  let autoUpdateEnabled = true
  const supervised = detectSupervisor(env)
  /**
   * Re-derive the effective flag and re-cache it. Called at boot and
   * again after every reload: SIGHUP re-merges both config layers, and a
   * flag captured once at boot would leave the daily lane running (and
   * the cache advertising `true` to the pre-boot lane) after an operator
   * turned auto-update off and reloaded.
   *
   * The same write carries the running version and clears the failed-boot
   * count: reaching this line means the kernel came up on this version.
   */
  function refreshAutoUpdateFlag() {
    autoUpdateEnabled = boot.config?.auto_update !== false
    try {
      writeSelfUpdateState(stateRoot, {
        auto_update: autoUpdateEnabled,
        boot_failures: 0,
        // Written unconditionally, so a boot that could not read its own
        // version clears the field instead of leaving the previous
        // daemon's there: a stale value reads as "installed X, running Y"
        // against a live pid and earns a restart nothing needs.
        running_version: runningVersion,
        // A refusal on file is read as this daemon's for as long as it
        // lives, and a supervised daemon makes none. The pass clears it
        // too, but only past the provenance and auto-update gates, so a
        // supervised daemon that stops short of them (a linked checkout)
        // wore the last unsupervised daemon's refusal indefinitely. Left
        // alone when unsupervised: the pre-boot lane may have just recorded
        // it, and the TTL keeps this daemon's own pass from saying so again
        // for a day.
        // @ref LLP 0365#restart-needs-a-supervisor [implements]: a supervised boot drops a refusal it did not make
        ...(supervised ? { refusal: undefined } : {}),
      })
    } catch (err) {
      fileLog.warn('self_update.flag_cache_failed', {
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
  refreshAutoUpdateFlag()
  let selfUpdateInFlight = false

  // ----- Client-action reconciler (LLP 0036 / LLP 0037 / LLP 0041 / LLP 0045) -----
  // The daemon is the only host with `configControl`, so a reconciler
  // attached here is daemon-only by construction: `hyp status` (a plain CLI
  // boot) never performs a machine effect. v1 ships two handlers, attach
  // (LLP 0045) and the run-once backfill-on-join (LLP 0037). Constructed only
  // after boot because a pass needs the effective config + the kernel backfill
  // registry, and the attach seam reads the gateway capability the boot bound.
  // @ref LLP 0041#the-reconciler-component [implements]: construct the reconciler in the daemon
  const actionReconciler =
    opts.actionReconciler ??
    createActionReconciler({
      stateRoot,
      // Attach first so in-process live-capture wiring starts ahead of the
      // (possibly multi-minute) backfill subprocess: the reconciler runs
      // handlers serially and `backfillHandler.perform()` awaits its child, so
      // attach-first avoids stranding live capture behind the historical import
      // (data is order-insensitive, this is purely the latency ordering).
      // @ref LLP 0045#module--seam-breakdown-independently-mergeable-tasks [implements]: register [attachHandler, backfillHandler], attach first
      handlers: DEFAULT_ACTION_HANDLERS,
      log: getLogger('action-reconciler'),
    })

  // The client-action seam the attach handler needs (LLP 0045 §Part 1),
  // resolved once from boot now that `startConfiguredSources` has bound the
  // gateway source (so `localEndpoint()` is live, not racing):
  //  - `clientDescriptors` enumerates the client adapters + their owning
  //    plugins (the static catalog the boot already built);
  //  - `clients` is the runtime gateway capability used only to invoke a
  //    client's attach effect, present only when the gateway plugin is enabled;
  //  - `endpoint` is the proven-bound local gateway base URL from
  //    `localEndpoint()` (no configured-`listen` fallback on the daemon path:
  //    auto-attach must never record a URL for a port nothing bound).
  // All three stay undefined on a non-gateway boot, leaving the attach handler
  // inert by construction.
  //
  // Resolved ONCE here and then closed over by `runReconcilePass` below: the
  // same `clientSeam` is reused, unchanged, for every reconcile pass for the
  // daemon's lifetime, it is never re-derived per pass. So a pass can never
  // observe a half-resolved seam (e.g. a transiently-empty `clients`); the
  // attach handler's `desired()` always reads the fully-resolved-at-boot value,
  // and reversal can never over-fire on a momentary `clients` gap.
  // @ref LLP 0045#part-1-the-client-seam-in-the-reconcile-context [implements]: daemon resolves clientDescriptors from the catalog, clients/endpoint from boot.runtime.capabilities when the gateway is enabled
  const clientSeam = resolveClientActionSeam({ boot, fileLog })

  /**
   * Run one reconcile pass against the effective config + backfill registry.
   * Never throws. A failed handler is surfaced as a `failed` marker by the
   * reconciler, and any unexpected error is logged here, so the single-flight
   * scheduler's rerun loop is never aborted by a pass.
   * @param {string} reason
   */
  async function runReconcilePass(reason) {
    const config = boot.config
    // No effective config (neither layer present) → nothing to reconcile.
    if (!config) return
    await withSpan(
      'client_action.reconcile',
      {
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'client_action.reconcile',
        [Attr.DEV_RUN_ID]: runId,
        hyp_reason: reason,
        status: 'ok',
      },
      async () => {
        const report = await actionReconciler.reconcile({
          config,
          backfills: boot.runtime.backfills,
          // Thread the daemon's resolved env, forcing HYP_HOME to the
          // hypHome this daemon actually booted against, so a spawned
          // `hyp backfill` imports into the same cache rather than whatever
          // process.env.HYP_HOME happened to be (LLP 0041 §Run-once flow).
          // @ref LLP 0041#run-once-flow-backfill-handler [implements]: the child runs against the daemon's resolved HYP_HOME, not process.env
          env: { ...env, HYP_HOME: hypHome },
          // The client-action seam (LLP 0045 §Part 1) the attach handler reads.
          // Undefined on a non-gateway boot: the handler stays inert.
          clientDescriptors: clientSeam.clientDescriptors,
          clients: clientSeam.clients,
          endpoint: clientSeam.endpoint,
          // The skills and subagents an org-driven attach materializes, from
          // the same registries `hyp skills install` reads. Bytes come from
          // locally installed plugin packages, never from org config.
          // @ref LLP 0107#every-attach [implements]: the reconciler's attach
          //   installs client assets, so an enrolled machine gets the helper
          //   skills without anyone re-running login
          skills: boot.runtime.skills,
          agents: boot.runtime.agents,
          // What this boot did NOT get. The registries above describe a partial
          // plugin set whenever a plugin threw, was eliminated by the dep graph,
          // failed to load, or was withheld by the profile, and the materializer
          // has no other way to tell that hole from a set of retirements. Taken
          // whole from boot rather than re-derived from `activations`, which
          // only ever sees the first of those four.
          // @ref LLP 0219#incomplete-activation-prunes-nothing [implements]: an
          //   incomplete activation copies but removes nothing
          failedPlugins: boot.unavailablePlugins,
          // The port each telemetry listener bound, so a Claude OTEL attach
          // whose settings name another port re-attaches (LLP 0577).
          telemetryPorts: telemetryListenPorts(status.sources),
        })
        fileLog.info('daemon.reconcile_pass', {
          hyp_reason: reason,
          results: report.results.length,
        })
      },
      { component: 'daemon' }
    ).catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      fileLog.error('daemon.reconcile_failed', { hyp_reason: reason, message })
    })
  }

  // The single-flight guard: only one pass runs at a time, off the tick loop.
  const reconcileScheduler = createReconcilePassScheduler({
    run: runReconcilePass,
    log: fileLog,
  })
  scheduleReconcile = reconcileScheduler.schedule

  // After-activation already-confirmed pass: if a central layer is present
  // and the running config already cleared probation on a prior boot (no
  // active probation marker now), run one pass to recover anything missed
  // while a previous probation was outstanding. A fresh join (probation
  // still active) instead waits for the `confirmPoll` edge above. A
  // non-joined host has no central layer, so the reconciler stays a no-op.
  // @ref LLP 0041#when-the-reconciler-runs-lifecycle-integration [implements]: after-activation already-confirmed pass, gated on a present central layer and no active probation
  const bootControlStatus = await configControl.status()
  if (boot.centralConfigPath != null && !bootControlStatus.probation) {
    reconcileScheduler.schedule('boot-already-confirmed')
  }

  // ----- Materialize config-backed sinks -----
  const sinkResult = await materializeSinks(boot.runtime, boot.config, {
    stateRoot,
    runId,
    tmpRoot: opts.tmpRoot,
  })
  if (sinkResult.errors.length > 0) {
    for (const e of sinkResult.errors) {
      fileLog.error('daemon.sink_materialize_failed', {
        [Attr.COMPONENT]: 'daemon',
        instance: e.instance,
        error_kind: e.errorKind,
        message: e.message,
      })
    }
    // A configured sink that never materialized exports nothing, so the boot
    // is degraded exactly as it is for a source that failed to start (issue
    // #2547). Reload does not re-materialize sinks, so this holds until a boot
    // whose materialize succeeds.
    status.state = 'degraded'
    status.warnings = sinkResult.errors.map((e) =>
      `${SINK_MATERIALIZE_FAILED_WARNING_PREFIX}: sink '${sanitizeLabel(e.instance) ?? 'unknown'}' (${sanitizeLabel(e.errorKind) ?? 'materialize_failed'}): ${sanitizeLabel(e.message, MAX_ACTIVATION_MESSAGE_CHARS) ?? 'no message recorded'}`)
    // The same signal tells the apply engine this host may be unable to run
    // the poll that confirms a probation, so its expiry is not a verdict on
    // the revision.
    // @ref LLP 0517#unconfirmed [implements]: a sink materialize failure during probation marks it unconfirmable
    try {
      configControl.noteSinkMaterializeFailed()
    } catch { /* best-effort: an unwritable state file leaves the plain expiry */ }
  }

  // ----- Sink driver -----
  /** @type {Map<string, number>} */
  const failingSinks = new Map()
  // @ref LLP 0471#daemon-work [implements]: one boot pass restores unresolved transitions, never one scan per completion
  const historyNow = Date.now()
  for (const handle of boot.runtime.sinks.listHandles()) {
    const instance = sinkInstanceName(handle)
    const dir = sinkOutboxDir(stateRoot, instance)
    const success = Date.parse(sinkSnapshots.get(instance)?.lastSuccessAt ?? '')
    const recoveredAt = Number.isFinite(success) && success <= historyNow ? success : -Infinity
    try {
      for await (const name of diagnosticEntries(dir, instance)) {
        const record = await readDiagnosticRecord(dir, name, instance)
        if (record && record.at <= historyNow && record.at >= recoveredAt) {
          failingSinks.set(instance, Math.max(failingSinks.get(instance) ?? -Infinity, record.at))
        }
      }
    } catch { /* Restore only evidence actually read; absent history makes no transition claim. */ }
  }
  const driver = createSinkDriver({
    sinkRegistry: boot.runtime.sinks,
    queryRegistry: boot.runtime.query,
    storage: boot.runtime.storage,
    stateRoot,
    config: boot.config ?? undefined,
    onDiagnosticCleanupFailure(instance, code) {
      fileLog.warn('daemon.sink_outbox_cleanup_failed', { hyp_sink_instance: instance, error_kind: code })
    },
    // @ref LLP 0471#daemon-work [implements]: actual completion stamps and bounded transition state, never a queued report
    onComplete({ instance, startedAt, completedAt, report }) {
      if (shutdownInFlight) return
      const snap = sinkSnapshots.get(instance) ?? { instance, plugin: '', kind: '' }
      snap.lastTickAt = startedAt
      if (report.status === 'exported') {
        snap.lastSuccessAt = completedAt
        const failedAt = failingSinks.get(instance)
        if (failedAt !== undefined && Date.parse(completedAt) > failedAt) {
          failingSinks.delete(instance)
          fileLog.info('daemon.sink_export_recovered', { hyp_sink_instance: instance })
        }
      } else {
        if (!failingSinks.has(instance)) fileLog.warn('daemon.sink_export_failed', {
          hyp_sink_instance: instance, status: report.status, error_kind: 'sink_export',
        })
        failingSinks.set(instance, Math.max(failingSinks.get(instance) ?? -Infinity, Date.parse(completedAt)))
      }
      sinkSnapshots.set(instance, snap)
      requestBookkeeping()
    },
  })

  // ----- Folder-ask upgrade -----
  // A machine that chose `ask` on an older version had a question, not a
  // rule. Before this daemon applies the rule, the folders it already records
  // are marked `sync`, once. Until that lands the resolver leaves the old
  // preference alone, so a failure here loses nothing: it is logged and the
  // next start tries again.
  // @ref LLP 0626#rule [implements]: the keep step runs once at daemon start for a machine already on ask
  try {
    const marked = await adoptLegacyFolderAsk({
      stateDir: stateRoot,
      recordedFolders: () => listRecordedFolders({ query: boot.runtime.query, storage: boot.runtime.storage, config: boot.config ?? undefined }),
    })
    if (marked !== null) fileLog.info('daemon.folder_ask_adopted', { marked_count: marked })
  } catch {
    fileLog.warn('daemon.folder_ask_adopt_failed', { error_kind: 'folder_ask_adopt' })
  }

  // ----- Backfill sweep driver -----
  // Rides the sink tick below rather than owning a timer of its own: a
  // contribution's coarsest useful schedule still only needs a due-check once
  // a minute, which is exactly this loop's cadence.
  const sweepDriver = createBackfillSweepDriver({
    backfills: boot.runtime.backfills,
    backfillMaterializers: boot.runtime.backfillMaterializers,
    env,
    storage: boot.runtime.storage,
    query: boot.runtime.query,
    config: boot.config ?? undefined,
    // @ref LLP 0583#failures [implements]: reuse the bounded status warning surface and log transitions only
    onResult(identity, ok) {
      const warning = `backfill_failed:${identity.name}`
      const prior = status.warnings?.includes(warning) ?? false
      if (prior === !ok) return
      status.warnings = (status.warnings ?? []).filter(value => value !== warning)
      if (!ok) status.warnings.push(warning)
      fileLog[ok ? 'info' : 'warn'](ok ? 'daemon.backfill_recovered' : 'daemon.backfill_failed', {
        provider: identity.name, status: ok ? 'ok' : 'failed',
      })
      requestBookkeeping()
    },
  })

  // The destinations this boot's effective config still names. Their recovered
  // stamps survive a boot that registered nothing for them (plugin missing,
  // activation failed, sink unmaterialized), which otherwise leaves the
  // destination reading as never-succeeded and warning until a success that
  // cannot happen while it stays unregistered (issue #2359). Scoped to the
  // configured set, so rows cannot accumulate across boots and a destination
  // the operator removed still loses its row.
  // @ref LLP 0453#warning-rule [implements]: the daemon carries the stamp across its own restarts, and a destination outside the configured set keeps nothing
  const configuredSinkInstances = new Set(Object.keys(boot.config?.sinks ?? {}))

  status.sinks = collectSinkSnapshots({ runtime: boot.runtime, sinkSnapshots, retain: configuredSinkInstances })
  persist()
  // Derive the boot health event from the SAME aggregate written to
  // status.json: a degraded boot (any source failed to start) must not log
  // `daemon.healthy`. Monitoring keyed off that event would read a false
  // positive, and a health event never lists a source that failed to
  // start; it reports only the sources that actually came up. A sink that
  // failed to materialize degrades the boot the same way.
  // @ref LLP 0017#the-primary-daemon [implements]: the boot health event reports the same state as `hyp daemon status`
  const startedSourceNames = sourceSnapshots
    .filter((s) => s.state !== 'failed')
    .map((s) => s.name)
  if (status.state === 'healthy') {
    fileLog.info('daemon.healthy', {
      state: status.state,
      sources: startedSourceNames,
      sinks: status.sinks.map((s) => s.instance),
    })
  } else {
    fileLog.warn('daemon.degraded', {
      state: status.state,
      sources: startedSourceNames,
      failed_sources: sourceSnapshots
        .filter((s) => s.state === 'failed')
        .map((s) => s.name),
      failed_sinks: sinkResult.errors.map((e) => ({ instance: e.instance, error_kind: e.errorKind })),
      sinks: status.sinks.map((s) => s.instance),
    })
  }

  // ----- Marked folders nobody visits any more -----
  // Resolving the folders in the cache once remembers the marked ones. One scan
  // of one column, beside the running daemon so a large cache does not delay
  // the start.
  // @ref LLP 0655#once [implements]: a failure is logged and the next start tries again
  void rememberRecordedFolders({
    stateDir: stateRoot,
    recordedFolders: () => listRecordedFolders({ query: boot.runtime.query, storage: boot.runtime.storage, config: boot.config ?? undefined }),
    stopped: () => shutdownInFlight,
    createResolver: (folderMemory) => createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(stateRoot), folderMemory }),
  }).then((count) => {
    if (count !== null && !shutdownInFlight) fileLog.info('daemon.marked_folders_remembered', { folder_count: count })
  }, () => {
    if (!shutdownInFlight) fileLog.warn('daemon.marked_folders_remember_failed', { error_kind: 'marked_folders_remember' })
  })

  // ----- Tick loop -----
  /**
   * Last failure message logged per source, so a persistently broken probe
   * says so once instead of once per tick forever.
   *
   * @type {Map<string, string>}
   */
  const sourceProbeFailures = new Map()

  /** @type {Set<string>} */
  const sourceProbesInFlight = new Set()

  /**
   * Probe one source's `status()` under a timeout, and never let the
   * plugin's promise outlive our interest in it. A timed-out probe cannot be
   * cancelled, so the source is skipped until its previous call settles.
   * Otherwise a permanently hung probe would start (and hold open) a fresh
   * `source.status` span on every tick for the daemon's life.
   *
   * `status()` is plugin code, so what it resolves is not necessarily a
   * `SourceStatus`: `null` is as easy to return as an object. The answer is
   * therefore taken apart *here*, inside the same try that already contains
   * the plugin's promise, and what leaves this function is only values the
   * kernel built, the JSON copy of `details` included. A dereference of the
   * plugin's object on the caller's side would be a throw on the tick's
   * critical path, which is an unhandled rejection that never reaches
   * `persist()`, freezing the whole status file and, on the shutdown path,
   * the stop (issue #1490 round 1). Handing the object on unread only defers
   * that throw to the `JSON.stringify` inside `persist()` (issue #1505).
   *
   * `answered` is what separates "the source said nothing" from "the probe
   * never got an answer": both arrive with nothing to record, and only the
   * first erases what was recorded before.
   *
   * @param {string} name
   * @returns {Promise<{ answered: boolean, details: object | undefined, health: SourceHealth | undefined, failure: string | undefined }>}
   */
  async function probeSourceStatus(name) {
    if (sourceProbesInFlight.has(name)) {
      return { answered: false, details: undefined, health: undefined, failure: 'previous status probe has not settled' }
    }
    sourceProbesInFlight.add(name)
    const settle = () => sourceProbesInFlight.delete(name)
    const probe = boot.runtime.sources.status(name)
    probe.then(settle, settle)
    try {
      const answer = /** @type {SourceStatus | null | undefined} */ (await withStatusTimeout(probe))
      return { answered: true, details: reportedDetails(answer), health: sourceHealth(answer), failure: undefined }
    } catch (err) {
      return { answered: false, details: undefined, health: undefined, failure: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Report a probe outcome at most once per transition. The refresh runs every
   * tick, so logging each failure unconditionally would turn one broken plugin
   * into a log line every tick for the daemon's life; logging none at all - the
   * old `safeStatus` behaviour - leaves an operator with a source whose details
   * silently never change and nothing anywhere saying why.
   *
   * @param {string} name
   * @param {string | undefined} failure
   */
  function noteProbeOutcome(name, failure) {
    const previous = sourceProbeFailures.get(name)
    if (failure === undefined) {
      if (previous === undefined) return
      sourceProbeFailures.delete(name)
      fileLog.info('daemon.source_status_recovered', { hyp_source: name })
      return
    }
    if (previous === failure) return
    sourceProbeFailures.set(name, failure)
    fileLog.warn('daemon.source_status_failed', {
      hyp_source: name,
      message: failure,
      error_kind: 'source_status_probe',
    })
  }

  /**
   * Re-read every started source's `status()` into the snapshot list. Boot
   * writes it once (`startConfiguredSources`), which was enough while every
   * detail was fixed at bind time (host, port, fallback marker). It is not
   * enough for what accrues as traffic flows: the gateway's
   * `recent_entrypoints` would be frozen at "nothing seen yet" for the
   * daemon's whole life, and `hyp status` reads exactly this file. Name,
   * plugin, and `state` are left alone - liveness is the lifecycle's
   * business, not a status probe's.
   *
   * Best-effort per source: a source whose probe throws, times out, or is
   * skipped keeps what it already had rather than losing it, and one bad
   * source never blocks the next one or the persist below. A probe that
   * *did* answer replaces the health wholesale, including erasing it when
   * the answer carried none: a `lastError` the source has stopped reporting
   * is a failure that is over, and a stale copy of it would outlive the
   * failure it describes. `details` is the deliberate exception, and keeps
   * its last good value: each plugin shapes it differently and it accrues
   * rather than reporting a condition, so an answer that omits it is not a
   * source saying the detail is gone.
   *
   * @ref LLP 0164#status-reads-it-from-the-status-file [implements]: the tick refreshes source status so accruing details reach status.json
   * @ref LLP 0394#health-rides-beside-state [implements]: what the source says about itself is recorded, not only its details
   */
  async function refreshSourceStatus() {
    for (const snap of status.sources) {
      if (snap.state !== 'started') continue
      const { answered, details, health, failure } = await probeSourceStatus(snap.name)
      if (answered) {
        if (details !== undefined) snap.details = details
        snap.health = health
      }
      noteProbeOutcome(snap.name, failure)
    }
  }

  /** @type {Promise<void> | null} */
  let bookkeepingInFlight = null
  let bookkeepingRequested = false

  // @ref LLP 0471#daemon-work [implements]: a synchronous one-active/one-bit gate cannot retain one promise per timer fire
  function requestBookkeeping() {
    if (shutdownInFlight) return
    if (bookkeepingInFlight) { bookkeepingRequested = true; return }
    bookkeepingInFlight = (async () => {
      do {
        bookkeepingRequested = false
        await runBookkeeping()
      } while (bookkeepingRequested && !shutdownInFlight)
    })().catch(() => {
      fileLog.error('daemon.tick_failed', { error_kind: 'bookkeeping' })
    }).finally(() => { bookkeepingInFlight = null })
  }

  function runTick() {
    if (shutdownInFlight) return
    driver.dispatch()
    requestBookkeeping()
  }

  async function runBookkeeping() {
    return withSpan('daemon.bookkeeping', {
      [Attr.COMPONENT]: 'daemon', [Attr.OPERATION]: 'daemon.bookkeeping', daemon_mode: mode,
    }, async () => {
      const now = new Date()
      // @ref LLP 0172#lane-b-sweep [implements]: the existing interval requests a bounded due-check, never waits for provider completion
      await sweepDriver.tick({ now })
      status.sinks = collectSinkSnapshots({ runtime: boot.runtime, sinkSnapshots, retain: configuredSinkInstances })
      await refreshSourceStatus()
      persist()

      // The daily self-update check rides this tick rather than owning a
      // timer (same shape as the backfill sweep above). The pass itself
      // is TTL-gated and provenance-guarded, so this is a cheap state
      // read on almost every tick. An applied update exits through the
      // staged-restart path: the service manager relaunches onto the new
      // code.
      // @ref LLP 0309#cadence [implements]: boot + daily with jitter, applied via the staged restart
      if (autoUpdateEnabled && !selfUpdateInFlight) {
        selfUpdateInFlight = true
        void runSelfUpdatePass({
          stateRoot,
          env,
          configPath: boot.configPath ?? opts.configPath,
          autoUpdate: autoUpdateEnabled,
          runningVersion,
          // A restart exit is only an update when something relaunches us;
          // hand-run in a terminal, the pass installs nothing and says why.
          supervised,
          log: (event, fields) => fileLog.info(event, fields ?? {}),
        }).then((result) => {
          if (result.action === 'updated' && triggerShutdown) {
            void triggerShutdown('restart')
          }
        }).catch((err) => {
          // `runSelfUpdatePass` never throws, but the restart handler above
          // can, and an unhandled rejection is a dead daemon under Node's
          // default `--unhandled-rejections=throw`.
          fileLog.error('self_update.tick_failed', {
            message: err instanceof Error ? err.message : String(err),
          })
        }).finally(() => { selfUpdateInFlight = false })
      }
    }, { component: 'daemon' })
  }

  if (tickIntervalMs > 0) {
    tickHandle = setInterval(runTick, tickIntervalMs)
    if (typeof tickHandle.unref === 'function') tickHandle.unref()
  }

  // ----- Maintenance -----
  /** @type {NodeJS.Timeout | null} */
  let maintenanceHandle = null
  /** @type {Promise<void> | null} */
  let maintenanceInFlight = null
  const maintenanceCfg = boot.config?.query?.cache?.maintenance
  const maintenanceEnabled = maintenanceCfg?.enabled !== false
  if (maintenanceEnabled) {
    const { datasetMaintenanceHooks, maintainCache, normalizeMaintenanceConfig } = await import('../cache/maintenance.js')
    const { createRetentionEnforcer } = await import('../cache/retention.js')
    const mCfg = normalizeMaintenanceConfig(maintenanceCfg)
    const intervalMs = mCfg.interval_minutes * 60 * 1000
    // @ref LLP 0336#rides-the-maintenance-tick [implements]: the retention
    // window `hyp status` reports is enforced here, on the tail of the
    // maintenance tick, not by `maintainCache` (whose only age cutoff is
    // Iceberg snapshot expiry) and not by a timer of its own.
    //
    // Built per pass rather than once, because `createRetentionEnforcer`
    // normalizes the window at construction and `reload()` reassigns
    // `boot.config`. A boot-time enforcer would keep deleting at the old
    // window while `hyp status` reads the new one off disk, which is issue
    // #1131's divergence coming back through the reload door - and in the
    // direction that matters most, since an operator who RAISES the window
    // after a scare and sends SIGHUP is the one who cannot afford to still
    // be on the shorter one. At most once a day, so the cost is nothing.
    const buildRetention = () => createRetentionEnforcer({
      cacheRoot: boot.runtime.storage.cacheRoot,
      config: boot.config?.query?.cache?.retention,
      getDataset: (dataset) => boot.runtime.query.getDataset(dataset),
    })
    // @ref LLP 0336#daily-cadence [implements]: windows are whole days and a
    // non-skipped pass re-reads every data file's timestamp column, so the
    // pass runs on the first tick after boot and then at most daily. The
    // stamp advances only when a pass completes, so a failed pass retries on
    // the next maintenance tick instead of standing unenforced for a day.
    const retentionPassMinIntervalMs = 24 * 60 * 60 * 1000
    let retentionRanAtMs = 0
    // @ref LLP 0220#tick-reports-degraded [constrained-by]: not built on
    // `withSpan`. `withSpan` (src/core/observability/span_helpers.js)
    // derives the span's status code from the `status` attribute snapshot
    // taken at span-creation time, and sets it from that snapshot after the
    // callback resolves - so a status only known once the tick's report is
    // in hand (clean vs. degraded) cannot be conveyed by setting the
    // attribute inside the callback, the way every other `withSpan` caller
    // does: the post-hoc `setStatus(OK)` clobbers it. Managed inline here
    // with the tracer directly instead, so only this one call site's status
    // handling changes and `withSpan` (and everything else that calls it)
    // is untouched.
    async function maintenanceTick() {
      const tracer = getTracer('daemon')
      const attrs = buildAttrs({
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'maintenance.tick',
        daemon_mode: mode,
        status: 'ok',
      })
      await tracer.startActiveSpan('maintenance.tick', { attributes: attrs }, async (span) => {
        try {
          // @ref LLP 0471#diagnostic-history [implements]: cleanup retries use this existing cadence, including when exports keep failing
          await driver.maintainDiagnostics()
          const report = await maintainCache({
            cacheRoot: boot.runtime.storage.cacheRoot,
            budgetMs: mCfg.max_tick_ms,
            config: mCfg,
            // @ref LLP 0027#re-settle-sweep: thread the dataset's
            // re-settle hook (same enricher the flush path uses) so
            // compaction can re-settle committed fallback rows split from
            // their uuid twin.
            storage: boot.runtime.storage,
            // @ref LLP 0311#migration: the same hooks `hyp query maintain`
            // passes: re-settle, re-partition, column backfill and the
            // tool-pair merge.
            ...datasetMaintenanceHooks(boot.runtime.query),
          })
          // @ref LLP 0228#status-file-is-the-surface [implements]: the tick
          // stops discarding the report. A partition this walk deliberately
          // left fragmented was, until now, a span attribute and nothing
          // else, so an operator who did not have tracing on when the tick
          // ran had no way to find it at all.
          // @ref LLP 0311#migration [implements]: the swap rewrites the
          // user's live cache under a layout it has never held before, and
          // it happens once per partition, ever. `repartitioned` is set on
          // the span, but a tracer nobody was running when the tick fired
          // records nothing, so the migration also gets a durable line: it
          // is the only evidence afterwards that the layout moved, and when.
          for (const p of report.partitions) {
            if (!p.repartitioned) continue
            fileLog.info('daemon.cache_repartitioned', {
              [Attr.DATASET]: p.dataset,
              partition: JSON.stringify(p.partition),
              data_files_before: p.dataFilesBefore,
              data_files_after: p.dataFilesAfter,
              row_count: p.rowCount,
            })
          }
          // @ref LLP 0590#old-rows: the backfill, too, rewrites each old
          // partition once, ever; the durable line is how coverage is read.
          for (const p of report.partitions) {
            if (!p.backfilled) continue
            fileLog.info('daemon.cache_backfilled', {
              [Attr.DATASET]: p.dataset,
              partition: JSON.stringify(p.partition),
              row_count: p.rowCount,
            })
          }
          // The same argument, for the case where the layout did NOT move.
          // A deferred migration is the state that most needs durable
          // evidence: the mismatch stands, and without a line here the only
          // record is a span attribute nobody was collecting.
          for (const p of report.partitions) {
            if (!p.repartitionDeferred) continue
            fileLog.warn('daemon.cache_repartition_deferred', {
              [Attr.DATASET]: p.dataset,
              partition: JSON.stringify(p.partition),
              data_files: p.dataFilesAfter,
            })
          }
          const skips = summarizeMaintenanceSkips(report)
          persist({ maintenance: skips })
          span.setAttribute('partitions_visited', skips.partitionsVisited)
          span.setAttribute('partitions_skipped', skips.skippedTotal)
          if (skips.skippedTotal > 0) {
            // The log line is the record and the status file is the
            // discovery (LLP 0228#status-file-is-the-surface). One line per
            // tick, not one per partition: the counts are the fact, and the
            // status file already names the worst of them.
            fileLog.warn('daemon.maintenance_skipped', {
              partitions_visited: skips.partitionsVisited,
              partitions_skipped: skips.skippedTotal,
              compaction_ineffective: skips.reasons.compaction_ineffective,
              compaction_attempt_failed: skips.reasons.compaction_attempt_failed,
              worst: skips.partitions[0]
                ? `${skips.partitions[0].dataset}/${skips.partitions[0].partition}`
                : null,
            })
          }
          // @ref LLP 0220#tick-reports-degraded [implements]: the walk now
          // survives a partition that throws, so the rejected promise has
          // stopped being how the daemon hears about one. Read the failures
          // off the report instead, or a tick that lost its neediest
          // partition would log exactly as a clean one does. The line names
          // the partitions, which the propagated exception never could.
          for (const p of report.partitions) {
            if (!p.failed) continue
            fileLog.error('daemon.maintenance_failed', {
              [Attr.DATASET]: p.dataset,
              partition: JSON.stringify(p.partition),
              [Attr.ERROR_KIND]: p.errorKind,
              message: p.errorMessage,
            })
          }
          const degraded = report.totalFailed > 0
          if (degraded) {
            span.setAttribute('status', 'degraded')
            span.setAttribute('partitions_failed', report.totalFailed)
          }
          span.setAttribute('partitions_maintained', report.partitions.length - report.totalFailed)
          // The status code itself, not just the attribute: only knowable
          // now that the report is in hand, so set directly rather than
          // through the status-attribute snapshot `withSpan` would
          // otherwise have read before the callback ran.
          span.setStatus(degraded
            ? { code: SpanStatusCode.ERROR, message: `${report.totalFailed} partition(s) failed` }
            : { code: SpanStatusCode.OK })
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          span.recordException(err)
          span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
          // The bag stamped `status: 'ok'` at open and the exporters flatten
          // attributes, not status codes, so a tick that threw exported an
          // attribute calling itself a success beside its own ERROR code
          // (hyparam/hypaware#2363). `withSpan` writes this line for the
          // spans it owns; this tick owns its own, so it writes it here.
          span.setAttribute('status', 'failed')
          span.setAttribute('error_kind', 'unhandled_exception')
          throw err
        } finally {
          span.end()
        }
      })
    }

    async function runMaintenance() {
      // `maintenanceTick` is async so a throw in its span prologue arrives
      // here as a rejection too: `maintenanceInFlight` has no catch of its
      // own, and an unhandled rejection would end the daemon.
      await maintenanceTick().catch((err) => {
        // Still reachable: partition discovery, the retired-generation
        // sweep, and anything else outside the per-partition catch. Logged
        // with the kind the span carries, so the line and the span agree.
        const message = err instanceof Error ? err.message : String(err)
        fileLog.error('daemon.maintenance_failed', { [Attr.ERROR_KIND]: 'unhandled_exception', message })
      })
      // Retention rides the tail of the same tick, so `maintenanceInFlight`
      // (and with it shutdown, which awaits it) covers a delete in progress.
      // It runs after `maintainCache`, never instead of it, and a
      // maintenance failure above does not cost the day's retention pass.
      // Not started once shutdown has begun: a restart's forced exit can cut
      // this wait short (issue #3167), and an eviction's directory removal is
      // the one step here that does not publish atomically. The stamp does
      // not advance, so the next daemon's first tick runs the pass.
      if (!shutdownInFlight && Date.now() - retentionRanAtMs >= retentionPassMinIntervalMs) {
        await withSpan(
          'retention.tick',
          {
            [Attr.COMPONENT]: 'daemon',
            [Attr.OPERATION]: 'retention.tick',
            daemon_mode: mode,
            status: 'ok',
          },
          async (span) => {
            const result = await buildRetention().tick()
            let rowsDeleted = 0
            // A retention delete is the one cache mutation nothing can
            // reconstruct afterwards, so every partition that lost rows gets
            // a durable line, not only a child span a tracer may not have
            // been collecting when the pass fired.
            for (const evictedPart of result.evicted) {
              rowsDeleted += evictedPart.rowCount
              fileLog.info('daemon.retention_evicted', {
                [Attr.DATASET]: evictedPart.dataset,
                partition: evictedPart.partition,
                rows_deleted: evictedPart.rowCount,
              })
            }
            let partitionsEvicted = result.evicted.length
            for (const tableResult of result.sourceTableResults) {
              // A source-table partition with no resolvable timestamp column
              // is removed whole, directory and cursor included, and that is
              // a different sentence to the operator who reads this line
              // later than "rows were position-deleted from it".
              //
              // Asked BEFORE the zero-rows skip below, not after: that
              // removal reports `cursor.rowCount`, which is a count of
              // committed rows written by other passes and can legitimately
              // read 0 for a directory that still exists and is about to
              // stop existing. Skipping on it would delete the one thing
              // nothing can reconstruct and leave no line saying so, which
              // is exactly what #durable-line is for.
              if (tableResult.evictedPartition) {
                rowsDeleted += tableResult.rowsDeleted
                partitionsEvicted++
                fileLog.info('daemon.retention_evicted', {
                  [Attr.DATASET]: tableResult.dataset,
                  partition: `source=${tableResult.source}`,
                  cutoff_date: tableResult.cutoffDate,
                  rows_deleted: tableResult.rowsDeleted,
                })
                continue
              }
              if (tableResult.rowsDeleted === 0) continue
              rowsDeleted += tableResult.rowsDeleted
              fileLog.info('daemon.retention_rows_deleted', {
                [Attr.DATASET]: tableResult.dataset,
                source: tableResult.source,
                cutoff_date: tableResult.cutoffDate,
                rows_deleted: tableResult.rowsDeleted,
              })
            }
            span.setAttribute('partitions_evicted', partitionsEvicted)
            span.setAttribute('rows_deleted', rowsDeleted)
            retentionRanAtMs = Date.now()
          },
          { component: 'daemon' }
        ).catch((err) => {
          const message = err instanceof Error ? err.message : String(err)
          fileLog.error('daemon.retention_failed', { message })
        })
      }
    }
    if (intervalMs > 0) {
      maintenanceHandle = setInterval(() => {
        if (maintenanceInFlight) return
        maintenanceInFlight = runMaintenance().finally(() => { maintenanceInFlight = null })
      }, intervalMs)
      if (typeof maintenanceHandle.unref === 'function') maintenanceHandle.unref()
    }
  }

  // ----- Shutdown -----
  /** @param {'signal'|'manual'|'restart'|'control'} reason */
  async function shutdown(reason) {
    if (shutdownInFlight) return done
    shutdownInFlight = true
    product.pause()
    // Record that an orderly stop began, before anything that can block. The
    // settle below deliberately waits out an in-flight reconcile pass, which
    // is a multi-minute `hyp backfill` import by design, and `hyp daemon stop`
    // gives up after DAEMON_STOP_TIMEOUT_MS and tells the operator so. A
    // snapshot still reading `healthy` through that window is read by
    // `hyp status` as a crash the moment the operator, or the service
    // manager's grace period, kills the process - the over-report the signal
    // in LLP 0383 exists to avoid. Written synchronously, before the first
    // `await`, so no stop can outrun it; the tick's own `persist()` carries no
    // state patch, so `stopping` survives a tick already in flight.
    // @ref LLP 0383#the-signal-is-the-daemons-last-state [constrained-by]: a snapshot left behind mid-shutdown must not read as a state a serving daemon writes
    persist({ state: 'stopping' })
    // Close the control watcher first: reconcile settle below can hold
    // shutdown open for minutes, and a reload.request landing in that window
    // must not dispatch reload() into sources that are being stopped (or log
    // through a fileLog that is closed further down). The request that
    // triggered this shutdown was already consumed before dispatch, and any
    // file written from here on is cleared by the next boot.
    controlWatcher?.close()
    controlWatcher = null
    configControl.disarmProbationWatchdog()
    if (tickHandle) {
      clearInterval(tickHandle)
      tickHandle = null
    }
    if (maintenanceHandle) {
      clearInterval(maintenanceHandle)
      maintenanceHandle = null
    }
    // @ref LLP 0471#close-order [implements]: stop admission and signal all sink resources before any unrelated shutdown await
    driver.stop()
    bookkeepingRequested = false
    const sinksClosing = closeAllSinks({ runtime: boot.runtime, fileLog })
    // Let any in-flight reconcile pass finish so the daemon never exits
    // mid-import. Abandoning a pass would orphan the spawned `hyp backfill`
    // child and interrupt the marker write.
    await reconcileScheduler.settle()
    // A restart that never finishes exiting is a dead daemon with a live
    // pid: the listeners are closed below, so clients get refused, and the
    // service manager sees a running process and relaunches nothing. Past
    // the deadline the exit is forced with the restart code so the
    // relaunch happens anyway. Only under a supervisor: unsupervised, a
    // forced exit turns a wedged daemon into a missing one, and the
    // timer is unref'd so it can never be what keeps the process alive.
    //
    // Armed here rather than at the top of shutdown, so the deadline
    // covers sink settlement and a client stream holding a source's
    // `server.close()` open and not the reconcile pass the line above
    // deliberately waits for: `hyp backfill` is a multi-minute import by
    // design, and forcing an exit through it is the orphaned child and
    // lost marker that settle exists to prevent. The maintenance pass is
    // awaited inside the deadline, not ahead of it: one partition's
    // compaction can run for many minutes (issue #3167 saw a self-update
    // restart wait six). A pass cut short there is on the footing a crash
    // or the gateway's own stop deadline already puts it on: its commits and
    // cursor writes publish atomically, and a staged write it leaves is
    // reclaimed by a later sweep. No retention delete starts once shutdown
    // has begun (`runMaintenance`).
    // @ref LLP 0365#restart-exit-is-bounded [implements]: a restart shutdown that overruns is exited by force so the supervisor relaunches
    //
    // Cleared once the shutdown reaches its end below. `unref` keeps it
    // from holding *this* process open, but it does not make it harmless:
    // a caller that runs the daemon in-process and outlives a restart stop
    // (the join_flow_remote_config smoke boots a second daemon in the same
    // process) has other handles keeping the loop alive, and an uncleared
    // timer would exit that process out from under it.
    /** @type {NodeJS.Timeout | null} */
    let forcedExit = null
    if (reason === 'restart' && supervised) {
      forcedExit = setTimeout(() => {
        try {
          fileLog.error('daemon.restart_exit_forced', {
            after_ms: RESTART_EXIT_DEADLINE_MS,
            maintenance_in_flight: maintenanceInFlight !== null,
          })
        } catch { /* the log may already be closed */ }
        process.exit(DAEMON_RESTART_EXIT_CODE)
      }, RESTART_EXIT_DEADLINE_MS)
      forcedExit.unref()
    }
    if (maintenanceInFlight) {
      await maintenanceInFlight
    }
    await Promise.all([driver.drain(), bookkeepingInFlight])
    // Last chance to capture accruing source details: the sources are still
    // running here, and after `stopAllSources` below their probes are gone.
    // A daemon that never reached a tick (or stopped between ticks) would
    // otherwise leave a status file claiming no client was ever seen.
    await refreshSourceStatus()
    persist({ state: 'stopping' })
    fileLog.info('daemon.stopping', { reason })

    await withSpan(
      'daemon.shutdown',
      {
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'daemon.shutdown',
        daemon_mode: mode,
        shutdown_reason: reason,
        status: 'ok',
      },
      async () => {
        const stopErrors = await stopAllSources({ runtime: boot.runtime, fileLog })
        if (stopErrors.length > 0) {
          persist({
            state: 'stopping',
            warnings: stopErrors.map((e) => `source_stop_failed:${e.name}:${e.message}`),
          })
        }
        for (const snap of status.sources) {
          snap.state = 'stopped'
        }
        await sinksClosing
      },
      { component: 'daemon' }
    ).catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      fileLog.error('daemon.shutdown_failed', { message })
    })

    const stoppedAt = new Date()
    persist({ state: 'stopped', stoppedAt: stoppedAt.toISOString() })
    lifecycle('stop', 'success')
    product.close()
    fileLog.info('daemon.stopped')
    // Await the flush before resolving `done`: a caller (or the #138
    // regression test) that reads `daemon.log` right after the daemon stops
    // must see every line, not a buffer the process abandoned on exit.
    await fileLog.close()
    clearPidFile(runtimeStateRoot)

    if (installSignals) {
      removeSignalHandlers()
    }
    // The shutdown finished inside its deadline, so the forced exit has
    // nothing left to bound.
    if (forcedExit) clearTimeout(forcedExit)
    // @ref LLP 0017#staged-restart-for-config-replacement [implements]: the daemon exits and the service manager (or looping invoker) relaunches it
    resolveDone?.(reason === 'restart' ? DAEMON_RESTART_EXIT_CODE : 0)
    return done
  }
  triggerShutdown = shutdown

  // ----- Reload -----
  async function reload() {
    fileLog.info('daemon.reload_requested')
    await withSpan(
      'daemon.reload',
      {
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'daemon.reload',
        status: 'ok',
      },
      async () => {
        // Re-resolve BOTH layers, exactly as bootKernel does (LLP 0031): a
        // SIGHUP must re-merge the central layer, not re-read the local
        // layer alone. Re-reading only the local file would drop the merged
        // central config on a joined host and re-open the #111 footgun this
        // design closes. The central layer is read-only here; only an
        // *apply* (which triggers a restart, not a reload) rewrites it.
        // @ref LLP 0031#two-layers-merged-at-boot [implements]: reload re-runs the two-layer resolution; reload never sees the local layer alone
        const resolved = await resolveLayeredConfigForDaemon({
          stateRoot,
          configPath: boot.configPath ?? null,
        })
        // A broken/missing local layer is loud but not fatal. Keep running
        // on the already-merged config rather than reload from a degraded
        // view (the central layer always carries the host).
        if (boot.configPath && resolved.localLoaded && !resolved.localLoaded.ok) {
          fileLog.warn('daemon.reload_config_failed', {
            config_path: boot.configPath,
            error_kind: resolved.localLoaded.errorKind,
            message: resolved.localLoaded.message,
          })
          return
        }
        const freshConfig = resolved.effective ?? boot.config ?? null
        boot.config = freshConfig
        refreshAutoUpdateFlag()
        for (const drop of resolved.drops) {
          fileLog.warn('config.local_entry_dropped', {
            [Attr.COMPONENT]: 'config',
            [Attr.ERROR_KIND]: drop.reason,
            section: drop.section,
            key: drop.key,
            hyp_reason: drop.reason,
            ...(drop.detail ? { detail: drop.detail } : {}),
          })
        }
        const configByName = new Map(
          (freshConfig?.plugins ?? []).map((p) => [p.name, p.config ?? {}])
        )

        // Reload re-reads config and refreshes each active plugin
        // context before invoking source.reload(ctx). Source add/remove
        // based on a diff of loaded config is still deferred.
        for (const snap of status.sources) {
          if (snap.state !== 'started') continue
          // The registrar the kernel recorded, not `snap.plugin`: the row's
          // plugin is a label, and it degrades to what the contribution
          // claimed about itself when the kernel recorded no registrar. A
          // source that took its key out of band chose that label, and it is
          // no more a context key here than in `startConfiguredSources`
          // (issue #1944). A source whose registrar the kernel never saw does
          // not get reloaded under whatever that key holds, nor handed that
          // key's config slice below.
          const owner = typeof boot.runtime.sources.ownerOf === 'function'
            ? boot.runtime.sources.ownerOf(snap.name)
            : snap.plugin
          if (typeof owner !== 'string' || owner === '') continue
          const ctx = boot.runtime.activationContexts.get(owner)
          if (!ctx) continue
          ctx.config = /** @type {JsonObject} */ (
            configByName.get(owner) ?? {}
          )
          try {
            await boot.runtime.sources.reload(snap.name, ctx)
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            fileLog.warn('daemon.source_reload_failed', { source: snap.name, message })
          }
        }
      },
      { component: 'daemon' }
    )
    persist()
  }
  triggerReload = reload

  // reload() rethrows through withSpan and has no top-level catch, so a bare
  // `void reload()` from a signal handler or the control watcher would turn
  // a failed reload (an unreadable config layer, a throwing source) into an
  // uncaught rejection that kills the daemon.
  const reloadSafely = () => {
    reload().catch((err) => {
      fileLog.error('daemon.reload_failed', {
        message: err instanceof Error ? err.message : String(err),
      })
    })
  }

  // ----- Signal wiring -----
  const sigTermHandler = () => { void shutdown('signal') }
  const sigIntHandler = () => { void shutdown('signal') }
  const sigHupHandler = () => { reloadSafely() }

  function removeSignalHandlers() {
    if (!installSignals) return
    process.removeListener('SIGTERM', sigTermHandler)
    process.removeListener('SIGINT', sigIntHandler)
    process.removeListener('SIGHUP', sigHupHandler)
  }

  if (installSignals) {
    process.on('SIGTERM', sigTermHandler)
    process.on('SIGINT', sigIntHandler)
    process.on('SIGHUP', sigHupHandler)
  }

  // ----- Control-file channel (LLP 0300) -----
  // Installed on every platform: it is the only stop/reload transport on
  // win32 (a cross-process SIGTERM there is TerminateProcess, skipping this
  // whole shutdown path) and a harmless second door on POSIX. Dispatches
  // into the same shutdown/reload the signal handlers call.
  // @ref LLP 0300#file-channel [implements]: the watcher is the signal handlers' transport-agnostic twin
  // Best-effort like the boot-time clear above: a squatting file or a
  // foreign-owned directory at run/control must not take down a daemon whose
  // sources are already running and whose PID file is on disk. Signals still
  // stop it everywhere but win32.
  try {
    // TODO(win32): the watcher installs at the tail of runDaemon, after
    // bootKernel and every source start, so a stop request written during
    // that window times out even though it is honored moments later, and a
    // boot that hangs has no win32 stop path at all. When the Windows
    // service installer lands, arm the handlers next to writePidFile with
    // the same forward-reference/park pattern triggerShutdown already uses.
    controlWatcher = watchControlRequests(runtimeStateRoot, {
      onStop: () => { void shutdown('control') },
      onReload: () => { reloadSafely() },
      log: fileLog,
      staleRequests: staleControlRequests,
      bootedAtMs: startedAtMs,
    })
  } catch (err) {
    fileLog.warn('daemon.control_watch_install_failed', {
      message: err instanceof Error ? err.message : String(err),
    })
  }

  if (pendingRestart) {
    void shutdown('restart')
  }

  return {
    done,
    stop: () => shutdown('manual'),
    snapshot: () => ({ ...status, sources: status.sources.slice(), sinks: status.sinks.slice() }),
    reload: () => triggerReload ? triggerReload() : Promise.resolve(),
    runtime: boot.runtime,
  }
}

/**
 * Single-flight scheduler for client-action reconcile passes.
 *
 * Each confirmation edge (and the after-activation already-confirmed check)
 * calls `schedule()`, which runs `run()` as its own async task **off the
 * caller's stack**: `schedule()` returns synchronously, so a reconcile pass
 * (which may spawn a multi-minute `hyp backfill` import) never delays the
 * sink tick loop or the apply engine's confirm poll. Only one pass runs at a
 * time; an edge that arrives while a pass is in flight sets a "re-run when
 * done" flag, coalescing any number of edges during a pass into exactly one
 * more pass. Coalescing is lossless because the reconciler is level-triggered,
 * so the next pass reads the latest config + markers and converges the gap.
 *
 * `settle()` resolves when no pass is in flight; the shutdown path awaits it
 * so the daemon never exits mid-pass.
 *
 * @param {{ run: (reason: string) => Promise<void>, log?: { error(message: string, attributes?: Record<string, unknown>): void } }} args
 * @returns {{ schedule: (reason: string) => void, settle: () => Promise<void> }}
 * @ref LLP 0041#when-the-reconciler-runs-lifecycle-integration [implements]: single-flight guard: one pass at a time, an edge during a pass re-runs once when done, and the pass is its own async task off the tick loop
 */
export function createReconcilePassScheduler({ run, log }) {
  let running = false
  let rerun = false
  /** @type {Promise<void>} */
  let idle = Promise.resolve()
  /** @type {(() => void) | null} */
  let resolveIdle = null

  /** @param {string} reason */
  function schedule(reason) {
    if (running) {
      // A pass is already running off the tick loop; coalesce this edge into
      // a single re-run rather than starting a concurrent pass.
      rerun = true
      return
    }
    running = true
    idle = new Promise((resolve) => { resolveIdle = resolve })
    void pump(reason)
  }

  /** @param {string} reason */
  async function pump(reason) {
    let nextReason = reason
    try {
      do {
        // Clear the flag before awaiting: any edge during this `run` flips it
        // back on (the only interleaving point), driving exactly one re-run.
        rerun = false
        await run(nextReason)
        nextReason = 'rerun'
      } while (rerun)
    } catch (err) {
      log?.error('daemon.reconcile_pass_failed', {
        [Attr.COMPONENT]: 'daemon',
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      running = false
      const resolve = resolveIdle
      resolveIdle = null
      resolve?.()
    }
  }

  return { schedule, settle: () => idle }
}

/**
 * Resolve the client-action seam (LLP 0045 §Part 1) the attach handler reads
 * off the reconcile context: the static `clientDescriptors` catalog the boot
 * built, and, only when the AI gateway plugin is enabled, the runtime gateway
 * capability (`clients`) plus its local base URL (`endpoint`).
 *
 * The split is load-bearing: `clientDescriptors` carries the owning-plugin field
 * the registry lacks (for `desired()`'s "is this client's plugin enabled?" and
 * the disk-driven undo's `attachProbe`), while `clients` only *invokes* the
 * effect (`getClient(name).attach`). A client adapter requires the gateway
 * capability (LLP 0016), so whenever a client plugin is enabled the gateway is
 * too; on a non-gateway boot `clients`/`endpoint` stay undefined and the attach
 * handler is inert by construction.
 *
 * `endpoint` is the live `localEndpoint()` and *only* that: a **proven-bound**
 * gateway URL. The gateway source is already bound by the time the reconciler is
 * constructed (`startConfiguredSources` ran during boot), so `localEndpoint()`
 * returns the real bound port. If it throws, the gateway never bound (e.g. its
 * listen failed), the daemon must **not** fall back to the configured-`listen`
 * URL: auto-attach is involuntary, and recording a base URL for a port nothing
 * bound would point clients at a dead endpoint. Instead `endpoint` stays
 * undefined and the attach handler's `perform()` guard keeps gateway-backed
 * clients inert this pass (attaching once the gateway is proven-bound on a
 * later boot). Endpoint-free clients can still attach. Manual
 * `hyp attach`/`init` keep the configured-`listen` fallback: there the user
 * asked explicitly (`core_commands.js`).
 *
 * @param {{ boot: BootKernelResult, fileLog: ReturnType<typeof openDaemonLog> }} args
 * @returns {{ clientDescriptors: Map<string, ClientDescriptor>, clients: ClientRegistry | undefined, endpoint: string | undefined }}
 * @ref LLP 0045#part-1-the-client-seam-in-the-reconcile-context [implements]: clientDescriptors and the intrinsic client registry always reach reconciliation; only gateway-backed attaches require the separately proven live endpoint
 */
function resolveClientActionSeam({ boot, fileLog }) {
  const clientDescriptors = boot.clientDescriptors
  let clients = boot.runtime.clients
  /** @type {string | undefined} */
  let endpoint

  if (boot.runtime.capabilities.has('hypaware.ai-gateway', '^2.0.0')) {
    const gateway = /** @type {AiGatewayCapability} */ (
      boot.runtime.capabilities.require('hyp-core', 'hypaware.ai-gateway', '^2.0.0')
    )
    clients ??= gateway
    try {
      endpoint = gateway.localEndpoint()
    } catch {
      // The gateway never bound (e.g. its listen failed). Unlike manual
      // `hyp attach`, the daemon does NOT fall back to the configured-`listen`
      // URL: auto-attach must never record a base URL for an unbound port.
      // Leave `endpoint` undefined; the handler stays inert until a later boot
      // observes a proven-bound gateway.
      endpoint = undefined
    }
    if (!endpoint) {
      fileLog.warn('daemon.attach_endpoint_unresolved', {
        hyp_reason: 'no_bound_local_endpoint',
      })
    }
  }

  return { clientDescriptors, clients, endpoint }
}

/**
 * @param {number|undefined} value
 * @returns {number}
 */
function clampTickInterval(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TICK_INTERVAL_MS
  if (value <= 0) return 0
  return Math.max(value, MIN_TICK_INTERVAL_MS)
}

/**
 * Turn a raw source-start error into an operator-actionable message.
 * The common failure is a port collision (EADDRINUSE): a second
 * HypAware daemon or an unrelated service already holds the gateway
 * port. The bare Node string ("listen EADDRINUSE ... 127.0.0.1:8787")
 * doesn't say what to do, so this appends the remedy.
 *
 * @param {unknown} err
 * @param {string} source
 * @returns {string}
 */
function describeSourceStartError(err, source) {
  const base = err instanceof Error ? err.message : String(err)
  if (/EADDRINUSE/.test(base)) {
    const addr = base.match(/[\d.]+:\d+/)?.[0] ?? 'its configured address'
    return `${base}. Source '${source}' could not bind ${addr}; another process (a second HypAware daemon or an unrelated service) already holds it. Stop that process or change the listen address, then restart the daemon.`
  }
  return base
}

/**
 * Start every registered source that has not auto-started during
 * `activate()`. Returns one snapshot per source (including the
 * already-started ones) so the status file lists everything the
 * operator expects to see. Exported so the identity guard below can be pinned
 * by a test: what it refuses never reaches the status file.
 *
 * @param {{ runtime: KernelRuntime, log: ReturnType<typeof getLogger>, fileLog: ReturnType<typeof openDaemonLog> }} args
 * @returns {Promise<SourceSnapshot[]>}
 */
async function startConfiguredSources({ runtime, log, fileLog }) {
  /** @type {SourceSnapshot[]} */
  const snapshots = []
  for (const contribution of runtime.sources.list()) {
    // One guarded read of the identity for the whole iteration: every use
    // below drives or labels a source by it, and a per-use read lets them
    // disagree (issue #1535).
    const identity = readSourceIdentity(runtime.sources, contribution)
    if (!identity.registered) {
      fileLog.warn('daemon.source_identity_unreadable', {
        [Attr.COMPONENT]: 'daemon',
        [Attr.OPERATION]: 'daemon.start_sources',
        [Attr.ERROR_KIND]: 'unregistered_source_name',
        status: 'skipped',
        source: identity.name,
        plugin: identity.plugin,
        message: 'source could not be read back to the name it registered under; not started',
      })
      continue
    }
    const { name, plugin } = identity
    const existing = runtime.sources.started(name)
    if (existing) {
      const reported = await safeStatus(runtime, name, fileLog)
      snapshots.push({
        name,
        plugin,
        state: 'started',
        details: reported.details,
        health: reported.health,
      })
      log.info('daemon.source_already_started', {
        [Attr.PLUGIN]: plugin,
        hyp_source: name,
      })
      continue
    }
    // The plugin the kernel recorded as registering this source, with no
    // fallback to `identity.plugin` when a registry that records registrars
    // recorded none. `identity.plugin` is the right label for a row and the
    // wrong key for this lookup: it degrades to the contribution's own claim,
    // and this daemon boots its own kernel, where every registration reaches
    // the registry through a plugin's `ctx.sources` facade and is bracketed. A
    // source nobody is recorded as having registered took its key out of band
    // and wrote the `plugin` it carries, so falling back to it asks the one
    // party who should not choose which context, config slice, paths and
    // capability handles the source starts under (issue #1944, the same
    // refusal `runGatewayDaemon` makes for #1551).
    //
    // A registry with no `ownerOf` at all is read as before, the way the
    // facade calls one with no `registeringAs` as before: a host driving its
    // own registry through `hypaware/integration` records no registrar for
    // anything, so there is no binding to defeat. The empty string is not asked
    // of the context map either: no manifest can carry it as a name.
    const owner = typeof runtime.sources.ownerOf === 'function'
      ? runtime.sources.ownerOf(name)
      : plugin
    const ctx = typeof owner === 'string' && owner !== '' ? runtime.activationContexts.get(owner) : undefined
    if (!ctx) {
      const message = owner === undefined
        ? `no registering plugin recorded for source '${name}'`
        : `no activation context recorded for plugin '${owner}'`
      fileLog.error('daemon.source_start_failed', {
        source: name,
        plugin,
        message,
      })
      snapshots.push({
        name,
        plugin,
        state: 'failed',
        error: message,
      })
      continue
    }
    try {
      await runtime.sources.start(name, ctx)
      const reported = await safeStatus(runtime, name, fileLog)
      snapshots.push({
        name,
        plugin,
        state: 'started',
        details: reported.details,
        health: reported.health,
      })
    } catch (err) {
      const message = describeSourceStartError(err, name)
      // A listener source (the OTLP receiver) that lost its port: name the
      // port and, best-effort, its holder, the same one bounded probe the
      // gateway's own boot failure makes.
      const inUse = addressInUse(err)
      const owner = inUse && inUse.port > 0 ? await probePortOwner(inUse.port, { host: inUse.host }) : undefined
      fileLog.error('daemon.source_start_failed', {
        source: name,
        plugin,
        message,
        ...(inUse
          ? { error_kind: 'port_in_use', port: inUse.port || undefined, owner_pid: owner?.pid, owner_executable: owner?.executable }
          : {}),
      })
      snapshots.push({
        name,
        plugin,
        state: 'failed',
        error: message,
      })
    }
  }
  return snapshots
}

/**
 * Close every materialized sink instance. The central plugin's config
 * pull loop stops in its `close()` (identity refresh is lazy and has
 * no timer), so shutdown must reach it even though sinks have no
 * started/stopped lifecycle of their own.
 *
 * @param {{ runtime: KernelRuntime, fileLog: ReturnType<typeof openDaemonLog> }} args
 */
async function closeAllSinks({ runtime, fileLog }) {
  try {
    await runtime.sinks.closeAll()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    fileLog.error('daemon.sink_close_failed', { message })
  }
}

/**
 * Stop every started source. Returns the list of names that failed
 * so the daemon can surface them as warnings on the final status
 * snapshot.
 *
 * @param {{ runtime: KernelRuntime, fileLog: ReturnType<typeof openDaemonLog> }} args
 */
async function stopAllSources({ runtime, fileLog }) {
  /** @type {Array<{ name: string, message: string }>} */
  const errors = []
  for (const { name } of runtime.sources.listStarted()) {
    try {
      await runtime.sources.stop(name)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      fileLog.error('daemon.source_stop_failed', { source: name, message })
      errors.push({ name, message })
    }
  }
  return errors
}

/**
 * Read a started source's own report for the boot snapshot.
 *
 * `status()` is plugin code, and resolving an answer is not the same as being
 * able to read one: a plugin is free to compute any field in a getter. The
 * answer is therefore taken apart *here*, inside the same try that already
 * contains the plugin's promise, and every field the caller reads off the
 * result is one the kernel built - the shape `probeSourceStatus` uses on the
 * tick path, so a reader does not have to remember which of the two is the
 * safe one (issue #1504), `details` copied out of the plugin's object here
 * rather than serialized out of it later (issue #1505).
 *
 * Answering at all is no more guaranteed than answering readably, so the
 * plugin's promise is raced against the same bound the tick uses: an unbounded
 * wait here is a daemon that never starts (issue #1508). A probe that times
 * out is a probe that failed, and takes the path below with it.
 *
 * A probe that fails says nothing about liveness, so nothing here does: the
 * source is left running and its snapshot carries no details and no health,
 * rather than the `failed` that every later tick would skip for the daemon's
 * life. The failure is logged under the tick's event, once, boot being a
 * single probe per source.
 *
 * @param {KernelRuntime} runtime
 * @param {string} name
 * @param {ReturnType<typeof openDaemonLog>} fileLog
 * @returns {Promise<{ details: object | undefined, health: SourceHealth | undefined }>}
 * @ref LLP 0394#health-rides-beside-state [implements]: a boot probe that cannot be read records no health, rather than failing the source
 */
async function safeStatus(runtime, name, fileLog) {
  try {
    const answer = /** @type {SourceStatus | null | undefined} */ (await withStatusTimeout(runtime.sources.status(name), { keepAlive: true }))
    return { details: reportedDetails(answer), health: sourceHealth(answer) }
  } catch (err) {
    fileLog.warn('daemon.source_status_failed', {
      hyp_source: name,
      message: err instanceof Error ? err.message : String(err),
      error_kind: 'source_status_probe',
    })
    return { details: undefined, health: undefined }
  }
}

/**
 * The boot's starting sink snapshots: the `lastSuccessAt` stamps the previous
 * daemon left in `status.json`, and nothing else. `lastTickAt` is deliberately
 * dropped, since it is what says *this* daemon has ticked. Best effort, because
 * a boot is not the place to fail on a state file: an absent, truncated or
 * hostile snapshot yields no stamps, and a row without a parseable one is
 * skipped, so a garbled file can lose recovery evidence but never invent it.
 * `readStatusFile` validates only that it read an object, hence the row guards.
 * A row for an instance this boot does not register is kept only while the
 * effective config still names the destination: `collectSinkSnapshots` emits
 * those alongside the live handles, and drops the rest.
 *
 * @param {string} stateRoot
 * @returns {Map<string, SinkSnapshot>}
 */
function recoverSinkSnapshots(stateRoot) {
  /** @type {Map<string, SinkSnapshot>} */
  const out = new Map()
  /** @type {DaemonStatus | null} */
  let prior = null
  try {
    prior = readStatusFile(stateRoot)
  } catch {
    return out
  }
  if (!prior || !Array.isArray(prior.sinks)) return out
  for (const row of prior.sinks) {
    if (!row || typeof row !== 'object') continue
    if (typeof row.instance !== 'string' || row.instance === '') continue
    if (typeof row.lastSuccessAt !== 'string' || !Number.isFinite(Date.parse(row.lastSuccessAt))) continue
    out.set(row.instance, { instance: row.instance, plugin: '', kind: '', lastSuccessAt: row.lastSuccessAt })
  }
  return out
}

/**
 * Build a snapshot row per registered sink instance, then one more per
 * `retain` instance that registered nothing but has a recovered row. The
 * kernel sink driver doesn't surface failure / next-tick fields, so those stay
 * `undefined`.
 *
 * `retain` keeps a recorded success from dying with the boot that did not
 * register its destination (issue #2359): omitted, the live handles alone are
 * emitted and every recovered stamp they do not account for is erased, so the
 * daemon passes its configured sink instances.
 *
 * @param {{ runtime: KernelRuntime, sinkSnapshots: Map<string, SinkSnapshot>, retain?: Set<string> }} args
 * @returns {SinkSnapshot[]}
 */
function collectSinkSnapshots({ runtime, sinkSnapshots, retain }) {
  /** @type {SinkSnapshot[]} */
  const out = []
  /** @type {Set<string>} */
  const live = new Set()
  for (const handle of runtime.sinks.listHandles()) {
    // The registry's key, not the handle's own `instanceName`: this runs on
    // every tick and outside the tick's `.catch`, so an owner's accessor on
    // the name stopped the daemon's `status.sinks` write once a minute
    // (issue #1976). `plugin` and `kind` below are the same kind of live
    // property, still read off the handle, so that outage is narrowed here
    // and not yet closed (issue #2059).
    const instance = sinkInstanceName(handle)
    live.add(instance)
    const existing = sinkSnapshots.get(instance) ?? {
      instance,
      plugin: handle.plugin,
      kind: handle.kind,
    }
    existing.plugin = handle.plugin
    existing.kind = handle.kind
    sinkSnapshots.set(instance, existing)
    out.push({ ...existing })
  }
  // Only an instance `recoverSinkSnapshots` found a usable stamp for has a row
  // to carry, so a configured destination that never succeeded stays that way.
  for (const instance of retain ?? []) {
    if (live.has(instance)) continue
    const existing = sinkSnapshots.get(instance)
    if (existing) out.push({ ...existing })
  }
  return out
}

// The stop window lives in `service_ops.js` so the launchd unload poll can
// spend the same one without importing the kernel. Re-exported because every
// caller, and the test that pins it against the telemetry ceiling, reads it
// from here.
export { DAEMON_STOP_TIMEOUT_MS }

/**
 * `hyp daemon stop` helper. Reads the PID file, requests an orderly stop,
 * and waits (up to `timeoutMs`) for the process itself to go away, then
 * clears the PID file on its behalf. Returns the resulting state for the
 * command body to render.
 *
 * The request transport is per-platform: POSIX sends SIGTERM (the proven
 * path, and what the service managers speak regardless); win32 writes a
 * `stop.request` control file instead, because a cross-process SIGTERM
 * there is `TerminateProcess` - a hard kill that skips the shutdown path,
 * leaves the PID file stale, and drops unflushed log lines.
 *
 * @ref LLP 0300#posix-keeps-signals [implements]: only win32 routes through the file channel
 * @param {{ stateRoot: string, timeoutMs?: number, pollIntervalMs?: number, platform?: NodeJS.Platform, log?: { warn(event: string, fields?: Record<string, unknown>): void } }} args
 * @returns {Promise<'stopped'|'not_running'|'timed_out'>}
 */
export async function requestDaemonStop({
  stateRoot,
  timeoutMs = DAEMON_STOP_TIMEOUT_MS,
  pollIntervalMs = 50,
  platform = process.platform,
  log,
}) {
  const entry = readPidFile(stateRoot)
  if (!entry || !processIsAlive(entry.pid)) {
    if (entry) clearStalePidFile(stateRoot)
    // A gateway that is already gone is what a hard kill leaves behind, so
    // this is the arm of #2288 that actually accumulates: the child it
    // supervised went with it and its pid file below `processing/` is
    // stranded, on the same guard as every other clear here.
    clearStalePidFile(processingStateRoot(stateRoot))
    return 'not_running'
  }
  if (platform === 'win32') {
    writeControlRequest(stateRoot, 'stop', log)
  } else {
    try {
      process.kill(entry.pid, 'SIGTERM')
    } catch (err) {
      const code = err && /** @type {NodeJS.ErrnoException} */ (err).code
      if (code === 'ESRCH') {
        clearStalePidFile(stateRoot)
        clearStalePidFile(processingStateRoot(stateRoot))
        return 'not_running'
      }
      throw err
    }
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processIsAlive(entry.pid)) {
      clearStalePidFile(stateRoot)
      // The supervised processing child dies with the gateway that spawned it
      // and leaves its own pid file below `processing/` behind whenever it got
      // no shutdown to run (#2288). Reconciled rather than deleted: that pid
      // may be one a restarted child is still holding.
      clearStalePidFile(processingStateRoot(stateRoot))
      return 'stopped'
    }
    await sleep(pollIntervalMs)
  }
  return 'timed_out'
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export {
  collectSinkSnapshots,
  pidFilePath,
  recoverSinkSnapshots,
  statusFilePath,
  resolveClientActionSeam,
  startConfiguredSources,
  withStatusTimeout,
}
