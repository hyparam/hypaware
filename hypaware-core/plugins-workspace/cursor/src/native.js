// @ts-check
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { opendir, readFile, stat, realpath } from 'node:fs/promises'
import { isPlainObject } from '../../../../src/core/util/json_util.js'

/** @import { DatabaseSync } from 'node:sqlite' */
/** @import { AiGatewayProjectedExchange } from '../../../../hypaware-plugin-kernel-types.js' */
/** @import { CursorSession, CursorSnapshot, CursorReadOptions, CursorMessage } from '../../../../hypaware-core/plugins-workspace/cursor/src/types.js' */

const MAX_RECORD = 1024 * 1024
const MAX_BYTES = 32 * MAX_RECORD
const MAX_BLOBS = 4096
const MAX_SESSIONS = 1000
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const HEX = /^[a-f0-9]{64}$/
const require = createRequire(import.meta.url)

/** Fixed error codes only: database errors can contain private paths or data. */
export class CursorReadError extends Error {
  /** @param {string} code @param {{ cwd?: unknown, updatedAt?: unknown }} [chat] What a refused record still says. */
  constructor(code, chat) { super(code); this.chat = chat }
}

/** @param {CursorReadOptions} [opts] */
export function cursorStorePaths(opts = {}) {
  const env = opts.env ?? process.env
  const home = opts.homeDir ?? env.HOME ?? os.homedir()
  const platform = opts.platform ?? process.platform
  const app = platform === 'darwin' ? path.join(home, 'Library/Application Support/Cursor')
    : platform === 'win32' ? path.join(env.APPDATA ?? path.join(home, 'AppData/Roaming'), 'Cursor')
      : path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Cursor')
  const cli = env.CURSOR_CONFIG_DIR ?? (env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, 'cursor') : path.join(home, '.cursor'))
  return { editorDb: opts.editorDb ?? path.join(app, 'User/globalStorage/state.vscdb'), cliRoot: opts.cliRoot ?? path.join(cli, 'chats') }
}

/** @param {string} filename @returns {DatabaseSync} */
function openDb(filename) {
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(filename, { readOnly: true })
    // A live WAL must be visible. Never use SQLite immutable mode here.
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=50; BEGIN')
    return db
  } catch {
    try { db?.close() } catch {}
    throw new CursorReadError('native_database_unavailable')
  }
}

/** @param {DatabaseSync} db */
function closeDb(db) { try { db.exec('ROLLBACK') } finally { db.close() } }

/** @param {string} filename */
async function exists(filename) {
  try { return (await stat(filename)).isFile() } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return false
    throw new CursorReadError('native_database_unavailable')
  }
}

/** Metadata enumeration is bounded; reaching the bound is an observable failure.
 * @param {CursorReadOptions} [opts]
 * @param {{ sinceMs?: number, untilMs?: number }} [window]
 * @returns {Promise<CursorSession[]>}
 */
export async function listCursorSessions(opts = {}, window = {}) {
  const { editorDb, cliRoot } = cursorStorePaths(opts)
  /** @type {CursorSession[]} */
  const sessions = []
  // A recently updated session can contain older messages before `until`.
  // Apply that upper bound to messages, not to the session's last update.
  const within = (time) => Number.isFinite(time) && (window.sinceMs === undefined || time >= window.sinceMs)
  /** @param {unknown} err @param {string} [id] The refused chat; without one the whole store failed. @param {unknown} [touched] */
  const report = (err, id, touched) => {
    const error = safeError(err)
    if (!opts.onError) throw error
    opts.onError(error, id ? { id, cwd: error.chat?.cwd, updatedAt: Number(error.chat?.updatedAt) || Number(touched) } : undefined)
  }
  try {
    if (await exists(editorDb)) {
      const db = openDb(editorDb)
      try {
        // Order through Cursor's recency index; never scan blob contents.
        const heads = db.prepare('SELECT composerId, recency FROM composerHeaders ORDER BY recency DESC, composerId DESC LIMIT ?').all(MAX_SESSIONS + 1)
        if (heads.length > MAX_SESSIONS) report(new CursorReadError('native_session_limit'))
        for (const head of heads.slice(0, MAX_SESSIONS)) {
          try {
            if (typeof head.composerId !== 'string' || !UUID.test(head.composerId)) continue
            const item = editorMetadata(db, head.composerId, editorDb)
            if (item && within(item.updatedAt)) sessions.push(item)
          } catch (err) { report(err, String(head.composerId), head.recency) }
        }
      } finally { closeDb(db) }
    }
  } catch (err) { report(err) }
  let visited = 0
  try {
    for await (const workspace of directories(cliRoot)) {
      if (++visited > MAX_SESSIONS) throw new CursorReadError('native_session_limit')
      for await (const directory of directories(workspace)) {
        if (++visited > MAX_SESSIONS) throw new CursorReadError('native_session_limit')
        const id = path.basename(directory)
        if (!UUID.test(id)) continue
        try {
          const item = await cliMetadata(directory, id)
          if (item && within(item.updatedAt)) sessions.push(item)
        } catch (err) { report(err, id, await stat(path.join(directory, 'store.db')).then((file) => file.mtimeMs, () => undefined)) }
      }
    }
  } catch (err) { report(err) }
  return sessions
}

/** Find one hook-owned session without reading other conversations.
 * @param {string} id @param {string} cwd @param {CursorReadOptions} [opts]
 * @returns {Promise<CursorSession | undefined>}
 */
export async function findCursorSession(id, cwd, opts = {}) {
  if (!UUID.test(id) || !path.isAbsolute(cwd)) return undefined
  const paths = cursorStorePaths(opts)
  // Cursor hashes the launch spelling; check its canonical spelling too.
  let canonical = cwd
  try { canonical = await realpath(cwd) } catch {}
  for (const spelling of new Set([cwd, canonical])) {
    const dir = path.join(paths.cliRoot, createHash('md5').update(spelling).digest('hex'), id)
    const item = await cliMetadata(dir, id)
    if (item) return item
  }
  if (!await exists(paths.editorDb)) return undefined
  const db = openDb(paths.editorDb)
  try { return editorMetadata(db, id, paths.editorDb) }
  catch (err) { throw safeError(err) } finally { closeDb(db) }
}

/** @param {string} root */
async function* directories(root) {
  let dir
  try { dir = await opendir(root) } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return
    throw new CursorReadError('native_directory_unavailable')
  }
  for await (const entry of dir) if (entry.isDirectory()) yield path.join(root, entry.name)
}

/** @param {string} dir @param {string} id @returns {Promise<CursorSession | undefined>} */
async function cliMetadata(dir, id) {
  const dbPath = path.join(dir, 'store.db')
  if (!await exists(dbPath)) return undefined
  let meta
  try {
    const filename = path.join(dir, 'meta.json')
    if ((await stat(filename)).size > 16384) throw new CursorReadError('native_metadata_limit')
    meta = JSON.parse(await readFile(filename, 'utf8'))
    if (meta.schemaVersion !== 1) throw new CursorReadError('native_cli_schema')
    if (meta.cwd === undefined || meta.cwd === null) throw new CursorReadError('native_workspace_missing')
    if (typeof meta.cwd !== 'string' || !path.isAbsolute(meta.cwd)) throw new CursorReadError('native_metadata_shape')
    const updatedAt = meta.updatedAtMs ?? meta.createdAtMs
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) throw new CursorReadError('native_metadata_shape')
    return { id, cwd: meta.cwd, dbPath, frontend: 'cli', updatedAt }
  } catch (err) { throw new CursorReadError(safeError(err).message, { cwd: meta?.cwd, updatedAt: meta?.updatedAtMs ?? meta?.createdAtMs }) }
}

/** @param {DatabaseSync} db @param {string} id @param {string} dbPath @returns {CursorSession | undefined} */
function editorMetadata(db, id, dbPath) {
  const row = db.prepare(`SELECT json_extract(value,'$._v') AS version,
    json_extract(value,'$.workspaceIdentifier.uri.path') AS cwd,
    json_type(value,'$.workspaceIdentifier.configPath.path')='text'
      AND json_extract(value,'$.workspaceIdentifier.configPath.path')<>'' AS workspace_file,
    json_extract(value,'$.workspaceIdentifier.id')='empty-window' AS no_folder,
    json_extract(value,'$.conversationCheckpointLastUpdatedAt') AS checkpoint,
    json_extract(value,'$.lastUpdatedAt') AS updated,
    json_extract(value,'$.createdAt') AS created
    FROM cursorDiskKV WHERE key=? AND length(value)<=?`).get('composerData:' + id, MAX_RECORD)
  if (!row) {
    if (db.prepare('SELECT 1 FROM cursorDiskKV WHERE key=?').get('composerData:' + id)) throw new CursorReadError('native_metadata_limit')
    return undefined
  }
  const updatedAt = Number(row.checkpoint ?? row.updated ?? row.created)
  const chat = { cwd: row.cwd, updatedAt }
  // Each cause has its own code, so the log tells a new format from a session
  // that was opened from a workspace file or with no folder open.
  if (row.version !== 18) throw new CursorReadError('native_editor_format', chat)
  if (row.cwd === null) {
    if (row.no_folder && !row.workspace_file) throw new CursorReadError('native_no_folder_open', chat)
    // Nothing was said in it yet, so the missing folder is no loss.
    const empty = db.prepare("SELECT 1 FROM cursorDiskKV WHERE key=? AND json_extract(value,'$.conversationState')='~'").get('composerData:' + id)
    throw new CursorReadError(empty ? 'native_no_turns' : row.workspace_file ? 'native_workspace_file' : 'native_workspace_missing', chat)
  }
  if (typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) throw new CursorReadError('native_metadata_shape', chat)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) throw new CursorReadError('native_metadata_shape', chat)
  return { id, cwd: row.cwd, dbPath, frontend: 'editor', updatedAt }
}

/** @param {unknown} err */
export function safeError(err) { return err instanceof CursorReadError ? err : new CursorReadError('native_read_failed') }

/** Narrow protobuf wire reader. Only chosen field bytes are decoded by callers.
 * @param {Uint8Array} input
 * @param {number} [signedField] A verified int32 field; other varints stay unsigned.
 * @returns {Map<number, Array<Buffer | number>>}
 * @ref LLP 0399#native-format: bounded descriptor-specific traversal; no thought decoding
 */
export function cursorFields(input, signedField) {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (data.length > MAX_RECORD) throw new CursorReadError('native_record_limit')
  let offset = 0
  const fields = new Map()
  const integer = (signed = false) => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= data.length) throw new CursorReadError('native_truncated')
      const byte = data[offset++]
      value |= BigInt(byte & 127) << shift
      if (byte < 128) {
        if (signed) {
          const int32 = BigInt.asIntN(32, value)
          // Protobuf int32 negatives may arrive sign-extended to ten bytes.
          if (value !== BigInt.asUintN(64, int32) && value !== BigInt.asUintN(32, int32)) throw new CursorReadError('native_integer_limit')
          return Number(int32)
        }
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new CursorReadError('native_integer_limit')
        return Number(value)
      }
    }
    throw new CursorReadError('native_varint_limit')
  }
  let count = 0
  while (offset < data.length) {
    if (++count > 16384) throw new CursorReadError('native_field_limit')
    const tag = integer()
    const number = Math.floor(tag / 8)
    const kind = tag % 8
    if (!number) throw new CursorReadError('native_wire_shape')
    let value
    if (kind === 0) value = integer(number === signedField)
    else {
      const size = kind === 2 ? integer() : kind === 1 ? 8 : kind === 5 ? 4 : -1
      if (size < 0 || size > data.length - offset) throw new CursorReadError('native_wire_shape')
      value = data.subarray(offset, offset + size)
      offset += size
    }
    const list = fields.get(number) ?? []
    list.push(value)
    fields.set(number, list)
  }
  return fields
}

/** @param {Map<number, Array<Buffer | number>>} fields @param {number} key */
function bytes(fields, key) {
  const value = fields.get(key)?.[0]
  if (value === undefined) return Buffer.alloc(0)
  if (!Buffer.isBuffer(value)) throw new CursorReadError('native_wire_shape')
  return value
}
/** @param {Map<number, Array<Buffer | number>>} fields @param {number} key */
function string(fields, key) { return bytes(fields, key).toString('utf8') }
/** @param {Map<number, Array<Buffer | number>>} fields @param {number} key */
function time(fields, key) {
  const value = fields.get(key)?.[0]
  return typeof value === 'number' && value > 0 && value < 8640000000000000 ? new Date(value).toISOString() : undefined
}

// Cursor 3.19.19 agent.v1 result unions. Approval is not completion (MCP 7).
const TOOL_ERRORS = new Map([
  [1, [2, 3, 4, 5, 7]], [3, [2, 3, 4, 5, 6, 7]], [4, [2]], [5, [2]],
  [8, [2, 3, 4, 5, 6]], [12, [2, 3, 4, 6, 7]], [13, [2, 3, 4]],
  [14, [2]], [15, [2, 3, 4, 5, 6]], [18, [2, 3]], [19, [2]], [24, [2]], [44, [2]],
])

/**
 * Cursor 3.19.19's ShellResult has a result union plus independent fields
 * 101-104 (sandbox policy, background flag, terminals folder and pid).
 * Counting those fields as union alternatives loses otherwise explicit errors.
 * Unknown fields still refuse a classification, and background success is not
 * evidence of a completed process. Never classify arbitrary output text.
 * @param {number} variant
 * @param {Map<number, Array<Buffer | number>>} outcome
 * @returns {boolean | null}
 * @ref LLP 0399#file-content: classify only verified native outcomes
 */
function toolError(variant, outcome) {
  const terminal = [...outcome.keys()].filter((key) => variant !== 1 || ![101, 102, 103, 104].includes(key))
  if (!TOOL_ERRORS.has(variant) || terminal.length !== 1 || outcome.get(terminal[0])?.length !== 1) return null
  const result = terminal[0]
  if (TOOL_ERRORS.get(variant)?.includes(result)) return true
  if (result !== 1) return null
  if (variant === 15) {
    const flag = cursorFields(bytes(outcome, 1)).get(2)
    if (!flag) return false
    return flag.length === 1 && (flag[0] === 0 || flag[0] === 1) ? flag[0] === 1 : null
  }
  if (variant !== 1) return false
  if (result !== 1 || outcome.get(102)?.[0] === 1) return null
  const success = cursorFields(bytes(outcome, 1), 3)
  const exitCode = success.get(3)?.[0] ?? 0
  if (typeof exitCode !== 'number') return null
  return exitCode !== 0 || string(success, 4) !== ''
}

/** @param {CursorSession} session @param {string} [previousRoot] @returns {CursorSnapshot} */
export function readCursorSession(session, previousRoot) {
  const db = openDb(session.dbPath)
  let total = 0
  let reads = 0
  try {
    const editor = session.frontend === 'editor'
    const blobQuery = db.prepare(editor ? 'SELECT value AS data FROM cursorDiskKV WHERE key=? AND length(value)<=?' : 'SELECT data FROM blobs WHERE id=? AND length(data)<=?')
    const blob = (pointer) => {
      const hex = Buffer.isBuffer(pointer) ? pointer.toString('hex') : pointer
      if (typeof hex !== 'string' || !HEX.test(hex)) throw new CursorReadError('native_pointer_shape')
      if (++reads > MAX_BLOBS) throw new CursorReadError('native_graph_limit')
      const row = blobQuery.get(editor ? 'agentKv:blob:' + hex : hex, MAX_RECORD)
      if (!row) throw new CursorReadError('native_blob_missing_or_large')
      const data = typeof row.data === 'string' ? Buffer.from(row.data, 'hex') : Buffer.from(/** @type {Uint8Array} */ (row.data))
      total += data.length
      if (total > MAX_BYTES) throw new CursorReadError('native_graph_limit')
      if (createHash('sha256').update(data).digest('hex') !== hex) throw new CursorReadError('native_blob_hash')
      return data
    }
    let rootData
    if (editor) {
      const metadata = editorMetadata(db, session.id, session.dbPath)
      if (metadata?.cwd !== session.cwd) throw new CursorReadError('native_workspace_changed')
      const row = db.prepare("SELECT json_extract(value,'$.status') AS status, json_extract(value,'$.conversationState') AS state FROM cursorDiskKV WHERE key=? AND length(value)<=?").get('composerData:' + session.id, MAX_RECORD)
      if (typeof row?.state !== 'string' || !row.state.startsWith('~')) throw new CursorReadError('native_state_shape')
      if (row.state === '~') throw new CursorReadError('native_no_turns')
      if (row.status !== 'completed') throw new CursorReadError('native_in_progress')
      rootData = Buffer.from(row.state.slice(1), 'base64')
    } else {
      if (db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw new CursorReadError('native_database_version')
      // Decode only the metadata root pointer and session identity, not keys.
      const row = db.prepare("SELECT value FROM meta WHERE key='0' AND length(value)<=?").get(MAX_RECORD)
      if (typeof row?.value !== 'string') throw new CursorReadError('native_metadata_shape')
      const meta = JSON.parse(Buffer.from(row.value, 'hex').toString('utf8'))
      if (meta.agentId !== session.id) throw new CursorReadError('native_session_mismatch')
      rootData = blob(meta.latestRootBlobId)
    }
    const fingerprint = createHash('sha256').update(rootData).digest('hex')
    if (fingerprint === previousRoot) return { root: fingerprint, exchanges: [], unchanged: true }
    /** @type {AiGatewayProjectedExchange[]} */
    const exchanges = []
    let agents = 0
    /**
     * @param {Map<number, Array<Buffer | number>>} root
     * @param {string[]} ancestry
     * @param {string} [parentThreadId]
     * @param {string} [spawnedBy]
     * @ref LLP 0399#subagents: child traversal shares the root's read/byte budget.
     */
    const visit = (root, ancestry, parentThreadId, spawnedBy) => {
      if (ancestry.length > 16 || ++agents > 65) throw new CursorReadError('native_subagent_limit')
      const threadId = ancestry.length ? 'cursor:' + JSON.stringify([session.id, 'subagent', ...ancestry]) : session.id
      if (root.has(4)) throw new CursorReadError('native_in_progress')
      if (!ancestry.length && !root.has(8)) throw new CursorReadError('native_no_turns')
      // JSON results complement typed steps; never deserialize the system/user
      // context or reasoning variants into projected messages.
      const toolResults = new Map()
      const toolInputs = new Map()
      const assistantTexts = new Map()
      const refs = [...(root.get(1) ?? [])]
      for (const archive of [...(root.get(11) ?? []), ...(root.get(13) ?? [])]) {
        const fields = cursorFields(blob(archive))
        refs.push(...(fields.get(1) ?? []))
      }
      if (refs.length > MAX_BLOBS) throw new CursorReadError('native_graph_limit')
      const seenRefs = new Set()
      for (const pointer of refs) {
        const key = Buffer.isBuffer(pointer) ? pointer.toString('hex') : pointer
        if (seenRefs.has(key)) continue
        seenRefs.add(key)
        const data = blob(pointer)
        const message = JSON.parse(data.toString('utf8'))
        if (!Array.isArray(message.content)) continue
        if (message.role === 'assistant') {
          for (const block of message.content) {
            if (block?.type === 'text' && typeof block.text === 'string') assistantTexts.set(block.text, (assistantTexts.get(block.text) ?? 0) + 1)
          }
          for (const block of message.content) {
            if (block?.type === 'tool-call' && typeof block.toolCallId === 'string' && isPlainObject(block.args)) toolInputs.set(block.toolCallId, block.args)
          }
        }
        if (message.role !== 'tool') continue
        for (const block of message.content) {
          if (block?.type !== 'tool-result' || typeof block.toolCallId !== 'string' || typeof block.toolName !== 'string') continue
          if (toolResults.has(block.toolCallId)) throw new CursorReadError('native_tool_id_collision')
          if (block.result === undefined) throw new CursorReadError('native_tool_result_missing')
          toolResults.set(block.toolCallId, { name: block.toolName, result: block.result })
        }
      }
      for (const pointer of root.get(8) ?? []) {
        const turn = cursorFields(blob(pointer))
        if (!turn.has(1)) throw new CursorReadError('native_turn_shape')
        const agent = cursorFields(bytes(turn, 1))
        const user = cursorFields(blob(bytes(agent, 1)))
        const userId = string(user, 2)
        const generation = string(agent, 3)
        const routedModel = string(agent, 7).trim()
        const model = routedModel.length <= 256 && !/[\x00-\x1f\x7f]/.test(routedModel) ? routedModel || undefined : undefined
        if (!userId || userId.length > 256 || !generation || generation.length > 256) throw new CursorReadError('native_identity_missing')
        /** @type {CursorMessage[]} */
        const messages = []
        const id = (...parts) => 'cursor:' + JSON.stringify([threadId, userId, ...parts])
        const attrs = { cursor: { generation_id: generation, identity_source: 'native_turn_step' } }
        // Simulated prompts are not human speech. Refuse untested external text
        // blobs rather than silently replacing a real prompt with empty text.
        if (user.has(18) || user.has(19)) throw new CursorReadError('native_external_user_text')
        // Typed field 5 suppresses the prompt. Its meaning is inferred from the
        // inspected stores, not documented, so only the exact varint 1 is read
        // that way: any other value keeps the prompt. A prompt missing from a
        // real client is the signal to recheck this.
        // @ref LLP 0642#others [implements]: a turn's user record is the submitted prompt; simulated ones are refused above
        if (user.get(5)?.[0] !== 1) messages.push({ role: 'user', message_id: id('user'), provider_uuid: userId, is_user_input: true,
          content: string(user, 1), message_created_at: time(user, 25), request_id: generation, attributes: attrs })
        let index = 0
        for (const stepRef of agent.get(2) ?? []) {
          const ordinal = index++
          const step = cursorFields(blob(stepRef))
          if (step.has(3)) continue
          if (step.has(1)) {
            const assistant = cursorFields(bytes(step, 1))
            const text = string(assistant, 1)
            // Cursor omits the final end timestamp even after CLI exit. Require
            // corroborating model-context text for that case; a streaming typed
            // step alone must not claim the durable identity of finished text.
            if (!editor && !time(assistant, 3) && text) {
              const remaining = assistantTexts.get(text) ?? 0
              if (!remaining) throw new CursorReadError('native_in_progress')
              assistantTexts.set(text, remaining - 1)
            }
            if (text) messages.push({ role: 'assistant', message_id: id('assistant', generation, ordinal), content: text,
              message_created_at: time(assistant, 2), request_id: generation, attributes: attrs })
          } else if (step.has(2)) {
            const tool = cursorFields(bytes(step, 2))
            const callId = string(tool, 57)
            if (!callId || callId.length > 256) throw new CursorReadError('native_identity_missing')
            const result = toolResults.get(callId)
            if (!result) throw new CursorReadError('native_tool_result_missing')
            const variants = [...tool.keys()].filter((n) => ![54, 57, 59, 60].includes(n))
            if (variants.length !== 1) throw new CursorReadError('native_tool_shape')
            const body = cursorFields(bytes(tool, variants[0]))
            const outcome = cursorFields(bytes(body, 2))
            const isError = toolError(variants[0], outcome)
            // Keep the shipped result identity so replay fills only missing call
            // rows. The call uses the same native ID, never a hook helper ID.
            messages.push({ role: 'assistant', message_id: id('tool_call', callId), request_id: generation,
              message_created_at: time(tool, 59), attributes: attrs,
              content: [{ type: 'tool_use', name: result.name, id: callId,
                ...(toolInputs.has(callId) ? { input: toolInputs.get(callId) } : {}) }] })
            messages.push({ role: 'tool', message_id: id('tool', callId), request_id: generation,
              message_created_at: time(tool, 59), attributes: attrs,
              content: [{ type: 'tool_result', name: result.name, tool_use_id: callId,
                ...(toolInputs.has(callId) ? { input: toolInputs.get(callId) } : {}),
                content: typeof result.result === 'string' ? result.result : JSON.stringify(result.result), is_error: isError }] })
          } else throw new CursorReadError('native_step_shape')
        }
        for (const message of messages) {
          message.previous_message_id = []
          // Only the saved turn's routed label describes the response. Current
          // client settings and encrypted model strings are not model evidence.
          if (message.role === 'assistant' && model) message.model = model
        }
        exchanges.push({ provider: 'unknown', client_name: 'cursor', session_id: session.id, conversation_id: threadId,
          ...(ancestry.length ? { agent_id: ancestry.at(-1), is_sidechain: true, parent_thread_id: parentThreadId,
            ...(spawnedBy ? { attributes: { cursor: { spawned_by_tool_use_id: spawnedBy } } } : {}) } : {}),
          conversation_source: 'cursor-native', entrypoint: session.frontend, cwd: session.cwd, messages })
      }

      // Maps use protobuf entry { key: 1, value: 2 }. If both forms exist,
      // require identical state instead of guessing which snapshot is newer.
      const children = new Map()
      for (const key of [16, 31]) {
        const seen = new Set()
        for (const value of root.get(key) ?? []) {
          if (!Buffer.isBuffer(value)) throw new CursorReadError('native_wire_shape')
          const entry = cursorFields(value)
          const childId = string(entry, 1)
          if (!childId || childId.length > 256 || seen.has(childId)) throw new CursorReadError('native_subagent_identity')
          seen.add(childId)
          children.set(childId, { value: bytes(entry, 2), reference: key === 31, inline: key === 31 ? children.get(childId)?.value : undefined })
          if (children.size > 64) throw new CursorReadError('native_subagent_limit')
        }
      }
      // A resumed child can have several parent calls. Do not invent a single
      // spawning call if the saved run map is ambiguous.
      const parents = new Map()
      for (const value of root.get(30) ?? []) {
        if (!Buffer.isBuffer(value)) throw new CursorReadError('native_wire_shape')
        const entry = cursorFields(value)
        const run = cursorFields(bytes(entry, 2))
        const childId = string(run, 2)
        const callId = string(run, 1)
        if (!children.has(childId) || !callId || callId.length > 256 || callId !== string(entry, 1)) continue
        parents.set(childId, parents.has(childId) && parents.get(childId) !== callId ? undefined : callId)
      }
      for (const [childId, child] of children) {
        const data = child.reference ? blob(child.value) : child.value
        if (child.inline && !child.inline.equals(data)) throw new CursorReadError('native_subagent_identity')
        const state = cursorFields(data)
        // Cloud references do not prove local workspace ownership. Do not
        // follow transcript paths or read unrelated stores to fill them in.
        if (state.get(6)?.[0] !== 1 || state.has(7) || state.has(8) || state.has(10)) continue
        if (state.has(1)) visit(cursorFields(bytes(state, 1)), [...ancestry, childId], threadId, parents.get(childId))
      }
    }
    visit(cursorFields(rootData), [])
    return { root: fingerprint, exchanges }
  } catch (err) { throw safeError(err) } finally { closeDb(db) }
}
