// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import os from 'node:os'
import path from 'node:path'

import { purgeCache, purgeObservationsFrom } from '../../src/core/cache/purge.js'
import { deleteMatchingRows } from '../../src/core/cache/iceberg/store.js'
import { appendRowsToSourceTable, discoverCachePartitions, readCursorSync } from '../../src/core/cache/partition.js'
import { resolveIcebergDir } from '../../src/core/cache/storage.js'
import { readRowsFromTable, scanRowsFromTable } from '../../src/core/cache/iceberg/store.js'
import { purgeQuestion, runPurge } from '../../src/core/commands/purge.js'
import { captureSpoolHoldsFiles } from '../../src/core/capture_spool.js'
import { scopeGovernance, scopeGoverns } from '../../src/core/usage-policy/matcher.js'
import { claudeBodySpoolDir } from '../../hypaware-core/plugins-workspace/claude/src/telemetry/spool.js'

/**
 * @import { ColumnSpec } from '../../hypaware-plugin-kernel-types.js'
 * @import { UsagePolicyResolver } from '../../src/core/usage-policy/types.js'
 */

// `hyp purge` (LLP 0104 / plan T3): the destructive verb. These tests cover
// the cache-layer row deletion (`purgeCache` / `deleteMatchingRows`) for each
// target shape, part_id + watermark integrity after a rewrite, and the CLI
// wrapper's target validation, confirmation gate, resurrection warning, and
// JSON output.

/** @type {ColumnSpec[]} */
const COLUMNS = [
  { name: 'session_id', type: 'STRING', nullable: false },
  { name: 'cwd', type: 'STRING', nullable: true },
  { name: 'part_id', type: 'STRING', nullable: false },
  { name: 'timestamp', type: 'STRING', nullable: true },
]

// Resolved: purge reports and matches the host's resolved spelling, which on
// win32 gains a drive letter and backslashes over a POSIX-written literal.
const REPO_A = path.resolve('/home/u/repoA')
const REPO_A_SUB = path.resolve('/home/u/repoA/sub')
const REPO_B = path.resolve('/home/u/repoB')
const SECRET = path.resolve('/home/u/secret')

/** @param {string} prefix */
async function makeTmpDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), `hyp-purge-${prefix}-`))
}

/**
 * Seed a source-table `ai_gateway_messages` partition with a fixed row set
 * spanning several cwds and sessions.
 *
 * @param {string} cacheRoot
 * @param {Record<string, unknown>[]} [rows]
 */
async function seed(cacheRoot, rows) {
  const data = rows ?? [
    { session_id: 's1', cwd: REPO_A, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
    { session_id: 's1', cwd: REPO_A_SUB, part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    { session_id: 's2', cwd: REPO_B, part_id: 'm3#0', timestamp: '2026-07-01T00:00:02Z' },
    { session_id: 's3', cwd: SECRET, part_id: 'm4#0', timestamp: '2026-07-01T00:00:03Z' },
  ]
  await appendRowsToSourceTable(cacheRoot, 'ai_gateway_messages', ['source=claude'], COLUMNS, data)
}

/** @param {string} cacheRoot */
function partitionDir(cacheRoot) {
  return path.join(cacheRoot, 'datasets', 'ai_gateway_messages', 'source=claude')
}

/**
 * @param {string} cacheRoot
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function remainingRows(cacheRoot) {
  return readRowsFromTable(resolveIcebergDir(partitionDir(cacheRoot)))
}

/**
 * A usage-policy resolver stub keyed off substrings, so tests classify cwds
 * without touching the filesystem.
 *
 * @param {(cwd: string) => import('../../src/core/usage-policy/types.js').UsageClass} classOf
 * @returns {UsagePolicyResolver}
 */
function stubResolver(classOf, governedBy = (cls) => (cls === 'full' ? null : '/stub/.hypignore')) {
  return {
    // A marked folder names its governor; only the implicit default has none.
    resolve: (cwd) => ({ class: classOf(cwd), governedBy: governedBy(classOf(cwd)), declared: null }),
    isIgnored: (cwd) => classOf(cwd) === 'ignore',
  }
}

/* ------------------------------ purgeCache ------------------------------ */

test('purge subtree deletes rows equal-or-descendant, leaves siblings', async () => {
  const cacheRoot = await makeTmpDir('subtree')
  try {
    await seed(cacheRoot)
    const summary = await purgeCache({ cacheRoot, target: { kind: 'subtree', path: REPO_A } })
    assert.equal(summary.rowsDeleted, 2, 'REPO_A + REPO_A/sub')
    assert.equal(summary.partitionsAffected, 1)
    const rows = await remainingRows(cacheRoot)
    const parts = new Set(rows.map((r) => r.part_id))
    assert.deepEqual([...parts].sort(), ['m3#0', 'm4#0'])
    // Segment-aware: REPO_A/sub is under REPO_A, REPO_B is NOT.
    assert.ok(!parts.has('m1#0') && !parts.has('m2#0'))
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge subtree is segment-aware: /home/u/repoA does not match /home/u/repoA-other', async () => {
  const cacheRoot = await makeTmpDir('segment')
  try {
    await seed(cacheRoot, [
      { session_id: 's1', cwd: REPO_A, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: '/home/u/repoA-other', part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const summary = await purgeCache({ cacheRoot, target: { kind: 'subtree', path: REPO_A } })
    assert.equal(summary.rowsDeleted, 1)
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id), ['m2#0'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

// @ref LLP 0050#canonicalization [tests]: purge matches the directory, not the spelling the row happened to record
test('purge subtree matches a row recorded under a symlink spelling of the target', async () => {
  const cacheRoot = await makeTmpDir('symlink')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-projects-'))
  try {
    const root = await fs.realpath(projects)
    const real = path.join(root, 'real', 'proj')
    await fs.mkdir(real, { recursive: true })
    const link = path.join(root, 'link')
    // 'junction' on win32: an unprivileged process cannot create a real
    // directory symlink there, and a junction resolves the same way.
    await fs.symlink(real, link, process.platform === 'win32' ? 'junction' : null)
    await seed(cacheRoot, [
      // The capture seam recorded the `cwd` the client reported: the symlink.
      { session_id: 's1', cwd: path.join(link, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: path.join(root, 'real', 'projx'), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    // The user purges by the real path.
    const summary = await purgeCache({ cacheRoot, target: { kind: 'subtree', path: real } })
    assert.equal(summary.rowsDeleted, 1, 'the symlink-spelled row is in the purged subtree')
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(
      rows.map((r) => r.part_id),
      ['m2#0'],
      'the sibling-prefix directory is still not a descendant'
    )
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

test('purge --session deletes only that session', async () => {
  const cacheRoot = await makeTmpDir('session')
  try {
    await seed(cacheRoot)
    const summary = await purgeCache({ cacheRoot, target: { kind: 'session', id: 's1' } })
    assert.equal(summary.rowsDeleted, 2)
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.session_id).sort(), ['s2', 's3'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge --ignored deletes only rows whose cwd resolves ignore', async () => {
  const cacheRoot = await makeTmpDir('ignored')
  try {
    await seed(cacheRoot)
    const resolver = stubResolver((cwd) => (cwd.includes('secret') ? 'ignore' : 'full'))
    const summary = await purgeCache({ cacheRoot, target: { kind: 'ignored', resolver } })
    assert.equal(summary.rowsDeleted, 1)
    const rows = await remainingRows(cacheRoot)
    assert.ok(!rows.some((r) => r.cwd === SECRET))
    assert.equal(rows.length, 3)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge --ignored leaves a folder that is only waiting for an answer', async () => {
  // LLP 0622 #still-unmarked: with the folder ask on, an unmarked folder
  // resolves `ignore` with no governor. Nobody marked it, so its history
  // must survive a purge of ignored folders.
  const cacheRoot = await makeTmpDir('unanswered')
  try {
    await seed(cacheRoot)
    const resolver = stubResolver(() => 'ignore', () => null)
    const summary = await purgeCache({ cacheRoot, target: { kind: 'ignored', resolver } })
    assert.equal(summary.rowsDeleted, 0)
    assert.equal((await remainingRows(cacheRoot)).length, 4)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge --all deletes every row', async () => {
  const cacheRoot = await makeTmpDir('all')
  try {
    await seed(cacheRoot)
    const summary = await purgeCache({ cacheRoot, target: { kind: 'all' } })
    assert.equal(summary.rowsDeleted, 4)
    const rows = await remainingRows(cacheRoot)
    assert.equal(rows.length, 0)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge reports distinct purged cwds for the resurrection warning', async () => {
  const cacheRoot = await makeTmpDir('cwds')
  try {
    await seed(cacheRoot)
    const summary = await purgeCache({ cacheRoot, target: { kind: 'session', id: 's1' } })
    assert.deepEqual(summary.purgedCwds.sort(), [REPO_A, REPO_A_SUB].sort())
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge preserves surviving rows\' part_id (dedupe identity) and does not resurrect on re-scan', async () => {
  const cacheRoot = await makeTmpDir('partid')
  try {
    await seed(cacheRoot)
    await purgeCache({ cacheRoot, target: { kind: 'subtree', path: REPO_A } })

    // Surviving part_ids are byte-identical to what was written (position-delete
    // never rewrites survivors), so a re-record mints the same part_id and the
    // forward sink's chunk dedupe absorbs it.
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id).sort(), ['m3#0', 'm4#0'])

    // Watermark integrity: the streaming scan (what the export seam reads)
    // yields exactly the survivors, and a second scan is stable, the deletes
    // are durable, no purged row resurrects.
    /** @param {AsyncIterable<Record<string, unknown>>} it */
    const collect = async (it) => { const out = []; for await (const r of it) out.push(r.part_id); return out.sort() }
    const dir = resolveIcebergDir(partitionDir(cacheRoot))
    assert.deepEqual(await collect(scanRowsFromTable(dir)), ['m3#0', 'm4#0'])
    assert.deepEqual(await collect(scanRowsFromTable(dir)), ['m3#0', 'm4#0'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge updates the partition cursor rowCount to the live count', async () => {
  const cacheRoot = await makeTmpDir('cursor')
  try {
    await seed(cacheRoot)
    assert.equal(readCursorSync(partitionDir(cacheRoot)).rowCount, 4)
    await purgeCache({ cacheRoot, target: { kind: 'subtree', path: REPO_A } })
    assert.equal(readCursorSync(partitionDir(cacheRoot)).rowCount, 2)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge is idempotent: re-purging the same target deletes nothing new', async () => {
  const cacheRoot = await makeTmpDir('idem')
  try {
    await seed(cacheRoot)
    const first = await purgeCache({ cacheRoot, target: { kind: 'session', id: 's1' } })
    assert.equal(first.rowsDeleted, 2)
    const second = await purgeCache({ cacheRoot, target: { kind: 'session', id: 's1' } })
    assert.equal(second.rowsDeleted, 0)
    assert.equal((await remainingRows(cacheRoot)).length, 2)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('deleteMatchingRows on an empty/absent table is a no-op', async () => {
  const cacheRoot = await makeTmpDir('empty')
  try {
    const res = await deleteMatchingRows(
      path.join(cacheRoot, 'nope', 'table'), () => true, { columns: ['cwd'] }
    )
    assert.deepEqual(res, { rowsDeleted: 0, filesAffected: 0, batchCount: 0 })
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

/* ------------------------------ runPurge (CLI) ------------------------------ */

function captureStream() {
  let buf = ''
  return {
    write: (/** @type {string} */ s) => { buf += s; return true },
    get text() { return buf },
  }
}

/**
 * @param {{ cacheRoot: string, hypHome: string, argvStdinTty?: boolean }} args
 */
function makeCtx({ cacheRoot, hypHome, argvStdinTty = false }) {
  const stdout = captureStream()
  const stderr = captureStream()
  const ctx = /** @type {any} */ ({
    stdout,
    stderr,
    stdin: { isTTY: argvStdinTty },
    env: { HYP_HOME: hypHome },
    cwd: '/home/u',
    storage: { cacheRoot },
  })
  return { ctx, stdout, stderr }
}

test('runPurge: bare purge (no target) errors', async () => {
  const cacheRoot = await makeTmpDir('cli-bare')
  const hypHome = await makeTmpDir('cli-bare-home')
  try {
    const { ctx, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge([], ctx)
    assert.equal(code, 2)
    assert.match(stderr.text, /a target is required/)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

test('runPurge: two targets error', async () => {
  const cacheRoot = await makeTmpDir('cli-two')
  const hypHome = await makeTmpDir('cli-two-home')
  try {
    const { ctx, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge(['--all', '--ignored'], ctx)
    assert.equal(code, 2)
    assert.match(stderr.text, /exactly one/)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

test('runPurge: non-TTY without --yes refuses', async () => {
  const cacheRoot = await makeTmpDir('cli-confirm')
  const hypHome = await makeTmpDir('cli-confirm-home')
  try {
    await seed(cacheRoot)
    const { ctx, stderr } = makeCtx({ cacheRoot, hypHome, argvStdinTty: false })
    const code = await runPurge(['--all'], ctx)
    assert.equal(code, 2)
    assert.match(stderr.text, /refusing to purge without confirmation/)
    assert.equal((await remainingRows(cacheRoot)).length, 4, 'nothing deleted')
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

test('runPurge --all --yes deletes everything and reports counts', async () => {
  const cacheRoot = await makeTmpDir('cli-all')
  const hypHome = await makeTmpDir('cli-all-home')
  try {
    await seed(cacheRoot)
    const { ctx, stdout } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge(['--all', '--yes'], ctx)
    assert.equal(code, 0)
    assert.match(stdout.text, /purged 4 rows from 1 partition/)
    assert.equal((await remainingRows(cacheRoot)).length, 0)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

// The spool holds raw request and response bodies that have not been projected
// yet. Leaving them behind would let the next received batch write rows the
// user just deleted, so every purge empties it - a targeted purge included,
// because a spooled body carries no cwd for a target to match against.
// @ref LLP 0253#purge-and-detach-sweep [tests]: `hyp purge` removes the spool
//   directory's contents
test('runPurge empties the capture spool and reports what it removed', async () => {
  const cacheRoot = await makeTmpDir('cli-spool')
  const hypHome = await makeTmpDir('cli-spool-home')
  try {
    await seed(cacheRoot)
    const spoolDir = claudeBodySpoolDir(hypHome)
    await fs.mkdir(spoolDir, { recursive: true })
    await fs.writeFile(path.join(spoolDir, 'req-1.json'), '{"messages":["a raw prompt"]}')
    await fs.writeFile(path.join(spoolDir, 'resp-1.json'), '{"content":["a raw reply"]}')

    const { ctx, stdout } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge(['--all', '--yes', '--json'], ctx)
    assert.equal(code, 0)
    assert.equal(JSON.parse(stdout.text).spoolFilesRemoved, 2)
    assert.deepEqual(await fs.readdir(spoolDir), [], 'the directory survives, its contents do not')
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

test('runPurge sweeps the spool for a targeted purge too, and says nothing when it is empty', async () => {
  const cacheRoot = await makeTmpDir('cli-spool-target')
  const hypHome = await makeTmpDir('cli-spool-target-home')
  try {
    await seed(cacheRoot)
    const spoolDir = claudeBodySpoolDir(hypHome)
    await fs.mkdir(spoolDir, { recursive: true })
    await fs.writeFile(path.join(spoolDir, 'req-1.json'), '{"messages":["a raw prompt"]}')

    const { ctx, stdout } = makeCtx({ cacheRoot, hypHome })
    assert.equal(await runPurge([REPO_B, '--yes'], ctx), 0)
    assert.match(stdout.text, /also deleted unsaved Claude Code recordings from every session \(1 file\); Claude Code's own transcripts are not touched\n/)
    assert.deepEqual(await fs.readdir(spoolDir), [])

    // A second purge finds nothing and stays quiet about it.
    const second = makeCtx({ cacheRoot, hypHome })
    assert.equal(await runPurge([REPO_B, '--yes'], second.ctx), 0)
    assert.doesNotMatch(second.stdout.text, /Claude Code recordings/)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

// A spool sweep failure alone (no cache-layer `localError`) still exits 1
// (`swept.failed > 0`), so the JSON receipt must not claim the local side
// `completed` while that holds - it would contradict the nonzero exit code.
// @ref LLP 0253#purge-and-detach-sweep [tests]: an unremoved spool file is
//   reported as an incomplete local purge, not a silently swallowed sweep
test('runPurge reports local status incomplete when the capture spool sweep fails, even without a local purge error', { skip: process.platform === 'win32' && 'chmod 0o500 does not make a directory unwritable on win32' }, async () => {
  const cacheRoot = await makeTmpDir('cli-spool-fail')
  const hypHome = await makeTmpDir('cli-spool-fail-home')
  const spoolDir = claudeBodySpoolDir(hypHome)
  try {
    await seed(cacheRoot)
    await fs.mkdir(spoolDir, { recursive: true })
    await fs.writeFile(path.join(spoolDir, 'req-1.json'), '{"messages":["a raw prompt"]}')
    // No write permission on the spool directory: the file cannot be
    // unlinked, so the sweep counts it as failed rather than removed.
    await fs.chmod(spoolDir, 0o500)

    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge(['--session', 's1', '--yes', '--json'], ctx)
    assert.equal(code, 1)
    const parsed = JSON.parse(stdout.text)
    assert.equal(parsed.rowsDeleted, 2, 'the cache purge itself still succeeded and is still reported')
    assert.equal(parsed.local.status, 'incomplete')
    assert.equal(parsed.local.containment, 'incomplete')
    assert.match(parsed.local.error, /1 capture spool file\(s\) could not be removed/)
    assert.match(stderr.text, /could not be removed/)
  } finally {
    await fs.chmod(spoolDir, 0o700).catch(() => {})
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

test('runPurge subtree warns about resurrection when the dir still resolves full', async () => {
  const cacheRoot = await makeTmpDir('cli-warn')
  const hypHome = await makeTmpDir('cli-warn-home')
  try {
    await seed(cacheRoot)
    // No .hypignore, empty local-only list => REPO_A resolves `full`.
    const { ctx, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge([REPO_A, '--yes'], ctx)
    assert.equal(code, 0)
    assert.match(stderr.text, /still record and will be re-imported/)
    assert.ok(stderr.text.includes(REPO_A), stderr.text)
    assert.match(stderr.text, /hyp privacy set <path> ignore/)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

test('runPurge --ignored is durable: an ignored dir does not warn', async () => {
  const cacheRoot = await makeTmpDir('cli-ign')
  const hypHome = await makeTmpDir('cli-ign-home')
  // A real .hypignore so the shared resolver classes the cwd `ignore`.
  const ignoredRepo = await makeTmpDir('cli-ign-repo')
  try {
    await fs.writeFile(path.join(ignoredRepo, '.hypignore'), 'ignore\n')
    await seed(cacheRoot, [
      { session_id: 's1', cwd: ignoredRepo, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: REPO_B, part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge(['--ignored', '--yes'], ctx)
    assert.equal(code, 0)
    assert.match(stdout.text, /purged 1 row /)
    assert.doesNotMatch(stderr.text, /re-imported/)
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id), ['m2#0'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(ignoredRepo, { recursive: true, force: true })
  }
})

test('runPurge --json reports a session fence instead of a resurrection warning', async () => {
  const cacheRoot = await makeTmpDir('cli-json')
  const hypHome = await makeTmpDir('cli-json-home')
  try {
    await seed(cacheRoot)
    const { ctx, stdout } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge(['--session', 's1', '--yes', '--json'], ctx)
    assert.equal(code, 0)
    const parsed = JSON.parse(stdout.text)
    assert.equal(parsed.rowsDeleted, 2)
    assert.equal(parsed.partitionsAffected, 1)
    assert.deepEqual(parsed.resurrectable, [])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

/* ------------------ aliased spellings of the purge target (#485) ------------------ */

// `hyp purge <path>` used to report success and exit 0 while retaining every
// row recorded under a different *spelling* of the target directory: the
// subtree predicate folded symlinks (LLP 0050 #canonicalization) but compared
// Unicode normalization and case byte-for-byte, so rows recorded NFD survived a
// purge argument typed NFC, and vice versa, and stderr was empty.
//
// The fix cannot be "fold the predicate". Purge deletes, so a fold that merges
// two genuinely different directories destroys data the user never named, and
// on ext4 `caf` + U+00E9 and `cafe` + U+0301 *are* two directories. So the fold
// only proposes an alias spelling and `dev`/`ino` identity decides. That splits
// these tests in two, and the split is not incidental:
//
//   - Whether a *volume* folds two spellings into one directory is a property
//     of the filesystem, and no ext4 host has one, so the deleting direction is
//     driven through an **injected** `statSync` standing in for a default APFS
//     volume. That is the same concession `usage-policy-fold.test.js` makes for
//     the case probe.
//   - The **retaining** direction needs no injection and is the one that must
//     never regress, because its failure mode is unrecoverable data loss. It
//     runs against the real filesystem and asserts that purge agrees with
//     whatever this host actually reports.
//
// @ref LLP 0104#spellings [tests]: purge deletes an aliased spelling the filesystem proves, retains and reports one it cannot

// The same four characters, composed and decomposed, as `\u` escapes so the
// source stays pure ASCII: a raw pair could be silently re-normalized by an
// editor, a merge tool, or a `git` filter, which would collapse the two
// constants into one string and make every test below pass vacuously.
const NFC = 'caf\u00e9'
const NFD = 'cafe\u0301'

/**
 * A fake-volume directory in the host's resolved spelling: purge resolves the
 * target and probes the resolved spelling, which on win32 gains a drive
 * letter and backslashes over a POSIX-written literal.
 * @param {string} name
 */
function volDir(name) {
  return path.resolve('/vol', name)
}

test('#485 premise: the two fixture spellings are different strings that NFC folds together', () => {
  assert.notEqual(NFC, NFD)
  assert.equal(NFD.normalize('NFC'), NFC)
  assert.equal(NFC.normalize('NFC'), NFC)
})

/**
 * A `statSync` over a fake volume that treats every spelling of a name the
 * fold merges (Unicode normalization *and* case) as one directory, which is
 * what a default APFS volume does and what no ext4 test host can provide.
 * Anything not listed does not exist.
 *
 * @param {string[]} dirs
 * @returns {(p: string) => { dev: number, ino: number }}
 */
function spellingInsensitiveVolume(dirs) {
  /** @type {Map<string, number>} */
  const inodes = new Map()
  for (const dir of dirs) {
    const key = dir.normalize('NFC').toLowerCase()
    if (!inodes.has(key)) inodes.set(key, inodes.size + 1)
  }
  return (p) => {
    const ino = inodes.get(p.normalize('NFC').toLowerCase())
    if (ino === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
    return { dev: 42, ino }
  }
}

// `realpath` on paths that only exist inside the fake volume above would fall
// back to the host's filesystem and add noise; the fake volume has no symlinks,
// so identity is the honest canonicalizer for it.
const NO_SYMLINKS = /** @param {string} p */ (p) => p

test('purge subtree deletes a row recorded NFD when the target is typed NFC, on a volume that folds them', async () => {
  const cacheRoot = await makeTmpDir('alias-nfd')
  const nfcDir = volDir(NFC)
  const nfdDir = volDir(NFD)
  try {
    await seed(cacheRoot, [
      // The capture seam recorded what the client reported: the NFD spelling.
      { session_id: 's1', cwd: path.join(nfdDir, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      // A sibling that merely shares the folded prefix, and an unrelated dir.
      { session_id: 's2', cwd: volDir(`${NFC}-other`), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
      { session_id: 's3', cwd: volDir('elsewhere'), part_id: 'm3#0', timestamp: '2026-07-01T00:00:02Z' },
    ])
    const summary = await purgeCache({
      cacheRoot,
      target: { kind: 'subtree', path: nfcDir },
      deps: {
        realpathSync: NO_SYMLINKS,
        statSync: spellingInsensitiveVolume([nfcDir, volDir(`${NFC}-other`), volDir('elsewhere')]),
      },
    })
    assert.equal(summary.rowsDeleted, 1, 'the NFD-spelled row is inside the directory the user named')
    assert.equal(summary.retainedAliasRows, 0, 'nothing was left behind, so nothing to report')
    assert.deepEqual(summary.purgedCwds, [path.join(nfdDir, 'sub')], 'the deleted cwd drives the resurrection warning')
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id).sort(), ['m2#0', 'm3#0'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge subtree deletes a row recorded NFC when the target is typed NFD, on a volume that folds them', async () => {
  const cacheRoot = await makeTmpDir('alias-nfc')
  const nfcDir = volDir(NFC)
  const nfdDir = volDir(NFD)
  try {
    await seed(cacheRoot, [
      { session_id: 's1', cwd: nfcDir, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: volDir('elsewhere'), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const summary = await purgeCache({
      cacheRoot,
      target: { kind: 'subtree', path: nfdDir },
      deps: {
        realpathSync: NO_SYMLINKS,
        statSync: spellingInsensitiveVolume([nfcDir, volDir('elsewhere')]),
      },
    })
    assert.equal(summary.rowsDeleted, 1)
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id), ['m2#0'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge subtree deletes a row recorded under a case variant, on a case-insensitive volume', async () => {
  const cacheRoot = await makeTmpDir('alias-case')
  try {
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(volDir('proj'), 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: volDir('projx'), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const summary = await purgeCache({
      cacheRoot,
      target: { kind: 'subtree', path: volDir('Proj') },
      deps: {
        realpathSync: NO_SYMLINKS,
        statSync: spellingInsensitiveVolume([volDir('Proj'), volDir('projx')]),
      },
    })
    assert.equal(summary.rowsDeleted, 1)
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id), ['m2#0'], 'a sibling prefix is still not a descendant')
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

test('purge subtree never widens onto a spelling the volume says is a different directory', async () => {
  const cacheRoot = await makeTmpDir('alias-unproven')
  const nfcDir = volDir(NFC)
  const nfdDir = volDir(NFD)
  try {
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(nfdDir, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: nfcDir, part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    // Both spellings exist and are *different* inodes: an ext4-style volume,
    // modelled explicitly so the assertion does not depend on the test host.
    const summary = await purgeCache({
      cacheRoot,
      target: { kind: 'subtree', path: nfcDir },
      deps: {
        realpathSync: NO_SYMLINKS,
        statSync: (p) => {
          if (path.resolve(p) === nfcDir) return { dev: 42, ino: 1 }
          if (path.resolve(p) === nfdDir) return { dev: 42, ino: 2 }
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        },
      },
    })
    assert.equal(summary.rowsDeleted, 1, 'only the directory the user actually named')
    assert.equal(summary.retainedAliasRows, 1, 'the lookalike row was retained')
    assert.deepEqual(summary.retainedAliasCwds, [path.join(nfdDir, 'sub')], 'and is named, so the retention is not silent')
    const rows = await remainingRows(cacheRoot)
    assert.deepEqual(rows.map((r) => r.part_id), ['m1#0'])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
  }
})

/**
 * Create two spellings of one name under `root` on the **real** filesystem and
 * report whether this host treats them as one directory. ext4 says two, a
 * default APFS volume says one; both are correct answers about that host, and
 * the point of the tests that use this is that purge agrees with whichever it
 * gets rather than with a platform assumption baked into the test.
 *
 * @param {string} root
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
async function oneDirectoryHere(root, a, b) {
  await fs.mkdir(path.join(root, a), { recursive: true })
  await fs.mkdir(path.join(root, b), { recursive: true })
  const [statA, statB] = await Promise.all([fs.stat(path.join(root, a)), fs.stat(path.join(root, b))])
  return statA.dev === statB.dev && statA.ino === statB.ino
}

test('purge subtree agrees with the real filesystem about an NFC/NFD pair, and never over-deletes', async () => {
  const cacheRoot = await makeTmpDir('real-nfd')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-real-'))
  try {
    const root = await fs.realpath(projects)
    const folded = await oneDirectoryHere(root, NFC, NFD)
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(root, NFD, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: path.join(root, `${NFC}-other`), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const summary = await purgeCache({ cacheRoot, target: { kind: 'subtree', path: path.join(root, NFC) } })
    const rows = await remainingRows(cacheRoot)
    if (folded) {
      assert.equal(summary.rowsDeleted, 1, 'this volume folds the two spellings, so the row is inside the target')
      assert.deepEqual(rows.map((r) => r.part_id), ['m2#0'])
    } else {
      assert.equal(summary.rowsDeleted, 0, 'two inodes here: purging one must not destroy the other')
      assert.equal(summary.retainedAliasRows, 1, 'and the near-miss is reported rather than silent')
      assert.deepEqual(rows.map((r) => r.part_id).sort(), ['m1#0', 'm2#0'])
    }
    assert.ok(
      rows.some((r) => r.part_id === 'm2#0'),
      'a sibling sharing the folded prefix is never a descendant, on any volume'
    )
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

test('purge subtree agrees with the real filesystem about a case variant, and never over-deletes', async () => {
  const cacheRoot = await makeTmpDir('real-case')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-case-'))
  try {
    const root = await fs.realpath(projects)
    const folded = await oneDirectoryHere(root, 'Proj', 'proj')
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(root, 'proj', 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: path.join(root, 'projx'), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const summary = await purgeCache({ cacheRoot, target: { kind: 'subtree', path: path.join(root, 'Proj') } })
    const rows = await remainingRows(cacheRoot)
    if (folded) {
      assert.equal(summary.rowsDeleted, 1)
      assert.deepEqual(rows.map((r) => r.part_id), ['m2#0'])
    } else {
      assert.equal(summary.rowsDeleted, 0, 'on a case-sensitive volume these are a stranger\'s rows')
      assert.equal(summary.retainedAliasRows, 1)
      assert.deepEqual(rows.map((r) => r.part_id).sort(), ['m1#0', 'm2#0'])
    }
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

test('runPurge says so when it leaves a lookalike spelling in place, instead of exiting 0 in silence', async () => {
  const cacheRoot = await makeTmpDir('cli-alias')
  const hypHome = await makeTmpDir('cli-alias-home')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-cli-alias-'))
  try {
    const root = await fs.realpath(projects)
    const folded = await oneDirectoryHere(root, NFC, NFD)
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(root, NFD, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
    ])
    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge([path.join(root, NFC), '--yes'], ctx)
    assert.equal(code, 0)
    if (folded) {
      assert.match(stdout.text, /purged 1 row /)
      assert.doesNotMatch(stderr.text, /left in place/)
    } else {
      // The bug this replaces: `purged 0 rows`, empty stderr, exit 0, which is
      // byte-identical to "that directory had nothing cached".
      assert.match(stdout.text, /purged 0 rows /)
      assert.match(stderr.text, /1 cached row under a similarly spelled directory was left in place/)
      assert.match(stderr.text, /purge that exact spelling too/)
      assert.notEqual(stderr.text, '')
    }
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

test('scopeGovernance stays unwidened for callers that do not opt in', () => {
  // The CLI membership sites (`policy show`, `policy unset`) share this
  // predicate and must keep their pre-fix answers: their wrong direction is the
  // harmless one (an opt-out stays on), and widening them is a separate
  // decision from widening a deletion.
  assert.equal(scopeGovernance(`/vol/${NFD}/sub`, `/vol/${NFC}`), 'outside')
  assert.equal(scopeGoverns(`/vol/${NFD}/sub`, `/vol/${NFC}`), false)
  assert.equal(scopeGovernance(`/vol/${NFC}/sub`, `/vol/${NFC}`), 'governs')
})

// The near-miss note has to be true of *this* run, not only of the run the
// report was designed around. `aliased` has three causes and only the first is
// the filesystem adjudicating: two live directories with two inodes, a spelling
// no longer on disk (the ordinary case, when the user purges a project
// directory they already deleted), and a `stat` that could not be taken at all,
// because `sameDirectoryOnDisk` answers `false` for every errno rather than for
// `ENOENT` alone. The tests below use spellings that exist on no host, or exist
// but cannot be read, so none of them asks the volume for a folding verdict. The
// last one is the single fixture in this file that has to *build* both
// spellings, so it alone needs them to be two entries, and skips where they are
// not.
// @ref LLP 0104#spellings [tests]: the retention note claims only what the run established
test('the near-miss note does not claim a verdict an ENOENT never gave', async () => {
  const cacheRoot = await makeTmpDir('cli-alias-gone')
  const hypHome = await makeTmpDir('cli-alias-gone-home')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-gone-'))
  try {
    const root = await fs.realpath(projects)
    // Neither spelling is on disk, so no volume can prove or disprove them.
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(root, NFD, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
    ])
    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    const code = await runPurge([path.join(root, NFC), '--yes'], ctx)
    assert.equal(code, 0)
    assert.match(stdout.text, /purged 0 rows /)
    assert.match(stderr.text, /1 cached row under a similarly spelled directory was left in place/)
    assert.match(stderr.text, /does not report it as the directory you named/)
    assert.doesNotMatch(
      stderr.text,
      /filesystem reports it is a different directory/,
      'nothing was stat-able here, so the filesystem reported no such thing'
    )
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

test('the near-miss note agrees in number with the rows it is counting', async () => {
  const cacheRoot = await makeTmpDir('cli-alias-plural')
  const hypHome = await makeTmpDir('cli-alias-plural-home')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-plural-'))
  try {
    const root = await fs.realpath(projects)
    // Two rows, one retained directory: the verb agrees with the row count, the
    // noun with the directory count.
    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(root, NFD, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: path.join(root, NFD, 'sub'), part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    const { ctx, stderr } = makeCtx({ cacheRoot, hypHome })
    assert.equal(await runPurge([path.join(root, NFC), '--yes'], ctx), 0)
    assert.match(stderr.text, /2 cached rows under a similarly spelled directory were left in place/)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

// The third cause, and the one the note used to misdescribe (#497 finding 1).
// `sameDirectoryOnDisk` answers `false` for *any* `stat` error, so an alias that
// is present on disk but unreadable retains exactly like one that is absent, and
// the run has no way to tell them apart. That collapse is correct and stays: the
// alternative is widening a deletion onto an unproven pair. What it constrains
// is the sentence, which used to offer "genuinely different, or no longer on
// disk" as an exhaustive pair when neither holds here.
//
// The fixture uses a self-referential symlink for `ELOOP` rather than a
// chmod-ed ancestor for `EACCES`: it needs no injection, needs the real
// predicate rather than a stubbed one, and unlike a permission bit it still
// fails the `stat` when the suite runs as root.
//
// Unlike every other fixture here it creates *both* spellings, which is the one
// thing a normalization-insensitive volume will not allow: on APFS or HFS+ the
// NFD spelling already names the NFC directory just made, so the `symlink` below
// would land `EEXIST` instead of building the loop. That host cannot host this
// cause at all (a folded volume proves the alias and deletes), so it skips
// rather than erroring, and the `ENOENT` case above still covers the retention.
test('the near-miss note does not say "no longer on disk" of an alias that is on disk but unreadable', { skip: process.platform === 'win32' && 'symlink creation needs Developer Mode on win32' }, async (t) => {
  const cacheRoot = await makeTmpDir('cli-alias-eloop')
  const hypHome = await makeTmpDir('cli-alias-eloop-home')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-eloop-'))
  try {
    const root = await fs.realpath(projects)
    await fs.mkdir(path.join(root, NFC))
    const folds = await fs.lstat(path.join(root, NFD)).then(() => true, () => false)
    if (folds) {
      t.skip('this volume folds the two spellings into one entry, so the alias cannot be made unreadable here')
      return
    }
    // Present (`lstat` finds it), unreadable (`stat` gives `ELOOP`), and so
    // neither "genuinely different" nor "no longer on disk".
    await fs.symlink(path.join(root, NFD), path.join(root, NFD))
    assert.ok(await fs.lstat(path.join(root, NFD)), 'the alias spelling is on disk')
    await assert.rejects(fs.stat(path.join(root, NFD)), { code: 'ELOOP' })

    await seed(cacheRoot, [
      { session_id: 's1', cwd: path.join(root, NFD, 'sub'), part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
    ])
    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    assert.equal(await runPurge([path.join(root, NFC), '--yes'], ctx), 0)

    // Retention is the safe direction and must not move: an unprovable alias is
    // never deleted, whatever stopped the `stat`.
    assert.match(stdout.text, /purged 0 rows /)
    assert.deepEqual((await remainingRows(cacheRoot)).map((r) => r.part_id), ['m1#0'])

    assert.match(stderr.text, /1 cached row under a similarly spelled directory was left in place/)
    assert.match(
      stderr.text,
      /\(genuinely different, no longer on disk, or could not be checked\)/,
      'the enumeration has to admit the cause this run actually hit'
    )
    assert.doesNotMatch(
      stderr.text,
      /\(genuinely different, or no longer on disk\)/,
      'the alias is on disk and nothing adjudicated it different, so neither of the old two holds'
    )
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

// The other half of #497 finding 1, and the reason it is a message defect and
// not a data-loss one: pin that a swallowed error resolves to `aliased` and
// never to `governs`, for every errno anyone has proposed. A future attempt to
// "improve" the swallow by treating some errno as reachable would delete rows
// under a directory no filesystem ever identified with the target, and would
// fail here rather than in someone's cache.
// @ref LLP 0104#spellings [tests]: an unprovable alias is retained whatever the errno, so the fix to the wording cannot move a deletion
test('no stat errno makes an unprovable alias deletable', () => {
  for (const code of ['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EIO']) {
    let calls = 0
    const statSync = () => {
      calls++
      const err = new Error(code)
      Object.assign(err, { code })
      throw err
    }
    assert.equal(
      scopeGovernance(`/vol/${NFD}/sub`, `/vol/${NFC}`, { proveAliases: true, statSync }),
      'aliased',
      `${code} must retain and report, never widen the deletion`
    )
    // Without this the test could not fail: neither spelling exists on any
    // host, so a build that stopped threading `statSync` down to
    // `sameDirectoryOnDisk` would reach the same `aliased` through a real
    // `ENOENT`, and the errno under test would never have been raised at all.
    assert.ok(calls > 0, `the injected ${code} has to be the errno the predicate actually saw`)
  }
})

/* ------------------------- aborted purge (#2108) ------------------------- */

/**
 * Seed one `ai_gateway_messages` partition per source with the same rows, then
 * return the partitions in the order the purge walks them, so a test can
 * break the last one and know the ones ahead of it were reached.
 *
 * @param {string} cacheRoot
 * @param {Record<string, unknown>[]} rows
 */
async function seedWalk(cacheRoot, rows) {
  for (const source of ['a', 'b', 'c']) {
    await appendRowsToSourceTable(cacheRoot, 'ai_gateway_messages', [`source=${source}`], COLUMNS,
      rows.map(row => ({ ...row, part_id: `${source}-${row.part_id}` })))
  }
  const partitions = (await discoverCachePartitions(cacheRoot)).map(part => part.path)
  assert.equal(partitions.length, 3)
  return partitions
}

/**
 * A published generation with no table metadata: not a busy guard, so it
 * aborts the run when the walk reaches it.
 *
 * @param {string} partition
 */
async function breakMetadata(partition) {
  const metadata = path.join(resolveIcebergDir(partition), 'metadata')
  for (const name of await fs.readdir(metadata)) {
    if (name.endsWith('.metadata.json')) await fs.rm(path.join(metadata, name))
  }
}

// Until #2108 the catch rebuilt the summary from the default literal, so the
// directories the reached partitions really lost rows under came back `[]`,
// and the warning that the next backfill re-imports them never fired.
// @ref LLP 0104 [tests]: an aborted run still owes the resurrection warning for the directories it purged
test('an aborted --all purge still warns about the directories it purged before the abort', async () => {
  const cacheRoot = await makeTmpDir('abort-all')
  const hypHome = await makeTmpDir('abort-all-home')
  try {
    const partitions = await seedWalk(cacheRoot, [
      { session_id: 's1', cwd: REPO_A, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
    ])
    await breakMetadata(partitions[2])

    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    assert.equal(await runPurge(['--all', '--yes'], ctx), 1, 'a failed purge still exits 1')
    assert.match(stderr.text, /purge failed: Purge found a published generation without table metadata/)
    for (const part of partitions.slice(0, 2)) {
      assert.deepEqual(await readRowsFromTable(resolveIcebergDir(part)), [], 'rows were deleted before the abort')
    }
    assert.doesNotMatch(stdout.text, /purged \d+ row/, 'no completed total is claimed')
    assert.match(stderr.text, /warning: 1 purged directory still record and will be re-imported/)
    assert.ok(stderr.text.includes(`  ${REPO_A}\n`), 'the warning names the directory')

    const json = makeCtx({ cacheRoot: await makeTmpDir('abort-all-json'), hypHome })
    const again = await seedWalk(json.ctx.storage.cacheRoot, [
      { session_id: 's1', cwd: REPO_A, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
    ])
    await breakMetadata(again[2])
    try {
      assert.equal(await runPurge(['--all', '--yes', '--json'], json.ctx), 1)
      const receipt = JSON.parse(json.stdout.text)
      assert.deepEqual(receipt.resurrectable, [REPO_A])
      assert.equal(receipt.rowsDeleted, null, 'the total stays unknown')
      assert.equal(receipt.local.status, 'incomplete')
    } finally {
      await fs.rm(json.ctx.storage.cacheRoot, { recursive: true, force: true })
    }
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

// @ref LLP 0104#spellings [tests]: a near-miss seen before an abort is still disclosed, as a floor
test('an aborted subtree purge still discloses the near-miss rows it left in place', async () => {
  const cacheRoot = await makeTmpDir('abort-alias')
  const hypHome = await makeTmpDir('abort-alias-home')
  const projects = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-purge-abort-alias-'))
  try {
    const root = await fs.realpath(projects)
    const purged = path.join(root, NFC, 'sub')
    const alias = path.join(root, NFD, 'sub')
    const partitions = await seedWalk(cacheRoot, [
      { session_id: 's1', cwd: purged, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
      { session_id: 's2', cwd: alias, part_id: 'm2#0', timestamp: '2026-07-01T00:00:01Z' },
    ])
    await breakMetadata(partitions[2])

    const { ctx, stdout, stderr } = makeCtx({ cacheRoot, hypHome })
    assert.equal(await runPurge([path.join(root, NFC), '--yes', '--json'], ctx), 1)
    // Two partitions reached, one alias row each; the third was never read.
    assert.match(stderr.text, /note: at least 2 cached rows under a similarly spelled directory were left in place/)
    assert.ok(stderr.text.includes(`  ${alias}\n`), 'the note names the retained spelling')
    assert.ok(stderr.text.includes(`  ${purged}\n`), 'the resurrection warning names the purged directory')
    const receipt = JSON.parse(stdout.text)
    assert.equal(receipt.retainedAliasRows, 2)
    assert.deepEqual(receipt.retainedAliasCwds, [alias])
    assert.deepEqual(receipt.resurrectable, [purged])
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
    await fs.rm(projects, { recursive: true, force: true })
  }
})

// The predicate accepts a row before its batch commits, so visiting a cwd is
// not proof its rows were deleted. A delete that fails at the commit must not
// put its directory on the purged list.
test('an aborted purge never reports a directory whose delete did not return', { skip: process.platform === 'win32' && 'chmod 0o555 does not make a directory unwritable on win32' }, async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions')
  const cacheRoot = await makeTmpDir('abort-commit')
  const partitions = await seedWalk(cacheRoot, [
    { session_id: 's1', cwd: REPO_A, part_id: 'm1#0', timestamp: '2026-07-01T00:00:00Z' },
  ])
  const last = partitions[2]
  await appendRowsToSourceTable(cacheRoot, 'ai_gateway_messages', [path.basename(last)], COLUMNS, [
    { session_id: 's2', cwd: REPO_B, part_id: 'last-m2#0', timestamp: '2026-07-01T00:00:01Z' },
  ])
  // Readable, so the scan visits both rows; not writable, so the commit fails.
  const metadata = path.join(resolveIcebergDir(last), 'metadata')
  await fs.chmod(metadata, 0o555)
  t.after(async () => {
    await fs.chmod(metadata, 0o755)
    await fs.rm(cacheRoot, { recursive: true, force: true })
  })

  let thrown
  try {
    await purgeCache({ cacheRoot, target: { kind: 'all' } })
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, 'the failed commit aborts the run')
  assert.deepEqual(purgeObservationsFrom(thrown).purgedCwds, [REPO_A], 'only directories whose delete returned')
  const survivors = (await readRowsFromTable(resolveIcebergDir(last))).map(row => row.cwd).sort()
  assert.deepEqual(survivors, [REPO_A, REPO_B], 'the failed partition kept its rows')
})

// hyparam/hypaware#843 item 10: a yes also empties the capture spool for every
// session, so the question a person answers says so whenever there is
// something waiting in it. Wording from the UX pass on the fix.
// @ref LLP 0253#purge-and-detach-sweep [tests]: the sweep stays, and the confirmation names it
test('purgeQuestion names the unsaved recordings a yes deletes, only when there are some', () => {
  const session = /** @type {const} */ ({ kind: 'session', id: 'abc123' })
  assert.equal(purgeQuestion(session, [], false), 'Delete all cached rows for session abc123 from the local cache? [y/N] ')
  assert.equal(
    purgeQuestion(session, [], true),
    'Delete all cached rows for session abc123 from the local cache? This also deletes unsaved Claude Code recordings from every session. [y/N] '
  )
  assert.equal(
    purgeQuestion(session, ['prod'], true),
    'Delete all cached rows for session abc123 from the local cache and remotes prod? This also deletes unsaved Claude Code recordings on this machine, from every session. [y/N] '
  )
  assert.equal(
    purgeQuestion({ kind: 'all' }, [], true),
    'Delete ALL cached rows from the local cache? This also deletes unsaved Claude Code recordings. [y/N] '
  )
  assert.equal(
    purgeQuestion({ kind: 'subtree', path: REPO_B }, [], true),
    `Delete all cached rows under ${REPO_B} from the local cache? This also deletes unsaved Claude Code recordings from every session. [y/N] `
  )
})

test('captureSpoolHoldsFiles finds a waiting file and only a file', async () => {
  const hypHome = await makeTmpDir('spool-holds')
  try {
    const spoolDir = claudeBodySpoolDir(hypHome)
    assert.equal(await captureSpoolHoldsFiles(spoolDir), false, 'absent')
    await fs.mkdir(path.join(spoolDir, 'nested'), { recursive: true })
    assert.equal(await captureSpoolHoldsFiles(spoolDir), false, 'only an empty directory')
    await fs.writeFile(path.join(spoolDir, 'nested', 'req-1.json'), '{}')
    assert.equal(await captureSpoolHoldsFiles(spoolDir), true, 'a file one level down')
  } finally {
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})

/**
 * A terminal stdin that answers once.
 * @param {string} answer
 */
function ttyAnswering(answer) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true })
  setImmediate(() => stdin.end(`${answer}\n`))
  return stdin
}

test('an interactive purge asks about the unsaved recordings, and a no deletes neither', async () => {
  const cacheRoot = await makeTmpDir('cli-ask')
  const hypHome = await makeTmpDir('cli-ask-home')
  try {
    await seed(cacheRoot)
    const spoolDir = claudeBodySpoolDir(hypHome)
    await fs.mkdir(spoolDir, { recursive: true })
    await fs.writeFile(path.join(spoolDir, 'req-1.json'), '{"messages":["a raw prompt"]}')

    const no = makeCtx({ cacheRoot, hypHome })
    no.ctx.stdin = ttyAnswering('n')
    assert.equal(await runPurge([REPO_B], no.ctx), 0)
    assert.match(no.stderr.text, /This also deletes unsaved Claude Code recordings from every session\. \[y\/N\] $/)
    assert.match(no.stdout.text, /purge cancelled/)
    assert.deepEqual(await fs.readdir(spoolDir), ['req-1.json'], 'a no leaves the spool')
    assert.equal((await remainingRows(cacheRoot)).length, 4, 'a no leaves the rows')

    const yes = makeCtx({ cacheRoot, hypHome })
    yes.ctx.stdin = ttyAnswering('y')
    assert.equal(await runPurge([REPO_B], yes.ctx), 0)
    assert.deepEqual(await fs.readdir(spoolDir), [], 'a yes empties the spool, as before')
    assert.match(yes.stdout.text, /also deleted unsaved Claude Code recordings from every session \(1 file\)/)

    // Nothing waiting: the question is the old one.
    const quiet = makeCtx({ cacheRoot, hypHome })
    quiet.ctx.stdin = ttyAnswering('n')
    assert.equal(await runPurge([REPO_B], quiet.ctx), 0)
    assert.doesNotMatch(quiet.stderr.text, /Claude Code/)
  } finally {
    await fs.rm(cacheRoot, { recursive: true, force: true })
    await fs.rm(hypHome, { recursive: true, force: true })
  }
})
