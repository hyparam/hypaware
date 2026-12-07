// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { claimPartitionMutation, isPartitionMutationBusy } from '../../src/core/util/mutation_guard.js'

/** @import { TestContext } from 'node:test' */

/**
 * Stage a lock directory holding one entry, so the guard's own `mkdir` hits
 * EEXIST and falls into the inspect-the-holder path, where the injected
 * `readdir` fires. The default entry names a live owner (the test runner).
 *
 * @param {TestContext} t
 * @param {string} [entry]
 */
async function stagedContention(t, entry = `${process.ppid}-${randomUUID()}`) {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hyp-mutation-guard-'))
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10 }))
  const partitionDir = path.join(base, 'datasets', 'ds', 'source=a')
  fs.mkdirSync(path.dirname(partitionDir), { recursive: true })
  const lockDir = path.join(path.dirname(partitionDir), `.${path.basename(partitionDir)}.mutation-lock`)
  fs.mkdirSync(lockDir, { recursive: true })
  if (entry) fs.writeFileSync(path.join(lockDir, entry), '')
  return { partitionDir, lockDir }
}

/**
 * Everything the guard left beside the partition: the lock directory and any
 * staging directory.
 *
 * @param {string} partitionDir
 */
function guardLeftovers(partitionDir) {
  return fs.readdirSync(path.dirname(partitionDir)).filter((name) => name.includes('.mutation-lock'))
}

// On win32, readdir of a lock directory another process is concurrently
// removing reports EPERM (delete-pending) or EBUSY (a handle lingers), not the
// ENOENT POSIX gives. The guard must read all of them as contention - a
// retryable busy refusal - not crash the caller with a raw errno, which is the
// regression that exited a cross-process allocator child with code 1 on win32.
for (const code of ['EPERM', 'EBUSY', 'ENOENT']) {
  test(`claimPartitionMutation treats a ${code} reading the lock directory as busy, not a raw throw`, async (t) => {
    const { partitionDir } = await stagedContention(t)
    t.mock.method(fs, 'readdirSync', () => { throw Object.assign(new Error(`${code}: injected`), { code }) })
    assert.throws(
      () => claimPartitionMutation(partitionDir),
      (err) => isPartitionMutationBusy(err),
      `${code} should surface as a busy refusal`,
    )
  })
}

// The broadening is a filter on known contention codes, not a blanket catch: a
// genuine fault reading the lock still propagates raw, so a real problem is
// never masked as retryable contention.
test('claimPartitionMutation still rethrows a non-contention readdir error raw', async (t) => {
  const { partitionDir } = await stagedContention(t)
  t.mock.method(fs, 'readdirSync', () => { throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }) })
  assert.throws(
    () => claimPartitionMutation(partitionDir),
    (err) => !isPartitionMutationBusy(err) && /** @type {NodeJS.ErrnoException} */ (err).code === 'EIO',
    'a non-contention fault must not be folded into busy',
  )
})

/**
 * Stage a lock left by a dead owner: an entry naming this process's PID that it
 * does not hold, which the guard reads as dead, so the claim reaches the
 * unlink-then-rmdir recovery path.
 *
 * @param {TestContext} t
 */
async function stagedDeadOwner(t) {
  return stagedContention(t, `${process.pid}-${randomUUID()}`)
}

// Recovery that loses its race reads as busy and stops: a competing reclaimer
// took the dead owner's entry (ENOENT), win32 left it delete-pending
// (EPERM/EBUSY), or the directory is not empty at rmdir (ENOTEMPTY). The guard
// never force-removes the lock directory on the way out.
for (const [step, code] of /** @type {const} */ ([
  ['unlinkSync', 'ENOENT'], ['unlinkSync', 'EPERM'], ['unlinkSync', 'EBUSY'], ['rmdirSync', 'ENOTEMPTY'],
])) {
  test(`claimPartitionMutation treats a ${code} from ${step} during dead-owner recovery as busy`, async (t) => {
    const { partitionDir, lockDir } = await stagedDeadOwner(t)
    t.mock.method(fs, step, () => { throw Object.assign(new Error(`${code}: injected`), { code }) })
    assert.throws(
      () => claimPartitionMutation(partitionDir),
      (err) => isPartitionMutationBusy(err),
      `${code} from ${step} should surface as a busy refusal`,
    )
    t.mock.restoreAll()
    assert.ok(fs.existsSync(lockDir), 'a lost recovery must leave the lock directory in place')
  })
}

test('claimPartitionMutation still rethrows a non-contention recovery error raw', async (t) => {
  const { partitionDir } = await stagedDeadOwner(t)
  t.mock.method(fs, 'unlinkSync', () => { throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }) })
  assert.throws(
    () => claimPartitionMutation(partitionDir),
    (err) => !isPartitionMutationBusy(err) && /** @type {NodeJS.ErrnoException} */ (err).code === 'EIO',
    'a non-contention recovery fault must not be folded into busy',
  )
})

test('claimPartitionMutation reclaims a dead owner and takes the guard', async (t) => {
  const { partitionDir, lockDir } = await stagedDeadOwner(t)
  const release = claimPartitionMutation(partitionDir)
  const entries = fs.readdirSync(lockDir)
  assert.equal(entries.length, 1)
  assert.match(entries[0], new RegExp(`^${process.pid}-`))
  release()
  assert.equal(fs.existsSync(lockDir), false)
})

// A hard kill between the two steps of a claim or release leaves the directory
// with no entry, and that used to refuse every later claim until someone
// removed it by hand. Nothing owns an empty lock, so once it is older than the
// grace the next claim takes it.
test('claimPartitionMutation takes an empty lock directory left by a killed process', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, '')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lockDir, old, old)
  const release = claimPartitionMutation(partitionDir)
  assert.match(fs.readdirSync(lockDir).join(), new RegExp(`^${process.pid}-`))
  assert.throws(() => claimPartitionMutation(partitionDir), (err) => isPartitionMutationBusy(err), 'the taken lock is held')
  release()
  assert.deepEqual(guardLeftovers(partitionDir), [])
})

// An empty lock that was just made is a claim or release passing through it:
// an older binary makes the directory and then writes its owner file, and
// taking the directory in between would give the lock two holders.
test('claimPartitionMutation refuses an empty lock directory that was just made', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, '')
  assert.throws(() => claimPartitionMutation(partitionDir), (err) => isPartitionMutationBusy(err))
  assert.deepEqual(guardLeftovers(partitionDir), [path.basename(lockDir)])
})

// win32 refuses a rename onto an existing directory even when it is our own
// empty one, so there the claim removes it and renames into the gap.
test('claimPartitionMutation publishes its owner where the rename will not replace a directory', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, '')
  fs.rmdirSync(lockDir)
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  assert.ok(real)
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', real))
  const renameSync = fs.renameSync
  let refused = false
  t.mock.method(fs, 'renameSync', (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
    if (!refused && to === lockDir) {
      refused = true
      throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' })
    }
    return renameSync(from, to)
  })
  const release = claimPartitionMutation(partitionDir)
  assert.ok(refused)
  assert.equal(fs.readdirSync(lockDir).length, 1)
  release()
  assert.deepEqual(guardLeftovers(partitionDir), [])
})

// A claimant that stalled past the grace had its empty directory taken over.
// Its rename lands on the successor's published owner and must lose.
test('claimPartitionMutation loses when a successor took its empty directory', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, '')
  fs.rmdirSync(lockDir)
  const successor = `${process.ppid}-${randomUUID()}`
  const mkdirSync = fs.mkdirSync
  t.mock.method(fs, 'mkdirSync', (/** @type {fs.PathLike} */ dir, /** @type {any} */ options) => {
    const made = mkdirSync(dir, options)
    if (dir === lockDir) fs.writeFileSync(path.join(lockDir, successor), '')
    return made
  })
  assert.throws(() => claimPartitionMutation(partitionDir), (err) => isPartitionMutationBusy(err))
  assert.deepEqual(fs.readdirSync(lockDir), [successor])
  assert.deepEqual(guardLeftovers(partitionDir), [path.basename(lockDir)])
})

// The owner file is written before the lock name exists, so a refused claim
// has a staging directory to take back: a contended partition must not collect
// one per refusal.
test('claimPartitionMutation leaves nothing behind when it is refused', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t)
  assert.throws(() => claimPartitionMutation(partitionDir), (err) => isPartitionMutationBusy(err))
  assert.deepEqual(guardLeftovers(partitionDir), [path.basename(lockDir)])
})

// A malformed lock still fails closed: only an empty directory is unowned.
test('claimPartitionMutation refuses a lock whose entry names no owner', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, 'not-an-owner')
  assert.throws(() => claimPartitionMutation(partitionDir), (err) => isPartitionMutationBusy(err))
  assert.deepEqual(fs.readdirSync(lockDir), ['not-an-owner'])
})

/**
 * Fail the guard's own claim `mkdir` of the lock directory with `code`, leaving
 * its other mkdirs alone, with `process.platform` set to `platform`.
 *
 * @param {TestContext} t
 * @param {string} code
 * @param {NodeJS.Platform} platform
 */
async function failedClaimMkdir(t, code, platform) {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hyp-mutation-guard-'))
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10 }))
  const partitionDir = path.join(base, 'datasets', 'ds', 'source=a')
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  assert.ok(real)
  Object.defineProperty(process, 'platform', { ...real, value: platform })
  t.after(() => Object.defineProperty(process, 'platform', real))
  const mkdirSync = fs.mkdirSync
  t.mock.method(fs, 'mkdirSync', (/** @type {fs.PathLike} */ dir, /** @type {any} */ options) => {
    if (!String(dir).endsWith('.mutation-lock')) return mkdirSync(dir, options)
    throw Object.assign(new Error(`${code}: injected`), { code })
  })
  return partitionDir
}

// On win32, the claim mkdir of a lock directory another process is removing
// fails EPERM (delete-pending) or ENOENT rather than EEXIST. That is the same
// lost race as the recovery path, so it must surface as busy for the caller's
// bounded retry, not a raw throw that exits a cross-process allocator child
// (the second sighting on #2886).
for (const code of ['EPERM', 'ENOENT', 'EBUSY']) {
  test(`claimPartitionMutation treats a win32 ${code} from the claim mkdir as busy`, async (t) => {
    const partitionDir = await failedClaimMkdir(t, code, 'win32')
    assert.throws(
      () => claimPartitionMutation(partitionDir),
      (err) => isPartitionMutationBusy(err),
      `${code} from the claim mkdir should surface as a busy refusal on win32`,
    )
    t.mock.restoreAll()
    assert.deepEqual(guardLeftovers(partitionDir), [])
  })
}

// POSIX has no delete-pending state, so EPERM from the claim mkdir is a real
// permission fault and stays raw rather than reading as retryable contention.
test('claimPartitionMutation rethrows a POSIX EPERM from the claim mkdir raw', async (t) => {
  const partitionDir = await failedClaimMkdir(t, 'EPERM', 'linux')
  assert.throws(
    () => claimPartitionMutation(partitionDir),
    (err) => !isPartitionMutationBusy(err) && /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM',
    'a POSIX permission fault must not be folded into busy',
  )
})
