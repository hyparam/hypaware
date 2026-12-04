// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { FORK_FINGERPRINT_UUIDS, loadSessionForkFingerprints } from '../control/session_ignore_store.js'

/**
 * Reading a Claude Code transcript well enough to fingerprint it, and finding
 * which transcript belongs to a session id.
 *
 * This lives in core, beside `src/core/codex/rollout_session_meta.js`, for the
 * same reason that one does: the on-disk formats it reads are inputs to the
 * client-agnostic `hyp session` verb and to the privacy store, neither of
 * which may import a plugin. It is not a second `@hypaware/claude` context
 * reader: that one returns typed records for the projector and compacts the
 * channel as it goes, while this answers one question off a bounded tail read.
 *
 * Nothing in this module retains, logs, or returns transcript content. A line
 * is parsed only to take its `uuid`, and the parsed value is dropped.
 * @ref LLP 0637#fingerprint [constrained-by]: a fingerprint is line uuids and
 * nothing else
 */

/** How much of the session-context channel's tail is scanned for a match. */
const CONTEXT_TAIL_BYTES = 512 * 1024

/**
 * How much of a transcript's head is read to collect its leading uuids.
 *
 * A bound rather than a line count: an early line can carry a large tool
 * result, and this read happens on a client hook path. Claude writes its
 * session-start lines first and they are small, so 64 KiB reaches well past
 * the eight lines a fingerprint's head needs in every transcript that is not
 * already pathological - and one that is simply yields fewer uuids, which the
 * head filter tolerates: any one shared uuid passes it.
 */
const TRANSCRIPT_HEAD_BYTES = 64 * 1024

/**
 * The channel the managed Claude hook appends to and the exchange projector
 * reads: `<stateRoot>/plugins/@hypaware/claude/session-context.jsonl`.
 *
 * @param {string} stateRoot
 * @returns {string}
 */
export function claudeSessionContextFile(stateRoot) {
  return path.join(stateRoot, 'plugins', '@hypaware', 'claude', 'session-context.jsonl')
}

/**
 * The transcript path last recorded for `sessionId`, or `undefined` when the
 * channel has no record of it (no managed hook, a Desktop session that never
 * ran one, a Codex or OpenCode id, an id typed by hand).
 *
 * The channel is append-only, so the newest matching line wins; the scan is
 * newest-first over a bounded tail and stops at the first hit.
 *
 * @param {string} stateRoot
 * @param {string} sessionId
 * @returns {string | undefined}
 */
export function claudeTranscriptPathForSession(stateRoot, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const raw = readTail(claudeSessionContextFile(stateRoot), CONTEXT_TAIL_BYTES)
  if (!raw) return undefined
  const lines = raw.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    /** @type {unknown} */
    let parsed
    try { parsed = JSON.parse(line) } catch { continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const record = /** @type {Record<string, unknown>} */ (parsed)
    if (record.session_id !== sessionId) continue
    const transcript = record.transcript_path
    if (typeof transcript === 'string' && transcript.length > 0) return transcript
  }
  return undefined
}

/**
 * The leading line uuids of a transcript, in file order, at most `limit` of
 * them. Empty when the file is missing, unreadable, or carries no uuid in its
 * head: an empty fingerprint is never written and never matches, so every
 * failure here loses fork protection rather than inventing one.
 *
 * @param {string} filePath
 * @param {number} [limit]
 * @returns {string[]}
 */
export function readTranscriptHeadUuids(filePath, limit = FORK_FINGERPRINT_UUIDS) {
  /** @type {string[]} */
  const out = []
  if (typeof filePath !== 'string' || filePath.length === 0) return out
  let handle
  /** @type {string} */
  let text
  let complete = false
  try {
    handle = fs.openSync(filePath, 'r')
    const size = fs.fstatSync(handle).size
    const length = Math.min(size, TRANSCRIPT_HEAD_BYTES)
    complete = length === size
    const buffer = Buffer.alloc(length)
    const read = fs.readSync(handle, buffer, 0, length, 0)
    text = buffer.subarray(0, read).toString('utf8')
  } catch {
    return out
  } finally {
    if (handle !== undefined) try { fs.closeSync(handle) } catch { /* already gone */ }
  }
  const lines = text.split('\n')
  // The read cuts mid-line unless it reached the end of the file, so the last
  // fragment is dropped rather than parsed as a record.
  if (!complete) lines.pop()
  for (const line of lines) {
    if (out.length >= limit) break
    if (!line) continue
    /** @type {unknown} */
    let parsed
    try { parsed = JSON.parse(line) } catch { continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const uuid = /** @type {Record<string, unknown>} */ (parsed).uuid
    if (typeof uuid === 'string' && uuid.length > 0) out.push(uuid)
  }
  return out
}

/**
 * Read at most the last `maxBytes` of a file, or `''` when it cannot be read.
 *
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {string}
 */
function readTail(filePath, maxBytes) {
  let handle
  try {
    handle = fs.openSync(filePath, 'r')
    const size = fs.fstatSync(handle).size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    if (length <= 0) return ''
    const buffer = Buffer.alloc(length)
    const read = fs.readSync(handle, buffer, 0, length, start)
    const text = buffer.subarray(0, read).toString('utf8')
    if (start === 0) return text
    // The cut leaves a partial record at the front; drop it.
    const newline = text.indexOf('\n')
    return newline === -1 ? '' : text.slice(newline + 1)
  } catch {
    return ''
  } finally {
    if (handle !== undefined) try { fs.closeSync(handle) } catch { /* already gone */ }
  }
}

/**
 * A line counts as the session's own when it is stamped no earlier than this
 * before its transcript file was created. A fork copies its parent's lines
 * with their original timestamps and writes its first own line a moment before
 * the file exists (0.4 s on the fork measured for LLP 0637).
 */
const OWN_LINE_SKEW_MS = 2000

/** A transcript line longer than this is skipped, never parsed. */
const MAX_LINE_CHARS = 16 * 1024 * 1024

/** How far before and after `ownStart` the hook looks in a candidate copy. */
const OWN_WINDOW_BEFORE = 64 * 1024
const OWN_WINDOW_AFTER = 512 * 1024

/**
 * The fork fingerprint of a session, from its transcript: its leading uuids,
 * and the first uuids it wrote itself on its active chain, with the offset
 * where those begin.
 *
 * Its own lines are the ones stamped no earlier than its file's creation (less
 * `OWN_LINE_SKEW_MS`): a fork's copied lines keep their original timestamps.
 * The active chain is followed from the newest own line back through
 * `parentUuid`, and across a compaction through `logicalParentUuid` (a
 * compaction boundary has a null `parentUuid`), so lines a rewind abandoned
 * are not taken and a compaction does not cut the chain short. Its own lines
 * after its latest compaction are kept too, as `recent`.
 *
 * Resolves `{ reason }` instead when there is nothing to fingerprint: no
 * readable file, no creation time from the file system, or no line of its own
 * yet (a fork closed at its first `SessionStart`, before it wrote anything).
 *
 * @ref LLP 0637#fingerprint [implements]: the session's own lines, so only what descends from it matches
 * @param {string} filePath
 * @returns {Promise<{ head: string[], own: string[], ownStart: number, recent: string[] } | { reason: string }>}
 */
export async function computeSessionForkFingerprint(filePath) {
  /** @type {string[]} */
  let recent = []
  let compacted = false
  let birth
  try {
    birth = fs.statSync(filePath).birthtimeMs
  } catch {
    return { reason: 'no_transcript' }
  }
  if (!(birth > 0)) return { reason: 'no_birth_time' }
  const threshold = birth - OWN_LINE_SKEW_MS
  /** @type {string[]} */
  const head = []
  /** @type {Map<string, string | null>} */
  const ownParent = new Map()
  /** @type {string | undefined} */
  let newest
  /** @type {number | undefined} */
  let ownStart
  let offset = 0
  try {
    const lines = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
    for await (const line of lines) {
      const at = offset
      offset += Buffer.byteLength(line) + 1
      if (!line || line.length > MAX_LINE_CHARS) continue
      /** @type {unknown} */
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const record = /** @type {Record<string, unknown>} */ (parsed)
      const uuid = record.uuid
      if (typeof uuid !== 'string' || !uuid) continue
      if (head.length < FORK_FINGERPRINT_UUIDS) head.push(uuid)
      const stamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
      if (!(stamp >= threshold)) continue
      if (ownStart === undefined) ownStart = at
      const boundary = record.parentUuid === null && typeof record.logicalParentUuid === 'string'
      if (boundary) {
        compacted = true
        recent = []
      }
      if (recent.length < FORK_FINGERPRINT_UUIDS) recent.push(uuid)
      ownParent.set(uuid, typeof record.parentUuid === 'string' ? record.parentUuid : boundary ? /** @type {string} */ (record.logicalParentUuid) : null)
      newest = uuid
    }
  } catch {
    return { reason: 'unreadable' }
  }
  if (newest === undefined || ownStart === undefined) return { reason: 'no_own_lines' }
  /** @type {string[]} */
  const chain = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (let at = /** @type {string | null | undefined} */ (newest); at && ownParent.has(at) && !seen.has(at); at = ownParent.get(at)) {
    seen.add(at)
    chain.push(at)
  }
  chain.reverse()
  const own = chain.slice(0, FORK_FINGERPRINT_UUIDS)
  if (own.length === 0) return { reason: 'no_own_lines' }
  return { head, own, ownStart, recent: compacted ? recent : [] }
}

/**
 * Does the transcript at `filePath` carry any of `uuids` near `offset`? A copy
 * of a session carries its lines at the offsets they had there (a fork
 * rewrites only the session id, which keeps its length), so a bounded window
 * is read rather than the whole file.
 *
 * @param {string} filePath
 * @param {readonly string[]} uuids
 * @param {number} offset
 * @returns {boolean}
 */
export function transcriptCarriesNear(filePath, uuids, offset) {
  let handle
  try {
    handle = fs.openSync(filePath, 'r')
    const size = fs.fstatSync(handle).size
    const start = Math.max(0, offset - OWN_WINDOW_BEFORE)
    if (start >= size) return false
    const length = Math.min(size, offset + OWN_WINDOW_AFTER) - start
    const buffer = Buffer.alloc(length)
    const read = fs.readSync(handle, buffer, 0, length, start)
    const text = buffer.subarray(0, read).toString('latin1')
    return uuids.some((uuid) => text.includes(uuid))
  } catch {
    return false
  } finally {
    if (handle !== undefined) try { fs.closeSync(handle) } catch { /* already gone */ }
  }
}

/**
 * The ignored sessions this transcript is a copy of: every stored fingerprint
 * whose head it shares and whose own lines it carries. Fast enough for the
 * managed hook on every prompt: the head read is 64 KiB, and only a session
 * that shares a head with an ignored one reads a window more.
 *
 * Never names `selfId`. An empty answer on any read failure, so a failure
 * loses fork protection rather than ignoring a session wrongly.
 *
 * @ref LLP 0637#match [implements]: a shared head finds the family; the own lines decide the direction
 * @param {string} stateRoot
 * @param {string} filePath
 * @param {string} [selfId]
 * @returns {string[]}
 */
export function forkAncestorIds(stateRoot, filePath, selfId) {
  const head = new Set(readTranscriptHeadUuids(filePath))
  if (head.size === 0) return []
  /** @type {string[]} */
  const ids = []
  for (const fingerprint of loadSessionForkFingerprints(stateRoot, head)) {
    if (fingerprint.id === selfId) continue
    // A copy of only the conversation since the latest compaction begins with
    // those lines; a copy of the whole file carries the first own lines where
    // they were.
    if (fingerprint.recent.some((uuid) => head.has(uuid))
      || transcriptCarriesNear(filePath, fingerprint.own, fingerprint.ownStart)) ids.push(fingerprint.id)
  }
  return ids
}

/**
 * Which of `fingerprints` a set of line uuids matches: the same test as
 * `forkAncestorIds`, for a caller that has already parsed the transcript (the
 * backfill), so no offset is needed.
 *
 * @param {Array<{ id: string, head: string[], own: string[], recent?: string[] }>} fingerprints
 * @param {Set<string>} uuids
 * @param {string} [selfId]
 * @returns {string[]}
 */
export function forkAncestorIdsOfUuids(fingerprints, uuids, selfId) {
  /** @type {string[]} */
  const ids = []
  for (const fingerprint of fingerprints) {
    if (fingerprint.id === selfId) continue
    if (fingerprint.own.some((uuid) => uuids.has(uuid)) || (fingerprint.recent ?? []).some((uuid) => uuids.has(uuid))) ids.push(fingerprint.id)
  }
  return ids
}

/**
 * The transcript path last recorded for every session id the managed hook has
 * seen, from one read of the session-context channel's tail.
 *
 * @param {string} stateRoot
 * @returns {Map<string, string>}
 */
export function claudeTranscriptPaths(stateRoot) {
  /** @type {Map<string, string>} */
  const out = new Map()
  const raw = readTail(claudeSessionContextFile(stateRoot), CONTEXT_TAIL_BYTES)
  if (!raw) return out
  for (const line of raw.split('\n')) {
    if (!line) continue
    /** @type {unknown} */
    let parsed
    try { parsed = JSON.parse(line) } catch { continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const record = /** @type {Record<string, unknown>} */ (parsed)
    if (typeof record.session_id === 'string' && typeof record.transcript_path === 'string' && record.transcript_path) {
      out.set(record.session_id, record.transcript_path)
    }
  }
  return out
}
