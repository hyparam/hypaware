// @ts-check

// A deleted folder keeps the class of its `.hypignore` (LLP 0655), over real
// folders and the real list file.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readRowsFromTable } from '../../src/core/cache/iceberg/store.js'
import { appendRowsToSourceTable } from '../../src/core/cache/partition.js'
import { createQueryStorageService, resolveIcebergDir } from '../../src/core/cache/storage.js'
import { registerCoreCommands } from '../../src/core/cli/core_commands.js'
import { defaultConfigPath } from '../../src/core/config/schema.js'
import { runDaemon } from '../../src/core/daemon/runtime.js'
import { createCommandRegistry } from '../../src/core/registry/commands.js'
import { rememberRecordedMarkers, switchFolderAskMode } from '../../src/core/usage-policy/classification.js'
import { rememberMetMarkers } from '../../src/core/usage-policy/local_only.js'
import {
  createUsagePolicyResolver,
  localOnlyListPath,
  readLocalOnlyEntries,
  updateLocalOnlyEntries,
  writeLocalOnlyEntries,
} from '../../src/core/usage-policy/index.js'

/**
 * @import { ColumnSpec, CommandRegistration } from '../../hypaware-plugin-kernel-types.js'
 * @import { LocalOnlyEntry } from '../../src/core/usage-policy/types.js'
 */

function machine() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-deleted-folder-')))
  test.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hypHome = path.join(root, 'home')
  const stateDir = path.join(hypHome, 'hypaware')
  const listPath = localOnlyListPath(stateDir)
  /** @param {string} name @param {string} [marker] */
  const folder = (name, marker) => {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    if (marker) fs.writeFileSync(path.join(dir, '.hypignore'), `${marker}\n`)
    return dir
  }
  // A new resolver each time: what it answers comes from the disk and from
  // what this process met, never from a memo.
  const resolver = () => createUsagePolicyResolver({ localOnlyListPath: listPath })
  /** @param {string} dir */
  const classOf = (dir) => resolver().resolve(dir).class
  /** What the daemon does each minute. */
  const tick = () => rememberMetMarkers({ stateDir })
  /** What the daemon does at its start. @param {string[]} folders */
  const start = (...folders) => rememberRecordedMarkers({ stateDir, recordedFolders: async () => folders, stopped: () => false })
  /** @returns {LocalOnlyEntry[]} */
  const stored = () => JSON.parse(fs.readFileSync(listPath, 'utf8')).entries
  /** @param {string} name @param {string[]} argv */
  const run = async (name, ...argv) => {
    const registry = createCommandRegistry()
    registerCoreCommands(registry)
    const command = /** @type {CommandRegistration} */ (registry.get(name))
    let stdout = ''
    const code = await command.run(argv, /** @type {any} */ ({
      stdout: { write: (/** @type {unknown} */ c) => { stdout += String(c); return true } },
      stderr: { write: (/** @type {unknown} */ c) => { stdout += String(c); return true } },
      cwd: root,
      env: { HYP_HOME: hypHome },
      config: { version: 2 },
      query: { getDataset: () => undefined, listDatasets: () => [] },
      storage: { cacheRoot: path.join(stateDir, 'cache'), pendingInfo: async () => ({ pending: false }) },
    }))
    return { code, stdout }
  }
  return { root, hypHome, stateDir, listPath, folder, resolver, classOf, tick, start, stored, run }
}

/** @param {string} dir */
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true })

for (const cls of /** @type {const} */ (['local-only', 'ignore'])) {
  test(`a deleted ${cls} folder keeps its class, and so does everything under it`, async () => {
    const m = machine()
    const dir = m.folder('work', cls)
    const open = m.folder('open')
    assert.equal(m.classOf(path.join(dir, 'sub')), cls)
    assert.equal(m.classOf(open), 'full')
    await m.tick()
    assert.deepEqual(m.stored(), [{ dir, class: cls, from: 'hypignore' }])
    remove(dir)
    remove(open)
    for (const cwd of [dir, path.join(dir, 'sub')]) {
      assert.deepEqual(m.resolver().resolve(cwd), { class: cls, governedBy: m.listPath, declared: cls })
    }
    assert.equal(m.classOf(open), 'full')
  })
}

test('a folder deleted before the daemon wrote its marker keeps its class too', () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  remove(dir)
  assert.equal(m.classOf(dir), 'local-only')
})

test('while the folder is there only its own marker counts, and no reader lists the entry', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  await m.tick()
  assert.deepEqual(await readLocalOnlyEntries({ stateDir: m.stateDir }), [])
  assert.match((await m.run('privacy unset', dir)).stdout, /^not governed/)

  fs.writeFileSync(path.join(dir, '.hypignore'), 'ignore\n')
  assert.equal(m.classOf(dir), 'ignore')
  await m.tick()
  assert.deepEqual(m.stored(), [{ dir, class: 'ignore', from: 'hypignore' }])

  remove(dir)
  assert.equal((await readLocalOnlyEntries({ stateDir: m.stateDir })).length, 1)
  m.folder('work')
  assert.equal(m.classOf(dir), 'full', 'made again without a marker, it answers for itself')
})

test('the remembered class stands where the marker stood: a sync entry further down does not open it, a stricter one counts', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  const open = path.join(dir, 'open')
  const closed = path.join(dir, 'closed')
  await writeLocalOnlyEntries({ stateDir: m.stateDir, entries: [
    { dir, class: 'full' }, { dir: open, class: 'full' }, { dir: closed, class: 'ignore' },
  ] })
  const before = [dir, open, closed].map(m.classOf)
  assert.deepEqual(before, ['local-only', 'local-only', 'ignore'])
  await m.tick()
  assert.equal(m.stored().length, 4, 'a person\'s entry and the remembered one stand side by side')
  remove(dir)
  assert.deepEqual([dir, open, closed].map(m.classOf), before)
})

test('hyp privacy set opens a deleted folder, and the daemon does not undo it', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  await m.tick()
  remove(dir)
  assert.equal((await m.run('privacy set', dir, 'sync')).code, 0)
  await m.tick()
  assert.equal(m.classOf(dir), 'full')
  assert.deepEqual(m.stored(), [{ dir, class: 'full' }])
})

test('hyp privacy set on a folder that is there leaves the remembered marker, as it leaves the marker', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  await m.tick()
  assert.equal((await m.run('privacy set', dir, 'sync')).code, 0)
  // No look at the folder in between: that would meet the marker again.
  remove(dir)
  assert.equal(m.classOf(dir), 'local-only')
})

test('hyp privacy unset opens a deleted folder, unignore forgets the marker with the file', async () => {
  const m = machine()
  const gone = m.folder('gone', 'local-only')
  const kept = m.folder('kept', 'local-only')
  m.classOf(gone)
  m.classOf(kept)
  await m.tick()
  remove(gone)
  assert.match((await m.run('privacy unset', gone)).stdout, /^removed 1 entry/)
  assert.equal(m.classOf(gone), 'full')

  assert.equal((await m.run('privacy unignore', kept)).code, 0)
  remove(kept)
  assert.equal(m.classOf(kept), 'full')
  assert.deepEqual(m.stored(), [])
})

test('a delete that takes the marker first does not lose the class, also over a write of the daemon', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  await m.tick()
  fs.rmSync(path.join(dir, '.hypignore'))
  // Another marker is new, so the daemon does write in between.
  m.classOf(m.folder('other', 'ignore'))
  await m.tick()
  remove(dir)
  assert.equal(m.classOf(dir), 'local-only')
})

test('a marker that vanishes between the look and the read is not remembered as ignore', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  const racing = createUsagePolicyResolver({
    localOnlyListPath: m.listPath,
    readFileSync: (file) => {
      if (file.endsWith('.hypignore')) throw new Error('ENOENT')
      return fs.readFileSync(file, 'utf8')
    },
  })
  assert.equal(racing.resolve(dir).class, 'ignore')
  remove(dir)
  assert.equal(m.classOf(dir), 'local-only')
})

test('the pass at the start meets the markers nobody met, and forgets one taken out by hand', async () => {
  const m = machine()
  const untouched = m.folder('untouched', 'local-only')
  const unmarked = m.folder('unmarked', 'local-only')
  const gone = m.folder('gone', 'ignore')
  await m.start(path.join(untouched, 'sub'), unmarked, gone)
  fs.rmSync(path.join(unmarked, '.hypignore'))
  remove(gone)
  await m.start(untouched, unmarked, gone)
  assert.deepEqual(m.stored(), [
    { dir: gone, class: 'ignore', from: 'hypignore' },
    { dir: untouched, class: 'local-only', from: 'hypignore' },
  ])
})

test('turning the ask on does not mark a deleted folder sync', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.classOf(dir)
  await m.tick()
  remove(dir)
  const { marked } = await switchFolderAskMode({ stateDir: m.stateDir, mode: 'ask', recordedFolders: async () => [dir] })
  assert.equal(marked, 0)
  assert.equal(m.classOf(dir), 'local-only')
})

test('writers at the same time do not lose each other\'s entry', async () => {
  const m = machine()
  const dirs = Array.from({ length: 8 }, (_, i) => path.join(m.root, `p${i}`))
  await Promise.all(dirs.map((dir) => updateLocalOnlyEntries({
    stateDir: m.stateDir,
    change: (entries) => [...entries, { dir, class: 'local-only' }],
  })))
  assert.deepEqual(m.stored().map((entry) => entry.dir), dirs)
})

/** @type {ColumnSpec[]} */
const COLS = [
  { name: 'id', type: 'INT64', nullable: false },
  { name: 'session_id', type: 'STRING', nullable: false },
  { name: 'cwd', type: 'STRING', nullable: true },
]

test('the export keeps back the rows of a deleted folder that was marked', async () => {
  const m = machine()
  const secret = m.folder('secret', 'local-only')
  const open = m.folder('open')
  const store = () => createQueryStorageService({ cacheRoot: path.join(m.stateDir, 'cache'), usagePolicyResolver: m.resolver() })
  const table = store().cacheTablePath('demo', ['all'])
  const recording = store()
  await recording.appendRows(table, COLS, [
    { id: 1, session_id: 's', cwd: path.join(secret, 'sub') },
    { id: 2, session_id: 's', cwd: open },
  ])
  await recording.flushTable(table, { reason: 'manual' })
  await m.start(path.join(secret, 'sub'), open)
  remove(secret)
  remove(open)
  /** @type {number[]} */
  const sent = []
  for (const part of await store().discoverCachePartitions()) {
    for await (const entry of store().readRowsSince(part.path, {})) if (!entry.dropped) sent.push(Number(entry.row.id))
  }
  assert.deepEqual(sent, [2])
})

test('the daemon remembers the marker of a recorded folder at its start', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  await appendRowsToSourceTable(path.join(m.stateDir, 'cache'), 'ai_gateway_messages', ['source=claude'], [
    { name: 'session_id', type: 'STRING', nullable: false },
    { name: 'cwd', type: 'STRING', nullable: true },
    { name: 'part_id', type: 'STRING', nullable: false },
  ], [{ session_id: 's', cwd: path.join(dir, 'sub'), part_id: 'p' }])
  const configPath = defaultConfigPath(m.hypHome)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/ai-gateway', config: { listen: '127.0.0.1:0', upstreams: [] } }] }))
  const handle = await runDaemon({
    hypHome: m.hypHome, configPath, env: { ...process.env, HOME: m.root, HYP_HOME: m.hypHome }, installSignalHandlers: false,
  })
  try {
    for (let i = 0; i < 100 && !fs.existsSync(m.listPath); i++) await new Promise((resolve) => setTimeout(resolve, 100))
  } finally {
    await handle.stop()
    await handle.done
  }
  assert.deepEqual(m.stored(), [{ dir, class: 'local-only', from: 'hypignore' }])
})

/** @param {ReturnType<typeof machine>} m */
function chats(m) {
  const cacheRoot = path.join(m.stateDir, 'cache')
  return {
    /** @param {Record<string, string>} folders the folder of each chat, by its id */
    record: (folders) => appendRowsToSourceTable(cacheRoot, 'ai_gateway_messages', ['source=claude'], [
      { name: 'session_id', type: 'STRING', nullable: false },
      { name: 'cwd', type: 'STRING', nullable: true },
      { name: 'part_id', type: 'STRING', nullable: false },
    ], Object.entries(folders).map(([id, cwd]) => ({ session_id: id, cwd, part_id: id }))),
    left: async () => (await readRowsFromTable(resolveIcebergDir(path.join(cacheRoot, 'datasets', 'ai_gateway_messages', 'source=claude')))).map((row) => row.session_id).sort(),
  }
}

// @ref LLP 0655#purge [tests]: a purge deletes what it deleted before the class was remembered
test('hyp purge --ignored leaves the chats of a deleted folder that was marked ignore', async () => {
  const m = machine()
  const gone = m.folder('gone', 'ignore')
  const tree = m.folder('tree', 'ignore')
  const inTree = m.folder('tree/private', 'local-only')
  const { record, left } = chats(m)
  await record({ gone, tree, inTree })
  await m.start(gone, tree, inTree)
  remove(gone)
  remove(inTree)
  assert.equal(m.classOf(gone), 'ignore')
  assert.equal(m.classOf(inTree), 'local-only')
  assert.equal((await m.run('purge', '--ignored', '--yes')).code, 0)
  assert.deepEqual(await left(), ['gone'])
  assert.equal((await m.run('purge', gone, '--yes')).code, 0)
  assert.deepEqual(await left(), [])
})

test('hyp purge --ignored still takes the chats of a deleted folder that a person set to ignore', async () => {
  const m = machine()
  const marked = m.folder('marked', 'local-only')
  const other = m.folder('other')
  const { record, left } = chats(m)
  await record({ marked, other })
  await m.start(marked, other)
  remove(marked)
  await m.run('privacy set', marked, 'ignore')
  assert.equal((await m.run('purge', '--ignored', '--yes')).code, 0)
  assert.deepEqual(await left(), ['other'])
})
