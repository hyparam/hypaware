// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { appendRowsToTable, scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'

/**
 * Scans that run at the same time on the same state of a table decode its
 * file lists once (issue #3288). Each test counts how often a file list is
 * opened, because the rows come out the same either way.
 *
 * @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js'
 */

/** @type {ColumnSpec[]} */
const COLUMNS = [
  { name: 'session_id', type: 'STRING', nullable: false },
  { name: 'part_id', type: 'STRING', nullable: false },
]

/**
 * A table of three commits, and a count of the file lists (manifests and
 * manifest lists) that were opened. `fail` may throw for a path.
 *
 * @param {import('node:test').TestContext} t
 */
async function staged(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-shared-scan-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const table = path.join(root, 'table')
  const add = (/** @type {string} */ id) => appendRowsToTable(table, COLUMNS, [{ session_id: `s-${id}`, part_id: id }])
  for (const id of ['a', 'b', 'c']) await add(id)
  /** @type {string[]} */
  const opened = []
  const seen = { opened, fail: (/** @type {string} */ _file) => false }
  const stat = fs.stat
  t.mock.method(fs, 'stat', async (/** @type {any[]} */ ...args) => {
    const file = String(args[0])
    if (file.startsWith(root) && file.endsWith('.avro')) {
      opened.push(file)
      if (seen.fail(file)) throw new Error('made-up read error')
    }
    return stat(.../** @type {[any]} */ (args))
  })
  return { table, add, seen }
}

/** @param {AsyncIterable<Record<string, unknown>>} rows */
async function ids(rows) {
  const out = []
  for await (const row of rows) out.push(row.part_id)
  return out.sort()
}

test('scans at the same time open each file list once, and the last one lets it go', async (t) => {
  const { table, seen } = await staged(t)
  assert.deepEqual(await ids(scanRowsFromTable(table, ['part_id'])), ['a', 'b', 'c'])
  const alone = seen.opened.splice(0).length
  assert.ok(alone >= 2, 'the count sees the file lists')

  const all = await Promise.all(Array.from({ length: 6 }, () => ids(scanRowsFromTable(table, ['part_id']))))
  for (const one of all) assert.deepEqual(one, ['a', 'b', 'c'])
  assert.equal(seen.opened.splice(0).length, alone, 'six scans open what one opens')

  await ids(scanRowsFromTable(table, ['part_id']))
  assert.equal(seen.opened.length, alone, 'nothing is held after the last scan')
})

test('each scan keeps its own lookup', async (t) => {
  const { table } = await staged(t)
  const one = (/** @type {string} */ id) => ids(scanRowsFromTable(table, ['part_id'], { whereIn: { session_id: [`s-${id}`] } }))
  assert.deepEqual(await Promise.all([one('a'), one('c'), one('none')]), [['a'], ['c'], []])
})

test('a scan that starts after a commit sees it, while an older scan still runs', async (t) => {
  const { table, add } = await staged(t)
  const older = scanRowsFromTable(table, ['part_id'])[Symbol.asyncIterator]()
  const first = await older.next()
  await add('d')
  assert.deepEqual(await ids(scanRowsFromTable(table, ['part_id'])), ['a', 'b', 'c', 'd'])
  const rest = [first.value.part_id]
  for (let next = await older.next(); !next.done; next = await older.next()) rest.push(next.value.part_id)
  assert.deepEqual(rest.sort(), ['a', 'b', 'c'], 'the older scan ends on the state it began with')
})

test('a scan that is given up does not disturb the others, nor keep the source', async (t) => {
  const { table, seen } = await staged(t)
  await ids(scanRowsFromTable(table, ['part_id']))
  const alone = seen.opened.splice(0).length
  const left = scanRowsFromTable(table, ['part_id'])
  const given = left.next().then(() => left.return(undefined))
  assert.deepEqual(await ids(scanRowsFromTable(table, ['part_id'])), ['a', 'b', 'c'])
  await given
  seen.opened.length = 0
  await ids(scanRowsFromTable(table, ['part_id']))
  assert.equal(seen.opened.length, alone, 'the one given up does not keep the source')
})

test('after a failed read the next scan reads for itself, also while an older scan still runs', async (t) => {
  const { table, seen } = await staged(t)
  // Stays open to the end, so the source it began with is never the last one's to let go.
  const older = scanRowsFromTable(table, ['part_id'])
  await older.next()

  // It joins the older scan and fails, so the source is out of use from here on.
  await assert.rejects(ids(scanRowsFromTable(table, ['part_id'], { whereIn: { missing: ['x'] } })), /lookup column not found/)
  seen.fail = () => true
  await assert.rejects(ids(scanRowsFromTable(table, ['part_id'])), /made-up read error/, 'this one opens the files itself')
  seen.fail = () => false
  assert.deepEqual(await ids(scanRowsFromTable(table, ['part_id'])), ['a', 'b', 'c'], 'and a failure is not kept')
  await older.return(undefined)
})
