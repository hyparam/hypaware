// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { appendRowsToPartition, appendRowsToSourceTable } from '../../src/core/cache/partition.js'
import { createQueryStorageService } from '../../src/core/cache/storage.js'
import { createQueryRegistry } from '../../src/core/registry/datasets.js'
import {
  AI_GATEWAY_SCHEMA_COLUMNS,
  aiGatewayDatasetRegistration,
  createDataSource,
  DATASET_NAME,
  discoverParts,
} from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'

/**
 * @import { ColumnSpec, QueryScope, ScannableDataSource } from '../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../src/core/cache/types.js'
 * @import { AsyncDataSource, ExprNode, RelationSchema, SqlPrimitive } from 'squirreling/src/types.js'
 */

/** @param {string} prefix */
async function makeTmpDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), `hyp-ai-gw-${prefix}-`))
}

/**
 * A `col = value` predicate as a squirreling ExprNode.
 *
 * @param {string} col
 * @param {SqlPrimitive} value
 * @returns {ExprNode}
 */
function eqWhere(col, value) {
  return {
    type: 'binary',
    op: '=',
    left: { type: 'identifier', name: col, positionStart: 0, positionEnd: 0 },
    right: { type: 'literal', value, positionStart: 0, positionEnd: 0 },
    positionStart: 0,
    positionEnd: 0,
  }
}

/**
 * Drain a ScanColumnResults into flat values plus its flags.
 *
 * @param {ReturnType<NonNullable<AsyncDataSource['scanColumn']>>} result
 */
async function drainScanColumn(result) {
  assert.ok('chunks' in result, 'wrapped scanColumn returns the flagged ScanColumnResults shape')
  /** @type {SqlPrimitive[]} */
  const values = []
  for await (const chunk of result.chunks()) {
    for (let i = 0; i < chunk.length; i++) values.push(chunk[i])
  }
  return { values, appliedWhere: result.appliedWhere, appliedLimitOffset: result.appliedLimitOffset }
}

/** @type {ColumnSpec[]} */
const TEST_COLUMNS = [
  { name: 'id', type: 'INT32', nullable: false },
  { name: 'date', type: 'STRING', nullable: false },
]

// --- cache partitioning registration ---

test('ai-gateway registers cache partitioning for source columns and iceberg fields', () => {
  const registry = createQueryRegistry()
  const reg = aiGatewayDatasetRegistration()
  registry.registerDataset(reg)
  const dataset = registry.getDataset(DATASET_NAME)
  assert.ok(dataset)
  assert.ok(dataset.cachePartitioning)
  assert.deepEqual(dataset.cachePartitioning.source.columns, ['client_name', 'conversation_source', 'provider'])
  assert.equal(dataset.cachePartitioning.source.fallback, 'unknown')
  // @ref LLP 0030#breaking: the required identity partition field is
  // session_id (always present), not conversation_id (now nullable);
  // conversation_id rides along as a secondary, non-required field.
  assert.equal(dataset.cachePartitioning.iceberg.fields.length, 4)
  assert.equal(dataset.cachePartitioning.iceberg.fields[0].column, 'session_id')
  assert.equal(dataset.cachePartitioning.iceberg.fields[0].required, true)
  assert.equal(dataset.cachePartitioning.iceberg.fields[1].column, 'conversation_id')
  assert.equal(dataset.cachePartitioning.iceberg.fields[1].required, undefined)
  assert.equal(dataset.cachePartitioning.iceberg.fields[2].column, 'cwd')
  assert.equal(dataset.cachePartitioning.iceberg.fields[2].required, undefined)
  assert.equal(dataset.cachePartitioning.iceberg.fields[3].column, 'date')
  assert.equal(dataset.cachePartitioning.iceberg.fields[3].required, true)
})

test('ai-gateway registers sourceSignal proxy so rows forward under a known ingest signal', () => {
  // Load-bearing for the @hypaware/central forward sink: without this the
  // sink falls back to the dataset name ('ai_gateway_messages'), which is
  // not a known signal, and AI-gateway rows never leave the gateway.
  const registry = createQueryRegistry()
  registry.registerDataset(aiGatewayDatasetRegistration())
  const dataset = registry.getDataset(DATASET_NAME)
  assert.ok(dataset)
  assert.equal(dataset.sourceSignal, 'proxy')
})

test('registry rejects cachePartitioning with source column absent from schema', () => {
  const registry = createQueryRegistry()
  assert.throws(
    () => registry.registerDataset({
      name: 'bad_source',
      plugin: 'test',
      schema: { columns: [{ name: 'id', type: 'INT32', nullable: false }] },
      cachePartitioning: {
        source: { columns: ['nonexistent_col'] },
        iceberg: { fields: [] },
      },
      discoverPartitions: () => [],
      createDataSource: () => { throw new Error('unused') },
    }),
    { message: /source column 'nonexistent_col' not found in schema/ }
  )
})

test('registry rejects cachePartitioning with required Iceberg field absent from schema', () => {
  const registry = createQueryRegistry()
  assert.throws(
    () => registry.registerDataset({
      name: 'bad_iceberg',
      plugin: 'test',
      schema: { columns: [{ name: 'id', type: 'INT32', nullable: false }] },
      cachePartitioning: {
        source: { columns: ['id'] },
        iceberg: { fields: [{ column: 'missing_field', transform: 'identity', required: true }] },
      },
      discoverPartitions: () => [],
      createDataSource: () => { throw new Error('unused') },
    }),
    { message: /required Iceberg field 'missing_field' not found in schema/ }
  )
})

test('registry accepts cachePartitioning with optional Iceberg field absent from schema', () => {
  const registry = createQueryRegistry()
  registry.registerDataset({
    name: 'optional_iceberg',
    plugin: 'test',
    schema: { columns: [{ name: 'id', type: 'INT32', nullable: false }] },
    cachePartitioning: {
      source: { columns: ['id'] },
      iceberg: { fields: [{ column: 'optional_col', transform: 'identity' }] },
    },
    discoverPartitions: () => [],
    createDataSource: () => { throw new Error('unused') },
  })
  assert.ok(registry.getDataset('optional_iceberg'))
})

// --- existing tests ---

test('ai-gateway createDataSource honors scope when re-discovering fresh partitions', async () => {
  const cacheRoot = await makeTmpDir('scope')
  try {
    await appendRowsToPartition(
      cacheRoot,
      DATASET_NAME,
      ['client=claude', 'date=2026-05-25'],
      TEST_COLUMNS,
      [{ id: 1, date: '2026-05-25' }]
    )
    await appendRowsToPartition(
      cacheRoot,
      DATASET_NAME,
      ['client=claude', 'date=2026-05-26'],
      TEST_COLUMNS,
      [{ id: 2, date: '2026-05-26' }]
    )

    const storage = createQueryStorageService({ cacheRoot })
    /** @type {QueryScope} */
    const scope = { date: '2026-05-26', limit: 1000 }
    const partitions = await discoverParts({ cacheDir: cacheRoot, scope, config: { version: 2 } })
    const source = await createDataSource(partitions, { scope, storage })

    const seen = []
    for await (const row of source.scan({}).rows()) {
      if (row.resolved) {
        seen.push(row.resolved)
      }
    }

    assert.equal(seen.length, 1)
    assert.equal(seen[0].id, 2)
    assert.equal(seen[0].date, '2026-05-26')
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('ai-gateway discoverParts unions legacy and source-table partitions without duplicates', async () => {
  const cacheRoot = await makeTmpDir('union')
  try {
    await appendRowsToSourceTable(
      cacheRoot, DATASET_NAME, ['source=claude'],
      TEST_COLUMNS, [{ id: 1, date: '2026-05-26' }]
    )
    await appendRowsToSourceTable(
      cacheRoot, DATASET_NAME, ['source=codex'],
      TEST_COLUMNS, [{ id: 2, date: '2026-05-26' }]
    )

    const partitions = await discoverParts({ cacheDir: cacheRoot, scope: { limit: 1000 }, config: { version: 2 } })
    const tablePaths = partitions.map(p => p.tablePath)
    const uniquePaths = new Set(tablePaths)
    assert.equal(tablePaths.length, uniquePaths.size, 'no duplicate tablePaths')

    const sourcePartitions = partitions.filter(p => p.partition.source)
    assert.equal(sourcePartitions.length, 2)
    const sources = sourcePartitions.map(p => p.partition.source).sort()
    assert.deepEqual(sources, ['claude', 'codex'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('ai-gateway createDataSource unions legacy and source-table data', async () => {
  const cacheRoot = await makeTmpDir('union-ds')
  try {
    await appendRowsToPartition(
      cacheRoot, DATASET_NAME, ['client=legacy', 'date=2026-05-25'],
      TEST_COLUMNS, [{ id: 1, date: '2026-05-25' }]
    )
    await appendRowsToSourceTable(
      cacheRoot, DATASET_NAME, ['source=claude'],
      TEST_COLUMNS, [{ id: 2, date: '2026-05-26' }]
    )

    const storage = createQueryStorageService({ cacheRoot })
    /** @type {QueryScope} */
    const scope = { limit: 1000 }
    const partitions = await discoverParts({ cacheDir: cacheRoot, scope, config: { version: 2 } })
    const source = await createDataSource(partitions, { scope, storage })

    const seen = []
    for await (const row of source.scan({}).rows()) {
      if (row.resolved) seen.push(row.resolved)
    }

    assert.equal(seen.length, 2)
    const ids = seen.map(r => r.id).sort()
    assert.deepEqual(ids, [1, 2])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('ai-gateway createDataSource advertises declared schema columns absent from an old partition', async () => {
  // A v7 column (e.g. git_remote, LLP 0032) read over a pre-v7 partition that
  // physically lacks it must stay addressable rather than throwing
  // ColumnNotFoundError. `withSchemaColumns` is the only thing guaranteeing
  // this, and every other test stages partitions that already carry all
  // columns. So without this test a regression dropping the advertisement would
  // pass the suite while breaking real queries over old data. @ref LLP 0032#capture
  const cacheRoot = await makeTmpDir('schema-pad')
  try {
    // Stage a partition with ONLY id/date: no repo-identity columns at all.
    await appendRowsToSourceTable(
      cacheRoot, DATASET_NAME, ['source=claude'],
      TEST_COLUMNS, [{ id: 1, date: '2026-05-26' }]
    )

    const storage = createQueryStorageService({ cacheRoot })
    /** @type {QueryScope} */
    const scope = { limit: 1000 }
    const partitions = await discoverParts({ cacheDir: cacheRoot, scope, config: { version: 2 } })
    const source = await createDataSource(partitions, { scope, storage })
    assert.equal(source.prepareScan, undefined, 'schema drift stays on the padding-aware row and column paths')

    // The declared v7 columns are advertised even though the partition lacks them.
    for (const col of ['git_remote', 'head_sha', 'repo_root']) {
      assert.ok(source.columns.includes(col), `source advertises declared column ${col}`)
    }

    // Scanning does not throw. The exact value such a column yields depends on
    // the read path (LLP 0015#multi-partition-union), so assert only that it is
    // nullish rather than pinning one representation here.
    const seen = []
    for await (const row of source.scan({}).rows()) {
      if (row.resolved) seen.push(row.resolved)
    }
    assert.equal(seen.length, 1)
    assert.equal(seen[0].id, 1)
    assert.equal(seen[0].git_remote ?? null, null, 'absent column stays addressable and reads as nullish')
    assert.equal(seen[0].repo_root ?? null, null)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

// @ref LLP 0294#schema-drift [tests]: a complete declared schema forwards native batches, while the drifted test above does not
test('ai-gateway createDataSource preserves prepared scans when the physical schema is complete', async () => {
  const cacheRoot = await makeTmpDir('prepared-schema')
  try {
    const columns = AI_GATEWAY_SCHEMA_COLUMNS.map((column) => column.name)
    let preparedCalls = 0
    /** @type {RelationSchema} */
    const schema = {
      fields: columns.map((name, index) => ({
        id: index + 1,
        name,
        dataType: { type: 'unknown' },
        nullable: true,
      })),
    }
    /** @type {ScannableDataSource} */
    const physical = {
      columns,
      numRows: 1,
      schema,
      scan() {
        return { appliedWhere: false, appliedLimitOffset: false, async *rows() {} }
      },
      prepareScan(request) {
        preparedCalls++
        const requested = request.columns.map((demand) => schema.fields.find((field) => field.id === demand.field))
        assert.ok(requested.every(Boolean))
        return {
          schema: { fields: /** @type {NonNullable<(typeof requested)[number]>[]} */ (requested) },
          residual: {},
          properties: { exactRows: 0, maxRows: 0 },
          async *batches() {},
        }
      },
    }
    const storage = /** @type {ExtendedQueryStorageService} */ (/** @type {unknown} */ ({
      cacheRoot,
      dataSourceForTable: async () => physical,
    }))
    /** @type {QueryScope} */
    const scope = { limit: 1000 }
    const source = await createDataSource([
      { dataset: DATASET_NAME, partition: {}, tablePath: path.join(cacheRoot, 'complete') },
    ], { scope, storage })

    assert.equal(typeof source.prepareScan, 'function')
    assert.deepEqual(source.schema?.fields.map((field) => field.name), columns)
    source.prepareScan?.({ columns: [{ field: 1, phase: 1, purpose: 'output', mode: 'deferred' }] })
    assert.equal(preparedCalls, 1)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('ai-gateway createDataSource streams scanColumn with nulls for a physically absent column', async () => {
  // The column-stream analog of the schema-padding row test above: the
  // engine's streaming-aggregate fast path consumes scanColumn, and a
  // partition that predates a declared column must contribute nulls (never
  // undefined, never a throw) so accumulators see the same value the row
  // path reads. @ref LLP 0055
  const cacheRoot = await makeTmpDir('scan-column')
  try {
    await appendRowsToSourceTable(
      cacheRoot, DATASET_NAME, ['source=claude'],
      TEST_COLUMNS, [{ id: 1, date: '2026-05-26' }, { id: 2, date: '2026-05-27' }]
    )

    const storage = createQueryStorageService({ cacheRoot })
    /** @type {QueryScope} */
    const scope = { limit: 1000 }
    const partitions = await discoverParts({ cacheDir: cacheRoot, scope, config: { version: 2 } })
    const source = await createDataSource(partitions, { scope, storage })

    assert.equal(typeof source.scanColumn, 'function', 'the storage-backed source streams columns')
    const scanColumn = /** @type {NonNullable<typeof source.scanColumn>} */ (source.scanColumn)

    const ids = await drainScanColumn(scanColumn({ column: 'id' }))
    assert.deepEqual([...ids.values].sort(), [1, 2], 'a physical column streams its values')

    const absent = await drainScanColumn(scanColumn({ column: 'git_remote' }))
    assert.equal(absent.values.length, 2)
    for (const v of absent.values) assert.strictEqual(v, null, 'absent column streams null, not undefined')
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('ai-gateway scanColumn pushes a convertible WHERE down to the parquet read and reports it applied', async () => {
  // The filtered-aggregate path this whole chain exists for: a COUNT with a
  // WHERE must not fall back to materializing every row. The source filters
  // at the parquet layer and reports appliedWhere so the engine trusts the
  // stream. @ref LLP 0098#wrapper-duties
  const cacheRoot = await makeTmpDir('scan-column-where')
  try {
    await appendRowsToSourceTable(
      cacheRoot, DATASET_NAME, ['source=claude'],
      TEST_COLUMNS, [{ id: 1, date: '2026-05-26' }, { id: 2, date: '2026-05-27' }, { id: 3, date: '2026-05-27' }]
    )

    const storage = createQueryStorageService({ cacheRoot })
    /** @type {QueryScope} */
    const scope = { limit: 1000 }
    const partitions = await discoverParts({ cacheDir: cacheRoot, scope, config: { version: 2 } })
    const source = await createDataSource(partitions, { scope, storage })
    const scanColumn = /** @type {NonNullable<typeof source.scanColumn>} */ (source.scanColumn)

    // A physical predicate column: pushed down and applied.
    const filtered = await drainScanColumn(scanColumn({ column: 'id', where: eqWhere('date', '2026-05-27') }))
    assert.equal(filtered.appliedWhere, true, 'convertible predicate on a physical column is applied at the source')
    assert.deepEqual([...filtered.values].sort(), [2, 3], 'only matching values stream')

    // A DECLARED-but-physically-absent predicate column: stripped, so the
    // parquet layer never sees a filter column it cannot find, and the
    // engine re-filters over the null-normalized stream.
    const stripped = await drainScanColumn(scanColumn({ column: 'id', where: eqWhere('git_remote', 'x') }))
    assert.equal(stripped.appliedWhere, false, 'predicate on an absent column is left to the engine')
    assert.equal(stripped.appliedLimitOffset, false)
    assert.deepEqual([...stripped.values].sort(), [1, 2, 3], 'the full column streams for the engine to judge')
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('ai-gateway createDataSource leaves retired columns off a table that still holds them', async () => {
  const cacheRoot = await makeTmpDir('retired')
  try {
    // A table created while the two columns were still declared.
    /** @type {ColumnSpec[]} */
    const columns = [
      ...TEST_COLUMNS,
      { name: 'logical_parent_uuid', type: 'STRING', nullable: true },
      { name: 'attachment_type', type: 'STRING', nullable: true },
    ]
    await appendRowsToPartition(cacheRoot, DATASET_NAME, ['client=claude', 'date=2026-05-25'], columns,
      [{ id: 1, date: '2026-05-25', logical_parent_uuid: null, attachment_type: null }])

    const storage = createQueryStorageService({ cacheRoot })
    /** @type {QueryScope} */
    const scope = { limit: 1000 }
    const partitions = await discoverParts({ cacheDir: cacheRoot, scope, config: { version: 2 } })
    const source = await createDataSource(partitions, { scope, storage })

    assert.equal(source.columns.includes('logical_parent_uuid'), false)
    assert.equal(source.columns.includes('attachment_type'), false)
    assert.equal(source.columns.includes('is_user_input'), true, 'declared columns are still advertised')
    let rows = 0
    for await (const row of source.scan({}).rows()) {
      rows++
      assert.equal(row.columns.includes('logical_parent_uuid'), false, 'a star does not return them')
      assert.equal(row.columns.includes('attachment_type'), false)
      assert.equal(await row.cells.id(), 1)
    }
    assert.equal(rows, 1)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})
