// @ts-check

import fs from 'node:fs'
import path from 'node:path'

import { markerName } from '../control/session_ignore_store.js'
import { syncDestinationName } from '../remote/builtin_remotes.js'
import { isSessionNoticeShown } from '../config/session_notice.js'
import { sessionIgnoresDir } from '../runtime/paths.js'
import { drainRequestBody } from '../util/reject_body.js'
import { refreshSessionIgnores } from '../control/session_ignore_store.js'
import { evaluateCwdClassification } from './classification.js'
import { createUsagePolicyResolver } from './matcher.js'

/**
 * @import { IncomingMessage, ServerResponse } from 'node:http'
 * @import { PluginName } from '../../../hypaware-plugin-kernel-types.js'
 * @import { UsageClass } from '../../../src/core/usage-policy/types.js'
 */

/**
 * The way out, said on every "recording" notice: the moment a person learns a
 * chat is recorded is the moment they can still keep something out of it.
 * It names the plain request (which the shipped `hypaware-privacy` skill
 * answers in every client) and the command, not a per-client slash command:
 * no `hypaware-ignore` skill ships, and skill syntax differs by client.
 */
export const SENSITIVE_HINT = 'If this chat will contain sensitive information, say "don\'t record this chat" or run `hyp session ignore`.'

/**
 * The one line a client shows its user when a chat opens: is HypAware
 * recording it, and does it leave this machine. Shared here so
 * every client hook says the same thing and differs only in delivery, the
 * same split `classification.js` keeps for the folder question.
 *
 * It states the policy in force, not proof of capture: it does not check that
 * the daemon is running. Returns undefined when the folder's class could not
 * be read, because a guess is worse than silence on this surface.
 *
 * `-` in runtime strings, per the repo style.
 *
 * @param {{ usageClass?: UsageClass, unanswered?: boolean, destinations?: ReadonlyArray<string>, sessionIgnored?: boolean }} state
 * @returns {string | undefined}
 */
export function buildRecordingNotice(state) {
  return describeRecording(state)?.notice
}

/**
 * The same verdict with its two facts split out, for a client that also has
 * an always-visible slot (Pi's footer) and needs a short label for it.
 *
 * @param {{ usageClass?: UsageClass, unanswered?: boolean, destinations?: ReadonlyArray<string>, sessionIgnored?: boolean }} state
 * @returns {{ recording: boolean, label: string, notice: string } | undefined}
 */
export function describeRecording({ usageClass, unanswered = false, destinations = [], sessionIgnored = false }) {
  const off = (/** @type {string} */ why) => ({ recording: false, label: 'HypAware: not recording', notice: `HypAware is NOT recording this chat: ${why}` })
  if (sessionIgnored) return off('this session is opted out (`hyp session unignore` turns it back on).')
  if (usageClass === undefined) return undefined
  if (unanswered) return off('this folder has not been marked yet.')
  if (usageClass === 'ignore') return off('this folder is marked ignore.')
  const local = { recording: true, label: 'HypAware: recording (local only)' }
  if (usageClass === 'local-only') return { ...local, notice: `HypAware is recording this chat on this machine only: this folder is marked local-only. ${SENSITIVE_HINT}` }
  if (destinations.length === 0) return { ...local, notice: `HypAware is recording this chat on this machine only. ${SENSITIVE_HINT}` }
  return { recording: true, label: 'HypAware: recording', notice: `HypAware is recording this chat and syncs it to ${syncDestinationName(destinations)}. ${SENSITIVE_HINT}` }
}

/**
 * Whether a session id carries a persistent opt-out (LLP 0403): one stat of
 * its marker file, never a load of the whole store. `undefined` when the stat
 * fails for any reason but a missing file (an unreadable store, say): the
 * hook cannot tell, and the capture path refuses everything while the store
 * cannot be read, so the hook shows nothing rather than "recording". A store
 * whose files are corrupt is not caught here; only a full load sees that.
 *
 * @param {string} stateDir
 * @param {string | undefined} sessionId
 * @returns {boolean | undefined}
 */
export function isSessionIgnoredOnDisk(stateDir, sessionId) {
  if (!sessionId) return false
  try {
    fs.statSync(path.join(sessionIgnoresDir(stateDir), markerName(sessionId)))
    return true
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT' ? false : undefined
  }
}

/** The route a loopback capture listener answers the notice on. */
export const RECORDING_NOTICE_PATH = '/notice'

/**
 * Answer `POST /notice {session: {id, cwd}}` on a client's loopback capture
 * listener: what that client's in-app code tells its user as a chat opens.
 * The listener answers, not the in-app code, because the listener is what
 * records or drops the session: `ignoredSessions` and `localOnlyListPath` are
 * the same two inputs its capture path decides with, so the notice cannot
 * disagree with what happens to the rows. An answer also proves the recorder
 * is running, which a hook reading files cannot.
 *
 * Bounded: a 4 KiB body under a 2.5 s deadline, no storage, and no admission
 * slot, so a busy capture batch neither delays nor silences it. Called when a
 * chat opens and, for Pi's footer, each time an agent run ends (issue #3231),
 * never per message. Each answer reloads the opt-out store (at most 10,000
 * files or 4 MiB), so it sees an opt-out made a moment ago. JSON content type
 * is required for the same reason capture requires it: a page in a browser
 * cannot send it without a preflight this listener never grants.
 *
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @ref LLP 0648#verdict [implements]: the recorder answers, so the notice and the capture decision share their inputs
 * @param {{ plugin: PluginName, ignoredSessions: Set<string>, localOnlyListPath?: string, env?: NodeJS.ProcessEnv }} opts
 * @returns {Promise<void>}
 */
export async function answerRecordingNotice(req, res, { plugin, ignoredSessions, localOnlyListPath, env = process.env }) {
  /** @param {number} status @param {unknown} body */
  const send = (status, body) => {
    if (res.headersSent || res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  /** @param {number} status @param {string} error */
  const refuse = (status, error) => { drainRequestBody(req, res); send(status, { error }) }
  try {
    if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') return refuse(415, 'content_type')
    const chunks = []
    let bytes = 0
    const deadline = setTimeout(() => req.destroy(), 2500)
    deadline.unref()
    try {
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 4096) return refuse(413, 'body_limit')
        chunks.push(chunk)
      }
    } finally { clearTimeout(deadline) }
    let raw
    try { raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return refuse(400, 'invalid_json') }
    const id = raw?.session?.id
    const cwd = raw?.session?.cwd
    if (typeof id !== 'string' || !id || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return refuse(400, 'invalid_request')
    // @ref LLP 0649#key: off is an answer with nothing to show, so the in-app code needs no re-attach to go quiet
    if (!await isSessionNoticeShown({ env, plugin })) return send(200, { recording: null })
    refreshSessionIgnores(ignoredSessions)
    const sessionIgnored = ignoredSessions.has(id)
    const evaluation = await evaluateCwdClassification({
      cwd, interactive: false, env,
      deps: { createResolver: () => createUsagePolicyResolver({ localOnlyListPath }) },
    })
    send(200, describeRecording({ ...evaluation, sessionIgnored }) ?? { recording: null })
  } catch {
    send(500, { error: 'notice_failed' })
  }
}
