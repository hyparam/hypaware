// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { admit, runBitbucketCaptureTick } from '../../hypaware-core/plugins-workspace/bitbucket/src/capture.js'
import { createBitbucketClient } from '../../hypaware-core/plugins-workspace/bitbucket/src/client.js'
import { validateBitbucketConfig } from '../../hypaware-core/plugins-workspace/bitbucket/src/config.js'
import { MAX_BOUNDARY_IDS, cursorPath, readCursors, writeCursors } from '../../hypaware-core/plugins-workspace/bitbucket/src/cursors.js'
import { AUTHOR_UUID, EMAIL, HEAD_SHA, PR_SHA, PULL, REPO, REVIEWER_UUID, TOKEN, fakeBitbucketApi } from '../../hypaware-core/smoke/lib/bitbucket_fixture.js'

/** @import { BitbucketRuntime } from '../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

/**
 * A runtime over the real client and a hermetic API, with storage, graph, and
 * the session inventory faked.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ api?: ReturnType<typeof fakeBitbucketApi>, observed?: string[], config?: Record<string, unknown> }} [opts]
 */
function fixture(t, opts = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-bitbucket-capture-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const api = opts.api ?? fakeBitbucketApi()
  /** @type {Record<string, any>[]} */
  const rows = []
  /** @type {Array<{ body: string, attributes: Record<string, unknown> }>} */
  const logs = []
  const state = { projects: 0, projectFails: false, appendFails: false, listFails: false, revalidating: false, observed: opts.observed ?? [REPO] }
  const config = /** @type {any} */ (validateBitbucketConfig(opts.config)).config
  assert.ok(config)
  const env = { BITBUCKET_API_TOKEN: TOKEN, BITBUCKET_EMAIL: EMAIL }
  /** @param {string} body @param {Record<string, unknown>} attributes */
  const log = (body, attributes) => { logs.push({ body, attributes }) }
  const rt = /** @type {BitbucketRuntime} */ (/** @type {unknown} */ ({
    config, stateDir, env,
    log: { info: log, warn: log, error: log },
    storage: {
      cacheTablePath: () => 'test-table',
      async appendRows(_table, _columns, values) {
        if (state.appendFails) throw new Error('disk full')
        rows.push(...values)
      },
    },
    graph: {
      async project(dataset) {
        assert.equal(dataset, 'bitbucket_events')
        state.projects++
        if (state.projectFails) throw new Error('graph down')
        return { nodesWritten: 1, edgesWritten: 1 }
      },
    },
    observedRepos: {
      async list() {
        if (state.listFails) throw new Error('cache unreadable')
        return state.observed
      },
      lastKnown: () => state.observed,
      revalidationPending: () => state.revalidating,
    },
    // Reads the runtime's env at call time, so a test can swap the credential.
    clientFactory: (signal) => createBitbucketClient({ config, stateDir, env: rt.env, signal, fetchImpl: api.fetchImpl }),
  }))
  return { rt, api, rows, logs, state, stateDir }
}

/** @param {number} id @param {string} updated @param {Record<string, unknown>} [extra] */
const pull = (id, updated, extra = {}) => ({ ...PULL, id, updated_on: updated, comment_count: 0, participants: [], ...extra })
/** @param {Record<string, any>[]} rows @param {string} type */
const of = (rows, type) => rows.filter((r) => r.event_type === type)

// @ref LLP 0629#capture [tests]: one tick captures a repository whole and projects it
test('a tick captures pull requests, their sub-resources, and default-branch commits as structural rows', async (t) => {
  const f = fixture(t)
  const result = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual({ ...result, requests: undefined }, { repos: 1, visited: 1, events: 8, requests: undefined, pending: false, cancelled: false, errors: [] })
  assert.deepEqual(f.rows.map((r) => r.event_type), [
    'pull_request', 'review', 'pull_request_file', 'commit', 'pull_request_comment', 'commit', 'commit_file', 'commit_file',
  ])
  const [pr] = of(f.rows, 'pull_request')
  assert.deepEqual(pr, {
    event_id: 'pr:acme/widgets#7:2026-10-02T00:00:00.123456+00:00', event_type: 'pull_request', repo: REPO,
    actor_id: AUTHOR_UUID, actor_name: 'dev', actor_type: 'user', number: 7, sha: null, path: null,
    review_state: null, state: 'merged', pr_number: null, created_at: '2026-10-01T00:00:00.000Z', payload: { draft: false },
  })
  const [review] = of(f.rows, 'review')
  assert.equal(review.actor_id, REVIEWER_UUID)
  assert.equal(review.review_state, 'APPROVED')
  assert.equal(review.pr_number, 7)
  assert.equal(review.created_at, '2026-10-01T12:00:00.000Z')
  const [prCommit, branchCommit] = of(f.rows, 'commit')
  assert.deepEqual([prCommit.sha, prCommit.pr_number, prCommit.event_id], [PR_SHA, 7, `commit:${PR_SHA}:pr7`])
  assert.deepEqual([branchCommit.sha, branchCommit.pr_number, branchCommit.event_id], [HEAD_SHA, null, `commit:${HEAD_SHA}`])
  assert.deepEqual(of(f.rows, 'commit_file').map((r) => r.path), ['src/app.js', 'docs/old.md'])
  assert.equal(of(f.rows, 'pull_request_comment')[0].number, 7)
  assert.doesNotMatch(JSON.stringify(f.rows), /secret|example\.test/, 'no title, description, comment text, or commit email is stored')
  assert.equal(f.state.projects, 1)

  const cursors = readCursors(f.stateDir)
  assert.deepEqual(cursors.repos[REPO], { pulls: { since: PULL.updated_on, ids: [7] }, commits_head: HEAD_SHA })
  assert.equal(cursors.pending, false)
  assert.doesNotMatch(JSON.stringify(f.logs), new RegExp(`${TOKEN}|acme|widgets`), 'telemetry carries neither the credential nor a repository name')
})

test('an idle tick re-lists the watermark second, appends nothing, and skips projection', async (t) => {
  const f = fixture(t)
  await runBitbucketCaptureTick(f.rt)
  const before = f.rows.length
  f.api.calls.length = 0
  const idle = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual([idle.events, idle.pending, idle.errors.length], [0, false, 0])
  assert.equal(f.rows.length, before)
  assert.equal(f.state.projects, 1, 'an unchanged tick does no projection work')
  const listing = f.api.calls.find((u) => u.pathname.endsWith('/pullrequests'))
  assert.equal(listing?.searchParams.get('q'), 'updated_on >= 2026-10-02T00:00:00+00:00', 'the floor is the watermark truncated to its second')
  const commits = f.api.calls.find((u) => u.pathname.includes('/commits/'))
  assert.equal(commits?.searchParams.get('exclude'), HEAD_SHA, 'only ancestry newer than the captured head is walked')
  assert.equal(idle.requests, 3, 'one listing, one branch lookup, one commit walk')
})

test('an updated pull request is a new snapshot, and only what is newer than its watermark repeats', async (t) => {
  const f = fixture(t)
  await runBitbucketCaptureTick(f.rt)
  f.rows.length = 0
  f.api.state.pulls = [{
    ...PULL, state: 'DECLINED', updated_on: '2026-10-05T00:00:00.000000+00:00', comment_count: 2,
    participants: [...PULL.participants, { user: PULL.author, state: 'changes_requested', participated_on: '2026-10-04T00:00:00.000000+00:00' }],
  }]
  f.api.state.comments.push({ id: 92, created_on: '2026-10-04T10:00:00.000000+00:00', user: PULL.author })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.equal(result.errors.length, 0)
  assert.deepEqual(of(f.rows, 'pull_request').map((r) => [r.state, r.event_id]), [['declined', 'pr:acme/widgets#7:2026-10-05T00:00:00.000000+00:00']])
  assert.deepEqual(of(f.rows, 'review').map((r) => r.review_state), ['CHANGES_REQUESTED'], 'the approval predates the watermark and was captured with it')
  assert.deepEqual(of(f.rows, 'pull_request_comment').map((r) => r.event_id), ['comment:acme/widgets#7:92'])
  assert.equal(f.state.projects, 2)
})

// @ref LLP 0629#capture [tests]: keyset pages from the newest timestamp consumed; a tie run follows the continuation
test('pull requests page by keyset, and a run sharing one timestamp is neither skipped nor repeated', async (t) => {
  const tie = '2026-10-03T00:00:00.500000+00:00'
  const pulls = [
    pull(1, '2026-10-01T00:00:00.000000+00:00'),
    pull(2, '2026-10-02T00:00:00.000000+00:00'),
    pull(3, tie), pull(4, tie), pull(5, tie), pull(6, tie), pull(8, tie),
    pull(9, '2026-10-04T00:00:00.000000+00:00'),
  ]
  const f = fixture(t, { api: fakeBitbucketApi({ pulls, pageLen: 2, commits: [] }) })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.equal(result.errors.length, 0)
  assert.deepEqual(of(f.rows, 'pull_request').map((r) => r.number), [1, 2, 3, 4, 5, 6, 8, 9], 'each pull request exactly once, in order')
  const listings = f.api.calls.filter((u) => u.pathname.endsWith('/pullrequests'))
  assert.equal(listings[0].searchParams.get('q'), null)
  assert.equal(listings[1].searchParams.get('q'), 'updated_on >= 2026-10-02T00:00:00+00:00', 'the second page is a fresh query, not page=2 of the first')
  assert.equal(listings[1].searchParams.get('page'), null)
  assert.ok(listings.some((u) => u.searchParams.get('page') !== null), 'the tie run steps through the provider continuation')
  assert.deepEqual(readCursors(f.stateDir).repos[REPO].pulls, { since: '2026-10-04T00:00:00.000000+00:00', ids: [9] })

  // A pull request updated to exactly the watermark instant after it was read is new work.
  f.rows.length = 0
  f.api.state.pulls.push(pull(10, '2026-10-04T00:00:00.000000+00:00'))
  await runBitbucketCaptureTick(f.rt)
  assert.deepEqual(of(f.rows, 'pull_request').map((r) => r.number), [10])
  assert.deepEqual(readCursors(f.stateDir).repos[REPO].pulls?.ids, [9, 10])
})

test('admit refuses the watermark identities, keeps ties, and caps the boundary set', () => {
  const floor = { since: '2026-10-02T00:00:00.000000+00:00', ids: [2] }
  const items = /** @type {any[]} */ ([
    pull(1, '2026-10-01T23:59:59.999000+00:00'), pull(2, floor.since), pull(3, floor.since), pull(4, '2026-10-02T00:00:00.000900+00:00'),
  ])
  const same = admit(items, floor)
  assert.deepEqual(same.fresh.map((p) => p.id), [3, 4], 'older than the floor and already on it are refused; a sub-millisecond neighbor is a tie')
  assert.deepEqual(same.high, { since: floor.since, ids: [2, 3, 4] })
  assert.equal(same.advanced, false)
  const later = admit(/** @type {any[]} */ ([pull(5, '2026-10-03T00:00:00+00:00')]), floor)
  assert.deepEqual([later.fresh.length, later.high, later.advanced], [1, { since: '2026-10-03T00:00:00+00:00', ids: [5] }, true])
  assert.deepEqual(admit([], undefined), { fresh: [], high: undefined, advanced: false })
  const flood = admit(/** @type {any[]} */ (Array.from({ length: MAX_BOUNDARY_IDS + 5 }, (_, i) => pull(i + 1, floor.since))), undefined)
  assert.equal(flood.fresh.length, MAX_BOUNDARY_IDS + 5)
  assert.equal(flood.high?.ids.length, MAX_BOUNDARY_IDS, 'overflow degrades to a duplicate, never an unbounded sidecar')
})

// @ref LLP 0361#budget [tests]: the request budget splits a repository across ticks without losing or repeating a page
test('a budget-bound tick leaves durable work, and the next tick resumes it without repeating rows', async (t) => {
  const f = fixture(t)
  const first = await runBitbucketCaptureTick(f.rt, { requestLimit: 3 })
  assert.deepEqual([first.requests, first.pending, first.errors.length], [3, true, 0])
  const mid = readCursors(f.stateDir)
  assert.equal(mid.pending, true, 'the verdict is durable for a restarted daemon')
  assert.equal(mid.repos[REPO].pulls, undefined, 'the watermark does not publish while its sub-resources are outstanding')
  assert.equal(mid.repos[REPO].work?.pulls_high?.since, PULL.updated_on)
  assert.equal(mid.repos[REPO].work?.pull_tasks?.[0].phase, 'comments')

  const second = await runBitbucketCaptureTick({ ...f.rt })
  assert.deepEqual([second.pending, second.errors.length], [false, 0])
  assert.equal(f.rows.length, 8)
  assert.equal(new Set(f.rows.map((r) => r.event_id)).size, 8, 'no row is appended twice across the split')
  assert.equal(readCursors(f.stateDir).pending, false)
  assert.equal(readCursors(f.stateDir).repos[REPO].work, undefined)
})

test('repositories take turns under the budget, and ignore removes one before any request', async (t) => {
  const f = fixture(t, { observed: ['acme/widgets', 'acme/zeta', 'Acme/Widgets', 'not a repo'], config: { ignore: ['ACME/zeta'] } })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual([result.repos, result.visited, result.errors.length], [1, 1, 0])
  assert.ok(f.api.calls.every((u) => !u.pathname.includes('zeta')), 'an ignored repository is never fetched')

  const g = fixture(t, { observed: ['acme/widgets', 'acme/aaa'] })
  const starved = await runBitbucketCaptureTick(g.rt, { requestLimit: 1 })
  assert.deepEqual([starved.visited, starved.pending], [1, true])
  assert.equal(readCursors(g.stateDir).next_repo, 'acme/widgets', 'the rotation continues with the repository the budget did not reach')
})

test('a rewritten default-branch head restarts the commit walk once instead of failing forever', async (t) => {
  const f = fixture(t)
  await runBitbucketCaptureTick(f.rt)
  f.rows.length = 0
  const rewritten = 'c'.repeat(40)
  f.api.state.commits = [{ hash: rewritten, date: '2026-10-06T00:00:00+00:00', author: null }]
  const result = await runBitbucketCaptureTick(f.rt)
  assert.equal(result.errors.length, 0)
  assert.deepEqual(of(f.rows, 'commit').map((r) => r.sha), [rewritten])
  assert.equal(of(f.rows, 'commit')[0].actor_id, null, 'an author with no Bitbucket account is not an Actor')
  assert.equal(readCursors(f.stateDir).repos[REPO].commits_head, rewritten)
  assert.ok(f.logs.some((l) => l.body === 'bitbucket.commits_exclude_refused'))
})

test('a provider that ignores the exclusion costs one page, because the walk stops at the captured head', async (t) => {
  const older = ['d', 'e', 'f'].map((c) => ({ hash: c.repeat(40), date: '2026-09-01T00:00:00+00:00', author: null }))
  const f = fixture(t, { api: fakeBitbucketApi({ ignoreExclude: true, pageLen: 2, commits: [{ hash: HEAD_SHA, date: '2026-10-02T00:00:00+00:00', author: null }, ...older] }) })
  await runBitbucketCaptureTick(f.rt)
  assert.equal(of(f.rows, 'commit').filter((r) => r.pr_number === null).length, 4, 'the first walk takes the whole branch')
  f.rows.length = 0
  f.api.calls.length = 0
  const newer = 'c'.repeat(40)
  f.api.state.commits.unshift({ hash: newer, date: '2026-10-06T00:00:00+00:00', author: null })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.equal(result.errors.length, 0)
  assert.deepEqual(of(f.rows, 'commit').map((r) => r.sha), [newer], 'history below the captured head is not re-appended')
  assert.equal(f.api.calls.filter((u) => u.pathname.includes('/commits/')).length, 1, 'and its pages are not walked')
  assert.equal(readCursors(f.stateDir).repos[REPO].commits_head, newer)
})

test('a vanished sub-resource is skipped, and an empty repository completes', async (t) => {
  const api = fakeBitbucketApi({ mainbranch: null })
  const original = api.fetchImpl
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => (String(input).includes('/pullrequests/7/commits') ? new Response('{}', { status: 404 }) : original(input, init))
  const f = fixture(t, { api: { ...api, fetchImpl } })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual([result.pending, result.errors.length], [false, 0])
  assert.deepEqual(f.rows.map((r) => r.event_type), ['pull_request', 'review', 'pull_request_file', 'pull_request_comment'])
  assert.ok(f.logs.some((l) => l.body === 'bitbucket.subresource_unavailable' && l.attributes.resource === 'pull_request_commits'))
  assert.equal(readCursors(f.stateDir).repos[REPO].work, undefined)
})

// @ref LLP 0629#capture [tests]: a failed append leaves the page re-listable and the cursor where it was
test('a failed append advances nothing, and the retry appends the page once', async (t) => {
  const f = fixture(t)
  f.state.appendFails = true
  const failed = await runBitbucketCaptureTick(f.rt)
  assert.equal(failed.errors.length, 1)
  assert.equal(failed.errors[0].repo, REPO)
  assert.equal(failed.errors[0].error, 'Bitbucket: capture failed; check local state and retry', 'an unclassified cause is not echoed')
  assert.equal(failed.pending, false, 'a failure is not bounded backlog')
  assert.equal(readCursors(f.stateDir).repos[REPO]?.pulls, undefined)
  assert.equal(f.rows.length, 0)
  f.state.appendFails = false
  const retried = await runBitbucketCaptureTick(f.rt)
  assert.equal(retried.errors.length, 0)
  assert.equal(f.rows.length, 8)
})

test('a capture that finds the cursors moved by another process yields instead of interleaving', async (t) => {
  const api = fakeBitbucketApi()
  const original = api.fetchImpl
  /** @type {string | undefined} */
  let stateDir
  let interfered = false
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    if (!interfered && String(input).includes('/diffstat')) {
      interfered = true
      writeCursors(/** @type {string} */ (stateDir), readCursors(/** @type {string} */ (stateDir)))
    }
    return original(input, init)
  }
  const f = fixture(t, { api: { ...api, fetchImpl } })
  stateDir = f.stateDir
  const result = await runBitbucketCaptureTick(f.rt)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].error, /another capture is advancing the cursors/)
  assert.deepEqual(f.rows.map((r) => r.event_type), ['pull_request', 'review'], 'the page committed before the other writer stays; nothing after it lands')
  assert.equal(f.state.projects, 1, 'rows that did land still project')
})

test('a rejected credential or a missing one stops the tick at the first repository', async (t) => {
  const f = fixture(t, { observed: ['acme/widgets', 'acme/zeta'] })
  f.rt.env = {}
  const missing = await runBitbucketCaptureTick(f.rt)
  // Nothing was sent, so no request is reported.
  assert.deepEqual([missing.visited, missing.errors.length, missing.requests], [1, 1, 0])
  assert.match(missing.errors[0].error, /hyp bitbucket login/)
  assert.equal(f.api.calls.length, 0)
  f.rt.env = { BITBUCKET_API_TOKEN: 'wrong-token' }
  const rejected = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual([rejected.visited, rejected.errors.length], [1, 1])
  assert.match(rejected.errors[0].error, /HTTP 401/)
  assert.doesNotMatch(JSON.stringify(rejected.errors), /wrong-token/)

  // An empty inventory needs no credential at all, and is not an error.
  const idle = fixture(t, { observed: [] })
  idle.rt.env = {}
  const nothing = await runBitbucketCaptureTick(idle.rt)
  assert.deepEqual([nothing.repos, nothing.errors.length, nothing.pending], [0, 0, false])
  assert.equal(fs.existsSync(cursorPath(idle.stateDir)), false, 'an idle tick over nothing writes nothing')
})

test('a response that points off the API origin still counts the request it answered', async (t) => {
  const real = fakeBitbucketApi()
  /** @type {string[]} */
  const calls = []
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    calls.push(String(input))
    // The first request is answered with a continuation on another host.
    if (calls.length === 1) return Response.json({ values: [], next: 'https://evil.test/2.0/x' })
    return real.fetchImpl(input, init)
  }
  const f = fixture(t, { api: /** @type {any} */ ({ ...real, calls, fetchImpl }) })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.match(result.errors[0]?.error ?? '', /continuation URL refused/)
  assert.equal(calls.length, 1, 'the refused continuation is never requested')
  assert.equal(result.requests, 1, 'the request that was sent is counted')
})

test('one unreachable repository does not stop the rest of the tick', async (t) => {
  const f = fixture(t, { observed: ['acme/gone', 'acme/widgets'] })
  const result = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual(result.errors.map((e) => e.repo), ['acme/gone'])
  assert.match(result.errors[0].error, /HTTP 404/)
  assert.equal(result.visited, 2)
  assert.equal(f.rows.length, 8)
})

// @ref LLP 0629#scope [tests]: a named backfill is authorized for its run; ignore still wins
test('backfill restarts history, resumes its own continuation, and may name a repository without session evidence', async (t) => {
  const f = fixture(t, { observed: [] })
  const named = await runBitbucketCaptureTick(f.rt, { mode: 'backfill', only: [REPO], requestLimit: 4 })
  assert.deepEqual([named.repos, named.pending, named.errors.length], [1, true, 0])
  assert.equal(readCursors(f.stateDir).repos[REPO].work?.mode, 'backfill')
  assert.equal(readCursors(f.stateDir).next_repo, undefined, 'a narrowed run does not move the inventory rotation')
  const resumed = await runBitbucketCaptureTick(f.rt, { mode: 'backfill', only: [REPO] })
  assert.deepEqual([resumed.pending, resumed.errors.length], [false, 0])
  assert.equal(f.rows.length, 8, 'the second run resumed rather than starting over')

  const again = await runBitbucketCaptureTick(f.rt, { mode: 'backfill', only: [REPO] })
  assert.equal(again.events, 8, 'a repeat backfill re-appends by design (LLP 0374)')
  assert.equal(f.api.calls.filter((u) => u.pathname.includes('/commits/')).at(-1)?.searchParams.get('exclude'), null)

  const ignored = fixture(t, { observed: [], config: { ignore: [REPO] } })
  const refused = await runBitbucketCaptureTick(ignored.rt, { mode: 'backfill', only: [REPO] })
  assert.deepEqual([refused.repos, refused.events, ignored.api.calls.length], [0, 0, 0])
})

test('an unresolved inventory is reported and keeps the recorded backlog verdict', async (t) => {
  const f = fixture(t)
  await runBitbucketCaptureTick(f.rt, { requestLimit: 2 })
  f.state.listFails = true
  const failed = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual(failed.errors.map((e) => e.repo), ['(inventory)'])
  assert.equal(failed.pending, true)
  assert.equal(readCursors(f.stateDir).pending, true)
  f.state.listFails = false
  f.state.revalidating = true
  const revalidating = await runBitbucketCaptureTick(f.rt)
  assert.equal(revalidating.pending, true, 'unfinished withholding revalidation is bounded work remaining')
})

// @ref LLP 0392#retry [tests]: projection catches up on the first tick and stays due after a failure
test('projection retries after a failure even when the next tick appends nothing', async (t) => {
  const f = fixture(t)
  f.state.projectFails = true
  const failed = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual(failed.errors.map((e) => e.repo), ['(graph)'])
  assert.equal(readCursors(f.stateDir).repos[REPO].commits_head, HEAD_SHA, 'capture progress is not rolled back')
  f.state.projectFails = false
  const retried = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual([retried.events, retried.errors.length, f.state.projects], [0, 0, 2])
  await runBitbucketCaptureTick(f.rt)
  assert.equal(f.state.projects, 2)
})

test('a stop ends the tick without projecting, and what landed stays committed', async (t) => {
  const api = fakeBitbucketApi()
  const original = api.fetchImpl
  const stop = new AbortController()
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    if (String(input).includes('/pullrequests/7/commits')) stop.abort()
    return original(input, init)
  }
  const f = fixture(t, { api: { ...api, fetchImpl } })
  const result = await runBitbucketCaptureTick(f.rt, { signal: stop.signal })
  assert.deepEqual([result.cancelled, result.errors.length, f.state.projects], [true, 0, 0])
  assert.deepEqual(f.rows.map((r) => r.event_type), ['pull_request', 'review', 'pull_request_file'])
  const resumed = await runBitbucketCaptureTick(f.rt)
  assert.equal(resumed.errors.length, 0)
  assert.equal(new Set(f.rows.map((r) => r.event_id)).size, 8)
  assert.equal(f.rows.length, 8)
})

test('an unreadable cursor sidecar is an error, not a silent re-import', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(cursorPath(f.stateDir), '{ not json')
  const result = await runBitbucketCaptureTick(f.rt)
  assert.deepEqual(result.errors.map((e) => e.repo), ['(cursors)'])
  assert.match(result.errors[0].error, /repair or remove bitbucket-cursors\.json/)
  assert.equal(f.api.calls.length, 0)
  // A hand-edited sidecar keeps only what validates; a foreign continuation is refused at use.
  fs.writeFileSync(cursorPath(f.stateDir), JSON.stringify({ version: 1, generation: 'g', repos: {
    'Acme/Widgets': { pulls: { since: 'never', ids: [1] }, commits_head: 'short', work: { mode: 'poll', phase: 'pulls', page: 'https://evil.test/2.0/x', pull_tasks: [{ id: -1, phase: 'files' }] } },
    'not a repo': {},
  } }))
  assert.deepEqual(readCursors(f.stateDir).repos, { [REPO]: { work: { mode: 'poll', phase: 'pulls', page: 'https://evil.test/2.0/x', pull_tasks: [] } } })
  const refused = await runBitbucketCaptureTick(f.rt)
  assert.match(refused.errors[0].error, /continuation URL refused/)
  assert.equal(f.api.calls.length, 0, 'the credential never reaches a host the sidecar chose')
})
