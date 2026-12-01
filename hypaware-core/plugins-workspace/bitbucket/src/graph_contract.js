// @ts-check

import { DATASET_NAME, PLUGIN_NAME } from './dataset.js'
import { actorKey, commitKey, fileKey, pullRequestKey, repoKey, reviewKey } from './keys.js'

/** @import { GraphKit, GraphRule } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

export const PROJECTOR = 'bitbucket.t0'
/** Stamped into provenance; not a re-projection trigger (ids are content-addressed). */
export const PROJECTOR_VERSION = 1

/**
 * Build the `bitbucket_events → graph` T0 contract. The node and edge
 * vocabulary is the GitHub contract's, so a graph query written for one forge
 * reads the other; only the natural keys differ ({@link file:./keys.js}).
 *
 * `Repo`, `Commit`, and `File` are bridge-ready: the session connector derives
 * the same keys from a bitbucket.org git remote, so both land on one node.
 *
 * @ref LLP 0629#graph [implements]: GitHub's node/edge vocabulary over host-qualified keys
 * @ref LLP 0023#contract-contribution [constrained-by]: central id and provenance kit; this plugin owns only its rules
 *
 * @param {GraphKit} kit
 */
export function createBitbucketGraphContract(kit) {
  const { buildNode, buildEdge } = kit.makeRowBuilders({ sourceDataset: DATASET_NAME, projector: PROJECTOR, projectorVersion: PROJECTOR_VERSION })
  /** @param {string} eventType */
  const on = (eventType) => ({ eq: { event_type: eventType } })

  /**
   * `Actor -<rel>-> PullRequest`, for the event types that carry both.
   *
   * @param {string} rel
   * @param {string} eventType
   * @returns {GraphRule}
   */
  const actorToPull = (rel, eventType) => ({
    kind: 'edge', type: rel, columns: ['repo', 'number', 'actor_id', 'created_at'], where: on(eventType),
    toRow(r) {
      const actor = actorKey(r.actor_id)
      const pr = pullRequestKey(r.repo, r.number)
      if (!actor || !pr) return null
      return buildEdge({ type: rel, srcType: 'Actor', srcKey: actor, dstType: 'PullRequest', dstKey: pr, firstSeen: r.created_at, sourceKeys: { actor_id: r.actor_id, repo: r.repo, number: num(r.number) } })
    },
  })

  /** @type {GraphRule[]} */
  const rules = [
    // ---------------------------------------------------------------- nodes
    { kind: 'node', type: 'Repo', columns: ['repo', 'created_at'],
      toRow(r) {
        const key = repoKey(r.repo)
        return key ? buildNode({ type: 'Repo', key, label: key, firstSeen: r.created_at, sourceKeys: { repo: r.repo } }) : null
      } },
    { kind: 'node', type: 'Actor', columns: ['actor_id', 'actor_name', 'actor_type', 'created_at'],
      toRow(r) {
        const key = actorKey(r.actor_id)
        if (!key) return null
        return buildNode({
          type: 'Actor', key, label: typeof r.actor_name === 'string' && r.actor_name ? r.actor_name : key,
          props: typeof r.actor_type === 'string' && r.actor_type ? { actor_type: r.actor_type } : {},
          firstSeen: r.created_at, sourceKeys: { actor_id: r.actor_id },
        })
      } },
    { kind: 'node', type: 'Commit', columns: ['sha', 'created_at'], where: on('commit'),
      toRow(r) {
        const key = commitKey(r.sha)
        return key ? buildNode({ type: 'Commit', key, firstSeen: r.created_at, sourceKeys: { sha: key } }) : null
      } },
    { kind: 'node', type: 'File', columns: ['repo', 'path', 'created_at'],
      toRow(r) {
        const key = fileKey(r.repo, r.path)
        if (!key) return null
        const relpath = key.slice(key.indexOf(':') + 1)
        return buildNode({ type: 'File', key, label: relpath.slice(relpath.lastIndexOf('/') + 1), firstSeen: r.created_at, sourceKeys: { repo: r.repo, path: r.path } })
      } },
    { kind: 'node', type: 'PullRequest', columns: ['repo', 'number', 'state', 'created_at'], where: on('pull_request'),
      toRow(r) {
        const key = pullRequestKey(r.repo, r.number)
        if (!key) return null
        return buildNode({ type: 'PullRequest', key, props: typeof r.state === 'string' && r.state ? { state: r.state } : {}, firstSeen: r.created_at, sourceKeys: { repo: r.repo, number: num(r.number) } })
      } },
    { kind: 'node', type: 'Review', columns: ['repo', 'pr_number', 'actor_id', 'review_state', 'created_at'], where: on('review'),
      toRow(r) {
        const key = reviewKey(r.repo, r.pr_number, r.actor_id, r.review_state)
        if (!key) return null
        return buildNode({ type: 'Review', key, props: { state: r.review_state }, firstSeen: r.created_at, sourceKeys: { repo: r.repo, pr_number: num(r.pr_number), actor_id: r.actor_id } })
      } },

    // ---------------------------------------------------------------- edges
    { kind: 'edge', type: 'in', columns: ['repo', 'number', 'created_at'], where: on('pull_request'),
      toRow(r) {
        const repo = repoKey(r.repo)
        const pr = pullRequestKey(r.repo, r.number)
        if (!repo || !pr) return null
        return buildEdge({ type: 'in', srcType: 'PullRequest', srcKey: pr, dstType: 'Repo', dstKey: repo, firstSeen: r.created_at, sourceKeys: { repo: r.repo, number: num(r.number) } })
      } },
    // The same edge the session connector mints, so it converges too.
    { kind: 'edge', type: 'in', columns: ['repo', 'sha', 'created_at'], where: on('commit'),
      toRow(r) {
        const repo = repoKey(r.repo)
        const sha = commitKey(r.sha)
        if (!repo || !sha) return null
        return buildEdge({ type: 'in', srcType: 'Commit', srcKey: sha, dstType: 'Repo', dstKey: repo, firstSeen: r.created_at, sourceKeys: { sha, repo: r.repo } })
      } },
    { kind: 'edge', type: 'in', columns: ['repo', 'path', 'created_at'],
      toRow(r) {
        const repo = repoKey(r.repo)
        const file = fileKey(r.repo, r.path)
        if (!repo || !file) return null
        return buildEdge({ type: 'in', srcType: 'File', srcKey: file, dstType: 'Repo', dstKey: repo, firstSeen: r.created_at, sourceKeys: { repo: r.repo, path: r.path } })
      } },
    actorToPull('opened', 'pull_request'),
    actorToPull('commented', 'pull_request_comment'),
    { kind: 'edge', type: 'authored', columns: ['actor_id', 'sha', 'created_at'], where: on('commit'),
      toRow(r) {
        const actor = actorKey(r.actor_id)
        const sha = commitKey(r.sha)
        if (!actor || !sha) return null
        return buildEdge({ type: 'authored', srcType: 'Actor', srcKey: actor, dstType: 'Commit', dstKey: sha, firstSeen: r.created_at, sourceKeys: { actor_id: r.actor_id, sha } })
      } },
    { kind: 'edge', type: 'submitted', columns: ['repo', 'pr_number', 'actor_id', 'review_state', 'created_at'], where: on('review'),
      toRow(r) {
        const actor = actorKey(r.actor_id)
        const review = reviewKey(r.repo, r.pr_number, r.actor_id, r.review_state)
        if (!actor || !review) return null
        return buildEdge({ type: 'submitted', srcType: 'Actor', srcKey: actor, dstType: 'Review', dstKey: review, firstSeen: r.created_at, sourceKeys: { actor_id: r.actor_id, repo: r.repo, pr_number: num(r.pr_number) } })
      } },
    { kind: 'edge', type: 'on', columns: ['repo', 'pr_number', 'actor_id', 'review_state', 'created_at'], where: on('review'),
      toRow(r) {
        const review = reviewKey(r.repo, r.pr_number, r.actor_id, r.review_state)
        const pr = pullRequestKey(r.repo, r.pr_number)
        if (!review || !pr) return null
        return buildEdge({ type: 'on', srcType: 'Review', srcKey: review, dstType: 'PullRequest', dstKey: pr, firstSeen: r.created_at, sourceKeys: { repo: r.repo, pr_number: num(r.pr_number), actor_id: r.actor_id } })
      } },
    { kind: 'edge', type: 'touched', columns: ['sha', 'repo', 'path', 'created_at'], where: on('commit_file'),
      toRow(r) {
        const sha = commitKey(r.sha)
        const file = fileKey(r.repo, r.path)
        if (!sha || !file) return null
        return buildEdge({ type: 'touched', srcType: 'Commit', srcKey: sha, dstType: 'File', dstKey: file, firstSeen: r.created_at, sourceKeys: { sha, repo: r.repo, path: r.path } })
      } },
    { kind: 'edge', type: 'touched', columns: ['repo', 'number', 'path', 'created_at'], where: on('pull_request_file'),
      toRow(r) {
        const pr = pullRequestKey(r.repo, r.number)
        const file = fileKey(r.repo, r.path)
        if (!pr || !file) return null
        return buildEdge({ type: 'touched', srcType: 'PullRequest', srcKey: pr, dstType: 'File', dstKey: file, firstSeen: r.created_at, sourceKeys: { repo: r.repo, number: num(r.number), path: r.path } })
      } },
    // A pull request references the commits captured under it.
    { kind: 'edge', type: 'references', columns: ['repo', 'sha', 'pr_number', 'created_at'], where: on('commit'),
      toRow(r) {
        const pr = pullRequestKey(r.repo, r.pr_number)
        const sha = commitKey(r.sha)
        if (!pr || !sha) return null
        return buildEdge({ type: 'references', srcType: 'PullRequest', srcKey: pr, dstType: 'Commit', dstKey: sha, firstSeen: r.created_at, sourceKeys: { repo: r.repo, pr_number: num(r.pr_number), sha } })
      } },
  ]

  return { name: 'bitbucket-t0', plugin: PLUGIN_NAME, sourceDataset: DATASET_NAME, projector: PROJECTOR, projectorVersion: PROJECTOR_VERSION, rules }
}

/** A number for `source_keys` provenance; INT64 columns read back as bigint. @param {unknown} value */
function num(value) {
  return typeof value === 'bigint' ? Number(value) : typeof value === 'number' && Number.isFinite(value) ? value : null
}
