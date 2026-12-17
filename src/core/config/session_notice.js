// @ts-check

import { readObservabilityEnv } from '../observability/env.js'
import { resolveConfigPath } from '../runtime/boot.js'
import { resolveCentralLayerPath } from './apply.js'
import { readRawPlugins, recordingState } from './client_recording.js'

/**
 * @import { PluginName, ValidationError } from '../../../hypaware-plugin-kernel-types.js'
 * @import { RawPluginEntry } from '../../../src/core/config/types.js'
 */

/** The per-plugin config key, on the owning collector plugin's `config`. */
export const SESSION_NOTICE_KEY = 'session_notice'

/**
 * Installed hooks and listeners read both layers fresh so an edit takes
 * effect without restarting the daemon. Only an explicit opt-in counts.
 *
 * @ref LLP 0649#key [implements]: each collector defaults to silent
 * @ref LLP 0649#layers [implements]: either the person or the organization can enable the notice
 * @param {{ env: NodeJS.ProcessEnv, plugin: PluginName }} args
 * @returns {Promise<boolean>}
 */
export async function isSessionNoticeOn({ env, plugin }) {
  try {
    const { local, central } = await readLayers(env)
    return keyOn(local, central, plugin)
  } catch {
    return false
  }
}

/**
 * Whether a notice is shown for a chat starting now: the key above, and the
 * client's own recording switch (LLP 0466) on. A client whose recording is off
 * records nothing, so there is no true "recording" line to show; the switch is
 * read the way backfill and attach read it, both layers. Attach keeps using
 * {@link isSessionNoticeOn}: `hyp client attach` turns recording back on only
 * after the plugin's attach ran, so the hook must not depend on the switch.
 *
 * @ref LLP 0648#verdict: silence, not a wrong statement
 * @param {{ env: NodeJS.ProcessEnv, plugin: PluginName }} args
 * @returns {Promise<boolean>}
 */
export async function isSessionNoticeShown({ env, plugin }) {
  try {
    const { local, central } = await readLayers(env)
    return keyOn(local, central, plugin) && !recordingState(local, central).detached.has(plugin)
  } catch {
    return false
  }
}

/** @param {NodeJS.ProcessEnv} env */
async function readLayers(env) {
  const { stateDir, hypHome } = readObservabilityEnv(env)
  const centralPath = resolveCentralLayerPath({ stateRoot: stateDir })
  const [local, central] = await Promise.all([
    readRawPlugins(resolveConfigPath({ env, hypHome })),
    centralPath ? readRawPlugins(centralPath) : [],
  ])
  return { local, central }
}

/** @param {ReadonlyArray<RawPluginEntry>} local @param {ReadonlyArray<RawPluginEntry>} central @param {string} plugin */
function keyOn(local, central, plugin) {
  return noticeValue(central, plugin) === 'on' || noticeValue(local, plugin) === 'on'
}

/**
 * @param {ReadonlyArray<RawPluginEntry>} entries
 * @param {string} plugin
 * @returns {unknown}
 */
function noticeValue(entries, plugin) {
  const entry = entries.find((candidate) => candidate.name === plugin)
  const config = /** @type {{ config?: unknown } | undefined} */ (entry)?.config
  return config && typeof config === 'object' ? /** @type {Record<string, unknown>} */ (config)[SESSION_NOTICE_KEY] : undefined
}

/**
 * Shared by every collector plugin's config validator, so the key means the
 * same thing in each section.
 *
 * @param {unknown} value
 * @returns {ValidationError[]}
 */
export function validateSessionNotice(value) {
  return value === undefined || value === 'on' || value === 'off' ? []
    : [{ pointer: `/${SESSION_NOTICE_KEY}`, message: `${SESSION_NOTICE_KEY} must be "on" or "off"` }]
}
