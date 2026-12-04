// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { CliLogFile, CliLogRecordExporter, cliLogWanted } from '../../src/core/observability/cli_log.js'

/** @returns {{ dir: string, filePath: string }} */
function stage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-log-'))
  return { dir, filePath: path.join(dir, 'logs', 'cli.log') }
}

/** @param {string} filePath */
function lines(filePath) {
  return fs.readFileSync(filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
}

// @ref LLP 0638#which-processes [tests]
test('every command writes the CLI log except the daemon and the client hooks', () => {
  assert.equal(cliLogWanted(['init']), true)
  assert.equal(cliLogWanted(['backfill', 'claude']), true)
  assert.equal(cliLogWanted([]), true)
  assert.equal(cliLogWanted(['daemon', 'run']), false)
  assert.equal(cliLogWanted(['claude-hook', 'session-context']), false)
  assert.equal(cliLogWanted(['codex-hook', 'classify-cwd']), false)
})

test('a log record lands as one line, synchronously, with the command and pid', () => {
  const { dir, filePath } = stage()
  try {
    const file = new CliLogFile({ filePath, command: 'init' })
    new CliLogRecordExporter(file).exportBatch([/** @type {any} */ ({
      hrTime: [1_700_000_000, 0],
      severityText: 'INFO',
      body: 'backfill.scan',
      attributes: { provider: 'claude' },
    })])
    // Read before close: a run cut short keeps what it wrote.
    const [line] = lines(filePath)
    assert.equal(line.kind, 'log')
    assert.equal(line.event, 'backfill.scan')
    assert.equal(line.command, 'init')
    assert.equal(line.pid, process.pid)
    assert.deepEqual(line.attributes, { provider: 'claude' })
    file.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// @ref LLP 0638#bounded [tests]
test('an oversized file rolls at start and one process stops at its cap', () => {
  const { dir, filePath } = stage()
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'x'.repeat(200))
    const file = new CliLogFile({ filePath, command: 'backfill', rotateBytes: 100, processBytes: 300 })
    for (let i = 0; i < 20; i++) file.write({ kind: 'log', event: `e${i}` })
    file.close()
    assert.equal(fs.readFileSync(`${filePath}.1`, 'utf8').length, 200)
    const written = lines(filePath)
    assert.equal(written.at(-1).event, 'cli_log.truncated')
    assert.ok(written.length < 20)
    assert.ok(fs.statSync(filePath).size <= 300 + 200)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('lines wait in memory until the state root exists, and the log never creates it', () => {
  const { dir } = stage()
  try {
    const stateRoot = path.join(dir, 'hypaware')
    const filePath = path.join(stateRoot, 'logs', 'cli.log')
    const file = new CliLogFile({ filePath, command: 'init' })
    file.write({ kind: 'log', event: 'before' })
    assert.equal(fs.existsSync(stateRoot), false)
    fs.mkdirSync(stateRoot)
    file.write({ kind: 'log', event: 'after' })
    file.close()
    assert.deepEqual(lines(filePath).map((line) => line.event), ['before', 'after'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('an unwritable log location disables the file without throwing', () => {
  const { dir } = stage()
  try {
    const blocker = path.join(dir, 'blocker')
    fs.writeFileSync(blocker, '')
    const file = new CliLogFile({ filePath: path.join(blocker, 'cli.log'), command: 'init' })
    file.write({ kind: 'log', event: 'a' })
    assert.equal(file.disabled, true)
    file.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
