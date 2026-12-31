// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createQueryStorageService, repairMaskedTypedValues } from '../../src/core/cache/storage.js'
import { SECRET_MASK as MASK } from '../../src/core/secret_rules.js'
import { createExportRedactor, createRecordRedactor } from '../../src/core/sinks/redaction.js'
import { projectCursorHook } from '../../hypaware-core/plugins-workspace/cursor/src/projector.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { withLogRecords } from '../helpers/log_records.js'

/** @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js' */

// Built at runtime so no literal here looks like a live credential.
const repeat = (/** @type {string} */ unit, /** @type {number} */ count) => unit.repeat(count)
const jwt = [
  Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
  Buffer.from('{"sub":"user-1"}').toString('base64url'),
  repeat('Qx9', 14),
].join('.')
/** Every format the built-in rules mask, each as it would appear in content. */
const SECRETS = {
  openai: 'sk-' + 'proj-' + repeat('aB3', 14),
  anthropic: 'sk-' + 'ant-' + repeat('aB3', 14),
  github: 'gh' + 'p_' + repeat('aB3', 12),
  githubPat: 'github_' + 'pat_' + repeat('aB3', 14),
  aws: 'AK' + 'IA' + repeat('ABCD', 4),
  slack: 'xo' + 'xb-' + repeat('aB3', 8),
  bearer: 'Bearer ' + repeat('b', 32),
  databaseUrl: 'postgres://' + 'alice:private@db.example/db',
  assignment: 'password = ' + 'hunter22',
  privateKey: '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
  google: 'AI' + 'za' + repeat('Xy7_k', 7),
  stripe: 'sk_' + 'live_' + repeat('aB3', 8),
  jwt,
  entropy: 'Aa0' + 'qZ8mW2xR7tY4uP1oK6jH3gF9dS5aL0zX7cV2bN4'.slice(0, 37),
}
const SECRET_VALUES = Object.values(SECRETS)
/** An assignment keeps its key name; every other format is replaced whole. */
const maskedAs = (/** @type {string} */ label) => label === 'assignment' ? `password = ${MASK}` : MASK
const expectedText = (/** @type {string} */ label) => `before ${maskedAs(label)} after`
const labelOf = (/** @type {Record<string, unknown>} */ row) => String(row.part_id).split('-')[1]

/** @type {ColumnSpec[]} */
const COLUMNS = ['client_name', 'session_id', 'part_id', 'message_hash', 'part_type', 'tool_name', 'tool_call_id',
  'tool_result_for', 'tool_args', 'content_text', 'raw_frame', 'attributes'].map(name => ({ name, type: 'STRING', nullable: true }))

/** @param {string} label @param {string} secret @param {number} index */
function rowWith(label, secret, index) {
  return {
    client_name: 'claude',
    session_id: 'record-session',
    part_id: `${label}-${index}`,
    message_hash: `hash-${label}-${index}`,
    content_text: `before ${secret} after`,
    raw_frame: JSON.stringify({ type: 'text', text: `frame ${secret}` }),
  }
}

/** @param {Record<string, unknown>[]} rows */
function leaked(rows) {
  const text = JSON.stringify(rows)
  return SECRET_VALUES.filter(secret => text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)))
}

/** @param {ReturnType<typeof createQueryStorageService>} storage */
async function committedRows(storage) {
  const rows = []
  for (const part of await storage.discoverCachePartitions()) for await (const row of storage.readRows(part.path)) rows.push(row)
  return rows
}

async function tempCache(/** @type {any} */ t) {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-record-redaction-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  return cacheRoot
}

// @ref LLP 0568#seam [tests]: every write method persists only redacted content
test('every supported secret format is masked before the spool and before each commit path', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  const entries = Object.entries(SECRETS)
  const spoolTable = storage.cacheTablePath('messages', ['source=claude'])
  await storage.appendRows(spoolTable, COLUMNS, entries.map(([label, secret], i) => rowWith(`spool-${label}`, secret, i)))
  // Spooled, not yet committed: the spool file itself holds no secret.
  const spooled = await Array.fromAsync(storage.readSpooledRows('messages'))
  assert.equal(spooled.length, entries.length)
  assert.deepEqual(leaked(spooled), [])
  assert.deepEqual(spooled.map(row => row.content_text), entries.map(([label]) => expectedText(label)))
  // Identity columns are kept verbatim.
  assert.deepEqual(spooled.map(row => row.part_id), entries.map(([label], i) => `spool-${label}-${i}`))
  assert.ok(spooled.every(row => String(row.message_hash).startsWith('hash-')))

  await storage.appendRowsToPartition('messages', ['source=direct'], COLUMNS, entries.map(([label, secret], i) => rowWith(`direct-${label}`, secret, i)))
  assert.ok(storage.reconcileRows && storage.reconcileRowsBatch)
  const scope = { where: { client_name: 'claude', session_id: 'record-session' }, key: 'part_id' }
  await storage.reconcileRows('snapshots', COLUMNS, entries.map(([label, secret], i) => rowWith(`reconcile-${label}`, secret, i)), scope)
  await storage.reconcileRowsBatch('batched', COLUMNS, [{ scope, rows: entries.map(([label, secret], i) => rowWith(`batch-${label}`, secret, i)) }])
  await storage.flushAll({ force: true })

  const rows = await committedRows(storage)
  assert.equal(rows.length, entries.length * 4)
  assert.deepEqual(leaked(rows), [])
  for (const row of rows) {
    assert.equal(row.content_text, expectedText(labelOf(row)), String(row.part_id))
    assert.equal(JSON.parse(String(row.raw_frame)).text, `frame ${maskedAs(labelOf(row))}`, String(row.part_id))
  }
})

test('a reconcile of the same snapshot is a no-op once its rows are recorded redacted', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  assert.ok(storage.reconcileRows)
  const scope = { where: { client_name: 'claude', session_id: 'record-session' }, key: 'part_id' }
  const rows = [rowWith('again', SECRETS.openai, 0)]
  assert.equal(await storage.reconcileRows('snapshots', COLUMNS, rows, scope), 1)
  assert.equal(await storage.reconcileRows('snapshots', COLUMNS, rows, scope), 0)
  assert.equal(rows[0].content_text, `before ${SECRETS.openai} after`, 'the caller keeps its own rows')
})

test('content a settle hook writes into a spooled row is redacted before the commit', async t => {
  const cacheRoot = await tempCache(t)
  let sawRedactedSpool = false
  const storage = createQueryStorageService({
    cacheRoot,
    getSettleHook: () => async rows => {
      sawRedactedSpool = rows.every(row => row.content_text === `before ${MASK} after`)
      // The enricher rebuilds a frame from the source transcript, raw.
      return rows.map(row => ({ ...row, raw_frame: JSON.stringify({ type: 'text', text: `transcript ${SECRETS.anthropic}` }) }))
    },
  })
  const table = storage.cacheTablePath('messages', ['source=claude'])
  await storage.appendRows(table, COLUMNS, [rowWith('settled', SECRETS.github, 0)])
  await storage.flushAll({ force: true })
  assert.ok(sawRedactedSpool)
  const rows = await committedRows(storage)
  assert.deepEqual(leaked(rows), [])
  assert.equal(JSON.parse(String(rows[0].raw_frame)).text, `transcript ${MASK}`)
})

test('a sensitive-file read is masked when its call and its result arrive in separate appends', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  const table = storage.cacheTablePath('messages', ['source=claude'])
  const base = { client_name: 'claude', session_id: 'record-session' }
  await storage.appendRows(table, COLUMNS, [{ ...base, part_id: 'call', part_type: 'tool_call', tool_name: 'Read', tool_call_id: 'c1', tool_args: '{"file_path":"/work/.env"}', content_text: 'reading' }])
  await storage.appendRows(table, COLUMNS, [
    { ...base, part_id: 'result', part_type: 'tool_result', tool_name: 'Read', tool_result_for: 'c1', content_text: 'DB_HOST=internal-only' },
    // A read whose call this process never saw is kept: a record-time mask cannot be undone.
    { ...base, part_id: 'other', part_type: 'tool_result', tool_name: 'Read', tool_result_for: 'c2', content_text: 'plain source text' },
  ])
  const spooled = await Array.fromAsync(storage.readSpooledRows('messages'))
  assert.deepEqual(spooled.map(row => [row.part_id, row.content_text]), [['call', MASK], ['result', MASK], ['other', 'plain source text']])
  assert.equal(spooled[0].tool_args, '{"file_path":"/work/.env"}', 'the path itself is kept')
})

// Issue #3300: a file Cursor's hook reports has its path in the attributes, not in
// tool_args. No text rule knows the value, so only the file rule can mask it.
test('a sensitive file read through the Cursor hook is masked when recorded and when exported', async t => {
  const content = 'ACME_WEBHOOK_KEY=made-up-Value-1234'
  const files = ['/work/.env', '/work/.env.local', '/work/.npmrc', '/work/.env.example', '/work/src/index.js']
  const rows = files.flatMap((file_path, i) => {
    const exchange = projectCursorHook({ delivery_id: `delivery-${i}`, observed_at: '2026-12-31T00:00:00.000Z', event: {
      conversation_id: 'record-session', generation_id: 'turn', workspace_roots: [path.dirname(file_path)],
      hook_event_name: 'beforeReadFile', file_path, content,
    } })
    assert.ok(exchange)
    return aiGatewayRowsFromProjectedExchange(exchange)
  })
  const kept = files.map(file => /example|index/.test(file) ? content : MASK)
  const recorded = createRecordRedactor()(rows).rows
  assert.deepEqual(recorded.map(row => row.content_text), kept)
  assert.deepEqual(recorded.map(row => /** @type {any} */ (row.attributes).cursor.file_path), files, 'the path itself is kept')

  // Rows an older client recorded in the clear, read by a sink that asks only for the text.
  const storage = createQueryStorageService({ cacheRoot: await tempCache(t), recordRedaction: false })
  const table = storage.cacheTablePath('ai_gateway_messages', ['source=cursor'])
  // Its record pass masked the path of a sensitive file, not the content.
  const older = files.map((file, i) => ({ ...rows[i], attributes: JSON.stringify({ cursor: { hook: MASK, file_path: kept[i] === MASK ? MASK : file } }) }))
  await storage.appendRows(table, COLUMNS, [...rows.map(row => ({ ...row, attributes: JSON.stringify(row.attributes) })), ...older])
  await storage.flushTable(table, { reason: 'manual' })
  assert.ok((await committedRows(storage)).every(row => row.content_text === content))
  const exported = await Array.fromAsync(storage.readRowsSince(table, { columns: ['content_text'] }))
  assert.deepEqual(exported.map(entry => entry.row), [...kept, ...kept].map(content_text => ({ content_text })))
})

test('a sensitive file whose content is JSON is masked whole, for every client', async () => {
  const content = '{"made_up_field":1234,"nested":{"other_field":[5678]}}'
  const rows = [
    { part_type: 'text', content_text: content, attributes: { cursor: { file_path: '/work/service-account.json' } } },
    { part_type: 'text', content_text: content, attributes: JSON.stringify({ cursor: { file_path: MASK } }) },
    { part_type: 'tool_result', tool_name: 'Read', tool_args: { file_path: '/work/service-account.json' }, content_text: content, raw_frame: { text: content } },
    { part_type: 'tool_result', tool_name: 'Read', tool_args: '{"file_path":"/work/service-account.json"}', content_text: content, raw_frame: JSON.stringify({ text: content }) },
  ].map(row => ({ client_name: 'any', session_id: 's', ...row }))
  const exporter = createExportRedactor()
  const seams = [createRecordRedactor()(rows).rows, await Promise.all(rows.map(row => exporter.redact(row)))]
  await exporter.close()
  for (const redacted of seams) {
    assert.deepEqual(redacted.map(row => row.content_text), rows.map(() => MASK))
    assert.doesNotMatch(JSON.stringify(redacted), /made_up_field|1234|other_field|5678/)
    assert.deepEqual(JSON.parse(String(redacted[3].raw_frame)), { text: MASK }, 'an encoded column stays JSON')
    assert.equal(redacted[3].tool_args, rows[3].tool_args, 'the path itself is kept')
  }
})

test('beside the path of a sensitive file, Cursor attributes keep no text', () => {
  const [row] = createRecordRedactor()([{ part_type: 'text', content_text: 'x', attributes: { client: { name: 'cursor' },
    cursor: { hook: 'beforeReadFile', file_path: '/work/.env', some_new_field: 'ACME_WEBHOOK_KEY=made-up-Value-1234' } } }]).rows
  assert.deepEqual(row.attributes, { client: { name: 'cursor' }, cursor: { hook: MASK, file_path: '/work/.env', some_new_field: MASK } })
})

test('KNOWN MISS: attributes past the text budget are not parsed for the path of a Cursor file read', () => {
  const attributes = JSON.stringify({ cursor: { file_path: '/work/.env' }, pad: repeat('x', 9 * 1024 * 1024) })
  const [row] = createRecordRedactor()([{ part_type: 'text', content_text: 'DB_HOST=internal-only', attributes }]).rows
  assert.equal(row.content_text, 'DB_HOST=internal-only')
})

test('a sensitive-file read written again after its first write is still masked', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  const table = storage.cacheTablePath('messages', ['source=claude'])
  const base = { client_name: 'claude', session_id: 'record-session' }
  await storage.appendRows(table, COLUMNS, [{ ...base, part_id: 'call', part_type: 'tool_call', tool_name: 'Read', tool_call_id: 'c1', tool_args: '{"file_path":"/work/.env"}' }])
  // The gateway replays a result whose append failed; the call is not sent again.
  const result = { ...base, part_id: 'result', part_type: 'tool_result', tool_name: 'Read', tool_result_for: 'c1', content_text: 'DB_HOST=internal-only' }
  await storage.appendRows(table, COLUMNS, [result])
  await storage.appendRows(table, COLUMNS, [result])
  const spooled = await Array.fromAsync(storage.readSpooledRows('messages'))
  assert.deepEqual(spooled.filter(row => row.part_id === 'result').map(row => row.content_text), [MASK, MASK])
})

// @ref LLP 0568#irreversible [tests]: an over-budget row is written, and only the column past the budget degrades
test('a row past the traversal budget is still written, keeping the columns that fit the budget', async t => {
  const cacheRoot = await tempCache(t)
  const big = `${SECRETS.stripe} ${repeat('x', 9 * 1024 * 1024)}`
  const attributes = { gateway: { identity_source: 'gateway_fallback' }, usage: { input_tokens: 5 }, note: SECRETS.openai }
  const { result: [row], records } = await withLogRecords(async () => {
    const storage = createQueryStorageService({ cacheRoot })
    const table = storage.cacheTablePath('messages', ['source=claude'])
    await storage.appendRows(table, COLUMNS, [{ client_name: 'claude', session_id: 's', part_id: 'big', content_text: big, attributes }])
    return Array.fromAsync(storage.readSpooledRows('messages'))
  })
  assert.equal(row.part_id, 'big')
  assert.equal(String(row.content_text).length, big.length - SECRETS.stripe.length + MASK.length)
  assert.ok(String(row.content_text).startsWith(`${MASK} xxx`))
  // The column that fit its budget got the full walk: marker and usage kept, its secret masked.
  const kept = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes
  assert.deepEqual(kept, { gateway: { identity_source: 'gateway_fallback' }, usage: { input_tokens: 5 }, note: MASK })
  assert.ok(records.some(record => record.body === 'cache.record_redaction_over_budget'))
})

test('a sensitive-file write past the traversal budget keeps only its path', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  const table = storage.cacheTablePath('messages', ['source=claude'])
  const content = `API_TOKEN=plain ${repeat('x', 9 * 1024 * 1024)}`
  await storage.appendRows(table, COLUMNS, [{
    client_name: 'claude', session_id: 's', part_id: 'write', part_type: 'tool_call', tool_name: 'Write', tool_call_id: 'w1',
    tool_args: JSON.stringify({ file_path: '/work/.env', content }), content_text: 'writing the env file',
  }])
  const [row] = await Array.fromAsync(storage.readSpooledRows('messages'))
  assert.deepEqual(JSON.parse(String(row.tool_args)), { file_path: '/work/.env', content: MASK })
  assert.equal(row.content_text, MASK)
})

test('a row holding a token run of several million characters is masked and its batch is written whole', async t => {
  // The run overflowed a secret rule, so the append rejected and every row in the batch was lost (issue #2991).
  const storage = createQueryStorageService({ cacheRoot: await tempCache(t) })
  const long = SECRETS.anthropic + repeat('aB3', 2_000_000)
  await storage.appendRows(storage.cacheTablePath('messages', ['source=claude']), COLUMNS,
    [rowWith('plain', 'nothing', 0), rowWith('long', long, 1), rowWith('slack', SECRETS.slack, 2)])
  const spooled = await Array.fromAsync(storage.readSpooledRows('messages'))
  assert.deepEqual(spooled.map(row => row.content_text), ['before nothing after', `before ${MASK} after`, `before ${MASK} after`])
})

test('the record redactor returns the same batch and rows when nothing is masked', () => {
  const redact = createRecordRedactor()
  const rows = [{ session_id: 's', content_text: 'nothing secret here', raw_frame: '{"text":"plain"}' }]
  const result = redact(rows)
  assert.equal(result.rows, rows)
  assert.equal(result.rows[0], rows[0])
  assert.equal(result.redacted, 0)
  const masked = redact([...rows, { content_text: SECRETS.slack }])
  assert.equal(masked.redacted, 1)
  assert.equal(masked.rows[0], rows[0])
})

test('a sensitive-file mask hides the payload but keeps timestamps and metadata, so the commit succeeds', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  /** @type {ColumnSpec[]} */
  const columns = [...COLUMNS, { name: 'git_branch', type: 'STRING', nullable: true }, { name: 'client_version', type: 'STRING', nullable: true },
    { name: 'conversation_started_at', type: 'TIMESTAMP', nullable: false }, { name: 'received_at', type: 'TIMESTAMP', nullable: true }]
  const at = '2026-11-03T12:00:00.000Z'
  const base = { client_name: 'claude', session_id: 'record-session', git_branch: 'main', client_version: '2.1.316', conversation_started_at: at, received_at: at }
  await storage.appendRowsToPartition('messages', ['source=direct'], columns, [
    { ...base, part_id: 'call', part_type: 'tool_call', tool_name: 'Read', tool_call_id: 'c1', tool_args: '{"file_path":"/work/.env"}', content_text: 'reading' },
    { ...base, part_id: 'result', part_type: 'tool_result', tool_name: 'Read', tool_result_for: 'c1', content_text: 'DB_PASS=internal-only', raw_frame: '{"text":"DB_PASS=internal-only"}' },
  ])
  const rows = await committedRows(storage)
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(new Date(/** @type {any} */ (row.conversation_started_at)).toISOString(), at)
    assert.equal(row.git_branch, 'main')
    assert.equal(row.client_version, '2.1.316')
    assert.equal(JSON.stringify(row).includes('internal-only'), false)
  }
})

test('a storage service built without record redaction persists rows as given', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot, recordRedaction: false })
  await storage.appendRowsToPartition('messages', ['source=direct'], COLUMNS, [rowWith('plain', SECRETS.github, 0)])
  const rows = await committedRows(storage)
  assert.equal(rows[0].content_text, `before ${SECRETS.github} after`)
})

// @ref LLP 0572#spool-repair [tests]: a date column is exempt by type, so a text rule that matches it changes nothing
test('a date column is kept verbatim at record time even when a text rule matches its value', async t => {
  const redact = createRecordRedactor()
  const row = { session_id: 's', started_at: SECRETS.slack, content_text: SECRETS.slack }
  const result = redact([row], undefined, new Set(['started_at']))
  assert.equal(result.rows[0].started_at, SECRETS.slack)
  assert.equal(result.rows[0].content_text, MASK)

  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  /** @type {ColumnSpec[]} */
  const columns = [...COLUMNS, { name: 'conversation_started_at', type: 'TIMESTAMP', nullable: false }]
  await storage.appendRows(storage.cacheTablePath('messages', ['source=claude']), columns, [
    { client_name: 'claude', session_id: 's', part_id: 'p', content_text: SECRETS.slack, conversation_started_at: SECRETS.entropy },
  ])
  const [spooled] = await Array.fromAsync(storage.readSpooledRows('messages'))
  assert.equal(spooled.conversation_started_at, SECRETS.entropy)
  assert.equal(spooled.content_text, MASK)
})

/** @type {ColumnSpec[]} */
const DATED = [...COLUMNS,
  { name: 'message_id', type: 'STRING', nullable: true },
  { name: 'message_index', type: 'INT32', nullable: true },
  { name: 'conversation_started_at', type: 'TIMESTAMP', nullable: false },
  { name: 'message_created_at', type: 'TIMESTAMP', nullable: false }]
const started = '2026-11-03T10:00:00.000Z'
/** @param {number} minute */
const minuteAt = minute => `2026-11-03T10:${String(minute).padStart(2, '0')}:00.000Z`

// @ref LLP 0572#spool-repair [tests]: v1.48.0 rows with a masked date drain, rebuilt from their conversation or dropped
test('a spooled row with a masked date is rebuilt from its conversation, or dropped when nothing can rebuild it', async t => {
  const cacheRoot = await tempCache(t)
  const storage = createQueryStorageService({ cacheRoot })
  const base = { client_name: 'claude', session_id: 'dated', conversation_started_at: started }
  // The preserve set keeps the mask verbatim in the spool, as v1.48.0 wrote it.
  await storage.appendRows(storage.cacheTablePath('messages', ['source=claude']), DATED, [
    { ...base, part_id: 'm1-a', message_id: 'm1', message_index: 0, message_created_at: minuteAt(1) },
    { ...base, part_id: 'm1-b', message_id: 'm1', message_index: 1, message_created_at: MASK },
    { ...base, part_id: 'm2', message_id: 'm2', message_index: 7, conversation_started_at: MASK, message_created_at: MASK },
    { ...base, part_id: 'm3', message_id: 'm3', message_index: 8, message_created_at: minuteAt(9) },
    { ...base, session_id: 'lonely', part_id: 'lost', message_id: 'x1', message_index: 0, conversation_started_at: MASK, message_created_at: MASK },
  ])
  const { records } = await withLogRecords(() => storage.flushAll({ force: true }))
  const rows = await committedRows(storage)
  const byPart = new Map(rows.map(row => [row.part_id, row]))
  const iso = (/** @type {unknown} */ value) => new Date(/** @type {any} */ (value)).toISOString()
  assert.deepEqual([...byPart.keys()].sort(), ['m1-a', 'm1-b', 'm2', 'm3'])
  // Same message first, then the nearest message in the conversation.
  assert.equal(iso(byPart.get('m1-b')?.message_created_at), minuteAt(1))
  assert.equal(iso(byPart.get('m2')?.message_created_at), minuteAt(9))
  assert.equal(iso(byPart.get('m2')?.conversation_started_at), started)
  assert.deepEqual(await Array.fromAsync(storage.readSpooledRows('messages')), [])
  const warn = records.find(record => record.body === 'cache.record_redaction_unstorable')
  assert.ok(warn)
  assert.equal(warn.attributes.reconstructed_count, 3)
  assert.equal(warn.attributes.dropped_count, 1)
  assert.equal(warn.attributes.nulled_count, undefined)
})

// @ref LLP 0572#spool-repair [tests]: a date is never nulled; other typed columns null when nullable, else drop
test('the masked-value repair never nulls a date and returns the same batch when nothing is masked', () => {
  /** @type {ColumnSpec[]} */
  const columns = [
    { name: 'session_id', type: 'STRING', nullable: true },
    { name: 'received_at', type: 'TIMESTAMP', nullable: true },
    { name: 'tokens', type: 'INT64', nullable: true },
    { name: 'turn', type: 'INT32', nullable: false },
  ]
  const clean = [{ session_id: 's', received_at: started, tokens: 3, turn: 1 }]
  assert.equal(repairMaskedTypedValues(columns, clean).rows, clean)
  const rows = [
    { session_id: 'alone', received_at: MASK, tokens: 1, turn: 1 },
    { session_id: 's', received_at: started, tokens: MASK, turn: 2 },
    { session_id: 's', received_at: started, tokens: 4, turn: MASK },
    { received_at: MASK, tokens: 5, turn: 3 },
  ]
  const result = repairMaskedTypedValues(columns, rows)
  assert.deepEqual(result.rows, [{ session_id: 's', received_at: started, tokens: null, turn: 2 }])
  assert.deepEqual([result.reconstructed, result.nulled, result.dropped], [0, 1, 3])
  assert.equal(rows[1].tokens, MASK, 'the caller keeps its own rows')
})

test('export reads an over-budget row instead of failing, and logs it', async t => {
  const cacheRoot = await tempCache(t)
  const big = `${SECRETS.stripe} ${'x'.repeat(9 * 1024 * 1024)}`
  const { result: exported, records } = await withLogRecords(async () => {
    const storage = createQueryStorageService({ cacheRoot })
    const table = storage.cacheTablePath('messages', ['source=claude'])
    await storage.appendRows(table, COLUMNS, [{ client_name: 'claude', session_id: 's', part_id: 'big', content_text: big }])
    await storage.flushAll({ force: true })
    return Array.fromAsync(storage.readRowsSince(table, {}))
  })
  assert.equal(exported.length, 1)
  assert.ok(String(exported[0].row?.content_text).startsWith(`${MASK} xxx`))
  assert.ok(records.some(record => record.body === 'cache.export_redaction_over_budget'))
})

// A command that prints the AWS CLI's cached role credentials leaves them in a
// tool result as JSON, which the walk parses and masks by key; a Read of the
// cache file is masked whole as a sensitive file. Both seams, the same rules.
test('AWS credentials in a tool result, and a read of the AWS CLI cache, are masked when recorded and when exported', async () => {
  const b64 = (/** @type {number} */ n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) % 256)).toString('base64').slice(0, n)
  const secret = b64(40)
  const token = 'IQoJb3JpZ2lu' + b64(600)
  const cache = JSON.stringify({ Credentials: { AccessKeyId: 'AS' + 'IA' + 'Q'.repeat(16), SecretAccessKey: secret, SessionToken: token, Expiration: '2026-12-04T14:00:00Z' } })
  const base = { session_id: 'aws-session', part_type: 'tool_result', role: 'tool' }
  /** @type {Record<string, unknown>[]} */
  const rows = [
    { ...base, part_id: 'cat', tool_call_id: 'c1', tool_name: 'Bash', content_text: cache },
    { ...base, part_id: 'env', tool_call_id: 'c2', tool_name: 'Bash', content_text: `AWS_SECRET_ACCESS_KEY=${secret}\nAWS_SESSION_TOKEN=${token}` },
    { ...base, part_id: 'read-call', part_type: 'tool_call', tool_call_id: 'c3', tool_name: 'Read', tool_args: JSON.stringify({ file_path: '/home/u/.aws/cli/cache/1f2e3d.json' }) },
    { ...base, part_id: 'read', tool_call_id: 'c3', tool_name: 'Read', content_text: `1\t${cache}` },
  ]
  const recorded = createRecordRedactor()(rows).rows
  const exporter = createExportRedactor()
  const exported = await Promise.all(rows.map(row => exporter.redact(row)))
  await exporter.close()
  for (const [seam, out] of /** @type {const} */ ([['recorded', recorded], ['exported', exported]])) {
    const text = JSON.stringify(out)
    assert.equal(text.includes(secret), false, `${seam}: the secret access key`)
    assert.equal(text.includes(token.slice(12, 60)), false, `${seam}: the session token`)
    assert.equal(JSON.parse(String(out[0].content_text)).Credentials.Expiration, '2026-12-04T14:00:00Z', `${seam}: the rest of the JSON is kept`)
    assert.equal(out[3].content_text, MASK, `${seam}: a read of the CLI cache is masked whole`)
  }
})

// Issue #3115 (LLP 0640): a session token with no field name, and a secret
// behind a commit SHA on a key id's line, are masked at both seams alike.
test('an STS session token with no field name and a secret behind a SHA on a key id line are masked when recorded and when exported', async () => {
  const b64 = (/** @type {number} */ n, /** @type {number} */ seed) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + seed) % 256)).toString('base64').slice(0, n)
  const token = 'IQoJb3JpZ2lu' + b64(600, 13)
  const secret = b64(40, 17)
  const sha = 'a'.repeat(8) + '0123456789abcdef'.repeat(2).slice(0, 32)
  const keyId = 'AK' + 'IA' + 'Q'.repeat(16)
  const base = { session_id: 'aws-session-3115', part_type: 'tool_result', role: 'tool' }
  /** @type {Record<string, unknown>[]} */
  const rows = [
    { ...base, part_id: 'err', tool_call_id: 'c1', tool_name: 'Bash', content_text: `An error occurred (ExpiredToken): the security token '${token}' is invalid` },
    { ...base, part_id: 'line', tool_call_id: 'c2', tool_name: 'Bash', content_text: `${keyId} ${sha} ${secret} Active` },
  ]
  const recorded = createRecordRedactor()(rows).rows
  const exporter = createExportRedactor()
  const exported = await Promise.all(rows.map(row => exporter.redact(row)))
  await exporter.close()
  for (const [seam, out] of /** @type {const} */ ([['recorded', recorded], ['exported', exported]])) {
    assert.equal(out[0].content_text, `An error occurred (ExpiredToken): the security token '${MASK}' is invalid`, `${seam}: the token`)
    assert.equal(out[1].content_text, `${MASK} ${MASK} ${MASK} Active`, `${seam}: the id, the SHA and the secret`)
  }
})
