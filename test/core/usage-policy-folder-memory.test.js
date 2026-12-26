// @ts-check

// The memory of marked folders (LLP 0655), over real folders and real files:
// what counts here is what the file system says about a folder that is gone.
//
// @ref LLP 0655#rule [tests]: a folder that is gone keeps the class its marker gave it, and one that is there answers for itself

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  createFolderMemory,
  createUsagePolicyResolver,
  folderMemoryPath,
  forgetFolder,
  localOnlyListPath,
  rememberRecordedFolders,
  writeLocalOnlyEntries,
} from '../../src/core/usage-policy/index.js'
import { switchFolderAskMode } from '../../src/core/usage-policy/classification.js'
import { resolveCallerClass } from '../../src/core/query/visibility.js'

const HOUR = 60 * 60_000

/** @returns {{ root: string, stateDir: string, file: string, resolver: (opts?: object) => ReturnType<typeof createUsagePolicyResolver>, lines: () => any[] }} */
function machine() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-folder-memory-')))
  test.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir)
  const file = folderMemoryPath(stateDir)
  return {
    root,
    stateDir,
    file,
    // No memo between calls, and file calls of its own like another process
    // (what was read is shared by them), so each call shows what the disk says.
    resolver: (opts = {}) => createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(stateDir), ttlMs: 0, memoryFs: { ...fs }, ...opts }),
    lines: () => fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : [],
  }
}

/** @param {string} dir @param {string} [marker] */
function folder(dir, marker) {
  fs.mkdirSync(dir, { recursive: true })
  if (marker !== undefined) fs.writeFileSync(path.join(dir, '.hypignore'), `${marker}\n`)
  return dir
}

/** @param {string} dir */
function remove(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

/** @param {string} dir make the folder look left alone for an hour */
function age(dir) {
  const then = new Date(Date.now() - HOUR)
  fs.utimesSync(dir, then, then)
}

for (const cls of /** @type {const} */ (['local-only', 'ignore'])) {
  test(`a deleted ${cls} folder keeps its class, in a new resolver too, for everything under it`, () => {
    const m = machine()
    const dir = folder(path.join(m.root, 'work'), cls)
    const sub = folder(path.join(dir, 'a', 'b'))
    const open = folder(path.join(m.root, 'open'))
    assert.equal(m.resolver().resolve(sub).class, cls)
    assert.equal(m.resolver().resolve(open).class, 'full')
    remove(dir)
    remove(open)

    for (const cwd of [dir, sub, path.join(dir, 'never', 'seen')]) {
      const verdict = m.resolver().resolve(cwd)
      assert.equal(verdict.class, cls, cwd)
      assert.equal(verdict.governedBy, path.join(dir, '.hypignore'))
      assert.equal(verdict.remembered, true)
    }
    assert.equal(m.resolver().resolve(open).class, 'full', 'an ordinary deleted folder stays open')
    assert.equal(m.resolver().resolve(`${dir}-other`).class, 'full', 'a neighbour with the same beginning is not under it')
  })
}

test('one line for each marked folder, however often and from wherever it is resolved', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  for (let i = 0; i < 5; i++) m.resolver().resolve(folder(path.join(dir, `sub${i}`)))
  m.resolver().resolve(folder(path.join(m.root, 'open')))
  assert.deepEqual(m.lines(), [{ dir, class: 'local-only' }])

  // A daemon has a resolver for each recorder, each with a window of its own.
  const other = folder(path.join(m.root, 'other'), 'ignore')
  const resolvers = [m.resolver({ ttlMs: HOUR }), m.resolver({ ttlMs: HOUR })]
  for (const resolver of resolvers) resolver.resolve(m.root)
  for (const resolver of resolvers) resolver.resolve(other)
  assert.equal(m.lines().length, 2)
  remove(other)
  assert.equal(resolvers[1].resolve(path.join(other, 'sub')).class, 'ignore')
})

test('a folder that another process remembered, and that is gone since, is known inside the same window', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  const exporting = m.resolver({ ttlMs: HOUR })
  assert.equal(exporting.resolve(m.root).class, 'full')
  m.resolver().resolve(dir)
  remove(dir)
  assert.equal(exporting.resolve(dir).class, 'local-only')
})

test('a changed marker changes what is remembered', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  m.resolver().resolve(dir)
  folder(dir, 'ignore')
  m.resolver().resolve(dir)
  remove(dir)
  assert.equal(m.resolver().resolve(dir).class, 'ignore')
})

test('the stricter answer wins when a parent still has a marker, both ways', () => {
  const m = machine()
  const parent = folder(path.join(m.root, 'parent'), 'local-only')
  const child = folder(path.join(parent, 'child'), 'ignore')
  m.resolver().resolve(child)
  remove(child)
  assert.equal(m.resolver().resolve(child).class, 'ignore')

  const strict = folder(path.join(m.root, 'strict'), 'ignore')
  const looser = folder(path.join(strict, 'looser'), 'local-only')
  assert.equal(m.resolver().resolve(looser).class, 'local-only')
  remove(looser)
  assert.equal(m.resolver().resolve(looser).class, 'ignore')
})

test('while the folder is there its own marker decides, also when it was made again', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  const resolver = m.resolver()
  resolver.resolve(dir)
  fs.rmSync(path.join(dir, '.hypignore'))
  assert.equal(resolver.resolve(dir).class, 'full', 'the marker was taken out')
  remove(dir)
  assert.equal(resolver.resolve(dir).class, 'local-only')
  folder(dir)
  assert.equal(resolver.resolve(dir).class, 'full', 'made again without a marker')
})

test('a marker taken out is forgotten once the folder has been quiet, not before', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  m.resolver().resolve(dir)
  fs.rmSync(path.join(dir, '.hypignore'))
  m.resolver().resolve(dir)
  assert.equal(m.lines().length, 1, 'a delete may be under way')
  age(dir)
  m.resolver().resolve(path.join(dir))
  m.resolver().resolve(path.join(dir))
  assert.deepEqual(m.lines().at(-1), { dir, class: 'full' })
  assert.equal(m.lines().length, 2)
  remove(dir)
  assert.equal(m.resolver().resolve(dir).class, 'full')
})

// @ref LLP 0655#purge [tests]: a purge goes by the governor, so one that counts for it is never hidden
test('a marking that is there, or that a person set, is named before a remembered class that is equal', async () => {
  const m = machine()
  const parent = folder(path.join(m.root, 'parent'))
  const dir = folder(path.join(parent, 'work'), 'ignore')
  m.resolver().resolve(dir)
  remove(dir)
  assert.equal(m.resolver().resolve(dir).remembered, true)
  await writeLocalOnlyEntries({ stateDir: m.stateDir, entries: [{ dir, class: 'local-only' }] })
  assert.equal(m.resolver().resolve(dir).remembered, true, 'the stricter one still wins')
  await writeLocalOnlyEntries({ stateDir: m.stateDir, entries: [{ dir, class: 'ignore' }] })
  assert.deepEqual(m.resolver().resolve(dir), { class: 'ignore', governedBy: localOnlyListPath(m.stateDir), declared: 'ignore' })
  await writeLocalOnlyEntries({ stateDir: m.stateDir, entries: [] })
  folder(parent, 'ignore')
  assert.equal(m.resolver().resolve(dir).governedBy, path.join(parent, '.hypignore'))
})

test('a folder looked at in the middle of its delete is still remembered after it', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  const sub = folder(path.join(dir, 'sub'))
  age(sub)
  m.resolver().resolve(sub)
  age(dir)
  fs.rmSync(path.join(dir, '.hypignore'))
  m.resolver().resolve(sub)
  remove(dir)
  assert.equal(m.resolver().resolve(sub).class, 'ignore')
})

test('a file in the place of the folder, and a folder that cannot be asked, count as gone', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  m.resolver().resolve(dir)
  remove(dir)
  fs.writeFileSync(dir, 'x')
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  fs.rmSync(dir)
  folder(dir)
  /** @param {string} p */
  const statSync = (p) => {
    if (p.startsWith(dir + path.sep)) throw Object.assign(new Error('no'), { code: 'EACCES' })
    return fs.statSync(p)
  }
  const memoryFs = /** @type {any} */ ({ ...fs, statSync })
  assert.equal(m.resolver({ memoryFs, existsSync: (/** @type {string} */ p) => !p.startsWith(dir) && fs.existsSync(p) }).resolve(dir).class, 'local-only')
})

test('a marker that cannot be read is not remembered', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'))
  fs.mkdirSync(path.join(dir, '.hypignore'))
  assert.equal(m.resolver().resolve(dir).class, 'ignore', 'fails safe while it is there')
  assert.deepEqual(m.lines(), [])
})

test('a link into a marked tree keeps the class under its own spelling', () => {
  const m = machine()
  const tree = folder(path.join(m.root, 'tree'), 'local-only')
  const inner = folder(path.join(tree, 'inner'))
  const link = path.join(m.root, 'link')
  fs.symlinkSync(inner, link)
  assert.equal(m.resolver().resolve(link).class, 'local-only')
  const before = m.lines().length
  age(inner)
  m.resolver().resolve(link)
  m.resolver().resolve(link)
  assert.equal(m.lines().length, before, 'and it is written once')
  remove(tree)
  assert.equal(m.resolver().resolve(link).class, 'local-only')
  assert.equal(m.resolver().resolve(inner).class, 'local-only')
})

test('a damaged line: the others count, gone folders are held back, folders that are there are not', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  const here = folder(path.join(m.root, 'here'))
  m.resolver().resolve(dir)
  fs.appendFileSync(m.file, '{"dir":"/x","cl')
  const later = folder(path.join(m.root, 'later'), 'local-only')
  m.resolver().resolve(later)
  remove(dir)
  remove(later)
  assert.equal(m.resolver().resolve(dir).class, 'ignore')
  assert.equal(m.resolver().resolve(later).remembered, true, 'a line after the damaged one stands')
  const unknown = m.resolver().resolve(path.join(m.root, 'other'))
  assert.equal(unknown.class, 'local-only', 'held back, and never ignore: a purge must not delete by a guess')
  assert.equal(unknown.undetermined, 'line')
  assert.equal(unknown.governedBy, m.file)
  assert.equal(m.resolver().resolve(here).class, 'full')
  assert.equal(resolveCallerClass(m.resolver(), path.join(m.root, 'other')).callerClass, 'unknown', 'a guess shows a caller nothing private')
})

test('a memory that cannot be read is not written to, and nothing throws', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  folder(path.dirname(m.file))
  fs.writeFileSync(m.file, '')
  let locked = true
  const memoryFs = /** @type {any} */ ({
    ...fs,
    readFileSync: (/** @type {any[]} */ ...args) => {
      if (locked) throw Object.assign(new Error('no'), { code: 'EACCES' })
      return /** @type {any} */ (fs.readFileSync)(...args)
    },
  })
  const resolver = m.resolver({ memoryFs })
  assert.equal(resolver.resolve(dir).class, 'local-only')
  assert.equal(resolver.resolve(path.join(m.root, 'gone')).undetermined, 'unreadable')
  assert.deepEqual(m.lines(), [], 'every process would add the same line again')
  locked = false
  assert.equal(resolver.resolve(m.root).class, 'full')
  assert.deepEqual(m.lines(), [{ dir, class: 'local-only' }], 'written once it can be')
})

test('a memory that cannot be written is kept in the process and tried again', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  let full = true
  const memoryFs = /** @type {any} */ ({
    ...fs,
    writeSync: (/** @type {any[]} */ ...args) => {
      if (full) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return /** @type {any} */ (fs.writeSync)(...args)
    },
  })
  let clock = Date.now()
  let tries = 0
  const counting = { ...memoryFs, openSync: (/** @type {any[]} */ ...args) => { tries++; return /** @type {any} */ (fs.openSync)(...args) } }
  const resolver = m.resolver({ memoryFs: counting, now: () => clock })
  resolver.resolve(dir)
  remove(dir)
  for (let i = 0; i < 20; i++) assert.equal(resolver.resolve(dir).class, 'local-only')
  assert.deepEqual(m.lines(), [])
  assert.ok(tries <= 2, `a disk that fails is not asked for every folder: ${tries}`)
  full = false
  clock += 5_000
  resolver.resolve(dir)
  assert.deepEqual(m.lines(), [{ dir, class: 'local-only' }])
})

test('without a list there is no memory, and without a state folder nothing is made', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  createUsagePolicyResolver().resolve(dir)
  const missing = path.join(m.root, 'no', 'state')
  createUsagePolicyResolver({ localOnlyListPath: localOnlyListPath(missing) }).resolve(dir)
  assert.equal(fs.existsSync(path.join(m.root, 'no')), false)
  assert.deepEqual(m.lines(), [])
})

test('two processes writing at once lose nobody\'s folder', async () => {
  const m = machine()
  const url = new URL('../../src/core/usage-policy/index.js', import.meta.url).href
  const script = (/** @type {string} */ name) => `
    import { createFolderMemory } from ${JSON.stringify(url)}
    const memory = createFolderMemory({ filePath: ${JSON.stringify(m.file)} })
    for (let i = 0; i < 200; i++) { memory.read(); memory.set('/${name}/' + i, 'ignore') }`
  await Promise.all(['a', 'b'].map((name) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script(name)])))
  const state = createFolderMemory({ filePath: m.file }).read()
  assert.equal(state.damage, null)
  assert.equal(state.entries.size, 400)
})

test('the file is read again only when it changed', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  m.resolver().resolve(dir)
  let reads = 0
  const memoryFs = /** @type {any} */ ({ ...fs, readFileSync: (/** @type {any[]} */ ...args) => { reads++; return /** @type {any} */ (fs.readFileSync)(...args) } })
  const resolver = m.resolver({ memoryFs })
  for (let i = 0; i < 20; i++) resolver.resolve(path.join(m.root, `f${i}`))
  assert.equal(reads, 1)
})

test('forgetting by a person: a folder that is gone opens, one that holds its marker does not', () => {
  const m = machine()
  const gone = folder(path.join(m.root, 'gone'), 'local-only')
  const there = folder(path.join(m.root, 'there'), 'local-only')
  m.resolver().resolve(gone)
  m.resolver().resolve(there)
  remove(gone)
  assert.equal(forgetFolder({ stateDir: m.stateDir, dir: gone }).kept, null)
  assert.equal(m.resolver().resolve(gone).class, 'full')
  forgetFolder({ stateDir: m.stateDir, dir: there })
  remove(there)
  assert.equal(m.resolver().resolve(there).class, 'local-only')
})

test('an explicit sync entry does not open a folder its marker closed', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  m.resolver().resolve(dir)
  await writeLocalOnlyEntries({ stateDir: m.stateDir, entries: [{ dir: m.root, class: 'full' }] })
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  remove(dir)
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
})

test('turning the ask on does not mark a deleted local-only folder as sync', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  const open = folder(path.join(m.root, 'open'))
  m.resolver().resolve(dir)
  remove(dir)
  const { marked } = await switchFolderAskMode({ stateDir: m.stateDir, mode: 'ask', recordedFolders: async () => [dir, open], homeDir: path.join(m.root, 'home') })
  assert.equal(marked, 1)
  assert.equal(m.resolver().resolve(dir).class, 'local-only')
  assert.equal(m.resolver().resolve(path.join(m.root, 'new')).governedBy, null, 'a folder nobody marked still waits for an answer')
})

test('the folders in the cache are resolved once', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  const sub = folder(path.join(dir, 'sub'))
  const lost = path.join(m.root, 'lost')
  let asked = 0
  const run = () => rememberRecordedFolders({
    stateDir: m.stateDir,
    createResolver: (folderMemory) => m.resolver({ folderMemory }),
    recordedFolders: async () => { asked++; return [sub, lost, 'relative'] },
  })
  assert.equal(await run(), 3)
  assert.equal(await run(), null)
  assert.equal(asked, 1)
  remove(dir)
  assert.equal(m.resolver().resolve(sub).class, 'local-only')
  assert.equal(m.resolver().resolve(lost).class, 'full')
})

test('a pass that could not finish is done again', async () => {
  const m = machine()
  const createResolver = (/** @type {any} */ folderMemory) => m.resolver({ folderMemory })
  await assert.rejects(rememberRecordedFolders({ stateDir: m.stateDir, createResolver, recordedFolders: async () => { throw new Error('no') } }))
  await assert.rejects(rememberRecordedFolders({
    stateDir: m.stateDir, recordedFolders: async () => ['/a', '/b'],
    createResolver: () => ({ resolve: (cwd) => { if (cwd === '/a') throw new Error('list'); return { class: 'full', governedBy: null, declared: null } } }),
  }))
  assert.equal(await rememberRecordedFolders({ stateDir: m.stateDir, createResolver, recordedFolders: async () => [] }), 0)
})

test('the pass writes what it found and its note in one write for each batch, or nothing', async () => {
  const m = machine()
  const dirs = Array.from({ length: 510 }, (_, i) => folder(path.join(m.root, `w${i}`), 'local-only'))
  let writes = 0
  let reads = 0
  let full = true
  const fake = /** @type {any} */ ({
    ...fs,
    readFileSync: (/** @type {any[]} */ ...args) => { reads++; return /** @type {any} */ (fs.readFileSync)(...args) },
    writeSync: (/** @type {any[]} */ ...args) => {
      writes++
      if (full) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return /** @type {any} */ (fs.writeSync)(...args)
    },
  })
  let others = 0
  const run = () => rememberRecordedFolders({
    stateDir: m.stateDir, fs: fake, createResolver: (folderMemory) => m.resolver({ folderMemory }), recordedFolders: async () => dirs,
  })
  await assert.rejects(run())
  assert.deepEqual(m.lines(), [], 'a full disk leaves no note that the pass was done')
  full = false
  writes = reads = 0
  const timer = setInterval(() => others++, 0)
  assert.equal(await run(), 510)
  clearInterval(timer)
  assert.equal(writes, 2)
  assert.ok(reads <= 1, `${reads} reads`)
  assert.ok(others > 0, 'other work goes on in between')
  assert.equal(m.lines().length, 511)
  assert.deepEqual(m.lines().at(-1), { seeded: true })
})

test('its own lines do not make it read the file again, lines of others do', () => {
  const m = machine()
  let reads = 0
  const fake = /** @type {any} */ ({ ...fs, readFileSync: (/** @type {any[]} */ ...args) => { reads++; return /** @type {any} */ (fs.readFileSync)(...args) } })
  folder(m.stateDir)
  const memory = createFolderMemory({ filePath: m.file, fs: fake })
  memory.read()
  for (let i = 0; i < 100; i++) memory.set(`/w/${i}`, 'ignore')
  assert.equal(memory.read().entries.size, 100)
  assert.equal(reads, 0)
  createFolderMemory({ filePath: m.file }).set('/other', 'ignore')
  memory.set('/w/last', 'ignore')
  assert.equal(memory.read().entries.get('/other')?.class, 'ignore')
  assert.equal(reads, 1)
})

test('a line that another process writes at the same moment is not passed over', () => {
  const m = machine()
  const others = [JSON.stringify({ dir: '/other', class: 'ignore' })]
  const fake = /** @type {any} */ ({ ...fs, openSync: (/** @type {[string, string]} */ ...args) => {
    for (const line of others.splice(0)) fs.appendFileSync(m.file, `\n${line}\n`)
    return fs.openSync(...args)
  } })
  const memory = createFolderMemory({ filePath: m.file, fs: fake })
  folder(path.dirname(m.file))
  assert.equal(memory.set('/own', 'ignore'), true)
  assert.deepEqual([...memory.read().entries.keys()], ['/other', '/own'])
})

/** File calls whose writes can be made to fail. */
function failing() {
  const disk = { full: false, fs: /** @type {any} */ (null) }
  disk.fs = {
    ...fs,
    writeSync: (/** @type {any[]} */ ...args) => {
      if (disk.full) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return /** @type {any} */ (fs.writeSync)(...args)
    },
  }
  return disk
}

// @ref LLP 0655#file [tests]: a write that failed is never the last word over what somebody did since
test('a class that could not be taken back does not come back over a newer marker', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  const disk = failing()
  let clock = Date.now()
  const first = m.resolver({ memoryFs: disk.fs, now: () => clock })
  first.resolve(dir)
  fs.rmSync(path.join(dir, '.hypignore'))
  age(dir)
  disk.full = true
  first.resolve(dir)
  disk.full = false
  folder(dir, 'ignore')
  m.resolver().resolve(dir)
  remove(dir)
  clock += HOUR
  assert.equal(first.resolve(dir).class, 'ignore')
  assert.equal(m.resolver().resolve(dir).class, 'ignore')
})

test('a class that waited does not come back over a person who took it back, or a folder without its marker', () => {
  const m = machine()
  const said = folder(path.join(m.root, 'said'), 'ignore')
  const open = folder(path.join(m.root, 'open'), 'ignore')
  const lost = folder(path.join(m.root, 'lost'), 'ignore')
  const disk = failing()
  let clock = Date.now()
  const first = m.resolver({ memoryFs: disk.fs, now: () => clock })
  disk.full = true
  for (const dir of [said, open, lost]) first.resolve(dir)
  disk.full = false
  fs.rmSync(path.join(said, '.hypignore'))
  assert.equal(forgetFolder({ stateDir: m.stateDir, dir: said }).kept, null)
  remove(said)
  fs.rmSync(path.join(open, '.hypignore'))
  age(open)
  remove(lost)
  clock += HOUR
  first.resolve(m.root)
  assert.deepEqual(m.lines(), [{ dir: said, class: 'full' }, { dir: lost, class: 'ignore' }])
  assert.equal(first.resolve(said).class, 'full')
  assert.equal(m.resolver().resolve(lost).class, 'ignore')
})

test('what could not be written is not said to be written, and opens nothing in this process either', () => {
  const m = machine()
  folder(path.dirname(m.file))
  const disk = failing()
  const memory = createFolderMemory({ filePath: m.file, fs: disk.fs })
  memory.set('/a', 'local-only')
  disk.full = true
  assert.equal(memory.set('/a', 'full'), false)
  assert.equal(memory.get('/a')?.class, 'local-only')
  assert.equal(memory.set('/b', 'ignore'), false)
  assert.equal(memory.get('/b')?.class, 'ignore')
})

// @ref LLP 0655#file [tests]: a changed memory drops the answers made before it
test('a memory that changed drops an answer that is still in its window', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'))
  const exporting = m.resolver({ ttlMs: HOUR })
  assert.equal(exporting.resolve(dir).class, 'full')
  folder(dir, 'local-only')
  m.resolver().resolve(dir)
  remove(dir)
  exporting.resolve(path.join(m.root, 'third'))
  assert.equal(exporting.resolve(dir).class, 'local-only')

  const second = folder(path.join(m.root, 'second'))
  assert.equal(exporting.resolve(second).class, 'full')
  folder(second, 'local-only')
  m.resolver().resolve(second)
  remove(second)
  assert.equal(exporting.resolve(second).class, 'full', 'nobody looked at the memory since')
  exporting.refresh?.()
  assert.equal(exporting.resolve(second).class, 'local-only', 'a read of rows looks once at its start')
})

test('short-lived resolvers share what was read', () => {
  const m = machine()
  createFolderMemory({ filePath: m.file }).set('/w', 'ignore')
  let reads = 0
  const memoryFs = /** @type {any} */ ({ ...fs, readFileSync: (/** @type {any[]} */ ...args) => { reads++; return /** @type {any} */ (fs.readFileSync)(...args) } })
  for (let i = 0; i < 20; i++) m.resolver({ memoryFs }).resolve(path.join(m.root, `f${i}`))
  assert.equal(reads, 1)
})

test('a file that was replaced or cut is read as a whole', () => {
  const m = machine()
  const memory = createFolderMemory({ filePath: m.file })
  folder(path.dirname(m.file))
  memory.set('/a', 'ignore')
  memory.set('/b', 'ignore')
  fs.writeFileSync(`${m.file}.new`, '{"dir":"/c","class":"ignore"}\n')
  fs.renameSync(`${m.file}.new`, m.file)
  memory.set('/d', 'ignore')
  assert.deepEqual([...memory.read().entries.keys()], ['/c', '/d'])
  fs.truncateSync(m.file, 0)
  assert.equal(memory.read().entries.size, 0)
})

// @ref LLP 0655#unreadable [tests]: only a person's word after the damaged line opens a folder
test('after a damaged line a person can open a folder that is gone, by naming it again', () => {
  const m = machine()
  const dir = path.join(m.root, 'gone')
  folder(m.stateDir)
  forgetFolder({ stateDir: m.stateDir, dir, word: true })
  assert.equal(m.resolver().resolve(dir).class, 'full')
  fs.appendFileSync(m.file, 'damaged\n')
  assert.equal(m.resolver().resolve(dir).class, 'local-only', 'the damaged line could have been a later marker')
  assert.equal(forgetFolder({ stateDir: m.stateDir, dir }).kept, null)
  assert.equal(m.resolver().resolve(dir).class, 'local-only', 'taking a class back is no answer to the damage')
  assert.equal(forgetFolder({ stateDir: m.stateDir, dir, word: true }).kept, null)
  forgetFolder({ stateDir: m.stateDir, dir })
  assert.equal(m.resolver().resolve(path.join(dir, 'sub')).class, 'full', 'and does not undo the answer')
  assert.equal(m.resolver().resolve(path.join(m.root, 'other')).class, 'local-only')
})

test('while a line is damaged, opening a folder that is there does not open what was deleted inside it', () => {
  const m = machine()
  const work = folder(path.join(m.root, 'work'))
  const secret = folder(path.join(work, 'secret'), 'local-only')
  m.resolver().resolve(secret)
  const whole = fs.readFileSync(m.file, 'utf8')
  const torn = whole.replace('"local-only"}', '"loc')
  assert.notEqual(torn, whole)
  fs.writeFileSync(m.file, torn)
  remove(secret)
  const sub = path.join(secret, 'sub')
  const closed = (/** @type {string} */ when) => {
    for (const cwd of [secret, sub]) assert.equal(m.resolver().resolve(cwd).class, 'local-only', `${when}: ${cwd}`)
  }
  forgetFolder({ stateDir: m.stateDir, dir: work, word: true })
  closed('the folder above was opened')
  remove(work)
  closed('and is gone itself since')
  assert.equal(m.resolver().resolve(work).class, 'full', 'the folder that was named is open')
  forgetFolder({ stateDir: m.stateDir, dir: secret, word: true })
  for (const cwd of [secret, sub]) assert.equal(m.resolver().resolve(cwd).class, 'full', 'named itself, with what was in it')
  assert.equal(m.resolver().resolve(path.join(work, 'other')).class, 'local-only')
  forgetFolder({ stateDir: m.stateDir, dir: work, word: true })
  assert.equal(m.resolver().resolve(path.join(work, 'other')).class, 'full', 'named again once it is gone')
})

// @ref LLP 0655#once [tests]: what was found is kept, and only the note that the pass is done waits
test('the pass keeps what it found when it stops, when a folder fails and when a marker cannot be read', async () => {
  const m = machine()
  const dirs = Array.from({ length: 5 }, (_, i) => folder(path.join(m.root, `w${i}`), 'local-only'))
  const pass = (/** @type {string[]} */ folders, /** @type {any} */ opts = {}) => rememberRecordedFolders({
    stateDir: m.stateDir, createResolver: (folderMemory) => m.resolver({ folderMemory }), recordedFolders: async () => folders, ...opts,
  })
  let seen = 0
  await assert.rejects(pass(dirs, { stopped: () => ++seen > 3 }), /stopped/)
  assert.deepEqual(m.lines(), dirs.slice(0, 3).map((dir) => ({ dir, class: 'local-only' })))

  const odd = folder(path.join(m.root, 'odd'))
  fs.mkdirSync(path.join(odd, '.hypignore'))
  await assert.rejects(pass([odd, dirs[3]]), /could not be read/)
  const failing = (/** @type {any} */ folderMemory) => {
    const resolver = m.resolver({ folderMemory })
    return { resolve: (/** @type {string} */ cwd) => { if (cwd === '/a') throw new Error('list'); return resolver.resolve(cwd) } }
  }
  await assert.rejects(pass(['/a', dirs[4]], { createResolver: failing }), /list/)
  for (const dir of dirs) remove(dir)
  assert.equal(m.lines().some((line) => line.seeded), false)
  fs.rmdirSync(path.join(odd, '.hypignore'))
  assert.equal(await pass([...dirs, odd]), 6)
  for (const dir of dirs) assert.equal(m.resolver().resolve(dir).class, 'local-only', 'deleted before the next start')
  await assert.rejects(pass([], { stateDir: path.join(m.root, 'no', 'state') }), /could not write/)
})

test('the pass takes the class a marker has today, and stays open for one it cannot read', async () => {
  const m = machine()
  const looser = folder(path.join(m.root, 'looser'), 'ignore')
  const odd = folder(path.join(m.root, 'odd'), 'ignore')
  for (const dir of [looser, odd]) m.resolver().resolve(dir)
  folder(looser, 'local-only')
  fs.rmSync(path.join(odd, '.hypignore'))
  fs.mkdirSync(path.join(odd, '.hypignore'))
  await assert.rejects(rememberRecordedFolders({
    stateDir: m.stateDir, createResolver: (folderMemory) => m.resolver({ folderMemory }), recordedFolders: async () => [looser, odd],
  }), /could not be read/)
  assert.deepEqual(m.lines().slice(2), [{ dir: looser, class: 'local-only' }])
  remove(looser)
  assert.equal(m.resolver().resolve(looser).class, 'local-only')
})

// @ref LLP 0655#once [tests]: a recursive delete takes the marker first, so a folder that just lost it is not taken for open
test('a folder whose delete is under way when the pass writes keeps its class', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  await rememberRecordedFolders({
    stateDir: m.stateDir, recordedFolders: async () => [dir, m.root],
    createResolver: (folderMemory) => {
      const resolver = m.resolver({ folderMemory })
      return { resolve: (cwd) => {
        if (cwd === m.root) fs.rmSync(path.join(dir, '.hypignore'))
        return resolver.resolve(cwd)
      } }
    },
  })
  assert.equal(m.resolver().resolve(dir).class, 'full', 'while it is there it answers for itself')
  remove(dir)
  assert.equal(m.resolver().resolve(dir).class, 'ignore')
})

test('what a person takes back while the pass runs is not written over by its end', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  await rememberRecordedFolders({
    stateDir: m.stateDir, recordedFolders: async () => [dir, m.root],
    createResolver: (folderMemory) => {
      const resolver = m.resolver({ folderMemory })
      return { resolve: (cwd) => {
        if (cwd === m.root) {
          fs.rmSync(path.join(dir, '.hypignore'))
          forgetFolder({ stateDir: m.stateDir, dir })
          remove(dir)
        }
        return resolver.resolve(cwd)
      } }
    },
  })
  assert.equal(m.resolver().resolve(dir).class, 'full')
})

// @ref LLP 0655#file [tests]: a word that repeats the last one is news for whoever still holds an entry
test('a class that is held does not come back over a person who took it back a second time', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  const takeBack = () => {
    fs.rmSync(path.join(dir, '.hypignore'))
    assert.equal(forgetFolder({ stateDir: m.stateDir, dir }).kept, null)
  }
  takeBack()
  folder(dir, 'ignore')
  await rememberRecordedFolders({
    stateDir: m.stateDir, recordedFolders: async () => [dir, m.root],
    createResolver: (folderMemory) => {
      const resolver = m.resolver({ folderMemory })
      return { resolve: (cwd) => {
        if (cwd === m.root) {
          takeBack()
          remove(dir)
        }
        return resolver.resolve(cwd)
      } }
    },
  })
  assert.deepEqual(m.lines(), [{ dir, class: 'full' }, { dir, class: 'full' }, { seeded: true }])
  assert.equal(m.resolver().resolve(dir).class, 'full')

  // The same for an entry that waits because it could not be written, and at
  // once, not only when the write is tried again.
  const disk = failing()
  const long = m.resolver({ memoryFs: disk.fs, now: () => Date.now() })
  folder(dir, 'ignore')
  disk.full = true
  long.resolve(dir)
  takeBack()
  remove(dir)
  assert.equal(long.resolve(dir).class, 'full')
})

test('a class that waits outlives a moment in which the file cannot be read', () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'local-only')
  const disk = failing()
  const resolver = m.resolver({ memoryFs: disk.fs, now: () => Date.now() })
  resolver.resolve(dir)
  disk.full = true
  folder(dir, 'ignore')
  resolver.resolve(dir)
  remove(dir)
  fs.renameSync(m.file, `${m.file}.away`)
  fs.mkdirSync(m.file)
  resolver.resolve(dir)
  fs.rmdirSync(m.file)
  fs.renameSync(`${m.file}.away`, m.file)
  assert.equal(resolver.resolve(dir).class, 'ignore')
})

test('an old line in a file that could not be read for a moment is no news, and such a pass is not done', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  fs.rmSync(path.join(dir, '.hypignore'))
  forgetFolder({ stateDir: m.stateDir, dir })
  folder(dir, 'ignore')
  let locked = false
  const memoryFs = /** @type {any} */ ({ ...fs, statSync: (/** @type {any[]} */ ...args) => {
    if (locked && args[0] === m.file) throw Object.assign(new Error('no'), { code: 'EACCES' })
    return /** @type {any} */ (fs.statSync)(...args)
  } })
  const between = path.join(m.root, 'between')
  await assert.rejects(rememberRecordedFolders({
    stateDir: m.stateDir, fs: memoryFs, recordedFolders: async () => [dir, between],
    createResolver: (folderMemory) => {
      const resolver = m.resolver({ folderMemory, memoryFs })
      return { resolve: (cwd) => {
        locked = cwd === dir
        const verdict = resolver.resolve(cwd)
        locked = false
        return verdict
      } }
    },
  }), /could not be read/)
  remove(dir)
  assert.deepEqual(m.lines(), [{ dir, class: 'full' }, { dir, class: 'ignore' }])
  assert.equal(m.resolver().resolve(dir).class, 'ignore')

  // The same for a resolver of its own whose write failed for the same reason.
  const other = folder(path.join(m.root, 'other'), 'ignore')
  fs.rmSync(path.join(other, '.hypignore'))
  forgetFolder({ stateDir: m.stateDir, dir: other })
  folder(other, 'ignore')
  const long = m.resolver({ memoryFs })
  locked = true
  long.resolve(other)
  locked = false
  remove(other)
  assert.equal(long.resolve(other).class, 'ignore')

  // What a person takes back once the file could be read again is news.
  const third = folder(path.join(m.root, 'third'), 'ignore')
  await assert.rejects(rememberRecordedFolders({
    stateDir: m.stateDir, fs: memoryFs, recordedFolders: async () => [third, between, m.root],
    createResolver: (folderMemory) => {
      const resolver = m.resolver({ folderMemory, memoryFs })
      return { resolve: (cwd) => {
        if (cwd === m.root) {
          fs.rmSync(path.join(third, '.hypignore'))
          forgetFolder({ stateDir: m.stateDir, dir: third })
          remove(third)
        }
        locked = cwd === third
        const verdict = resolver.resolve(cwd)
        locked = false
        return verdict
      } }
    },
  }), /could not be read/)
  assert.equal(m.resolver().resolve(third).class, 'full')
})

test('a class held while the file could not be read gives way to a stricter one in the file', async () => {
  for (const [held, recorded, expected] of [['local-only', 'ignore', 'ignore'], ['ignore', 'local-only', 'ignore']]) {
    const m = machine()
    const dir = folder(path.join(m.root, 'work'), held)
    let locked = false
    const memoryFs = /** @type {any} */ ({ ...fs, statSync: (/** @type {any[]} */ ...args) => {
      if (locked && args[0] === m.file) throw Object.assign(new Error('no'), { code: 'EACCES' })
      return /** @type {any} */ (fs.statSync)(...args)
    } })
    await assert.rejects(rememberRecordedFolders({
      stateDir: m.stateDir, fs: memoryFs, recordedFolders: async () => [dir, m.root],
      createResolver: (folderMemory) => {
        const resolver = m.resolver({ folderMemory, memoryFs })
        return { resolve: (cwd) => {
          if (cwd === m.root) {
            folder(dir, recorded)
            m.resolver().resolve(dir)
            remove(dir)
          }
          locked = cwd === dir
          const verdict = resolver.resolve(cwd)
          locked = false
          return verdict
        } }
      },
    }), /could not be read/)
    assert.equal(m.resolver().resolve(dir).class, expected, `${held} held, ${recorded} in the file`)
    assert.equal(m.lines().at(-1).class, expected)

    // The same for a resolver of its own that tries its write again.
    const other = folder(path.join(m.root, 'other'), held)
    const long = m.resolver({ memoryFs })
    locked = true
    long.resolve(other)
    locked = false
    folder(other, recorded)
    m.resolver().resolve(other)
    remove(other)
    assert.equal(long.resolve(other).class, expected)
    assert.equal(m.resolver().resolve(other).class, expected)
    assert.deepEqual([m.lines().at(-1).dir, m.lines().at(-1).class], [other, expected])
  }
})

test('a folder that is taken back through a link is taken back under its own name too', async () => {
  const m = machine()
  const dir = folder(path.join(m.root, 'work'), 'ignore')
  const link = path.join(m.root, 'link')
  fs.symlinkSync(dir, link)
  await rememberRecordedFolders({
    stateDir: m.stateDir, recordedFolders: async () => [link, dir, m.root],
    createResolver: (folderMemory) => {
      const resolver = m.resolver({ folderMemory })
      return { resolve: (cwd) => {
        if (cwd === m.root) {
          fs.rmSync(path.join(dir, '.hypignore'))
          forgetFolder({ stateDir: m.stateDir, dir: link })
        }
        return resolver.resolve(cwd)
      } }
    },
  })
  remove(dir)
  for (const cwd of [link, dir]) assert.equal(m.resolver().resolve(cwd).class, 'full', cwd)
})
