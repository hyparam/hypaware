// @ts-check

import http from 'node:http'

import { Attr, withSpan } from '../../../../src/core/observability/index.js'
import { sessionIgnoreLoadError } from '../../../../src/core/control/session_ignore_store.js'
import { SESSION_IGNORE_ROUTE, createControlHandler, isControlPath } from '../../../../src/core/control/session_ignore.js'
import { isMisdirectedHost, listenAndResolve, requestUrlOf } from '../../../../src/core/otlp/server.js'
import { createUsagePolicyResolver } from '../../../../src/core/usage-policy/index.js'
import { RECORDING_NOTICE_PATH, answerRecordingNotice } from '../../../../src/core/usage-policy/recording_notice.js'
import { declaresBodyOverDrainCap, drainRequestBody } from '../../../../src/core/util/reject_body.js'
import { createProjectedExchangeWriter } from '../../ai-gateway/src/exchange_writer.js'
import { createOpenCodeCommandRunner, exportOpenCodeSession, isMissingBinary } from './backfill.js'
import { opencodeListenPort } from './config.js'
import { openCodeSessionCwd, projectOpenCodeSnapshot } from './projector.js'

/**
 * @import { PluginActivationContext, SourceStatus, StartedSource } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { UsagePolicyResolver } from '../../../../src/core/usage-policy/types.js'
 */

const PLUGIN_NAME = '@hypaware/opencode'
const HOST = '127.0.0.1'
const MAX_BODY_BYTES = 16 * 1024 * 1024
// A rejected snapshot is always counted, but logged at most this often. The
// route is unauthenticated and reachable by the same browser page the
// content-type gate exists to refuse, so a line per rejection would trade
// blocked row injection in `ai_gateway_messages` for unbounded row growth in
// `logs`. The neighbouring 404 branch logs nothing at all for that reason.
const UNSUPPORTED_CONTENT_TYPE_LOG_INTERVAL_MS = 60 * 1000
// The logged content-type is attacker-chosen and bounded only by Node header
// budget; a real one is short.
const LOGGED_CONTENT_TYPE_MAX_CHARS = 128
// Sessions waiting for a compaction export, and sessions whose newest
// compaction is remembered, are each capped like the managed asset's snapshot
// queue (128 sessions, oldest evicted), so neither grows with uptime.
const MAX_COMPACTION_SESSIONS = 128

/**
 * `runCommand` replaces the `opencode` command runner, for tests.
 *
 * @param {{ localOnlyListPath?: string, ignoredSessions?: Set<string>, runCommand?: (args: string[], timeoutMs: number) => Promise<string>, titleRevisions?: Map<string, { name: string, revision: string }> }} deps
 */
export function createStartOpenCodeSource(deps) {
  /** @param {PluginActivationContext} ctx @returns {Promise<StartedSource>} */
  return async function startOpenCodeSource(ctx) {
    const startedAt = new Date().toISOString()
    const ignoredSessions = deps.ignoredSessions ?? new Set()
    const titleRevisions = deps.titleRevisions ?? new Map()
    const resolver = createUsagePolicyResolver({ localOnlyListPath: deps.localOnlyListPath })
    const writer = createProjectedExchangeWriter({ storage: ctx.storage })
    const state = {
      pluginEvents: 0,
      snapshots: 0,
      rowsWritten: 0,
      rowsSkipped: 0,
      policyDrops: 0,
      sessionDrops: 0,
      missingCwd: 0,
      unknownEntrypoints: 0,
      storeActivityGaps: 0,
      unsupportedContentTypes: 0,
      unsupportedContentTypeLoggedAt: 0,
      lastEventAt: undefined,
      reconciliationCursor: undefined,
      lastError: undefined,
    }

    const reconciler = createCompactionReconciler({
      ctx,
      state,
      ignoredSessions,
      resolver,
      writer,
      runCommand: deps.runCommand,
      titleRevisions,
    })

    const control = createControlHandler({
      ignoredSessions,
      log: ctx.log,
      logEvent: 'opencode.control.ignore_session',
      logFields: { [Attr.PLUGIN]: PLUGIN_NAME, [Attr.COMPONENT]: 'sources' },
    })

    const server = http.createServer((req, res) => {
      if (isMisdirectedHost(req, { name: PLUGIN_NAME, log: ctx.log })) {
        rejectJson(req, res, 421, { error: 'misdirected request' })
        return
      }
      // Shared with the OTLP listener: a constant base keeps `Host` out of the
      // parser, and a request target `new URL` rejects is answered rather than
      // thrown out of this handler, where nothing would catch it.
      const url = requestUrlOf(req)
      if (!url) {
        rejectJson(req, res, 400, { error: 'invalid request target' })
        return
      }
      if (isControlPath(url.pathname)) {
        control(req, res, url)
        return
      }
      if (req.method === 'GET' && url.pathname === '/') {
        // Readiness reads no body. Left untouched, Node's `_dump()` fallback
        // still reads whatever the sender attaches to EOF, so a body the drain
        // cap would cut is refused outright and any other is discarded under it.
        if (declaresBodyOverDrainCap(req)) {
          rejectJson(req, res, 413, { error: 'request body too large' })
          return
        }
        drainRequestBody(req, res)
        sendJson(res, 200, { name: 'hypaware/opencode', status: 'ready' })
        return
      }
      // @ref LLP 0648#verdict: the plugin's start-of-chat recording notice, answered from
      // the same ignore set and policy list the snapshot path decides with.
      if (req.method === 'POST' && url.pathname === RECORDING_NOTICE_PATH) {
        void answerRecordingNotice(req, res, { plugin: PLUGIN_NAME, ignoredSessions, localOnlyListPath: deps.localOnlyListPath, env: ctx.env })
        return
      }
      if (req.method !== 'POST' || url.pathname !== '/snapshot') {
        rejectJson(req, res, 404, { error: 'not found' })
        return
      }
      // A page in the user's browser cannot preflight its way in here, but it
      // can send a preflight-free 'simple request' - text/plain,
      // application/x-www-form-urlencoded, multipart/form-data - and without
      // this gate that was enough to inject fabricated rows into
      // ai_gateway_messages. Requiring application/json takes the route out of
      // the simple-request set, so a cross-origin POST needs a preflight this
      // server never answers. Same posture, and the same 415, as the shared
      // OTLP listener (src/core/otlp/server.js). The managed plugin asset
      // already sends this header, so nothing legitimate is turned away.
      const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      if (contentType !== 'application/json') {
        // Count and name the rejection. The managed asset wraps its post in a
        // bare try/catch and never reads the status, so a header regression
        // there would otherwise be indistinguishable from "OpenCode is not
        // running": snapshots_received 0, no error, nothing naming
        // content-type.
        state.unsupportedContentTypes += 1
        const now = Date.now()
        if (now - state.unsupportedContentTypeLoggedAt >= UNSUPPORTED_CONTENT_TYPE_LOG_INTERVAL_MS) {
          state.unsupportedContentTypeLoggedAt = now
          ctx.log.warn('opencode.snapshot.unsupported_content_type', {
            [Attr.PLUGIN]: PLUGIN_NAME,
            [Attr.COMPONENT]: 'sources',
            [Attr.OPERATION]: 'snapshot.receive',
            error_kind: 'unsupported_content_type',
            content_type: contentType ? contentType.slice(0, LOGGED_CONTENT_TYPE_MAX_CHARS) : null,
            // Every rejection since the listener started, so a burst the
            // interval above swallowed is still legible from one line.
            rejected_total: state.unsupportedContentTypes,
            status: 'rejected',
          })
        }
        rejectJson(req, res, 415, {
          error: `unsupported content-type: expected application/json, got '${contentType || 'none'}'`,
        })
        return
      }
      void receiveSnapshot(req, res, { ctx, state, ignoredSessions, resolver, writer, reconciler, titleRevisions })
    })
    const bound = await listenAndResolve(server, HOST, opencodeListenPort(ctx.config), 'hypaware/opencode')

    return {
      async status() {
        /** @type {SourceStatus} */
        const status = {
          state: 'ready',
          rowsWritten: state.rowsWritten,
          details: {
            listen_host: bound.host,
            listen_port: bound.port,
            control_routes: [SESSION_IGNORE_ROUTE],
            plugin_events: state.pluginEvents,
            snapshots_received: state.snapshots,
            reconciliation_cursor: state.reconciliationCursor ?? null,
            rows_skipped: state.rowsSkipped,
            policy_drops: state.policyDrops,
            session_drops: state.sessionDrops,
            missing_cwd: state.missingCwd,
            unknown_entrypoints: state.unknownEntrypoints,
            store_activity_gaps: state.storeActivityGaps,
            unsupported_content_types: state.unsupportedContentTypes,
            ...reconciler.details(),
            ignored_sessions: ignoredSessions.size,
            last_event_at: state.lastEventAt ?? null,
            listener_started_at: startedAt,
          },
        }
        const error = sessionIgnoreLoadError(ignoredSessions) ?? state.lastError
        if (error) status.lastError = error
        return status
      },
      async stop() {
        reconciler.stop()
        await new Promise((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve(undefined)))
          // The OpenCode plugin posts with fetch (undici keep-alive), so a
          // running OpenCode holds an idle socket open and `close()` alone
          // would block `hyp daemon stop` until it exits.
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        })
      },
    }
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {{ ctx: PluginActivationContext, state: Record<string, any>, ignoredSessions: Set<string>, resolver: UsagePolicyResolver, writer: ReturnType<typeof createProjectedExchangeWriter>, reconciler: ReturnType<typeof createCompactionReconciler>, titleRevisions: Map<string, { name: string, revision: string }> }} deps
 */
async function receiveSnapshot(req, res, deps) {
  await withSpan(
    'opencode.snapshot.receive',
    {
      [Attr.PLUGIN]: PLUGIN_NAME,
      [Attr.COMPONENT]: 'sources',
      [Attr.OPERATION]: 'snapshot.receive',
    },
    async (span) => {
      try {
        const raw = await readJson(req)
        deps.state.pluginEvents += 1
        deps.state.snapshots += 1
        deps.state.lastEventAt = new Date().toISOString()
        const session = raw && typeof raw === 'object' ? raw.session : undefined
        const sessionId = session && typeof session === 'object' && typeof session.id === 'string' ? session.id : undefined
        if (sessionIgnoreLoadError(deps.ignoredSessions) || (sessionId && deps.ignoredSessions.has(sessionId))) {
          deps.state.sessionDrops += 1
          span.setAttribute('status', 'skipped')
          span.setAttribute('error_kind', 'session_ignored')
          sendJson(res, 202, { status: 'skipped', reason: 'session_ignored' })
          return
        }
        const cwd = openCodeSessionCwd(session)
        if (!cwd) {
          deps.state.missingCwd += 1
          deps.ctx.log.warn('opencode.snapshot.missing_cwd', {
            [Attr.COMPONENT]: 'sources',
            [Attr.OPERATION]: 'snapshot.receive',
            session_id: sessionId ?? null,
            status: 'skipped',
          })
          sendJson(res, 202, { status: 'skipped', reason: 'missing_cwd' })
          return
        }
        const policy = deps.resolver.resolve(cwd)
        if (policy.class === 'ignore') {
          deps.state.policyDrops += 1
          deps.ctx.log[policy.warn ? 'warn' : 'info']('opencode.snapshot.usage_policy_drop', {
            [Attr.COMPONENT]: 'sources',
            [Attr.OPERATION]: 'usage_policy_drop',
            session_id: sessionId ?? null,
            class: 'ignore',
            governed_by: policy.governedBy,
            status: 'skipped',
          })
          sendJson(res, 202, { status: 'skipped', reason: 'usage_policy' })
          return
        }
        const entrypoint = typeof raw.entrypoint === 'string' ? raw.entrypoint : 'unknown'
        if (entrypoint === 'unknown') deps.state.unknownEntrypoints += 1
        const entrypointSource = typeof raw.entrypoint_source === 'string' ? raw.entrypoint_source : 'plugin-process'
        const projection = projectOpenCodeSnapshot({ session, messages: raw.messages }, { entrypoint, entrypointSource, titleRevisions: deps.titleRevisions })
        if (!projection) {
          deps.state.storeActivityGaps += 1
          sendJson(res, 202, { status: 'skipped', reason: 'snapshot_incomplete' })
          return
        }
        const result = await deps.writer.record(projection, {
          gatewayAttributes: { gateway: { source: 'opencode-plugin' } },
        })
        deps.state.rowsWritten += result.rowsWritten
        deps.state.rowsSkipped += result.rowsSkipped
        deps.state.reconciliationCursor = `${projection.session_id}:${projection.messages.at(-1)?.message_id ?? ''}`
        deps.ctx.log.info('opencode.snapshot.reconciled', {
          [Attr.COMPONENT]: 'sources',
          [Attr.OPERATION]: 'snapshot.reconcile',
          session_id: projection.session_id,
          entrypoint,
          rows_written: result.rowsWritten,
          rows_skipped: result.rowsSkipped,
          status: 'ok',
        })
        span.setAttribute('status', 'ok')
        span.setAttribute('rows_written', result.rowsWritten)
        span.setAttribute('rows_skipped', result.rowsSkipped)
        sendJson(res, 200, { status: 'ok', ...result })
        deps.reconciler.observe(projection.session_id, raw.messages, { entrypoint, entrypointSource })
      } catch (err) {
        deps.state.lastError = err instanceof Error ? err.message : String(err)
        span.setAttribute('status', 'failed')
        span.setAttribute('error_kind', 'snapshot_receive_failed')
        deps.ctx.log.warn('opencode.snapshot.failed', {
          [Attr.COMPONENT]: 'sources',
          [Attr.OPERATION]: 'snapshot.receive',
          error_kind: 'snapshot_receive_failed',
          error: deps.state.lastError,
        })
        sendJson(res, 500, { error: 'snapshot receive failed' })
      }
    },
    { component: 'plugin.opencode' }
  )
}

/**
 * Recover what an OpenCode 2 compaction hid from live capture (#3195).
 *
 * `session.context`, the only history the V2 plugin API offers, starts at the
 * newest completed compaction, and 2.3.1 swaps a background compaction in
 * right after an assistant message settles. A live snapshot can then miss
 * that message for good. When a snapshot shows a completed compaction this
 * listener has not seen for the session, it exports the session once by its
 * exact id and writes the export through the same writer as live capture, so
 * part-id dedupe drops everything already stored and only the missed rows
 * land.
 *
 * Bounded: one export at a time, at most MAX_COMPACTION_SESSIONS sessions
 * waiting and remembered (oldest evicted), the export's own timeout and
 * output ceiling, and no retry. A machine without the `opencode` CLI (a
 * Desktop-only install) is reported once and the recovery stops for the
 * listener's lifetime. The telemetry carries ids, counts and dispositions,
 * never content or paths.
 *
 * @ref LLP 0644#decision [implements]: the listener exports a session once per
 *   new completed compaction, bounded, through the live writer
 * @ref LLP 0306#recovery-lane [constrained-by]: exact-session export behind the
 *   same privacy gates as every other producer
 * @param {{ ctx: PluginActivationContext, state: Record<string, any>, ignoredSessions: Set<string>, resolver: UsagePolicyResolver, writer: ReturnType<typeof createProjectedExchangeWriter>, runCommand?: (args: string[], timeoutMs: number) => Promise<string>, titleRevisions: Map<string, { name: string, revision: string }> }} deps
 */
function createCompactionReconciler(deps) {
  /** @type {Map<string, { compactionId: string, entrypoint: string, entrypointSource: string }>} */
  const pending = new Map()
  /** @type {Map<string, string>} session id to the newest compaction id queued for it */
  const seen = new Map()
  let running = false
  let stopped = false
  let unavailable = false
  let exported = 0
  let failures = 0
  let evicted = 0

  /**
   * @param {string} sessionId
   * @param {{ compactionId: string, entrypoint: string, entrypointSource: string }} job
   */
  async function reconcile(sessionId, job) {
    const fields = {
      [Attr.PLUGIN]: PLUGIN_NAME,
      [Attr.COMPONENT]: 'sources',
      [Attr.OPERATION]: 'compaction.reconcile',
      session_id: sessionId,
      compaction_id: job.compactionId,
    }
    await withSpan('opencode.compaction.reconcile', fields, async (span) => {
      /** @param {'info' | 'warn'} level @param {Record<string, unknown>} outcome */
      const report = (level, outcome) => {
        for (const [key, value] of Object.entries(outcome)) span.setAttribute(key, /** @type {any} */ (value))
        deps.ctx.log[level]('opencode.compaction.reconcile', { ...fields, ...outcome })
      }
      // Read the gates now, not when the job was queued: a session opted
      // out while it waited is not exported at all.
      if (sessionIgnoreLoadError(deps.ignoredSessions) || deps.ignoredSessions.has(sessionId)) {
        report('info', { status: 'skipped', reason: 'session_ignored' })
        return
      }
      try {
        const result = await exportOpenCodeSession(sessionId, {
          resolver: deps.resolver,
          // A fresh runner per export: it reads `opencode --version` once, so
          // an upgrade or a transient failure is never pinned for the
          // listener's lifetime.
          runCommand: deps.runCommand ?? createOpenCodeCommandRunner(),
          ignoredSessions: deps.ignoredSessions,
        }, { entrypoint: job.entrypoint, entrypointSource: job.entrypointSource, titleRevisions: deps.titleRevisions })
        if (stopped) return
        if (result.status === 'failed') {
          if (isMissingBinary(result.error)) {
            unavailable = true
            pending.clear()
            report('warn', { status: 'disabled', error_kind: 'opencode_cli_absent' })
            return
          }
          failures += 1
          report('warn', { status: 'failed', error_kind: 'export_failed' })
          return
        }
        if (result.status === 'skipped') {
          report('info', { status: 'skipped', reason: result.reason })
          return
        }
        // The export can run for its whole timeout, and ignore does not purge,
        // so read the opt-out again with nothing left to wait on before the
        // write. The usage policy needs no second read: the export step read
        // it from the exported directory after the export returned.
        if (sessionIgnoreLoadError(deps.ignoredSessions) || deps.ignoredSessions.has(sessionId)) {
          report('info', { status: 'skipped', reason: 'session_ignored' })
          return
        }
        // Rows land only under the session that was asked for.
        if (result.projection.session_id !== sessionId) {
          failures += 1
          report('warn', { status: 'failed', error_kind: 'export_session_mismatch' })
          return
        }
        const written = await deps.writer.record(result.projection, {
          gatewayAttributes: { gateway: { source: 'opencode-export' } },
        })
        exported += 1
        deps.state.rowsWritten += written.rowsWritten
        deps.state.rowsSkipped += written.rowsSkipped
        report('info', { status: 'ok', rows_written: written.rowsWritten, rows_skipped: written.rowsSkipped })
      } catch {
        failures += 1
        report('warn', { status: 'failed', error_kind: 'reconcile_write_failed' })
      }
    }, { component: 'plugin.opencode' })
  }

  async function drain() {
    running = true
    try {
      while (!stopped && !unavailable && pending.size > 0) {
        const [sessionId, job] = /** @type {[string, { compactionId: string, entrypoint: string, entrypointSource: string }]} */ (pending.entries().next().value)
        pending.delete(sessionId)
        await reconcile(sessionId, job)
      }
    } finally {
      running = false
    }
  }

  return {
    /**
     * @param {string} sessionId
     * @param {unknown} messages
     * @param {{ entrypoint: string, entrypointSource: string }} origin
     */
    observe(sessionId, messages, origin) {
      if (stopped || unavailable) return
      const compactionId = newestCompletedCompaction(messages)
      if (!compactionId || seen.get(sessionId) === compactionId) return
      seen.delete(sessionId)
      seen.set(sessionId, compactionId)
      if (seen.size > MAX_COMPACTION_SESSIONS) seen.delete(/** @type {string} */ (seen.keys().next().value))
      pending.delete(sessionId)
      pending.set(sessionId, { compactionId, ...origin })
      if (pending.size > MAX_COMPACTION_SESSIONS) {
        const oldest = /** @type {string} */ (pending.keys().next().value)
        pending.delete(oldest)
        // Forget it too, so its next snapshot queues it again.
        seen.delete(oldest)
        evicted += 1
      }
      if (!running) void drain()
    },
    details() {
      return {
        compaction_exports: exported,
        compaction_export_failures: failures,
        compaction_export_pending: pending.size,
        compaction_export_evicted: evicted,
        compaction_export_unavailable: unavailable,
      }
    },
    stop() {
      // An export already running is left to finish or time out on its own
      // budget; its result is discarded rather than written after stop.
      stopped = true
      pending.clear()
    },
  }
}

/**
 * The id of the newest completed compaction in an OpenCode 2 context window.
 * Usually the first message, but when the newest window cannot replay
 * OpenCode reads from the compaction before it, so the whole array is
 * searched and the last match wins. OpenCode 1 messages (an `info` wrapper)
 * never match.
 *
 * @param {unknown} messages
 * @returns {string | undefined}
 */
function newestCompletedCompaction(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message && typeof message === 'object' && message.type === 'compaction' && message.status === 'completed' && typeof message.id === 'string') {
      return message.id
    }
  }
  return undefined
}

/** @param {http.IncomingMessage} req */
async function readJson(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw new Error('snapshot body exceeds 16 MiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Answer a request this listener refuses, discarding its body under the
 * shared drain cap.
 *
 * A legitimate rejected body is not small here: the managed asset posts a
 * whole session transcript, which `MAX_BODY_BYTES` sizes at up to 16 MiB.
 * The cap sits well under that on purpose, because the answer is written
 * before a byte is drained, so a caller that reads its socket while it
 * uploads (the asset's `fetch` does) has the 415 in hand long before the
 * cut. A caller that reads nothing until its upload finishes loses the answer
 * to the reset, which is the price of not letting the sender decide how much
 * this listener reads.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function rejectJson(req, res, status, body) {
  drainRequestBody(req, res)
  sendJson(res, status, body)
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} body */
function sendJson(res, status, body) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
