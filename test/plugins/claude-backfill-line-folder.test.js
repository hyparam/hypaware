// @ts-check

/**
 * The import judges each line of a Claude chat by its own folder. The provider
 * runs through the real backfill runner, materializer and policy matcher.
 *
 * @ref LLP 0654#rule [tests]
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
import { runBackfill } from '../../src/core/commands/backfill.js'
import { createBackfillMaterializerRegistry, createBackfillRegistry } from '../../src/core/registry/backfills.js'
import { createUsagePolicyResolver } from '../../src/core/usage-policy/index.js'

const OPEN = '/work/open'
const OTHER = '/work/other'
const LOCAL = '/work/local'
const IGNORED = '/work/ignored'
const SESSION = 'sess-folders'

/** With the mark of what the person sent. @param {string} text @param {string} [cwd] */
const prompt = (text, cwd) => ({ type: 'user', cwd, origin: { kind: 'human' }, message: { role: 'user', content: text } })
/** @param {string} text @param {string} cwd */
const reply = (text, cwd) => ({ type: 'assistant', cwd, message: { role: 'assistant', id: `msg-${text}`, content: [{ type: 'text', text }] } })
/** @param {string} id @param {string} cwd @param {string} [name] @param {string} [message] @param {Record<string, unknown>} [input] */
const call = (id, cwd, name = 'Bash', message = `msg-${id}`, input = {}) => ({ type: 'assistant', cwd, message: { role: 'assistant', id: message, content: [{ type: 'tool_use', id, name, input }] } })
/** @param {string} id @param {string} cwd */
const result = (id, cwd) => ({ type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'text' }] } })

test('each message goes by its own folder', () => withChat(async (chat) => {
  assert.deepEqual(
    await chat.import([prompt('one', OPEN), reply('two', IGNORED), prompt('three', LOCAL), prompt('four', OPEN)]),
    ['one@/work/open', 'three@/work/local', 'four@/work/open']
  )
  assert.deepEqual(chat.rows.map((row) => row.message_index), [0, 2, 3], 'and keeps its place in the chat')
}))

test('the newest folder does not decide for the chat', () => withChat(async (chat) => {
  await chat.hook(IGNORED)
  assert.deepEqual(await chat.import([prompt('one', OPEN), prompt('two', IGNORED)]), ['one@/work/open'])
  await chat.hook(OPEN)
  assert.deepEqual(await chat.import([prompt('one', IGNORED), prompt('two', OPEN)]), ['two@/work/open'])
}))

test('a line that names no folder goes by the one the hook recorded', () => withChat(async (chat) => {
  await chat.hook(IGNORED)
  assert.deepEqual(await chat.import([prompt('one'), prompt('two', OPEN)]), ['two@/work/open'])
}))

test('a result goes by the strictest folder of its call, itself and the reply', () => withChat(async (chat) => {
  for (const [called, own, replied, folder] of /** @type {const} */ ([
    [OPEN, OPEN, OPEN, OPEN], [IGNORED, OPEN, OPEN, undefined], [OPEN, IGNORED, OPEN, undefined], [OPEN, OPEN, IGNORED, undefined], [OPEN, OPEN, LOCAL, LOCAL],
  ])) {
    const rows = await chat.import([call('a', called), result('a', own), reply('r', replied)])
    assert.deepEqual(rows.filter((row) => row.startsWith('result')), folder ? [`result a@${folder}`] : [], `${called} ${own} ${replied}`)
  }
  const two = [call('a', OPEN, 'Bash', 'm'), result('a', OPEN), call('b', OPEN, 'Bash', 'm'), result('b', OPEN)]
  assert.deepEqual(await chat.import([...two, reply('r', IGNORED)]), ['call a@/work/open', 'call b@/work/open'], 'another call of the message is no reply')
  assert.deepEqual(await chat.import(two), ['call a@/work/open', 'call b@/work/open'], 'they wait for the reply')
  const read = [prompt('visit', IGNORED), call('a', OPEN, 'Read', 'm', { file_path: '/work/open/run.output' }), result('a', OPEN), reply('r', OPEN)]
  assert.deepEqual(await chat.import(read), ['call a@/work/open', 'result a@/work/open', 'r@/work/open'], 'a visit does not count for another file')
}))

for (const [name, lines] of /** @type {Array<[string, Record<string, unknown>[]]>} */ ([
  ['a summary', [{ ...prompt('text', OPEN), isCompactSummary: true }]],
  ['the notice of a background task', [{ ...prompt('text', OPEN), origin: { kind: 'task-notification' } }]],
  ['a line without a mark', [{ ...prompt('text', OPEN), origin: undefined }]],
  ['the answer of a subagent', [call('a', OPEN, 'Agent'), result('a', OPEN)]],
  ['the output of a background task', [call('a', OPEN, 'TaskOutput'), result('a', OPEN)]],
  ['the output of a background task, read from its file', [call('a', OPEN, 'Read', 'm', { file_path: '/tmp/claude/tasks/b1.output' }), result('a', OPEN)]],
  ['a long result, printed from its file', [call('a', OPEN, 'Bash', 'm', { command: 'head -5 "C:\\claude\\tool-results\\b1.txt" | cat' }), result('a', OPEN)]],
])) {
  test(`text from elsewhere goes by the strictest folder of the chat: ${name}`, () => withChat(async (chat) => {
    for (const [visited, folder] of /** @type {const} */ ([[OTHER, OPEN], [LOCAL, LOCAL], [IGNORED, undefined]])) {
      await chat.import([prompt('visit', visited), ...lines, reply('r', OPEN)])
      const row = chat.rows.find(({ message_id }) => message_id === `line-${lines.length + 1}`)
      assert.equal(row?.cwd, folder, visited)
      assert.equal(chat.rows.at(-1)?.cwd, OPEN, 'the reply keeps its own')
    }
  }))
}

test('the name of a chat goes by its strictest folder', () => withChat(async (chat) => {
  for (const [visited, folder] of /** @type {const} */ ([[OPEN, OPEN], [LOCAL, LOCAL], [IGNORED, undefined]])) {
    await chat.import([prompt('one', OPEN), prompt('two', visited), prompt('three', OPEN), { type: 'ai-title', aiTitle: 'a name' }])
    assert.equal(chat.rows.find((row) => /** @type {any} */ (row.attributes)?.session?.title)?.cwd, folder, visited)
  }
}))

test('an import window does not hide the folder a line goes by', () => withChat(async (chat) => {
  const lines = [prompt('one', IGNORED), { ...prompt('summary', OPEN), isCompactSummary: true }, prompt('three', OPEN)]
  assert.deepEqual(await chat.import(lines, ['--since', at(1)]), ['three@/work/open'])
}))

test('a folder-limited import takes a chat with a message in that folder', () => withChat(async (chat) => {
  const lines = [prompt('one', OPEN), prompt('two', IGNORED), prompt('three', OTHER)]
  assert.deepEqual(await chat.import(lines, ['--folder', OTHER]), ['one@/work/open', 'three@/work/other'])
  assert.deepEqual(await chat.import(lines, ['--folder', IGNORED]), [])
}))

test('a message has the repository of the chat only when its folder is in it', () => withChat(async (chat) => {
  await chat.hook(OPEN, { git_branch: 'main', git_remote: 'remote', head_sha: 'head', repo_root: OPEN })
  await chat.import([prompt('one', OTHER), prompt('two', `${OPEN}/src`), prompt('three', OPEN)])
  const all = ['main', 'remote', 'head', OPEN]
  assert.deepEqual(chat.rows.map((row) => [row.git_branch, row.git_remote, row.head_sha, row.repo_root]), [[undefined, undefined, undefined, undefined], all, all])
}))

test('without a hook record the repository is looked up in the first folder taken', () => withChat(async (chat) => {
  await chat.import([prompt('one', IGNORED), prompt('two', OPEN)])
  assert.deepEqual(chat.rows.map((row) => row.git_remote), [`remote of ${OPEN}`])
}))

/** @param {number} n the time of line n, counted from 0 */
const at = (n) => new Date(Date.UTC(2026, 4, 20, 10, 0, n)).toISOString()

/** @param {Record<string, unknown>} row */
function shown(row) {
  const what = row.part_type === 'tool_call' ? `call ${row.tool_call_id}` : row.part_type === 'tool_result' ? `result ${row.tool_call_id}` : row.content_text
  return `${what}@${row.cwd}`
}

/**
 * A chat in a home of its own. `rows` is what the last import stored.
 *
 * @param {(chat: {
 *   rows: Record<string, unknown>[],
 *   hook(cwd: string, git?: Record<string, string>): Promise<void>,
 *   import(lines: Record<string, unknown>[], args?: string[]): Promise<string[]>,
 * }) => Promise<void>} run
 */
async function withChat(run) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-line-folder-'))
  const file = path.join(homeDir, '.claude', 'projects', 'repo', `${SESSION}.jsonl`)
  const stateFile = path.join(homeDir, 'session-context.jsonl')
  await fs.mkdir(path.dirname(file), { recursive: true })

  const marks = new Map([[LOCAL, 'local-only\n'], [IGNORED, 'ignore\n']].map(([dir, token]) => [path.resolve(dir, '.hypignore'), token]))
  const backfills = createBackfillRegistry()
  backfills.register(createClaudeBackfillProvider({
    homeDir,
    stateFile,
    resolver: createUsagePolicyResolver({
      existsSync: (p) => marks.has(path.resolve(p)),
      readFileSync: (p) => marks.get(path.resolve(p)) ?? '',
    }),
    deriveRepo: async (cwd) => ({ git_remote: `remote of ${cwd}`, repo_root: cwd }),
  }))
  const backfillMaterializers = createBackfillMaterializerRegistry()
  backfillMaterializers.register(aiGatewayBackfillMaterializer())
  let hooks = 0
  /** @type {Parameters<typeof run>[0]} */
  const chat = {
    rows: [],
    hook: (cwd, git = {}) => appendSessionContext(stateFile, /** @type {any} */ ({ session_id: SESSION, transcript_path: file, cwd, ts: at(3600 + hooks++), ...git })),
    async import(lines, args = []) {
      chat.rows = []
      await fs.writeFile(file, lines.map((line, i) => JSON.stringify({ sessionId: SESSION, uuid: `line-${i + 1}`, timestamp: at(i), ...line }) + '\n').join(''))
      assert.equal(await runBackfill(['claude', '--since', at(-1), ...args], /** @type {CommandRunContext} */ (/** @type {unknown} */ ({
        env: { HYP_HOME: homeDir },
        config: {},
        stdout: { write: () => true },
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
          appendRows: async (_table, _columns, appended) => { chat.rows.push(...appended) },
          flushTable: async () => {},
        },
      }))), 0)
      return chat.rows.map(shown)
    },
  }
  try {
    await run(chat)
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true })
  }
}
