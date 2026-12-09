// @ts-check

import { spawn } from 'node:child_process'
import process from 'node:process'

import { Attr, getLogger } from '../observability/index.js'

/**
 * Spawn the platform browser opener for `url`, detached, so the login flow
 * does not hold the opener process. Returns whether an opener was found; the
 * caller prints the URL for manual open when it was not (or under
 * `--no-browser`). The caller owns the protocol and fallback instructions.
 *
 * @param {string} url
 * @param {{ platform?: NodeJS.Platform, spawnImpl?: typeof spawn }} [opts]
 * @returns {boolean}
 * @ref LLP 0058#d8 [implements]: best-effort browser opener with a caller-owned printed-URL fallback
 */
export function openBrowser(url, opts = {}) {
  const platform = opts.platform ?? process.platform
  const spawnImpl = opts.spawnImpl ?? spawn
  const opener = openerFor(platform)
  if (!opener) return false
  const log = getLogger('browser')
  // The opener's name and its outcome only: never the URL, whose query can
  // carry login state.
  const base = { [Attr.COMPONENT]: 'browser', [Attr.OPERATION]: 'browser.open', opener: opener.command }
  try {
    const child = spawnImpl(opener.command, [...opener.args, url], {
      detached: true,
      stdio: 'ignore',
    })
    // A missing opener (e.g. no `xdg-open`) is delivered ASYNCHRONOUSLY as an
    // 'error' event, not a synchronous throw. Without a listener that becomes
    // an uncaught exception that crashes the process. Swallow it: the printed
    // URL and the poll timeout are the real backstops (LLP 0058 D8). The
    // boolean return is therefore best-effort, not a guarantee it opened.
    // Logged, though, along with an opener that ran and failed (`xdg-open`
    // with no display exits non-zero), so a "the browser never opened" report
    // can be told apart from one that did.
    if (child && typeof child.on === 'function') {
      child.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
        log.warn('browser.open_failed', { ...base, [Attr.STATUS]: 'failed', [Attr.ERROR_KIND]: err?.code ?? 'spawn_error' })
      })
      child.on('exit', (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
        if (code === 0) return
        log.warn('browser.open_failed', {
          ...base,
          [Attr.STATUS]: 'failed',
          [Attr.ERROR_KIND]: signal ? 'opener_signaled' : 'opener_exit_nonzero',
          ...(code !== null ? { exit_code: code } : {}),
          ...(signal ? { signal } : {}),
        })
      })
    }
    if (child && typeof child.unref === 'function') child.unref()
    log.info('browser.open_spawned', { ...base, [Attr.STATUS]: 'ok' })
    return true
  } catch (err) {
    log.warn('browser.open_failed', {
      ...base,
      [Attr.STATUS]: 'failed',
      [Attr.ERROR_KIND]: /** @type {NodeJS.ErrnoException} */ (err)?.code ?? 'spawn_threw',
    })
    return false
  }
}

/**
 * @param {NodeJS.Platform} platform
 * @returns {{ command: string, args: string[] } | undefined}
 */
function openerFor(platform) {
  if (platform === 'darwin') return { command: 'open', args: [] }
  // win32: NOT `cmd /c start <url>`. cmd treats `&` as a command separator, so
  // an unquoted authorize URL (always multi-param: code_challenge, state, ...)
  // is truncated at the first `&`, opening a PKCE-less URL. rundll32
  // is spawned directly (no shell), so the URL reaches the handler verbatim.
  if (platform === 'win32') return { command: 'rundll32', args: ['url.dll,FileProtocolHandler'] }
  // Treat every other Unix as freedesktop (xdg-open). A missing xdg-open
  // surfaces as an async spawn 'error' event (swallowed above); the caller
  // keeps polling and the URL is printed, so login still completes manually.
  return { command: 'xdg-open', args: [] }
}
