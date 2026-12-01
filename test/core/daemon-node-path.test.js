// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { stableNodePath, plistFileName } from '../../src/core/daemon/platform.js'
import { planLaunchAgentInstall, readLaunchAgentProgram } from '../../src/core/daemon/macos.js'
import { planSystemdInstall, readSystemdUnitProgram } from '../../src/core/daemon/linux.js'
import { collectHypAwareStatus } from '../../src/core/daemon/status.js'
import { writePidFile } from '../../src/core/daemon/pid.js'
import { defaultConfigPath } from '../../src/core/config/schema.js'

/** @import { CollectStatusOptions } from '../../src/core/daemon/types.js' */

// Issue #3079. A Homebrew node reports its Cellar path, which `brew upgrade
// node` deletes; a service file written with it fails every start from then
// on, and `hyp status` sent people to `hyp daemon restart`, which starts the
// same dead path.

/**
 * A Homebrew prefix with node <version> in the Cellar and the two links
 * Homebrew keeps, each pointed at the version given (null: no link).
 *
 * @param {{ formula?: string, version?: string, opt?: string | null, bin?: string | null }} [opts]
 */
async function makeBrew({ formula = 'node', version = '26.12.1', opt = version, bin = version } = {}) {
  const prefix = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-brew-'))
  for (const v of new Set([version, opt, bin].filter((x) => x !== null))) {
    const dir = path.join(prefix, 'Cellar', formula, /** @type {string} */ (v), 'bin')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'node'), '#!/bin/sh\n')
  }
  if (opt !== null) {
    await fs.mkdir(path.join(prefix, 'opt'), { recursive: true })
    await fs.symlink(path.join('..', 'Cellar', formula, opt), path.join(prefix, 'opt', formula))
  }
  if (bin !== null) {
    await fs.mkdir(path.join(prefix, 'bin'), { recursive: true })
    await fs.symlink(path.join('..', 'Cellar', formula, bin, 'bin', 'node'), path.join(prefix, 'bin', 'node'))
  }
  // Node reports a resolved path, so the test does too (macOS tmpdir is a link).
  const real = await fs.realpath(prefix)
  return { prefix: real, execPath: path.join(real, 'Cellar', formula, version, 'bin', 'node') }
}

// The fixtures are a POSIX Homebrew tree. On Windows the temp path carries
// backslashes, the Cellar pattern cannot match, and every answer is the input
// unchanged, so these cases would pass or fail there for the wrong reason.
// Homebrew does not run on Windows, and the win32 installer never calls
// stableNodePath (it writes process.execPath).
const posixOnly = { skip: process.platform === 'win32' && 'Homebrew Cellar paths are POSIX; win32 installs use process.execPath' }

test('a Homebrew Cellar node is named by its formula\'s opt link when that link is the same binary', posixOnly, async () => {
  const { prefix, execPath } = await makeBrew()
  assert.equal(stableNodePath(execPath), `${prefix}/opt/node/bin/node`)
})

test('without an opt link, the shared bin link is used when it is the same binary', posixOnly, async () => {
  const { prefix, execPath } = await makeBrew({ opt: null })
  assert.equal(stableNodePath(execPath), `${prefix}/bin/node`)
})

test('a versioned formula keeps its own opt link', posixOnly, async () => {
  const { prefix, execPath } = await makeBrew({ formula: 'node@22', version: '22.20.0', bin: null })
  assert.equal(stableNodePath(execPath), `${prefix}/opt/node@22/bin/node`)
})

test('a link that resolves to another version is never used', posixOnly, async () => {
  const { execPath } = await makeBrew({ opt: '26.13.1', bin: '26.13.1' })
  assert.equal(stableNodePath(execPath), execPath, 'the install must run the node that ran it')
})

test('a Cellar node with no links stays as given', posixOnly, async () => {
  const { execPath } = await makeBrew({ opt: null, bin: null })
  assert.equal(stableNodePath(execPath), execPath)
})

test('a path outside a Cellar, or an unreadable one, stays as given', async () => {
  for (const p of ['/home/u/.nvm/versions/node/v24.2.0/bin/node', '/usr/bin/node', '/opt/homebrew/Cellar/node/1.0.0/bin/node-not']) {
    assert.equal(stableNodePath(p), p)
  }
  assert.equal(stableNodePath('/nowhere/Cellar/node/9.9.9/bin/node'), '/nowhere/Cellar/node/9.9.9/bin/node')
})

test('an explicit nodePath is kept, and the default is the stable form of this node', () => {
  const base = { binPath: '/usr/local/bin/hyp', configPath: '/h/.hyp/hypaware-config.json', logDir: '/h/.hyp/hypaware/logs' }
  assert.equal(planLaunchAgentInstall({ ...base, nodePath: '/x/node' }).nodePath, '/x/node')
  assert.equal(planSystemdInstall({ ...base, nodePath: '/x/node' }).nodePath, '/x/node')
  assert.equal(planLaunchAgentInstall(base).nodePath, stableNodePath(process.execPath))
  assert.equal(planSystemdInstall(base).nodePath, stableNodePath(process.execPath))
})

test('the program read back from a written plist and unit is the one rendered, odd characters included', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-service-program-'))
  const nodePath = '/opt/my node & "co"/<v>/bin/node'
  const binPath = '/usr/local/lib/node modules/hypaware/bin/hypaware.js'
  const base = { nodePath, binPath, configPath: '/h/c.json', logDir: '/h/logs' }

  const plist = planLaunchAgentInstall({ ...base, plistDir: dir })
  await fs.writeFile(plist.targetPath, plist.content)
  assert.deepEqual(readLaunchAgentProgram({ plistDir: dir }), { node: nodePath, bin: binPath })

  const unit = planSystemdInstall({ ...base, unitDir: dir })
  await fs.writeFile(unit.targetPath, unit.content)
  assert.deepEqual(readSystemdUnitProgram({ unitDir: dir }), { node: nodePath, bin: binPath })

  assert.equal(readLaunchAgentProgram({ plistDir: path.join(dir, 'none') }), null)
  assert.equal(readSystemdUnitProgram({ unitDir: path.join(dir, 'none') }), null)
})

/**
 * A home with a written service file for `platform` whose node is `nodePath`,
 * and a hyp that exists.
 *
 * @param {'darwin' | 'linux'} platform
 * @param {string} nodePath
 */
async function homeWithService(platform, nodePath) {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-status-program-'))
  await fs.mkdir(path.join(hypHome, 'hypaware', 'run'), { recursive: true })
  await fs.writeFile(defaultConfigPath(hypHome), JSON.stringify({ version: 2, plugins: [] }) + '\n')
  const binPath = path.join(hypHome, 'hypaware.js')
  await fs.writeFile(binPath, '')
  const base = { nodePath, binPath, configPath: defaultConfigPath(hypHome), logDir: path.join(hypHome, 'logs'), homeDir: hypHome }
  const plan = platform === 'darwin' ? planLaunchAgentInstall(base) : planSystemdInstall(base)
  await fs.mkdir(path.dirname(plan.targetPath), { recursive: true })
  await fs.writeFile(plan.targetPath, plan.content)
  /** @type {CollectStatusOptions} */
  const opts = {
    env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
    homeDir: hypHome,
    platform,
    // Loaded with nothing running: the state #3079 reported.
    launchAgentStatus: async () => ({ loaded: true }),
    systemdUnitStatus: async () => ({ loaded: true }),
  }
  return opts
}

for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
  test(`${platform}: a service whose node is gone is named as the cause, with hyp daemon install as the repair`, async () => {
    const gone = '/opt/homebrew/Cellar/node/26.12.1/bin/node'
    const report = await collectHypAwareStatus(await homeWithService(platform, gone))
    const found = report.diagnostics.filter((d) => d.kind === 'daemon_program_missing')
    assert.equal(found.length, 1, JSON.stringify(report.diagnostics))
    assert.equal(found[0].severity, 'error')
    assert.match(found[0].message, /Cellar\/node\/26\.12\.1\/bin\/node', which no longer exists/)
    assert.match(found[0].repair?.[0] ?? '', /^hyp daemon install\b/)
    assert.ok(!report.diagnostics.some((d) => d.repair?.some((r) => r.startsWith('hyp daemon restart'))), 'nothing may still say restart')
  })

  test(`${platform}: a service whose node exists raises nothing new`, async () => {
    const report = await collectHypAwareStatus(await homeWithService(platform, process.execPath))
    assert.equal(report.diagnostics.some((d) => d.kind === 'daemon_program_missing'), false)
  })
}

test('a daemon still running from the old binary is warned, not counted as an outage', async () => {
  const opts = await homeWithService('darwin', '/opt/homebrew/Cellar/node/26.12.1/bin/node')
  const hypHome = /** @type {string} */ (opts.homeDir)
  writePidFile(path.join(hypHome, 'hypaware'), /** @type {any} */ ({ pid: process.pid, runId: 'test-run', mode: 'foreground' }))
  const report = await collectHypAwareStatus(opts)
  const found = report.diagnostics.find((d) => d.kind === 'daemon_program_missing')
  assert.equal(found?.severity, 'warning')
  assert.match(found?.message ?? '', /its next start will fail/)
  assert.equal(report.overall, 'healthy')
})

test('the plist file name the status read looks for is the one the installer writes', () => {
  assert.equal(path.basename(planLaunchAgentInstall({ nodePath: '/n', binPath: '/b', configPath: '/c', logDir: '/l', plistDir: '/p' }).targetPath), plistFileName())
})
