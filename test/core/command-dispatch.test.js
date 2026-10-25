// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { registerCoreCommands } from '../../src/core/cli/core_commands.js'
import { dispatch } from '../../src/core/cli/dispatch.js'
import { createCommandRegistry } from '../../src/core/registry/commands.js'
import { createKernelRuntime } from '../../src/core/runtime/activation.js'
import { writeLock } from '../../src/core/plugin_install/lock.js'
import { runClaudeSessionContextHook } from '../../hypaware-core/plugins-workspace/claude/src/hook_command.js'

function hookKernelAndRegistry() {
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  registry.register({
    name: 'claude-hook session-context',
    summary: 'Internal Claude Code hook',
    usage: 'hyp claude-hook session-context --state-file <path>',
    hidden: true,
    run: runClaudeSessionContextHook,
  })
  const kernel = createKernelRuntime({ commandRegistry: registry })
  return { kernel, registry }
}

test('Claude session-context hook exits 0 without --state-file', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-hook-'))
  const stdout = makeBuf()
  const stderr = makeBuf()
  const { kernel, registry: hookRegistry } = hookKernelAndRegistry()

  const code = await dispatch(
    ['claude-hook', 'session-context'],
    {
      stdout,
      stderr,
      stdin: stdinFor(''),
      env: { ...process.env, HYP_HOME: hypHome },
      registry: hookRegistry,
      kernel,
    }
  )

  assert.equal(code, 0)
  assert.equal(stdout.text(), '')
  assert.equal(stderr.text(), '')
})

test('Claude session-context hook appends one JSONL record per event to --state-file', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-hook-'))
  const stateFile = path.join(hypHome, 'session-context.jsonl')
  const stdout = makeBuf()
  const stderr = makeBuf()
  const { kernel, registry: hookRegistry } = hookKernelAndRegistry()

  const code = await dispatch(
    ['claude-hook', 'session-context', '--state-file', stateFile],
    {
      stdout,
      stderr,
      stdin: stdinFor({
        session_id: 'sess-hook',
        cwd: '/tmp/not-a-git-repo',
        transcript_path: '/tmp/sess-hook.jsonl',
        hook_event_name: 'SessionStart',
      }),
      env: { ...process.env, HYP_HOME: hypHome },
      registry: hookRegistry,
      kernel,
    }
  )

  assert.equal(code, 0)
  assert.equal(stdout.text(), '')
  assert.equal(stderr.text(), '')

  const contents = await fs.readFile(stateFile, 'utf8')
  const lines = contents.split('\n').filter((line) => line.length > 0)
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0])
  assert.equal(record.session_id, 'sess-hook')
  assert.equal(record.cwd, '/tmp/not-a-git-repo')
  assert.equal(record.transcript_path, '/tmp/sess-hook.jsonl')
  assert.equal(typeof record.ts, 'string')
})

test('Claude session-context hook ignores events without session context', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-hook-'))
  const stateFile = path.join(hypHome, 'session-context.jsonl')
  const stdout = makeBuf()
  const stderr = makeBuf()
  const { kernel, registry: hookRegistry } = hookKernelAndRegistry()

  const code = await dispatch(
    ['claude-hook', 'session-context', '--state-file', stateFile],
    {
      stdout,
      stderr,
      stdin: stdinFor({ cwd: '/tmp/not-a-git-repo' }),
      env: { ...process.env, HYP_HOME: hypHome },
      registry: hookRegistry,
      kernel,
    }
  )

  assert.equal(code, 0)
  assert.equal(stdout.text(), '')
  assert.equal(stderr.text(), '')
  await assert.rejects(fs.stat(stateFile), { code: 'ENOENT' })
})

test('legacy Claude session-context hook --port writes the default plugin state file', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-hook-legacy-'))
  const stdout = makeBuf()
  const stderr = makeBuf()
  const { kernel, registry: hookRegistry } = hookKernelAndRegistry()

  const code = await dispatch(
    ['claude-hook', 'session-context', '--port', '4388'],
    {
      stdout,
      stderr,
      stdin: stdinFor({
        session_id: 'sess-legacy',
        cwd: '/tmp/not-a-git-repo',
        transcript_path: '/tmp/sess-legacy.jsonl',
      }),
      env: { ...process.env, HYP_HOME: hypHome },
      registry: hookRegistry,
      kernel,
    }
  )

  assert.equal(code, 0)
  assert.equal(stdout.text(), '')
  assert.equal(stderr.text(), '')

  const stateFile = path.join(
    hypHome,
    'hypaware',
    'plugins',
    '@hypaware',
    'claude',
    'session-context.jsonl'
  )
  const contents = await fs.readFile(stateFile, 'utf8')
  const lines = contents.split('\n').filter((line) => line.length > 0)
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0])
  assert.equal(record.session_id, 'sess-legacy')
  assert.equal(record.cwd, '/tmp/not-a-git-repo')
  assert.equal(record.transcript_path, '/tmp/sess-legacy.jsonl')
})

test('hidden Claude hook command is omitted from top-level help', async () => {
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], { stdout, stderr })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  assert.equal(stdout.text().includes('claude-hook'), false)
})

test('top-level help lists commands declared by config-active plugins', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-plugins-'))
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({
      version: 2,
      plugins: [{ name: '@hypaware/context-graph' }, { name: '@hypaware/vector-search' }],
    })
  )
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], { stdout, stderr, env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' } })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  const out = stdout.text()
  // Plugin-owned operational groups appear in the compact Additional
  // commands list only when config-active.
  assert.match(out, /Additional commands:\n  .*\bgraph\b.*\bvector\b/)
  // Leaf subcommands are collapsed out of top-level help.
  assert.equal(out.includes('graph project'), false)
  assert.equal(out.includes('vector search'), false)
  // A plugin whose name is not in the config must stay out of help.
  assert.equal(out.includes('enrich'), false)
})

test('plugin compatibility aliases are dispatchable only while their owner is config-active', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-plugin-alias-scope-'))
  const configPath = path.join(hypHome, 'hypaware-config.json')
  const env = { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: configPath }

  await fs.writeFile(configPath, JSON.stringify({ version: 2, plugins: [] }))
  const inactiveOut = makeBuf()
  const inactiveErr = makeBuf()
  const inactiveCode = await dispatch(['graph', 'neighbors', 'node-1', '--help'], {
    stdout: inactiveOut,
    stderr: inactiveErr,
    env,
  })
  assert.equal(inactiveCode, 2)
  assert.match(inactiveErr.text(), /not in the active config/)
  assert.match(inactiveErr.text(), /@hypaware\/context-graph/)

  await fs.writeFile(configPath, JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/context-graph' }] }))
  const activeOut = makeBuf()
  const activeErr = makeBuf()
  const activeCode = await dispatch(['graph', 'neighbors', '--help'], {
    stdout: activeOut,
    stderr: activeErr,
    env,
  })
  assert.equal(activeCode, 0)
  assert.equal(activeErr.text(), '')
  assert.match(activeOut.text(), /^hyp query graph - /)
})

test('top-level help lists a local plugin addition on a fleet-joined host', async () => {
  // Regression: help must resolve the effective config the same way
  // `bootKernel` does: with the discovered plugin catalog. A joined host
  // has a central layer; the merge validator, run WITHOUT the catalog,
  // treats every bundled plugin as unknown and drops the local `plugins[]`
  // addition (`@hypaware/context-graph`), so help would hide `graph`
  // commands that actually dispatch.
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-joined-'))
  const controlDir = path.join(hypHome, 'hypaware', 'state')
  await fs.mkdir(controlDir, { recursive: true })
  // Central layer (authoritative, fleet-owned): does NOT include the graph.
  await fs.writeFile(
    path.join(controlDir, 'managed-config.seed.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/local-fs' }] })
  )
  // Local layer (user-owned, additive) adds the graph.
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/context-graph' }] })
  )
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], { stdout, stderr, env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' } })

  assert.equal(code, 0)
  assert.match(stdout.text(), /Additional commands:\n  .*\bgraph\b/)
})

test('top-level help omits plugin commands when the plugin is disabled', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-disabled-'))
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/context-graph', enabled: false }] })
  )
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], { stdout, stderr, env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' } })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  assert.equal(stdout.text().includes('graph'), false)
})

/**
 * Stage a synthetic bundled plugin under `workspaceDir` whose manifest
 * declares the given help commands. Mirrors the shape `discoverBundledPlugins`
 * walks (a directory holding `hypaware.plugin.json`).
 *
 * @param {{ workspaceDir: string, name: string, commands: { name: string, summary: string }[] }} args
 */
async function stageBundledPlugin({ workspaceDir, name, commands }) {
  const dir = path.join(workspaceDir, name.replace(/^@hypaware\//, ''))
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, 'hypaware.plugin.json'),
    JSON.stringify({
      schema_version: 1,
      name,
      version: '0.0.1',
      hypaware_api: '^1.0.0',
      runtime: 'node',
      entrypoint: './index.js',
      contributes: { commands },
    })
  )
  await fs.writeFile(path.join(dir, 'index.js'), 'export async function activate() {}\n')
}

/**
 * Stage an installed plugin under `<hypHome>/hypaware/plugins/<name>` and
 * register it in `plugin-lock.json`, with a manifest declaring the given
 * help commands. Mirrors what `hyp plugin install` lands on disk.
 *
 * @param {{ hypHome: string, name: string, commands: { name: string, summary: string }[], requires?: { plugins?: Record<string, string> } }} args
 */
async function stageInstalledPlugin({ hypHome, name, commands, requires }) {
  const stateDir = path.join(hypHome, 'hypaware')
  const installDir = path.join(stateDir, 'plugins', name)
  await fs.mkdir(installDir, { recursive: true })
  await fs.writeFile(
    path.join(installDir, 'hypaware.plugin.json'),
    JSON.stringify({
      schema_version: 1,
      name,
      version: '1.0.0',
      hypaware_api: '^1.0.0',
      runtime: 'node',
      entrypoint: './index.js',
      ...(requires ? { requires } : {}),
      contributes: { commands },
    })
  )
  await fs.writeFile(path.join(installDir, 'index.js'), 'export async function activate() {}\n')
  await writeLock(stateDir, {
    schema_version: 1,
    plugins: {
      [name]: {
        name,
        version: '1.0.0',
        source: { kind: 'local-dir', raw: installDir, path: installDir },
        install_dir: installDir,
        content_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        installed_at: '2026-05-21T00:00:00.000Z',
      },
    },
  })
}

// @ref LLP 0380#bundled-copy-wins [tests]: help advertises the bundled copy's commands, never the installed shadow's
test('top-level help lists the bundled commands when an installed plugin shadows a V1-excluded bundled name', async () => {
  // Regression: help must replicate boot's plugin SELECTION. An installed
  // plugin whose name matches a V1-excluded bundled plugin (`@hypaware/gascity`)
  // used to *replace* it in the boot pool; now the bundled copy is what a
  // config-named boot activates, so its commands are the ones that dispatch
  // and the installed copy's are phantoms that never run.
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-excluded-shadow-'))
  const workspaceDir = path.join(hypHome, 'bundled-workspace')
  await stageBundledPlugin({
    workspaceDir,
    name: '@hypaware/gascity',
    commands: [
      { name: 'gascity attach', summary: 'attach (bundled excluded)' },
      { name: 'gascity phantom', summary: 'only the bundled copy declares this' },
    ],
  })
  // Help lists top-level namespaces, so the installed copy declares its own:
  // which namespace shows is which copy help is reading.
  await stageInstalledPlugin({
    hypHome,
    name: '@hypaware/gascity',
    commands: [
      { name: 'shadowgas attach', summary: 'attach (installed shadow)' },
      { name: 'shadowgas real', summary: 'only the installed plugin declares this' },
    ],
  })
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/gascity' }] })
  )
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], {
    stdout,
    stderr,
    workspaceDir,
    env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
  })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  const out = stdout.text()
  // The bundled plugin is the boot winner, so its top-level namespace
  // appears in Additional commands and the installed copy's does not.
  assert.match(out, /Additional commands:\n  .*\bgascity\b/)
  assert.equal(out.includes('shadowgas'), false)
})

test('top-level help lists the bundled commands when an installed plugin shadows a bundled first-party name', async () => {
  // Regression: an installed plugin shadowing a bundled first-party plugin
  // used to make real boot reject before any command dispatched, and help
  // advertised nothing. Now the bundled copy activates; help must advertise
  // its commands and not the installed copy's, which never run.
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-shadow-'))
  const workspaceDir = path.join(hypHome, 'bundled-workspace')
  // Help lists top-level namespaces, so each copy declares its own: which
  // namespace shows is which copy help is reading.
  await stageBundledPlugin({
    workspaceDir,
    name: '@hypaware/ai-gateway',
    commands: [{ name: 'bundledgw hello', summary: 'bundled gateway command' }],
  })
  await stageInstalledPlugin({
    hypHome,
    name: '@hypaware/ai-gateway',
    commands: [{ name: 'installedgw hello', summary: 'installed gateway command' }],
  })
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/ai-gateway' }] })
  )
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], {
    stdout,
    stderr,
    workspaceDir,
    env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
  })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  const out = stdout.text()
  assert.match(out, /Additional commands:\n  .*\bbundledgw\b/)
  assert.equal(out.includes('installedgw'), false)
})

function groupKernelAndRegistry() {
  const registry = createCommandRegistry()
  for (const name of ['graph neighbors', 'graph project', 'graph compact']) {
    registry.register({
      name,
      summary: `test ${name}`,
      usage: `hyp ${name}`,
      async run() {
        return 0
      },
    })
  }
  registry.register({
    name: 'graph secret',
    summary: 'hidden subcommand',
    usage: 'hyp graph secret',
    hidden: true,
    async run() {
      return 0
    },
  })
  const kernel = createKernelRuntime({ commandRegistry: registry })
  return { kernel, registry }
}

test('bare group with no command of its own renders synthesized group help', async () => {
  const { kernel, registry } = groupKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['graph'], { stdout, stderr, registry, kernel })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  // Direct children, sorted, with summaries; the hidden `secret`
  // subcommand is omitted.
  assert.equal(
    stdout.text(),
    [
      'usage: hyp graph <subcommand> [args...]',
      '',
      'Subcommands:',
      '  compact    test graph compact',
      '  neighbors  test graph neighbors',
      '  project    test graph project',
      '',
      "Run 'hyp graph <subcommand> --help' for subcommand-specific help.",
      '',
    ].join('\n')
  )
})

test('group --help renders synthesized group help', async () => {
  const { kernel, registry } = groupKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['graph', '--help'], { stdout, stderr, registry, kernel })

  assert.equal(code, 0)
  assert.match(stdout.text(), /usage: hyp graph <subcommand>/)
})

test('group with an unknown subcommand reports it and exits 2', async () => {
  const { kernel, registry } = groupKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['graph', 'bogus'], { stdout, stderr, registry, kernel })

  assert.equal(code, 2)
  assert.equal(stdout.text(), '')
  assert.match(stderr.text(), /hyp graph: unknown subcommand 'bogus'/)
  assert.match(stderr.text(), /expected one of: compact, neighbors, project/)
})

test('top-level help renders journey sections and a compact operations list', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-'))
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['--help'], {
    stdout,
    stderr,
    env: { ...process.env, HYP_HOME: hypHome },
  })

  assert.equal(code, 0)
  const out = stdout.text()
  const gettingStarted = out.indexOf('Getting started:')
  const explore = out.indexOf('Explore and share:')
  const control = out.indexOf('Control capture and movement:')
  const additional = out.indexOf('Additional commands:')
  assert.ok(gettingStarted < explore && explore < control && control < additional)
  assert.match(out, /Getting started:\n  setup\s+.*\n  status\s+/)
  assert.match(out, /Explore and share:\n  ask\s+.*\n  usage\s+.*\n  sql\s+.*\n  query\s+.*\n  report\s+.*\n  recommendation\s+.*\n  fix\s+/)
  assert.match(out, /Control capture and movement:\n  client\s+.*\n  skills\s+.*\n  backfill\s+.*\n  privacy\s+.*\n  purge\s+.*\n  session\s+.*\n  join\s+.*\n  leave\s+.*\n  sync\s+/)
  // `graph` is plugin-contributed (`@hypaware/context-graph`) and only
  // appears once the plugin is config-active; this dispatch has no config,
  // so only core commands show up here.
  assert.match(out, /Additional commands:\n  daemon, config, cache, sink, plugin, remote, mcp, version, update/)
  assert.equal(out.includes('admin'), false)
  assert.equal(out.includes('fleet'), false)
  // Subcommands live in group help, not at the top level.
  assert.equal(out.includes('query sql'), false)
  assert.equal(out.includes('daemon install'), false)
  assert.equal(out.includes('plugin install'), false)
  assert.equal(out.includes('client history plan'), false)
})

function coreKernelAndRegistry() {
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const kernel = createKernelRuntime({ commandRegistry: registry })
  return { kernel, registry }
}

test('group --help lists subcommands with their registry summaries', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['query', '--help'], { stdout, stderr, registry, kernel })

  assert.equal(code, 0)
  const out = stdout.text()
  assert.match(out, /^hyp query - Explore recorded datasets/)
  assert.match(out, /usage: hyp query <subcommand> \[args\.\.\.\]/)
  assert.match(out, /^ {2}schema\s+Print the schema for a dataset/m)
  // @ref LLP 0628#consequences [tests]: the promoted commands leave the subcommand table and the group help points across
  assert.doesNotMatch(out, /^ {2}(sql|grep)\s/m)
  assert.match(out, /see 'hyp grep' and 'hyp sql'/)
  assert.match(out, /'hyp query grep' and 'hyp query sql', still run them/)
  assert.doesNotMatch(out, /^ {2}(maintain|refresh|status)\s/m)
})

// @ref LLP 0628#consequences [tests]: a journey row is the first sentence of a summary that is also an MCP description
test('a top-level journey row prints the first sentence of a multi-sentence summary', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-help-row-'))
  const { kernel, registry } = coreKernelAndRegistry()
  registry.register({
    name: 'searchy',
    category: 'explore-share',
    summary: 'Search v1.2 text, fast. It covers only some columns. Zero hits is not evidence.',
    usage: 'hyp searchy <text>',
    async run() { return 0 },
  })
  const stdout = makeBuf()
  const code = await dispatch(['--help'], {
    stdout, stderr: makeBuf(), registry, kernel, env: { ...process.env, HYP_HOME: hypHome },
  })
  assert.equal(code, 0)
  assert.match(stdout.text(), /^ {2}searchy\s+Search v1\.2 text, fast$/m)
  assert.match(stdout.text(), /^ {2}sql\s+Run a SQL query against registered datasets$/m)
})

// @ref LLP 0628#decision [tests]: one registration and runner behind the short spelling and its nested alias
test('sql is a top-level command and query sql is its alias', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  assert.equal(registry.get('sql')?.name, 'sql')
  assert.equal(registry.get('query sql'), registry.get('sql'))
  assert.equal(registry.list().some((c) => c.name === 'query sql'), false)

  for (const argv of [['sql', '--help'], ['query', 'sql', '--help']]) {
    const stdout = makeBuf()
    const stderr = makeBuf()
    assert.equal(await dispatch(argv, { stdout, stderr, registry, kernel }), 0)
    assert.match(stdout.text(), /^hyp sql - Run a SQL query against registered datasets\n\nusage: hyp sql <sql> /)
  }

  // The did-you-mean hint has nothing to say about a word that now runs:
  // a bare `hyp sql` is the command's own usage refusal.
  const stderr = makeBuf()
  assert.equal(await dispatch(['sql'], { stdout: makeBuf(), stderr, registry, kernel }), 2)
  assert.doesNotMatch(stderr.text(), /unknown command|did you mean/)
})

test('backfill is canonical and removed history commands do not resolve', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  for (const { canonical, alias } of [
    { canonical: 'backfill' },
    { canonical: 'backfill list', alias: 'client history providers' },
  ]) {
    if (alias) assert.equal(registry.get(alias), registry.get(canonical))
    assert.equal(registry.get(canonical)?.name, canonical)
    for (const spelling of alias ? [canonical, alias] : [canonical]) {
      const stdout = makeBuf()
      const stderr = makeBuf()
      const code = await dispatch([...spelling.split(' '), '--help'], { stdout, stderr, registry, kernel })
      assert.equal(code, 0)
      assert.equal(stderr.text(), '')
      assert.ok(stdout.text().startsWith(`hyp ${canonical} - `))
      assert.ok(stdout.text().includes(`usage: hyp ${canonical} `))
      assert.equal(stdout.text().includes('hyp client history'), false)
      if (canonical === 'backfill') {
        assert.match(stdout.text(), /^ {2}list\s+/m)
        assert.doesNotMatch(stdout.text(), /^ {2}plan\s+/m)
      }
    }
  }
  assert.equal(registry.get('client history import'), undefined)
  const removedOut = makeBuf()
  const removedErr = makeBuf()
  assert.equal(await dispatch(['client', 'history', 'import', 'codex'], {
    stdout: removedOut, stderr: removedErr, registry, kernel,
  }), 2)
  assert.match(removedErr.text(), /unknown subcommand/)
  assert.equal(registry.get('backfill plan'), undefined)
  assert.equal(registry.get('client history plan'), undefined)
  const stdout = makeBuf()
  await dispatch(['client', '--help'], { stdout, stderr: makeBuf(), registry, kernel })
  assert.doesNotMatch(stdout.text(), /^ {2}history\s+/m)
})

// The removed plan spelling has to land on an error, not on an import: with
// `plan` gone from the registry, `hyp backfill plan` falls through to the
// import's greedy provider list, where the word can only be read as a
// provider name, and an unknown name refuses the whole run before any
// provider is driven. This registry activates no plugins, so `claude` is
// unknown here too; both spellings only have to reach that refusal.
// @ref LLP 0446#surface [tests]: no compatibility handler turns a former plan into an import
test('the removed plan spellings fail rather than importing', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  for (const argv of [['backfill', 'plan'], ['backfill', 'plan', 'claude']]) {
    const stdout = makeBuf()
    const stderr = makeBuf()
    assert.equal(await dispatch([...argv], { stdout, stderr, registry, kernel }), 1)
    assert.match(stderr.text(), /^hyp backfill: unknown provider\(s\): plan/)
    assert.equal(stdout.text(), '', 'a refused selection prints no import report')
  }
  const planErr = makeBuf()
  assert.equal(await dispatch(['client', 'history', 'plan'], {
    stdout: makeBuf(), stderr: planErr, registry, kernel,
  }), 2)
  assert.match(planErr.text(), /^hyp client: unknown subcommand 'history'/)
})

test('leaf command --help renders summary, usage, and long help', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['ignore', '--help'], { stdout, stderr, registry, kernel })

  assert.equal(code, 0)
  const out = stdout.text()
  assert.match(out, /^hyp privacy ignore - Exclude a folder subtree/)
  assert.match(out, /usage: hyp privacy ignore \[path\]/)
  assert.match(out, /Writes a \.hypignore/)
})

test('a leaf subcommand --help documents every flag the command accepts', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['daemon', 'install', '--help'], { stdout, stderr, registry, kernel })

  assert.equal(code, 0)
  const out = stdout.text()
  // Central `--help` interception renders the registration usage, so the
  // registration must list --bin (the command still accepts it).
  assert.match(out, /usage: hyp daemon install/)
  assert.match(out, /--bin <path>/)
})

test('bare group command with an unknown subcommand reports the registry children', async () => {
  const { kernel, registry } = coreKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['query', 'bogus'], { stdout, stderr, registry, kernel })

  assert.equal(code, 2)
  assert.match(stderr.text(), /hyp query: unknown subcommand 'bogus'/)
  assert.match(stderr.text(), /expected one of: overview, schema$/m)
})

test('a token that is neither a command nor a group prefix still errors', async () => {
  const { kernel, registry } = groupKernelAndRegistry()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['totallybogus'], { stdout, stderr, registry, kernel })

  assert.equal(code, 2)
  assert.match(stderr.text(), /hyp: unknown command 'totallybogus'/)
  assert.doesNotMatch(stderr.text(), /did you mean/)
})

test('an unknown top-level word that is exactly one group\'s subcommand names the full command', async () => {
  const { kernel, registry } = groupKernelAndRegistry()
  registry.register({ name: 'other project', summary: 'test', usage: 'hyp other project', async run() { return 0 } })

  /** @param {string[]} argv */
  const miss = async (argv) => {
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await dispatch(argv, { stdout, stderr, registry, kernel })
    assert.equal(code, 2)
    assert.equal(stdout.text(), '')
    return stderr.text()
  }

  assert.equal(
    await miss(['neighbors', 'some', 'node']),
    "hyp: unknown command 'neighbors some node'\n" +
      "  did you mean 'hyp graph neighbors'?\n" +
      "run 'hyp --help' for the list of available commands\n"
  )
  // Exact match only: a typo, a subcommand two groups share, and a hidden
  // subcommand all keep the generic message alone.
  for (const word of ['neighbor', 'project', 'secret']) {
    const text = await miss([word])
    assert.match(text, new RegExp(`^hyp: unknown command '${word}'$`, 'm'))
    assert.doesNotMatch(text, /did you mean/)
  }
})

test('dispatch surfaces boot-path sink materialization warnings', async () => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-dispatch-sink-warning-'))
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify({
    version: 2,
    plugins: [{ name: '@hypaware/local-fs' }],
    sinks: {
      local: {
        writer: '@hypaware/format-parquet',
        destination: '@hypaware/local-fs',
      },
    },
  }))

  const registry = createCommandRegistry()
  registry.register({
    name: 'noop',
    summary: 'Test command',
    usage: 'hyp noop',
    async run() { return 0 },
  })
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['noop'], {
    stdout,
    stderr,
    registry,
    env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: configPath },
  })

  assert.equal(code, 0)
  assert.equal(stdout.text(), '')
  assert.match(
    stderr.text(),
    /warning: sink 'local' not materialized \[sink_plugin_not_active\]/
  )
})

test('zero-plugin lifecycle commands skip sink materialization warnings; config-profile commands still warn', async () => {
  // Regression for #219: lifecycle/read-only commands (`status`, `daemon`,
  // `version`, …) boot with `{ activate: [] }`, so no writer/destination
  // plugin is ever loaded and no configured sink can materialize. Emitting a
  // `sink_plugin_not_active` warning per sink there is structurally
  // guaranteed noise. The warning must only survive when the command
  // actually intended to activate those plugins (the `config` profile).
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-lifecycle-sink-warning-'))
  const configPath = path.join(hypHome, 'hypaware-config.json')
  await fs.writeFile(configPath, JSON.stringify({
    version: 2,
    plugins: [{ name: '@hypaware/local-fs' }],
    sinks: {
      local: {
        writer: '@hypaware/format-parquet',
        destination: '@hypaware/local-fs',
      },
    },
  }))
  const env = { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: configPath }

  /** @param {string[]} argv */
  async function run(argv) {
    const registry = createCommandRegistry()
    // `status` → lifecycle boot profile `{ activate: [] }`.
    // `noop`   → ordinary `config` boot profile.
    registry.register({ name: 'status', summary: 'Test lifecycle command', usage: 'hyp status', async run() { return 0 } })
    registry.register({ name: 'noop', summary: 'Test config command', usage: 'hyp noop', async run() { return 0 } })
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await dispatch(argv, { stdout, stderr, registry, env })
    return { code, stdout: stdout.text(), stderr: stderr.text() }
  }

  // Zero-plugin lifecycle command: must NOT emit the guaranteed-noise warning.
  const lifecycle = await run(['status'])
  assert.equal(lifecycle.code, 0)
  assert.equal(
    lifecycle.stderr.includes('sink_plugin_not_active'),
    false,
    `lifecycle command must not warn; got stderr: ${JSON.stringify(lifecycle.stderr)}`
  )

  // Config-profile command over the SAME config: it activates config plugins
  // and genuinely expected the sink's writer to be active, so a real
  // misconfiguration (writer plugin not enabled) must still surface.
  const ordinary = await run(['noop'])
  assert.equal(ordinary.code, 0)
  assert.match(
    ordinary.stderr,
    /warning: sink 'local' not materialized \[sink_plugin_not_active\]/
  )
})

test('walkthrough boot skips sink warnings for config-named plugins its profile excludes; unnamed ones still warn', async () => {
  // Regression for #599: bare `hyp` and `hyp init` boot `all-available`, which
  // by construction drops every `V1_EXCLUDED_FROM_DEFAULT` plugin even when
  // the effective config names it (on a fleet-joined host the central layer
  // pushes both `@hypaware/central` in plugins[] and the `central` sink). The
  // sink then cannot materialize, and `sink_plugin_not_active` is structurally
  // guaranteed noise: the plugin was excluded by the boot profile, not missing
  // from the config, and the "add it to plugins[] or remove the sink" hint
  // points at an entry that is already there. Materializing it here is not an
  // option: `@hypaware/central`'s sink `create` acquires an identity from the
  // server, which a CLI boot must never do.
  /**
   * @param {string} label
   * @param {{ name: string }[]} plugins
   */
  async function run(label, plugins) {
    const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), `hypaware-excluded-sink-${label}-`))
    const configPath = path.join(hypHome, 'hypaware-config.json')
    await fs.writeFile(configPath, JSON.stringify({
      version: 2,
      plugins,
      sinks: { central: { plugin: '@hypaware/central' } },
    }))
    const registry = createCommandRegistry()
    // `init` → walkthrough boot profile `all-available`.
    registry.register({ name: 'init', summary: 'Test walkthrough command', usage: 'hyp init', async run() { return 0 } })
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await dispatch(['init'], {
      stdout,
      stderr,
      registry,
      env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: configPath },
    })
    return { code, stderr: stderr.text() }
  }

  // Fleet-joined shape: the config names the plugin, the boot profile excludes
  // it. No warning, because there is nothing for the operator to repair.
  const joined = await run('joined', [{ name: '@hypaware/central' }])
  assert.equal(joined.code, 0)
  assert.equal(
    joined.stderr.includes('sink_plugin_not_active'),
    false,
    `walkthrough boot must not warn for a config-named excluded plugin; got stderr: ${JSON.stringify(joined.stderr)}`
  )

  // Same sink, same boot profile, but the config never names the plugin: a
  // genuine misconfiguration that must still surface with its repair hint.
  const unnamed = await run('unnamed', [{ name: '@hypaware/local-fs' }])
  assert.equal(unnamed.code, 0)
  assert.match(
    unnamed.stderr,
    /warning: sink 'central' not materialized \[sink_plugin_not_active\]/
  )
  assert.match(unnamed.stderr, /Add it to plugins\[\] or remove the sink/)
})

test('walkthrough boot still warns when a config-named sink plugin is uninstalled or unresolvable', async () => {
  // The #599 suppression must stay pinned to "the boot profile withheld this
  // plugin". Being named in plugins[] is not the same thing: a config can name
  // a plugin that no boot profile could ever activate, and those are real
  // defects the operator has to repair. Both shapes below name their sink's
  // plugin in plugins[], so a suppression keyed on "named in config" alone
  // silences them on the very path (`hyp` / `hyp init`) where a bad plugins[]
  // entry most needs to surface.
  /**
   * @param {{
   *   label: string,
   *   plugins: { name: string }[],
   *   sinks: Record<string, { plugin: string }>,
   *   stage?: (hypHome: string) => Promise<void>,
   * }} args
   */
  async function run({ label, plugins, sinks, stage }) {
    const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), `hypaware-warn-sink-${label}-`))
    if (stage) await stage(hypHome)
    const configPath = path.join(hypHome, 'hypaware-config.json')
    await fs.writeFile(configPath, JSON.stringify({ version: 2, plugins, sinks }))
    const registry = createCommandRegistry()
    // `init` → walkthrough boot profile `all-available`.
    registry.register({ name: 'init', summary: 'Test walkthrough command', usage: 'hyp init', async run() { return 0 } })
    const stdout = makeBuf()
    const stderr = makeBuf()
    const code = await dispatch(['init'], {
      stdout,
      stderr,
      registry,
      env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: configPath },
    })
    return { code, stderr: stderr.text() }
  }

  // Named in plugins[] but never installed (a typo, or an uninstalled plugin):
  // no manifest exists, so no profile can activate it and the sink is broken.
  const uninstalled = await run({
    label: 'uninstalled',
    plugins: [{ name: '@acme/webhook' }],
    sinks: { forward: { plugin: '@acme/webhook' } },
  })
  assert.equal(uninstalled.code, 0)
  assert.match(
    uninstalled.stderr,
    /warning: sink 'forward' not materialized \[sink_plugin_not_active\]/
  )

  // Installed and named, so the profile does select it, but dependency
  // resolution eliminates it (it requires a plugin that is not present) and it
  // never activates. Also a real defect.
  const unresolvable = await run({
    label: 'unresolvable',
    plugins: [{ name: '@acme/needs-absent' }],
    sinks: { forward: { plugin: '@acme/needs-absent' } },
    stage: (hypHome) => stageInstalledPlugin({
      hypHome,
      name: '@acme/needs-absent',
      commands: [],
      requires: { plugins: { '@acme/absent': '^1.0.0' } },
    }),
  })
  assert.equal(unresolvable.code, 0)
  assert.match(
    unresolvable.stderr,
    /warning: sink 'forward' not materialized \[sink_plugin_not_active\]/
  )
})

test('attach accepts a positional client name', async () => {
  const { registry, kernel, calls } = fakeClientKernel()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['attach', 'codex', '--dry-run'], {
    stdout,
    stderr,
    registry,
    kernel,
    env: { ...process.env, HYP_HOME: await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-attach-')) },
  })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  assert.deepEqual(calls, [
    { action: 'attach', client: 'codex', dryRun: true, json: false },
  ])
})

test('unattach alias routes a positional client through the core disk undo', async () => {
  const { registry, kernel, calls } = fakeClientKernel()
  const stdout = makeBuf()
  const stderr = makeBuf()
  // Isolate HOME/CODEX_HOME so the disk-driven detach targets a temp tree
  // (no marker present → a clean no-op) rather than the developer's files.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-unattach-'))

  const code = await dispatch(['unattach', 'claude', '--json'], {
    stdout,
    stderr,
    registry,
    kernel,
    env: { ...process.env, HOME: home, CODEX_HOME: home, HYP_HOME: home },
  })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  // Detach no longer dispatches to a per-adapter hook: it is the single
  // core disk-driven undo (LLP 0045 §Part 3), so the fake client's
  // detach() is never called.
  assert.deepEqual(calls, [])
  const out = JSON.parse(stdout.text().trim())
  assert.equal(out.action, 'detach')
  assert.equal(out.client, 'claude')
})

test('attach rejects the removed client flag', async () => {
  const { registry, kernel, calls } = fakeClientKernel()
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['attach', 'codex', '--client', 'claude'], {
    stdout,
    stderr,
    registry,
    kernel,
    env: { ...process.env, HYP_HOME: await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-attach-conflict-')) },
  })

  assert.equal(code, 2)
  assert.equal(stdout.text(), '')
  assert.match(stderr.text(), /unknown argument: --client/)
  assert.deepEqual(calls, [])
})

function fakeClientKernel() {
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const kernel = createKernelRuntime({ commandRegistry: registry })
  /** @type {Array<{ action: 'attach'|'detach', client: string, dryRun: boolean, json: boolean }>} */
  const calls = []
  const clients = new Map(
    ['claude', 'codex'].map((name) => [
      name,
      {
        name,
        defaultUpstream: name === 'claude' ? 'anthropic' : 'openai',
        async attach(ctx) {
          calls.push({
            action: 'attach',
            client: name,
            dryRun: ctx.dryRun === true,
            json: ctx.json === true,
          })
        },
        async detach(ctx) {
          calls.push({
            action: 'detach',
            client: name,
            dryRun: ctx.dryRun === true,
            json: ctx.json === true,
          })
        },
      },
    ])
  )

  // Fake an `hypaware.ai-gateway@2.0.0` surface: that's the range
  // the CLI dispatcher requires after the phase-1 capability bump,
  // and the test's `dispatch(['attach', ...])` call resolves against
  // it before it ever reaches the client hooks above.
  kernel.capabilities.provide('test', 'hypaware.ai-gateway', '2.0.0', {
    registerUpstreamPreset() {},
    registerClient() {},
    registerExchangeProjector() {},
    localEndpoint() {
      return 'http://127.0.0.1:4388'
    },
    getClient(name) {
      return clients.get(name)
    },
    listClients() {
      return Array.from(clients.values())
    },
  })

  return { registry, kernel, calls }
}

test('dispatch forwards a real stdin to command run when the caller omits opts.stdin', async () => {
  // Regression for #352: the bin entry calls `dispatch(argv)` with no opts,
  // so a command that reads stdin (a plugin's sign-in prompt, say) received
  // `ctx.stdin === undefined` and wrongly reported "needs an interactive
  // terminal". stdin must default to `process.stdin`, just as stdout/stderr do.
  const registry = createCommandRegistry()
  /** @type {unknown} */
  let seenStdin = 'not-run'
  registry.register({
    name: 'stdinprobe',
    summary: 'Capture the stdin dispatch hands the command',
    usage: 'hyp stdinprobe',
    async run(_argv, ctx) {
      seenStdin = ctx.stdin
      return 0
    },
  })
  const kernel = createKernelRuntime({ commandRegistry: registry })
  const stdout = makeBuf()
  const stderr = makeBuf()

  // Deliberately omit `stdin` from opts, mirroring `dispatch(argv)` in bin.
  const code = await dispatch(['stdinprobe'], { stdout, stderr, registry, kernel })

  assert.equal(code, 0)
  assert.equal(stderr.text(), '')
  assert.equal(seenStdin, process.stdin)
})

test('ctx.commands.run dispatches a registered command with the same exit code and output as the CLI path', async () => {
  // T4 seam: a command body can invoke another registered command by name
  // through `ctx.commands.run` and get its exit code, without touching the
  // mutable registry. Running the same target through the seam and through
  // the normal `hyp <name>` CLI path must be byte-identical.
  const registry = createCommandRegistry()
  /** @type {unknown} */
  let seenCommands = 'not-run'
  // The target command: writes to stdout/stderr and returns a nonzero exit
  // code, so both the output and the exit code have something to prove.
  registry.register({
    name: 'seamtarget',
    summary: 'Emit fixed output and a nonzero exit code',
    usage: 'hyp seamtarget [args...]',
    async run(argv, ctx) {
      ctx.stdout.write(`seamtarget out: ${argv.join(' ')}\n`)
      ctx.stderr.write('seamtarget err\n')
      return 7
    },
  })
  // The caller: delegates straight through the seam, adding no output of
  // its own, so the only thing the buffers can differ by is the seam.
  registry.register({
    name: 'seamcaller',
    summary: 'Invoke seamtarget through ctx.commands.run',
    usage: 'hyp seamcaller [args...]',
    async run(argv, ctx) {
      seenCommands = ctx.commands
      return ctx.commands.run('seamtarget', argv)
    },
  })
  const kernel = createKernelRuntime({ commandRegistry: registry })

  const argv = ['--flag', 'value']

  // Normal CLI path: `hyp seamtarget --flag value`.
  const directOut = makeBuf()
  const directErr = makeBuf()
  const directCode = await dispatch(['seamtarget', ...argv], {
    stdout: directOut,
    stderr: directErr,
    registry,
    kernel,
  })

  // Seam path: `hyp seamcaller --flag value`, which runs seamtarget through
  // ctx.commands.run.
  const seamOut = makeBuf()
  const seamErr = makeBuf()
  const seamCode = await dispatch(['seamcaller', ...argv], {
    stdout: seamOut,
    stderr: seamErr,
    registry,
    kernel,
  })

  // The seam is populated and exposes only `run`, never the registry.
  assert.equal(typeof (/** @type {any} */ (seenCommands).run), 'function')
  assert.equal(/** @type {any} */ (seenCommands).register, undefined)

  // Identical exit code and identical stdout/stderr across the two paths.
  assert.equal(seamCode, 7)
  assert.equal(seamCode, directCode)
  assert.equal(seamOut.text(), directOut.text())
  assert.equal(seamOut.text(), 'seamtarget out: --flag value\n')
  assert.equal(seamErr.text(), directErr.text())
  assert.equal(seamErr.text(), 'seamtarget err\n')
})

test('ctx.commands.run activates a config-enabled plugin that default activation excludes', async () => {
  // The seam activates the command owner from a fresh config read, so a
  // plugin outside the default set is reachable once the config names it.
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-seam-'))
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/embedder-openai' }, { name: '@hypaware/vector-search' }] })
  )
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  registry.register({
    name: 'seamconfigure',
    summary: 'Run a configure command through the seam, like the wizard does',
    usage: 'hyp seamconfigure',
    async run(argv, ctx) {
      return ctx.commands.run('vector status', [])
    },
  })
  const kernel = createKernelRuntime({ commandRegistry: registry })
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['seamconfigure'], {
    stdout,
    stderr,
    env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
    registry,
    kernel,
  })

  // The command's own answer, not a registry miss.
  assert.equal(code, 0)
  assert.match(stdout.text(), /no vector indexes configured/)
  assert.equal(stderr.text().includes('not in the active config'), false)
})

test('ctx.commands.run does not activate a plugin the effective config leaves out', async () => {
  // The seam's fresh read is the opt-in boundary: a plugin absent from the
  // effective config stays inactive and the miss path reports as before.
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hypaware-seam-'))
  await fs.writeFile(
    path.join(hypHome, 'hypaware-config.json'),
    JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/local-fs' }] })
  )
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  registry.register({
    name: 'seamconfigure',
    summary: 'Run a configure command through the seam, like the wizard does',
    usage: 'hyp seamconfigure',
    async run(argv, ctx) {
      return ctx.commands.run('vector status', [])
    },
  })
  const kernel = createKernelRuntime({ commandRegistry: registry })
  const stdout = makeBuf()
  const stderr = makeBuf()

  const code = await dispatch(['seamconfigure'], {
    stdout,
    stderr,
    env: { ...process.env, HYP_HOME: hypHome, HYP_CONFIG: '' },
    registry,
    kernel,
  })

  assert.equal(code, 2)
  assert.match(stderr.text(), /'vector status' is provided by @hypaware\/vector-search, which is not in the active config/)
})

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

/**
 * @param {unknown} value
 * @returns {NodeJS.ReadStream}
 */
function stdinFor(value) {
  const body = typeof value === 'string' ? value : JSON.stringify(value)
  return /** @type {NodeJS.ReadStream} */ (Readable.from([body]))
}
