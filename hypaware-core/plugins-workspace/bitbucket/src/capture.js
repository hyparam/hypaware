// @ts-check

import { withFileLock } from 'hypaware/core/util'
import { MAX_BOUNDARY_IDS, cursorPath, readCursors, writeCursors } from './cursors.js'
import { BITBUCKET_EVENTS_COLUMNS, DATASET_NAME, bitbucketEventsTablePath } from './dataset.js'
import { bitbucketError } from './http.js'
import { repoSlug } from './keys.js'
import { getBitbucketClient } from './runtime.js'

/** @import { BitbucketActor, BitbucketClient, BitbucketComment, BitbucketCommit, BitbucketPull, BitbucketRuntime, CaptureResult, CursorState, PullTask, PullWatermark, RepoCursor } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

// One fixed request allowance bounds a whole tick (LLP 0361#budget). Four
// backlog ticks an hour stay under Bitbucket's hourly per-user limit.
export const CAPTURE_REQUEST_LIMIT = 200

/** Error-list slots that are not repositories, so a caller can tell a capture verdict apart. */
export const INVENTORY_ERROR_REPO = '(inventory)'
export const GRAPH_ERROR_REPO = '(graph)'
export const CURSOR_ERROR_REPO = '(cursors)'

/**
 * A failure raised before the request leaves: no credential or an unreadable
 * store. A refused continuation URL is not here: an off-origin `next` or
 * redirect is only seen after a request was sent.
 */
const UNSENT = new Set(['bitbucket_auth_required', 'bitbucket_auth_store'])
/** A failure every repository of the tick would repeat, so the tick stops instead of spending its budget on it. */
const TICK_FATAL = new Set(['bitbucket_auth_required', 'bitbucket_auth_store', 'bitbucket_rate_limited', 'bitbucket_capture_changed', 'bitbucket_cursor_write'])

/**
 * Run one capture tick: resolve the inventory, capture each repository within
 * the request budget, then project `bitbucket_events` into the graph. Shared
 * by the daemon source and the `sync`/`backfill` commands.
 *
 * Every page commits its rows and the cursor that follows them together,
 * under a short cross-process lock, after comparing the cursor generation.
 * Network work runs outside the lock. A second capture therefore cannot
 * interleave: whichever commits second finds the generation moved and yields.
 *
 * @ref LLP 0629#capture [implements]: page-wise commit with compare-before-write; no network work holds the cursor mutex
 *
 * @param {BitbucketRuntime} rt
 * @param {{ mode?: 'poll' | 'backfill', only?: string[], signal?: AbortSignal, requestLimit?: number }} [opts]
 * @returns {Promise<CaptureResult>}
 */
export async function runBitbucketCaptureTick(rt, opts = {}) {
  const mode = opts.mode ?? 'poll'
  const started = Date.now()
  /** @type {CaptureResult} */
  const result = { repos: 0, visited: 0, events: 0, requests: 0, pending: false, cancelled: false, errors: [] }
  rt.log.info('bitbucket.capture_started', { operation: 'bitbucket.capture', mode })
  try {
    await capture(rt, { ...opts, mode }, result)
  } catch (err) {
    if (opts.signal?.aborted) result.cancelled = true
    else fail(rt, result, CURSOR_ERROR_REPO, err)
  }
  if (opts.signal?.aborted) result.cancelled = true

  // @ref LLP 0392#retry [implements]: first tick catches up durable rows; a failed projection stays due on an idle tick
  if (!result.cancelled && rt.projectionNeeded !== false) {
    try {
      rt.log.info('bitbucket.projection_started', { operation: 'graph.project', source_dataset: DATASET_NAME })
      const projected = await rt.graph.project(DATASET_NAME)
      rt.projectionNeeded = false
      rt.log.info('bitbucket.projection_completed', {
        operation: 'graph.project', source_dataset: DATASET_NAME,
        nodes_written: projected.nodesWritten, edges_written: projected.edgesWritten,
      })
    } catch (err) {
      result.errors.push({ repo: GRAPH_ERROR_REPO, error: 'Bitbucket: graph projection failed; it retries on the next sync' })
      rt.log.warn('bitbucket.projection_failed', {
        operation: 'graph.project', source_dataset: DATASET_NAME,
        error_kind: /** @type {{ hypErrorKind?: string }} */ (err)?.hypErrorKind ?? 'bitbucket_projection_failed',
      })
    }
  }
  rt.log.info('bitbucket.capture_completed', {
    operation: 'bitbucket.capture', mode,
    status: result.cancelled ? 'cancelled' : result.errors.length ? 'error' : 'ok',
    repos: result.repos, repos_visited: result.visited, rows_written: result.events,
    requests: result.requests, pending: result.pending, errors: result.errors.length,
    duration_ms: Date.now() - started,
  })
  return result
}

/**
 * @param {BitbucketRuntime} rt
 * @param {{ mode: 'poll' | 'backfill', only?: string[], signal?: AbortSignal, requestLimit?: number }} opts
 * @param {CaptureResult} result
 */
async function capture(rt, opts, result) {
  const cursors = readCursors(rt.stateDir)
  const ignore = new Set(rt.config.ignore)
  const narrowed = Boolean(opts.only?.length)

  // @ref LLP 0629#scope [implements]: session evidence is the inventory; a named backfill is authorized for that run; ignore wins in both
  /** @type {string[]} */
  let observed
  let inventoryPending = false
  if (narrowed) {
    observed = /** @type {string[]} */ (opts.only)
  } else {
    try {
      observed = await rt.observedRepos.list()
    } catch (err) {
      // A tick that never resolved its inventory retired no work either, so
      // the recorded verdict stands rather than being cleared.
      result.pending = cursors.pending === true || rt.observedRepos.revalidationPending()
      fail(rt, result, INVENTORY_ERROR_REPO, err)
      return
    }
    // Unfinished withholding revalidation is bounded local work remaining
    // (LLP 0367#bounded-revalidation), so it rides the backlog cadence.
    inventoryPending = rt.observedRepos.revalidationPending()
  }
  const selected = new Set()
  for (const value of observed) {
    const slug = repoSlug(value)
    if (slug && !ignore.has(slug)) selected.add(slug)
  }
  let repos = [...selected].sort()
  result.repos = repos.length
  rt.log.info('bitbucket.inventory_resolved', { mode: narrowed ? 'named' : 'session_repos', selected_repos: repos.length, ignored_repos: ignore.size })

  const at = cursors.next_repo ? repos.indexOf(cursors.next_repo) : -1
  if (at > 0) repos = [...repos.slice(at), ...repos.slice(0, at)]

  const requested = opts.requestLimit ?? CAPTURE_REQUEST_LIMIT
  const budget = { remaining: Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, CAPTURE_REQUEST_LIMIT) : CAPTURE_REQUEST_LIMIT }
  const take = () => {
    if (budget.remaining === 0) return false
    budget.remaining -= 1
    result.requests += 1
    return true
  }
  const table = bitbucketEventsTablePath(rt.storage)
  const lock = `${cursorPath(rt.stateDir)}.lock`

  /**
   * Append one page's rows and persist the cursor advance that follows them.
   * `apply` mutates the cursor only after the rows land, so a failed append
   * leaves the page re-listable (LLP 0361#page-work).
   *
   * @param {Record<string, unknown>[]} rows
   * @param {() => void} apply
   */
  const commit = (rows, apply) => withFileLock(lock, async () => {
    if (opts.signal?.aborted) throw bitbucketError('cancelled', 'operation cancelled')
    if (readCursors(rt.stateDir).generation !== cursors.generation) {
      throw bitbucketError('capture_changed', 'another capture is advancing the cursors; retry when it finishes')
    }
    if (rows.length > 0) {
      await rt.storage.appendRows(table, BITBUCKET_EVENTS_COLUMNS, rows)
      result.events += rows.length
      rt.projectionNeeded = true
    }
    apply()
    writeCursors(rt.stateDir, cursors)
  })

  let pending = false
  let fatal = false
  if (repos.length > 0) {
    const client = getBitbucketClient(rt, opts.signal)
    for (let i = 0; i < repos.length; i++) {
      if (opts.signal?.aborted) break
      if (budget.remaining === 0) {
        pending = true
        break
      }
      const repo = repos[i]
      result.visited += 1
      let cursor = cursors.repos[repo] ?? (cursors.repos[repo] = {})
      // A backfill restarts the repository from nothing, but resumes its own
      // unfinished continuation instead of starting over each run.
      if (opts.mode === 'backfill' && cursor.work?.mode !== 'backfill') cursor = cursors.repos[repo] = {}
      try {
        const complete = await captureRepo({ client, repo, cursor, mode: opts.mode, take, commit, log: rt.log })
        if (!complete) pending = true
      } catch (err) {
        if (opts.signal?.aborted) break
        const kind = /** @type {{ hypErrorKind?: string }} */ (err)?.hypErrorKind
        const unauthorized = /** @type {{ status?: number }} */ (err)?.status === 401
        // These fail before anything is sent, so the request taken for it is
        // handed back: the run reports only requests that reached Bitbucket.
        if (kind && UNSENT.has(kind)) {
          budget.remaining += 1
          result.requests -= 1
        }
        fail(rt, result, repo, err)
        if (unauthorized || (kind && TICK_FATAL.has(kind))) {
          fatal = true
          break
        }
        // A failed repository is not bounded backlog: it retries on the
        // ordinary cadence (LLP 0360#cadence), and `errors` reports it.
      }
      if (!narrowed) cursors.next_repo = repos[(i + 1) % repos.length]
    }
    if (result.visited < repos.length && !fatal && !opts.signal?.aborted) pending = true
  }
  result.pending = pending || inventoryPending

  // The verdict rides the cursors it describes, so a restarted daemon reads the
  // answer this tick reached (LLP 0438). A narrowed, failed, or cancelled run
  // sized only part of the inventory: it may assert backlog, never retire it.
  if (fatal || opts.signal?.aborted) return
  const verdict = result.pending ? true : narrowed ? cursors.pending : false
  // An idle tick over an empty inventory has nothing to record.
  if (repos.length === 0 && (verdict ?? false) === (cursors.pending ?? false)) return
  try {
    await commit([], () => {
      if (verdict === undefined) delete cursors.pending
      else cursors.pending = verdict
    })
  } catch (err) {
    if (!opts.signal?.aborted) fail(rt, result, CURSOR_ERROR_REPO, err)
  }
}

/**
 * Capture one repository until it has no continuation left or the budget runs
 * out. Returns true when complete.
 *
 * State transitions that are pure functions of persisted state (publishing a
 * drained watermark, moving to the next phase) happen in memory and ride the
 * next commit: a crash before it re-derives the same transition on resume.
 *
 * @param {object} args
 * @param {BitbucketClient} args.client
 * @param {string} args.repo
 * @param {RepoCursor} args.cursor
 * @param {'poll' | 'backfill'} args.mode
 * @param {() => boolean} args.take
 * @param {(rows: Record<string, unknown>[], apply: () => void) => Promise<void>} args.commit
 * @param {BitbucketRuntime['log']} args.log
 * @returns {Promise<boolean>}
 */
async function captureRepo({ client, repo, cursor, mode, take, commit, log }) {
  const work = cursor.work ?? (cursor.work = { mode, phase: 'pulls' })
  let withoutExclude = false

  /**
   * Fetch one sub-resource page. A sub-resource that no longer exists (a pull
   * request whose commits were collected, say) is a permanent condition:
   * retrying it would wedge the repository on that item every tick, so it
   * reads as an empty final page.
   *
   * @template T
   * @param {string} label
   * @param {() => Promise<{ items: T[], next: string | null }>} fetchPage
   */
  async function subresource(label, fetchPage) {
    try {
      return await fetchPage()
    } catch (err) {
      const status = /** @type {{ status?: number }} */ (err)?.status
      if (status !== 404 && status !== 410) throw err
      log.warn('bitbucket.subresource_unavailable', { operation: 'bitbucket.capture', resource: label, status })
      return { items: /** @type {T[]} */ ([]), next: null }
    }
  }

  for (;;) {
    if (work.phase === 'pulls') {
      const tasks = work.pull_tasks ?? (work.pull_tasks = [])
      if (tasks.length > 0) {
        if (!take()) return false
        await drainPullTask(tasks[0], tasks)
        continue
      }
      // No task outstanding: every row and sub-resource the staged watermark
      // covers has landed, so it may publish (LLP 0360#cursoring).
      if (work.pulls_high) cursor.pulls = work.pulls_high
      if (work.pulls_done) {
        work.phase = 'commits'
        delete work.pulls_done
        delete work.pulls_high
        delete work.pull_tasks
        delete work.page
        continue
      }
      if (!take()) return false
      const floor = cursor.pulls
      const page = await client.pullRequestsPage(repo, floor ? floorSecond(floor.since) : undefined, work.page)
      const { fresh, high, advanced } = admit(page.items, floor)
      /** @type {Record<string, unknown>[]} */
      const rows = []
      for (const pr of fresh) {
        rows.push(pullRow(repo, pr))
        for (const p of pr.participants) {
          if (floor && p.participated_on && Date.parse(p.participated_on) < Date.parse(floor.since)) continue
          rows.push(base('review', `review:${repo}#${pr.id}:${p.user.uuid}:${p.state}:${p.participated_on ?? ''}`, repo, {
            ...actorColumns(p.user), pr_number: pr.id, review_state: p.state, created_at: iso(p.participated_on ?? pr.updated_on),
          }))
        }
      }
      await commit(rows, () => {
        if (high) work.pulls_high = high
        work.pull_tasks = fresh.map((pr) => ({
          id: pr.id,
          ...(pr.created_on ? { created_on: pr.created_on } : {}),
          ...(floor ? { since: floor.since } : {}),
          comments: pr.comment_count > 0,
          phase: 'files',
        }))
        if (page.next === null) {
          work.pulls_done = true
          delete work.page
        } else if (advanced) {
          // The next page is a fresh keyset query from the new watermark, not
          // an offset into an order this traversal's own updates keep moving.
          delete work.page
        } else {
          // A run of pull requests sharing one timestamp: only the provider's
          // continuation can step through it.
          work.page = page.next
        }
      })
      continue
    }

    const tasks = work.commit_tasks ?? (work.commit_tasks = [])
    if (tasks.length > 0) {
      if (!take()) return false
      const task = tasks[0]
      const page = await subresource('commit_files', () => client.commitFilesPage(repo, task.sha, task.page))
      await commit(page.items.map((path) => base('commit_file', `commitfile:${task.sha}:${path}`, repo, { sha: task.sha, path, created_at: iso(task.date) })), () => {
        if (page.next) task.page = page.next
        else tasks.shift()
      })
      continue
    }
    if (work.commits_done) {
      await commit([], () => {
        if (work.commits_first) cursor.commits_head = work.commits_first
        delete cursor.work
      })
      return true
    }
    if (!work.branch) {
      if (!take()) return false
      const branch = await client.mainBranch(repo)
      if (!branch) {
        // An empty repository has no commits to walk.
        await commit([], () => { delete cursor.work })
        return true
      }
      work.branch = branch
    }
    if (!take()) return false
    // Two bounds on the walk, because the first is the provider's to honor:
    // the request excludes everything reachable from the captured head, and
    // the walk also stops if that head is listed anyway. A provider that
    // ignores the exclusion therefore costs one page, not a re-import.
    const head = work.mode === 'poll' ? cursor.commits_head : undefined
    const exclude = withoutExclude ? undefined : head
    let page
    try {
      page = await client.commitsPage(repo, work.branch, exclude, work.page)
    } catch (err) {
      // The exclusion was refused (the head no longer resolves after a
      // history rewrite, or the default branch moved): restart the walk once
      // without it. Nothing durable changes until that walk lands a page.
      const status = /** @type {{ status?: number }} */ (err)?.status
      if ((status !== 400 && status !== 404) || withoutExclude || !(exclude || work.page)) throw err
      withoutExclude = true
      log.warn('bitbucket.commits_exclude_refused', { operation: 'bitbucket.capture', status })
      delete work.page
      delete work.branch
      delete work.commits_first
      continue
    }
    const at = head ? page.items.findIndex((c) => c.hash === head) : -1
    const items = at >= 0 ? page.items.slice(0, at) : page.items
    const first = work.page === undefined && work.commits_first === undefined ? items[0]?.hash : undefined
    await commit(items.map((c) => commitRow(repo, c, null)), () => {
      if (first) work.commits_first = first
      // Only the commits just appended queue their file listing.
      work.commit_tasks = items.map((c) => ({ sha: c.hash, ...(c.date ? { date: c.date } : {}) }))
      if (page.next && at < 0) work.page = page.next
      else {
        delete work.page
        work.commits_done = true
      }
    })
  }

  /**
   * Drain one page of the first pull request task: its files, then its
   * commits, then (when it has any) its comments.
   *
   * @param {PullTask} task
   * @param {PullTask[]} tasks
   */
  async function drainPullTask(task, tasks) {
    if (task.phase === 'files') {
      const page = await subresource('pull_request_files', () => client.pullRequestFilesPage(repo, task.id, task.page))
      await commit(page.items.map((path) => base('pull_request_file', `prfile:${repo}#${task.id}:${path}`, repo, { number: task.id, path, created_at: iso(task.created_on) })), () => {
        if (page.next) task.page = page.next
        else {
          delete task.page
          task.phase = 'commits'
        }
      })
      return
    }
    if (task.phase === 'commits') {
      const page = await subresource('pull_request_commits', () => client.pullRequestCommitsPage(repo, task.id, task.page))
      await commit(page.items.map((c) => commitRow(repo, c, task.id)), () => {
        if (page.next) task.page = page.next
        else if (task.comments) {
          delete task.page
          task.phase = 'comments'
        } else tasks.shift()
      })
      return
    }
    const page = await subresource('pull_request_comments', () => client.pullRequestCommentsPage(repo, task.id, task.page))
    // A comment older than the watermark this pull request was read from was
    // captured when its own update was. The bound is inclusive, so the
    // boundary repeats rather than drops.
    const since = task.since ? Date.parse(task.since) : -Infinity
    const fresh = page.items.filter((c) => !c.created_on || Date.parse(c.created_on) >= since)
    await commit(fresh.map((c) => commentRow(repo, task.id, c)), () => {
      if (page.next) task.page = page.next
      else tasks.shift()
    })
  }
}

/**
 * Decide which listed pull requests are new against an inclusive watermark,
 * and what the watermark becomes.
 *
 * The listing is ascending by `updated_on` from a whole-second floor, so it
 * re-lists whatever sits in the watermark's second. Items strictly older than
 * the watermark, and the identities carried on it, were appended already.
 * Pushing the watermark past its timestamp instead would lose a pull request
 * stamped at the same instant but listed after this request.
 *
 * Comparison is at millisecond precision: Bitbucket stamps microseconds, and
 * two items inside one millisecond are simply treated as a tie.
 *
 * @param {BitbucketPull[]} items
 * @param {PullWatermark | undefined} floor
 * @returns {{ fresh: BitbucketPull[], high: PullWatermark | undefined, advanced: boolean }}
 */
export function admit(items, floor) {
  const floorMs = floor ? Date.parse(floor.since) : -Infinity
  const floorIds = new Set(floor?.ids)
  let since = floor?.since
  let highMs = floorMs
  let ids = new Set(floorIds)
  /** @type {BitbucketPull[]} */
  const fresh = []
  for (const pr of items) {
    const ms = Date.parse(pr.updated_on)
    if (ms < floorMs || (ms === floorMs && floorIds.has(pr.id))) continue
    fresh.push(pr)
    if (ms > highMs) {
      highMs = ms
      since = pr.updated_on
      ids = new Set([pr.id])
    } else if (ms === highMs) ids.add(pr.id)
  }
  return {
    fresh,
    high: since === undefined ? undefined : { since, ids: [...ids].slice(-MAX_BOUNDARY_IDS) },
    advanced: highMs > floorMs,
  }
}

/** The watermark truncated to its second, in the unquoted ISO form BBQL takes. @param {string} since */
function floorSecond(since) {
  return new Date(Math.floor(Date.parse(since) / 1000) * 1000).toISOString().replace('.000Z', '+00:00')
}

/* ---------------------------------------------------------------- row builders */

/** @param {string} repo @param {BitbucketPull} pr */
function pullRow(repo, pr) {
  // The revision rides the id: a pull request updated twice is two snapshots.
  return base('pull_request', `pr:${repo}#${pr.id}:${pr.updated_on}`, repo, {
    ...actorColumns(pr.author),
    number: pr.id,
    state: pr.state ? pr.state.toLowerCase() : null,
    created_at: iso(pr.created_on),
    payload: { draft: pr.draft === true },
  })
}

/**
 * `pr_number` is set when the commit was captured under a pull request, which
 * is what mints `PullRequest -references-> Commit`.
 *
 * @param {string} repo @param {BitbucketCommit} c @param {number | null} prNumber
 */
function commitRow(repo, c, prNumber) {
  return base('commit', prNumber === null ? `commit:${c.hash}` : `commit:${c.hash}:pr${prNumber}`, repo, {
    ...actorColumns(c.author), sha: c.hash, pr_number: prNumber, created_at: iso(c.date),
  })
}

/** @param {string} repo @param {number} prNumber @param {BitbucketComment} c */
function commentRow(repo, prNumber, c) {
  return base('pull_request_comment', `comment:${repo}#${prNumber}:${c.id}`, repo, {
    ...actorColumns(c.user), number: prNumber, created_at: iso(c.created_on),
  })
}

/** @param {BitbucketActor | null} actor */
function actorColumns(actor) {
  return actor ? { actor_id: actor.uuid, actor_name: actor.nickname ?? null, actor_type: actor.type ?? null } : {}
}

/**
 * A row with every `bitbucket_events` column present (the cache writer wants
 * a stable shape); unset columns are null.
 *
 * @param {string} eventType @param {string} eventId @param {string} repo @param {Record<string, unknown>} extra
 */
function base(eventType, eventId, repo, extra) {
  return {
    event_id: eventId, event_type: eventType, repo,
    actor_id: null, actor_name: null, actor_type: null, number: null, sha: null, path: null,
    review_state: null, state: null, pr_number: null, created_at: null, payload: null,
    ...extra,
  }
}

/** Bitbucket's microsecond, offset-bearing timestamps as plain UTC ISO strings. @param {string | undefined} value */
function iso(value) {
  const ms = value ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * Record one failure on the result and in the log. Only a classified error's
 * own message is shown; anything else could carry transport text.
 *
 * @param {BitbucketRuntime} rt @param {CaptureResult} result @param {string} repo @param {unknown} err
 */
function fail(rt, result, repo, err) {
  const kind = /** @type {{ hypErrorKind?: string }} */ (err)?.hypErrorKind
  result.errors.push({ repo, error: kind && err instanceof Error ? err.message : 'Bitbucket: capture failed; check local state and retry' })
  rt.log.warn('bitbucket.capture_failed', {
    operation: 'bitbucket.capture',
    error_kind: kind ?? 'bitbucket_capture_failed',
    // Repository names stay out of telemetry; the slot says which stage failed.
    stage: repo.startsWith('(') ? repo : 'repository',
  })
}
