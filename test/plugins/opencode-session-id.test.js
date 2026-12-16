// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'
import test from 'node:test'

import { resolveSessionIdForCli } from '../../hypaware-core/plugins-workspace/ai-gateway/src/session_command.js'

const source = await fs.readFile(new URL('../../hypaware-core/plugins-workspace/opencode/assets/hypaware.js', import.meta.url), 'utf8')

/** The OpenCode 1.x server hooks, loaded the way OpenCode loads the asset. */
async function hooks() {
  const context = vm.createContext({
    Date, process: { env: {} }, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {},
    async fetch() { return { ok: false, status: 404, body: { cancel: async () => {} } } },
  })
  vm.runInContext(source.replace('const HypAware =', 'globalThis.HypAware =').replace('server: HypAware', 'server: globalThis.HypAware').replace('export default', 'globalThis.definition ='), context)
  return context.HypAware({
    directory: '/work',
    client: { session: { async get() { return { data: {} } }, async messages() { return { data: [] } } } },
  })
}

test('the OpenCode plugin states the chat\'s session id to the shell commands OpenCode 1.x runs', async () => {
  const h = await hooks()
  /** @type {{ env: Record<string, string> }} */
  const output = { env: { KEEP: '1' } }
  await h['shell.env']({ cwd: '/work', sessionID: 'ses_parent', callID: 'call_1' }, output)
  assert.deepEqual(output.env, { KEEP: '1', OPENCODE_SESSION_ID: 'ses_parent' })

  // No id stated, or a malformed call: nothing is added and nothing throws.
  const bare = { env: {} }
  await h['shell.env']({ cwd: '/work' }, bare)
  assert.deepEqual(bare.env, {})
  await h['shell.env'](undefined, undefined)
  await h['shell.env']({ sessionID: 'ses_x' }, {})
})

test('hyp session resolves OpenCode\'s stated session id, and refuses when another client states one too', () => {
  assert.deepEqual(resolveSessionIdForCli({ env: { OPENCODE_SESSION_ID: 'ses_parent' }, cwd: '/work' }), { ok: true, sessionId: 'ses_parent', source: 'opencode_env' })
  // Stated ids are opaque: the value is passed on byte for byte, and blank is not stated.
  assert.equal(resolveSessionIdForCli({ env: { OPENCODE_SESSION_ID: '   ', PI_SESSION_ID: 'p' }, cwd: '/work' }).ok, true)
  for (const other of ['PI_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'GROK_SESSION_ID']) {
    const result = resolveSessionIdForCli({ env: { OPENCODE_SESSION_ID: 'ses_parent', [other]: 'outer', HOME: '/none' }, cwd: '/work' })
    assert.equal(result.ok, false, other)
    if (!result.ok) {
      assert.match(result.error, /OPENCODE_SESSION_ID=ses_parent/)
      assert.match(result.error, new RegExp(`${other}=outer`))
    }
  }
})
