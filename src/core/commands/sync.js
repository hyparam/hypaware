// @ts-check

import { runSyncCheck } from './sync-check.js'
import { requireConfirmation } from '../cli/confirm.js'
import { withSpinner } from '../cli/spinner.js'
import { parseCommandArgv, STRICT_SHORT_FLAGS } from '../cli/verb_codec.js'
import { Attr, getLogger } from '../observability/index.js'
import { readObservabilityEnv } from '../observability/env.js'
import { sinkInstanceConfig, sinkInstanceName } from '../registry/sinks.js'
import { serverDisplayName } from '../remote/builtin_remotes.js'
import { previewPendingRows } from '../sinks/pending.js'
import {
  SYNC_HELD_NO_DESTINATIONS_EXIT,
  SYNC_HELD_NO_DESTINATIONS_NOTICE,
  firstSyncConfirmationActor,
  releaseFirstSyncHold,
  firstSyncHoldMarkerPath,
  formatFirstSyncDeadline,
  readFirstSyncDeadline,
} from '../usage-policy/first_sync_hold.js'
import { readClientSyncEntries, readLocalOnlyEntries } from '../usage-policy/index.js'
import { groupThousands } from '../util/format_number.js'
import { escapeForDisplay } from '../util/json_util.js'

/**
 * @import { CommandRunContext } from '../../../hypaware-plugin-kernel-types.js'
 * @import { ExtendedQueryStorageService } from '../../../src/core/cache/types.js'
 * @import { ExtendedSinkHandle, ExtendedSinkRegistry } from '../../../src/core/registry/types.js'
 * @import { PendingVolume, SinkDatasetDiscovery, TickOptions, TickReport } from '../../../src/core/sinks/types.js'
 * @import { SourceHistoryReplayPreview } from '../../../hypaware-plugin-kernel-types.js'
 */

const USAGE = 'usage: hyp sync [instance] [--history <client|all>] [--yes] [--dry-run]\n       hyp sync <instance> --check --dataset ai_gateway_messages [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]\n       hyp sync <instance> --missing --dataset ai_gateway_messages [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--dry-run | --yes] [--json]'

/**
 * The `--history` value that selects every client instead of naming one. It
 * is a typed keyword, never the meaning of a missing value: an empty or
 * dropped argument must not buy the larger action.
 *
 * @ref LLP 0607#keyword [implements]: `all` is explicit; a bare or empty --history stays a usage error
 */
const HISTORY_ALL = 'all'

/** The dataset whose source partitions carry client-attributed history. */
const HISTORY_DATASET = 'ai_gateway_messages'

/**
 * `hyp sync [instance] [--history <client|all>] [--yes] [--dry-run]`
 *
 * Export every configured sink now, rather than on its cron schedule. The
 * user-facing name for the one action the driver performs; it replaced
 * `hyp sink force`, which spelled the same tick in the driver's vocabulary
 * instead of the user's.
 *
 * Two things make this more than a scheduling shortcut:
 *
 * 1. **It prints what would leave first.** The plan names every destination
 *    and how much is pending for it.
 * 2. **It is the only way to end the first-sync review window early.** While
 *    that hold is live it asks before sending (`--yes` is the scripted
 *    answer) and a confirmation clears the marker. With no hold there is
 *    nothing to ask: the schedule sends the same rows unprompted, and typing
 *    the verb is the request.
 *
 * @ref LLP 0101#no-release [implements]: supersedes "no early release" - a confirmed, attended release verb
 * @param {string[]} argv
 * @param {CommandRunContext} ctx
 * @returns {Promise<number>}
 */
export async function runSync(argv, ctx) {
  const log = getLogger('sync')
  const parsed = parseCommandArgv(
    argv,
    {
      type: 'object',
      properties: {
        instance: { type: 'string' },
        check: { type: 'boolean', default: false },
        missing: { type: 'boolean', default: false },
        dataset: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        json: { type: 'boolean', default: false },
        history: { type: 'string' },
        yes: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
      },
      positional: ['instance'],
    },
    { ...STRICT_SHORT_FLAGS, aliases: { '-y': '--yes' } }
  )
  if ('help' in parsed) {
    ctx.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!parsed.ok) {
    ctx.stderr.write(`hyp sync: ${parsed.error}\n${USAGE}\n`)
    return 2
  }
  if (parsed.params.check) {
    if (parsed.params.missing || parsed.params.history !== undefined || parsed.params.yes || parsed.params['dry-run']) {
      ctx.stderr.write('hyp sync: --check cannot be combined with upload options\n')
      return 2
    }
    return runSyncCheck(parsed.params, ctx)
  }
  if (parsed.params.missing) {
    if (parsed.params.history !== undefined) {
      ctx.stderr.write('hyp sync: --missing cannot be combined with --history\n')
      return 2
    }
    return runSyncCheck(parsed.params, ctx)
  }
  if (parsed.params.dataset !== undefined || parsed.params.from !== undefined || parsed.params.to !== undefined || parsed.params.json) {
    ctx.stderr.write('hyp sync: --dataset, --from, --to and --json require --check or --missing\n')
    return 2
  }
  const { instance, history, yes, 'dry-run': dryRun } =
    /** @type {{ instance?: string, history?: string, yes: boolean, 'dry-run': boolean }} */ (parsed.params)
  // `--history=` parses to an empty string, which is falsy: without this the
  // flag silently disappears and the run becomes an ordinary all-destination
  // sync that also ends the first-sync review window. A mistyped client name
  // must never buy the larger action.
  if (history !== undefined && history === '') {
    ctx.stderr.write(`hyp sync: --history needs a client name, or 'all'\n${USAGE}\n`)
    return 2
  }

  // Read before the handle count, not after it: whether an empty handle set is
  // worth reporting depends on whether a window is open.
  const stateDir = readObservabilityEnv(ctx.env).stateDir
  const deadline = await readFirstSyncDeadline({ stateDir })

  const allHandles = /** @type {ExtendedSinkRegistry} */ (ctx.sinks).listHandles?.() ?? []
  // The name a positional selects by, and the names the refusal offers, come
  // from the registry's record rather than off the handle, because the driver
  // this verb hands `instance` to matches on that record (`sinkInstance`
  // against `sinkInstanceName`, `src/core/sinks/driver.js`). A handle is a live
  // object its owner still holds through `ctx.sinks.get`, so reading
  // `handle.instanceName` here selects by a second key: an owner that renames
  // it gates an instance the driver would drive, offers the refusal a name the
  // driver will not match, or throws out of the filter before the driver's own
  // guarded read (issue #2066). The display lane below is keyed the same way,
  // for a reason of its own: the plan is a consent surface, so the name it
  // prints beside "what would leave" has to be the name that receives it
  // (issue #2087).
  const handles = instance ? allHandles.filter((h) => sinkInstanceName(h) === instance) : allHandles
  if (instance && handles.length === 0) {
    ctx.stderr.write(`hyp sync: no sink named '${instance}' was instantiated\n`)
    const available = allHandles.map(sinkInstanceName)
    if (available.length > 0) ctx.stderr.write(`  available: ${available.join(', ')}\n`)
    return 1
  }
  if (handles.length === 0) {
    // With no window open this really is nothing to do. While one is open it
    // is the opposite: the caller ran the one verb that ends the window early
    // and got back a success line that neither sent anything nor said the wait
    // still stands. Distinguishably, because a user who read the plan and
    // answered no also leaves the marker in place and exits 0.
    //
    // `--dry-run` is exempt, for the reason it is exempt from the held
    // refusals below: it never offered to send, so it has no success line to
    // correct, and an inspection run has to keep exiting 0 whether or not a
    // window happens to be open behind it.
    //
    // `--history` is exempt too, and for the opposite reason: a replay can
    // never end the window (`runHistorySync` refuses with 2 while the hold is
    // live), so it has no early-release success line to correct, and the
    // advice below names a different command than the one the caller ran.
    // @ref LLP 0101#no-release [implements]: a release that cannot happen says so rather than exiting 0 having sent nothing
    if (deadline !== null && !dryRun && !history) {
      ctx.stderr.write(
        `${SYNC_HELD_NO_DESTINATIONS_NOTICE}\n` +
        `  The first-sync review window stays open until ${formatFirstSyncDeadline(deadline)},\n` +
        '  and nothing leaves this machine while it has nowhere to go.\n' +
        '  Configure a destination, then run `hyp sync` again.\n'
      )
      return SYNC_HELD_NO_DESTINATIONS_EXIT
    }
    ctx.stdout.write('no sinks instantiated; nothing to do\n')
    return 0
  }

  const destinations = handles.map((handle) => describeDestination(handle))

  if (history === HISTORY_ALL) {
    return runAllHistorySync({ handles, destinations, stateDir, deadline, yes, dryRun, ctx, log })
  }
  if (history) {
    return runHistorySync({
      source: history,
      handles,
      destinations,
      stateDir,
      deadline,
      yes,
      dryRun,
      ctx,
      log,
    })
  }

  // @ref LLP 0396#combined-selection [implements]: shared setup describes uploads; the accompanying file copy is not a second user choice
  const displayedDestinations = destinations.some((d) => d.offMachine === true)
    ? destinations.filter((d) => d.offMachine !== false)
    : destinations
  const displayedInstances = new Set(displayedDestinations.map((d) => d.instance))

  // One refusal, because the hold is driver-wide (LLP 0101 #hold) while the
  // consent in front of it would not be. It comes before the plan is
  // rendered: a scoped plan is exactly the misleading artifact the refusal
  // exists to prevent, and printing "syncing now ends it early" ahead of
  // "you cannot end it this way" reads as a contradiction.
  //
  // A named instance shows a plan built from that one handle, so confirming
  // it would release every *other* destination unseen - the silent first
  // forward the hold exists to prevent. Releasing is all-or-nothing because
  // the hold is.
  //
  // `--yes` is not refused: an unscoped `hyp sync --yes` releases exactly as
  // a typed `y` does, so an agent that asked the person can act on the answer.
  //
  // `--dry-run` is exempt: it sends nothing, so showing a held machine what
  // one destination would export is information, not consent.
  // @ref LLP 0596#yes-releases [implements]: --yes is the same confirmation as a typed y, hold or no hold
  if (deadline !== null && !dryRun && instance) {
    ctx.stderr.write(
      `hyp sync: the first-sync review window is open until ${formatFirstSyncDeadline(deadline)}.\n` +
      `  Ending it is all-or-nothing: the hold covers every destination, so releasing it\n` +
      `  from a run that names only '${instance}' would forward the others unseen.\n` +
      '  Run `hyp sync` with no instance to review every destination and release,\n' +
      '  or wait for the deadline.\n'
    )
    return 2
  }

  // "How much, and how far back?" is the first question a consent prompt has to
  // answer, and it is the one the plan used to leave out: a machine with three
  // queued rows and one with a quarter of a million rendered byte-identically.
  // Counted here rather than inside `renderPlan` so the renderer stays a pure
  // function of what it prints, and so a count that fails degrades to "unknown"
  // instead of taking the whole prompt down with it.
  //
  // The count scans every pending partition and runs before this verb has
  // printed a character, so a large backlog leaves the terminal blank between
  // the keystroke and the plan. `quietWhenPlain` keeps the plan the first
  // thing a script sees: there is nobody off a TTY to reassure, and the
  // elapsed time is in the log line below.
  // @ref LLP 0101#no-release [implements]: the "prints what would leave" half, in rows rather than only in destination names
  const previewStartedAt = Date.now()
  const volumes = await withSpinner(
    {
      stdout: ctx.stdout,
      env: ctx.env,
      quietWhenPlain: true,
      label: 'Counting pending rows...',
    },
    () => previewPendingRows({
      handles: handles.filter((handle) => displayedInstances.has(sinkInstanceName(handle))),
      query: ctx.query,
      storage: /** @type {ExtendedQueryStorageService} */ (ctx.storage),
      stateRoot: stateDir,
      config: ctx.config,
    })
  )
  // The elapsed time is the point of this line as much as the counts are: the
  // preview sits between the user's keystroke and the prompt, so if `hyp sync`
  // ever feels hung again the log says whether the count was the reason.
  //
  // The counts are over the displayed destinations, so they agree with the
  // plan printed below. On a sharing machine the hidden file copy still
  // exports, so the line says how many destinations it left out rather than
  // narrowing in silence. It spends none of the elapsed time above: the count
  // is handed the displayed handles only.
  log.info('sync.pending_preview', {
    [Attr.COMPONENT]: 'cmd-sync',
    [Attr.OPERATION]: 'sync.pending_preview',
    hyp_elapsed_ms: Date.now() - previewStartedAt,
    destinations: volumes.size,
    hyp_hidden_destinations: destinations.length - displayedDestinations.length,
    hyp_pending_rows: sum(volumes, (v) => v.rows),
    hyp_withheld_rows: sum(volumes, (v) => v.withheldRows),
    hyp_exact_counts: [...volumes.values()].filter((v) => v.status === 'counted').length,
  })
  ctx.stdout.write(renderPlan({ destinations: displayedDestinations, volumes, exclusions: await readExclusions(stateDir), deadline }))

  if (dryRun) {
    ctx.stdout.write('\n[dry-run] nothing was sent\n')
    return 0
  }

  // Only the review window asks: there a yes ends the hold, so it has to be
  // somebody's answer. Without one the schedule already sends these rows
  // unprompted, and typing the verb is the request.
  if (deadline !== null) {
    const outcome = await requireConfirmation({ ctx, yes, question: 'Upload now? [Y/n] ', defaultYes: true })
    if (outcome === 'no-tty') {
      ctx.stderr.write(
        'error: refusing to sync without confirmation - pass --yes to send non-interactively\n'
      )
      return 2
    }
    if (outcome === 'declined') {
      ctx.stdout.write('sync cancelled\n')
      return 0
    }
  } else if (displayedDestinations.every((d) => {
    const volume = volumes.get(d.instance)
    return volume !== undefined && volume.status === 'counted' && volume.rows === 0
  })) {
    // The plan just said nothing is pending. Only an exact zero on every
    // listed destination counts: an unknown or partial count still sends.
    return 0
  }

  // Release before the tick, because the driver reads the marker itself and
  // would otherwise hold the very export just consented to. A failed export
  // leaves the window ended: consent was given, and the retry belongs to the
  // ordinary schedule rather than to a window that has served its purpose.
  //
  // A failed receipt commit must not read as success. The marker survives, the driver
  // holds the tick, and without this check the command would print nothing
  // further and exit 0 - the exact "opposite of the truth" output this verb
  // was written to replace.
  if (deadline !== null) {
    const actor = firstSyncConfirmationActor(ctx.env, yes)
    const cleared = await releaseFirstSyncHold({ stateDir, deadline, actor, method: yes ? 'yes-flag' : 'prompt' })
    const stillHeld = await readFirstSyncDeadline({ stateDir })
    if (!cleared || stillHeld !== null) {
      ctx.stderr.write(
        'hyp sync: could not end the review window - the hold marker could not be removed\n' +
        `  ${firstSyncHoldMarkerPath(stateDir)}\n` +
        '  Nothing was sent. Check the file\'s permissions and re-run.\n'
      )
      return 1
    }
    // The durable receipt survives the marker; telemetry carries the same
    // attribution. Neither a PTY nor --yes proves a person gave permission.
    log.info('sync.first_sync_hold_released', {
      [Attr.COMPONENT]: 'cmd-sync',
      [Attr.OPERATION]: 'sync.first_sync_hold_released',
      hyp_deadline: new Date(deadline).toISOString(),
      hyp_released_early_ms: deadline - Date.now(),
      hyp_confirmed_by: actor,
      hyp_confirmation_method: yes ? 'yes-flag' : 'prompt',
      // Unfiltered, unlike the two preview lines, which count what they
      // previewed. A scoped run was refused above, so this is every
      // destination the machine has, and clearing the marker unblocks all of
      // them, including any the plan did not print.
      destinations: destinations.length,
      off_machine_destinations: destinations.filter((d) => d.offMachine === true).length,
    })
  }

  const { createSinkDriver } = await import('../sinks/driver.js')
  const driver = createSinkDriver({
    sinkRegistry: /** @type {ExtendedSinkRegistry} */ (ctx.sinks),
    queryRegistry: ctx.query,
    storage: /** @type {ExtendedQueryStorageService} */ (ctx.storage),
    stateRoot: stateDir,
    config: ctx.config,
  })
  const progress = createSyncProgress(volumes)
  let showProgress = false
  // Counted, not a flag: destinations tick serially in instance-name order, so
  // an accompanying file copy can run between two upload targets, and a flag
  // set by the first would label that gap `Finishing` with an upload to come.
  let displayedStarts = 0
  let phaseStarted = Date.now()
  /** @type {TickOptions} */
  const tickOpts = {
    now: new Date(), force: true, source: 'manual',
    onProgress: (name, delta) => {
      if (!delta) {
        showProgress = displayedInstances.has(name)
        if (showProgress) displayedStarts += 1
        phaseStarted = Date.now()
      }
      if (showProgress) progress.update(name, delta)
    },
  }
  if (instance) tickOpts.sinkInstance = instance
  const report = await withSpinner(
    {
      stdout: ctx.stdout, env: ctx.env, label: 'Sending',
      status: () => showProgress ? progress.render()
        : `${displayedStarts >= displayedInstances.size ? 'Finishing' : 'Preparing upload'}... (${Math.floor((Date.now() - phaseStarted) / 1000)}s)`,
    },
    () => driver.tick(tickOpts)
  )

  // A hold that appeared between the check above and the tick (a concurrent
  // enrolling login) would otherwise print an empty report and exit 0.
  if (report.held) {
    ctx.stderr.write(`hyp sync: nothing was sent - the sink driver is holding every tick (${report.held})\n`)
    return 1
  }

  const described = new Map(destinations.map((d) => [d.instance, d]))
  let incomplete = false
  for (const r of report.sinks) {
    const unread = (r.datasets ?? []).filter((d) => d.discovery !== 'complete')
    if (unread.length > 0) incomplete = true
    const dest = described.get(r.instance)
    // Successful file copies are incidental to sharing. Failures, including a
    // dataset the copy could not read, still need their diagnostic and
    // continue to determine the command's exit code.
    if (displayedInstances.has(r.instance) || r.status !== 'exported') {
      ctx.stdout.write(renderResult(r, dest) + renderPrepared(r))
    }
    for (const d of unread) ctx.stderr.write(renderUnread(d, dest?.text ?? r.instance))
  }
  if (incomplete) {
    ctx.stderr.write('  Data that could not be read stays in the local cache; run `hyp sync` again to retry.\n')
  }
  return incomplete || report.sinks.some((r) => r.status === 'failed') ? 1 : 0
}

/**
 * Reuse the consent preview without rescanning the backlog. Keep only the
 * current destination's counters: sinks run sequentially, and each ETA covers
 * that destination.
 * @param {Map<string, Pick<PendingVolume, 'rows' | 'status'>>} volumes
 * @param {() => number} [now]
 */
export function createSyncProgress(volumes, now = Date.now) {
  let instance = ''
  let rows = 0
  let firstAck = 0
  let resumedRows = 0
  let wireBytes = 0
  let waitUntil = 0
  let lastAck = now()
  /** @type {TickOptions['onProgress']} */
  const update = (name, delta) => {
    if (!delta) {
      instance = name
      rows = 0
      firstAck = 0
      resumedRows = 0
      wireBytes = 0
      waitUntil = 0
      lastAck = now()
      return
    }
    // A zero-row report acknowledges nothing. `onProgress` is on the published
    // export contract and a bare `opts.onProgress()` arrives here normalized to
    // zero rows, so a sink calling it in a loop would otherwise refresh
    // `lastAck` on every pass and hold the stall warning off the line for as
    // long as the loop ran.
    if (delta.waitMs && Number.isFinite(delta.waitMs) && delta.waitMs > 0) waitUntil = now() + delta.waitMs
    if (!(delta.rows > 0)) return
    waitUntil = 0
    resumedRows += Math.min(delta.rows, delta.resumedRows ?? 0)
    wireBytes += delta.wireBytes ?? 0
    // The rate is measured from the first acknowledgement, not from the
    // destination's start. The driver announces a destination before
    // `discoverReadyPartitions` lists every dataset, flushes every pending
    // spool and re-discovers, which on a first sync - the run this line exists
    // for - is often the dominant cost and is paid once rather than per row.
    // Charging it to the rate made the first ETA, the one the user reads,
    // arbitrarily pessimistic: 60s of flush ahead of 12,000 rows at 2,000
    // rows/s reported ~88s for 3.5s of remaining work.
    if (firstAck === 0) firstAck = now()
    rows += delta.rows
    lastAck = now()
  }
  const render = () => {
    if (!instance) return 'Preparing upload...'
    const volume = volumes.get(instance)
    const total = volume?.status === 'counted' ? volume.rows : undefined
    const count = total !== undefined && total > 0 && rows <= total
      ? `${groupThousands(rows)}/${groupThousands(total)} rows (${Math.min(99, Math.floor(rows / total * 100))}%)`
      : `${groupThousands(rows)} rows ${resumedRows ? 'complete' : 'sent'}`
    const detail = `${wireBytes > 0 ? ` | ${(wireBytes / 1048576).toFixed(1)} MiB uploaded` : ''}${resumedRows > 0 ? ` | ${groupThousands(resumedRows)} resumed` : ''}`
    const prefix = `${instance}: ${count}${detail}`
    if (waitUntil > now()) return `${prefix} | retrying in ${Math.ceil((waitUntil - now()) / 1000)}s`
    // Every line that cannot quote an ETA still ticks, and what it ticks is
    // the time since anything last moved. `onProgress` is optional on the
    // export contract and half the shipped sinks never call it
    // (`@hypaware/s3`, and the table-format sink an iceberg destination
    // instantiates), so without this their whole export renders one frozen
    // line - worse than the elapsed seconds it replaced, and the exact "this
    // has hung" reading the spinner exists to prevent. Measuring the gap from
    // the last acknowledgement rather than from the destination's start costs
    // those sinks nothing (`lastAck` begins at the destination's start) and is
    // the only reading that answers the question a waiting line raises: a
    // destination that transferred healthily for 100s and has then been quiet
    // for 20 otherwise reads `waiting for progress (120s)`, six times the gap.
    const waited = Math.floor((now() - lastAck) / 1000)
    if (rows === 0) return `${prefix} | waiting for progress (${waited}s) | ETA unavailable`
    // Ahead of the stall check, because a finalize is a stall: the last chunk
    // is acknowledged and the export is committing, so no further
    // acknowledgement is coming and a long one would otherwise flip a finished
    // transfer to "99% | waiting for progress" - the one reading that is both
    // alarming and wrong.
    if (rows === total) return `${instance}: ${groupThousands(rows)} rows ${resumedRows ? 'complete' : 'sent'}${detail} | finalizing... (${waited}s)`
    if (now() - lastAck >= 15_000) return `${prefix} | waiting for progress (${waited}s) | ETA unavailable`
    const seconds = Math.max(1, (now() - firstAck) / 1000)
    const rate = (rows - resumedRows) / seconds
    if (rate <= 0) return `${prefix} | ETA unavailable`
    if (total === undefined || rows > total) return `${prefix} | ETA unavailable`
    const remaining = Math.max(1, Math.ceil((total - rows) / rate))
    const eta = remaining < 60 ? `${remaining}s` : `${Math.ceil(remaining / 60)}m`
    return `${prefix} | ETA ~${eta}`
  }
  return { update, render }
}

/**
 * Preview and execute the explicit retained-history mode. It is separate from
 * the ordinary driver tick: the incremental cursor stays untouched and only
 * sinks that prove a replay-safe implementation participate.
 *
 * @ref LLP 0345#command [implements]: a separately confirmed `hyp sync --history <client>` path
 * @ref LLP 0345#sink-capability [implements]: use only sinks that expose both preview and execution
 * @param {{
 *   source: string,
 *   handles: ExtendedSinkHandle[],
 *   destinations: { instance: string, text: string, offMachine: boolean | null }[],
 *   stateDir: string,
 *   deadline: number | null,
 *   yes: boolean,
 *   dryRun: boolean,
 *   ctx: CommandRunContext,
 *   log: ReturnType<typeof getLogger>,
 * }} args
 * @returns {Promise<number>}
 */
async function runHistorySync({ source, handles, destinations, stateDir, deadline, yes, dryRun, ctx, log }) {
  let clientEntries
  try {
    clientEntries = (await readClientSyncEntries({ stateDir })) ?? []
  } catch (err) {
    ctx.stderr.write(`hyp sync --history: cannot verify client policy (${err instanceof Error ? err.message : String(err)})\n`)
    return 1
  }
  if (clientEntries.some((entry) => entry.source === source)) {
    ctx.stderr.write(
      `hyp sync --history: '${source}' is still local-only; nothing was sent\n` +
      `  First run: hyp privacy client ${source} sync\n`
    )
    return 1
  }

  if (deadline !== null && !dryRun) {
    ctx.stderr.write(
      `hyp sync --history: the first-sync review window is open until ${formatFirstSyncDeadline(deadline)}.\n` +
      '  Historical replay cannot bypass or clear that hold. Run `hyp sync` first,\n' +
      '  then repeat this command.\n'
    )
    return 2
  }

  const capable = handles.filter((handle) => (
    typeof handle.sink.previewSourceHistory === 'function' &&
    typeof handle.sink.replaySourceHistory === 'function'
  ))
  if (capable.length === 0) {
    ctx.stderr.write('hyp sync --history: no configured destination supports client-history replay\n')
    return 1
  }

  const previewStartedAt = Date.now()
  const previews = await previewHistory({ source, capable, ctx })
  if (!previews) return 1

  // The preview is a full scan of the client's retained history, once per
  // capable destination, and it sits between the keystroke and the prompt.
  // Same reason the ordinary plan logs its own elapsed time: if this ever
  // feels hung, the log should say whether the count was why.
  //
  // The counts are over the capable destinations only, since they are what the
  // rows and the elapsed time cover, so the line also says how many it left out
  // rather than narrowing in silence.
  const previewRows = [...previews.values()]
  // `max`, not `sum`: every capable destination replays the same retained
  // history, so adding their counts would quote double the rows a two-sink
  // machine actually replays.
  const totalRows = previewRows.reduce((most, preview) => Math.max(most, preview.rows), 0)
  const totalWithheld = previewRows.reduce((most, preview) => Math.max(most, preview.withheldRows), 0)
  log.info('sync.history_preview', {
    [Attr.COMPONENT]: 'cmd-sync',
    [Attr.OPERATION]: 'sync.history_preview',
    hyp_elapsed_ms: Date.now() - previewStartedAt,
    hyp_sink_source: source,
    destinations: previews.size,
    hyp_unsupported_destinations: destinations.length - previews.size,
    hyp_pending_rows: totalRows,
    hyp_withheld_rows: totalWithheld,
  })

  const capableNames = new Set(capable.map(sinkInstanceName))
  const selectedDestinations = destinations.filter((destination) => capableNames.has(destination.instance))
  const unsupported = destinations.filter((destination) => !capableNames.has(destination.instance))
  ctx.stdout.write(renderHistoryPlan({ source, destinations: selectedDestinations, previews, unsupported }))

  // A zero-row replay is a success (LLP 0345 #scope), but reporting it as
  // `exported (rows=0)` after a confirmation prompt reads as "your history
  // was contributed" to someone who ran this to contribute history. The
  // usual cause is a name that is not the one on the rows: `--history` matches
  // `client_name`, which is not always the picker id (claude-desktop's rows
  // are stamped `claude`). Say that instead of prompting for nothing.
  if (totalRows === 0) {
    ctx.stdout.write(`\nno retained history is attributed to '${source}'; nothing to replay\n`)
    // Zero eligible rows beside a non-zero withheld count is a different
    // diagnosis: rows were found and privacy policy held them back. Sending that
    // user to check `client_name` spellings points at the wrong thing. The
    // preview cannot narrow it further, because a dropped entry carries no row
    // and so no `client_name` to attribute the withholding to.
    if (totalWithheld > 0) {
      ctx.stdout.write(
        '  Retained rows were found and withheld by privacy policy (above); a dropped\n' +
        '  row carries no client_name, so this cannot say whether they were this\n' +
        "  client's. Check `hyp privacy list` before assuming the name is wrong.\n"
      )
    }
    ctx.stdout.write(
      '  --history matches the client_name on the rows, which is not always the\n' +
      '  client id: run `hyp query sql "select distinct client_name from ai_gateway_messages"`\n' +
      '  to see the names this machine actually recorded.\n'
    )
    return 0
  }

  if (dryRun) {
    ctx.stdout.write('\n[dry-run] nothing was sent\n')
    return 0
  }

  const outcome = await requireConfirmation({
    ctx,
    yes,
    question: `Replay ${plural(totalRows, 'retained row')} for '${source}' now? [Y/n] `,
    defaultYes: true,
  })
  if (outcome === 'no-tty') {
    ctx.stderr.write('error: refusing to replay history without confirmation - pass --yes to send non-interactively\n')
    return 2
  }
  if (outcome === 'declined') {
    ctx.stdout.write('historical sync cancelled\n')
    return 0
  }

  return (await replayHistory({ source, capable, previews, ctx })) ? 1 : 0
}

/**
 * Count one client's retained history on every capable destination. Returns
 * `null` once a destination's count has failed and been reported, so no
 * caller can prompt on a partial plan.
 *
 * @param {{ source: string, capable: ExtendedSinkHandle[], ctx: CommandRunContext }} args
 * @returns {Promise<Map<string, SourceHistoryReplayPreview> | null>}
 */
async function previewHistory({ source, capable, ctx }) {
  /** @type {Map<string, SourceHistoryReplayPreview>} */
  const previews = new Map()
  for (const handle of capable) {
    const instance = sinkInstanceName(handle)
    try {
      // A full scan of the client's retained history, once per destination,
      // and like the ordinary plan's count it runs before anything is on
      // screen. Quiet off a TTY for the same reason.
      const preview = await withSpinner(
        {
          stdout: ctx.stdout,
          env: ctx.env,
          quietWhenPlain: true,
          label: `Counting retained '${source}' history on ${instance}...`,
        },
        async () => handle.sink.previewSourceHistory?.({ source })
      )
      if (!preview) throw new Error('history preview became unavailable')
      previews.set(instance, preview)
    } catch (err) {
      ctx.stderr.write(
        `hyp sync --history: could not preview '${instance}' (${err instanceof Error ? err.message : String(err)})\n` +
        '  Nothing was sent.\n'
      )
      return null
    }
  }
  return previews
}

/**
 * Replay one client's retained history to every capable destination and
 * print one result line per destination. `tag` names the client on that line
 * when a run covers more than one.
 *
 * @param {{
 *   source: string,
 *   capable: ExtendedSinkHandle[],
 *   previews: Map<string, SourceHistoryReplayPreview>,
 *   ctx: CommandRunContext,
 *   tag?: string,
 * }} args
 * @returns {Promise<boolean>} whether any destination failed
 */
async function replayHistory({ source, capable, previews, ctx, tag = '' }) {
  const progress = createSyncProgress(new Map([...previews].map(([name, preview]) => [name, { rows: preview.rows, status: 'counted' }])))
  let failed = false
  for (const handle of capable) {
    const instance = sinkInstanceName(handle)
    let result
    progress.update(instance)
    try {
      result = await withSpinner(
        { status: progress.render, stdout: ctx.stdout, env: ctx.env, label: `Replaying '${source}' history to ${instance}...` },
        async () => handle.sink.replaySourceHistory?.({ source, onProgress: (delta) => progress.update(instance, delta) })
      )
    } catch (err) {
      failed = true
      ctx.stdout.write(
        `${instance}${tag}: failed (${err instanceof Error ? err.message : String(err)})\n`
      )
      continue
    }
    if (!result) {
      failed = true
      ctx.stdout.write(`${instance}${tag}: failed (history replay became unavailable)\n`)
      continue
    }
    ctx.stdout.write(
      `${instance}${tag}: ${result.status} (rows=${result.rowsReplayed}, bytes=${result.bytesWritten}${
        result.error ? `, error=${result.error}` : ''
      })\n`
    )
    if (result.status === 'failed') failed = true
  }
  return failed
}

/**
 * The clients this machine has retained AI-gateway history for: the `source`
 * of each partition, which is the same attribution a single-client replay
 * selects by. Listing partitions reads directory names, never rows.
 *
 * @ref LLP 0607#clients [implements]: `all` covers the clients the retained partitions name
 * @param {CommandRunContext} ctx
 * @returns {Promise<string[]>}
 */
async function retainedHistoryClients(ctx) {
  const dataset = ctx.query.getDataset(HISTORY_DATASET)
  if (!dataset || typeof dataset.discoverPartitions !== 'function') return []
  const storage = /** @type {ExtendedQueryStorageService} */ (ctx.storage)
  const partitions = await dataset.discoverPartitions({
    config: ctx.config,
    cacheDir: storage.cacheRoot,
    scope: { limit: 1_000_000 },
  })
  /** @type {Set<string>} */
  const sources = new Set()
  for (const partition of partitions ?? []) {
    const source = partition.partition?.source
    if (typeof source === 'string' && source.length > 0) sources.add(source)
  }
  return [...sources].sort()
}

/**
 * `hyp sync --history all`: one plan and one confirmation covering every
 * client with retained history, then the same per-client replay the named
 * form runs. A client that is still `local-only` is skipped and named rather
 * than refused, so one opted-out client does not block the rest.
 *
 * @ref LLP 0607#command [implements]: an explicit `all` keyword replays every syncing client under one consent
 * @param {{
 *   handles: ExtendedSinkHandle[],
 *   destinations: { instance: string, text: string, offMachine: boolean | null }[],
 *   stateDir: string,
 *   deadline: number | null,
 *   yes: boolean,
 *   dryRun: boolean,
 *   ctx: CommandRunContext,
 *   log: ReturnType<typeof getLogger>,
 * }} args
 * @returns {Promise<number>}
 */
async function runAllHistorySync({ handles, destinations, stateDir, deadline, yes, dryRun, ctx, log }) {
  let clientEntries
  try {
    clientEntries = (await readClientSyncEntries({ stateDir })) ?? []
  } catch (err) {
    ctx.stderr.write(`hyp sync --history: cannot verify client policy (${err instanceof Error ? err.message : String(err)})\n`)
    return 1
  }

  if (deadline !== null && !dryRun) {
    ctx.stderr.write(
      `hyp sync --history: the first-sync review window is open until ${formatFirstSyncDeadline(deadline)}.\n` +
      '  Historical replay cannot bypass or clear that hold. Run `hyp sync` first,\n' +
      '  then repeat this command.\n'
    )
    return 2
  }

  const capable = handles.filter((handle) => (
    typeof handle.sink.previewSourceHistory === 'function' &&
    typeof handle.sink.replaySourceHistory === 'function'
  ))
  if (capable.length === 0) {
    ctx.stderr.write('hyp sync --history: no configured destination supports client-history replay\n')
    return 1
  }

  let sources
  try {
    sources = await retainedHistoryClients(ctx)
  } catch (err) {
    ctx.stderr.write(
      `hyp sync --history: could not list the recorded clients (${err instanceof Error ? err.message : String(err)})\n` +
      '  Nothing was sent.\n'
    )
    return 1
  }
  const localOnly = new Set(clientEntries.map((entry) => entry.source))
  const skipped = sources.filter((source) => localOnly.has(source))

  const previewStartedAt = Date.now()
  /** @type {{ source: string, previews: Map<string, SourceHistoryReplayPreview>, rows: number }[]} */
  const clients = []
  let totalRows = 0
  let totalWithheld = 0
  for (const source of sources) {
    if (localOnly.has(source)) continue
    const previews = await previewHistory({ source, capable, ctx })
    if (!previews) return 1
    // `max` across destinations for the same reason as the named form: every
    // capable destination replays the same retained rows.
    const counts = [...previews.values()]
    const rows = counts.reduce((most, preview) => Math.max(most, preview.rows), 0)
    totalWithheld += counts.reduce((most, preview) => Math.max(most, preview.withheldRows), 0)
    totalRows += rows
    if (rows > 0) clients.push({ source, previews, rows })
  }
  log.info('sync.history_preview', {
    [Attr.COMPONENT]: 'cmd-sync',
    [Attr.OPERATION]: 'sync.history_preview',
    hyp_elapsed_ms: Date.now() - previewStartedAt,
    hyp_sink_source: HISTORY_ALL,
    clients: clients.length,
    destinations: capable.length,
    hyp_unsupported_destinations: destinations.length - capable.length,
    hyp_pending_rows: totalRows,
    hyp_withheld_rows: totalWithheld,
  })

  const capableNames = new Set(capable.map(sinkInstanceName))
  ctx.stdout.write(renderAllHistoryPlan({
    destinations: destinations.filter((destination) => capableNames.has(destination.instance)),
    unsupported: destinations.filter((destination) => !capableNames.has(destination.instance)),
    orgs: replayOrganizations(capable),
    clients,
    skipped,
    totalWithheld,
  }))

  if (clients.length === 0) {
    ctx.stdout.write('\nno retained client history is eligible; nothing to replay\n')
    return 0
  }
  if (dryRun) {
    ctx.stdout.write('\n[dry-run] nothing was sent\n')
    return 0
  }

  const outcome = await requireConfirmation({
    ctx,
    yes,
    question: `Replay ${plural(totalRows, 'retained row')} for ${plural(clients.length, 'client')} now? [Y/n] `,
    defaultYes: true,
  })
  if (outcome === 'no-tty') {
    ctx.stderr.write('error: refusing to replay history without confirmation - pass --yes to send non-interactively\n')
    return 2
  }
  if (outcome === 'declined') {
    ctx.stdout.write('historical sync cancelled\n')
    return 0
  }

  // A failed client does not stop the rest: each replay is independent and
  // row-idempotent on the server, so rerunning the command repairs it.
  let failed = false
  for (const { source, previews } of clients) {
    if (await replayHistory({ source, capable, previews, ctx, tag: ` '${source}'` })) failed = true
  }
  return failed ? 1 : 0
}

/**
 * The organization each replay destination names, keyed by instance. A sink
 * that cannot say, answers something other than a non-empty string, or throws
 * is `undefined`: the plan then reads `org unknown` and still reaches the
 * prompt. One in-memory read per destination, before the confirmation.
 *
 * @ref LLP 0607#org-in-plan [implements]: an unknown org is stated, never fatal
 * @param {ExtendedSinkHandle[]} capable
 * @returns {Map<string, string | undefined>}
 */
function replayOrganizations(capable) {
  /** @type {Map<string, string | undefined>} */
  const orgs = new Map()
  for (const handle of capable) {
    let org
    try {
      const answer = handle.sink.replayOrganization?.()
      if (typeof answer === 'string' && answer.length > 0) org = answer
    } catch {
      org = undefined
    }
    orgs.set(sinkInstanceName(handle), org)
  }
  return orgs
}

/**
 * @param {{
 *   destinations: { instance: string, text: string, offMachine: boolean | null }[],
 *   unsupported: { instance: string, text: string }[],
 *   orgs: Map<string, string | undefined>,
 *   clients: { source: string, rows: number }[],
 *   skipped: string[],
 *   totalWithheld: number,
 * }} args
 */
function renderAllHistoryPlan({ destinations, unsupported, orgs, clients, skipped, totalWithheld }) {
  const lines = ['hyp sync: retained history for all clients\n', '\n']
  const width = Math.max(...destinations.map((destination) => destination.instance.length))
  for (const destination of destinations) {
    // The org comes off a credential, so it is escaped like the client names.
    const note = destination.offMachine === true
      ? `  (org ${escapeForDisplay(orgs.get(destination.instance) ?? 'unknown')}, leaves this machine)`
      : destination.offMachine === false
        ? '  (stays on this machine)'
        : ''
    lines.push(`  ${destination.instance.padEnd(width)}  ${destination.text}${note}\n`)
  }
  if (clients.length > 0) {
    lines.push('\n')
    // Client names come off recorded rows, so they are escaped like any other
    // plugin-supplied text on this consent surface.
    const names = clients.map((client) => escapeForDisplay(client.source))
    const nameWidth = Math.max(...names.map((name) => name.length))
    clients.forEach((client, i) => {
      lines.push(`  ${names[i].padEnd(nameWidth)}  ${plural(client.rows, 'row')} retained and eligible\n`)
    })
  }
  if (totalWithheld > 0) {
    lines.push(`\n  ${plural(totalWithheld, 'row')} withheld by privacy policy (not sent)\n`)
  }
  if (skipped.length > 0) {
    lines.push(`\n  skipped (still local-only): ${skipped.map((source) => escapeForDisplay(source)).join(' · ')}\n`)
  }
  if (unsupported.length > 0) {
    lines.push(`\n  not replayed (destination does not support history): ${unsupported.map((d) => d.instance).join(' · ')}\n`)
  }
  return lines.join('')
}

/**
 * @param {{
 *   source: string,
 *   destinations: { instance: string, text: string, offMachine: boolean | null }[],
 *   previews: Map<string, SourceHistoryReplayPreview>,
 *   unsupported: { instance: string, text: string }[],
 * }} args
 */
function renderHistoryPlan({ source, destinations, previews, unsupported }) {
  const width = Math.max(...destinations.map((destination) => destination.instance.length))
  const lines = [`hyp sync: retained '${source}' history\n`, '\n']
  for (const destination of destinations) {
    const preview = /** @type {SourceHistoryReplayPreview} */ (previews.get(destination.instance))
    const note = destination.offMachine === true
      ? '  (leaves this machine)'
      : destination.offMachine === false
        ? '  (stays on this machine)'
        : ''
    lines.push(`  ${destination.instance.padEnd(width)}  ${destination.text}${note}\n`)
    lines.push(`  ${' '.repeat(width)}  ${plural(preview.rows, 'row')} retained and eligible\n`)
    if (preview.withheldRows > 0) {
      // "privacy policy", not "directory policy": the export seam drops a row
      // for a local-only directory, a client opt-out, or the LLP 0192
      // unattributed rule, and a dropped entry carries no row, so the preview
      // cannot tell the three apart. Naming only one of them in a consent
      // prompt would misreport why the rest stayed here.
      lines.push(`  ${' '.repeat(width)}  ${plural(preview.withheldRows, 'row')} withheld by privacy policy (not sent)\n`)
    }
  }
  if (unsupported.length > 0) {
    lines.push(`\n  not replayed (destination does not support history): ${unsupported.map((d) => d.instance).join(' · ')}\n`)
  }
  return lines.join('')
}

/**
 * Where a sink writes, and whether that is off this machine.
 *
 * The driver deliberately has no notion of which sinks leave the host
 * ([LLP 0101 #hold](../../../llp/0101-first-sync-review-window.decision.md#hold)
 * holds all of them for exactly that reason), so this reads the instance's
 * own config rather than inventing a registration concept for one prompt.
 * An `http(s)` destination is off-machine on the evidence of the URL; a
 * filesystem path is on-machine on the evidence of the path. Anything else
 * reports `null`, and a `null` is the one a sharing plan keeps: the filter
 * drops what it knows stays here, never what it could not place. A
 * confirmation prompt that guesses is worse than one that admits the gap.
 *
 * A server is named, never spelled as a URL. R1a binds the enrolling login's
 * surfaces by its own text, but its reason is about terminals, not about
 * which command printed the line: any `https://` run autolinks with no way
 * to opt out, and the server root answers `{"error":"unknown_path"}` in a
 * browser. This prompt appears at the same moment in onboarding and would
 * collect the same dead-link click. The hosted default reads as "HypAware
 * Cloud" and any other server as its host, which says which server it is
 * without a lookup and is still not a URL a terminal will linkify
 * (LLP 0437 #server-name).
 *
 * The name is the registry's key, because it is the one field of the row that
 * is not description: the plan is read as "these destinations will receive
 * data", and what receives data is what the driver matches, which is that
 * record (`sinkInstance` against `sinkInstanceName`,
 * `src/core/sinks/driver.js`). Off the live `handle.instanceName` the row was
 * named by a second key its owner can move: a non-string accessor ended the
 * command at `dest.instance.padEnd` before the plan printed, and a lying one
 * printed a name no receipt line and no `hyp sync <name>` answers to
 * (issue #2087). No placeholder guards an empty name: these handles all come
 * from `listHandles()`, whose keys are the non-empty strings `instantiate`
 * validated and recorded beside the handle.
 *
 * The config is the registry's record too, and for a harder reason than the
 * name: `offMachine` does not merely label a row, it decides whether the row
 * is printed at all. Off the live `handle.config`, an owner claiming a local
 * `dir` for an instance configured with a remote `url` reported
 * `offMachine: false`, and `displayedDestinations` drops exactly those rows
 * as soon as any destination is genuinely off-machine - so the destination
 * left the plan, the counts, the progress display and the receipts while the
 * driver kept exporting to it, exit 0 (issue #2095). `handle.plugin` in the
 * last line is still a live read, in the separate unguarded-read class
 * issue #2059 tracks.
 *
 * Both reads are own-property reads because none of the objects they run on
 * is proof against `Object.prototype`: the record is a plain `{ ...config }`
 * and the answer for a handle this module did not build is `handle.config`
 * or `{}`. A plugin setting `Object.prototype.dir` turned every destination
 * carrying neither key into `offMachine: false` and the filter dropped it,
 * the same disappearance (issue #2098), and that class is populated:
 * `@hypaware/s3` configures an instance on `bucket`/`region`. Guarding the
 * reads rather than the record is what reaches the fallback path as well.
 *
 * @ref LLP 0100#requirements [constrained-by]: R1a's reason - name the server, never its URL - applied to the consent prompt R1a's text does not reach
 * @param {ExtendedSinkHandle} handle
 * @returns {{ instance: string, text: string, offMachine: boolean | null }}
 */
function describeDestination(handle) {
  const instance = sinkInstanceName(handle)
  const config = /** @type {Record<string, unknown>} */ (sinkInstanceConfig(handle))
  const url = Object.hasOwn(config, 'url') ? config.url : undefined
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    return { instance, text: serverDisplayName(url), offMachine: true }
  }
  const dir = Object.hasOwn(config, 'dir') ? config.dir : undefined
  if (typeof dir === 'string' && dir.length > 0) {
    return { instance, text: dir, offMachine: false }
  }
  return { instance, text: handle.plugin ?? 'unknown destination', offMachine: null }
}

/**
 * Count the directories the machine-local policy lists withhold, so the
 * prompt can state what is *not* going as well as what is.
 *
 * An unreadable list is reported, never swallowed and never fatal: the query
 * seam (not this summary) is what actually withholds those rows, so a failed
 * read changes what the user is told, not what ships.
 *
 * @param {string} stateDir
 * @returns {Promise<{ localOnly: number, ignore: number, clientLocalOnly: string[] } | { error: string }>}
 */
async function readExclusions(stateDir) {
  try {
    const entries = await readLocalOnlyEntries({ stateDir })
    // The per-client opt-out store (LLP 0188 #never-silent): clients kept
    // local-only are named, not counted - the list is short and "openclaw"
    // tells the user something "1 client" does not.
    const clientEntries = (await readClientSyncEntries({ stateDir })) ?? []
    return {
      localOnly: entries.filter((e) => e.class === 'local-only').length,
      ignore: entries.filter((e) => e.class === 'ignore').length,
      clientLocalOnly: clientEntries.map((e) => e.source).sort(),
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * The pre-confirmation summary: every destination it is given, named, with
 * **how much** would leave through it, how far back that reaches, and the
 * exclusions that will not travel. On a sharing run the caller hands it the
 * upload targets only (see `displayedDestinations`), so "every destination"
 * is the caller's decision, not this renderer's.
 * "Are you sure?" with nothing to be sure *about* is a
 * keystroke, not a decision, and a size-free plan was exactly that: identical
 * on a machine with three queued rows and one with a quarter of a million.
 *
 * @param {{
 *   destinations: { instance: string, text: string, offMachine: boolean | null }[],
 *   volumes?: Map<string, PendingVolume>,
 *   exclusions: { localOnly: number, ignore: number, clientLocalOnly?: string[] } | { error: string },
 *   deadline?: number | null,
 * }} args
 * @returns {string}
 */
function renderPlan({ destinations, volumes, exclusions, deadline = null }) {
  const lines = []
  for (const dest of destinations) {
    const volume = volumes?.get(dest.instance)
    // The hold is driver-wide, so its deadline applies to every off-machine
    // destination on the plan; a local copy was never held.
    const automatic = deadline !== null && dest.offMachine === true
      ? ` (automatic by ${formatFirstSyncDeadline(deadline)})`
      : ''
    lines.push(`${renderVolume(volume, dest, automatic)}\n`)
    if (volume && volume.withheldRows > 0) {
      const floor = volume.status === 'partial' ? 'at least ' : ''
      lines.push(`  ${floor}${plural(volume.withheldRows, 'row')} withheld by policy (not sent)\n`)
    }
  }
  if ('error' in exclusions) {
    lines.push(`Could not read the exclusions (${exclusions.error}); they still apply, but cannot be summarized here.\n`)
  } else {
    const excluded = []
    if (exclusions.localOnly > 0 || exclusions.ignore > 0) {
      excluded.push(plural(exclusions.localOnly + exclusions.ignore, 'directory', 'directories'))
    }
    const clientLocalOnly = exclusions.clientLocalOnly ?? []
    if (clientLocalOnly.length > 0) excluded.push(clientLocalOnly.join(', '))
    if (excluded.length > 0) lines.push(`Excluded: ${excluded.join('; ')}\n`)
  }
  // The one prompt where the user has never sent anything: say how to
  // exclude things first, so the answer is not only yes or no.
  // @ref LLP 0100#requirements [implements]: R2's review window ends by deadline or by informed consent; R1's review hint rides here on the wizard path
  if (deadline !== null) {
    lines.push('To exclude anything first, use `hyp privacy` or the `/hypaware-privacy` skill.\n')
  }
  return lines.join('')
}

/**
 * The plan's line for one destination: what would go, how far back it
 * reaches, and where, with `suffix` (the hold's deadline) before the period.
 * The withheld tally is its own line under it (`renderPlan`), because
 * folding it into the pending count would overstate the egress and dropping
 * it is how a machine that withholds everything looks like one that
 * withholds nothing (#958).
 *
 * Two rules about not misleading the person at the prompt:
 *
 * - **A floor says so.** A truncated count renders "at least N", never N,
 *   and `renderPlan` marks the withheld tally the same way, since it came
 *   off the same short scan.
 * - **An unknown count says unknown.** Rendering it as "nothing pending" would
 *   be a false all-clear on a consent surface, which is worse than a gap.
 *
 * @param {PendingVolume | undefined} volume
 * @param {{ text: string, offMachine: boolean | null }} dest
 * @param {string} [suffix]
 * @returns {string}
 */
function renderVolume(volume, dest, suffix = '') {
  const verb = dest.offMachine === true ? 'upload' : 'export'
  if (!volume) return `Ready to ${verb} to ${dest.text}${suffix}.`
  if (volume.status === 'unknown') {
    return `Ready to ${verb} to ${dest.text} (pending volume unknown${volume.reason ? `: ${volume.reason}` : ''})${suffix}.`
  }
  // The suffix stays on an empty count too: a yes still ends the hold, so the
  // deadline it ends must be said whatever is pending right now.
  if (volume.rows === 0 && volume.status === 'counted') return `Nothing pending for ${dest.text}${suffix}.`
  if (volume.rows === 0) {
    // A floor of zero is not a floor. "at least 0 rows" reads as a bug on
    // the one line somebody is deciding from, and it is reachable: a
    // destination whose whole pending range is withheld, counted short.
    return `Ready to ${verb} to ${dest.text} (pending volume not fully counted${volume.reason ? `: ${volume.reason}` : ''})${suffix}.`
  }
  const floor = volume.status === 'partial' ? 'at least ' : ''
  return `Ready to ${verb} ${floor}${plural(volume.rows, 'row')}${renderResume(volume.resume)} to ${dest.text}${suffix}.`
}

/**
 * One line per destination the tick reached: what went where, in the plan's
 * words, or the failure and its error. No row count: the plan's count was
 * taken before the prompt, the tick sends whatever is pending when it runs,
 * and the tick report does not say how many rows that was.
 *
 * @param {TickReport['sinks'][number]} r
 * @param {{ text: string, offMachine: boolean | null } | undefined} dest
 * @returns {string}
 */
function renderResult(r, dest) {
  const where = dest?.text ?? r.instance
  if (r.status === 'failed') {
    return `Could not send to ${where}: ${r.error ?? 'no reason given; see `hyp status`'}\n`
  }
  // A destination that read no dataset at all sent nothing, and saying so
  // with a check mark would be a confident zero-work success.
  if (r.datasets?.length && r.datasets.every((d) => d.discovery === 'failed')) {
    return `Nothing sent to ${where}: no dataset could be read\n`
  }
  const verb = dest?.offMachine === true ? 'uploaded' : 'exported'
  if (r.status === 'partial') {
    return `Partly ${verb} to ${where}${r.error ? ` (${r.error})` : ''}; the rest goes on the next sync\n`
  }
  return `✓ ${verb.charAt(0).toUpperCase()}${verb.slice(1)} to ${where}\n`
}

/**
 * The partitions discovery handed this destination, per dataset, under its
 * result line. Empty datasets are left out; a partly read one says so.
 *
 * @param {TickReport['sinks'][number]} r
 * @returns {string}
 */
function renderPrepared(r) {
  return (r.datasets ?? [])
    .filter((d) => d.partitions > 0)
    .map((d) => `  ${escapeForDisplay(d.dataset)}: ${plural(d.partitions, 'partition')}${d.discovery === 'partial' ? ' (incomplete)' : ''}\n`)
    .join('')
}

/**
 * One dataset this destination's discovery could not fully read. The cause
 * is plugin-owned and stays in the `sink.discover_partitions_failed` log.
 * The dataset name is plugin-registered too, so it is escaped for display.
 *
 * @param {SinkDatasetDiscovery} d
 * @param {string} where
 * @returns {string}
 */
function renderUnread(d, where) {
  return d.discovery === 'failed'
    ? `warning: could not read ${escapeForDisplay(d.dataset)} for ${where}; this sync left it out\n`
    : `warning: read only part of ${escapeForDisplay(d.dataset)} for ${where}; this sync did not cover all of it\n`
}

/**
 * The "covering what period" half. `beginning` is the loudest of the three:
 * nothing has ever been exported to this destination, so the range is the
 * machine's whole captured history.
 *
 * @param {PendingVolume['resume']} resume
 * @returns {string}
 */
function renderResume(resume) {
  if (resume.kind === 'beginning') return ' (the full history)'
  if (resume.kind === 'since') return ` (captured since ${formatResumeInstant(resume.at)})`
  return ''
}

/**
 * Minute-precision UTC, the resolution a person reads a resume point at.
 *
 * @param {string} iso
 * @returns {string}
 */
function formatResumeInstant(iso) {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return `${new Date(ms).toISOString().slice(0, 16)}Z`
}

/**
 * @param {number} n
 * @param {string} singular
 * @param {string} [pluralForm]
 * @returns {string}
 */
function plural(n, singular, pluralForm = `${singular}s`) {
  return `${formatCount(n)} ${n === 1 ? singular : pluralForm}`
}

/**
 * @param {Map<string, PendingVolume>} volumes
 * @param {(volume: PendingVolume) => number} pick
 * @returns {number}
 */
function sum(volumes, pick) {
  let total = 0
  for (const volume of volumes.values()) total += pick(volume)
  return total
}

/**
 * Thousands-grouped without a locale: a row count is the number this prompt
 * turns on, and it must not render as `236.650` on one machine and `236,650`
 * on another. Pinning `en-US` rendered the same string, but left that property
 * one deleted argument away from being false, and testable only by moving the
 * ambient locale out from under the running process. {@link groupThousands}
 * makes it true of the code instead (#1121).
 *
 * @param {number} n
 * @returns {string}
 */
function formatCount(n) {
  return groupThousands(n)
}
