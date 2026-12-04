// @ts-check

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

/**
 * Stable label for the macOS LaunchAgent. Used both as the plist
 * `Label` value and as the plist filename (`<label>.plist`).
 */
export const LAUNCH_LABEL = 'com.hyperparam.hypaware'

/**
 * Stable basename for the systemd user unit. The unit file is written
 * as `<basename>.service` under `~/.config/systemd/user/`. macOS uses
 * the reverse-DNS `LAUNCH_LABEL` instead; Linux follows the systemd
 * convention of a short, human-friendly unit name.
 */
export const SYSTEMD_UNIT_BASE = 'hypaware'

/**
 * Task Scheduler folder the per-user Windows daemon task lives in. The task
 * itself is `\<WIN32_TASK_FOLDER>\<SID>`: the library is machine-wide with no
 * per-user domain (unlike `launchctl … gui/<uid>` / `systemctl --user`), so
 * the user's SID keys the leaf to keep two users on one machine apart.
 * @ref LLP 0584#naming [implements]: the task is keyed per-user by SID
 */
export const WIN32_TASK_FOLDER = 'hypaware'

/**
 * Default directory for daemon stdout/stderr logs: `~/.hyp/hypaware/logs`.
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
export function defaultLogDir(homeDir) {
  // path.posix here and below: these paths name locations on a darwin/linux
  // host and land inside plist/unit content, so they must keep POSIX form
  // even when rendered elsewhere (`--dry-run` on win32). Identical to
  // path.join on the platforms the service actually installs on.
  return path.posix.join(homeDir ?? os.homedir(), '.hyp', 'hypaware', 'logs')
}

/**
 * Default config path used by the installed service when the operator
 * does not pass `--config`. Lives next to the daemon state dir.
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
export function defaultConfigPath(homeDir) {
  return path.posix.join(homeDir ?? os.homedir(), '.hyp', 'hypaware-config.json')
}

/**
 * Default location for the macOS LaunchAgent plist directory.
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
export function defaultPlistDir(homeDir) {
  return path.posix.join(homeDir ?? os.homedir(), 'Library', 'LaunchAgents')
}

/**
 * Default location for systemd `--user` unit files.
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
export function defaultUnitDir(homeDir) {
  return path.posix.join(homeDir ?? os.homedir(), '.config', 'systemd', 'user')
}

/**
 * The node a service file should name: a path that survives a Homebrew
 * upgrade when one provably runs the same binary, else `execPath` unchanged.
 *
 * Node reports its resolved binary, so a Homebrew node reads as
 * `<prefix>/Cellar/<formula>/<version>/bin/node`, a directory `brew upgrade`
 * deletes (issue #3079). Homebrew keeps two links that move to the new
 * version: `<prefix>/opt/<formula>/bin/node` and `<prefix>/bin/node`. One is
 * used only while it resolves to `execPath` itself, so the service still runs
 * exactly the node that ran the install. The formula's own `opt` link comes
 * first: it follows that formula (`node@22` stays on 22), where `bin/node`
 * follows whichever formula is linked.
 *
 * Version managers (nvm, fnm, volta, asdf, mise) keep their versioned path:
 * none keeps a link that resolves to the same file (their stable entries are
 * shims, or links that live only as long as a shell), and `hyp status` names
 * `hyp daemon install` when that path is gone.
 *
 * @ref LLP 0017#install-global-package-then-service-manager [constrained-by]: the service points at paths that survive an update, the same intent as the stable global binary
 * @param {string} execPath
 * @param {{ realpathSync(p: string): string }} [fsImpl]
 * @returns {string}
 */
export function stableNodePath(execPath, fsImpl = fs) {
  const cellar = cellarNode(execPath)
  if (!cellar) return execPath
  const { prefix, formula } = cellar
  let real
  try {
    real = fsImpl.realpathSync(execPath)
  } catch {
    return execPath
  }
  for (const candidate of [`${prefix}/opt/${formula}/bin/node`, `${prefix}/bin/node`]) {
    try {
      if (fsImpl.realpathSync(candidate) === real) return candidate
    } catch { /* no such link: try the next */ }
  }
  return execPath
}

/**
 * The Homebrew prefix and formula of a versioned node path,
 * `<prefix>/Cellar/<formula>/<version>/bin/node`, or null for any other path.
 * One version directory of one formula: the path `brew upgrade` deletes.
 *
 * @param {string} nodePath
 * @returns {{ prefix: string, formula: string } | null}
 */
export function cellarNode(nodePath) {
  const cellar = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(nodePath)
  return cellar ? { prefix: cellar[1], formula: cellar[2] } : null
}

/**
 * Filename for the macOS plist given the launch label.
 *
 * @param {string} [label]
 * @returns {string}
 */
export function plistFileName(label = LAUNCH_LABEL) {
  return `${label}.plist`
}

/**
 * Filename for the systemd unit given the launch label. Accepts either
 * a bare label or a label already ending in `.service`.
 *
 * @param {string} [label]
 * @returns {string}
 */
export function unitFileName(label = SYSTEMD_UNIT_BASE) {
  if (typeof label !== 'string' || label.length === 0) {
    throw new Error('label is required')
  }
  return label.endsWith('.service') ? label : `${label}.service`
}

/**
 * Human-readable description of the daemon artifact for `platform`.
 * Used in install/uninstall success messages so Linux output does not
 * claim a "LaunchAgent" was touched when in fact a systemd user unit
 * was, and vice versa.
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function daemonKindLabel(platform = process.platform) {
  if (platform === 'darwin') return `LaunchAgent: ${LAUNCH_LABEL}`
  if (platform === 'linux') return `systemd unit: ${unitFileName(SYSTEMD_UNIT_BASE)}`
  if (platform === 'win32') return `Scheduled Task: \\${WIN32_TASK_FOLDER}`
  return `daemon (${platform})`
}

/**
 * Whether the daemon service family (`hyp daemon install / uninstall / start /
 * stop / restart / status`) and the guided `hyp setup` onboarding wizard are
 * supported on `platform`. win32 joined macOS and Linux once the Scheduled
 * Task backend landed (LLP 0584): the gate LLP 0300 named as "falling only
 * with a Windows service installer".
 *
 * LLP 0584 split this predicate in two for one release - the service family
 * opened on win32 while the wizard (first-look, the attach cascade, skills,
 * backfill, the finale) stayed gated behind a second predicate, because that
 * interactive surface had never run end-to-end on Windows. With the surface
 * validated, the split predicate is retired and the two fold back into this
 * one: a win32 user onboards with `hyp setup` like anyone else.
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 * @ref LLP 0584#task [implements]: the per-user Scheduled Task backend lets this gate include win32
 * @ref LLP 0584#gate [implements]: the deferred setup-wizard half of the split folds back in once the surface is validated on Windows
 */
export function platformIsSupported(platform = process.platform) {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32'
}

/**
 * The note a run prints when the daemon install did not finish. Two callers
 * reach it: the enrolling login lane, whose sign-in and enrollment are a fact
 * by that point, and the picker finale, whose config is already committed.
 * Either way the only missing piece is the background service, so `context`
 * names what did land and the note reports a missing service, never a failed
 * sign-in and never a failed setup.
 *
 * The remediation prints only where it can work. `hyp daemon install` is the
 * fix on a platform with a service manager; on one without, no run of it
 * would finish, so the note names the missing service instead of a command
 * that cannot help (#978). It stops there: `hyp daemon run --foreground`
 * still captures on such a platform, so claiming nothing can be captured
 * would be an absolute the CLI itself disproves (#1381).
 *
 * Here rather than beside either caller: it branches on `platformIsSupported`,
 * and this is the leaf both lanes reach without closing an import cycle.
 *
 * @param {NodeJS.Platform} platform
 * @param {string} [context] what did land, e.g. `'enrolled'`; omitted when the note stands alone
 * @returns {string}
 */
export function daemonIncompleteNote(platform, context) {
  const lead = context ? `${context}, but ` : ''
  return platformIsSupported(platform)
    ? `note: ${lead}the daemon install did not finish - run 'hyp daemon install'\n`
    : `note: ${lead}${platform} has no background service to install\n`
}

/**
 * What setup prints when it refuses a platform with no service manager, or
 * `undefined` when the platform is supported (#975). Here for the same reason
 * as `daemonIncompleteNote`: dispatch refuses every CLI setup form and the
 * wizard refuses a direct `runInitWizard` call, and this leaf is reachable
 * from both without an import cycle.
 *
 * @param {NodeJS.Platform} platform
 * @returns {string | undefined}
 */
export function setupUnsupportedNote(platform) {
  if (platformIsSupported(platform)) return undefined
  return `hyp setup: unsupported platform: ${platform} (only macOS, Linux and Windows are supported)\n`
    + '  nothing was changed: no sign-in, enrollment or config write happened\n'
}
