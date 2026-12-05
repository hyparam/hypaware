// @ts-check

import process from 'node:process'

import { Attr, getLogger, withSpan } from '../observability/index.js'
import { ensureDurableBin, writeCliPathGuidance } from '../cli/global_install.js'
import { stateRootFromEnv } from '../runtime/paths.js'
import { readBootFailureRecord } from './boot_failure.js'
import { classifyServiceError } from './service_ops.js'

import {
  LAUNCH_LABEL,
  SYSTEMD_UNIT_BASE,
  WIN32_TASK_FOLDER,
  daemonKindLabel,
  defaultConfigPath,
  defaultLogDir,
  platformIsSupported,
} from './platform.js'
import * as macos from './macos.js'
import * as linux from './linux.js'
import * as win32 from './win32.js'

/**
 * Resolve the default service label for `platform`. macOS uses the
 * reverse-DNS LaunchAgent label; Linux uses the short systemd unit
 * basename. Other platforms reuse the macOS label as a sensible
 * fallback (callers should already have refused unsupported platforms
 * by this point).
 *
 * @param {NodeJS.Platform} platform
 * @returns {string}
 */
function defaultLabelFor(platform) {
  if (platform === 'linux') return SYSTEMD_UNIT_BASE
  // A folder-only hint on win32 (no leading backslash), so the win32 backend
  // resolves the real `\hypaware\<SID>` task name itself rather than mistaking
  // this span label for a full task path.
  if (platform === 'win32') return WIN32_TASK_FOLDER
  return LAUNCH_LABEL
}

/**
 * @import {
 *   DaemonInstallPlan,
 *   DaemonInstallOptions,
 *   DaemonUninstallOptions,
 *   DaemonServiceOptions,
 * } from '../../../src/core/daemon/types.js'
 * @import { DurableBinResult } from '../../../src/core/cli/types.js'
 */

export class DaemonInstallError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'DaemonInstallError'
  }
}

/**
 * Build the install plan for the target platform without writing
 * anything. Returns the rendered service-file content plus target
 * path and planned management commands. Used by `--dry-run` and the
 * `daemon_install_render` smoke.
 *
 * @param {DaemonInstallOptions} options
 * @returns {DaemonInstallPlan}
 */
export function planDaemonInstall(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    throw new DaemonInstallError(
      `unsupported platform: ${platform} (only macOS, Linux and Windows are supported)`
    )
  }
  const configPath = options.configPath ?? defaultConfigPath(options.homeDir)
  const logDir = options.logDir ?? defaultLogDir(options.homeDir)
  const merged = { ...options, configPath, logDir }
  if (platform === 'darwin') return macos.planLaunchAgentInstall(merged)
  if (platform === 'linux') return linux.planSystemdInstall(merged)
  return win32.planTaskInstall(merged)
}

/**
 * Render the install plan as the JSON-serializable payload emitted by
 * `hyp daemon install --dry-run --json`.
 *
 * @param {DaemonInstallOptions} options
 */
export function renderDaemonInstall(options) {
  const plan = planDaemonInstall(options)
  /** @type {{ unitName?: string, plistDir?: string, unitDir?: string, taskName?: string, launcherPath?: string, launcherContent?: string }} */
  const platformExtras = {}
  if (plan.platform === 'linux') {
    platformExtras.unitName = plan.unitName
    platformExtras.unitDir = plan.unitDir
  } else if (plan.platform === 'win32') {
    platformExtras.taskName = plan.taskName
    // The task XML's action is only wscript and the launcher path; the node
    // command line the daemon runs lives in the launcher, so the preview
    // carries it too.
    platformExtras.launcherPath = plan.launcherPath
    platformExtras.launcherContent = plan.launcherContent
  } else {
    platformExtras.plistDir = plan.plistDir
  }
  return {
    platform: plan.platform,
    label: plan.label,
    targetPath: plan.targetPath,
    binPath: plan.binPath,
    configPath: plan.configPath,
    logDir: plan.logDir,
    nodePath: plan.nodePath,
    content: plan.content,
    manageCommands: plan.manageCommands,
    serviceKind: daemonKindLabel(plan.platform),
    ...platformExtras,
  }
}

/** @type {Partial<Record<NodeJS.Platform, string>>} */
const SERVICE_MANAGER = { darwin: 'launchctl', linux: 'systemctl', win32: 'schtasks' }

/**
 * Run one installer-facing operation inside a `daemon.<op>` span with
 * the uniform ok / failed structured logs.
 *
 * @template T
 * @param {string} op
 * @param {NodeJS.Platform} platform
 * @param {string} label
 * @param {() => Promise<T>} fn
 * @param {(result: T) => Record<string, unknown>} [okFields]  extra fields for the success log
 * @param {string} [homeDir]  where to look for the daemon's last boot failure when an install or start fails
 * @returns {Promise<T>}
 */
function withDaemonOp(op, platform, label, fn, okFields, homeDir) {
  const log = getLogger('daemon')
  return withSpan(
    `daemon.${op}`,
    {
      [Attr.COMPONENT]: 'daemon',
      [Attr.OPERATION]: `daemon.${op}`,
      hyp_platform: platform,
      service_label: label,
      status: 'ok',
    },
    async function() {
      try {
        const result = await fn()
        log.info(`daemon.${op}`, {
          hyp_platform: platform,
          service_label: label,
          ...okFields?.(result),
          exit_status: 'ok',
        })
        return result
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // A daemon that was started but never stayed up may have said why
        // in its status snapshot; quote it so the failure is readable from
        // this one log line.
        const bootFailure = op === 'install' || op === 'start'
          ? readBootFailureRecord(stateRootFromEnv(process.env, homeDir))
          : undefined
        log.error(`daemon.${op}_failed`, {
          hyp_platform: platform,
          service_label: label,
          message,
          error_kind: classifyServiceError(SERVICE_MANAGER[platform] ?? platform, err),
          boot_failure: bootFailure?.message,
          boot_failure_recorded_at: bootFailure?.recordedAt,
          exit_status: 'failed',
        })
        throw err
      }
    },
    { component: 'daemon' },
  )
}

/**
 * Every daemon installation resolves its CLI before writing a service unit.
 * Explicit --bin remains an intentional entrypoint override.
 * @param {DaemonInstallOptions} options
 * @returns {Promise<{ binPath: string, globalInstall: DurableBinResult }>}
 */
async function resolveDurableBinPath(options) {
  const seam = options.durableBin ?? {}
  const env = seam.env ?? process.env
  const stderr = seam.stderr ?? process.stderr
  const durable = options.binExplicit
    ? { binPath: options.binPath, installed: false, skipped: true }
    : await ensureDurableBin({
      ...seam,
      binPath: options.binPath,
      force: options.force,
      env,
      stdout: seam.stdout ?? process.stdout,
      stderr,
    })
  return { binPath: durable.binPath, globalInstall: durable }
}

/**
 * Install the platform-appropriate persistent service. Wraps the
 * platform-specific call in a `daemon.install` span and emits a
 * structured `daemon.install` log including platform, target path,
 * service label, and exit status.
 *
 * @param {DaemonInstallOptions} options
 * @returns {Promise<DaemonInstallPlan>}
 */
export async function installDaemon(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    throw new DaemonInstallError(
      `unsupported platform: ${platform} (only macOS, Linux and Windows are supported)`
    )
  }
  const configPath = options.configPath ?? defaultConfigPath(options.homeDir)
  const logDir = options.logDir ?? defaultLogDir(options.homeDir)
  const merged = { ...options, configPath, logDir }
  return withDaemonOp(
    'install',
    platform,
    merged.label ?? defaultLabelFor(platform),
    // @ref LLP 0025#seed-config-mode [implements]: durable-bin upgrade lives here so join/login inherit it, not just the walkthrough
    /** @returns {Promise<DaemonInstallPlan>} */
    async () => {
      const { binPath, globalInstall } = await resolveDurableBinPath(merged)
      const withBin = binPath === merged.binPath ? merged : { ...merged, binPath }
      const plan = platform === 'darwin'
        ? await macos.installLaunchAgent(withBin)
        : platform === 'linux'
          ? await linux.installSystemdUnit(withBin)
          : await win32.installTask(withBin)
      writeCliPathGuidance(binPath, merged.durableBin?.env ?? process.env,
        merged.durableBin?.stderr ?? process.stderr)
      return Object.assign(plan, { globalInstall })
    },
    (plan) => ({
      target_path: plan.targetPath,
      ...(plan.platform === 'win32' ? { task_action_kept: plan.keptAction !== undefined } : {}),
      global_install_installed: plan.globalInstall?.installed ?? false,
      global_install_skipped: plan.globalInstall?.skipped ?? true,
    }),
    options.homeDir,
  )
}

/**
 * Uninstall the platform-appropriate service. Leaves config,
 * recordings, exports, and client settings untouched.
 *
 * @param {DaemonUninstallOptions} options
 * @returns {Promise<void>}
 */
export async function uninstallDaemon(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    throw new DaemonInstallError(
      `unsupported platform: ${platform} (only macOS, Linux and Windows are supported)`
    )
  }
  await withDaemonOp(
    'uninstall',
    platform,
    options.label ?? defaultLabelFor(platform),
    () => platform === 'darwin' ? macos.uninstallLaunchAgent(options)
      : platform === 'linux' ? linux.uninstallSystemdUnit(options)
        : win32.uninstallTask(options),
  )
}

/**
 * Start (or kickstart) the installed service.
 *
 * @param {DaemonServiceOptions} options
 * @returns {Promise<void>}
 */
export async function startServiceDaemon(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    throw new DaemonInstallError(`unsupported platform: ${platform}`)
  }
  await withDaemonOp(
    'start',
    platform,
    options.label ?? defaultLabelFor(platform),
    () => platform === 'darwin' ? macos.startLaunchAgent(options)
      : platform === 'linux' ? linux.startSystemdUnit(options)
        : win32.startTask(options),
    undefined,
    options.homeDir,
  )
}

/**
 * Stop the installed service while preserving its installation.
 * @param {DaemonServiceOptions} options
 * @returns {Promise<void>}
 */
export async function stopServiceDaemon(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    throw new DaemonInstallError(`unsupported platform: ${platform}`)
  }
  await withDaemonOp(
    'stop',
    platform,
    options.label ?? defaultLabelFor(platform),
    () => platform === 'darwin' ? macos.stopLaunchAgent(options)
      : platform === 'linux' ? linux.stopSystemdUnit(options)
        : win32.stopTask(options),
  )
}

/**
 * Restart the installed service.
 *
 * @param {DaemonServiceOptions} options
 * @returns {Promise<void>}
 */
export async function restartServiceDaemon(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    throw new DaemonInstallError(`unsupported platform: ${platform}`)
  }
  if (platform === 'darwin') {
    await macos.restartLaunchAgent(options)
    return
  }
  if (platform === 'linux') {
    await linux.restartSystemdUnit(options)
    return
  }
  await win32.restartTask(options)
}

/**
 * Probe the runtime status of an installed service, degrading to "not loaded"
 * when the service manager itself is unusable (binary absent, no user bus).
 *
 * A status query's job is to report what it can observe, and a host where
 * `systemctl` / `launchctl` cannot even be spawned observably has nothing
 * loaded. Letting the spawn failure out instead would abort the best-effort
 * teardown paths that call this (`hyp leave` above all), which are required to
 * tolerate already-gone state rather than wedge.
 *
 * @ref LLP 0017#status-queries-never-raise [implements]: the query degrades to
 *   "not loaded"; only state-changing service ops surface failures
 *
 * The degraded answer also says it is one (`unreachable: true`): "not loaded"
 * is what the host observably has, but a caller deciding whether a daemon is
 * running cannot read "nothing is running" off a probe that never ran.
 * @ref LLP 0545#unreachable [implements]: the degraded probe is marked, and still reports not loaded
 *
 * @param {NodeJS.Platform} platform
 * @param {DaemonServiceOptions} options
 * @param {string} label
 * @returns {Promise<{ loaded: boolean, active?: boolean, pid?: number, unreachable?: boolean }>}
 */
async function serviceRuntimeStatus(platform, options, label) {
  try {
    return platform === 'darwin'
      ? await macos.launchAgentStatus(options)
      : platform === 'linux'
        ? await linux.systemdUnitStatus(options)
        : await win32.taskStatus(options)
  } catch (err) {
    const code = err !== null && typeof err === 'object' && 'code' in err
      ? String(/** @type {{ code: unknown }} */ (err).code)
      : undefined
    getLogger('daemon').warn('daemon.status.runtime_unavailable', {
      hyp_platform: platform,
      service_label: label,
      error_kind: code ?? 'service_manager_unavailable',
      error_message: err instanceof Error ? err.message : String(err),
      exit_status: 'degraded',
    })
    return { loaded: false, unreachable: true }
  }
}

/**
 * Query installed + runtime status of the service. Emits a
 * `daemon.status` span (the runtime daemon also emits a per-process
 * `daemon.run` span; this one tracks the installer-facing query).
 *
 * @param {DaemonServiceOptions} options
 * @returns {Promise<{ installed: boolean, loaded: boolean, active?: boolean, pid?: number, unreachable?: boolean, platform: NodeJS.Platform }>}
 */
export async function serviceDaemonStatus(options) {
  const platform = options.platform ?? process.platform
  if (!platformIsSupported(platform)) {
    return { installed: false, loaded: false, platform }
  }
  const log = getLogger('daemon')
  const label = options.label ?? defaultLabelFor(platform)
  return withSpan(
    'daemon.status',
    {
      [Attr.COMPONENT]: 'daemon',
      [Attr.OPERATION]: 'daemon.status',
      hyp_platform: platform,
      service_label: label,
      status: 'ok',
    },
    async function() {
      const installed = platform === 'darwin'
        ? macos.isLaunchAgentInstalled(options)
        : platform === 'linux'
          ? linux.isSystemdUnitInstalled(options)
          : await win32.isTaskInstalled(options)
      // No plist / unit file on disk means the service manager has nothing to
      // report on, so skip the probe entirely. Probing regardless is what made
      // this query *throw* on a host with no service manager at all (a
      // container with no `systemctl`): the spawn rejects `ENOENT`, and the
      // throw escapes callers that only ever branch on `installed`.
      /** @type {{ loaded: boolean, active?: boolean, pid?: number, unreachable?: boolean }} */
      const runtime = installed
        ? await serviceRuntimeStatus(platform, options, label)
        : { loaded: false, active: undefined, pid: undefined }
      log.info('daemon.status', {
        hyp_platform: platform,
        service_label: label,
        installed,
        loaded: runtime.loaded,
        exit_status: 'ok',
      })
      return {
        installed,
        loaded: runtime.loaded,
        active: runtime.active,
        pid: runtime.pid,
        ...(runtime.unreachable ? { unreachable: true } : {}),
        platform,
      }
    },
    { component: 'daemon' },
  )
}

export { LAUNCH_LABEL, daemonKindLabel, defaultConfigPath, defaultLogDir, platformIsSupported }
export { macos, linux, win32 }
