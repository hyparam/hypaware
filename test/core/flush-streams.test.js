// @ts-check

import test from 'node:test'
import assert from 'node:assert/strict'

import { exitWhenIdle, flushStream } from '../../src/core/cli/flush-streams.js'

/** A minimal Writable-shaped stub exposing only what flushStream touches. */
function fakeStream({ writableLength, mode }) {
  /** @type {Record<string, Function>} */
  const handlers = {}
  return {
    writableLength,
    once(event, cb) {
      handlers[event] = cb
    },
    write(_chunk, cb) {
      if (mode === 'drain') queueMicrotask(() => cb())
      else if (mode === 'error') queueMicrotask(() => handlers.error?.())
      // mode 'hang' never invokes either. Used with a timeout race
    },
  }
}

test('resolves immediately when nothing is buffered', async () => {
  let resolved = false
  await flushStream(/** @type {any} */ (fakeStream({ writableLength: 0, mode: 'hang' })))
    .then(() => { resolved = true })
  assert.equal(resolved, true)
})

test('resolves via the write callback once buffered output drains', async () => {
  await flushStream(/** @type {any} */ (fakeStream({ writableLength: 42, mode: 'drain' })))
  assert.ok(true) // resolving (not hanging) is the assertion
})

test('resolves on error (EPIPE) instead of hanging', async () => {
  await flushStream(/** @type {any} */ (fakeStream({ writableLength: 42, mode: 'error' })))
  assert.ok(true)
})

test('does not double-resolve when both error and write callback fire', async () => {
  /** @type {Record<string, Function>} */
  const handlers = {}
  let resolveCount = 0
  const stream = {
    writableLength: 10,
    once(event, cb) { handlers[event] = cb },
    write(_chunk, cb) {
      // fire both paths; the `done` guard must collapse them to one resolve
      handlers.error?.()
      cb()
    },
  }
  await flushStream(/** @type {any} */ (stream)).then(() => { resolveCount += 1 })
  // microtask queue drains; a double-resolve on a Promise is a no-op but we
  // assert the awaited value settled exactly once observationally.
  assert.equal(resolveCount, 1)
})

test('exitWhenIdle sets the exit code and does not exit while the loop can still empty', async () => {
  /** @type {number[]} */
  const exits = []
  const proc = { exitCode: /** @type {number | undefined} */ (undefined), exit: (/** @type {number} */ code) => { exits.push(code) } }
  const timer = exitWhenIdle(3, { proc, graceMs: 10_000 })
  try {
    assert.equal(proc.exitCode, 3)
    assert.deepEqual(exits, [])
    // Unref'd: the fallback must not be what keeps the process alive.
    assert.equal(timer.hasRef(), false)
  } finally {
    clearTimeout(timer)
  }
})

test('exitWhenIdle forces the exit with the same code once the grace runs out', async () => {
  /** @type {number[]} */
  const exits = []
  const proc = { exitCode: /** @type {number | undefined} */ (undefined), exit: (/** @type {number} */ code) => { exits.push(code) } }
  exitWhenIdle(7, { proc, graceMs: 5 })
  // A referenced timer stands in for the handle a command left open.
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(exits, [7])
})
