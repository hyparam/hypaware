// Real npm, not a mocked runner: the two places that ask npm for its global
// prefix must get an answer for every prefix `npm install -g` accepts.
// `npm config get prefix` refuses any value npm's redactor would change, so a
// prefix path with a UUID-like segment failed with "The prefix option is
// protected" and stopped npx setup, automatic updates and the boot-failure
// rollback (issue #3097). From npm 11.6.0 `npm prefix -g` answers instead,
// but prints that segment as `***` with exit 0, a wrong path. The mocked
// tests could see neither, so these run whichever npm is first on PATH.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ensureDurableBin, npmGlobalPrefixArgs } from '../../src/core/cli/global_install.js'
import { applySelfUpdate } from '../../src/core/update/self_update.js'

// The shape npm's redactor blanks (a UUID), as a directory name.
const UUID_SEGMENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

/**
 * The caller's environment without any npm configuration of its own: under
 * `npm test` npm exports its own `npm_config_*` values, which would decide the
 * prefix instead of the one each case sets. Windows env names are
 * case-insensitive, so match the prefix without case.
 *
 * @param {string} root
 * @returns {NodeJS.ProcessEnv}
 */
function npmFreeEnv(root) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toLowerCase().startsWith('npm_config_')) env[key] = value
  }
  return {
    ...env,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    npm_config_cache: path.join(root, 'cache'),
    npm_config_userconfig: path.join(root, 'home', '.npmrc'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    // The install `applySelfUpdate` runs after the prefix check must fail
    // here without the network, so it can only fail as an install.
    npm_config_offline: 'true',
  }
}

/** @param {string} p */
function real(p) {
  return realpathSync(p)
}

/**
 * Where npm's global layout puts the package under a prefix on this host.
 * @param {string} prefix
 */
function globalPackageRoot(prefix) {
  return process.platform === 'win32'
    ? path.join(prefix, 'node_modules', 'hypaware')
    : path.join(prefix, 'lib', 'node_modules', 'hypaware')
}

/**
 * Three ways a user's global prefix is set, two of them under a UUID-like
 * path segment. `how` is `env` (npm_config_prefix, what npx and the HypForge
 * recorder's update wrapper set) or `npmrc` (the user's own config file).
 *
 * @param {string} root
 * @param {{ how: 'env' | 'npmrc', uuid: boolean }} spec
 */
async function prefixCase(root, spec) {
  const prefix = spec.uuid
    ? path.join(root, UUID_SEGMENT, 'prefix')
    : path.join(root, 'plain', 'prefix')
  await fs.mkdir(prefix, { recursive: true })
  await fs.mkdir(path.join(root, 'home'), { recursive: true })
  const env = npmFreeEnv(root)
  if (spec.how === 'env') {
    env.npm_config_prefix = prefix
  } else {
    await fs.writeFile(path.join(root, 'home', '.npmrc'), `prefix=${prefix}\n`)
  }
  return { prefix, env }
}

const CASES = /** @type {const} */ ([
  { name: 'npm_config_prefix, plain path', how: 'env', uuid: false },
  { name: 'npm_config_prefix, UUID-like segment', how: 'env', uuid: true },
  { name: 'user .npmrc prefix, UUID-like segment', how: 'npmrc', uuid: true },
])

for (const spec of CASES) {
  test(`applySelfUpdate finds the real npm global prefix (${spec.name})`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-npm-prefix-'))
    try {
      const { prefix, env } = await prefixCase(root, spec)
      const packageRoot = globalPackageRoot(prefix)
      await fs.mkdir(packageRoot, { recursive: true })
      await fs.writeFile(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: 'hypaware', version: '1.0.0' })
      )

      const result = await applySelfUpdate({
        name: 'hypaware',
        version: '1.0.1',
        packageRoot,
        env,
      })

      // Past the prefix lookup (not npm_prefix_failed) and matched to this
      // root (not not_global_install): the offline install is the first
      // thing left to fail.
      assert.equal(result.applied, false)
      assert.equal(result.reason, 'npm_install_failed', JSON.stringify(result))
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test(`ensureDurableBin reports the real npm global prefix (${spec.name})`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-npm-prefix-'))
    try {
      const { prefix, env } = await prefixCase(root, spec)
      // An npx copy, so setup takes the install path.
      const cache = path.join(root, 'cache')
      const binPath = path.join(cache, '_npx', 'abc', 'node_modules', 'hypaware', 'bin', 'hypaware.js')
      /** @type {string[][]} */
      const prefixCalls = []

      const result = await ensureDurableBin({
        binPath,
        env,
        stdout: sink(),
        stderr: sink(),
        interactive: false,
        async runner(cmd, args, opts) {
          // The install itself stays fake (it would need the registry);
          // the prefix question goes to the real npm with the env setup
          // passed, the way the module's own runner sends it.
          if (args[0] === 'install') return { exitCode: 0, stdout: '', stderr: '' }
          prefixCalls.push([cmd, ...args])
          const out = spawnSync(cmd, args, {
            env: opts.env,
            cwd: opts.cwd,
            encoding: 'utf8',
            shell: process.platform === 'win32' && cmd === 'npm',
            windowsHide: true,
          })
          return { exitCode: out.status ?? -1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' }
        },
      })

      assert.deepEqual(prefixCalls, [['npm', ...npmGlobalPrefixArgs()]])
      assert.equal(result.installed, true, JSON.stringify(result))
      assert.ok(result.globalPrefix, 'a prefix was reported')
      assert.equal(real(result.globalPrefix), real(prefix))
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
}

function sink() {
  let text = ''
  return {
    /** @param {string} chunk */
    write(chunk) { text += chunk; return true },
    text: () => text,
  }
}
