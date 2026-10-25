// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { dispatch } from '../../src/core/cli/dispatch.js'
import { centralSeedPath } from '../../src/core/config/apply.js'
import { pluginStateDir, stateRootOf } from '../../src/core/runtime/paths.js'
import { readBitbucketAuth } from '../../hypaware-core/plugins-workspace/bitbucket/src/auth.js'
import { EMAIL, TOKEN, fakeBitbucketApi } from '../../hypaware-core/smoke/lib/bitbucket_fixture.js'

/** @import { TestContext } from 'node:test' */

/**
 * A throwaway install. The token only ever arrives on piped standard input.
 *
 * @param {TestContext} t
 * @param {unknown} config the local config to start from
 */
function fixture(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-bitbucket-connect-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const configPath = path.join(home, 'hypaware-config.json')
  fs.writeFileSync(configPath, JSON.stringify(config))
  let stdout = ''
  let stderr = ''
  /** @param {string[]} argv @param {string} [input] */
  const run = (argv, input) => {
    const stdin = new PassThrough()
    stdin.end(input ?? '')
    return dispatch(argv, {
      stdin: /** @type {any} */ (stdin),
      stdout: { write(chunk) { stdout += chunk; return true } },
      stderr: { write(chunk) { stderr += chunk; return true } },
      env: { ...process.env, HOME: home, HYP_HOME: home, HYP_CONFIG: configPath, BITBUCKET_API_TOKEN: '', BITBUCKET_EMAIL: '' },
    })
  }
  return { home, configPath, run, stdout: () => stdout, stderr: () => stderr, saved: () => fs.readFileSync(configPath, 'utf8') }
}

// @ref LLP 0641#connect [tests]: an inactive collector names connect as the repair and changes nothing
test('inactive Bitbucket login is discoverable without quietly enabling collection', async (t) => {
  // Keep the legacy grep migration out of this Bitbucket opt-in assertion.
  const f = fixture(t, { version: 2, plugins: [{ name: '@hypaware/grep' }] })
  const before = f.saved()
  t.mock.method(globalThis, 'fetch', async () => assert.fail('must not fetch'))
  assert.equal(await f.run(['bitbucket', 'login'], TOKEN), 2)
  assert.match(f.stderr(), /@hypaware\/bitbucket.*not in the active config/)
  assert.match(f.stderr(), /hyp bitbucket connect/)
  assert.equal(f.saved(), before)
})

// @ref LLP 0641#connect [tests]: the opt-in is saved before sign-in, and a retry writes nothing new
test('Bitbucket connect preserves the configured scope and leaves an idempotent retry after failed sign-in', async (t) => {
  const plugins = [
    { name: '@hypaware/grep' },
    { name: '@hypaware/bitbucket', enabled: false, config: { ignore: ['acme/private'] } },
  ]
  const f = fixture(t, { version: 2, plugins })
  /** @type {string[]} */
  const seen = []
  t.mock.method(globalThis, 'fetch', async (/** @type {any} */ input, /** @type {any} */ init) => {
    assert.match(String(input), /^https:\/\/api\.bitbucket\.org\/2\.0\/user\?/)
    assert.deepEqual(JSON.parse(f.saved()).plugins, [plugins[0], { ...plugins[1], enabled: true }, { name: '@hypaware/context-graph' }])
    seen.push(new Headers(init?.headers).get('authorization') ?? '')
    return new Response('{"error":"secret body"}', { status: 401 })
  })
  assert.equal(await f.run(['bitbucket', 'connect', '--email', EMAIL], 'wrong-token\n'), 1)
  assert.match(f.stderr(), /Re-run `hyp bitbucket connect`/)
  const saved = f.saved()
  assert.equal(await f.run(['bitbucket', 'connect', `--email=${EMAIL}`], 'wrong-token\n'), 1)
  // The email reaches the plugin's login, which sends an API token as Basic.
  const basic = `Basic ${Buffer.from(`${EMAIL}:wrong-token`).toString('base64')}`
  assert.deepEqual(seen, [basic, basic])
  assert.equal(f.saved(), saved)
  assert.equal(fs.readdirSync(path.join(f.home, 'hypaware', 'state', 'config-backups')).filter((name) => name.startsWith('hypaware-config.json.bak-')).length, 1)

  // No token at all is the login's own usage error; the opt-in stays saved.
  assert.equal(await f.run(['bitbucket', 'connect'], ''), 2)
  assert.equal(f.saved(), saved)
  assert.doesNotMatch(f.stdout() + f.stderr(), /wrong-token|secret body/)
})

// @ref LLP 0641#connect [tests]: one command enables the collector, signs in, and says what to run next
test('Bitbucket connect enables the collector and stores the verified credential', async (t) => {
  const f = fixture(t, { version: 2, plugins: [{ name: '@hypaware/grep' }] })
  t.mock.method(globalThis, 'fetch', fakeBitbucketApi().fetchImpl)
  // No service daemon is installed under this home, so nothing is restarted.
  assert.equal(await f.run(['bitbucket', 'connect', '--email', EMAIL], `${TOKEN}\n`), 0)
  assert.match(f.stdout(), /Signed in to Bitbucket as dev\./)
  assert.match(f.stdout(), /Bitbucket collection is configured\. Run `hyp bitbucket status` to check it\./)
  assert.deepEqual(JSON.parse(f.saved()).plugins, [{ name: '@hypaware/grep' }, { name: '@hypaware/context-graph' }, { name: '@hypaware/bitbucket' }])
  assert.equal(readBitbucketAuth(pluginStateDir(stateRootOf(f.home), '@hypaware/bitbucket'))?.email, EMAIL)
  assert.doesNotMatch(f.stdout() + f.stderr(), new RegExp(TOKEN))
})

test('Bitbucket connect respects a centrally disabled collector', async (t) => {
  const f = fixture(t, { version: 2, plugins: [{ name: '@hypaware/grep' }] })
  const local = f.saved()
  const seedPath = centralSeedPath(stateRootOf(f.home))
  const central = JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/bitbucket', enabled: false }] })
  fs.mkdirSync(path.dirname(seedPath), { recursive: true })
  fs.writeFileSync(seedPath, central)
  t.mock.method(globalThis, 'fetch', async () => assert.fail('must not verify a credential'))
  assert.equal(await f.run(['bitbucket', 'connect'], TOKEN), 1)
  assert.match(f.stderr(), /disabled by your organization/)
  assert.equal(f.saved(), local)
  assert.equal(fs.readFileSync(seedPath, 'utf8'), central)
})

test('Bitbucket connect refuses a token given as an argument', async (t) => {
  const f = fixture(t, { version: 2, plugins: [{ name: '@hypaware/grep' }] })
  const before = f.saved()
  t.mock.method(globalThis, 'fetch', async () => assert.fail('must not fetch'))
  assert.equal(await f.run(['bitbucket', 'connect', '--token', TOKEN]), 2)
  assert.equal(await f.run(['bitbucket', 'connect', TOKEN]), 2)
  assert.equal(f.saved(), before, 'a refused invocation enables nothing')
})
