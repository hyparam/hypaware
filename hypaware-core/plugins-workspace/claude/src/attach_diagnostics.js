// @ts-check

import fs from 'node:fs/promises'

import { isLoopbackHost } from '../../../../src/core/util/loopback.js'
import { perSignalOtlpOverrides } from '../../../../src/core/config/otlp_precedence.js'

/**
 * Attach-time diagnostics for the conditions that let `hyp client attach
 * claude` report success while capture records nothing, or records through a
 * route an operator diagnosing onboarding needs to know about. Everything
 * here is read once per attach (a handful of env reads and one stat), and
 * nothing returned carries a value that could hold a credential: a base URL
 * is reduced to its host, and an env key is named, never echoed.
 */

/**
 * Where Claude Code reads enterprise managed settings, which outrank the
 * user settings file attach writes. Only the file is checked, not its
 * contents: presence alone is what tells an operator to look there.
 *
 * @param {NodeJS.Platform} platform
 * @returns {string | undefined}
 */
export function claudeManagedSettingsPath(platform) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json'
  if (platform === 'linux') return '/etc/claude-code/managed-settings.json'
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
  return undefined
}

/**
 * Reduce a base-URL env value to what is safe to log: whether it is set,
 * whether it names this machine, and its host. Userinfo, path and query are
 * dropped, because that is where a token would ride.
 *
 * @param {unknown} value
 * @returns {{ set: boolean, loopback: boolean, host: string | null }}
 */
export function classifyBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return { set: false, loopback: false, host: null }
  try {
    const host = new URL(value.trim()).hostname
    return { set: true, loopback: isLoopbackHost(host), host }
  } catch {
    return { set: true, loopback: false, host: null }
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function truthyFlag(value) {
  if (typeof value !== 'string') return false
  const v = value.trim().toLowerCase()
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no'
}

/**
 * Classify the environment attach runs in. `routing` is context for every
 * attach; `findings` are the conditions worth a WARN, each with its own
 * `error_kind` so a log search can tell them apart.
 *
 * Claude capture rides Claude Code's own OTLP export, which does not depend
 * on the inference route, so a third-party `ANTHROPIC_BASE_URL` or the
 * Bedrock / Vertex switches are recorded as context rather than warned on.
 * A per-signal OTLP endpoint in the shell does take the events elsewhere, so
 * it is a finding (key names only).
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ managedSettingsPresent: boolean }} facts
 * @returns {{ routing: Record<string, string | boolean | null>, findings: { error_kind: string, [key: string]: unknown }[] }}
 */
export function classifyClaudeAttachEnv(env, { managedSettingsPresent }) {
  const baseUrl = classifyBaseUrl(env.ANTHROPIC_BASE_URL)
  const routing = {
    anthropic_base_url_set: baseUrl.set,
    anthropic_base_url_loopback: baseUrl.loopback,
    anthropic_base_url_host: baseUrl.host,
    claude_code_use_bedrock: truthyFlag(env.CLAUDE_CODE_USE_BEDROCK),
    claude_code_use_vertex: truthyFlag(env.CLAUDE_CODE_USE_VERTEX),
    managed_settings_present: managedSettingsPresent,
  }
  /** @type {{ error_kind: string, [key: string]: unknown }[]} */
  const findings = []
  if (managedSettingsPresent) findings.push({ error_kind: 'managed_settings_present' })
  const overrides = perSignalOtlpOverrides(env)
  if (overrides.length > 0) findings.push({ error_kind: 'otlp_endpoint_override', env_keys: overrides.join(',') })
  return { routing, findings }
}

/**
 * Stat the managed-settings path. Any error reads as absent: this is a
 * diagnostic, and it must never fail an attach.
 *
 * @param {NodeJS.Platform} platform
 * @returns {Promise<{ path: string | undefined, present: boolean }>}
 */
export async function probeClaudeManagedSettings(platform) {
  const p = claudeManagedSettingsPath(platform)
  if (p === undefined) return { path: undefined, present: false }
  try {
    await fs.stat(p)
    return { path: p, present: true }
  } catch {
    return { path: p, present: false }
  }
}

/**
 * The position a JSON parse error reports, without its message: V8 quotes a
 * snippet of the input in some messages, and a settings file holds API keys.
 *
 * @param {unknown} err
 * @returns {{ position: number | null, line: number | null, column: number | null }}
 */
export function jsonParseErrorPosition(err) {
  const message = err instanceof Error ? err.message : ''
  const pos = /position (\d+)/.exec(message)
  const lc = /line (\d+) column (\d+)/.exec(message)
  return {
    position: pos ? Number(pos[1]) : null,
    line: lc ? Number(lc[1]) : null,
    column: lc ? Number(lc[2]) : null,
  }
}
