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
 * reports it. These tests inject that failure (the bytes never land, and the
 * file's `fsync` answers ENOSPC). They do not fill a real disk.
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
  const realFsync = fs.fsyncSync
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
  fs.fsyncSync = (fd) => {
    if (fds.has(fd)) {
      const err = /** @type {NodeJS.ErrnoException} */ (new Error('ENOSPC: no space left on device, fsync'))
      err.code = 'ENOSPC'
      throw err
    }
    return realFsync(fd)
  }
  // A closed descriptor's number is reused by the next open, so forget it.
  fs.closeSync = (fd) => {
    fds.delete(fd)
    return realClose(fd)
  }
  return {
    restore() {
      fs.openSync = realOpen
      fs.writeSync = realWrite
      fs.fsyncSync = realFsync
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

test('the version hint never moves onto an empty or unparseable metadata file (#3243)', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const table = path.join(dir, 'events')
  await appendRowsToTable(table, columns, [{ id: 1 }])
  const before = hintTarget(table)
  const next = Number(before.version) + 1
  const metadataDir = path.join(table, 'metadata')
  const newWriter = await localWriterFactory()
  const hintUrl = pathToFileURL(path.join(metadataDir, 'version-hint.text')).href

  for (const broken of ['', '{"format-ver']) {
    fs.writeFileSync(path.join(metadataDir, `v${next}.metadata.json`), broken)
    const hint = newWriter(hintUrl)
    hint.appendBytes(new TextEncoder().encode(String(next)))
    await assert.rejects(async () => hint.finish(), /refusing to point version-hint\.text/)
    assert.equal(hintTarget(table).version, before.version, `the hint stays put over ${JSON.stringify(broken)}`)
  }
  const stranded = fs.readdirSync(metadataDir).filter((name) => name.includes('.tmp.'))
  assert.deepEqual(stranded, [], 'a refused hint leaves no staged file')

  await fsp.rm(dir, { recursive: true, force: true })
})

test('a publish syncs the file before it is named, then its directory', async () => {
  const dir = await tempDir('hyp-iceberg-durable-')
  const newWriter = await localWriterFactory()
  const target = path.join(dir, 'metadata', 'v1.metadata.json')

  const realOpen = fs.openSync
  const realFsync = fs.fsyncSync
  const realLink = fs.linkSync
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
    fs.fsyncSync = (fd) => {
      const name = opened.get(/** @type {number} */ (fd)) ?? ''
      order.push(name === path.dirname(target) ? 'fsync:dir' : name.includes('.tmp.') ? 'fsync:staged' : `fsync:${name}`)
      return realFsync(fd)
    }
    fs.linkSync = (from, to) => {
      order.push('link')
      return realLink(from, to)
    }
    const writer = newWriter(pathToFileURL(target).href, { ifNoneMatch: '*' })
    writer.appendBytes(new TextEncoder().encode('{"format-version":2}'))
    await writer.finish()
  } finally {
    fs.openSync = realOpen
    fs.fsyncSync = realFsync
    fs.linkSync = realLink
  }

  // Windows has no directory sync (fsyncDirectorySync is a no-op there).
  const expected = process.platform === 'win32' ? ['fsync:staged', 'link'] : ['fsync:staged', 'link', 'fsync:dir']
  assert.deepEqual(order, expected)

  await fsp.rm(dir, { recursive: true, force: true })
})
