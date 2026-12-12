// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'

import { temporaryDirectory } from '../../../helpers/temp_dir.js'
import { runWizardPick } from '../../../../src/core/cli/wizard/pick.js'
import { derivePickedClients } from '../../../../src/core/cli/walkthrough.js'
import { discoverBundledPlugins } from '../../../../src/core/runtime/bundled.js'
import { buildPluginCatalog } from '../../../../src/core/plugin_catalog.js'

/**
 * @import { PickerSource } from '../../../../src/core/cli/types.js'
 * @import { PluginCatalog } from '../../../../src/core/types.js'
 */

// The wizard pick phase (LLP 0135 #pick). Rows come from the manifest-sourced
// picker descriptors (LLP 0130); central-layer-locked rows render disabled and
// are filtered out of the returned picks before composition (LLP 0129
// #join-before-picker). Non-interactive callers set `opts.picks` and skip
// prompting, matching today's `interactive = !opts.picks` split.
// @ref LLP 0129#join-before-picker [tests]: `locked` is the org config the join
// already waited for, which is what makes a locked row truthful and not a guess
// @ref LLP 0031#status-provenance [tests]: a locked row's "managed by your
// fleet" label is status's central/local provenance split in picker form

/** @returns {Promise<PluginCatalog>} */
async function realCatalog() {
  const bundled = await discoverBundledPlugins()
  return buildPluginCatalog([...bundled.loaded, ...bundled.excluded])
}

function makeBuf() {
  let value = ''
  return {
    /** @param {string} chunk */
    write(chunk) { value += String(chunk); return true },
    text() { return value },
  }
}

/**
 * Record the question the prompt was asked and answer it with a fixed set of
 * ids. Captures the option list so tests can assert on checked/disabled/label.
 * @param {string[]} answer
 */
function capturingPrompt(answer) {
  /** @type {{ question: any }} */
  const state = { question: null }
  /** @type {any} */
  const prompt = async (/** @type {any} */ question) => {
    state.question = question
    return answer
  }
  return { prompt, state }
}

/**
 * @param {string} tmp
 * @returns {NodeJS.ProcessEnv}
 */
function hermeticEnv(tmp) {
  return {
    HOME: tmp,
    HYP_HOME: path.join(tmp, '.hyp'),
    // Force the legacy path off; the injected prompt replaces the TUI anyway.
    HYP_NO_TUI: '1',
  }
}

async function mkTmp() {
  return temporaryDirectory('hypaware-wizard-pick-')
}

test('unattended reconfiguration preserves custom settings and replaces the recording selection', async () => {
  const tmp = await mkTmp()
  const env = hermeticEnv(tmp)
  const catalog = await realCatalog()
  const opts = { stdout: makeBuf(), stderr: makeBuf(), env, catalog }
  const initial = await runWizardPick(/** @type {any} */ ({ ...opts,
    picks: { sources: ['otel', 'codex'], exportChoice: 'local-parquet', retentionDays: 17 },
  }))
  const original = JSON.parse(await fs.readFile(initial.configPath, 'utf8'))
  original.auto_update = false
  original.query.remotes = { prod: { url: 'https://example.com' } }
  original.plugins.find(p => p.name === '@hypaware/otel').config = { listen_port: 24318 }
  original.sinks.local.schedule = '0 3 * * *'
  await fs.writeFile(initial.configPath, JSON.stringify(original))
  const picks = { sources: ['otel'], exportChoice: 'keep-local', retentionDays: 90 }
  const refused = await runWizardPick(/** @type {any} */ ({ ...opts, picks }))
  assert.notEqual(refused.exitCode, 0)
  assert.deepEqual(JSON.parse(await fs.readFile(initial.configPath, 'utf8')), original)
  const result = await runWizardPick(/** @type {any} */ ({ ...opts, picks, force: true }))
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.sourcesPicked, ['otel'])
  assert.equal(result.retentionDays, 17)
  assert.equal(result.exportPicked, 'local-parquet')
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.auto_update, false)
  assert.deepEqual(written.query.remotes, original.query.remotes)
  assert.deepEqual(written.sinks.local, original.sinks.local)
  assert.equal(written.plugins.find(p => p.name === '@hypaware/otel').config.listen_port, 24318)
  assert.ok(!written.plugins.some(p => p.name === '@hypaware/codex'))
  const override = await runWizardPick(/** @type {any} */ ({ ...opts, force: true, exportOrigin: 'user',
    picks: { ...picks, retentionDays: 31, retentionExplicit: true },
  }))
  assert.equal(override.retentionDays, 31)
  assert.equal(override.exportPicked, 'keep-local')
})

test('unattended first setup preserves a remote-only config and composes the default export', async () => {
  const tmp = await mkTmp()
  const remotes = { prod: { url: 'https://example.com' } }
  await seedLocalConfig(tmp, { version: 2, query: { remotes } })
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog: await realCatalog(), force: true,
    picks: { sources: ['otel'], exportChoice: 'local-parquet', retentionDays: 90 },
  }))
  assert.equal(result.exitCode, 0)
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.deepEqual(written.query.remotes, remotes)
  assert.ok(written.sinks.local)
})

test('unattended source-based Ollama add/repeat preserves unrelated config, custom upstream and recording false', async () => {
  const tmp = await mkTmp()
  const env = hermeticEnv(tmp)
  const catalog = await realCatalog()
  const initial = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env, catalog,
    picks: { sources: ['otel'], exportChoice: 'keep-local', retentionDays: 17 },
  }))
  const original = JSON.parse(await fs.readFile(initial.configPath, 'utf8'))
  original.plugins.push({ name: '@hypaware/ollama', recording: false }, { name: '@hypaware/ai-gateway', config: {
    listen: '127.0.0.1:21522', upstreams: [{ name: 'ollama', base_url: 'http://localhost:21500/service/', path_prefix: '/api/chat', priority: 7 }, { name: 'operator', base_url: 'http://localhost:21501', path_prefix: '/operator' }],
  } })
  original.auto_update = false
  await fs.writeFile(initial.configPath, JSON.stringify(original))
  for (let i = 0; i < 2; i++) {
    const result = await runWizardPick(/** @type {any} */ ({
      stdout: makeBuf(), stderr: makeBuf(), env, catalog, force: true,
      detect() { throw new Error('unattended detection') }, prompt() { throw new Error('unattended prompt') },
      picks: { sources: ['ollama'], exportChoice: 'local-parquet', retentionDays: 90 },
    }))
    assert.equal(result.exitCode, 0)
    assert.deepEqual(new Set(result.sourcesPicked), new Set(['otel', 'ollama']))
    assert.equal(result.retentionDays, 17)
    assert.equal(result.exportPicked, 'keep-local')
    const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
    assert.equal(written.auto_update, false)
    assert.equal(written.plugins.find(p => p.name === '@hypaware/ollama').recording, false)
    const gateway = written.plugins.find(p => p.name === '@hypaware/ai-gateway')
    assert.equal(gateway.config.listen, '127.0.0.1:21522')
    assert.deepEqual(gateway.config.upstreams, original.plugins.find(p => p.name === '@hypaware/ai-gateway').config.upstreams)
  }
})

/**
 * The real catalog with Desktop temporarily shaped as a generic needs-setup
 * row for the kernel-level rendering tests below.
 *
 * `needs_setup` is a kernel contract any picker row may declare (LLP 0130),
 * but since LLP 0358 no bundled row is `needs_setup`, so
 * the tests for how such a row renders have nothing real to drive. Un-hiding
 * the actual Desktop descriptor keeps the rest of the shape manifest-backed.
 *
 * @returns {Promise<PluginCatalog>}
 */
async function catalogWithVisibleNeedsSetup() {
  const catalog = await realCatalog()
  const desktop = catalog.pickerDescriptors.get('claude-desktop')
  assert.ok(desktop, 'the bundled catalog still carries the Desktop descriptor')
  catalog.pickerDescriptors.set('claude-desktop', {
    ...desktop,
    hidden: false,
    needsSetup: true,
    configureCommand: 'client claude-desktop install',
  })
  return catalog
}

// --- non-interactive (pre-baked picks) ---

test('runWizardPick: pre-baked picks skip prompting and compose the same config', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const stdout = makeBuf()
  const stderr = makeBuf()
  const { prompt, state } = capturingPrompt([])

  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr, env: hermeticEnv(tmp), catalog, prompt,
    picks: { sources: /** @type {PickerSource[]} */ (['claude']), exportChoice: 'local-parquet', retentionDays: 30 },
  }))

  // The prompt was never consulted on the non-interactive path.
  assert.equal(state.question, null)
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.sourcesPicked, ['claude'])
  assert.deepEqual(result.clientsPicked, ['claude'])
  assert.equal(result.retentionDays, 30)
  // Config landed on disk with the claude adapter + gateway.
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/claude'))
  assert.ok(written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway'))
})

test('runWizardPick: non-interactive path does not run detection', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  let detectCalled = false
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    detect: async () => { detectCalled = true; return new Set(['codex']) },
    picks: { sources: /** @type {PickerSource[]} */ ([]), exportChoice: 'local-parquet', retentionDays: 30 },
  }))
  assert.equal(detectCalled, false)
  assert.deepEqual(result.sourcesPicked, [])
})

// --- interactive prompting + detection ---

test('runWizardPick: interactive prompt options pre-check detected sources', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt(['codex'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['codex']),
  }))
  // The codex row came pre-checked from detection.
  const codexRow = state.question.options.find((/** @type {any} */ o) => o.value === 'codex')
  assert.equal(codexRow.checked, true)
  assert.equal(codexRow.disabled, undefined)
  assert.deepEqual(result.sourcesPicked, ['codex'])
  assert.equal(result.retentionDays, 90)
})

// A needs_setup row is a deliberate opt-in: its configure phase acts on the
// strength of the tick, so a probe's guess must never arrive pre-checked on
// the user's behalf. Driven by the synthetic descriptor above, no bundled row
// declares needs_setup since LLP 0358.
// @ref LLP 0011#autodetect-vs-default [tests]: detection labels a needs_setup row but never checks it
test('runWizardPick: a detected needs_setup row arrives unchecked, labeled detected', async () => {
  const tmp = await mkTmp()
  const catalog = await catalogWithVisibleNeedsSetup()
  const { prompt, state } = capturingPrompt(['codex'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    platform: 'darwin',
    detect: async () => new Set(['codex', 'claude-desktop']),
  }))
  const desktopRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude-desktop')
  assert.equal(desktopRow.checked, undefined, 'a needs_setup row is never pre-checked by detection')
  assert.match(desktopRow.label, /detected/, 'the detection suggestion stays visible on the label')
  assert.deepEqual(result.sourcesPicked, ['codex'])
})

test('runWizardPick: the defaults omit a detected needs_setup row, and autoAccept does not pick it', async () => {
  const tmp = await mkTmp()
  const catalog = await catalogWithVisibleNeedsSetup()
  const stdout = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    autoAccept: true,
    prompt: async () => { throw new Error('the express path must not prompt') },
    detect: async () => new Set(['codex', 'claude-desktop']),
    // Pin the platform: the Desktop row is offered only on darwin, so on Linux
    // the gate alone keeps it out of the narration and the assertion below
    // would hold with nothing to do with `needs_setup`.
    platform: 'darwin',
  }))
  assert.doesNotMatch(stdout.text(), /Claude Desktop/, 'the narration must not promise a row the user never ticked')
  assert.deepEqual(result.sourcesPicked, ['codex', 'codex-cloud'])
})

// A reconfigure reports which picks it carried from the config on disk, so
// the configure phase can skip a carried needs_setup row's setup question
// instead of re-asking an answer already given.
//
// Since LLP 0358 the Desktop row is visible, so the seed it carries is an
// ordinary checked row rather than LLP 0202's no-visible-row shape.
test('runWizardPick: a reconfigure reports carried picks in previouslyConfigured', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [] } },
      { name: '@hypaware/claude' },
      { name: '@hypaware/claude-desktop' },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    prompt: capturingPrompt(['claude-desktop']).prompt,
    detect: async () => new Set(),
    platform: 'darwin',
  }))
  assert.ok(result.sourcesPicked.includes('claude-desktop'))
  assert.ok(result.previouslyConfigured.includes('claude-desktop'), 'the carried pick is reported')
})

test('runWizardPick: a fresh pick reports nothing as previously configured', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    autoAccept: true,
    prompt: async () => { throw new Error('the express path must not prompt') },
    detect: async () => new Set(['codex']),
  }))
  assert.deepEqual(result.previouslyConfigured, [])
})

// A needs_setup row can still reach the default rows off a recorded answer
// (a config already composing it, or this run's own confirmed selection on a
// re-entry). The express path keeps it and names it on the Recording line
// like any other row; its configure phase says what it needs when it runs.
test('runWizardPick: a seeded needs_setup row is taken on the express path and named plainly', async () => {
  const tmp = await mkTmp()
  const catalog = await catalogWithVisibleNeedsSetup()
  const stdout = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    autoAccept: true,
    prompt: async () => { throw new Error('the express path must not prompt') },
    detect: async () => new Set(),
    platform: 'darwin',
    initialSelection: ['codex', 'claude-desktop'],
  }))
  assert.equal(stdout.text(), '✓ Recording Claude Desktop and Codex\n✓ Saved settings\n')
  assert.deepEqual(result.sourcesPicked.sort(), ['claude-desktop', 'codex'])
})

// --- the lane opens with its menu (LLP 0190 #pick-gate, LLP 0201 #decline) ---
// @ref LLP 0190#pick-gate [tests]: the lane asks one question, the menu; the
// defaults are taken only through the express gate's autoAccept, which
// narrates instead of prompting

// The express path (LLP 0201): the default rows are taken without a
// keypress, but the statement is still printed - the never-silent floor
// binds the statement, not the prompt.
// @ref LLP 0201#narrate [tests]:

test('runWizardPick: autoAccept takes the default rows and prints what it accepted', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const stdout = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    autoAccept: true,
    prompt: async () => { throw new Error('the express path must not prompt') },
    detect: async () => new Set(['codex']),
    locked: ['claude'],
  }))
  // One line, plain names: the locked row is named on the fast path too,
  // and whether it is the team's is said on the sync line, not here. The
  // save confirmation follows it.
  assert.equal(stdout.text(), '✓ Recording Claude Code, Codex, and Codex Cloud (beta)\n✓ Saved settings\n')
  assert.deepEqual(result.sourcesPicked, ['codex', 'codex-cloud'])
  assert.deepEqual(result.clientsPicked, ['claude', 'codex'])
})

test('runWizardPick: autoAccept with no default to take still opens the menu', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    autoAccept: true,
    detect: async () => new Set(),
  }))
  // Defaults where there are defaults: with nothing detected and nothing
  // locked, "accept the defaults" would mean "record nothing".
  assert.deepEqual(result.sourcesPicked, ['otel'])
})

// The menu's back arm (LLP 0191 #lane-loops): the menu is the lane's only
// screen, so its back must propagate to the caller when the orchestrator
// offered back (`opts.allowBack`). A regression that re-presents the menu
// instead spins forever with no user-visible progress.
test('runWizardPick: menu back with allowBack propagates to the caller, never loops', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { PromptBackRequestedError } = await import('../../../../src/core/cli/tui/runtime.js')
  let asks = 0
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    allowBack: true,
    prompt: async () => { asks += 1; throw new PromptBackRequestedError() },
    detect: async () => new Set(),
  }))
  assert.equal(result.back, true)
  assert.equal(asks, 1, 'one presentation, then propagate')
})

// --- retention defaults (LLP 0137): never asked, pathway-supplied ---
// @ref LLP 0137#pathway-defaults [tests]: the pick phase never prompts for a
// window; `retentionDefault` is the pathway's number, 90 the fall-through

test('runWizardPick: interactive runs take the 90-day default without a retention prompt', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  assert.equal(result.retentionDays, 90)
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.query.cache.retention.default_days, 90)
})

test('runWizardPick: retentionDefault (the local pathway) lands in the composed config', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
    retentionDefault: 120,
  }))
  assert.equal(result.retentionDays, 120)
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.query.cache.retention.default_days, 120)
})

test('runWizardPick: pre-baked picks override retentionDefault', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    retentionDefault: 120,
    picks: { sources: /** @type {PickerSource[]} */ (['otel']), exportChoice: 'local-parquet', retentionDays: 7 },
  }))
  assert.equal(result.retentionDays, 7)
})

test('runWizardPick: options come from catalog.pickerDescriptors, not a hardcoded table', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt([])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    // On macOS no bundled row is platform-gated out, so the menu is
    // exactly the non-hidden catalog and the comparison below stays honest.
    platform: 'darwin',
    detect: async () => new Set(),
  }))
  const ids = state.question.options.map((/** @type {any} */ o) => o.value).sort()
  const visible = [...catalog.pickerDescriptors.values()]
    .filter((d) => d.hidden !== true)
    .map((d) => d.id)
    .sort()
  assert.deepEqual(ids, visible)
  // The filter is display-only, so the catalog still carries the hidden
  // rows the withhold arming set is folded from (LLP 0202 #hidden-rows).
  assert.ok(catalog.pickerDescriptors.has('raw-anthropic'))
  assert.ok(!ids.includes('raw-anthropic'))
  assert.ok(!ids.includes('raw-openai'))
})

// --- locked (central-layer) rows ---

test('runWizardPick: a locked row renders checked, disabled, and fleet-labeled', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt(['claude'])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
    locked: ['claude'],
  }))
  const claudeRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude')
  assert.equal(claudeRow.checked, true)
  assert.equal(claudeRow.disabled, true)
  assert.match(claudeRow.label, /managed by your team/)
})

test('runWizardPick: a locked source is filtered out of the returned picks and composition', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // The prompt "returns" claude (locked) and codex (a fresh local pick); the
  // locked claude must not survive into sourcesPicked or the written config.
  const { prompt } = capturingPrompt(['claude', 'codex'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
    locked: ['claude'],
  }))
  assert.deepEqual(result.sourcesPicked, ['codex'])
  // The locked claude is dropped from local-layer composition, but it is still
  // a picked client for the finale's per-machine local work (attach, skills,
  // agents), so clientsPicked names both (issue #380).
  assert.deepEqual(result.clientsPicked, ['claude', 'codex'])
  assert.deepEqual(result.lockedSources, ['claude'])
  assert.deepEqual(result.descriptors.map((d) => d.id), ['codex'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  // The locked claude adapter is NOT re-composed into the local layer.
  assert.ok(!written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/claude'))
  assert.ok(written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/codex'))
})

test('runWizardPick: an unknown locked id is ignored, not surfaced as a row', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt([])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
    locked: ['does-not-exist'],
  }))
  assert.deepEqual(result.lockedSources, [])
  assert.ok(!state.question.options.some((/** @type {any} */ o) => o.value === 'does-not-exist'))
})

test('runWizardPick: a fully fleet-managed machine still reports its locked clients as picked so the finale installs skills/agents', async () => {
  // A fleet-managed machine where the org locks BOTH clients. The picker rows
  // render checked+disabled and are dropped from the local-layer composition
  // (they already live in the central layer), so sourcesPicked is empty and no
  // adapter is re-composed. But clientsPicked drives the finale's per-machine
  // local work (attach, skills install, agents install), which is NOT in the
  // central layer, so it must still name both locked clients. Deriving it from
  // the composition-filtered sources made it empty here, silently no-op'ing the
  // finale on every fleet-managed machine (issue #380).
  // @ref LLP 0135#finale [tests]: skills/agents install iterates clientsPicked, which must include org-locked clients
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt } = capturingPrompt(['claude', 'codex'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    retentionPrompt: async (/** @type {string} */ _p, /** @type {number} */ d) => d,
    detect: async () => new Set(),
    locked: ['claude', 'codex'],
  }))
  // Nothing composed into the local layer: both clients are centrally managed.
  assert.deepEqual(result.sourcesPicked, [])
  assert.deepEqual(result.lockedSources, ['claude', 'codex'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(!written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/claude'))
  assert.ok(!written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/codex'))
  // ...but the finale must still see both clients to install their local
  // skills/agents and attach settings.
  assert.deepEqual(result.clientsPicked, ['claude', 'codex'])
})

// --- managed machines: no local-only annotation (LLP 0188) ---
// The pre-0188 '· stays on this machine' suffix is retired: an addition on
// a managed machine now syncs by default, and the sync-scope step after the
// picker is where local-only is offered.
// @ref LLP 0188#never-silent [tests]: both machine kinds are pinned because the
// suffix's absence on a solo machine is what proves it was retired outright,
// not just re-scoped to unmanaged rows

test('runWizardPick: a managed machine no longer labels non-locked rows "stays on this machine"', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt([])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['codex']),
    locked: ['claude'],
    managed: true,
  }))
  const rows = state.question.options
  // The locked row keeps the fleet label.
  const claudeRow = rows.find((/** @type {any} */ o) => o.value === 'claude')
  assert.match(claudeRow.label, /managed by your team/)
  // No row carries the retired suffix; a detected row keeps its own label.
  const codexRow = rows.find((/** @type {any} */ o) => o.value === 'codex')
  assert.match(codexRow.label, /detected/)
  for (const row of rows) {
    assert.doesNotMatch(row.label, /stays on this machine/)
  }
})

test('runWizardPick: an unmanaged (solo) machine never shows a local-only suffix either', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt([])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude']),
  }))
  for (const row of state.question.options) {
    assert.doesNotMatch(row.label, /stays on this machine/)
  }
})

// --- overwrite guard ---

test('runWizardPick: refuses to clobber an existing config without --force (exit 1, not cancelled)', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const env = hermeticEnv(tmp)
  const picks = { sources: /** @type {PickerSource[]} */ (['claude']), exportChoice: 'local-parquet', retentionDays: 30 }

  // First write establishes a config at the resolved path.
  const first = await runWizardPick(/** @type {any} */ ({ stdout: makeBuf(), stderr: makeBuf(), env, catalog, picks }))
  assert.equal(first.exitCode, 0)
  const before = await fs.readFile(first.configPath, 'utf8')

  // Second run without --force must refuse rather than clobber it.
  const stderr = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr, env, catalog,
    picks: { sources: /** @type {PickerSource[]} */ (['otel']), exportChoice: 'local-parquet', retentionDays: 30 },
  }))
  assert.equal(result.exitCode, 1)
  assert.notEqual(result.cancelled, true)
  assert.match(stderr.text(), /hyp setup:/)
  // The existing config is untouched.
  assert.equal(await fs.readFile(first.configPath, 'utf8'), before)
})

test('runWizardPick: --force overwrites an existing config after backing it up', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const env = hermeticEnv(tmp)
  const configPath = path.join(tmp, '.hyp', 'config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, '{"version":2,"plugins":[]}\n', 'utf8')

  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env, catalog, force: true,
    picks: { sources: /** @type {PickerSource[]} */ (['otel']), exportChoice: 'local-parquet', retentionDays: 30 },
  }))
  assert.equal(result.exitCode, 0)
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/otel'))
})

// --- deferred write (LLP 0190 #commit-point) ---
// @ref LLP 0190#commit-point [tests]: a deferred pick leaves the config on disk
// byte-identical and never asks the overwrite guard, so a cancel at the sync
// lane cannot strand a machine whose config was already replaced

test('runWizardPick: deferWrite composes but never writes, guards, or prompts to overwrite', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const env = hermeticEnv(tmp)
  const configPath = path.join(tmp, '.hyp', 'config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, '{"version":2,"plugins":[]}\n', 'utf8')

  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env, catalog, prompt,
    detect: async () => new Set(),
    deferWrite: true,
  }))

  assert.equal(result.exitCode, 0)
  assert.equal(result.configPending, true)
  assert.equal(await fs.readFile(configPath, 'utf8'), '{"version":2,"plugins":[]}\n', 'the existing config is untouched')
  assert.ok(result.config.plugins?.some((/** @type {any} */ p) => p.name === '@hypaware/otel'), 'the composed config is returned in memory')
})

test('commitWizardPickedConfig: writes the config, backing up an existing one first', async () => {
  const { commitWizardPickedConfig } = await import('../../../../src/core/cli/wizard/pick.js')
  const tmp = await mkTmp()
  const configPath = path.join(tmp, '.hyp', 'config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, '{"version":2,"plugins":[]}\n', 'utf8')
  const stdout = makeBuf()

  const committed = await commitWizardPickedConfig({
    stdout, stderr: makeBuf(),
    interactive: true,
    configPath,
    config: /** @type {any} */ ({ version: 2, plugins: [{ name: '@hypaware/otel' }] }),
  })

  assert.equal(committed.ok, true)
  assert.equal(stdout.text(), '✓ Saved settings (previous config backed up)\n')
  const written = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.ok(written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/otel'))
  const backupsDir = path.join(path.dirname(configPath), 'hypaware', 'state', 'config-backups')
  const backups = (await fs.readdir(backupsDir)).filter((f) => f.startsWith('config.json.bak-'))
  assert.equal(backups.length, 1, 'the existing config is backed up before the write')
  assert.equal(await fs.readFile(path.join(backupsDir, backups[0]), 'utf8'), '{"version":2,"plugins":[]}\n')
})

test('commitWizardPickedConfig: an unattended run without --force refuses without touching the config', async () => {
  const { commitWizardPickedConfig } = await import('../../../../src/core/cli/wizard/pick.js')
  const tmp = await mkTmp()
  const configPath = path.join(tmp, '.hyp', 'config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, '{"version":2,"plugins":[]}\n', 'utf8')
  const stderr = makeBuf()

  const committed = await commitWizardPickedConfig({
    stdout: makeBuf(), stderr,
    interactive: false,
    configPath,
    config: /** @type {any} */ ({ version: 2, plugins: [] }),
  })

  assert.equal(committed.ok, false)
  assert.match(stderr.text(), /hyp setup: /)
  assert.equal(await fs.readFile(configPath, 'utf8'), '{"version":2,"plugins":[]}\n')
})

test('commitWizardPickedConfig: a dry run creates no config', async () => {
  const { commitWizardPickedConfig } = await import('../../../../src/core/cli/wizard/pick.js')
  const tmp = await mkTmp()
  const configPath = path.join(tmp, '.hyp', 'config.json')
  const stdout = makeBuf()

  const committed = await commitWizardPickedConfig({
    stdout, stderr: makeBuf(),
    interactive: false,
    dryRun: true,
    configPath,
    config: /** @type {any} */ ({ version: 2, plugins: [{ name: '@hypaware/otel' }] }),
  })

  assert.equal(committed.ok, true)
  assert.equal(stdout.text(), '(dry-run) Would save settings\n')
  await assert.rejects(fs.access(path.dirname(configPath)), 'not even the config directory is created')
})

test('commitWizardPickedConfig: a dry run over an existing config writes neither the config nor a backup', async () => {
  const { commitWizardPickedConfig } = await import('../../../../src/core/cli/wizard/pick.js')
  const tmp = await mkTmp()
  const configPath = path.join(tmp, '.hyp', 'config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, '{"version":2,"plugins":[]}\n', 'utf8')
  const stdout = makeBuf()

  const committed = await commitWizardPickedConfig({
    stdout, stderr: makeBuf(),
    interactive: false,
    force: true,
    dryRun: true,
    configPath,
    config: /** @type {any} */ ({ version: 2, plugins: [{ name: '@hypaware/otel' }] }),
  })

  assert.equal(committed.ok, true)
  assert.equal(stdout.text(), '(dry-run) Would save settings (previous config would be backed up)\n')
  assert.equal(await fs.readFile(configPath, 'utf8'), '{"version":2,"plugins":[]}\n')
  assert.deepEqual(await fs.readdir(path.dirname(configPath)), ['config.json'])
})

test('commitWizardPickedConfig: a dry run without --force refuses where the real run would', async () => {
  const { commitWizardPickedConfig } = await import('../../../../src/core/cli/wizard/pick.js')
  const tmp = await mkTmp()
  const configPath = path.join(tmp, '.hyp', 'config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, '{"version":2,"plugins":[]}\n', 'utf8')
  const stderr = makeBuf()

  const committed = await commitWizardPickedConfig({
    stdout: makeBuf(), stderr,
    interactive: false,
    dryRun: true,
    configPath,
    config: /** @type {any} */ ({ version: 2, plugins: [] }),
  })

  assert.equal(committed.ok, false)
  assert.match(stderr.text(), /refusing to overwrite/)
})

// --- cancel ---

test('runWizardPick: a cancelled prompt returns the deterministic cancel result', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { PromptCancelledError } = await import('../../../../src/core/cli/tui/runtime.js')
  const stderr = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr, env: hermeticEnv(tmp), catalog,
    prompt: async () => { throw new PromptCancelledError() },
    detect: async () => new Set(),
  }))
  assert.equal(result.cancelled, true)
  assert.equal(result.exitCode, 130)
  assert.equal(result.configPath, '')
  assert.match(stderr.text(), /Setup cancelled./)
})

// --- clientsPicked derivation (LLP 0180) ---

// @ref LLP 0180#decision [tests]: a picked row is a client pick iff its
// plugin contributes a client; nothing is enumerated per client name.
test('runWizardPick: a picked openclaw reaches clientsPicked; a clientless pick does not', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()

  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    picks: { sources: /** @type {PickerSource[]} */ (['openclaw', 'otel']), exportChoice: 'local-parquet', retentionDays: 30 },
  }))

  assert.equal(result.exitCode, 0)
  // @hypaware/openclaw contributes a client; @hypaware/otel does not.
  assert.deepEqual(result.clientsPicked, ['openclaw'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/openclaw'))
})

// The full derived set, pinned against the bundled catalog. This failing is
// the feature: a plugin edit that widens or narrows what picking every row
// attaches must show up here as a deliberate test change, not ride through
// green CI the way claude-desktop's unintended attach entry once did.
// @ref LLP 0180#decision [tests]: the row-to-plugin-to-clients fan-out over
// the whole catalog yields exactly the known client contributions
test('derivePickedClients: the derived set over every bundled picker row is pinned', async () => {
  const catalog = await realCatalog()
  const derived = derivePickedClients(
    [...catalog.pickerDescriptors.keys()],
    catalog.pickerDescriptors,
    catalog.clientDescriptors
  )
  assert.deepEqual([...derived].sort(), ['antigravity', 'antigravity-desktop', 'claude', 'claude-desktop', 'codex', 'copilot', 'cursor', 'droid', 'grok', 'hermes', 'langgraph', 'ollama', 'openclaw', 'opencode', 'pi'])
})

// --- reconfigure: the existing config, not detection, is the starting state ---
// @ref LLP 0183#seed-from-config [tests]: on a reconfigure the config on disk
// decides the checkboxes, not detection: a row it already collects stays
// checked even when nothing can detect it, and a detected row the user left out
// stays unticked, because installed is not consent to capture

/**
 * Write a local config at the path `runWizardPick` resolves for `env`, so
 * the next run is a reconfigure rather than a first run.
 *
 * @param {string} tmp
 * @param {Record<string, unknown>} config
 * @returns {Promise<string>}
 */
async function seedLocalConfig(tmp, config) {
  const configPath = path.join(tmp, '.hyp', 'hypaware-config.json')
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8')
  return configPath
}

test('runWizardPick: a reconfigure pre-checks the undetectable otel row it already collects', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // @hypaware/otel declares no `detect` rule, so detection can never re-seed
  // this row. Before the fix it came back unchecked and confirming the picker
  // silently dropped OTEL collection.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [{ name: '@hypaware/otel', config: { listen_host: '127.0.0.1', listen_port: 4318 } }],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt, state } = capturingPrompt(['otel'])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  const otelRow = state.question.options.find((/** @type {any} */ o) => o.value === 'otel')
  assert.equal(otelRow.checked, true)
})

test('runWizardPick: a reconfigure leaves a deliberately excluded client unchecked even when it is detected', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // Claude is installed on this machine (detection finds it) but the user
  // deliberately left it out last time. Re-checking it would re-include it on
  // a blind confirm, which is a capture-consent regression.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [{ name: '@hypaware/otel' }],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt, state } = capturingPrompt(['otel'])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude']),
  }))
  const claudeRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude')
  assert.notEqual(claudeRow.checked, true)
  // The row still says it was detected, so the suggestion is visible; it is
  // just not ticked on the user's behalf.
  assert.match(claudeRow.label, /detected/)
})

test('runWizardPick: a 120-day retention survives a team-path reconfigure', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // A solo 120-day install walking down the team path. Resetting to the
  // pathway default would hand the next retention sweep days 90-120 of
  // history to purge, with no question asked.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [{ name: '@hypaware/otel' }],
    query: { cache: { retention: { default_days: 120 } } },
  })
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  assert.equal(result.retentionDays, 120)
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.query.cache.retention.default_days, 120)
})

test('runWizardPick: a first run still seeds from detection and takes the pathway retention default', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt(['claude'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude']),
    retentionDefault: 120,
  }))
  const claudeRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude')
  assert.equal(claudeRow.checked, true)
  assert.equal(result.retentionDays, 120)
})

test('runWizardPick: a reconfigure carries forward plugins and sink edits the picker does not own', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/otel', config: { listen_host: '0.0.0.0', listen_port: 4319 } },
      { name: '@hypaware/local-fs' },
      { name: '@hypaware/format-parquet' },
      { name: '@hypaware/gascity', config: { room: 'wallaby' } },
    ],
    sinks: {
      local: {
        writer: '@hypaware/format-parquet',
        destination: '@hypaware/local-fs',
        config: { dir: '/srv/exports', schedule: '0 * * * *' },
      },
    },
    query: { cache: { retention: { default_days: 120 } } },
  })
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  // A plugin no picker row and no export choice contributes is not the
  // composer's to drop.
  const gascity = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/gascity')
  assert.deepEqual(gascity, { name: '@hypaware/gascity', config: { room: 'wallaby' } })
  // Hand-edited plugin config wins over the manifest's composed defaults.
  const otel = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/otel')
  assert.equal(otel.config.listen_host, '0.0.0.0')
  assert.equal(otel.config.listen_port, 4319)
  // As does a hand-edited sink schedule and destination directory.
  assert.equal(written.sinks.local.config.schedule, '0 * * * *')
  assert.equal(written.sinks.local.config.dir, '/srv/exports')
})

test('runWizardPick: a reconfigure of a cache-only install does not silently add an export sink', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // `hyp init --export keep-local` wrote this config. The wizard no longer
  // asks about export, so it must not re-decide it either.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [{ name: '@hypaware/otel' }],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  assert.equal(result.exportPicked, 'keep-local')
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.sinks, undefined)
})

test('runWizardPick: unchecking a row still removes its plugin and its gateway upstream', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // Carrying config forward must not resurrect a source the user just
  // unchecked: codex's adapter and its two upstreams have to go.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
        { name: 'openai', base_url: 'https://api.openai.com', path_prefix: '/v1', provider: 'openai' },
        { name: 'chatgpt', base_url: 'https://chatgpt.com', path_prefix: '/backend-api/codex', provider: 'chatgpt' },
      ] } },
      { name: '@hypaware/claude', config: { proxy: '@hypaware/ai-gateway' } },
      { name: '@hypaware/codex', config: { proxy: '@hypaware/ai-gateway' } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt(['claude'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  assert.deepEqual(result.sourcesPicked, ['claude'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(!written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/codex'))
  const gateway = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway')
  assert.deepEqual(gateway.config.upstreams.map((/** @type {any} */ u) => u.name), [])
})

test('runWizardPick: a disabled plugin reads as an off row, and re-picking it turns it back on', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [{ name: '@hypaware/otel', enabled: false }],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt, state } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  const otelRow = state.question.options.find((/** @type {any} */ o) => o.value === 'otel')
  assert.notEqual(otelRow.checked, true)
  // Picking the row is what "on" means, so the stale disable does not survive.
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const otel = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/otel')
  assert.equal(otel.enabled, undefined)
})

test('runWizardPick: a reconfigure does not add a second export sink beside a renamed one', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // The composer always names its export sink `local`; this install renamed
  // it. It still reads back as `local-parquet`, so composing `local` beside
  // it would export every dataset twice, on two schedules, into two trees.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/otel' },
      { name: '@hypaware/local-fs' },
      { name: '@hypaware/format-parquet' },
    ],
    sinks: {
      exports: {
        writer: '@hypaware/format-parquet',
        destination: '@hypaware/local-fs',
        config: { dir: '/srv/exports', schedule: '0 * * * *' },
      },
    },
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  assert.equal(result.exportPicked, 'local-parquet')
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.deepEqual(Object.keys(written.sinks), ['exports'])
  assert.equal(written.sinks.exports.config.dir, '/srv/exports')
  assert.equal(written.sinks.exports.config.schedule, '0 * * * *')
})

test('runWizardPick: a request sink parked on the composer sink id is not folded into a mixed shape', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // `local` here is a request sink. Merging the composed blob sink over it
  // would keep `plugin` beside `writer`/`destination`, which cross-validation
  // rejects as `request_sink_invalid_keys` - a reconfigure that writes a
  // config the kernel refuses to load.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/otel' },
      { name: '@hypaware/central' },
      { name: '@hypaware/local-fs' },
      { name: '@hypaware/format-parquet' },
    ],
    sinks: {
      local: { plugin: '@hypaware/central', config: { url: 'https://central.example' } },
      exports: { writer: '@hypaware/format-parquet', destination: '@hypaware/local-fs' },
    },
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  for (const [id, sink] of Object.entries(written.sinks)) {
    const mixed = 'plugin' in /** @type {any} */ (sink) &&
      ('writer' in /** @type {any} */ (sink) || 'destination' in /** @type {any} */ (sink))
    assert.equal(mixed, false, `sink '${id}' mixes both sink shapes`)
  }
  // The user's central sink survives intact rather than being half-overwritten.
  assert.deepEqual(written.sinks.local, {
    plugin: '@hypaware/central',
    config: { url: 'https://central.example' },
  })
})

test('runWizardPick: a differently written blob sink parked on the composer sink id is not rewritten', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // `local` here is a jsonl export the user built; the parquet export the
  // composer reads back lives under `archive`. Merging by id alone would
  // rewrite `local`'s writer to parquet, so a reconfigure would silently
  // change the format of an export the composer never chose and leave two
  // parquet sinks writing to two trees.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/otel' },
      { name: '@hypaware/local-fs' },
      { name: '@hypaware/format-parquet' },
      { name: '@hypaware/format-jsonl' },
    ],
    sinks: {
      local: {
        writer: '@hypaware/format-jsonl',
        destination: '@hypaware/local-fs',
        config: { dir: '/srv/jsonl', schedule: '0 3 * * *' },
      },
      archive: {
        writer: '@hypaware/format-parquet',
        destination: '@hypaware/local-fs',
        config: { dir: '/srv/parquet', schedule: '0 4 * * *' },
      },
    },
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt(['otel'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.deepEqual(written.sinks.local, {
    writer: '@hypaware/format-jsonl',
    destination: '@hypaware/local-fs',
    config: { dir: '/srv/jsonl', schedule: '0 3 * * *' },
  })
  assert.deepEqual(written.sinks.archive, {
    writer: '@hypaware/format-parquet',
    destination: '@hypaware/local-fs',
    config: { dir: '/srv/parquet', schedule: '0 4 * * *' },
  })
  assert.deepEqual(Object.keys(written.sinks).sort(), ['archive', 'local'])
})

// --- hidden rows (LLP 0202) ---

test('runWizardPick: a hidden row is absent from the menu', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // A raw-only config: every row it collects is hidden, so the menu has
  // nothing seeded to show.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
      ] } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt, state } = capturingPrompt([])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  const rendered = state.question.options.map((/** @type {any} */ o) => o.value)
  assert.ok(!rendered.includes('raw-anthropic'))
})

test('runWizardPick: a raw-only config survives a reconfigure that picks nothing new', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
      ] } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt([])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  // The menu could not show the row, so it must not have silently dropped
  // it: the upstream the install runs on is still there.
  assert.deepEqual(result.sourcesPicked, ['raw-anthropic'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const gateway = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway')
  assert.deepEqual(gateway.config.upstreams.map((/** @type {any} */ u) => u.name), ['anthropic'])
})

test('runWizardPick: the express path carries a raw-only config and never states the hidden row', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // A fleet-locked claude gives the express gate a row to accept while the
  // local config collects only a hidden row. Accepting without a keypress
  // (LLP 0201) must preserve the raw setup the same way the interactive
  // screens do: the carry is decided before any screen renders, so the fast
  // path cannot strip what the slow path would keep.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
      ] } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const stdout = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    autoAccept: true,
    prompt: async () => { throw new Error('the express path must not prompt') },
    detect: async () => new Set(),
    locked: ['claude'],
  }))
  const out = stdout.text()
  assert.match(out, /^✓ Recording Claude Code$/m)
  // Match the hidden row's own label and id, not bare `raw`/`api` substrings
  // that the seeded api.anthropic.com upstream or plain words can carry (#1832).
  assert.doesNotMatch(out, /Anthropic API|raw-anthropic/, 'the hidden row is not narrated on the fast path either')
  // Locked claude is dropped from local-layer composition; the carried raw
  // row is what the local layer still collects.
  assert.deepEqual(result.sourcesPicked, ['raw-anthropic'])
  assert.deepEqual(result.clientsPicked, ['claude'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const gateway = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway')
  assert.deepEqual(gateway.config.upstreams.map((/** @type {any} */ u) => u.name), ['anthropic'])
})

test('runWizardPick: a hidden row seeded only derivatively does not resurrect an unchecked upstream', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // codex's `openai` upstream also makes `raw-openai` read as configured.
  // Unchecking codex must still remove it: seeding is not consent.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
        { name: 'openai', base_url: 'https://api.openai.com', path_prefix: '/v1', provider: 'openai' },
        { name: 'chatgpt', base_url: 'https://chatgpt.com', path_prefix: '/backend-api/codex', provider: 'chatgpt' },
      ] } },
      { name: '@hypaware/claude', config: { proxy: '@hypaware/ai-gateway' } },
      { name: '@hypaware/codex', config: { proxy: '@hypaware/ai-gateway' } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt } = capturingPrompt(['claude'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
  }))
  assert.deepEqual(result.sourcesPicked, ['claude'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const gateway = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway')
  assert.deepEqual(gateway.config.upstreams.map((/** @type {any} */ u) => u.name), [])
})

test('runWizardPick: --source still composes a hidden row (no prompt involved)', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    picks: { sources: ['raw-openai'], exportChoice: 'keep-local', retentionDays: 90 },
  }))
  assert.deepEqual(result.sourcesPicked, ['raw-openai'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const gateway = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway')
  assert.deepEqual(gateway.config.upstreams.map((/** @type {any} */ u) => u.name), ['openai'])
})

// Carry-through is scoped to a seed that records a choice (the config on
// disk, or a re-entry's confirmed selection). On a FIRST run the seed is a
// detection result, and a hidden row carried off that would be composed
// without ever being rendered or made uncheckable - detection forcing a
// source on, which LLP 0011 #autodetect-vs-default forbids. The one bundled
// hidden row with a `detect` probe (`claude-desktop`) is also `needs_setup`,
// which `detectedSeed` strips before the seed exists, so this drives
// detection directly rather than resting on that.
// @ref LLP 0011#autodetect-vs-default [tests]: a detected hidden row is not composed on the user's behalf
test('runWizardPick: a hidden row that is merely detected is not carried on a first run', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt } = capturingPrompt([])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    // No config on disk: the seed is this detection result and nothing else.
    detect: async () => new Set(['raw-anthropic']),
  }))
  assert.deepEqual(result.sourcesPicked, [])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway'), undefined)
})

// A re-entry (stepping back from a later lane) seeds with the selection the
// previous pass confirmed - which, for a raw-only install, holds the carried
// hidden row beside whatever the user just added. Re-asking "does the seed
// collect anything the menu can show?" against that seed answers yes, so the
// carried row would be dropped and `back` then `enter` would silently delete
// the upstream the whole install runs on.
// @ref LLP 0191#re-entry-seeding [tests]: a carried hidden row survives stepping back into pick
// @ref LLP 0202#carry-through [tests]: once carried, a hidden row stays carried
test('runWizardPick: a carried hidden row survives a re-entry that adds a visible row', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // A `--source raw-openai` install: nothing the menu can show.
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'openai', base_url: 'https://api.openai.com', path_prefix: '/v1', provider: 'openai' },
      ] } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })

  // Pass one: the menu opens (no visible row is seeded) and the user adds
  // claude. The hidden row rides along.
  const first = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    prompt: capturingPrompt(['claude']).prompt,
    detect: async () => new Set(),
  }))
  assert.deepEqual([...first.sourcesPicked].sort(), ['claude', 'raw-openai'])

  // Pass two: the user stepped back, so the wizard re-seeds with that answer
  // and the menu now has a visible row checked. Confirming it must not
  // quietly drop the raw row.
  const second = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    initialSelection: first.sourcesPicked,
    prompt: capturingPrompt(['claude']).prompt,
    detect: async () => new Set(),
  }))
  assert.deepEqual([...second.sourcesPicked].sort(), ['claude', 'raw-openai'])
  const written = JSON.parse(await fs.readFile(second.configPath, 'utf8'))
  const gateway = written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway')
  assert.deepEqual(
    gateway.config.upstreams.map((/** @type {any} */ u) => u.name).sort(),
    ['openai']
  )
})

// --- claude-desktop scheduled transcript capture (LLP 0358) ---

/** The plugin entries a `claude-desktop` install has in `plugins[]`. */
const DESKTOP_PLUGINS = [
  { name: '@hypaware/ai-gateway', config: { upstreams: [] } },
  { name: '@hypaware/claude' },
  { name: '@hypaware/claude-desktop' },
]

// @ref LLP 0358#onboarding [tests]: Desktop is a normal transcript-only row;
// detection can pre-check it because selection runs no privileged setup.
test('runWizardPick: detected claude-desktop is offered and pre-checked', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt(['claude-desktop'])
  const stdout = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    platform: 'darwin',
    detect: async () => new Set(['claude-desktop']),
  }))
  const rendered = state.question.options.map((/** @type {any} */ o) => o.value)
  assert.ok(rendered.includes('claude-desktop'), 'present in the menu')
  const desktop = state.question.options.find((/** @type {any} */ o) => o.value === 'claude-desktop')
  assert.equal(desktop.checked, true)
  assert.match(desktop.label, /detected/)
  assert.deepEqual(result.sourcesPicked, ['claude-desktop'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/claude-desktop'))
  assert.ok(written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/claude'))
  assert.equal(written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/claude-account'), undefined)
})

// @ref LLP 0368#platform-gate [tests]: the row Desktop is offered on macOS is
// withheld on Linux, where its session roots cannot exist.
test('runWizardPick: claude-desktop is withheld from the Linux menu', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const { prompt, state } = capturingPrompt(['claude'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    platform: 'linux',
    detect: async () => new Set(['claude-desktop']),
  }))
  const rendered = state.question.options.map((/** @type {any} */ o) => o.value)
  assert.ok(!rendered.includes('claude-desktop'), 'absent from the menu')
  assert.ok(!state.question.options.some((/** @type {any} */ o) => /unavailable/.test(o.label)), 'a fresh config records nothing to keep')
  assert.ok(rendered.includes('claude'), 'the ungated rows still render')
  assert.deepEqual(result.sourcesPicked, ['claude'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/claude-desktop'), undefined)
})

/**
 * Run a Linux reconfigure over a config that collects claude-desktop (and
 * so, by read-back, Claude Code), answering the menu with `answer`.
 *
 * @param {string[]} answer
 * @param {Record<string, unknown>[]} [extraPlugins]
 */
async function linuxDesktopReconfigure(answer, extraPlugins = []) {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [...DESKTOP_PLUGINS, ...extraPlugins],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt, state } = capturingPrompt(answer)
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
    platform: 'linux',
  }))
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  /** @type {string[]} */
  const names = written.plugins.map((/** @type {any} */ p) => p.name)
  return { state, result, written, names }
}

// The gate withholds the offer on a fresh config, but a config that already
// records the gated row gets it back as a choice: checked, marked
// unavailable, and kept when the selection comes back unchanged.
// @ref LLP 0370#decision [tests]: on the gating platform a configured gated row is an explicit keep-or-remove choice whose default is keep
test('runWizardPick: a Linux reconfigure offers the configured claude-desktop as a checked, unavailable row', async () => {
  const { state, result, names } = await linuxDesktopReconfigure(['claude', 'claude-desktop'])
  const desktop = state.question.options.find((/** @type {any} */ o) => o.value === 'claude-desktop')
  assert.ok(desktop, 'the recorded row renders on the platform that would otherwise withhold it')
  assert.equal(desktop.checked, true, 'keeping it is the default')
  assert.equal(desktop.label, 'Claude Desktop · unavailable on this platform')
  assert.equal(state.question.enterKeepsChecked, true)
  assert.deepEqual([...result.sourcesPicked].sort(), ['claude', 'claude-desktop'])
  assert.ok(names.includes('@hypaware/claude-desktop'), 'an unchanged selection keeps the recorded choice')
  assert.ok(names.includes('@hypaware/claude'))
})

// @ref LLP 0370#decision [tests]: a menu walk alone keeps the row
test('runWizardPick: a bare enter on the Linux numbered menu keeps the configured claude-desktop', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: DESKTOP_PLUGINS,
    query: { cache: { retention: { default_days: 90 } } },
  })
  const input = new PassThrough()
  const stdout = scriptedStdout(input, ['\n'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), stdin: input, env: hermeticEnv(tmp), catalog,
    detect: async () => new Set(),
    platform: 'linux',
  }))
  assert.match(stdout.text(), /\[x\] Claude Desktop · unavailable on this platform/)
  assert.deepEqual([...result.sourcesPicked].sort(), ['claude', 'claude-desktop'])
})

// @ref LLP 0370#decision [tests]: the express accept keeps the row and names it, as the menu would
test('runWizardPick: the express accept on Linux keeps and states the configured claude-desktop', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: DESKTOP_PLUGINS,
    query: { cache: { retention: { default_days: 90 } } },
  })
  const stdout = makeBuf()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    autoAccept: true,
    prompt: async () => { throw new Error('the express path must not prompt') },
    detect: async () => new Set(),
    platform: 'linux',
  }))
  assert.match(stdout.text(), /^✓ Recording Claude Code and Claude Desktop$/m)
  assert.deepEqual([...result.sourcesPicked].sort(), ['claude', 'claude-desktop'])
})

// @ref LLP 0370#decision [tests]: unchecking the row removes it
test('runWizardPick: unchecking the configured claude-desktop on Linux removes it', async () => {
  const { result, names } = await linuxDesktopReconfigure(['claude'])
  assert.deepEqual(result.sourcesPicked, ['claude'])
  assert.ok(!names.includes('@hypaware/claude-desktop'))
})

// The Desktop row composes `@hypaware/claude` beside its own adapter, so the
// old invisible carry put Claude Code capture back after the user cleared
// both rows. With nothing carried, the empty answer composes nothing.
// @ref LLP 0370#decision [tests]: no hidden re-composition survives an empty answer
test('runWizardPick: unchecking every row on Linux removes claude-desktop and the Claude plugin it brought', async () => {
  const { result, names } = await linuxDesktopReconfigure([])
  assert.deepEqual(result.sourcesPicked, [])
  assert.ok(!names.includes('@hypaware/claude-desktop'))
  assert.ok(!names.includes('@hypaware/claude'), 'the compose rider is not re-composed from a carried id')
  assert.ok(!names.includes('@hypaware/ai-gateway'))
})

// @ref LLP 0370#decision [tests]: removing Desktop leaves an independently kept Claude Code and unrelated config alone
test('runWizardPick: removing claude-desktop on Linux keeps the Claude Code row the user kept', async () => {
  const { result, written, names } = await linuxDesktopReconfigure(
    ['claude', 'otel'],
    [{ name: '@hypaware/otel' }, { name: '@hypaware/gascity', config: { room: 'wallaby' } }]
  )
  assert.deepEqual([...result.sourcesPicked].sort(), ['claude', 'otel'])
  assert.ok(!names.includes('@hypaware/claude-desktop'))
  assert.ok(names.includes('@hypaware/claude'), 'Claude Code was kept in its own right')
  assert.ok(names.includes('@hypaware/ai-gateway'))
  assert.ok(names.includes('@hypaware/otel'))
  assert.deepEqual(
    written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/gascity'),
    { name: '@hypaware/gascity', config: { room: 'wallaby' } }
  )
})

// @ref LLP 0370#decision [tests]: on a platform the row names, nothing changes
test('runWizardPick: a macOS reconfigure renders the configured claude-desktop as an ordinary row', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: DESKTOP_PLUGINS,
    query: { cache: { retention: { default_days: 90 } } },
  })
  const { prompt, state } = capturingPrompt(['claude'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(),
    platform: 'darwin',
  }))
  const desktop = state.question.options.find((/** @type {any} */ o) => o.value === 'claude-desktop')
  assert.equal(desktop.label, 'Claude Desktop')
  assert.equal(desktop.checked, true)
  assert.ok(!state.question.options.some((/** @type {any} */ o) => /unavailable/.test(o.label)))
  assert.deepEqual(result.sourcesPicked, ['claude'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.ok(!written.plugins.some((/** @type {any} */ p) => p.name === '@hypaware/claude-desktop'))
})

test('runWizardPick: a configured claude-desktop stays selected when the user keeps it', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: DESKTOP_PLUGINS,
    query: { cache: { retention: { default_days: 90 } } },
  })
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    prompt: capturingPrompt(['claude', 'claude-desktop']).prompt,
    detect: async () => new Set(),
    platform: 'darwin',
  }))
  assert.deepEqual([...result.sourcesPicked].sort(), ['claude', 'claude-desktop'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const names = written.plugins.map((/** @type {any} */ p) => p.name)
  assert.ok(names.includes('@hypaware/claude-desktop'), 'the adapter is still composed')
  assert.ok(names.includes('@hypaware/claude'), 'the scheduled reader is still composed')
  assert.ok(!names.includes('@hypaware/claude-account'), 'no credential is introduced')
  assert.ok(result.previouslyConfigured.includes('claude-desktop'))
})

// The raw rows must keep the narrower rule: their read-back IS derivative,
// so seeding proves nothing and unchecking the row that supplies the
// upstream still removes it.
// @ref LLP 0202#carry-through [tests]: the derivative case is unchanged by LLP 0297
test('runWizardPick: widening the carry rule leaves the derivative raw rows alone', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
      ] } },
      { name: '@hypaware/claude', config: { proxy: '@hypaware/ai-gateway' } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    prompt: capturingPrompt([]).prompt,
    detect: async () => new Set(),
  }))
  assert.deepEqual(result.sourcesPicked, [])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  assert.equal(
    written.plugins.find((/** @type {any} */ p) => p.name === '@hypaware/ai-gateway'),
    undefined,
    'unchecking claude removes the upstream raw-anthropic only read back derivatively'
  )
})

// @ref LLP 0358#onboarding [tests]: the scripted path composes the same
// credential-free reader and ownership set as the interactive row.
test('runWizardPick: --source claude-desktop composes scheduled transcript capture', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog,
    picks: { sources: ['claude-desktop'], exportChoice: 'keep-local', retentionDays: 90 },
  }))
  assert.deepEqual(result.sourcesPicked, ['claude-desktop'])
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const names = written.plugins.map((/** @type {any} */ p) => p.name)
  assert.ok(names.includes('@hypaware/claude'))
  assert.ok(names.includes('@hypaware/claude-desktop'))
  assert.ok(!names.includes('@hypaware/claude-account'))
})

// --- the non-TTY numbered fallback over a seeded menu (LLP 0274) ---

/**
 * A stdout that answers each readline prompt as it is printed, the way a
 * user types one line per screen. The menu's prompt (`select (e.g. ...): `)
 * ends with `: `, so the script is consumed in screen order.
 *
 * @param {PassThrough} input
 * @param {string[]} answers
 */
function scriptedStdout(input, answers) {
  let value = ''
  return {
    /** @param {string} chunk */
    write(chunk) {
      const text = String(chunk)
      value += text
      if (/select (\(|\[)[^\n]*: $/.test(text)) {
        const answer = answers.shift()
        if (answer !== undefined) input.write(answer)
        if (answers.length === 0) input.end()
      }
      return true
    },
    text() { return value },
  }
}

// The seeded checkboxes have to survive the non-TTY path, because on it the
// bare enter is the whole answer. `resolvePickSeeding` pre-checks the rows
// the config on disk already collects (LLP 0183 #seed-from-config); the
// numbered fallback renders that state and keeps it only for a question
// that says so. Without the opt-in the menu printed bare labels and a bare
// enter returned nothing, so a reconfigure that reached the menu and
// pressed enter rewrote the config to collect nothing, with the overwrite
// confirm defaulting to yes.
// @ref LLP 0274#pick-menu [tests]:
test('runWizardPick: the numbered menu keeps the seeded rows on a bare enter', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    plugins: [
      { name: '@hypaware/otel' },
      { name: '@hypaware/claude', config: { proxy: '@hypaware/ai-gateway' } },
      { name: '@hypaware/ai-gateway', config: { upstreams: [
        { name: 'anthropic', base_url: 'https://api.anthropic.com', path_prefix: '/v1/messages', provider: 'anthropic' },
      ] } },
    ],
    query: { cache: { retention: { default_days: 90 } } },
  })
  const input = new PassThrough()
  // The menu is the lane's only screen, answered with a bare enter.
  const stdout = scriptedStdout(input, ['\n'])

  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr: makeBuf(), stdin: input, env: hermeticEnv(tmp), catalog,
    detect: async () => new Set(),
  }))

  assert.deepEqual(
    [...result.sourcesPicked].sort(),
    ['claude', 'otel'],
    'a bare enter keeps the seeded rows instead of collecting nothing'
  )
  const text = stdout.text()
  assert.match(text, /\[x\] Claude Code/, 'the menu renders the seeded row as checked')
  assert.match(text, /\[x\] OpenTelemetry/, 'the menu renders the seeded row as checked')
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  const names = written.plugins.map((/** @type {any} */ entry) => entry.name)
  assert.ok(names.includes('@hypaware/claude'), 'the rewritten config still collects claude')
  assert.ok(names.includes('@hypaware/otel'), 'the rewritten config still collects otel')
})

// The other half of the opt-in: a menu with nothing checked has no state to
// keep, so it stays the historical question. That matters most for the
// dropped terminal - a menu that claimed a default would answer an
// unanswerable question with the empty selection and carry the wizard into
// the daemon install collecting nothing, which is the cancel LLP 0190
// #eof-everywhere put here.
// @ref LLP 0274#pick-menu [tests]:
test('runWizardPick: a dropped terminal at a menu with nothing checked still cancels', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  const input = new PassThrough()
  input.end()
  const stdout = makeBuf()
  const stderr = makeBuf()

  // Nothing detected, nothing configured, nothing locked: every box on the
  // menu arrives clear.
  const result = await runWizardPick(/** @type {any} */ ({
    stdout, stderr, stdin: input, env: hermeticEnv(tmp), catalog,
    detect: async () => new Set(),
  }))

  assert.equal(result.cancelled, true)
  assert.equal(result.configPath, '')
  assert.doesNotMatch(stdout.text(), /\[x\]|\[ \]/, 'no checked state is rendered when there is none')
  await assert.rejects(
    fs.access(path.join(tmp, '.hyp', 'hypaware-config.json')),
    'a cancelled run writes no config'
  )
})

// --- an answer-less config is not a reconfigure (LLP 0277) ---
// @ref LLP 0277#answer-less [tests]: a config that records no pick answer
// seeds like no config at all; one that does keeps the LLP 0183 behavior

test('runWizardPick: an answer-less config (hyp remote add before init) still seeds from detection', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // Exactly what `hyp remote add` writes on a machine that never onboarded:
  // a config file with no `plugins` key. Before the fix this classified the
  // run as a reconfigure, and the empty read-back beat the detection seed,
  // so both detected clients arrived unchecked.
  await seedLocalConfig(tmp, {
    version: 2,
    query: { remotes: { prod: { url: 'https://example.com' } } },
  })
  const { prompt, state } = capturingPrompt(['claude', 'codex'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude', 'codex']),
  }))
  // The menu seeded from detection and pre-checked both rows.
  const claudeRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude')
  const codexRow = state.question.options.find((/** @type {any} */ o) => o.value === 'codex')
  assert.equal(claudeRow.checked, true, 'detection is the seed')
  assert.equal(codexRow.checked, true, 'detection is the seed')
  assert.deepEqual([...result.sourcesPicked].sort(), ['claude', 'codex'])
})

test('runWizardPick: an answer-less config carries its keys forward and takes the first-run export default', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, {
    version: 2,
    query: { remotes: { prod: { url: 'https://example.com' } } },
  })
  const { prompt } = capturingPrompt(['claude'])
  const result = await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude']),
  }))
  const written = JSON.parse(await fs.readFile(result.configPath, 'utf8'))
  // Answer-less is a seeding classification, not a license to discard the
  // file: the remote the user added survives the write.
  assert.equal(written.query.remotes.prod.url, 'https://example.com')
  // The export question was never answered either, so the first-run
  // local-parquet default applies instead of a read-back "keep-local".
  assert.equal(result.exportPicked, 'local-parquet')
  assert.ok(written.sinks.local, 'the first-run parquet export sink is composed')
})

test('runWizardPick: plugins: [] is an answer - detection does not re-seed an emptied install', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  // An empty plugins array cannot be told apart from a deliberately emptied
  // install, so it keeps the LLP 0183 reconfigure behavior: detection labels
  // but does not check.
  await seedLocalConfig(tmp, { version: 2, plugins: [] })
  const { prompt, state } = capturingPrompt(['claude'])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude']),
  }))
  const claudeRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude')
  assert.notEqual(claudeRow.checked, true)
  assert.match(claudeRow.label, /detected/)
})

// The forged grep-only document (issue #1892) and its hand-authored
// near-twin classify answer-less in this lane exactly as they do in
// `collectHypAwareStatus`, even though this lane reads a raw `JSON.parse`
// while status reads `parseConfigShape` output: the predicate ignores entry
// keys the parser drops, so one document gets one classification and the
// first picker seeds from detection instead of opening every detected row
// unchecked (the LLP 0277 symptom the carve-out removes).
// @ref LLP 0426#consequences [tests]: a parser-dropped entry key does not defeat the carve-out, so the raw-reading pick lane agrees with the status reader
test('runWizardPick: the forged document and its parser-dropped-key near-twin seed from detection', async () => {
  const docs = [
    { version: 2, plugins: [{ name: '@hypaware/grep' }] },
    { version: 2, plugins: [{ name: '@hypaware/grep', note: 'mine' }] },
  ]
  for (const doc of docs) {
    const tmp = await mkTmp()
    const catalog = await realCatalog()
    await seedLocalConfig(tmp, doc)
    const { prompt, state } = capturingPrompt(['claude'])
    await runWizardPick(/** @type {any} */ ({
      stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
      detect: async () => new Set(['claude', 'codex']),
    }))
    const checked = state.question.options
      .filter((/** @type {any} */ o) => o.checked)
      .map((/** @type {any} */ o) => o.value)
      .sort()
    assert.deepEqual(checked, ['claude', 'codex', 'codex-cloud'], JSON.stringify(doc))
  }
})

// A decoration the parser keeps (`enabled`) defeats the carve-out in this
// lane just as it does at the status reader: the document records an answer,
// so detection labels but does not re-check (LLP 0183).
test('runWizardPick: a decorated grep entry still reads as a recorded answer', async () => {
  const tmp = await mkTmp()
  const catalog = await realCatalog()
  await seedLocalConfig(tmp, { version: 2, plugins: [{ name: '@hypaware/grep', enabled: false }] })
  const { prompt, state } = capturingPrompt(['claude'])
  await runWizardPick(/** @type {any} */ ({
    stdout: makeBuf(), stderr: makeBuf(), env: hermeticEnv(tmp), catalog, prompt,
    detect: async () => new Set(['claude']),
  }))
  const claudeRow = state.question.options.find((/** @type {any} */ o) => o.value === 'claude')
  assert.notEqual(claudeRow.checked, true)
  assert.match(claudeRow.label, /detected/)
})
