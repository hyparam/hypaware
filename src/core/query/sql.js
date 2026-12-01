// @ts-check

import v8 from 'node:v8'
import vm from 'node:vm'

import { executeSql as squirrelExecuteSql, extractTables, parseSql, streamRowBatches } from 'squirreling'

import { Attr, getActiveSpan, getKernelInstruments, getLogger, markSpanStatus, withSpan, withSpanIterator } from '../observability/index.js'
import { QUERY_FLUSH_DEBOUNCE_MS, QUERY_FLUSH_FAILURE_COOLDOWN_MS } from '../cache/spool.js'
import { sanitizeLabel } from '../util/json_util.js'
import { normalizeScanColumn } from './scan-column.js'
import {
  callerSeesEverything,
  defaultQueryVisibilityResolver,
  resolveCallerClass,
  withLocalOnlyVisibility,
} from './visibility.js'

/**
 * @import { PluginLogger, ScannableDataSource } from '../../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../../src/core/cache/types.js'
 * @import { ExecuteSqlOptions, ExecuteSqlResult, LocalOnlyVisibilityReport, RefreshMode } from '../../../src/core/query/types.js'
 * @import { UsagePolicyResolver } from '../../../src/core/usage-policy/types.js'
 * @import { AsyncBatch, AsyncDataSource, ColumnResult, ColumnVector, PrepareScan, Statement } from 'squirreling'
 */

/**
 * Default per-query heap-growth budget. Sized from the LLP 0057 Phase 0
 * measurement pass (2026-07-10, ~202k-row / 931MB ai_gateway_messages):
 * every well-formed query in the measured set peaks under ~500MB of
 * process heap growth, while the issue-#9 crasher class (unbounded wide
 * ORDER BY) grows past 4GB before dying. 1GiB refuses the crasher class
 * with roomy headroom for legitimate queries.
 */
const DEFAULT_MAX_HEAP_GROWTH_BYTES = 1024 * 1024 * 1024

/** How often the watchdog samples heap growth while a query runs. */
const HEAP_WATCH_INTERVAL_MS = 100

/**
 * The whole of a SHOW TABLES statement, in any case, with an optional
 * trailing semicolon. Matched against the trimmed query, so leading and
 * trailing whitespace is already gone.
 */
const SHOW_TABLES = /^show\s+tables\s*;?$/i

/**
 * Exported so a caller that routes freshness lines by meaning can tell this
 * one apart from the ordinary debounce staleness line. They arrive in the
 * same `freshnessMessages` array and read alike, but only this one means
 * rows are missing rather than merely a couple of minutes old.
 *
 * @ref LLP 0321#decision [implements]: the degrade emits one warning that newer waiting rows may be missing
 */
export const AUTO_REFRESH_FAILURE_MESSAGE =
  'cache: refresh failed; using previously saved data; newer waiting rows may be missing'

/**
 * The line that says why, appended after the warning above by both branches
 * of a standing failure: the live one from the error in hand, the cooled one
 * from the stamped message the flush left behind. Exported as a prefix
 * because the suffix varies with the failure, and a caller routing notices by
 * meaning must classify it with the warning it explains rather than with the
 * droppable debounce line, or "rows may be missing" survives a surface that
 * dropped its why.
 *
 * @ref LLP 0330#query-quotes-the-reason [implements]: the staleness warning carries the stamped reason, not only that one exists
 */
export const REFRESH_FAILURE_REASON_PREFIX = 'cache: last refresh attempt failed: '

/**
 * Typed refusal for a query whose execution outgrew its heap budget.
 * Refusal, not truncation: a partial sort or partial aggregate would be a
 * silently wrong answer. Callers render it as actionable guidance and map
 * it to a 4xx (server) or non-zero exit (CLI).
 *
 * @ref LLP 0056 [implements]: over-budget queries refuse with a distinct typed error carrying the limit that was hit
 */
export class QueryExecutionBudgetError extends Error {
  /**
   * @param {number} limitBytes
   * @param {number} observedBytes
   * @param {{ site: string, rawBytes: number, baselineBytes: number, gcMode: 'confirmed' | 'unavailable' }} [diagnostics]
   * @param {boolean} [budgetFromOption] the refused budget came from an
   *   explicit `maxHeapBytes`, not from the environment or the default
   */
  constructor(limitBytes, observedBytes, diagnostics, budgetFromOption = false) {
    const limitMb = Math.round(limitBytes / 1048576)
    const observedMb = Math.round(observedBytes / 1048576)
    // resolveHeapBudgetBytes returns an explicit maxHeapBytes before it ever
    // reads the environment, so on a caller-budgeted path (graph reads and the
    // graph projection both pass one) advising HYP_QUERY_MAX_HEAP_MB sends the
    // reader to a knob that does nothing at any value. Name where the budget
    // came from instead, claiming nothing about how that caller chose it.
    // @ref LLP 0097 [constrained-by]: the env override applies to the default ceiling only, an explicit maxHeapBytes wins ahead of it
    const escape = budgetFromOption
      ? '(this query kind runs under a budget set by its caller, not the operator query-budget default)'
      : '(raise the budget with HYP_QUERY_MAX_HEAP_MB if this query truly needs more)'
    let message =
      `query exceeded its execution memory budget (${observedMb}MB used of ${limitMb}MB) - ` +
      'add a WHERE/date filter, a LIMIT, or aggregate instead of selecting raw rows ' +
      escape
    // The suffix is the refusal's own diagnosis, and it matters most when
    // the refusal happens on a machine the investigator cannot inspect (a
    // remote daemon surfacing this message through MCP): which check site
    // tripped, how much of the raw delta survived the confirming GC, and
    // whether a GC handle was available at all.
    if (diagnostics) {
      const rawMb = Math.round(diagnostics.rawBytes / 1048576)
      const baselineMb = Math.round(diagnostics.baselineBytes / 1048576)
      message += ` [site=${diagnostics.site} raw=${rawMb}MB gc=${diagnostics.gcMode} baseline=${baselineMb}MB]`
    }
    super(message)
    this.name = 'QueryExecutionBudgetError'
    this.code = 'query_budget_exceeded'
    this.limitBytes = limitBytes
    this.observedBytes = observedBytes
    this.diagnostics = diagnostics
  }
}

/**
 * Resolve the effective heap-growth budget: explicit option, then the
 * HYP_QUERY_MAX_HEAP_MB operator override, then the measured default.
 * 0 (or a non-positive override) disables the watchdog entirely.
 *
 * @param {number | undefined} optionBytes
 * @returns {number}
 */
export function resolveHeapBudgetBytes(optionBytes) {
  if (optionBytes !== undefined) return optionBytes
  // A set-but-blank var (`export HYP_QUERY_MAX_HEAP_MB=`, how many config
  // systems render an unset optional) must NOT silently disable the guard:
  // Number('') and Number('  ') are 0 (finite), which reads as "disabled".
  // Only a non-empty value counts as an override; anything else (unset or
  // blank) falls through to the measured default.
  const raw = process.env.HYP_QUERY_MAX_HEAP_MB?.trim()
  if (raw) {
    const env = Number(raw)
    if (Number.isFinite(env)) return env * 1024 * 1024
  }
  return DEFAULT_MAX_HEAP_GROWTH_BYTES
}

/** Rows between inline heap checks on a row scan. */
const BUDGET_CHECK_ROW_STRIDE = 4096

/**
 * How long a shared confirmation GC may stand in for a passing mid-run check,
 * process-wide. A retaining query that crosses inside it is confirmed at the
 * next check after it lapses, or sooner once the heap has grown a budget.
 */
const CONFIRM_GC_STAND_IN_MS = 1000

/**
 * The most recent forced confirmation GC, shared by every query guard in the
 * process. Three scalars, overwritten in place: no query registers here, so a
 * finished or aborted query leaves nothing behind.
 *
 * @ref LLP 0526#shared-confirmation [implements]: one recent forced GC stands in for every guard's passing confirmation
 */
const lastConfirmation = { epoch: 0, atMs: 0, settledHeap: 0 }

/** @type {(() => void) | null | undefined} */
let cachedForcedGc

/**
 * Resolve a synchronous full-GC handle without requiring the process to be
 * launched with --expose-gc: flip the flag at runtime just long enough to
 * read `gc` out of a fresh context, then flip it back. Resolved once and
 * cached; `null` means the runtime refused and the guard falls back to
 * refusing on raw growth.
 *
 * @returns {(() => void) | null}
 */
function resolveForcedGc() {
  if (cachedForcedGc !== undefined) return cachedForcedGc
  /** @type {(() => void) | null} */
  let resolved = null
  const globalGc = /** @type {(() => void) | undefined} */ (/** @type {any} */ (globalThis).gc)
  if (typeof globalGc === 'function') {
    resolved = globalGc
  } else {
    try {
      v8.setFlagsFromString('--expose-gc')
      const gc = vm.runInNewContext('gc')
      if (typeof gc === 'function') resolved = gc
    } catch {
      resolved = null
    } finally {
      // The reset has to run on the throwing path too. A build or host that
      // refuses to expose `gc` throws a ReferenceError out of
      // runInNewContext, and that is exactly the run that would otherwise
      // leave --expose-gc set process-wide for the rest of the daemon or CLI
      // invocation: the `catch` degrades the guard quietly, so nothing fails
      // loudly and the leak is invisible on the hosts where the handle does
      // resolve. A captured `gc` keeps working after the reset.
      //
      // Swallowed on its own, because a `finally` is outside the reach of
      // the sibling `catch`: on a runtime whose setFlagsFromString throws
      // (a hardened embedding, a `node:v8` shim), the reset would otherwise
      // escape resolveForcedGc and abort an otherwise valid query from
      // inside guard.check. Failing to resolve a GC handle must degrade to
      // gcMode=unavailable, never refuse the query outright.
      try {
        v8.setFlagsFromString('--no-expose-gc')
      } catch {}
    }
  }
  cachedForcedGc = resolved
  return resolved
}

/**
 * A source's logical column names. Squirreling widened `AsyncDataSource` so a
 * prepared-only source may carry `schema` instead of `columns`; the kernel
 * therefore derives the names the way the engine's own `dataSourceColumns`
 * does. That helper is internal to squirreling and not exported, so the rule
 * lives here once rather than at each of the three sites that need it.
 *
 * The precedence is the engine's, not the convenient one: when a source offers
 * both `prepareScan` and `schema`, squirreling plans from the schema and never
 * reads the `columns` such a source may also advertise. Preferring `columns`
 * here would evaluate the local-only gate below against a list the engine
 * ignores, so a content column present only in `schema` would slip the gate.
 * Reading the authoritative list can only widen the set of sources that get
 * wrapped, which is the fail-closed direction.
 *
 * @ref LLP 0294#transparent-wrappers [implements]: a prepared-only source is addressed by schema, not by an advertised column list
 * @param {AsyncDataSource} source
 * @returns {string[]}
 */
function sourceColumnNames(source) {
  if (source.prepareScan && source.schema) return source.schema.fields.map((field) => field.name)
  return source.columns ?? []
}

/**
 * Decorate a data source so its scans enforce the query's heap budget
 * INLINE, from within the row loop itself. A timer-based watchdog alone is
 * not enough: a query whose reads resolve without real I/O (warm cache,
 * synchronous resolvers) can hold the event loop for its entire run, so a
 * setInterval callback never fires while a blocking operator's buffer
 * grows. The stride keeps the memoryUsage() sample cost far below one
 * sample per row. All sources of one query share `guard`, so growth is
 * judged per query, not per table.
 *
 * @param {AsyncDataSource} source
 * @param {{ check: (site: string) => void }} guard
 * @returns {AsyncDataSource}
 */
function withHeapBudget(source, guard) {
  if (!source.scan) {
    const schema = /** @type {NonNullable<AsyncDataSource['schema']>} */ (source.schema)
    const prepareScan = /** @type {NonNullable<AsyncDataSource['prepareScan']>} */ (source.prepareScan)
    /** @type {AsyncDataSource} */
    const bounded = {
      numRows: source.numRows,
      columns: sourceColumnNames(source),
      schema,
      prepareScan: budgetedPrepareScan((request) => prepareScan.call(source, request), guard),
    }
    forwardBudgetedScanColumn(bounded, source, guard)
    return bounded
  }
  const scan = source.scan
  /** @type {AsyncDataSource} */
  const bounded = {
    numRows: source.numRows,
    columns: sourceColumnNames(source),
    scan(options) {
      const inner = scan.call(source, options)
      return {
        appliedWhere: inner.appliedWhere,
        appliedLimitOffset: inner.appliedLimitOffset,
        async *rows() {
          let sinceCheck = 0
          for await (const row of inner.rows()) {
            if (++sinceCheck >= BUDGET_CHECK_ROW_STRIDE) {
              sinceCheck = 0
              guard.check('row_scan')
            }
            yield row
          }
        },
      }
    },
  }
  // Forward the schema even for a row-only source: squirreling reads its
  // column types to type literals before pushdown.
  if (source.schema) bounded.schema = source.schema
  if (source.schema && source.prepareScan) {
    const prepareScan = source.prepareScan
    bounded.prepareScan = budgetedPrepareScan((request) => prepareScan.call(source, request), guard)
  }
  forwardBudgetedScanColumn(bounded, source, guard)
  return bounded
}

/**
 * Forward a column stream with its negotiation flags intact and sample each
 * materialized chunk.
 *
 * @param {AsyncDataSource} bounded
 * @param {AsyncDataSource} source
 * @param {{ check: (site: string) => void }} guard
 * @returns {void}
 */
function forwardBudgetedScanColumn(bounded, source, guard) {
  if (typeof source.scanColumn !== 'function') return
  const scanColumn = /** @type {NonNullable<AsyncDataSource['scanColumn']>} */ (source.scanColumn)
  // @ref LLP 0098#wrapper-duties [implements]: the budget decoration must pass appliedWhere/appliedLimitOffset through untouched, or the engine re-slices a filtered stream
  bounded.scanColumn = (options) => {
    const inner = normalizeScanColumn(scanColumn.call(source, options), options)
    return {
      appliedWhere: inner.appliedWhere,
      appliedLimitOffset: inner.appliedLimitOffset,
      async *chunks() {
        for await (const chunk of inner.chunks()) {
          guard.check('column_chunk')
          yield chunk
        }
      },
    }
  }
}

/**
 * Preserve a prepared source through the heap-budget decoration. Direct
 * vectors are sampled after batch production; deferred vectors are sampled
 * immediately after their lazy read resolves.
 *
 * @param {PrepareScan} prepareScan
 * @param {{ check: (site: string) => void }} guard
 * @returns {PrepareScan}
 */
function budgetedPrepareScan(prepareScan, guard) {
  return function prepareWithBudget(request) {
    const inner = prepareScan(request)
    return {
      schema: inner.schema,
      residual: inner.residual,
      properties: inner.properties,
      async *batches(options = {}) {
        for await (const batch of inner.batches(options)) {
          guard.check('native_batch')
          yield budgetedBatch(batch, guard)
        }
      },
    }
  }
}

/**
 * Sample the budget after a deferred column materializes, WITHOUT converting a
 * synchronous read into a promise. `ReadColumn` returns `ColumnVector |
 * Promise<ColumnVector>`, and squirreling keeps whole expression and projection
 * batches off the promise machinery when every column result resolves inline
 * (`resolveColumnResults`). An `async read` would hand it a thenable every
 * time and reintroduce exactly the per-batch microtask this path exists to
 * remove.
 *
 * @param {AsyncBatch} batch
 * @param {{ check: (site: string) => void }} guard
 * @returns {AsyncBatch}
 */
function budgetedBatch(batch, guard) {
  return {
    selection: batch.selection,
    columns: batch.columns.map((column) => {
      if (!('read' in column)) return column
      const read = column.read
      return {
        ...column,
        read(request) {
          const result = read.call(column, request)
          if (!isThenable(result)) {
            guard.check('native_batch')
            return result
          }
          return result.then((vector) => {
            guard.check('native_batch')
            return vector
          })
        },
      }
    }),
  }
}

/**
 * @param {ColumnResult} value
 * @returns {value is Promise<ColumnVector>}
 */
function isThenable(value) {
  return typeof (/** @type {{ then?: unknown }} */ (value))?.then === 'function'
}

/**
 * Run a read-only SELECT against the kernel's dataset registry. The
 * caller (the `hyp sql` command or a future server endpoint)
 * supplies the registry and storage; this function never reads from
 * disk directly; every byte of cache IO goes through the storage
 * service so spans and metrics are attributed correctly.
 *
 * Wraps the entire run in a `query.execute_sql` span and emits one
 * `query.scan_dataset` child per referenced dataset, matching the
 * Phase 4 smoke contract.
 *
 * @param {ExecuteSqlOptions} args
 * @returns {Promise<ExecuteSqlResult>}
 * @ref LLP 0015#query-is-intrinsic [implements]: core-owned read-only SQL over the registry; IO only via the storage service
 */
export async function executeQuerySql(args) {
  /** @type {ExecuteSqlResult | undefined} */
  let result
  for await (const batch of streamQuerySql(args)) {
    if (!result) result = { ...batch, rows: [] }
    for (const row of batch.rows) result.rows.push(row)
  }
  return /** @type {ExecuteSqlResult} */ (result)
}

/**
 * Stream resolved result batches. Each batch includes query metadata, and an
 * empty result still yields one batch. Consume with for-await, or explicitly
 * close a manually pulled iterator with return(). Cleanup and terminal resource
 * checks run on completion and early closure, before the query span ends.
 *
 * @param {ExecuteSqlOptions} args
 * @returns {AsyncGenerator<ExecuteSqlResult>}
 * @ref LLP 0597#lifecycle [implements]: the iterator owns query execution and cleanup
 */
export async function* streamQuerySql(args) {
  const { query, registry, storage } = args
  const refresh = args.refresh ?? 'auto'
  const scope = args.scope ?? { limit: 1_000_000 }
  const config = args.config ?? { version: 2 }
  const log = args.log

  // LLP 0105 visibility filter, resolved lazily: the resolver (and the
  // caller-class walk) is only constructed once a referenced dataset actually
  // carries per-row provenance or declared content columns, so queries over
  // plain derived tables pay nothing. Built once per call; the resolver's
  // own per-cwd memoization amortizes the per-row resolve.
  const includeLocalOnly = args.includeLocalOnly === true
  /** @type {{ resolver: UsagePolicyResolver, callerRank: number, callerClass: LocalOnlyVisibilityReport['callerClass'] } | undefined} */
  let visibility
  const getVisibility = () => {
    if (!visibility) {
      const resolver = args.usagePolicyResolver ?? defaultQueryVisibilityResolver(storage)
      visibility = { resolver, ...resolveCallerClass(resolver, args.callerCwd) }
    }
    return visibility
  }

  yield* withSpanIterator(
    'query.execute_sql',
    {
      [Attr.COMPONENT]: 'query',
      [Attr.OPERATION]: 'query.execute_sql',
      sql_truncated: query.slice(0, 256),
      refresh_mode: refresh,
      status: 'ok',
    },
    async function* (span) {
      const instruments = getKernelInstruments()
      const start = Date.now()
      try {
        const trimmed = query.trim()
        if (trimmed.length === 0) throw new Error('SQL query is required')

        // SHOW TABLES names no table, so there is nothing for the engine to
        // open. The registry is the list of what this caller can query, so it
        // answers directly, without discovering or opening any dataset. Only
        // the whole statement matches: anything longer goes to the parser,
        // which does not know SHOW and refuses it as before. The rows keep the
        // registry's own order, which is already by name: re-sorting here
        // would read each live plugin `name` inside a comparator, the read
        // `listDatasets()` avoids (issue #1524).
        if (SHOW_TABLES.test(trimmed)) {
          const listed = registry.listDatasets().map((dataset) => ({ name: dataset.name }))
          args.signal?.throwIfAborted()
          try {
            yield {
              columns: ['name'],
              rows: listed,
              datasets: [],
              freshnessMessages: [],
              localOnly: { callerClass: 'unknown', filtered: false, withheldRows: 0, suppressedRows: 0, unprovenancedRows: 0 },
            }
          } finally {
            args.signal?.throwIfAborted()
            span.setAttribute('row_count', listed.length)
            instruments.queryRunsTotal.add(1, { status: 'ok' })
            instruments.queryDurationMs.record(Date.now() - start, { status: 'ok' })
          }
          return
        }

        // squirreling only parses read-only SELECTs, so its own error message
        // already points at the real problem (syntax error, unknown function,
        // non-SELECT statement). Surface it rather than wrapping it, with an
        // excerpt so a character offset into a long one-line query is readable.
        /** @type {Statement} */
        let statement
        try {
          statement = parseSql({ query: trimmed })
        } catch (err) {
          if (err instanceof Error && 'positionStart' in err && typeof err.positionStart === 'number') {
            err.message += ` (near: ${sqlExcerpt(trimmed, err.positionStart)})`
          }
          throw err
        }

        const tableNames = uniqueStrings(extractTables(statement))
        span.setAttribute('table_count', tableNames.length)

        /** @type {Record<string, AsyncDataSource>} */
        const tables = {}
        /** @type {string[]} */
        const datasetsUsed = []
        /** @type {string[]} */
        const freshnessMessages = []
        // Carried to the run metric so a fleet-wide broken cache is visible on
        // the `status` dimension instead of counting as clean runs.
        // @ref LLP 0322#degrade-reaches-the-signals [implements]: a degraded run is not recorded as an ok run
        let refreshDegraded = false
        /** @type {LocalOnlyVisibilityReport} */
        const localOnly = { callerClass: 'unknown', filtered: false, withheldRows: 0, suppressedRows: 0, unprovenancedRows: 0 }

        for (const name of tableNames) {
          const dataset = registry.getDataset(name)
          if (!dataset) {
            const available = registry.listDatasets().map((dataset) => dataset.name)
            const suffix = available.length > 0
              ? `. Available datasets: ${available.join(', ')}`
              : ''
            throw new Error(`SQL query references unknown dataset: ${name}${suffix}`)
          }
          datasetsUsed.push(name)

          const partitions = await dataset.discoverPartitions({
            config,
            scope,
            cacheDir: storage.cacheRoot,
          })

          if (refresh === 'always' && typeof dataset.refreshPartition === 'function') {
            for (const partition of partitions) {
              args.signal?.throwIfAborted()
              await dataset.refreshPartition(partition, {
                cacheDir: storage.cacheRoot,
                force: true,
                log: log ?? noopLogger(),
                storage,
              })
            }
          }

          const settled = await settlePendingCacheForQuery({
            partitions,
            storage,
            refresh,
            messages: freshnessMessages,
            signal: args.signal,
          })
          if (settled.degraded) refreshDegraded = true

          const source = await withSpan(
            'query.scan_dataset',
            {
              [Attr.COMPONENT]: 'query',
              [Attr.OPERATION]: 'query.scan_dataset',
              [Attr.DATASET]: name,
              partition_count: partitions.length,
              status: 'ok',
            },
            async () => {
              return dataset.createDataSource(partitions, { scope, storage })
            },
            { component: 'query' }
          )

          // The LLP 0105 visibility filter: one wrapper at the one shared
          // read path every surface (hyp query, hyp graph, the MCP tools)
          // funnels through, never re-implemented per command (the LLP 0049
          // R4 rule the export seam already follows). Only datasets that
          // carry per-row `cwd` provenance or declared content columns are
          // wrapped, and a top-of-lattice caller skips the wrapper so the
          // scan fast paths stay lit for the common private-context case.
          // @ref LLP 0105 [implements]: caller-class visibility enforced at the shared query read path
          let table = source
          if (!includeLocalOnly) {
            const contentColumns = dataset.localOnlyContentColumns ?? []
            const sourceColumns = sourceColumnNames(source)
            const governable = sourceColumns.includes('cwd') ||
              contentColumns.some((c) => sourceColumns.includes(c))
            if (governable) {
              const vis = getVisibility()
              localOnly.callerClass = vis.callerClass
              if (!callerSeesEverything(vis.callerRank)) {
                if (!source.scan || !source.columns) {
                  throw new Error(`Dataset "${name}" must provide columns and scan() to enforce local-only visibility`)
                }
                localOnly.filtered = true
                table = withLocalOnlyVisibility(/** @type {ScannableDataSource} */ (source), {
                  resolver: vis.resolver,
                  callerRank: vis.callerRank,
                  contentColumns,
                  report: localOnly,
                })
              }
            }
          }
          tables[name] = table
        }

        // Execution is bounded by a heap-growth watchdog: the engine and
        // every data source already honor an abort signal on their hot
        // loops, so tripping the budget aborts the run mid-stream instead
        // of letting a blocking operator (unbounded ORDER BY / GROUP BY /
        // DISTINCT buffering) grow until the process is OOM-killed. The
        // sampled process-heap growth is a stand-in for the per-operator
        // buffered-byte accounting that belongs upstream in the engine.
        // @ref LLP 0054#signal-threading [implements]: the kernel constructs the signal and forwards it into squirrelExecuteSql, activating the operators' abort checks
        // @ref LLP 0097 [implements]: heap-growth watchdog enforces the execution budget from the kernel while buffered-byte accounting stays an engine follow-up
        const budgetBytes = resolveHeapBudgetBytes(args.maxHeapBytes)
        const controller = new AbortController()
        // Detach the linked-signal listener when the query settles: a
        // long-lived upstream signal (one shared across many queries) would
        // otherwise retain this controller closure per call.
        /** @type {(() => void) | undefined} */
        let removeUpstreamAbort
        if (args.signal) {
          const upstream = args.signal
          if (upstream.aborted) controller.abort(upstream.reason)
          else {
            const onUpstreamAbort = () => controller.abort(upstream.reason)
            upstream.addEventListener('abort', onUpstreamAbort, { once: true })
            removeUpstreamAbort = () => upstream.removeEventListener('abort', onUpstreamAbort)
          }
        }
        const baselineHeap = process.memoryUsage().heapUsed
        // Only a collection after this baseline measures this query's growth.
        const baselineEpoch = lastConfirmation.epoch
        /** @type {QueryExecutionBudgetError | undefined} */
        let budgetError
        /** @type {NodeJS.Timeout | undefined} */
        let watchdog
        const trip = (/** @type {{ settled: number, raw: number, gcMode: 'confirmed' | 'unavailable' }} */ crossing, /** @type {string} */ site) => {
          if (!budgetError) {
            budgetError = new QueryExecutionBudgetError(budgetBytes, crossing.settled, {
              site,
              rawBytes: crossing.raw,
              baselineBytes: baselineHeap,
              gcMode: crossing.gcMode,
            }, args.maxHeapBytes !== undefined)
            span.setAttribute('budget_trip_site', site)
            span.setAttribute('budget_raw_mb', Math.round(crossing.raw / 1048576))
            span.setAttribute('budget_settled_mb', Math.round(crossing.settled / 1048576))
            span.setAttribute('budget_gc', crossing.gcMode)
            controller.abort(budgetError)
          }
          if (watchdog) clearInterval(watchdog)
          return budgetError
        }
        // A raw heapUsed delta counts not-yet-collected garbage as growth,
        // and a streaming column scan allocates per-row garbage faster than
        // V8 collects it on a large-heap host (observed in production:
        // ~3.3GB of sampled "growth" on a 500k-row single-column scan whose
        // live memory fits in under 100MB). Refusing on the raw delta kills
        // exactly the streaming aggregates LLP 0055/0098 exist to keep
        // cheap, so a crossing is confirmed first: force one full GC and
        // re-measure, and only growth that survives collection (memory the
        // query actually retains) refuses. A garbage-heavy but well-bounded
        // query pays one forced GC per budget-width of garbage; a genuinely
        // retaining query pays one GC and then refuses.
        // @ref LLP 0097#confirm-with-gc [implements]: only growth that survives a full GC refuses; raw deltas count garbage
        // @ref LLP 0526#shared-confirmation [implements]: a recent shared collection can pass a check but never refuse one; terminal always forces
        const confirmGrowth = (/** @type {boolean} */ terminal) => {
          const heap = process.memoryUsage().heapUsed
          const raw = heap - baselineHeap
          if (raw <= budgetBytes) return undefined
          const forcedGc = resolveForcedGc()
          if (!forcedGc) return { settled: raw, raw, gcMode: /** @type {const} */ ('unavailable') }
          // A shared collection stands in for this one only to pass, and only
          // while it still describes this query: taken after this baseline,
          // under the interval old, with less than one budget of heap growth
          // since, and showing this query under budget. Anything else forces,
          // so every refusal rests on a collection this check made.
          const last = lastConfirmation
          if (!terminal && last.epoch !== baselineEpoch &&
            performance.now() - last.atMs < CONFIRM_GC_STAND_IN_MS &&
            heap - last.settledHeap < budgetBytes &&
            last.settledHeap - baselineHeap <= budgetBytes) return undefined
          forcedGc()
          const settledHeap = process.memoryUsage().heapUsed
          last.epoch++
          last.atMs = performance.now()
          last.settledHeap = settledHeap
          const settled = settledHeap - baselineHeap
          if (settled <= budgetBytes) return undefined
          return { settled, raw, gcMode: /** @type {const} */ ('confirmed') }
        }
        const guard = {
          /** @param {string} site */
          check(site) {
            if (budgetBytes <= 0) return
            if (budgetError) throw budgetError
            const crossing = confirmGrowth(site === 'terminal')
            if (crossing !== undefined) throw trip(crossing, site)
          },
        }
        if (budgetBytes > 0) {
          // Second enforcement layer for execution phases that pull no
          // further source rows (join amplification, output finalization)
          // but do yield to the event loop.
          watchdog = setInterval(() => {
            const crossing = confirmGrowth(false)
            if (crossing !== undefined) trip(crossing, 'watchdog')
          }, HEAP_WATCH_INTERVAL_MS)
          watchdog.unref()
          for (const name of Object.keys(tables)) {
            tables[name] = withHeapBudget(tables[name], guard)
          }
        }

        try {
          // The rewritten statement, not the original text: re-parsing here
          // would throw the literal typing above away.
          const results = squirrelExecuteSql({ tables, query: statement, signal: controller.signal })
          let rowCount = 0
          let failed = false
          try {
            for await (const rows of streamRowBatches(results)) {
              rowCount += rows.length
              yield { columns: results.columns ?? [], rows, datasets: datasetsUsed, freshnessMessages, localOnly }
            }
            if (rowCount === 0) {
              yield { columns: results.columns ?? [], rows: [], datasets: datasetsUsed, freshnessMessages, localOnly }
            }
          } catch (err) {
            failed = true
            throw err
          } finally {
            // Early return must run the same terminal checks as exhaustion.
            if (!failed) {
              controller.signal.throwIfAborted()
              // Terminal budget check: the inline guard only samples every
              // BUDGET_CHECK_ROW_STRIDE rows (and per column chunk), and the
              // interval watchdog cannot fire during a fully synchronous run, so
              // growth concentrated in a sub-stride tail or in finalization would
              // otherwise return a wrongly-successful result. One check after
              // materialization closes that window before we record success.
              guard.check('terminal')
              span.setAttribute('row_count', rowCount)
              span.setAttribute('caller_usage_class', localOnly.callerClass)
              span.setAttribute('local_only_withheld_rows', localOnly.withheldRows)
              span.setAttribute('local_only_suppressed_rows', localOnly.suppressedRows)
              span.setAttribute('local_only_unprovenanced_rows', localOnly.unprovenancedRows)
              // Counts only, never content or raw paths, matching the export
              // seam's `usage_policy.export_drop` discipline (LLP 0080 #telemetry).
              if (localOnly.withheldRows > 0 || localOnly.suppressedRows > 0) {
                getLogger('query').debug('usage_policy.query_withhold', {
                  [Attr.COMPONENT]: 'query',
                  caller_usage_class: localOnly.callerClass,
                  withheld_row_count: localOnly.withheldRows,
                  suppressed_row_count: localOnly.suppressedRows,
                  // @ref LLP 0616#notice [implements]: the split is counts only, never a path
                  unprovenanced_row_count: localOnly.unprovenancedRows,
                })
              }

              const runStatus = refreshDegraded ? 'degraded' : 'ok'
              instruments.queryRunsTotal.add(1, { status: runStatus })
              instruments.queryDurationMs.record(Date.now() - start, { status: runStatus })
            }
          }
        } catch (err) {
          // Any abort surfaced while the budget stands tripped maps to the
          // typed refusal, whichever layer's abort check fired first.
          if (budgetError) throw budgetError
          throw err
        } finally {
          if (watchdog) clearInterval(watchdog)
          if (removeUpstreamAbort) removeUpstreamAbort()
        }
      } catch (err) {
        const budgeted = err instanceof QueryExecutionBudgetError
        span.setAttribute('status', 'failed')
        if (budgeted) span.setAttribute('error_kind', 'budget_exceeded')
        instruments.queryRunsTotal.add(1, { status: 'failed', ...(budgeted ? { error_kind: 'budget_exceeded' } : {}) })
        instruments.queryDurationMs.record(Date.now() - start, { status: 'failed' })
        throw err
      }
    },
    { component: 'query' }
  )
}

/**
 * The query seam's freshness move: flush each referenced partition's
 * pending spool (debounced under `auto`, forced under `always`, skipped
 * under `never`) and report the staleness the debounce accepted.
 * Exported so the grep service applies the identical policy; two read
 * surfaces with different flush rules would answer differently about
 * the same seconds-old row.
 *
 * @param {{
 *   partitions: Array<{ tablePath?: string }>,
 *   storage: ExtendedQueryStorageService,
 *   refresh: RefreshMode,
 *   messages: string[],
 *   signal?: AbortSignal,
 * }} args once `signal` is aborted no further flush starts; one already
 *   under way settles
 * @returns {Promise<{ degraded: boolean }>} whether any stream served
 *   unrefreshed data because its flush failed or is cooling down
 */
export async function settlePendingCacheForQuery(args) {
  const now = Date.now()
  let degraded = false
  for (const partition of args.partitions) {
    if (!partition.tablePath) continue
    try {
      const info = await args.storage.pendingInfo(partition.tablePath)
      if (!info.pending) continue
      // Checked after the awaited read, so a caller aborted meanwhile starts no flush
      args.signal?.throwIfAborted()
      if (args.refresh === 'always') {
        // This gate never consults the stamp under `always`: freshness is the
        // caller's stated requirement, so it gets the attempt and the original
        // error. The gate only. The spool's coalescing rule reads the stamp for
        // forced callers too, and still returns them the newest rows, because a
        // coalesced pass that completes drains the active file in the same call.
        // @ref LLP 0322#coalesce-the-retry [constrained-by]: the stamp paces this gate, not the flush the gate calls
        await args.storage.flushTable(partition.tablePath, { force: true, reason: 'query_always' })
        continue
      }
      if (args.refresh === 'never') continue
      // A flush that failed inside the window is not retried. Nothing else in
      // this loop remembers a failure: `lastFlushAtMs` only advances on
      // success, so without the stamp the debounce below reads a null or
      // ancient timestamp and reopens on every query, retrying a doomed
      // append and stranding one more rotated spool file each time.
      // @ref LLP 0322#stamp-the-failure [implements]: a standing failure stamp holds the automatic gate closed
      const failedAtMs = info.flushFailedAtMs ?? null
      if (failedAtMs !== null && now - failedAtMs < QUERY_FLUSH_FAILURE_COOLDOWN_MS) {
        reportRefreshCoolingDown(args.messages, info.flushFailureMessage ?? null)
        degraded = true
        continue
      }
      if (info.lastFlushAtMs === null || now - info.lastFlushAtMs >= QUERY_FLUSH_DEBOUNCE_MS) {
        await args.storage.flushTable(partition.tablePath, { reason: 'query_auto' })
        continue
      }
      args.messages.push(
        `cache: last write to query cache was ${formatAgeMinutes(now - info.lastFlushAtMs)} ago`
      )
    } catch (err) {
      // An abort is the caller's, never an automatic refresh failure to degrade past
      args.signal?.throwIfAborted()
      if (args.refresh !== 'auto') throw err
      // A storage service that never had the spool methods is a wiring bug,
      // not the blocked spool-to-cache write the auto degrade is for. Told
      // apart here rather than up front because the callers that legitimately
      // pass a bare storage only ever reach this loop with no flushable
      // table, so an eager capability check would reject them too. Swallowed,
      // it would read as "cache: refresh failed" on every query forever while
      // newly captured rows silently never arrived.
      // @ref LLP 0321#decision [constrained-by]: the degrade covers a failed spool-to-cache move, not a storage service missing the move
      if (typeof args.storage.pendingInfo !== 'function' || typeof args.storage.flushTable !== 'function') throw err
      reportAutoRefreshFailure(err, args.messages)
      degraded = true
    }
  }
  return { degraded }
}

/**
 * An automatic freshness attempt is allowed to serve the last confirmed
 * cache when its spool flush fails. The explicit `always` mode never reaches
 * this helper: it preserves the original error because freshness was the
 * caller's requirement, not a best effort.
 *
 * @ref LLP 0321#decision [implements]: auto refresh degrades to confirmed data, while forced refresh remains strict
 * @param {unknown} err
 * @param {string[]} messages
 */
function reportAutoRefreshFailure(err, messages) {
  const errorMessage = err instanceof Error ? err.message : String(err)
  getLogger('query').warn('query.cache_refresh_failed', {
    [Attr.COMPONENT]: 'query',
    [Attr.OPERATION]: 'cache.refresh',
    [Attr.ERROR_KIND]: 'cache_refresh_failed',
    refresh_mode: 'auto',
    status: 'degraded',
    error_message: errorMessage.slice(0, 512),
  })
  const span = getActiveSpan()
  // `markSpanStatus` rather than a bare attribute write: `withSpan` reads its
  // status code from the attributes the span opened with, so setting the
  // attribute alone leaves a degraded query ending `OK` for anyone alerting
  // on span status.
  // @ref LLP 0322#degrade-reaches-the-signals [implements]: the degrade reaches the span status code, not only the attribute
  markSpanStatus(span, 'degraded')
  span?.setAttribute('cache_refresh_failed', true)
  span?.addEvent('query.cache_refresh_failed', {
    [Attr.ERROR_KIND]: 'cache_refresh_failed',
    refresh_mode: 'auto',
  })
  if (!messages.includes(AUTO_REFRESH_FAILURE_MESSAGE)) {
    messages.push(AUTO_REFRESH_FAILURE_MESSAGE)
  }
  appendRefreshFailureReason(messages, errorMessage)
}

/**
 * A query that skipped its flush because a recent one failed is degraded for
 * the same reason and says so the same way, so the user-facing warning does
 * not flicker on and off with the cooldown window. Separable in telemetry by
 * `cache_refresh_cooling_down`.
 *
 * The stamped reason rides along when the stamp carries one this build can
 * read: on the log event as `error_message`, matching the live-failure event
 * so the two branches are not asymmetric in telemetry, and on the stderr
 * reason line, so the person told "the cache may be stale" is no longer left
 * to open `_hypaware_spool` by hand to learn why.
 *
 * @ref LLP 0322#stamp-the-failure [implements]: the cooled query still reports degraded, and is separable in telemetry
 * @ref LLP 0330#query-quotes-the-reason [implements]: the cooled branch consumes the stamp's message, not only its time
 * @param {string[]} messages
 * @param {string | null} [flushFailureMessage]
 */
function reportRefreshCoolingDown(messages, flushFailureMessage = null) {
  getLogger('query').warn('query.cache_refresh_cooling_down', {
    [Attr.COMPONENT]: 'query',
    [Attr.OPERATION]: 'cache.refresh',
    [Attr.ERROR_KIND]: 'cache_refresh_failed',
    refresh_mode: 'auto',
    status: 'degraded',
    cooldown_ms: QUERY_FLUSH_FAILURE_COOLDOWN_MS,
    ...(flushFailureMessage !== null ? { error_message: flushFailureMessage.slice(0, 512) } : {}),
  })
  const span = getActiveSpan()
  markSpanStatus(span, 'degraded')
  span?.setAttribute('cache_refresh_failed', true)
  span?.setAttribute('cache_refresh_cooling_down', true)
  span?.addEvent('query.cache_refresh_cooling_down', {
    [Attr.ERROR_KIND]: 'cache_refresh_failed',
    refresh_mode: 'auto',
  })
  if (!messages.includes(AUTO_REFRESH_FAILURE_MESSAGE)) {
    messages.push(AUTO_REFRESH_FAILURE_MESSAGE)
  }
  appendRefreshFailureReason(messages, flushFailureMessage)
}

/**
 * One reason line per query run, first failure wins, appended by both the
 * live-failure and the cooled branch so the wording does not flicker with the
 * cooldown window. The reason is prose a person reads on stderr, assembled
 * from an error some other process may have stamped, so it goes through the
 * label policy exactly as the `hyp status` line does (strip and clamp, LLP
 * 0225 via `sanitizeLabel`); a reason the policy empties appends no line,
 * which is also the shape when the stamp carries no readable message, and
 * the LLP 0321 warning stands alone as before.
 *
 * @ref LLP 0330#query-quotes-the-reason [implements]: one bounded, terminal-safe reason line beside the warning it explains
 * @param {string[]} messages
 * @param {string | null} reason
 */
function appendRefreshFailureReason(messages, reason) {
  if (typeof reason !== 'string' || reason.length === 0) return
  const cleaned = sanitizeLabel(reason, 200)
  if (!cleaned) return
  if (messages.some((m) => m.startsWith(REFRESH_FAILURE_REASON_PREFIX))) return
  messages.push(`${REFRESH_FAILURE_REASON_PREFIX}${cleaned}`)
}

/** @param {number} ageMs */
function formatAgeMinutes(ageMs) {
  const minutes = Math.max(0, Math.floor(ageMs / 60_000))
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
}

/**
 * A short window of the query around a parse error position, on one line,
 * with `>>` marking the error position.
 *
 * @param {string} query
 * @param {number} position
 * @returns {string}
 */
export function sqlExcerpt(query, position) {
  const radius = 30
  const start = Math.max(0, position - radius)
  const end = Math.min(query.length, position + radius)
  const before = (start > 0 ? '...' : '') + query.slice(start, position)
  const after = query.slice(position, end) + (end < query.length ? '...' : '')
  return (before + ' >> ' + after).replace(/\s+/g, ' ').trim()
}

/**
 * @param {string[]} values
 * @returns {string[]}
 */
function uniqueStrings(values) {
  /** @type {string[]} */
  const out = []
  const seen = new Set()
  for (const v of values) {
    if (seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

/**
 * @returns {PluginLogger}
 */
function noopLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  }
}
