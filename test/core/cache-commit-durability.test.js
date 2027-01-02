// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createLocalIcebergIO } from '../../src/core/cache/iceberg/resolver.js'
import { appendRowsToTable, readRowsFromTable } from '../../src/core/cache/iceberg/store.js'

/**
 * @import { WriterOptions } from 'icebird/src/types.js'
 * @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js'
 * @import { AbortableWriter } from '../../src/core/cache/types.js'
 */

/**
 * #3243: a cache commit on a full disk left four zero-byte files and a
 * `version-hint.text` naming the empty `v<N>.metadata.json`, so every later
 * read and write of the table failed with `unsupported format-version:
 * undefined`. On Linux a write that fits the page cache succeeds even when
 * the disk is full; the failure arrives at writeback, and only `fsync`
 * reports it. The first test injects that failure (the bytes never land,
 * and the file's `fsync` answers ENOSPC). The write tests cover the other two
 * ways a write fails: a short count (`writeSync` takes a prefix and succeeds)
 * and an error on the write itself. None of them fills a real disk.
 */

/** @type {ColumnSpec[]} */
const columns = [{ name: 'id', type: 'INT32', nullable: false }]

/**
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function tempDir(prefix) {
  return await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

/** @returns {Promise<(url: string, options?: WriterOptions) => AbortableWriter>} */
async function localWriterFactory() {
  const { resolver } = await createLocalIcebergIO()
  const { writer } = resolver
  if (!writer) throw new Error('the local iceberg resolver must expose a writer')
  return (target, options) => /** @type {AbortableWriter} */ (writer(target, options))
}

/**
 * The metadata `version-hint.text` names, parsed, or the reason it is not.
 *
 * @param {string} table
 * @returns {{ version: string, ok: boolean, reason?: string }}
 */
function hintTarget(table) {
  const version = fs.readFileSync(path.join(table, 'metadata', 'version-hint.text'), 'utf8')
  const target = path.join(table, 'metadata', `v${version}.metadata.json`)
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'))
    return { version, ok: typeof parsed['format-version'] === 'number' }
  } catch (err) {
    return { version, ok: false, reason: `${target} (${fs.statSync(target).size} bytes): ${String(err)}` }
  }
}

/**
 * Lose every byte written to a staged file whose final name matches `doomed`,
 * and answer its `fsync` with ENOSPC: what a delayed-allocation filesystem
 * does when the disk fills between `write` and writeback.
 *
 * @param {RegExp} doomed
 * @returns {{ restore: () => void, hits: () => number }}
 */
function injectLostWriteback(doomed) {
  const realOpen = fs.openSync
  const realWrite = fs.writeSync
  const realFsync = fs.fsync
  const realClose = fs.closeSync
  /** @type {Set<number>} */
  const fds = new Set()
  let hits = 0
  fs.openSync = /** @type {typeof fs.openSync} */ ((/** @type {any[]} */ ...args) => {
    const fd = /** @type {any} */ (realOpen)(...args)
    if (doomed.test(String(args[0]))) fds.add(fd)
    return fd
  })
  fs.writeSync = /** @type {typeof fs.writeSync} */ ((/** @type {any[]} */ ...args) => {
    if (fds.has(args[0])) {
      hits++
      return /** @type {Uint8Array} */ (args[1]).byteLength
    }
    return /** @type {any} */ (realWrite)(...args)
  })
  fs.fsync = /** @type {typeof fs.fsync} */ ((/** @type {number} */ fd, /** @type {fs.NoParamCallback} */ callback) => {
    if (!fds.has(fd)) return realFsync(fd, callback)
    const err = /** @type {NodeJS.ErrnoException} */ (new Error('ENOSPC: no space left on device, fsync'))
    err.code = 'ENOSPC'
    setImmediate(callback, err)
  })
  // A closed descriptor's number is reused by the next open, so forget it.
  fs.closeSync = (fd) => {
    fds.delete(fd)
    return realClose(fd)
  }
  return {
    restore() {
      fs.openSync = realOpen
      fs.writeSync = realWrite
      fs.fsync = realFsync
      fs.closeSync = realClose
    },
    hits: () => hits,
  }
}

test('a metadata write lost at writeback fails the commit and leaves the table readable (#3243)', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const table = path.join(dir, 'events')
  await appendRowsToTable(table, columns, [{ id: 1 }])
  const before = hintTarget(table)
  assert.ok(before.ok, 'the table starts readable')

  const injected = injectLostWriteback(/v\d+\.metadata\.json\.tmp\./)
  /** @type {unknown} */
  let appendError = null
  try {
    await appendRowsToTable(table, columns, [{ id: 2 }])
  } catch (err) {
    appendError = err
  } finally {
    injected.restore()
  }

  assert.ok(injected.hits() > 0, 'the injection reached the metadata write')
  const after = hintTarget(table)
  assert.ok(after.ok, `the hint names a metadata file that parses, not ${after.reason}`)
  assert.equal(after.version, before.version, 'the hint did not move')
  assert.match(String(appendError), /ENOSPC/, 'the failed commit is reported, not swallowed')
  assert.deepEqual((await readRowsFromTable(table)).map((row) => row.id), [1])
  const stranded = fs.readdirSync(path.join(table, 'metadata')).filter((name) => name.includes('.tmp.'))
  assert.deepEqual(stranded, [], 'the staged file is removed')

  await fsp.rm(dir, { recursive: true, force: true })
})

/**
 * Route every `writeSync` on a staged file whose name matches `doomed` through
 * `onWrite`, and track the descriptors opened for it: a descriptor leaves the
 * set when it is closed, so whatever is left at the end leaked.
 *
 * @param {RegExp} doomed
 * @param {(args: any[], realWrite: typeof fs.writeSync, call: number) => number} onWrite
 * @returns {{ restore: () => void, calls: () => number, open: () => number[], flushHits: () => number }}
 */
function injectWrites(doomed, onWrite) {
  const realOpen = fs.openSync
  const realWrite = fs.writeSync
  const realClose = fs.closeSync
  /** @type {Set<number>} */
  const fds = new Set()
  let calls = 0
  let flushHits = 0
  fs.openSync = /** @type {typeof fs.openSync} */ ((/** @type {any[]} */ ...args) => {
    const fd = /** @type {any} */ (realOpen)(...args)
    if (doomed.test(String(args[0]))) fds.add(fd)
    return fd
  })
  fs.writeSync = /** @type {typeof fs.writeSync} */ ((/** @type {any[]} */ ...args) => {
    if (!fds.has(args[0])) return /** @type {any} */ (realWrite)(...args)
    if (/writer\.flush/.test(String(new Error().stack))) flushHits++
    return onWrite(args, realWrite, calls++)
  })
  fs.closeSync = (fd) => {
    fds.delete(fd)
    return realClose(fd)
  }
  return {
    restore() {
      fs.openSync = realOpen
      fs.writeSync = realWrite
      fs.closeSync = realClose
    },
    calls: () => calls,
    open: () => [...fds],
    flushHits: () => flushHits,
  }
}

/**
 * Write at most `limit` bytes of the requested range: a real short write.
 *
 * @param {any[]} args  `writeSync(fd, bytes, offset, length)`
 * @param {typeof fs.writeSync} realWrite
 * @param {number} limit
 */
function writePrefix(args, realWrite, limit) {
  const [fd, bytes, offset = 0, length = bytes.byteLength - offset] = args
  return realWrite(fd, bytes, offset, Math.min(length, limit))
}

/** @param {string} message @param {string} code */
function errno(message, code) {
  const err = /** @type {NodeJS.ErrnoException} */ (new Error(message))
  err.code = code
  return err
}

/** @param {string} table @returns {string[]} */
function metadataVersions(table) {
  return fs.readdirSync(path.join(table, 'metadata')).filter((name) => /^v\d+\.metadata\.json$/.test(name)).sort()
}

/** @param {string} dir @returns {string[]} */
function staged(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.includes('.tmp.'))
  } catch {
    return []
  }
}

const METADATA_STAGE = /v\d+\.metadata\.json\.tmp\./

test('a short metadata write that then completes commits every byte (#3243)', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const table = path.join(dir, 'events')
  await appendRowsToTable(table, columns, [{ id: 1 }])

  const injected = injectWrites(METADATA_STAGE, (args, realWrite, call) =>
    call === 0 ? writePrefix(args, realWrite, 7) : /** @type {any} */ (realWrite)(...args))
  try {
    await appendRowsToTable(table, columns, [{ id: 2 }])
  } finally {
    injected.restore()
  }

  assert.ok(injected.calls() >= 2, 'the short count was followed by a write of the rest')
  assert.deepEqual((await readRowsFromTable(table)).map((row) => row.id).sort(), [1, 2])
  assert.deepEqual(staged(path.join(table, 'metadata')), [])

  await fsp.rm(dir, { recursive: true, force: true })
})

/**
 * Append under an injected metadata write fault, then check that the commit
 * failed cleanly: no new version, no staged file, no descriptor left open, the
 * earlier rows still read, and the next append works.
 *
 * @param {(args: any[], realWrite: typeof fs.writeSync, call: number) => number} onWrite
 * @param {RegExp} expected
 */
async function assertFailedMetadataWrite(onWrite, expected) {
  const dir = await tempDir('hyp-iceberg-durable-')
  const table = path.join(dir, 'events')
  await appendRowsToTable(table, columns, [{ id: 1 }])
  const versionsBefore = metadataVersions(table)

  const injected = injectWrites(METADATA_STAGE, onWrite)
  try {
    await assert.rejects(appendRowsToTable(table, columns, [{ id: 2 }]), expected)
  } finally {
    injected.restore()
  }

  assert.ok(injected.calls() > 0, 'the injection reached the metadata write')
  assert.deepEqual(metadataVersions(table), versionsBefore, 'no new metadata version was published')
  assert.deepEqual(staged(path.join(table, 'metadata')), [], 'the staged file is removed')
  assert.deepEqual(injected.open(), [], 'the staged file descriptor is closed')
  assert.deepEqual((await readRowsFromTable(table)).map((row) => row.id), [1])
  await appendRowsToTable(table, columns, [{ id: 3 }])
  assert.deepEqual((await readRowsFromTable(table)).map((row) => row.id).sort(), [1, 3])

  await fsp.rm(dir, { recursive: true, force: true })
}

test('a short metadata write whose continuation fails publishes nothing (#3243)', async () => {
  // What a file-size limit does: the kernel takes the prefix that fits, then
  // the next write of the rest fails with EFBIG.
  await assertFailedMetadataWrite((args, realWrite, call) => {
    if (call === 0) return writePrefix(args, realWrite, 7)
    throw errno('EFBIG: file too large, write', 'EFBIG')
  }, /EFBIG/)
})

test('a metadata write that makes no progress publishes nothing (#3243)', async () => {
  await assertFailedMetadataWrite(() => 0, /made no progress/)
})

test('a failed data flush closes its descriptor and removes its staged file (#3243)', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const table = path.join(dir, 'events')
  await appendRowsToTable(table, columns, [{ id: 1 }])

  // The first data-file write fails, as on a full disk. It happens in
  // `flush`, which no `finish` follows once the append has failed.
  const injected = injectWrites(/\.parquet\.tmp\./, () => {
    throw errno('ENOSPC: no space left on device, write', 'ENOSPC')
  })
  try {
    await assert.rejects(appendRowsToTable(table, columns, [{ id: 2 }]), /ENOSPC/)
  } finally {
    injected.restore()
  }

  assert.ok(injected.flushHits() > 0, 'the failure happened in flush, not finish')
  assert.deepEqual(injected.open(), [], 'the staged data file descriptor is closed')
  assert.deepEqual(staged(path.join(table, 'data')), [], 'the staged data file is removed')
  assert.deepEqual((await readRowsFromTable(table)).map((row) => row.id), [1])
  await appendRowsToTable(table, columns, [{ id: 3 }])
  assert.deepEqual((await readRowsFromTable(table)).map((row) => row.id).sort(), [1, 3])

  await fsp.rm(dir, { recursive: true, force: true })
})

/**
 * Publish `bytes` at `target` and record the order of syncs, renames and
 * links.
 *
 * @param {string} target
 * @param {WriterOptions | undefined} options
 * @param {string} bytes
 * @returns {Promise<string[]>}
 */
async function publishOrder(target, options, bytes) {
  const newWriter = await localWriterFactory()
  const realOpen = fs.openSync
  const realFsync = fs.fsync
  const realDirFsync = fs.fsyncSync
  const realLink = fs.linkSync
  const realRename = fs.renameSync
  /** @type {Map<number, string>} */
  const opened = new Map()
  /** @type {string[]} */
  const order = []
  try {
    fs.openSync = /** @type {typeof fs.openSync} */ ((/** @type {any[]} */ ...args) => {
      const fd = /** @type {any} */ (realOpen)(...args)
      opened.set(fd, String(args[0]))
      return fd
    })
    const syncName = (/** @type {number} */ fd) => {
      const name = opened.get(fd) ?? ''
      return name === path.dirname(target) ? 'fsync:dir' : name.includes('.tmp.') ? 'fsync:staged' : `fsync:${name}`
    }
    // Noted when it has ended: the publish has to wait for that.
    fs.fsync = /** @type {typeof fs.fsync} */ ((/** @type {number} */ fd, /** @type {fs.NoParamCallback} */ callback) => {
      const name = syncName(fd)
      realFsync(fd, (err) => {
        order.push(name)
        callback(err)
      })
    })
    fs.fsyncSync = (fd) => {
      order.push(syncName(fd))
      return realDirFsync(fd)
    }
    fs.linkSync = (from, to) => {
      order.push('link')
      return realLink(from, to)
    }
    fs.renameSync = (from, to) => {
      order.push('rename')
      return realRename(from, to)
    }
    const writer = newWriter(pathToFileURL(target).href, options)
    writer.appendBytes(new TextEncoder().encode(bytes))
    await writer.finish()
  } finally {
    fs.openSync = realOpen
    fs.fsync = realFsync
    fs.fsyncSync = realDirFsync
    fs.linkSync = realLink
    fs.renameSync = realRename
  }
  return order
}

// Windows has no directory sync (fsyncDirectorySync is a no-op there).
const dirSync = process.platform === 'win32' ? [] : ['fsync:dir']

test('a create-only publish syncs the file, links it, then syncs its directory', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const order = await publishOrder(path.join(dir, 'metadata', 'v1.metadata.json'), { ifNoneMatch: '*' }, '{"format-version":2}')
  assert.deepEqual(order, ['fsync:staged', 'link', ...dirSync])
  await fsp.rm(dir, { recursive: true, force: true })
})

test('an unconditional publish syncs the file, renames it, then syncs its directory', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const order = await publishOrder(path.join(dir, 'metadata', 'snap-1-manifest-list.avro'), undefined, 'avro bytes')
  assert.deepEqual(order, ['fsync:staged', 'rename', ...dirSync])
  await fsp.rm(dir, { recursive: true, force: true })
})

test('the version hint is published by rename with no sync: it is advisory', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const order = await publishOrder(path.join(dir, 'metadata', 'version-hint.text'), undefined, '1')
  assert.deepEqual(order, ['rename'])
  await fsp.rm(dir, { recursive: true, force: true })
})

/**
 * Stop the next staged file's sync until `release` is called. `closed` tells
 * whether its descriptor was closed.
 *
 * @returns {{ started: Promise<void>, release: () => void, closed: () => boolean, restore: () => void }}
 */
function holdSync() {
  const realFsync = fs.fsync
  const realClose = fs.closeSync
  let held = -1
  let closed = false
  let release = () => {}
  /** @type {() => void} */
  let start
  /** @type {Promise<void>} */
  const started = new Promise((resolve) => { start = resolve })
  fs.fsync = /** @type {typeof fs.fsync} */ ((/** @type {number} */ fd, /** @type {fs.NoParamCallback} */ callback) => {
    if (held !== -1) return realFsync(fd, callback)
    held = fd
    release = () => realFsync(fd, callback)
    start()
  })
  fs.closeSync = (fd) => {
    if (fd === held) closed = true
    return realClose(fd)
  }
  return {
    started,
    release: () => release(),
    closed: () => closed,
    restore() {
      fs.fsync = realFsync
      fs.closeSync = realClose
    },
  }
}

test('the event loop runs while a file is synced, and nothing is published before the sync ends', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const target = path.join(dir, 'data', 'one.parquet')
  const writer = (await localWriterFactory())(pathToFileURL(target).href)
  writer.appendBytes(new TextEncoder().encode('all of it'))
  const sync = holdSync()
  try {
    const finished = writer.finish()
    await sync.started
    // This timer fires only when the loop is free.
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(fs.existsSync(target), false)
    sync.release()
    await finished
  } finally {
    sync.restore()
  }
  assert.equal(fs.readFileSync(target, 'utf8'), 'all of it')
  await fsp.rm(dir, { recursive: true, force: true })
})

test('an abort during the sync leaves the descriptor alone until it ends, then removes the staged file', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const target = path.join(dir, 'data', 'one.parquet')
  const writer = (await localWriterFactory())(pathToFileURL(target).href)
  writer.appendBytes(new TextEncoder().encode('bytes'))
  const sync = holdSync()
  try {
    const finished = Promise.resolve(writer.finish())
    await sync.started
    writer.abort?.()
    assert.equal(sync.closed(), false)
    sync.release()
    await assert.rejects(finished, /local iceberg write aborted/)
    assert.equal(sync.closed(), true)
  } finally {
    sync.restore()
  }
  assert.deepEqual(fs.readdirSync(path.join(dir, 'data')), [])
  await fsp.rm(dir, { recursive: true, force: true })
})

test('a version published by another writer during the sync still wins', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const target = path.join(dir, 'metadata', 'v2.metadata.json')
  const newWriter = await localWriterFactory()
  const url = pathToFileURL(target).href
  const first = newWriter(url, { ifNoneMatch: '*' })
  first.appendBytes(new TextEncoder().encode('first'))
  const sync = holdSync()
  try {
    const finished = Promise.resolve(first.finish())
    await sync.started
    const second = newWriter(url, { ifNoneMatch: '*' })
    second.appendBytes(new TextEncoder().encode('second'))
    await second.finish()
    sync.release()
    await assert.rejects(finished, { status: 412 })
  } finally {
    sync.restore()
  }
  assert.equal(fs.readFileSync(target, 'utf8'), 'second')
  assert.deepEqual(staged(path.dirname(target)), [])
  await fsp.rm(dir, { recursive: true, force: true })
})

test('files finished together are opened a few at a time, and one aborted while it waits never is', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const newWriter = await localWriterFactory()
  const realOpen = fs.openSync
  const realClose = fs.closeSync
  /** @type {Set<number>} */
  const open = new Set()
  let most = 0
  let droppedOpened = false
  const targets = Array.from({ length: 40 }, (_, i) => path.join(dir, 'data', `${i}-deletes.puffin`))
  try {
    fs.openSync = /** @type {typeof fs.openSync} */ ((/** @type {any[]} */ ...args) => {
      const fd = /** @type {any} */ (realOpen)(...args)
      if (String(args[0]).includes('.tmp.')) open.add(fd)
      if (String(args[0]).includes('dropped')) droppedOpened = true
      most = Math.max(most, open.size)
      return fd
    })
    fs.closeSync = (fd) => {
      open.delete(fd)
      return realClose(fd)
    }
    const dropped = newWriter(pathToFileURL(path.join(dir, 'data', 'dropped.puffin')).href)
    const finishes = targets.map((target) => {
      const writer = newWriter(pathToFileURL(target).href)
      writer.appendBytes(new TextEncoder().encode(target))
      return writer.finish()
    })
    dropped.appendBytes(new TextEncoder().encode('dropped'))
    const droppedFinish = Promise.resolve(dropped.finish())
    dropped.abort?.()
    await assert.rejects(droppedFinish, /local iceberg write aborted/)
    await Promise.all(finishes)
  } finally {
    fs.openSync = realOpen
    fs.closeSync = realClose
  }
  assert.equal(droppedOpened, false)
  assert.ok(most <= 3, `${most} staged files were open at once`)
  for (const target of targets) assert.equal(fs.readFileSync(target, 'utf8'), target)
  await fsp.rm(dir, { recursive: true, force: true })
})

test('a file whose table is removed while it waits fails, and the directory stays gone', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const newWriter = await localWriterFactory()
  const realFsync = fs.fsync
  /** @type {((err: Error | null) => void)[]} */
  const held = []
  const finish = (/** @type {string} */ name) => {
    const writer = newWriter(pathToFileURL(path.join(dir, name)).href)
    writer.appendBytes(new TextEncoder().encode(name))
    return Promise.resolve(writer.finish())
  }
  try {
    fs.fsync = /** @type {typeof fs.fsync} */ ((/** @type {number} */ _fd, /** @type {(err: Error | null) => void} */ callback) => {
      held.push(callback)
    })
    const [failing, ...others] = ['a', 'b', 'c'].map((name) => finish(path.join('other', name)))
    const late = finish(path.join('events', 'late.puffin'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(held.length, 3)
    fs.rmSync(path.join(dir, 'events'), { recursive: true })

    // The turn of the file that fails goes to the one that waits.
    held[0](errno('ENOSPC: no space left on device, fsync', 'ENOSPC'))
    await assert.rejects(failing, { code: 'ENOSPC' })
    await assert.rejects(late, { code: 'ENOENT' })
    held[1](null)
    held[2](null)
    await Promise.all(others)
  } finally {
    fs.fsync = realFsync
  }
  assert.equal(fs.existsSync(path.join(dir, 'events')), false)
  assert.deepEqual(fs.readdirSync(path.join(dir, 'other')).sort(), ['b', 'c'])
  await fsp.rm(dir, { recursive: true, force: true })
})

test('a close that fails is not repeated, and the staged file goes', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const target = path.join(dir, 'data', 'one.parquet')
  const writer = (await localWriterFactory())(pathToFileURL(target).href)
  writer.appendBytes(new TextEncoder().encode('bytes'))
  const realClose = fs.closeSync
  let closes = 0
  try {
    fs.closeSync = (fd) => {
      closes++
      realClose(fd)
      throw errno('EIO: i/o error, close', 'EIO')
    }
    await assert.rejects(Promise.resolve(writer.finish()), { code: 'EIO' })
  } finally {
    fs.closeSync = realClose
  }
  assert.equal(closes, 1)
  assert.deepEqual(fs.readdirSync(path.join(dir, 'data')), [])
  await fsp.rm(dir, { recursive: true, force: true })
})
