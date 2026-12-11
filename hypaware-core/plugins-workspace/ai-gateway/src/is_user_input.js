// @ts-check

import { isPlainObject, stringValue } from 'hypaware/core/util'

/**
 * The `is_user_input` column: whether a row is input given to the harness by
 * whoever drives it. One function of the stored row decides, so the flush
 * and the maintenance backfill cannot disagree about the same row.
 *
 * `true` and `false` are both things we know. A user-role part whose client
 * left no marker reads `null`, never a guess from its text.
 *
 * @ref LLP 0642#derivation [implements]: one function of the stored row, shared by flush and backfill
 */

/** Claude Code stamps `origin` and `promptSource` on the transcript line from this version. */
const CLAUDE_MARKER_VERSION = [2, 1, 241]

/** `promptSource` values that name the driver's own input, an SDK call included (LLP 0642#driver). */
const CLAUDE_DRIVER_SOURCES = new Set(['typed', 'queued', 'suggestion_accepted', 'sdk'])

/**
 * Whether `row` is the driver's input: `true`, `false`, or `null` when no
 * rule settles it. Parses `attributes` only for a user-role part the plain
 * columns leave open, which is a small share of any batch.
 *
 * @param {Record<string, unknown>} row
 * @returns {boolean | null}
 */
export function deriveIsUserInput(row) {
  // @ref LLP 0642#common [implements]: settled from plain columns, for every client
  if (row.role !== 'user') return false
  if (row.part_type === 'tool_result' || row.part_type === 'tool_call') return false
  if (row.is_sidechain === true || row.is_compact_summary === true) return false
  // An adapter that knows said so in its projector (LLP 0642#others).
  if (typeof row.is_user_input === 'boolean') return row.is_user_input
  // Codex's approval reviewer runs as its own thread, and Codex labels the
  // agent history it is handed `user.text` like any prompt. The thread's
  // source says who wrote it: the harness.
  // @ref LLP 0642#codex [implements]: a guardian review thread has no driver input
  if (row.user_type === 'guardian_review') return false

  const attrs = typeof row.attributes === 'string' ? safeParseJson(row.attributes) : row.attributes
  const claude = isPlainObject(attrs) && isPlainObject(attrs.claude) ? attrs.claude : undefined
  const marked = claude ? claudeMarker(claude) : undefined
  if (marked !== undefined) return marked
  const codex = isPlainObject(attrs) && isPlainObject(attrs.codex) ? attrs.codex : undefined
  if (codex) {
    const thread = codexThread(row.user_type)
    if (thread !== undefined) return thread
    if (Array.isArray(codex.content_item_kinds)) return codexKinds(codex.content_item_kinds)
  }
  if (claudeLineWithoutMarker(row, attrs)) return false
  return null
}

/**
 * Set `is_user_input` on every row, in place. Runs after the settle enrichers, so
 * a row a transcript line has just stamped is decided by that stamp.
 * Exported for the server, whose ingest does not run this dataset's settle
 * step.
 *
 * @param {Record<string, unknown>[]} rows
 * @returns {Record<string, unknown>[]}
 */
export function withIsUserInput(rows) {
  for (const row of rows) row.is_user_input = deriveIsUserInput(row)
  return rows
}

/**
 * @ref LLP 0642#claude [implements]: `origin` decides, `promptSource` only without it
 * @param {Record<string, unknown>} claude `attributes.claude`
 * @returns {boolean | null | undefined} undefined when the row carries neither marker
 */
function claudeMarker(claude) {
  const kind = isPlainObject(claude.origin) ? stringValue(claude.origin.kind) : undefined
  if (kind) return kind === 'human'
  const source = stringValue(claude.prompt_source)
  if (!source) return undefined
  if (CLAUDE_DRIVER_SOURCES.has(source)) return true
  return source === 'system' ? false : null
}

/**
 * A Claude row read from its transcript line, written by a client new enough
 * to mark a driver's turn, and not marked: a skill body, a local command and
 * its output, an interrupt, a reminder. The client had the chance to call it
 * a prompt and did not.
 *
 * An OTEL row is left out: its event carries no marker, and one whose
 * transcript line was found and one whose line never arrived look the same.
 * So is a row still waiting on its line (`identity_source`).
 *
 * @param {Record<string, unknown>} row
 * @param {unknown} attrs parsed `attributes`
 * @returns {boolean}
 */
function claudeLineWithoutMarker(row, attrs) {
  const client = stringValue(row.client_name)
  if (!client || !client.startsWith('claude')) return false
  if (!stringValue(row.provider_uuid)) return false
  if (!versionAtLeast(stringValue(row.client_version), CLAUDE_MARKER_VERSION)) return false
  const gateway = isPlainObject(attrs) && isPlainObject(attrs.gateway) ? attrs.gateway : undefined
  return !gateway || (gateway.source !== 'otel' && gateway.identity_source === undefined)
}

/**
 * Codex's thread type (`user_type`, from `thread_source`) says whether the
 * thread has a driver at all. A `user` thread does, and so does an
 * `agent_created_thread`: a handoff opens it and it is then driven like any
 * other, with Codex's own context labeled apart. Those two go on to read the
 * content kinds. Any other type, one Codex adds later included, has no driver
 * input: Codex labels the text it puts there `user.text` like a prompt. With
 * no type, or a ChatGPT handoff, who wrote the text is not known (issue #3172).
 *
 * @ref LLP 0642#codex [implements]: only a thread with a driver holds driver input
 * @param {unknown} userType
 * @returns {false | null | undefined} undefined for a driven thread, which the content kinds decide
 */
function codexThread(userType) {
  if (userType === 'user' || userType === 'agent_created_thread') return undefined
  if (typeof userType !== 'string' || userType === '' || userType === 'chatgpt_handoff') return null
  return false
}

/**
 * Codex labels each content block of a message: `user.*` is what the driver
 * submitted, `unknown` says nothing, anything else is harness context. A
 * message holding any `user.*` block is the driver's input, every part of it.
 *
 * A part cannot read the label at its own index. The projectors drop image
 * and empty blocks when they build parts but store the whole list, so the
 * two can be out of step, and an index would hand one block's label to
 * another. Read whole, the list cannot be misread: context that rides in the
 * same message as a prompt is marked with it, which is the side it arrived on.
 *
 * @ref LLP 0642#codex [implements]
 * @param {unknown[]} kinds
 * @returns {boolean | null}
 */
function codexKinds(kinds) {
  let known = kinds.length > 0
  for (const kind of kinds) {
    if (typeof kind !== 'string' || kind === 'unknown') known = false
    else if (kind.startsWith('user.')) return true
  }
  return known ? false : null
}

/**
 * @param {string | undefined} version dotted, as Claude Code reports it
 * @param {number[]} floor
 * @returns {boolean} false for a version that does not parse
 */
function versionAtLeast(version, floor) {
  if (!version) return false
  const parts = version.split('.')
  for (let i = 0; i < floor.length; i++) {
    const n = Number.parseInt(parts[i] ?? '', 10)
    if (!Number.isFinite(n)) return false
    if (n !== floor[i]) return n > floor[i]
  }
  return true
}

/** @param {string} value */
function safeParseJson(value) {
  try { return JSON.parse(value) } catch { return undefined }
}
