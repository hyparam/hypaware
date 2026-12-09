// @ts-check

/**
 * The sign-in flow's diagnostics: a failure has to be identifiable from the
 * log alone (refused connection, DNS miss, TLS proxy, HTTP status), and no
 * log line may carry the login state, the one-time code, or a token.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { clockSkewSeconds, hostOf, netErrorKind, safeErrorKind } from '../../src/core/remote/net_diag.js'
import { startLoginPoller } from '../../src/core/remote/login_poll.js'
import { exchangeCode } from '../../src/core/remote/identity_client.js'
import { openBrowser } from '../../src/core/util/open_browser.js'
import { withLogRecords } from '../helpers/log_records.js'
import { EventEmitter } from 'node:events'

/** @param {string} code */
function fetchFailed(code) {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code} 10.0.0.1:443`), { code }) })
}

test('netErrorKind reads the socket code off a fetch failure cause', () => {
  assert.equal(netErrorKind(fetchFailed('ECONNREFUSED')), 'ECONNREFUSED')
  assert.equal(netErrorKind(fetchFailed('ENOTFOUND')), 'ENOTFOUND')
  assert.equal(netErrorKind(fetchFailed('UNABLE_TO_VERIFY_LEAF_SIGNATURE')), 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
  assert.equal(netErrorKind(fetchFailed('ERR_TLS_CERT_ALTNAME_INVALID')), 'ERR_TLS_CERT_ALTNAME_INVALID')
})

test('netErrorKind names an abort a timeout and falls back without a code', () => {
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  assert.equal(netErrorKind(abort), 'timeout')
  assert.equal(netErrorKind(new Error('boom')), 'network_error')
  assert.equal(netErrorKind(new Error('boom'), 'store_failed'), 'store_failed')
  assert.equal(netErrorKind('a string'), 'network_error')
  assert.equal(netErrorKind(null), 'network_error')
})

test('netErrorKind never returns free text as a code', () => {
  const err = Object.assign(new Error('x'), { code: 'not a code: secret=abc' })
  assert.equal(netErrorKind(err), 'network_error')
})

test('hostOf keeps the host and drops the path and query', () => {
  assert.equal(hostOf('https://id.example.com/v1/identity/login/poll?state=abc'), 'id.example.com')
  assert.equal(hostOf('http://127.0.0.1:8080/token'), '127.0.0.1:8080')
  assert.equal(hostOf('not a url'), '')
})

test('clockSkewSeconds reads the Date header against the local clock', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  const res = { headers: { get: (/** @type {string} */ n) => (n === 'date' ? 'Thu, 01 Jan 2026 00:05:00 GMT' : null) } }
  assert.equal(clockSkewSeconds(res, now), 300)
  assert.equal(clockSkewSeconds({ headers: { get: () => null } }, now), undefined)
  assert.equal(clockSkewSeconds({ headers: { get: () => 'garbage' } }, now), undefined)
  assert.equal(clockSkewSeconds(undefined, now), undefined)
})

test('the poller logs each failure class once and an outcome with poll count, never the state', async () => {
  const state = 'deadbeefdeadbeefdeadbeefdeadbeef'
  const code = 'one-time-code-xyz'
  let i = 0
  const fetchImpl = /** @type {any} */ (async () => {
    i += 1
    if (i <= 3) throw fetchFailed('ECONNREFUSED')
    if (i === 4) return { status: 503, headers: { get: () => null }, text: async () => '{}' }
    if (i === 5) return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ status: 'pending' }) }
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ status: 'complete', code }) }
  })
  const { records } = await withLogRecords(async () => {
    const poller = startLoginPoller({ identityBase: 'https://id.example.com/v1/identity', state, fetchImpl, intervalMs: 0, sleep: async () => {} })
    return poller.waitForCode()
  })
  const transient = records.filter((r) => r.body === 'remote.login_poll_transient')
  assert.deepEqual(transient.map((r) => r.attributes.error_kind), ['ECONNREFUSED', 'http_503'])
  const done = records.find((r) => r.body === 'remote.login_poll_complete')
  assert.equal(done.attributes.poll_count, 6)
  assert.equal(done.attributes.transient_failures, 4)
  assert.equal(done.attributes.browser_reached_server, true)
  assert.equal(done.attributes.host, 'id.example.com')
  const dump = JSON.stringify(records)
  assert.ok(!dump.includes(state), 'the login state reached a log')
  assert.ok(!dump.includes(code), 'the one-time code reached a log')
})

test('the poller timeout reports whether the browser ever reached the server', async () => {
  const fetchImpl = /** @type {any} */ (async () => ({ status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ error: 'unknown_state' }) }))
  const { records } = await withLogRecords(async () => {
    const poller = startLoginPoller({ identityBase: 'https://id.example.com', state: 's', fetchImpl, timeoutMs: 0, sleep: async () => {} })
    await assert.rejects(poller.waitForCode())
  })
  const failed = records.find((r) => r.body === 'remote.login_poll_error')
  assert.equal(failed.attributes.error_kind, 'timeout')
  assert.equal(failed.attributes.browser_reached_server, false)
  assert.equal(failed.attributes.transient_failures, 0)
})

test('a refusal in free text is logged as login_refused, a code as itself', async () => {
  assert.equal(safeErrorKind('access_denied', 'login_refused'), 'access_denied')
  assert.equal(safeErrorKind('user ann@acme.com is not in org acme', 'login_refused'), 'login_refused')
  for (const [error, logged] of [['user ann@acme.com is not in org acme', 'login_refused'], ['access_denied', 'access_denied']]) {
    const fetchImpl = /** @type {any} */ (async () => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ status: 'failed', error }) }))
    const { records } = await withLogRecords(async () => {
      const poller = startLoginPoller({ identityBase: 'https://id.example.com', state: 's', fetchImpl, sleep: async () => {} })
      await assert.rejects(poller.waitForCode(), (err) => /** @type {any} */ (err).callbackError === error)
    })
    const failed = records.find((r) => r.body === 'remote.login_poll_error')
    assert.equal(failed.attributes.error_kind, logged)
    assert.ok(!JSON.stringify(records).includes('ann@acme.com'))
  }
})

test('a token exchange network failure logs host and code, never the code or verifier', async () => {
  const fetchImpl = /** @type {any} */ (async () => { throw fetchFailed('CERT_HAS_EXPIRED') })
  const { records } = await withLogRecords(async () => {
    await assert.rejects(exchangeCode({ identityBase: 'https://id.example.com/v1/identity', code: 'secret-code', codeVerifier: 'secret-verifier', fetchImpl }))
  })
  const logged = records.find((r) => r.body === 'remote.token_network_error')
  assert.equal(logged.attributes.error_kind, 'CERT_HAS_EXPIRED')
  assert.equal(logged.attributes.host, 'id.example.com')
  assert.equal(typeof logged.attributes.duration_ms, 'number')
  const dump = JSON.stringify(records)
  assert.ok(!dump.includes('secret-code'))
  assert.ok(!dump.includes('secret-verifier'))
})

test('a token exchange HTTP rejection logs the status and clock skew', async () => {
  const fetchImpl = /** @type {any} */ (async () => ({
    ok: false,
    status: 400,
    headers: { get: (/** @type {string} */ n) => (n === 'date' ? new Date(Date.now() + 3_600_000).toUTCString() : null) },
    text: async () => JSON.stringify({ error: 'invalid_grant' }),
  }))
  const { records } = await withLogRecords(async () => {
    await assert.rejects(exchangeCode({ identityBase: 'https://id.example.com', code: 'c', codeVerifier: 'v', fetchImpl }))
  })
  const logged = records.find((r) => r.body === 'remote.token_error')
  assert.equal(logged.attributes.http_status, 400)
  assert.equal(logged.attributes.error_kind, 'invalid_grant')
  assert.ok(Math.abs(logged.attributes.clock_skew_s - 3600) <= 2)
})

test('the browser opener logs which opener ran and how it failed, never the URL', async () => {
  const child = Object.assign(new EventEmitter(), { unref() {} })
  const spawnImpl = /** @type {any} */ (() => child)
  const { records } = await withLogRecords(async () => {
    assert.equal(openBrowser('https://id.example.com/login/start?state=s3cret', { platform: 'linux', spawnImpl }), true)
    child.emit('exit', 3, null)
  })
  assert.equal(records.find((r) => r.body === 'browser.open_spawned').attributes.opener, 'xdg-open')
  const failed = records.find((r) => r.body === 'browser.open_failed')
  assert.equal(failed.attributes.error_kind, 'opener_exit_nonzero')
  assert.equal(failed.attributes.exit_code, 3)
  assert.ok(!JSON.stringify(records).includes('s3cret'))
})
