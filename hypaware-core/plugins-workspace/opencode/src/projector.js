// @ts-check

import { isPlainObject, stringValue } from 'hypaware/core/util'
import { captureSessionTitle } from '../../../../src/core/backfill/session_title.js'

/** @import { AiGatewayProjectedExchange, AiGatewayProjectedMessage, JsonObject, JsonValue } from '../../../../hypaware-plugin-kernel-types.js' */

/**
 * Project an SDK/export session snapshot without sorting either array.
 *
 * @param {unknown} raw
 * @param {{ entrypoint?: string, entrypointSource?: string, titleRevisions?: Map<string, { name: string, revision: string }> }} [opts]
 * @returns {AiGatewayProjectedExchange | undefined}
 * @ref LLP 0306#recovery-lane [implements]: SDK/export array order and exact
 *   session/message/part/tool ids are authoritative across both lanes
 */
export function projectOpenCodeSnapshot(raw, opts = {}) {
  if (!isPlainObject(raw)) return undefined
  const session = isPlainObject(raw.info) ? raw.info : isPlainObject(raw.session) ? raw.session : undefined
  const messages = Array.isArray(raw.messages) ? raw.messages : undefined
  const sessionId = stringValue(session?.id)
  if (!session || !messages || !sessionId) return undefined
  const cwd = openCodeSessionCwd(session)
  if (!cwd) return undefined

  // A session with a parent was started by the parent's agent, so its prompts are not the driver's.
  const child = Boolean(stringValue(session.parentID))
  /** @type {AiGatewayProjectedMessage[]} */
  const projected = []
  for (const rawMessage of messages) {
    if (!isPlainObject(rawMessage)) continue
    const info = isPlainObject(rawMessage.info) ? rawMessage.info : rawMessage
    const parts = Array.isArray(rawMessage.parts) ? rawMessage.parts : []
    const v2 = !isPlainObject(rawMessage.info) && typeof info.type === 'string'
    const message = projectMessage(info, parts, projected.length, v2)
    if (message?.role === 'user') {
      const input = child ? false : v2 ? true : typedText(parts)
      if (input !== undefined) message.is_user_input = input
    }
    if (message) projected.push(message)
  }
  if (projected.length === 0) return undefined

  const entrypoint = opts.entrypoint && opts.entrypoint.length > 0 ? opts.entrypoint : 'unknown'
  const created = epochIso(readTime(session.time, 'created'))
  const model = isPlainObject(session.model) ? stringValue(session.model.id) : undefined
  const provider = isPlainObject(session.model) ? stringValue(session.model.providerID) : undefined
  const exchange = {
    provider: provider ?? firstMessageProvider(projected) ?? 'unknown',
    session_id: sessionId,
    conversation_id: sessionId,
    conversation_started_at: created,
    conversation_source: 'opencode',
    client_name: 'opencode',
    client_version: stringValue(session.version),
    entrypoint,
    cwd,
    model,
    attributes: {
      opencode: {
        entrypoint_source: opts.entrypointSource ?? 'historical-export',
        project_id: stringValue(session.projectID) ?? null,
        workspace_id: stringValue(session.workspaceID) ?? (isPlainObject(session.location) ? stringValue(session.location.workspaceID) : undefined) ?? null,
        parent_session_id: stringValue(session.parentID) ?? null,
      },
    },
    messages: projected,
  }
  const updatedAt = epochIso(readTime(session.time, 'updated')) ?? created
  if (updatedAt && typeof session.title === 'string' && session.title.trim()) {
    const revision = openCodeTitleRevision(opts.titleRevisions, sessionId, session.title.trim(), updatedAt)
    captureSessionTitle(exchange, session.title, { updatedAt, revision })
  }
  return exchange
}

// Sessions whose title revision one process remembers. Past this, the oldest
// is forgotten and its next capture starts again at the bare name.
const MAX_TITLE_REVISIONS = 4096

/**
 * The title revision an OpenCode session's name is captured under (#3212).
 * OpenCode moves `time.updated` on every user message and model step, so it
 * is not a title revision: keyed on it, an unrenamed session writes a new
 * title row for every capture that sees a later time. The revision is the
 * name. A change of name seen by this process (a rename, or a rename back to
 * an earlier name) is stamped with its update time, so it gets its own row and
 * the newest name wins by update time; activity under an unchanged name reuses
 * the revision and the row deduplicates. Without a map, or in a process that
 * starts fresh, the revision is the bare name.
 * @ref LLP 0556#updates [implements]: for OpenCode a title revision is a change of name, not a new time.updated
 * @param {Map<string, { name: string, revision: string }> | undefined} revisions
 * @param {string} sessionId
 * @param {string} name
 * @param {string} updatedAt
 * @returns {string}
 */
export function openCodeTitleRevision(revisions, sessionId, name, updatedAt) {
  if (!revisions) return name
  const held = revisions.get(sessionId)
  if (held?.name === name) return held.revision
  const revision = held ? `${name}\0${updatedAt}` : name
  revisions.delete(sessionId)
  revisions.set(sessionId, { name, revision })
  if (revisions.size > MAX_TITLE_REVISIONS) revisions.delete(/** @type {string} */ (revisions.keys().next().value))
  return revision
}

/**
 * An OpenCode assistant message MUTATES under a stable id: its text streams in
 * and its tool parts settle after the id already exists. The shared
 * projected-exchange writer dedupes at MESSAGE grain (`state.seenMessages`), so
 * the first snapshot that projects an in-flight message freezes it: a later
 * snapshot of the same id writes nothing, and neither does the recovery lane,
 * whose seed reads the same committed message ids. Waiting for a terminal
 * assistant message is the message-grain form of the part-grain rule below, and
 * for the same reason: whatever lands first wins forever, so it must be the
 * complete one. A user message is terminal the moment it exists.
 *
 * @param {Record<string, unknown>} info @param {unknown[]} parts @param {number} index
 * @ref LLP 0306#recovery-lane [implements]: an unsettled turn is not persisted,
 *   because the append-only dedupe would keep its final state from landing
 */
function projectMessage(info, parts, index, v2 = false) {
  const role = stringValue(info.role) ?? stringValue(info.type)
  const id = stringValue(info.id)
  if (!role || !id) return undefined
  if (role === 'assistant' && (v2 ? readTime(info.time, 'completed') === undefined : !isSettledAssistantMessage(info))) return undefined
  if (v2 && (info.type === 'shell' || info.type === 'compaction') && info.status === 'running') return undefined
  /** @type {JsonObject[]} */
  const content = []
  const sourceParts = v2 ? (Array.isArray(info.content) ? info.content : [{ type: role, text: info.text ?? info.summary }]) : parts
  for (const [ordinal, rawPart] of sourceParts.entries()) {
    if (!isPlainObject(rawPart)) continue
    const block = v2 ? projectV2Part(rawPart, id, ordinal) : projectPart(rawPart)
    if (block) content.push(block)
  }
  if (content.length === 0) return undefined
  const parent = stringValue(info.parentID)
  const provider = stringValue(info.providerID) ?? (isPlainObject(info.model) ? stringValue(info.model.providerID) : undefined)
  const model = stringValue(info.modelID) ?? (isPlainObject(info.model) ? stringValue(info.model.id) ?? stringValue(info.model.modelID) : undefined)
  /** @type {AiGatewayProjectedMessage} */
  const message = {
    role,
    message_id: id,
    previous_message_id: parent ? [parent] : index === 0 ? [] : undefined,
    message_created_at: epochIso(readTime(info.time, 'created')),
    provider_uuid: id,
    parent_uuid: parent,
    provider,
    model,
    content,
    stop_reason: stringValue(info.finish),
    ...(stringValue(info.mode) ? { permission_mode: stringValue(info.mode) } : {}),
  }
  const usage = usageAttributes(info)
  // The abort/failure detail rides message `attributes`, not a message-grain
  // `raw_frame`: every projected block carries its own part frame and row
  // expansion prefers the block's, so a message-level frame never reaches a row
  // and the error would be silently discarded.
  const error = isPlainObject(info.error) ? jsonObject(info.error) : undefined
  if (usage || error) {
    message.attributes = {
      ...(usage ? { usage } : {}),
      ...(error ? { error } : {}),
    }
  }
  return message
}

/**
 * OpenCode 1 marks a text part the harness wrote into a user message
 * `synthetic`. OpenCode 2 gives such text its own message type, so its `user`
 * type needs no part check.
 *
 * @ref LLP 0642#others [implements]: the part's own `synthetic` flag decides, never its text
 * @param {unknown[]} parts
 * @returns {boolean | undefined} undefined for a message with no text part
 */
function typedText(parts) {
  let input
  for (const part of parts) {
    if (!isPlainObject(part) || part.type !== 'text') continue
    if (part.synthetic !== true) return true
    input = false
  }
  return input
}

/** @param {unknown} session */
export function openCodeSessionCwd(session) {
  if (!isPlainObject(session)) return undefined
  return stringValue(session.directory) ?? (isPlainObject(session.location) ? stringValue(session.location.directory) : undefined)
}

/**
 * V2 content has no part IDs. A completed message's authoritative ordinal
 * gives both lanes the same identity, while tool call IDs remain native.
 * @param {Record<string, unknown>} part @param {string} messageId @param {number} ordinal
 * @ref LLP 0576#interfaces: completed V2 content ordinals substitute for absent native part IDs
 */
function projectV2Part(part, messageId, ordinal) {
  const id = `${messageId}:${ordinal}`
  if (part.type === 'tool') {
    const state = isPlainObject(part.state) ? part.state : undefined
    if (state?.status !== 'completed' && state?.status !== 'error') return undefined
    return /** @type {JsonObject} */ ({
      type: 'tool_result', part_id: id,
      tool_use_id: stringValue(part.id) ?? id,
      name: stringValue(part.name) ?? 'unknown',
      input: jsonValue(state.input),
      content: Array.isArray(state.content)
        ? state.content.map(item => isPlainObject(item) ? stringValue(item.text) ?? jsonText(item) : jsonText(item)).join('\n')
        : jsonText(state.error) ?? '',
      is_error: state.status === 'error',
      raw_frame: jsonObject(part),
    })
  }
  if (typeof part.text === 'string') {
    return /** @type {JsonObject} */ (part.type === 'reasoning'
      ? { type: 'thinking', part_id: id, thinking: part.text, raw_frame: jsonObject(part) }
      : { type: 'text', part_id: id, text: part.text, raw_frame: jsonObject(part) })
  }
  return /** @type {JsonObject} */ ({ type: stringValue(part.type) ?? 'unknown', part_id: id, raw_frame: jsonObject(part) })
}

/**
 * The three ways OpenCode reports that an assistant turn will not change again:
 * `time.completed` on a normal finish, `finish` alongside it, and `error` for an
 * aborted or failed turn. Any one of them settles the message.
 *
 * @param {Record<string, unknown>} info
 */
function isSettledAssistantMessage(info) {
  if (readTime(info.time, 'completed') !== undefined) return true
  if (stringValue(info.finish)) return true
  return isPlainObject(info.error)
}

function projectPart(part) {
  const id = stringValue(part.id)
  const type = stringValue(part.type)
  if (!id || !type) return undefined
  if (type === 'tool') {
    const state = isPlainObject(part.state) ? part.state : undefined
    const status = stringValue(state?.status)
    // Append-only canonical part ids cannot safely store an intermediate state.
    // @ref LLP 0306#recovery-lane [implements]: wait for completed/error so a
    //   pending row never wins the part-id dedupe over its final result
    if (status !== 'completed' && status !== 'error') return undefined
    const output = status === 'error'
      ? stringValue(state?.error)
      : stringValue(state?.output) ?? jsonText(state?.result) ?? jsonText(state?.structured)
    return /** @type {JsonObject} */ ({
      type: 'tool_result',
      part_id: id,
      tool_use_id: stringValue(part.callID) ?? id,
      name: stringValue(part.tool) ?? 'unknown',
      input: jsonValue(state?.input),
      content: output ?? '',
      is_error: status === 'error',
      raw_frame: jsonObject(part),
    })
  }
  if (type === 'text') {
    // A `synthetic` text part is text OpenCode wrote into the message, such as an attached file's contents.
    return /** @type {JsonObject} */ ({ type: 'text', part_id: id, text: stringValue(part.text) ?? '', ...(part.synthetic === true ? { is_user_input: false } : {}), raw_frame: jsonObject(part) })
  }
  if (type === 'reasoning') {
    return /** @type {JsonObject} */ ({ type: 'thinking', part_id: id, thinking: stringValue(part.text) ?? '', raw_frame: jsonObject(part) })
  }
  if (type === 'file') return /** @type {JsonObject} */ ({ type: 'file', part_id: id, raw_frame: jsonObject(part) })
  return /** @type {JsonObject} */ ({ type, part_id: id, raw_frame: jsonObject(part) })
}

/** @param {Record<string, unknown>} info @returns {JsonObject | undefined} */
function usageAttributes(info) {
  const tokens = isPlainObject(info.tokens) ? info.tokens : undefined
  const cache = isPlainObject(tokens?.cache) ? tokens.cache : undefined
  /** @type {JsonObject} */
  const usage = {}
  copyNumber(usage, 'input_tokens', tokens?.input)
  copyNumber(usage, 'output_tokens', tokens?.output)
  copyNumber(usage, 'reasoning_tokens', tokens?.reasoning)
  copyNumber(usage, 'cache_read_tokens', cache?.read)
  copyNumber(usage, 'cache_write_tokens', cache?.write)
  copyNumber(usage, 'total_tokens', tokens?.total)
  copyNumber(usage, 'cost_usd', info.cost)
  return Object.keys(usage).length > 0 ? usage : undefined
}

/** @param {JsonObject} out @param {string} key @param {unknown} value */
function copyNumber(out, key, value) {
  if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
}

/** @param {unknown} value */
function epochIso(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return new Date(value).toISOString()
}

/** @param {unknown} value @param {string} key */
function readTime(value, key) {
  return isPlainObject(value) ? value[key] : undefined
}

/** @param {AiGatewayProjectedMessage[]} messages */
function firstMessageProvider(messages) {
  for (const message of messages) if (message.provider) return message.provider
  return undefined
}

/** @param {unknown} value */
function jsonText(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return undefined }
}

/** @param {unknown} value */
function jsonValue(value) {
  if (value === undefined) return null
  try {
    return /** @type {JsonValue} */ (
      JSON.parse(JSON.stringify(value))
    )
  } catch {
    return null
  }
}

/** @param {Record<string, unknown>} value @returns {JsonObject} */
function jsonObject(value) {
  const normalized = jsonValue(value)
  return isPlainObject(normalized) ? /** @type {JsonObject} */ (normalized) : {}
}
