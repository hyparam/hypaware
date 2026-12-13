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
