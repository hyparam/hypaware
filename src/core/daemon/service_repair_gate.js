// @ts-check

// The hourly gate every hyp process passes before it looks at the service
// file (LLP 0636#check). It runs in the Claude hooks on every prompt and tool
// call, so it imports only built-ins and two leaf modules, and costs one
// `stat` whenever a check is not due.

import fs from 'node:fs'
import path from 'node:path'

import { daemonRunDir } from '../runtime/paths.js'
import { LAUNCH_LABEL, SYSTEMD_UNIT_BASE, defaultPlistDir, defaultUnitDir, plistFileName, unitFileName } from './platform.js'

export const SERVICE_REPAIR_CHECK_INTERVAL_MS = 60 * 60 * 1000
export const SERVICE_REPAIR_BACKOFF_MS = 24 * SERVICE_REPAIR_CHECK_INTERVAL_MS
/** How long `hyp status` reports a repair after it happened. */
export const SERVICE_REPAIR_NOTE_MS = 24 * 60 * 60 * 1000

// The daemon itself runs inside the service manager's job and cannot reload
// it; the service verbs write or remove the service file themselves.
const SERVICE_VERBS = new Set(['run', 'install', 'uninstall', 'start', 'stop', 'restart'])

/** @param {string} stateRoot */
export function serviceRepairMarkerPath(stateRoot) {
  return path.join(daemonRunDir(stateRoot), 'service-repair-next')
}

/** @param {string} stateRoot */
export function serviceRepairRecordPath(stateRoot) {
  return path.join(daemonRunDir(stateRoot), 'service-repair.json')
}

/**
 * Set when the next check may run: the marker's mtime is that time.
 *
 * @param {string} stateRoot
 * @param {number} atMs
 */
export function setNextServiceRepairCheck(stateRoot, atMs) {
  const marker = serviceRepairMarkerPath(stateRoot)
  fs.mkdirSync(path.dirname(marker), { recursive: true })
  fs.closeSync(fs.openSync(marker, 'a'))
  const at = new Date(atMs)
  fs.utimesSync(marker, at, at)
}

/**
 * The service file this install writes, for the platform.
 *
 * @param {NodeJS.Platform} platform
 * @param {string | undefined} homeDir
 */
export function serviceFilePath(platform, homeDir) {
  return platform === 'darwin'
    ? path.posix.join(defaultPlistDir(homeDir), plistFileName(LAUNCH_LABEL))
    : path.posix.join(defaultUnitDir(homeDir), unitFileName(SYSTEMD_UNIT_BASE))
}

/**
 * Whether this process should look at the service file now. Answers false
 * on Windows, for the daemon and the service verbs, for a dry run, and while
 * the marker's time is in the future. When a check is due and there is no
 * service file, it answers false and writes nothing, so a machine with no
 * service (a fresh HOME, a setup preview) is left as it was. Otherwise it
 * moves the marker an hour ahead before answering true, so the processes
 * started in the next hour answer false from one `stat`. Never throws: a
 * check must not fail the command it rides.
 *
 * @ref LLP 0636#check [implements]: at most once an hour, one stat otherwise; nothing written where no service is installed
 * @param {{ argv: string[], platform: NodeJS.Platform, stateRoot: string, homeDir?: string, nowMs: number }} opts
 * @returns {boolean}
 */
export function serviceRepairCheckDue(opts) {
  if (opts.platform !== 'darwin' && opts.platform !== 'linux') return false
  if (opts.argv[0] === 'daemon' && SERVICE_VERBS.has(opts.argv[1] ?? '')) return false
  // A dry run promises to change nothing, the marker included.
  if (opts.argv.some((arg) => arg === '--dry-run' || arg.startsWith('--dry-run='))) return false
  try {
    let next = 0
    try {
      next = fs.statSync(serviceRepairMarkerPath(opts.stateRoot)).mtimeMs
    } catch { /* no marker yet: due */ }
    if (next > opts.nowMs) return false
    if (!fs.existsSync(serviceFilePath(opts.platform, opts.homeDir))) return false
    setNextServiceRepairCheck(opts.stateRoot, opts.nowMs + SERVICE_REPAIR_CHECK_INTERVAL_MS)
    return true
  } catch {
    return false
  }
}

/**
 * The last repair, for `hyp status`, while it is under a day old.
 *
 * @param {string} stateRoot
 * @param {number} nowMs
 * @returns {{ at: string, from: string, to: string, platform: string, backup?: string } | null}
 */
export function recentServiceRepair(stateRoot, nowMs) {
  try {
    const record = JSON.parse(fs.readFileSync(serviceRepairRecordPath(stateRoot), 'utf8'))
    const at = Date.parse(record?.at)
    if (!Number.isFinite(at) || nowMs - at > SERVICE_REPAIR_NOTE_MS || at > nowMs + 60_000) return null
    if (typeof record.from !== 'string' || typeof record.to !== 'string') return null
    return { at: record.at, from: record.from, to: record.to, platform: String(record.platform ?? ''), ...(typeof record.backup === 'string' ? { backup: record.backup } : {}) }
  } catch {
    return null
  }
}
