// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadLatestFileCatalogMetadata } from 'icebird'

import { compactGraphTables, rewritePartition } from '../../hypaware-core/plugins-workspace/context-graph/src/maintenance.js'
import { runGraphCompact } from '../../hypaware-core/plugins-workspace/context-graph/src/command.js'
import { NODE_COLUMNS } from '../../hypaware-core/plugins-workspace/context-graph/src/datasets.js'
import { createLocalIcebergIO, tableUrlForDir } from '../../src/core/cache/iceberg/resolver.js'
import { scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'
import { appendRowsToSourceTable, readCursorSync, tryReadCursorSync } from '../../src/core/cache/partition.js'

/** @param {Partial<Record<string, unknown>>} overrides */
function nodeRow(overrides) {
  return {
    node_id: 'n-x',
    node_type: 'Session',
    natural_key: 'session:x',
    label: 'x',
    props: { a: 1 },
    first_seen: '2026-06-01T00:00:00Z',
    source_dataset: 'ai_gateway_messages',
    source_keys: null,
    projector: 'context-graph',
    projector_version: 1,
    ...overrides,
  }
}

/** @param {string} partitionDir */
async function readPartitionRows(partitionDir) {
  const cursor = readCursorSync(partitionDir)
  const tableDir = path.join(partitionDir, cursor.tableDir ?? 'table')
  /** @type {Record<string, unknown>[]} */
  const rows = []
  for await (const row of scanRowsFromTable(tableDir)) rows.push(row)
  return { rows, cursor, tableDir }
}

test('compactGraphTables merges cross-partition duplicates into the earliest partition, sorted', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))

  // Partition a holds the earliest sighting of n-x plus a unique node;
  // partition b holds a later duplicate of n-x with extra props.
  await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-x', first_seen: '2026-06-01T00:00:00Z', props: { a: 1 } }),
    nodeRow({ node_id: 'n-y', node_type: 'App', natural_key: 'app:y', first_seen: '2026-06-02T00:00:00Z' }),
  ])
  await appendRowsToSourceTable(cacheRoot, 'node', ['source=b'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-x', first_seen: '2026-06-03T00:00:00Z', props: { b: 2 } }),
    nodeRow({ node_id: 'n-z', node_type: 'Tool', natural_key: 'tool:z', first_seen: '2026-06-04T00:00:00Z' }),
  ])

  const storage = /** @type {any} */ ({ cacheRoot })

  const dry = await compactGraphTables({ storage, dryRun: true })
  const dryNode = dry.datasets.find((d) => d.dataset === 'node')
  assert.equal(dryNode?.duplicateIds, 1)
  assert.equal(dryNode?.rowsMerged, 0, 'dry run does not merge')

  const report = await compactGraphTables({ storage })
  const nodeReport = report.datasets.find((d) => d.dataset === 'node')
  assert.equal(nodeReport?.duplicateIds, 1)
  assert.equal(nodeReport?.rowsMerged, 1)
  assert.equal(nodeReport?.partitionsRewritten, 2)

  const partA = path.join(cacheRoot, 'datasets', 'node', 'source=a')
  const partB = path.join(cacheRoot, 'datasets', 'node', 'source=b')
  const a = await readPartitionRows(partA)
  const b = await readPartitionRows(partB)

  // The merged row lives in partition a (earliest first_seen), once.
  const mergedX = a.rows.filter((r) => r.node_id === 'n-x')
  assert.equal(mergedX.length, 1)
  assert.equal(b.rows.filter((r) => r.node_id === 'n-x').length, 0)
  assert.equal(
    new Date(/** @type {any} */ (mergedX[0].first_seen)).toISOString().slice(0, 10),
    '2026-06-01',
    'earliest first_seen wins'
  )
  const props = typeof mergedX[0].props === 'string' ? JSON.parse(mergedX[0].props) : mergedX[0].props
  assert.deepEqual(props, { a: 1, b: 2 }, 'props are unioned')

  // Unique rows survive in place.
  assert.equal(a.rows.filter((r) => r.node_id === 'n-y').length, 1)
  assert.equal(b.rows.filter((r) => r.node_id === 'n-z').length, 1)

  // The rewrite swapped generations and retired the old table dir.
  assert.notEqual(a.cursor.tableDir, 'table')
  assert.equal(a.cursor.rowCount, 2)
  const retired = await fs.readFile(path.join(partA, 'table', '.retired'), 'utf8')
  assert.ok(retired.length > 0)

  // The replacement table declares the graph sort order.
  const { resolver, lister } = await createLocalIcebergIO()
  const { metadata } = await loadLatestFileCatalogMetadata({
    tableUrl: tableUrlForDir(a.tableDir), resolver, lister,
  })
  const sortOrders = metadata['sort-orders'] ?? []
  const defaultOrder = sortOrders.find((o) => o['order-id'] === metadata['default-sort-order-id'])
  assert.ok(defaultOrder && defaultOrder.fields.length >= 2, 'default sort order declared on rewrite')

  // Idempotent: a second pass finds nothing to do.
  const again = await compactGraphTables({ storage })
  const againNode = again.datasets.find((d) => d.dataset === 'node')
  assert.equal(againNode?.duplicateIds, 0)
  assert.equal(againNode?.partitionsRewritten, 0)

  await fs.rm(cacheRoot, { recursive: true, force: true })
})

test('compactGraphTables sorts a partition that lacks the graph sort order, once', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))
  await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-3', node_type: 'Tool', natural_key: 'tool:3' }),
    nodeRow({ node_id: 'n-2', node_type: 'App', natural_key: 'app:2' }),
    nodeRow({ node_id: 'n-1', node_type: 'Tool', natural_key: 'tool:1' }),
  ])
  const storage = /** @type {any} */ ({ cacheRoot })
  const partA = path.join(cacheRoot, 'datasets', 'node', 'source=a')

  const dry = await compactGraphTables({ storage, dryRun: true })
  assert.equal(dry.datasets.find((d) => d.dataset === 'node')?.partitionsRewritten, 1)
  assert.equal(readCursorSync(partA).tableDir ?? 'table', 'table', 'dry run rewrites nothing')

  const report = await compactGraphTables({ storage })
  const nodeReport = report.datasets.find((d) => d.dataset === 'node')
  assert.equal(nodeReport?.duplicateIds, 0)
  assert.equal(nodeReport?.rowsMerged, 0)
  assert.equal(nodeReport?.partitionsRewritten, 1)

  const a = await readPartitionRows(partA)
  assert.deepEqual(a.rows.map((r) => r.node_id), ['n-2', 'n-1', 'n-3'], 'sorted by node_type, then node_id')
  const { resolver, lister } = await createLocalIcebergIO()
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: tableUrlForDir(a.tableDir), resolver, lister })
  const order = metadata['sort-orders']?.find((o) => o['order-id'] === metadata['default-sort-order-id'])
  assert.equal(order?.fields.length, 2, 'table declares the graph sort order')

  const again = await compactGraphTables({ storage })
  assert.equal(again.datasets.find((d) => d.dataset === 'node')?.partitionsRewritten, 0, 'a sorted partition is left alone')
  assert.equal(readCursorSync(partA).tableDir, a.cursor.tableDir)

  await fs.rm(cacheRoot, { recursive: true, force: true })
})

test('compactGraphTables is a no-op on an empty cache', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))
  const report = await compactGraphTables({ storage: /** @type {any} */ ({ cacheRoot }) })
  for (const d of report.datasets) {
    assert.equal(d.duplicateIds, 0)
    assert.equal(d.rowsMerged, 0)
    assert.equal(d.partitionsRewritten, 0)
    assert.deepEqual(d.partitionsSkipped, [])
  }
  await fs.rm(cacheRoot, { recursive: true, force: true })
})

test('compactGraphTables refuses to touch a partition whose cursor is corrupt', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))

  await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-x', first_seen: '2026-06-01T00:00:00Z' }),
  ])
  await appendRowsToSourceTable(cacheRoot, 'node', ['source=b'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-x', first_seen: '2026-06-03T00:00:00Z' }),
  ])

  const partB = path.join(cacheRoot, 'datasets', 'node', 'source=b')
  const corrupt = '{ not json'
  await fs.writeFile(path.join(partB, 'cursor.json'), corrupt, 'utf8')

  const report = await compactGraphTables({ storage: /** @type {any} */ ({ cacheRoot }) })
  const nodeReport = report.datasets.find((d) => d.dataset === 'node')

  // Partition b was never scanned, so the duplicate is invisible. But
  // crucially nothing was rewritten or retired from the stale 'table'
  // dir a synthesized epoch-0 cursor would have pointed at.
  assert.deepEqual(nodeReport?.partitionsSkipped, [{ path: partB, reason: 'unreadable-cursor' }])
  assert.equal(nodeReport?.duplicateIds, 0)
  assert.equal(nodeReport?.partitionsRewritten, 1, 'only readable partition a is rewritten, to sort it')
  assert.equal(await fs.readFile(path.join(partB, 'cursor.json'), 'utf8'), corrupt, 'cursor left as-is')
  await assert.rejects(fs.access(path.join(partB, 'table', '.retired')), 'old generation not retired')
  /** @type {Record<string, unknown>[]} */
  const rows = []
  for await (const row of scanRowsFromTable(path.join(partB, 'table'))) rows.push(row)
  assert.equal(rows.length, 1, 'rows in the unreadable partition survive')

  await fs.rm(cacheRoot, { recursive: true, force: true })
})

test('rewritePartition aborts the swap when the cursor changed during the rewrite window', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))

  await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-1' }),
    nodeRow({ node_id: 'n-2', natural_key: 'session:2' }),
  ])
  const partitionDir = path.join(cacheRoot, 'datasets', 'node', 'source=a')
  const expectedCursor = tryReadCursorSync(partitionDir)
  assert.ok(expectedCursor)

  // A writer lands an append after the compaction scan read the cursor.
  await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [
    nodeRow({ node_id: 'n-3', natural_key: 'session:3' }),
  ])

  const result = await rewritePartition({
    partitionDir,
    idCol: 'node_id',
    dropIds: new Set(['n-1']),
    extraRows: [],
    expectedCursor,
    fallbackColumns: NODE_COLUMNS,
    sortOrder: [{ column: 'node_type' }, { column: 'node_id' }],
  })

  assert.deepEqual(result, { status: 'skipped', reason: 'concurrent-write' })

  // The live generation is untouched: cursor still points at the old
  // table, nothing retired, the staged replacement removed, and every
  // row (including the concurrent append) still readable.
  const cursor = tryReadCursorSync(partitionDir)
  assert.equal(cursor?.tableDir ?? 'table', 'table')
  assert.equal(cursor?.rowCount, 3)
  await assert.rejects(fs.access(path.join(partitionDir, 'table', '.retired')))
  const leftovers = (await fs.readdir(partitionDir)).filter((name) => name.startsWith('table-'))
  assert.deepEqual(leftovers, [], 'staged replacement table cleaned up')
  /** @type {string[]} */
  const ids = []
  for await (const row of scanRowsFromTable(path.join(partitionDir, 'table'))) ids.push(String(row.node_id))
  assert.deepEqual(ids.sort(), ['n-1', 'n-2', 'n-3'])

  await fs.rm(cacheRoot, { recursive: true, force: true })
})

/**
 * A cache whose node table holds one cross-partition duplicate, plus a ctx
 * capturing stdout/stderr and a snapshot of every cursor.json for comparison.
 */
async function withDuplicateGraph(/** @type {(deps: { ctx: any, out: string[], errs: string[], cursors: () => Promise<string[]> }) => Promise<void>} */ body) {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))
  try {
    await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [nodeRow({ props: { a: 1 } })])
    await appendRowsToSourceTable(cacheRoot, 'node', ['source=b'], NODE_COLUMNS, [
      nodeRow({ first_seen: '2026-06-03T00:00:00Z', props: { b: 2 } }),
    ])
    /** @type {string[]} */
    const out = []
    /** @type {string[]} */
    const errs = []
    const ctx = /** @type {any} */ ({
      storage: { cacheRoot },
      stdout: { write: (/** @type {string} */ s) => out.push(s) },
      stderr: { write: (/** @type {string} */ s) => errs.push(s) },
    })
    const cursors = () => Promise.all(['source=a', 'source=b'].map((p) =>
      fs.readFile(path.join(cacheRoot, 'datasets', 'node', p, 'cursor.json'), 'utf8')))
    await body({ ctx, out, errs, cursors })
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
}

// Regression (#2565): the flag was read with argv.includes('--dry-run'), so
// `--dry-run=true` (a spelling the CLI codec accepts) ran the real rewrite.
for (const argv of [['--dry-run'], ['--dry-run=true']]) {
  test(`graph compact ${argv.join(' ')} previews and rewrites nothing`, async () => {
    await withDuplicateGraph(async ({ ctx, out, errs, cursors }) => {
      const before = await cursors()
      const code = await runGraphCompact(argv, ctx)
      assert.equal(code, 0, errs.join(''))
      assert.match(out.join(''), /graph compact \(dry-run\): node - 1 duplicate id\(s\)/)
      assert.deepEqual(await cursors(), before)
    })
  })
}

test('graph compact --dry-run=false runs the real compaction', async () => {
  await withDuplicateGraph(async ({ ctx, out, errs, cursors }) => {
    const before = await cursors()
    const code = await runGraphCompact(['--dry-run=false'], ctx)
    assert.equal(code, 0, errs.join(''))
    assert.match(out.join(''), /graph compact: node - merged 1 duplicate row\(s\)/)
    assert.notDeepEqual(await cursors(), before)
  })
})

// A malformed value or an unknown flag was ignored and the real rewrite ran;
// it now refuses before touching any partition, as the codec does elsewhere.
for (const [argv, message] of /** @type {Array<[string[], string]>} */ ([
  [['--dry-run=TRUE'], '--dry-run expects true|false (got TRUE)'],
  [['--bogus'], 'unknown flag --bogus'],
  [['-n'], 'unknown flag -n'],
  [['node'], "unexpected argument 'node' (quote multi-word values)"],
])) {
  test(`graph compact ${argv.join(' ')} exits 2 and rewrites nothing`, async () => {
    await withDuplicateGraph(async ({ ctx, out, errs, cursors }) => {
      const before = await cursors()
      const code = await runGraphCompact(argv, ctx)
      assert.equal(code, 2)
      assert.equal(errs.join(''), `hyp graph compact: ${message}\n`)
      assert.deepEqual(out, [])
      assert.deepEqual(await cursors(), before)
    })
  })
}

test('graph compact CLI surfaces skipped partitions on stderr and exits nonzero for unreadable cursors', async () => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-maint-'))
  await appendRowsToSourceTable(cacheRoot, 'node', ['source=a'], NODE_COLUMNS, [nodeRow({})])
  const partA = path.join(cacheRoot, 'datasets', 'node', 'source=a')
  await fs.writeFile(path.join(partA, 'cursor.json'), '{ not json', 'utf8')

  /** @type {string[]} */
  const out = []
  /** @type {string[]} */
  const errs = []
  const ctx = /** @type {any} */ ({
    storage: { cacheRoot },
    stdout: { write: (/** @type {string} */ s) => out.push(s) },
    stderr: { write: (/** @type {string} */ s) => errs.push(s) },
  })
  const code = await runGraphCompact([], ctx)
  assert.equal(code, 1)
  assert.ok(errs.join('').includes('unreadable-cursor'), 'skip reason reported on stderr')

  await fs.rm(cacheRoot, { recursive: true, force: true })
})

test('graph compaction finds repeats within one partition and in every later partition', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-graph-many-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = /** @type {any} */ ({ cacheRoot })
  for (const name of ['a', 'b', 'c']) {
    const rows = [nodeRow({ node_id: 'shared', props: { [name]: 1 } }), nodeRow({ node_id: name })]
    if (name === 'b') rows.push(nodeRow({ node_id: name }))
    await appendRowsToSourceTable(cacheRoot, 'node', ['source=' + name], NODE_COLUMNS, rows)
  }
  const result = (await compactGraphTables({ storage })).datasets[0]
  assert.equal(result.duplicateIds, 2)
  assert.equal(result.rowsMerged, 3)
  assert.equal(result.partitionsRewritten, 3)
  assert.equal((await compactGraphTables({ storage })).datasets[0].duplicateIds, 0)
})
