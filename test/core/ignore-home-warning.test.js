// @ts-check

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { registerCoreCommands } from '../../src/core/cli/core_commands.js'
import { createCommandRegistry } from '../../src/core/registry/commands.js'

/**
 * @import { CommandRegistration, CommandRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

// `hyp privacy ignore` whose resolved target is the home directory (#3252):
// a marker there governs every project under home, so an interactive
// terminal is asked first ([y/N]) and a caller with no terminal gets the
// write with a warning, never a wait. Every test roots a temporary home and
// passes it as `env.HOME`, which home resolution reads first (LLP 0300).

const QUESTION = 'This will create ~/.hypignore and exclude projects under your home directory from recording and history imports. To exclude just one project, run `hyp privacy ignore /path/to/project`. Continue? [y/N] '
const WARNING = 'warning: this created ~/.hypignore, which excludes projects under your home directory from recording and history imports. To undo it, run `hyp privacy unignore` from your home directory. To exclude just one project, run `hyp privacy ignore /path/to/project`.\n'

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

/** @returns {CommandRegistration} */
function ignoreCommand() {
  const registry = createCommandRegistry()
  registerCoreCommands(registry)
  const command = registry.get('privacy ignore')
  assert.ok(command, 'privacy ignore is registered')
  return /** @type {CommandRegistration} */ (command)
}

/**
 * A terminal stdin that answers once; `null` ends it with no answer (EOF).
 * @param {string | null} answer
 */
function ttyAnswering(answer) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true })
  setImmediate(() => (answer === null ? stdin.end() : stdin.end(`${answer}\n`)))
  return stdin
}

/**
 * @param {string[]} argv
 * @param {{ cwd: string, home: string, stdin?: unknown }} opts
 */
async function ignore(argv, opts) {
  const stdout = makeBuf()
  const stderr = makeBuf()
  const ctx = /** @type {any} */ ({
    stdout,
    stderr,
    cwd: opts.cwd,
    env: { HOME: opts.home },
    config: { version: 2 },
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
  })
  const code = await ignoreCommand().run(argv, /** @type {CommandRunContext} */ (ctx))
  return { code, stdout: stdout.text(), stderr: stderr.text() }
}

/**
 * A temporary home holding `work/client` and `work/team`, the issue's
 * reproduction, outside any git repository.
 * @param {(t: { home: string, client: string, team: string }) => Promise<void>} fn
 */
async function withHome(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'hyp-home-ignore-'))
  try {
    const home = path.join(root, 'home')
    const client = path.join(home, 'work', 'client')
    const team = path.join(home, 'work', 'team')
    mkdirSync(client, { recursive: true })
    mkdirSync(team, { recursive: true })
    await fn({ home, client, team })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('run from home with no path, no terminal: writes ~/.hypignore with a warning and does not wait', async () => {
  await withHome(async ({ home }) => {
    // A stdin that never answers: the command must not read it.
    const res = await ignore([], { cwd: home, home, stdin: new PassThrough() })
    assert.equal(res.code, 0)
    assert.ok(existsSync(path.join(home, '.hypignore')), 'the write goes ahead as before')
    assert.equal(res.stderr, WARNING)
    assert.doesNotMatch(res.stderr, /Continue\?/, 'no prompt without a terminal')
  })
})

test('`.` from home and an explicit home path both warn', async () => {
  await withHome(async ({ home, team }) => {
    const dot = await ignore(['.'], { cwd: home, home })
    assert.equal(dot.code, 0)
    assert.equal(dot.stderr, WARNING)
    rmSync(path.join(home, '.hypignore'))
    const explicit = await ignore([home], { cwd: team, home })
    assert.equal(explicit.code, 0)
    assert.equal(explicit.stderr, WARNING)
    assert.ok(existsSync(path.join(home, '.hypignore')))
    assert.ok(!existsSync(path.join(team, '.hypignore')))
  })
})

test('a home that is a git repository warns from a folder under it', async () => {
  await withHome(async ({ home, client }) => {
    mkdirSync(path.join(home, '.git'))
    const res = await ignore([], { cwd: client, home })
    assert.equal(res.code, 0)
    assert.ok(existsSync(path.join(home, '.hypignore')), 'the repo root is home')
    assert.equal(res.stderr, WARNING)
  })
})

test('home given through a symlink is still home', async () => {
  await withHome(async ({ home }) => {
    const link = path.join(path.dirname(home), 'home-link')
    // A junction needs no privilege on Windows; the type is ignored elsewhere.
    symlinkSync(home, link, 'junction')
    const res = await ignore([], { cwd: home, home: link })
    assert.equal(res.code, 0)
    assert.equal(res.stderr, WARNING)
  })
})

test('an explicit project path from home ignores only that project, with no warning', async () => {
  await withHome(async ({ home, client, team }) => {
    const res = await ignore([client], { cwd: home, home, stdin: ttyAnswering(null) })
    assert.equal(res.code, 0)
    assert.equal(res.stderr, '')
    assert.ok(existsSync(path.join(client, '.hypignore')))
    assert.ok(!existsSync(path.join(home, '.hypignore')))
    assert.ok(!existsSync(path.join(team, '.hypignore')))
  })
})

test('on a terminal, yes writes the home-wide marker after the issue\'s question', async () => {
  await withHome(async ({ home }) => {
    const res = await ignore([], { cwd: home, home, stdin: ttyAnswering('y') })
    assert.equal(res.code, 0)
    assert.ok(res.stderr.startsWith(QUESTION), res.stderr)
    assert.doesNotMatch(res.stderr, /warning:/, 'the question already said it')
    assert.ok(existsSync(path.join(home, '.hypignore')))
    assert.match(res.stdout, /wrote .*\.hypignore/)
  })
})

test('on a terminal, no, a bare enter or EOF leaves the filesystem unchanged', async () => {
  for (const answer of ['n', '', null, 'maybe']) {
    await withHome(async ({ home }) => {
      const res = await ignore([], { cwd: home, home, stdin: ttyAnswering(answer) })
      assert.equal(res.code, 0, `answer ${JSON.stringify(answer)}`)
      assert.ok(res.stderr.startsWith(QUESTION))
      assert.ok(!existsSync(path.join(home, '.hypignore')), `answer ${JSON.stringify(answer)} wrote nothing`)
      assert.equal(res.stdout, 'ignore cancelled\n')
    })
  }
})

test('an existing home-wide marker still answers "already ignored" without asking', async () => {
  await withHome(async ({ home, team }) => {
    await ignore([], { cwd: home, home, stdin: ttyAnswering('y') })
    const res = await ignore([], { cwd: team, home, stdin: ttyAnswering(null) })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^already ignored \(governed by /)
    assert.equal(res.stderr, '')
  })
})
