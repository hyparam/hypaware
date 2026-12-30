// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  AI_GATEWAY_PROJECTED_EXCHANGE_KIND,
  DATASET_NAME,
  aiGatewayBackfillMaterializer,
} from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { createClaudeBackfillProvider } from '../../hypaware-core/plugins-workspace/claude/src/backfill.js'
import { indexTranscriptEntries, loadTranscript } from '../../hypaware-core/plugins-workspace/claude/src/transcripts.js'
import { appendSessionContext } from '../../hypaware-core/plugins-workspace/claude/src/session_context.js'
import { projectOpenCodeSnapshot } from '../../hypaware-core/plugins-workspace/opencode/src/projector.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { createSourceWithholdResolver } from '../../src/core/cache/source-withhold.js'
import { runBackfillProvider } from '../../src/core/commands/backfill.js'
import { SessionIgnoreSet, loadSessionForkFingerprints, writeSessionForkFingerprint } from '../../src/core/control/session_ignore_store.js'
import { createUsagePolicyResolver } from '../../src/core/usage-policy/index.js'
import {
  createBackfillMaterializerRegistry,
  createBackfillRegistry,
} from '../../src/core/registry/backfills.js'

/**
 * End-to-end tests for the `@hypaware/claude` backfill provider. They
 * run the real provider against on-disk JSONL transcripts and feed the
 * yielded items through the real `@hypaware/ai-gateway`
 * `ai_gateway.projected_exchange` materializer, so the assertions cover
 * the exact path `hyp backfill claude` exercises in production.
 *
 * @import { BackfillContribution, BackfillEvent, BackfillItem, BackfillRunContext, CommandRunContext } from '../../hypaware-plugin-kernel-types.js'
 * @import { UsagePolicyResolver } from '../../src/core/usage-policy/types.js'
 */

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

async function stageEnv() {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-backfill-'))
  const stateDir = path.join(homeDir, 'state')
  await fs.mkdir(stateDir, { recursive: true })
  const stateFile = path.join(stateDir, 'session-context.jsonl')
  return {
    homeDir,
    stateFile,
    cleanup: () => fs.rm(homeDir, { recursive: true, force: true }),
  }
}

/**
 * Write a transcript file named `<sessionId>.jsonl` under a repo dir and
 * return its absolute path.
 *
 * @param {{ homeDir: string }} env
 * @param {string} repo
 * @param {string} sessionId
 * @param {Record<string, unknown>[]} rows
 */
async function writeTranscript(env, repo, sessionId, rows) {
  const dir = path.join(env.homeDir, '.claude', 'projects', repo)
  await fs.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, `${sessionId}.jsonl`)
  await fs.writeFile(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return filePath
}

/**
 * Write an arbitrarily-named transcript file (used to prove grouping is
 * keyed on the entry's session id, not the file name).
 *
 * @param {{ homeDir: string }} env
 * @param {string} repo
 * @param {string} fileName
 * @param {Record<string, unknown>[]} rows
 */
async function writeRawTranscript(env, repo, fileName, rows) {
  const dir = path.join(env.homeDir, '.claude', 'projects', repo)
  await fs.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, fileName)
  await fs.writeFile(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return filePath
}

/**
 * Write a subagent transcript and its `.meta.json` sidecar under the
 * session's `subagents/` directory, mirroring Claude Code's on-disk
 * layout (`<projects>/<repo>/<sessionId>/subagents/agent-<id>.jsonl`).
 *
 * @param {{ homeDir: string }} env
 * @param {string} repo
 * @param {string} sessionId
 * @param {string} agentId
 * @param {Record<string, unknown>[]} rows
 * @param {Record<string, unknown>} meta
 */
async function writeSubagent(env, repo, sessionId, agentId, rows, meta) {
  const dir = path.join(env.homeDir, '.claude', 'projects', repo, sessionId, 'subagents')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, `agent-${agentId}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  )
  await fs.writeFile(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify(meta), 'utf8')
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
 * @param {{ since?: string, until?: string, retentionDays?: number, log?: any, sweep?: boolean }} [overrides]
 * @returns {{ ctx: BackfillRunContext, entries: any[] }}
 */
function runContext(overrides = {}) {
  const { entries, log } = captureLog()
  /** @type {BackfillRunContext} */
  const ctx = {
    env: {},
    cacheRoot: path.join(os.tmpdir(), 'claude-backfill-cache-unused'),
    dryRun: false,
    log: overrides.log ?? log,
    storage: /** @type {any} */ ({}),
    ...(overrides.since !== undefined ? { since: overrides.since } : {}),
    ...(overrides.until !== undefined ? { until: overrides.until } : {}),
    ...(overrides.retentionDays !== undefined ? { retentionDays: overrides.retentionDays } : {}),
    ...(overrides.sweep !== undefined ? { sweep: overrides.sweep } : {}),
  }
  return { ctx, entries }
}

/**
 * Drive the provider through the real kernel runner, so a tick takes the same
 * scan -> materialize -> write path the daemon sweep takes. The materializer
 * registry starts empty; registering it between ticks stands in for an
 * operator repairing a plugin misconfiguration without a daemon restart.
 *
 * @param {{ homeDir: string }} env
 * @param {BackfillContribution} provider
 */
function stageRunner(env, provider) {
  const backfills = createBackfillRegistry()
  backfills.register(provider)
  const materializers = createBackfillMaterializerRegistry()
  /** @type {Record<string, unknown>[]} */
  const appended = []
  const storage = {
    cacheRoot: path.join(env.homeDir, 'cache'),
    /** @param {string} dataset @param {string[]} segs */
    cacheTablePath: (dataset, segs) => path.join(env.homeDir, 'cache', dataset, ...segs),
    /** @param {string} _tablePath @param {unknown} _columns @param {Record<string, unknown>[]} rows */
    async appendRows(_tablePath, _columns, rows) { appended.push(...rows) },
    async flushTable() {},
  }
  const query = {
    /** @param {string} name */
    getDataset(name) {
      if (name !== DATASET_NAME) return undefined
      return { name, plugin: '@hypaware/ai-gateway', schema: { columns: [] } }
    },
    registerDataset() {},
    listDatasets() { return [] },
  }
  const ctx = /** @type {CommandRunContext} */ (/** @type {unknown} */ ({
    env: { HYP_HOME: env.homeDir },
    config: {},
    stdout: { write: () => true },
    stderr: { write: () => true },
    backfills,
    backfillMaterializers: materializers,
    query,
    storage,
  }))
  return { ctx, appended, materializers }
}

/**
 * @param {AsyncIterable<BackfillItem | BackfillEvent>} iterable
 * @returns {Promise<BackfillItem[]>}
 */
async function collectItems(iterable) {
  /** @type {BackfillItem[]} */
  const items = []
  for await (const yielded of iterable) {
    if (yielded.type !== 'event') items.push(/** @type {BackfillItem} */ (yielded))
  }
  return items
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * A two-message session: a user turn and an assistant turn whose
 * content carries a text block and a tool_use block. parentUuid wires
 * the assistant turn to the user turn (native DAG).
 *
 * @param {string} sessionId
 */
function conversationRows(sessionId) {
  return [
    {
      sessionId,
      uuid: 'u-user-1',
      parentUuid: null,
      type: 'user',
      version: '1.2.3',
      cwd: '/work/repo-a',
      message: { role: 'user', content: 'list the files' },
      timestamp: '2026-05-20T10:00:00.000Z',
    },
    {
      sessionId,
      uuid: 'u-asst-1',
      parentUuid: 'u-user-1',
      type: 'assistant',
      permissionMode: 'default',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Sure, running it now.' },
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      timestamp: '2026-05-20T10:00:05.000Z',
    },
  ]
}

/** @param {Record<string, unknown>[]} rows @param {unknown} role */
function rowsByRole(rows, role) {
  return rows.filter((r) => r.role === role)
}

test('an OpenCode launch marker excludes the first text-only request before any SDK mapping exists', async () => {
  const env = await stageEnv()
  try {
    // This is the first persisted user line, while the model is still replying.
    // There is no tool call, declaration, fork ancestry or provider KV mapping.
    const first = conversationRows('opencode-first')[0]
    await writeTranscript(env, 'repo', 'opencode-first', [{ ...first, entrypoint: 'opencode' }])
    await writeTranscript(env, 'repo', 'ordinary-sdk', [{ ...first, sessionId: 'ordinary-sdk', entrypoint: 'sdk-ts' }])
    const provider = createClaudeBackfillProvider({ ...env, deriveRepo: async () => ({}) })
    const { ctx } = runContext()
    assert.deepEqual((await collectItems(provider.run(ctx))).map(item => item.provenance?.native_id), ['ordinary-sdk'])
  } finally { await env.cleanup() }
})

// Shapes observed with Agent SDK 0.3.301 and Claude Code 2.1.301 against a
// local fixture endpoint. The shared sdk-ts entrypoint is not client provenance.
test('OpenCode SDK transcript copies do not bypass OpenCode privacy or duplicate its native rows', async () => {
  const env = await stageEnv()
  try {
    for (const entrypoint of ['sdk-ts', 'sdk-cli', undefined]) {
      const id = `opencode-${entrypoint}`
      const rows = conversationRows(id).map(row => ({ ...row, entrypoint }))
      rows[1].message.content = [{ type: 'text', text: 'Sure, running it now.' }]
      await writeTranscript(env, 'repo', id, [
        ...rows,
        // When present, declarations identify ownership without a tool call.
        { type: 'api-request-shape', sessionId: id, shape: { tools: [{ name: 'mcp__opencode__read' }] } },
      ])
    }
    const ordinaryIds = []
    for (const entrypoint of ['sdk-ts', 'sdk-cli', 'sdk-py', 'cli', 'future-sdk', undefined]) {
      const id = `ordinary-${entrypoint}`
      ordinaryIds.push(id)
      const ordinary = conversationRows(id).map(row => ({ ...row, entrypoint }))
      await writeTranscript(env, 'repo', id, [
        ...ordinary,
        { type: 'api-request-shape', sessionId: id, shape: { tools: [{ name: 'mcp__ordinary_sdk__read' }] } },
      ])
    }
    const provider = createClaudeBackfillProvider({ ...env, deriveRepo: async () => ({}) })
    const { ctx, entries } = runContext()
    const items = await collectItems(provider.run(ctx))
    assert.deepEqual(items.map(item => item.provenance?.native_id).sort(), ordinaryIds.sort())
    for (const item of items) {
      assert.ok((await materialize(item)).every(row => row.client_name === 'claude'))
    }
    const native = projectOpenCodeSnapshot({
      info: { id: 'ses_opencode', location: { directory: '/work/probe' } },
      messages: [
        { id: 'msg_user', type: 'user', text: 'list the files', time: { created: 1 } },
        { id: 'msg_reply', type: 'assistant', content: [{ type: 'text', text: 'Sure, running it now.' }], time: { created: 2, completed: 3 } },
      ],
    })
    assert.ok(native)
    const nativeRows = aiGatewayRowsFromProjectedExchange(native)
    const withhold = createSourceWithholdResolver({
      withheldSourceIds: ['opencode'],
      datasetAttributionColumns: new Map([['ai_gateway_messages', 'client_name']]),
    })
    assert.ok(nativeRows.length > 0)
    assert.ok(nativeRows.every(row => withhold.shouldWithhold(row.client_name)))
    assert.equal(entries.filter(entry => entry.message === 'claude.backfill.foreign_session_drop').length, 3)
    assert.equal(entries.find(entry => entry.message === 'claude.backfill.scan_complete')?.fields?.sessions_gated, 3)
    ctx.isPluginConfigured = () => true
    assert.equal((await collectItems(provider.run(ctx))).length, ordinaryIds.length, 'configuring OpenCode never enables a second producer')
  } finally { await env.cleanup() }
})

test('OpenCode tool provenance outside the requested window excludes the whole SDK session', async () => {
  const env = await stageEnv()
  try {
    /** @type {Record<string, any>[]} */
    const rows = conversationRows('opencode-tools')
    rows[0].message = { role: 'assistant', content: [{ type: 'tool_use', name: 'mcp__opencode__read', id: 'tool-probe', input: {} }] }
    await writeTranscript(env, 'repo', 'opencode-tools', rows)
    // Merely mentioning a tool name in text is not an ownership claim.
    const ordinary = conversationRows('ordinary-sdk')
    ordinary[0].message = { role: 'user', content: 'Explain mcp__opencode__read' }
    await writeTranscript(env, 'repo', 'ordinary-sdk', ordinary)
    const provider = createClaudeBackfillProvider({ ...env, deriveRepo: async () => ({}) })
    const { ctx } = runContext({ since: '2026-05-20T10:00:04.000Z' })
    const items = await collectItems(provider.run(ctx))
    assert.deepEqual(items.map(item => item.provenance?.native_id), ['ordinary-sdk'])
  } finally { await env.cleanup() }
})

test('OpenCode tool evidence owns SDK or unmarked sessions, never a Claude Code CLI session', async () => {
  const env = await stageEnv()
  try {
    // Any Claude Code user can name an MCP server `opencode`. The evidence row
    // carries no entrypoint, so the session's own entrypoint decides.
    for (const entrypoint of ['cli', 'sdk-ts', undefined]) {
      const id = `mcp-${entrypoint}`
      /** @type {Record<string, any>[]} */
      const rows = conversationRows(id).map(row => ({ ...row, entrypoint }))
      rows[1].attributionMcpServer = 'opencode'
      rows[1].message.content = [{ type: 'tool_use', id: 'tool-1', name: 'mcp__opencode__read', input: {} }]
      await writeTranscript(env, 'repo', id, [
        ...rows,
        { type: 'api-request-shape', sessionId: id, shape: { tools: [{ name: 'mcp__opencode__read' }] } },
      ])
    }
    // A fork of the CLI session inherits no ownership from that evidence.
    await writeTranscript(env, 'repo', 'cli-fork', conversationRows('cli-fork').map(row => ({ ...row,
      entrypoint: 'cli', forkedFrom: { sessionId: 'mcp-cli', messageUuid: row.uuid },
    })))
    const provider = createClaudeBackfillProvider({ ...env, deriveRepo: async () => ({}) })
    const { ctx, entries } = runContext()
    const items = await collectItems(provider.run(ctx))
    assert.deepEqual(items.map(item => item.provenance?.native_id).sort(), ['cli-fork', 'mcp-cli'])
    assert.deepEqual(entries.filter(entry => entry.message === 'claude.backfill.foreign_session_drop')
      .map(entry => entry.fields?.session_id).sort(), ['mcp-sdk-ts', 'mcp-undefined'])
  } finally { await env.cleanup() }
})

test('OpenCode persisted UUID ownership excludes text-only SDK sessions and refreshes each run', async () => {
  const env = await stageEnv()
  const { DatabaseSync } = await import('node:sqlite')
  const data = path.join(env.homeDir, 'xdg-data')
  await fs.mkdir(path.join(data, 'opencode'), { recursive: true })
  const db = new DatabaseSync(path.join(data, 'opencode', 'opencode.db'))
  try {
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const prefix = `plugin:${[...'opencode.provider.claude-agent'].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}:sessions/`
    const save = (/** @type {string} */ id) => db.prepare('INSERT INTO kv VALUES (?, ?)').run(`${prefix}ses_${id}`, JSON.stringify({ claudeSessionID: id, history: [] }))
    save('owned-sdk')
    save('z-current-sdk')
    for (const { id, parent } of [
      { id: 'a-original-sdk', parent: undefined },
      { id: 'm-fork-sdk', parent: 'a-original-sdk' },
      { id: 'z-current-sdk', parent: 'm-fork-sdk' },
      { id: 'ordinary-fork', parent: 'ordinary-sdk' },
    ]) {
      await writeTranscript(env, 'repo', id, conversationRows(id).map(row => ({ ...row,
        ...(parent ? { forkedFrom: { sessionId: parent, messageUuid: row.uuid } } : {}),
      })))
    }
    db.prepare('INSERT INTO kv VALUES (?, ?)').run('plugin:unrelated:sessions/ses_other', '{invalid unrelated value')
    const older = new DatabaseSync(path.join(data, 'opencode', 'opencode-legacy.db'))
    older.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
    older.close()
    for (const id of ['owned-sdk', 'later-sdk', 'ordinary-sdk']) {
      await writeTranscript(env, 'repo', id, conversationRows(id))
    }
    const provider = createClaudeBackfillProvider({ ...env, deriveRepo: async () => ({}) })
    const { ctx } = runContext()
    ctx.env.XDG_DATA_HOME = data
    let items = await collectItems(provider.run(ctx))
    assert.deepEqual(items.map(item => item.provenance?.native_id), ['later-sdk', 'ordinary-fork', 'ordinary-sdk'])
    save('later-sdk')
    items = await collectItems(provider.run(ctx))
    assert.deepEqual(items.map(item => item.provenance?.native_id), ['ordinary-fork', 'ordinary-sdk'])
  } finally {
    db.close()
    await env.cleanup()
  }
})

test('an unreadable OpenCode ownership record stops Claude import before any rows are yielded', async () => {
  const env = await stageEnv()
  const { DatabaseSync } = await import('node:sqlite')
  const file = path.join(env.homeDir, 'custom.db')
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const prefix = `plugin:${[...'opencode.provider.claude-agent'].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}:sessions/`
    await writeTranscript(env, 'repo', 'ordinary-sdk', conversationRows('ordinary-sdk'))
    const provider = createClaudeBackfillProvider({ ...env, deriveRepo: async () => ({}) })
    for (const value of ['{malformed', JSON.stringify({ claudeSessionID: 'owned', history: ['x'.repeat(1048576)] })]) {
      db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run(`${prefix}ses_owned`, value)
      const before = await fs.readFile(file)
      const { ctx, entries } = runContext()
      ctx.env.OPENCODE_DB = file
      await assert.rejects(collectItems(provider.run(ctx)), /could not read OpenCode's session list/)
      assert.equal(entries.filter(entry => entry.message === 'claude.backfill.session_projected').length, 0)
      const failed = entries.find(entry => entry.message === 'claude.backfill.ownership_read_failed')?.fields
      assert.equal(failed?.error_kind, 'ownership_read_failed')
      // A sanitized cause: a runtime code or fixed token, never a path or value.
      assert.ok(['ERR_SQLITE_ERROR', 'opencode_ownership_record_budget'].includes(String(failed?.error_code)), String(failed?.error_code))
      assert.deepEqual(await fs.readFile(file), before, 'the ownership reader never changes OpenCode storage')
    }
  } finally {
    db.close()
    await env.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('provider advertises a stable contribution shape', async () => {
  const provider = createClaudeBackfillProvider({ homeDir: '/tmp/nope', stateFile: '/tmp/nope/sc.jsonl' })
  assert.equal(provider.name, 'claude')
  assert.equal(provider.plugin, '@hypaware/claude')
  assert.deepEqual(provider.datasets, ['ai_gateway_messages'])
  assert.deepEqual(provider.sweep, { cron: '*/5 * * * *' })
  assert.equal(typeof provider.run, 'function')
})

// @ref LLP 0358#scheduled-sweep [tests]: the daemon cadence is plugin-owned,
// defaults to five minutes, and honors the validated config override.
test('provider uses the configured scheduled-backfill cadence', () => {
  const provider = createClaudeBackfillProvider({
    homeDir: '/tmp/nope',
    stateFile: '/tmp/nope/sc.jsonl',
    config: { backfill: { sweep_cron: '*/15 * * * *' } },
  })
  assert.deepEqual(provider.sweep, { cron: '*/15 * * * *' })
})

// @ref LLP 0041#consent-gating [tests]: the operator opt-out that suppresses
// automatic history import suppresses the scheduled lane too, by contributing
// no `sweep` field for the driver to tick.
test('backfill.on_join false withholds the scheduled contribution entirely', () => {
  const off = createClaudeBackfillProvider({
    homeDir: '/tmp/nope',
    stateFile: '/tmp/nope/sc.jsonl',
    config: { backfill: { on_join: false, sweep_cron: '*/15 * * * *' } },
  })
  assert.equal(off.sweep, undefined)
  assert.equal(typeof off.run, 'function')

  // A malformed opt-out reads as an opt-out too (readBackfillPolicy), so a
  // typo cannot fail open into a five-minute import.
  const typo = createClaudeBackfillProvider({
    homeDir: '/tmp/nope',
    stateFile: '/tmp/nope/sc.jsonl',
    config: { backfill: { on_join: 'false' } },
  })
  assert.equal(typo.sweep, undefined)

  // An explicit true, and a block that only sets the window, still schedule.
  const on = createClaudeBackfillProvider({
    homeDir: '/tmp/nope',
    stateFile: '/tmp/nope/sc.jsonl',
    config: { backfill: { on_join: true, window_days: 14 } },
  })
  assert.deepEqual(on.sweep, { cron: '*/5 * * * *' })
})

// @ref LLP 0359#file-fingerprints [tests]: an unchanged scheduled pass reads
// no transcript bodies; appending to one file makes only that file eligible.
test('scheduled passes skip unchanged transcript files and revisit an append', async () => {
  const env = await stageEnv()
  try {
    const filePath = await writeTranscript(env, 'repo-a', 'sess-1', conversationRows('sess-1'))
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })

    const first = runContext({ sweep: true })
    assert.equal((await collectItems(provider.run(first.ctx))).length, 1)
    const firstDone = first.entries.find((entry) => entry.message === 'claude.backfill.scan_complete')
    assert.equal(firstDone?.fields?.files_read, 1)
    assert.equal(firstDone?.fields?.files_unchanged, 0)

    const second = runContext({ sweep: true })
    assert.equal((await collectItems(provider.run(second.ctx))).length, 0)
    const secondDone = second.entries.find((entry) => entry.message === 'claude.backfill.scan_complete')
    assert.equal(secondDone?.fields?.files_read, 0)
    assert.equal(secondDone?.fields?.files_unchanged, 1)

    await fs.appendFile(filePath, JSON.stringify({
      sessionId: 'sess-1',
      uuid: 'u-asst-2',
      parentUuid: 'u-asst-1',
      type: 'assistant',
      message: { role: 'assistant', content: 'one more' },
      timestamp: '2026-05-20T10:00:10.000Z',
    }) + '\n', 'utf8')

    const third = runContext({ sweep: true })
    const thirdItems = await collectItems(provider.run(third.ctx))
    assert.equal(thirdItems.length, 1)
    assert.equal(value(thirdItems[0]).messages.length, 3)
    const thirdDone = third.entries.find((entry) => entry.message === 'claude.backfill.scan_complete')
    assert.equal(thirdDone?.fields?.files_read, 1)
    assert.equal(thirdDone?.fields?.files_unchanged, 0)
  } finally {
    await env.cleanup()
  }
})

// @ref LLP 0359#file-fingerprints [tests]: the map is deliberately not durable,
// so a file the runner dropped on one of its three non-throwing failures
// (missing materializer, dataset mismatch, unregistered dataset) stays eligible
// instead of staying hidden until the daemon restarts.
test('a scheduled pass the runner could not write re-reads the file next tick', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', conversationRows('sess-1'))
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const runner = stageRunner(env, provider)

    // Tick 1: no materializer is registered for the yielded kind, so the
    // runner logs, marks the provider failed, and resumes the generator
    // without appending a row.
    const first = await runBackfillProvider({
      ctx: runner.ctx, provider: 'claude', dryRun: false, sweep: true,
    })
    assert.equal(first.ok, false)
    assert.equal(first.scanned, 1)
    assert.equal(runner.appended.length, 0)

    // The operator registers the missing materializer. No daemon restart, so
    // the provider still holds the fingerprint map from tick 1.
    runner.materializers.register(aiGatewayBackfillMaterializer())

    const second = await runBackfillProvider({
      ctx: runner.ctx, provider: 'claude', dryRun: false, sweep: true,
    })
    assert.equal(second.ok, true)
    assert.equal(second.scanned, 1, 'the unwritten file must be read again')
    assert.ok(runner.appended.length > 0, 'the retried tick must land the rows')
  } finally {
    await env.cleanup()
  }
})

test('the runner hands per-file import progress to the caller', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', conversationRows('sess-1'))
    await writeTranscript(env, 'repo-b', 'sess-2', conversationRows('sess-2'))
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile, deriveRepo: async () => ({}) })
    const runner = stageRunner(env, provider)
    runner.materializers.register(aiGatewayBackfillMaterializer())
    /** @type {Array<{ done: number, total: number }>} */
    const seen = []
    const result = await runBackfillProvider({
      ctx: runner.ctx, provider: 'claude', dryRun: true, onProgress: (p) => { seen.push(p) },
    })
    assert.equal(result.ok, true)
    assert.equal(result.scanned, 2)
    assert.deepEqual(seen, [{ done: 0, total: 2 }, { done: 1, total: 2 }])
  } finally {
    await env.cleanup()
  }
})

test('fixture transcript projects into canonical ai_gateway_messages rows', async () => {
  const env = await stageEnv()
  try {
    const filePath = await writeTranscript(env, 'repo-a', 'sess-1', conversationRows('sess-1'))
    await appendSessionContext(env.stateFile, {
      session_id: 'sess-1',
      transcript_path: filePath,
      cwd: '/work/repo-a',
      git_branch: 'feature/x',
      // @ref LLP 0032#capture: the hook also captures repo identity; backfill
      // must replay all three or re-imported Claude sessions drop out of the join.
      git_remote: 'git@github.com:acme/repo-a.git',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      repo_root: '/work/repo-a',
      ts: '2026-05-20T10:00:06.000Z',
    })

    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const { ctx, entries: logs } = runContext()
    const items = await collectItems(provider.run(ctx))

    // One item per session, addressed to the projected-exchange materializer.
    assert.equal(items.length, 1)
    const item = items[0]
    assert.ok(item)
    assert.equal(item.dataset, DATASET_NAME)
    assert.equal(item.kind, AI_GATEWAY_PROJECTED_EXCHANGE_KIND)
    assert.equal(item.provenance?.client_name, 'claude')
    assert.equal(item.provenance?.source_path, filePath)
    assert.equal(item.provenance?.native_id, 'sess-1')

    // Projection carries the bead-mandated conversation envelope.
    // @ref LLP 0030#decision: the Claude session id is the session_id
    // partition key; conversation_id is null (no per-thread id).
    const exchange = value(item)
    assert.equal(exchange.provider, 'anthropic')
    assert.equal(exchange.session_id, 'sess-1')
    assert.equal(exchange.conversation_id, undefined)
    assert.equal(exchange.conversation_source, 'claude')
    assert.equal(exchange.client_name, 'claude')
    assert.equal(exchange.cwd, '/work/repo-a')
    assert.equal(exchange.git_branch, 'feature/x')
    // @ref LLP 0032#capture: repo identity rides the same record as cwd; the
    // live projector stamps these too, so backfilled rows converge with live.
    assert.equal(exchange.git_remote, 'git@github.com:acme/repo-a.git')
    assert.equal(exchange.head_sha, '0123456789abcdef0123456789abcdef01234567')
    assert.equal(exchange.repo_root, '/work/repo-a')
    assert.equal(exchange.client_version, '1.2.3')
    assert.equal(exchange.messages.length, 2)

    // Lifecycle telemetry proves the intended path ran.
    const scanStart = logs.find((e) => e.message === 'claude.backfill.scan_started')
    const scanDone = logs.find((e) => e.message === 'claude.backfill.scan_complete')
    assert.ok(scanStart, 'scan_started log emitted')
    assert.equal(scanDone?.fields?.sessions_projected, 1)
    assert.equal(scanDone?.fields?.messages_projected, 2)

    // Materialize through the REAL gateway materializer.
    const rows = await materialize(item)
    // user(text) + assistant(text + tool_use) = 3 part rows.
    assert.equal(rows.length, 3)
    for (const row of rows) {
      assert.equal(row.session_id, 'sess-1')
      // Claude has no per-thread conversation id; the projection omits it,
      // so the expanded row carries conversation_id undefined. @ref LLP 0030
      assert.equal(row.conversation_id, undefined)
      assert.equal(row.provider, 'anthropic')
      assert.equal(row.conversation_source, 'claude')
      assert.equal(row.client_name, 'claude')
      assert.equal(row.cwd, '/work/repo-a')
      assert.equal(row.git_branch, 'feature/x')
      // First-class repo-identity columns survive materialization (LLP 0032).
      assert.equal(row.git_remote, 'git@github.com:acme/repo-a.git')
      assert.equal(row.head_sha, '0123456789abcdef0123456789abcdef01234567')
      assert.equal(row.repo_root, '/work/repo-a')
      const attributes = /** @type {any} */ (row.attributes)
      assert.equal(attributes.gateway.source, 'backfill')
      assert.equal(typeof attributes.gateway.source_path_hash, 'string')
      assert.equal(attributes.gateway.native_id, 'sess-1')
    }

    const userRow = rowsByRole(rows, 'user')[0]
    assert.equal(userRow.content_text, 'list the files')
    assert.equal(userRow.part_type, 'text')

    // The gateway maps a `tool_use` content block to part_type 'tool_call'.
    const toolRow = rows.find((r) => r.part_type === 'tool_call')
    assert.ok(toolRow, 'tool_use part preserved')
    assert.equal(toolRow.tool_name, 'Bash')
    assert.equal(toolRow.tool_call_id, 'tool-1')
    assert.deepEqual(toolRow.tool_args, { command: 'ls' })
  } finally {
    await env.cleanup()
  }
})

test('assistant token usage is folded into attributes.usage like live capture', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', [
      {
        sessionId: 'sess-1',
        uuid: 'u-user-1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'list the files' },
        timestamp: '2026-05-20T10:00:00.000Z',
      },
      {
        sessionId: 'sess-1',
        uuid: 'u-asst-1',
        parentUuid: 'u-user-1',
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Sure.' }],
          // The usage block Claude Code stamps onto assistant transcript lines.
          usage: {
            input_tokens: 120,
            output_tokens: 45,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 30,
          },
        },
        timestamp: '2026-05-20T10:00:05.000Z',
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)

    const rows = await materialize(item)
    const asstRow = rowsByRole(rows, 'assistant')[0]
    // anthropic.js normalizes cache_read_input_tokens → cache_read_tokens and
    // cache_creation_input_tokens → cache_write_tokens; backfill matches live.
    assert.deepEqual(/** @type {any} */ (asstRow.attributes).usage, {
      input_tokens: 120,
      output_tokens: 45,
      cache_read_tokens: 1000,
      cache_write_tokens: 30,
    })
    // The user turn carries no usage block.
    const userRow = rowsByRole(rows, 'user')[0]
    assert.equal(/** @type {any} */ (userRow.attributes)?.usage, undefined)
  } finally {
    await env.cleanup()
  }
})

test('usage lands once - on the last block of a split assistant API message', async () => {
  const env = await stageEnv()
  try {
    // Claude Code writes one transcript line per content block; both lines of
    // one API response share message.id and repeat the usage envelope. Usage is
    // response-level, so it must land on exactly one row. @ref LLP 0035#one-carrier
    const usage = { input_tokens: 200, output_tokens: 60, cache_read_input_tokens: 500 }
    await writeTranscript(env, 'repo-split', 'sess-split', [
      {
        sessionId: 'sess-split', uuid: 'u-user', parentUuid: null, type: 'user',
        message: { role: 'user', content: 'do it' }, timestamp: '2026-05-20T10:00:00.000Z',
      },
      {
        sessionId: 'sess-split', uuid: 'u-text', parentUuid: 'u-user', type: 'assistant',
        message: { id: 'msg-split', role: 'assistant', content: [{ type: 'text', text: 'on it' }], usage },
        timestamp: '2026-05-20T10:00:05.000Z',
      },
      {
        sessionId: 'sess-split', uuid: 'u-tool', parentUuid: 'u-text', type: 'assistant',
        message: {
          id: 'msg-split', role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
          usage,
        },
        timestamp: '2026-05-20T10:00:06.000Z',
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)

    const rows = await materialize(item)
    // The two assistant blocks are distinct rows; usage rides only the last
    // (the tool_call), the earlier text block carries none.
    const textRow = rows.find((r) => r.role === 'assistant' && r.part_type === 'text')
    const toolRow = rows.find((r) => r.role === 'assistant' && r.part_type === 'tool_call')
    assert.ok(textRow)
    assert.ok(toolRow)
    assert.equal(/** @type {any} */ (textRow.attributes)?.usage, undefined)
    assert.deepEqual(/** @type {any} */ (toolRow.attributes).usage, {
      input_tokens: 200,
      output_tokens: 60,
      cache_read_tokens: 500,
    })
  } finally {
    await env.cleanup()
  }
})

test('assistant model is surfaced per message, switches mid-session, and drops <synthetic>', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', [
      {
        sessionId: 'sess-1',
        uuid: 'u-user-1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'hello' },
        timestamp: '2026-05-20T10:00:00.000Z',
      },
      {
        sessionId: 'sess-1',
        uuid: 'u-asst-1',
        parentUuid: 'u-user-1',
        type: 'assistant',
        // The model Claude Code stamps onto each assistant transcript line.
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], model: 'claude-opus-4-8' },
        timestamp: '2026-05-20T10:00:05.000Z',
      },
      {
        sessionId: 'sess-1',
        uuid: 'u-asst-2',
        parentUuid: 'u-asst-1',
        type: 'assistant',
        // A mid-session model switch must be preserved per message, not
        // collapsed to one value for the whole session.
        message: { role: 'assistant', content: [{ type: 'text', text: 'still here' }], model: 'claude-fable-5' },
        timestamp: '2026-05-20T10:00:06.000Z',
      },
      {
        sessionId: 'sess-1',
        uuid: 'u-asst-3',
        parentUuid: 'u-asst-2',
        type: 'assistant',
        // `<synthetic>` is a sentinel for locally-generated assistant lines
        // that never hit a model: it must not land in the model column.
        message: { role: 'assistant', content: [{ type: 'text', text: '[interrupted]' }], model: '<synthetic>' },
        timestamp: '2026-05-20T10:00:07.000Z',
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)

    const rows = await materialize(item)
    const asstRows = rowsByRole(rows, 'assistant')
    /** @param {string} text */
    const byText = (text) => {
      const row = asstRows.find((r) => r.content_text === text)
      assert.ok(row, `assistant row for "${text}" present`)
      return row
    }
    assert.equal(byText('hi').model, 'claude-opus-4-8')
    assert.equal(byText('still here').model, 'claude-fable-5')
    // The <synthetic> line records no model.
    assert.equal(byText('[interrupted]').model ?? null, null)
    // A user turn carries no model: the transcript records `message.model` on
    // assistant lines only, so backfill model fidelity is assistant-output-only
    // (LLP 0026 Consequences). Unlike live capture, backfilled user/tool_result
    // rows are intentionally model-less.
    assert.equal(rowsByRole(rows, 'user')[0].model ?? null, null)
  } finally {
    await env.cleanup()
  }
})

test('token usage merges with subagent spawn provenance', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', [
      {
        sessionId: 'sess-1',
        uuid: 'u-asst-1',
        parentUuid: null,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_spawn', name: 'Agent', input: { subagent_type: 'Explore' } }],
        },
        timestamp: '2026-05-20T10:00:00.000Z',
      },
    ])
    await writeSubagent(env, 'repo-a', 'sess-1', 'a7325fc7bf7423540', [
      {
        sessionId: 'sess-1',
        uuid: 'sa-asst-1',
        parentUuid: null,
        type: 'assistant',
        isSidechain: true,
        agentId: 'a7325fc7bf7423540',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'on it' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        timestamp: '2026-05-20T10:00:02.000Z',
      },
    ], { agentType: 'Explore', description: 'Find X', toolUseId: 'toolu_spawn' })

    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const items = await collectItems(provider.run(runContext().ctx))
    const rows = (await Promise.all(items.map(materialize))).flat()

    const subagentRow = rows.find((r) => r.agent_id === 'a7325fc7bf7423540')
    assert.ok(subagentRow, 'subagent row present')
    const attributes = /** @type {any} */ (subagentRow.attributes)
    // Both the spawn provenance and the token usage survive on one row.
    assert.equal(attributes.claude.spawned_by_tool_use_id, 'toolu_spawn')
    assert.deepEqual(attributes.usage, { input_tokens: 10, output_tokens: 5 })
  } finally {
    await env.cleanup()
  }
})

test('native DAG identity is preserved verbatim', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', conversationRows('sess-1'))
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const { ctx } = runContext()
    const [item] = await collectItems(provider.run(ctx))
    assert.ok(item)
    const [userMsg, asstMsg] = value(item).messages

    // uuid -> message_id / provider_uuid; parentUuid -> parent_uuid.
    // previous_message_id is left to the gateway expansion, which
    // fills the full prior-message chain on the materialized rows.
    assert.equal(userMsg.message_id, 'u-user-1')
    assert.equal(userMsg.provider_uuid, 'u-user-1')
    assert.equal(userMsg.previous_message_id, undefined)
    assert.equal(userMsg.parent_uuid, undefined)

    assert.equal(asstMsg.message_id, 'u-asst-1')
    assert.equal(asstMsg.provider_uuid, 'u-asst-1')
    assert.equal(asstMsg.previous_message_id, undefined)
    assert.equal(asstMsg.parent_uuid, 'u-user-1')

    // Identity survives materialization into canonical rows, and the
    // gateway stamps the immediate-predecessor previous_message_id.
    const rows = await materialize(item)
    const userRow = rowsByRole(rows, 'user')[0]
    assert.equal(userRow.message_id, 'u-user-1')
    assert.equal(userRow.provider_uuid, 'u-user-1')
    assert.deepEqual(userRow.previous_message_id, [])
    const asstRow = rowsByRole(rows, 'assistant')[0]
    assert.equal(asstRow.message_id, 'u-asst-1')
    assert.equal(asstRow.parent_uuid, 'u-user-1')
    assert.deepEqual(asstRow.previous_message_id, ['u-user-1'])
  } finally {
    await env.cleanup()
  }
})

test('raw_frame is minimized - never a full transcript copy', async () => {
  const env = await stageEnv()
  try {
    const secret = 'SENSITIVE-PROMPT-BODY-should-not-be-copied'
    await writeTranscript(env, 'repo-a', 'sess-1', [
      {
        sessionId: 'sess-1',
        uuid: 'u-user-1',
        parentUuid: null,
        type: 'user',
        subtype: 'plain',
        message: { role: 'user', content: secret },
        timestamp: '2026-05-20T10:00:00.000Z',
        // A large native-only field that must NOT be carried into raw_frame.
        toolUseResult: { stdout: 'x'.repeat(5000) },
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const { ctx } = runContext()
    const [item] = await collectItems(provider.run(ctx))
    assert.ok(item)
    const [msg] = value(item).messages

    const rawFrame = msg.raw_frame
    assert.ok(rawFrame, 'raw_frame present')
    // Minimized identity stub only.
    assert.equal(rawFrame.uuid, 'u-user-1')
    assert.equal(rawFrame.type, 'user')
    assert.equal(rawFrame.subtype, 'plain')
    assert.equal(typeof rawFrame.timestamp, 'string')
    // No content, no nested message, no big native blobs.
    assert.equal(rawFrame.message, undefined)
    assert.equal(rawFrame.content, undefined)
    assert.equal(rawFrame.toolUseResult, undefined)
    const serialized = JSON.stringify(rawFrame)
    assert.ok(!serialized.includes(secret), 'prompt body not copied into raw_frame')
    assert.ok(serialized.length < 500, `raw_frame stays small (${serialized.length} bytes)`)
  } finally {
    await env.cleanup()
  }
})

test('reruns are deterministic (idempotent items and rows)', async () => {
  const env = await stageEnv()
  try {
    const filePath = await writeTranscript(env, 'repo-a', 'sess-1', conversationRows('sess-1'))
    await appendSessionContext(env.stateFile, {
      session_id: 'sess-1',
      transcript_path: filePath,
      cwd: '/work/repo-a',
      git_branch: 'main',
      ts: '2026-05-20T10:00:06.000Z',
    })
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })

    const first = await collectItems(provider.run(runContext().ctx))
    const second = await collectItems(provider.run(runContext().ctx))
    assert.deepEqual(first, second, 'yielded items are identical across runs')

    const firstItem = first[0]
    const secondItem = second[0]
    assert.ok(firstItem)
    assert.ok(secondItem)
    const rowsFirst = await materialize(firstItem)
    const rowsSecond = await materialize(secondItem)
    assert.deepEqual(rowsFirst, rowsSecond, 'materialized rows are identical across runs')
  } finally {
    await env.cleanup()
  }
})

test('sessions are grouped into one item each, across multiple files', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-a', conversationRows('sess-a'))
    await writeTranscript(env, 'repo-b', 'sess-b', [
      {
        sessionId: 'sess-b',
        uuid: 'b-user-1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'just one turn' },
        timestamp: '2026-05-21T08:00:00.000Z',
      },
    ])

    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const items = await collectItems(provider.run(runContext().ctx))
    assert.equal(items.length, 2)

    const byId = new Map(items.map((i) => [value(i).session_id, i]))
    assert.deepEqual([...byId.keys()].sort(), ['sess-a', 'sess-b'])
    const itemA = byId.get('sess-a')
    const itemB = byId.get('sess-b')
    assert.ok(itemA)
    assert.ok(itemB)
    assert.equal(value(itemA).messages.length, 2)
    assert.equal(value(itemB).messages.length, 1)
    // No message bleeds across sessions.
    for (const m of value(itemA).messages) {
      assert.ok(/** @type {string} */ (m.message_id).startsWith('u-'))
    }
    assert.equal(value(itemB).messages[0].message_id, 'b-user-1')
  } finally {
    await env.cleanup()
  }
})

test('grouping keys on the entry session id, not the file name', async () => {
  const env = await stageEnv()
  try {
    // One file, two interleaved sessions.
    await writeRawTranscript(env, 'repo-a', 'mixed.jsonl', [
      {
        sessionId: 'sess-x',
        uuid: 'x-1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'x hello' },
        timestamp: '2026-05-20T10:00:00.000Z',
      },
      {
        sessionId: 'sess-y',
        uuid: 'y-1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'y hello' },
        timestamp: '2026-05-20T10:00:01.000Z',
      },
    ])

    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const items = await collectItems(provider.run(runContext().ctx))
    const ids = items.map((i) => value(i).session_id).sort()
    assert.deepEqual(ids, ['sess-x', 'sess-y'])
  } finally {
    await env.cleanup()
  }
})

test('since bound filters out messages older than the window', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-1', [
      {
        sessionId: 'sess-1',
        uuid: 'u-old',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'old turn' },
        timestamp: '2026-05-01T00:00:00.000Z',
      },
      {
        sessionId: 'sess-1',
        uuid: 'u-new',
        parentUuid: 'u-old',
        type: 'assistant',
        message: { role: 'assistant', content: 'new turn' },
        timestamp: '2026-05-10T00:00:00.000Z',
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const { ctx } = runContext({ since: '2026-05-05T00:00:00.000Z' })
    const [item] = await collectItems(provider.run(ctx))
    assert.ok(item)
    const messages = value(item).messages
    assert.equal(messages.length, 1)
    assert.equal(messages[0].message_id, 'u-new')
  } finally {
    await env.cleanup()
  }
})

test('subagent rows carry the spawning tool call from the meta sidecar', async () => {
  const env = await stageEnv()
  try {
    // Main session: an assistant turn that spawns the subagent via an
    // Agent tool_use whose id the sidecar records.
    await writeTranscript(env, 'repo-a', 'sess-1', [
      {
        sessionId: 'sess-1',
        uuid: 'u-asst-1',
        parentUuid: null,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_spawn', name: 'Agent', input: { subagent_type: 'Explore' } }],
        },
        timestamp: '2026-05-20T10:00:00.000Z',
      },
    ])
    // Subagent transcript + sidecar under the session's subagents/ dir.
    await writeSubagent(env, 'repo-a', 'sess-1', 'a7325fc7bf7423540', [
      {
        sessionId: 'sess-1',
        uuid: 'sa-asst-1',
        parentUuid: null,
        type: 'assistant',
        isSidechain: true,
        agentId: 'a7325fc7bf7423540',
        message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] },
        timestamp: '2026-05-20T10:00:02.000Z',
      },
    ], { agentType: 'Explore', description: 'Find X', toolUseId: 'toolu_spawn' })

    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const items = await collectItems(provider.run(runContext().ctx))
    // The main session file and the subagent file are walked separately,
    // so flatten rows across every yielded item before asserting.
    const rows = (await Promise.all(items.map(materialize))).flat()

    // The subagent's row points back at the spawning tool call; the
    // main-loop assistant row does not.
    const subagentRow = rows.find((r) => r.agent_id === 'a7325fc7bf7423540')
    assert.ok(subagentRow, 'subagent row present')
    assert.equal(
      /** @type {any} */ (subagentRow.attributes).claude.spawned_by_tool_use_id,
      'toolu_spawn'
    )
    const mainRow = rows.find((r) => r.tool_call_id === 'toolu_spawn')
    assert.ok(mainRow, 'main-loop spawning tool_call row present')
    assert.equal(mainRow.agent_id, undefined)
    assert.equal(/** @type {any} */ (mainRow.attributes)?.claude?.spawned_by_tool_use_id, undefined)
  } finally {
    await env.cleanup()
  }
})

/**
 * A session that spawns a fork subagent, laid out the way Claude Code writes
 * one: the parent's spawning call and its result in the main transcript, and
 * a fork transcript that opens with its own copy of both (new uuids,
 * `isSidechain`, the fork's `agentId`, the parent's timestamps) before the
 * fork's own work. The copied result line is `[tool_result, text]`.
 *
 * @param {{ homeDir: string }} env
 */
async function writeForkSession(env) {
  const transcriptPath = await writeTranscript(env, 'repo-a', 'sess-fork', [
    {
      sessionId: 'sess-fork', uuid: 'p-call', parentUuid: null, type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fork', name: 'Agent', input: { prompt: 'do it' } }] },
      timestamp: '2026-05-20T10:00:00.000Z',
    },
    {
      sessionId: 'sess-fork', uuid: 'p-result', parentUuid: 'p-call', type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fork', content: 'the fork finished' }] },
      timestamp: '2026-05-20T10:00:00.006Z',
    },
    // The import takes a result once a reply follows it (LLP 0654).
    {
      sessionId: 'sess-fork', uuid: 'p-reply', parentUuid: 'p-result', type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      timestamp: '2026-05-20T10:00:02.000Z',
    },
  ])
  await writeSubagent(env, 'repo-a', 'sess-fork', 'afork1', [
    {
      sessionId: 'sess-fork', uuid: 'f-call', parentUuid: null, type: 'assistant', isSidechain: true, agentId: 'afork1',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fork', name: 'Agent', input: { prompt: 'do it' } }] },
      timestamp: '2026-05-20T10:00:00.000Z',
    },
    {
      sessionId: 'sess-fork', uuid: 'f-result', parentUuid: 'f-call', type: 'user', isSidechain: true, agentId: 'afork1',
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_fork', content: 'fork started' },
        { type: 'text', text: 'You are a worker fork.' },
      ] },
      timestamp: '2026-05-20T10:00:00.002Z',
    },
    {
      sessionId: 'sess-fork', uuid: 'f-work', parentUuid: 'f-result', type: 'assistant', isSidechain: true, agentId: 'afork1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'working on it' }] },
      timestamp: '2026-05-20T10:00:01.000Z',
    },
  ], { agentType: 'fork', isFork: true, description: 'Do it', toolUseId: 'toolu_fork' })
  return transcriptPath
}

test('a fork subagent\'s copy of its spawning call is not stored a second time (#3056)', async () => {
  const env = await stageEnv()
  try {
    await writeForkSession(env)
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const items = await collectItems(provider.run(runContext().ctx))
    const rows = (await Promise.all(items.map(materialize))).flat()

    // One call and one result, both the parent's lines.
    const spawnRows = rows.filter((r) => r.tool_call_id === 'toolu_fork')
    assert.deepEqual(spawnRows.map((r) => r.part_id).sort(), ['p-call#0', 'p-result#0'])
    // The fork's own text keeps the part id its position gave it before.
    const forkText = rows.find((r) => r.message_id === 'f-result')
    assert.equal(forkText?.part_id, 'f-result#1')
    assert.equal(rows.filter((r) => r.message_id === 'f-result').length, 1)
    // The fork's own work is untouched.
    assert.ok(rows.some((r) => r.part_id === 'f-work#0'))
    assert.equal(rows.some((r) => r.message_id === 'f-call'), false)
  } finally {
    await env.cleanup()
  }
})

test('the tool-id index hands a lookup the parent\'s spawning lines, not the fork\'s copies (#3056)', async () => {
  const env = await stageEnv()
  try {
    const transcriptPath = await writeForkSession(env)
    const index = indexTranscriptEntries(await loadTranscript({ transcriptPath, projectsDir: path.join(env.homeDir, '.claude', 'projects'), sessionId: 'sess-fork' }))
    assert.equal(index.byToolCallId.get('toolu_fork')?.provider_uuid, 'p-call')
    assert.equal(index.byToolUseId.get('toolu_fork')?.provider_uuid, 'p-result')
  } finally {
    await env.cleanup()
  }
})

test('missing transcript root yields nothing without throwing', async () => {
  const env = await stageEnv()
  try {
    const provider = createClaudeBackfillProvider({
      homeDir: path.join(env.homeDir, 'does-not-exist'),
      stateFile: env.stateFile,
    })
    const items = await collectItems(provider.run(runContext().ctx))
    assert.equal(items.length, 0)
  } finally {
    await env.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Repo recovery for pre-LLP-0032 sessions (deriveRepo fallback)
// ---------------------------------------------------------------------------

/**
 * A one-turn session whose transcript line carries a `cwd` (as Claude Code
 * stamps it) but for which no session-context record exists: the shape of a
 * session recorded before the hook captured git identity.
 *
 * @param {string} sessionId
 * @param {string} cwd
 */
function rowsWithCwd(sessionId, cwd) {
  return [
    {
      sessionId,
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      type: 'user',
      cwd,
      message: { role: 'user', content: 'recover my repo' },
      timestamp: '2026-05-20T10:00:00.000Z',
    },
  ]
}

// The default usage-policy resolver walks the REAL filesystem for `.hypignore`
// ancestors (LLP 0050), so a developer's own policy file governing a realistic
// test cwd (e.g. one at /Users/phil/workspace) would make the provider skip
// the session and fail the test. Tests that use real-looking cwds inject this
// permissive resolver to stay hermetic.
/** @type {UsagePolicyResolver} */
const permissiveResolver = {
  resolve: () => ({ class: 'full', governedBy: null, declared: null }),
  isIgnored: () => false,
}

test('recovers git_remote/repo_root from the transcript cwd when the record predates git capture', async () => {
  const env = await stageEnv()
  try {
    // No session-context record at all: the historical shape.
    await writeTranscript(env, '-Users-phil-workspace-repo-z', 'sess-z', rowsWithCwd('sess-z', '/Users/phil/workspace/repo-z'))

    /** @type {string[]} */
    const derivedFor = []
    const provider = createClaudeBackfillProvider({
      homeDir: env.homeDir,
      stateFile: env.stateFile,
      resolver: permissiveResolver,
      deriveRepo: async (cwd) => {
        derivedFor.push(/** @type {string} */ (cwd))
        return cwd === '/Users/phil/workspace/repo-z'
          ? { git_remote: 'git@github.com:acme/repo-z.git', repo_root: '/Users/phil/workspace/repo-z' }
          : {}
      },
    })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)
    const exchange = value(item)

    // cwd recovered from the transcript line; remote + root derived from it.
    assert.equal(exchange.cwd, '/Users/phil/workspace/repo-z')
    assert.equal(exchange.git_remote, 'git@github.com:acme/repo-z.git')
    assert.equal(exchange.repo_root, '/Users/phil/workspace/repo-z')
    // head_sha is NEVER derived: current HEAD ≠ the session's HEAD.
    assert.equal(exchange.head_sha, undefined)
    assert.deepEqual(derivedFor, ['/Users/phil/workspace/repo-z'])

    // The recovered identity survives materialization into canonical rows.
    const rows = await materialize(item)
    for (const row of rows) {
      assert.equal(row.git_remote, 'git@github.com:acme/repo-z.git')
      assert.equal(row.repo_root, '/Users/phil/workspace/repo-z')
      assert.equal(row.head_sha, undefined)
    }
  } finally {
    await env.cleanup()
  }
})

test('record-provided remote wins; no derivation is attempted', async () => {
  const env = await stageEnv()
  try {
    const filePath = await writeTranscript(env, 'repo-a', 'sess-1', rowsWithCwd('sess-1', '/transcript/cwd'))
    await appendSessionContext(env.stateFile, {
      session_id: 'sess-1',
      transcript_path: filePath,
      cwd: '/work/repo-a',
      git_branch: 'main',
      git_remote: 'git@github.com:acme/repo-a.git',
      head_sha: '0123456789abcdef0123456789abcdef01234567',
      repo_root: '/work/repo-a',
      ts: '2026-05-20T10:00:06.000Z',
    })

    let derivations = 0
    const provider = createClaudeBackfillProvider({
      homeDir: env.homeDir,
      stateFile: env.stateFile,
      deriveRepo: async () => { derivations += 1; return {} },
    })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)
    const exchange = value(item)
    // The record won across the board; the transcript cwd was not consulted.
    assert.equal(exchange.cwd, '/work/repo-a')
    assert.equal(exchange.git_remote, 'git@github.com:acme/repo-a.git')
    assert.equal(exchange.repo_root, '/work/repo-a')
    assert.equal(exchange.head_sha, '0123456789abcdef0123456789abcdef01234567')
    assert.equal(derivations, 0, 'no git derivation when the record already has a remote')
  } finally {
    await env.cleanup()
  }
})

test('derivation is memoized per cwd across sessions', async () => {
  const env = await stageEnv()
  try {
    // Three sessions: two share a cwd, one is distinct.
    await writeTranscript(env, 'p1', 'sess-1', rowsWithCwd('sess-1', '/repo/one'))
    await writeTranscript(env, 'p1', 'sess-2', rowsWithCwd('sess-2', '/repo/one'))
    await writeTranscript(env, 'p2', 'sess-3', rowsWithCwd('sess-3', '/repo/two'))

    /** @type {string[]} */
    const derivedFor = []
    const provider = createClaudeBackfillProvider({
      homeDir: env.homeDir,
      stateFile: env.stateFile,
      deriveRepo: async (cwd) => {
        derivedFor.push(/** @type {string} */ (cwd))
        return { git_remote: `remote-for:${cwd}` }
      },
    })
    const { ctx, entries } = runContext()
    const items = await collectItems(provider.run(ctx))
    assert.equal(items.length, 3)
    // Two distinct cwds → exactly two derivations despite three sessions.
    assert.deepEqual(derivedFor.sort(), ['/repo/one', '/repo/two'])
    // The summary line counts them, so a history that is slow because it
    // spans many folders says so in the log.
    const done = entries.find((entry) => entry.message === 'claude.backfill.scan_complete')
    assert.equal(done?.fields?.repo_probes, 2)
    assert.equal(typeof done?.fields?.repo_probe_ms, 'number')

    const byCwd = new Map(items.map((i) => [value(i).cwd, value(i).git_remote]))
    assert.equal(byCwd.get('/repo/one'), 'remote-for:/repo/one')
    assert.equal(byCwd.get('/repo/two'), 'remote-for:/repo/two')
  } finally {
    await env.cleanup()
  }
})

test('recovers git_remote from the record cwd when the record predates git capture', async () => {
  const env = await stageEnv()
  try {
    // The canonical pre-0032 shape (LLP 0032): a session-context record EXISTS
    // (cwd and git_branch were captured) but predates git-remote capture, so
    // it carries no git_remote/head_sha/repo_root. The record's cwd differs
    // from the transcript line's cwd to prove derivation keys on `record.cwd`
    // (the `record?.cwd ?? transcriptCwd` precedence), not the transcript line.
    // The line is in that repository, so its rows get the columns (LLP 0654).
    const filePath = await writeTranscript(
      env,
      '-Users-phil-workspace-repo-canon',
      'sess-canon',
      rowsWithCwd('sess-canon', '/Users/phil/workspace/repo-canon/src')
    )
    await appendSessionContext(env.stateFile, {
      session_id: 'sess-canon',
      transcript_path: filePath,
      cwd: '/Users/phil/workspace/repo-canon',
      git_branch: 'feature/recover',
      // git_remote / head_sha / repo_root deliberately omitted (pre-0032).
      ts: '2026-05-20T10:00:06.000Z',
    })

    /** @type {string[]} */
    const derivedFor = []
    const provider = createClaudeBackfillProvider({
      homeDir: env.homeDir,
      stateFile: env.stateFile,
      resolver: permissiveResolver,
      deriveRepo: async (cwd) => {
        derivedFor.push(/** @type {string} */ (cwd))
        return cwd === '/Users/phil/workspace/repo-canon'
          ? { git_remote: 'git@github.com:acme/repo-canon.git', repo_root: '/Users/phil/workspace/repo-canon' }
          : {}
      },
    })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)
    const exchange = value(item)

    // Derivation keyed on the RECORD's cwd, not the transcript line's cwd.
    assert.deepEqual(derivedFor, ['/Users/phil/workspace/repo-canon'])
    assert.equal(exchange.cwd, '/Users/phil/workspace/repo-canon')
    // The record's captured fields survive and the recovered remote lands.
    assert.equal(exchange.git_branch, 'feature/recover')
    assert.equal(exchange.git_remote, 'git@github.com:acme/repo-canon.git')
    assert.equal(exchange.repo_root, '/Users/phil/workspace/repo-canon')
    // head_sha is NEVER derived: current HEAD ≠ the session's HEAD.
    assert.equal(exchange.head_sha, undefined)

    // The recovered identity survives materialization into canonical rows.
    const rows = await materialize(item)
    for (const row of rows) {
      assert.equal(row.git_remote, 'git@github.com:acme/repo-canon.git')
      assert.equal(row.repo_root, '/Users/phil/workspace/repo-canon')
      assert.equal(row.head_sha, undefined)
    }
  } finally {
    await env.cleanup()
  }
})

test('record repo_root is preserved when only the remote is derived', async () => {
  const env = await stageEnv()
  try {
    // A partial pre-0032 record: the hook captured an authoritative repo_root
    // (`git rev-parse --show-toplevel`) but no git_remote. Derivation must
    // recover the remote WITHOUT clobbering the record's repo_root, even when
    // the probe (run later / in a shifted worktree) reports a different
    // toplevel. This guards the `&& !exchange.repo_root` clause: drop it and
    // the derived repo_root would overwrite the record's authoritative value.
    const filePath = await writeTranscript(env, 'repo-partial', 'sess-partial', rowsWithCwd('sess-partial', '/transcript/line/cwd'))
    await appendSessionContext(env.stateFile, {
      session_id: 'sess-partial',
      transcript_path: filePath,
      cwd: '/work/repo-partial',
      git_branch: 'main',
      // git_remote omitted; repo_root present and authoritative.
      repo_root: '/work/repo-partial',
      ts: '2026-05-20T10:00:06.000Z',
    })

    let derivations = 0
    const provider = createClaudeBackfillProvider({
      homeDir: env.homeDir,
      stateFile: env.stateFile,
      deriveRepo: async () => {
        derivations += 1
        // The probe reports a DIFFERENT toplevel than the record's repo_root.
        return { git_remote: 'git@github.com:acme/repo-partial.git', repo_root: '/elsewhere/worktree' }
      },
    })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)
    const exchange = value(item)

    // Derivation ran (the record had no remote), and the remote landed...
    assert.equal(derivations, 1)
    assert.equal(exchange.git_remote, 'git@github.com:acme/repo-partial.git')
    // ...but the record's repo_root was NOT overwritten by the derived one.
    assert.equal(exchange.repo_root, '/work/repo-partial')
  } finally {
    await env.cleanup()
  }
})

test('an already-aborted signal stops the scan before any session is projected', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-abort', 'sess-abort', conversationRows('sess-abort'))
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })

    // Sanity: the same transcript yields an item when the run is not aborted.
    const items = await collectItems(provider.run(runContext().ctx))
    assert.equal(items.length, 1)

    const controller = new AbortController()
    controller.abort()
    const aborted = await collectItems(provider.run({ ...runContext().ctx, signal: controller.signal }))
    assert.equal(aborted.length, 0)
  } finally {
    await env.cleanup()
  }
})

test('transcript toolUseResult is promoted onto the backfilled row', async () => {
  const env = await stageEnv()
  try {
    // The structured result Claude Code writes only to the transcript.
    const toolUseResult = {
      filePath: '/work/a.txt',
      interrupted: false,
      structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }],
    }
    await writeTranscript(env, 'repo-a', 'sess-tur', [
      {
        sessionId: 'sess-tur',
        uuid: 'u-user-1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'edit the file' },
        timestamp: '2026-05-20T10:00:00.000Z',
      },
      {
        sessionId: 'sess-tur',
        uuid: 'u-asst-1',
        parentUuid: 'u-user-1',
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_x', name: 'Edit', input: { file_path: '/work/a.txt' } }],
        },
        timestamp: '2026-05-20T10:00:05.000Z',
      },
      {
        sessionId: 'sess-tur',
        uuid: 'u-result-1',
        parentUuid: 'u-asst-1',
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'ok' }] },
        toolUseResult,
        timestamp: '2026-05-20T10:00:06.000Z',
      },
      {
        sessionId: 'sess-tur',
        uuid: 'u-asst-2',
        parentUuid: 'u-result-1',
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        timestamp: '2026-05-20T10:00:07.000Z',
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)

    const rows = await materialize(item)
    const resultRow = rows.find((r) => r.part_type === 'tool_result')
    assert.ok(resultRow)
    assert.deepEqual(/** @type {any} */ (resultRow.attributes).claude.tool_use_result, toolUseResult)
    // Only the line that carried toolUseResult gets the attribute.
    for (const row of rows) {
      if (row === resultRow) continue
      assert.equal(/** @type {any} */ (row.attributes)?.claude?.tool_use_result, undefined)
    }
  } finally {
    await env.cleanup()
  }
})

test('transcript origin and promptSource are promoted onto the backfilled row', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', 'sess-origin', [
      {
        sessionId: 'sess-origin',
        uuid: 'u-typed',
        parentUuid: null,
        type: 'user',
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: { role: 'user', content: 'edit the file' },
        timestamp: '2026-10-20T10:00:00.000Z',
      },
      {
        sessionId: 'sess-origin',
        uuid: 'u-asst',
        parentUuid: 'u-typed',
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_x', name: 'Edit', input: { file_path: '/work/a.txt' } }],
        },
        timestamp: '2026-10-20T10:00:05.000Z',
      },
      {
        sessionId: 'sess-origin',
        uuid: 'u-result',
        parentUuid: 'u-asst',
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'ok' }] },
        toolUseResult: { filePath: '/work/a.txt' },
        timestamp: '2026-10-20T10:00:06.000Z',
      },
      {
        sessionId: 'sess-origin',
        uuid: 'u-notify',
        parentUuid: 'u-result',
        type: 'user',
        origin: { kind: 'task-notification' },
        promptSource: 'system',
        message: { role: 'user', content: '<task-notification>agent done</task-notification>' },
        timestamp: '2026-10-20T10:00:07.000Z',
      },
      {
        sessionId: 'sess-origin',
        uuid: 'u-reply',
        parentUuid: 'u-notify',
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        timestamp: '2026-10-20T10:00:08.000Z',
      },
    ])
    const provider = createClaudeBackfillProvider({ homeDir: env.homeDir, stateFile: env.stateFile })
    const [item] = await collectItems(provider.run(runContext().ctx))
    assert.ok(item)

    const rows = await materialize(item)
    const byId = new Map(rows.map((r) => [r.message_id, /** @type {any} */ (r.attributes)?.claude]))

    // A typed turn carries the positive human marker, verbatim.
    assert.deepEqual(byId.get('u-typed').origin, { kind: 'human' })
    assert.equal(byId.get('u-typed').prompt_source, 'typed')
    // An injected user-role turn carries its own kind, so it is not
    // mistaken for a human prompt.
    assert.deepEqual(byId.get('u-notify').origin, { kind: 'task-notification' })
    assert.equal(byId.get('u-notify').prompt_source, 'system')
    // Lines without the fields gain nothing, and keep what they had.
    assert.equal(byId.get('u-result').origin, undefined)
    assert.equal(byId.get('u-result').prompt_source, undefined)
    assert.deepEqual(byId.get('u-result').tool_use_result, { filePath: '/work/a.txt' })
    assert.equal(byId.get('u-asst')?.origin, undefined)
  } finally {
    await env.cleanup()
  }
})

// ---------------------------------------------------------------------------
// A long session, handed on in parts
// ---------------------------------------------------------------------------

const LONG = 'sess-long'

/**
 * Eight messages: a prompt from another folder, two tool calls with their
 * results, a subagent's two lines between them, and a last reply.
 *
 * @param {string} [entrypoint]
 */
function longSession(entrypoint) {
  /** @param {string} name @param {Record<string, unknown>} rest */
  const line = (name, rest) => ({ sessionId: LONG, uuid: name, entrypoint, cwd: '/work/open', ...rest })
  /** @param {string} name @param {unknown[]} content @param {Record<string, unknown>} [rest] */
  const said = (name, content, rest) => line(name, { type: 'assistant', message: { role: 'assistant', id: `msg-${name}`, content, usage: { input_tokens: 1, output_tokens: 1 } }, ...rest })
  /** @param {string} name @param {string} id */
  const result = (name, id) => line(name, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'text' }] } })
  const agent = { isSidechain: true, agentId: 'a1' }
  return [
    line('first', { type: 'user', cwd: '/work/first', origin: { kind: 'human' }, message: { role: 'user', content: 'go' } }),
    said('call-1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    said('side-1', [{ type: 'text', text: 'aside' }], agent),
    result('result-1', 't1'),
    said('call-2', [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }]),
    result('result-2', 't2'),
    said('side-2', [{ type: 'text', text: 'aside again' }], agent),
    said('last', [{ type: 'text', text: 'done' }]),
    line('title', { type: 'ai-title', aiTitle: 'a name' }),
  ].map((row, i) => ({ ...row, timestamp: new Date(Date.UTC(2026, 4, 20, 10, 0, i)).toISOString() }))
}

/**
 * One run in the runner's order: each item becomes rows before the next is read.
 *
 * @param {{ homeDir: string, stateFile: string }} env
 * @param {number | undefined} messagesPerPart
 * @param {Partial<BackfillRunContext>} [overrides]
 * @param {Partial<Parameters<typeof createClaudeBackfillProvider>[0]>} [options]
 */
async function importInParts(env, messagesPerPart, overrides, options) {
  const provider = createClaudeBackfillProvider({ ...env, messagesPerPart, ...options })
  const materializer = aiGatewayBackfillMaterializer()
  const ctx = /** @type {any} */ ({ log: captureLog().log, env: {}, storage: {}, runToken: {} })
  let items = 0
  /** @type {Record<string, unknown>[]} */
  const rows = []
  for await (const yielded of provider.run({ ...runContext().ctx, ...overrides })) {
    if (yielded.type === 'event') continue
    items++
    rows.push(...await materializer.materialize(/** @type {BackfillItem} */ (yielded), ctx))
  }
  return { items, rows }
}

/**
 * A runner whose storage finds what it stored before, as the real one does.
 *
 * @param {{ homeDir: string }} env
 * @param {BackfillContribution} provider
 * @param {(writes: number, rows: Record<string, unknown>[]) => void} onWrite called before each write
 */
function stageStoredRunner(env, provider, onWrite) {
  const { ctx, appended, materializers } = stageRunner(env, provider)
  materializers.register(aiGatewayBackfillMaterializer())
  const storage = /** @type {any} */ (ctx.storage)
  storage.discoverCachePartitions = async () => [{ dataset: DATASET_NAME, partition: {}, path: 'p', epoch: 1 }]
  storage.readRows = async function* () { yield* [...appended] }
  storage.readSpooledRows = async function* () {}
  const append = storage.appendRows
  let writes = 0
  storage.appendRows = async (/** @type {any[]} */ ...args) => {
    onWrite(++writes, args[2])
    return append(...args)
  }
  const run = () => runBackfillProvider({ ctx, provider: 'claude', dryRun: false, devRunId: 'parts', sweep: true })
  return { appended, run }
}

test('a session in parts gives the rows of the whole session', async () => {
  const env = await stageEnv()
  const owners = new Map([['claude-desktop', { client: 'claude-desktop', plugin: '@hypaware/claude-desktop', configured: true }]])
  const resolver = createUsagePolicyResolver({
    existsSync: (p) => p === path.resolve('/work/first/.hypignore'),
    readFileSync: () => 'ignore\n',
  })
  try {
    for (const entrypoint of ['cli', 'claude-desktop']) {
      const lines = longSession(entrypoint)
      await writeRawTranscript(env, 'repo-a', 'one.jsonl', lines)
      // The same session in a second file is an item of its own, as before.
      await writeRawTranscript(env, 'repo-a', 'two.jsonl', lines.slice(3))
      for (const policy of [undefined, resolver]) {
        const whole = await importInParts(env, undefined, { entrypointOwners: owners }, { resolver: policy })
        assert.equal(whole.items, 2)
        assert.equal(whole.rows[0].message_index, policy ? 1 : 0, 'a session need not start at 0')
        assert.equal(whole.rows[0].client_name, entrypoint === 'cli' ? 'claude' : 'claude-desktop')
        assert.deepEqual(whole.rows.filter((row) => row.part_type === 'tool_result').map((row) => row.tool_name), ['Bash', 'Read', undefined, 'Read'])
        for (const size of [1, 2, 3, 5]) {
          const parts = await importInParts(env, size, { entrypointOwners: owners }, { resolver: policy })
          assert.ok(parts.items > 2)
          assert.deepEqual(parts.rows, whole.rows, `${entrypoint}, ${size} messages in a part`)
        }
      }
    }
  } finally {
    await env.cleanup()
  }
})

test('a folder-limited import and a dry run get a session whole', async () => {
  const env = await stageEnv()
  try {
    await writeTranscript(env, 'repo-a', LONG, longSession())
    assert.equal((await importInParts(env, 2)).items, 5)
    assert.equal((await importInParts(env, 2, { folder: path.resolve('/work/open') })).items, 1)
    assert.equal((await importInParts(env, 2, { dryRun: true })).items, 1)
  } finally {
    await env.cleanup()
  }
})

test('an import that stops after the first part is completed by the next, and then only new lines are written', async () => {
  const env = await stageEnv()
  try {
    const file = await writeTranscript(env, 'repo-a', LONG, longSession())
    const whole = await importInParts(env, undefined)
    const provider = createClaudeBackfillProvider({ ...env, messagesPerPart: 2 })
    const { appended, run } = stageStoredRunner(env, provider, (writes) => { if (writes === 2) throw new Error('stopped') })

    assert.equal((await run()).ok, false)
    assert.equal(appended.length, 2)
    assert.equal((await run()).ok, true)
    assert.deepEqual(appended, whole.rows)

    await fs.appendFile(file, JSON.stringify({ ...longSession()[7], uuid: 'later', timestamp: '2026-05-20T11:00:00.000Z' }) + '\n')
    await run()
    assert.deepEqual(appended.slice(whole.rows.length).map((row) => [row.message_id, row.previous_message_id, row.message_index]), [['later', ['last'], 8]])
  } finally {
    await env.cleanup()
  }
})

test('a session stops when its rules change between two parts, and a later sweep completes it', async () => {
  const FIRST = path.resolve('/work/first')
  const VISITED = path.resolve('/work/visited')
  const copied = '0000000c-0000-4000-8000-000000000001'
  // Only the first part names VISITED and holds the copied line. The title goes by FIRST.
  const lines = longSession().map((row) => row.uuid === 'call-1' ? { ...row, uuid: copied, cwd: VISITED } : row)
  // A later file with the same copied line and a reply of its own.
  const copy = conversationRows('sess-copy').map((row, i) => ({ ...row, uuid: i ? 'copy-goes-on' : copied }))
  /** @param {SessionIgnoreSet} ignores @param {string} id */
  const ignore = (ignores, id) => {
    ignores.add(id)
    assert.ok(writeSessionForkFingerprint(ignores.stateDir, id, { head: [copied], own: [copied], ownStart: 0 }))
    return () => ignores.delete(id)
  }
  /** @type {Array<[string, Record<string, string>, (change: { ignores: SessionIgnoreSet, marks: Map<string, string> }) => () => void, string?]>} */
  const changes = [
    ['the session', {}, ({ ignores }) => ignore(ignores, LONG)],
    ['the session it was copied from', {}, ({ ignores }) => ignore(ignores, 'sess-parent')],
    ['the mark alone', {}, ({ ignores }) => { ignores.add(LONG); return () => ignores.delete(LONG) }],
    // The mark is there before the run, only the fingerprint comes in between.
    ['the fingerprint alone', {}, ({ ignores }) => ignore(ignores, 'sess-parent'), 'sess-parent'],
    ['a folder, to ignore', {}, ({ marks }) => { marks.set(VISITED, 'ignore'); return () => marks.delete(VISITED) }],
    ['a folder, to local-only', {}, ({ marks }) => { marks.set(VISITED, 'local-only'); return () => marks.delete(VISITED) }],
    ['a folder, to a looser class', { [FIRST]: 'local-only', [VISITED]: 'local-only' }, ({ marks }) => { marks.delete(FIRST); return () => marks.set(FIRST, 'local-only') }],
  ]
  for (const [name, before, change, marked] of changes) {
    const env = await stageEnv()
    try {
      await writeTranscript(env, 'repo-a', LONG, lines)
      await writeTranscript(env, 'repo-b', 'sess-other', conversationRows('sess-other'))
      await writeTranscript(env, 'repo-c', 'sess-copy', copy)
      const marks = new Map(Object.entries(before))
      const ignores = new SessionIgnoreSet(path.join(env.homeDir, 'ignores'))
      if (marked) ignores.add(marked)
      const options = {
        // The importer reads the store itself, as in a process beside the recorder.
        ignoredSessions: new SessionIgnoreSet(ignores.stateDir),
        resolver: createUsagePolicyResolver({
          ttlMs: 0,
          existsSync: (p) => marks.has(path.dirname(p)) && path.basename(p) === '.hypignore',
          readFileSync: (p) => marks.get(path.dirname(String(p))) ?? '',
        }),
      }
      /** @param {Record<string, unknown>[]} rows @param {string} id */
      const of = (rows, id) => rows.filter((row) => row.session_id === id)
      const whole = (await importInParts(env, undefined, {}, options)).rows

      const provider = createClaudeBackfillProvider({ ...env, ...options, messagesPerPart: 2 })
      /** @type {(() => void) | undefined} */
      let undo
      const { appended, run } = stageStoredRunner(env, provider, (_, rows) => {
        if (rows[0].session_id === LONG) undo ??= change({ ignores, marks })
      })
      assert.equal((await run()).ok, true)
      assert.deepEqual(of(appended, LONG), of(whole, LONG).slice(0, 2), `${name}: no further part`)
      assert.deepEqual(of(appended, 'sess-other'), of(whole, 'sess-other'), `${name}: the next file is imported`)
      const own = of(appended, 'sess-copy').some((row) => row.message_id === 'copy-goes-on')
      assert.equal(own, loadSessionForkFingerprints(ignores.stateDir).length === 0, `${name}: the copy in a later file goes by the new list`)

      undo?.()
      assert.equal((await run()).ok, true)
      assert.deepEqual(of(appended, LONG), of(whole, LONG), `${name}: the rest arrives once, with its links`)
      assert.equal((await run()).scanned, 0, `${name}: and the file is not read again`)
    } finally {
      await env.cleanup()
    }
  }
})
