// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { dispatch } from '../../src/core/cli/dispatch.js'
import { centralSeedPath, resolveCentralLayerPath } from '../../src/core/config/apply.js'

/**
 * `hyp leave`, the level-3 exit verb (LLP 0063 §prerequisites): removes the
 * central config layer, reverses org-driven attaches via the one core undo,
 * and drops the forward identity, while leaving the query-session store, the
 * user-owned local layer, and the daemon service untouched.
 */

/** @param {string} home */
function stateRootFor(home) {
  return path.join(home, 'hypaware')
}

function makeBuf() {
  let value = ''
  return {
    write(/** @type {unknown} */ chunk) {
      value += String(chunk)
      return true
    },
    text() {
      return value
    },
  }
}

async function makeDispatchOpts() {
  // HOME is sandboxed too: leave inspects the daemon service and client
  // settings under HOME, and the test must never touch the real ones.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-leave-test-'))
  const stdout = makeBuf()
  const stderr = makeBuf()
  /** @type {any} */
  const stdin = { isTTY: true }
  return {
    home,
    stateRoot: stateRootFor(home),
    stdout,
    stderr,
    opts: {
      stdout,
      stderr,
      stdin,
      env: { ...process.env, HOME: home, HYP_HOME: home, HYP_CONFIG: '', CLAUDE_HOME: '' },
    },
  }
}

test('leave when not connected is a friendly no-op', async () => {
  const { stdout, opts } = await makeDispatchOpts()
  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0)
  assert.match(stdout.text(), /not connected to a HypAware server/)
})

test('leave after join removes the seed and reports the server', async () => {
  const { stateRoot, stdout, opts } = await makeDispatchOpts()
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )
  await fs.stat(centralSeedPath(stateRoot))

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())

  assert.match(stdout.text(), /leaving central\.example\n/)
  assert.match(stdout.text(), /removed the config managed by your team/)
  assert.match(stdout.text(), /left https:\/\/central\.example/)
  assert.match(stdout.text(), /kept: query sessions/)
  await assert.rejects(fs.stat(centralSeedPath(stateRoot)))
  assert.equal(resolveCentralLayerPath({ stateRoot }), null)
})

test('leave clears an applied central slot, not just the seed', async () => {
  const { stateRoot, stdout, opts } = await makeDispatchOpts()
  const controlDir = path.join(stateRoot, 'state')
  await fs.mkdir(controlDir, { recursive: true })

  // A joined host past its first apply: the seed is retired and the central
  // layer lives in an active slot (LLP 0031 physical layout).
  const applied = {
    version: 2,
    plugins: [{ name: '@hypaware/central' }],
    sinks: {
      central: {
        plugin: '@hypaware/central',
        config: { url: 'https://central.example', identity: {} },
      },
    },
  }
  await fs.writeFile(path.join(controlDir, 'managed-config.a.json'), JSON.stringify(applied, null, 2) + '\n')
  await fs.writeFile(path.join(controlDir, 'managed-config.a.etag'), 'etag-1\n')
  // The pointer the apply engine writes on this host: a symlink on POSIX,
  // a regular pointer file on win32 (LLP 0580).
  if (process.platform === 'win32') await fs.writeFile(path.join(controlDir, 'managed-config.active'), 'managed-config.a.json\n')
  else await fs.symlink('managed-config.a.json', path.join(controlDir, 'managed-config.active'))

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())

  assert.equal(resolveCentralLayerPath({ stateRoot }), null)
  await assert.rejects(fs.lstat(path.join(controlDir, 'managed-config.active')))
  await assert.rejects(fs.stat(path.join(controlDir, 'managed-config.a.json')))
})

test('leave names the neutral destination when the central layer carries no sink URL (#2236)', async () => {
  const { stateRoot, stdout, opts } = await makeDispatchOpts()
  const controlDir = path.join(stateRoot, 'state')
  await fs.mkdir(controlDir, { recursive: true })
  const applied = {
    version: 2,
    plugins: [{ name: '@hypaware/central' }],
    sinks: { central: { plugin: '@hypaware/central', config: { identity: {} } } },
  }
  await fs.writeFile(path.join(controlDir, 'managed-config.a.json'), JSON.stringify(applied, null, 2) + '\n')
  // The pointer the apply engine writes on this host: a symlink on POSIX,
  // a regular pointer file on win32 (LLP 0580).
  if (process.platform === 'win32') await fs.writeFile(path.join(controlDir, 'managed-config.active'), 'managed-config.a.json\n')
  else await fs.symlink('managed-config.a.json', path.join(controlDir, 'managed-config.active'))

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /leaving your HypAware server\n/)
  assert.doesNotMatch(stdout.text(), /\bcloud\b/)
})

test('leave reverses org-driven attaches and drops the forward identity', async () => {
  const { home, stateRoot, stdout, opts } = await makeDispatchOpts()
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )

  // A centrally-attached claude: settings carry the self-describing undo
  // record attach() writes, and the reconciler recorded a `done` marker.
  const settingsPath = path.join(home, '.claude', 'settings.json')
  await fs.mkdir(path.dirname(settingsPath), { recursive: true })
  await fs.writeFile(
    settingsPath,
    JSON.stringify(
      {
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' },
        _hypaware: {
          managed: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' }, hooks: [] },
        },
      },
      null,
      2
    ) + '\n'
  )
  const controlDir = path.join(stateRoot, 'state')
  await fs.writeFile(
    path.join(controlDir, 'client-actions.json'),
    JSON.stringify(
      {
        attach: {
          claude: { status: 'done', request_key: 'claude' },
          // A failed attach takes the same undo every other marker takes; it
          // finds nothing in codex's settings, says nothing, and the marker
          // goes with it.
          codex: { status: 'failed', request_key: 'codex', reason: 'boom', attempts: 1 },
        },
        // Backfill is run-once by design: its marker survives leave.
        backfill: { 'claude:default': { status: 'done', request_key: 'claude:default' } },
      },
      null,
      2
    ) + '\n'
  )

  // The forward identity minted at bootstrap/login, at the default path.
  const identityPath = path.join(stateRoot, 'plugins', '@hypaware/central', 'identity.json')
  await fs.mkdir(path.dirname(identityPath), { recursive: true })
  await fs.writeFile(
    identityPath,
    JSON.stringify({ jwt: 'x', expires_at: 1, gateway_id: 'gw-1' }) + '\n'
  )

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())

  // The org-driven attach is reversed on disk: marker key stripped, managed
  // env removed (no prior value to restore).
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.equal('_hypaware' in settings, false)
  assert.equal(settings.env?.ANTHROPIC_BASE_URL, undefined)

  // Attach markers are gone (both reversed, one of them a no-op); backfill stays.
  const markers = JSON.parse(await fs.readFile(path.join(controlDir, 'client-actions.json'), 'utf8'))
  assert.equal(markers.attach, undefined)
  assert.equal(markers.backfill['claude:default'].status, 'done')

  // The credential is gone.
  await assert.rejects(fs.stat(identityPath))
  assert.match(stdout.text(), /removed the forward identity/)
})

test('leave never edits the local layer, and says so when a local central sink exists', async () => {
  const { home, stdout, opts } = await makeDispatchOpts()
  const localPath = path.join(home, 'hypaware-config.json')
  const localConfig = {
    version: 2,
    // An upgraded config isolates leave from the separately tested migration.
    plugins: [{ name: '@hypaware/central' }, { name: '@hypaware/grep' }],
    sinks: {
      central: {
        plugin: '@hypaware/central',
        config: { url: 'https://self-hosted.example', identity: {} },
      },
    },
  }
  await fs.writeFile(localPath, JSON.stringify(localConfig, null, 2) + '\n')

  // Not fleet-enrolled (no central layer): leave is a no-op but points at
  // the hand-authored sink instead of leaving the user mystified.
  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0)
  assert.match(stdout.text(), /not connected to a HypAware server/)
  assert.match(stdout.text(), /local config defines a '@hypaware\/central' sink \('central'\)/)
  assert.match(stdout.text(), /never edits the local layer/)

  // Byte-for-byte untouched (#111 doctrine applies to leave too).
  const after = JSON.parse(await fs.readFile(localPath, 'utf8'))
  assert.deepEqual(after, localConfig)
})

test('leave after join also warns about a local central sink that keeps forwarding', async () => {
  const { home, stdout, opts } = await makeDispatchOpts()
  const localPath = path.join(home, 'hypaware-config.json')
  await fs.writeFile(
    localPath,
    JSON.stringify(
      {
        version: 2,
        plugins: [{ name: '@hypaware/central' }],
        sinks: {
          mirror: {
            plugin: '@hypaware/central',
            config: { url: 'https://self-hosted.example', identity: {} },
          },
        },
      },
      null,
      2
    ) + '\n'
  )
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /left https:\/\/central\.example/)
  assert.match(stdout.text(), /local config defines a '@hypaware\/central' sink \('mirror'\) targeting https:\/\/self-hosted\.example/)
})

test('leave is idempotent: a second leave is the not-connected no-op', async () => {
  const { opts, stdout } = await makeDispatchOpts()
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )
  assert.equal(await dispatch(['leave'], opts), 0)
  assert.equal(await dispatch(['leave'], opts), 0)
  assert.match(stdout.text(), /not connected to a HypAware server/)
})

test('leave tears down a central layer whose active-slot pointer does not resolve (#623)', async () => {
  // The D4 login gate refuses on a machine whose layer it cannot resolve and
  // tells the user to run `hyp leave`. Resolution swallows a pointer it cannot
  // follow, so keying leave's "nothing to do" on the resolved path alone would
  // make that advice a dead end: the gate would refuse forever and leave would
  // claim there is nothing to disconnect.
  // On win32 a regular pointer file is the written representation (LLP 0580),
  // so the unresolvable shape there is a file naming no slot; the symlink
  // shapes stay POSIX-only.
  const shapes = /** @type {[string, (dir: string) => Promise<unknown>][]} */ (process.platform === 'win32'
    ? [['a pointer file naming neither slot', (dir) => fs.writeFile(path.join(dir, 'managed-config.active'), 'managed-config.c.json\n')]]
    : [
      ['a regular file where the pointer symlink should be', (dir) => fs.writeFile(path.join(dir, 'managed-config.active'), 'managed-config.a.json')],
      ['a pointer naming neither slot', (dir) => fs.symlink('managed-config.c.json', path.join(dir, 'managed-config.active'))],
      ['a pointer that is a symlink loop', (dir) => fs.symlink('managed-config.active', path.join(dir, 'managed-config.active'))],
    ])
  for (const [name, writePointer] of shapes) {
    const { stateRoot, stdout, opts } = await makeDispatchOpts()
    const controlDir = path.join(stateRoot, 'state')
    await fs.mkdir(controlDir, { recursive: true })
    // The slot file is intact and still names the org's server: this machine is
    // enrolled, only its pointer is damaged.
    await fs.writeFile(path.join(controlDir, 'managed-config.a.json'), JSON.stringify({
      version: 2,
      plugins: [{ name: '@hypaware/central' }],
      sinks: { central: { plugin: '@hypaware/central', config: { url: 'https://central.example', identity: {} } } },
    }))
    await writePointer(controlDir)

    const code = await dispatch(['leave'], opts)
    assert.equal(code, 0, `${name}: ${stdout.text()}`)
    assert.doesNotMatch(stdout.text(), /not connected to a HypAware server/, name)
    assert.match(stdout.text(), /removed the config managed by your team/, name)
    await assert.rejects(fs.lstat(path.join(controlDir, 'managed-config.active')), /ENOENT/, name)
    await assert.rejects(fs.stat(path.join(controlDir, 'managed-config.a.json')), /ENOENT/, name)
  }
})

test('leave reports a central layer it cannot remove instead of throwing (#623)', { skip: process.platform === 'win32' && 'chmod 0o000 does not make a directory unremovable on win32' }, async () => {
  // An unreadable control directory is one of the states the D4 gate refuses
  // on, so leave has to reach its later steps and name the problem rather than
  // aborting on an uncaught EACCES.
  const { stateRoot, stdout, stderr, opts } = await makeDispatchOpts()
  const controlDir = path.join(stateRoot, 'state')
  await fs.mkdir(controlDir, { recursive: true })
  await fs.writeFile(path.join(controlDir, 'managed-config.seed.json'), JSON.stringify({ version: 2 }))
  await fs.chmod(controlDir, 0o000)
  try {
    const code = await dispatch(['leave'], opts)
    assert.equal(code, 1, stdout.text() + stderr.text())
    assert.match(stderr.text(), /could not remove the config managed by your team/)
    assert.match(stderr.text(), /EACCES/)
    // Later steps still ran: an abort here would strand the attach reversal.
    assert.match(stdout.text(), /nothing to restart/)
  } finally {
    await fs.chmod(controlDir, 0o700)
  }
})

test('leave still tears down when only a stale attach marker survives a prior partial leave', async () => {
  // A prior leave removed the central layer (step 1) but died before reversing
  // an attach. The leftover `done` marker is the only "still connected" signal;
  // a re-run must NOT read this as "not connected" - it must finish the job.
  const { home, stateRoot, stdout, opts } = await makeDispatchOpts()
  assert.equal(resolveCentralLayerPath({ stateRoot }), null)

  const settingsPath = path.join(home, '.claude', 'settings.json')
  await fs.mkdir(path.dirname(settingsPath), { recursive: true })
  await fs.writeFile(
    settingsPath,
    JSON.stringify(
      {
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' },
        _hypaware: { managed: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' }, hooks: [] } },
      },
      null,
      2
    ) + '\n'
  )
  const controlDir = path.join(stateRoot, 'state')
  await fs.mkdir(controlDir, { recursive: true })
  await fs.writeFile(
    path.join(controlDir, 'client-actions.json'),
    JSON.stringify({ attach: { claude: { status: 'done', request_key: 'claude' } } }, null, 2) + '\n'
  )

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())
  assert.doesNotMatch(stdout.text(), /not connected to a HypAware server/)
  // The stranded attach is reversed on the re-run, marker and all.
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.equal('_hypaware' in settings, false)
  const markers = JSON.parse(await fs.readFile(path.join(controlDir, 'client-actions.json'), 'utf8'))
  assert.equal(markers.attach, undefined)
})

test('leave removes the assets its attach marker records, and leaves manual copies alone', async () => {
  // LLP 0107 §reversal: leave removes the skills the org installed, exactly as
  // it reverses the settings edits. LLP 0138 #marker-undo makes that
  // implementable - the marker's `installed_assets` is the only record of what
  // was copied, so leave must read it before it drops the marker.
  const { home, stateRoot, opts } = await makeDispatchOpts()

  const settingsPath = path.join(home, '.claude', 'settings.json')
  await fs.mkdir(path.dirname(settingsPath), { recursive: true })
  await fs.writeFile(
    settingsPath,
    JSON.stringify(
      {
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' },
        _hypaware: { managed: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' }, hooks: [] } },
      },
      null,
      2
    ) + '\n'
  )

  // Three files under ~/.claude, identical in kind and indistinguishable on
  // disk. Only the marker says which two the org put there.
  const orgSkill = path.join(home, '.claude', 'skills', 'hypaware-privacy')
  await fs.mkdir(orgSkill, { recursive: true })
  await fs.writeFile(path.join(orgSkill, 'SKILL.md'), 'org\n', 'utf8')
  const orgAgent = path.join(home, '.claude', 'agents', 'hypaware-analyst.md')
  await fs.mkdir(path.dirname(orgAgent), { recursive: true })
  await fs.writeFile(orgAgent, 'org agent\n', 'utf8')
  const manualSkill = path.join(home, '.claude', 'skills', 'my-own-skill')
  await fs.mkdir(manualSkill, { recursive: true })
  await fs.writeFile(path.join(manualSkill, 'SKILL.md'), 'mine\n', 'utf8')

  const controlDir = path.join(stateRoot, 'state')
  await fs.mkdir(controlDir, { recursive: true })
  await fs.writeFile(
    path.join(controlDir, 'client-actions.json'),
    JSON.stringify(
      {
        attach: {
          claude: {
            status: 'done',
            request_key: 'claude',
            installed_assets: [orgSkill, orgAgent],
          },
        },
      },
      null,
      2
    ) + '\n'
  )

  // Every leave step is best-effort and runs regardless of the ones before it,
  // so this asserts on what landed on disk rather than on the exit code.
  await dispatch(['leave'], opts)

  // Exactly what the marker named is gone, both asset shapes.
  await assert.rejects(fs.stat(orgSkill))
  await assert.rejects(fs.stat(orgAgent))
  // And nothing else: a `hyp skills install` copy records no marker, so a leave
  // that removed it would be deleting the user's own file.
  assert.equal(await fs.readFile(path.join(manualSkill, 'SKILL.md'), 'utf8'), 'mine\n')
  // The marker only drops once its assets are actually gone.
  const markers = JSON.parse(await fs.readFile(path.join(controlDir, 'client-actions.json'), 'utf8'))
  assert.equal(markers.attach, undefined)
})

test('leave reverses a settings-only attach whose marker was later rewritten to refused', async () => {
  // The case that decided #627's direction. A marker's status is not a record
  // of what is on disk: an attach that wrote the client's settings and
  // installed no files records `done` with no `installed_assets`, and a later
  // re-perform() that refuses (LLP 0186) rewrites the status in place. Nothing
  // carries the settings write forward, so the rewritten marker is
  // byte-indistinguishable from one whose attach never applied anything -
  // while the settings edit is still there. Leave therefore runs the
  // disk-driven undo for every marker it holds and lets the client's own file
  // decide, instead of reading the status as a proxy for it.
  const { home, stateRoot, stdout, opts } = await makeDispatchOpts()
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )

  // The attach's whole effect: the managed block and the env it manages. No
  // assets, which is the normal shape for a client that contributes none.
  const settingsPath = path.join(home, '.claude', 'settings.json')
  await fs.mkdir(path.dirname(settingsPath), { recursive: true })
  await fs.writeFile(
    settingsPath,
    JSON.stringify(
      {
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' },
        _hypaware: { managed: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' }, hooks: [] } },
      },
      null,
      2
    ) + '\n'
  )
  const controlDir = path.join(stateRoot, 'state')
  await fs.writeFile(
    path.join(controlDir, 'client-actions.json'),
    JSON.stringify(
      {
        attach: {
          claude: {
            status: 'refused',
            request_key: 'claude',
            reason: 'settings.json is JSONC; refusing to modify',
            at: '2026-08-04T00:00:00.000Z',
          },
        },
      },
      null,
      2
    ) + '\n'
  )

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())

  // The settings the attach really wrote are reversed, not stranded behind a
  // marker whose status claimed nothing had happened.
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.equal('_hypaware' in settings, false)
  assert.equal(settings.env?.ANTHROPIC_BASE_URL, undefined)
  // And the user is told, because this reversal changed something.
  assert.match(stdout.text(), /Detached claude/)
  const markers = JSON.parse(await fs.readFile(path.join(controlDir, 'client-actions.json'), 'utf8'))
  assert.equal(markers.attach, undefined)
})

test('leave stays quiet about a marker whose client has nothing left to reverse', async () => {
  // #627's actual symptom, fixed at the reporting layer rather than by
  // skipping the undo. Leave sweeps every attach marker on disk, so it reaches
  // clients that hold nothing of ours: a refusal never wrote the client's
  // settings at all. The undo still runs (it is what proves the file is
  // clean), it reports `changed: false`, and a sweep must not turn that into a
  // line naming a settings file the user never had. `hyp detach codex` still
  // says it: there the line is the answer to what was asked.
  const { home, stateRoot, stdout, opts } = await makeDispatchOpts()
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )

  const settingsPath = path.join(home, '.claude', 'settings.json')
  await fs.mkdir(path.dirname(settingsPath), { recursive: true })
  await fs.writeFile(
    settingsPath,
    JSON.stringify(
      {
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' },
        _hypaware: { managed: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4388' }, hooks: [] } },
      },
      null,
      2
    ) + '\n'
  )
  const controlDir = path.join(stateRoot, 'state')
  await fs.writeFile(
    path.join(controlDir, 'client-actions.json'),
    JSON.stringify(
      {
        attach: {
          claude: { status: 'done', request_key: 'claude' },
          codex: {
            status: 'refused',
            request_key: 'codex',
            reason: 'model_providers.hypaware already exists and was not written by HypAware',
            at: '2026-08-04T00:00:00.000Z',
          },
        },
      },
      null,
      2
    ) + '\n'
  )

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())

  assert.doesNotMatch(stdout.text(), /No HypAware marker found/)
  assert.doesNotMatch(stdout.text(), /\.codex/)
  // The quiet has to come from the reversal finding nothing, not from codex
  // having no descriptor to reverse through: that path prints its own line.
  assert.doesNotMatch(stdout.text(), /'codex' plugin not installed/)
  // A refusal writes no settings file, and probing for one must not create it.
  await assert.rejects(fs.stat(path.join(home, '.codex', 'config.toml')))

  // The neighbour is unaffected: an attach that did apply still reverses, and
  // says so, and both markers are gone.
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  assert.equal('_hypaware' in settings, false)
  assert.match(stdout.text(), /Detached claude/)
  const markers = JSON.parse(await fs.readFile(path.join(controlDir, 'client-actions.json'), 'utf8'))
  assert.equal(markers.attach, undefined)
})

test('leave self-heals an org attach whose plugin is gone: drops the marker, warns, stays clean', async () => {
  const { stateRoot, stdout, opts } = await makeDispatchOpts()
  assert.equal(
    await dispatch(['join', 'https://central.example', 'policy-token-1', '--no-daemon'], opts),
    0
  )
  // A `done` attach marker for a client no installed/bundled plugin provides:
  // it cannot be reversed, so leave does the best it can and drops the marker.
  const controlDir = path.join(stateRoot, 'state')
  await fs.writeFile(
    path.join(controlDir, 'client-actions.json'),
    JSON.stringify({ attach: { ghost: { status: 'done', request_key: 'ghost' } } }, null, 2) + '\n'
  )

  const code = await dispatch(['leave'], opts)
  assert.equal(code, 0, stdout.text())
  assert.match(stdout.text(), /'ghost' plugin not installed - dropped its attach marker/)
  // Marker dropped so a future join's forward gap re-attaches cleanly (#217).
  const markers = JSON.parse(await fs.readFile(path.join(controlDir, 'client-actions.json'), 'utf8'))
  assert.equal(markers.attach, undefined)
})

test('leave help exits 0 and rejects unknown arguments', async () => {
  {
    const { stdout, opts } = await makeDispatchOpts()
    assert.equal(await dispatch(['leave', '--help'], opts), 0)
    assert.match(stdout.text(), /usage: hyp leave/)
    assert.match(stdout.text(), /Keeps query sessions/)
  }
  {
    // A help flag that is not the first token misses dispatch's registry
    // render and reaches `runLeave`'s own help block, so that copy states the
    // enrollment premise in the same server vocabulary the registered help
    // uses; a self-hosted reader must not be told they left "the cloud"
    // (#2222).
    const { stdout, opts } = await makeDispatchOpts()
    assert.equal(await dispatch(['leave', 'x', '--help'], opts), 0)
    assert.match(stdout.text(), /a HypAware server/)
    assert.doesNotMatch(stdout.text(), /\bcloud\b/)
  }
  {
    const { stderr, opts } = await makeDispatchOpts()
    assert.equal(await dispatch(['leave', '--force'], opts), 2)
    assert.match(stderr.text(), /unknown flag --force/)
  }
})
