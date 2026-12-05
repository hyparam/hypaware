// @ts-check

import fs from 'node:fs'
import path from 'node:path'

import { hrTimeToIso } from './runtime.js'

/**
 * @import { LogRecord } from '../../../src/core/observability/types.js'
 * @import { Span } from './runtime.js'
 */

/** A span shorter than this, and not failed, stays out of the file. */
export const CLI_LOG_MIN_SPAN_MS = 100

/**
 * Attributes that carry what a person typed rather than what the program did.
 * The file is diagnostics; the text of a query stays out of it.
 */
const CONTENT_ATTRIBUTES = new Set(['sql_truncated'])

/**
 * Attributes that carry an error's text (`err.message`, `String(err)`, a
 * child's stderr). Their value is kept only when it is one of our own fixed
 * forms (see {@link isOwnFixedText}); otherwise only the error's class is.
 */
const ERROR_TEXT_ATTRIBUTES = new Set(['message', 'error', 'error_message', 'reason', 'detail', 'stderr', 'failure', 'read_error', 'cause'])

/**
 * Whether a status message or error text is one of our own fixed forms, safe
 * to write as is: a command's `exit <n>`, an error code (`ECONNREFUSED`,
 * `MALFORMED_JSON`), or a lowercase kind (`lock_write_error`, `failed`). An
 * error's own message is none of these: it can quote what it failed on (a
 * JSON parse error quotes the file around the error, a query error the
 * names in the query), so it never reaches the file. A sentence of our own
 * is dropped too, since a sentence of lowercase words can as easily carry a
 * name someone typed.
 *
 * @ref LLP 0638#no-content [implements]: by rule, so a new span or field starts safe
 * @param {string} text
 * @returns {boolean}
 */
export function isOwnFixedText(text) {
  return /^exit -?\d{1,3}$/.test(text)
    || /^[A-Z][A-Z0-9_]{1,63}$/.test(text)
    || /^[a-z][a-z0-9_]{0,63}$/.test(text)
}

/**
 * The error class at the head of an error's text (`SyntaxError: ...`), or
 * null.
 *
 * @param {string} text
 * @returns {string | null}
 */
function leadingErrorClass(text) {
  const match = /^([A-Z][A-Za-z0-9]{0,63}(?:Error|Exception)):/.exec(text)
  return match ? match[1] : null
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function safeErrorText(value) {
  if (typeof value !== 'string' || isOwnFixedText(value)) return value
  return `[dropped: ${leadingErrorClass(value) ?? 'error text'}]`
}

/**
 * @param {Record<string, unknown>} attributes
 * @returns {Record<string, unknown>}
 */
function withoutContent(attributes) {
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (CONTENT_ATTRIBUTES.has(key)) continue
    out[key] = ERROR_TEXT_ATTRIBUTES.has(key) ? safeErrorText(value) : value
  }
  return out
}

/**
 * A failed span's status message as the file may hold it: kept when it is
 * one of our own fixed forms, else replaced by the class of the error the
 * span recorded (`exception.type`), never its text.
 *
 * @param {Span} span
 * @returns {{ status_message?: string }}
 */
function statusMessageOf(span) {
  const message = span.status.message
  if (!message) return {}
  if (isOwnFixedText(message)) return { status_message: message }
  const recorded = (span.events ?? []).find((event) => event.name === 'exception')?.attributes?.['exception.type']
  const errorClass = typeof recorded === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(recorded) ? recorded : leadingErrorClass(message)
  return { status_message: `[dropped: ${errorClass ?? 'error text'}]` }
}

/** OTel's INFO severity number; the file keeps INFO and above. */
const SEVERITY_INFO = 9

/** A file past this size at process start is rolled to `<file>.1`. */
export const CLI_LOG_ROTATE_BYTES = 10 * 1024 * 1024

/** One process writes at most this much, then one truncation line. */
export const CLI_LOG_PROCESS_BYTES = 10 * 1024 * 1024

/**
 * Whether a command line writes the CLI log. The daemon has its own log and
 * runs for days; client hooks run on every tool call and would bury the
 * commands a person ran.
 *
 * @ref LLP 0638#which-processes [implements]: every command but the daemon and the client hooks
 * @param {string[]} argv
 * @returns {boolean}
 */
export function cliLogWanted(argv) {
  const command = argv[0] ?? ''
  return command !== 'daemon' && !command.endsWith('-hook')
}

/**
 * Append-only JSONL log of one CLI process's logs and spans, shared by every
 * CLI process on the machine.
 *
 * Writes are synchronous so a run cut short by Ctrl-C, the case this log is
 * for, keeps every line it emitted. A failure to open or write disables the
 * file for the rest of the process and never reaches the command.
 *
 * The log never creates the state root. Until it exists (a first `hyp init`
 * before it writes config, or a setup preview, which must leave HOME empty)
 * lines wait in memory under the same byte cap, and land once it does.
 *
 * @ref LLP 0638#bounded [implements]: roll once at start past the rotate size, cap each process's bytes
 */
export class CliLogFile {
  /**
   * @param {{ filePath: string, command: string, rotateBytes?: number, processBytes?: number }} opts
   */
  constructor({ filePath, command, rotateBytes = CLI_LOG_ROTATE_BYTES, processBytes = CLI_LOG_PROCESS_BYTES }) {
    this.filePath = filePath
    this.command = command
    this.rotateBytes = rotateBytes
    this.processBytes = processBytes
    /** @type {number | undefined} */
    this.fd = undefined
    this.written = 0
    this.disabled = false
    this.truncated = false
    /** @type {string[]} */
    this.pending = []
  }

  /** @returns {number | undefined} */
  open() {
    if (this.fd !== undefined || this.disabled) return this.fd
    try {
      const dir = path.dirname(this.filePath)
      if (!fs.existsSync(path.dirname(dir))) return undefined
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        if (fs.statSync(this.filePath).size > this.rotateBytes) fs.renameSync(this.filePath, `${this.filePath}.1`)
      } catch {
        // No file yet, or another process rolled it first.
      }
      this.fd = fs.openSync(this.filePath, 'a', 0o600)
    } catch {
      this.disabled = true
    }
    return this.fd
  }

  /** @param {Record<string, unknown>} record */
  write(record) {
    if (this.disabled || this.truncated) return
    let line = JSON.stringify({ ...record, pid: process.pid, command: this.command }) + '\n'
    if (this.written + line.length > this.processBytes) {
      line = JSON.stringify({ ts: new Date().toISOString(), kind: 'log', event: 'cli_log.truncated', pid: process.pid, command: this.command }) + '\n'
      this.truncated = true
    }
    this.written += line.length
    const fd = this.open()
    if (fd === undefined) {
      if (!this.disabled) this.pending.push(line)
      return
    }
    try {
      if (this.pending.length > 0) {
        fs.writeSync(fd, this.pending.join(''))
        this.pending = []
      }
      fs.writeSync(fd, line)
    } catch {
      this.disabled = true
    }
  }

  close() {
    const fd = this.fd
    this.fd = undefined
    this.disabled = true
    this.pending = []
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

/** Span exporter over a shared {@link CliLogFile}. */
export class CliLogSpanExporter {
  /** @param {CliLogFile} file */
  constructor(file) {
    this.file = file
  }

  /** @param {Span[]} spans */
  exportBatch(spans) {
    for (const span of spans) {
      const durationMs = (span.endTime[0] - span.startTime[0]) * 1e3 + (span.endTime[1] - span.startTime[1]) / 1e6
      // @ref LLP 0638#import-progress [implements]: per-item spans would fill the cap on a large import; only the slow or failed ones say anything
      if (durationMs < CLI_LOG_MIN_SPAN_MS && span.status.code !== 2) continue
      this.file.write({
        ts: hrTimeToIso(span.endTime),
        kind: 'span',
        name: span.name,
        duration_ms: Math.round(durationMs),
        status: span.status.code === 2 ? 'failed' : span.status.code === 1 ? 'ok' : 'unset',
        ...statusMessageOf(span),
        attributes: withoutContent(span.attributes),
      })
    }
  }

  forceFlush() {}

  shutdown() {
    this.file.close()
  }
}

/** Log record exporter over a shared {@link CliLogFile}. */
export class CliLogRecordExporter {
  /** @param {CliLogFile} file */
  constructor(file) {
    this.file = file
  }

  /** @param {LogRecord[]} records */
  exportBatch(records) {
    for (const record of records) {
      // @ref LLP 0638#import-progress [implements]: per-record chatter (one line per imported session) stays out of the file
      if ((record.severityNumber ?? 0) < SEVERITY_INFO) continue
      this.file.write({
        ts: hrTimeToIso(record.hrTime || record.hrTimeObserved || [0, 0]),
        kind: 'log',
        level: record.severityText ?? '',
        event: typeof record.body === 'string' ? record.body : String(record.body ?? ''),
        attributes: withoutContent(record.attributes),
      })
    }
  }

  forceFlush() {}

  shutdown() {
    this.file.close()
  }
}
