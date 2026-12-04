// @ts-check

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { runSessionIgnore, runSessionUnignore } from '../../hypaware-core/plugins-workspace/ai-gateway/src/session_command.js'
import { runClaudeSessionContextHook } from '../../hypaware-core/plugins-workspace/claude/src/hook_command.js'
import { createControlHandler } from '../../src/core/control/session_ignore.js'
import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'

/**
 * @import { IncomingMessage, ServerResponse } from 'node:http'
 */

/**
 * Issue #1891, the Claude lane. `claude --fork-session` (and `/branch`) copies
 * the conversation into a new transcript under a NEW session id, and every
 * recorder drops on the id alone, so an opt-out taken on a session covered none
 * of its copies.
 *
 * Claude hands a hook no parent id, so a copy is recognised by what it keeps:
 * each copied line's `uuid` and `timestamp` are carried over while `sessionId`
 * is rewritten. The fingerprint is the first lines the ignored session wrote
 * itself, told apart from the lines it inherited by their timestamps against
 * its file's creation. So these tests run on real time: each generation of
 * forks is written `GENERATION_MS` after the one it copies, as a person forking
 * a conversation always is.
 *
 * They drive the real chain: the real `hyp session ignore` / `unignore` verbs
 * against a real control route over a real `SessionIgnoreSet`, then the real
 * managed hook against the forked transcripts. The false-positive direction
 * (a session wrongly ignored) is asserted as carefully as the leak direction:
 * it destroys capture silently.
 *
 * @ref LLP 0637#hook-closes-the-fork [tests]
 * @ref LLP 0637#match [tests]
 * @ref LLP 0637#unignore-family [tests]
 */

const GENERATION_MS = 2100

test('ignoring a fork leaves its parent and siblings recorded; a later copy of it is closed, from any point in its own lines; a copy of only what it inherited is not', async () => {
  const env = stage()
  try {
    await withRecorder(env, async (harness) => {
      const P = root(env, 'P', 4)
      await nextGeneration()
      const F1 = fork(env, 'F1', P, P.length, 2)
      fork(env, 'F2', P, P.length, 1)

      assert.equal(await runSessionIgnore(['session-F1'], harness.cliCtx), 0)
      assert.equal(harness.store.has('session-F1'), true)

      // The parent and the sibling carry the head F1 copied, never F1's own lines.
      await prompt(env, harness, 'P')
      await prompt(env, harness, 'F2')
      assert.equal(harness.store.has('session-P'), false, 'the parent of an ignored fork is still recorded')
      assert.equal(harness.store.has('session-F2'), false, 'and so is its sibling')

      await nextGeneration()
      fork(env, 'G', F1, F1.length, 1)
      await start(env, harness, 'G')
      assert.equal(harness.store.has('session-G'), true, 'a fork of the ignored fork is closed before its first exchange')

      // `--resume-session-at`: a copy from an earlier point. Inside F1's own
      // lines it still carries F1's first own line; before them it carries
      // only P, which nobody ignored.
      fork(env, 'R', F1, P.length + 1, 1)
      fork(env, 'Q', F1, 3, 1)
      await start(env, harness, 'R')
      await start(env, harness, 'Q')
      assert.equal(harness.store.has('session-R'), true, 'a copy from a point inside F1\'s own lines is closed')
      assert.equal(harness.store.has('session-Q'), false, 'a copy of only what F1 inherited is recorded')
    })
  } finally { cleanup(env) }
})

test('ignoring a session closes its forks and their forks; a fork made before the ignore is closed at its next prompt; the check repeats and then does no work', async () => {
  const env = stage()
  try {
    await withRecorder(env, async (harness) => {
      const P = root(env, 'P', 3)
      await nextGeneration()
      fork(env, 'X', P, P.length, 1)
      assert.equal(await runSessionIgnore(['session-P'], harness.cliCtx), 0)

      // A fork that has not written anything yet, started as a plain startup:
      // not checked at start, closed at its first prompt.
      const F1 = fork(env, 'F1', P, P.length, 0)
      await start(env, harness, 'F1', 'startup')
      assert.equal(harness.store.has('session-F1'), false)
      await prompt(env, harness, 'F1')
      assert.equal(harness.store.has('session-F1'), true, 'the prompt is the backstop')
      harness.calls.length = 0
      await prompt(env, harness, 'F1')
      assert.deepEqual(harness.calls, [], 'an already-excluded session re-runs nothing')

      // X was forked before P was ignored. Each of its requests replays P's
      // conversation, so it is closed at its next prompt.
      await prompt(env, harness, 'X')
      assert.equal(harness.store.has('session-X'), true, 'a fork made before the ignore is closed at its next prompt')

      await nextGeneration()
      fork(env, 'F1F', F1, F1.length, 1)
      await start(env, harness, 'F1F')
      assert.equal(harness.store.has('session-F1F'), true, 'a fork of a fork is closed by the original ignore')
    })
  } finally { cleanup(env) }
})

test('unignore refuses a copy while the session it copies stays ignored, naming it; releasing that session keeps its copies closed under fingerprints of their own', async () => {
  const env = stage()
  try {
    await withRecorder(env, async (harness) => {
      const S = root(env, 'S', 3)
      assert.equal(await runSessionIgnore(['session-S'], harness.cliCtx), 0)
      await nextGeneration()
      const H = fork(env, 'H', S, S.length, 0)
      await start(env, harness, 'H')
      fork(env, 'G', S, S.length, 1)
      await start(env, harness, 'G')
      assert.equal(harness.store.has('session-H'), true)
      assert.equal(harness.store.has('session-G'), true)
      assert.equal(hasFingerprint(env, 'session-H'), false, 'a fork with nothing of its own yet is covered by S')
      harness.resetCli()

      // G alone would be ignored again at its next prompt.
      assert.equal(await runSessionUnignore(['session-G'], harness.cliCtx), 4)
      assert.match(harness.cliErr(), /not unignored: session session-G is a copy of ignored session session-S/)
      assert.match(harness.cliErr(), /hyp session unignore -- session-G session-S/)
      assert.equal(harness.store.has('session-G'), true, 'a refusal removes nothing')
      harness.resetCli()
      assert.equal(await runSessionUnignore(['session-G', '--json'], harness.cliCtx), 4)
      const refusal = JSON.parse(harness.cliOut())
      assert.equal(refusal.status, 'refused')
      assert.equal(refusal.reason, 'fork_of_ignored_session')
      assert.deepEqual(refusal.ignored_ancestors, ['session-S'])
      harness.resetCli()

      // H writes a line while ignored; then S is released. Releasing the
      // session a copy came from is never refused.
      appendOwn(env, 'H', H, 1)
      assert.equal(await runSessionUnignore(['session-S'], harness.cliCtx), 0)
      assert.equal(harness.store.has('session-S'), false)
      assert.equal(harness.store.has('session-H'), true, 'its copies stay ignored')
      assert.equal(harness.store.has('session-G'), true)
      assert.equal(hasFingerprint(env, 'session-H'), true, 'H now carries a fingerprint of its own')
      await prompt(env, harness, 'S')
      assert.equal(harness.store.has('session-S'), false, 'the released session stays released')

      await nextGeneration()
      fork(env, 'HH', /** @type {any} */ (readLines(env, 'H')), readLines(env, 'H').length, 1)
      await start(env, harness, 'HH')
      assert.equal(harness.store.has('session-HH'), true, 'a fork of H is still closed after S was released')
    })
  } finally { cleanup(env) }
})

test('unignore of a session with no ignored source is unchanged, and two unrelated sessions never match each other', async () => {
  const env = stage()
  try {
    await withRecorder(env, async (harness) => {
      root(env, 'A', 2)
      root(env, 'X', 2)
      assert.equal(await runSessionIgnore(['session-A'], harness.cliCtx), 0)
      assert.equal(await runSessionIgnore(['session-X'], harness.cliCtx), 0)
      assert.equal(await runSessionUnignore(['session-A'], harness.cliCtx), 0)
      assert.equal(harness.store.has('session-A'), false)
      assert.equal(harness.store.has('session-X'), true)
      assert.equal(hasFingerprint(env, 'session-A'), false, 'its fingerprint went with it')
    })
  } finally { cleanup(env) }
})

test('the ignore receipt says whether fork protection was armed', async () => {
  const env = stage()
  try {
    await withRecorder(env, async (harness) => {
      // No transcript on record: the exclusion still stands, and the receipt
      // refuses to imply a protection it did not establish.
      assert.equal(await runSessionIgnore(['codex-container', '--json'], harness.cliCtx), 0)
      assert.equal(JSON.parse(harness.cliOut()).fork_protection, 'unconfirmed')
      harness.resetCli()

      root(env, 'A', 2)
      assert.equal(await runSessionIgnore(['session-A', '--json'], harness.cliCtx), 0)
      assert.equal(JSON.parse(harness.cliOut()).fork_protection, 'armed')
      harness.resetCli()

      assert.equal(await runSessionIgnore(['session-A'], harness.cliCtx), 0)
      assert.match(harness.cliOut(), /fork of this session .* is excluded automatically/)
    })
  } finally { cleanup(env) }
})

test('a recorder that persists nothing arms nothing, and the receipt says so', async () => {
  const env = stage()
  try {
    // The Cursor and OpenCode listeners answer this route over a plain Set, so
    // `ignored: true` can come back with no marker on disk. A fingerprint
    // written against that would be an exclusion nothing can remove.
    await withRecorder(env, async (harness) => {
      root(env, 'A', 2)
      assert.equal(await runSessionIgnore(['session-A', '--json'], harness.cliCtx), 0)
      assert.equal(JSON.parse(harness.cliOut()).fork_protection, 'unconfirmed')
      assert.equal(fs.existsSync(path.join(env.stateRoot, 'session-ignores')), false, 'no marker')
      assert.equal(hasFingerprint(env, 'session-A'), false, 'no fingerprint')
    }, { durable: false })
  } finally { cleanup(env) }
})

function stage() {
  const hypHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-guard-'))
  const stateRoot = path.join(hypHome, 'hypaware')
  const transcripts = path.join(hypHome, 'transcripts')
  fs.mkdirSync(transcripts, { recursive: true })
  return {
    hypHome,
    stateRoot,
    transcripts,
    cwd: path.join(hypHome, 'repo'),
    stateFile: path.join(stateRoot, 'plugins', '@hypaware', 'claude', 'session-context.jsonl'),
  }
}

/**
 * Is the persistent marker on disk? Computed here from the documented name
 * (sha256 of the id's JSON encoding) rather than read through the store API,
 * so this file tests the BEHAVIOUR of the fix and not merely its new exports.
 *
 * @param {ReturnType<typeof stage>} env
 * @param {string} id
 */
function hasSessionIgnoreMarker(env, id) {
  const name = createHash('sha256').update(JSON.stringify(id)).digest('hex')
  return fs.existsSync(path.join(env.stateRoot, 'session-ignores', `${name}.json`))
}

/** @param {ReturnType<typeof stage>} env */
function cleanup(env) {
  fs.rmSync(env.hypHome, { recursive: true, force: true })
}

/** @returns {Promise<void>} */
function nextGeneration() {
  return new Promise((resolve) => setTimeout(resolve, GENERATION_MS))
}

/** @param {ReturnType<typeof stage>} env @param {string} tag */
function transcriptPath(env, tag) {
  return path.join(env.transcripts, `session-${tag}.jsonl`)
}

/**
 * A transcript line as this test keeps it: its uuid, its parent and its time.
 * @param {string | null} parentUuid
 */
function newLine(parentUuid) {
  return { uuid: randomUUID(), parentUuid, timestamp: new Date().toISOString() }
}

/**
 * @param {ReturnType<typeof stage>} env
 * @param {string} tag
 * @param {Array<{ uuid: string, parentUuid: string | null, timestamp: string }>} lines
 */
function writeTranscriptLines(env, tag, lines) {
  fs.writeFileSync(transcriptPath(env, tag), lines.map((line, i) => JSON.stringify({
    sessionId: `session-${tag}`,
    ...line,
    type: i % 2 === 0 ? 'user' : 'assistant',
    message: { role: i % 2 === 0 ? 'user' : 'assistant', content: 'conversation text that must never be fingerprinted' },
  })).join('\n') + '\n')
  recordSessionContext(env, tag)
  return lines
}

/** A new conversation of `count` lines. @param {ReturnType<typeof stage>} env @param {string} tag @param {number} count */
function root(env, tag, count) {
  /** @type {Array<{ uuid: string, parentUuid: string | null, timestamp: string }>} */
  const lines = []
  for (let i = 0; i < count; i++) lines.push(newLine(lines.at(-1)?.uuid ?? null))
  return writeTranscriptLines(env, tag, lines)
}

/**
 * A fork: a new transcript file holding the first `upto` lines of `from`, as
 * copied (same uuids, same timestamps), then `own` lines of its own.
 * @param {ReturnType<typeof stage>} env
 * @param {string} tag
 * @param {Array<{ uuid: string, parentUuid: string | null, timestamp: string }>} from
 * @param {number} upto
 * @param {number} own
 */
function fork(env, tag, from, upto, own) {
  const lines = from.slice(0, upto).map((line) => ({ ...line }))
  for (let i = 0; i < own; i++) lines.push(newLine(lines.at(-1)?.uuid ?? null))
  return writeTranscriptLines(env, tag, lines)
}

/**
 * New lines appended to an existing transcript (its file, so its creation
 * time, is unchanged).
 * @param {ReturnType<typeof stage>} env
 * @param {string} tag
 * @param {Array<{ uuid: string, parentUuid: string | null, timestamp: string }>} lines
 * @param {number} count
 */
function appendOwn(env, tag, lines, count) {
  for (let i = 0; i < count; i++) {
    const line = newLine(lines.at(-1)?.uuid ?? null)
    lines.push(line)
    fs.appendFileSync(transcriptPath(env, tag), JSON.stringify({ sessionId: `session-${tag}`, ...line, type: 'user', message: { role: 'user', content: 'more text' } }) + '\n')
  }
}

/** @param {ReturnType<typeof stage>} env @param {string} tag */
function readLines(env, tag) {
  return fs.readFileSync(transcriptPath(env, tag), 'utf8').split('\n').filter(Boolean).map((line) => {
    const { uuid, parentUuid, timestamp } = JSON.parse(line)
    return { uuid, parentUuid, timestamp }
  })
}

/** @param {ReturnType<typeof stage>} env @param {string} id */
function hasFingerprint(env, id) {
  const name = createHash('sha256').update(JSON.stringify(id)).digest('hex')
  return fs.existsSync(path.join(env.stateRoot, 'session-fork-fingerprints', `${name}.json`))
}

/** @param {ReturnType<typeof stage>} env @param {{ cliCtx: any, calls: string[] }} harness @param {string} tag @param {string} [source] */
function start(env, harness, tag, source = 'fork') {
  return runHook(env, harness, { session_id: `session-${tag}`, cwd: env.cwd, transcript_path: transcriptPath(env, tag), hook_event_name: 'SessionStart', source })
}

/** @param {ReturnType<typeof stage>} env @param {{ cliCtx: any, calls: string[] }} harness @param {string} tag */
function prompt(env, harness, tag) {
  return runHook(env, harness, { session_id: `session-${tag}`, cwd: env.cwd, transcript_path: transcriptPath(env, tag), hook_event_name: 'UserPromptSubmit' })
}

/** @param {ReturnType<typeof stage>} env @param {string} tag */
function recordSessionContext(env, tag) {
  fs.mkdirSync(path.dirname(env.stateFile), { recursive: true })
  fs.appendFileSync(env.stateFile, JSON.stringify({
    session_id: `session-${tag}`,
    cwd: env.cwd,
    transcript_path: transcriptPath(env, tag),
    ts: new Date().toISOString(),
  }) + '\n')
}

/**
 * A live recorder: the shared control route over a real persistent store, plus
 * a CLI context pointed at it the way the gateway's pinned `listen` does.
 *
 * `durable: false` is the other shape the route is served in: the Cursor and
 * OpenCode listeners hold their drop set in a process-lifetime `Set`, so a
 * confirmed 200 from one of those writes no marker to disk.
 *
 * @param {ReturnType<typeof stage>} env
 * @param {(harness: {
 *   store: SessionIgnoreSet,
 *   cliCtx: any,
 *   cliOut: () => string,
 *   cliErr: () => string,
 *   resetCli: () => void,
 *   calls: string[],
 * }) => Promise<void>} fn
 * @param {{ durable?: boolean }} [opts]
 */
async function withRecorder(env, fn, opts = {}) {
  const store = opts.durable === false
    ? /** @type {any} */ (new Set())
    : new SessionIgnoreSet(env.stateRoot)
  const handler = createControlHandler({ ignoredSessions: store })
  const server = http.createServer((req, res) => {
    handler(
      /** @type {IncomingMessage} */ (req),
      /** @type {ServerResponse} */ (res),
      new URL(req.url ?? '/', 'http://127.0.0.1')
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  let out = ''
  let err = ''
  const cliCtx = {
    stdout: { write: (/** @type {string} */ s) => { out += s; return true } },
    stderr: { write: (/** @type {string} */ s) => { err += s; return true } },
    env: { HYP_HOME: env.hypHome },
    cwd: env.cwd,
    config: { version: 2, plugins: [{ name: '@hypaware/ai-gateway', config: { listen: `127.0.0.1:${port}` } }] },
  }
  /** @type {string[]} */
  const calls = []
  try {
    await fn({
      store,
      cliCtx: /** @type {any} */ (cliCtx),
      cliOut: () => out,
      cliErr: () => err,
      resetCli: () => { out = ''; err = '' },
      calls,
    })
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)))
  }
}

/**
 * Run the managed hook exactly as Claude Code invokes it, with the opt-out call
 * routed through the real CLI verb in-process rather than a re-spawn of `hyp`.
 *
 * @param {ReturnType<typeof stage>} env
 * @param {{ cliCtx: any, calls: string[] }} harness
 * @param {Record<string, unknown>} event
 */
async function runHook(env, harness, event) {
  let stderr = ''
  const ctx = /** @type {any} */ ({
    stdout: { write: () => true },
    stderr: { write: (/** @type {string} */ s) => { stderr += s; return true } },
    stdin: Readable.from([JSON.stringify(event)]),
    env: { HYP_HOME: env.hypHome },
    cwd: env.cwd,
    config: { version: 2, plugins: [] },
  })
  const code = await runClaudeSessionContextHook(
    ['--state-file', env.stateFile],
    ctx,
    {
      gitBranch: async () => undefined,
      gitRepoFacts: async () => ({}),
      sweepSpool: async () => undefined,
      ignoreSession: async (/** @type {string} */ sessionId) => {
        harness.calls.push(sessionId)
        const code = await runSessionIgnore([sessionId, '--json'], harness.cliCtx)
        if (code !== 0) throw new Error(`hyp session ignore exited ${code}`)
      },
    }
  )
  return { code, stderr }
}
