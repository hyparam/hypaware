// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createClaudeBackfillProvider } from '../../hypaware-core/plugins-workspace/claude/src/backfill.js'

/**
 * @import { BackfillItem, BackfillRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

const SESSION = 'sess-desktop'
const LIVE = { session_id: SESSION, client_name: 'claude', conversation_source: 'claude_code' }

/** @param {string} uuid @param {string | undefined} timestamp */
function line(uuid, timestamp) {
  return {
    sessionId: SESSION, uuid, parentUuid: null, type: 'user', cwd: '/work/repo-a',
    entrypoint: 'claude-desktop', timestamp, message: { role: 'user', content: `text of ${uuid}` },
  }
}

/** One message before live recording began, one it recorded, and one it missed. */
const LINES = [
  line('before', '2026-05-20T10:00:00.000Z'),
  line('recorded', '2026-05-20T10:01:00.000Z'),
  line('missed', '2026-05-20T10:02:00.000Z'),
]

/**
 * Storage holding `committed` and `pending` rows, counting its reads.
 *
 * @param {{ committed?: Record<string, unknown>[], pending?: Record<string, unknown>[] }} rows
 */
function storageWith({ committed = [], pending = [] }) {
  const reads = { committed: 0, pending: 0 }
  return {
    reads,
    storage: {
      async discoverCachePartitions() { return [{ path: 'messages' }] },
      /** @param {string} _path @param {string[]} _columns @param {Record<string, string[]>} where */
      async *readRowsWhere(_path, _columns, where) {
        reads.committed += 1
        yield* committed.filter((row) => Object.entries(where).every(([key, values]) => values.includes(String(row[key]))))
      },
      async *readSpooledRows() {
        reads.pending += 1
        yield* pending
      },
    },
  }
}

/**
 * @param {{ storage?: unknown, detached?: string[], container?: boolean, lines?: unknown[], sweeps?: number, configured?: boolean }} opts
 */
async function importDesktop(opts) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-live-gap-'))
  try {
    const dir = opts.container
      ? path.join(homeDir, 'Library', 'Application Support', 'Claude-3p', 'local-agent-mode-sessions', 'a', 'b', 'local_c', '.claude', 'projects', 'repo')
      : path.join(homeDir, '.claude', 'projects', 'repo')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, `${SESSION}.jsonl`), (opts.lines ?? LINES).map((l) => JSON.stringify(l)).join('\n') + '\n')
    const provider = createClaudeBackfillProvider({ homeDir, stateFile: path.join(homeDir, 'context.jsonl'), deriveRepo: async () => ({}) })
    /** @type {{ message: string, fields?: Record<string, unknown> }[]} */
    const logs = []
    const at = (/** @type {string} */ message, /** @type {Record<string, unknown>=} */ fields) => { logs.push({ message, fields }) }
    const configured = opts.configured === true
    const ctx = /** @type {BackfillRunContext} */ (/** @type {unknown} */ ({
      env: {}, cacheRoot: homeDir, dryRun: false,
      log: { debug: at, info: at, warn: at, error: at },
      storage: opts.storage ?? {},
      sweep: opts.sweeps !== undefined,
      entrypointOwners: new Map([
        ['claude-desktop', { client: 'claude-desktop', plugin: '@hypaware/claude-desktop', configured }],
      ]),
      isPluginConfigured: (/** @type {string} */ name) => name === '@hypaware/claude' || configured,
      isPluginDetached: (/** @type {string} */ name) => (opts.detached ?? []).includes(name),
    }))
    /** @type {BackfillItem[]} */
    const items = []
    for (let pass = 0; pass < (opts.sweeps ?? 1); pass++) {
      for await (const item of provider.run(ctx)) if (item.type !== 'event') items.push(/** @type {BackfillItem} */ (item))
    }
    const messages = items.flatMap((item) => /** @type {any} */ (item.value).messages)
    return { items, logs, uuids: messages.map((message) => message.message_id) }
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true })
  }
}

const recordedLive = { ...LIVE, message_created_at: '2026-05-20T10:01:00.000Z' }

// @ref LLP 0657#rule [tests]
test('a Desktop session recorded live is filled from its first live row on, as claude', async () => {
  for (const rows of [{ committed: [recordedLive] }, { pending: [recordedLive] }]) {
    const { items, uuids, logs } = await importDesktop({ storage: storageWith(rows).storage })
    assert.deepEqual(uuids, ['recorded', 'missed'])
    assert.equal(items[0].provenance?.client_name, 'claude')
    assert.equal(/** @type {any} */ (items[0].value).client_name, 'claude')
    assert.equal(/** @type {any} */ (items[0].value).messages[0].entrypoint ?? /** @type {any} */ (items[0].value).entrypoint, 'claude-desktop')
    const done = logs.find((entry) => entry.message === 'claude.backfill.scan_complete')
    assert.equal(done?.fields?.sessions_gap_filled, 1)
    assert.equal(done?.fields?.sessions_gated, 0)
  }
})

test('the earliest live row counts, wherever it is stored and in whatever form', async () => {
  const { storage } = storageWith({
    committed: [{ ...LIVE, message_created_at: new Date('2026-05-20T10:02:00.000Z') }, { ...LIVE, message_created_at: null }],
    pending: [recordedLive],
  })
  assert.deepEqual((await importDesktop({ storage })).uuids, ['recorded', 'missed'])
})

test('a line without a time stays out', async () => {
  const { storage } = storageWith({ committed: [recordedLive] })
  assert.deepEqual((await importDesktop({ storage, lines: [...LINES, line('undated', undefined)] })).uuids, ['recorded', 'missed'])
})

// @ref LLP 0657#evidence [tests]: no live row, no import
test('a Desktop session without a live row of its own stays gated', async () => {
  const others = [
    { ...recordedLive, conversation_source: 'claude' },
    { ...recordedLive, client_name: 'claude-desktop', conversation_source: 'claude-desktop' },
    { ...recordedLive, session_id: 'another-session' },
  ]
  for (const storage of [{}, storageWith({}).storage, storageWith({ committed: others, pending: others }).storage]) {
    const { items, logs } = await importDesktop({ storage })
    assert.equal(items.length, 0)
    assert.ok(logs.some((entry) => entry.message === 'claude.backfill.entrypoint_not_configured'))
  }
})

test('detaching either client, or a session in the Desktop container, stays gated without a lookup', async () => {
  for (const opts of [{ detached: ['@hypaware/claude'] }, { detached: ['@hypaware/claude-desktop'] }, { container: true }]) {
    const { storage, reads } = storageWith({ committed: [recordedLive] })
    const { items, logs } = await importDesktop({ storage, ...opts })
    assert.equal(items.length, 0)
    assert.ok(logs.some((entry) => entry.message === 'claude.backfill.entrypoint_not_configured'))
    assert.deepEqual(reads, { committed: 0, pending: 0 })
  }
})

test('with Desktop configured the whole session imports as claude-desktop, without a lookup', async () => {
  const { storage, reads } = storageWith({ committed: [recordedLive] })
  const { items, uuids } = await importDesktop({ storage, configured: true })
  assert.deepEqual(uuids, ['before', 'recorded', 'missed'])
  assert.equal(items[0].provenance?.client_name, 'claude-desktop')
  assert.deepEqual(reads, { committed: 0, pending: 0 })
})

test('a failed lookup keeps the session out and the next sweep asks again', async () => {
  let calls = 0
  const { storage } = storageWith({ committed: [recordedLive] })
  const { uuids, logs } = await importDesktop({
    sweeps: 3,
    storage: {
      ...storage,
      async discoverCachePartitions() {
        if (calls++ === 0) throw new Error('locked')
        return storage.discoverCachePartitions()
      },
    },
  })
  assert.equal(logs.filter((entry) => entry.message === 'claude.backfill.live_recording_lookup_failed').length, 1)
  assert.deepEqual(uuids, ['recorded', 'missed'], 'read again once, then skipped as unchanged')
  assert.equal(calls, 2)
})
