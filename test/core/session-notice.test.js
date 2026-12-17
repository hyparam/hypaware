// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runClientNotice } from '../../src/core/commands/clients.js'
import { isSessionNoticeOn, isSessionNoticeShown, validateSessionNotice } from '../../src/core/config/session_notice.js'
import { answerRecordingNotice, isSessionIgnoredOnDisk } from '../../src/core/usage-policy/recording_notice.js'
import http from 'node:http'
import { resolveCentralLayerPath } from '../../src/core/config/apply.js'
import { readObservabilityEnv } from '../../src/core/observability/env.js'
import { configControlSeedPath } from '../../src/core/runtime/paths.js'
import { validateClaudeConfig } from '../../hypaware-core/plugins-workspace/claude/src/config.js'
import { validateCodexConfig } from '../../hypaware-core/plugins-workspace/codex/src/config.js'
import { validateOpenCodeConfig } from '../../hypaware-core/plugins-workspace/opencode/src/config.js'
import { validatePiConfig } from '../../hypaware-core/plugins-workspace/pi/src/config.js'
import { runClaudeClassifyHook } from '../../hypaware-core/plugins-workspace/claude/src/classify_hook.js'
import { runCodexClassifyHook } from '../../hypaware-core/plugins-workspace/codex/src/classify_hook.js'
import { Readable } from 'node:stream'

const PLUGIN = '@hypaware/pi'

// @ref LLP 0649#key [tests]: absent is off; only "on" and "off" validate, in all four collector sections
test('session_notice defaults off and validates in every collector section', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-notice-'))
  try {
    const env = { HYP_HOME: root }
    const file = path.join(root, 'hypaware-config.json')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), false)
    for (const value of [undefined, 'off', true, 'invalid', 'on']) {
      await fs.writeFile(file, JSON.stringify({ version: 2, plugins: [{ name: PLUGIN, config: { session_notice: value } }] }))
      assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), value === 'on')
      assert.equal(await isSessionNoticeShown({ env, plugin: PLUGIN }), value === 'on')
      assert.equal(await isSessionNoticeOn({ env, plugin: '@hypaware/claude' }), false, 'the key is per plugin')
    }
    await fs.writeFile(file, 'not json')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), false)
  } finally { await fs.rm(root, { recursive: true, force: true }) }

  assert.deepEqual(validateSessionNotice(undefined), [])
  for (const validate of [validateClaudeConfig, validateCodexConfig, validateOpenCodeConfig, validatePiConfig]) {
    assert.equal(validate({ session_notice: 'on' }).ok, true)
    assert.equal(validate({ session_notice: 'off' }).ok, true)
    assert.equal(validate({ session_notice: false }).ok, false)
  }
})

// @ref LLP 0649#layers [tests]: absent is off; an "on" in either layer enables; neither layer's "off" silences the other's "on"
test('an "on" in either layer turns the notice on, and the other layer\'s "off" does not undo it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-notice-'))
  try {
    const env = { HYP_HOME: root }
    const { stateDir } = readObservabilityEnv(env)
    const local = path.join(root, 'hypaware-config.json')
    const writeLocal = (/** @type {unknown} */ value) => fs.writeFile(local, JSON.stringify({ version: 2, plugins: [{ name: PLUGIN, config: value === undefined ? {} : { session_notice: value } }] }))
    // Stand up a central layer the way a joined host has one.
    const seed = configControlSeedPath(stateDir)
    await fs.mkdir(path.dirname(seed), { recursive: true })
    const writeCentral = (/** @type {unknown} */ value) => fs.writeFile(seed, JSON.stringify({ version: 2, plugins: [{ name: PLUGIN, config: value === undefined ? {} : { session_notice: value } }] }))
    await writeCentral('off')
    const centralPath = resolveCentralLayerPath({ stateRoot: stateDir })
    assert.ok(centralPath, 'the fixture is a readable central layer')

    await writeLocal(undefined)
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), false)
    await writeLocal('on')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true, 'central off is ignored')
    await writeLocal('off')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), false, 'local off counts for an org-managed plugin')
    await writeCentral('on')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true, 'central on outranks local off')
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('client notice changes only configured collectors and leaves the Codex classification hook untouched', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-notice-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'local.json')
  const env = { HYP_HOME: root, HYP_CONFIG: file, CODEX_HOME: root, HYPAWARE_BIN: path.join(root, 'hyp') }
  const hooks = path.join(root, 'hooks.json')
  const installed = JSON.stringify({ hooks: { SessionStart: [{ hooks: [
    { type: 'command', command: 'my-hook' },
    { type: 'command', command: '/opt/hyp codex-hook classify-cwd' },
  ] }] } })
  await fs.writeFile(hooks, installed)
  const config = { version: 2, plugins: [
    { name: PLUGIN, config: { listen_port: 4322 } },
    { name: '@hypaware/codex' },
    { name: '@hypaware/claude', recording: false },
    { name: '@hypaware/otel' },
  ] }
  await fs.writeFile(file, JSON.stringify(config))
  let output = ''
  const stream = { write(/** @type {string} */ chunk) { output += chunk } }
  const run = (/** @type {string[]} */ ...args) => runClientNotice(args, /** @type {any} */ ({ env, stdout: stream, stderr: stream }))
  assert.equal(await run('yes'), 2)
  assert.equal(await run('on', 'otel'), 2)
  assert.equal(await run('on', 'opencode'), 1)
  assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(config))
  assert.equal(await run('on'), 0, output)
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { version: 2, plugins: [
    { name: PLUGIN, config: { listen_port: 4322, session_notice: 'on' } },
    { name: '@hypaware/codex', config: { session_notice: 'on' } },
    { name: '@hypaware/claude', recording: false, config: { session_notice: 'on' } },
    { name: '@hypaware/otel' },
  ] })
  const before = await fs.stat(file)
  assert.equal(await run('on'), 0)
  assert.equal((await fs.stat(file)).ino, before.ino)
  assert.equal(await fs.readFile(hooks, 'utf8'), installed)
  assert.equal(await run('off', 'codex'), 0)
  assert.equal(await fs.readFile(hooks, 'utf8'), installed)
  assert.equal(await isSessionNoticeShown({ env, plugin: PLUGIN }), true)
  assert.equal(await isSessionNoticeShown({ env, plugin: '@hypaware/codex' }), false)
  const seed = configControlSeedPath(readObservabilityEnv(env).stateDir)
  await fs.mkdir(path.dirname(seed), { recursive: true })
  await fs.writeFile(seed, JSON.stringify({ version: 2, plugins: [{ name: PLUGIN, config: { session_notice: 'on' } }] }))
  assert.equal(await run('off'), 0)
  assert.match(output, /organization still requires notices for pi/)
  assert.equal(await isSessionNoticeShown({ env, plugin: PLUGIN }), true)
})

for (const run of [runClaudeClassifyHook, runCodexClassifyHook]) test(`${run.name} still delivers the classification prompt with notices off`, async () => {
  /** @type {string[]} */
  const out = []
  await run(['classify-cwd'], /** @type {any} */ ({
    stdout: { write: (/** @type {string} */ chunk) => out.push(chunk) }, env: {},
    stdin: Readable.from([JSON.stringify({ session_id: 's', cwd: '/w', source: 'startup', hook_event_name: 'SessionStart' })]),
  }), {
    evaluate: async ({ cwd }) => /** @type {any} */ ({ prompt: true, promptText: 'classify', reason: 'unclassified', cwd, enrolled: true, governed: false, askMode: 'ask', usageClass: 'ignore', unanswered: true }),
    isSessionIgnored: () => false, isNoticeOn: async () => false,
  })
  const payload = JSON.parse(out.join(''))
  assert.equal(payload.systemMessage, undefined)
  assert.equal(payload.hookSpecificOutput.additionalContext, 'classify')
})

// @ref LLP 0648#verdict [tests]: a client whose recording switch is off gets no notice, never a "recording" line
test('no notice is shown while the client\'s own recording switch is off, in either layer', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-notice-'))
  try {
    const env = { HYP_HOME: root }
    const { stateDir } = readObservabilityEnv(env)
    const local = path.join(root, 'hypaware-config.json')
    const seed = configControlSeedPath(stateDir)
    const entry = (/** @type {Record<string, unknown>} */ extra) => JSON.stringify({ version: 2, plugins: [{ name: PLUGIN, config: { session_notice: 'on' }, ...extra }, { name: '@hypaware/claude', config: { session_notice: 'on' } }] })
    await fs.writeFile(local, entry({ recording: false }))
    assert.equal(await isSessionNoticeShown({ env, plugin: PLUGIN }), false, 'a local recording:false (hyp client detach) shows nothing')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true, 'the notice preference is unchanged')
    assert.equal(await isSessionNoticeShown({ env, plugin: '@hypaware/claude' }), true, 'the switch is per plugin')
    await fs.mkdir(path.dirname(seed), { recursive: true })
    await fs.writeFile(seed, entry({}))
    assert.equal(await isSessionNoticeShown({ env, plugin: PLUGIN }), true, 'a central entry outranks the local recording:false, as at merge')
    await fs.writeFile(local, entry({}))
    await fs.writeFile(seed, entry({ recording: false }))
    assert.equal(await isSessionNoticeShown({ env, plugin: PLUGIN }), false, 'a central recording:false shows nothing')

    // The listener answers "nothing to show", so the in-app code stays quiet.
    const server = http.createServer((req, res) => { void answerRecordingNotice(req, res, { plugin: PLUGIN, ignoredSessions: new Set(), env }) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
    try {
      const port = /** @type {any} */ (server.address()).port
      const response = await fetch(`http://127.0.0.1:${port}/notice`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: { id: 's1', cwd: root } }) })
      assert.deepEqual(await response.json(), { recording: null })
    } finally { server.close() }
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

// @ref LLP 0648#verdict [tests]: a hook that cannot read the opt-out store shows nothing rather than "recording"
test('an opt-out store the hook cannot stat reads as unknown, and the hook shows no notice', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs a POSIX permission the user cannot bypass')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-notice-'))
  try {
    assert.equal(isSessionIgnoredOnDisk(root, 's1'), false, 'no store yet: not opted out')
    const { sessionIgnoresDir } = await import('../../src/core/runtime/paths.js')
    const dir = sessionIgnoresDir(root)
    await fs.mkdir(dir, { recursive: true })
    await fs.chmod(dir, 0)
    assert.equal(isSessionIgnoredOnDisk(root, 's1'), undefined, 'an unreadable store cannot be told')
    await fs.chmod(dir, 0o700)
    for (const run of [runClaudeClassifyHook, runCodexClassifyHook]) {
      /** @type {string[]} */
      const chunks = []
      const stdout = /** @type {any} */ ({ write: (/** @type {string} */ chunk) => { chunks.push(chunk); return true } })
      const stdin = /** @type {any} */ (Readable.from([JSON.stringify({ session_id: 's1', cwd: root, source: 'startup', hook_event_name: 'SessionStart' })]))
      await run(['classify-cwd'], /** @type {any} */ ({ stdout, stderr: stdout, stdin, env: {}, cwd: root }), {
        evaluate: async ({ cwd }) => /** @type {any} */ ({ prompt: false, reason: 'classified', cwd, enrolled: true, governed: true, askMode: 'sync', usageClass: 'full' }),
        isSessionIgnored: () => undefined,
        isNoticeOn: async () => true,
      })
      assert.equal(chunks.join(''), '', `no systemMessage when the opt-out cannot be told (${run.name})`)
    }
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
