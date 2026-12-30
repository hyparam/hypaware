// @ts-check

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { compareStrings } from 'hypaware/core/util'

/**
 * @import { BlobStore, DeleteObjectInput, GetObjectInput, GetObjectResult, ListObjectResult, ListObjectsInput, PutObjectInput, PutObjectResult } from '../../../../hypaware-plugin-kernel-types.js'
 */

export const BLOB_STORE_KIND = 'local-fs'

/** What `link` answers on a disk without hard links. EISDIR is libuv's name for it on Windows. */
const NO_HARD_LINKS = ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']

/**
 * Create `dest` with its whole content, or fail with EEXIST. The bytes go into
 * a second file, and a hard link then gives them the name. On a disk without
 * hard links (exFAT, some network mounts) they are written under the name itself.
 *
 * @ref LLP 0658#whole-object [implements]: a name that decides a commit appears only with its content
 * @param {string} dest
 * @param {Uint8Array} bytes
 */
async function createObject(dest, bytes) {
  // Readers of a table take no `.tmp`, and the server's cleanup removes it.
  const staged = path.join(path.dirname(dest), `${randomUUID()}.tmp`)
  try {
    await createFile(staged, bytes, { sync: true })
    if (await linkNew(staged, dest)) return
  } finally {
    await fs.rm(staged, { force: true }).catch(() => {})
  }
  // No sync: readers see the name already, and a sync that fails would take it back.
  await createFile(dest, bytes, { sync: false })
}

/**
 * Link `staged` to `dest`. False when the disk has no hard links.
 *
 * @param {string} staged
 * @param {string} dest
 */
async function linkNew(staged, dest) {
  try {
    await fs.link(staged, dest)
    return true
  } catch (err) {
    // On NFS a link that was made can be reported as failed (link(2), BUGS).
    if ((await fs.stat(staged)).nlink > 1) return true
    if (NO_HARD_LINKS.includes(String(/** @type {NodeJS.ErrnoException} */ (err).code))) return false
    throw err
  }
}

/**
 * Write a new file and take it away again when the write fails. `wx` makes sure
 * that the file taken away is the one this call made.
 *
 * @param {string} file
 * @param {Uint8Array} bytes
 * @param {{ sync: boolean }} opts
 */
async function createFile(file, bytes, { sync }) {
  const handle = await fs.open(file, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(bytes)
      if (sync) await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (err) {
    await fs.rm(file, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Resolve the BlobStore base directory at activation time.
 *
 * Precedence:
 *  1. `pluginConfig.exports_dir` (when the user pins it under the
 *     `@hypaware/local-fs` plugin section).
 *  2. `<env.HYP_HOME>/exports`.
 *  3. `<os.homedir()>/.hyp/exports`.
 *
 * The BlobStore's base is intentionally independent of any sink
 * instance's `dir` setting; sink instances configure their own
 * encode-and-write target directly through the sink contribution.
 *
 * @param {{ pluginConfig?: { exports_dir?: unknown }, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {string}
 */
export function resolveExportsBaseDir(opts = {}) {
  const explicit = opts.pluginConfig?.exports_dir
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  const env = opts.env ?? process.env
  const home = typeof env.HYP_HOME === 'string' && env.HYP_HOME.length > 0
    ? env.HYP_HOME
    : path.join(os.homedir(), '.hyp')
  return path.join(home, 'exports')
}

/**
 * Construct a local-filesystem `BlobStore` rooted at `baseDir`. Keys
 * map to relative paths under `baseDir`; the store rejects keys that
 * escape the root via `..` segments, leading slashes, or platform
 * path separators on Windows.
 *
 * @param {{ baseDir: string }} args
 * @returns {BlobStore}
 */
export function createLocalFsBlobStore({ baseDir }) {
  if (typeof baseDir !== 'string' || baseDir.length === 0) {
    throw new Error('createLocalFsBlobStore: baseDir is required')
  }
  const root = path.resolve(baseDir)

  /**
   * @param {string} key
   */
  function resolveSafePath(key) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new Error('local-fs blob-store: key must be a non-empty string')
    }
    // Reject backslashes outright so a Windows-style key cannot land on
    // a POSIX host with an unexpected segmentation interpretation.
    if (key.includes('\\')) {
      throw new Error(`local-fs blob-store: key '${key}' contains a backslash`)
    }
    const normalized = path.posix.normalize(key)
    if (normalized.startsWith('..') || normalized === '..' || normalized.startsWith('/')) {
      throw new Error(`local-fs blob-store: key '${key}' escapes the blob-store root`)
    }
    const resolved = path.resolve(root, normalized)
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error(`local-fs blob-store: key '${key}' escapes the blob-store root`)
    }
    return resolved
  }

  /**
   * @param {PutObjectInput['body']} body
   * @returns {Promise<Uint8Array>}
   */
  async function materializeBody(body) {
    if (body instanceof Uint8Array) return body
    if (body && typeof (/** @type {any} */ (body)).pipe === 'function') {
      /** @type {Uint8Array[]} */
      const chunks = []
      for await (const chunk of /** @type {NodeJS.ReadableStream} */ (body)) {
        if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
        else if (chunk instanceof Uint8Array) chunks.push(chunk)
        else chunks.push(Buffer.from(chunk))
      }
      if (chunks.length === 0) return new Uint8Array(0)
      if (chunks.length === 1) return chunks[0]
      return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    }
    throw new Error('local-fs blob-store: body must be Uint8Array or Readable stream')
  }

  return {
    kind: BLOB_STORE_KIND,

    /**
     * @param {PutObjectInput} input
     * @returns {Promise<PutObjectResult>}
     */
    async putObject(input) {
      const dest = resolveSafePath(input.key)
      const dir = path.dirname(dest)
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      const bytes = await materializeBody(input.body)
      if (input.ifNoneMatch === '*') {
        try {
          await createObject(dest, bytes)
        } catch (err) {
          if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
            const wrapped = /** @type {Error & { errorKind?: string, key?: string }} */ (
              new Error(`local-fs blob-store: precondition failed (object already exists at '${input.key}')`)
            )
            wrapped.errorKind = 'blob_precondition_failed'
            wrapped.key = input.key
            throw wrapped
          }
          throw err
        }
      } else {
        await fs.writeFile(dest, bytes, { mode: 0o600 })
      }
      return { key: input.key }
    },

    /**
     * @param {GetObjectInput} input
     * @returns {Promise<GetObjectResult | null>}
     */
    async getObject(input) {
      const src = resolveSafePath(input.key)
      let handle
      try {
        handle = await fs.open(src, 'r')
      } catch (err) {
        if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return null
        throw err
      }
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) {
          await handle.close()
          return null
        }
        // @ref LLP 0452#range-contract [implements]: local reads honor the same single-range contract as S3 without buffering the file
        const range = input.range === undefined ? undefined : byteRange(input.range, stat.size)
        // Stream off the held FileHandle so the read uses an already-open
        // fd. The lazy `createReadStream(src)` form races a concurrent
        // unlink: the stream's async open can fire after the file is
        // gone, raising an unhandled ENOENT on consumers that discard the
        // body. With a handle the open is settled at await time and the
        // unlink-after-open is benign on POSIX.
        const stream = handle.createReadStream({ autoClose: true, ...range })
        return {
          body: stream,
          contentLength: range ? range.end - range.start + 1 : stat.size,
          ...(range ? { contentRange: `bytes ${range.start}-${range.end}/${stat.size}` } : {}),
        }
      } catch (err) {
        await handle.close().catch(() => {})
        throw err
      }
    },

    async listObjectNames({ prefix }) {
      const dir = prefix === '' ? root : resolveSafePath(prefix)
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return []
        throw err
      }
      const names = []
      for (const entry of entries) {
        if (entry.isFile()) names.push(entry.name)
      }
      // Iceberg picks the first name when multiple files share a version.
      return names.sort(compareStrings)
    },

    /**
     * Walk `baseDir/prefix` and yield every regular file. Listings are
     * not paginated; `continuationToken` is accepted to satisfy the
     * BlobStore signature but is otherwise ignored. Listings are
     * stable-sorted by key so consumers get deterministic order.
     *
     * @param {ListObjectsInput} input
     * @returns {AsyncIterable<ListObjectResult>}
     */
    listObjects(input) {
      const prefix = typeof input.prefix === 'string' ? input.prefix : ''
      // Listing starts at the directory the prefix points into. For an
      // empty prefix we walk the entire root; otherwise we normalize
      // through the same safety check that put/get/delete use.
      const start = prefix.length === 0 ? root : resolveSafePath(prefix)
      return {
        async *[Symbol.asyncIterator]() {
          /** @type {Array<ListObjectResult>} */
          const results = []
          await walk(start)
          results.sort((a, b) => compareStrings(a.key, b.key))
          for (const r of results) yield r

          /**
           * @param {string} dir
           */
          async function walk(dir) {
            let entries
            try {
              entries = await fs.readdir(dir, { withFileTypes: true })
            } catch (err) {
              if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return
              throw err
            }
            for (const entry of entries) {
              const full = path.join(dir, entry.name)
              if (entry.isDirectory()) {
                await walk(full)
                continue
              }
              if (!entry.isFile()) continue
              const stat = await fs.stat(full).catch((err) => {
                // The second file of a write that ended since the readdir.
                if (err.code === 'ENOENT' && full.endsWith('.tmp')) return null
                throw err
              })
              if (!stat) continue
              const rel = path.relative(root, full).split(path.sep).join('/')
              if (prefix.length > 0 && !rel.startsWith(stripTrailingSlash(prefix))) continue
              results.push({
                key: rel,
                size: stat.size,
                lastModified: stat.mtime,
              })
            }
          }
        },
      }
    },

    /**
     * @param {DeleteObjectInput} input
     * @returns {Promise<void>}
     */
    async deleteObject(input) {
      const target = resolveSafePath(input.key)
      try {
        await fs.unlink(target)
      } catch (err) {
        if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return
        throw err
      }
    },
  }
}

/** Resolve one HTTP byte range to the inclusive offsets Node streams use.
 * @param {string} value
 * @param {number} size
 */
function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  const first = match?.[1] ? Number(match[1]) : undefined
  const last = match?.[2] ? Number(match[2]) : undefined
  if (!match || (first === undefined && last === undefined)
    || (first !== undefined && !Number.isSafeInteger(first))
    || (last !== undefined && !Number.isSafeInteger(last))) {
    throw new Error('local-fs blob-store: invalid byte range')
  }
  const start = first ?? Math.max(0, size - /** @type {number} */ (last))
  const end = first === undefined ? size - 1 : Math.min(last ?? size - 1, size - 1)
  if (start >= size || end < start || size === 0) {
    // `blob_range_unsatisfiable` is the token the s3 provider gives a 416,
    // so a ranged reader branches on one kind across both. `code` stays for
    // callers that already match the S3 error name.
    throw Object.assign(new Error('local-fs blob-store: unsatisfiable byte range'), {
      code: 'InvalidRange',
      errorKind: 'blob_range_unsatisfiable',
    })
  }
  return { start, end }
}

/**
 * Drain a `GetObjectResult.body` into a single `Uint8Array`. Tests and
 * smokes use this to assert byte-identity without re-implementing the
 * stream-collect dance.
 *
 * @param {NodeJS.ReadableStream} stream
 * @returns {Promise<Uint8Array>}
 */
export async function collectStream(stream) {
  /** @type {Uint8Array[]} */
  const chunks = []
  const readable = stream instanceof Readable ? stream : Readable.from(stream)
  for await (const chunk of readable) {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
    else if (chunk instanceof Uint8Array) chunks.push(chunk)
    else chunks.push(Buffer.from(chunk))
  }
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
}

/**
 * @param {string} prefix
 */
function stripTrailingSlash(prefix) {
  return prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
}
