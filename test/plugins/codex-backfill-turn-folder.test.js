// @ts-check

/**
 * The rollout import judges each turn of a Codex chat by the folder that turn
 * worked in, and what can repeat text from elsewhere by the strictest folder of
 * the chat, with the real policy matcher and the real gateway materializer.
 *
 * @ref LLP 0654#codex [tests]
 *
 * @import { BackfillItem } from '../../hypaware-plugin-kernel-types.js'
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
/** Codex ends the name of a rollout with the id of its thread. */
const CHAT = '00000000-0000-4000-8000-000000000001'

test('each turn is stored under its own folder, and one in an ignored folder is not', async () => {
  assert.deepEqual(await stored({ cwd: OPEN, lines: [...turn(1, OPEN), ...turn(2, IGNORED), ...turn(3, LOCAL), ...turn(4, OPEN)] }), [
    '1 question@/work/open', '1 answer@/work/open',
    '3 question@/work/local', '3 answer@/work/local',
    '4 question@/work/open', '4 answer@/work/open',
  ])
})

test('a chat that begins in an ignored folder is stored from its first open turn', async () => {
  assert.deepEqual(await stored({ cwd: IGNORED, lines: [say('before'), ...turn(1, IGNORED), ...turn(2, OPEN)] }), [
    '2 question@/work/open', '2 answer@/work/open',
  ])
})

test('what comes before the first turn belongs to the stricter of the two folders', async () => {
  for (const [cwd, first, folder] of [[OPEN, LOCAL, LOCAL], [LOCAL, OPEN, LOCAL], [OPEN, OTHER, OPEN]]) {
    assert.equal((await stored({ cwd, lines: [say('before'), ...turn(1, first)] }))[0], `before@${folder}`)
  }
  assert.deepEqual(await stored({ cwd: OPEN, lines: [say('before'), ...turn(1, IGNORED)] }), [])
})

test('a turn whose folder is not known belongs to the strictest of the chat', async () => {
  const unknown = turn(2)
  assert.deepEqual((await stored({ cwd: OPEN, lines: [...turn(1, OPEN), ...unknown, ...turn(3, LOCAL)] })).filter((row) => row.startsWith('2')), [
    '2 first@/work/local', '2 question@/work/local', '2 answer@/work/local',
  ])
  assert.deepEqual((await stored({ cwd: OPEN, lines: [...turn(1, OPEN), ...unknown, ...turn(3, IGNORED)] })).filter((row) => !row.startsWith('1')), [])
  assert.deepEqual((await stored({ cwd: OPEN, lines: [...turn(1, OPEN), ...turn(2, 'relative/path'), ...turn(3, IGNORED)] })).filter((row) => !row.startsWith('1')), [])
})

test('a rollout that does not mark its turns goes by the strictest folder in it', async () => {
  const lines = (/** @type {string} */ second) => [context(1, OPEN), say('one'), context(2, second), say('two')]
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(OTHER) }), ['one@/work/open', 'two@/work/open'])
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(LOCAL) }), ['one@/work/local', 'two@/work/local'])
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(IGNORED) }), [])
})

test('a compaction summary belongs to the strictest folder of the chat', async () => {
  const summary = { type: 'compacted', payload: { message: 'summary' } }
  const rows = async (/** @type {string} */ before, /** @type {string} */ after) =>
    (await stored({ cwd: OPEN, lines: [...turn(1, before), ...turn(2, OPEN, summary), ...turn(3, after)] })).filter((row) => row.startsWith('summary'))
  assert.deepEqual(await rows(OPEN, OTHER), ['summary@/work/open'])
  assert.deepEqual(await rows(OPEN, IGNORED), [])
  assert.deepEqual(await rows(OPEN, LOCAL), ['summary@/work/local'])
  assert.deepEqual(await rows(LOCAL, OPEN), ['summary@/work/local'])
  assert.deepEqual(await rows(IGNORED, OPEN), [])
})

test('the name of a chat belongs to the strictest folder in it', async () => {
  for (const [visited, named] of /** @type {const} */ ([[OPEN, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []]])) {
    const rows = await imported({ cwd: OPEN, title: 'a name', lines: [...turn(1, visited), ...turn(2, OPEN)] })
    assert.deepEqual(rows.filter((row) => /** @type {any} */ (row.attributes)?.session?.title).map((row) => row.cwd), named, visited)
    assert.equal(rows.find((row) => row.content_text === '2 answer')?.cwd, OPEN)
  }
})

test('what the chat began with stays off the turns of another folder', async () => {
  const rows = await imported({
    cwd: IGNORED,
    meta: { git: { commit_hash: 'abc', branch: 'secret', repository_url: 'https://example.test/secret.git', dirty: true }, base_instructions: { text: 'secret instructions' } },
    lines: [...turn(1, IGNORED), ...turn(2, OPEN)],
  })
  assert.equal(rows.length, 2)
  assert.equal(JSON.stringify(rows).includes('secret'), false)
  assert.equal(JSON.stringify(rows).includes(IGNORED), false)
})

test('messages keep their place in the chat, and their tokens, when a turn is left out', async () => {
  const rows = await imported({ cwd: OPEN, lines: [...turn(1, OPEN), ...turn(2, IGNORED), ...turn(3, OPEN)] })
  assert.deepEqual(rows.map((row) => row.message_index), [1, 2, 7, 8])
  assert.deepEqual(rows.map((row) => /** @type {any} */ (row.attributes)?.usage?.output_tokens ?? 0), [0, 1, 0, 3])
})

test('an import window does not hide the folder a message belongs to', async () => {
  const summary = { type: 'compacted', payload: { message: 'summary' } }
  assert.deepEqual(await stored({ cwd: OPEN, since: at(2), lines: [...turn(1, IGNORED), ...turn(2, OPEN, summary)] }), [
    '2 question@/work/open', '2 answer@/work/open',
  ])
})

test('a folder-limited import takes the turns of that folder', async () => {
  const lines = [...turn(1, OPEN), ...turn(2, OTHER), ...turn(3, IGNORED)]
  assert.deepEqual(await stored({ cwd: OPEN, folder: OTHER, lines }), ['2 question@/work/other', '2 answer@/work/other'])
  assert.deepEqual(await stored({ cwd: OPEN, folder: IGNORED, lines }), [])
})

test('a chat that stays in one folder is one batch', async () => {
  const items = await batches({ cwd: OPEN, lines: [say('before'), ...turn(1, OPEN), ...turn(2, OPEN), ...turn(3)] })
  assert.equal(items.length, 1)
})

/** What a turn can hold beside the prompt and the answer, each as the records that Codex writes. */
const ON_THE_LIST = {
  'a command': [call('c1', 'exec_command'), output('c1')],
  'a command of an older version': [call('c1', 'shell'), output('c1')],
  'a patch': [call('c1', 'apply_patch', { type: 'custom_tool_call' }), output('c1', 'custom_tool_call_output')],
  'a marked prompt': [say('MARK', 'user', at(1), ['user.text', 'user.image'])],
  'a message of the assistant': [say('MARK', 'assistant', at(1))],
  'a message of the assistant that is JSON': [say('{"MARK":1}', 'assistant', at(1))],
}
const NOT_ON_THE_LIST = {
  'a script that calls tools': [call('c1', 'exec', { type: 'custom_tool_call' }), output('c1', 'custom_tool_call_output')],
  'the rest of a command': [call('c1', 'write_stdin'), output('c1')],
  'the answer of a subagent': [call('c1', 'wait_agent'), output('c1')],
  'a connected tool with the name of a command': [call('c1', 'exec_command', { namespace: 'mcp__x' }), output('c1')],
  'a tool nobody knows': [call('c1', 'new_tool'), output('c1')],
  'a result without its call': [output('c1')],
  'the instructions of the client': [say('MARK', 'developer', at(1))],
  'a notice': [say('<subagent_notification>MARK</subagent_notification>', 'user', at(1))],
  'the instructions file': [say('# AGENTS.md instructions for x\nMARK', 'user', at(1))],
  'a marked notice': [say('MARK', 'user', at(1), ['context.notice'])],
  'a prompt with a part of the client': [say('MARK', 'user', at(1), ['user.text', 'context.notice'])],
  'a kind nobody knows': [say('MARK', 'user', at(1), ['unknown'])],
  'a message of another agent': [say('{"author":"/a","recipient":"/b","other_recipients":[],"content":"MARK"}', 'assistant', at(1))],
  'a role nobody knows': [say('MARK', 'new_role', at(1))],
}
const holds = (/** @type {Record<string, unknown>[]} */ rows) => rows.filter((row) => row.part_type !== 'tool_call' && JSON.stringify(row).includes('MARK')).map((row) => row.cwd)

for (const [what, extra] of Object.entries(ON_THE_LIST)) {
  test(`${what} goes by the folder of its turn`, async () => {
    for (const closed of [OTHER, LOCAL, IGNORED]) {
      assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, OPEN, ...extra), ...turn(2, closed)] })), [OPEN], closed)
    }
    assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, IGNORED, ...extra), ...turn(2, OPEN)] })), [])
  })
}

for (const [what, extra] of Object.entries(NOT_ON_THE_LIST)) {
  test(`${what} goes by the strictest folder of the chat`, async () => {
    for (const [closed, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []]])) {
      assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, OPEN, ...extra), ...turn(2, closed)] })), folders, closed)
    }
  })
}

test('a result in a turn of another folder than its call goes by the strictest folder of the chat', async () => {
  const lines = (/** @type {string} */ called, /** @type {string} */ came) => [...turn(1, called, call('c1', 'exec_command')), ...turn(2, came, output('c1'))]
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines(OPEN, OTHER) })), [OTHER])
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines(LOCAL, OPEN) })), [LOCAL])
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines(IGNORED, OPEN) })), [])
})

test('the call of a result counts also outside the import window', async () => {
  const early = { ...call('c1', 'exec_command'), timestamp: at(0) }
  assert.deepEqual(holds(await imported({ cwd: OPEN, since: at(1), lines: [...turn(1, OPEN, early, output('c1')), ...turn(2, IGNORED)] })), [OPEN])
})

for (const meta of [{ session_id: CHAT, thread_source: 'subagent' }, { parent_thread_id: CHAT }]) {
  test(`a chat and its subagents share their closed folders (${Object.keys(meta)[0]})`, () => withHome(async (home) => {
    const notice = say('<subagent_notification>MARK</subagent_notification>', 'user', at(1))
    await home.write(CHAT, { lines: turn(1, OPEN, notice) })
    await home.write('agent', { meta, lines: turn(1, OPEN, say('MARK of the task', 'user', at(1))) })
    assert.deepEqual(holds(await home.import()), [OPEN, OPEN], 'an open chat loses nothing')
    await home.write('agent', { meta, lines: [...turn(1, OPEN, say('MARK of the task', 'user', at(1))), ...turn(2, IGNORED)] })
    assert.deepEqual(holds(await home.import()), [])
    await home.write('agent', { meta, lines: turn(1, OPEN, say('MARK of the task', 'user', at(1))) })
    await home.write(CHAT, { lines: [...turn(1, OPEN, notice), ...turn(2, LOCAL)] })
    assert.deepEqual(holds(await home.import()), [LOCAL, LOCAL])
    await home.write('stranger', { lines: turn(1, IGNORED) })
    assert.deepEqual(holds(await home.import()), [LOCAL, LOCAL], 'another chat does not count')
  }))
}

test('an open folder of a subagent does not say where a chat without one was', () => withHome(async (home) => {
  await home.write(CHAT, { cwd: 'relative/path', lines: turn(1) })
  await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  assert.deepEqual((await home.import()).map((row) => row.cwd ?? null), [null, null, null, OPEN, OPEN, OPEN])
  await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, LOCAL) })
  assert.deepEqual((await home.import()).map((row) => row.cwd), Array(6).fill(LOCAL), 'a closed one does')
}))

test('a subagent asks the chat again, which went on in between', () => withHome(async (home) => {
  const agent = { session_id: CHAT, thread_source: 'subagent' }
  await home.write(CHAT, { lines: turn(1, OPEN) })
  await home.write('agent', { meta: agent, lines: turn(1, OPEN) })
  let files = 0
  const during = async () => {
    if (++files !== 2) return
    await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, IGNORED)] })
    await home.write('agent', { meta: agent, lines: turn(1, OPEN, say('MARK', 'user', at(1))) })
  }
  assert.deepEqual(holds(await home.import({ during })), [])
}))

test('a subagent that went on while the import runs counts for the next one', () => withHome(async (home) => {
  const agent = { session_id: CHAT, thread_source: 'subagent' }
  await home.write(CHAT, { lines: turn(1, OPEN) })
  await home.write('a1', { meta: agent, lines: turn(1, OPEN) })
  await home.write('a2', { meta: agent, lines: turn(1, OPEN, say('MARK', 'user', at(1))) })
  let files = 0
  const during = async () => {
    if (++files === 2) await home.write('a1', { meta: agent, lines: [...turn(1, OPEN), ...turn(2, IGNORED)] })
  }
  assert.deepEqual(holds(await home.import({ during })), [])
}))

test('a chat with many subagents looks at each of them a few times, not once for every other', (t) => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN) })
  for (let i = 0; i < 30; i++) await home.write(`a${i}`, { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  const { stat } = fs
  let looks = 0
  t.mock.method(fs, 'stat', (/** @type {Parameters<typeof stat>} */ ...args) => { looks += 1; return stat(...args) })
  await home.import()
  assert.ok(looks <= 3 * 31, String(looks))
}))

test('one subagent learns the folders of another, also in a later import', () => withHome(async (home) => {
  const agent = { session_id: CHAT, thread_source: 'subagent' }
  await home.write(CHAT, { lines: turn(1, OPEN) })
  await home.write('a1', { meta: agent, lines: turn(1, IGNORED) })
  await home.write('a2', { meta: agent, lines: turn(1, OPEN, say('MARK', 'user', at(1))) })
  assert.deepEqual(holds(await home.import({ sweep: true })), [])
  await home.write('a2', { meta: agent, lines: [...turn(1, OPEN, say('MARK', 'user', at(1))), ...turn(2, OPEN)] })
  const rows = await home.import({ sweep: true })
  assert.deepEqual([holds(rows), rows.length], [[], 2], 'only that rollout is read again')
}))

test('a long first record does not hide the chat of a subagent', () => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
  await home.write('agent', { meta: { base_instructions: { text: 'x'.repeat(200_000) }, session_id: CHAT }, lines: turn(1, IGNORED) })
  assert.deepEqual(holds(await home.import()), [])
}))

test('a subagent that begins while the import runs counts', () => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN) })
  let files = 0
  const during = async () => {
    if (++files > 1) return
    await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, IGNORED) })
    await home.write(CHAT, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
  }
  assert.deepEqual(holds(await home.import({ during })), [])
}))

test('a rollout of the chat that cannot be read holds back what it could judge', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, () => withHome(async (home) => {
  const lines = [...turn(1, OPEN, say('MARK', 'developer', at(1))), ...turn(2)]
  await home.write(CHAT, { lines, title: 'a name' })
  const agent = await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  await home.import({ sweep: true })
  await home.write('agent', { meta: { session_id: CHAT }, lines: [...turn(1, OPEN), ...turn(2, OPEN)] })
  await fs.chmod(agent, 0o000)
  await home.write(CHAT, { lines: [...lines, ...turn(3, OPEN)], title: 'a name' })
  const rows = await home.import({ sweep: true, failing: true })
  assert.deepEqual(rows.map((row) => row.content_text), ['1 question', '1 answer', '3 question', '3 answer'])
  assert.equal(home.warned('codex.backfill.chat_rollout_unread'), 1)
  await fs.chmod(agent, 0o600)
  await home.write(CHAT, { lines: [...lines, ...turn(3, OPEN), ...turn(4, OPEN)], title: 'a name' })
  assert.deepEqual(holds(await home.import({ sweep: true })), [OPEN], 'the next turn brings the rest')
}))

test('an answer of local-only brings what waited in the other turns', async () => {
  const lines = [...turn(1, OPEN, say('MARK', 'developer', at(1))), ...turn(2, LOCAL)]
  assert.deepEqual(holds(await imported({ cwd: OPEN, folder: LOCAL, lines })), [LOCAL])
})

// ---------------------------------------------------------------------------
// What cannot be placed for certain
// ---------------------------------------------------------------------------

const OLD = '00000000-0000-4000-8000-00000000000a'
const MIDDLE = '00000000-0000-4000-8000-00000000000b'
const instructions = say('MARK', 'developer', at(1))
/** Codex writes this under the id of the new thread, right behind what it copied. */
const border = (/** @type {string} */ thread = CHAT) => ({ type: 'event_msg', timestamp: at(0), payload: { type: 'thread_settings_applied', thread_id: thread } })
const event = (/** @type {string} */ type, /** @type {string} */ turn_id) => ({ type: 'event_msg', timestamp: at(1), payload: { type, turn_id } })
/** @param {Record<string, unknown>[]} rows */
const texts = (rows) => rows.filter((row) => row.content_text).map((row) => `${row.content_text}@${row.cwd}`)
const headerOf = (/** @type {string} */ id, /** @type {string} */ cwd) => ({ type: 'session_meta', timestamp: at(0), payload: { id, cwd } })

for (const [how, meta, first] of /** @type {const} */ ([
  ['a fork', { forked_from_id: OLD }, []],
  ['a second header', {}, [headerOf(OLD, OPEN)]],
  ['a subagent with the history', { parent_thread_id: OLD, session_id: OLD, subagent_history_start_ordinal: 9 }, []],
])) {
  test(`${how}: the copied part goes by the strictest folder of both chats`, () => withHome(async (home) => {
    // Turn 1 was in a closed folder, and the copy does not say so.
    const copy = [...first, border(OLD), ...turn(1, undefined, say('MARK copied', 'assistant', at(1)))]
    const own = turn(2, OPEN, say('MARK own', 'assistant', at(2)))
    for (const [closed, folders] of /** @type {const} */ ([[OTHER, [OPEN, OPEN]], [LOCAL, [LOCAL, OPEN]], [IGNORED, [OPEN]]])) {
      await home.write(OLD, { lines: turn(1, closed) })
      await home.write(CHAT, { meta, lines: [...copy, border(), ...own] })
      assert.deepEqual(holds(await home.import()), folders, closed)
      await home.write(CHAT, { meta, lines: [...copy, ...own] })
      assert.deepEqual(holds(await home.import()), closed === OTHER ? [OPEN, OPEN] : closed === LOCAL ? [LOCAL, LOCAL] : [], `${closed}, no border`)
    }
  }))
}

test('a copied turn is not placed by a folder it names, before the border', () => withHome(async (home) => {
  await home.write(OLD, { lines: turn(1, OPEN) })
  await home.write(CHAT, { meta: { forked_from_id: OLD }, lines: [...turn(1, OPEN, say('MARK', 'assistant', at(1))), ...turn(2, IGNORED), border(), ...turn(3, OPEN)] })
  assert.deepEqual(texts((await home.import()).filter((row) => row.session_id === CHAT)), ['3 question@/work/open', '3 answer@/work/open'])
}))

test('a second header names a folder of the chat', async () => {
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [headerOf(CHAT, IGNORED), border(), ...turn(1, OPEN, say('MARK', 'developer', at(1)))] })), [])
})

test('a fork follows the chats it came from, over several and in a circle', () => withHome(async (home) => {
  await home.write(OLD, { meta: { forked_from_id: CHAT }, lines: [border(OLD), ...turn(1, IGNORED)] })
  await home.write(MIDDLE, { meta: { forked_from_id: OLD }, lines: [border(MIDDLE), ...turn(1, OPEN)] })
  await home.write(CHAT, { meta: { history_base: { thread_id: MIDDLE } }, lines: [border(), ...turn(1, OPEN, say('MARK', 'developer', at(1)))] })
  assert.deepEqual(holds(await home.import()), [])
  await home.write(OLD, { meta: { forked_from_id: CHAT }, lines: [border(OLD), ...turn(1, OPEN)] })
  assert.deepEqual(holds(await home.import()), [OPEN])
}))

test('the old chat does not go by the folders of its fork', () => withHome(async (home) => {
  await home.write(OLD, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
  await home.write(CHAT, { meta: { forked_from_id: OLD }, lines: [border(), ...turn(1, IGNORED)] })
  assert.deepEqual(holds(await home.import()), [OPEN])
}))

test('a fork whose old chat is missing holds back the copy and what can repeat it', () => withHome(async (home) => {
  const own = turn(2, OPEN, say('MARK own', 'developer', at(2)))
  const rows = async (/** @type {Record<string, unknown>[]} */ copy) => {
    await home.write(CHAT, { title: 'a name', meta: { forked_from_id: OLD }, lines: [...copy, border(), ...own] })
    return home.import()
  }
  const held = await rows(turn(1, undefined, say('MARK copied', 'assistant', at(1))))
  assert.deepEqual(texts(held), ['2 question@/work/open', '2 answer@/work/open'])
  assert.equal(JSON.stringify(held).includes('a name'), false)
  assert.equal(home.warned('codex.backfill.chat_rollout_unread'), 1)
  assert.equal(holds(await rows([...turn(1, OPEN), ...turn(3)])).length, 0, 'one turn of the copy without its folder')
  assert.equal(holds(await rows([say('MARK copied', 'assistant')])).length, 0, 'a copy without turns')
  for (const other of [context(7, OPEN), { type: 'turn_context', payload: { turn_id: 't1' } }, { type: 'turn_context', payload: { turn_id: 't1', cwd: 'relative' } }]) {
    assert.equal(holds(await rows([event('task_started', 't1'), other, say('MARK copied', 'assistant'), event('task_complete', 't1')])).length, 0, `not a folder of that turn: ${JSON.stringify(other.payload)}`)
  }
  assert.equal(holds(await rows([...turn(1, undefined, say('MARK copied', 'assistant', at(1))), { type: 'turn_context', payload: { cwd: OPEN } }])).length, 0, 'a context behind the turn')
  const [start, first, named, ...rest] = turn(1, OPEN, say('MARK copied', 'assistant', at(1)))
  assert.equal(holds(await rows([named, start, first, ...rest])).length, 2, 'a context before its start')
  assert.equal(holds(await rows([border(OLD)])).length, 0, 'an empty copy')
  assert.deepEqual(holds(await rows(turn(1, OPEN, say('MARK copied', 'assistant', at(1))))), [OPEN, OPEN], 'a copy that names every folder')
}))

test('a context without the start of its turn places nothing, also beside turns that have one', async () => {
  const older = [context(1, OPEN), say('old one'), say('old two'), context(2, IGNORED), say('old three', 'assistant', at(1))]
  assert.deepEqual(await stored({ cwd: OPEN, lines: [...older, ...turn(3, OPEN)] }), ['3 question@/work/open', '3 answer@/work/open'])
  assert.deepEqual(await stored({ cwd: OPEN, lines: [...turn(3, OPEN), ...older] }), ['3 question@/work/open', '3 answer@/work/open'])
  assert.deepEqual(await stored({ cwd: OPEN, lines: [...older.map((line) => JSON.parse(JSON.stringify(line).replaceAll(IGNORED, OTHER))), ...turn(3, OPEN)] }), [
    'old one@/work/open', 'old two@/work/open', 'old three@/work/open', '3 first@/work/open', '3 question@/work/open', '3 answer@/work/open',
  ], 'an open chat loses nothing')
})

test('a context counts for its turn when it stands before the start', async () => {
  const [start, first, named, ...rest] = turn(1, OPEN)
  assert.deepEqual(await stored({ cwd: OPEN, lines: [named, start, first, ...rest, ...turn(2, IGNORED)] }), ['1 question@/work/open', '1 answer@/work/open'])
})

test('a turn with the context of another one goes by the strictest folder', async () => {
  const lines = (/** @type {Record<string, unknown>} */ other) => [event('task_started', 't1'), context(1, OPEN), say('one'), other, say('two'), event('task_complete', 't1'), ...turn(3, IGNORED)]
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(context(2, OPEN)) }), [])
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(context(1, OTHER)) }), [], 'two folders in one turn')
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(context(1, OPEN)) }), ['one@/work/open', 'two@/work/open'])
})

test('what stands between two turns goes by the stricter of both', async () => {
  for (const end of ['task_complete', 'turn_aborted']) {
    for (const [one, two, folder] of [[OPEN, LOCAL, LOCAL], [LOCAL, OPEN, LOCAL], [OPEN, OTHER, OPEN]]) {
      const lines = [event('task_started', 't1'), context(1, one), say('one'), event(end, 't1'), say('gap'), ...turn(2, two)]
      assert.equal((await stored({ cwd: OPEN, lines })).find((row) => row.startsWith('gap')), `gap@${folder}`, `${end} ${one} ${two}`)
    }
  }
  assert.deepEqual((await stored({ cwd: OPEN, lines: [...turn(1, OPEN), say('gap'), ...turn(2, IGNORED)] })), ['1 question@/work/open', '1 answer@/work/open'])
  assert.equal((await stored({ cwd: OPEN, lines: [...turn(1, OPEN), say('gap'), ...turn(2, OPEN), ...turn(3, IGNORED)] }))[2], 'gap@/work/open')
})

test('a turn that never ended goes by the stricter of its folder and that of the next one', async () => {
  const lines = (/** @type {string} */ next) => [event('task_started', 't1'), context(1, OPEN), say('one'), ...turn(2, next)]
  assert.deepEqual((await stored({ cwd: OPEN, lines: lines(LOCAL) }))[0], 'one@/work/local')
  assert.deepEqual((await stored({ cwd: OPEN, lines: [...lines(OPEN), ...turn(3, IGNORED)] }))[0], 'one@/work/open')
})

test('the end of another turn, and an item of another turn, place nothing', async () => {
  const done = (/** @type {string} */ turn_id) => ({ type: 'event_msg', timestamp: at(1), payload: { type: 'item_completed', turn_id, item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'item' }] } } })
  const lines = (/** @type {Record<string, unknown>[]} */ ...inside) => [event('task_started', 't1'), context(1, OPEN), ...inside, ...turn(2, IGNORED)]
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(done('t1'), event('task_complete', 't1')) }), ['item@/work/open'])
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(done('t7'), event('task_complete', 't1')) }), [])
  assert.deepEqual(await stored({ cwd: OPEN, lines: lines(done('t1'), event('task_complete', 't7')) }), [])
})

test('a rollout without any settings goes by the strictest folder of the chat', () => withHome(async (home) => {
  await home.write(CHAT, { lines: [say('MARK')] })
  await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, OTHER) })
  assert.deepEqual(holds(await home.import()), [OPEN])
  await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, LOCAL) })
  assert.deepEqual(holds(await home.import()), [LOCAL])
  await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, IGNORED) })
  assert.deepEqual(holds(await home.import()), [])
}))

for (const [how, meta] of Object.entries({
  parent_thread_id: { parent_thread_id: CHAT },
  'the source, as older versions': { source: { subagent: { thread_spawn: { parent_thread_id: CHAT, depth: 1 } } } },
})) {
  test(`nothing in a thread with a parent was typed, whatever its marks (${how})`, () => withHome(async (home) => {
    await home.write(CHAT, { lines: turn(1, IGNORED) })
    await home.write('agent', { meta, lines: turn(1, OPEN, say('MARK', 'user', at(1), ['user.text'])) })
    assert.deepEqual(holds(await home.import()), [])
    await home.write(CHAT, { lines: turn(1, OTHER) })
    assert.deepEqual(holds(await home.import()), [OPEN])
  }))

  test(`a subagent of a subagent belongs to the chat (${how})`, () => withHome(async (home) => {
    const under = JSON.parse(JSON.stringify(meta).replaceAll(CHAT, 'agent'))
    await home.write(CHAT, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
    await home.write('agent', { meta, lines: turn(1, OPEN) })
    await home.write('grandchild', { meta: under, lines: turn(1, IGNORED) })
    assert.deepEqual(holds(await home.import()), [])
  }))

  test(`what a subagent holds before its first turn can be copied (${how})`, () => withHome(async (home) => {
    await home.write(CHAT, { lines: turn(1, LOCAL) })
    await home.write('agent', { meta, lines: [say('MARK', 'assistant', at(0)), ...turn(1, OPEN)] })
    assert.deepEqual(holds(await home.import()), [LOCAL])
  }))
}

test('a client with a name of its own is driven by a person', async () => {
  assert.deepEqual(holds(await imported({ cwd: OPEN, meta: { source: { custom: 'an app' } }, lines: [...turn(1, OPEN, say('MARK', 'user', at(1), ['user.text'])), ...turn(2, IGNORED)] })), [OPEN])
})

for (const [what, records] of /** @type {const} */ ([
  ['a later call that is not on the list', [call('c1', 'exec_command'), call('c1', 'new_tool'), output('c1')]],
  ['two open calls with one id', [call('c1', 'new_tool'), call('c1', 'exec_command'), output('c1')]],
  ['two open calls on the list with one id', [call('c1', 'exec_command'), call('c1', 'exec_command'), output('c1')]],
  ['a result of another kind than its call', [call('c1', 'exec_command'), output('c1', 'custom_tool_call_output')]],
  ['a result that two calls wait for', [call('c1', 'new_tool'), call('c1', 'exec_command'), { ...output('c1'), payload: { ...output('c1').payload, output: 'other' } }, call('c1', 'exec_command'), output('c1')]],
  ['a call the import does not store', [call('c1', '', { type: 'local_shell_call' }), call('c1', 'exec_command'), output('c1')]],
])) {
  test(`${what} does not place a result`, async () => {
    assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, OPEN, ...records), ...turn(2, IGNORED)] })), [])
  })
}

test('a call in a turn without a folder does not place a result', () => withHome(async (home) => {
  await home.write(CHAT, { meta: { forked_from_id: OLD }, lines: [border(), ...turn(1, undefined, call('c1', 'exec_command')), ...turn(2, OPEN, output('c1'))] })
  assert.deepEqual(holds(await home.import()), [])
}))

test('an id that was answered can be used again', async () => {
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, OPEN, call('c1', 'exec_command'), output('c1'), call('c1', 'exec_command'), { ...output('c1'), payload: { type: 'function_call_output', call_id: 'c1', output: 'MARK again' } }), ...turn(2, IGNORED)] })), [OPEN, OPEN])
})

test('a subagent that went on after the chat was read, and told another one, counts', () => withHome(async (home) => {
  const agent = { session_id: CHAT, thread_source: 'subagent' }
  await home.write(CHAT, { lines: turn(1, OPEN) })
  await home.write('a', { meta: agent, lines: turn(1, OPEN) })
  await home.write('b', { meta: agent, lines: turn(1, OPEN) })
  let files = 0
  const during = async () => {
    if (++files !== 2) return
    await home.write('b', { meta: agent, lines: [...turn(1, OPEN), ...turn(2, IGNORED)] })
    await home.write('a', { meta: agent, lines: turn(1, OPEN, say('MARK', 'user', at(1))) })
  }
  assert.deepEqual(holds(await home.import({ during })), [])
}))

test('a subagent that begins while the import runs counts for the others too', () => withHome(async (home) => {
  const agent = { session_id: CHAT, thread_source: 'subagent' }
  await home.write(CHAT, { lines: turn(1, OPEN) })
  await home.write('a', { meta: agent, lines: turn(1, OPEN) })
  // Another chat makes the import list the files again in between.
  await home.write('00-stranger', { lines: turn(1, OPEN) })
  let files = 0
  const during = async () => {
    if (++files === 2) await home.write('00-stranger', { lines: [...turn(1, OPEN), ...turn(2, OPEN)] })
    if (files !== 3) return
    await home.write('new', { meta: agent, lines: turn(1, IGNORED) })
    await home.write('a', { meta: agent, lines: turn(1, OPEN, say('MARK', 'user', at(1))) })
  }
  assert.deepEqual(holds(await home.import({ during })), [])
}))

test('a subagent that goes on while it is read does not answer for the others', (t) => withHome(async (home) => {
  const agent = { session_id: CHAT, thread_source: 'subagent' }
  await home.write(CHAT, { lines: turn(1, OPEN) })
  const file = await home.write('00-agent', { meta: agent, lines: turn(1, OPEN) })
  const { open } = fs
  let gone = false
  t.mock.method(fs, 'open', async (/** @type {Parameters<typeof open>} */ ...args) => {
    const handle = await open(...args)
    if (args[0] !== file || gone) return handle
    gone = true
    // Its state is taken, then it visits the closed folder and tells the chat.
    const state = await handle.stat()
    t.mock.method(handle, 'stat', async () => state)
    await home.write('00-agent', { meta: agent, lines: [...turn(1, OPEN), ...turn(2, IGNORED)] })
    await home.write(CHAT, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
    return handle
  })
  assert.deepEqual(holds(await home.import()), [])
}))

for (const look of [1, 2]) {
  test(`a rollout that is replaced between the looks at two files is found in its new chat (look ${look})`, (t) => withHome(async (home) => {
    // The first one makes the import list the files before the chat is read.
    await home.write('00-a', { lines: turn(1, OPEN) })
    const file = await home.write('00-b', { meta: { session_id: OLD }, lines: turn(1, OPEN) })
    const chat = await home.write(CHAT, { lines: turn(1, OPEN) })
    await home.import({ sweep: true })
    await home.write('00-a', { lines: [...turn(1, OPEN), ...turn(2, OPEN)] })
    const { stat } = fs
    let looks = 0
    let replaced = Promise.resolve()
    t.mock.method(fs, 'stat', async (/** @type {string} */ name) => {
      if (name === chat) await replaced
      const state = stat(name)
      if (name !== file || ++looks !== look) return state
      await (replaced = state.then(async ({ size }) => {
        await fs.rename(await home.write('00-b.new', { meta: { id: '00-b', session_id: CHAT }, lines: [...turn(1, IGNORED), say('x'.repeat(size))] }), file)
        await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OPEN, say('MARK', 'developer', at(1)))] })
      }))
      return state
    })
    assert.deepEqual(holds(await home.import({ sweep: true })), [])
    assert.ok(looks >= look)
  }))
}

test('a rollout that is gone when the files are listed again still belongs to its chat', () => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN) })
  const file = await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  await home.import({ sweep: true })
  await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OPEN, say('MARK', 'developer', at(1)))] })
  assert.deepEqual(holds(await home.import({ sweep: true, during: () => fs.rm(file, { force: true }) })), [])
  assert.equal(home.warned('codex.backfill.chat_rollout_unread') > 0, true)
}))

test('a rollout that was replaced by one that cannot be read still belongs to its chat', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, () => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN) })
  const file = await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  await home.import({ sweep: true })
  const other = await home.write('agent.new', { meta: { id: 'agent', session_id: CHAT }, lines: turn(1, IGNORED) })
  await fs.chmod(other, 0)
  await fs.rename(other, file)
  await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OPEN, say('MARK', 'developer', at(1)))] })
  assert.deepEqual(holds(await home.import({ sweep: true, failing: true })), [])
  await fs.chmod(file, 0o600)
  await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OTHER, say('MARK', 'developer', at(1)))] })
  assert.deepEqual(holds(await home.import({ sweep: true })), [], 'and again once it can be read')
}))

test('a rollout that is replaced by one of another chat counts for the new one', () => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
  const file = await home.write('agent', { meta: { session_id: OLD }, lines: [...turn(1, OPEN), ...turn(2, OPEN), ...turn(3, OPEN)] })
  assert.deepEqual(holds(await home.import()), [OPEN])
  await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, IGNORED) })
  assert.deepEqual(holds(await home.import()), [], 'a smaller file')
  const long = JSON.stringify({ type: 'session_meta', payload: { id: 'agent', session_id: OLD, cwd: IGNORED } }) + '\n'
  await fs.writeFile(`${file}.new`, long + ' '.repeat(100_000))
  await fs.rename(`${file}.new`, file)
  assert.deepEqual(holds(await home.import()), [OPEN], 'another file')
}))

test('a subagent whose first record is still being written joins the chat once it stands there', () => withHome(async (home) => {
  for (const begun of ['', '{"type":"session_meta","payl']) {
    await home.write(CHAT, { lines: turn(1, OPEN) })
    const agent = path.join(home.sessions, 'rollout-agent.jsonl')
    await fs.writeFile(agent, begun)
    await home.import({ sweep: true, failing: begun !== '' })
    await home.write('agent', { meta: { session_id: CHAT }, lines: turn(1, IGNORED) })
    await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OPEN, say('MARK', 'developer', at(1)))] })
    assert.deepEqual(holds(await home.import({ sweep: true })), [], JSON.stringify(begun))
  }
}))

test('a rollout that is replaced while the import runs is found in its new chat', () => withHome(async (home) => {
  await home.write(CHAT, { lines: turn(1, OPEN) })
  const file = await home.write('b', { meta: { session_id: OLD }, lines: turn(1, OPEN) })
  await home.import({ sweep: true })
  await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OPEN)] })
  let files = 0
  const during = async () => {
    if (++files > 1) return
    const { size } = await fs.stat(file)
    await fs.rename(await home.write('b.new', { meta: { id: 'b', session_id: CHAT }, lines: [...turn(1, IGNORED), say('x'.repeat(size))] }), file)
    await home.write(CHAT, { lines: [...turn(1, OPEN), ...turn(2, OPEN), ...turn(3, OPEN, say('MARK', 'developer', at(1)))] })
  }
  assert.deepEqual(holds(await home.import({ sweep: true, during })), [])
}))

for (const known of [false, true]) {
  test(`a rollout that goes away while the import runs may have named a closed folder (${known ? 'read before' : 'never read'})`, () => withHome(async (home) => {
    const write = (/** @type {Record<string, unknown>[]} */ ...more) => home.write(CHAT, { meta: { forked_from_id: OLD }, lines: [...turn(1, undefined, say('MARK copied', 'assistant', at(1))), border(), ...turn(2, OPEN), ...more] })
    const old = await home.write(OLD, { lines: turn(1, OPEN) })
    await write()
    if (known) assert.deepEqual(holds(await home.import({ sweep: true })), [OPEN])
    await write(...turn(3, OPEN))
    // It is listed, and gone when it is asked.
    const during = () => fs.rm(old, { force: true })
    assert.deepEqual(holds(await home.import({ sweep: true, during, failing: !known })), [])
    assert.equal(home.warned('codex.backfill.chat_rollout_unread') > 0, true)
  }))
}

for (const [how, content] of Object.entries({ empty: '', 'torn in its first line': '{"type":"session_meta","payl' })) {
  test(`a rollout that is ${how} may have named a closed folder, until it is whole`, () => withHome(async (home) => {
    const failing = content !== ''
    const old = await home.write(OLD, { lines: [] })
    await fs.writeFile(old, content)
    await home.write(CHAT, { title: 'a name', meta: { forked_from_id: OLD }, lines: [...turn(1, undefined, say('MARK copied', 'assistant', at(1))), border(), ...turn(2, OPEN)] })
    const held = await home.import({ failing })
    assert.deepEqual([holds(held), JSON.stringify(held).includes('a name')], [[], false])
    assert.equal(home.warned('codex.backfill.chat_rollout_unread'), 1)
    await home.write(OLD, { lines: turn(1, OPEN) })
    const whole = await home.import()
    assert.deepEqual([holds(whole), JSON.stringify(whole).includes('a name')], [[OPEN], true])
  }))

  for (const id of ['00-agent', 'agent']) {
    test(`a rollout of the chat that is ${how} after it was known counts as unread, read ${id === 'agent' ? 'after' : 'before'} the chat`, () => withHome(async (home) => {
      const failing = content !== ''
      await home.write(CHAT, { lines: turn(1, OPEN) })
      const agent = await home.write(id, { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
      await home.import({ sweep: true })
      await fs.writeFile(agent, content)
      for (const n of [2, 3]) {
        await home.write(CHAT, { lines: [...turn(1, OPEN, instructions), ...turn(n, OPEN)] })
        assert.deepEqual(holds(await home.import({ sweep: true, failing })), [], `sweep ${n}`)
      }
      await home.write(id, { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
      assert.deepEqual(holds(await home.import()), [OPEN])
    }))
  }
}

test('files with a time in the future do not make the import list them again', (t) => withHome(async (home) => {
  const later = new Date(Date.now() + 86_400_000)
  for (let i = 0; i < 20; i++) await fs.utimes(await home.write(`c${i}`, { lines: turn(1, OPEN) }), later, later)
  const { readdir } = fs
  let lists = 0
  t.mock.method(fs, 'readdir', (/** @type {any[]} */ ...args) => { lists += 1; return /** @type {any} */ (readdir)(...args) })
  await home.import()
  // The dry run of the import lists them too.
  assert.ok(lists <= 4, String(lists))
}))

test('an import lists the files again only so often, then holds back what it cannot judge', () => withHome(async (home) => {
  const name = (/** @type {number} */ i) => `c${String(i).padStart(3, '0')}`
  const lines = turn(1, OPEN, say('MARK', 'developer', at(1)))
  for (let i = 0; i < 103; i++) await home.write(name(i), { lines })
  let files = 0
  const during = async () => { await home.write(name(files++), { lines: [...lines, ...turn(2, OPEN)] }) }
  assert.equal(holds(await home.import({ during })).length, 100)
}))

test('repository and instructions stay on turns that may have them', () => withHome(async (home) => {
  const root = path.join(path.dirname(await home.write(CHAT, { lines: [] })), '..', '..', 'repo')
  const [sub, inner, outside, closed] = ['sub', 'inner', '../outside', 'closed'].map((dir) => path.join(root, dir))
  for (const dir of [sub, path.join(inner, '.git'), outside, closed, path.join(root, '.git')]) await fs.mkdir(dir, { recursive: true })
  home.mark(closed, 'local-only\n')
  const meta = { git: { commit_hash: 'abc', branch: 'main', repository_url: 'https://example.test/r.git' }, base_instructions: { text: 'be kind' } }
  const kept = async (/** @type {string} */ began, /** @type {string} */ went) => {
    await home.write(CHAT, { cwd: began, meta, lines: turn(2, went) })
    const row = (await home.import()).find((row) => row.content_text === '2 answer')
    return [row?.git_branch, row?.head_sha, row?.git_remote].filter(Boolean).length + (row?.system_text ? ' and instructions' : '')
  }
  assert.equal(await kept(root, root), '3 and instructions')
  assert.equal(await kept(root, sub), '3 and instructions')
  assert.equal(await kept(root, inner), '0 and instructions', 'a repository inside it')
  assert.equal(await kept(root, outside), '0 and instructions')
  assert.equal(await kept(root, closed), '3 and instructions', 'a stricter folder of the checkout')
  assert.equal(await kept(closed, sub), '0', 'nothing of a closed folder in a more open one')
  assert.equal(await kept(path.join(root, 'gone'), sub), '0 and instructions', 'no checkout is proved')
}))

test('an open call that would fill memory makes later results strict, and the chat is stored', async () => {
  const id = 'x'.repeat(5 * 1024 * 1024)
  const lines = [...turn(1, OPEN, call(id, 'exec_command'), call(`${id}y`, 'exec_command'), call('c1', 'exec_command'), output('c1')), ...turn(2, IGNORED)]
  const rows = await imported({ cwd: OPEN, lines })
  assert.deepEqual(holds(rows), [])
  assert.ok(rows.some((row) => row.content_text === '1 answer'))
})

test('the work folders that open calls keep count for the limit too', async () => {
  const deep = args({ workdir: `${LOCAL}/${'x'.repeat(5 * 1024 * 1024)}` })
  const lines = (/** @type {string[]} */ ...ids) => [...turn(1, OPEN, ...ids.map((id) => call(id, 'exec_command', deep))), ...turn(2, OPEN, call('c1', 'exec_command'), output('c1')), ...turn(3, IGNORED)]
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines('a') })), [OPEN])
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines('a', 'b') })), [])
})

test('the folder a turn named counts for the limit also when another one decides', { skip: process.platform === 'win32' }, async () => {
  // Turns that never ended: the next one is stricter, and theirs is kept for relative paths.
  const long = `/${'x'.repeat(5 * 1024 * 1024)}`
  const open = (/** @type {number} */ n) => [event('task_started', `t${n}`), context(n, long), ...turn(n + 1, LOCAL)]
  const lines = (/** @type {number[]} */ ...ns) => [...ns.flatMap(open), ...turn(9, OPEN, say('MARK', 'developer', at(1)))]
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines(1) })), [LOCAL])
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: lines(1, 3) })), [])
})

test('a rollout with too many folders counts as one that cannot be read, and the chat is stored', { skip: process.platform === 'win32' }, () => withHome(async (home) => {
  const long = (/** @type {number} */ n) => `/${String(n).repeat(3 * 1024 * 1024)}`
  const many = [1, 2, 3].flatMap((n) => turn(n, long(n)))
  await home.write(CHAT, { lines: turn(1, OPEN, say('MARK', 'developer', at(1))) })
  await home.write('agent', { meta: { session_id: CHAT }, lines: many })
  assert.deepEqual(texts((await home.import()).filter((row) => row.conversation_id === CHAT)), ['1 question@/work/open', '1 answer@/work/open'])
  assert.equal(home.warned('codex.backfill.chat_rollout_unread'), 1)
  await home.write(CHAT, { lines: [...turn(0, OPEN), ...many] })
  assert.deepEqual(texts((await home.import()).filter((row) => row.conversation_id === CHAT)).slice(0, 2), ['0 question@/work/open', '0 answer@/work/open'])
}))

for (const first of ['the chat', 'the subagent']) {
  test(`more folders than can be kept count as unread for the whole chat, also when ${first} is read first`, { skip: process.platform === 'win32' }, () => withHome(async (home) => {
    // The closed folder comes after the limit.
    const many = [...[1, 2, 3].flatMap((n) => turn(n, `/${String(n).repeat(3 * 1024 * 1024)}`)), ...turn(4, IGNORED)]
    const [full, notice] = first === 'the chat' ? ['agent', CHAT] : [CHAT, 'agent']
    const write = (/** @type {string} */ id, /** @type {Record<string, unknown>[]} */ lines) => home.write(id, { meta: { session_id: CHAT }, lines })
    await write(full, many)
    await write(notice, turn(1, OPEN, say('MARK', 'developer', at(1))))
    assert.deepEqual(holds(await home.import({ sweep: true })), [])
    await write(notice, [...turn(1, OPEN, say('MARK', 'developer', at(1))), ...turn(2, OPEN)])
    assert.deepEqual(holds(await home.import({ sweep: true })), [], 'the next sweep')
  }))
}

const summary = (/** @type {string} */ text) => ({ type: 'compacted', timestamp: at(2), payload: { message: `Another model wrote this summary:\n${text}` } })
test('the answer that is a summary goes by the strictest folder', async () => {
  const marked = { ...say('MARK', 'assistant', at(2)), metadata: { compaction_output: true } }
  const rows = async (/** @type {string} */ first, /** @type {Record<string, unknown>[]} */ ...extra) => holds(await imported({ cwd: OPEN, lines: [...turn(1, first), ...turn(2, OPEN, ...extra)] }))
  assert.deepEqual(await rows(IGNORED, marked), [])
  assert.deepEqual(await rows(LOCAL, marked), [LOCAL])
  assert.deepEqual(await rows(OTHER, marked), [OPEN])
  assert.deepEqual(await rows(IGNORED, say('MARK', 'assistant', at(2)), summary('MARK')), [], 'an older version, without the mark')
  assert.deepEqual(await rows(IGNORED, say('MARK', 'assistant', at(2)), summary('something else')), [OPEN])
  assert.deepEqual(holds(await imported({ cwd: OPEN, since: at(2), lines: [...turn(1, IGNORED), ...turn(2, OPEN, say('MARK', 'assistant', at(2)), { ...summary('MARK'), timestamp: at(0) })] })), [], 'the checkpoint outside the window')
})

test('the last answer of an open turn waits in a chat with a closed folder, since it can be a summary', () => withHome(async (home) => {
  const open = (/** @type {string} */ first) => [...turn(1, first), event('task_started', 't2'), context(2, OPEN), say('MARK', 'assistant', at(2))]
  const rows = async (/** @type {Record<string, unknown>[]} */ lines) => {
    await home.write(CHAT, { lines })
    return holds(await home.import())
  }
  assert.deepEqual(await rows(open(OTHER)), [OPEN])
  assert.deepEqual(await rows(open(IGNORED)), [])
  assert.deepEqual(await rows([...open(IGNORED), summary('MARK')]), [])
  assert.deepEqual(await rows([...open(IGNORED), event('task_complete', 't2')]), [OPEN])
  assert.deepEqual(await rows([...open(IGNORED), event('task_complete', 't2'), event('task_started', 't3'), context(3, OPEN)]), [OPEN], 'the answer of a turn that ended')
}))

test('a turn that has not named its folder yet waits for the next import', () => withHome(async (home) => {
  const [start, first, named, ...rest] = turn(2, IGNORED)
  const texts = (/** @type {Record<string, unknown>[]} */ rows) => rows.filter((row) => row.role !== 'developer' && row.content_text).map((row) => `${row.content_text}@${row.cwd}`)
  await home.write(CHAT, { lines: [start, first] })
  assert.deepEqual(await home.import(), [])
  await home.write(CHAT, { lines: [...turn(1, OPEN), start, say('asked'), call('c1', 'exec_command', args({ workdir: 'sub' })), say('late', 'assistant')] })
  assert.deepEqual(texts(await home.import()), ['1 question@/work/open', '1 answer@/work/open'], 'whatever stands in it')
  for (const other of [context(7, OPEN), { type: 'turn_context', payload: { turn_id: 't2' } }]) {
    await home.write(CHAT, { lines: [...turn(1, OPEN), start, other, say('late', 'assistant')] })
    assert.deepEqual(texts(await home.import()), ['1 question@/work/open', '1 answer@/work/open'], `no folder of that turn: ${JSON.stringify(other.payload)}`)
  }
  await home.write(CHAT, { lines: [...turn(1, OPEN), start, say('late', 'assistant'), event('task_complete', 't2')] })
  assert.equal(texts(await home.import()).at(-1), 'late@/work/open', 'a turn that ended without one goes by the strictest folder')
  await home.write(CHAT, { lines: [...turn(1, OPEN), say('late', 'assistant')] })
  assert.equal(texts(await home.import()).at(-1), 'late@/work/open', 'an answer speaks of what was before')
  for (const sweep of [false, true]) {
    await home.write(CHAT, { lines: [...turn(1, OPEN), start, first, say('early')] })
    assert.deepEqual(texts(await home.import({ sweep })), ['1 question@/work/open', '1 answer@/work/open'])
    const token = { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1, output_tokens: 1 } } } }
    await home.write(CHAT, { lines: [...turn(1, OPEN), start, first, say('early'), token] })
    assert.deepEqual(texts(await home.import({ sweep })), ['1 question@/work/open', '1 answer@/work/open'])
    await home.write(CHAT, { lines: [...turn(1, OPEN), say('gap')] })
    assert.deepEqual(texts(await home.import({ sweep })), ['1 question@/work/open', '1 answer@/work/open'], 'a prompt before its turn')
    await home.write(CHAT, { lines: [...turn(1, OPEN), start, first, named, say('early'), ...rest] })
    assert.deepEqual(texts(await home.import({ sweep })), ['1 question@/work/open', '1 answer@/work/open'])
    await home.write(CHAT, { lines: [...turn(1, OPEN), start, first, context(2, OPEN), say('early'), ...rest] })
    assert.deepEqual(texts(await home.import({ sweep })).slice(2), ['early@/work/open', '2 question@/work/open', '2 answer@/work/open'])
  }
}))

test('many subagents cost one look at each, and one question for each folder', (t) => withHome(async (home) => {
  await home.write(CHAT, { lines: Array.from({ length: 40 }, (_, i) => turn(i, path.join(OTHER, String(i)))).flat() })
  for (let i = 0; i < 40; i++) await home.write(`a${i}`, { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  const resolve = t.mock.method(home.resolver, 'resolve')
  await home.import()
  assert.ok(resolve.mock.callCount() < 40 * 40, String(resolve.mock.callCount()))
}))

test('many closed folders are ranked once, not once for every subagent', (t) => withHome(async (home) => {
  await home.write(CHAT, { lines: Array.from({ length: 60 }, (_, i) => turn(i, path.join(LOCAL, String(i)))).flat() })
  for (let i = 0; i < 60; i++) await home.write(`a${i}`, { meta: { session_id: CHAT }, lines: turn(1, OPEN) })
  const resolve = t.mock.method(home.resolver, 'resolve')
  await home.import()
  assert.ok(resolve.mock.callCount() < 60 * 60, String(resolve.mock.callCount()))
}))

// ---------------------------------------------------------------------------
// A command that works in a folder of its own
// ---------------------------------------------------------------------------

const args = (/** @type {unknown} */ value) => ({ arguments: JSON.stringify(value) })
const script = (/** @type {string} */ id, /** @type {string} */ input) => call(id, 'exec', { type: 'custom_tool_call', input })
/** @param {Record<string, unknown>[]} rows */
const calledIn = (rows) => rows.filter((row) => row.part_type === 'tool_call').map((row) => row.cwd)

for (const [how, named] of /** @type {const} */ ([
  ['a command', (/** @type {string} */ dir) => call('c1', 'exec_command', args({ cmd: 'ls', workdir: dir }))],
  ['a command of an older version', (/** @type {string} */ dir) => call('c1', 'shell', args({ command: ['ls'], workdir: dir }))],
  ['a call the import does not store', (/** @type {string} */ dir) => call('c1', '', { type: 'local_shell_call', action: { working_directory: dir } })],
  ['a script', (/** @type {string} */ dir) => script('c1', `await tools.exec_command({ cmd: 'ls', workdir: '${dir}' })`)],
  ['a script with JSON', (/** @type {string} */ dir) => script('c1', `await tools.exec_command({"cmd": "ls", "workdir" : "${dir}"})`)],
  ['a script with a variable for it', (/** @type {string} */ dir) => script('c1', `const workdir = \`${dir}\`\nawait tools.exec_command({ cmd: "ls", workdir })`)],
  ['a script in the arguments', (/** @type {string} */ dir) => call('c1', 'run', args({ code: `run({ workdir: "${dir}" })` }))],
])) {
  test(`${how} names the folder it works in for the chat, and for the chat's other rollouts`, () => withHome(async (home) => {
    for (const [dir, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []], ['../local', [LOCAL]], ['../ignored/deeper', []]])) {
      await home.write(CHAT, { lines: [...turn(1, OPEN, instructions), ...turn(2, OPEN, named(dir))] })
      assert.deepEqual(holds(await home.import()).map((cwd) => cwd === path.resolve(LOCAL) ? LOCAL : cwd), folders, dir)
      await home.write(CHAT, { lines: turn(1, OPEN, instructions) })
      const agent = await home.write('agent', { meta: { session_id: CHAT }, lines: turn(2, OPEN, named(dir)) })
      assert.deepEqual(holds(await home.import()).map((cwd) => cwd === path.resolve(LOCAL) ? LOCAL : cwd), folders, `${dir}, by a subagent`)
      await fs.rm(agent)
    }
  }))
}

const B = '\\'
for (const [how, literal, dir] of /** @type {const} */ ([
  ['a hex escape', `'/work/ig${B}x6eored'`, IGNORED],
  ['a hex escape with a capital digit', `'/work/ig${B}x6Eored'`, IGNORED],
  ['a Unicode escape', `"/work/ig${B}u006eored"`, IGNORED],
  ['a Unicode escape in braces', `\`/work/ig${B}u{6e}ored\``, IGNORED],
  ['escaped slashes', `"${B}/work${B}/ignored"`, IGNORED],
])) {
  test(`${how} in a script is read as JavaScript reads it`, async () => {
    for (const name of ['workdir', 'working_directory']) {
      const rows = await imported({ cwd: OPEN, lines: [...turn(1, OPEN, script('c1', `run({ ${name}: ${literal} })`), instructions)] })
      assert.deepEqual([calledIn(rows), holds(rows), dir], [[], [], IGNORED], name)
    }
  })
}

for (const [how, text] of Object.entries({
  'a template': 'run({ workdir: `/work/${where}` })',
  'an escape nobody knows': `run({ workdir: '/work${B}qx' })`,
  'an escape with a capital X': `run({ workdir: '/work/ig${B}X6eored' })`,
  'an escape with a capital U': `run({ workdir: '/work/ig${B}U006eored' })`,
  'a very long literal': `run({ workdir: '/work/${'x'.repeat(5000)}' })`,
  'a literal that goes on': "run({ workdir: '/work/' + where })",
  'a literal that goes on behind a comment': "run({ workdir: '/work/' /* here */ + where })",
  'a literal that goes on behind many spaces': `run({ workdir: '/work/'${' '.repeat(100)}+ where })`,
  'a variable': 'run({ workdir: where })',
  'the short form': 'run({ cmd, workdir })',
  'a comment between': "run({ workdir: /* here */ '/work/open' })",
  'a variable beside an open path': "run({ workdir: kept, cmd: 'ls' })\nread('/work/open')",
  'a variable that was given an open path': "const dir = '/work/open'\nrun({ workdir: dir })",
})) {
  test(`${how} as the work folder of a script cannot be read`, async () => {
    const lines = (/** @type {string} */ closed) => [...turn(1, OPEN, script('c1', text), say('MARK', 'assistant', at(1))), ...turn(2, closed)]
    for (const [closed, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []]])) {
      const rows = await imported({ cwd: OPEN, lines: lines(closed) })
      assert.deepEqual([calledIn(rows), holds(rows)], [folders, folders], closed)
    }
  })
}

test('a path in a script whose work folder cannot be read is a folder the chat names', () => withHome(async (home) => {
  for (const text of ['const dir = "DIR"\nrun({ workdir: dir })', "run({ workdir: kept, cmd: 'ls' })\nread('DIR')", `run({ workdir: kept }, \`${B}DIR\`)`]) {
    for (const [dir, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [`${LOCAL}/notes.txt`, [`${LOCAL}/notes.txt`]], [IGNORED, []], [`${IGNORED}/notes.txt`, []]])) {
      const ran = turn(2, OPEN, script('c1', text.replace('DIR', dir)))
      await home.write(CHAT, { lines: [...turn(1, OPEN, instructions), ...ran] })
      assert.deepEqual(holds(await home.import()), folders, `${text}, ${dir}`)
      await home.write(CHAT, { lines: turn(1, OPEN, instructions) })
      const agent = await home.write('agent', { meta: { session_id: CHAT }, lines: ran })
      assert.deepEqual(holds(await home.import()), folders, `${text}, ${dir}, by a subagent`)
      await fs.rm(agent)
    }
  }
}))

test('a path in a script whose work folder can be read, or inside another text, is not a folder the chat names', async () => {
  for (const one of [
    script('c1', `run({ workdir: '${OTHER}' })\nread('${IGNORED}')`),
    script('c1', `run({ workdir: '${OTHER}'${' '.repeat(100)}})\nread('${IGNORED}')`),
    script('c1', `workdir = '${OTHER}'\nread('${IGNORED}')`),
    script('c1', `read('${IGNORED}')`),
    script('c1', `run({ workdir: kept, input: "{${B}"cwd${B}":${B}"${IGNORED}${B}"}" })`),
    call('c1', 'exec_command', args({ cmd: `grep workdir '${IGNORED}'` })),
  ]) assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, OPEN, instructions), ...turn(2, OPEN, one)] })), [OPEN])
})

test('a long text of JSON in a script is searched in a time that grows with its length', async () => {
  const json = JSON.stringify(JSON.stringify(Array.from({ length: 40_000 }, () => '/a')))
  const began = performance.now()
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: turn(1, OPEN, script('c1', `run({ workdir: kept, input: ${json} })`), instructions) })), [OPEN])
  assert.ok(performance.now() - began < 10_000, String(performance.now() - began))
})

test('a command or a patch that only mentions a work folder goes by its turn', async () => {
  for (const one of [call('c1', 'exec_command', args({ cmd: 'grep workdir file' })), call('c1', 'apply_patch', { type: 'custom_tool_call', input: '+ run({ cmd, workdir })' })]) {
    assert.deepEqual(calledIn(await imported({ cwd: OPEN, lines: [...turn(1, OPEN, one), ...turn(2, IGNORED)] })), [OPEN])
  }
})

test('a tool of an app is not on the list, whatever its name', async () => {
  const meta = { dynamic_tools: [{ type: 'function', name: 'read_file', description: '', inputSchema: {} }] }
  const lines = [...turn(1, OPEN, call('c1', 'read_file'), output('c1')), ...turn(2, IGNORED)]
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines })), [OPEN])
  assert.deepEqual(holds(await imported({ cwd: OPEN, meta, lines })), [])
})

test('an item that names another turn than the one it stands in goes by the strictest folder', async () => {
  const of = (/** @type {string} */ turn_id) => ({ ...say('MARK', 'assistant', at(2)), payload: { ...say('MARK', 'assistant').payload, internal_chat_message_metadata_passthrough: { turn_id } } })
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, IGNORED), ...turn(2, OPEN, of('t1'))] })), [])
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: [...turn(1, IGNORED), ...turn(2, OPEN, of('t2'))] })), [OPEN])
})

test('the use of a summary made on the server goes by its turn, the text of a summary by the strictest folder', async () => {
  const used = [
    { type: 'token_usage_record', timestamp: at(2), payload: { response_id: 'r1', usage: { input_tokens: 5, output_tokens: 7 } } },
    { type: 'compacted', timestamp: at(2), payload: { message: '', compaction_response_id: 'r1' } },
  ]
  const text = { type: 'compacted', timestamp: at(2), payload: { message: 'MARK' } }
  const rows = async (/** @type {string} */ closed) => (await imported({ cwd: OPEN, lines: [...turn(1, closed), ...turn(2, OPEN, ...used, text)] }))
  const use = (/** @type {Record<string, unknown>[]} */ all) => all.filter((row) => row.provider_subtype === 'compaction.usage').map((row) => row.cwd)
  for (const [closed, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []]])) {
    const all = await rows(closed)
    assert.deepEqual([use(all), holds(all)], [[OPEN], folders], closed)
  }
  assert.deepEqual(use(await imported({ cwd: OPEN, lines: [...turn(1, OPEN), ...turn(2, IGNORED, ...used)] })), [])
})

test('a call and its result go by the strictest folder they work in', async () => {
  const rows = (/** @type {string} */ dir, /** @type {string} */ from = OPEN) => imported({ cwd: OPEN, lines: turn(1, from, call('c1', 'exec_command', args({ workdir: dir })), output('c1')) })
  for (const [dir, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []], ['', [OPEN]], ['sub', [OPEN]]])) {
    const got = await rows(dir)
    assert.deepEqual([calledIn(got), holds(got)], [folders, folders], dir)
  }
  assert.deepEqual(holds(await rows(OPEN, LOCAL)), [LOCAL], 'an open folder does not open a turn')
})

test('a script gives back something of the whole chat, also when it works in an open folder', async () => {
  const lines = [...turn(1, IGNORED), ...turn(2, OPEN, script('c1', `run({ workdir: '${OTHER}' })`), output('c1', 'custom_tool_call_output'))]
  const rows = await imported({ cwd: OPEN, lines })
  assert.deepEqual([calledIn(rows), holds(rows)], [[OPEN], []])
})

test('a relative work folder is one of its own turn', () => withHome(async (home) => {
  const rel = call('c1', 'exec_command', args({ workdir: '../ignored' }))
  const [start, first, named, ...rest] = turn(2, OPEN)
  for (const lines of [
    [...turn(1, '/elsewhere/deep'), start, rel, first, named, ...rest],
    [event('task_started', 't1'), context(1, '/elsewhere/deep'), start, rel, first, named, ...rest],
    [...turn(1, '/elsewhere/deep'), named, start, first, rel, ...rest],
  ]) {
    await home.write(CHAT, { lines: [...lines, ...turn(3, OPEN, instructions)] })
    assert.deepEqual(holds(await home.import()), [])
    await home.write(CHAT, { lines: turn(3, OPEN, instructions) })
    await home.write('agent', { meta: { session_id: CHAT }, lines })
    assert.deepEqual(holds(await home.import()), [], 'by a subagent')
    await fs.rm(path.join(home.sessions, 'rollout-agent.jsonl'))
  }
}))

test('a relative work folder of a turn that never ended starts from the folder that turn named', () => withHome(async (home) => {
  for (const dir of ['/a/open', '/b/local', '/a/ignored']) if (dir !== '/a/open') home.mark(dir, dir.endsWith('local') ? 'local-only\n' : 'ignore\n')
  const rel = call('c1', 'exec_command', args({ workdir: '../ignored' }))
  const lines = [event('task_started', 't1'), context(1, '/a/open'), rel, output('c1'), say('MARK after', 'assistant', at(1)), ...turn(2, '/b/local')]
  await home.write(CHAT, { cwd: '/a/open', lines })
  const rows = await home.import()
  assert.deepEqual([calledIn(rows), holds(rows)], [[], []])
  // Between two turns in different folders it has no base.
  await home.write(CHAT, { cwd: '/a/open', lines: [...turn(1, '/a/open'), rel, output('c1'), ...turn(2, '/a/other'), ...turn(3, '/a/ignored')] })
  assert.deepEqual(calledIn(await home.import()), [])
  const sub = call('c1', 'exec_command', args({ workdir: 'sub' }))
  await home.write(CHAT, { cwd: '/a/open', lines: [...turn(1, '/a/open'), sub, ...turn(2, '/a/other'), ...turn(3, '/a/ignored')] })
  assert.deepEqual(calledIn(await home.import()), [], 'also when either folder would make it an open one')
}))

const FAR = '/elsewhere/deep'
for (const [where, cwd, lines] of /** @type {const} */ ([
  ['between two turns in one folder', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, OPEN), rel, ...turn(2, OPEN)]],
  ['between two turns, from the one before', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, OPEN), rel, ...turn(2, FAR)]],
  ['between two turns, from the one after', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, FAR), rel, ...turn(2, OPEN)]],
  ['between two turns, behind an abort', FAR, (/** @type {Record<string, unknown>} */ rel) => [event('task_started', 't1'), context(1, OPEN), event('turn_aborted', 't1'), rel, ...turn(2, FAR)]],
  ['before the first turn, from where the chat began', OPEN, (/** @type {Record<string, unknown>} */ rel) => [rel, ...turn(1, FAR)]],
  ['before the first turn, from that turn', FAR, (/** @type {Record<string, unknown>} */ rel) => [rel, ...turn(1, OPEN)]],
  ['in a turn that ended without a folder, from the one before', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, OPEN), ...turn(2, undefined, rel), ...turn(3, FAR)]],
  ['in a turn that ended without a folder, from the one after', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, FAR), ...turn(2, undefined, rel), ...turn(3, OPEN)]],
  ['behind a turn that never ended', FAR, (/** @type {Record<string, unknown>} */ rel) => [event('task_started', 't1'), context(1, OPEN), ...turn(2, undefined, rel), ...turn(3, FAR)]],
  ['between a context and the start of its turn', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, OPEN), context(2, FAR), rel, ...turn(2)]],
  ['behind the last turn', FAR, (/** @type {Record<string, unknown>} */ rel) => [...turn(1, OPEN), rel]],
  ['before the first turn behind a copy', OPEN, (/** @type {Record<string, unknown>} */ rel) => [headerOf(OLD, FAR), ...turn(1, FAR), border(), rel, ...turn(2, FAR)]],
  ['before the first turn behind a copy of an open turn', OPEN, (/** @type {Record<string, unknown>} */ rel) => [headerOf(OLD, FAR), event('task_started', 't1'), context(1, FAR), border(), rel, ...turn(2, FAR)]],
])) {
  test(`a relative work folder ${where} is a folder the chat names`, () => withHome(async (home) => {
    for (const [dir, open] of /** @type {const} */ ([['../ignored', false], ['../nothing', true]])) {
      const all = lines(call('c1', 'exec_command', args({ workdir: dir })))
      await home.write(CHAT, { cwd, title: 'a name', lines: all })
      assert.equal(JSON.stringify(await home.import()).includes('a name'), open, `the name, ${dir}`)
      await home.write(CHAT, { lines: turn(1, OPEN, instructions) })
      const agent = await home.write('agent', { cwd, meta: { session_id: CHAT }, lines: all.map((line) => JSON.parse(JSON.stringify(line).replaceAll(CHAT, 'agent'))) })
      assert.deepEqual(holds(await home.import()), open ? [OPEN] : [], `by a subagent, ${dir}`)
      await fs.rm(agent)
    }
  }))
}

test('a relative work folder between two turns starts from no other turn', async () => {
  const rel = call('c1', 'exec_command', args({ workdir: '../ignored' }))
  for (const lines of [[...turn(1, OPEN), ...turn(2, FAR), rel, ...turn(3, FAR)], [...turn(1, FAR), rel, ...turn(2, FAR), ...turn(3, OPEN)], [...turn(1, FAR), context(2, FAR), rel, ...turn(2), ...turn(3, OPEN)]]) {
    assert.equal(JSON.stringify(await imported({ cwd: FAR, title: 'a name', lines })).includes('a name'), true)
  }
})

test('a relative work folder without a base, or one that cannot be read, goes by the strictest folder of the chat', async () => {
  const rows = (/** @type {Record<string, unknown>} */ one, /** @type {string} */ closed, /** @type {string | undefined} */ from = OPEN) => imported({ cwd: OPEN, lines: [...turn(1, from, one, output('c1'), say('after', 'assistant', at(1))), ...turn(2, closed)] })
  for (const one of [call('c1', 'exec_command', args({ workdir: 7 })), call('c1', 'exec_command', { arguments: '{"workdir": "' })]) {
    for (const [closed, folders] of /** @type {const} */ ([[OTHER, [OPEN]], [LOCAL, [LOCAL]], [IGNORED, []]])) {
      const got = await rows(one, closed)
      assert.deepEqual([calledIn(got), holds(got)], [folders, folders], closed)
      assert.deepEqual(got.filter((row) => row.content_text === 'after').map((row) => row.cwd), folders, 'what the assistant writes after it')
    }
  }
})

test('what the assistant sends after a call in a closed folder goes by that folder, to the end of the turn', async () => {
  const extra = (/** @type {string} */ dir) => [
    say('before', 'assistant', at(1)), call('c1', 'exec_command', args({ workdir: dir })), output('c1'),
    say('after', 'assistant', at(1)), say('typed', 'user', at(1), ['user.text']),
    call('c2', 'apply_patch', { type: 'custom_tool_call', input: 'a patch' }), { ...output('c2', 'custom_tool_call_output'), payload: { ...output('c2', 'custom_tool_call_output').payload, output: 'patched' } },
  ]
  const rows = async (/** @type {string} */ dir, /** @type {string} */ since = at(0)) =>
    (await imported({ cwd: OPEN, since, lines: [...turn(1, OPEN, ...extra(dir)), ...turn(2, OPEN)] })).filter((row) => row.role !== 'developer')
      .map((row) => `${row.part_type === 'tool_call' ? row.tool_name : row.content_text}@${row.cwd}`)
  assert.deepEqual(await rows(IGNORED), ['1 question', 'before', 'typed', 'patched', '2 question', '2 answer'].map((text) => `${text}@${OPEN}`))
  assert.deepEqual(await rows(LOCAL), [
    `1 question@${OPEN}`, `before@${OPEN}`, `exec_command@${LOCAL}`, `MARK@${LOCAL}`, `after@${LOCAL}`, `typed@${OPEN}`, `apply_patch@${LOCAL}`, `patched@${OPEN}`, `1 answer@${LOCAL}`,
    `2 question@${OPEN}`, `2 answer@${OPEN}`,
  ])
  assert.equal((await rows(OTHER)).every((row) => row.endsWith(`@${OPEN}`)), true)
  assert.equal((await rows(OTHER)).length, 11, 'an open chat loses nothing')
})

test('a call in a closed folder counts for its turn also outside the window, and over many messages', async () => {
  const early = { ...call('c1', 'exec_command', args({ workdir: IGNORED })), timestamp: at(0) }
  assert.deepEqual(await stored({ cwd: OPEN, since: at(1), lines: turn(1, OPEN, early) }), ['1 question@/work/open'])
  const many = Array.from({ length: 300 }, (_, i) => say(`typed ${i}`, 'user', at(1), ['user.text']))
  const rows = await stored({ cwd: OPEN, lines: turn(1, OPEN, call('c1', 'exec_command', args({ workdir: IGNORED })), ...many) })
  assert.deepEqual([rows.length, rows.some((row) => row.startsWith('1 answer'))], [301, false])
})

test('after a call whose folder cannot be read, a chat with something missing holds back the rest of the turn', () => withHome(async (home) => {
  await home.write(CHAT, { meta: { forked_from_id: OLD }, lines: [border(), ...turn(1, OPEN, call('c1', 'exec_command', args({ workdir: 7 })), say('MARK', 'assistant', at(1))), ...turn(2, OPEN)] })
  assert.deepEqual(texts(await home.import()), ['1 question@/work/open', '2 question@/work/open', '2 answer@/work/open'])
}))

test('the name of a chat goes by the work folders of its commands too', async () => {
  const lines = turn(1, OPEN, call('c1', 'exec_command', args({ workdir: IGNORED })), say('typed', 'user', at(1), ['user.text']))
  assert.equal(JSON.stringify(await imported({ cwd: OPEN, title: 'a name', lines })).includes('a name'), false)
})

test('six hundred work folders are no reason to hold a chat back', async () => {
  const many = Array.from({ length: 600 }, (_, i) => call(`d${i}`, 'exec_command', args({ workdir: path.posix.join(OTHER, String(i)) })))
  assert.deepEqual(holds(await imported({ cwd: OPEN, lines: turn(1, OPEN, ...many, instructions) })), [OPEN])
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** @param {number} n the time of turn n */
function at(n) { return new Date(Date.UTC(2026, 4, 20, 10, n)).toISOString() }

/** @param {string} text @param {string} [role] @param {string} [timestamp] @param {string[]} [kinds] as Codex marks each part */
function say(text, role = 'user', timestamp = at(0), kinds) {
  return { type: 'response_item', timestamp, payload: { type: 'message', role, content: [{ type: 'input_text', text }], ...kinds ? { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } } : {} } }
}

/** @param {string} id @param {string} name @param {Record<string, unknown>} [more] */
function call(id, name, more) {
  return { type: 'response_item', timestamp: at(1), payload: { type: 'function_call', call_id: id, name, arguments: '{}', ...more } }
}

/** @param {string} id @param {string} [type] */
function output(id, type = 'function_call_output') {
  return { type: 'response_item', timestamp: at(1), payload: { type, call_id: id, output: 'MARK' } }
}

/** @param {number} n @param {string} cwd */
function context(n, cwd) { return { type: 'turn_context', timestamp: at(n), payload: { turn_id: `t${n}`, cwd, model: 'model-a' } } }

/**
 * One turn as Codex writes it: a first message, the context, the rest.
 *
 * @param {number} n @param {string} [cwd] without it the turn has no context
 * @param {Record<string, unknown>[]} extra records before the answer
 */
function turn(n, cwd, ...extra) {
  const event = (/** @type {Record<string, unknown>} */ payload) => ({ type: 'event_msg', timestamp: at(n), payload })
  return [
    event({ type: 'task_started', turn_id: `t${n}` }), say(`${n} first`, 'developer', at(n)), ...cwd ? [context(n, cwd)] : [],
    say(`${n} question`, 'user', at(n)), ...extra.map((record) => ({ timestamp: at(n), ...record })), say(`${n} answer`, 'assistant', at(n)),
    event({ type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: n } } }), event({ type: 'task_complete', turn_id: `t${n}` }),
  ]
}

/**
 * A home with rollouts, and one provider that imports them, as in a daemon.
 *
 * @template T
 * @param {(home: {
 *   write(id: string, chat: { cwd?: string, lines: Record<string, unknown>[], meta?: Record<string, unknown>, title?: string }): Promise<string>,
 *   items(opts?: { folder?: string, since?: string, sweep?: boolean, failing?: boolean, during?: () => Promise<void> }): Promise<BackfillItem[]>,
 *   import(opts?: { folder?: string, since?: string, sweep?: boolean, failing?: boolean, during?: () => Promise<void> }): Promise<Record<string, unknown>[]>,
 *   warned(name: string): number,
 *   mark(dir: string, token: string): void,
 *   sessions: string,
 *   resolver: ReturnType<typeof createUsagePolicyResolver>,
 * }) => Promise<T>} run `failing`: the import ends with an error, as it does for a rollout it cannot read; `during` runs before each file is read, once the files are listed
 */
async function withHome(run) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-turn-folder-'))
  try {
    const sessions = path.join(homeDir, '.codex', 'sessions')
    await fs.mkdir(sessions, { recursive: true })
    const marks = new Map([[LOCAL, 'local-only\n'], [IGNORED, 'ignore\n']].map(([dir, token]) => [path.resolve(dir, '.hypignore'), token]))
    const resolver = createUsagePolicyResolver({ existsSync: (p) => marks.has(path.resolve(p)), readFileSync: (p) => marks.get(path.resolve(p)) ?? '' })
    const provider = createCodexBackfillProvider({ homeDir, resolver })
    /** @type {string[]} */
    const warnings = []
    const none = () => {}
    const log = { debug: none, info: none, error: none, warn: (/** @type {string} */ name) => { warnings.push(name) } }
    /** @type {Parameters<typeof run>[0]} */
    const home = {
      async write(id, { cwd = OPEN, lines, meta, title }) {
        const file = path.join(sessions, `rollout-${id}.jsonl`)
        const first = { type: 'session_meta', timestamp: at(0), payload: { id, timestamp: at(0), cwd, thread_source: 'user', ...meta } }
        await fs.writeFile(file, [first, ...lines].map((line) => JSON.stringify(line) + '\n').join(''))
        if (title) await fs.writeFile(path.join(homeDir, '.codex', 'session_index.jsonl'), JSON.stringify({ id, thread_name: title, updated_at: at(9) }) + '\n')
        return file
      },
      async items({ failing, during, ...opts } = {}) {
        /** @type {BackfillItem[]} */
        const items = []
        const ctx = /** @type {any} */ ({ env: {}, cacheRoot: homeDir, dryRun: false, log, storage: {}, ...opts, ...opts.folder && { folder: path.resolve(opts.folder) } })
        const read = async () => {
          for await (const item of provider.run(ctx)) {
            if (item.type !== 'event') items.push(item)
            else if (item.event === 'progress') await during?.()
          }
        }
        if (failing) await assert.rejects(read())
        else await read()
        return items
      },
      async import(opts) {
        const materializer = aiGatewayBackfillMaterializer()
        const ctx = /** @type {any} */ ({ log, env: {}, storage: {}, runToken: {} })
        const rows = []
        for (const item of await home.items(opts)) rows.push(...await materializer.materialize(item, ctx))
        return rows
      },
      warned: (name) => warnings.filter((warning) => warning === name).length,
      mark: (dir, token) => { marks.set(path.resolve(dir, '.hypignore'), token) },
      resolver,
      sessions,
    }
    return await run(home)
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true })
  }
}

/** @param {{ cwd: string, lines: Record<string, unknown>[], meta?: Record<string, unknown>, title?: string, folder?: string, since?: string }} chat */
function batches({ folder, since, ...chat }) {
  return withHome(async (home) => {
    await home.write(CHAT, chat)
    return home.items({ folder, since })
  })
}

/** @param {Parameters<typeof batches>[0]} chat @returns {Promise<Record<string, unknown>[]>} */
function imported({ folder, since, ...chat }) {
  return withHome(async (home) => {
    await home.write(CHAT, chat)
    return home.import({ folder, since })
  })
}

/** @param {Parameters<typeof batches>[0]} chat */
async function stored(chat) {
  return (await imported(chat)).filter((row) => row.content_text).map((row) => `${row.content_text}@${row.cwd}`)
}
