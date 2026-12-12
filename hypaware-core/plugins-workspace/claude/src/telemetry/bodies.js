// @ts-check

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { isPlainObject, parseMaybeJson, stringValue } from 'hypaware/core/util'
import { anthropicConversationFields, anthropicMessageAttributes } from '../anthropic.js'
import { matchKey } from '../transcripts.js'

/**
 * @import { AiGatewayProjectedMessage, JsonObject } from '../../../../../hypaware-plugin-kernel-types.js'
 * @import { ClaudeTelemetryEvent, SpooledClaudeBody } from '../types.js'
 */

/**
 * The two event names that reference a spooled body file. Everything
 * about the file's location comes from the event's `body_ref`
 * attribute: Claude Code writes the absolute path of the file it just
 * dropped into the spool.
 */
export const BODY_EVENT_NAMES = Object.freeze(['api_request_body', 'api_response_body'])

/**
 * Content-block types a body file is consulted for. Text blocks are
 * deliberately absent: the `user_prompt` and `assistant_response`
 * events already delivered that content once, keyed by native uuid,
 * and re-projecting it from the body would store every text twice
 * under a second identity.
 *
 * @ref LLP 0252#bodies-for-gaps [implements]: a body is read for what events
 *   lack (untruncated tool args, thinking signatures, tool results, ordering)
 *   and for nothing else
 */
const GAP_BLOCK_TYPES = new Set([
  'tool_use',
  'server_tool_use',
  'thinking',
  'redacted_thinking',
  'tool_result',
  'web_search_tool_result',
])

/**
 * Unparseable body files this process is in the middle of removing. Two reads
 * of the same `body_ref` can be in flight at once (the handler is not
 * serialized, so an exporter retry overlaps the original it is retrying), and
 * the file's bytes are only one of them's to report. The filesystem cannot be
 * the arbiter: on macOS two concurrent `unlink` calls on one path both
 * succeed, so each would subtract the bytes and `spool_bytes` would fall by
 * 2x one deletion. Entries leave the set once the removal settles, so it
 * never outgrows the reads in flight.
 * @type {Set<string>}
 */
const removing = new Set()

/**
 * In-flight `readFile`s of a spool file, keyed by absolute path, shared by
 * every overlapping caller naming the same `body_ref`. Without this, two
 * overlapping reads each issue their own `readFile`, and the one that
 * resolves second can reach the filesystem only after the first has already
 * read, classified, and (for an unparseable body) deleted the file: that
 * `readFile` sees ENOENT for a file that was never legitimately missing, so
 * it counts as `missing` instead of `unparseable`, and `removing` (which
 * only arbitrates the *delete*) cannot catch it because by then the delete
 * has already settled. Sharing the read removes that second `readFile`
 * outright for every caller that overlaps the first: they all get the exact
 * same bytes or the exact same rejection, decided once, before `removing`
 * ever needs to arbitrate anything.
 *
 * An entry stays until every caller holding it has finished classifying, and
 * for an unparseable body that includes the owner's `unlink`, so a caller that
 * arrives while the delete is still in flight shares the bytes instead of
 * reading a file that is about to go (issue #2053). Each entry counts its
 * `users`; the last one out drops it, on every exit path, so the map never
 * outgrows the reads in flight. A caller that arrives after the last one has
 * left never overlapped the read, and reads for itself.
 * @type {Map<string, { read: Promise<Buffer>, users: number }>}
 */
const reading = new Map()

/**
 * Read the spooled body files a batch of events references.
 *
 * Only files inside the spool directory are touched: `body_ref` arrives
 * over the wire from whatever process found the loopback port, and this
 * listener both reads and DELETES what it names, so an uncontained ref
 * would turn the event stream into a read-and-delete primitive over the
 * whole filesystem. Refs outside the spool are refused, counted, and
 * left alone.
 *
 * A file that fails to parse is deleted immediately and counted: the
 * same session is recoverable from transcript backfill, and an
 * undeleted body is a raw prompt sitting on disk. Its size is reported
 * alongside the count, because a deletion the caller cannot size leaves
 * the published `spool_bytes` gauge high until the next sweep restates
 * it - reporting bytes for content that is already off the disk.
 * @ref LLP 0252#project-then-delete [implements]: an unprojectable body is
 *   deleted and counted, not retried forever
 *
 * @param {ClaudeTelemetryEvent[]} events
 * @param {{ spoolDir: string }} opts
 * @returns {Promise<{
 *   bodies: Map<string, SpooledClaudeBody>,
 *   consumedFiles: string[],
 *   consumedBytes: number,
 *   missing: number,
 *   unparseable: number,
 *   unparseableBytes: number,
 *   refused: string[],
 * }>}
 */
export async function loadSpooledBodies(events, opts) {
  /** @type {Map<string, SpooledClaudeBody>} */
  const bodies = new Map()
  /** @type {string[]} */
  const consumedFiles = []
  let consumedBytes = 0
  let missing = 0
  let unparseable = 0
  let unparseableBytes = 0
  /** @type {string[]} */
  const refused = []
  // Every in-spool ref this call has already classified. `bodies` cannot be the
  // dedup on its own: a ref that does not parse never lands there, so a batch
  // naming one twice reads it again after this call's own `unlink` took it off
  // the disk, and counts `missing` for the very ref the same result calls
  // `unparseable`. The shared `reading` entry does not cover it either: this
  // call leaves it once the first occurrence is classified, so it is gone by
  // the time a later occurrence in the same batch asks for it.
  /** @type {Set<string>} */
  const seen = new Set()

  const spoolRoot = path.resolve(opts.spoolDir)
  for (const event of events) {
    if (!BODY_EVENT_NAMES.includes(event.name)) continue
    const ref = stringValue(event.attributes.body_ref)
    if (!ref || seen.has(ref)) continue
    const file = path.resolve(ref)
    if (!file.startsWith(spoolRoot + path.sep)) {
      refused.push(ref)
      continue
    }
    seen.add(ref)
    // Claimed synchronously, before any `await`: whichever overlapping call
    // for this `file` runs first creates and stores the read; a second call
    // arriving before the last holder leaves finds the same entry in the map
    // and reuses it instead of racing its own `readFile` against the first
    // call's eventual `unlink`.
    let entry = reading.get(file)
    if (!entry) {
      entry = { read: fs.readFile(file), users: 0 }
      reading.set(file, entry)
    }
    entry.users += 1
    const pending = entry.read
    try {
      /** @type {Buffer} */
      let raw
      try {
        raw = await pending
      } catch {
        // Already projected, already evicted, or never written: the
        // content is recoverable from the transcript either way.
        // @ref LLP 0253#eviction-degrades [implements]: an evicted body is not an
        //   error; the failure mode is "captured later, with less detail"
        missing += 1
        continue
      }
      const body = parseMaybeJson(raw.toString('utf8'))
      if (!isPlainObject(body)) {
        unparseable += 1
        // An overlapping read already owns this removal (see `removing`): it
        // reports the bytes, or reports nothing if the file would not go.
        if (removing.has(file)) continue
        removing.add(file)
        try {
          // `unlink`, not `fs.rm(..., { force: true })`: a forced remove RESOLVES
          // for a path that is already gone, and the bytes below are only ours to
          // report if this call is the one that took the file off the disk.
          await fs.unlink(file)
          // Sized only once the file is gone: one that is still there (EPERM, a
          // read-only spool) is still spooled, so subtracting its bytes would
          // publish a spool smaller than the one the next sweep finds.
          // @ref LLP 0257#status-and-health [implements]: S16 - `spool_bytes` is
          //   the spool's current size, so a deletion only the reader can see has
          //   to be sized for the caller
          unparseableBytes += raw.length
        } catch {
          // Already gone, or not removable at all: either way this batch has no
          // byte movement to report, and the content is recoverable from
          // transcript backfill.
        } finally {
          removing.delete(file)
        }
        continue
      }
      bodies.set(ref, {
        kind: event.name === 'api_request_body' ? 'request' : 'response',
        file,
        body,
      })
      consumedFiles.push(file)
      consumedBytes += raw.length
    } finally {
      // Every exit leaves here, the owner's only after its `unlink` settled.
      entry.users -= 1
      if (entry.users === 0 && reading.get(file) === entry) reading.delete(file)
    }
  }

  return { bodies, consumedFiles, consumedBytes, missing, unparseable, unparseableBytes, refused }
}

/**
 * Delete body files after their content has been projected and written.
 *
 * Called only after the batch's dataset writes succeeded: a write
 * failure surfaces as an HTTP error the exporter retries, and the
 * retried batch re-reads the same files. Deletion is the normal end of
 * a body's life, which is what keeps the spool transient.
 *
 * The size is read before the unlink, and a ref that is already gone is not
 * counted: `fs.rm(..., { force: true })` succeeds on a missing path, so
 * counting its return alone reported every vanished ref as one more deletion
 * (`bodies_deleted`, and the drop path's `bodies_dropped`). The byte total
 * is what lets a caller that never read the files - the policy-drop arm, which
 * deletes unread - bring `spool_bytes` down by what actually left the disk
 * instead of leaving it high until the next sweep restates it.
 *
 * @ref LLP 0252#project-then-delete [implements]: a body file is deleted as
 *   soon as it has been projected
 * @param {string[]} files
 * @returns {Promise<{ deleted: number, bytesRemoved: number }>}
 */
export async function deleteSpooledBodies(files) {
  let deleted = 0
  let bytesRemoved = 0
  for (const file of files) {
    /** @type {number} */
    let size
    try {
      size = (await fs.stat(file)).size
    } catch {
      // Already evicted, already swept, or never written: nothing here to
      // remove, and nothing to subtract.
      continue
    }
    try {
      await fs.rm(file, { force: true })
    } catch {
      // An unremovable file is the sweep's problem, not a reason to fail the
      // batch that already recorded its content.
      continue
    }
    deleted += 1
    bytesRemoved += size
  }
  return { deleted, bytesRemoved }
}

/**
 * A short, non-reversible handle for a `body_ref` that has to be named in a
 * log line. A refused ref is out-of-spool by definition and arrived over the
 * wire, so logging it verbatim puts an unvalidated, possibly attacker-chosen
 * absolute path into a line an operator's own sink may ship off the machine,
 * while every other line on this path carries basenames and counts. The digest
 * still correlates repeats of one ref across lines and runs, which is what the
 * refusal signal is read for.
 *
 * @ref LLP 0257#observability [implements]: S23 - payload identity is carried
 *   by a hash, not by the raw value
 * @param {string} ref
 * @returns {string}
 */
export function bodyRefDigest(ref) {
  return crypto.createHash('sha256').update(ref).digest('hex').slice(0, 12)
}

/**
 * Delete the spooled bodies a set of events references WITHOUT reading
 * them: the deletion arm of a policy drop. When ingest drops a session
 * (a per-session ignore today; the usage-policy governors take the same
 * path), its body files must not sit in the spool until the cap evicts
 * them - the content of exactly the session the user asked us not to
 * keep. The events' `body_ref`s are resolved under the same
 * spool-containment rule as `loadSpooledBodies`, refs outside the spool
 * are refused and counted, and nothing is parsed or projected.
 *
 * @ref LLP 0253#delete-on-drop [implements]: a dropped session's bodies are
 *   deleted, never merely skipped
 * @ref LLP 0256#bodies-deleted [implements]: the session-ignore transport
 *   works AND the content goes
 * @param {ClaudeTelemetryEvent[]} events
 * @param {{ spoolDir: string }} opts
 * @returns {Promise<{ deleted: number, bytesRemoved: number, refused: string[] }>}
 */
export async function deleteSpooledBodiesForEvents(events, opts) {
  const spoolRoot = path.resolve(opts.spoolDir)
  /** @type {string[]} */
  const files = []
  /** @type {string[]} */
  const refused = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const event of events) {
    if (!BODY_EVENT_NAMES.includes(event.name)) continue
    const ref = stringValue(event.attributes.body_ref)
    if (!ref || seen.has(ref)) continue
    seen.add(ref)
    const file = path.resolve(ref)
    if (!file.startsWith(spoolRoot + path.sep)) {
      refused.push(ref)
      continue
    }
    files.push(file)
  }
  const removed = await deleteSpooledBodies(files)
  return { deleted: removed.deleted, bytesRemoved: removed.bytesRemoved, refused }
}

/**
 * The exchange-level fields a request body supplies: the system prompt,
 * the tool declarations, and the model. These are columns stamped on
 * every row of the projection, which events never carry.
 *
 * @param {SpooledClaudeBody} spooled
 * @returns {{ system_text?: string, tools?: unknown, model?: string }}
 */
export function requestBodyFacts(spooled) {
  if (spooled.kind !== 'request') return {}
  const fields = anthropicConversationFields(spooled.body, undefined)
  /** @type {{ system_text?: string, tools?: unknown, model?: string }} */
  const facts = {}
  if (fields.system_text) facts.system_text = fields.system_text
  if (fields.tools !== undefined) facts.tools = fields.tools
  if (fields.model) facts.model = fields.model
  return facts
}

/**
 * Project one spooled body into the messages events cannot supply.
 *
 * A request body contributes its message history's gap blocks in
 * canonical order (tool results above all: they never appear on the
 * wire as events with content). A response body contributes the
 * assistant's tool_use and thinking blocks: full untruncated `input`
 * where the event's `tool_input` clips at 512 characters, and the
 * thinking signature the events do not carry at all.
 *
 * Each block becomes its own projected message, mirroring the proxy
 * path's per-block decomposition, so the gateway's fallback content hash
 * gives the same block the same identity every time this lane sees it and
 * the repeated history of the next turn's request dedupes away. That hash
 * is not the transcript's uuid, though, so the caller stamps the LLP 0027
 * match-key on these messages and settlement collapses them onto the row
 * the transcript sweep writes (LLP 0389 #match-key-on-bodies).
 *
 * A response's usage rides its LAST row, along with the body's
 * `stop_reason`, so the last gap block carries both whenever the response
 * ends in a gap block (the tool_use of a `[text, tool_use]` turn, say) and
 * leaves them to the `assistant_response` event when the response ends in
 * text.
 *
 * @param {SpooledClaudeBody} spooled
 * @param {{
 *   event: ClaudeTelemetryEvent,
 *   usageByRequestId: Map<string, Record<string, unknown>>,
 * }} ctx
 * @returns {AiGatewayProjectedMessage[]}
 */
export function spooledBodyGapMessages(spooled, ctx) {
  return spooled.kind === 'request'
    ? requestGapMessages(spooled, ctx.event)
    : responseGapMessages(spooled, ctx)
}

/**
 * The match-keys of assistant text a response body carries only as a tool
 * call's input, never as a text block of its own.
 *
 * Claude Code 2.1.332 emits an `assistant_response` event for text Claude
 * sends through a tool (SendUserMessage, Cowork's message tool), and the API
 * response holds that text only as the tool_use block's `input` (issue
 * #3198). Such an event describes no text block, so it is not a reply: the
 * tool call row already stores the text. A string that also appears as one of
 * the body's text blocks is left out, so a real reply that repeats a tool's
 * input is still a reply. Only top-level string inputs are read: the tool is
 * not named, so no list of tool names has to keep up with the client.
 *
 * @ref LLP 0645#body-classifies-the-event [implements]: the one read of a
 *   body beyond LLP 0252's gaps
 * @param {SpooledClaudeBody} spooled
 * @returns {Set<string>}
 */
export function toolRelayedTextKeys(spooled) {
  /** @type {Set<string>} */
  const keys = new Set()
  if (spooled.kind !== 'response') return keys
  const content = Array.isArray(spooled.body.content) ? spooled.body.content : []
  for (const block of content) {
    if (!isPlainObject(block) || block.type !== 'tool_use' || !isPlainObject(block.input)) continue
    for (const value of Object.values(block.input)) {
      if (typeof value === 'string' && value.length > 0) keys.add(matchKey('assistant', value))
    }
  }
  if (keys.size === 0) return keys
  for (const block of content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      keys.delete(matchKey('assistant', block.text))
    }
  }
  return keys
}

/**
 * @param {SpooledClaudeBody} spooled
 * @param {ClaudeTelemetryEvent} event
 * @returns {AiGatewayProjectedMessage[]}
 */
function requestGapMessages(spooled, event) {
  const messages = Array.isArray(spooled.body.messages) ? spooled.body.messages : []
  const frame = bodyFrame(spooled, event)
  /** @type {AiGatewayProjectedMessage[]} */
  const out = []
  for (const message of messages) {
    if (!isPlainObject(message)) continue
    const role = stringValue(message.role)
    if (!role) continue
    for (const block of gapBlocks(message.content)) {
      out.push(gapMessage({ role, block, event, frame }))
    }
  }
  return out
}

/**
 * @param {SpooledClaudeBody} spooled
 * @param {{ event: ClaudeTelemetryEvent, usageByRequestId: Map<string, Record<string, unknown>> }} ctx
 * @returns {AiGatewayProjectedMessage[]}
 */
function responseGapMessages(spooled, ctx) {
  const { event } = ctx
  const body = spooled.body
  if (stringValue(body.role) !== 'assistant') return []
  const content = Array.isArray(body.content) ? body.content : []
  const kept = gapBlocks(content)
  if (kept.length === 0) return []

  const frame = bodyFrame(spooled, event)
  const requestId = stringValue(event.attributes.request_id)
  const model = stringValue(body.model)
  // @ref LLP 0390#carrier-is-the-last-block [implements]: the carrier is the
  // response's LAST row, so these blocks own it exactly when the body ends in
  // one. The transcript sweep picks that same block, so a `[text, tool_use]`
  // turn both lanes captured still totals its tokens once (issue #1470).
  const endsInGap = kept[kept.length - 1] === content[content.length - 1]
  const hasText = content.some((block) => isPlainObject(block) && block.type === 'text')

  /** @type {AiGatewayProjectedMessage[]} */
  const out = []
  for (let i = 0; i < kept.length; i++) {
    const message = gapMessage({ role: 'assistant', block: kept[i], event, frame })
    if (requestId) message.request_id = requestId
    if (model) message.model = model
    if (i === kept.length - 1 && endsInGap) {
      const stopReason = stringValue(body.stop_reason)
      if (stopReason) message.stop_reason = stopReason
      // @ref LLP 0390#claim-order-arbitrates [implements]: the pending
      // `api_request` record is the one arbiter between this row and the
      // `assistant_response` a text-bearing turn also produces, so the turn
      // counts once whichever order the exporter flushed them in. The body's
      // own `usage` is a fallback only for a response with no text, which has
      // no `assistant_response` that could have claimed the record.
      const usage = (requestId ? claimUsage(ctx.usageByRequestId, requestId) : undefined)
        ?? (hasText ? undefined : anthropicMessageAttributes(body))
      if (usage) message.attributes = /** @type {any} */ (usage)
    }
    out.push(message)
  }
  return out
}

/**
 * @param {{
 *   role: string,
 *   block: Record<string, unknown>,
 *   event: ClaudeTelemetryEvent,
 *   frame: JsonObject,
 * }} args
 * @returns {AiGatewayProjectedMessage}
 */
function gapMessage({ role, block, event, frame }) {
  /** @type {AiGatewayProjectedMessage} */
  const message = { role, content: /** @type {any} */ ([block]), raw_frame: frame }
  if (event.timestamp) message.message_created_at = event.timestamp
  const promptId = stringValue(event.attributes['prompt.id'])
  if (promptId) message.prompt_id = promptId
  return message
}

/**
 * @param {unknown} content
 * @returns {Array<Record<string, unknown>>}
 */
function gapBlocks(content) {
  if (!Array.isArray(content)) return []
  return content.filter(
    (block) => isPlainObject(block) &&
      typeof block.type === 'string' &&
      GAP_BLOCK_TYPES.has(block.type)
  )
}

/**
 * The minimized frame a body-derived row carries: enough to trace the
 * row back to the body file and API exchange it came from, never any
 * content. Same policy as the proxy path's minimized transcript frame.
 *
 * @param {SpooledClaudeBody} spooled
 * @param {ClaudeTelemetryEvent} event
 * @returns {JsonObject}
 */
function bodyFrame(spooled, event) {
  /** @type {JsonObject} */
  const frame = {
    type: spooled.kind === 'request' ? 'api_request_body' : 'api_response_body',
    body_file: path.basename(spooled.file),
  }
  const responseId = spooled.kind === 'response' ? stringValue(spooled.body.id) : undefined
  if (responseId) frame.message_id = responseId
  const requestId = stringValue(event.attributes.request_id)
  if (requestId) frame.request_id = requestId
  if (event.timestamp) frame.timestamp = event.timestamp
  return frame
}

/**
 * @param {Map<string, Record<string, unknown>>} index
 * @param {string} requestId
 * @returns {Record<string, unknown> | undefined}
 */
function claimUsage(index, requestId) {
  const usage = index.get(requestId)
  if (usage) index.delete(requestId)
  return usage
}
