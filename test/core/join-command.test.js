// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { dispatch } from '../../src/core/cli/dispatch.js'
import { centralSeedPath, resolveCentralLayerPath } from '../../src/core/config/apply.js'
import { readClientSyncEntries } from '../../src/core/usage-policy/client_sync.js'

/** @param {string} hypHome */
function seedPathFor(hypHome) {
  return centralSeedPath(path.join(hypHome, 'hypaware'))
}

function makeBuf() {
  let value = ''
  return {
    write(chunk) {
      value += String(chunk)
      return true
    },
    text() {
      return value
    },
  }
}

/** @param {string} [stdinText] */
async function makeDispatchOpts(stdinText) {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-join-test-'))
  const stdout = makeBuf()
  const stderr = makeBuf()
  /** @type {any} */
  let stdin
  if (stdinText !== undefined) {
    stdin = {
      isTTY: false,
      async *[Symbol.asyncIterator]() { yield stdinText },
    }
  } else {
    stdin = { isTTY: true }
  }
  return {
    hypHome,
    stdout,
    stderr,
    opts: { stdout, stderr, stdin, env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' } },
  }
}

test('join writes the central seed (mode 0600) and skips daemon install with --no-daemon', async () => {
  const { hypHome, stdout, opts } = await makeDispatchOpts()
  const code = await dispatch(
    ['join', 'https://central.example', 'policy-token-1', '--no-daemon'],
    opts
  )
  assert.equal(code, 0, stdout.text())

  // The seed is the central layer: written under config-control/, never
  // to the user-owned hypaware-config.json (the #111 fix).
  const seedPath = seedPathFor(hypHome)
  const stat = await fs.stat(seedPath)
  if (process.platform !== 'win32') { // No POSIX mode bits on win32.
    assert.equal(stat.mode & 0o777, 0o600)
  }

  const seed = JSON.parse(await fs.readFile(seedPath, 'utf8'))
  assert.equal(seed.version, 2)
  assert.deepEqual(seed.plugins, [{ name: '@hypaware/central' }])
  assert.equal(seed.sinks.central.plugin, '@hypaware/central')
  assert.equal(seed.sinks.central.config.url, 'https://central.example')
  assert.equal(seed.sinks.central.config.identity.bootstrap_token, 'policy-token-1')
  assert.match(stdout.text(), /daemon install skipped/)

  // Enrollment stamps the empty client-sync store (LLP 0188 #migration):
  // the machine is marked new-era (default-sync) before any boot can see a
  // central layer with no store and migrate fresh picks into opt-outs.
  const stateDir = path.join(hypHome, 'hypaware')
  assert.deepEqual(await readClientSyncEntries({ stateDir }), [], 'join stamped an empty opt-out store')
})

test('join never touches an existing local config (#111 regression)', async () => {
  const { hypHome, opts } = await makeDispatchOpts()
  // An upgraded local install: ai-gateway + client wiring the user owns.
  // Legacy boot migration is covered by grep-config-migration.test.js.
  const localPath = path.join(hypHome, 'hypaware-config.json')
  const localConfig = {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { listen: '127.0.0.1:8787' } },
      { name: '@hypaware/claude', config: { proxy: '@hypaware/ai-gateway' } },
      { name: '@hypaware/grep' },
    ],
  }
  await fs.writeFile(localPath, JSON.stringify(localConfig, null, 2) + '\n')

  const code = await dispatch(
    ['join', 'https://central.example', 'policy-token-1', '--no-daemon'],
    opts
  )
  assert.equal(code, 0)

  // The local layer is byte-for-byte untouched; the seed lives elsewhere.
  const after = JSON.parse(await fs.readFile(localPath, 'utf8'))
  assert.deepEqual(after, localConfig)
  const stat = await fs.lstat(localPath)
  assert.ok(!stat.isSymbolicLink())
  await fs.stat(seedPathFor(hypHome))
})

test('join supersedes a stale active slot so the fresh token is honored (#139)', async () => {
  const { hypHome, stdout, opts } = await makeDispatchOpts()
  const stateRoot = path.join(hypHome, 'hypaware')
  const controlDir = path.join(stateRoot, 'state')
  await fs.mkdir(controlDir, { recursive: true })

  // Simulate a previously-joined host whose applied central config lost
  // its identity (the JWT broke, prompting a re-join). The active slot's
  // central sink carries an empty identity: no bootstrap token, so on
  // its own it can never bootstrap. Before the fix, boot resolution
  // preferred this slot over the freshly written seed and the new token
  // was silently ignored.
  const staleSlot = {
    version: 2,
    plugins: [{ name: '@hypaware/central' }],
    sinks: {
      central: {
        plugin: '@hypaware/central',
        config: { url: 'https://central.example', identity: {} },
      },
    },
  }
  await fs.writeFile(path.join(controlDir, 'managed-config.b.json'), JSON.stringify(staleSlot, null, 2) + '\n')
  await fs.writeFile(path.join(controlDir, 'managed-config.b.etag'), 'stale-etag\n')
  // The pointer the apply engine writes on this host: a symlink on POSIX,
  // a regular pointer file on win32 (LLP 0580).
  if (process.platform === 'win32') await fs.writeFile(path.join(controlDir, 'managed-config.active'), 'managed-config.b.json\n')
  else await fs.symlink('managed-config.b.json', path.join(controlDir, 'managed-config.active'))

  const code = await dispatch(
    ['join', 'https://central.example', 'fresh-token', '--no-daemon'],
    opts
  )
  assert.equal(code, 0, stdout.text())

  // The central layer the daemon will boot must resolve to the fresh seed
  // (carrying the new token), not the stale active slot that shadowed it.
  const resolved = resolveCentralLayerPath({ stateRoot })
  assert.equal(resolved, seedPathFor(hypHome))
  const central = JSON.parse(await fs.readFile(/** @type {string} */ (resolved), 'utf8'))
  assert.equal(central.sinks.central.config.identity.bootstrap_token, 'fresh-token')

  // The host is back in genuine seed-config mode: the active-slot pointer
  // and the stale slot artifacts are gone, so the apply engine's
  // first-apply path recreates the slots on the next pull.
  await assert.rejects(fs.lstat(path.join(controlDir, 'managed-config.active')))
  await assert.rejects(fs.stat(path.join(controlDir, 'managed-config.b.json')))
  assert.match(stdout.text(), /superseded a stale applied config/)
})

test('join reads the token from --token-file', async () => {
  const { hypHome, opts } = await makeDispatchOpts()
  const tokenFile = path.join(hypHome, 'token.txt')
  await fs.writeFile(tokenFile, 'file-token\n')

  const code = await dispatch(
    ['join', 'https://central.example', '--token-file', tokenFile, '--no-daemon'],
    opts
  )
  assert.equal(code, 0)
  const seed = JSON.parse(await fs.readFile(seedPathFor(hypHome), 'utf8'))
  assert.equal(seed.sinks.central.config.identity.bootstrap_token, 'file-token')
})

test('join reads the token from stdin when piped', async () => {
  const { hypHome, opts } = await makeDispatchOpts('stdin-token\n')
  const code = await dispatch(['join', 'https://central.example', '--no-daemon'], opts)
  assert.equal(code, 0)
  const seed = JSON.parse(await fs.readFile(seedPathFor(hypHome), 'utf8'))
  assert.equal(seed.sinks.central.config.identity.bootstrap_token, 'stdin-token')
})

test('join rejects missing url, bad url, missing token, and conflicting token sources', async () => {
  {
    const { stderr, opts } = await makeDispatchOpts()
    assert.equal(await dispatch(['join'], opts), 2)
    assert.match(stderr.text(), /missing <url>/)
  }
  {
    const { stderr, opts } = await makeDispatchOpts()
    assert.equal(await dispatch(['join', 'ftp://x', 'tok', '--no-daemon'], opts), 2)
    assert.match(stderr.text(), /http\(s\)/)
  }
  {
    // TTY stdin and no token anywhere.
    const { stderr, opts } = await makeDispatchOpts()
    assert.equal(await dispatch(['join', 'https://central.example', '--no-daemon'], opts), 2)
    assert.match(stderr.text(), /no token given/)
  }
  {
    const { hypHome, stderr, opts } = await makeDispatchOpts()
    const tokenFile = path.join(hypHome, 'token.txt')
    await fs.writeFile(tokenFile, 'x')
    assert.equal(
      await dispatch(
        ['join', 'https://central.example', 'tok', '--token-file', tokenFile, '--no-daemon'],
        opts
      ),
      2
    )
    assert.match(stderr.text(), /not both/)
  }
})

test('join help exits 0 and documents token sources', async () => {
  const { stdout, opts } = await makeDispatchOpts()
  assert.equal(await dispatch(['join', '--help'], opts), 0)
  assert.match(stdout.text(), /--token-file/)
  assert.match(stdout.text(), /stdin/)
})
