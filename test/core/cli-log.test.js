// @ts-check

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { CliLogFile, CliLogRecordExporter, CliLogSpanExporter, cliLogWanted } from '../../src/core/observability/cli_log.js'
import { createImportProgress } from '../../src/core/commands/backfill.js'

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
      severityNumber: 9,
      severityText: 'INFO',
      body: 'backfill.scan',
      attributes: { provider: 'claude' },
    }), /** @type {any} */ ({
      hrTime: [1_700_000_000, 0],
      severityNumber: 5,
      severityText: 'DEBUG',
      body: 'claude.backfill.session_projected',
      attributes: {},
    })])
    // Read before close: a run cut short keeps what it wrote. The debug record stays out.
    const written = lines(filePath)
    assert.equal(written.length, 1)
    const [line] = written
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

// @ref LLP 0638#import-progress [tests]
test('an import logs a slow file by name and size, and where it is on an interval', async () => {
  const { dir } = stage()
  try {
    const slow = path.join(dir, 'slow.jsonl')
    fs.writeFileSync(slow, 'x'.repeat(42))
    /** @type {Array<{ level: string, message: string, fields: any }>} */
    const logged = []
    const record = (/** @type {string} */ level) => (/** @type {string} */ message, /** @type {any} */ fields) => { logged.push({ level, message, fields }) }
    const log = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') }
    let clock = 0
    /** @type {Array<{ done: number, total: number }>} */
    const shown = []
    const result = /** @type {any} */ ({ items_seen: 0, rows_written: 0 })
    const progress = createImportProgress({ provider: 'claude', log, result, onProgress: (p) => { shown.push(p) }, intervalMs: 5, now: () => clock })
    await progress.file({ files_done: 0, files_total: 2, source_path: path.join(dir, 'fast.jsonl') })
    clock += 10
    await progress.file({ files_done: 1, files_total: 2, source_path: slow })
    clock += 5_000
    await new Promise((resolve) => setTimeout(resolve, 30))
    await progress.stop()
    assert.deepEqual(shown, [{ done: 0, total: 2 }, { done: 1, total: 2 }])
    const slowLines = logged.filter((l) => l.message === 'backfill.slow_file')
    assert.equal(slowLines.length, 1)
    assert.equal(slowLines[0].fields.file_name, 'slow.jsonl')
    assert.equal(JSON.stringify(slowLines[0].fields).includes(dir), false, 'no folder in the line')
    assert.equal(slowLines[0].fields.bytes, 42)
    assert.equal(slowLines[0].fields.duration_ms, 5_000)
    const tick = logged.find((l) => l.message === 'backfill.progress')
    assert.ok(tick, 'a progress line is logged on the interval')
    assert.equal(tick.fields.file_name, 'slow.jsonl')
    assert.equal(tick.fields.files_total, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('fast spans and query text stay out of the file; slow or failed spans stay in', () => {
  const { dir, filePath } = stage()
  try {
    const file = new CliLogFile({ filePath, command: 'query' })
    /** @param {string} name @param {number} ms @param {number} code @param {Record<string, unknown>} attributes */
    const span = (name, ms, code, attributes) => /** @type {any} */ ({
      name,
      startTime: [100, 0],
      endTime: [100 + Math.floor(ms / 1000), (ms % 1000) * 1e6],
      status: { code },
      attributes,
    })
    new CliLogSpanExporter(file).exportBatch([
      span('manifest.load', 2, 1, {}),
      span('query.execute_sql', 250, 1, { sql_truncated: 'select secret_term', refresh_mode: 'auto' }),
      span('backfill.write', 3, 2, {}),
      { ...span('query.execute_sql', 5, 2, { error_kind: 'parse' }), status: { code: 2, message: "near: ...text = 'zebrasecret' and" } },
    ])
    new CliLogRecordExporter(file).exportBatch([/** @type {any} */ ({
      hrTime: [100, 0], severityNumber: 9, body: 'query.done', attributes: { sql_truncated: 'select x', rows: 3 },
    })])
    file.close()
    const written = lines(filePath)
    assert.deepEqual(written.map((l) => l.name ?? l.event), ['query.execute_sql', 'backfill.write', 'query.execute_sql', 'query.done'])
    assert.deepEqual(written[0].attributes, { refresh_mode: 'auto' })
    assert.deepEqual(written[2].attributes, { error_kind: 'parse' })
    assert.equal(written[2].status, 'failed')
    assert.equal('status_message' in written[2], false)
    assert.deepEqual(written[3].attributes, { rows: 3 })
    assert.equal(fs.readFileSync(filePath, 'utf8').includes('zebrasecret'), false)
    assert.equal(fs.readFileSync(filePath, 'utf8').includes('secret_term'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
