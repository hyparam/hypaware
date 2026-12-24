// @ts-check

/**
 * The transcript import judges each line of a Claude chat by the folder that
 * line was written in. The provider runs through the kernel's real backfill
 * runner and the real gateway materializer, with the real policy matcher.
 *
 * @ref LLP 0654#line-folder [tests]
 * @ref LLP 0654#carried [tests]
 *
 * @import { CommandRunContext } from '../../hypaware-plugin-kernel-types.js'
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { aiGatewayBackfillMaterializer } from '../../hypaware-core/plugins-workspace/ai-gateway/src/dataset.js'
import { createClaudeBackfillProvider } from '../../hypaware-core/plugins-workspace/claude/src/backfill.js'
import { appendSessionContext } from '../../hypaware-core/plugins-workspace/claude/src/session_context.js'
import { runBackfill, runBackfillProvider } from '../../src/core/commands/backfill.js'
import { createBackfillMaterializerRegistry, createBackfillRegistry } from '../../src/core/registry/backfills.js'
import { createUsagePolicyResolver, localOnlyListPath, writeFolderAskMode, writeLocalOnlyEntries } from '../../src/core/usage-policy/index.js'

const OPEN = '/work/open'
const OTHER = '/work/other'
const LOCAL = '/work/local'
const IGNORED = '/work/ignored'
const SESSION = 'sess-folders'
const MARK = 'text of a closed folder'
/** Where a mode does not keep this process from reading a file. */
const READS_ALL = process.getuid?.() === 0 || process.platform === 'win32'

test('a visit to an ignored folder is left out, and the lines around it stay', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN), reply('two', OPEN), prompt('three', IGNORED), reply('four', IGNORED), prompt('five', OPEN)])
  await chat.hook(OPEN)
  assert.deepEqual(await chat.import(), ['one@/work/open', 'two@/work/open', 'five@/work/open'])
}))

test('a chat that begins in an ignored folder is stored from its first open line', () => withChat(async (chat) => {
  await chat.write([prompt('one', IGNORED), reply('two', IGNORED), prompt('three', OPEN)])
  await chat.hook(IGNORED)
  await chat.hook(OPEN)
  assert.deepEqual(await chat.import(), ['three@/work/open'])
}))

test('a visit to a local-only folder is stored under that folder', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN), prompt('two', LOCAL), reply('three', LOCAL), prompt('four', OPEN)])
  await chat.hook(OPEN)
  assert.deepEqual(await chat.import(), ['one@/work/open', 'two@/work/local', 'three@/work/local', 'four@/work/open'])
}))

for (const hooked of [true, false]) {
  test(`a move into an ignored folder counts without a hook there (${hooked ? 'an older record' : 'no record'})`, () => withChat(async (chat) => {
    await chat.write([prompt('one', OPEN), prompt('two', IGNORED), reply('three', IGNORED)])
    if (hooked) await chat.hook(OPEN)
    assert.deepEqual(await chat.import(), ['one@/work/open'])
  }))
}

test('a record that still names the ignored folder does not hold back the open lines', () => withChat(async (chat) => {
  await chat.write([prompt('one', IGNORED), prompt('two', OPEN)])
  await chat.hook(IGNORED)
  assert.deepEqual(await chat.import(), ['two@/work/open'])
}))

test('a row that is stored stays as it is, and a later import adds only what is new', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN), prompt('two', OPEN)])
  assert.deepEqual(await chat.import(), ['one@/work/open', 'two@/work/open'])
  const stored = structuredClone(chat.rows)
  // The same lines, one of them now under another folder and one under an ignored folder.
  await chat.write([prompt('one', IGNORED), prompt('two', LOCAL), reply('three', OPEN)])
  assert.deepEqual(await chat.import({ fresh: true }), ['three@/work/open'])
  assert.deepEqual(chat.rows.map((row) => row.part_id), ['line-1#0', 'line-2#0', 'line-3#0'])
  assert.deepEqual(chat.rows.slice(0, 2), stored)
}, { readable: true }))

test('a hook record alone never opens a line', () => withChat(async (chat) => {
  await chat.write([prompt('one', IGNORED), reply('two', IGNORED)])
  await chat.hook(IGNORED)
  assert.deepEqual(await chat.import(), [])
  await chat.hook(OPEN)
  assert.deepEqual(await chat.import(), [], 'the next import')
  assert.deepEqual(await chat.import({ fresh: true }), [], 'the first import of a new process')
}))

test('a line without a folder belongs to the strictest folder of the chat, or to the line before it', () => withChat(async (chat) => {
  await chat.write([prompt('one'), prompt('two', OPEN), reply('three'), prompt('four', IGNORED), reply('five')])
  assert.deepEqual(await chat.import(), ['two@/work/open'])
  await chat.write([prompt('one'), prompt('two', OPEN), reply('three'), prompt('four', OTHER), reply('five')])
  assert.deepEqual(await chat.import(), ['one@/work/open', 'two@/work/open', 'three@/work/open', 'four@/work/other', 'five@/work/other'])
  await chat.hook(IGNORED)
  assert.deepEqual(await chat.import({ fresh: true }), ['two@/work/open', 'four@/work/other'], 'a record names an ignored folder')
}))

test('a chat whose lines name no folder belongs to the strictest its records name', () => withChat(async (chat) => {
  await chat.write([prompt('one'), reply('two')])
  assert.deepEqual(await chat.import({ fresh: true }), ['one@none', 'two@none'], 'nothing names a folder')
  await chat.write([call('a'), result('a')])
  assert.deepEqual(await chat.import({ fresh: true }), ['call a@none'], 'a later line can')
  await chat.write([call('a'), result('a'), reply('r')])
  assert.deepEqual(await chat.import(), ['call a@none', 'result a@none', 'r@none'])
  await chat.write([prompt('one'), reply('two')])
  await chat.hook(IGNORED)
  await chat.hook(OPEN)
  assert.deepEqual(await chat.import({ fresh: true }), [])
}))

test('a chat whose lines name no folder still goes by its subagents', () => withChat(async (chat) => {
  const lines = [prompt('one'), call('call-a1', undefined, 'Agent'), result('call-a1'), reply('r')]
  const stored = async () => { await chat.write(lines); return chat.import({ fresh: true }) }
  const all = ['one@none', 'call call-a1@none', 'result call-a1@none', 'r@none']
  assert.deepEqual(await stored(), all, 'not known, and nothing names a closed folder')
  await chat.agent('a1', 'call-a1', [reply('work', OPEN)])
  assert.deepEqual((await stored()).filter((row) => !row.startsWith('work')), all)
  await chat.agent('a1', 'call-a1', [reply('work', IGNORED)])
  assert.deepEqual(await stored(), [], 'a line that names none may have been written there too')
}))

test('a compaction summary belongs to the strictest folder of the chat', () => withChat(async (chat) => {
  await chat.write([prompt('one', LOCAL), prompt('two', OPEN), summary('summary', OPEN), prompt('three', OPEN)])
  assert.deepEqual(await chat.import(), ['one@/work/local', 'two@/work/open', 'summary@/work/local', 'three@/work/open'])
  await chat.write([prompt('one', IGNORED), prompt('two', OPEN), summary('summary', OPEN), prompt('three', OPEN)])
  assert.deepEqual(await chat.import(), ['two@/work/open', 'three@/work/open'])
}))

test('the result of a tool that can change the folder belongs to the strictest from its call to its reply', () => withChat(async (chat) => {
  /** @param {...Record<string, unknown>} lines */
  const stored = async (...lines) => { await chat.write(lines); return (await chat.import()).filter((row) => row.startsWith('result')) }

  assert.deepEqual(await stored(call('a', OPEN), result('a', OPEN), reply('r', OPEN)), ['result a@/work/open'], 'no move')
  assert.deepEqual(await stored(call('a', IGNORED), result('a', OPEN), reply('r', OPEN)), [], 'called from there')
  assert.deepEqual(await stored(call('a', OPEN), result('a', IGNORED), reply('r', OPEN)), [], 'its own line')
  assert.deepEqual(await stored(call('a', OPEN), result('a', OPEN), reply('r', IGNORED)), [], 'the reply is there')
  assert.deepEqual(await stored(call('a', OPEN), result('a', OPEN), reply('r', LOCAL)), ['result a@/work/local'], 'the reply is in a local-only folder')
  assert.deepEqual(
    await stored(call('a', OPEN), call('b', OPEN), result('a', OPEN), result('b', OPEN), reply('r', IGNORED)),
    [], 'two calls at once, and the next line still names the old folder'
  )
  assert.deepEqual(
    await stored(call('a', OPEN, 'Bash', 'msg'), result('a', OPEN), call('b', OPEN, 'Bash', 'msg'), result('b', OPEN), reply('r', IGNORED)),
    [], 'the next assistant line is another call of the same message'
  )
  assert.deepEqual(await stored(call('a', OPEN), prompt('p', IGNORED), result('a', OPEN), reply('r', OPEN)), [], 'a line between the call and its result')
  assert.deepEqual(await stored(prompt('p', IGNORED), call('a', OPEN), result('a', OPEN), reply('r', OPEN), prompt('p', IGNORED)), ['result a@/work/open'], 'before the call and after the reply do not count')
  assert.deepEqual(
    await stored(call('a', OPEN), prompt('p', LOCAL), prompt('p', IGNORED), prompt('p', LOCAL), result('a', OPEN), reply('r', OPEN)),
    [], 'the strictest between, not the last'
  )
  assert.deepEqual(
    await stored(call('a', OPEN), result('a', OPEN), reply('r', IGNORED), call('b', OPEN), result('b', OPEN), reply('s', OPEN)),
    ['result b@/work/open'], 'each from its own call'
  )
  assert.deepEqual(await stored(call('a', IGNORED, 'Read', 'm'), call('b', OPEN, 'Bash', 'm'), result('b', OPEN), reply('r', OPEN)), [], 'another call of the message was there, and has no result')
  assert.deepEqual(await stored(call('a', IGNORED, 'Read', 'm'), call('b', OPEN, 'Bash', 'm'), result('b', OPEN), reply('r', OPEN), result('a', OPEN)), [], 'and has a late one')
  assert.deepEqual(await stored(call('a', IGNORED, 'Read', 'm'), call('b', OPEN, 'Bash', 'n'), result('b', OPEN), reply('r', OPEN)), ['result b@/work/open'], 'a call of another message does not count')
  assert.deepEqual(await stored(call('a', IGNORED, 'Read'), result('a', OPEN), reply('r', OPEN)), [], 'a tool that keeps the folder, called from there')
  assert.deepEqual(await stored(result('a', OPEN), prompt('p', IGNORED), call('a', OPEN), reply('r', OPEN)), [], 'a line between the result and a call that sorts behind it')
  assert.deepEqual(
    await stored(call('a', OPEN, 'Bash', 'm'), result('a', OPEN), call('b', OPEN, 'Bash', 'n'), result('b', OPEN), call('c', OPEN, 'Read', 'm')),
    ['result a@/work/open', 'result b@/work/open'], 'a message whose results have their reply can be the reply to others'
  )
  assert.deepEqual(await stored(result('a', OPEN), call('a', IGNORED), reply('r', OPEN)), [], 'its call sorts behind it')
}))

test('many results that wait at once cost one step a line', () => withChat(async (chat) => {
  const ids = Array.from({ length: 6000 }, (_, i) => `c${i}`)
  await chat.write([...ids.map((id) => call(id, OPEN, 'Bash', 'msg')), ...ids.map((id) => result(id, OPEN)), reply('r', LOCAL)])
  const started = performance.now()
  const rows = await chat.import()
  assert.equal(rows.filter((row) => row.startsWith('result') && row.endsWith(LOCAL)).length, ids.length)
  assert.ok(performance.now() - started < 10_000)
}))

test('many results with a message each, and many lines behind them, cost one step a line', () => withChat(async (chat) => {
  const ids = Array.from({ length: 3000 }, (_, i) => `c${i}`)
  await chat.write([...ids.map((id) => call(id, OPEN)), ...ids.map((id) => result(id, OPEN)), ...ids.map(notice)])
  const started = performance.now()
  assert.equal((await chat.import()).length, ids.length, 'the calls')
  assert.ok(performance.now() - started < 10_000)
}))

test('such a result waits for its reply, and a tool that keeps the folder does not', () => withChat(async (chat) => {
  await chat.write([call('a', OPEN), result('a', OPEN)])
  assert.deepEqual(await chat.import(), ['call a@/work/open'])
  await chat.write([call('a', OPEN), result('a', OPEN), reply('r', OPEN)])
  assert.deepEqual(await chat.import(), ['call a@/work/open', 'result a@/work/open', 'r@/work/open'])
  for (const name of ['Read', 'Agent', 'Task', 'WebSearch']) {
    await chat.write([call('a', OPEN, name), result('a', OPEN)])
    assert.deepEqual(await chat.import({ fresh: true }), ['call a@/work/open', 'result a@/work/open'], name)
  }
  await chat.write([call('a', OPEN, 'NewTool'), result('a', OPEN)])
  assert.deepEqual(await chat.import({ fresh: true }), ['call a@/work/open'], 'a new one can change it')
  await chat.write([call('a', OPEN), result('a', OPEN), { ...reply('of a subagent', OPEN), isSidechain: true }, reply('r', IGNORED)])
  assert.deepEqual(await chat.import({ fresh: true }), ['call a@/work/open', 'of a subagent@/work/open'], 'a subagent does not reply for the chat')
}))

test('the answer of a subagent belongs to the strictest folder that subagent worked in', () => withChat(async (chat) => {
  const done = (/** @type {string} */ id) => prompt(`<task-notification>\n<task-id>${id}</task-id>\n<result>answer</result>\n</task-notification>`, OPEN)
  /** @param {string[]} folders the folders of agent a1, whose own subagent is a2 @param {string[]} [nested] */
  const stored = async (folders, nested) => {
    await chat.agent('a1', 'call-a1', [...folders.map((cwd) => reply('work', cwd)), ...nested ? [done('a2')] : []])
    if (nested) await chat.agent('a2', 'call-a2', nested.map((cwd) => reply('work', cwd)))
    await chat.write([call('call-a1', OPEN, 'Agent'), result('call-a1', OPEN), reply('r', OPEN), done('a1'), reply('s', OPEN)])
    const before = chat.rows.length
    await chat.import({ fresh: true })
    return chat.rows.slice(before).filter((row) => !row.agent_id && (row.part_type === 'tool_result' || String(row.content_text).includes('answer'))).map((row) => row.cwd)
  }
  assert.deepEqual(await stored([OPEN, OTHER]), [OPEN, OPEN])
  assert.deepEqual(await stored([OPEN, LOCAL, OPEN]), [LOCAL, LOCAL])
  assert.deepEqual(await stored([OPEN, IGNORED, OPEN]), [])
  assert.deepEqual(await stored([OPEN], [OPEN, IGNORED]), [], 'its own subagent was there')
  assert.deepEqual(await stored([OPEN], [OPEN]), [OPEN, OPEN])
}))

test('a line that can repeat another one goes by the strictest folder the chat and its records name', () => withChat(async (chat) => {
  const told = (/** @type {string} */ text) => prompt(`<task-notification>\n${text}\n</task-notification>`, OPEN)
  const stored = async () => {
    const before = chat.rows.length
    await chat.write([
      call('x', OPEN, 'Agent'), result('x', OPEN), told('<task-id>x1</task-id><result>answer</result>'),
      reply('r', OPEN), summary('sum', OPEN), reply('s', OPEN), title,
    ])
    await chat.import({ fresh: true })
    return chat.rows.slice(before).map((row) => `${named(row) ? 'name' : row.message_id}@${row.cwd}`)
  }
  await chat.hook(OPEN)
  assert.deepEqual(await stored(), [...[1, 2, 3, 4, 5, 6].map((n) => `line-${n}@${OPEN}`), `name@${OPEN}`], 'nothing is taken away')
  await chat.hook(LOCAL)
  await chat.hook(OPEN)
  assert.deepEqual(await stored(), [...[OPEN, LOCAL, LOCAL, OPEN, LOCAL, OPEN].map((cwd, i) => `line-${i + 1}@${cwd}`), `name@${LOCAL}`])
  await chat.hook(IGNORED)
  await chat.hook(OPEN)
  assert.deepEqual(await stored(), ['line-1@/work/open', 'line-4@/work/open', 'line-6@/work/open'])
}))

test('a subagent that goes on is read again', () => withChat(async (chat) => {
  const lines = [call('call-a1', OPEN, 'Agent'), result('call-a1', OPEN), reply('r', OPEN)]
  await chat.agent('a1', 'call-a1', [reply('work', OPEN)])
  await chat.write(lines)
  await chat.import()
  assert.ok(chat.rows.some((row) => row.message_id === 'line-2'))
  const before = chat.rows.length
  await chat.agent('a1', 'call-a1', [reply('work', OPEN), reply('more', IGNORED)])
  await chat.write([...lines, prompt('go on', OPEN)])
  await chat.import()
  assert.equal(chat.rows.slice(before).some((row) => row.message_id === 'line-2'), false)
}))

test('what a tool returned beside its result goes with the result', () => withChat(async (chat) => {
  await chat.write([call('a', IGNORED), { ...result('a', OPEN), toolUseResult: { stdout: 'text' } }, reply('r', OPEN)])
  await chat.import()
  assert.deepEqual(chat.rows.map(shown), ['r@/work/open'])
  assert.equal(JSON.stringify(chat.rows).includes('stdout'), false)
}))

test('a folder that is there and lost its marker is open', () => withChat(async (chat) => {
  const there = os.tmpdir()
  chat.marks.set(path.resolve(there, '.hypignore'), 'ignore\n')
  await chat.write([prompt('one', there)])
  assert.deepEqual(await chat.import(), [])
  chat.marks.clear()
  await chat.write([prompt('one', there), prompt('two', there)])
  assert.deepEqual(await chat.import(), [`one@${there}`, `two@${there}`])
}))

test('the name of a chat belongs to the strictest folder in it', () => withChat(async (chat) => {
  for (const [visited, folder] of /** @type {const} */ ([[OPEN, OPEN], [LOCAL, LOCAL], [IGNORED, undefined]])) {
    await chat.write([prompt('one', visited), prompt('two', OPEN), title])
    const before = chat.rows.length
    await chat.import()
    assert.deepEqual(chat.rows.slice(before).filter(named).map((row) => row.cwd), folder ? [folder] : [], visited)
    assert.equal(chat.rows.slice(before).find((row) => row.content_text === 'two')?.cwd, OPEN, 'the messages keep their own folder')
  }
}))

test('the name of a chat also goes by its subagents, and does not wait for a last result', () => withChat(async (chat) => {
  /** @param {Record<string, unknown>[]} lines */
  const names = async (lines) => {
    const before = chat.rows.length
    await chat.write([...lines, title])
    await chat.import({ fresh: true })
    return chat.rows.slice(before).filter(named).map((row) => row.cwd)
  }
  const asked = [call('call-a1', OPEN, 'Agent'), result('call-a1', OPEN), reply('r', OPEN)]
  assert.deepEqual(await names(asked), [OPEN], 'the subagent has no transcript')
  assert.deepEqual(await names([prompt('one', OPEN), call('b', OPEN), result('b', OPEN)]), [OPEN], 'a result waits')
  for (const [worked, folder] of /** @type {const} */ ([[OPEN, OPEN], [LOCAL, LOCAL], [IGNORED, undefined]])) {
    await chat.agent('a1', 'call-a1', [reply('work', worked)])
    assert.deepEqual(await names(asked), folder ? [folder] : [], worked)
  }
  await chat.write([...asked, title])
  assert.deepEqual(await chat.import({ since: at(2) }), ['r@/work/open'], 'the answer is before the import window')
}))

test('what stands behind a result that waits is not taken before the reply either', () => withChat(async (chat) => {
  const lines = [call('b', OPEN), { ...result('b', OPEN), toolUseResult: { backgroundTaskId: 'b1' } }, notice('<task-id>b1</task-id>'), summary('sum', OPEN), prompt('typed', OPEN)]
  await chat.write(lines)
  assert.deepEqual(await chat.import(), ['call b@/work/open', 'typed@/work/open'], 'no closed folder is known yet')
  await chat.write([...lines, reply('r', IGNORED), reply('back', OPEN)])
  assert.deepEqual(await chat.import(), ['back@/work/open'])
}, { readable: true }))

test('a compaction summary between a result and its reply goes with the result', () => withChat(async (chat) => {
  await chat.write([call('a', OPEN), result('a', OPEN), summary('summary', OPEN), reply('r', IGNORED)])
  assert.deepEqual(await chat.import(), ['call a@/work/open'])
}))

/**
 * Text that comes from a closed folder and stands on a line of an open one.
 * Each writes a chat in which `MARK` is such a text.
 *
 * @type {Record<string, (chat: Parameters<Parameters<typeof withChat>[0]>[0], shut: string) => Promise<void>>}
 */
const CARRIED = {
  'an event of a monitor that was started there': (chat, shut) => chat.write([
    call('m', shut, 'Monitor'), result('m', shut), reply('ok', shut), prompt('back', OPEN),
    notice(`<task-id>m1</task-id>\n<tool-use-id>m</tool-use-id>\n<event>${MARK}</event>`), reply('seen', OPEN),
  ]),
  'the notice of a background command, by its task alone': (chat, shut) => chat.write([
    call('b', shut), { ...result('b', shut), toolUseResult: { backgroundTaskId: 'b1' } }, reply('ok', shut), prompt('back', OPEN),
    prompt(`Before it. <task-notification>\n<task-id>b1</task-id>\n<summary>${MARK}</summary>\n</task-notification>`, OPEN), reply('seen', OPEN),
  ]),
  'the output of a background command, fetched later': (chat, shut) => chat.write([
    call('b', shut), { ...result('b', shut), toolUseResult: { backgroundTaskId: 'b1' } }, reply('ok', shut), prompt('back', OPEN),
    call('t', OPEN, 'TaskOutput', 'msg-t', { task_id: 'b1' }), result('t', OPEN, MARK), reply('seen', OPEN),
  ]),
  'the same without the id of the task': (chat, shut) => chat.write([
    call('b', shut), result('b', shut), reply('ok', shut), prompt('back', OPEN),
    call('t', OPEN, 'TaskOutput'), { ...result('t', OPEN), toolUseResult: { task: { output: MARK } } }, reply('seen', OPEN),
  ]),
  'the answer of a subagent, fetched later': async (chat, shut) => {
    await chat.agent('a1', 'ag', [reply('work', shut)])
    await chat.write([
      call('ag', OPEN, 'Agent'), { ...result('ag', OPEN), toolUseResult: { agentId: 'a1' } }, reply('ok', OPEN),
      call('t', OPEN, 'TaskOutput', 'msg-t', { task_id: 'a1' }), result('t', OPEN, MARK), reply('seen', OPEN),
    ])
  },
  'the answer of a subagent whose transcript names no folder': async (chat, shut) => {
    await chat.agent('a1', 'ag', [reply('work')])
    await chat.write([prompt('one', shut), call('ag', OPEN, 'Agent'), result('ag', OPEN, MARK), reply('ok', OPEN)])
  },
  'the answer of a skill that ran as a subagent': async (chat, shut) => {
    await chat.agent('a1', undefined, [reply('work', shut)])
    await chat.write([call('sk', OPEN, 'Skill'), { ...result('sk', OPEN, MARK), toolUseResult: { agentId: 'a1' } }, reply('ok', OPEN)])
  },
  'the answer of a workflow': async (chat, shut) => {
    await chat.file(`repo/${SESSION}/subagents/workflows/wf_1/agent-w1.jsonl`, [{ ...reply('work', shut), agentId: 'w1', timestamp: at(2) }])
    await chat.write([call('w', OPEN, 'Workflow'), result('w', OPEN), reply('r', OPEN), notice(`<task-id>wf1</task-id>\n<tool-use-id>w</tool-use-id>\n<result>${MARK}</result>`), reply('s', OPEN)])
  },
  'the notice of a subagent that was sent from there': async (chat, shut) => {
    await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', OPEN)])
    await chat.write([call('ag', shut, 'Agent'), result('ag', shut), reply('ok', shut), prompt('back', OPEN), notice(`<task-id>a1</task-id>\n<result>${MARK}</result>`), reply('seen', OPEN)])
  },
  'a message of a teammate that worked there': async (chat, shut) => {
    await chat.agent('a1', 'ag', [reply('work', shut)])
    await chat.write([prompt('go', OPEN), prompt(`<teammate-message teammate_id="a1">\n${MARK}\n</teammate-message>`, OPEN), reply('seen', OPEN)])
  },
  'the task a subagent got from there': async (chat, shut) => {
    await chat.write([call('ag', shut, 'Agent'), result('ag', shut), reply('ok', shut)])
    await chat.agent('a1', 'ag', [prompt(MARK, OPEN), reply('work', OPEN)])
  },
  'a message a subagent got from there': async (chat, shut) => {
    await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('ok', shut), call('sm', shut, 'SendMessage'), result('sm', shut), reply('done', shut)])
    await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', OPEN), { ...prompt(MARK, OPEN), timestamp: at(5) }, { ...reply('more', OPEN), timestamp: at(6) }])
  },
  'a summary in a fork of the chat': async (chat, shut) => {
    await chat.write([prompt('one', shut), call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('ok', OPEN)])
    await chat.agent('a1', 'ag', [prompt('task', OPEN), summary(MARK, OPEN), reply('more', OPEN)])
  },
  'a summary that opens a fork of the chat': async (chat, shut) => {
    await chat.write([prompt('one', shut), call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('ok', OPEN)])
    await chat.agent('a1', 'ag', [summary(MARK, OPEN), reply('more', OPEN)])
  },
  'a summary of a summary': (chat, shut) => chat.write([
    prompt('one', shut), prompt('back', OPEN), summary('first', OPEN), prompt('two', OPEN), summary(MARK, OPEN), reply('r', OPEN),
  ]),
  'a summary in a second file of the chat': async (chat, shut) => {
    await chat.write([prompt('one', shut), reply('two', shut)])
    await chat.file(`other/${SESSION}.jsonl`, [{ ...summary(MARK, OPEN), timestamp: at(9) }, { ...reply('three', OPEN), timestamp: at(10) }])
  },
  'the name in a second file of the chat': async (chat, shut) => {
    await chat.write([prompt('one', shut), reply('two', shut)])
    await chat.file(`other/${SESSION}.jsonl`, [{ ...reply('three', OPEN), timestamp: at(10) }, { type: 'ai-title', aiTitle: MARK }])
  },
  'a search in one message with a command that moves': (chat, shut) => chat.write([
    call('a', OPEN, 'Bash', 'm'), call('g', OPEN, 'Grep', 'm'), result('a', OPEN), result('g', OPEN, MARK), reply('r', shut),
  ]),
  'a result that stands before its call': (chat, shut) => chat.write([result('a', OPEN, MARK), call('a', shut), reply('r', OPEN)]),
  'a line of the client without a mark': (chat, shut) => chat.write([prompt('one', shut), prompt(`<system-reminder>${MARK}</system-reminder>`, OPEN), reply('r', OPEN)]),
  'a tag that only begins like one of the person': (chat, shut) => chat.write([prompt('one', shut), prompt(`<command-name-new>${MARK}</command-name-new>`, OPEN), reply('r', OPEN)]),
  'a second block without a mark': (chat, shut) => chat.write([prompt('one', shut), blocks('some words', `<teammate-message>${MARK}</teammate-message>`), reply('r', OPEN)]),
  'a notice in a line of the person': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(`<task-notification>${MARK}</task-notification>\nand go on`, OPEN), origin: { kind: 'human' } }, reply('r', OPEN)]),
  'a reminder in a line of the person': (chat, shut) => chat.write([prompt('one', shut), { ...blocks('go on', `<system-reminder>${MARK}</system-reminder>`), origin: { kind: 'human' } }, reply('r', OPEN)]),
  'what the client adds to a line of the person': async (chat, shut) => {
    const tags = ['task-notification', 'system-reminder', 'teammate-message', 'local-command-caveat', 'local-command-stdout', 'local-command-stderr', 'bash-stdout', 'bash-stderr', 'user-prompt-submit-hook']
    await chat.write([prompt('one', shut), ...tags.map((tag) => ({ ...blocks('go on', `text <${tag} id="1">${MARK}</${tag}>`), origin: { kind: 'human' } })), reply('r', OPEN)])
  },
  'another block in a line of the person': (chat, shut) => {
    const both = { ...blocks('go on'), origin: { kind: 'human' } }
    both.message.content.push(/** @type {any} */ ({ type: 'error', message: MARK }))
    return chat.write([prompt('one', shut), both, reply('r', OPEN)])
  },
  'a chat whose first line names the one it was copied from': async (chat, shut) => {
    await fs.writeFile(path.join(chat.homeDir, '.claude', 'projects', 'repo', 'renamed.jsonl'), JSON.stringify({ forkedFrom: { sessionId: 'another' }, sessionId: SESSION, uuid: 'copied', timestamp: at(0), ...prompt('one', shut) }) + '\n')
    await chat.write([prompt('two', OPEN), notice(MARK), reply('r', OPEN)])
  },
  'a long first line in a file with another name': async (chat, shut) => {
    await chat.file('repo/renamed.jsonl', [{ long: 'x'.repeat(200_000), ...prompt('one', shut), sessionId: SESSION }])
    await chat.write([prompt('two', OPEN), notice(MARK), reply('r', OPEN)])
  },
  'a chat that went on under a new id': async (chat, shut) => {
    await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', shut)])
    await chat.write([{ ...prompt('one', OPEN), sessionId: 'before' }, call('ag', OPEN, 'Agent'), result('ag', OPEN, MARK), reply('r', OPEN)])
  },
  'the task of a subagent in such a chat': async (chat, shut) => {
    await chat.write([{ ...prompt('one', OPEN), sessionId: 'before' }, call('ag', shut, 'Agent'), result('ag', shut), reply('ok', shut)])
    await chat.agent('a1', 'ag', [prompt(MARK, OPEN), reply('work', OPEN)])
  },
  'a notice beside the result of a command': (chat, shut) => {
    const both = result('x', OPEN)
    both.message.content.push(/** @type {any} */ ({ type: 'text', text: `<task-notification>${MARK}</task-notification>` }))
    return chat.write([prompt('one', shut), call('x', OPEN), both, reply('r', OPEN)])
  },
  'a line without a mark, by a client that sets them': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), version: '2.1.241' }, reply('r', OPEN)]),
  'the same line without an id of its own': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), version: '2.1.241', uuid: undefined }, reply('r', OPEN)]),
  'a subagent line that names no subagent': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), isSidechain: true }, reply('r', OPEN)]),
  'a line the client marks as its own, and as typed': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), isMeta: true, promptSource: 'typed' }, reply('r', OPEN)]),
  'the file of a background task, read as a file': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Read', 'msg-f', { file_path: '/tmp/x/tasks/b1.output' }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'the file of a background task, read by a command': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Bash', 'msg-f', { command: 'tail -5 /tmp/x/tasks/b1.output | cat' }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'the file of a background task, found by a search': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Grep', 'msg-f', { path: '/tmp/x', glob: 'tasks/*.output', pattern: 'a' }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'the file of a background task, found by a search in its directory': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Grep', 'msg-f', { path: '/tmp/x/tasks/', pattern: 'a' }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'the same by a path without a directory before it': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Grep', 'msg-f', { path: 'tasks', pattern: 'a' }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'the same from its own directory': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Bash', 'msg-f', { command: 'cd /tmp/x/tasks && cat b1.output' }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'a long result that was saved to a file, read later': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Read', 'msg-f', { file_path: `/home/u/.claude/projects/p/${SESSION}/tool-results/b1.txt` }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'the same with a command': (chat, shut) => chat.write([
    prompt('one', shut), call('f', OPEN, 'Bash', 'msg-f', { command: `head -50 /home/u/.claude/projects/p/${SESSION}/tool-results/b1.txt` }), result('f', OPEN, MARK), reply('r', OPEN),
  ]),
  'a visit that only a line without a message names': (chat, shut) => chat.write([
    { type: 'note', uuid: undefined, cwd: shut }, prompt('two', OPEN), notice(MARK), reply('r', OPEN),
  ]),
  'such a visit in the transcript of a subagent': async (chat, shut) => {
    await chat.agent('a1', 'ag', [{ type: 'note', uuid: undefined, cwd: shut }, reply('work', OPEN)])
    await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN, MARK), reply('r', OPEN)])
  },
  'a new tool that names a task': (chat, shut) => chat.write([
    prompt('one', shut), call('b', OPEN), { ...result('b', OPEN), toolUseResult: { backgroundTaskId: 'b1' } }, reply('ok', OPEN),
    call('n', OPEN, 'NewTool', 'msg-n', { task_id: 'b1' }), result('n', OPEN, MARK), reply('r', OPEN),
  ]),
  'the task in a transcript beside the chat': async (chat, shut) => {
    await chat.write([call('ag', shut, 'Task'), result('ag', shut), reply('ok', shut)])
    await chat.file('repo/agent-a1.jsonl', [{ ...prompt(MARK, OPEN), agentId: 'a1', isSidechain: true }, { ...reply('work', OPEN), agentId: 'a1', isSidechain: true }])
  },
  'the answer of a subagent with a transcript beside the chat': async (chat, shut) => {
    await chat.file('repo/agent-a1.jsonl', [{ ...prompt('task', OPEN), agentId: 'a1', isSidechain: true }, { ...reply('work', shut), agentId: 'a1', isSidechain: true }])
    await chat.write([call('ag', OPEN, 'Task'), result('ag', OPEN, MARK), reply('ok', OPEN)])
  },
  'the name in a file of the chat with another name': async (chat, shut) => {
    await chat.write([prompt('one', shut), reply('two', shut)])
    await chat.file('repo/another.jsonl', [{ type: 'ai-title', aiTitle: MARK }, { ...reply('three', OPEN), timestamp: at(10) }])
  },
  'the task of a fork, which repeats its own call': async (chat, shut) => {
    await chat.write([call('ag', shut, 'Agent'), result('ag', shut), reply('ok', shut)])
    await chat.agent('a1', 'ag', [call('ag', OPEN, 'Agent'), blocks(MARK), reply('work', OPEN)])
  },
  'a line of the client before the visit': (chat, shut) => chat.write([prompt(`<system-reminder>${MARK}</system-reminder>`, OPEN), prompt('one', shut), reply('r', OPEN)]),
  'a line that says the client wrote it': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), isMeta: true }, reply('r', OPEN)]),
  'a tool nobody knows': (chat, shut) => chat.write([prompt('one', shut), call('n', OPEN, 'NewTool'), result('n', OPEN, MARK), reply('r', OPEN)]),
  'an origin nobody knows': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), origin: { kind: 'new' } }, reply('r', OPEN)]),
  'a source nobody knows': (chat, shut) => chat.write([prompt('one', shut), { ...prompt(MARK, OPEN), promptSource: 'new' }, reply('r', OPEN)]),
  'a visit that only the hook saw': async (chat, shut) => {
    await chat.hook(shut, { ts: at(1) })
    await chat.write([prompt('one', OPEN), reply('two', OPEN), call('n', OPEN, 'NewTool'), result('n', OPEN, MARK), reply('r', OPEN)])
  },
  'a tag nobody knows': (chat, shut) => chat.write([prompt('one', shut), prompt(`<new-kind>${MARK}</new-kind>`, OPEN), reply('r', OPEN)]),
  'a block nobody knows': (chat, shut) => chat.write([prompt('one', shut), { type: 'user', cwd: OPEN, message: { role: 'user', content: [{ type: 'text', text: MARK }, { type: 'new_block' }] } }, reply('r', OPEN)]),
}
for (const [name, write] of Object.entries(CARRIED)) {
  test(`text from a closed folder stays there: ${name}`, async () => {
    for (const shut of [LOCAL, IGNORED]) {
      await withChat(async (chat) => {
        await chat.hook(OPEN)
        await write(chat, shut)
        await chat.import()
        assert.deepEqual([...new Set(chat.rows.filter((row) => JSON.stringify(row).includes(MARK)).map((row) => row.cwd))], shut === LOCAL ? [LOCAL] : [])
        assert.ok(chat.rows.some((row) => row.cwd === OPEN), 'and the open lines stay')
      })
    }
  })
}

test('a summary that opens the only file of a chat is left out, and the name', () => withChat(async (chat) => {
  await chat.hook(OPEN)
  for (const before of [[], [{ ...prompt('<local-command-caveat>text</local-command-caveat>', OPEN), isMeta: true }]]) {
    await chat.write([...before, summary('summary', OPEN), notice('<task-id>b1</task-id>'), prompt('two', OPEN), title])
    const rows = await chat.import({ fresh: true })
    assert.deepEqual(rows.filter((row) => !row.startsWith('<')), ['two@/work/open'])
    assert.equal(rows.length, 2 + before.length)
  }
  await chat.write([prompt('one', OPEN), summary('summary', OPEN), title])
  assert.equal((await chat.import({ fresh: true })).length, 3, 'one that does not')
  await chat.write([summary('summary', OPEN), prompt('two', OPEN)])
  await chat.file('repo/agent-a1.jsonl', [{ ...reply('work', OPEN), agentId: 'a1', isSidechain: true }])
  assert.deepEqual((await chat.import({ fresh: true })).sort(), ['two@/work/open', 'work@/work/open'], 'a subagent beside it is no other file of the chat')
}))

test('a summary that opens a second file of a chat also goes by the records', () => withChat(async (chat) => {
  await chat.hook(IGNORED)
  await chat.hook(OPEN)
  await chat.write([prompt('one', OPEN)])
  await chat.file(`other/${SESSION}.jsonl`, [summary('summary', OPEN), reply('two', OPEN)])
  assert.deepEqual((await chat.import()).sort(), ['one@/work/open', 'two@/work/open'])
}))

test('a visit that only the hook saw closes the chat for a line that can repeat it, and for no other', () => withChat(async (chat) => {
  const other = (/** @type {string} */ text) => ({ ...prompt(text, OPEN), isMeta: true })
  await chat.hook(IGNORED)
  await chat.hook(OPEN)
  await chat.write([other('early'), prompt('one', OPEN), other('late'), call('a', OPEN, 'Read'), result('a', OPEN), title])
  assert.deepEqual(await chat.import(), ['one', 'call a', 'result a'].map((text) => `${text}@/work/open`))
}))

test('after a visit the lines on the list stay, by name', () => withChat(async (chat) => {
  const kept = ['Bash', 'Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Grep', 'Glob', 'AskUserQuestion', 'WebSearch', 'WebFetch', 'TodoWrite']
  const typed = [
    prompt('typed', OPEN), blocks('two', 'blocks'), prompt('<pasted_content id="1">text</pasted_content>', OPEN), prompt('<command-name>/x</command-name>', OPEN),
    prompt('<command-message>x</command-message>', OPEN), prompt('<bash-input>ls</bash-input>', OPEN), { ...prompt('<b>marked</b>', OPEN), origin: { kind: 'human' } },
    { ...prompt('no version', OPEN) }, { ...prompt('old', OPEN), version: '2.1.240' }, { ...prompt('new', OPEN), version: '2.2.0', origin: { kind: 'human' } },
    ...['typed', 'queued', 'suggestion_accepted', 'sdk'].map((promptSource) => ({ ...prompt('<b>marked</b>', OPEN), promptSource })),
  ]
  await chat.write([prompt('visit', IGNORED), ...typed, ...[...kept, 'NewTool'].flatMap((name) => [call(name, OPEN, name), result(name, OPEN)]), reply('r', OPEN)])
  await chat.import()
  assert.equal(chat.rows.filter((row) => row.role === 'user' && row.part_type === 'text').length, typed.length + 1, 'two blocks are two parts')
  assert.deepEqual(chat.rows.filter((row) => row.part_type === 'tool_result').map((row) => row.tool_call_id), kept)
}))

test('what is stored before a visit stays, and what comes after it goes by the whole chat', () => withChat(async (chat) => {
  const lines = [prompt('one', OPEN), notice('<task-id>x</task-id>')]
  await chat.write(lines)
  assert.equal((await chat.import()).length, 2)
  await chat.write([...lines, prompt('visit', IGNORED), prompt('two', OPEN), notice('<task-id>y</task-id>')])
  assert.deepEqual(await chat.import(), ['two@/work/open'])
  assert.equal(chat.rows.length, 3)
}, { readable: true }))

test('a subagent that begins and ends while the import runs is seen', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN)])
  let once = true
  chat.meanwhile = async () => {
    if (!once) return
    once = false
    await chat.agent('a1', 'ag', [reply('work', IGNORED)])
    await chat.write([prompt('one', OPEN), call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('r', OPEN)])
  }
  assert.deepEqual(await chat.import(), ['one@/work/open', 'call ag@/work/open', 'r@/work/open'])
}))

test('so is one whose answer stands in a second file of the chat', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN)])
  await chat.file(`zz/${SESSION}.jsonl`, [reply('two', OPEN)])
  let files = 0
  chat.meanwhile = async () => {
    if (++files !== 2) return
    await chat.file(`zz/${SESSION}/subagents/agent-a1.jsonl`, [reply('work', IGNORED)])
    await chat.file(`zz/${SESSION}.jsonl`, [call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('two', OPEN)])
  }
  assert.deepEqual(await chat.import(), ['one@/work/open', 'call ag@/work/open', 'two@/work/open'])
}))

test('a chat that goes on while its subagents are read is looked at again', () => withChat(async (chat) => {
  const lines = [prompt('one', OPEN), call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('ok', OPEN)]
  await chat.write(lines)
  await chat.agent('a1', 'ag', [reply('work', OPEN)])
  let files = 0
  chat.meanwhile = async () => {
    if (++files !== 2) return
    await chat.write([...lines, call('sm', IGNORED, 'SendMessage')])
    await chat.agent('a1', 'ag', [reply('work', OPEN), prompt('a message from there', OPEN), reply('more', OPEN)])
  }
  assert.deepEqual((await chat.import()).filter((row) => /work@|message|more/.test(row)), ['work@/work/open', 'more@/work/open'])
}))

test('while a transcript of a chat cannot be read, what it could judge is held back', { skip: READS_ALL }, () => withChat(async (chat) => {
  await chat.agent('a1', 'ag', [reply('work', OPEN)])
  await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('r', OPEN)])
  await chat.lock('a1', 0o000)
  await chat.agent('a2', undefined, [prompt('task', OPEN), reply('other work', OPEN)])
  assert.deepEqual((await chat.import()).sort(), ['call ag@/work/open', 'other work@/work/open', 'r@/work/open'])
  assert.equal(chat.warned('transcript_read_failed'), 1, 'said once, for the chat and for the file itself')
  assert.deepEqual(await chat.import(), [])
  assert.match(await chat.backfill(), /note: Some Claude messages were held back\. Make this readable, then run the import again: \S/)
  await chat.lock('a1', 0o600)
  assert.deepEqual(await chat.import(), ['work@/work/open'], 'the file itself is tried at every import')
  assert.deepEqual((await chat.import({ fresh: true })).sort(), ['result ag@/work/open', 'task@/work/open'], 'and the rest comes when the daemon starts again')
}, { readable: true }))

test('so is it while the directory of its subagents cannot be listed', { skip: READS_ALL }, () => withChat(async (chat) => {
  await chat.agent('a1', 'ag', [reply('work', IGNORED)])
  await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('r', OPEN)])
  const dir = path.join(chat.homeDir, '.claude', 'projects', 'repo', SESSION, 'subagents')
  await fs.chmod(dir, 0o000)
  assert.deepEqual(await chat.import(), ['call ag@/work/open', 'r@/work/open'])
  await fs.chmod(dir, 0o700)
  assert.deepEqual(await chat.import({ fresh: true }), [], 'it names a closed folder')
  await chat.agent('a1', 'ag', [reply('work', OPEN)])
  await fs.chmod(dir, 0o000)
  await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('r', OPEN), reply('s', OPEN)])
  assert.deepEqual(await chat.import(), ['s@/work/open'])
  await fs.chmod(dir, 0o700)
  assert.deepEqual((await chat.import({ fresh: true })).sort(), ['result ag@/work/open', 'work@/work/open'])
}, { readable: true }))

test('so is it for a subagent that goes on beside a directory that cannot be listed', { skip: READS_ALL }, () => withChat(async (chat) => {
  await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('r', OPEN)])
  await chat.agent('a1', 'ag', [reply('work', OPEN)])
  await chat.file(`repo/${SESSION}/subagents/workflows/wf_1/agent-w1.jsonl`, [{ ...reply('elsewhere', IGNORED), agentId: 'w1' }])
  await chat.import()
  const dir = path.join(chat.homeDir, '.claude', 'projects', 'repo', SESSION, 'subagents', 'workflows')
  await fs.chmod(dir, 0o000)
  await chat.agent('a1', 'ag', [reply('work', OPEN), prompt('a message', OPEN), reply('more', OPEN)])
  assert.deepEqual(await chat.import(), ['work@/work/open', 'more@/work/open'])
  await fs.chmod(dir, 0o700)
}))

test('a subagent that goes on is judged by the folders it names now', () => withChat(async (chat) => {
  await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', OPEN)])
  await chat.write([call('ag', OPEN, 'Agent'), result('ag', OPEN), reply('ok', OPEN)])
  let files = 0
  chat.meanwhile = async () => {
    if (++files === 2) await chat.agent('a1', 'ag', [prompt('task', OPEN), { type: 'note', uuid: undefined, cwd: IGNORED }, prompt('a message', OPEN), reply('more', OPEN)])
  }
  assert.deepEqual((await chat.import()).filter((row) => /task|message|more/.test(row)), ['more@/work/open'])
}))

test('a transcript with two ids still belongs to its name when only a subagent goes on', () => withChat(async (chat) => {
  await chat.write([{ ...prompt('one', OPEN), sessionId: 'before' }, call('ag', IGNORED, 'Agent'), result('ag', IGNORED), reply('ok', IGNORED)])
  await chat.agent('a1', 'ag', [reply('work', OPEN)])
  await chat.import()
  await chat.agent('a1', 'ag', [reply('work', OPEN), prompt('a message from there', OPEN), reply('more', OPEN)])
  assert.deepEqual(await chat.import(), ['work@/work/open', 'more@/work/open'])
}))

test('a home below a directory named subagents changes nothing', async (t) => {
  const inside = 'subagents/home'
  await t.test('what lies beside the home is not looked at, and a closed chat does not close an open one', () => withChat(async (chat) => {
    const container = '../../Library/Application Support/Claude/local-agent-mode-sessions/a/1/local_x/.claude/projects/repo'
    await fs.writeFile(path.join(chat.homeDir, '..', 'unrelated.jsonl'), JSON.stringify({ cwd: '/work/unrelated' }) + '\n')
    await chat.write([prompt('one', OPEN), notice('<task-id>x</task-id>')])
    await chat.file(`${container}/desktop.jsonl`, [{ ...prompt('of the app', OTHER), sessionId: 'desktop' }])
    assert.equal((await chat.import()).length, 2)
    assert.deepEqual([...new Set(chat.asked)].sort(), [OPEN, OTHER])
    await chat.file('repo/closed.jsonl', [prompt('two', IGNORED), notice('<task-id>y</task-id>')].map((line) => ({ ...line, sessionId: 'closed' })))
    assert.equal((await chat.import({ fresh: true })).length, 2)
  }, { inside }))
  await t.test('a second transcript of the chat is not one of a subagent', () => withChat(async (chat) => {
    await chat.file('repo/earlier.jsonl', [prompt('before', OPEN)])
    await chat.write([summary('sum', OPEN), prompt('one', OPEN)])
    assert.deepEqual(await chat.import(), ['before@/work/open', 'sum@/work/open', 'one@/work/open'])
  }, { inside }))
  await t.test('a transcript belongs to the chat of its name, and a subagent to its chat', () => withChat(async (chat) => {
    await chat.write([{ ...prompt('one', OPEN), sessionId: 'before' }, prompt('two', IGNORED), notice('<task-id>x</task-id>')])
    await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', OPEN)])
    await chat.import()
    await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', OPEN), prompt('a message', OPEN), reply('more', OPEN)])
    assert.deepEqual(await chat.import(), ['work@/work/open', 'more@/work/open'])
  }, { inside }))
  await t.test('the folder of a subagent closes its chat', () => withChat(async (chat) => {
    await chat.write([prompt('one', OPEN), notice('<task-id>x</task-id>')])
    await chat.agent('a1', 'ag', [reply('work', IGNORED)])
    assert.deepEqual(await chat.import(), ['one@/work/open'])
  }, { inside }))
})

test('the records of another chat do not close this one', () => withChat(async (chat) => {
  await chat.hook(OPEN)
  await chat.hook(IGNORED, /** @type {any} */ ({ session_id: 'another' }))
  await chat.write([prompt('one', OPEN), notice('<task-id>x</task-id>'), title])
  assert.equal((await chat.import()).length, 3)
}))

test('a file that another chat takes over is asked again which one it belongs to', () => withChat(async (chat) => {
  const lines = [prompt('one', OPEN), notice('<task-id>x</task-id>')]
  const other = (/** @type {string} */ sessionId, /** @type {string} */ cwd, count = 1) => chat.file('repo/renamed.jsonl', Array.from({ length: count }, (_, i) => ({ ...prompt(`other ${i}`, cwd), sessionId })))
  await other('another', OPEN, 1)
  await chat.write(lines)
  assert.equal((await chat.import()).length, 3)
  await other('another', OPEN, 9)
  assert.equal((await chat.import()).length, 9, 'it grows')
  await other(SESSION, IGNORED, 4)
  await chat.write([...lines, prompt('two', OPEN)])
  assert.deepEqual(await chat.import(), ['one@/work/open', 'two@/work/open'])
}))

test('while the records of the hook cannot be read, what they could judge is held back', { skip: READS_ALL }, () => withChat(async (chat) => {
  const lines = [prompt('one', OPEN), prompt('no folder'), notice('<task-id>x</task-id>'), call('a', OPEN), result('a', OPEN), reply('r', OPEN), title]
  const now = ['one@/work/open', 'call a@/work/open', 'result a@/work/open', 'r@/work/open']
  await chat.write(lines)
  assert.equal((await chat.import({ fresh: true })).length, 7, 'a file that is not there holds nothing back')
  chat.rows.length = 0

  await chat.breakRecords(true)
  assert.deepEqual(await chat.import({ fresh: true }), now, 'broken from the start')
  assert.equal(chat.warned('session_context_read_failed'), 1, 'said once an import')
  assert.deepEqual(await chat.import(), [], 'and the transcript is not read again')
  await chat.write([...lines, prompt('two', OPEN)])
  assert.deepEqual(await chat.import(), ['two@/work/open'])
  assert.match(await chat.backfill(), /note: Some Claude messages were held back\. Make this readable, then run the import again: \S/)

  await chat.breakRecords(false)
  await chat.write([...lines, prompt('two', OPEN), prompt('three', OPEN)])
  assert.equal((await chat.import()).length, 4, 'the next line brings the line without a folder, the notice and the name')
  assert.doesNotMatch(await chat.backfill(), /held back/)
}, { readable: true }))

test('records that name a closed folder when they can be read again judge what was held back', { skip: READS_ALL }, () => withChat(async (chat) => {
  await chat.hook(IGNORED)
  await chat.write([prompt('one', OPEN), notice('<task-id>x</task-id>'), title])
  await chat.breakRecords(true)
  assert.deepEqual(await chat.import(), ['one@/work/open'])
  await chat.breakRecords(false)
  assert.deepEqual(await chat.import({ fresh: true }), [])
}, { readable: true }))

test('records that were read only in part hold back what they could judge', (t) => withChat(async (chat) => {
  await chat.hook(IGNORED)
  await chat.write([prompt('one', OPEN), notice('<task-id>x</task-id>'), title])
  const { open } = fs
  t.mock.method(fs, 'open', async (/** @type {Parameters<typeof open>} */ ...args) => {
    const file = await open(...args)
    if (!String(args[0]).endsWith('session-context.jsonl')) return file
    return {
      stat: async () => ({ size: (await file.stat()).size + 1 }),
      read: (/** @type {[Buffer, number, number, number]} */ ...at) => file.read(...at),
      close: () => file.close(),
    }
  })
  assert.deepEqual(await chat.import(), ['one@/work/open'])
  assert.equal(chat.warned('session_context_read_failed'), 1)
}))

test('records that break while the import runs hold back from then on', { skip: READS_ALL }, () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN), notice('<task-id>x</task-id>')])
  await chat.file('repo/zz.jsonl', [prompt('two', OPEN), notice('<task-id>y</task-id>')].map((line) => ({ ...line, sessionId: 'zz' })))
  let files = 0
  chat.meanwhile = async () => { if (++files === 2) await chat.breakRecords(true) }
  assert.equal((await chat.import()).length, 3, 'the second chat keeps its notice back')
  await chat.breakRecords(false)
  assert.equal((await chat.import({ fresh: true })).length, 1)
}, { readable: true }))

test('a folder that waits for an answer closes the chat, and the answer brings it back', () => withChat(async (chat) => {
  const stateDir = path.join(chat.homeDir, 'state')
  const answered = (/** @type {string[]} */ ...folders) => writeLocalOnlyEntries({ stateDir, entries: folders.map((dir) => ({ dir, class: /** @type {const} */ ('full') })) })
  await answered(OPEN)
  await writeFolderAskMode({ stateDir, mode: 'ask' })
  await chat.write([prompt('one', OPEN), prompt('two', OTHER), notice('<task-id>x</task-id>'), prompt('three', OPEN)])
  assert.deepEqual(await chat.import(), ['one@/work/open', 'three@/work/open'])
  await answered(OPEN, OTHER)
  assert.deepEqual(await chat.import(), [], 'the scheduled import does not look at a file that did not change')
  assert.equal((await chat.import({ folder: OTHER, since: at(-1), fresh: true })).length, 2, 'the import that the answer starts brings the rest')
}, { readable: true, ask: true }))

test('a chat that names no closed folder loses nothing', () => withChat(async (chat) => {
  await chat.hook(OPEN)
  await chat.agent('a1', 'ag', [prompt('task', OPEN), reply('work', OTHER), prompt('a message', OPEN), summary('sum', OPEN), reply('more', OPEN)])
  await chat.agent('a2', 'empty', [])
  const lines = [
    prompt('typed', OPEN), { ...prompt('of a skill', OPEN), isMeta: true }, prompt('<bash-stdout>out</bash-stdout>', OTHER), prompt('<new-kind>text</new-kind>', OPEN),
    call('ag', OPEN, 'Agent'), result('ag', OTHER), call('refused', OPEN, 'Agent'), { ...result('refused', OPEN), toolUseResult: 'Error: refused' },
    call('empty', OPEN, 'Agent'), result('empty', OPEN), call('gone', OPEN, 'Task'), { ...result('gone', OPEN), toolUseResult: { agentId: 'a9' } }, reply('r1', OPEN),
    notice('<task-id>a1</task-id>'), notice('<task-id>a9</task-id>'), notice('<task-id>nobody</task-id>'), prompt('<teammate-message>text</teammate-message>', OPEN),
    call('w', OPEN, 'Workflow'), result('w', OPEN), reply('r2', OTHER), notice('<task-id>wf1</task-id>\n<result>answer</result>'),
    call('b', OPEN), { ...result('b', OPEN), toolUseResult: { backgroundTaskId: 'b1' } }, reply('r3', OPEN), notice('<task-id>b1</task-id>'),
    call('t', OTHER, 'TaskOutput', 'msg-t', { task_id: 'b1' }), result('t', OTHER), reply('r4', OPEN), call('n', OPEN, 'NewTool'), result('n', OTHER), reply('r5', OPEN),
    call('s', OPEN), result('s', OPEN), summary('sum', OPEN), reply('r6', OTHER), title,
  ]
  await chat.write(lines)
  await chat.import()
  const rows = chat.rows.filter((row) => !row.agent_id)
  assert.deepEqual(rows.filter((row) => !named(row)).map((row) => `${row.message_id}@${row.cwd}`), lines.slice(0, -1).map((line, i) => `line-${i + 1}@${line.cwd}`))
  assert.equal(rows.filter(named).length, 1)
  assert.deepEqual(chat.rows.filter((row) => row.agent_id).map(shown), ['task@/work/open', 'work@/work/other', 'a message@/work/open', 'sum@/work/open', 'more@/work/open'])
}))

test('an import window does not hide the folder a line belongs to', () => withChat(async (chat) => {
  await chat.write([prompt('one', IGNORED), prompt('two'), summary('summary', OPEN), prompt('three', OPEN)])
  assert.deepEqual(await chat.import({ since: at(1) }), ['three@/work/open'])
  await chat.write([prompt('visit', IGNORED), call('a', OPEN, 'Read'), result('a', OPEN)])
  assert.deepEqual(await chat.import({ since: at(2) }), ['result a@/work/open'], 'nor the call of a result')
}))

test('a folder-limited import takes a chat whole, each line by its own folder', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN), prompt('two', IGNORED), prompt('three', OTHER)])
  assert.deepEqual(await chat.import({ folder: OTHER, since: at(-1) }), ['one@/work/open', 'three@/work/other'])
  assert.deepEqual(await chat.import({ folder: IGNORED, since: at(-1) }), [])
  assert.deepEqual(await chat.import({ folder: '/work/elsewhere', since: at(-1) }), [])
}))

test('a line keeps its place in the chat when lines before it are left out', () => withChat(async (chat) => {
  await chat.write([prompt('one', OPEN), prompt('two', IGNORED), prompt('three', IGNORED), prompt('four', OPEN)])
  await chat.import()
  assert.deepEqual(chat.rows.map((row) => row.message_index), [0, 3])
}))

test('the repository columns speak only of the folder they were taken in', () => withChat(async (chat) => {
  await chat.write([prompt('one', OTHER), prompt('two', `${OPEN}/checkout`), prompt('three', OPEN)])
  await chat.hook(OPEN, { git_branch: 'main', git_remote: 'remote-of-open', repo_root: OPEN })
  await chat.import()
  assert.deepEqual(chat.rows.map((row) => [row.cwd, row.git_remote ?? null, row.git_branch ?? null]), [
    [OTHER, null, null], [`${OPEN}/checkout`, null, null], [OPEN, 'remote-of-open', 'main'],
  ])

  // The newest record names a folder the stored lines do not come from.
  const before = chat.rows.length
  await chat.hook(IGNORED, { git_branch: 'secret', git_remote: 'remote-of-ignored', repo_root: IGNORED })
  await chat.import({ fresh: true })
  assert.deepEqual(chat.rows.slice(before).map((row) => [row.cwd, row.git_remote ?? null, row.git_branch ?? null]), [
    [OTHER, null, null], [`${OPEN}/checkout`, null, null], [OPEN, 'derived:/work/open', null],
  ])
}))

test('a line in another folder of the same checkout keeps the repository, one in a checkout inside it does not', () => withChat(async (chat) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-line-repo-'))
  try {
    const [src, inner, gone, beside] = [path.join(root, 'src'), path.join(root, 'inner', 'src'), path.join(root, 'gone'), `${root}-beside`]
    for (const dir of [path.join(root, '.git'), src, inner]) await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(root, 'inner', '.git'), 'gitdir: elsewhere\n')
    const git = { git_branch: 'main', git_remote: 'remote', head_sha: 'head', repo_root: root }
    const known = async (/** @type {string[]} */ ...folders) => {
      const before = chat.rows.length
      await chat.write(folders.map((cwd, i) => prompt(`p${i}`, cwd)))
      await chat.import({ fresh: true })
      return chat.rows.slice(before).map((row) => [row.git_branch, row.git_remote, row.head_sha, row.repo_root].map((v) => v ?? 'null').join(' '))
    }
    await chat.hook(root, git)
    const [all, none] = [`main remote head ${root}`, 'null null null null']
    assert.deepEqual(await known(src, inner, gone, beside, root), [all, none, none, none, all])
    assert.deepEqual(await known(root, inner, src), [all, none, all], 'the newest line is in another folder than the record')
    assert.deepEqual(await known(src, inner), [none, `null derived:${inner} null ${inner}`], 'the newest line is in the inner checkout')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}))

test('a checkout inside the repository of the record is looked up itself', () => withChat(async (chat) => {
  await chat.write([prompt('one', `${OPEN}/checkout`)])
  await chat.hook(OPEN, { git_branch: 'main', git_remote: 'remote-of-open', head_sha: 'head-of-open', repo_root: OPEN })
  await chat.import()
  const [{ git_remote, git_branch, head_sha, repo_root }] = chat.rows
  assert.deepEqual([git_remote, git_branch ?? null, head_sha ?? null, repo_root], [`derived:${OPEN}/checkout`, null, null, `${OPEN}/checkout`])
}))

test('the policy is asked once a folder, not once a line', () => withChat(async (chat) => {
  await chat.write(Array.from({ length: 200 }, (_, i) => prompt(`p${i}`, i % 2 ? OPEN : IGNORED)))
  await chat.import()
  assert.deepEqual(chat.asked.sort(), [IGNORED, OPEN])
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** @param {string} text @param {string} [cwd] */
const prompt = (text, cwd) => ({ type: 'user', cwd, message: { role: 'user', content: text } })
/** @param {string} text @param {string} [cwd] */
const reply = (text, cwd) => ({ type: 'assistant', cwd, message: { role: 'assistant', id: `msg-${text}`, content: [{ type: 'text', text }] } })
/** @param {string} id @param {string} [cwd] @param {string} [name] @param {string} [messageId] @param {Record<string, unknown>} [input] */
const call = (id, cwd, name = 'Bash', messageId = `msg-${id}`, input = {}) => ({ type: 'assistant', cwd, message: { role: 'assistant', id: messageId, content: [{ type: 'tool_use', id, name, input }] } })
/** @param {string} id @param {string} [cwd] @param {string} [content] */
const result = (id, cwd, content = 'text') => ({ type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
/** @param {string} text @param {string} [cwd] */
const summary = (text, cwd) => ({ ...prompt(text, cwd), isCompactSummary: true })
/** @param {string} text */
const notice = (text) => prompt(`<task-notification>\n${text}\n</task-notification>`, OPEN)
/** @param {...string} texts */
const blocks = (...texts) => ({ type: 'user', cwd: OPEN, message: { role: 'user', content: texts.map((text) => ({ type: 'text', text })) } })
const title = { type: 'ai-title', aiTitle: 'a name' }
/** @param {Record<string, unknown>} row */
const named = (row) => !!(/** @type {any} */ (row.attributes)?.session?.title)

/** @param {number} n the time of line n, counted from 0 */
const at = (n) => new Date(Date.UTC(2026, 4, 20, 10, 0, n)).toISOString()

/** @param {Record<string, unknown>} row */
function shown(row) {
  const what = row.part_type === 'tool_call' ? `call ${row.tool_call_id}` : row.part_type === 'tool_result' ? `result ${row.tool_call_id}` : row.content_text
  return `${what}@${row.cwd ?? 'none'}`
}

/**
 * One chat with its transcript, its hook records and the rows its imports
 * append. With `readable` storage an import sees what is stored, as in a real
 * one; without it every import shows all it would store.
 *
 * @param {(chat: {
 *   rows: Record<string, unknown>[],
 *   marks: Map<string, string>,
 *   asked: string[],
 *   homeDir: string,
 *   meanwhile?: () => Promise<void>,
 *   lock(id: string, mode: number): Promise<void>,
 *   breakRecords(broken: boolean): Promise<void>,
 *   warned(kind: string): number,
 *   backfill(): Promise<string>,
 *   write(lines: Record<string, unknown>[]): Promise<void>,
 *   agent(id: string, toolUseId: string | undefined, lines?: Record<string, unknown>[]): Promise<void>,
 *   file(name: string, lines: Record<string, unknown>[]): Promise<void>,
 *   hook(cwd: string, record?: { ts?: string, git_branch?: string, git_remote?: string, head_sha?: string, repo_root?: string }): Promise<void>,
 *   import(opts?: { fresh?: boolean, folder?: string, since?: string }): Promise<string[]>,
 * }) => Promise<void>} run
 * @param {{ readable?: boolean, ask?: boolean, inside?: string }} [opts] `ask`: the machine's own list and mode, in place of `marks`;
 *   `inside`: where the home lies in its own directory
 */
async function withChat(run, { readable, ask, inside = '' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-line-folder-'))
  const homeDir = path.join(root, inside)
  const file = path.join(homeDir, '.claude', 'projects', 'repo', `${SESSION}.jsonl`)
  const stateFile = path.join(homeDir, 'state', 'session-context.jsonl')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.mkdir(path.dirname(stateFile), { recursive: true })

  const marks = new Map([[LOCAL, 'local-only\n'], [IGNORED, 'ignore\n']].map(([dir, token]) => [path.resolve(dir, '.hypignore'), token]))
  const matcher = createUsagePolicyResolver(ask ? { localOnlyListPath: localOnlyListPath(path.join(homeDir, 'state')), ttlMs: 0 } : {
    existsSync: (p) => marks.has(path.resolve(p)),
    readFileSync: (p) => marks.get(path.resolve(p)) ?? '',
    ttlMs: 0,
  })
  /** @type {string[]} */
  const asked = []
  /** @type {Record<string, unknown>[]} */
  const rows = []
  const newProcess = () => {
    const backfills = createBackfillRegistry()
    const provider = createClaudeBackfillProvider({
      homeDir,
      stateFile,
      resolver: { ...matcher, resolve: (cwd) => { asked.push(cwd); return matcher.resolve(cwd) } },
      deriveRepo: async (cwd) => ({ git_remote: `derived:${cwd}`, repo_root: cwd }),
    })
    backfills.register({
      ...provider,
      // The files are listed by the first event, and none is read yet.
      async *run(ctx) {
        const log = { ...ctx.log, info() {}, debug() {}, error() {}, warn: (/** @type {string} */ name) => { warnings.push(name) } }
        for await (const item of provider.run({ ...ctx, log })) {
          if (item.type === 'event') await chat.meanwhile?.()
          yield item
        }
      },
    })
    const backfillMaterializers = createBackfillMaterializerRegistry()
    backfillMaterializers.register(aiGatewayBackfillMaterializer())
    return /** @type {CommandRunContext} */ (/** @type {unknown} */ ({
      env: { HYP_HOME: homeDir },
      config: {},
      stdout: { write: (/** @type {string} */ text) => { out += text; return true } },
      stderr: { write: () => true },
      backfills,
      backfillMaterializers,
      query: {
        /** @param {string} name */
        getDataset: (name) => name === 'ai_gateway_messages' ? { name, plugin: '@hypaware/ai-gateway', schema: { columns: [] } } : undefined,
        registerDataset() {},
        listDatasets: () => [],
      },
      storage: {
        cacheRoot: path.join(homeDir, 'cache'),
        /** @param {string} dataset @param {string[]} segs */
        cacheTablePath: (dataset, segs) => path.join(homeDir, 'cache', dataset, ...segs),
        /** @param {string} _table @param {unknown} _columns @param {Record<string, unknown>[]} appended */
        appendRows: async (_table, _columns, appended) => { rows.push(...appended) },
        flushTable: async () => {},
        ...readable ? {
          discoverCachePartitions: async () => rows.length === 0 ? [] : [{ dataset: 'ai_gateway_messages', partition: {}, path: 'stored', epoch: 1, rowCount: rows.length }],
          async *readRows() { yield* rows },
          async *readSpooledRows() {},
        } : {},
      },
    }))
  }
  let hooks = 0
  let out = ''
  /** @type {string[]} */
  const warnings = []
  /** @type {Parameters<typeof run>[0]} */
  const chat = {
    homeDir,
    lock: (id, mode) => fs.chmod(path.join(file.slice(0, -'.jsonl'.length), 'subagents', `agent-${id}.jsonl`), mode),
    async breakRecords(broken) {
      if (broken) await fs.appendFile(stateFile, '')
      await fs.chmod(stateFile, broken ? 0o000 : 0o600)
    },
    warned: (kind) => warnings.filter((name) => name.includes(kind)).length,
    async backfill() {
      out = ''
      assert.equal(await runBackfill(['claude'], newProcess()), 0)
      return out
    },
    rows,
    marks,
    asked,
    async write(lines) {
      await fs.writeFile(file, lines.map((line, i) => JSON.stringify({ sessionId: SESSION, uuid: `line-${i + 1}`, timestamp: at(i), ...line }) + '\n').join(''))
    },
    async agent(id, toolUseId, lines) {
      const dir = path.join(file.slice(0, -'.jsonl'.length), 'subagents')
      await fs.mkdir(dir, { recursive: true })
      if (toolUseId) await fs.writeFile(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ toolUseId }))
      if (lines) await fs.writeFile(path.join(dir, `agent-${id}.jsonl`), lines.map((line, i) => JSON.stringify({ sessionId: SESSION, agentId: id, isSidechain: true, uuid: `${id}-${i + 1}`, timestamp: at(i), ...line }) + '\n').join(''))
    },
    async file(name, lines) {
      const other = path.join(homeDir, '.claude', 'projects', name)
      await fs.mkdir(path.dirname(other), { recursive: true })
      await fs.writeFile(other, lines.map((line, i) => JSON.stringify({ sessionId: SESSION, uuid: `${path.basename(name)}-${i + 1}`, timestamp: at(i), ...line }) + '\n').join(''))
    },
    hook: (cwd, record = {}) => appendSessionContext(stateFile, /** @type {any} */ ({
      session_id: SESSION, transcript_path: file, cwd, ts: new Date(Date.UTC(2026, 4, 20, 11, 0, hooks++)).toISOString(), ...record,
    })),
    async import({ fresh, folder, since } = {}) {
      if (fresh) ctx = newProcess()
      const before = rows.length
      if (folder ?? since) assert.equal(await runBackfill(['claude', ...folder ? ['--folder', folder] : [], ...since ? ['--since', since] : []], ctx), 0)
      else assert.equal((await runBackfillProvider({ ctx, provider: 'claude', dryRun: false, sweep: true })).ok, true)
      return rows.slice(before).map(shown)
    },
  }
  let ctx = newProcess()
  try {
    await run(chat)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}
