// @ts-check

/**
 * The import judges each turn of a Codex chat by its folder, and from a call
 * that works in a stricter one on by that one. The provider runs through the
 * real materializer and policy matcher.
 *
 * @ref LLP 0654#codex [tests]
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { aiGatewayBackfillMaterializer } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { createCodexBackfillProvider } from '../../hypaware-core/plugins-workspace/codex/src/backfill.js'
import { createUsagePolicyResolver } from '../../src/core/usage-policy/index.js'

const OPEN = '/work/open'
const OTHER = '/work/other'
const LOCAL = '/work/local'
const IGNORED = '/work/ignored'
const FAR = '/far/it\'s'

/** @param {Record<string, unknown>} payload */
const item = (payload) => ({ type: 'response_item', payload })
/** @param {string} type @param {string} turn_id */
const event = (type, turn_id) => ({ type: 'event_msg', payload: { type, turn_id } })
/** @param {string} turn_id @param {string} [cwd] */
const context = (turn_id, cwd) => ({ type: 'turn_context', payload: { turn_id, cwd, model: 'm' } })
/** @param {string} id @param {string | undefined} cwd @param {Record<string, unknown>[]} lines */
const turn = (id, cwd, ...lines) => [event('task_started', id), context(id, cwd), ...lines, event('task_complete', id)]
/** @param {string} text @param {string} [kind] */
const typed = (text, kind = 'user.text') => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }], internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] } })
/** @param {string} text */
const notice = (text) => typed(text, 'context.notice')
/** @param {string} text */
const answer = (text) => item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
/** A call and its result. @param {string} id @param {string} input @param {string} [name] */
const call = (id, input, name = 'exec') => [item({ type: 'custom_tool_call', name, call_id: id, input }), item({ type: 'custom_tool_call_output', call_id: id, output: `out-${id}` })]
/** @param {string} workdir */
const ls = (workdir) => `await tools.exec_command({ cmd: "ls", workdir: "${workdir}" })\n`

/**
 * @param {string} first the folder in the header
 * @param {Record<string, unknown>[]} lines
 * @param {{ folder?: string, title?: string }} [opts]
 */
async function run(first, lines, { folder, title } = {}) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-turn-folder-'))
  try {
    const dir = path.join(homeDir, '.codex', 'sessions')
    await fs.mkdir(dir, { recursive: true })
    const timestamp = '2026-05-25T19:56:40.000Z'
    if (title) await fs.writeFile(path.join(homeDir, '.codex', 'session_index.jsonl'), JSON.stringify({ id: 'chat', thread_name: title, updated_at: timestamp }) + '\n')
    const meta = { type: 'session_meta', payload: { id: 'chat', cwd: first, thread_source: 'user', git: { repository_url: 'https://example.com/first.git', commit_hash: 'abc', branch: 'main' } } }
    await fs.writeFile(path.join(dir, 'rollout-chat.jsonl'), [meta, ...lines].map((line) => JSON.stringify({ timestamp, ...line })).join('\n') + '\n')
    const marks = new Map([[path.resolve(LOCAL, '.hypignore'), 'local-only\n'], [path.resolve(FAR, '.hypignore'), 'local-only\n'], [path.resolve(IGNORED, '.hypignore'), 'ignore\n']])
    const resolver = createUsagePolicyResolver({ existsSync: (p) => marks.has(path.resolve(p)), readFileSync: (p) => marks.get(path.resolve(String(p))) ?? '' })
    const log = { debug() {}, info() {}, warn() {}, error() {} }
    /** @type {any[]} */
    const rows = []
    for await (const got of createCodexBackfillProvider({ homeDir, resolver }).run(/** @type {any} */ ({ env: {}, cacheRoot: homeDir, dryRun: false, log, storage: {}, folder: folder && path.resolve(folder) }))) {
      if (got.type !== 'event') rows.push(...await aiGatewayBackfillMaterializer().materialize(got, /** @type {any} */ ({ log, env: {}, storage: {} })))
    }
    return rows
  } finally { await fs.rm(homeDir, { recursive: true, force: true }) }
}

/** Text or call id, and the folder of the row. @param {any[]} rows */
const placed = (rows) => rows.map((row) => `${row.attributes?.session?.title ?? row.content_text ?? row.tool_call_id}@${String(row.cwd).replaceAll('\\', '/').split('/').at(-1)}`)

/** @type {[string, string, Record<string, unknown>[], string[], { folder?: string, title?: string }?][]} */
const CASES = [
  ['a chat with open folders only loses nothing', OPEN,
    [...turn('1', OPEN, notice('notice'), typed('one'), ...call('c', ls(OTHER)), answer('two')), ...turn('2', OTHER, typed('three'))],
    ['notice@open', 'one@open', 'c@open', 'out-c@open', 'two@open', 'three@other', 'name@open'], { title: 'name' }],
  ['began open, a turn in an ignored folder', OPEN,
    [...turn('1', OPEN, notice('early'), answer('a')), ...turn('2', IGNORED, typed('p'), answer('b')), ...turn('3', OPEN, notice('late'), typed('q'), answer('c'))],
    ['early@open', 'a@open', 'q@open', 'c@open'], { title: 'name' }],
  ['began open, a turn in a local-only folder', OPEN,
    [...turn('1', OPEN, answer('a')), ...turn('2', LOCAL, typed('p')), ...turn('3', OPEN, notice('late'), typed('q'))],
    ['a@open', 'p@local', 'late@local', 'q@open', 'name@local'], { title: 'name' }],
  ['began ignored, goes on in an open one', IGNORED,
    [...turn('1', IGNORED, typed('p'), answer('a')), ...turn('2', OPEN, notice('late'), typed('q'), answer('b'))],
    ['q@open', 'b@open'], { title: 'name' }],
  ['began local-only, goes on in an open one', LOCAL,
    [...turn('1', LOCAL, typed('p')), ...turn('2', OPEN, notice('late'), typed('q'))],
    ['p@local', 'late@local', 'q@open', 'name@local'], { title: 'name' }],
  ['from a call in an ignored folder to the end of its turn, also when the context comes again', OPEN,
    [event('task_started', '1'), context('1', OPEN), typed('p'), answer('a'), ...call('c', ls(IGNORED)), answer('b'), context('1', OPEN), answer('b2'), event('task_complete', '1'), ...turn('2', OPEN, typed('q'), answer('d'))],
    ['p@open', 'a@open', 'q@open', 'd@open']],
  ['the second call of a script counts', OPEN,
    [...turn('1', OPEN, ...call('c', ls(OTHER) + ls(LOCAL)))],
    ['c@local', 'out-c@local']],
  ['a relative work folder starts from the folder of the turn, also after a call elsewhere', OPEN,
    [...turn('1', OPEN, ...call('c', ls(FAR)), ...call('d', ls('../ignored')), answer('a')), ...turn('2', OPEN, answer('b'))],
    ['c@it\'s', 'out-c@it\'s', 'b@open']],
  ['a relative work folder in a turn that names none starts from the header', OPEN,
    [...turn('1', undefined, typed('p'), ...call('c', ls('../ignored')), answer('a'))],
    ['p@open']],
  ['the output of a running command that an open turn asks for', OPEN,
    [...turn('1', OPEN, ...call('c', ls(IGNORED))), ...turn('2', OPEN, ...call('w', '{}', 'wait'), ...call('s', '{}', 'write_stdin'), ...call('t', 'text(await tools.write_stdin({ session_id: 7 }))'), answer('d'))],
    ['w@open', 's@open', 't@open', 'd@open']],
  ['a summary after the visit', OPEN,
    [...turn('1', OPEN, ...call('c', ls(LOCAL))), { type: 'compacted', payload: { message: 'sum' } }, ...turn('2', OPEN, answer('d'), { ...answer('written'), metadata: { compaction_output: true } }, answer('e'))],
    ['c@local', 'out-c@local', 'sum@local', 'd@open', 'written@local', 'e@open']],
  ['a script that loads what one kept in a closed folder', OPEN,
    [...turn('1', OPEN, ...call('k', 'store("mine", 1)')), ...turn('2', OPEN, ...call('c', ls(IGNORED) + 'store("found", r)')),
      ...turn('3', OPEN, ...call('m', 'load("mine")'), ...call('l', 'text(load("found"))'), answer('b')), ...turn('4', OPEN, answer('d'))],
    ['k@open', 'out-k@open', 'm@open', 'out-m@open', 'd@open']],
  ['only the header names a folder, an ignored one', IGNORED, [typed('p'), answer('a')], []],
  ['only the header names a folder, an open one', OPEN, [typed('p'), answer('a')], ['p@open', 'a@open']],
  ['a turn that names no folder, the header an ignored one', IGNORED,
    [...turn('1', undefined, typed('p')), event('task_started', '2'), typed('q'), event('task_complete', '2'), ...turn('3', OPEN, typed('r'))], ['r@open']],
  ['a turn that names no folder, after a visit', OPEN,
    [...turn('1', OPEN, ...call('c', ls(LOCAL))), ...turn('2', undefined, typed('p')), event('task_started', '3'), typed('q'), event('task_complete', '3'), ...turn('4', OPEN, typed('r'))],
    ['c@local', 'out-c@local', 'p@local', 'q@local', 'r@open']],
  ['a call in an open folder does not open a turn that names none', IGNORED,
    [...turn('1', undefined, typed('p'), ...call('c', ls(OPEN)), answer('a')), ...turn('2', OPEN, typed('q'))], ['q@open']],
  ['a turn that names no folder, the header an open one', OPEN,
    [...turn('1', undefined, typed('p')), event('task_started', '2'), typed('q'), event('task_complete', '2')], ['p@open', 'q@open']],
  ['a copied chat, from an ignored folder into an open one', OPEN,
    [{ type: 'session_meta', payload: { id: 'old', cwd: IGNORED } }, ...turn('1', IGNORED, typed('p'), answer('a')), ...turn('2', OPEN, notice('late'), typed('q'))], ['q@open']],
  ['a copied chat, from an open folder into an ignored one', IGNORED,
    [{ type: 'session_meta', payload: { id: 'old', cwd: OPEN } }, ...turn('1', OPEN, typed('p'), answer('a')), ...turn('2', IGNORED, typed('q'))], ['p@open', 'a@open']],
  ['limited to the folder of the second turn', '/work/first',
    [...turn('1', '/work/first', typed('p')), ...turn('2', OPEN, typed('q'))], ['p@first', 'q@open'], { folder: OPEN }],
  ['limited to a folder that is ignored', OPEN,
    [...turn('1', OPEN, typed('p')), ...turn('2', IGNORED, typed('q'))], [], { folder: IGNORED }],
]
for (const [name, first, lines, rows, opts] of CASES) test(name, async () => assert.deepEqual(placed(await run(first, lines, opts)), rows))

test('the path and the repository of the first folder stay with its messages', async () => {
  const rows = await run(LOCAL, [...turn('1', LOCAL, typed('p')), ...turn('2', OPEN, typed('q'))])
  assert.deepEqual(rows.map(({ attributes: { codex }, git_remote, git_branch, head_sha }) => [codex.workspace, codex.git_origin_url, codex.git_commit, git_remote ?? undefined, git_branch ?? undefined, head_sha ?? undefined]), [
    [LOCAL, 'https://example.com/first.git', 'abc', 'https://example.com/first.git', 'main', 'abc'],
    [undefined, undefined, undefined, undefined, undefined, undefined],
  ])
  assert.ok(!JSON.stringify(rows[1]).includes('first.git') && !JSON.stringify(rows[1]).includes(LOCAL))
  assert.deepEqual(rows.map((row) => row.message_index), [0, 1])
})
