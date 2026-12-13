// @ts-check

// A failed daemon.log write must not end the process (#3071). Node reports a
// failed stream write as an 'error' event, not a throw, so the logger has to
// hold a listener for the stream's whole life. These run in the test process
// itself: without the listener, the error is uncaught and fails the test.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'

import { openDaemonLog } from '../../src/core/daemon/logs.js'
import { daemonLogPath } from '../../src/core/runtime/paths.js'

/** @param {any} t */
async function stateRoot(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hyp-daemon-log-error-'))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  return dir
}

test('a log write that fails with ENOSPC drops the line, later lines are dropped too, and close still resolves', async (t) => {
  const root = await stateRoot(t)
  let writes = 0
  // The device is full from the first write: the stream reports it the way
  // fs.WriteStream does, through the write callback, so it surfaces as an
  // 'error' event and the stream destroys itself.
  t.mock.method(fs, 'createWriteStream', () => new Writable({
    write(_chunk, _encoding, callback) {
      writes += 1
      callback(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' }))
    },
  }))
  const log = openDaemonLog({ stateRoot: root, runId: 'r1', mode: 'test' })
  log.info('daemon.first', { n: 1 })
  // Let the failed write's 'error' event fire. Unhandled, it is an uncaught
  // exception here and the test fails.
  await tick()
  await tick()
  assert.equal(writes, 1)
  log.warn('daemon.second', { n: 2 })
  log.error('daemon.third', { n: 3 })
  await tick()
  assert.equal(writes, 1, 'a line after the failure is dropped, not handed to the destroyed stream')
  await log.close()
})

/**
 * A device that fails while `failing.on` is true and records every line
 * otherwise. Each `fs.createWriteStream` call is one stream; the test reads
 * the lines each stream took.
 * @param {any} t
 */
function flakyDevice(t) {
  const failing = { on: true }
  /** @type {string[][]} */
  const streams = []
  t.mock.method(fs, 'createWriteStream', () => {
    /** @type {string[]} */
    const lines = []
    streams.push(lines)
    return new Writable({
      write(chunk, _encoding, callback) {
        if (failing.on) {
          callback(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' }))
          return
        }
        lines.push(String(chunk))
        callback()
      },
    })
  })
  return { failing, streams }
}

test('a log that failed reopens on the next line a minute later and says how many lines it dropped (#3207)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T23:30:00.000Z') })
  const root = await stateRoot(t)
  const { failing, streams } = flakyDevice(t)
  const log = openDaemonLog({ stateRoot: root, runId: 'r1', mode: 'test' })

  log.info('daemon.first')
  await tick()
  await tick()
  log.info('daemon.second')
  t.mock.timers.tick(59_999)
  log.info('daemon.third')
  // Within the minute no new stream is opened: lines are counted, not retried.
  assert.equal(streams.length, 1)

  failing.on = false
  t.mock.timers.tick(1)
  log.warn('daemon.fourth', { n: 4 })
  await tick()
  assert.equal(streams.length, 2)
  const written = streams[1].map((line) => JSON.parse(line))
  assert.deepEqual(written.map((line) => line.event), ['daemon.log_resumed', 'daemon.fourth'])
  const resumed = written[0]
  assert.equal(resumed.level, 'error')
  assert.equal(resumed.dropped_lines, 3)
  assert.equal(resumed.failed_at, '2026-12-13T23:30:00.000Z')
  assert.equal(resumed.error_code, 'ENOSPC')
  // The resume line names the gap only: no dropped line's event or fields.
  assert.deepEqual(Object.keys(resumed).sort(), ['dev_run_id', 'dropped_lines', 'error_code', 'event', 'failed_at', 'level', 'mode', 'pid', 'ts'])

  log.info('daemon.fifth')
  await tick()
  assert.equal(streams.length, 2, 'a healthy log opens nothing more')
  assert.deepEqual(streams[1].map((line) => JSON.parse(line).event), ['daemon.log_resumed', 'daemon.fourth', 'daemon.fifth'])
  await log.close()
})

test('a reopen that fails again keeps counting from the first failure and waits another minute (#3207)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T23:30:00.000Z') })
  const root = await stateRoot(t)
  const { failing, streams } = flakyDevice(t)
  const log = openDaemonLog({ stateRoot: root, runId: 'r1', mode: 'test' })

  log.info('daemon.first')
  await tick()
  await tick()
  t.mock.timers.tick(60_000)
  // Still full: the reopen's resume line and this line fail on the new stream.
  log.info('daemon.second')
  await tick()
  await tick()
  assert.equal(streams.length, 2)
  t.mock.timers.tick(30_000)
  log.info('daemon.third')
  assert.equal(streams.length, 2, 'no retry within a minute of the last attempt')

  failing.on = false
  t.mock.timers.tick(30_000)
  log.info('daemon.fourth')
  await tick()
  assert.equal(streams.length, 3)
  const written = streams[2].map((line) => JSON.parse(line))
  assert.deepEqual(written.map((line) => line.event), ['daemon.log_resumed', 'daemon.fourth'])
  // first, second and third; the failed resume line is not a dropped line.
  assert.equal(written[0].dropped_lines, 3)
  assert.equal(written[0].failed_at, '2026-12-13T23:30:00.000Z')
  await log.close()
})

test('close does not reopen a failed log, and a line after close is ignored (#3207)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-13T23:30:00.000Z') })
  const root = await stateRoot(t)
  const { failing, streams } = flakyDevice(t)
  const log = openDaemonLog({ stateRoot: root, runId: 'r1', mode: 'test' })
  log.info('daemon.first')
  await tick()
  await tick()
  failing.on = false
  t.mock.timers.tick(60_000)
  await log.close()
  log.info('daemon.after_close')
  assert.equal(streams.length, 1)
})

test('a real full device (/dev/full) does not end the process', { skip: !fs.existsSync('/dev/full') && 'no /dev/full on this platform' }, async (t) => {
  const root = await stateRoot(t)
  const logPath = daemonLogPath(root)
  await fsp.mkdir(path.dirname(logPath), { recursive: true })
  await fsp.symlink('/dev/full', logPath)
  const log = openDaemonLog({ stateRoot: root, runId: 'r1', mode: 'test' })
  log.info('daemon.first', { n: 1 })
  // The write fails on the thread pool; give its 'error' event time to land.
  await new Promise((resolve) => setTimeout(resolve, 200))
  log.info('daemon.second', { n: 2 })
  await new Promise((resolve) => setTimeout(resolve, 50))
  await log.close()
})
