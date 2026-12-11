// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { classifyLoginFailure, defaultRunLogin, runWizardJoin } from '../../../../src/core/cli/wizard/join.js'
import { guardWizardOutput } from '../../../../src/core/cli/wizard/output_guard.js'
import { withSpinner } from '../../../../src/core/cli/spinner.js'
import { TracerProvider } from '../../../../src/core/observability/runtime.js'

/**
 * @import { HypAwareV2Config } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { LoginOutcomeReason } from '../../../../src/core/remote/types.js'
 */

// The wizard join phase (LLP 0135 #join, LLP 0134 #login-lane). A thin
// narration wrapper around `remoteLogin`: it classifies a failed login
// into the fork-returning taxonomy (LLP 0129 #failed-join-returns-to-fork),
// checks once for an applied org config, and locks the picker rows
// the central layer owns.
// @ref LLP 0134#login-lane [tests]:
// @ref LLP 0129#failed-join-returns-to-fork [tests]:

function makeBuf() {
  let value = ''
  return {
    /** @param {string} chunk */
    write(chunk) { value += String(chunk); return true },
    text() { return value },
  }
}

/**
 * Build a catalog stub with the two descriptor maps the classifier reads
 * (`pickerRows`/`clientRows` are `{ id: plugin }` records), mirroring the
 * shared `client-provenance.test.js` fixture.
 *
 * @param {{ pickerRows?: Record<string, string>, clientRows?: Record<string, string> }} args
 */
function catalog({ pickerRows = {}, clientRows = {} }) {
  /** @type {Map<string, { plugin: string, id: string, label: string }>} */
  const pickerDescriptors = new Map()
  for (const [id, plugin] of Object.entries(pickerRows)) {
    pickerDescriptors.set(id, { plugin, id, label: id })
  }
  /** @type {Map<string, { plugin: string, name: string, skillDir: string }>} */
  const clientDescriptors = new Map()
  for (const [name, plugin] of Object.entries(clientRows)) {
    clientDescriptors.set(name, { plugin, name, skillDir: `/${name}` })
  }
  return { pickerDescriptors, clientDescriptors }
}

/**
 * @param {string[]} plugins
 * @returns {HypAwareV2Config | null}
 */
function cfg(plugins) {
  return plugins.length > 0
    ? /** @type {any} */ ({ version: 2, plugins: plugins.map((name) => ({ name })) })
    : null
}

/**
 * @param {string[]} centralPlugins
 * @param {string[]} effectivePlugins
 */
function layered(centralPlugins, effectivePlugins) {
  return { centralConfig: cfg(centralPlugins), effective: cfg(effectivePlugins) }
}

/**
 * Base options for a join run: a fresh stdout/stderr, an empty env, and the
 * given catalog. Tests inject the login lane; config checks use injected
 * fixtures or an isolated temporary directory.
 *
 * @param {ReturnType<typeof catalog>} cat
 * @param {Partial<import('../../../../src/core/cli/wizard/types.js').RunWizardJoinOptions>} over
 */
function joinOpts(cat, over) {
  const stdout = makeBuf()
  const stderr = makeBuf()
  return /** @type {any} */ ({ stdout, stderr, env: {}, catalog: cat, ...over })
}

// --- classifyLoginFailure: the D7 taxonomy split ---

test('classifyLoginFailure: no_membership is a definitive rejection -> failed', () => {
  assert.equal(classifyLoginFailure({ reason: 'no_membership' }), 'failed')
})

test('classifyLoginFailure: org_not_permitted is a definitive rejection -> failed', () => {
  assert.equal(classifyLoginFailure({ reason: 'org_not_permitted' }), 'failed')
})

// A multi-org account is definitive *for the wizard*: its bare login can
// never pass --org, so retrying the fork's shared-collection row is futile; the fix
// is a manual `hyp remote login --org <name>` then re-entering `hyp init`.
test('classifyLoginFailure: org_selection_required (multi-org account) -> failed', () => {
  assert.equal(classifyLoginFailure({ reason: 'org_selection_required' }), 'failed')
})

// A server too old for the poll lane fails the same way on every retry until
// it is upgraded, so the fork must not re-offer the join as if it might pass.
// @ref LLP 0543#failed [tests]:
test('classifyLoginFailure: no_poll_endpoint (a stale server) -> failed', () => {
  assert.equal(classifyLoginFailure({ reason: 'no_poll_endpoint' }), 'failed')
})

test('classifyLoginFailure: retriable reasons -> abandoned', () => {
  for (const reason of /** @type {const} */ (['login_failed', 'denied', 'store_failed', 'seed_failed', 'enroll_failed'])) {
    assert.equal(classifyLoginFailure({ reason }), 'abandoned', reason)
  }
})

// The lane's prose is narration now, not a signal: a stderr that reads like a
// definitive refusal classifies on the reason it carries, not on its words.
// @ref LLP 0179#no-prose-control-flow [tests]:
test('classifyLoginFailure: the message text is not consulted', () => {
  const rejectionProse = 'hyp remote login: this account is not a member of any org on this server - ask an admin to invite you\n'
  assert.equal(
    classifyLoginFailure(/** @type {any} */ ({ reason: 'login_failed', stderr: rejectionProse })),
    'abandoned'
  )
})

test('classifyLoginFailure: a missing reason defaults to abandoned', () => {
  assert.equal(classifyLoginFailure(/** @type {any} */ ({})), 'abandoned')
})

// Every member of the login lane's vocabulary has a deliberate answer here,
// so a new reason cannot arrive and fall through `default:` unexamined: the
// map is keyed `Record<LoginOutcomeReason, ...>`, so adding a reason without
// deciding what the wizard does with it fails `npm run typecheck`.
// `daemon_incomplete` is 'enrolled': the sign-in completed, so the join lane
// never asks the classifier about it (#978).
test('classifyLoginFailure: every login outcome reason has a deliberate answer', () => {
  /** @type {Record<LoginOutcomeReason, 'failed' | 'abandoned' | 'enrolled'>} */
  const expected = {
    ok: 'abandoned',
    help: 'abandoned',
    usage: 'abandoned',
    connected_elsewhere: 'abandoned',
    no_membership: 'failed',
    org_not_permitted: 'failed',
    org_selection_required: 'failed',
    no_poll_endpoint: 'failed',
    denied: 'abandoned',
    login_failed: 'abandoned',
    store_failed: 'abandoned',
    seed_failed: 'abandoned',
    enroll_failed: 'abandoned',
    daemon_incomplete: 'enrolled',
  }
  for (const [reason, answer] of Object.entries(expected)) {
    if (answer === 'enrolled') continue
    assert.equal(classifyLoginFailure({ reason: /** @type {any} */ (reason) }), answer, reason)
  }
})

// --- runWizardJoin: the login-failure branch returns to the fork ---

test('runWizardJoin: a non-zero login exit returns the classified failure and never waits', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  let waited = false
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 1, reason: 'no_membership', stderr: 'hyp remote login: not a member\n' }),
    waitForConverge: async () => { waited = true; return { ok: true } },
  })
  const out = await runWizardJoin(opts)
  assert.deepEqual(out, { status: 'failed', detail: 'hyp remote login: not a member\n', reason: 'no_membership' })
  assert.equal(waited, false, 'must not wait for convergence after a failed login')
  assert.match(opts.stdout.text(), /Joining your team/)
})

test('runWizardJoin: a transient login failure returns abandoned', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 1, reason: 'login_failed', stderr: 'hyp remote login: request timed out\n' }),
  })
  const out = await runWizardJoin(opts)
  assert.equal(out.status, 'abandoned')
})

test('runWizardJoin: a stale server returns failed and carries its reason to the fork', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 1, reason: 'no_poll_endpoint', stderr: 'hyp remote login: this server does not support poll login yet\n' }),
  })
  const out = await runWizardJoin(opts)
  assert.equal(out.status, 'failed')
  assert.equal(out.reason, 'no_poll_endpoint')
})

/**
 * Collect the spans exported while `fn` runs, then put the global tracer
 * provider slot back (the `span-error-kind-telemetry.test.js` pattern).
 *
 * @param {() => Promise<unknown>} fn
 */
async function captureSpans(fn) {
  /** @type {any[]} */
  const spans = []
  const provider = new TracerProvider({
    resource: { attributes: {} },
    exporters: [{
      exportBatch: (/** @type {any[]} */ batch) => {
        for (const s of batch) spans.push({ name: s.name, attributes: { ...s.attributes } })
      },
    }],
  })
  provider.register()
  try {
    await fn()
  } finally {
    await provider.shutdown()
  }
  return spans
}

// The wizard.join span names the fault it saw: a stale server is neither a
// rejection nor an abandonment, and the other kinds are unchanged.
// @ref LLP 0543#telemetry [tests]:
test('runWizardJoin: the wizard.join span error_kind names the actual fault', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  /** @type {Array<[LoginOutcomeReason, string]>} */
  const cases = [
    ['no_poll_endpoint', 'no_poll_endpoint'],
    ['no_membership', 'login_rejected'],
    ['login_failed', 'login_abandoned'],
    ['denied', 'login_abandoned'],
  ]
  for (const [reason, kind] of cases) {
    const spans = await captureSpans(() => runWizardJoin(joinOpts(cat, {
      runLogin: async () => ({ exitCode: 1, reason, stderr: '' }),
    })))
    const join = spans.find((s) => s.name === 'wizard.join')
    assert.ok(join, `a wizard.join span for ${reason}`)
    assert.equal(join.attributes.error_kind, kind, reason)
  }
})

// --- runWizardJoin: enrolled, but the daemon install did not finish ---

// The login lane returns the installer's non-zero code with
// reason 'daemon_incomplete', and its own note says "enrolled, but the daemon
// install did not finish". That is a completed sign-in, so the join must not
// classify it as a failed or abandoned login: it checks the applied org config and
// reports 'daemon_incomplete', which the wizard carries on from (#978).
// @ref LLP 0129#failed-join-returns-to-fork [tests]:
test('runWizardJoin: an enrolled login whose daemon install failed is not a login failure', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude', codex: '@hypaware/codex' } })
  let waited = false
  const opts = joinOpts(cat, {
    runLogin: async () => ({
      exitCode: 3,
      reason: 'daemon_incomplete',
      stderr: "note: enrolled, but the daemon install did not finish - run 'hyp daemon install'\n",
    }),
    waitForConverge: async () => { waited = true; return { ok: true } },
    resolveLayered: async () => layered(['@hypaware/claude'], ['@hypaware/claude', '@hypaware/codex']),
  })
  const out = await runWizardJoin(opts)
  assert.notEqual(out.status, 'failed')
  assert.notEqual(out.status, 'abandoned')
  assert.equal(out.status, 'daemon_incomplete')
  assert.equal(waited, true, 'an enrolled machine still checks its org config')
  assert.deepEqual(out.lockedSources, ['claude'])
  assert.equal(out.managed, true)
})

test('runWizardJoin: an enrolled daemon-incomplete login whose org config has not applied still reports daemon_incomplete', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 1, reason: 'daemon_incomplete', stderr: '' }),
    waitForConverge: async () => ({ ok: false }),
  })
  const out = await runWizardJoin(opts)
  assert.deepEqual(out, { status: 'daemon_incomplete', lockedSources: [], lockedResolved: false })
})

// --- runWizardJoin: the converged branch locks central-owned rows ---

test('runWizardJoin: on convergence, locks exactly the central-layer picker rows', async () => {
  const cat = catalog({
    pickerRows: {
      claude: '@hypaware/claude',
      codex: '@hypaware/codex',
      otel: '@hypaware/otel',
    },
  })
  // Central owns claude + otel; codex is a local addition; a client with no
  // config would be absent. Only central-owned rows lock.
  const lc = layered(
    ['@hypaware/claude', '@hypaware/otel'],
    ['@hypaware/claude', '@hypaware/otel', '@hypaware/codex']
  )
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 0, reason: 'ok', stderr: '' }),
    waitForConverge: async () => ({ ok: true }),
    resolveLayered: async () => lc,
  })
  const out = await runWizardJoin(opts)
  assert.equal(out.status, 'ok')
  assert.deepEqual([...(out.lockedSources ?? [])].sort(), ['claude', 'otel'])
  assert.doesNotMatch(opts.stdout.text(), /Applying your org's configuration/)
})

test('runWizardJoin: convergence with no central-owned rows locks nothing', async () => {
  const cat = catalog({ pickerRows: { codex: '@hypaware/codex' } })
  // A central layer exists but owns a different plugin; codex stays local.
  const lc = layered(['@hypaware/claude'], ['@hypaware/claude', '@hypaware/codex'])
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 0, reason: 'ok', stderr: '' }),
    waitForConverge: async () => ({ ok: true }),
    resolveLayered: async () => lc,
  })
  const out = await runWizardJoin(opts)
  // `managed` is still true: the central layer exists even though it owns
  // no picker rows, so the pick phase annotates additions (LLP 0132).
  assert.deepEqual(out, { status: 'ok', lockedSources: [], lockedResolved: true, managed: true })
})

// --- runWizardJoin: the no-applied-org-config branch ---

test('runWizardJoin: missing org config returns an empty lock set without a wait message', async () => {
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  let resolved = false
  const opts = joinOpts(cat, {
    runLogin: async () => ({ exitCode: 0, reason: 'ok', stderr: '' }),
    waitForConverge: async () => ({ ok: false }),
    // resolveLayered must never run when no config has applied (nothing to lock).
    resolveLayered: async () => { resolved = true; return layered([], []) },
  })
  const out = await runWizardJoin(opts)
  // Nothing applied is not "the org locks nothing" (LLP 0509): the result
  // says the set is unresolved, so the sync lane cannot read it as empty.
  // @ref LLP 0509#unknown-is-not-empty [tests]:
  assert.deepEqual(out, { status: 'ok', lockedSources: [], lockedResolved: false })
  assert.equal(resolved, false, 'must not resolve the layered config when no config has applied')
  assert.equal(opts.stdout.text(), 'Joining your team\n')
})

test('runWizardJoin: real disk check never polls and locks only an applied config', async (t) => {
  const hypHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hyp-join-check-'))
  t.after(() => fs.rm(hypHome, { recursive: true, force: true }))
  const controlDir = path.join(hypHome, 'hypaware', 'state')
  await fs.mkdir(controlDir, { recursive: true })
  // A nonzero budget must fail immediately rather than make this test wait.
  t.mock.method(globalThis, 'setTimeout', () => {
    assert.fail('the org-config check must not schedule a polling interval')
  })
  const cat = catalog({ pickerRows: { claude: '@hypaware/claude' } })
  const opts = joinOpts(cat, {
    env: { HYP_HOME: hypHome },
    runLogin: async () => ({ exitCode: 0, reason: 'ok', stderr: '' }),
  })
  assert.deepEqual(await runWizardJoin(opts), { status: 'ok', lockedSources: [], lockedResolved: false })

  await fs.writeFile(path.join(controlDir, 'managed-config.seed.json'), JSON.stringify(cfg(['@hypaware/central'])))
  assert.deepEqual(await runWizardJoin(opts), { status: 'ok', lockedSources: [], lockedResolved: false })

  await fs.writeFile(path.join(controlDir, 'managed-config.a.json'), JSON.stringify(cfg(['@hypaware/claude'])))
  // The pointer the apply engine writes on this host: a symlink on POSIX,
  // a regular pointer file on win32 (LLP 0580).
  if (process.platform === 'win32') await fs.writeFile(path.join(controlDir, 'managed-config.active'), 'managed-config.a.json\n')
  else await fs.symlink('managed-config.a.json', path.join(controlDir, 'managed-config.active'))
  assert.deepEqual(await runWizardJoin(opts), { status: 'ok', lockedSources: ['claude'], lockedResolved: true, managed: true })
  assert.doesNotMatch(opts.stdout.text(), /Applying your org's configuration|Didn't hear back/)
})

// --- defaultRunLogin: the login lane writes through the guarded streams ---

/**
 * A stdout stand-in that dies the way a pipe whose reader has gone does:
 * set `destroyed`, and every later write is recorded as one that should
 * never have reached it.
 */
function killableStdout() {
  const stream = {
    isTTY: true,
    columns: 80,
    destroyed: false,
    /** @type {string[]} */
    afterDeath: [],
    /** @param {string} chunk */
    write(chunk) {
      if (stream.destroyed) stream.afterDeath.push(String(chunk))
      return !stream.destroyed
    },
  }
  return stream
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

// The login lane's attach wait holds the run for a few seconds behind
// a spinner. A reader that leaves during it must stop the ticking and be
// recorded, which only happens if the lane's context writes through the
// wizard's guard rather than straight at the stream.
// @ref LLP 0341#absorb [tests]:
test('defaultRunLogin: a pipe that dies during the attach wait stops the spinner and marks the guard', async () => {
  const raw = killableStdout()
  const rawErr = makeBuf()
  const guard = guardWizardOutput({ stdout: raw, stderr: rawErr })
  try {
    const opts = /** @type {any} */ ({
      stdout: guard.stdout,
      stderr: guard.stderr,
      ctx: { stdout: raw, stderr: rawErr },
    })
    await defaultRunLogin(opts, async (_argv, ctx) => {
      await withSpinner(
        { stdout: ctx.stdout, env: {}, intervalMs: 5, label: 'waiting for the daemon to attach clients...' },
        async () => {
          await sleep(20)
          raw.destroyed = true
          await sleep(40)
        }
      )
      return { exitCode: 0, reason: 'ok' }
    })
    assert.equal(guard.outputDead(), true, 'the guard must learn the login lane found the surface dead')
    assert.deepEqual(raw.afterDeath, [], 'no write may reach the stream after it died')
  } finally {
    guard.detach()
  }
})

// The stderr tee still captures the lane's own explanation for `detail`, and
// still shows it, now that it sits over the guarded stream.
test('defaultRunLogin: the failure detail still captures the lane stderr', async () => {
  const stdout = makeBuf()
  const stderr = makeBuf()
  const opts = /** @type {any} */ ({ stdout, stderr, ctx: { stdout, stderr } })
  const outcome = await defaultRunLogin(opts, async (_argv, ctx) => {
    ctx.stderr.write('hyp remote login: not a member\n')
    return { exitCode: 1, reason: 'no_membership' }
  })
  assert.equal(outcome.stderr, 'hyp remote login: not a member\n')
  assert.equal(stderr.text(), 'hyp remote login: not a member\n')
})

// @ref LLP 0404#install-policy [tests]: the daemon's entrypoint settled before the fork is what enrollment installs
test('defaultRunLogin hands the settled binPath to the login lane, and nothing when there is none', async () => {
  /** @type {any[]} */
  const deps = []
  const login = /** @type {any} */ (async (/** @type {any} */ _argv, /** @type {any} */ _ctx, /** @type {any} */ d) => {
    deps.push(d)
    return { exitCode: 0, reason: 'ok' }
  })
  const base = { stdout: makeBuf(), stderr: makeBuf(), env: {}, catalog: /** @type {any} */ ({}), ctx: /** @type {any} */ ({}) }
  await defaultRunLogin({ ...base, binPath: '/usr/local/bin/hypaware' }, login)
  await defaultRunLogin(base, login)
  assert.deepEqual(deps, [{ compact: true, binPath: '/usr/local/bin/hypaware' }, { compact: true }])
})
