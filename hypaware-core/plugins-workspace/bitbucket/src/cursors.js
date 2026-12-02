// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJsonSync } from 'hypaware/core/util'
import { bitbucketError } from './http.js'
import { commitKey, positiveInt, repoSlug } from './keys.js'

/** @import { CommitTask, CursorState, PullTask, PullWatermark, RepoCursor, RepoWork } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

/** Identities carried on one watermark; overflow degrades to a duplicate row, never a lost one. */
export const MAX_BOUNDARY_IDS = 1000
/** A page of tasks is at most one listing page; the cap only bounds a hand-edited sidecar. */
const MAX_TASKS = 200
const MAX_BYTES = 32 * 1024 * 1024

/** @param {string} stateDir */
export function cursorPath(stateDir) {
  return path.join(stateDir, 'bitbucket-cursors.json')
}

/**
 * Read the per-repository capture cursors. A missing sidecar is a fresh start
 * with an empty generation; an unreadable one is an error, because starting
 * clean would silently re-import every repository.
 *
 * Mutable per-repository control state, so it lives beside `bitbucket_events`
 * rather than in it (LLP 0360#cursoring). Backfill and polling share it.
 *
 * @param {string} stateDir
 * @returns {CursorState}
 */
export function readCursors(stateDir) {
  try {
    const file = cursorPath(stateDir)
    if (fs.statSync(file).size > MAX_BYTES) throw new Error()
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || raw.version !== 1 || typeof raw.generation !== 'string' || !raw.repos || typeof raw.repos !== 'object' || Array.isArray(raw.repos)) throw new Error()
    /** @type {Record<string, RepoCursor>} */
    const repos = {}
    for (const [name, value] of Object.entries(raw.repos)) {
      const slug = repoSlug(name)
      if (slug && value && typeof value === 'object') repos[slug] = readRepoCursor(/** @type {Record<string, unknown>} */ (value))
    }
    const next = repoSlug(raw.next_repo)
    return {
      version: 1,
      generation: raw.generation,
      repos,
      ...(next ? { next_repo: next } : {}),
      ...(typeof raw.pending === 'boolean' ? { pending: raw.pending } : {}),
    }
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return { version: 1, generation: '', repos: {} }
    throw bitbucketError('cursor', 'cannot read capture cursors; repair or remove bitbucket-cursors.json before retrying')
  }
}

/**
 * Persist the cursors under a fresh generation. The in-memory generation only
 * moves once the write has landed, so a failed write is not mistaken for
 * another process's.
 *
 * @param {string} stateDir
 * @param {CursorState} state
 */
export function writeCursors(stateDir, state) {
  const generation = randomUUID()
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    atomicWriteJsonSync(cursorPath(stateDir), { ...state, generation }, { mode: 0o600 })
  } catch {
    throw bitbucketError('cursor_write', 'failed to persist capture progress; the next tick replays the uncommitted page')
  }
  state.generation = generation
}

/** @param {Record<string, unknown>} v @returns {RepoCursor} */
function readRepoCursor(v) {
  /** @type {RepoCursor} */
  const cursor = {}
  const pulls = readWatermark(v.pulls)
  if (pulls) cursor.pulls = pulls
  const head = commitKey(v.commits_head)
  if (head) cursor.commits_head = head
  const work = readWork(v.work)
  if (work) cursor.work = work
  return cursor
}

/** @param {unknown} value @returns {PullWatermark | null} */
function readWatermark(value) {
  if (!value || typeof value !== 'object') return null
  const v = /** @type {Record<string, unknown>} */ (value)
  if (!isTime(v.since)) return null
  const ids = Array.isArray(v.ids) ? [...new Set(v.ids.filter((n) => positiveInt(n) !== null))].slice(-MAX_BOUNDARY_IDS) : []
  return { since: v.since, ids: /** @type {number[]} */ (ids) }
}

/** @param {unknown} value @returns {RepoWork | null} */
function readWork(value) {
  if (!value || typeof value !== 'object') return null
  const v = /** @type {Record<string, unknown>} */ (value)
  if ((v.mode !== 'backfill' && v.mode !== 'poll') || (v.phase !== 'pulls' && v.phase !== 'commits')) return null
  /** @type {RepoWork} */
  const work = { mode: v.mode, phase: v.phase }
  if (isPage(v.page)) work.page = v.page
  if (v.pulls_done === true) work.pulls_done = true
  const high = readWatermark(v.pulls_high)
  if (high) work.pulls_high = high
  if (Array.isArray(v.pull_tasks)) work.pull_tasks = v.pull_tasks.map(readPullTask).filter((t) => t !== null).slice(0, MAX_TASKS)
  if (typeof v.branch === 'string' && v.branch !== '' && v.branch.length <= 1024) work.branch = v.branch
  const first = commitKey(v.commits_first)
  if (first) work.commits_first = first
  if (v.commits_done === true) work.commits_done = true
  if (Array.isArray(v.commit_tasks)) work.commit_tasks = v.commit_tasks.map(readCommitTask).filter((t) => t !== null).slice(0, MAX_TASKS)
  return work
}

/** @param {unknown} value @returns {PullTask | null} */
function readPullTask(value) {
  if (!value || typeof value !== 'object') return null
  const v = /** @type {Record<string, unknown>} */ (value)
  const id = positiveInt(v.id)
  if (id === null || (v.phase !== 'files' && v.phase !== 'commits' && v.phase !== 'comments')) return null
  return {
    id,
    phase: v.phase,
    comments: v.comments === true,
    ...(isTime(v.created_on) ? { created_on: v.created_on } : {}),
    ...(isTime(v.since) ? { since: v.since } : {}),
    ...(isPage(v.page) ? { page: v.page } : {}),
  }
}

/** @param {unknown} value @returns {CommitTask | null} */
function readCommitTask(value) {
  if (!value || typeof value !== 'object') return null
  const v = /** @type {Record<string, unknown>} */ (value)
  const sha = commitKey(v.sha)
  if (!sha) return null
  return { sha, ...(isTime(v.date) ? { date: v.date } : {}), ...(isPage(v.page) ? { page: v.page } : {}) }
}

/** @param {unknown} value @returns {value is string} */
function isTime(value) {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
}

/** A continuation URL. The client re-pins it to the API origin before use. @param {unknown} value @returns {value is string} */
function isPage(value) {
  return typeof value === 'string' && value !== '' && value.length <= 4096
}
