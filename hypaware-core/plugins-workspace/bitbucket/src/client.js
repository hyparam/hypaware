// @ts-check

import { bitbucketAuthorization, bitbucketIdentity } from './auth.js'
import { bitbucketJson, pinnedUrl } from './http.js'
import { accountId } from './keys.js'

/** @import { BitbucketActor, BitbucketClient, BitbucketComment, BitbucketCommit, BitbucketConfig, BitbucketPage, BitbucketParticipant, BitbucketPull, RequestOptions } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

/** The pull request listing's documented maximum page size. */
export const PAGE_LEN = 50

const ACTOR = 'uuid,nickname,type'
/** @param {string} prefix @param {string} names */
const fields = (prefix, names) => names.split(',').map((name) => `${prefix}.${name}`).join(',')

// Named fields only: titles, descriptions, comment text, and rendered markup
// are never requested, so content stays in Bitbucket (LLP 0629#capture).
const PULL_FIELDS = `next,${fields('values', 'id,state,draft,created_on,updated_on,comment_count')},${fields('values.author', ACTOR)},` +
  `${fields('values.participants', 'state,approved,participated_on')},${fields('values.participants.user', ACTOR)}`
const COMMIT_FIELDS = `next,values.hash,values.date,${fields('values.author.user', ACTOR)}`
const COMMENT_FIELDS = `next,values.id,values.created_on,values.deleted,${fields('values.user', ACTOR)}`
const DIFFSTAT_FIELDS = 'next,values.old.path,values.new.path'

/**
 * Thin Bitbucket Cloud REST client. Every call returns one normalized page so
 * capture owns the durable work cursor, and every continuation is pinned to
 * the API origin where it is produced, before it can be persisted.
 *
 * @param {{ config: BitbucketConfig, stateDir: string, env: NodeJS.ProcessEnv, baseUrl?: string } & RequestOptions} opts
 * @returns {BitbucketClient}
 */
export function createBitbucketClient(opts) {
  const authorization = () => bitbucketAuthorization(opts.stateDir, opts.config, opts.env)

  /**
   * @template T
   * @param {string} pathOrUrl
   * @param {(row: Record<string, any>) => T | null} project
   * @returns {Promise<BitbucketPage<T>>}
   */
  async function page(pathOrUrl, project) {
    // Pin before the credential is resolved: a refused continuation must not
    // materialize it at all.
    const url = pinnedUrl(pathOrUrl, opts.baseUrl)
    const data = await bitbucketJson(url, authorization(), opts)
    /** @type {T[]} */
    const items = []
    if (Array.isArray(data.values)) {
      for (const raw of data.values) {
        const item = raw && typeof raw === 'object' ? project(raw) : null
        if (item !== null) items.push(item)
      }
    }
    const next = typeof data.next === 'string' && data.next !== '' ? pinnedUrl(data.next, opts.baseUrl) : null
    return { items, next }
  }

  /** @param {string} repo  a validated `workspace/repo` slug */
  const base = (repo) => `/repositories/${repo.split('/').map(encodeURIComponent).join('/')}`

  return {
    identity: async () => bitbucketIdentity(authorization(), opts),

    async mainBranch(repo) {
      const data = await bitbucketJson(`${base(repo)}?fields=mainbranch.name`, authorization(), opts)
      const name = data.mainbranch?.name
      return typeof name === 'string' && name !== '' ? name : null
    },

    // Ascending by `updated_on` from an inclusive floor. The floor is sent at
    // whole-second precision; capture compares at full precision.
    pullRequestsPage(repo, since, next) {
      const q = since ? `&q=${encodeURIComponent(`updated_on >= ${since}`)}` : ''
      return page(next ?? `${base(repo)}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED` +
        `&sort=updated_on&pagelen=${PAGE_LEN}${q}&fields=${encodeURIComponent(PULL_FIELDS)}`, pullOf)
    },

    pullRequestFilesPage(repo, id, next) {
      return page(next ?? `${base(repo)}/pullrequests/${id}/diffstat?fields=${encodeURIComponent(DIFFSTAT_FIELDS)}`, pathOf)
    },

    pullRequestCommitsPage(repo, id, next) {
      return page(next ?? `${base(repo)}/pullrequests/${id}/commits?pagelen=${PAGE_LEN}&fields=${encodeURIComponent(COMMIT_FIELDS)}`, commitOf)
    },

    pullRequestCommentsPage(repo, id, next) {
      return page(next ?? `${base(repo)}/pullrequests/${id}/comments?pagelen=${PAGE_LEN}&fields=${encodeURIComponent(COMMENT_FIELDS)}`, commentOf)
    },

    // No time filter exists for commits. `exclude` asks the provider to drop
    // everything reachable from the head already captured; capture does not
    // rely on it being honored (LLP 0629#capture).
    commitsPage(repo, branch, exclude, next) {
      const ex = exclude ? `&exclude=${encodeURIComponent(exclude)}` : ''
      return page(next ?? `${base(repo)}/commits/${encodeURIComponent(branch)}?pagelen=${PAGE_LEN}${ex}&fields=${encodeURIComponent(COMMIT_FIELDS)}`, commitOf)
    },

    commitFilesPage(repo, sha, next) {
      return page(next ?? `${base(repo)}/diffstat/${encodeURIComponent(sha)}?fields=${encodeURIComponent(DIFFSTAT_FIELDS)}`, pathOf)
    },
  }
}

/** @param {unknown} value @returns {string | undefined} */
function text(value) {
  return typeof value === 'string' && value !== '' && value.length <= 4096 ? value : undefined
}

/** @param {unknown} value @returns {string | undefined} */
function time(value) {
  const s = text(value)
  return s && s.length <= 40 && Number.isFinite(Date.parse(s)) ? s : undefined
}

/** @param {unknown} value @returns {BitbucketActor | null} */
function actorOf(value) {
  if (!value || typeof value !== 'object') return null
  const row = /** @type {Record<string, unknown>} */ (value)
  const uuid = accountId(row.uuid)
  if (!uuid) return null
  const nickname = text(row.nickname)?.slice(0, 120)
  const type = text(row.type)?.slice(0, 40)
  return { uuid, ...(nickname ? { nickname } : {}), ...(type ? { type } : {}) }
}

/** @param {Record<string, any>} row @returns {BitbucketPull | null} */
function pullOf(row) {
  const updated = time(row.updated_on)
  if (!Number.isSafeInteger(row.id) || row.id <= 0 || !updated) return null
  /** @type {BitbucketParticipant[]} */
  const participants = []
  for (const p of Array.isArray(row.participants) ? row.participants : []) {
    const user = actorOf(p?.user)
    const state = p?.state === 'changes_requested' ? 'CHANGES_REQUESTED' : p?.state === 'approved' || p?.approved === true ? 'APPROVED' : null
    if (!user || !state) continue
    const at = time(p.participated_on)
    participants.push({ user, state, ...(at ? { participated_on: at } : {}) })
  }
  const state = text(row.state)?.slice(0, 40)
  const created = time(row.created_on)
  return {
    id: row.id,
    ...(state ? { state } : {}),
    draft: row.draft === true,
    ...(created ? { created_on: created } : {}),
    updated_on: updated,
    comment_count: Number.isSafeInteger(row.comment_count) && row.comment_count > 0 ? row.comment_count : 0,
    author: actorOf(row.author),
    participants,
  }
}

/** @param {Record<string, any>} row @returns {BitbucketCommit | null} */
function commitOf(row) {
  const hash = text(row.hash)
  if (!hash || !/^[0-9a-f]{40}$/i.test(hash)) return null
  const date = time(row.date)
  return { hash: hash.toLowerCase(), ...(date ? { date } : {}), author: actorOf(row.author?.user) }
}

/** @param {Record<string, any>} row @returns {BitbucketComment | null} */
function commentOf(row) {
  if (!Number.isSafeInteger(row.id) || row.id <= 0 || row.deleted === true) return null
  const created = time(row.created_on)
  return { id: row.id, ...(created ? { created_on: created } : {}), user: actorOf(row.user) }
}

/** A diffstat entry's path: where the file is now, or where it was when removed. @param {Record<string, any>} row @returns {string | null} */
function pathOf(row) {
  return text(row.new?.path) ?? text(row.old?.path) ?? null
}
