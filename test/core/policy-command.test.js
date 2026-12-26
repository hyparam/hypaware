// @ts-check

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { registerCoreCommands } from '../../src/core/cli/core_commands.js'
import { dispatch } from '../../src/core/cli/dispatch.js'
import { devTelemetryDir } from '../../src/core/runtime/paths.js'
import { installObservability, readObservabilityEnv } from '../../src/core/observability/index.js'
import { createCommandRegistry } from '../../src/core/registry/commands.js'
import { createKernelRuntime } from '../../src/core/runtime/activation.js'
import {
  localOnlyListPath,
  readLocalOnlyEntries,
  writeLocalOnlyEntries,
} from '../../src/core/usage-policy/local_only.js'
import { clientSyncListPath, readClientSyncEntries } from '../../src/core/usage-policy/client_sync.js'
import { folderAskPath, readFolderAskMode } from '../../src/core/usage-policy/folder_ask.js'
import { centralSeedPath } from '../../src/core/config/apply.js'

/**
 * @import { CommandRegistration, CommandRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

// `hyp policy set/show/unset/list` (LLP 0110, LLP 0111, task T2): the
// class-neutral verb group over the machine-local class-per-entry store,
// mirroring test/core/ignore-private-sync-command.test.js for the new
// spellings, plus list and class-neutral unset coverage that has no flag-form
// counterpart. These verbs never touch the repo tree - the write target is a
// `HYP_HOME`-state JSON file - so every test roots the repo tree and the
// `HYP_HOME` state tree at two distinct temp directories.

/** @returns {{ write(chunk: unknown): boolean, text(): string }} */
function makeBuf() {
  let value = ''
  return {
    write(chunk) {
      value += String(chunk)
      return true
    },
    text() {
      return value
    },
  }
}

/** @param {string} value */
function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** @param {string} name */
function getCommand(name) {
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const command = registry.get(name)
  assert.ok(command, `${name} is registered`)
  return /** @type {CommandRegistration} */ (command)
}

/**
 * @param {string} name
 * @param {string[]} argv
 * @param {{ cwd: string, hypHome: string }} opts
 */
async function run(name, argv, opts) {
  const stdout = makeBuf()
  const stderr = makeBuf()
  const ctx = /** @type {any} */ ({
    stdout,
    stderr,
    cwd: opts.cwd,
    env: { HYP_HOME: opts.hypHome },
    config: { version: 2 },
    query: { getDataset: () => undefined, listDatasets: () => [] },
    storage: { cacheRoot: path.join(opts.cwd, '.cache'), pendingInfo: async () => ({ pending: false }) },
  })
  const code = await getCommand(name).run(argv, /** @type {CommandRunContext} */ (ctx))
  return { code, stdout: stdout.text(), stderr: stderr.text() }
}

/** @param {(dirs: { root: string, hypHome: string }) => Promise<void> | void} fn */
async function withSandbox(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'hyp-policy-repo-'))
  const hypHome = mkdtempSync(path.join(tmpdir(), 'hyp-policy-home-'))
  try {
    await fn({ root, hypHome })
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(hypHome, { recursive: true, force: true })
  }
}

/** @param {string} hypHome */
function stateDirOf(hypHome) {
  return path.join(hypHome, 'hypaware')
}

/* --------------------------------- policy set -------------------------------- */

test('hyp policy set <path> ignore marks the path ignore in the machine-local store, never touching the repo', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    mkdirSync(path.join(root, '.git'))

    const res = await run('policy set', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /marked .* as ignore/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'ignore' }])
    assert.ok(!existsSync(path.join(root, '.hypignore')), 'never writes a .hypignore dotfile')
  })
})

test('hyp policy set <path> ignore is idempotent: marking twice is a no-op success', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const first = await run('policy set', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(first.code, 0)

    const second = await run('policy set', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(second.code, 0)
    assert.match(second.stdout, /already ignore/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'ignore' }], 'no duplicate entry')
  })
})

test('hyp policy set <path> ignore upgrades an existing local-only entry to ignore', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'local-only' }] })

    const res = await run('policy set', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /marked .* as ignore/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'ignore' }])
  })
})

test('hyp policy set <path> ignore on a path a .hypignore marks too stores its entry and names the dotfile', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    writeFileSync(path.join(root, '.hypignore'), 'ignore\n')

    const res = await run('policy set', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^marked .* as ignore .* marks it too$/m)
    assert.match(res.stdout, new RegExp(path.join(root, '.hypignore').replace(/[.\\]/g, '\\$&')))

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'ignore' }], 'the entry holds by the path, also once the dotfile is gone')
  })
})

test('hyp policy set <path> sync writes an explicit full entry (the sync -> full token mapping)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy set', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /marked .* as sync/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'full' }], 'the store keeps speaking `full`; only the CLI token is `sync`')
  })
})

test('hyp policy set <path> sync is idempotent against an existing explicit full entry, but not against the mere implicit default', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const first = await run('policy set', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(first.code, 0)
    assert.match(first.stdout, /marked .* as sync/, 'no entry existed yet, so this must write, not no-op')

    const second = await run('policy set', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(second.code, 0)
    assert.match(second.stdout, /already sync/, 'now an explicit entry exists, so this is idempotent')

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'full' }], 'no duplicate entry')
  })
})

// Issue #393: a successful `policy set <path> sync` confirmed with the two
// internals the public verb exists to hide - the stored class (`full`) and the
// backing store file (`local-only.json`) - so a sync mark read as though it had
// become local-only. The human line speaks the CLI-edge vocabulary only.
test('hyp policy set <path> sync confirms in the public vocabulary and never names the backing store file', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy set', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.equal(res.stdout, `marked ${root} as sync (machine-local policy store)\n`)
    assert.doesNotMatch(res.stdout, /local-only\.json/, 'the backing store path is an implementation detail')
  })
})

// LLP 0111 #set: `set` was the only `policy` surface that didn't say a
// marking is machine-local (the no-op and `list` already do), so a bare
// `marked <p> as sync` gave no confirmation that nothing landed in the repo.
test('hyp policy set <path> ignore also names the marking as machine-local', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy set', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.equal(
      res.stdout,
      `marked ${root} as ignore (machine-local policy store)\n` +
        'To delete what was already recorded in ignored folders on this machine, run `hyp purge --ignored`.\n'
    )
  })
})

test('hyp policy set <path> sync twice reports the existing mark in the public vocabulary, naming the store neutrally', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await run('policy set', [root, 'sync'], { cwd: root, hypHome })

    const res = await run('policy set', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /already sync/)
    assert.doesNotMatch(res.stdout, /already full/)
    assert.doesNotMatch(res.stdout, /local-only\.json/)
  })
})

test('hyp policy set <path> local-only marks the path local-only', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy set', [root, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /marked .* as local-only/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: root, class: 'local-only' }])
  })
})

test('hyp policy set rejects an unknown class token with a usage error naming the three valid tokens', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy set', [root, 'private'], { cwd: root, hypHome })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /sync/)
    assert.match(res.stderr, /local-only/)
    assert.match(res.stderr, /ignore/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [], 'nothing is written on a rejected token')
  })
})

test('hyp policy set requires a path (bare class token alone is ambiguous, so it is rejected)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy set', ['sync'], { cwd: root, hypHome })
    assert.equal(res.code, 2)
  })
})

/* -------------------------------- policy show --------------------------------- */

test('hyp policy show [path] --json reports the stable machine-readable fields for a machine-local mark', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'ignore' }] })

    const next = await run('policy show', [root, '--json'], { cwd: root, hypHome })
    assert.equal(next.code, 0)

    const parsed = JSON.parse(next.stdout)
    assert.equal(parsed.class, 'ignore')
    assert.equal(parsed.source, 'machine-local')
    assert.equal(parsed.governedBy, localOnlyListPath(stateDirOf(hypHome)))
  })
})

test('hyp policy show defaults to cwd and names the dotfile source when a .hypignore governs', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    writeFileSync(path.join(root, '.hypignore'), 'ignore\n')

    const res = await run('policy show', ['--json'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.source, 'dotfile')
    assert.equal(parsed.class, 'ignore')
  })
})

// Issue #393: the human `policy show` printed the stored class and the store
// file path verbatim, so a synced folder read `class: full` governed by
// `local-only.json`. The `--json` shape must NOT move with it.
test('hyp policy show (human) renders a stored full entry as sync and names the store neutrally', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'full' }] })

    const res = await run('policy show', [root], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^class: sync$/m)
    assert.doesNotMatch(res.stdout, /^class: full$/m)
    assert.match(res.stdout, /^source: machine-local$/m, 'the source line is unchanged')
    assert.doesNotMatch(res.stdout, /local-only\.json/, 'the backing store path is an implementation detail')
  })
})

test('hyp policy show (human) keeps naming a governing dotfile by its real path', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    writeFileSync(path.join(root, '.hypignore'), 'ignore\n')

    const res = await run('policy show', [root], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^class: ignore$/m)
    assert.match(res.stdout, new RegExp(`^governed-by: ${escapeRe(path.join(root, '.hypignore'))}$`, 'm'))
  })
})

test('hyp policy show --json keeps the stored vocabulary and the store path (unchanged machine contract)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'full' }] })

    const next = await run('policy show', [root, '--json'], { cwd: root, hypHome })
    assert.equal(next.code, 0)

    const parsed = JSON.parse(next.stdout)
    assert.equal(parsed.class, 'full', 'the JSON keeps emitting the resolver vocabulary')
    assert.equal(parsed.governedBy, localOnlyListPath(stateDirOf(hypHome)), 'the JSON keeps emitting the store path')
    assert.equal(parsed.source, 'machine-local')
  })
})

test('hyp policy show names no source when nothing governs (the implicit default)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy show', [root, '--json'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.class, 'full')
    assert.equal(parsed.source, 'none')
  })
})

// The privacy skill reads `hyp policy show`'s human `class:` line to decide
// whether a directory has already been classified. Without a tell, an
// unmarked directory's implicit `full` default renders through the same
// `sync` token an explicit machine-local `full` mark would, so it would read
// as "the user already said sync" and get dropped from a review list even
// though nothing was ever recorded (review finding on #411).
test('hyp policy show (human) flags the implicit default so it cannot be mistaken for an explicit sync mark', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy show', [root], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^class: sync \(implicit default, not yet classified\)$/m)
    assert.match(res.stdout, /^source: none$/m)
  })
})

/* -------------------------------- policy unset --------------------------------- */

test('hyp policy unset <path> ignore (scoped) removes an ignore entry and is idempotent, leaving other classes untouched', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const other = path.join(root, 'other')
    mkdirSync(other, { recursive: true })
    await writeLocalOnlyEntries({
      stateDir: stateDirOf(hypHome),
      entries: [
        { dir: root, class: 'ignore' },
        { dir: other, class: 'local-only' },
      ],
    })

    const first = await run('policy unset', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(first.code, 0)
    assert.match(first.stdout, /removed 1 ignore entry/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: other, class: 'local-only' }], 'the unrelated local-only entry survives')

    const second = await run('policy unset', [root, 'ignore'], { cwd: root, hypHome })
    assert.equal(second.code, 0, 'unsetting an already-clean path still succeeds')
    assert.match(second.stdout, /not ignore/)
  })
})

test('hyp policy unset <path> sync (scoped) removes an explicit full entry and is idempotent', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'full' }] })

    const first = await run('policy unset', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(first.code, 0)
    assert.match(first.stdout, /removed 1 sync entry/)
    assert.deepEqual(await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) }), [])

    const second = await run('policy unset', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(second.code, 0)
    assert.match(second.stdout, /not sync/)
  })
})

// Issue #393: `unset` reported the stored class too.
test('hyp policy unset <path> sync reports removal and the no-op in the public vocabulary', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'full' }] })

    const first = await run('policy unset', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(first.code, 0)
    assert.doesNotMatch(first.stdout, /full/)

    const second = await run('policy unset', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(second.code, 0)
    assert.doesNotMatch(second.stdout, /full/)
  })
})

test('hyp policy unset <path> (class-neutral) names each removed entry class in the public vocabulary', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'full' }] })

    const res = await run('policy unset', [root], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /\(sync\)/)
    assert.doesNotMatch(res.stdout, /\(full\)/)
  })
})

test('hyp policy unset <path> (no trailing class token) is class-neutral: removes every machine-local entry governing the target', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const sub = path.join(root, 'a', 'b')
    mkdirSync(sub, { recursive: true })
    const unrelated = path.join(root, 'sibling')
    mkdirSync(unrelated)
    // Two entries of different classes both govern `sub` (via ancestry);
    // an unrelated sibling entry must survive untouched.
    await writeLocalOnlyEntries({
      stateDir: stateDirOf(hypHome),
      entries: [
        { dir: root, class: 'local-only' },
        { dir: unrelated, class: 'ignore' },
      ],
    })

    const res = await run('policy unset', [sub], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /removed 1 entry/)
    assert.match(res.stdout, /local-only/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: unrelated, class: 'ignore' }], 'only the entry governing sub is removed')
  })
})

test('hyp policy unset <path> (no trailing class token) removes multiple entries of different classes governing the same target', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    // Not physically realizable via the store's one-entry-per-dir shape at a
    // single dir, but an ancestor entry plus an exact-dir entry can both
    // govern the same target simultaneously.
    const sub = path.join(root, 'nested')
    mkdirSync(sub, { recursive: true })
    await writeLocalOnlyEntries({
      stateDir: stateDirOf(hypHome),
      entries: [
        { dir: root, class: 'local-only' },
        { dir: sub, class: 'ignore' },
      ],
    })

    const res = await run('policy unset', [sub], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /removed 2 entries/)

    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [], 'both the exact-dir entry and the governing ancestor entry are removed')
  })
})

test('hyp policy unset <path> (no trailing class token) on an already-clean path is a class-neutral no-op success', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy unset', [root], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /not governed/)
  })
})

test('hyp policy unset rejects an unknown trailing class token with a usage error naming the three valid tokens', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy unset', [root, 'private'], { cwd: root, hypHome })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /sync/)
    assert.match(res.stderr, /local-only/)
    assert.match(res.stderr, /ignore/)
  })
})

test('hyp policy unset requires a path', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy unset', [], { cwd: root, hypHome })
    assert.equal(res.code, 2)
  })
})

/* --------------------------------- policy list --------------------------------- */

test('hyp policy list --json enumerates every machine-local entry with the store path', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const other = path.join(root, 'other')
    mkdirSync(other, { recursive: true })
    await writeLocalOnlyEntries({
      stateDir: stateDirOf(hypHome),
      entries: [
        { dir: root, class: 'full' },
        { dir: other, class: 'ignore' },
      ],
    })

    const res = await run('policy list', ['--json'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.path, localOnlyListPath(stateDirOf(hypHome)))
    assert.deepEqual(parsed.entries, [
      { dir: root, class: 'full' },
      { dir: other, class: 'ignore' },
    ])
  })
})

test('hyp policy list --json on an empty store lists zero entries successfully', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy list', ['--json'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.deepEqual(parsed.entries, [])
    assert.equal(parsed.path, localOnlyListPath(stateDirOf(hypHome)))
  })
})

// Issue #393: the human listing rendered the stored class (`full (sync)`) and
// printed the store path bare. It now speaks the public vocabulary and labels
// the store; `--json` is unchanged (see the --json tests above).
test('hyp policy list (human) renders a full entry as sync and labels the store path', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyEntries({ stateDir: stateDirOf(hypHome), entries: [{ dir: root, class: 'full' }] })

    const res = await run('policy list', [], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, new RegExp(`^${escapeRe(root)}: sync$`, 'm'))
    assert.doesNotMatch(res.stdout, /: full/)
    assert.match(
      res.stdout,
      new RegExp(`^\\(policy store: ${escapeRe(localOnlyListPath(stateDirOf(hypHome)))}\\)$`, 'm'),
      'the store path is labelled, not dumped bare'
    )
  })
})

test('hyp policy list (human) on an empty store reports no entries without error, labelling the store path', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy list', [], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.equal(res.stdout, `no machine-local entries (policy store: ${localOnlyListPath(stateDirOf(hypHome))})\n`)
  })
})

/* --------------------------- corrupt store, policy edge --------------------------- */

// Review finding on #411: the corrupt-store error propagated from
// `readLocalOnlyEntries` (`LocalOnlyListUnreadableError`) named the store
// "the local-only list", the exact internal `policy` exists to stop naming.
// `policy show` / `policy list` must catch it and speak the same
// "machine-local policy store" wording every other `policy` line uses, while
// still naming the real file path so the user knows what to repair.
/** @param {string} hypHome */
function corruptStore(hypHome) {
  const listPath = localOnlyListPath(stateDirOf(hypHome))
  mkdirSync(path.dirname(listPath), { recursive: true })
  writeFileSync(listPath, '{ not valid json')
  return listPath
}

test('hyp policy show on a corrupt store fails with the policy-store wording, not "local-only list"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const listPath = corruptStore(hypHome)

    const res = await run('policy show', [root], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.equal(res.stderr, `error: the machine-local policy store at '${listPath}' is unreadable or malformed\n`)
    assert.doesNotMatch(res.stderr, /local-only list/)
  })
})

test('hyp policy list on a corrupt store fails with the policy-store wording, not "local-only list"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const listPath = corruptStore(hypHome)

    const res = await run('policy list', [], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.equal(res.stderr, `error: the machine-local policy store at '${listPath}' is unreadable or malformed\n`)
    assert.doesNotMatch(res.stderr, /local-only list/)
  })
})

test('hyp policy set on a corrupt store fails with the policy-store wording, not "local-only list"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const listPath = corruptStore(hypHome)

    const res = await run('policy set', [root, 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.equal(res.stderr, `error: the machine-local policy store at '${listPath}' is unreadable or malformed\n`)
    assert.doesNotMatch(res.stderr, /local-only list/)
  })
})

test('hyp policy unset on a corrupt store fails with the policy-store wording, not "local-only list"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const listPath = corruptStore(hypHome)

    const res = await run('policy unset', [root], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.equal(res.stderr, `error: the machine-local policy store at '${listPath}' is unreadable or malformed\n`)
    assert.doesNotMatch(res.stderr, /local-only list/)
  })
})

// Issue #413: because `reportUnreadableStore` returns an exit code instead of
// rethrowing, the corrupt-store failure never reaches the dispatcher's generic
// catch, so it lost the `error_kind` span attribute that catch attaches. The
// wording and the exit code are correct either way; what has to survive is the
// diagnostic attribute that lets someone find a corrupt policy store in
// telemetry rather than only seeing a nonzero exit. Asserted on the real
// emitted span (the dev-telemetry traces JSONL), through the real dispatcher.
test('hyp policy on a corrupt store tags the command span with the local_only_list_unreadable error_kind', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hyp-policy-repo-'))
  const hypHome = mkdtempSync(path.join(tmpdir(), 'hyp-policy-home-'))
  const env = {
    HYP_HOME: hypHome,
    HYP_DEV_TELEMETRY: '1',
    DEV_RUN_ID: 'policy-corrupt-store-error-kind',
  }
  const obsEnv = readObservabilityEnv(env)
  const obs = installObservability({ env: obsEnv })
  const stdout = makeBuf()
  const stderr = makeBuf()
  try {
    corruptStore(hypHome)
    const registry = createCommandRegistry()
    registerCoreCommands(registry)
    const kernel = createKernelRuntime({ commandRegistry: registry })

    // `list` reports the corrupt store from its own read; `show` reports it
    // from the catch around a delegated runner. Both shapes must carry it.
    for (const argv of [['policy', 'list'], ['policy', 'show', root]]) {
      const code = await dispatch(argv, {
        stdout: /** @type {any} */ (stdout),
        stderr: /** @type {any} */ (stderr),
        env,
        cwd: root,
        registry,
        kernel,
      })
      assert.equal(code, 1, `${argv.join(' ')} exits 1`)
    }

    await obs.shutdown()
    const traces = readJsonl(path.join(devTelemetryDir(obsEnv.stateDir), `traces-${process.pid}.jsonl`))
    for (const name of ['privacy list', 'privacy show']) {
      const span = traces.find((record) => (
        record.name === 'command.run' && record.attributes?.hyp_command === name
      ))
      assert.ok(span, `${name} command.run span not emitted`)
      assert.equal(span.attributes.error_kind, 'local_only_list_unreadable', `${name} names the failure`)
      // The already-correct signals stay exactly as they are.
      assert.equal(span.attributes.status, 'failed')
      assert.equal(span.attributes.exit_code, 1)
    }
  } finally {
    await obs.shutdown()
    rmSync(root, { recursive: true, force: true })
    rmSync(hypHome, { recursive: true, force: true })
  }
})

/**
 * @param {string} filePath
 * @returns {Record<string, any>[]}
 */
function readJsonl(filePath) {
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

/* ------------------------------ group registration ------------------------------ */

test('hyp policy (bare) renders group help listing set/show/unset/list', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy', [], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /set/)
    assert.match(res.stdout, /show/)
    assert.match(res.stdout, /unset/)
    assert.match(res.stdout, /list/)
  })
})

/* ------------------------------ policy client (LLP 0188) ------------------------------ */

test('hyp policy client: empty store lists nothing opted out and names the store', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy client', [], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /no clients are kept local-only/)
    assert.match(res.stdout, /machine-local client policy store/)
  })
})

test('hyp policy client <name> local-only writes the opt-out; show and list reflect it; sync removes it', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir

    const set = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(set.code, 0, set.stderr)
    assert.match(set.stdout, /openclaw: local-only/)
    assert.match(set.stdout, /rows already exported are not recalled/)
    assert.deepEqual(await readClientSyncEntries({ stateDir }), [
      { source: 'openclaw', class: 'local-only' },
    ])

    const show = await run('policy client', ['openclaw'], { cwd: root, hypHome })
    assert.equal(show.code, 0)
    assert.match(show.stdout, /openclaw: local-only/)

    const list = await run('policy client', [], { cwd: root, hypHome })
    assert.match(list.stdout, /clients kept local-only: openclaw/)

    const unset = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(unset.code, 0)
    assert.match(unset.stdout, /openclaw: sync/)
    // @ref LLP 0345#command [tests]: the future-only policy flip points at the
    // explicit retained-history path instead of silently uploading anything.
    assert.match(unset.stdout, /future openclaw rows sync/)
    assert.match(unset.stdout, /hyp sync --history openclaw/)
    assert.deepEqual(await readClientSyncEntries({ stateDir }), [])

    const again = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(again.code, 0, 'sync on a non-opted-out client is an idempotent no-op')
    assert.match(again.stdout, /default, unchanged/)
  })
})

// The two `--json` shapes (LLP 0188 #opt-out): the enumerate form
// ({ entries, path }) and the single-client form ({ source, state, managed,
// path }). Pinned as parsed whole objects, not substrings, so a field
// rename breaks here instead of in a consumer.
test('hyp policy client --json: both shapes are stable, before and after an opt-out', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir
    const storePath = clientSyncListPath(stateDir)

    const emptyList = await run('policy client', ['--json'], { cwd: root, hypHome })
    assert.equal(emptyList.code, 0)
    assert.deepEqual(JSON.parse(emptyList.stdout), { entries: [], path: storePath })

    const showDefault = await run('policy client', ['openclaw', '--json'], { cwd: root, hypHome })
    assert.equal(showDefault.code, 0)
    assert.deepEqual(JSON.parse(showDefault.stdout), {
      source: 'openclaw', state: 'sync', managed: false, path: storePath,
    })

    const set = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(set.code, 0, set.stderr)

    const list = await run('policy client', ['--json'], { cwd: root, hypHome })
    assert.deepEqual(JSON.parse(list.stdout), {
      entries: [{ source: 'openclaw', class: 'local-only' }], path: storePath,
    })

    const show = await run('policy client', ['openclaw', '--json'], { cwd: root, hypHome })
    assert.deepEqual(JSON.parse(show.stdout), {
      source: 'openclaw', state: 'local-only', managed: false, path: storePath,
    })
  })
})

test('hyp policy client with an unknown name exits 2 and names known ids', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy client', ['not-a-client', 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /unknown client 'not-a-client'/)
    assert.match(res.stderr, /openclaw/)
  })
})

test('hyp policy client refuses to opt out a central-configured source (LLP 0188 #locked)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir
    const seedPath = centralSeedPath(stateDir)
    mkdirSync(path.dirname(seedPath), { recursive: true })
    writeFileSync(seedPath, JSON.stringify({
      version: 2,
      plugins: [{ name: '@hypaware/claude' }],
    }))

    const res = await run('policy client', ['claude', 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.match(res.stderr, /managed by your team and always syncs/)
    assert.equal(await readClientSyncEntries({ stateDir }), null, 'nothing was written')

    const show = await run('policy client', ['claude'], { cwd: root, hypHome })
    assert.match(show.stdout, /claude: sync \(managed by your team\)/)

    // A non-central source on the same machine still opts out fine.
    const other = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(other.code, 0, other.stderr)
  })
})

/**
 * Enroll the sandbox machine: a central config layer whose `@hypaware/central`
 * sinks target `urls`, which is what `hyp privacy client` reads to name where
 * this machine's rows go. `plugins` are the extra central-layer plugin
 * declarations that make a client org-managed (LLP 0188 #locked).
 *
 * @param {string} hypHome
 * @param {{ urls?: string[], plugins?: string[] }} [layer]
 */
function enrollMachine(hypHome, layer = {}) {
  const seedPath = centralSeedPath(stateDirOf(hypHome))
  mkdirSync(path.dirname(seedPath), { recursive: true })
  /** @type {Record<string, unknown>} */
  const sinks = {}
  for (const [i, url] of (layer.urls ?? []).entries()) {
    sinks[`forward${i}`] = { plugin: '@hypaware/central', config: { url, identity: {} } }
  }
  writeFileSync(seedPath, JSON.stringify({
    version: 2,
    plugins: [{ name: '@hypaware/central' }, ...(layer.plugins ?? []).map((name) => ({ name }))],
    sinks,
  }))
}

// Issue #2211: every destination-bearing line of this verb said "the cloud" on
// a machine that may be enrolled at a server the hosted product has never heard
// of (LLP 0134 #custom-url-deferred). Both write lanes are checked from one
// enrollment, and the sweep for /cloud/i is what catches a second vocabulary
// surviving in one line while the other is fixed.
test('hyp privacy client names the self-hosted server its rows go to, never "the cloud"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://hyp.acme.dev'], plugins: ['@hypaware/claude'] })

    // The locked refusal: the source the org set always syncs - to the org's
    // own server, which is the only place this machine forwards.
    const locked = await run('policy client', ['claude', 'local-only'], { cwd: root, hypHome })
    assert.equal(locked.code, 1)
    assert.equal(locked.stderr, "error: 'claude' is managed by your team and always syncs to hyp.acme.dev\n")

    const out = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(out.code, 0, out.stderr)
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    // The receipt itself, pinned as a whole line: a bare substring match
    // would pass on "sync to hyp.acme.dev and the cloud".
    assert.match(res.stdout, /^ {2}future openclaw rows sync to hyp\.acme\.dev$/m)

    const printed = [locked.stdout, locked.stderr, out.stdout, res.stdout].join('')
    assert.equal(/cloud/i.test(printed), false,
      'a destination-bearing line still says "the cloud": ' + JSON.stringify(printed))
  })
})

// The hosted default keeps its product name, under either of its hosts, and
// two origins that are the same server are named once (the dedupe): a machine
// enrolled under the previous host must not read "HypAware Cloud and
// HypAware Cloud".
test('hyp privacy client names a built-in enrollment HypAware Cloud, once, under either host', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://api.hypaware.ai'] })
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /^ {2}future openclaw rows sync to HypAware Cloud$/m)
  })
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://hypaware.hyperparam.app', 'https://api.hypaware.ai'] })
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.match(res.stdout, /^ {2}future openclaw rows sync to HypAware Cloud$/m)
  })
})

// Several destinations all receive the rows, so the receipt names all of
// them: naming the first alone would under-disclose.
test('hyp privacy client names every server the machine forwards to', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://hyp.acme.dev', 'https://hyp.beta.dev:8443'] })
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /^ {2}future openclaw rows sync to hyp\.acme\.dev and hyp\.beta\.dev:8443$/m)
  })
})

// The unnameable cases get one spelling, the same one the classification
// prompt uses: a machine with no central layer, and a layer whose sink URL
// does not parse (whose raw value must never reach the copy).
test('hyp privacy client falls back to "your HypAware server" when nothing nameable is configured', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const out = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stdout, /^ {2}this machine is not connected to a HypAware server; /m)
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.match(res.stdout, /^ {2}future openclaw rows sync to your HypAware server$/m)
    assert.equal(/cloud/i.test(out.stdout + res.stdout), false, out.stdout + res.stdout)
  })
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['not a url'] })
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.match(res.stdout, /^ {2}future openclaw rows sync to your HypAware server$/m)
    assert.doesNotMatch(res.stdout, /not a url/)
  })
})

// Issue #2223: a central layer on disk that does not parse resolves to the
// same `centralConfig: null` an absent one does, and `readCentralEnrollment`'s
// `unreadable` record is what keeps an enrollment nobody can read from being
// reported as no enrollment at all.
test('hyp privacy client says an unreadable central layer cannot be read, not "not connected"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = stateDirOf(hypHome)
    const seedPath = centralSeedPath(stateDir)
    mkdirSync(path.dirname(seedPath), { recursive: true })
    writeFileSync(seedPath, '{ this is not json')

    const out = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stdout, /^openclaw: local-only$/m, 'the opt-out is still written')
    assert.deepEqual(await readClientSyncEntries({ stateDir }), [{ source: 'openclaw', class: 'local-only' }])
    assert.doesNotMatch(out.stdout, /not connected to a HypAware server/)
    assert.match(out.stdout, new RegExp('^ {2}the config managed by your team \\(' + escapeRe(seedPath) + '\\) cannot be read', 'm'))
  })
})

/**
 * Write the machine's local config layer with a hand-authored central sink per
 * URL, keyed apart from the enrollment's so the two layers merge rather than
 * one overriding the other.
 *
 * @param {string} hypHome
 * @param {string[]} urls
 */
function writeLocalForwarders(hypHome, urls) {
  /** @type {Record<string, unknown>} */
  const sinks = {}
  for (const [i, url] of urls.entries()) {
    sinks[`mine${i}`] = { plugin: '@hypaware/central', config: { url, identity: {} } }
  }
  writeFileSync(path.join(hypHome, 'hypaware-config.json'), JSON.stringify({
    version: 2,
    plugins: [{ name: '@hypaware/central' }],
    sinks,
  }))
}

// Issue #2249: the receipt read its destinations from the central layer alone,
// while rows forward through every `@hypaware/central` sink of the effective
// config. A local sink is named alongside the enrollment's, and the same server
// reached from both layers is named once.
test('hyp privacy client names destinations from both config layers', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://hyp.acme.dev'] })
    writeLocalForwarders(hypHome, ['https://hyp.mine.dev'])
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /^ {2}future openclaw rows sync to hyp\.acme\.dev and hyp\.mine\.dev$/m)
  })
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://hyp.acme.dev'] })
    writeLocalForwarders(hypHome, ['https://hyp.acme.dev'])
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.match(res.stdout, /^ {2}future openclaw rows sync to hyp\.acme\.dev$/m)
  })
})

// A machine with no enrollment that forwards through a local sink is
// connected: "not connected" there would tell the user the opt-out is moot.
test('hyp privacy client does not call a machine forwarding through a local sink "not connected"', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    writeLocalForwarders(hypHome, ['https://hyp.mine.dev'])
    const out = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(out.code, 0, out.stderr)
    assert.doesNotMatch(out.stdout, /not connected/)
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.match(res.stdout, /^ {2}future openclaw rows sync to hyp\.mine\.dev$/m)
  })
})

// Issue #2235: with a layer that cannot be read, the sync receipt cannot know
// every destination. It names the readable ones as known, says the rest cannot
// be verified, and never echoes the unreadable file.
test('hyp privacy client qualifies the sync receipt while a config layer cannot be read', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    enrollMachine(hypHome, { urls: ['https://hyp.acme.dev'] })
    const localPath = path.join(hypHome, 'hypaware-config.json')
    writeFileSync(localPath, '{ secret-ish not json')
    const out = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stdout, new RegExp('^ {2}the local config \\(' + escapeRe(localPath) + '\\) cannot be read, so this machine\'s destinations beyond hyp\\.acme\\.dev cannot be verified', 'm'))
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    assert.doesNotMatch(res.stdout, /^ {2}future openclaw rows sync to /m)
    assert.match(res.stdout, new RegExp('^ {2}future openclaw rows are eligible to sync, including to hyp\\.acme\\.dev; the local config \\(' + escapeRe(localPath) + '\\) cannot be read', 'm'))
    assert.doesNotMatch(out.stdout + res.stdout, /secret-ish/)
  })
  await withSandbox(async ({ root, hypHome }) => {
    const seedPath = centralSeedPath(stateDirOf(hypHome))
    mkdirSync(path.dirname(seedPath), { recursive: true })
    writeFileSync(seedPath, '{ secret-ish not json')
    await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    const res = await run('policy client', ['openclaw', 'sync'], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /^openclaw: sync$/m, 'the removal is still recorded')
    assert.deepEqual(await readClientSyncEntries({ stateDir: stateDirOf(hypHome) }), [])
    assert.doesNotMatch(res.stdout, /sync to your HypAware server/)
    assert.match(res.stdout, new RegExp('^ {2}future openclaw rows are eligible to sync, but the config managed by your team \\(' + escapeRe(seedPath) + '\\) cannot be read, so where they go cannot be verified$', 'm'))
    assert.doesNotMatch(res.stdout, /secret-ish/)
  })
})

test('hyp policy client fails loudly on a corrupt store', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir
    const storePath = clientSyncListPath(stateDir)
    mkdirSync(path.dirname(storePath), { recursive: true })
    writeFileSync(storePath, '{ nope')

    const res = await run('policy client', ['openclaw', 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.match(res.stderr, /machine-local client policy store/)
    assert.match(res.stderr, /unreadable or malformed/)
    assert.equal(readFileSync(storePath, 'utf8'), '{ nope', 'the corrupt store is never overwritten')
  })
})

test('hyp policy list includes the clients section, text and --json', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir
    await run('policy client', ['hermes', 'local-only'], { cwd: root, hypHome })
    await run('policy set', [path.join(root, 'proj'), 'local-only'], { cwd: root, hypHome })

    const text = await run('policy list', [], { cwd: root, hypHome })
    assert.equal(text.code, 0)
    assert.match(text.stdout, /clients kept local-only: hermes/)

    const json = await run('policy list', ['--json'], { cwd: root, hypHome })
    const parsed = JSON.parse(json.stdout)
    assert.deepEqual(parsed.clients.entries, [{ source: 'hermes', class: 'local-only' }])
    assert.equal(parsed.clients.path, clientSyncListPath(stateDir))
    assert.equal(parsed.entries.length, 1, 'the directory entries are unchanged')
  })
})

/* ------------------------------ policy folders (LLP 0200) ------------------------------ */

// The standing answer to the session-start classification question: whether a
// session opened in an unclassified folder is asked how to handle it, or lets
// it sync under the implicit default without asking. The verb gates the
// question alone - no directory entry, no `.hypignore`, and no export-seam
// behavior moves with it.
// @ref LLP 0200#cli [tests]:

test('hyp policy folders: with nothing set, reports the sync default and names the store', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir

    const res = await run('policy folders', [], { cwd: root, hypHome })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /new folders: sync/, 'sync is the product default (LLP 0200 #default)')
    assert.match(res.stdout, new RegExp(escapeRe(folderAskPath(stateDir))))
    assert.ok(!existsSync(folderAskPath(stateDir)), 'reporting never stamps the preference')
  })
})

test('hyp policy folders ask buys the per-folder question; folders sync retires it again', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir

    const on = await run('policy folders', ['ask'], { cwd: root, hypHome })
    assert.equal(on.code, 0, on.stderr)
    assert.match(on.stdout, /nothing is collected from a new folder/)
    assert.equal(await readFolderAskMode({ stateDir }), 'ask')

    const report = await run('policy folders', [], { cwd: root, hypHome })
    assert.match(report.stdout, /new folders: ask/)

    const off = await run('policy folders', ['sync'], { cwd: root, hypHome })
    assert.equal(off.code, 0, off.stderr)
    assert.match(off.stdout, /new folders: sync - they sync without asking/)
    // Going back to sync is the direction that changes what leaves the
    // machine, so it says what did not change with it.
    assert.match(off.stdout, /folders you already marked keep their class/)
    assert.equal(await readFolderAskMode({ stateDir }), 'sync')
  })
})

test('hyp policy folders is idempotent and never touches the directory store', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir
    await run('policy set', [root, 'local-only'], { cwd: root, hypHome })

    for (const _ of [0, 1]) {
      const res = await run('policy folders', ['ask'], { cwd: root, hypHome })
      assert.equal(res.code, 0, res.stderr)
    }
    assert.equal(await readFolderAskMode({ stateDir }), 'ask')
    assert.deepEqual(
      await readLocalOnlyEntries({ stateDir }),
      [{ dir: root, class: 'local-only' }],
      'moving the question leaves every classification exactly as it was'
    )
  })
})

test('hyp policy folders --json emits the mode and the store path, both shapes', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir

    const before = await run('policy folders', ['--json'], { cwd: root, hypHome })
    assert.deepEqual(JSON.parse(before.stdout), { mode: 'sync', path: folderAskPath(stateDir) })

    const written = await run('policy folders', ['ask', '--json'], { cwd: root, hypHome })
    // Turning the ask on reports how many recorded folders it kept (LLP 0623 #said).
    assert.deepEqual(JSON.parse(written.stdout), { mode: 'ask', path: folderAskPath(stateDir), marked: 0 })
  })
})

test('hyp policy folders rejects an unknown mode with a usage error', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const res = await run('policy folders', ['never'], { cwd: root, hypHome })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /error:/)
    assert.ok(!existsSync(folderAskPath(stateDirOf(hypHome))), 'a rejected mode is never persisted')
  })
})

test('hyp policy folders fails loudly on a corrupt preference and names the repair', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const prefPath = folderAskPath(stateDirOf(hypHome))
    mkdirSync(path.dirname(prefPath), { recursive: true })
    writeFileSync(prefPath, '{ nope')

    const res = await run('policy folders', [], { cwd: root, hypHome })
    assert.equal(res.code, 1)
    assert.match(res.stderr, /unreadable or malformed/)
    assert.match(res.stderr, /hyp privacy folders ask/)
    assert.equal(readFileSync(prefPath, 'utf8'), '{ nope', 'never overwritten by the read path')

    // The write path is the documented repair and must work over the corrupt file.
    const repair = await run('policy folders', ['ask'], { cwd: root, hypHome })
    assert.equal(repair.code, 0, repair.stderr)
    assert.equal(await readFolderAskMode({ stateDir: stateDirOf(hypHome) }), 'ask')
  })
})

test('hyp policy list surfaces the per-folder ask when it is on, text and --json', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const stateDir = readObservabilityEnv({ HYP_HOME: hypHome }).stateDir

    // The default is not worth a line: `list` shows what the user changed.
    const quiet = await run('policy list', ['--json'], { cwd: root, hypHome })
    assert.deepEqual(JSON.parse(quiet.stdout).folders, { mode: 'sync', path: folderAskPath(stateDir) })
    const quietText = await run('policy list', [], { cwd: root, hypHome })
    assert.match(quietText.stdout, /no machine-local entries/)
    assert.ok(!/new folders/.test(quietText.stdout))

    await run('policy folders', ['ask'], { cwd: root, hypHome })
    const text = await run('policy list', [], { cwd: root, hypHome })
    assert.equal(text.code, 0)
    assert.match(text.stdout, /new folders: ask/)

    const json = await run('policy list', ['--json'], { cwd: root, hypHome })
    assert.deepEqual(JSON.parse(json.stdout).folders, { mode: 'ask', path: folderAskPath(stateDir) })
  })
})
