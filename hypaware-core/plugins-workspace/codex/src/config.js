// @ts-check

import { isCronExpression } from '../../../../src/core/config/validate.js'
import { validateSessionNotice } from '../../../../src/core/config/session_notice.js'

/**
 * Config validation for the `@hypaware/codex` plugin's own `config`
 * block. v1 validates the optional `backfill` sub-object that drives
 * backfill-on-join (`{ on_join, window_days }`), and the optional
 * `attach` sub-object that drives attach-on-join, `{ on_join }`. Every
 * other key passes through untouched so existing configs keep working;
 * there is no top-level `backfill`/`attach` section and nothing new for
 * core to validate.
 *
 * Pure and dependency-free: it returns a `ValidationResult` so it plugs
 * straight into `ctx.configRegistry.registerSection` and is callable from
 * tests without spinning up observability.
 *
 * @import { ValidationError, ValidationResult } from '../../../../hypaware-plugin-kernel-types.js'
 */

/** Manifest `config_sections[].section` name this validator backs. */
export const CODEX_CONFIG_SECTION = 'codex'

/**
 * Validate the `@hypaware/codex` plugin config slice. Only the optional
 * `backfill` and `attach` policy blocks are checked; unknown sibling keys
 * are ignored so the validator stays additive over the existing config
 * surface.
 *
 * @ref LLP 0037#per-plugin-config-kernel-generic-reconciler [implements]:
 *   backfill policy ({ on_join, window_days }) lives in and is validated
 *   by the source plugin's own config section; the kernel reconciler adds
 *   no top-level schema.
 *
 * @param {unknown} value
 * @returns {ValidationResult}
 */
export function validateCodexConfig(value) {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: [{ pointer: '', message: 'codex config must be an object' }] }
  }
  const raw = /** @type {Record<string, unknown>} */ (value)
  const errors = [
    ...validateBackfillSection(raw.backfill, '/backfill', true),
    ...validateAttachSection(raw.attach, '/attach'),
    ...validateSessionNotice(raw.session_notice),
  ]
  if (raw.capture_mode !== undefined && raw.capture_mode !== 'transcript' && raw.capture_mode !== 'gateway') {
    errors.push({ pointer: '/capture_mode', message: 'capture_mode must be transcript or gateway' })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true }
}

/**
 * Validate the optional `backfill` policy block shared by every
 * backfill-capable source plugin: `on_join` (whether to import on join,
 * boolean) and `window_days` (how far back, positive integer). Both are
 * optional; unknown keys are rejected so a typo (`window_day`) surfaces
 * instead of being silently ignored. Pure: the caller chooses where the
 * returned pointers mount.
 *
 * @param {unknown} value
 * @param {string} pointer  JSON-pointer prefix for the `backfill` object
 * @param {boolean} [allowSweep] Codex owns the sweep cadence; other consumers keep their existing contract.
 * @returns {ValidationError[]}
 */
export function validateBackfillSection(value, pointer, allowSweep = false) {
  /** @type {ValidationError[]} */
  const errors = []
  if (value === undefined) return errors
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    errors.push({ pointer, message: 'backfill must be an object' })
    return errors
  }
  const raw = /** @type {Record<string, unknown>} */ (value)
  if (raw.on_join !== undefined && typeof raw.on_join !== 'boolean') {
    errors.push({ pointer: `${pointer}/on_join`, message: 'backfill.on_join must be a boolean' })
  }
  if (raw.window_days !== undefined) {
    const days = raw.window_days
    if (typeof days !== 'number' || !Number.isInteger(days) || days <= 0) {
      errors.push({
        pointer: `${pointer}/window_days`,
        message: 'backfill.window_days must be a positive integer',
      })
    }
  }
  // Validated where the key is admitted, not by the caller: `opencode`
  // imports this helper too, so a split check would hand the next
  // `allowSweep` caller an unvalidated cron.
  if (allowSweep && raw.sweep_cron !== undefined) {
    const cron = raw.sweep_cron
    if (typeof cron !== 'string' || !isCronExpression(cron)) {
      errors.push({
        pointer: `${pointer}/sweep_cron`,
        message: 'backfill.sweep_cron must be a valid 5-field cron expression',
      })
    }
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'on_join' && key !== 'window_days' && !(allowSweep && key === 'sweep_cron')) {
      errors.push({ pointer: `${pointer}/${key}`, message: `unknown backfill key '${key}'` })
    }
  }
  return errors
}

/**
 * Validate the optional `attach` policy block on a client-adapter plugin's
 * config: `on_join` (whether the daemon auto-attaches this client when a
 * joined host confirms a central config that enables it, boolean,
 * default true). Optional; unknown keys are rejected so a typo
 * (`on_joins`) surfaces instead of being silently ignored. Pure: the
 * caller chooses where the returned pointers mount.
 *
 * @ref LLP 0045#part-4-per-plugin-attach-config--status-surface [implements]:
 *   attach.on_join rides the client adapter's own config block, validated
 *   by this plugin's config-section validator beside validateBackfillSection;
 *   no top-level/core schema.
 *
 * @param {unknown} value
 * @param {string} pointer  JSON-pointer prefix for the `attach` object
 * @returns {ValidationError[]}
 */
export function validateAttachSection(value, pointer) {
  /** @type {ValidationError[]} */
  const errors = []
  if (value === undefined) return errors
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    errors.push({ pointer, message: 'attach must be an object' })
    return errors
  }
  const raw = /** @type {Record<string, unknown>} */ (value)
  if (raw.on_join !== undefined && typeof raw.on_join !== 'boolean') {
    errors.push({ pointer: `${pointer}/on_join`, message: 'attach.on_join must be a boolean' })
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'on_join') {
      errors.push({ pointer: `${pointer}/${key}`, message: `unknown attach key '${key}'` })
    }
  }
  return errors
}
