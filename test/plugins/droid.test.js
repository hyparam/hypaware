// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import test from 'node:test'
import { projectDroidEntries, projectDroidUsage, droidUsageScope, droidSessionHeader } from '../../hypaware-core/plugins-workspace/droid/src/projector.js'
import { droidSessionsRoot, readDroidTranscript, MAX_LINE_BYTES, MAX_FILE_BYTES, MAX_SETTINGS_BYTES } from '../../hypaware-core/plugins-workspace/droid/src/transcript.js'
import { createDroidBackfillProvider } from '../../hypaware-core/plugins-workspace/droid/src/backfill.js'
import { attachDroidHooks, droidHooksPath, DROID_EVENTS } from '../../hypaware-core/plugins-workspace/droid/src/attach.js'
import { validateDroidConfig } from '../../hypaware-core/plugins-workspace/droid/src/config.js'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { withUsageColumns } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { detachClientFromDisk } from '../../src/core/config/client_detach_disk.js'
import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'
import { clientHookMarkerPath } from '../../src/core/daemon/client_settings_path.js'
import { probeClientAttachFromDescriptor } from '../../src/core/daemon/status/clients.js'

const fixture = (await fs.readFile(new URL('../../hypaware-core/smoke/fixtures/droid-session.jsonl', import.meta.url), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
const silent = { info() {}, warn() {}, debug() {}, error() {} }
const descriptor = /** @type {any} */ ({ name: 'droid', attachProbe: { format: 'json', settings_file: '.factory/hooks.json', marker_key: '_hypaware' } })

/** @param {any} t */
async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-droid-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const root = droidSessionsRoot({ HOME: home })
  await fs.mkdir(path.join(root, 'project'), { recursive: true })
  const records = structuredClone(fixture)
  records[0].cwd = home
  const file = path.join(root, 'project', 'session.jsonl')
  await fs.writeFile(file, records.map(e => JSON.stringify(e)).join('\n') + '\n')
  return { home, root, records, file }
}

/** @param {any} iterable */
async function collect(iterable) {
  const items = []
  for await (const item of iterable) { if (item.type === 'event' && item.event === 'progress') continue; items.push(item) }
  return items
}

/** @param {any[]} items */
function rows(items) { return items.filter(i => i.projection).flatMap(i => aiGatewayRowsFromProjectedExchange(i.projection)) }

/** @param {number} i */
function message(i) { return { type: 'message', id: `m-${i}`, timestamp: '2026-10-20T12:00:10Z', seq: i, message: { role: 'user', content: `Message ${i}` } } }

test('Droid native format projects stable IDs, sequence, models and tools without invented usage', () => {
  const entries = fixture.filter(e => e.type === 'message')
  const projection = projectDroidEntries(fixture[0], entries, entries.map(e => e.seq))
  assert.ok(projection)
  const projected = aiGatewayRowsFromProjectedExchange(projection)
  assert.equal(projected.length, 5)
  assert.deepEqual(projected.map(r => r.message_index), [0, 1, 1, 2, 3])
  assert.ok(projected.some(r => r.part_type === 'tool_call' && r.tool_name === 'Read' && r.tool_call_id === 'call-1'))
  assert.ok(projected.some(r => r.part_type === 'tool_result' && r.tool_call_id === 'call-1'))
  assert.ok(projected.every(r => !/** @type {any} */ (r.attributes)?.usage))
  assert.equal(projection.messages[1].model, 'fixture-model')
  assert.equal(projection.messages[1].previous_message_id?.[0], projection.messages[0].message_id)
  assert.deepEqual(projectDroidEntries(fixture[0], entries, entries.map(e => e.seq)), projection)
  assert.notEqual(projectDroidEntries({ ...fixture[0], id: 'fork' }, entries, entries.map(e => e.seq))?.messages[0].message_id, projection.messages[0].message_id)
  assert.ok(projection.messages.every(m => m.is_user_input === undefined), 'a root session has no marker to decide by')
  const child = projectDroidEntries({ ...fixture[0], callingSessionId: 'parent-session' }, entries, entries.map(e => e.seq))
  assert.deepEqual(child?.messages.map(m => [m.role, m.is_user_input]), [['user', false], ['assistant', undefined], ['user', false], ['assistant', undefined]])
  assert.equal(droidSessionHeader({ ...fixture[0], version: 3 }), undefined)
  assert.equal(droidSessionHeader({ ...fixture[0], cwd: 'relative' }), undefined)
})

test('Droid accounting uses own cumulative counters and native parent identity, never inclusive totals', () => {
  const session = { ...fixture[0], callingSessionId: 'parent-session' }
  const at = '2026-11-11T23:00:00Z'
  const projection = projectDroidUsage(session, { tokenUsage: { inputTokens: 2, outputTokens: 10,
    cacheCreationTokens: 20, cacheReadTokens: 100, thinkingTokens: 3, factoryCredits: 50 },
  inclusiveTokenUsage: { outputTokens: 999 }, systemPrompt: 'private' }, at, at)
  assert.ok(projection)
  const [row] = aiGatewayRowsFromProjectedExchange(projection)
  assert.equal(row.parent_thread_id, 'parent-session')
  assert.equal(row.provider_subtype, 'session_usage')
  assert.equal(row.role, 'system')
  assert.equal(row.model, undefined)
  const attrs = /** @type {any} */ (row.attributes)
  assert.deepEqual(attrs.usage, { input_tokens: 2, output_tokens: 10, cache_write_tokens: 20, cache_read_tokens: 100, reasoning_tokens: 3 })
  assert.equal(attrs.droid.factory_credits, 50)
  assert.ok(!JSON.stringify(row).includes('private'))
  assert.equal(droidUsageScope(session).message_id, row.message_id)
  // Central ingest drops a repeated part_id, so a new revision needs a new one; a repeat keeps it.
  const partId = (/** @type {number} */ output) => aiGatewayRowsFromProjectedExchange(/** @type {any} */ (projectDroidUsage(session, { tokenUsage: { outputTokens: output } }, at, at)))[0].part_id
  assert.notEqual(partId(10), partId(14))
  assert.equal(partId(10), partId(10))
  assert.ok(String(partId(10)).startsWith(row.message_id + '#'))
  const entries = fixture.filter(e => e.type === 'message')
  assert.equal(projectDroidEntries(session, entries, entries.map(e => e.seq))?.parent_thread_id, 'parent-session')
  assert.equal(projectDroidUsage(session, { tokenUsage: {} }, at, at), undefined)
  assert.throws(() => projectDroidUsage(session, { tokenUsage: { outputTokens: -1 } }, at, at), /invalid_usage/)
})

test('Droid session totals stay out of the token columns (LLP 0590#additive)', () => {
  const at = '2026-11-11T23:00:00Z'
  const projection = projectDroidUsage(fixture[0], { tokenUsage: { inputTokens: 2, outputTokens: 10, cacheReadTokens: 100 } }, at, at)
  assert.ok(projection)
  const [row] = withUsageColumns(aiGatewayRowsFromProjectedExchange(projection))
  assert.equal(row.provider_subtype, 'session_usage')
  for (const name of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_tokens']) assert.equal(row[name] ?? null, null, name)
  assert.deepEqual(/** @type {any} */ (row.attributes).usage, { input_tokens: 2, output_tokens: 10, cache_read_tokens: 100 })
})

test('Droid reads usage after policy checks, revisits sidecar-only updates, and keeps the session date across restart', async t => {
  const { home, file, root, records } = await setup(t)
  const settingsFile = file.replace(/\.jsonl$/, '.settings.json')
  await fs.writeFile(settingsFile, JSON.stringify({ tokenUsage: { outputTokens: 10 } }))
  const first = await collect(readDroidTranscript(file, { root, allowed: () => true }))
  const usage = first.find(item => item.reconcile)
  assert.ok(usage)
  assert.equal(usage.projection.messages[0].message_created_at, records[1].timestamp)
  assert.deepEqual(usage.reconcile.where, droidUsageScope(records[0]))
  assert.equal(first.at(-1).cursor.firstMessageAt, records[1].timestamp)
  await fs.writeFile(settingsFile, JSON.stringify({ tokenUsage: { outputTokens: 14 } }))
  const incremental = await collect(readDroidTranscript(file, { root, allowed: () => true, cursor: first.at(-1).cursor }))
  const restarted = await collect(readDroidTranscript(file, { root, allowed: () => true }))
  assert.deepEqual(incremental.find(item => item.reconcile).projection, restarted.find(item => item.reconcile).projection)
  const provider = createDroidBackfillProvider({ env: { HOME: home } })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 })
  const quiet = await collect(readDroidTranscript(file, { root, allowed: () => true, cursor: restarted.at(-1).cursor }))
  assert.ok(quiet.every(item => !item.reconcile))
  const ctx = /** @type {any} */ ({ env: {}, log: silent, dryRun: false, sweep: true, itemsFailed: 0 })
  assert.ok((await collect(provider.run(ctx))).some(item => item.reconcile))
  assert.equal((await collect(provider.run(ctx))).length, 0)
  await fs.writeFile(settingsFile, JSON.stringify({ tokenUsage: { outputTokens: 20 } }))
  assert.ok((await collect(provider.run(ctx))).some(item => item.reconcile))
  const windowed = await collect(readDroidTranscript(file, { root, allowed: () => true, window: { sinceMs: Date.parse('2026-10-21') } }))
  assert.ok(windowed.every(item => !item.reconcile))
  await fs.writeFile(settingsFile, 'invalid JSON')
  assert.deepEqual(await collect(readDroidTranscript(file, { root, allowed: () => false })), [{ dropped: true }])
  // A bad sidecar costs only the usage row: messages and the cursor still land.
  const assertUsageOnlyLost = (/** @type {any[]} */ items) => {
    assert.ok(items.some(item => item.projection && !item.reconcile))
    assert.ok(items.every(item => !item.reconcile))
    assert.ok(items.some(item => item.usageUnavailable))
    assert.equal(items.at(-1).cursor.usageFingerprint, undefined)
  }
  assertUsageOnlyLost(await collect(readDroidTranscript(file, { root, allowed: () => true })))
  await fs.writeFile(settingsFile, 'x'.repeat(MAX_SETTINGS_BYTES + 1))
  assertUsageOnlyLost(await collect(readDroidTranscript(file, { root, allowed: () => true })))
  const swept = await collect(provider.run(ctx))
  assert.ok(swept.some(item => item.type !== 'event'))
  assert.ok(swept.every(item => !item.reconcile && item.event !== 'file_failed'))
  // Usage retries on the next sweep rather than being marked done.
  assert.ok((await collect(provider.run(ctx))).length > 0)
  if (process.platform !== 'win32') {
    await fs.unlink(settingsFile)
    const outside = path.join(home, 'unrelated.json')
    await fs.writeFile(outside, '{}')
    await fs.symlink(outside, settingsFile)
    assertUsageOnlyLost(await collect(readDroidTranscript(file, { root, allowed: () => true })))
  }
})

test('Droid incremental reader handles append, partial UTF-8 lines, header rewrites and same-size edits', async t => {
  const { file, root, records } = await setup(t)
  // A fingerprint vouches for an unchanged file only once the stat has aged
  // past the filesystem timestamp tick (`fingerprintSettled`), and this
  // fixture is always freshly written. Reading the clock a minute ahead
  // makes the fixture settled, so the cursor-reuse paths below exercise the
  // fingerprint comparison rather than the freshness replay.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 })
  const opts = { root, allowed: () => true }
  const first = await collect(readDroidTranscript(file, opts))
  assert.equal(rows(first).length, 5)
  const cursor = first.at(-1).cursor
  assert.ok(cursor)
  assert.equal(rows(await collect(readDroidTranscript(file, { ...opts, cursor }))).length, 0)
  const appended = JSON.stringify({ ...message(4), message: { role: 'user', content: 'Unicode ☃' } })
  const buffer = Buffer.from(appended + '\n')
  await fs.appendFile(file, buffer.subarray(0, buffer.length - 4))
  const partial = await collect(readDroidTranscript(file, { ...opts, cursor }))
  assert.equal(rows(partial).length, 0)
  assert.equal(partial.at(-1).cursor.offset, cursor.offset)
  await fs.appendFile(file, buffer.subarray(buffer.length - 4))
  assert.equal(rows(await collect(readDroidTranscript(file, { ...opts, cursor: partial.at(-1).cursor }))).length, 1)
  records[0].title = 'A longer rewritten title'
  await fs.writeFile(file, records.map(e => JSON.stringify(e)).join('\n') + '\n')
  const rewrite = await collect(readDroidTranscript(file, { ...opts, cursor }))
  assert.equal(rows(rewrite).length, 5)
  records[1].message.content[0].text = 'Read different!!'
  await fs.writeFile(file, records.map(e => JSON.stringify(e)).join('\n') + '\n')
  // Any filesystem can leave mtime and ctime untouched for a rewrite inside
  // the same timestamp tick, so a back-to-back same-size edit can fingerprint
  // as unchanged; a real later edit carries a different mtime, stamped here
  // so the assertion below exercises the fingerprint mismatch
  // deterministically. Stamped settled relative to the mocked clock (30s
  // behind it, well past the tick), or the freshness replay would fire first
  // and the mismatch path would go untested. (An unstamped same-tick rewrite
  // is covered regardless: its stat is not settled, which replays too.)
  const edited = new Date(Date.now() - 30_000)
  await fs.utimes(file, edited, edited)
  assert.equal(rows(await collect(readDroidTranscript(file, { ...opts, cursor: rewrite.at(-1).cursor }))).length, 5)
})

test('Droid bounds work per scan, maintains positions across batches and honors time windows', async t => {
  const { file, root, records } = await setup(t)
  const entries = Array.from({ length: 150 }, (_, i) => message(i))
  delete /** @type {any} */ (entries[10]).seq
  entries[80].timestamp = '2026-10-21T12:00:00Z'
  await fs.writeFile(file, [records[0], ...entries].map(e => JSON.stringify(e)).join('\n') + '\n')
  const opts = { root, allowed: () => true }
  const all = await collect(readDroidTranscript(file, opts))
  assert.deepEqual(rows(all).map(r => r.message_index), Array.from({ length: 150 }, (_, i) => i))
  assert.ok(all.filter(i => i.projection).every(i => i.projection.messages.length <= 64))
  const filtered = await collect(readDroidTranscript(file, { ...opts, window: { sinceMs: Date.parse('2026-10-21') } }))
  assert.deepEqual(rows(filtered).map(r => r.message_index), [80])
  const bounded = await collect(readDroidTranscript(file, { ...opts, maxBytes: 1024 }))
  assert.ok(rows(bounded).length < 150)
  assert.equal(bounded.at(-1).complete, false)
  const rest = await collect(readDroidTranscript(file, { ...opts, cursor: bounded.at(-1).cursor }))
  assert.equal(rows(bounded).length + rows(rest).length, 150)
})

test('Droid refuses outside-root files, unsupported headers and budgets, and leaves pending records retryable', async t => {
  const { file, root, records, home } = await setup(t)
  const opts = { root, allowed: () => true }
  const outside = path.join(home, 'outside.jsonl')
  await fs.copyFile(file, outside)
  // File symlink creation needs Developer Mode on win32, so the
  // symlink-escape arrangement stays POSIX-only.
  if (process.platform !== 'win32') {
    const link = path.join(root, 'link.jsonl')
    await fs.symlink(outside, link)
    await assert.rejects(collect(readDroidTranscript(link, opts)), /outside_root/)
  }
  await assert.rejects(collect(readDroidTranscript(file, { ...opts, sessionId: 'other' })), /unsupported_session/)
  assert.ok((await collect(readDroidTranscript(file, { ...opts, allowed: () => false })))[0].dropped)
  await fs.appendFile(file, 'x'.repeat(MAX_LINE_BYTES + 1))
  await assert.rejects(collect(readDroidTranscript(file, opts)), /line_budget/)
  const fd = await fs.open(file, 'r+')
  await fd.truncate(MAX_FILE_BYTES + 1)
  await fd.close()
  await assert.rejects(collect(readDroidTranscript(file, opts)), /file_budget/)
  records[3].message.content[0].content = '__TOOL_RESULT_PENDING__'
  await fs.writeFile(file, records.map(e => JSON.stringify(e)).join('\n') + '\n')
  const pending = await collect(readDroidTranscript(file, opts))
  assert.equal(rows(pending).length, 3)
  assert.equal(pending.at(-1).complete, false)
})

test('Droid recovery fingerprints only completed writes, retries failure and honors exclusions', async t => {
  const { home, file, records } = await setup(t)
  // Settle the freshly written fixture (see the incremental reader test):
  // the sweep's unchanged-skip trusts a fingerprint only past the tick.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 })
  const ignored = new Set()
  const provider = createDroidBackfillProvider({ env: { HOME: home }, ignoredSessions: ignored })
  const ctx = /** @type {any} */ ({ env: {}, log: silent, dryRun: true, sweep: true, itemsFailed: 0 })
  assert.ok((await collect(provider.run(ctx))).some(i => i.value))
  ctx.dryRun = false
  for await (const item of provider.run(ctx)) if (item.type !== 'event') ctx.itemsFailed++
  assert.ok((await collect(provider.run(ctx))).some(i => i.value))
  assert.equal((await collect(provider.run(ctx))).length, 0)
  await fs.appendFile(file, JSON.stringify(message(4)) + '\n')
  assert.ok((await collect(provider.run(ctx))).some(i => i.value))
  ignored.add(records[0].id)
  ctx.sweep = false
  assert.equal((await collect(provider.run(ctx))).length, 0)
  ignored.clear()
  await fs.writeFile(path.join(home, '.hypignore'), 'ignore\n')
  assert.equal((await collect(provider.run(ctx))).length, 0)
  assert.equal(createDroidBackfillProvider({ config: { backfill: { on_join: false } } }).sweep, undefined)
  assert.equal(validateDroidConfig({ backfill: { window_days: 7 }, listen_port: 4324 }).ok, true)
  assert.equal(validateDroidConfig({ unexpected: true }).ok, false)
})

test('Droid cursor does not vouch for a same-size file before its stat settles', async t => {
  const { file, root } = await setup(t)
  const opts = { root, allowed: () => true }
  const first = await collect(readDroidTranscript(file, opts))
  assert.equal(rows(first).length, 5)
  // The file is freshly written, so its fingerprint sits inside the
  // filesystem timestamp tick, where a same-size rewrite can leave every
  // stat field unchanged. The reader must replay (harmless by native ID)
  // rather than let that fingerprint vouch for the file.
  assert.equal(rows(await collect(readDroidTranscript(file, { ...opts, cursor: first.at(-1).cursor }))).length, 5)
})

test('Droid sweep re-reads a file whose fingerprint has not settled', async t => {
  const { home } = await setup(t)
  const provider = createDroidBackfillProvider({ env: { HOME: home }, ignoredSessions: new Set() })
  const ctx = /** @type {any} */ ({ env: {}, log: silent, dryRun: false, sweep: true, itemsFailed: 0 })
  assert.ok((await collect(provider.run(ctx))).some(i => i.value))
  // The committed fingerprint was taken from a freshly written file, inside
  // the tick: the recovery lane is what catches an in-place rewrite the
  // live lane missed, so the next sweep reads again instead of skipping.
  assert.ok((await collect(provider.run(ctx))).some(i => i.value))
})

test('Droid attach preserves existing hooks and settings fallbacks, is idempotent and detaches from disk', async t => {
  const { home } = await setup(t)
  const env = { HOME: home, HYP_HOME: path.join(home, '.hyp'), FACTORY_HOME_OVERRIDE: home, DROID_HOME: '/must-not-use' }
  const settingsPath = droidHooksPath({ env })
  const original = { Stop: [{ matcher: 'user', hooks: [{ type: 'command', command: 'echo existing' }] }] }
  const fallback = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo fallback' }] }] } }
  await fs.writeFile(settingsPath, JSON.stringify(original))
  await fs.writeFile(path.join(home, '.factory', 'settings.json'), JSON.stringify(fallback))
  const opts = { env, endpoint: 'http://127.0.0.1:4324', version: '1.0.0' }
  assert.equal((await attachDroidHooks({ ...opts, dryRun: true })).changed, true)
  assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, 'utf8')), original)
  assert.equal((await attachDroidHooks(opts)).changed, true)
  assert.equal((await attachDroidHooks(opts)).changed, false)
  const attached = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.deepEqual(Object.keys(attached).sort(), [...DROID_EVENTS].sort())
  assert.equal((await probeClientAttachFromDescriptor({ descriptor, homeDir: home, env })).attached, true)
  assert.equal(attached.Stop[0].hooks[0].command, 'echo existing')
  assert.equal(attached.SessionStart[0].hooks[0].command, 'echo fallback')
  assert.ok(DROID_EVENTS.every(event => attached[event].some(group => group.hooks.some(h => h.command.includes('hook.mjs')))))
  attached.Stop.push({ hooks: [{ type: 'command', command: 'echo later' }] })
  await fs.writeFile(settingsPath, JSON.stringify(attached))
  await detachClientFromDisk({ descriptor, homeDir: home, env })
  const detached = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.deepEqual(detached, { ...original, Stop: [...original.Stop, { hooks: [{ type: 'command', command: 'echo later' }] }] })
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(home, '.factory', 'settings.json'), 'utf8')), fallback)
  assert.equal((await probeClientAttachFromDescriptor({ descriptor, homeDir: home, env })).attached, false)
})

test('Droid migrates inline ownership to HypAware state and updates its endpoint without duplicate hooks', async t => {
  const { home } = await setup(t)
  const env = { HOME: home, HYP_HOME: path.join(home, '.hyp') }
  const opts = { homeDir: home, env, endpoint: 'http://127.0.0.1:4324', version: '1' }
  const settingsPath = droidHooksPath(opts)
  const markerPath = /** @type {string} */ (clientHookMarkerPath('droid', settingsPath, env, home))
  await attachDroidHooks(opts)
  const hooks = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  hooks._hypaware = JSON.parse(await fs.readFile(markerPath, 'utf8'))
  await fs.writeFile(settingsPath, JSON.stringify(hooks))
  await fs.unlink(markerPath)
  assert.equal((await probeClientAttachFromDescriptor({ descriptor, homeDir: home, env })).markerFormatStale, true)
  await attachDroidHooks({ ...opts, dryRun: true })
  await assert.rejects(fs.access(markerPath), { code: 'ENOENT' })
  assert.ok(JSON.parse(await fs.readFile(settingsPath, 'utf8'))._hypaware)
  await attachDroidHooks({ ...opts, endpoint: 'http://127.0.0.1:4325' })
  const migrated = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.deepEqual(Object.keys(migrated).sort(), [...DROID_EVENTS].sort())
  assert.ok(Object.values(migrated).every(groups => groups.length === 1 && groups[0].hooks[0].command.endsWith("'127.0.0.1:4325'")))
  assert.equal((await probeClientAttachFromDescriptor({ descriptor, homeDir: home, env })).markerFormatStale, undefined)
  await detachClientFromDisk({ descriptor, homeDir: home, env })
  assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, 'utf8')), {})
  await assert.rejects(fs.access(markerPath), { code: 'ENOENT' })
})

test('Droid retains old and proposed ownership when updating hooks fails', async t => {
  const { home } = await setup(t)
  const env = { HOME: home, HYP_HOME: path.join(home, '.hyp') }
  const opts = { homeDir: home, env, endpoint: 'http://127.0.0.1:4324', version: '1' }
  await attachDroidHooks(opts)
  const settingsPath = droidHooksPath(opts)
  const rename = fs.rename.bind(fs)
  const mocked = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === settingsPath) throw new Error('simulated hooks write failure')
    return rename(from, to)
  })
  await assert.rejects(attachDroidHooks({ ...opts, endpoint: 'http://127.0.0.1:4325' }), /simulated/)
  mocked.mock.restore()
  await detachClientFromDisk({ descriptor, homeDir: home, env })
  assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, 'utf8')), {})
})

test('Droid external ownership is scoped to Factory home and corrupt records fail closed', async t => {
  const { home } = await setup(t)
  const env = { HOME: home, HYP_HOME: path.join(home, '.hyp') }
  const opts = { homeDir: home, env, endpoint: 'http://127.0.0.1:4324', version: '1' }
  const settingsPath = droidHooksPath(opts)
  const markerPath = /** @type {string} */ (clientHookMarkerPath('droid', settingsPath, env, home))
  const otherPath = droidHooksPath({ env: { ...env, FACTORY_HOME_OVERRIDE: path.join(home, 'other') } })
  assert.notEqual(clientHookMarkerPath('droid', otherPath, env, home), markerPath)
  await attachDroidHooks(opts)
  const before = await fs.readFile(settingsPath, 'utf8')
  await fs.writeFile(markerPath, '{}')
  await assert.rejects(attachDroidHooks(opts), /managed hook record/)
  await assert.rejects(detachClientFromDisk({ descriptor, homeDir: home, env }), /ownership record/)
  assert.match((await probeClientAttachFromDescriptor({ descriptor, homeDir: home, env })).error ?? '', /ownership record/)
  assert.equal(await fs.readFile(settingsPath, 'utf8'), before)
})

test('Droid legacy inline records still detach without loading the adapter', async t => {
  const { home } = await setup(t)
  const env = { HOME: home, HYP_HOME: path.join(home, '.hyp') }
  const settingsPath = droidHooksPath({ env })
  await fs.writeFile(settingsPath, JSON.stringify({
    Stop: [{ hooks: [{ type: 'command', command: 'old-hyp-hook' }, { type: 'command', command: 'user-hook' }] }],
    _hypaware: { managed: { hook_entries: [{ event: 'Stop', command: 'old-hyp-hook' }] } },
  }))
  await detachClientFromDisk({ descriptor, homeDir: home, env })
  assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, 'utf8')), {
    Stop: [{ hooks: [{ type: 'command', command: 'user-hook' }] }],
  })
})

test('Droid refuses legacy hook shadowing and corrupt exclusion state', async t => {
  const { home } = await setup(t)
  await fs.mkdir(path.join(home, '.factory', 'hooks'))
  await fs.writeFile(path.join(home, '.factory', 'hooks', 'hooks.json'), '{}')
  await assert.rejects(attachDroidHooks({ homeDir: home, endpoint: 'http://127.0.0.1:4324', version: '1' }), /legacy/)
  const state = path.join(home, 'state')
  const ignored = new SessionIgnoreSet(state, silent)
  await fs.mkdir(path.join(state, 'session-ignores'), { recursive: true })
  await fs.writeFile(path.join(state, 'session-ignores', 'broken.json'), 'broken')
  const provider = createDroidBackfillProvider({ env: { HOME: home }, ignoredSessions: ignored })
  await assert.rejects(collect(provider.run(/** @type {any} */ ({ env: {}, log: silent }))), /exclusions|unreadable/)
})

test('Droid live writer failure leaves the cursor retryable; persistent opt-out and request boundaries apply', async t => {
  const { home, file, records } = await setup(t)
  const { createStartDroidSource } = await import('../../hypaware-core/plugins-workspace/droid/src/listener.js')
  const recorded = []
  let fail = true
  const storage = {
    cacheTablePath: () => '/cache/droid', async discoverCachePartitions() { return [] },
    async *readRows() {}, async *readSpooledRows() { yield* recorded },
    async appendRows(_plugin, _contract, batch) {
      if (fail) throw new Error('simulated write failure')
      recorded.push(...batch)
    },
  }
  const ignored = new SessionIgnoreSet(path.join(home, 'state'), silent)
  const source = await createStartDroidSource({ ignoredSessions: ignored })(/** @type {any} */ ({ config: { listen_port: 0 }, env: { HOME: home }, storage, log: silent }))
  t.after(() => source.stop())
  const endpoint = `http://127.0.0.1:${(await source.status?.())?.details?.listen_port}`
  const notification = { session_id: records[0].id, transcript_path: file }
  const post = (value = notification, route = '/hook', type = 'application/json') => fetch(endpoint + route, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(value) })
  assert.equal((await post()).status, 500)
  assert.equal((await source.status?.())?.details?.cursor_count, 0)
  fail = false
  assert.equal((await post()).status, 200)
  assert.equal(recorded.length, 5)
  assert.equal((await post()).status, 200)
  assert.equal(recorded.length, 5)
  assert.equal((await post(notification, '/hook', 'text/plain')).status, 415)
  assert.equal((await post({ ...notification, transcript_path: 'relative' })).status, 400)
  const wrongHost = await new Promise((resolve, reject) => {
    const req = http.request(endpoint + '/hook', { method: 'POST', headers: { host: 'attacker.example', 'content-type': 'application/json' } }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end(JSON.stringify(notification))
  })
  assert.equal(wrongHost, 421)
  const oversized = await fetch(endpoint + '/hook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(17000) })
  assert.equal(oversized.status, 413)
  const control = await fetch(endpoint + '/_hypaware/ignore/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: records[0].id }) })
  assert.equal(control.status, 200)
  await fs.appendFile(file, JSON.stringify(message(4)) + '\n')
  assert.equal((await post()).status, 202)
  assert.equal(recorded.length, 5)
  const restartedIgnores = new SessionIgnoreSet(path.join(home, 'state'), silent)
  const recovery = createDroidBackfillProvider({ env: { HOME: home }, ignoredSessions: restartedIgnores })
  assert.equal((await collect(recovery.run(/** @type {any} */ ({ env: {}, log: silent })))).length, 0)
})

test('Droid live capture and recovery fail closed when the session folder cannot be probed', async t => {
  if (process.getuid?.() === 0) return t.skip('root reads through directory permissions')
  const { home, file, records } = await setup(t)
  const locked = path.join(home, 'locked')
  await fs.mkdir(locked)
  records[0].cwd = locked
  await fs.writeFile(file, records.map(e => JSON.stringify(e)).join('\n') + '\n')
  const { createStartDroidSource } = await import('../../hypaware-core/plugins-workspace/droid/src/listener.js')
  /** @param {string} state */
  async function capture(state) {
    const recorded = []
    const storage = {
      cacheTablePath: () => '/cache/droid', async discoverCachePartitions() { return [] },
      async *readRows() {}, async *readSpooledRows() { yield* recorded },
      async appendRows(_plugin, _contract, batch) { recorded.push(...batch) },
    }
    const ignoredSessions = new SessionIgnoreSet(path.join(home, `state-${state}`), silent)
    const source = await createStartDroidSource({ ignoredSessions })(/** @type {any} */ ({ config: { listen_port: 0 }, env: { HOME: home }, storage, log: silent }))
    try {
      const endpoint = `http://127.0.0.1:${(await source.status?.())?.details?.listen_port}`
      await fetch(endpoint + '/hook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: records[0].id, transcript_path: file }) })
    } finally {
      await source.stop()
    }
    const recovery = createDroidBackfillProvider({ env: { HOME: home }, ignoredSessions })
    const recovered = await collect(recovery.run(/** @type {any} */ ({ env: {}, log: silent, dryRun: true })))
    return { live: recorded.length, recovered: recovered.filter(i => i.value).length }
  }
  await fs.writeFile(path.join(locked, '.hypignore'), 'ignore\n')
  assert.deepEqual(await capture('readable'), { live: 0, recovered: 0 })
  await fs.chmod(locked, 0o000)
  try {
    assert.deepEqual(await capture('locked'), { live: 0, recovered: 0 })
  } finally {
    await fs.chmod(locked, 0o700)
  }
  await fs.unlink(path.join(locked, '.hypignore'))
  const open = await capture('open')
  assert.equal(open.live, 5)
  assert.ok(open.recovered > 0)
})
