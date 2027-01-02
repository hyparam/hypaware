// @ts-check

// A whole-generation rewrite reads wide columns in slices. A slice is bounded
// by the positions it spans, not only by the rows it returns: the reader
// decodes the deleted rows between two chosen ones as well.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { appendRowsToTable, deleteMatchingRows, readRowsFromTable, scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'
import { maintainCache } from '../../src/core/cache/maintenance.js'
import { appendRowsToSourceTable, readCursorSync } from '../../src/core/cache/partition.js'

/**
 * @import { TestContext } from 'node:test'
 * @import { ColumnSpec, QueryStorageService } from '../../hypaware-plugin-kernel-types.js'
 */

/** @type {ColumnSpec[]} */
const COLUMNS = [
  { name: 'n', type: 'INT32', nullable: false },
  { name: 'content_text', type: 'STRING', nullable: true },
  { name: 'attributes', type: 'JSON', nullable: true },
]
const ROWS = 700
const SLICE = 128

const makeRows = () => Array.from({ length: ROWS }, (_, n) => ({ n, content_text: `text-${n}`, attributes: { body: `body-${n}` } }))

/**
 * Count the `attributes` values the reader decodes.
 *
 * @param {TestContext} t
 * @returns {() => number} how many since the last call
 */
function countDecoded(t) {
  let bodies = 0
  const decode = TextDecoder.prototype.decode
  t.mock.method(TextDecoder.prototype, 'decode', /** @this {TextDecoder} @param {Parameters<typeof decode>} args */ function (...args) {
    const text = decode.apply(this, args)
    if (/^body-\d+$/.test(text)) bodies++
    return text
  })
  return () => {
    const seen = bodies
    bodies = 0
    return seen
  }
}

/**
 * One row group of 700 rows, less the ones `isDeleted` names, read in slices.
 *
 * @param {TestContext} t
 * @param {(n: number) => boolean} isDeleted
 * @returns {Promise<{ rows: Record<string, unknown>[], decoded: number[] }>} the rows, and how many `attributes` each read decoded
 */
async function readSliced(t, isDeleted) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-rewrite-slices-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const table = path.join(dir, 'table')
  await appendRowsToTable(table, COLUMNS, makeRows())
  await deleteMatchingRows(table, (row) => isDeleted(Number(row.n)), { columns: ['n'] })

  const sinceLast = countDecoded(t)
  const rows = []
  const decoded = []
  for await (const row of scanRowsFromTable(table, undefined, { rewriteSliceRows: SLICE })) {
    const bodies = sinceLast()
    if (bodies > 0) decoded.push(bodies)
    rows.push(row)
  }
  return { rows, decoded }
}

/**
 * @param {Record<string, unknown>[]} rows
 * @param {(n: number) => boolean} isDeleted
 */
function assertRows(rows, isDeleted) {
  const kept = Array.from({ length: ROWS }, (_, n) => n).filter((n) => !isDeleted(n))
  assert.deepEqual(rows.map((row) => Number(row.n)), kept, 'every kept row once, in order')
  for (const row of rows) {
    const attributes = /** @type {{ body: string }} */ (typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes)
    assert.equal(attributes.body, `body-${row.n}`)
    assert.equal(row.content_text, `text-${row.n}`)
  }
}

/** @type {Array<{ name: string, isDeleted: (n: number) => boolean, reads: number }>} */
const CASES = [
  { name: 'nothing deleted', isDeleted: () => false, reads: 6 },
  { name: 'holes across every slice boundary', isDeleted: (n) => n % 3 === 1 || n >= 120 && n < 140, reads: 6 },
  { name: 'a long deleted middle', isDeleted: (n) => n >= 100 && n < 600, reads: 2 },
  { name: 'only both ends left', isDeleted: (n) => n > 0 && n < ROWS - 1, reads: 2 },
  { name: 'nine of ten deleted', isDeleted: (n) => n % 10 !== 0, reads: 6 },
  { name: 'every 64th row kept, so every other one sits one slice apart', isDeleted: (n) => n % 64 !== 0, reads: 6 },
]

for (const { name, isDeleted, reads } of CASES) {
  // @ref LLP 0590#rewrite-memory [tests]: a slice spans at most 128 positions, and holes add no slices
  test(`a sliced read decodes at most one slice at a time: ${name}`, async (t) => {
    const { rows, decoded } = await readSliced(t, isDeleted)
    assertRows(rows, isDeleted)
    assert.ok(decoded.length > 0, 'the decoder was seen')
    assert.ok(Math.max(...decoded) <= SLICE, `at most ${SLICE} in one read, got ${decoded}`)
    assert.ok(decoded.length <= reads, `at most ${reads} reads, got ${decoded}`)
  })
}

test('a column backfill reads in slices, both when it observes and when it writes', async (t) => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-rewrite-slices-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  await appendRowsToSourceTable(cacheRoot, 'slices', ['source=claude'], COLUMNS, makeRows())
  const sinceLast = countDecoded(t)
  /** @type {Record<'observe' | 'apply', number[]>} */
  const decoded = { observe: [], apply: [] }
  await maintainCache({
    cacheRoot,
    compactOnly: true,
    getColumnBackfill: () => ({
      columns: [{ name: 'filled', type: 'BOOLEAN', nullable: true }],
      observeColumns: ['attributes'],
      createPass: () => ({
        observe() { decoded.observe.push(sinceLast()) },
        apply(row) {
          decoded.apply.push(sinceLast())
          return { ...row, filled: true }
        },
      }),
    }),
  })
  const dir = path.join(cacheRoot, 'datasets', 'slices', 'source=claude')
  const rows = await readRowsFromTable(path.join(dir, readCursorSync(dir).tableDir ?? 'table'))
  assert.equal(rows.filter((row) => row.filled === true).length, ROWS)
  for (const reads of [decoded.observe, decoded.apply]) {
    assert.equal(reads.reduce((sum, bodies) => sum + bodies, 0), ROWS, 'every value decoded once')
    assert.ok(Math.max(...reads) <= SLICE, `at most ${SLICE} in one read, got ${Math.max(...reads)}`)
  }
})

// @ref LLP 0590#rewrite-memory [tests]: a rewrite with no column to fill reads in slices too
test('a forced rewrite without a backfill reads in slices, in both of its scans', async (t) => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-rewrite-slices-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  // Row 0 waits for its identity and shares a key with row 1. The one claimed
  // key makes the second scan ask for every row's key, as the first one does.
  const rows = makeRows().map((row) => row.n === 0 ? { ...row, attributes: { ...row.attributes, gateway: { identity_source: 'gateway_fallback' } } } : row)
  await appendRowsToSourceTable(cacheRoot, 'slices', ['source=claude'], COLUMNS, rows)
  const sinceLast = countDecoded(t)
  /** @type {number[]} */
  const decoded = []
  const report = await maintainCache({
    cacheRoot,
    force: true,
    compactOnly: true,
    storage: /** @type {QueryStorageService} */ ({}),
    getSettleHook: () => async (pending) => pending,
    getResettlePairs: () => ({
      columns: ['n'],
      key(row) {
        decoded.push(sinceLast())
        return Number(row.n) < 2 ? 'shared' : undefined
      },
      merge: () => ({ status: 'no_pair', discardedUsage: [] }),
    }),
  })
  assert.equal(report.partitions[0].compacted, true)
  const dir = path.join(cacheRoot, 'datasets', 'slices', 'source=claude')
  assertRows(await readRowsFromTable(path.join(dir, readCursorSync(dir).tableDir ?? 'table')), () => false)
  assert.equal(decoded.length, 2 * ROWS, 'both scans asked for every row')
  for (const reads of [decoded.slice(0, ROWS), decoded.slice(ROWS)]) {
    assert.equal(reads.reduce((sum, bodies) => sum + bodies, 0), ROWS, 'every value decoded once')
    assert.ok(Math.max(...reads) <= SLICE, `at most ${SLICE} in one read, got ${Math.max(...reads)}`)
  }
})
