// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
// icebird, hyparquet and squirreling are imported inside the functions that use
// them: together they are about 180 modules, and nearly every `hyp` command and
// test reaches this file without touching a table. The `icebird/src/*` paths
// are public through its `exports` map; its top-level API has no schema-update
// or delete-file primitives (icebird#25).

import { createLocalIcebergIO, tableUrlForDir } from './resolver.js'
import {
  icebergSchemaForColumns,
  mergeFieldIdsFromTable,
  rowsToIcebergRecords,
} from './schema.js'
import {
  partitionSpecForDeclaration,
  sortColumnsForDeclaration,
  validatePartitionSpecStability,
} from '../../iceberg/partition-spec.js'
import { INGEST_SEQ_COLUMN } from '../streaming-reader.js'
import { withheldStringTimestampBounds } from '../../query/string-timestamp-bounds.js'

/**
 * @import { ColumnSpec, ScannableDataSource } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { AppendOptions } from '../../../../src/core/cache/types.js'
 * @import { CachePartitioningDeclaration } from '../../../../src/core/iceberg/types.js'
 * @import { Catalog, Lister, Manifest, ManifestEntry, PartitionSpec, Resolver, Schema, TableMetadata } from 'icebird/src/types.js'
 * @import { AsyncDataSource, AsyncRow, ColumnVector, ExprNode } from 'squirreling'
 * @import { AsyncBuffer, FileMetaData, ParquetQueryFilter, SchemaTree } from 'hyparquet'
 */

/**
 * Reusable cache for the local IO pair. Constructed once per process,
 * the resolver/lister are pure functions over the filesystem so there's
 * no per-table state to worry about.
 *
 * @type {Promise<{ resolver: Resolver, lister: Lister }> | null}
 */
let cachedIO = null

function getLocalIO() {
  cachedIO ??= createLocalIcebergIO()
  return cachedIO
}

/**
 * @param {string} tablePath
 * @returns {string}
 */
export function tableUrl(tablePath) {
  return tableUrlForDir(tablePath)
}

/**
 * @param {string} tablePath
 * @returns {boolean}
 */
export function tableExists(tablePath) {
  const metadataDir = path.join(tablePath, 'metadata')
  try {
    return fs.readdirSync(metadataDir).some((entry) => /\.metadata\.json$/.test(entry))
  } catch {
    return false
  }
}

/**
 * Append `rows` to the Iceberg table rooted at `tablePath`, creating
 * the table on first use. Returns the byte size of the newest data
 * files written by this append so callers can populate
 * `bytes_written` on observability spans.
 *
 * When `options.declaration` is provided:
 * - **New tables** are created with an Iceberg partition spec derived
 *   from the declaration.
 * - **Existing tables** validate schema evolution (stable field IDs,
 *   no partition-column removal/type changes, no new required columns)
 *   and reject partition-spec drift.
 *
 * @param {string} tablePath
 * @param {readonly ColumnSpec[]} columns
 * @param {Record<string, unknown>[]} rows
 * @param {AppendOptions} [options]
 * @returns {Promise<{ tableUrl: string, appended: boolean, bytesWritten: number }>}
 */
export async function appendRowsToTable(tablePath, columns, rows, options) {
  const { fileCatalog, icebergAppend, icebergCreateTable, loadLatestFileCatalogMetadata } = await import('icebird')
  const url = tableUrlForDir(tablePath)
  const { resolver, lister } = await getLocalIO()
  const catalog = fileCatalog({ resolver, lister, conditionalCommits: true })
  const declaration = options?.declaration
  // A batch from a writer older than the retirement still names the column.
  // It is left out here, or the merge below would add it straight back.
  const retired = retiredColumnSet(declaration)
  if (retired) columns = columns.filter((column) => !retired.has(column.name))
  const schema = icebergSchemaForColumns(columns)

  // Coerce/validate rows up front, before any metadata commit (table create
  // or schema evolution). A row-level rejection (null in a required column, a
  // bad numeric coercion) must abort BEFORE we durably advance the table's
  // schema: otherwise evolveSchemaInPlace lands the new column and the append
  // then throws, leaving the table's schema ahead of its data.
  const records = rows.length > 0 ? rowsToIcebergRecords(columns, rows) : []

  // `tableExists` is a probe, not a claim: another committer can create the
  // table between the probe and the create below. The local resolver enforces
  // the create-only precondition with `link`, so that race now raises a real
  // 412 instead of one creator silently overwriting the other's `v1`, and
  // `icebergCreate` deliberately has no retry: its contract hands 412 back to
  // the caller to read as "the table already exists". Read it that way. The
  // create existed to make the table exist, it does, and the existing-table
  // path is the one that should run.
  let tablePresent = tableExists(tablePath)
  if (!tablePresent) {
    /** @type {PartitionSpec | undefined} */
    const partitionSpec = declaration
      ? partitionSpecForDeclaration(declaration, schema)
      : options?.partitionSpec
    // A declaration's lookup columns double as the table's sort order, so a
    // column demoted from partitioning to sortOnly keeps its rows clustered
    // and file/row-group bounds on it stay tight for pruning (LLP 0311).
    const schemaNames = new Set(schema.fields.map((f) => f.name))
    const sortColumns = options?.sortOrder ??
      (declaration ? sortColumnsForDeclaration(declaration).filter((c) => schemaNames.has(c.column)) : undefined)
    try {
      await icebergCreateTable({
        catalog,
        tableUrl: url,
        schema,
        formatVersion: 3,
        partitionSpec,
        sortOrder: sortColumns?.length ? sortOrderForColumns(sortColumns, schema) : undefined,
      })
    } catch (err) {
      if (!isCommitCollision(err)) throw err
      tablePresent = true
    }
  }
  if (tablePresent && declaration) {
    const { metadata: existing } = await loadLatestFileCatalogMetadata({
      tableUrl: url, resolver, lister,
    })
    const existingSchema = currentSchema(existing)
    let effectiveSchema = schema
    if (existingSchema) {
      const partitionColumns = new Set(declaration.iceberg.fields.map(f => f.column))
      // mergeFieldIdsFromTable reconciles the declared columns with the table's
      // current schema: it keeps existing field ids, rejects breaking changes
      // (type changes, dropped/partition columns, new required columns,
      // nullable→required tightening), and assigns fresh ids to new *nullable*
      // columns. Only additive (new-nullable) deltas survive to here.
      effectiveSchema = mergeFieldIdsFromTable(columns, existingSchema, partitionColumns, {
        retired,
        lastColumnId: Number(existing['last-column-id']),
      })
    }
    const existingSpec = currentPartitionSpec(existing)
    if (existingSpec) {
      validatePartitionSpecStability(declaration, existingSpec, effectiveSchema)
    }
    // @ref LLP 0029#in-place-evolution [implements]: the single switch point.
    // effectiveSchema is the merged write schema; if it adds nullable columns
    // or widens an existing column required->nullable that the table's current
    // schema doesn't reflect yet, evolve the table in place (add-schema +
    // set-current-schema) so the append below lands under the new schema and
    // the columns become queryable: no recreate, old rows read null.
    if (existingSchema) {
      await evolveSchemaInPlace({
        catalog, tableUrl: url, resolver, lister, existingSchema, effectiveSchema,
      })
    }
  }
  /** @type {TableMetadata | null} */
  let metadata = null
  if (records.length > 0) {
    metadata = await icebergAppend({
      catalog,
      tableUrl: url,
      records,
    })
  }
  const bytesWritten = metadata ? addedFilesSize(metadata) : 0
  return { tableUrl: url, appended: rows.length > 0, bytesWritten }
}

/**
 * True for the conditional-commit collision a create or a metadata commit
 * raises when another committer got the same version first. Mirrors icebird's
 * own `isCommitConflict`, which reads `status`; `statusCode` is accepted too
 * because the resolvers set both and only the local one is ours.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isCommitCollision(err) {
  if (!err || typeof err !== 'object') return false
  const { status, statusCode } = /** @type {{ status?: number, statusCode?: number }} */ (err)
  return status === 412 || status === 409 || statusCode === 412 || statusCode === 409
}

/**
 * Evolve a table's current schema in place to `effectiveSchema` when it adds
 * nullable columns the table doesn't have yet. Additive-only: by the time we
 * reach here, `mergeFieldIdsFromTable` has already rejected every breaking
 * change, so any delta between `existingSchema` and `effectiveSchema` is one or
 * more new nullable fields (or a widened required->nullable). No-op when the two
 * schemas carry the same field ids: the common case, so a steady-state append
 * pays only a cheap id-set comparison, no extra commit.
 *
 * Mechanism: stage `add-schema` (with the merged schema) + `set-current-schema`
 * and commit them through `fileCatalogCommit` as their own metadata-only
 * commit. The subsequent `icebergAppend` reloads metadata, sees the new
 * current schema, and writes the new columns; pre-existing data files simply
 * lack the new field ids and icebird reads them back as `null`. This is the
 * single place the merged schema actually reaches storage: historically it
 * was computed and discarded, so the new column never appeared without a full
 * cache recreate (issue #102).
 *
 * The `add-schema` is assigned a fresh schema-id via the spec sentinel `-1`;
 * `set-current-schema: -1` then points the table at the just-added schema.
 * `fileCatalogCommit` applies these via `applyUpdates`, which enforces
 * icebird's own evolution rules (stable field ids, type promotion only, no new
 * required fields without defaults) as a second guard behind
 * `mergeFieldIdsFromTable`.
 *
 * @ref LLP 0029#reachable-path [implements]: fileCatalogCommit is the reachable
 *   icebird primitive; icebergTransaction's tx has no schema method (icebird#25).
 * @param {object} options
 * @param {Catalog} options.catalog
 * @param {string} options.tableUrl
 * @param {Resolver} options.resolver
 * @param {Lister} options.lister
 * @param {Schema} options.existingSchema
 * @param {Schema} options.effectiveSchema
 * @returns {Promise<void>}
 */
async function evolveSchemaInPlace({ catalog, tableUrl, resolver, lister, existingSchema, effectiveSchema }) {
  const { loadTable } = await import('icebird/src/catalog/loadTable.js')
  const { fileCatalogCommit } = await import('icebird/src/write/commit.js')
  if (!schemaNeedsEvolution(existingSchema, effectiveSchema)) return
  const ctx = await loadTable({ catalog, tableUrl, resolver })
  if (!ctx.resolver) throw new Error('cache-iceberg: resolver is required to evolve schema')
  await fileCatalogCommit({
    tableUrl: ctx.tableUrl,
    metadata: ctx.metadata,
    metadataFileName: ctx.metadataFileName,
    currentVersion: ctx.version,
    resolver: ctx.resolver,
    conditionalCommits: catalog.type === 'file' && catalog.conditionalCommits,
    staged: {
      // fileCatalogCommit applies updates and never reads `snapshot`; this is a
      // metadata-only commit (no data files, no new snapshot).
      snapshot: /** @type {any} */ (undefined),
      requirements: [],
      updates: [
        { action: 'add-schema', schema: { ...effectiveSchema, 'schema-id': -1 } },
        { action: 'set-current-schema', 'schema-id': -1 },
      ],
      writtenFiles: [],
    },
  })
}

/**
 * True when `next` differs from `prior` in a way that needs a
 * set-current-schema commit. `mergeFieldIdsFromTable` produces exactly two
 * kinds of additive delta, and both must trigger evolution:
 *
 *  - a new field id `prior` lacks (a new nullable column), and
 *  - a shared field id whose `required` flag WIDENED (required -> nullable):
 *    the merge keeps the same id when only nullability flips, so an id-set
 *    check alone misses it: the table would stay marked `required` and a
 *    later append writing `null` would be rejected (issue #102 / LLP 0029
 *    lists widening as additive).
 *
 * Every other delta is rejected before this point, so any shared-id `required`
 * difference here is a widening.
 *
 * @param {Schema} prior
 * @param {Schema} next
 * @returns {boolean}
 */
function schemaNeedsEvolution(prior, next) {
  const priorById = new Map(prior.fields.map(f => [f.id, f]))
  for (const f of next.fields) {
    const before = priorById.get(f.id)
    if (!before) return true
    if (before.required !== f.required) return true
  }
  // Every id in `next` is in `prior`, so a shorter list dropped a retired column.
  return next.fields.length !== prior.fields.length
}

/**
 * @param {CachePartitioningDeclaration | undefined} declaration
 * @returns {Set<string> | undefined} undefined when the dataset retires nothing
 */
function retiredColumnSet(declaration) {
  const names = declaration?.retiredColumns
  return names && names.length > 0 ? new Set(names) : undefined
}

/**
 * Remove the dataset's retired columns from a table that still holds them: a
 * metadata-only commit, the same one an added column takes. The append path
 * does this for a table it writes to; this is for a table nothing writes to
 * any more, called from the maintenance tick.
 *
 * A commit lost to a concurrent writer is left for the next tick: that
 * writer's own append drops the columns anyway.
 *
 * @param {string} tablePath
 * @param {CachePartitioningDeclaration | undefined} declaration
 * @returns {Promise<string[]>} the names dropped
 */
export async function dropRetiredColumns(tablePath, declaration) {
  const { fileCatalog, loadLatestFileCatalogMetadata } = await import('icebird')
  const retired = retiredColumnSet(declaration)
  if (!retired || !declaration || !tableExists(tablePath)) return []
  const url = tableUrlForDir(tablePath)
  const { resolver, lister } = await getLocalIO()
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })
  const existingSchema = currentSchema(metadata)
  if (!existingSchema) return []
  const partitionColumns = new Set(declaration.iceberg.fields.map(f => f.column))
  const dropped = existingSchema.fields.filter((f) => retired.has(f.name) && !f.required && !partitionColumns.has(f.name))
  if (dropped.length === 0) return []
  const drop = new Set(dropped.map((f) => f.name))
  const effectiveSchema = { ...existingSchema, fields: existingSchema.fields.filter((f) => !drop.has(f.name)) }
  const catalog = fileCatalog({ resolver, lister, conditionalCommits: true })
  try {
    await evolveSchemaInPlace({ catalog, tableUrl: url, resolver, lister, existingSchema, effectiveSchema })
  } catch (err) {
    if (!isCommitCollision(err)) throw err
    return []
  }
  return dropped.map((f) => f.name)
}

/**
 * Read every row in the table. Returns an array, so callers should
 * pass small tables or stick to `scanRowsFromTable` for streaming.
 *
 * @param {string} tablePath
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function readRowsFromTable(tablePath) {
  const { icebergRead, loadLatestFileCatalogMetadata } = await import('icebird')
  if (!tableExists(tablePath)) return []
  const { resolver, lister } = await getLocalIO()
  const url = tableUrlForDir(tablePath)
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })
  if (metadata['current-snapshot-id'] === undefined || !metadata.snapshots?.length) return []
  const rows = await icebergRead({ tableUrl: url, metadata, resolver })
  return /** @type {Record<string, unknown>[]} */ (rows)
}

const PURGE_DELETE_BATCH_SIZE = 5000

/**
 * Delete every live row in the Iceberg table for which `predicate(row)` is
 * true, by committing Iceberg position-delete files: the same mechanism the
 * retention enforcer uses (LLP 0013), reused here for the `hyp purge`
 * destructive verb (LLP 0104).
 *
 * Position-delete, not a rewrite of surviving rows: this is deliberate and is
 * the resolution of LLP 0104's deferred rewrite mechanics.
 *
 *  - **`part_id` identity is preserved.** Surviving rows are never rewritten,
 *    so their `part_id`, the deterministic `<message_id>#<part_index>`
 *    forward-dedupe key, is unchanged. A later re-record of a purged
 *    directory therefore mints identical `part_id`s that the forward sink's
 *    chunk-level dedupe absorbs, so purge-then-re-record never produces
 *    server-side duplicate identities (LLP 0104 consequences).
 *  - **Watermark integrity.** Deletes never touch the `_hyp_ingest_seq` of
 *    surviving rows, so no sink's high-water mark moves and no incremental
 *    read is wedged. Purged rows are dropped by every subsequent read
 *    (`icebergDataSource` applies position-deletes), so a purged row above a
 *    sink's watermark is simply never exported, and one below it, already
 *    exported, just vanishes locally. The deletes are durable in table
 *    metadata, so a re-scan re-applies them: no resurrection via a stale
 *    watermark.
 *
 * Rows already covered by a committed position-delete are skipped, so this is
 * idempotent and composes with retention's deletes over the same table.
 *
 * @ref LLP 0104 [implements]: cache-only row deletion via position-deletes; preserves part_id identity and the export watermark
 * @param {string} tablePath the Iceberg table directory
 * @param {(row: Record<string, unknown>) => boolean} predicate
 * @param {{ columns: string[], beforeDelete?: () => Promise<void> }} opts columns the predicate reads (intersected with the table schema)
 * @returns {Promise<{ rowsDeleted: number, filesAffected: number, batchCount: number }>}
 */
export async function deleteMatchingRows(tablePath, predicate, opts) {
  if (!tableExists(tablePath)) return { rowsDeleted: 0, filesAffected: 0, batchCount: 0 }
  const { resolver, lister } = await getLocalIO()
  const url = tableUrlForDir(tablePath)
  return deleteMatchingRowsAtUrl({ tableUrl: url, resolver, lister, predicate, columns: opts.columns, beforeDelete: opts.beforeDelete })
}

/**
 * The same position-delete path for local cache and BlobStore archives.
 * Unreadable metadata or data is a failed purge, never a zero-row success.
 *
 * `files`, when given, narrows the scan to those live data files, named by
 * their canonical manifest `file_path`. Omitted means every live file; an
 * empty selection deletes nothing. The whole selection is checked against the
 * current snapshot before the first commit, so a path that is not live there
 * (unknown, already compacted away, or another table's) throws and nothing is
 * deleted. Repeats collapse to one scan. The predicate still decides which
 * rows go: selecting a file never deletes all of it.
 *
 * @ref LLP 0417#erasure [implements]: logical deletion uses Iceberg positions; physical reclamation is separate
 * @param {{ tableUrl: string, resolver: Resolver, lister: Lister, predicate: (row: Record<string, unknown>) => boolean, columns: string[], beforeDelete?: () => Promise<void>, files?: Iterable<string> }} args
 */
export async function deleteMatchingRowsAtUrl({ tableUrl: url, resolver, lister, predicate, columns, beforeDelete, files }) {
  const { fileCatalog, icebergDelete, loadLatestFileCatalogMetadata } = await import('icebird')
  const { findDataFileEntries } = await import('icebird/src/write/stage-position-delete.js')
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })
  const hasSnapshot = metadata['current-snapshot-id'] !== undefined && Boolean(metadata.snapshots?.length)
  const liveFiles = hasSnapshot ? await findDataFileEntries(metadata, resolver) : new Map()
  const dataFileMap = files === undefined ? liveFiles : selectLiveFiles(liveFiles, files)
  if (dataFileMap.size === 0) return { rowsDeleted: 0, filesAffected: 0, batchCount: 0 }

  // Only project columns that exist in the current schema; a predicate column
  // absent from an older partition reads as `undefined`, which the caller's
  // predicate must tolerate (the additive-schema contract, LLP 0029). The
  // table schema is the OUTER bound only: an older data file can be narrower
  // still, so the per-file read below narrows this list again.
  const schema = currentSchema(metadata)
  const schemaColumns = new Set(schema?.fields.map((f) => f.name) ?? [])
  const projected = columns.filter((c) => schemaColumns.has(c))

  const alreadyDeleted = await loadDeletedPositions(metadata, resolver, dataFileMap)
  const catalog = fileCatalog({ resolver, lister, conditionalCommits: true })

  /** @type {{ file_path: string, pos: number }[]} */
  let pending = []
  let rowsDeleted = 0
  let filesAffected = 0
  let batchCount = 0

  for (const [filePath] of dataFileMap) {
    let matched = false
    for await (const pos of scanFileForMatchingRows(filePath, resolver, predicate, projected, alreadyDeleted.get(filePath))) {
      matched = true
      pending.push({ file_path: filePath, pos })
      if (pending.length === PURGE_DELETE_BATCH_SIZE) {
        await beforeDelete?.()
        await icebergDelete({ catalog, tableUrl: url, deletes: pending })
        rowsDeleted += pending.length
        pending = []
        batchCount++
      }
    }
    if (matched) filesAffected++
  }
  if (pending.length > 0) {
    await beforeDelete?.()
    await icebergDelete({ catalog, tableUrl: url, deletes: pending })
    rowsDeleted += pending.length
    batchCount++
  }

  return { rowsDeleted, filesAffected, batchCount }
}

/**
 * The subset of `liveFiles` that `files` names, deduplicated. Throws before
 * any delete when a requested path is not live in the current snapshot, so a
 * stale selection fails whole instead of purging part of it.
 *
 * @param {Map<string, { entry: ManifestEntry }>} liveFiles
 * @param {Iterable<string>} files
 * @returns {Map<string, { entry: ManifestEntry }>}
 */
function selectLiveFiles(liveFiles, files) {
  /** @type {Map<string, { entry: ManifestEntry }>} */
  const selected = new Map()
  for (const filePath of files) {
    const found = liveFiles.get(filePath)
    if (!found) throw new Error('cache purge: selected file is not a live data file in the current snapshot')
    selected.set(filePath, found)
  }
  return selected
}

/**
 * Narrow a projection to the columns one data file PHYSICALLY carries, and
 * hand back the footer that proved it so the caller reads it once.
 *
 * A table's current schema is the union of every generation written under it,
 * so a file written before an additive evolution is narrower than the schema
 * that describes it. hyparquet used to drop a projected name the file lacked;
 * since 1.29 it throws `parquet column not found`. Both callers (the purge
 * scan below and retention's expiry scan) read inside a `catch` that treats a
 * failed read as "this file has nothing to contribute", so an unnarrowed
 * projection never surfaces as an error: a purge silently spares the older
 * file's rows and retention silently stops expiring them. Narrowing here
 * keeps the pre-1.29 reading, where an absent column simply resolves to
 * `undefined` on the row.
 *
 * The narrowing can reach EMPTY, and that case is load-bearing rather than
 * degenerate: a data file predating every projected column is exactly the file
 * `hyp purge --all` must still empty, and its unconditional predicate only
 * fires if the read still yields a row per row. It does, because hyparquet
 * reads `columns: []` as "no COLUMNS", handing back one bare `{}` per physical
 * row, not as "no rows" or "every column". That is the one library behaviour
 * this helper cannot re-derive from the footer, and icebird's own reader routes
 * around the same shape rather than relying on it (`icebird/src/read.js`), so a
 * hyparquet that reinterpreted it would silently restore the under-delete this
 * helper exists to close. `cache-iceberg-schema-evolution.test.js` pins it at
 * this seam so the bump that changed it names itself.
 *
 * @ref LLP 0029#in-place-evolution [constrained-by]: evolution leaves older data files narrower than the table schema
 * @param {AsyncBuffer} file
 * @param {string[]} columns the projection the caller wants
 * @returns {Promise<{ metadata: FileMetaData, columns: string[] }>}
 */
export async function physicalProjection(file, columns) {
  const { parquetMetadataAsync, parquetSchema } = await import('hyparquet')
  const metadata = await parquetMetadataAsync(file)
  return { metadata, columns: physicalColumns(parquetSchema(metadata), columns) }
}

/**
 * The narrowing of {@link physicalProjection}, over a footer already parsed,
 * for a caller that stages more than one projection against one file.
 *
 * @param {SchemaTree} schema
 * @param {string[]} columns
 * @returns {string[]}
 */
function physicalColumns(schema, columns) {
  const physical = new Set(schema.children.map((child) => child.element.name))
  return columns.filter((column) => physical.has(column))
}

/**
 * Scan one Iceberg data file and return the row positions of live rows that
 * satisfy `predicate`. Rows already covered by a committed position-delete are
 * skipped so re-purges never re-plan the same delete.
 *
 * @param {string} filePath
 * @param {Resolver} resolver
 * @param {(row: Record<string, unknown>) => boolean} predicate
 * @param {string[]} columns projected columns the predicate needs
 * @param {Set<bigint>} [deletedPositions]
 * @returns {AsyncGenerator<number>}
 */
async function* scanFileForMatchingRows(filePath, resolver, predicate, columns, deletedPositions) {
  const { parquetReadObjects } = await import('hyparquet')
  const file = await Promise.resolve(resolver.reader(filePath))
  const projection = await physicalProjection(file, columns)
  // Hyparquet decodes a whole column chunk for any slice within its row
  // group. Align reads to groups so a fixed-size slice does not repeatedly
  // decode the same chunk. Positions are still committed in bounded batches.
  let start = 0
  for (const group of projection.metadata.row_groups) {
    const end = start + Number(group.num_rows)
    const rows = /** @type {Record<string, unknown>[]} */ (await parquetReadObjects({
      file, ...projection, rowStart: start, rowEnd: end,
    }))
    for (let i = 0; i < rows.length; i++) {
      const pos = start + i
      if (!deletedPositions?.has(BigInt(pos)) && predicate(rows[i])) yield pos
    }
    start = end
  }
}

/**
 * Load the set of already-committed position-delete row positions per data
 * file, so a purge never re-plans a delete another purge or the retention
 * enforcer already committed. Mirrors retention.js's private helper of the
 * same name (LLP 0013); kept local to the iceberg store so the delete path is
 * self-contained rather than reaching up into the retention module.
 *
 * @param {TableMetadata} metadata
 * @param {Resolver} resolver
 * @param {Map<string, { entry: ManifestEntry }>} dataFileMap
 * @param {boolean} [narrowed] the map is a selection, not the whole table:
 *   fetch only the delete files that apply to one of its files, so delete
 *   history outside the selection is neither read nor held
 * @returns {Promise<Map<string, Set<bigint>>>}
 */
async function loadDeletedPositions(metadata, resolver, dataFileMap, narrowed = false) {
  const { deleteFileAppliesToDataEntry } = await import('icebird/src/delete.js')
  const { fetchAvroRecords, fetchDeleteMaps } = await import('icebird/src/fetch.js')
  const { loadManifestEntries } = await import('icebird/src/write/stage-position-delete.js')
  const snapshotId = metadata['current-snapshot-id']
  const snapshot = metadata.snapshots?.find((s) => String(s['snapshot-id']) === String(snapshotId))
  if (!snapshot?.['manifest-list']) return new Map()
  const manifests = /** @type {Manifest[]} */ (await fetchAvroRecords(snapshot['manifest-list'], resolver))
  /** @type {ManifestEntry[]} */
  const deleteEntries = []
  await Promise.all(manifests.map(async (manifest) => {
    if (manifest.content !== 1) return
    const entries = await loadManifestEntries(manifest, resolver)
    for (const entry of entries) {
      if (entry.status === 2) continue
      if (entry.data_file.content !== 1) continue
      deleteEntries.push(entry)
    }
  }))
  const fetched = narrowed
    ? deleteEntries.filter((deleteEntry) => appliesToAnyDataFile(deleteEntry, dataFileMap, metadata, deleteFileAppliesToDataEntry))
    : deleteEntries
  if (fetched.length === 0) return new Map()
  const { positionDeletesMap } = await fetchDeleteMaps(fetched, resolver)
  /** @type {Map<string, Set<bigint>>} */
  const out = new Map()
  for (const [filePath, groups] of positionDeletesMap) {
    const found = dataFileMap.get(filePath)
    if (!found) continue
    /** @type {Set<bigint>} */
    const set = new Set()
    for (const group of groups) {
      if (!deleteFileAppliesToDataEntry(found.entry, group.deleteEntry, metadata, 'position')) continue
      for (const pos of group.positions) set.add(pos)
    }
    if (set.size > 0) out.set(filePath, set)
  }
  return out
}

/**
 * Does a position delete apply to any file in `dataFileMap`? A deletion
 * vector names its one data file; a position delete file is matched by
 * partition and sequence number, the same test the caller applies after the
 * fetch, so the filter never drops a delete the caller would have kept.
 *
 * @param {ManifestEntry} deleteEntry
 * @param {Map<string, { entry: ManifestEntry }>} dataFileMap
 * @param {TableMetadata} metadata
 * @returns {boolean}
 */
function appliesToAnyDataFile(deleteEntry, dataFileMap, metadata, deleteFileAppliesToDataEntry) {
  const referenced = deleteEntry.data_file.referenced_data_file
  if (referenced) {
    const found = dataFileMap.get(referenced)
    return found !== undefined && deleteFileAppliesToDataEntry(found.entry, deleteEntry, metadata, 'position')
  }
  for (const { entry } of dataFileMap.values()) {
    if (deleteFileAppliesToDataEntry(entry, deleteEntry, metadata, 'position')) return true
  }
  return false
}

/**
 * List the table's live data files with their identity-partition values and
 * committed position-delete positions, for readers that walk files directly
 * rather than scanning the table as one stream. The grep service is the
 * consumer: its two tiers are per FILE (a sidecar-indexed file is searched
 * through `parquetFind`, an unindexed one is brute-scanned), so it needs the
 * file list, each file's partition `date` for the newest-first walk, and the
 * deleted positions, because a raw file read does not apply position deletes
 * and would otherwise resurrect purged rows (LLP 0104).
 *
 * Files whose manifest entry is deleted (status 2) or not parquet are
 * excluded. A missing or snapshot-less table returns `[]`, matching the
 * "empty table" degradation of `dataSourceForTable`. A metadata load that
 * FAILS propagates, for the same reason: unreadable table metadata means an
 * unknown row set, and a reader that swallows it reports "no matches" over a
 * partition it never read. `dataSourceForTable` lets that error out, so
 * `hyp sql` fails loudly; grep search must not answer zero where SQL
 * raises.
 *
 * `opts.newestBy` names an identity-partition column and keeps only the
 * files whose value for it is the greatest (string comparison), so a reader
 * that wants just the newest day pays manifest enumeration for the table but
 * reads and holds delete data for that day alone.
 *
 * @param {string} tablePath
 * @param {{ newestBy?: string }} [opts]
 * @returns {Promise<{ filePath: string, partition: Record<string, unknown>, sizeBytes: number, deletedPositions: Set<bigint> | undefined }[]>}
 * @ref LLP 0302#purge-by-position [implements]: the file walk needs the committed delete positions, because a raw parquet read applies none
 */
export async function listLiveDataFiles(tablePath, opts) {
  const { loadLatestFileCatalogMetadata } = await import('icebird')
  const { findDataFileEntries } = await import('icebird/src/write/stage-position-delete.js')
  if (!tableExists(tablePath)) return []
  const { resolver, lister } = await getLocalIO()
  const url = tableUrlForDir(tablePath)
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })
  if (metadata['current-snapshot-id'] === undefined || !metadata.snapshots?.length) return []
  const dataFileMap = await findDataFileEntries(metadata, resolver)
  const key = opts?.newestBy
  if (key !== undefined) {
    /** @type {string | undefined} */
    let newest
    for (const { partition } of dataFileMap.values()) {
      const value = partition[key]
      if (typeof value === 'string' && (newest === undefined || value > newest)) newest = value
    }
    for (const [filePath, { partition }] of dataFileMap) {
      if (newest === undefined || partition[key] !== newest) dataFileMap.delete(filePath)
    }
  }
  if (dataFileMap.size === 0) return []
  const deleted = await loadDeletedPositions(metadata, resolver, dataFileMap, key !== undefined)
  /** @type {{ filePath: string, partition: Record<string, unknown>, sizeBytes: number, deletedPositions: Set<bigint> | undefined }[]} */
  const out = []
  for (const [filePath, { partition, entry }] of dataFileMap) {
    const file = entry.data_file
    if (String(file.file_format).toLowerCase() !== 'parquet') continue
    out.push({
      filePath,
      partition,
      sizeBytes: Number(file.file_size_in_bytes ?? 0),
      deletedPositions: deleted.get(filePath),
    })
  }
  return out
}

/**
 * Streaming counterpart to `readRowsFromTable`. Yields rows one at a
 * time so callers (in particular `QueryStorageService.readRows`) never
 * materialize the full table in memory.
 *
 * When `opts.since` is set (a bigint `_hyp_ingest_seq` watermark) only rows
 * NEWER than the watermark are yielded. A row whose `_hyp_ingest_seq` is
 * `null`/absent is a pre-column "legacy" row; its disposition is governed by
 * `opts.includeLegacy`:
 *
 * - `includeLegacy` true (default): legacy rows are treated as NEW (yielded).
 *   This is the safe migration default: a fresh sink with no durable watermark
 *   exports the pre-upgrade backlog once rather than silently skipping it
 *   (LLP 0040 risk #1, the data-loss hazard).
 * - `includeLegacy` false: legacy rows are treated as ALREADY EXPORTED
 *   (skipped). A sink passes this once it HAS a durable watermark, so the
 *   pre-upgrade backlog is re-exported exactly once, never on every subsequent
 *   tick (LLP 0040 §6 risk #1). No new null-seq row can appear post-upgrade,
 *   the commit path stamps a real seq on every flushed row, so excluding
 *   legacy rows after the first export is safe.
 *
 * A real seq is yielded iff strictly `> since`. The seq column is force-projected
 * so the predicate can be evaluated even when the caller asked for a narrower
 * set; `QueryStorageService` strips it from the row afterwards.
 *
 * The yielded-row filter below is always the authority on what comes out. On
 * top of it, and only when `includeLegacy` is false and no `whereIn`
 * accompanies it, the same predicate is
 * ALSO pushed into icebird's scan so whole data files whose
 * manifest bound on the seq column sits at or below the watermark are never
 * opened (LLP 0040 §2's file-skip). The push is confined to that case because
 * icebird couples file/row-group pruning with a per-row match that DROPS nulls
 * (`null > since` is false in both hyparquet's matcher and JS): under
 * `includeLegacy` false a null-seq row is skipped anyway, so the push removes
 * only rows the filter would have removed, but under `includeLegacy` true it
 * would skip exactly the legacy null-seq rows the migration must preserve.
 *
 * The push can never subtract a row the filter would have yielded. Pruning is
 * an inclusive projection on both sides: a file with no recorded bound for the
 * seq column is kept, and a file that predates the column entirely has no such
 * bound, so it is read and its rows are decided by the filter below.
 *
 * @ref LLP 0040#storage-api-extension [implements]: since-filtered incremental scan; null-seq new on first export, then excluded
 * @param {string} tablePath
 * @param {string[]} [columns]
 * @param {{ since?: bigint, includeLegacy?: boolean, metadata?: TableMetadata, whereIn?: Record<string, string[]> }} [opts]
 * @returns {AsyncGenerator<Record<string, unknown>>}
 */
export async function* scanRowsFromTable(tablePath, columns, opts) {
  const { icebergDataSource, loadLatestFileCatalogMetadata } = await import('icebird')
  if (!tableExists(tablePath)) return
  const since = opts?.since
  const filtering = since !== undefined
  const includeLegacy = opts?.includeLegacy !== false
  const { resolver, lister } = await getLocalIO()
  const url = tableUrlForDir(tablePath)
  const metadata = opts?.metadata ?? (await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })).metadata
  if (metadata['current-snapshot-id'] === undefined || !metadata.snapshots?.length) return
  const source = await icebergDataSource({ tableUrl: url, metadata, resolver, lister })
  // A table that has never been flushed under the seq-column schema carries no
  // seq field: every row is implicitly null-seq, so the seq is read as `null`
  // and the `includeLegacy` policy decides it.
  const hasSeqColumn = source.columns.includes(INGEST_SEQ_COLUMN.name)
  // Incremental count-only reads may request no payload columns. Preserve
  // that empty projection even on legacy tables without seq; the cursor is
  // forced below when present. Ordinary reads retain [] meaning all columns.
  let projected = columns && (columns.length > 0 || filtering) ? columns : source.columns
  if (filtering && hasSeqColumn && !projected.includes(INGEST_SEQ_COLUMN.name)) {
    projected = [...projected, INGEST_SEQ_COLUMN.name]
  }
  // @ref LLP 0040#storage-api-extension [implements]: the `seq > x` file skip
  // the section asks for, gated as the header explains. Without it an idle
  // sink tick decoded every column of every file just to discard each row at
  // the check below.
  //
  // Never conjoined with a `whereIn`. icebird's `remapFilterColumns` drops the
  // WHOLE filter for a data file missing any column the filter names, so on a
  // file written before the seq column existed the lookup clause would be
  // dropped along with the seq clause. `since` is re-checked on every yielded
  // row below and survives that; the lookup's row fallback relies on the
  // source's WHERE enforcement. Keep the same pruning gate for both readers.
  const pushSince = filtering && hasSeqColumn && !includeLegacy && opts?.whereIn === undefined
  const where = andExpr(
    whereInExpr(source, opts?.whereIn),
    pushSince ? seqAfterExpr(/** @type {bigint} */ (since)) : undefined,
  )
  // Variant columns decode to object trees many times their stored size, so
  // they are read in measured slices (#3164); the rest are read per batch.
  const variants = (currentSchema(metadata)?.fields ?? []).filter(field => field.type === 'variant').map(field => field.name)
  for await (const resolved of scanResolvedRows(source, projected, where, variants)) {
    if (filtering) {
      const seq = hasSeqColumn ? seqValue(resolved[INGEST_SEQ_COLUMN.name]) : null
      if (seq === null) {
        // Legacy (pre-upgrade) row: new on a fresh sink, already-exported once a
        // durable watermark exists.
        if (!includeLegacy) continue
      } else if (seq <= /** @type {bigint} */ (since)) {
        continue
      }
    }
    yield resolved
  }
}

/**
 * How many selected rows of a variant column `scanResolvedRows` reads first,
 * measuring all of them to size the next read.
 */
export const SCAN_PROBE_ROWS = 64

/**
 * How many rows of each later read of a variant column are measured, spread
 * across the read, to size the read after it.
 */
export const SCAN_SAMPLE_ROWS = 16

/**
 * The most JSON one read of a variant column should decode, by the last
 * measured average row width. A VARIANT value decodes into a JS object tree
 * many times its JSON: a claude message row's `tools` list, about 60 KB of
 * JSON, holds about 0.8 MB of heap, so a 1,794-row batch held 1.4 GB decoded at
 * once (#3164). At 1 MiB a read of that column is about 17 rows.
 */
// @ref LLP 0643#decision [implements]: a variant column is read in measured reads of about this much JSON, every row once
export const SCAN_SLICE_BYTES = 1024 * 1024

/**
 * The most rows one read of a variant column covers however narrow its values
 * measure. It bounds the read that follows a narrow measurement, which is the
 * one read that can still meet wide values unmeasured.
 */
export const SCAN_MAX_SLICE_ROWS = 8192

/**
 * The most a read of a variant column may grow over the read before it, as a
 * multiple of that read's rows. A narrow measurement (a probe of nulls before a
 * run of wide rows, say) then lets the next read cover 256 rows, not 8,192,
 * before wide values are measured.
 */
// @ref LLP 0643#narrow-then-wide [implements]: a read meeting unmeasured wide values covers at most this many times the read before it
export const SCAN_READ_GROWTH = 4

/**
 * Approximate JSON size of up to `samples` decoded values spread evenly over a
 * vector, as an average per row.
 *
 * @param {ColumnVector} vector
 * @param {number} samples
 * @returns {number}
 */
function averageJsonBytes(vector, samples, valueAt) {
  const n = Math.min(samples, vector.length)
  if (n === 0) return 0
  let bytes = 0
  for (let k = 0; k < n; k++) {
    const value = valueAt(vector, Math.floor(k * vector.length / n))
    if (value === null || value === undefined) continue
    bytes += typeof value === 'string' ? value.length : JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v)?.length ?? 0
  }
  return bytes / n
}

/**
 * Rows for the next read of a variant column, from the measured row width.
 *
 * @param {number} perRow
 * @returns {number}
 */
function sliceRows(perRow) {
  if (perRow <= 0) return SCAN_MAX_SLICE_ROWS
  return Math.max(1, Math.min(SCAN_MAX_SLICE_ROWS, Math.floor(SCAN_SLICE_BYTES / perRow)))
}

/**
 * Materialize only the current batch into row objects at the consumer boundary.
 * Let the SQL engine schedule predicate columns, apply residual filters, and
 * compose selections before reading output vectors. This preserves its equality
 * semantics across types without allocating an AsyncRow per candidate row.
 * Unknown projected columns retain the row reader's padding behavior.
 *
 * A column named in `variants` is read in consecutive slices instead of for the
 * whole batch, so a batch of wide values is never held decoded at once. The
 * first slice is `SCAN_PROBE_ROWS` rows, all measured. Each later slice is sized
 * from the last measurement to about `SCAN_SLICE_BYTES` of JSON, at most
 * `SCAN_MAX_SLICE_ROWS` rows and at most `SCAN_READ_GROWTH` times the read
 * before it, and `SCAN_SAMPLE_ROWS` of its rows are measured to size the next. Every row is decoded once. Every other column is read once for
 * the batch: a narrow column read per slice decodes its pages once per slice.
 *
 * @param {ScannableDataSource} source
 * @param {string[]} columns
 * @param {ExprNode | undefined} where
 * @param {readonly string[]} [variants] columns read in measured slices
 * @returns {AsyncGenerator<Record<string, unknown>>}
 */
export async function* scanResolvedRows(source, columns, where, variants = []) {
  const { executePlan, readBatchColumn, selectBatch, selectedRowCount, valueAt } = await import('squirreling')
  if (source.schema && source.prepareScan) {
    // @ref LLP 0417#performance [implements]: optional fence columns must not disable native scans
    const physical = columns.filter(name => source.schema?.fields.some(field => field.name === name))
    const missing = columns.filter(name => !physical.includes(name))
    // @ref LLP 0040#storage-api-extension [constrained-by]: seq/legacy policy is still checked at the row boundary
    const result = executePlan({
      plan: { type: 'Scan', table: 'cache', hints: { columns: physical, where } },
      context: { tables: { cache: source } },
    })
    if (result.batches) {
      const indices = physical.map((name) => result.columns.indexOf(name))
      const slicedAt = physical.flatMap((name, j) => variants.includes(name) ? [j] : [])
      for await (const batch of result.batches()) {
        const count = selectedRowCount(batch.selection)
        if (slicedAt.length === 0 || count <= SCAN_PROBE_ROWS) {
          const vectors = await Promise.all(indices.map((columnIndex) => readBatchColumn({ batch, columnIndex })))
          for (let i = 0; i < count; i++) {
            /** @type {Record<string, unknown>} */
            const row = {}
            for (let j = 0; j < physical.length; j++) row[physical[j]] = valueAt(vectors[j], i)
            for (const name of missing) row[name] = undefined
            yield row
          }
          continue
        }
        // A slice reads on its own sub-batch, because the engine caches a
        // column read per batch object for the batch's lifetime.
        /** @param {number} start @param {number} end */
        const sub = (start, end) => selectBatch(batch, { type: 'range', start, end, length: count })
        // Per column: the decoded vector, the batch row it starts at, the row
        // its read ends at, and the rows the next read of it covers.
        const vectors = await Promise.all(indices.map((columnIndex, j) => slicedAt.includes(j)
          ? readBatchColumn({ batch: sub(0, SCAN_PROBE_ROWS), columnIndex })
          : readBatchColumn({ batch, columnIndex })))
        const starts = physical.map(() => 0)
        const ends = physical.map((_, j) => slicedAt.includes(j) ? SCAN_PROBE_ROWS : count)
        const next = physical.map((_, j) => slicedAt.includes(j) ? Math.min(SCAN_READ_GROWTH * SCAN_PROBE_ROWS, sliceRows(averageJsonBytes(vectors[j], SCAN_PROBE_ROWS, valueAt))) : count)
        let i = 0
        while (i < count) {
          // Rows up to the first read that ends need no new read.
          let until = count
          for (const j of slicedAt) if (ends[j] < until) until = ends[j]
          for (; i < until; i++) {
            /** @type {Record<string, unknown>} */
            const row = {}
            for (let j = 0; j < physical.length; j++) row[physical[j]] = valueAt(vectors[j], i - starts[j])
            for (const name of missing) row[name] = undefined
            yield row
          }
          for (const j of slicedAt) {
            if (ends[j] !== i || i >= count) continue
            starts[j] = i
            ends[j] = Math.min(count, i + next[j])
            vectors[j] = await readBatchColumn({ batch: sub(starts[j], ends[j]), columnIndex: indices[j] })
            next[j] = Math.min(SCAN_READ_GROWTH * (ends[j] - starts[j]), sliceRows(averageJsonBytes(vectors[j], SCAN_SAMPLE_ROWS, valueAt)))
          }
        }
      }
    } else {
      for await (const row of result.rows()) yield await resolveAsyncRow(row, columns)
    }
    return
  }
  for await (const row of source.scan({ columns, where }).rows()) {
    yield await resolveAsyncRow(row, columns)
  }
}

/**
 * Build the exact `column IN (...) AND ...` predicate used by targeted cache
 * reads. This is a row filter, not a hint: callers may rely on the returned
 * rows matching it. Iceberg also uses the same expression to prune files and
 * row groups from bounds on sorted lookup columns.
 *
 * @ref LLP 0311#context [implements]: session lookups prune through bounds on
 * the leading `session_id` sort key after date becomes the only partition key
 * @param {ScannableDataSource} source
 * @param {Record<string, string[]> | undefined} whereIn
 * @returns {ExprNode | undefined}
 */
function whereInExpr(source, whereIn) {
  if (!whereIn) return undefined
  const at = { positionStart: 0, positionEnd: 0 }
  /** @type {ExprNode | undefined} */
  let expr
  for (const [name, values] of Object.entries(whereIn)) {
    if (!source.columns.includes(name)) throw new Error(`cache lookup column not found: ${name}`)
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error(`cache lookup values must be non-empty: ${name}`)
    }
    /** @type {ExprNode} */
    const node = {
      ...at,
      type: 'in valuelist',
      expr: { ...at, type: 'identifier', name },
      values: values.map((value) => ({ ...at, type: 'literal', value })),
    }
    expr = expr ? { ...at, type: 'binary', op: 'AND', left: expr, right: node } : node
  }
  return expr
}

/**
 * `_hyp_ingest_seq > since` as an icebird expression. The literal stays a
 * bigint: the column is int64 and icebird compares manifest bounds and row
 * cells against it without narrowing.
 *
 * @param {bigint} since
 * @returns {ExprNode}
 */
function seqAfterExpr(since) {
  const at = { positionStart: 0, positionEnd: 0 }
  return {
    ...at,
    type: 'binary',
    op: '>',
    left: { ...at, type: 'identifier', name: INGEST_SEQ_COLUMN.name },
    right: { ...at, type: 'literal', value: since },
  }
}

/**
 * Conjoin two optional expressions; either side absent yields the other.
 *
 * @param {ExprNode | undefined} left
 * @param {ExprNode | undefined} right
 * @returns {ExprNode | undefined}
 */
function andExpr(left, right) {
  if (!left) return right
  if (!right) return left
  return { positionStart: 0, positionEnd: 0, type: 'binary', op: 'AND', left, right }
}

/**
 * Decode a raw `_hyp_ingest_seq` cell to a bigint, or `null` when the row has
 * no usable seq: a pre-column legacy row (null/absent), or an unparseable
 * value. Returning `null` for an unparseable value is the safe direction: the
 * caller treats `null` as a NEW row and never skips it (LLP 0040 risk #1).
 *
 * @param {unknown} raw
 * @returns {bigint | null}
 */
export function seqValue(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'bigint') return raw
  if (typeof raw === 'number' && Number.isInteger(raw)) return BigInt(raw)
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return BigInt(raw)
  return null
}

/**
 * Build a squirreling-compatible `AsyncDataSource` over the latest
 * snapshot of the table. Returns `null` if the table does not exist
 * yet or has no committed snapshot: the query layer treats that as
 * an empty table.
 *
 * @param {string} tablePath
 * @returns {Promise<ScannableDataSource | null>}
 */
export async function dataSourceForTable(tablePath) {
  const { icebergDataSource, loadLatestFileCatalogMetadata } = await import('icebird')
  if (!tableExists(tablePath)) return null
  const { resolver, lister } = await getLocalIO()
  const url = tableUrlForDir(tablePath)
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })
  if (metadata['current-snapshot-id'] === undefined || !metadata.snapshots?.length) return null
  const pinned = await pinSnapshotManifests(resolver, metadata)
  // icebird would turn a raw string bound on a timestamp column into a filter
  // that matches nothing and still report it applied.
  return withheldStringTimestampBounds(await icebergDataSource({ tableUrl: url, metadata, resolver: pinned, lister }))
}

/**
 * A resolver that serves the current snapshot's manifest list and data
 * manifests from bytes read now, and delegates every other path.
 *
 * icebird reads a source's data manifests on its first scan, not when the
 * source is built. Snapshot retention is the only reader-safety window the
 * cache has, and it promises no minimum reader interval, so expiry can
 * release the snapshot a source just pinned and the sweep then unlinks a
 * manifest the source has yet to read: the scan fails with ENOENT while every
 * data file it selects is still live. Reading the bytes up front gives the
 * source its manifests from construction, as icebird did before 0.9, and
 * keeps its lazy decode and manifest pruning. The cost is the raw manifest
 * bytes for the source's lifetime, smaller than the decoded entries the old
 * eager read held.
 *
 * @ref LLP 0310#unreferenced-sweep [constrained-by]: retention is the reader window, so a source must own its manifests before the next sweep
 * @param {Resolver} resolver
 * @param {TableMetadata} metadata
 * @returns {Promise<Resolver>}
 */
async function pinSnapshotManifests(resolver, metadata) {
  const { icebergManifestList } = await import('icebird/src/manifest.js')
  /** @type {Map<string, AsyncBuffer>} */
  const pinned = new Map()
  /**
   * @param {string} url
   * @param {number} [byteLength]
   */
  async function pin(url, byteLength) {
    const file = await resolver.reader(url, byteLength)
    const bytes = await file.slice(0, file.byteLength)
    pinned.set(url, { byteLength: bytes.byteLength, slice: (start, end) => bytes.slice(start, end) })
  }
  /** @type {Resolver} */
  const pinning = {
    ...resolver,
    reader(url, byteLength) {
      return pinned.get(url) ?? resolver.reader(url, byteLength)
    },
  }
  const current = String(metadata['current-snapshot-id'])
  const listUrl = metadata.snapshots?.find((s) => String(s['snapshot-id']) === current)?.['manifest-list']
  if (listUrl) await pin(listUrl)
  const { manifests } = await icebergManifestList({ metadata, resolver: pinning })
  await Promise.all(manifests
    .filter((m) => (m.content ?? 0) === 0)
    .map((m) => pin(m.manifest_path, Number.isFinite(Number(m.manifest_length)) ? Number(m.manifest_length) : undefined)))
  return pinning
}

/**
 * @param {AsyncRow} row
 * @param {string[]} columns
 * @returns {Promise<Record<string, unknown>>}
 */
async function resolveAsyncRow(row, columns) {
  /** @type {Record<string, unknown>} */
  const out = row.resolved ? { ...row.resolved } : {}
  for (const column of columns) {
    if (Object.prototype.hasOwnProperty.call(out, column)) continue
    out[column] = await row.cells[column]?.()
  }
  return out
}

/**
 * Recover the column-name sort declaration from a table's default sort
 * order, so a rewrite into a fresh table directory (the cache's
 * compaction generation swap) can re-declare it. Returns `undefined`
 * when the table has no default sort order or uses non-identity
 * transforms the declaration can't express.
 *
 * @param {TableMetadata} metadata
 * @returns {{ column: string, direction: 'asc' | 'desc' }[] | undefined}
 */
export function sortColumnsFromMetadata(metadata) {
  const orderId = metadata['default-sort-order-id']
  const order = metadata['sort-orders']?.find((o) => o['order-id'] === orderId)
  if (!order || order.fields.length === 0) return undefined
  const schema = currentSchema(metadata)
  if (!schema) return undefined
  /** @type {{ column: string, direction: 'asc' | 'desc' }[]} */
  const columns = []
  for (const field of order.fields) {
    if (field.transform !== 'identity') return undefined
    const source = schema.fields.find((f) => f.id === field['source-id'])
    if (!source) return undefined
    columns.push({ column: source.name, direction: field.direction })
  }
  return columns
}

/**
 * Translate a column-name sort declaration into the Iceberg `SortOrder`
 * passed to `icebergCreateTable`. Sorting is by identity transform;
 * null ordering follows the Iceberg defaults (nulls-first for asc,
 * nulls-last for desc).
 *
 * (icebird does not export its `SortOrder` interface, so the type is
 * reached through `TableMetadata['sort-orders']`.)
 *
 * @param {readonly { column: string, direction?: 'asc' | 'desc' }[]} spec
 * @param {Schema} schema
 * @returns {TableMetadata['sort-orders'][number]}
 */
function sortOrderForColumns(spec, schema) {
  /** @type {TableMetadata['sort-orders'][number]['fields']} */
  const fields = []
  for (const { column, direction = 'asc' } of spec) {
    const field = schema.fields.find((f) => f.name === column)
    if (!field) throw new Error(`cache: sortOrder column '${column}' is not in the table schema`)
    fields.push({
      transform: 'identity',
      'source-id': field.id,
      direction,
      'null-order': direction === 'asc' ? 'nulls-first' : 'nulls-last',
    })
  }
  return { 'order-id': 1, fields }
}

/**
 * @param {TableMetadata} metadata
 * @returns {Schema | undefined}
 */
export function currentSchema(metadata) {
  const schemaId = metadata['current-schema-id']
  if (metadata.schemas?.length) {
    const match = metadata.schemas.find(s => s['schema-id'] === schemaId)
    if (match) return match
    return metadata.schemas[metadata.schemas.length - 1]
  }
  return undefined
}

/**
 * @param {TableMetadata} metadata
 * @returns {PartitionSpec | undefined}
 */
export function currentPartitionSpec(metadata) {
  const specId = metadata['default-spec-id']
  if (metadata['partition-specs']?.length) {
    const match = metadata['partition-specs'].find(s => s['spec-id'] === specId)
    if (match) return match
    return metadata['partition-specs'][metadata['partition-specs'].length - 1]
  }
  return undefined
}

/**
 * @param {TableMetadata} metadata
 */
function addedFilesSize(metadata) {
  const current = metadata['current-snapshot-id']
  const snapshot = metadata.snapshots?.find((entry) => String(entry['snapshot-id']) === String(current))
  const raw = snapshot?.summary?.['added-files-size']
  const value = raw === undefined ? 0 : Number(raw)
  return Number.isFinite(value) ? value : 0
}

/**
 * Locate one reconciliation scope's live rows in one data file, reading the
 * wide columns only where the snapshot comparison can still need them.
 *
 * At most ONE live in-scope row per snapshot key survives a reconcile, the
 * one equal to the snapshot's row, and CANDIDACY for that comparison follows
 * from the scope columns and the identity key alone: a row whose key the
 * snapshot no longer owes is retired whatever its payload holds, and an
 * out-of-scope row is never touched. So the reads stage:
 *
 *  - the SCOPE pass projects the `where` columns plus the key, a handful of
 *    dictionary-encoded strings, over every row group, and settles scope and
 *    candidacy for every row;
 *  - the VALUE pass projects the columns the scope pass did not read, over
 *    the row range holding that group's candidates, and merges them on so
 *    the caller's deep-equal still sees a full row.
 *
 * The two projections are disjoint and together cover the caller's column
 * list once, so a group holding a candidate costs what one full-width read
 * cost and a group holding none costs only the scope columns: for
 * `ai_gateway_messages`, three dictionary-encoded strings rather than sixty
 * columns with `raw_frame` and `content_text` among them. hyparquet decodes
 * a whole column chunk for any slice inside its row group, so narrowing the
 * value pass to the candidate range buys materialized rows rather than
 * bytes; the bytes come from the groups it never opens. Each group is
 * settled before the next is read, so only row positions cross a group
 * boundary.
 *
 * A batch of scopes shares one walk: `owner` maps a row to the snapshot whose
 * scope holds it, or to nothing, so a file is read once for every scope.
 *
 * @template O
 * @param {string} filePath
 * @param {Resolver} resolver
 * @param {{ owner: (row: Record<string, unknown>) => O | undefined, key: string, scopeColumns: string[], valueColumns: string[], claim: (owner: O, key: string) => boolean, keep: (owner: O, key: string, row: Record<string, unknown>) => boolean }} plan
 * @param {Set<bigint>} [deletedPositions]
 * @returns {Promise<{ pos: number, owner: O }[]>} the scoped rows to retire, in file order
 */
async function scanFileForScopedRows(filePath, resolver, plan, deletedPositions) {
  const { parquetMetadataAsync, parquetReadObjects, parquetSchema } = await import('hyparquet')
  const file = await Promise.resolve(resolver.reader(filePath))
  const metadata = await parquetMetadataAsync(file)
  const scopeColumns = physicalColumns(parquetSchema(metadata), plan.scopeColumns)
  const valueColumns = physicalColumns(parquetSchema(metadata), plan.valueColumns)
  /** @type {{ pos: number, owner: O }[]} */
  const retire = []
  let start = 0
  for (const group of metadata.row_groups) {
    const end = start + Number(group.num_rows)
    /** @type {Record<string, unknown>[] | undefined} */
    let scoped = /** @type {Record<string, unknown>[]} */ (await parquetReadObjects({
      file, metadata, columns: scopeColumns, rowStart: start, rowEnd: end,
    }))
    /** @type {{ pos: number, owner: O, key: string, row: Record<string, unknown> | undefined }[]} */
    const hits = []
    let first = -1
    let last = -1
    for (let i = 0; i < scoped.length; i++) {
      const pos = start + i
      if (deletedPositions?.has(BigInt(pos))) continue
      const row = scoped[i]
      const owner = plan.owner(row)
      if (owner === undefined) continue
      const key = String(row[plan.key])
      const candidate = plan.claim(owner, key)
      hits.push({ pos, owner, key, row: candidate ? row : undefined })
      if (!candidate) continue
      if (first < 0) first = pos
      last = pos
    }
    // Drop the group's scope rows before the value pass awaits: `hits` holds
    // the candidates it still compares, and the binding would otherwise keep
    // every other scope row reachable through the whole value decode (#2345).
    scoped = undefined
    const values = first < 0 ? [] : /** @type {Record<string, unknown>[]} */ (await parquetReadObjects({
      file, metadata, columns: valueColumns, rowStart: first, rowEnd: last + 1,
    }))
    for (const hit of hits) {
      if (hit.row && plan.keep(hit.owner, hit.key, { ...hit.row, ...values[hit.pos - first] })) continue
      retire.push(hit)
    }
    start = end
  }
  return retire
}

/**
 * Reconcile one exact scope in one table. The partition guard belongs to the
 * caller. A transaction publishes deletions and replacements together; a failed
 * commit leaves the prior snapshot readable and the source retries its snapshot.
 * @ref LLP 0449#reconciliation [implements]: unchanged keys retain their rows and ingest sequences
 * @param {string} tablePath
 * @param {readonly ColumnSpec[]} columns
 * @param {Record<string, unknown>[]} rows
 * @param {{ where: Record<string, string>, key: string }} scope
 * @param {(count: number) => Promise<bigint>} reserveSeq
 * @param {AppendOptions} [options]
 */
export async function reconcileRowsInTable(tablePath, columns, rows, scope, reserveSeq, options) {
  const result = await reconcileSnapshotsInTable(tablePath, columns, [{ rows, scope }], reserveSeq, options)
  return { rowsWritten: result.rowsWritten, rowsDeleted: result.rowsDeleted, rowCount: result.rowCount }
}

/**
 * Reconcile a batch of exact scopes in one table: one metadata load, one walk
 * over the files and one transaction for the whole batch, with each scope
 * settled exactly as a lone `reconcileRowsInTable` would settle it. Every
 * scope names the same `where` columns and the same key, and no two scopes
 * are equal, so each scoped row belongs to at most one snapshot.
 * @ref LLP 0527#batched-reconcile [implements]: per-session cost is one row lookup, not one metadata load
 * @param {string} tablePath
 * @param {readonly ColumnSpec[]} columns
 * @param {{ rows: Record<string, unknown>[], scope: { where: Record<string, string>, key: string } }[]} snapshots
 * @param {(count: number) => Promise<bigint>} reserveSeq
 * @param {AppendOptions} [options]
 * @returns {Promise<{ rowsWritten: number, rowsDeleted: number, rowCount: number, perSnapshot: { rowsWritten: number, rowsDeleted: number }[] }>}
 */
export async function reconcileSnapshotsInTable(tablePath, columns, snapshots, reserveSeq, options) {
  const { fileMightMatch } = await import('icebird/src/prune.js')
  const { fileCatalog, icebergTransaction, loadLatestFileCatalogMetadata } = await import('icebird')
  const { findDataFileEntries } = await import('icebird/src/write/stage-position-delete.js')
  if (!snapshots.length) throw new Error('Empty snapshot batch')
  const key = snapshots[0].scope.key
  const whereNames = Object.keys(snapshots[0].scope.where)
  if (!whereNames.length) throw new Error('Invalid snapshot scope')
  // The owner of a scoped row is found by walking a trie over its `where`
  // values in a fixed column order, so the lookup allocates nothing per row.
  /** @type {Map<unknown, any>} */
  const trie = new Map()
  /** @type {{ pending: Map<string, Record<string, unknown>>, rowsWritten: number, rowsDeleted: number }[]} */
  const owners = []
  let totalRows = 0
  for (const { rows, scope } of snapshots) {
    const names = Object.keys(scope.where)
    if (scope.key !== key || names.length !== whereNames.length || names.some(name => !whereNames.includes(name))) {
      throw new Error('Mixed snapshot scopes in one batch')
    }
    const records = rowsToIcebergRecords(columns, rows)
    const pending = new Map(records.map(row => [String(row[key]), row]))
    if (pending.size !== rows.length) throw new Error('Duplicate snapshot row identity')
    const owner = { pending, rowsWritten: 0, rowsDeleted: 0 }
    let node = trie
    for (let i = 0; i < whereNames.length - 1; i++) {
      const value = scope.where[whereNames[i]]
      let next = node.get(value)
      if (!next) node.set(value, next = new Map())
      node = next
    }
    const leaf = scope.where[whereNames[whereNames.length - 1]]
    if (node.has(leaf)) throw new Error('Duplicate snapshot scope in one batch')
    node.set(leaf, owner)
    owners.push(owner)
    totalRows += rows.length
  }
  const perSnapshot = () => owners.map(owner => ({ rowsWritten: owner.rowsWritten, rowsDeleted: owner.rowsDeleted }))
  const tablePresent = tableExists(tablePath)
  if (!tablePresent && !totalRows) return { rowsWritten: 0, rowsDeleted: 0, rowCount: 0, perSnapshot: perSnapshot() }
  // Create the table, or evolve an existing one in place. The transaction
  // below stages its append against the table's CURRENT schema, so a column
  // the dataset gained since this table was created would be dropped from
  // every reconciled row with no error. An empty append is the same switch
  // point a spool flush goes through (LLP 0029#in-place-evolution).
  if (!tablePresent || (totalRows && options?.declaration)) {
    await appendRowsToTable(tablePath, [...columns, INGEST_SEQ_COLUMN], [], options)
  }
  const { resolver, lister } = await getLocalIO()
  const url = tableUrlForDir(tablePath)
  const { metadata } = await loadLatestFileCatalogMetadata({ tableUrl: url, resolver, lister })
  const schema = currentSchema(metadata)
  const files = await findDataFileEntries(metadata, resolver)
  const deleted = await loadDeletedPositions(metadata, resolver, files)
  /** @type {{ file_path: string, pos: number }[]} */
  const deletes = []
  const names = columns.map(column => column.name)
  // Both halves of the staged projection stay inside the dataset's own
  // column list: a scope column the dataset does not declare was never
  // projected, so it must stay invisible to the scope pass too, and a row
  // can then never match a scope that names it.
  const declared = new Set(names)
  const scopeColumns = [...new Set([...whereNames, key])].filter(name => declared.has(name))
  const inScopePass = new Set(scopeColumns)
  const undeclared = whereNames.some(name => !declared.has(name))
  const plan = {
    owner: (/** @type {Record<string, unknown>} */ row) => {
      if (undeclared) return undefined
      /** @type {any} */
      let node = trie
      for (let i = 0; i < whereNames.length && node; i++) node = node.get(row[whereNames[i]])
      return /** @type {typeof owners[number] | undefined} */ (node)
    },
    key,
    scopeColumns,
    valueColumns: names.filter(name => !inScopePass.has(name)),
    // Every live in-scope row for a key the snapshot STILL OWES is a
    // candidate, so the copy equal to the snapshot survives wherever a key's
    // duplicates sit. A first-come claim would hand the key to whichever copy
    // the file walk met first, and that order is a race:
    // `findDataFileEntries` fills its map inside a `Promise.all` over
    // manifests (#2346). Candidacy is settled for a whole row group before
    // any `keep` runs, so a duplicate sitting behind the equal copy in the
    // SAME group is still read and compared. The `pending.delete` inside
    // `keep` is what spares every later group and file, which settle that
    // key's remaining duplicates as retirements without reading a payload.
    claim: (/** @type {typeof owners[number]} */ owner, /** @type {string} */ id) => owner.pending.has(id),
    // The unchanged-row test: a candidate equal to the snapshot's row keeps
    // its place and its ingest sequence, and the snapshot stops owing a write.
    keep: (/** @type {typeof owners[number]} */ owner, /** @type {string} */ id, /** @type {Record<string, unknown>} */ row) => {
      if (!isDeepStrictEqual(rowsToIcebergRecords(columns, [row])[0], owner.pending.get(id))) return false
      owner.pending.delete(id)
      return true
    },
  }
  let rowCount = 0
  for (const [filePath, { entry }] of files) rowCount += Number(entry.data_file.record_count) - (deleted.get(filePath)?.size ?? 0)
  for (const [filePath, { entry }] of files) {
    if (schema && !snapshots.some(({ scope }) => fileMightMatch(/** @type {ParquetQueryFilter} */ (scope.where), entry, schema))) continue
    for (const hit of await scanFileForScopedRows(filePath, resolver, plan, deleted.get(filePath))) {
      deletes.push({ file_path: filePath, pos: hit.pos })
      hit.owner.rowsDeleted++
    }
  }
  /** @type {Record<string, unknown>[]} */
  const writes = []
  for (const owner of owners) {
    owner.rowsWritten = owner.pending.size
    for (const row of owner.pending.values()) writes.push(row)
  }
  if (!deletes.length && !writes.length) return { rowsWritten: 0, rowsDeleted: 0, rowCount, perSnapshot: perSnapshot() }
  if (writes.length) {
    const first = await reserveSeq(writes.length)
    writes.forEach((row, index) => { row[INGEST_SEQ_COLUMN.name] = first + BigInt(index) })
  }
  const catalog = fileCatalog({ resolver, lister, conditionalCommits: true })
  await icebergTransaction({ catalog, tableUrl: url }, async tx => {
    for (let i = 0; i < deletes.length; i += PURGE_DELETE_BATCH_SIZE) {
      await tx.delete({ deletes: deletes.slice(i, i + PURGE_DELETE_BATCH_SIZE) })
    }
    if (writes.length) await tx.append({ records: writes })
  })
  return { rowsWritten: writes.length, rowsDeleted: deletes.length,
    rowCount: rowCount + writes.length - deletes.length, perSnapshot: perSnapshot() }
}
