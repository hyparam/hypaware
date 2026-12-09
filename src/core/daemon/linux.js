// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import {
  SYSTEMD_UNIT_BASE,
  defaultLogDir,
  defaultUnitDir,
  stableNodePath,
  unitFileName,
} from './platform.js'
import {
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
 *   SystemctlResult,
 *   SystemctlAdapter,
 *   BuildUnitOptions,
 *   PlanSystemdInstallOptions,
 *   SystemdInstallPlan,
 * } from '../../../src/core/daemon/types.js'
 */

export class SystemdUnitError extends ServiceOpError {
  /**
   * @param {string} message
   * @param {{ exitCode?: number, stderr?: string }} [opts]
   */
  constructor(message, opts) {
    super(message, opts)
    this.name = 'SystemdUnitError'
  }
}

/** @type {SystemctlAdapter} */
export const realSystemctl = {
  daemonReload() { return runServiceCommand('systemctl', ['--user', 'daemon-reload']) },
  enable(unit) { return runServiceCommand('systemctl', ['--user', 'enable', unit]) },
  disable(unit) { return runServiceCommand('systemctl', ['--user', 'disable', unit]) },
  start(unit) { return runServiceCommand('systemctl', ['--user', 'start', unit]) },
  stop(unit) { return runServiceCommand('systemctl', ['--user', 'stop', unit]) },
  restart(unit) { return runServiceCommand('systemctl', ['--user', 'restart', unit]) },
  status(unit) { return runServiceCommand('systemctl', ['--user', 'status', unit]) },
  show(unit) {
    return runServiceCommand('systemctl', ['--user', 'show', unit, '--property=LoadState,ActiveState,MainPID'])
  },
}

/**
 * Throw a {@link SystemdUnitError} when a systemctl command failed.
 *
 * @param {SystemctlResult} res
 * @param {string} what
 * @returns {SystemctlResult}
 */
function ensure(res, what) {
  return ensureOk(res, what, SystemdUnitError)
}

/**
 * Throw a {@link SystemdUnitError} when a filesystem step of the install
 * failed.
 *
 * @template T
 * @param {() => T} fn
 * @param {string} what
 * @returns {T}
 */
function ensureFs(fn, what) {
  return ensureFsOp(fn, what, SystemdUnitError)
}

/**
 * One logged `systemctl --user` step (see {@link loggedServiceCommand}).
 *
 * @param {string} subcommand
 * @param {() => Promise<SystemctlResult>} run
 * @returns {Promise<SystemctlResult>}
 */
function step(subcommand, run) {
  return loggedServiceCommand('systemctl', subcommand, run)
}

/**
 * Resolve the systemctl adapter, label, and unit file name shared by
 * every systemd operation.
 *
 * @param {{ label?: string, systemctl?: SystemctlAdapter }} options
 */
function resolveUnit(options) {
  const systemctl = options.systemctl ?? realSystemctl
  const label = options.label ?? SYSTEMD_UNIT_BASE
  return { systemctl, label, unitName: unitFileName(label) }
}

/**
 * Build the body of the HypAware systemd `.service` unit.
 *
 * Output is deterministic for the same inputs so tests can compare
 * against fixed strings. ExecStart arguments are double-quoted only
 * when they contain characters outside the safe set; Environment
 * values are always quoted.
 *
 * @param {BuildUnitOptions} options
 * @returns {string} The unit file content with a trailing newline.
 */
export function buildUnit(options) {
  const label = options.label ?? SYSTEMD_UNIT_BASE
  const description = options.description ?? `HypAware daemon (${label})`
  const restart = options.restart !== false
  const restartSec = typeof options.restartSec === 'number' ? options.restartSec : 5
  const { nodePath, binPath, configPath, logDir, env } = options

  if (!nodePath || typeof nodePath !== 'string') throw new SystemdUnitError('nodePath is required')
  if (!binPath || typeof binPath !== 'string') throw new SystemdUnitError('binPath is required')
  if (!configPath || typeof configPath !== 'string') throw new SystemdUnitError('configPath is required')
  if (!logDir || typeof logDir !== 'string') throw new SystemdUnitError('logDir is required')

  const stdoutPath = path.posix.join(logDir, 'daemon.out.log')
  const stderrPath = path.posix.join(logDir, 'daemon.err.log')

  /** @type {string[]} */
  const execArgs = [
    quoteExecArg(nodePath),
    quoteExecArg(binPath),
    'daemon',
    'run',
  ]
  execArgs.push('--config', quoteExecArg(configPath))

  const lines = [
    '[Unit]',
    `Description=${description}`,
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execArgs.join(' ')}`,
    `Restart=${restart ? 'always' : 'no'}`,
  ]
  if (restart) lines.push(`RestartSec=${restartSec}`)
  lines.push(
    `StandardOutput=append:${stdoutPath}`,
    `StandardError=append:${stderrPath}`,
  )

  if (env !== undefined) {
    if (env === null || typeof env !== 'object' || Array.isArray(env)) {
      throw new SystemdUnitError('env must be an object of string values')
    }
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== 'string') {
        throw new SystemdUnitError(`env.${key} must be a string`)
      }
      lines.push(`Environment="${escapeQuoted(key)}=${escapeQuoted(value)}"`)
    }
  }

  lines.push(
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  )

  return lines.join('\n')
}

/**
 * @param {string} value
 * @returns {string}
 */
function quoteExecArg(value) {
  if (/^[A-Za-z0-9_\-./:=@%+]+$/.test(value)) return value
  return `"${escapeQuoted(value)}"`
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeQuoted(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * @param {string} unitDir
 * @param {string} [label]
 * @returns {string}
 */
export function unitPathFor(unitDir, label = SYSTEMD_UNIT_BASE) {
  return path.posix.join(unitDir, unitFileName(label))
}

/**
 * Build the install plan without touching disk. Used by the dry-run
 * JSON output and the smoke flow.
 *
 * @param {PlanSystemdInstallOptions} options
 * @returns {SystemdInstallPlan}
 * @ref LLP 0017#install-global-package-then-service-manager [implements]: systemd user unit pointed at the stable global binary, never an npx path
 */
export function planSystemdInstall(options) {
  const label = options.label ?? SYSTEMD_UNIT_BASE
  const unitDir = options.unitDir ?? defaultUnitDir(options.homeDir)
  const logDir = options.logDir ?? defaultLogDir(options.homeDir)
  const nodePath = options.nodePath ?? stableNodePath(process.execPath)
  // A self-repair that fails puts the file it replaced back verbatim, which
  // may be an older shape buildUnit no longer renders (LLP 0636#rollback).
  const content = options.content ?? buildUnit({
    label,
    description: options.description,
    nodePath,
    binPath: options.binPath,
    configPath: options.configPath,
    logDir,
    env: options.env,
    restart: options.restart,
    restartSec: options.restartSec,
    foreground: options.foreground,
  })
  const unitName = unitFileName(label)
  const targetPath = unitPathFor(unitDir, label)
  return {
    platform: 'linux',
    label,
    unitName,
    targetPath,
    content,
    binPath: options.binPath,
    configPath: options.configPath,
    logDir,
    nodePath,
    unitDir,
    manageCommands: [
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', unitName],
      ['systemctl', '--user', 'restart', unitName],
      ['systemctl', '--user', 'stop', unitName],
      ['systemctl', '--user', 'status', unitName],
    ],
  }
}

const SPAWN_POLL_ATTEMPTS = 20 // ~2s ceiling at 100ms each
const SPAWN_POLL_INTERVAL_MS = 100

/**
 * Poll `systemctl --user show <unit>` until it reports a live MainPID, or
 * the bound elapses. `restart` returning 0 on a `Type=simple` unit means
 * systemd accepted the job, not that a process is running, so the pid is
 * the only thing that answers "is the daemon up".
 *
 * @param {SystemctlAdapter} systemctl
 * @param {string} unitName
 * @param {(ms: number) => Promise<void>} sleep
 * @returns {Promise<number | undefined>} the MainPID, or undefined if it never ran
 */
async function waitForMainPid(systemctl, unitName, sleep) {
  /** @type {SystemctlResult | undefined} */
  let last
  const startedAt = Date.now()
  for (let i = 0; i < SPAWN_POLL_ATTEMPTS; i += 1) {
    last = await systemctl.show(unitName)
    if (last.exitCode === 0) {
      const pid = parsePid(parseShowOutput(last.stdout).MainPID)
      if (pid !== undefined) {
        logServiceWait('systemctl', 'daemon.wait_for_pid', { ok: true, attempts: i + 1, startedAt, pid, last })
        return pid
      }
    }
    await sleep(SPAWN_POLL_INTERVAL_MS)
  }
  logServiceWait('systemctl', 'daemon.wait_for_pid', { ok: false, attempts: SPAWN_POLL_ATTEMPTS, startedAt, last })
  return undefined
}

/**
 * Install or refresh a HypAware systemd user unit. Writes the unit
 * file atomically, runs `daemon-reload` so systemd picks up the new
 * content, then `enable` for persistence and `restart` to (re)start
 * the service.
 *
 * The install does not return until the unit is observably running: it
 * polls for a MainPID and re-issues `start` once before giving up, so
 * "install succeeded" carries the same promise it does on macOS.
 *
 * @param {PlanSystemdInstallOptions & { systemctl?: SystemctlAdapter, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<SystemdInstallPlan>}
 * @ref LLP 0317#install-means-running [implements]: a started unit with no MainPID is a failed install, not a successful one
 */
export async function installSystemdUnit(options) {
  const plan = planSystemdInstall(options)
  const systemctl = options.systemctl ?? realSystemctl
  const sleep = options.sleep ?? defaultSleep

  ensureFs(function() { fs.mkdirSync(plan.unitDir, { recursive: true }) }, `create ${plan.unitDir}`)
  ensureFs(function() { fs.mkdirSync(plan.logDir, { recursive: true }) }, `create ${plan.logDir}`)

  writeServiceFile(plan.targetPath, plan.content, SystemdUnitError)

  ensure(await step('daemon-reload', () => systemctl.daemonReload()), 'systemctl --user daemon-reload')
  ensure(await step('enable', () => systemctl.enable(plan.unitName)), `enable ${plan.unitName}`)
  ensure(await step('restart', () => systemctl.restart(plan.unitName)), `restart ${plan.unitName}`)

  let pid = await waitForMainPid(systemctl, plan.unitName, sleep)
  if (pid === undefined) {
    // `start` on an already-active unit is a no-op, so this costs nothing
    // when the restart did take and is the one retry worth spending.
    const startRes = await step('start', () => systemctl.start(plan.unitName))
    pid = await waitForMainPid(systemctl, plan.unitName, sleep)
    if (pid === undefined) {
      // Say why, and where to look next: `hyp daemon install` prints only
      // the message, so a reason carried on the error alone never reaches
      // the person this failure exists to tell (`ensureOk` folds it in too).
      // Trailing period stripped because the clause after it opens with the
      // log path: real systemctl stderr ends in one ("Unit hypaware.service
      // not found."), and "not found.. /path" reads as a typo in the one
      // message whose job is to be read carefully.
      const why = (startRes.stderr || '').trim().replace(/\.+$/, '')
      // The log is the second place to look, not the first. The unit writes
      // stderr with `StandardError=append:`, never truncating, so a unit
      // systemd never spawned leaves whatever the previous run wrote sitting
      // there looking current. Say that out loud, and end on `systemctl --user
      // status`, which always has an answer and is copy-pasteable because
      // nothing follows it.
      throw new SystemdUnitError(
        `started ${plan.unitName} but systemd never reported a running process`
          + `${why ? `: ${why}` : ''}`
          + `. ${path.posix.join(plan.logDir, 'daemon.err.log')} is appended to across runs,`
          + ` so when the unit never ran it holds only older output`
          + `; ask systemd itself: systemctl --user status ${plan.unitName}`,
        // No exit code when the start itself exited 0: a thrown error tagged
        // `exitCode: 0` reads as success to any caller that forwards the
        // field as a process exit status.
        { exitCode: startRes.exitCode === 0 ? undefined : startRes.exitCode, stderr: startRes.stderr },
      )
    }
  }

  return plan
}

/**
 * Stop, disable, and remove a HypAware systemd unit. Tolerates
 * already-stopped / already-disabled state and a missing unit file.
 * Removes only the service artifact. Config, recordings, and logs are
 * left untouched.
 *
 * @param {{ label?: string, unitDir?: string, homeDir?: string, systemctl?: SystemctlAdapter }} options
 * @returns {Promise<void>}
 */
export async function uninstallSystemdUnit(options) {
  const { systemctl, label, unitName } = resolveUnit(options)
  const unitDir = options.unitDir ?? defaultUnitDir(options.homeDir)
  const unitPath = unitPathFor(unitDir, label)

  if (!fs.existsSync(unitPath)) return

  await step('stop', () => systemctl.stop(unitName)).catch(function() { /* best-effort */ })
  await step('disable', () => systemctl.disable(unitName)).catch(function() { /* best-effort */ })
  unlinkServiceFile(unitPath)
  await step('daemon-reload', () => systemctl.daemonReload()).catch(function() { /* best-effort */ })
}

/**
 * Start an installed systemd user unit.
 *
 * @param {{ label?: string, systemctl?: SystemctlAdapter }} options
 * @returns {Promise<void>}
 */
export async function startSystemdUnit(options) {
  const { systemctl, unitName } = resolveUnit(options)
  ensure(await step('start', () => systemctl.start(unitName)), `start ${unitName}`)
}

/**
 * Stop without disabling or removing the installed unit.
 * @param {{ label?: string, systemctl?: SystemctlAdapter }} options
 * @returns {Promise<void>}
 */
export async function stopSystemdUnit(options) {
  const { systemctl, unitName } = resolveUnit(options)
  ensure(await step('stop', () => systemctl.stop(unitName)), `stop ${unitName}`)
}

/**
 * Restart an installed systemd user unit.
 *
 * @param {{ label?: string, systemctl?: SystemctlAdapter }} options
 * @returns {Promise<void>}
 */
export async function restartSystemdUnit(options) {
  const { systemctl, unitName } = resolveUnit(options)
  ensure(await step('restart', () => systemctl.restart(unitName)), `restart ${unitName}`)
}

/**
 * Query whether the unit file is on disk.
 *
 * @param {{ label?: string, unitDir?: string, homeDir?: string }} options
 * @returns {boolean}
 */
export function isSystemdUnitInstalled(options) {
  const label = options.label ?? SYSTEMD_UNIT_BASE
  const unitDir = options.unitDir ?? defaultUnitDir(options.homeDir)
  return fs.existsSync(unitPathFor(unitDir, label))
}

/**
 * The program and script a written unit starts (the first two `ExecStart`
 * words), read back from the unit {@link buildUnit} wrote, or null when there
 * is none or it has no `ExecStart`. Status uses it to tell a service whose
 * node was deleted under it from one that merely stopped.
 *
 * @param {{ label?: string, unitDir?: string, homeDir?: string }} options
 * @returns {{ node: string, bin: string | null } | null}
 */
export function readSystemdUnitProgram(options) {
  const label = options.label ?? SYSTEMD_UNIT_BASE
  const unitDir = options.unitDir ?? defaultUnitDir(options.homeDir)
  let text
  try {
    text = fs.readFileSync(unitPathFor(unitDir, label), 'utf8')
  } catch {
    return null
  }
  const line = /^ExecStart=(.*)$/m.exec(text)
  if (!line) return null
  // The words quoteExecArg writes: bare, or double-quoted with \\ and \" escaped.
  const words = [...line[1].matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)]
    .map((m) => m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2])
  if (words.length === 0) return null
  return { node: words[0], bin: words[1] ?? null }
}

/**
 * Query the runtime status of the systemd user unit via
 * `systemctl --user show <unit>`.
 *
 * `show` answers an unknown unit with exit 0 and `LoadState=not-found`, so a
 * nonzero exit is systemctl failing to answer at all ("Failed to connect to
 * bus" with no user session). That is not loaded and also says so (#1406).
 * @ref LLP 0545#unreachable [implements]: a nonzero `show` is a probe that never ran
 *
 * @param {{ label?: string, systemctl?: SystemctlAdapter, homeDir?: string, platform?: NodeJS.Platform }} options
 * @returns {Promise<{ loaded: boolean, active?: boolean, pid?: number, unreachable?: boolean }>}
 */
export async function systemdUnitStatus(options) {
  const { systemctl, unitName } = resolveUnit(options)
  const result = await systemctl.show(unitName)
  if (result.exitCode !== 0) return { loaded: false, unreachable: true }
  const props = parseShowOutput(result.stdout)
  if (props.LoadState !== 'loaded') return { loaded: false }
  const pid = parsePid(props.MainPID)
  const active = unitIsSupervised(props.ActiveState)
  return pid === undefined ? { loaded: true, active } : { loaded: true, active, pid }
}

/**
 * Is systemd currently keeping this unit up? `LoadState` cannot answer it: a
 * unit stopped by `systemctl --user stop` stays `loaded`, which is the whole
 * reason `hyp daemon stop` preserves the installation. `ActiveState` is what
 * separates them, and `show` has always asked for it (it is in the same
 * `--property` list as `MainPID`), so this reads a value already on the wire.
 *
 * It is not `MainPID > 0` either: `Restart=always` leaves a crash-looping unit
 * with no MainPID for the whole `RestartSec` gap while systemd is still very
 * much going to respawn it. That gap is exactly when an operator reaches for
 * `hyp daemon stop`, and a stop routed anywhere but through systemd during it
 * is a stop that does not happen.
 *
 * Named forwards, not as `!== 'inactive'`: an unrecognised or missing
 * `ActiveState` is not evidence of supervision, and `failed` is systemd having
 * given up (`StartLimitBurst` spent), which is not supervision either.
 *
 * @param {string | undefined} activeState
 * @returns {boolean}
 */
function unitIsSupervised(activeState) {
  return activeState === 'active'
    || activeState === 'activating'
    || activeState === 'reloading'
    || activeState === 'deactivating'
}

/**
 * @param {string} stdout
 * @returns {Record<string,string>}
 */
function parseShowOutput(stdout) {
  /** @type {Record<string,string>} */
  const out = {}
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    out[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return out
}

/**
 * @param {string | undefined} value
 * @returns {number | undefined}
 */
function parsePid(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const n = Number.parseInt(value, 10)
  return Number.isInteger(n) && n > 0 ? n : undefined
}
