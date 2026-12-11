// @ts-check

import os from 'node:os'
import path from 'node:path'
import { hypHomeFromEnv, stateRootOf } from '../runtime/paths.js'
import { parseCoreCommandArgv } from '../cli/command_args.js'
import { parseCommandArgv } from '../cli/verb_codec.js'
import process from 'node:process'

import { readObservabilityEnv } from '../observability/env.js'
import { sanitizeLabel } from '../util/json_util.js'

/**
 * @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { DaemonInstallOptions, DaemonServiceOptions } from '../../../src/core/daemon/types.js'
 * @import { uninstallDaemon as uninstallDaemonFn } from '../../../src/core/daemon/install.js'
 * @import { RunDaemonOptions } from '../../../src/core/daemon/types.js'
 */

/**
 * `hyp daemon run [--config <path>]`: boot the kernel as a daemon and
 * tend it in the current process until SIGTERM/SIGINT.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{
 *   waitBeforeBindRetry?: () => Promise<'elapsed' | 'signalled'>,
 *   runDaemon?: (opts: RunDaemonOptions) => Promise<{ done: Promise<number> }>,
 *   hasLauncher?: () => boolean,
 *   relaunch?: (opts: { env: NodeJS.ProcessEnv, stdout: { write(chunk: string): unknown }, stderr: { write(chunk: string): unknown }, stagedConfigPath: () => string }) => Promise<number>,
 * }} [deps] Test seams for the retry wait, the gateway boot and the staged-restart relaunch.
 */
export async function runDaemonRun(argv, ctx, deps = {}) {
  const parsed = parseDaemonRunArgs(argv)
  if (parsed.error) {
    ctx.stderr.write(`hyp daemon run: ${parsed.error}\n`)
    return 2
  }
  // The win32 scheduled task runs `daemon run --supervised`; bridge that to
  // the env signal detectSupervisor reads, before any lane below reads it.
  // Task Scheduler sets no env marker of its own (no XPC_SERVICE_NAME /
  // INVOCATION_ID equivalent), so the command line is the one we author.
  // @ref LLP 0584#supervision [implements]: the task's marker becomes the supervised signal on win32
  if (parsed.supervised) ctx.env.HYP_SUPERVISED = '1'
  const gateway = await import('../daemon/gateway.js')
  const { waitBeforeBindRetry, BIND_RETRY_INTERVAL_MS } = gateway
  const runDaemon = deps.runDaemon ?? gateway.runGatewayDaemon
  // @ref LLP 0300#home-resolution [implements]: env.HOME wins, os.homedir() is the fallback; '' is never a home (it would put the daemon's state root at ./.hyp)
  const hypHome = hypHomeFromEnv(ctx.env, ctx.env.HOME)
  // A staged restart (config apply, rollback, reload) needs a fresh process
  // (LLP 0017). A service manager provides one; a foreground run nobody
  // relaunches (a container) used to exit 75 and take the gateway down with it
  // (#2513), so it relaunches itself instead. Supervised runs and runs a Node
  // parent launched keep exiting 75 to whoever relaunches them. Decided before
  // the boot, because the gateway's stop deadline must not exit a run that
  // relaunches itself.
  // @ref LLP 0529#who-relaunches [implements]: detectSupervisor decides, and a Node parent with an IPC channel owns the relaunch
  const { SELF_UPDATE_RESTART_EXIT_CODE, detectSupervisor } = await import('../update/self_update.js')
  const relaunchModule = detectSupervisor(ctx.env) ? undefined : await import('../daemon/relaunch.js')
  const relaunches = relaunchModule !== undefined && !(deps.hasLauncher ?? relaunchModule.hasLauncher)()
  try {
    const handle = await runDaemon({
      hypHome,
      ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
      env: ctx.env,
      runId: ctx.env.DEV_RUN_ID,
      foreground: true,
      ...(relaunches ? { relaunchesOnRestart: true } : {}),
    })
    ctx.stdout.write(`daemon: running (pid=${process.pid})\n`)
    const exitCode = await handle.done
    ctx.stdout.write('daemon: stopped\n')
    if (exitCode !== SELF_UPDATE_RESTART_EXIT_CODE || !relaunches || !relaunchModule) return exitCode
    const { resolveCentralLayerPath } = await import('../config/apply.js')
    const { resolveConfigPath } = await import('../runtime/boot.js')
    return await (deps.relaunch ?? relaunchModule.relaunchForeground)({
      env: ctx.env,
      stdout: ctx.stdout,
      stderr: ctx.stderr,
      stagedConfigPath: () => resolveCentralLayerPath({ stateRoot: stateRootOf(hypHome) }) ?? resolveConfigPath({ explicit: parsed.configPath, env: ctx.env, hypHome }),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`hyp daemon run: ${message}\n`)
    const { addressInUse } = await import('../daemon/port_owner.js')
    const { detectSupervisor } = await import('../update/self_update.js')
    // A service manager relaunches this process the moment it exits, so a
    // port that stays taken would otherwise boot it every few seconds for as
    // long as the conflict lasts (#137). Exiting is still how it retries: each
    // attempt is a fresh process, so the updater's pre-boot lane and its
    // stuck-boot re-probe see every one, and nothing of a failed boot
    // survives into the next. A foreground run nobody relaunches fails fast.
    // @ref LLP 0521#pacing [implements]: supervised port conflicts wait one interval before exiting into the relaunch
    if (detectSupervisor(ctx.env) && addressInUse(err)) {
      // A stop or restart the operator asked for ends the wait as the
      // gateway's own SIGTERM handler would have ended a serving run. The
      // wait's signal handlers go in before the line is written: whoever reads
      // the line may signal at once, and the process can be descheduled
      // between the write and a handler installed after it.
      const waiting = (deps.waitBeforeBindRetry ?? waitBeforeBindRetry)()
      ctx.stderr.write(`hyp daemon run: retrying in ${Math.round(BIND_RETRY_INTERVAL_MS / 1000)}s; 'hyp daemon restart' retries now\n`)
      if (await waiting === 'signalled') return 0
    }
    return 1
  }
}

/**
 * How much of an `error=` line a hostile status file may spend. Wider than a
 * label's 120, because unlike a name this carries a real error message -
 * typically an fs error naming a full path - and the clamp exists to stop the
 * line being bloated, not to bound an identifier.
 */
const MAX_ERROR_CHARS = 400

/**
 * A value out of `status.json` on its way to the terminal, made safe to print.
 *
 * `hyp status` cleans what it reads back out of this same file at the last
 * point before render, for a reason that is a property of the file and not of
 * that command: `status.json` is a *file*, and core cannot assume the daemon
 * that wrote it was this version, this build, or well behaved
 * (LLP 0164#status-reads-it-from-the-status-file). Nothing validates a field
 * on read, so a raw value can carry an escape sequence that repaints the
 * operator's screen or a newline that forges a plausible extra status line.
 *
 * Cleaning happens here rather than in `readStatusFile` because the reader
 * also feeds `--json`, which is the machine copy and must stay byte-exact:
 * escaping is a render's job, never a read's (LLP 0225).
 *
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 * @ref LLP 0164#status-reads-it-from-the-status-file [constrained-by]: what core reads back out of status.json is cleaned at the last point before render, on every surface that prints it
 */
function printable(value, max) {
  return sanitizeLabel(value, max) ?? ''
}

/**
 * A field `DaemonStatus` types as a number, printed as itself when the file
 * really holds one and cleaned as a label when it does not. `String` is safe
 * over anything `JSON.parse` produced, so a wrong-typed field still shows
 * *something* rather than vanishing into an empty column.
 *
 * @param {unknown} value
 * @returns {string}
 */
function printableNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return printable(String(value))
}

/**
 * A `sources` / `sinks` entry list out of the status file. Anything that is
 * not an array is no list at all: the walk below would throw straight out
 * through the CLI, which is the same raw-stack failure the read is guarded
 * against.
 *
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
function entryList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((entry) => !!entry && typeof entry === 'object')
}

/**
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runDaemonStatus(argv, ctx) {
  const parsed = parseCoreCommandArgv('daemon status', argv, ctx)
  if (!parsed.ok) return parsed.code
  const json = parsed.params.json === true
  const { readStatusFile, daemonHeartbeatAgeMs, DAEMON_HEARTBEAT_STALE_MS, formatGapDuration } = await import('../daemon/status.js')
  const { readPidFile, processIsAlive } = await import('../daemon/pid.js')
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  /** @type {ReturnType<typeof readStatusFile>} */
  let status
  /** @type {ReturnType<typeof readPidFile>} */
  let pidEntry
  try {
    status = readStatusFile(stateDir)
    pidEntry = readPidFile(stateDir)
  } catch (err) {
    // Both readers throw on a file they cannot make sense of, and
    // `JSON.parse`'s message quotes an excerpt of the input verbatim. Left
    // uncaught that reached the operator as a raw stack trace carrying the
    // file's own bytes: useless as a diagnosis, and the one path on which the
    // file reached the terminal entirely unfiltered.
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`hyp daemon status: ${printable(message, MAX_ERROR_CHARS)}\n`)
    return 1
  }
  const running = !!(pidEntry && processIsAlive(pidEntry.pid))
  if (!status) {
    if (json) {
      ctx.stdout.write(JSON.stringify({ running: false, state: 'unknown' }, null, 2) + '\n')
      return 0
    }
    ctx.stdout.write('daemon: not started (no status file)\n')
    return 0
  }
  // The heartbeat `hyp status` reads, read here too. `healthyAt + uptimeMs`
  // is the moment of the daemon's last status write, so a live process whose
  // last write is older than the window is not running its loop whatever the
  // file's `state` says. This surface transcribed that claim, so during the
  // #1003 wedge `hyp status` said `degraded` while `hyp daemon status` said
  // `healthy` with a climbing uptime: one operator, two answers.
  //
  // Same pid guard as the collector: `processIsAlive` proves a pid is taken,
  // not that the daemon took it, so a leftover snapshot whose pid the OS has
  // since reissued is nobody's frozen heartbeat.
  // @ref LLP 0348#stale-heartbeat-is-unresponsive [implements]: the state printed for a live pid is this command's verdict, not a transcription of the file
  const snapshotIsThisProcess =
    typeof status.pid !== 'number' || status.pid === pidEntry?.pid
  const heartbeatAgeMs = running && snapshotIsThisProcess
    ? daemonHeartbeatAgeMs(status, Date.now())
    : null
  const staleNote = heartbeatAgeMs !== null && heartbeatAgeMs > DAEMON_HEARTBEAT_STALE_MS
    ? ` (no status write for ${formatGapDuration(heartbeatAgeMs)})`
    : ''
  if (json) {
    // `uptimeMs` goes out exactly as the daemon wrote it, not as the live
    // `liveUptimeMs` the text line below prints. LLP 0348 reads
    // `healthyAt + uptimeMs` as the moment of the daemon's last status
    // write, and recomputing `uptimeMs` against `Date.now()` here made that
    // sum equal "now" for any live pid: a wedged daemon whose file stopped
    // advancing minutes ago published a permanently fresh heartbeat, and a
    // reader applying the documented derivation could never see staleness.
    // The cost is that a JSON reader's uptime lags by up to one tick.
    // @ref LLP 0348#heartbeat-is-derived [constrained-by]: the pair this payload carries is read as a heartbeat, so it must be the daemon's own
    const payload = { running, ...status }
    ctx.stdout.write(JSON.stringify(payload, null, 2) + '\n')
    return 0
  }
  // Everything below this line came out of the file and is going to a
  // terminal, so everything below this line is cleaned on the way.
  const stateText = staleNote ? 'degraded' : printable(status.state)
  ctx.stdout.write(`daemon: ${stateText}${running ? '' : ' (no live process)'}${staleNote}\n`)
  ctx.stdout.write(`  pid:        ${printableNumber(status.pid)}\n`)
  if (status.processes && typeof status.processes === 'object') {
    for (const role of ['gateway', 'processing']) {
      const part = /** @type {Record<string, { pid?: number, state?: string, restarts?: number, lastExit?: { code?: unknown, signal?: unknown, at?: unknown } }>} */ (status.processes)[role]
      if (!part || typeof part !== 'object') continue
      ctx.stdout.write(`  ${role}: ${printable(part.state)} (pid=${printableNumber(part.pid)})\n`)
      // A crashed child restarts in about a second, so without these lines a
      // crash loop looks exactly like a healthy daemon.
      if (typeof part.restarts === 'number' && part.restarts > 0) {
        const exit = part.lastExit && typeof part.lastExit === 'object' ? part.lastExit : undefined
        const how = exit ? (exit.signal ? printable(exit.signal) : `code ${printableNumber(exit.code)}`) : undefined
        ctx.stdout.write(`    crashes:  ${printableNumber(part.restarts)}${how ? `, last ${how} at ${printable(exit?.at)}` : ''}\n`)
      }
    }
  }
  ctx.stdout.write(`  startedAt:  ${printable(status.startedAt)}\n`)
  if (status.healthyAt) ctx.stdout.write(`  healthyAt:  ${printable(status.healthyAt)}\n`)
  if (status.stoppedAt) ctx.stdout.write(`  stoppedAt:  ${printable(status.stoppedAt)}\n`)
  // A frozen loop's uptime stops at its last write. `now - healthyAt` is the
  // right reading only while the ticks that fill the gap are still landing,
  // and only while the pair being read is this process's own: a leftover
  // snapshot whose pid the OS has since reissued ages forever and is a record
  // of what happened, not a claim about now, so its recorded `uptimeMs` is
  // what goes out rather than a number climbing against a stranger's clock.
  //
  // Derived below the `--json` return because it is this text line's number
  // alone: the payload above carries the daemon's own recorded `uptimeMs`, so
  // computing it before that return spent a clock read the machine surface
  // never spends, and read as though the payload might use it.
  const liveUptimeMs = running && snapshotIsThisProcess && !staleNote && status.healthyAt
    ? Math.max(0, Date.now() - Date.parse(status.healthyAt))
    : status.uptimeMs
  ctx.stdout.write(`  uptime_ms:  ${printableNumber(liveUptimeMs)}\n`)
  const sources = entryList(status.sources)
  const sinks = entryList(status.sinks)
  ctx.stdout.write('  sources:\n')
  if (sources.length === 0) {
    ctx.stdout.write('    (none)\n')
  } else {
    // The rule `hyp status` applies to the same file (#1410): a `started`
    // left by a daemon that is gone, or by one whose pid the OS reissued, is
    // a record, and `stopped` is what that source is now. `failed` claims
    // nothing about now and stays as written. Text only: the `--json` copy
    // above is the file's, byte for byte.
    // @ref LLP 0348#stale-heartbeat-is-unresponsive [implements]: a snapshot left by an exited daemon is a record, not a claim about now
    const snapshotIsLive = running && snapshotIsThisProcess
    for (const source of sources) {
      const error = printable(source.error, MAX_ERROR_CHARS)
      const state = snapshotIsLive || source.state !== 'started' ? source.state : 'stopped'
      ctx.stdout.write(`    - ${printable(source.name)} (${printable(source.plugin)}): ${printable(state)}${error ? ' - ' + error : ''}\n`)
    }
  }
  ctx.stdout.write('  sinks:\n')
  if (sinks.length === 0) {
    ctx.stdout.write('    (none)\n')
  } else {
    for (const sink of sinks) {
      // Same rule as `hyp status`: a retained row with no live handle has no plugin or kind (issue #2494).
      const meta = [printable(sink.plugin), printable(sink.kind)].filter(Boolean).join(', ')
      ctx.stdout.write(`    - ${printable(sink.instance)}${meta ? ` (${meta})` : ''}\n`)
    }
  }
  return 0
}

/**
 * Drop every stale pid file the daemon leaves under `stateRoot` - its own and
 * the supervised processing child's, which is killed with it and gets no
 * shutdown of its own either (#2288) - and leave a file whose pid is still
 * running exactly as it is: the reconciliation `requestDaemonStop` performs on
 * a confirmed exit, for the teardowns that go through the service manager
 * instead of the control channel, which are the supervised stop and the
 * uninstall (#2299).
 *
 * Best-effort through the module load too, because the teardown it follows
 * already happened: a pid file this cannot read or unlink is
 * `hyp daemon status`'s to report, and nothing in here is a reason to call a
 * completed stop or uninstall a failure. Each file is reconciled on its own,
 * so neither holds up the other.
 *
 * @param {string} stateRoot
 */
async function clearStaleDaemonPidFiles(stateRoot) {
  try {
    const { clearStalePidFile } = await import('../daemon/pid.js')
    const { processingStateRoot } = await import('../runtime/paths.js')
    clearStalePidFile(stateRoot)
    clearStalePidFile(processingStateRoot(stateRoot))
  } catch { /* an unloadable pid module outlives this teardown */ }
}

/**
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ service?: DaemonServiceOptions, requestStop?: (options: { stateRoot: string, log?: unknown }) => Promise<'stopped'|'not_running'|'timed_out'> }} [deps] test seams for the service manager and the graceful stop request
 */
export async function runDaemonStop(argv, ctx, deps = {}) {
  const parsed = parseCoreCommandArgv('daemon stop', argv, ctx)
  if (!parsed.ok) return parsed.code
  // A daemon the service manager is supervising is stopped through that
  // manager, never by signalling the pid: launchd's KeepAlive respawns a job
  // that is merely killed, so the old SIGTERM reported a stop the machine
  // undid seconds later. Both managers deliver SIGTERM themselves, so the
  // daemon still shuts down through its own handler; what changes is who is
  // told, and therefore whether the respawn policy is told with it. The plist
  // / unit is preserved either way, so `hyp daemon start` reverses this.
  //
  // The gate is whether the service manager is currently supervising the
  // daemon, which is neither "a unit is on disk" nor "a pid exists right now".
  //
  // Not the unit on disk: an installed service the manager is not running is
  // not what a stop is aimed at, because the process to stop is then a
  // foreground `hyp daemon run`, which has no respawn policy behind it, is
  // reached only by the transport below, and is a shape the status collector
  // supports outright. Gating on `installed` reported `daemon: stopped` and
  // left that daemon running.
  //
  // Not a pid either: both managers are configured to respawn (`KeepAlive` in
  // the plist, `Restart=always` with `RestartSec` in the unit), so a crashing
  // daemon has no pid for the whole throttle gap while the manager is still
  // going to bring it back. That gap is when an operator most wants a stop,
  // and gating on the pid sent it to the control file, which found nothing
  // alive and said `daemon: not running` seconds before the respawn.
  //
  // Supervision is a per-manager fact, so each platform answers it with its
  // own: launchd holds a job or it does not, which is exactly what `loaded`
  // reports there (`launchctl print` exits 113 once `hyp daemon stop` has
  // booted it out); systemd leaves a stopped unit `loaded` and distinguishes
  // the two by `ActiveState` instead.
  // @ref LLP 0300#posix-keeps-signals [constrained-by]: the control file stays the transport for every daemon the service manager is not supervising, foreground sessions included
  const { serviceDaemonStatus, stopServiceDaemon } = await import('../daemon/install.js')
  const options = { homeDir: ctx.env.HOME, ...deps.service }
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const status = await serviceDaemonStatus(options)
  // win32 is deliberately never "supervised" for stop routing: its scheduled
  // task relaunches only on a non-zero exit, so a graceful stop (exit 0) stays
  // stopped without telling the task anything, and the stop always rides the
  // file control channel below, escalating to a hard task End only on timeout
  // (LLP 0584 #stop). launchd/systemd keep the per-manager supervision gate.
  const supervised = status.platform === 'darwin' ? status.loaded
    : status.platform === 'linux' ? status.active === true
      : false
  if (supervised) {
    try {
      await stopServiceDaemon(options)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.stderr.write(`hyp daemon stop: ${message}\n`)
      return 1
    }
    // A manager that had to hard-kill a wedged daemon (systemd's
    // `TimeoutStopSec`, launchd's grace) left it no shutdown to run, so the pid
    // file it clears for itself on an orderly stop still names a process that
    // is gone while this reports `stopped` (#2266). The kill takes the
    // supervised processing child with it, so its own pid file below
    // `processing/` is stranded the same way (#2288).
    //
    // Not the gate above asked twice: that one is whether the manager is
    // supervising the service, this one is whether the pid the file names is
    // running. Only a pid nothing holds takes its file with it. Both managers
    // return from the stop with the process already gone (`systemctl stop`
    // blocks through `TimeoutStopSec`, the launchd path polls until the job
    // unloads), so the live pid this guard keeps a file for is somebody else's:
    // a foreground `hyp daemon run` that claimed it while the unit sat in its
    // restart gap, or one the OS has reissued (`EPERM` reads as alive).
    await clearStaleDaemonPidFiles(stateDir)
    ctx.stdout.write('daemon: stopped\n')
    return 0
  }
  const { requestDaemonStop, DAEMON_STOP_TIMEOUT_MS } = await import('../daemon/runtime.js')
  // The requester-side control-dir warnings (a chmod it could not apply)
  // land on stderr; they do not change the exit code.
  const outcome = await (deps.requestStop ?? requestDaemonStop)({
    stateRoot: stateDir,
    log: {
      warn: (event, fields) => {
        const message = fields && typeof fields.message === 'string' ? `: ${fields.message}` : ''
        ctx.stderr.write(`hyp daemon stop: warning: ${event}${message}\n`)
      },
    },
  })
  if (outcome === 'not_running') {
    ctx.stdout.write('daemon: not running\n')
    return 0
  }
  if (outcome === 'timed_out') {
    // The wait is rendered from `DAEMON_STOP_TIMEOUT_MS` rather than spelled
    // out again: that number stopped being an inline literal precisely so
    // tuning it cannot leave a user-facing message quoting the old one
    // (LLP 0343#stop-window).
    const waited = `${DAEMON_STOP_TIMEOUT_MS / 1_000}s`
    if (status.platform === 'win32' && status.installed) {
      // The graceful file-channel request went unconsumed: the daemon is
      // wedged. Escalate to the task's hard stop (schtasks /End, a
      // TerminateProcess) so `stop` still stops it - losing only the in-flight
      // flush of a process that was already ignoring the graceful path. Only
      // ever reached in this pathological case, never the routine stop. With
      // no task installed (a foreground `hyp daemon run`) there is nothing to
      // End, so that case reports the timeout like the POSIX path below.
      // @ref LLP 0584#stop [implements]: graceful first, hard-kill via the task on timeout
      try {
        await stopServiceDaemon(options)
      } catch (err) {
        ctx.stderr.write(`hyp daemon stop: ${err instanceof Error ? err.message : String(err)}\n`)
        return 1
      }
      await clearStaleDaemonPidFiles(stateDir)
      ctx.stderr.write(`hyp daemon stop: the daemon did not stop within ${waited}, so it was force-stopped; anything it had not saved yet may be lost\n`)
      return 0
    }
    // `hyp daemon stop:`, not the bare `daemon:` the success lines use: this
    // is a failure (exit 1), and the `hyp <cmd>:` shape is what every other
    // daemon subcommand's errors already use - and what marks it as one.
    ctx.stderr.write(`hyp daemon stop: stop signal sent but the daemon did not exit within ${waited}\n`)
    return 1
  }
  ctx.stdout.write('daemon: stopped\n')
  return 0
}

/**
 * `hyp daemon restart`: restart the installed service if present,
 * otherwise fall back to a stop + operator-relaunch hint for the
 * foreground path.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runDaemonRestart(argv, ctx) {
  const parsed = parseCoreCommandArgv('daemon restart', argv, ctx)
  if (!parsed.ok) return parsed.code
  if (parsed.params.processing === true) {
    const { readStatusFile } = await import('../daemon/status.js')
    const { readPidFile, processIsAlive } = await import('../daemon/pid.js')
    const { processingStateRoot } = await import('../runtime/paths.js')
    const { writeControlRequest } = await import('../daemon/control.js')
    const stateRoot = readObservabilityEnv(ctx.env).stateDir
    const status = readStatusFile(stateRoot)
    const owner = readPidFile(stateRoot)
    if (!owner || !processIsAlive(owner.pid) || status?.pid !== owner.pid || !status.processes) {
      ctx.stderr.write('hyp daemon restart --processing: no supervised processing daemon is running\n')
      return 1
    }
    writeControlRequest(path.join(processingStateRoot(stateRoot), 'supervisor'), 'stop')
    ctx.stdout.write('processing: restart requested; gateway forwarding continues\n')
    return 0
  }
  const { restartServiceDaemon, serviceDaemonStatus } = await import('../daemon/install.js')
  const homeDir = ctx.env.HOME
  const status = await serviceDaemonStatus({ homeDir })
  if (status.installed) {
    try {
      await restartServiceDaemon({ homeDir })
      ctx.stdout.write('daemon: restarted\n')
      return 0
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.stderr.write(`hyp daemon restart: ${message}\n`)
      return 1
    }
  }
  const code = await runDaemonStop([], ctx)
  if (code !== 0) return code
  ctx.stdout.write('daemon restart: stopped. No installed service found;\n')
  ctx.stdout.write('  re-run `hyp daemon run` to bring it back up,\n')
  ctx.stdout.write('  or `hyp daemon install` to set up the persistent service first.\n')
  return 0
}

/**
 * `hyp daemon install`: install the persistent platform service.
 * Supports `--dry-run [--json]` to render the planned plist / unit
 * file without touching disk.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ compact?: boolean }} [opts] `compact` reports success as one line, for a caller that narrates the install as a step of its own
 */
export async function runDaemonInstall(argv, ctx, opts = {}) {
  const parsed = parseDaemonInstallArgs(argv)
  if (parsed.help) {
    ctx.stdout.write('usage: hyp daemon install [--config <path>] [--bin <path>] [--force] [--dry-run [--json]]\n')
    return 0
  }
  if (parsed.error) {
    ctx.stderr.write(`hyp daemon install: ${parsed.error}\n`)
    return 2
  }
  if (parsed.repairPinnedNode) {
    // The detached repair a hyp process started: it reports through the
    // daemon log, not to a terminal, and nobody waits on its exit code.
    // @ref LLP 0636#repair [implements]: the repair runs here, outside the service manager's job
    const { repairPinnedServiceFile } = await import('../daemon/service_repair.js')
    const { stateRootFromEnv } = await import('../runtime/paths.js')
    const result = await repairPinnedServiceFile({
      platform: process.platform,
      ...(ctx.env.HOME !== undefined ? { homeDir: ctx.env.HOME } : {}),
      env: ctx.env,
      stateRoot: stateRootFromEnv(ctx.env),
    })
    return result.action === 'failed' ? 1 : 0
  }

  const { renderDaemonInstall, installDaemon, daemonKindLabel } = await import('../daemon/install.js')
  const homeDir = ctx.env.HOME
  const binPath = parsed.binPath ?? (process.argv[1] ?? '')
  if (!binPath) {
    ctx.stderr.write('hyp daemon install: cannot determine binPath; pass --bin <path>\n')
    return 2
  }

  /** @type {DaemonInstallOptions} */
  const options = {
    binPath,
    // An explicit --bin is the escape hatch: installDaemon must keep it
    // verbatim. A default binPath from process.argv[1] under npx points
    // into the _npx cache, so installDaemon upgrades it to a durable
    // global bin (LLP 0025: join stays a wrapper over this same path).
    binExplicit: parsed.binPath !== undefined,
    force: parsed.force,
    durableBin: { env: ctx.env, stdout: ctx.stdout, stderr: ctx.stderr, stdin: ctx.stdin },
    ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(parsed.platform !== undefined ? { platform: parsed.platform } : {}),
  }

  if (parsed.dryRun) {
    const plan = renderDaemonInstall(options)
    if (parsed.json) {
      ctx.stdout.write(JSON.stringify(plan, null, 2) + '\n')
      return 0
    }
    ctx.stdout.write(`platform:    ${plan.platform}\n`)
    ctx.stdout.write(`service:     ${plan.serviceKind}\n`)
    ctx.stdout.write(`target:      ${plan.targetPath}\n`)
    ctx.stdout.write(`bin:         ${plan.binPath}\n`)
    ctx.stdout.write(`config:      ${plan.configPath}\n`)
    ctx.stdout.write(`log dir:     ${plan.logDir}\n`)
    if (plan.launcherPath !== undefined) ctx.stdout.write(`launcher:    ${plan.launcherPath}\n`)
    ctx.stdout.write('--- content ---\n')
    ctx.stdout.write(plan.content)
    if (!plan.content.endsWith('\n')) ctx.stdout.write('\n')
    if (plan.launcherContent !== undefined) {
      ctx.stdout.write('--- launcher ---\n')
      ctx.stdout.write(plan.launcherContent)
      if (!plan.launcherContent.endsWith('\n')) ctx.stdout.write('\n')
    }
    return 0
  }

  try {
    const plan = await installDaemon(options)
    if (opts.compact) {
      ctx.stdout.write('✓ Background service installed\n')
      return 0
    }
    ctx.stdout.write(`✓ Daemon installed (${daemonKindLabel(plan.platform)})\n`)
    ctx.stdout.write(`  target:  ${plan.targetPath}\n`)
    ctx.stdout.write(`  config:  ${plan.configPath}\n`)
    // win32: the scheduled task redirects no output, so there is no
    // daemon.out.log to point at.
    if (plan.platform === 'win32') {
      if (plan.keptAction) ctx.stdout.write(`  starts through: ${plan.keptAction.command}\n`)
      ctx.stdout.write('  if the daemon crashes, Windows restarts it within about a minute\n')
    } else {
      ctx.stdout.write(`  logs:    ${plan.logDir}/daemon.out.log\n`)
    }
    return 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`hyp daemon install: ${message}\n`)
    return 1
  }
}

/**
 * `hyp daemon uninstall`: remove the persistent service and detach the
 * clients it was serving, while leaving config, recordings, and logs in
 * place.
 *
 * The detach sweep is the exception to "each connection level exits with its
 * own verb" (LLP 0063 #connection-levels): an attached client points at the
 * local gateway port, and once the service is gone that port answers nothing,
 * so leaving the attach in place leaves every attached client broken rather
 * than merely unmonitored.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ uninstallDaemon?: typeof uninstallDaemonFn }} [deps] test seam for the service teardown
 * @ref LLP 0206#d1 [implements]: uninstall reaches down to level 1 so it cannot leave clients pointed at a dead port
 */
export async function runDaemonUninstall(argv, ctx, deps = {}) {
  const parsed = parseCoreCommandArgv('daemon uninstall', argv, ctx)
  if (!parsed.ok) return parsed.code
  const { uninstallDaemon, daemonKindLabel } = await import('../daemon/install.js')
  const { detachAllClientsFromDisk } = await import('./clients.js')
  // The same home install wrote under: an unset HOME (cmd.exe and PowerShell
  // set none) falls back to os.homedir(), as defaultLogDir does at install,
  // so the win32 launcher beside the log dir is found and removed.
  const homeDir = ctx.env.HOME ?? os.homedir()
  try {
    await (deps.uninstallDaemon ?? uninstallDaemon)({ homeDir })
    ctx.stdout.write(`✓ Daemon removed (${daemonKindLabel()})\n`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`hyp daemon uninstall: ${message}\n`)
    return 1
  }
  // After the teardown, never before it: until the plist / unit is unlinked
  // the manager still has a respawn policy, and a daemon sitting in its
  // restart gap is about to be brought back (#2261). Afterwards nothing will
  // ever rewrite either file, so the stop's reconciliation applies here with
  // more force than it does there.
  //
  // Before the detach sweep, which fails on its own account: a client whose
  // settings could not be reversed is no reason to leave two dead pids on
  // disk.
  await clearStaleDaemonPidFiles(readObservabilityEnv(ctx.env).stateDir)
  // Only reached once the service is actually gone: a failed uninstall leaves a
  // daemon still serving that port, and detaching from it would break capture
  // for no reason.
  /** @type {Awaited<ReturnType<typeof detachAllClientsFromDisk>>} */
  let sweep
  try {
    sweep = await detachAllClientsFromDisk(ctx)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`hyp daemon uninstall: could not detach clients: ${message}\n`)
    ctx.stderr.write("  the service is gone; run 'hyp client detach <client>' for each attached client by hand\n")
    return 1
  }
  for (const client of sweep.detached) {
    ctx.stdout.write(
      `  Detached ${client.name}${client.settingsPath !== undefined ? ` (${client.settingsPath})` : ''}\n`
    )
    // The undo ran quiet, so these lines exist nowhere else: a warning here
    // ("overridden externally; leaving in place") is the difference between a
    // detach that finished and one the user still has to finish by hand.
    if (client.removed !== undefined) ctx.stdout.write(`    Removed ${client.removed}\n`)
    if (client.restoredValue !== undefined) ctx.stdout.write(`    Restored ${client.restoredValue}\n`)
    for (const restoredPath of client.restoredPaths ?? []) {
      ctx.stdout.write(`    Restored ${restoredPath} from the marker's malformed-block backup\n`)
    }
    if (client.warning !== undefined) ctx.stdout.write(`    warning: ${client.warning}\n`)
  }
  for (const line of sweep.purgeLines ?? []) {
    ctx.stdout.write(`  ${line}\n`)
  }
  for (const failure of sweep.failed) {
    ctx.stderr.write(`hyp daemon uninstall: detach '${failure.name}' failed: ${failure.message}\n`)
    ctx.stderr.write(`  run 'hyp client detach ${failure.name}' to finish reversing it\n`)
  }
  if (sweep.failed.length > 0) {
    // Exit 1 here means the sweep, not the teardown: without this line a
    // partly-failed sweep reads as an uninstall that did not happen.
    ctx.stderr.write('  the service itself was removed; only the client detach needs finishing\n')
    return 1
  }
  return 0
}

/**
 * `hyp daemon start`: start (kickstart) the installed service.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runDaemonStart(argv, ctx) {
  const parsed = parseCoreCommandArgv('daemon start', argv, ctx)
  if (!parsed.ok) return parsed.code
  const { startServiceDaemon, serviceDaemonStatus } = await import('../daemon/install.js')
  const homeDir = ctx.env.HOME
  const status = await serviceDaemonStatus({ ...(homeDir !== undefined ? { homeDir } : {}) })
  if (!status.installed) {
    ctx.stderr.write('hyp daemon start: service not installed (run `hyp daemon install` first)\n')
    return 1
  }
  try {
    await startServiceDaemon({ ...(homeDir !== undefined ? { homeDir } : {}) })
    ctx.stdout.write('daemon: started\n')
    return 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.stderr.write(`hyp daemon start: ${message}\n`)
    return 1
  }
}

/**
 * @param {string[]} argv
 * @returns {{ help?: boolean, error?: string, dryRun?: boolean, json?: boolean, force?: boolean, configPath?: string, binPath?: string, platform?: NodeJS.Platform, repairPinnedNode?: boolean }}
 */
function parseDaemonInstallArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      config: { type: 'string' },
      bin: { type: 'string' },
      platform: { type: 'string', enum: ['darwin', 'linux', 'win32'] },
      force: { type: 'boolean', default: false },
      // Internal: the detached self-repair a hyp process starts (LLP 0636),
      // never typed by a person, so the usage line does not show it.
      'repair-pinned-node': { type: 'boolean', default: false },
    },
  })
  if ('help' in parsed) return { help: true }
  if (!parsed.ok) return { error: parsed.error }
  const p = /** @type {{ 'dry-run': boolean, json: boolean, force: boolean, config?: string, bin?: string, platform?: NodeJS.Platform, 'repair-pinned-node': boolean }} */ (parsed.params)
  if (p.json && !p['dry-run']) return { error: '--json requires --dry-run' }
  return { dryRun: p['dry-run'], json: p.json, force: p.force, configPath: p.config, binPath: p.bin, platform: p.platform, repairPinnedNode: p['repair-pinned-node'] }
}

/**
 * @param {string[]} argv
 * @returns {{ foreground: boolean, configPath?: string, supervised?: boolean, error?: string }}
 */
function parseDaemonRunArgs(argv) {
  const parsed = parseCommandArgv(argv, {
    type: 'object',
    properties: {
      // @ref LLP 0406#installed-services [implements]: older installed units still pass this unadvertised compatibility flag
      foreground: { type: 'boolean', default: true },
      config: { type: 'string' },
      // @ref LLP 0584#supervision [implements]: the win32 scheduled task passes this so detectSupervisor is true on a platform with no manager-set env signal
      supervised: { type: 'boolean', default: false },
    },
  }, { aliases: { '-f': '--foreground' } })
  if ('help' in parsed) return { foreground: false, error: 'usage: hyp daemon run [--config <path>]' }
  if (!parsed.ok) return { foreground: false, error: parsed.error }
  const p = /** @type {{ foreground: boolean, config?: string, supervised: boolean }} */ (parsed.params)
  return { foreground: p.foreground, configPath: p.config, supervised: p.supervised }
}
