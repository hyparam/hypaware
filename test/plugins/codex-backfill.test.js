// @ts-check

import assert from 'node:assert/strict'
import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'
import { appendRowsToTable } from '../../src/core/cache/iceberg/store.js'
import { claimPartitionMutation } from '../../src/core/cache/partition.js'
import { createQueryStorageService } from '../../src/core/cache/storage.js'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  AI_GATEWAY_PROJECTED_EXCHANGE_KIND,
  DATASET_NAME,
  PARTITION_LABEL,
  aiGatewayBackfillMaterializer,
  aiGatewayTablePath,
  withIncomingPartChecks,
  withUsageColumns,
} from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { createCodexBackfillProvider } from '../../hypaware-core/plugins-workspace/codex/src/backfill.js'
import { prepareAttach } from '../../hypaware-core/plugins-workspace/codex/src/toml-config.js'
import { createCodexExchangeProjector } from '../../hypaware-core/plugins-workspace/codex/src/exchange-projector.js'
import { createAiGatewayMessageProjector } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { createUsagePolicyResolver } from '../../src/core/usage-policy/index.js'

/**
 * A real usage-policy resolver wired to an injected fs that reports exactly one
 * governing `.hypignore` (class `ignore`) at `ignoredDir`. Mirrors the T2
 * @hypaware/claude backfill drop test: exercise the shared matcher, not a stub.
 * @ref LLP 0050 [tests]: the codex backfill capture-seam skip
 *
 * @param {string} ignoredDir
 */
function ignoringResolver(ignoredDir) {
  // Resolved: the matcher hands the fs the resolved spelling, which on win32
  // gains a drive letter and backslashes over a POSIX-written fixture.
  const hypignore = path.resolve(path.join(ignoredDir, '.hypignore'))
  return createUsagePolicyResolver({
    existsSync: (p) => path.resolve(p) === hypignore,
    readFileSync: () => 'ignore\n',
  })
}

/**
 * End-to-end tests for the `@hypaware/codex` backfill provider. They run the
 * real provider against on-disk Codex rollout files and feed the yielded
 * items through the real `@hypaware/ai-gateway`
 * `ai_gateway.projected_exchange` materializer, so the assertions cover the
 * exact path `hyp backfill codex` exercises in production.
 *
 * @import { BackfillEvent, BackfillItem, BackfillRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

async function stageEnv() {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-backfill-'))
  return {
    homeDir,
    sessionsDir: path.join(homeDir, '.codex', 'sessions'),
    cleanup: () => fs.rm(homeDir, { recursive: true, force: true }),
  }
}

/**
 * Write a modern line-delimited rollout under `.codex/sessions/<relPath>`.
 *
 * @param {{ homeDir: string }} env
 * @param {string} relPath  path under the sessions dir (may include subdirs)
 * Each item's envelope `type` defaults to `response_item`; pass an explicit
 * `type` (e.g. `event_msg`) to interleave non-message records like
 * `token_count` in stream order.
 *
 * @param {{
 *   meta: Record<string, unknown>,
 *   turns?: Array<Record<string, unknown>>,
 *   items: Array<{ type?: string, timestamp?: string, payload: Record<string, unknown>, metadata?: unknown }>,
 * }} doc
 */
async function writeModernRollout(env, relPath, doc) {
  const filePath = path.join(env.homeDir, '.codex', 'sessions', relPath)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  /** @type {string[]} */
  const lines = []
  lines.push(JSON.stringify({ type: 'session_meta', timestamp: doc.meta.timestamp, payload: doc.meta }))
  for (const turn of doc.turns ?? []) {
    lines.push(JSON.stringify({ type: 'turn_context', timestamp: doc.meta.timestamp, payload: turn }))
  }
  for (const item of doc.items) {
    lines.push(JSON.stringify({ type: item.type ?? 'response_item', timestamp: item.timestamp, payload: item.payload, metadata: item.metadata }))
  }
  await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf8')
  return filePath
}

/**
 * Write a legacy single-document rollout `{ session, items }`.
 *
 * @param {{ homeDir: string }} env
 * @param {string} relPath
 * @param {{ session: Record<string, unknown>, items: Array<Record<string, unknown>> }} doc
 */
async function writeLegacyRollout(env, relPath, doc) {
  const filePath = path.join(env.homeDir, '.codex', 'sessions', relPath)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  // Pretty-printed, like the real legacy files (whole-file JSON object).
  await fs.writeFile(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  return filePath
}

function captureLog() {
  /** @type {Array<{ level: string, message: string, fields?: Record<string, unknown> }>} */
  const entries = []
  /** @param {string} level */
  const at = (level) => (/** @type {string} */ message, /** @type {Record<string, unknown>=} */ fields) => {
    entries.push({ level, message, fields })
  }
  return {
    entries,
    log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  }
}

/**
 * @param {{ since?: string, until?: string, retentionDays?: number, log?: any }} [overrides]
 * @returns {{ ctx: BackfillRunContext, entries: any[] }}
 */
function runContext(overrides = {}) {
  const { entries, log } = captureLog()
  /** @type {BackfillRunContext} */
  const ctx = {
    env: {},
    cacheRoot: path.join(os.tmpdir(), 'codex-backfill-cache-unused'),
    dryRun: false,
    log: overrides.log ?? log,
    storage: /** @type {any} */ ({}),
    ...(overrides.since !== undefined ? { since: overrides.since } : {}),
    ...(overrides.until !== undefined ? { until: overrides.until } : {}),
    ...(overrides.retentionDays !== undefined ? { retentionDays: overrides.retentionDays } : {}),
  }
  return { ctx, entries }
}

/**
 * @param {AsyncIterable<BackfillItem | BackfillEvent>} iterable
 * @returns {Promise<{ items: BackfillItem[], events: BackfillEvent[] }>}
 */
async function collect(iterable) {
  /** @type {BackfillItem[]} */
  const items = []
  /** @type {BackfillEvent[]} */
  const events = []
  for await (const yielded of iterable) {
    if (yielded.type === 'event') events.push(/** @type {BackfillEvent} */ (yielded))
    else items.push(/** @type {BackfillItem} */ (yielded))
  }
  return { items, events }
}

/** @param {BackfillItem} item */
function value(item) {
  return /** @type {any} */ (item.value)
}

/**
 * @param {BackfillItem} item
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function materialize(item) {
  const materializer = aiGatewayBackfillMaterializer()
  const ctx = /** @type {any} */ ({ log: captureLog().log, env: {}, storage: {} })
  return materializer.materialize(item, ctx)
}

/** @param {Record<string, unknown>[]} rows @param {unknown} role */
function rowsByRole(rows, role) {
  return rows.filter((r) => r.role === role)
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * A four-item session: a user turn, an assistant tool call, the tool's
 * output, and an assistant reply. No native ids → deterministic identity.
 *
 * @param {string} sessionId
 * @param {{ git?: Record<string, unknown> }} [overrides]
 */
function modernConversation(sessionId, overrides = {}) {
  return {
    meta: {
      id: sessionId,
      timestamp: '2026-05-25T19:56:38.942Z',
      cwd: '/work/repo',
      originator: 'Codex Desktop',
      cli_version: '0.133.0',
      source: 'vscode',
      thread_source: 'user',
      model_provider: 'hypaware',
      git: overrides.git ?? { commit_hash: 'abc123def', repository_url: 'https://github.com/acme/repo.git', dirty: true },
    },
    turns: [
      { turn_id: 't-1', cwd: '/work/repo', model: 'gpt-5.5', sandbox_policy: { type: 'workspace-write' } },
    ],
    items: [
      {
        timestamp: '2026-05-25T19:56:40.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list the files' }] },
      },
      {
        timestamp: '2026-05-25T19:56:41.000Z',
        payload: { type: 'function_call', name: 'shell', call_id: 'call-1', arguments: '{"command":"ls"}' },
      },
      {
        timestamp: '2026-05-25T19:56:42.000Z',
        payload: { type: 'function_call_output', call_id: 'call-1', output: 'file-a\nfile-b' },
      },
      {
        timestamp: '2026-05-25T19:56:43.000Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Here are the files.' }] },
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('provider advertises a stable contribution shape', async () => {
  const provider = createCodexBackfillProvider({ homeDir: '/tmp/nope' })
  assert.equal(provider.name, 'codex')
  assert.equal(provider.plugin, '@hypaware/codex')
  assert.deepEqual(provider.datasets, ['ai_gateway_messages'])
  assert.equal(typeof provider.run, 'function')
  assert.equal(provider.sweep?.cron, '* * * * *')
  // Opting out of the join-time import keeps the only capture lane (#2076).
  // @ref LLP 0466#on-join [tests]: on_join no longer switches recording off
  assert.equal(createCodexBackfillProvider({ homeDir: '/tmp/nope', config: { backfill: { on_join: false } } }).sweep?.cron, '* * * * *')
  // Gateway mode selects the provider writer, so the rollout sweep must not
  // also run: both lanes forever is permanent unpaid work on a route the
  // operator explicitly opted out of.
  // @ref LLP 0429#sweep [tests]: the scheduled lane belongs to transcript capture
  assert.equal(createCodexBackfillProvider({ homeDir: '/tmp/nope', config: { capture_mode: 'gateway' } }).sweep, undefined)
})

// The migration undo is cleanup, not capture. A config.toml the daemon cannot
// read must not cost the sweep its rows, or one bad permission bit silently
// stops Codex recording altogether and retries that failure every minute.
// @ref LLP 0429#migration [tests]: a failed settings write fails visibly, it does not disable capture
test('each rollout file is preceded by a progress event naming the total', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, 'rollout-a.jsonl', modernConversation('a'))
    await writeModernRollout(env, 'rollout-b.jsonl', modernConversation('b'))
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx } = runContext()
    const { items, events } = await collect(provider.run(ctx))
    assert.equal(items.length, 2)
    assert.deepEqual(
      events.filter((e) => e.event === 'progress').map((e) => [e.attributes?.files_done, e.attributes?.files_total, path.basename(String(e.attributes?.source_path))]),
      [[0, 2, 'rollout-a.jsonl'], [1, 2, 'rollout-b.jsonl']]
    )
  } finally {
    await env.cleanup()
  }
})

test('a config.toml the sweep cannot read is reported, and capture still runs', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, 'rollout-readonly.jsonl', modernConversation('readonly'))
    const configPath = path.join(env.homeDir, '.codex', 'config.toml')
    await fs.writeFile(configPath, prepareAttach('model_provider = "custom"\n', 4388, 'old').content)
    await fs.chmod(configPath, 0o000)
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    ctx.sweep = true
    const { items } = await collect(provider.run(ctx))
    assert.equal(items.length, 1, 'rollout rows are captured despite the settings failure')
    const failed = entries.find((e) => e.message === 'codex.capture.route_release_failed')
    assert.ok(failed, 'the failed undo is reported rather than swallowed')
    assert.equal(failed?.fields?.status, 'failed')
  } finally {
    await fs.chmod(path.join(env.homeDir, '.codex', 'config.toml'), 0o600).catch(() => {})
    await env.cleanup()
  }
})

// A suffix left unsettled by a crashed client is deferred to a manual import
// (LLP 0429 #content), and the sweep never revisits it: the file stops
// changing, so its fingerprint keeps matching. The scan record is therefore
// the only thing that can tell an operator an import is owed - and it has to
// keep saying so, because the very skip that strands the file is what would
// otherwise reset the count to zero on the next tick.
// @ref LLP 0429#content [tests]: deferral is visible, not silent
test('a deferred unfinished response is counted in the scan record', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, 'rollout-crashed.jsonl', {
      meta: { id: 'crashed', originator: 'codex-tui' },
      items: [
        { type: 'event_msg', payload: { type: 'task_started' } },
        { payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' }] } },
        { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 4, output_tokens: 1 } } } },
        { payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'never settled' }] } },
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    ctx.sweep = true
    await collect(provider.run(ctx))
    const scan = entries.findLast((e) => e.message === 'codex.backfill.scan_complete')
    assert.equal(scan?.fields?.sessions_deferred, 1)

    // It is a level, not an edge. The second tick skips the file on its
    // unchanged fingerprint and must still report the debt: an operator who
    // greps the latest scan record is the reader this signal exists for, and
    // a one-tick edge tells them nothing is owed for as long as it is true.
    const second = runContext()
    second.ctx.sweep = true
    await collect(provider.run(second.ctx))
    const rescan = second.entries.findLast((e) => e.message === 'codex.backfill.scan_complete')
    assert.equal(rescan?.fields?.files_unchanged, 1, 'the file really was skipped unread')
    assert.equal(rescan?.fields?.files_read, 0)
    assert.equal(rescan?.fields?.sessions_deferred, 1, 'and still reports what it owes')

    // It clears when the client comes back and settles the turn, so the level
    // cannot latch on forever.
    await fs.appendFile(
      path.join(env.sessionsDir, 'rollout-crashed.jsonl'),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n'
    )
    const third = runContext()
    third.ctx.sweep = true
    await collect(provider.run(third.ctx))
    assert.equal(
      third.entries.findLast((e) => e.message === 'codex.backfill.scan_complete')?.fields?.sessions_deferred,
      0,
      'a settled turn stops being owed'
    )

    // A fully settled file reports none, so the counter means what it says.
    const clean = await stageEnv()
    try {
      await writeModernRollout(clean, 'rollout-clean.jsonl', modernConversation('clean'))
      const { ctx: ctx2, entries: entries2 } = runContext()
      ctx2.sweep = true
      await collect(createCodexBackfillProvider({ homeDir: clean.homeDir }).run(ctx2))
      assert.equal(entries2.findLast((e) => e.message === 'codex.backfill.scan_complete')?.fields?.sessions_deferred, 0)
    } finally {
      await clean.cleanup()
    }
  } finally {
    await env.cleanup()
  }
})

test('scheduled capture migrates the route, skips unchanged files, and retries failed consumption', async () => {
  const env = await stageEnv()
  try {
    const doc = modernConversation('scheduled')
    doc.meta.base_instructions = { text: 'native base instructions' }
    const file = await writeModernRollout(env, 'rollout-scheduled.jsonl', doc)
    const configPath = path.join(env.homeDir, '.codex', 'config.toml')
    await fs.writeFile(configPath, prepareAttach('model_provider = "custom"\n', 4388, 'old').content)
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    ctx.sweep = true
    const first = await collect(provider.run(ctx))
    assert.equal(first.items.length, 1)
    assert.equal(value(first.items[0]).system_text, 'native base instructions')
    assert.equal(value(first.items[0]).tools, undefined)
    assert.match(await fs.readFile(configPath, 'utf8'), /^model_provider = "custom"\n/)
    assert.ok(entries.some((e) => e.message === 'codex.capture.route_released'))
    assert.equal((await collect(provider.run(ctx))).items.length, 0)
    assert.equal(entries.at(-1)?.fields?.files_read, 0)
    assert.equal(entries.at(-1)?.fields?.files_unchanged, 1)
    await fs.appendFile(file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'new turn' }] } }) + '\n')
    for await (const item of provider.run(ctx)) {
      if (item.type !== 'event') ctx.itemsFailed = (ctx.itemsFailed ?? 0) + 1
    }
    assert.equal((await collect(provider.run(ctx))).items.length, 1, 'a failed materialization is retried')
    assert.equal((await collect(provider.run(ctx))).items.length, 0)
    ctx.sweep = false
    assert.equal((await collect(provider.run(ctx))).items.length, 1, 'manual import bypasses fingerprints')
  } finally {
    await env.cleanup()
  }
})

test('an unreadable rollout warns once across an hour of sweeps, then imports when it recovers (#2070)', { skip: process.platform === 'win32' && 'chmod 0o000 does not make a file unreadable on win32' },  async () => {
  const env = await stageEnv()
  const file = await writeModernRollout(env, 'rollout-locked.jsonl', modernConversation('locked'))
  try {
    await fs.chmod(file, 0o000)
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    ctx.sweep = true
    const failed = () => entries.filter((e) => e.message === 'codex.backfill.rollout_read_failed')
    const scans = () => entries.filter((e) => e.message === 'codex.backfill.scan_complete')
    for (let minute = 0; minute < 60; minute++) {
      await assert.rejects(collect(provider.run(ctx)), /1 Codex rollout file/)
    }
    assert.equal(failed().length, 1, 'one warn for an hour of the same failure')
    assert.equal(failed()[0].level, 'warn')
    assert.equal(scans().length, 60)
    assert.ok(scans().every((e) => e.fields?.files_read_failing === 1), 'every sweep still counts the failing file')

    await fs.chmod(file, 0o644)
    const recovered = await collect(provider.run(ctx))
    assert.deepEqual(recovered.items.map((item) => value(item).session_id), ['locked'], 'recovery imports with no restart')
    assert.equal(entries.filter((e) => e.message === 'codex.backfill.rollout_read_recovered').length, 1)
    assert.equal(scans().at(-1)?.fields?.files_read_failing, 0)

    // An imported, unchanged file is skipped by its fingerprint before any
    // read, so it has to grow before it can fail again.
    await fs.appendFile(file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'new turn' }] } }) + '\n')
    await fs.chmod(file, 0o000)
    await assert.rejects(collect(provider.run(ctx)), /1 Codex rollout file/)
    assert.equal(failed().length, 2, 'a file that fails again after recovering warns again')
    await fs.rm(file)
    await collect(provider.run(ctx))
    await writeModernRollout(env, 'rollout-locked.jsonl', modernConversation('locked'))
    await fs.chmod(file, 0o000)
    await assert.rejects(collect(provider.run(ctx)), /1 Codex rollout file/)
    assert.equal(failed().length, 3, 'a departed file drops from the remembered failures')

    ctx.sweep = false
    await assert.rejects(collect(provider.run(ctx)), /1 Codex rollout file/)
    assert.equal(failed().length, 4, 'a manual import still warns on every run')
  } finally {
    await fs.chmod(file, 0o644).catch(() => {})
    await env.cleanup()
  }
})

test('the remembered read failures are capped, so many unreadable rollouts still warn a bounded number of times (#2070)', { skip: process.platform === 'win32' && 'chmod 0o000 does not make a file unreadable on win32' },  async () => {
  const env = await stageEnv()
  /** @type {string[]} */
  const files = []
  try {
    for (let i = 0; i < 300; i++) {
      const file = await writeModernRollout(env, `rollout-locked-${i}.jsonl`, modernConversation(`locked-${i}`))
      await fs.chmod(file, 0o000)
      files.push(file)
    }
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    ctx.sweep = true
    for (let minute = 0; minute < 3; minute++) await assert.rejects(collect(provider.run(ctx)), /300 Codex rollout file/)
    assert.equal(entries.filter((e) => e.message === 'codex.backfill.rollout_read_failed').length, 256)
    const scans = entries.filter((e) => e.message === 'codex.backfill.scan_complete')
    assert.ok(scans.every((e) => e.fields?.files_read_failing === 300), 'files past the cap are still counted')
  } finally {
    await Promise.all(files.map((file) => fs.chmod(file, 0o644).catch(() => {})))
    await env.cleanup()
  }
})

test('with on_join false the sweep records new sessions but not prior history', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, 'rollout-old.jsonl', modernConversation('old'))
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir, config: { backfill: { on_join: false } } })
    const fresh = modernConversation('fresh')
    const now = Date.now()
    fresh.items = fresh.items.map((item, i) => ({ ...item, timestamp: new Date(now + 1000 + i).toISOString() }))
    await writeModernRollout(env, 'rollout-fresh.jsonl', fresh)
    const { ctx } = runContext()
    ctx.sweep = true
    const swept = await collect(provider.run(ctx))
    // @ref LLP 0466#on-join [tests]: the sweep records without importing declined history
    assert.deepEqual(swept.items.map((item) => value(item).session_id), ['fresh'])
    ctx.sweep = false
    assert.equal((await collect(provider.run(ctx))).items.length, 2, 'manual import is not floored')
  } finally {
    await env.cleanup()
  }
})

test('scheduled capture waits for delayed usage before committing an active assistant response', async () => {
  const env = await stageEnv()
  try {
    const file = await writeModernRollout(env, 'rollout-active.jsonl', {
      meta: { id: 'active', originator: 'codex-tui' },
      items: [
        { type: 'event_msg', payload: { type: 'task_started' } },
        { type: 'turn_context', payload: { cwd: '/work/repo' } },
        { payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] } },
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx } = runContext()
    ctx.sweep = true
    assert.equal((await collect(provider.run(ctx))).items.length, 0)
    await fs.appendFile(file, JSON.stringify({ type: 'event_msg', payload: {
      type: 'token_count', info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 3 } },
    } }) + '\n')
    const { items } = await collect(provider.run(ctx))
    assert.equal(items.length, 1)
    const rows = await materialize(items[0])
    const attrs = typeof rows[0].attributes === 'string' ? JSON.parse(rows[0].attributes) : rows[0].attributes
    assert.equal(attrs.usage.input_tokens, 15)
    assert.equal(attrs.usage.output_tokens, 3)
    assert.equal((await collect(provider.run(ctx))).items.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('modern rollout projects into canonical ai_gateway_messages rows', async () => {
  const env = await stageEnv()
  try {
    const filePath = await writeModernRollout(env, '2026/05/25/rollout-1.jsonl', modernConversation('sess-1'))

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries: logs } = runContext()
    const { items } = await collect(provider.run(ctx))

    // One item per session, addressed to the projected-exchange materializer.
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    assert.equal(item.dataset, DATASET_NAME)
    assert.equal(item.kind, AI_GATEWAY_PROJECTED_EXCHANGE_KIND)
    assert.equal(item.provenance?.client_name, 'codex')
    assert.equal(item.provenance?.source_path, filePath)
    assert.equal(item.provenance?.native_id, 'sess-1')

    // Projection carries the bead-mandated conversation envelope.
    const exchange = value(item)
    assert.equal(exchange.provider, 'openai')
    assert.equal(exchange.conversation_id, 'sess-1')
    assert.equal(exchange.conversation_source, 'codex')
    assert.equal(exchange.client_name, 'codex')
    assert.equal(exchange.cwd, '/work/repo')
    assert.equal(exchange.client_version, '0.133.0')
    assert.equal(exchange.entrypoint, 'Codex Desktop')
    assert.equal(exchange.user_type, 'user')
    assert.equal(exchange.permission_mode, 'workspace-write')
    assert.equal(exchange.is_sidechain, false)
    assert.equal(exchange.model, 'gpt-5.5')
    assert.equal(exchange.conversation_started_at, '2026-05-25T19:56:38.942Z')

    // LLP 0032: repo identity promoted to first-class fields from session_meta.git
    // (git_remote ← repository_url, head_sha ← commit_hash). The clean URL passes
    // through redaction unchanged; the credential case is pinned by 'backfill
    // redacts credential userinfo …' below.
    assert.equal(exchange.git_remote, 'https://github.com/acme/repo.git')
    assert.equal(exchange.head_sha, 'abc123def')
    // repo_root stays null: the rollout cwd is NOT a verified git toplevel (may
    // be a repo subdir), so Codex File keys fall back to absolute rather than
    // mis-relativizing. @ref LLP 0032#codex-repo-root
    assert.equal(exchange.repo_root, undefined)

    // Codex provenance lives under attributes.codex, including identity_source.
    assert.equal(exchange.attributes.codex.identity_source, 'gateway_fallback')
    assert.equal(exchange.attributes.codex.git_origin_url, 'https://github.com/acme/repo.git')
    assert.equal(exchange.attributes.codex.git_commit, 'abc123def')
    assert.equal(exchange.attributes.codex.has_changes, true)
    assert.equal(exchange.attributes.codex.sandbox, 'workspace-write')
    assert.equal(exchange.attributes.codex.workspace, '/work/repo')
    assert.equal(exchange.attributes.codex.thread_source, 'user')
    assert.equal(exchange.attributes.codex.session_id, 'sess-1')

    // Lifecycle telemetry proves the intended path ran.
    const scanStart = logs.find((e) => e.message === 'codex.backfill.scan_started')
    const scanDone = logs.find((e) => e.message === 'codex.backfill.scan_complete')
    assert.ok(scanStart, 'scan_started log emitted')
    assert.equal(scanDone?.fields?.sessions_projected, 1)
    assert.equal(scanDone?.fields?.messages_projected, 4)

    // Materialize through the REAL gateway materializer.
    const rows = await materialize(item)
    // user(text) + assistant(tool_use) + tool(tool_result) + assistant(text) = 4 part rows.
    assert.equal(rows.length, 4)
    for (const row of rows) {
      assert.equal(row.conversation_id, 'sess-1')
      assert.equal(row.provider, 'openai')
      assert.equal(row.conversation_source, 'codex')
      assert.equal(row.client_name, 'codex')
      assert.equal(row.cwd, '/work/repo')
      // First-class repo-identity columns survive materialization (LLP 0032).
      // repo_root is null for Codex (no verified toplevel: see §codex-repo-root).
      assert.equal(row.git_remote, 'https://github.com/acme/repo.git')
      assert.equal(row.head_sha, 'abc123def')
      assert.equal(row.repo_root, undefined)
      const attributes = /** @type {any} */ (row.attributes)
      assert.equal(attributes.gateway.source, 'backfill')
      assert.equal(typeof attributes.gateway.source_path_hash, 'string')
      assert.equal(attributes.gateway.native_id, 'sess-1')
      // Provider-side identity_source survives materialization.
      assert.equal(attributes.codex.identity_source, 'gateway_fallback')
    }

    const userRow = rowsByRole(rows, 'user')[0]
    assert.equal(userRow.content_text, 'list the files')
    assert.equal(userRow.part_type, 'text')

    // function_call → tool_call part; function_call_output → tool_result.
    const toolRow = rows.find((r) => r.part_type === 'tool_call')
    assert.ok(toolRow, 'function_call became a tool_call part')
    assert.equal(toolRow.tool_name, 'shell')
    assert.equal(toolRow.tool_call_id, 'call-1')
    assert.deepEqual(toolRow.tool_args, { command: 'ls' })

    const resultRow = rows.find((r) => r.part_type === 'tool_result')
    assert.ok(resultRow, 'function_call_output became a tool_result part')
    assert.equal(resultRow.tool_result_for, 'call-1')
    assert.equal(resultRow.content_text, 'file-a\nfile-b')
    // Tool name is back-filled from the earlier call within the conversation.
    assert.equal(resultRow.tool_name, 'shell')
  } finally {
    await env.cleanup()
  }
})

// Codex 0.169 replaced `turn_context.sandbox_policy` with `permission_profile`
// and an optional `active_permission_profile` (#3197). Only the four labels
// `sandbox_policy.type` carried may come out; anything else stays unset.
test('a Codex 0.169+ permission profile fills permission_mode with a legacy sandbox label, or nothing', async () => {
  const managed = (/** @type {unknown} */ id) => ({
    type: 'managed',
    file_system: { entries: [{ path: '/secret/profile-path', access: 'write' }] },
    network: { enabled: false },
    ...(id === undefined ? {} : { active: id }),
  })
  /** @param {Record<string, unknown>} profile */
  const turn = (profile) => {
    const { active, ...permission_profile } = profile
    return {
      turn_id: 't-1', cwd: '/work/repo', model: 'gpt-5.5', permission_profile,
      ...(active === undefined ? {} : { active_permission_profile: active }),
    }
  }
  /** @type {Array<[string, Array<Record<string, unknown>>, string | undefined]>} */
  const cases = [
    // Before 0.169: exactly today's value.
    ['sandbox_policy only', [{ turn_id: 't-1', sandbox_policy: { type: 'workspace-write' } }], 'workspace-write'],
    ['sandbox_policy wins over a profile', [{ turn_id: 't-1', sandbox_policy: { type: 'read-only' }, permission_profile: { type: 'disabled' } }], 'read-only'],
    ['legacy sandbox string only', [{ turn_id: 't-1', sandbox: 'workspace-write' }], 'workspace-write'],
    ['legacy sandbox string beside an unmapped profile', [{ ...turn(managed({ id: 'my-team-profile' })), sandbox: 'read-only' }], 'read-only'],
    // Built-in active profile ids (inferred from the names).
    ['managed :workspace', [turn(managed({ id: ':workspace' }))], 'workspace-write'],
    ['managed :read-only', [turn(managed({ id: ':read-only' }))], 'read-only'],
    ['managed :danger-full-access', [turn(managed({ id: ':danger-full-access' }))], 'danger-full-access'],
    // Profile types Codex's own legacy label maps without file system entries.
    ['disabled', [turn({ type: 'disabled' })], 'danger-full-access'],
    ['external', [turn({ type: 'external', network: { enabled: true } })], 'external-sandbox'],
    // Everything else stays unset, never a raw string.
    ['managed, no active profile', [turn(managed(undefined))], undefined],
    ['managed, user-defined id', [turn(managed({ id: 'my-team-profile' }))], undefined],
    ['managed, user id extending a built-in', [turn(managed({ id: 'my-team-profile', extends: ':workspace' }))], undefined],
    ['unknown type', [turn({ type: 'sandboxed' })], undefined],
    ['unknown type, user-defined id', [turn({ type: 'sandboxed', active: { id: 'my-team-profile' } })], undefined],
    ['missing type', [turn({})], undefined],
    ['non-string type and id', [turn({ type: 7, active: { id: 42 } })], undefined],
    ['active profile not an object', [turn(managed(':workspace'))], undefined],
    ['profile not an object', [{ turn_id: 't-1', permission_profile: 'disabled', active_permission_profile: { id: 'x' } }], undefined],
    ['empty-string id and type', [turn({ type: '', active: { id: '' } })], undefined],
  ]
  for (const [name, turns, expected] of cases) {
    const env = await stageEnv()
    try {
      const doc = { ...modernConversation('sess-profile'), turns }
      await writeModernRollout(env, '2026/05/25/rollout-profile.jsonl', doc)
      const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
      const { items } = await collect(provider.run(runContext().ctx))
      assert.equal(items.length, 1, name)
      const item = items[0]
      assert.ok(item)
      const exchange = value(item)
      assert.equal(exchange.permission_mode, expected, name)
      assert.equal(exchange.attributes.codex.sandbox, expected, name)
      const rows = await materialize(item)
      assert.ok(rows.length > 0, name)
      for (const row of rows) assert.equal(row.permission_mode ?? undefined, expected, name)
      // Nothing else from the profile is kept: no file system entry, no id.
      const text = JSON.stringify([exchange, rows])
      assert.ok(!text.includes('/secret/profile-path'), name)
      assert.ok(!text.includes('my-team-profile'), name)
    } finally {
      await env.cleanup()
    }
  }
})

/**
 * Import one session of the given turns. Codex writes a turn's first messages
 * before its `turn_context`, and a second context after a compaction.
 *
 * @param {Array<{ model?: string, context?: Record<string, unknown>, startId?: boolean, contextId?: boolean | string, contextFirst?: boolean, marked?: boolean, open?: boolean }>} turns
 *   without `model` the turn has no context; `open` ends it before its context
 *   would come; `marked: false` leaves out its start, first message and end
 */
async function projectTurns(turns) {
  const env = await stageEnv()
  try {
    const items = turns.flatMap((turn, i) => {
      const timestamp = `2026-05-25T20:0${i}:00.000Z`
      const context = turn.model
        ? [{ type: 'turn_context', timestamp, payload: { ...(turn.contextId === false ? {} : { turn_id: turn.contextId || `t-${i}` }), cwd: '/work/repo', model: turn.model, ...turn.context } }]
        : []
      const say = (/** @type {string} */ role, /** @type {string} */ text) =>
        ({ timestamp, payload: { type: 'message', role, content: [{ type: 'input_text', text: `${i} ${text}` }] } })
      const event = (/** @type {Record<string, unknown>} */ payload) => ({ type: 'event_msg', timestamp, payload })
      const start = [event({ type: 'task_started', ...(turn.startId === false ? {} : { turn_id: `t-${i}` }) }), say('developer', 'before the context')]
      if (turn.open) return start
      if (turn.marked === false) return [...context, say('user', 'question'), say('assistant', 'answer')]
      return [
        ...(turn.contextFirst ? [...context, ...start] : [...start, ...context]), say('user', 'question'),
        ...(turn.contextFirst ? [] : context), say('assistant', 'answer'),
        event({ type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: i + 1 } } }),
        event({ type: 'task_complete', turn_id: `t-${i}` }),
      ]
    })
    await writeModernRollout(env, '2026/05/25/rollout-mixed.jsonl', { ...modernConversation('sess-mixed'), turns: [], items })
    const collected = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(runContext().ctx))
    assert.equal(collected.items.length, 1)
    return { exchange: value(collected.items[0]), rows: await materialize(collected.items[0]) }
  } finally {
    await env.cleanup()
  }
}

// A Codex session can change its model and its sandbox between turns (#3260).
// @ref LLP 0026#consequences [tests]: mixed-model sessions stay accurate
test('each message carries the model and the sandbox of its own turn', async () => {
  const turns = [
    { model: 'model-a', context: { sandbox_policy: { type: 'read-only' } }, sandbox: 'read-only' },
    { model: 'model-b', context: { permission_profile: { type: 'disabled' } }, sandbox: 'danger-full-access' },
    { model: 'model-b', context: { permission_profile: { type: 'managed' }, active_permission_profile: { id: ':workspace' } }, sandbox: 'workspace-write' },
    // No label exists for this one: empty, not the label of another turn.
    { model: 'model-b', context: { permission_profile: { type: 'managed' }, active_permission_profile: { id: 'my-team' } }, sandbox: undefined },
    { model: 'model-a', context: { sandbox_policy: { type: 'read-only' } }, sandbox: 'read-only' },
  ]
  const { exchange, rows } = await projectTurns(turns)
  assert.equal(exchange.model, undefined)
  assert.equal(exchange.permission_mode, undefined)
  assert.equal(rows.length, turns.length * 3)
  for (const row of rows) {
    const turn = turns[Number(String(row.content_text)[0])]
    const name = String(row.content_text)
    const attributes = /** @type {any} */ (row.attributes)
    assert.equal(row.model, turn.model, name)
    assert.equal(row.permission_mode ?? undefined, turn.sandbox, name)
    assert.equal(attributes.codex.sandbox, turn.sandbox, name)
    assert.equal(attributes.codex.identity_source, 'gateway_fallback', name)
    // Tokens count under the model that used them.
    assert.equal(attributes.usage?.output_tokens, row.role === 'assistant' ? turns.indexOf(turn) + 1 : undefined, name)
  }
  assert.ok(!JSON.stringify([exchange, rows]).includes('my-team'))

  // Only what changed leaves the exchange; a session without a change is as before.
  const modelOnly = (await projectTurns([turns[0], { ...turns[0], model: 'model-b' }])).exchange
  assert.equal(modelOnly.model, undefined)
  assert.equal(modelOnly.permission_mode, 'read-only')
  const unchanged = (await projectTurns([turns[0], turns[4]])).exchange
  assert.equal(unchanged.model, 'model-a')
  assert.equal(unchanged.permission_mode, 'read-only')
  for (const message of unchanged.messages) assert.ok(!('model' in message) && !('permission_mode' in message))
})

test('a turn without a context has no model or sandbox, never those of another turn', async () => {
  const a = { model: 'model-a', context: { sandbox_policy: { type: 'read-only' } } }
  const b = { model: 'model-b', context: { sandbox_policy: { type: 'danger-full-access' } } }
  const [A, B, none] = ['model-a read-only', 'model-b danger-full-access', 'none none']
  /** @type {Array<[string, Parameters<typeof projectTurns>[0], string[]]>} */
  const cases = [
    ['first turn', [{}, a], [none, A]],
    ['only turn', [{}], [none]],
    ['between two turns', [a, {}, b], [A, none, B]],
    ['between two equal turns', [a, {}, a], [A, none, A]],
    ['last turn', [a, {}], [A, none]],
    // Such a turn waits for the next import, since its folder is not known yet.
    ['file read before the context', [a, { open: true }], [A]],
    // An id on one side only still names the turn that is open.
    ['no id on the start', [a, { ...b, startId: false }], [A, B]],
    ['no id on the context', [a, { ...b, contextId: false }], [A, B]],
    ['no id on either', [a, { ...b, startId: false, contextId: false }], [A, B]],
    ['no starts', [{ ...a, marked: false }, { ...b, marked: false }], [A, B]],
    ['context ahead of the start', [{ ...a, contextFirst: true }, { ...b, contextFirst: true }], [A, B]],
  ]
  for (const [name, turns, expected] of cases) {
    const { rows } = await projectTurns(turns)
    assert.equal(rows.length, turns.reduce((sum, turn) => sum + (turn.open ? 0 : turn.marked === false ? 2 : 3), 0), name)
    for (const row of rows) {
      const want = expected[Number(String(row.content_text)[0])]
      const attributes = /** @type {any} */ (row.attributes)
      assert.equal(`${row.model ?? 'none'} ${row.permission_mode ?? 'none'}`, want, `${name}: ${row.content_text}`)
      assert.equal(attributes.codex.sandbox ?? 'none', want.split(' ')[1], `${name}: ${row.content_text}`)
    }
  }

  // A context that names another turn says nothing about the messages before it.
  const { rows } = await projectTurns([a, { ...b, contextId: 't-other' }])
  const conflict = rows.filter((row) => String(row.content_text).startsWith('1 '))
  assert.deepEqual(conflict.map((row) => row.model ?? 'none'), ['none', 'model-b', 'model-b'])
})

test('settings that would fill memory fail the file', async () => {
  const model = (/** @type {number} */ i) => `${i}`.repeat(1024 * 1024)
  await assert.rejects(projectTurns([0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ model: model(i) }))), /could not be captured.*settings index exceeds limit/)
})

// @ref LLP 0050 [tests]: capture-seam drop for backfill: a session whose
// recorded cwd is .hypignore-ignored is skipped before projecting or yielding
// any row, so `hyp backfill` never re-imports sessions ignored live (R1).
test('backfill skips a session whose cwd is .hypignore-ignored', async () => {
  const env = await stageEnv()
  try {
    // modernConversation stamps meta.cwd = '/work/repo'.
    await writeModernRollout(env, '2026/05/25/rollout-1.jsonl', modernConversation('sess-ignored'))

    const provider = createCodexBackfillProvider({
      homeDir: env.homeDir,
      resolver: ignoringResolver('/work/repo'),
    })
    const { ctx, entries: logs } = runContext()
    const { items } = await collect(provider.run(ctx))

    assert.equal(items.length, 0, 'no rows yielded for an ignored session')
    const drop = logs.find((e) => e.message === 'codex.backfill.usage_policy_drop')
    assert.ok(drop, 'expected a usage_policy_drop log entry')
    assert.equal(drop?.fields?.operation, 'usage_policy_drop')
    assert.equal(drop?.fields?.conversation_id, 'sess-ignored')
    assert.equal(drop?.fields?.governed_by, path.resolve('/work/repo/.hypignore'))
    const scanDone = logs.find((e) => e.message === 'codex.backfill.scan_complete')
    assert.equal(scanDone?.fields?.sessions_projected, 0)
    assert.equal(scanDone?.fields?.sessions_ignored, 1)
  } finally {
    await env.cleanup()
  }
})

test('backfill is unaffected when a different cwd is ignored', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/25/rollout-1.jsonl', modernConversation('sess-clean'))

    const provider = createCodexBackfillProvider({
      homeDir: env.homeDir,
      // Ignore an unrelated directory; the session's '/work/repo' is clean.
      resolver: ignoringResolver('/work/other'),
    })
    const { ctx } = runContext()
    const { items } = await collect(provider.run(ctx))

    assert.equal(items.length, 1, 'a non-ignored session still backfills')
    assert.equal(value(items[0]).conversation_id, 'sess-clean')
  } finally {
    await env.cleanup()
  }
})

test('a blank or relative rollout cwd never reaches the usage-policy gate', async () => {
  // The backfill reads whole rollout files and folds `turn_context`, so it cannot
  // delegate to the first-line reader - but it feeds `session.cwd` to the same
  // `.hypignore` gate, so it shares the reader's one `cwd` predicate. A plain
  // non-empty-string test would hand '   ' or '../elsewhere' to the matcher,
  // whose `path.resolve` then answers about whatever directory `hyp backfill`
  // was invoked from. "No usable cwd" must reach the gate as no cwd at all.
  // @ref LLP 0150#usable-cwd [tests]: blank-and-relative means no cwd at the
  // third site too, the one that cannot delegate
  for (const unusable of ['   ', '../elsewhere', 'repo/sub']) {
    const env = await stageEnv()
    try {
      const doc = modernConversation('sess-unusable')
      doc.meta.cwd = unusable
      // The `turn_context.cwd` fallback must not smuggle it back in either.
      doc.turns[0].cwd = unusable
      await writeModernRollout(env, '2026/05/25/rollout-1.jsonl', doc)

      /** @type {unknown[]} */
      const asked = []
      const provider = createCodexBackfillProvider({
        homeDir: env.homeDir,
        resolver: {
          resolve: (cwd) => {
            asked.push(cwd)
            return { class: 'full', governedBy: null, declared: null }
          },
          isIgnored: () => false,
        },
      })
      const { ctx } = runContext()
      const { items } = await collect(provider.run(ctx))

      assert.deepEqual(asked, [], `cwd ${JSON.stringify(unusable)} must never be resolved as a path`)
      assert.equal(items.length, 1, 'the session still backfills; only its cwd is unknown')
      assert.ok(!value(items[0]).cwd, 'the row records no cwd, not a bogus one')
    } finally {
      await env.cleanup()
    }
  }
})

test('token_count event folds per-turn usage (net of cache) onto the turn assistant message', async () => {
  const env = await stageEnv()
  try {
    // One turn: reasoning, assistant text, a tool call + its output, then the
    // turn's token_count event_msg. The per-turn delta is `last_token_usage`;
    // `total_token_usage` is the session's cumulative running total. They are
    // set to DIFFERENT (and deliberately larger) values here so a regression
    // that read the cumulative total (the multiply-count trap) would fail the
    // net-input assertion below instead of passing by coincidence.
    // @ref LLP 0035#per-turn
    const lastUsage = {
      input_tokens: 13761, // gross (includes the 9600 cached)
      cached_input_tokens: 9600,
      output_tokens: 484,
      reasoning_output_tokens: 189,
      total_tokens: 14245,
    }
    // Cumulative total (as if prior turns were folded in). NOT the stamped value.
    const cumulativeUsage = {
      input_tokens: 90000,
      cached_input_tokens: 50000,
      output_tokens: 4000,
      reasoning_output_tokens: 1200,
      total_tokens: 99999,
    }
    await writeModernRollout(env, '2026/06/23/rollout-usage.jsonl', {
      meta: { id: 'sess-usage', timestamp: '2026-06-23T00:00:00.000Z' },
      items: [
        { timestamp: '2026-06-23T00:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
        { timestamp: '2026-06-23T00:00:02.000Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] } },
        { timestamp: '2026-06-23T00:00:03.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'on it' }] } },
        { timestamp: '2026-06-23T00:00:04.000Z', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"command":"ls"}' } },
        { timestamp: '2026-06-23T00:00:05.000Z', payload: { type: 'function_call_output', call_id: 'c1', output: 'a' } },
        {
          type: 'event_msg',
          timestamp: '2026-06-23T00:00:06.000Z',
          payload: { type: 'token_count', info: { total_token_usage: cumulativeUsage, last_token_usage: lastUsage } },
        },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    const exchange = value(item)

    // The token_count marker does NOT add a message: user, reasoning, assistant
    // text, assistant tool_use, tool result = 5.
    assert.equal(exchange.messages.length, 5)

    // Usage lands on the LAST text/tool_use assistant message of the turn (the
    // function_call here), one carrier per response (same row Claude uses).
    // Derived from `last_token_usage` (NOT the cumulative `total_token_usage`):
    // NET of cache 13761 − 9600 = 4161; 4161 + 9600 + 484 == 14245 total. Were
    // the cumulative read instead, input would be 90000 − 50000 = 40000 here.
    // @ref LLP 0035#one-carrier @ref LLP 0035#per-turn
    const toolUseMsg = exchange.messages.find(
      (/** @type {any} */ m) => m.role === 'assistant' && m.content[0].type === 'tool_use'
    )
    assert.deepEqual(toolUseMsg.attributes, {
      usage: {
        input_tokens: 4161,
        cache_read_tokens: 9600,
        output_tokens: 484,
        reasoning_tokens: 189,
        total_tokens: 14245,
      },
    })

    // The earlier assistant text and the reasoning (thinking) message carry no usage.
    const textMsg = exchange.messages.find((/** @type {any} */ m) => m.role === 'assistant' && m.content[0].type === 'text')
    assert.equal(textMsg.attributes, undefined)
    const thinkingMsg = exchange.messages.find((/** @type {any} */ m) => m.content[0].type === 'thinking')
    assert.equal(thinkingMsg.attributes, undefined)

    // Usage survives materialization onto the assistant tool_call row.
    const rows = await materialize(item)
    const toolRow = rows.find((r) => r.part_type === 'tool_call' && r.role === 'assistant')
    assert.ok(toolRow)
    assert.deepEqual(/** @type {any} */ (toolRow.attributes).usage, {
      input_tokens: 4161,
      cache_read_tokens: 9600,
      output_tokens: 484,
      reasoning_tokens: 189,
      total_tokens: 14245,
    })
  } finally {
    await env.cleanup()
  }
})

for (const sweep of [false, true]) {
  for (const deliveryBeforeUsage of [false, true]) {
    test(`delivered assistant records are excluded from ${sweep ? 'scheduled capture' : 'manual import'} ${deliveryBeforeUsage ? 'before' : 'after'} usage`, async () => {
      const env = await stageEnv()
      try {
        const doc = modernConversation('sess-delivery')
        doc.meta.cli_version = '0.159.0'
        const started = { type: 'event_msg', payload: { type: 'task_started' } }
        const usage = { type: 'event_msg', payload: {
          type: 'token_count', info: { last_token_usage: {
            input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110,
          } },
        } }
        const complete = { type: 'event_msg', payload: { type: 'task_complete' } }
        const deliveries = [
          ['codex:code-mode-delivery:v1:complete', 'Here are the files.'],
          ['codex:code-mode-delivery:v1:incomplete:retained prefix',
            'The content of a confirmed assistant message is unavailable. Do not infer what was asked or authorized.'],
        ].map(([marker, text], index) => ({
          metadata: { delivered_assistant_message: marker, user_input_order: index + 1 },
          payload: {
            type: 'message', role: 'assistant', id: `nested-send-${index}`,
            content: [{ type: 'output_text', text }],
            internal_chat_message_metadata_passthrough: { turn_id: 't-1' },
          },
        }))
        const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
        await writeModernRollout(env, 'rollout-delivery.jsonl', {
          ...doc, items: [started, ...doc.items, usage, complete],
        })
        const baselineContext = runContext()
        baselineContext.ctx.sweep = sweep
        const baseline = await collect(provider.run(baselineContext.ctx))
        const expectedRows = await materialize(baseline.items[0])

        await writeModernRollout(env, 'rollout-delivery.jsonl', {
          ...doc, items: [started, ...doc.items,
            ...(deliveryBeforeUsage ? [...deliveries, usage] : [usage, ...deliveries]), complete],
        })
        const { ctx, entries } = runContext()
        ctx.sweep = sweep
        const { items } = await collect(provider.run(ctx))
        assert.equal(items.length, 1)
        const rows = await materialize(items[0])
        assert.deepEqual(rows, expectedRows, 'synthetic records must not change row identity, content or usage')
        const usageRows = rows.filter(row => /** @type {any} */ (row.attributes)?.usage)
        assert.equal(usageRows.length, 1)
        assert.equal(usageRows[0].content_text, 'Here are the files.')
        assert.equal(/** @type {any} */ (usageRows[0].attributes).usage.total_tokens, 110)
        assert.equal(entries.find(entry => entry.message === 'codex.backfill.session_projected')?.fields?.message_count, 4)
        // The drop must be visible to an operator, like every other drop on
        // this path. Two delivery records were filtered out of one session.
        assert.equal(entries.find(entry => entry.message === 'codex.backfill.scan_complete')?.fields?.delivery_evidence_skipped, 2)

        // Existing live rows already carry usage. Import must not add another
        // usage carrier under a nested send's distinct message/part id.
        const storage = {
          async discoverCachePartitions() { return [{ path: '/fixture', rowCount: expectedRows.length }] },
          async *readRows() { yield* expectedRows },
        }
        const materializer = aiGatewayBackfillMaterializer()
        assert.deepEqual(await materializer.materialize(items[0], /** @type {any} */ ({
          env: {}, log: captureLog().log, storage, runId: 'delivery-dedup', runToken: {},
        })), [])
      } finally {
        await env.cleanup()
      }
    })
  }
}

test('the send_message tool result survives the delivery filter that shares its metadata key', async () => {
  const env = await stageEnv()
  try {
    // Upstream shape, from openai/codex `rollout_reconstruction_tests.rs`
    // (`recorded_questions_share_queued_input_order_across_resume`): the
    // GENUINE `function_call_output` for a Code Mode send carries the delivered
    // text verbatim under the same `delivered_assistant_message` envelope key
    // the synthetic assistant record marks itself with. Keying the skip on that
    // field alone drops a real tool result.
    await writeModernRollout(env, 'rollout-delivery-output.jsonl', {
      meta: { id: 'sess-delivery-output', cli_version: '0.159.0' },
      items: [
        { payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ready?' }] } },
        { payload: { type: 'function_call', call_id: 'first', name: 'user_messaging_send_message', arguments: '{"text":"Continue?"}' } },
        {
          metadata: { delivered_assistant_message: 'Continue?' },
          payload: { type: 'function_call_output', call_id: 'first', output: 'Sent.' },
        },
        {
          metadata: { delivered_assistant_message: 'codex:code-mode-delivery:v1:complete', user_input_order: 1 },
          payload: {
            type: 'message', role: 'assistant', id: 'nested-send-0',
            content: [{ type: 'output_text', text: 'Continue?' }],
            internal_chat_message_metadata_passthrough: { turn_id: 't-1' },
          },
        },
        { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: {
          input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110,
        } } } },
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    const { items } = await collect(provider.run(ctx))
    const rows = await materialize(items[0])
    assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'tool'])
    assert.equal(rowsByRole(rows, 'tool')[0].content_text, 'Sent.')
    // The send's own call is still an eligible carrier, so skipping the
    // evidence record costs the turn its row but never its usage.
    const carriers = rows.filter(row => /** @type {any} */ (row.attributes)?.usage)
    assert.equal(carriers.length, 1)
    assert.equal(carriers[0].role, 'assistant')
    assert.equal(/** @type {any} */ (carriers[0].attributes).usage.total_tokens, 110)
    assert.equal(entries.find(entry => entry.message === 'codex.backfill.scan_complete')?.fields?.delivery_evidence_skipped, 1)
  } finally {
    await env.cleanup()
  }
})

test('ordinary assistant messages keep their text when delivery metadata is absent or null', async () => {
  const env = await stageEnv()
  try {
    const text = 'The content of a confirmed assistant message is unavailable. Do not infer what was asked or authorized.'
    const metadata = [undefined, null, {}, { user_input_order: 1 }, { delivered_assistant_message: null },
      // Not a `codex:code-mode-delivery:v1:` marker, so not delivery evidence.
      { delivered_assistant_message: text }]
    await writeModernRollout(env, 'rollout-unmarked.jsonl', {
      meta: { id: 'sess-unmarked' },
      items: metadata.map((metadata, index) => ({
        metadata,
        payload: { type: 'message', role: 'assistant', id: `ordinary-${index}`, content: [{ type: 'output_text', text }] },
      })),
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    const rows = await materialize(items[0])
    assert.equal(rows.length, metadata.length)
    assert.ok(rows.every(row => row.content_text === text))
  } finally {
    await env.cleanup()
  }
})

test('multi-turn token_count: each turn stamps its own per-turn delta on its own last assistant row', async () => {
  const env = await stageEnv()
  try {
    // Three turns in one session, each closed by a token_count marker. The
    // turnStartIndex advance is what stops a later turn's usage from being
    // stamped onto (or summed into) an earlier turn's row. Each token_count
    // carries a distinct per-turn `last_token_usage` delta and a cumulative
    // `total_token_usage` running total; the projector must read the delta.
    // @ref LLP 0035#per-turn @ref LLP 0035#one-carrier
    const turn1Delta = { input_tokens: 13761, cached_input_tokens: 9600, output_tokens: 484, reasoning_output_tokens: 189, total_tokens: 14245 }
    const turn2Delta = { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 5200 }
    const turn3Delta = { input_tokens: 7000, cached_input_tokens: 2000, output_tokens: 300, reasoning_output_tokens: 80, total_tokens: 7600 }
    // Cumulative running totals (what `total_token_usage` actually carries).
    // Set so that reading them instead of the delta would yield wrong numbers:
    // e.g. turn 2 cumulative net input is 18761 − 10600 = 8161, never 4000.
    const turn1Total = turn1Delta
    const turn2Total = { input_tokens: 18761, cached_input_tokens: 10600, output_tokens: 684, reasoning_output_tokens: 239, total_tokens: 19445 }
    const turn3Total = { input_tokens: 25761, cached_input_tokens: 12600, output_tokens: 984, reasoning_output_tokens: 319, total_tokens: 27045 }

    await writeModernRollout(env, '2026/06/24/rollout-multiturn.jsonl', {
      meta: { id: 'sess-multi', timestamp: '2026-06-24T00:00:00.000Z' },
      items: [
        // Turn 1: reasoning + assistant text + a tool call; last eligible = tool_use.
        { timestamp: '2026-06-24T00:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn one' }] } },
        { timestamp: '2026-06-24T00:00:02.000Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking 1' }] } },
        { timestamp: '2026-06-24T00:00:03.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'on it' }] } },
        { timestamp: '2026-06-24T00:00:04.000Z', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"command":"ls"}' } },
        { timestamp: '2026-06-24T00:00:05.000Z', payload: { type: 'function_call_output', call_id: 'c1', output: 'a' } },
        { type: 'event_msg', timestamp: '2026-06-24T00:00:06.000Z', payload: { type: 'token_count', info: { total_token_usage: turn1Total, last_token_usage: turn1Delta } } },
        // A non-token_count event_msg must be skipped entirely (no row, no usage).
        { type: 'event_msg', timestamp: '2026-06-24T00:00:07.000Z', payload: { type: 'agent_reasoning', text: 'internal note' } },
        // Turn 2: a single assistant text reply; last eligible = that text.
        { timestamp: '2026-06-24T00:00:08.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn two' }] } },
        { timestamp: '2026-06-24T00:00:09.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'final answer' }] } },
        { type: 'event_msg', timestamp: '2026-06-24T00:00:10.000Z', payload: { type: 'token_count', info: { total_token_usage: turn2Total, last_token_usage: turn2Delta } } },
        // Turn 3: reasoning ONLY (no text/tool_use assistant in range), so its
        // usage is DROPPED rather than mis-attributed to an earlier turn's row.
        { timestamp: '2026-06-24T00:00:11.000Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking 3' }] } },
        { type: 'event_msg', timestamp: '2026-06-24T00:00:12.000Z', payload: { type: 'token_count', info: { total_token_usage: turn3Total, last_token_usage: turn3Delta } } },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    const exchange = value(item)

    // Messages: u1, think1, asst"on it", tool_use, tool_result, u2,
    // asst"final answer", think3 = 8. The three token_count markers and the
    // stray agent_reasoning event_msg add no messages.
    assert.equal(exchange.messages.length, 8)

    const findMsg = (/** @type {(m: any) => boolean} */ pred) => exchange.messages.find(pred)

    // Turn 1's usage rides its tool_use (last eligible), net of cache.
    const turn1Carrier = findMsg((m) => m.role === 'assistant' && m.content[0].type === 'tool_use')
    assert.deepEqual(turn1Carrier.attributes, {
      usage: { input_tokens: 4161, cache_read_tokens: 9600, output_tokens: 484, reasoning_tokens: 189, total_tokens: 14245 },
    })

    // Turn 2's usage rides its own text reply: its own delta, NOT turn 1's and
    // NOT the cumulative total (which would give input 8161, output 684).
    const turn2Carrier = findMsg((m) => m.role === 'assistant' && m.content[0].type === 'text' && m.content[0].text === 'final answer')
    assert.deepEqual(turn2Carrier.attributes, {
      usage: { input_tokens: 4000, cache_read_tokens: 1000, output_tokens: 200, reasoning_tokens: 50, total_tokens: 5200 },
    })

    // Turn 1's earlier text ("on it") and both reasoning messages carry NO usage.
    // Crucially, turn 1's carrier was NOT overwritten by turn 2 or turn 3 (asserted
    // above), and turn 3's dropped usage never leaked onto an earlier row.
    const turn1Text = findMsg((m) => m.role === 'assistant' && m.content[0].type === 'text' && m.content[0].text === 'on it')
    assert.equal(turn1Text.attributes, undefined)
    for (const m of exchange.messages.filter((/** @type {any} */ x) => x.content[0].type === 'thinking')) {
      assert.equal(m.attributes, undefined)
    }

    // No row anywhere carries turn 3's delta (it was dropped, not mis-stamped).
    const stamped = exchange.messages.filter((/** @type {any} */ m) => m.attributes?.usage)
    assert.equal(stamped.length, 2, 'exactly two carrier rows - turns 1 and 2')
    for (const m of stamped) {
      assert.notEqual(/** @type {any} */ (m.attributes).usage.total_tokens, 7600, 'turn 3 usage never stamped')
    }

    // Survives materialization: exactly two assistant rows carry usage.
    const rows = await materialize(item)
    const usageRows = rows.filter((r) => /** @type {any} */ (r.attributes)?.usage)
    assert.equal(usageRows.length, 2)
  } finally {
    await env.cleanup()
  }
})

test('backfill redacts credential userinfo from the git remote (LLP 0032)', async () => {
  const env = await stageEnv()
  try {
    // A token-bearing HTTPS remote, exactly as `gh`/CI writes into remote.origin.url.
    await writeModernRollout(env, '2026/05/27/rollout-cred.jsonl', modernConversation('sess-cred', {
      git: {
        commit_hash: 'abc123def',
        repository_url: 'https://x-access-token:ghp_SUPERSECRET@github.com/acme/repo.git',
        dirty: true,
      },
    }))

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx } = runContext()
    const { items } = await collect(provider.run(ctx))
    const item = items[0]
    assert.ok(item)

    const exchange = value(item)
    // The token is stripped at ingress: neither the first-class column nor the
    // provenance mirror ever holds the secret; the owner/repo is preserved.
    assert.equal(exchange.git_remote, 'https://github.com/acme/repo.git')
    assert.equal(exchange.attributes.codex.git_origin_url, 'https://github.com/acme/repo.git')
    assert.ok(!JSON.stringify(exchange).includes('ghp_SUPERSECRET'), 'no token anywhere in the projected exchange')

    const rows = await materialize(item)
    for (const row of rows) {
      assert.equal(row.git_remote, 'https://github.com/acme/repo.git')
      assert.ok(!JSON.stringify(row).includes('ghp_SUPERSECRET'), 'no token anywhere in a materialized row')
    }
  } finally {
    await env.cleanup()
  }
})

test('a subagent rollout partitions on session_meta.session_id, with the thread in conversation_id', async () => {
  // Issue #453: `hyp session ignore` and the live projector both key on the
  // session CONTAINER, so backfill has to agree about which identifier that is.
  // A subagent rollout records the root's `session_meta.session_id` beside its
  // own thread id; taking the thread as the partition key would file a
  // backfilled subagent turn under a different session from the live rows for
  // the very same turn, and would disagree with the identifier the opt-out
  // verb names.
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/26/rollout-subagent.jsonl', {
      meta: {
        id: 'thread-subagent',
        session_id: 'session-root',
        timestamp: '2026-05-26T10:00:00.000Z',
        cwd: '/work/sub',
        thread_source: 'subagent',
        parent_thread_id: 'thread-root',
      },
      items: [
        {
          timestamp: '2026-05-26T10:00:01.000Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'subagent turn' }] },
        },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    const exchange = value(item)
    assert.equal(exchange.session_id, 'session-root', 'the partition key is the container')
    assert.equal(exchange.conversation_id, 'thread-subagent', 'the thread stays the thread')
    assert.equal(exchange.attributes.codex.session_id, 'session-root')
    assert.equal(exchange.attributes.codex.thread_id, 'thread-subagent')

    const rows = await materialize(item)
    for (const row of rows) {
      assert.equal(row.session_id, 'session-root')
      assert.equal(row.conversation_id, 'thread-subagent')
    }
  } finally {
    await env.cleanup()
  }
})

test('a rollout with no session_meta.session_id keeps the thread as its partition key', async () => {
  // The pre-field rollouts. Nothing on disk records a container, so the thread
  // id is all the partition key can be - which is exactly why the CLI resolver
  // refuses on these rather than claiming an opt-out it cannot key. Codex's own
  // deserializer back-fills `session_id` from `id` here, so this case is
  // indistinguishable from a root thread through a struct-shaped read; the raw
  // JSONL is what tells them apart.
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/26/rollout-legacy.jsonl', {
      meta: { id: 'thread-only', timestamp: '2026-05-26T10:00:00.000Z', cwd: '/work/repo' },
      items: [
        {
          timestamp: '2026-05-26T10:00:01.000Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'legacy turn' }] },
        },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    const exchange = value(items[0])
    assert.equal(exchange.session_id, 'thread-only')
    assert.equal(exchange.conversation_id, 'thread-only')
    assert.equal(
      exchange.attributes.codex.thread_id,
      undefined,
      'no divergence to report when the file records none'
    )
  } finally {
    await env.cleanup()
  }
})

test('native ids are preserved verbatim; sidechain inferred from thread_source', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/26/rollout-native.jsonl', {
      meta: {
        id: 'sess-native',
        timestamp: '2026-05-26T10:00:00.000Z',
        cwd: '/work/sub',
        thread_source: 'subagent',
        parent_thread_id: 'thread-parent-1',
        cli_version: '0.133.0',
      },
      items: [
        {
          timestamp: '2026-05-26T10:00:01.000Z',
          payload: { type: 'message', id: 'msg-user-1', role: 'user', content: [{ type: 'input_text', text: 'native id user' }] },
        },
        {
          timestamp: '2026-05-26T10:00:02.000Z',
          payload: { type: 'message', id: 'msg-asst-1', role: 'assistant', content: [{ type: 'output_text', text: 'native id assistant' }] },
        },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    const exchange = value(item)

    // Native ids → message_id verbatim and identity_source 'native'.
    assert.equal(exchange.messages[0].message_id, 'msg-user-1')
    assert.equal(exchange.messages[1].message_id, 'msg-asst-1')
    assert.equal(exchange.attributes.codex.identity_source, 'native')
    // thread_source = subagent → sidechain signal.
    assert.equal(exchange.is_sidechain, true)
    assert.equal(exchange.user_type, 'subagent')
    // parent_thread_id from session_meta → subagent lineage column.
    assert.equal(exchange.parent_thread_id, 'thread-parent-1')

    const rows = await materialize(item)
    const userRow = rowsByRole(rows, 'user')[0]
    assert.equal(userRow.message_id, 'msg-user-1')
    assert.equal(userRow.is_sidechain, true)
    assert.equal(userRow.parent_thread_id, 'thread-parent-1')
    // Native identity → gateway does NOT stamp a fallback identity_source.
    const attributes = /** @type {any} */ (userRow.attributes)
    assert.equal(attributes.gateway.identity_source, undefined)
    assert.equal(attributes.codex.identity_source, 'native')
  } finally {
    await env.cleanup()
  }
})

test('sessions are grouped one-per-file across nested date partitions', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/25/rollout-a.jsonl', modernConversation('sess-a'))
    await writeModernRollout(env, '2026/05/27/rollout-b.jsonl', {
      meta: { id: 'sess-b', timestamp: '2026-05-27T08:00:00.000Z' },
      items: [
        {
          timestamp: '2026-05-27T08:00:01.000Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'just one turn' }] },
        },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 2)

    const byId = new Map(items.map((i) => [value(i).conversation_id, i]))
    assert.deepEqual([...byId.keys()].sort(), ['sess-a', 'sess-b'])
    const itemA = byId.get('sess-a')
    const itemB = byId.get('sess-b')
    assert.ok(itemA)
    assert.ok(itemB)
    assert.equal(value(itemA).messages.length, 4)
    assert.equal(value(itemB).messages.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('legacy single-document rollouts parse version-defensively', async () => {
  const env = await stageEnv()
  try {
    const filePath = await writeLegacyRollout(env, 'rollout-2025-06-19-legacy.json', {
      session: { id: 'legacy-1', timestamp: '2025-06-19T17:01:23.018Z', instructions: '' },
      items: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'legacy hello' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'legacy hi' }] },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    assert.equal(item.provenance?.source_path, filePath)
    const exchange = value(item)
    assert.equal(exchange.conversation_id, 'legacy-1')
    assert.equal(exchange.provider, 'openai')
    assert.equal(exchange.conversation_source, 'codex')
    assert.equal(exchange.messages.length, 2)

    const rows = await materialize(item)
    assert.equal(rows.length, 2)
    assert.equal(rowsByRole(rows, 'user')[0].content_text, 'legacy hello')
  } finally {
    await env.cleanup()
  }
})

test('app/browser storage is flagged via unsupported_location, never parsed', async () => {
  const env = await stageEnv()
  try {
    // Stage a path-faithful ChatGPT desktop app container under the temp home.
    const appDir = path.join(env.homeDir, 'Library', 'Application Support', 'ChatGPT')
    await fs.mkdir(appDir, { recursive: true })
    await fs.writeFile(path.join(appDir, 'leveldb.ldb'), 'opaque', 'utf8')
    // And a real session so the run still produces canonical rows.
    await writeModernRollout(env, '2026/05/25/rollout-a.jsonl', modernConversation('sess-a'))

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries: logs } = runContext()
    const { items, events } = await collect(provider.run(ctx))

    const unsupported = events.filter((e) => e.event === 'unsupported_location')
    assert.equal(unsupported.length, 1, 'one unsupported_location event')
    assert.equal(unsupported[0].attributes?.location_kind, 'chatgpt_desktop_app')
    assert.equal(unsupported[0].attributes?.client_name, 'codex')

    const logged = logs.find((e) => e.message === 'codex.backfill.unsupported_location')
    assert.ok(logged, 'unsupported_location logged')
    assert.equal(logged?.fields?.status, 'skipped')

    // The app storage is NOT parsed, but the real session still imports.
    assert.equal(items.length, 1)
    assert.equal(value(items[0]).conversation_id, 'sess-a')
  } finally {
    await env.cleanup()
  }
})

test('encrypted reasoning is never projected; only plaintext summary is kept', async () => {
  const env = await stageEnv()
  try {
    const secret = 'ENCRYPTED-REASONING-MUST-NOT-LEAK'
    await writeModernRollout(env, '2026/05/25/rollout-reason.jsonl', {
      meta: { id: 'sess-r', timestamp: '2026-05-25T12:00:00.000Z' },
      items: [
        {
          timestamp: '2026-05-25T12:00:01.000Z',
          payload: {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Considering the options' }],
            encrypted_content: secret,
          },
        },
        {
          // Encrypted-only reasoning yields no projectable content.
          timestamp: '2026-05-25T12:00:02.000Z',
          payload: { type: 'reasoning', summary: [], encrypted_content: secret },
        },
        {
          timestamp: '2026-05-25T12:00:03.000Z',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
        },
      ],
    })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    const exchange = value(item)
    // reasoning(with summary) + assistant message = 2 messages; the empty one is dropped.
    assert.equal(exchange.messages.length, 2)
    assert.ok(!JSON.stringify(exchange).includes(secret), 'encrypted_content not copied anywhere')

    const rows = await materialize(item)
    const reasoningRow = rows.find((r) => r.part_type === 'reasoning')
    assert.ok(reasoningRow, 'reasoning summary became a reasoning part')
    assert.equal(reasoningRow.content_text, 'Considering the options')
    assert.ok(!JSON.stringify(rows).includes(secret), 'encrypted_content absent from rows')
  } finally {
    await env.cleanup()
  }
})

test('compacted checkpoints preserve summary identity, chronology and usage across imports', async () => {
  const env = await stageEnv()
  try {
    const summary = {
      type: 'message', id: 'msg-summary', role: 'user',
      content: [{ type: 'input_text', text: 'Decision changed: use the local cache.' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['compaction.summary'], create_time: 1779667203 },
    }
    const tokenCount = { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10 } } }
    await writeModernRollout(env, 'rollout-compact.jsonl', {
      meta: { id: 'thread-compact', session_id: 'session-compact', cwd: '/work/repo', timestamp: '2026-05-25T00:00:00.000Z' },
      items: [
        { timestamp: '2026-05-25T00:00:01.000Z', payload: { type: 'message', id: 'before', role: 'assistant', content: 'Earlier decision' } },
        { type: 'event_msg', payload: tokenCount },
        {
          type: 'compacted', timestamp: '2026-05-25T00:00:03.000Z',
          payload: {
            message: summary.content[0].text,
            replacement_history: [{ type: 'message', role: 'user', content: 'Retained prompt, not a summary' }, summary],
            compaction_response_id: 'resp-compact', window_number: 2, window_id: 'window-2',
            latest_token_usage_record: { last_token_usage: { output_tokens: 9999 } },
          },
        },
        // Recomputed usage after compaction must not re-bill the previous turn.
        { type: 'event_msg', payload: tokenCount },
        { timestamp: '2026-05-25T00:00:04.000Z', payload: summary },
        { timestamp: '2026-05-25T00:00:05.000Z', payload: { type: 'message', id: 'after-user', role: 'user', content: 'Continue' } },
        { timestamp: '2026-05-25T00:00:06.000Z', payload: { type: 'message', id: 'after', role: 'assistant', content: 'Using the local cache' } },
        { type: 'event_msg', payload: tokenCount },
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const first = await collect(provider.run(runContext().ctx))
    const second = await collect(provider.run(runContext().ctx))
    const rows = await materialize(first.items[0])
    assert.deepEqual(await materialize(second.items[0]), rows)
    assert.deepEqual(rows.map((r) => r.message_id), ['before', 'msg-summary', 'after-user', 'after'])
    const compact = rows[1]
    assert.equal(compact.content_text, summary.content[0].text)
    assert.equal(compact.is_compact_summary, true)
    assert.equal(compact.provider_type, 'compacted')
    assert.equal(compact.provider_subtype, 'compaction.summary')
    assert.equal(compact.session_id, 'session-compact')
    assert.equal(compact.conversation_id, 'thread-compact')
    assert.equal(compact.message_created_at, '2026-05-25T00:00:03.000Z')
    assert.deepEqual(compact.compact_metadata, { compaction_response_id: 'resp-compact', window_number: 2, window_id: 'window-2' })
    assert.deepEqual(/** @type {any} */ (compact.attributes).codex.content_item_kinds, ['compaction.summary'])
    assert.deepEqual(rows[2].previous_message_id, ['msg-summary'])
    assert.equal(/** @type {any} */ (compact.attributes)?.usage, undefined)
    assert.equal(rows.filter((r) => /** @type {any} */ (r.attributes)?.usage).length, 2)
    assert.equal(/** @type {any} */ (rows[3].attributes).usage.input_tokens, 40)
    assert.ok(!JSON.stringify(rows).includes('Retained prompt'))

    const projector = createCodexExchangeProjector({ resolver: createUsagePolicyResolver({ existsSync: () => false }) })
    const live = createAiGatewayMessageProjector({ gatewayId: 'gw-test', projectors: [{ ...projector, _seq: 0 }] })
    const liveRows = await live.projectExchange(/** @type {any} */ ({
      path: '/v1/responses', provider: 'openai',
      request_headers: JSON.stringify({ 'x-codex-turn-metadata': JSON.stringify({ session_id: 'session-compact', thread_id: 'thread-compact' }) }),
      request_body: JSON.stringify({ input: [summary] }),
    }))
    assert.equal(liveRows[0].part_id, compact.part_id, 'live and backfill converge on the native summary part')
    assert.equal(liveRows[0].session_id, compact.session_id)
    assert.equal(liveRows[0].conversation_id, compact.conversation_id)
    assert.deepEqual(/** @type {any} */ (liveRows[0].attributes).codex.content_item_kinds, ['compaction.summary'])

    const ignored = createCodexBackfillProvider({ homeDir: env.homeDir, resolver: ignoringResolver('/work/repo') })
    assert.equal((await collect(ignored.run(runContext().ctx))).items.length, 0)
    const windowed = await collect(provider.run(runContext({ since: '2026-05-25T00:00:03.000Z', until: '2026-05-25T00:00:03.000Z' }).ctx))
    assert.equal((await materialize(windowed.items[0]))[0].message_id, 'msg-summary')
  } finally {
    await env.cleanup()
  }
})

test('a checkpoint inside a turn closes it, so a later token_count bills nothing before it', async () => {
  const env = await stageEnv()
  try {
    const tokenCount = { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } }
    await writeModernRollout(env, 'rollout-midturn-compact.jsonl', {
      meta: { id: 'thread-midturn-compact' },
      items: [
        { timestamp: '2026-05-25T00:00:01.000Z', payload: { type: 'message', id: 'before', role: 'assistant', content: 'Earlier answer' } },
        { type: 'compacted', timestamp: '2026-05-25T00:00:02.000Z', payload: { message: '' } },
        { type: 'event_msg', payload: tokenCount },
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const rows = await materialize((await collect(provider.run(runContext().ctx))).items[0])
    assert.deepEqual(rows.map((r) => r.message_id), ['before'])
    assert.equal(/** @type {any} */ (rows[0].attributes)?.usage, undefined)
  } finally {
    await env.cleanup()
  }
})

// @ref LLP 0619#backfill [tests]: the call's token_usage_record becomes one row, once, at the checkpoint
test('a remote compaction bills its recorded usage to one row of its own, live and backfill alike', async () => {
  const env = await stageEnv()
  try {
    const record = (/** @type {string} */ responseId, /** @type {number} */ input) => ({
      type: 'token_usage_record',
      payload: {
        thread_id: 'thread-v2', turn_id: 'turn-1', response_id: responseId,
        usage: { input_tokens: input, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: input + 50 },
      },
    })
    const tokenCount = (/** @type {number} */ input) => ({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 10 } } } })
    await writeModernRollout(env, 'rollout-compact-v2.jsonl', {
      meta: { id: 'thread-v2', session_id: 'session-v2', cwd: '/work/repo', timestamp: '2026-05-25T00:00:00.000Z' },
      items: [
        { timestamp: '2026-05-25T00:00:01.000Z', payload: { type: 'message', id: 'before', role: 'assistant', content: 'Earlier answer' } },
        // A normal turn's own record is not a compaction and adds nothing.
        record('resp-turn', 100),
        tokenCount(100),
        record('resp-cmp', 1000),
        { type: 'compacted', timestamp: '2026-05-25T00:00:02.000Z', payload: { message: '', compaction_response_id: 'resp-cmp' } },
        // The recompute after the checkpoint bills nothing.
        tokenCount(5000),
        // A checkpoint whose id matches no record gets no row.
        record('resp-other', 7),
        { type: 'compacted', timestamp: '2026-05-25T00:00:03.000Z', payload: { message: '', compaction_response_id: 'resp-mismatch' } },
        { timestamp: '2026-05-25T00:00:04.000Z', payload: { type: 'message', id: 'after-user', role: 'user', content: 'Continue' } },
        { timestamp: '2026-05-25T00:00:05.000Z', payload: { type: 'message', id: 'after', role: 'assistant', content: 'Next answer' } },
        tokenCount(200),
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const first = await collect(provider.run(runContext().ctx))
    const rows = await materialize(first.items[0])
    const second = await collect(provider.run(runContext().ctx))
    assert.deepEqual(await materialize(second.items[0]), rows, 'a repeated import adds nothing')
    assert.deepEqual(rows.map((r) => r.message_id), ['before', 'resp-cmp', 'after-user', 'after'])

    const row = /** @type {any} */ (rows[1])
    assert.equal(row.role, 'system')
    assert.equal(row.part_type, 'status')
    assert.equal(row.content_text ?? null, null)
    assert.equal(row.provider_subtype, 'compaction.usage')
    assert.notEqual(row.is_compact_summary, true)
    assert.equal(row.message_created_at, '2026-05-25T00:00:02.000Z')
    assert.deepEqual(row.attributes.usage, { input_tokens: 400, cache_read_tokens: 600, output_tokens: 50, reasoning_tokens: 0, total_tokens: 1050 })
    for (const key of ['session_id', 'conversation_id', 'cwd', 'client_name']) {
      assert.equal(row[key], rows[0][key], `${key} matches the session`)
    }
    assert.equal(rows[0].identity_source ?? null, rows[3].identity_source ?? null)

    // The session total includes the compaction, and only once.
    const totals = { input: 0, output: 0 }
    for (const r of withUsageColumns(rows.map((r) => ({ ...r })))) {
      totals.input += Number(r.input_tokens) || 0
      totals.output += Number(r.output_tokens) || 0
    }
    assert.deepEqual(totals, { input: 100 + 400 + 200, output: 10 + 50 + 10 })

    const projector = createCodexExchangeProjector({ resolver: createUsagePolicyResolver({ existsSync: () => false }) })
    const live = createAiGatewayMessageProjector({ gatewayId: 'gw-test', projectors: [{ ...projector, _seq: 0 }] })
    const liveRows = await live.projectExchange(/** @type {any} */ ({
      path: '/v1/responses', provider: 'openai',
      request_headers: JSON.stringify({ 'x-codex-turn-metadata': JSON.stringify({ session_id: 'session-v2', thread_id: 'thread-v2' }) }),
      request_body: JSON.stringify({ input: [{ type: 'compaction_trigger' }] }),
      response_body: JSON.stringify({ id: 'resp-cmp', output: [{ type: 'compaction', encrypted_content: 'opaque-state' }], usage: { input_tokens: 1000, output_tokens: 50 } }),
    }))
    const liveUsage = /** @type {any} */ (liveRows.find((r) => /** @type {any} */ (r.attributes)?.usage))
    assert.equal(liveUsage.part_id, row.part_id, 'live and backfill settle to one row')
    assert.equal(liveUsage.session_id, row.session_id)
    assert.equal(liveUsage.conversation_id, row.conversation_id)

    const ignored = createCodexBackfillProvider({ homeDir: env.homeDir, resolver: ignoringResolver('/work/repo') })
    assert.equal((await collect(ignored.run(runContext().ctx))).items.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('legacy compacted plaintext and its later input replay share fallback identity', async () => {
  const env = await stageEnv()
  try {
    // Codex's compact/summary_prefix.md, also used before content_item_kinds.
    const text = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\nUse the revised decision.'
    await writeModernRollout(env, 'rollout-legacy-compact.jsonl', {
      meta: { id: 'legacy-compact' },
      items: [
        { type: 'compacted', timestamp: '2026-05-25T00:00:01.000Z', payload: { message: text } },
        { timestamp: '2026-05-25T00:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
      ],
    })
    const { items } = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(runContext().ctx))
    const rows = await materialize(items[0])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].content_text, text)
    assert.equal(rows[0].is_compact_summary, true)
    assert.equal(rows[0].message_created_at, '2026-05-25T00:00:01.000Z')
  } finally {
    await env.cleanup()
  }
})

test('empty and opaque compaction checkpoints do not import retained history or reasoning as summaries', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, 'rollout-opaque-compact.jsonl', {
      meta: { id: 'opaque-compact' },
      items: [
        { type: 'compacted', payload: { message: '', replacement_history: [{ type: 'message', role: 'user', content: 'Old summary', internal_chat_message_metadata_passthrough: { content_item_kinds: ['compaction.summary'] } }, { type: 'compaction', id: 'cmp-1', encrypted_content: 'opaque-state' }] } },
        { type: 'compacted', payload: { message: '   ' } },
        { type: 'compacted', payload: { message: { text: 'Unsupported wrapper' } } },
        { payload: { type: 'compaction', id: 'cmp-2', encrypted_content: 'opaque-state', content: 'Unsupported plaintext' } },
        { payload: { type: 'compaction_summary', encrypted_content: 'opaque-state' } },
        { payload: { type: 'context_compaction', encrypted_content: 'opaque-state' } },
        { payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Reasoning summary' }] } },
      ],
    })
    const { items } = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(runContext().ctx))
    const rows = await materialize(items[0])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].part_type, 'reasoning')
    assert.equal(rows[0].is_compact_summary, undefined)
    assert.ok(!JSON.stringify(rows).includes('opaque-state'))
  } finally {
    await env.cleanup()
  }
})

test('since bound filters out items older than the window', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/10/rollout-win.jsonl', {
      meta: { id: 'sess-win', timestamp: '2026-05-01T00:00:00.000Z' },
      items: [
        {
          timestamp: '2026-05-01T00:00:00.000Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old turn' }] },
        },
        {
          timestamp: '2026-05-10T00:00:00.000Z',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'new turn' }] },
        },
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx } = runContext({ since: '2026-05-05T00:00:00.000Z' })
    const { items } = await collect(provider.run(ctx))
    assert.equal(items.length, 1)
    const messages = value(items[0]).messages
    assert.equal(messages.length, 1)
    assert.equal(messages[0].content[0].text, 'new turn')
  } finally {
    await env.cleanup()
  }
})

test('reruns are deterministic (idempotent items and rows)', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, '2026/05/25/rollout-a.jsonl', modernConversation('sess-a'))
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })

    const first = await collect(provider.run(runContext().ctx))
    const second = await collect(provider.run(runContext().ctx))
    assert.deepEqual(first.items, second.items, 'yielded items are identical across runs')

    const firstItem = first.items[0]
    const secondItem = second.items[0]
    assert.ok(firstItem)
    assert.ok(secondItem)
    const rowsFirst = await materialize(firstItem)
    const rowsSecond = await materialize(secondItem)
    assert.deepEqual(rowsFirst, rowsSecond, 'materialized rows identical')
  } finally {
    await env.cleanup()
  }
})

test('missing sessions root yields nothing without throwing', async () => {
  const env = await stageEnv()
  try {
    const provider = createCodexBackfillProvider({ homeDir: path.join(env.homeDir, 'does-not-exist') })
    const { items, events } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 0)
    assert.equal(events.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('diagnostic-only history source is detected but not used as canonical', async () => {
  const env = await stageEnv()
  try {
    const codexDir = path.join(env.homeDir, '.codex')
    await fs.mkdir(codexDir, { recursive: true })
    await fs.writeFile(path.join(codexDir, 'history.jsonl'), '{"command":"ls"}\n', 'utf8')
    await writeModernRollout(env, '2026/05/25/rollout-a.jsonl', modernConversation('sess-a'))

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries: logs } = runContext()
    const { items } = await collect(provider.run(ctx))

    const diag = logs.find((e) => e.message === 'codex.backfill.diagnostic_source_detected')
    assert.ok(diag, 'history detected as diagnostic source')
    assert.equal(diag?.fields?.source_kind, 'history')
    assert.equal(diag?.fields?.used_as_canonical, false)

    // Only the session rollout produced a canonical item; history did not.
    assert.equal(items.length, 1)
    assert.equal(value(items[0]).conversation_id, 'sess-a')
  } finally {
    await env.cleanup()
  }
})


test('backfill refreshes exclusions and keys on the Codex container rather than thread ID', async () => {
  const env = await stageEnv()
  try {
    await writeModernRollout(env, 'rollout-test.jsonl', {
      meta: { id: 'thread-id', session_id: 'container-id', cwd: '/work', timestamp: '2026-05-20T10:00:00Z' },
      items: [{ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir, ignoredSessions: new SessionIgnoreSet(env.homeDir) })
    const writer = new SessionIgnoreSet(env.homeDir)
    writer.add('thread-id')
    assert.equal((await collect(provider.run(runContext().ctx))).items.length, 1)
    writer.add('container-id')
    const run = runContext()
    assert.equal((await collect(provider.run(run.ctx))).items.length, 0)
    assert.ok(run.entries.some(e => e.message === 'codex.backfill.session_ignore_drop'))
    writer.delete('container-id')
    assert.equal((await collect(provider.run(runContext().ctx))).items.length, 1)
  } finally { await env.cleanup() }
})

test('scheduled repair covers markerless 1.38 configs but skips gateway, manual and dry runs', async () => {
  const env = await stageEnv()
  try {
    const configPath = path.join(env.homeDir, '.codex', 'config.toml')
    await fs.mkdir(path.dirname(configPath), { recursive: true })
    const original = 'model_provider = "custom"\n[model_providers.custom]\nname = "Private"\nbase_url = "https://example.invalid/v1"\nenv_key = "PRIVATE_KEY"\n'
    await fs.writeFile(configPath, original)
    let repairs = 0
    const repairSavedProviders = async () => { repairs++ }
    for (const scenario of [
      { config: { capture_mode: 'gateway' }, sweep: true, dryRun: false },
      { config: { capture_mode: 'transcript' }, sweep: false, dryRun: false },
      { config: { capture_mode: 'transcript' }, sweep: true, dryRun: true },
    ]) {
      const { ctx } = runContext()
      Object.assign(ctx, { sweep: scenario.sweep, dryRun: scenario.dryRun })
      const provider = createCodexBackfillProvider({ homeDir: env.homeDir, config: scenario.config, repairSavedProviders })
      await collect(provider.run(ctx))
      assert.equal(await fs.readFile(configPath, 'utf8'), original)
      assert.equal(repairs, 0, 'manual imports, dry runs and gateway capture never repair history')
    }
    const { ctx, entries } = runContext()
    ctx.sweep = true
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir, repairSavedProviders })
    await collect(provider.run(ctx))
    assert.equal(repairs, 1, 'the daemon sweep reaches the one-time repair after route cleanup')
    const repaired = await fs.readFile(configPath, 'utf8')
    assert.ok(repaired.startsWith(original))
    assert.match(repaired, /\[model_providers.hypaware\]\nname = "OpenAI"/)
    assert.ok(entries.some(e => e.message === 'codex.capture.provider_repaired'))
    const before = await fs.stat(configPath)
    await collect(provider.run(ctx))
    assert.equal((await fs.stat(configPath)).mtimeMs, before.mtimeMs)
    assert.equal(await fs.readFile(configPath, 'utf8'), repaired)
  } finally {
    await env.cleanup()
  }
})

test('content_item_kinds is promoted onto each user row and merges with the exchange namespace', async () => {
  const env = await stageEnv()
  try {
    /** @type {Array<{ timestamp: string, payload: Record<string, unknown> }>} */
    const rolloutItems = [
      {
        timestamp: '2026-10-20T10:00:00.000Z',
        payload: {
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md\nbe terse' }, { type: 'input_text', text: '<environment_context>cwd</environment_context>' }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['agents_md.instructions', 'environments.environment_context'] },
        },
      },
      {
        timestamp: '2026-10-20T10:00:01.000Z',
        payload: {
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: 'look at this' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }, { type: 'input_text', text: 'and fix it' }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text', 'user.image', 'user.text'] },
        },
      },
      {
        timestamp: '2026-10-20T10:00:02.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'older rollout, no metadata' }] },
      },
      {
        timestamp: '2026-10-20T10:00:03.000Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      },
    ]
    await writeModernRollout(env, '2026/10/20/rollout-kinds.jsonl', { ...modernConversation('sess-kinds'), items: rolloutItems })

    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    assert.equal(items.length, 1)
    const rows = await materialize(items[0])
    const userRows = rowsByRole(rows, 'user')
    assert.equal(userRows.length, 5, 'two text parts + two text parts (image dropped) + one')
    const attrsOf = (/** @type {string} */ text) => {
      const row = userRows.find((r) => r.content_text === text)
      assert.ok(row, text)
      return /** @type {any} */ (row.attributes)
    }

    // Harness-injected content under the user role is labeled as such.
    assert.deepEqual(attrsOf('# AGENTS.md\nbe terse').codex.content_item_kinds, ['agents_md.instructions', 'environments.environment_context'])
    // An image-attached turn keeps the full array, not a truncated one.
    assert.deepEqual(attrsOf('look at this').codex.content_item_kinds, ['user.text', 'user.image', 'user.text'])
    // Message-level codex keys merge with the exchange-level namespace rather
    // than replacing it.
    assert.equal(attrsOf('look at this').codex.thread_source, 'user')
    assert.equal(attrsOf('look at this').codex.identity_source, 'gateway_fallback')
    assert.equal(attrsOf('look at this').gateway.source, 'backfill')
    // A rollout without the metadata gets no key: missing means unknown.
    assert.equal(attrsOf('older rollout, no metadata').codex.content_item_kinds, undefined)
    assert.equal(attrsOf('older rollout, no metadata').codex.thread_source, 'user')
  } finally {
    await env.cleanup()
  }
})

// Paginated Codex history (and a migrated legacy one) records a turn's
// messages as completed TurnItems: `event_msg` `item_completed` with a
// `UserMessage` or `AgentMessage` whose content blocks are not Responses
// blocks. A resumed thread can append only those, so a parser that reads
// `response_item` alone drops the new turns while the scan reports ok.
// @ref LLP 0567#turn-items [tests]: completed TurnItems are captured, not skipped
const PAGINATED_THREAD = '01a0835d-0000-7000-8000-000000000001'
const PAGINATED_ROLLOUT = '01a0ab78-0000-7000-8000-000000000002'

/**
 * A September thread resumed in October, with only completed TurnItems for
 * the new turn. `prefix` adds an old ordinary response item before it.
 *
 * @param {{ prefix?: boolean }} [options]
 */
function resumedPaginatedThread(options = {}) {
  /** @param {string} at @param {Record<string, unknown>} payload */
  const event = (at, payload) => ({ type: 'event_msg', timestamp: at, payload })
  /** @param {string} at @param {Record<string, unknown>} item */
  const completed = (at, item) => event(at, {
    type: 'item_completed',
    thread_id: PAGINATED_THREAD,
    turn_id: 'turn-oct',
    item,
    completed_at_ms: Date.parse(at),
  })
  return {
    meta: { id: PAGINATED_THREAD, timestamp: '2026-09-16T10:00:00.000Z', originator: 'Codex Desktop', history_mode: 'paginated' },
    items: [
      ...(options.prefix
        ? [{ timestamp: '2026-09-16T10:00:05.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old user' }] } }]
        : []),
      event('2026-10-30T19:00:00.000Z', { type: 'task_started', turn_id: 'turn-oct' }),
      completed('2026-10-30T19:00:01.000Z', { type: 'UserMessage', id: 'user-1', content: [{ type: 'text', text: 'new user', text_elements: [] }] }),
      completed('2026-10-30T19:00:09.000Z', { type: 'AgentMessage', id: 'assistant-1', content: [{ type: 'Text', text: 'new assistant' }], phase: 'final_answer' }),
      event('2026-10-30T19:00:10.000Z', { type: 'token_count', info: { last_token_usage: { input_tokens: 40, output_tokens: 7 } } }),
      event('2026-10-30T19:00:10.000Z', { type: 'task_complete', turn_id: 'turn-oct' }),
    ],
  }
}

test('completed TurnItems in a resumed paginated thread are captured by import and by the sweep', async () => {
  for (const prefix of [false, true]) {
    for (const sweep of [false, true]) {
      const env = await stageEnv()
      try {
        await writeModernRollout(
          env,
          `2026/09/16/rollout-2026-09-16T10-00-00-${PAGINATED_THREAD}_${PAGINATED_ROLLOUT}.jsonl`,
          resumedPaginatedThread({ prefix })
        )
        const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
        const { ctx } = runContext({ since: '2026-10-01T00:00:00.000Z' })
        if (sweep) ctx.sweep = true
        const { items } = await collect(provider.run(ctx))
        const label = `prefix=${prefix} sweep=${sweep}`
        assert.equal(items.length, 1, label)
        const exchange = value(items[0])
        assert.equal(exchange.session_id, PAGINATED_THREAD, label)
        assert.equal(exchange.conversation_id, PAGINATED_THREAD, label)
        const rows = await materialize(items[0])
        const users = rowsByRole(rows, 'user')
        const assistants = rowsByRole(rows, 'assistant')
        assert.deepEqual(users.map((r) => r.content_text), ['new user'], label)
        assert.deepEqual(assistants.map((r) => r.content_text), ['new assistant'], label)
        assert.equal(users[0].message_id, 'user-1', label)
        assert.equal(assistants[0].message_id, 'assistant-1', label)
        assert.equal(String(users[0].message_created_at), '2026-10-30T19:00:01.000Z', label)
        assert.equal(String(assistants[0].message_created_at), '2026-10-30T19:00:09.000Z', label)
        assert.equal(/** @type {any} */ (assistants[0].attributes)?.usage?.output_tokens, 7, label)
      } finally {
        await env.cleanup()
      }
    }
  }
})

/**
 * @param {string} threadId
 * @param {string} turnId
 * @param {string} at
 * @param {Record<string, unknown>} item
 */
function completedItem(threadId, turnId, at, item) {
  return { type: 'event_msg', timestamp: at, payload: { type: 'item_completed', thread_id: threadId, turn_id: turnId, item, completed_at_ms: Date.parse(at) } }
}

/** @param {string} at @param {Record<string, unknown>} payload */
function eventMsg(at, payload) {
  return { type: 'event_msg', timestamp: at, payload }
}

test('a turn written as response items is projected from them alone, whatever TurnItems mirror it', async () => {
  const thread = '01a0835d-0000-7000-8000-000000000011'
  const env = await stageEnv()
  try {
    // Turn 1: a fresh paginated turn, response items plus their mirrors.
    // Turn 2: a migrated legacy turn. The raw prompt sits before the implicit
    // turn it starts, and the mirrors carry per-thread `item-N` ids.
    // Turn 3: a resumed turn with TurnItems only.
    await writeModernRollout(env, `2026/10/20/rollout-2026-10-20T10-00-00-${thread}.jsonl`, {
      meta: { id: thread, timestamp: '2026-10-20T10:00:00.000Z', history_mode: 'paginated' },
      items: [
        eventMsg('2026-10-20T10:00:01.000Z', { type: 'task_started', turn_id: 't1' }),
        { timestamp: '2026-10-20T10:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first prompt' }] } },
        completedItem(thread, 't1', '2026-10-20T10:00:01.000Z', { type: 'UserMessage', id: 'u-1', content: [{ type: 'text', text: 'first prompt' }] }),
        { timestamp: '2026-10-20T10:00:02.000Z', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}', call_id: 'call-1' } },
        { timestamp: '2026-10-20T10:00:03.000Z', payload: { type: 'function_call_output', call_id: 'call-1', output: 'a.txt' } },
        { timestamp: '2026-10-20T10:00:04.000Z', payload: { type: 'message', role: 'assistant', id: 'msg-1', content: [{ type: 'output_text', text: 'first answer' }] } },
        completedItem(thread, 't1', '2026-10-20T10:00:04.000Z', { type: 'AgentMessage', id: 'a-1', content: [{ type: 'Text', text: 'first answer' }] }),
        eventMsg('2026-10-20T10:00:05.000Z', { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 3 } } }),
        eventMsg('2026-10-20T10:00:05.000Z', { type: 'task_complete', turn_id: 't1' }),
        { timestamp: '2026-10-20T10:01:00.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second prompt' }] } },
        eventMsg('2026-10-20T10:01:00.000Z', { type: 'task_started', turn_id: 'rollout-9' }),
        completedItem(thread, 'rollout-9', '2026-10-20T10:01:00.000Z', { type: 'UserMessage', id: 'item-1', content: [{ type: 'text', text: 'second prompt' }] }),
        { timestamp: '2026-10-20T10:01:02.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second answer' }] } },
        completedItem(thread, 'rollout-9', '2026-10-20T10:01:02.000Z', { type: 'AgentMessage', id: 'item-2', content: [{ type: 'Text', text: 'second answer' }] }),
        eventMsg('2026-10-20T10:01:03.000Z', { type: 'task_complete', turn_id: 'rollout-9' }),
        eventMsg('2026-10-30T09:00:00.000Z', { type: 'task_started', turn_id: 't3' }),
        completedItem(thread, 't3', '2026-10-30T09:00:00.000Z', { type: 'UserMessage', id: 'u-3', content: [{ type: 'text', text: 'third prompt' }] }),
        completedItem(thread, 't3', '2026-10-30T09:00:02.000Z', { type: 'Reasoning', id: 'r-3', summary_text: ['thinking it over'], raw_content: ['hidden'] }),
        completedItem(thread, 't3', '2026-10-30T09:00:03.000Z', { type: 'AgentMessage', id: 'a-3', content: [{ type: 'Text', text: 'third answer' }] }),
        eventMsg('2026-10-30T09:00:04.000Z', { type: 'token_count', info: { last_token_usage: { input_tokens: 20, output_tokens: 5 } } }),
        eventMsg('2026-10-30T09:00:04.000Z', { type: 'task_complete', turn_id: 't3' }),
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    for (const sweep of [false, true]) {
      const { ctx } = runContext()
      if (sweep) ctx.sweep = true
      const { items } = await collect(provider.run(ctx))
      if (sweep) {
        // The manual import above did not fingerprint the file, so the sweep reads it.
        assert.equal(items.length, 1)
      }
      const rows = await materialize(items[0])
      const texts = rows.map(row => `${row.role}:${row.content_text}`)
      assert.deepEqual(texts, [
        'user:first prompt',
        `assistant:${rows[1].content_text}`,
        'tool:a.txt',
        'assistant:first answer',
        'user:second prompt',
        'assistant:second answer',
        'user:third prompt',
        'assistant:thinking it over',
        'assistant:third answer',
      ])
      assert.equal(rows[1].provider_type, 'function_call')
      assert.ok(!rows.some(row => String(row.content_text).includes('hidden')), 'raw reasoning content is not recorded')
      const usage = rows.filter(row => /** @type {any} */ (row.attributes)?.usage)
      assert.deepEqual(usage.map(row => row.content_text), ['first answer', 'third answer'])
      assert.equal(rows.find(row => row.content_text === 'third answer')?.message_id, 'a-3')
      assert.equal(rows.find(row => row.content_text === 'third answer')?.provider_type, 'AgentMessage')
      assert.equal(new Set(rows.map(row => row.part_id)).size, rows.length)
    }
  } finally {
    await env.cleanup()
  }
})

test('migrated item-N ids do not become row identity, and another thread\'s TurnItems are not this thread\'s rows', async () => {
  const threads = ['01a0835d-0000-7000-8000-000000000021', '01a0835d-0000-7000-8000-000000000022']
  const env = await stageEnv()
  try {
    for (const [index, thread] of threads.entries()) {
      await writeModernRollout(env, `2026/10/21/rollout-2026-10-21T10-00-0${index}-${thread}.jsonl`, {
        meta: { id: thread, timestamp: '2026-10-21T10:00:00.000Z' },
        items: [
          eventMsg('2026-10-21T10:00:01.000Z', { type: 'task_started', turn_id: 'rollout-1' }),
          completedItem(thread, 'rollout-1', '2026-10-21T10:00:01.000Z', { type: 'UserMessage', id: 'item-1', content: [{ type: 'text', text: `prompt ${index}` }] }),
          completedItem(threads[1 - index], 'rollout-1', '2026-10-21T10:00:01.500Z', { type: 'UserMessage', id: 'item-9', content: [{ type: 'text', text: 'not this thread' }] }),
          eventMsg('2026-10-21T10:00:02.000Z', { type: 'task_complete', turn_id: 'rollout-1' }),
        ],
      })
    }
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx } = runContext()
    const { items } = await collect(provider.run(ctx))
    assert.equal(items.length, 2)
    const rows = (await Promise.all(items.map(materialize))).flat()
    assert.deepEqual(rows.map(row => row.content_text).sort(), ['prompt 0', 'prompt 1'])
    assert.ok(rows.every(row => row.message_id !== 'item-1'))
    assert.equal(new Set(rows.map(row => row.part_id)).size, 2)
  } finally {
    await env.cleanup()
  }
})

test('TurnItems with no projection are counted by type in scan_complete, and an unfinished TurnItem turn is deferred by the sweep', async () => {
  const thread = '01a0835d-0000-7000-8000-000000000031'
  const env = await stageEnv()
  try {
    await writeModernRollout(env, `2026/10/22/rollout-2026-10-22T10-00-00-${thread}.jsonl`, {
      meta: { id: thread, timestamp: '2026-10-22T10:00:00.000Z' },
      items: [
        eventMsg('2026-10-22T10:00:01.000Z', { type: 'task_started', turn_id: 't1' }),
        completedItem(thread, 't1', '2026-10-22T10:00:01.000Z', { type: 'UserMessage', id: 'u-1', content: [{ type: 'text', text: 'run it' }] }),
        completedItem(thread, 't1', '2026-10-22T10:00:02.000Z', { type: 'CommandExecution', id: 'c-1', command: 'secret-looking command' }),
        completedItem(thread, 't1', '2026-10-22T10:00:03.000Z', { type: 'FutureThing', id: 'f-1', body: 'secret-looking body' }),
        completedItem(thread, 't1', '2026-10-22T10:00:04.000Z', { type: 'AgentMessage', id: 'a-1', content: [{ type: 'Text', text: 'done' }] }),
        eventMsg('2026-10-22T10:00:05.000Z', { type: 'task_complete', turn_id: 't1' }),
        eventMsg('2026-10-22T10:01:00.000Z', { type: 'task_started', turn_id: 't2' }),
        completedItem(thread, 't2', '2026-10-22T10:01:00.000Z', { type: 'UserMessage', id: 'u-2', content: [{ type: 'text', text: 'still going' }] }),
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { ctx, entries } = runContext()
    ctx.sweep = true
    const { items } = await collect(provider.run(ctx))
    const rows = await materialize(items[0])
    assert.deepEqual(rows.map(row => row.content_text), ['run it', 'done'])
    const scan = entries.findLast(entry => entry.message === 'codex.backfill.scan_complete')?.fields
    assert.equal(scan?.sessions_deferred, 1)
    assert.equal(scan?.completed_items_unsupported, 2)
    assert.equal(scan?.completed_item_unsupported_types, 'CommandExecution,other')
    assert.ok(!JSON.stringify(entries).includes('secret-looking'), 'the diagnostic carries no content')
  } finally {
    await env.cleanup()
  }
})

test('a turn stopped before any model output records its prompt once, and a TurnItem keeps its own completion time', async () => {
  const thread = '01a0835d-0000-7000-8000-000000000041'
  const env = await stageEnv()
  try {
    /** @param {string} turnId @param {string} at @param {Record<string, unknown>} item @param {number} completedAt */
    const completedAt = (turnId, at, item, completedAt) => {
      const record = completedItem(thread, turnId, at, item)
      return { ...record, payload: { ...record.payload, completed_at_ms: completedAt } }
    }
    await writeModernRollout(env, `2026/10/23/rollout-2026-10-23T10-00-00-${thread}.jsonl`, {
      meta: { id: thread, timestamp: '2026-10-23T10:00:00.000Z', history_mode: 'paginated' },
      items: [
        // Codex writes the person's prompt both as a raw user message and as
        // its UserMessage mirror, then the turn is aborted before any reply.
        eventMsg('2026-10-23T10:00:01.000Z', { type: 'task_started', turn_id: 'a1' }),
        {
          timestamp: '2026-10-23T10:00:01.000Z',
          payload: {
            type: 'message', role: 'user', id: 'msg-u1', content: [{ type: 'input_text', text: 'stop early' }],
            internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] },
          },
        },
        completedItem(thread, 'a1', '2026-10-23T10:00:01.000Z', { type: 'UserMessage', id: 'u-1', content: [{ type: 'text', text: 'stop early' }] }),
        eventMsg('2026-10-23T10:00:02.000Z', { type: 'turn_aborted', turn_id: 'a1' }),
        // A TurnItem-only turn whose completion times differ from the record
        // times; a zero completion time is Codex's default for a missing one.
        eventMsg('2026-10-23T10:05:00.000Z', { type: 'task_started', turn_id: 'a2' }),
        completedAt('a2', '2026-10-23T10:05:00.000Z', { type: 'UserMessage', id: 'u-2', content: [{ type: 'text', text: 'later prompt' }] }, Date.parse('2026-10-23T10:04:30.000Z')),
        completedAt('a2', '2026-10-23T10:05:09.000Z', { type: 'AgentMessage', id: 'a-2', content: [{ type: 'Text', text: 'later answer' }] }, 0),
        eventMsg('2026-10-23T10:05:10.000Z', { type: 'task_complete', turn_id: 'a2' }),
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    const rows = await materialize(items[0])
    assert.deepEqual(rows.map(row => `${row.role}:${row.content_text}`), ['user:stop early', 'user:later prompt', 'assistant:later answer'])
    assert.equal(rows[0].message_id, 'msg-u1')
    assert.equal(String(rows[1].message_created_at), '2026-10-23T10:04:30.000Z')
    assert.equal(String(rows[2].message_created_at), '2026-10-23T10:05:09.000Z')
  } finally {
    await env.cleanup()
  }
})

test('only a turn\'s own prompt or model output decides it: harness context, a prompt between turns and a missing turn id suppress nothing', async () => {
  const thread = '01a0835d-0000-7000-8000-000000000051'
  const env = await stageEnv()
  try {
    /** @param {string} at @param {string} text @param {string[]} kinds */
    const userMessage = (at, text, kinds) => ({
      timestamp: at,
      payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
      },
    })
    /** @param {string} text */
    const agent = text => ({ type: 'AgentMessage', content: [{ type: 'Text', text }] })
    /** @param {string} text */
    const user = text => ({ type: 'UserMessage', content: [{ type: 'text', text }] })
    await writeModernRollout(env, `2026/10/23/rollout-2026-10-23T11-00-00-${thread}.jsonl`, {
      meta: { id: thread, timestamp: '2026-10-23T11:00:00.000Z', history_mode: 'paginated' },
      items: [
        // Turn b1 is TurnItems only, with harness context written raw.
        eventMsg('2026-10-23T11:00:01.000Z', { type: 'task_started', turn_id: 'b1' }),
        userMessage('2026-10-23T11:00:01.000Z', 'AGENTS.md says hello', ['contextual.agents_md']),
        completedItem(thread, 'b1', '2026-10-23T11:00:02.000Z', user('first prompt')),
        completedItem(thread, 'b1', '2026-10-23T11:00:03.000Z', agent('first answer')),
        eventMsg('2026-10-23T11:00:04.000Z', { type: 'task_complete', turn_id: 'b1' }),
        // A raw prompt written before the next turn starts belongs to no turn.
        userMessage('2026-10-23T11:01:00.000Z', 'gap prompt', ['user.text']),
        // Turn b2 searched the web: its raw evidence wins over its mirrors.
        eventMsg('2026-10-23T11:01:01.000Z', { type: 'task_started', turn_id: 'b2' }),
        { timestamp: '2026-10-23T11:01:02.000Z', payload: { type: 'web_search_call', id: 'ws-1', status: 'completed' } },
        completedItem(thread, 'b2', '2026-10-23T11:01:02.000Z', user('gap prompt')),
        completedItem(thread, 'b2', '2026-10-23T11:01:03.000Z', agent('mirrored answer')),
        eventMsg('2026-10-23T11:01:04.000Z', { type: 'task_complete', turn_id: 'b2' }),
        // A TurnItem with no turn id at all, after the last turn ended.
        eventMsg('2026-10-23T11:02:00.000Z', { type: 'item_completed', thread_id: thread, item: agent('unowned answer') }),
      ],
    })
    const provider = createCodexBackfillProvider({ homeDir: env.homeDir })
    const { items } = await collect(provider.run(runContext().ctx))
    const rows = await materialize(items[0])
    assert.deepEqual(rows.map(row => `${row.role}:${row.content_text}`), [
      'user:AGENTS.md says hello',
      'user:first prompt',
      'assistant:first answer',
      'user:gap prompt',
      'assistant:unowned answer',
    ])
  } finally {
    await env.cleanup()
  }
})


// @ref LLP 0583#bounded-projection [tests]: batching must retain a late usage carrier and stable positions
test('streamed rollout batches preserve usage, indices, and tool links across batch boundaries', async () => {
  const env = await stageEnv()
  try {
    /** @type {Array<{ type?: string, timestamp: string, payload: Record<string, unknown> }>} */
    const items = Array.from({ length: 300 }, (_, i) => ({
      timestamp: '2026-11-04T15:00:00.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt-${i}` }] },
    }))
    items.splice(100, 0, { timestamp: '2026-11-04T15:00:00.000Z', payload: {
      type: 'function_call', call_id: 'cross-batch', name: 'echo', arguments: '{}' },
    })
    items.push({ timestamp: '2026-11-04T15:00:00.000Z', payload: {
      type: 'function_call_output', call_id: 'cross-batch', output: 'done' },
    })
    items.push({ type: 'event_msg', timestamp: '2026-11-04T15:00:01.000Z', payload: {
      type: 'token_count', info: { last_token_usage: { input_tokens: 20, output_tokens: 7 } } },
    })
    await writeModernRollout(env, 'rollout-batches.jsonl', { meta: { id: 'batched' }, items })
    const { ctx, entries } = runContext()
    const result = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(ctx))
    assert.ok(result.items.length > 1, 'a long conversation is emitted in bounded batches')
    const messages = result.items.flatMap(item => value(item).messages)
    assert.equal(messages.length, 302)
    assert.ok(result.items.every(item => value(item).messages.length <= 128))
    assert.deepEqual(messages.map(message => message.message_index), Array.from({ length: 302 }, (_, i) => i))
    assert.equal(messages[100].attributes.usage.output_tokens, 7, 'usage reaches the earlier tool call before its batch is written')
    assert.equal(messages.filter(message => message.attributes?.usage).length, 1)
    const materializer = aiGatewayBackfillMaterializer()
    const materializerCtx = /** @type {any} */ ({ log: captureLog().log, env: {}, storage: {}, runToken: {} })
    const rows = []
    for (const item of result.items) rows.push(...await materializer.materialize(item, materializerCtx))
    assert.deepEqual(rows[128].previous_message_id, [rows[127].message_id])
    assert.equal(rows.at(-1)?.tool_call_id, rows[100].tool_call_id)
    assert.equal(entries.at(-1).fields.sessions_projected, 1)
  } finally { await env.cleanup() }
})

/** @param {string} cacheRoot */
async function storedParts(cacheRoot, client = 'codex') {
  const storage = createQueryStorageService({ cacheRoot })
  const scope = { where: { client_name: client, session_id: 'root' }, key: 'part_id' }
  const columns = ['client_name', 'session_id', 'part_id', 'message_id'].map(name => ({
    name, type: /** @type {const} */ ('STRING'), nullable: false,
  }))
  const replace = async (/** @type {string[]} */ ids) => {
    assert.ok(storage.reconcileRows)
    await storage.reconcileRows(DATASET_NAME, columns,
      ids.map(id => ({ ...scope.where, part_id: id + '#0', message_id: id })), scope)
  }
  await replace(['m0', 'm129'])
  return { storage, replace, columns }
}

// @ref LLP 0651#incoming [tests]: the preview cannot advance fingerprints or skip a batch's chain
test('one committed read covers multiple Codex files and batches, and a warm sweep does none', async t => {
  const env = await stageEnv()
  t.after(env.cleanup)
  const { storage, columns } = await storedParts(env.homeDir)
  const table = aiGatewayTablePath(storage)
  await storage.appendRows(table, columns, [
    { client_name: 'codex', session_id: 'prior', part_id: 'old#0', message_id: 'old' },
  ])
  await storage.flushTable(table, { force: true })
  await fs.mkdir(storage.cacheTablePath(DATASET_NAME, ['.retired', 'proxy_messages_v4']), { recursive: true })
  const { ctx, entries } = runContext()
  const read = storage.readRowsWhere
  assert.ok(read)
  let reads = 0
  ctx.storage = {
    ...storage,
    async *readRowsWhere(...args) {
      reads++
      yield* read(...args)
    },
  }
  ctx.sweep = true
  const provider = createCodexBackfillProvider({ homeDir: env.homeDir, config: { capture_mode: 'gateway' } })
  const items = Array.from({ length: 260 }, (_, i) => ({
    payload: { type: 'message', role: 'user', id: 'm' + i, content: 'text' },
  }))
  await writeModernRollout(env, 'rollout-a.jsonl', { meta: { id: 'root' }, items })
  await writeModernRollout(env, 'rollout-b.jsonl', { meta: { id: 'other' }, items: items.slice(0, 2) })
  const m = aiGatewayBackfillMaterializer()
  const runToken = {}
  const rows = []
  for await (const item of provider.run(ctx)) {
    if (item.type !== 'event') rows.push(...await m.materialize(item, { ...ctx, runToken }))
  }
  assert.equal(reads, 1)
  assert.equal(rows.length, 259)
  assert.deepEqual(rows[0].previous_message_id, ['m0'])
  assert.equal(rows.at(-1)?.session_id, 'other')
  assert.equal(rows.at(-1)?.message_id, 'm0')
  assert.equal(entries.filter(e => e.message === 'codex.backfill.scan_complete').length, 1)
  assert.equal((await collect(provider.run(ctx))).items.length, 0)
  assert.equal(reads, 1)
})

/** @param {string[]} ids */
async function* batches(ids) {
  for (const [index, id] of ids.entries()) {
    yield {
      dataset: DATASET_NAME, kind: AI_GATEWAY_PROJECTED_EXCHANGE_KIND,
      value: { provider: 'openai', client_name: 'codex', session_id: 'root',
        messages: [{ role: 'user', message_id: id, message_index: index, content: 'text' }] },
    }
  }
}

test('a wide import scans once and matches each incoming part in its own session', async t => {
  const env = await stageEnv()
  t.after(env.cleanup)
  const { storage } = await storedParts(env.homeDir)
  const { ctx } = runContext()
  let scans = 0
  let probes = 0
  ctx.storage = {
    ...storage,
    async *readRows(...args) {
      scans++
      yield* storage.readRows(...args)
    },
    async *readRowsWhere(...args) {
      probes++
      assert.ok(storage.readRowsWhere)
      yield* storage.readRowsWhere(...args)
    },
  }
  async function* source() {
    yield* batches(['m0'])
    for (const item of Array.from({ length: 201 }, (_, i) => i)) {
      for await (const batch of batches(['m' + item])) {
        batch.value.session_id = 's' + item
        yield batch
      }
    }
  }
  const m = aiGatewayBackfillMaterializer()
  const runToken = {}
  const rows = []
  for await (const item of withIncomingPartChecks(ctx, source(), source)) {
    if (item.type !== 'event') rows.push(...await m.materialize(item, { ...ctx, runToken }))
  }
  assert.equal(rows.length, 201)
  assert.equal(rows[0].session_id, 's0')
  assert.equal(scans, 1)
  assert.equal(probes, 0)
})

test('Codex sees a first source commit during partition discovery', async t => {
  const env = await stageEnv()
  t.after(env.cleanup)
  const { storage, replace } = await storedParts(env.homeDir, 'claude')
  await replace(['other'])
  const { ctx } = runContext()
  let first = true
  ctx.storage = {
    ...storage,
    async discoverCachePartitions(scope) {
      const parts = await storage.discoverCachePartitions(scope)
      if (first) {
        first = false
        await storedParts(env.homeDir)
      }
      return parts
    },
  }
  const source = () => batches(['m0', 'fresh'])
  const m = aiGatewayBackfillMaterializer()
  const runToken = {}
  const rows = []
  for await (const item of withIncomingPartChecks(ctx, source(), source)) {
    if (item.type !== 'event') rows.push(...await m.materialize(item, { ...ctx, runToken }))
  }
  assert.deepEqual(rows.map(row => row.message_id), ['fresh'])
})

test('Codex sees a commit before an existing writer publishes its cursor', async t => {
  const env = await stageEnv()
  t.after(env.cleanup)
  const { storage, columns } = await storedParts(env.homeDir)
  const { ctx } = runContext()
  ctx.storage = storage
  const [part] = await storage.discoverCachePartitions()
  const release = claimPartitionMutation(part.path)
  const source = () => batches(['added', 'fresh'])
  const m = aiGatewayBackfillMaterializer()
  const runToken = {}
  const rows = []
  try {
    for await (const item of withIncomingPartChecks(ctx, source(), source)) {
      if (item.type === 'event') continue
      if (value(item).messages[0].message_id === 'added') {
        await appendRowsToTable(path.join(part.path, 'table'), columns, [
          { client_name: 'codex', session_id: 'root', part_id: 'added#0', message_id: 'added' },
        ])
      }
      rows.push(...await m.materialize(item, { ...ctx, runToken }))
    }
  } finally { release() }
  assert.deepEqual(rows.map(row => row.message_id), ['fresh'])
})

for (const parent of ['source=plugin', 'client=codex', 'plugin', PARTITION_LABEL]) {
  test(`Codex sees a new date under ${parent} during replay`, async t => {
    const env = await stageEnv()
    t.after(env.cleanup)
    const { storage, columns } = await storedParts(env.homeDir)
    const { ctx } = runContext()
    ctx.storage = storage
    const append = (/** @type {string} */ date, /** @type {string} */ id) =>
      storage.appendRowsToPartition(DATASET_NAME, [parent, 'date=' + date], columns, [
        { client_name: 'codex', session_id: 'root', part_id: id + '#0', message_id: id },
      ])
    if (parent === 'source=plugin') await append('2026-05-25', 'old')
    else if (parent === PARTITION_LABEL) await fs.mkdir(path.join(aiGatewayTablePath(storage), '_hypaware_spool'), { recursive: true })
    else await fs.mkdir(storage.cacheTablePath(DATASET_NAME, [parent]))
    const source = () => batches(['added', 'fresh'])
    const m = aiGatewayBackfillMaterializer()
    const runToken = {}
    const rows = []
    for await (const item of withIncomingPartChecks(ctx, source(), source)) {
      if (item.type === 'event') continue
      if (value(item).messages[0].message_id === 'added') await append('2026-05-26', 'added')
      rows.push(...await m.materialize(item, { ...ctx, runToken }))
    }
    assert.deepEqual(rows.map(row => row.message_id), ['fresh'])
  })
}

test('a same-count replacement during Codex replay cannot hide a missing row or add a duplicate', async t => {
  const env = await stageEnv()
  t.after(env.cleanup)
  const { storage, replace } = await storedParts(env.homeDir)
  const { ctx } = runContext()
  ctx.storage = storage
  const m = aiGatewayBackfillMaterializer()
  const runToken = {}
  const rows = []
  const source = () => batches(['m0', 'm129', 'added'])
  for await (const item of withIncomingPartChecks(ctx, source(), source)) {
    if (item.type === 'event') continue
    if (value(item).messages[0].message_id === 'm129') await replace(['m0', 'added'])
    rows.push(...await m.materialize(item, { ...ctx, runToken }))
  }
  assert.deepEqual(rows.map(row => row.message_id), ['m129'])
})

test('the incoming ID byte limit starts another pass, and unplanned IDs still probe storage', async t => {
  const env = await stageEnv()
  t.after(env.cleanup)
  const { storage } = await storedParts(env.homeDir)
  const { ctx, entries } = runContext()
  ctx.storage = storage
  const m = aiGatewayBackfillMaterializer()
  const runToken = {}
  const long = 'a'.repeat(1024 * 1024)
  const preview = () => batches(Array(17).fill(long))
  const source = batches(['m0', ...Array(15).fill(long), 'm129'])
  const rows = []
  for await (const item of withIncomingPartChecks(ctx, source, preview)) {
    if (item.type !== 'event') rows.push(...await m.materialize(item, { ...ctx, runToken }))
  }
  const checks = entries.filter(e => e.message === 'backfill.incoming_checked')
  assert.deepEqual(checks.map(e => e.fields.batches), [15, 2])
  assert.ok(checks.every(e => e.fields.candidate_bytes <= 16 * 1024 * 1024))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].message_id, long)
})

// @ref LLP 0583#failures [tests]: a budget failure cannot masquerade as a successful empty scan
test('an oversized record fails visibly while healthy rollouts still import', async () => {
  const env = await stageEnv()
  try {
    await fs.mkdir(env.sessionsDir, { recursive: true })
    await fs.writeFile(path.join(env.sessionsDir, 'rollout-a-large.jsonl'), JSON.stringify({
      type: 'event_msg', payload: { type: 'padding', text: 'x'.repeat(16 * 1024 * 1024) },
    }) + '\n')
    await writeModernRollout(env, 'rollout-z-healthy.jsonl', modernConversation('healthy'))
    const { ctx, entries } = runContext()
    ctx.sweep = true
    const yielded = []
    await assert.rejects(async () => {
      for await (const item of createCodexBackfillProvider({ homeDir: env.homeDir }).run(ctx)) {
        if (item.type !== 'event') yielded.push(item)
      }
    }, /1 Codex rollout file/)
    assert.equal(yielded.length, 1)
    assert.equal(value(yielded[0]).conversation_id, 'healthy')
    assert.equal(entries.at(-1).fields.status, 'failed')
    assert.equal(entries.at(-1).fields.files_read_failing, 1)
    assert.match(entries.find(entry => entry.message === 'codex.backfill.rollout_read_failed').fields.error, /record.*limit/i)
  } finally { await env.cleanup() }
})


// @ref LLP 0583#bounded-projection [tests]: framing decodes complete UTF-8 lines and tolerates an incomplete live suffix
test('streamed records preserve UTF-8 across chunk boundaries and ignore a truncated tail', async () => {
  const env = await stageEnv()
  try {
    const text = 'x'.repeat(65_490) + '🙂漢字'.repeat(30)
    const file = await writeModernRollout(env, 'rollout-utf8.jsonl', { meta: { id: 'utf8' }, items: [
      { payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
    ] })
    const content = await fs.readFile(file, 'utf8')
    await fs.writeFile(file, content.replaceAll('\n', '\r\n') + '{"type":"response_item","payload":')
    const { ctx } = runContext()
    const { items } = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(ctx))
    assert.equal((await materialize(items[0]))[0].content_text, text)
  } finally { await env.cleanup() }
})

test('a wholly unparsable nonempty rollout fails rather than reporting an empty successful scan', async () => {
  const env = await stageEnv()
  try {
    await fs.mkdir(env.sessionsDir, { recursive: true })
    await fs.writeFile(path.join(env.sessionsDir, 'rollout-invalid.jsonl'), 'not json\n')
    const { ctx } = runContext()
    await assert.rejects(collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(ctx)), /no readable JSON records/)
  } finally { await env.cleanup() }
})


test('a partial first JSONL record does not hide the complete records after it', async () => {
  const env = await stageEnv()
  try {
    const file = await writeModernRollout(env, 'rollout-leading-partial.jsonl', modernConversation('leading-partial'))
    await fs.writeFile(file, '{\n' + await fs.readFile(file, 'utf8'))
    const { ctx } = runContext()
    const { items } = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(ctx))
    assert.equal(value(items[0]).messages.length, 4)
  } finally { await env.cleanup() }
})

test('legacy parsing reads only the initial file extent when a writer appends during the read', async (t) => {
  const env = await stageEnv()
  try {
    const filePath = await writeLegacyRollout(env, 'rollout-legacy-growing.json', {
      session: { id: 'legacy-growing' }, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'initial snapshot' }] }],
    })
    const open = fs.open.bind(fs)
    let appended = false
    t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args)
      if (args[0] === filePath) {
        const read = handle.read.bind(handle)
        t.mock.method(handle, 'read', async (...readArgs) => {
          const result = await read(...readArgs)
          if (!appended) {
            appended = true
            await fs.appendFile(filePath, 'concurrent append outside the initial extent')
          }
          return result
        })
      }
      return handle
    })
    const { ctx } = runContext()
    const { items } = await collect(createCodexBackfillProvider({ homeDir: env.homeDir }).run(ctx))
    assert.equal((await materialize(items[0]))[0].content_text, 'initial snapshot')
    assert.equal(appended, true)
  } finally { await env.cleanup() }
})
