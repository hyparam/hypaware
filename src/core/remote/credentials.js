// @ts-check

import fs from 'node:fs/promises'

import { atomicWriteJson } from '../util/fs_atomic.js'
import { withFileLock } from '../util/file_lock.js'
import { credentialsPath } from '../runtime/paths.js'
import { Attr, getLogger } from '../observability/index.js'
import { InvalidGrantError, ServiceTokenStoppedError, exchangeServiceToken, refreshSession, sessionExpiredMessage } from './identity_client.js'
import { hasServiceTokenPrefix, isServiceTokenShape } from './service_token.js'

/**
 * @import { Stats } from 'node:fs'
 * @import { RemoteCredentialRecord, RemoteOidcRecord, RemoteServiceRecord } from '../../../src/core/remote/types.js'
 */

/**
 * Query-scoped credential store for the human-CLI `--remote` path (LLP 0033
 * §credentials). The token is **never** config (secrets-never-in-config): it
 * lives in a single `0600` file, written atomically, mirroring `central`'s
 * `identity.json` single-file precedent.
 *
 * Each per-target record is discriminated by `kind` (LLP 0058 D4): a
 * `static` record is the LLP 0033 `{ token }`; an `oidc` record carries the
 * refresh token + cached access JWT of a browser-login session. Migration is
 * read-implicit: a legacy record with a `token` and no `kind` reads as
 * `static`, so existing files keep working without a rewrite. One file, one
 * resolve path, one remove path.
 *
 * Stakes are low by scoping: what lands here is the **query-scoped** token
 * (read/compute tools only; cannot author configs or mint tokens), not the
 * all-powerful operator token (LLP 0033 §credential-stakes).
 */

/** Refresh an `oidc` access JWT once it is within this window of expiry. */
const REFRESH_SKEW_MS = 60 * 1000

/**
 * Single-entry parse cache for the credential file. The stdio proxy resolves a
 * token per forwarded message, so without this every message re-read and
 * re-parsed the 0600 file. Keyed by path + mtime + size and busted on every
 * write through this module, so a fresh-JWT message skips disk and parse while
 * any real change (our own write, or an external edit) is still picked up.
 *
 * @type {{ path: string, mtimeMs: number, size: number, value: Record<string, unknown> } | null}
 */
let rawCache = null

/**
 * Derive the identity base `<origin>/v1/identity` from a target's MCP URL
 * (LLP 0058 D6): identity is mounted at the same origin, so no second URL is
 * configured. Returns `null` for an unparseable URL. Shared by the login
 * command and the attach path.
 *
 * @param {string} url
 * @returns {string | null}
 * @ref LLP 0058#d6 [implements]: identity endpoints derive from the configured remote URL origin
 */
export function deriveIdentityBase(url) {
  try {
    return `${new URL(url).origin}/v1/identity`
  } catch {
    return null
  }
}

/** The path hypaware-server mounts its MCP Streamable-HTTP route at. */
const MCP_PATH = '/v1/mcp'

/**
 * Derive the MCP endpoint a target's remote tool calls POST to, from the one
 * registered target URL (LLP 0084 D1). A target is registered with the server's
 * **base** URL - the built-in `hypaware` ships exactly that - and the server
 * serves MCP only at `<base>/v1/mcp`, so a base URL POSTed verbatim 404s on
 * every remote verb. Back-compat (LLP 0084 D2): a URL whose path already ends in
 * `/v1/mcp` (the form LLP 0033 originally documented) is honored verbatim;
 * anything else is treated as a base and `/v1/mcp` is appended after its path,
 * preserving any path prefix. A trailing slash on either form is normalized away
 * so the endpoint never double-slashes. An unparseable URL is returned unchanged
 * so this never masks a bad URL - fetch fails the same way it did before.
 *
 * The sibling of {@link deriveIdentityBase}: both derive a server endpoint from
 * the single registered target URL, so no second URL is ever configured.
 *
 * @param {string} url the registered target URL (a base, or a full /v1/mcp URL)
 * @param {string} [org] operator read selector, carried only on the MCP URL
 * @returns {string}
 * @ref LLP 0084#derive [implements]: MCP endpoint derives from the registered base; a path already ending /v1/mcp is honored verbatim
 */
export function deriveMcpEndpoint(url, org) {
  /** @type {URL} */
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  // Already a full endpoint (the originally-documented form): honor it verbatim,
  // only normalizing a trailing slash. Otherwise treat the URL as a base and
  // append the MCP path after any existing path prefix.
  parsed.pathname = trimmedPath.endsWith(MCP_PATH) ? trimmedPath : `${trimmedPath}${MCP_PATH}`
  // Rewrite the raw query string rather than calling `searchParams.set`: that
  // setter re-serializes every existing parameter as form encoding, so a
  // registered `%20` would come back as `+`, a `~` as `%7E`, and a valueless
  // `?flag` would grow an `=`, all only when an operator passes --org. This way
  // the target's own parameters reach the server exactly as registered.
  if (org !== undefined) {
    const kept = parsed.search.replace(/^\?/, '').split('&')
      .filter((part) => part !== '' && part !== 'org' && !part.startsWith('org='))
    parsed.search = `?${[...kept, `org=${encodeURIComponent(org)}`].join('&')}`
  }
  return parsed.toString()
}

/** The path hypaware-server mounts its reports plane at. */
const REPORTS_PATH = '/v1/reports'

/**
 * Derive the reports endpoint (`<base>/v1/reports`) from the one registered
 * target URL. Third sibling of {@link deriveIdentityBase} and
 * {@link deriveMcpEndpoint}: a registered URL whose path already ends in
 * `/v1/mcp` (the originally-documented form) is a server base wearing its MCP
 * suffix, so that suffix is stripped before appending the reports path; any
 * path prefix before it is preserved. An unparseable URL is returned unchanged
 * so this never masks a bad URL.
 *
 * @param {string} url the registered target URL (a base, or a full /v1/mcp URL)
 * @returns {string}
 * @ref LLP 0155#endpoint [implements]: reports endpoint derives from the registered base; no second URL is configured
 */
export function deriveReportsEndpoint(url) {
  /** @type {URL} */
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  let trimmedPath = parsed.pathname.replace(/\/+$/, '')
  if (trimmedPath.endsWith(MCP_PATH)) trimmedPath = trimmedPath.slice(0, -MCP_PATH.length)
  parsed.pathname = `${trimmedPath}${REPORTS_PATH}`
  return parsed.toString()
}

/**
 * @param {string} stateDir
 * @returns {string}
 */
export function remoteCredentialsPath(stateDir) {
  return credentialsPath(stateDir)
}

/**
 * Per-target env override variable, e.g. target `prod` → `HYP_REMOTE_TOKEN_PROD`.
 * A **per-target** var (not a single global) so a stored value can never
 * silently authenticate the wrong server (LLP 0033 §credentials).
 *
 * @param {string} target
 * @returns {string}
 */
export function remoteTokenEnvVar(target) {
  return `HYP_REMOTE_TOKEN_${target.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

/**
 * Read the credential map, normalizing each record to a discriminated
 * {@link RemoteCredentialRecord}. Returns `{}` when the file is absent; throws
 * on a corrupt file so a silent empty map can't mask a broken store. A legacy
 * `token`-only record is read as `kind: 'static'` (read-implicit migration,
 * LLP 0058 D4).
 *
 * @param {string} stateDir
 * @returns {Promise<Record<string, RemoteCredentialRecord>>}
 * @ref LLP 0058#d4 [implements]: discriminated kind record; legacy token-only reads as static
 * @ref LLP 0033#credentials [constrained-by]: single 0600 per-target store, secrets never in config
 */
export async function readCredentials(stateDir) {
  return normalizeAll(await readRawCredentials(stateDir))
}

/**
 * @param {Record<string, unknown>} parsed
 * @returns {Record<string, RemoteCredentialRecord>}
 */
function normalizeAll(parsed) {
  // Object.fromEntries, not `out[target] = record`: a target named `__proto__`
  // would run the inherited setter, dropping the record from the map and making
  // it the prototype, from where it answers every other name's lookup.
  /** @type {[string, RemoteCredentialRecord][]} */
  const entries = []
  for (const [target, entry] of Object.entries(parsed)) {
    const record = normalizeRecord(entry)
    if (record) entries.push([target, record])
  }
  return Object.fromEntries(entries)
}

/**
 * Read the credential file as its raw per-target object, **without** dropping
 * records that don't normalize. The write path uses this so an unrelated login
 * or remove rewrites the store without deleting a sibling record it could not
 * interpret (a hand-edited entry, or one written by a newer version). Returns
 * `{}` when the file is absent; throws on a corrupt file, same as
 * {@link readCredentials}.
 *
 * The read path (it builds a fresh normalized map and never mutates the parsed
 * object) takes the cached value directly; only a `mutable` caller that edits
 * the map in place before writing it back gets a defensive clone, so the
 * per-message proxy resolve doesn't deep-clone the whole store on every hit.
 *
 * @param {string} stateDir
 * @param {{ mutable?: boolean }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
async function readRawCredentials(stateDir, { mutable = false } = {}) {
  const p = remoteCredentialsPath(stateDir)
  /** @type {Stats} */
  let stat
  try {
    stat = await fs.stat(p)
  } catch (err) {
    if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return {}
    throw err
  }
  // Cache hit: same file, unchanged since the last parse.
  if (rawCache && rawCache.path === p && rawCache.mtimeMs === stat.mtimeMs && rawCache.size === stat.size) {
    return mutable ? structuredClone(rawCache.value) : rawCache.value
  }
  let raw
  try {
    raw = await fs.readFile(p, 'utf8')
  } catch (err) {
    if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return {}
    throw err
  }
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`remote credentials file is not valid JSON: ${p}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`remote credentials file must be a JSON object: ${p}`)
  }
  const value = /** @type {Record<string, unknown>} */ (parsed)
  rawCache = { path: p, mtimeMs: stat.mtimeMs, size: stat.size, value }
  return mutable ? structuredClone(value) : value
}

/**
 * Normalize a stored entry into a discriminated record, or `null` if it is
 * neither a usable static nor oidc record.
 *
 * @param {unknown} entry
 * @returns {RemoteCredentialRecord | null}
 */
function normalizeRecord(entry) {
  if (!entry || typeof entry !== 'object') return null
  const e = /** @type {Record<string, any>} */ (entry)
  /** @param {string} accessJwt @returns {RemoteOidcRecord} */
  const oidc = (accessJwt) => ({
    kind: 'oidc',
    refreshToken: e.refreshToken,
    accessJwt,
    expiresAt: typeof e.expiresAt === 'string' ? e.expiresAt : '',
    org: typeof e.org === 'string' ? e.org : '',
  })
  if (e.kind === 'service') {
    // An org service secret (LLP 0547 D4). The secret is what makes it usable;
    // the cached JWT is re-exchanged from it. A malformed secret is no
    // credential, and is never read as a static `token` either.
    if (!isServiceTokenShape(e.secret)) return null
    return {
      kind: 'service',
      secret: e.secret,
      accessJwt: typeof e.accessJwt === 'string' ? e.accessJwt : '',
      expiresAt: typeof e.expiresAt === 'string' ? e.expiresAt : '',
      org: typeof e.org === 'string' ? e.org : '',
    }
  }
  if (e.kind === 'oidc') {
    // Explicit oidc: the refresh token is what makes the record usable - the
    // cached access JWT is derivable from it. So keep a record whose `accessJwt`
    // is missing or empty (a partial write, an interrupted refresh, a hand edit)
    // rather than dropping it; resolveAccessJwt mints a fresh JWT from the
    // refresh token, where dropping it would force a needless full re-login.
    if (typeof e.refreshToken === 'string' && e.refreshToken.length > 0) {
      return oidc(typeof e.accessJwt === 'string' ? e.accessJwt : '')
    }
    // No usable refresh token: fall through to the static `token` check.
  } else if (e.kind === undefined && typeof e.refreshToken === 'string' && e.refreshToken.length > 0 && typeof e.accessJwt === 'string') {
    // Inferred oidc (legacy file with no explicit kind): require the full
    // refresh + access pair before reading an unkinded record as oidc, so a
    // record that also carries a static `token` is not hijacked away from it.
    return oidc(e.accessJwt)
  }
  // Legacy / static: a bare token with no (or static) kind. An empty token is
  // no credential at all - resolveToken/resolveAccessJwt both reject it - so
  // drop it here too, otherwise `remote list` would report a present-but-unusable
  // record as `stored` while every query says the target is logged out.
  if (typeof e.token === 'string' && e.token.length > 0) {
    return { kind: 'static', token: e.token }
  }
  return null
}

/**
 * Store (or replace) a static query-scoped token for a target, stamped
 * `kind: 'static'`. Atomic tmp+rename, mode `0600`.
 *
 * @param {string} stateDir
 * @param {string} target
 * @param {string} token
 * @returns {Promise<void>}
 */
export async function writeToken(stateDir, target, token) {
  await withCredentialsLock(stateDir, async () => {
    const current = await readRawCredentials(stateDir)
    await writeCredentials(stateDir, putRecord(current, target, { kind: 'static', token }))
  })
}

/**
 * Store (or replace) an org service secret with its first exchanged JWT,
 * stamped `kind: 'service'` (LLP 0547 D4). Same atomic 0600 path as
 * {@link writeToken}.
 *
 * @param {string} stateDir
 * @param {string} target
 * @param {Omit<RemoteServiceRecord, 'kind'>} record
 * @param {{ unlessStored?: string }} [opts] write nothing while the store
 *   holds a record under this name, checked under the same lock as the write
 * @returns {Promise<boolean>} false when `unlessStored` refused the write
 */
export async function writeServiceRecord(stateDir, target, record, { unlessStored } = {}) {
  return withCredentialsLock(stateDir, async () => {
    const current = await readRawCredentials(stateDir)
    if (unlessStored !== undefined && Object.hasOwn(current, unlessStored)) return false
    await writeCredentials(stateDir, putRecord(current, target, serviceEntry(record)))
    return true
  })
}

/**
 * @param {Omit<RemoteServiceRecord, 'kind'>} record
 * @returns {RemoteServiceRecord}
 */
function serviceEntry(record) {
  return { kind: 'service', secret: record.secret, accessJwt: record.accessJwt, expiresAt: record.expiresAt, org: record.org }
}

/**
 * The raw credential map with one target's record replaced, defined as an
 * **own** key. Plain assignment cannot: `current['__proto__'] = record` runs
 * Object.prototype's inherited setter, so the record becomes the map's
 * prototype and JSON.stringify writes a store without it, which is how
 * `hyp remote login --name=__proto__` reported a token it never stored. The
 * appended pair wins over an earlier one of the same name, so this replaces or
 * adds exactly as the assignment did, and returning a fresh map lets callers
 * read the shared parse cache instead of cloning it to mutate in place.
 *
 * @param {Record<string, unknown>} current
 * @param {string} target
 * @param {object} record
 * @returns {Record<string, unknown>}
 */
function putRecord(current, target, record) {
  return Object.fromEntries([...Object.entries(current), [target, record]])
}

/**
 * Store (or replace) an OIDC session for a target, stamped `kind: 'oidc'`.
 * Same atomic 0600 path as {@link writeToken} (LLP 0058 D4).
 *
 * @param {string} stateDir
 * @param {string} target
 * @param {{ refreshToken: string, accessJwt: string, expiresAt: string, org: string }} session
 * @returns {Promise<void>}
 * @ref LLP 0058#d4 [implements]: oidc session written through the same atomic 0600 store as static tokens
 */
export async function writeSession(stateDir, target, session) {
  await withCredentialsLock(stateDir, () => commitSession(stateDir, target, session))
}

/**
 * Persist an oidc session WITHOUT taking the write lock: the caller must already
 * hold it. {@link writeSession} is the locked public entry point; the single-flight
 * refresh in {@link refreshOidcSession} re-reads and writes inside one lock
 * acquisition and uses this directly to keep that read-modify-write atomic.
 *
 * When `ifRefreshToken` is given, the write is a compare-and-swap: it commits only
 * if the on-disk record is still the oidc record that token came from. Under the
 * lock that always holds, so a normal refresh always commits. It diverges only in
 * the bounded lock-break double-hold window (LLP 0065): there a concurrent `remove`
 * or re-login may have changed the record while the refresher was on the network,
 * and honoring that newer write - rather than resurrecting a removed session or
 * clobbering a fresh login - is what keeps the worst case at the one needless
 * re-login LLP 0065 promises. Returns whether the write happened.
 *
 * @param {string} stateDir
 * @param {string} target
 * @param {{ refreshToken: string, accessJwt: string, expiresAt: string, org: string }} session
 * @param {string} [ifRefreshToken] commit only if the stored record still carries this refresh token
 * @returns {Promise<boolean>}
 * @ref LLP 0065#d1 [implements]: refresh commit is a compare-and-swap, so the double-hold window cannot resurrect or clobber a sibling write
 */
async function commitSession(stateDir, target, session, ifRefreshToken) {
  const current = await readRawCredentials(stateDir)
  if (ifRefreshToken !== undefined) {
    const cur = /** @type {Record<string, any> | undefined} */ (current[target])
    if (!cur || typeof cur !== 'object' || cur.refreshToken !== ifRefreshToken) return false
  }
  await writeCredentials(stateDir, putRecord(current, target, {
    kind: 'oidc',
    refreshToken: session.refreshToken,
    accessJwt: session.accessJwt,
    expiresAt: session.expiresAt,
    org: session.org,
  }))
  return true
}

/**
 * Remove a target's stored record (either kind). Returns whether one was
 * present.
 *
 * @param {string} stateDir
 * @param {string} target
 * @returns {Promise<boolean>}
 */
export async function removeToken(stateDir, target) {
  // Operate on the raw file so a record we can't normalize is still removable,
  // and so removing one target never drops an unrelated sibling.
  return withCredentialsLock(stateDir, async () => {
    const current = await readRawCredentials(stateDir, { mutable: true })
    if (!Object.prototype.hasOwnProperty.call(current, target)) return false
    delete current[target]
    await writeCredentials(stateDir, current)
    return true
  })
}

/**
 * Resolve a target's bearer token at query time, **without** session-aware
 * refresh. Order: per-target env var (CI/ephemeral) → stored file → error. An
 * env override never falls through to the file (LLP 0033 §credentials).
 *
 * This is a **presence** check, not a working-token guarantee: an `oidc` record
 * reports `ok` whenever it can yield a token, which includes a refreshable
 * record whose cached JWT is empty or stale (the returned `token` is then that
 * cached value, possibly `''`). A caller that needs a usable bearer must go
 * through {@link resolveAccessJwt}, which refreshes; this lower-level reader
 * exists for the stdio proxy's fail-fast probe, which only asks "is there a
 * credential here at all" and must not refuse a session it could refresh.
 *
 * `legacyTarget` is the name an earlier release stored this target's
 * credential under (legacyCredentialName). Env overrides still beat stored
 * records, so the order is: the target's env override, the old name's, the
 * target's record, the old name's record.
 *
 * @param {{ target: string, legacyTarget?: string, env: NodeJS.ProcessEnv, stateDir: string }} args
 * @returns {Promise<{ ok: true, token: string, source: 'env' | 'file' } | { ok: false, error: string }>}
 */
export async function resolveToken({ target, legacyTarget, env, stateDir }) {
  const envName = remoteTokenEnvVar(target)
  const fromEnv = envOverride(env, target) ?? (legacyTarget === undefined ? undefined : envOverride(env, legacyTarget))
  if (fromEnv !== undefined) {
    return { ok: true, token: fromEnv, source: 'env' }
  }
  const raw = await readRawCredentials(stateDir)
  const creds = normalizeAll(raw)
  // Own-key read: an inherited Object.prototype member is truthy, so a target
  // named `constructor` walked past this presence check and died in bearerOf's
  // `token.length` instead of reporting that it has no stored token.
  const key = storedKey(raw, target, legacyTarget)
  const entry = Object.hasOwn(creds, key) ? creds[key] : undefined
  if (entry) {
    const token = bearerOf(entry)
    // A non-empty cached bearer is usable as-is; an oidc record is also present
    // when only its refresh token survives (normalizeRecord guarantees a
    // non-empty refreshToken), since resolveAccessJwt can mint a fresh JWT. A
    // service record likewise re-exchanges from its secret.
    if (token.length > 0 || entry.kind === 'oidc' || entry.kind === 'service') {
      return { ok: true, token, source: 'file' }
    }
  }
  return { ok: false, error: noTokenError(target, envName) }
}

/**
 * Session-aware resolver for the query attach path (LLP 0058 D5). The
 * per-target env override still wins. A `static` record returns its token. An
 * `oidc` record returns a fresh access JWT, calling `refreshSession` and
 * persisting the new JWT/expiry when the stored one is within a skew window of
 * expiry; a non-stale JWT is returned untouched. A refresh failure (including
 * a typed `invalid_grant`) propagates to the caller.
 *
 * @param {{
 *   target: string,
 *   legacyTarget?: string,
 *   env: NodeJS.ProcessEnv,
 *   stateDir: string,
 *   identityBase?: string,
 *   now?: number,
 *   fetchImpl?: typeof fetch,
 *   forceRefresh?: boolean,
 * }} args
 * @returns {Promise<{ ok: true, token: string, source: 'env' | 'file', kind?: 'static' | 'oidc' | 'service' } | { ok: false, error: string }>}
 * @ref LLP 0058#d5 [implements]: silent refresh on the attach path; env override still wins
 */
export async function resolveAccessJwt({ target, legacyTarget, env, stateDir, identityBase, now = Date.now(), fetchImpl, forceRefresh = false }) {
  const envName = remoteTokenEnvVar(target)
  const ownEnv = envOverride(env, target)
  const fromEnv = ownEnv ?? (legacyTarget === undefined ? undefined : envOverride(env, legacyTarget))
  if (fromEnv !== undefined) {
    // @ref LLP 0547#env [implements]: the override stays a static bearer, so a raw service secret is refused rather than sent on every request
    if (hasServiceTokenPrefix(fromEnv)) {
      const varName = ownEnv !== undefined || legacyTarget === undefined ? envName : remoteTokenEnvVar(legacyTarget)
      return { ok: false, error: `${varName} holds a service token; store it with 'hyp remote login ${target} --token-file <path>'` }
    }
    return { ok: true, token: fromEnv, source: 'env', kind: 'static' }
  }

  // A forced refresh is the live-401 retry: drop the parse cache so the read
  // below sees the freshest refresh token a sibling may have just rotated in.
  if (forceRefresh) rawCache = null
  const raw = await readRawCredentials(stateDir)
  const creds = normalizeAll(raw)
  // Own-key read, as in resolveToken: an inherited member is truthy, so the
  // miss was signposted as an unrefreshable session, not a logged-out target.
  const key = storedKey(raw, target, legacyTarget)
  const entry = Object.hasOwn(creds, key) ? creds[key] : undefined
  if (!entry) {
    return { ok: false, error: noTokenError(target, envName) }
  }
  if (entry.kind === 'static') {
    return entry.token.length > 0
      ? { ok: true, token: entry.token, source: 'file', kind: 'static' }
      : { ok: false, error: noTokenError(target, envName) }
  }

  // oidc and service: a fresh cached JWT needs neither a network call nor the lock.
  if (!forceRefresh && isFresh(entry, now)) {
    return { ok: true, token: entry.accessJwt, source: 'file', kind: entry.kind }
  }
  if (!identityBase) {
    return { ok: false, error: `cannot refresh '${target}': no identity endpoint resolved` }
  }
  if (entry.kind === 'service') {
    return exchangeServiceRecord({ target, key, stateDir, identityBase, fetchImpl, from: entry, envName })
  }
  return refreshOidcSession({ target, key, stateDir, identityBase, fetchImpl, from: entry, envName })
}

/**
 * Re-exchange a service secret for a fresh read JWT, single-flight under the
 * write lock exactly as {@link refreshOidcSession} refreshes: re-read, adopt a
 * sibling's newer fresh JWT, else exchange and commit only if the record still
 * carries the same secret. A refusal is `{ ok: false }` naming the server's
 * code and the remedy; there is no retry here (LLP 0547 D4).
 *
 * @param {{
 *   target: string,
 *   key: string,
 *   stateDir: string,
 *   identityBase: string,
 *   fetchImpl?: typeof fetch,
 *   from: RemoteServiceRecord,
 *   envName: string,
 * }} args
 * @returns {Promise<{ ok: true, token: string, source: 'file', kind: 'service' } | { ok: false, error: string }>}
 * @ref LLP 0547#remote-login [implements]: one exchange per expiry across concurrent hyp processes, committed by compare-and-swap on the secret
 */
async function exchangeServiceRecord({ target, key, stateDir, identityBase, fetchImpl, from, envName }) {
  return withCredentialsLock(stateDir, async () => {
    const rec = (await readCredentials(stateDir))[key]
    const latest = rec && rec.kind === 'service' ? rec : null
    if (!latest) return { ok: false, error: noTokenError(target, envName) }
    if (latest.accessJwt !== from.accessJwt && isFresh(latest, Date.now())) {
      return { ok: true, token: latest.accessJwt, source: 'file', kind: 'service' }
    }
    /** @type {Awaited<ReturnType<typeof exchangeServiceToken>>} */
    let exchanged
    try {
      exchanged = await exchangeServiceToken({ identityBase, serviceToken: latest.secret, fetchImpl })
    } catch (err) {
      const refused = serviceRefusal(err, target)
      if (refused) return { ok: false, error: refused }
      throw err
    }
    const current = await readRawCredentials(stateDir)
    const cur = /** @type {Record<string, any> | undefined} */ (current[key])
    if (cur && typeof cur === 'object' && cur.kind === 'service' && cur.secret === latest.secret) {
      await writeCredentials(stateDir, putRecord(current, key, serviceEntry({
        secret: latest.secret,
        accessJwt: exchanged.accessJwt,
        expiresAt: exchanged.expiresAt,
        org: exchanged.org || latest.org,
      })))
    }
    return { ok: true, token: exchanged.accessJwt, source: 'file', kind: 'service' }
  })
}

/**
 * The guidance for a server refusal of a service secret, or `undefined` when
 * the error is not one (a transport failure, which the caller rethrows).
 *
 * @param {unknown} err
 * @param {string} target
 * @returns {string | undefined}
 */
export function serviceRefusal(err, target) {
  if (err instanceof ServiceTokenStoppedError) {
    return `'${target}' refused the service token (${err.code}) - create a new token in HypAware and run 'hyp remote login ${target} --token-file <path>'`
  }
  if (err instanceof InvalidGrantError) {
    return `'${target}' refused the service token (invalid_grant) - check the token, or create a new one in HypAware and run 'hyp remote login ${target} --token-file <path>'`
  }
  return undefined
}

/**
 * The credential-file key a target's record is read under: its own name, or
 * the legacy name an earlier release stored it under when only that one holds
 * a record. A refresh commits back to the key it read, so the session stays
 * where it is until the next login writes the target's own name. Presence is
 * read from the raw store: an entry this release cannot use under the
 * target's own name (a malformed service record) fails closed rather than
 * handing the target the old name's session.
 *
 * @ref LLP 0552#credentials [implements]: the old name's record answers only when the new name has none
 * @param {Record<string, unknown>} creds
 * @param {string} target
 * @param {string | undefined} legacyTarget
 * @returns {string}
 */
function storedKey(creds, target, legacyTarget) {
  if (legacyTarget === undefined || Object.hasOwn(creds, target)) return target
  return Object.hasOwn(creds, legacyTarget) ? legacyTarget : target
}

/**
 * Refresh an oidc session **single-flight under the write lock**, so two `hyp`
 * processes sharing this 0600 store (a verb call beside a proxy, two MCP clients)
 * never double-spend a one-time-use refresh row or clobber a session a sibling
 * just rotated.
 *
 * The whole read-decide-refresh-commit runs inside one lock hold, so only one
 * process ever calls the token endpoint for a given store at a time. After
 * acquiring the lock we re-read the store: if a sibling already minted a newer,
 * still-fresh JWT while we waited, we adopt it with no network call; otherwise we
 * refresh from the freshest stored refresh token and commit. Because no sibling
 * refreshes concurrently, an `invalid_grant` here is an unambiguous revocation,
 * not a lost race - it propagates (as a typed error) to the re-login guidance,
 * with none of the old "did the token change since I refreshed" re-read to get
 * wrong. The adopt check compares against the JWT we entered with (`from`), so a
 * forced refresh of that same failing JWT still refreshes rather than re-adopting
 * it. Holding the lock across the bounded token call is the cost of removing the
 * race entirely; see {@link withCredentialsLock} for why that is safe.
 *
 * Two decisions deliberately re-validate against disk at the point of use rather
 * than trusting a pre-lock observation, since acquiring the lock can take tens of
 * seconds: the adopt freshness check re-samples the clock (a JWT that looked fresh
 * at entry may now be within the skew window), and the commit is a compare-and-swap
 * against the token we refreshed from (the record may have been removed or replaced
 * in the bounded double-hold window of LLP 0065).
 *
 * @param {{
 *   target: string,
 *   key: string,
 *   stateDir: string,
 *   identityBase: string,
 *   fetchImpl?: typeof fetch,
 *   from: RemoteOidcRecord,
 *   envName: string,
 * }} args
 * @returns {Promise<{ ok: true, token: string, source: 'file', kind: 'oidc' } | { ok: false, error: string }>}
 * @ref LLP 0058#d5 [implements]: single-flight refresh under the lock - no double-spend, clobber, or lost-race re-login across concurrent hyp processes
 */
async function refreshOidcSession({ target, key, stateDir, identityBase, fetchImpl, from, envName }) {
  return withCredentialsLock(stateDir, async () => {
    const latest = await readOidcRecord(stateDir, key)
    if (!latest) {
      // `hyp remote remove` ran (or a static login replaced the record) before we
      // got the lock. Honor that instead of resurrecting a refreshed session.
      return { ok: false, error: noTokenError(target, envName) }
    }
    // A sibling refreshed (or the user re-logged in) while we waited for the lock:
    // adopt its newer JWT with no token-endpoint call. Freshness is re-checked
    // against the clock now, not the `now` sampled before the (possibly long) lock
    // wait, so we never adopt a sibling token that expired while we waited.
    if (latest.accessJwt !== from.accessJwt && isFresh(latest, Date.now())) {
      return { ok: true, token: latest.accessJwt, source: 'file', kind: 'oidc' }
    }
    // We are the single in-flight refresher. Refresh from the freshest stored
    // refresh token (a sibling may have rotated it to a token whose JWT is itself
    // already stale) and commit. A rotated one-time-use token replaces the
    // consumed one; otherwise the stored token is kept. `org` is fixed for the
    // token's life, so an omitted one keeps the stored value. The commit is a
    // compare-and-swap on `latest.refreshToken`: should the bounded double-hold
    // window have let a concurrent remove or login change the record while we were
    // on the network, we surface the fresh JWT for this in-flight request but leave
    // the newer on-disk state untouched rather than resurrecting or clobbering it.
    const refreshed = await refreshSession({ identityBase, refreshToken: latest.refreshToken, fetchImpl })
    await commitSession(stateDir, key, {
      refreshToken: refreshed.refreshToken || latest.refreshToken,
      accessJwt: refreshed.accessJwt,
      expiresAt: refreshed.expiresAt,
      org: refreshed.org || latest.org,
    }, latest.refreshToken)
    return { ok: true, token: refreshed.accessJwt, source: 'file', kind: 'oidc' }
  })
}

/**
 * Read a target's normalized record inside a held lock, returning it only when
 * it is an oidc session (a static record or absent target yields null). The
 * caller's lock acquisition dropped the parse cache, so this reads from disk.
 *
 * @param {string} stateDir
 * @param {string} target
 * @returns {Promise<RemoteOidcRecord | null>}
 */
async function readOidcRecord(stateDir, target) {
  const rec = (await readCredentials(stateDir))[target]
  return rec && rec.kind === 'oidc' ? rec : null
}

/**
 * Whether a resolved credential can be silently refreshed: an `oidc` or
 * `service` record read from the file. A per-target env override and a
 * `static` token cannot be refreshed. The attach paths call this instead of
 * each re-deriving the kind+source rule, so "what is refreshable" has one
 * owner (LLP 0058 D5).
 *
 * @param {{ source?: 'env' | 'file', kind?: 'static' | 'oidc' | 'service' }} resolved a successful resolveAccessJwt result
 * @returns {boolean}
 */
export function isRefreshable(resolved) {
  return (resolved.kind === 'oidc' || resolved.kind === 'service') && resolved.source === 'file'
}

/**
 * The one-shot refresh + retry policy both attach paths share (LLP 0058 D5):
 * run `op(token)` with the already-resolved token; if `op` reports an auth
 * failure on a refreshable (oidc/file) credential, force one refresh and run
 * `op` once more. Env overrides and static tokens cannot refresh, so their auth
 * failure is returned as-is. The two callers differ only in how `op` detects an
 * auth failure (a thrown 401 for the verb path, an HTTP 401 response for the
 * stdio proxy) and how they format the outcome; the retry decision lives here.
 *
 * `op` returns `{ authFailed, value }` and never throws for an auth failure (it
 * folds it into `value`), so the final attempt's `value` is returned verbatim
 * even when it too failed auth. A `refresh()` that throws (e.g. a typed
 * `invalid_grant`) propagates to the caller, which maps it to re-login guidance.
 *
 * The `ok` result carries the final attempt's `authFailed` so the caller can
 * tell a 401 that *survived* the refresh + retry (a dead credential) from a
 * clean success, and word the guidance accordingly via {@link describeAuthRejection}.
 *
 * @template T
 * @param {{
 *   resolved: { ok: true, token: string, source?: 'env' | 'file', kind?: 'static' | 'oidc' | 'service' },
 *   refresh: () => Promise<{ ok: true, token: string, source?: 'env' | 'file', kind?: 'static' | 'oidc' | 'service' } | { ok: false, error: string }>,
 *   op: (token: string) => Promise<{ authFailed: boolean, value: T }>,
 * }} args
 * @returns {Promise<{ ok: true, value: T, authFailed: boolean } | { ok: false, error: string }>}
 * @ref LLP 0058#d5 [implements]: the 401 -> force refresh -> retry-once policy, one home for both attach paths
 */
export async function attachWithRefresh({ resolved, refresh, op }) {
  const first = await op(resolved.token)
  if (!first.authFailed || !isRefreshable(resolved)) {
    return { ok: true, value: first.value, authFailed: first.authFailed }
  }
  const refreshed = await refresh()
  if (!refreshed.ok) return { ok: false, error: refreshed.error }
  const second = await op(refreshed.token)
  return { ok: true, value: second.value, authFailed: second.authFailed }
}

/**
 * Explain a 401/403 that survived the one-shot refresh + retry, by *why* the
 * credential is dead, so the stdio proxy and the verb attach path advise the
 * user identically (LLP 0058 D5). One home so the two can never drift:
 *  - a refreshable oidc session that still 401s is an expired session: re-login
 *    (exit 2, same as an invalid_grant refresh failure);
 *  - a per-target env override can't be fixed by re-login (it always wins over
 *    the store), so point at the env var (exit 1);
 *  - a static file token re-login *does* replace, so advise re-login (exit 1).
 *
 * @param {{ target: string, status: number, resolved: { source?: 'env' | 'file', kind?: 'static' | 'oidc' | 'service' } }} args
 * @returns {{ message: string, exitCode: number }}
 * @ref LLP 0058#d5 [implements]: 401-after-retry guidance, one home for both attach paths
 */
export function describeAuthRejection({ target, status, resolved }) {
  if (isRefreshable(resolved)) {
    return { message: sessionExpiredMessage(target), exitCode: 2 }
  }
  if (resolved.source === 'env') {
    return {
      message: `remote rejected the credential for '${target}' (HTTP ${status}) - re-login cannot fix an env override; check ${remoteTokenEnvVar(target)}`,
      exitCode: 1,
    }
  }
  return {
    message: `remote rejected the credential for '${target}' (HTTP ${status}) - re-run 'hyp remote login ${target}'`,
    exitCode: 1,
  }
}

/**
 * Whether an `oidc` or `service` record's cached JWT is still safely usable:
 * present and more than the skew window from its parseable expiry.
 *
 * @param {RemoteOidcRecord | RemoteServiceRecord} record
 * @param {number} now
 * @returns {boolean}
 */
function isFresh(record, now) {
  if (!record.accessJwt) return false
  const expiry = Date.parse(record.expiresAt)
  if (Number.isNaN(expiry)) return false
  return expiry - now > REFRESH_SKEW_MS
}

/**
 * The bearer token a record presents as-is (no refresh): the static token, or
 * the oidc or service cached access JWT.
 *
 * @param {RemoteCredentialRecord} record
 * @returns {string}
 */
function bearerOf(record) {
  return record.kind === 'static' ? record.token : record.accessJwt
}

/**
 * The per-target env override, or `undefined`. `HYP_REMOTE_TOKEN_<TARGET>`
 * always wins over the stored file (LLP 0033 §credentials); both resolvers read
 * it through here so the "env always wins" rule has one home.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} target
 * @returns {string | undefined}
 */
function envOverride(env, target) {
  const value = env[remoteTokenEnvVar(target)]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * @param {string} target
 * @param {string} envName
 * @returns {string}
 */
function noTokenError(target, envName) {
  return `no token for '${target}' - run 'hyp remote login ${target}' (or set ${envName})`
}

/**
 * @template T
 * @param {string} stateDir
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withCredentialsLock(stateDir, fn) {
  return withFileLock(`${remoteCredentialsPath(stateDir)}.lock`, async () => {
    rawCache = null
    return fn()
  })
}

/**
 * @param {string} stateDir
 * @param {Record<string, unknown>} map
 * @returns {Promise<void>}
 */
async function writeCredentials(stateDir, map) {
  const finalPath = remoteCredentialsPath(stateDir)
  const log = getLogger('remote')
  // The backend and the outcome only: never a record, a target's secret, or
  // the file's contents.
  const base = { [Attr.COMPONENT]: 'remote', [Attr.OPERATION]: 'remote.credentials_write', backend: 'file' }
  try {
    await atomicWriteJson(finalPath, map, { mode: 0o600 })
  } catch (err) {
    log.warn('remote.credentials_write_failed', {
      ...base,
      [Attr.STATUS]: 'failed',
      [Attr.ERROR_KIND]: /** @type {NodeJS.ErrnoException} */ (err)?.code ?? 'write_failed',
    })
    throw err
  }
  // Re-assert in case the write mode was masked by a permissive umask.
  await fs.chmod(finalPath, 0o600).catch((err) => {
    log.warn('remote.credentials_chmod_failed', {
      ...base,
      [Attr.STATUS]: 'degraded',
      [Attr.ERROR_KIND]: /** @type {NodeJS.ErrnoException} */ (err)?.code ?? 'chmod_failed',
    })
  })
  log.info('remote.credentials_written', { ...base, [Attr.STATUS]: 'ok', target_count: Object.keys(map).length })
  // Invalidate the read cache: our own write must be visible to the next read
  // regardless of mtime resolution.
  rawCache = null
}
