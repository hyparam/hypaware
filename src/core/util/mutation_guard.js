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
 * A directory grants ownership; its single PID/nonce filename publishes the
 * owner. Never steal from a live process, however long its rewrite takes.
 * The owner is published atomically: the directory is staged under a unique
 * name with its owner file already inside, then renamed onto the lock name,
 * so a hard kill never leaves a held lock without an owner. Release renames
 * the directory away before emptying it, for the same reason. An empty lock
 * directory is therefore unowned (a leftover of an older binary or of an
 * interrupted recovery) and is taken. A kill inside either window leaves a
 * stray `.<name>.mutation-lock.<owner>` directory, which nothing reads.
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
    for (let attempt = 0; ; attempt++) {
      try {
        // POSIX replaces an empty directory and refuses a non-empty one, so
        // this is both the exclusion and the takeover of an unowned lock.
        fs.renameSync(staging, directory)
        break
      } catch (error) {
        // POSIX reports a held lock as ENOTEMPTY (EEXIST on some systems) and
        // keeps every other error raw, where EPERM is a real permission
        // problem. win32 refuses a rename onto any existing directory, held,
        // empty or delete-pending, with EPERM, EBUSY or ENOENT: all of them
        // mean look at the holder.
        const code = errCode(error)
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && !(process.platform === 'win32' && isLockContention(error))) throw error
        if (attempt) throw busy()
        /** @type {string[]} */
        let entries
        try {
          entries = fs.readdirSync(directory)
        } catch (readError) {
          // The holder let go between our rename and this read: contention,
          // not corruption, so report it the way every caller already retries.
          if (isLockContention(readError)) throw busy()
          throw readError
        }
        if (entries.length === 0) {
          // Unowned. POSIX only gets here by a race (the rename would have
          // replaced it); win32 has to clear it first. rmdir removes nothing
          // but an empty directory, so it cannot take a successor's.
          try {
            fs.rmdirSync(directory)
          } catch (emptyError) {
            if (isLockContention(emptyError)) throw busy()
            throw emptyError
          }
          continue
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
