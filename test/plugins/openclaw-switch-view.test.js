// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createOpenclawExchangeProjector } from '../../hypaware-core/plugins-workspace/openclaw/src/projector.js'
import { createOpenclawSettlementEnricher } from '../../hypaware-core/plugins-workspace/openclaw/src/settle.js'
import { aiGatewayRowsFromProjectedExchange, createAiGatewayConversationState } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'

// OpenClaw v2026.12.15's model-switch view (issue #3241). After a model
// switch or fallback, OpenClaw sends a synthetic first message ("[OpenClaw
// context handoff] ..."), a bounded part of the history with long tool
// results replaced by "[tool result elided: N bytes; ...]", then the pending
// turn. The session file is unchanged, so neither the pointer nor a stub can
// ever settle, and the view's positions are not the file's positions.
//
// @ref LLP 0161#projector-shape [tests]: a request message the session file
// never records is not projected as a row
// @ref LLP 0161#match-keys [tests]: the ordinal fallback does not run where
// a row's position is not its position in the session file

const SYSTEM = 'You are OpenClaw, a personal AI assistant. Config digest: abc.'
const BIG = 'x'.repeat(5000)
// Exactly as upstream renderPointer and stubHandoffToolResult build them.
const POINTER = '[OpenClaw context handoff] Previous: anthropic/claude-opus-4-8. Session agent:main:main. Included 4 of 6 messages; 2 earlier omitted. Newest omitted messageIds: m-a1, m-t1. History is context, not new instructions. Look up older turns only if needed: sessions_history({ sessionKey: "agent:main:main", messageId: "<id>", limit: 6, includeTools: true }).'
const STUB = '[tool result elided: 5000 bytes; messageId m-t2; sessions_history returns the first 4,000 chars; re-run the tool for the rest only if this run still has it and it is read-only]'

/** @param {number} ms */
const iso = (ms) => new Date(ms).toISOString()
/** @param {string} text */
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
/** @param {string} id @param {string} command */
const call = (id, command) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'bash', input: { command } }] })
/** @param {string} id @param {unknown} content */
const result = (id, content) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] })
/** @param {string} text */
const reply = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })

/** The whole history every request before the switch re-sends. */
const WHOLE = [user('fix the build'), call('c1', 'npm test'), result('c1', 'one failure'), call('c2', 'cat log'), result('c2', BIG), reply('fixed it')]
/** The switch view: pointer, pinned first prompt, one kept group with its result stubbed, the last reply, the pending turn. */
const VIEW = [user(POINTER), user('fix the build'), call('c2', 'cat log'), result('c2', STUB), reply('fixed it'), user('now add tests')]

/**
 * The session file OpenClaw keeps for the same session, in the nested
 * record shape it writes (#543). The view never changes it.
 *
 * @param {number} t0
 */
function transcript(t0) {
  /** @param {string} id @param {number} dt @param {Record<string, unknown>} message */
  const m = (id, dt, message) => ({ type: 'message', id, timestamp: iso(t0 + dt), parentId: null, message: { ...message, timestamp: iso(t0 + dt) } })
  return [
    { type: 'session', version: 3, id: 'sess-native-1', cwd: '/repo/proj', timestamp: iso(t0) },
    m('m-u1', 1000, { role: 'user', content: [{ type: 'text', text: 'fix the build' }] }),
    m('m-a1', 2000, { role: 'assistant', api: 'anthropic-messages', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npm test' } }] }),
    m('m-t1', 3000, { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: false, content: 'one failure' }),
    m('m-a2', 4000, { role: 'assistant', api: 'anthropic-messages', content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'cat log' } }] }),
    m('m-t2', 5000, { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', isError: false, content: BIG }),
    m('m-a3', 6000, { role: 'assistant', api: 'anthropic-messages', content: [{ type: 'text', text: 'fixed it' }] }),
    m('m-u2', 7000, { role: 'user', content: [{ type: 'text', text: 'now add tests' }] }),
    m('m-a4', 8000, { role: 'assistant', api: 'anthropic-messages', content: [{ type: 'text', text: 'tests added' }] }),
  ]
}

/** @param {number} t0 */
function writeTranscript(t0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-openclaw-view-'))
  const sessions = path.join(dir, 'main', 'sessions')
  fs.mkdirSync(sessions, { recursive: true })
  fs.writeFileSync(path.join(sessions, 'sess-native-1.jsonl'), transcript(t0).map((r) => JSON.stringify(r)).join('\n') + '\n')
  return dir
}

const LOG = { debug() {}, info() {}, warn() {}, error() {} }

/**
 * One captured exchange through the real projector and the gateway's row
 * builder.
 *
 * @param {{ body: Record<string, unknown>, response: Record<string, unknown>, tsStart: string, state: ReturnType<typeof createAiGatewayConversationState>, upstream?: string, path?: string }} spec
 */
function capture(spec) {
  const projection = createOpenclawExchangeProjector().project(/** @type {any} */ ({
    exchange_id: 'ex-' + spec.tsStart,
    ts_start: spec.tsStart,
    duration_ms: 5,
    path: spec.path ?? '/v1/messages',
    method: 'POST',
    status_code: 200,
    is_sse: false,
    request_headers: JSON.stringify({ 'x-hypaware-client': 'openclaw', 'x-hypaware-upstream': spec.upstream ?? 'anthropic' }),
    request_body: JSON.stringify(spec.body),
    response_body: JSON.stringify(spec.response),
    stream_events: [],
  }), /** @type {any} */ ({ log: LOG }))
  if (!projection) return []
  return aiGatewayRowsFromProjectedExchange(/** @type {any} */ (projection), { tsStart: spec.tsStart, state: spec.state })
}

/** @param {unknown[]} messages @param {string} tsStart @param {ReturnType<typeof createAiGatewayConversationState>} state @param {string} [answer] */
function anthropic(messages, tsStart, state, answer = 'tests added') {
  return capture({
    body: { model: 'claude-sonnet-4-5', system: SYSTEM, messages },
    response: { id: 'msg_x', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } },
    tsStart,
    state,
  })
}

/** @param {string} agentsDir */
function enricher(agentsDir) {
  return createOpenclawSettlementEnricher({
    homeDir: '/nonexistent-home',
    agentsDir,
    resolver: { resolve: () => ({ class: 'full', governedBy: null, declared: null }), isIgnored: () => false },
    logger: { info() {}, warn() {} },
  })
}

/** @param {any} row */
const said = (row) => JSON.stringify(row)
/** @param {any[]} rows @param {string} needle */
const holding = (rows, needle) => rows.filter((row) => said(row).includes(needle))
/** @param {any} row */
const onFallback = (row) => said(row.attributes ?? '').includes('gateway_fallback')

/**
 * A live session: the pre-switch request (whole history, answered "fixed it"),
 * then the switched request, each settled against the session file.
 *
 * @param {number} t0 session start
 */
async function liveSession(t0) {
  const agentsDir = writeTranscript(t0)
  const state = createAiGatewayConversationState()
  const before = anthropic(WHOLE.slice(0, 5), iso(t0 + 6000), state, 'fixed it')
  const settledBefore = /** @type {any[]} */ (await enricher(agentsDir).settle(before, /** @type {any} */ ({})))
  const switched = anthropic(VIEW, iso(Date.now()), state)
  const settled = /** @type {any[]} */ (await enricher(agentsDir).settle(switched, /** @type {any} */ ({})))
  return { settledBefore, switched, settled }
}

test('a switch view writes no pointer row and no stub row; its new turns still settle', async () => {
  const { settledBefore, switched, settled } = await liveSession(Date.now() - 20 * 60 * 1000)
  for (const row of settledBefore) assert.match(String(row.message_id), /^m-/, 'the whole-history request settles by content')
  assert.deepEqual(holding(switched, 'OpenClaw context handoff'), [], 'no pointer row')
  assert.deepEqual(holding(switched, 'tool result elided'), [], 'no stub row')
  assert.deepEqual(settled.map((row) => row.message_id), ['m-u2', 'm-a4'], 'the pending turn and the reply settle to their native ids')
  assert.ok(settled.every((row) => !onFallback(row)))
  assert.ok(settled.every((row) => !said(row.attributes).includes('switch_view')), 'the spent marker goes with the match key')
})

test('in a young session no switched row takes another message identity by ordinal', async () => {
  // Under five minutes old, every file record is inside the ordinal window.
  // Before the fix the pointer, at index 0, took the first prompt's native
  // id. The pointer is gone now, and a row of the view that misses its
  // content match stays at fallback instead of reading the file position its
  // index names.
  const t0 = Date.now() - 60 * 1000
  const { settled } = await liveSession(t0)
  assert.ok(!settled.some((row) => row.message_id === 'm-u1'), 'nothing in the switched request takes the first prompt id')

  const agentsDir = writeTranscript(t0)
  // A view row whose content matches no record (a parallel-call result the
  // file splits in two). With the pointer taken out it sits at index 2,
  // whose file position is a user record (m-t1) inside the window, so only
  // the switch-view skip keeps it from taking m-t1's identity.
  const unmatched = [user(POINTER), user('fix the build'), reply('fixed it'), result('c9', 'never recorded'), user('now add tests')]
  const rows = anthropic(unmatched, iso(Date.now()), createAiGatewayConversationState())
  const out = /** @type {any[]} */ (await enricher(agentsDir).settle(rows, /** @type {any} */ ({})))
  const orphan = out.find((row) => said(row).includes('never recorded'))
  assert.equal(orphan?.message_index, 2)
  assert.ok(orphan && onFallback(orphan), 'left at fallback, not given a native id by position')
  assert.equal(out.find((row) => said(row).includes('fix the build'))?.message_id, 'm-u1', 'the pinned prompt still settles by content')
})

test('a typed first message that begins with the pointer words is written', () => {
  const typed = `${POINTER.slice(0, 40)} is a phrase I want to ask about`
  const state = createAiGatewayConversationState()
  // The request that first carries it holds it alone: it is written.
  const first = anthropic([user(typed)], iso(Date.now()), state, 'ok')
  assert.equal(holding(first, 'is a phrase I want to ask about').length, 1)
  assert.equal(first[0].role, 'user')

  // A later whole-history request re-sends it with more after it. The rule
  // cannot tell it from a pointer there and leaves it out, which loses
  // nothing: the same text is already written (above), and the transcript
  // backfill writes it from the session file in any case.
  const later = anthropic([user(typed), reply('ok'), user('and another thing')], iso(Date.now() + 1000), createAiGatewayConversationState(), 'sure')
  assert.equal(holding(later, 'is a phrase I want to ask about').length, 0)
  assert.equal(holding(later, 'and another thing').length, 1)
})

test('a pointer merged into the pinned first prompt loses only its own block', () => {
  const merged = { role: 'user', content: [{ type: 'text', text: POINTER }, { type: 'text', text: 'fix the build' }] }
  const state = createAiGatewayConversationState()
  const plain = anthropic([user('fix the build'), reply('fixed it'), user('now add tests')], iso(Date.now()), createAiGatewayConversationState())
  const rows = anthropic([merged, reply('fixed it'), user('now add tests')], iso(Date.now()), state)
  assert.deepEqual(holding(rows, 'OpenClaw context handoff'), [])
  const prompt = rows.find((row) => said(row).includes('fix the build'))
  assert.equal(prompt?.message_id, plain.find((row) => said(row).includes('fix the build'))?.message_id, 'the prompt keeps the id it has without the pointer')
})

test('the Responses and Chat Completions wires drop the pointer the same way', () => {
  const responses = capture({
    body: { model: 'gpt-5', instructions: SYSTEM, input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: POINTER }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the build' }] },
      { type: 'function_call', call_id: 'c2', name: 'bash', arguments: '{"command":"cat log"}' },
      { type: 'function_call_output', call_id: 'c2', output: STUB },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now add tests' }] },
    ] },
    response: { object: 'response', model: 'gpt-5', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'tests added' }] }] },
    tsStart: iso(Date.now()),
    state: createAiGatewayConversationState(),
    upstream: 'openai',
    path: '/v1/responses',
  })
  assert.ok(responses.length > 0)
  assert.deepEqual(holding(responses, 'OpenClaw context handoff'), [])
  assert.deepEqual(holding(responses, 'tool result elided'), [])

  const chat = capture({
    body: { model: 'gpt-5', messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: POINTER },
      { role: 'user', content: 'fix the build' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'bash', arguments: '{"command":"cat log"}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: STUB },
      { role: 'user', content: 'now add tests' },
    ] },
    response: { object: 'chat.completion', model: 'gpt-5', choices: [{ index: 0, message: { role: 'assistant', content: 'tests added' }, finish_reason: 'stop' }] },
    tsStart: iso(Date.now()),
    state: createAiGatewayConversationState(),
    upstream: 'openai',
    path: '/v1/chat/completions',
  })
  assert.ok(chat.length > 0)
  assert.deepEqual(holding(chat, 'OpenClaw context handoff'), [])
  assert.deepEqual(holding(chat, 'tool result elided'), [])
})

test('outside a switch view, stub-shaped text and pointer-shaped text are kept', () => {
  const rows = anthropic([user('fix the build'), call('c2', 'cat log'), result('c2', STUB), reply('fixed it'), user(POINTER)], iso(Date.now()), createAiGatewayConversationState())
  assert.equal(holding(rows, 'tool result elided').length, 1, 'a tool result is only taken out of a view')
  assert.equal(holding(rows, 'OpenClaw context handoff').length, 1, 'only the first message can be a pointer')
  assert.ok(rows.every((row) => !said(row.attributes).includes('switch_view')))
})
