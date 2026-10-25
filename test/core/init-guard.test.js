// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { dispatch } from '../../src/core/cli/dispatch.js'
import { runWizardPick } from '../../src/core/cli/wizard/pick.js'
import { gascityInitPreset } from '../../hypaware-core/plugins-workspace/gascity/src/init.js'

/** @import { DispatchOptions } from '../../src/core/cli/types.js' */

// `init` writes the user-owned local layer; the overwrite guard is the
// non-destructive half of #111. @ref LLP 0031#local-layer-writers [tests]:

function makeBuf() {
  let value = ''
  return {
    /** @param {string} chunk */
    write(chunk) { value += String(chunk); return true },
    text() { return value },
  }
}

async function makeHome() {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-init-guard-'))
  const stdout = makeBuf()
  const stderr = makeBuf()
  return {
    hypHome,
    stdout,
    stderr,
    /** @type {DispatchOptions} */
    opts: {
      stdout,
      stderr,
      stdin: /** @type {any} */ ({ isTTY: true }),
      env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
      // The guard under test is platform-independent; the injected platform
      // keeps the setup preflight (#975) from refusing on a win32 host.
      platform: 'linux',
    },
  }
}

const EXISTING = { version: 2, plugins: [{ name: '@hypaware/otel' }] }
const INCOMING = { version: 2, plugins: [{ name: '@hypaware/ai-gateway' }] }

/** @param {string} hypHome */
async function writeFromFile(hypHome) {
  const p = path.join(hypHome, 'incoming.json')
  await fs.writeFile(p, JSON.stringify(INCOMING) + '\n')
  return p
}

test('init --from-file into a fresh home writes the config', async () => {
  const { hypHome, opts } = await makeHome()
  const fromFile = await writeFromFile(hypHome)
  const code = await dispatch(['init', '--from-file', fromFile], opts)
  assert.equal(code, 0)
  const written = JSON.parse(await fs.readFile(path.join(hypHome, 'hypaware-config.json'), 'utf8'))
  assert.deepEqual(written.plugins, INCOMING.plugins)
})

test('init --from-file refuses to clobber an existing local config without --force', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')
  const fromFile = await writeFromFile(hypHome)

  const code = await dispatch(['init', '--from-file', fromFile], opts)
  assert.equal(code, 1)
  assert.match(stderr.text(), /refusing to overwrite/)
  // The existing config is untouched.
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, EXISTING.plugins)
})

test('init --from-file --force backs up then overwrites', async () => {
  const { hypHome, stdout, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')
  const fromFile = await writeFromFile(hypHome)

  const code = await dispatch(['init', '--from-file', fromFile, '--force'], opts)
  assert.equal(code, 0, stdout.text())

  // New content written.
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, INCOMING.plugins)

  // A timestamped backup of the old config exists with the old content.
  const backups = (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-'))
  assert.equal(backups.length, 1)
  const backup = JSON.parse(await fs.readFile(path.join(path.join(hypHome, 'hypaware', 'state', 'config-backups'), backups[0]), 'utf8'))
  assert.deepEqual(backup.plugins, EXISTING.plugins)
  assert.match(stdout.text(), /backed up existing config/i)
})

test('init --from-file --dry-run into a fresh home writes nothing', async () => {
  const { hypHome, stdout, opts } = await makeHome()
  const fromFile = await writeFromFile(hypHome)
  const code = await dispatch(['init', '--from-file', fromFile, '--dry-run'], opts)
  assert.equal(code, 0)
  assert.match(stdout.text(), /\(dry-run\) Would write /)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

test('init --from-file --dry-run --force leaves the existing config and makes no backup', async () => {
  const { hypHome, stdout, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')
  const fromFile = await writeFromFile(hypHome)

  const code = await dispatch(['init', '--from-file', fromFile, '--dry-run', '--force'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /\(dry-run\) would back up existing config/)
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, EXISTING.plugins)
  const backups = (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-'))
  assert.equal(backups.length, 0)
})

test('init --yes --dry-run writes no config', async () => {
  const { hypHome, stdout, stderr, opts } = await makeHome()
  // This run reaches the finale, so HOME goes to the tmp dir with HYP_HOME.
  const code = await dispatch(
    ['init', '--yes', '--no-daemon', '--source', 'otel', '--dry-run'],
    { ...opts, env: { ...opts.env, HOME: hypHome } }
  )
  assert.equal(code, 0, stderr.text())
  assert.match(stdout.text(), /\(dry-run\) Would save settings/)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

// A preset is the third non-interactive init form (LLP 0011
// #non-interactive-entry), so it owes the same refuse / --force / backup
// contract as `--from-file` and `--yes`.

test('init <preset> refuses to clobber an existing local config without --force', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const code = await dispatch(['init', 'claude-and-otel-local'], opts)
  assert.equal(code, 1)
  assert.match(stderr.text(), /refusing to overwrite/)
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, EXISTING.plugins)
})

test('init <preset> --force backs up then overwrites', async () => {
  const { hypHome, stdout, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const code = await dispatch(['init', 'claude-and-otel-local', '--force'], opts)
  assert.equal(code, 0, stderr.text())

  // The preset's config landed, so the backup was taken before the write.
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.notDeepEqual(after.plugins, EXISTING.plugins)

  // A timestamped backup of the old config exists with the old content.
  const backups = (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-'))
  assert.equal(backups.length, 1)
  const backup = JSON.parse(await fs.readFile(path.join(path.join(hypHome, 'hypaware', 'state', 'config-backups'), backups[0]), 'utf8'))
  assert.deepEqual(backup.plugins, EXISTING.plugins)
  assert.match(stdout.text(), /backed up existing config/i)
})

test('init <preset> --dry-run --force leaves the existing config and makes no backup', async () => {
  const { hypHome, stdout, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const code = await dispatch(['init', 'claude-and-otel-local', '--dry-run', '--force'], opts)
  assert.equal(code, 0, stderr.text())
  // The dry run reports the backup it would make, never one it made.
  assert.match(stdout.text(), /\(dry-run\) would back up existing config/)
  assert.deepEqual(
    (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-')),
    []
  )
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, EXISTING.plugins)
})

test('init --yes refuses to clobber an existing local config without --force', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  // --no-daemon keeps the finale from touching the system; the guard
  // refuses at the write step before any finale work runs.
  const code = await dispatch(['init', '--yes', '--no-daemon', '--source', 'otel'], opts)
  assert.equal(code, 1)
  assert.match(stderr.text(), /refusing to overwrite/)
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, EXISTING.plugins)
})

// The interactive (TTY) half of the guard: no prompt, back up then write
// (LLP 0433). Driving runWizardPick with an injected `prompt` keeps
// `interactive = true` (no pre-baked picks) without driving the TUI.

/** @param {string} hypHome */
function interactiveOpts(hypHome) {
  const stdout = makeBuf()
  const stderr = makeBuf()
  return {
    stdout,
    stderr,
    opts: {
      stdout,
      stderr,
      env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
      detect: async () => new Set(),
      prompt: async () => [],
    },
  }
}

test('interactive init: an existing config is backed up then rewritten without asking', async () => {
  const { hypHome } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const { stdout, stderr, opts } = interactiveOpts(hypHome)
  const result = await runWizardPick(opts)

  assert.equal(result.exitCode, 0, stderr.text())
  assert.match(stdout.text(), /Saved settings \(previous config backed up\)/)
  // A timestamped backup with the OLD content exists.
  const backups = (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-'))
  assert.equal(backups.length, 1)
  const backup = JSON.parse(await fs.readFile(path.join(path.join(hypHome, 'hypaware', 'state', 'config-backups'), backups[0]), 'utf8'))
  assert.deepEqual(backup.plugins, EXISTING.plugins)
  // The config was rewritten (no longer the old content).
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.notDeepEqual(after.plugins ?? [], EXISTING.plugins)
})

test('init rejects an unrecognized flag as a flag, not a preset', async () => {
  const { stderr, opts } = await makeHome()
  const code = await dispatch(['init', '--bogus'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /unknown flag '--bogus'/)
  assert.doesNotMatch(stderr.text(), /unknown preset/)
})

// Regression: the preset dispatch (argv[0] not starting with '-') runs
// before flag parsing, so `hyp setup claude-and-otel-local --dry-run`
// reached the preset's own argv.includes('--force') check with no
// awareness of --dry-run at all, and it wrote the config unconditionally.
test('setup claude-and-otel-local --dry-run writes no config', async () => {
  const { hypHome, stdout, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local', '--dry-run'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /\(dry-run\) Would write /)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

// The preset reads --dry-run out of its own raw argv (it is dispatched
// before flag parsing), and the CLI codec accepts the inline-boolean
// spelling for any boolean flag elsewhere (--flag=true / --flag=false),
// so the preset needs to honor that spelling too, not just the bare flag.
test('setup claude-and-otel-local --dry-run=true writes no config', async () => {
  const { hypHome, stdout, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local', '--dry-run=true'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /\(dry-run\) Would write /)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

test('setup claude-and-otel-local --dry-run=false writes the config', async () => {
  const { hypHome, stdout, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local', '--dry-run=false'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /✓ Wrote /)
  await assert.doesNotReject(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

// `--force` is read out of the same raw argv as `--dry-run`, so it owes
// the same inline-boolean spelling. `--force=true` used to be inert: the
// preset refused and left the config byte-identical (#2439).
test('setup claude-and-otel-local --force=true backs up then overwrites', async () => {
  const { hypHome, stdout, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const code = await dispatch(['setup', 'claude-and-otel-local', '--force=true'], opts)
  assert.equal(code, 0, stderr.text())

  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.notDeepEqual(after.plugins, EXISTING.plugins)

  // The newly enabled overwrite still backs up first: one timestamped
  // .bak carrying the prior content.
  const backups = (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-'))
  assert.equal(backups.length, 1)
  const backup = JSON.parse(await fs.readFile(path.join(path.join(hypHome, 'hypaware', 'state', 'config-backups'), backups[0]), 'utf8'))
  assert.deepEqual(backup.plugins, EXISTING.plugins)
  assert.match(stdout.text(), /backed up existing config/i)
})

test('setup claude-and-otel-local --force=false refuses to clobber an existing config', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const code = await dispatch(['setup', 'claude-and-otel-local', '--force=false'], opts)
  assert.equal(code, 1)
  assert.match(stderr.text(), /refusing to overwrite/)
  const after = JSON.parse(await fs.readFile(configPath, 'utf8'))
  assert.deepEqual(after.plugins, EXISTING.plugins)
  assert.deepEqual(
    (await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-')),
    []
  )
})

// Regression (#2440): any inline value other than exactly `true` read as
// false, so `--dry-run=TRUE` wrote the config the operator asked only to
// preview. A malformed boolean now refuses with exit 2 before any write,
// with the same message the no-preset form gives.
for (const token of ['--dry-run=TRUE', '--dry-run=1', '--dry-run=yes', '--dry-run=on', '--dry-run=']) {
  test(`setup claude-and-otel-local ${token} refuses with exit 2 and writes no config`, async () => {
    const { hypHome, stdout, stderr, opts } = await makeHome()
    const code = await dispatch(['setup', 'claude-and-otel-local', token], opts)
    assert.equal(code, 2, stdout.text())
    assert.equal(stderr.text(), `hyp setup: --dry-run expects true|false (got ${token.slice('--dry-run='.length)})\n`)
    await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
  })
}

for (const token of ['--force=TRUE', '--force=1']) {
  test(`setup claude-and-otel-local ${token} refuses with exit 2 and leaves an existing config`, async () => {
    const { hypHome, stderr, opts } = await makeHome()
    const configPath = path.join(hypHome, 'hypaware-config.json')
    await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

    const code = await dispatch(['setup', 'claude-and-otel-local', token], opts)
    assert.equal(code, 2)
    assert.match(stderr.text(), /--force expects true\|false/)
    assert.deepEqual((await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-')), [])
    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')).plugins, EXISTING.plugins)
  })
}

// The compound case from #2440: `--dry-run=1` read as false let
// `--force=true` overwrite an existing config for real.
test('setup claude-and-otel-local --dry-run=1 --force=true leaves an existing config', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify(EXISTING) + '\n')

  const code = await dispatch(['setup', 'claude-and-otel-local', '--dry-run=1', '--force=true'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /--dry-run expects true\|false \(got 1\)/)
  assert.deepEqual((await fs.readdir(path.join(hypHome, 'hypaware', 'state', 'config-backups')).catch(() => [])).filter((n) => n.startsWith('hypaware-config.json.bak-')), [])
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')).plugins, EXISTING.plugins)
})

// The flag-name half of #2440: the codec snake-normalizes names, so
// `--dry_run=true` must not slip past the preset as an unread flag. The
// preset gate added for #2437 already refuses it as unknown, as the
// no-preset form does; this pins that.
test('setup claude-and-otel-local --dry_run=true refuses with exit 2 and writes no config', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local', '--dry_run=true'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /unknown flag '--dry_run=true'/)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

// Regression (#2437): the preset dispatch runs before any flag parsing and
// handed raw argv to a preset that reads only the two flags it honors, so
// `--help`, `-h`, and an unrecognized flag were ignored and the config write
// proceeded. A help invocation writes nothing, and an unrecognized flag refuses
// like the no-preset form does.
for (const helpFlag of ['--help', '-h']) {
  test(`setup claude-and-otel-local ${helpFlag} prints help and writes no config`, async () => {
    const { hypHome, stdout, stderr, opts } = await makeHome()
    const code = await dispatch(['setup', 'claude-and-otel-local', helpFlag], opts)
    assert.equal(code, 0, stderr.text())
    // The same registry-backed help `hyp setup --help` renders, not help a
    // preset composed for itself.
    assert.match(stdout.text(), /usage: hyp setup \[preset\] \[flags\]/)
    assert.doesNotMatch(stdout.text(), /Wrote /)
    await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
  })
}

test('setup claude-and-otel-local --bogus refuses with exit 2 and writes no config', async () => {
  const { hypHome, stdout, stderr, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local', '--bogus'], opts)
  assert.equal(code, 2, stdout.text())
  assert.match(stderr.text(), /unknown flag '--bogus'/)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

test('setup claude-and-otel-local -X refuses with exit 2 and writes no config', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local', '-X'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /unknown flag '-X'/)
  await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

// A preset writes its own plugin list and runs no picker finale, so a picker
// choice it would drop refuses instead of reporting success without it.
for (const flag of ['--github', '--no-backfill', '--github=true']) {
  test(`setup claude-and-otel-local ${flag} refuses with exit 2 and writes no config`, async () => {
    const { hypHome, stderr, opts } = await makeHome()
    const code = await dispatch(['setup', 'claude-and-otel-local', flag], opts)
    assert.equal(code, 2)
    assert.match(stderr.text(), /is not supported with a preset/)
    await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
  })
}

// The gate refuses typos without disturbing the spellings the preset honors:
// a bare preset run still writes.
test('setup claude-and-otel-local still writes the config past the flag gate', async () => {
  const { hypHome, stdout, stderr, opts } = await makeHome()
  const code = await dispatch(['setup', 'claude-and-otel-local'], opts)
  assert.equal(code, 0, stderr.text())
  assert.match(stdout.text(), /Wrote /)
  await assert.doesNotReject(fs.access(path.join(hypHome, 'hypaware-config.json')))
})

// Regression (#2471): a help flag behind an init flag reached the schema parser
// as an unrecognized token, so the usage line landed on stderr with exit 2. LLP
// 0293 #one-contract settles it: a --help further along argv prints the usage
// line on stdout and exits 0.
for (const helpFlag of ['--help', '-h']) {
  test(`setup --yes ${helpFlag} prints help on stdout with exit 0`, async () => {
    const { hypHome, stdout, stderr, opts } = await makeHome()
    const code = await dispatch(['setup', '--yes', helpFlag], opts)
    assert.equal(code, 0, stderr.text())
    assert.equal(stderr.text(), '')
    assert.match(stdout.text(), /usage: hyp setup \[preset\] \[flags\]/)
    await assert.rejects(fs.access(path.join(hypHome, 'hypaware-config.json')))
  })
}

// Only a help flag moves to stdout; a genuine typo keeps its exit 2 on stderr.
test('setup --yes --bogus still refuses with exit 2 on stderr', async () => {
  const { stdout, stderr, opts } = await makeHome()
  const code = await dispatch(['setup', '--yes', '--bogus'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /unknown flag --bogus/)
  assert.equal(stdout.text(), '')
})

// Regression (#2468): the #2437 gate allowlisted every flag `hyp setup`
// declares, so a setup choice the preset never reads was accepted and dropped
// with exit 0. `--from-file` installed the preset's plugins in place of the
// operator's file. The bundled presets refuse these before any write or
// backup, so a refusal leaves the config, its backups, and the operator's file
// untouched. A third-party preset still receives them, since it may honor them.

/**
 * The config and its backups in a home, ignoring the state directories boot
 * creates on its own.
 *
 * @param {string} hypHome
 */
async function configFiles(hypHome) {
  return (await fs.readdir(hypHome)).filter((n) => n.startsWith('hypaware-config.json')).sort()
}

const UNHONORED = [
  ['--from-file', 'mine.json'],
  ['--from-file=mine.json'],
  ['--retention-days', '90'],
  ['--retention-days=90'],
  ['--client', 'codex'],
  ['--source=otel'],
  ['--export', 'parquet'],
  ['--bin', '/usr/local/bin/hyp'],
  ['stray'],
  ['--dry-run', 'false'],
]
for (const extra of UNHONORED) {
  test(`setup claude-and-otel-local ${extra.join(' ')} refuses with exit 2 and writes no config`, async () => {
    const { hypHome, stdout, stderr, opts } = await makeHome()
    const code = await dispatch(['setup', 'claude-and-otel-local', ...extra], opts)
    assert.equal(code, 2, stdout.text())
    assert.match(stderr.text(), /not supported with preset 'claude-and-otel-local'|unexpected argument '(stray|false)'/)
    assert.doesNotMatch(stdout.text(), /Wrote /)
    assert.deepEqual(await configFiles(hypHome), [])
  })
}

test('setup claude-and-otel-local --from-file over an existing config leaves it and makes no backup', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  const before = JSON.stringify(EXISTING) + '\n'
  await fs.writeFile(configPath, before)
  const fromFile = await writeFromFile(hypHome)

  const code = await dispatch(['setup', 'claude-and-otel-local', '--from-file', fromFile, '--force'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /--from-file is not supported with preset 'claude-and-otel-local'; run hyp setup --from-file <path> without a preset name/)
  assert.equal(await fs.readFile(configPath, 'utf8'), before)
  assert.deepEqual(await configFiles(hypHome), ['hypaware-config.json'])
  assert.equal(await fs.readFile(fromFile, 'utf8'), JSON.stringify(INCOMING) + '\n')
})

test('setup claude-and-otel-local --retention-days 90 --force leaves an existing config and makes no backup', async () => {
  const { hypHome, stderr, opts } = await makeHome()
  const configPath = path.join(hypHome, 'hypaware-config.json')
  const before = JSON.stringify(EXISTING) + '\n'
  await fs.writeFile(configPath, before)

  const code = await dispatch(['setup', 'claude-and-otel-local', '--retention-days', '90', '--force'], opts)
  assert.equal(code, 2)
  assert.match(stderr.text(), /--retention-days is not supported with preset 'claude-and-otel-local'/)
  assert.equal(await fs.readFile(configPath, 'utf8'), before)
  assert.deepEqual(await configFiles(hypHome), ['hypaware-config.json'])
})

// The harmless spellings the preset form keeps: --yes and -y, and a
// --no-daemon that is inert because the preset starts no daemon.
for (const kept of ['--yes', '-y', '--no-daemon']) {
  test(`setup claude-and-otel-local ${kept} still writes the config`, async () => {
    const { hypHome, stdout, stderr, opts } = await makeHome()
    const code = await dispatch(['setup', 'claude-and-otel-local', kept], opts)
    assert.equal(code, 0, stderr.text())
    assert.match(stdout.text(), /Wrote /)
    await assert.doesNotReject(fs.access(path.join(hypHome, 'hypaware-config.json')))
  })
}

// GasCity prints a config and writes nothing, so a writer flag would claim
// work it never does.
for (const flag of ['--force', '--dry-run', '--dry-run=false']) {
  test(`gascity preset ${flag} refuses with exit 2 and prints no config`, async () => {
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await gascityInitPreset([flag], /** @type {any} */ ({ stdout, stderr }))
    assert.equal(code, 2)
    assert.match(stderr.text(), /is not supported with preset 'gascity'; it only prints a config and writes nothing/)
    assert.equal(stdout.text(), '')
  })
}

test('gascity preset refuses a positional or a setup choice it never reads', async () => {
  for (const [argv, message] of [
    [['mycity'], /unexpected argument 'mycity' after preset 'gascity'/],
    [['--retention-days=90'], /--retention-days is not supported with preset 'gascity'/],
  ]) {
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await gascityInitPreset(/** @type {string[]} */ (argv), /** @type {any} */ ({ stdout, stderr }))
    assert.equal(code, 2)
    assert.match(stderr.text(), /** @type {RegExp} */ (message))
    assert.equal(stdout.text(), '')
  }
})

test('gascity preset with no flags, or --yes, still prints its config', async () => {
  for (const argv of [[], ['--yes']]) {
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await gascityInitPreset(argv, /** @type {any} */ ({ stdout, stderr }))
    assert.equal(code, 0)
    assert.equal(stderr.text(), '')
    assert.deepEqual(JSON.parse(stdout.text()).plugins, [{ name: '@hypaware/gascity', config: { cities: [] } }])
  }
})
