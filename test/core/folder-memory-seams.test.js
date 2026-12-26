// @ts-check

// Where the memory of marked folders (LLP 0655) reaches a person: the shared
// export read, the purge, the privacy verbs and `hyp status`, each with real
// folders and the resolver they really build.
//
// @ref LLP 0655#rule [tests]: every seam asks the one resolver, so a deleted folder keeps its class at each of them

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { appendRowsToSourceTable } from '../../src/core/cache/partition.js'
import { createQueryStorageService } from '../../src/core/cache/storage.js'
import { purgeCache } from '../../src/core/cache/purge.js'
import { registerCoreCommands } from '../../src/core/cli/core_commands.js'
import { defaultConfigPath } from '../../src/core/config/schema.js'
import { runDaemon } from '../../src/core/daemon/runtime.js'
import { collectHypAwareStatus } from '../../src/core/daemon/status.js'
import { createCommandRegistry } from '../../src/core/registry/commands.js'
import { createFolderMemory, createUsagePolicyResolver, folderMemoryPath, localOnlyListPath } from '../../src/core/usage-policy/index.js'

/**
 * @import { ColumnSpec, CommandRegistration } from '../../hypaware-plugin-kernel-types.js'
 */

/** @type {ColumnSpec[]} */
const COLS = [
  { name: 'id', type: 'INT64', nullable: false },
  { name: 'session_id', type: 'STRING', nullable: false },
  { name: 'cwd', type: 'STRING', nullable: true },
]

function machine() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-folder-seams-')))
  test.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hypHome = path.join(root, 'home')
  const stateDir = path.join(hypHome, 'hypaware')
  fs.mkdirSync(stateDir, { recursive: true })
  /** @param {string} name @param {string} [marker] */
  const folder = (name, marker) => {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    if (marker) fs.writeFileSync(path.join(dir, '.hypignore'), `${marker}\n`)
    return dir
  }
  const resolver = () => createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(stateDir) })
  /** @param {string} name @param {string[]} argv */
  const run = async (name, ...argv) => {
    const registry = createCommandRegistry()
    registerCoreCommands(registry)
    const command = /** @type {CommandRegistration} */ (registry.get(name))
    let stdout = ''
    let stderr = ''
    const code = await command.run(argv, /** @type {any} */ ({
      stdout: { write: (/** @type {unknown} */ c) => { stdout += String(c); return true } },
      stderr: { write: (/** @type {unknown} */ c) => { stderr += String(c); return true } },
      cwd: root,
      env: { HYP_HOME: hypHome },
      config: { version: 2 },
      query: { getDataset: () => undefined, listDatasets: () => [] },
      storage: { cacheRoot: path.join(stateDir, 'cache'), pendingInfo: async () => ({ pending: false }) },
    }))
    return { code, stdout, stderr }
  }
  return { root, hypHome, stateDir, folder, resolver, run }
}

/** @param {string} dir */
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true })

/**
 * Cut the line of a `local-only` folder short, as a crash would. Goes by the
 * line as it is written: JSON doubles the backslashes of a Windows path.
 *
 * @param {string} file
 * @param {string} dir
 */
function damageLineOf(file, dir) {
  const text = fs.readFileSync(file, 'utf8')
  const line = JSON.stringify({ dir, class: 'local-only' })
  assert.ok(text.includes(line), text)
  fs.writeFileSync(file, text.replace(line, () => line.slice(0, line.lastIndexOf('ass"'))))
}

test('the export holds back the rows of a marked folder that is gone', async () => {
  const m = machine()
  const secret = m.folder('secret', 'local-only')
  const open = m.folder('open')
  const cacheRoot = path.join(m.stateDir, 'cache')
  const store = () => createQueryStorageService({ cacheRoot, usagePolicyResolver: m.resolver() })
  const table = store().cacheTablePath('demo', ['all'])
  const recording = store()
  await recording.appendRows(table, COLS, [
    { id: 1, session_id: 's', cwd: secret },
    { id: 2, session_id: 's', cwd: path.join(secret, 'sub') },
    { id: 3, session_id: 's', cwd: open },
  ])
  await recording.flushTable(table, { reason: 'manual' })
  const read = async () => {
    /** @type {number[]} */
    const ids = []
    const svc = store()
    for (const part of await svc.discoverCachePartitions()) {
      for await (const entry of svc.readRowsSince(part.path, {})) if (!entry.dropped) ids.push(Number(entry.row.id))
    }
    return ids
  }
  assert.deepEqual(await read(), [3])
  remove(secret)
  remove(open)
  assert.deepEqual(await read(), [3], 'the ordinary deleted folder is still exported')
})

// @ref LLP 0655#purge [tests]: a remembered class is no reason to delete, whatever happened to the folder before it went
for (const [name, before] of /** @type {const} */ ([
  ['was only deleted', 'nothing'],
  ['was open before it was marked', 'open'],
  ['was made again without its marker for a time', 'remove'],
  ['had a branch without the marker checked out', 'unmark'],
])) {
  test(`hyp purge --ignored leaves the rows of a deleted folder that ${name}, and names the command that deletes them`, async () => {
    const m = machine()
    const dir = m.folder('work', before === 'open' ? undefined : 'ignore')
    const cacheRoot = path.join(m.stateDir, 'cache')
    const svc = createQueryStorageService({ cacheRoot })
    const table = svc.cacheTablePath('ai_gateway_messages', ['source=claude'])
    m.resolver().resolve(dir)
    if (before === 'open') m.resolver().resolve(m.folder('work', 'ignore'))
    if (before === 'remove') {
      remove(dir)
      m.folder('work')
    }
    if (before === 'unmark') fs.rmSync(path.join(dir, '.hypignore'))
    await svc.appendRows(table, COLS, [{ id: 1, session_id: 's', cwd: path.join(dir, 'sub') }])
    await svc.flushTable(table, { reason: 'manual' })
    remove(dir)
    assert.equal(m.resolver().resolve(dir).class, 'ignore', 'held back all the same')

    const kept = await m.run('purge', '--ignored', '--yes')
    assert.equal(kept.code, 0)
    assert.match(kept.stdout, /^purged 0 rows/)
    assert.ok(kept.stderr.includes(`note: the rows of 1 deleted folder were left in place. Only its .hypignore marked it ignore, and that file is gone too:\n  ${dir}\ntip: to delete these rows, run 'hyp purge <path>'. It deletes everything recorded in that folder and in every folder inside it\n`), kept.stderr)
    const deleted = await m.run('purge', dir, '--yes')
    assert.match(deleted.stdout, /^purged 1 row /)
    assert.equal(m.resolver().resolve(dir).class, 'ignore')
  })
}

test('hyp purge --ignored deletes by a marker that is there and by an entry of a person, also where a class is remembered, and never by a guess', async () => {
  const m = machine()
  const parent = m.folder('parent')
  const [live, listed, left, other] = ['parent/live', 'listed', 'left', 'other'].map((name) => m.folder(name, 'ignore'))
  const cacheRoot = path.join(m.stateDir, 'cache')
  const svc = createQueryStorageService({ cacheRoot })
  const table = svc.cacheTablePath('ai_gateway_messages', ['source=claude'])
  const guess = path.join(m.root, 'guess')
  await svc.appendRows(table, COLS, [live, listed, left, other, guess].map((cwd, id) => ({ id, session_id: 's', cwd })))
  await svc.flushTable(table, { reason: 'manual' })
  for (const dir of [live, listed, left, other]) {
    m.resolver().resolve(dir)
    remove(dir)
  }
  m.folder('parent', 'ignore')
  assert.equal((await m.run('privacy set', listed, 'ignore')).code, 0)
  fs.appendFileSync(folderMemoryPath(m.stateDir), 'damaged\n')
  const summary = await purgeCache({ cacheRoot, target: { kind: 'ignored', resolver: m.resolver() } })
  assert.deepEqual(summary.purgedCwds.sort(), [listed, live])
  assert.deepEqual(summary.leftFolders?.sort(), [left, other])
  assert.ok(fs.existsSync(parent))
  const { stderr } = await m.run('purge', '--ignored', '--yes')
  assert.ok(stderr.includes(`note: the rows of 2 deleted folders were left in place. Only their .hypignore files marked them ignore, and those files are gone too:\n  ${left}\n  ${other}\ntip: to delete these rows, run 'hyp purge <path>' for each. It deletes everything recorded in that folder and in every folder inside it\n`), stderr)
})

test('hyp ignore remembers the folder at once, whether it writes the marker or finds one', async () => {
  const m = machine()
  const written = m.folder('written')
  const found = m.folder('found', 'local-only')
  assert.equal((await m.run('ignore', written)).code, 0)
  assert.equal((await m.run('ignore', found)).code, 0)
  remove(written)
  remove(found)
  assert.equal(m.resolver().resolve(written).class, 'ignore')
  assert.equal(m.resolver().resolve(found).class, 'local-only')
})

test('hyp unignore forgets the folder at once', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.resolver().resolve(dir)
  assert.equal((await m.run('unignore', dir)).code, 0)
  remove(dir)
  assert.equal(m.resolver().resolve(dir).class, 'full')
})

// @ref LLP 0655#forget [tests]: unignore opens the folder that held the marker, and touches no other
test('hyp unignore on a folder that is gone takes its class back, and only for the folder that held the marker', async () => {
  const m = machine()
  const parent = m.folder('parent', 'local-only')
  const dir = m.folder('parent/work', 'ignore')
  m.resolver().resolve(dir)
  remove(dir)
  const below = await m.run('unignore', path.join(dir, 'sub'))
  assert.equal(below.code, 0)
  assert.equal(below.stdout, `${path.join(dir, 'sub')} is still ignore: ${dir} was marked, and is gone. To open that, run: hyp privacy unignore ${dir}\n`)
  assert.equal(m.resolver().resolve(dir).class, 'ignore')

  const res = await m.run('unignore', dir)
  assert.equal(res.code, 0)
  assert.ok(res.stdout.startsWith(`forgot the class of ${path.join(dir, '.hypignore')} (ignore). The file was already gone with the folder.\n`), res.stdout)
  const still = `${dir} is still local-only: ${path.join(parent, '.hypignore')} marks it. To open all of ${parent}, run: hyp privacy unignore ${parent}\n`
  assert.ok(res.stdout.endsWith(still), res.stdout)
  assert.deepEqual(await m.run('unignore', dir), { code: 0, stdout: still, stderr: '' }, 'and a second time')
  const never = path.join(parent, 'never')
  assert.ok((await m.run('unignore', never)).stdout.startsWith(`${never} is still local-only`))
  assert.ok(fs.existsSync(path.join(parent, '.hypignore')), 'the marker of the folder above stays')
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  assert.match((await m.run('unignore', path.join(m.root, 'never'))).stdout, /^not ignored/)

  const file = folderMemoryPath(m.stateDir)
  assert.ok(fs.readFileSync(file, 'utf8').includes(JSON.stringify({ dir: never, class: 'full' })), 'another process may still hold a class for it')
  fs.rmSync(file)
  fs.mkdirSync(file)
  const unknown = await m.run('unignore', dir)
  assert.equal(unknown.code, 1)
  assert.ok(unknown.stderr.startsWith(`error: HypAware cannot read all of ${file}`), unknown.stderr)
  assert.ok(fs.existsSync(path.join(parent, '.hypignore')), 'also while the memory cannot be read')
})

test('what a person sets for a folder that is gone stays when the folder is back, and replaces the remembered class', async () => {
  const m = machine()
  const dir = m.folder('work', 'ignore')
  m.resolver().resolve(dir)
  remove(dir)
  assert.match((await m.run('privacy set', dir, 'local-only')).stdout, /^marked .* as local-only \([^)]*\)\n$/)
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  m.folder('work')
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
})

test('hyp privacy set sync below the folder that held the marker says what stays and which folder to name', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.resolver().resolve(dir)
  remove(dir)
  const res = await m.run('privacy set', path.join(dir, 'sub'), 'sync')
  assert.equal(res.code, 0)
  assert.ok(res.stdout.endsWith(`, but it is still local-only: ${dir} was marked. To open that, run: hyp privacy set ${dir} sync\n`), res.stdout)
  assert.equal(m.resolver().resolve(path.join(dir, 'sub')).class, 'local-only')
  assert.doesNotMatch((await m.run('privacy set', dir, 'sync')).stdout, /still/)
  assert.equal(m.resolver().resolve(path.join(dir, 'sub')).class, 'full')
})

test('hyp privacy set opens a folder that is gone, and only for sync', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  m.resolver().resolve(dir)
  remove(dir)
  const kept = await m.run('privacy set', dir, 'local-only')
  assert.match(kept.stdout, /^marked /, 'a remembered class ends when the folder is back, so the entry is written')
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  const opened = await m.run('privacy set', dir, 'sync')
  assert.equal(opened.code, 0)
  assert.match(opened.stdout, /^marked /)
  assert.equal(m.resolver().resolve(dir).class, 'full')
})

// @ref LLP 0655#explicit [tests]: the entry holds by the path, whatever becomes of the file
test('hyp privacy set stores its entry beside a .hypignore, and says that both mark the folder', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  const file = path.join(dir, '.hypignore')
  const marked = (await m.run('privacy set', dir, 'local-only')).stdout
  assert.ok(marked.startsWith('marked ') && marked.endsWith(`, and ${file} marks it too\n`), marked)
  assert.equal((await m.run('privacy set', dir, 'local-only')).stdout, `already local-only (governed by machine-local policy store), and ${file} marks it too\n`)
  fs.rmSync(file)
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  m.folder('work', 'ignore')
  assert.ok((await m.run('privacy set', m.folder('work/sub'), 'local-only')).stdout.startsWith('already'), 'an entry above it holds')
  const other = m.folder('other', 'ignore')
  assert.ok((await m.run('privacy set', other, 'local-only')).stdout.endsWith(`, but it is still ignore: ${path.join(other, '.hypignore')} marks it\n`))
})

test('hyp unignore says when an entry of its own still marks the folder, with its class and the command', async () => {
  const m = machine()
  const line = (/** @type {string} */ dir) => `${dir} is still ignore: 'hyp privacy set' marked ${dir}. To take that back, run: hyp privacy unset ${dir}\n`
  const there = m.folder('there', 'ignore')
  await m.run('privacy set', there, 'ignore')
  assert.equal((await m.run('unignore', there)).stdout, `removed ${path.join(there, '.hypignore')}\n${line(there)}`)
  assert.equal((await m.run('privacy unset', there)).code, 0)
  assert.equal(m.resolver().resolve(there).class, 'full')

  const gone = m.folder('gone', 'ignore')
  await m.run('privacy set', gone, 'ignore')
  remove(gone)
  assert.ok((await m.run('unignore', gone)).stdout.endsWith(line(gone)))
})

test('where an entry above marks the folder too, the command hyp unignore names opens this folder and not its neighbour', async () => {
  const m = machine()
  const parent = m.folder('parent')
  const beside = m.folder('parent/beside')
  const own = m.folder('parent/own', 'ignore')
  const below = m.folder('parent/below', 'ignore')
  await m.run('privacy set', parent, 'local-only')
  await m.run('privacy set', own, 'ignore')
  for (const [dir, cls, marked] of [[own, 'ignore', own], [below, 'local-only', parent]]) {
    const text = (await m.run('unignore', dir)).stdout
    assert.ok(text.endsWith(`\n${dir} is still ${cls}: 'hyp privacy set' marked ${marked}. To open only ${dir}, run: hyp privacy set ${dir} sync\n`), text)
    assert.equal((await m.run('privacy set', dir, 'sync')).code, 0)
    assert.equal(m.resolver().resolve(path.join(dir, 'sub')).class, 'full')
    assert.equal(m.resolver().resolve(beside).class, 'local-only')
  }
})

// @ref LLP 0655#forget [tests]: an entry that stands already does not end the command while a stricter class is remembered
test('hyp privacy set takes a stricter remembered class back also when its entry was there before', async () => {
  const m = machine()
  const dir = m.folder('work', 'ignore')
  assert.equal((await m.run('privacy set', dir, 'local-only')).code, 0)
  remove(dir)
  assert.equal(m.resolver().resolve(dir).class, 'ignore')
  const below = path.join(dir, 'sub')
  assert.equal((await m.run('privacy set', below, 'local-only')).stdout, `already local-only (governed by machine-local policy store), but it is still ignore: ${dir} was marked. To change that, run: hyp privacy set ${dir} local-only\n`)
  assert.equal(m.resolver().resolve(below).class, 'ignore', 'a class of the folder above stays')
  assert.match((await m.run('privacy set', dir, 'local-only')).stdout, /^marked .* as local-only \([^)]*\)\n$/)
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  m.folder('work')
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  assert.match((await m.run('privacy set', dir, 'local-only')).stdout, /^already local-only \(governed by machine-local policy store\)\n$/)

  const strict = m.folder('strict', 'ignore')
  await m.run('privacy set', strict, 'ignore')
  remove(strict)
  assert.match((await m.run('privacy set', strict, 'local-only')).stdout, /^already ignore/)
  assert.equal(m.resolver().resolve(strict).class, 'ignore', 'a stricter entry of a person stays')
})

const asRoot = { skip: process.platform === 'win32' || process.getuid?.() === 0 }

test('a folder that is gone and cannot be opened: an error that says so, and no entry in the list', asRoot, async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  const file = folderMemoryPath(m.stateDir)
  m.resolver().resolve(dir)
  remove(dir)
  fs.chmodSync(file, 0o400)
  for (const [verb, ...rest] of [['privacy set', 'sync'], ['unignore']]) {
    const res = await m.run(verb, dir, ...rest)
    assert.equal(res.code, 1)
    assert.equal(res.stderr, `error: could not write ${file}, so ${dir} is still local-only. Make the file writable, then run this command again.\n`)
    assert.equal(res.stdout, '')
  }
  assert.match((await m.run('privacy list')).stdout, /no machine-local entries/)
  fs.chmodSync(file, 0o600)
  assert.equal((await m.run('privacy set', dir, 'sync')).code, 0)
  assert.equal(m.resolver().resolve(dir).class, 'full')
})

test('hyp privacy set that could not take the remembered class back does it when it is run again', asRoot, async () => {
  const m = machine()
  const dir = m.folder('work', 'ignore')
  const file = folderMemoryPath(m.stateDir)
  m.resolver().resolve(dir)
  remove(dir)
  fs.chmodSync(file, 0o400)
  const failed = await m.run('privacy set', dir, 'local-only')
  assert.deepEqual([failed.code, failed.stderr], [1, `error: could not write ${file}, so ${dir} is still ignore. Make the file writable, then run this command again.\n`])
  fs.chmodSync(file, 0o600)
  assert.equal((await m.run('privacy set', dir, 'local-only')).code, 0)
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  m.folder('work')
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
})

test('taking back a folder of which nothing is remembered says when the line could not be written', asRoot, async () => {
  const m = machine()
  const file = folderMemoryPath(m.stateDir)
  m.resolver().resolve(m.folder('marked', 'ignore'))
  const gone = path.join(m.root, 'gone')
  fs.chmodSync(file, 0o400)
  for (const [verb, ...rest] of [['unignore'], ['privacy set', 'sync']]) {
    const res = await m.run(verb, gone, ...rest)
    assert.deepEqual([res.code, res.stdout, res.stderr], [1, '', `error: could not write ${file}, so ${gone} may be held back again. Make the file writable, then run this command again.\n`])
  }
  fs.chmodSync(file, 0o600)
  assert.equal((await m.run('unignore', gone)).code, 0)
})

test('taking back a deleted folder says when only one of its spellings could be written', async (t) => {
  const m = machine()
  const file = folderMemoryPath(m.stateDir)
  const dir = m.folder('real/work', 'ignore')
  fs.symlinkSync(path.dirname(dir), path.join(m.root, 'link'))
  const linked = path.join(m.root, 'link', 'work')
  m.resolver().resolve(dir)
  remove(dir)
  const { writeSync } = fs
  let writes = 0
  t.mock.method(fs, 'writeSync', (/** @type {any[]} */ ...args) => {
    if (++writes === 2) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    return /** @type {any} */ (writeSync)(...args)
  })
  const res = await m.run('unignore', linked)
  assert.deepEqual([res.code, res.stdout, res.stderr], [1, '', `error: could not write ${file}, so ${linked} may be held back again. Make the file writable, then run this command again.\n`])
  assert.equal((await m.run('unignore', linked)).code, 0)
})

test('a folder that is there is opened, with a warning when its class could not be taken back', asRoot, async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  const file = folderMemoryPath(m.stateDir)
  m.resolver().resolve(dir)
  fs.chmodSync(file, 0o400)
  const warning = `warning: could not write ${file}. The folder is open now, but if you delete it, it counts as local-only again. Make the file writable, then run: hyp privacy set ${dir} sync\n`
  const res = await m.run('unignore', dir)
  assert.deepEqual([res.code, res.stdout, res.stderr], [0, `removed ${path.join(dir, '.hypignore')}\n`, warning])
  const set = await m.run('privacy set', dir, 'sync')
  assert.deepEqual([set.code, set.stderr], [0, warning])
  assert.match(set.stdout, /^marked .* as sync/)
})

test('hyp privacy set sync opens a deleted folder after a damaged line, and both verbs say so when the file cannot be read', async () => {
  const m = machine()
  const gone = path.join(m.root, 'gone')
  const file = folderMemoryPath(m.stateDir)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, 'damaged\n')
  assert.equal(m.resolver().resolve(gone).class, 'local-only')
  const refused = await m.run('unignore', gone)
  assert.deepEqual([refused.code, refused.stderr], [1, `error: ${gone} is still held back: HypAware cannot read all of ${file}, and a line it cannot read may be about this folder. To open it anyway, run: hyp privacy set ${gone} sync. That opens it and everything inside it, except folders still known as marked.\n`])
  assert.match((await m.run('privacy set', gone, 'sync')).stdout, /^marked .* as sync \([^)]*\), with everything inside it except folders still known as marked\n$/)
  assert.equal(m.resolver().resolve(path.join(gone, 'sub')).class, 'full')
  assert.match((await m.run('unignore', gone)).stdout, /^not ignored/)
  assert.equal(m.resolver().resolve(path.join(gone, 'sub')).class, 'full', 'and it does not take the word back')
  assert.doesNotMatch((await m.run('privacy set', m.folder('there'), 'sync')).stdout, /inside/, 'a word on a folder that is there is for that folder')
  fs.rmSync(file)
  fs.mkdirSync(file)
  const other = path.join(m.root, 'other')
  for (const res of [await m.run('privacy set', other, 'sync'), await m.run('unignore', other)]) {
    assert.equal(res.code, 1)
    assert.ok(res.stderr.startsWith(`error: HypAware cannot read all of ${file}, so every folder that no longer exists is held back`), res.stderr)
    assert.equal(res.stdout, '')
  }
})

// @ref LLP 0655#unreadable [tests]: rows that are dropped are passed over for good, so a read that fails holds the export instead
test('the export stops at a deleted folder while the memory cannot be read, and goes on after a damaged line', async () => {
  const m = machine()
  const gone = path.join(m.root, 'gone')
  const cacheRoot = path.join(m.stateDir, 'cache')
  const svc = createQueryStorageService({ cacheRoot, usagePolicyResolver: createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(m.stateDir), ttlMs: 0 }) })
  const table = svc.cacheTablePath('demo', ['all'])
  await svc.appendRows(table, COLS, [{ id: 1, session_id: 's', cwd: m.root }, { id: 2, session_id: 's', cwd: gone }])
  await svc.flushTable(table, { reason: 'manual' })
  const read = async () => {
    /** @type {string[]} */
    const out = []
    for (const part of await svc.discoverCachePartitions()) {
      for await (const entry of svc.readRowsSince(part.path, {})) out.push(entry.dropped ? 'dropped' : String(entry.row.id))
    }
    return out
  }
  fs.mkdirSync(folderMemoryPath(m.stateDir), { recursive: true })
  await assert.rejects(read(), /cannot be read/)
  fs.rmdirSync(folderMemoryPath(m.stateDir))
  assert.deepEqual(await read(), ['1', '2'])
  fs.writeFileSync(folderMemoryPath(m.stateDir), 'damaged\n')
  assert.deepEqual(await read(), ['1', 'dropped'])
})

// @ref LLP 0655#unreadable [tests]: a word opens what a damaged line may have named only where the person was told of the damage
for (const above of /** @type {const} */ (['marker', 'entry'])) {
  test(`hyp unignore on a deleted folder that only a ${above} further up closes does not open what a damaged line was about`, async () => {
    const m = machine()
    const outer = m.folder('outer', above === 'marker' ? 'local-only' : undefined)
    if (above === 'entry') await m.run('privacy set', outer, 'local-only')
    const parent = m.folder('outer/parent')
    const child = m.folder('outer/parent/child', 'local-only')
    const file = folderMemoryPath(m.stateDir)
    m.resolver().resolve(child)
    damageLineOf(file, child)
    remove(parent)
    const res = await m.run('unignore', parent)
    assert.equal(res.code, 0)
    assert.ok(res.stdout.includes(`${parent} is still local-only`), res.stdout)
    assert.equal((above === 'marker' ? await m.run('unignore', outer) : await m.run('privacy unset', outer)).code, 0)
    for (const cwd of [child, path.join(child, 'sub'), parent]) assert.equal(m.resolver().resolve(cwd).class, 'local-only', cwd)
    assert.equal(m.resolver().resolve(outer).class, 'full')
  })
}

// @ref LLP 0655#unreadable [tests]: only sync by name answers for a damaged line
test('taking back what is remembered of a deleted folder does not open what a damaged line was about inside it', async () => {
  for (const verb of /** @type {const} */ ([['unignore'], ['privacy set', 'local-only']])) {
    const m = machine()
    const parent = m.folder('parent', 'ignore')
    const child = m.folder('parent/child')
    await m.run('privacy set', child, 'sync')
    m.folder('parent/child', 'local-only')
    const file = folderMemoryPath(m.stateDir)
    for (const dir of [parent, child]) m.resolver().resolve(dir)
    damageLineOf(file, child)
    remove(parent)
    const res = await m.run(verb[0], parent, ...verb.slice(1))
    assert.equal(m.resolver().resolve(child).class, 'local-only', verb[0])
    assert.equal(m.resolver().resolve(parent).class, 'local-only', verb[0])
    if (verb[0] === 'unignore') {
      assert.equal(res.code, 1)
      assert.ok(res.stdout.startsWith('forgot the class of '), res.stdout)
      assert.ok(res.stderr.includes(`${parent} is still held back: `) && res.stderr.includes(`To open it anyway, run: hyp privacy set ${parent} sync.`), res.stderr)
    } else {
      assert.equal(res.code, 0)
    }
    assert.match((await m.run('privacy set', parent, 'sync')).stdout, /, with everything inside it except folders still known as marked\n$/)
    for (const cwd of [parent, child]) assert.equal(m.resolver().resolve(cwd).class, 'full')
  }
})

// @ref LLP 0655#file [tests]: an answer still in its window does not let a row out that was closed since
test('a read of rows looks at the memory once at its start, also for a folder it answered a moment ago', async () => {
  const m = machine()
  const dir = m.folder('work')
  const cacheRoot = path.join(m.stateDir, 'cache')
  let looks = 0
  const memoryFs = { ...fs, statSync: (/** @type {any[]} */ ...args) => { if (args[0] === folderMemoryPath(m.stateDir)) looks++; return /** @type {any} */ (fs.statSync)(...args) } }
  const svc = createQueryStorageService({ cacheRoot, usagePolicyResolver: createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(m.stateDir), ttlMs: 3_600_000, memoryFs: /** @type {any} */ (memoryFs) }) })
  const table = svc.cacheTablePath('demo', ['all'])
  const rows = Array.from({ length: 50 }, (_, id) => ({ id, session_id: 's', cwd: dir }))
  await svc.appendRows(table, COLS, rows)
  await svc.flushTable(table, { reason: 'manual' })
  const [part] = await svc.discoverCachePartitions()
  const sent = async () => {
    let count = 0
    for await (const entry of svc.readRowsSince(part.path, {})) if (!entry.dropped) count++
    return count
  }
  assert.deepEqual([await sent(), svc.exportWithheld?.(table, rows)], [50, 0])
  looks = 0
  assert.equal(await sent(), 50)
  assert.equal(looks, 1)
  m.folder('work', 'local-only')
  m.resolver().resolve(dir)
  remove(dir)
  assert.deepEqual([await sent(), svc.exportWithheld?.(table, rows)], [0, 50])
  assert.equal((await m.run('privacy set', dir, 'sync')).code, 0)
  assert.equal(svc.exportWithheld?.(table, rows), 0, 'the preview looks for itself')
})

test('hyp privacy show names the marker that is gone', async () => {
  const m = machine()
  const dir = m.folder('work', 'local-only')
  assert.equal(JSON.parse((await m.run('privacy show', dir, '--json')).stdout).source, 'dotfile')
  remove(dir)
  const json = JSON.parse((await m.run('privacy show', dir, '--json')).stdout)
  assert.equal(json.source, 'remembered')
  assert.equal(json.class, 'local-only')
  assert.equal(json.governedBy, path.join(dir, '.hypignore'))
  const shown = (await m.run('privacy show', path.join(dir, 'sub'))).stdout
  assert.ok(shown.includes(`governed-by: ${path.join(dir, '.hypignore')} (no longer there)\n`), shown)
  assert.ok(shown.includes(`To sync it, run: hyp privacy set ${dir} sync\n`), shown)
  fs.appendFileSync(folderMemoryPath(m.stateDir), 'damaged\n')
  assert.equal(JSON.parse((await m.run('privacy show', path.join(m.root, 'other'), '--json')).stdout).source, 'unknown')
  const unknown = (await m.run('privacy show', path.join(m.root, 'other'))).stdout
  assert.ok(unknown.includes(`governed-by: ${folderMemoryPath(m.stateDir)} (damaged)\nnote: this folder is gone, and HypAware cannot read all`), unknown)
  assert.ok(unknown.includes(`If you are sure it was not, run: hyp privacy set ${path.join(m.root, 'other')} sync. That opens it and everything inside it, except folders still known as marked.\n`), unknown)
})

// @ref LLP 0655#unreadable [tests]: the repair that status names closes the folder first and removes the line after
test('the repair of a damaged line keeps the folder it names closed, and lets the others go', async () => {
  const m = machine()
  const secret = m.folder('secret', 'local-only')
  const open = m.folder('open')
  const file = folderMemoryPath(m.stateDir)
  m.resolver().resolve(secret)
  remove(secret)
  remove(open)
  damageLineOf(file, secret)
  assert.deepEqual([m.resolver().resolve(secret).class, m.resolver().resolve(open).class], ['local-only', 'local-only'])
  assert.equal((await m.run('privacy set', secret, 'local-only')).code, 0)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter((line) => line === '' || line.endsWith('}')).join('\n'))
  assert.deepEqual([m.resolver().resolve(secret).class, m.resolver().resolve(open).class], ['local-only', 'full'])
})

test('hyp status names a memory that cannot be read whole, and is quiet about a good one', async () => {
  const m = machine()
  fs.writeFileSync(defaultConfigPath(m.hypHome), JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/ai-gateway' }] }))
  const find = async () => (await collectHypAwareStatus({ env: { ...process.env, HYP_HOME: m.hypHome, HYP_CONFIG: '' } }))
    .diagnostics.find((d) => d.kind === 'folder_memory_unreadable')
  m.resolver().resolve(m.folder('work', 'local-only'))
  assert.equal(await find(), undefined)
  fs.appendFileSync(folderMemoryPath(m.stateDir), 'damaged\n')
  const diagnostic = await find()
  assert.equal(diagnostic?.severity, 'warning')
  assert.ok(diagnostic?.message.includes(folderMemoryPath(m.stateDir)))
  const repair = diagnostic?.repair[0] ?? ''
  assert.ok(repair.indexOf('hyp privacy set <folder> local-only') < repair.indexOf('then remove that line'), 'marked first, removed after')
  assert.ok(repair.length <= 400, 'the short status prints it whole')
  fs.rmSync(folderMemoryPath(m.stateDir))
  fs.mkdirSync(folderMemoryPath(m.stateDir))
  assert.equal((await find())?.severity, 'error')
})

// @ref LLP 0655#once [tests]: a marked folder that nobody visits any more is remembered too
test('the daemon resolves the folders in the cache once', async () => {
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
  const memory = createFolderMemory({ filePath: folderMemoryPath(m.stateDir) })
  const handle = await runDaemon({
    hypHome: m.hypHome, configPath, env: { ...process.env, HOME: m.root, HYP_HOME: m.hypHome }, installSignalHandlers: false,
  })
  try {
    for (let i = 0; i < 100 && !memory.read().seeded; i++) await new Promise((resolve) => setTimeout(resolve, 100))
  } finally {
    await handle.stop()
    await handle.done
  }
  assert.equal(memory.read().seeded, true)
  assert.deepEqual([...memory.read().entries], [[dir, { class: 'local-only', lines: 1 }]])
})
