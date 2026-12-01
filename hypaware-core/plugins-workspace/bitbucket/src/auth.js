// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJsonSync, withFileLock } from 'hypaware/core/util'
import { accountId } from './keys.js'
import { bitbucketError, bitbucketJson } from './http.js'

/** @import { BitbucketAccount, BitbucketAuth, BitbucketConfig, RequestOptions } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

/** @param {string} stateDir */
export function bitbucketCredentialsPath(stateDir) {
  return path.join(stateDir, 'auth', 'credentials.json')
}

/** @param {string} stateDir */
function privateDirectory(stateDir) {
  const dir = path.dirname(bitbucketCredentialsPath(stateDir))
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(dir).isDirectory()) throw bitbucketError('auth_store', 'credential directory is not a directory')
  fs.chmodSync(dir, 0o700)
}

/** A token or email as one header-safe line. @param {unknown} value @param {number} max */
function oneLine(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\x00-\x1f\x7f]/.test(value)
}

/**
 * Read the stored credential, refusing a file that is not private. Null when
 * nobody has logged in.
 *
 * @param {string} stateDir
 * @returns {BitbucketAuth | null}
 */
export function readBitbucketAuth(stateDir) {
  try {
    const file = bitbucketCredentialsPath(stateDir)
    const dir = fs.lstatSync(path.dirname(file))
    const stat = fs.lstatSync(file)
    if (!dir.isDirectory() || !stat.isFile() || stat.size > 64 * 1024 ||
        (process.platform !== 'win32' && ((dir.mode | stat.mode) & 0o077) !== 0)) throw new Error()
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!data || typeof data.generation !== 'string' || !['active', 'logged_out'].includes(data.status)) throw new Error()
    if (data.status === 'active' && (!oneLine(data.token, 4096) || (data.email !== undefined && !oneLine(data.email, 320)))) throw new Error()
    return data
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code
    if (code === 'ENOENT') return null
    // An errno is an environment problem, not corruption: advising a re-login
    // for it would overwrite a working credential.
    if (typeof code === 'string') throw bitbucketError('auth_store', `credential file read failed (${code}); retry, and only log in again if it persists`)
    throw bitbucketError('auth_store', 'credential file is invalid or not private; run `hyp bitbucket login` again')
  }
}

/** @param {string} stateDir @param {BitbucketAuth} record */
function write(stateDir, record) {
  privateDirectory(stateDir)
  atomicWriteJsonSync(bitbucketCredentialsPath(stateDir), record, { mode: 0o600 })
  fs.chmodSync(bitbucketCredentialsPath(stateDir), 0o600)
}

/** @template T @param {string} stateDir @param {() => Promise<T>} fn */
function locked(stateDir, fn) {
  privateDirectory(stateDir)
  return withFileLock(`${bitbucketCredentialsPath(stateDir)}.lock`, fn)
}

/**
 * The `Authorization` header value for a credential: HTTP Basic for an API
 * token paired with its account email, Bearer for an access token.
 *
 * @param {string} token
 * @param {string} [email]
 */
export function authorizationHeader(token, email) {
  return email ? `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}` : `Bearer ${token}`
}

/**
 * Ask the API who a credential belongs to. An access token has no user, and
 * an API token scoped to repositories alone cannot read its own account; both
 * answer 403 or 404, which still proves the credential authenticated, so they
 * yield null. Only a rejected credential (401) fails.
 *
 * @param {string} authorization
 * @param {RequestOptions} [opts]
 * @returns {Promise<BitbucketAccount | null>}
 */
export async function bitbucketIdentity(authorization, opts = {}) {
  try {
    const user = await bitbucketJson('/user?fields=uuid,nickname,display_name', authorization, opts)
    const uuid = accountId(user.uuid)
    if (!uuid) throw bitbucketError('response', 'invalid account in API response')
    const name = typeof user.nickname === 'string' && user.nickname ? user.nickname : user.display_name
    return { uuid, nickname: typeof name === 'string' ? name.slice(0, 120) : uuid }
  } catch (err) {
    const status = /** @type {{ status?: number }} */ (err)?.status
    if (status === 403 || status === 404) return null
    throw err
  }
}

/**
 * Verify a credential and store it. Verification runs before anything is
 * written, so a rejected token never replaces a working one; the generation
 * lets a concurrent login or logout win instead of being overwritten.
 *
 * @ref LLP 0629#authentication [implements]: verified before saving, private 0700/0600 store, superseding generation
 *
 * @param {string} stateDir
 * @param {{ token: string, email?: string } & RequestOptions} opts
 * @returns {Promise<BitbucketAccount | null>}
 */
export async function loginBitbucket(stateDir, opts) {
  if (!oneLine(opts.token, 4096) || (opts.email !== undefined && (!oneLine(opts.email, 320) || !opts.email.includes('@')))) {
    throw bitbucketError('auth_invalid', 'the token or email is empty or malformed')
  }
  const before = readBitbucketAuth(stateDir)?.generation
  const account = await bitbucketIdentity(authorizationHeader(opts.token, opts.email), opts)
  await locked(stateDir, async () => {
    if (opts.signal?.aborted) throw bitbucketError('cancelled', 'login cancelled')
    if (readBitbucketAuth(stateDir)?.generation !== before) throw bitbucketError('auth_changed', 'another login or logout superseded this login')
    write(stateDir, {
      generation: randomUUID(),
      status: 'active',
      token: opts.token,
      ...(opts.email ? { email: opts.email } : {}),
      ...(account ? { account } : {}),
    })
  })
  return account
}

/**
 * @param {string} stateDir
 * @returns {Promise<boolean>} whether an active credential was there to remove
 */
export function logoutBitbucket(stateDir) {
  return locked(stateDir, async () => {
    // An unreadable or non-private file is replaced too, so it counts as stored.
    let removed = true
    try { removed = readBitbucketAuth(stateDir)?.status === 'active' } catch { /* replaced below */ }
    // Written either way, so a login still in flight is superseded.
    write(stateDir, { generation: randomUUID(), status: 'logged_out' })
    return removed
  })
}

/**
 * Where the effective credential comes from, without resolving it.
 *
 * @param {string} stateDir
 * @param {BitbucketConfig} config
 * @param {NodeJS.ProcessEnv} env
 * @returns {'environment' | 'login' | 'none'}
 */
export function credentialSource(stateDir, config, env) {
  if (env[config.token_env]?.trim()) return 'environment'
  return readBitbucketAuth(stateDir)?.status === 'active' ? 'login' : 'none'
}

/**
 * Resolve the `Authorization` header for one request. The configured
 * environment variables are an explicit override; otherwise the stored login.
 * Read per request, so a daemon picks up a login or logout without a restart.
 *
 * @ref LLP 0629#authentication [implements]: environment overrides the stored login; no credential means no request
 *
 * @param {string} stateDir
 * @param {BitbucketConfig} config
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function bitbucketAuthorization(stateDir, config, env) {
  const token = env[config.token_env]?.trim()
  if (token) return authorizationHeader(token, env[config.email_env]?.trim() || undefined)
  const record = readBitbucketAuth(stateDir)
  if (record?.status !== 'active' || !record.token) {
    throw bitbucketError('auth_required', `no credential; run \`hyp bitbucket login\` or set ${config.token_env}`)
  }
  return authorizationHeader(record.token, record.email)
}
