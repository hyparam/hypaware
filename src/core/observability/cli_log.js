// @ts-check

import fs from 'node:fs'
import path from 'node:path'

import { hrTimeToIso } from './runtime.js'
import { redactSecretText } from '../secret_rules.js'
import { cliLogPath, daemonRunDir } from '../runtime/paths.js'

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
 * The last word of an attribute name that marks it as error text
 * (`err.message`, `String(err)`, a child's output): `message`,
 * `read_error`, `refresh_first_failure`, `lastError`, `stderr_excerpt`. Such
 * a value, and every string nested inside it, is kept as is when it is one
 * of our own fixed forms (see {@link isOwnFixedText}), and scrubbed
 * otherwise. By name suffix, so a new field named like error text
 * starts safe.
 */
const ERROR_TEXT_SUFFIXES = ['message', 'msg', 'error', 'errors', 'failure', 'failures', 'reason', 'detail', 'details', 'stderr', 'stdout', 'cause', 'excerpt', 'stack']

/**
 * Error-text fields that carry their own scrub and are written as they are.
 * `stderr_excerpt` is npm's output from a failed global install, cut to 500
 * characters after `npmOutputExcerpt` masks credentials in it (hyparam/hypaware#3125,
 * with that PR's two stated limits); dropping it would leave the install
 * failure it exists for unexplained. Add a field here only with the same:
 * a scrub of its own, written next to where the value is made.
 */
const SELF_SCRUBBED_FIELDS = new Set(['stderr_excerpt'])

/** The verdict per field name. Names are a small fixed set; the cap bounds a caller that mints them. */
const ERROR_TEXT_KEY_CACHE = new Map()
const ERROR_TEXT_KEY_CACHE_MAX = 1024

/**
 * @param {string} key
 * @returns {boolean}
 */
function isErrorTextKey(key) {
  const known = ERROR_TEXT_KEY_CACHE.get(key)
  if (known !== undefined) return known
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[_.-]/)
  const verdict = !SELF_SCRUBBED_FIELDS.has(key) && ERROR_TEXT_SUFFIXES.includes(words[words.length - 1])
  if (ERROR_TEXT_KEY_CACHE.size < ERROR_TEXT_KEY_CACHE_MAX) ERROR_TEXT_KEY_CACHE.set(key, verdict)
  return verdict
}

/**
 * Whether a status message or error text is one of our own fixed forms, safe
 * to write as is: a command's `exit <n>`, an error code (`ECONNREFUSED`,
 * `MALFORMED_JSON`), or a lowercase kind (`lock_write_error`, `failed`,
 * `backfill:claude`, `boot-already-confirmed`). An error's own message is
 * none of these: it can quote what it failed on (a JSON parse error quotes
 * the file around the error, a query error the names in the query), so it
 * is scrubbed before it reaches the file (see {@link scrubErrorText}).
 * Known limit: a whole value shaped like one of our codes passes: one
 * lowercase word, a dotted, colon or hyphen word (`login.acmecorp.example`,
 * `acme-corp-prod`, `ann:hunter2`), a hex or base32 string, an AWS key id.
 *
 * @ref LLP 0638#no-content [implements]: our own fixed forms pass as is; other error text is scrubbed
 * @param {string} text
 * @returns {boolean}
 */
export function isOwnFixedText(text) {
  return /^exit -?\d{1,3}$/.test(text)
    || /^[A-Z][A-Z0-9_]{1,63}$/.test(text)
    || /^[a-z][a-z0-9_.:-]{0,63}$/.test(text)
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

/** An error's text is cut to this many characters after it is scrubbed. */
const ERROR_TEXT_MAX_CHARS = 1000

/** An error's text is cut to this many characters before it is scrubbed. */
const ERROR_TEXT_SCRUB_CHARS = 4 * ERROR_TEXT_MAX_CHARS

/**
 * The excerpt of its input that Node's JSON parse error quotes
 * (`Unexpected token 's', ..."yHelper": sk-ant-PLA"... is not valid JSON`).
 * The input is often a transcript or a settings file, so the excerpt is a
 * piece of a conversation or a key: the message keeps its token and drops the
 * quote.
 */
// Bounded, so a text with many openings and no close stays linear; Node quotes about ten characters a side.
const JSON_PARSE_EXCERPT = /, (?:\.\.\.)?"[\s\S]{0,64}?"(?:\.\.\.)? is not valid JSON/g

/**
 * An error's own text, scrubbed: the shared secret rules, then what they
 * miss in the fragment an error quotes (a JSON parse error quotes about ten
 * characters of the file, so a key shows up cut short): a known token prefix
 * and whatever follows it, a URL password, and the value of an env name that
 * says it is a credential. Scrubbed before it is cut, while a credential is
 * still whole. The quote of its input a JSON parse error carries is dropped
 * first. Known limit: a fragment of a secret with none of these shapes in any
 * other error that quotes its input passes.
 *
 * @param {string} text
 * @returns {string}
 */
export function scrubErrorText(text) {
  // Cut first to a bound the scrub's cost cannot outgrow, with room left so a
  // credential at the final cut is still whole when it is matched.
  const bounded = text.length > ERROR_TEXT_SCRUB_CHARS ? text.slice(0, ERROR_TEXT_SCRUB_CHARS) : text
  return redactSecretText(bounded.replace(JSON_PARSE_EXCERPT, ', <input> is not valid JSON'))
    .replace(/\b(sk-ant-|sk-proj-|sk-|ghp_|gho_|ghs_|github_pat_|npm_|xox[abpr]-|AKIA)[^\s"'`,;)}\]]+/g, '$1***')
    // A URL password runs to the last @ before the host.
    .replace(/(\/\/[^\s/:@]*:)[^\s/]*@/g, '$1***@')
    // Names bounded on both sides, so a long run of word characters stays linear.
    .replace(/(\b[A-Za-z0-9_]{0,64}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH)[A-Za-z0-9_]{0,64}["']?\s*[=:]\s*["']?)[^\s"',;}]+/gi, '$1***')
    .slice(0, ERROR_TEXT_MAX_CHARS)
}

/**
 * An error-text value as the file may hold it: every string in it, however
 * deeply it sits in an object or array, is kept as is when it is one of our
 * own fixed forms, and scrubbed otherwise.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function safeErrorText(value, depth = 0) {
  if (typeof value === 'string') return isOwnFixedText(value) ? value : scrubErrorText(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= 6) return '[dropped: nested]'
  if (Array.isArray(value)) return value.map((item) => safeErrorText(item, depth + 1))
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = safeErrorText(item, depth + 1)
  return out
}

/**
 * @param {Record<string, unknown>} attributes
 * @returns {Record<string, unknown>}
 */
function withoutContent(attributes) {
  /** @type {Record<string, unknown> | undefined} */
  let out
  for (const key in attributes) {
    const value = attributes[key]
    const kept = CONTENT_ATTRIBUTES.has(key) ? undefined : isErrorTextKey(key) ? safeErrorText(value) : value
    // Copy only once a field changes: most lines carry no error text.
    if (out === undefined && kept === value && !CONTENT_ATTRIBUTES.has(key)) continue
    if (out === undefined) {
      out = {}
      for (const earlier in attributes) {
        if (earlier === key) break
        out[earlier] = attributes[earlier]
      }
    }
    if (!CONTENT_ATTRIBUTES.has(key)) out[key] = kept
  }
  return out ?? attributes
}

/**
 * Spans whose failure text is what a person typed: a failed query's message
 * quotes the SQL around the error. Its class stays; its text does not.
 */
const CONTENT_STATUS_SPANS = new Set(['query.execute_sql'])

/**
 * A failed span's status message as the file may hold it: kept when it is
 * one of our own fixed forms, else scrubbed. A span whose message quotes
 * typed text keeps only the class of the error it recorded
 * (`exception.type`).
 *
 * @param {Span} span
 * @returns {{ status_message?: string }}
 */
function statusMessageOf(span) {
  const message = span.status.message
  if (!message) return {}
  if (isOwnFixedText(message)) return { status_message: message }
  if (!CONTENT_STATUS_SPANS.has(span.name)) return { status_message: scrubErrorText(message) }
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

/** A client hook that keeps failing writes one line per this long. */
export const HOOK_FAILURE_LOG_INTERVAL_MS = 60 * 60 * 1000

/**
 * Log that a client hook could not run because its plugin is unavailable.
 * Hooks get no CLI log of their own, so this writes the one line directly.
 * The marker's mtime is when this hook command last logged. Never throws, and
 * never creates the state root.
 *
 * @ref LLP 0638#hook-failures [implements]: a failed hook logs at most once an hour per hook command
 * @param {{ stateRoot: string, command: string, attributes: Record<string, unknown>, nowMs?: number }} opts
 */
export function logHookUnavailable({ stateRoot, command, attributes, nowMs = Date.now() }) {
  try {
    if (!fs.existsSync(stateRoot)) return
    const marker = path.join(daemonRunDir(stateRoot), `${command}-unavailable-logged`)
    const age = nowMs - (fs.statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity)
    if (age >= 0 && age < HOOK_FAILURE_LOG_INTERVAL_MS) return
    fs.mkdirSync(path.dirname(marker), { recursive: true })
    fs.closeSync(fs.openSync(marker, 'a'))
    fs.utimesSync(marker, new Date(nowMs), new Date(nowMs))
    const file = new CliLogFile({ filePath: cliLogPath(stateRoot), command })
    file.write({
      ts: new Date(nowMs).toISOString(),
      kind: 'log',
      level: 'WARN',
      event: 'dispatch.hook_unavailable',
      attributes: withoutContent(attributes),
    })
    file.close()
  } catch {
    // A diagnostic must not fail the hook it describes.
  }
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
    // argv[0], which may be no command at all but a pasted token: masked and cut, never dropped,
    // since a mistyped or guessed command is worth seeing.
    this.command = redactSecretText(command).slice(0, 64)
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
