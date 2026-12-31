// @ts-check

// The `is_user_input` column (LLP 0642): input from whoever drives the harness.
// One function of the stored row decides it, at settlement and in the
// maintenance backfill of partitions written before the column.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { maintainCache } from '../../src/core/cache/maintenance.js'
import { appendRowsToSourceTable, readCursorSync, writeCursor } from '../../src/core/cache/partition.js'
import { readRowsFromTable, deleteMatchingRows } from '../../src/core/cache/iceberg/store.js'
import { createQueryStorageService } from '../../src/core/cache/storage.js'
import { aiGatewayDatasetRegistration } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { deriveIsUserInput } from '../../hypaware-core/plugins-workspace/ai-gateway/src/is_user_input.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'

/**
 * @import { ColumnSpec, DatasetColumnBackfill, DatasetSettleContext } from '../../hypaware-plugin-kernel-types.js'
 */

const registration = aiGatewayDatasetRegistration()
const declaration = /** @type {NonNullable<typeof registration.cachePartitioning>} */ (registration.cachePartitioning)
const backfill = /** @type {DatasetColumnBackfill} */ (registration.columnBackfill)

/** A user-role text part, with whatever the case changes. @param {Record<string, unknown>} [fields] */
const userText = (fields) => ({ role: 'user', part_type: 'text', part_index: 0, ...fields })

/** A Claude row read from its transcript by a client that marks its turns. @param {Record<string, unknown>} [claude] */
const claudeLine = (claude) => userText({
  client_name: 'claude', client_version: '2.1.337', provider_uuid: 'u-1',
  attributes: { gateway: { source: 'backfill' }, ...claude ? { claude } : {} },
})

test('a row that cannot be the driver input is false on every client', () => {
  assert.equal(deriveIsUserInput({ role: 'assistant', part_type: 'text' }), false)
  assert.equal(deriveIsUserInput({ role: 'system', part_type: 'text' }), false)
  assert.equal(deriveIsUserInput(userText({ part_type: 'tool_result' })), false)
  assert.equal(deriveIsUserInput(userText({ is_sidechain: true, is_user_input: true })), false, 'a subagent prompt, whatever the adapter said')
  assert.equal(deriveIsUserInput(userText({ is_compact_summary: true })), false)
})

test('user text with no marker is unknown, not false', () => {
  assert.equal(deriveIsUserInput(userText()), null)
  assert.equal(deriveIsUserInput(userText({ client_name: 'cursor', attributes: { gateway: { source: 'backfill' } } })), null)
  assert.equal(deriveIsUserInput(userText({ attributes: '{not json' })), null)
})

test('an adapter-supplied value is kept', () => {
  assert.equal(deriveIsUserInput(userText({ is_user_input: true })), true)
  assert.equal(deriveIsUserInput(userText({ is_user_input: false })), false)
})

test('Claude: origin decides, prompt source only without it', () => {
  assert.equal(deriveIsUserInput(claudeLine({ origin: { kind: 'human' }, prompt_source: 'typed' })), true)
  assert.equal(deriveIsUserInput(claudeLine({ origin: { kind: 'human' }, prompt_source: 'sdk' })), true)
  assert.equal(deriveIsUserInput(claudeLine({ origin: { kind: 'task-notification' }, prompt_source: 'system' })), false)
  assert.equal(deriveIsUserInput(claudeLine({ origin: { kind: 'peer' } })), false)
  assert.equal(deriveIsUserInput(claudeLine({ origin: { kind: 'coordinator' } })), false)
  for (const source of ['typed', 'queued', 'suggestion_accepted', 'sdk']) {
    assert.equal(deriveIsUserInput(claudeLine({ prompt_source: source })), true, source)
  }
  assert.equal(deriveIsUserInput(claudeLine({ prompt_source: 'system' })), false)
  assert.equal(deriveIsUserInput(claudeLine({ prompt_source: 'something_new' })), null)
  // Attributes read back from storage arrive as a JSON string.
  assert.equal(deriveIsUserInput(userText({ attributes: JSON.stringify({ claude: { origin: { kind: 'human' } } }) })), true)
})

test('Claude: an unmarked transcript line from a marking client is false, any other is unknown', () => {
  assert.equal(deriveIsUserInput(claudeLine()), false)
  assert.equal(deriveIsUserInput(claudeLine({ tool_use_result: {} })), false)
  assert.equal(deriveIsUserInput({ ...claudeLine(), client_version: '2.1.240' }), null, 'older than the marker')
  assert.equal(deriveIsUserInput({ ...claudeLine(), client_version: '2.1.241' }), false)
  assert.equal(deriveIsUserInput({ ...claudeLine(), client_version: '3.0.0' }), false)
  assert.equal(deriveIsUserInput({ ...claudeLine(), client_version: undefined }), null)
  assert.equal(deriveIsUserInput({ ...claudeLine(), provider_uuid: undefined }), null, 'never matched to a line')
  assert.equal(deriveIsUserInput({ ...claudeLine(), attributes: { gateway: { source: 'otel' } } }), null, 'the OTEL event carries no marker')
  assert.equal(deriveIsUserInput({ ...claudeLine(), attributes: { gateway: { identity_source: 'gateway_fallback' } } }), null, 'still waiting on its line')
})

test('Codex: a message holding any user content kind is user input, every part of it', () => {
  // A thread with a driver; the thread type rule is the next test.
  const codex = (/** @type {unknown[]} */ kinds, partIndex = 0) => userText({ client_name: 'codex', user_type: 'user', part_index: partIndex, attributes: { codex: { content_item_kinds: kinds } } })
  assert.equal(deriveIsUserInput(codex(['user.text'])), true)
  assert.equal(deriveIsUserInput(codex(['user.image', 'user.text'], 1)), true)
  assert.equal(deriveIsUserInput(codex(['user.text', 'user.text'], 5)), true)
  assert.equal(deriveIsUserInput(codex(['agents_md.instructions', 'environments.environment_context'], 1)), false)
  assert.equal(deriveIsUserInput(codex(['shell.user_command'])), false)
  assert.equal(deriveIsUserInput(codex(['unknown'])), null)
  assert.equal(deriveIsUserInput(codex(['unknown', 'environments.environment_context'])), null, 'the unknown block may be the prompt')
  assert.equal(deriveIsUserInput(codex(['unknown', 'user.text'])), true)
  assert.equal(deriveIsUserInput(codex([], 0)), null)
  assert.equal(deriveIsUserInput(codex([42])), null)
  // The projectors drop image and empty blocks but store the whole list, so
  // a part's index does not name its label. With the image dropped, the
  // context is part 0 and the prompt part 1: both read true, neither swaps.
  const shifted = ['user.image', 'environments.environment_context', 'user.text']
  assert.equal(deriveIsUserInput(codex(shifted, 0)), true)
  assert.equal(deriveIsUserInput(codex(shifted, 1)), true)
  assert.equal(deriveIsUserInput(codex(['environments.environment_context', 'user.text'], 0)), true)
  // The approval reviewer's thread is fed agent history under the same label.
  assert.equal(deriveIsUserInput({ ...codex(['user.text', 'user.text'], 1), user_type: 'guardian_review' }), false)
  assert.equal(deriveIsUserInput(userText({ client_name: 'codex', user_type: 'guardian_review' })), false, 'with no kinds list either')
  assert.equal(deriveIsUserInput({ ...codex(['user.text']), user_type: 'user' }), true)
})

test('Codex: only a thread with a driver can hold their input (issue #3172)', () => {
  const thread = (/** @type {string | undefined} */ userType, kinds = ['user.text']) => userText({
    client_name: 'codex', ...userType === undefined ? {} : { user_type: userType }, attributes: { codex: { content_item_kinds: kinds } },
  })
  assert.equal(deriveIsUserInput(thread('user')), true, 'user keeps the content kinds result')
  assert.equal(deriveIsUserInput(thread('user', ['agents_md.instructions'])), false, 'user keeps the content kinds result')
  assert.equal(deriveIsUserInput(thread('agent_created_thread')), true, 'a handoff thread is driven like a user thread')
  assert.equal(deriveIsUserInput(thread('agent_created_thread', ['environments.environment_context'])), false, 'its context is still not input')
  assert.equal(deriveIsUserInput(thread('thread_title')), false)
  assert.equal(deriveIsUserInput(thread('some_type_codex_adds_later')), false)
  assert.equal(deriveIsUserInput(thread('chatgpt_handoff')), null, 'not known who wrote it')
  assert.equal(deriveIsUserInput(thread(undefined)), null, 'no thread type: no guess')
  assert.equal(deriveIsUserInput(thread('guardian_review')), false)
  assert.equal(deriveIsUserInput({ ...thread('user'), is_sidechain: true }), false)
})

test('settlement decides is_user_input for every row', async () => {
  const settle = /** @type {NonNullable<typeof registration.settleBatch>} */ (registration.settleBatch)
  const base = { session_id: 's', client_name: 'codex', conversation_source: 'codex', provider: 'openai', user_type: 'user', part_type: 'text', part_index: 0 }
  const out = await settle([
    { ...base, role: 'assistant', attributes: { other: 1 } },
    { ...base, role: 'user', attributes: { codex: { content_item_kinds: ['user.text'] } } },
    { ...base, role: 'user', attributes: { codex: { content_item_kinds: ['agents_md.instructions'] } } },
    { ...base, role: 'user', attributes: { other: 1 } },
  ], /** @type {DatasetSettleContext} */ ({ storage: /** @type {any} */ ({}) }))
  assert.deepEqual(out.map((r) => r.is_user_input), [false, true, false, null])
})

test('the row builder carries an adapter-supplied is_user_input to the row', () => {
  const rows = aiGatewayRowsFromProjectedExchange({
    provider: 'unknown', session_id: 's', client_name: 'pi',
    messages: [
      { role: 'user', content: 'do the thing', is_user_input: true },
      { role: 'user', content: 'injected context', is_user_input: false },
      { role: 'user', content: 'no marker' },
    ],
  })
  assert.deepEqual(rows.map((r) => r.is_user_input ?? null), [true, false, null])
})

/** The columns a partition written before the column has. */
/** @type {ColumnSpec[]} */
const OLD_COLUMNS = [
  { name: 'session_id', type: 'STRING', nullable: false },
  { name: 'message_id', type: 'STRING', nullable: true },
  { name: 'part_id', type: 'STRING', nullable: true },
  { name: 'part_index', type: 'INT32', nullable: true },
  { name: 'part_type', type: 'STRING', nullable: true },
  { name: 'request_id', type: 'STRING', nullable: true },
  { name: 'provider', type: 'STRING', nullable: true },
  { name: 'role', type: 'STRING', nullable: true },
  { name: 'client_name', type: 'STRING', nullable: true },
  { name: 'client_version', type: 'STRING', nullable: true },
  { name: 'provider_uuid', type: 'STRING', nullable: true },
  { name: 'is_sidechain', type: 'BOOLEAN', nullable: true },
  { name: 'raw_frame', type: 'JSON', nullable: true },
  { name: 'attributes', type: 'JSON', nullable: true },
  // The token columns are already there: only `is_user_input` makes this partition due.
  ...backfill.columns.filter((column) => column.name !== 'is_user_input'),
  { name: 'date', type: 'STRING', nullable: false },
]

test('maintenance fills is_user_input into a partition written before it, once', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-is-user-input-backfill-'))
  try {
    /** @param {string} id @param {Record<string, unknown>} fields */
    const row = (id, fields) => ({
      session_id: 's1', message_id: id, part_id: `${id}#0`, part_index: 0, part_type: 'text', request_id: null,
      provider: 'anthropic', role: 'user', client_name: 'claude', client_version: '2.1.337', provider_uuid: id,
      is_sidechain: false, raw_frame: null, attributes: { gateway: { source: 'backfill' } }, date: '2026-11-20', ...fields,
    })
    await appendRowsToSourceTable(cacheRoot, 'ai_gateway_messages', ['source=claude'], OLD_COLUMNS, [
      row('typed', { attributes: { gateway: { source: 'backfill' }, claude: { origin: { kind: 'human' }, prompt_source: 'typed' } } }),
      row('notified', { attributes: { gateway: { source: 'backfill' }, claude: { origin: { kind: 'task-notification' } } } }),
      row('skill-body', {}),
      row('old-client', { client_version: '2.1.100' }),
      row('subagent', { is_sidechain: true }),
      row('answer', { role: 'assistant' }),
      row('result', { part_type: 'tool_result' }),
    ], { declaration })

    const run = () => maintainCache({ cacheRoot, compactOnly: true, getDeclaration: () => declaration, getColumnBackfill: () => backfill })
    const report = await run()
    assert.equal(report.partitions[0].backfilled, true)

    const dir = path.join(cacheRoot, 'datasets', 'ai_gateway_messages', 'source=claude')
    const rows = await readRowsFromTable(path.join(dir, readCursorSync(dir).tableDir ?? 'table'))
    assert.deepEqual(
      Object.fromEntries(rows.map((r) => [r.message_id, r.is_user_input ?? null])),
      { typed: true, notified: false, 'skill-body': false, 'old-client': null, subagent: false, answer: false, result: false }
    )

    const second = await run()
    assert.equal(second.totalCompacted, 0)
    assert.equal(second.partitions[0].backfilled, undefined)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a classification-only migration preserves prior usage carriers and skips the usage observe pass on a proved snapshot', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-input-only-'))
  try {
    const columns = [...OLD_COLUMNS, { name: '_hyp_cache_row_id', type: /** @type {const} */ ('STRING'), nullable: true }]
    const base = { session_id: 's1', part_index: 0, part_type: 'text', request_id: 'r1', provider: 'anthropic', role: 'assistant', client_name: 'claude', client_version: '2.1.337', date: '2026-11-20' }
    const shared = { usage: { output_tokens: 40, input_tokens: 2 } }
    // The already-settled carrier need not be the first of two tied copies.
    // Recomputing the group would move the credit; preserve it byte-for-byte.
    await appendRowsToSourceTable(cacheRoot, 'ai_gateway_messages', ['source=claude'], columns, [
      { ...base, message_id:'a', part_id:'a#0', _hyp_cache_row_id:'hash-a', attributes:shared, output_tokens:null, input_tokens:null },
      { ...base, message_id:'b', part_id:'b#0', _hyp_cache_row_id:'hash-b', attributes:shared, output_tokens:40, input_tokens:2 },
    ], { declaration })
    let full = 0, observed = 0
    const wrapped = { ...backfill, createPass() { full++; const pass=backfill.createPass(); return {...pass, observe(row){observed++;pass.observe(row)} } } }
    const report = await maintainCache({cacheRoot,compactOnly:true,getDeclaration:()=>declaration,getColumnBackfill:()=>wrapped})
    assert.equal(report.totalFailed,0);assert.equal(report.partitions[0].backfilled,true)
    assert.equal(full,0);assert.equal(observed,0)
    const dir = path.join(cacheRoot,'datasets','ai_gateway_messages','source=claude')
    const rows = await readRowsFromTable(path.join(dir,readCursorSync(dir).tableDir??'table'))
    assert.deepEqual(Object.fromEntries(rows.map(r=>[r.message_id,[r.output_tokens==null?null:Number(r.output_tokens),r.input_tokens==null?null:Number(r.input_tokens),r.is_user_input]])),{a:[null,null,false],b:[40,2,false]})
    const second=await maintainCache({cacheRoot,compactOnly:true,getDeclaration:()=>declaration,getColumnBackfill:()=>wrapped});assert.equal(second.totalCompacted,0)
  } finally { await fs.rm(cacheRoot,{recursive:true,force:true}) }
})

test('a duplicate cache identity retains the full observation and dedup path', async () => {
  const cacheRoot=await fs.mkdtemp(path.join(os.tmpdir(),'hyp-input-duplicate-'))
  try {
    const columns=[...OLD_COLUMNS,{name:'_hyp_cache_row_id',type:/** @type {const} */ ('STRING'),nullable:true}]
    const row={session_id:'s1',message_id:'a',part_id:'a#0',part_index:0,part_type:'text',request_id:'r1',provider:'anthropic',role:'assistant',client_name:'claude',client_version:'2.1.337',date:'2026-11-20',_hyp_cache_row_id:'same',attributes:{usage:{output_tokens:40}},output_tokens:40}
    await appendRowsToSourceTable(cacheRoot,'ai_gateway_messages',['source=claude'],columns,[row,{...row}],{declaration})
    let full=0,observed=0
    const wrapped={...backfill,createPass(){full++;const pass=backfill.createPass();return {...pass,observe(r){observed++;pass.observe(r)}}}}
    const report=await maintainCache({cacheRoot,compactOnly:true,getDeclaration:()=>declaration,getColumnBackfill:()=>wrapped});assert.equal(report.totalFailed,0);assert.equal(full,1);assert.equal(observed,2)
    const dir=path.join(cacheRoot,'datasets','ai_gateway_messages','source=claude');const rows=await readRowsFromTable(path.join(dir,readCursorSync(dir).tableDir??'table'));assert.equal(rows.length,1);assert.equal(Number(rows[0].output_tokens),40)
  } finally {await fs.rm(cacheRoot,{recursive:true,force:true})}
})

test('a stale zero-fallback cursor does not bypass the full resettle/usage pass', async () => {
  const cacheRoot=await fs.mkdtemp(path.join(os.tmpdir(),'hyp-input-stale-fallback-'))
  try {
    const base={session_id:'s1',message_id:'a',part_id:'a#0',part_index:0,part_type:'text',request_id:'r1',provider:'anthropic',role:'assistant',client_name:'claude',client_version:'2.1.337',date:'2026-11-20',attributes:{gateway:{identity_source:'gateway_fallback'},usage:{output_tokens:40}},output_tokens:40}
    await appendRowsToSourceTable(cacheRoot,'ai_gateway_messages',['source=claude'],OLD_COLUMNS,[base],{declaration})
    const dir=path.join(cacheRoot,'datasets','ai_gateway_messages','source=claude');await writeCursor(dir,{...readCursorSync(dir),pendingFallbacks:0})
    let full=0,observations=0,settled=0
    const wrapped={...backfill,createPass(){full++;const p=backfill.createPass();return{...p,observe(row){observations++;p.observe(row)}}}}
    const storage=createQueryStorageService({cacheRoot,getDeclaration:()=>declaration})
    const report=await maintainCache({cacheRoot,compactOnly:true,getDeclaration:()=>declaration,getColumnBackfill:()=>wrapped,storage,getSettleHook:()=>async(rows)=>{settled+=rows.length;return rows}})
    assert.equal(report.totalFailed,0);assert.equal(full,1);assert.equal(observations,1);assert.equal(settled,1);assert.equal(readCursorSync(dir).pendingFallbacks,1)
  } finally {await fs.rm(cacheRoot,{recursive:true,force:true})}
})

test('an input migration with deletion files keeps the full observe pass and never resurrects a deleted row', async () => {
  const cacheRoot=await fs.mkdtemp(path.join(os.tmpdir(),'hyp-input-deleted-'))
  try {
    const base={session_id:'s1',part_index:0,part_type:'text',request_id:'r1',provider:'anthropic',role:'assistant',client_name:'claude',client_version:'2.1.337',date:'2026-11-20',attributes:{usage:{output_tokens:40}}}
    await appendRowsToSourceTable(cacheRoot,'ai_gateway_messages',['source=claude'],OLD_COLUMNS,[{...base,message_id:'a',part_id:'a#0',output_tokens:null},{...base,message_id:'b',part_id:'b#0',output_tokens:40}],{declaration})
    const dir=path.join(cacheRoot,'datasets','ai_gateway_messages','source=claude');await deleteMatchingRows(path.join(dir,readCursorSync(dir).tableDir??'table'),r=>r.message_id==='b',{columns:['message_id']})
    let full=0;const wrapped={...backfill,createPass(){full++;return backfill.createPass()}};
    const report=await maintainCache({cacheRoot,compactOnly:true,getDeclaration:()=>declaration,getColumnBackfill:()=>wrapped});assert.equal(report.totalFailed,0);assert.equal(full,1)
    const rows=await readRowsFromTable(path.join(dir,readCursorSync(dir).tableDir??'table'));assert.equal(rows.length,1);assert.equal(rows[0].message_id,'a');assert.equal(Number(rows[0].output_tokens),40)
  } finally {await fs.rm(cacheRoot,{recursive:true,force:true})}
})
