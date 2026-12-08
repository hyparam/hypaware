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
  if (codex && Array.isArray(codex.content_item_kinds)) return codexKind(codex.content_item_kinds, row.part_index)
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
 * Codex labels each content block of a message; a part reads its own label.
 * `user.*` is what the driver submitted, `unknown` says nothing, anything
 * else is harness context. A list that does not reach the part answers only
 * when every label agrees.
 *
 * @ref LLP 0642#codex [implements]
 * @param {unknown[]} kinds
 * @param {unknown} partIndex
 * @returns {boolean | null}
 */
function codexKind(kinds, partIndex) {
  const index = typeof partIndex === 'bigint' ? Number(partIndex) : partIndex
  if (typeof index === 'number' && index >= 0 && index < kinds.length) return kindIsUserInput(kinds[index])
  /** @type {boolean | null} */
  let answer = null
  for (let i = 0; i < kinds.length; i++) {
    const next = kindIsUserInput(kinds[i])
    if (next === null || (i > 0 && next !== answer)) return null
    answer = next
  }
  return answer
}

/** @param {unknown} kind @returns {boolean | null} */
function kindIsUserInput(kind) {
  if (typeof kind !== 'string' || kind === 'unknown') return null
  return kind.startsWith('user.')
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
