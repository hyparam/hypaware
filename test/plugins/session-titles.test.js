// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createCodexBackfillProvider } from '../../hypaware-core/plugins-workspace/codex/src/backfill.js'
import { createClaudeBackfillProvider } from '../../hypaware-core/plugins-workspace/claude/src/backfill.js'
import { readCodexSessionTitles, readCodexTitleDatabase } from '../../hypaware-core/plugins-workspace/codex/src/session_titles.js'
import { aiGatewayBackfillMaterializer } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { projectOpenCodeSnapshot } from '../../hypaware-core/plugins-workspace/opencode/src/projector.js'
import { createOpenCodeBackfillProvider } from '../../hypaware-core/plugins-workspace/opencode/src/backfill.js'
import { projectCloudHistory } from '../../hypaware-core/plugins-workspace/codex-cloud/src/cloud.js'
import { aiGatewayRowsFromProjectedExchange, createAiGatewayConversationState } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { captureSessionTitle } from '../../src/core/backfill/session_title.js'

const at = '2026-10-20T10:00:00.000Z'

/** @param {any} provider */
async function scan(provider) {
  const logs = []
  const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [level, (/** @type {string} */ event, /** @type {any} */ fields) => logs.push({ event, fields })]))
  const ctx = /** @type {any} */ ({ env: {}, dryRun: false, sweep: true, log, storage: {}, cacheRoot: '/unused' })
  const rows = []
  for await (const item of provider.run(ctx)) {
    if (item.type !== 'event') rows.push(...await aiGatewayBackfillMaterializer().materialize(item, ctx))
  }
  return { rows, logs }
}

/** @param {any[]} rows */
function metadata(rows) { return rows.filter(row => row.part_type === 'session_metadata') }

test('Codex captures a late title and renames without any rollout change; unchanged scans stay cheap', async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-titles-codex-'))
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }))
  const root = path.join(homeDir, '.codex')
  await fs.mkdir(path.join(root, 'sessions'), { recursive: true })
  const file = path.join(root, 'sessions', 'rollout-title.jsonl')
  await fs.writeFile(file, [
    { type: 'session_meta', payload: { id: 'thread-1', cwd: '/work/repo', timestamp: at } },
    { type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  const provider = createCodexBackfillProvider({ homeDir })
  assert.equal(metadata((await scan(provider)).rows).length, 0)
  const identities = []
  for (const [index, title] of ['Zulu', 'Alpha', 'Zulu'].entries()) {
    await fs.appendFile(path.join(root, 'session_index.jsonl'), JSON.stringify({
      id: 'thread-1', thread_name: title, updated_at: `2026-10-2${index + 1}T10:00:00Z`,
    }) + '\n')
    const { rows, logs } = await scan(provider)
    const [update] = metadata(rows)
    assert.equal(update.attributes.session.title, title)
    assert.equal(update.message_created_at, at, 'renaming does not change activity')
    assert.equal(rows.filter(row => row.part_type !== 'session_metadata').length, 1)
    identities.push(update.part_id)
    assert.equal(logs.some(row => row.fields?.title_captured === true), true)
    const unchanged = await scan(provider)
    assert.equal(unchanged.rows.length, 0)
    assert.equal(unchanged.logs.find(row => row.event === 'codex.backfill.scan_complete')?.fields.files_read, 0)
  }
  assert.equal(new Set(identities).size, 3, 'renaming back to an earlier title is a new revision')
  assert.equal((await fs.stat(file)).size > 0, true)
})

test('Claude preserves generated names, prefers explicit renames, and retries stable native revisions', async t => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-titles-claude-'))
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }))
  const root = path.join(homeDir, '.claude', 'projects', 'repo')
  await fs.mkdir(root, { recursive: true })
  const file = path.join(root, 'session-1.jsonl')
  await fs.writeFile(file, JSON.stringify({ sessionId: 'session-1', uuid: 'msg-1', cwd: '/work/repo',
    type: 'user', timestamp: at, message: { role: 'user', content: 'hello' } }) + '\n')
  const provider = createClaudeBackfillProvider({ homeDir, stateFile: path.join(homeDir, 'context.jsonl'), deriveRepo: async () => ({}) })
  assert.equal(metadata((await scan(provider)).rows).length, 0)
  const identities = []
  for (const [index, title] of ['Generated', 'Renamed', 'Generated'].entries()) {
    await fs.appendFile(file, JSON.stringify(index === 0
      ? { type: 'ai-title', aiTitle: title, sessionId: 'session-1' }
      : { type: 'custom-title', customTitle: title, sessionId: 'session-1' }) + '\n')
    // Native title records have no timestamp; make the observation time explicit.
    const time = new Date(`2026-10-2${index + 1}T10:00:00Z`)
    await fs.utimes(file, time, time)
    const { rows } = await scan(provider)
    const [update] = metadata(rows)
    assert.equal(update.attributes.session.title, title)
    assert.equal(update.message_created_at, at)
    identities.push(update.part_id)
  }
  await fs.appendFile(file, JSON.stringify({ type: 'ai-title', aiTitle: 'Background replacement', sessionId: 'session-1' }) + '\n')
  const [preserved] = metadata((await scan(provider)).rows)
  assert.equal(preserved.attributes.session.title, 'Generated', 'a generated title cannot overwrite a custom name')
  assert.equal(preserved.part_id, identities.at(-1), 'same native title revision deduplicates on replay')
  assert.equal(new Set(identities).size, 3)
})

test('title index rejects oversized metadata and ignores malformed, incomplete, or older revisions', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-title-index-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session_index.jsonl')
  await fs.writeFile(file, [
    '{broken',
    JSON.stringify({ id: 'one', thread_name: 'Current', updated_at: '2026-10-22T00:00:00Z' }),
    JSON.stringify({ id: 'one', thread_name: 'Stale', updated_at: '2026-10-21T00:00:00Z' }),
    JSON.stringify({ id: 'two', thread_name: 'Incomplete', updated_at: '2026-10-23T00:00:00Z' }),
  ].join('\n'))
  const names = await readCodexSessionTitles(file)
  assert.equal(names.get('one')?.title, 'Current')
  assert.equal(names.has('two'), false)
  await fs.truncate(file, 8 * 1024 * 1024 + 1)
  await assert.rejects(readCodexSessionTitles(file), /title_index_budget/)
})

test('OpenCode and Codex cloud names use the same durable title contract', () => {
  const open = projectOpenCodeSnapshot({ info: { id: 'open-1', directory: '/repo', title: 'OpenCode name',
    time: { created: Date.parse(at), updated: Date.parse(at) + 1000 } },
  messages: [{ info: { id: 'message-1', role: 'user', time: { created: Date.parse(at) } }, parts: [{ id: 'part-1', type: 'text', text: 'hello' }] }] })
  assert.equal((/** @type {any} */ (open?.messages.at(-1)?.attributes?.session))?.title, 'OpenCode name')
  assert.equal((/** @type {any} */ (open?.messages.at(-1)?.content))[0].type, 'session_metadata')
  const cloud = projectCloudHistory({ thread: { id: 'cloud-1', name: 'Cloud name', originator: 'codex_cloud',
    createdAt: Date.parse(at) / 1000, updatedAt: Date.parse(at) / 1000 + 1 },
  items: [{ completedAtMs: Date.parse(at), item: { id: 'cloud-message-1', type: 'agentMessage', text: 'done' } }] })
  assert.equal((/** @type {any} */ (cloud.exchange.messages.at(-1)?.attributes?.session))?.title, 'Cloud name')
  const rows = aiGatewayRowsFromProjectedExchange(cloud.exchange, /** @type {any} */ ({ gatewayId: 'test', tsStart: at }))
  assert.equal(metadata(rows).length, 1)
})

test('Codex Desktop-only generated names are read from name without recording prompt previews', async t => {
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { t.skip('node:sqlite unavailable'); return }
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-title-db-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const file = path.join(home, 'state_9.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE threads (id TEXT, name TEXT, title TEXT, updated_at INTEGER, updated_at_ms INTEGER)')
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run('desktop-1', 'Generated desktop name', 'Private opening prompt', 1, Date.parse(at))
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run('unnamed', null, 'Another private prompt', 1, Date.parse(at))
  db.close()
  const before = await fs.readFile(file)
  const names = await readCodexTitleDatabase(home)
  assert.deepEqual([...names], [['desktop-1', { title: 'Generated desktop name', updatedAt: at }]])
  assert.deepEqual(await fs.readFile(file), before, 'the source database stays read-only')
})

test('Codex Desktop activity that moves updated_at under one name writes one title row; a rename and a rename back each write one (#3068)', async t => {
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { t.skip('node:sqlite unavailable'); return }
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-titles-activity-'))
  /** @type {any} */
  let db
  // One hook, so the database is closed before its directory is removed: Windows will not delete an open file.
  t.after(async () => {
    db?.close()
    await fs.rm(homeDir, { recursive: true, force: true })
  })
  const root = path.join(homeDir, '.codex')
  await fs.mkdir(path.join(root, 'sessions'), { recursive: true })
  const rollout = path.join(root, 'sessions', 'rollout-activity.jsonl')
  const userLine = (/** @type {number} */ n) => JSON.stringify({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `turn ${n}` }] } }) + '\n'
  await fs.writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id: 'thread-a', cwd: '/work/repo', timestamp: at } }) + '\n' + userLine(0))
  db = new DatabaseSync(path.join(root, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads (id TEXT, name TEXT, title TEXT, updated_at INTEGER, updated_at_ms INTEGER)')
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run('thread-a', 'Fix the parser', 'opening prompt', 0, Date.parse(at))
  const touch = (/** @type {string} */ name, /** @type {number} */ ms) => db.prepare('UPDATE threads SET name = ?, updated_at_ms = ? WHERE id = ?').run(name, ms, 'thread-a')
  const provider = createCodexBackfillProvider({ homeDir })

  /** @type {Map<string, any>} */
  const titleRows = new Map()
  // Storage keeps the first row written under a part_id, so the collector does too.
  const collect = async () => { for (const row of metadata((await scan(provider)).rows)) if (!titleRows.has(row.part_id)) titleRows.set(row.part_id, row) }
  await collect()
  // The reporter's shape: ordinary activity moves updated_at again and again, the name never changes.
  for (let n = 1; n <= 20; n++) {
    touch('Fix the parser', Date.parse(at) + n * 60_000)
    await fs.appendFile(rollout, userLine(n))
    await collect()
  }
  assert.equal(titleRows.size, 1, 'activity under one name writes one title row')

  touch('Parser and lexer', Date.parse(at) + 30 * 60_000)
  await fs.appendFile(rollout, userLine(30))
  await collect()
  assert.equal(titleRows.size, 2, 'a real rename writes one row')

  touch('Fix the parser', Date.parse(at) + 40 * 60_000)
  await fs.appendFile(rollout, userLine(40))
  await collect()
  touch('Fix the parser', Date.parse(at) + 41 * 60_000)
  await fs.appendFile(rollout, userLine(41))
  await collect()
  assert.equal(titleRows.size, 3, 'a rename back to an earlier name writes one row, and activity after it none')
  // Readers pick the newest update time: the name the thread has now.
  const newest = [...titleRows.values()].sort((a, b) => a.attributes.session.title_updated_at.localeCompare(b.attributes.session.title_updated_at)).at(-1)
  assert.equal(newest.attributes.session.title, 'Fix the parser')
  assert.equal(newest.attributes.session.title_updated_at, new Date(Date.parse(at) + 40 * 60_000).toISOString())
})

test('a scan whose title database cannot be read keeps the title revisions, so a rename back after it still writes a row (#3068)', async t => {
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { t.skip('node:sqlite unavailable'); return }
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-titles-unreadable-'))
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }))
  const root = path.join(homeDir, '.codex')
  await fs.mkdir(path.join(root, 'sessions'), { recursive: true })
  const rollout = path.join(root, 'sessions', 'rollout-unreadable.jsonl')
  const userLine = (/** @type {number} */ n) => JSON.stringify({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `turn ${n}` }] } }) + '\n'
  await fs.writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id: 'thread-b', cwd: '/work/repo', timestamp: at } }) + '\n' + userLine(0))
  const dbFile = path.join(root, 'state_5.sqlite')
  /** @param {string} name @param {number} ms */
  const setName = (name, ms) => {
    const db = new DatabaseSync(dbFile)
    db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT, name TEXT, title TEXT, updated_at INTEGER, updated_at_ms INTEGER)')
    db.exec('DELETE FROM threads')
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run('thread-b', name, 'opening prompt', 0, ms)
    db.close()
  }
  const provider = createCodexBackfillProvider({ homeDir })
  /** @type {Map<string, any>} */
  const titleRows = new Map()
  const collect = async () => {
    const result = await scan(provider)
    for (const row of metadata(result.rows)) if (!titleRows.has(row.part_id)) titleRows.set(row.part_id, row)
    return result
  }

  setName('Original name', Date.parse(at))
  await collect()
  setName('Renamed', Date.parse(at) + 10 * 60_000)
  await fs.appendFile(rollout, userLine(1))
  await collect()
  assert.equal(titleRows.size, 2)

  // One scan with the database unreadable (here not a database at all; in use, a busy or oversized one).
  await fs.rename(dbFile, `${dbFile}.aside`)
  await fs.writeFile(dbFile, 'not a database')
  await fs.appendFile(rollout, userLine(2))
  const failed = await collect()
  assert.equal(failed.logs.some(row => row.event === 'codex.backfill.title_database_unavailable'), true)
  await fs.rm(dbFile)
  await fs.rename(`${dbFile}.aside`, dbFile)

  setName('Original name', Date.parse(at) + 20 * 60_000)
  await fs.appendFile(rollout, userLine(3))
  await collect()
  assert.equal(titleRows.size, 3, 'the rename back writes its own row')
  const newest = [...titleRows.values()].sort((a, b) => a.attributes.session.title_updated_at.localeCompare(b.attributes.session.title_updated_at)).at(-1)
  assert.equal(newest.attributes.session.title, 'Original name')
})

test('OpenCode activity that moves time.updated under one name writes one title row; a rename and a rename back each write one (#3212)', async () => {
  // OpenCode moves `time.updated` on every user message and model step, under an unchanged name.
  const session = { id: 'ses_activity', directory: '/work/repo', title: 'Fix the parser', time: { created: Date.parse(at), updated: Date.parse(at) } }
  /** @type {any[]} */
  const messages = []
  const turn = (/** @type {number} */ n) => {
    const created = Date.parse(at) + n * 60_000
    messages.push({ info: { id: `msg-${n}`, role: 'user', time: { created } }, parts: [{ id: `part-${n}`, type: 'text', text: `turn ${n}` }] })
    session.time.updated = created + 500
  }
  const runCommand = async (/** @type {string[]} */ args) => args[0] === 'export'
    ? JSON.stringify({ info: structuredClone(session), messages })
    : JSON.stringify([{ id: session.id, directory: session.directory, updated: session.time.updated }])
  const provider = createOpenCodeBackfillProvider({ runCommand })

  /** @type {Map<string, any>} */
  const titleRows = new Map()
  // Storage keeps the first row written under a part_id, so the collector does too.
  const collect = async () => { for (const row of metadata((await scan(provider)).rows)) if (!titleRows.has(row.part_id)) titleRows.set(row.part_id, row) }
  turn(0)
  await collect()
  for (let n = 1; n <= 20; n++) {
    turn(n)
    await collect()
  }
  assert.equal(titleRows.size, 1, 'activity under one name writes one title row')

  session.title = 'Parser and lexer'
  turn(30)
  await collect()
  assert.equal(titleRows.size, 2, 'a real rename writes one row')

  session.title = 'Fix the parser'
  turn(40)
  await collect()
  turn(41)
  await collect()
  assert.equal(titleRows.size, 3, 'a rename back to an earlier name writes one row, and activity after it none')
  // Readers pick the newest update time: the name the session has now.
  const newest = [...titleRows.values()].sort((a, b) => a.attributes.session.title_updated_at.localeCompare(b.attributes.session.title_updated_at)).at(-1)
  assert.equal(newest.attributes.session.title, 'Fix the parser')
  assert.equal(newest.attributes.session.title_updated_at, new Date(Date.parse(at) + 40 * 60_000 + 500).toISOString())
})

test('OpenCode live snapshots and export recovery sharing one map give a rename the same title row (#3212)', () => {
  /** @type {Map<string, { name: string, revision: string }>} */
  const titleRevisions = new Map()
  const snapshot = (/** @type {string} */ title, /** @type {number} */ updated) => ({
    info: { id: 'ses_lanes', directory: '/work/repo', title, time: { created: Date.parse(at), updated } },
    messages: [{ info: { id: 'msg-1', role: 'user', time: { created: Date.parse(at) } }, parts: [{ id: 'part-1', type: 'text', text: 'hello' }] }],
  })
  const titleId = (/** @type {any} */ exchange) => exchange?.messages.at(-1)?.message_id
  const first = titleId(projectOpenCodeSnapshot(snapshot('First name', Date.parse(at) + 1000), { titleRevisions }))
  const renamedLive = titleId(projectOpenCodeSnapshot(snapshot('Second name', Date.parse(at) + 2000), { titleRevisions }))
  // The export runs later; OpenCode has moved time.updated again under the same name.
  const renamedExport = titleId(projectOpenCodeSnapshot(snapshot('Second name', Date.parse(at) + 9000), { entrypointSource: 'historical-export', titleRevisions }))
  assert.notEqual(first, renamedLive)
  assert.equal(renamedExport, renamedLive)
  // Without a map the revision is the bare name: activity still deduplicates.
  assert.equal(titleId(projectOpenCodeSnapshot(snapshot('First name', Date.parse(at) + 3000))), titleId(projectOpenCodeSnapshot(snapshot('First name', Date.parse(at) + 4000))))
})

test('Codex title database budget counts committed WAL pages, not only the main file', async t => {
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { t.skip('node:sqlite unavailable'); return }
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-title-wal-'))
  const file = path.join(home, 'state_3.sqlite')
  const writer = new DatabaseSync(file)
  t.after(() => writer.close())
  // Close before the rm (hooks run in registration order): win32 cannot
  // unlink a database an open handle still maps (EBUSY).
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
  writer.exec('CREATE TABLE threads (id TEXT, name TEXT, updated_at INTEGER, updated_at_ms INTEGER)')
  writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const insert = writer.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)')
  for (let i = 0; i < 200; i++) insert.run(`filler-${i}`, 'x'.repeat(2000), 1, Date.parse(at))
  insert.run('wal-1', 'Committed in the WAL', 2, Date.parse(at))
  const main = (await fs.stat(file)).size
  const wal = (await fs.stat(`${file}-wal`)).size
  assert.ok(wal > main * 10, 'the rows live in the uncheckpointed WAL')
  await assert.rejects(readCodexTitleDatabase(home, main + wal - 1), /title_database_budget/)
  const names = await readCodexTitleDatabase(home, main + wal)
  assert.equal(names.get('wal-1')?.title, 'Committed in the WAL')
  assert.equal(names.size, 201)
})

test('a session continuing on a new UTC day re-carries its name there; a same-day replay does not', () => {
  const state = createAiGatewayConversationState()
  const day = (/** @type {string} */ id, /** @type {string} */ time) => ({ provider: 'openai', session_id: 'multi', client_name: 'codex',
    messages: [{ role: 'user', message_id: id, content: 'hello', message_created_at: time }] })
  const first = day('first', at)
  captureSessionTitle(first, 'Long running', { updatedAt: at })
  assert.equal(metadata(aiGatewayRowsFromProjectedExchange(first, { state })).length, 1)
  const replay = day('first', at)
  captureSessionTitle(replay, 'Long running', { updatedAt: at })
  assert.equal(aiGatewayRowsFromProjectedExchange(replay, { state }).length, 0)
  const later = '2026-10-21T09:00:00.000Z'
  const next = day('second', later)
  captureSessionTitle(next, 'Long running', { updatedAt: at })
  const [carried] = metadata(aiGatewayRowsFromProjectedExchange(next, { state }))
  assert.equal(carried?.message_created_at, later)
  assert.equal((/** @type {any} */ (carried?.attributes))?.session?.title, 'Long running')
})

test('metadata never joins the predecessor chain or replicates heavy context', () => {
  const state = createAiGatewayConversationState()
  const exchange = { provider: 'openai', session_id: 'one', client_name: 'codex', model: 'model',
    system_text: 'large system context', tools: [{ name: 'tool' }],
    messages: [{ role: 'user', message_id: 'first', content: 'hello', message_created_at: at }] }
  assert.equal(captureSessionTitle(exchange, 'A name', { updatedAt: at }), true)
  const first = aiGatewayRowsFromProjectedExchange(exchange, { state })
  assert.equal((/** @type {any} */ (first[0].attributes))?.session, undefined, 'native titles are stored once, not repeated on every content part')
  const [update] = metadata(first)
  assert.equal(update.system_text, undefined)
  assert.equal(update.tools, undefined)
  assert.equal(update.model, undefined)
  const [next] = aiGatewayRowsFromProjectedExchange({ provider: 'openai', session_id: 'one',
    messages: [{ role: 'user', message_id: 'next', content: 'again' }] }, { state })
  assert.deepEqual(next.previous_message_id, ['first'])
  assert.equal(aiGatewayRowsFromProjectedExchange(exchange, { state }).length, 0)
})
