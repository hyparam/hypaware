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
 * Stage a lock directory holding one entry, so the guard's own rename is
 * refused and it falls into the inspect-the-holder path, where the injected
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

// A hard kill between the two steps of the old claim (mkdir, then the owner
// file) or the old release (unlink, then rmdir) left the directory with no
// entry, and that refused every later claim until someone removed it by hand.
// Nothing can own an empty lock now, so the next claim takes it.
test('claimPartitionMutation takes an empty lock directory left by a killed process', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, '')
  const release = claimPartitionMutation(partitionDir)
  assert.match(fs.readdirSync(lockDir).join(), new RegExp(`^${process.pid}-`))
  assert.throws(() => claimPartitionMutation(partitionDir), (err) => isPartitionMutationBusy(err), 'the taken lock is held')
  release()
  assert.deepEqual(guardLeftovers(partitionDir), [])
})

// win32 refuses a rename onto an existing directory even when it is empty, so
// there the claim has to remove the empty directory and try once more.
test('claimPartitionMutation clears an empty lock directory the rename will not replace', async (t) => {
  const { partitionDir, lockDir } = await stagedContention(t, '')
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
 * Fail the guard's own claim rename onto the lock name with `code`, with
 * `process.platform` set to `platform`.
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
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error(`${code}: injected`), { code }) })
  return partitionDir
}

// On win32, the claim rename onto a lock directory another process is removing
// fails EPERM (delete-pending) or ENOENT rather than ENOTEMPTY. That is the same
// lost race as the recovery path, so it must surface as busy for the caller's
// bounded retry, not a raw throw that exits a cross-process allocator child
// (the second sighting on #2886).
for (const code of ['EPERM', 'ENOENT', 'EBUSY']) {
  test(`claimPartitionMutation treats a win32 ${code} from the claim rename as busy`, async (t) => {
    const partitionDir = await failedClaimMkdir(t, code, 'win32')
    assert.throws(
      () => claimPartitionMutation(partitionDir),
      (err) => isPartitionMutationBusy(err),
      `${code} from the claim rename should surface as a busy refusal on win32`,
    )
    t.mock.restoreAll()
    assert.deepEqual(guardLeftovers(partitionDir), [])
  })
}

// POSIX has no delete-pending state, so EPERM from the claim rename is a real
// permission fault and stays raw rather than reading as retryable contention.
test('claimPartitionMutation rethrows a POSIX EPERM from the claim rename raw', async (t) => {
  const partitionDir = await failedClaimMkdir(t, 'EPERM', 'linux')
  assert.throws(
    () => claimPartitionMutation(partitionDir),
    (err) => !isPartitionMutationBusy(err) && /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM',
    'a POSIX permission fault must not be folded into busy',
  )
})
