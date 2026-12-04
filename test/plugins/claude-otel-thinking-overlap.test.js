// @ts-check

/**
 * A thinking block reaches the OTEL lane only through a spooled response
 * body, and Claude Code redacts its text there: the body-derived row holds
 * `<REDACTED>` where the transcript line holds the thinking. Its content key
 * is computed over that marker, so it never equals the line's, and before
 * issue #3075 the row never settled: it kept its fallback identity beside the
 * backfill lane's copy, one thinking block stored as two rows.
 *
 * The block's signature is the same on both lanes, and that is the join.
 *
 * @ref LLP 0635#signature [tests]: a body-derived thinking row settles onto its transcript line by signature
 * @ref LLP 0635#survivor [tests]: the settled row carries the transcript's text, not the marker
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { aiGatewayDatasetRegistration } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { createAiGatewayApi, createGatewayState } from '../../hypaware-core/plugins-workspace/ai-gateway/src/api.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { createClaudeBackfillProvider } from '../../hypaware-core/plugins-workspace/claude/src/backfill.js'
import { createClaudeSettlementEnricher } from '../../hypaware-core/plugins-workspace/claude/src/settle.js'
import { loadSpooledBodies } from '../../hypaware-core/plugins-workspace/claude/src/telemetry/bodies.js'
import { flattenClaudeTelemetryEvents } from '../../hypaware-core/plugins-workspace/claude/src/telemetry/events.js'
import { projectClaudeTelemetryEvents } from '../../hypaware-core/plugins-workspace/claude/src/telemetry/projection.js'

/**
 * @import { BackfillItem, BackfillRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

const PROMPT_UUID = '44444444-4444-4444-8444-444444444444'
const THINK_UUID = '55555555-5555-4555-8555-555555555555'
const TOOL_UUID = '66666666-6666-4666-8666-666666666666'
const API_MESSAGE_ID = 'msg_thinking_1'
const REQUEST_ID = 'req_thinking_1'
const SIGNATURE = 'EqQBCkYIBxgCKkDthinkingsignature3075'
const THINKING = 'The user wants the tree. ls -la shows hidden files too.'
const USAGE = Object.freeze({ input_tokens: 12, output_tokens: 34 })

const TOOL_BLOCK = Object.freeze({
  type: 'tool_use',
  id: 'toolu_01ThinkOverlap',
  name: 'Bash',
  input: { command: 'ls -la', description: 'list the tree' },
})

/**
 * The `[thinking, tool_use]` turn as Claude Code writes it: one line per
 * block under one `message.id`.
 *
 * @param {string} homeDir
 * @param {string} sessionId
 * @param {{ thinkingLines?: number }} [opts] 0 leaves the thinking line out;
 *   2 writes a second line with the same signature
 */
async function writeTranscript(homeDir, sessionId, { thinkingLines = 1 } = {}) {
  const dir = path.join(homeDir, '.claude', 'projects', 'some-repo')
  await fs.mkdir(dir, { recursive: true })
  const assistant = { id: API_MESSAGE_ID, role: 'assistant', model: 'claude-opus-4-5', usage: USAGE }
  const thinkingLine = (/** @type {string} */ uuid, /** @type {string} */ parent) => ({
    sessionId,
    uuid,
    parentUuid: parent,
    type: 'assistant',
    requestId: REQUEST_ID,
    message: { ...assistant, content: [{ type: 'thinking', thinking: THINKING, signature: SIGNATURE }] },
    timestamp: '2026-12-03T10:00:02.100Z',
  })
  /** @type {Record<string, unknown>[]} */
  const rows = [
    {
      sessionId,
      uuid: PROMPT_UUID,
      parentUuid: null,
      type: 'user',
      message: { role: 'user', content: 'list the tree' },
      timestamp: '2026-12-03T10:00:00.000Z',
    },
  ]
  if (thinkingLines >= 1) rows.push(thinkingLine(THINK_UUID, PROMPT_UUID))
  if (thinkingLines >= 2) rows.push(thinkingLine('77777777-7777-4777-8777-777777777777', THINK_UUID))
  rows.push({
    sessionId,
    uuid: TOOL_UUID,
    parentUuid: thinkingLines >= 1 ? THINK_UUID : PROMPT_UUID,
    type: 'assistant',
    requestId: REQUEST_ID,
    message: { ...assistant, content: [TOOL_BLOCK], stop_reason: 'tool_use' },
    timestamp: '2026-12-03T10:00:02.405Z',
  })
  await fs.writeFile(
    path.join(dir, `${sessionId}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  )
}

/** @param {{ homeDir: string, stateFile: string }} env */
async function backfillRows(env) {
  const provider = createClaudeBackfillProvider({
    homeDir: env.homeDir,
    stateFile: env.stateFile,
    deriveRepo: async () => ({}),
  })
  /** @type {BackfillRunContext} */
  const ctx = /** @type {any} */ ({
    env: {},
    cacheRoot: path.join(env.homeDir, 'cache'),
    dryRun: false,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    storage: {},
  })
  /** @type {Record<string, unknown>[]} */
  const rows = []
  for await (const yielded of provider.run(ctx)) {
    if (yielded.type === 'event') continue
    rows.push(...aiGatewayRowsFromProjectedExchange(
      /** @type {any} */ (/** @type {BackfillItem} */ (yielded).value)
    ))
  }
  return rows
}

/** @param {Record<string, unknown>} attrs */
function kvAttributes(attrs) {
  return Object.entries(attrs).map(([key, value]) => ({ key, value: { stringValue: String(value) } }))
}

/**
 * The same turn on the OTEL lane: the prompt event, then the response body
 * Claude Code spools, with the thinking text redacted and the signature kept.
 *
 * @param {{ spoolDir: string }} env
 * @param {string} sessionId
 */
async function otelRows(env, sessionId) {
  const responseRef = path.join(env.spoolDir, `response-${sessionId}.json`)
  await fs.writeFile(responseRef, JSON.stringify({
    id: API_MESSAGE_ID,
    role: 'assistant',
    model: 'claude-opus-4-5',
    content: [{ type: 'thinking', thinking: '<REDACTED>', signature: SIGNATURE }, TOOL_BLOCK],
    stop_reason: 'tool_use',
    usage: USAGE,
  }), 'utf8')

  /**
   * @param {string} name
   * @param {Record<string, unknown>} attrs
   * @param {string} timestamp
   */
  const record = (name, attrs, timestamp) => ({
    timeUnixNano: String(BigInt(Date.parse(timestamp)) * 1_000_000n),
    body: { stringValue: `claude_code.${name}` },
    attributes: kvAttributes({
      'session.id': sessionId,
      'app.version': '2.1.233',
      'app.entrypoint': 'cli',
      'event.name': name,
      'event.timestamp': timestamp,
      ...attrs,
    }),
  })
  const envelope = {
    resourceLogs: [{
      resource: { attributes: kvAttributes({ 'service.name': 'claude-code' }) },
      scopeLogs: [{
        scope: { name: 'com.anthropic.claude_code.events', version: '2.1.233' },
        logRecords: [
          record('user_prompt', { prompt: 'list the tree', 'message.uuid': PROMPT_UUID }, '2026-12-03T10:00:00.100Z'),
          record('api_response_body', { body_ref: responseRef, request_id: REQUEST_ID }, '2026-12-03T10:00:02.417Z'),
        ],
      }],
    }],
  }
  const events = flattenClaudeTelemetryEvents(envelope)
  const { bodies } = await loadSpooledBodies(events, { spoolDir: env.spoolDir })
  const projections = projectClaudeTelemetryEvents(events, {
    clientName: 'claude',
    usageByRequestId: new Map(),
    spooledBodies: bodies,
  })
  assert.equal(projections.length, 1)
  return aiGatewayRowsFromProjectedExchange(projections[0])
}

/** @param {import('node:test').TestContext} t */
async function stageEnv(t) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-thinking-overlap-'))
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }))
  const spoolDir = path.join(homeDir, 'spool')
  await fs.mkdir(path.join(homeDir, 'state'), { recursive: true })
  await fs.mkdir(spoolDir, { recursive: true })
  return { homeDir, stateFile: path.join(homeDir, 'state', 'session-context.jsonl'), spoolDir }
}

/**
 * The flush pass the daemon runs, with the backfill lane's rows committed.
 *
 * @param {{ homeDir: string, stateFile: string }} env
 * @param {Record<string, unknown>[]} rows
 * @param {string[]} committed
 */
async function settleBatch(env, rows, committed) {
  const state = createGatewayState()
  const api = createAiGatewayApi(state)
  api.registerSettlementEnricher(createClaudeSettlementEnricher({ homeDir: env.homeDir, stateFile: env.stateFile }))
  const registration = aiGatewayDatasetRegistration(state)
  const ctx = /** @type {any} */ ({
    storage: {
      discoverCachePartitions: async () => [{ path: '/p', rowCount: committed.length }],
      async *readRows() {
        for (const partId of committed) yield { part_id: partId }
      },
    },
  })
  return /** @type {Record<string, unknown>[]} */ (await /** @type {any} */ (registration).settleBatch(rows, ctx))
}

/** @param {Record<string, unknown>[]} rows */
function reasoning(rows) {
  return rows.filter((r) => r.part_type === 'reasoning')
}

test('a redacted body thinking block settles onto the transcript line the backfill lane writes', async (t) => {
  const env = await stageEnv(t)
  const session = 'd3075aaa-0001-4001-8001-000000000001'
  await writeTranscript(env.homeDir, session)
  const fromBackfill = reasoning(await backfillRows(env))
  const fromOtel = reasoning(await otelRows(env, session))
  assert.deepEqual(fromBackfill.map((r) => r.part_id), [`${THINK_UUID}#0`])
  assert.equal(fromOtel.length, 1)
  assert.equal(fromOtel[0].content_text, '<REDACTED>', 'the fixture is the redacted shape the issue names')

  const settled = reasoning(await settleBatch(env, fromOtel, []))
  assert.equal(settled.length, 1)
  assert.equal(settled[0].part_id, `${THINK_UUID}#0`, 'the OTEL lane gives the block the backfill lane\'s identity')
  assert.equal(settled[0].message_id, THINK_UUID)
  assert.equal(settled[0].content_text, THINKING, 'whichever lane lands first, the kept row says what the transcript says')
  assert.equal(settled[0].content_text, fromBackfill[0].content_text)
  assert.equal(/** @type {any} */ (settled[0].attributes)?.claude?.match_key, undefined, 'settled, so the re-settle sweep leaves it alone')
})

test('a session the backfill lane already stored: the OTEL thinking row adds nothing', async (t) => {
  const env = await stageEnv(t)
  const session = 'd3075aaa-0002-4002-8002-000000000002'
  await writeTranscript(env.homeDir, session)
  const committed = (await backfillRows(env)).map((r) => String(r.part_id))
  const settled = await settleBatch(env, await otelRows(env, session), committed)
  assert.deepEqual(reasoning(settled), [], 'one thinking block is one row')
})

test('a signature on two transcript lines matches neither, and the miss says so', async (t) => {
  const env = await stageEnv(t)
  const session = 'd3075aaa-0003-4003-8003-000000000003'
  await writeTranscript(env.homeDir, session, { thinkingLines: 2 })
  /** @type {string[]} */
  const reasons = []
  const enricher = createClaudeSettlementEnricher({ homeDir: env.homeDir, stateFile: env.stateFile })
  const rows = reasoning(await otelRows(env, session))
  const out = await enricher.settle(rows, { storage: /** @type {any} */ ({}), onSettleMiss: (r) => reasons.push(r) })
  assert.deepEqual(reasons, ['thinking_signature_ambiguous'])
  assert.equal(/** @type {any} */ (out[0]).part_id, rows[0].part_id, 'an ambiguous join keeps the fallback identity')
})

test('a thinking line the transcript does not hold yet is named as such', async (t) => {
  const env = await stageEnv(t)
  const session = 'd3075aaa-0004-4004-8004-000000000004'
  await writeTranscript(env.homeDir, session, { thinkingLines: 0 })
  /** @type {string[]} */
  const reasons = []
  const enricher = createClaudeSettlementEnricher({ homeDir: env.homeDir, stateFile: env.stateFile })
  const rows = reasoning(await otelRows(env, session))
  const out = await enricher.settle(rows, { storage: /** @type {any} */ ({}), onSettleMiss: (r) => reasons.push(r) })
  assert.deepEqual(reasons, ['thinking_signature_not_in_transcript'])
  assert.equal(/** @type {any} */ (out[0]).content_text, '<REDACTED>', 'an unsettled row is left as it was')
})
