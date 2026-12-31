// @ts-check

import http from 'node:http'
import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { Attr, withSpan } from '../../../../src/core/observability/index.js'
import { SESSION_IGNORE_ROUTE, createControlHandler, isControlPath } from '../../../../src/core/control/session_ignore.js'
import { sessionIgnoreLoadError } from '../../../../src/core/control/session_ignore_store.js'
import { isMisdirectedHost, listenAndResolve, requestUrlOf } from '../../../../src/core/otlp/server.js'
import { CLASS_RANK, createUsagePolicyResolver, isEqualOrDescendant } from '../../../../src/core/usage-policy/index.js'
import { drainRequestBody } from '../../../../src/core/util/reject_body.js'
import { isPlainObject } from '../../../../src/core/util/json_util.js'
import { createProjectedExchangeWriter } from '../../ai-gateway/src/exchange_writer.js'
import { CURSOR_EVENTS } from './attach.js'
import { cursorListenPort } from './config.js'
import { cursorCwd, projectCursorHook } from './projector.js'
import { findCursorSession, safeError, CursorReadError } from './native.js'
import { createCursorDecoder } from './native_decoder.js'
import { cursorAdmission } from './recovery.js'
import { unreadStatus } from './unread.js'
import { CURSOR_CLOUD_EVENTS, projectCursorCloudHook, redactCursorCloud, startCursorCloudRecovery } from './cloud.js'
import { cursorCloudConnectionCurrent } from './cloud-state.js'

/** @import { CursorReadOptions } from '../../../../hypaware-core/plugins-workspace/cursor/src/types.js' */
/** @import { CursorCloudSource, CursorUnread } from '../../../../hypaware-core/plugins-workspace/cursor/src/types.js' */

/** @import { PluginActivationContext, StartedSource, AiGatewayProjectedExchange } from '../../../../hypaware-plugin-kernel-types.js' */

const MAX_BYTES = 1024 * 1024
const MAX_REQUESTS = 4

/** @param {{ localOnlyListPath?: string, ignoredSessions?: Set<string>, readOptions?: CursorReadOptions, recoveryDelayMs?: number, decoderIdleMs?: number, activeRecoveries?: Set<string>, unread?: CursorUnread, cloud?: CursorCloudSource }} deps */
export function createStartCursorSource(deps = {}) {
  /** @param {PluginActivationContext} ctx @returns {Promise<StartedSource>} */
  return async (ctx) => {
    const cloud = deps.cloud
    let cloudReady = !cloud
    const ignoredSessions = deps.ignoredSessions ?? new Set()
    let policy = createUsagePolicyResolver({ localOnlyListPath: deps.localOnlyListPath })
    const counts = { callbacks: 0, rows_written: 0, rows_skipped: 0, policy_drops: 0, session_drops: 0, missing_cwd: 0, incomplete: 0, lifecycle_events: 0, unknown_entrypoints: 0, missing_transcripts: 0, rejected: 0, failures: 0, subagent_events: 0 }
    let active = 0
    let lastEventAt
    let lastError
    let serial = Promise.resolve()
    // A recovery pass keeps its own chain. Sharing the receiver's queued one
    // put every hook response behind the whole pass, so a callback the hook
    // process had already abandoned at 800 ms was answered seconds later.
    // The two lanes write disjoint identities through separate writers, and
    // the scheduled sweep already appends beside this listener, so storage
    // dedupe is what orders them, not this chain.
    let recoverySerial = Promise.resolve()
    let writer = createProjectedExchangeWriter({ storage: ctx.storage })
    let writtenCallbacks = 0
    const pending = new Map()
    const completedRoots = new Map()
    const activeRecoveries = deps.activeRecoveries ?? new Set()
    let stopped = false
    let recovering = false
    let recoveryTimer
    /** @type {ReturnType<typeof createCursorDecoder> | undefined} */
    let decoder
    let decoderIdleTimer
    // Release the decode thread after a quiet spell rather than at the end of
    // every pass. Hooks arrive throughout an agent run, so passes are back to
    // back over a graph the fingerprint usually answers `unchanged`, and an
    // isolate per pass measured 29.8 ms of CPU against the 0.20 ms that answer
    // costs. Held across a run it is one thread and a fixed heap; released on
    // idle, a daemon between runs still holds neither.
    const releaseDecoderWhenIdle = () => {
      clearTimeout(decoderIdleTimer)
      decoderIdleTimer = setTimeout(() => {
        decoderIdleTimer = undefined
        const idle = decoder
        decoder = undefined
        // Only a pass reads `decoder`, and a pass clears this timer before it
        // does, so nothing is in flight here. Closing on the recovery chain
        // keeps the teardown inside what `stop()` already awaits.
        if (idle) {
          // The signal a test (or an operator reading the daemon's own log)
          // has for "the next pass spawns a fresh thread rather than reusing
          // this one" - the state flip that matters is this synchronous
          // clear, not `idle.close()` settling.
          ctx.log.info('cursor.decoder.released', { [Attr.OPERATION]: 'recovery.read' })
          recoverySerial = recoverySerial.then(() => idle.close()).catch(() => {})
        }
      }, deps.decoderIdleMs ?? 15000)
      decoderIdleTimer.unref()
    }
    const recoveryCounts = { native_reads: 0, native_failures: 0, recovery_queue_drops: 0 }
    const readOptions = { env: ctx.env, ...deps.readOptions }
    const armRecovery = () => {
      if (stopped || recovering || recoveryTimer || !pending.size) return
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined
        recovering = true
        // Take the idle decoder before its release can fire: from here until
        // this pass ends, `decoder` is live and must not be closed under it.
        clearTimeout(decoderIdleTimer)
        decoderIdleTimer = undefined
        const pass = decoder ?? createCursorDecoder({ log: ctx.log })
        decoder = pass
        const work = recoverySerial.then(async () => {
          const batch = [...pending.entries()].slice(0, 16)
          for (const [key, item] of batch) {
            if (stopped) break
            // Delete before await so a new callback can request a later pass.
            pending.delete(key)
            let claimed = false
            try {
              if (activeRecoveries.has(item.id)) throw new CursorReadError('native_recovery_busy')
              activeRecoveries.add(item.id)
              claimed = true
              const admission = cursorAdmission({ localOnlyListPath: deps.localOnlyListPath, ignoredSessions })
              if (sessionIgnoreLoadError(ignoredSessions) || ignoredSessions.has(item.id) || policy.resolve(item.cwd).class === 'ignore') { completedRoots.delete(key); continue }
              const session = await findCursorSession(item.id, item.cwd, readOptions)
              if (!session) throw new CursorReadError('native_session_unavailable')
              const [nativeCwd, hookCwd] = await Promise.all([realpath(session.cwd), realpath(item.cwd)])
              if (nativeCwd !== hookCwd || !admission.session(session)) continue
              const snapshot = await pass.read(session, completedRoots.get(key))
              if (snapshot.unchanged) continue
              let complete = true
              // Bound the shared writer's identity state per recovery pass.
              const nativeWriter = createProjectedExchangeWriter({ storage: ctx.storage })
              let rowsWritten = 0
              for (const exchange of snapshot.exchanges) {
                if (stopped) { complete = false; break }
                // A hook reports the running client's version, not the version
                // that produced older turns recovered alongside this one.
                const attributed = item.clientVersion && item.generation && exchange.messages.every((message) => message.request_id === item.generation)
                  ? { ...exchange, client_version: item.clientVersion } : exchange
                const permitted = await admission.filter(attributed)
                if (!permitted || permitted.messages.length !== exchange.messages.length) complete = false
                if (!permitted?.messages.length) continue
                const result = await nativeWriter.record(permitted)
                rowsWritten += result.rowsWritten
                counts.rows_written += result.rowsWritten
                counts.rows_skipped += result.rowsSkipped
              }
              if (complete && !stopped && admission.session(session)) {
                if (completedRoots.size >= 64) completedRoots.delete(completedRoots.keys().next().value)
                completedRoots.set(key, snapshot.root)
              }
              recoveryCounts.native_reads++
              lastError = undefined
              ctx.log.info('cursor.recovery.recorded', { [Attr.OPERATION]: 'recovery.record', frontend: session.frontend, rows_written: rowsWritten, status: 'ok' })
            } catch (err) {
              // A stop terminates the decoder mid-graph. That rejection is the
              // shutdown, not a capture failure: counting it would leave the
              // final status line reporting the same `error_kind` a corrupt
              // graph produces, and it must not re-arm the cleared queue.
              if (stopped) continue
              const code = safeError(err).message
              // Left out by design: another try cannot change it, and it is no trouble.
              if (code === 'native_no_folder_open') {
                ctx.log.info('cursor.recovery.left_out', { [Attr.OPERATION]: 'recovery.read', reason: code, status: 'skipped' })
                continue
              }
              recoveryCounts.native_failures++
              lastError = code
              ctx.log.warn('cursor.recovery.incomplete', { [Attr.OPERATION]: 'recovery.read', error_kind: lastError, status: 'incomplete' })
              if (item.attempt < 2 && !pending.has(key) && pending.size < 64) pending.set(key, { ...item, attempt: item.attempt + 1 })
            } finally { if (claimed) activeRecoveries.delete(item.id) }
          }
        }).finally(async () => {
          if (!stopped) return releaseDecoderWhenIdle()
          if (decoder === pass) decoder = undefined
          await pass.close()
        })
        recoverySerial = work.catch(() => {})
        void work.finally(() => { recovering = false; armRecovery() }).catch(() => {})
      }, deps.recoveryDelayMs ?? 1000)
      recoveryTimer.unref()
    }
    const scheduleRecovery = (id, cwd, event) => {
      if (stopped) return
      const key = JSON.stringify([id, cwd])
      if (!pending.has(key) && pending.size >= 64) { recoveryCounts.recovery_queue_drops++; return }
      const generation = typeof event.generation_id === 'string' && event.generation_id.length <= 256 ? event.generation_id : undefined
      const previous = pending.get(key)
      const clientVersion = typeof event.cursor_version === 'string' && /^[\w.+-]{1,128}$/.test(event.cursor_version)
        ? event.cursor_version : generation && generation === previous?.generation ? previous.clientVersion : undefined
      pending.set(key, { id, cwd, generation, clientVersion, attempt: 0 })
      armRecovery()
    }
    const control = createControlHandler({ ignoredSessions, log: ctx.log, logEvent: 'cursor.control.ignore_session', logFields: { [Attr.PLUGIN]: '@hypaware/cursor' } })

    const server = http.createServer((req, res) => {
      const url = requestUrlOf(req)
      if (isMisdirectedHost(req, { name: '@hypaware/cursor', log: ctx.log })) return reject(req, res, 421)
      if (!url) return reject(req, res, 400)
      if (isControlPath(url.pathname)) return control(req, res, url)
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { name: 'hypaware/cursor', status: cloudReady ? 'ready' : 'starting', mode: cloud ? 'cloud' : 'native', ...(cloud ? { agent_id: cloud.connection.agentId, cwd: cloud.connection.cwd } : {}) })
      if (req.method !== 'POST' || url.pathname !== '/hook') return reject(req, res, 404)
      if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        counts.rejected++
        return reject(req, res, 415)
      }
      // @ref LLP 0399#resources: bound aggregate bodies and queued writes,
      // not merely each request. Reject before reading another body.
      if (active >= MAX_REQUESTS) {
        counts.rejected++
        return reject(req, res, 503)
      }
      active++
      void withSpan('cursor.hook.receive', { [Attr.COMPONENT]: 'sources', [Attr.OPERATION]: 'hook.receive' }, async (span) => {
        const timeout = setTimeout(() => req.destroy(), 2000)
        try {
          const chunks = []
          let bytes = 0
          for await (const chunk of req) {
            bytes += chunk.length
            if (bytes > MAX_BYTES) {
              counts.rejected++
              reject(req, res, 413)
              return
            }
            chunks.push(chunk)
          }
          clearTimeout(timeout)
          const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (!isPlainObject(raw) || !isPlainObject(raw.event) ||
              typeof raw.delivery_id !== 'string' || !/^[0-9a-f-]{36}$/.test(raw.delivery_id) ||
              typeof raw.observed_at !== 'string' || !Number.isFinite(Date.parse(raw.observed_at))) {
            counts.incomplete++
            send(res, 400, { error: 'invalid hook envelope' })
            return
          }
          const event = raw.event
          const hook = event.hook_event_name
          counts.callbacks++
          // The shared resolver also memoizes cwd values. Retire that cache
          // periodically, including during streams of dropped callbacks.
          if (counts.callbacks % 1024 === 0) policy = createUsagePolicyResolver({ localOnlyListPath: deps.localOnlyListPath })
          lastEventAt = new Date().toISOString()
          if (!cloud) {
            counts.unknown_entrypoints++
            if (!event.transcript_path) counts.missing_transcripts++
          }
          if (hook === 'subagentStart' || hook === 'subagentStop') counts.subagent_events++
          let cwd = cursorCwd(event)
          if (cloud && cwd) {
            try {
              if (!Array.isArray(event.workspace_roots) || event.workspace_roots.length !== 1 || typeof event.workspace_roots[0] !== 'string' ||
                  await realpath(event.workspace_roots[0]) !== cloud.connection.cwd) cwd = undefined
              else cwd = await realpath(cwd)
            } catch { cwd = undefined }
          }
          const session = typeof event.conversation_id === 'string' ? event.conversation_id : ''
          const skip = (reason) => {
            span.setAttribute('status', 'skipped')
            span.setAttribute('reason', reason)
            send(res, 202, { status: 'skipped', reason })
          }
          if (!cwd) {
            counts.missing_cwd++
            skip('missing_or_ambiguous_cwd')
            return
          }
          if (!session || session.length > 256 || typeof hook !== 'string' || !(cloud ? CURSOR_CLOUD_EVENTS : CURSOR_EVENTS).includes(hook)) {
            counts.incomplete++
            skip('unsupported_hook')
            return
          }
          // Check once before projection, and again inside the serialized
          // write so a session ignored while queued cannot slip through.
          const admission = async () => {
            if (cloud && !cloudReady) return 'cloud_not_ready'
            if (cloud && (!await cursorCloudConnectionCurrent(cloud.stateDir, cloud.connection) || stopped || cwd !== cloud.connection.cwd)) return 'cloud_scope_or_disconnected'
            if (cloud && ignoredSessions.has(cloud.connection.agentId)) { counts.session_drops++; return 'session_ignored' }
            if (sessionIgnoreLoadError(ignoredSessions) || ignoredSessions.has(session)) {
              counts.session_drops++
              return 'session_ignored'
            }
            const workspacePolicy = policy.resolve(cwd).class
            if (workspacePolicy === 'ignore') {
              counts.policy_drops++
              return 'usage_policy'
            }
            // @ref LLP 0399#file-content: one cwd governs export, so drop
            // file observations outside it or under a stricter file policy.
            const cloudRead = cloud && (hook === 'postToolUse' || hook === 'postToolUseFailure') && event.tool_name === 'Read'
            if (hook === 'beforeReadFile' || hook === 'afterFileEdit' || cloudRead) {
              const input = isPlainObject(event.tool_input) ? event.tool_input : undefined
              const supplied = cloudRead ? input?.path ?? input?.file_path : event.file_path
              const file = cloudRead && typeof supplied === 'string' && cwd ? path.resolve(cwd, supplied) : supplied
              if (typeof file !== 'string' || file.length > 4096 || !path.isAbsolute(file)) {
                counts.incomplete++
                return 'invalid_file_path'
              }
              try {
                const [root, target] = await Promise.all([realpath(cwd), realpath(file)])
                if (!isEqualOrDescendant(target, root) ||
                    [path.dirname(file), path.dirname(target)].some((dir) =>
                      CLASS_RANK[policy.resolve(dir).class] > CLASS_RANK[workspacePolicy])) {
                  counts.policy_drops++
                  return 'file_scope_or_policy'
                }
              } catch {
                counts.policy_drops++
                return 'file_path_unresolved'
              }
              if (sessionIgnoreLoadError(ignoredSessions) || ignoredSessions.has(session)) {
                counts.session_drops++
                return 'session_ignored'
              }
            }
          }
          const denied = await admission()
          if (denied) {
            skip(denied)
            return
          }
          // @ref LLP 0399#identity: the native store owns conversation rows.
          // Hook-only response/tool IDs cannot safely join native Shell IDs.
          if (!cloud) scheduleRecovery(session, cwd, event)
          const projected = cloud ? projectCursorCloudHook(raw, cloud.connection, ctx.env) : projectCursorHook(raw)
          const projection = projected && cloud ? redactCursorCloud(projected, ctx.env) : projected
          if (hook !== 'beforeReadFile' && !projection) {
            counts.lifecycle_events++
            skip(cloud ? 'cloud_api_owns_main_text_or_unsupported' : 'native_recovery_scheduled')
            return
          }
          // Only admitted file observations and complete terminal usage write
          // hook rows. They retain identities independent of native messages.
          if (!projection) {
            counts.incomplete++
            skip('incomplete_hook')
            return
          }
          const write = serial.then(async () => {
            const denied = await admission()
            if (denied) {
              skip(denied)
              return
            }
            // No conversation chains depend on writer state: every message
            // has explicit identity and parents. Rotate only between writes;
            // existing stored/waiting-part dedupe remains authoritative.
            if (writtenCallbacks >= 1024) {
              writer = createProjectedExchangeWriter({ storage: ctx.storage })
              writtenCallbacks = 0
            }
            const result = await writer.record(projection, { gatewayAttributes: { gateway: { source: 'cursor-hooks' } } })
            writtenCallbacks++
            counts.rows_written += result.rowsWritten
            counts.rows_skipped += result.rowsSkipped
            span.setAttribute('status', 'ok')
            span.setAttribute('rows_written', result.rowsWritten)
            ctx.log.info('cursor.hook.recorded', { [Attr.COMPONENT]: 'sources', [Attr.OPERATION]: 'hook.record', hook, rows_written: result.rowsWritten, status: 'ok' })
            send(res, 200, { status: 'ok', ...result })
          })
          serial = write.catch(() => {})
          await write
        } catch {
          counts.failures++
          lastError = 'hook_receive_or_storage_failed'
          span.setAttribute('status', 'failed')
          span.setAttribute('error_kind', lastError)
          // Do not log parse errors or storage messages that may embed data.
          send(res, 500, { error: lastError })
        } finally {
          clearTimeout(timeout)
          active--
        }
      }, { component: 'plugin.cursor' }).catch(() => {})
    })
    server.requestTimeout = 3000
    server.headersTimeout = 3000
    const bound = await listenAndResolve(server, '127.0.0.1', cursorListenPort(ctx.config), 'hypaware/cursor')
    let cloudRecovery
    if (cloud) {
      try {
        cloudRecovery = await startCursorCloudRecovery(ctx, cloud, async () => await cursorCloudConnectionCurrent(cloud.stateDir, cloud.connection) && !stopped &&
          !sessionIgnoreLoadError(ignoredSessions) && !ignoredSessions.has(cloud.connection.agentId) &&
          policy.resolve(cloud.connection.cwd).class !== 'ignore', ignoredSessions)
        cloudReady = true
      } catch (error) {
        await new Promise(resolve => server.close(resolve))
        server.closeAllConnections()
        throw error
      }
    }
    return {
      async status() {
        const recovery = cloudRecovery?.status()
        const { summary, error } = unreadStatus(deps.unread, lastError)
        return {
          state: recovery?.cloud_state === 'degraded' ? 'degraded' : 'ready', rowsWritten: counts.rows_written + (recovery?.api_rows_written ?? 0), lastError: sessionIgnoreLoadError(ignoredSessions) ?? recovery?.cloud_error ?? error,
          details: { ...(summary ? { summary_line: summary } : {}), ...counts, ...recoveryCounts, pending_recovery: pending.size, listen_host: bound.host, listen_port: bound.port, control_routes: [SESSION_IGNORE_ROUTE],
            active_requests: active, last_event_at: lastEventAt ?? null,
            coverage: 'native_sessions_and_file_observations', frontend: 'native_store', usage_supported: true,
            history_recovery: 'native_store', response_identity: 'native_turn_step',
            assistant_segments: 'native_checkpoint',
            ...(cloud ? { ...recovery, coverage: 'cloud_api_text_and_hook_observations', frontend: 'cloud',
              history_recovery: 'conversation_api', response_identity: 'native_api_message', assistant_segments: 'stable_completed_api_snapshots', usage_supported: false, agent_id: cloud.connection.agentId } : {}),
          },
        }
      },
      async stop() {
        stopped = true
        await cloudRecovery?.stop()
        clearTimeout(recoveryTimer)
        clearTimeout(decoderIdleTimer)
        pending.clear()
        await new Promise((resolve, reject) => {
          server.close((err) => err ? reject(err) : resolve(undefined))
          server.closeAllConnections()
        })
        // Terminating the live decoder rejects the graph it holds, so a stop
        // arriving mid-decode drains in worker-teardown time instead of
        // waiting out the rest of a 32 MiB read. Both lanes are then awaited.
        await decoder?.close()
        await Promise.allSettled([serial, recoverySerial])
      },
    }
  }
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} body */
function send(res, status, body) {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {number} status */
function reject(req, res, status) {
  drainRequestBody(req, res)
  send(res, status, { error: http.STATUS_CODES[status] })
}
