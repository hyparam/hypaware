// @ts-check

import { fork } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { bootKernel } from '../runtime/boot.js'
import { cacheTablePath } from '../cache/paths.js'
import { claimPartitionMutation, isPartitionMutationBusy } from '../util/mutation_guard.js'
import { installObservability } from '../observability/index.js'
import { readObservabilityEnv } from '../observability/env.js'
import { clearPidFile, isDaemonProcess, processIsAlive, readPidFile, writePidFile } from './pid.js'
import { cacheRootOf, pidFilePath, processingStateRoot, processingSupervisorDir, settleStateLayout, stateRootOf } from '../runtime/paths.js'
import { DAEMON_HEARTBEAT_STALE_MS, daemonHeartbeatAgeMs, readStatusFile, writeStatusFile } from './status.js'
import { clearControlRequests, watchControlRequests, writeControlRequest } from './control.js'
import { BOOT_FAILED_WARNING_PREFIX, recordFailedPlugins, recordUnloadableManifests } from './boot_failure.js'
import { openDaemonLog } from './logs.js'
import { versionBootedBefore } from '../update/self_update.js'
import { addressInUse, describePortOwner, probePortOwner } from './port_owner.js'

/**
 * @import { ChildProcess } from 'node:child_process'
 * @import { BootKernelResult } from '../../../src/core/runtime/types.js'
 * @import { ExtendedQueryStorageService } from '../../../src/core/cache/types.js'
 * @import { DaemonStatus, FailedPluginSnapshot, PidFileEntry, RunDaemonOptions, SourceSnapshot } from '../../../src/core/daemon/types.js'
 */

const PROCESSOR_ENTRY = fileURLToPath(new URL('./processor.js', import.meta.url))
// Resolved as a URL and dynamically imported (never a static specifier) so the
// declaration build's `rootDir: src` never has to contain plugin-workspace
// code, matching the kernel's existing entrypoint-only loader (../runtime/loader.js).
const PROCESS_TRANSPORT_ENTRY = new URL('../../../hypaware-core/plugins-workspace/ai-gateway/src/process_transport.js', import.meta.url).href
const RESTART_DELAY_MS = 1000
// `hyp status` dates the last write as `healthyAt + uptimeMs` against a
// five-minute staleness window, so the status file has to keep being re-dated
// even when nothing changed - but only on this cadence, not on every recompute.
const STATUS_HEARTBEAT_MS = 30_000
// The proxy's stop grace plus time for the turns it cut to settle, and still
// inside the CLI's stop wait with the telemetry close after it.
// @ref LLP 0520#window [implements]: grace, settlement, then the forced exit, all inside the stop window
export const STOP_DEADLINE_MS = 8_000
/**
 * How long a supervised daemon whose boot found its port taken holds its
 * failed process before exiting into the service manager's relaunch, so a
 * conflict that persists costs one boot a minute rather than one every few
 * seconds (issue #137).
 */
export const BIND_RETRY_INTERVAL_MS = 60_000
const BIND_RETRY_SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT'])

/**
 * Claim `stateRoot` for this daemon: refuse while another daemon holds it,
 * otherwise consume stale control requests and write this daemon's pid file.
 * The check and the write share one guard, so two starts that both find a
 * stale file cannot both pass. A pid file naming a live process is stale only
 * when that process's command line shows it is not a daemon (pid reuse after
 * an unclean shutdown, #2583), or when it names this process, which has not
 * written one yet. The holder is never signalled.
 *
 * @ref LLP 0515#claim [implements]: check and replace the pid file under one guard, so two starts cannot both pass
 * @param {string} stateRoot
 * @param {string} processingControlRoot
 * @param {PidFileEntry} entry
 */
export function claimDaemonStart(stateRoot, processingControlRoot, entry) {
  const pidFile = pidFilePath(stateRoot)
  /** @type {() => void} */
  let release
  try {
    release = claimPartitionMutation(pidFile)
  } catch (err) {
    if (!isPartitionMutationBusy(err)) throw err
    throw new Error(`daemon start already in progress, or its claim is unverifiable (${path.join(path.dirname(pidFile), `.${path.basename(pidFile)}.mutation-lock`)})`)
  }
  try {
    const previous = readPidFile(stateRoot)
    // @ref LLP 0515#identity [implements]: a live pid is the daemon unless its command line shows otherwise
    if (previous && previous.pid !== entry.pid && processIsAlive(previous.pid) && isDaemonProcess(previous.pid) !== false) {
      throw new Error(`daemon already running (pid=${previous.pid})`)
    }
    const stale = clearControlRequests(stateRoot)
    const staleProcessing = clearControlRequests(processingControlRoot)
    writePidFile(stateRoot, entry)
    return { stale, staleProcessing }
  } finally {
    release()
  }
}

/**
 * The installed service owns the gateway; all kernel background work runs in
 * a child with a separate heap. An abnormal child exit restarts only the child.
 * A deliberate config/code restart (75) still replaces the whole service.
 * @ref LLP 0038#implemented-boundary [implements]: processor failure cannot close gateway sockets or reset its session opt-outs
 * @param {RunDaemonOptions} [opts]
 */
export async function runGatewayDaemon(opts = {}) {
  const env = opts.env ?? process.env
  const hypHome = opts.hypHome ?? readObservabilityEnv(env).hypHome
  const stateRoot = stateRootOf(hypHome)
  const processingRoot = processingStateRoot(stateRoot)
  const processingControlRoot = processingSupervisorDir(stateRoot)
  const cacheRoot = cacheRootOf(stateRoot)
  const startedAt = new Date().toISOString()
  const runId = opts.runId ?? `gateway-${process.pid}-${Date.now()}`
  installObservability()
  const { stale, staleProcessing } = claimDaemonStart(stateRoot, processingControlRoot, { pid: process.pid, startedAt, runId, mode: 'foreground' })
  const log = openDaemonLog({ stateRoot, runId, mode: 'foreground' })
  // The pid file is ours and neither this kernel nor the child has opened a
  // cold file yet, so this is the one moment the files can move.
  // @ref LLP 0557#the-move-waits-for-a-good-boot [implements]: the gateway decides the layout for itself and its child
  settleStateLayout(stateRoot, { daemon: true, bootedBefore: versionBootedBefore(stateRoot), log })
  /** @type {ChildProcess | undefined} */
  let child
  /** @type {BootKernelResult | undefined} */
  let boot
  // Routing contributors activate here as well as in the child, over a storage
  // proxy that refuses cache access, so a plugin can fail here and nowhere else.
  /** @type {FailedPluginSnapshot[]} */
  let gatewayFailedPlugins = []
  /** @type {NodeJS.Timeout | undefined} */
  let restartTimer
  /** @type {NodeJS.Timeout | undefined} */
  let heartbeat
  /** @type {ReturnType<typeof watchControlRequests> | undefined} */
  let controls
  /** @type {ReturnType<typeof watchControlRequests> | undefined} */
  let processingControls
  /** @type {NodeJS.Timeout | undefined} */
  let processingStopTimer
  // The child `restartProcessing` asked to stop. Its exit is a requested
  // restart, not a crash, so it must not reach the crash count or the log
  // at error level.
  /** @type {ChildProcess | undefined} */
  let restartRequested
  let stopping = false
  let refreshing = false
  let restarts = 0
  let spawns = 0
  /** @type {{ code: number | null, signal: string | null, at: string } | undefined} */
  let lastExit
  let failureStreak = 0
  let lastStatusShape = ''
  let lastStatusWriteMs = 0
  /** @type {(code: number) => void} */
  let resolveDone = () => {}
  const done = new Promise(resolve => { resolveDone = resolve })
  /** @type {DaemonStatus} */
  const status = { state: 'starting', pid: process.pid, startedAt, healthyAt: startedAt, uptimeMs: 0, runId, mode: 'foreground', sources: [], sinks: [] }
  const { createCaptureSender, setGatewayProcessTransport } = await import(PROCESS_TRANSPORT_ENTRY)
  const { mergeCaptureOutcomes } = await import(new URL('../../../hypaware-core/plugins-workspace/ai-gateway/src/entrypoint_activity.js', import.meta.url).href)
  const sender = createCaptureSender({ getChild: () => child, log })
  setGatewayProcessTransport({ role: 'gateway', ...sender })

  // A forwarder can register dataset contracts, but cannot read, append or
  // flush the cache, even if a future capture path accidentally asks it to.
  const storage = /** @type {ExtendedQueryStorageService} */ (new Proxy({
    cacheRoot,
    /** @param {string} dataset @param {string[]} segments */
    cacheTablePath: (dataset, segments) => cacheTablePath(cacheRoot, dataset, segments),
  }, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key)
      return () => { throw new Error(`gateway process cannot access storage.${String(key)}`) }
    },
  }))

  writeStatusFile(stateRoot, status)
  log.info('gateway.starting')

  /** @returns {Promise<SourceSnapshot | undefined>} */
  async function gatewaySnapshot() {
    if (!boot?.runtime.sources.get('ai-gateway')) return undefined
    const sourceStatus = await boot.runtime.sources.status('ai-gateway')
    return { name: 'ai-gateway', plugin: '@hypaware/ai-gateway', state: 'started', details: sourceStatus?.details }
  }

  async function refreshStatus() {
    if (refreshing || stopping) return
    refreshing = true
    try {
      const gateway = await gatewaySnapshot()
      /** @type {DaemonStatus | null} */
      let processor = null
      try { processor = readStatusFile(processingRoot) } catch { /* incomplete/unreadable child status is not ready */ }
      const matches = !!child?.pid && processor?.pid === child.pid
      // Derived exactly as `hyp status` derives it (LLP 0348), so the two can
      // never disagree about whether the child stopped ticking.
      const heartbeatAgeMs = matches ? daemonHeartbeatAgeMs(processor, Date.now()) : null
      const fresh = heartbeatAgeMs !== null && heartbeatAgeMs < DAEMON_HEARTBEAT_STALE_MS
      const ready = Boolean(fresh && processor?.state === 'healthy')
      status.state = ready ? 'healthy' : 'degraded'
      status.uptimeMs = Date.now() - Date.parse(startedAt)
      const sources = matches ? processor?.sources ?? [] : []
      status.sources = sources.filter(s => s.name !== 'ai-gateway').map(s => fresh ? s : { ...s, state: /** @type {const} */ ('failed'), error: 'processing daemon unavailable' })
      if (gateway) {
        const recorded = sources.find(s => s.name === 'ai-gateway')
        // Only the gateway proves the bound endpoint and live ignore set.
        const recordedDetails = /** @type {Record<string, unknown>} */ (recorded?.details ?? {})
        const liveDetails = /** @type {Record<string, unknown>} */ (gateway.details ?? {})
        gateway.details = { ...recordedDetails, ...liveDetails, recent_entrypoints: recordedDetails.recent_entrypoints ?? [], capture_outcomes: mergeCaptureOutcomes(recordedDetails.capture_outcomes, liveDetails.capture_outcomes) }
        status.sources.unshift(gateway)
      }
      status.sinks = matches ? processor?.sinks ?? [] : []
      status.maintenance = matches ? processor?.maintenance : undefined
      // Both processes activate plugins and this aggregate is the one file
      // `hyp status` reads, so it carries what either of them could not
      // activate, deduped: a plugin that throws in both is one broken plugin.
      // The child's list is read the way every borrowed field here is, since
      // `readStatusFile` validates only "is an object".
      const reported = matches && Array.isArray(processor?.failedPlugins) ? processor.failedPlugins : []
      const failedByName = new Map([...gatewayFailedPlugins, ...reported]
        .filter(failed => !!failed && typeof failed.name === 'string')
        .map(failed => [failed.name, failed]))
      status.failedPlugins = failedByName.size > 0 ? [...failedByName.values()] : undefined
      status.warnings = [...(matches ? processor?.warnings ?? [] : []), ...(!ready ? ['processing_unavailable: gateway forwarding remains available; recording and background work may be delayed or lost'] : [])]
      status.processes = { gateway: { pid: process.pid, state: gateway ? 'healthy' : 'disabled' }, processing: { pid: child?.pid, state: ready ? 'healthy' : 'degraded', restarts, ...(lastExit ? { lastExit } : {}) } }
      status.configPath = boot?.configPath ?? undefined
      // The aggregate is recomputed every tick so `snapshot()` and a child
      // transition stay immediately observable, but rewriting an unchanged file
      // once a second is ~86k idle disk writes a day on a daemon that runs for
      // weeks. Write on a real change, or on the heartbeat cadence.
      const shape = JSON.stringify([status.state, status.sources, status.sinks, status.maintenance, status.failedPlugins, status.warnings, status.processes, status.configPath])
      const nowMs = Date.now()
      if (shape !== lastStatusShape || nowMs - lastStatusWriteMs >= STATUS_HEARTBEAT_MS) {
        lastStatusShape = shape
        lastStatusWriteMs = nowMs
        writeStatusFile(stateRoot, status)
      }
    } catch (error) {
      log.warn('gateway.status_failed', { message: String(error) })
    } finally { refreshing = false }
  }

  function spawnProcessor() {
    if (stopping) return
    sender.reset()
    const spawnedAt = Date.now()
    const spawn = spawns++
    const next = fork(PROCESSOR_ENTRY, [], {
      env: { ...env, HYP_HOME: hypHome },
      serialization: 'advanced',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      // A test runner's --test/--input-type flags are not child entry flags.
      execArgv: opts.processingExecArgv ?? process.execArgv.filter(arg => !arg.startsWith('--test') && !arg.startsWith('--input-type')),
    })
    child = next
    next.on('message', sender.message)
    next.on('disconnect', () => { if (child === next) sender.reset() })
    next.on('error', error => log.warn('processing.spawn_failed', { message: error.message }))
    next.on('exit', (code, signal) => {
      if (child !== next) return
      child = undefined
      clearTimeout(processingStopTimer)
      processingStopTimer = undefined
      sender.reset()
      const requested = restartRequested === next
      if (requested) restartRequested = undefined
      if (stopping || code === 75 || requested) log.warn('processing.exited', { code, signal, gateway_pid: process.pid })
      if (stopping) return
      if (code === 75) { void stop(75); return }
      if (!requested) {
        // Anything else is a crash (an OOM aborts with SIGABRT). Logged as an
        // error so `hyp status` counts it, and kept for `hyp daemon status`:
        // the 1 s restart otherwise hides a crash loop entirely.
        log.error('processing.exited', { code, signal, gateway_pid: process.pid, restarts: restarts + 1 })
        lastExit = { code, signal, at: new Date().toISOString() }
        restarts++
      }
      if (Date.now() - spawnedAt >= 60_000) failureStreak = 0
      const delayMs = Math.min(30_000, RESTART_DELAY_MS * 2 ** Math.min(failureStreak++, 5))
      log.info('processing.restart_scheduled', { delay_ms: delayMs, restarts })
      restartTimer = setTimeout(spawnProcessor, delayMs)
      void refreshStatus()
    })
    void gatewaySnapshot().then(snapshot => {
      const details = /** @type {{ host?: string, port?: number, recording_generation?: string } | undefined} */ (snapshot?.details)
      const host = details?.host
      const port = details?.port
      next.send({ type: 'processing.start', recordingGeneration: details?.recording_generation, hypHome, configPath: opts.configPath, runtimeStateRoot: processingRoot, runId: `${runId}-processing-${spawn}`, tickIntervalMs: opts.tickIntervalMs, endpoint: host && port ? { host, port } : undefined }, error => {
        if (error) log.warn('processing.start_failed', { message: error.message })
      })
    }).catch(error => { log.warn('processing.start_failed', { message: String(error) }); next.kill() })
    log.info('processing.spawned', { processing_pid: next.pid, gateway_pid: process.pid, restarts })
  }

  function restartProcessing() {
    if (stopping || processingStopTimer || !child) return
    const target = child
    restartRequested = target
    log.info('processing.restart_requested', { processing_pid: target.pid })
    // This watcher lives in the gateway, so a blocked processing event loop
    // cannot prevent its own replacement. Always target this specific child.
    processingStopTimer = setTimeout(() => {
      if (child === target) target.kill('SIGKILL')
    }, STOP_DEADLINE_MS)
    if (target.connected) target.send({ type: 'processing.stop' }, () => {})
  }

  /**
   * @param {number} [code]
   * @param {string} [bootFailure] The message of a boot that threw, when this
   *   is the unwind of a boot rather than a stop anyone asked for.
   */
  async function stop(code = 0, bootFailure) {
    if (stopping) return done
    stopping = true
    clearTimeout(restartTimer)
    clearTimeout(processingStopTimer)
    clearInterval(heartbeat)
    controls?.close()
    processingControls?.close()
    process.off('SIGTERM', onStop)
    process.off('SIGINT', onStop)
    process.off('SIGHUP', onReload)
    status.state = 'stopping'
    writeStatusFile(stateRoot, status)
    log.info('gateway.stopping', { code })
    // Bound the complete stop, including a client that never ends its stream.
    // The `process.exit` is the installed service's own ending, so it is
    // withheld from a caller that does not own this process:
    // `installSignalHandlers: false` already says so, and inside `node --test`
    // that exit ends the worker mid-file, dropping every later test in it
    // while the run still reports green (#1531). The SIGKILL the deadline
    // exists for happens either way.
    // @ref LLP 0038#lifecycle-and-operator-behavior [implements]: a stuck child or an open stream cannot strand the stop
    /** @type {NodeJS.Timeout | undefined} */
    let lastResort
    const deadline = setTimeout(() => {
      child?.kill('SIGKILL')
      if (opts.installSignalHandlers === false) return
      // A run that relaunches itself on 75 needs this stop to finish, not to
      // exit: the kill releases the wait on the child, so the stop completes
      // and the relaunch follows. The exit stays, one window later, for a stop
      // that is stuck in this process as well.
      // @ref LLP 0529#deadline [implements]: past the deadline a self-relaunching run kills the child and finishes the stop instead of exiting
      if (opts.relaunchesOnRestart) {
        lastResort = setTimeout(() => process.exit(code), STOP_DEADLINE_MS)
        lastResort.unref()
        return
      }
      process.exit(code)
    }, STOP_DEADLINE_MS)
    deadline.unref()
    const stoppedChild = child
      ? new Promise(resolve => child?.once('exit', resolve))
      : Promise.resolve()
    try {
      try {
        // The listener stops while the child is still receiving, so the turns
        // it cuts reach the child as finished captures. Resetting the sender
        // or stopping the child first discards every one of them (#610).
        await boot?.runtime.sources.stop('ai-gateway')
      } catch (error) {
        // Onto the gateway's own log, so a stop that failed is counted by
        // `recent_errors` rather than reaching only an unhandled rejection.
        log.error('gateway.source_stop_failed', { message: error instanceof Error ? error.message : String(error) })
        throw error
      } finally {
        // In a `finally`, never after the line above: the child holds the half
        // of the daemon that captures, and the deadline the outer `finally` is
        // about to clear is the only thing that guarantees it dies. A source
        // stop that rejects past this wait leaves an unsupervised
        // `processor.js` on the same `HYP_HOME`, behind a snapshot that reads
        // `stopped` (#1531).
        sender.reset()
        if (child?.connected) child.send({ type: 'processing.stop' }, () => {})
        await stoppedChild
      }
    } finally {
      clearTimeout(deadline)
      clearTimeout(lastResort)
      setGatewayProcessTransport(undefined)
      // `stopped` is the record that a shutdown completed, and a boot that
      // threw never served, so writing it here reads a relaunch loop as the
      // operator's own `hyp daemon stop` (#1501). A failed boot takes the
      // shape `runDaemon` persists for one instead, which `hyp status` and the
      // self-updater's stuck-boot re-probe both already read.
      // @ref LLP 0383#the-signal-is-the-daemons-last-state [constrained-by]: only a shutdown that ran may write `stopped`, so a boot that threw writes the failure instead
      status.state = bootFailure ? 'degraded' : 'stopped'
      status.sources = status.sources.map(source => ({ ...source, state: 'stopped' }))
      if (status.processes) {
        status.processes.gateway.state = 'stopped'
        status.processes.processing.state = 'stopped'
      }
      if (bootFailure) status.warnings = [`${BOOT_FAILED_WARNING_PREFIX}: ${bootFailure}`]
      else status.stoppedAt = new Date().toISOString()
      writeStatusFile(stateRoot, status)
      clearPidFile(stateRoot)
      log.info('gateway.stopped', { code })
      await log.close()
      resolveDone(code)
    }
    return code
  }
  const onStop = () => { void stop() }
  // Reload is explicitly service-wide; a processor crash is not a reload.
  const onReload = () => { void stop(75) }

  try {
    boot = await bootKernel({ hypHome, configPath: opts.configPath, env, runId, mode: 'daemon', bootProfile: 'gateway', storage })
    gatewayFailedPlugins = recordFailedPlugins({ activations: boot.activations, unsatisfied: boot.unsatisfiedRequirements, log })
    // Recorded here alone, and not aggregated from the child the way
    // `failedPlugins` is, because this door is profile-independent: the
    // manifest walk runs before `selectBootPlugins` and over the same
    // `hypHome` in both processes, so the child could only report the identical
    // set back (issue #1576). `refreshStatus` mutates `status` field by field
    // and persists it, so the first tick carries this one.
    const unloadable = recordUnloadableManifests({ unloadableManifests: boot.unloadableManifests, log })
    if (unloadable.length > 0) status.unloadableManifests = unloadable
    const source = boot.runtime.sources.get('ai-gateway')
    if (!source && boot.config?.plugins?.some(plugin => plugin.name === '@hypaware/ai-gateway' && plugin.enabled !== false)) {
      // With the reason, so an activation that failed on a taken port is
      // classified (and paced) the same as a start that did.
      const reason = gatewayFailedPlugins.find(failed => failed.name === '@hypaware/ai-gateway')?.message
      throw new Error(`configured gateway failed to activate${reason ? `: ${reason}` : ''}`)
    }
    if (source) {
      // The plugin the kernel recorded as registering the source, never
      // `source.plugin`: that is a live read of a property on a contribution
      // the registry stores by reference, and it picks the context the source
      // starts under, so a neighbour redefining it after registration hands the
      // real gateway source its own config slice, paths, logger, capability
      // handles and permission context (#1551).
      //
      // With no fallback to the claim when the registry recorded no owner. In
      // this process there is nothing an unowned `ai-gateway` can be but a
      // contribution that took the key out of band: `runGatewayDaemon` boots
      // its own kernel, and every registration in it reaches the registry
      // through a plugin's `ctx.sources` facade, which brackets the call so
      // the owner is recorded. A contribution that got the key any other way
      // wrote the `plugin` it carries, so falling back to it asks the one
      // party who should not choose which context the gateway source starts
      // under. Refusing costs a gateway that was already not the registered
      // one, and says so.
      const owner = boot.runtime.sources.ownerOf('ai-gateway')
      const ctx = owner === undefined ? undefined : boot.runtime.activationContexts?.get(owner)
      if (!ctx) throw new Error('gateway activation context missing')
      // The key it was looked up by, never `source.name`: that is a live read
      // of a plugin property on a contribution the registry stores by
      // reference, and `start` resolves whatever name it is handed. `stop()`
      // and `gatewaySnapshot()` stay on this literal, so a name that answered
      // differently would start a source this process can neither stop nor
      // report (#1540).
      await boot.runtime.sources.start('ai-gateway', ctx)
    }
    log.info(source ? 'gateway.ready' : 'gateway.disabled', { gateway_pid: process.pid })
    if (opts.installSignalHandlers !== false) {
      process.on('SIGTERM', onStop)
      process.on('SIGINT', onStop)
      process.on('SIGHUP', onReload)
    }
    controls = watchControlRequests(stateRoot, { onStop, onReload, log, staleRequests: stale })
    processingControls = watchControlRequests(processingControlRoot, { onStop: restartProcessing, onReload: restartProcessing, log, staleRequests: staleProcessing })
    spawnProcessor()
    heartbeat = setInterval(() => { void refreshStatus() }, 1000)
    await refreshStatus()
    return { done, stop, snapshot: () => status, runtime: boot.runtime, restartProcessing: () => writeControlRequest(processingControlRoot, 'stop', log) }
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error)
    // Asked once per failed boot, and only for a taken port. The answer rides
    // the message, so the persisted boot-failure warning, daemon.log and the
    // service's stderr all name the holder (or say it is unknown).
    // @ref LLP 0521#owner-probe [implements]: one bounded, read-only probe per failed boot; pid and executable only
    const inUse = addressInUse(error)
    /** @type {Record<string, unknown>} */
    let fields = {}
    if (inUse) {
      const owner = inUse.port > 0 ? await probePortOwner(inUse.port, { host: inUse.host }) : undefined
      if (inUse.port > 0) message = `${message} (${describePortOwner(inUse.port, owner)})`
      fields = { error_kind: 'port_in_use', port: inUse.port || undefined, owner_pid: owner?.pid, owner_executable: owner?.executable }
    }
    // Onto the gateway's own log, so `recent_errors` counts the failure rather
    // than it reaching only stderr and the service's `daemon.err.log`.
    log.error('daemon.boot_failed', { message, ...fields })
    await stop(1, message)
    if (!inUse) throw error
    throw Object.assign(new Error(message, { cause: error }), { code: 'EADDRINUSE', port: inUse.port })
  }
}

/**
 * Hold a supervised daemon whose boot found its port taken for one retry
 * interval, then let it exit so the service manager relaunches it. The failed
 * boot has already released everything it held (`stop` ran), so what waits is
 * one idle timer: no listener, no child, no pid file and no heartbeat, and the
 * snapshot it leaves keeps saying the boot failed. A stop or restart the
 * operator asks for reaches it as a signal and ends the wait at once.
 *
 * @ref LLP 0521#pacing [implements]: a supervised port conflict costs one boot per interval, and a signal ends the wait
 * @param {{ delayMs?: number, signals?: { on(event: string, fn: () => void): unknown, off(event: string, fn: () => void): unknown }, setTimeout?: (fn: () => void, ms: number) => unknown, clearTimeout?: (handle: any) => void }} [opts]
 * @returns {Promise<'elapsed' | 'signalled'>}
 */
export function waitBeforeBindRetry(opts = {}) {
  const signals = opts.signals ?? process
  const set = opts.setTimeout ?? setTimeout
  const clear = opts.clearTimeout ?? clearTimeout
  return new Promise(resolve => {
    /** @type {unknown} */
    let timer
    /** @param {'elapsed' | 'signalled'} outcome */
    const finish = outcome => {
      clear(timer)
      for (const signal of BIND_RETRY_SIGNALS) signals.off(signal, onSignal)
      resolve(outcome)
    }
    const onSignal = () => finish('signalled')
    for (const signal of BIND_RETRY_SIGNALS) signals.on(signal, onSignal)
    timer = set(() => finish('elapsed'), opts.delayMs ?? BIND_RETRY_INTERVAL_MS)
  })
}
