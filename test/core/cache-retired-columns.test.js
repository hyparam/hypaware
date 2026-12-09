// @ts-check

// A dataset can stop declaring a column. A table that still holds it has it
// dropped from its schema: a metadata-only change, on the next append or on
// the maintenance tick, with no rewrite.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadLatestFileCatalogMetadata } from 'icebird'

import { maintainCache } from '../../src/core/cache/maintenance.js'
import { appendRowsToPartition, appendRowsToSourceTable, readCursorSync } from '../../src/core/cache/partition.js'
import { currentSchema, readRowsFromTable } from '../../src/core/cache/iceberg/store.js'
import { createLocalIcebergIO, tableUrlForDir } from '../../src/core/cache/iceberg/resolver.js'
import { aiGatewayDatasetRegistration } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'

/**
 * @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js'
 * @import { CachePartitioningDeclaration } from '../../src/core/iceberg/types.js'
 */

const registration = aiGatewayDatasetRegistration()
const base = /** @type {CachePartitioningDeclaration} */ (registration.cachePartitioning)
const DATASET = 'ai_gateway_messages'

/** @type {ColumnSpec[]} */
const KEPT = [
  { name: 'session_id', type: 'STRING', nullable: false },
  { name: 'message_id', type: 'STRING', nullable: true },
  { name: 'role', type: 'STRING', nullable: true },
  { name: 'date', type: 'STRING', nullable: false },
]
/** @type {ColumnSpec} */
const GONE = { name: 'gone', type: 'STRING', nullable: true }
// `gone` is declared last, so it holds the table's highest field id.
const WITH_GONE = [...KEPT, GONE]

const before = { ...base, retiredColumns: undefined }
const after = { ...base, retiredColumns: ['gone'] }

/** @param {string} id @param {Record<string, unknown>} [extra] */
const row = (id, extra) => ({ session_id: 's1', message_id: id, role: 'user', date: '2026-12-01', ...extra })

/** @param {string} cacheRoot */
const partitionDir = (cacheRoot) => path.join(cacheRoot, 'datasets', DATASET, 'source=codex')

/** @param {string} cacheRoot */
const tableDir = (cacheRoot) => { const dir = partitionDir(cacheRoot); return path.join(dir, readCursorSync(dir).tableDir ?? 'table') }

/** @param {string} cacheRoot */
async function schemaOf(cacheRoot) {
  const { resolver, lister } = await createLocalIcebergIO()
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: tableUrlForDir(tableDir(cacheRoot)), resolver, lister })
  const schema = currentSchema(metadata)
  return { names: schema?.fields.map((f) => f.name) ?? [], ids: new Map(schema?.fields.map((f) => [f.name, f.id])), files: metadata.snapshots?.length ?? 0 }
}

/** @param {string} cacheRoot */
const messageIds = async (cacheRoot) => (await readRowsFromTable(tableDir(cacheRoot))).map((r) => r.message_id).sort()

/** @param {(cacheRoot: string) => Promise<void>} fn */
async function withCache(fn) {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-retired-'))
  try { await fn(cacheRoot) } finally { await fs.rm(cacheRoot, { recursive: true, force: true }) }
}

test('the next append drops a retired column from a table that holds it, and old rows still read', () => withCache(async (cacheRoot) => {
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], WITH_GONE, [row('old', { gone: 'x' })], { declaration: before })
  assert.equal((await schemaOf(cacheRoot)).names.includes('gone'), true)

  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], KEPT, [row('new')], { declaration: after })
  assert.equal((await schemaOf(cacheRoot)).names.includes('gone'), false)
  const rows = await readRowsFromTable(tableDir(cacheRoot))
  assert.deepEqual(rows.map((r) => r.message_id).sort(), ['new', 'old'])
  assert.equal(rows.some((r) => 'gone' in r), false, 'the old file still has the bytes, and no reader sees them')
}))

test('a batch from an older writer that still carries the column does not bring it back', () => withCache(async (cacheRoot) => {
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], WITH_GONE, [row('old', { gone: 'x' })], { declaration: before })
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], KEPT, [row('new')], { declaration: after })
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], WITH_GONE, [row('late', { gone: 'y' })], { declaration: after })
  assert.equal((await schemaOf(cacheRoot)).names.includes('gone'), false)
  assert.deepEqual(await messageIds(cacheRoot), ['late', 'new', 'old'])
}))

test('a column added after a drop never takes the dropped column id', () => withCache(async (cacheRoot) => {
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], WITH_GONE, [row('old', { gone: 'x' })], { declaration: before })
  const goneId = /** @type {number} */ ((await schemaOf(cacheRoot)).ids.get('gone'))
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], KEPT, [row('new')], { declaration: after })
  /** @type {ColumnSpec[]} */
  const widened = [...KEPT, { name: 'fresh', type: 'STRING', nullable: true }]
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], widened, [row('newer', { fresh: 'f' })], { declaration: after })
  const freshId = /** @type {number} */ ((await schemaOf(cacheRoot)).ids.get('fresh'))
  assert.ok(freshId > goneId, `fresh took id ${freshId}, gone held ${goneId}`)
  const rows = await readRowsFromTable(tableDir(cacheRoot))
  assert.equal(rows.find((r) => r.message_id === 'old')?.fresh ?? null, null, 'the dropped column value does not surface under the new name')
  assert.equal(rows.find((r) => r.message_id === 'newer')?.fresh, 'f')
}))

test('maintenance drops a retired column from a table nothing appends to, once, without a rewrite', () => withCache(async (cacheRoot) => {
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], WITH_GONE, [row('old', { gone: 'x' })], { declaration: before })
  const snapshotsBefore = (await schemaOf(cacheRoot)).files

  const dry = await maintainCache({ cacheRoot, compactOnly: true, dryRun: true, getDeclaration: () => after })
  assert.equal(dry.partitions[0].droppedColumns, undefined, 'a dry run changes nothing')
  assert.equal((await schemaOf(cacheRoot)).names.includes('gone'), true)

  const report = await maintainCache({ cacheRoot, compactOnly: true, getDeclaration: () => after })
  assert.deepEqual(report.partitions[0].droppedColumns, ['gone'])
  assert.equal(report.totalCompacted, 0, 'no data file was rewritten')
  const schema = await schemaOf(cacheRoot)
  assert.equal(schema.names.includes('gone'), false)
  assert.equal(schema.files, snapshotsBefore, 'a metadata-only commit adds no snapshot')

  const again = await maintainCache({ cacheRoot, compactOnly: true, getDeclaration: () => after })
  assert.equal(again.partitions[0].droppedColumns, undefined)

  // A later rewrite copies the table's schema, so the fresh files lack the bytes too.
  const forced = await maintainCache({ cacheRoot, compactOnly: true, force: true, getDeclaration: () => after })
  assert.equal(forced.totalFailed, 0)
  assert.deepEqual(await messageIds(cacheRoot), ['old'])
  assert.equal((await schemaOf(cacheRoot)).names.includes('gone'), false)
}))

// The legacy epoch layout keeps no live stats, so the tick has no loaded
// schema to check and reads the table's metadata to find out.
test('maintenance drops a retired column from a legacy epoch-layout partition', () => withCache(async (cacheRoot) => {
  await appendRowsToPartition(cacheRoot, DATASET, ['org=acme', 'date=2026-12-01'], WITH_GONE, [row('old', { gone: 'x' })])
  const report = await maintainCache({ cacheRoot, compactOnly: true, getDeclaration: () => after })
  assert.deepEqual(report.partitions[0].droppedColumns, ['gone'])
  const again = await maintainCache({ cacheRoot, compactOnly: true, getDeclaration: () => after })
  assert.equal(again.partitions[0].droppedColumns, undefined)
}))

test('a required or a partition column is never dropped, whatever the declaration says', () => withCache(async (cacheRoot) => {
  const greedy = { ...base, retiredColumns: ['session_id', 'date', 'gone'] }
  await appendRowsToSourceTable(cacheRoot, DATASET, ['source=codex'], WITH_GONE, [row('old', { gone: 'x' })], { declaration: before })
  const report = await maintainCache({ cacheRoot, compactOnly: true, getDeclaration: () => greedy })
  assert.deepEqual(report.partitions[0].droppedColumns, ['gone'])
  const names = (await schemaOf(cacheRoot)).names
  assert.equal(names.includes('session_id') && names.includes('date'), true)
}))

test('the messages dataset retires the two columns no row ever filled', () => {
  assert.deepEqual(base.retiredColumns, ['logical_parent_uuid', 'attachment_type'])
  const declared = new Set(registration.schema.columns.map((c) => c.name))
  for (const name of base.retiredColumns ?? []) assert.equal(declared.has(name), false, `${name} is retired and must not be declared`)
})
