// @ts-check

import fs from 'node:fs'
import fsp from 'node:fs/promises'

import { daemonLogDir, daemonLogPath } from '../runtime/paths.js'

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
  const stream = fs.createWriteStream(logPath, { flags: 'a', mode: 0o600 })
  // A failed write (a full disk, a detached device) does not throw from
  // `stream.write`: the stream reports it later as an 'error' event and
  // destroys itself. With no listener that event ends the process (#3071),
  // so one stands for the stream's whole life. A destroyed stream writes
  // nothing more, so later lines are dropped rather than written.
  let failed = false
  stream.on('error', () => { failed = true })

  /**
   * @param {'info'|'warn'|'error'} level
   * @param {string} event
   * @param {Record<string, unknown>} [fields]
   */
  function emit(level, event, fields) {
    if (failed) return
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      pid: process.pid,
      dev_run_id: runId,
      mode,
      ...(fields ?? {}),
    }
    try {
      stream.write(JSON.stringify(record) + '\n')
    } catch {
      // best-effort. Daemon must not crash because the log device is
      // full or detached.
    }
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
