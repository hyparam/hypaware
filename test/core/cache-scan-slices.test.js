// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { selectedRowCount } from 'squirreling'

import { createQueryStorageService, resolveIcebergDir } from '../../src/core/cache/storage.js'
import { discoverCachePartitions } from '../../src/core/cache/partition.js'
import { SCAN_MAX_SLICE_ROWS, SCAN_PROBE_ROWS, SCAN_READ_GROWTH, SCAN_SLICE_BYTES, dataSourceForTable, scanResolvedRows, scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'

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

/**
 * A native-batch source of one batch whose `tools` value for row i is
 * `toolsAt(i)`; every column read records the rows it decodes.
 * @param {number} rows
 * @param {(i: number) => string | null} toolsAt
 * @param {Array<{ column: string, first: number, last: number, rows: number }>} reads
 */
function stubSource(rows, toolsAt, reads) {
  const fields = [{ name: 'id', type: 'INT64', nullable: false }, { name: 'tools', type: 'STRING', nullable: true }]
  return {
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
                const values = Array.from({ length: count }, (_, i) => field.name === 'id' ? first + i : toolsAt(first + i))
                return { type: 'values', values, length: count }
              },
            })),
          }
        },
      }
    },
  }
}

/** @param {any} source @param {string[]} [variants] */
async function drain(source, variants) {
  const out = []
  for await (const row of scanResolvedRows(source, ['id', 'tools'], undefined, variants)) out.push(row)
  return out
}

/** @param {Array<{ rows: number }>} reads */
const totalRows = (reads) => reads.reduce((sum, read) => sum + read.rows, 0)

test('a wide variant is decoded in slices of about SCAN_SLICE_BYTES, every row once; other columns once per batch (#3164)', async () => {
  const rows = 1000
  const wide = 'w'.repeat(100_000)
  /** @type {Array<{ column: string, first: number, last: number, rows: number }>} */
  const reads = []
  const out = await drain(stubSource(rows, i => `${i}:${wide}`, reads), ['tools'])

  assert.equal(out.length, rows)
  assert.deepEqual(out.map(row => row.id), Array.from({ length: rows }, (_, i) => i), 'every row, in order')
  assert.ok(out.every(row => row.tools === `${row.id}:${wide}`), 'each value stays with its row')
  const toolReads = reads.filter(read => read.column === 'tools')
  assert.equal(toolReads[0].rows, SCAN_PROBE_ROWS, 'the first read is the probe')
  for (const read of toolReads.slice(1)) assert.ok(read.rows * wide.length <= SCAN_SLICE_BYTES, `a read after the probe holds at most ${SCAN_SLICE_BYTES} bytes of values (${read.rows} rows)`)
  assert.equal(totalRows(toolReads), rows, 'no row is decoded twice')
  assert.deepEqual(reads.filter(read => read.column === 'id').map(read => read.rows), [rows], 'a column that is not a variant is read once for the batch')
})

test('a narrow variant is read in reads that grow from the probe to at most SCAN_MAX_SLICE_ROWS rows, every row once; with no variants every column is read once (#3164)', async () => {
  const rows = SCAN_MAX_SLICE_ROWS + 500
  /** @type {Array<{ column: string, first: number, last: number, rows: number }>} */
  const reads = []
  await drain(stubSource(rows, i => `a${i % 10}`, reads), ['tools'])
  const toolReads = reads.filter(read => read.column === 'tools')
  // The probe, then reads growing SCAN_READ_GROWTH times each up to SCAN_MAX_SLICE_ROWS.
  /** @type {number[]} */
  const expected = []
  for (let at = 0, next = SCAN_PROBE_ROWS; at < rows; at += next, next = Math.min(SCAN_MAX_SLICE_ROWS, next * SCAN_READ_GROWTH)) expected.push(Math.min(next, rows - at))
  assert.deepEqual(toolReads.map(read => read.rows), expected, 'the probe, then reads growing by SCAN_READ_GROWTH to SCAN_MAX_SLICE_ROWS')
  assert.equal(totalRows(toolReads), rows, 'the probe rows are not read again')

  reads.length = 0
  assert.equal((await drain(stubSource(rows, i => `a${i}`, reads))).length, rows)
  assert.deepEqual(reads.map(read => read.rows), [rows, rows], 'not a variant: one read per column, as before')
})

test('a probe of nulls followed by wide values: the next read covers at most SCAN_READ_GROWTH times the probe, and every read after it is back within the byte budget (#3164)', async () => {
  const rows = SCAN_MAX_SLICE_ROWS + 3000
  const wide = 'w'.repeat(4096)
  /** @type {Array<{ column: string, first: number, last: number, rows: number }>} */
  const reads = []
  // The first 64 rows (the probe) carry nothing; every row after carries 4 KB.
  await drain(stubSource(rows, i => i < SCAN_PROBE_ROWS ? null : wide, reads), ['tools'])
  const toolReads = reads.filter(read => read.column === 'tools')
  assert.equal(toolReads[0].rows, SCAN_PROBE_ROWS)
  assert.ok(toolReads[1].rows <= SCAN_READ_GROWTH * SCAN_PROBE_ROWS, `the read after a probe of nulls covers at most ${SCAN_READ_GROWTH * SCAN_PROBE_ROWS} rows (${toolReads[1].rows})`)
  assert.ok(toolReads.length > 2, 'reads continue after the unmeasured one')
  for (const read of toolReads.slice(2)) assert.ok(read.rows * wide.length <= SCAN_SLICE_BYTES, `once measured wide, each read holds at most ${SCAN_SLICE_BYTES} bytes (${read.rows} rows)`)
  assert.equal(totalRows(toolReads), rows)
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
  assert.equal(payload[0].rows, SCAN_PROBE_ROWS, 'the first payload read is the probe')
  assert.equal(totalRows(payload), 200, 'each row past the watermark is decoded once')
})
