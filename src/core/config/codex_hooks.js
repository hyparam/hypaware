// @ts-check

import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { findInstalledHypawareBin, isEphemeralBinPath } from '../cli/global_install.js'
import { isSessionNoticeOn } from './session_notice.js'
import { atomicWriteFile } from '../util/fs_atomic.js'
import { isPlainObject } from '../util/json_util.js'

/**
 * The one hook HypAware keeps in Codex's `hooks.json`, the
 * `SessionStart` handler that prints the recording notice.
 *
 * Ownership is by command, not by a marker key: Codex owns this file's schema
 * and a key it does not know is not ours to add. A handler is ours when its
 * command runs `codex-hook classify-cwd`; attach replaces exactly those and
 * detach removes exactly those, so a user's own hooks are never touched and a
 * second attach never stacks a second copy.
 *
 * Codex asks its user to review a hook before it runs and ties that approval
 * to the command text, so the command is kept byte-stable across attaches:
 * a rewrite with the same command changes nothing on disk.
 *
 * @ref LLP 0650#ownership [implements]: ours by command, never by a marker key in a file whose schema Codex owns
 */
const CODEX_NOTICE_HOOK_PATTERN = /^(?:[A-Za-z0-9_./:-]+|'(?:[^']|'\\'')+'|"[^"]+") codex-hook classify-cwd$/

/**
 * The binary path as the managed handler's command spells it. Codex runs a
 * hook through `sh -lc` on POSIX but `cmd /C` on Windows, where a single quote
 * is a literal character, so a Windows path is wrapped in double quotes (a
 * Windows path cannot contain one). The same rule Claude's attach uses for its
 * own hook commands.
 *
 * @param {string} bin
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function quoteHookBin(bin, platform = process.platform) {
  if (/^[A-Za-z0-9_./:-]+$/.test(bin)) return bin
  if (platform === 'win32') return `"${bin}"`
  return `'${bin.replace(/'/g, `'\\''`)}'`
}

const CLI_BIN_PATH = fileURLToPath(new URL('../../../bin/hypaware.js', import.meta.url))

/**
 * @ref LLP 0650#attach [implements]: install the `SessionStart` handler that shows the recording
 * notice (Codex prints a hook's `systemMessage` to its user). Best effort by
 * construction: the notice is never worth a failed attach, so every failure
 * becomes a `skipped` reason the attach output can say.
 *
 * An `npx` run has no binary that will still exist when Codex next starts, so
 * it prefers an installed one and skips when there is none.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} configPath
 * @param {boolean} [dryRun]
 * @returns {Promise<{ changed: boolean, hooksPath: string, skipped?: string }>}
 */
export async function syncCodexNoticeHook(env, configPath, dryRun = false) {
  const hooksPath = codexHooksPath(configPath)
  try {
    // @ref LLP 0649#codex [implements]: notice off means no hook, so Codex never asks anyone to review a handler that prints nothing
    if (!await isSessionNoticeOn({ env, plugin: '@hypaware/codex' })) {
      if (!dryRun) await removeCodexNoticeHook({ hooksPath })
      return { changed: false, hooksPath }
    }
    const explicit = [env.HYPAWARE_BIN, env.HYP_BIN].find((value) => typeof value === 'string' && value.trim() !== '')
    const bin = explicit ? path.resolve(explicit)
      : !isEphemeralBinPath(CLI_BIN_PATH, env) ? CLI_BIN_PATH
        : findInstalledHypawareBin(env)
    if (!bin) return { changed: false, hooksPath, skipped: 'no installed hyp binary to point the hook at' }
    return await installCodexNoticeHook({ hooksPath, command: `${quoteHookBin(bin)} codex-hook classify-cwd`, dryRun })
  } catch {
    return { changed: false, hooksPath, skipped: 'hooks.json could not be written' }
  }
}

/**
 * @param {{ stdout: { write(chunk: string): unknown }, dryRun?: boolean }} attachCtx
 * @param {{ changed: boolean, hooksPath: string, skipped?: string }} notice
 */
export function writeNoticeHookLine(attachCtx, notice) {
  if (notice.skipped) attachCtx.stdout.write(`  Recording notice not installed: ${notice.skipped} (${notice.hooksPath}).\n`)
  else if (notice.changed) attachCtx.stdout.write(attachCtx.dryRun
    ? `  Would add the recording notice hook to ${notice.hooksPath}.\n`
    : `  Added the recording notice hook to ${notice.hooksPath}. Codex asks you to review it once (\`/hooks\`); the notice shows after your first prompt.\n`)
}

const EVENT = 'SessionStart'

/**
 * `hooks.json` sits beside `config.toml` in `$CODEX_HOME`.
 * @param {string} configPath absolute path of Codex's `config.toml`
 * @returns {string}
 */
export function codexHooksPath(configPath) {
  return path.join(path.dirname(configPath), 'hooks.json')
}

/**
 * Add (or refresh) the managed `SessionStart` handler. Never throws on a file
 * it cannot understand: a `hooks.json` that is not the shape Codex documents
 * is left alone and reported, because a notice is not worth breaking a
 * user's hooks or failing an attach over.
 *
 * @param {{ hooksPath: string, command: string, dryRun?: boolean, fs?: typeof fsp }} args
 * @returns {Promise<{ changed: boolean, hooksPath: string, skipped?: string }>}
 */
export async function installCodexNoticeHook({ hooksPath, command, dryRun = false, fs = fsp }) {
  const read = await readHooks(hooksPath, fs)
  if (read.skipped) return { changed: false, hooksPath, skipped: read.skipped }
  const value = read.value
  strip(value)
  const hooks = /** @type {Record<string, unknown>} */ (value.hooks ??= {})
  const groups = Array.isArray(hooks[EVENT]) ? /** @type {unknown[]} */ (hooks[EVENT]) : []
  hooks[EVENT] = [...groups, { hooks: [{ type: 'command', command, timeout: 10 }] }]
  const body = JSON.stringify(value, null, 2) + '\n'
  const changed = body !== read.raw
  if (changed && !dryRun) await atomicWriteFile(hooksPath, body, { mode: 0o600, dirMode: 0o700, fsync: true, expectedMtimeMs: read.mtimeMs, fs })
  return { changed, hooksPath }
}

/**
 * Remove the managed handler, and the file with it when nothing else is left
 * in one this code would have created. A file it cannot read as Codex hooks
 * is left in place.
 *
 * @param {{ hooksPath: string, fs?: typeof fsp }} args
 * @returns {Promise<{ changed: boolean, hooksPath: string }>}
 */
export async function removeCodexNoticeHook({ hooksPath, fs = fsp }) {
  const read = await readHooks(hooksPath, fs)
  if (read.skipped || read.raw === undefined || !strip(read.value)) return { changed: false, hooksPath }
  const value = read.value
  if (Object.keys(value).length === 0) await fs.unlink(hooksPath)
  else await atomicWriteFile(hooksPath, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, dirMode: 0o700, fsync: true, expectedMtimeMs: read.mtimeMs, fs })
  return { changed: true, hooksPath }
}

/**
 * Drop every managed handler, then the groups, event and `hooks` root that
 * emptied. Returns whether anything was removed.
 *
 * @param {Record<string, unknown>} value
 * @returns {boolean}
 */
function strip(value) {
  const hooks = value.hooks
  if (!isPlainObject(hooks) || !Array.isArray(hooks[EVENT])) return false
  let removed = false
  const kept = []
  for (const group of /** @type {unknown[]} */ (hooks[EVENT])) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) { kept.push(group); continue }
    const handlers = group.hooks.filter((handler) => !(isPlainObject(handler) && handler.type === 'command' &&
      typeof handler.command === 'string' && CODEX_NOTICE_HOOK_PATTERN.test(handler.command)))
    if (handlers.length === group.hooks.length) { kept.push(group); continue }
    removed = true
    if (handlers.length > 0) kept.push({ ...group, hooks: handlers })
  }
  if (!removed) return false
  if (kept.length > 0) hooks[EVENT] = kept
  else delete hooks[EVENT]
  if (Object.keys(hooks).length === 0) delete value.hooks
  return true
}

/**
 * @param {string} hooksPath
 * @param {typeof fsp} fs
 * @returns {Promise<{ value: Record<string, unknown>, raw?: string, mtimeMs?: number, skipped?: string }>}
 */
async function readHooks(hooksPath, fs) {
  let raw
  let mtimeMs
  try {
    mtimeMs = (await fs.stat(hooksPath)).mtimeMs
    raw = await fs.readFile(hooksPath, 'utf8')
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return { value: {} }
    return { value: {}, skipped: 'hooks.json could not be read' }
  }
  /** @type {unknown} */
  let value
  try { value = JSON.parse(raw) } catch { return { value: {}, skipped: 'hooks.json is not valid JSON' } }
  if (!isPlainObject(value) || (value.hooks !== undefined && !isPlainObject(value.hooks)) ||
      (isPlainObject(value.hooks) && value.hooks[EVENT] !== undefined && !Array.isArray(value.hooks[EVENT]))) {
    return { value: {}, skipped: 'hooks.json is not in the shape Codex documents' }
  }
  return { value, raw, mtimeMs }
}
