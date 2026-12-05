// @ts-check

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { getLogger } from '../observability/index.js'
import { redactSecretText } from '../secret_rules.js'
import { atomicWriteFileSync } from '../util/fs_atomic.js'

/**
 * What a service-manager command returned. Structurally identical to
 * the platform modules' `LaunchctlResult`/`SystemctlResult`.
 *
 * @typedef {{ exitCode: number, stdout: string, stderr: string }} ServiceCommandResult
 */

/**
 * Wait `ms` milliseconds. The delay both platform installers poll with,
 * shared so they wait the same way and both take the same `options.sleep`
 * test seam that makes those polls instant under the suite.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function defaultSleep(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms) })
}

/**
 * How long a stop waits for the daemon to actually be gone before it gives
 * up and says so. The wait is on the process, not on the pid file: the daemon
 * clears that file partway through its own shutdown, and the telemetry close
 * whose ceiling is checked against this number runs after it, on the way out
 * of `bin/hypaware.js`. Waiting on liveness is what keeps that close inside
 * the window.
 *
 * Named rather than inline because the telemetry close inside that window has
 * a derived ceiling of its own (`SHUTDOWN_BUDGET_MS`), and the two used to be
 * only coincidentally compatible: three serial channel closes hung at once
 * spent about 3.75s of what was then a 5s window (hyparam/hypaware#1153 item 1). The closes are
 * concurrent now, so the telemetry ceiling is one budget, and a test pins the
 * relationship so it stays a checked fact rather than a coincidence.
 *
 * It lives here rather than beside `requestDaemonStop`, its first caller,
 * because it is the window of *a stop* and not of one transport: the same
 * daemon doing the same shutdown work is on the other side of
 * `launchctl bootout`, whose unload poll spends it too. `runtime.js`
 * re-exports it, so every existing importer and the pin test still read it
 * from there, and the platform modules can reach it without importing the
 * kernel to do it.
 *
 * Ten seconds since the gateway's stop grace became five (LLP 0520): the
 * gateway's own forced exit and the telemetry ceiling after it both have to
 * fit, and a test pins that sum against this number.
 *
 * @ref LLP 0343#stop-window [implements]: the stop window is a named constant the telemetry ceiling is checked against
 * @ref LLP 0520#window [implements]: the gateway's forced exit and the telemetry close both fit inside it
 */
export const DAEMON_STOP_TIMEOUT_MS = 10_000

/**
 * Error raised when a service-manager operation (launchctl, systemctl)
 * fails. The platform modules subclass this so callers can still match
 * on the platform-specific name.
 */
export class ServiceOpError extends Error {
  /**
   * @param {string} message
   * @param {{ exitCode?: number, stderr?: string }} [opts]
   */
  constructor(message, opts = {}) {
    super(message)
    this.name = 'ServiceOpError'
    /** @type {number | undefined} */
    this.exitCode = opts.exitCode
    /** @type {string | undefined} */
    this.stderr = opts.stderr
  }
}

/**
 * Error raised when the test-runner guard refuses to spawn a service
 * manager. A distinct name so a caller (or a test) can tell "we declined
 * to touch the host" apart from "the service manager said no".
 */
export class ServiceManagerSandboxError extends ServiceOpError {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'ServiceManagerSandboxError'
  }
}

/**
 * Error raised when a service-manager command outlived the timeout its
 * caller set. A rejection rather than a non-zero result on purpose: a
 * command that was killed never answered, and a probe that maps exit codes
 * to a boolean would otherwise read "killed" as "no" - a false negative
 * dressed as a measurement. Callers that already treat "the probe could not
 * run" as unknown get that answer for free.
 */
export class ServiceCommandTimeoutError extends ServiceOpError {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'ServiceCommandTimeoutError'
  }
}

/**
 * Error raised when the service manager could not be spawned at all: no
 * `systemctl` on `PATH` (a container, WSL1, a non-systemd distro), a binary
 * that is not executable. The host saying no, exactly like the non-zero exits
 * `ensureOk` covers, so it is a `ServiceOpError` like every other way this
 * seam fails. It was the one that rejected with a bare Node error instead,
 * which is how a missing `systemctl` still killed the setup finale after the
 * config commit (#1386).
 */
export class ServiceSpawnError extends ServiceOpError {
  /**
   * @param {string} message
   * @param {string} [code]  the spawn failure's errno name, kept for logs that report an error kind
   */
  constructor(message, code) {
    super(message)
    this.name = 'ServiceSpawnError'
    /** @type {string | undefined} */
    this.code = code
  }
}

/**
 * Env var that opts a test back into driving the host's own service
 * manager. Deliberately awkward to type: there is no legitimate use for
 * it in the traditional suite.
 */
const ALLOW_REAL_SERVICE_MANAGER_ENV = 'HYP_ALLOW_REAL_SERVICE_MANAGER'

/**
 * Whether this process is running tests.
 *
 * `NODE_TEST_CONTEXT` alone answers only one of three shapes: `node --test`
 * sets it in the children it forks, and only there. `node some.test.js`
 * (iterating on a single file) and
 * `node --test --experimental-test-isolation=none some.test.js` (reachable
 * from the repo's own entrypoint, which forwards extra args verbatim) both
 * leave it unset, and both used to spawn for real. The other two arms name
 * what those runs do carry: the flag stays in `execArgv`, and the test file
 * is on the command line.
 *
 * Over-answering here costs a refusal a caller can lift with
 * `HYP_ALLOW_REAL_SERVICE_MANAGER=1`; under-answering costs the host's
 * daemon. No command that reaches a service op (`hyp daemon ...`,
 * `hyp attach`, `hyp init`, `hyp join`) takes a file path, so no real
 * invocation puts a `.test.js` on the command line.
 *
 * @returns {boolean}
 * Exported so the win32 orphan-kill after `schtasks /End` (win32.js) can wear
 * the same guard: a `process.kill` of the pid file's daemon is the same host
 * hazard a service-manager spawn is, so a temp HOME must not let a test reach
 * the host's real daemon.
 *
 * @ref LLP 0181#the-guard [implements]: the two extra arms are not defensive padding, both shapes were measured kicking the host's daemon after #602's first fix
 */
export function underTestRunner() {
  if (process.env.NODE_TEST_CONTEXT !== undefined) return true
  if (process.execArgv.includes('--test')) return true
  return process.argv.slice(1).some((arg) => arg.endsWith('.test.js'))
}

/**
 * Refuse, under the test runner, to spawn a real service manager.
 *
 * launchd and systemd address a service by label inside a **per-uid**
 * namespace. A test that points `HOME` / `HYP_HOME` at a temp dir moves
 * only the plist/unit file it writes; `launchctl kickstart -k
 * gui/<uid>/com.hyperparam.hypaware` still names the developer's own
 * daemon. So a fixture that drops a marker under the real label and lets
 * the restart run reaches out of its sandbox and kicks the host's daemon,
 * severing every in-flight proxied stream.
 *
 * Returns the refusal to reject with, or `undefined` to proceed.
 *
 * @param {string} bin
 * @param {string[]} args
 * @returns {ServiceManagerSandboxError | undefined}
 * @ref LLP 0181#the-guard [implements]: the seam every service-manager spawn passes through is where the refusal lives, so no future fixture can route around it
 */
function serviceManagerSpawnRefusal(bin, args) {
  if (!underTestRunner()) return undefined
  if (process.env[ALLOW_REAL_SERVICE_MANAGER_ENV] === '1') return undefined
  return new ServiceManagerSandboxError(
    `refusing to run '${[bin, ...args].join(' ')}' from the test runner: a temp HOME does not ` +
    `sandbox launchd/systemd, whose service labels live in a per-uid namespace, so this would ` +
    `act on the host's own daemon. Inject a fake launchctl/systemctl adapter instead, or set ` +
    `${ALLOW_REAL_SERVICE_MANAGER_ENV}=1 if you really do mean this machine's service manager.`
  )
}

/**
 * Spawn a service-manager binary and collect its output. Never rejects
 * on a non-zero exit: callers decide what failure means (see
 * {@link ensureOk}). Rejects with {@link ServiceSpawnError} when the binary
 * could not be spawned at all, and without spawning under the test runner
 * (see {@link serviceManagerSpawnRefusal}).
 *
 * `timeoutMs` bounds how long the child may take. Opt-in, because the
 * commands that reach here are not alike: a mutation the user is answering
 * a password dialog for may legitimately take minutes, while a read-only
 * probe run from `hyp status` that has not answered in seconds is not going
 * to. Whoever knows which one it is sets the bound. On expiry the child is
 * killed and the promise rejects with {@link ServiceCommandTimeoutError};
 * `SIGKILL` rather than `SIGTERM` because the case worth bounding is a
 * process blocked on a GUI keychain prompt, which is exactly the state that
 * ignores a polite signal. Only a bounded caller is ever killed, so that
 * signal can never interrupt a half-applied mutation.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<ServiceCommandResult>}
 */
export function runServiceCommand(bin, args, opts = {}) {
  const refusal = serviceManagerSpawnRefusal(bin, args)
  // Reject rather than throw: callers such as `installLaunchAgent`'s
  // best-effort bootout attach a `.catch()` to the returned promise, which a
  // synchronous throw would sail straight past.
  if (refusal) return Promise.reject(refusal)
  const { timeoutMs } = opts
  return new Promise(function(resolve, reject) {
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    if (timeoutMs !== undefined) {
      timer = setTimeout(function() {
        timedOut = true
        // Settle on the deadline itself, not on the kill's own `close`. A
        // child that leaves a grandchild holding the inherited pipe never
        // emits one, and waiting for it would reinstate the unbounded wait
        // this timer exists to remove. Detaching the three handles is what
        // lets the calling process exit while such a child winds down.
        proc.kill('SIGKILL')
        proc.stdout.destroy()
        proc.stderr.destroy()
        proc.unref()
        reject(new ServiceCommandTimeoutError(
          `'${[bin, ...args].join(' ')}' did not finish within ${timeoutMs}ms and was killed`
        ))
      }, timeoutMs)
      // Nothing should be kept alive waiting for this: the timer exists to
      // end a wait, never to extend the process past one.
      timer.unref()
    }
    proc.stdout.on('data', function(chunk) { stdout += chunk.toString('utf8') })
    proc.stderr.on('data', function(chunk) { stderr += chunk.toString('utf8') })
    proc.on('error', function(err) {
      if (timer) clearTimeout(timer)
      reject(new ServiceSpawnError(
        `failed to run '${[bin, ...args].join(' ')}': ${err.message}`,
        typeof (/** @type {NodeJS.ErrnoException} */ (err).code) === 'string'
          ? /** @type {string} */ (/** @type {NodeJS.ErrnoException} */ (err).code)
          : undefined
      ))
    })
    proc.on('close', function(code) {
      if (timer) clearTimeout(timer)
      // The close that follows our own SIGKILL is not an answer, and the
      // promise has already rejected with the one that is.
      if (timedOut) return
      resolve({ exitCode: code === null ? -1 : code, stdout, stderr })
    })
  })
}

/**
 * Throw `ErrorClass` when a service-manager command failed.
 *
 * @param {ServiceCommandResult} res
 * @param {string} what  human description of the command, e.g. `kickstart <label>`
 * @param {new (message: string, opts?: { exitCode?: number, stderr?: string }) => Error} ErrorClass
 * @returns {ServiceCommandResult}
 */
export function ensureOk(res, what, ErrorClass) {
  if (res.exitCode !== 0) {
    throw new ErrorClass(
      `failed to ${what}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      { exitCode: res.exitCode, stderr: res.stderr }
    )
  }
  return res
}

/**
 * Run one filesystem step of an install, raising `ErrorClass` when the host
 * refuses it. An installer writes into directories the user may not own
 * (EACCES), onto a read-only or full filesystem (EROFS, ENOSPC): environment
 * failures exactly like the non-zero exits `ensureOk` covers, but reaching a
 * caller as a bare Node system error indistinguishable from a bug (#1386).
 *
 * @template T
 * @param {() => T} fn
 * @param {string} what  human description of the step, e.g. `create /home/x/.config/systemd/user`
 * @param {new (message: string, opts?: { exitCode?: number, stderr?: string }) => Error} ErrorClass
 * @returns {T}
 */
export function ensureFsOp(fn, what, ErrorClass) {
  try {
    return fn()
  } catch (err) {
    // A host refusal is a system error: a syscall was attempted and the host
    // said no, so it names that syscall (`mkdir`, `open`, `rename`) alongside
    // its errno. A malformed plan reaching `mkdirSync` names none, because no
    // syscall ever ran. The errno alone cannot tell them apart: Node's
    // argument validation throws `TypeError`s carrying a string `code` too
    // (`mkdirSync(undefined)` gives `ERR_INVALID_ARG_TYPE`). Only the refusal
    // is an install failure a caller may carry on from, so the bug still
    // propagates as the bug it is - the same line the picker finale's catch
    // draws.
    const syscall = err !== null && typeof err === 'object'
      ? /** @type {{ syscall?: unknown }} */ (err).syscall
      : undefined
    if (typeof syscall !== 'string') throw err
    throw new ErrorClass(`failed to ${what}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Remove a service file, tolerating one already removed. Any error
 * other than ENOENT still throws.
 *
 * @param {string} filePath
 */
export function unlinkServiceFile(filePath) {
  try {
    fs.unlinkSync(filePath)
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err
      ? /** @type {NodeJS.ErrnoException} */ (err).code
      : undefined
    if (code !== 'ENOENT') throw err
  }
}

/** How much of a failed command's stderr a diagnostic log line carries. */
export const STDERR_EXCERPT_MAX_CHARS = 500

/**
 * A service manager's output squeezed onto one bounded line for a log
 * attribute: whitespace collapsed, secrets masked, capped at `max`
 * characters. A unit or plist line it echoes can carry an env value such as
 * `HYP_REMOTE_TOKEN=...`, so it is scrubbed before it is cut, while a
 * credential is still whole.
 *
 * @param {string | undefined} text
 * @param {number} [max]
 * @returns {string}
 */
export function stderrExcerpt(text, max = STDERR_EXCERPT_MAX_CHARS) {
  const flat = redactSecretText((text || '').trim().replace(/\s+/g, ' '))
    // A URL password runs to the last @ before the host.
    .replace(/(\/\/[^\s/:@]*:)[^\s/]*@/g, '$1***@')
    // An env value whose name says it is a credential, as a unit line or a plist pair.
    .replace(/(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH)[A-Z0-9_]*=)[^\s"']+/g, '$1***')
    .replace(/(<key>[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH)[A-Za-z0-9_]*<\/key>\s*<string>)[^<]*/g, '$1***')
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}

/**
 * Name a non-zero service-manager exit by what it most likely means, from
 * the exit code and stderr alone, so a log reader can tell a managed Mac or
 * a missing systemd user instance apart from an ordinary failure without
 * reading the excerpt.
 *
 * @param {string} manager  `launchctl`, `systemctl` or `schtasks`
 * @param {number | undefined} exitCode
 * @param {string | undefined} stderr
 * @returns {string}
 */
export function classifyServiceFailure(manager, exitCode, stderr) {
  const text = stderr || ''
  if (manager === 'launchctl') {
    // MDM / Background Task Management policy, or a job disabled by
    // `launchctl disable`: launchd refuses the load outright.
    if (/service is disabled/i.test(text) || exitCode === 119) return 'launchd_service_disabled'
    if (/operation not permitted/i.test(text)) return 'launchd_not_permitted'
    // No GUI domain for this user, typically an SSH session with nobody
    // logged in at the console.
    if (/domain does not support|could not find domain|domain not found/i.test(text) || exitCode === 125) {
      return 'launchd_domain_unavailable'
    }
    if (/could not find service/i.test(text) || exitCode === 113) return 'launchd_service_not_found'
    if (/input\/output error/i.test(text) || exitCode === 5) return 'launchd_io_error'
    return 'launchd_failed'
  }
  if (manager === 'systemctl') {
    if (/failed to connect to (user scope )?bus|no medium found|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR/i.test(text)) {
      return 'systemd_user_unavailable'
    }
    if (/access denied|permission denied|interactive authentication required/i.test(text)) return 'systemd_access_denied'
    if (/not found|does not exist|not loaded/i.test(text)) return 'systemd_unit_not_found'
    if (/job for .* failed|start request repeated too quickly/i.test(text)) return 'systemd_unit_failed'
    return 'systemd_failed'
  }
  return `${manager}_failed`
}

/**
 * The error kind for a service operation that threw: a command that could
 * not be spawned, timed out, was refused under the test runner, or exited
 * non-zero (classified as in {@link classifyServiceFailure}).
 *
 * @param {string} manager
 * @param {unknown} err
 * @returns {string}
 */
export function classifyServiceError(manager, err) {
  if (err instanceof ServiceManagerSandboxError) return 'service_manager_sandboxed'
  if (err instanceof ServiceCommandTimeoutError) return 'service_manager_timeout'
  if (err instanceof ServiceSpawnError) return err.code === 'ENOENT' ? 'service_manager_missing' : 'service_manager_spawn_failed'
  if (err instanceof ServiceOpError) {
    // The installers' "registered but no pid ever appeared" failure carries
    // the kickstart/start stderr only as a hint, so it is named first.
    if (/never started it|never reported a running process/.test(err.message)) return 'daemon_never_started'
    if (err.exitCode === undefined && !err.stderr) return 'service_op_failed'
    return classifyServiceFailure(manager, err.exitCode, err.stderr)
  }
  return 'unexpected_error'
}

/**
 * Host facts that explain the two environment failures a classification
 * names, read only when one was seen: whether a managed-preferences profile
 * is installed (MDM) for launchd, and whether the session has the runtime
 * dir, a session bus and lingering for systemd. All cheap: env reads and at
 * most one stat.
 *
 * @param {string} errorKind
 * @param {{ env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean, user?: string }} [host]
 * @returns {Record<string, unknown>}
 */
export function serviceFailureContext(errorKind, host = {}) {
  const env = host.env ?? process.env
  const exists = host.exists ?? fs.existsSync
  if (errorKind.startsWith('launchd_')) {
    return { managed_profile_present: exists('/Library/Managed Preferences') }
  }
  if (errorKind === 'systemd_user_unavailable') {
    let user = host.user
    if (user === undefined) {
      try { user = os.userInfo().username } catch { user = '' }
    }
    return {
      xdg_runtime_dir_set: Boolean(env.XDG_RUNTIME_DIR),
      dbus_session_bus_set: Boolean(env.DBUS_SESSION_BUS_ADDRESS),
      ssh_session: Boolean(env.SSH_CONNECTION || env.SSH_TTY),
      linger_enabled: user ? exists(path.posix.join('/var/lib/systemd/linger', user)) : false,
    }
  }
  return {}
}

/**
 * Run one service-manager invocation and log it as a step: the subcommand
 * (never its arguments, which carry paths and labels only but need not be
 * repeated), the exit code and duration, and on failure a bounded stderr
 * excerpt plus an error kind. A non-zero exit is returned as before; a
 * rejection is logged and rethrown. Call it at step boundaries, never inside
 * a poll loop.
 *
 * `expected` lists non-zero exits that are an answer rather than a failure
 * (launchd's 113 "not loaded" to a `print`), logged at info.
 *
 * @template {ServiceCommandResult} R
 * @param {string} manager
 * @param {string} subcommand
 * @param {() => Promise<R>} run
 * @param {number[]} [expected]
 * @returns {Promise<R>}
 */
export async function loggedServiceCommand(manager, subcommand, run, expected) {
  const log = getLogger('daemon')
  const started = Date.now()
  /** @type {R} */
  let res
  try {
    res = await run()
  } catch (err) {
    const errorKind = classifyServiceError(manager, err)
    log.error('daemon.service_command_failed', {
      service_manager: manager,
      subcommand,
      duration_ms: Date.now() - started,
      error_kind: errorKind,
      message: stderrExcerpt(err instanceof Error ? err.message : String(err)),
      ...serviceFailureContext(errorKind),
      exit_status: 'failed',
    })
    throw err
  }
  const fields = {
    service_manager: manager,
    subcommand,
    exit_code: res.exitCode,
    duration_ms: Date.now() - started,
  }
  if (res.exitCode === 0 || expected?.includes(res.exitCode)) {
    log.info('daemon.service_command', { ...fields, exit_status: 'ok' })
  } else {
    const errorKind = classifyServiceFailure(manager, res.exitCode, res.stderr)
    log.warn('daemon.service_command', {
      ...fields,
      error_kind: errorKind,
      stderr_excerpt: stderrExcerpt(res.stderr),
      ...serviceFailureContext(errorKind),
      exit_status: 'failed',
    })
  }
  return res
}

/**
 * Log the end of a bounded poll on the service manager (for a pid, or for an
 * unload) once, with how long it waited and how it ended.
 *
 * @param {string} manager
 * @param {string} event  `daemon.wait_for_pid` or `daemon.wait_for_unload`
 * @param {{ ok: boolean, attempts: number, startedAt: number, pid?: number, last?: ServiceCommandResult }} outcome
 */
export function logServiceWait(manager, event, outcome) {
  const log = getLogger('daemon')
  const fields = {
    service_manager: manager,
    attempts: outcome.attempts,
    waited_ms: Date.now() - outcome.startedAt,
    pid: outcome.pid,
    last_exit_code: outcome.last?.exitCode,
  }
  if (outcome.ok) {
    log.info(event, { ...fields, outcome: 'done', exit_status: 'ok' })
    return
  }
  log.warn(event, {
    ...fields,
    outcome: 'timeout',
    error_kind: event === 'daemon.wait_for_pid' ? 'daemon_never_started' : 'unload_unconfirmed',
    stderr_excerpt: outcome.last && outcome.last.exitCode !== 0 ? stderrExcerpt(outcome.last.stderr) : undefined,
    exit_status: 'failed',
  })
}

/**
 * Write a plist / unit file atomically and log the write: its path and
 * either success or the errno the host refused it with. Failures still
 * raise `ErrorClass` through {@link ensureFsOp}.
 *
 * @param {string} targetPath
 * @param {string} content
 * @param {new (message: string, opts?: { exitCode?: number, stderr?: string }) => Error} ErrorClass
 */
export function writeServiceFile(targetPath, content, ErrorClass) {
  const log = getLogger('daemon')
  ensureFsOp(function() {
    try {
      atomicWriteFileSync(targetPath, content, { mode: 0o644 })
    } catch (err) {
      const code = err !== null && typeof err === 'object' && 'code' in err
        ? String(/** @type {{ code: unknown }} */ (err).code)
        : 'unknown'
      log.error('daemon.service_file_write_failed', { target_path: targetPath, error_kind: code, exit_status: 'failed' })
      throw err
    }
  }, `write ${targetPath}`, ErrorClass)
  log.info('daemon.service_file_written', { target_path: targetPath, bytes: content.length, exit_status: 'ok' })
}
