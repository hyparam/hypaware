// @ts-check

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { errCode } from './json_util.js'

/** Guard owner names this process holds right now. @type {Set<string>} */
const heldMutationOwners = new Set()

/**
 * Losing a race for the lock directory. POSIX surfaces it as ENOENT (the dir
 * or entry is gone); win32 adds EPERM and EBUSY (a directory another process
 * is removing is delete-pending, and readdir/unlink/rmdir on it report EPERM,
 * or EBUSY while a handle lingers, rather than ENOENT) and ENOTEMPTY (a
 * successor re-took the directory between our read and our rmdir). All are
 * contention, not corruption, so the caller retries rather than crashes.
 * @param {unknown} error
 * @returns {boolean}
 */
function isLockContention(error) {
  const code = errCode(error)
  return code === 'ENOENT' || code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY'
}

/**
 * `error_kind` of the refusal {@link claimPartitionMutation} raises when the
 * guard is held or unverifiable. Tagged rather than left to message matching
 * because it is the one failure a caller may absorb and retry later: nothing
 * was mutated under a guard it never took.
 */
export const PARTITION_MUTATION_BUSY_ERROR_KIND = 'cache_partition_mutation_busy'

/**
 * Whether a thrown value is the mutation guard's contention refusal.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isPartitionMutationBusy(error) {
  return /** @type {{ error_kind?: unknown } | null | undefined} */ (error)?.error_kind === PARTITION_MUTATION_BUSY_ERROR_KIND
}

/**
 * How long an empty lock directory is presumed to be mid-claim or mid-release
 * rather than abandoned. Only an older binary's two-step claim and release
 * depend on it; they finish in microseconds.
 */
const EMPTY_LOCK_GRACE_MS = 2000

/**
 * A directory grants ownership; its single PID/nonce filename publishes the
 * owner. Never steal from a live process, however long its rewrite takes.
 * An exclusive mkdir takes the lock name, the same call older binaries make,
 * so old and new claimants exclude each other. The owner is then published
 * by renaming a staged directory that already holds the owner file onto the
 * empty one: rename refuses a non-empty target, so a claimant that stalled
 * and had its empty directory taken over loses instead of joining. win32
 * never renames onto a directory, not even an empty one, so there the rename
 * of the staged directory takes the lock name by itself and no empty
 * directory is made: an older binary's mkdir and this rename still exclude
 * each other. Release renames the directory away before emptying it. A hard kill therefore leaves
 * at worst an empty lock, which is unowned and is removed once it is older
 * than the grace, plus a stray `.<name>.mutation-lock.<owner>` directory,
 * which nothing reads.
 * Recovery unlinks that exact dead owner's entry before rmdir: a competing
 * reclaimer that lost the unlink must not remove a successor's directory.
 * Malformed locks fail closed.
 * An owner carrying this process's own PID that it does not hold is a
 * previous incarnation's: in a container the daemon is always PID 1.
 * @ref LLP 0417#cache-mutation-guard [implements]: CLI purge and daemon publication share a non-expiring guard
 * @param {string} partitionDir
 * @returns {() => void}
 */
export function claimPartitionMutation(partitionDir) {
  // Keep the guard outside a partition that retention may remove.
  const directory = path.join(path.dirname(partitionDir), `.${path.basename(partitionDir)}.mutation-lock`)
  const owner = `${process.pid}-${randomUUID()}`
  const staging = `${directory}.${owner}`
  const busy = () => Object.assign(
    new Error('cache partition mutation busy or lock unverifiable; retry after the writer finishes'),
    { error_kind: PARTITION_MUTATION_BUSY_ERROR_KIND }
  )
  fs.mkdirSync(path.dirname(partitionDir), { recursive: true })
  fs.mkdirSync(staging, { mode: 0o700 })
  let claimed = false
  try {
    fs.writeFileSync(path.join(staging, owner), '', { flag: 'wx', mode: 0o600 })
    // Taking the name with a mkdir first would leave win32 to remove its own
    // empty directory and rename into the gap, where a claimant that arrived
    // later could take the name and the first one lose (#3147).
    const direct = process.platform === 'win32'
    for (let attempt = 0; ; attempt++) {
      try {
        if (direct) fs.renameSync(staging, directory)
        else fs.mkdirSync(directory, { mode: 0o700 })
        break
      } catch (error) {
        // win32 refuses the rename with EPERM when the name is taken, and
        // also when the directory there is being removed (delete-pending):
        // the inspection below tells them apart, and reads the second as
        // busy. POSIX keeps a raw EPERM, a real permission problem there.
        if (errCode(error) !== 'EEXIST' && !(direct && isLockContention(error))) throw error
        if (attempt) throw busy()
        /** @type {string[]} */
        let entries
        try {
          entries = fs.readdirSync(directory)
          if (!entries.length) {
            // Unowned, unless a claim or release is passing through it.
            if (Date.now() - fs.statSync(directory).mtimeMs < EMPTY_LOCK_GRACE_MS) throw busy()
            // rmdir removes only an empty directory, never a successor's.
            fs.rmdirSync(directory)
            continue
          }
        } catch (readError) {
          // The holder let go between our mkdir and this read: contention,
          // not corruption, so report it the way every caller already retries.
          if (isLockContention(readError)) throw busy()
          throw readError
        }
        if (entries.length !== 1 || !/^[1-9]\d*-[a-f0-9-]{36}$/.test(entries[0])) throw busy()
        const pid = Number(entries[0].split('-')[0])
        if (!Number.isSafeInteger(pid)) throw busy()
        // @ref LLP 0417#cache-mutation-guard [implements]: a guard naming our own PID that we do not hold is dead, so PID reuse never wedges a restarted container
        let dead = pid === process.pid && !heldMutationOwners.has(entries[0])
        if (!dead) {
          try { process.kill(pid, 0) } catch (error) {
            if (errCode(error) !== 'ESRCH') throw busy()
            dead = true
          }
        }
        if (!dead) throw busy()
        // No force: losing this exact unlink must abort recovery. A competing
        // reclaimer that removed the entry (ENOENT), or on win32 left the
        // directory delete-pending (EPERM/EBUSY), or a successor that already
        // re-took it (ENOTEMPTY), all mean we lost the race - abort as busy
        // rather than throw raw, and never force-remove a successor's directory.
        try {
          fs.unlinkSync(path.join(directory, entries[0]))
          fs.rmdirSync(directory)
        } catch (recoverError) {
          if (isLockContention(recoverError)) throw busy()
          throw recoverError
        }
      }
    }
    if (!direct) {
      try {
        fs.renameSync(staging, directory)
      } catch (error) {
        // Our empty directory outlived the grace and a successor took it.
        const code = errCode(error)
        if (code === 'ENOTEMPTY' || code === 'EEXIST') throw busy()
        throw error
      }
    }
    claimed = true
  } finally {
    // A refused claim must not leave its staging directory behind.
    if (!claimed) {
      try {
        fs.unlinkSync(path.join(staging, owner))
      } catch { /* the owner file was never written */ }
      try {
        fs.rmdirSync(staging)
      } catch { /* best effort: the refusal itself is the error to report */ }
    }
  }
  heldMutationOwners.add(owner)
  return () => {
    heldMutationOwners.delete(owner)
    // Take the lock name away in one step, then empty the directory where no
    // claimant looks. If the rename is refused (win32, a handle still open),
    // release in place: the empty directory that can leave is unowned.
    let held = directory
    try {
      fs.renameSync(directory, staging)
      held = staging
    } catch { /* released in place below */ }
    fs.unlinkSync(path.join(held, owner))
    fs.rmdirSync(held)
  }
}
