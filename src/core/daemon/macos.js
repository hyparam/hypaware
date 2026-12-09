// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import {
  LAUNCH_LABEL,
  defaultLogDir,
  defaultPlistDir,
  plistFileName,
  stableNodePath,
} from './platform.js'
import {
  DAEMON_STOP_TIMEOUT_MS,
  ServiceOpError,
  defaultSleep,
  ensureFsOp,
  ensureOk,
  logServiceWait,
  loggedServiceCommand,
  runServiceCommand,
  unlinkServiceFile,
  writeServiceFile,
} from './service_ops.js'

/**
 * @import {
 *   LaunchctlResult,
 *   LaunchctlAdapter,
 *   BuildPlistOptions,
 *   PlanLaunchAgentInstallOptions,
 *   LaunchAgentInstallPlan,
 * } from '../../../src/core/daemon/types.js'
 */

export class LaunchAgentError extends ServiceOpError {
  /**
   * @param {string} message
   * @param {{ exitCode?: number, stderr?: string }} [opts]
   */
  constructor(message, opts) {
    super(message, opts)
    this.name = 'LaunchAgentError'
  }
}

/** @type {LaunchctlAdapter} */
export const realLaunchctl = {
  bootstrap(args) { return runServiceCommand('launchctl', ['bootstrap', ...args]) },
  bootout(args) { return runServiceCommand('launchctl', ['bootout', ...args]) },
  kickstart(args) { return runServiceCommand('launchctl', ['kickstart', ...args]) },
  print(args) { return runServiceCommand('launchctl', ['print', ...args]) },
}

/**
 * Throw a {@link LaunchAgentError} when a launchctl command failed.
 *
 * @param {LaunchctlResult} res
 * @param {string} what
 * @returns {LaunchctlResult}
 */
function ensure(res, what) {
  return ensureOk(res, what, LaunchAgentError)
}

/**
 * Throw a {@link LaunchAgentError} when a filesystem step of the install
 * failed.
 *
 * @template T
 * @param {() => T} fn
 * @param {string} what
 * @returns {T}
 */
function ensureFs(fn, what) {
  return ensureFsOp(fn, what, LaunchAgentError)
}

/**
 * One logged launchctl step (see {@link loggedServiceCommand}).
 *
 * @param {string} subcommand
 * @param {() => Promise<LaunchctlResult>} run
 * @param {number[]} [expected]
 * @returns {Promise<LaunchctlResult>}
 */
function step(subcommand, run, expected) {
  return loggedServiceCommand('launchctl', subcommand, run, expected)
}

/**
 * Resolve the launchctl adapter, label, and `<domain>/<label>` target
 * shared by every LaunchAgent operation.
 *
 * @param {{ label?: string, launchctl?: LaunchctlAdapter, userDomain?: string }} options
 */
function resolveTarget(options) {
  const launchctl = options.launchctl ?? realLaunchctl
  const label = options.label ?? LAUNCH_LABEL
  const userDomain = options.userDomain ?? defaultUserDomain()
  return { launchctl, label, userDomain, target: `${userDomain}/${label}` }
}

/**
 * Build the XML body of a HypAware LaunchAgent plist.
 *
 * Output is deterministic for the same inputs so tests can compare
 * against fixed strings. Strings are XML-escaped; ProgramArguments is
 * rendered with each argv element on its own line for readability.
 *
 * @param {BuildPlistOptions} options
 * @returns {string} The plist XML, with a trailing newline.
 */
export function buildPlist(options) {
  const {
    label = LAUNCH_LABEL,
    nodePath,
    binPath,
    configPath,
    logDir,
    env,
  } = options
  const keepAlive = options.keepAlive !== false
  const runAtLoad = options.runAtLoad !== false

  if (!label || typeof label !== 'string') throw new LaunchAgentError('label is required')
  if (!nodePath || typeof nodePath !== 'string') throw new LaunchAgentError('nodePath is required')
  if (!binPath || typeof binPath !== 'string') throw new LaunchAgentError('binPath is required')
  if (!configPath || typeof configPath !== 'string') throw new LaunchAgentError('configPath is required')
  if (!logDir || typeof logDir !== 'string') throw new LaunchAgentError('logDir is required')

  const stdoutPath = path.posix.join(logDir, 'daemon.out.log')
  const stderrPath = path.posix.join(logDir, 'daemon.err.log')

  /** @type {string[]} */
  const programArgs = [nodePath, binPath, 'daemon', 'run']
  programArgs.push('--config', configPath)

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
  ]
  for (const arg of programArgs) {
    lines.push(`    <string>${escapeXml(arg)}</string>`)
  }
  lines.push(
    '  </array>',
    '  <key>RunAtLoad</key>',
    `  ${runAtLoad ? '<true/>' : '<false/>'}`,
    '  <key>KeepAlive</key>',
    `  ${keepAlive ? '<true/>' : '<false/>'}`,
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(stdoutPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(stderrPath)}</string>`,
  )

  if (env !== undefined) {
    if (env === null || typeof env !== 'object' || Array.isArray(env)) {
      throw new LaunchAgentError('env must be an object of string values')
    }
    const entries = Object.entries(env)
    lines.push('  <key>EnvironmentVariables</key>')
    if (entries.length === 0) {
      lines.push('  <dict/>')
    } else {
      lines.push('  <dict>')
      for (const [key, value] of entries) {
        if (typeof value !== 'string') {
          throw new LaunchAgentError(`env.${key} must be a string`)
        }
        lines.push(`    <key>${escapeXml(key)}</key>`)
        lines.push(`    <string>${escapeXml(value)}</string>`)
      }
      lines.push('  </dict>')
    }
  }

  lines.push('</dict>', '</plist>', '')
  return lines.join('\n')
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * @param {string} plistDir
 * @param {string} [label]
 * @returns {string}
 */
export function plistPathFor(plistDir, label = LAUNCH_LABEL) {
  return path.posix.join(plistDir, plistFileName(label))
}

/**
 * @param {string} [uid]
 * @returns {string}
 */
function defaultUserDomain(uid) {
  if (uid !== undefined) return `gui/${uid}`
  const fromProcess = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (typeof fromProcess === 'number') return `gui/${fromProcess}`
  return 'gui/501'
}

/**
 * Build the install plan without touching disk. Used by the dry-run
 * JSON output and the smoke flow.
 *
 * @param {PlanLaunchAgentInstallOptions} options
 * @returns {LaunchAgentInstallPlan}
 * @ref LLP 0017#install-global-package-then-service-manager [implements]: launchd LaunchAgent pointed at the stable global binary, never an npx path
 */
export function planLaunchAgentInstall(options) {
  const label = options.label ?? LAUNCH_LABEL
  const plistDir = options.plistDir ?? defaultPlistDir(options.homeDir)
  const logDir = options.logDir ?? defaultLogDir(options.homeDir)
  const nodePath = options.nodePath ?? stableNodePath(process.execPath)
  // A self-repair that fails puts the file it replaced back verbatim, which
  // may be an older shape buildPlist no longer renders (LLP 0636#rollback).
  const content = options.content ?? buildPlist({
    label,
    nodePath,
    binPath: options.binPath,
    configPath: options.configPath,
    logDir,
    env: options.env,
    keepAlive: options.keepAlive,
    runAtLoad: options.runAtLoad,
    foreground: options.foreground,
  })
  const targetPath = plistPathFor(plistDir, label)
  const target = `<user-domain>/${label}`
  return {
    platform: 'darwin',
    label,
    targetPath,
    content,
    binPath: options.binPath,
    configPath: options.configPath,
    logDir,
    nodePath,
    plistDir,
    manageCommands: [
      ['launchctl', 'bootstrap', '<user-domain>', targetPath],
      ['launchctl', 'bootout', target],
      ['launchctl', 'kickstart', '-k', target],
      ['launchctl', 'print', target],
    ],
  }
}

const UNLOAD_POLL_ATTEMPTS = 30 // ~3s ceiling at 100ms each
const UNLOAD_POLL_INTERVAL_MS = 100
// A reinstall polls for a job that is already on its way out, so 3s is its
// budget. A stop is waiting for a *serving* daemon to finish shutting down,
// which is the whole stop window and not a fraction of it, so it spends the
// one number that window is named by rather than a second copy of it.
const STOP_UNLOAD_POLL_ATTEMPTS = Math.ceil(DAEMON_STOP_TIMEOUT_MS / UNLOAD_POLL_INTERVAL_MS)
const BOOTSTRAP_MAX_RETRIES = 3
const BOOTSTRAP_RETRY_PAUSE_MS = 150
const SPAWN_POLL_ATTEMPTS = 20 // ~2s ceiling at 100ms each
const SPAWN_POLL_INTERVAL_MS = 100

/**
 * Poll `launchctl print <target>` until launchd answers 113 (service not
 * found) or the bound elapses. `launchctl bootout` is asynchronous: launchd may
 * still be tearing the service down after the command returns. Waiting for
 * the service to actually disappear closes the bootout→bootstrap race.
 *
 * Only 113 confirms the release. Any other non-zero exit is a probe that
 * failed, which says nothing either way about the job, so it keeps the poll
 * going on the same bound rather than ending it as an unload (#2338). A probe
 * that rejects outright still propagates at once: it never confirms anything.
 *
 * @param {LaunchctlAdapter} launchctl
 * @param {string} target
 * @param {(ms: number) => Promise<void>} sleep
 * @param {number} [attempts]
 * @returns {Promise<{ released: boolean, last: LaunchctlResult | undefined }>}
 *   `last` is the final probe only, so a failure can say what it saw without
 *   carrying the poll's history
 */
async function waitUntilUnloaded(launchctl, target, sleep, attempts = UNLOAD_POLL_ATTEMPTS) {
  /** @type {LaunchctlResult | undefined} */
  let last
  const startedAt = Date.now()
  for (let i = 0; i < attempts; i += 1) {
    last = await launchctl.print([target])
    if (last.exitCode === 113) {
      logServiceWait('launchctl', 'daemon.wait_for_unload', { ok: true, attempts: i + 1, startedAt, last })
      return { released: true, last }
    }
    await sleep(UNLOAD_POLL_INTERVAL_MS)
  }
  logServiceWait('launchctl', 'daemon.wait_for_unload', { ok: false, attempts, startedAt, last })
  return { released: false, last }
}

/**
 * Poll `launchctl print <target>` until launchd reports a running pid, or
 * the bound elapses. This answers "did the job actually spawn", which is a
 * different question from "is the job loaded": a bootstrapped job whose
 * initial spawn launchd left pended prints fine and has no pid.
 *
 * @param {LaunchctlAdapter} launchctl
 * @param {string} target
 * @param {(ms: number) => Promise<void>} sleep
 * @returns {Promise<number | undefined>} the pid, or undefined if it never ran
 */
async function waitForRunningPid(launchctl, target, sleep) {
  /** @type {LaunchctlResult | undefined} */
  let last
  const startedAt = Date.now()
  for (let i = 0; i < SPAWN_POLL_ATTEMPTS; i += 1) {
    last = await launchctl.print([target])
    if (last.exitCode === 0) {
      const pid = parsePrintedPid(last.stdout)
      if (pid !== undefined) {
        logServiceWait('launchctl', 'daemon.wait_for_pid', { ok: true, attempts: i + 1, startedAt, pid, last })
        return pid
      }
    }
    await sleep(SPAWN_POLL_INTERVAL_MS)
  }
  logServiceWait('launchctl', 'daemon.wait_for_pid', { ok: false, attempts: SPAWN_POLL_ATTEMPTS, startedAt, last })
  return undefined
}

/**
 * Is a failed bootstrap the transient EIO launchd returns while a prior
 * instance is still being released (`Bootstrap failed: 5: Input/output
 * error`)? Those are safe to retry; a genuine config/load error is not.
 *
 * @param {LaunchctlResult} res
 * @returns {boolean}
 */
function isTransientBootstrapError(res) {
  return res.exitCode === 5 || /\b5:\s*Input\/output|Input\/output error/i.test(res.stderr || '')
}

/**
 * Install or refresh a HypAware LaunchAgent. Idempotent: if the agent is
 * already loaded it is booted out first, and we wait for launchd to fully
 * release it before the new plist is written and bootstrapped back in.
 * Bootstrap retries the transient EIO (`error 5`) launchd raises while an
 * unfinished teardown still holds the label, so a reinstall over a live
 * agent doesn't fail; genuine load errors still surface immediately.
 *
 * The install does not return until the agent is observably running: it
 * kickstarts the bootstrapped label and polls for a pid, because a
 * bootstrap alone can leave the initial RunAtLoad spawn pended forever.
 *
 * @param {PlanLaunchAgentInstallOptions & { launchctl?: LaunchctlAdapter, userDomain?: string, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<LaunchAgentInstallPlan>}
 * @ref LLP 0017#reinstall-waits-for-launchd-release [implements]: bootout is async; poll until released + bounded EIO retry
 */
export async function installLaunchAgent(options) {
  const plan = planLaunchAgentInstall(options)
  const { launchctl, userDomain, target } = resolveTarget(options)
  const sleep = options.sleep ?? defaultSleep

  ensureFs(function() { fs.mkdirSync(plan.plistDir, { recursive: true }) }, `create ${plan.plistDir}`)
  ensureFs(function() { fs.mkdirSync(plan.logDir, { recursive: true }) }, `create ${plan.logDir}`)

  const printRes = await step('print', () => launchctl.print([target]), [113])
  if (printRes.exitCode === 0) {
    await step('bootout', () => launchctl.bootout([target])).catch(function() { /* best-effort */ })
    await waitUntilUnloaded(launchctl, target, sleep)
  }

  writeServiceFile(plan.targetPath, plan.content, LaunchAgentError)

  let bootstrapRes = await step('bootstrap', () => launchctl.bootstrap([userDomain, plan.targetPath]))
  for (
    let attempt = 0;
    attempt < BOOTSTRAP_MAX_RETRIES && bootstrapRes.exitCode !== 0 && isTransientBootstrapError(bootstrapRes);
    attempt += 1
  ) {
    await waitUntilUnloaded(launchctl, target, sleep)
    await sleep(BOOTSTRAP_RETRY_PAUSE_MS)
    bootstrapRes = await step('bootstrap', () => launchctl.bootstrap([userDomain, plan.targetPath]))
  }
  ensure(bootstrapRes, `bootstrap LaunchAgent ${plan.label}`)

  // RunAtLoad=false is the caller asking the installer not to start the
  // job, so it does not force a spawn and does not demand a pid. Whether
  // launchd runs it anyway is launchd's business: KeepAlive (this module's
  // default) keeps a loaded job running whatever RunAtLoad says.
  if (options.runAtLoad !== false) {
    // @ref LLP 0317#kickstart-then-verify [implements]: bootstrap only registers the job, so force the spawn and prove a pid before reporting success
    const kickRes = await step('kickstart', () => launchctl.kickstart([target]))
    const pid = await waitForRunningPid(launchctl, target, sleep)
    if (pid === undefined) {
      // Say why, and where to look next. `hyp daemon install` prints only
      // the message, so a reason left on the error alone never reaches the
      // person this failure exists to tell (`ensureOk` folds it in too).
      // Trailing period stripped because the clause after it opens with the
      // log path: launchctl stderr sometimes ends in one, and "in domain for
      // user.. /path" reads as a typo in the one message whose job is to be
      // read carefully.
      const why = (kickRes.stderr || '').trim().replace(/\.+$/, '')
      // The log is the second place to look, not the first. `StandardErrorPath`
      // is appended to, never truncated, so a job launchd never spawned leaves
      // whatever the previous run wrote sitting there looking current. Say that
      // out loud, and end on `launchctl print`, the probe that always has an
      // answer (`state = not running`, `pended nondemand spawn = speculative`)
      // and is copy-pasteable because nothing follows it.
      throw new LaunchAgentError(
        `bootstrapped LaunchAgent ${plan.label} but launchd never started it`
          + `${why ? `: ${why}` : ''}`
          + `. ${path.posix.join(plan.logDir, 'daemon.err.log')} is appended to across runs,`
          + ` so when the job never ran it holds only older output`
          + `; ask launchd itself: launchctl print ${target}`,
        // No exit code when the kickstart itself exited 0: a thrown error
        // tagged `exitCode: 0` reads as success to any caller that forwards
        // the field as a process exit status.
        { exitCode: kickRes.exitCode === 0 ? undefined : kickRes.exitCode, stderr: kickRes.stderr },
      )
    }
  }

  return plan
}

/**
 * Boot out and remove a HypAware LaunchAgent. Tolerates already-unloaded
 * state and a missing plist file. Removes only the service artifact.
 * Config, recordings, and logs are left untouched.
 *
 * Waits for launchd to release the job before unlinking, on the same
 * `STOP_UNLOAD_POLL_ATTEMPTS` budget {@link stopLaunchAgent} spends: `bootout`
 * is asynchronous, and this one is aimed at a live serving daemon, so the
 * teardown is the whole stop window rather than a fraction of it.
 *
 * The unlink happens even when the job never unloads, and the failure is
 * raised after it. Removal is what the command is for, and a plist left on
 * disk is a service launchd loads again at the next login. Reporting success
 * over a daemon that is still serving is the half of that trade the caller
 * cannot recover from, so the timeout is a failure.
 *
 * @param {{ label?: string, plistDir?: string, homeDir?: string, launchctl?: LaunchctlAdapter, userDomain?: string, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<void>}
 * @ref LLP 0206#d1 [constrained-by]: the detach sweep runs only on a teardown that succeeded, so a job launchd never released has to report failure rather than let clients be detached from a port that may still answer
 */
export async function uninstallLaunchAgent(options) {
  const { launchctl, label, target } = resolveTarget(options)
  const plistDir = options.plistDir ?? defaultPlistDir(options.homeDir)
  const plistPath = plistPathFor(plistDir, label)

  if (!fs.existsSync(plistPath)) return
  // A bootout the adapter could not run is not a reason to abandon the
  // removal (launchd answers a teardown it already finished with `3: No such
  // process`, and the probe below is the verdict either way), but its reason
  // is kept for the failure rather than discarded (#2340).
  /** @type {Error | undefined} */
  let bootoutErr
  const booted = await step('bootout', () => launchctl.bootout([target]))
    .catch(function(err) { bootoutErr = asError(err); return undefined })
  // A probe that could not be run at all is no more an unload than a bootout
  // that could not be run, and no more a reason to abandon the removal: a
  // `launchctl` the host cannot spawn rejects here (the #1386 shape), and so
  // does the suite's own refusal to touch a real launchd. Unlink on that path
  // too, and let the failure below carry the reason the unload went
  // unconfirmed.
  /** @type {Error | undefined} */
  let probeErr
  const unloaded = await waitUntilUnloaded(launchctl, target, options.sleep ?? defaultSleep, STOP_UNLOAD_POLL_ATTEMPTS)
    .catch(function(err) { probeErr = asError(err); return undefined })
  unlinkServiceFile(plistPath)
  if (unloaded?.released) return
  throw unconfirmedUninstallError({ label, target, plistPath, booted, bootoutErr, last: unloaded?.last, probeErr })
}

const EVIDENCE_MAX_CHARS = 300

/**
 * One piece of launchctl output, trimmed to a line an operator can read and
 * capped so a runaway stderr cannot grow the message without bound.
 *
 * @param {string | undefined} text
 * @returns {string}
 */
function evidence(text) {
  const flat = (text || '').trim().replace(/\s+/g, ' ')
  return flat.length > EVIDENCE_MAX_CHARS ? `${flat.slice(0, EVIDENCE_MAX_CHARS)}...` : flat
}

/**
 * @param {unknown} err
 * @returns {Error}
 */
function asError(err) {
  return err instanceof Error ? err : new Error(String(err))
}

/**
 * The failure an uninstall raises when launchd never confirmed the release.
 * It says only what was observed: the plist removal is confirmed, the bootout
 * was attempted (and how it answered), and the job's release is unconfirmed.
 * A probe that failed is reported as a failed probe, never as proof the job
 * is still loaded. The bootout's reason leads, because it is the causal one
 * when both stages failed (#2340), and the original rejection rides along as
 * `cause`.
 *
 * @param {{ label: string, target: string, plistPath: string, booted: LaunchctlResult | undefined, bootoutErr: Error | undefined, last: LaunchctlResult | undefined, probeErr: Error | undefined }} seen
 * @returns {LaunchAgentError}
 */
function unconfirmedUninstallError(seen) {
  const { label, target, plistPath, booted, bootoutErr, last, probeErr } = seen
  const bootoutStderr = evidence(booted?.stderr)
  const bootout = bootoutErr
    ? `the bootout could not be run (${evidence(bootoutErr.message)})`
    : booted && booted.exitCode !== 0
      ? `the bootout exited ${booted.exitCode}${bootoutStderr ? ` (${bootoutStderr})` : ''}`
      : 'the bootout was accepted'
  const probeStderr = evidence(last?.stderr)
  const probe = probeErr
    ? `launchctl print could not be run (${evidence(probeErr.message)})`
    : last && last.exitCode !== 0
      ? `launchctl print kept failing (last exit ${last.exitCode}${probeStderr ? `: ${probeStderr}` : ''}), so whether the job is still loaded is unknown`
      : 'launchctl print still listed the job when the wait ran out'
  const failedBootout = booted !== undefined && booted.exitCode !== 0
  const error = new LaunchAgentError(
    `tried to boot out ${label} and removed ${plistPath}, but launchd never confirmed the job unloaded:`
      + ` ${bootout}; ${probe}`
      + `. The daemon may still be running; ask launchd itself: launchctl print ${target}`,
    // `exitCode: 0` on a thrown error reads as success to any caller that
    // forwards the field as a process exit status.
    { exitCode: failedBootout ? booted.exitCode : undefined, stderr: booted?.stderr },
  )
  const cause = bootoutErr ?? probeErr
  if (cause) error.cause = cause
  return error
}

/**
 * Load an unloaded installation, then kickstart it so it begins running.
 *
 * @param {{ label?: string, launchctl?: LaunchctlAdapter, userDomain?: string, homeDir?: string, plistDir?: string, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<void>}
 */
export async function startLaunchAgent(options) {
  const { launchctl, label, target, userDomain } = resolveTarget(options)
  const status = await step('print', () => launchctl.print([target]), [113])
  const bootstrapped = status.exitCode === 113
  if (bootstrapped) {
    const plistPath = plistPathFor(options.plistDir ?? defaultPlistDir(options.homeDir), label)
    ensure(await step('bootstrap', () => launchctl.bootstrap([userDomain, plistPath])), `bootstrap ${label}`)
  } else {
    ensure(status, `print ${label}`)
  }
  const kickRes = await step('kickstart', () => launchctl.kickstart([target]))
  // The arm that kickstarts a job launchd is already holding has no pid of its
  // own to check, so its kickstart's exit code is the only verdict available
  // and it is left reading it, exactly as it did before.
  if (!bootstrapped) {
    ensure(kickRes, `kickstart ${label}`)
    return
  }
  // Only the path that just bootstrapped has to prove a pid, and it is the
  // exact shape #1036 was: a label bootstrapped seconds after an instance of
  // it was booted out, whose initial spawn launchd can leave pended forever
  // (`state = not running`, `runs = 0`, `pended nondemand spawn =
  // speculative`) while both bootstrap and kickstart exit 0. Stop-then-start
  // is now a documented pair, and `hyp daemon start` is what `hyp status`
  // recommends after a stop, so the reassurance has to be worth something.
  //
  // Which also means the kickstart's exit code stops being the gate here, for
  // the reason `installLaunchAgent` above already does not read it: the plist
  // this just bootstrapped carries `RunAtLoad`, so launchd may well have
  // spawned the job before the kickstart landed, and launchd answers that with
  // `3: No such process` or `Operation already in progress`. Raising on it
  // would fail `hyp daemon start` over a daemon that is running - the same
  // wrong verdict `hyp daemon stop` used to return on bootout's exit code, and
  // reached by the same race, since a stop is what bootstraps here seconds
  // later. The pid is the gate; the kickstart's stderr rides the failure.
  // @ref LLP 0317#install-means-running [implements]: a bootstrap+kickstart reports success only once launchd shows a pid
  // @ref LLP 0317#kickstart-then-verify [implements]: the kickstart's exit code is not the gate, and its stderr is carried only when no pid ever appeared
  const pid = await waitForRunningPid(launchctl, target, options.sleep ?? defaultSleep)
  if (pid !== undefined) return
  const why = (kickRes.stderr || '').trim().replace(/\.+$/, '')
  throw new LaunchAgentError(
    `bootstrapped LaunchAgent ${label} but launchd never started it`
      + `${why ? `: ${why}` : ''}`
      + `; ask launchd itself: launchctl print ${target}`,
    // No exit code when the kickstart itself exited 0: a thrown error tagged
    // `exitCode: 0` reads as success to any caller that forwards the field as
    // a process exit status.
    { exitCode: kickRes.exitCode === 0 ? undefined : kickRes.exitCode, stderr: kickRes.stderr },
  )
}

/**
 * Unload the service so KeepAlive cannot respawn it. Preserve the plist.
 * @param {{ label?: string, launchctl?: LaunchctlAdapter, userDomain?: string, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<void>}
 */
export async function stopLaunchAgent(options) {
  const { launchctl, label, target } = resolveTarget(options)
  const status = await step('print', () => launchctl.print([target]), [113])
  if (status.exitCode === 113) return
  ensure(status, `print ${label}`)
  // bootout's exit code is not the gate, for the same reason neither the
  // install nor the uninstall path above gates on it: launchd answers a teardown
  // it has not finished with `36: Operation now in progress`, and one the job
  // completed between the print above and here with `3: No such process`.
  // Both are stops that worked, and a daemon with any shutdown work to do is
  // the common case here rather than the edge - this is the one bootout call
  // aimed at a live serving process. The poll is the fact. bootout's own
  // stderr is folded into the failure instead, so a refusal that leaves the
  // job loaded (a denied bootout) still says why.
  const booted = await step('bootout', () => launchctl.bootout([target]))
  const sleep = options.sleep ?? defaultSleep
  const unloaded = await waitUntilUnloaded(launchctl, target, sleep, STOP_UNLOAD_POLL_ATTEMPTS)
  if (unloaded.released) return
  // A probe that kept failing to the end of the window is reported as the
  // probe failure it is, not as a job launchd is known to still hold.
  if (unloaded.last && unloaded.last.exitCode !== 0) ensure(unloaded.last, `print ${label}`)
  const why = (booted.stderr || '').trim() || (booted.exitCode === 0 ? '' : `exit ${booted.exitCode}`)
  throw new LaunchAgentError(
    `failed to bootout ${label}: the service did not unload${why ? `: ${why}` : ''}`,
    // No exit code when the bootout itself exited 0: a thrown error tagged
    // `exitCode: 0` reads as success to any caller that forwards the field
    // as a process exit status.
    { exitCode: booted.exitCode === 0 ? undefined : booted.exitCode, stderr: booted.stderr },
  )
}

/**
 * Restart the installed LaunchAgent. A loaded one takes
 * `launchctl kickstart -k`, so the running process is terminated and then
 * re-started without touching the loaded plist. One launchd is not holding
 * (`hyp daemon stop` boots it out and leaves the plist) is loaded back in
 * through {@link startLaunchAgent} instead, which is what makes restart a
 * usable recovery from a stop rather than an error.
 *
 * @param {{ label?: string, launchctl?: LaunchctlAdapter, userDomain?: string, homeDir?: string, plistDir?: string, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<void>}
 */
export async function restartLaunchAgent(options) {
  const { launchctl, label, target } = resolveTarget(options)
  const status = await step('print', () => launchctl.print([target]), [113])
  if (status.exitCode === 113) return startLaunchAgent(options)
  ensure(status, `print ${label}`)
  ensure(await step('kickstart -k', () => launchctl.kickstart(['-k', target])), `kickstart -k ${label}`)
}

/**
 * Query whether the plist file is on disk.
 *
 * @param {{ label?: string, plistDir?: string, homeDir?: string }} options
 * @returns {boolean}
 */
export function isLaunchAgentInstalled(options) {
  const label = options.label ?? LAUNCH_LABEL
  const plistDir = options.plistDir ?? defaultPlistDir(options.homeDir)
  return fs.existsSync(plistPathFor(plistDir, label))
}

/**
 * The program and script a written LaunchAgent starts (`ProgramArguments`
 * 0 and 1), read back from the plist {@link buildPlist} wrote, or null when
 * there is none or it holds no such array. Status uses it to tell a service
 * whose node was deleted under it from one that merely stopped.
 *
 * @param {{ label?: string, plistDir?: string, homeDir?: string }} options
 * @returns {{ node: string, bin: string | null } | null}
 */
export function readLaunchAgentProgram(options) {
  const label = options.label ?? LAUNCH_LABEL
  const plistDir = options.plistDir ?? defaultPlistDir(options.homeDir)
  let text
  try {
    text = fs.readFileSync(plistPathFor(plistDir, label), 'utf8')
  } catch {
    return null
  }
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)
  if (!array) return null
  const args = [...array[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unescapeXml(m[1]))
  if (args.length === 0) return null
  return { node: args[0], bin: args[1] ?? null }
}

/**
 * The inverse of {@link escapeXml}, `&amp;` last so an escaped `&lt;` stays
 * literal text.
 *
 * @param {string} value
 * @returns {string}
 */
function unescapeXml(value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/**
 * Query the runtime status of a LaunchAgent via `launchctl print`.
 *
 * Returns `{ loaded: false }` when launchctl reports the service is
 * not in its domain. When loaded, includes a `pid` only if the agent
 * currently has a running process.
 *
 * Only 113 says the service is not in the domain. Any other nonzero exit is
 * launchctl failing to answer, which is still not loaded but is marked
 * `unreachable` so a caller does not read it as "nothing running" (#1406).
 * @ref LLP 0545#unreachable [implements]: a print that did not answer is a probe that never ran
 *
 * @param {{ label?: string, launchctl?: LaunchctlAdapter, userDomain?: string, homeDir?: string, platform?: NodeJS.Platform }} options
 * @returns {Promise<{ loaded: boolean, pid?: number, unreachable?: boolean }>}
 */
export async function launchAgentStatus(options) {
  const { launchctl, target } = resolveTarget(options)
  const result = await launchctl.print([target])
  if (result.exitCode === 113) return { loaded: false }
  if (result.exitCode !== 0) return { loaded: false, unreachable: true }
  const pid = parsePrintedPid(result.stdout)
  return pid === undefined ? { loaded: true } : { loaded: true, pid }
}

/**
 * Extract the numeric PID from a `launchctl print <target>` block.
 *
 * @param {string} stdout
 * @returns {number | undefined}
 */
function parsePrintedPid(stdout) {
  const match = /\bpid\s*=\s*(\d+)/i.exec(stdout)
  if (!match) return undefined
  const n = Number.parseInt(match[1], 10)
  return Number.isInteger(n) && n > 0 ? n : undefined
}
