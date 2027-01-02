// @ts-check

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CliLogFile, CliLogRecordExporter, CliLogSpanExporter, cliLogWanted, HOOK_FAILURE_LOG_INTERVAL_MS, isOwnFixedText, logHookUnavailable, scrubErrorText } from '../../src/core/observability/cli_log.js'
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

// @ref LLP 0638#hook-failures [tests]
test('a hook that keeps failing logs once an hour per hook command, and never creates the state root', () => {
  const { dir } = stage()
  try {
    const stateRoot = path.join(dir, 'hypaware')
    const nowMs = Date.now()
    const log = (/** @type {string} */ command, /** @type {number} */ at) => logHookUnavailable({ stateRoot, command, attributes: {}, nowMs: at })
    log('claude-hook', nowMs)
    assert.equal(fs.existsSync(stateRoot), false)
    fs.mkdirSync(stateRoot)
    log('claude-hook', nowMs)
    log('claude-hook', nowMs + HOOK_FAILURE_LOG_INTERVAL_MS - 1000)
    log('codex-hook', nowMs + 1000)
    log('claude-hook', nowMs + HOOK_FAILURE_LOG_INTERVAL_MS + 1000)
    assert.deepEqual(lines(path.join(stateRoot, 'logs', 'cli.log')).map((line) => line.command), ['claude-hook', 'codex-hook', 'claude-hook'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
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
    progress.saving()
    await progress.stop()
    assert.deepEqual(shown, [{ done: 0, total: 2 }, { done: 1, total: 2 }, { done: 2, total: 2, saving: true }])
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

// @ref LLP 0638#import-progress [tests]
test('an import progress line says where the time went, and takes only numbers from the provider', async () => {
  const { dir } = stage()
  try {
    /** @type {Array<{ message: string, fields: any }>} */
    const logged = []
    const record = (/** @type {string} */ message, /** @type {any} */ fields) => { logged.push({ message, fields }) }
    const log = { debug: record, info: record, warn: record, error: record }
    const result = /** @type {any} */ ({ items_seen: 3, rows_written: 40 })
    const stepMs = { materialize: 0, write: 0 }
    const progress = createImportProgress({ provider: 'claude', log, result, stepMs, intervalMs: 60_000, now: () => 0 })
    await progress.file({ files_done: 2, files_total: 9, source_path: path.join(dir, 'a.jsonl'), repo_probes: 7, repo_probe_ms: 300, note: dir })
    stepMs.materialize = 120
    stepMs.write = 45
    await progress.stop()
    const lines = logged.filter((l) => l.message === 'backfill.progress')
    assert.equal(lines.length, 1, 'a run shorter than the interval still logs its totals once')
    const { fields } = lines[0]
    assert.equal(fields.repo_probes, 7)
    assert.equal(fields.repo_probe_ms, 300)
    assert.equal(fields.materialize_ms, 120)
    assert.equal(fields.write_ms, 45)
    assert.equal(fields.files_done, 2)
    assert.equal(fields.files_total, 9)
    assert.ok(fields.rss_bytes > 0 && fields.heap_used_bytes > 0)
    assert.equal(JSON.stringify(fields).includes(dir), false, 'a provider string never reaches the line')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// A progress line is diagnostics. Reading memory throws EMFILE when the
// process is out of descriptors, and stop() runs in the import's finally.
test('a progress line that cannot read memory still logs, and stop() never throws', async () => {
  /** @type {Array<{ message: string, fields: any }>} */
  const logged = []
  const record = (/** @type {string} */ message, /** @type {any} */ fields) => { logged.push({ message, fields }) }
  const log = { debug: record, info: record, warn: record, error: record }
  const original = process.memoryUsage
  process.memoryUsage = /** @type {any} */ (() => { throw Object.assign(new Error('EMFILE: too many open files, uv_resident_set_memory'), { code: 'EMFILE' }) })
  try {
    const progress = createImportProgress({ provider: 'claude', log, result: /** @type {any} */ ({ items_seen: 1, rows_written: 1 }), intervalMs: 60_000, now: () => 0 })
    await progress.file({ files_done: 0, files_total: 1 })
    await progress.stop()
  } finally {
    process.memoryUsage = original
  }
  const lines = logged.filter((l) => l.message === 'backfill.progress')
  assert.equal(lines.length, 1)
  assert.equal('rss_bytes' in lines[0].fields, false)
  assert.equal('heap_used_bytes' in lines[0].fields, false)

  const throwing = { debug() {}, info() { throw new Error('log sink failed') }, warn() { throw new Error('log sink failed') }, error() {} }
  const quiet = createImportProgress({ provider: 'claude', log: throwing, result: /** @type {any} */ ({ items_seen: 0, rows_written: 0 }), intervalMs: 60_000, slowFileMs: 0, now: () => 0 })
  await quiet.file({ files_done: 0, files_total: 1, source_path: '/x/a.jsonl' })
  await quiet.stop()
})

test('a progress line takes at most 16 provider counters, only under short lowercase names, after none of the runner fields', async () => {
  /** @type {Array<{ message: string, fields: any }>} */
  const logged = []
  const record = (/** @type {string} */ message, /** @type {any} */ fields) => { logged.push({ message, fields }) }
  const log = { debug: record, info: record, warn: record, error: record }
  /** @type {Record<string, unknown>} */
  const attributes = { files_done: 1, files_total: 2, provider: 9, elapsed_ms: 1, 'Bad-Key': 1, CamelCase: 2, ['x'.repeat(65)]: 3, '/home/ann/repo': 4 }
  for (let i = 0; i < 20; i++) attributes[`counter_${i}`] = i
  const progress = createImportProgress({ provider: 'claude', log, result: /** @type {any} */ ({ items_seen: 1, rows_written: 1 }), intervalMs: 60_000, now: () => 0 })
  await progress.file(attributes)
  await progress.stop()
  const { fields } = logged.filter((l) => l.message === 'backfill.progress')[0]
  assert.equal(fields.provider, 'claude', 'a counter never replaces the provider name')
  assert.equal(fields.elapsed_ms, 0, 'or a runner field')
  for (const bad of ['Bad-Key', 'CamelCase', 'x'.repeat(65), '/home/ann/repo']) assert.equal(bad in fields, false, bad)
  const counters = Object.keys(fields).filter((k) => k.startsWith('counter_'))
  assert.ok(counters.length <= 16, `${counters.length} counters`)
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
    // The failed query's own message is replaced by its class, or by `error text` when the span recorded none (hyparam/hypaware#3130).
    assert.equal(written[2].status_message, '[dropped: error text]')
    assert.deepEqual(written[3].attributes, { rows: 3 })
    assert.equal(fs.readFileSync(filePath, 'utf8').includes('zebrasecret'), false)
    assert.equal(fs.readFileSync(filePath, 'utf8').includes('secret_term'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// @ref LLP 0638#no-content [tests]: an error's own text is scrubbed of secrets, and a failed query's text never reaches the file
test('a failed span or a log line keeps its error message with secrets masked, and a failed query only its class', () => {
  const { dir, filePath } = stage()
  try {
    const file = new CliLogFile({ filePath, command: 'client' })
    /** @param {string} name @param {string} message @param {string} [type] */
    const failed = (name, message, type) => /** @type {any} */ ({
      name,
      startTime: [100, 0],
      endTime: [100, 1e6],
      status: { code: 2, message },
      attributes: {},
      events: type ? [{ name: 'exception', attributes: { 'exception.type': type, 'exception.message': message } }] : [],
    })
    new CliLogSpanExporter(file).exportBatch([
      failed('client.attach', `malformed JSON in /home/u/.claude/settings.json: Unexpected token 's', ..."yHelper": sk-ant-PLANTED"... is not valid JSON`, 'Error'),
      failed('query.execute_sql', `Column "planted_column" not found`, 'Error'),
      failed('command.run', 'exit 2'),
      failed('plugin.install', 'lock_write_error'),
    ])
    new CliLogRecordExporter(file).exportBatch([/** @type {any} */ ({
      hrTime: [100, 0], severityNumber: 13, severityText: 'WARN', body: 'cache.cursor_read',
      attributes: { read_error: `SyntaxError: Unexpected token 'p', ..."apiKey": "PLANTEDKEY"... is not valid JSON`, error_kind: 'cursor_unreadable', reason: 'stale_cursor', error: 'ECONNREFUSED' },
    })])
    file.close()
    const text = fs.readFileSync(filePath, 'utf8')
    for (const planted of ['PLANTED', 'planted_column']) assert.equal(text.includes(planted), false, planted)
    const written = lines(filePath)
    assert.deepEqual(written.slice(0, 4).map((l) => l.status_message), [
      `malformed JSON in /home/u/.claude/settings.json: Unexpected token 's', <input> is not valid JSON`,
      '[dropped: Error]',
      'exit 2',
      'lock_write_error',
    ])
    assert.deepEqual(written[4].attributes, { read_error: `SyntaxError: Unexpected token 'p', <input> is not valid JSON`, error_kind: 'cursor_unreadable', reason: 'stale_cursor', error: 'ECONNREFUSED' })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('our own fixed forms are kept, an error message is not', () => {
  for (const kept of ['exit 1', 'exit -1', 'ECONNREFUSED', 'MALFORMED_JSON', 'failed', 'lock_write_error', 'update_probe_failed']) assert.equal(isOwnFixedText(kept), true, kept)
  for (const dropped of ['fetch failed', 'Unexpected end of JSON input', 'unknown table payroll', 'all dataset commits failed', '', 'x'.repeat(65)]) assert.equal(isOwnFixedText(dropped), false, dropped)
})

test('a real failing command with a secret in a malformed settings file leaves none of it in cli.log', { timeout: 60_000 }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-log-attach-'))
  try {
    fs.mkdirSync(path.join(home, '.hyp'), { recursive: true })
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(home, '.hyp', 'hypaware-config.json'), JSON.stringify({
      version: 2,
      plugins: [{ name: '@hypaware/claude' }, { name: '@hypaware/ai-gateway', config: { listen: '127.0.0.1:18799' } }],
    }))
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"apiKeyHelper": sk-ant-PLANTEDSECRET}')
    const bin = fileURLToPath(new URL('../../bin/hypaware.js', import.meta.url))
    const env = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, HYP_HOME: path.join(home, '.hyp') }
    const attach = spawnSync(process.execPath, [bin, 'client', 'attach', 'claude'], { env, encoding: 'utf8' })
    assert.notEqual(attach.status, 0, 'the malformed settings file fails the attach')
    const query = spawnSync(process.execPath, [bin, 'query', 'sql', "select planted_column from ai_gateway_messages where x = 'PLANTEDLITERAL' and"], { env, encoding: 'utf8' })
    assert.notEqual(query.status, 0, 'the broken query fails')
    const text = fs.readFileSync(path.join(home, '.hyp', 'hypaware', 'logs', 'cli.log'), 'utf8')
    assert.match(text, /"status":"failed"/, 'the failures are in the file')
    for (const planted of ['PLANTED', 'planted_column', 'PLANTEDLITERAL']) assert.equal(text.includes(planted), false, planted)
    assert.match(text, /is not valid JSON/, 'the attach failure keeps its scrubbed message')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('error text is matched by the field name suffix, nested values included, and a self-scrubbed field is kept', () => {
  // Secrets are masked in every error-text field; the rest of the message stays for diagnosis.
  const { dir, filePath } = stage()
  try {
    const file = new CliLogFile({ filePath, command: 'query' })
    new CliLogRecordExporter(file).exportBatch([/** @type {any} */ ({
      hrTime: [100, 0], severityNumber: 13, severityText: 'WARN', body: 'query.refresh_failed',
      attributes: {
        refresh_first_failure: `Error: cannot read https://u:PLANTED-A@host/x.parquet`,
        lastError: 'TypeError: token ghp_PLANTEDB is not a function',
        detail: { files: [{ path: '/x', error: 'SyntaxError: bad record "password": "PLANTED-C"' }], kind: 'refresh_failed' },
        error_stack: 'Error: HYP_REMOTE_TOKEN=PLANTED-D\n    at run (/x.js:1:1)',
        stderr_excerpt: 'npm error code E404 npm error 404 Not Found - GET https://registry.example/x',
        error_kind: 'refresh_failed',
        flush_reason: 'backfill:claude',
        hyp_reason: 'boot-already-confirmed',
        is_error: true,
      },
    })])
    file.close()
    const text = fs.readFileSync(filePath, 'utf8')
    for (const planted of ['PLANTED-A', 'PLANTEDB', 'PLANTED-C', 'PLANTED-D']) assert.equal(text.includes(planted), false, planted)
    const attrs = lines(filePath)[0].attributes
    assert.equal(attrs.refresh_first_failure, 'Error: cannot read https://u:***@host/x.parquet')
    assert.equal(attrs.lastError, 'TypeError: token ghp_*** is not a function')
    assert.deepEqual(attrs.detail, { files: [{ path: '/x', error: 'SyntaxError: bad record "password": "***"' }], kind: 'refresh_failed' })
    assert.equal(attrs.error_stack, 'Error: HYP_REMOTE_TOKEN=***\n    at run (/x.js:1:1)')
    // `npmOutputExcerpt` scrubbed it where it was made (hyparam/hypaware#3125).
    assert.equal(attrs.stderr_excerpt, 'npm error code E404 npm error 404 Not Found - GET https://registry.example/x')
    assert.equal(attrs.error_kind, 'refresh_failed')
    assert.equal(attrs.flush_reason, 'backfill:claude')
    assert.equal(attrs.hyp_reason, 'boot-already-confirmed')
    assert.equal(attrs.is_error, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the command on every line is masked when argv[0] is a pasted token, and kept when it is a guess', () => {
  const { dir, filePath } = stage()
  try {
    const token = 'ghp_' + 'a1B2'.repeat(9)
    const file = new CliLogFile({ filePath, command: token })
    new CliLogRecordExporter(file).exportBatch([/** @type {any} */ ({ hrTime: [100, 0], severityNumber: 9, body: 'x', attributes: {} })])
    file.close()
    assert.equal(fs.readFileSync(filePath, 'utf8').includes('a1B2'), false)
    assert.equal(new CliLogFile({ filePath, command: 'statsu' }).command, 'statsu')
    assert.equal(new CliLogFile({ filePath, command: 'x'.repeat(200) }).command.length, 64)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('scrubErrorText drops the quote a JSON parse error takes from a transcript, and stays fast on a long run of word characters', () => {
  let message = ''
  try { JSON.parse('[{"role":"user","text":"do this quietly"}, undefined]') } catch (err) { message = /** @type {Error} */ (err).message }
  const scrubbed = scrubErrorText(message)
  assert.equal(scrubbed.includes('quietly'), false)
  assert.match(scrubbed, /<input> is not valid JSON$/)
  // The shape Node gives when the quote crosses a line of a pretty-printed export.
  message = `Unexpected token 'x', ..."text": "do this\n  quietly\n x"... is not valid JSON`
  assert.equal(scrubErrorText(message).includes('quietly'), false, 'a quote across a line break is dropped too')
  assert.match(scrubErrorText(message), /<input> is not valid JSON$/)
  const started = performance.now()
  const out = scrubErrorText('TOKEN'.repeat(200_000))
  assert.ok(performance.now() - started < 1000, 'linear on a 1 MB run')
  assert.equal(out.length, 1000)
})
