// A failed Iceberg export says why. The archive caller may not see this
// plugin's log, so the reason has to ride the ExportResult: a bare 'failed'
// left a day failing every hour for weeks with nothing to diagnose it by.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTableFormatProvider } from '../../hypaware-core/plugins-workspace/format-iceberg/src/table-format.js'
import { createLocalFsBlobStore } from '../../hypaware-core/plugins-workspace/local-fs/src/blob-store.js'
import { createQueryStorageService } from '../../src/core/cache/storage.js'

/**
 * @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js'
 */

const DATASET = 'iceberg_export_error_rows'
/** @type {readonly ColumnSpec[]} */
const COLUMNS = [
  { name: 'id', type: 'INT64', nullable: false },
  { name: 'content_text', type: 'STRING', nullable: true },
]

test('an export that fails reading its rows returns the reason, not only the status', async () => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-iceberg-export-error-'))
  try {
    const cacheRoot = path.join(baseDir, 'cache')
    await fs.mkdir(cacheRoot, { recursive: true })
    const storage = createQueryStorageService({ cacheRoot })
    await storage.appendRows(storage.cacheTablePath(DATASET), /** @type {any} */ (COLUMNS), [
      { id: 1n, content_text: 'first' },
      { id: 2n, content_text: 'second' },
    ])
    await storage.flushAll({ force: true })
    const [partition] = await storage.discoverCachePartitions({ datasets: [DATASET] })
    assert.ok(partition)

    const noop = () => {}
    const sink = await createTableFormatProvider().createSink(/** @type {any} */ ({
      name: 'iceberg-export-error-test',
      plugin: { name: '@hypaware/format-iceberg', version: '1.0.0' },
      paths: { rootDir: '/', stateDir: '/', cacheDir: '/', tempDir: '/' },
      log: { debug: noop, info: noop, warn: noop, error: noop },
      sinkInstanceConfig: { schedule: '* * * * *' },
      query: { listDatasets: () => [DATASET], getDataset: () => ({ schema: { columns: COLUMNS } }), registerDataset() {} },
      // Reading fails after the first row, as a row the reader cannot export would.
      storage: Object.assign(Object.create(storage), {
        /** @param {Parameters<typeof storage.readRowsSince>} args */
        async * readRowsSince(...args) {
          for await (const entry of storage.readRowsSince(...args)) {
            yield entry
            throw new Error('synthetic row read failure')
          }
        },
      }),
      blobStore: createLocalFsBlobStore({ baseDir: path.join(baseDir, 'export') }),
      encoder: { format: 'parquet', extension: 'parquet', supports: ['queryable'], async encodePartition() { return { filename: 'f', bytes: new Uint8Array() } } },
    }))
    const result = await sink.exportBatch(
      /** @type {any} */ ({ batchId: 'batch-1', partitions: [{ dataset: DATASET, tablePath: partition.path }] }),
      /** @type {any} */ ({})
    )

    assert.equal(result.status, 'failed')
    assert.match(result.error ?? '', /iceberg_export_error_rows: .*synthetic row read failure/)
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true })
  }
})
