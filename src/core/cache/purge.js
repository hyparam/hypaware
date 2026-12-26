// @ts-check

import path from 'node:path'
import fs from 'node:fs/promises'

import { isUnanswered, scopeGovernance } from '../usage-policy/matcher.js'
import { discoverCachePartitions, isPartitionMutationBusy, PARTITION_MUTATION_BUSY_ERROR_KIND, readCursorSync, writeCursor, withPartitionMutationLock } from './partition.js'
import { deleteMatchingRows, scanRowsFromTable } from './iceberg/store.js'
import { resolveIcebergDir } from './storage.js'
import { queueCacheCleanup, isUncommittedCacheGeneration } from './purge-cleanup.js'
import { sessionGraphNodeId } from './session-purges.js'
import { Attr, getLogger } from '../observability/index.js'

/**
 * @import { PurgeSummary, PurgeTarget } from '../../../src/core/cache/types.js'
 */

/**
 * Delete already-cached rows from the local query cache, cache-only: purge
 * never contacts a sink or the remote and never deletes exported copies
 * (LLP 0104's local primitive; LLP 0417 orchestrates server deletion
 * separately). The deletion mechanism is Iceberg position-deletes
 * ({@link deleteMatchingRows}), which preserve surviving rows' `part_id`
 * identity and every sink's `_hyp_ingest_seq` watermark (see that function).
 *
 * Four target shapes (LLP 0104 decision):
 *
 *  - `{ kind: 'subtree', path }`, rows whose `cwd` equals or descends from
 *    `path` (the LLP 0049 §scope ancestor rule via {@link scopeGovernance}, so a
 *    row recorded under one spelling of a directory is still purged when the
 *    target names the other), regardless of the path's usage class: an explicit
 *    purge may remove any data, `local-only` and synced included.
 *  - `{ kind: 'session', id }`, one session's rows. `session_id` is the
 *    partition key (LLP 0030); the predicate still scans every partition
 *    because the on-disk cache is partitioned by source, not session.
 *  - `{ kind: 'ignored', resolver }`, every row whose `cwd` currently
 *    resolves to `ignore` from either source (dotfile or machine-local entry,
 *    LLP 0103), the review skill's bulk step.
 *  - `{ kind: 'all' }`, every recorded row, wholesale.
 *
 * Returns aggregate counts plus the distinct set of purged `cwd`s, so the
 * caller can resolve each and emit the resurrection warning for any that
 * still resolves `full` (the next backfill would re-import it, LLP 0104
 * §resurrection), and (for `subtree`) the rows deliberately *not* purged
 * because this filesystem did not confirm their lookalike spelling is the
 * directory named: either it really is a different directory, or it could not
 * be `stat`ed at all, and only the first of those is a verdict the filesystem
 * actually gave (LLP 0104 §spellings).
 *
 * A partition whose mutation guard another process holds is recorded in
 * `partitionsSkipped` and the run continues; the caller owes the operator that
 * list and a failure, because those partitions may still hold matching rows.
 * A later non-busy failure still aborts the run, and carries out with it the
 * skips recorded so far ({@link purgeSkipsFrom}), the cleanup jobs admitted so
 * far ({@link purgeCleanupFrom}), and the purged directories and near-misses
 * observed so far ({@link purgeObservationsFrom}).
 *
 * @ref LLP 0104 [implements]: the destructive verb's cache-only row removal, keyed off targets not marking events
 * @param {{ cacheRoot: string, target: PurgeTarget, onCleanupQueued?: (id: string) => Promise<void>, deps?: { realpathSync?: (p: string) => string, statSync?: (p: string) => { dev: number, ino: number } } }} args
 *   `deps` injects the filesystem seam the subtree spelling predicate consults.
 *   No production caller passes it; it exists because whether two spellings of
 *   one name are one directory is a property of the *volume*, and a test host
 *   has only the one it is running on.
 * @returns {Promise<PurgeSummary>}
 */
export async function purgeCache({ cacheRoot, target, deps, onCleanupQueued }) {
  /** @type {Set<string>} */
  const purgedCwds = new Set()
  // The predicate accepts a row before its batch commits, so what it records
  // reaches `purgedCwds` only once the delete call that visited it returned.
  // A call that throws may have committed some batches and not others; its
  // directories are dropped rather than reported as purged.
  /** @type {Set<string>} */
  const visitedCwds = new Set()
  /** @type {{ rows: number, cwds: Set<string> }} */
  const retainedAliases = { rows: 0, cwds: new Set() }
  /** @type {Set<string>} */
  const leftFolders = new Set()
  const { predicate, columns } = buildPredicate(target, visitedCwds, retainedAliases, deps, leftFolders)

  const partitions = await discoverCachePartitions(cacheRoot)
  let rowsDeleted = 0
  let partitionsAffected = 0
  const cacheCleanup = new Set()
  /** @type {{ partition: string, error: string }[]} */
  const partitionsSkipped = []

  for (const part of partitions) {
    await withPartitionMutationLock(part.path, async () => {
      const tableDir = resolveIcebergDir(part.path)
      // Retired epochs can still be read by a reader holding an older
      // generation. Session purges cover them under the partition lock too.
      // Physical files and historical snapshots require separate reclamation.
      const tables = new Set([tableDir])
      if (target.kind === 'session') {
        for (const entry of await fs.readdir(part.path, { withFileTypes: true })) {
          if (entry.isDirectory() && /^(?:epoch=\d+|table(?:-[a-zA-Z0-9-]+)?)$/.test(entry.name)) tables.add(path.join(part.path, entry.name))
        }
      }
      let queued = false
      // `queueCacheCleanup` requires a managed generation (a `table*` or
      // `epoch=N` child) to admit into; a legacy partition's live table is
      // the partition directory itself (`tableDir === part.path`), which has
      // no such child and would throw, aborting this partition's delete. Skip
      // admission for it rather than the delete: the row is still
      // position-deleted, only the physical cleanup job is skipped, and
      // unmanaged legacy tables are already documented as not certified erased.
      const beforeDelete = target.kind === 'session' && tableDir !== part.path ? async () => {
        if (queued) return
        const id = await queueCacheCleanup(cacheRoot, part.path)
        cacheCleanup.add(id)
        await onCleanupQueued?.(id)
        queued = true
      } : undefined
      let affected = false
      for (const current of tables) {
        if (current !== tableDir && await isUncommittedCacheGeneration(current)) continue
        let names
        try { names = await fs.readdir(path.join(current, 'metadata')) } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' && current === tableDir && part.rowCount === 0) continue
          throw error
        }
        if (!names.some(name => name.endsWith('.metadata.json'))) {
          if (current !== tableDir || part.rowCount > 0) throw new Error('Purge found a published generation without table metadata')
          continue
        }
        const result = await deleteMatchingRows(current, predicate, { columns, beforeDelete })
        for (const cwd of visitedCwds) purgedCwds.add(cwd)
        visitedCwds.clear()
        if (result.rowsDeleted === 0) continue
        rowsDeleted += result.rowsDeleted
        affected = true
        if (current === tableDir) await refreshCursorRowCount(part.path, tableDir)
      }
      if (affected) partitionsAffected++
    }).catch(error => {
      // A guard held elsewhere is later work, not a failed run: nothing was
      // mutated under it, so that partition keeps its rows for a rerun. The
      // guard refuses on sight (LLP 0417 #cache-mutation-guard: no polling, no
      // waiter queue) and a daemon compaction holds one for as long as its
      // rewrite takes, so rethrowing abandoned every partition behind this one
      // in discovery order. Carrying on is what the flush path already does
      // with its tables (LLP 0333 #every-table-before-failure). Any other
      // failure still aborts the run.
      if (!isPartitionMutationBusy(error)) {
        // The skip list, the cleanup ids and the observations are returned on
        // completion alone, so this throw is about to discard their only copy.
        // Carry them out on the error: those partitions may still hold
        // matching rows, the cleanup jobs admitted before the abort are
        // durable and still run, and a directory whose rows were deleted
        // still owes the resurrection warning (LLP 0104 §resurrection).
        if (error instanceof Error) {
          const carried = /** @type {{ partitionsSkipped?: { partition: string, error: string }[], cacheCleanup?: string[], purgedCwds?: string[], retainedAliasRows?: number, retainedAliasCwds?: string[] }} */ (error)
          carried.partitionsSkipped = partitionsSkipped
          carried.cacheCleanup = [...cacheCleanup]
          carried.purgedCwds = [...purgedCwds]
          carried.retainedAliasRows = retainedAliases.rows
          carried.retainedAliasCwds = [...retainedAliases.cwds]
        }
        throw error
      }
      partitionsSkipped.push({ partition: part.path, error: error.message })
      // The dataset, never the partition path: a log is dev telemetry (LLP 0080
      // #telemetry), and the path reaches the operator on the command's stderr.
      getLogger('cache').warn('purge.partition_skipped', {
        [Attr.COMPONENT]: 'cache-purge',
        [Attr.OPERATION]: 'purge.partition',
        [Attr.DATASET]: part.dataset,
        [Attr.ERROR_KIND]: PARTITION_MUTATION_BUSY_ERROR_KIND,
        status: 'skipped',
      })
    })
  }

  return {
    rowsDeleted,
    partitionsAffected,
    ...(target.kind === 'session' ? { cacheCleanup: [...cacheCleanup] } : {}),
    purgedCwds: [...purgedCwds],
    retainedAliasRows: retainedAliases.rows,
    retainedAliasCwds: [...retainedAliases.cwds],
    ...(leftFolders.size > 0 ? { leftFolders: [...leftFolders] } : {}),
    partitionsSkipped,
  }
}

/**
 * The busy-partition skips a {@link purgeCache} run had already recorded when
 * a non-busy failure aborted it, empty for any other thrown value.
 *
 * @param {unknown} error
 * @returns {{ partition: string, error: string }[]}
 */
export function purgeSkipsFrom(error) {
  const skipped = /** @type {{ partitionsSkipped?: unknown } | null | undefined} */ (error)?.partitionsSkipped
  return Array.isArray(skipped) ? skipped : []
}

/**
 * The cache cleanup jobs a {@link purgeCache} run had already admitted when a
 * non-busy failure aborted it, empty for any other thrown value. Their
 * journals are durable, so the aborted run still owes the operator this list.
 *
 * @param {unknown} error
 * @returns {string[]}
 */
export function purgeCleanupFrom(error) {
  const cleanup = /** @type {{ cacheCleanup?: unknown } | null | undefined} */ (error)?.cacheCleanup
  return Array.isArray(cleanup) ? cleanup : []
}

/**
 * What a {@link purgeCache} run had already established when a non-busy
 * failure aborted it: the directories whose rows a returned delete call
 * removed, and the near-miss rows it left in place. Empty for any other thrown
 * value. Partial by construction, since partitions after the abort were never
 * read.
 *
 * @param {unknown} error
 * @returns {{ purgedCwds: string[], retainedAliasRows: number, retainedAliasCwds: string[] }}
 */
export function purgeObservationsFrom(error) {
  const carried = /** @type {{ purgedCwds?: unknown, retainedAliasRows?: unknown, retainedAliasCwds?: unknown } | null | undefined} */ (error)
  return {
    purgedCwds: Array.isArray(carried?.purgedCwds) ? carried.purgedCwds : [],
    retainedAliasRows: typeof carried?.retainedAliasRows === 'number' ? carried.retainedAliasRows : 0,
    retainedAliasCwds: Array.isArray(carried?.retainedAliasCwds) ? carried.retainedAliasCwds : [],
  }
}

/**
 * Build the row predicate and the columns it reads for a purge target. The
 * predicate has a side effect: every `cwd` it accepts is recorded into
 * `purgedCwds`, so the caller can drive the resurrection warning off the
 * directories actually removed (not the target shape).
 *
 * @param {PurgeTarget} target
 * @param {Set<string>} purgedCwds
 * @param {{ rows: number, cwds: Set<string> }} retainedAliases sink for the
 *   `subtree` near-misses: rows whose `cwd` is spelled as if it were inside the
 *   target without this filesystem confirming the two spellings are one
 *   directory, whether because they are two directories with two inodes,
 *   because a spelling is no longer on disk, or because the `stat` could not be
 *   taken at all (any errno, not only `ENOENT`)
 * @param {{ realpathSync?: (p: string) => string, statSync?: (p: string) => { dev: number, ino: number } }} [deps]
 * @param {Set<string>} [leftFolders] sink for the deleted folders an `ignored` target leaves alone
 * @returns {{ predicate: (row: Record<string, unknown>) => boolean, columns: string[] }}
 */
function buildPredicate(target, purgedCwds, retainedAliases, deps, leftFolders) {
  /** @param {Record<string, unknown>} row */
  const noteCwd = (row) => {
    if (typeof row.cwd === 'string' && row.cwd !== '') purgedCwds.add(path.resolve(row.cwd))
  }

  switch (target.kind) {
    case 'subtree': {
      const base = path.resolve(target.path)
      // `proveAliases` is what makes this purge reach a row recorded under a
      // *respelling* of the target (NFD where the argument is NFC, or a case
      // variant) rather than only under a symlink spelling of it. It is opt-in
      // per call site because it is the deletion predicate that can afford it:
      // the widening is granted only for a pair of spellings the filesystem
      // reports as one `dev`/`ino`, never for a pair the fold merely folds
      // together, so it cannot delete rows for a directory the user did not
      // name. The unfolded default stays put at the CLI membership sites, whose
      // wrong direction is the harmless one.
      // @ref LLP 0104#spellings [implements]: purge asks the filesystem which spellings are one directory, and reports the ones it cannot prove
      const scopeDeps = { ...deps, component: 'cache-purge', proveAliases: true }
      // `scopeGovernance` canonicalizes both sides, which costs a `realpath`;
      // the predicate runs per row, and a cache holds many rows per distinct
      // `cwd`, so memoize the verdict per `cwd` for the lifetime of this one
      // purge run (short-lived by construction, so staleness is not a concern).
      // @ref LLP 0050#canonicalization [implements]: canonical-aware subtree purge, one `realpath` per distinct row `cwd`
      /** @type {Map<string, 'governs' | 'aliased' | 'outside'>} */
      const inScope = new Map()
      return {
        columns: ['cwd'],
        predicate: (row) => {
          if (typeof row.cwd !== 'string' || row.cwd === '') return false
          const cwd = path.resolve(row.cwd)
          let governed = inScope.get(cwd)
          if (governed === undefined) {
            governed = scopeGovernance(cwd, base, scopeDeps)
            inScope.set(cwd, governed)
          }
          if (governed === 'aliased') {
            // Deliberately retained, and counted so the caller can say so: a
            // silent non-deletion is indistinguishable from an empty cache.
            retainedAliases.rows++
            retainedAliases.cwds.add(cwd)
          }
          if (governed !== 'governs') return false
          noteCwd(row)
          return true
        },
      }
    }
    case 'session': {
      const nodeId = sessionGraphNodeId(target.id)
      return {
        columns: ['session_id', 'cwd', 'org', 'node_id', 'src_id', 'dst_id'],
        predicate: (row) => {
          if (row.session_id !== target.id && row.node_id !== nodeId && row.src_id !== nodeId && row.dst_id !== nodeId) return false
          if (target.org !== undefined && (row.org ?? '') !== target.org) return false
          noteCwd(row)
          return true
        },
      }
    }
    case 'ignored': {
      const resolver = target.resolver
      return {
        columns: ['cwd'],
        predicate: (row) => {
          if (typeof row.cwd !== 'string' || row.cwd === '') return false
          const verdict = resolver.resolve(row.cwd)
          // @ref LLP 0622#still-unmarked [implements]: only a folder someone marked ignore is purged, never one still waiting for an answer
          if (verdict.class !== 'ignore' || isUnanswered(verdict)) return false
          // @ref LLP 0655#purge [implements]: only a marker that is there, or a person's own marking, is a reason to delete
          if (verdict.remembered) {
            leftFolders?.add(path.dirname(/** @type {string} */ (verdict.governedBy)))
            return false
          }
          noteCwd(row)
          return true
        },
      }
    }
    case 'all': {
      return {
        columns: ['cwd'],
        predicate: (row) => {
          noteCwd(row)
          return true
        },
      }
    }
    default: {
      // Exhaustiveness guard: an unhandled target kind must never silently
      // delete nothing (a false "purged 0 rows" success). Fail loud instead.
      throw new Error(`purgeCache: unknown target kind '${/** @type {{ kind: string }} */ (target).kind}'`)
    }
  }
}

/**
 * Recompute a partition's `cursor.rowCount` from the live (post-delete) row
 * count, preserving every other cursor field. A stale `rowCount` is only a
 * status/telemetry number, not a correctness input for reads, but keeping it
 * honest after a purge avoids a partition that reports more rows than it can
 * yield. Mirrors retention.js's post-delete recount.
 *
 * @param {string} partitionDir
 * @param {string} tableDir
 * @returns {Promise<void>}
 */
async function refreshCursorRowCount(partitionDir, tableDir) {
  const cursor = readCursorSync(partitionDir)
  let count = 0
  try {
    for await (const _row of scanRowsFromTable(tableDir)) count++
  } catch {
    return // leave the cursor as-is rather than write a guessed count
  }
  await writeCursor(partitionDir, { ...cursor, rowCount: count })
}
