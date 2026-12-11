// @ts-check

// The self-repair of a service file that names a versioned Homebrew node
// (issue #3079, LLP 0636): the hourly gate, recognizing a file this repo
// wrote, choosing the stable node, and the repair with its rollback, driven
// through fake launchctl and systemctl adapters on temp directories.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildPlist, plistPathFor } from '../../src/core/daemon/macos.js'
import { buildUnit, unitPathFor } from '../../src/core/daemon/linux.js'
import { LAUNCH_LABEL, cellarNode, defaultPlistDir, defaultUnitDir } from '../../src/core/daemon/platform.js'
import {
  chooseStableNode,
  recognizePlist,
  recognizeUnit,
  repairPinnedServiceFile,
  startPinnedNodeRepair,
} from '../../src/core/daemon/service_repair.js'
import {
  SERVICE_REPAIR_BACKOFF_MS,
  SERVICE_REPAIR_CHECK_INTERVAL_MS,
  recentServiceRepair,
  serviceRepairCheckDue,
  serviceRepairMarkerPath,
  serviceRepairRecordPath,
} from '../../src/core/daemon/service_repair_gate.js'
import { withLogRecords } from '../helpers/log_records.js'

const PINNED = '/opt/homebrew/Cellar/node/22.11.0/bin/node'
const OPT = '/opt/homebrew/opt/node/bin/node'
const NOW = Date.parse('2026-12-04T12:00:00Z')

/** @param {import('node:test').TestContext} t */
function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'service-repair-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const stateRoot = path.join(home, '.hyp', 'hypaware')
  fs.mkdirSync(stateRoot, { recursive: true })
  return { home, stateRoot, configPath: path.join(home, '.hyp', 'hypaware-config.json') }
}

/** @param {{ home: string, configPath: string }} env @param {{ foreground?: boolean, nodePath?: string, extra?: string }} [opts] */
function plistText(env, opts = {}) {
  let text = buildPlist({
    nodePath: opts.nodePath ?? PINNED,
    binPath: '/opt/homebrew/lib/node_modules/hypaware/bin/hypaware.js',
    configPath: env.configPath,
    logDir: path.posix.join(env.home, '.hyp', 'hypaware', 'logs'),
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', HYP_HOME: path.posix.join(env.home, '.hyp') },
  })
  if (opts.foreground) text = text.replace('    <string>run</string>\n', '    <string>run</string>\n    <string>--foreground</string>\n')
  if (opts.extra) text = text.replace('</dict>\n</plist>', `${opts.extra}\n</dict>\n</plist>`)
  return text
}

/** @param {{ home: string }} env @param {string} text */
function writePlist(env, text) {
  const file = plistPathFor(defaultPlistDir(env.home), LAUNCH_LABEL)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

/** A filesystem where the pinned node, its opt link and bin link resolve as given. */
function fakeFs(/** @type {Record<string, string>} */ links) {
  return {
    /** @param {string} p */
    realpathSync(p) {
      if (Object.hasOwn(links, p)) return links[p]
      throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
    },
  }
}

/**
 * A launchctl that records its calls. The job is loaded and running until
 * a bootout; a bootstrap loads it again; a kickstart starts it unless
 * `neverStarts`.
 *
 * @param {{ manager?: string, loaded?: boolean, neverStarts?: boolean }} [opts]
 */
function fakeLaunchctl(opts = {}) {
  /** @type {string[]} */
  const calls = []
  let loaded = opts.loaded ?? true
  let running = loaded
  const ok = (stdout = '') => Promise.resolve({ exitCode: 0, stdout, stderr: '' })
  return {
    calls,
    managername() { calls.push('managername'); return ok(`${opts.manager ?? 'Aqua'}\n`) },
    /** @param {string[]} args */
    print(args) {
      calls.push(`print ${args[0]}`)
      if (!loaded) return Promise.resolve({ exitCode: 113, stdout: '', stderr: 'Could not find service' })
      return ok(running ? 'state = running\n\tpid = 4242\n' : 'state = not running\n')
    },
    /** @param {string[]} args */
    bootout(args) { calls.push(`bootout ${args[0]}`); loaded = false; running = false; return ok() },
    /** @param {string[]} args */
    bootstrap(args) { calls.push(`bootstrap ${args.join(' ')}`); loaded = true; return ok() },
    /** @param {string[]} args */
    kickstart(args) { calls.push(`kickstart ${args[0]}`); running = !opts.neverStarts; return ok() },
  }
}

const noSleep = async () => {}

// ---------------------------------------------------------------------
// The hourly gate
// ---------------------------------------------------------------------

test('the gate is due once, then quiet for an hour, from one stat', (t) => {
  const env = tempHome(t)
  const { stateRoot } = env
  writePlist(env, plistText(env))
  const base = { argv: ['claude-hook', 'session-context'], platform: /** @type {NodeJS.Platform} */ ('darwin'), stateRoot, homeDir: env.home }
  assert.equal(serviceRepairCheckDue({ ...base, nowMs: NOW }), true, 'no marker yet: due')
  assert.equal(fs.statSync(serviceRepairMarkerPath(stateRoot)).mtimeMs, NOW + SERVICE_REPAIR_CHECK_INTERVAL_MS)
  assert.equal(serviceRepairCheckDue({ ...base, nowMs: NOW + 60_000 }), false, 'within the hour: not due')
  assert.equal(serviceRepairCheckDue({ ...base, nowMs: NOW + SERVICE_REPAIR_CHECK_INTERVAL_MS }), true, 'an hour later: due again')
})

test('the gate never runs on Windows, in the daemon, in the service verbs, or in a dry run', (t) => {
  const env = tempHome(t)
  const { stateRoot } = env
  writePlist(env, plistText(env))
  const homeDir = env.home
  assert.equal(serviceRepairCheckDue({ argv: ['status'], platform: 'win32', stateRoot, homeDir, nowMs: NOW }), false)
  for (const verb of ['run', 'install', 'uninstall', 'start', 'stop', 'restart']) {
    assert.equal(serviceRepairCheckDue({ argv: ['daemon', verb], platform: 'darwin', stateRoot, homeDir, nowMs: NOW }), false, verb)
  }
  for (const argv of [['setup', '--yes', '--dry-run'], ['setup', '--dry-run=true']]) {
    assert.equal(serviceRepairCheckDue({ argv, platform: 'darwin', stateRoot, homeDir, nowMs: NOW }), false, argv.join(' '))
  }
  assert.equal(fs.existsSync(serviceRepairMarkerPath(stateRoot)), false, 'no marker written by a process that never checks')
  assert.equal(serviceRepairCheckDue({ argv: ['daemon', 'status'], platform: 'darwin', stateRoot, homeDir, nowMs: NOW }), true)
})

test('with no service file installed, the gate writes nothing', (t) => {
  const env = tempHome(t)
  for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
    assert.equal(serviceRepairCheckDue({ argv: ['status'], platform, stateRoot: env.stateRoot, homeDir: env.home, nowMs: NOW }), false, platform)
  }
  assert.deepEqual(fs.readdirSync(env.stateRoot), [], 'a fresh state root stays empty')
})

test('only a versioned Homebrew node starts a repair', (t) => {
  const env = tempHome(t)
  /** @type {string[][]} */
  const spawned = []
  const spawnImpl = /** @type {any} */ ((/** @type {string} */ _cmd, /** @type {string[]} */ args) => { spawned.push(args); return { on() {}, unref() {} } })
  writePlist(env, plistText(env, { nodePath: '/Users/u/.nvm/versions/node/v22.11.0/bin/node' }))
  assert.equal(startPinnedNodeRepair({ platform: 'darwin', homeDir: env.home, env: {}, binPath: '/bin/hyp', spawnImpl }), false, 'a version-manager path is left alone')
  writePlist(env, plistText(env))
  assert.equal(startPinnedNodeRepair({ platform: 'darwin', homeDir: env.home, env: {}, binPath: '/bin/hyp', spawnImpl }), true)
  assert.deepEqual(spawned, [['/bin/hyp', 'daemon', 'install', '--repair-pinned-node']])
  assert.equal(cellarNode('/usr/local/bin/node'), null)
})

// ---------------------------------------------------------------------
// Recognizing a file this repo wrote
// ---------------------------------------------------------------------

test('a plist this repo wrote is recognized in both shapes, and nothing else is', (t) => {
  const env = tempHome(t)
  const current = recognizePlist(plistText(env))
  assert.equal(current?.shape, 'current')
  assert.equal(current?.nodePath, PINNED)
  assert.equal(current?.configPath, env.configPath)
  assert.deepEqual(current?.env, { PATH: '/opt/homebrew/bin:/usr/bin:/bin', HYP_HOME: path.posix.join(env.home, '.hyp') })
  assert.equal(recognizePlist(plistText(env, { foreground: true }))?.shape, 'pre-1.35', 'the shape before v1.35.0, with --foreground')
  assert.equal(recognizePlist(plistText(env, { extra: '  <key>Nice</key>\n  <integer>5</integer>' })), null, 'a key we never write')
  assert.equal(recognizePlist(plistText(env).replace(LAUNCH_LABEL, 'com.example.other')), null, 'another label')
  assert.equal(recognizePlist(plistText(env).replace('<string>run</string>', '<string>run</string>\n    <string>--verbose</string>')), null, 'another argument')
  assert.equal(recognizePlist(plistText(env).replace('  <key>RunAtLoad</key>', '<key>RunAtLoad</key>')), null, 'a whitespace edit')
})

test('a systemd unit this repo wrote is recognized in both shapes, and nothing else is', (t) => {
  const env = tempHome(t)
  const unit = buildUnit({
    nodePath: '/home/linuxbrew/.linuxbrew/Cellar/node/22.11.0/bin/node',
    binPath: '/home/u/.local/lib/node_modules/hypaware/bin/hypaware.js',
    configPath: env.configPath,
    logDir: path.posix.join(env.home, '.hyp', 'hypaware', 'logs'),
    env: { PATH: '/usr/bin:/bin', NOTE: 'has "quotes" and \\ backslash' },
  })
  const current = recognizeUnit(unit)
  assert.equal(current?.shape, 'current')
  assert.equal(current?.env?.NOTE, 'has "quotes" and \\ backslash')
  const old = unit.replace(/ daemon run --config /, ' daemon run --foreground --config ')
  assert.equal(recognizeUnit(old)?.shape, 'pre-1.35')
  assert.equal(recognizeUnit(unit.replace('Restart=always', 'Restart=on-failure')), null)
  assert.equal(recognizeUnit(unit + 'Nice=5\n'), null)
})

// ---------------------------------------------------------------------
// Choosing the stable node
// ---------------------------------------------------------------------

test('the stable node is the same formula at its current version, or none', () => {
  const v1 = '/opt/homebrew/Cellar/node/22.11.0/bin/node'
  const v2 = '/opt/homebrew/Cellar/node/23.3.0/bin/node'
  // Still running: only a link that resolves to this very binary.
  assert.equal(chooseStableNode(PINNED, fakeFs({ [PINNED]: v1, [OPT]: v1 })), OPT)
  assert.equal(chooseStableNode(PINNED, fakeFs({ [PINNED]: v1, [OPT]: v2, '/opt/homebrew/bin/node': v2 })), null, 'a link to another version is not this binary')
  // Already broken: the formula's opt link, else bin/node into the same formula.
  assert.equal(chooseStableNode(PINNED, fakeFs({ [OPT]: v2 })), OPT)
  assert.equal(chooseStableNode(PINNED, fakeFs({ '/opt/homebrew/bin/node': v2 })), '/opt/homebrew/bin/node')
  assert.equal(chooseStableNode(PINNED, fakeFs({ '/opt/homebrew/bin/node': '/opt/homebrew/Cellar/node@20/20.18.0/bin/node' })), null, 'another formula')
  assert.equal(chooseStableNode(PINNED, fakeFs({})), null)
  assert.equal(chooseStableNode('/usr/local/bin/node', fakeFs({})), null)
})

// ---------------------------------------------------------------------
// The repair
// ---------------------------------------------------------------------

const LINKS = fakeFs({ [PINNED]: '/opt/homebrew/Cellar/node/22.11.0/bin/node', [OPT]: '/opt/homebrew/Cellar/node/22.11.0/bin/node' })

/** @param {ReturnType<typeof tempHome>} env @param {Record<string, unknown>} [over] */
function repairOpts(env, over = {}) {
  return {
    platform: /** @type {NodeJS.Platform} */ ('darwin'),
    homeDir: env.home,
    env: {},
    stateRoot: env.stateRoot,
    now: () => NOW,
    fsImpl: LINKS,
    provenance: 'global-candidate',
    userDomain: 'gui/501',
    sleep: noSleep,
    ...over,
  }
}

test('a pinned plist is rewritten in the current shape, the old one kept, and the job reloaded once', async (t) => {
  const env = tempHome(t)
  const before = plistText(env, { foreground: true })
  const file = writePlist(env, before)
  const launchctl = fakeLaunchctl()
  const { result, records } = await withLogRecords(() => repairPinnedServiceFile(repairOpts(env, { launchctl })))
  assert.deepEqual(result, { action: 'repaired', from: PINNED, to: OPT })
  assert.equal(fs.readFileSync(file, 'utf8'), plistText(env, { nodePath: OPT }), 'only the node changed, in the current shape')
  const backup = path.join(env.stateRoot, 'run', `${LAUNCH_LABEL}.plist.pre-repair`)
  assert.equal(fs.readFileSync(backup, 'utf8'), before, 'the old file is kept in the run dir')
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [`${LAUNCH_LABEL}.plist`], 'nothing is added beside the service file')
  assert.equal(recentServiceRepair(env.stateRoot, NOW)?.backup, backup)
  assert.deepEqual(launchctl.calls.filter((c) => !c.startsWith('print')), ['managername', `bootout gui/501/${LAUNCH_LABEL}`, `bootstrap gui/501 ${file}`, `kickstart gui/501/${LAUNCH_LABEL}`])
  assert.equal(recentServiceRepair(env.stateRoot, NOW + 60_000)?.to, OPT)
  assert.equal(recentServiceRepair(env.stateRoot, NOW + 25 * 3600_000), null, 'the note lasts a day')
  assert.equal(fs.statSync(serviceRepairMarkerPath(env.stateRoot)).mtimeMs, NOW + SERVICE_REPAIR_CHECK_INTERVAL_MS)
  const repaired = records.find((r) => r.body === 'daemon.service_repaired')
  assert.equal(repaired?.attributes.from, PINNED)
  assert.equal(repaired?.attributes.shape, 'pre-1.35')
  assert.ok(records.some((r) => r.body === 'daemon.service_repair_decision'))
  // Never twice: the repaired file names no versioned node.
  const again = await repairPinnedServiceFile(repairOpts(env, { launchctl: fakeLaunchctl() }))
  assert.deepEqual(again, { action: 'skipped', reason: 'not_pinned' })
})

test('a reload that never starts puts the old file back, loads it, and waits a day', async (t) => {
  const env = tempHome(t)
  const before = plistText(env)
  const file = writePlist(env, before)
  const { result, records } = await withLogRecords(() => repairPinnedServiceFile(repairOpts(env, { launchctl: fakeLaunchctl({ neverStarts: true }) })))
  assert.equal(result.action, 'failed')
  assert.equal(result.reason, 'reload_failed')
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the file it replaced, verbatim')
  const failed = records.find((r) => r.body === 'daemon.service_repair_failed')
  assert.equal(failed?.attributes.error_kind, 'reload_failed')
  const restored = records.find((r) => r.body === 'daemon.service_repair_restored')
  assert.equal(restored?.attributes.file_restored, true)
  assert.equal(restored?.attributes.error_kind, 'restore_reload_failed', 'the old file does not start either here')
  assert.equal(fs.statSync(serviceRepairMarkerPath(env.stateRoot)).mtimeMs, NOW + SERVICE_REPAIR_BACKOFF_MS)
  assert.equal(recentServiceRepair(env.stateRoot, NOW), null, 'no repair to report')
})

test('outside the GUI session, or with the job stopped, nothing is written or booted out', async (t) => {
  for (const [launchctl, reason] of /** @type {const} */ ([[fakeLaunchctl({ manager: 'Background' }), 'no_session'], [fakeLaunchctl({ loaded: false }), 'not_loaded']])) {
    const env = tempHome(t)
    const before = plistText(env)
    const file = writePlist(env, before)
    const result = await repairPinnedServiceFile(repairOpts(env, { launchctl }))
    assert.equal(result.reason, reason)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(fs.existsSync(path.join(env.stateRoot, 'run', `${LAUNCH_LABEL}.plist.pre-repair`)), false)
    assert.equal(launchctl.calls.some((c) => c.startsWith('bootout') || c.startsWith('bootstrap')), false, reason)
    assert.equal(fs.statSync(serviceRepairMarkerPath(env.stateRoot)).mtimeMs, NOW + SERVICE_REPAIR_CHECK_INTERVAL_MS, 'the hourly cadence, not a day')
  }
})

test('auto_update off, a file we did not write, a non-global install and a held lock all leave the file alone', async (t) => {
  /** @type {[string, (env: ReturnType<typeof tempHome>) => Record<string, unknown>, string | null][]} */
  const cases = [
    ['auto_update_off', (env) => { fs.writeFileSync(env.configPath, JSON.stringify({ auto_update: false })); return {} }, null],
    // A config edit wins over the daemon's stale cached flag.
    ['auto_update_off', (env) => {
      fs.writeFileSync(env.configPath, JSON.stringify({ auto_update: false }))
      fs.mkdirSync(path.join(env.stateRoot, 'state'), { recursive: true })
      fs.writeFileSync(path.join(env.stateRoot, 'state', 'self-update.json'), JSON.stringify({ auto_update: true }))
      return {}
    }, null],
    ['auto_update_off', (env) => {
      fs.mkdirSync(path.join(env.stateRoot, 'state'), { recursive: true })
      fs.writeFileSync(path.join(env.stateRoot, 'state', 'self-update.json'), JSON.stringify({ auto_update: false }))
      return {}
    }, null],
    ['not_ours', () => ({}), '  <key>Nice</key>\n  <integer>5</integer>'],
    ['not_global_install', () => ({ provenance: 'checkout' }), null],
    ['locked', (env) => { fs.mkdirSync(path.join(env.stateRoot, 'run'), { recursive: true }); fs.writeFileSync(path.join(env.stateRoot, 'run', 'service-repair.lock'), ''); return { now: () => Date.now() } }, null],
  ]
  for (const [reason, setup, extra] of cases) {
    const env = tempHome(t)
    const before = plistText(env, extra ? { extra } : {})
    const file = writePlist(env, before)
    const launchctl = fakeLaunchctl()
    const result = await repairPinnedServiceFile(repairOpts(env, { launchctl, ...setup(env) }))
    assert.equal(result.reason, reason)
    assert.equal(fs.readFileSync(file, 'utf8'), before, reason)
    assert.equal(launchctl.calls.length, 0, `${reason}: no launchctl call at all`)
  }
})

test('a pinned systemd unit is rewritten and restarted', async (t) => {
  const env = tempHome(t)
  const node = '/home/linuxbrew/.linuxbrew/Cellar/node/22.11.0/bin/node'
  const opt = '/home/linuxbrew/.linuxbrew/opt/node/bin/node'
  const unitArgs = { nodePath: node, binPath: '/home/u/.local/bin/hyp', configPath: env.configPath, logDir: path.posix.join(env.home, 'logs') }
  const file = unitPathFor(defaultUnitDir(env.home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, buildUnit(unitArgs))
  /** @type {string[]} */
  const calls = []
  const ok = (stdout = '') => Promise.resolve({ exitCode: 0, stdout, stderr: '' })
  const systemctl = {
    showEnvironment() { calls.push('show-environment'); return ok('HOME=/home/u\n') },
    daemonReload() { calls.push('daemon-reload'); return ok() },
    /** @param {string} u */ enable(u) { calls.push(`enable ${u}`); return ok() },
    /** @param {string} u */ disable(u) { calls.push(`disable ${u}`); return ok() },
    /** @param {string} u */ start(u) { calls.push(`start ${u}`); return ok() },
    /** @param {string} u */ stop(u) { calls.push(`stop ${u}`); return ok() },
    /** @param {string} u */ restart(u) { calls.push(`restart ${u}`); return ok() },
    /** @param {string} u */ status(u) { calls.push(`status ${u}`); return ok() },
    show() { return ok('LoadState=loaded\nActiveState=failed\nMainPID=4242\n') },
  }
  const result = await repairPinnedServiceFile(repairOpts(env, {
    platform: 'linux', systemctl, fsImpl: fakeFs({ [node]: node, [opt]: node }),
  }))
  assert.deepEqual(result, { action: 'repaired', from: node, to: opt })
  assert.equal(fs.readFileSync(file, 'utf8'), buildUnit({ ...unitArgs, nodePath: opt }))
  assert.deepEqual(calls, ['show-environment', 'daemon-reload', 'enable hypaware.service', 'restart hypaware.service'])
})

/** @param {string} stateRoot @returns {Record<string, unknown>[]} */
function daemonLogLines(stateRoot) {
  const file = path.join(stateRoot, 'logs', 'daemon.log')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

// @ref LLP 0636#visible [tests]: a skipped and a failed repair each leave a line in the daemon log, which a default install (no log provider) otherwise never sees
test('a skipped and a failed repair each leave a line in the daemon log, its directory made when missing', async (t) => {
  const skipped = tempHome(t)
  writePlist(skipped, plistText(skipped, { extra: '  <key>Nice</key>\n  <integer>5</integer>' }))
  assert.equal(fs.existsSync(path.join(skipped.stateRoot, 'logs')), false, 'no logs directory yet')
  assert.equal((await repairPinnedServiceFile(repairOpts(skipped))).reason, 'not_ours')
  const skip = daemonLogLines(skipped.stateRoot).find((line) => line.event === 'daemon.service_repair_skipped')
  assert.equal(skip?.reason, 'not_ours')
  assert.equal(skip?.level, 'info')

  const failed = tempHome(t)
  writePlist(failed, plistText(failed))
  const result = await repairPinnedServiceFile(repairOpts(failed, { launchctl: fakeLaunchctl({ neverStarts: true }) }))
  assert.equal(result.reason, 'reload_failed')
  const lines = daemonLogLines(failed.stateRoot)
  const fail = lines.find((line) => line.event === 'daemon.service_repair_failed')
  assert.equal(fail?.error_kind, 'reload_failed')
  assert.equal(fail?.level, 'error')
  assert.ok(lines.some((line) => line.event === 'daemon.service_repair_restored'))
})

test('a daemon log that cannot be written never stops the repair', async (t) => {
  const env = tempHome(t)
  const file = writePlist(env, plistText(env))
  // A directory where the log file should be: every append fails.
  fs.mkdirSync(path.join(env.stateRoot, 'logs', 'daemon.log'), { recursive: true })
  const launchctl = fakeLaunchctl()
  assert.deepEqual(await repairPinnedServiceFile(repairOpts(env, { launchctl })), { action: 'repaired', from: PINNED, to: OPT })
  assert.equal(fs.readFileSync(file, 'utf8'), plistText(env, { nodePath: OPT }))
  assert.ok(launchctl.calls.includes(`kickstart gui/501/${LAUNCH_LABEL}`), 'the daemon was started')
})
