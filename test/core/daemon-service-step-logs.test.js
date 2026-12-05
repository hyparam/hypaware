// @ts-check

/**
 * Daemon install and start log each service-manager step, so an onboarding
 * failure can be read off the log afterwards: the subcommand, exit code and
 * duration, a bounded stderr excerpt and an error kind on failure, the
 * plist/unit write, and the pid wait's outcome.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { installLaunchAgent } from '../../src/core/daemon/macos.js'
import { installSystemdUnit } from '../../src/core/daemon/linux.js'
import { readBootFailureRecord } from '../../src/core/daemon/boot_failure.js'
import {
  STDERR_EXCERPT_MAX_CHARS,
  ServiceCommandTimeoutError,
  ServiceOpError,
  ServiceSpawnError,
  classifyServiceError,
  classifyServiceFailure,
  serviceFailureContext,
  stderrExcerpt,
} from '../../src/core/daemon/service_ops.js'
import { statusFilePath } from '../../src/core/runtime/paths.js'
import { withLogRecords } from '../helpers/log_records.js'

/** @import { TestContext } from 'node:test' */

const OK = { exitCode: 0, stdout: '', stderr: '' }

/**
 * @param {TestContext} t
 * @returns {string}
 */
function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-step-logs-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('stderrExcerpt collapses whitespace and caps the length', () => {
  assert.equal(stderrExcerpt('  a\n\n b\tc  '), 'a b c')
  assert.equal(stderrExcerpt(undefined), '')
  const long = 'x'.repeat(STDERR_EXCERPT_MAX_CHARS + 50)
  const cut = stderrExcerpt(long)
  assert.equal(cut.length, STDERR_EXCERPT_MAX_CHARS + 3)
  assert.ok(cut.endsWith('...'))
  assert.equal(stderrExcerpt('abcdef', 3), 'abc...')
})

test('stderrExcerpt masks credentials a unit or plist line echoes', () => {
  const out = stderrExcerpt(
    'Failed: Environment=HYP_REMOTE_TOKEN=abc123short\n'
    + '<key>HYP_REMOTE_TOKEN</key><string>plistsecret</string>\n'
    + 'fetch https://user:p@ss@registry.example.com/x\n'
    + 'ghp_' + 'a1B2'.repeat(9)
  )
  for (const secret of ['abc123short', 'plistsecret', 'p@ss', 'a1B2a1B2']) {
    assert.ok(!out.includes(secret), `${secret} is masked`)
  }
  assert.ok(out.includes('HYP_REMOTE_TOKEN='), 'the variable name stays for diagnosis')
  const split = stderrExcerpt('x'.repeat(490) + ' HYP_REMOTE_TOKEN=' + 'Q'.repeat(40), 500)
  assert.ok(!split.includes('QQQQ'), 'masked before the cut')
})

test('classifyServiceFailure names launchd and systemd environment failures', () => {
  assert.equal(classifyServiceFailure('launchctl', 5, 'Bootstrap failed: 5: Input/output error'), 'launchd_io_error')
  assert.equal(classifyServiceFailure('launchctl', 1, 'Load failed: 1: Operation not permitted'), 'launchd_not_permitted')
  assert.equal(classifyServiceFailure('launchctl', 119, 'Bootstrap failed: 119: Service is disabled'), 'launchd_service_disabled')
  assert.equal(classifyServiceFailure('launchctl', 125, 'Bootstrap failed: 125: Domain does not support specified action'), 'launchd_domain_unavailable')
  assert.equal(classifyServiceFailure('launchctl', 113, 'Could not find service "x" in domain'), 'launchd_service_not_found')
  assert.equal(classifyServiceFailure('launchctl', 2, 'something else'), 'launchd_failed')
  assert.equal(classifyServiceFailure('systemctl', 1, 'Failed to connect to bus: No medium found'), 'systemd_user_unavailable')
  assert.equal(classifyServiceFailure('systemctl', 1, '$DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined'), 'systemd_user_unavailable')
  assert.equal(classifyServiceFailure('systemctl', 1, 'Failed to connect to user scope bus via local transport'), 'systemd_user_unavailable')
  assert.equal(classifyServiceFailure('systemctl', 5, 'Unit hypaware.service not found.'), 'systemd_unit_not_found')
  assert.equal(classifyServiceFailure('systemctl', 1, 'Job for hypaware.service failed because the control process exited'), 'systemd_unit_failed')
  assert.equal(classifyServiceFailure('systemctl', 1, 'weird'), 'systemd_failed')
  assert.equal(classifyServiceFailure('schtasks', 1, 'ERROR'), 'schtasks_failed')
})

test('classifyServiceError separates spawn, timeout and exit failures', () => {
  assert.equal(classifyServiceError('systemctl', new ServiceSpawnError('no systemctl', 'ENOENT')), 'service_manager_missing')
  assert.equal(classifyServiceError('systemctl', new ServiceSpawnError('denied', 'EACCES')), 'service_manager_spawn_failed')
  assert.equal(classifyServiceError('launchctl', new ServiceCommandTimeoutError('slow')), 'service_manager_timeout')
  assert.equal(
    classifyServiceError('launchctl', new ServiceOpError('x', { exitCode: 5, stderr: 'Bootstrap failed: 5: Input/output error' })),
    'launchd_io_error',
  )
  assert.equal(classifyServiceError('launchctl', new ServiceOpError('failed to write /x')), 'service_op_failed')
  assert.equal(
    classifyServiceError('launchctl', new ServiceOpError('bootstrapped LaunchAgent x but launchd never started it', { stderr: '' })),
    'daemon_never_started',
  )
  assert.equal(classifyServiceError('launchctl', new TypeError('bug')), 'unexpected_error')
})

test('serviceFailureContext reports the session facts behind a missing user systemd', () => {
  /** @type {string[]} */
  const checked = []
  const ctx = serviceFailureContext('systemd_user_unavailable', {
    env: { SSH_CONNECTION: '1.2.3.4 1 5.6.7.8 22' },
    user: 'alice',
    exists: (p) => { checked.push(p); return false },
  })
  assert.deepEqual(ctx, {
    xdg_runtime_dir_set: false,
    dbus_session_bus_set: false,
    ssh_session: true,
    linger_enabled: false,
  })
  assert.deepEqual(checked, ['/var/lib/systemd/linger/alice'])
  assert.deepEqual(
    serviceFailureContext('launchd_not_permitted', { exists: (p) => p === '/Library/Managed Preferences' }),
    { managed_profile_present: true },
  )
  assert.deepEqual(serviceFailureContext('systemd_failed', { exists: () => { throw new Error('not read') } }), {})
})

test('a launchd install that never spawns logs each step and the pid wait timeout', async (t) => {
  const home = tempHome(t)
  const launchctl = {
    print: () => Promise.resolve({ exitCode: 113, stdout: '', stderr: 'Could not find service' }),
    bootout: () => Promise.resolve(OK),
    bootstrap: () => Promise.resolve(OK),
    kickstart: () => Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Load failed: 1: Operation not permitted\n' }),
  }
  const { result: thrown, records } = await withLogRecords(() => installLaunchAgent({
    homeDir: home,
    binPath: '/x/bin/hypaware.js',
    nodePath: '/x/node',
    configPath: path.join(home, 'hypaware-config.json'),
    launchctl,
    userDomain: 'gui/501',
    sleep: async function() {},
  }).then(() => undefined, (err) => err))
  assert.ok(thrown instanceof Error)

  const steps = records.filter((r) => r.body === 'daemon.service_command')
  assert.deepEqual(steps.map((r) => r.attributes.subcommand), ['print', 'bootstrap', 'kickstart'])
  // launchd's "not loaded" answer to print is an answer, not a failure.
  assert.equal(steps[0].attributes.exit_status, 'ok')
  assert.equal(steps[0].attributes.exit_code, 113)
  const kick = steps[2].attributes
  assert.equal(kick.exit_status, 'failed')
  assert.equal(kick.exit_code, 1)
  assert.equal(kick.error_kind, 'launchd_not_permitted')
  assert.equal(kick.stderr_excerpt, 'Load failed: 1: Operation not permitted')
  assert.equal(typeof kick.managed_profile_present, 'boolean')
  assert.equal(typeof kick.duration_ms, 'number')

  const written = records.filter((r) => r.body === 'daemon.service_file_written')
  assert.equal(written.length, 1)
  assert.match(String(written[0].attributes.target_path), /\.plist$/)

  const waits = records.filter((r) => r.body === 'daemon.wait_for_pid')
  assert.equal(waits.length, 1, 'the poll logs once, not per probe')
  assert.equal(waits[0].attributes.outcome, 'timeout')
  assert.equal(waits[0].attributes.error_kind, 'daemon_never_started')
  assert.equal(waits[0].attributes.last_exit_code, 113)
})

test('a systemd install with no user bus logs the session facts', async (t) => {
  const home = tempHome(t)
  const bus = { exitCode: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found\n' }
  const systemctl = {
    daemonReload: () => Promise.resolve(bus),
    enable: () => Promise.resolve(OK),
    disable: () => Promise.resolve(OK),
    start: () => Promise.resolve(OK),
    stop: () => Promise.resolve(OK),
    restart: () => Promise.resolve(OK),
    status: () => Promise.resolve(OK),
    show: () => Promise.resolve(OK),
  }
  const { result: thrown, records } = await withLogRecords(() => installSystemdUnit({
    homeDir: home,
    binPath: '/x/bin/hypaware.js',
    nodePath: '/x/node',
    configPath: path.join(home, 'hypaware-config.json'),
    systemctl,
    sleep: async function() {},
  }).then(() => undefined, (err) => err))
  assert.ok(thrown instanceof Error)
  const step = records.find((r) => r.body === 'daemon.service_command')
  assert.equal(step?.attributes.subcommand, 'daemon-reload')
  assert.equal(step?.attributes.error_kind, 'systemd_user_unavailable')
  assert.equal(typeof step?.attributes.xdg_runtime_dir_set, 'boolean')
  assert.equal(typeof step?.attributes.linger_enabled, 'boolean')
})

test('a failed plist write logs the path and errno', async (t) => {
  const home = tempHome(t)
  // A file where the LaunchAgents directory's plist should go: the write
  // fails with EISDIR / ENOTDIR, a host refusal the installer reports.
  const plistDir = path.join(home, 'agents')
  fs.mkdirSync(path.join(plistDir, 'com.hypaware.test.plist'), { recursive: true })
  const { result: thrown, records } = await withLogRecords(() => installLaunchAgent({
    homeDir: home,
    plistDir,
    label: 'com.hypaware.test',
    binPath: '/x/bin/hypaware.js',
    nodePath: '/x/node',
    configPath: path.join(home, 'hypaware-config.json'),
    launchctl: {
      print: () => Promise.resolve({ exitCode: 113, stdout: '', stderr: '' }),
      bootout: () => Promise.resolve(OK),
      bootstrap: () => Promise.resolve(OK),
      kickstart: () => Promise.resolve(OK),
    },
    userDomain: 'gui/501',
    sleep: async function() {},
  }).then(() => undefined, (err) => err))
  assert.ok(thrown instanceof Error)
  const failed = records.find((r) => r.body === 'daemon.service_file_write_failed')
  assert.ok(failed, 'the refused write is logged')
  assert.match(String(failed.attributes.target_path), /com\.hypaware\.test\.plist$/)
  assert.match(String(failed.attributes.error_kind), /^E[A-Z]+$/)
})

test('readBootFailureRecord quotes a persisted boot failure, and only that', (t) => {
  const stateRoot = tempHome(t)
  assert.equal(readBootFailureRecord(stateRoot), undefined)
  const file = statusFilePath(stateRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ state: 'running', warnings: [] }))
  assert.equal(readBootFailureRecord(stateRoot), undefined)
  fs.writeFileSync(file, JSON.stringify({ state: 'degraded', warnings: ['other', `boot_failed: ${'y'.repeat(600)}`] }))
  const record = readBootFailureRecord(stateRoot)
  assert.ok(record)
  assert.ok(record.message.startsWith('boot_failed: y'))
  assert.equal(record.message.length, 503)
  assert.ok(!Number.isNaN(Date.parse(record.recordedAt)))
  fs.writeFileSync(file, '{not json')
  assert.equal(readBootFailureRecord(stateRoot), undefined)
})
