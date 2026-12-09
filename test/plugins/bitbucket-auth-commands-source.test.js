// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import {
  authorizationHeader, bitbucketAuthorization, bitbucketCredentialsPath, credentialSource, loginBitbucket, logoutBitbucket, readBitbucketAuth,
} from '../../hypaware-core/plugins-workspace/bitbucket/src/auth.js'
import { createBitbucketClient } from '../../hypaware-core/plugins-workspace/bitbucket/src/client.js'
import {
  runBitbucket, runBitbucketBackfill, runBitbucketLogin, runBitbucketLogout, runBitbucketStatus, runBitbucketSync,
} from '../../hypaware-core/plugins-workspace/bitbucket/src/commands.js'
import { validateBitbucketConfig } from '../../hypaware-core/plugins-workspace/bitbucket/src/config.js'
import { readCursors } from '../../hypaware-core/plugins-workspace/bitbucket/src/cursors.js'
import { setBitbucketRuntime } from '../../hypaware-core/plugins-workspace/bitbucket/src/runtime.js'
import { BACKLOG_RETRY_MS, startBitbucketSource } from '../../hypaware-core/plugins-workspace/bitbucket/src/source.js'
import { AUTHOR_UUID, EMAIL, REPO, TOKEN, fakeBitbucketApi } from '../../hypaware-core/smoke/lib/bitbucket_fixture.js'

/**
 * An activated runtime over a hermetic API. Login goes through the global
 * `fetch`, as it does in production, so the fixture swaps it for the test.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ observed?: string[], env?: NodeJS.ProcessEnv, config?: Record<string, unknown> }} [opts]
 */
function fixture(t, opts = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-bitbucket-commands-'))
  const api = fakeBitbucketApi()
  const nativeFetch = globalThis.fetch
  globalThis.fetch = api.fetchImpl
  t.after(() => {
    globalThis.fetch = nativeFetch
    fs.rmSync(stateDir, { recursive: true, force: true })
  })
  let stdout = ''
  let stderr = ''
  /** @type {Array<{ body: string, attributes: Record<string, unknown> }>} */
  const logs = []
  /** @param {string} body @param {Record<string, unknown>} attributes */
  const log = (body, attributes) => { logs.push({ body, attributes }) }
  const config = /** @type {any} */ (validateBitbucketConfig(opts.config)).config
  /** @type {any} */
  const rt = {
    config, stateDir, env: opts.env ?? {},
    log: { info: log, warn: log, error: log },
    storage: { cacheTablePath: () => 'table', appendRows: async () => {} },
    graph: { project: async () => ({ nodesWritten: 0, edgesWritten: 0 }) },
    observedRepos: { list: async () => opts.observed ?? [REPO], lastKnown: () => opts.observed ?? [REPO], revalidationPending: () => false },
    clientFactory: (signal) => createBitbucketClient({ config, stateDir, env: rt.env, signal, fetchImpl: api.fetchImpl }),
  }
  setBitbucketRuntime(rt)
  /** @param {string} [input] piped standard input; never a terminal */
  const ctx = (input) => {
    const stdin = new PassThrough()
    stdin.end(input ?? '')
    return /** @type {any} */ ({ stdin, stdout: { write(chunk) { stdout += chunk; return true } }, stderr: { write(chunk) { stderr += chunk; return true } } })
  }
  return { rt, api, stateDir, logs, ctx, stdout: () => stdout, stderr: () => stderr }
}

// @ref LLP 0629#authentication [tests]: private store, verification before saving, environment override
test('a credential is verified before it is stored, and the store is private', async (t) => {
  const f = fixture(t)
  assert.equal(readBitbucketAuth(f.stateDir), null)
  assert.equal(credentialSource(f.stateDir, f.rt.config, {}), 'none')
  assert.throws(() => bitbucketAuthorization(f.stateDir, f.rt.config, {}), { hypErrorKind: 'bitbucket_auth_required' })

  await assert.rejects(loginBitbucket(f.stateDir, { token: 'wrong-token', email: EMAIL }), { status: 401 })
  assert.equal(fs.existsSync(bitbucketCredentialsPath(f.stateDir)), false, 'a rejected token writes nothing')
  for (const bad of [{ token: '' }, { token: 'two words' }, { token: 'line\nbreak' }, { token: TOKEN, email: 'not-an-email' }, { token: TOKEN, email: 'a b@example.test' }]) {
    await assert.rejects(loginBitbucket(f.stateDir, bad), { hypErrorKind: 'bitbucket_auth_invalid' }, JSON.stringify(bad))
  }
  assert.equal(f.api.calls.length, 1, 'a malformed credential is refused before any request')

  assert.deepEqual(await loginBitbucket(f.stateDir, { token: TOKEN, email: EMAIL }), { uuid: AUTHOR_UUID, nickname: 'dev' })
  const record = readBitbucketAuth(f.stateDir)
  assert.deepEqual({ ...record, generation: undefined }, { generation: undefined, status: 'active', token: TOKEN, email: EMAIL, account: { uuid: AUTHOR_UUID, nickname: 'dev' } })
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(bitbucketCredentialsPath(f.stateDir)).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.dirname(bitbucketCredentialsPath(f.stateDir))).mode & 0o777, 0o700)
  }
  assert.equal(bitbucketAuthorization(f.stateDir, f.rt.config, {}), authorizationHeader(TOKEN, EMAIL))
  assert.match(authorizationHeader(TOKEN, EMAIL), /^Basic /)
  assert.equal(authorizationHeader(TOKEN), `Bearer ${TOKEN}`)

  // The configured environment variables are an explicit override.
  assert.equal(bitbucketAuthorization(f.stateDir, f.rt.config, { BITBUCKET_API_TOKEN: ' env-token ' }), 'Bearer env-token')
  assert.equal(bitbucketAuthorization(f.stateDir, f.rt.config, { BITBUCKET_API_TOKEN: 'env-token', BITBUCKET_EMAIL: EMAIL }), authorizationHeader('env-token', EMAIL))
  assert.equal(credentialSource(f.stateDir, f.rt.config, { BITBUCKET_API_TOKEN: 'env-token' }), 'environment')

  // A rejected re-login leaves the working credential in place.
  await assert.rejects(loginBitbucket(f.stateDir, { token: 'wrong-token' }), { status: 401 })
  assert.equal(readBitbucketAuth(f.stateDir)?.token, TOKEN)
  // An access token authenticates without a user account.
  assert.equal(await loginBitbucket(f.stateDir, { token: TOKEN }), null)
  assert.deepEqual({ ...readBitbucketAuth(f.stateDir), generation: undefined }, { generation: undefined, status: 'active', token: TOKEN })

  await logoutBitbucket(f.stateDir)
  assert.equal(readBitbucketAuth(f.stateDir)?.status, 'logged_out')
  assert.equal(credentialSource(f.stateDir, f.rt.config, {}), 'none')
  assert.doesNotMatch(fs.readFileSync(bitbucketCredentialsPath(f.stateDir), 'utf8'), new RegExp(TOKEN))
})

test('a credential file that is not private, or not valid, is refused rather than used', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t)
  await loginBitbucket(f.stateDir, { token: TOKEN })
  fs.chmodSync(bitbucketCredentialsPath(f.stateDir), 0o644)
  assert.throws(() => readBitbucketAuth(f.stateDir), { hypErrorKind: 'bitbucket_auth_store', message: /not private/ })
  fs.chmodSync(bitbucketCredentialsPath(f.stateDir), 0o600)
  fs.writeFileSync(bitbucketCredentialsPath(f.stateDir), JSON.stringify({ generation: 'g', status: 'active', token: 'has\nnewline' }))
  assert.throws(() => readBitbucketAuth(f.stateDir), { hypErrorKind: 'bitbucket_auth_store' })
})

test('a login that another login or logout overtook does not overwrite the newer choice', async (t) => {
  const f = fixture(t)
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    // The other process logs out while this login is verifying its token.
    await logoutBitbucket(f.stateDir)
    return original(input, init)
  }
  await assert.rejects(loginBitbucket(f.stateDir, { token: TOKEN, email: EMAIL }), { hypErrorKind: 'bitbucket_auth_changed' })
  assert.equal(readBitbucketAuth(f.stateDir)?.status, 'logged_out')
})

// @ref LLP 0629#authentication [tests]: the token arrives on stdin or a prompt, never in argv, and never reaches output or logs
test('login, status, and logout run end to end without printing or logging the token', async (t) => {
  const f = fixture(t)
  assert.equal(await runBitbucketStatus([], f.ctx()), 1)
  assert.match(f.stderr(), /no credential; run `hyp bitbucket login` or set BITBUCKET_API_TOKEN/)

  assert.equal(await runBitbucketLogin(['--email', EMAIL], f.ctx(`${TOKEN}\n`)), 0)
  assert.match(f.stdout(), /Signed in to Bitbucket as dev\./)
  assert.equal(readBitbucketAuth(f.stateDir)?.email, EMAIL)
  assert.equal(await runBitbucketStatus([], f.ctx()), 0)
  assert.match(f.stdout(), /credential source: stored login, API token\.\nBitbucket account: dev\./)

  assert.equal(await runBitbucketLogin([`--email=${EMAIL}`], f.ctx('wrong-token')), 1)
  assert.match(f.stderr(), /hyp bitbucket login: Bitbucket: HTTP 401/)
  assert.equal(await runBitbucketLogin([], f.ctx('')), 2, 'no token on stdin')
  assert.equal(await runBitbucketLogin([], f.ctx(TOKEN)), 0)
  assert.match(f.stdout(), /Bitbucket accepted the token; it is stored\./)
  assert.equal(readBitbucketAuth(f.stateDir)?.email, undefined)

  assert.equal(await runBitbucketLogout([], f.ctx()), 0)
  assert.match(f.stdout(), /stored credential removed/)
  assert.equal(await runBitbucketStatus([], f.ctx()), 1)

  // The environment override is reported, not hidden, by every command.
  f.rt.env = { BITBUCKET_API_TOKEN: TOKEN, BITBUCKET_EMAIL: EMAIL }
  assert.equal(await runBitbucketStatus([], f.ctx()), 0)
  assert.match(f.stdout(), /credential source: environment \(BITBUCKET_API_TOKEN\), API token\./)
  assert.equal(await runBitbucketLogout([], f.ctx()), 0)
  assert.match(f.stdout(), /Environment override BITBUCKET_API_TOKEN remains active/)

  const everything = f.stdout() + f.stderr() + JSON.stringify(f.logs)
  assert.doesNotMatch(everything, new RegExp(`${TOKEN}|wrong-token`))
  assert.ok(f.logs.some((l) => l.body === 'bitbucket.login_completed' && l.attributes.kind === 'api_token'))
  assert.ok(f.logs.some((l) => l.body === 'bitbucket.login_failed' && l.attributes.error_kind === 'bitbucket_api_error'))
})

test('commands validate their arguments and never take a token as one', async (t) => {
  const f = fixture(t)
  assert.equal(await runBitbucket([], f.ctx()), 0)
  assert.match(f.stdout(), /hyp bitbucket <connect\|login\|logout\|status\|backfill\|sync>/)
  for (const [fn, argv] of /** @type {const} */ ([
    [runBitbucketLogin, ['--token', TOKEN]], [runBitbucketLogin, [TOKEN]], [runBitbucketLogin, ['--email']],
    [runBitbucketLogout, ['--all']], [runBitbucketStatus, ['x']], [runBitbucketSync, ['acme/widgets']],
    [runBitbucketBackfill, ['--force']], [runBitbucketBackfill, ['acme']], [runBitbucketBackfill, ['acme/widgets', 'a/b/c']],
  ])) assert.equal(await fn([...argv], f.ctx(TOKEN)), 2, argv.join(' '))
  assert.equal(readBitbucketAuth(f.stateDir), null, 'a refused invocation stores nothing')
  assert.equal(f.api.calls.length, 0)
  assert.doesNotMatch(f.stderr(), new RegExp(TOKEN))
})

test('sync and backfill report counts, bounded work, and failures through the exit code', async (t) => {
  const f = fixture(t, { env: { BITBUCKET_API_TOKEN: TOKEN, BITBUCKET_EMAIL: EMAIL } })
  assert.equal(await runBitbucketSync([], f.ctx()), 0)
  assert.match(f.stdout(), /bitbucket sync: 8 event\(s\) across 1 repo\(s\), \d+ request\(s\)\n/)
  assert.equal(await runBitbucketBackfill(['Acme/Widgets'], f.ctx()), 0)
  assert.match(f.stdout(), /bitbucket backfill: 8 event\(s\) across 1 repo\(s\)/)

  f.rt.env = { BITBUCKET_API_TOKEN: 'wrong-token' }
  assert.equal(await runBitbucketSync([], f.ctx()), 1)
  assert.match(f.stderr(), / {2}! acme\/widgets: Bitbucket: HTTP 401/)

  const ignored = fixture(t, { env: { BITBUCKET_API_TOKEN: TOKEN }, config: { ignore: [REPO] } })
  assert.equal(await runBitbucketBackfill([REPO], ignored.ctx()), 1)
  assert.match(ignored.stderr(), /every named repository is excluded by ignore\[\]/)
})

test('with nothing signed in, sync and backfill say so and count no request they did not send', async (t) => {
  const none = fixture(t, { observed: [] })
  assert.equal(await runBitbucketSync([], none.ctx()), 0, 'nothing to do exits 0, as hyp github sync does')
  assert.match(none.stdout(), /bitbucket sync: 0 event\(s\) across 0 repo\(s\), 0 request\(s\)\n/)
  assert.match(none.stderr(), /hyp bitbucket sync: no credential; run `hyp bitbucket login` or set BITBUCKET_API_TOKEN/)
  assert.equal(await runBitbucketBackfill([], none.ctx()), 0)
  assert.match(none.stderr(), /hyp bitbucket backfill: no credential; run `hyp bitbucket login`/)

  const named = fixture(t)
  assert.equal(await runBitbucketBackfill([REPO], named.ctx()), 1)
  assert.match(named.stdout(), /bitbucket backfill: 0 event\(s\) across 1 repo\(s\), 0 request\(s\)\n/)
  assert.match(named.stderr(), / {2}! acme\/widgets: Bitbucket: no credential/)
  assert.equal(named.api.calls.length, 0, 'nothing reached the API')

  const signedIn = fixture(t, { observed: [], env: { BITBUCKET_API_TOKEN: TOKEN } })
  assert.equal(await runBitbucketSync([], signedIn.ctx()), 0)
  assert.doesNotMatch(signedIn.stderr(), /no credential/)
})

test('logout with nothing stored says so instead of claiming a removal', async (t) => {
  const f = fixture(t)
  assert.equal(await runBitbucketLogout([], f.ctx()), 0)
  assert.match(f.stdout(), /Bitbucket: no stored credential to remove\.\n/)
  assert.doesNotMatch(f.stdout(), /stored credential removed/)
  assert.equal(await logoutBitbucket(f.stateDir), false)
  assert.equal(await runBitbucketLogin([], f.ctx(TOKEN)), 0)
  assert.equal(await logoutBitbucket(f.stateDir), true)
})

// @ref LLP 0629#capture [tests]: short first delay, completion-relative ticks, backlog cadence, cancellable stop
test('the source schedules a short first tick, reports its health, and stops cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, { config: { poll_interval: '1h' } })
  const source = await startBitbucketSource()
  t.after(() => source.stop())
  /** @returns {Promise<any>} */
  const status = async () => /** @type {any} */ (await source.status?.())
  const settled = async () => {
    while ((await status()).details.in_flight) await new Promise((resolve) => setImmediate(resolve))
  }

  let s = await status()
  assert.equal(s.state, 'ready')
  assert.match(s.message, /no Bitbucket credential; run `hyp bitbucket login`/)
  assert.deepEqual([s.details.credential, s.details.in_flight, s.details.backlog_pending, s.details.last_tick_at], ['none', false, false, null])
  assert.ok(s.details.next_tick_at, 'the first tick is scheduled')

  t.mock.timers.tick(5 * 60_000 - 1)
  assert.equal((await status()).details.in_flight, false, 'nothing runs before the first delay')
  t.mock.timers.tick(1)
  await settled()
  s = await status()
  assert.match(s.lastError, /no credential/, 'a missing credential is the source error, not a crash')
  assert.equal(s.details.last_success_at, null)

  // A daemon picks up a login on its next tick, with no restart.
  await loginBitbucket(f.stateDir, { token: TOKEN, email: EMAIL })
  t.mock.timers.tick(60 * 60_000)
  await settled()
  s = await status()
  assert.equal(s.lastError, undefined)
  assert.match(s.message, /polling session-observed Bitbucket repositories every 1h/)
  assert.deepEqual([s.details.credential, s.details.last_inventory_repos, s.details.last_repo_count, s.details.backlog_pending], ['login', 1, 1, false])
  assert.ok(s.details.last_success_at)

  // An ordinary tick waits the whole interval; nothing fires at the backlog cadence.
  t.mock.timers.tick(BACKLOG_RETRY_MS)
  assert.equal((await status()).details.in_flight, false)

  await source.stop()
  assert.equal((await status()).details.next_tick_at, null)
  t.mock.timers.tick(24 * 60 * 60_000)
  assert.equal((await status()).details.in_flight, false, 'a stopped source schedules nothing')
})

test('a restarted source keeps a recorded backlog on the backlog cadence', async (t) => {
  const { runBitbucketCaptureTick } = await import('../../hypaware-core/plugins-workspace/bitbucket/src/capture.js')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, { env: { BITBUCKET_API_TOKEN: TOKEN, BITBUCKET_EMAIL: EMAIL } })
  await runBitbucketCaptureTick(f.rt, { requestLimit: 2 })
  assert.equal(readCursors(f.stateDir).pending, true)
  const source = await startBitbucketSource()
  t.after(() => source.stop())
  /** @returns {Promise<any>} */
  const status = async () => /** @type {any} */ (await source.status?.())
  assert.equal((await status()).details.backlog_pending, true, 'read from the sidecar, not remembered')
  t.mock.timers.tick(5 * 60_000)
  while ((await status()).details.in_flight) await new Promise((resolve) => setImmediate(resolve))
  const s = await status()
  assert.deepEqual([s.details.backlog_pending, s.rowsWritten > 0, s.lastError], [false, true, undefined], 'the resumed tick retired the backlog')
})
