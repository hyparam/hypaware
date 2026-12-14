// @ts-check
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { aiGatewayRowsFromProjectedExchange } from '../../hypaware-core/plugins-workspace/ai-gateway/src/message_projector.js'
import { deriveIsUserInput } from '../../hypaware-core/plugins-workspace/ai-gateway/src/is_user_input.js'
import { withUsageColumns } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { createNanoclawBackfillProvider, writeGuards } from '../../hypaware-core/plugins-workspace/nanoclaw/src/backfill.js'
import { readGroups, discoverFiles, discoverNanoclawRoots, readTranscript, projectTranscript, MAX_FILE_BYTES } from '../../hypaware-core/plugins-workspace/nanoclaw/src/transcripts.js'
import { validateNanoclawConfig } from '../../hypaware-core/plugins-workspace/nanoclaw/src/config.js'
import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'
import { dispatch } from '../../src/core/cli/dispatch.js'
import { runNanoclawDiscover } from '../../src/core/commands/clients.js'
import { readObservabilityEnv } from '../../src/core/observability/env.js'
import { isolatedClientEnv } from '../../hypaware-core/smoke/lib/isolation.js'

const silent = { info() {}, warn() {}, debug() {}, error() {} }
const fixture = await fs.readFile(new URL('../../hypaware-core/smoke/fixtures/nanoclaw-session.jsonl', import.meta.url), 'utf8')

/** @param {any} t */
async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-nanoclaw-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const group = { id: 'group-1', cwd: path.join(root, 'groups', 'test'), projects: path.join(root, 'data', 'v2-sessions', 'group-1', '.claude-shared', 'projects') }
  const file = path.join(group.projects, '-workspace-agent', 'session.jsonl')
  await fs.mkdir(group.cwd, { recursive: true })
  await fs.mkdir(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(path.join(root, 'data', 'v2.db'))
  db.exec("CREATE TABLE agent_groups (id TEXT, folder TEXT); INSERT INTO agent_groups VALUES ('group-1', 'test')")
  db.close()
  await fs.writeFile(file, fixture)
  const health = { groups: 0, files_read: 0, files_unchanged: 0, files_failed: 0, policy_drops: 0, deferred: false }
  const ignoredSessions = new SessionIgnoreSet(path.join(root, 'state'))
  const provider = createNanoclawBackfillProvider({ config: { root }, ignoredSessions }, health)
  return { root, file, group, health, provider, ignoredSessions }
}

/** @param {any} provider @param {any} [extra] */
async function collect(provider, extra = {}) {
  const items = []
  for await (const item of provider.run({ log: silent, env: {}, itemsFailed: 0, ...extra })) { if (item.type === 'event' && item.event === 'progress') continue; items.push(item) }
  return items
}
/** @param {any[]} items */
function rows(items) { return items.filter(i => i.value).flatMap(i => aiGatewayRowsFromProjectedExchange(i.value)) }

test('NanoClaw uses native Claude tools, IDs and one usage carrier per API response', async t => {
  const { provider, group } = await setup(t)
  const result = rows(await collect(provider))
  assert.equal(result.length, 5)
  assert.ok(result.every(r => r.client_name === 'nanoclaw' && r.cwd === group.cwd))
  assert.deepEqual(result.map(r => r.message_id), ['nc-u1', 'nc-a1', 'nc-a2', 'nc-u2', 'nc-a3'])
  assert.deepEqual(result.map(r => r.message_index), [0, 1, 2, 3, 4])
  assert.ok(result.some(r => r.part_type === 'tool_result' && r.tool_call_id === 'nc-tool'))
  assert.equal(result.reduce((sum, r) => sum + Number(/** @type {any} */ (r.attributes)?.usage?.input_tokens ?? 0), 0), 6)
  assert.ok(result.every(r => /** @type {any} */ (r.attributes)?.nanoclaw?.agent_group_id === 'group-1'))
})

test('NanoClaw prompts are decided by the Claude Code markers on their transcript lines', async t => {
  const { provider, file } = await setup(t)
  const line = (/** @type {string} */ uuid, /** @type {Record<string, unknown>} */ marker) => JSON.stringify({ type: 'user', uuid, sessionId: 'nc-marked',
    timestamp: '2026-10-21T10:00:00Z', message: { role: 'user', content: uuid }, ...marker }) + '\n'
  await fs.writeFile(file, line('sent', { origin: { kind: 'human' }, promptSource: 'sdk' }) + line('notified', { origin: { kind: 'task-notification' } }) + line('unmarked', {}))
  const result = rows(await collect(provider))
  assert.deepEqual(result.map(r => [r.message_id, deriveIsUserInput(r)]), [['sent', true], ['notified', false], ['unmarked', null]])
})

test('NanoClaw windows keep native positions; rotation preserves identity and subagent files are found', async t => {
  const { root, file, provider, group } = await setup(t)
  const before = rows(await collect(provider))
  const filtered = rows(await collect(provider, { since: '2026-10-21T10:00:03Z' }))
  assert.deepEqual(filtered.map(r => r.message_index), [3, 4])
  assert.deepEqual(filtered[0].previous_message_id, ['nc-a2'])
  await fs.rename(file, `${file}.rotated-123`)
  assert.deepEqual(rows(await collect(provider)).map(r => r.part_id), before.map(r => r.part_id))
  const sub = path.join(path.dirname(file), 'session', 'subagents', 'agent-1.jsonl')
  await fs.mkdir(path.dirname(sub), { recursive: true })
  await fs.writeFile(sub, fixture.split('\n').filter(Boolean).map(line => JSON.stringify({ ...JSON.parse(line), agentId: 'agent-1', isSidechain: true, uuid: `sub-${JSON.parse(line).uuid}` })).join('\n') + '\n')
  assert.equal((await discoverFiles(root, [group])).length, 2)
  assert.ok(rows(await collect(provider)).some(r => r.agent_id === 'agent-1'))
})

test('NanoClaw fingerprints skip unchanged files, but not dry runs, failed writes or unfinished appends', async t => {
  const { provider, file, health } = await setup(t)
  await collect(provider, { sweep: true, dryRun: true })
  assert.equal(rows(await collect(provider, { sweep: true })).length, 5)
  assert.equal(rows(await collect(provider, { sweep: true })).length, 0)
  assert.equal(health.files_unchanged, 1)
  const append = JSON.stringify({ type: 'user', uuid: 'new', sessionId: 'nc-session', timestamp: '2026-10-21T10:00:05Z', message: { role: 'user', content: 'More ☃' } })
  await fs.appendFile(file, append)
  await collect(provider, { sweep: true })
  assert.equal(health.deferred, true)
  await fs.appendFile(file, '\n')
  const ctx = { log: silent, env: {}, sweep: true, itemsFailed: 0 }
  for await (const item of provider.run(/** @type {any} */ (ctx))) if ('value' in item) ctx.itemsFailed++
  assert.equal(rows(await collect(provider, { sweep: true })).length, 6)
  assert.equal(rows(await collect(provider, { sweep: true })).length, 0)
})

test('NanoClaw maps host workspace ignore policy and persists session exclusions across providers', async t => {
  const { provider, group, root, ignoredSessions, health } = await setup(t)
  const ignore = path.join(group.cwd, '.hypignore')
  await fs.writeFile(ignore, 'ignore\n')
  assert.equal(rows(await collect(provider)).length, 0)
  assert.equal(health.files_read, 0)
  await fs.unlink(ignore)
  ignoredSessions.add('nc-session')
  assert.equal(rows(await collect(provider, { sweep: true })).length, 0)
  const second = createNanoclawBackfillProvider({ config: { root }, ignoredSessions: new SessionIgnoreSet(path.join(root, 'state')) }, health)
  assert.equal(rows(await collect(second)).length, 0)
  ignoredSessions.delete('nc-session')
  assert.equal(rows(await collect(provider, { sweep: true })).length, 5)
  const items = await collect(provider)
  await fs.writeFile(ignore, 'ignore\n')
  assert.equal(writeGuards.get(items[0])?.(), false)
  await fs.unlink(ignore)
  await fs.writeFile(path.join(root, 'state', 'session-ignores', 'bad.json'), 'broken')
  await assert.rejects(collect(provider), /capture unavailable/)
})

test('NanoClaw refuses unknown catalogs, path escapes, symlinks and oversized or malformed transcripts', async t => {
  const { root, file, group, provider, health } = await setup(t)
  const outside = path.join(root, 'outside.jsonl')
  await fs.writeFile(outside, fixture)
  await fs.unlink(file)
  // The planted file symlink needs Developer Mode on win32; the other
  // refusal shapes below still run there.
  if (process.platform !== 'win32') {
    await fs.symlink(outside, file)
    await assert.rejects(readTranscript(root, { file, group }), /unsafe_path/)
    assert.equal((await discoverFiles(root, [group])).length, 0)
    await fs.unlink(file)
  }
  await fs.writeFile(file, '{malformed}\n')
  await collect(provider)
  assert.equal(health.files_failed, 1)
  await fs.truncate(file, MAX_FILE_BYTES + 1)
  await assert.rejects(readTranscript(root, { file, group }), /file_budget/)
  await fs.writeFile(file, 'x'.repeat(4 * 1024 * 1024 + 1))
  await assert.rejects(readTranscript(root, { file, group }), /line_budget/)
  const manyBlocks = { ...JSON.parse(fixture.split('\n')[0]), message: { role: 'user', content: Array.from({ length: 20001 }, () => ({ type: 'text', text: 'x' })) } }
  await fs.writeFile(file, JSON.stringify(manyBlocks) + '\n')
  await assert.rejects(readTranscript(root, { file, group }), /entry_budget/)
  const db = new DatabaseSync(path.join(root, 'data', 'v2.db'))
  db.exec("UPDATE agent_groups SET folder = '../escape'")
  db.close()
  await assert.rejects(readGroups(root), /unsupported_group/)
  await fs.unlink(path.join(root, 'data', 'v2.db'))
  await assert.rejects(collect(provider), /capture unavailable/)
})

test('NanoClaw config is explicit and automatic recovery honors opt-out', () => {
  assert.equal(validateNanoclawConfig({ root: '/tmp/nano', backfill: { on_join: false, window_days: 1 } }).ok, true)
  for (const config of [undefined, {}, { root: 'relative' }, { root: '/tmp/nano', other: true }]) assert.equal(validateNanoclawConfig(config).ok, false)
  const provider = createNanoclawBackfillProvider({ config: { root: '/tmp/nano', backfill: { on_join: false } } }, /** @type {any} */ ({}))
  assert.equal(provider.sweep, undefined)
})

test('NanoClaw waits for a boundary on legacy records without finalized response metadata', async t => {
  const { file, provider, health } = await setup(t)
  const records = fixture.trim().split('\n')
  await fs.writeFile(file, records.slice(0, 2).join('\n') + '\n')
  const first = rows(await collect(provider, { sweep: true }))
  assert.equal(first.length, 1)
  assert.equal(health.deferred, true)
  await fs.appendFile(file, records[2] + '\n')
  assert.equal(rows(await collect(provider, { sweep: true })).length, 1)
  await fs.appendFile(file, records.slice(3).join('\n') + '\n')
  const finished = rows(await collect(provider, { sweep: true }))
  const unique = new Map([...first, ...finished].map(row => [row.part_id, row]))
  assert.equal(unique.size, 5)
  assert.equal([...unique.values()].reduce((sum, row) => sum + Number(/** @type {any} */ (row.attributes)?.usage?.input_tokens ?? 0), 0), 6)
})

test('real NanoClaw subagent and crash tails capture finalized usage without a turn marker', async t => {
  const { root, file, group, health, provider } = await setup(t)
  // Actual SDK 0.3.296 / CLI 2.1.296 output, with a deterministic local model
  // and a real Read tool. Only chat records and their native fields retained.
  const native = await fs.readFile(new URL('../../hypaware-core/smoke/fixtures/nanoclaw-subagent.jsonl', import.meta.url), 'utf8')
  const records = native.trim().split('\n')
  const captured = new Map()
  // Simulate a sweep between the two finalized blocks of one API response.
  // Restart recovery after each append: no in-memory completion state needed.
  for (let end = 1; end <= records.length; end++) {
    await fs.writeFile(file, records.slice(0, end).join('\n') + '\n')
    const fresh = createNanoclawBackfillProvider({ config: { root } }, health)
    for (const row of rows(await collect(fresh))) if (!captured.has(row.part_id)) captured.set(row.part_id, row)
  }
  const result = [...captured.values()]
  assert.equal(result.length, 5)
  assert.equal(health.deferred, false)
  assert.ok(result.every(row => row.agent_id === 'aa1c14af41b6d836d' && row.cwd === group.cwd))
  assert.equal(result.reduce((sum, row) => sum + Number(/** @type {any} */ (row.attributes)?.usage?.input_tokens ?? 0), 0), 22)
  assert.equal(result.reduce((sum, row) => sum + Number(/** @type {any} */ (row.attributes)?.usage?.output_tokens ?? 0), 0), 14)
  assert.equal(rows(await collect(provider, { sweep: true })).length, 5)
  assert.equal(rows(await collect(provider, { sweep: true })).length, 0, 'completed subagents are fingerprinted instead of reread forever')
  // A crash after finalized tool blocks, before the tool result or cost-state,
  // preserves the response and its usage rather than deferring it forever.
  await fs.writeFile(file, records.slice(0, 3).join('\n') + '\n')
  const crashed = rows(await collect(provider))
  assert.equal(crashed.length, 3)
  assert.equal(health.deferred, false)
  assert.equal(crashed.reduce((sum, row) => sum + Number(/** @type {any} */ (row.attributes)?.usage?.input_tokens ?? 0), 0), 11)
})

test('NanoClaw scan budget makes progress through mixed-case paths and restarts recover all history', async t => {
  const { root, file, provider, health } = await setup(t)
  await fs.unlink(file)
  // Five valid 13 MiB files exceed one scan. Pending tails force rereads,
  // exposing cursor starvation even when earlier files never fingerprint.
  const names = ['a', 'b', 'c', 'd', 'Z']
  const filler = JSON.stringify({ type: 'attachment', padding: 'x'.repeat(1024 * 1024 - 100) }) + '\n'
  for (const name of names) {
    const user = JSON.stringify({ type: 'user', uuid: name, sessionId: name, timestamp: '2026-10-21T10:00:00Z', message: { role: 'user', content: name } }) + '\n'
    await fs.writeFile(path.join(path.dirname(file), `${name}.jsonl`), user + filler.repeat(13) + '{')
  }
  const seen = new Set()
  for (let i = 0; i < 3; i++) {
    for (const row of rows(await collect(provider, { sweep: true }))) seen.add(row.session_id)
    assert.equal(health.deferred, true)
    assert.ok(health.files_read <= 4)
  }
  assert.deepEqual([...seen].sort(), [...names].sort())
  // A fresh process ignores old process-local fingerprints and can reread.
  const fresh = createNanoclawBackfillProvider({ config: { root } }, health)
  assert.ok(rows(await collect(fresh, { sweep: true })).length > 0)
  assert.deepEqual(rows(await collect(fresh)).map(row => row.session_id).sort(), [...names].sort(),
    'explicit imports complete the discovered history instead of rereading the same budgeted prefix forever')
})

test('NanoClaw retries an append during a snapshot and recovers rotation during a read', async t => {
  const { file, provider, health } = await setup(t)
  const extra = JSON.stringify({ type: 'user', uuid: 'concurrent', sessionId: 'nc-session', timestamp: '2026-10-21T10:00:05Z', message: { role: 'user', content: 'Concurrent append' } }) + '\n'
  const open = fs.open.bind(fs)
  let mutation = 'append'
  // Pause at a real file read, then mutate the file before the consistency
  // check. No timing sleeps or probabilistic scheduling in this race test.
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args)
    if (args[0] !== file) return handle
    const read = handle.read.bind(handle)
    handle.read = async (...readArgs) => {
      const result = await read(...readArgs)
      const action = mutation
      mutation = ''
      if (action === 'append') await fs.appendFile(file, extra)
      if (action === 'rotate') {
        await fs.rename(file, `${file}.rotated-456`)
        await fs.writeFile(file, extra)
      }
      return result
    }
    return handle
  })
  assert.equal(rows(await collect(provider, { sweep: true })).length, 0)
  assert.equal(health.files_failed, 1)
  const recovered = rows(await collect(provider, { sweep: true }))
  assert.equal(recovered.length, 6)
  assert.equal(health.files_failed, 0)
  mutation = 'rotate'
  // Manual recovery reads even when the scheduled fingerprint is unchanged.
  const duringRotation = rows(await collect(provider))
  const afterRotation = rows(await collect(provider, { sweep: true }))
  const unique = new Map([...recovered, ...duringRotation, ...afterRotation].map(row => [row.part_id, row]))
  assert.equal(unique.size, 6)
  assert.equal(health.files_failed, 0)
})

test('NanoClaw-only session controls persist exclusions through dispatch without a gateway', async t => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-nanoclaw-cli-')))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const configPath = path.join(home, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify({ version: 2, auto_update: false, plugins: [{ name: '@hypaware/nanoclaw', config: { root: path.join(home, 'nano') } }] }))
  const env = { ...isolatedClientEnv(process.env, home), HYP_HOME: home, HYP_CONFIG: configPath }
  /** @param {string[]} argv */
  const run = async argv => {
    let out = ''
    let err = ''
    const code = await dispatch(['session', ...argv], { env, stdout: { write: chunk => { out += chunk; return true } }, stderr: { write: chunk => { err += chunk; return true } } })
    return { code, out, err }
  }
  const ignored = await run(['ignore', 'native-1', '--json'])
  assert.equal(ignored.code, 0, ignored.err)
  assert.deepEqual(JSON.parse(ignored.out), { status: 'ok', session_id: 'native-1', ignored: true, guarantee: 'persisted_set_membership', earlier_rows: 'retained', recorder: 'nanoclaw' })
  const store = new SessionIgnoreSet(readObservabilityEnv(env).stateDir)
  store.refresh()
  assert.equal(store.has('native-1'), true)
  assert.equal((await run(['status', 'native-1'])).code, 0)
  assert.equal((await run(['unignore', 'native-1'])).code, 0)
  const status = await run(['status', 'native-1'])
  assert.equal(status.code, 1)
  assert.match(status.out, /eligible for NanoClaw recording/)
  const missing = await run(['ignore'])
  assert.equal(missing.code, 2)
  assert.match(missing.err, /NanoClaw session controls require an explicit native session ID/)
})

test('NanoClaw manifest requires the node:sqlite floor it imports', async () => {
  const manifest = JSON.parse(await fs.readFile(new URL('../../hypaware-core/plugins-workspace/nanoclaw/hypaware.plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.node_engine, '>=22.13')
})

test('NanoClaw discovery validates catalog and contained Claude layout without reading transcripts', async t => {
  const { root, file, group } = await setup(t)
  await fs.writeFile(file, 'invalid transcript that discovery must not read')
  assert.deepEqual(await discoverNanoclawRoots([root, root]), [root])
  assert.deepEqual(await discoverNanoclawRoots([...Array(8).fill(path.join(root, 'missing')), root]), [])
  await fs.rename(group.projects, group.projects + '-aside')
  assert.deepEqual(await discoverNanoclawRoots([root]), [])
  await fs.symlink(group.projects + '-aside', group.projects, process.platform === 'win32' ? 'junction' : null)
  assert.deepEqual(await discoverNanoclawRoots([root]), [])
  await fs.unlink(group.projects)
  await fs.rename(group.projects + '-aside', group.projects)
  await fs.writeFile(path.join(root, 'data/v2.db'), 'not sqlite')
  assert.deepEqual(await discoverNanoclawRoots([root]), [])
})

test('nanoclaw discover escapes a root for the terminal and keeps it exact in JSON', { skip: process.platform === 'win32' && 'NTFS forbids control characters in file names, so the forged-root fixture cannot exist' }, async t => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-nanoclaw-')))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'root\nFORGED\u001b[2J')
  await fs.mkdir(path.join(root, 'groups', 'g'), { recursive: true })
  await fs.mkdir(path.join(root, 'data', 'v2-sessions', 'g', '.claude-shared', 'projects'), { recursive: true })
  const db = new DatabaseSync(path.join(root, 'data', 'v2.db'))
  db.exec("CREATE TABLE agent_groups (id TEXT, folder TEXT); INSERT INTO agent_groups VALUES ('g', 'g')")
  db.close()
  /** @param {string[]} argv */
  async function run(argv) {
    let out = ''
    const code = await runNanoclawDiscover(argv, /** @type {any} */ ({ cwd: home, config: { version: 2 }, stdout: { write: (/** @type {string} */ chunk) => { out += chunk } }, stderr: { write() {} } }))
    return { code, out }
  }
  const text = await run([root])
  assert.equal(text.code, 0)
  assert.ok(!text.out.includes('\u001b'))
  assert.ok(!text.out.includes('\nFORGED'))
  const json = await run([root, '--json'])
  assert.deepEqual(JSON.parse(json.out).roots, [root])
})

test('nanoclaw discover runs before NanoClaw setup and never enables capture', async t => {
  const { root, group } = await setup(t)
  const home = path.join(root, 'isolated-home')
  await fs.mkdir(home)
  const env = { ...isolatedClientEnv(process.env, home), HYP_HOME: home, HYP_CONFIG: path.join(home, 'config.json') }
  let out = ''
  let err = ''
  const code = await dispatch(['nanoclaw', 'discover', '--json'], {
    env, cwd: group.cwd,
    stdout: { write: chunk => { out += chunk; return true } }, stderr: { write: chunk => { err += chunk; return true } },
  })
  assert.equal(code, 0, err)
  assert.deepEqual(JSON.parse(out), { client: 'nanoclaw', roots: [root], changed: false })
  await assert.rejects(fs.stat(env.HYP_CONFIG), { code: 'ENOENT' })
})


/**
 * A fork subagent's transcript as Claude Code writes it: a `fork-context-ref`
 * line, then a copy of the parent's spawning `Agent` call (no parent line, the
 * parent's API message id, request id and usage) and a `[tool_result, text]`
 * line, under the fork's own uuids. The shape is taken from the 14 marked
 * fork transcripts (of 16 forks) on a HypForge Claude Code host; no NanoClaw
 * host has been seen running a fork (#3209).
 * @param {string} agentId
 * @param {{ marker?: boolean, firstTool?: string, firstParent?: string | null, endAfterCopy?: boolean }} [opts]
 */
function forkTranscript(agentId, opts = {}) {
  const line = (/** @type {Record<string, unknown>} */ row) => JSON.stringify({ sessionId: 'nc-fork', agentId, isSidechain: true, ...row }) + '\n'
  const copy = line({ type: 'assistant', uuid: `${agentId}-call`, parentUuid: opts.firstParent ?? null, requestId: 'req-spawn', timestamp: '2026-10-21T10:00:00Z',
    message: { id: 'msg-spawn', role: 'assistant', stop_reason: 'tool_use', usage: { input_tokens: 2, output_tokens: 8, cache_read_input_tokens: 1000 },
      content: [{ type: 'tool_use', id: 'toolu_spawn', name: opts.firstTool ?? 'Agent', input: { prompt: 'do it' } }] } })
  const rest = line({ type: 'user', uuid: `${agentId}-result`, parentUuid: `${agentId}-call`, timestamp: '2026-10-21T10:00:01Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_spawn', content: 'fork started' }, { type: 'text', text: 'You are a worker fork.' }] } })
    + line({ type: 'assistant', uuid: `${agentId}-work`, parentUuid: `${agentId}-result`, timestamp: '2026-10-21T10:00:02Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'working on it' }] } })
  return (opts.marker === false ? '' : JSON.stringify({ type: 'fork-context-ref', agentId }) + '\n') + copy + (opts.endAfterCopy ? '' : rest)
}

/** The parent session's own spawning call (with that response's usage) and its result. @param {string} file */
async function writeForkParent(file) {
  const parent = (/** @type {Record<string, unknown>} */ row) => JSON.stringify({ sessionId: 'nc-fork', ...row }) + '\n'
  await fs.writeFile(file, parent({ type: 'assistant', uuid: 'p-call', parentUuid: 'p-prompt', requestId: 'req-spawn', timestamp: '2026-10-21T10:00:00Z',
    message: { id: 'msg-spawn', role: 'assistant', stop_reason: 'tool_use', usage: { input_tokens: 2, output_tokens: 4099, cache_read_input_tokens: 1000 },
      content: [{ type: 'tool_use', id: 'toolu_spawn', name: 'Agent', input: { prompt: 'do it' } }] } })
    + parent({ type: 'user', uuid: 'p-result', parentUuid: 'p-call', timestamp: '2026-10-21T10:00:05Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_spawn', content: 'the fork finished' }] } }))
}

/** @param {string} file @param {string} agentId @param {string} body */
async function writeSubagentFile(file, agentId, body) {
  const sub = path.join(path.dirname(file), 'session', 'subagents', `agent-${agentId}.jsonl`)
  await fs.mkdir(path.dirname(sub), { recursive: true })
  await fs.writeFile(sub, body)
}

/**
 * The spawning response's cache-read tokens as the token columns would hold
 * them. The write path fills the columns with withUsageColumns; its single
 * carrier pass (retainClaudeUsageCarriers) skips NanoClaw rows, since
 * claudeUsage takes client_name claude and claude-desktop only.
 * @param {any[]} result
 */
const cacheReadOfSpawn = result => withUsageColumns(result.map(r => ({ ...r }))).filter(r => r.request_id === 'req-spawn').reduce((sum, r) => sum + Number(r.cache_read_tokens ?? 0), 0)

test('NanoClaw drops a fork subagent\'s copy of its spawning call, keeping the fork\'s own text at its part id and the response\'s tokens once (#3209)', async t => {
  const { file, provider } = await setup(t)
  await writeForkParent(file)
  await writeSubagentFile(file, 'fork1', forkTranscript('fork1'))
  const result = rows(await collect(provider))
  assert.deepEqual(result.filter(r => r.tool_call_id === 'toolu_spawn').map(r => r.part_id).sort(), ['p-call#0', 'p-result#0'])
  assert.deepEqual(result.filter(r => r.message_id === 'fork1-result').map(r => r.part_id), ['fork1-result#1'])
  assert.ok(result.some(r => r.part_id === 'fork1-work#0'))
  // NanoClaw rows are not narrowed to one usage carrier at write (dataset.js claudeUsage is claude and claude-desktop only), so the copy's tokens would count twice.
  assert.equal(cacheReadOfSpawn(result), 1000)
})

test('NanoClaw drops the copy when the scan lands before the copy\'s result line is written (#3209)', async t => {
  const { file, provider } = await setup(t)
  await writeForkParent(file)
  await writeSubagentFile(file, 'fork2', forkTranscript('fork2', { endAfterCopy: true }))
  const result = rows(await collect(provider))
  assert.deepEqual(result.filter(r => r.tool_call_id === 'toolu_spawn').map(r => r.part_id).sort(), ['p-call#0', 'p-result#0'])
  assert.equal(cacheReadOfSpawn(result), 1000)
})

test('NanoClaw keeps every line of an unmarked subagent, and of a marked file whose first entry is not a parentless Agent call (#3209)', async t => {
  const { file, provider } = await setup(t)
  await fs.writeFile(file, '')
  await writeSubagentFile(file, 'plain', forkTranscript('plain', { marker: false }))
  await writeSubagentFile(file, 'odd', forkTranscript('odd', { firstTool: 'Bash' }))
  // A fork whose copy is missing and whose own first action is an Agent call: that call follows another line.
  await writeSubagentFile(file, 'own', forkTranscript('own', { firstParent: 'own-prompt' }))
  const result = rows(await collect(provider))
  for (const agent of ['plain', 'odd', 'own']) {
    assert.deepEqual(result.filter(r => r.agent_id === agent).map(r => r.part_id), [`${agent}-call#0`, `${agent}-result#0`, `${agent}-result#1`, `${agent}-work#0`], agent)
  }
})
