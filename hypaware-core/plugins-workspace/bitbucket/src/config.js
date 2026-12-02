// @ts-check

import { repoSlug } from './keys.js'

/** @import { BitbucketConfig, BitbucketConfigError } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

const KEYS = new Set(['ignore', 'poll_interval', 'token_env', 'email_env'])
// Only a Bitbucket or Atlassian variable name: any other would let config
// send an unrelated secret (GH_TOKEN, a cloud key) to Bitbucket as the credential.
const ENV_NAME = /^(BITBUCKET|ATLASSIAN)_[A-Z0-9_]+$/
/**
 * Atlassian API tokens (`ATATT...`) and Bitbucket access tokens (`ATCTT...`)
 * are legal POSIX identifiers, so the name check alone would accept a pasted
 * secret and persist it into config. The prefix is the discriminator.
 */
const CREDENTIAL = /^AT(ATT|CTT|BB)/
export const MIN_POLL_INTERVAL_MS = 5 * 60_000

/** @param {string} value @returns {number | null} */
export function parseInterval(value) {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value)
  if (!match) return null
  const ms = Number(match[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]] ?? 0)
  // setTimeout fires at once past the 32-bit limit, which would turn a typo into a busy loop.
  return Number.isSafeInteger(ms) && ms <= 2_147_483_647 ? ms : null
}

/**
 * Validate the `[bitbucket]` section. Pure: returns a normalized config or the
 * errors. Config carries env-var names, never a credential.
 *
 * @ref LLP 0629#scope [implements]: ignore, cadence, and credential env-var names are the whole surface
 *
 * @param {unknown} value
 * @returns {{ ok: true, config: BitbucketConfig } | { ok: false, errors: BitbucketConfigError[] }}
 */
export function validateBitbucketConfig(value) {
  /** @type {BitbucketConfigError[]} */
  const errors = []
  /** @param {string} pointer @param {string} message */
  const invalid = (pointer, message) => { errors.push({ pointer, message, errorKind: 'bitbucket_config_invalid' }) }
  if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
    invalid('', 'bitbucket config must be an object')
    return { ok: false, errors }
  }
  const raw = /** @type {Record<string, unknown>} */ (value ?? {})
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) invalid(`/${key}`, `unknown bitbucket config key "${key}"`)

  /** @type {string[]} */
  const ignore = []
  const rawIgnore = raw.ignore ?? []
  if (!Array.isArray(rawIgnore)) invalid('/ignore', 'ignore must be an array')
  else {
    for (const entry of rawIgnore) {
      const slug = repoSlug(entry)
      if (!slug) {
        invalid('/ignore', 'ignore entries must be "workspace/repo" strings')
        break
      }
      ignore.push(slug)
    }
  }

  const poll_interval = raw.poll_interval ?? '24h'
  if (typeof poll_interval !== 'string' || (parseInterval(poll_interval) ?? 0) < MIN_POLL_INTERVAL_MS) {
    invalid('/poll_interval', 'poll_interval must be a duration from 5m to 596h')
  }
  const token_env = readEnvName(raw, 'token_env', 'BITBUCKET_API_TOKEN', invalid)
  const email_env = readEnvName(raw, 'email_env', 'BITBUCKET_EMAIL', invalid)

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, config: { ignore: [...new Set(ignore)].sort(), poll_interval: /** @type {string} */ (poll_interval), token_env, email_env } }
}

/**
 * @param {Record<string, unknown>} raw
 * @param {'token_env' | 'email_env'} key
 * @param {string} fallback
 * @param {(pointer: string, message: string) => void} invalid
 * @returns {string}
 */
function readEnvName(raw, key, fallback, invalid) {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || !ENV_NAME.test(value) || CREDENTIAL.test(value)) {
    invalid(`/${key}`, `${key} must name a BITBUCKET_ or ATLASSIAN_ environment variable (e.g. "${fallback}"), not a credential`)
    return fallback
  }
  return value
}
