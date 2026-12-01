// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { idleClients, renderStatusSummary } from '../../src/core/commands/status.js'
import { defaultConfigPath } from '../../src/core/config/schema.js'
import { isolatedClientEnv } from '../../hypaware-core/smoke/lib/isolation.js'

/** @import { HypAwareStatusReport } from '../../src/core/daemon/types.js' */

// Issue #3080. Codex's transcript lane answers `unknown` when no row was ever
// captured (LLP 0546), which is also what a Codex that never ran on this
// machine looks like. With no sign of use it reads "No activity yet" and needs
// no attention; a sessions directory with anything in it keeps the warning.

const CODEX_CLIENT = { name: 'codex', plugin: '@hypaware/codex', configured: true, recording: true, attached: false, attachable: false }
const UNKNOWN = { client: 'codex', plugin: '@hypaware/codex', source: null, state: /** @type {const} */ ('unknown'),
  lastEventAt: null, lastTranscriptActivityAt: null, attachedAt: null, listenerStartedAt: null, gapMs: 0 }

/** @param {Partial<HypAwareStatusReport>} [overrides] */
function report(overrides = {}) {
  return /** @type {HypAwareStatusReport} */ ({
    overall: 'healthy', daemon: { running: true, state: 'healthy' },
    clients: [CODEX_CLIENT], sources: [], diagnostics: [], captureHealth: [UNKNOWN],
    cache: { totalBytes: 0, oldestDate: null }, retention: { days: 90, source: 'config' },
    clientSync: null, layered: null, clientActions: null, usagePolicy: null,
    firstSyncHoldDeadline: null, cacheFlushFailures: [], cacheFlushFailuresTotal: 0,
    ...overrides,
  })
}

async function home() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'hyp-codex-idle-'))
}

test('no sessions directory: codex is idle', async () => {
  const dir = await home()
  assert.deepEqual([...await idleClients(report(), { HOME: dir })], ['codex'])
})

test('an empty sessions directory: codex is idle', async () => {
  const dir = await home()
  await fs.mkdir(path.join(dir, '.codex', 'sessions'), { recursive: true })
  assert.deepEqual([...await idleClients(report(), { HOME: dir })], ['codex'])
})

test('a sessions directory with an entry: codex keeps the warning', async () => {
  const dir = await home()
  await fs.mkdir(path.join(dir, '.codex', 'sessions', '2026'), { recursive: true })
  assert.equal((await idleClients(report(), { HOME: dir })).size, 0)
})

test('CODEX_HOME moves the sessions directory the read looks at', async () => {
  const dir = await home()
  const codexHome = path.join(dir, 'elsewhere')
  await fs.mkdir(path.join(codexHome, 'sessions', '2026'), { recursive: true })
  assert.equal((await idleClients(report(), { HOME: dir, CODEX_HOME: codexHome })).size, 0)
  assert.equal((await idleClients(report(), { HOME: dir })).size, 1, 'the default home has no sessions')
})

test('a failing history import keeps the warning whatever the sign', async () => {
  const dir = await home()
  const failing = report({ diagnostics: [{ severity: 'error', kind: 'backfill_failed', message: 'codex history import failed on its last run', repair: [] }] })
  assert.equal((await idleClients(failing, { HOME: dir })).size, 0)
})

test('a captured row, a telemetry line, or another state is never idle', async () => {
  const dir = await home()
  for (const capture of [
    { ...UNKNOWN, lastEventAt: '2026-11-01T00:00:00.000Z' },
    { ...UNKNOWN, source: 'codex-telemetry' },
    { ...UNKNOWN, state: /** @type {const} */ ('ok') },
  ]) {
    assert.equal((await idleClients(report({ captureHealth: [capture] }), { HOME: dir })).size, 0, JSON.stringify(capture))
  }
})

test('another client with the same unknown shape is untouched', async () => {
  const dir = await home()
  const other = report({
    clients: [{ ...CODEX_CLIENT, name: 'opencode', plugin: '@hypaware/opencode' }],
    captureHealth: [{ ...UNKNOWN, client: 'opencode', plugin: '@hypaware/opencode' }],
  })
  assert.equal((await idleClients(other, { HOME: dir })).size, 0)
})

test('the compact view reads "No activity yet", outside Attention, and the heading stays healthy', () => {
  let text = ''
  renderStatusSummary({ report: report(), stdout: { write(chunk) { text += chunk } }, idle: new Set(['codex']) })
  assert.match(text, /^HypAware · Healthy\n/)
  assert.match(text, /codex\s+No activity yet\s+/)
  assert.doesNotMatch(text, /Attention|capture is unconfirmed|hyp backfill codex/)
})

test('end to end: hyp status and --verbose read the sessions directory, and --json keeps unknown', async () => {
  const dir = await home()
  try {
    const env = { ...isolatedClientEnv(process.env, dir), HYP_CONFIG: '' }
    const hypHome = path.join(dir, '.hyp')
    await fs.mkdir(hypHome, { recursive: true })
    await fs.writeFile(defaultConfigPath(hypHome), JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/codex' }] }) + '\n')
    const run = (/** @type {string[]} */ flags) => {
      const result = spawnSync(process.execPath, ['bin/hypaware.js', 'status', ...flags], { env, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    const before = run([])
    assert.match(before, /codex\s+No activity yet/)
    assert.doesNotMatch(before, /codex: capture is unconfirmed/)
    const verbose = run(['--verbose'])
    assert.match(verbose, /codex.*\[no activity yet\]/)
    assert.doesNotMatch(verbose, /codex: capture is unconfirmed|\[capture unconfirmed\]/)
    const json = JSON.parse(run(['--json']))
    const codexHealth = (json.capture_health ?? json.captureHealth ?? []).find((/** @type {any} */ c) => c.client === 'codex')
    assert.equal(codexHealth?.state, 'unknown', JSON.stringify(json.capture_health ?? json.captureHealth))

    await fs.mkdir(path.join(dir, '.codex', 'sessions', '2026', '12', '01'), { recursive: true })
    const after = run([])
    assert.match(after, /codex\s+Capture unconfirmed/)
    assert.match(after, /codex: capture is unconfirmed; no captured row has been verified/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
