// @ts-check

/**
 * @import { Writable } from 'node:stream'
 */

/**
 * Resolve once a writable stream has drained its buffered output. Resolves
 * immediately when nothing is pending, and on `error` (e.g. EPIPE when the
 * reader has gone away) so a caller awaiting it before `process.exit` is
 * never blocked.
 *
 * `process.exit()` terminates synchronously and drops whatever is still
 * buffered in stdout/stderr: for a pipe that means output past the ~64KiB
 * pipe buffer is silently truncated. Awaiting this on stdout/stderr before
 * exiting guarantees every byte reached the OS first. (Writing to a file
 * never hit this because file writes complete synchronously.)
 *
 * @param {Writable} stream
 * @returns {Promise<void>}
 */
export function flushStream(stream) {
  return new Promise((resolve) => {
    if (stream.writableLength === 0) {
      resolve()
      return
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    stream.once('error', finish)
    // The write callback fires after this (empty) chunk and all preceding
    // buffered writes have been handed to the OS.
    stream.write('', finish)
  })
}

/**
 * How long `exitWhenIdle` lets the event loop empty on its own before it
 * forces the exit. Long enough for V8's background compile of the fetch
 * parser to finish (well under 300ms where measured), short enough that a
 * command which left a handle open still ends without a visible stall.
 */
export const EXIT_GRACE_MS = 250

/**
 * End the process with `code` without calling `process.exit()` while the
 * runtime is still busy: set the exit code and let the event loop empty, so
 * Node exits on its own. A command that left a referenced handle behind (a
 * timer, a server, stdin) would hold the loop open forever, so an unref'd
 * timer forces the exit after `graceMs`; the timer itself never holds the
 * loop.
 *
 * On Windows `process.exit()` aborts the process (libuv assertion
 * `!(handle->flags & UV_HANDLE_CLOSING)` in `src\win\async.c`, exit code
 * 0xC0000409) when a V8 worker thread posts a task while the exit is tearing
 * the platform down. The first `fetch` of a process starts exactly such
 * work: V8 tiers up undici's WebAssembly HTTP parser on a background thread,
 * so a short remote command printed its result and then crashed. Leaving
 * through an empty loop makes Node drain those tasks first.
 *
 * @param {number} code
 * @param {{
 *   proc?: { exitCode?: number | string | null, exit(code?: number): void },
 *   graceMs?: number,
 * }} [opts]
 * @returns {NodeJS.Timeout} the fallback timer, for a test to clear
 */
export function exitWhenIdle(code, { proc = process, graceMs = EXIT_GRACE_MS } = {}) {
  proc.exitCode = code
  return setTimeout(() => proc.exit(code), graceMs).unref()
}
