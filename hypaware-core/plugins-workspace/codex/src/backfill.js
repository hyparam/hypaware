// @ts-check

import fs from 'node:fs/promises'
import { withIncomingPartChecks } from '../../ai-gateway/src/dataset.js'
import { deriveIsUserInput } from '../../ai-gateway/src/is_user_input.js'
import { captureSessionTitle } from '../../../../src/core/backfill/session_title.js'
import { readCodexSessionTitles, readCodexTitleDatabase } from './session_titles.js'
import path from 'node:path'
import { refreshSessionIgnores } from '../../../../src/core/control/session_ignore_store.js'

import { sessionMetaCwd } from '../../../../src/core/codex/rollout_session_meta.js'
import { CLASS_RANK, createUsagePolicyResolver, isEqualOrDescendant } from '../../../../src/core/usage-policy/index.js'
import {
  AI_GATEWAY_MESSAGES_DATASET,
  errMessage,
  filterByWindow,
  projectedExchangeItem,
  resolveWindow,
} from '../../../../src/core/backfill/scan_util.js'
import { redactRemoteUserinfo } from './git-remote.js'
import { detach } from './settings.js'
import { readBackfillPolicy } from '../../../../src/core/config/backfill_policy.js'
import {
  contentItemKinds,
  compactedMessageFromPayload,
  compactionUsageMessage,
  compactionSummaryFromMessage,
  copyNumberAlias,
  firstString,
  hasTextOrToolUse,
  mergeJsonObjects,
  netInputUsage,
  numberValue,
  preserveToolResultIds,
  reasoningMessageFromPayload,
  setIfString,
  stampUsageOnLastAssistant,
  textBlocksFromContent,
  toolResultMessageFromPayload,
  toolUseBlockFromPayload,
} from './response-items.js'
import { isPlainObject, stringValue } from 'hypaware/core/util'

/**
 * @import { AiGatewayProjectedExchange, AiGatewayProjectedMessage, BackfillContribution, BackfillEvent, BackfillItem, BackfillRunContext, JsonObject, PluginLogger } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { CodexRolloutItem, CodexRolloutSession, CodexTurnSettings } from './types.js'
 * @import { FileHandle } from 'node:fs/promises'
 * @import { UsagePolicyResolver } from '../../../../src/core/usage-policy/types.js'
 */

/**
 * `@hypaware/codex` backfill provider.
 *
 * Imports local Codex history into `ai_gateway_messages` by reading the
 * rollout files the Codex CLI/Desktop writes under
 * `<codexHome>/sessions/**`, recovering each session's conversation, and
 * projecting it into an `AiGatewayProjectedExchange`. The
 * `@hypaware/ai-gateway` `ai_gateway.projected_exchange` materializer
 * expands those into the same canonical rows the live Codex projector
 * produces, so backfilled and live rows line up for the same conversation
 * (`provider = 'openai'`, `conversation_source = 'codex'`).
 *
 * Discovery stack (V1):
 *   - `<codexHome>/sessions/**`     PRIMARY. Session/event JSONL (modern)
 *                                   and legacy single-doc `{session,items}`.
 *   - `<codexHome>/history.*`       diagnostic only: command/input history,
 *                                   not enough for canonical rows. Detected,
 *                                   never parsed here.
 *   - `<codexHome>/log/**`          diagnostic only: version/breadcrumbs.
 *   - ChatGPT/Codex app + browser   detected, NEVER parsed in V1; flagged
 *     storage                       via an `unsupported_location` event.
 *   - HypAware's gateway cache      excluded (lives under HYP_HOME, not
 *                                   scanned here).
 *
 * The rollout tree is shared by Codex CLI and Codex Desktop, so this one
 * provider imports both; `session_meta.originator` is what tells them apart
 * afterwards. Declining to parse the Desktop app container therefore costs
 * no Desktop history (@ref LLP 0141#unsupported-boundary).
 *
 * Parsing is best-effort and version-defensive: a malformed line, a
 * truncated trailing record, or an unreadable file degrades to whatever
 * parsed cleanly rather than aborting the run. Reruns are deterministic:
 * ids, parents, and timestamps come straight from the immutable rollout
 * and the materializer is pure.
 */

const DEFAULT_CLIENT_NAME = 'codex'
const DEFAULT_PLUGIN_NAME = '@hypaware/codex'

// The Codex client speaks the OpenAI wire format, so backfilled rows carry
// provider 'openai' and conversation_source 'codex': matching the live
// @hypaware/codex exchange projector's chatgpt/api output split.
const PROVIDER = 'openai'
const CONVERSATION_SOURCE = 'codex'

const COMPONENT = 'plugin.codex.backfill'
// Most rollout paths whose read failure the sweep remembers, so a file that
// keeps failing warns once instead of every minute (#2070). Each entry is a
// path (bounded by the OS path limit, 4096 bytes on Linux) plus a short error
// code, so the map tops out near 256 x 4 KiB = 1 MiB and holds a few KiB for
// ordinary ~120-byte rollout paths. A sweep failure past the cap is counted
// in `scan_complete` but not warned per file, so the warn stream stays bounded
// however many files fail.
const MAX_READ_FAILURES = 256

/**
 * Build the Codex backfill provider. Registered at plugin activation via
 * `ctx.backfills.register(...)`. The provider closes over the resolved
 * Codex home / sessions root so `run()` needs only the kernel-supplied
 * `BackfillRunContext`.
 *
 * @param {{
 *   homeDir: string,
 *   codexHome?: string,
 *   sessionsDir?: string,
 *   unsupportedLocations?: Array<{ kind: string, path: string, coveredBy?: string }>,
 *   clientName?: string,
 *   pluginName?: string,
 *   resolver?: UsagePolicyResolver,
 *   localOnlyListPath?: string,
 *   ignoredSessions?: Set<string>,
 *   config?: JsonObject,
 *   configPath?: string,
 *   repairSavedProviders?: (log: PluginLogger, signal?: AbortSignal) => Promise<void>,
 * }} opts
 * @returns {BackfillContribution}
 */
export function createCodexBackfillProvider(opts) {
  const clientName = opts.clientName ?? DEFAULT_CLIENT_NAME
  const pluginName = opts.pluginName ?? DEFAULT_PLUGIN_NAME
  const codexHome = opts.codexHome ?? defaultCodexHome(opts.homeDir)
  const sessionsDir = opts.sessionsDir ?? path.join(codexHome, 'sessions')
  const unsupportedLocations = opts.unsupportedLocations
    ?? defaultUnsupportedLocations(opts.homeDir, opts.config?.capture_mode === 'gateway')
  const config = opts.config
  const backfill = isPlainObject(config?.backfill) ? config.backfill : {}
  /** @type {Map<string, { ino: number, size: number, mtimeMs: number, threadIds?: string[], titleRevision?: string }>} */
  const fingerprints = new Map()
  // How many sessions each file is still holding back, so `sessions_deferred`
  // is a level rather than a one-tick edge: the fingerprint skip below returns
  // a deferred file to the loop unread, and an operator reading the latest
  // scan record would otherwise be told nothing is owed. Keyed and pruned
  // exactly like `fingerprints`, and only holds files that defer something,
  // so it is bounded by disk and normally empty.
  /** @type {Map<string, number>} */
  const deferrals = new Map()
  // Rollouts whose last sweep read failed, with the error code it failed on.
  // Keyed and pruned like `fingerprints`, dropped when the read succeeds, and
  // capped at MAX_READ_FAILURES.
  /** @type {Map<string, string>} */
  const readFailures = new Map()
  // The title revision each thread was last captured under, by thread id
  // (#3068). Pruned to the threads the title sources still list, after a
  // scan that read both.
  /** @type {Map<string, { name: string, revision: string }>} */
  const titleRevisions = new Map()
  // One `.hypignore` resolver per backfill run, holding its per-cwd cache for
  // the whole scan (LLP 0049 R6).
  // @ref LLP 0103 [implements]: the machine-local list is the resolver's second
  // source, so `hyp backfill` skips `--private` (`ignore`) dirs, never re-importing
  // sessions a live capture already dropped.
  const resolver = opts.resolver ?? createUsagePolicyResolver({ localOnlyListPath: opts.localOnlyListPath })
  // `on_join: false` declines the history import, and a cold sweep would
  // otherwise import every retained rollout. Floor the sweep at activation so
  // it records only what happens from here on; manual `hyp backfill` is
  // unaffected.
  // @ref LLP 0466#on-join [implements]: the sweep keeps recording without importing declined history
  const sweepFloorMs = readBackfillPolicy({ name: pluginName, config }).onJoin === false ? Date.now() : undefined

  return {
    name: clientName,
    plugin: pluginName,
    datasets: [AI_GATEWAY_MESSAGES_DATASET],
    summary: 'Import local Codex session rollouts into ai_gateway_messages',
    // Gateway mode selects the provider writer, so it registers no sweep:
    // running both lanes forever would be permanent unpaid work for a route
    // the operator explicitly opted out of.
    // `backfill.on_join` does not gate it: in transcript mode the sweep is
    // the only capture lane, so opting out of the join-time history import
    // must not also stop recording (#2076). The off switch for recording is
    // `hyp client detach codex`, which the backfill runner enforces.
    // @ref LLP 0429#sweep [implements]: ordinary capture rides the existing background queue, including Desktop
    // @ref LLP 0466#on-join [implements]: on_join is the join-time import only; recording is the detach switch
    ...(config?.capture_mode !== 'gateway'
      ? { sweep: { cron: stringValue(backfill.sweep_cron) ?? '* * * * *' } }
      : {}),
    async *run(ctx) {
      // Scheduled work is the daemon-only migration seam, including local
      // installs without a fleet attach marker. Manual queries/imports never
      // change client settings. Failure is retried by the next sweep.
      //
      // Releasing the old route is cleanup, not capture: an unreadable or
      // unwritable config.toml must not cost the sweep its rows, or one
      // bad permission bit silently stops Codex recording altogether.
      // @ref LLP 0429#migration [implements]
      if (ctx.sweep && !ctx.dryRun && config?.capture_mode !== 'gateway') {
        try {
          const result = await detach({ configPath: opts.configPath ?? path.join(codexHome, 'config.toml') })
          if (result.changed) ctx.log.info(result.removed ? 'codex.capture.route_released' : 'codex.capture.provider_repaired', {
            component: COMPONENT, operation: 'capture.migrate', status: 'ok',
            mode: 'transcript', restart_required: true,
          })
          if ('warning' in result && result.warning) ctx.log.warn('codex.capture.route_warning', {
            component: COMPONENT, operation: 'capture.migrate', warning: result.warning,
          })
          // @ref LLP 0602#automatic: upgrade repair runs only on the daemon's scheduled transcript lane
          await opts.repairSavedProviders?.(ctx.log, ctx.signal)
        } catch (err) {
          ctx.log.error('codex.capture.route_release_failed', {
            component: COMPONENT, operation: 'capture.migrate', status: 'failed',
            error_kind: err instanceof Error ? err.name : 'unknown',
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      const args = {
        ctx, codexHome, sessionsDir, unsupportedLocations, clientName, resolver, fingerprints, deferrals, readFailures, titleRevisions,
        ignoredSessions: opts.ignoredSessions,
        ...(ctx.sweep && sweepFloorMs !== undefined ? { floorMs: sweepFloorMs } : {}),
      }
      // @ref LLP 0651#incoming [implements]: only the real scan can advance sweep state or report progress
      yield* withIncomingPartChecks(ctx, runCodexBackfill(args), () => runCodexBackfill({
        ...args,
        ctx: { ...ctx, dryRun: true, log: { debug() {}, info() {}, warn() {}, error() {} } },
        fingerprints: new Map(fingerprints),
        deferrals: new Map(),
        readFailures: new Map(),
        titleRevisions: new Map(titleRevisions),
      }))
    },
  }
}

/**
 * A short, stable key for why a rollout read failed, so a sweep can tell the
 * same failure repeating from a changed one without holding the message.
 *
 * @param {unknown} err
 * @returns {string}
 */
function readFailureCode(err) {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') return err.code.slice(0, 32)
  return err instanceof Error ? err.name.slice(0, 32) : 'unknown'
}

/** @param {string} homeDir */
export function defaultCodexHome(homeDir) {
  return path.join(homeDir, '.codex')
}

/**
 * Which routes still capture Codex Desktop when HypAware declines to parse
 * the Codex Desktop app container. Named on the event itself because the
 * flag is otherwise read as a verdict on the client rather than on one
 * directory: Codex Desktop writes the same rollout tree as the CLI (and, in
 * gateway mode, routes through the same gateway), so nothing is actually
 * lost by leaving the container alone.
 *
 * Short tokens, not prose, so the attribute stays queryable like every
 * other attribute on the event. The explanation lives where prose belongs:
 * LLP 0141 `#unsupported-boundary` and the README.
 *
 * @ref LLP 0141#unsupported-boundary [implements]: the boundary is one opaque directory, not a client, and the event has to say so
 * @ref LLP 0429#content [constrained-by]: the default runs one route, so the token names one; `gateway_live` returns with gateway mode
 */
const CODEX_DESKTOP_COVERED_BY = 'codex_sessions_rollout'
const CODEX_DESKTOP_COVERED_BY_GATEWAY = `gateway_live,${CODEX_DESKTOP_COVERED_BY}`

/**
 * Codex/ChatGPT app + browser storage we DETECT but never parse in V1.
 * The desktop apps and browser-based ChatGPT keep conversation state in
 * opaque app containers and browser local storage; recovering canonical
 * rows from them is out of scope, so the provider flags them with an
 * `unsupported_location` event instead of guessing at the format.
 *
 * A location may carry `coveredBy` when the same conversations reach the
 * cache by another route. The Codex app container does; the ChatGPT desktop
 * app's does not, and its flag stays bare on purpose.
 *
 * @param {string} homeDir
 * @param {boolean} [gatewayCapture]  Gateway mode runs the live route too, so the token names it.
 * @returns {Array<{ kind: string, path: string, coveredBy?: string }>}
 */
function defaultUnsupportedLocations(homeDir, gatewayCapture = false) {
  return [
    { kind: 'chatgpt_desktop_app', path: path.join(homeDir, 'Library', 'Application Support', 'ChatGPT') },
    { kind: 'chatgpt_desktop_app', path: path.join(homeDir, '.config', 'ChatGPT') },
    {
      kind: 'codex_desktop_app',
      path: path.join(homeDir, 'Library', 'Application Support', 'Codex'),
      coveredBy: gatewayCapture ? CODEX_DESKTOP_COVERED_BY_GATEWAY : CODEX_DESKTOP_COVERED_BY,
    },
  ]
}

/**
 * Scan sessions and yield bounded projected exchanges. The materializer's
 * shared run token keeps tool lookup and identity state across batches.
 * @ref LLP 0583#bounded-projection [implements]: changed files stream through bounded batches
 *
 * @param {{
 *   ctx: BackfillRunContext,
 *   codexHome: string,
 *   sessionsDir: string,
 *   unsupportedLocations: Array<{ kind: string, path: string, coveredBy?: string }>,
 *   clientName: string,
 *   resolver: UsagePolicyResolver,
 *   ignoredSessions?: Set<string>,
 *   fingerprints: Map<string, { ino: number, size: number, mtimeMs: number, threadIds?: string[], titleRevision?: string }>,
 *   deferrals: Map<string, number>,
 *   readFailures: Map<string, string>,
 *   titleRevisions: Map<string, { name: string, revision: string }>,
 *   floorMs?: number,
 * }} args
 * @returns {AsyncGenerator<BackfillItem | BackfillEvent>}
 */
async function* runCodexBackfill(args) {
  const { ctx, codexHome, sessionsDir, unsupportedLocations, clientName, resolver } = args
  refreshSessionIgnores(args.ignoredSessions)
  const log = ctx.log
  let titles = new Map()
  // A source that could not be read leaves `titles` partial: the per-thread
  // title revisions are then kept, not pruned, so a rename back is still seen.
  let titlesComplete = true
  try { titles = await readCodexSessionTitles(path.join(codexHome, 'session_index.jsonl')) }
  catch {
    titlesComplete = false
    log.warn('codex.backfill.title_index_unavailable', {
      component: COMPONENT, operation: 'backfill.titles', status: 'partial',
      error_kind: 'title_index_unavailable',
    })
  }
  try {
    for (const [id, title] of await readCodexTitleDatabase(codexHome)) {
      const prior = titles.get(id)
      if (!prior || title.updatedAt >= prior.updatedAt) titles.set(id, title)
    }
  } catch {
    titlesComplete = false
    log.warn('codex.backfill.title_database_unavailable', {
      component: COMPONENT, operation: 'backfill.titles', status: 'partial',
      error_kind: 'title_database_unavailable',
    })
  }
  if (titlesComplete) for (const id of args.titleRevisions.keys()) if (!titles.has(id)) args.titleRevisions.delete(id)
  // A file is re-read for its title only when a thread's name changes: Codex
  // moves `updated_at` on ordinary thread activity (#3068).
  const titleRevision = (/** @type {string[] | undefined} */ ids) =>
    JSON.stringify((ids ?? []).map(id => titles.get(id)?.title ?? null))
  const window = resolveWindow(ctx)
  if (args.floorMs !== undefined && (window.sinceMs === undefined || window.sinceMs < args.floorMs)) {
    window.sinceMs = args.floorMs
  }

  log.info('codex.backfill.scan_started', {
    component: COMPONENT,
    operation: 'backfill.scan',
    sessions_dir: sessionsDir,
    ...(window.sinceMs !== undefined ? { since: new Date(window.sinceMs).toISOString() } : {}),
    ...(window.untilMs !== undefined ? { until: new Date(window.untilMs).toISOString() } : {}),
    status: 'ok',
  })

  // Diagnostic-only sources: history.* and log/** carry breadcrumbs but
  // never enough to rebuild canonical conversation rows on their own, so
  // they are detected for observability and intentionally not parsed.
  await noteDiagnosticSources({ codexHome, log })

  // App/browser storage: detected, never parsed in V1.
  yield* flagUnsupportedLocations({ unsupportedLocations, log })

  let filesSeen = 0
  let sessionsProjected = 0
  let sessionsIgnored = 0
  let messagesProjected = 0
  let filesRead = 0
  let filesUnchanged = 0
  let filesReadFailing = 0
  let firstFailure = ''
  let sessionsDeferred = 0
  // Every other drop on this path is counted (ignored sessions, deferred
  // suffixes). Count this one too, so an operator can tell a session that
  // recorded nothing from one whose delivery evidence was filtered out.
  let deliveryEvidenceSkipped = 0
  // Completed TurnItems no projection exists for, by type, in turns projected
  // from TurnItems. Counts and fixed type names only, never content.
  /** @type {Map<string, number>} */
  const completedUnsupported = new Map()
  const files = await listRolloutFiles(sessionsDir)
  const present = new Set(files)
  for (const filePath of args.fingerprints.keys()) {
    if (!present.has(filePath)) args.fingerprints.delete(filePath)
  }
  for (const filePath of args.deferrals.keys()) {
    if (!present.has(filePath)) args.deferrals.delete(filePath)
  }
  for (const filePath of args.readFailures.keys()) {
    if (!present.has(filePath)) args.readFailures.delete(filePath)
  }

  for (const filePath of files) {
    if (ctx.signal?.aborted) break
    // Lets an interactive caller show how far a large import has got.
    yield { type: 'event', event: 'progress', attributes: { files_done: filesSeen, files_total: files.length, source_path: filePath } }
    filesSeen += 1
    let fileDeferred = 0
    const projectedThreads = new Set()
    const ignoredThreads = new Set()
    const threadIds = new Set()
    /** @type {{ ino: number, size: number, mtimeMs: number, threadIds?: string[], titleRevision?: string } | undefined} */
    let fingerprint
    const failedBefore = ctx.itemsFailed ?? 0
    try {
      if (ctx.sweep) {
        const stat = await fs.stat(filePath)
        fingerprint = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs }
        const prior = args.fingerprints.get(filePath)
        if (prior && prior.ino === stat.ino && prior.size === stat.size && prior.mtimeMs === stat.mtimeMs
            && prior.titleRevision === titleRevision(prior.threadIds)) {
          filesUnchanged += 1
          // Unread, but still owing whatever it owed when it was last read.
          sessionsDeferred += args.deferrals.get(filePath) ?? 0
          continue
        }
      }
      filesRead += 1
      for await (const parsed of parseRolloutFile(filePath, window, ctx, resolver)) {
        const { session } = parsed
        threadIds.add(session.threadId)
        refreshSessionIgnores(args.ignoredSessions)
        deliveryEvidenceSkipped += session.deliveryEvidenceSkipped ?? 0
        // @ref LLP 0403#backfill [implements]: key on the container, not thread ID.
        if (args.ignoredSessions?.has(session.sessionId)) {
          if (!ignoredThreads.has(session.threadId)) sessionsIgnored += 1
          ignoredThreads.add(session.threadId)
          log.info('codex.backfill.session_ignore_drop', {
            component: COMPONENT, operation: 'backfill.scan',
            policy_source: 'session_opt_out', status: 'ignored',
          })
          continue
        }
        /** @param {string | undefined} cwd */
        const isIgnored = cwd => !!cwd && resolver.resolve(cwd).class === 'ignore'
        // @ref LLP 0624#scoped [implements]: a folder-limited import skips a session with no turn in that folder before projecting it
        const { folder } = ctx
        if (folder && ![...parsed.folders].some(cwd => cwd && !isIgnored(cwd) && isEqualOrDescendant(path.resolve(cwd), folder))) continue
        // @ref LLP 0583#bounded-projection [implements]: the streamed reader already applies settlement and the date window
        const exchange = projectedExchangeFromSession({
          session,
          items: filterByWindow(session.items, window),
          clientName,
          messageOffset: parsed.offset,
          identitySource: parsed.identitySource,
        })
        // @ref LLP 0050 [implements]: capture-seam drop for backfill, before
        // yielding any row (LLP 0049 R1).
        // @ref LLP 0654#codex [implements]: each message by its own folder
        const ignored = (exchange ? exchange.messages.map(({ cwd }) => cwd ?? session.cwd) : [session.cwd]).find(isIgnored)
        if (ignored) {
          const sessionPolicy = resolver.resolve(ignored)
          if (exchange) exchange.messages = exchange.messages.filter(({ cwd }) => !isIgnored(cwd ?? session.cwd))
          // A fail-safe clamp (declared token unimplemented) escalates to warn
          // so an operator can tell it from an intended ignore (R3 SHOULD).
          log[sessionPolicy.warn ? 'warn' : 'info']('codex.backfill.usage_policy_drop', {
            component: COMPONENT,
            operation: 'usage_policy_drop',
            conversation_id: session.threadId,
            class: 'ignore',
            declared: sessionPolicy.declared,
            governed_by: sessionPolicy.governedBy,
            status: 'skipped',
            ...(sessionPolicy.warn ? { warn: sessionPolicy.warn } : {}),
          })
          if (!exchange?.messages.length) {
            if (parsed.final && !projectedThreads.has(session.threadId)) sessionsIgnored += 1
            continue
          }
        }
        if (parsed.deferred) fileDeferred = 1
        // Counted only for sessions the scan keeps, so an ignored session
        // leaves no trace of what it held.
        for (const [type, count] of session.completedItemsUnsupported ?? []) {
          completedUnsupported.set(type, (completedUnsupported.get(type) ?? 0) + count)
        }
        if (!exchange) continue
        const title = titles.get(session.threadId)
        const titleCaptured = title && parsed.final && !isIgnored(parsed.strictest)
          ? captureSessionTitle(exchange, title.title, { updatedAt: title.updatedAt, revision: codexTitleRevision(args.titleRevisions, session.threadId, title) })
          : false
        if (titleCaptured) exchange.messages[exchange.messages.length - 1].cwd = parsed.strictest

        if (!projectedThreads.has(session.threadId)) sessionsProjected += 1
        projectedThreads.add(session.threadId)
        messagesProjected += exchange.messages.length
        log.debug('codex.backfill.session_projected', {
          component: COMPONENT,
          operation: 'backfill.project',
          conversation_id: session.threadId,
          message_count: exchange.messages.length,
          identity_source: readCodexIdentitySource(exchange),
          title_captured: titleCaptured,
          status: 'ok',
        })

        yield projectedExchangeItem(exchange, {
          client_name: clientName,
          source_path: filePath,
          // The rollout's own native identity is the thread it records, not the
          // session container it may belong to.
          native_id: session.threadId,
        })
      }
      if (fingerprint) {
        fingerprint.threadIds = [...threadIds]
        fingerprint.titleRevision = titleRevision(fingerprint.threadIds)
      }
    } catch (err) {
      filesReadFailing += 1
      if (!firstFailure) firstFailure = `${path.basename(filePath)}: ${errMessage(err).replace(/[\r\n]/g, ' ').slice(0, 200)}`
      // The file is left unfingerprinted so the next sweep retries it and a
      // permission fix imports with no restart. Only the warn is deduplicated:
      // a sweep repeats it only when the failure changes, and the per-sweep
      // count rides `scan_complete`.
      const code = readFailureCode(err)
      const prior = args.readFailures.get(filePath)
      const tracked = prior !== undefined || args.readFailures.size < MAX_READ_FAILURES
      if (!ctx.sweep || (tracked && prior !== code)) {
        log.warn('codex.backfill.rollout_read_failed', {
          component: COMPONENT,
          operation: 'backfill.scan',
          source_path: filePath,
          status: 'error',
          error_kind: 'rollout_read_failed',
          error: errMessage(err),
        })
        if (ctx.sweep) args.readFailures.set(filePath, code)
      }
      continue
    }
    if (args.readFailures.delete(filePath)) {
      log.info('codex.backfill.rollout_read_recovered', {
        component: COMPONENT,
        operation: 'backfill.scan',
        source_path: filePath,
        status: 'ok',
      })
    }

    sessionsDeferred += fileDeferred
    // Remember what this file still owes, so the next tick's fingerprint skip
    // can report it without re-reading. Deleted when it settles, so a file
    // that finished is not counted forever.
    if (ctx.sweep) {
      if (fileDeferred > 0) args.deferrals.set(filePath, fileDeferred)
      else args.deferrals.delete(filePath)
    }
    // @ref LLP 0429#sweep [implements]: retry failed writes, and reread files changed during consumption on the next pass
    if (ctx.sweep && !ctx.dryRun && fingerprint && (ctx.itemsFailed ?? 0) === failedBefore) {
      args.fingerprints.set(filePath, fingerprint)
    }
  }

  log.info('codex.backfill.scan_complete', {
    component: COMPONENT,
    operation: 'backfill.scan',
    files_seen: filesSeen,
    files_read: filesRead,
    files_unchanged: filesUnchanged,
    files_read_failing: filesReadFailing,
    sessions_deferred: sessionsDeferred,
    sessions_projected: sessionsProjected,
    sessions_ignored: sessionsIgnored,
    delivery_evidence_skipped: deliveryEvidenceSkipped,
    // @ref LLP 0567#diagnostic [implements]: bounded, content-free count of TurnItems with no projection
    completed_items_unsupported: [...completedUnsupported.values()].reduce((sum, count) => sum + count, 0),
    completed_item_unsupported_types: [...completedUnsupported.keys()].sort().join(','),
    messages_projected: messagesProjected,
    status: filesReadFailing ? 'failed' : 'ok',
  })
  if (filesReadFailing) throw new Error(`${filesReadFailing} Codex rollout file(s) could not be captured; first failure: ${firstFailure}`)
}

/**
 * Flag, but never parse, Codex/ChatGPT app and browser storage. Each
 * existing location emits both a structured log and an `unsupported_location`
 * `BackfillEvent` (the kernel's named lifecycle signal) so the runner and a
 * human can see what history was left on the table.
 *
 * A location that IS covered by another route carries `covered_by` on both
 * signals, so the flag names its own scope instead of reading as "this
 * client is unsupported".
 *
 * @param {{ unsupportedLocations: Array<{ kind: string, path: string, coveredBy?: string }>, log: PluginLogger }} args
 * @returns {AsyncGenerator<BackfillEvent>}
 */
async function* flagUnsupportedLocations(args) {
  for (const location of args.unsupportedLocations) {
    if (!(await pathExists(location.path))) continue
    args.log.info('codex.backfill.unsupported_location', {
      component: COMPONENT,
      operation: 'backfill.scan',
      location_kind: location.kind,
      source_path: location.path,
      status: 'skipped',
      ...(location.coveredBy ? { covered_by: location.coveredBy } : {}),
    })
    yield {
      type: 'event',
      event: 'unsupported_location',
      attributes: {
        client_name: 'codex',
        location_kind: location.kind,
        path: location.path,
        ...(location.coveredBy ? { covered_by: location.coveredBy } : {}),
      },
    }
  }
}

/**
 * Detect diagnostic-only Codex sources and record that they were seen but
 * deliberately not used as a canonical backfill source.
 *
 * @param {{ codexHome: string, log: PluginLogger }} args
 */
async function noteDiagnosticSources(args) {
  const candidates = [
    { kind: 'history', path: path.join(args.codexHome, 'history.jsonl') },
    { kind: 'history', path: path.join(args.codexHome, 'history.json') },
    { kind: 'log', path: path.join(args.codexHome, 'log') },
  ]
  for (const candidate of candidates) {
    if (!(await pathExists(candidate.path))) continue
    args.log.info('codex.backfill.diagnostic_source_detected', {
      component: COMPONENT,
      operation: 'backfill.scan',
      source_kind: candidate.kind,
      source_path: candidate.path,
      used_as_canonical: false,
      status: 'ok',
    })
  }
}

// ---------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------

/**
 * Recursively collect rollout files under the sessions root, sorted for a
 * deterministic scan order. Matches `rollout-*.jsonl` (modern) and
 * `rollout-*.json` (legacy). A missing root yields `[]` rather than throwing.
 *
 * @param {string} sessionsDir
 * @returns {Promise<string[]>}
 */
async function listRolloutFiles(sessionsDir) {
  /** @type {string[]} */
  const out = []
  await collectRolloutFiles(sessionsDir, out)
  out.sort()
  return out
}

/**
 * @param {string} dir
 * @param {string[]} out
 * @returns {Promise<void>}
 */
async function collectRolloutFiles(dir, out) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const filePath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectRolloutFiles(filePath, out)
    } else if (entry.isFile() && isRolloutFileName(entry.name)) {
      out.push(filePath)
    }
  }
}

/** @param {string} name */
function isRolloutFileName(name) {
  return name.startsWith('rollout-') && (name.endsWith('.jsonl') || name.endsWith('.json'))
}

// ---------------------------------------------------------------------
// Parsing (version-defensive)
// ---------------------------------------------------------------------

const MAX_ROLLOUT_RECORD_BYTES = 16 * 1024 * 1024
const MAX_ROLLOUT_INDEX_ENTRIES = 100_000
const MAX_ROLLOUT_TURN_BYTES = 8 * 1024 * 1024
const MAX_BATCH_MESSAGES = 128
const MAX_BATCH_BYTES = 4 * 1024 * 1024

/**
 * Read bounded lines from the same descriptor and initial byte extent on every
 * pass. Decode only complete lines so a chunk cannot split a UTF-8 character.
 * @param {FileHandle} file
 * @param {number} size
 * @param {AbortSignal | undefined} signal
 */
async function* rolloutLines(file, size, signal) {
  let position = 0
  let index = 0
  let bytes = 0
  /** @type {Buffer[]} */
  let fragments = []
  while (position < size) {
    if (signal?.aborted) throw new Error('Codex rollout read aborted')
    // Each retained fragment owns its chunk; never reuse a retained buffer.
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - position))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
    if (!bytesRead) throw new Error('Codex rollout changed during read')
    position += bytesRead
    let start = 0
    while (start < bytesRead) {
      const newline = buffer.indexOf(10, start)
      const end = newline < 0 || newline >= bytesRead ? bytesRead : newline
      const part = buffer.subarray(start, end)
      bytes += part.length
      if (bytes > MAX_ROLLOUT_RECORD_BYTES) throw new Error('Codex rollout record exceeds 16 MiB limit')
      if (part.length) fragments.push(part)
      if (end < bytesRead) {
        const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, bytes)
        yield { text: line?.toString('utf8') ?? '', bytes, index: index++ }
        fragments = []
        bytes = 0
      }
      start = end + 1
    }
  }
  if (bytes) yield { text: Buffer.concat(fragments, bytes).toString('utf8'), bytes, index }
}

/**
 * @param {FileHandle} file
 * @param {number} size
 * @param {AbortSignal | undefined} signal
 */
async function* rolloutRecords(file, size, signal) {
  for await (const line of rolloutLines(file, size, signal)) {
    /** @type {unknown} */
    let row
    try { row = JSON.parse(line.text.trim()) } catch { continue }
    if (isPlainObject(row)) yield { row, index: line.index, bytes: line.bytes }
  }
}

/**
 * Three bounded passes preserve global mirror decisions and late usage without
 * retaining the conversation. Legacy JSON is allowed only within the line cap.
 * @ref LLP 0583#bounded-projection [implements]: trade sequential reads for bounded conversation memory
 * @param {string} filePath
 * @param {ReturnType<typeof resolveWindow>} window
 * @param {BackfillRunContext} ctx
 * @param {UsagePolicyResolver} resolver
 */
async function* parseRolloutFile(filePath, window, ctx, resolver) {
  const file = await fs.open(filePath, 'r')
  try {
    const { size } = await file.stat()
    /** @type {Record<string, unknown> | undefined} */
    let metaPayload
    /** @type {string | undefined} */
    let contextCwd
    /** @type {CodexTurnSettings[]} */
    const turnSettings = []
    const rawTurns = new Set()
    const promptTurns = new Set()
    let turnBytes = 0
    /** @param {Set<string>} turns @param {string} id */
    const addTurn = (turns, id) => {
      if (turns.has(id)) return
      turnBytes += Buffer.byteLength(id)
      if (turnBytes > MAX_ROLLOUT_TURN_BYTES || rawTurns.size + promptTurns.size >= MAX_ROLLOUT_INDEX_ENTRIES) {
        throw new Error('Codex rollout turn index exceeds limit')
      }
      turns.add(id)
    }
    let first = true
    let legacyCandidate = false
    let sawRecord = false
    let sawContent = false
    let tracksLifecycle = false
    let settledLine = -1
    let deliveryEvidenceSkipped = 0
    /** @type {string | undefined} */
    let turnId
    // Line of the open turn's `task_started`, until its first `turn_context`.
    let turnStart = -1
    /** @type {string | undefined} */
    let contextTurn
    // The folder the open turn goes by, and the strictest one named so far.
    /** @type {string | undefined} */
    let turnCwd
    /** @type {string | undefined} */
    let strictest
    // What a relative work folder starts from: the folder of the turn's context, or of the header.
    /** @type {string | undefined} */
    let base
    // Names of the values that scripts kept from a closed folder.
    const kept = new Set()
    /** @param {string | undefined} a @param {string | undefined} b @returns {string | undefined} `a`, unless `b` is stricter */
    const stricter = (a, b) => !a || (b && b !== a && CLASS_RANK[resolver.resolve(b).class] > CLASS_RANK[resolver.resolve(a).class]) ? b : a
    /** Retain a record per change, not every context or its prompt.
     * @param {number} fromLine @param {string} [model] @param {string} [sandbox] @param {string} [cwd] */
    const holdSettings = (fromLine, model, sandbox, cwd = strictest) => {
      const prior = turnSettings.at(-1)
      if (prior && prior.model === model && prior.sandbox === sandbox && prior.cwd === cwd) return
      turnBytes += Buffer.byteLength(model ?? '') + Buffer.byteLength(sandbox ?? '') + Buffer.byteLength(cwd ?? '')
      if (turnBytes > MAX_ROLLOUT_TURN_BYTES || turnSettings.length >= MAX_ROLLOUT_INDEX_ENTRIES) {
        throw new Error('Codex rollout settings index exceeds limit')
      }
      turnSettings.push({ fromLine, model, sandbox, cwd, strictest })
    }
    // A turn without a context has unknown settings, never those of another turn.
    // A manual import can read an open turn before its context. Its messages are
    // kept without settings, and later imports skip them as already stored.
    const closeTurnStart = () => {
      if (turnStart >= 0) holdSettings(turnStart)
      turnStart = -1
    }
    for await (const line of rolloutLines(file, size, ctx.signal)) {
      const text = line.text.trim()
      if (!text) continue
      sawContent = true
      if (first && text === '{') {
        legacyCandidate = true
        if (size <= MAX_ROLLOUT_RECORD_BYTES) {
          // A later append cannot turn this bounded legacy probe into a
          // whole-file read or change the snapshot being interpreted.
          const buffer = Buffer.allocUnsafe(size)
          let position = 0
          while (position < size) {
            if (ctx.signal?.aborted) throw new Error('Codex rollout read aborted')
            const { bytesRead } = await file.read(buffer, position, size - position, position)
            if (!bytesRead) throw new Error('Codex rollout changed during read')
            position += bytesRead
          }
          const legacy = parseLegacyDoc(buffer.toString('utf8'), filePath)
          if (legacy) {
            yield { session: legacy, folders: new Set([legacy.cwd]), strictest: legacy.cwd, offset: 0, deferred: false, final: true, identitySource: undefined }
            return
          }
        }
      }
      if (legacyCandidate && size > MAX_ROLLOUT_RECORD_BYTES && /^"(?:session|items)"\s*:/.test(text)) {
        throw new Error('Legacy Codex rollout exceeds 16 MiB limit')
      }
      first = false
      /** @type {unknown} */
      let row
      try { row = JSON.parse(text) } catch { continue }
      if (!isPlainObject(row)) continue
      legacyCandidate = false
      // Single-line legacy files use the same bounded read as JSONL records.
      if (Array.isArray(row.items)) {
        const legacy = parseLegacyDoc(text, filePath)
        if (legacy) yield { session: legacy, folders: new Set([legacy.cwd]), strictest: legacy.cwd, offset: 0, deferred: false, final: true, identitySource: undefined }
        return
      }
      sawRecord = true
      const payload = isPlainObject(row.payload) ? row.payload : undefined
      if (!payload) continue
      if (row.type === 'session_meta' && !metaPayload) {
        metaPayload = payload
        strictest = base = sessionMetaCwd(payload.cwd)
      }
      if (row.type === 'turn_context') {
        const cwd = sessionMetaCwd(payload.cwd)
        if (!contextCwd) contextCwd = cwd
        base = cwd ?? sessionMetaCwd(metaPayload?.cwd)
        strictest = stricter(strictest, cwd)
        // A turn can write its context again. That does not open it.
        const again = contextTurn !== undefined && contextTurn === payload.turn_id
        turnCwd = again ? stricter(turnCwd, cwd) : cwd ?? strictest
        // Codex writes a turn's first messages before its context, so the
        // settings hold from the start of the turn.
        contextTurn = stringValue(payload.turn_id)
        if (contextTurn && turnId && contextTurn !== turnId) closeTurnStart()
        holdSettings(turnStart >= 0 ? turnStart : line.index, stringValue(payload.model), sandboxLabel(payload), turnCwd)
        turnStart = -1
      }
      if (row.type === 'response_item') {
        if (isDeliveredAssistantEvidence(row.metadata, payload)) {
          deliveryEvidenceSkipped++
          continue
        }
        // @ref LLP 0654#codex [implements]: from a call that works in a stricter folder on, the turn goes by that one
        const input = payload.arguments ?? payload.input
        if (typeof input === 'string') {
          const named = quotedAfter(WORKDIR, input).map(folder => path.resolve(base ?? '/', folder))
          if (strictest && quotedAfter(LOAD, input).some(name => kept.has(name))) named.push(strictest)
          for (const folder of named) {
            strictest = stricter(strictest, folder)
            turnCwd = stricter(turnCwd, folder)
          }
          const prior = turnSettings.at(-1)
          if (named.length && turnStart < 0) holdSettings(line.index, prior?.model, prior?.sandbox, turnCwd)
          if (turnCwd && resolver.resolve(turnCwd).class !== 'full') for (const name of quotedAfter(STORE, input)) kept.add(name)
        }
        if (turnId !== undefined) {
          if (payload.type === 'message' && payload.role !== 'assistant') {
            if (contentItemKinds(payload)?.some(kind => kind.startsWith('user.'))) addTurn(promptTurns, turnId)
          } else if (RAW_TURN_EVIDENCE.has(stringValue(payload.type) ?? '')) addTurn(rawTurns, turnId)
        }
      }
      if (row.type === 'event_msg') {
        if (payload.type === 'task_started') {
          tracksLifecycle = true
          closeTurnStart()
          turnId = stringValue(payload.turn_id)
          // A context written ahead of its turn's start already holds.
          if (!turnId || turnId !== contextTurn) turnStart = line.index
        }
        if (codexUsageFromTokenCount(payload)) settledLine = line.index
        if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
          settledLine = line.index
          turnId = undefined
          closeTurnStart()
        }
      }
    }
    closeTurnStart()
    if (!sawRecord) {
      if (sawContent) throw new Error('Codex rollout has no readable JSON records')
      return
    }
    const session = buildSession({ metaPayload: metaPayload ?? {}, contextCwd, turnSettings, items: [], fallbackId: sessionIdFromPath(filePath) })
    // What never changed stands in the header, not on each message.
    for (const turn of turnSettings) {
      if (session.model) turn.model = undefined
      if (session.sandbox) turn.sandbox = undefined
    }
    // The folders of the turns that are to be imported.
    const folders = new Set()
    /** @type {Map<number, JsonObject>} */
    const usageByLine = new Map()
    /** @type {Map<string, number>} */
    const unsupported = new Map()
    let deferred = false
    let hasNative = false
    let lastAssistant = -1
    for await (const { item, index } of selectedItems(unsupported)) {
      if (ctx.sweep && tracksLifecycle && index > settledLine) {
        deferred = true
        continue
      }
      if (filterByWindow([item], window).length === 0) continue
      // A checkpoint closes the pre-compaction turn even when it is opaque, so
      // a later token_count cannot re-bill the response before it.
      if (item.payload.type === 'compacted') lastAssistant = -1
      if (item.usageAttributes) {
        if (lastAssistant >= 0) {
          if (usageByLine.size >= MAX_ROLLOUT_INDEX_ENTRIES) throw new Error('Codex rollout usage index exceeds limit')
          usageByLine.set(lastAssistant, item.usageAttributes)
        }
        lastAssistant = -1
      } else {
        const message = projectedMessageFromItem(item)
        if (message) folders.add(item.settings?.cwd ?? session.cwd)
        // A compaction usage row's id is a response id, not a recovered message id.
        if (message?.message_id && message.provider_type !== 'compaction') hasNative = true
        if (message?.role === 'assistant' && !message.is_compact_summary && hasTextOrToolUse(message)) lastAssistant = index
      }
    }
    const identitySource = hasNative ? 'native' : 'gateway_fallback'
    /** @type {CodexRolloutItem[]} */
    let batch = []
    let batchBytes = 0
    let count = 0
    let offset = 0
    for await (const { item, index, bytes } of selectedItems()) {
      if (ctx.sweep && tracksLifecycle && index > settledLine) continue
      if (item.usageAttributes || filterByWindow([item], window).length === 0 || !projectedMessageFromItem(item)) continue
      if (count && (count >= MAX_BATCH_MESSAGES || batchBytes + bytes > MAX_BATCH_BYTES)) {
        yield { session: { ...session, items: batch }, folders, strictest, offset, deferred: false, final: false, identitySource }
        offset += count
        batch = []
        batchBytes = 0
        count = 0
      }
      batch.push(item)
      const usageAttributes = usageByLine.get(index)
      if (usageAttributes) batch.push({ payload: { type: 'token_count' }, usageAttributes, timestampMs: item.timestampMs })
      batchBytes += bytes
      count++
    }
    yield { session: { ...session, items: batch, deliveryEvidenceSkipped, completedItemsUnsupported: unsupported }, folders, strictest, offset, deferred, final: true, identitySource }

    /** @param {Map<string, number>} [counts] */
    async function* selectedItems(counts) {
      /** @type {string | undefined} */
      let activeTurn
      // The last response's recorded usage, one slot: Codex writes it just
      // before the checkpoint that names the same response id.
      /** @type {{ responseId: string, usageAttributes: JsonObject } | undefined} */
      let lastResponseUsage
      let settingsAt = 0
      const polls = new Set()
      for await (const { row, index, bytes } of rolloutRecords(file, size, ctx.signal)) {
        const payload = isPlainObject(row.payload) ? row.payload : undefined
        if (!payload) continue
        /** @type {CodexRolloutItem | undefined} */
        let item
        if (row.type === 'response_item' && !isDeliveredAssistantEvidence(row.metadata, payload)) {
          item = { payload, timestampMs: timestampToMs(row.timestamp) }
          if (POLLING_TOOLS.has(stringValue(payload.name) ?? '') || POLL.test(String(payload.input))) polls.add(payload.call_id)
          // Codex writes its own summary as an assistant message, and marks the line.
          else if (polls.delete(payload.call_id) || (isPlainObject(row.metadata) && row.metadata.compaction_output)) item.carried = true
        } else if (row.type === 'compacted') {
          // Drop the potentially large replacement snapshot here. Keep even an
          // opaque checkpoint as a usage boundary for the carrier pass.
          item = { payload: { type: 'compacted' }, projectedMessage: compactedMessageFromPayload(payload) ?? compactionUsageFromCheckpoint(payload, lastResponseUsage), timestampMs: timestampToMs(row.timestamp) }
          lastResponseUsage = undefined
        } else if (row.type === 'token_usage_record') {
          const responseId = stringValue(payload.response_id)
          const usageAttributes = codexUsageAttributes(payload.usage)
          lastResponseUsage = responseId && usageAttributes ? { responseId, usageAttributes } : undefined
        } else if (row.type === 'event_msg') {
          if (payload.type === 'task_started') activeTurn = stringValue(payload.turn_id)
          if (payload.type === 'item_completed' && isPlainObject(payload.item)) {
            const completedAt = numberValue(payload.completed_at_ms)
            item = normalizeCompletedItem({ payload: payload.item,
              timestampMs: completedAt && completedAt > 0 ? completedAt : timestampToMs(row.timestamp),
              completed: { turnId: stringValue(payload.turn_id) ?? activeTurn ?? '', threadId: stringValue(payload.thread_id) },
            }, session.threadId, rawTurns, promptTurns, counts)
          }
          const usageAttributes = codexUsageFromTokenCount(payload)
          if (usageAttributes) item = { payload: { type: 'token_count' }, timestampMs: timestampToMs(row.timestamp), usageAttributes }
          if (payload.type === 'task_complete' || payload.type === 'turn_aborted') activeTurn = undefined
        }
        if (!item) continue
        if (turnSettings.length > 0) {
          while (settingsAt + 1 < turnSettings.length && turnSettings[settingsAt + 1].fromLine <= index) settingsAt++
          item.settings = turnSettings[settingsAt]
        }
        yield { item, index, bytes }
      }
    }
  } finally { await file.close() }
}

/** Tools that return what a command said that an earlier call started. */
const POLLING_TOOLS = new Set(['wait', 'write_stdin'])

// What a call names as text. A script can hold several calls, so its text is
// searched, not parsed.
const WORKDIR = /\bworkdir["']?\s*[:=]\s*(["'`])((?:(?!\1)[^$\n])+)\1/g
const STORE = /\bstore\(\s*(["'`])((?:(?!\1)[^$\n])+)\1/g
const POLL = /\btools\.(?:wait|write_stdin)\b/
const LOAD = /\bload\(\s*(["'`])((?:(?!\1)[^$\n])+)\1/g
/** @param {RegExp} pattern @param {string} input */
const quotedAfter = (pattern, input) => [...input.matchAll(pattern)].map(match => match[2])

/**
 * Legacy rollout: a single JSON object `{ session: {...}, items: [...] }`.
 * Returns `undefined` when `text` is not a single JSON object (i.e. the
 * modern line-delimited format, where `JSON.parse` of the whole file throws
 * on the second record), so the caller falls back to JSONL parsing.
 *
 * @param {string} text
 * @param {string} filePath
 * @returns {CodexRolloutSession | undefined}
 */
function parseLegacyDoc(text, filePath) {
  /** @type {unknown} */
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.items)) return undefined
  const sessionMeta = isPlainObject(doc.session) ? doc.session : {}
  /** @type {CodexRolloutItem[]} */
  const items = []
  for (const raw of doc.items) {
    if (isPlainObject(raw)) items.push({ payload: raw })
  }
  return buildSession({ metaPayload: sessionMeta, items, fallbackId: sessionIdFromPath(filePath) })
}

// Guardian's Code Mode delivery markers, verbatim from the Codex serializer
// (`codex-rs/history/src/rollout_payload.rs`). Only the synthetic record carries
// one; the genuine `send_message` tool result carries the delivered text itself
// under the same envelope key.
const CODE_MODE_DELIVERY_COMPLETE = 'codex:code-mode-delivery:v1:complete'
const CODE_MODE_DELIVERY_INCOMPLETE = 'codex:code-mode-delivery:v1:incomplete:'

/**
 * Is this response item Guardian delivery evidence rather than model output?
 *
 * Codex persists a confirmed Code Mode send twice. The evidence record is a
 * SYNTHESIZED assistant message whose envelope metadata carries a
 * `codex:code-mode-delivery:v1:` marker (and, when the send was truncated,
 * whose text is a fixed unavailable-content placeholder). The send's own
 * `function_call_output` is a GENUINE record, and it carries the delivered text
 * verbatim under the same `delivered_assistant_message` key. Keying on the
 * field's presence alone therefore drops a real tool result, so this mirrors
 * the conjunction Codex's own reader uses to recognize its synthetic record:
 * an assistant message payload plus a marker-shaped value.
 *
 * @param {unknown} metadata  the response item's envelope metadata
 * @param {Record<string, unknown>} payload
 * @returns {boolean}
 */
function isDeliveredAssistantEvidence(metadata, payload) {
  if (!isPlainObject(metadata)) return false
  const marker = stringValue(metadata.delivered_assistant_message)
  if (!marker) return false
  if (marker !== CODE_MODE_DELIVERY_COMPLETE && !marker.startsWith(CODE_MODE_DELIVERY_INCOMPLETE)) return false
  return payload.type === 'message' && payload.role === 'assistant'
}

// Response items only a model response writes. A user-role message is not
// one: Codex records harness context (AGENTS.md, environment) as user
// messages, so its presence says nothing about whether the turn's answer was
// written as response items. The person's own prompt is told apart by its
// `user.*` content kinds and stands in for the UserMessage mirror alone.
// @ref LLP 0567#dedupe [implements]: a turn's model response items decide its representation
const RAW_TURN_EVIDENCE = new Set([
  'message', 'function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output', 'reasoning',
  'web_search_call', 'image_generation_call', 'local_shell_call', 'tool_search_call', 'tool_search_output',
  'compaction', 'compaction_summary', 'context_compaction',
])

// The TurnItems a completed-only turn is projected from, each normalized to
// the response item it mirrors so one projector handles both. Tool TurnItems
// are not here: Codex persists a tool call's response items in every history
// mode, so a turn that ran a tool already has raw evidence.
/** @type {Record<string, (item: Record<string, unknown>) => Record<string, unknown>>} */
const COMPLETED_TURN_ITEMS = {
  UserMessage: item => ({ type: 'message', role: 'user', content: item.content }),
  AgentMessage: item => ({ type: 'message', role: 'assistant', content: item.content }),
  Reasoning: item => ({ type: 'reasoning', summary: item.summary_text }),
}

// Every TurnItem variant Codex defines. A type outside this list is counted
// as `other`, so the diagnostic stays bounded whatever a newer client writes.
const KNOWN_TURN_ITEMS = new Set([
  'UserMessage', 'FunctionCallOutput', 'HookPrompt', 'AgentMessage', 'Plan', 'Reasoning', 'CommandExecution',
  'DynamicToolCall', 'CollabAgentToolCall', 'SubAgentActivity', 'WebSearch', 'ImageView', 'Extension',
  'ImageGeneration', 'EnteredReviewMode', 'ExitedReviewMode', 'ContextCompaction', 'FileChange', 'McpToolCall',
])

/**
 * @ref LLP 0567#dedupe [implements]: decide mirrors by the complete turn evidence, never text
 * @param {CodexRolloutItem} item
 * @param {string} threadId
 * @param {Set<string>} rawTurns
 * @param {Set<string>} promptTurns
 * @param {Map<string, number>} [unsupported]
 * @returns {CodexRolloutItem | undefined}
 */
function normalizeCompletedItem(item, threadId, rawTurns, promptTurns, unsupported) {
  const completed = item.completed
  if (!completed) return item
  if (rawTurns.has(completed.turnId)) return undefined
  if (completed.threadId && completed.threadId !== threadId) return undefined
  const turnItemType = stringValue(item.payload.type) ?? ''
  if (turnItemType === 'UserMessage' && promptTurns.has(completed.turnId)) return undefined
  const normalize = COMPLETED_TURN_ITEMS[turnItemType]
  if (!normalize) {
    const key = KNOWN_TURN_ITEMS.has(turnItemType) ? turnItemType : 'other'
    unsupported?.set(key, (unsupported.get(key) ?? 0) + 1)
    return undefined
  }
  const payload = normalize(item.payload)
  const id = stringValue(item.payload.id)
  if (id && !/^item-\d+$/.test(id)) payload.id = id
  return { payload, turnItemType, timestampMs: item.timestampMs }
}

/**
 * Fold a session_meta payload plus the turn contexts into the normalized
 * session header. Tolerant of missing fields across Codex versions. A model or
 * sandbox that changed belongs to its messages, so the header leaves it out.
 *
 * @param {{
 *   metaPayload: Record<string, unknown>,
 *   contextCwd?: string,
 *   turnSettings?: CodexTurnSettings[],
 *   items: CodexRolloutItem[],
 *   fallbackId: string,
 * }} args
 * @returns {CodexRolloutSession}
 */
function buildSession(args) {
  const { metaPayload, contextCwd, turnSettings = [], items, fallbackId } = args
  const git = isPlainObject(metaPayload.git) ? metaPayload.git : undefined
  const settings = turnSettings[0]

  const threadId = stringValue(metaPayload.id) ?? fallbackId

  return {
    // @ref LLP 0030#decision [implements]: `session_id` is the session
    // CONTAINER, and current Codex writes it beside the thread id as
    // `session_meta.session_id`, so it is read rather than assumed absent. The
    // two coincide on a root thread (`SessionId::from(thread_id)`) and diverge
    // on a subagent one, so reading it is what makes a backfilled subagent row
    // partition with its siblings the way the live projector already does
    // (`metadata.session_id`) - and what makes `hyp session ignore` name the
    // same identifier on both paths.
    //
    // An absent field falls back to the thread, which is all a pre-field
    // rollout can support. Note this reads the raw JSONL: Codex's own
    // `SessionMetaLine` deserializer back-fills `session_id` from `id`, so a
    // struct-shaped read could never tell "legacy" from "root" apart.
    sessionId: stringValue(metaPayload.session_id) ?? threadId,
    threadId,
    startedAtMs: timestampToMs(metaPayload.timestamp),
    // `session.cwd` gates the same `.hypignore` drop the live path gates (see
    // `runCodexBackfill`'s `resolver.resolve(session.cwd)`), so it uses the
    // shared reader's `cwd` predicate rather than the plain `stringValue` the
    // rest of these fields use. `stringValue` accepts `'   '` and any relative
    // path, both of which reach `path.resolve` in the matcher and produce a
    // verdict about whatever directory `hyp backfill` was invoked from. This
    // provider cannot delegate to `readRolloutSessionMeta` (it reads the whole
    // file and folds `turn_context`), but it can share the one predicate.
    // @ref LLP 0150#usable-cwd [constrained-by]: blank-and-relative means "no
    // cwd" at every site that feeds the gate, not just the first-line reader
    cwd: firstString(sessionMetaCwd(metaPayload.cwd), contextCwd),
    gitOriginUrl: git ? redactRemoteUserinfo(firstString(stringValue(git.repository_url), stringValue(git.origin_url))) : undefined,
    gitCommit: git ? firstString(stringValue(git.commit_hash), stringValue(git.commit)) : undefined,
    gitBranch: git ? stringValue(git.branch) : undefined,
    gitDirty: git ? firstBool(boolValue(git.dirty), boolValue(git.is_dirty)) : undefined,
    sandbox: turnSettings.every(turn => turn.sandbox === settings.sandbox) ? settings?.sandbox : undefined,
    entrypoint: stringValue(metaPayload.originator),
    clientVersion: stringValue(metaPayload.cli_version),
    threadSource: stringValue(metaPayload.thread_source),
    // Subagent lineage: the parent thread that spawned this one. Lives
    // in the rollout's first `session_meta` row (mirrors the live
    // `x-codex-turn-metadata` header's `parent_thread_id`).
    parentThreadId: stringValue(metaPayload.parent_thread_id),
    model: turnSettings.every(turn => turn.model === settings.model) ? settings?.model : undefined,
    modelProvider: stringValue(metaPayload.model_provider),
    systemText: isPlainObject(metaPayload.base_instructions)
      ? stringValue(metaPayload.base_instructions.text)
      : stringValue(metaPayload.base_instructions),
    source: stringValue(metaPayload.source),
    items,
  }
}

// ---------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------

/**
 * Project one session's items into an `AiGatewayProjectedExchange`. Returns
 * `undefined` when no item carries projectable content, so empty sessions
 * are skipped instead of yielding a no-row item.
 *
 * @param {{
 *   session: CodexRolloutSession,
 *   items: CodexRolloutItem[],
 *   clientName: string,
 *   messageOffset?: number,
 *   identitySource?: string,
 * }} args
 * @returns {AiGatewayProjectedExchange | undefined}
 */
function projectedExchangeFromSession(args) {
  const { session, items, clientName } = args
  /** @type {AiGatewayProjectedMessage[]} */
  const messages = []
  let nativeIdCount = 0
  // Index in `messages` where the current turn began. A token_count marker
  // closes the turn: its usage is stamped onto that turn's LAST assistant
  // message (via the same stampUsageOnLastAssistant the live path uses), then
  // the next turn starts. Reasoning-only assistant messages are skipped as
  // stamp targets so live and backfilled rows carry usage on the same logical
  // message and dedupe to one row. @ref LLP 0035#per-turn
  let turnStartIndex = 0
  for (const item of items) {
    // A checkpoint closes the pre-compaction turn even when it is opaque.
    // Subsequent token_count can repeat the last response's usage after Codex
    // recomputes context size; it must not re-bill that response or the summary.
    if (item.payload.type === 'compacted') turnStartIndex = messages.length
    if (item.usageAttributes) {
      stampUsageOnLastAssistant(messages, item.usageAttributes, turnStartIndex)
      turnStartIndex = messages.length
      continue
    }
    const message = projectedMessageFromItem(item)
    if (!message) continue
    if (message.message_id && message.provider_type !== 'compaction') nativeIdCount += 1
    if (item.settings) {
      // @ref LLP 0654#codex [implements]: text from elsewhere goes by the strictest folder so far
      const typed = deriveIsUserInput({ ...message, user_type: session.threadSource }) === true
      const elsewhere = item.carried || (message.role !== 'assistant' && message.role !== 'tool' && !typed)
      message.cwd = elsewhere ? item.settings.strictest : item.settings.cwd
    }
    if (args.messageOffset !== undefined) message.message_index = args.messageOffset + messages.length
    messages.push(message)
  }
  if (messages.length === 0) return undefined

  // Native IDs win. Tool outcomes retain the gateway's original fallback hash
  // so adding outcome evidence cannot duplicate a previously captured result.
  const identitySource = args.identitySource ?? (nativeIdCount > 0 ? 'native' : 'gateway_fallback')
  preserveToolResultIds(messages, session.threadId ?? session.sessionId)

  const codex = codexAttributes(session, identitySource)
  // The path and the repository of the folder the chat began in stay with its messages.
  // @ref LLP 0654#codex [implements]
  if (messages.some(({ cwd }) => cwd && cwd !== session.cwd)) {
    /** @type {JsonObject} */
    const began = {}
    for (const key of ['workspace', 'git_origin_url', 'git_commit', 'has_changes']) {
      if (key in codex) began[key] = codex[key]
      delete codex[key]
    }
    for (const message of messages) {
      if (!message.cwd || message.cwd === session.cwd) message.attributes = mergeJsonObjects(message.attributes, { codex: began })
    }
  }

  /** @type {AiGatewayProjectedExchange} */
  const exchange = {
    provider: PROVIDER,
    // @ref LLP 0030#decision: the rollout id is the thread, and
    // `session_meta.session_id` is the session container when the rollout
    // carries one, so session_id (the non-null partition key) is the container
    // and conversation_id is the thread. They are the same uuid for a root
    // thread and for a rollout too old to record a container. Both columns
    // therefore mean the same thing here as on the live path, which is what
    // lets one opt-out key cover both (LLP 0066 §scope).
    session_id: session.sessionId,
    conversation_id: session.threadId,
    conversation_source: CONVERSATION_SOURCE,
    client_name: clientName,
    attributes: { codex },
    messages,
  }
  if (session.startedAtMs !== undefined) exchange.conversation_started_at = new Date(session.startedAtMs).toISOString()
  if (session.cwd) exchange.cwd = session.cwd
  if (session.gitBranch) exchange.git_branch = session.gitBranch
  // @ref LLP 0032#capture: repo identity for the graph bridge (Repo/Commit),
  // from the rollout's session_meta `git` block (commitKey rejects an
  // abbreviated sha). repo_root is intentionally NOT set from `cwd`: the rollout
  // records no verified git toplevel, and the cwd may be a repo subdir, which
  // would mis-relativize File keys. Codex File nodes keep absolute keys in V1,
  // matching the live Codex path. @ref LLP 0032#codex-repo-root
  if (session.gitOriginUrl) exchange.git_remote = session.gitOriginUrl
  if (session.gitCommit) exchange.head_sha = session.gitCommit
  if (session.clientVersion) exchange.client_version = session.clientVersion
  if (session.entrypoint) exchange.entrypoint = session.entrypoint
  if (session.threadSource) exchange.user_type = session.threadSource
  if (session.sandbox) exchange.permission_mode = session.sandbox
  if (session.threadSource !== undefined) exchange.is_sidechain = session.threadSource === 'subagent'
  if (session.parentThreadId) exchange.parent_thread_id = session.parentThreadId
  if (session.model) exchange.model = session.model
  // @ref LLP 0429#content [implements]: native base instructions are evidence; missing full tool definitions stay null
  if (session.systemText) exchange.system_text = session.systemText
  return exchange
}

/**
 * Conversation-level `attributes.codex` provenance, mirroring the keys the
 * live Codex exchange projector stamps so live and backfilled rows agree.
 * `identity_source` records whether native ids were recovered.
 *
 * @param {CodexRolloutSession} session
 * @param {string} identitySource
 * @returns {JsonObject}
 */
function codexAttributes(session, identitySource) {
  /** @type {JsonObject} */
  const attrs = { identity_source: identitySource }
  setIfString(attrs, 'session_id', session.sessionId)
  // Mirrors the live projector's `attributes.codex.thread_id`. Only emitted
  // when it is distinct information: on a root (or pre-field) rollout the
  // thread id IS the session id, and repeating it would suggest a divergence
  // the file does not record.
  if (session.threadId !== session.sessionId) setIfString(attrs, 'thread_id', session.threadId)
  setIfString(attrs, 'workspace', session.cwd)
  setIfString(attrs, 'git_origin_url', session.gitOriginUrl)
  setIfString(attrs, 'git_commit', session.gitCommit)
  setIfString(attrs, 'sandbox', session.sandbox)
  setIfString(attrs, 'originator', session.entrypoint)
  setIfString(attrs, 'thread_source', session.threadSource)
  setIfString(attrs, 'model_provider', session.modelProvider)
  setIfString(attrs, 'source', session.source)
  if (session.gitDirty !== undefined) attrs.has_changes = session.gitDirty
  return attrs
}

/**
 * Project one Codex rollout response item into a normalized gateway
 * message. Returns `undefined` for items with no projectable content
 * (blank messages, empty/encrypted reasoning, unknown item types). When the
 * item carries a native `id` it becomes `message_id` (verbatim identity);
 * otherwise identity is left to the gateway's deterministic fallback.
 *
 * @param {CodexRolloutItem} item
 * @returns {AiGatewayProjectedMessage | undefined}
 */
function projectedMessageFromItem(item) {
  const payload = item.payload
  const itemType = stringValue(payload.type)

  /** @type {AiGatewayProjectedMessage | undefined} */
  let message
  switch (itemType) {
  case 'message':
    message = compactionSummaryFromMessage(payload) ?? messageItemToProjected(payload)
    break
  case 'compacted':
    message = item.projectedMessage ?? compactedMessageFromPayload(payload)
    break
  case 'function_call':
  case 'custom_tool_call': {
    const block = toolUseBlockFromPayload(payload)
    message = block ? { role: 'assistant', content: [block] } : undefined
    break
  }
  case 'function_call_output':
  case 'custom_tool_call_output':
    message = toolResultMessageFromPayload(payload)
    break
  case 'reasoning':
    message = reasoningMessageFromPayload(payload)
    break
  default:
    return undefined
  }
  if (!message) return undefined

  const nativeId = stringValue(payload.id)
  if (nativeId) message.message_id = nativeId
  if (item.timestampMs !== undefined) message.message_created_at = new Date(item.timestampMs).toISOString()
  // The checkpoint helper recovers an id from its matching replacement item.
  // Carry the native item type as a provenance breadcrumb on the row.
  const providerType = item.turnItemType ?? itemType
  if (providerType) message.provider_type = providerType
  // @ref LLP 0026#consequences [implements]: a session that changes its model
  // or sandbox carries them per message, so no turn reads as another's
  if (item.settings?.model) message.model = item.settings.model
  if (item.settings?.sandbox) {
    message.permission_mode = item.settings.sandbox
    message.attributes = mergeJsonObjects(message.attributes, { codex: { sandbox: item.settings.sandbox } })
  }
  return message
}

/**
 * @param {Record<string, unknown>} payload
 * @returns {AiGatewayProjectedMessage | undefined}
 */
function messageItemToProjected(payload) {
  const role = stringValue(payload.role) ?? 'user'
  const content = textBlocksFromContent(payload.content)
  if (content.length === 0) return undefined
  /** @type {AiGatewayProjectedMessage} */
  const message = { role, content }
  // Message-level `attributes.codex` deep-merges with the exchange-level
  // namespace (`thread_source`, `originator`, ...) at materialization.
  const kinds = contentItemKinds(payload)
  if (kinds) message.attributes = { codex: { content_item_kinds: kinds } }
  return message
}

// ---------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------

/**
 * The usage row of a remote compaction, from its opaque checkpoint and the
 * `token_usage_record` Codex wrote for the same response just before it. A
 * normal response's record is never consumed: its `token_count` carries it.
 * A local checkpoint has plaintext and is handled by its summary instead.
 *
 * @ref LLP 0619#backfill [implements]: matched by `compaction_response_id`,
 *   so the row and the live one share an id, and a checkpoint with no record
 *   (async compaction, Codex before 2026-08-31) stays short
 *
 * @param {Record<string, unknown>} payload
 * @param {{ responseId: string, usageAttributes: JsonObject } | undefined} recorded
 * @returns {AiGatewayProjectedMessage | undefined}
 */
function compactionUsageFromCheckpoint(payload, recorded) {
  const responseId = stringValue(payload.compaction_response_id)
  if (!recorded || !responseId || recorded.responseId !== responseId) return undefined
  return compactionUsageMessage(responseId, recorded.usageAttributes)
}

/**
 * Pull a turn's normalized token usage from a `token_count` event_msg
 * payload. Reads the per-turn delta (`info.last_token_usage`), NOT the
 * cumulative session running total (`info.total_token_usage`): stamping the
 * cumulative would multiply-count when usage is summed across a conversation.
 * Returns `undefined` for any other event_msg or a usage-less payload.
 *
 * @param {Record<string, unknown>} payload
 * @returns {JsonObject | undefined}
 */
function codexUsageFromTokenCount(payload) {
  if (stringValue(payload.type) !== 'token_count') return undefined
  const info = payload.info
  if (!isPlainObject(info)) return undefined
  return codexUsageAttributes(info.last_token_usage)
}

/**
 * Normalize a Codex `last_token_usage` block into the gateway's
 * `attributes.usage` shape, matching the live Codex projector and Claude.
 *
 * @param {unknown} rawUsage
 * @returns {JsonObject | undefined}
 */
function codexUsageAttributes(rawUsage) {
  if (!isPlainObject(rawUsage)) return undefined
  // Codex `input_tokens` is gross: it includes `cached_input_tokens`
  // (@ref LLP 0035#net-input, netInputUsage).
  const usage = netInputUsage(numberValue(rawUsage.input_tokens), numberValue(rawUsage.cached_input_tokens))

  copyNumberAlias(rawUsage, usage, 'output_tokens', 'output_tokens')
  copyNumberAlias(rawUsage, usage, 'reasoning_output_tokens', 'reasoning_tokens')
  copyNumberAlias(rawUsage, usage, 'total_tokens', 'total_tokens')

  return Object.keys(usage).length === 0 ? undefined : { usage }
}

/** @param {unknown} value @returns {number | undefined} */
function timestampToMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return undefined
}

/**
 * Deterministic fallback session id from the rollout file name, e.g.
 * `rollout-2026-05-25T12-56-38-019e60b5-...-cda8.jsonl`. Falls back to the
 * whole base name so the id stays stable across reruns.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function sessionIdFromPath(filePath) {
  const base = path.basename(filePath).replace(/\.jsonl?$/, '')
  const uuid = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/.exec(base)
  return uuid ? uuid[1] : base
}

/**
 * @param {AiGatewayProjectedExchange} exchange
 * @returns {string | undefined}
 */
function readCodexIdentitySource(exchange) {
  const attributes = exchange.attributes
  if (!isPlainObject(attributes)) return undefined
  const codex = attributes.codex
  return isPlainObject(codex) ? stringValue(codex.identity_source) : undefined
}

/**
 * Built-in `active_permission_profile.id` values, mapped to the labels
 * `sandbox_policy.type` used before Codex 0.169. Inferred from the id names
 * and their doc comments; Codex has no function that maps these ids.
 */
const BUILT_IN_PROFILE_LABELS = new Map([
  [':read-only', 'read-only'],
  [':workspace', 'workspace-write'],
  [':danger-full-access', 'danger-full-access'],
])

/**
 * `permission_profile.type` values whose label does not depend on the
 * profile's file system entries. Matches Codex's own
 * `PermissionProfile::legacy_sandbox_policy_label`.
 */
const PROFILE_TYPE_LABELS = new Map([
  ['disabled', 'danger-full-access'],
  ['external', 'external-sandbox'],
])

/**
 * The title revision a Codex thread's name is captured under (#3068). Codex
 * moves `threads.updated_at` on ordinary thread activity, so it is not a
 * title revision: keyed on it, one unrenamed thread wrote thousands of
 * identical title rows. The revision is the name. A change of name seen by
 * this process (a rename, or a rename back to an earlier name) is stamped
 * with the time it was seen, so it gets its own row and the newest name wins
 * by update time; activity under an unchanged name reuses the revision and
 * the row deduplicates. A process that starts fresh begins at the bare name.
 * @ref LLP 0556#updates [implements]: for Codex a title revision is a change of name, not a new updated_at
 * @param {Map<string, { name: string, revision: string }>} revisions
 * @param {string} threadId
 * @param {{ title: string, updatedAt: string }} title
 * @returns {string}
 */
function codexTitleRevision(revisions, threadId, title) {
  const held = revisions.get(threadId)
  if (held?.name === title.title) return held.revision
  const revision = held ? `${title.title}\0${title.updatedAt}` : title.title
  revisions.set(threadId, { name: title.title, revision })
  return revision
}

/**
 * One turn's sandbox label: `sandbox_policy.type` before Codex 0.169, then the
 * same label from a built-in active profile id or the profile type, then the
 * oldest `sandbox` string. Anything else (a `managed` profile with a
 * user-defined id or none, an unknown type) is undefined, so only a label
 * `sandbox_policy.type` could also have produced reaches `permission_mode`.
 *
 * @param {Record<string, unknown>} turn a `turn_context` payload
 * @returns {string | undefined}
 */
function sandboxLabel(turn) {
  const { sandbox_policy: policy, permission_profile: profile, active_permission_profile: active } = turn
  const policyType = isPlainObject(policy) ? stringValue(policy.type) : undefined
  if (policyType) return policyType
  if (isPlainObject(profile)) {
    const label = BUILT_IN_PROFILE_LABELS.get(isPlainObject(active) ? stringValue(active.id) ?? '' : '')
      ?? PROFILE_TYPE_LABELS.get(stringValue(profile.type) ?? '')
    if (label) return label
  }
  return stringValue(turn.sandbox)
}

/** @param {string} target */
async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** @param {unknown} value @returns {boolean | undefined} */
function boolValue(value) {
  return typeof value === 'boolean' ? value : undefined
}

/** @param {Array<boolean | undefined>} values */
function firstBool(...values) {
  return values.find((value) => typeof value === 'boolean')
}
