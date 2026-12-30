// @ts-check

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'

import {
  claudeTranscriptPathForSession,
  claudeTranscriptPaths,
  computeSessionForkFingerprint,
  forkAncestorIds,
} from '../../../../src/core/claude/transcript_fingerprint.js'
import { readRolloutSessionMeta } from '../../../../src/core/codex/rollout_session_meta.js'
import { configuredGatewayEndpoint } from '../../../../src/core/config/gateway_endpoint.js'
import { SESSION_IGNORE_ROUTE } from '../../../../src/core/control/session_ignore.js'
import {
  hasOwnSessionForkFingerprint,
  hasSessionIgnoreMarker,
  writeSessionForkFingerprint,
} from '../../../../src/core/control/session_ignore_store.js'
import {
  resolveLiveControlRouteEndpointsFromStatus,
  resolveLiveGatewayEndpointFromStatus,
} from '../../../../src/core/daemon/status.js'
import { readObservabilityEnv } from '../../../../src/core/observability/env.js'

/**
 * @import { CommandRunContext, PluginActivationContext } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { SessionEndpointResolution, SessionIdResolution, SessionMutationOutcome, SessionStatusOutcome, SessionStatusReport } from './types.js'
 */

/**
 * @param {PluginActivationContext} ctx
 * @param {string} pluginName
 */
export function registerSessionCommands(ctx, pluginName) {
  if (ctx.commands.get('session ignore')) return
  for (const command of [
    {
      name: 'session ignore',
      summary: 'Stop recording this AI session on every local recorder (saved until explicitly unignored)',
      usage: 'hyp session ignore [session-id] [--json]',
      run: runSessionIgnore,
    },
    {
      name: 'session unignore',
      summary: 'Resume recording this AI session',
      usage: 'hyp session unignore [session-id] [--json]',
      run: runSessionUnignore,
    },
    {
      name: 'session status',
      summary: 'Report whether this AI session is being dropped right now (fails closed)',
      usage: 'hyp session status [session-id] [--json]',
      run: runSessionStatus,
    },
  ]) {
    ctx.commands.register({
      ...command,
      plugin: pluginName,
      category: 'capture-movement',
      audience: 'everyday',
    })
  }
}

const CONTROL_PATH = '/_hypaware/ignore/session'

/**
 * The recorder's `total`, worded so it cannot be read as a second verdict on
 * this session: "not ignored (1 ignored)" looked like a contradiction.
 *
 * @param {number | null | undefined} total
 * @returns {string}
 */
function ignoreListCount(total) {
  return `${total} session${total === 1 ? '' : 's'} on its ignore list`
}

/**
 * The same lifetime note appears beside every confirmed read and write.
 *
 * Whether a fork escapes the opt-out is a per-session fact, not a property of
 * the verb, so it is left to the two `FORK_*_NOTE` lines below rather than
 * warned about here for every id alike.
 * @ref LLP 0403#contract [implements]: persistence replaces restart expiry.
 * @ref LLP 0637#receipt [implements]: the fork claim is per session
 */
const SESSION_IGNORE_NOTE =
  'this opt-out survives daemon restarts until `hyp session unignore`.'

/**
 * Printed beside a confirmed ignore whose fork fingerprint was stored: a
 * forked copy of this conversation is recognised and excluded by the managed
 * client hook before its first exchange.
 * @ref LLP 0637#receipt [implements]
 */
const FORK_ARMED_NOTE =
  'fork:    a fork of this session (`claude --fork-session`, `/branch`) is excluded automatically where the managed hook runs - it recognises lines this session wrote and ignores the new session id before its first exchange; the session it was forked from and its other forks are not affected.'

/**
 * Printed instead when nothing could be fingerprinted. Same fail-closed shape
 * as every other unconfirmable answer this verb gives: it names what was NOT
 * established rather than staying silent, because silence here reads as the
 * armed case.
 * @ref LLP 0637#receipt [implements]
 */
const FORK_UNCONFIRMED_NOTE =
  'fork:    fork protection is UNCONFIRMED for this id - no Claude transcript with lines of its own is on record for it, so a fork would mint a new session id this opt-out does not cover. Re-check inside the fork with `hyp session status`.'

/**
 * The opt-out is prospective: rows captured before it stay in the cache (and
 * on any remote they already reached). The receipt names the exact purge
 * command, with the resolved id, so removing them is one deliberate step
 * rather than a search through the docs. A session purge also deletes from
 * remotes, so the remote reach is stated rather than hidden behind the hint.
 *
 * @param {string} sessionId
 * @returns {{ command: string, localOnlyCommand: string }}
 */
function sessionPurgeCommands(sessionId) {
  // A dash-led id would parse as a flag after a space, so it binds with `=`.
  const sep = sessionId.startsWith('-') ? '=' : ' '
  const command = `hyp purge --session${sep}${shellArg(sessionId)}`
  return { command, localOnlyCommand: `${command} --local-only` }
}

/**
 * @param {string} sessionId
 * @returns {string}
 */
function sessionPurgeNote(sessionId) {
  const { command, localOnlyCommand } = sessionPurgeCommands(sessionId)
  return `To delete what this session already recorded, run \`${command}\`. It also deletes copies on configured remotes; \`${localOnlyCommand}\` keeps those.`
}

/**
 * The `--json` twin of `sessionPurgeNote`, for an agent to act on.
 *
 * @param {string} sessionId
 */
function sessionPurgeJson(sessionId) {
  const { command, localOnlyCommand } = sessionPurgeCommands(sessionId)
  return {
    earlier_rows: 'retained',
    command,
    command_deletes_remote: true,
    local_only_command: localOnlyCommand,
  }
}

/**
 * Quote an argument for a POSIX shell only when it needs it, so the common
 * uuid prints bare.
 *
 * @param {string} value
 * @returns {string}
 */
function shellArg(value) {
  return /^[A-Za-z0-9._:@%+=,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * What a confirmed `ignored` establishes, carried by the write verbs'
 * `--json` receipt. The control route is a `Set` over opaque tokens: `POST`
 * adds whatever it was handed and `GET` is the same `Set.has`, so neither can
 * establish that the id is one live traffic carries. `status: 'ok'` on its
 * own reads as "done" to the skills that parse it. The human output no longer
 * spells this out (LLP 0463); its headline still says "in the drop set".
 *
 * The reader's `--json` needs no equivalent: it already reports `status` as
 * `ignored` / `not_ignored` / `unknown` beside a tri-state `ignored`, which is
 * a membership answer on its face.
 *
 * @ref LLP 0066#receipt-is-membership [implements]: R14
 */
const MEMBERSHIP_GUARANTEE = 'set_membership'

/**
 * `hyp session status` exit code for a **confirmed** "this session is NOT
 * being dropped" read. Distinct from `SESSION_EXIT_UNKNOWN` on purpose: the
 * whole point of the verb is that "recording, confirmed" and "could not
 * confirm anything" are different answers.
 */
export const SESSION_EXIT_NOT_IGNORED = 1

/** Usage error (bad flag / stray argument). Matches the house convention. */
export const SESSION_EXIT_USAGE = 2

/**
 * `hyp session unignore` refused, and removed nothing: a session it was asked
 * to release is a copy of an ignored session it was not asked to release, so
 * the release would not last. Its own code, so a script can tell it from a
 * usage error (2) without `--json`.
 * @ref LLP 0637#unignore-family [implements]
 */
export const SESSION_EXIT_REFUSED = 4

/**
 * The fail-closed exit code: the gateway could not be reached, no endpoint
 * could be resolved, or the session id could not be determined. The verb
 * reports `unknown` and NEVER `ignored: false`.
 *
 * @ref LLP 0066#readable [implements]: an unconfirmable read is `unknown`,
 * not "not ignored" - conflating the two is what let the opt-out fail open.
 */
export const SESSION_EXIT_UNKNOWN = 3

/** How long to wait on the local control route before giving up. */
const REQUEST_TIMEOUT_MS = 5000

/** Bound on how many rollout files the Codex resolver will inspect. */
const MAX_ROLLOUT_SCAN = 5000

/**
 * Hard cap on a control response body. The route's own answers are a few dozen
 * bytes; anything larger is not the gateway, and buffering it unbounded lets
 * whatever owns the port balloon the CLI's memory. Mirrors the server-side
 * `MAX_BODY_BYTES` in src/core/control/session_ignore.js.
 */
const MAX_RESPONSE_BYTES = 64 * 1024

/**
 * How recently a Codex rollout must have been written for its id to be taken
 * as "the session this invocation is in".
 *
 * A live Codex session appends to its rollout on every turn, and the tool call
 * that runs `hyp session ...` is itself preceded by rollout writes, so the
 * legitimate case is seconds-to-minutes old. A rollout last written hours ago
 * is a FINISHED session: resolving it hands the verb a dead id, and the user is
 * then told a session they are not in is covered.
 */
const MAX_ROLLOUT_AGE_MS = 30 * 60 * 1000

/**
 * The variable in which Codex **states** the thread this process was spawned
 * from. Codex injects it into the environment of every shell/exec tool call and
 * exempts it from `shell_environment_policy.include_only` filtering, so its
 * presence is direct evidence of provenance: the thread that named it spawned
 * this process, and a thread that has ended cannot have spawned it.
 *
 * It carries a **thread** id, which is NOT the key the gateway drops on (that
 * is the session container). So it is used to identify WHICH rollout is live,
 * not as the answer: the answer is read out of that rollout.
 * @ref LLP 0067#cli-session-id
 */
const CODEX_THREAD_ENV = 'CODEX_THREAD_ID'

/**
 * Said on the one refusal a plain terminal reaches: no client stated an id AND
 * nothing on disk records this cwd, so the likeliest cause is that the command
 * was not run inside a session. Deliberately NOT said on the ambiguous refusal
 * below, where rollouts DO record this cwd: there the shell may well be inside
 * one of them, and the remedy is to name the id, not to move.
 */
const NOT_IN_SESSION_HINT =
  'This shell does not look like an AI session: run the command inside the Claude Code or Codex session you mean.'

const IGNORE_USAGE = 'usage: hyp session ignore [session-id] [--json]'
const UNIGNORE_USAGE = 'usage: hyp session unignore [session-id...] [--json]'
const STATUS_USAGE = 'usage: hyp session status [session-id] [--json]'

/**
 * `hyp session ignore` - stop recording this session.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runSessionIgnore(argv, ctx) {
  return runMutation(argv, ctx, 'POST', IGNORE_USAGE)
}

/**
 * `hyp session unignore` - resume recording this session.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runSessionUnignore(argv, ctx) {
  return runUnignore(argv, ctx)
}

/**
 * `hyp session status` - is this session being dropped right now?
 *
 * Fails closed: anything that prevents a confirmed read (no resolvable
 * session id, no resolvable gateway endpoint, an unreachable or unhappy
 * gateway) reports `unknown` with `ignored: null` and exits
 * `SESSION_EXIT_UNKNOWN`. It never degrades to `ignored: false`, which a
 * caller would read as "confirmed: you are being recorded" and, worse, a
 * caller checking for the opposite would read as a completed check.
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 * @ref LLP 0067#cli [implements]: the reader for the session opt-out set
 */
export async function runSessionStatus(argv, ctx) {
  const parsed = parseArgv(argv)
  if (!parsed.ok) {
    ctx.stderr.write(`${parsed.error}\n${STATUS_USAGE}\n`)
    return SESSION_EXIT_USAGE
  }

  const sessionId = parsed.id ?? undefined
  const resolvedId = sessionId
    ? /** @type {SessionIdResolution} */ ({ ok: true, sessionId, source: 'argument' })
    : resolveSessionIdForCli({ env: ctx.env, cwd: ctx.cwd })
  if (!resolvedId.ok) {
    return writeStatus(ctx, parsed.json, {
      status: 'unknown',
      session_id: null,
      session_id_source: null,
      session_id_evidence: null,
      thread_id: null,
      ignored: null,
      total: null,
      endpoint: null,
      endpoint_source: null,
      reason: resolvedId.error,
      recorders: [],
    })
  }

  /** @type {Pick<SessionStatusReport, 'session_id' | 'session_id_source' | 'session_id_evidence' | 'thread_id'>} */
  const who = {
    session_id: resolvedId.sessionId,
    session_id_source: resolvedId.source,
    session_id_evidence: resolvedId.evidence ?? null,
    // Reported beside the answer rather than folded into it: the thread is what
    // Codex states and what the user experiences as "this conversation", while
    // `session_id` is what the drop matches. Reporting only one of the two is
    // how they got conflated in the first place.
    thread_id: resolvedId.threadId ?? null,
  }

  const resolvedTargets = resolveRecorderTargetsForCli(ctx)
  if (resolvedTargets.targets.length === 0) {
    return writeStatus(ctx, parsed.json, {
      ...who,
      status: 'unknown',
      ignored: null,
      total: null,
      endpoint: null,
      endpoint_source: null,
      reason: resolvedTargets.gatewayError ?? 'no live recorder advertises session control',
      recorders: [],
    })
  }
  // A resolvable extra recorder with no resolvable gateway narrows what this
  // answer covers, so say it out loud here for the same reason `runMutation`
  // does: an `ignored` that never asked the gateway must not read as an
  // `ignored` everywhere. stderr, so the `--json` document stays parseable.
  // @ref LLP 0266#milestones [implements]: status and mutations report the same recorder inventory, gaps included
  if (resolvedTargets.gatewayError) {
    ctx.stderr.write(`hyp session: gateway not addressed: ${resolvedTargets.gatewayError}\n`)
  }

  /** @type {SessionStatusOutcome[]} */
  const outcomes = []
  for (const target of resolvedTargets.targets) {
    const result = await controlRequest({
      endpoint: target.endpoint,
      method: 'GET',
      sessionId: resolvedId.sessionId,
    })
    outcomes.push(result.ok
      ? {
          recorder: target.recorder,
          endpoint: target.endpoint,
          endpoint_source: target.endpointSource,
          endpoint_authenticated: false,
          status: result.body.ignored ? 'ignored' : 'not_ignored',
          ignored: result.body.ignored,
          total: result.body.total,
          reason: null,
        }
      : {
          recorder: target.recorder,
          endpoint: target.endpoint,
          endpoint_source: target.endpointSource,
          endpoint_authenticated: false,
          status: 'unknown',
          ignored: null,
          total: null,
          reason: result.error,
        })
  }

  const recording = outcomes.find((outcome) => outcome.status === 'not_ignored')
  const unknown = outcomes.filter((outcome) => outcome.status === 'unknown')
  const status = recording
    ? 'not_ignored'
    : unknown.length > 0
      ? 'unknown'
      : 'ignored'
  const primary = recording ?? outcomes.find((outcome) => outcome.status !== 'unknown') ?? outcomes[0]
  return writeStatus(ctx, parsed.json, {
    ...who,
    status,
    ignored: status === 'unknown' ? null : status === 'ignored',
    total: status === 'unknown' ? null : primary.total,
    endpoint: primary.endpoint,
    endpoint_source: primary.endpoint_source,
    reason: unknown.length > 0
      ? unknown.map((outcome) => `${outcome.recorder} at ${outcome.endpoint}: ${outcome.reason}`).join('; ')
      : null,
    recorders: outcomes,
  })
}

/**
 * Shared body for `ignore` / `unignore`: resolve the id, resolve every
 * recorder hosting the control route, then toggle on each. Mutations fail
 * closed the same way `status` does - an unreachable recorder is an error,
 * never a quiet success - and a PARTIAL success is reported as partial, so
 * "the gateway took it but the claude listener refused" never reads as done.
 *
 * Two kinds of recorder, resolved differently on purpose:
 *
 * - **The gateway** keeps its own two-rung resolution (live daemon status,
 *   else the pinned `listen`), unchanged, because it can run outside a
 *   daemon this command can see.
 * - **Additional recorders** (the claude telemetry listener) are discovered
 *   by the `control_routes` advertisement in a LIVE daemon snapshot. One
 *   that does not appear there is not running, and a listener that is not
 *   running is recording nothing, so it is not addressed and its absence is
 *   not a failure. One that IS addressed and refuses is.
 * @ref LLP 0256#cli-posts-to-both [implements]: every listener that offers
 * the route is addressed, each outcome is reported, partial is not swallowed
 *
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {'POST' | 'DELETE'} method
 * @param {string} usage
 * @returns {Promise<number>}
 */
async function runMutation(argv, ctx, method, usage) {
  const parsed = parseArgv(argv)
  if (!parsed.ok) {
    ctx.stderr.write(`${parsed.error}\n${usage}\n`)
    return SESSION_EXIT_USAGE
  }

  const resolvedId = parsed.id
    ? /** @type {SessionIdResolution} */ ({ ok: true, sessionId: parsed.id, source: 'argument' })
    : resolveSessionIdForCli({ env: ctx.env, cwd: ctx.cwd })
  if (!resolvedId.ok) {
    ctx.stderr.write(`hyp session: ${resolvedId.error}\n`)
    return SESSION_EXIT_UNKNOWN
  }
  return mutateSession(ctx, method, parsed.json, resolvedId)
}

/**
 * `hyp session unignore [session-id...]`: refuse a release that would not
 * hold, then remove each id through the same path as a single one.
 *
 * A session that is a copy of an ignored conversation (a fork of it, or of a
 * fork of it) is ignored again by the managed hook on its next prompt, while
 * the receipt said it was out. So when an ignored ancestor is not among the
 * ids, the verb names it and removes nothing. Releasing an ancestor is never
 * refused: its copies stay ignored, each now under a fingerprint of its own.
 *
 * @ref LLP 0637#unignore-family [implements]: refuse and name the ignored
 * ancestors; one command naming them releases the copy
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
async function runUnignore(argv, ctx) {
  const parsed = parseArgv(argv, { many: true })
  if (!parsed.ok) {
    ctx.stderr.write(`${parsed.error}\n${UNIGNORE_USAGE}\n`)
    return SESSION_EXIT_USAGE
  }
  /** @type {Array<SessionIdResolution & { ok: true }>} */
  const resolved = []
  if (parsed.ids.length === 0) {
    const one = resolveSessionIdForCli({ env: ctx.env, cwd: ctx.cwd })
    if (!one.ok) {
      ctx.stderr.write(`hyp session: ${one.error}\n`)
      return SESSION_EXIT_UNKNOWN
    }
    resolved.push(one)
  } else {
    for (const id of parsed.ids) resolved.push({ ok: true, sessionId: id, source: 'argument' })
  }
  const ids = resolved.map((r) => r.sessionId)

  const stateRoot = readObservabilityEnv(ctx.env).stateDir
  const transcripts = claudeTranscriptPaths(stateRoot)
  const ancestors = ignoredAncestors(stateRoot, transcripts, ids)
  if (ancestors.length > 0) {
    const command = `hyp session unignore -- ${[...ids, ...ancestors].map(shellArg).join(' ')}`
    if (parsed.json) {
      ctx.stdout.write(JSON.stringify({
        status: 'refused',
        reason: 'fork_of_ignored_session',
        session_ids: ids,
        ignored_ancestors: ancestors,
        command,
      }) + '\n')
    } else {
      ctx.stderr.write(
        `hyp session: not unignored: ${ids.length === 1 ? `session ${ids[0]} is a copy` : 'these sessions are copies'} of ${ancestors.length === 1 ? 'ignored session' : 'ignored sessions'} ${ancestors.join(', ')} (a fork of it, or a fork of a fork).\n` +
        `On its next prompt it would be ignored again, because it carries that conversation. To record it, release them together: ${command}\n`
      )
    }
    return SESSION_EXIT_REFUSED
  }

  await rehomeForkFingerprints(stateRoot, transcripts, ids)
  let exit = 0
  for (const resolvedId of resolved) {
    const code = await mutateSession(ctx, 'DELETE', parsed.json, resolvedId)
    if (code > exit) exit = code
  }
  return exit
}

/**
 * The ignored sessions, outside `ids`, that some session in `ids` is a copy
 * of, followed up the chain: the managed hook would add a released copy back
 * on its next prompt while any of them stays ignored. The same match the hook
 * runs, so the refusal says exactly what the hook would do.
 *
 * @param {string} stateRoot
 * @param {Map<string, string>} transcripts
 * @param {string[]} ids
 * @returns {string[]}
 */
function ignoredAncestors(stateRoot, transcripts, ids) {
  try {
    const requested = new Set(ids)
    /** @type {string[]} */
    const found = []
    const queue = [...ids]
    while (queue.length > 0) {
      const id = /** @type {string} */ (queue.pop())
      const transcript = transcripts.get(id) ?? claudeTranscriptPathForSession(stateRoot, id)
      if (!transcript) continue
      for (const ancestor of forkAncestorIds(stateRoot, transcript, id)) {
        if (requested.has(ancestor) || found.includes(ancestor)) continue
        found.push(ancestor)
        queue.push(ancestor)
      }
    }
    return found.sort()
  } catch {
    return []
  }
}

/**
 * Before the sessions in `ids` are released, give each still-ignored copy of
 * them a fingerprint of its own. A fork closed by the hook gets none while an
 * ignored session above it covers its forks; once that one is released, the
 * copy's own lines are what its later forks carry. A copy that has written
 * nothing of its own yet holds only the released conversation, so it gets
 * nothing, and its forks are recorded like the conversation now is.
 *
 * @ref LLP 0637#unignore-family [implements]: a release keeps the forks below it closed
 * @param {string} stateRoot
 * @param {Map<string, string>} transcripts
 * @param {string[]} ids
 * @returns {Promise<void>}
 */
async function rehomeForkFingerprints(stateRoot, transcripts, ids) {
  const released = new Set(ids.filter((id) => hasOwnSessionForkFingerprint(stateRoot, id)))
  if (released.size === 0) return
  for (const [sessionId, transcript] of transcripts) {
    try {
      if (released.has(sessionId) || ids.includes(sessionId)) continue
      if (!hasSessionIgnoreMarker(stateRoot, sessionId) || hasOwnSessionForkFingerprint(stateRoot, sessionId)) continue
      if (!forkAncestorIds(stateRoot, transcript, sessionId).some((id) => released.has(id))) continue
      const fingerprint = await computeSessionForkFingerprint(transcript)
      if ('own' in fingerprint) writeSessionForkFingerprint(stateRoot, sessionId, fingerprint)
    } catch {
      /* one copy that cannot be read loses its own fork protection, never the release */
    }
  }
}

/**
 * One resolved id through every recorder: the write, the fork fingerprint on
 * an ignore, and the receipt.
 *
 * @param {CommandRunContext} ctx
 * @param {'POST' | 'DELETE'} method
 * @param {boolean} json
 * @param {SessionIdResolution & { ok: true }} resolvedId
 * @returns {Promise<number>}
 */
async function mutateSession(ctx, method, json, resolvedId) {
  const parsed = { json }
  const resolvedTargets = resolveRecorderTargetsForCli(ctx)

  // NO recorder at all is the old no-gateway error: nothing would hold the
  // token, so nothing may read as success.
  if (resolvedTargets.targets.length === 0) {
    ctx.stderr.write(`hyp session: ${resolvedTargets.gatewayError ?? 'no live recorder advertises session control'}\n`)
    return SESSION_EXIT_UNKNOWN
  }
  // A resolvable extra recorder with no resolvable gateway is possible only
  // when the live snapshot carries the listener but no bound gateway port:
  // the gateway is not listening, so it records nothing and is not
  // addressed - said out loud rather than silently narrowed.
  if (resolvedTargets.gatewayError) {
    ctx.stderr.write(`hyp session: gateway not addressed: ${resolvedTargets.gatewayError}\n`)
  }

  /** @type {SessionMutationOutcome[]} */
  const outcomes = []
  for (const target of resolvedTargets.targets) {
    const result = await controlRequest({
      endpoint: target.endpoint,
      method,
      sessionId: resolvedId.sessionId,
    })
    outcomes.push(
      result.ok
        ? { ...target, ok: true, ignored: result.body.ignored, total: result.body.total }
        : { ...target, ok: false, error: result.error }
    )
  }

  // Each failure is reported next to the successes, never instead of them:
  // the failed recorder is the one still recording, which is exactly what
  // the user asked to stop.
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      ctx.stderr.write(`hyp session: ${outcome.recorder} at ${outcome.endpoint}: ${outcome.error}\n`)
    }
  }
  const confirmed = outcomes.filter((o) => o.ok)
  if (confirmed.length === 0) return SESSION_EXIT_UNKNOWN
  const allOk = confirmed.length === outcomes.length

  // The first confirmed recorder (the gateway whenever it was addressed)
  // keeps the legacy top-level receipt shape; every recorder's outcome rides
  // beside it, so a consumer of the old fields loses nothing and a consumer
  // of the new field sees the whole write.
  const primary = confirmed[0]

  // Store the fork fingerprint only after a recorder confirmed the write, so
  // a fingerprint never outlives an exclusion that was never taken. A DELETE
  // needs nothing here: each recorder's own `delete` removes the fingerprint
  // beside the marker it removes.
  const forkArmed = method === 'POST' ? await recordForkFingerprint(ctx, resolvedId.sessionId) : undefined

  if (parsed.json) {
    ctx.stdout.write(
      JSON.stringify({
        // `partial` and exit UNKNOWN when an addressed recorder refused: an
        // `ok` over a recorder that is still recording would be the
        // fail-open receipt this verb exists to prevent.
        status: allOk ? 'ok' : 'partial',
        // What the `ok` above is an `ok` about, for the agent parsing this.
        guarantee: MEMBERSHIP_GUARANTEE,
        session_id: resolvedId.sessionId,
        session_id_source: resolvedId.source,
        session_id_evidence: resolvedId.evidence ?? null,
        thread_id: resolvedId.threadId ?? null,
        // The prose notes' machine-readable twin. A `--json` caller is as
        // exposed to an unconfirmed fork as a human reader is, so hiding the
        // answer in the prose branch would leave the automated path believing
        // the armed case.
        // @ref LLP 0637#receipt [implements]
        fork_protection: forkArmed === undefined ? null : (forkArmed ? 'armed' : 'unconfirmed'),
        ignored: primary.ignored,
        total: primary.total,
        endpoint: primary.endpoint,
        endpoint_source: primary.endpointSource,
        // Same field, same constant, on the verbs whose output reads as done.
        // @ref LLP 0166#stated-not-proved [implements]
        endpoint_authenticated: false,
        ...(primary.ignored ? { purge: sessionPurgeJson(resolvedId.sessionId) } : {}),
        recorders: outcomes.map((o) => ({
          recorder: o.recorder,
          endpoint: o.endpoint,
          endpoint_source: o.endpointSource,
          endpoint_authenticated: false,
          ...(o.ok
            ? { status: 'ok', ignored: o.ignored, total: o.total }
            : { status: 'error', error: o.error }),
        })),
      }) + '\n'
    )
    return allOk ? 0 : SESSION_EXIT_UNKNOWN
  }
  // The headline states the write that happened, not a drop nobody verified:
  // the route added an opaque token to a set (LLP 0066#receipt-is-membership).
  // The removal says no more than that either. "recording resumed" was the same
  // overclaim mirrored: a token nothing carried suppressed nothing to resume,
  // and folder policy is a separate reason a session stays unrecorded.
  ctx.stdout.write(
    primary.ignored
      ? `session ${resolvedId.sessionId}: ignored - this id is in the ${primary.recorder} drop set (${ignoreListCount(primary.total)})\n`
      : `session ${resolvedId.sessionId}: not ignored - this id is out of the ${primary.recorder} drop set (${ignoreListCount(primary.total)})\n`
  )
  // Every further confirmed recorder gets its own line: "ignored" on one
  // recorder is not ignored while a second one records, so each write is
  // named rather than folded into the headline.
  for (const outcome of confirmed.slice(1)) {
    ctx.stdout.write(
      outcome.ignored
        ? `also ${outcome.recorder} at ${outcome.endpoint}: ignored - this id is in its drop set (${ignoreListCount(outcome.total)})\n`
        : `also ${outcome.recorder} at ${outcome.endpoint}: not ignored - this id is out of its drop set (${ignoreListCount(outcome.total)})\n`
    )
  }
  if (primary.ignored) {
    ctx.stdout.write(`${SESSION_IGNORE_NOTE}\n`)
    ctx.stdout.write(`${forkArmed ? FORK_ARMED_NOTE : FORK_UNCONFIRMED_NOTE}\n`)
    ctx.stdout.write(`${sessionPurgeNote(resolvedId.sessionId)}\n`)
  }
  // The write verbs carry the same provenance caveats as the read: "ignored"
  // printed off an inferred id is a claim about a session the user may not be
  // in, and that is louder here than in `status` because it reads as done.
  for (const note of provenanceNotes({
    idSource: resolvedId.source,
    idEvidence: resolvedId.evidence ?? null,
    threadId: resolvedId.threadId ?? null,
  })) {
    ctx.stdout.write(`${note}\n`)
  }
  return allOk ? 0 : SESSION_EXIT_UNKNOWN
}

/**
 * Record what a fork of this session will look like, so the managed client
 * hook can recognise one: Claude rewrites `sessionId` on every line it copies
 * but leaves each line's `uuid` alone, so the first lines this session wrote
 * itself identify every later copy of it, and nothing it was copied from.
 *
 * Returns whether its forks are closed: a fingerprint was stored, or it has
 * nothing of its own yet and is itself a copy of an ignored session whose
 * fingerprint covers its forks. `false` is the ordinary answer for
 * every id with no Claude transcript on record - a Codex container, an id
 * typed by hand, a Claude session whose managed hook never ran - and the
 * caller says so out loud rather than implying protection it does not have.
 * A failure to store is never a failure to ignore: the marker is already
 * written and the exclusion stands.
 *
 * A confirmed 200 is not on its own proof that a DURABLE exclusion exists:
 * not every recorder that offers the control route persists one (the Cursor
 * and OpenCode listeners hold theirs in a process-lifetime Set). A
 * fingerprint with no marker beside it would be an exclusion nothing can
 * remove and a fork guard that re-runs the opt-out on every prompt without
 * ever settling, so the marker is what arms this, not the reply.
 *
 * @ref LLP 0637#fingerprint [implements]: fingerprint at ignore time, from the
 * transcript path the session-context channel already records
 * @param {CommandRunContext} ctx
 * @param {string} sessionId
 * @returns {Promise<boolean>}
 */
async function recordForkFingerprint(ctx, sessionId) {
  try {
    const stateRoot = readObservabilityEnv(ctx.env).stateDir
    if (!hasSessionIgnoreMarker(stateRoot, sessionId)) return false
    const transcript = claudeTranscriptPathForSession(stateRoot, sessionId)
    if (!transcript) return false
    const fingerprint = await computeSessionForkFingerprint(transcript)
    if ('own' in fingerprint) return writeSessionForkFingerprint(stateRoot, sessionId, fingerprint)
    // Nothing of its own yet (a fork closed at its first SessionStart): its
    // forks are closed by the ignored session it was copied from.
    return forkAncestorIds(stateRoot, transcript, sessionId).length > 0
  } catch {
    return false
  }
}

/**
 * Resolve the recorder set shared by status, ignore, and unignore. The gateway
 * remains the primary target when it can be resolved. Every additional live
 * recorder advertising the shared route follows it, with duplicate endpoints
 * removed by `resolveAdvertisedRecordersForCli`.
 *
 * @param {CommandRunContext} ctx
 * @returns {{ targets: Array<{ recorder: string, endpoint: string, endpointSource: 'daemon_status' | 'config_listen' }>, gatewayError?: string }}
 * @ref LLP 0266#milestones [implements]: session status and mutations use one recorder inventory
 */
function resolveRecorderTargetsForCli(ctx) {
  const gateway = resolveGatewayEndpointForCli(ctx)
  const advertised = resolveAdvertisedRecordersForCli(ctx, gateway.ok ? gateway.endpoint : undefined)
  /** @type {Array<{ recorder: string, endpoint: string, endpointSource: 'daemon_status' | 'config_listen' }>} */
  const targets = []
  if (gateway.ok) targets.push({ recorder: 'gateway', endpoint: gateway.endpoint, endpointSource: gateway.source })
  for (const extra of advertised) {
    targets.push({ recorder: extra.source, endpoint: extra.endpoint, endpointSource: 'daemon_status' })
  }
  return gateway.ok ? { targets } : { targets, gatewayError: gateway.error }
}

/**
 * The recorders beyond the gateway that host the session-ignore control
 * route, discovered by their own `control_routes` advertisement in a live
 * daemon snapshot (`resolveLiveControlRouteEndpointsFromStatus`).
 *
 * An advertised endpoint equal to the gateway's is dropped: the gateway is
 * already a target through its own resolution, and posting one mutation
 * twice would double every log line and confuse the receipt. Errors reading
 * the snapshot resolve to "no additional recorders", which is exact: with
 * no live snapshot there is no daemon, and these listeners only run inside
 * one.
 *
 * @param {CommandRunContext} ctx
 * @param {string | undefined} gatewayEndpoint
 * @returns {Array<{ source: string, endpoint: string }>}
 */
function resolveAdvertisedRecordersForCli(ctx, gatewayEndpoint) {
  /** @type {Array<{ source: string, endpoint: string }>} */
  let list
  try {
    const stateRoot = readObservabilityEnv(ctx.env).stateDir
    list = resolveLiveControlRouteEndpointsFromStatus({ stateRoot, route: SESSION_IGNORE_ROUTE })
  } catch {
    return []
  }
  return list.filter((entry) => entry.endpoint !== gatewayEndpoint)
}

/**
 * Render a `status` result and map it to an exit code.
 *
 * @param {CommandRunContext} ctx
 * @param {boolean} json
 * @param {SessionStatusReport} report
 * @returns {number}
 */
function writeStatus(ctx, json, report) {
  if (json) {
    ctx.stdout.write(
      JSON.stringify({
        ...report,
        // The human note's machine-readable twin, so a JSON consumer does not
        // have to parse prose (or, worse, infer authenticity from silence).
        // Constant by contract, `unknown` reports included: it is `false`
        // because no answer this verb can obtain is authenticated, not because
        // this particular one failed a check.
        // @ref LLP 0166#stated-not-proved [implements]
        endpoint_authenticated: false,
        folder_policy: 'hyp privacy show',
      }) + '\n'
    )
  } else if (report.status === 'unknown') {
    const who = report.session_id ?? '(unresolved)'
    ctx.stdout.write(`session ${who}: UNKNOWN - cannot confirm the opt-out is in effect\n`)
    ctx.stdout.write(`reason:  ${report.reason ?? 'unknown'}\n`)
    // With no id there is no session this warning is about: a plain terminal
    // reaches here, and "this session IS being recorded" names one that may
    // not exist. The fail-closed advice stays for anyone who is inside one.
    ctx.stdout.write(report.session_id === null
      ? 'no session was identified, so nothing was checked. If you are inside an AI session, assume it IS being recorded.\n'
      : 'assume this session IS being recorded until a check succeeds.\n')
    writeRecorderStatusLines(ctx, report.recorders)
  } else if (report.status === 'ignored') {
    ctx.stdout.write(`session ${report.session_id}: ignored (${report.total} ignored in total)\n`)
    ctx.stdout.write(`${SESSION_IGNORE_NOTE}\n`)
    writeRecorderStatusLines(ctx, secondaryRecorders(report))
    for (const note of provenanceNotes({
      idSource: report.session_id_source,
      idEvidence: report.session_id_evidence,
      threadId: report.thread_id,
    })) {
      ctx.stdout.write(`${note}\n`)
    }
  } else {
    ctx.stdout.write(`session ${report.session_id}: not ignored\n`)
    ctx.stdout.write('run `hyp session ignore` to opt out.\n')
    writeRecorderStatusLines(ctx, secondaryRecorders(report))
    for (const note of provenanceNotes({
      idSource: report.session_id_source,
      idEvidence: report.session_id_evidence,
      threadId: report.thread_id,
    })) {
      ctx.stdout.write(`${note}\n`)
    }
  }

  if (report.status === 'ignored') return 0
  if (report.status === 'not_ignored') return SESSION_EXIT_NOT_IGNORED
  return SESSION_EXIT_UNKNOWN
}

/**
 * The per-recorder rows the headline has NOT already spoken for.
 *
 * The headline reports one outcome (`report.endpoint` / `endpoint_source` and
 * `total` are that outcome's), and it is not always `recorders[0]`: the
 * aggregate takes the first `not_ignored` answer, so with the gateway
 * `ignored` and a second recorder `not_ignored` the headline describes the
 * second recorder. A blind `slice(1)` then re-printed that recorder and
 * dropped the gateway's answer from the output entirely. Matching on
 * `endpoint` is exact because the inventory carries no duplicate endpoints:
 * `resolveAdvertisedRecordersForCli` drops any advertised endpoint equal to
 * the gateway's.
 *
 * @param {SessionStatusReport} report
 * @returns {SessionStatusOutcome[]}
 * @ref LLP 0256#cli-posts-to-both [implements]: every addressed recorder's answer is reported, exactly once
 */
function secondaryRecorders(report) {
  const spokenFor = report.recorders.findIndex((outcome) => outcome.endpoint === report.endpoint)
  if (spokenFor === -1) return report.recorders
  return report.recorders.filter((_, index) => index !== spokenFor)
}

/**
 * @param {CommandRunContext} ctx
 * @param {SessionStatusOutcome[]} outcomes
 */
function writeRecorderStatusLines(ctx, outcomes) {
  for (const outcome of outcomes) {
    if (outcome.status === 'unknown') {
      ctx.stdout.write(`recorder ${outcome.recorder} at ${outcome.endpoint}: UNKNOWN - ${outcome.reason ?? 'no answer'}\n`)
    } else {
      ctx.stdout.write(
        `recorder ${outcome.recorder} at ${outcome.endpoint}: ${outcome.status === 'ignored' ? 'ignored' : 'not ignored'} (${ignoreListCount(outcome.total)})\n`
      )
    }
  }
}

/**
 * Notes qualifying a CONFIRMED answer, printed next to it.
 *
 * A membership answer rests on a claim the verb cannot always prove: that the
 * id is this session's. An explicit argument, or a client-set
 * `CLAUDE_CODE_SESSION_ID`, states it outright; every Codex path only INFERS it
 * from a rollout on disk, so both Codex paths get a note.
 * `CODEX_THREAD_ID` does not exempt its path: Codex states the **thread**, and
 * the container the drop keys on still has to be read out of that thread's
 * rollout (LLP 0067#cli-session-id). What the variable buys is liveness, not the
 * answer, so the note says which part was stated and which part was read.
 *
 * A stated `CLAUDE_CODE_SESSION_ID` has a residual of its own - a process that
 * OUTLIVES its spawn keeps the variable - but it is far narrower than the mtime
 * bound, and qualifying it too would train the reader to skip the caveat on the
 * paths where it is load-bearing.
 *
 * A Codex answer also carries a **grain** disclosure, which is not about weak
 * evidence but about the key itself: the resolved id is the session container,
 * so the drop covers sibling threads of the one the user is in (the documented
 * over-drop, LLP 0066 §scope). A user who asked to stop recording "this
 * conversation" should see that it stopped more than that, rather than infer it
 * from a gap in the cache.
 *
 * @ref LLP 0066#readable [implements]: R10 - the reader must not present
 * inferred inputs as if they were confirmed ones.
 *
 * @param {{
 *   idSource: SessionStatusReport['session_id_source'],
 *   idEvidence: string | null,
 *   threadId: string | null,
 * }} args
 * @returns {string[]}
 */
function provenanceNotes(args) {
  const { idSource, idEvidence, threadId } = args
  /** @type {string[]} */
  const notes = []
  if (idSource === 'codex_rollout') {
    notes.push(
      `session id: INFERRED from ${idEvidence ?? 'a Codex rollout'} on disk, not stated by the client. If that is not the session you are in, re-run naming it: hyp session status <session-id>.`
    )
  }
  if (idSource === 'codex_env_rollout') {
    notes.push(
      `session id: the session containing the thread ${CODEX_THREAD_ENV} states, read from ${idEvidence ?? 'that rollout'} on disk.`
    )
  }
  if (threadId) {
    notes.push(
      `scope:   the gateway drops by SESSION, so every Codex thread in this session is covered - sibling and subagent threads too, not only thread ${threadId}.`
    )
  }
  return notes
}

/**
 * Parse `[--] [session-id] [--json]`.
 *
 * A bare `--` ends flag parsing, so a session id that begins with `-` can still
 * be named. The id is an opaque provider token (LLP 0066 R5) and the verb never
 * interprets it, so there is no shape it may be refused for; without a
 * terminator such an id would be unreachable and the user would have no way to
 * check or opt out that session at all.
 *
 * `many` lets `unignore` take several ids, so a fork family can be released in
 * one command; every other verb still takes at most one.
 *
 * @param {string[]} argv
 * @param {{ many?: boolean }} [opts]
 * @returns {{ ok: true, id: string | null, ids: string[], json: boolean } | { ok: false, error: string }}
 */
function parseArgv(argv, opts = {}) {
  let json = false
  let literal = false
  /** @type {string[]} */
  const ids = []
  for (const arg of argv) {
    if (!literal && arg === '--') {
      literal = true
      continue
    }
    if (!literal && arg === '--json') {
      json = true
      continue
    }
    if (!literal && arg.startsWith('-')) return { ok: false, error: `hyp session: unknown flag ${arg}` }
    if (ids.length > 0 && !opts.many) return { ok: false, error: 'hyp session: at most one session id may be given' }
    if (arg.trim().length === 0) return { ok: false, error: 'hyp session: session id must not be empty' }
    if (!ids.includes(arg)) ids.push(arg)
  }
  return { ok: true, id: ids[0] ?? null, ids, json }
}

/**
 * Resolve the local gateway's base URL **from disk and config**, never from a
 * guessed port. The daemon's live bound port wins (it is the only proven one
 * when the configured port was taken and LLP 0114's fallback kicked in);
 * a pinned `listen` is the fallback for a gateway running outside a daemon
 * this command can see.
 *
 * @param {CommandRunContext} ctx
 * @returns {SessionEndpointResolution}
 * @ref LLP 0086#manual-attach-reads-the-live-port [constrained-by]: endpoint
 * discovery reads status.json + config, so the verb never talks to a port
 * nothing proved was bound.
 */
export function resolveGatewayEndpointForCli(ctx) {
  let live
  try {
    const stateRoot = readObservabilityEnv(ctx.env).stateDir
    live = resolveLiveGatewayEndpointFromStatus({ stateRoot })
  } catch {
    live = undefined
  }
  if (live) return { ok: true, endpoint: live, source: 'daemon_status' }

  const configured = configuredGatewayEndpoint(ctx.config)
  if (configured) return { ok: true, endpoint: configured, source: 'config_listen' }

  return {
    ok: false,
    error:
      'could not resolve the HypAware gateway endpoint: no running daemon reported a bound port and no `listen` is pinned for @hypaware/ai-gateway. Start the daemon (`hyp daemon start`) or configure it with `hyp setup`.',
  }
}

/**
 * Resolve which session this invocation is about, in the identifier the drop
 * actually matches on.
 *
 * **The answer is the session container, never the thread.** The gateway drops
 * on the `session_id` the adapter stamps (LLP 0066 R5), and for Codex that is
 * the session container: `metadata.session_id` live, `session_meta.session_id`
 * on disk. A Codex **thread** id is a different value whenever the thread is
 * not the root one, so stating a thread id here would report an opt-out the
 * gateway never matches - success printed over continued recording.
 *
 * Order:
 *
 * 0. `OPENCODE_SESSION_ID`. OpenCode 2.0.19+ states it to every shell command;
 *    for 1.x, HypAware's OpenCode plugin states it through `shell.env`. It is
 *    the session id the OpenCode projector stamps, so it is the drop key.
 * 1. `PI_SESSION_ID`. Pi states its session id in the environment it gives
 *    its shell tools, and for Pi the session IS the conversation, so a stated
 *    id is already the drop key.
 * 2. `CLAUDE_CODE_SESSION_ID`. For Claude the session IS the conversation
 *    (LLP 0066 §scope), so a stated id is already the drop key.
 * 3. `CODEX_THREAD_ID`, used as a **selector, not an answer**: it names the
 *    live thread, so it picks the rollout without the mtime liveness proxy, and
 *    the session container is then read out of that rollout's `session_meta`.
 * 4. Otherwise the rollout whose `payload.cwd` matches the invocation cwd
 *    (`$CODEX_HOME/sessions/**\/rollout-<ts>-<uuid>.jsonl`), with the staleness
 *    bound below standing in for the liveness the environment would have given.
 *
 * **Refuses when two clients each state one.** Environments nest (Codex runs
 * `claude`, or the reverse), so both variables can be set at once and only one
 * of them names the session this invocation is in. Preferring either would be a
 * guess, and a wrong guess opts out a session the user is not in while
 * reporting success.
 *
 * **Refuses on ambiguity** rather than guessing newest-by-mtime: several
 * cwd-matching rollouts, or none, is an error naming the candidates. Guessing
 * would risk opting out the wrong session while telling the user they are
 * covered, which is the fail-open shape this whole change exists to remove.
 *
 * **Refuses on staleness too**, on the cwd path only: a thread stated in the
 * environment needs no age bound, because the thread that set it is the one
 * running now. "Exactly one rollout records this cwd" says
 * nothing about whether that session is still running: a cwd where Codex ran
 * once last week has exactly one match, and resolving it yields a confident
 * answer about a DEAD id while the session the user is actually in keeps being
 * recorded. That is the same wrong-session defect as believing an unvalidated
 * control reply, so it gets the same treatment - refuse, name the file and its
 * age, and point at the explicit-id escape hatch.
 *
 * **Refuses on a legacy rollout** that carries no `session_id` field at all,
 * rather than falling back to its thread id: see `legacyRolloutError`.
 *
 * @param {{ env: NodeJS.ProcessEnv, cwd: string, maxScan?: number, maxAgeMs?: number, now?: number }} args
 * @returns {SessionIdResolution}
 * @ref LLP 0067#cli-session-id [implements]: session-id resolution contract -
 * the drop key (never the thread id), fail-closed on ambiguity (two stated
 * clients, or two matching rollouts), truncation, staleness, and a rollout with
 * no session container to read
 */
export function resolveSessionIdForCli(args) {
  // The id is an opaque provider token (LLP 0066 R5), so a stated value is
  // passed on byte-identical; only the emptiness test trims.
  const claudeSessionId = statedEnv(args.env.CLAUDE_CODE_SESSION_ID)
  const codexThreadId = statedEnv(args.env[CODEX_THREAD_ENV])
  const piSessionId = statedEnv(args.env.PI_SESSION_ID)
  const grokSessionId = statedEnv(args.env.GROK_SESSION_ID)
  const openCodeSessionId = statedEnv(args.env.OPENCODE_SESSION_ID)
  if (openCodeSessionId && (grokSessionId || piSessionId || claudeSessionId || codexThreadId)) {
    const stated = [`OPENCODE_SESSION_ID=${openCodeSessionId}`]
    if (grokSessionId) stated.push(`GROK_SESSION_ID=${grokSessionId}`)
    if (piSessionId) stated.push(`PI_SESSION_ID=${piSessionId}`)
    if (claudeSessionId) stated.push(`CLAUDE_CODE_SESSION_ID=${claudeSessionId}`)
    if (codexThreadId) stated.push(`${CODEX_THREAD_ENV}=${codexThreadId}`)
    return {
      ok: false,
      error: `could not resolve a session id: more than one client states one for this invocation - ${stated.join(', ')}. Only one of them is the session this command is in, and picking either would act on the wrong one while reporting success. Pass the intended session id explicitly: hyp session status <session-id>.`,
    }
  }
  // OpenCode's session id is the drop key its projector stamps. OpenCode 2.0.19+
  // states it in every shell command's environment; for 1.x, HypAware's plugin
  // states it through the `shell.env` hook.
  if (openCodeSessionId) return { ok: true, sessionId: openCodeSessionId, source: 'opencode_env' }
  if (grokSessionId && (piSessionId || claudeSessionId || codexThreadId)) {
    const stated = [`GROK_SESSION_ID=${grokSessionId}`]
    if (piSessionId) stated.push(`PI_SESSION_ID=${piSessionId}`)
    if (claudeSessionId) stated.push(`CLAUDE_CODE_SESSION_ID=${claudeSessionId}`)
    if (codexThreadId) stated.push(`${CODEX_THREAD_ENV}=${codexThreadId}`)
    return {
      ok: false,
      error: `could not resolve a session id: more than one client states one for this invocation - ${stated.join(', ')}. Only one can be running this command, and it is not safe to guess which; pass the session id explicitly: hyp session ignore <session-id>.`,
    }
  }
  // @ref LLP 0588#lineage: Grok hands its session id to the tools it runs
  if (grokSessionId) return { ok: true, sessionId: grokSessionId, source: 'grok_env' }
  if (piSessionId && (claudeSessionId || codexThreadId)) {
    const stated = [`PI_SESSION_ID=${piSessionId}`]
    if (claudeSessionId) stated.push(`CLAUDE_CODE_SESSION_ID=${claudeSessionId}`)
    if (codexThreadId) stated.push(`${CODEX_THREAD_ENV}=${codexThreadId}`)
    return {
      ok: false,
      error: `could not resolve a session id: more than one client states one for this invocation - ${stated.join(', ')}. Only one of them is the session this command is in, and picking either would act on the wrong one while reporting success. Pass the intended session id explicitly: hyp session status <session-id>.`,
    }
  }
  if (piSessionId) return { ok: true, sessionId: piSessionId, source: 'pi_env' }
  if (claudeSessionId && codexThreadId) {
    return {
      ok: false,
      error: `could not resolve a session id: more than one client states one for this invocation - CLAUDE_CODE_SESSION_ID=${claudeSessionId}, ${CODEX_THREAD_ENV}=${codexThreadId}. Only one of them is the session this command is in, and picking either would act on the wrong one while reporting success. Pass the intended session id explicitly: hyp session status <session-id>.`,
    }
  }
  if (claudeSessionId) {
    return { ok: true, sessionId: claudeSessionId, source: 'claude_env' }
  }

  const codexHome =
    typeof args.env.CODEX_HOME === 'string' && args.env.CODEX_HOME.length > 0
      ? args.env.CODEX_HOME
      : path.join(args.env.HOME ?? os.homedir(), '.codex')
  const sessionsDir = path.join(codexHome, 'sessions')

  const maxScan = typeof args.maxScan === 'number' && args.maxScan > 0 ? args.maxScan : MAX_ROLLOUT_SCAN
  const scan = rolloutFiles(sessionsDir, maxScan)

  if (codexThreadId) return resolveFromStatedThread(scan, sessionsDir, codexThreadId, maxScan)

  // A truncated scan cannot support the uniqueness claim below: the rollout
  // that would have made the match ambiguous may be one of the ones never
  // looked at, so "exactly one match" would be an artefact of the bound
  // rather than a fact. Refuse instead of resolving on partial evidence.
  if (scan.truncated) {
    return {
      ok: false,
      error: `could not resolve a session id: the Codex rollout scan under ${sessionsDir} hit its ${maxScan}-file bound, so a unique cwd match cannot be established. Pass the session id explicitly: hyp session status <session-id>.`,
    }
  }

  // Recording the cwd is the whole of what makes a rollout a candidate here.
  // Nothing further about it may filter the list, because the list is counted
  // below and the count is the uniqueness claim: a header dropped for a field
  // this path does not resolve on would take the ambiguity with it and leave a
  // confident answer behind. Whether a candidate is usable is decided after the
  // count, one candidate at a time.
  /** @type {{ threadId: string | undefined, sessionId: string | undefined, cwd: string | undefined, file: string }[]} */
  const candidates = []
  for (const file of scan.files) {
    const meta = readRolloutMeta(file)
    if (!meta) continue
    if (meta.cwd !== args.cwd) continue
    candidates.push({ ...meta, file })
  }

  if (candidates.length === 1) {
    const only = candidates[0]
    const name = path.basename(only.file)
    const maxAgeMs =
      typeof args.maxAgeMs === 'number' && args.maxAgeMs > 0 ? args.maxAgeMs : MAX_ROLLOUT_AGE_MS
    const ageMs = rolloutAgeMs(only.file, args.now ?? Date.now())
    if (ageMs === undefined) {
      return {
        ok: false,
        error: `could not resolve a session id: the only Codex rollout recording cwd ${args.cwd} (${name}) could not be stat'd, so there is no evidence it belongs to a running session. Pass the session id explicitly: hyp session status <session-id>.`,
      }
    }
    if (ageMs > maxAgeMs) {
      return {
        ok: false,
        error: `could not resolve a session id: the only Codex rollout recording cwd ${args.cwd} (${name}) was last written ${describeAge(ageMs)} ago, so it is a finished session rather than this one. Acting on it would report the WRONG session as covered while this one keeps being recorded. Pass the intended session id explicitly: hyp session status <session-id>.`,
      }
    }
    // Every `session_meta` Codex writes states `payload.id`, so a header
    // without one is a file nothing accounts for - truncated, hand-edited, or
    // written by something that is not Codex. Its `session_id` reads like an
    // answer and there is no second field left to check it against, and this
    // one goes to a privacy control that reports success for whatever token it
    // is handed. Unconfirmable is unresolvable, the same rule that refuses a
    // blank container.
    //
    // This is asked BEFORE the missing-container question, because
    // `legacyRolloutError` diagnoses one specific file - a Codex old enough to
    // predate `session_id` - and names the thread id it does carry as the thing
    // not to key on. A header stating neither field is not an old Codex, so
    // answering it with "Upgrade Codex" would send the user after a fix for a
    // problem this file does not have. Both refuse either way; only the
    // diagnosis differs.
    if (only.threadId === undefined) {
      return {
        ok: false,
        error: `could not resolve a session id: the only Codex rollout recording cwd ${args.cwd} (${name}) states no thread id (payload.id), which every session_meta Codex writes carries, so the header cannot be vouched for and nothing it states about the session is evidence of the session you are in. Pass the session id explicitly: hyp session status <session-id>.`,
      }
    }
    if (only.sessionId === undefined) {
      return { ok: false, error: legacyRolloutError(`recording cwd ${args.cwd}`, name) }
    }
    return {
      ok: true,
      sessionId: only.sessionId,
      source: 'codex_rollout',
      evidence: name,
      threadId: only.threadId,
    }
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      error: `could not resolve a session id: no client stated one (CLAUDE_CODE_SESSION_ID, ${CODEX_THREAD_ENV}) and no Codex rollout under ${sessionsDir} records cwd ${args.cwd}. ${NOT_IN_SESSION_HINT} Or pass the session id explicitly: hyp session status <session-id>.`,
    }
  }
  // A candidate with no thread id still has to appear: it is one of the reasons
  // the answer is ambiguous, and a user reading the list needs to see the file
  // rather than wonder why the count exceeds the names.
  const named = candidates
    .map((c) => `${c.threadId ?? 'no thread id'} (${path.basename(c.file)})`)
    .join(', ')
  return {
    ok: false,
    error: `could not resolve a session id: no client stated one (CLAUDE_CODE_SESSION_ID, ${CODEX_THREAD_ENV}) and ${candidates.length} Codex rollouts record cwd ${args.cwd} - ${named}. Pass the intended session id explicitly rather than guessing: hyp session status <session-id>.`,
  }
}

/**
 * Resolve the session container for the thread Codex states in
 * `CODEX_THREAD_ID`.
 *
 * This is the liveness-preserving half of the trade-off: the environment proves
 * which thread is running (no mtime proxy), and the rollout for that thread
 * carries the only thing the environment cannot state - the session container
 * the drop keys on. Both halves are needed, so a rollout that cannot be found
 * or carries no container is a refusal, NOT a fall back to the cwd scan: that
 * scan answers about a thread nothing tied to this invocation, and the stated
 * thread has already told us that would be the wrong one.
 *
 * A truncated scan is only fatal here when the thread was not found. Unlike the
 * cwd path, FINDING the thread is an identity test on a value the client stated,
 * not a uniqueness claim over the listing, so an unread file cannot invalidate a
 * hit's identity.
 *
 * The agreement check below is the one part that does read on the listing, so be
 * precise about its limit: on a truncated scan a *disagreeing* rollout for the
 * same thread may simply never have been reached, and a lone match is then taken
 * as agreement. That is accepted rather than refused because refusing would
 * disable auto-resolution for any history past the bound, while the trigger
 * needs two rollouts whose first line states one `payload.id` under two
 * containers - which Codex does not produce (a fork copies the parent's
 * `session_meta` as a LATER line, and only line 1 is read), so it takes
 * hand-copied history. Named here so the limit is a known one.
 *
 * @param {{ files: string[], truncated: boolean }} scan
 * @param {string} sessionsDir
 * @param {string} threadId
 * @param {number} maxScan
 * @returns {SessionIdResolution}
 */
function resolveFromStatedThread(scan, sessionsDir, threadId, maxScan) {
  /** @type {{ threadId: string, sessionId: string | undefined, cwd: string | undefined, file: string }[]} */
  const matches = []
  for (const file of scan.files) {
    const meta = readRolloutMeta(file)
    if (!meta) continue
    // Unlike the cwd scan, this path is an identity test rather than a count,
    // so a header stating no thread cannot be a match and cannot be missing
    // one either: it names nothing to compare.
    const found = meta.threadId
    if (found === undefined) continue
    if (found !== threadId) continue
    matches.push({ ...meta, threadId: found, file })
  }

  if (matches.length === 0) {
    const bound = scan.truncated
      ? ` The scan hit its ${maxScan}-file bound, so the rollout may simply not have been reached.`
      : ''
    return {
      ok: false,
      error: `could not resolve a session id: ${CODEX_THREAD_ENV}=${threadId} names the live Codex thread, but no rollout under ${sessionsDir} records that thread, so the session container the gateway drops on cannot be read.${bound} The thread id is NOT that container (they differ on a subagent thread), so it would be wrong to act on. Pass the session id explicitly: hyp session status <session-id>.`,
    }
  }

  const names = matches.map((m) => path.basename(m.file)).join(', ')
  if (matches.some((m) => m.sessionId === undefined)) {
    return { ok: false, error: legacyRolloutError(`for thread ${threadId}`, names) }
  }
  const distinct = [...new Set(matches.map((m) => m.sessionId))]
  if (distinct.length > 1) {
    return {
      ok: false,
      error: `could not resolve a session id: the rollouts for thread ${threadId} (${names}) disagree about which session contains it - ${distinct.join(', ')}. Pass the intended session id explicitly rather than guessing: hyp session status <session-id>.`,
    }
  }

  return {
    ok: true,
    sessionId: /** @type {string} */ (distinct[0]),
    source: 'codex_env_rollout',
    evidence: names,
    threadId,
  }
}

/**
 * The refusal for a rollout with no usable `session_id`: normally a Codex old
 * enough to predate the field, so the container the drop keys on simply is not
 * on disk (a present-but-blank value is the same situation, and reads the same
 * way to the user - nothing to key on).
 *
 * Falling back to the rollout's thread id here is the exact defect this
 * resolution exists to remove, and it would be invisible: on a root thread the
 * two coincide, so the wrong key only shows up on the subagent threads nobody
 * tests by hand.
 *
 * Both callers establish a thread id before reaching this, which the message
 * relies on twice: "upgrade Codex" is only the right advice for a rollout old
 * enough to predate the field, and "its thread id is NOT that container" names
 * a value the header has to be carrying. A header stating neither field is a
 * different failure and gets its own refusal.
 *
 * @param {string} which  how the rollout was selected, for the message
 * @param {string} names  rollout basename(s) the refusal is about
 * @returns {string}
 */
function legacyRolloutError(which, names) {
  return `could not resolve a session id: the Codex rollout ${which} (${names}) carries no session_id field (or a blank one), so the session container the gateway drops on cannot be read from it. Its thread id is NOT that container - they differ on a subagent thread - so acting on it would report an opt-out that suppresses nothing. Upgrade Codex (current versions write session_meta.session_id) or pass the session id explicitly: hyp session status <session-id>.`
}

/**
 * An environment value only counts as **stated** when it is non-blank. Returned
 * byte-identical (the id is an opaque provider token, LLP 0066 R5): a blank
 * variable falls through to the next source rather than resolving to nothing.
 *
 * @param {string | undefined} value
 * @returns {string | undefined}
 */
function statedEnv(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/**
 * Every `rollout-*.jsonl` under a Codex sessions tree (it is nested by date).
 * Bounded so a very large history cannot turn a privacy check into a long
 * directory walk. Reports whether the bound was hit, because a truncated
 * listing cannot be used to argue a cwd match is unique.
 *
 * @param {string} root
 * @param {number} maxScan
 * @returns {{ files: string[], truncated: boolean }}
 */
function rolloutFiles(root, maxScan) {
  /** @type {string[]} */
  const out = []
  /** @type {string[]} */
  const stack = [root]
  while (stack.length > 0 && out.length < maxScan) {
    const dir = /** @type {string} */ (stack.pop())
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        out.push(full)
      }
    }
  }
  return { files: out, truncated: out.length >= maxScan || stack.length > 0 }
}

/**
 * How long ago a rollout was last appended to, or `undefined` when it cannot be
 * stat'd. `mtime` is the liveness proxy: a running session writes on every turn.
 *
 * @param {string} file
 * @param {number} now
 * @returns {number | undefined}
 */
function rolloutAgeMs(file, now) {
  try {
    const age = now - fs.statSync(file).mtimeMs
    return age < 0 ? 0 : age
  } catch {
    return undefined
  }
}

/**
 * Coarse human age for a refusal message. The point is that the reader can see
 * at a glance that the rollout is old, not the exact figure.
 *
 * @param {number} ms
 * @returns {string}
 */
function describeAge(ms) {
  const minutes = Math.floor(ms / 60000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/**
 * The thread id, session container and cwd a rollout's `session_meta` header
 * states, or `undefined` when the file's first line is not that header at all.
 *
 * **`undefined` means "this file establishes nothing about any session", and
 * nothing else.** It used to also swallow a header that states a `cwd` and a
 * container but no `payload.id`, which made such a rollout invisible to the
 * caller rather than unresolvable to it. The cwd scan counts its candidates to
 * decide whether the match is unique, so a discarded match did not merely fail
 * to resolve, it removed the evidence that the survivor was not alone: two
 * rollouts recording one cwd resolved confidently to whichever of them happened
 * to carry a thread id. That is the artefact-of-the-bound failure LLP 0067
 * §cli-session-id refuses on, reached by discard instead of by truncation.
 * Judging a header is the caller's job, so a header is now returned whenever it
 * is one and the callers refuse on what they need.
 *
 * The read itself is `readRolloutSessionMeta`, shared with `@hypaware/codex`'s
 * live cwd resolver, which asks this exact line the same question for the
 * `.hypignore` match. Both answers gate a privacy control and a wrong one is
 * silent, and the rules for reading the line drifted apart twice while each
 * caller kept its own copy (#453, #459). So the rules live in the reader and
 * this function is only the caller's shape: what a resolution here needs and
 * what it may refuse on.
 * @ref LLP 0150 [constrained-by]: one reader for `session_meta`, not one per caller
 *
 * Three of the reader's guarantees are what the resolvers above rest on, and
 * none of them is restated here:
 *
 * - **The raw JSON line is what is parsed.** Codex's `SessionMetaLine` has a
 *   hand-written `Deserialize` that BACK-FILLS `session_id` from `id` when the
 *   field is absent, so anything reading a deserialized `session_meta` gets
 *   the *thread* id handed back under the name `session_id` on every legacy
 *   rollout: the wrong key, silently, exactly the defect #458 removed.
 * - **The record must be the `session_meta` header.** Other rollout records
 *   carry `payload.id` and `payload.cwd` too (a `turn_context` does), and read
 *   as the header they yield a confident id belonging to no session.
 * - **A blank field is an absent one**, so `sessionId: undefined` is a refusal
 *   at the call site rather than a key that matches nothing at the drop.
 *
 * `cwd` is passed through as the reader gives it, `undefined` included: only the
 * cwd path consults it, and there an absent value simply matches no invocation
 * cwd. The stated-thread path answers about a thread the client named, so a
 * rollout whose header records no usable `cwd` still answers it.
 *
 * @param {string} file
 * @returns {{ threadId: string | undefined, sessionId: string | undefined, cwd: string | undefined } | undefined}
 * @ref LLP 0067#cli-session-id [implements]: an absent or unusable session_id is
 * unresolvable, never the back-filled thread id
 */
function readRolloutMeta(file) {
  const meta = readRolloutSessionMeta(file)
  if (!meta) return undefined
  return { threadId: meta.threadId, sessionId: meta.sessionId, cwd: meta.cwd }
}

/**
 * Accept a control response only when it is the contract's shape AND is about
 * the session that was asked about.
 *
 * A 200 with JSON in it is not evidence: `resolveGatewayEndpointForCli` can
 * land on a port that some other local process now owns (a pinned `listen`
 * whose gateway is gone, a recycled ephemeral port), and any such process
 * answering `200 {}` would otherwise be read as "confirmed: `ignored` is
 * absent, therefore false". `ignored` must be a real boolean, `total` a real
 * number, and `session_id` must come back byte-identical to the token sent -
 * the route echoes it verbatim (R5), so a mismatch means the answer describes
 * a different session and establishes nothing about this one.
 *
 * @ref LLP 0066#readable [implements]: R10 - an answer that does not establish
 * membership for THIS session is `unknown`, never a confident `ignored` value.
 *
 * @param {unknown} parsed
 * @param {string} sessionId
 * @returns {{ ok: true, body: { session_id: string, ignored: boolean, total: number } } | { ok: false, error: string }}
 */
function validateControlResponse(parsed, sessionId) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'returned a non-object control response' }
  }
  const body = /** @type {Record<string, unknown>} */ (parsed)
  if (typeof body.ignored !== 'boolean') {
    return { ok: false, error: 'returned a control response with no boolean `ignored` field - it is not the HypAware control route' }
  }
  if (typeof body.total !== 'number' || !Number.isFinite(body.total)) {
    return { ok: false, error: 'returned a control response with no numeric `total` field - it is not the HypAware control route' }
  }
  if (body.session_id !== sessionId) {
    return {
      ok: false,
      error: `answered about session ${JSON.stringify(body.session_id)}, not the session that was asked about - the answer establishes nothing about ${sessionId}`,
    }
  }
  return { ok: true, body: { session_id: body.session_id, ignored: body.ignored, total: body.total } }
}

/**
 * One request to the gateway's local control route. Any transport failure,
 * timeout, non-200, or answer that is not a well-formed control response for
 * THIS session id is reported as an error string the caller turns into
 * `unknown` - never into a membership answer.
 *
 * @param {{ endpoint: string, method: 'GET' | 'POST' | 'DELETE', sessionId: string }} args
 * @returns {Promise<{ ok: true, body: { session_id: string, ignored: boolean, total: number } } | { ok: false, error: string }>}
 */
function controlRequest(args) {
  return new Promise((resolve) => {
    let settled = false
    /** @type {NodeJS.Timeout | undefined} */
    let deadline
    /** @param {{ ok: true, body: { session_id: string, ignored: boolean, total: number } } | { ok: false, error: string }} outcome */
    function finish(outcome) {
      if (settled) return
      settled = true
      if (deadline) clearTimeout(deadline)
      resolve(outcome)
    }

    /** @type {URL} */
    let url
    try {
      url = new URL(CONTROL_PATH, args.endpoint)
    } catch {
      finish({ ok: false, error: `invalid gateway endpoint ${args.endpoint}` })
      return
    }
    if (args.method === 'GET') {
      url.search = new URLSearchParams({ session_id: args.sessionId }).toString()
    }

    const body = args.method === 'GET' ? undefined : JSON.stringify({ session_id: args.sessionId })
    const transport = url.protocol === 'https:' ? https : http
    const req = transport.request(
      {
        method: args.method,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        // `content-length` is not optional here: Node's HTTP client does not
        // apply chunked framing to a DELETE, so a body written without an
        // explicit length is silently dropped and the route 400s.
        headers:
          body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (settled) return
          raw += chunk
          // A control answer is a few dozen bytes. Whatever is streaming more
          // than MAX_RESPONSE_BYTES is not the gateway, and buffering it to the
          // end would let it grow this process without limit.
          if (raw.length > MAX_RESPONSE_BYTES) {
            finish({
              ok: false,
              error: `gateway at ${args.endpoint} returned more than ${MAX_RESPONSE_BYTES} bytes for ${CONTROL_PATH} - it is not the HypAware control route`,
            })
            req.destroy()
          }
        })
        res.on('end', () => {
          const status = res.statusCode ?? 0
          if (status !== 200) {
            finish({ ok: false, error: `gateway at ${args.endpoint} answered HTTP ${status} for ${CONTROL_PATH}` })
            return
          }
          /** @type {unknown} */
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            finish({ ok: false, error: `gateway at ${args.endpoint} returned an unparseable control response` })
            return
          }
          const checked = validateControlResponse(parsed, args.sessionId)
          if (!checked.ok) {
            finish({ ok: false, error: `gateway at ${args.endpoint} ${checked.error}` })
            return
          }
          finish({ ok: true, body: checked.body })
        })
      }
    )
    // `timeout` is socket INACTIVITY, so a responder that trickles a byte every
    // few seconds resets it forever. The privacy check needs an answer or a
    // refusal in bounded time, so the deadline is wall-clock as well.
    deadline = setTimeout(() => {
      finish({ ok: false, error: `could not reach the HypAware gateway at ${args.endpoint}: timed out after ${REQUEST_TIMEOUT_MS}ms` })
      req.destroy()
    }, REQUEST_TIMEOUT_MS)
    deadline.unref?.()
    req.on('timeout', () => {
      req.destroy(new Error(`timed out after ${REQUEST_TIMEOUT_MS}ms`))
    })
    req.on('error', (err) => {
      finish({ ok: false, error: `could not reach the HypAware gateway at ${args.endpoint}: ${err.message}` })
    })
    if (body !== undefined) req.write(body)
    req.end()
  })
}

// Shared syntax for an endpoint-free recorder using the same session commands.
export { parseArgv as parseSessionArgv }
