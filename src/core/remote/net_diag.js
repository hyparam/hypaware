// @ts-check

/**
 * Log-safe descriptions of the sign-in flow's network calls, so an onboarding
 * failure can be told apart from the log alone (a refused connection, a DNS
 * miss, a TLS interception proxy, a hung server) without a log line ever
 * carrying a token, a code, or a URL's query string.
 */

/** An error code worth repeating: a short identifier, never free text. */
const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/

/**
 * A kind fit for a log line: kept when it is identifier-shaped, else the
 * fallback. A server's refusal can be free text (an identity provider's own
 * message naming a user), which the terminal may show but a log must not.
 *
 * @param {unknown} kind
 * @param {string} fallback
 * @returns {string}
 */
export function safeErrorKind(kind, fallback) {
  return typeof kind === 'string' && SAFE_CODE.test(kind) ? kind : fallback
}

/**
 * Name the network failure behind a thrown fetch error. `fetch` wraps the
 * socket's own error as `cause` (a `TypeError: fetch failed` whose cause
 * carries `ECONNREFUSED`, `ENOTFOUND`, `CERT_HAS_EXPIRED`,
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `ERR_TLS_CERT_ALTNAME_INVALID`, ...), so
 * the chain is walked a few levels and the innermost code wins. An abort is
 * `timeout`: every abort in the sign-in flow is a request timer firing.
 * Only identifier-shaped codes are returned, so a message never reaches a log.
 * Also fits a local failure (an fs errno, a lock timeout's code) given its
 * own `fallback`.
 *
 * @param {unknown} err
 * @param {string} [fallback] the kind when the chain carries no code
 * @returns {string}
 */
export function netErrorKind(err, fallback = 'network_error') {
  /** @type {string | undefined} */
  let found
  let aborted = false
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 4; depth++) {
    const cur = /** @type {{ code?: unknown, name?: unknown, cause?: unknown }} */ (e)
    if (typeof cur.code === 'string' && SAFE_CODE.test(cur.code)) found = cur.code
    if (cur.name === 'AbortError' || cur.name === 'TimeoutError') aborted = true
    e = cur.cause
  }
  if (found) return found
  if (aborted) return 'timeout'
  return fallback
}

/**
 * The host (and port, when not the default) of a URL, for a log line. Never
 * the path or the query, which can carry `state` or a code.
 *
 * @param {string} url
 * @returns {string}
 */
export function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/**
 * Seconds the server's clock runs ahead of this machine's (negative when
 * behind), read from a response's `Date` header. Coarse (the header has
 * one-second resolution and the response took time to arrive), which is
 * enough to spot the minutes or hours of drift that make a fresh token read
 * as expired. `undefined` when there is no readable header.
 *
 * @param {{ headers?: { get?: (name: string) => string | null } } | undefined} response
 * @param {number} [now]
 * @returns {number | undefined}
 */
export function clockSkewSeconds(response, now = Date.now()) {
  const header = response?.headers?.get?.('date')
  if (!header) return undefined
  const server = Date.parse(header)
  if (Number.isNaN(server)) return undefined
  return Math.round((server - now) / 1000)
}
