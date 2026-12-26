// @ts-check

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { asyncRow } from 'squirreling'

import { registerCoreCommands } from '../../src/core/cli/core_commands.js'
import { createCommandRegistry } from '../../src/core/registry/commands.js'
import {
  localOnlyListPath,
  readLocalOnlyDirs,
  readLocalOnlyEntries,
  writeLocalOnlyDirs,
} from '../../src/core/usage-policy/local_only.js'
import { runPolicySet } from '../../src/core/commands/policy.js'

/**
 * @import { CommandRegistration, CommandRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

// `hyp privacy set <path> local-only` / `hyp privacy unset <path> local-only` (LLP 0081 T6,
// LLP 0072 #cli): the durable, non-login authoring path over the
// machine-local `local-only` list (LLP 0071). Unlike `test/core/ignore-command.test.js`
// (the dotfile verbs), these commands never touch the repo tree, the write
// target is a `HYP_HOME`-state JSON file, so every test roots the repo tree
// and the `HYP_HOME` state tree at two distinct temp directories, asserting
// the repo tree is never touched (R4).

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

/** @param {string} name */
function getCommand(name) {
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const command = registry.get(name)
  assert.ok(command, `${name} is registered`)
  return /** @type {CommandRegistration} */ (command)
}

/**
 * Run a registered command body the same way dispatch would, against a fake
 * CommandRunContext rooted at `cwd`, with `env.HYP_HOME` pointed at a
 * sandboxed state tree so the local-only list never touches the real
 * machine's `~/.hyp`.
 *
 * @param {string} name
 * @param {string[]} argv
 * @param {{ cwd: string, hypHome: string, query?: unknown, storage?: unknown }} opts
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
    query: opts.query ?? { getDataset: () => undefined, listDatasets: () => [] },
    storage: opts.storage ?? { cacheRoot: path.join(opts.cwd, '.cache'), pendingInfo: async () => ({ pending: false }) },
  })
  const code = await getCommand(name).run(argv, /** @type {CommandRunContext} */ (ctx))
  return { code, stdout: stdout.text(), stderr: stderr.text() }
}

/** @param {(dirs: { root: string, hypHome: string }) => Promise<void> | void} fn */
async function withSandbox(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'hypign-lo-repo-'))
  const hypHome = mkdtempSync(path.join(tmpdir(), 'hypign-lo-home-'))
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

/* ---------------------------- ignore --local-only -------------------------- */

test('hyp privacy set <path> local-only adds the explicitly selected git repo root to the machine-local list, never touching the repo', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    mkdirSync(path.join(root, '.git'))
    const sub = path.join(root, 'src', 'deep')
    mkdirSync(sub, { recursive: true })

    const res = await run('privacy set', [root, 'local-only'], { cwd: sub, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /marked .* as local-only/)

    const dirs = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(dirs, [root])

    // Never writes into the repo (R4): no new file anywhere under root.
    assert.ok(!existsSync(path.join(root, '.hypignore')))
    assert.deepEqual(readdirSync(path.join(root, 'src')), ['deep'])
  })
})

test('hyp privacy set <path> local-only [path] marks exactly the requested directory', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    mkdirSync(path.join(root, '.git'))
    const target = path.join(root, 'pkg')
    mkdirSync(target)

    const res = await run('privacy set', [target, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const dirs = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(dirs, [target])
  })
})

test('hyp privacy set <path> local-only accepts a nonexistent, non-repo path (R4)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const target = path.join(root, 'never', 'created')

    const res = await run('privacy set', [target, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.ok(!existsSync(target), 'the target itself is never created')

    const dirs = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(dirs, [target])
  })
})

test('hyp privacy set <path> local-only is idempotent: adding the same directory twice is a no-op success', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    mkdirSync(path.join(root, '.git'))

    const first = await run('privacy set', [root, 'local-only'], { cwd: root, hypHome })
    assert.equal(first.code, 0)
    const after1 = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(after1, [root])

    const second = await run('privacy set', [root, 'local-only'], { cwd: root, hypHome })
    assert.equal(second.code, 0)
    assert.match(second.stdout, /already local-only/)
    const after2 = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(after2, [root], 'no duplicate entry')
  })
})

test('hyp privacy set <path> local-only on a directory under an already-listed ancestor is a no-op (ancestor-governed)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    mkdirSync(path.join(root, '.git'))
    const sub = path.join(root, 'a', 'b')
    mkdirSync(sub, { recursive: true })

    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [root] })

    // An explicit path prevents the repo-root default from re-deriving
    // `root`; the ancestor-governed check must still catch it.
    const res = await run('privacy set', [sub, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /already local-only/)
    assert.match(res.stdout, /machine-local policy store/)

    const dirs = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(dirs, [root], 'the sub-directory is not added; the ancestor entry alone still governs it')
  })
})

test('hyp privacy set <path> local-only under a stricter .hypignore stores its entry and says that the dotfile still decides', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    mkdirSync(path.join(root, '.git'))
    writeFileSync(path.join(root, '.hypignore'), 'ignore\n')

    const res = await run('privacy set', [root, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^marked .* as local-only .* but it is still ignore: /)
    assert.match(res.stdout, new RegExp(path.join(root, '.hypignore').replace(/[.\\]/g, '\\$&')))

    const dirs = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(dirs, [root], 'the entry holds by the path, also once the dotfile is gone')
  })
})

/* --------------------------- unignore --local-only -------------------------- */

test('hyp privacy unset <path> local-only removes an exact entry and is idempotent', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [root] })

    const first = await run('privacy unset', [root, 'local-only'], { cwd: root, hypHome })
    assert.equal(first.code, 0)
    assert.match(first.stdout, /removed 1 local-only entry/)
    assert.deepEqual(await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) }), [])

    const second = await run('privacy unset', [root, 'local-only'], { cwd: root, hypHome })
    assert.equal(second.code, 0, 'unignoring an already-clean path still succeeds (R5)')
    assert.match(second.stdout, /not local-only/)
  })
})

test('hyp privacy unset <path> local-only [path] removes every governing (equal-or-ancestor) entry', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const sub = path.join(root, 'a', 'b')
    mkdirSync(sub, { recursive: true })
    const unrelated = path.join(root, 'sibling')
    mkdirSync(unrelated)

    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [root, unrelated] })

    const res = await run('privacy unset', [sub, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, new RegExp(root.replace(/[.\\]/g, '\\$&')))

    const dirs = await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(dirs, [unrelated], 'the ancestor entry governing sub is removed; the unrelated sibling entry is preserved')
  })
})

test('hyp privacy unset <path> local-only does not remove a sibling that merely shares a string prefix', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const scope = path.join(root, 'my_app')
    const sibling = path.join(root, 'myXapp')
    mkdirSync(scope, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [sibling] })

    const res = await run('privacy unset', [scope, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /not local-only/)
    assert.deepEqual(await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) }), [sibling])
  })
})

// The CLI's view of the machine-local store has to agree with the resolver's,
// or a user can be told a directory is unmarked while the gate is enforcing a
// mark on it (or end up with two entries governing one directory at different
// classes). Real `symlink(2)`, because the defect these guard is that
// `path.resolve` is lexical.
//
// @ref LLP 0050#canonicalization [tests]: marking and unmarking identify a directory, not a spelling

test('hyp privacy set <path> ignore on the real path upgrades an entry declared by its symlink spelling, not duplicating it', async () => {
  await withSandbox(async ({ root: sandbox, hypHome }) => {
    const root = realpathSync(sandbox)
    const real = path.join(root, 'real', 'proj')
    mkdirSync(real, { recursive: true })
    const link = path.join(root, 'link')
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : null)
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [link] })

    const res = await run('privacy set', [real, 'ignore'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const entries = await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) })
    assert.deepEqual(entries, [{ dir: real, class: 'ignore' }], 'the one entry for that directory now says ignore')
  })
})

test('hyp privacy unset <path> local-only by symlink spelling removes an entry declared canonically', async () => {
  await withSandbox(async ({ root: sandbox, hypHome }) => {
    const root = realpathSync(sandbox)
    const real = path.join(root, 'real', 'proj')
    mkdirSync(real, { recursive: true })
    const link = path.join(root, 'link')
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : null)
    const unrelated = path.join(root, 'other')
    mkdirSync(unrelated)
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [real, unrelated] })

    const res = await run('privacy unset', [link, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.deepEqual(
      await readLocalOnlyDirs({ stateDir: stateDirOf(hypHome) }),
      [unrelated],
      'the entry governing that directory is gone; the unrelated one survives'
    )
  })
})

/* ------------------------------ ignore --check ------------------------------ */

test('hyp privacy show reports the local-only class and the list file as the governor', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [root] })

    const res = await run('privacy show', [], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /class: local-only/)
    assert.match(res.stdout, /ignored: no/, 'local-only is not the (fully suppressed) ignore class')
    assert.match(res.stdout, /machine-local policy store/)
  })
})

test('hyp privacy show --json reports local-only class + governedBy pointing at the list file', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const sub = path.join(root, 'nested')
    mkdirSync(sub, { recursive: true })
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [root] })

    const res = await run('privacy show', ['--json'], { cwd: sub, hypHome })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.class, 'local-only')
    assert.equal(parsed.ignored, false)
    assert.equal(parsed.governedBy, localOnlyListPath(stateDirOf(hypHome)))
  })
})

test('hyp privacy show still reports the dotfile ignore class + its governing file (unaffected by an empty list)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    writeFileSync(path.join(root, '.hypignore'), 'ignore\n')

    const res = await run('privacy show', ['--json'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.class, 'ignore')
    assert.equal(parsed.ignored, true)
    assert.equal(parsed.governedBy, path.join(root, '.hypignore'))
  })
})

test('hyp privacy show counts residual cached rows for a local-only scope (recorded, withheld from forwarding)', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const scope = path.join(root, 'proj')
    mkdirSync(scope, { recursive: true })
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [scope] })

    const rows = [
      { cwd: scope, repo_root: scope },
      { cwd: path.join(scope, 'src'), repo_root: scope },
      { cwd: '/elsewhere', repo_root: '/elsewhere' },
    ]
    const { query, storage } = makeAiGatewayCache(rows)

    const res = await run('privacy show', ['--json'], { cwd: scope, hypHome, query, storage })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.class, 'local-only')
    assert.equal(parsed.residualCachedRows, 2)
  })
})

test('hyp privacy show on a clean path with a populated-but-non-matching list reports full/no residue', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const other = path.join(root, 'other-project')
    mkdirSync(other, { recursive: true })
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [other] })

    const res = await run('privacy show', [], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /class: sync/)
    assert.match(res.stdout, /governed-by: \(none\)/)
    assert.match(res.stdout, /residual-cached-rows: 0/)
  })
})

test('hyp privacy show scopes the residual count to the entry the gate used, not the longest declared string', async () => {
  await withSandbox(async ({ root: sandbox, hypHome }) => {
    const root = realpathSync(sandbox)
    const scope = path.join(root, 'r')
    const deep = path.join(scope, 'p', 'deep')
    mkdirSync(deep, { recursive: true })
    // The link's *declared* spelling is the longest string in the store, but
    // the entry the resolver's verdict came from is `<root>/r`. Scoping the
    // residual count by "longest declared string" counts rows under the link
    // path, which nothing was ever recorded under, and reports 0.
    const link = path.join(root, 'a-very-long-link-name')
    symlinkSync(path.join(scope, 'p'), link, process.platform === 'win32' ? 'junction' : null)
    await writeLocalOnlyDirs({ stateDir: stateDirOf(hypHome), dirs: [link, scope] })

    const { query, storage } = makeAiGatewayCache([
      { cwd: deep, repo_root: scope },
      { cwd: path.join(scope, 'src'), repo_root: scope },
      { cwd: '/elsewhere', repo_root: '/elsewhere' },
    ])

    const res = await run('privacy show', ['--json'], { cwd: deep, hypHome, query, storage })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.class, 'local-only')
    assert.equal(parsed.residualCachedRows, 2, 'both rows under the governing entry are counted')
  })
})

/* --------------------- the folder ask as a collection rule --------------------- */

test('hyp privacy folders ask keeps the folders already recorded and leaves new ones waiting', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const recorded = path.join(root, 'recorded')
    const fresh = path.join(root, 'fresh')
    mkdirSync(recorded, { recursive: true })
    mkdirSync(fresh, { recursive: true })
    const { query, storage } = makeAiGatewayCache([
      { cwd: recorded, repo_root: recorded },
      { cwd: recorded, repo_root: recorded },
      { cwd: path.join(recorded, 'src'), repo_root: recorded },
    ])

    // LLP 0623 #rule: one entry for the tree, however many rows and subfolders it has.
    const res = await run('privacy folders', ['ask', '--json'], { cwd: root, hypHome, query, storage })
    assert.equal(res.code, 0, res.stderr)
    assert.equal(JSON.parse(res.stdout).marked, 1)
    assert.deepEqual(await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) }), [{ dir: recorded, class: 'full' }])

    const kept = JSON.parse((await run('privacy show', ['--json'], { cwd: path.join(recorded, 'src'), hypHome, query, storage })).stdout)
    assert.equal(kept.class, 'full')
    assert.equal(kept.source, 'machine-local')

    // LLP 0622 #rule: a folder the machine has not seen is not collected, and
    // #copy: `show` says that is because nobody answered, with no purge hint.
    const waiting = await run('privacy show', [], { cwd: fresh, hypHome, query, storage })
    assert.match(waiting.stdout, /class: ignore \(not yet classified, so not collected/)
    assert.match(waiting.stdout, /source: none/)
    assert.match(waiting.stdout, /^ignored: no, waiting for an answer \(not collected until then\)$/m)
    assert.doesNotMatch(waiting.stdout, /hyp purge/)
  })
})

/**
 * Run `privacy set` with a recording stand-in for the history import, so a
 * test never starts a real background process.
 *
 * @param {string[]} argv
 * @param {{ cwd: string, hypHome: string }} opts
 */
async function setWithImportSpy(argv, opts) {
  const stdout = makeBuf()
  const stderr = makeBuf()
  /** @type {string[]} */
  const imports = []
  const ctx = /** @type {any} */ ({ stdout, stderr, cwd: opts.cwd, env: { HYP_HOME: opts.hypHome }, config: { version: 2 } })
  const code = await runPolicySet(argv, ctx, {
    startFolderImport: ({ folder }) => { imports.push(folder); return true },
  })
  return { code, stdout: stdout.text(), stderr: stderr.text(), imports }
}

test('with the ask on, a first marking of a waiting folder is written, never reported as already ignored', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const fresh = path.join(root, 'fresh')
    mkdirSync(fresh, { recursive: true })
    assert.equal((await run('privacy folders', ['ask'], { cwd: root, hypHome })).code, 0)

    // LLP 0622 #still-unmarked: the folder resolves ignore only because it is
    // waiting. Marking it local-only (a less restrictive class) must take.
    const res = await setWithImportSpy([fresh, 'local-only'], { cwd: root, hypHome })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /marked .* as local-only/)
    assert.deepEqual(await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) }), [{ dir: fresh, class: 'local-only' }])
  })
})

test('answering a waiting folder sync or local-only starts its history import, once', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    assert.equal((await run('privacy folders', ['ask'], { cwd: root, hypHome })).code, 0)
    for (const token of ['sync', 'local-only']) {
      const folder = path.join(root, token)
      mkdirSync(folder, { recursive: true })
      // LLP 0624 #rule
      const first = await setWithImportSpy([folder, token], { cwd: root, hypHome })
      assert.deepEqual(first.imports, [folder])
      assert.match(first.stdout, /importing this folder's saved history in the background/)
      // Answered already: saying it again imports nothing.
      const again = await setWithImportSpy([folder, token], { cwd: root, hypHome })
      assert.deepEqual(again.imports, [])
    }
  })
})

test('an ignore answer, a lifted ignore, and the default mode start no import', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    // LLP 0624 #not-these: in the default mode nothing was held back.
    const plain = path.join(root, 'plain')
    mkdirSync(plain, { recursive: true })
    assert.deepEqual((await setWithImportSpy([plain, 'sync'], { cwd: root, hypHome })).imports, [])

    assert.equal((await run('privacy folders', ['ask'], { cwd: root, hypHome })).code, 0)

    // Nothing is collected from an ignored folder, so there is nothing to import.
    const ignored = path.join(root, 'ignored')
    mkdirSync(ignored, { recursive: true })
    const ignoreAnswer = await setWithImportSpy([ignored, 'ignore'], { cwd: root, hypHome })
    assert.match(ignoreAnswer.stdout, /marked .* as ignore/)
    assert.deepEqual(ignoreAnswer.imports, [])

    // Lifting that ignore later does not reach back for what it excluded.
    const lifted = await setWithImportSpy([ignored, 'sync'], { cwd: root, hypHome })
    assert.match(lifted.stdout, /marked .* as sync/)
    assert.deepEqual(lifted.imports, [])
  })
})

test('an import that cannot start leaves the answer standing and names the manual command', async () => {
  await withSandbox(async ({ root, hypHome }) => {
    const fresh = path.join(root, 'fresh')
    mkdirSync(fresh, { recursive: true })
    assert.equal((await run('privacy folders', ['ask'], { cwd: root, hypHome })).code, 0)

    const stdout = makeBuf()
    const ctx = /** @type {any} */ ({ stdout, stderr: makeBuf(), cwd: root, env: { HYP_HOME: hypHome }, config: { version: 2 } })
    // LLP 0624 #background: the marking is the answer; a failed start does not fail it.
    assert.equal(await runPolicySet([fresh, 'sync'], ctx, { startFolderImport: () => false }), 0)
    assert.match(stdout.text(), /could not start the history import; run 'hyp backfill --folder /)
    assert.deepEqual(await readLocalOnlyEntries({ stateDir: stateDirOf(hypHome) }), [{ dir: fresh, class: 'full' }])
  })
})

/* -------------------------------- helpers -------------------------------- */

/**
 * Build a minimal in-memory `ai_gateway_messages` dataset + registry/storage
 * so `executeQuerySql` can run the residual-count query against fixed rows
 * (same fixture shape as `test/core/ignore-command.test.js`).
 *
 * @param {Record<string, unknown>[]} data
 */
function makeAiGatewayCache(data) {
  const columns = ['cwd', 'repo_root']
  const dataset = {
    name: 'ai_gateway_messages',
    plugin: 'test',
    schema: { columns: columns.map((name) => ({ name, type: 'string' })) },
    discoverPartitions: async () => [],
    createDataSource: () => ({
      numRows: data.length,
      columns,
      /** @param {{ columns?: string[] }} [opts] */
      scan(opts) {
        const cols = opts?.columns ?? columns
        return {
          async *rows() {
            for (const obj of data) yield asyncRow(/** @type {any} */ (obj), cols)
          },
          appliedWhere: false,
          appliedLimitOffset: false,
        }
      },
    }),
  }
  const query = {
    getDataset: (/** @type {string} */ name) => (name === 'ai_gateway_messages' ? dataset : undefined),
    listDatasets: () => [dataset],
  }
  const storage = { cacheRoot: '/tmp/hypaware-ignore-local-only-test', pendingInfo: async () => ({ pending: false }) }
  return { query, storage }
}
