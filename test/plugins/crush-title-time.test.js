// @ts-check

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { createCrushBackfillProvider } from '../../hypaware-core/plugins-workspace/crush/src/backfill.js'
import { createCrushPollRunner, prepareProjectedItem, runCrushPollTick } from '../../hypaware-core/plugins-workspace/crush/src/source.js'
import { readStoredTitles, settleTitleTime } from '../../hypaware-core/plugins-workspace/crush/src/title_time.js'
import { AI_GATEWAY_MESSAGES_DATASET } from '../../src/core/backfill/scan_util.js'
import { createQueryStorageService } from '../../src/core/cache/storage.js'
import { insertMessage, insertSession, openWriter, SESSION_TIME_TRIGGERS } from '../helpers/crush_db_fixture.js'
import { createCrushHarness } from '../helpers/crush_source_fixture.js'

/**
 * @ref LLP 0556#updates [tests]: the time of a Crush title that is new while
 *   its session's time stands still (#3265), what is read for it, and that a
 *   reply that streams in reads nothing.
 */

const T = 1793738795

/** @param {string} id @param {string} title @param {number} at @param {Record<string, unknown>} [more] */
function row(id, title, at, more) {
  return {
    client_name: 'crush', session_id: id, part_type: 'session_metadata', message_id: `session-title:${title}`,
    attributes: JSON.stringify({ session: { title, title_updated_at: new Date(at).toISOString() } }), ...more,
  }
}

/**
 * A store of partitions that answers scoped reads, and the reads it got.
 *
 * @param {Array<{ source?: string, rows: Record<string, unknown>[], broken?: boolean }>} parts
 */
function store(parts) {
  /** @type {Array<{ path: string, where: Record<string, string[]> }>} */
  const reads = []
  const storage = /** @type {any} */ ({
    async discoverCachePartitions() {
      return parts.map((p, i) => ({ path: String(i), partition: p.source ? { source: p.source } : {}, rowCount: p.rows.length }))
    },
    async *readRowsWhere(/** @type {string} */ path, /** @type {string[]} */ _columns, /** @type {Record<string, string[]>} */ where) {
      reads.push({ path, where })
      const part = parts[Number(path)]
      if (part.broken) throw new Error('unreadable')
      for (const r of part.rows) if (Object.entries(where).every(([k, v]) => v.includes(String(r[k])))) yield r
    },
  })
  return { storage, reads }
}

/** @param {string} title */
function item(title) {
  return /** @type {any} */ ({ value: { session_id: 'crush-s1', messages: [{ role: 'system', message_id: `session-title:${title}`, attributes: { session: { title, title_updated_at: new Date(T * 1000).toISOString() } } }] } })
}

/** @param {any} projected */
const timeOf = projected => Date.parse(projected.value.messages[0].attributes.session.title_updated_at)

test('only title rows of Crush count, the newest for a session, and a broken partition hides no other', async () => {
  const { storage, reads } = store([
    { source: 'claude', rows: [row('crush-s1', 'Other', T * 1000 + 9)] },
    { source: 'crush', broken: true, rows: [row('crush-s1', 'Lost', T * 1000 + 9)] },
    { rows: [row('crush-s1', 'New', T * 1000 + 5), row('crush-s2', 'Two', T * 1000), row('crush-s1', 'Foreign', T * 1000 + 9, { client_name: 'goose' })] },
    { source: 'crush', rows: [row('crush-s1', 'Old', T * 1000), row('crush-s1', 'Text', T * 1000 + 9, { part_type: 'text' })] },
    { source: 'crush', rows: [] },
  ])
  const all = await readStoredTitles(storage)
  const expected = [
    ['crush-s1', { message_id: 'session-title:New', at: T * 1000 + 5 }],
    ['crush-s2', { message_id: 'session-title:Two', at: T * 1000 }],
  ]
  assert.deepEqual([...all], expected)
  assert.deepEqual(reads.map(r => r.path), ['1', '2', '3'], 'another client\'s partition and an empty one are not opened')
  assert.deepEqual([...(await readStoredTitles(storage, 'crush-s2')).keys()], ['crush-s2'])
  assert.deepEqual(reads.at(-1)?.where, { part_type: ['session_metadata'], session_id: ['crush-s2'] })

  const scoped = storage.readRowsWhere
  storage.readRows = (/** @type {string} */ path, /** @type {string[]} */ columns) => scoped(path, columns, {})
  delete storage.readRowsWhere
  assert.deepEqual([...(await readStoredTitles(storage))], expected, 'the same from a store without scoped reads')
  assert.deepEqual([...(await readStoredTitles(storage, 'crush-s2')).keys()], ['crush-s2'])
})

test('a title stored by another import since the run began keeps its time', async () => {
  const { storage } = store([{ source: 'crush', rows: [row('crush-s1', 'Apple', T * 1000 + 700)] }])
  const projected = item('Apple')
  await settleTitleTime(storage, projected, T, new Map([['crush-s1', { message_id: 'session-title:Zebra', at: T * 1000 }]]))
  assert.equal(timeOf(projected), T * 1000 + 700)
})

test('a new title is newer than the stored one, also when the clock is behind it', async () => {
  const ahead = Date.now() + 3_600_000
  const { storage } = store([{ source: 'crush', rows: [row('crush-s1', 'Zebra', ahead)] }])
  const projected = item('Apple')
  await settleTitleTime(storage, projected, T)
  assert.equal(timeOf(projected), ahead + 1)
})

test('the session\'s own time stands when it moved, and a session without a stored title reads nothing more', async () => {
  const { storage, reads } = store([{ source: 'crush', rows: [row('crush-s1', 'Zebra', T * 1000 - 1000)] }])
  const moved = item('Apple')
  await settleTitleTime(storage, moved, T)
  assert.equal(timeOf(moved), T * 1000)
  const before = reads.length
  const first = item('Apple')
  await settleTitleTime(storage, first, T, new Map())
  assert.equal(timeOf(first), T * 1000)
  assert.equal(reads.length, before)
})

test('the poll reads no stored title for a new message or for a reply that streams in', async () => {
  const h = await createCrushHarness({ projects: ['p1'] })
  let reads = 0
  const readRows = h.storage.readRows
  h.storage.readRows = (/** @type {any[]} */ ...args) => { reads += 1; return readRows(...args) }
  const runner = createCrushPollRunner(h.ctx)
  await runCrushPollTick(runner, h.ctx)
  const w = openWriter(h.dbPaths[0])
  const parts = (/** @type {string} */ text) => [{ type: 'text', data: { text } }]
  insertSession(w, { id: 's1', title: 'Zebra' })
  insertMessage(w, { id: 'm1', session_id: 's1', role: 'user', parts: parts('prompt') })
  await runCrushPollTick(runner, h.ctx)
  w.exec('DROP TRIGGER update_sessions_updated_at')
  w.prepare('UPDATE sessions SET updated_at = updated_at + 10').run()
  insertMessage(w, { id: 'm2', session_id: 's1', role: 'assistant', parts: parts('par'), finished_at: null })
  await runCrushPollTick(runner, h.ctx)
  for (const text of ['partial', 'partial reply']) {
    w.prepare('UPDATE messages SET parts = ? WHERE id = ?').run(JSON.stringify(parts(text)), 'm2')
    await runCrushPollTick(runner, h.ctx)
  }
  w.close()
  assert.deepEqual(h.committed.filter(r => r.provider_uuid === 'm2').map(r => r.content_text), ['partial reply'])
  assert.equal(reads, 0)
})

test('in the real cache a rename gets one newer time from two imports', async () => {
  const h = await createCrushHarness({ projects: ['p1'] })
  const cacheRoot = path.join(h.dir, 'cache')
  const storage = createQueryStorageService({ cacheRoot })
  const provider = createCrushBackfillProvider({
    indexPath: h.indexPath, dataDirs: [], stateDir: h.dir, localOnlyListPath: path.join(h.dir, 'local-only.json'),
  })
  const runner = createCrushPollRunner(h.ctx)
  const run = async () => {
    const ctx = /** @type {any} */ ({ env: h.ctx.env, storage, cacheRoot, dryRun: false, itemsFailed: 0, log: h.ctx.log })
    for await (const yielded of provider.run(ctx)) {
      const { rows, columns, scope } = await prepareProjectedItem(runner, h.ctx, /** @type {any} */ (yielded))
      await storage.reconcileRows?.(AI_GATEWAY_MESSAGES_DATASET, columns, rows, scope)
    }
    return [...await readStoredTitles(storage)]
  }
  const w = openWriter(h.dbPaths[0])
  insertSession(w, { id: 's1', title: 'Zebra' })
  insertMessage(w, { id: 'm1', session_id: 's1', role: 'user', parts: [{ type: 'text', data: { text: 'prompt' } }] })
  w.exec('DROP TRIGGER update_sessions_updated_at')
  w.prepare('UPDATE sessions SET updated_at = ?').run(T)
  w.exec(SESSION_TIME_TRIGGERS['v1.2.0'])
  const [[id, old]] = await run()
  assert.deepEqual([id, old.at], ['crush-s1', T * 1000])
  w.prepare('UPDATE sessions SET title = ?').run('Apple')
  w.close()
  const first = await run()
  assert.equal(first.length, 1)
  assert.notEqual(first[0][1].message_id, old.message_id)
  assert.ok(first[0][1].at > old.at)
  assert.deepEqual(await run(), first)
})
