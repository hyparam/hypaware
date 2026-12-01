// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { IdentityClient } from '../../hypaware-core/plugins-workspace/central/src/identity_client.js'
import { writeLoginSeed } from '../../src/core/remote/gateway_seed.js'

const DAY = 24 * 60 * 60

/** Fixed wall clock so JWT lifetime math is deterministic. */
const NOW_SEC = 1_900_000_000
const now = () => NOW_SEC * 1000

/**
 * Minimal unsigned JWT carrying a `sub` claim, matching what the client
 * decodes (never verifies) to recover the gateway id.
 * @param {string} sub
 */
function fakeJwt(sub) {
  const b64 = (/** @type {object} */ obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${b64({ alg: 'none' })}.${b64({ sub })}.sig`
}

/** Fake central server counting bootstrap/refresh hits. */
function makeFetch() {
  const calls = { bootstrap: 0, refresh: 0 }
  /** @type {typeof fetch} */
  const fetchFn = async (url) => {
    const u = String(url)
    if (u.endsWith('/v1/identity/bootstrap')) {
      calls.bootstrap += 1
      return new Response(
        JSON.stringify({ jwt: fakeJwt(`gw-boot-${calls.bootstrap}`), expires_at: NOW_SEC + 30 * DAY }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (u.endsWith('/v1/identity/refresh')) {
      calls.refresh += 1
      return new Response(
        JSON.stringify({ jwt: fakeJwt(`gw-refresh-${calls.refresh}`), expires_at: NOW_SEC + 60 * DAY }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response('{"error":"not_found"}', { status: 404 })
  }
  return { fetchFn, calls }
}

function tmpIdentityPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-login-seed-'))
  return path.join(dir, 'identity.json')
}

/** @param {string} persistedPath */
function seedArgs(persistedPath) {
  return {
    persistedPath,
    centralUrl: 'https://central-a.example',
    jwt: fakeJwt('gw-login'),
    expiresAt: NOW_SEC + 30 * DAY,
    gatewayId: 'gw-login',
  }
}

test('writeLoginSeed writes a 0600 login-origin identity stamped with the central URL', () => {
  const persistedPath = tmpIdentityPath()
  const { replaced } = writeLoginSeed(seedArgs(persistedPath))
  assert.equal(replaced, undefined)
  const persisted = JSON.parse(fs.readFileSync(persistedPath, 'utf8'))
  assert.equal(persisted.origin, 'login')
  assert.equal(persisted.central_url, 'https://central-a.example')
  assert.equal(persisted.gateway_id, 'gw-login')
  assert.equal(persisted.expires_at, NOW_SEC + 30 * DAY)
  assert.equal(persisted.bootstrap_token_fp, undefined)
  if (process.platform !== 'win32') assert.equal(fs.statSync(persistedPath).mode & 0o777, 0o600)
})

test('writeLoginSeed returns the identity it displaced', () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const again = writeLoginSeed({ ...seedArgs(persistedPath), gatewayId: 'gw-login-2', jwt: fakeJwt('gw-login-2') })
  assert.equal(again.replaced?.gateway_id, 'gw-login')
  assert.equal(again.replaced?.origin, 'login')
})

test('acquire() loads a login seed with no bootstrap token configured (LLP 0061 D2/D3)', async () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const { fetchFn, calls } = makeFetch()
  const client = new IdentityClient({
    centralUrl: 'https://central-a.example', persistedPath, fetchFn, now,
  })
  const source = await client.acquire()
  assert.equal(source, 'loaded')
  assert.equal(calls.bootstrap, 0)
  assert.equal(await client.getCurrentJwt(), seedArgs(persistedPath).jwt)
})

test('a configured bootstrap token does not re-bootstrap over a same-URL login seed (LLP 0061 D3)', async () => {
  // The login seed has no bootstrap_token_fp; without the origin exemption the
  // mint-changed guard would read that as a swapped token and clobber the seed
  // on every daemon start.
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const { fetchFn, calls } = makeFetch()
  const source = await new IdentityClient({
    centralUrl: 'https://central-a.example', bootstrapToken: 'token-a', persistedPath, fetchFn, now,
  }).acquire()
  assert.equal(source, 'loaded')
  assert.equal(calls.bootstrap, 0)
})

test('a login seed for a different URL still re-bootstraps when a token is configured (LLP 0061 D4)', async () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const { fetchFn, calls } = makeFetch()
  const source = await new IdentityClient({
    centralUrl: 'https://central-b.example', bootstrapToken: 'token-b', persistedPath, fetchFn, now,
  }).acquire()
  assert.equal(source, 'bootstrapped')
  assert.equal(calls.bootstrap, 1)
})

test('a re-point with no token refuses a login seed and points at re-login, not hyp join', async () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const { fetchFn, calls } = makeFetch()
  await assert.rejects(
    new IdentityClient({ centralUrl: 'https://central-b.example', persistedPath, fetchFn, now }).acquire(),
    /central URL mismatch.*`hyp remote login <name>` for a remote that points at https:\/\/central-b\.example.*`hyp remote add <name> https:\/\/central-b\.example`/s
  )
  assert.equal(calls.bootstrap, 0)
  assert.equal(calls.refresh, 0)
})

test('a login seed under the new built-in host loads when config names its old host', async () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed({ ...seedArgs(persistedPath), centralUrl: 'https://api.hypaware.ai' })
  const { fetchFn, calls } = makeFetch()
  const source = await new IdentityClient({
    centralUrl: 'https://hypaware.hyperparam.app', persistedPath, fetchFn, now,
  }).acquire()
  assert.equal(source, 'loaded')
  assert.equal(calls.bootstrap, 0)
})

test('refresh preserves the login origin and central_url on the persisted identity', async () => {
  const persistedPath = tmpIdentityPath()
  // Expires inside the 24h refresh window, so acquire() refreshes immediately.
  writeLoginSeed({ ...seedArgs(persistedPath), expiresAt: NOW_SEC + 60 * 60 })
  const { fetchFn, calls } = makeFetch()
  const source = await new IdentityClient({
    centralUrl: 'https://central-a.example', persistedPath, fetchFn, now,
  }).acquire()
  assert.equal(source, 'refreshed')
  assert.equal(calls.refresh, 1)
  const persisted = JSON.parse(fs.readFileSync(persistedPath, 'utf8'))
  assert.equal(persisted.origin, 'login')
  assert.equal(persisted.central_url, 'https://central-a.example')
  assert.equal(persisted.gateway_id, 'gw-refresh-1')
})

/**
 * @param {string} sub
 * @param {string} org
 */
function orgJwt(sub, org) {
  const b64 = (/** @type {object} */ obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${b64({ alg: 'none' })}.${b64({ sub, org })}.sig`
}

test('a running client adopts a login seed written after it loaded', async () => {
  // The daemon loads its identity once. A later login into another
  // organization rewrites the file; the daemon must send under the new one.
  const persistedPath = tmpIdentityPath()
  writeLoginSeed({ ...seedArgs(persistedPath), jwt: orgJwt('gw-a', 'org-a'), gatewayId: 'gw-a' })
  const { fetchFn, calls } = makeFetch()
  const client = new IdentityClient({ centralUrl: 'https://central-a.example', persistedPath, fetchFn, now })
  await client.acquire()
  assert.equal(client.adoptReplaced(), false)

  writeLoginSeed({ ...seedArgs(persistedPath), jwt: orgJwt('gw-b', 'org-b'), gatewayId: 'gw-b' })
  assert.equal(client.adoptReplaced(), true)
  assert.equal(await client.getCurrentJwt(), orgJwt('gw-b', 'org-b'))
  assert.equal(client.identity?.gateway_id, 'gw-b')
  assert.equal(client.adoptReplaced(), false)
  assert.equal(calls.refresh, 0)
})

test('a running client does not adopt an identity minted by another server', async () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const { fetchFn } = makeFetch()
  const client = new IdentityClient({ centralUrl: 'https://central-a.example', persistedPath, fetchFn, now })
  await client.acquire()

  writeLoginSeed({ ...seedArgs(persistedPath), centralUrl: 'https://central-b.example', jwt: fakeJwt('gw-b'), gatewayId: 'gw-b' })
  assert.equal(client.adoptReplaced(), false)
  assert.equal(await client.getCurrentJwt(), seedArgs(persistedPath).jwt)
})

test('a running client keeps its identity when the file is gone or unreadable', async () => {
  const persistedPath = tmpIdentityPath()
  writeLoginSeed(seedArgs(persistedPath))
  const { fetchFn } = makeFetch()
  const client = new IdentityClient({ centralUrl: 'https://central-a.example', persistedPath, fetchFn, now })
  await client.acquire()

  fs.writeFileSync(persistedPath, '{ not json')
  assert.equal(client.adoptReplaced(), false)
  fs.rmSync(persistedPath)
  assert.equal(client.adoptReplaced(), false)
  assert.equal(await client.getCurrentJwt(), seedArgs(persistedPath).jwt)
})

test('a refresh does not write the old identity back over a newer login', async () => {
  // Loaded inside the refresh window, then replaced on disk before the
  // refresh runs: refreshing the old credential would persist it again and
  // undo the login.
  const persistedPath = tmpIdentityPath()
  writeLoginSeed({ ...seedArgs(persistedPath), expiresAt: NOW_SEC + 2 * DAY })
  const { fetchFn, calls } = makeFetch()
  const client = new IdentityClient({ centralUrl: 'https://central-a.example', persistedPath, fetchFn, now })
  await client.acquire()

  client.now = () => (NOW_SEC + 2 * DAY - 60) * 1000
  writeLoginSeed({ ...seedArgs(persistedPath), jwt: fakeJwt('gw-b'), gatewayId: 'gw-b', expiresAt: NOW_SEC + 40 * DAY })
  assert.equal(await client.getCurrentJwt(), fakeJwt('gw-b'))
  assert.equal(calls.refresh, 0)
  assert.equal(JSON.parse(fs.readFileSync(persistedPath, 'utf8')).gateway_id, 'gw-b')
})

test('a login that lands while a refresh is in flight wins over the refresh', async () => {
  // The refresh request is already out when the login rewrites the file; the
  // refreshed old credential must not be written back over the new one.
  const persistedPath = tmpIdentityPath()
  writeLoginSeed({ ...seedArgs(persistedPath), expiresAt: NOW_SEC + 2 * DAY })
  let refreshes = 0
  /** @type {typeof fetch} */
  const fetchFn = async (url) => {
    if (String(url).endsWith('/v1/identity/refresh')) {
      refreshes += 1
      writeLoginSeed({ ...seedArgs(persistedPath), jwt: fakeJwt('gw-b'), gatewayId: 'gw-b', expiresAt: NOW_SEC + 40 * DAY })
      return new Response(JSON.stringify({ jwt: fakeJwt('gw-login-refreshed'), expires_at: NOW_SEC + 60 * DAY }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{"error":"not_found"}', { status: 404 })
  }
  const client = new IdentityClient({ centralUrl: 'https://central-a.example', persistedPath, fetchFn, now })
  await client.acquire()

  client.now = () => (NOW_SEC + 2 * DAY - 60) * 1000
  assert.equal(await client.getCurrentJwt(), fakeJwt('gw-b'))
  assert.equal(refreshes, 1)
  assert.equal(JSON.parse(fs.readFileSync(persistedPath, 'utf8')).gateway_id, 'gw-b')
})
