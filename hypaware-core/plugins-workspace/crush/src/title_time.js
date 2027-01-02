// @ts-check

import { AI_GATEWAY_MESSAGES_DATASET } from '../../../../src/core/backfill/scan_util.js'
import { isPlainObject, parseMaybeJson } from 'hypaware/core/util'
import { CRUSH_CLIENT_NAME } from './projector.js'

/**
 * The time of a session's title when Crush gives none. Since Crush v1.2.0 a
 * rename leaves `sessions.updated_at` alone, so the new title would carry the
 * time of the old one, and a reader that takes the newest could keep the old
 * name (#3265).
 *
 * @import { AiGatewayProjectedExchange, BackfillItem, JsonObject, QueryStorageService } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { CrushStoredTitle } from './types.js'
 */

const TITLE_PART = 'session_metadata'

/**
 * The stored title rows by `session_id`: every Crush session's, or one's. What
 * cannot be read is left out, because a title's time is not worth an import.
 *
 * @param {QueryStorageService} storage
 * @param {string} [sessionId]
 * @returns {Promise<Map<string, CrushStoredTitle>>}
 */
export async function readStoredTitles(storage, sessionId) {
  /** @type {Map<string, CrushStoredTitle>} */
  const titles = new Map()
  const columns = ['client_name', 'session_id', 'part_type', 'message_id', 'attributes']
  const parts = await storage.discoverCachePartitions({ datasets: [AI_GATEWAY_MESSAGES_DATASET] }).catch(() => [])
  for (const part of parts) {
    if (part.rowCount === 0 || (part.partition?.source ?? CRUSH_CLIENT_NAME) !== CRUSH_CLIENT_NAME) continue
    try {
      const rows = storage.readRowsWhere
        ? storage.readRowsWhere(part.path, columns, { part_type: [TITLE_PART], ...(sessionId ? { session_id: [sessionId] } : {}) })
        : storage.readRows(part.path, columns)
      for await (const row of rows) {
        if (row.client_name !== CRUSH_CLIENT_NAME || row.part_type !== TITLE_PART) continue
        const id = String(row.session_id)
        if (sessionId && id !== sessionId) continue
        const attributes = parseMaybeJson(row.attributes)
        const session = isPlainObject(attributes) ? attributes.session : undefined
        const at = isPlainObject(session) ? Date.parse(String(session.title_updated_at)) : NaN
        if (Number.isFinite(at) && at > (titles.get(id)?.at ?? -Infinity)) titles.set(id, { message_id: String(row.message_id), at })
      }
    } catch {
      // The commit that follows reports a partition it cannot use.
    }
  }
  return titles
}

/**
 * A projected session's title and its time, or undefined when it has none.
 *
 * @param {BackfillItem} item
 * @returns {CrushStoredTitle | undefined}
 */
export function projectedTitle(item) {
  const title = /** @type {AiGatewayProjectedExchange} */ (/** @type {unknown} */ (item.value)).messages.at(-1)
  const session = title?.attributes?.session
  if (!title?.message_id || !isPlainObject(session) || session.title_updated_at === undefined) return undefined
  return { message_id: title.message_id, at: Date.parse(String(session.title_updated_at)) }
}

/**
 * Give a projected session's title the time it was first seen, when the
 * session's own time did not move with it. A title that is stored already
 * keeps its time, so every import that meets one rename gives it one time.
 * Call it with the session's reconcile scope claimed.
 *
 * @ref LLP 0556#updates [implements]: a Crush rename that moves no time takes the time it was first seen
 * @param {QueryStorageService} storage
 * @param {BackfillItem} item
 * @param {CrushStoredTitle} [was] the title as last known; another name is decided on what is stored now
 * @returns {Promise<void>}
 */
export async function settleTitleTime(storage, item, was) {
  const exchange = /** @type {AiGatewayProjectedExchange} */ (/** @type {unknown} */ (item.value))
  const title = projectedTitle(item)
  if (!title || !exchange.session_id) return
  if (was?.message_id !== title.message_id) was = (await readStoredTitles(storage, exchange.session_id)).get(exchange.session_id)
  if (!was || was.at < title.at) return
  const at = was.message_id === title.message_id ? was.at : Math.max(Date.now(), was.at + 1)
  const session = /** @type {JsonObject} */ (exchange.messages.at(-1)?.attributes?.session)
  session.title_updated_at = new Date(at).toISOString()
}
