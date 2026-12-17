// @ts-check

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { atomicWriteFileSync } from '../util/fs_atomic.js'
import { sessionForkFingerprintsDir, sessionIgnoresDir } from '../runtime/paths.js'

/** @import { PluginLogger } from '../../../hypaware-plugin-kernel-types.js' */

const LOAD_ERROR = 'Session exclusions could not be loaded; capture is disabled. Repair the session-ignores store and restart HypAware.'

// @ref LLP 0403#storage [implements]: independent markers persist opt-outs;
// live membership checks remain ordinary Set lookups.
/** @extends {Set<string>} */
export class SessionIgnoreSet extends Set {
  /** @param {string} stateDir @param {PluginLogger} [log] */
  constructor(stateDir, log) {
    super()
    this.stateDir = stateDir
    this.directory = sessionIgnoresDir(stateDir)
    this.bytes = 0
    this.log = log
    /** @type {string | undefined} */
    this.loadError = undefined
    // @ref LLP 0403#storage [implements]: preserve routing when privacy state
    // cannot load. Capture seams refuse all content until a valid refresh.
    try { this.refresh() } catch { /* refresh records the failure */ }
  }

  /**
   * Reload once per backfill run, poll tick or recording-notice answer, never
   * per live message.
   */
  refresh() {
    try {
      this.load()
      this.loadError = undefined
    } catch {
      const firstFailure = !this.loadError
      this.loadError = LOAD_ERROR
      if (firstFailure) this.log?.error('session_ignore_load_failed', {
        component: 'session-ignore', operation: 'load', status: 'error',
        error_kind: 'session_ignore_load_failed',
      })
      throw new Error(LOAD_ERROR)
    }
  }

  load() {
    const loaded = new Set()
    let directory
    try {
      directory = fs.opendirSync(this.directory)
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        super.clear()
        this.bytes = 0
        return
      }
      throw error
    }
    let bytes = 0
    try {
      let entry
      while ((entry = directory.readSync())) {
        if (/^[a-f0-9]{64}\.json\.\d+\.[a-f0-9]+\.tmp$/.test(entry.name)) continue
        if (!/^[a-f0-9]{64}\.json$/.test(entry.name)) throw new Error('Invalid session exclusion filename')
        const file = path.join(this.directory, entry.name)
        const stat = fs.lstatSync(file)
        bytes += stat.size
        if (!stat.isFile() || stat.size > 64 * 1024 || bytes > 4 * 1024 * 1024 || loaded.size >= 10000) {
          throw new Error('session ignore store is invalid or exceeds its read limit')
        }
        const id = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (typeof id !== 'string' || !id.trim() || markerName(id) !== entry.name) {
          throw new Error('session ignore store contains an invalid exclusion')
        }
        loaded.add(id)
      }
    } finally {
      directory.closeSync()
    }
    super.clear()
    for (const id of loaded) super.add(id)
    this.bytes = bytes
  }

  /** @param {string} id */
  add(id) {
    if (this.loadError) throw new Error(this.loadError)
    const data = JSON.stringify(id)
    if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(data) > 64 * 1024) {
      throw new Error('invalid session ignore id')
    }
    const extra = this.has(id) ? 0 : Buffer.byteLength(data)
    if ((!this.has(id) && this.size >= 10000) || this.bytes + extra > 4 * 1024 * 1024) {
      throw new Error('session ignore store is full')
    }
    // Save before changing memory or acknowledging. Repeated adds still write:
    // another recorder may have removed the marker since this snapshot loaded.
    atomicWriteFileSync(path.join(this.directory, markerName(id)), data, { mode: 0o600, dirMode: 0o700 })
    this.bytes += extra
    return super.add(id)
  }

  /**
   * Remove an exclusion, and the fork fingerprint kept for it: `unignore`
   * means "record this conversation again", so its forks are no longer closed.
   * @ref LLP 0637#fingerprint [implements]: the fingerprint goes with the marker
   * @param {string} id
   */
  delete(id) {
    if (this.loadError) throw new Error(this.loadError)
    fs.rmSync(path.join(this.directory, markerName(id)), { force: true })
    removeSessionForkFingerprint(this.stateDir, id)
    const removed = super.delete(id)
    if (removed) this.bytes -= Buffer.byteLength(JSON.stringify(id))
    return removed
  }

  clear() {
    throw new Error('Remove session exclusions explicitly with session unignore')
  }
}

/** @param {string} id */
export function markerName(id) {
  return `${sessionHash(id)}.json`
}

/** @param {string} id */
function sessionHash(id) {
  return createHash('sha256').update(JSON.stringify(id)).digest('hex')
}

/**
 * Is `id` excluded, answered from one `stat` rather than a full load: a client
 * hook is a fresh process asking about one id.
 *
 * @param {string} stateDir
 * @param {string} id
 * @returns {boolean}
 */
export function hasSessionIgnoreMarker(stateDir, id) {
  if (typeof id !== 'string' || !id.trim()) return false
  try {
    return fs.lstatSync(path.join(sessionIgnoresDir(stateDir), markerName(id))).isFile()
  } catch {
    return false
  }
}

// ----- Fork fingerprints (LLP 0637) -----

/** How many uuids of each kind a fingerprint holds. */
export const FORK_FINGERPRINT_UUIDS = 8

/** One fingerprint file: `<sha256 of the id's JSON>.json`. */
const FINGERPRINT_FILE = /^[a-f0-9]{64}\.json$/

/** A fingerprint is small; anything larger is not one. */
const FINGERPRINT_MAX_BYTES = 4 * 1024

/** The whole directory's ceiling, checked by the writer. */
const FINGERPRINTS_MAX_BYTES = 1024 * 1024

/**
 * What may appear in a fingerprint: a canonical uuid and nothing else. A
 * shared value is read as proof of a copied conversation only because the
 * values are random, so a short or constant token must never get in.
 * @ref LLP 0637#match [constrained-by]: one shared value is not a coincidence only while the values are random
 */
const FINGERPRINT_TOKEN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * Narrow a stored value to the fork fingerprint of one ignored session, or
 * `undefined` when it is anything else.
 *
 * - `head`: the first line uuids of its transcript. Every relative (parent,
 *   sibling, fork) carries them, so they are only a cheap filter.
 * - `own`: the first line uuids the session wrote itself, on its active chain
 *   at ignore time. A copy taken from it at any later point carries them; its
 *   parent and siblings never do, because those lines were never written there.
 * - `ownStart`: the byte offset in its transcript where its own lines begin,
 *   which is where a copy of it carries them too.
 * - `recent`: its own lines after its latest compaction, if it has one. A copy
 *   of only the conversation since that compaction begins with them.
 *
 * @ref LLP 0637#fingerprint [implements]
 * @param {unknown} value
 * @returns {{ head: string[], own: string[], ownStart: number, recent: string[] } | undefined}
 */
export function parseSessionForkFingerprint(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = /** @type {Record<string, unknown>} */ (value)
  const head = tokenList(record.head, 0)
  const own = tokenList(record.own, 1)
  const recent = record.recent === undefined ? [] : tokenList(record.recent, 0)
  const ownStart = record.ownStart
  if (!head || !own || !recent || typeof ownStart !== 'number' || !Number.isSafeInteger(ownStart) || ownStart < 0) return undefined
  return { head, own, ownStart, recent }
}

/**
 * @param {unknown} value
 * @param {number} min
 * @returns {string[] | undefined}
 */
function tokenList(value, min) {
  if (!Array.isArray(value) || value.length < min || value.length > FORK_FINGERPRINT_UUIDS) return undefined
  for (const token of value) if (typeof token !== 'string' || !FINGERPRINT_TOKEN.test(token)) return undefined
  return /** @type {string[]} */ ([...value])
}

/**
 * Store the fork fingerprint of an excluded session. Written only once its
 * marker is on disk, so a fingerprint never outlives an exclusion that was
 * never taken.
 *
 * @ref LLP 0637#fingerprint [implements]
 * @param {string} stateDir
 * @param {string} id
 * @param {{ head: string[], own: string[], ownStart: number, recent?: string[] }} fingerprint
 * @returns {boolean} whether it was stored
 */
export function writeSessionForkFingerprint(stateDir, id, fingerprint) {
  if (typeof id !== 'string' || !id.trim()) return false
  const parsed = parseSessionForkFingerprint(fingerprint)
  if (!parsed) return false
  const data = JSON.stringify(parsed)
  if (Buffer.byteLength(data) > FINGERPRINT_MAX_BYTES) return false
  const dir = sessionForkFingerprintsDir(stateDir)
  let bytes = Buffer.byteLength(data)
  walkFingerprints(dir, (_name, file) => {
    try { bytes += fs.lstatSync(file).size } catch { /* gone */ }
    return undefined
  })
  if (bytes > FINGERPRINTS_MAX_BYTES) return false
  atomicWriteFileSync(path.join(dir, `${sessionHash(id)}.json`), data, { mode: 0o600, dirMode: 0o700 })
  return true
}

/**
 * @param {string} stateDir
 * @param {string} id
 */
export function removeSessionForkFingerprint(stateDir, id) {
  if (typeof id !== 'string' || !id.trim()) return
  fs.rmSync(path.join(sessionForkFingerprintsDir(stateDir), `${sessionHash(id)}.json`), { force: true })
}

/**
 * @param {string} stateDir
 * @param {string} id
 * @returns {boolean}
 */
export function hasOwnSessionForkFingerprint(stateDir, id) {
  if (typeof id !== 'string' || !id.trim()) return false
  try {
    return fs.lstatSync(path.join(sessionForkFingerprintsDir(stateDir), `${sessionHash(id)}.json`)).isFile()
  } catch {
    return false
  }
}

/**
 * Is any fork fingerprint stored? One directory read that stops at the first
 * fingerprint, in a directory that holds nothing else, so the managed hook's
 * per-prompt cost does not grow with the number of ignored sessions.
 *
 * @ref LLP 0637#cost [implements]: O(1) on the common path
 * @param {string} stateDir
 * @returns {boolean}
 */
export function hasSessionForkFingerprint(stateDir) {
  return walkFingerprints(sessionForkFingerprintsDir(stateDir), () => true) === true
}

/**
 * Every stored fingerprint whose session is still excluded, with its id.
 *
 * A fingerprint without a marker beside it protects nothing (its exclusion was
 * removed), so it is skipped rather than allowed to close forks. A damaged
 * fingerprint is skipped too: it can only lose fork protection, never ignore a
 * session wrongly. Bounded by the directory's ceiling.
 *
 * With `head`, only fingerprints sharing one of its uuids are returned, and
 * the marker is read for those alone: the managed hook asks this on every
 * prompt, and an unrelated fingerprint then costs one small read.
 *
 * @param {string} stateDir
 * @param {Set<string>} [head]
 * @returns {Array<{ id: string, head: string[], own: string[], ownStart: number, recent: string[] }>}
 */
export function loadSessionForkFingerprints(stateDir, head) {
  /** @type {Array<{ id: string, head: string[], own: string[], ownStart: number, recent: string[] }>} */
  const out = []
  const markers = sessionIgnoresDir(stateDir)
  walkFingerprints(sessionForkFingerprintsDir(stateDir), (name, file) => {
    let raw
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > FINGERPRINT_MAX_BYTES) return undefined
      raw = fs.readFileSync(file, 'utf8')
    } catch { return undefined }
    /** @type {unknown} */
    let parsedJson
    try { parsedJson = JSON.parse(raw) } catch { return undefined }
    const fingerprint = parseSessionForkFingerprint(parsedJson)
    if (!fingerprint) return undefined
    if (head && !fingerprint.head.some((uuid) => head.has(uuid)) && !fingerprint.recent.some((uuid) => head.has(uuid))) return undefined
    /** @type {unknown} */
    let id
    try { id = JSON.parse(fs.readFileSync(path.join(markers, name), 'utf8')) } catch { return undefined }
    if (typeof id !== 'string' || markerName(id) !== name) return undefined
    out.push({ id, ...fingerprint })
    return undefined
  })
  return out
}

/**
 * Walk the fingerprint directory, stopping as soon as `visit` returns a value.
 *
 * @param {string} dir
 * @param {(name: string, file: string) => boolean | undefined} visit
 * @returns {boolean | undefined}
 */
function walkFingerprints(dir, visit) {
  let directory
  try {
    directory = fs.opendirSync(dir)
  } catch {
    return undefined
  }
  try {
    let entry
    while ((entry = directory.readSync())) {
      if (!FINGERPRINT_FILE.test(entry.name)) continue
      const answer = visit(entry.name, path.join(dir, entry.name))
      if (answer !== undefined) return answer
    }
  } catch {
    return undefined
  } finally {
    directory.closeSync()
  }
  return undefined
}

/** @param {Set<string> | undefined} set */
export function refreshSessionIgnores(set) {
  if (set instanceof SessionIgnoreSet) set.refresh()
}

/** @param {Set<string> | undefined} set */
export function sessionIgnoreLoadError(set) {
  return set instanceof SessionIgnoreSet ? set.loadError : undefined
}
