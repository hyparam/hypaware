// @ts-check

import { randomBytes } from 'node:crypto'
import zlib, { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'

// zstd landed in node 22.15 / 23.8; feature-detect so older runtimes
// fall through to decodeBody's unknown-codec path instead of crashing.
const zstdDecompress = /** @type {((buf: Buffer, opts?: { maxOutputLength: number }) => Buffer) | undefined} */ (
  /** @type {Record<string, unknown>} */ (zlib).zstdDecompressSync
)

import { isSseHeaders, SseParser } from './sse.js'

/**
 * The first release on each supported Node line whose bundled Brotli
 * decoder carries the CVE-2026-111497 fix (Node's October 2026 security
 * release). The odd lines (23, 25) are end of life and got no fix.
 */
const BROTLI_PATCHED_FLOORS = Object.freeze({ 22: [22, 23, 4], 24: [24, 22, 1], 26: [26, 12, 1] })

/**
 * Is this Node's bundled Brotli decoder safe to hand untrusted input?
 * Below a patched release a crafted stream can write out of bounds
 * (CVE-2026-111497, actively exploited), and the gateway decodes bodies
 * that come from upstreams and local clients. Lines after 26 shipped
 * after the fix.
 *
 * @param {string} [version] a `process.versions.node` string
 * @returns {boolean}
 */
export function brotliDecodeIsPatched(version = process.versions.node) {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10))
  const major = parts[0]
  if (major > 26) return true
  const floor = /** @type {Record<number, number[]>} */ (BROTLI_PATCHED_FLOORS)[major]
  if (!floor) return false
  for (let i = 1; i < 3; i++) {
    const have = parts[i] || 0
    if (have !== floor[i]) return have > floor[i]
  }
  return true
}

const BROTLI_DECODE_PATCHED = brotliDecodeIsPatched()

/**
 * Headers always redacted in stored rows. Operators can extend the set
 * per-config (see `compileConfig.redactHeaders`) but cannot shrink it
 * because every name below carries a credential or session token that
 * must never appear verbatim in the cache.
 */
const DEFAULT_REDACT_HEADERS = Object.freeze([
  'authorization',
  'x-api-key',
  'anthropic-api-key',
  'cookie',
  'set-cookie',
  'chatgpt-account-id',
])

/**
 * @import { ExchangeInit, FinishedRow, RecorderOptions, ResponseStart } from './types.js'
 */

/**
 * Build a Recorder. The recorder owns the redact set so per-exchange
 * code doesn't have to recompute it; it does not own a sink: the
 * source layer hands each finished row to `appendRows` directly so it
 * can compose a span around the write.
 *
 * @param {RecorderOptions} [options]
 */
export function createRecorder(options = {}) {
  const redactSet = buildRedactSet(options.redactHeaders)
  /** @type {Set<Exchange>} */
  const active = new Set()

  return {
    redactSet,
    active,
    /**
     * @param {ExchangeInit} init
     */
    startExchange(init) {
      const exchange = new Exchange({ redactSet, init })
      active.add(exchange)
      // Membership in `active` means "row not yet finalized". Without this
      // removal every finished exchange (with its buffered bodies and
      // stream events) is retained for the life of the listener, which on
      // a busy daemon grows without bound (gigabytes per day).
      // @ref LLP 0204#fix [implements]: finished exchanges leave the set
      exchange.finishedSignal.then(() => active.delete(exchange))
      return exchange
    },
    /** @returns {number} */
    inflightCount() {
      return active.size
    },
    /**
     * Best-effort drain. The source's stop() awaits this so exchanges
     * still in flight when the gateway is stopped get a chance to
     * write their final row before the listener closes. Any exchange
     * that hasn't finalized within `timeoutMs` is force-finished so
     * its row is not lost.
     *
     * @param {number} [timeoutMs]
     */
    async drain(timeoutMs = 5000) {
      if (active.size === 0) return
      const settled = Promise.all(
        Array.from(active).map((e) => e.finishedSignal.catch(() => undefined))
      )
      /** @type {NodeJS.Timeout | undefined} */
      let handle = undefined
      /** @type {Promise<'timeout'>} */
      const timeout = new Promise((resolve) => {
        handle = setTimeout(() => resolve('timeout'), timeoutMs)
      })
      // An unref'd timer can be dropped by the event loop before it fires
      // whenever nothing else is keeping the process alive, leaving this
      // await pending forever instead of racing to the timeout. drain()
      // runs while the listener socket is still open in production, but
      // that's incidental, not a guarantee; ref the timer so the race
      // always settles, and clear it once it does so drain() doesn't hold
      // the process open past its own return.
      // @ref LLP 0204#fix [implements]: drain always settles within timeoutMs
      try {
        const outcome = await Promise.race([settled.then(() => 'done'), timeout])
        if (outcome === 'timeout') {
          for (const exchange of Array.from(active)) {
            try { exchange.finalize() } catch { /* swallow */ }
          }
        }
      } finally {
        clearTimeout(handle)
      }
    },
  }
}

/**
 * Per-exchange state. The caller (proxy listener) feeds in request and
 * response chunks and calls `finalize()` exactly once. The exchange
 * yields a `FinishedRow` ready to be handed to a registered exchange
 * projector.
 */
export class Exchange {
  /**
   * @param {{ redactSet: Set<string>, init: ExchangeInit }} args
   */
  constructor({ redactSet, init }) {
    this.redactSet = redactSet
    /** @type {string} */
    this.id = randomBytes(16).toString('hex')
    /** @type {number} */
    this.tsStartMs = Date.now()
    /** @type {string} */
    this.tsStart = new Date(this.tsStartMs).toISOString()
    /** @type {string | undefined} */
    this.recordingGeneration = init.recordingGeneration
    this.captureLimit = init.captureLimit
    this.recording = true
    this.captureChunks = 0
    /** @type {string} */
    this.upstream = init.upstream
    /** @type {string | undefined} */
    this.provider = init.provider
    /** @type {string | undefined} */
    this.method = init.method
    /** @type {string | undefined} */
    this.path = init.path
    /**
     * The path the gateway forwarded on, set only when a routing rewrite
     * moved it off `path`. Two genuinely different facts share this row:
     * what shape the message was (the door it arrived at) and where the
     * bytes went. @ref LLP 0313#the-row-records-where-the-request-was-sent
     * @type {string | undefined}
     */
    this.upstreamPath = init.upstreamPath
    /** @type {Record<string, string | string[] | undefined>} */
    this.requestHeaders = redactHeaders(init.requestHeaders, redactSet)
    /** @type {Record<string, string | string[] | undefined>} */
    this._rawRequestHeaders = init.requestHeaders
    /** @type {Buffer[]} */
    this.requestChunks = []
    /** @type {number} */
    this.requestBytes = 0
    /** @type {ResponseStart | undefined} */
    this.response = undefined
    /**
     * Raw upstream `content-encoding`, captured before header redaction so
     * body decoding still works when an operator redacts that header.
     * @type {string | string[] | undefined}
     */
    this.responseContentEncoding = undefined
    /** @type {Buffer[]} */
    this.responseChunks = []
    /** @type {number} */
    this.responseBytes = 0
    /** @type {boolean} */
    this.isSse = false
    /** @type {number} */
    this.streamEventCount = 0
    /** @type {Array<{ kind: 'stream_event', exchange_id: string, t_ms: number, event: string, data: string, id?: string }>} */
    this.streamEvents = []
    /** @type {string | undefined} */
    this.error = undefined
    /** @type {boolean} */
    this.finished = false
    /** @type {FinishedRow | undefined} */
    this._cachedRow = undefined
    /** @type {SseParser} */
    this.sseParser = new SseParser()
    /** @type {() => void} */
    this._resolveFinished = () => {}
    /** @type {Promise<void>} */
    this.finishedSignal = new Promise((resolve) => {
      this._resolveFinished = resolve
    })
  }

  /**
   * Record dev_run_id (and any future request-scoped metadata that the
   * row will carry). Stored as a flat record because the schema's
   * `metadata` column is a JSON variant: we stringify at finalize.
   *
   * @returns {string | undefined}
   */
  devRunIdFromHeaders() {
    return headerValue(this._rawRequestHeaders, 'x-hyp-dev-run-id')
  }

  /**
   * Feed one chunk of the inbound request body. Bytes are stored both
   * to count `request_bytes` and to serialize as `request_body` on the
   * finalized row.
   *
   * @param {Buffer | Uint8Array} chunk
   */
  appendRequestChunk(chunk) {
    if (!this.admitChunk(chunk)) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.requestChunks.push(buf)
    this.requestBytes += buf.byteLength
  }

  /**
   * Record the response head. For SSE responses the proxy follows up
   * with `consumeStreamChunk`; for non-SSE responses it calls
   * `appendResponseChunk`.
   *
   * @param {ResponseStart} init
   */
  setResponseStart(init) {
    this.response = {
      status: init.status,
      headers: redactHeaders(init.headers, this.redactSet),
    }
    this.responseContentEncoding = headerValue(init.headers, 'content-encoding')
    this.isSse = isSseHeaders(init.headers)
  }

  /**
   * Append a chunk of a non-streaming response body.
   *
   * @param {Buffer | Uint8Array} chunk
   */
  appendResponseChunk(chunk) {
    if (this.isSse || !this.admitChunk(chunk)) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.responseChunks.push(buf)
    this.responseBytes += buf.byteLength
  }

  /**
   * Feed an SSE chunk through the parser. Each completed `event:` /
   * `data:` block bumps `stream_event_count`. The bytes are also
   * counted toward `response_bytes` so the size metric on the
   * finalized row matches what flowed over the wire.
   *
   * The proxy is a pass-through, so when the upstream compressed the
   * stream (`content-encoding: gzip` et al.) these chunks are the
   * compressed bytes: feeding them to the text parser yields zero
   * events and the whole response is silently lost. Compressed streams
   * are buffered raw here and decoded + parsed once, at `finalize()`.
   *
   * @param {Buffer | Uint8Array} chunk
   */
  consumeStreamChunk(chunk) {
    if (!this.admitChunk(chunk)) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.responseBytes += buf.byteLength
    // Bounded native captures retain stream bytes for adapter admission,
    // avoiding event-object amplification from a foreign stream dialect.
    if (this.captureLimit || parseEncodings(this.responseContentEncoding).length > 0) {
      this.responseChunks.push(buf)
      return
    }
    const events = this.sseParser.feed(buf)
    this.streamEventCount += events.length
    for (const event of events) {
      this.streamEvents.push({
        kind: 'stream_event',
        exchange_id: this.id,
        t_ms: Date.now() - this.tsStartMs,
        event: event.event,
        data: event.data,
        ...(event.id !== undefined ? { id: event.id } : {}),
      })
    }
  }

  /** @param {Buffer | Uint8Array} chunk */
  admitChunk(chunk) {
    if (!this.recording || this.error === 'capture_limit') return false
    if (this.captureLimit && (++this.captureChunks > 4096 || this.requestBytes + this.responseBytes + chunk.byteLength > this.captureLimit)) {
      this.error = 'capture_limit'
      this.releaseCaptureBodies()
      return false
    }
    return true
  }

  releaseCaptureBodies() {
    this.requestChunks = []
    this.responseChunks = []
    this.streamEvents = []
    this.sseParser = new SseParser()
  }

  cancelCapture() {
    this.recording = false
    this.releaseCaptureBodies()
    this.finished = true
    this._resolveFinished()
  }

  /**
   * Record a final error. Overwriting is allowed: the most recent
   * error usually carries the most useful diagnostic.
   *
   * @param {unknown} err
   */
  setError(err) {
    if (err && typeof err === 'object' && Array.isArray(/** @type {{ errors?: unknown[] }} */ (err).errors)) {
      this.error = /** @type {{ errors: unknown[] }} */ (err).errors
        .map((e) => e instanceof Error ? (e.message || e.name) : String(e))
        .filter((message) => message.length > 0)
        .join('; ') || 'AggregateError'
    } else if (err instanceof Error) {
      this.error = err.message || err.name || 'unknown error'
    } else if (typeof err === 'string') {
      this.error = err
    } else {
      this.error = String(err)
    }
  }

  /**
   * Build the row to be handed to the exchange-projector dispatcher.
   * Idempotent: once `finished` is true subsequent calls return the
   * cached row.
   *
   * The JSON-shaped fields (`request_headers`, `response_headers`,
   * `metadata`) are pre-stringified here so any downstream consumer
   * can drop them into a JSON column unchanged. The dispatcher will
   * parse them back as needed.
   *
   * @returns {FinishedRow}
   */
  finalize() {
    if (this.finished && this._cachedRow) return this._cachedRow
    this.finished = true

    const tsEndMs = Date.now()
    const decode = (buf, encoding) => decodeBody(buf, encoding, this.captureLimit, () => { this.error = 'capture_limit' })
    // The proxy is a pass-through, so a body carries whatever
    // `content-encoding` the upstream applied; decode it before parsing
    // or a gzip/br/deflate body lands as mojibake.
    const decodedResponse = this.responseChunks.length > 0
      ? decode(Buffer.concat(this.responseChunks), this.responseContentEncoding)
      : ''

    // Header-blind SSE detection. Some upstreams stream Server-Sent
    // Events WITHOUT a `content-type: text/event-stream` header (e.g.
    // ChatGPT's `/backend-api/codex/responses` sends no content-type at
    // all), so `setResponseStart` couldn't flag it and the body was
    // buffered like a normal response. Sniff the decoded body: if it
    // opens like an event stream, treat it as SSE so the response is
    // parsed into events instead of stored as an opaque, unprojectable
    // blob (which is how Codex agent responses were being lost).
    if (!this.isSse && looksLikeSse(decodedResponse)) {
      this.isSse = true
    }

    // SSE whose bytes were buffered rather than parsed live: a
    // compressed stream (see consumeStreamChunk) or a header-blind one
    // just detected above. Decode-and-parse the whole stream in one
    // pass. Event `t_ms` is stamped at finalize; per-chunk arrival times
    // aren't recoverable after deferred decoding and nothing depends on
    // them being exact.
    if (this.isSse && !this.captureLimit && decodedResponse.length > 0 && this.streamEvents.length === 0) {
      const events = new SseParser().feed(decodedResponse)
      this.streamEventCount = events.length
      for (const event of events) {
        this.streamEvents.push({
          kind: 'stream_event',
          exchange_id: this.id,
          t_ms: tsEndMs - this.tsStartMs,
          event: event.event,
          data: event.data,
          ...(event.id !== undefined ? { id: event.id } : {}),
        })
      }
    }
    const requestBody = decode(
      Buffer.concat(this.requestChunks),
      headerValue(this._rawRequestHeaders, 'content-encoding')
    )
    // The decoded strings on the row are the durable copies; drop the raw
    // chunk buffers so a finalized exchange does not hold every body twice
    // for as long as anything still references it. @ref LLP 0204#fix
    this.requestChunks = []
    this.responseChunks = []
    const responseBody = this.isSse
      ? null
      : (decodedResponse.length > 0 ? decodedResponse : null)
    const devRunId = this.devRunIdFromHeaders()
    /** @type {Record<string, unknown>} */
    const metadata = {}
    if (devRunId) metadata.dev_run_id = devRunId
    // Present iff the gateway rerouted this request, so "how many requests
    // did the gateway reroute" is a query rather than an inference from a
    // path/provider mismatch. @ref LLP 0313#the-row-records-where-the-request-was-sent
    if (this.upstreamPath) metadata.upstream_path = this.upstreamPath

    /** @type {FinishedRow} */
    const row = {
      exchange_id: this.id,
      ts_start: this.tsStart,
      ts_end: new Date(tsEndMs).toISOString(),
      duration_ms: tsEndMs - this.tsStartMs,
      upstream: this.upstream,
      provider: this.provider ?? null,
      method: this.method ?? null,
      path: this.path ?? null,
      status_code: this.response?.status ?? null,
      request_bytes: this.requestBytes,
      response_bytes: this.responseBytes,
      is_sse: this.isSse,
      stream_event_count: this.isSse ? this.streamEventCount : null,
      request_headers: JSON.stringify(this.requestHeaders),
      request_body: requestBody.length > 0 ? requestBody : null,
      response_headers: this.response ? JSON.stringify(this.response.headers) : null,
      response_body: responseBody && responseBody.length > 0 ? responseBody : null,
      error: this.error ?? null,
      metadata: JSON.stringify(metadata),
      stream_events: this.streamEvents,
    }
    this._cachedRow = row
    this._resolveFinished()
    return row
  }
}

/**
 * Heuristic: does this body look like a Server-Sent Events stream?
 * Catches SSE responses that arrive without a
 * `content-type: text/event-stream` header (e.g. ChatGPT's codex
 * endpoint sends no content-type), so the recorder can still parse them
 * into events. The first non-blank content of an SSE stream opens with
 * an event field (`event:`/`data:`/`id:`/`retry:`) or a comment (`:`);
 * JSON and plain-text bodies never do.
 *
 * @param {string} body
 */
function looksLikeSse(body) {
  if (typeof body !== 'string' || body.length === 0) return false
  const head = body.slice(0, 256).replace(/^\uFEFF/, '').trimStart()
  return /^(?:event|data|id|retry):/.test(head) || head.startsWith(':')
}

/**
 * Reverse the `content-encoding` applied to a captured body and decode
 * it as UTF-8. Best-effort: an empty buffer yields `''`, an unknown or
 * undecodable encoding falls back to the raw bytes so a (possibly
 * garbled) row is still written rather than the exchange being dropped.
 *
 * @param {Buffer} buf
 * @param {string | string[] | undefined} encodingHeader
 * @param {number} [limit]
 * @param {() => void} [onLimit]
 * @param {boolean} [brotliPatched] false on a Node whose Brotli decoder is
 *   unpatched: a `br` body is then kept raw, like an unknown codec
 * @returns {string}
 */
export function decodeBody(buf, encodingHeader, limit, onLimit, brotliPatched = BROTLI_DECODE_PATCHED) {
  if (buf.byteLength === 0) return ''
  const encodings = parseEncodings(encodingHeader)
  if (encodings.length === 0) return buf.toString('utf8')
  let current = buf
  const opts = limit ? { maxOutputLength: limit } : undefined
  // `content-encoding` lists transforms in the order they were applied;
  // decode in reverse to undo them.
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i]
    try {
      if (enc === 'gzip' || enc === 'x-gzip') current = gunzipSync(current, opts)
      else if (enc === 'br' && brotliPatched) current = brotliDecompressSync(current, opts)
      else if (enc === 'deflate') current = inflateOrRaw(current, opts)
      else if (enc === 'zstd' && zstdDecompress) current = zstdDecompress(current, opts)
      else return current.toString('utf8') // unknown codec: stop, keep what we have
    } catch (err) {
      if (limit && /** @type {NodeJS.ErrnoException} */ (err).code === 'ERR_BUFFER_TOO_LARGE') { onLimit?.(); return '' }
      return buf.toString('utf8') // undecodable: fall back to the raw bytes
    }
  }
  return current.toString('utf8')
}

/**
 * Some servers emit raw DEFLATE without the zlib header. Try the
 * conformant decoder first, then the headerless variant.
 *
 * @param {Buffer} buf
 * @param {{ maxOutputLength: number }} [opts]
 * @returns {Buffer}
 */
function inflateOrRaw(buf, opts) {
  try {
    return inflateSync(buf, opts)
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ERR_BUFFER_TOO_LARGE') throw err
    return inflateRawSync(buf, opts)
  }
}

/**
 * Normalize a `content-encoding` header into an ordered list of lowercase
 * codec tokens, dropping `identity` and empties.
 *
 * @param {string | string[] | undefined} header
 * @returns {string[]}
 */
function parseEncodings(header) {
  if (header === undefined) return []
  const raw = Array.isArray(header) ? header.join(',') : header
  return raw
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0 && token !== 'identity')
}

/**
 * @param {readonly string[] | undefined} extra
 */
function buildRedactSet(extra) {
  const out = new Set(DEFAULT_REDACT_HEADERS)
  if (extra) {
    for (const name of extra) {
      if (typeof name === 'string' && name.length > 0) out.add(name.toLowerCase())
    }
  }
  return out
}

/**
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {Set<string>} redactSet
 * @returns {Record<string, string | string[] | undefined>}
 */
function redactHeaders(headers, redactSet) {
  /** @type {Record<string, string | string[] | undefined>} */
  const out = {}
  for (const key of Object.keys(headers)) {
    const value = headers[key]
    if (value === undefined) continue
    if (redactSet.has(key.toLowerCase())) {
      out[key] = redactValue(value)
    } else {
      out[key] = value
    }
  }
  return out
}

/**
 * @param {string | string[]} value
 */
function redactValue(value) {
  if (Array.isArray(value)) return value.map(redactString)
  return redactString(value)
}

/**
 * @param {string} value
 */
function redactString(value) {
  if (typeof value !== 'string') return 'REDACTED:'
  const tail = value.length >= 4 ? value.slice(-4) : value
  return `REDACTED:${tail}`
}

/**
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {string} name
 */
function headerValue(headers, name) {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue
    if (typeof value === 'string' && value.length > 0) return value
    if (Array.isArray(value)) {
      const found = value.find((v) => typeof v === 'string' && v.length > 0)
      if (typeof found === 'string') return found
    }
  }
  return undefined
}

/**
 * An exchange that records nothing.
 *
 * In reverse-proxy mode every request that reaches the listener was routed
 * there by a client we attached, so recording all of it is the same aperture
 * the user opted into. Proxy mode breaks that equivalence: a `HTTPS_PROXY`
 * client sends its whole conversation with the host through us, including
 * update checks, MCP registry fetches and other side channels that have
 * nothing to do with model traffic. Those requests still have to be proxied
 * faithfully, but buffering their bodies would be both a privacy widening the
 * user never asked for and, for a multi-hundred-kilobyte registry response, a
 * pointless allocation.
 *
 * This stands in for a real {@link Exchange} on that path so the request
 * handler stays one code path. Nothing accumulates and no row is ever
 * produced; callers must skip `onExchangeFinished` for it.
 *
 * @ref LLP 0234#recording-is-opt-in-per-path [implements]: unmatched proxy-mode paths pass through unrecorded
 * @returns {{ isSse: boolean, response: undefined, appendRequestChunk(): void, setResponseStart(): void, appendResponseChunk(): void, consumeStreamChunk(): void, setError(): void, recording: false }}
 */
export function createNullExchange() {
  return {
    // `false` keeps the handler on the buffered branch, which for this object
    // is a no-op either way.
    isSse: false,
    response: undefined,
    recording: false,
    appendRequestChunk() {},
    setResponseStart() {},
    appendResponseChunk() {},
    consumeStreamChunk() {},
    setError() {},
  }
}
