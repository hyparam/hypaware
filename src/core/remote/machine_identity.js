// @ts-check

import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { OWNER_DIR_MODE, OWNER_FILE_MODE } from '../runtime/owner_only.js'
import { atomicWriteFileSync } from '../util/fs_atomic.js'
import { Attr, getLogger } from '../observability/index.js'

/** The file under the state root that holds this install's machine id. */
const MACHINE_FILE = 'machine.json'

/** `col` is for collector: the prefix says what the id names when it turns up in a log. */
const MACHINE_ID_PREFIX = 'col-'

const MACHINE_ID = /^col-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The server bounds a host label at 128 characters; send no more than it keeps. */
const MAX_NAME_CHARS = 128

/**
 * Where the machine id lives: `<stateRoot>/machine.json`. It sits at the state
 * root, not in the central plugin's state directory, so `hyp leave` (which
 * removes `identity.json`) and a re-join keep it.
 *
 * @ref LLP 0630#home [implements]: the id outlives the enrollment it names
 * @param {string} stateRoot
 * @returns {string}
 */
export function machineIdPath(stateRoot) {
  return path.join(stateRoot, MACHINE_FILE)
}

/**
 * {@link machineIdPath} for a plugin that only knows its own state directory,
 * `<stateRoot>/plugins/<pluginName>`. A scoped name is two path segments.
 *
 * @param {string} pluginStateDir
 * @param {string} pluginName
 * @returns {string}
 */
export function machineIdPathForPlugin(pluginStateDir, pluginName) {
  const up = pluginName.split('/').map(() => '..')
  return machineIdPath(path.resolve(pluginStateDir, ...up, '..'))
}

/**
 * This install's machine id: read from disk, or made and saved on first use.
 * The CLI and the daemon can both ask for the first time at once, so creation
 * is an exclusive link of a fully written temp file: one caller wins and the
 * other reads the winner's id. Neither ever sees a half-written file.
 *
 * A disk that refuses the file must not block a sign-in or a join, so a
 * failure returns nothing and the server falls back to how it matched before.
 *
 * @ref LLP 0630#id [implements]: one random id per install, made on first use so installs that predate it get one too
 * @param {string} filePath from {@link machineIdPath}
 * @returns {string | undefined}
 */
export function readOrCreateMachineId(filePath) {
  try {
    return readOrCreate(filePath)
  } catch (err) {
    // Not fatal, but the server then matches this machine by hostname, which
    // can enroll it twice; leave a trace of why.
    getLogger('remote').warn('remote.machine_id_unavailable', {
      [Attr.COMPONENT]: 'remote',
      [Attr.OPERATION]: 'remote.machine_id',
      [Attr.STATUS]: 'degraded',
      [Attr.ERROR_KIND]: /** @type {NodeJS.ErrnoException} */ (err)?.code ?? 'machine_id_failed',
    })
    return undefined
  }
}

/**
 * @param {string} filePath
 * @returns {string}
 */
function readOrCreate(filePath) {
  const existing = readMachineId(filePath)
  if (existing) return existing
  const id = MACHINE_ID_PREFIX + randomUUID()
  const data = JSON.stringify({ machine_id: id }) + '\n'
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: OWNER_DIR_MODE })
  const tmp = `${filePath}.${process.pid}-${id}.tmp`
  try {
    fs.writeFileSync(tmp, data, { mode: OWNER_FILE_MODE, flag: 'wx' })
    fs.linkSync(tmp, filePath)
    return id
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err
    // Another process created it first, or an unreadable file is in the way.
    const winner = readMachineId(filePath)
    if (winner) return winner
    atomicWriteFileSync(filePath, data, { mode: OWNER_FILE_MODE })
    return id
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/**
 * @param {string} filePath
 * @returns {string | undefined} undefined when the file is missing or does not hold an id
 */
function readMachineId(filePath) {
  let text
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return undefined
    throw err
  }
  try {
    const id = JSON.parse(text)?.machine_id
    return typeof id === 'string' && MACHINE_ID.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * The name a person would call this computer. On macOS that is the Sharing
 * name ("Ada's MacBook Pro"), which stays put while `os.hostname()` follows
 * the network. Everywhere else, and when macOS will not say, the hostname.
 *
 * @ref LLP 0630#name [implements]: the label defaults to the computer name; it is shown, never matched on
 * @param {{ platform?: NodeJS.Platform, hostname?: () => string, exec?: (file: string, args: string[]) => string }} [deps]
 * @returns {string}
 */
export function machineName({ platform = process.platform, hostname = os.hostname, exec = scutil } = {}) {
  let name = ''
  if (platform === 'darwin') {
    try {
      name = exec('/usr/sbin/scutil', ['--get', 'ComputerName']).trim()
    } catch {
      // fall through to the hostname
    }
  }
  return cutName(name || hostname())
}

/**
 * {@link machineName} without blocking: the daemon asks during a join, and a
 * slow `scutil` must not stall its event loop. Same answer, same 2 s bound.
 *
 * @param {{ platform?: NodeJS.Platform, hostname?: () => string, exec?: (file: string, args: string[]) => Promise<string> }} [deps]
 * @returns {Promise<string>}
 */
export async function machineNameAsync({ platform = process.platform, hostname = os.hostname, exec = scutilAsync } = {}) {
  let name = ''
  if (platform === 'darwin') {
    try {
      name = (await exec('/usr/sbin/scutil', ['--get', 'ComputerName'])).trim()
    } catch {
      // fall through to the hostname
    }
  }
  return cutName(name || hostname())
}

/**
 * At most {@link MAX_NAME_CHARS} UTF-16 units, the server's bound, without
 * splitting a character that takes two (an emoji) at the cut.
 *
 * @param {string} name
 * @returns {string}
 */
export function cutName(name) {
  if (name.length <= MAX_NAME_CHARS) return name
  const last = name.charCodeAt(MAX_NAME_CHARS - 1)
  return name.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_NAME_CHARS - 1 : MAX_NAME_CHARS)
}

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {string}
 */
function scutil(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
}

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function scutilAsync(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: 2000 }, (err, stdout) => { if (err) reject(err); else resolve(stdout) })
  })
}
