// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  GlobalInstallError,
  DurableBinRequiredError,
  writeCliPathGuidance,
  describeEphemeralBinPath,
  ensureDurableBin,
  findInstalledHypawareBin,
  globalHypawareBin,
  isEphemeralBinPath,
  isEphemeralRecordedBinPath,
  isNpxBinPath,
  npmGlobalPrefixArgs,
  parseNpmGlobalPrefix,
} from '../../src/core/cli/global_install.js'

test('isNpxBinPath detects npm _npx cache entries', () => {
  assert.equal(
    isNpxBinPath('/Users/hyp/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js', {
      npm_config_cache: '/Users/hyp/.npm',
    }),
    true
  )
  assert.equal(
    isNpxBinPath('/Users/hyp/.npm-global/lib/node_modules/hypaware/bin/hypaware.js', {
      npm_config_cache: '/Users/hyp/.npm',
    }),
    false
  )
})

// The entrypoint side of the same question the walk answers for `$PATH`. Every
// case here is a real install layout, because the whole difficulty is that a
// global `npm install -g` and a project-local `npm install` both put the
// package under a `node_modules`, and only one of them survives an `npm ci`.
test('isEphemeralBinPath separates a project tree from every durable install', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-ephemeral-bin-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  /** @param {string} file */
  const write = async (file) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{}\n')
  }

  // `npm install hypaware` inside a checkout: the manifest beside the tree is
  // what says a project owns it, and `npm ci` in that project deletes it.
  const project = path.join(root, 'repo')
  await write(path.join(project, 'package.json'))
  const projectBin = path.join(project, 'node_modules', 'hypaware', 'bin', 'hypaware.js')
  assert.equal(isEphemeralBinPath(projectBin, {}), true)

  // `npm install -g hypaware`: the same `node_modules` segment, no project.
  // Reading this one as ephemeral would warn on the very install the warning
  // tells people to perform.
  const prefix = path.join(root, 'npm-global')
  await write(path.join(prefix, 'lib', 'node_modules', 'hypaware', 'package.json'))
  const globalBin = path.join(prefix, 'lib', 'node_modules', 'hypaware', 'bin', 'hypaware.js')
  assert.equal(isEphemeralBinPath(globalBin, {}), false)

  // The Windows global layout, where the package sits directly under the
  // prefix. Structurally identical to a project tree apart from the manifest.
  const winPrefix = path.join(root, 'AppData', 'Roaming', 'npm')
  await write(path.join(winPrefix, 'node_modules', 'hypaware', 'package.json'))
  assert.equal(
    isEphemeralBinPath(path.join(winPrefix, 'node_modules', 'hypaware', 'bin', 'hypaware.js'), {}),
    false
  )

  // A dependency nested under a global root. Every package carries a manifest,
  // so only the OUTERMOST `node_modules` can decide: reading the nearest one
  // would call this ephemeral because `somepkg/package.json` exists.
  const nested = path.join(
    prefix, 'lib', 'node_modules', 'somepkg', 'node_modules', 'hypaware', 'bin', 'hypaware.js'
  )
  await write(path.join(prefix, 'lib', 'node_modules', 'somepkg', 'package.json'))
  assert.equal(isEphemeralBinPath(nested, {}), false)

  // A HypAware developer running their own clone. Not under any
  // `node_modules`, so the rule never reaches them and no warning ever fires
  // on a machine whose entrypoint is exactly the one they meant to run.
  const clone = path.join(root, 'src', 'hypaware')
  await write(path.join(clone, 'package.json'))
  assert.equal(isEphemeralBinPath(path.join(clone, 'bin', 'hypaware.js'), {}), false)

  // Whole segments only, the same rigour as the `_npx` test: a directory whose
  // name merely starts with `node_modules` is a directory.
  const lookalike = path.join(root, 'keep')
  await write(path.join(lookalike, 'package.json'))
  assert.equal(
    isEphemeralBinPath(path.join(lookalike, 'node_modules_old', 'hypaware', 'bin', 'hypaware.js'), {}),
    false
  )

  // A project tree whose manifest cannot be read at all is left durable: the
  // fail direction is the behaviour that shipped, never a warning invented on
  // a machine with nothing wrong with it.
  const manifestless = path.join(root, 'unmanifested')
  await fs.mkdir(manifestless, { recursive: true })
  assert.equal(
    isEphemeralBinPath(path.join(manifestless, 'node_modules', 'hypaware', 'bin', 'hypaware.js'), {}),
    false
  )

  // The npx cache still answers on its own tell, before any manifest is read.
  assert.equal(
    isEphemeralBinPath('/Users/hyp/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js', {
      npm_config_cache: '/Users/hyp/.npm',
    }),
    true
  )
})

// Issue #1624. `isEphemeralRecordedBinPath` adds the one arm the live
// predicate cannot have: a recorded tree whose `node_modules` is actually
// gone. Finding 1 on that arm was that an intact tree merely UNREADABLE (an
// EACCES on the manifest stat, not an ENOENT) must not fall into it, since
// `existsSync` collapses every error the same way and would read a fine
// checkout as drift.
test('isEphemeralRecordedBinPath adds the vanished-tree arm without reading an unreadable manifest as gone', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-ephemeral-recorded-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  /** @param {string} file */
  const write = async (file) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{}\n')
  }

  // A project tree that was built and then deleted, manifest and
  // `node_modules` both: the live predicate still reads durable (it has no
  // vanished-tree arm and finds no manifest to confirm either), and the
  // recorded one reads the deletion.
  const deleted = path.join(root, 'deleted-project')
  const deletedBin = path.join(deleted, 'node_modules', 'hypaware', 'bin', 'hypaware.js')
  await write(deletedBin)
  await write(path.join(deleted, 'package.json'))
  await fs.rm(deleted, { recursive: true, force: true })
  assert.equal(isEphemeralRecordedBinPath(deletedBin, {}), true)
  assert.equal(isEphemeralBinPath(deletedBin, {}), false)

  // An intact project tree whose root directory is unreadable. The manifest
  // stat throws EACCES, not ENOENT, so the vanished-tree arm must not run at
  // all: `existsSync` on an unreadable tree would also say `false`.
  const unreadable = path.join(root, 'unreadable-project')
  await write(path.join(unreadable, 'package.json'))
  const unreadableBin = path.join(unreadable, 'node_modules', 'hypaware', 'bin', 'hypaware.js')
  await write(unreadableBin)
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    // root bypasses the permission bits, and win32 does not enforce them on
    // directories, so chmod 0o000 proves nothing on either.
  } else {
    await fs.chmod(unreadable, 0o000)
    try {
      assert.equal(isEphemeralRecordedBinPath(unreadableBin, {}), false)
    } finally {
      await fs.chmod(unreadable, 0o755)
    }
  }

  // A recorded path with no `node_modules` segment at all, gone from disk
  // entirely: left exactly as the live predicate leaves it, since a moved or
  // deleted bin outside any dependency tree is not what this arm is for.
  const noTree = path.join(root, 'nowhere', 'hypaware', 'bin', 'hypaware.js')
  assert.equal(isEphemeralRecordedBinPath(noTree, {}), false)
})

// Issue #1625. The verdict above is "a manifest sits beside the outermost
// `node_modules`", and pnpm and yarn write one beside their GLOBAL root, so a
// global install under either reads ephemeral. The warning built from that
// verdict used to assert a project's `node_modules`, an `npm ci` and a branch
// switch, none of which that operator has. This lays a real global root of
// each beside a real project of each and shows why a third arm is not the fix:
// the four trees carry the same manifest, the same lockfile and the same
// `node_modules` (a pnpm project even carries the store directory a pnpm
// global root does), so no test on the tree tells them apart, and the message
// therefore has to claim neither.
test('the ephemeral-bin warning claims no tree a pnpm or yarn global root would disprove', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-ephemeral-desc-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  /**
   * One package-manager-owned tree, laid out as that manager lays it out: the
   * manifest and lockfile at the top, the package under `node_modules`, and for
   * pnpm the store the visible entry is a link into (so the path recorded is
   * the one `realpath` gives, which is what every caller writes down).
   *
   * @param {{ dir: string, lockfile: string, store: boolean }} spec
   * @returns {Promise<string>} the CLI entry inside it
   */
  async function tree(spec) {
    await fs.mkdir(spec.dir, { recursive: true })
    await fs.writeFile(path.join(spec.dir, 'package.json'), '{"dependencies":{"hypaware":"1.0.0"}}\n')
    await fs.writeFile(path.join(spec.dir, spec.lockfile), '# lockfile\n')
    const inner = spec.store
      ? path.join(spec.dir, 'node_modules', '.pnpm', 'hypaware@1.0.0', 'node_modules', 'hypaware')
      : path.join(spec.dir, 'node_modules', 'hypaware')
    const bin = path.join(inner, 'bin', 'hypaware.js')
    await fs.mkdir(path.dirname(bin), { recursive: true })
    await fs.writeFile(bin, '#!/usr/bin/env node\n')
    return bin
  }

  // `pnpm add -g` and `yarn global add`, at the default global dirs.
  const pnpmGlobal = await tree({
    dir: path.join(root, '.local', 'share', 'pnpm', 'global', '5'),
    lockfile: 'pnpm-lock.yaml',
    store: true,
  })
  const yarnGlobal = await tree({
    dir: path.join(root, '.config', 'yarn', 'global'),
    lockfile: 'yarn.lock',
    store: false,
  })
  // The same two managers inside a checkout, which is the tree the old wording
  // asserted. Nothing above distinguishes these from the two above.
  const pnpmProject = await tree({
    dir: path.join(root, 'repo-pnpm'),
    lockfile: 'pnpm-lock.yaml',
    store: true,
  })
  const yarnProject = await tree({
    dir: path.join(root, 'repo-yarn'),
    lockfile: 'yarn.lock',
    store: false,
  })

  const effect = 'capture stops'
  /** @type {Set<string>} */
  const said = new Set()
  for (const bin of [pnpmGlobal, yarnGlobal, pnpmProject, yarnProject]) {
    assert.equal(isEphemeralBinPath(bin, {}), true, `premise: ${bin} reads durable`)
    const where = describeEphemeralBinPath(bin, effect, {})
    // The two clauses that were false for a pnpm or yarn global install: it is
    // nobody's project, and no `npm ci` or branch switch will ever remove it.
    assert.doesNotMatch(where, /inside a project's node_modules/, where)
    assert.doesNotMatch(where, /once an npm ci or a branch switch removes it/, where)
    // Still says what was actually observed and what the operator loses, which
    // is the whole reason the warning exists.
    assert.match(where, /inside a node_modules tree/, where)
    assert.match(where, new RegExp(`${effect} without warning`), where)
    said.add(where)
  }
  // One sentence for all four, because one verdict produced all four: a
  // message that varied here would be claiming a distinction nothing made.
  assert.equal(said.size, 1, [...said].join(' | '))

  // The other arm still names its tree, because `_npx` is npm's cache and
  // nothing else, and an operator sent to look for a project when their path
  // is in the cache is the failure this whole pair of arms exists to avoid.
  const npx = '/Users/hyp/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js'
  const cacheEnv = { npm_config_cache: '/Users/hyp/.npm' }
  assert.match(describeEphemeralBinPath(npx, effect, cacheEnv), /inside npm's npx cache/)
  assert.doesNotMatch(describeEphemeralBinPath(npx, effect, cacheEnv), /node_modules tree/)
})

// Whatever this returns gets written down and executed later, so every entry it
// accepts has to be a file that can still be run from somewhere else, some time
// from now. Three of the four it must walk past look executable to
// `access(X_OK)`, and the fourth is executable and real but temporary.
test('findInstalledHypawareBin only accepts a durable, runnable entry', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-find-bin-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  /** @param {string} file */
  async function writeExecutable(file) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '#!/bin/sh\nexit 0\n')
    await fs.chmod(file, 0o755)
  }

  // The walk probes PATHEXT spellings on win32 and never the bare name, so
  // the fixtures carry the extension there (pinned via env.PATHEXT below).
  const BIN = process.platform === 'win32' ? 'hypaware.cmd' : 'hypaware'
  const PATHEXT = process.platform === 'win32' ? { PATHEXT: '.cmd' } : {}
  // npx's own shim directory, which sits at the FRONT of `$PATH` on the run
  // this helper exists for: resolving it re-records the cache path.
  const npxBinDir = path.join(root, '.npm', '_npx', 'a1b2c3', 'node_modules', '.bin')
  await writeExecutable(path.join(npxBinDir, BIN))
  // A directory named like the command: searchable, so `access(X_OK)` says yes.
  const dirTrap = path.join(root, 'dir-trap')
  await fs.mkdir(path.join(dirTrap, BIN), { recursive: true })
  // A dangling link, the residue of an uninstall or a node version switch
  // (only where an unprivileged process can create one).
  const danglingDir = path.join(root, 'dangling')
  await fs.mkdir(danglingDir, { recursive: true })
  if (process.platform !== 'win32') await fs.symlink(path.join(root, 'gone'), path.join(danglingDir, BIN))
  // A project-local install. Real, executable, and on `$PATH` for the whole of
  // an `npx` or `npm run`, but the next `npm ci` deletes it, so recording it
  // rots the same way the cache path does and with no `_npx` to give it away.
  const projectBinDir = path.join(root, 'proj', 'node_modules', '.bin')
  await writeExecutable(path.join(projectBinDir, BIN))
  const globalBinDir = path.join(root, 'npm-global', 'bin')
  await writeExecutable(path.join(globalBinDir, BIN))

  const npmCache = path.join(root, '.npm')
  const env = {
    npm_config_cache: npmCache,
    ...PATHEXT,
    PATH: [npxBinDir, dirTrap, danglingDir, projectBinDir, globalBinDir].join(path.delimiter),
  }
  assert.equal(findInstalledHypawareBin(env), path.join(globalBinDir, BIN))

  // And with nothing durable at all behind it, a project-local copy is still
  // not the answer: `undefined` sends the caller to its own fallback.
  assert.equal(
    findInstalledHypawareBin({ npm_config_cache: npmCache, PATH: projectBinDir }),
    undefined
  )

  // A relative entry resolves against the cwd the caller happened to run in,
  // which is not a path anything can record. Built from `path.relative(cwd,
  // globalBinDir)` so the entry reaches a real, runnable bin and only the
  // `isAbsolute` check can reject it. On win32 a checkout and a temp dir can
  // sit on different drives, where no relative path exists and
  // `path.relative` returns an absolute one; there it falls back to a literal
  // that still exercises the relative branch, just without a bin behind it.
  const fromCwd = path.relative(process.cwd(), globalBinDir)
  const relative = path.isAbsolute(fromCwd) ? path.join('rel-npm-global', 'bin') : fromCwd
  assert.ok(!path.isAbsolute(relative), 'the rig did not build a relative entry')
  assert.equal(
    findInstalledHypawareBin({ npm_config_cache: npmCache, PATH: relative }),
    undefined
  )

  // Nothing durable behind the shim, and no `$PATH` at all, are both "no".
  assert.equal(
    findInstalledHypawareBin({ npm_config_cache: npmCache, PATH: npxBinDir }),
    undefined
  )
  assert.equal(findInstalledHypawareBin({}), undefined)
})

// `accept` narrows what counts as an answer, and the narrowing has to happen
// inside the walk. A caller that filters the single returned path instead gets
// nothing whenever a rejected candidate happens to sit first on `$PATH`, which
// is exactly where the managers that ship shims put themselves.
test('findInstalledHypawareBin resumes the walk past a candidate accept rejects', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-find-bin-accept-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  /** @param {string} file */
  async function writeExecutable(file) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '#!/bin/sh\nexit 0\n')
    await fs.chmod(file, 0o755)
  }

  // The walk probes PATHEXT spellings on win32, pinned via env.PATHEXT.
  const BIN = process.platform === 'win32' ? 'hypaware.cmd' : 'hypaware'
  const shimDir = path.join(root, 'shim', 'bin')
  const wantedDir = path.join(root, 'wanted', 'bin')
  await writeExecutable(path.join(shimDir, BIN))
  await writeExecutable(path.join(wantedDir, BIN))
  const env = {
    ...(process.platform === 'win32' ? { PATHEXT: '.cmd' } : {}),
    PATH: [shimDir, wantedDir].join(path.delimiter),
  }

  // Without a filter the first entry still wins, unchanged.
  assert.equal(findInstalledHypawareBin(env), path.join(shimDir, BIN))

  /** @type {string[]} */
  const seen = []
  const accept = (/** @type {string} */ candidate) => {
    seen.push(candidate)
    return candidate.startsWith(wantedDir)
  }
  assert.equal(
    findInstalledHypawareBin(env, process.platform, accept),
    path.join(wantedDir, BIN)
  )
  assert.deepEqual(seen, [path.join(shimDir, BIN), path.join(wantedDir, BIN)])

  // A filter nothing satisfies is `undefined`, not the last thing it walked.
  assert.equal(findInstalledHypawareBin(env, process.platform, () => false), undefined)
})

test('ensureDurableBin installs the current package globally and returns the global bin', async () => {
  /** @type {{ cmd: string, args: string[] }[]} */
  const calls = []
  const stdout = makeBuf()
  const env = { npm_config_cache: '/Users/hyp/.npm' }
  const packageSpec = await currentPackageSpec()

  const result = await ensureDurableBin({
    binPath: '/Users/hyp/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js',
    env,
    stdout,
    stderr: makeBuf(),
    async runner(cmd, args) {
      calls.push({ cmd, args })
      if (args[0] === 'exec') {
        return { exitCode: 0, stdout: '/Users/hyp/.npm-global\n', stderr: '' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })

  assert.equal(result.installed, true)
  assert.equal(result.skipped, false)
  assert.equal(result.packageSpec, packageSpec)
  assert.equal(result.binPath, globalHypawareBin('/Users/hyp/.npm-global'))
  assert.deepEqual(calls[0], {
    cmd: 'npm',
    args: ['install', '-g', packageSpec],
  })
  assert.deepEqual(calls[1], {
    cmd: 'npm',
    args: npmGlobalPrefixArgs(),
  })
  assert.match(stdout.text(), /npx detected: installing durable CLI with npm install -g hypaware@latest\n/)
  // The tag, not the bare name: on a Node below the current engines floor the
  // bare name falls back to the last release that allowed it (LLP 0632).
  assert.deepEqual(calls[0].args, ['install', '-g', 'hypaware@latest'])
})

test('npmGlobalPrefixArgs quotes the exec command only where npm runs through a shell', () => {
  assert.deepEqual(npmGlobalPrefixArgs('linux'), ['exec', '-c', 'node -p process.env.npm_config_global_prefix'])
  assert.deepEqual(npmGlobalPrefixArgs('darwin'), ['exec', '-c', 'node -p process.env.npm_config_global_prefix'])
  assert.deepEqual(npmGlobalPrefixArgs('win32'), ['exec', '-c', '"node -p process.env.npm_config_global_prefix"'])
})

test('parseNpmGlobalPrefix takes the last line and refuses anything that is not a real prefix', () => {
  const abs = path.resolve('/opt/npm-global')
  assert.equal(parseNpmGlobalPrefix(`${abs}\n`), abs)
  // npm can print notices first; the value is the last non-empty line.
  assert.equal(parseNpmGlobalPrefix(`npm warn something\r\n${abs}\r\n\r\n`), abs)
  assert.equal(parseNpmGlobalPrefix(''), undefined)
  assert.equal(parseNpmGlobalPrefix('  \n'), undefined)
  // An npm that sets no global prefix prints the word.
  assert.equal(parseNpmGlobalPrefix('undefined\n'), undefined)
  assert.equal(parseNpmGlobalPrefix('relative/prefix\n'), undefined)
  // Redacted, as a whole segment and as npm's redactor really does it, with
  // only the UUID-like span replaced inside a longer segment (issue #3097).
  assert.equal(parseNpmGlobalPrefix(`${path.join(abs, '***', 'prefix')}\n`), undefined)
  assert.equal(parseNpmGlobalPrefix(`${path.join(abs, 'cache-***', 'prefix')}\n`), undefined)
})

test('ensureDurableBin leaves stable bin paths untouched', async () => {
  const binPath = path.resolve('/opt/hypaware/bin/hypaware.js')
  let called = false
  const result = await ensureDurableBin({
    binPath,
    env: { npm_config_cache: '/Users/hyp/.npm' },
    stdout: makeBuf(),
    stderr: makeBuf(),
    async runner() {
      called = true
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })

  assert.equal(result.binPath, binPath)
  assert.equal(result.skipped, true)
  assert.equal(result.installed, false)
  assert.equal(called, false)
})

test('ensureDurableBin reports npm install failures with a repair command', async () => {
  const packageSpec = await currentPackageSpec()

  await assert.rejects(
    ensureDurableBin({
      binPath: '/Users/hyp/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js',
      env: { npm_config_cache: '/Users/hyp/.npm' },
      stdout: makeBuf(),
      stderr: makeBuf(),
      async runner() {
        return { exitCode: 1, stdout: '', stderr: 'EACCES permission denied' }
      },
    }),
    (err) => {
      // The class, not just the text: the picker finale tells an environment
      // failure it can carry on from from a bug in this lane by class (#1386).
      assert.ok(err instanceof GlobalInstallError, 'the npm refusal is a GlobalInstallError')
      assert.match(
        err.message,
        new RegExp(`npm install -g ${escapeRegExp(packageSpec)} failed: EACCES permission denied`)
      )
      return true
    }
  )
})

async function currentPackageSpec() {
  const raw = await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8')
  const pkg = JSON.parse(raw)
  return `${pkg.name}@latest`
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function makeBuf() {
  let value = ''
  return {
    write(chunk) {
      value += String(chunk)
    },
    text() {
      return value
    },
  }
}


// @ref LLP 0404#install-policy [tests]: continuation requires consent or force after a failed or declined promotion
for (const scenario of [
  { name: 'accept global install', answers: [true], npmFails: false, promoted: true },
  { name: 'decline promotion and accept existing path', answers: [false, true], npmFails: false, promoted: false },
  { name: 'decline both choices', answers: [false, false], npmFails: false, rejects: true },
  { name: 'accept existing path after npm fails', answers: [true, true], npmFails: true, promoted: false },
  { name: 'decline existing path after npm fails', answers: [true, false], npmFails: true, rejects: true },
]) {
  test(`interactive durable CLI: ${scenario.name}`, async () => {
    const answers = [...scenario.answers]
    const stderr = makeBuf()
    let installs = 0
    // Pre-resolved: the keep-existing return carries the resolved spelling,
    // which on win32 gains a drive letter and backslashes.
    const binPath = path.resolve('/tmp/_npx/hypaware/bin/hypaware.js')
    const operation = ensureDurableBin({
      binPath, env: {}, stdout: makeBuf(), stderr, interactive: true,
      confirm: async (question) => {
        assert.match(question, answers.length === scenario.answers.length ? /Install a global CLI/ : /Continue with this installation/)
        return answers.shift() ?? false
      },
      runner: async (_cmd, args) => {
        if (args[0] === 'exec') return { exitCode: 0, stdout: '/tmp/global', stderr: '' }
        installs++
        return { exitCode: scenario.npmFails ? 1 : 0, stdout: '', stderr: 'EACCES' }
      },
    })
    if (scenario.rejects) await assert.rejects(operation, DurableBinRequiredError)
    else {
      const result = await operation
      assert.equal(result.installed, scenario.promoted)
      assert.equal(result.binPath, scenario.promoted ? globalHypawareBin('/tmp/global') : binPath)
    }
    assert.equal(answers.length, 0)
    assert.equal(installs, scenario.answers[0] ? 1 : 0)
    assert.match(stderr.text(), /npm prunes/)
  })
}

test('headless durable CLI fails closed unless force permits the original path', async () => {
  for (const force of [false, true]) {
    const binPath = path.resolve('/tmp/_npx/hypaware/bin/hypaware.js')
    const stderr = makeBuf()
    const operation = ensureDurableBin({
      binPath, env: {}, stdout: makeBuf(), stderr, interactive: false, force,
      confirm: async () => { assert.fail('headless must not prompt') },
      runner: async () => ({ exitCode: 1, stdout: '', stderr: 'registry unavailable' }),
    })
    if (force) {
      assert.equal((await operation).binPath, binPath)
      assert.match(stderr.text(), /continuing with/)
    } else await assert.rejects(operation, /registry unavailable.*--force/)
  }
})

test('a prefix lookup failure also allows an explicit temporary fallback', async () => {
  const binPath = path.resolve('/tmp/_npx/hypaware/bin/hypaware.js')
  const stderr = makeBuf()
  const result = await ensureDurableBin({
    binPath, env: {}, stdout: makeBuf(), stderr, interactive: false, force: true,
    runner: async (_cmd, args) => ({ exitCode: args[0] === 'exec' ? 1 : 0, stdout: '', stderr: 'no prefix' }),
  })
  assert.equal(result.binPath, binPath)
  assert.match(stderr.text(), /npm global prefix lookup failed/)
})

test('PATH guidance ignores npm temporary bins and quotes paths without editing the shell', { skip: process.platform === 'win32' && 'the guidance is a POSIX-shell surface (export PATH=), and its alias probe needs symlinks' }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hyp-path's-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const binDir = path.join(root, 'global bin')
  const binPath = path.join(binDir, 'hypaware')
  await fs.mkdir(binDir)
  await fs.writeFile(binPath, '#!/usr/bin/env node\n', { mode: 0o755 })
  await fs.symlink(binPath, path.join(binDir, 'hyp'))
  const temporary = path.join(root, 'node_modules', '.bin')
  await fs.mkdir(temporary, { recursive: true })
  await fs.symlink(binPath, path.join(temporary, 'hypaware'))
  await fs.symlink(binPath, path.join(temporary, 'hyp'))
  const stderr = makeBuf()
  writeCliPathGuidance(binPath, { PATH: temporary }, stderr)
  assert.match(stderr.text(), /export PATH=/)
  assert.match(stderr.text(), /Manage this installation now with:/)
  assert.ok(stderr.text().includes("'\\''"), 'apostrophes are shell escaped')
  assert.match(stderr.text(), / status\n/)
  const available = makeBuf()
  writeCliPathGuidance(binPath, { PATH: temporary + path.delimiter + binDir }, available)
  assert.equal(available.text(), '', 'a durable CLI and alias are available after npm exits')
  const shadowDir = path.join(root, 'shadow')
  await fs.mkdir(shadowDir)
  await fs.writeFile(path.join(shadowDir, 'hyp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeCliPathGuidance(binPath, { PATH: shadowDir + path.delimiter + binDir }, available)
  assert.equal(available.text(), '', 'any hyp on PATH is enough; which copy it is stays unchecked')
  await fs.unlink(path.join(binDir, 'hyp'))
  writeCliPathGuidance(binPath, { PATH: binDir }, available)
  assert.match(available.text(), /hyp is not on your shell PATH/, 'hypaware alone does not prove the hyp alias')
})

test('PATH advice for an ephemeral copy names the latest-tag global install', () => {
  const stderr = makeBuf()
  writeCliPathGuidance('/Users/hyp/.npm/_npx/abc/node_modules/hypaware/bin/hypaware.js', { PATH: '' }, stderr)
  assert.match(stderr.text(), /To make hyp available outside this directory, run: npm install -g hypaware@latest\n/)
})
