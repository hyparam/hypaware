// @ts-check

import { createHash } from 'node:crypto'
import path from 'node:path'

import { discoverCachePartitions, discoverWatchedPartitions } from '../../../../src/core/cache/partition.js'
import { isUsagePolicyDrop } from '../../../../src/core/usage-policy/index.js'
import { scanColumnOrNulls } from '../../../../src/core/query/scan-column.js'
import { alignRows, canPushWhere, emptySource, unionSources, whereColumns } from '../../../../src/core/query/union-source.js'
import { AI_GATEWAY_MESSAGE_COLUMNS, aiGatewayRowsFromProjectedExchange, createAiGatewayConversationState } from './message_projector.js'
import { isPlainObject, stringValue } from 'hypaware/core/util'
import { deriveIsUserInput, withIsUserInput } from './is_user_input.js'
import { Attr, getLogger } from '../../../../src/core/observability/index.js'

/**
 * @import { AiGatewayProjectedExchange, AiGatewaySettlementEnricher, BackfillEvent, BackfillItem, BackfillRunContext, BackfillMaterializeContext, BackfillMaterializerContribution, CachePartitionMeta, ColumnSpec, DatasetColumnBackfill, DatasetColumnBackfillPass, DatasetDataSourceContext, DatasetDiscoveryContext, DatasetRefreshResult, DatasetRegistration, DatasetResettlePairs, DatasetSettleContext, QueryPartition, QueryStorageService, ScannableDataSource } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../../../src/core/cache/types.js'
 * @import { ClaudeToolPairMerge, GatewayState } from './types.js'
 */

const PLUGIN_NAME = '@hypaware/ai-gateway'

/**
 * Materializer dispatch key. Backfill providers (e.g. `@hypaware/claude`,
 * `@hypaware/codex`) yield `BackfillItem`s of this `kind` carrying an
 * `AiGatewayProjectedExchange` as `value`; the `hyp backfill` runner
 * resolves them to this materializer to produce `ai_gateway_messages`
 * rows.
 */
export const AI_GATEWAY_PROJECTED_EXCHANGE_KIND = 'ai_gateway.projected_exchange'

export const DATASET_NAME = 'ai_gateway_messages'
// @ref LLP 0030#breaking: the partition key moved from conversation_id
// to session_id (schema v6). The label bump gives the recreated cache a
// fresh partition path; discoverParts still lists the legacy v4 path so
// any pending v4 spool still flushes.
export const PARTITION_LABEL = 'proxy_messages_v5'
const LEGACY_PARTITION_LABELS = Object.freeze(['proxy_messages_v4'])

/**
 * Column shape for `ai_gateway_messages`. The shape is owned by the
 * AI gateway plugin and versioned through the partition label.
 *
 * @type {ReadonlyArray<ColumnSpec>}
 */
export const AI_GATEWAY_SCHEMA_COLUMNS = AI_GATEWAY_MESSAGE_COLUMNS

/** @type {{ columns: ColumnSpec[] }} */
export const AI_GATEWAY_SCHEMA = { columns: [...AI_GATEWAY_SCHEMA_COLUMNS] }

/**
 * On-disk table path under the kernel-managed cache. The plugin writes
 * through `ctx.storage.appendRows`; the storage service owns durable
 * spool and Iceberg flush details.
 *
 * @param {QueryStorageService} storage
 * @returns {string}
 */
export function aiGatewayTablePath(storage) {
  return storage.cacheTablePath(DATASET_NAME, [PARTITION_LABEL])
}

/**
 * Discover all partitions for `ai_gateway_messages`, including
 * new-style per-client/date partitions and the current/legacy
 * `proxy_messages_v*` spool partitions.  Always includes the current
 * and legacy spool paths so pending data gets flushed during query
 * settlement (the v4 → v5 bump on the session_id partition split means
 * a recreated cache can still carry residual v4 spool).
 *
 * @param {DatasetDiscoveryContext} ctx
 * @param {CachePartitionMeta[]} [cachedParts] Already-discovered committed partitions, when a caller also needs their metadata.
 * @returns {Promise<QueryPartition[]>}
 */
export async function discoverParts(ctx, cachedParts) {
  const cacheDir = ctx.cacheDir ?? ''
  if (!cacheDir) return []

  /** @type {QueryPartition[]} */
  const partitions = []
  const seen = new Set()

  for (const label of [PARTITION_LABEL, ...LEGACY_PARTITION_LABELS]) {
    const spoolPath = path.join(cacheDir, 'datasets', DATASET_NAME, label)
    if (seen.has(spoolPath)) continue
    partitions.push({
      dataset: DATASET_NAME,
      partition: { partition: label },
      tablePath: spoolPath,
    })
    seen.add(spoolPath)
  }

  const discovered = cachedParts ?? await discoverCachePartitions(cacheDir, buildDiscoveryScope(ctx.scope))
  for (const p of discovered) {
    if (seen.has(p.path)) continue
    seen.add(p.path)
    partitions.push({
      dataset: DATASET_NAME,
      partition: p.partition,
      tablePath: p.path,
    })
  }

  return partitions
}

/**
 * Live-ingest refresh path. Rows are written through the kernel cache
 * service from the gateway recorder, so there is no external source
 * file to refresh here.
 *
 * @returns {Promise<DatasetRefreshResult>}
 */
export async function refreshPartition() {
  return { status: 'skipped', rows: 0 }
}

/**
 * Build a squirreling-compatible AsyncDataSource over all discovered
 * partitions.  Unions data from legacy and new-style partitions so
 * queries see a seamless view across the transition.
 *
 * @param {QueryPartition[]} partitions
 * @param {DatasetDataSourceContext} ctx
 * @returns {Promise<ScannableDataSource>}
 */
export async function createDataSource(partitions, ctx) {
  const storage = /** @type {ExtendedQueryStorageService} */ (ctx.storage)

  // Re-discover partitions to pick up any newly flushed data that
  // wasn't visible during the initial discoverParts call.
  const freshPartitions = await discoverCachePartitions(storage.cacheRoot, buildDiscoveryScope(ctx.scope))

  /** @type {Set<string>} */
  const tablePaths = new Set()
  for (const p of partitions) {
    if (p.tablePath) tablePaths.add(p.tablePath)
  }
  for (const p of freshPartitions) {
    tablePaths.add(p.path)
  }

  /** @type {ScannableDataSource[]} */
  const sources = []
  for (const tablePath of tablePaths) {
    const source = await storage.dataSourceForTable(tablePath)
    // Skip only sources KNOWN empty. icebird omits numRows when the current
    // snapshot carries position deletes (a live count would need a scan), so
    // treating undefined as 0 here silently dropped every partition touched
    // by hyp purge and blinded all queries to its surviving rows.
    // @ref LLP 0104 [constrained-by]: purge deletes rows via position deletes; an unknowable count must not read as an empty partition
    if (source && source.numRows !== 0) sources.push(source)
  }

  if (sources.length === 0) return emptySource(SCHEMA_COLUMN_NAMES)
  if (sources.length === 1) return withSchemaColumns(sources[0])
  return withSchemaColumns(unionSources(sources))
}

const SCHEMA_COLUMN_NAMES = AI_GATEWAY_SCHEMA_COLUMNS.map((c) => c.name)

/**
 * Expose the dataset's DECLARED schema columns on a data source even when the
 * underlying parquet partitions physically lack some of them (the normal state
 * after an additive schema bump), when older partitions predate a new column
 * (e.g. `git_remote`/`head_sha`/`repo_root` in v7, LLP 0032). Squirreling's
 * `validateScan` rejects a SELECT that names a column absent from the source's
 * `columns`, so without this a contract or query that reads a freshly-added
 * column would throw `ColumnNotFoundError` over any pre-bump partition. The scan
 * itself is unchanged: a column an old partition physically lacks stays
 * addressable, and the exact value a read of it yields depends on the read path
 * (LLP 0015#multi-partition-union).
 *
 * @ref LLP 0032#capture [implements]: additive columns stay queryable over old partitions; no partition-label bump / cache wipe needed
 * @param {ScannableDataSource} source
 * @returns {ScannableDataSource}
 */
function withSchemaColumns(source) {
  const columns = Array.from(new Set([...source.columns, ...SCHEMA_COLUMN_NAMES]))
  /** @type {ScannableDataSource} */
  const wrapped = {
    columns,
    numRows: source.numRows,
    scan(options) {
      // The engine names this scan's output columns from the list advertised
      // here, but fills them from each row's own `columns`. A partition that
      // predates a declared column yields a SHORTER row, which slides every
      // output name past the gap onto its neighbour's value: over a drifted
      // union `SELECT *, git_remote` answered with git_remote's value under
      // the name of the column that happened to follow the star's short
      // width. Pad each row back out to the advertised list.
      // @ref LLP 0241#alignment [implements]: a declared-but-absent column becomes a padded cell, not a missing slot the star can slide through
      const scanColumns = options?.columns ?? columns
      const result = source.scan(options)
      return {
        appliedWhere: result.appliedWhere,
        appliedLimitOffset: result.appliedLimitOffset,
        rows: () => alignRows(result.rows(), scanColumns),
      }
    },
  }
  // Forward the column-stream hook so single-column aggregates stay on the
  // engine's streaming fast path. A source that physically lacks the
  // requested column (the additive schema-drift case this wrapper exists
  // for) is never asked for it: a parquet-backed source throws on a column
  // it cannot find, so `scanColumnOrNulls` streams a null per row instead,
  // and every partition's chunk reads the same way to an accumulator. This
  // is NOT the value the row path reads: `scan` above pads an absent cell
  // with `undefined` (LLP 0241 §alignment), and 0241 deliberately left the
  // null/undefined split between the two paths unsettled, so nothing may
  // branch on which one it got.
  //
  // A `where` naming a DECLARED-but-physically-absent column can't be
  // handed to the source either: this wrapper is the only layer that knows
  // the column exists at all. Strip the predicate (and the limit/offset that
  // are only meaningful after it) and report `appliedWhere: false`; the
  // engine then filters over the null stream, where IS NULL and friends
  // read the absent column correctly.
  // @ref LLP 0055 [implements]: withSchemaColumns forwards scanColumn; a partition lacking the column yields nulls, never throws
  // @ref LLP 0098#wrapper-duties [implements]: a predicate naming a declared-but-absent column is stripped before it can reach a parquet filter
  if (typeof source.scanColumn === 'function') {
    wrapped.scanColumn = (options) => {
      const pushable = !options.where || canPushWhere(source, whereColumns(options.where))
      const subOptions = pushable ? options : { column: options.column, signal: options.signal }
      const inner = scanColumnOrNulls(source, subOptions)
      return {
        appliedWhere: pushable && inner.appliedWhere,
        appliedLimitOffset: pushable && inner.appliedLimitOffset,
        chunks: inner.chunks,
      }
    }
  }
  // Native batches are transparent only when the physical prepared schema
  // already covers the full declared schema. A drifted source stays on the
  // row/column paths above, which own its absent-column semantics.
  // @ref LLP 0294#schema-drift [implements]: prepared batches never invent a value for a declared-but-absent field
  if (source.schema && source.prepareScan) {
    const prepareScan = source.prepareScan
    const fieldsByName = new Map(source.schema.fields.map((field) => [field.name, field]))
    if (columns.every((column) => fieldsByName.has(column))) {
      wrapped.schema = {
        fields: columns.map((column) => /** @type {NonNullable<ReturnType<typeof fieldsByName.get>>} */ (fieldsByName.get(column))),
      }
      wrapped.prepareScan = (request) => prepareScan.call(source, request)
    }
  }
  return wrapped
}

/**
 * @param {DatasetDiscoveryContext['scope'] | DatasetDataSourceContext['scope'] | undefined} scope
 */
function buildDiscoveryScope(scope) {
  return {
    datasets: [DATASET_NAME],
    ...(scope?.date ? { date: scope.date } : {}),
    ...(scope?.dates ? { dates: scope.dates } : {}),
    ...(scope?.from ? { from: scope.from } : {}),
    ...(scope?.to ? { to: scope.to } : {}),
  }
}

/**
 * The DatasetRegistration passed to `ctx.query.registerDataset` from
 * activate(). Takes the gateway state so `settleBatch` can dispatch to
 * registered settlement enrichers by `client_name`.
 *
 * @param {GatewayState} [state]
 * @returns {DatasetRegistration}
 */
export function aiGatewayDatasetRegistration(state) {
  return {
    name: DATASET_NAME,
    plugin: PLUGIN_NAME,
    schema: AI_GATEWAY_SCHEMA,
    // Forward under the `proxy` ingest signal: the central server maps
    // `proxy` -> ai_gateway_messages. Without this the central forward
    // sink falls back to the dataset name, which is not a known signal,
    // and AI-gateway rows never leave the gateway.
    sourceSignal: 'proxy',
    primaryTimestampColumn: 'message_created_at',
    cachePartitioning: {
      source: {
        columns: ['client_name', 'conversation_source', 'provider'],
        fallback: 'unknown',
      },
      // Declared once and never filled: both are read from Claude transcript
      // line types (`compact_boundary`, `attachment`) that never become
      // message rows. Dropped from every table that still holds them.
      // @ref LLP 0631#retired [implements]
      retiredColumns: ['logical_parent_uuid', 'attachment_type'],
      iceberg: {
        // @ref LLP 0311#date-partition [implements]: the cache partitions on
        // date alone; the identity columns are sortOnly lookup columns, so
        // the table sorts by them without the one-file-per-session floor.
        // @ref LLP 0022#within-partition-sort: these identity fields, in
        // declared order, still seed the export sort order (sortOnly does
        // not affect the export), so session_id leads the clustering and
        // conversation_id rides along as a secondary thread-lookup sort key.
        fields: [
          { column: 'session_id', transform: 'identity', required: true, sortOnly: true },
          { column: 'conversation_id', transform: 'identity', sortOnly: true },
          { column: 'cwd', transform: 'identity', sortOnly: true },
          { column: 'date', transform: 'identity', required: true },
        ],
      },
    },
    discoverPartitions: discoverParts,
    refreshPartition,
    createDataSource,
    settleBatch: createSettleBatch(state),
    resettleBatch: createResettleBatch(state),
    // @ref LLP 0620#local [implements]: the re-settle rewrite merges a Claude
    // tool call both lanes stored, by its key, without the transcript
    resettlePairs: CLAUDE_TOOL_PAIRS,
    columnBackfill: MESSAGE_COLUMN_BACKFILL,
  }
}

/**
 * Build the flush-time settlement pass (LLP 0024). On each flush batch:
 *
 *  1. Choose the rows the enricher sees (`planSettleSelection`), and
 *     short-circuit when there are none - the common case, so the hot path
 *     does zero transcript or storage I/O.
 *  2. Group selected rows by `client_name` and hand each group to the
 *     enricher registered for that client; the enricher upgrades the rows it
 *     can match against its native log (re-stamping
 *     `message_id`/`part_id`/native identity, clearing `identity_source`),
 *     re-resolves a null-cwd row's `cwd` from the now-present session context
 *     (filling it, or marking the row for removal when it resolves to a
 *     `.hypignore` `ignore`, LLP 0085), re-points the links of the rows whose
 *     predecessors it just renamed (LLP 0440), and returns the rest unchanged.
 *  3. Dedupe by `part_id` against already-committed partitions and
 *     within-batch. The committed row wins (the flush path has no
 *     row-delete; dropping the in-flight duplicate is the only achievable
 *     collapse). A fallback-carrying batch dedupes whole, so an upgraded row
 *     collapses onto the uuid twin a later replay already wrote. Any other
 *     batch dedupes only its Claude sweep-lane rows (`isClaudeSweepRow`),
 *     against committed rows and the other lanes' rows in the same batch, so
 *     a sweep row whose OTEL or proxy twin landed first never commits beside
 *     it; a batch with no sweep rows reads nothing.
 *  4. Keep one usage carrier per Claude response across partial transcript
 *     reads, even when no identity upgrade was needed.
 *  5. Copy each surviving carrier's `attributes.usage` into the token columns.
 *  6. Decide `is_user_input` for every row, after the enricher's transcript stamps
 *     (LLP 0642#derivation).
 *
 * @param {GatewayState | undefined} state
 * @returns {(rows: Record<string, unknown>[], ctx: DatasetSettleContext) => Promise<Record<string, unknown>[]>}
 */
function createSettleBatch(state) {
  return async function settleBatch(rows, ctx) {
    if (!Array.isArray(rows) || rows.length === 0) return rows
    const plan = planSettleSelection(rows, state?.enrichers)
    if (!plan) return withIsUserInput(withUsageColumns(await retainClaudeUsageCarriers(await dedupeSweepRows(rows, ctx), ctx.storage)))
    // @ref LLP 0085 [implements]: the settle pass may now REMOVE a row (a
    // late-resolved `.hypignore` ignore), not only upgrade its identity - the
    // filtered batch is what gets committed, so the dropped row never reaches a
    // durable partition or a sink.
    /** @type {Map<string, number>} */
    const misses = new Map()
    const settled = await upgradeFallbackRows(rows, state, {
      ...ctx,
      onSettleMiss: (reason) => { misses.set(reason, (misses.get(reason) ?? 0) + 1) },
    }, {
      select: (row) => plan.selected.has(row),
      allowDrop: true,
    })
    if (misses.size > 0) logSettleMisses(misses)
    // A fallback->native upgrade can twin any committed row, so a
    // fallback-carrying batch dedupes whole. A pure cwd-enrich/drop pass
    // creates no new twins; such a batch, like the no-plan case, dedupes only
    // its sweep-lane rows.
    const fresh = plan.hasFallback
      ? await dedupeByPartId(settled, ctx)
      : await dedupeSweepRows(settled, ctx)
    return withIsUserInput(withUsageColumns(await retainClaudeUsageCarriers(fresh, ctx.storage)))
  }
}

/**
 * One event per flush that left rows unsettled, with a count per reason the
 * enricher gave. Only the flush reports: a speculative probe or a maintenance
 * re-settle passes no callback, so the same row is never counted twice.
 *
 * @ref LLP 0620#why-the-lookup-misses [implements]: name why a fallback row
 *   kept its provisional identity, so a field report carries its own cause
 * @param {Map<string, number>} misses
 */
function logSettleMisses(misses) {
  /** @type {Record<string, number>} */
  const counts = {}
  let total = 0
  for (const [reason, count] of misses) {
    counts[`miss_${reason}`] = count
    total += count
  }
  getLogger('plugin.ai-gateway').info('ai_gateway.settle_miss', {
    [Attr.COMPONENT]: 'ai-gateway', [Attr.OPERATION]: 'settle_identity',
    status: 'miss', miss_count: total, ...counts,
  })
}

/** The token columns, named exactly as their `attributes.usage` keys. */
const USAGE_COLUMN_NAMES = Object.freeze([
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_tokens',
])

/**
 * Fill the token columns from each row's `attributes.usage`, in place. Runs
 * last, so a carrier `retainClaudeUsageCarriers` just stripped stays NULL.
 * Rows without usage are left alone and land NULL. Exported for the server,
 * whose ingest does not run this dataset's settle step.
 *
 * @ref LLP 0590#derivation [implements]: one derivation point, after the carrier is settled
 * @param {Record<string, unknown>[]} rows
 * @returns {Record<string, unknown>[]}
 */
export function withUsageColumns(rows) {
  for (const row of rows) {
    const usage = rowUsage(row)
    if (usage) setUsageColumns(row, usage)
  }
  return rows
}

/**
 * @param {Record<string, unknown>} row
 * @param {Record<string, unknown> | undefined} usage NULLs every column when absent
 */
function setUsageColumns(row, usage) {
  for (const name of USAGE_COLUMN_NAMES) row[name] = usage ? usageCount(usage[name]) : null
}

/**
 * A count the column can hold, or null. A non-integer stays only in the JSON.
 * @param {unknown} value
 * @returns {number | null}
 */
function usageCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

/**
 * The usage a row adds to the token columns. A `session_usage` row (Droid,
 * Mastra Code) carries a running lifetime total that is re-sent as it grows,
 * so it stays in `attributes.usage` only.
 *
 * @ref LLP 0590#additive [implements]: the columns hold only counts a reader can sum
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown> | undefined}
 */
function rowUsage(row) {
  if (row.provider_subtype === 'session_usage') return undefined
  const attrs = typeof row.attributes === 'string' ? safeParseJson(row.attributes) : row.attributes
  return isPlainObject(attrs) && isPlainObject(attrs.usage) ? attrs.usage : undefined
}

/**
 * The key two copies of one Claude tool call or result share, or undefined
 * for a row that does not take part. Exported for the server, whose ingest
 * index and merge pass key on the same identity (prefixed by the org).
 *
 * @ref LLP 0620#tool-identity [implements]: session, tool call id and part
 *   kind; a call and its result never share a key
 * @param {Record<string, unknown>} row
 * @returns {string | undefined}
 */
export function claudeToolPairKey(row) {
  if (row.client_name !== 'claude' && row.client_name !== 'claude-desktop') return undefined
  if (row.provider !== 'anthropic') return undefined
  if (row.part_type !== 'tool_call' && row.part_type !== 'tool_result') return undefined
  const session = stringValue(row.session_id)
  const toolCallId = stringValue(row.tool_call_id)
  if (!session || !toolCallId) return undefined
  return `${session}\0${toolCallId}\0${row.part_type}`
}

/**
 * The re-settle rewrite's key-matched merge for Claude tool rows: the columns
 * `claudeToolPairKey` reads, the key, and the merge.
 *
 * @type {DatasetResettlePairs}
 */
const CLAUDE_TOOL_PAIRS = Object.freeze({
  columns: ['client_name', 'provider', 'session_id', 'tool_call_id', 'part_type'],
  key: claudeToolPairKey,
  merge: mergeClaudeToolPair,
})

/** Identity columns the survivor always takes from the native row. */
const NATIVE_IDENTITY_COLUMNS = Object.freeze([
  'message_id', 'provider_uuid', 'part_id', 'part_index', 'message_index', 'previous_message_id',
  'parent_uuid', 'source_tool_assistant_uuid', 'agent_id', 'is_sidechain', 'raw_frame',
])

/**
 * Columns the survivor takes from the native row when it has a value, as
 * flush settlement does from a transcript line (`assignTranscriptIdentity`).
 */
const NATIVE_WHEN_SET_COLUMNS = Object.freeze([
  'request_id', 'prompt_id', 'provider_type', 'provider_subtype', 'entrypoint', 'user_type', 'permission_mode',
  'parent_thread_id', 'hook_event', 'is_compact_summary', 'compact_metadata',
])

/** The call's content and time, which come from its earliest copy. */
const CONTENT_COLUMNS = Object.freeze([
  'content_text', 'tool_name', 'tool_args', 'tool_result_for', 'caller_type', 'thinking_signature', 'is_error',
  'message_created_at', 'date',
])

/**
 * Merge the rows of one Claude tool key into the row the key keeps. Pure: it
 * reads the rows it is given and returns a new object, so a caller decides
 * what to delete and what to write.
 *
 * - `no_pair`: no live (fallback) row, or no native row.
 * - `ambiguous`: more than one native `part_id`; nothing merges.
 * - `merged`: `survivor` replaces every row given.
 *
 * The survivor is what flush settlement writes when its transcript lookup
 * hits: native identity on the live row. Content and time come from the
 * earliest copy, so a replay (stamped with its later request time) never
 * replaces the original. Usage and the token columns move together, copied
 * as stored on one carrier and never re-derived, so column sums only change
 * where more than one row carried usage; those copies come back in
 * `discardedUsage` for the caller to count.
 *
 * @ref LLP 0620#unambiguous [implements]: exactly one native part_id, any number of live rows
 * @ref LLP 0620#survivor [implements]: identity from the native row, content from the earliest copy, usage once
 * @param {Record<string, unknown>[]} rows every row of one key, from one org
 * @returns {ClaudeToolPairMerge}
 */
export function mergeClaudeToolPair(rows) {
  // The hosted pass deletes what this merges, so a caller's grouping is not
  // trusted: every row must carry the same key.
  const key = rows.length > 0 ? claudeToolPairKey(rows[0]) : undefined
  if (!key || rows.some((row) => claudeToolPairKey(row) !== key)) return { status: 'no_pair', discardedUsage: [] }
  /** @type {Record<string, unknown>[]} */
  const live = []
  /** @type {Record<string, unknown> | undefined} */
  let native
  for (const row of rows) {
    if (isFallbackRow(row)) {
      live.push(row)
    } else if (!native) {
      native = row
    } else if (partIdKey(row) !== partIdKey(native)) {
      return { status: 'ambiguous', discardedUsage: [] }
    }
  }
  if (!native || live.length === 0) return { status: 'no_pair', discardedUsage: [] }

  const earliestLive = earliestRow(live, live)
  const contentRow = earliestRow([native, ...live], live)

  /** @type {Record<string, unknown>} */
  const survivor = {}
  for (const name of new Set([...Object.keys(native), ...Object.keys(earliestLive)])) {
    survivor[name] = earliestLive[name] ?? native[name]
  }
  for (const name of NATIVE_IDENTITY_COLUMNS) survivor[name] = native[name]
  for (const name of NATIVE_WHEN_SET_COLUMNS) {
    if (native[name] !== undefined && native[name] !== null) survivor[name] = native[name]
  }
  for (const name of CONTENT_COLUMNS) survivor[name] = contentRow[name]

  // One carrier: the earliest live row's copy when a live row carried usage,
  // else the earliest native one. The token columns travel with it as stored.
  const carriers = [native, ...live].filter((row) => rowUsage(row))
  const liveCarriers = carriers.filter((row) => row !== native)
  const carrier = liveCarriers.length > 0
    ? earliestRow(liveCarriers, liveCarriers)
    : carriers.length > 0 ? native : undefined
  for (const name of USAGE_COLUMN_NAMES) survivor[name] = carrier ? carrier[name] ?? null : null
  survivor.attributes = mergedAttributes(native, earliestLive, carrier)

  return {
    status: 'merged',
    survivor,
    discardedUsage: carriers.filter((row) => row !== carrier).map((row) => /** @type {Record<string, unknown>} */ (rowUsage(row))),
  }
}

/**
 * The earliest row by `message_created_at`; a tie goes to a preferred row,
 * then to the smaller `part_id`, so every caller picks the same one.
 *
 * @param {Record<string, unknown>[]} rows
 * @param {Record<string, unknown>[]} preferred
 */
function earliestRow(rows, preferred) {
  let best = rows[0]
  for (const row of rows.slice(1)) {
    const order = compareCreatedAt(row, best)
    if (order < 0) { best = row; continue }
    if (order > 0) continue
    const rowPreferred = preferred.includes(row)
    const bestPreferred = preferred.includes(best)
    if (rowPreferred !== bestPreferred) {
      if (rowPreferred) best = row
      continue
    }
    if (String(row.part_id ?? '') < String(best.part_id ?? '')) best = row
  }
  return best
}

/**
 * @param {Record<string, unknown>} a
 * @param {Record<string, unknown>} b
 */
function compareCreatedAt(a, b) {
  const ta = createdAtMs(a.message_created_at)
  const tb = createdAtMs(b.message_created_at)
  if (ta === tb) return 0
  if (ta === undefined) return 1
  if (tb === undefined) return -1
  return ta < tb ? -1 : 1
}

/**
 * A row's `message_created_at` in milliseconds, from the forms the column is
 * stored and read in (a Date, an ISO string, or epoch milliseconds). A bigint
 * is not one of them, so it reads as missing, like any unreadable value.
 *
 * @param {unknown} value
 */
function createdAtMs(value) {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * The survivor's attributes: the native row's, overlaid by the live row's
 * (one level deep), without the fallback marker and match key, and with the
 * carrier's usage or none. Kept in the live row's stored form.
 *
 * @param {Record<string, unknown>} native
 * @param {Record<string, unknown>} live
 * @param {Record<string, unknown> | undefined} carrier
 */
function mergedAttributes(native, live, carrier) {
  const nativeAttrs = parseAttributes(native.attributes)
  const liveAttrs = parseAttributes(live.attributes)
  /** @type {Record<string, unknown>} */
  const merged = { ...nativeAttrs }
  for (const [key, value] of Object.entries(liveAttrs)) {
    const prior = merged[key]
    merged[key] = isPlainObject(prior) && isPlainObject(value) ? { ...prior, ...value } : value
  }
  if (isPlainObject(merged.gateway)) {
    const { identity_source: _marker, ...gateway } = merged.gateway
    merged.gateway = gateway
  }
  if (isPlainObject(merged.claude)) {
    const { match_key: _key, ...claude } = merged.claude
    merged.claude = claude
  }
  delete merged.usage
  const usage = carrier ? rowUsage(carrier) : undefined
  if (usage) merged.usage = usage
  return typeof live.attributes === 'string' ? JSON.stringify(merged) : merged
}

/**
 * @param {unknown} attributes
 * @returns {Record<string, unknown>}
 */
function parseAttributes(attributes) {
  const parsed = typeof attributes === 'string' ? safeParseJson(attributes) : attributes
  return isPlainObject(parsed) ? parsed : {}
}

/**
 * Maintenance fills the token columns into partitions written before them,
 * counting each response once (LLP 0590#dedupe). Within the partition, usage
 * rows are grouped: a Claude response by its request id (or API message id),
 * any other row only with exact copies of itself (same session, message and
 * part). One row per group gets the columns: the one with the most output
 * tokens, first in scan order on a tie. The rest get NULL. `attributes` is
 * written back untouched, so the repair can be redone from it.
 *
 * @type {DatasetColumnBackfill}
 */
const USAGE_COLUMN_BACKFILL = Object.freeze({
  columns: AI_GATEWAY_MESSAGE_COLUMNS.filter((column) => USAGE_COLUMN_NAMES.includes(column.name)),
  observeColumns: ['session_id', 'message_id', 'part_id', 'request_id', 'provider', 'role', 'client_name', 'raw_frame', 'attributes'],
  createPass: createUsageBackfillPass,
})

/**
 * Everything maintenance fills into a partition written before it: the token
 * columns above and `is_user_input`. A partition whose first schema lacks any of
 * them owes one rewrite, so one created after the token columns and before
 * `is_user_input` is rewritten once more. `is_user_input` needs no first scan: it is
 * decided from the row being written.
 *
 * @ref LLP 0642#old-rows [implements]: old partitions get `is_user_input` from the markers they already store
 * @type {DatasetColumnBackfill}
 */
const MESSAGE_COLUMN_BACKFILL = Object.freeze({
  columns: [...USAGE_COLUMN_BACKFILL.columns, ...AI_GATEWAY_MESSAGE_COLUMNS.filter((column) => column.name === 'is_user_input')],
  observeColumns: USAGE_COLUMN_BACKFILL.observeColumns,
  createPass() {
    const usage = createUsageBackfillPass()
    return {
      observe: usage.observe,
      apply(row) {
        const filled = usage.apply(row)
        // The usage pass copies only a row it changed; never write to the scan's own row.
        const next = filled === row ? { ...row } : filled
        next.is_user_input = deriveIsUserInput(next)
        return next
      },
    }
  },
})

/** @returns {DatasetColumnBackfillPass} */
function createUsageBackfillPass() {
  /** @type {Map<string, number | null>} largest output count per group, -1 for none;
   * null means its carrier was already written. Reuse the entry instead of
   * growing a second table-sized set during the write pass. */
  const best = new Map()
  return {
    observe(row) {
      const usage = rowUsage(row)
      if (!usage) return
      const key = usageGroupKey(row)
      const out = usageCount(usage.output_tokens) ?? -1
      const top = best.get(key)
      if (top === undefined || (top !== null && out > top)) best.set(key, out)
    },
    apply(row) {
      const usage = rowUsage(row)
      if (!usage) return row
      const key = usageGroupKey(row)
      const top = best.get(key)
      // A group the observe scan never saw (a fallback the rewrite re-settled
      // under a new identity) is counted rather than lost.
      const wins = top !== null && (top === undefined || (usageCount(usage.output_tokens) ?? -1) >= top)
      if (wins) best.set(key, null)
      const next = { ...row }
      setUsageColumns(next, wins ? usage : undefined)
      return next
    },
  }
}

/**
 * The group a usage row is counted in. Claude's two lanes record one
 * response under different message ids but the same request id, so a Claude
 * row groups by `claudeResponseKeys`, request first. Any other row groups
 * only with exact copies of itself: other adapters' request ids are not known
 * to name one response.
 *
 * @param {Record<string, unknown>} row
 * @returns {string}
 */
function usageGroupKey(row) {
  if (claudeUsage(row)) {
    const keys = claudeResponseKeys(row)
    const key = keys.find((k) => k.includes('\0request\0')) ?? keys[0]
    if (key) return key
  }
  return `${stringValue(row.session_id) ?? ''}\0part\0${stringValue(row.message_id) ?? ''}\0${stringValue(row.part_id) ?? ''}`
}

/**
 * Drop the Claude sweep-lane rows of a non-fallback batch whose `part_id` a
 * committed row, or another lane's row in this batch, already holds. The
 * Claude backfill sweep and the OTEL telemetry listener each name a turn's
 * parts with the same native ids, and each checks for the other only before
 * its own write: a turn both lanes reach between those checks spools twice.
 * Spool appends drain in order and every batch commits before the next is
 * settled, so whichever copy was appended second meets its twin here, in this
 * batch or already committed. A late OTEL fallback is caught by the
 * whole-batch dedupe; this catches a late sweep row. The sweep copy is the
 * one dropped, which keeps the live row's lane and provenance.
 *
 * Returns the batch unchanged, with no storage read, when it holds no sweep
 * row: live OTEL and proxy flushes, including the wanted-only batches
 * LLP 0560 keeps off the scan, stay on the fast path.
 *
 * @ref LLP 0252#projection-unchanged [implements]: the producers' overlap
 *   collapses on `part_id`, here for the race the pre-write checks leave open
 * @ref LLP 0560#wants [constrained-by]: a wanted-only batch must not pay a
 *   committed scan, so the trigger is a sweep row, never the client
 * @param {Record<string, unknown>[]} rows
 * @param {DatasetSettleContext} ctx
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function dedupeSweepRows(rows, ctx) {
  if (!rows.some(isClaudeSweepRow)) return rows
  return dedupeByPartId(rows, ctx, isClaudeSweepRow)
}

/**
 * A row the Claude backfill sweep wrote. The materializer stamps
 * `conversation_source` with the client name (`claude` or
 * `claude-desktop`); the proxy and OTEL lanes stamp `claude_code`. Reads two
 * plain columns, so it costs no attributes parse.
 *
 * @param {Record<string, unknown>} row
 */
function isClaudeSweepRow(row) {
  const client = row.client_name
  return (client === 'claude' || client === 'claude-desktop') &&
    row.conversation_source === client
}

/**
 * A growing transcript can move its last-visible usage block between flushes.
 * Keep the committed response carrier, or the first carrier in this batch.
 * Read only candidate sessions and retain only candidate response keys. This
 * runs once per flush, never once per message, and has no lifetime index.
 * @ref LLP 0559#usage-carrier: append-only recovery cannot move committed usage
 * @param {Record<string, unknown>[]} rows
 * @param {QueryStorageService} storage
 */
async function retainClaudeUsageCarriers(rows, storage) {
  const wanted = new Set()
  const sessions = new Set()
  for (const row of rows) {
    if (!claudeUsage(row)) continue
    const keys = claudeResponseKeys(row)
    for (const key of keys) wanted.add(key)
    if (keys.length > 0) sessions.add(String(row.session_id))
  }
  if (wanted.size === 0) return rows
  const seen = new Set()
  if (canScanExistingRows(storage)) {
    const columns = ['session_id', 'provider', 'client_name', 'role', 'request_id', 'raw_frame', 'attributes']
    // Same scoping rules as `scanExistingPartIds`: a list past the cap, or a
    // partition that rejects the scoped read, takes the full read. Only an
    // error from the full read fails the flush.
    const where = sessions.size <= MAX_SCOPED_SESSION_IDS
      ? { session_id: [...sessions], role: ['assistant'], provider: ['anthropic'] }
      : undefined
    const partitions = await storage.discoverCachePartitions({ datasets: [DATASET_NAME] })
    for (const part of partitions) {
      if (part.rowCount === 0) continue
      if (where && typeof storage.readRowsWhere === 'function') {
        try {
          await collectUsageKeys(storage.readRowsWhere(part.path, columns, where), wanted, seen)
        } catch {
          await collectUsageKeys(storage.readRows(part.path, columns), wanted, seen)
        }
      } else {
        await collectUsageKeys(storage.readRows(part.path, columns), wanted, seen)
      }
      if (seen.size === wanted.size) break
    }
  }
  let suppressed = 0
  const out = rows.map(row => {
    const attrs = claudeUsage(row)
    if (!attrs) return row
    const keys = claudeResponseKeys(row)
    const counted = keys.some(key => seen.has(key))
    for (const key of keys) seen.add(key)
    if (!counted) return row
    suppressed++
    const { usage: _usage, ...rest } = attrs
    return { ...row, attributes: rest }
  })
  if (suppressed > 0) {
    getLogger('plugin.ai-gateway').info('ai_gateway.usage_carrier_retained', {
      [Attr.COMPONENT]: 'ai-gateway', [Attr.OPERATION]: 'settle_usage',
      status: 'ok', suppressed_count: suppressed,
    })
  }
  return out
}

/**
 * @param {AsyncIterable<Record<string, unknown>>} stored
 * @param {ReadonlySet<string>} wanted
 * @param {Set<string>} seen
 */
async function collectUsageKeys(stored, wanted, seen) {
  for await (const row of stored) {
    if (!claudeUsage(row)) continue
    for (const key of claudeResponseKeys(row)) {
      if (wanted.has(key)) seen.add(key)
    }
    if (seen.size === wanted.size) return
  }
}

/** @param {Record<string, unknown>} row @returns {Record<string, unknown> | undefined} */
function claudeUsage(row) {
  if (row.provider !== 'anthropic' || row.role !== 'assistant' ||
      (row.client_name !== 'claude' && row.client_name !== 'claude-desktop')) return undefined
  const attrs = typeof row.attributes === 'string' ? safeParseJson(row.attributes) : row.attributes
  return isPlainObject(attrs) && isPlainObject(attrs.usage) ? attrs : undefined
}

/** @param {Record<string, unknown>} row @returns {string[]} */
function claudeResponseKeys(row) {
  const session = stringValue(row.session_id)
  if (!session) return []
  const frame = typeof row.raw_frame === 'string' ? safeParseJson(row.raw_frame) : row.raw_frame
  const apiId = isPlainObject(frame) ? stringValue(frame.message_id) : undefined
  const requestId = stringValue(row.request_id)
  const keys = []
  if (apiId) keys.push(`${session}\0message\0${apiId}`)
  if (requestId) keys.push(`${session}\0request\0${requestId}`)
  return keys
}

/**
 * Choose which rows of a flush batch reach the settlement enricher. Three
 * shapes qualify:
 *
 *  - a `gateway_fallback` row: the identity-upgrade case (LLP 0027).
 *  - a null-cwd row: the #258 session-start race, selected even when the row
 *    is NOT a gateway fallback (its transcript identity landed but the
 *    session-context record raced).
 *    @ref LLP 0085 [implements]: that second look is what the late `.hypignore`
 *    resolve, and its drop, run on.
 *  - a row whose `previous_message_id` names a fallback row of this same
 *    batch. Nothing about such a row asks to be settled; it is selected so the
 *    relink can reach it when the pass renames its predecessor, and the relink
 *    only ever sees rows the enricher was called with.
 *    @ref LLP 0441#select-the-successors [implements]: the renameable ids are
 *    the pre-settlement `message_id`s of the batch's fallback rows, so the
 *    successors LLP 0440's repair can move are knowable before the pass runs.
 *  - a row its client's enricher asks for (`wants`). The gateway's own three
 *    shapes all describe a row with something provisional about it; a row can
 *    also be final in identity and still owe its native log a field only that
 *    log records. Which rows those are is the client's knowledge, so the
 *    enricher answers per row, from the row alone, and the answer is never
 *    stored. Such a row does not set `hasFallback`: nothing about it can twin
 *    a committed row, so the committed-part_id scan stays off for a batch
 *    that holds only these.
 *    @ref LLP 0560#wants [implements]: the plugin names the rows; the gateway
 *    stays ignorant of what the plugin will do with them.
 *
 * One pass over the batch decides all three and the result is reused as the
 * `select` predicate: `isFallbackRow` parses the `attributes` column, so the
 * batch is parsed once per flush rather than once per membership question. The
 * successor sweep is a second, parse-free pass, skipped when nothing in the
 * batch can be renamed.
 *
 * @param {Record<string, unknown>[]} rows
 * @param {Map<string, AiGatewaySettlementEnricher> | undefined} [enrichers] registered enrichers by `client_name`
 * @returns {{ selected: Set<Record<string, unknown>>, hasFallback: boolean } | undefined} `undefined` when there is nothing to settle
 */
function planSettleSelection(rows, enrichers) {
  /** @type {Set<Record<string, unknown>>} */
  const selected = new Set()
  /** @type {Set<string>} */
  const renameable = new Set()
  let hasFallback = false
  for (const row of rows) {
    const fallback = isFallbackRow(row)
    if (fallback) {
      hasFallback = true
      const id = stringValue(row.message_id)
      if (id !== undefined) renameable.add(id)
    }
    if (fallback || rowHasNullCwd(row) || enricherWants(row, enrichers)) selected.add(row)
  }
  if (selected.size === 0) return undefined
  if (renameable.size > 0) {
    for (const row of rows) {
      if (!selected.has(row) && linksInto(row, renameable)) selected.add(row)
    }
  }
  return { selected, hasFallback }
}

/**
 * Whether the enricher registered for the row's client asks to see it. One
 * map lookup and, when the client's enricher declares `wants`, one predicate
 * call; a client with no enricher, or an enricher without `wants`, costs the
 * lookup alone.
 *
 * @param {Record<string, unknown>} row
 * @param {Map<string, AiGatewaySettlementEnricher> | undefined} enrichers
 */
function enricherWants(row, enrichers) {
  if (!enrichers || enrichers.size === 0) return false
  const client = stringValue(row?.client_name)
  const enricher = client ? enrichers.get(client) : undefined
  return typeof enricher?.wants === 'function' && enricher.wants(row) === true
}

/**
 * True when any entry of `row.previous_message_id` names one of `ids`. Links
 * are 0- or 1-element (LLP 0026 #consequences), so this is one hash lookup in
 * practice.
 *
 * @param {Record<string, unknown>} row
 * @param {Set<string>} ids
 */
function linksInto(row, ids) {
  const previous = row?.previous_message_id
  if (!Array.isArray(previous)) return false
  for (const id of previous) {
    if (typeof id === 'string' && ids.has(id)) return true
  }
  return false
}

/**
 * True when a row carries no usable `cwd` - the session-start race shape the
 * settlement backstop re-resolves at flush (issue #258 / LLP 0085).
 *
 * @param {Record<string, unknown>} row
 */
function rowHasNullCwd(row) {
  const cwd = row?.cwd
  return cwd === undefined || cwd === null || cwd === ''
}

/**
 * Build the maintenance re-settle pass (LLP 0027 "Re-settle sweep"). This
 * is the flush-time settle WITHOUT the committed-`part_id` dedupe: in the
 * sweep the rows handed in are ALREADY committed, so a committed-scan
 * dedupe would match a non-upgraded fallback against its own committed
 * copy and wrongly drop it. The maintenance rewrite owns the de-twin
 * instead, it has both committed twins of the partition in hand and
 * collapses an upgraded fallback against the native twin within the
 * rewrite set. So this pass upgrades fallback rows to native identity and
 * returns them; it never drops a row.
 *
 * @param {GatewayState | undefined} state
 * @returns {(rows: Record<string, unknown>[], ctx: DatasetSettleContext) => Promise<Record<string, unknown>[]>}
 */
function createResettleBatch(state) {
  return async function resettleBatch(rows, ctx) {
    if (!Array.isArray(rows) || rows.length === 0) return rows
    if (!rows.some(isFallbackRow)) return rows
    // An upgraded row has just taken its transcript line's turn provenance,
    // which is what decides `is_user_input` (LLP 0642#claude).
    return withIsUserInput(await upgradeFallbackRows(rows, state, ctx))
  }
}

/**
 * Dispatch selected rows to the registered settlement enricher for their
 * `client_name` and return the batch with matched rows upgraded to native
 * identity (and, when `allowDrop` is set, with rows the enricher marks for
 * removal filtered out). Rows the enricher cannot settle, and unselected rows,
 * are returned unchanged. An enricher failure never drops a row.
 *
 * `select` chooses which rows reach the enricher (default: `gateway_fallback`
 * rows only, the identity-upgrade case). `allowDrop` governs whether a
 * `USAGE_POLICY_DROP` sentinel in the enricher's output removes the row: the
 * flush-time `settleBatch` sets it (LLP 0085); the maintenance `resettleBatch`
 * does NOT, so a compaction re-settle never purges an already-committed row.
 *
 * @param {Record<string, unknown>[]} rows
 * @param {GatewayState | undefined} state
 * @param {DatasetSettleContext} ctx
 * @param {{ select?: (row: Record<string, unknown>) => boolean, allowDrop?: boolean }} [opts]
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function upgradeFallbackRows(rows, state, ctx, opts = {}) {
  const select = opts.select ?? isFallbackRow
  const allowDrop = opts.allowDrop === true
  const enrichers = state?.enrichers
  if (!enrichers || enrichers.size === 0) return rows

  /** @type {Map<string, Record<string, unknown>[]>} */
  const byClient = new Map()
  for (const row of rows) {
    if (!select(row)) continue
    const client = stringValue(row.client_name)
    const enricher = client ? enrichers.get(client) : undefined
    if (!enricher) continue
    const list = byClient.get(client ?? '')
    if (list) list.push(row)
    else byClient.set(client ?? '', [row])
  }
  if (byClient.size === 0) return rows

  /** @type {Map<Record<string, unknown>, Record<string, unknown>>} */
  const upgrades = new Map()
  /** @type {Set<Record<string, unknown>>} */
  const drops = new Set()
  for (const [client, group] of byClient) {
    const enricher = enrichers.get(client)
    if (!enricher) continue
    try {
      const out = await enricher.settle(group, ctx)
      for (let i = 0; i < group.length && i < out.length; i++) {
        const result = out[i]
        // @ref LLP 0085 [implements]: the enricher marks a late-resolved
        // `ignore` row for removal with the USAGE_POLICY_DROP sentinel at its
        // position; the flush path honors it, the compaction re-settle ignores
        // it (allowDrop=false) so a committed row is never purged.
        if (isUsagePolicyDrop(result)) {
          if (allowDrop) drops.add(group[i])
          continue
        }
        if (result && result !== group[i]) upgrades.set(group[i], result)
      }
    } catch {
      // An enricher failure must never drop rows: leave the group as
      // provisional fallback; a later flush or sweep can retry.
      continue
    }
  }
  if (upgrades.size === 0 && drops.size === 0) return rows
  /** @type {Record<string, unknown>[]} */
  const next = []
  for (const row of rows) {
    if (drops.has(row)) continue
    next.push(upgrades.get(row) ?? row)
  }
  return next
}

/**
 * Drop rows whose `part_id` already exists in a committed partition or
 * earlier in this same batch. Mirrors the backfill materializer's
 * pre-write dedupe (committed scan + per-call fold-in), so an upgraded
 * fallback row collapses onto the canonical committed uuid row.
 *
 * Scans ONLY committed partitions (deliberately NOT the spool). The rows
 * passed here are the batch being flushed out of the spool, so seeding
 * the seen-set with spool `part_id`s would make every row match itself
 * and be dropped (see scanSpooledPartIds's hazard note). That spool scan
 * belongs to backfill alone.
 *
 * The committed scan is restricted to the `part_id`s present in THIS
 * batch: the flush only needs membership answers for the rows in hand,
 * and the unrestricted variant materialized every part_id ever written
 * (millions of entries, hundreds of MB) on every fallback-carrying
 * flush tick, a main driver of daemon GC thrash (LLP 0204#fix).
 *
 * `select` narrows the dedupe to the rows it accepts: only their keys and
 * sessions are scanned, the other rows pass through untouched, and a selected
 * row also drops when an unselected row in the batch holds its key, wherever
 * that row sits, so the unselected copy is the one kept.
 *
 * @param {Record<string, unknown>[]} rows
 * @param {DatasetSettleContext} ctx
 * @param {(row: Record<string, unknown>) => boolean} [select]
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function dedupeByPartId(rows, ctx, select) {
  const storage = ctx?.storage
  if (rows.length === 0 || !canScanExistingRows(storage)) return rows
  const targets = select ? rows.filter(select) : rows
  /** @type {Set<string>} */
  const batchKeys = new Set()
  for (const row of targets) {
    const key = partIdKey(row)
    if (key !== undefined) batchKeys.add(key)
  }
  const seen = await scanExistingPartIds(storage, batchKeys, batchSessionIds(targets))
  if (select) {
    for (const row of rows) {
      if (select(row)) continue
      const key = partIdKey(row)
      if (key !== undefined && batchKeys.has(key)) seen.add(key)
    }
  }
  /** @type {Record<string, unknown>[]} */
  const fresh = []
  for (const row of rows) {
    if (select && !select(row)) { fresh.push(row); continue }
    const key = partIdKey(row)
    if (key === undefined) { fresh.push(row); continue }
    if (seen.has(key)) continue
    seen.add(key)
    fresh.push(row)
  }
  return fresh
}

/**
 * Pre-write `part_id` dedupe for a LIVE producer that is not the proxy
 * recorder: the OTEL telemetry listener of `@hypaware/claude`. Same
 * membership question the backfill materializer asks, with the same two
 * seeds (committed partitions plus the spool), but restricted to the
 * keys of the batch in hand so a per-exchange call stays O(batch).
 *
 * Folding the spool in is safe here and required: the rows being tested
 * have NOT been spooled yet, so a spool hit means another producer
 * (the proxy, or a backfill run) already wrote this part. That is the
 * whole overlap story of the migration window. The hazard note on
 * `scanSpooledPartIds` applies to the FLUSH path only, which passes
 * rows that are themselves the spool.
 *
 * Best-effort with respect to storage, like every other dedupe here: a
 * stub without the read surface lets every row through.
 *
 * @ref LLP 0252#projection-unchanged [implements]: a third producer writes the
 *   same dataset and its overlap with the proxy and backfill producers collapses
 *   on `part_id` before the write, not after
 * @param {Record<string, unknown>[]} rows
 * @param {QueryStorageService | undefined} storage
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function dedupeStoredPartIds(rows, storage) {
  if (rows.length === 0 || !canScanExistingRows(storage)) return rows
  /** @type {Set<string>} */
  const batchKeys = new Set()
  for (const row of rows) {
    const key = partIdKey(row)
    if (key !== undefined) batchKeys.add(key)
  }
  const seen = await scanExistingPartIds(storage, batchKeys, batchSessionIds(rows))
  await scanSpooledPartIds(storage, seen, batchKeys)
  /** @type {Record<string, unknown>[]} */
  const fresh = []
  for (const row of rows) {
    const key = partIdKey(row)
    if (key === undefined) { fresh.push(row); continue }
    if (seen.has(key)) continue
    seen.add(key)
    fresh.push(row)
  }
  return fresh
}

/**
 * Return every session scope represented by a batch. If a malformed or legacy
 * row lacks its required session id, disable targeting and preserve the
 * original full scan.
 *
 * @param {Record<string, unknown>[]} rows
 * @returns {string[] | undefined}
 */
function batchSessionIds(rows) {
  const ids = new Set()
  for (const row of rows) {
    const sessionId = row.session_id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    ids.add(sessionId)
  }
  return [...ids]
}

/** @param {Record<string, unknown>} row */
function isFallbackRow(row) {
  const attrs = row?.attributes
  const parsed = typeof attrs === 'string' ? safeParseJson(attrs) : attrs
  if (!isPlainObject(parsed)) return false
  const gateway = parsed.gateway
  return isPlainObject(gateway) && gateway.identity_source === 'gateway_fallback'
}

/** @param {string} value */
function safeParseJson(value) {
  try { return JSON.parse(value) } catch { return undefined }
}

/**
 * Backfill materializer for `ai_gateway.projected_exchange`. Registered
 * via `ctx.backfillMaterializers.register(...)` at plugin activation.
 *
 * Backfill providers yield a whole conversation as a single
 * `AiGatewayProjectedExchange` payload; this converts it into canonical
 * `ai_gateway_messages` rows through `aiGatewayRowsFromProjectedExchange`
 * (the exact expansion the live gateway recorder uses) so backfilled
 * and live-captured rows are byte-identical for the same projection.
 * Row expansion is pure with respect to `item.value`: it allocates a
 * fresh conversation state per call, except explicitly indexed Codex batches
 * in one run which share their current file's chain and tool lookup, and items
 * in one run that share one provenance object, the parts of a long session. Reruns
 * restart at index zero and produce identical row identity (`part_id = <message_id>#<part_index>`).
 *
 * On top of that pure expansion the materializer applies a narrow
 * PRE-WRITE dedupe: before a batch is handed back to the runner for
 * `appendRows`, any row whose `part_id` already exists in the dataset is
 * skipped. This is the PRIMARY rerun guarantee: rerunning a backfill
 * re-materializes byte-identical rows, and without this guard each rerun
 * would re-append them and lean on cache-maintenance compaction to
 * collapse the duplicates later. Compaction's content-hash dedupe
 * (`_hyp_cache_row_id`) stays a backup layer, not the thing correctness
 * depends on. The dedupe is best-effort with respect to storage: when
 * `ctx.storage` does not expose the partition-read surface (a bare test
 * stub), every materialized row passes through unchanged.
 *
 * @returns {BackfillMaterializerContribution}
 */
export function aiGatewayBackfillMaterializer() {
  // The materializer instance is created once at plugin activation and reused
  // for every invocation. The dedupe state is isolated by the runner's opaque
  // run token and becomes collectible with that token.
  const dedupe = createBackfillDedupe()
  // @ref LLP 0583#bounded-projection [implements]: one active Codex file per run, released with its opaque token
  /** @type {WeakMap<object, { thread: string, state: ReturnType<typeof createAiGatewayConversationState> }>} */
  const codexRuns = new WeakMap()
  // The parts of one long session go on with one state within a run. They hand
  // on the SAME provenance object: equal values do not count, since Pi yields
  // separate items for one file and session.
  /** @type {WeakMap<object, { provenance: object, state: ReturnType<typeof createAiGatewayConversationState> }>} */
  const sessionParts = new WeakMap()
  return {
    kind: AI_GATEWAY_PROJECTED_EXCHANGE_KIND,
    dataset: DATASET_NAME,
    plugin: PLUGIN_NAME,
    /**
     * @param {BackfillItem} item
     * @param {BackfillMaterializeContext} [ctx]
     * @returns {Promise<Record<string, unknown>[]>}
     */
    async materialize(item, ctx) {
      const projection = asProjectedExchange(item.value)
      if (!projection) return []
      let state
      if (ctx?.runToken && projection.client_name === 'codex') {
        const thread = JSON.stringify([projection.session_id, projection.conversation_id])
        const previous = codexRuns.get(ctx.runToken)
        // Explicit zero starts a new file or replay. Unindexed exchanges keep
        // the pure expansion contract used by the other backfill providers.
        if (projection.messages[0]?.message_index !== undefined) {
          state = previous?.thread === thread && projection.messages[0].message_index > 0
            ? previous.state : createAiGatewayConversationState()
          codexRuns.set(ctx.runToken, { thread, state })
        }
      } else if (ctx?.runToken && item.provenance && !item.reconcile) {
        const previous = sessionParts.get(ctx.runToken)
        state = previous?.provenance === item.provenance ? previous.state : createAiGatewayConversationState()
        sessionParts.set(ctx.runToken, { provenance: item.provenance, state })
      }
      const rows = aiGatewayRowsFromProjectedExchange(projection, {
        // The mutable Droid usage row must be byte-identical in both lanes.
        gatewayAttributes: item.reconcile && projection.client_name === 'droid'
          ? undefined : backfillGatewayAttributes(item),
        state,
      })
      // @ref LLP 0449#reconciliation [implements]: a mutable snapshot must reach
      // storage whole, including old identities whose payload or position changed.
      return item.reconcile ? withIsUserInput(withUsageColumns(rows)) : dedupe.skipExisting(rows, ctx, item)
    },
  }
}

const MAX_INCOMING_KEYS = 200_000
const MAX_INCOMING_BYTES = 16 * 1024 * 1024

/**
 * Only the item currently yielded to the runner can use its pass's answers.
 * @type {WeakMap<BackfillItem, (storage: QueryStorageService) => ReadonlyMap<string, boolean> | undefined>}
 * @ref LLP 0651#incoming [implements]: a preview never replaces the authoritative item or its write path
 */
const checkedParts = new WeakMap()

/**
 * Read ahead on a separate, side-effect-free iterator. The real iterator
 * still owns progress, privacy checks, write failures and fingerprints.
 * @param {BackfillRunContext} ctx
 * @param {AsyncIterable<BackfillItem | BackfillEvent>} source
 * @param {() => AsyncIterable<BackfillItem | BackfillEvent>} preview
 */
export async function* withIncomingPartChecks(ctx, source, preview) {
  const { storage } = ctx
  if (ctx.dryRun || !canScanExistingRows(storage) || typeof storage.readRowsWhere !== 'function') {
    yield* source
    return
  }
  const passes = incomingPartPasses(ctx, preview)
  let remaining = 0
  let pass
  try {
    for await (const item of source) {
      if (item.type === 'event') {
        yield item
        continue
      }
      if (!remaining) {
        try {
          const next = await passes.next()
          pass = next.value
          remaining = pass?.batches ?? Infinity
        } catch {
          // A failed preview must never skip a row or prevent healthy files
          // from importing. The authoritative reader reports file errors.
          ctx.log.warn('backfill.preview_failed', { status: 'fallback', component: 'backfill' })
          pass = undefined
          remaining = Infinity
        }
      }
      remaining--
      const id = stringValue(item.value.session_id)
      const checked = id && pass?.groups.get(id)
      const current = pass?.current
      if (checked && current) checkedParts.set(item, target => target === storage && current() ? checked : undefined)
      try { yield item } finally { checkedParts.delete(item) }
    }
  } finally {
    await passes.return()
  }
}

/**
 * Count keys and UTF-8 bytes independently. A single batch outside the
 * budget still uses the ordinary bounded batch lookup.
 * @param {BackfillRunContext} ctx
 * @param {() => AsyncIterable<BackfillItem | BackfillEvent>} preview
 */
async function* incomingPartPasses(ctx, preview) {
  const { storage } = ctx
  const discover = () => discoverWatchedPartitions(storage, DATASET_NAME)
  let snapshot = await discover()
  if (!snapshot?.parts.some(p => p.rowCount !== 0)) return
  /** @type {Map<string, Map<string, boolean>>} */
  const groups = new Map()
  let count = 0
  let bytes = 0
  let batches = 0
  const check = async () => {
    if (snapshot && !snapshot.current()) snapshot = await discover()
    if (!snapshot || !groups.size) return { groups, batches, current: () => false }
    const { parts, current } = snapshot
    const sessions = [...groups.keys()]
    const columns = ['session_id', 'part_id', 'message_id', 'part_index']
    for (const part of parts) {
      if (part.rowCount === 0) continue
      const rows = sessions.length <= MAX_SCOPED_SESSION_IDS && storage.readRowsWhere
        ? storage.readRowsWhere(part.path, columns, { session_id: sessions })
        : storage.readRows(part.path, columns)
      for await (const row of rows) {
        if (ctx.signal?.aborted) throw new Error('Backfill cancelled')
        if (typeof row.session_id !== 'string') throw new Error('Stored row has no session id')
        const keys = groups.get(row.session_id)
        if (!keys) continue
        const key = partIdKey(row)
        if (key && keys.has(key)) keys.set(key, true)
      }
    }
    ctx.log.info('backfill.incoming_checked', {
      component: 'backfill', status: 'ok', batches, candidate_count: count, candidate_bytes: bytes,
    })
    return { groups, batches, current }
  }

  for await (const item of preview()) {
    if (item.type === 'event') continue
    const exchange = asProjectedExchange(item.value)
    if (!exchange) return
    // Part identity is independent of the previous-message chain. Project
    // one batch at a time without retaining a second conversation state.
    const keys = partIdKeys(aiGatewayRowsFromProjectedExchange(exchange))
    const id = exchange.session_id
    let size = Buffer.byteLength(id)
    for (const key of keys) size += Buffer.byteLength(key)
    if (batches && (count + keys.size > MAX_INCOMING_KEYS || bytes + size > MAX_INCOMING_BYTES)) {
      yield await check()
      groups.clear()
      count = 0
      bytes = 0
      batches = 0
      snapshot = await discover()
      if (!snapshot) return
    }
    if (size > MAX_INCOMING_BYTES || keys.size > MAX_INCOMING_KEYS) {
      yield { groups, batches: 1, current: () => false }
      continue
    }
    if (keys.size) {
      const group = groups.get(id) ?? new Map()
      groups.set(id, group)
      for (const key of keys) group.set(key, false)
    }
    batches++
    count += keys.size
    bytes += size
  }
  if (batches && !ctx.signal?.aborted) yield await check()
}

/**
 * Build the per-run pre-write dedupe used by the backfill materializer.
 *
 * Items probe committed partitions for candidate keys that were not
 * checked together. Emitted keys are also folded into an in-run set so a
 * re-yielded item is skipped before it reaches the writer. That set and the
 * spool snapshot below are both keyed by the runner's opaque token in a
 * WeakMap, not by a process-wide current run id, so concurrent callers cannot
 * replace each other and completed runs are not retained.
 *
 * The rows still pending in the spool (captured live but not yet flushed,
 * issue #107) are folded in too. Without them, backfill re-materializes its
 * own copy of an unflushed live row and the spool later flushes its copy,
 * leaving two rows with the same `part_id`. That scan is taken ONCE per run:
 * `readSpooledRows` streams the whole spool and cannot stop early the way the
 * committed scan can, and the spool grows with the run's own appends until
 * the closing flush, so probing it per item costs O(items x spool) reads. The
 * snapshot is bounded by the spool at run start and dies with the run token.
 * The spool scan is BACKFILL-ONLY (see scanSpooledPartIds); the flush-time
 * settle path must never fold spool rows into its seen-set.
 *
 * @returns {{ skipExisting(rows: Record<string, unknown>[], ctx: BackfillMaterializeContext | undefined, item: BackfillItem): Promise<Record<string, unknown>[]> }}
 */
function createBackfillDedupe() {
  /** @type {WeakMap<object, { seen: Set<string>, spooled: Set<string> | undefined }>} */
  const stateByRun = new WeakMap()
  // Compatibility for direct/older callers that do not supply a token. Keep
  // only the current diagnostic run so this path cannot retain historical
  // candidate sets. Production runners always take the WeakMap path.
  /** @type {{ runId: string, state: { seen: Set<string>, spooled: Set<string> | undefined } } | undefined} */
  let legacyMemo

  return {
    async skipExisting(rows, ctx, item) {
      const storage = ctx?.storage
      // Feature-detect the committed-partition read surface. A bare
      // storage stub (unit tests that only assert row shape) has neither
      // method, so dedupe is skipped and every row passes through.
      if (rows.length === 0 || !canScanExistingRows(storage)) return rows

      const resolved = runDedupeState(ctx, stateByRun, legacyMemo)
      legacyMemo = resolved.legacyMemo
      const state = resolved.state
      // Once per run, never once per item: see this function's doc comment.
      // Items of one run are materialized in sequence, so the first item pays
      // for the snapshot and the rest reuse it.
      if (!state.spooled) {
        const snapshot = new Set()
        await scanSpooledPartIds(storage, snapshot)
        state.spooled = snapshot
      }
      const spooled = state.spooled
      const seen = state.seen
      // Rollouts may change between passes. Check any new keys normally.
      const checked = checkedParts.get(item)?.(storage)
      const unplanned = partIdKeys(rows, checked)
      const stored = unplanned.size ? await scanExistingPartIds(storage, unplanned, batchSessionIds(rows)) : undefined

      /** @type {Record<string, unknown>[]} */
      const fresh = []
      for (const row of rows) {
        const key = partIdKey(row)
        if (key === undefined) {
          // No usable identity to dedupe on: never drop the row.
          fresh.push(row)
          continue
        }
        if (checked?.get(key) || stored?.has(key) || spooled.has(key) || seen.has(key)) continue
        seen.add(key)
        fresh.push(row)
      }
      return fresh
    },
  }
}

/**
 * @param {Record<string, unknown>[]} rows
 * @param {ReadonlyMap<string, boolean>} [checked]
 * @returns {Set<string>}
 */
function partIdKeys(rows, checked) {
  const keys = new Set()
  for (const row of rows) {
    const key = partIdKey(row)
    if (key !== undefined && !checked?.has(key)) keys.add(key)
  }
  return keys
}

/**
 * The state one run accumulates: the ids it has already emitted, and its
 * once-per-run spool snapshot (undefined until the first item takes it).
 *
 * @param {BackfillMaterializeContext | undefined} ctx
 * @param {WeakMap<object, { seen: Set<string>, spooled: Set<string> | undefined }>} stateByRun
 * @param {{ runId: string, state: { seen: Set<string>, spooled: Set<string> | undefined } } | undefined} legacyMemo
 * @returns {{ state: { seen: Set<string>, spooled: Set<string> | undefined }, legacyMemo: { runId: string, state: { seen: Set<string>, spooled: Set<string> | undefined } } | undefined }}
 */
function runDedupeState(ctx, stateByRun, legacyMemo) {
  if (ctx?.runToken) {
    let state = stateByRun.get(ctx.runToken)
    if (!state) {
      state = { seen: new Set(), spooled: undefined }
      stateByRun.set(ctx.runToken, state)
    }
    return { state, legacyMemo }
  }
  const runId = ctx?.devRunId ?? 'legacy'
  if (!legacyMemo || legacyMemo.runId !== runId) {
    legacyMemo = { runId, state: { seen: new Set(), spooled: undefined } }
  }
  return { state: legacyMemo.state, legacyMemo }
}

/**
 * @param {QueryStorageService | undefined} storage
 * @returns {storage is QueryStorageService}
 */
function canScanExistingRows(storage) {
  return !!storage &&
    typeof storage.discoverCachePartitions === 'function' &&
    typeof storage.readRows === 'function'
}

/**
 * Widest session list the scoped committed read is allowed to carry. Past it
 * the scan reverts to the unrestricted full read.
 *
 * A scoped read is not an index probe. Iceberg prunes a file or row group on
 * an `IN` list only when EVERY listed value falls outside the chunk
 * `session_id` bounds, so each value added is another chance to keep the
 * chunk and pruning decays toward nothing as the list widens. Every row that
 * survives is then matched by hyparquet walking the whole value list. So the
 * scoped read costs O(rows scanned x sessions) where the full read costs
 * O(rows scanned), and past a crossover it is slower than the scan it exists
 * to avoid, by an unbounded factor rather than a bounded one. Measured against
 * a 200k-row committed partition: 0.93x the full read at 200 sessions, 1.9x
 * at 500, 5.4x at 1,000, 13.8x at 4,000, crossing over near 220.
 *
 * The cap sits under that measured crossover, but the number it caps is the
 * linear term, not the crossover: the shape is O(sessions) on every layout,
 * while where it crosses 1x moves with file count, row width, and how tight
 * the per-file `session_id` bounds are. So the guarantee the cap buys is
 * bounded cost, not a specific multiple. On a layout whose crossover sits
 * below the cap, a batch at the cap costs a small multiple of the full read
 * instead of slightly less than it, and above the cap it IS the full read.
 * Read the numbers as calibration, not as a portable constant.
 *
 * Choosing the full read is always safe: it answers the same membership
 * question over a superset of the rows, so its seen-set is a superset of the
 * scoped one and it can only find MORE committed twins, never fewer. It
 * cannot miss a duplicate the scoped read would have caught, and it is the
 * shape this scan already takes for a batch with no usable session ids.
 *
 * @ref LLP 0311#context [constrained-by]: bounds on the leading `session_id`
 * sort key prune a session lookup, which is a claim about ONE narrow lookup;
 * a batch-wide list of them is not one.
 */
const MAX_SCOPED_SESSION_IDS = 200

/**
 * Scan committed `ai_gateway_messages` partitions and collect the set of
 * `part_id`s already present. Reads are projected to the three identity
 * columns so the scan stays cheap, and every failure mode (unreadable
 * partition, missing table) degrades to "not seen" rather than aborting
 * the caller (a dedupe miss only risks a duplicate that compaction will
 * later collapse, whereas throwing would drop real rows).
 *
 * `restrictTo` bounds the result: only keys in that set are collected,
 * and the scan stops early once all of them have been found. The
 * flush-time settle passes its batch keys here so a steady-state flush
 * holds O(batch) memory. Backfill now passes the same candidate restriction;
 * its in-run emitted-id set is separate and never needs the full committed
 * identity set (LLP 0359).
 *
 * `sessionIds` scopes hot-path reads to the batch's exact sessions. The cache
 * is sorted by `session_id`, so Iceberg can prune unrelated files while the
 * lookup still searches every date that may contain that session. A partition
 * that cannot answer the scoped read (a schema with no `session_id` column)
 * degrades to the full read rather than being skipped: skipping it would
 * report a committed row as fresh and write a duplicate. A list wider than
 * `MAX_SCOPED_SESSION_IDS` degrades the same way, for cost rather than
 * capability.
 *
 * @param {QueryStorageService} storage
 * @param {ReadonlySet<string>} [restrictTo]
 * @param {string[]} [sessionIds]
 * @returns {Promise<Set<string>>}
 */
async function scanExistingPartIds(storage, restrictTo, sessionIds) {
  /** @type {Set<string>} */
  const seen = new Set()
  if (restrictTo && restrictTo.size === 0) return seen
  /** @type {CachePartitionMeta[]} */
  let partitions = []
  try {
    partitions = await storage.discoverCachePartitions({ datasets: [DATASET_NAME] })
  } catch {
    return seen
  }
  const targeted = !!sessionIds && sessionIds.length <= MAX_SCOPED_SESSION_IDS &&
    typeof storage.readRowsWhere === 'function'
  for (const part of partitions ?? []) {
    const tablePath = part?.path
    if (!tablePath || (typeof part.rowCount === 'number' && part.rowCount === 0)) continue
    try {
      if (await collectPartIds(storage, tablePath, targeted ? sessionIds : undefined, seen, restrictTo)) {
        return seen
      }
    } catch {
      // A TARGETED read can fail where the unrestricted one succeeds: the
      // predicate names `session_id`, and a partition whose schema predates
      // that column (LLP 0030 bumped the label to `proxy_messages_v5`, but a
      // cache upgraded rather than recreated still carries the older table)
      // rejects it outright. Skipping the partition would answer "not
      // committed" for a row that IS committed, and the caller writes a
      // duplicate on that answer, so degrade to the full read before giving up
      // on the partition.
      if (targeted) {
        try {
          if (await collectPartIds(storage, tablePath, undefined, seen, restrictTo)) return seen
        } catch {
          // Genuinely unreadable; other partitions still contribute.
        }
      }
      continue
    }
  }
  return seen
}

/**
 * Fold one partition's `part_id`s into `seen`, honouring `restrictTo`.
 * Returns true once every restricted key has been found, so the caller can
 * stop opening partitions. Re-running it over a partition is harmless (`seen`
 * is a set), which is what lets the caller retry a failed targeted read as an
 * unrestricted one.
 *
 * @param {QueryStorageService} storage
 * @param {string} tablePath
 * @param {string[] | undefined} sessionIds
 * @param {Set<string>} seen
 * @param {ReadonlySet<string>} [restrictTo]
 * @returns {Promise<boolean>}
 */
async function collectPartIds(storage, tablePath, sessionIds, seen, restrictTo) {
  // @ref LLP 0311#context [implements]: session_id leads the table sort,
  // so a session-scoped read prunes cold files while searching every date
  const rows = sessionIds && typeof storage.readRowsWhere === 'function'
    ? storage.readRowsWhere(
        tablePath,
        ['part_id', 'message_id', 'part_index'],
        { session_id: sessionIds },
      )
    : storage.readRows(tablePath, ['part_id', 'message_id', 'part_index'])
  for await (const row of rows) {
    const key = partIdKey(row)
    if (key === undefined) continue
    if (restrictTo) {
      if (!restrictTo.has(key)) continue
      seen.add(key)
      if (seen.size >= restrictTo.size) return true
    } else {
      seen.add(key)
    }
  }
  return false
}

/**
 * Fold the `part_id`s of rows still pending in the spool into `seen`.
 * These are rows captured live but not yet flushed to a committed
 * partition, so `scanExistingPartIds` cannot see them. Folding them in
 * lets `hyp backfill` skip re-materializing a row whose live copy is
 * about to flush (the fix for issue #107).
 *
 * CRITICAL HAZARD: BACKFILL ONLY. This must never be wired into the
 * flush-time settle path (`createSettleBatch` -> `dedupeByPartId`). At
 * flush, the rows being settled ARE the spool rows; if the settle
 * seen-set contained spool `part_id`s, every row would match itself and
 * be dropped (the flush would delete the data it is committing). So the
 * spool scan stays opt-in and is invoked only from `createBackfillDedupe`.
 *
 * Best-effort like the committed scan: a storage stub without the spool
 * read surface, or any read error, leaves `seen` untouched (a dedupe
 * miss only risks a duplicate compaction can later collapse, whereas
 * throwing would abort the backfill).
 *
 * @ref LLP 0027#open-questions [implements]: resolves the documented
 *   "backfill-vs-spool same-id duplicates" residue by scanning spooled
 *   rows in the materializer (not the settle path).
 *
 * `restrictTo`, when supplied, keeps only the keys of the batch in hand
 * (the live-producer caller, `dedupeStoredPartIds`). Backfill omits it and
 * takes one unrestricted snapshot per run instead: this scan streams the
 * whole spool whatever `restrictTo` says, so restricting it would buy a
 * smaller Set at the price of re-reading the spool once per item.
 *
 * @param {QueryStorageService} storage
 * @param {Set<string>} seen
 * @param {ReadonlySet<string>} [restrictTo]
 * @returns {Promise<void>}
 */
async function scanSpooledPartIds(storage, seen, restrictTo) {
  if (!canScanSpooledRows(storage)) return
  if (restrictTo && restrictTo.size === 0) return
  try {
    for await (const row of storage.readSpooledRows(DATASET_NAME, ['part_id', 'message_id', 'part_index'])) {
      const key = partIdKey(row)
      if (key === undefined) continue
      if (restrictTo && !restrictTo.has(key)) continue
      seen.add(key)
    }
  } catch {
    // Spool unreadable mid-scan: keep whatever we folded in already.
  }
}

/**
 * @param {QueryStorageService | undefined} storage
 * @returns {storage is ExtendedQueryStorageService}
 */
function canScanSpooledRows(storage) {
  return !!storage && typeof (/** @type {any} */ (storage).readSpooledRows) === 'function'
}

/**
 * Resolve a row's dedupe key. Prefers the deterministic `part_id` the
 * row expansion stamps (`<message_id>#<part_index>`); for transitional
 * fixtures that predate `part_id` it falls back to recomposing that same
 * key from `message_id` + `part_index`, so a backfilled row and a row
 * read back from storage compare equal regardless of which path filled
 * `part_id`. Returns `undefined` when neither identity is available.
 *
 * @param {Record<string, unknown>} row
 * @returns {string | undefined}
 */
function partIdKey(row) {
  const partId = row.part_id
  if (typeof partId === 'string' && partId.length > 0) return partId
  const messageId = row.message_id
  const partIndex = row.part_index
  if (
    typeof messageId === 'string' &&
    messageId.length > 0 &&
    (typeof partIndex === 'number' || typeof partIndex === 'bigint')
  ) {
    return `${messageId}#${partIndex}`
  }
  return undefined
}

/**
 * Narrow a `BackfillItem.value` to an `AiGatewayProjectedExchange`. The
 * runner already validated the envelope shape; this guards the
 * payload's minimal contract (`provider`, `session_id`, and a
 * `messages` array) so a malformed provider record yields zero rows
 * instead of throwing mid-run. `session_id` is the non-null partition
 * key; `conversation_id` is nullable (null for Claude). @ref LLP 0030
 *
 * @param {unknown} value
 * @returns {AiGatewayProjectedExchange | undefined}
 */
function asProjectedExchange(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = /** @type {Record<string, unknown>} */ (value)
  if (typeof v.provider !== 'string' || v.provider.length === 0) return undefined
  if (typeof v.session_id !== 'string' || v.session_id.length === 0) return undefined
  if (!Array.isArray(v.messages)) return undefined
  return /** @type {AiGatewayProjectedExchange} */ (value)
}

/**
 * Build the `gateway`-namespaced attributes stamped onto every
 * backfilled row. Marks the row's origin (`source: 'backfill'`) and
 * carries hashed/opaque provenance hints so imports stay attributable
 * without recording raw local file paths in the canonical row.
 *
 * @param {BackfillItem} item
 * @returns {Record<string, unknown>}
 */
function backfillGatewayAttributes(item) {
  /** @type {Record<string, unknown>} */
  const gateway = { source: 'backfill' }
  const provenance = item.provenance
  if (provenance?.source_path) gateway.source_path_hash = shortHash(provenance.source_path)
  if (provenance?.native_id) gateway.native_id = provenance.native_id
  return { gateway }
}

/** @param {string} input */
function shortHash(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}
