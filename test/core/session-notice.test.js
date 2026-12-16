// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { isSessionNoticeOn, validateSessionNotice } from '../../src/core/config/session_notice.js'
import { resolveCentralLayerPath } from '../../src/core/config/apply.js'
import { readObservabilityEnv } from '../../src/core/observability/env.js'
import { configControlSeedPath } from '../../src/core/runtime/paths.js'
import { validateClaudeConfig } from '../../hypaware-core/plugins-workspace/claude/src/config.js'
import { validateCodexConfig } from '../../hypaware-core/plugins-workspace/codex/src/config.js'
import { validateOpenCodeConfig } from '../../hypaware-core/plugins-workspace/opencode/src/config.js'
import { validatePiConfig } from '../../hypaware-core/plugins-workspace/pi/src/config.js'
import { runClaudeClassifyHook } from '../../hypaware-core/plugins-workspace/claude/src/classify_hook.js'
import { Readable } from 'node:stream'

const PLUGIN = '@hypaware/pi'

// @ref LLP 0649#key [tests]: absent is on; only "on" and "off" validate, in all four collector sections
test('session_notice defaults on and validates in every collector section', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-notice-'))
  try {
    const env = { HYP_HOME: root }
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true)
    await fs.writeFile(path.join(root, 'hypaware-config.json'), JSON.stringify({ version: 2, plugins: [{ name: PLUGIN, config: { session_notice: 'off' } }] }))
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), false)
    assert.equal(await isSessionNoticeOn({ env, plugin: '@hypaware/claude' }), true, 'the key is per plugin')
    await fs.writeFile(path.join(root, 'hypaware-config.json'), 'not json')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true, 'a broken config shows the notice')
  } finally { await fs.rm(root, { recursive: true, force: true }) }

  assert.deepEqual(validateSessionNotice(undefined), [])
  for (const validate of [validateClaudeConfig, validateCodexConfig, validateOpenCodeConfig, validatePiConfig]) {
    assert.equal(validate({ session_notice: 'on' }).ok, true)
    assert.equal(validate({ session_notice: 'off' }).ok, true)
    assert.equal(validate({ session_notice: false }).ok, false)
  }
})

// @ref LLP 0649#layers [tests]: local off silences even an org-managed plugin; central on requires; central off is ignored
test('only the local layer can turn the notice off, and the org layer can require it', async () => {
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
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true, 'central off is ignored')
    await writeLocal('off')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), false, 'local off counts for an org-managed plugin')
    await writeCentral('on')
    assert.equal(await isSessionNoticeOn({ env, plugin: PLUGIN }), true, 'central on outranks local off')
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('a collector hook with the notice off still delivers the classification prompt', async () => {
  /** @type {string[]} */
  const out = []
  await runClaudeClassifyHook(['classify-cwd'], /** @type {any} */ ({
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
