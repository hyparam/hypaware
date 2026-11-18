// @ts-check

import { posix } from 'node:path'

/**
 * Bridge-key vocabulary for cross-source convergence: owned by this connector.
 *
 * Graph node ids are content-addressed over `(kind, type, natural key)`
 * (LLP 0023 §content-addressed-ids), so the natural key *is* the identity:
 * two contracts converge on one node iff they normalize the **same key
 * identically**. The `Repo` / `Commit` / `File` recipes live here, beside the
 * contract that mints those node types (`graph_contract.js`), not in the
 * generic `@hypaware/context-graph` engine, which stays node-type-agnostic. A
 * node type's identity recipe belongs to the plugin that emits it; the engine
 * only provides the type-blind `nodeId` / `edgeId` / `makeRowBuilders`
 * primitives, so the substrate scales to many (incl. unofficial) plugins
 * without privileging a blessed set of node types.
 *
 * The recipes here are **byte-identical** to the GitHub source's
 * `hypaware-core/plugins-workspace/github/src/keys.js`: that is what makes a
 * repo, commit, or file seen by both the GitHub source and a recorded
 * Claude/Codex session land on one node. This connector is the host-side twin
 * of that `keys.js`. Both are enforced by digest pins (host:
 * `test/plugins/ai-gateway-graph-bridge.test.js`; GitHub:
 * `test/plugins/github-graph-ids.test.js`) plus a direct agreement test over
 * the shared recipes (`test/plugins/github-graph-ids.test.js`). If either side
 * changes a recipe, those mismatch and the change becomes a deliberate, visible
 * decision rather than a silent orphaning.
 *
 * The two are still kept in sync by hand. LLP 0032 justified that by the two
 * plugins living in separate repositories, which LLP 0360 ended by bundling the
 * GitHub source here; the copies remain because each plugin owns the recipe for
 * the node types it mints, and the engine is not the home either, since
 * convergence is pin-enforced rather than engine-hosted. Whether a small shared
 * module now beats hand-syncing is a live question for a later LLP, not
 * something to settle by editing either copy.
 *
 * One divergence is deliberate and settled: this side's `commitKey` rejects an
 * abbreviated sha where the GitHub side trusts the API for full shas
 * (LLP 0032#abbreviated-sha-guard). For a full 40-hex sha the two are
 * byte-identical, which is what the agreement test pins.
 *
 * The host adds two reconciliation steps the GitHub side does not need (it
 * receives `owner/repo` and repo-relative paths straight from the API): turning
 * a captured git **remote URL** into `owner/repo`, and a captured **absolute
 * local path** into a repo-relative path against the repo root.
 *
 * @ref LLP 0032#shared-key-vocabulary [implements]: connector-owned bridge keys; Repo/Commit/File byte-identical to the GitHub side
 */

// ---------------------------------------------------------------------------
// Verbatim from hypaware-core/plugins-workspace/github/src/keys.js. KEEP IN SYNC.
// @ref LLP 0032#shared-key-vocabulary [constrained-by]: byte-identical to the GitHub side or the join silently stops converging
// ---------------------------------------------------------------------------

/**
 * Lowercase a GitHub identifier (`owner`, `repo`). GitHub looks these up
 * case-insensitively but preserves display case; lowercasing guarantees
 * convergence and kills case-drift.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeLogin(value) {
  const s = str(value)
  return s ? s.toLowerCase() : null
}

/**
 * Repo-relative POSIX path: forward slashes, no leading slash, no `./`. The
 * local-absolute → repo-relative reconciliation is {@link relativizePath}; this
 * only canonicalizes an already-relative path (and matches the GitHub side,
 * which canonicalizes a path GitHub returns repo-relative).
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeRelpath(value) {
  let s = str(value)
  if (!s) return null
  s = s.replace(/\\/g, '/')
  while (s.startsWith('./')) s = s.slice(2)
  while (s.startsWith('/')) s = s.slice(1)
  return s.length > 0 ? s : null
}

/**
 * `Repo` key: `owner/repo`, lowercased. Accepts either `(owner, repo)` or a
 * single `owner/repo` string. github.com is implied in V1 (no host segment:
 * see LLP 0032 §github-only-v1).
 *
 * @param {unknown} ownerOrFull
 * @param {unknown} [repo]
 * @returns {string | null}
 */
export function repoKey(ownerOrFull, repo) {
  if (repo === undefined) {
    const full = str(ownerOrFull)
    if (!full) return null
    const slash = full.indexOf('/')
    if (slash <= 0 || slash === full.length - 1) return null
    return `${full.slice(0, slash).toLowerCase()}/${full.slice(slash + 1).toLowerCase()}`
  }
  const o = normalizeLogin(ownerOrFull)
  const r = normalizeLogin(repo)
  if (!o || !r) return null
  return `${o}/${r}`
}

/**
 * `File` key: `owner/repo:relpath`. The repo half is normalized via
 * {@link repoKey}, the path via {@link normalizeRelpath}. A rename is a new
 * `File` (T0 keys path, not content). The `relpath` here is already
 * repo-relative; see {@link fileKeyFromParts} for the local-absolute form.
 *
 * @param {unknown} repoFull  `owner/repo` (any case)
 * @param {unknown} relpath
 * @returns {string | null}
 */
export function fileKey(repoFull, relpath) {
  const rk = repoKey(repoFull)
  const rp = normalizeRelpath(relpath)
  if (!rk || !rp) return null
  return `${rk}:${rp}`
}

/**
 * Coerce a value to a non-empty string, or null. Numbers/bigints stringify.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function str(value) {
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return null
}

// ---------------------------------------------------------------------------
// Host-side additions: remote-URL → owner/repo, absolute path → relpath,
// and the 40-hex commit guard. These have no GitHub-side twin (the GitHub
// source gets owner/repo + repo-relative paths from the API directly), but
// they FEED the verbatim recipes above, so the resulting keys still converge.
// ---------------------------------------------------------------------------

/** github.com hosts, whose keys stay bare `owner/repo` (LLP 0032 §github-only-v1). */
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com'])

/**
 * bitbucket.org hosts, including the port-443 SSH alias. Their keys carry the
 * host segment LLP 0032 reserved for other forges.
 */
const BITBUCKET_HOSTS = new Set(['bitbucket.org', 'www.bitbucket.org', 'altssh.bitbucket.org'])

/** A Bitbucket workspace or repository slug: no slash, no whitespace, no URL syntax, not a dot segment. */
const BITBUCKET_SLUG = /^(?!\.+$)[A-Za-z0-9._-]+$/

/**
 * Parse a git remote URL into `owner/repo` (display case preserved; the
 * lowercasing happens in {@link repoKey}). Handles the forms git actually
 * stores:
 *
 *  - `git@github.com:owner/repo.git`     (scp-like SSH)
 *  - `ssh://git@github.com/owner/repo.git`
 *  - `https://github.com/owner/repo.git` (with optional `user:token@`)
 *  - `git://github.com/owner/repo.git`
 *
 * A github.com remote yields the bare `owner/repo`. A bitbucket.org remote
 * yields the host-qualified `bitbucket.org/workspace/repo`, which
 * {@link repoKey} and {@link fileKey} lowercase like any other value, so the
 * result is byte-identical to the Bitbucket source's keys and can never
 * collide with a GitHub `owner/repo` (a GitHub owner holds no dot). Any other
 * host returns null (no bridge-ready `Repo`; the file/commit stay keyed on
 * their fallbacks) rather than a silent same-`owner/repo` collision across
 * forges.
 *
 * @ref LLP 0616#session-bridge [implements]: bitbucket.org remotes mint the reserved host-qualified keys; GitHub keys stay bare
 *
 * @param {unknown} remote
 * @returns {string | null}
 */
export function ownerRepoFromRemote(remote) {
  const s = str(remote)
  if (!s) return null
  const m = parseRemote(s)
  if (!m) return null
  const host = m.host.toLowerCase()
  const owner = m.owner
  let repo = m.repo
  if (repo.endsWith('.git')) repo = repo.slice(0, -4)
  if (!owner || !repo) return null
  if (GITHUB_HOSTS.has(host)) return `${owner}/${repo}`
  if (BITBUCKET_HOSTS.has(host) && BITBUCKET_SLUG.test(owner) && BITBUCKET_SLUG.test(repo)) {
    return `bitbucket.org/${owner}/${repo}`
  }
  return null
}

/**
 * `Repo` key from a git remote URL: {@link ownerRepoFromRemote} then
 * {@link repoKey}. Null for an unparseable remote or an unsupported host.
 *
 * @param {unknown} remote
 * @returns {string | null}
 */
export function repoKeyFromRemote(remote) {
  const ownerRepo = ownerRepoFromRemote(remote)
  return ownerRepo ? repoKey(ownerRepo) : null
}

/**
 * `Commit` key: full 40-hex `sha`, lowercased. Unlike the GitHub side (which
 * trusts the API to return full shas), the host validates the length: a
 * captured **abbreviated** sha (e.g. Codex's `latest_git_commit_hash`, which
 * may be short) must NOT mint a `Commit` node, because an abbreviated key would
 * never converge with the GitHub side's full-sha node: it would mint a
 * distinct, dangling node instead. The guard only gates *whether* a key is
 * produced; for a full 40-hex sha the output is byte-identical to the GitHub
 * side. @ref LLP 0032#abbreviated-sha-guard
 *
 * @param {unknown} sha
 * @returns {string | null}
 */
export function commitKey(sha) {
  const s = str(sha)
  if (!s) return null
  const lower = s.toLowerCase()
  return /^[0-9a-f]{40}$/.test(lower) ? lower : null
}

/**
 * Reconcile an absolute local path to a repo-relative POSIX path against the
 * repo root. Returns null when the path is outside the repo root (a touched
 * file in `/tmp`, `~/.claude`, or another repo). The caller then falls back to
 * keying that `File` on its absolute path, exactly as before the migration.
 *
 * Worktree convergence (LLP 0032 §worktree-convergence) rides on this: each
 * worktree of a repo has its own root (`git rev-parse --show-toplevel`) but the
 * same file sits at the same relpath, so two worktrees yield one `File` key.
 *
 * Both sides are POSIX-normalized (`.`/`..` collapsed) **before** the
 * containment check, so a path that escapes the repo via `..`
 * (`/repo/../outside`) normalizes out from under the root and falls back to its
 * absolute key, rather than slicing to a `../outside` relpath that would mint a
 * bogus bridge key (one that fails to converge, or worse, *collides* with an
 * unrelated file at that relpath). An in-repo `..` that stays inside
 * (`/repo/sub/../a` → `a`) still relativizes. @ref LLP 0032#file-migration
 *
 * @param {unknown} repoRoot  absolute repo root
 * @param {unknown} absPath   absolute file path
 * @returns {string | null}
 */
export function relativizePath(repoRoot, absPath) {
  const root = str(repoRoot)
  const abs = str(absPath)
  if (!root || !abs) return null
  const r = trimTrailingSlash(posix.normalize(root.replace(/\\/g, '/')))
  const a = posix.normalize(abs.replace(/\\/g, '/'))
  if (a === r) return null // the repo dir itself is not a file
  if (!a.startsWith(`${r}/`)) return null // outside the repo root (post-normalization)
  return normalizeRelpath(a.slice(r.length + 1))
}

/**
 * `File` key from captured parts: a git remote URL, the repo root, and the
 * absolute local path. Composes {@link repoKeyFromRemote} +
 * {@link relativizePath} + {@link fileKey} so the result is byte-identical to
 * the GitHub side's `fileKey(owner/repo, relpath)`. Null when the file can't be
 * bridged (unsupported host, missing repo root, or path outside the repo).
 * The caller keeps the absolute-path fallback.
 *
 * @param {unknown} remote
 * @param {unknown} repoRoot
 * @param {unknown} absPath
 * @returns {string | null}
 */
export function fileKeyFromParts(remote, repoRoot, absPath) {
  const ownerRepo = ownerRepoFromRemote(remote)
  if (!ownerRepo) return null
  const rel = relativizePath(repoRoot, absPath)
  if (!rel) return null
  return fileKey(ownerRepo, rel)
}

/**
 * @param {string} value
 * @returns {string}
 */
function trimTrailingSlash(value) {
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}

/**
 * Split a remote URL into `{ host, owner, repo }`, or null if it doesn't look
 * like a repo URL.
 *
 * @param {string} s
 * @returns {{ host: string, owner: string, repo: string } | null}
 */
function parseRemote(s) {
  // scp-like: [user@]host:owner/repo(.git)
  const scp = /^(?:[^@/]+@)?([^/:]+):([^/]+)\/(.+)$/.exec(s)
  if (scp && !s.includes('://')) {
    return { host: scp[1], owner: scp[2], repo: trimTrailingSlash(scp[3]) }
  }
  // URL form: scheme://[user[:token]@]host[:port]/owner/repo(.git)
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/(.+)$/i.exec(s)
  if (url) {
    return { host: url[1], owner: url[2], repo: trimTrailingSlash(url[3]) }
  }
  return null
}

/**
 * The bridge-key helpers exposed on the `hypaware.context-graph` kit so a
 * contract receives them as `kit.keys` and never re-derives a key recipe.
 */
export const keys = {
  repoKey,
  repoKeyFromRemote,
  ownerRepoFromRemote,
  commitKey,
  fileKey,
  fileKeyFromParts,
  relativizePath,
  normalizeRelpath,
}
