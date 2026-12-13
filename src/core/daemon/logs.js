// @ts-check

import fs from 'node:fs'
import fsp from 'node:fs/promises'

import { daemonLogDir, daemonLogPath } from '../runtime/paths.js'

/** How long a failed daemon log waits before the next line tries to reopen it. */
const REOPEN_INTERVAL_MS = 60_000

/**
 * Persist rare CLI/policy transitions in the same local log as daemon events.
 * Callers supply only curated scalar fields, never credentials or payloads.
 * @param {{ stateRoot: string, event: string, fields?: Record<string, unknown>, level?: 'info' | 'warn' | 'error' }} args
 * @returns {Promise<boolean>}
 */
export async function appendDaemonLog({ stateRoot, event, fields = {}, level = 'info' }) {
  let file
  try {
    await fsp.mkdir(daemonLogDir(stateRoot), { recursive: true, mode: 0o700 })
    file = await fsp.open(daemonLogPath(stateRoot), 'a', 0o600)
    await file.writeFile(JSON.stringify({ ...fields, ts: new Date().toISOString(), level, event, pid: process.pid }) + '\n')
    await file.sync()
    return true
  } catch {
    return false
  } finally {
    await file?.close().catch(() => {})
  }
}

/**
 * @import { DaemonLogger } from '../../../src/core/daemon/types.js'
 */

/**
 * Open the daemon log file for append. One line per event in JSON
 * form so an operator can `cat | jq`. The file name is fixed per
 * `HYP_HOME` so the running daemon always writes to `daemon.log`;
 * the `runId` lands inside the records and not in the filename so
 * `tail -F daemon.log` survives restarts.
 *
 * @param {{ stateRoot: string, runId: string, mode: string }} args
 * @returns {DaemonLogger}
 */
export function openDaemonLog({ stateRoot, runId, mode }) {
  const dir = daemonLogDir(stateRoot)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const logPath = daemonLogPath(stateRoot)
  // A failed write (a full disk, a detached device) does not throw from
  // `stream.write`: the stream reports it later as an 'error' event and
  // destroys itself. With no listener that event ends the process (#3071),
  // so each stream holds one for its whole life. While the log is down,
  // lines are counted and dropped. The next line at least
  // REOPEN_INTERVAL_MS after the failure or the last attempt opens a new
  // stream and writes one error-level `daemon.log_resumed` line naming the
  // count and when the failure began, so `hyp status` counts the gap
  // (#3207). No timer: a log nobody writes to is not reopened.
  let down = false
  let closed = false
  let dropped = 0
  let failedAtMs = 0
  /** @type {string | null} */
  let failureCode = null
  let lastAttemptMs = 0

  /** @param {Error | null | undefined} error */
  function markFailed(error) {
    down = true
    if (failedAtMs === 0) {
      failedAtMs = Date.now()
      const code = /** @type {NodeJS.ErrnoException | null | undefined} */ (error)?.code
      failureCode = typeof code === 'string' ? code : null
    }
  }

  // One shared callback, so a written line allocates nothing extra. A line
  // the stream could not write, buffered lines included, reaches it with an
  // error and is counted.
  /** @param {Error | null | undefined} error */
  function lineWritten(error) {
    if (!error) return
    dropped += 1
    markFailed(error)
  }

  function open() {
    const opened = fs.createWriteStream(logPath, { flags: 'a', mode: 0o600 })
    opened.on('error', (error) => { if (opened === stream) markFailed(error) })
    return opened
  }
  let stream = open()

  /** @param {Record<string, unknown>} record @param {(error?: Error | null) => void} callback */
  function write(record, callback) {
    try {
      stream.write(JSON.stringify(record) + '\n', callback)
    } catch {
      // best-effort. Daemon must not crash because the log device is
      // full or detached.
    }
  }

  /** @param {number} now */
  function reopen(now) {
    lastAttemptMs = now
    stream = open()
    down = false
    const reported = dropped
    write({
      ts: new Date(now).toISOString(),
      level: 'error',
      event: 'daemon.log_resumed',
      pid: process.pid,
      dev_run_id: runId,
      mode,
      dropped_lines: reported,
      failed_at: new Date(failedAtMs).toISOString(),
      error_code: failureCode,
    }, (error) => {
      if (error) return markFailed(error)
      dropped -= reported
      failedAtMs = 0
      failureCode = null
    })
  }

  /**
   * @param {'info'|'warn'|'error'} level
   * @param {string} event
   * @param {Record<string, unknown>} [fields]
   */
  function emit(level, event, fields) {
    if (closed) return
    if (down) {
      const now = Date.now()
      if (now - Math.max(failedAtMs, lastAttemptMs) < REOPEN_INTERVAL_MS) {
        dropped += 1
        return
      }
      reopen(now)
    }
    write({
      ts: new Date().toISOString(),
      level,
      event,
      pid: process.pid,
      dev_run_id: runId,
      mode,
      ...(fields ?? {}),
    }, lineWritten)
  }

  return {
    path: logPath,
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    close() {
      // Resolve only once the stream has flushed every buffered line to
      // disk. The daemon awaits this before resolving `done` / exiting, so a
      // boot health event or shutdown line written moments earlier is never
      // lost to a half-flushed buffer. Under load, `stream.end()` alone
      // returns before the writes land, which intermittently dropped the
      // `daemon.degraded` line the #138 regression reads back.
      // Close never reopens: shutdown does not wait on a device that failed.
      // It ends whichever stream is current, a reopened one included, so a
      // resume line already handed to it is flushed or fails like any line.
      closed = true
      return new Promise((resolve) => {
        try {
          stream.once('error', () => resolve())
          stream.end(() => resolve())
        } catch {
          resolve()
        }
      })
    },
  }
}
