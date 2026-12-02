// Shared interfaces for the @hypaware/bitbucket plugin.
//
// Kernel shapes are re-exported from the root kernel contract so the rest of
// `src/` imports them from here. The `hypaware.context-graph` capability shape
// is re-declared, not imported from the provider: a contract author consumes
// only the kit's public surface (LLP 0023 §contract-contribution).

import type {
  ColumnSpec, CommandRunContext, DatasetDataSourceContext, DatasetDiscoveryContext,
  DatasetRegistration, PluginActivationContext, PluginLogger, QueryPartition,
  QueryStorageService, ScannableDataSource, SourceStatus, StartedSource,
} from '../../../../hypaware-plugin-kernel-types.js'
import type { ObservedReposIndex } from '../../github/src/types.js'

export type {
  ColumnSpec, CommandRunContext, DatasetDataSourceContext, DatasetDiscoveryContext,
  DatasetRegistration, ObservedReposIndex, PluginActivationContext, PluginLogger,
  QueryPartition, ScannableDataSource, SourceStatus, StartedSource,
}

export interface BitbucketConfig {
  ignore: string[]
  poll_interval: string
  /** Env-var NAME holding an API token or access token; never the token. */
  token_env: string
  /** Env-var NAME holding the Atlassian account email an API token pairs with. */
  email_env: string
}

export interface BitbucketConfigError {
  pointer: string
  message: string
  errorKind: 'bitbucket_config_invalid'
}

export interface BitbucketError extends Error {
  hypErrorKind: string
  status?: number
}

export interface RequestOptions {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

/** The verified owner of a credential. Absent for an access token, which has no user. */
export interface BitbucketAccount {
  uuid: string
  nickname: string
}

export interface BitbucketAuth {
  generation: string
  status: 'active' | 'logged_out'
  token?: string
  /** Present for an Atlassian API token (HTTP Basic); absent for an access token (Bearer). */
  email?: string
  account?: BitbucketAccount
}

export interface BitbucketActor {
  uuid: string
  nickname?: string
  type?: string
}

export interface BitbucketParticipant {
  user: BitbucketActor
  state: 'APPROVED' | 'CHANGES_REQUESTED'
  participated_on?: string
}

export interface BitbucketPull {
  id: number
  state?: string
  draft?: boolean
  created_on?: string
  updated_on: string
  comment_count: number
  author: BitbucketActor | null
  participants: BitbucketParticipant[]
}

export interface BitbucketCommit {
  hash: string
  date?: string
  author: BitbucketActor | null
}

export interface BitbucketComment {
  id: number
  created_on?: string
  user: BitbucketActor | null
}

export interface BitbucketPage<T> {
  items: T[]
  /** The provider's opaque continuation, pinned to the API origin, or null. */
  next: string | null
}

/** The API surface capture depends on, so tests inject a fake instead of `fetch`. */
export interface BitbucketClient {
  /** The credential's user, or null when the credential is valid but has none. */
  identity(): Promise<BitbucketAccount | null>
  /** The repository's default branch name, or null for an empty repository. */
  mainBranch(repo: string): Promise<string | null>
  pullRequestsPage(repo: string, since: string | undefined, page?: string): Promise<BitbucketPage<BitbucketPull>>
  pullRequestFilesPage(repo: string, id: number, page?: string): Promise<BitbucketPage<string>>
  pullRequestCommitsPage(repo: string, id: number, page?: string): Promise<BitbucketPage<BitbucketCommit>>
  pullRequestCommentsPage(repo: string, id: number, page?: string): Promise<BitbucketPage<BitbucketComment>>
  commitsPage(repo: string, branch: string, exclude: string | undefined, page?: string): Promise<BitbucketPage<BitbucketCommit>>
  commitFilesPage(repo: string, sha: string, page?: string): Promise<BitbucketPage<string>>
}

/** An inclusive `updated_on` watermark and the pull request ids sitting exactly on it. */
export interface PullWatermark {
  since: string
  ids: number[]
}

export interface PullTask {
  id: number
  created_on?: string
  /** Lower bound for this pull request's comments and verdicts: the watermark its page was read from. */
  since?: string
  comments: boolean
  phase: 'files' | 'commits' | 'comments'
  page?: string
}

export interface CommitTask {
  sha: string
  date?: string
  page?: string
}

export interface RepoWork {
  mode: 'backfill' | 'poll'
  phase: 'pulls' | 'commits'
  /** Continuation inside the current phase: a tie run for pulls, the listing for commits. */
  page?: string
  /** Set once the pulls listing is exhausted; the phase ends when its tasks drain. */
  pulls_done?: boolean
  /** The running watermark; published to `RepoCursor.pulls` once its page's tasks drain. */
  pulls_high?: PullWatermark
  pull_tasks?: PullTask[]
  /** Default branch resolved for this commits traversal. */
  branch?: string
  /** Newest sha of this traversal; becomes `RepoCursor.commits_head` when it completes. */
  commits_first?: string
  /** Set once the commits listing is exhausted. */
  commits_done?: boolean
  commit_tasks?: CommitTask[]
}

export interface RepoCursor {
  pulls?: PullWatermark
  /** Default-branch head whose ancestry has been captured. */
  commits_head?: string
  work?: RepoWork
}

export interface CursorState {
  version: 1
  /** Rotated on every write; a tick that finds it changed yields to the other writer. */
  generation: string
  repos: Record<string, RepoCursor>
  /** Round-robin continuation over the inventory. */
  next_repo?: string
  /** Whether the last full tick left bounded work behind. */
  pending?: boolean
}

export interface CaptureResult {
  repos: number
  visited: number
  events: number
  requests: number
  pending: boolean
  cancelled: boolean
  errors: Array<{ repo: string, error: string }>
}

export interface GraphRule {
  kind: 'node' | 'edge'
  type: string
  columns: string[]
  where?: { eq: Record<string, string> }
  toRow(row: Record<string, unknown>): Record<string, unknown> | null
}

export interface GraphKit {
  makeRowBuilders(meta: { sourceDataset: string; projector: string; projectorVersion: number }): {
    buildNode(spec: {
      type: string; key: string; label?: string | null; props?: Record<string, unknown>
      firstSeen: unknown; sourceKeys: Record<string, unknown>
    }): Record<string, unknown>
    buildEdge(spec: {
      type: string; srcType: string; srcKey: string; dstType: string; dstKey: string
      firstSeen: unknown; sourceKeys: Record<string, unknown>
    }): Record<string, unknown>
  }
}

export interface BitbucketGraph {
  kit: GraphKit
  registerContract(contract: unknown): void
  project(dataset: string): Promise<{ nodesWritten: number; edgesWritten: number }>
}

export interface BitbucketStorage extends QueryStorageService {
  dataSourceForTable(path: string): Promise<ScannableDataSource | null>
}

export interface BitbucketRuntime {
  config: BitbucketConfig
  stateDir: string
  env: NodeJS.ProcessEnv
  log: PluginLogger
  storage: BitbucketStorage
  graph: BitbucketGraph
  observedRepos: ObservedReposIndex
  /** Undefined on activation: catch up existing rows once, then skip idle ticks. */
  projectionNeeded?: boolean
  /** Test seam; production builds the real fetch client. */
  clientFactory?: (signal?: AbortSignal) => BitbucketClient
}
