// @ts-check

// A service file this install wrote, naming a versioned Homebrew node that
// `brew upgrade node` deletes, rewrites itself to the formula's stable path
// (issue #3079, LLP 0636). The hourly gate lives in service_repair_gate.js;
// this module runs only when that gate is due, and its repair only in the
// detached `hyp daemon install --repair-pinned-node`.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { getLogger } from '../observability/index.js'
import { readLocalConfigAutoUpdate, readSelfUpdateState, classifySelfProvenance } from '../update/self_update.js'
import { atomicWriteFileSync, atomicWriteJsonSync } from '../util/fs_atomic.js'
import { daemonRunDir } from '../runtime/paths.js'
import { appendDaemonLog } from './logs.js'
import { buildUnit, installSystemdUnit, readSystemdUnitProgram, realSystemctl } from './linux.js'
import { buildPlist, installLaunchAgent, readLaunchAgentProgram, realLaunchctl } from './macos.js'
import { LAUNCH_LABEL, SYSTEMD_UNIT_BASE, cellarNode, stableNodePath } from './platform.js'
import { runServiceCommand } from './service_ops.js'
import {
  SERVICE_REPAIR_BACKOFF_MS,
  SERVICE_REPAIR_CHECK_INTERVAL_MS,
  serviceFilePath,
  serviceRepairRecordPath,
  setNextServiceRepairCheck,
} from './service_repair_gate.js'

/**
 * @import { LaunchctlAdapter, SystemctlAdapter } from '../../../src/core/daemon/types.js'
 */

/** A probe that has not answered in this long is not going to. */
const PROBE_TIMEOUT_MS = 5000
/** A lock older than this belongs to a run that died; the repair itself takes seconds. */
const LOCK_STALE_MS = 10 * 60 * 1000

// Reasons a run stops without writing. The permanent ones wait a day before
// the next look; the rest keep the hourly cadence.
const LONG_SKIPS = new Set(['not_ours', 'no_stable_node', 'auto_update_off'])

/**
 * @param {string} value
 * @returns {string}
 */
function unescapeXml(value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/**
 * Split `[node, bin, 'daemon', 'run', ('--foreground',) '--config', path]`
 * into its parts, or null for any other argument list. Until #1707 (first in
 * v1.35.0) both renderers put `--foreground` after `daemon run`; installs from
 * then still run that shape, and `daemon run` still accepts the flag.
 *
 * @param {string[]} args
 * @returns {{ nodePath: string, binPath: string, configPath: string, shape: 'current' | 'pre-1.35' } | null}
 */
function splitProgram(args) {
  if (args[2] !== 'daemon' || args[3] !== 'run') return null
  if (args.length === 6 && args[4] === '--config') {
    return { nodePath: args[0], binPath: args[1], configPath: args[5], shape: 'current' }
  }
  if (args.length === 7 && args[4] === '--foreground' && args[5] === '--config') {
    return { nodePath: args[0], binPath: args[1], configPath: args[6], shape: 'pre-1.35' }
  }
  return null
}

/**
 * The log folder both log paths sit in, by the names the renderers give them.
 *
 * @param {string} stdoutPath
 * @param {string} stderrPath
 * @returns {string | null}
 */
function logDirOf(stdoutPath, stderrPath) {
  const dir = path.posix.dirname(stdoutPath)
  if (path.posix.basename(stdoutPath) !== 'daemon.out.log') return null
  return stderrPath === path.posix.join(dir, 'daemon.err.log') ? dir : null
}

/**
 * Recognize a LaunchAgent plist as one `buildPlist` wrote: parse it, render
 * it again from what was parsed, and require the same bytes. A hand edit,
 * another label, a key we never write or any other argument list fails.
 *
 * @ref LLP 0636#ours [implements]: a byte-for-byte rebuild in one of the two shapes this repo wrote
 * @param {string} text
 * @returns {{ label: string, nodePath: string, binPath: string, configPath: string, logDir: string, env?: Record<string, string>, keepAlive: boolean, runAtLoad: boolean, shape: 'current' | 'pre-1.35' } | null}
 */
export function recognizePlist(text) {
  const string = (/** @type {string} */ key) => {
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text)
    return m ? unescapeXml(m[1]) : null
  }
  const flag = (/** @type {string} */ key) => {
    const m = new RegExp(`<key>${key}</key>\\s*<(true|false)/>`).exec(text)
    return m ? m[1] === 'true' : null
  }
  const label = string('Label')
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)
  const stdoutPath = string('StandardOutPath')
  const stderrPath = string('StandardErrorPath')
  const keepAlive = flag('KeepAlive')
  const runAtLoad = flag('RunAtLoad')
  if (label !== LAUNCH_LABEL || !array || stdoutPath === null || stderrPath === null || keepAlive === null || runAtLoad === null) return null
  const program = splitProgram([...array[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unescapeXml(m[1])))
  const logDir = logDirOf(stdoutPath, stderrPath)
  if (!program || !logDir) return null
  /** @type {Record<string, string> | undefined} */
  let env
  const envBlock = /<key>EnvironmentVariables<\/key>\s*(?:<dict\/>|<dict>([\s\S]*?)<\/dict>)/.exec(text)
  if (envBlock) {
    env = {}
    for (const m of (envBlock[1] ?? '').matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) env[unescapeXml(m[1])] = unescapeXml(m[2])
  }
  const values = { label, nodePath: program.nodePath, binPath: program.binPath, configPath: program.configPath, logDir, ...(env ? { env } : {}), keepAlive, runAtLoad }
  let rebuilt
  try {
    rebuilt = buildPlist(values)
  } catch {
    return null
  }
  if (program.shape === 'pre-1.35') rebuilt = rebuilt.replace('    <string>run</string>\n', '    <string>run</string>\n    <string>--foreground</string>\n')
  return rebuilt === text ? { ...values, shape: program.shape } : null
}

/**
 * The words of a systemd `ExecStart` line, as `quoteExecArg` writes them.
 *
 * @param {string} line
 * @returns {string[]}
 */
function execWords(line) {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2])
}

/**
 * Recognize a systemd user unit as one `buildUnit` wrote, the same way as
 * {@link recognizePlist}.
 *
 * @ref LLP 0636#ours [implements]: a byte-for-byte rebuild in one of the two shapes this repo wrote
 * @param {string} text
 * @returns {{ description: string, nodePath: string, binPath: string, configPath: string, logDir: string, env?: Record<string, string>, restart: boolean, restartSec: number, shape: 'current' | 'pre-1.35' } | null}
 */
export function recognizeUnit(text) {
  const field = (/** @type {string} */ key) => {
    const m = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
    return m ? m[1] : null
  }
  const description = field('Description')
  const exec = field('ExecStart')
  const restartValue = field('Restart')
  const stdoutValue = field('StandardOutput')
  const stderrValue = field('StandardError')
  if (description === null || exec === null || restartValue === null || stdoutValue === null || stderrValue === null) return null
  if (!stdoutValue.startsWith('append:') || !stderrValue.startsWith('append:')) return null
  const program = splitProgram(execWords(exec))
  const logDir = logDirOf(stdoutValue.slice(7), stderrValue.slice(7))
  if (!program || !logDir) return null
  const restart = restartValue === 'always'
  const restartSec = Number(field('RestartSec') ?? 5)
  /** @type {Record<string, string> | undefined} */
  let env
  for (const m of text.matchAll(/^Environment="((?:[^"\\]|\\.)*)"$/gm)) {
    const pair = m[1].replace(/\\(.)/g, '$1')
    const eq = pair.indexOf('=')
    if (eq < 0) return null
    ;(env ??= {})[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  const values = { description, nodePath: program.nodePath, binPath: program.binPath, configPath: program.configPath, logDir, ...(env ? { env } : {}), restart, restartSec }
  let rebuilt
  try {
    rebuilt = buildUnit({ label: SYSTEMD_UNIT_BASE, ...values })
  } catch {
    return null
  }
  if (program.shape === 'pre-1.35') rebuilt = rebuilt.replace(/^(ExecStart=.* daemon run) --config /m, '$1 --foreground --config ')
  return rebuilt === text ? { ...values, shape: program.shape } : null
}

/**
 * The node a pinned service should name instead: the same formula at the
 * version Homebrew links now. While the old path exists, `stableNodePath`
 * proves the link runs that very binary; once it is gone (the host is
 * already broken), the formula's `opt` link, else `<prefix>/bin/node` when it
 * resolves into the same formula's Cellar. Null when neither is there.
 *
 * @ref LLP 0636#choose [implements]: the same formula, at its current version
 * @param {string} oldNode
 * @param {{ realpathSync(p: string): string }} [fsImpl]
 * @returns {string | null}
 */
export function chooseStableNode(oldNode, fsImpl = fs) {
  const cellar = cellarNode(oldNode)
  if (!cellar) return null
  const { prefix, formula } = cellar
  let oldExists = true
  try {
    fsImpl.realpathSync(oldNode)
  } catch {
    oldExists = false
  }
  if (oldExists) {
    const stable = stableNodePath(oldNode, fsImpl)
    return stable === oldNode ? null : stable
  }
  const opt = `${prefix}/opt/${formula}/bin/node`
  try {
    fsImpl.realpathSync(opt)
    return opt
  } catch { /* no opt link: try bin */ }
  const bin = `${prefix}/bin/node`
  try {
    if (fsImpl.realpathSync(bin).startsWith(`${prefix}/Cellar/${formula}/`)) return bin
  } catch { /* no bin link */ }
  return null
}

/**
 * The service file's path and first program, for the platform.
 *
 * @param {NodeJS.Platform} platform
 * @param {string | undefined} homeDir
 */
function serviceFile(platform, homeDir) {
  return {
    file: serviceFilePath(platform, homeDir),
    program: platform === 'darwin' ? readLaunchAgentProgram({ homeDir }) : readSystemdUnitProgram({ homeDir }),
  }
}

/**
 * The due half of the hourly check, in the process that passed the gate: read
 * the service file's first program and, only when it is a versioned Homebrew
 * node, start the detached repair and return at once. A hook never waits on
 * the service manager. Never throws.
 *
 * @ref LLP 0636#check [implements]: the repair runs detached, outside the service manager's job
 * @param {{ platform: NodeJS.Platform, homeDir?: string, env: NodeJS.ProcessEnv, binPath?: string, spawnImpl?: typeof spawn }} opts
 * @returns {boolean} whether a repair was started
 */
export function startPinnedNodeRepair(opts) {
  try {
    const { program } = serviceFile(opts.platform, opts.homeDir)
    if (!program || !cellarNode(program.node)) return false
    const binPath = opts.binPath ?? process.argv[1]
    if (!binPath) return false
    const child = (opts.spawnImpl ?? spawn)(process.execPath, [binPath, 'daemon', 'install', '--repair-pinned-node'], {
      detached: true,
      stdio: 'ignore',
      env: opts.env,
    })
    child.on?.('error', () => {})
    child.unref?.()
    return true
  } catch {
    return false
  }
}

/**
 * Take the repair lock, or null when another run holds it. A lock left by a
 * run that died is taken over once it is older than any repair takes.
 *
 * @param {string} stateRoot
 * @param {number} nowMs
 * @returns {(() => void) | null}
 */
function takeRepairLock(stateRoot, nowMs) {
  const lock = path.join(daemonRunDir(stateRoot), 'service-repair.lock')
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'))
      return () => { try { fs.unlinkSync(lock) } catch { /* already gone */ } }
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err
      let age = 0
      try { age = nowMs - fs.statSync(lock).mtimeMs } catch { continue }
      if (age < LOCK_STALE_MS) return null
      try { fs.unlinkSync(lock) } catch { /* raced */ }
    }
  }
  return null
}

/**
 * At most 300 characters of a failure, for a log line.
 *
 * @param {unknown} err
 */
function evidence(err) {
  const text = err instanceof Error ? err.message : String(err)
  return text.length > 300 ? `${text.slice(0, 300)}...` : text
}

/**
 * Whether this process can reload the job before anything is touched: a
 * process outside the user's GUI session (a hook run over SSH) may boot a
 * job out and then fail to bootstrap it, or the rollback, again. A job the
 * user stopped is not loaded, and the repair does not start it.
 *
 * @ref LLP 0636#session [implements]: the reload is proven possible before the bootout
 * @param {{ platform: NodeJS.Platform, launchctl: { managername(): Promise<{ exitCode: number, stdout: string }>, print(args: string[]): Promise<{ exitCode: number }> }, systemctl: { showEnvironment(): Promise<{ exitCode: number }>, show(unit: string): Promise<{ exitCode: number, stdout: string }> }, userDomain: string }} opts
 * @returns {Promise<null | 'no_session' | 'not_loaded'>} null when the reload can go ahead
 */
async function sessionBlock(opts) {
  if (opts.platform === 'darwin') {
    const manager = await opts.launchctl.managername()
    if (manager.exitCode !== 0 || manager.stdout.trim() !== 'Aqua') return 'no_session'
    const print = await opts.launchctl.print([`${opts.userDomain}/${LAUNCH_LABEL}`])
    if (print.exitCode === 113) return 'not_loaded'
    return print.exitCode === 0 ? null : 'no_session'
  }
  const environment = await opts.systemctl.showEnvironment()
  if (environment.exitCode !== 0) return 'no_session'
  const show = await opts.systemctl.show(`${SYSTEMD_UNIT_BASE}.service`)
  if (show.exitCode !== 0) return 'no_session'
  const state = /^ActiveState=(.*)$/m.exec(show.stdout)?.[1]
  const load = /^LoadState=(.*)$/m.exec(show.stdout)?.[1]
  return load === 'loaded' && state !== undefined && state !== 'inactive' ? null : 'not_loaded'
}

/**
 * The repair, in the detached `hyp daemon install --repair-pinned-node`:
 * recognize the file, choose the stable node, prove the reload is possible,
 * keep the old file, write the new one and reload exactly as `hyp daemon
 * install` does, and put the old file back if the reload fails.
 *
 * @ref LLP 0636#repair [implements]: one path rewritten, one restart, the old file kept and restored on failure
 * @param {{
 *   platform: NodeJS.Platform,
 *   homeDir?: string,
 *   env: NodeJS.ProcessEnv,
 *   stateRoot: string,
 *   now?: () => number,
 *   fsImpl?: { realpathSync(p: string): string },
 *   provenance?: string,
 *   launchctl?: LaunchctlAdapter & { managername(): Promise<{ exitCode: number, stdout: string, stderr: string }> },
 *   systemctl?: SystemctlAdapter & { showEnvironment(): Promise<{ exitCode: number, stdout: string, stderr: string }> },
 *   userDomain?: string,
 *   sleep?: (ms: number) => Promise<void>,
 * }} opts
 * @returns {Promise<{ action: 'repaired' | 'skipped' | 'failed', reason?: string, from?: string, to?: string }>}
 */
export async function repairPinnedServiceFile(opts) {
  const log = getLogger('daemon')
  const now = opts.now ?? Date.now
  const platform = opts.platform
  const fields = { hyp_platform: platform, component: 'daemon', operation: 'daemon.service_repair' }
  // This runs detached with no terminal, and a default install has no log
  // provider, so an OTel line alone would land nowhere. Each event also goes
  // to the daemon log, where a person or support looks; a write that fails
  // is dropped and never stops the repair.
  // @ref LLP 0636#visible [implements]: every repair event is in the daemon log
  /** @param {'info' | 'warn' | 'error'} level @param {string} event @param {Record<string, unknown>} attrs */
  const record = async (level, event, attrs) => {
    log[level](event, attrs)
    await appendDaemonLog({ stateRoot: opts.stateRoot, event, fields: attrs, level })
  }
  /** @param {string} reason @param {Record<string, unknown>} [extra] */
  const skip = async (reason, extra = {}) => {
    await record('info', 'daemon.service_repair_skipped', { ...fields, reason, ...extra })
    try {
      setNextServiceRepairCheck(opts.stateRoot, now() + (LONG_SKIPS.has(reason) ? SERVICE_REPAIR_BACKOFF_MS : SERVICE_REPAIR_CHECK_INTERVAL_MS))
    } catch { /* the next gate pass decides again */ }
    return /** @type {const} */ ({ action: 'skipped', reason })
  }

  if (platform !== 'darwin' && platform !== 'linux') return skip('platform')
  let release
  try {
    release = takeRepairLock(opts.stateRoot, now())
  } catch (err) {
    await record('warn', 'daemon.service_repair_failed', { ...fields, error_kind: 'lock_failed', step: 'lock', message: evidence(err) })
    return { action: 'failed', reason: 'lock_failed' }
  }
  if (!release) return skip('locked')
  try {
    const { file } = serviceFile(platform, opts.homeDir)
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return skip('no_service_file')
    }
    const values = platform === 'darwin' ? recognizePlist(text) : recognizeUnit(text)
    const pinned = values !== null && cellarNode(values.nodePath) !== null
    await record('info', 'daemon.service_repair_check', { ...fields, pinned, recognized: values !== null, shape: values?.shape ?? null })
    if (!values) return skip('not_ours')
    if (!pinned) return skip('not_pinned')

    // Off if either says off: the daemon's cached flag, or the config file
    // the service names. The cache is rewritten only when the daemon starts or
    // reloads, so after a config edit it stays stale, and on a host whose
    // daemon cannot start (this repair's own case) it never catches up.
    // @ref LLP 0636#consent [implements]: auto_update false in the cache or in the config stops the repair
    const state = readSelfUpdateState(opts.stateRoot)
    const configFlag = readLocalConfigAutoUpdate({ stateRoot: opts.stateRoot, env: opts.env, configPath: values.configPath })
    if (state.auto_update === false || configFlag === false) return skip('auto_update_off')
    const provenance = opts.provenance ?? classifySelfProvenance({ env: opts.env })
    if (provenance !== 'global-candidate') return skip('not_global_install', { provenance })

    const from = values.nodePath
    const to = chooseStableNode(from, opts.fsImpl)
    await record('info', 'daemon.service_repair_decision', { ...fields, from, to, shape: values.shape })
    if (!to) return skip('no_stable_node', { from })

    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    const userDomain = opts.userDomain ?? `gui/${uid}`
    const launchctl = opts.launchctl ?? {
      ...realLaunchctl,
      managername() { return runServiceCommand('launchctl', ['managername'], { timeoutMs: PROBE_TIMEOUT_MS }) },
    }
    const systemctl = opts.systemctl ?? {
      ...realSystemctl,
      showEnvironment() { return runServiceCommand('systemctl', ['--user', 'show-environment'], { timeoutMs: PROBE_TIMEOUT_MS }) },
    }
    let blocked
    try {
      blocked = await sessionBlock({ platform, launchctl, systemctl, userDomain })
    } catch (err) {
      await record('warn', 'daemon.service_repair_skipped', { ...fields, reason: 'no_session', error_kind: 'session_probe_failed', message: evidence(err) })
      blocked = 'no_session'
    }
    if (blocked) return skip(blocked, { from, to })

    // The old file is kept in the run dir, not beside the service file: a
    // job definition with the same Label inside ~/Library/LaunchAgents is
    // where launchd and the background-items list look.
    // @ref LLP 0636#repair [implements]: the old file is kept outside the service manager's directory
    const backup = path.join(daemonRunDir(opts.stateRoot), `${path.posix.basename(file)}.pre-repair`)
    try {
      atomicWriteFileSync(backup, text, { mode: 0o644 })
    } catch (err) {
      await record('warn', 'daemon.service_repair_failed', { ...fields, error_kind: 'backup_failed', step: 'backup', message: evidence(err) })
      setNextServiceRepairCheck(opts.stateRoot, now() + SERVICE_REPAIR_BACKOFF_MS)
      return { action: 'failed', reason: 'backup_failed', from, to }
    }

    const sleep = opts.sleep
    const reinstall = (/** @type {string} */ nodePath, /** @type {string | undefined} */ content) => platform === 'darwin'
      ? installLaunchAgent({
        .../** @type {NonNullable<ReturnType<typeof recognizePlist>>} */ (values),
        nodePath, homeDir: opts.homeDir, plistDir: path.posix.dirname(file), launchctl, userDomain,
        ...(content !== undefined ? { content } : {}), ...(sleep ? { sleep } : {}),
      })
      : installSystemdUnit({
        .../** @type {NonNullable<ReturnType<typeof recognizeUnit>>} */ (values),
        label: SYSTEMD_UNIT_BASE, nodePath, homeDir: opts.homeDir, unitDir: path.posix.dirname(file), systemctl,
        ...(content !== undefined ? { content } : {}), ...(sleep ? { sleep } : {}),
      })

    await record('info', 'daemon.service_repair_reload', { ...fields, from, to, shape: values.shape })
    try {
      await reinstall(to, undefined)
    } catch (err) {
      await record('error', 'daemon.service_repair_failed', { ...fields, error_kind: 'reload_failed', step: 'reload', from, to, message: evidence(err) })
      // @ref LLP 0636#rollback [implements]: the file it replaced goes back verbatim, and is loaded again
      try {
        await reinstall(from, text)
        await record('warn', 'daemon.service_repair_restored', { ...fields, from, daemon_running: true })
      } catch (restoreErr) {
        let restored = false
        try {
          restored = fs.readFileSync(file, 'utf8') === text
          if (!restored) atomicWriteFileSync(file, text, { mode: 0o644 })
          restored = true
        } catch { /* reported below */ }
        await record('error', 'daemon.service_repair_restored', {
          ...fields, from, daemon_running: false, file_restored: restored,
          error_kind: restored ? 'restore_reload_failed' : 'restore_write_failed', message: evidence(restoreErr),
        })
      }
      setNextServiceRepairCheck(opts.stateRoot, now() + SERVICE_REPAIR_BACKOFF_MS)
      return { action: 'failed', reason: 'reload_failed', from, to }
    }

    try {
      atomicWriteJsonSync(serviceRepairRecordPath(opts.stateRoot), { at: new Date(now()).toISOString(), from, to, platform, backup })
    } catch { /* the status note is a courtesy; the repair stands */ }
    await record('info', 'daemon.service_repaired', { ...fields, from, to, shape: values.shape, backup })
    setNextServiceRepairCheck(opts.stateRoot, now() + SERVICE_REPAIR_CHECK_INTERVAL_MS)
    return { action: 'repaired', from, to }
  } catch (err) {
    await record('error', 'daemon.service_repair_failed', { ...fields, error_kind: 'unexpected', step: 'repair', message: evidence(err) })
    try { setNextServiceRepairCheck(opts.stateRoot, now() + SERVICE_REPAIR_BACKOFF_MS) } catch { /* next pass decides */ }
    return { action: 'failed', reason: 'unexpected' }
  } finally {
    release()
  }
}
