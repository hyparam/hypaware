// @ts-check

import assert from 'node:assert/strict'
import test from 'node:test'

import { createBitbucketClient } from '../../hypaware-core/plugins-workspace/bitbucket/src/client.js'
import { validateBitbucketConfig } from '../../hypaware-core/plugins-workspace/bitbucket/src/config.js'
import { bitbucketJson, pinnedUrl } from '../../hypaware-core/plugins-workspace/bitbucket/src/http.js'
import { AUTHOR_UUID, EMAIL, HEAD_SHA, PR_SHA, REPO, REVIEWER_UUID, TOKEN, fakeBitbucketApi } from '../../hypaware-core/smoke/lib/bitbucket_fixture.js'

const config = /** @type {any} */ (validateBitbucketConfig(undefined)).config
const env = { BITBUCKET_API_TOKEN: TOKEN, BITBUCKET_EMAIL: EMAIL }

/** @param {ReturnType<typeof fakeBitbucketApi>} api @param {NodeJS.ProcessEnv} [environment] */
const client = (api, environment = env) => createBitbucketClient({ config, stateDir: '/nonexistent', env: environment, fetchImpl: api.fetchImpl })

// @ref LLP 0616#capture [tests]: listings ask for named structural fields, and what is parsed carries no content
test('listings request named fields only and parse into structural records', async () => {
  const api = fakeBitbucketApi()
  const c = client(api)
  const pulls = await c.pullRequestsPage(REPO, undefined)
  assert.equal(pulls.next, null)
  assert.deepEqual(pulls.items, [{
    id: 7, state: 'MERGED', draft: false, comment_count: 1,
    created_on: '2026-10-01T00:00:00.000000+00:00', updated_on: '2026-10-02T00:00:00.123456+00:00',
    author: { uuid: AUTHOR_UUID, nickname: 'dev', type: 'user' },
    // The approving reviewer only: a participant with no verdict is not a review.
    participants: [{ user: { uuid: REVIEWER_UUID, nickname: 'reviewer', type: 'user' }, state: 'APPROVED', participated_on: '2026-10-01T12:00:00.000000+00:00' }],
  }])
  assert.doesNotMatch(JSON.stringify(pulls.items), /secret/)
  assert.deepEqual((await c.pullRequestCommitsPage(REPO, 7)).items, [{ hash: PR_SHA, date: '2026-10-01T06:00:00+00:00', author: { uuid: AUTHOR_UUID, nickname: 'dev', type: 'user' } }])
  assert.deepEqual((await c.pullRequestCommentsPage(REPO, 7)).items, [{ id: 91, created_on: '2026-10-01T18:00:00.000000+00:00', user: { uuid: REVIEWER_UUID, nickname: 'reviewer', type: 'user' } }])
  assert.deepEqual((await c.commitFilesPage(REPO, HEAD_SHA)).items, ['src/app.js', 'docs/old.md'], 'a removed file keeps its old path')
  assert.equal(await c.mainBranch(REPO), 'main')

  for (const url of api.calls) {
    const requested = url.searchParams.get('fields') ?? ''
    assert.ok(requested.length > 0, `${url.pathname} names its fields`)
    for (const content of ['title', 'description', 'summary', 'content', 'message', 'rendered', 'raw']) {
      assert.ok(!requested.split(',').some((f) => f.split('.').includes(content)), `${url.pathname} never asks for ${content}`)
    }
  }
  const listing = api.calls[0]
  assert.deepEqual(listing.searchParams.getAll('state'), ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'])
  assert.equal(listing.searchParams.get('sort'), 'updated_on')
  assert.equal(listing.searchParams.get('q'), null, 'a first listing has no floor')
})

test('the watermark floor and the commit exclusion reach the provider', async () => {
  const api = fakeBitbucketApi()
  const c = client(api)
  assert.equal((await c.pullRequestsPage(REPO, '2026-10-02T00:00:00+00:00')).items.length, 1, 'inclusive of the floor second')
  assert.equal(api.calls.at(-1)?.searchParams.get('q'), 'updated_on >= 2026-10-02T00:00:00+00:00')
  assert.equal((await c.pullRequestsPage(REPO, '2026-10-02T00:00:01+00:00')).items.length, 0)
  assert.equal((await c.commitsPage(REPO, 'feature/x', undefined)).items.length, 1)
  assert.match(api.calls.at(-1)?.pathname ?? '', /\/commits\/feature%2Fx$/, 'a branch name is one path segment')
  assert.deepEqual((await c.commitsPage(REPO, 'main', HEAD_SHA)).items, [], 'nothing is newer than the captured head')
})

test('the pull request diffstat redirect is followed once, to the API origin only', async () => {
  const api = fakeBitbucketApi()
  assert.deepEqual((await client(api).pullRequestFilesPage(REPO, 7)).items, ['src/app.js'])
  assert.equal(api.calls.length, 2)
  assert.equal(api.calls[1].searchParams.get('from_pullrequest_id'), '7')

  let requests = 0
  /** @type {typeof fetch} */
  const elsewhere = async () => {
    requests++
    return new Response(null, { status: 302, headers: { location: 'https://evil.test/2.0/steal' } })
  }
  await assert.rejects(bitbucketJson('/user', 'Bearer x', { fetchImpl: elsewhere }), { hypErrorKind: 'bitbucket_foreign_origin' })
  assert.equal(requests, 1, 'the credential is never sent to the redirect target')
  /** @type {typeof fetch} */
  const loop = async () => {
    requests++
    return new Response(null, { status: 302, headers: { location: 'https://api.bitbucket.org/2.0/user' } })
  }
  requests = 0
  await assert.rejects(bitbucketJson('/user', 'Bearer x', { fetchImpl: loop }), { hypErrorKind: 'bitbucket_api_error', status: 302 })
  assert.equal(requests, 2)
})

test('a continuation that does not address the API is refused before any request', async () => {
  for (const url of [
    'https://evil.test/2.0/repositories/a/b/pullrequests?page=2',
    'http://api.bitbucket.org/2.0/repositories/a/b/pullrequests?page=2',
    'https://user:pass@api.bitbucket.org/2.0/repositories/a/b',
    'https://api.bitbucket.org.evil.test/2.0/x',
    'https://api.bitbucket.org/1.0/x',
    'https://api.bitbucket.org/2.0/../internal',
    'blob:https://api.bitbucket.org/2.0/x',
    '@evil.test/x',
  ]) assert.throws(() => pinnedUrl(url), { hypErrorKind: 'bitbucket_foreign_origin' }, url)
  assert.equal(pinnedUrl('/user'), 'https://api.bitbucket.org/2.0/user')
  assert.equal(pinnedUrl('https://api.bitbucket.org/2.0/repositories/a/b/pullrequests?page=2'), 'https://api.bitbucket.org/2.0/repositories/a/b/pullrequests?page=2')

  const api = fakeBitbucketApi()
  await assert.rejects(client(api).pullRequestsPage(REPO, undefined, 'https://evil.test/2.0/x'), { hypErrorKind: 'bitbucket_foreign_origin' })
  assert.equal(api.calls.length, 0)
  // A provider that answers with a foreign `next` is refused where the page is produced.
  /** @type {typeof fetch} */
  const poisoned = async () => Response.json({ values: [], next: 'https://evil.test/2.0/x' })
  await assert.rejects(createBitbucketClient({ config, stateDir: '/nonexistent', env, fetchImpl: poisoned }).pullRequestsPage(REPO, undefined), { hypErrorKind: 'bitbucket_foreign_origin' })
})

test('credentials choose their scheme, and failures never echo a body, a query, or a token', async () => {
  const api = fakeBitbucketApi()
  assert.deepEqual(await client(api).identity(), { uuid: AUTHOR_UUID, nickname: 'dev' })
  assert.equal(await client(api, { BITBUCKET_API_TOKEN: TOKEN }).identity(), null, 'an access token authenticates but has no user')
  assert.equal((await client(api, { BITBUCKET_API_TOKEN: TOKEN }).pullRequestsPage(REPO, undefined)).items.length, 1)

  const rejected = await client(api, { BITBUCKET_API_TOKEN: 'wrong-token', BITBUCKET_EMAIL: EMAIL }).pullRequestsPage(REPO, undefined).catch((e) => e)
  assert.equal(rejected.hypErrorKind, 'bitbucket_api_error')
  assert.equal(rejected.status, 401)
  assert.match(rejected.message, /HTTP 401 for GET \/2\.0\/repositories\/acme\/widgets\/pullrequests; .*hyp bitbucket login/)
  assert.doesNotMatch(rejected.message, /secret body|wrong-token|fields=|\?/)

  await assert.rejects(client(api, {}).pullRequestsPage(REPO, undefined), { hypErrorKind: 'bitbucket_auth_required' })
  /** @type {typeof fetch} */
  const limited = async () => new Response('slow down', { status: 429 })
  await assert.rejects(bitbucketJson('/user', 'Bearer x', { fetchImpl: limited }), { hypErrorKind: 'bitbucket_rate_limited', status: 429 })
  /** @type {typeof fetch} */
  const broken = async () => { throw new Error('getaddrinfo ENOTFOUND secret-proxy.internal') }
  const network = await bitbucketJson('/user', 'Bearer x', { fetchImpl: broken }).catch((e) => e)
  assert.equal(network.hypErrorKind, 'bitbucket_network')
  assert.doesNotMatch(network.message, /secret-proxy/)
  /** @type {typeof fetch} */
  const huge = async () => new Response(new Uint8Array(9 * 1024 * 1024))
  await assert.rejects(bitbucketJson('/user', 'Bearer x', { fetchImpl: huge }), { hypErrorKind: 'bitbucket_response' })
  const stopped = new AbortController()
  stopped.abort()
  await assert.rejects(bitbucketJson('/user', 'Bearer x', { fetchImpl: api.fetchImpl, signal: stopped.signal }), { hypErrorKind: 'bitbucket_cancelled' })
})

test('malformed provider records are dropped, not trusted', async () => {
  /** @type {typeof fetch} */
  const fetchImpl = async () => Response.json({ values: [
    null, 'x', { id: 0, updated_on: '2026-10-02T00:00:00+00:00' }, { id: 5 }, { id: 6, updated_on: 'not a date' },
    { id: 8, updated_on: '2026-10-02T00:00:00+00:00', author: { uuid: 'not-a-uuid' }, comment_count: -3, participants: [{ user: null, state: 'approved' }, { user: { uuid: `{${AUTHOR_UUID}}` }, state: 'weird' }] },
  ] })
  const page = await createBitbucketClient({ config, stateDir: '/nonexistent', env, fetchImpl }).pullRequestsPage(REPO, undefined)
  assert.deepEqual(page.items, [{ id: 8, draft: false, updated_on: '2026-10-02T00:00:00+00:00', comment_count: 0, author: null, participants: [] }])
  /** @type {typeof fetch} */
  const commits = async () => Response.json({ values: [{ hash: 'abc123' }, { hash: 'A'.repeat(40) }, { hash: 7 }] })
  assert.deepEqual((await createBitbucketClient({ config, stateDir: '/nonexistent', env, fetchImpl: commits }).commitsPage(REPO, 'main', undefined)).items, [{ hash: 'a'.repeat(40), author: null }])
  /** @type {typeof fetch} */
  const comments = async () => Response.json({ values: [{ id: 1, deleted: true }, { id: 2 }] })
  assert.deepEqual((await createBitbucketClient({ config, stateDir: '/nonexistent', env, fetchImpl: comments }).pullRequestCommentsPage(REPO, 7)).items, [{ id: 2, user: null }])
})
