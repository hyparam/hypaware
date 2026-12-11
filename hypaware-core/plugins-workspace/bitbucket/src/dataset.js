// @ts-check

import path from 'node:path'
import { discoverCachePartitions } from '../../../../src/core/cache/partition.js'
import { emptySource, unionSources } from '../../../../src/core/query/union-source.js'

/** @import { BitbucketStorage, ColumnSpec, DatasetDataSourceContext, DatasetDiscoveryContext, DatasetRegistration, QueryPartition } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

export const PLUGIN_NAME = '@hypaware/bitbucket'
export const DATASET_NAME = 'bitbucket_events'

/**
 * The thin activity skeleton the T0 contract reads: structural columns only,
 * no content. One append-only table with an `event_type` discriminator and an
 * atomic grain, so every contract rule is a 1:1 map.
 *
 * `event_type` values:
 *   pull_request | pull_request_file | pull_request_comment | review |
 *   commit | commit_file
 *
 * Rows are snapshots: a pull request updated twice appears twice, under
 * revision-bearing event ids. Titles, descriptions, comment text, and diffs
 * stay in Bitbucket and are never requested.
 *
 * @ref LLP 0629#capture [implements]: typed structural columns plus a discriminator, no content
 * @type {ColumnSpec[]}
 */
export const BITBUCKET_EVENTS_COLUMNS = [
  { name: 'event_id', type: 'STRING', nullable: false },
  { name: 'event_type', type: 'STRING', nullable: false },
  { name: 'repo', type: 'STRING', nullable: false }, // workspace/repo slug; the contract adds the host
  { name: 'actor_id', type: 'STRING', nullable: true }, // Bitbucket account uuid, no braces
  { name: 'actor_name', type: 'STRING', nullable: true }, // nickname, for labels only
  { name: 'actor_type', type: 'STRING', nullable: true }, // user | team | app_user
  { name: 'number', type: 'INT64', nullable: true }, // pull request id (pull_request, _file, _comment)
  { name: 'sha', type: 'STRING', nullable: true }, // full 40-hex commit sha
  { name: 'path', type: 'STRING', nullable: true }, // changed-file relpath
  { name: 'review_state', type: 'STRING', nullable: true }, // APPROVED | CHANGES_REQUESTED
  { name: 'state', type: 'STRING', nullable: true }, // open | merged | declined | superseded
  { name: 'pr_number', type: 'INT64', nullable: true }, // linkage: the pull request a review or commit belongs to
  { name: 'created_at', type: 'TIMESTAMP', nullable: true }, // event time (primary timestamp)
  { name: 'payload', type: 'JSON', nullable: true }, // small structural extras (no content)
]

/** @param {BitbucketStorage} storage */
export function bitbucketEventsTablePath(storage) {
  return storage.cacheTablePath(DATASET_NAME, ['all'])
}

/**
 * The spool path capture appends to comes first so pending rows there are
 * flushed before a reader reaches them; committed rows live under the
 * partitions the cache service discovers.
 *
 * @param {DatasetDiscoveryContext} ctx
 * @returns {Promise<QueryPartition[]>}
 */
async function discoverParts(ctx) {
  if (!ctx.cacheDir) return []
  const spool = { dataset: DATASET_NAME, partition: { partition: 'all' }, tablePath: path.join(ctx.cacheDir, 'datasets', DATASET_NAME, 'all') }
  const parts = await discoverCachePartitions(ctx.cacheDir, { datasets: [DATASET_NAME] })
  return [spool, ...parts.filter((p) => p.path !== spool.tablePath).map((p) => ({ dataset: DATASET_NAME, partition: p.partition, tablePath: p.path }))]
}

/**
 * @ref LLP 0015#multi-partition-union [constrained-by]: the canonical union/empty pair, never a local concatenation
 *
 * @param {QueryPartition[]} partitions
 * @param {DatasetDataSourceContext} ctx
 */
async function createDataSource(partitions, ctx) {
  const storage = /** @type {BitbucketStorage} */ (ctx.storage)
  const committed = await storage.discoverCachePartitions({ datasets: [DATASET_NAME] })
  const paths = new Set([...partitions.map((p) => p.tablePath), ...committed.map((p) => p.path)])
  const sources = []
  for (const table of paths) {
    if (!table) continue
    const source = await storage.dataSourceForTable(table)
    if (source && source.numRows !== 0) sources.push(source)
  }
  if (sources.length === 0) return emptySource(BITBUCKET_EVENTS_COLUMNS.map((c) => c.name))
  return sources.length === 1 ? sources[0] : unionSources(sources)
}

/** @returns {DatasetRegistration} */
export function bitbucketEventsDatasetRegistration() {
  return {
    name: DATASET_NAME,
    plugin: PLUGIN_NAME,
    schema: { columns: BITBUCKET_EVENTS_COLUMNS },
    primaryTimestampColumn: 'created_at',
    discoverPartitions: discoverParts,
    refreshPartition: async () => ({ status: 'skipped', rows: 0 }),
    createDataSource,
  }
}
