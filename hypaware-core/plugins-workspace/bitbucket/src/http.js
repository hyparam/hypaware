// @ts-check

/** @import { BitbucketError, RequestOptions } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

export const API_BASE = 'https://api.bitbucket.org/2.0'
const MAX_BYTES = 8 * 1024 * 1024
const REDIRECTS = new Set([301, 302, 303, 307, 308])

/**
 * @param {string} kind
 * @param {string} message
 * @param {number} [status]
 * @returns {BitbucketError}
 */
export function bitbucketError(kind, message, status) {
  const error = /** @type {BitbucketError} */ (new Error(`Bitbucket: ${message}`))
  error.hypErrorKind = `bitbucket_${kind}`
  if (status !== undefined) error.status = status
  return error
}

/**
 * Resolve a path or a provider continuation against the API base and refuse
 * anything that does not address it. A continuation is read out of a response
 * body or back from the cursor sidecar, and the request that follows carries
 * the credential, so neither source may choose the host. The check is on the
 * built URL: `@evil.test/x` is not absolute, joins onto the base, and reads
 * back with `evil.test` as its authority.
 *
 * @param {string} pathOrUrl
 * @param {string} [baseUrl]
 * @returns {string}
 */
export function pinnedUrl(pathOrUrl, baseUrl = API_BASE) {
  const base = new URL(baseUrl)
  const url = URL.parse(pathOrUrl) ?? URL.parse(`${baseUrl}${pathOrUrl}`)
  const ok = url && url.origin === base.origin && url.protocol === base.protocol && !url.username && !url.password &&
    (url.pathname === base.pathname || url.pathname.startsWith(`${base.pathname}/`))
  if (!ok) throw bitbucketError('foreign_origin', 'continuation URL refused: it does not address the Bitbucket API')
  return url.href
}

/**
 * One authenticated GET returning parsed JSON. The response is size-capped and
 * deadline-bound; a non-OK status never has its body read, and no error
 * carries a URL query, a body, or a transport cause. A redirect is followed
 * once and only to the pinned origin, which the pull request diffstat needs.
 *
 * @param {string} pathOrUrl
 * @param {string} authorization  the complete `Authorization` header value
 * @param {RequestOptions & { baseUrl?: string }} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function bitbucketJson(pathOrUrl, authorization, opts = {}) {
  let url = pinnedUrl(pathOrUrl, opts.baseUrl)
  const timeout = AbortSignal.timeout(30_000)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  try {
    /** @type {Response} */
    let response
    for (let hop = 0; ; hop++) {
      response = await (opts.fetchImpl ?? fetch)(url, {
        headers: { Accept: 'application/json', Authorization: authorization, 'User-Agent': '@hypaware/bitbucket' },
        redirect: 'manual',
        signal,
      })
      const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null
      if (!location || hop >= 1) break
      await response.body?.cancel().catch(() => {})
      url = pinnedUrl(new URL(location, url).href, opts.baseUrl)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const status = response.status
      const hint = status === 401 ? '; check the credential or run `hyp bitbucket login` again'
        : status === 403 ? '; the credential lacks read access to this resource'
        : status === 429 ? '; the hourly API rate limit was reached'
        : ''
      throw bitbucketError(status === 429 ? 'rate_limited' : 'api_error', `HTTP ${status} for GET ${new URL(url).pathname}${hint}`, status)
    }
    const reader = response.body?.getReader()
    if (!reader) throw bitbucketError('response', 'empty API response')
    const chunks = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_BYTES) throw bitbucketError('response', 'API response exceeds the size limit')
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw bitbucketError('response', 'invalid API response')
    return data
  } catch (err) {
    if (opts.signal?.aborted) throw bitbucketError('cancelled', 'operation cancelled')
    if (timeout.aborted) throw bitbucketError('timeout', 'API request timed out')
    if (/** @type {BitbucketError} */ (err)?.hypErrorKind) throw err
    throw bitbucketError('network', 'API request failed or returned invalid data')
  }
}
