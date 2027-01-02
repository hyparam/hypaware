// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'

import { runInsightGet, runInsightMark } from '../../src/core/cli/insight_commands.js'
import { runReportFix } from '../../src/core/cli/report_commands.js'
import { remoteTokenEnvVar } from '../../src/core/remote/credentials.js'

/** @import { TestContext } from 'node:test' */

const ID = 'hypins-qcyx22sjav'
const RUN = {
  id: 'din-0123456789abcdef', status: 'done', day: '2026-12-30', insight_id: ID, state: 'open', history: [],
  insight: { title: 'Migration run on staging', severity: 'High', people: ['Alex'], summary: 'It dropped a column.\n\nTwo people used it.', goal: 'Migrations never run\non a shared database.', next: { form: 'steps', title: 'Refuse remote hosts', where: 'scripts/migrate.js', text: '1. Read the host.' } },
}
const ANSWER = { run: RUN, time_zone: 'UTC', cause: 'The shell kept the \u001b[31mstaging address.', unknowns: ['Who set it'], evidence: [{ title: 'The drop', moments: [{ session: 's-1', at: '2026-12-30T10:04', text: 'DROP\nCOLUMN' }] }] }

/**
 * A server answering every request with one response.
 * @param {TestContext} t
 * @param {number} status
 * @param {any} json
 */
function stub(t, status, json) {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  /** @type {Array<{ url: string, method: string, body: any }>} */
  const calls = []
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    return new Response(JSON.stringify(json), { status })
  })
  return calls
}

function context(url = 'https://hyp.internal', remote = 'prod') {
  /** @type {string[]} */ const out = []
  /** @type {string[]} */ const err = []
  const ctx = /** @type {any} */ ({
    cwd: '/work', env: { HYP_HOME: '/tmp/none', [remoteTokenEnvVar(remote)]: 'tok' },
    config: { version: 2, query: { remotes: { [remote]: { url } }, default_remote: remote } },
    stdin: { isTTY: false },
    stdout: { write: (/** @type {string} */ s) => out.push(s) }, stderr: { write: (/** @type {string} */ s) => err.push(s) },
  })
  return { ctx, out, err }
}

function client() {
  /** @type {any[]} */ const launches = []
  return { launches, deps: /** @type {any} */ ({
    collectStatus: async () => ({ clients: [{ name: 'claude', attached: true }] }),
    resolveLaunchers: async () => [{ client: 'claude', label: 'Claude Code', bin: 'claude', binPath: '/bin/claude', args: ['{prompt}'] }],
    launchClient: async (/** @type {any} */ args) => { launches.push(args); return { ok: true, code: 0 } },
  }) }
}

// @ref LLP 0659#commands [tests]: what the feed's card leaves out, and nothing that drives a terminal
test('insight get prints the problem with its cause, unknowns, fix and moments', async (t) => {
  const calls = stub(t, 200, { ...ANSWER, run: { ...RUN, state: 'fixed', history: [{ state: 'fixed', by: 'dev@example.com', at: '2026-12-31T09:00:00.000Z', via: 'cli', reason: 'Landed', links: ['https://github.com/a/b/pull/1'] }] } })
  const { ctx, out } = context('https://hyp.internal/base/v1/mcp')
  assert.equal(await runInsightGet([ID], ctx), 0)
  assert.equal(calls[0].url, `https://hyp.internal/base/v1/org/daily-insights/${ID}`)
  assert.equal(out.join(''), `# Migration run on staging

${ID}  [fixed]  High severity  Alex  found 2026-12-30

It dropped a column.

Two people used it.

## Goal

Migrations never run on a shared database.

## Likely cause (a hypothesis)

The shell kept the \\u001b[31mstaging address.

## Not established

- Who set it

## Proposed fix

Refuse remote hosts

Where: scripts/migrate.js

1. Read the host.

## Evidence

- The drop
  - session s-1, 2026-12-30T10:04: DROP COLUMN

## History, oldest first

- 2026-12-31T09:00:00.000Z  fixed  by dev@example.com  via cli: Landed https://github.com/a/b/pull/1
`)
})

test('insight mark sends the state with its link and reason, and needs neither', async (t) => {
  const calls = stub(t, 200, { run: { ...RUN, state: 'fixed' } })
  const { ctx, out } = context()
  assert.equal(await runInsightMark([ID, 'fixed', '--link', 'https://github.com/a/b/pull/1', '--reason', 'Landed'], ctx), 0)
  assert.equal(calls[0].method, 'PUT')
  assert.equal(calls[0].url, `https://hyp.internal/v1/org/daily-insights/${ID}/mark`)
  assert.deepEqual(calls[0].body, { state: 'fixed', reason: 'Landed', links: ['https://github.com/a/b/pull/1'], via: 'cli' })
  assert.equal(out.join(''), `marked ${ID} [fixed]\tMigration run on staging\n  reason: Landed\n  link: https://github.com/a/b/pull/1\n`)
  const dismissals = stub(t, 200, { run: { ...RUN, state: 'dismissed' } })
  out.length = 0
  assert.equal(await runInsightMark([ID, 'dismissed'], ctx), 0)
  assert.deepEqual(dismissals[0].body, { state: 'dismissed', via: 'cli' })
  assert.equal(out.join(''), `marked ${ID} [dismissed]\tMigration run on staging\n`)
})

test('a remote registered under a path and with a query keeps both on each insight route', async (t) => {
  const calls = stub(t, 200, ANSWER)
  const { ctx } = context('https://hyp.internal/base/v1/mcp?region=eu')
  assert.equal(await runInsightGet([ID], ctx), 0)
  assert.equal(await runInsightMark([ID, 'fixed'], ctx), 0)
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
    ['GET', `https://hyp.internal/base/v1/org/daily-insights/${ID}?region=eu`],
    ['PUT', `https://hyp.internal/base/v1/org/daily-insights/${ID}/mark?region=eu`],
  ])
})

test('a wrong id, state or link is refused before a request, and a refusal says why', async (t) => {
  const calls = stub(t, 404, { error: 'unknown_insight' })
  const { ctx, err } = context()
  for (const argv of [['hyprec-qcyx22sjav', 'fixed'], [ID, 'applied'], [ID], [ID, 'fixed', '--link', 'github.com/x'], [ID, 'fixed', '--link', '']]) assert.equal(await runInsightMark(argv, ctx), 2, argv.join(' '))
  assert.equal(await runInsightGet([], ctx), 2)
  assert.equal(calls.length, 0)
  err.length = 0
  assert.equal(await runInsightGet([ID], ctx), 1)
  assert.match(err.join(''), /no insight 'hypins-qcyx22sjav' in the organization you are signed in to on 'prod', or the server is too old/)
  stub(t, 403, { error: 'forbidden' })
  assert.equal(await runInsightMark([ID, 'fixed'], ctx), 1)
  assert.match(err.join(''), /open to operators of 'prod' only/)
})

// @ref LLP 0659#fix [tests]: read it, check it, plan it, close it; a question is answered, not forced into a change
test('fix starts a client on an insight, and on one that is only a question', async (t) => {
  stub(t, 200, ANSWER)
  const { ctx } = context(), { launches, deps } = client()
  assert.equal(await runReportFix([ID, '--remote', 'prod'], ctx, deps), 0)
  assert.equal(launches[0].cwd, '/work')
  const { prompt } = launches[0]
  assert.ok(prompt.startsWith(`Run \`hyp insight get ${ID} --remote prod\` and read its output.`))
  assert.match(prompt, /check that the problem is real/)
  assert.ok(prompt.includes(`\`hyp insight mark ${ID} fixed --link <PR url> --remote prod\``))
  assert.ok(prompt.includes('"Migrations never run on a shared database."'))
  assert.match(prompt, /give the user a short plan, and wait for their go-ahead before you change or send anything/)
  // A question, and from before the server asked for goals.
  stub(t, 200, { ...ANSWER, run: { ...RUN, insight: { ...RUN.insight, goal: undefined, next: { form: 'find_out', title: 'Why?', where: '', text: '' } } } })
  assert.equal(await runReportFix([ID], ctx, deps), 0)
  assert.match(launches[1].prompt, /only a question\. Answer it/)
  assert.match(launches[1].prompt, /If the answer calls for a change, give the user a short plan and wait/)
  assert.doesNotMatch(launches[1].prompt, /The goal|proposed fix/)
})

test('fix quotes a remote whose name is not one shell word', async (t) => {
  stub(t, 200, ANSWER)
  const { ctx } = context(undefined, 'dev&qa'), { launches, deps } = client()
  assert.equal(await runReportFix([ID, '--remote', 'dev&qa'], ctx, deps), 0)
  assert.ok(launches[0].prompt.includes("`hyp sql --remote 'dev&qa'`"))
  assert.equal(launches[0].prompt.replaceAll("'dev&qa'", '').includes('dev&qa'), false, 'quoted wherever it stands')
})

test('fix refuses --org with an insight and starts nothing when it cannot be read', async (t) => {
  const calls = stub(t, 404, { error: 'unknown_insight' })
  const { ctx, err } = context(), { launches, deps } = client()
  assert.equal(await runReportFix([ID, '--org', 'acme'], ctx, deps), 2)
  assert.match(err.join(''), /--org does not apply to an insight/)
  assert.equal(calls.length, 0)
  assert.equal(await runReportFix([ID], ctx, deps), 1)
  assert.equal(launches.length, 0)
})
