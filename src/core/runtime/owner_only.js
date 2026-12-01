// @ts-check

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { Attr, getLogger } from '../observability/index.js'
import { cacheRootOf } from './paths.js'

const execFileAsync = promisify(execFile)

/**
 * @import { FileHandle } from 'node:fs/promises'
 * @import { OwnerRootOutcome } from '../../../src/core/runtime/types.js'
 */

/** Mode for a directory HypAware creates to hold recorded data. */
export const OWNER_DIR_MODE = 0o700

/** Mode for a file HypAware writes recorded data into. */
export const OWNER_FILE_MODE = 0o600

// What HypAware itself keeps directly under a custom `HYP_HOME` or a
// separate cache root. A location holding anything else is shared with
// something HypAware does not own, and is left as it is.
const HYP_HOME_ENTRIES = new Set(['hypaware', 'hypaware-config.json', 'spool', 'ask', 'exports', '.DS_Store'])
const CACHE_ROOT_ENTRIES = new Set(['datasets', 'plugins', 'session-purges', '.purge-cleanup', '.DS_Store'])

/**
 * Tighten an existing storage root to owner-only, through a descriptor on
 * the directory itself. Creates nothing: a missing root is `'missing'`.
 *
 * The final component is resolved first and the resolved directory opened
 * with `O_NOFOLLOW | O_DIRECTORY`, so a symlinked root is tightened at its
 * target and a final component swapped for a link after the resolve fails
 * the open instead of redirecting the chmod. An ancestor swapped in that
 * window is followed; the owner check below still limits the change to a
 * directory this user owns, and it only removes access. Owner and type come from `fstat` on that descriptor
 * and the mode is set with `fchmod` on it, so nothing is checked on one inode
 * and changed on another. Ancestors are not touched and may be links.
 *
 * `knownEntries` is the dedicated-location test for a root HypAware did not
 * name: the root is tightened only when every entry in it is one HypAware
 * writes there. A root whose group and other bits are already clear is
 * `'unchanged'` without that read.
 *
 * Never throws: storage keeps working in a location it cannot tighten.
 *
 * @ref LLP 0569#verified-root [implements]: owner, type and mode all go through one descriptor, never a path re-check
 * @param {string} dir
 * @param {{ knownEntries?: (name: string) => boolean, execFileFn?: typeof execFileAsync }} [opts]
 * @returns {Promise<OwnerRootOutcome>}
 */
export async function secureOwnerRoot(dir, opts = {}) {
  if (process.platform === 'win32') return secureOwnerRootWin32(dir, opts)
  /** @type {string} */
  let real
  /** @type {FileHandle | undefined} */
  let handle
  try {
    real = await fs.realpath(dir)
  } catch (err) {
    return openFailure(err)
  }
  try {
    handle = await fs.open(real, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch (err) {
    // Linux reports a link refused by `O_NOFOLLOW | O_DIRECTORY` as ENOTDIR,
    // the same as a file. Telling them apart only names the outcome; nothing
    // is changed either way.
    const swapped = await fs.lstat(real).then(st => st.isSymbolicLink(), () => false)
    return swapped ? 'replaced' : openFailure(err)
  }
  try {
    const st = await handle.stat()
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return 'foreign_owner'
    if ((st.mode & 0o077) === 0) return 'unchanged'
    if (opts.knownEntries) {
      if (!await onlyKnownEntries(real, opts.knownEntries)) return 'not_dedicated'
      // The list was read by path; the descriptor is what gets the chmod.
      // A different directory at that path now means the list was not this
      // directory's, so nothing is changed.
      const again = await fs.lstat(real)
      if (again.ino !== st.ino || again.dev !== st.dev) return 'replaced'
    }
    await handle.chmod(OWNER_DIR_MODE)
    return 'secured'
  } catch (err) {
    return openFailure(err)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * The win32 half: the same verified roots, tightened with an
 * inheritance-stripped DACL instead of a mode, because POSIX modes toggle
 * nothing on Windows. Full control to the current user (by SID, read once
 * per process from `whoami /user`, so localization and renames cannot
 * misdirect the grant), SYSTEM, and Administrators - the OpenSSH
 * private-key convention - all `(OI)(CI)`, so everything created under the
 * root afterwards inherits owner-only. `icacls` takes a path, so the
 * descriptor discipline of the POSIX half does not transfer; the change
 * only ever narrows access to principals that could already reach the
 * data. `unchanged` is never reported: reading a DACL back means parsing
 * localized output, and re-applying is idempotent. A root the user cannot
 * re-ACL fails the `icacls` and is left as found (`'error'`, one warning
 * at the caller).
 *
 * @ref LLP 0582#decision [implements]: one icacls per verified root, grants named by SID, never recursive
 * @param {string} dir
 * @param {{ knownEntries?: (name: string) => boolean, execFileFn?: typeof execFileAsync }} opts
 * @returns {Promise<OwnerRootOutcome>}
 */
async function secureOwnerRootWin32(dir, opts) {
  const run = opts.execFileFn ?? execFileAsync
  /** @type {string} */
  let real
  try {
    real = await fs.realpath(dir)
  } catch (err) {
    return openFailure(err)
  }
  try {
    if (!(await fs.lstat(real)).isDirectory()) return 'not_directory'
    if (opts.knownEntries && !await onlyKnownEntries(real, opts.knownEntries)) return 'not_dedicated'
    const sid = await currentUserSid(run)
    if (!sid) return 'error'
    await run('icacls', [
      real,
      '/inheritance:r',
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
    ], { windowsHide: true })
    return 'secured'
  } catch (err) {
    return openFailure(err)
  }
}

/** @type {Promise<string | undefined> | undefined} */
let cachedSid

/**
 * The current user's SID, once per process. `whoami /user /fo csv /nh`
 * prints one line, `"domain\user","S-1-...-..."`; the SID is the part that
 * cannot be spoofed by an account name an attacker chose to resemble ours.
 *
 * @param {typeof execFileAsync} run
 */
function currentUserSid(run) {
  // By full path: a POSIX shell on Windows (Git Bash) puts its own `whoami`
  // first on PATH, which rejects `/user`, and the root would stay untightened.
  const root = process.env.SystemRoot
  const whoami = root ? path.join(root, 'System32', 'whoami.exe') : 'whoami'
  cachedSid ??= run(whoami, ['/user', '/fo', 'csv', '/nh'], { windowsHide: true })
    .then(({ stdout }) => /"(S-1-[0-9-]+)"\s*$/.exec(String(stdout).trim())?.[1])
    .catch(() => undefined)
  return cachedSid
}

/** Test-only: forget the per-process SID, so an injected runner is consulted. */
export function resetCachedSidForTests() {
  cachedSid = undefined
}

/**
 * Whether every entry in `dir` passes `known`. Stops at the first one that
 * does not, so a large shared directory, which is listed on every boot
 * because it is never tightened, costs one entry rather than its size.
 *
 * @param {string} dir
 * @param {(name: string) => boolean} known
 */
async function onlyKnownEntries(dir, known) {
  // Leaving the loop, early or not, closes the directory handle.
  for await (const entry of await fs.opendir(dir)) {
    if (!known(entry.name)) return false
  }
  return true
}

/** @param {unknown} err @returns {OwnerRootOutcome} */
function openFailure(err) {
  const code = /** @type {NodeJS.ErrnoException} */ (err)?.code
  if (code === 'ENOENT') return 'missing'
  if (code === 'ELOOP') return 'replaced'
  if (code === 'ENOTDIR') return 'not_directory'
  return 'error'
}

/** @param {string} name */
function isHypHomeEntry(name) {
  return HYP_HOME_ENTRIES.has(name) || name.startsWith('hypaware-config.json.')
}

/** @param {string} name */
function isCacheRootEntry(name) {
  // `_hyp_ingest_seq.json` and its lock and temp siblings.
  return CACHE_ROOT_ENTRIES.has(name) || name.startsWith('_hyp_')
}

const securedThisProcess = new Set()

/**
 * Tighten the storage roots one boot writes under, once per process each.
 *
 * - `HYP_HOME`: dedicated by name when it is a `.hyp` directory (the
 *   default), otherwise only when it holds nothing but HypAware's entries.
 * - The state root `<HYP_HOME>/hypaware`: HypAware's own directory by name.
 *   It holds the default cache, plugin state, daemon logs and credentials,
 *   so tightening it contains every existing file below it without visiting
 *   any of them.
 * - A cache root outside the state root: only when it holds nothing but the
 *   cache's own entries.
 *
 * A root that is shared, foreign-owned, replaced or unreadable is left
 * exactly as found, with one warning, and boot carries on.
 *
 * @ref LLP 0569#roots [implements]: three roots, each verified before it is tightened; no recursion, no parents
 * @param {{ hypHome: string, stateRoot: string, cacheRoot: string }} roots
 * @returns {Promise<Record<string, OwnerRootOutcome>>} outcome per root kind, for spans and tests
 */
export async function secureStorageRoots({ hypHome, stateRoot, cacheRoot }) {
  /** @type {Array<[string, string, ((name: string) => boolean) | undefined]>} */
  const roots = [
    ['hyp_home', hypHome, path.basename(hypHome) === '.hyp' ? undefined : isHypHomeEntry],
    ['state_root', stateRoot, undefined],
  ]
  if (path.resolve(cacheRoot) !== path.resolve(cacheRootOf(stateRoot))) {
    roots.push(['cache_root', cacheRoot, isCacheRootEntry])
  }
  /** @type {Record<string, OwnerRootOutcome>} */
  const outcomes = {}
  for (const [kind, dir, knownEntries] of roots) {
    const key = path.resolve(dir)
    if (securedThisProcess.has(key)) continue
    securedThisProcess.add(key)
    const outcome = await secureOwnerRoot(dir, knownEntries ? { knownEntries } : {})
    outcomes[kind] = outcome
    if (outcome === 'foreign_owner' || outcome === 'not_dedicated' || outcome === 'replaced'
      || outcome === 'not_directory' || outcome === 'error') {
      getLogger('kernel').warn('storage.root_not_secured', {
        [Attr.COMPONENT]: 'kernel',
        [Attr.ERROR_KIND]: outcome,
        status: 'skipped',
        hyp_root: kind,
      })
    }
  }
  return outcomes
}
