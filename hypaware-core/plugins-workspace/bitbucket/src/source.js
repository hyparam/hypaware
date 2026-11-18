// @ts-check

import { credentialSource } from './auth.js'
import { runBitbucketCaptureTick } from './capture.js'
import { parseInterval } from './config.js'
import { readCursors } from './cursors.js'
import { requireBitbucketRuntime } from './runtime.js'

/** @import { SourceStatus, StartedSource } from '../../../../hypaware-core/plugins-workspace/bitbucket/src/types.js' */

// Unfinished bounded work resumes within this, never in a busy loop (LLP 0361#cadence).
export const BACKLOG_RETRY_MS = 15 * 60_000
const FIRST_DELAY_MS = 5 * 60_000

/**
 * The `SourceContribution.start` callback. The first tick waits at most five
 * minutes, then each completed tick schedules the next, so ticks never overlap
 * and a daemon restart cannot postpone capture for a whole interval.
 *
 * @ref LLP 0616#capture [implements]: short first delay, completion-relative ticks, backlog cadence, cancellable stop
 *
 * @returns {Promise<StartedSource>}
 */
export async function startBitbucketSource() {
  const rt = requireBitbucketRuntime()
  const interval = parseInterval(rt.config.poll_interval) ?? 86_400_000
  let stopped = false
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  /** @type {Promise<void> | null} */
  let inflight = null
  /** @type {AbortController | null} */
  let cancel = null
  let lastError = ''
  let rowsWritten = 0
  let lastInventoryRepos = 0
  let lastRepoCount = 0
  /** @type {string | null} */
  let lastTickAt = null
  /** @type {string | null} */
  let lastSuccessAt = null
  /** @type {string | null} */
  let nextTickAt = null
  // The verdict the last tick of any process recorded, so a restart keeps a
  // saved backlog on its cadence (LLP 0438#readers).
  let backlogPending = durablePending()

  function durablePending() {
    try {
      return readCursors(rt.stateDir).pending === true
    } catch {
      return false
    }
  }

  /** @param {number} ms */
  function schedule(ms) {
    if (stopped) return
    nextTickAt = new Date(Date.now() + ms).toISOString()
    timer = setTimeout(() => {
      timer = null
      nextTickAt = null
      inflight = tick()
    }, ms)
    timer.unref?.()
  }

  async function tick() {
    const own = new AbortController()
    cancel = own
    lastTickAt = new Date().toISOString()
    try {
      const result = await runBitbucketCaptureTick(rt, { mode: 'poll', signal: own.signal })
      rowsWritten += result.events
      if (result.cancelled) {
        // Stopped, not finished and not failed: durable state has the verdict.
        backlogPending = durablePending()
      } else {
        backlogPending = result.pending
        lastInventoryRepos = result.repos
        lastRepoCount = result.visited
        lastError = result.errors[0]?.error ?? ''
        if (!lastError) lastSuccessAt = new Date().toISOString()
      }
    } catch {
      backlogPending = durablePending()
      lastError = 'Bitbucket: capture failed; check local state and retry'
      rt.log.warn('bitbucket.source_failed', { operation: 'bitbucket.capture', error_kind: 'bitbucket_capture_failed' })
    } finally {
      cancel = null
      inflight = null
      // A failure retries on the ordinary cadence (LLP 0360#cadence).
      schedule(!lastError && backlogPending ? Math.min(interval, BACKLOG_RETRY_MS) : interval)
    }
  }

  schedule(Math.min(interval, FIRST_DELAY_MS))

  return {
    async status() {
      let credential = 'unreadable'
      try {
        credential = credentialSource(rt.stateDir, rt.config, rt.env)
      } catch { /* reported by the next tick's error */ }
      /** @type {SourceStatus} */
      const status = {
        state: 'ready',
        message: credential === 'none'
          ? `no Bitbucket credential; run \`hyp bitbucket login\` or set ${rt.config.token_env}`
          : `polling session-observed Bitbucket repositories every ${rt.config.poll_interval}`,
        details: {
          cadence: rt.config.poll_interval,
          credential,
          ignored_repos: rt.config.ignore.length,
          last_tick_at: lastTickAt,
          last_success_at: lastSuccessAt,
          next_tick_at: nextTickAt,
          last_inventory_repos: lastInventoryRepos,
          last_repo_count: lastRepoCount,
          in_flight: inflight !== null,
          backlog_pending: backlogPending,
        },
        rowsWritten,
      }
      if (lastError) status.lastError = lastError
      return status
    },
    // The abort ends the request in flight and no further one is sent; an
    // append or projection already running is awaited, because teardown
    // closes the storage it is writing.
    async stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
      nextTickAt = null
      cancel?.abort()
      if (inflight) await inflight
    },
  }
}
