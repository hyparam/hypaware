// @ts-check

import { AI_GATEWAY_MESSAGES_DATASET } from '../../../../src/core/backfill/scan_util.js'

/**
 * @import { QueryStorageService } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../../../src/core/cache/types.js'
 */

/** The live lanes' `conversation_source`. An imported row carries its client name there instead. */
const LIVE_SOURCE = 'claude_code'
const COLUMNS = ['session_id', 'client_name', 'conversation_source', 'message_created_at']

/**
 * Answers, for one import run, when live recording of a session began: the
 * earliest stored row a live lane wrote for it, or `undefined` when none did.
 * An imported row never counts, so an import cannot vouch for itself.
 *
 * Costs one session-scoped read per session asked about, and one pass over the
 * pending rows per run, both only once a caller asks. Rejects when the stored
 * rows cannot be read, so the caller can tell "never recorded" from "unknown".
 *
 * @ref LLP 0657#evidence [implements]
 * @param {QueryStorageService} storage
 * @param {string} clientName
 * @returns {(sessionId: string) => Promise<number | undefined>}
 */
export function createLiveRecordingLookup(storage, clientName) {
  /** @type {Map<string, Promise<number | undefined>>} */
  const bySession = new Map()
  /** @type {Promise<Map<string, number>> | undefined} */
  let pending

  /** @param {Map<string, number>} starts @param {Record<string, unknown>} row */
  function note(starts, row) {
    if (row.conversation_source !== LIVE_SOURCE || row.client_name !== clientName) return
    if (typeof row.session_id !== 'string') return
    const at = createdAtMs(row.message_created_at)
    if (at === undefined) return
    const known = starts.get(row.session_id)
    if (known === undefined || at < known) starts.set(row.session_id, at)
  }

  /** Rows recorded but not yet committed. */
  async function readPending() {
    /** @type {Map<string, number>} */
    const starts = new Map()
    const spooled = /** @type {Partial<ExtendedQueryStorageService>} */ (storage)
    if (typeof spooled.readSpooledRows !== 'function') return starts
    for await (const row of spooled.readSpooledRows(AI_GATEWAY_MESSAGES_DATASET, COLUMNS)) note(starts, row)
    return starts
  }

  /** @param {string} sessionId */
  async function lookUp(sessionId) {
    if (typeof storage?.readRowsWhere !== 'function' || typeof storage.discoverCachePartitions !== 'function') return undefined
    // Pending first: a flush between the two reads then shows a row twice, not never.
    pending ??= readPending()
    const starts = new Map()
    const waiting = (await pending).get(sessionId)
    if (waiting !== undefined) starts.set(sessionId, waiting)
    for (const part of await storage.discoverCachePartitions({ datasets: [AI_GATEWAY_MESSAGES_DATASET] })) {
      if (part.rowCount === 0) continue
      const rows = storage.readRowsWhere(part.path, COLUMNS, {
        session_id: [sessionId], client_name: [clientName], conversation_source: [LIVE_SOURCE],
      })
      for await (const row of rows) note(starts, row)
    }
    return starts.get(sessionId)
  }

  return (sessionId) => {
    let answer = bySession.get(sessionId)
    if (!answer) {
      answer = lookUp(sessionId)
      bySession.set(sessionId, answer)
    }
    return answer
  }
}

/** @param {unknown} value */
function createdAtMs(value) {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN
  return Number.isFinite(ms) ? ms : undefined
}
