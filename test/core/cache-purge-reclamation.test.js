// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import sync from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { fileCatalog, icebergSetRef, loadLatestFileCatalogMetadata } from 'icebird'
import { stringifyIcebergJson } from 'icebird/src/json.js'
import { createQueryStorageService, resolveIcebergDir } from '../../src/core/cache/storage.js'
import { createSessionPurgeStore } from '../../src/core/cache/session-purges.js'
import { purgeCache } from '../../src/core/cache/purge.js'
import { maintainCache } from '../../src/core/cache/maintenance.js'
import { cacheCleanupId, cachePurgeCleanupStatus, CACHE_PURGE_GRACE_MS, queueCacheCleanup, readCacheCleanup, sweepEvictedCacheCleanups } from '../../src/core/cache/purge-cleanup.js'
import { appendRowsToTable, deleteMatchingRows, scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'
import { createLocalIcebergIO, tableUrlForDir } from '../../src/core/cache/iceberg/resolver.js'
import { isPartitionMutationBusy, writeCursor, withPartitionMutationLock } from '../../src/core/cache/partition.js'
import { createRetentionEnforcer } from '../../src/core/cache/retention.js'
import { withLogRecords } from '../helpers/log_records.js'

/** @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js' */
/** @import { CachePurgeCleanupJob } from '../../src/core/cache/types.js' */

const columns = /** @type {ColumnSpec[]} */ (['session_id', 'org', 'body'].map(name => ({ name, type: 'STRING', nullable: true })))
/** @param {string} dir */
async function rows(dir) {
  const result = []
  for await (const row of scanRowsFromTable(dir)) result.push(row)
  return result
}
/** @param {string} cacheRoot @param {string} id @param {string[]} generations */
async function age(cacheRoot, id, generations) {
  const file = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  const job = JSON.parse(await fs.readFile(file, 'utf8'))
  job.requestedAt = Date.now() - CACHE_PURGE_GRACE_MS - 10000
  await fs.writeFile(file, JSON.stringify(job))
  for (const dir of generations) await fs.writeFile(path.join(dir, '.retired'), new Date(job.requestedAt).toISOString())
}

for (const legacy of [false, true]) test(`purge reclaims cache history and sidecars, legacy=${legacy}`, async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-purge-reclaim-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  const input = [
    { session_id: 'target', org: 'a', body: 'sensitive fixture' },
    { session_id: 'neighbor', org: 'a', body: 'surviving neighbor' },
    { session_id: 'target', org: 'b', body: 'other tenant' },
  ]
  if (legacy) {
    await appendRowsToTable(path.join(partition, 'epoch=0'), columns, input)
    await writeCursor(partition, { epoch: 0, rowCount: 3, compaction: null })
  } else {
    await storage.appendRows(partition, columns, input)
    await storage.flushTable(partition, { force: true })
  }
  const original = resolveIcebergDir(partition)
  const before = await rows(original)
  const retired = path.join(partition, 'table-older')
  await appendRowsToTable(retired, columns, [input[0]])
  await fs.writeFile(path.join(retired, 'sensitive.index.parquet'), 'synthetic index bytes')
  const purged = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
  assert.equal(purged.rowsDeleted, 2, 'current and retired source-table generations are purged')
  assert.equal(purged.cacheCleanup?.length, 1)
  const id = /** @type {string} */ (purged.cacheCleanup?.[0])
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).stage, 'rewrite')
  const dry = await maintainCache({ cacheRoot, dryRun: true })
  assert.equal(dry.totalCompacted, 1)
  assert.equal(resolveIcebergDir(partition), original)
  const maintained = await maintainCache({ cacheRoot })
  assert.equal(maintained.totalFailed, 0, JSON.stringify(maintained))
  assert.equal(maintained.totalCompacted, 1, 'one-file partitions are still rewritten')
  const current = resolveIcebergDir(partition)
  assert.notEqual(current, original)
  assert.deepEqual(await rows(current), before.filter(row => !(row.session_id === 'target' && row.org === 'a')), 'identities and ingest sequences survive')
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).stage, 'reclaim')
  await fs.stat(original)
  await fs.stat(retired)
  assert.equal((await maintainCache({ cacheRoot })).totalCompacted, 0, 'restart does not repeat a successful swap')
  // Even a very old directory must not bypass the purge reader grace.
  const old = new Date(Date.now() - 2 * CACHE_PURGE_GRACE_MS)
  await fs.utimes(original, old, old)
  await maintainCache({ cacheRoot })
  await fs.stat(original)
  await age(cacheRoot, id, [original, retired])
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(original), { code: 'ENOENT' })
  await assert.rejects(fs.stat(retired), { code: 'ENOENT' })
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'completed')
  assert.equal((await rows(resolveIcebergDir(partition))).length, 2)
  // A subsequent purge must schedule the new live generation too.
  const second = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'neighbor', org: 'a' } })
  assert.deepEqual(second.cacheCleanup, [id])
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).stage, 'rewrite')
  await maintainCache({ cacheRoot })
  assert.equal((await rows(resolveIcebergDir(partition))).length, 1)
})

test('empty output, pinned snapshot retry, and admission failure stay honest', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-purge-empty-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'last row' }])
  await storage.flushTable(partition, { force: true })
  const original = resolveIcebergDir(partition)
  await assert.rejects(deleteMatchingRows(original, () => true, { columns: ['session_id'], beforeDelete: async () => { throw new Error('journal unavailable') } }), /journal unavailable/)
  assert.equal((await rows(original)).length, 1)
  await assert.rejects(purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' },
    onCleanupQueued: async () => { throw new Error('receipt unavailable') } }), /receipt unavailable/)
  assert.equal((await rows(original)).length, 1, 'receipt admission also precedes logical deletion')
  const io = await createLocalIcebergIO()
  const tableUrl = tableUrlForDir(original)
  const catalog = fileCatalog({ ...io, conditionalCommits: true })
  const { metadata } = await loadLatestFileCatalogMetadata({ ...io, tableUrl })
  await icebergSetRef({ catalog, tableUrl, ref: 'hold', type: 'tag', snapshotId: /** @type {number | bigint} */ (metadata['current-snapshot-id']) })
  const result = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
  const id = /** @type {string} */ (result.cacheCleanup?.[0])
  assert.equal((await maintainCache({ cacheRoot })).totalFailed, 1)
  assert.equal(resolveIcebergDir(partition), original)
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'pending')
  const held = await loadLatestFileCatalogMetadata({ ...io, tableUrl })
  if (held.metadata.refs) delete held.metadata.refs.hold
  await fs.writeFile(path.join(original, 'metadata', held.metadataFileName), stringifyIcebergJson(held.metadata))
  assert.equal((await maintainCache({ cacheRoot })).totalFailed, 0)
  assert.notEqual(resolveIcebergDir(partition), original)
  assert.deepEqual(await rows(resolveIcebergDir(partition)), [])
  await age(cacheRoot, id, [original])
  await maintainCache({ cacheRoot })
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'completed')
})


test('queueCacheCleanup keeps an existing journal\'s requestedAt across repeated admissions', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-purge-requestedAt-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'row' }])
  await storage.flushTable(partition, { force: true })
  const id = await queueCacheCleanup(cacheRoot, partition)
  const first = await readCacheCleanup(cacheRoot, id)
  assert.ok(first)
  // Rewrite the journal's requestedAt as if it were admitted well outside the
  // 24h grace, the way a daily purge routine would find it on its next run.
  const journalFile = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  const old = Date.now() - 48 * 60 * 60 * 1000
  await fs.writeFile(journalFile, JSON.stringify({ ...first, requestedAt: old }))
  // A later admission adds a new generation to the same partition.
  await fs.mkdir(path.join(partition, 'table-second'))
  const second = await queueCacheCleanup(cacheRoot, partition)
  assert.equal(second, id, 'the same partition always maps to the same cleanup id')
  const updated = await readCacheCleanup(cacheRoot, id)
  assert.ok(updated)
  assert.equal(updated?.requestedAt, old, 'requestedAt is preserved from the existing journal, not restarted')
  assert.ok(updated?.generations.includes('table-second'), 'the refreshed journal still lists the current generations')
})

test('unpublished generation does not strand purge or retirement', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-abandoned-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'target' }, { session_id: 'keep', org: 'a', body: 'neighbor' }])
  await storage.flushTable(partition, { force: true })
  const original = resolveIcebergDir(partition)
  const abandoned = path.join(partition, 'table-interrupted')
  await fs.mkdir(path.join(abandoned, 'data'), { recursive: true })
  await fs.writeFile(path.join(abandoned, 'data', 'partial.parquet'), 'interrupted write')
  const purged = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
  assert.equal(purged.rowsDeleted, 1)
  assert(purged.cacheCleanup?.length)
  const id = purged.cacheCleanup[0]
  await maintainCache({ cacheRoot })
  await fs.stat(abandoned)
  await age(cacheRoot, id, [original])
  const old = new Date(Date.now() - CACHE_PURGE_GRACE_MS - 10000)
  await fs.utimes(abandoned, old, old)
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(abandoned), { code: 'ENOENT' })
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'completed')
  assert.equal((await rows(resolveIcebergDir(partition)))[0].session_id, 'keep')
  assert.equal((await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })).rowsDeleted, 0)

  // A hint proves publication: missing metadata must not be treated as staging.
  await fs.mkdir(path.join(abandoned, 'metadata'), { recursive: true })
  await fs.writeFile(path.join(abandoned, 'metadata', 'version-hint.text'), '1')
  await assert.rejects(purgeCache({ cacheRoot, target: { kind: 'session', id: 'keep', org: 'a' } }))
})

// @ref LLP 0417#cache-mutation-guard [tests]: a separate CLI cannot certify an old snapshot's replacement
test('cross-process purge refuses an active rewrite, then reclaims its output on retry', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-process-race-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [
    { session_id: 'target', org: 'a', body: 'synthetic sensitive' },
    { session_id: 'keep', org: 'a', body: 'neighbor' },
  ])
  await storage.flushAll({ force: true })
  const original = resolveIcebergDir(partition)
  const child = `
    import { purgeCache } from ${JSON.stringify(new URL('../../src/core/cache/purge.js', import.meta.url).href)}
    import { createSessionPurgeStore } from ${JSON.stringify(new URL('../../src/core/cache/session-purges.js', import.meta.url).href)}
    const cacheRoot = process.argv[1]
    createSessionPurgeStore(cacheRoot).add('target', 'a')
    try {
      const result = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
      // A refused guard is reported, not thrown: the run carries on through the
      // partitions it can take. Completion is the empty skip list, never the
      // absence of a throw.
      const [skipped] = result.partitionsSkipped
      console.log(JSON.stringify(skipped ? { status: 'incomplete', error: skipped.error } : { status: 'completed', result }))
    } catch (error) { console.log(JSON.stringify({ status: 'incomplete', error: error.message })) }
  `
  const runChild = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', child, cacheRoot], { encoding: 'utf8', timeout: 10000 }))
  const mkdir = sync.mkdirSync
  let attempted = false
  // Run the CLI while old rows are buffered, immediately before the first
  // output directory exists. A journal taken here cannot name that output.
  sync.mkdirSync = /** @type {typeof sync.mkdirSync} */ (function (directory, options) {
    if (!attempted && String(directory).startsWith(path.join(partition, 'table-'))) {
      attempted = true
      const result = runChild()
      assert.equal(result.status, 'incomplete')
      assert.match(result.error, /mutation busy/)
    }
    return mkdir(directory, options)
  })
  try { assert.equal((await maintainCache({ cacheRoot, force: true })).totalFailed, 0) }
  finally { sync.mkdirSync = mkdir }
  assert(attempted)
  const rewritten = resolveIcebergDir(partition)
  assert.notEqual(rewritten, original)
  assert.equal((await rows(rewritten)).length, 2, 'the refused purge cannot claim those buffered bytes were removed')
  const retried = runChild()
  assert.equal(retried.status, 'completed')
  const id = retried.result.cacheCleanup[0]
  const job = JSON.parse(await fs.readFile(path.join(cacheRoot, '.purge-cleanup', `${id}.json`), 'utf8'))
  assert(job.generations.includes(path.basename(rewritten)))
  await maintainCache({ cacheRoot })
  assert.deepEqual((await rows(resolveIcebergDir(partition))).map(row => row.session_id), ['keep'])
  await age(cacheRoot, id, [original, rewritten])
  await maintainCache({ cacheRoot })
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'completed')
  await assert.rejects(fs.stat(original), { code: 'ENOENT' })
  await assert.rejects(fs.stat(rewritten), { code: 'ENOENT' })
  assert.deepEqual((await rows(resolveIcebergDir(partition))).map(row => row.session_id), ['keep'])
})

test('mutation guard never expires a live owner, recovers a dead owner, takes an empty lock, and fails closed on a malformed one', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-guard-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const partition = path.join(root, 'partition')
  const guard = path.join(root, '.partition.mutation-lock')
  const module = JSON.stringify(new URL('../../src/core/cache/partition.js', import.meta.url).href)
  const child = `import { withPartitionMutationLock } from ${module}
    try { await withPartitionMutationLock(process.argv[1], async () => {})
      console.log('acquired')
    } catch { console.log('refused') }`
  await withPartitionMutationLock(partition, async () => {
    const old = new Date(0)
    await fs.utimes(guard, old, old)
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', child, partition], { encoding: 'utf8' }).trim(), 'refused')
  })
  // Exit without unwinding the guard, as after a daemon crash.
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { withPartitionMutationLock } from ${module}
    await withPartitionMutationLock(process.argv[1], async () => { process.exit(0) })`, partition])
  await withPartitionMutationLock(partition, async () => {})
  await assert.rejects(fs.stat(guard), { code: 'ENOENT' })
  await assert.rejects(withPartitionMutationLock(partition, async () => { throw new Error('injected') }), /injected/)
  await withPartitionMutationLock(partition, async () => {})
  // Empty is what a hard kill inside a claim or release leaves. A fresh one
  // may be a claim in flight, so it is only taken once it has aged.
  await fs.mkdir(guard)
  await assert.rejects(withPartitionMutationLock(partition, async () => assert.fail('must refuse')), isPartitionMutationBusy)
  await fs.utimes(guard, new Date(0), new Date(0))
  await withPartitionMutationLock(partition, async () => {})
  await assert.rejects(fs.stat(guard), { code: 'ENOENT' })
  await fs.mkdir(guard)
  await fs.writeFile(path.join(guard, 'not-an-owner'), '')
  await assert.rejects(withPartitionMutationLock(partition, async () => assert.fail('must refuse')), /unverifiable/)
  // The refusal is identified by its tag, never its wording. `purgeCache`
  // absorbs exactly this failure per partition and rethrows every other, so a
  // predicate that matched on the message would let an unrelated failure
  // carrying that same text be recorded as a partition merely left for later.
  await assert.rejects(withPartitionMutationLock(partition, async () => assert.fail('must refuse')), isPartitionMutationBusy)
  assert.equal(isPartitionMutationBusy(new Error('cache partition mutation busy or lock unverifiable; retry after the writer finishes')), false)
})

// @ref LLP 0417#cache-mutation-guard [tests]: a container restart leaves a guard naming the new daemon's own PID
test('mutation guard reclaims a guard left under this process PID by a previous incarnation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-guard-pid-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const partition = path.join(root, 'partition')
  const guard = path.join(root, '.partition.mutation-lock')
  await fs.mkdir(guard)
  await fs.writeFile(path.join(guard, `${process.pid}-00000000-0000-4000-8000-000000000000`), '')
  await withPartitionMutationLock(partition, async () => {})
  await assert.rejects(fs.stat(guard), { code: 'ENOENT' })
})

for (const source of [false, true]) test(`buffered append rechecks under the guard, source=${source}`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-guard-append-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot: root })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  const input = [
    { session_id: 'target', org: 'a', body: 'sensitive' },
    { session_id: 'keep', org: 'a', body: 'neighbor' },
  ]
  if (source) await storage.appendRows(partition, columns, input)
  // The guard's owner is published by renaming a staged directory onto the lock name.
  const rename = sync.renameSync
  let fenced = false
  sync.renameSync = /** @type {typeof sync.renameSync} */ (function (from, to) {
    rename(from, to)
    if (!fenced && String(to).endsWith('.mutation-lock')) {
      fenced = true
      createSessionPurgeStore(root).add('target', 'a')
    }
  })
  try {
    if (source) {
      // A purge-fence drop is a normal, expected drop, not a validation
      // problem: it must still count toward droppedCount (rows the spool
      // will not see again), but it must not trip the
      // cache.partition_validation_drops warn.
      const { result, records } = await withLogRecords(() => storage.flushAll({ force: true }))
      assert.equal(result.droppedCount, 1, 'the purge-fence drop is still counted in the total returned to the spool')
      assert.ok(!records.some(record => record.body === 'cache.partition_validation_drops'),
        'a purge-fence drop alone must not emit the validation-drops warn')
    } else {
      await storage.appendRowsToPartition('events', ['source=unknown'], columns, input)
    }
  } finally { sync.renameSync = rename }
  assert(fenced, 'marker arrives after the storage precheck but before mutation')
  assert.deepEqual((await rows(resolveIcebergDir(partition))).map(row => row.session_id), ['keep'])
})

// @ref LLP 0417#cache-reclamation [tests]: a missing `.retired` marker falls
// back to the partition cursor's mtime, an upper bound on the true
// retirement time, rather than the retired generation directory's own mtime
test('an incremental export reports purge-fence drops separately from usage-policy drops', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-purge-export-drop-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [
    { session_id: 'target', org: 'a', body: 'sensitive fixture' },
    { session_id: 'neighbor', org: 'a', body: 'surviving neighbor' },
  ])
  await storage.flushTable(partition, { force: true })
  createSessionPurgeStore(cacheRoot).add('target', 'a')
  const { result, records } = await withLogRecords(async () => {
    const exported = []
    for await (const row of storage.readRowsSince(partition, { columns: ['body'] })) exported.push(row)
    return exported
  })
  assert.deepEqual(result.map(row => row.dropped ?? row.row?.body), [true, 'surviving neighbor'])
  const record = records.find(r => r.body === 'usage_policy.export_drop')
  assert(record, 'the export record is emitted for purge-fence drops')
  assert.equal(record.attributes.purged_row_count, 1)
  assert.equal(record.attributes.dropped_row_count, 0)
})

test('a published generation that lost its .retired marker gets one now and is reclaimed a grace later, appends notwithstanding', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-purge-retired-fallback-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [
    { session_id: 'target', org: 'a', body: 'sensitive fixture' },
    { session_id: 'neighbor', org: 'a', body: 'surviving neighbor' },
  ])
  await storage.flushTable(partition, { force: true })
  const original = resolveIcebergDir(partition)

  const purged = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
  assert.equal(purged.rowsDeleted, 1)
  const id = /** @type {string} */ (purged.cacheCleanup?.[0])
  await maintainCache({ cacheRoot })
  const current = resolveIcebergDir(partition)
  assert.notEqual(current, original, 'the purge-admitted cleanup swaps to a fresh live generation immediately')

  // Simulate a crash between the cursor swap and the `.retired` write
  // (compactGeneration writes the cursor first): the marker never lands,
  // and the retired directory's own mtime is set far in the past to model
  // one that predates the swap by an unbounded amount.
  const retiredMarker = path.join(original, '.retired')
  await fs.rm(retiredMarker)
  await fs.utimes(original, new Date(0), new Date(0))

  // Age the journal (only: `age` would also rewrite the marker) past the
  // grace window, so the sweep would otherwise remove `original` with zero
  // retirement grace once it trusted the ancient generation directory mtime.
  await age(cacheRoot, id, [])

  // The sweep cannot know when the swap happened, so it records now as the
  // retirement and keeps the generation for a full grace from here.
  const before = Date.now()
  await maintainCache({ cacheRoot })
  await fs.stat(original)
  const recorded = Date.parse(await fs.readFile(retiredMarker, 'utf8'))
  assert(recorded >= before && recorded <= Date.now(), 'the repaired marker carries the sweep time')

  // Appends keep rewriting the cursor; that must not postpone reclamation
  // once the recorded retirement ages past the grace window.
  await storage.appendRows(partition, columns, [{ session_id: 'later', org: 'a', body: 'after the crash' }])
  await storage.flushTable(partition, { force: true })
  await maintainCache({ cacheRoot })
  await fs.stat(original)
  await fs.writeFile(retiredMarker, new Date(Date.now() - CACHE_PURGE_GRACE_MS - 10000).toISOString())
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(original), { code: 'ENOENT' })
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'completed')
})

test('a cleanup journal is removed once every generation it named is reclaimed', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-removal-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [
    { session_id: 'target', org: 'a', body: 'synthetic sensitive' },
    { session_id: 'keep', org: 'a', body: 'neighbor' },
  ])
  await storage.flushTable(partition, { force: true })
  const original = resolveIcebergDir(partition)
  const purged = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
  const id = /** @type {string} */ (purged.cacheCleanup?.[0])
  const journal = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  await maintainCache({ cacheRoot })
  await fs.stat(journal)
  await age(cacheRoot, id, [original])
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(original), { code: 'ENOENT' })
  // The reclaiming tick still leaves the journal, so a status check right
  // after it certifies completion against the generations it named.
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).status, 'completed')
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(journal), { code: 'ENOENT' }, 'a finished journal does not outlive its work')
  // A later purge of the same partition re-admits from scratch.
  const second = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'keep', org: 'a' } })
  assert.deepEqual(second.cacheCleanup, [id])
  await fs.stat(journal)
  assert.equal((await cachePurgeCleanupStatus(cacheRoot, id)).stage, 'rewrite')
})

test('a corrupt cleanup journal is re-admitted by the next purge instead of failing it forever', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-corrupt-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [
    { session_id: 'target', org: 'a', body: 'synthetic sensitive' },
    { session_id: 'second', org: 'a', body: 'also sensitive' },
    { session_id: 'keep', org: 'a', body: 'neighbor' },
  ])
  await storage.flushTable(partition, { force: true })
  const original = resolveIcebergDir(partition)
  const id = cacheCleanupId(cacheRoot, partition)
  const journal = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  await fs.mkdir(path.dirname(journal), { recursive: true })
  // A crash mid-write leaves a truncated journal; a hand edit leaves one that
  // parses but fails the shape check. Neither may strand this partition.
  for (const [session, content] of [
    ['target', '{"version":1,"partition":"datasets/eve'],
    ['second', JSON.stringify({ version: 1, partition: 'datasets/elsewhere', generations: [], requestedAt: -1 })],
  ]) {
    await fs.writeFile(journal, content)
    const purged = await purgeCache({ cacheRoot, target: { kind: 'session', id: session, org: 'a' } })
    assert.equal(purged.rowsDeleted, 1, 'the purge still deletes the matching row')
    assert.deepEqual(purged.cacheCleanup, [id], 'the purge re-admits the partition it could not read')
    const job = await readCacheCleanup(cacheRoot, id)
    assert.ok(job)
    assert(job.generations.includes(path.basename(original)), 'the journal is rebuilt from the partition\'s own generations')
    assert(job.requestedAt > 0 && job.requestedAt <= Date.now())
  }
  assert.deepEqual((await rows(original)).map(row => row.session_id), ['keep'])
  await maintainCache({ cacheRoot })
  assert.deepEqual((await rows(resolveIcebergDir(partition))).map(row => row.session_id), ['keep'])
  await age(cacheRoot, id, [original])
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(original), { code: 'ENOENT' }, 'the recovered journal reclaims like any other')
})

test('a journal that cannot be read at all fails admission closed instead of being discarded', { skip: process.platform === 'win32' ? 'chmod 0o000 does not make a file unreadable on win32' : process.getuid?.() === 0 && 'root reads through mode 000' }, async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-unreadable-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'synthetic sensitive' }])
  await storage.flushTable(partition, { force: true })
  const id = await queueCacheCleanup(cacheRoot, partition)
  const journal = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  const admitted = /** @type {CachePurgeCleanupJob} */ (await readCacheCleanup(cacheRoot, id)).requestedAt
  // An I/O failure is not a corrupt journal: the file is still there, still
  // naming outstanding work, and a later attempt may read it. Rebuilding over
  // it would restart a grace that is already running, so admission fails
  // closed here even though an atomic rename could have replaced the file.
  await fs.chmod(journal, 0o000)
  await assert.rejects(queueCacheCleanup(cacheRoot, partition), { code: 'EACCES' })
  await fs.chmod(journal, 0o600)
  assert.equal(await queueCacheCleanup(cacheRoot, partition), id)
  assert.equal(/** @type {CachePurgeCleanupJob} */ (await readCacheCleanup(cacheRoot, id)).requestedAt, admitted,
    'the grace clock of the work that was already admitted survives')
})

test('a retention-evicted partition leaves no journal to rewrite its successor', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-evicted-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [
    { session_id: 'target', org: 'a', body: 'synthetic sensitive' },
    { session_id: 'keep', org: 'a', body: 'surviving neighbor' },
  ])
  await storage.flushTable(partition, { force: true })
  const purged = await purgeCache({ cacheRoot, target: { kind: 'session', id: 'target', org: 'a' } })
  const id = /** @type {string} */ (purged.cacheCleanup?.[0])
  assert.ok(await readCacheCleanup(cacheRoot, id), 'the purge admitted a journal')

  // Retention removes the whole partition directory, so nothing that walks a
  // partition can reach this journal again.
  const evicted = await createRetentionEnforcer({ cacheRoot, config: { default_days: 1 } })
    .tick({ now: new Date(Date.now() + 400 * 24 * 60 * 60 * 1000) })
  assert.equal(evicted.sourceTableResults.length, 1)
  await assert.rejects(fs.stat(partition), { code: 'ENOENT' }, 'retention evicted the partition')
  assert.equal(await readCacheCleanup(cacheRoot, id), null, 'the journal went with its partition')

  // The source writes again at the same path: same cleanup id, and a fresh
  // source-table generation is named `table`, which the old journal listed.
  await storage.appendRows(partition, columns, [{ session_id: 'fresh', org: 'a', body: 'after eviction' }])
  await storage.flushTable(partition, { force: true })
  assert.equal(cacheCleanupId(cacheRoot, partition), id, 'the recreated partition hashes to the same id')
  const live = resolveIcebergDir(partition)
  const maintained = await maintainCache({ cacheRoot })
  assert.equal(maintained.totalFailed, 0, JSON.stringify(maintained))
  assert.equal(maintained.totalCompacted, 0, 'nobody purged this partition, so nothing forces a rewrite')
  assert.equal(resolveIcebergDir(partition), live, 'the live generation is untouched')
  assert.deepEqual((await rows(live)).map(row => row.session_id), ['fresh'])
})

test('maintenance sweeps a journal whose partition directory is gone', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-orphan-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'synthetic sensitive' }])
  await storage.flushTable(partition, { force: true })
  const id = await queueCacheCleanup(cacheRoot, partition)
  const journal = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  // Whatever removed the directory - an eviction that crashed before it got
  // to the journal, an older release, an operator - the journal is now
  // unreachable by any walk of `datasets/`.
  await fs.rm(partition, { recursive: true, force: true })
  await maintainCache({ cacheRoot })
  await assert.rejects(fs.stat(journal), { code: 'ENOENT' }, 'the orphaned journal is swept')

  // A journal whose partition is still there is outstanding work and stays.
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'again' }])
  await storage.flushTable(partition, { force: true })
  assert.equal(await queueCacheCleanup(cacheRoot, partition), id)
  await maintainCache({ cacheRoot })
  assert.ok(await readCacheCleanup(cacheRoot, id), 'a live partition keeps its journal')
})

test('a partition re-admitted while the sweep waits for its lock keeps its journal', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-readmit-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'synthetic sensitive' }])
  await storage.flushTable(partition, { force: true })
  const id = await queueCacheCleanup(cacheRoot, partition)
  await fs.rm(partition, { recursive: true, force: true })

  // The interleaving the unlocked check cannot see: the sweep reads the
  // journal, finds the directory gone, and only then queues behind the lock a
  // writer must hold to bring the partition back. What it would unlink is by
  // then the successor's own journal, identical in id, partition path and
  // generation names, so only the re-check under the lock tells them apart.
  let readmitted = false
  const held = withPartitionMutationLock(partition, async () => {
    await new Promise(resolve => setTimeout(resolve, 150))
    await fs.mkdir(partition, { recursive: true })
    readmitted = true
  })
  await sweepEvictedCacheCleanups(cacheRoot)
  assert.equal(readmitted, true, 'unlinking a journal is a partition mutation, so it queues behind one')
  await held
  assert.ok(await readCacheCleanup(cacheRoot, id), 'the re-admitted partition keeps the journal naming its outstanding work')
})

test('the sweep keeps a journal it cannot read, the one unlink that never proves the generations are gone', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-corrupt-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'synthetic sensitive' }])
  await storage.flushTable(partition, { force: true })
  const id = await queueCacheCleanup(cacheRoot, partition)
  const journal = path.join(cacheRoot, '.purge-cleanup', `${id}.json`)
  await fs.rm(partition, { recursive: true, force: true })

  // Every other reclaimer reads the generations a journal names and stops
  // while any is still there. The sweep cannot: its partition is gone. So
  // bytes it cannot read are bytes that cannot say which partition they are
  // about, and a journal it cannot place is a journal it must not remove.
  await fs.writeFile(journal, '{"version":1,"partition":')
  await maintainCache({ cacheRoot })
  assert.ok(await fs.stat(journal), 'unparseable bytes keep the journal')

  await fs.writeFile(journal, JSON.stringify({
    version: 1, partition: 'datasets/events/source=unknown', generations: ['table'], requestedAt: 'not a number',
  }))
  await maintainCache({ cacheRoot })
  assert.ok(await fs.stat(journal), 'a shape the reader refuses keeps the journal')
})

test('an unreadable journal store does not take the maintenance tick with it', { skip: process.platform === 'win32' && 'win32 reads a path through a file as ENOENT (no journals), so the ENOTDIR failure cannot be arranged' }, async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-unreadable-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const partition = storage.cacheTablePath('events', ['source=unknown'])
  await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'synthetic sensitive' }])
  await storage.flushTable(partition, { force: true })

  // Not a directory, so `readdir` raises ENOTDIR rather than ENOENT. A
  // journal that cannot be read is allowed to fail its own partition, and
  // here it fails this one. What it must not do is reject `maintainCache`:
  // the sweep is reclamation and runs last, after every partition report is
  // already earned, and `hyp query maintain` does not catch a rejection, so
  // rethrowing throws the report away instead of printing the failure in it.
  await fs.writeFile(path.join(cacheRoot, '.purge-cleanup'), 'not a directory')
  const maintained = await maintainCache({ cacheRoot })
  assert.equal(maintained.partitions.length, 1, 'the tick reports rather than rejecting')
  assert.match(maintained.partitions[0].errorMessage ?? '', /ENOTDIR/,
    'and the partition the unreadable journal blocked says so in that report')
})

test('one journal whose partition path cannot be stat-ed does not strand the rest of the sweep', async t => {
  const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-journal-enotdir-'))
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }))
  const storage = createQueryStorageService({ cacheRoot })
  const blocked = storage.cacheTablePath('blocked', ['source=unknown'])
  const orphan = storage.cacheTablePath('orphan', ['source=unknown'])
  for (const partition of [blocked, orphan]) {
    await storage.appendRows(partition, columns, [{ session_id: 'target', org: 'a', body: 'synthetic sensitive' }])
    await storage.flushTable(partition, { force: true })
  }
  const blockedId = await queueCacheCleanup(cacheRoot, blocked)
  const orphanId = await queueCacheCleanup(cacheRoot, orphan)
  await fs.rm(orphan, { recursive: true, force: true })

  // A file where the dataset directory was: `lstat` on the partition under it
  // raises ENOTDIR, not ENOENT. `readdir` order is stable, so a journal that
  // rethrows does not strand its neighbours once - it strands whatever sorts
  // behind it on every later tick too.
  await fs.rm(path.dirname(blocked), { recursive: true, force: true })
  await fs.writeFile(path.dirname(blocked), 'not a directory')

  await sweepEvictedCacheCleanups(cacheRoot)
  await assert.rejects(fs.stat(path.join(cacheRoot, '.purge-cleanup', `${orphanId}.json`)), { code: 'ENOENT' },
    'the reachable orphan is still swept')
  assert.ok(sync.existsSync(path.join(cacheRoot, '.purge-cleanup', `${blockedId}.json`)),
    'the journal it could not place is kept for a later tick')
})
