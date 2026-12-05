// @ts-check

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { liveEntrypoint, sameBin } from '../runtime/entrypoint.js'
import { WIN32_TASK_FOLDER, defaultLogDir } from './platform.js'
import { ServiceOpError, defaultSleep, ensureFsOp, ensureOk, logServiceWait, loggedServiceCommand, runServiceCommand, underTestRunner } from './service_ops.js'

/**
 * @import {
 *   SchtasksResult,
 *   SchtasksAdapter,
 *   BuildTaskXmlOptions,
 *   PlanTaskInstallOptions,
 *   TaskInstallPlan,
 *   TaskAction,
 * } from '../../../src/core/daemon/types.js'
 * @import { EntrypointRecord } from '../../../src/core/runtime/types.js'
 */

export class ScheduledTaskError extends ServiceOpError {
  /**
   * @param {string} message
   * @param {{ exitCode?: number, stderr?: string }} [opts]
   */
  constructor(message, opts) {
    super(message, opts)
    this.name = 'ScheduledTaskError'
  }
}

/** @type {SchtasksAdapter} */
export const realSchtasks = {
  create(taskName, xmlPath) { return runServiceCommand('schtasks', ['/Create', '/TN', taskName, '/XML', xmlPath, '/F']) },
  delete(taskName) { return runServiceCommand('schtasks', ['/Delete', '/TN', taskName, '/F']) },
  run(taskName) { return runServiceCommand('schtasks', ['/Run', '/TN', taskName]) },
  end(taskName) { return runServiceCommand('schtasks', ['/End', '/TN', taskName]) },
  query(taskName) { return runServiceCommand('schtasks', ['/Query', '/TN', taskName, '/FO', 'CSV', '/NH', '/V']) },
  queryXml(taskName) { return runServiceCommand('schtasks', ['/Query', '/TN', taskName, '/XML']) },
}

/**
 * @param {SchtasksResult} res
 * @param {string} what
 * @returns {SchtasksResult}
 */
function ensure(res, what) {
  return ensureOk(res, what, ScheduledTaskError)
}

/**
 * @template T
 * @param {() => T} fn
 * @param {string} what
 * @returns {T}
 */
function ensureFs(fn, what) {
  return ensureFsOp(fn, what, ScheduledTaskError)
}

/**
 * The current user's SID, resolved synchronously so the plan stays sync like
 * its POSIX siblings. `whoami /user /fo csv /nh` prints one line,
 * `"domain\user","S-1-5-21-..."`; the SID is the part no rename can spoof.
 *
 * A read, not a mutation, so it does not go through the service-manager
 * sandbox guard (that guards `schtasks`, the thing that touches the host).
 * Any failure - not win32, `whoami` absent, a `--dry-run --platform win32`
 * from another OS - falls back to a syntactically valid placeholder so a
 * preview still renders; the real install always resolves the true SID on
 * the win32 host.
 *
 * @returns {string}
 */
function resolveSidSync() {
  try {
    // By full path: a POSIX shell on Windows (Git Bash) puts its own `whoami`
    // first on PATH, which rejects `/user`, and the placeholder below would
    // then name a task that is not this user's.
    const root = process.env.SystemRoot
    const whoami = root ? path.join(root, 'System32', 'whoami.exe') : 'whoami'
    const out = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const m = /"(S-1-[0-9-]+)"/.exec(out)
    if (m) return m[1]
  } catch { /* fall through to the placeholder */ }
  return 'S-1-5-21-0-0-0-1000'
}

/**
 * The per-user task path, `\hypaware\<SID>`. The Task Scheduler library is
 * machine-wide with no per-user domain, so the SID keys the leaf.
 * @ref LLP 0584#naming [implements]: keyed per-user by SID
 * @param {string} sid
 * @returns {string}
 */
export function taskNameForSid(sid) {
  return `\\${WIN32_TASK_FOLDER}\\${sid}`
}

/**
 * The JavaScript entry node runs directly. The durable bin on win32 is the
 * npm `.cmd` shim, which only cmd.exe can run; the task spawns node straight
 * at the JS behind it (LLP 0584 #exec), resolved from npm's stable global
 * layout (`<prefix>\node_modules\hypaware\bin\hypaware.js`). An explicit
 * `--bin` already naming a `.js` is used as-is.
 *
 * @ref LLP 0584#exec [implements]: node points at the JS entry, never the .cmd shim
 * @param {string} binPath
 * @returns {string}
 */
export function resolveTaskJsEntry(binPath) {
  if (/\.(?:c|m)?js$/i.test(binPath)) return binPath
  if (/\.(?:cmd|bat)$/i.test(binPath)) {
    return path.win32.join(path.win32.dirname(binPath), 'node_modules', 'hypaware', 'bin', 'hypaware.js')
  }
  return binPath
}

/**
 * @param {string} value
 * @returns {string}
 */
function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * @param {string} value
 * @returns {string}
 */
function xmlUnescape(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * The action of a registered task, from `schtasks /Query /XML` output, or
 * `undefined` when the definition does not hold exactly one `<Exec>`.
 *
 * The output's encoding is not ours to choose: the definition declares UTF-16
 * but a piped `schtasks` writes the console code page, and the adapter decodes
 * it as UTF-8. NULs are dropped so a UTF-16 stream still reads in the ASCII
 * range; a path outside it arrives mangled, fails the on-disk check in
 * {@link keptTaskAction}, and the install writes hyp's own action.
 *
 * @param {string} xml
 * @returns {TaskAction | undefined}
 */
export function parseTaskAction(xml) {
  const execs = xml.replace(/\0/g, '').match(/<Exec>[\s\S]*?<\/Exec>/g)
  if (!execs || execs.length !== 1) return undefined
  const command = /<Command>([^<]*)<\/Command>/.exec(execs[0])
  if (!command || !command[1].trim()) return undefined
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(execs[0])
  /** @type {TaskAction} */
  const action = { command: xmlUnescape(command[1].trim()) }
  if (args && args[1].trim()) action.arguments = xmlUnescape(args[1].trim())
  return action
}

/**
 * Whether `file` lies somewhere inside `folder`.
 *
 * @param {string} folder
 * @param {string} file
 * @returns {boolean}
 */
function holds(folder, file) {
  const rel = path.relative(folder, path.resolve(file))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Whether an install keeps the action the registered task already has,
 * instead of writing hyp's `wscript` launcher over it.
 *
 * A native app that bundles hyp replaces the action with its own windowless
 * launcher, for machines with no script host. It is kept only when all of
 * this holds, so a stale or foreign action is never carried forward: the
 * local config names a live entry point, this install is that copy, the
 * entry point is a bundle (its recorded runtime's folder holds its CLI), the
 * action's program exists, and it sits in the bundle's folder or the one
 * above it (the app's install folder). An entry point that runs on a shared
 * node, like an npm global install, has no such folder, so nothing under the
 * user profile qualifies; hyp's own `wscript` in System32 never does. The
 * runtime itself is excluded: an action that runs node directly is the
 * console-window shape the launcher exists to replace.
 *
 * @ref LLP 0584#kept-action [implements]: only the entry point owner's own launcher survives a reinstall
 * @param {TaskAction | undefined} existing
 * @param {EntrypointRecord | undefined} entrypoint the live entry point
 * @param {{ binPath: string, nodePath: string }} install the CLI and runtime this install writes into the launcher
 * @returns {TaskAction | undefined}
 */
export function keptTaskAction(existing, entrypoint, install) {
  if (!existing || !entrypoint) return undefined
  if (!sameBin(entrypoint.bin, install.binPath)) return undefined
  const program = existing.command.replace(/^"(.*)"$/, '$1')
  if (!path.isAbsolute(program)) return undefined
  try {
    if (!fs.statSync(program).isFile()) return undefined
  } catch {
    return undefined
  }
  if (!entrypoint.node) return undefined
  if (sameBin(program, install.nodePath) || sameBin(program, entrypoint.node)) return undefined
  const runtime = path.dirname(path.resolve(entrypoint.node))
  if (!holds(runtime, entrypoint.bin)) return undefined
  const folder = path.dirname(path.resolve(program))
  if (path.dirname(folder) === folder) return undefined // a drive root is nobody's install folder
  if (path.relative(folder, runtime) !== '' && path.relative(folder, path.dirname(runtime)) !== '') return undefined
  return existing
}

/**
 * The action of the task registered under `taskName`, or `undefined` when
 * there is none, the adapter cannot read one, or the query fails. A read that
 * cannot answer is never a failed install: the install then writes hyp's own
 * action, as it does with no task.
 *
 * @param {SchtasksAdapter} schtasks
 * @param {string} taskName
 * @returns {Promise<TaskAction | undefined>}
 */
async function readTaskAction(schtasks, taskName) {
  if (!schtasks.queryXml) return undefined
  try {
    const res = await schtasks.queryXml(taskName)
    return res.exitCode === 0 ? parseTaskAction(res.stdout) : undefined
  } catch {
    return undefined
  }
}

/**
 * Build the Task Scheduler task definition XML.
 *
 * Deterministic for the same inputs so tests compare against fixed strings. A
 * logon trigger bound to the user's SID, a least-privilege interactive-token
 * principal (runs as the user, no elevation, stops at logoff), single-instance,
 * no execution time limit (the daemon runs until stopped), and
 * restart-on-failure - the win32 equivalent of launchd `KeepAlive` / systemd
 * `Restart=always`, whose floor is one minute (LLP 0584 #supervision). The
 * action runs the windowless `wscript` launcher ({@link buildLauncherVbs}),
 * which starts node at the JS entry with `--supervised` - the marker
 * `detectSupervisor` reads - and no console window.
 *
 * @ref LLP 0584#task [implements]: per-user logon task, least-privilege, restart-on-failure
 * @param {BuildTaskXmlOptions} options
 * @returns {string}
 */
export function buildTaskXml(options) {
  const { wscriptPath, launcherPath, logDir, sid } = options
  if (!wscriptPath || typeof wscriptPath !== 'string') throw new ScheduledTaskError('wscriptPath is required')
  if (!launcherPath || typeof launcherPath !== 'string') throw new ScheduledTaskError('launcherPath is required')
  if (!logDir || typeof logDir !== 'string') throw new ScheduledTaskError('logDir is required')
  if (!sid || typeof sid !== 'string') throw new ScheduledTaskError('sid is required')

  const description = options.description ?? 'HypAware daemon'
  const restart = options.restart !== false
  const interval = options.restartIntervalIso ?? 'PT1M'
  const enabledAtLogon = options.runAtLoad !== false
  // The action runs the windowless launcher, not node directly (LLP 0584
  // #exec): node is a console binary, and an InteractiveToken task launching it
  // would allocate a visible console window that stays up for the daemon's
  // whole life. `wscript //B` runs the GUI-subsystem script host (no console of
  // its own) which starts node with a hidden window; `//B` suppresses WSH error
  // dialogs. The launcher waits for node and exits with its code, so the task
  // still supervises on the exit code (D3). Quoted so a path with spaces
  // survives; XML-escaped, which Task Scheduler unescapes before the spawn.
  // An entry point app's own launcher takes the action's place when the
  // install kept one (LLP 0584 #kept-action); it reads the same launcher file.
  const command = options.action?.command ?? wscriptPath
  const args = options.action ? options.action.arguments : `//B //Nologo "${launcherPath}"`
  const restartBlock = restart
    ? [
      '    <RestartOnFailure>',
      `      <Interval>${interval}</Interval>`,
      '      <Count>999</Count>',
      '    </RestartOnFailure>',
    ]
    : []

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${xmlEscape(description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${xmlEscape(sid)}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(sid)}</UserId>`,
    // InteractiveToken runs the task in the user's own logon session as that
    // user, needs no elevation (S4U / "run whether logged on or not" is denied
    // to a non-admin, so it is not an option for a plain CLI), and is torn down
    // when the session ends - the daemon stops at logoff and the logon trigger
    // starts it again at the next sign-in, the session scope of a launchd
    // LaunchAgent / systemd --user unit. The console window an interactive node
    // would show is suppressed by the launcher in the action below, not by the
    // logon type.
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    `    <Enabled>${enabledAtLogon ? 'true' : 'false'}</Enabled>`,
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    ...restartBlock,
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(command)}</Command>`,
    ...(args ? [`      <Arguments>${xmlEscape(args)}</Arguments>`] : []),
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n')
}

/**
 * The VBScript the task's `wscript` action runs. Its whole job is to start node
 * with a hidden window (window style 0) and no console, wait for it, and exit
 * with node's exit code so Task Scheduler's restart-on-failure still sees the
 * daemon's own exit (LLP 0584 #supervision). Authored by us, so unlike the
 * cmd.exe shim of LLP 0581 there is no untrusted text to escape - only our own
 * paths, quoted and VBS-escaped (a literal `"` is doubled inside a VBS string).
 *
 * @ref LLP 0584#exec [implements]: node runs the JS entry with --supervised, launched windowless
 * @param {{ nodePath: string, jsEntry: string, configPath: string }} options
 * @returns {string}
 */
export function buildLauncherVbs(options) {
  const { nodePath, jsEntry, configPath } = options
  if (!nodePath || typeof nodePath !== 'string') throw new ScheduledTaskError('nodePath is required')
  if (!jsEntry || typeof jsEntry !== 'string') throw new ScheduledTaskError('jsEntry is required')
  if (!configPath || typeof configPath !== 'string') throw new ScheduledTaskError('configPath is required')
  const command = `"${nodePath}" "${jsEntry}" daemon run --config "${configPath}" --supervised`
  const vbsCommand = command.replace(/"/g, '""')
  return [
    "' HypAware daemon launcher (generated). Runs the daemon with no console",
    "' window and exits with its code so the Scheduled Task can supervise it.",
    'Dim shell',
    'Set shell = CreateObject("WScript.Shell")',
    `WScript.Quit shell.Run("${vbsCommand}", 0, True)`,
    '',
  ].join('\r\n')
}

/**
 * The GUI script host that runs the launcher. Resolved from `%SystemRoot%` so
 * the task names an absolute path rather than trusting the task's PATH; falls
 * back to the conventional location for a cross-platform `--dry-run`.
 *
 * @returns {string}
 */
function resolveWscriptPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return path.win32.join(root, 'System32', 'wscript.exe')
}

/**
 * Where the generated launcher lives: beside the kernel state dir, one level up
 * from the log dir, so it is a stable per-user path the task can name and the
 * uninstall can remove.
 *
 * @param {string} logDir
 * @returns {string}
 */
function launcherPathFor(logDir) {
  return path.posix.join(path.posix.dirname(logDir.replace(/\\/g, '/')), 'daemon-launcher.vbs')
}

/**
 * Build the install plan without touching disk. Synchronous like the POSIX
 * planners; the SID is resolved synchronously (or injected via `options.sid`).
 *
 * @param {PlanTaskInstallOptions} options
 * @returns {TaskInstallPlan}
 * @ref LLP 0584#task [implements]: the task points node at the durable global JS entry, never an npx path
 */
export function planTaskInstall(options) {
  const sid = options.sid ?? resolveSidSync()
  const taskName = options.taskName ?? taskNameForSid(sid)
  const logDir = options.logDir ?? defaultLogDir(options.homeDir)
  const nodePath = options.nodePath ?? process.execPath
  const jsEntry = resolveTaskJsEntry(options.binPath)
  const wscriptPath = resolveWscriptPath()
  const launcherPath = launcherPathFor(logDir)
  const launcherContent = buildLauncherVbs({ nodePath, jsEntry, configPath: options.configPath })
  const content = buildTaskXml({
    wscriptPath,
    launcherPath,
    logDir,
    sid,
    description: options.description,
    env: options.env,
    restart: options.restart,
    runAtLoad: options.runAtLoad,
    action: options.action,
  })
  return {
    platform: 'win32',
    label: taskName,
    taskName,
    // The task lives in the Task Scheduler store, not on disk; the target is
    // its library path. The XML is written to a temp file only transiently.
    targetPath: taskName,
    content,
    binPath: jsEntry,
    configPath: options.configPath,
    logDir,
    nodePath,
    // The generated windowless launcher: installTask writes it to disk, the
    // task's action runs it, and uninstall removes it.
    launcherPath,
    launcherContent,
    ...(options.action ? { keptAction: options.action } : {}),
    manageCommands: [
      ['schtasks', '/Create', '/TN', taskName, '/XML', '<task.xml>', '/F'],
      ['schtasks', '/Run', '/TN', taskName],
      ['schtasks', '/End', '/TN', taskName],
      ['schtasks', '/Query', '/TN', taskName],
      ['schtasks', '/Delete', '/TN', taskName, '/F'],
    ],
  }
}

const SPAWN_POLL_ATTEMPTS = 20 // ~2s ceiling at 100ms each
const SPAWN_POLL_INTERVAL_MS = 100

/**
 * Poll `schtasks /Query` until the task's running state is `running`, or the
 * bound elapses: install waits for up, restart for down. Best-effort: the
 * status string is localized, so a confirmed
 * "Running" means up, but an unconfirmed poll is not treated as a failed
 * install - `schtasks /Run` returning 0 means Task Scheduler started it, and
 * the daemon's own heartbeat (LLP 0348), read by `hyp daemon status`, is the
 * authoritative ongoing liveness. (This is the one place win32 is softer than
 * the POSIX installers, which read a real MainPID; Task Scheduler exposes no
 * child pid and a localized status cannot be the hard gate.)
 *
 * @param {SchtasksAdapter} schtasks
 * @param {string} taskName
 * @param {(ms: number) => Promise<void>} sleep
 * @param {boolean} running
 * @returns {Promise<boolean>} whether the wanted state was observed
 */
async function waitForTaskState(schtasks, taskName, sleep, running) {
  const event = running ? 'daemon.wait_for_pid' : 'daemon.wait_for_unload'
  const startedAt = Date.now()
  /** @type {SchtasksResult | undefined} */
  let last
  for (let i = 0; i < SPAWN_POLL_ATTEMPTS; i += 1) {
    last = await schtasks.query(taskName)
    if (last.exitCode === 0 && /\bRunning\b/i.test(last.stdout) === running) {
      logServiceWait('schtasks', event, { ok: true, attempts: i + 1, startedAt, last })
      return true
    }
    await sleep(SPAWN_POLL_INTERVAL_MS)
  }
  logServiceWait('schtasks', event, { ok: false, attempts: SPAWN_POLL_ATTEMPTS, startedAt, last })
  return false
}

/**
 * Install or refresh the HypAware per-user Scheduled Task. Writes the task
 * XML to a temp file (UTF-16LE with a BOM, which `schtasks /XML` requires),
 * creates the task with `/F` so a reinstall replaces the prior one, then runs
 * it unless `runAtLoad` is false.
 *
 * The one thing a reinstall carries over from the prior task is the action an
 * entry point's app put there ({@link keptTaskAction}). The launcher file is
 * rewritten either way, since that app's launcher reads its command from it.
 *
 * @param {PlanTaskInstallOptions & { schtasks?: SchtasksAdapter, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<TaskInstallPlan>}
 * @ref LLP 0317#install-means-running [implements]: the task is run and confirmed before the install returns (best-effort on win32; see waitForTaskState)
 * @ref LLP 0584#kept-action [implements]: /Create /F would otherwise put wscript back over the entry point app's launcher
 */
export async function installTask(options) {
  const schtasks = options.schtasks ?? realSchtasks
  // Resolved once here so the read of the prior task and the plan agree on the name.
  const sid = options.sid ?? resolveSidSync()
  const taskName = options.taskName ?? taskNameForSid(sid)
  const existing = await readTaskAction(schtasks, taskName)
  // The config is only read when there is a prior action to decide about.
  const action = existing && keptTaskAction(
    existing,
    liveEntrypoint(process.env, ['--config', options.configPath]),
    { binPath: resolveTaskJsEntry(options.binPath), nodePath: options.nodePath ?? process.execPath },
  )
  const plan = planTaskInstall({ ...options, sid, taskName, ...(action ? { action } : {}) })
  const sleep = options.sleep ?? defaultSleep

  ensureFs(function() { fs.mkdirSync(plan.logDir, { recursive: true }) }, `create ${plan.logDir}`)

  // The task's action runs this launcher, so it must be on disk before the task
  // can start. Plain ASCII (wscript reads it fine); written before the task is
  // created so a /Run never races a missing file.
  ensureFs(
    function() { fs.writeFileSync(plan.launcherPath, plan.launcherContent, { mode: 0o600 }) },
    `write ${plan.launcherPath}`,
  )

  // schtasks /XML reads UTF-16LE; a UTF-8 file is rejected as malformed. The
  // temp file is this process's own, removed once the task is created.
  const xmlPath = path.join(os.tmpdir(), `hypaware-task-${process.pid}-${plan.taskName.replace(/[^A-Za-z0-9]/g, '')}.xml`)
  ensureFs(
    function() { fs.writeFileSync(xmlPath, Buffer.from('﻿' + plan.content, 'utf16le'), { mode: 0o600 }) },
    `write ${xmlPath}`,
  )
  try {
    ensure(await loggedServiceCommand('schtasks', '/Create', () => schtasks.create(plan.taskName, xmlPath)),
      `create scheduled task ${plan.taskName}`)
  } finally {
    try { fs.unlinkSync(xmlPath) } catch { /* best-effort cleanup of our own temp file */ }
  }

  if (options.runAtLoad !== false) {
    ensure(await loggedServiceCommand('schtasks', '/Run', () => schtasks.run(plan.taskName)), `run scheduled task ${plan.taskName}`)
    await waitForTaskState(schtasks, plan.taskName, sleep, true)
  }

  return plan
}

/**
 * Delete the HypAware task, tolerating one already gone. Removes only the
 * task; config, recordings, and logs are untouched.
 *
 * @param {{ label?: string, sid?: string, taskName?: string, homeDir?: string, logDir?: string, schtasks?: SchtasksAdapter }} options
 * @returns {Promise<void>}
 */
export async function uninstallTask(options) {
  const schtasks = options.schtasks ?? realSchtasks
  const taskName = resolveTaskName(options)
  const res = await schtasks.delete(taskName)
  // schtasks /Delete on a missing task exits nonzero with "cannot find"; that
  // is already-gone, not a failure, so uninstall stays idempotent.
  if (res.exitCode !== 0 && !/cannot find|does not exist|ERROR: The system cannot find/i.test(res.stderr + res.stdout)) {
    throw new ScheduledTaskError(`failed to delete scheduled task ${taskName}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      { exitCode: res.exitCode, stderr: res.stderr })
  }
  // Remove the generated launcher when we can place it (homeDir or logDir
  // given). Best-effort: a leftover .vbs is inert once its task is gone, so a
  // missing path or a failed unlink never fails the uninstall.
  const logDir = options.logDir ?? (options.homeDir ? defaultLogDir(options.homeDir) : undefined)
  if (logDir) {
    try { fs.unlinkSync(launcherPathFor(logDir)) } catch { /* already gone or unresolvable */ }
  }
}

/**
 * Run the installed task now (on-demand start).
 * @param {{ label?: string, sid?: string, taskName?: string, schtasks?: SchtasksAdapter }} options
 * @returns {Promise<void>}
 */
export async function startTask(options) {
  const schtasks = options.schtasks ?? realSchtasks
  const taskName = resolveTaskName(options)
  ensure(await loggedServiceCommand('schtasks', '/Run', () => schtasks.run(taskName)), `run scheduled task ${taskName}`)
}

/**
 * End the running task, then kill the daemon it launched. `schtasks /End`
 * terminates the process Task Scheduler tracks - `wscript` (D2's launcher) -
 * but not the node daemon `wscript` spawned, which is orphaned and keeps
 * running (measured on a real host). So the hard stop must reach node itself
 * (see {@link killOrphanedDaemon}); without this, a wedged `hyp daemon stop`
 * would End the launcher, report success, and leave the daemon alive - the
 * broken promise LLP 0584 #stop exists to prevent.
 *
 * @param {{ label?: string, sid?: string, taskName?: string, homeDir?: string, schtasks?: SchtasksAdapter }} options
 * @returns {Promise<void>}
 * @ref LLP 0584#stop [implements]: the /End hard stop reaches node, which ending the wscript launcher does not
 */
export async function stopTask(options) {
  const schtasks = options.schtasks ?? realSchtasks
  const taskName = resolveTaskName(options)
  ensure(await schtasks.end(taskName), `end scheduled task ${taskName}`)
  await killOrphanAfterEnd(options.homeDir)
}

/**
 * Kill the daemon orphaned by a `schtasks /End` (see {@link stopTask}), guarded
 * so a test never reaches the host's real daemon. The `process.kill` of the pid
 * file's daemon is the same host hazard a real service-manager spawn is, so it
 * wears the LLP 0181 guard: skipped under the test runner unless
 * `HYP_ALLOW_REAL_SERVICE_MANAGER=1`.
 *
 * @param {string} [homeDir]
 * @returns {Promise<void>}
 */
async function killOrphanAfterEnd(homeDir) {
  if (underTestRunner() && process.env.HYP_ALLOW_REAL_SERVICE_MANAGER !== '1') return
  const { stateRootFromEnv } = await import('../runtime/paths.js')
  await killOrphanedDaemon(stateRootFromEnv(process.env, homeDir))
}

/**
 * Kill the daemon named by the pid file under `stateRoot`, but only when the
 * LLP 0515 identity check does not prove the pid is someone else's: an unclean
 * shutdown can leave a stale pid file, and pid numbers are reused, so a pid we
 * cannot confirm is treated as the daemon (fail-closed) while one that is
 * provably not `daemon run` is left alone. `process.kill` with the default
 * signal is `TerminateProcess` on win32, the hard stop this path is already in.
 *
 * Process interactions are injectable for the unit test; the default reads the
 * real pid file and signals the real pid.
 *
 * @param {string} stateRoot
 * @param {{ readPidFile?: (r: string) => ({ pid: number } | null), processIsAlive?: (p: number) => boolean, isDaemonProcess?: (p: number) => (boolean | null), kill?: (p: number) => void }} [deps]
 * @returns {Promise<boolean>} whether a kill was issued
 * @ref LLP 0515#identity [implements]: only a pid the `daemon run` check does not disown is killed
 */
export async function killOrphanedDaemon(stateRoot, deps = {}) {
  const pid = await import('./pid.js')
  const readPidFile = deps.readPidFile ?? pid.readPidFile
  const processIsAlive = deps.processIsAlive ?? pid.processIsAlive
  const isDaemonProcess = deps.isDaemonProcess ?? pid.isDaemonProcess
  const kill = deps.kill ?? ((p) => { process.kill(p) })
  let entry
  try { entry = readPidFile(stateRoot) } catch { return false } // a corrupt pid file is status's to report, not this stop's
  if (!entry || !processIsAlive(entry.pid)) return false
  if (isDaemonProcess(entry.pid) === false) return false
  try { kill(entry.pid) } catch { /* already gone, or a race with its own exit */ }
  return true
}

/**
 * Restart the task: stop the daemon gracefully, then run the task again.
 *
 * The stop is the same file-channel request `hyp daemon stop` sends, so the
 * daemon flushes and exits 0 and the task, which relaunches only on a failure
 * exit, stays down until the `/Run` below. `schtasks /End` (a
 * `TerminateProcess`) is reached only when that request is not consumed in
 * time, or when no pid file names a live daemon: then there is nothing a
 * graceful request could reach, and the `/End` clears any task instance the
 * single-instance policy (`IgnoreNew`) would otherwise let swallow the
 * `/Run`.
 *
 * `requestStop` is a seam; the default resolves the state root the way
 * `hyp daemon stop` does (`HYP_HOME`, else `<home>/.hyp`) and loads the
 * runtime only on this path.
 *
 * @param {{ label?: string, sid?: string, taskName?: string, homeDir?: string, schtasks?: SchtasksAdapter, sleep?: (ms: number) => Promise<void>, requestStop?: () => Promise<'stopped'|'not_running'|'timed_out'> }} options
 * @returns {Promise<void>}
 * @ref LLP 0584#stop [implements]: restart is a graceful stop followed by /Run; /End only when the graceful request cannot land
 */
export async function restartTask(options) {
  const schtasks = options.schtasks ?? realSchtasks
  const sleep = options.sleep ?? defaultSleep
  const taskName = resolveTaskName(options)
  const requestStop = options.requestStop ?? await defaultRequestStop(options.homeDir)
  const outcome = await requestStop()
  if (outcome !== 'stopped') {
    await schtasks.end(taskName).catch(function() { /* best-effort; it may not be running */ })
    // /End terminates the wscript launcher, not the node daemon it spawned
    // (stopTask), so the orphan must be killed too - otherwise the /Run below
    // starts a second daemon beside the one still running.
    await killOrphanAfterEnd(options.homeDir)
  }
  // The daemon process is gone once the stop returns, but the task can read
  // Running for a moment longer, and `IgnoreNew` drops a `/Run` that lands
  // in that window. Bounded like the install poll.
  await waitForTaskState(schtasks, taskName, sleep, false)
  ensure(await schtasks.run(taskName), `run scheduled task ${taskName}`)
}

/**
 * @param {string | undefined} homeDir
 * @returns {Promise<() => Promise<'stopped'|'not_running'|'timed_out'>>}
 */
async function defaultRequestStop(homeDir) {
  const { requestDaemonStop } = await import('./runtime.js')
  const { stateRootFromEnv } = await import('../runtime/paths.js')
  const stateRoot = stateRootFromEnv(process.env, homeDir)
  return function() { return requestDaemonStop({ stateRoot, platform: 'win32' }) }
}

/**
 * Whether the task exists in the Task Scheduler library.
 * @param {{ label?: string, sid?: string, taskName?: string, schtasks?: SchtasksAdapter }} options
 * @returns {Promise<boolean>}
 */
export async function isTaskInstalled(options) {
  const schtasks = options.schtasks ?? realSchtasks
  try {
    const res = await schtasks.query(resolveTaskName(options))
    return res.exitCode === 0
  } catch {
    // Unlike the POSIX installed-check (a bare `fs.existsSync` on the unit /
    // plist), a scheduled task has no file to stat - existence is a schtasks
    // query, which can fail to spawn at all (no schtasks, or the test-runner
    // sandbox refusal). Treat that as not installed so `serviceDaemonStatus`
    // keeps its never-raises contract (LLP 0017 #status-queries-never-raise).
    return false
  }
}

/**
 * Query installed + running state of the task via `schtasks /Query`.
 *
 * A nonzero exit on a task that is not present is "not installed"; it never
 * raises (the installer-facing `serviceDaemonStatus` degrades it to
 * `unreachable`, LLP 0545). `active` reflects whether the task is currently
 * Running, the supervision signal `hyp daemon stop` reads.
 *
 * @param {{ label?: string, sid?: string, taskName?: string, schtasks?: SchtasksAdapter }} options
 * @returns {Promise<{ loaded: boolean, active?: boolean, unreachable?: boolean }>}
 */
export async function taskStatus(options) {
  const schtasks = options.schtasks ?? realSchtasks
  const res = await schtasks.query(resolveTaskName(options))
  if (res.exitCode !== 0) {
    // A missing task (`cannot find`) is simply not loaded; any other failure
    // is a Query that could not answer.
    if (/cannot find|does not exist|cannot find the (file|path)/i.test(res.stderr + res.stdout)) return { loaded: false }
    return { loaded: false, unreachable: true }
  }
  return { loaded: true, active: /\bRunning\b/i.test(res.stdout) }
}

/**
 * The task name for an operation: an explicit `taskName`, else one built from
 * an explicit `sid`, else from the SID resolved on this host.
 * @param {{ label?: string, sid?: string, taskName?: string }} options
 * @returns {string}
 */
function resolveTaskName(options) {
  if (options.taskName) return options.taskName
  if (options.label && options.label.startsWith('\\')) return options.label
  return taskNameForSid(options.sid ?? resolveSidSync())
}
