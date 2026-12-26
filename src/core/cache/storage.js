// @ts-check

import { Attr, getLogger, getMeter, withSpan } from '../observability/index.js'
import {
  dataSourceForTable,
  scanRowsFromTable,
  seqValue,
  tableExists as icebergTableExists,
  tableUrl as icebergTableUrl,
} from './iceberg/store.js'
import {
  appendRefusalReason,
  appendRowsToPartition as appendRowsToPartitionImpl,
  appendRowsToSourceTable as appendRowsToSourceTableImpl,
  discoverCachePartitions as discoverCachePartitionsImpl,
  readCursorSync,
  resolveClientName,
  resolveSourceSegments,
  sanitizePathSegment,
  validateIcebergPartitionFields,
  withPartitionMutationLocks,
} from './partition.js'
import { cacheTablePath, datasetForTablePath } from './paths.js'
import { createIngestSeqAllocator } from './ingest-seq.js'
import { claimReconcileScope as claimReconcileScopeImpl, reconcileCacheRows, reconcileCacheSnapshots } from './reconcile.js'
import { createCacheSpool, discoverSpoolTables, DEFAULT_SPOOL_BYTES_THRESHOLD } from './spool.js'
import { INGEST_SEQ_COLUMN, INTERNAL_FIELDS } from './streaming-reader.js'
import { createSessionPurgeStore, filterPurgedSessions } from './session-purges.js'
import { createExportRedactor, createRecordRedactor, isExportIdentityColumn } from '../sinks/redaction.js'
import { SECRET_MASK } from '../secret_rules.js'
import { FolderMemoryUnreadableError } from '../usage-policy/folder_memory.js'

import { createHash } from 'node:crypto'
import path from 'node:path'

/**
 * @import { ColumnSpec, ExportRedactionConfig, ScannableDataSource, SinkContinuation } from '../../../hypaware-plugin-kernel-types.js'
 * @import { CachePartitioningDeclaration, ExtendedQueryStorageService, SourceWithholdResolver } from '../../../src/core/cache/types.js'
 * @import { UsagePolicyResolver } from '../../../src/core/usage-policy/types.js'
 * @import { AsyncDataSource } from 'squirreling'
 */

/**
 * Short, one-way digest of a `cwd` for the `usage_policy.export_drop`
 * aggregate: dev telemetry must never carry a raw local path, only a stable
 * token to count distinct withheld directories (LLP 0080 #telemetry).
 *
 * @param {string} cwd
 * @returns {string}
 */
function hashCwd(cwd) {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 16)
}

/**
 * Decode a persisted `SinkContinuation` into its int64 `_hyp_ingest_seq`
 * watermark. Absent ⇒ `0n` ("exported nothing"): the allocator starts seqs at
 * 1, so `0` is strictly below every real row and a fresh sink reads the whole
 * table. The token is opaque + versioned so the watermark mechanism can change
 * later without invalidating persisted watermarks (LLP 0040 §2).
 *
 * @param {SinkContinuation | undefined} since
 * @returns {bigint}
 */
function continuationToSeq(since) {
  if (since === undefined || since === null) return 0n
  if (since.v !== 1 || typeof since.seq !== 'string' || !/^\d+$/.test(since.seq)) {
    throw new Error(`readRows: invalid SinkContinuation ${JSON.stringify(since)}`)
  }
  return BigInt(since.seq)
}

/** @type {WeakMap<readonly ColumnSpec[], ReadonlySet<string>>} */
const timeColumnsByShape = new WeakMap()

/**
 * A dataset's TIMESTAMP columns. No redaction rule touches them: a date is
 * never a secret, and the cache refuses a mask in one.
 *
 * @param {readonly ColumnSpec[]} columns
 * @returns {ReadonlySet<string>}
 */
function timeColumns(columns) {
  let names = timeColumnsByShape.get(columns)
  if (!names) {
    names = new Set(columns.filter(column => column.type === 'TIMESTAMP').map(column => column.name))
    timeColumnsByShape.set(columns, names)
  }
  return names
}

/**
 * The conversation a row belongs to, or undefined when it names no session.
 *
 * @param {Record<string, unknown>} row
 * @returns {string | undefined}
 */
function conversationKey(row) {
  if (typeof row.session_id !== 'string' || row.session_id === '') return undefined
  return `${row.session_id}\0${typeof row.conversation_id === 'string' ? row.conversation_id : ''}`
}

/**
 * Where a row sits in its conversation: its message index when it has one,
 * else its place in the chunk.
 *
 * @param {Record<string, unknown>} row
 * @param {number} at
 * @returns {number}
 */
function conversationPlace(row, at) {
  return typeof row.message_index === 'number' ? row.message_index : at
}

/**
 * Repair the rows v1.48.0 spooled with the mask in a typed column, which the
 * cache refuses, so their spool file could never commit. A masked date is
 * rebuilt from the same column of another row in its conversation: one of the
 * same message first, else the nearest message. A row whose date cannot be
 * rebuilt is dropped, and a date is never nulled. Any other typed column is
 * nulled when it may be null and drops the row when it may not. Donors are
 * looked for only in the chunk being flushed, and only unmasked values donate.
 * A chunk with no masked value is returned as is.
 *
 * @param {readonly ColumnSpec[]} columns
 * @param {Record<string, unknown>[]} rows
 * @returns {{ rows: Record<string, unknown>[], reconstructed: number, nulled: number, dropped: number }}
 */
export function repairMaskedTypedValues(columns, rows) {
  const typed = columns.filter(column => column.type !== 'STRING' && column.type !== 'JSON')
  if (!rows.some(row => typed.some(column => row[column.name] === SECRET_MASK))) {
    return { rows, reconstructed: 0, nulled: 0, dropped: 0 }
  }
  /** @type {Map<string, Map<string, { places: number[], values: unknown[], byMessage: Map<unknown, unknown> }>>} */
  const donorsByColumn = new Map()
  /** @param {string} name */
  const donorsFor = (name) => {
    let byConversation = donorsByColumn.get(name)
    if (byConversation) return byConversation
    /** @type {Map<string, { place: number, value: unknown, message: unknown }[]>} */
    const found = new Map()
    rows.forEach((row, at) => {
      const value = row[name]
      const key = conversationKey(row)
      if (key === undefined || value === undefined || value === null || value === SECRET_MASK) return
      let list = found.get(key)
      if (!list) found.set(key, list = [])
      list.push({ place: conversationPlace(row, at), value, message: row.message_id })
    })
    byConversation = new Map()
    for (const [key, list] of found) {
      list.sort((a, b) => a.place - b.place)
      /** @type {Map<unknown, unknown>} */
      const byMessage = new Map()
      for (const donor of list) if (donor.message !== undefined && !byMessage.has(donor.message)) byMessage.set(donor.message, donor.value)
      byConversation.set(key, { places: list.map(donor => donor.place), values: list.map(donor => donor.value), byMessage })
    }
    donorsByColumn.set(name, byConversation)
    return byConversation
  }
  /** @param {string} name @param {Record<string, unknown>} row @param {number} at @returns {unknown} */
  const rebuild = (name, row, at) => {
    const key = conversationKey(row)
    const donors = key === undefined ? undefined : donorsFor(name).get(key)
    if (!donors) return undefined
    if (row.message_id !== undefined && donors.byMessage.has(row.message_id)) return donors.byMessage.get(row.message_id)
    const place = conversationPlace(row, at)
    let low = 0
    let high = donors.places.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (donors.places[mid] < place) low = mid + 1
      else high = mid
    }
    if (low === 0) return donors.values[0]
    if (low === donors.places.length) return donors.values[low - 1]
    return place - donors.places[low - 1] <= donors.places[low] - place ? donors.values[low - 1] : donors.values[low]
  }
  /** @type {Record<string, unknown>[]} */
  const kept = []
  let reconstructed = 0
  let nulled = 0
  let dropped = 0
  rows.forEach((row, at) => {
    /** @type {Record<string, unknown> | undefined} */
    let copy
    let rowReconstructed = 0
    let rowNulled = 0
    for (const column of typed) {
      if (row[column.name] !== SECRET_MASK) continue
      /** @type {unknown} */
      let value = null
      if (column.type === 'TIMESTAMP') {
        value = rebuild(column.name, row, at)
        if (value === undefined) {
          dropped++
          return
        }
        rowReconstructed++
      } else if (column.nullable) {
        rowNulled++
      } else {
        dropped++
        return
      }
      copy ??= { ...row }
      copy[column.name] = value
    }
    reconstructed += rowReconstructed
    nulled += rowNulled
    kept.push(copy ?? row)
  })
  return { rows: kept, reconstructed, nulled, dropped }
}

/**
 * Resolve a tablePath to the Iceberg table directory.
 *
 * - source-table layout (`cursor.layout === 'source-table'`): `<tablePath>/table`
 * - legacy epoch layout (`cursor.layout` absent or `'epoch'`): `<tablePath>/epoch=<N>`
 * - direct legacy Iceberg table (no cursor, table exists at tablePath): unchanged
 *
 * @param {string} tablePath
 * @returns {string}
 */
export function resolveIcebergDir(tablePath) {
  const cursor = readCursorSync(tablePath)
  if (cursor.layout === 'source-table') {
    return path.join(tablePath, cursor.tableDir ?? 'table')
  }
  if (cursor.rowCount > 0 || cursor.epoch > 0) {
    return path.join(tablePath, `epoch=${cursor.epoch}`)
  }
  return tablePath
}

/**
 * Build the kernel-owned `QueryStorageService`. Plugins reach this
 * through `ctx.storage` during activation, refresh, and dataset
 * scans; the dispatcher hands the same instance to built-in commands.
 *
 * Every `appendRows` call is wrapped in a `cache.append` span carrying
 * `hyp_dataset`, `row_count`, and `bytes_written` - the contract the
 * Phase 4 smoke (and the SQL assertion in the implementation plan)
 * exercise.
 *
 * @param {{
 *   cacheRoot: string,
 *   getDeclaration?: (dataset: string) => CachePartitioningDeclaration | undefined,
 *   getSettleHook?: (dataset: string) => ((rows: Record<string, unknown>[], ctx: { storage: ExtendedQueryStorageService }) => Promise<Record<string, unknown>[]>) | undefined,
 *   usagePolicyResolver?: UsagePolicyResolver,
 *   sourceWithholdResolver?: SourceWithholdResolver,
 *   redaction?: ExportRedactionConfig,
 *   recordRedaction?: boolean,
 *   exportRedaction?: boolean,
 * }} args
 * @returns {ExtendedQueryStorageService}
 * @ref LLP 0013#write-path-and-query [implements]: kernel-owned cache write path; every source row lands here
 */
export function createQueryStorageService({ cacheRoot, getDeclaration, getSettleHook, usagePolicyResolver, sourceWithholdResolver, redaction, recordRedaction = true, exportRedaction = true }) {
  if (!cacheRoot) throw new Error('createQueryStorageService: cacheRoot is required')
  const logger = getLogger('cache')
  const sessionPurges = createSessionPurgeStore(cacheRoot)
  /** @param {Record<string, unknown>[]} rows */
  function survivingRows(rows) {
    sessionPurges.refresh()
    return sessionPurges.size ? rows.filter((row) => !sessionPurges.has(row)) : rows
  }
  const redactRecordRows = createRecordRedactor()
  /**
   * Every write below persists only what this returns: the built-in secret
   * rules applied once, before the spool or a commit sees the row.
   * @ref LLP 0568#seam [implements]: record-time redaction on every cache write path
   * @param {string} dataset
   * @param {readonly ColumnSpec[]} columns
   * @param {Record<string, unknown>[]} rows
   * @param {Set<Record<string, unknown>>} [done]
   */
  function recordRows(dataset, columns, rows, done) {
    // @ref LLP 0572#server-skip [implements]: off only for the server cache, by kernel option, not config
    // The server's cache stores rows clients already redacted; it skips this pass.
    if (!recordRedaction) return { rows, redacted: 0, overBudget: 0 }
    // @ref LLP 0572#spool-repair [implements]: a date column is never redacted, by type, whatever a text rule matches
    const result = redactRecordRows(rows, done, timeColumns(columns))
    if (result.overBudget > 0) {
      logger.warn('cache.record_redaction_over_budget', { [Attr.DATASET]: dataset, row_count: result.overBudget })
    }
    return result
  }
  const meter = getMeter('cache')
  const partitionDropCounter = meter.createCounter('hyp_partition_validation_drops', {
    description: 'Rows dropped due to missing required Iceberg partition fields',
  })
  const seqAllocator = createIngestSeqAllocator({ cacheRoot })
  /**
   * True for a row of a chat that carries no folder. A row with no session
   * is not a chat: the one dataset that has such rows keeps them on purpose
   * because they hold no content (the Claude telemetry counters), so they
   * are not what the rule is about.
   *
   * @ref LLP 0625#scope [implements]: the rule is about chats, so a row with no session is left alone
   * @param {Record<string, unknown>} row
   * @param {boolean} hasSessionColumn
   * @returns {boolean}
   */
  function isNoFolderChatRow(row, hasSessionColumn) {
    if (typeof row.cwd === 'string' && row.cwd !== '') return false
    return !hasSessionColumn || (typeof row.session_id === 'string' && row.session_id !== '')
  }

  /**
   * How many rows of a batch the no-folder rule refuses, or 0 when it does
   * not apply: the ask is not in force, or the dataset declares no `cwd`
   * column (it does not describe a chat in a folder, and nothing here can say
   * what it is missing).
   *
   * Cost: nothing when the ask is off (one memoized mode read per batch). When
   * it is on, one pass over the batch and no allocation.
   *
   * @param {ReadonlyArray<{ name: string }>} columns
   * @param {Record<string, unknown>[]} rows
   * @returns {{ refused: number, hasSessionColumn: boolean }}
   */
  function noFolderRows(columns, rows) {
    if (rows.length === 0 || usagePolicyResolver?.resolveNoFolder?.().class !== 'ignore') return { refused: 0, hasSessionColumn: false }
    let hasCwdColumn = false
    let hasSessionColumn = false
    for (const column of columns) {
      if (column.name === 'cwd') hasCwdColumn = true
      else if (column.name === 'session_id') hasSessionColumn = true
    }
    if (!hasCwdColumn) return { refused: 0, hasSessionColumn }
    let refused = 0
    for (const row of rows) if (isNoFolderChatRow(row, hasSessionColumn)) refused += 1
    return { refused, hasSessionColumn }
  }

  /**
   * Counts only: which dataset, how many rows, and which commit path. No
   * session id, no content.
   *
   * @ref LLP 0625#observable [implements]: a refusal is logged as a count
   * @param {string} dataset
   * @param {number} count
   * @param {'dropped' | 'snapshot_left_as_stored'} outcome
   */
  function noteNoFolder(dataset, count, outcome) {
    logger.info('usage_policy.no_folder_drop', {
      [Attr.COMPONENT]: 'cache',
      [Attr.OPERATION]: 'usage_policy.no_folder_drop',
      [Attr.DATASET]: dataset,
      dropped_count: count,
      outcome,
      status: 'ok',
    })
  }

  /**
   * Drop the rows of a chat that carries no folder, while the folder ask is in
   * force. For the append paths, where a row left out is simply never
   * written. Called after any settlement has had its chance to attach a
   * folder that arrived late, so a row is judged on the best folder it will
   * ever have.
   *
   * Every writer passes through a commit point in this file, so the rule
   * holds for every client and every future one without each adapter having
   * to remember that "no folder" is a case.
   *
   * @ref LLP 0625#rule [implements]: with the ask in force, a row with no folder is never committed
   * @ref LLP 0625#one-place [implements]: enforced at the cache's commit points, not in each adapter
   * @ref LLP 0625#after-settlement [implements]: judged after the settle hook, so a folder that arrives late still counts
   * @param {string} dataset
   * @param {ReadonlyArray<{ name: string }>} columns
   * @param {Record<string, unknown>[]} rows
   * @returns {Record<string, unknown>[]} the same array when nothing was dropped
   */
  function rowsWithFolder(dataset, columns, rows) {
    const { refused, hasSessionColumn } = noFolderRows(columns, rows)
    if (refused === 0) return rows
    noteNoFolder(dataset, refused, 'dropped')
    return rows.filter((row) => !isNoFolderChatRow(row, hasSessionColumn))
  }

  /**
   * Whether a snapshot may be reconciled. A reconcile replaces what is stored
   * for its scope: a stored row the snapshot does not carry is deleted. So a
   * snapshot must never be handed over with rows taken out of it, or the rule
   * that stops new rows would delete old ones. A snapshot holding a row the
   * rule refuses is left unreconciled instead, whole: what is stored stays as
   * it is, and nothing new is written from it.
   *
   * @ref LLP 0625#never-deletes [implements]: a snapshot the rule would shrink is not reconciled, so no stored row is deleted
   * @param {string} dataset
   * @param {ReadonlyArray<{ name: string }>} columns
   * @param {Record<string, unknown>[]} rows
   * @returns {boolean}
   */
  function snapshotCommittable(dataset, columns, rows) {
    const { refused } = noFolderRows(columns, rows)
    if (refused === 0) return true
    noteNoFolder(dataset, refused, 'snapshot_left_as_stored')
    return false
  }
  /**
   * @param {Record<string, unknown>[]} rows
   * @param {bigint} first
   */
  function stampRun(rows, first) {
    rows.forEach((row, index) => { row[INGEST_SEQ_COLUMN.name] = first + BigInt(index) })
  }
  /** @param {Record<string, unknown>[]} rows */
  async function stampRows(rows) {
    stampRun(rows, await seqAllocator.reserve(rows.length))
  }
  const spool = createCacheSpool({
    cacheRoot,
    async appendChunk(tablePath, columns, rows) {
      const beforePurge = rows.length
      rows = survivingRows(rows)
      let purgedCount = beforePurge - rows.length
      const dataset = datasetForTablePath(cacheRoot, tablePath) ?? 'unknown'
      // Runs before the settle hook, so a hook that reads a row's dates sees
      // the rebuilt ones.
      // @ref LLP 0572#spool-repair [implements]: v1.48.0 rows with a masked date drain, rebuilt from their conversation or dropped
      const repaired = repairMaskedTypedValues(columns, rows)
      if (repaired.rows !== rows) {
        rows = repaired.rows
        logger.warn('cache.record_redaction_unstorable', {
          [Attr.DATASET]: dataset,
          reconstructed_count: repaired.reconstructed,
          dropped_count: repaired.dropped,
          ...(repaired.nulled > 0 ? { nulled_count: repaired.nulled } : {}),
        })
      }
      // @ref LLP 0027#decision: flush-time settlement: the owning dataset
      // may upgrade provisional (fallback) row identity and dedupe before
      // the batch is committed. Generic and optional; the hook itself
      // short-circuits cheaply when a batch has nothing to settle.
      const settle = getSettleHook?.(dataset)
      if (settle) {
        // The spooled rows were redacted on append. A row the hook builds
        // fresh can carry content it read back from its source (the Claude
        // enricher rewrites frames from the transcript), so only those pass
        // through the rules again. A hook returns a new array when it changes
        // a row; one that returns its own batch is taken as unchanged.
        const settled = await settle(rows, { storage: service })
        if (settled !== rows) rows = recordRows(dataset, columns, settled, new Set(rows)).rows
      }
      rows = rowsWithFolder(dataset, columns, rows)
      const beforeSecondCheck = rows.length
      rows = survivingRows(rows)
      purgedCount += beforeSecondCheck - rows.length
      const declaration = getDeclaration?.(dataset)
      /** @type {Map<string, { segments: string[], rows: Record<string, unknown>[] }>} */
      const groups = new Map()
      let droppedCount = purgedCount + repaired.dropped
      /** @type {Map<string, number>} */
      const missingFieldCounts = new Map()
      for (const row of rows) {
        if (declaration) {
          const { valid, missing } = validateIcebergPartitionFields(row, declaration)
          if (!valid) {
            droppedCount++
            const missingKey = missing.join(',')
            missingFieldCounts.set(missingKey, (missingFieldCounts.get(missingKey) ?? 0) + 1)
            continue
          }
        }
        const segments = declaration
          ? resolveSourceSegments(row, declaration)
          : [`source=${sanitizePathSegment(resolveClientName(row))}`]
        const key = segments.join('/')
        let group = groups.get(key)
        if (!group) {
          group = { segments, rows: [] }
          groups.set(key, group)
        }
        group.rows.push(row)
      }
      // Every partition this chunk touches is asked before any of them is
      // committed, because the flush checkpoints the chunk as a unit: it
      // records its resume offset only once `appendChunk` has returned
      // (`drainFlushFiles` in `src/core/cache/spool.js`). A refusal raised
      // partway down the loop below would leave the groups ahead of it
      // committed and no checkpoint written, so the next flush would replay
      // the chunk and commit them a second time, and a third, once per flush
      // tick for as long as the refusal stood. Nothing downstream dedupes
      // rows that already carry their native identity, so those duplicates
      // are permanent and they ship onward through the sinks.
      //
      // Only a chunk that fans out to more than one partition can half-commit
      // like that: a single-group chunk either commits or does not, and the
      // unwritten checkpoint then replays rows none of which landed.
      // @ref LLP 0347#rows-wait [implements]: the whole chunk waits, so a refusal costs no partial commit to replay
      if (groups.size > 1) {
        for (const { segments } of groups.values()) {
          const refusal = appendRefusalReason(cacheTablePath(cacheRoot, dataset, segments))
          if (refusal) throw new Error(refusal)
        }
      }
      let totalBytes = 0
      const opts = { declaration, stampRows, filterRows(/** @type {Record<string, unknown>[]} */ rows) {
        const kept = survivingRows(rows)
        const removed = rows.length - kept.length
        droppedCount += removed
        purgedCount += removed
        return kept
      } }
      // The cursor probe above only catches a refusal already on record; it
      // says nothing about a partition a foreign process holds the mutation
      // guard for right now. That guard is the second thing a multi-partition
      // chunk must hold for every partition before it commits to any: claim
      // every one, sorted, up front, so a guard that is busy on partition B
      // unwinds the whole commit instead of leaving partition A committed
      // with no checkpoint written to keep it from replaying.
      // @ref LLP 0347#rows-wait [implements]: the whole chunk waits, so guard contention costs no partial commit to replay
      if (groups.size > 1) {
        const dirs = Array.from(groups.values(), ({ segments }) => cacheTablePath(cacheRoot, dataset, segments))
        await withPartitionMutationLocks(dirs, async () => {
          // The seq counter is a third thing that can refuse, so it is asked
          // once for the whole chunk before any partition commits, and each
          // partition is stamped from its own contiguous slice of that run.
          // Every guard is already held, so no other process can commit to
          // these partitions between this reservation and the commits below.
          // Rows the purge re-check drops inside the loop leave a gap.
          // @ref LLP 0347#rows-wait [implements]: counter contention, too, costs no partial commit to replay
          // @ref LLP 0492#whole-chunk [implements]: one reservation per multi-partition chunk, sliced per partition
          let next = await seqAllocator.reserve(Array.from(groups.values()).reduce((sum, group) => sum + group.rows.length, 0))
          const stampSlice = {
            /** @param {Record<string, unknown>[]} rows */
            async stampRows(rows) {
              stampRun(rows, next)
              next += BigInt(rows.length)
            },
          }
          for (const { segments, rows: groupRows } of groups.values()) {
            const result = await appendRowsToSourceTableImpl(cacheRoot, dataset, segments, columns, groupRows, { ...opts, ...stampSlice, mutationLockHeld: true })
            totalBytes += result.bytesWritten
          }
        })
      } else {
        for (const { segments, rows: groupRows } of groups.values()) {
          const result = await appendRowsToSourceTableImpl(cacheRoot, dataset, segments, columns, groupRows, opts)
          totalBytes += result.bytesWritten
        }
      }
      // Counted here rather than in the grouping loop above, because the
      // refusal at the gate can send this chunk back to the spool to be
      // replayed on the next flush tick, and a per-attempt count would climb
      // for the same rows once a minute for as long as a cursor stayed
      // broken. Past the commit loop the chunk has landed exactly once, so
      // each dropped row is counted once too.
      for (const [fields, count] of missingFieldCounts) {
        partitionDropCounter.add(count, {
          [Attr.DATASET]: dataset,
          missing_fields: fields,
        })
      }
      // Rows removed by the session-purge fence are a normal, expected drop
      // (a session purge with unflushed spool rows), not a validation
      // problem, so they must not trip this warn or inflate the reported
      // missing-field drop count; only the non-purge remainder does.
      const validationDroppedCount = droppedCount - purgedCount - repaired.dropped
      if (validationDroppedCount > 0) {
        logger.warn('cache.partition_validation_drops', {
          [Attr.DATASET]: dataset,
          dropped_count: validationDroppedCount,
          row_count: rows.length,
          missing_fields: Array.from(missingFieldCounts.entries())
            .map(([fields, count]) => `${fields}:${count}`)
            .join(';'),
          ...(purgedCount > 0 ? { purged_count: purgedCount } : {}),
        })
      }
      return { bytesWritten: totalBytes, droppedCount }
    },
  })

  /**
   * The per-row withholding verdict `readRowsSince` applies after its purge
   * fence and dataset-wide source verdict, shared with `exportWithheld` so a
   * caller revalidating rows it already read gets the export seam's answer,
   * not a copy of it. The attribution and entrypoint columns must already be
   * on `row`. A corrupt/unreadable list makes `resolve` throw; we let it
   * propagate so the caller fails closed (LLP 0080 #fail-safe), never a
   * silent skip.
   *
   * @param {Record<string, unknown>} row
   * @param {string} dataset
   * @param {string | undefined} attributionColumn
   * @param {string | undefined} entrypointColumn
   * @returns {'cwd' | 'source' | 'unattributed' | undefined}
   */
  function rowWithholdReason(row, dataset, attributionColumn, entrypointColumn) {
    // @ref LLP 0070#enforce [implements]: per-row export filter, derived from the row's own `cwd` at export time (no cache-schema marker, retroactive over already-cached rows); `cwd` is forced into the scan by `readRowsSince` so a caller's `columns` projection can't bypass this filter
    // @ref LLP 0069#enforce [implements]: the export-seam half of the local-only directory withholding
    const cwd = row.cwd
    if (usagePolicyResolver && typeof cwd === 'string' && cwd !== '') {
      const verdict = usagePolicyResolver.resolve(cwd)
      // @ref LLP 0655#unreadable [implements]: a drop advances the watermark for good, so a guess that may be over in a minute stops the export instead
      if (verdict.undetermined === 'unreadable') throw new FolderMemoryUnreadableError(String(verdict.governedBy))
      if (verdict.class !== 'full') return 'cwd'
    }
    // @ref LLP 0188#opt-out [implements]: a row attributed to an
    // opted-out picker source on a machine with a central layer is
    // withheld from the payload, and `readRowsSince` drops it with the same
    // drop-but-advance semantics as the `cwd` filter above, so a sink's
    // watermark still moves past a withheld row (LLP 0070#incremental).
    if (!sourceWithholdResolver || attributionColumn === undefined) return undefined
    const attributionValue = row[attributionColumn]
    // @ref LLP 0192#fail-closed [implements]: a row with no usable
    // attribution value cannot be tied to any synced source, so it is
    // withheld once any of this dataset's declared owners (the picker
    // sources whose plugin lists the dataset in `contributes.datasets`)
    // is opted out, instead of shipped (pre-0192, every unattributed
    // row escaped both withhold rules). Opting out `codex` alone
    // leaves the unattributed path disarmed. For the bundled catalog,
    // only an opt-out on a raw gateway row (`raw-anthropic`/
    // `raw-openai`) arms it.
    if (typeof attributionValue !== 'string' || attributionValue === '') {
      return sourceWithholdResolver.shouldWithholdUnattributed?.(dataset) === true ? 'unattributed' : undefined
    }
    // @ref LLP 0346#entrypoint-refinement [implements]: a row whose
    // `client_name` belongs to one client but whose `entrypoint` is
    // claimed by another (`claude-desktop` stamping `client_name:
    // "claude"`) is withheld when EITHER source is opted out; the
    // `client_name` test is unchanged, so nothing that was withheld
    // before is shipped now.
    const withholdRow = sourceWithholdResolver.shouldWithhold(attributionValue) ||
      sourceWithholdResolver.shouldWithholdEntrypoint?.(
        attributionValue,
        entrypointColumn === undefined ? undefined : row[entrypointColumn]
      ) === true
    return withholdRow ? 'source' : undefined
  }

  /**
   * Drain legacy captured rows before reconciling them, so they cannot
   * reappear on the next flush. New snapshot writes bypass the spool.
   * @param {string} dataset
   */
  async function drainSpoolForReconcile(dataset) {
    for (const table of await discoverSpoolTables(cacheRoot)) {
      if (datasetForTablePath(cacheRoot, table) === dataset) await service.flushTable(table, { force: true })
    }
  }

  /** @type {ExtendedQueryStorageService} */
  const service = {
    cacheRoot,

    cacheTablePath(dataset, partitionSegments) {
      return cacheTablePath(cacheRoot, dataset, partitionSegments)
    },

    async appendRows(tablePath, columns, rows) {
      const dataset = datasetForTablePath(cacheRoot, tablePath) ?? 'unknown'
      await withSpan(
        'cache.append',
        {
          [Attr.COMPONENT]: 'cache',
          [Attr.OPERATION]: 'cache.append',
          [Attr.DATASET]: dataset,
          row_count: rows.length,
          status: 'ok',
        },
        async (span) => {
          const recorded = recordRows(dataset, columns, survivingRows(rows))
          span.setAttribute('redacted_row_count', recorded.redacted)
          const { bytesWritten, pendingBytes } = await spool.append(tablePath, columns, recorded.rows)
          span.setAttribute('bytes_written', bytesWritten)
          span.setAttribute('pending_bytes', pendingBytes)
          span.setAttribute('spooled', true)
          if (pendingBytes >= DEFAULT_SPOOL_BYTES_THRESHOLD) {
            void service.flushTable(tablePath, { reason: 'size_threshold' }).catch(() => undefined)
          }
        },
        { component: 'cache' }
      )
    },

    tableExists(tablePath) {
      const dir = resolveIcebergDir(tablePath)
      return icebergTableExists(dir) || spool.hasPendingSync(tablePath)
    },

    hasPendingSync(tablePath) {
      return spool.hasPendingSync(tablePath)
    },

    tableUrl(tablePath) {
      return icebergTableUrl(resolveIcebergDir(tablePath))
    },

    // @ref LLP 0040#storage-api-extension [implements]: back-compatible
    // `opts.since`: absent ⇒ byte-for-byte the pre-existing full scan, so every
    // current caller is untouched until it opts in. When set, the scan yields
    // only rows newer than the watermark (null-seq legacy rows always yielded).
    // @ref LLP 0417#operation [implements]: scope survives the first fence; long streams refresh at bounded intervals
    async *readRows(tablePath, columns, opts) {
      sessionPurges.refresh()
      const since = opts?.since !== undefined ? continuationToSeq(opts.since) : undefined
      const projected = columns?.filter((c) => !INTERNAL_FIELDS.includes(c))
      const scanColumns = projected ? [...new Set([...projected, 'session_id', 'org', 'node_id', 'src_id', 'dst_id'])] : projected
      const scanOpts = since !== undefined ? { since, includeLegacy: opts?.includeLegacy } : undefined
      let scanned = 0
      for await (const row of scanRowsFromTable(resolveIcebergDir(tablePath), scanColumns, scanOpts)) {
        if (scanned++ % 1024 === 0) sessionPurges.refresh()
        if (sessionPurges.has(row)) continue
        for (const f of INTERNAL_FIELDS) delete row[f]
        yield projected ? projectRow(row, projected) : row
      }
    },

    // Exact lookup sibling for plugin hot paths. Keeping this separate from
    // the incremental read options prevents a pruning hint from being
    // confused with a predicate whose result callers rely on.
    async *readRowsWhere(tablePath, columns, whereIn) {
      sessionPurges.refresh()
      const projected = columns?.filter((c) => !INTERNAL_FIELDS.includes(c))
      const scanColumns = projected ? [...new Set([...projected, 'session_id', 'org', 'node_id', 'src_id', 'dst_id'])] : projected
      let scanned = 0
      for await (const row of scanRowsFromTable(resolveIcebergDir(tablePath), scanColumns, { whereIn })) {
        if (scanned++ % 1024 === 0) sessionPurges.refresh()
        if (sessionPurges.has(row)) continue
        for (const f of INTERNAL_FIELDS) delete row[f]
        yield projected ? projectRow(row, projected) : row
      }
    },

    // @ref LLP 0040#storage-api-extension [implements]: cursor-aware sibling
    // for sinks that advance a per-(sink, partition) watermark. `_hyp_ingest_seq`
    // is an INTERNAL_FIELD stripped from the row, so a sink reading `readRows`
    // can't learn the high-water seq; `readRowsSince` reads it to derive the
    // `after` token, then strips it so the seq never reaches the wire payload.
    // `includeLegacy` (default true) governs pre-upgrade null-seq rows: a sink
    // with no durable watermark passes true (export the backlog once); once it
    // has a watermark it passes false (the backlog is already shipped), so the
    // one-time migration never re-exports on every tick (LLP 0040 §6 risk #1).
    async *readRowsSince(tablePath, opts = {}) {
      sessionPurges.refresh()
      usagePolicyResolver?.refresh?.()
      const since = continuationToSeq(opts.since)
      const dataset = datasetForTablePath(cacheRoot, tablePath) ?? 'unknown'
      const projected = opts.columns?.filter((c) => !INTERNAL_FIELDS.includes(c))
      // @ref LLP 0647#server-skip [implements]: off only for the server cache, by kernel option, not config
      // The server's cache stores rows a client already redacted on the way out; it skips this pass.
      const needsRedaction = exportRedaction && (projected === undefined || projected.some(column => !isExportIdentityColumn(column)))
      // @ref LLP 0070#enforce [constrained-by]: withholding must not depend on
      // the caller's projection. The filter reads each row's own `cwd`; a
      // `columns` projection that omits `cwd` would leave the projected row
      // cwd-less, the filter would treat it as cwd-less, and a local-only row
      // would be FORWARDED. So when a resolver is configured, force `cwd` into
      // the scan regardless of `columns`, then strip it back off the yielded row
      // if the caller didn't ask for it: the projection contract is honored,
      // but the guarantee never rides on callers remembering to include `cwd`.
      // (`projected === undefined` means "all columns", which already carries
      // `cwd`; no forcing and no stripping needed.)
      const forceCwd = usagePolicyResolver !== undefined && projected !== undefined && !projected.includes('cwd')
      // @ref LLP 0188#opt-out [implements]: same not-bypassable-by-projection
      // guarantee as `cwd` above, but the forced column is dataset-specific
      // (`attributionColumnFor`) rather than a fixed name; `undefined` means
      // this dataset declared no `attribution_column`, so nothing is forced
      // and no row of this dataset is ever withheld on this basis.
      const attributionColumn = sourceWithholdResolver?.attributionColumnFor(dataset)
      const forceAttribution =
        attributionColumn !== undefined && projected !== undefined && !projected.includes(attributionColumn)
      // @ref LLP 0346#entrypoint-refinement [implements]: the second
      // attribution axis, forced in on the same not-bypassable-by-projection
      // terms as the first. A dataset without the column costs one ignored
      // name in the projection (icebird intersects the wanted set with the
      // table schema) and the refinement then never fires.
      const entrypointColumn = sourceWithholdResolver?.entrypointColumnFor?.(dataset)
      const forceEntrypoint =
        entrypointColumn !== undefined && projected !== undefined && !projected.includes(entrypointColumn)
      // @ref LLP 0188#enforcement-scope [implements]: a dataset with no
      // attribution column, all of whose contributing sources are opted out,
      // is withheld wholesale; per-row filtering can never fire for it, so
      // this dataset-scoped verdict is the only way its opt-out is honored.
      // Evaluated per read (not hoisted further) so the resolver's live
      // withheld set applies; a corrupt-store throw here propagates like the
      // per-row one below and fails the partition read closed.
      const withholdDataset = sourceWithholdResolver?.shouldWithholdDataset?.(dataset) === true
      /** @type {string[] | undefined} */
      let scanColumns = projected
      if (forceCwd || forceAttribution || forceEntrypoint) {
        scanColumns = [...(/** @type {string[]} */ (projected))]
        if (forceCwd) scanColumns.push('cwd')
        if (forceAttribution) scanColumns.push(/** @type {string} */ (attributionColumn))
        if (forceEntrypoint) scanColumns.push(/** @type {string} */ (entrypointColumn))
      }
      if (scanColumns) scanColumns = [...new Set([...scanColumns, 'session_id', 'org', 'node_id', 'src_id', 'dst_id'])]
      // File-output masking needs the tool identity and arguments even when a
      // sink asks only for content_text. Project again after redaction.
      if (needsRedaction && scanColumns && dataset === 'ai_gateway_messages') {
        scanColumns = [...new Set([...scanColumns, 'part_type', 'tool_name', 'tool_call_id', 'tool_result_for', 'tool_args', 'conversation_id'])]
      }
      // Running high-water of REAL (non-null) seqs seen so far, seeded with the
      // incoming watermark. `after` is this monotonic max, so a null-seq legacy
      // row never advances the watermark and progress never regresses even when
      // the scan visits seqs out of order (interleaved sources; LLP 0040 risk #3).
      let high = since
      let droppedRowCount = 0
      /** @type {Set<string>} */
      const droppedCwdHashes = new Set()
      let droppedSourceRowCount = 0
      let droppedUnattributedRowCount = 0
      let purgedRowCount = 0
      let scanned = 0
      const redactor = createExportRedactor(redaction)
      try {
        for await (const row of scanRowsFromTable(resolveIcebergDir(tablePath), scanColumns, { since, includeLegacy: opts.includeLegacy })) {
          if (scanned++ % 1024 === 0) sessionPurges.refresh()
          const seq = seqValue(row[INGEST_SEQ_COLUMN.name])
          if (seq !== null && seq > high) high = seq
          for (const f of INTERNAL_FIELDS) delete row[f]
          /** @type {SinkContinuation} */
          const after = { v: 1, seq: high.toString() }
          if (sessionPurges.has(row)) {
            purgedRowCount += 1
            yield { after, dropped: true }
            continue
          }
          // @ref LLP 0070#incremental [constrained-by]: a withheld row is dropped from the payload but its `after` still advances the cursor across it (drop-but-advance)
          // A corrupt/unreadable list makes `resolve` throw; we let it propagate
          // so the partition read fails and the sink's per-partition retry leaves
          // the watermark untouched (LLP 0080 #fail-safe), never a silent skip.
          if (withholdDataset) {
            droppedRowCount += 1
            droppedSourceRowCount += 1
            yield { after, dropped: true }
            continue
          }
          const withheld = rowWithholdReason(row, dataset, attributionColumn, entrypointColumn)
          if (withheld !== undefined) {
            droppedRowCount += 1
            if (withheld === 'cwd') droppedCwdHashes.add(hashCwd(/** @type {string} */ (row.cwd)))
            else droppedSourceRowCount += 1
            if (withheld === 'unattributed') droppedUnattributedRowCount += 1
            yield { after, dropped: true }
            continue
          }
          // Keep forced context through redaction, then honor the sink's
          // projection so none of those extra columns reaches its payload.
          // @ref LLP 0503#export-seam [implements]: redact copies after withholding and before any sink sees content; local query reads remain unchanged
          const redacted = needsRedaction ? await redactor.redact(row) : row
          yield { row: projected ? projectRow(redacted, projected) : redacted, after }
        }
      } finally {
        await redactor.close()
        const overBudget = redactor.overBudgetRows()
        if (overBudget > 0) logger.warn('cache.export_redaction_over_budget', { [Attr.DATASET]: dataset, row_count: overBudget })
      }
      // Per-partition aggregate on the export read; cwds are hashed, never raw
      // paths in dev telemetry (LLP 0080 #telemetry). Emitted only when the scan
      // completes normally, so a corrupt-list throw reports no partial drop.
      if (droppedRowCount > 0 || purgedRowCount > 0) {
        logger.debug('usage_policy.export_drop', {
          [Attr.COMPONENT]: 'cache',
          [Attr.DATASET]: dataset,
          dropped_row_count: droppedRowCount,
          distinct_cwd_count: droppedCwdHashes.size,
          // Purge-fence drops are not a usage-policy withholding; kept
          // separate so neither count is read as the other.
          ...(purgedRowCount > 0 ? { purged_row_count: purgedRowCount } : {}),
          ...(droppedSourceRowCount > 0 ? { dropped_source_row_count: droppedSourceRowCount } : {}),
          // Separate count so the fail-closed rule's over-withholding is
          // observable in the field, not inferred (LLP 0192 #consequences).
          ...(droppedUnattributedRowCount > 0 ? { dropped_unattributed_row_count: droppedUnattributedRowCount } : {}),
        })
      }
    },

    // Bounded to the rows handed in: one purge-store stat, one dataset
    // verdict, then the shared per-row verdict, whose `cwd` walk is memoized
    // per directory inside the resolver's TTL.
    exportWithheld(tablePath, rows) {
      sessionPurges.refresh()
      usagePolicyResolver?.refresh?.()
      const dataset = datasetForTablePath(cacheRoot, tablePath) ?? 'unknown'
      if (sourceWithholdResolver?.shouldWithholdDataset?.(dataset) === true) return rows.length
      const attributionColumn = sourceWithholdResolver?.attributionColumnFor(dataset)
      const entrypointColumn = sourceWithholdResolver?.entrypointColumnFor?.(dataset)
      let withheld = 0
      for (const row of rows) {
        if (sessionPurges.has(row) || rowWithholdReason(row, dataset, attributionColumn, entrypointColumn) !== undefined) withheld += 1
      }
      return withheld
    },

    // Cheap, no cache I/O: two small machine-local reads at most. Consumers
    // that derive durable state from `readRowsSince`'s withholding verdicts
    // (the GitHub observed-repos sidecar) compare this digest across ticks to
    // notice a policy change without re-reading history; a machine with no
    // resolver configured reads as a constant policy.
    // @ref LLP 0367#policy-fingerprint [implements]: the storage seam that composes the resolver halves into one comparable digest
    exportPolicyFingerprint() {
      const usage = usagePolicyResolver?.fingerprint?.() ?? 'none'
      const source = sourceWithholdResolver?.fingerprint?.() ?? 'none'
      return `v1 usage:${usage} source:${source}`
    },

    async dataSourceForTable(tablePath) {
      const unfiltered = await dataSourceForTable(resolveIcebergDir(tablePath))
      if (!unfiltered) return null
      const source = filterPurgedSessions(unfiltered, sessionPurges)
      const publicColumns = source.columns.filter((c) => !INTERNAL_FIELDS.includes(c))
      /** @type {ScannableDataSource} */
      const wrapped = {
        numRows: source.numRows,
        columns: publicColumns,
        scan(options) {
          // Internal fields are hidden by PROJECTION, not by rebuilding every
          // row: the inner scan is always given an explicit column list with
          // the internal fields already stripped (the advertised public set
          // when the caller asked for everything), so the rows it yields never
          // carry an internal column and can be passed through untouched. The
          // previous per-row rebuild (filter columns, re-key cells, re-spread
          // resolved) allocated ~5 objects per row on every query, which
          // dominated scan-side garbage on large datasets.
          const requested = options?.columns
          const columns = requested
            ? requested.filter((c) => !INTERNAL_FIELDS.includes(c))
            : publicColumns
          const inner = source.scan({ ...options, columns })
          return {
            appliedWhere: inner.appliedWhere,
            appliedLimitOffset: inner.appliedLimitOffset,
            rows: () => inner.rows(),
          }
        },
      }
      // @ref LLP 0055 [implements]: forward the column-stream hook so the
      // engine's streaming-aggregate fast path stays lit through the storage
      // wrapper; internal fields are not advertised, so the engine can never
      // request one here.
      if (typeof source.scanColumn === 'function') {
        wrapped.scanColumn = (options) => /** @type {NonNullable<AsyncDataSource['scanColumn']>} */ (source.scanColumn)(options)
      }
      // Icebird's prepared scan is safe to expose after applying the same
      // internal-field projection to its logical schema. Squirreling plans
      // requests from this schema, so no prepared demand can name an internal
      // field and the inner source returns only the requested public fields.
      // @ref LLP 0294#transparent-wrappers [implements]: storage preserves native batches without advertising internal cache fields
      if (source.schema && source.prepareScan) {
        const prepareScan = source.prepareScan
        wrapped.schema = {
          fields: source.schema.fields.filter((field) => !INTERNAL_FIELDS.includes(field.name)),
        }
        wrapped.prepareScan = (request) => prepareScan.call(source, request)
      }
      return wrapped
    },

    async flushTable(tablePath, opts = {}) {
      const dataset = datasetForTablePath(cacheRoot, tablePath) ?? 'unknown'
      return withSpan(
        'cache.flush',
        {
          [Attr.COMPONENT]: 'cache',
          [Attr.OPERATION]: 'cache.flush',
          [Attr.DATASET]: dataset,
          flush_reason: opts.reason ?? 'manual',
          force: opts.force === true,
          status: 'ok',
        },
        async (span) => {
          const result = await spool.flushTable(tablePath, opts)
          span.setAttribute('row_count', result.rowCount)
          span.setAttribute('chunk_count', result.chunkCount)
          span.setAttribute('bytes_written', result.bytesWritten)
          span.setAttribute('pending_bytes', result.pendingBytes)
          span.setAttribute('dropped_count', result.droppedCount)
          span.setAttribute('flushed', result.flushed)
          return result
        },
        { component: 'cache' }
      )
    },

    async flushAll(opts = {}) {
      return withSpan(
        'cache.flush_all',
        {
          [Attr.COMPONENT]: 'cache',
          [Attr.OPERATION]: 'cache.flush_all',
          flush_reason: opts.reason ?? 'manual',
          force: opts.force === true,
          status: 'ok',
        },
        async (span) => {
          const result = await spool.flushAll(opts)
          span.setAttribute('row_count', result.rowCount)
          span.setAttribute('chunk_count', result.chunkCount)
          span.setAttribute('bytes_written', result.bytesWritten)
          span.setAttribute('pending_bytes', result.pendingBytes)
          span.setAttribute('dropped_count', result.droppedCount)
          span.setAttribute('flushed', result.flushed)
          return result
        },
        { component: 'cache' }
      )
    },

    async appendRowsToPartition(dataset, partitionSegments, columns, rows) {
      return withSpan(
        'cache.append_partition',
        {
          [Attr.COMPONENT]: 'cache',
          [Attr.OPERATION]: 'cache.append_partition',
          [Attr.DATASET]: dataset,
          row_count: rows.length,
          status: 'ok',
        },
        async (span) => {
          const recorded = recordRows(dataset, columns, rowsWithFolder(dataset, columns, survivingRows(rows)))
          span.setAttribute('redacted_row_count', recorded.redacted)
          const result = await appendRowsToPartitionImpl(cacheRoot, dataset, partitionSegments, columns, recorded.rows, { filterRows: survivingRows })
          span.setAttribute('bytes_written', result.bytesWritten)
          span.setAttribute('appended', result.appended)
        },
        { component: 'cache' }
      )
    },

    async reconcileRows(dataset, columns, rows, scope) {
      await drainSpoolForReconcile(dataset)
      if (!snapshotCommittable(dataset, columns, rows)) return 0
      return reconcileCacheRows({ cacheRoot, dataset, columns, rows: recordRows(dataset, columns, rows).rows, scope,
        declaration: getDeclaration?.(dataset), filterRows: survivingRows, reserveSeq: seqAllocator.reserve })
    },

    async reconcileRowsBatch(dataset, columns, snapshots) {
      snapshots = snapshots.filter(snapshot => snapshotCommittable(dataset, columns, snapshot.rows))
      if (!snapshots.length) return 0
      await drainSpoolForReconcile(dataset)
      return reconcileCacheSnapshots({ cacheRoot, dataset, columns,
        snapshots: snapshots.map(snapshot => {
          const recorded = recordRows(dataset, columns, snapshot.rows).rows
          return recorded === snapshot.rows ? snapshot : { ...snapshot, rows: recorded }
        }),
        declaration: getDeclaration?.(dataset), filterRows: survivingRows, reserveSeq: seqAllocator.reserve })
    },

    claimReconcileScope(dataset, where) {
      return claimReconcileScopeImpl(cacheRoot, dataset, where)
    },

    discoverCachePartitions(scope) {
      return discoverCachePartitionsImpl(cacheRoot, scope)
    },

    // @ref LLP 0027#open-questions [implements]: read-only spool surface so
    // `hyp backfill` can dedupe against rows captured live but not yet flushed,
    // which the committed-partition scan cannot see. Inspection-only: never
    // rotates or advances flush progress, so it is safe alongside live capture.
    async *readSpooledRows(dataset, columns) {
      if (!dataset) return
      sessionPurges.refresh()
      /** @type {string[]} */
      let tables = []
      try {
        tables = await discoverSpoolTables(cacheRoot)
      } catch {
        return
      }
      let scanned = 0
      for (const tablePath of tables) {
        if (datasetForTablePath(cacheRoot, tablePath) !== dataset) continue
        for await (const row of spool.readSpooledRows(tablePath)) {
          if (scanned++ % 1024 === 0) sessionPurges.refresh()
          if (sessionPurges.has(row)) continue
          for (const f of INTERNAL_FIELDS) delete row[f]
          yield columns ? projectRow(row, columns) : row
        }
      }
    },

    pendingInfo(tablePath) {
      return spool.pendingInfo(tablePath)
    },
  }
  return service
}

/**
 * Narrow a spooled row to the requested columns. Keeps the spool reader
 * parity with `readRows`, which projects committed rows to the same
 * column subset, so a caller folding both into one seen-set compares
 * like-for-like keys.
 *
 * @param {Record<string, unknown>} row
 * @param {string[]} columns
 * @returns {Record<string, unknown>}
 */
function projectRow(row, columns) {
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const col of columns) {
    if (col in row) out[col] = row[col]
  }
  return out
}
