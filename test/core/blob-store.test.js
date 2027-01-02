// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'

import { compareStrings } from '../../src/core/util/compare_strings.js'

import {
  collectStream,
  createLocalFsBlobStore,
  resolveExportsBaseDir,
} from '../../hypaware-core/plugins-workspace/local-fs/src/blob-store.js'

/**
 * @import { TestContext } from 'node:test'
 * @import { BlobStore } from '../../hypaware-plugin-kernel-types.js'
 */

/**
 * @returns {Promise<string>}
 */
async function makeTempBase() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'blobstore-test-'))
}

test('resolveExportsBaseDir prefers explicit pluginConfig.exports_dir', () => {
  const resolved = resolveExportsBaseDir({
    pluginConfig: { exports_dir: '/tmp/custom-exports' },
    env: { HYP_HOME: '/tmp/hyp-home' },
  })
  assert.equal(resolved, '/tmp/custom-exports')
})

test('resolveExportsBaseDir falls back to HYP_HOME', () => {
  const resolved = resolveExportsBaseDir({
    env: { HYP_HOME: '/tmp/hyp-home' },
  })
  // Joined, not a literal: the resolver builds with path.join, which spells
  // the separators the host's way on win32.
  assert.equal(resolved, path.join('/tmp/hyp-home', 'exports'))
})

test('resolveExportsBaseDir falls back to homedir/.hyp when HYP_HOME unset', () => {
  const resolved = resolveExportsBaseDir({ env: {} })
  assert.equal(resolved, path.join(os.homedir(), '.hyp', 'exports'))
})

test('local-fs BlobStore puts and gets bytes by key', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    const payload = new TextEncoder().encode('hello world')
    const result = await store.putObject({ key: 'datasets/foo/bar.bin', body: payload })
    assert.equal(result.key, 'datasets/foo/bar.bin')

    const got = await store.getObject({ key: 'datasets/foo/bar.bin' })
    assert.ok(got, 'getObject should resolve when the key exists')
    assert.equal(got.contentLength, payload.byteLength)
    const bytes = await collectStream(got.body)
    assert.deepEqual(Array.from(bytes), Array.from(payload))
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore serves byte ranges from the opened file', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await store.putObject({ key: 'data', body: Buffer.from('0123456789') })
    for (const [range, expected, contentRange] of [
      ['bytes=0-0', '0', 'bytes 0-0/10'],
      ['bytes=9-9', '9', 'bytes 9-9/10'],
      ['bytes=0-9', '0123456789', 'bytes 0-9/10'],
      ['bytes=0-', '0123456789', 'bytes 0-9/10'],
      ['bytes=2-4', '234', 'bytes 2-4/10'],
      ['bytes=-3', '789', 'bytes 7-9/10'],
      ['bytes=8-', '89', 'bytes 8-9/10'],
      ['bytes=8-99', '89', 'bytes 8-9/10'],
      ['bytes=-99', '0123456789', 'bytes 0-9/10'],
    ]) {
      const got = await store.getObject({ key: 'data', range })
      assert.ok(got)
      assert.equal(got.contentRange, contentRange)
      assert.equal(got.contentLength, expected.length)
      assert.equal(Buffer.from(await collectStream(got.body)).toString(), expected)
    }
    for (const range of [
      'bytes=-', 'bytes=1-2,4-5', 'bytes=10-', 'bytes=10-10', 'bytes=5-2', 'bytes=-0',
      'BYTES=0-1', 'bytes= 0-1', 'bytes=+0-1', 'bytes=1e1-', 'bytes 0-1', '',
      'bytes=0-9007199254740992', 'bytes=9007199254740992-',
    ]) {
      await assert.rejects(store.getObject({ key: 'data', range }), /range/i)
    }
    assert.equal(await store.getObject({ key: 'missing', range: 'bytes=-8' }), null)
    await store.putObject({ key: 'empty', body: new Uint8Array() })
    for (const [key, range] of [['empty', 'bytes=-8'], ['data', 'bytes=10-'], ['data', 'bytes=-0']]) {
      await assert.rejects(store.getObject({ key, range }),
        { code: 'InvalidRange', errorKind: 'blob_range_unsatisfiable' })
    }
    const held = await store.getObject({ key: 'data', range: 'bytes=2-4' })
    assert.ok(held)
    await fs.unlink(path.join(base, 'data'))
    assert.equal(Buffer.from(await collectStream(held.body)).toString(), '234')
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore getObject returns null for missing keys', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    const got = await store.getObject({ key: 'missing/file.bin' })
    assert.equal(got, null)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs lists fresh direct file names without walking or statting files', async t => {
  const baseDir = await makeTempBase()
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))
  const store = createLocalFsBlobStore({ baseDir })
  const { listObjectNames } = store
  assert.ok(listObjectNames)
  const input = { prefix: 'metadata/' }
  assert.deepEqual(await listObjectNames(input), [])
  await assert.rejects(listObjectNames({ prefix: '../outside/' }), /escapes/)
  await assert.rejects(listObjectNames({ prefix: 'a\\b' }), /backslash/)
  for (const key of ['metadata/z', 'metadata/sub/b', 'metadata/a']) {
    await store.putObject({ key, body: Buffer.alloc(0) })
  }
  if (process.platform !== 'win32') {
    await fs.symlink('a', path.join(baseDir, 'metadata/link'))
  }
  await assert.rejects(listObjectNames({ prefix: 'metadata/a' }), { code: 'ENOTDIR' })
  const stat = t.mock.method(fs, 'stat')
  const read = t.mock.method(fs, 'readdir')
  assert.deepEqual(await listObjectNames(input), ['a', 'z'])
  assert.equal(read.mock.callCount(), 1)
  assert.equal(stat.mock.callCount(), 0)
})

test('local-fs BlobStore lists objects under a prefix in deterministic order', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    // Insert in a deliberately unsorted order so the listing's sort
    // contract is observable.
    await store.putObject({ key: 'metrics/2025-01-02/file-b.bin', body: new Uint8Array([1, 2]) })
    await store.putObject({ key: 'metrics/2025-01-01/file-a.bin', body: new Uint8Array([3, 4, 5]) })
    await store.putObject({ key: 'logs/2025-01-01/file-x.bin', body: new Uint8Array([6]) })

    /** @type {Array<{ key: string, size: number }>} */
    const seen = []
    for await (const entry of store.listObjects({ prefix: 'metrics/' })) {
      seen.push({ key: entry.key, size: entry.size })
    }
    assert.deepEqual(
      seen,
      [
        { key: 'metrics/2025-01-01/file-a.bin', size: 3 },
        { key: 'metrics/2025-01-02/file-b.bin', size: 2 },
      ],
    )
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore listObjects with empty prefix returns all entries', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await store.putObject({ key: 'a/one.bin', body: new Uint8Array([1]) })
    await store.putObject({ key: 'b/two.bin', body: new Uint8Array([2]) })
    const keys = []
    for await (const entry of store.listObjects({ prefix: '' })) keys.push(entry.key)
    assert.deepEqual(keys.sort(), ['a/one.bin', 'b/two.bin'])
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore deleteObject removes the key and is idempotent', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await store.putObject({ key: 'a/one.bin', body: new Uint8Array([1]) })
    const got = await store.getObject({ key: 'a/one.bin' })
    assert.ok(got)
    // Drain the body so the held FileHandle is released; tests that
    // discard the body would leak a handle into the next iteration.
    await collectStream(got.body)
    assert.ok(store.deleteObject)
    await store.deleteObject({ key: 'a/one.bin' })
    assert.equal(await store.getObject({ key: 'a/one.bin' }), null)
    // Idempotent: deleting a missing key is not an error.
    await store.deleteObject({ key: 'a/one.bin' })
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore getObject body survives a concurrent unlink', async () => {
  // Regression: the pre-fix impl used createReadStream(path), which
  // opens the underlying file asynchronously. A consumer that called
  // getObject and then deleted the file before consuming the body
  // raced the lazy open and produced an unhandled ENOENT in the
  // stream's error event. Holding a FileHandle inside getObject means
  // the open is settled before getObject returns and the unlink is
  // benign. Use a sync unlink so the race window is forced on every
  // platform (Linux exposed it under CI but macOS scheduling hid it).
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await store.putObject({ key: 'race/key.bin', body: new Uint8Array([1, 2, 3]) })
    const got = await store.getObject({ key: 'race/key.bin' })
    assert.ok(got, 'getObject must return a result for an existing key')
    unlinkSync(path.join(base, 'race', 'key.bin'))
    const bytes = await collectStream(got.body)
    assert.deepEqual(Array.from(bytes), [1, 2, 3])
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore putObject honours ifNoneMatch="*" by failing on existing keys', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await store.putObject({ key: 'iceberg/metadata/v1.json', body: new Uint8Array([0xfa]) })
    await assert.rejects(
      () =>
        store.putObject({
          key: 'iceberg/metadata/v1.json',
          body: new Uint8Array([0xfb]),
          ifNoneMatch: '*',
        }),
      (err) => {
        // Stable errorKind keeps the iceberg adapter's translation from
        // depending on the local-fs error MESSAGE.
        assert.equal(/** @type {any} */ (err).errorKind, 'blob_precondition_failed')
        assert.match(/** @type {any} */ (err).message, /precondition failed/i)
        return true
      },
    )
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore ifNoneMatch="*" succeeds when the key is new', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    const result = await store.putObject({
      key: 'iceberg/metadata/v3.json',
      body: new Uint8Array([1, 2, 3]),
      ifNoneMatch: '*',
    })
    assert.equal(result.key, 'iceberg/metadata/v3.json')
    const got = await store.getObject({ key: 'iceberg/metadata/v3.json' })
    assert.ok(got)
    // Drain the body so the held FileHandle is released, same discipline as
    // the delete test above. Node 26 turns a FileHandle closed by the garbage
    // collector into a hard error rather than a deprecation warning, so a
    // discarded body fails the whole file rather than leaking quietly.
    await collectStream(got.body)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

// The same rules hold on a disk with hard links and on one without, such as exFAT.
// @ref LLP 0658#whole-object [tests]
for (const links of [true, false]) {
  const disk = links ? 'with hard links' : 'without hard links'

  test(`local-fs BlobStore ifNoneMatch="*" ${disk}: a write that fails leaves nothing, and the next one succeeds`, async (t) => {
    const base = await makeTempBase()
    try {
      if (!links) noHardLinks(t)
      const store = createLocalFsBlobStore({ baseDir: base })
      const open = fs.open
      let failed = 0
      const full = t.mock.method(fs, 'open', async (/** @type {[string, string, number]} */ ...args) => {
        const handle = await open(...args)
        // The staged file has room, so without hard links the write under the name itself is the one that fails.
        if (links || !args[0].endsWith('.tmp')) {
          handle.writeFile = async () => {
            failed += 1
            throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
          }
        }
        return handle
      })
      const put = () => store.putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from('{}'), ifNoneMatch: '*' })
      await assert.rejects(put, { code: 'ENOSPC' })
      assert.equal(failed, 1)
      assert.deepEqual(await fs.readdir(path.join(base, 'metadata')), [])
      full.mock.restore()
      await put()
      assert.deepEqual(await fs.readdir(path.join(base, 'metadata')), ['v2.metadata.json'])
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  test(`local-fs BlobStore ifNoneMatch="*" ${disk}: of several writers at once one wins, with its own content`, async (t) => {
    const base = await makeTempBase()
    try {
      if (!links) noHardLinks(t)
      const store = createLocalFsBlobStore({ baseDir: base })
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => store.putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from(`writer ${i}`), ifNoneMatch: '*' })),
      )
      const won = results.flatMap((r, i) => r.status === 'fulfilled' ? [i] : [])
      assert.equal(won.length, 1)
      for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.errorKind, 'blob_precondition_failed')
      assert.deepEqual(await fs.readdir(path.join(base, 'metadata')), ['v2.metadata.json'])
      assert.equal(await fs.readFile(path.join(base, 'metadata/v2.metadata.json'), 'utf8'), `writer ${won[0]}`)
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })
}

test('local-fs BlobStore ifNoneMatch="*" without hard links: the second file is gone before the write, which does not sync', async (t) => {
  const base = await makeTempBase()
  try {
    noHardLinks(t)
    const store = createLocalFsBlobStore({ baseDir: base })
    const open = fs.open
    /** @type {string[][]} */
    const inFolder = []
    t.mock.method(fs, 'open', async (/** @type {[string, string, number]} */ ...args) => {
      const handle = await open(...args)
      if (!args[0].endsWith('.tmp')) {
        inFolder.push(await fs.readdir(path.dirname(args[0])))
        handle.sync = async () => { throw Object.assign(new Error('input/output error, fsync'), { code: 'EIO' }) }
      }
      return handle
    })
    await store.putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from('{}'), ifNoneMatch: '*' })
    assert.deepEqual(inFolder, [['v2.metadata.json']])
    assert.equal(await fs.readFile(path.join(base, 'metadata/v2.metadata.json'), 'utf8'), '{}')
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore ifNoneMatch="*": only a disk without hard links gets the direct write', async (t) => {
  for (const [code, direct] of /** @type {const} */ ([['EPERM', true], ['ENOSYS', true], ['ENOTSUP', true], ['EISDIR', true], ['EIO', false], ['EACCES', false]])) {
    const base = await makeTempBase()
    try {
      noHardLinks(t, code)
      const store = createLocalFsBlobStore({ baseDir: base })
      const put = store.putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from('{}'), ifNoneMatch: '*' })
      if (direct) await put
      else await assert.rejects(put, { code })
      assert.deepEqual(await fs.readdir(path.join(base, 'metadata')), direct ? ['v2.metadata.json'] : [])
    } finally {
      t.mock.restoreAll()
      await fs.rm(base, { recursive: true, force: true })
    }
  }
})

test('local-fs BlobStore ifNoneMatch="*" takes a name as long as the disk allows', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    const key = `metadata/${'n'.repeat(220)}.json`
    await store.putObject({ key, body: Buffer.from('{}'), ifNoneMatch: '*' })
    assert.deepEqual(await fs.readdir(path.join(base, 'metadata')), [path.basename(key)])
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore ifNoneMatch="*": a link that was made but is reported as failed counts as written', async (t) => {
  // link(2), BUGS: on NFS the server can make the link and be gone before it says so.
  for (const code of ['EIO', 'EEXIST']) {
    const base = await makeTempBase()
    try {
      const store = createLocalFsBlobStore({ baseDir: base })
      const link = fs.link
      const lost = t.mock.method(fs, 'link', async (/** @type {[string, string]} */ ...args) => {
        await link(...args)
        throw Object.assign(new Error('the answer was lost'), { code })
      })
      await store.putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from('{}'), ifNoneMatch: '*' })
      lost.mock.restore()
      assert.deepEqual(await fs.readdir(path.join(base, 'metadata')), ['v2.metadata.json'])
      assert.equal(await fs.readFile(path.join(base, 'metadata/v2.metadata.json'), 'utf8'), '{}')
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  }
})

test('local-fs BlobStore lists a folder while another write takes its second file away', async (t) => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await store.putObject({ key: 'metadata/v1.metadata.json', body: Buffer.from('{}') })
    const staged = path.join(base, 'metadata', 'v2.metadata.json.made-up.tmp')
    await fs.writeFile(staged, '')
    const stat = fs.stat
    t.mock.method(fs, 'stat', async (/** @type {[string]} */ ...args) => {
      await fs.rm(staged, { force: true })
      return stat(...args)
    })
    const keys = []
    for await (const entry of store.listObjects({ prefix: 'metadata/' })) keys.push(entry.key)
    assert.deepEqual(keys, ['metadata/v1.metadata.json'])
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore ifNoneMatch="*": a process killed in the write leaves the name free', async () => {
  const base = await makeTempBase()
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { writeSync } from 'node:fs'
      import fs from 'node:fs/promises'
      const { createLocalFsBlobStore } = await import(${JSON.stringify(new URL('../../hypaware-core/plugins-workspace/local-fs/src/blob-store.js', import.meta.url).href)})
      const open = fs.open
      fs.open = async (...args) => {
        const handle = await open(...args)
        handle.writeFile = async () => { writeSync(1, 'writing'); process.kill(process.pid, 'SIGKILL') }
        return handle
      }
      await createLocalFsBlobStore({ baseDir: process.argv[1] }).putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from('{}'), ifNoneMatch: '*' })
      console.log('survived')
    `, base], { encoding: 'utf8' })
    assert.equal(child.stdout, 'writing', child.stderr)
    const store = createLocalFsBlobStore({ baseDir: base })
    assert.equal(await store.getObject({ key: 'metadata/v2.metadata.json' }), null)
    await store.putObject({ key: 'metadata/v2.metadata.json', body: Buffer.from('{}'), ifNoneMatch: '*' })
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore rejects keys that escape the configured root', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    await assert.rejects(
      () => store.putObject({ key: '../escape.bin', body: new Uint8Array([1]) }),
      /escapes the blob-store root/,
    )
    await assert.rejects(
      () => store.putObject({ key: '/abs/path.bin', body: new Uint8Array([1]) }),
      /escapes the blob-store root/,
    )
    await assert.rejects(
      () => store.putObject({ key: 'mixed/../../../escape.bin', body: new Uint8Array([1]) }),
      /escapes the blob-store root/,
    )
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('local-fs BlobStore accepts a Readable stream as body', async () => {
  const base = await makeTempBase()
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    const stream = Readable.from([Buffer.from('chunk-one-'), Buffer.from('chunk-two')])
    await store.putObject({ key: 'streamed/file.bin', body: stream })
    const got = await store.getObject({ key: 'streamed/file.bin' })
    assert.ok(got)
    const bytes = await collectStream(got.body)
    assert.equal(Buffer.from(bytes).toString('utf8'), 'chunk-one-chunk-two')
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

/** @param {TestContext} t @param {string} [code] */
function noHardLinks(t, code = 'EPERM') {
  t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('link failed'), { code })
  })
}

/**
 * Build a minimal in-memory `BlobStore` fixture used to exercise the
 * BlobStore contract from the consumer side (e.g. a future
 * format-iceberg plugin). The fixture is intentionally simple (a Map
 * keyed by object key), but honours every contract bit the surface
 * needs: kind, ordering, prefix filtering, ifNoneMatch, return shape.
 *
 * @returns {BlobStore}
 */
function createInMemoryBlobStore() {
  /** @type {Map<string, { bytes: Uint8Array, lastModified: Date }>} */
  const objects = new Map()
  return {
    kind: 'memory',
    async putObject(input) {
      if (input.ifNoneMatch === '*' && objects.has(input.key)) {
        const err = /** @type {Error & { errorKind?: string }} */ (
          new Error(`memory blob-store: precondition failed at '${input.key}'`)
        )
        err.errorKind = 'blob_precondition_failed'
        throw err
      }
      const bytes = input.body instanceof Uint8Array ? input.body : await drain(input.body)
      objects.set(input.key, { bytes, lastModified: new Date() })
      return { key: input.key }
    },
    async getObject(input) {
      const obj = objects.get(input.key)
      if (!obj) return null
      return { body: Readable.from([obj.bytes]), contentLength: obj.bytes.byteLength }
    },
    listObjects(input) {
      const prefix = input.prefix
      return {
        async *[Symbol.asyncIterator]() {
          const entries = Array.from(objects.entries())
            .filter(([k]) => prefix.length === 0 || k.startsWith(prefix))
            .sort((a, b) => compareStrings(a[0], b[0]))
          for (const [key, { bytes, lastModified }] of entries) {
            yield { key, size: bytes.byteLength, lastModified }
          }
        },
      }
    },
    async deleteObject(input) {
      objects.delete(input.key)
    },
  }
}

/**
 * @param {NodeJS.ReadableStream | Uint8Array} body
 */
async function drain(body) {
  if (body instanceof Uint8Array) return body
  /** @type {Uint8Array[]} */
  const chunks = []
  for await (const chunk of /** @type {NodeJS.ReadableStream} */ (body)) {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
    else chunks.push(chunk)
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
}

test('the in-memory BlobStore double lists keys in byte order, the way a bucket does', async () => {
  // This double stands in for S3 everywhere a test needs a BlobStore without
  // one, so its listing order is part of what it stands for: a test that
  // passes here because the double sorted the way the host collates would be
  // a test about the box it ran on.
  //
  // Four keys chosen so byte order and collation disagree twice over, on the
  // two pairs `compare-strings.test.js` names: the characters put `B` before
  // `a` and `-` before `_`, and every collation probed (`en-US`, `de-DE`,
  // `lt-LT`, `az`, `tr-TR`) reverses both. So this listing tells a
  // byte-ordered double from a collated one on any box with ICU data, which is
  // the fidelity no assertion in the tree made when the doubles moved to
  // `compareStrings` (#1148 item 3). A bucket really does answer in this
  // order: for a general-purpose bucket S3 returns keys sorted by UTF-8 byte
  // value, and for these keys that is the same as UTF-16 code unit order.
  const store = createInMemoryBlobStore()
  for (const key of ['ds/x_1.parquet', 'ds/a.parquet', 'ds/x-1.parquet', 'ds/B.parquet']) {
    await store.putObject({ key, body: new Uint8Array([1]) })
  }
  const seen = []
  for await (const entry of store.listObjects({ prefix: 'ds/' })) seen.push(entry.key)
  assert.deepEqual(seen, ['ds/B.parquet', 'ds/a.parquet', 'ds/x-1.parquet', 'ds/x_1.parquet'])
})

test('in-memory BlobStore satisfies the BlobStore contract end-to-end', async () => {
  const store = createInMemoryBlobStore()
  assert.equal(store.kind, 'memory')

  await store.putObject({ key: 'a/1', body: new Uint8Array([1]) })
  await store.putObject({ key: 'a/2', body: new Uint8Array([2, 2]) })
  await store.putObject({ key: 'b/1', body: new Uint8Array([3, 3, 3]) })

  const found = []
  for await (const entry of store.listObjects({ prefix: 'a/' })) found.push(entry.key)
  assert.deepEqual(found, ['a/1', 'a/2'])

  const got = await store.getObject({ key: 'a/2' })
  assert.ok(got)
  const bytes = await collectStream(got.body)
  assert.deepEqual(Array.from(bytes), [2, 2])

  assert.ok(store.deleteObject)
  await store.deleteObject({ key: 'a/1' })
  const found2 = []
  for await (const entry of store.listObjects({ prefix: 'a/' })) found2.push(entry.key)
  assert.deepEqual(found2, ['a/2'])

  await assert.rejects(
    () => store.putObject({ key: 'a/2', body: new Uint8Array([9]), ifNoneMatch: '*' }),
    /precondition failed/i,
  )
})

test('local-fs blob store writes owner-only objects whatever the umask (LLP 0569)', { skip: process.platform === 'win32' && 'no POSIX mode bits on win32' }, async () => {
  const base = await makeTempBase()
  const previous = process.umask(0o000)
  try {
    const store = createLocalFsBlobStore({ baseDir: base })
    const payload = new TextEncoder().encode('synthetic')
    await store.putObject({ key: 'datasets/foo/plain.bin', body: payload })
    await store.putObject({ key: 'datasets/foo/once.bin', body: payload, ifNoneMatch: '*' })
    /** @param {string} p */
    const modeOf = async (p) => (await fs.stat(p)).mode & 0o777
    assert.equal(await modeOf(path.join(base, 'datasets')), 0o700)
    assert.equal(await modeOf(path.join(base, 'datasets', 'foo')), 0o700)
    assert.equal(await modeOf(path.join(base, 'datasets', 'foo', 'plain.bin')), 0o600)
    assert.equal(await modeOf(path.join(base, 'datasets', 'foo', 'once.bin')), 0o600)
  } finally {
    process.umask(previous)
    await fs.rm(base, { recursive: true, force: true })
  }
})
