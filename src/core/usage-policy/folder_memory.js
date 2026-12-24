// @ts-check

import nodeFs from 'node:fs'
import path from 'node:path'

import { usagePolicyPath } from '../runtime/paths.js'
import { fsyncDirectorySync } from '../util/fs_atomic.js'

import { canonicalSpellings } from './canonical.js'
import { CLASS_RANK } from './format.js'

/**
 * @import { FolderMemory, FolderMemoryFs, FolderMemorySnapshot, FolderMemoryState, RememberedFolder, UsageClass, UsagePolicyResolver } from '../../../src/core/usage-policy/types.js'
 */

const HYPIGNORE_FILENAME = '.hypignore'

/** `error_kind` for a memory that is there and cannot be read whole. */
export const FOLDER_MEMORY_UNREADABLE_ERROR_KIND = 'folder_memory_unreadable'

/**
 * Thrown by the export for a folder that is gone while the memory cannot be
 * read at all. That can be over in a minute, so the export stops and comes
 * back, as it does for an unreadable list, and no row is passed over.
 *
 * @ref LLP 0655#unreadable [implements]: a read that fails holds the export, it does not skip rows
 */
export class FolderMemoryUnreadableError extends Error {
  /** @param {string} filePath */
  constructor(filePath) {
    super(`the memory of marked folders at '${filePath}' cannot be read`)
    this.name = 'FolderMemoryUnreadableError'
    this.error_kind = FOLDER_MEMORY_UNREADABLE_ERROR_KIND
    this.filePath = filePath
  }
}

/**
 * How long a folder must have been left alone, by its own modification time,
 * before a missing marker is taken as removed on purpose. A recursive delete
 * takes the marker out first and the folder last, so whoever looks in between
 * sees a folder without its marker.
 */
const QUIET_MS = 10 * 60_000

/** How long a write that failed waits before it is tried again. */
const RETRY_MS = 5_000

/**
 * Path of the machine-local memory of marked folders: `HYP_HOME` state, beside
 * the directory list, one JSON line for each change.
 *
 * @param {string} stateDir `readObservabilityEnv(env).stateDir`
 * @returns {string}
 */
export function folderMemoryPath(stateDir) {
  if (!stateDir) throw new Error('folderMemoryPath: stateDir is required')
  return usagePolicyPath(stateDir, 'remembered-folders')
}

/**
 * The memory that sits beside a machine-local list file, found the way the
 * folder-ask preference is.
 *
 * @param {string} listPath `localOnlyListPath(stateDir)`
 * @returns {string}
 */
export function folderMemoryPathBeside(listPath) {
  return path.join(path.dirname(listPath), path.basename(folderMemoryPath('.')))
}

/**
 * What a process last read of each memory file. Resolvers can be as short
 * lived as one exchange, so they share it: the file is parsed once for each
 * change, not once for each resolver. Keyed by the file calls too, so a test
 * with its own ones shares nothing.
 *
 * @type {WeakMap<object, Map<string, FolderMemorySnapshot>>}
 */
const snapshots = new WeakMap()

/**
 * Open the memory of the folders whose `.hypignore` gave them a class.
 *
 * The file is append-only and the last line for a folder wins, so two
 * processes that write at once cannot lose each other's entry, and the
 * resolver can write from a synchronous call. Each line is written with a
 * newline on both sides: a line cut short by a crash damages itself alone.
 *
 * It holds one line for each marked folder and one for each later change, so
 * it grows with markings, not with chats or uptime. A read costs one `stat`
 * while the bytes are the same.
 *
 * Nothing here throws. A file that cannot be read whole is reported in
 * `damage`. A class that cannot be written is kept for this process and tried
 * again if it is stricter than what the file says.
 *
 * @param {object} args
 * @param {string} args.filePath
 * @param {FolderMemoryFs} [args.fs] injected for tests; defaults to `node:fs`
 * @param {() => number} [args.now] injected for tests; defaults to `Date.now`
 * @param {(kind: string) => void} [args.onWriteFailed] called once, with the error code
 * @param {boolean} [args.hold] write only on `settle`, for a pass over many folders
 * @returns {FolderMemory}
 */
export function createFolderMemory({ filePath, fs = nodeFs, now = Date.now, onWriteFailed, hold = false }) {
  const snapshot = sharedSnapshot(fs, filePath)
  let failureTold = false
  let retryAt = 0
  // What this process knows and the file does not say yet, with what the file
  // said of the folder then: `null` while the file cannot be read.
  /** @type {Map<string, { entry: RememberedFolder, over: string | null }>} */
  const pending = new Map()
  let blind = false

  /** @returns {FolderMemorySnapshot} */
  function read() {
    refresh()
    if (pending.size > 0 && !hold && snapshot.damage !== 'unreadable' && now() >= retryAt) writePending()
    return snapshot
  }

  /**
   * What was held without having seen the file is compared from the first
   * moment the file can be read: an old line in it is no news. A stricter one
   * may be newer than what is held, and nobody can tell, so it wins.
   *
   * @ref LLP 0655#once [implements]: a class held without the file never loosens what the file says
   */
  function refresh() {
    reload()
    if (snapshot.damage === 'unreadable') {
      memory.unread = true
    } else if (blind) {
      for (const [dir, held] of pending) {
        const said = snapshot.entries.get(dir)?.class ?? 'full'
        if (held.over === null && CLASS_RANK[said] > CLASS_RANK[held.entry.class]) pending.delete(dir)
        else held.over ??= fileSays(dir)
      }
      blind = false
    }
  }

  function reload() {
    try {
      const stat = fs.statSync(filePath)
      if (stampOf(stat) === snapshot.stamp) return
      load(snapshot, parseFolderMemory(String(fs.readFileSync(filePath, 'utf8'))), stat)
    } catch (err) {
      const damage = isAbsent(err) ? null : 'unreadable'
      if (snapshot.stamp === '' && snapshot.damage === damage) return
      load(snapshot, { entries: new Map(), said: new Map(), seeded: false, damage }, null)
    }
  }

  /**
   * An entry that waited is not written over news of its folder, nor when the
   * folder has been there without its marker for the quiet time. One that
   * changed a moment ago can be a delete under way, so its class is written:
   * while the folder is there it answers for itself.
   */
  function dropOutdated() {
    for (const [dir, { entry }] of pending) {
      if (get(dir) !== entry) continue
      const answer = entry.link ? 'marked' : askFolder(dir, { statSync: fs.statSync, now })
      if (answer === 'unmarked') pending.delete(dir)
    }
  }

  /**
   * An entry that waits counts only while the file has no newer line for its
   * folder, also when that line says the same as before. A file that cannot be
   * read for a moment is no news.
   *
   * @ref LLP 0655#file [implements]: a person who takes a class back a second time ends an entry that waits
   * @param {string} dir
   * @returns {RememberedFolder | undefined}
   */
  function get(dir) {
    const held = pending.get(dir)
    if (held && (snapshot.damage === 'unreadable' || held.over === null || held.over === fileSays(dir))) return held.entry
    pending.delete(dir)
    return snapshot.entries.get(dir)
  }

  /**
   * @param {string} dir
   * @param {UsageClass} usageClass `full` forgets the folder
   * @param {{ link?: boolean, said?: boolean, gone?: boolean, always?: boolean }} [opts] `said` marks a person's word, `gone` that it was given for a folder that is gone; `always` writes a line that says nothing new
   * @returns {boolean}
   */
  function set(dir, usageClass, { link = false, said = false, gone = false, always = said } = {}) {
    if (!always && says(dir, usageClass, link)) return !pending.has(dir)
    // Looked at again before a line is added: another resolver or another
    // process has often just written the same one. What a person takes back is
    // always written, so that whoever still holds an older entry sees it.
    refresh()
    if (!always && says(dir, usageClass, link)) return !pending.has(dir)
    const line = { dir, class: usageClass, ...(link ? { link } : {}), ...(said ? { said } : {}), ...(gone ? { gone } : {}) }
    if (!hold && append([line])) {
      pending.delete(dir)
      return true
    }
    // After a write that failed only a stricter class waits. One that loosens
    // is given up: by the time it could be written, somebody may have marked
    // the folder again. A pass has not failed: it holds each marker it read.
    // @ref LLP 0655#file [implements]: nothing that could not be written ever loosens a class later
    const known = get(dir)
    if (hold ? usageClass !== 'full' : CLASS_RANK[usageClass] > CLASS_RANK[known?.class ?? 'full']) {
      blind ||= snapshot.damage === 'unreadable'
      pending.set(dir, { entry: { class: usageClass, link }, over: snapshot.damage === 'unreadable' ? null : fileSays(dir) })
    }
    return false
  }

  /**
   * @param {string} dir
   * @param {UsageClass} usageClass
   * @param {boolean} link
   * @returns {boolean}
   */
  function says(dir, usageClass, link) {
    const known = get(dir)
    if (usageClass === 'full') return (known?.class ?? 'full') === 'full'
    return known?.class === usageClass && Boolean(known.link) === link
  }

  /**
   * What the file says of `dir` and how many lines it took. A folder's own
   * lines are counted and not their place, which moves when somebody repairs
   * another line.
   *
   * @param {string} dir
   * @returns {string}
   */
  function fileSays(dir) {
    const entry = snapshot.entries.get(dir)
    return entry ? `${entry.lines} ${entry.class}${snapshot.said.has(dir) ? ' said' : ''}` : ''
  }

  /**
   * Everything that waits and still holds, in one write.
   *
   * @param {object[]} [last] lines to end the same write with
   * @returns {boolean}
   */
  function writePending(last = []) {
    dropOutdated()
    const lines = [
      ...[...pending].map(([dir, { entry }]) => ({ dir, class: entry.class, ...(entry.link ? { link: true } : {}) })),
      ...last,
    ]
    const written = lines.length === 0 || append(lines)
    if (written) pending.clear()
    else retryAt = now() + RETRY_MS
    return written
  }

  /**
   * @param {object[]} lines
   * @returns {boolean} true only when the lines are on the disk
   */
  function append(lines) {
    // Appending to bytes nobody can read would add the same folder again in
    // every process, so the entry waits until the file can be read.
    if (snapshot.damage === 'unreadable') return false
    try {
      const folder = path.dirname(filePath)
      // Only the last folder is made. Without a state folder nothing was ever
      // recorded here, and there is nothing to remember a class for.
      try {
        fs.mkdirSync(folder)
      } catch (err) {
        if (codeOf(err) === 'ENOENT') return false
        if (codeOf(err) !== 'EEXIST') throw err
      }
      const created = snapshot.stamp === ''
      const text = lines.map((line) => `\n${JSON.stringify(line)}\n`).join('')
      const bytes = Buffer.from(text)
      const fd = fs.openSync(filePath, 'a')
      try {
        const before = fs.fstatSync(fd)
        if (fs.writeSync(fd, bytes) !== bytes.length) throw new Error('short write')
        fs.fsyncSync(fd)
        // The snapshot takes the lines over only when the file was the one it
        // knows and grew by them alone. Anything else is read as a whole, so
        // no line of another writer is passed over.
        const after = fs.fstatSync(fd)
        const known = snapshot.stamp === '' ? Number(before.size) === 0 : stampOf(before) === snapshot.stamp
        if (known && Number(after.size) === Number(before.size) + bytes.length) load(snapshot, parseFolderMemory(text, snapshot), after)
      } finally {
        fs.closeSync(fd)
      }
      if (created) fsyncDirectorySync(folder)
      return true
    } catch (err) {
      if (!failureTold) onWriteFailed?.(codeOf(err) ?? 'unknown')
      failureTold = true
      return false
    }
  }

  /** @type {FolderMemory} */
  const memory = {
    filePath,
    read,
    get,
    set,
    unread: false,
    settle(done) {
      refresh()
      return writePending(done ? [{ seeded: true }] : [])
    },
  }
  return memory
}

/**
 * @param {object} fs
 * @param {string} filePath
 * @returns {FolderMemorySnapshot}
 */
function sharedSnapshot(fs, filePath) {
  let files = snapshots.get(fs)
  if (!files) snapshots.set(fs, files = new Map())
  let snapshot = files.get(filePath)
  if (!snapshot) {
    snapshot = { entries: new Map(), said: new Map(), seeded: false, damage: null, stamp: '', version: 0 }
    files.set(filePath, snapshot)
  }
  return snapshot
}

/**
 * @param {FolderMemorySnapshot} snapshot
 * @param {FolderMemoryState} state
 * @param {{ ino: number | bigint, size: number | bigint, mtimeMs: number | bigint } | null} stat
 */
function load(snapshot, state, stat) {
  Object.assign(snapshot, state)
  snapshot.stamp = stat === null ? '' : stampOf(stat)
  snapshot.version++
}

/**
 * Parse the memory's bytes, or the lines added to a state already read. A
 * line that is not one of ours marks the memory as damaged and leaves the
 * others standing. It could have been about any folder, so only what a person
 * said after it is certain again.
 *
 * @ref LLP 0655#unreadable [implements]: a damaged line is reported, never skipped in silence
 * @param {string} raw
 * @param {FolderMemoryState} [onto] changed in place
 * @returns {FolderMemoryState}
 */
export function parseFolderMemory(raw, onto) {
  /** @type {FolderMemoryState} */
  const state = onto ?? { entries: new Map(), said: new Map(), seeded: false, damage: null }
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      parsed = null
    }
    if (parsed?.seeded === true) state.seeded = true
    else if (typeof parsed?.dir === 'string' && typeof parsed.class === 'string' && Object.hasOwn(CLASS_RANK, parsed.class)) {
      const lines = (state.entries.get(parsed.dir)?.lines ?? 0) + 1
      state.entries.set(parsed.dir, { class: parsed.class, ...(parsed.link === true ? { link: true } : {}), lines })
      if (parsed.said === true) state.said.set(parsed.dir, parsed.gone === true)
      else if (parsed.class !== 'full') state.said.delete(parsed.dir)
    } else {
      state.damage = 'line'
      state.said.clear()
    }
  }
  return state
}

/**
 * Whether a remembered folder answers for itself, asked of the disk now.
 *
 * - `marked`: its marker is there, and decides.
 * - `gone`: the folder is not there, or cannot be asked (a drive that is
 *   away, a folder one may not read, a file in its place).
 * - `unmarked`: the folder is there without its marker, and was left alone
 *   long enough that no delete is under way.
 * - `changing`: the same, but changed a moment ago.
 *
 * @ref LLP 0655#gone [implements]: every failure to ask counts as gone, and only a quiet folder is forgotten
 * @param {string} dir
 * @param {{ statSync?: FolderMemoryFs['statSync'], now?: () => number }} [deps]
 * @returns {'marked' | 'gone' | 'unmarked' | 'changing'}
 */
export function askFolder(dir, { statSync = nodeFs.statSync, now = Date.now } = {}) {
  try {
    statSync(path.join(dir, HYPIGNORE_FILENAME))
    return 'marked'
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') return 'gone'
  }
  try {
    const stat = statSync(dir)
    if (!stat.isDirectory()) return 'gone'
    return now() - stat.mtimeMs > QUIET_MS ? 'unmarked' : 'changing'
  } catch {
    return 'gone'
  }
}

/**
 * @param {{ ino: number | bigint, size: number | bigint, mtimeMs: number | bigint }} stat
 * @returns {string}
 */
function stampOf(stat) {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`
}

/**
 * @param {unknown} err
 * @returns {string | undefined}
 */
function codeOf(err) {
  const code = /** @type {{ code?: unknown }} */ (err)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isAbsent(err) {
  return codeOf(err) === 'ENOENT' || codeOf(err) === 'ENOTDIR'
}

/**
 * The nearest folder at or above `dir` that is gone and whose class is
 * remembered, or `null`.
 *
 * @param {{ stateDir: string, dir: string }} args
 * @returns {{ dir: string, class: UsageClass } | null}
 */
export function goneFolderOf({ stateDir, dir }) {
  const { entries } = createFolderMemory({ filePath: folderMemoryPath(stateDir) }).read()
  for (const spelling of canonicalSpellings(dir)) {
    for (let at = spelling; ; at = path.dirname(at)) {
      const entry = entries.get(at)
      if (entry && entry.class !== 'full' && askFolder(at) === 'gone') return { dir: at, class: entry.class }
      if (path.dirname(at) === at) break
    }
  }
  return null
}

/**
 * Forget the class of `dir` at once, because a person took it back. Every
 * entry that denotes the same folder goes. One that holds a marker stays: the
 * marker still decides, and would be remembered again.
 *
 * A line is written for each spelling of the folder, also when nothing was
 * remembered or the file says it already, so that a class another process
 * still has to write finds it and is dropped.
 *
 * Only an explicit sync is a `word`, which answers for a damaged line too: that
 * command says how far it reaches.
 *
 * @ref LLP 0655#forget [implements]: a person is enough, nothing waits
 * @ref LLP 0655#unreadable [implements]: taking a class back is no answer to what a damaged line said
 * @param {{ stateDir: string, dir: string, word?: boolean }} args
 * @returns {{ filePath: string, kept: UsageClass | null, failed: boolean, gone: boolean, damage: FolderMemoryState['damage'] }} `kept` is the class that still counts once the folder is gone, because the line could not be written; `failed` says that a line could not be written, also where no class is known
 */
export function forgetFolder({ stateDir, dir, word = false }) {
  let failed = false
  const memory = createFolderMemory({ filePath: folderMemoryPath(stateDir), onWriteFailed: () => { failed = true } })
  const spellings = canonicalSpellings(dir)
  const { entries, damage } = memory.read()
  const same = [...entries]
    .filter(([known, entry]) => entry.class !== 'full' && canonicalSpellings(known).some((spelling) => spellings.includes(spelling)))
    .map(([known]) => known)
  /** @type {UsageClass | null} */
  let kept = null
  for (const known of new Set([...same, ...spellings])) {
    const answer = askFolder(known)
    if (answer === 'marked' || memory.set(known, 'full', word ? { said: true, gone: answer === 'gone' } : { always: true })) continue
    const still = memory.get(known)?.class ?? 'full'
    if (still !== 'full') kept = still
    else if (damage) kept ??= 'local-only'
  }
  return { filePath: memory.filePath, kept, failed, gone: askFolder(spellings[0]) === 'gone', damage }
}

/** How many folders the pass below resolves between two writes. */
const PASS_BATCH = 500

/**
 * Resolve the folders in the cache once, so a marked folder that nobody
 * visits any more is remembered too. What was found is written after every
 * batch, and also when the pass stops or a folder fails: the next start may
 * come after the folder was deleted. Only the line that says the pass is done
 * waits for a pass in which every folder answered, and every marker and the
 * memory itself could be read all the time.
 *
 * Gives way to other work, and looks whether to stop, after every folder.
 *
 * @ref LLP 0655#once [implements]: the folders in the cache are resolved one time, and one that fails costs the others nothing
 * @param {object} args
 * @param {string} args.stateDir
 * @param {() => Promise<ReadonlyArray<string>>} args.recordedFolders
 * @param {(folderMemory: FolderMemory) => Pick<UsagePolicyResolver, 'resolve'>} args.createResolver a resolver that remembers in the memory it is given
 * @param {() => boolean} [args.stopped]
 * @param {FolderMemoryFs} [args.fs]
 * @returns {Promise<number | null>} folders resolved, or `null` when it was done before
 */
export async function rememberRecordedFolders({ stateDir, recordedFolders, createResolver, stopped = () => false, fs }) {
  const memory = createFolderMemory({ filePath: folderMemoryPath(stateDir), fs, hold: true })
  if (memory.read().seeded) return null
  const folders = await recordedFolders()
  const resolver = createResolver(memory)
  /** @type {unknown} */
  let failure
  let resolved = 0
  while (resolved < folders.length && !stopped()) {
    const folder = folders[resolved++]
    try {
      if (path.isAbsolute(folder)) resolver.resolve(folder)
    } catch (err) {
      failure ??= err
    }
    if (resolved % PASS_BATCH === 0 && !memory.settle(false)) break
    await new Promise((resolve) => setImmediate(resolve))
  }
  if (memory.unread) failure ??= new Error('a marker or the memory could not be read')
  if (resolved < folders.length) failure ??= new Error('stopped before every folder was resolved')
  if (!memory.settle(!failure)) failure ??= new Error('could not write the memory of marked folders')
  if (failure) throw failure
  return resolved
}
