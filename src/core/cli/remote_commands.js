// @ts-check

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { coreUsage, parseCoreCommandArgv } from './command_args.js'
import { hasAppliedCentralConfig } from '../config/apply.js'
import { defaultConfigPath } from '../config/schema.js'
import { isEntryRecording } from '../config/client_recording.js'
import { resolveConfigPath, resolveLayeredConfigFromDisk } from '../runtime/boot.js'
import { readObservabilityEnv } from '../observability/env.js'
import {
  BUILTIN_REMOTES,
  canonicalRemoteName,
  effectiveDefaultRemote,
  legacyCredentialName,
  originOf,
  sameServer,
  serverDisplayName,
} from '../remote/builtin_remotes.js'
import {
  attachWithRefresh,
  deriveIdentityBase,
  describeAuthRejection,
  isRefreshable,
  readCredentials,
  remoteTokenEnvVar,
  removeToken,
  resolveAccessJwt,
  serviceRefusal,
  writeServiceRecord,
  writeSession,
  writeToken,
} from '../remote/credentials.js'
import { NO_FETCH_MESSAGE, describeRefreshError, exchangeServiceToken, expiryTimestamp } from '../remote/identity_client.js'
import { hasServiceTokenPrefix, isServiceTokenShape } from '../remote/service_token.js'
import { machineIdPath, machineName, readOrCreateMachineId } from '../remote/machine_identity.js'
import { Attr, getLogger, markSpanStatus, withSpan } from '../observability/index.js'
import { hostOf, netErrorKind, safeErrorKind } from '../remote/net_diag.js'
import { readCentralEnrollment, seedLoginGateway } from '../remote/gateway_seed.js'
import { enrollCentralSink } from '../commands/central.js'
import { DURABLE_HINT } from '../commands/local_only.js'
import { withSpinner } from './spinner.js'
import { formatFirstSyncDeadline, writeFirstSyncHoldMarker } from '../usage-policy/first_sync_hold.js'
import { readAllStdin } from './stdio.js'
import { escapeForDisplay, hasDisplayUnsafeChars, isPlainObject } from '../util/json_util.js'
import { loginWithBrowser } from '../remote/oidc_login.js'
import { atomicWriteJson } from '../util/fs_atomic.js'
import { isClientAttachable, loadClientDescriptors, probeAttachedClients, resolveLiveGatewayEndpointFromStatus } from '../daemon/status.js'
import { daemonIncompleteNote } from '../daemon/platform.js'

/**
 * @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { LoginOutcome, OidcSession } from '../../../src/core/remote/types.js'
 */

/**
 * The default attach-wait budget. Named so the `runBrowserLogin` progress line
 * and the poll loop below quote the same number.
 * @ref LLP 0498#client-attach [implements]: allow a quick reconcile, then leave remaining work to the daemon
 */
export const ATTACH_WAIT_DEFAULT_MS = 3000

/**
 * Wait for the daemon's first reconcile to attach a client after enrollment,
 * so `hyp remote login` can report the real capture state instead of a guess.
 * The daemon pulls the org config and runs the LLP 0044 attach pass
 * asynchronously once installed; the marker it writes into each client's
 * settings file is readable cross-process, so we poll the on-disk attach markers
 * (a pure read, no runtime needed) until a client attaches or the budget runs
 * out.
 *
 * We probe *only* those markers (`probeAttachedClients`), not the full
 * `collectHypAwareStatus`: the descriptors are loaded once and each poll just
 * re-reads the client settings files, so a poll is cheap and, the point, never
 * walks the cache, whose fs errors the full collector's `walkForStats` re-throws
 * (EACCES/EMFILE/EIO). As belt-and-suspenders the poll is still guarded, so even
 * a probe that somehow throws is swallowed as "not attached this tick" and the
 * successful enrollment is never reported as a failure.
 *
 * Timing out is not an error: it just means no client has attached yet (an org
 * with no published config, or a slow first pull), and the caller falls back to
 * pointing at `hyp status`.
 *
 * When every configured client captures without a marker (transcript-mode
 * Codex, a probe-less client), no poll could ever succeed, so there is no wait:
 * the answer is `null` and the caller points at `hyp status` without claiming
 * nothing is captured (#2071). A mixed install still waits for the clients
 * that can attach.
 *
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   timeoutMs?: number,
 *   intervalMs?: number,
 *   probe?: () => Promise<string[]>,
 *   sleep?: (ms: number) => Promise<void>,
 * }} opts
 * @returns {Promise<string[] | null>} attached client names (sorted), empty on timeout, `null` when no configured client writes a marker to wait for
 * @ref LLP 0063#login-config-pull [implements]: report attach ground truth by waiting on the reconcile the follow-up made auto, not printing a pre-pull guess
 */
export async function waitForClientAttach({ env, homeDir, timeoutMs = ATTACH_WAIT_DEFAULT_MS, intervalMs = 1000, probe, sleep = defaultSleep }) {
  const log = getLogger('remote-login')
  const startedAt = Date.now()
  const plan = probe ? { probe, markerless: false } : await buildDefaultAttachProbe(env, homeDir)
  /** @param {string} outcome @param {number} count */
  const done = (outcome, count) => log.info('login.attach_wait', {
    [Attr.COMPONENT]: 'cmd-remote-login',
    [Attr.OPERATION]: 'login.attach_wait',
    [Attr.STATUS]: 'ok',
    outcome,
    attached_count: count,
    duration_ms: Date.now() - startedAt,
    timeout_ms: timeoutMs,
  })
  if (plan.markerless) {
    done('markerless', 0)
    return null
  }
  const attachProbe = plan.probe
  const deadline = Date.now() + timeoutMs
  let loggedProbeError = false
  for (;;) {
    /** @type {string[]} */
    let attached = []
    try {
      attached = await attachProbe()
    } catch (err) {
      // A transient fs error mid-poll is not "attached": treat it as
      // not-attached this tick and keep polling to the timeout fallback, so a
      // login that actually enrolled is never reported as a failure. Logged
      // once per wait, not once per poll.
      if (!loggedProbeError) {
        loggedProbeError = true
        log.warn('login.attach_probe_failed', {
          [Attr.COMPONENT]: 'cmd-remote-login',
          [Attr.OPERATION]: 'login.attach_wait',
          [Attr.ERROR_KIND]: netErrorKind(err, 'attach_probe_failed'),
        })
      }
      attached = []
    }
    if (attached.length > 0) {
      done('attached', attached.length)
      return [...attached].sort()
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      done('timeout', 0)
      return []
    }
    // Floor at 1ms so a non-positive intervalMs (exported seam only) cannot
    // busy-spin; cap at the remaining budget so we never oversleep it.
    await sleep(Math.max(1, Math.min(intervalMs, remaining)))
  }
}

/**
 * Build the production attach probe: discover the (poll-invariant) client
 * descriptors and read the config once, then hand back a closure that re-reads
 * their on-disk attach markers on each call. Keeps plugin discovery / catalog
 * build and the config read out of the poll loop while the per-poll read stays
 * a marker-only, throw-proof probe.
 *
 * `markerless` is true when at least one configured, recording client has a
 * descriptor and none of them is attachable in its configured capture mode.
 * No configured client at all is not markerless: the daemon's first org-config
 * pull may still enable one, so that install keeps the wait.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [homeDir]
 * @returns {Promise<{ probe: () => Promise<string[]>, markerless: boolean }>}
 */
async function buildDefaultAttachProbe(env, homeDir) {
  const { stateDir, hypHome } = readObservabilityEnv(env)
  const resolvedHome = homeDir ?? env.HOME ?? process.env.HOME ?? os.homedir()
  const descriptors = await loadClientDescriptors({ stateDir })
  const probe = () => probeAttachedClients({ descriptors, homeDir: resolvedHome, env })
  const layered = await resolveLayeredConfigFromDisk({ stateRoot: stateDir, configPath: resolveConfigPath({ env, hypHome }) }).catch((err) => {
    getLogger('remote-login').warn('login.attach_config_unreadable', {
      [Attr.COMPONENT]: 'cmd-remote-login',
      [Attr.OPERATION]: 'login.attach_wait',
      [Attr.ERROR_KIND]: netErrorKind(err, 'config_unreadable'),
    })
    return null
  })
  // A layer that exists but did not load is no evidence about capture mode,
  // even when the other layer resolves: keep the wait. An absent layer is normal.
  if (!layered || layerUnreadable(layered.localLoaded) || layerUnreadable(layered.centralLoaded)) return { probe, markerless: false }
  const config = layered.effective
  let configured = 0
  for (const [clientName, descriptor] of descriptors) {
    const entry = config?.plugins?.find((p) => p.name === descriptor.plugin)
    if (!entry || entry.enabled === false || !isEntryRecording(entry)) continue
    if (isClientAttachable(clientName, descriptor, config)) return { probe, markerless: false }
    configured++
  }
  return { probe, markerless: configured > 0 }
}

/**
 * @param {{ ok: boolean, errorKind?: string } | null | undefined} loaded
 * @returns {boolean}
 */
function layerUnreadable(loaded) {
  return !!loaded && !loaded.ok && loaded.errorKind !== 'config_missing'
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The default gateway-bind wait budget. A restarted daemon has to re-read the
 * config, activate the newly-enabled adapter, and bind the gateway listener
 * before it publishes the port. Unlike the best-effort login observation,
 * this wait protects an attach that needs a live gateway endpoint.
 */
export const GATEWAY_BIND_WAIT_DEFAULT_MS = 30000

/**
 * Wait for the daemon's gateway to publish a bound port after a restart, so
 * the enable-then-attach flow hands `client.attach()` a port something is
 * actually listening on instead of racing the reboot.
 *
 * The sibling of {@link waitForClientAttach}, and deliberately the same shape:
 * poll a cross-process disk fact on a bounded budget, swallow a throwing probe
 * as "not yet" (a status snapshot written mid-poll is not a failure), and
 * *return* on timeout rather than throwing. A timeout is not an error here for
 * the same reason it is not one there: the caller has a better answer than an
 * exception (attach's own endpoint-resolution ladder, which ends in the
 * `hyp daemon install` / `hyp daemon start` guidance the give-up message names).
 *
 * The probed fact is `resolveLiveGatewayEndpointFromStatus`, which is already
 * liveness-gated on the daemon pid, so a stale `status.json` left by the
 * pre-restart daemon can never satisfy the wait.
 *
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   timeoutMs?: number,
 *   intervalMs?: number,
 *   probe?: () => string | undefined,
 *   sleep?: (ms: number) => Promise<void>,
 * }} opts
 * @returns {Promise<{ bound: boolean, endpoint?: string }>}
 * @ref LLP 0174#prompt [implements]: step 2's "wait for the gateway to bind" after the enable restart
 */
export async function waitForGatewayBind({
  env,
  timeoutMs = GATEWAY_BIND_WAIT_DEFAULT_MS,
  intervalMs = 500,
  probe,
  sleep = defaultSleep,
}) {
  // `homeDir` is accepted (and ignored) for signature parity with the daemon
  // lifecycle calls this wait follows: status.json hangs off the state root,
  // which `readObservabilityEnv` already derives from HYP_HOME.
  const stateRoot = readObservabilityEnv(env).stateDir
  const bindProbe = probe ?? (() => resolveLiveGatewayEndpointFromStatus({ stateRoot }))
  const log = getLogger('remote-login')
  const startedAt = Date.now()
  /** @param {boolean} bound */
  const done = (bound) => log[bound ? 'info' : 'warn']('gateway.bind_wait', {
    [Attr.COMPONENT]: 'cmd-remote-login',
    [Attr.OPERATION]: 'gateway.bind_wait',
    [Attr.STATUS]: bound ? 'ok' : 'failed',
    ...(bound ? {} : { [Attr.ERROR_KIND]: 'timeout' }),
    duration_ms: Date.now() - startedAt,
    timeout_ms: timeoutMs,
  })
  const deadline = Date.now() + timeoutMs
  let loggedProbeError = false
  for (;;) {
    /** @type {string | undefined} */
    let endpoint
    try {
      endpoint = bindProbe()
    } catch (err) {
      if (!loggedProbeError) {
        loggedProbeError = true
        log.warn('gateway.bind_probe_failed', {
          [Attr.COMPONENT]: 'cmd-remote-login',
          [Attr.OPERATION]: 'gateway.bind_wait',
          [Attr.ERROR_KIND]: netErrorKind(err, 'bind_probe_failed'),
        })
      }
      endpoint = undefined
    }
    if (endpoint) {
      done(true)
      return { bound: true, endpoint }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      done(false)
      return { bound: false }
    }
    // Floor at 1ms so a non-positive intervalMs cannot busy-spin; cap at the
    // remaining budget so we never oversleep it. Same guard as the attach wait.
    await sleep(Math.max(1, Math.min(intervalMs, remaining)))
  }
}

/**
 * Wait for the daemon to converge on the org config after an enrolling
 * login. The wizard uses a zero budget to check once for org-owned picker
 * rows without waiting (LLP 0498). "Converged" means the apply engine has
 * committed a pulled config to an active slot - the on-disk fact the
 * locked-row computation reads right after this wait - NOT that a client
 * attached: an org config that names no client for this machine converges
 * without ever writing an attach marker, and polling the markers made this
 * wait burn its whole budget in exactly that steady state. The join seed is
 * deliberately not convergence either ({@link hasAppliedCentralConfig}).
 *
 * A timeout (the org has no published config - the no-config 404 steady
 * state, which lands nothing on disk to observe - or a slow first pull)
 * returns `{ ok: false }`, and the wizard shows an unlocked picker rather
 * than blocking. Timing out is not an error here for the same reason it is
 * not one for `waitForClientAttach`.
 *
 * @ref LLP 0498#org-config [implements]: the wizard uses a single probe with a zero timeout
 * @ref LLP 0223 [implements]: convergence is the applied slot on disk, never the attach markers or the join seed
 * @param {{ env: NodeJS.ProcessEnv, probe?: () => boolean | Promise<boolean>, sleep?: (ms: number) => Promise<void> }} opts
 * @param {{ timeoutMs?: number, intervalMs?: number }} [waitOpts]
 * @returns {Promise<{ ok: boolean }>}
 */
export async function waitForCentralConverge(
  { env, probe, sleep = defaultSleep },
  // Keep the helper's existing default for callers that explicitly want a
  // wait. Onboarding passes zero and never schedules a polling interval.
  { timeoutMs = 30000, intervalMs = 500 } = {}
) {
  const stateRoot = readObservabilityEnv(env).stateDir
  const applied = probe ?? (() => hasAppliedCentralConfig({ stateRoot }))
  const startedAt = Date.now()
  /** @param {boolean} ok */
  const done = (ok) => getLogger('remote-login').info('join.converge', {
    [Attr.COMPONENT]: 'cmd-remote-login',
    [Attr.OPERATION]: 'join.converge',
    [Attr.STATUS]: 'ok',
    converged: ok,
    duration_ms: Date.now() - startedAt,
    timeout_ms: timeoutMs,
  })
  const deadline = Date.now() + timeoutMs
  let loggedProbeError = false
  for (;;) {
    let ok = false
    try {
      ok = Boolean(await applied())
    } catch (err) {
      // A transient fs error mid-poll is "not converged this tick", never a
      // join failure: keep polling to the timeout fallback. But an fs error
      // that persists is indistinguishable at the wizard from the no-org-config
      // steady state (both leave the picker unlocked), so leave a signal for
      // the run that has to be diagnosed. Once per wait, not once per poll: a
      // durable EACCES would otherwise log for the whole budget.
      //
      // This only sees anything because `hasAppliedCentralConfig` throws
      // rather than folding an unreadable pointer into `false`. A probe that
      // swallows its own fs errors makes this branch dead code.
      if (!loggedProbeError) {
        loggedProbeError = true
        getLogger('remote-login').warn('join.converge_probe_failed', {
          [Attr.COMPONENT]: 'cmd-remote-login',
          [Attr.OPERATION]: 'join.converge',
          [Attr.ERROR_KIND]: 'converge_probe_unreadable',
          error_message: err instanceof Error ? err.message : String(err),
        })
      }
      ok = false
    }
    if (ok) {
      done(true)
      return { ok: true }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      done(false)
      return { ok: false }
    }
    // Floor at 1ms so a non-positive intervalMs cannot busy-spin; cap at the
    // remaining budget so we never oversleep it. Same guard as the attach wait.
    await sleep(Math.max(1, Math.min(intervalMs, remaining)))
  }
}

/**
 * Write the first-sync export hold marker (LLP 0101) without ever failing the
 * login: the hold is a refinement of the enrollment, so a marker that cannot
 * be written degrades to today's behavior (exports may tick before the
 * deadline) with a log, never an error. Returns the deadline that landed so
 * the caller can print it, or null when nothing was written.
 *
 * @param {string} stateDir
 * @returns {Promise<number | null>} the absolute deadline (epoch ms) written, or null on failure
 */
async function markFirstSyncHoldBestEffort(stateDir) {
  try {
    return await writeFirstSyncHoldMarker({ stateDir })
  } catch (err) {
    getLogger('remote-login').warn('local_only.first_sync_hold_mark_failed', {
      [Attr.COMPONENT]: 'cmd-remote-login',
      [Attr.OPERATION]: 'local_only.first_sync_hold_mark',
      [Attr.ERROR_KIND]: 'marker_write_failed',
      error_message: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

const FIRST_SYNC_RULE = '─'.repeat(62)

/**
 * The first-sync deadline message: an absolute local time, a statement that
 * the first sync includes backfilled history, and the `hypaware-privacy`
 * skill invocation hint ([LLP 0100 §flow](../../../llp/0100-enrollment-privacy-review.spec.md#flow)
 * example copy), set off from the surrounding login chatter by rule lines so
 * the review hint is not buried mid-stream. Printed to stderr
 * unconditionally - the same wording on a TTY or a non-TTY login, since
 * neither case is a prompt (LLP 0063 D3 stands): this is a consent-surface
 * statement, pinned by tests like the other consent surfaces. Each pinned
 * phrase stays whole on its own line so the content assertions survive the
 * decoration.
 *
 * Names the destination by its configured target name, not its URL: terminals
 * autolink any printed `https://` run, and the server root is a service
 * endpoint that answers `{"error":"unknown_path"}` in a browser, so a URL here
 * reads as an invitation to a dead page - in the one message where trust
 * matters most (#391). R1 asks for the deadline, the backfill statement, and
 * the skill hint; R1a pins the spelling, and `<server>` is already how §flow
 * writes it.
 *
 * The name alone would be a dead end, so the block names the one command that
 * maps it back: `hyp remote list`. A bare `hyp remote login` resolves its
 * target from `effectiveDefaultRemote`, so the user can be shown a name they
 * never typed - and nothing else this login prints recovers the URL (`hyp
 * status` names no server, DURABLE_HINT points at `hyp policy set`). Withholding
 * the URL is a readability choice; withholding the *way to see it* would make a
 * consent surface unauditable. The pointer lives inside the rule lines because
 * this block is deliberately self-contained (stderr, while the forwarding line
 * is stdout - redirect either and the other must still stand on its own).
 *
 * The deadline is the latest the first sync can happen, not the earliest
 * (LLP 0101 #no-release, as amended), so it reads "no later than" and the
 * block names the verb that ends the window early. A deadline with no way to
 * act on it is a countdown, which is how this message read in the onboarding
 * session that prompted both changes.
 *
 * @ref LLP 0100#requirements [implements]: R1 - absolute deadline with its zone, backfill statement, skill hint, release verb, same on TTY and non-TTY
 * @ref LLP 0100#requirements [implements]: R1a - name the server, never its URL, and name the command that maps the name back
 * @param {number} deadlineMs
 * @param {string} serverName
 * @returns {string}
 */
export function firstSyncHoldMessage(deadlineMs, serverName) {
  return (
    '\n' +
    `${FIRST_SYNC_RULE}\n` +
    '  PRIVACY - review before first sync\n' +
    '\n' +
    `  first sync to ${trustNoticeServer(serverName)} is no later than\n` +
    `  ${formatFirstSyncDeadline(deadlineMs)}\n` +
    '  and includes your backfilled history\n' +
    "  (run 'hyp remote list' to see that server's URL)\n" +
    '\n' +
    '  to review what ships before then,\n' +
    '  open Claude or Codex and run the hypaware-privacy skill\n' +
    '\n' +
    '  to send it sooner, run: hyp sync\n' +
    `${FIRST_SYNC_RULE}\n` +
    '\n'
  )
}

// A `scheme://` prefix: a URL passed where the name goes, which the
// enrollment notice would then print as an autolinked dead URL (#412, #414).
const URL_SHAPED_NAME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

/**
 * Why `name` cannot be a new remote target name, or `undefined` when it can.
 * The name is printed inside the fixed-format enrollment notice, so it may
 * not hide a line break, terminal control or bidi reordering, whitespace, or
 * a URL. Anything else stays a name, non-ASCII included (`prodüktion-日本`).
 *
 * @param {string} name
 * @returns {string | undefined}
 */
export function remoteNameProblem(name) {
  if (name.length === 0) return 'must not be empty'
  if (hasDisplayUnsafeChars(name)) return 'must not contain control or bidirectional formatting characters'
  if (/\s/.test(name)) return 'must not contain whitespace'
  if (URL_SHAPED_NAME.test(name)) return 'must be a name, not a URL (the URL is the second argument)'
  return undefined
}

/**
 * How the enrollment notice names its server. A name `remote add` would now
 * refuse can still arrive from a hand-edited or layered config, and stays
 * usable for lookup, login and removal; the notice just does not print it,
 * and the `hyp remote list` pointer beside it still recovers the target.
 *
 * @ref LLP 0100#requirements [constrained-by]: R1a - name the server, never its URL
 * @param {string} name
 * @returns {string}
 */
function trustNoticeServer(name) {
  return remoteNameProblem(name) === undefined ? `the '${name}' server` : 'your configured server'
}

/**
 * Core `remote` commands manage named MCP targets + their query-scoped
 * tokens (LLP 0033 §commands). `hyp` is the MCP client on the human-CLI
 * path, so these are **core**, not a plugin. `remote add` is a local-layer
 * config writer (create-or-augment); `remote login` writes the `0600`
 * credential store. An admin who never ran HypAware gets queryable in two
 * commands: `remote add prod <url>` → `remote login prod`.
 */

/**
 * `hyp remote add <name> <url>`: register (or update) a target in the
 * local config's `query.remotes`. The URL is non-secret and committable.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @ref LLP 0033#commands [implements]: `remote add` is a local-layer writer; URL in config, token never in config
 */
export async function runRemoteAdd(argv, ctx) {
  const parsed = parseCoreCommandArgv('remote add', argv, ctx)
  if (!parsed.ok) return parsed.code
  const name = String(parsed.params.name)
  const url = String(parsed.params.url)
  // The refusal does not echo the name: it is the hostile value being refused.
  const nameProblem = remoteNameProblem(name)
  if (nameProblem !== undefined) {
    ctx.stderr.write(`hyp remote add: the remote name ${nameProblem}\n`)
    return 2
  }
  if (!/^https?:\/\//.test(url)) {
    ctx.stderr.write(`hyp remote add: url must be an http(s) URL (got ${url})\n`)
    return 2
  }
  const configPath = localConfigPath(ctx)
  try {
    await mutateLocalConfig(configPath, (config) => {
      const query = (config.query = isPlainObject(config.query) ? config.query : {})
      const remotes = isPlainObject(query.remotes) ? query.remotes : {}
      // `remotes[name] = ...` would run the inherited setter for a target
      // named `__proto__` and rewrite the config without it, while this
      // command still reported success. fromEntries defines an own property.
      query.remotes = Object.fromEntries([...Object.entries(remotes), [name, { url }]])
    })
  } catch (err) {
    ctx.stderr.write(`hyp remote add: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
  ctx.stdout.write(`added remote '${name}' → ${url}\n`)
  ctx.stdout.write(`  next: hyp remote login ${name}\n`)
  return 0
}

/**
 * `hyp remote login <name>`: populate the target's query-scoped credential.
 *
 * Two modes, one store (LLP 0058 D1). A **static** token still comes from
 * `--token-file <path>` or piped stdin, unchanged (the headless escape hatch,
 * D8). Otherwise an interactive **browser** authorization-code flow runs
 * against the target's identity endpoint and stores an OIDC session. `--org`
 * selects an org; `--browser` forces the flow even with stdin piped;
 * `--no-browser` prints the URL instead of opening it; `--host` overrides
 * the advisory machine label sent with the token exchange (LLP 0061 D6).
 *
 * `--no-forward` declines fleet enrollment (LLP 0063 D3): sign in for queries
 * only, the login-minted gateway is discarded, no central sink is written.
 * `--no-daemon` provisions the sink but skips the service install (D5).
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ login?: typeof loginWithBrowser, seed?: typeof seedLoginGateway, enroll?: typeof enrollCentralSink, waitForAttach?: typeof waitForClientAttach, compact?: boolean, binPath?: string, fetchImpl?: typeof fetch }} [deps] test seam for the browser flow, gateway seeding, central-sink enrollment, and the post-enroll attach wait; `compact` is the wizard's join lane asking for one line per event instead of the standalone command's paragraphs, and `binPath` is the CLI that lane already resolved for the daemon (LLP 0404)
 * @returns {Promise<number>}
 * @ref LLP 0058#d1 [implements]: browser mode of `hyp remote login`; one command, one store, one more way to populate it
 */
export async function runRemoteLogin(argv, ctx, deps = {}) {
  return (await remoteLogin(argv, ctx, deps)).exitCode
}

/**
 * The login lane proper: everything `hyp remote login` does, reported as an
 * outcome rather than an exit code. The command surface above collapses it to
 * a number, which is where a number belongs; the wizard's join phase branches
 * on `reason` instead of matching the D7 sentences out of captured stderr,
 * which is what it used to have to do.
 *
 * Output is unchanged and still happens here, interleaved with the work: the
 * consent notice has to precede the browser (LLP 0063 D3) and the first-sync
 * hold message has to follow its marker write (LLP 0101), so the printing is
 * ordered by the work, not appended to it.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ login?: typeof loginWithBrowser, seed?: typeof seedLoginGateway, enroll?: typeof enrollCentralSink, waitForAttach?: typeof waitForClientAttach, compact?: boolean, binPath?: string, fetchImpl?: typeof fetch }} [deps] `fetchImpl` is the service-token exchange's seam
 * @returns {Promise<LoginOutcome>}
 * @ref LLP 0179#outcome [implements]: the login lane returns { exitCode, reason }; runRemoteLogin is the adapter that keeps the CLI contract a number
 */
export async function remoteLogin(argv, ctx, deps = {}) {
  // One span and one outcome line per sign-in, whichever path it took, so an
  // onboarding failure reads from the log as its reason and its duration.
  return withSpan('remote.login', {
    [Attr.COMPONENT]: 'cmd-remote-login',
    [Attr.OPERATION]: 'remote.login',
    [Attr.STATUS]: 'ok',
    compact: deps.compact === true,
  }, async (span) => {
    const startedAt = Date.now()
    const outcome = await remoteLoginLane(argv, ctx, deps)
    const ok = outcome.exitCode === 0
    span.setAttribute('reason', outcome.reason ?? '')
    span.setAttribute('exit_code', outcome.exitCode)
    if (!ok) {
      span.setAttribute(Attr.ERROR_KIND, outcome.reason ?? 'login_failed')
      markSpanStatus(span, 'failed')
    }
    getLogger('remote-login')[ok ? 'info' : 'warn']('login.outcome', {
      [Attr.COMPONENT]: 'cmd-remote-login',
      [Attr.OPERATION]: 'remote.login',
      [Attr.STATUS]: ok ? 'ok' : 'failed',
      ...(ok ? {} : { [Attr.ERROR_KIND]: outcome.reason ?? 'login_failed' }),
      reason: outcome.reason ?? '',
      exit_code: outcome.exitCode,
      duration_ms: Date.now() - startedAt,
    })
    return outcome
  }, { component: 'cmd-remote-login' })
}

/**
 * The body of {@link remoteLogin}, outside its span.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ login?: typeof loginWithBrowser, seed?: typeof seedLoginGateway, enroll?: typeof enrollCentralSink, waitForAttach?: typeof waitForClientAttach, compact?: boolean, binPath?: string, fetchImpl?: typeof fetch }} deps
 * @returns {Promise<LoginOutcome>}
 */
async function remoteLoginLane(argv, ctx, deps) {
  const tokenFileArg = valueFlag(argv, '--token-file')
  const tokenFile = tokenFileArg.value
  if (tokenFileArg.present && !tokenFile) {
    ctx.stderr.write('hyp remote login: --token-file expects a path\n')
    return { exitCode: 2, reason: 'usage' }
  }
  const orgArg = valueFlag(argv, '--org')
  const org = orgArg.value
  if (orgArg.present && !org) {
    ctx.stderr.write('hyp remote login: --org expects an org name\n')
    return { exitCode: 2, reason: 'usage' }
  }
  const hostArg = valueFlag(argv, '--host')
  const host = hostArg.value
  if (hostArg.present && !host) {
    ctx.stderr.write('hyp remote login: --host expects a host label\n')
    return { exitCode: 2, reason: 'usage' }
  }
  // The strict gate runs after the three value-flag checks above so their
  // flag-specific wording ("--org expects an org name") survives; what it
  // adds is the refusal for everything neither they nor the readers below
  // name, which used to be dropped in silence.
  const gate = parseCoreCommandArgv('remote login', argv, ctx)
  // `code: 0` is the help path, which printed usage and signed nobody in, so
  // it gets its own reason: 'ok' would tell a LoginOutcome reader the sign-in
  // succeeded (LLP 0179#outcome), and the wizard branches on that.
  if (!gate.ok) {
    if (gate.code === 0) return { exitCode: 0, reason: 'help' }
    return { exitCode: gate.code, reason: 'usage' }
  }
  // Read the target and the mode flags out of what the gate parsed, never out
  // of argv. The codec also accepts the `--flag=true` form for a boolean, so
  // `argv.includes('--no-forward')` was false for `--no-forward=true`: a token
  // the gate had just blessed, dropped in silence, and the machine enrolled
  // for fleet forwarding against an explicit opt-out. Same class the `report`
  // group closed for `--json` and `--yes`.
  // A bare `hyp remote login` (no target) signs in to the default target: an
  // explicit query.default_remote, else the shipped built-in central server.
  // @ref LLP 0062#bare-remote [implements]: bare `remote login` resolves the default target, the companion of bare `--remote`
  const named = /** @type {string | undefined} */ (gate.params.name)
  const snapshot = await readRemoteSnapshot(ctx)
  const name = snapshot.resolve(named)
  const forceBrowser = gate.params.browser === true
  const noBrowser = gate.params['no-browser'] === true
  // Enrollment opt-outs (LLP 0063): --no-forward signs in for queries only;
  // --no-daemon provisions the sink but leaves the service install by hand.
  const noForward = gate.params['no-forward'] === true
  const noDaemon = gate.params['no-daemon'] === true
  // `--force` is `hyp daemon install`'s own flag, forwarded: keep a temporary
  // CLI when a global one cannot be established (LLP 0404).
  const force = gate.params.force === true

  const stdin = /** @type {any} */ (ctx.stdin ?? process.stdin)
  const stdinPiped = !!stdin && !stdin.isTTY
  // Static path: an explicit token file, or a piped token unless a browser
  // mode flag forces the authorization-code flow.
  const useStatic = !!tokenFile || (stdinPiped && !forceBrowser && !noBrowser)

  if (useStatic) {
    // --org/--host only apply to the browser flow; say so rather than silently drop them.
    if (org) {
      ctx.stderr.write('note: --org is ignored with a static token (it applies to the browser login flow)\n')
    }
    if (host) {
      ctx.stderr.write('note: --host is ignored with a static token (it applies to the browser login flow)\n')
    }
    return runStaticLogin(name, tokenFile, stdin, ctx, { remotes: snapshot.remotes, legacy: snapshot.legacyOf(name), fetchImpl: deps.fetchImpl })
  }

  // Browser flow. `--no-browser` selects it explicitly ("print the URL instead
  // of opening one"), so the flag wins outright: with it set we never read stdin
  // as a static token. A piped token *without* a browser-mode flag already took
  // the static path above (`useStatic`), so nothing is swallowed silently there;
  // only an explicit `--no-browser` ignores a pipe, by design.
  return runBrowserLogin(name, { remotes: snapshot.remotes, org, host, noBrowser, noForward, noDaemon, force, compact: deps.compact === true, binPath: deps.binPath }, ctx, {
    login: deps.login ?? loginWithBrowser,
    seed: deps.seed ?? seedLoginGateway,
    enroll: deps.enroll ?? enrollCentralSink,
    waitForAttach: deps.waitForAttach ?? waitForClientAttach,
  })
}

/**
 * Return the positional arguments in order, skipping flags and the value slot
 * of any value-taking flag (so e.g. `--org acme` is not read as a positional).
 * The one parser every `remote` subcommand uses (and the `report` group,
 * which shares this file's flag conventions), so a value flag added to any
 * of them never misreads its value as a positional.
 *
 * @param {string[]} argv
 * @param {Set<string>} [valueFlags]
 * @returns {string[]}
 */
export function positionals(argv, valueFlags = new Set()) {
  /** @type {string[]} */
  const out = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('-')) {
      if (valueFlags.has(a)) i++ // consume its value (`--flag value`; `--flag=value` carries its own)
      continue
    }
    out.push(a)
  }
  return out
}

/**
 * Read a value-taking flag in either `--flag value` or `--flag=value` form. The
 * `=` form is accepted because the rest of the CLI takes it (e.g. core_commands'
 * `--token-file=`), so `login prod --org=acme` must not silently drop the org and
 * fall through to a no-org browser flow. In the space form a following token that
 * is itself a flag (or absent) is not a value, so the caller can report "expects
 * a value"; in the `=` form the value is explicit (even `''`, which the caller
 * rejects).
 *
 * @param {string[]} argv
 * @param {string} flag e.g. `--org`
 * @returns {{ present: boolean, value: string | undefined }}
 */
export function valueFlag(argv, flag) {
  const eq = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === flag) {
      const next = argv[i + 1]
      return { present: true, value: next !== undefined && !next.startsWith('-') ? next : undefined }
    }
    if (a.startsWith(eq)) return { present: true, value: a.slice(eq.length) }
  }
  return { present: false, value: undefined }
}

/**
 * The static-token path (LLP 0033, unchanged behavior): read a token from
 * `--token-file` or piped stdin and store it as a `kind: 'static'` record.
 *
 * @param {string} name
 * @param {string | undefined} tokenFile
 * @param {any} stdin
 * @param {CommandRunContext} ctx
 * @param {{ remotes: Record<string, { url: string }>, legacy?: string, fetchImpl?: typeof fetch }} service what the `hsa_` branch needs: the target's URL, its earlier credential name, and the exchange's fetch seam
 * @returns {Promise<LoginOutcome>}
 * @ref LLP 0058#d8 [implements]: static token stays the documented headless fallback
 */
async function runStaticLogin(name, tokenFile, stdin, ctx, service) {
  /** @type {string} */
  let token
  try {
    token = tokenFile
      ? (await fs.readFile(tokenFile, 'utf8')).trim()
      : (await readAllStdin(stdin)).trim()
  } catch (err) {
    ctx.stderr.write(`hyp remote login: ${err instanceof Error ? err.message : String(err)}\n`)
    return { exitCode: 1, reason: 'login_failed' }
  }
  if (!token) {
    ctx.stderr.write('hyp remote login: empty token\n')
    // Non-TTY stdin without a browser-mode flag routes here even when no
    // token was piped; point at the browser flow it bypassed.
    if (!tokenFile) {
      ctx.stderr.write('  (to sign in with a browser instead, re-run with --browser)\n')
    }
    return { exitCode: 2, reason: 'usage' }
  }

  if (hasServiceTokenPrefix(token)) return persistServiceToken(name, token, ctx, service)
  return persistStaticToken(name, token, ctx)
}

/**
 * @param {string} name
 * @param {string} legacy
 * @param {CommandRunContext} ctx
 * @returns {LoginOutcome}
 */
function refuseLegacySession(name, legacy, ctx) {
  ctx.stderr.write(`hyp remote login: a login is stored for '${name}' under its earlier name '${legacy}', which an older hyp would use instead of the service token - run 'hyp remote remove ${name}' first, or store the service token in its own HYP_HOME\n`)
  return { exitCode: 2, reason: 'usage' }
}

/**
 * Store an org service secret (LLP 0547 D4): refuse a malformed one locally,
 * exchange it once so a revoked or mistyped secret fails here rather than at
 * the first query, then store it with the JWT it bought as `kind: 'service'`.
 * The secret is never printed.
 *
 * @param {string} name
 * @param {string} token a non-empty, trimmed token carrying the `hsa_` prefix
 * @param {CommandRunContext} ctx
 * @param {{ remotes: Record<string, { url: string }>, legacy?: string, fetchImpl?: typeof fetch }} service
 * @returns {Promise<LoginOutcome>}
 * @ref LLP 0547#remote-login [implements]: exchange before storing, so the server's refusal code surfaces at login
 */
async function persistServiceToken(name, token, ctx, { remotes, legacy, fetchImpl }) {
  if (!isServiceTokenShape(token)) {
    ctx.stderr.write("hyp remote login: the token starts with 'hsa_' but is not a whole service token - copy it again from HypAware\n")
    return { exitCode: 2, reason: 'usage' }
  }
  const entry = Object.hasOwn(remotes, name) ? remotes[name] : undefined
  if (!entry) {
    ctx.stderr.write(`hyp remote login: '${name}' is not a configured target - add it with 'hyp remote add ${name} <url>' before storing a service token\n`)
    return { exitCode: 2, reason: 'usage' }
  }
  const identityBase = deriveIdentityBase(entry.url)
  if (!identityBase) {
    ctx.stderr.write(`hyp remote login: cannot derive the identity endpoint from '${entry.url}'\n`)
    return { exitCode: 2, reason: 'usage' }
  }
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  // An older hyp does not read a service record, and falls back to the
  // session stored under this target's earlier name; refuse while one is
  // there, so no hyp queries as that person in place of the service account.
  // This early read only saves an exchange: the write below rechecks under
  // the store lock, since a session can land while the exchange is awaited.
  if (legacy !== undefined) {
    /** @type {Record<string, unknown>} */
    let creds
    try {
      creds = await readCredentials(stateDir)
    } catch (err) {
      ctx.stderr.write(`hyp remote login: ${err instanceof Error ? err.message : String(err)}\n`)
      return { exitCode: 1, reason: 'store_failed' }
    }
    if (Object.hasOwn(creds, legacy)) return refuseLegacySession(name, legacy, ctx)
  }
  /** @type {Awaited<ReturnType<typeof exchangeServiceToken>>} */
  let exchanged
  try {
    exchanged = await exchangeServiceToken({ identityBase, serviceToken: token, fetchImpl })
  } catch (err) {
    ctx.stderr.write(`hyp remote login: ${serviceRefusal(err, name) ?? (err instanceof Error ? err.message : String(err))}\n`)
    return { exitCode: 1, reason: 'login_failed' }
  }
  /** @type {boolean} */
  let stored
  try {
    stored = await writeServiceRecord(stateDir, name, { secret: token, ...exchanged }, { unlessStored: legacy })
  } catch (err) {
    logStoreFailure('service_token', err)
    ctx.stderr.write(`hyp remote login: ${err instanceof Error ? err.message : String(err)}\n`)
    return { exitCode: 1, reason: 'store_failed' }
  }
  if (!stored) return refuseLegacySession(name, /** @type {string} */ (legacy), ctx)
  ctx.stdout.write(`stored service token for '${name}'${exchanged.org ? ` (org ${exchanged.org})` : ''}\n`)
  return { exitCode: 0, reason: 'ok' }
}

/**
 * Store an already-read static token to the 0600 store and print the
 * confirmation, with a nudge when the target isn't configured. Shared by the
 * `--token-file`/piped static path and the `--no-browser`-with-a-piped-token
 * peek.
 *
 * @param {string} name
 * @param {string} token a non-empty, trimmed token
 * @param {CommandRunContext} ctx
 * @returns {Promise<LoginOutcome>}
 */
async function persistStaticToken(name, token, ctx) {
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  try {
    await writeToken(stateDir, name, token)
  } catch (err) {
    logStoreFailure('static', err)
    // writeToken now contends for the cross-process credentials lock and can
    // throw a lock timeout; keep the friendly `hyp remote login:` contract.
    ctx.stderr.write(`hyp remote login: ${err instanceof Error ? err.message : String(err)}\n`)
    return { exitCode: 1, reason: 'store_failed' }
  }
  ctx.stdout.write(`stored query-scoped token for '${name}'\n`)

  // A friendly nudge if the target isn't configured: the token still
  // stores (an env override may use it), but a typo here is common.
  const remotes = await readConfiguredRemotes(ctx)
  if (!Object.hasOwn(remotes, name)) {
    ctx.stderr.write(`note: '${name}' is not a configured target - add it with 'hyp remote add ${name} <url>'\n`)
  }
  return { exitCode: 0, reason: 'ok' }
}

/**
 * The browser authorization-code path (LLP 0058 D1/D6/D7). Derives the
 * identity base from the configured target URL's origin, runs the poll-based
 * browser flow (LLP 0342), and stores the resulting OIDC session. When the server also mints a
 * login gateway (LLP 0061), the returned credential is seeded into the
 * matching `central` forward sinks' persisted identity. On a fresh box with
 * no such sink, an enrolling login *provisions* one (LLP 0063) so logs forward
 * from one command, unless `--no-forward` declines it.
 *
 * @param {string} name
 * @param {{ remotes: Record<string, { url: string }>, org?: string, host?: string, noBrowser: boolean, noForward: boolean, noDaemon: boolean, force?: boolean, compact?: boolean, binPath?: string }} opts
 * @param {CommandRunContext} ctx
 * @param {{ login: typeof loginWithBrowser, seed: typeof seedLoginGateway, enroll: typeof enrollCentralSink, waitForAttach: typeof waitForClientAttach }} deps
 * @returns {Promise<LoginOutcome>}
 */
async function runBrowserLogin(name, { remotes, org, host, noBrowser, noForward, noDaemon, force, compact = false, binPath }, ctx, { login, seed, enroll, waitForAttach }) {
  const entry = Object.hasOwn(remotes, name) ? remotes[name] : undefined
  if (!entry) {
    ctx.stderr.write(`hyp remote login: '${name}' is not a configured target - add it first with 'hyp remote add ${name} <url>'\n`)
    ctx.stderr.write("  (or pass a static token with --token-file <path>)\n")
    return { exitCode: 2, reason: 'usage' }
  }
  const identityBase = deriveIdentityBase(entry.url)
  if (!identityBase) {
    ctx.stderr.write(`hyp remote login: target '${name}' has an invalid url (${entry.url})\n`)
    return { exitCode: 2, reason: 'usage' }
  }

  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const log = getLogger('remote-login')
  const step = { [Attr.COMPONENT]: 'cmd-remote-login', host: hostOf(identityBase) }

  // One machine, one server (LLP 0063 D4). Already enrolled to *this* server
  // (a central sink targets its origin) means re-login just re-seeds below, and
  // the enrollment notice would be noise. Enrolled to a *different* server (and
  // not this one) means reject before the browser opens so no auth is wasted:
  // switching is 'hyp leave' then log in again, never one command.
  // @ref LLP 0063#d4 [implements]: pre-auth exclusivity gate, rejecting a login to a new server while enrolled elsewhere
  const targetOrigin = originOf(entry.url)
  const enrollment = await readCentralEnrollment({ stateDir, configPath: localConfigPath(ctx) })
  // Fail the gate CLOSED when it cannot read its own input (#623). A central
  // layer that is on disk but does not load, and one whose path this process
  // cannot even resolve (a pointer that is not a slot symlink, a control
  // directory it cannot list), are both enrollments by every other definition
  // the codebase uses: the layer file still names another org's server, and
  // repairing the pointer or the permissions brings it straight back. Reading
  // either one's zero origins as "not enrolled" would let a *second* org
  // enroll an already-enrolled machine - the one thing D4 exists to prevent.
  // Not enrolled is a control directory with no central layer left in it, and
  // that never reaches here.
  // Refuse instead, and name the state we could not read rather than claiming
  // the machine is not connected, which is precisely what we cannot establish.
  // Rejects a same-origin re-login too: with no readable layer there is no
  // origin to compare against, and 'hyp leave' tears down by path, so the
  // advice is actionable either way.
  if (enrollment.unreadable) {
    log.warn('login.enrollment_gate', { ...step, [Attr.OPERATION]: 'login.enrollment_gate', [Attr.STATUS]: 'failed', [Attr.ERROR_KIND]: 'enrollment_unreadable' })
    ctx.stderr.write(`hyp remote login: the config managed by your team (${enrollment.unreadable.configPath}) cannot be read, so its enrollment cannot be verified\n`)
    ctx.stderr.write(`  ${enrollment.unreadable.message}\n`)
    ctx.stderr.write("  repair it, or disconnect this machine ('hyp leave'), then log in again\n")
    // The D4 gate refused, so it reports the D4 gate's reason (LLP 0179
    // #outcome names `connected_elsewhere` for this gate, not for one of its
    // two messages). The prose keeps the distinction that matters to a human -
    // we could not verify, rather than we verified another server - while the
    // code says only which gate closed, which is all a caller branches on.
    return { exitCode: 2, reason: 'connected_elsewhere' }
  }
  const connectedOrigins = enrollment.origins
  // Same server, not same origin: a machine enrolled under a host the built-in
  // target has since moved away from is enrolled to this server (BUILTIN_ORIGIN_ALIASES).
  const alreadyEnrolled = connectedOrigins.some((origin) => sameServer(origin, entry.url))
  if (!alreadyEnrolled && connectedOrigins.length > 0) {
    log.warn('login.enrollment_gate', { ...step, [Attr.OPERATION]: 'login.enrollment_gate', [Attr.STATUS]: 'failed', [Attr.ERROR_KIND]: 'connected_elsewhere', connected_host: hostOf(connectedOrigins[0]) })
    ctx.stderr.write(`hyp remote login: this machine is connected to ${connectedOrigins[0]}\n`)
    ctx.stderr.write("  disconnect first ('hyp leave'), then log in to the new server\n")
    return { exitCode: 2, reason: 'connected_elsewhere' }
  }

  // Consent is a pre-auth warning, not a prompt (LLP 0063 D3): completing the
  // sign-in is the accepting act. Phrased conditionally because the client
  // can't know pre-auth whether the server will mint a gateway credential.
  // @ref LLP 0063#d3 [implements]: default-on enrollment; the pre-auth notice is the consent surface, never a y/n prompt
  // @ref LLP 0407#dropped [constrained-by]: the notice names two consequences in plain words; the org-config clause is left out by decision
  // Compact (the wizard's join lane, LLP 0135 #join) keeps the notice, its
  // placement, and its conditional phrasing, and drops only the line breaks:
  // one line, still before the browser. The hedge is not shortenable - the
  // client still cannot know pre-auth whether a gateway will be minted, so a
  // flat "signing in sends your logs" is false against a forwarding-off org.
  // The notice names two consequences in plain words: logs go to the target's
  // server (HypAware Cloud or its host, as serverDisplayName names it; the
  // compact sign-in line uses the same name, the wide one keeps the target
  // key), and a background service is installed. D3's third consequence
  // (org config that can attach clients and backfill local history) is left
  // out on purpose: it confused new users more than it informed them, and the
  // wizard's later steps show what gets recorded before anything is written.
  // The '--no-forward' sentence is the one thing left out: the wizard's lane
  // runs a bare login (LLP 0134 #no-token-join) and cannot pass the flag, and
  // the fork already offered the no-forwarding pathway as a choice.
  if (!alreadyEnrolled && !noForward) {
    const destination = serverDisplayName(entry.url)
    if (compact) {
      ctx.stderr.write(`If your org shares logs, signing in connects this machine to your team: your recorded sessions are sent to ${destination} and a background service is installed. Ctrl-C to cancel.\n`)
    } else {
      ctx.stderr.write('If your org shares logs, signing in connects this machine to your team:\n')
      ctx.stderr.write(`  your recorded sessions are sent to ${destination} and a background\n`)
      ctx.stderr.write('  service is installed.\n')
      ctx.stderr.write("  Re-run with --no-forward to sign in for queries only, or Ctrl-C to cancel.\n")
    }
  }

  log.info('login.browser_start', {
    ...step,
    [Attr.OPERATION]: 'login.browser',
    [Attr.STATUS]: 'ok',
    already_enrolled: alreadyEnrolled,
    no_forward: noForward,
    no_browser: noBrowser,
    no_daemon: noDaemon,
  })
  /** @type {OidcSession} */
  let session
  try {
    session = await login({
      identityBase,
      org,
      // The host label is advisory (server-side dedup + admin attribution,
      // LLP 0061 D6): the machine hostname unless overridden with --host.
      host: host ?? os.hostname(),
      // @ref LLP 0630#wire [implements]: a server that knows the id matches on it and shows the name; --host still names the machine
      machineId: readOrCreateMachineId(machineIdPath(stateDir)),
      machineName: host ?? machineName(),
      noBrowser,
      compact,
      print: (line) => ctx.stderr.write(`${line}\n`),
      // Compact announces the sign-in wait with a spinner, so it needs a stream
      // and the env that vetoes animation, same as the attach wait below.
      stdout: ctx.stdout,
      env: ctx.env,
    })
  } catch (err) {
    const callbackError = /** @type {any} */ (err)?.callbackError
    const kind = /** @type {any} */ (err)?.kind
    // A server's refusal can be free text, so only an identifier-shaped
    // `kind` is logged; anything else is named by its error code alone, never
    // its message.
    log.warn('login.browser_failed', {
      ...step,
      [Attr.OPERATION]: 'login.browser',
      [Attr.STATUS]: 'failed',
      [Attr.ERROR_KIND]: typeof kind === 'string' ? safeErrorKind(kind, 'login_refused') : netErrorKind(err, 'login_failed'),
    })
    ctx.stderr.write(`hyp remote login: ${explainLoginError(callbackError, err)}\n`)
    // No headless hint follows: the poll lane already printed the URL to open
    // from any machine before it waited, and a static token cures neither a
    // server too old for the poll lane nor a pickup lost in transit.
    // @ref LLP 0543#no-headless-hint [implements]: a poll-lane failure gets its own explanation and no static-token advice
    // The server's own refusal code, carried out as the reason: this is the
    // fact the wizard used to reconstruct by matching explainLoginError's
    // English back out of stderr (LLP 0179#no-prose-control-flow).
    return { exitCode: 1, reason: loginFailureReason(callbackError, /** @type {any} */ (err)?.kind) }
  }
  // The single-use code is already spent by here, so a write failure (most
  // likely a lock timeout under a concurrent hyp process) is not a login
  // failure: say the sign-in worked but the store did not, without implying
  // the browser flow itself failed.
  try {
    await writeSession(stateDir, name, session)
  } catch (err) {
    logStoreFailure('oidc', err)
    ctx.stderr.write(`hyp remote login: signed in but could not store the session: ${err instanceof Error ? err.message : String(err)}\n`)
    ctx.stderr.write("  (re-run 'hyp remote login' once any other hyp process releases the credentials lock)\n")
    return { exitCode: 1, reason: 'store_failed' }
  }
  // The compact lane is the wizard's, whose lines name the server the way the
  // recap does; the wide lane keeps the target name `hyp remote list` maps,
  // escaped so a hand-edited name cannot leave the terminal in a state that
  // carries into the notice below (#414).
  // @ref LLP 0437#server-name [implements]: the wizard's sign-in line reads as HypAware Cloud or the host, never the target key
  ctx.stdout.write(compact
    ? `✓ Signed in to ${serverDisplayName(entry.url)} as org '${session.org}'\n`
    : `logged in to '${escapeForDisplay(name)}' as org '${session.org}'\n`)

  // No gateway credential (server didn't mint one, or --no-forward): query-only
  // login, nothing to forward. --no-forward with a minted gateway discards it
  // unseeded (LLP 0063 D3) - declining enrollment, not just forwarding.
  if (!session.gateway) return { exitCode: 0, reason: 'ok' }
  if (noForward) {
    // --no-forward declines *new* enrollment; it cannot un-enroll a machine
    // that already forwards (that is `hyp leave`). Tell the truth for each case
    // rather than always claiming "not enrolled".
    if (alreadyEnrolled) {
      ctx.stdout.write("note: --no-forward - signed in for queries only; this machine stays enrolled and keeps forwarding (run 'hyp leave' to stop)\n")
    } else {
      ctx.stdout.write('note: --no-forward - signed in for queries only; this machine is not enrolled and will not forward logs\n')
    }
    return { exitCode: 0, reason: 'ok' }
  }

  // One login, two credentials (LLP 0061 D1): the gateway credential seeds the
  // matching central forward sinks so the user forwards without a bootstrap
  // token. The query session above is already stored, so a seed failure is
  // reported as exactly that - not a login failure.
  // @ref LLP 0061#d1 [implements]: gateway credential routes to the forward store; the query record is untouched by it
  /** @type {Awaited<ReturnType<typeof seedLoginGateway>>} */
  let seeded
  try {
    seeded = await seed({ stateDir, configPath: localConfigPath(ctx), targetUrl: entry.url, gateway: session.gateway })
  } catch (err) {
    log.warn('login.seed_failed', { ...step, [Attr.OPERATION]: 'login.seed', [Attr.STATUS]: 'failed', [Attr.ERROR_KIND]: netErrorKind(err, 'seed_failed') })
    ctx.stderr.write(`hyp remote login: signed in, but could not seed the forwarding credential: ${err instanceof Error ? err.message : String(err)}\n`)
    return { exitCode: 1, reason: 'seed_failed' }
  }

  // The in-login local-only picker is retired (LLP 0102): enrollment-time
  // privacy refinement is now the first-sync review window plus the
  // hypaware-privacy skill, run afterwards against a settled cache. Login
  // finishes fast; each fork prints the durable-command hint so the CLI floor
  // (`hyp policy set [path] local-only`, `hyp policy set [path] ignore`) stays
  // discoverable.

  // No sink targets this server yet: provision one so login forwards from one
  // command (LLP 0063 D2/D5). enrollCentralSink writes join's sink block, seeds
  // this identity into it, and finishes with join's daemon install.
  // @ref LLP 0063#d2 [implements]: an enrolling login provisions the central sink the dead-end note used to only describe
  if (seeded.length === 0) {
    // The forward sink joins '/v1/ingest/...' onto its url, so it must be the
    // server origin, not the '<origin>/mcp' query target we logged in against.
    const centralUrl = targetOrigin ?? entry.url
    // Open the first-sync review window before provisioning: the daemon this
    // enroll installs attaches and backfills, and its first export ticks could
    // otherwise forward captured history the user has not yet reviewed - a
    // one-time, unretractable leak (LLP 0069 R6). The hold marker lands BEFORE
    // enrollCentralSink so no daemon tick can beat it onto disk, and it runs to
    // its absolute deadline with no early release (LLP 0101 #no-release): there
    // is no finally clear. The deadline is bounded (next local 11:59pm), so a
    // crashed or abandoned login can never stall exports past it. Best-effort:
    // a failed marker write degrades to today's behavior (no hold) rather than
    // failing the login. `hyp join` and re-logins write nothing (LLP 0101
    // #which) - only this attended enrolling fork holds.
    // @ref LLP 0101 [implements]: attended enrolling login writes the hold before enrollCentralSink, no clear-on-exit
    const holdDeadline = await markFirstSyncHoldBestEffort(stateDir)

    /** @type {Awaited<ReturnType<typeof enrollCentralSink>>} */
    let result
    const enrollStarted = Date.now()
    try {
      result = await enroll({ ctx, url: centralUrl, gateway: session.gateway, noDaemon, compact, binPath, force })
    } catch (err) {
      log.warn('login.enroll', {
        ...step,
        [Attr.OPERATION]: 'login.enroll',
        [Attr.STATUS]: 'failed',
        [Attr.ERROR_KIND]: netErrorKind(err, 'enroll_failed'),
        duration_ms: Date.now() - enrollStarted,
      })
      ctx.stderr.write(`hyp remote login: signed in, but enrollment failed: ${err instanceof Error ? err.message : String(err)}\n`)
      return { exitCode: 1, reason: 'enroll_failed' }
    }
    const enrollOk = !result.connectedElsewhere && result.daemonCode === 0
    log[enrollOk ? 'info' : 'warn']('login.enroll', {
      ...step,
      [Attr.OPERATION]: 'login.enroll',
      [Attr.STATUS]: enrollOk ? 'ok' : 'failed',
      ...(enrollOk ? {} : { [Attr.ERROR_KIND]: result.connectedElsewhere ? 'connected_elsewhere' : 'daemon_install_failed' }),
      daemon_code: result.daemonCode,
      no_daemon: noDaemon,
      first_sync_hold: holdDeadline !== null,
      duration_ms: Date.now() - enrollStarted,
    })
    if (result.connectedElsewhere) {
      ctx.stderr.write(`hyp remote login: this machine connected to ${result.connectedElsewhere} during sign-in - not enrolling\n`)
      return { exitCode: 1, reason: 'connected_elsewhere' }
    }
    // Name the server, don't print its URL: every modern terminal autolinks a
    // bare `https://` run (there is no escape that suppresses it), and this
    // origin is a service endpoint, so the click lands on `unknown_path`
    // (#391). Scope: this rule binds the *success* surfaces - this line and the
    // privacy block - not the error paths above and below, where the origin is
    // the fact you need to act on (which server to `hyp leave`) and a label
    // would not do. Those still print bare origins, and deliberately so.
    //
    // The wide lane pairs the name with its lookup: `name` can come from
    // `effectiveDefaultRemote` on a bare login, so it is not always something
    // the user typed, and no other line in that lane recovers the URL. The
    // compact lane (the wizard's join) says nothing here: the wizard's recap
    // states what syncs, naming the server as "HypAware Cloud" or its host,
    // a moment later (LLP 0437 #recap, #server-name).
    // Revisit if the server root ever becomes a real landing page.
    // @ref LLP 0100#requirements [implements]: R1a - the forwarding line names the target by its configured name and prints no URL
    if (!compact) {
      ctx.stdout.write(`forwarding logs to ${trustNoticeServer(name)}\n`)
      ctx.stdout.write("  (run 'hyp remote list' to see its URL)\n")
    }
    // Print the deadline once, ahead of every exit branch below (--no-daemon,
    // a failed daemon install, or the normal attach-wait path): the hold and
    // its deadline are already committed to disk regardless of how the daemon
    // install itself goes, so the message stays true in all three. Absent only
    // when the best-effort marker write above failed (LLP 0100 R1's message
    // rides the hold, never invents one that was not actually written).
    // Compact prints the deadline alone; the rest of R1 lands after it. On the
    // ordinary attended close `hyp sync`'s own plan carries the skill hint and
    // the release verb, and the wizard's narration stands down for it
    // (`offerFollows`). On every path that skips the offer (aborts,
    // non-interactive, dry runs, and `narrateEnrolledAbort`) the wizard's
    // closing privacy narration carries them instead. Either way the full
    // block here would say everything twice on the same run.
    // The line states the deadline and the fact the hold guarantees, and
    // nothing about being prompted: the send-now offer (LLP 0203) runs only on
    // an attended, uncancelled, non-dry close, and at the deadline itself the
    // hold simply lapses (LLP 0101 #no-release). A promise of an ask here
    // would be false on exactly the paths where it would matter.
    // @ref LLP 0100#requirements [constrained-by]: R1 - compact carries the deadline; the skill hint and the release verb land after it, from `hyp sync`'s plan on the attended close and from the wizard's narration on every path that skips the offer
    // @ref LLP 0407#dropped: the backfill statement is no longer made on the attended close
    if (holdDeadline !== null && compact) {
      ctx.stderr.write(`✓ Nothing uploads until you say so, or ${formatFirstSyncDeadline(holdDeadline)} at the latest\n`)
    } else if (holdDeadline !== null) {
      ctx.stderr.write(firstSyncHoldMessage(holdDeadline, name))
    }
    // Without the daemon there is nothing to wait on: it is what pulls the org
    // config and runs the attach reconcile. Say what is left to do and stop.
    if (noDaemon) {
      ctx.stdout.write("daemon install skipped (--no-daemon); run 'hyp daemon install' to finish enrolling\n")
      if (!compact) ctx.stderr.write(DURABLE_HINT)
      return { exitCode: 0, reason: 'ok' }
    }
    // The exit code stays the installer's, so a script still sees a failure,
    // and `daemon_incomplete` tells the wizard that the sign-in nonetheless
    // completed (LLP 0179#outcome, "the other exception the other way").
    if (result.daemonCode !== 0) {
      ctx.stderr.write(daemonIncompleteNote(process.platform, 'enrolled'))
      if (!compact) ctx.stderr.write(DURABLE_HINT)
      return { exitCode: result.daemonCode, reason: 'daemon_incomplete' }
    }
    // The daemon is installed; it now pulls the org config and auto-attaches any
    // clients it enables (LLP 0044). Wait for that first reconcile so we report
    // the real capture state instead of guessing - the follow-up (server LLP
    // 0043) made auto-attach the primary path, so the old unconditional
    // "nothing is captured yet" was stale on every login. Timing out just means
    // nothing attached (no org config, or a slow pull): fall back to `hyp
    // status`, never silent (LLP 0061 D4).
    // @ref LLP 0063#login-config-pull [implements]: report attach ground truth by waiting on the reconcile, replacing the interim pre-pull hint
    // Announce the wait: the reconcile is async and can take the full budget on a
    // no-config / slow-pull org, and blocking silently even briefly reads as a
    // hang. One line on stderr before we start polling, then the result below.
    // Compact: the same wait behind a spinner that clears itself, so the line
    // that announced the wait is not left behind once the answer is in.
    if (!compact) ctx.stderr.write(`waiting for the daemon to attach clients (up to ${Math.round(ATTACH_WAIT_DEFAULT_MS / 1000)}s)...\n`)
    const wait = () => waitForAttach({ env: ctx.env })
    const attached = compact
      ? await withSpinner({ stdout: ctx.stdout, env: ctx.env, label: 'Attaching clients...' }, wait)
      : await wait()
    // Compact reports nothing: the wizard's recap says what is recorded,
    // and its finish step attaches the clients itself.
    if (!compact) {
      ctx.stdout.write(attached === null
        ? "Check 'hyp status' for capture activity.\n"
        : attached.length > 0
          ? `capturing ${attached.join(', ')}\n`
          : "no clients attached yet - check 'hyp status', or run 'hyp client attach <client>' to capture\n")
    }
    if (!compact) ctx.stderr.write(DURABLE_HINT)
    return { exitCode: 0, reason: 'ok' }
  }

  // A matching sink already existed: this was a re-seed (already enrolled).
  for (const s of seeded) {
    // Never silent about a displaced identity (LLP 0061 D4). A re-login over a
    // prior login seed for the same server is idempotent (the server dedups to
    // the same gateway), so only a different provenance is worth a note.
    if (s.replaced && !(s.replaced.origin === 'login' && s.replaced.central_url === s.centralUrl)) {
      const provenance = s.replaced.origin === 'login' ? 'login-minted' : 'bootstrap-minted'
      const from = s.replaced.central_url && s.replaced.central_url !== s.centralUrl
        ? ` for ${s.replaced.central_url}`
        : ''
      ctx.stderr.write(`note: this replaced a ${provenance} gateway identity${from} (was gateway ${s.replaced.gateway_id})\n`)
    }
    // Same server, different organization: the one re-login that is not
    // idempotent, because the server mints a gateway in the new org. Earlier
    // sessions stay behind on purpose (they may belong to the previous org),
    // so say what moves and name the explicit replay.
    // @ref LLP 0607#command [constrained-by]: retained history reaches a new organization only through the attended replay
    const previousOrg = s.replaced ? bearerOrgClaim(s.replaced.jwt) : null
    if (previousOrg !== null && previousOrg !== session.org) {
      ctx.stderr.write(`note: this machine now sends to org '${session.org}' (it was sending to org '${previousOrg}')\n`)
      ctx.stderr.write(`  sessions not sent yet go to org '${session.org}' too; sessions already sent stay with org '${previousOrg}'; 'hyp sync --history all' sends them if you want that\n`)
    }
  }

  // Already-enrolled machine (re-login / re-seed): a prior daemon has run and is
  // already forwarding, so there is no "first" sync to defer - this fork writes
  // no hold (LLP 0101 #which). The durable CLI floor stays discoverable, and
  // compact suppresses it on this exit as on the three above - otherwise a
  // wizard join onto an already-enrolled machine prints, mid-checklist, the
  // one tip the compact lane exists to keep off it.
  if (!compact) ctx.stderr.write(DURABLE_HINT)
  return { exitCode: 0, reason: 'ok' }
}

/**
 * Log a credential-store failure by the record kind and the error's code
 * (`EACCES`, `ENOSPC`, a lock timeout's fallback), never the record.
 *
 * @param {'oidc' | 'static' | 'service_token'} recordKind
 * @param {unknown} err
 */
function logStoreFailure(recordKind, err) {
  getLogger('remote-login').warn('login.store_failed', {
    [Attr.COMPONENT]: 'cmd-remote-login',
    [Attr.OPERATION]: 'login.store',
    [Attr.STATUS]: 'failed',
    [Attr.ERROR_KIND]: netErrorKind(err, 'store_failed'),
    backend: 'file',
    record_kind: recordKind,
  })
}

/**
 * The D7 messages that describe a *definitive* login rejection: retrying the
 * same bare login cannot fix any of them. For `no_membership` and
 * `org_not_permitted` an admin has to act; for `org_selection_required` (a
 * multi-org account with no selector) the user has to pick an org via
 * `hyp remote login --org <name>`, which the wizard's bare login cannot supply.
 *
 * Prose, and nothing else. These were exported so the wizard could recognize
 * a refusal by substring-matching them out of captured stderr, which made
 * English load-bearing; `loginFailureReason` reports the same distinctions as
 * codes now, so these can be reworded freely.
 * @ref LLP 0179#no-prose-control-flow [implements]: the messages stop being API
 */
const LOGIN_NO_MEMBERSHIP_MESSAGE = 'this account is not a member of any org on this server - ask an admin to invite you'
const LOGIN_ORG_NOT_PERMITTED_MESSAGE = 'the selected org is not permitted for this account - check the --org name'
const LOGIN_ORG_SELECTION_MESSAGE = 'this account has more than one org - re-run with --org <name> to choose one'

/**
 * The reason code behind a failed sign-in: the server-surfaced callback error
 * (LLP 0058 D7) when there was one, otherwise a local failure - a poll
 * timeout, a network error, an abandoned browser flow - which is retriable and
 * so is not one of the definitive refusals.
 *
 * The `default` covers a code we do not model (a new server refusal, or a raw
 * OAuth error): retriable is the safe reading, since the alternative tells a
 * user to stop trying over a code we do not understand.
 *
 * With no callback error, the poller's own typed `kind` names the one local
 * failure that is not retriable: a server that predates the poll endpoint.
 * It is read only there, so a server refusal can never be reported as one.
 *
 * @param {string | undefined} callbackError
 * @param {string | undefined} [kind] the poller's error kind, when it threw the error
 * @returns {LoginOutcome['reason']}
 * @ref LLP 0179#outcome [implements]: the D7 code the terminal explains, reported rather than re-derived
 * @ref LLP 0543#typed [implements]: `no_poll_endpoint` comes from the poller's kind, never from `callbackError` or the message
 */
function loginFailureReason(callbackError, kind) {
  if (!callbackError) return kind === 'no_poll_endpoint' ? 'no_poll_endpoint' : 'login_failed'
  switch (callbackError) {
    case 'no_membership':
      return 'no_membership'
    case 'org_not_permitted':
      return 'org_not_permitted'
    case 'org_selection_required':
      return 'org_selection_required'
    case 'access_denied':
      return 'denied'
    default:
      return 'login_failed'
  }
}

/**
 * Translate a server-surfaced callback `error` (D7) into a clear message. The
 * client never sees the user's org list, so `org_selection_required` instructs
 * a re-run with `--org` rather than enumerating.
 *
 * @param {string | undefined} callbackError
 * @param {unknown} err
 * @returns {string}
 * @ref LLP 0058#d7 [implements]: org selector errors explained; never enumerate the user's orgs
 */
function explainLoginError(callbackError, err) {
  switch (callbackError) {
    case 'access_denied':
      return 'login was denied at the provider'
    case 'no_membership':
      return LOGIN_NO_MEMBERSHIP_MESSAGE
    case 'org_selection_required':
      return LOGIN_ORG_SELECTION_MESSAGE
    case 'org_not_permitted':
      return LOGIN_ORG_NOT_PERMITTED_MESSAGE
    default:
      return err instanceof Error ? err.message : String(err)
  }
}

/** LLP 0298#mint's lifetime for the CI enrollment token, in days. */
const ENROLLMENT_EXPIRES_DAYS = 365

/**
 * The enrollment mint's server ceiling, in days. Checked in the enrollment
 * branch rather than the shared schema: the agent mint's ceiling is a
 * per-deployment setting with no upper bound, so a schema maximum would refuse
 * values that server accepts (LLP 0494#cli-mint). It also keeps an exponent
 * like `1e30`, which passes `Number.isInteger`, off the wire (issue #972).
 */
const ENROLLMENT_MAX_EXPIRES_DAYS = 3650

/**
 * `hyp remote mint [name] [--scope query] [--label <label>] [--expires-days <n>]`:
 * mint a long-lived CI enrollment token against the target server and print it
 * once. With `--scope query` it mints a personal agent token instead
 * ({@link runAgentMint}).
 *
 * The token is the CI counterpart of an operator-distributed bootstrap token
 * (LLP 0063 D6): the server binds it to one gateway row created at mint time,
 * and every CI run that `hyp join`s with it exchanges it for its own
 * short-lived gateway JWT against that same shared gateway, so the secret in
 * CI never rotates. The caller authenticates with their logged-in OIDC
 * session; the request rides the shared one-shot refresh + retry policy
 * (LLP 0058 D5).
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ fetchImpl?: typeof fetch }} [deps] test seam for the mint request
 * @returns {Promise<number>}
 * @ref LLP 0298#mint [implements]: user-minted CI token from the logged-in session; printed once, 365-day default expiry
 */
export async function runRemoteMint(argv, ctx, deps = {}) {
  const gate = parseCoreCommandArgv('remote mint', argv, ctx)
  if (!gate.ok) return gate.code
  // Bare `hyp remote mint` targets the default remote, like bare `remote login`.
  // @ref LLP 0062#bare-remote [implements]: bare `remote mint` resolves the default target
  const named = /** @type {string | undefined} */ (gate.params.name)
  const label = /** @type {string | undefined} */ (gate.params.label)
  if (gate.params.scope === 'query') {
    return runAgentMint({ named, label, expiresDays: /** @type {number | undefined} */ (gate.params['expires-days']) }, ctx, deps)
  }
  // The schema (LLP 0293) owns the minimum; the ceiling is this branch's, like
  // the default: the agent mint sends neither and takes the server's.
  const expiresDays = /** @type {number | undefined} */ (gate.params['expires-days']) ?? ENROLLMENT_EXPIRES_DAYS
  if (expiresDays > ENROLLMENT_MAX_EXPIRES_DAYS) {
    ctx.stderr.write(`hyp remote mint: --expires-days expects an integer from 1 to ${ENROLLMENT_MAX_EXPIRES_DAYS} (got ${expiresDays})\n`)
    ctx.stderr.write(`usage: ${coreUsage('remote mint')}\n`)
    return 2
  }
  const { remotes, legacyOf, resolve } = await readRemoteSnapshot(ctx)
  const name = resolve(named)
  const entry = Object.hasOwn(remotes, name) ? remotes[name] : undefined
  if (!entry) {
    ctx.stderr.write(`hyp remote mint: unknown remote target '${name}' - add it with 'hyp remote add ${name} <url>'\n`)
    return 2
  }
  const identityBase = deriveIdentityBase(entry.url)
  if (!identityBase) {
    ctx.stderr.write(`hyp remote mint: cannot derive the identity endpoint from '${entry.url}'\n`)
    return 2
  }
  // The recipe must name the server BASE, not the registered target URL. A
  // target may legitimately be registered as `<base>/v1/mcp` (LLP 0084 D2, and
  // the shape docs/CLI_REFERENCE.md shows for `hyp remote add`), and `hyp join`
  // stores its url argument verbatim as the central sink url, which central's
  // IdentityClient then resolves `/v1/identity/bootstrap` against. Pasting the
  // registered URL through would 404 every CI run while minting here still
  // worked, since deriveIdentityBase already reduces to the origin.
  const joinTarget = new URL(entry.url).origin
  const doFetch = deps.fetchImpl ?? /** @type {typeof fetch | undefined} */ (globalThis.fetch)
  if (typeof doFetch !== 'function') {
    ctx.stderr.write(`hyp remote mint: ${NO_FETCH_MESSAGE}\n`)
    return 1
  }

  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const legacyTarget = legacyOf(name)
  /** @type {Awaited<ReturnType<typeof resolveAccessJwt>>} */
  let resolved
  try {
    resolved = await resolveAccessJwt({ target: name, legacyTarget, env: ctx.env, stateDir, identityBase, fetchImpl: deps.fetchImpl })
  } catch (err) {
    const { sessionExpired, message } = describeRefreshError(err, name)
    ctx.stderr.write(`hyp remote mint: ${message}\n`)
    return sessionExpired ? 2 : 1
  }
  if (!resolved.ok) {
    ctx.stderr.write(`hyp remote mint: ${resolved.error}\n`)
    return 2
  }
  // Minting needs a person's session; the server refuses a service JWT too.
  if (resolved.kind === 'service') {
    ctx.stderr.write(`hyp remote mint: '${name}' holds a service token, which cannot mint - sign in as a person with 'hyp remote login ${name}'\n`)
    return 2
  }

  /** @param {string} token @returns {Promise<{ authFailed: boolean, value: { ok: true, response: Response } | { ok: false, error: string } }>} */
  const op = async (token) => {
    /** @type {Response} */
    let response
    try {
      response = await doFetch(`${identityBase}/mint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ expires_days: expiresDays, ...(label !== undefined ? { label } : {}) }),
      })
    } catch (err) {
      return { authFailed: false, value: { ok: false, error: err instanceof Error ? err.message : String(err) } }
    }
    return { authFailed: response.status === 401, value: { ok: true, response } }
  }

  /** @type {{ ok: true, value: { ok: true, response: Response } | { ok: false, error: string }, authFailed: boolean } | { ok: false, error: string }} */
  let out
  try {
    out = await attachWithRefresh({
      resolved,
      refresh: () => resolveAccessJwt({ target: name, legacyTarget, env: ctx.env, stateDir, identityBase, fetchImpl: deps.fetchImpl, forceRefresh: true }),
      op,
    })
  } catch (refreshErr) {
    const { sessionExpired, message } = describeRefreshError(refreshErr, name)
    ctx.stderr.write(`hyp remote mint: ${message}\n`)
    return sessionExpired ? 2 : 1
  }
  if (!out.ok) {
    ctx.stderr.write(`hyp remote mint: ${out.error}\n`)
    return 2
  }
  if (out.authFailed) {
    // A 401 that survives the retry is ambiguous here for the same reason it is
    // on the reports plane (LLP 0155 #write-401): this server answers 401, not
    // 403, to a live session that lacks a scope, so the 403 branch below never
    // fires for that case. Naming only expiry would send a user who cannot mint
    // round the re-login loop forever, so say both causes.
    if (isRefreshable(resolved)) {
      ctx.stderr.write(
        `hyp remote mint: '${name}' refused the credential (HTTP 401) - your session may have expired ` +
          `(re-run 'hyp remote login ${name}'), or your account may not be permitted to mint CI tokens; ` +
          `ask a server admin\n`,
      )
      return 1
    }
    const { message, exitCode } = describeAuthRejection({ target: name, status: 401, resolved })
    ctx.stderr.write(`hyp remote mint: ${message}\n`)
    return exitCode
  }
  if (!out.value.ok) {
    ctx.stderr.write(`hyp remote mint: ${out.value.error}\n`)
    return 1
  }

  const response = out.value.response
  if (response.status === 404) {
    ctx.stderr.write(`hyp remote mint: '${name}' does not support minting CI tokens (HTTP 404) - the server may predate this feature\n`)
    return 1
  }
  if (response.status === 403) {
    ctx.stderr.write(`hyp remote mint: '${name}' refused to mint (HTTP 403) - your account may not be permitted to mint CI tokens; ask a server admin\n`)
    return 1
  }
  /** @type {string} */
  let text = ''
  try {
    text = await response.text()
  } catch {
    // fall through to the shape checks below with an empty body
  }
  if (!response.ok) {
    ctx.stderr.write(`hyp remote mint: mint failed (HTTP ${response.status})${text ? ` - ${text.slice(0, 200)}` : ''}\n`)
    return 1
  }
  /** @type {any} */
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  const token = isPlainObject(json) && typeof json.token === 'string' && json.token.length > 0 ? json.token : undefined
  if (!token) {
    ctx.stderr.write(`hyp remote mint: the server's mint response carried no token\n`)
    return 1
  }
  const gatewayId = isPlainObject(json) && typeof json.gateway_id === 'string' ? json.gateway_id : undefined
  // The identity plane sends `expires_at` as a Unix epoch-second, not an ISO
  // string, and `/mint` is a sibling of `/token` (LLP 0298 D3), so reuse the
  // one normalization instead of pattern-matching a string here. Display only:
  // the token is shown once, so an unreadable expiry is dropped rather than
  // allowed to fail the print that carries the secret.
  const expiresAt = isPlainObject(json) ? readExpiry(json.expires_at) : undefined

  // The token goes to stdout alone; every advisory line goes to stderr, as the
  // first-sync consent block above already does. `hyp remote mint > ci.token`
  // and `TOKEN=$(hyp remote mint)` are the natural ways to move a printed
  // secret, and a banner captured into the secret store is not recoverable:
  // the token is never shown again, and re-minting creates a second gateway
  // row (LLP 0298 D2).
  const detail = [gatewayId ? `gateway ${gatewayId}` : '', expiresAt ? `expires ${expiresAt}` : ''].filter(Boolean).join(', ')
  ctx.stderr.write(`minted CI token for '${name}'${detail ? ` (${detail})` : ''}\n`)
  ctx.stdout.write(`${token}\n`)
  ctx.stderr.write('store it in your CI secrets now - it is not shown again\n')
  ctx.stderr.write('CI recipe:\n')
  // The token reaches `hyp join` on stdin, never as an argv positional: it is a
  // long-lived shared secret, and `hyp join`'s own help and CLI reference both
  // say a positional token lands in shell history and process listings - which
  // on a CI runner means `ps` and any `set -x` trace.
  ctx.stderr.write(`  setup:    printf '%s' "$HYP_CI_TOKEN" | hyp join ${joinTarget} --no-daemon\n`)
  // Exit 75 is the staged restart a foreground daemon cannot do for itself
  // (LLP 0017), so the recipe relaunches on it and keeps any other exit code.
  // @ref LLP 0017#staged-restart-for-config-replacement [constrained-by]: the invoker of a foreground daemon loops on 75
  ctx.stderr.write('            ( rc=75; while [ "$rc" -eq 75 ]; do hyp daemon run && rc=0 || rc=$?; done; exit "$rc" ) &\n')
  ctx.stderr.write('  teardown: hyp sync --yes\n')
  return 0
}

/**
 * Render an identity `expires_at` for display, or `undefined` when the server
 * omitted it or sent something unreadable.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
function readExpiry(value) {
  if (value === undefined || value === null) return undefined
  try {
    return expiryTimestamp(value, 'expires_at')
  } catch {
    return undefined
  }
}

/** The path hypaware-server serves a member's own agent tokens at. */
const AGENT_TOKENS_PATH = '/v1/org/tokens/mine'

/**
 * The agent-token endpoint `<base>/v1/org/tokens/mine`, from the one
 * registered target URL: the API base, not the identity base the enrollment
 * mint posts to. A target registered as `<base>/v1/mcp` (LLP 0084 D2) has
 * that suffix stripped first, as the reports endpoint does; the target's own
 * query string is dropped, since the route takes the org from the session.
 * Returns `null` for an unparseable URL.
 *
 * @param {string} url
 * @returns {string | null}
 */
function agentTokensEndpoint(url) {
  /** @type {URL} */
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  let base = parsed.pathname.replace(/\/+$/, '')
  if (base.endsWith('/v1/mcp')) base = base.slice(0, -'/v1/mcp'.length)
  return `${parsed.origin}${base}${AGENT_TOKENS_PATH}`
}

/**
 * One request on the caller's own agent tokens, through the session client
 * `hyp remote mint` already uses: `resolveAccessJwt` for the bearer, one
 * forced refresh and retry on a 401 (LLP 0058 D5). Writes nothing under
 * HYP_HOME beyond what a due session refresh already writes.
 *
 * The answer comes back parsed for the caller to map; the refusals every
 * agent-token command shares are written here (exit 1), so the three
 * commands word them alike.
 *
 * @param {{ command: string, named: string | undefined, method: string, suffix?: string, body?: Record<string, unknown> }} request
 * @param {CommandRunContext} ctx
 * @param {{ fetchImpl?: typeof fetch }} deps
 * @returns {Promise<{ ok: true, status: number, json: any, retryAfter: string | null, bearerOrg: string | null, server: string, name: string } | { ok: false, code: number }>}
 */
async function agentTokensRequest({ command, named, method, suffix = '', body }, ctx, deps) {
  const fail = (/** @type {string} */ line, /** @type {number} */ code) => {
    ctx.stderr.write(`hyp ${command}: ${line}\n`)
    return /** @type {{ ok: false, code: number }} */ ({ ok: false, code })
  }
  const { remotes, legacyOf, resolve } = await readRemoteSnapshot(ctx)
  const name = resolve(named)
  const entry = Object.hasOwn(remotes, name) ? remotes[name] : undefined
  if (!entry) return fail(`unknown remote target '${name}' - add it with 'hyp remote add ${name} <url>'`, 2)
  const identityBase = deriveIdentityBase(entry.url)
  const endpoint = agentTokensEndpoint(entry.url)
  if (!identityBase || !endpoint) return fail(`cannot derive the server endpoint from '${entry.url}'`, 2)
  const doFetch = deps.fetchImpl ?? /** @type {typeof fetch | undefined} */ (globalThis.fetch)
  if (typeof doFetch !== 'function') return fail(NO_FETCH_MESSAGE, 1)

  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const legacyTarget = legacyOf(name)
  /** @type {Awaited<ReturnType<typeof resolveAccessJwt>>} */
  let resolved
  try {
    resolved = await resolveAccessJwt({ target: name, legacyTarget, env: ctx.env, stateDir, identityBase, fetchImpl: deps.fetchImpl })
  } catch (err) {
    const { sessionExpired, message } = describeRefreshError(err, name)
    return fail(message, sessionExpired ? 2 : 1)
  }
  if (!resolved.ok) {
    // A person who connected only through an MCP client such as Claude holds
    // no session here, and /v1/org/tokens/mine refuses every other credential.
    if (method !== 'POST') {
      return fail(
        `${resolved.error}\n` +
          `an MCP connection made only through a client such as Claude has no session on this computer: ` +
          `sign in with 'hyp remote login ${name}' to list or revoke it here, or remove HypAware from the client's connectors`,
        2,
      )
    }
    return fail(resolved.error, 2)
  }

  // The bearer of the last attempt, the one the answer below belongs to.
  let sentToken = ''
  /** @param {string} token @returns {Promise<{ authFailed: boolean, value: { ok: true, response: Response } | { ok: false, error: string } }>} */
  const op = async (token) => {
    sentToken = token
    /** @type {Response} */
    let response
    try {
      response = await doFetch(`${endpoint}${suffix}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch (err) {
      return { authFailed: false, value: { ok: false, error: err instanceof Error ? err.message : String(err) } }
    }
    return { authFailed: response.status === 401, value: { ok: true, response } }
  }

  /** @type {{ ok: true, value: { ok: true, response: Response } | { ok: false, error: string }, authFailed: boolean } | { ok: false, error: string }} */
  let out
  try {
    out = await attachWithRefresh({
      resolved,
      refresh: () => resolveAccessJwt({ target: name, legacyTarget, env: ctx.env, stateDir, identityBase, fetchImpl: deps.fetchImpl, forceRefresh: true }),
      op,
    })
  } catch (refreshErr) {
    const { sessionExpired, message } = describeRefreshError(refreshErr, name)
    return fail(message, sessionExpired ? 2 : 1)
  }
  if (!out.ok) return fail(out.error, 2)
  if (out.authFailed) {
    // @ref LLP 0494#refusals [implements]: a 401 that survives the retry means sign in again; a static or env credential has no sid, so its line names the browser login that gets one
    if (isRefreshable(resolved)) {
      return fail(`'${name}' refused the session (HTTP 401) - sign in again with 'hyp remote login ${name}'`, 1)
    }
    if (resolved.source === 'env') {
      // The override read may be the one under the built-in's old name.
      const envVar = !ctx.env[remoteTokenEnvVar(name)] && legacyTarget !== undefined ? remoteTokenEnvVar(legacyTarget) : remoteTokenEnvVar(name)
      return fail(
        `'${name}' refused the ${envVar} override (HTTP 401) - agent tokens need a session; ` +
          `unset it and sign in with 'hyp remote login ${name}'`,
        1,
      )
    }
    return fail(
      `'${name}' refused the stored static token (HTTP 401) - agent tokens need a session; ` +
        `sign in with the browser: 'hyp remote login ${name}'`,
      1,
    )
  }
  if (!out.value.ok) return fail(out.value.error, 1)

  const response = out.value.response
  /** @type {string} */
  let text = ''
  try {
    text = await response.text()
  } catch {
    // an unreadable body maps like an empty one
  }
  /** @type {any} */
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  if (response.status === 403 || response.status === 404) {
    const error = errorCode(json)
    // @ref LLP 0494#refusals [implements]: one line per server code, exit 1
    if (error === 'browser_session') {
      return fail(`the credential stored for '${name}' is a browser session - run 'hyp remote login ${name}' from the CLI`, 1)
    }
    if (error === 'read_only_session') {
      return fail(`this session cannot ${method === 'POST' ? 'mint agent tokens' : 'manage agent tokens'} (it is read-only or an impersonation)`, 1)
    }
    // An older server has no /mine arms, so the request falls to its org
    // admin gate (403 role_required for a member) or past it (404 for an
    // admin). A 404 that names unknown_org_token is the revoke's own answer.
    if (error === 'role_required' || (response.status === 404 && error !== 'unknown_org_token')) {
      return fail(`'${name}' does not serve agent tokens yet (HTTP ${response.status}) - the server predates them`, 1)
    }
  }
  return {
    ok: true,
    status: response.status,
    json,
    retryAfter: response.headers?.get?.('retry-after') ?? null,
    bearerOrg: bearerOrgClaim(sentToken),
    server: serverLabel(name, remotes),
    name,
  }
}

/**
 * How a message names the server a remote target points at: the server's own
 * name (HypAware Cloud for the built-in), with the local remote name added
 * only when more than one remote is configured, so the server alone could be
 * the wrong one to read.
 *
 * @param {string} name
 * @param {Record<string, { url: string }>} remotes
 * @returns {string}
 * @ref LLP 0552#messages [implements]: the server's name, the remote name only when several are configured
 */
function serverLabel(name, remotes) {
  const server = serverDisplayName(remotes[name].url)
  return Object.keys(remotes).length > 1 ? `${server} ('${name}')` : server
}

/**
 * The `org` claim of a bearer JWT, read for display only: the server scopes
 * /v1/org/tokens/mine by the org its verified claims name, so the bearer that
 * got the answer is the one source that names it. Null for a token that is
 * not a JWT or carries no org.
 *
 * @param {string} token
 * @returns {string | null}
 */
function bearerOrgClaim(token) {
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return isPlainObject(claims) && typeof claims.org === 'string' && claims.org !== '' ? claims.org : null
  } catch {
    return null
  }
}

/**
 * The `error` code of a server refusal body, if it carries one.
 *
 * @param {unknown} json
 * @returns {string | undefined}
 */
function errorCode(json) {
  return isPlainObject(json) && typeof json.error === 'string' ? json.error : undefined
}

/**
 * A refusal the commands below do not name, worded from the server's code and
 * detail.
 *
 * @param {string} what
 * @param {number} status
 * @param {unknown} json
 * @returns {string}
 */
function genericRefusal(what, status, json) {
  const error = errorCode(json)
  const detail = isPlainObject(json) && typeof json.detail === 'string' ? json.detail.slice(0, 200) : ''
  return `${what} failed (HTTP ${status}${error ? ` ${error}` : ''})${detail ? ` - ${detail}` : ''}`
}

/**
 * `hyp remote mint [name] --scope query [--label <label>] [--expires-days <n>]`:
 * mint the caller a personal agent token, a standalone credential that reads
 * and publishes as them after their session has ended, and print it once.
 *
 * @param {{ named: string | undefined, label: string | undefined, expiresDays: number | undefined }} args
 * @param {CommandRunContext} ctx
 * @param {{ fetchImpl?: typeof fetch }} deps
 * @returns {Promise<number>}
 * @ref LLP 0494#cli-mint [implements]: POST <api base>/v1/org/tokens/mine; the body is {} plus ttl_seconds only when asked and label when given, so the server owns the default lifetime
 */
async function runAgentMint({ named, label, expiresDays }, ctx, deps) {
  const command = 'remote mint'
  const answer = await agentTokensRequest({
    command,
    named,
    method: 'POST',
    body: {
      ...(expiresDays !== undefined ? { ttl_seconds: expiresDays * 86400 } : {}),
      ...(label !== undefined ? { label } : {}),
    },
  }, ctx, deps)
  if (!answer.ok) return answer.code
  const { status, json, name } = answer
  if (status < 200 || status >= 300) {
    const error = errorCode(json)
    const detail = isPlainObject(json) && typeof json.detail === 'string' ? json.detail.slice(0, 200) : ''
    /** @type {string} */
    let line
    if (status === 400 && error === 'invalid_label') {
      line = `the label must be 1 to 64 letters, digits, spaces, '.', '_' or '-'${detail ? ` (${detail})` : ''}`
    } else if (status === 400 && error === 'invalid_ttl' && detail) {
      // The server names its ceiling, a per-deployment setting the CLI does not copy.
      line = detail
    } else if (status === 429 && error === 'token_limit' && answer.retryAfter === null) {
      line = `you have ten live agent tokens on ${answer.server} - list them with 'hyp remote tokens ${name}' and revoke one`
    } else if (status === 429 && error === 'token_limit') {
      // The retained bound counts revoked tokens too, so revoking frees
      // nothing; the server's detail says when the next one frees.
      line = `${detail || 'too many unexpired agent tokens'} (retry after ${answer.retryAfter}s)`
    } else {
      line = genericRefusal('mint', status, json)
    }
    ctx.stderr.write(`hyp ${command}: ${line}\n`)
    return 1
  }
  const token = isPlainObject(json) && typeof json.token === 'string' && json.token.length > 0 ? json.token : undefined
  if (!token) {
    ctx.stderr.write(`hyp ${command}: the server's mint response carried no token\n`)
    return 1
  }
  const jti = typeof json.jti === 'string' ? json.jti : undefined
  const mintedLabel = typeof json.label === 'string' ? json.label : undefined
  const expiresAt = readExpiry(json.expires_at)
  const detail = [jti ? `jti ${jti}` : '', mintedLabel ? `label ${mintedLabel}` : '', expiresAt ? `expires ${expiresAt}` : ''].filter(Boolean).join(', ')
  const revoke = `hyp remote tokens revoke ${jti ?? '<jti>'}${name === effectiveDefaultRemote(ctx.config) ? '' : ` --remote ${name}`}`
  // @ref LLP 0494#cli-mint [implements]: stdout is the token alone; nothing is kept client-side, so this print is its only copy
  ctx.stderr.write(`minted agent token for ${answer.server}${detail ? ` (${detail})` : ''}\n`)
  ctx.stdout.write(`${token}\n`)
  ctx.stderr.write(
    "it reads the org's recorded history and can mark recommendations, publish reports and delete reports, " +
      `as you, until it expires or is revoked with '${revoke}'\n`,
  )
  ctx.stderr.write('store it in the secret store of the agent or CI job that needs it now - it is not shown again\n')
  // @ref LLP 0494#cli-mint [implements]: the token is for headless use; a member at their own computer already has their session
  ctx.stderr.write(`at your own computer you do not need one: 'hyp mcp serve --remote ${name}' uses your session\n`)
  return 0
}

/**
 * `hyp remote tokens [name] [--json]`: the caller's own agent tokens on a
 * target, revoked ones included until they expire, then their own live MCP
 * OAuth connections. Never a token value: the server holds none to return.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ fetchImpl?: typeof fetch }} [deps] test seam for the request
 * @returns {Promise<number>}
 * @ref LLP 0494#cli-tokens [implements]: GET /v1/org/tokens/mine, printing jti, label, created, expires and revoked
 * @ref LLP 0494#cli-connections [implements]: the same reply's connections, printing id, client, org, created and expires
 */
export async function runRemoteTokens(argv, ctx, deps = {}) {
  const command = 'remote tokens'
  const gate = parseCoreCommandArgv(command, argv, ctx)
  if (!gate.ok) return gate.code
  const named = /** @type {string | undefined} */ (gate.params.name)
  const answer = await agentTokensRequest({ command, named, method: 'GET' }, ctx, deps)
  if (!answer.ok) return answer.code
  const { name } = answer
  if (answer.status < 200 || answer.status >= 300) {
    ctx.stderr.write(`hyp ${command}: ${genericRefusal('listing', answer.status, answer.json)}\n`)
    return 1
  }
  const rows = isPlainObject(answer.json) && Array.isArray(answer.json.tokens) ? answer.json.tokens : undefined
  if (!rows) {
    ctx.stderr.write(`hyp ${command}: the server's token list was unreadable\n`)
    return 1
  }
  // Named fields only, so a field a later server adds is never printed by
  // accident.
  const tokens = rows.filter(isPlainObject).map((t) => ({
    jti: typeof t.jti === 'string' ? t.jti : '',
    ...(typeof t.label === 'string' ? { label: t.label } : {}),
    mintedAt: typeof t.mintedAt === 'string' ? t.mintedAt : null,
    exp: typeof t.exp === 'number' ? t.exp : null,
    revoked: t.revoked === true,
    revokedAt: typeof t.revokedAt === 'string' ? t.revokedAt : null,
  }))
  // A server that predates MCP connections sends no array; that lists none.
  const connectionRows = isPlainObject(answer.json) && Array.isArray(answer.json.connections) ? answer.json.connections : []
  const org = answer.bearerOrg
  const connections = connectionRows.filter(isPlainObject).map((c) => ({
    id: typeof c.id === 'string' ? c.id : '',
    client: typeof c.client_name === 'string' ? c.client_name : typeof c.redirect_host === 'string' ? c.redirect_host : null,
    org,
    createdAt: typeof c.created_at === 'string' ? c.created_at : null,
    expiresAt: typeof c.expires_at === 'string' ? c.expires_at : null,
  }))
  if (gate.params.json === true) {
    ctx.stdout.write(JSON.stringify({ tokens, connections }, null, 2) + '\n')
    return 0
  }
  if (tokens.length === 0) {
    ctx.stdout.write(`no agent tokens on ${answer.server} - mint one with 'hyp remote mint ${name} --scope query'\n`)
  } else {
    ctx.stdout.write('jti\tlabel\tcreated\texpires\trevoked\n')
    for (const t of tokens) {
      const revoked = t.revoked ? t.revokedAt ?? 'yes' : 'no'
      ctx.stdout.write(`${t.jti}\t${t.label ?? '-'}\t${t.mintedAt ?? '-'}\t${readExpiry(t.exp) ?? '-'}\t${revoked}\n`)
    }
  }
  if (connections.length > 0) {
    ctx.stdout.write(`\nMCP connections on ${answer.server}:\n`)
    ctx.stdout.write('id\tclient\torg\tcreated\texpires\n')
    for (const c of connections) {
      ctx.stdout.write(`${c.id}\t${escapeForDisplay(c.client ?? '-')}\t${c.org ?? '-'}\t${c.createdAt ?? '-'}\t${c.expiresAt ?? '-'}\n`)
    }
  }
  return 0
}

/**
 * `hyp remote tokens revoke <jti> [--remote <name>]`: revoke one of the
 * caller's own agent tokens, or one of their MCP connections by its id (the
 * route takes both). The server answers a second revoke of the same id with
 * 200 again.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ fetchImpl?: typeof fetch }} [deps] test seam for the request
 * @returns {Promise<number>}
 * @ref LLP 0494#cli-tokens [implements]: DELETE /v1/org/tokens/mine/<jti>, the member's own revoke
 * @ref LLP 0494#cli-connections [implements]: a connection id rides the same DELETE; the reply names it as id, not jti
 */
export async function runRemoteTokensRevoke(argv, ctx, deps = {}) {
  const command = 'remote tokens revoke'
  const gate = parseCoreCommandArgv(command, argv, ctx)
  if (!gate.ok) return gate.code
  const jti = /** @type {string} */ (gate.params.jti)
  const named = /** @type {string | undefined} */ (gate.params.remote)
  const answer = await agentTokensRequest({ command, named, method: 'DELETE', suffix: `/${encodeURIComponent(jti)}` }, ctx, deps)
  if (!answer.ok) return answer.code
  const { name } = answer
  if (answer.status === 404) {
    ctx.stderr.write(`hyp ${command}: ${answer.server} has no agent token or MCP connection ${jti} of yours - list them with 'hyp remote tokens ${name}'\n`)
    return 1
  }
  if (answer.status < 200 || answer.status >= 300) {
    ctx.stderr.write(`hyp ${command}: ${genericRefusal('revoke', answer.status, answer.json)}\n`)
    return 1
  }
  const json = answer.json
  // The server mints connection ids as `oauth-<hex>`; the prefix names one
  // even from a server whose reply does not.
  const connection = jti.startsWith('oauth-') || (isPlainObject(json) && typeof json.id === 'string' && typeof json.jti !== 'string')
  ctx.stdout.write(`revoked ${connection ? 'connection' : 'agent token'} ${jti} on ${answer.server}\n`)
  return 0
}

/**
 * `hyp remote list`: targets + token status (`stored` / `env` / `missing`),
 * never the token itself.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runRemoteList(argv, ctx) {
  const parsed = parseCoreCommandArgv('remote list', argv, ctx)
  if (!parsed.ok) return parsed.code
  const json = parsed.params.json === true
  const { remotes, legacyOf } = await readRemoteSnapshot(ctx)
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const stored = await readCredentials(stateDir)
  const names = Object.keys(remotes).sort()

  /** @param {string} name */
  const tokenStatus = (name) => {
    const legacy = legacyOf(name)
    const keys = legacy === undefined ? [name] : [name, legacy]
    if (keys.some((key) => typeof ctx.env[remoteTokenEnvVar(key)] === 'string' && ctx.env[remoteTokenEnvVar(key)])) return 'env'
    return keys.some((key) => Object.hasOwn(stored, key) && stored[key]) ? 'stored' : 'missing'
  }

  if (json) {
    ctx.stdout.write(JSON.stringify(
      names.map((name) => ({ name, url: remotes[name].url, token: tokenStatus(name) })),
      null,
      2
    ) + '\n')
    return 0
  }
  if (names.length === 0) {
    ctx.stdout.write("no remote targets configured - add one with 'hyp remote add <name> <url>'\n")
    return 0
  }
  for (const name of names) {
    ctx.stdout.write(`  ${name}\t${remotes[name].url}\ttoken: ${tokenStatus(name)}\n`)
  }
  return 0
}

/**
 * `hyp remote remove <name>`: drop the target from config + its stored token.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 */
export async function runRemoteRemove(argv, ctx) {
  const parsed = parseCoreCommandArgv('remote remove', argv, ctx)
  if (!parsed.ok) return parsed.code
  let name = String(parsed.params.name)
  let removedConfig = false
  /** @type {string | undefined} */
  let legacy
  const configPath = localConfigPath(ctx)
  try {
    await mutateLocalConfig(configPath, (config) => {
      // Resolved from the file this edit holds, so the name, the entry deleted
      // and the credentials cleared below all mean the same target.
      const snapshot = /** @type {any} */ ({ query: { remotes: ownRemotes(config) } })
      name = canonicalRemoteName(name, snapshot)
      legacy = legacyCredentialName(name, snapshot)
      if (isPlainObject(config.query) && isPlainObject(config.query.remotes) && Object.hasOwn(config.query.remotes, name)) {
        delete config.query.remotes[name]
        removedConfig = true
        if (config.query.default_remote === name) delete config.query.default_remote
      }
    })
  } catch (err) {
    ctx.stderr.write(`hyp remote remove: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  let removedToken = false
  try {
    removedToken = await removeToken(stateDir, name)
    // A session stored under the built-in's old name is this target's too.
    if (legacy !== undefined && (await removeToken(stateDir, legacy))) removedToken = true
  } catch (err) {
    // removeToken now contends for the cross-process credentials lock and can
    // throw a lock timeout. The config edit above already landed, so report the
    // partial state rather than letting a raw error escape.
    ctx.stderr.write(`hyp remote remove: ${err instanceof Error ? err.message : String(err)}\n`)
    if (removedConfig) {
      ctx.stderr.write(`  (removed '${name}' from config; its stored token could not be removed)\n`)
    }
    return 1
  }
  if (!removedConfig && !removedToken) {
    ctx.stderr.write(`hyp remote remove: no target or token named '${name}'\n`)
    return 1
  }
  ctx.stdout.write(`removed remote '${name}'${removedToken ? ' (config + token)' : ' (config)'}\n`)
  return 0
}

/* ---------- helpers ---------- */

/**
 * @param {CommandRunContext} ctx
 * @returns {string}
 */
function localConfigPath(ctx) {
  if (ctx.env.HYP_CONFIG) return path.resolve(ctx.env.HYP_CONFIG)
  return defaultConfigPath(readObservabilityEnv(ctx.env).hypHome)
}

/**
 * Read the configured `query.remotes` from the local config file (raw, so a
 * malformed-but-readable file still surfaces what targets exist).
 *
 * @param {CommandRunContext} ctx
 * @returns {Promise<Record<string, { url: string }>>}
 */
async function readConfiguredRemotes(ctx) {
  return (await readRemoteSnapshot(ctx)).remotes
}

/**
 * The configured targets and, from the same read of the config file, the
 * target a typed name (or, with none, the default) means and the old name its
 * credential may still be stored under (legacyCredentialName). One snapshot
 * for all three, so a config edit landing mid-command cannot pair a
 * credential stored for the built-in with some other server's URL, or act on
 * a target other than the one the URL belongs to.
 *
 * @ref LLP 0552#credentials [implements]: the fallback's eligibility and the URL it is sent to come from one config read
 * @param {CommandRunContext} ctx
 * @returns {Promise<{ remotes: Record<string, { url: string }>, resolve: (named: string | undefined) => string, legacyOf: (name: string) => string | undefined }>}
 */
async function readRemoteSnapshot(ctx) {
  // Ship the built-in targets under any user-defined ones, so `remote login`
  // and `remote list` see the central server even before a `remote add`; a
  // user entry of the same name overrides it.
  // Built-ins first, user entries appended, and a later pair for the same
  // name wins. `Object.fromEntries` rather than an `out[name] = ...` loop
  // because a target named `__proto__` would otherwise set this map's
  // prototype: the entry vanishes, and the prototype's keys then answer
  // lookups for names nobody configured. Callers still read through
  // `Object.hasOwn`, since the names they look up are operator-supplied too.
  /** @type {[string, { url: string }][]} */
  const pairs = Object.entries(BUILTIN_REMOTES)
  const raw = await readLocalConfigRaw(localConfigPath(ctx))
  const own = ownRemotes(raw)
  for (const [name, entry] of Object.entries(own)) {
    if (isPlainObject(entry) && typeof entry.url === 'string') pairs.push([name, { url: entry.url }])
  }
  const snapshot = /** @type {any} */ ({ query: { remotes: own, default_remote: isPlainObject(raw.query) ? raw.query.default_remote : undefined } })
  return {
    remotes: Object.fromEntries(pairs),
    resolve: (named) => named === undefined ? effectiveDefaultRemote(snapshot) : canonicalRemoteName(named, snapshot),
    legacyOf: (name) => legacyCredentialName(name, snapshot),
  }
}

/**
 * The user's own `query.remotes` map from a raw config file, or an empty map.
 *
 * @param {any} config
 * @returns {Record<string, unknown>}
 */
function ownRemotes(config) {
  return isPlainObject(config.query) && isPlainObject(config.query.remotes) ? config.query.remotes : {}
}

/**
 * Create-or-augment the local config file with `mutate`. Reads the raw JSON
 * (preserving the user's file), applies the mutation, and writes atomically.
 *
 * @param {string} configPath
 * @param {(config: any) => void} mutate
 * @returns {Promise<void>}
 */
async function mutateLocalConfig(configPath, mutate) {
  const config = await readLocalConfigRaw(configPath)
  if (config.version === undefined) config.version = 2
  mutate(config)
  await atomicWriteJson(configPath, config)
}

/**
 * @param {string} configPath
 * @returns {Promise<any>}
 */
async function readLocalConfigRaw(configPath) {
  let raw
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch (err) {
    if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return { version: 2 }
    throw err
  }
  try {
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : { version: 2 }
  } catch {
    throw new Error(`local config is not valid JSON: ${configPath}`)
  }
}

