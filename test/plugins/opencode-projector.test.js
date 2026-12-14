// @ts-check

import assert from 'node:assert/strict'
import test from 'node:test'

import { createProjectedExchangeWriter } from '../../hypaware-core/plugins-workspace/ai-gateway/src/exchange_writer.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { projectOpenCodeSnapshot } from '../../hypaware-core/plugins-workspace/opencode/src/projector.js'

test('OpenCode 2 snapshots retain content, usage and stable identities across live and export', () => {
  const raw = {
    info: { id: 'ses_v2', location: { directory: '/work/v2' }, projectID: 'project', model: { id: 'model', providerID: 'openai' }, time: { created: 1000 } },
    messages: [
      { id: 'msg_user_v2', type: 'user', text: 'Read notes', time: { created: 1001 } },
      { id: 'msg_assistant_v2', type: 'assistant', model: { id: 'model', providerID: 'openai' }, finish: 'tool-calls', time: { created: 1002, completed: 1003 },
        tokens: { input: 12, output: 8, reasoning: 2, cache: { read: 3, write: 1 } }, cost: 0.002,
        content: [{ type: 'text', text: 'Reading' }, { type: 'tool', id: 'call_v2', name: 'read', state: { status: 'completed', input: { file: 'notes' }, content: [{ type: 'text', text: 'Contents' }] } }] },
    ],
  }
  const exported = projectOpenCodeSnapshot(raw)
  const live = projectOpenCodeSnapshot({ session: raw.info, messages: raw.messages })
  assert.ok(exported)
  assert.deepEqual(live, exported)
  assert.equal(exported.cwd, '/work/v2')
  assert.equal(exported.messages.length, 2)
  assert.equal(exported.messages[1].model, 'model')
  assert.equal(/** @type {any} */ (exported.messages[0].content[0]).text, 'Read notes')
  assert.equal(/** @type {any} */ (exported.messages[1].content[1]).tool_use_id, 'call_v2')
  assert.equal(/** @type {any} */ (exported.messages[1].content[1]).content, 'Contents')
  assert.equal(/** @type {any} */ (exported.messages[1].attributes?.usage).input_tokens, 12)
  const streaming = structuredClone(raw)
  delete streaming.messages[1].time.completed
  assert.equal(projectOpenCodeSnapshot(streaming)?.messages.length, 1, 'finish alone precedes tool settlement in v2')
})

function exportFixture() {
  return {
    info: {
      id: 'ses_native',
      version: '1.18.22',
      directory: '/work/opencode-project',
      projectID: 'project-native',
      parentID: 'ses_parent',
      time: { created: Date.parse('2026-08-24T10:00:00.000Z') },
    },
    messages: [
      {
        info: {
          id: 'msg_user',
          role: 'user',
          time: { created: Date.parse('2026-08-24T10:00:01.000Z') },
        },
        parts: [
          { id: 'part_user_text', sessionID: 'ses_native', messageID: 'msg_user', type: 'text', text: 'Read notes.txt' },
        ],
      },
      {
        info: {
          id: 'msg_assistant',
          role: 'assistant',
          parentID: 'msg_user',
          providerID: 'openai',
          modelID: 'gpt-5.6-luna',
          finish: 'stop',
          cost: 0.0025,
          tokens: { input: 12, output: 8, reasoning: 2, cache: { read: 3, write: 1 } },
          time: { created: Date.parse('2026-08-24T10:00:02.000Z') },
        },
        parts: [
          { id: 'part_assistant_text', sessionID: 'ses_native', messageID: 'msg_assistant', type: 'text', text: 'I will read it.' },
          {
            id: 'part_pending',
            sessionID: 'ses_native',
            messageID: 'msg_assistant',
            type: 'tool',
            callID: 'call_pending',
            tool: 'read',
            state: { status: 'running', input: { path: 'later.txt' }, time: { start: 1 } },
          },
          {
            id: 'part_tool',
            sessionID: 'ses_native',
            messageID: 'msg_assistant',
            type: 'tool',
            callID: 'call_native',
            tool: 'read',
            state: {
              status: 'completed',
              input: { path: 'notes.txt' },
              output: 'fixture contents',
              title: 'Read notes.txt',
              metadata: {},
              time: { start: 2, end: 3 },
            },
          },
          {
            id: 'part_future',
            sessionID: 'ses_native',
            messageID: 'msg_assistant',
            type: 'future-shape',
            futureField: { kept: true },
          },
        ],
      },
    ],
  }
}

/** @param {ReturnType<typeof exportFixture>} exported */
function liveFixture(exported) {
  return { session: exported.info, messages: exported.messages }
}

function makeStorage() {
  /** @type {Record<string, unknown>[]} */
  const appended = []
  return {
    appended,
    cacheTablePath: (/** @type {string} */ dataset) => `/cache/${dataset}`,
    async discoverCachePartitions() { return [] },
    async *readRows() {},
    async *readSpooledRows() {},
    async appendRows(/** @type {string} */ _path, /** @type {unknown} */ _columns, /** @type {Record<string, unknown>[]} */ rows) {
      appended.push(...rows)
    },
  }
}

test('OpenCode SDK and export snapshots converge on native identities and authoritative order', () => {
  const exported = exportFixture()
  const history = projectOpenCodeSnapshot(exported, {
    entrypoint: 'desktop',
    entrypointSource: 'test',
  })
  const live = projectOpenCodeSnapshot(liveFixture(exported), {
    entrypoint: 'desktop',
    entrypointSource: 'test',
  })

  assert.deepEqual(live, history)
  assert.ok(live)
  assert.equal(live.session_id, 'ses_native')
  assert.equal(live.conversation_id, 'ses_native')
  assert.equal(live.entrypoint, 'desktop')
  assert.deepEqual(live.messages.map((message) => message.message_id), ['msg_user', 'msg_assistant'])
  assert.deepEqual(
    /** @type {Record<string, unknown>[]} */ (live.messages[1].content).map((part) => part.part_id),
    ['part_assistant_text', 'part_tool', 'part_future']
  )
})

test('OpenCode projection keeps the completed tool call/result and unknown parts without persisting transient tool states', () => {
  const projection = projectOpenCodeSnapshot(exportFixture())
  assert.ok(projection)
  const parts = /** @type {Record<string, unknown>[]} */ (projection.messages[1].content)
  const tool = parts.find((part) => part.part_id === 'part_tool')
  assert.deepEqual(tool, {
    type: 'tool_result',
    part_id: 'part_tool',
    tool_use_id: 'call_native',
    name: 'read',
    input: { path: 'notes.txt' },
    content: 'fixture contents',
    is_error: false,
    raw_frame: exportFixture().messages[1].parts[2],
  })
  assert.equal(parts.some((part) => part.part_id === 'part_pending'), false)
  const future = parts.find((part) => part.part_id === 'part_future')
  assert.equal(future?.type, 'future-shape')
  assert.deepEqual(/** @type {any} */ (future?.raw_frame).futureField, { kept: true })
})

test('shared row expansion preserves part ids and carries usage/cost exactly once', () => {
  const projection = projectOpenCodeSnapshot(exportFixture())
  assert.ok(projection)
  const rows = aiGatewayRowsFromProjectedExchange(projection)
  assert.deepEqual(rows.map((row) => row.part_id), [
    'part_user_text',
    'part_assistant_text',
    'part_tool',
    'part_future',
  ])
  const tool = rows.find((row) => row.part_id === 'part_tool')
  assert.equal(tool?.tool_name, 'read')
  assert.equal(tool?.tool_call_id, 'call_native')
  assert.deepEqual(tool?.tool_args, { path: 'notes.txt' })
  assert.equal(tool?.content_text, 'fixture contents')

  const usageRows = rows.filter((row) => /** @type {any} */ (row.attributes)?.usage !== undefined)
  assert.equal(usageRows.length, 1)
  assert.equal(usageRows[0].part_id, 'part_future')
  assert.deepEqual(/** @type {any} */ (usageRows[0].attributes).usage, {
    input_tokens: 12,
    output_tokens: 8,
    reasoning_tokens: 2,
    cache_read_tokens: 3,
    cache_write_tokens: 1,
    cost_usd: 0.0025,
  })
})

test('live then export replay writes zero duplicate rows through the shared writer', async () => {
  const exported = exportFixture()
  const live = projectOpenCodeSnapshot(liveFixture(exported), { entrypoint: 'cli' })
  const history = projectOpenCodeSnapshot(exported, { entrypoint: 'unknown' })
  assert.ok(live)
  assert.ok(history)
  const storage = makeStorage()
  const writer = createProjectedExchangeWriter({ storage: /** @type {any} */ (storage) })

  assert.deepEqual(await writer.record(live), { rowsWritten: 4, rowsSkipped: 0 })
  assert.deepEqual(await writer.record(history), { rowsWritten: 0, rowsSkipped: 0 })
  assert.deepEqual(await writer.record(history), { rowsWritten: 0, rowsSkipped: 0 })
  assert.equal(storage.appended.length, 4)
})

test('missing cwd is not guessed into a projection', () => {
  const fixture = /** @type {any} */ (exportFixture())
  delete fixture.info.directory
  assert.equal(projectOpenCodeSnapshot(fixture), undefined)
})

// An aborted or failed assistant turn settles on `info.error`, and the error is
// the only thing that explains the truncated turn. It rides message
// `attributes`, not a message-grain `raw_frame`: every projected block carries
// its own part frame and row expansion prefers the block's, so a message-level
// frame never reaches a row.
test('an errored assistant turn carries its error onto a row', () => {
  const exported = exportFixture()
  const assistant = exported.messages[1]
  delete (/** @type {any} */ (assistant.info)).finish
  ;(/** @type {any} */ (assistant.info)).error = {
    name: 'MessageAbortedError',
    data: { message: 'aborted by user' },
  }

  const projection = projectOpenCodeSnapshot(exported)
  assert.ok(projection)
  assert.deepEqual(/** @type {any} */ (projection.messages[1].attributes).error, {
    name: 'MessageAbortedError',
    data: { message: 'aborted by user' },
  })

  const rows = aiGatewayRowsFromProjectedExchange(projection)
  const last = rows[rows.length - 1]
  assert.deepEqual(/** @type {any} */ (last.attributes).error, {
    name: 'MessageAbortedError',
    data: { message: 'aborted by user' },
  })
  // The per-part frame still wins on raw_frame, which is why the error had to
  // go somewhere else to survive at all.
  assert.equal(/** @type {any} */ (last.raw_frame).type, 'future-shape')
})

test('a typed prompt is user input; a synthetic part, a synthetic message and a child session are not', () => {
  /** @param {(raw: any) => void} [edit] */
  const userInput = (edit) => {
    const raw = /** @type {any} */ (exportFixture())
    delete raw.info.parentID
    edit?.(raw)
    return projectOpenCodeSnapshot(raw)?.messages.map((message) => message.is_user_input)
  }
  assert.deepEqual(userInput(), [true, undefined])
  assert.deepEqual(userInput((raw) => { raw.messages[0].parts[0].synthetic = true }), [false, undefined])
  assert.deepEqual(userInput((raw) => {
    raw.messages[0].parts.push({ ...raw.messages[0].parts[0], id: 'part_injected', synthetic: true })
  }), [true, undefined], 'a prompt with harness text riding along is still the prompt')
  // The typed part's row reads the message's value; the synthetic part's row carries its own.
  const mixed = /** @type {any} */ (exportFixture())
  delete mixed.info.parentID
  mixed.messages[0].parts.push({ ...mixed.messages[0].parts[0], id: 'part_injected', synthetic: true })
  const mixedProjection = projectOpenCodeSnapshot(mixed)
  assert.ok(mixedProjection)
  const userRows = aiGatewayRowsFromProjectedExchange(mixedProjection).filter((row) => row.role === 'user' && row.part_type === 'text')
  assert.deepEqual(userRows.map((row) => row.is_user_input), [true, false], 'attached text is not what the person typed')
  assert.deepEqual(userInput((raw) => { raw.messages[0].parts[0].type = 'file' }), [undefined, undefined])
  assert.deepEqual(userInput((raw) => { raw.info.parentID = 'ses_parent' }), [false, undefined])

  const v2 = { info: { id: 'ses_v2', location: { directory: '/work/v2' } }, messages: [
    { id: 'msg_user_v2', type: 'user', text: 'Read notes', time: { created: 1001 } },
    { id: 'msg_synthetic_v2', type: 'synthetic', text: 'Continue', time: { created: 1002 } },
  ] }
  const projected = projectOpenCodeSnapshot(v2)
  assert.deepEqual(projected?.messages.map((message) => [message.role, message.is_user_input]), [['user', true], ['synthetic', undefined]])
})

// OpenCode 2's `session.context` starts at the newest completed compaction, or
// at the one before it when that window cannot replay. The listener's
// compaction recovery keys on these shapes (#3195), so pin how they project.
test('an OpenCode 2 context window that starts at a completed compaction projects it and the messages after it', () => {
  const session = { id: 'ses_window', location: { directory: '/work/window' }, time: { created: 1000 } }
  const compaction = (/** @type {string} */ id, /** @type {string} */ status) => ({ id, type: 'compaction', status, reason: 'auto', summary: `summary ${id}`, time: { created: 1005 } })
  const tail = [
    { id: 'msg_user', type: 'user', text: 'Next step', time: { created: 1010 } },
    { id: 'msg_assistant', type: 'assistant', finish: 'stop', time: { created: 1011, completed: 1012 }, content: [{ type: 'text', text: 'Done' }] },
  ]
  const projected = projectOpenCodeSnapshot({ session, messages: [compaction('cmp_new', 'completed'), ...tail] })
  assert.deepEqual(projected?.messages.map((message) => [message.role, message.message_id]), [
    ['compaction', 'cmp_new'],
    ['user', 'msg_user'],
    ['assistant', 'msg_assistant'],
  ])
  const fallback = projectOpenCodeSnapshot({ session, messages: [compaction('cmp_old', 'completed'), tail[0], compaction('cmp_new', 'completed'), tail[1]] })
  assert.deepEqual(fallback?.messages.map((message) => message.message_id), ['cmp_old', 'msg_user', 'cmp_new', 'msg_assistant'])
  // A running compaction is not projected, so it is never mistaken for a boundary.
  const running = projectOpenCodeSnapshot({ session, messages: [compaction('cmp_running', 'running'), ...tail] })
  assert.deepEqual(running?.messages.map((message) => message.message_id), ['msg_user', 'msg_assistant'])
})
