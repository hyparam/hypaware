// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { once } from 'node:events'
import test from 'node:test'
import extension from '../../packages/pi-extension/index.js'
import { projectPiEntries, piEntryFingerprint } from '../../hypaware-core/plugins-workspace/pi/src/projector.js'
import { SESSION_IGNORE_REFRESH_MS, createPiBackfillProvider, piSessionsRoot, readPiLines } from '../../hypaware-core/plugins-workspace/pi/src/backfill.js'
import { createStartPiSource } from '../../hypaware-core/plugins-workspace/pi/src/listener.js'
import { attachPiPlugin, piPluginPath, PI_PLUGIN_MARKER } from '../../hypaware-core/plugins-workspace/pi/src/attach.js'
import { validatePiConfig } from '../../hypaware-core/plugins-workspace/pi/src/config.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { resolveSessionIdForCli } from '../../hypaware-core/plugins-workspace/ai-gateway/src/session_command.js'
import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'
import { discoverBundledPlugins } from '../../src/core/runtime/bundled.js'
import { buildPluginCatalog } from '../../src/core/plugin_catalog.js'
import { detachClientFromDisk } from '../../src/core/config/client_detach_disk.js'

const fixture = JSON.parse(await fs.readFile(new URL('../../hypaware-core/smoke/fixtures/pi-session.json', import.meta.url), 'utf8'))
const silent = { info() {}, warn() {}, debug() {}, error() {} }
const temp = () => fs.mkdtemp(path.join(os.tmpdir(), 'hyp-pi-test-'))
const copy = () => structuredClone(fixture)

test('Pi projects stable native identities, structured tools and one net-usage carrier', () => {
  const projection = projectPiEntries(copy())
  assert.ok(projection)
  const rows = aiGatewayRowsFromProjectedExchange(projection)
  assert.equal(rows.length, 5)
  const usage = rows.map(r => /** @type {any} */ (r.attributes)?.usage).filter(Boolean)
  assert.equal(usage.length, 2)
  assert.equal(usage.reduce((n, v) => n + v.input_tokens, 0), 12)
  assert.equal(usage.reduce((n, v) => n + v.total_tokens, 0), 23)
  assert.ok(rows.some(r => r.part_type === 'tool_call' && r.tool_name === 'read' && r.tool_call_id === 'call-1'))
  assert.ok(rows.some(r => r.part_type === 'tool_result' && r.tool_name === 'read' && r.tool_call_id === 'call-1'))
  const other = copy()
  other.session.id = 'different-session'
  assert.notEqual(projectPiEntries(other)?.messages[0].message_id, projection.messages[0].message_id)
  other.session.id = fixture.session.id
  other.session.cwd = '/other/root'
  assert.notEqual(projectPiEntries(other)?.messages[0].message_id, projection.messages[0].message_id)
  assert.deepEqual(projectPiEntries(copy()), projection)
})

test('Pi marks a prompt as user input and extension-injected text as not', () => {
  const raw = copy()
  const at = (/** @type {number} */ i) => new Date(Date.UTC(2026, 8, 17, 10, 0, i)).toISOString()
  raw.entries = [
    { type: 'message', id: 'typed', parentId: null, timestamp: at(0), message: { role: 'user', content: 'fix the bug' } },
    { type: 'custom_message', id: 'injected', parentId: 'typed', timestamp: at(1), customType: 'note', content: 'extension context' },
    { type: 'message', id: 'answer', parentId: 'injected', timestamp: at(2), message: { role: 'assistant', content: 'done' } },
  ]
  const projection = projectPiEntries(raw)
  assert.deepEqual(projection?.messages.map(m => [m.role, m.is_user_input]), [['user', true], ['user', false], ['assistant', undefined]])
})

test('Pi fork copies and nested tool aggregates do not add billed usage twice', () => {
  const raw = copy()
  raw.entries[2].message.usage = { input: 99, output: 99, totalTokens: 198 }
  const inherited = new Map(raw.entries.map(e => [e.id, piEntryFingerprint(e)]))
  raw.session.id = 'fork'
  raw.entries[1].parentId = null
  raw.entries[3].firstKeptEntryId = 'rewritten-label'
  const messages = projectPiEntries(raw, { inherited })?.messages
  assert.ok(messages?.every(m => !m.attributes?.usage))
  assert.ok(messages?.some(m => m.attributes?.raw_usage))
})

test('Pi projection does not serialize payloads without a matching fork parent ID', () => {
  const raw = copy()
  raw.entries[1].message.toJSON = () => { throw new Error('unnecessary payload serialization') }
  assert.equal(projectPiEntries(raw)?.messages.length, 4)
  assert.equal(projectPiEntries(raw, { inherited: new Map([['unrelated', 'hash']]) })?.messages.length, 4)
})

test('Pi rejects unsupported headers and partial assistant messages', () => {
  const raw = copy()
  raw.session.cwd = 'relative'
  assert.equal(projectPiEntries(raw), undefined)
  raw.session.cwd = '/absolute'
  raw.session.version = 4
  assert.equal(projectPiEntries(raw), undefined)
  raw.session.version = 3
  raw.entries = [raw.entries[1]]
  raw.entries[0].message.stopReason = 'pending'
  assert.equal(projectPiEntries(raw), undefined)
  raw.entries[0].message.stopReason = 'aborted'
  raw.entries[0].message.content = []
  assert.equal(projectPiEntries(raw)?.messages.length, 1)
})

test('Shared projection honors explicit positions on every part and preserves the legacy default', () => {
  const projection = projectPiEntries(copy())
  assert.ok(projection)
  for (const [i, message] of projection.messages.entries()) message.message_index = i + 70
  assert.deepEqual(aiGatewayRowsFromProjectedExchange(projection).map(row => row.message_index), [70, 71, 71, 72, 73])
  for (const message of projection.messages) delete message.message_index
  assert.deepEqual(aiGatewayRowsFromProjectedExchange(projection).map(row => row.message_index), [0, 1, 1, 2, 3])
  assert.equal(projectPiEntries({ ...copy(), message_indices: [0, 1] }), undefined)
  for (const invalid of [-1, 0.5, NaN, Infinity, 2147483648, null, '12']) {
    projection.messages[0].message_index = /** @type {any} */ (invalid)
    assert.throws(() => aiGatewayRowsFromProjectedExchange(projection), /message_index must be a nonnegative INT32/)
  }
})

/** @param {string} root @param {any} raw @param {string} name */
async function writeSession(root, raw, name) {
  const file = path.join(root, `${name}.jsonl`)
  await fs.writeFile(file, [raw.session, ...raw.entries].map(e => JSON.stringify(e)).join('\n') + '\n')
  return file
}

/** @param {any} provider @param {any} context */
async function collect(provider, context) {
  const items = []
  const events = []
  for await (const entry of provider.run(context)) {
    if (entry.type === 'event' && entry.event === 'progress') continue
    ;(entry.type === 'event' ? events : items).push(entry)
  }
  return { items, events }
}

test('Pi recovery keeps session positions across batches, metadata and time filtering', async () => {
  const root = await temp()
  try {
    const raw = copy()
    raw.session.cwd = root
    raw.entries = Array.from({ length: 150 }, (_, i) => ({
      type: 'message', id: `order-${i}`, parentId: i ? `order-${i - 1}` : null,
      timestamp: new Date(Date.UTC(2026, 8, 17, 10, 0, i)).toISOString(),
      message: { role: 'user', content: `message ${i}` },
    }))
    raw.entries.splice(60, 0, { type: 'model_change', id: 'metadata', parentId: 'order-59', timestamp: raw.entries[59].timestamp })
    await writeSession(root, raw, 'ordered')
    const provider = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root } })
    const result = await collect(provider, { env: {}, log: silent, dryRun: true })
    const rows = result.items.flatMap(item => aiGatewayRowsFromProjectedExchange(item.value))
    assert.deepEqual(rows.map(row => row.message_index), Array.from({ length: 150 }, (_, i) => i))
    const filtered = await collect(provider, { env: {}, log: silent, dryRun: true, since: raw.entries[100].timestamp })
    const later = filtered.items.flatMap(item => aiGatewayRowsFromProjectedExchange(item.value))
    assert.equal(later[0].message_index, 99)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi recovery skips unchanged input, retries changed/partial input and honors dry-run/write failures', async () => {
  const root = await temp()
  try {
    const raw = copy()
    raw.session.cwd = root
    const file = await writeSession(root, raw, 'session')
    const provider = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root } })
    const ctx = { env: {}, storage: {}, cacheRoot: root, log: silent, dryRun: true, sweep: true, itemsFailed: 0 }
    assert.equal((await collect(provider, ctx)).items.length, 1)
    ctx.dryRun = false
    assert.equal((await collect(provider, ctx)).items.length, 1)
    assert.equal((await collect(provider, ctx)).items.length, 0)
    await fs.appendFile(file, '{"type":"message"')
    assert.equal((await collect(provider, ctx)).items.length, 1)
    await fs.appendFile(file, ',"id":"more","parentId":null,"timestamp":"2026-09-17T10:00:05Z","message":{"role":"user","content":"new"}}\n')
    assert.equal((await collect(provider, ctx)).items[0].value.messages.length, 5)
    const retry = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root } })
    for await (const item of retry.run(/** @type {any} */ (ctx))) if (item.type !== 'event') ctx.itemsFailed++
    assert.equal((await collect(retry, ctx)).items.length, 1)
    assert.equal(createPiBackfillProvider({ config: { backfill: { on_join: false } } }).sweep, undefined)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi recovery verifies fork provenance and refuses excluded/missing parents', async () => {
  const root = await temp()
  try {
    const parent = copy()
    parent.session.cwd = root
    const parentFile = await writeSession(root, parent, 'parent')
    const fork = copy()
    fork.session = { ...parent.session, id: 'child', parentSession: parentFile }
    await writeSession(root, fork, 'child')
    const ignored = new Set()
    const provider = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root }, ignoredSessions: ignored })
    const ctx = { env: {}, log: silent, dryRun: false }
    const result = await collect(provider, ctx)
    const child = result.items.find(i => i.value.session_id === 'child')
    assert.ok(child)
    assert.ok(child.value.messages.every(m => !m.attributes.usage))
    ignored.add(parent.session.id)
    assert.equal((await collect(provider, ctx)).items.length, 0)
    ignored.clear()
    await fs.unlink(parentFile)
    const missing = await collect(provider, ctx)
    assert.equal(missing.items.length, 0)
    assert.equal(missing.events.length, 1)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi recovery applies time windows, cwd policy and persisted session exclusions', async () => {
  const root = await temp()
  try {
    const raw = copy()
    raw.session.cwd = root
    await writeSession(root, raw, 'session')
    const ignored = new SessionIgnoreSet(path.join(root, 'state'))
    const provider = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root }, ignoredSessions: ignored })
    const ctx = { env: {}, log: silent, dryRun: false, since: '2026-09-17T10:00:03Z', until: '2026-09-17T10:00:03Z' }
    assert.equal((await collect(provider, ctx)).items[0].value.messages.length, 1)
    ignored.add(raw.session.id)
    assert.equal((await collect(provider, ctx)).items.length, 0)
    ignored.delete(raw.session.id)
    await fs.writeFile(path.join(root, '.hypignore'), 'ignore\n')
    assert.equal((await collect(provider, ctx)).items.length, 0)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi sweep budgets include failed files and resume beyond them on the next run', async () => {
  const root = await temp()
  try {
    // Sparse files reserve their input size but fail on the first line, so
    // this exercises the real sweep ceiling without reading hundreds of MiB.
    for (const name of ['a', 'b', 'c', 'd']) {
      const file = path.join(root, `${name}.jsonl`)
      await fs.writeFile(file, 'invalid\n')
      await fs.truncate(file, 64 * 1024 * 1024)
    }
    const raw = copy()
    raw.session.cwd = root
    const last = await writeSession(root, raw, 'z')
    const signals = []
    const ctx = { env: {}, log: { ...silent, info(_name, attrs) { signals.push(attrs) } }, sweep: true, dryRun: false, itemsFailed: 0 }
    const provider = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root } })
    const first = await collect(provider, ctx)
    assert.equal(first.items.length, 0)
    assert.equal(first.events.filter(e => e.event === 'file_failed').length, 4)
    assert.ok(first.events.some(e => e.event === 'scan_deferred'))
    assert.equal(signals.at(-1).scan_bytes_reserved, 256 * 1024 * 1024)
    const next = await collect(provider, ctx)
    assert.equal(next.items[0].value.session_id, raw.session.id)
    assert.equal(signals.at(-1).fingerprint_count, 1)
    await fs.unlink(last)
    await collect(provider, ctx)
    assert.equal(signals.at(-1).fingerprint_count, 0)
    assert.equal(signals.at(-1).scan_deferred, false)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi JSONL framing copies long split lines once and rejects oversized unfinished input', async t => {
  const root = await temp()
  try {
    const file = path.join(root, 'lines.jsonl')
    const value = { text: 'x'.repeat(65520) + '🙂'.repeat(200000) }
    const line = JSON.stringify(value)
    await fs.writeFile(file, line + '\n{}\n{"unfinished":')
    const original = Buffer.concat
    let copied = 0
    const mock = t.mock.method(Buffer, 'concat', (parts, length) => {
      copied += length ?? parts.reduce((sum, part) => sum + part.length, 0)
      return original(parts, length)
    })
    const lines = []
    try {
      for await (const entry of readPiLines(file, (await fs.stat(file)).size)) lines.push(entry)
    } finally { mock.mock.restore() }
    assert.deepEqual(lines.map(v => v.entry), [value, {}])
    assert.equal(lines[0].bytes, Buffer.byteLength(line))
    assert.ok(copied <= Buffer.byteLength(line) + 65536, `copied ${copied} bytes`)
    await fs.writeFile(file, 'x'.repeat(1024 * 1024 + 1))
    await assert.rejects(async () => { for await (const _entry of readPiLines(file, (await fs.stat(file)).size)) {} }, /line_budget/)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi package and managed attach are independently discoverable and marker-owned', async () => {
  const root = await temp()
  try {
    const env = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_HOME: '/wrong' }
    const opts = { endpoint: 'http://127.0.0.1:4322', version: 'test', env }
    const dry = await attachPiPlugin({ ...opts, dryRun: true })
    await assert.rejects(fs.stat(dry.settingsPath), { code: 'ENOENT' })
    const first = await attachPiPlugin(opts)
    assert.equal(first.settingsPath, path.join(env.PI_CODING_AGENT_DIR, 'extensions/hypaware.js'))
    assert.ok((await fs.readFile(first.settingsPath, 'utf8')).includes(PI_PLUGIN_MARKER))
    assert.equal((await attachPiPlugin(opts)).changed, false)
    const custom = await attachPiPlugin({ ...opts, endpoint: 'http://127.0.0.1:4399', env: { ...env, PI_CODING_AGENT_DIR: path.join(root, 'agent2') } })
    const customBody = await fs.readFile(custom.settingsPath, 'utf8')
    assert.ok(customBody.includes("DEFAULT_ENDPOINT = 'http://127.0.0.1:4399'"))
    assert.equal(customBody.includes('http://127.0.0.1:4322'), false)
    const discovered = await discoverBundledPlugins()
    const catalog = buildPluginCatalog([...discovered.loaded, ...discovered.excluded])
    assert.equal(catalog.pickerDescriptors.get('pi')?.label, 'Pi')
    const descriptor = catalog.clientDescriptors.get('pi')
    assert.ok(descriptor)
    assert.equal((await detachClientFromDisk({ descriptor, homeDir: root, env })).changed, true)
    await fs.writeFile(first.settingsPath, '// user extension')
    await assert.rejects(attachPiPlugin(opts), /not HypAware-owned/)
    assert.equal((await fs.readFile(first.settingsPath, 'utf8')), '// user extension')
    const pkg = JSON.parse(await fs.readFile(new URL('../../packages/pi-extension/package.json', import.meta.url), 'utf8'))
    assert.deepEqual(pkg.pi.extensions, ['./index.js'])
    assert.equal(pkg.dependencies, undefined)
    assert.equal(piPluginPath({ homeDir: root, env: { PI_HOME: '/wrong' } }), path.join(root, '.pi/agent/extensions/hypaware.js'))
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi resolves real environment roots and refuses ambiguous session identity', () => {
  // Resolved: the root resolves its spelling, which on win32 gains a drive
  // letter and backslashes over a POSIX-written fixture.
  assert.equal(piSessionsRoot({ HOME: '/test', PI_CODING_AGENT_DIR: '/agent' }), path.resolve('/agent', 'sessions'))
  assert.equal(piSessionsRoot({ PI_CODING_AGENT_SESSION_DIR: '/sessions' }), path.resolve('/sessions'))
  assert.deepEqual(resolveSessionIdForCli({ env: { PI_SESSION_ID: 'native' }, cwd: '/test' }), { ok: true, sessionId: 'native', source: 'pi_env' })
  assert.equal(resolveSessionIdForCli({ env: { PI_SESSION_ID: 'native', CODEX_THREAD_ID: 'outer' }, cwd: '/test' }).ok, false)
  assert.equal(validatePiConfig({ listen_port: 4322, backfill: { sweep_cron: '*/5 * * * *' } }).ok, true)
  assert.equal(validatePiConfig({ listen_port: -1, backfill: { sweep_cron: 'bad' } }).ok, false)
})

test('Pi listener records once, refuses browser requests and applies live policy/control', async () => {
  const root = await temp()
  const rows = []
  const storage = { cacheTablePath: () => '/cache/pi', async discoverCachePartitions() { return [] }, async *readRows() {}, async *readSpooledRows() { yield* rows }, async appendRows(_p, _c, batch) { rows.push(...batch) } }
  const ignored = new SessionIgnoreSet(path.join(root, 'state'))
  const source = await createStartPiSource({ ignoredSessions: ignored })(/** @type {any} */ ({ config: { listen_port: 0 }, storage, log: silent }))
  try {
    const port = (await source.status?.())?.details?.listen_port
    const endpoint = `http://127.0.0.1:${port}`
    const post = (body, route = '/entries', type = 'application/json') => fetch(endpoint + route, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) })
    const raw = copy()
    raw.session.cwd = root
    raw.message_indices = [0, 1, 2, 3]
    assert.equal((await post(raw)).status, 200)
    assert.equal(rows.length, 5)
    assert.equal((await post(raw)).status, 200)
    assert.equal(rows.length, 5)
    assert.equal((await post(raw, '/entries', 'text/plain')).status, 415)
    assert.equal((await post({ ...raw, version: 1 })).status, 400)
    assert.equal((await post({ ...raw, message_indices: undefined })).status, 400)
    assert.equal((await post({ ...raw, message_indices: [0, 1, -1, 3] })).status, 400)
    const beforeGarbage = Number((await source.status?.())?.details?.rejected_requests)
    const garbage = await fetch(endpoint + '/entries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json at all' })
    assert.equal(garbage.status, 400)
    assert.match(await garbage.text(), /invalid_json/)
    const afterGarbage = await source.status?.()
    assert.equal(Number(afterGarbage?.details?.rejected_requests), beforeGarbage + 1)
    assert.equal(afterGarbage?.lastError, undefined)
    await post({ session_id: raw.session.id }, '/_hypaware/ignore/session')
    assert.equal((await post(raw)).status, 202)
    raw.session.id = 'other'
    await fs.writeFile(path.join(root, '.hypignore'), 'ignore\n')
    assert.equal((await post(raw)).status, 202)
    assert.equal(rows.length, 5)
  } finally { await source.stop(); await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi extension captures post-append deltas, suppresses duplicate instances and skips ephemeral sessions', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}') }
  /** @type {Map<string, Function[]>} */
  const hooks = new Map()
  const api = { on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]) }, registerCommand() {} }
  const raw = copy()
  let entries = []
  let persisted = true
  const ctx = { mode: 'print', sessionManager: { getEntries: () => entries.slice(), getLeafId: () => entries.at(-1)?.id ?? null, getEntry: id => entries.find(e => e.id === id), getHeader: () => raw.session, getSessionFile: () => persisted ? '/session.jsonl' : undefined } }
  const emit = async name => { for (const fn of hooks.get(name) ?? []) await fn({}, ctx) }
  try {
    extension(api)
    extension(api)
    assert.equal(hooks.has('message_end'), false)
    await emit('session_start')
    entries = raw.entries.slice(0, 3)
    await emit('turn_end')
    await emit('agent_end')
    await emit('session_shutdown')
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].entries, entries)
    persisted = false
    await emit('session_start')
    entries = raw.entries
    await emit('session_compact')
    await emit('session_shutdown')
    assert.equal(sent.length, 1)
  } finally { globalThis.fetch = originalFetch; delete globalThis[Symbol.for('hypaware.pi-extension.v1')] }
})

test('Pi live positions agree with recovery after resume, branching, dropped entries and a fork', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}') }
  const hooks = new Map()
  const raw = copy()
  raw.entries = []
  /** @type {string | null} */
  let head = null
  let snapshots = 0
  const entriesById = new Map()
  const ctx = { mode: 'print', sessionManager: {
    getEntries() { snapshots++; return raw.entries.slice() }, getLeafId: () => head,
    getEntry: id => entriesById.get(id), getHeader: () => raw.session, getSessionFile: () => '/session.jsonl',
  } }
  const append = (type = 'message', content = 'text') => {
    const entry = { type, id: `live-${raw.entries.length}`, parentId: head, timestamp: new Date(Date.UTC(2026, 8, 17, 10, 0, raw.entries.length)).toISOString(), message: { role: 'user', content } }
    raw.entries.push(entry)
    entriesById.set(entry.id, entry)
    head = entry.id
  }
  try {
    // Resume with history. The first transmitted message must not become 0.
    for (let i = 0; i < 80; i++) append(i % 10 ? 'message' : 'model_change')
    extension({ on(name, fn) { hooks.set(name, fn) }, registerCommand() {} })
    hooks.get('session_start')({}, ctx)
    for (let i = 0; i < 100; i++) { append(); hooks.get('turn_end')({}, ctx) }
    assert.equal(snapshots, 1, 'ordinary turns never copy or scan session history')
    hooks.get('session_before_tree')({}, ctx)
    head = 'live-30'
    append('branch_summary')
    hooks.get('session_tree')({}, ctx)
    assert.equal(snapshots, 2)
    append('message', 'x'.repeat(600 * 1024))
    hooks.get('turn_end')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    await hooks.get('session_shutdown')({}, ctx)
    const recoveredProjection = projectPiEntries(raw)
    assert.ok(recoveredProjection)
    const recovered = aiGatewayRowsFromProjectedExchange(recoveredProjection)
    const byId = new Map(recovered.map(row => [row.part_id, row.message_index]))
    const live = sent.flatMap(batch => {
      const projection = projectPiEntries(batch)
      assert.ok(projection)
      return aiGatewayRowsFromProjectedExchange(projection)
    })
    assert.ok(live.length > 64)
    assert.equal(live[0].message_index, 72)
    assert.equal(live.at(-1)?.message_index, recovered.at(-1)?.message_index)
    for (const row of live) assert.equal(row.message_index, byId.get(row.part_id))
    assert.equal(new Set(live.map(row => row.message_index)).size, live.length)
    // Fork inherits a copied prefix, then adds new work in a new session.
    const parent = new Map(raw.entries.map(entry => [entry.id, piEntryFingerprint(entry)]))
    raw.entries = raw.entries.slice(0, 31)
    raw.session.id = 'forked'
    head = raw.entries.at(-1).id
    hooks.get('session_start')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    await hooks.get('session_shutdown')({}, ctx)
    const forkLiveProjection = projectPiEntries(sent.at(-1))
    const forkRecoveryProjection = projectPiEntries(raw, { inherited: parent })
    assert.ok(forkLiveProjection)
    assert.ok(forkRecoveryProjection)
    const forkLive = aiGatewayRowsFromProjectedExchange(forkLiveProjection)
    const forkRecovered = aiGatewayRowsFromProjectedExchange(forkRecoveryProjection)
    assert.equal(forkLive[0].message_index, forkRecovered.at(-1)?.message_index)
  } finally { globalThis.fetch = originalFetch; delete globalThis[Symbol.for('hypaware.pi-extension.v1')] }
})

test('Pi live positions agree with recovery when the session_tree snapshot lags the leaf it names', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}') }
  const hooks = new Map()
  const raw = copy()
  raw.entries = []
  /** @type {string | null} */
  let head = null
  // Pi's entry snapshot trails the leaf it reports: `getLeafId()` already
  // names the navigation summary while `getEntries()` has not been rebuilt
  // to hold it.
  let lag = 0
  const byId = new Map()
  const ctx = { mode: 'print', sessionManager: {
    getEntries: () => raw.entries.slice(0, raw.entries.length - lag), getLeafId: () => head,
    getEntry: id => byId.get(id), getHeader: () => raw.session, getSessionFile: () => '/session.jsonl',
  } }
  const append = (type = 'message') => {
    const entry = { type, id: `live-${raw.entries.length}`, parentId: head, timestamp: new Date(Date.UTC(2026, 8, 17, 10, 0, raw.entries.length)).toISOString(), message: { role: 'user', content: 'text' } }
    raw.entries.push(entry)
    byId.set(entry.id, entry)
    head = entry.id
  }
  try {
    extension({ on(name, fn) { hooks.set(name, fn) }, registerCommand() {} })
    hooks.get('session_start')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    // Navigate. Pi appends the branch summary and makes it the leaf, but the
    // snapshot this checkpoint reads still ends before it.
    hooks.get('session_before_tree')({}, ctx)
    head = 'live-0'
    lag = 1
    append('branch_summary')
    hooks.get('session_tree')({}, ctx)
    lag = 0
    append()
    hooks.get('turn_end')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    await hooks.get('session_shutdown')({}, ctx)
    const recoveredProjection = projectPiEntries(raw)
    assert.ok(recoveredProjection)
    const recovered = aiGatewayRowsFromProjectedExchange(recoveredProjection)
    const byPart = new Map(recovered.map(row => [row.part_id, row.message_index]))
    const live = sent.flatMap(batch => {
      const projection = projectPiEntries(batch)
      assert.ok(projection)
      return aiGatewayRowsFromProjectedExchange(projection)
    })
    // Live rows land first and dedupe by native message_id, so a position
    // the lagging snapshot shifted here is never repaired by recovery.
    assert.equal(live.length, recovered.length)
    for (const row of live) assert.equal(row.message_index, byPart.get(row.part_id))
  } finally { globalThis.fetch = originalFetch; delete globalThis[Symbol.for('hypaware.pi-extension.v1')] }
})

test('Pi live positions agree with recovery when session_start reports a null leaf over a non-empty snapshot', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}') }
  const hooks = new Map()
  const raw = copy()
  raw.entries = []
  /** @type {string | null} */
  let head = null
  // Resume with counted history while Pi transiently reports no leaf at all.
  // Entries root at parentId null, so accepting that null would let the next
  // walk run to the root and re-append the whole counted chain, shifted.
  let leafNull = false
  const byId = new Map()
  const ctx = { mode: 'print', sessionManager: {
    getEntries: () => raw.entries.slice(), getLeafId: () => leafNull ? null : head,
    getEntry: id => byId.get(id), getHeader: () => raw.session, getSessionFile: () => '/session.jsonl',
  } }
  const append = (type = 'message') => {
    const entry = { type, id: `live-${raw.entries.length}`, parentId: head, timestamp: new Date(Date.UTC(2026, 8, 17, 10, 0, raw.entries.length)).toISOString(), message: { role: 'user', content: 'text' } }
    raw.entries.push(entry)
    byId.set(entry.id, entry)
    head = entry.id
  }
  try {
    append()
    append()
    extension({ on(name, fn) { hooks.set(name, fn) }, registerCommand() {} })
    leafNull = true
    hooks.get('session_start')({}, ctx)
    leafNull = false
    append()
    hooks.get('turn_end')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    await hooks.get('session_shutdown')({}, ctx)
    const recoveredProjection = projectPiEntries(raw)
    assert.ok(recoveredProjection)
    const recovered = aiGatewayRowsFromProjectedExchange(recoveredProjection)
    const byPart = new Map(recovered.map(row => [row.part_id, row.message_index]))
    const live = sent.flatMap(batch => {
      const projection = projectPiEntries(batch)
      assert.ok(projection)
      return aiGatewayRowsFromProjectedExchange(projection)
    })
    assert.ok(live.length >= 1)
    for (const row of live) assert.equal(row.message_index, byPart.get(row.part_id))
    assert.equal(new Set(live.map(row => row.message_index)).size, live.length)
  } finally { globalThis.fetch = originalFetch; delete globalThis[Symbol.for('hypaware.pi-extension.v1')] }
})

test('Pi live positions survive a turn whose session file is transiently unavailable', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}') }
  const hooks = new Map()
  const raw = copy()
  raw.entries = []
  /** @type {string | null} */
  let head = null
  let persisted = true
  const byId = new Map()
  const ctx = { mode: 'print', sessionManager: {
    getEntries: () => raw.entries.slice(), getLeafId: () => head, getEntry: id => byId.get(id),
    getHeader: () => raw.session, getSessionFile: () => persisted ? '/session.jsonl' : undefined,
  } }
  const append = () => {
    const entry = { type: 'message', id: `live-${raw.entries.length}`, parentId: head, timestamp: new Date(Date.UTC(2026, 8, 17, 10, 0, raw.entries.length)).toISOString(), message: { role: 'user', content: 'text' } }
    raw.entries.push(entry)
    byId.set(entry.id, entry)
    head = entry.id
  }
  try {
    extension({ on(name, fn) { hooks.set(name, fn) }, registerCommand() {} })
    hooks.get('session_start')({}, ctx)
    append()
    hooks.get('turn_end')({}, ctx)
    // The session file is momentarily unavailable. The checkpoint must not
    // move past this turn, or its entry is never counted and every later
    // position is short by one against recovery.
    append()
    persisted = false
    hooks.get('turn_end')({}, ctx)
    persisted = true
    append()
    hooks.get('turn_end')({}, ctx)
    await hooks.get('session_shutdown')({}, ctx)
    const recovered = projectPiEntries(raw)
    assert.ok(recovered)
    const byPart = new Map(aiGatewayRowsFromProjectedExchange(recovered).map(row => [row.part_id, row.message_index]))
    const live = sent.flatMap(batch => {
      const projection = projectPiEntries(batch)
      assert.ok(projection)
      return aiGatewayRowsFromProjectedExchange(projection)
    })
    assert.equal(live.length, 3)
    for (const row of live) assert.equal(row.message_index, byPart.get(row.part_id))
  } finally { globalThis.fetch = originalFetch; delete globalThis[Symbol.for('hypaware.pi-extension.v1')] }
})

test('Pi extension bounds encoding work under backpressure and rejects huge values before walking their tail', async () => {
  const originalFetch = globalThis.fetch
  const sent = []
  let release
  const blocked = new Promise(resolve => { release = resolve })
  globalThis.fetch = async (_url, init) => { sent.push(String(init?.body)); await blocked; return new Response('{}') }
  const hooks = new Map()
  const raw = copy()
  let entries = []
  let serializations = 0
  let tailVisits = 0
  const ctx = { mode: 'print', sessionManager: { getEntries: () => entries.slice(), getLeafId: () => entries.at(-1)?.id ?? null, getEntry: id => entries.find(e => e.id === id), getHeader: () => raw.session, getSessionFile: () => '/session.jsonl' } }
  try {
    extension({ on(name, fn) { hooks.set(name, fn) }, registerCommand() {} })
    hooks.get('session_start')({}, ctx)
    entries = [{ ...raw.entries[0], id: 'huge', parentId: null, message: { role: 'user', content: [
      { type: 'text', text: 'x'.repeat(8 * 1024 * 1024) },
      { type: 'text', get text() { tailVisits++; return 'tail' } },
    ] } }]
    hooks.get('turn_end')({}, ctx)
    assert.equal(tailVisits, 0)
    assert.equal(sent.length, 0)
    entries = Array.from({ length: 64 }, (_, i) => ({
      ...raw.entries[0], id: `bounded-${i}`, parentId: i ? `bounded-${i - 1}` : 'huge',
      message: { role: 'user', content: '🙂\\"'.repeat(16000) },
      toJSON() { serializations++; const { toJSON, ...json } = this; return json },
    }))
    hooks.get('turn_end')({}, ctx)
    const afterFirstTurn = serializations
    assert.ok(afterFirstTurn < 64, `encoded ${afterFirstTurn} entries while transport was blocked`)
    release()
    await hooks.get('session_shutdown')({}, ctx)
    assert.ok(sent.every(body => Buffer.byteLength(body) <= 512 * 1024))
    assert.ok(sent.reduce((sum, body) => sum + Buffer.byteLength(body), 0) <= 4.5 * 1024 * 1024)
    const decoded = sent.flatMap(body => JSON.parse(body).entries)
    assert.ok(decoded.length > 0)
    assert.equal(decoded[0].message.content, entries[0].message.content)
    assert.equal(new Set(decoded.map(e => e.id)).size, decoded.length)
    assert.ok(serializations <= decoded.length + 2, 'entries are serialized only once')
  } finally {
    release()
    globalThis.fetch = originalFetch
    delete globalThis[Symbol.for('hypaware.pi-extension.v1')]
  }
})

test('Pi listener releases admission even while a slow upload keeps its socket active', async () => {
  const source = await createStartPiSource({})(/** @type {any} */ ({ config: { listen_port: 0 }, storage: {}, log: silent }))
  const port = Number((await source.status?.())?.details?.listen_port)
  const socket = net.connect(port, '127.0.0.1')
  let interval
  try {
    socket.on('error', () => {})
    await once(socket, 'connect')
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.write('POST /entries HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 99999\r\n\r\n{')
    interval = setInterval(() => socket.write(' '), 100)
    const deadline = AbortSignal.timeout(5000)
    await Promise.race([closed, new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('slow upload held admission past deadline')), { once: true }))])
    assert.equal((await source.status?.())?.details?.active_batches, 0)
    const response = await fetch(`http://127.0.0.1:${port}/entries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(response.status, 400)
  } finally { clearInterval(interval); socket.destroy(); await source.stop() }
})

test('Pi live capture health surfaces a persistently version-skewed extension, not a stray probe', async () => {
  const root = await temp()
  const rows = []
  const storage = { cacheTablePath: () => '/cache/pi', async discoverCachePartitions() { return [] }, async *readRows() {}, async *readSpooledRows() { yield* rows }, async appendRows(_p, _c, batch) { rows.push(...batch) } }
  const source = await createStartPiSource({})(/** @type {any} */ ({ config: { listen_port: 0 }, storage, log: silent }))
  try {
    const port = (await source.status?.())?.details?.listen_port
    const post = (body, type = 'application/json') => fetch(`http://127.0.0.1:${port}/entries`, { method: 'POST', headers: { 'content-type': type }, body })
    const health = async () => /** @type {any} */ (await source.status?.())
    const v1 = () => { const raw = copy(); raw.session.cwd = root; raw.version = 1; raw.message_indices = [0, 1, 2, 3]; return JSON.stringify(raw) }
    const malformed = () => { const raw = copy(); raw.session.cwd = root; raw.message_indices = [0, 1, 2, -1]; return JSON.stringify(raw) }
    // Past the threshold, so the exclusions below assert the path is excluded
    // rather than only that one refusal is under the bar.
    const past = 4

    for (let i = 0; i < past; i++) assert.equal((await post('not json at all')).status, 400)
    assert.equal((await health()).lastError, undefined, 'non-JSON probes do not trip capture health')
    for (let i = 0; i < past; i++) assert.equal((await post(malformed())).status, 400)
    assert.equal((await health()).lastError, undefined, 'malformed batches from a current extension do not trip capture health')
    for (let i = 0; i < past; i++) assert.equal((await post('{}')).status, 400)
    assert.equal((await health()).lastError, undefined, 'a JSON probe declaring no version does not trip capture health')
    for (let i = 0; i < past; i++) assert.equal((await post(v1(), 'text/plain')).status, 415)
    assert.equal((await health()).lastError, undefined, 'a probe refused before its body is read does not trip capture health')

    for (let i = 0; i < past; i++) assert.equal((await post(v1())).status, 400)
    const skewed = await health()
    assert.match(String(skewed.lastError), /version/i, 'consecutive version refusals surface in capture health')

    const accepted = copy()
    accepted.session.cwd = root
    accepted.session.id = 'current-sender'
    accepted.message_indices = [0, 1, 2, 3]
    assert.equal((await post(JSON.stringify(accepted))).status, 200)
    assert.match(String((await health()).lastError), /version/i, 'an accepted batch from another sender does not clear the skew report')
  } finally { await source.stop(); await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi capture health keeps an unresolved write failure visible alongside a skew report', async () => {
  const root = await temp()
  const storage = { cacheTablePath: () => '/cache/pi', async discoverCachePartitions() { return [] }, async *readRows() {}, async *readSpooledRows() {}, async appendRows() { throw new Error('disk gone') } }
  const source = await createStartPiSource({})(/** @type {any} */ ({ config: { listen_port: 0 }, storage, log: silent }))
  try {
    const port = (await source.status?.())?.details?.listen_port
    const post = body => fetch(`http://127.0.0.1:${port}/entries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    const health = async () => /** @type {any} */ (await source.status?.())
    const accepted = copy()
    accepted.session.cwd = root
    accepted.message_indices = [0, 1, 2, 3]
    assert.equal((await post(JSON.stringify(accepted))).status, 500)
    assert.equal((await health()).lastError, 'pi_capture_failed')

    // A skewed lane never lands the accepted batch that would clear the write
    // failure, so the skew report must not become the only thing reported.
    const v1 = () => { const raw = copy(); raw.session.cwd = root; raw.version = 1; raw.message_indices = [0, 1, 2, 3]; return JSON.stringify(raw) }
    for (let i = 0; i < 4; i++) assert.equal((await post(v1())).status, 400)
    const both = String((await health()).lastError)
    assert.match(both, /pi_capture_failed/)
    assert.match(both, /version/i)
    assert.ok(both.length <= 200, `capture health stays inside the 200-char source-health bound, saw ${both.length}`)
  } finally { await source.stop(); await fs.rm(root, { recursive: true, force: true }) }
})

/** Counts full marker-store reloads, which is the blocking I/O the run budgets. */
class CountingIgnoreSet extends SessionIgnoreSet {
  load() {
    this.loads = (this.loads ?? 0) + 1
    return super.load()
  }
}

test('Pi recovery reloads session exclusions on a bounded schedule, not once per flush', async t => {
  const root = await temp()
  try {
    for (const name of ['a', 'b']) {
      const raw = copy()
      raw.session.id = `session-${name}`
      raw.session.cwd = root
      raw.entries = Array.from({ length: 256 }, (_, i) => ({
        type: 'message', id: `${name}-${i}`, parentId: i ? `${name}-${i - 1}` : null,
        timestamp: new Date(Date.UTC(2026, 8, 17, 10, 0, 0, i)).toISOString(),
        message: { role: 'user', content: `message ${i}` },
      }))
      await writeSession(root, raw, name)
    }
    const stateDir = path.join(root, 'state')
    const ignored = new CountingIgnoreSet(stateDir)
    const provider = createPiBackfillProvider({ env: { PI_CODING_AGENT_SESSION_DIR: root }, ignoredSessions: ignored })
    const ctx = { env: {}, log: silent, dryRun: true }
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })

    ignored.loads = 0
    const first = await collect(provider, ctx)
    assert.ok(first.items.length >= 8, `the run must flush many batches, saw ${first.items.length}`)
    assert.equal(ignored.loads, 1, 'reload count is per run, not per 64-entry flush')

    // The reload stays load-bearing: a marker another process writes mid-run
    // is honored at the first flush after the window elapses.
    ignored.loads = 0
    const seen = []
    for await (const item of provider.run(/** @type {any} */ (ctx))) {
      if (item.type === 'event') continue
      seen.push(item)
      if (seen.length === 1) {
        new SessionIgnoreSet(stateDir).add('session-a')
        t.mock.timers.tick(SESSION_IGNORE_REFRESH_MS)
      }
    }
    assert.ok(SESSION_IGNORE_REFRESH_MS <= 1000, 'the floor stays short enough for a mid-run opt-out to be prompt')
    assert.equal(seen.filter(item => item.value.session_id === 'session-a').length, 1,
      'the flush after the window sees the new marker and stops the session')
    assert.ok(seen.filter(item => item.value.session_id === 'session-b').length >= 4, 'unexcluded sessions still import')
    assert.equal(ignored.loads, 2, 'one run-start reload plus the one the elapsed window earned')

    // A backwards wall-clock step cannot prove the window, so the next flush
    // reloads. Suppressing instead would hold the stale snapshot until real
    // time caught up with the anchor, which is the fail-open direction.
    ignored.loads = 0
    const stepped = []
    for await (const item of provider.run(/** @type {any} */ (ctx))) {
      if (item.type === 'event') continue
      stepped.push(item)
      if (stepped.length === 1) t.mock.timers.setTime(1_000)
    }
    assert.ok(stepped.length >= 4, `unexcluded sessions still import across the step, saw ${stepped.length}`)
    assert.equal(ignored.loads, 2, 'the step reloads rather than waiting out a window that cannot elapse')
  } finally {
    t.mock.timers.reset()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('Pi capture health surfaces a skewed sender that a current-version sender is interleaved with', async () => {
  const root = await temp()
  const rows = []
  const storage = { cacheTablePath: () => '/cache/pi', async discoverCachePartitions() { return [] }, async *readRows() {}, async *readSpooledRows() { yield* rows }, async appendRows(_p, _c, batch) { rows.push(...batch) } }
  // The listener's self-clearing horizon for a version refusal.
  const windowMs = 24 * 3_600_000
  let clock = Date.parse('2026-09-22T00:00:00Z')
  const source = await createStartPiSource({ now: () => clock })(/** @type {any} */ ({ config: { listen_port: 0 }, storage, log: silent }))
  try {
    const port = (await source.status?.())?.details?.listen_port
    const post = (body, type = 'application/json') => fetch(`http://127.0.0.1:${port}/entries`, { method: 'POST', headers: { 'content-type': type }, body })
    const health = async () => /** @type {any} */ (await source.status?.())
    /** @param {(raw: any) => void} [mutate] */
    const batch = (mutate = () => {}) => { const raw = copy(); raw.session.cwd = root; raw.message_indices = [0, 1, 2, 3]; mutate(raw); return JSON.stringify(raw) }
    const current = n => batch(raw => { raw.session.id = `current-${n}` })
    const v1 = () => batch(raw => { raw.version = 1 })
    const past = 4

    // Every shape failure a stray loopback probe produces, interleaved with the
    // accepted traffic of a healthy extension, still reads as no skew at all.
    for (let i = 0; i < past; i++) {
      assert.equal((await post('not json at all')).status, 400)
      assert.equal((await post(batch(raw => { raw.message_indices = [0, 1, 2, -1] }))).status, 400)
      assert.equal((await post('{}')).status, 400)
      assert.equal((await post(batch(raw => { raw.session.timestamp = 'not a date' }))).status, 400)
      assert.equal((await post(`{"version":1,"pad":"${'x'.repeat(600 * 1024)}"}`)).status, 413)
      assert.equal((await post(v1(), 'text/plain')).status, 415)
      assert.equal((await post(current(i))).status, 200)
    }
    assert.equal((await health()).lastError, undefined, 'probes interleaved with accepted batches do not trip capture health')

    // A pre-upgrade Pi process and a current one share the listener, so the
    // accepted batches must not keep zeroing the skewed sender's refusals.
    for (let i = 0; i < past; i++) {
      assert.equal((await post(v1())).status, 400)
      assert.equal((await post(current(100 + i))).status, 200)
    }
    assert.match(String((await health()).lastError), /version/i, 'an interleaved skewed sender surfaces in capture health')

    // The skewed process restarts onto the shared extension file. Nothing says
    // so in band, so the report clears on the recency horizon instead.
    clock += windowMs - 3_600_000
    assert.equal((await post(current(200))).status, 200)
    assert.match(String((await health()).lastError), /version/i, 'the report holds while the last refusal is still recent')
    clock += 2 * 3_600_000 // past the horizon
    assert.equal((await health()).lastError, undefined, 'a repaired install stops warning on its own')

    // Refusals a whole window apart are stray probes, not a chain, so they do
    // not accumulate into a skew report.
    for (let i = 0; i < past; i++) {
      clock += windowMs + 1
      assert.equal((await post(v1())).status, 400)
      assert.equal((await health()).lastError, undefined, 'isolated version refusals a window apart do not accumulate')
    }
  } finally { await source.stop(); await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi listener answers the recording notice with the verdict it records by', async () => {
  const root = await temp()
  const ignored = new SessionIgnoreSet(path.join(root, 'state'))
  const source = await createStartPiSource({ ignoredSessions: ignored })(/** @type {any} */ ({ config: { listen_port: 0 }, storage: {}, log: silent, env: { HYP_HOME: path.join(root, 'hyp') } }))
  try {
    const endpoint = `http://127.0.0.1:${(await source.status?.())?.details?.listen_port}`
    const ask = async (/** @type {unknown} */ session) => {
      const response = await fetch(endpoint + '/notice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }) })
      return { status: response.status, body: /** @type {any} */ (await response.json()) }
    }
    assert.deepEqual((await ask({ id: 's1', cwd: root })).body, { recording: null })
    await fs.mkdir(path.join(root, 'hyp'), { recursive: true })
    await fs.writeFile(path.join(root, 'hyp', 'hypaware-config.json'), JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/pi', config: { session_notice: 'on' } }] }))
    const recorded = await ask({ id: 's1', cwd: root })
    assert.equal(recorded.status, 200)
    assert.equal(recorded.body.recording, true)
    assert.match(recorded.body.notice, /^HypAware is recording this chat on this machine only\. If this chat will contain sensitive information/)
    assert.equal(recorded.body.label, 'HypAware: recording (local only)')
    ignored.add('s1')
    assert.match((await ask({ id: 's1', cwd: root })).body.notice, /NOT recording this chat: this session is opted out/)
    await fs.writeFile(path.join(root, '.hypignore'), 'ignore\n')
    const dropped = await ask({ id: 's2', cwd: root })
    assert.equal(dropped.body.recording, false)
    assert.match(dropped.body.notice, /this folder is marked ignore/)
    assert.equal((await ask({ id: 's2' })).status, 400)
    assert.equal((await ask({ id: 's2', cwd: 'x'.repeat(5000) })).status, 413)
  } finally { await source.stop(); await fs.rm(root, { recursive: true, force: true }) }
})

test('Pi extension shows the recording notice once per session and stays quiet without a UI', async () => {
  const originalFetch = globalThis.fetch
  /** @type {string[]} */
  const asked = []
  /** @type {() => Promise<Response>} */
  let answer = async () => new Response(JSON.stringify({ recording: true, label: 'HypAware: recording', notice: 'HypAware is recording this chat.' }))
  globalThis.fetch = async (url) => { asked.push(String(url)); return answer() }
  /** @type {Map<string, Function[]>} */
  const hooks = new Map()
  const api = { on(/** @type {string} */ name, /** @type {Function} */ fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]) }, registerCommand() {} }
  const raw = copy()
  /** @type {unknown[][]} */
  const shown = []
  let persisted = true
  const ui = { notify: (/** @type {unknown[]} */ ...args) => shown.push(['notify', ...args]), setStatus: (/** @type {unknown[]} */ ...args) => shown.push(['status', ...args]) }
  const ctx = { mode: 'tui', hasUI: true, ui, sessionManager: { getEntries: () => [], getLeafId: () => null, getEntry: () => undefined, getHeader: () => raw.session, getSessionFile: () => persisted ? '/session.jsonl' : undefined } }
  const start = async (/** @type {any} */ context = ctx) => {
    for (const fn of hooks.get('session_start') ?? []) await fn({}, context)
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const fn of hooks.get('session_shutdown') ?? []) await fn({}, context)
  }
  try {
    extension(api)
    await start()
    assert.deepEqual(asked.map(url => new URL(url).pathname), ['/notice'])
    assert.deepEqual(shown, [['status', 'hypaware', 'HypAware: recording'], ['notify', 'HypAware is recording this chat.', 'info']])
    shown.length = 0
    answer = async () => { throw new Error('ECONNREFUSED') }
    await start()
    assert.deepEqual(shown, [], 'no opt-in can be confirmed without the listener')
    // An older listener (404) and a UI-less mode say nothing rather than guess.
    answer = async () => new Response('{"error":"not_found"}', { status: 404 })
    await start()
    await start({ ...ctx, hasUI: false })
    assert.deepEqual(shown, [])
    persisted = false
    await start()
    assert.deepEqual(shown, [], 'an ephemeral session has no notice')
  } finally { globalThis.fetch = originalFetch; delete (/** @type {any} */ (globalThis))[Symbol.for('hypaware.pi-extension.v1')] }
})

test('Pi extension re-checks the footer when the agent finishes, so a mid-chat opt-out or unignore shows (#3231)', async () => {
  const originalFetch = globalThis.fetch
  /** @type {string[]} */
  const asked = []
  /** @param {boolean} recording */
  const verdict = recording => async () => new Response(JSON.stringify(recording
    ? { recording: true, label: 'HypAware: recording', notice: 'HypAware is recording this chat.' }
    : { recording: false, label: 'HypAware: not recording', notice: 'HypAware is NOT recording this chat: this session is opted out.' }))
  /** @type {() => Promise<Response>} */
  let answer = verdict(true)
  globalThis.fetch = async (url) => { asked.push(new URL(String(url)).pathname); return answer() }
  /** @type {Map<string, Function[]>} */
  const hooks = new Map()
  const api = { on(/** @type {string} */ name, /** @type {Function} */ fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]) }, registerCommand() {} }
  const raw = copy()
  /** @type {unknown[][]} */
  const shown = []
  const ui = { notify: (/** @type {unknown[]} */ ...args) => shown.push(['notify', ...args]), setStatus: (/** @type {unknown[]} */ ...args) => shown.push(['status', ...args]) }
  const ctx = { mode: 'tui', hasUI: true, ui, sessionManager: { getEntries: () => [], getLeafId: () => null, getEntry: () => undefined, getHeader: () => raw.session, getSessionFile: () => '/session.jsonl' } }
  const fire = async (/** @type {string} */ name, /** @type {any} */ context = ctx) => { await Promise.all((hooks.get(name) ?? []).map(fn => fn({}, context))) }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  try {
    extension(api)
    await fire('session_start')
    await settle()
    shown.length = 0
    asked.length = 0
    // Opted out mid-chat: the footer follows by the end of the agent's run, with no second notice.
    answer = verdict(false)
    await fire('agent_end')
    assert.deepEqual(shown, [['status', 'hypaware', 'HypAware: not recording']])
    assert.deepEqual(asked, ['/notice'])
    shown.length = 0
    // An unchanged answer redraws nothing.
    await fire('agent_end')
    assert.deepEqual(shown, [])
    // A failed or unanswerable check leaves the footer as it is and shows nothing new.
    answer = async () => { throw new Error('ECONNREFUSED') }
    await fire('agent_end')
    answer = async () => new Response('{"error":"not_found"}', { status: 404 })
    await fire('agent_end')
    assert.deepEqual(shown, [])
    // Unignored: back to recording.
    answer = verdict(true)
    await fire('agent_end')
    assert.deepEqual(shown, [['status', 'hypaware', 'HypAware: recording']])
    // At most one check in flight.
    shown.length = 0
    asked.length = 0
    /** @type {(value: Response) => void} */
    let release = () => {}
    answer = () => new Promise(resolve => { release = resolve })
    const first = fire('agent_end')
    await fire('agent_end')
    assert.deepEqual(asked, ['/notice'])
    release(await verdict(false)())
    await first
    assert.deepEqual(shown, [['status', 'hypaware', 'HypAware: not recording']])
    // No UI: no request at all.
    asked.length = 0
    await fire('agent_end', { ...ctx, hasUI: false })
    assert.deepEqual(asked, [])
    // A null answer (notices off, or a class read that failed once) clears the label, and only once.
    shown.length = 0
    answer = async () => new Response(JSON.stringify({ recording: null }))
    await fire('agent_end')
    assert.deepEqual(shown, [['status', 'hypaware', undefined]])
    shown.length = 0
    await fire('agent_end')
    assert.deepEqual(shown, [])
    // The chat is still recorded (or notices are on again): the next check brings the label back.
    answer = verdict(true)
    await fire('agent_end')
    assert.deepEqual(shown, [['status', 'hypaware', 'HypAware: recording']])
    // A shut-down session asks nothing.
    asked.length = 0
    await fire('session_shutdown')
    await fire('agent_end')
    assert.deepEqual(asked, [])
  } finally { globalThis.fetch = originalFetch; delete (/** @type {any} */ (globalThis))[Symbol.for('hypaware.pi-extension.v1')] }
})
