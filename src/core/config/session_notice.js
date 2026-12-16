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
 * Whether one collector's start-of-chat recording notice is shown. On unless
 * the person turned it off on this machine.
 *
 * The two layers are not symmetric here, on purpose. The notice tells a
 * person they are being recorded, so the only party who may silence it is
 * that person: `"off"` counts only in the local layer, and it counts there
 * even for a plugin the org config names, where the merge otherwise drops
 * the local entry. The org config can require the notice (`"on"` there
 * outranks a local `"off"`) and cannot remove it (`"off"` there is ignored).
 *
 * Raw reads of both layers, fresh on every call, the way the recording
 * switch is read: a hook is its own process and a listener booted on an
 * older config, and neither should need a restart to honor an edit. An
 * unreadable layer reads as silent on the question, so a broken config shows
 * the notice, never hides it.
 *
 * @ref LLP 0649#key [implements]: one on/off key on the collector plugin's own config, default on
 * @ref LLP 0649#layers [implements]: local "off" silences, central "on" requires, central "off" is ignored
 * @param {{ env: NodeJS.ProcessEnv, plugin: PluginName }} args
 * @returns {Promise<boolean>}
 */
export async function isSessionNoticeOn({ env, plugin }) {
  try {
    const { local, central } = await readLayers(env)
    return keyOn(local, central, plugin)
  } catch {
    return true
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
    if (recordingState(local, central).detached.has(plugin)) return false
    return keyOn(local, central, plugin)
  } catch {
    return true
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
  if (noticeValue(central, plugin) === 'on') return true
  return noticeValue(local, plugin) !== 'off'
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
