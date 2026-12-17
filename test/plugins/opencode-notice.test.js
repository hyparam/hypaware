// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import test from 'node:test'

import { SessionIgnoreSet } from '../../src/core/control/session_ignore_store.js'
import { createStartOpenCodeSource } from '../../hypaware-core/plugins-workspace/opencode/src/listener.js'

const source = await fs.readFile(new URL('../../hypaware-core/plugins-workspace/opencode/assets/hypaware.js', import.meta.url), 'utf8')
const silent = { info() {}, warn() {}, error() {}, debug() {} }

test('OpenCode listener answers the recording notice from its own policy inputs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-opencode-notice-'))
  const policyPath = path.join(root, 'usage-policy', 'local-only.json')
  const localOnly = path.join(root, 'local-only')
  await fs.mkdir(localOnly, { recursive: true })
  await fs.mkdir(path.dirname(policyPath), { recursive: true })
  await fs.writeFile(policyPath, JSON.stringify({ version: 2, entries: [{ dir: localOnly, class: 'local-only' }] }))
  const ignoredSessions = new SessionIgnoreSet(root)
  const started = await createStartOpenCodeSource({ localOnlyListPath: policyPath, ignoredSessions })(/** @type {any} */ ({
    config: { listen_port: 0 }, storage: {}, log: silent, env: { HYP_HOME: path.join(root, 'hyp') },
  }))
  try {
    const endpoint = `http://127.0.0.1:${(await started.status?.())?.details?.listen_port}`
    const ask = async (/** @type {unknown} */ session, type = 'application/json') => {
      const response = await fetch(endpoint + '/notice', { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify({ session }) })
      return { status: response.status, body: /** @type {any} */ (await response.json()) }
    }
    assert.deepEqual((await ask({ id: 'ses_1', cwd: root })).body, { recording: null })
    await fs.mkdir(path.join(root, 'hyp'), { recursive: true })
    await fs.writeFile(path.join(root, 'hyp', 'hypaware-config.json'), JSON.stringify({ version: 2, plugins: [{ name: '@hypaware/opencode', config: { session_notice: 'on' } }] }))
    assert.match((await ask({ id: 'ses_1', cwd: root })).body.notice, /^HypAware is recording this chat on this machine only\. If this chat/)
    assert.match((await ask({ id: 'ses_1', cwd: localOnly })).body.notice, /this folder is marked local-only/)
    ignoredSessions.add('ses_2')
    const off = (await ask({ id: 'ses_2', cwd: root })).body
    assert.equal(off.recording, false)
    assert.match(off.notice, /this session is opted out/)
    // A browser page cannot send JSON without a preflight nobody grants.
    assert.equal((await ask({ id: 'ses_1', cwd: root }, 'text/plain')).status, 415)
    assert.equal((await ask({ id: 'ses_1', cwd: 'relative' })).status, 400)
  } finally { await started.stop(); await fs.rm(root, { recursive: true, force: true }) }
})

test('the OpenCode plugin toasts the notice once per top-level session and never guesses', async () => {
  /** @type {string[]} */
  const asked = []
  /** @type {any[]} */
  const toasts = []
  /** @type {() => Promise<any>} */
  let answer = async () => ({ ok: true, json: async () => ({ recording: true, label: 'HypAware: recording', notice: 'HypAware is recording this chat.' }) })
  const context = vm.createContext({
    Date, process: { env: {} }, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {},
    async fetch(/** @type {string} */ url) { asked.push(url); return answer() },
  })
  vm.runInContext(source.replace('const HypAware =', 'globalThis.HypAware =').replace('server: HypAware', 'server: globalThis.HypAware').replace('export default', 'globalThis.definition ='), context)
  const hooks = await context.HypAware({
    directory: '/work',
    client: {
      session: { async get() { return { data: {} } }, async messages() { return { data: [] } } },
      tui: { async showToast(/** @type {any} */ input) { toasts.push(input.body) } },
    },
  })
  const created = async (/** @type {Record<string, unknown>} */ info) => {
    hooks.event({ event: { type: 'session.created', properties: { info } } })
    await new Promise(resolve => setImmediate(resolve))
  }
  await created({ id: 'ses_a', directory: '/work/a' })
  await created({ id: 'ses_a', directory: '/work/a' })
  assert.equal(asked.length, 1)
  assert.match(asked[0], /\/notice$/)
  assert.deepEqual(toasts.map(t => [t.message, t.variant]), [['HypAware is recording this chat.', 'info']])

  // A subagent's session and an older listener (404) show nothing.
  await created({ id: 'ses_child', directory: '/work/a', parentID: 'ses_a' })
  answer = async () => ({ ok: false, body: { async cancel() {} } })
  await created({ id: 'ses_b', directory: '/work/b' })
  assert.equal(toasts.length, 1)

  // A failed request cannot establish whether capture stopped.
  answer = async () => { throw new Error('ECONNREFUSED') }
  await created({ id: 'ses_c' })
  assert.equal(toasts.length, 1, 'a failed request cannot confirm opt-in')
  hooks.dispose()
})

// @ref LLP 0576#interfaces [tests]: one setup receives sessions from other locations
test('OpenCode 2 looks up the session folder for an ID-only creation event', async () => {
  const notices = []
  const toasts = []
  const context = vm.createContext({
    process: { env: {} }, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {},
    async fetch(url, options) {
      notices.push(JSON.parse(options.body).session)
      return { ok: true, json: async () => ({ recording: false, notice: 'Ignored folder' }) }
    },
  })
  vm.runInContext(source.replace('export default', 'globalThis.definition ='), context)
  const close = await context.definition.setup({
    location: { directory: '/work/first' },
    session: { async get({ sessionID }) { return { id: sessionID, location: { directory: '/work/other' } } } },
    ui: { toast: { show: body => toasts.push(body.message) } },
    event: { async *subscribe() { yield { type: 'session.created', data: { sessionID: 'ses_other' } } } },
  })
  await new Promise(resolve => setImmediate(resolve))
  await close()
  assert.deepEqual(notices, [{ id: 'ses_other', cwd: '/work/other' }])
  assert.deepEqual(toasts, ['Ignored folder'])
})
