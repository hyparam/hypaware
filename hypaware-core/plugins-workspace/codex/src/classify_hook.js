// @ts-check

import { isSessionNoticeShown } from '../../../../src/core/config/session_notice.js'
import { readObservabilityEnv } from '../../../../src/core/observability/env.js'
import { evaluateCwdClassification } from '../../../../src/core/usage-policy/classification.js'
import { buildRecordingNotice, isSessionIgnoredOnDisk } from '../../../../src/core/usage-policy/recording_notice.js'

/**
 * @import { CommandRunContext } from '../../../../hypaware-plugin-kernel-types.js'
 */

/**
 * `hyp codex-hook classify-cwd`
 *
 * Codex reads the recording notice from systemMessage and the optional
 * folder question from additionalContext. Manual invocations, including
 * the privacy skill, still get the folder question as plain text.
 *
 * The hook must never interrupt the client. A failed lookup exits 0.
 *
 * @ref LLP 0106 [implements]: Claude and Codex share the folder classification decision and copy
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @param {{ evaluate?: typeof evaluateCwdClassification, isInteractive?: (env: NodeJS.ProcessEnv) => boolean, isSessionIgnored?: typeof isSessionIgnoredOnDisk, isNoticeOn?: typeof isSessionNoticeShown }} [deps]
 * @returns {Promise<number>}
 */
export async function runCodexClassifyHook(argv, ctx, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    ctx.stdout.write('usage: hyp codex-hook classify-cwd\n')
    return 0
  }

  try {
    const event = await readEvent(ctx.stdin ?? process.stdin)
    const cwd = str(event.new_cwd) ?? str(event.cwd) ?? str(ctx.cwd) ?? process.cwd()
    if (!cwd) return 0

    const interactive = (deps.isInteractive ?? isInteractiveCodexSession)(ctx.env)
    const evaluate = deps.evaluate ?? evaluateCwdClassification
    const evaluation = await evaluate({ cwd, interactive, env: ctx.env })

    // @ref LLP 0648#delivery [implements]: run as a real Codex `SessionStart` hook (Codex has had
    // lifecycle hooks since this command was written), answer in the hook's
    // JSON: `systemMessage` is the field Codex shows the person, and it
    // carries the recording notice; the classification prompt rides
    // `additionalContext`. Run any other way (by hand, from the privacy
    // skill) the plain-text nag below is unchanged.
    if (event.hook_event_name === 'SessionStart') {
      /** @type {Record<string, unknown>} */
      const payload = {}
      // @ref LLP 0649#codex: gate only systemMessage, leaving the folder question independent
      if (interactive && str(event.source) !== 'compact' &&
          await (deps.isNoticeOn ?? isSessionNoticeShown)({ env: ctx.env, plugin: '@hypaware/codex' })) {
        const sessionIgnored = (deps.isSessionIgnored ?? isSessionIgnoredOnDisk)(
          readObservabilityEnv(ctx.env).stateDir, str(event.session_id))
        const notice = sessionIgnored === undefined ? undefined : buildRecordingNotice({ ...evaluation, sessionIgnored })
        if (notice) payload.systemMessage = notice
      }
      if (evaluation.prompt && evaluation.promptText) {
        payload.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: evaluation.promptText }
      }
      if (Object.keys(payload).length > 0) ctx.stdout.write(JSON.stringify(payload) + '\n')
      return 0
    }
    if (!evaluation.prompt || !evaluation.promptText) return 0

    ctx.stdout.write('[HypAware] Classify this folder before continuing:\n')
    ctx.stdout.write(evaluation.promptText + '\n')
    return 0
  } catch {
    return 0
  }
}

/**
 * Codex has no per-session interactive/headless signal on the hook, so treat a
 * run as interactive unless a CI convention or the explicit
 * `HYP_HOOK_NONINTERACTIVE` escape hatch says otherwise (LLP 0106
 * #interactive). Erring toward passthrough: a missed nag is caught next
 * session; a spurious one is harmless plain text.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function isInteractiveCodexSession(env) {
  if (env.HYP_HOOK_NONINTERACTIVE && env.HYP_HOOK_NONINTERACTIVE.length > 0) return false
  if (env.CI && env.CI !== '0' && env.CI.toLowerCase() !== 'false') return false
  return true
}

/**
 * Read and parse an optional JSON hook event from stdin, returning `{}` when
 * there is none (Codex may invoke the command with no piped event).
 *
 * @param {NodeJS.ReadStream} stdin
 * @returns {Promise<Record<string, unknown>>}
 */
async function readEvent(stdin) {
  const input = await readStdin(stdin)
  if (!input) return {}
  try {
    const parsed = JSON.parse(input)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : {}
  } catch {
    return {}
  }
}

/**
 * @param {NodeJS.ReadStream} stdin
 * @returns {Promise<string>}
 */
function readStdin(stdin) {
  if (stdin.isTTY) return Promise.resolve('')
  stdin.setEncoding('utf8')
  return new Promise((resolve) => {
    let data = ''
    let settled = false
    const finish = (/** @type {string} */ value) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(value)
    }
    const timeout = setTimeout(() => finish(data), 1000)
    stdin.on('data', (chunk) => { data += chunk })
    stdin.on('end', () => finish(data))
    stdin.on('error', () => finish(''))
  })
}

/** @param {unknown} value */
function str(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
