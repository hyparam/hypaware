// @ts-check

/**
 * @import { CommandRunContext } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { LayeredProvenance, LoginLaneResult, RunWizardJoinOptions, WizardJoinResult } from '../../../../src/core/cli/wizard/types.js'
 */

import { Attr, getLogger, withSpan } from '../../observability/index.js'
import { readObservabilityEnv } from '../../observability/env.js'
import { resolveConfigPath, resolveLayeredConfigFromDisk } from '../../runtime/boot.js'
import {
  remoteLogin,
  waitForCentralConverge,
} from '../remote_commands.js'
import { classifyClientProvenance } from './provenance.js'

/**
 * The wizard's join phase (LLP 0135 #join). A thin narration wrapper around
 * the existing `hyp remote login` machinery, never a second enrollment
 * mechanism (`@ref LLP 0134#login-lane`): it runs the login lane, checks
 * once for an applied org config, and computes the
 * set of picker source ids the central layer owns so the pick phase can
 * lock them (`@ref LLP 0129#join-before-picker`).
 *
 * Outcomes:
 * - **login failed** (non-zero exit, and the sign-in did not complete):
 *   classify the login lane's own D7 taxonomy into `'failed' | 'abandoned'`
 *   and return it; `runInitWizard` prints it and re-presents the fork
 *   (`@ref LLP 0129#failed-join-returns-to-fork`).
 * - **converged**: resolve the two-layer config from disk and lock every
 *   picker row whose owning plugin is in the central layer.
 * - **org config not applied yet**: return `'ok'` with an empty lock set
 *   immediately, marked `lockedResolved: false` because the set is not
 *   known yet. The daemon continues pulling config in the background.
 * - **enrolled, daemon incomplete**: the same two converge branches, but
 *   the status says `'daemon_incomplete'` so the wizard can name the one
 *   thing that is missing instead of the sign-in that is not.
 *
 * @ref LLP 0134#login-lane [implements]: the fork's shared-collection row ("Sync to the cloud") wraps the `hyp remote login` lane; the wizard adds narration and the locked-row computation, not a second enrollment path.
 *
 * @param {RunWizardJoinOptions} opts
 * @returns {Promise<WizardJoinResult>}
 */
export async function runWizardJoin(opts) {
  const log = getLogger('wizard')
  return withSpan(
    'wizard.join',
    {
      [Attr.COMPONENT]: 'wizard',
      [Attr.OPERATION]: 'wizard.join',
      status: 'ok',
    },
    async (span) => {
      const result = await runJoinFlow(opts, span)
      setSpanAttr(span, 'join_status', result.status)
      const failed = result.status === 'failed' || result.status === 'abandoned'
      log[failed ? 'warn' : 'info']('wizard.join', {
        [Attr.COMPONENT]: 'wizard',
        [Attr.OPERATION]: 'wizard.join',
        [Attr.STATUS]: failed ? 'failed' : 'ok',
        join_status: result.status,
        ...(result.reason ? { login_reason: result.reason } : {}),
        locked_count: result.lockedSources?.length ?? 0,
        locked_resolved: result.lockedResolved ?? false,
      })
      return result
    },
    { component: 'wizard' }
  )
}

/**
 * The join flow proper, inside the span so its branches can annotate it.
 *
 * @param {RunWizardJoinOptions} opts
 * @param {{ setAttribute?: (key: string, value: unknown) => void }} [span]
 * @returns {Promise<WizardJoinResult>}
 */
async function runJoinFlow(opts, span) {
  // A plain heading, not a step count: it stays on screen, and a count only
  // helps on a live menu, where it goes with the menu.
  // @ref LLP 0437#headings [implements]: permanent lines carry headings, live menus carry the step count
  opts.stdout.write('Joining your team\n')

  const runLogin = opts.runLogin ?? (() => defaultRunLogin(opts))
  const login = await runLogin()
  // "Non-zero" and "the sign-in did not complete" are different questions,
  // and `daemon_incomplete` is where they part: it carries the daemon
  // installer's own code over a completed enrollment (LLP 0179#outcome, "the
  // other exception the other way"). Branching on the code alone sent it to
  // `classifyLoginFailure`'s `default:` arm, so a fully enrolled machine was
  // told its sign-in did not complete and re-offered enrollment (#978).
  // @ref LLP 0129#failed-join-returns-to-fork [constrained-by]: that fork return is for a join where "nothing is provisioned at that point"; this one provisioned everything, so it carries on instead
  if (login.exitCode !== 0 && login.reason !== 'daemon_incomplete') {
    const failure = classifyLoginFailure(login)
    setSpanAttr(span, 'status', 'error')
    // A stale server rejected nothing and nobody abandoned anything, so it
    // names its own fault rather than borrowing either kind.
    // @ref LLP 0543#telemetry [implements]: the stale-server join reports its actual fault
    setSpanAttr(span, Attr.ERROR_KIND, login.reason === 'no_poll_endpoint'
      ? 'no_poll_endpoint'
      : failure === 'failed' ? 'login_rejected' : 'login_abandoned')
    return { status: failure, detail: login.stderr, ...(login.reason ? { reason: login.reason } : {}) }
  }
  /** @type {'ok' | 'daemon_incomplete'} */
  const status = login.reason === 'daemon_incomplete' ? 'daemon_incomplete' : 'ok'

  // Preserve locks for a config that already landed without delaying the
  // picker for a slow or absent config. A zero budget probes once, retaining
  // the helper's unreadable-pointer diagnostic without scheduling a sleep.
  // @ref LLP 0498#org-config [implements]: no org-config wait or progress step; use only the applied state already on disk
  const waitForConverge = opts.waitForConverge ?? waitForCentralConverge
  const started = Date.now()
  const converge = await waitForConverge({ env: opts.env }, { timeoutMs: 0 })
  setSpanAttr(span, 'wait_ms', Date.now() - started)
  setSpanAttr(span, 'converged', converge.ok)
  if (!converge.ok) {
    // Nothing applied to lock yet, which is not "the org locks nothing":
    // the daemon keeps pulling, and the config may own rows when it lands.
    // @ref LLP 0509#unknown-is-not-empty [implements]: a converge miss reports the central set as unresolved, not as empty
    setSpanAttr(span, 'locked_resolved', false)
    return { status, lockedSources: [], lockedResolved: false }
  }

  const lockedSources = await computeCentralLockedSources(opts)
  setSpanAttr(span, 'locked_resolved', true)
  return { status, lockedSources, lockedResolved: true, managed: true }
}

/**
 * Compute the picker source ids the central layer owns: resolve the
 * two-layer config from disk and keep every catalog picker id whose
 * owning plugin classifies `'central'`. The pick phase locks exactly this
 * set (LLP 0129 #join-before-picker). Shared by the join phase (after
 * convergence) and by every wizard entry that reaches the picker on an
 * already-managed machine without a join: the returning gate's single
 * Reconfigure re-entry (LLP 0182), and the first-run path a managed
 * machine falls to when its merged config no longer validates. In both,
 * no join runs but the org's rows must still render locked.
 *
 * The classifier needs the catalog as its third argument to resolve a
 * source id to its owning plugin (the design sketch elides it for
 * brevity).
 *
 * @param {Pick<RunWizardJoinOptions, 'env' | 'catalog' | 'resolveLayered'>} opts
 * @returns {Promise<string[]>}
 */
export async function computeCentralLockedSources(opts) {
  const resolveLayered = opts.resolveLayered ?? (() => defaultResolveLayered(opts))
  const layered = await resolveLayered()
  return [...opts.catalog.pickerDescriptors.keys()].filter(
    (id) => classifyClientProvenance(id, layered, opts.catalog) === 'central'
  )
}

/**
 * Map an incomplete login to the fork-returning outcome (LLP 0129
 * #failed-join-returns-to-fork), reading the login lane's reason code.
 * The *definitive* D7 rejections are `no_membership` and
 * `org_not_permitted` (an admin has to act) and `org_selection_required`
 * (a multi-org account needs an explicit `hyp remote login --org <name>`
 * the wizard's bare login cannot supply). Retrying the same login is
 * futile for all three -> `'failed'`. So is `no_poll_endpoint`, a server
 * too old for the poll login lane: every retry polls the same server and
 * meets the same 404 until it is upgraded. Anything else - a provider
 * denial, a transient network error (a proxy's own 404 included), a login
 * timeout, an abandoned browser flow, a store/seed failure, a code this
 * does not model - is retriable, so -> `'abandoned'`.
 *
 * A lane result with no reason (an old-shaped test double) classifies as
 * retriable, which is the same answer the stderr matcher gave when it
 * recognized nothing.
 *
 * The set stays closed: it gains that one member and nothing else.
 * `daemon_incomplete` never reaches here: its sign-in completed, so
 * `runJoinFlow` never calls this for it (#978).
 *
 * @ref LLP 0058#d7 [constrained-by]: the three refusal reasons are the D7 codes verbatim, so their split is the server's taxonomy and not a wizard-local one
 * @ref LLP 0543#failed [implements]: `no_poll_endpoint` is the one definitive member that is not a D7 refusal
 * @ref LLP 0179#no-prose-control-flow [implements]: classify on the reason code, never on the lane's English
 * @param {Pick<LoginLaneResult, 'reason'>} login
 * @returns {'failed' | 'abandoned'}
 */
export function classifyLoginFailure(login) {
  switch (login?.reason) {
    case 'no_membership':
    case 'org_not_permitted':
    case 'org_selection_required':
    case 'no_poll_endpoint':
      return 'failed'
    default:
      return 'abandoned'
  }
}

/**
 * The production login lane: run `hyp remote login` (bare, so it resolves
 * the default target and the browser flow, `@ref LLP 0134#no-token-join`
 * - the wizard never passes a token) against the wizard's command context,
 * over the wizard's own guarded streams rather than the context's raw ones.
 * `remoteLogin` reports the outcome, so classification reads a code; the
 * stderr tee stays for `detail`, which echoes the lane's own explanation
 * back to the user (LLP 0179#no-prose-control-flow).
 *
 * @param {RunWizardJoinOptions} opts
 * @param {typeof remoteLogin} [login] the login lane itself (tests)
 * @returns {Promise<LoginLaneResult>}
 */
export async function defaultRunLogin(opts, login = remoteLogin) {
  const ctx = opts.ctx
  if (!ctx) {
    throw new Error('runWizardJoin: no login context (opts.ctx) and no runLogin override was provided')
  }
  // The lane prints through the wizard's streams, not the raw ones its
  // context carries. Its attach wait holds the run for a few seconds
  // behind a ticking spinner, and off the guard a reader that leaves during
  // that wait is written into for the rest of it, unnoticed.
  // @ref LLP 0341#absorb [implements]: the login lane is a lane too, so its context writes through the guarded streams
  const capture = teeWriter(opts.stderr)
  const teed = /** @type {CommandRunContext} */ ({ ...ctx, stdout: opts.stdout, stderr: capture.stream })
  // Compact: one line per event. The wizard's later screens carry the
  // privacy block's other sentences, so the lane prints the deadline alone.
  // The daemon's entrypoint was settled before the fork (LLP 0404); the
  // lane's install records it rather than resolving one of its own.
  const { exitCode, reason } = await login([], teed, {
    compact: true,
    ...(opts.binPath !== undefined ? { binPath: opts.binPath } : {}),
  })
  return { exitCode, reason, stderr: capture.text() }
}

/**
 * Resolve the two-layer config from disk for the locked-source computation
 * (LLP 0031). Reads the same local + central layers `bootKernel` does; both
 * read-only.
 *
 * @param {Pick<RunWizardJoinOptions, 'env' | 'catalog'>} opts
 * @returns {Promise<LayeredProvenance>}
 */
async function defaultResolveLayered(opts) {
  const obsEnv = readObservabilityEnv(opts.env)
  const configPath = resolveConfigPath({ env: opts.env, hypHome: obsEnv.hypHome })
  return resolveLayeredConfigFromDisk({
    stateRoot: obsEnv.stateDir,
    configPath,
    knownPlugins: opts.catalog?.pluginMetadata,
    knownDatasets: opts.catalog?.knownDatasets,
  })
}

/**
 * A write-through capture over a stream's `write`: every chunk is recorded
 * and forwarded to the underlying stream, so the login lane's stderr is both
 * shown to the user and available as the failure `detail`.
 *
 * @param {{ write(chunk: string): unknown }} target
 * @returns {{ stream: { write(chunk: string): unknown }, text(): string }}
 */
function teeWriter(target) {
  let captured = ''
  return {
    stream: {
      /** @param {string} chunk */
      write(chunk) {
        captured += String(chunk)
        return target.write(chunk)
      },
    },
    text() {
      return captured
    },
  }
}

/**
 * @param {{ setAttribute?: (key: string, value: unknown) => void } | undefined} span
 * @param {string} key
 * @param {unknown} value
 */
function setSpanAttr(span, key, value) {
  if (span && typeof span.setAttribute === 'function') span.setAttribute(key, value)
}
