// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { selectedRowCount } from 'squirreling'

import { createQueryStorageService, resolveIcebergDir } from '../../src/core/cache/storage.js'
import { discoverCachePartitions } from '../../src/core/cache/partition.js'
import { SCAN_SLICE_ROWS, dataSourceForTable, scanResolvedRows, scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'

/**
 * @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js'
 * @import { RowSelection } from 'squirreling'
 */

/**
 * The first and last base row a column read spans, and how many rows it decodes.
 * @param {RowSelection} selection
 */
function span(selection) {
  if (selection.type === 'all') return { first: 0, last: selection.length - 1, rows: selection.length }
  if (selection.type === 'range') return { first: selection.start, last: selection.end - 1, rows: selection.end - selection.start }
  return { first: selection.indices[0], last: selection.indices[selection.indices.length - 1], rows: selectedRowCount(selection) }
}

/**
 * Wrap a native-batch source so every payload column read records the row span
 * it decodes. Rows and values pass through unchanged.
 * @param {any} source
 * @param {Array<{ column: string, first: number, last: number, rows: number }>} reads
 */
function recordingSource(source, reads) {
  return {
    ...source,
    prepareScan(/** @type {any} */ request) {
      const prepared = source.prepareScan(request)
      const names = prepared.schema.fields.map((/** @type {{ name: string }} */ field) => field.name)
      return {
        ...prepared,
        async *batches(/** @type {any} */ options) {
          for await (const batch of prepared.batches(options)) {
            yield {
              ...batch,
              columns: batch.columns.map((/** @type {any} */ column, /** @type {number} */ index) => 'read' in column
                ? { ...column, read(/** @type {any} */ args) { reads.push({ column: names[index], ...span(args.selection) }); return column.read(args) } }
                : column),
            }
          }
        },
      }
    },
  }
}

test('a sliced column is decoded a slice of rows at a time, never for the whole batch; other columns once per batch (#3164)', async () => {
  const rows = 1000
  /** @type {Array<{ column: string, first: number, last: number, rows: number }>} */
  const reads = []
  const fields = [{ name: 'id', type: 'INT64', nullable: false }, { name: 'tools', type: 'STRING', nullable: true }]
  const source = {
    numRows: rows,
    columns: fields.map(field => field.name),
    schema: { fields },
    prepareScan() {
      return {
        schema: { fields },
        residual: {},
        properties: { exactRows: rows, maxRows: rows },
        async *batches() {
          yield {
            selection: { type: 'all', length: rows },
            columns: fields.map(field => ({
              read(/** @type {{ selection: RowSelection }} */ { selection }) {
                const { first, rows: count } = span(selection)
                reads.push({ column: field.name, ...span(selection) })
                const values = Array.from({ length: count }, (_, i) => field.name === 'id' ? first + i : `row ${first + i}`)
                return { type: 'values', values, length: count }
              },
            })),
          }
        },
      }
    },
  }
  const out = []
  for await (const row of scanResolvedRows(/** @type {any} */ (source), ['id', 'tools'], undefined, ['tools'])) out.push(row)

  assert.equal(out.length, rows)
  assert.deepEqual(out.map(row => row.id), Array.from({ length: rows }, (_, i) => i), 'every row, in order')
  assert.ok(out.every(row => row.tools === `row ${row.id}`), 'each value stays with its row')
  const toolReads = reads.filter(read => read.column === 'tools')
  const widest = Math.max(...toolReads.map(read => read.rows))
  assert.ok(widest <= SCAN_SLICE_ROWS, `no tools read decodes more than ${SCAN_SLICE_ROWS} rows (widest read: ${widest})`)
  assert.deepEqual(reads.filter(read => read.column === 'id').map(read => read.rows), [rows], 'a column not sliced is read once for the batch')

  // With nothing to slice, every column is read once for the batch, as before.
  reads.length = 0
  let n = 0
  for await (const _ of scanResolvedRows(/** @type {any} */ (source), ['id', 'tools'], undefined)) n++
  assert.equal(n, rows)
  assert.deepEqual(reads.map(read => read.rows), [rows, rows])
})

test('a file spanning the watermark decodes only rows past it, a slice at a time, with the same rows out (#3164)', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-scan-slices-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const svc = createQueryStorageService({ cacheRoot })
  /** @type {ColumnSpec[]} */
  const cols = [
    { name: 'id', type: 'INT64', nullable: false },
    { name: 'tools', type: 'JSON', nullable: true },
  ]
  const tablePath = svc.cacheTablePath('slices', ['all'])
  // One flush, so one data file and one batch: a wide variant value per row,
  // shaped like a request's tool list.
  const tool = (/** @type {number} */ i) => ({ name: `tool_${i % 7}`, description: 'd'.repeat(400), input_schema: { type: 'object', properties: { a: { type: 'string' }, n: { type: 'number', minimum: i } } } })
  const input = Array.from({ length: 600 }, (_, i) => ({ id: i, tools: Array.from({ length: 6 }, (_, k) => tool(i + k)) }))
  await svc.appendRows(tablePath, cols, input)
  await svc.flushTable(tablePath, { reason: 'manual' })
  const [part] = await discoverCachePartitions(cacheRoot)
  const icebergDir = resolveIcebergDir(part.path)

  /** @type {Array<{ id: number, seq: bigint }>} */
  const seqs = []
  for await (const row of scanRowsFromTable(icebergDir, ['id', '_hyp_ingest_seq'])) seqs.push({ id: Number(row.id), seq: /** @type {bigint} */ (row._hyp_ingest_seq) })
  seqs.sort((a, b) => a.id - b.id)
  const watermark = seqs[399].seq

  // What the export reads: every column past the watermark.
  const past = []
  for await (const entry of svc.readRowsSince(part.path, { since: { v: 1, seq: watermark.toString() }, includeLegacy: false })) past.push(entry.row)
  const all = []
  for await (const row of svc.readRows(part.path)) all.push(row)
  const expected = all.filter(row => Number(row.id) >= 400).sort((a, b) => Number(a.id) - Number(b.id))
  assert.equal(past.length, 200)
  assert.deepEqual(JSON.stringify(past.sort((a, b) => Number(a.id) - Number(b.id)), (_, v) => typeof v === 'bigint' ? v.toString() : v),
    JSON.stringify(expected, (_, v) => typeof v === 'bigint' ? v.toString() : v), 'the same rows and values as a full read')

  // The same scan through a source that records what each payload read decodes.
  const source = await dataSourceForTable(icebergDir)
  assert.ok(source)
  /** @type {Array<{ column: string, first: number, last: number, rows: number }>} */
  const reads = []
  const at = { positionStart: 0, positionEnd: 0 }
  const where = { ...at, type: 'binary', op: '>', left: { ...at, type: 'identifier', name: '_hyp_ingest_seq' }, right: { ...at, type: 'literal', value: watermark } }
  let yielded = 0
  for await (const _ of scanResolvedRows(/** @type {any} */ (recordingSource(source, reads)), ['id', 'tools', '_hyp_ingest_seq'], /** @type {any} */ (where), ['tools'])) yielded++
  assert.equal(yielded, 200)
  const payload = reads.filter(read => read.column === 'tools')
  assert.ok(payload.length > 0)
  assert.ok(payload.every(read => read.first >= 400), 'no payload read reaches a row at or before the watermark')
  assert.ok(payload.every(read => read.rows <= SCAN_SLICE_ROWS), `no payload read decodes more than ${SCAN_SLICE_ROWS} rows (widest: ${Math.max(...payload.map(read => read.rows))})`)
})
