// @ts-check

/**
 * Natural-key construction + normalization for the Bitbucket graph taxonomy.
 *
 * Graph node ids are content-addressed over `(kind, type, natural key)`
 * (LLP 0023 §content-addressed-ids), so the key *is* the identity. `Repo` and
 * `File` carry the `bitbucket.org/` host segment LLP 0032 reserved for forges
 * other than GitHub, which keeps them disjoint from GitHub's bare `owner/repo`
 * keys and byte-identical to what the session connector derives from a
 * bitbucket.org git remote (`ai-gateway-graph/src/graph-keys.js`).
 *
 * Changing any recipe here orphans every committed graph row that used the old
 * key; `test/plugins/bitbucket-keys.test.js` digest-pins the outputs and
 * asserts agreement with the session side.
 *
 * @ref LLP 0616#keys [implements]: host-qualified Repo/File/PullRequest, bare Commit sha, namespaced Actor and Review
 */

export const HOST = 'bitbucket.org'

/** bitbucket.org hosts a git remote can name, including the port-443 SSH alias. */
const HOSTS = new Set([HOST, 'www.bitbucket.org', 'altssh.bitbucket.org'])
/** A workspace or repository slug: no slash, no whitespace, no URL syntax, not a dot segment. */
const SLUG = /^(?!\.+$)[a-z0-9._-]+$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA = /^[0-9a-f]{40}$/

/**
 * Normalize `workspace/repo` (Bitbucket's `full_name`) to its lowercase slug
 * pair, or null. Bitbucket looks both halves up case-insensitively.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function repoSlug(value) {
  if (typeof value !== 'string') return null
  const parts = value.toLowerCase().split('/')
  if (parts.length !== 2 || !SLUG.test(parts[0]) || !SLUG.test(parts[1])) return null
  return `${parts[0]}/${parts[1]}`
}

/**
 * Turn a captured git remote into the `workspace/repo` slug the API uses.
 * Non-Bitbucket remotes and malformed values are not eligible for capture.
 * Only host and path segments are read, so URL credentials are never retained.
 *
 * @param {unknown} remote
 * @returns {string | null}
 */
export function repoSlugFromRemote(remote) {
  if (typeof remote !== 'string' || remote === '') return null
  const m = remote.includes('://')
    ? /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/(.+)$/i.exec(remote)
    : /^(?:[^@/]+@)?([^/:]+):([^/]+)\/(.+)$/.exec(remote)
  if (!m || !HOSTS.has(m[1].toLowerCase())) return null
  let name = m[3]
  while (name.endsWith('/')) name = name.slice(0, -1)
  if (name.endsWith('.git')) name = name.slice(0, -4)
  return repoSlug(`${m[2]}/${name}`)
}

/**
 * `Repo` key: `bitbucket.org/workspace/repo`.
 *
 * @param {unknown} slug  `workspace/repo` (any case)
 * @returns {string | null}
 */
export function repoKey(slug) {
  const s = repoSlug(slug)
  return s ? `${HOST}/${s}` : null
}

/**
 * A Bitbucket account uuid, lowercased with its braces removed, or null.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function accountId(value) {
  if (typeof value !== 'string') return null
  const id = value.replace(/^\{|\}$/g, '').toLowerCase()
  return UUID.test(id) ? id : null
}

/**
 * `Actor` key: `bitbucket:<account uuid>`. A nickname is neither unique nor
 * stable, and a bare one could collide with a GitHub login.
 *
 * @param {unknown} uuid
 * @returns {string | null}
 */
export function actorKey(uuid) {
  const id = accountId(uuid)
  return id ? `bitbucket:${id}` : null
}

/**
 * `Commit` key: the full 40-hex sha, lowercased and not repo-qualified, so a
 * commit converges with the session connector's and across forges. Anything
 * shorter mints no key, as on the session side (LLP 0032#abbreviated-sha-guard).
 *
 * @param {unknown} sha
 * @returns {string | null}
 */
export function commitKey(sha) {
  if (typeof sha !== 'string') return null
  const lower = sha.toLowerCase()
  return SHA.test(lower) ? lower : null
}

/**
 * `File` key: `bitbucket.org/workspace/repo:relpath`, the path POSIX with no
 * leading `./` or `/`.
 *
 * @param {unknown} slug
 * @param {unknown} relpath
 * @returns {string | null}
 */
export function fileKey(slug, relpath) {
  const repo = repoKey(slug)
  if (!repo || typeof relpath !== 'string') return null
  let p = relpath.replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  while (p.startsWith('/')) p = p.slice(1)
  return p.length > 0 ? `${repo}:${p}` : null
}

/**
 * `PullRequest` key: `bitbucket.org/workspace/repo#id`.
 *
 * @param {unknown} slug
 * @param {unknown} id
 * @returns {string | null}
 */
export function pullRequestKey(slug, id) {
  const repo = repoKey(slug)
  const n = positiveInt(id)
  return repo && n !== null ? `${repo}#${n}` : null
}

/**
 * `Review` key: one participant's standing verdict on a pull request.
 * Bitbucket has no review object to take an id from.
 *
 * @param {unknown} slug
 * @param {unknown} id
 * @param {unknown} uuid
 * @param {unknown} state  `APPROVED` or `CHANGES_REQUESTED`
 * @returns {string | null}
 */
export function reviewKey(slug, id, uuid, state) {
  const pr = pullRequestKey(slug, id)
  const actor = accountId(uuid)
  if (!pr || !actor || (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED')) return null
  return `${pr}:review:${actor}:${state}`
}

/**
 * What makes the shared observed-repository index (the GitHub source's,
 * LLP 0367) read this forge: which remotes count, and its own sidecar and
 * log-event names. The sidecar stores bare `workspace/repo` slugs, never a
 * raw remote.
 */
export const OBSERVED_REPO_FORGE = Object.freeze({
  stateFile: 'bitbucket-observed-repos.json',
  eventPrefix: 'bitbucket',
  repoFromRemote: repoSlugFromRemote,
  repoFromState: repoSlug,
})

/**
 * A positive safe integer from a number, bigint, or decimal string, or null.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function positiveInt(value) {
  const n = typeof value === 'bigint' || (typeof value === 'string' && /^[0-9]+$/.test(value)) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
