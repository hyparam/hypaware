// @ts-check

export const REPO = 'acme/widgets'
export const TOKEN = 'hermetic-bitbucket-token'
export const EMAIL = 'dev@example.test'
export const AUTHOR_UUID = '11111111-1111-4111-8111-111111111111'
export const REVIEWER_UUID = '22222222-2222-4222-8222-222222222222'
export const HEAD_SHA = 'a'.repeat(40)
export const PR_SHA = 'b'.repeat(40)

const AUTHOR = { uuid: `{${AUTHOR_UUID}}`, nickname: 'dev', type: 'user' }
const REVIEWER = { uuid: `{${REVIEWER_UUID.toUpperCase()}}`, nickname: 'reviewer', type: 'user' }

/** One merged pull request with an approval and a comment, as the listing returns it. */
export const PULL = {
  id: 7, state: 'MERGED', draft: false, comment_count: 1, author: AUTHOR,
  created_on: '2026-10-01T00:00:00.000000+00:00', updated_on: '2026-10-02T00:00:00.123456+00:00',
  // Content the collector must never store, present so a test can prove it.
  title: 'secret title', description: 'secret description',
  participants: [
    { user: REVIEWER, role: 'REVIEWER', approved: true, state: 'approved', participated_on: '2026-10-01T12:00:00.000000+00:00' },
    { user: AUTHOR, role: 'PARTICIPANT', approved: false, state: null, participated_on: null },
  ],
}

/**
 * A hermetic Bitbucket Cloud 2.0 API: enough of the listing, filter,
 * pagination, and redirect behavior for the real client to run against it.
 *
 * @param {{ pulls?: any[], commits?: any[], prCommits?: any[], comments?: any[], mainbranch?: string | null, pageLen?: number, ignoreExclude?: boolean }} [opts]
 */
export function fakeBitbucketApi(opts = {}) {
  /** @type {URL[]} */
  const calls = []
  const state = {
    pulls: opts.pulls ?? [PULL],
    commits: opts.commits ?? [{ hash: HEAD_SHA, date: '2026-10-02T00:00:00+00:00', author: { raw: 'Dev <dev@example.test>', user: AUTHOR } }],
    prCommits: opts.prCommits ?? [{ hash: PR_SHA, date: '2026-10-01T06:00:00+00:00', author: { raw: 'Dev <dev@example.test>', user: AUTHOR } }],
    comments: opts.comments ?? [{ id: 91, created_on: '2026-10-01T18:00:00.000000+00:00', deleted: false, content: { raw: 'secret comment' }, user: REVIEWER }],
  }
  const basic = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`

  /** @param {URL} url @param {any[]} values */
  function paged(url, values) {
    const len = opts.pageLen ?? (Number(url.searchParams.get('pagelen')) || 10)
    const page = Number(url.searchParams.get('page')) || 1
    const slice = values.slice((page - 1) * len, page * len)
    const body = { pagelen: len, page, values: slice }
    if (page * len < values.length) {
      const next = new URL(url)
      next.searchParams.set('page', String(page + 1))
      Object.assign(body, { next: next.href })
    }
    return Response.json(body)
  }

  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'https://api.bitbucket.org') throw new Error('unexpected external request')
    calls.push(url)
    const auth = new Headers(init?.headers).get('Authorization')
    if (auth !== basic && auth !== `Bearer ${TOKEN}`) return new Response('{"error":"secret body"}', { status: 401 })
    const path = url.pathname.replace(/^\/2\.0/, '')
    if (path === '/user') {
      return auth === basic ? Response.json({ uuid: `{${AUTHOR_UUID}}`, nickname: 'dev', display_name: 'Dev Eloper' }) : new Response('{}', { status: 403 })
    }
    const repo = `/repositories/${REPO}`
    if (!path.startsWith(repo)) return new Response('{}', { status: 404 })
    const rest = path.slice(repo.length)
    if (rest === '') return Response.json({ mainbranch: opts.mainbranch === null ? null : { name: opts.mainbranch ?? 'main' } })
    if (rest === '/pullrequests') {
      const q = /^updated_on >= (\S+)$/.exec(url.searchParams.get('q') ?? '')
      const floor = q ? Date.parse(q[1]) : -Infinity
      if (q && !Number.isFinite(floor)) return new Response('{}', { status: 400 })
      const values = state.pulls.filter((pr) => Date.parse(pr.updated_on) >= floor)
        .sort((a, b) => Date.parse(a.updated_on) - Date.parse(b.updated_on) || a.id - b.id)
      return paged(url, values)
    }
    const pr = /^\/pullrequests\/(\d+)\/(diffstat|commits|comments)$/.exec(rest)
    if (pr) {
      if (pr[2] === 'diffstat') {
        // The real endpoint answers with a redirect to the repository diffstat.
        const to = new URL(`${url.origin}/2.0${repo}/diffstat/${REPO}:${PR_SHA.slice(0, 12)}..${HEAD_SHA.slice(0, 12)}`)
        to.search = url.search
        to.searchParams.set('from_pullrequest_id', pr[1])
        return new Response(null, { status: 302, headers: { location: to.href } })
      }
      return paged(url, pr[2] === 'commits' ? state.prCommits : state.comments)
    }
    if (rest.startsWith('/commits/')) {
      const exclude = opts.ignoreExclude ? null : url.searchParams.get('exclude')
      if (exclude && !state.commits.some((c) => c.hash === exclude)) return new Response('{}', { status: 404 })
      const at = exclude ? state.commits.findIndex((c) => c.hash === exclude) : state.commits.length
      return paged(url, state.commits.slice(0, at))
    }
    if (rest.startsWith('/diffstat/')) {
      const spec = decodeURIComponent(rest.slice('/diffstat/'.length))
      return paged(url, spec.includes('..')
        ? [{ status: 'modified', old: { path: 'src/app.js' }, new: { path: 'src/app.js' } }]
        : [{ status: 'modified', old: { path: 'src/app.js' }, new: { path: 'src/app.js' } }, { status: 'removed', old: { path: 'docs/old.md' }, new: null }])
    }
    return new Response('{}', { status: 404 })
  }
  return { calls, fetchImpl, state }
}
