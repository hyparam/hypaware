// @ts-check

import { createHash } from 'node:crypto'

import {
  agentScopedKey,
  assignTranscriptIdentity,
  defaultClaudeProjectsDir,
  indexTranscriptEntries,
  loadAgentMeta,
  minimizedRawFrame,
  withToolUseResult,
  withTurnOrigin,
} from './transcripts.js'
import { sharedTranscriptLoader } from './transcript-cache.js'
import { pickLatestMatching, readSessionContext } from './session_context.js'
import { getLogger } from '../../../../src/core/observability/index.js'
import { createUsagePolicyResolver, USAGE_POLICY_DROP } from '../../../../src/core/usage-policy/index.js'
import { isPlainObject, parseMaybeJson, stringValue } from 'hypaware/core/util'

/**
 * @import { AiGatewaySettlementEnricher, DatasetSettleContext } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { SessionContextRecord, SettledIdRewrite, TranscriptEntry, TranscriptLoader } from './types.js'
 * @import { ResolveResult, UsagePolicyResolver } from '../../../../src/core/usage-policy/types.js'
 */

/**
 * `@hypaware/claude` flush-time settlement enricher (LLP 0027).
 *
 * The live projector writes a Claude message under a fallback hash id
 * when its transcript line hasn't landed on disk yet (the
 * finalize-vs-transcript race). At flush (minutes later, the line now
 * present), this upgrades those rows to native uuid identity so they
 * collapse onto the uuid copy a later replay already wrote.
 *
 * Each fallback row carries `attributes.claude.match_key` (stamped at
 * projection from the wire content), so settlement is a pure transcript
 * lookup (no need to reconstruct the content array that per-part
 * expansion discards). Rows that still don't match (no transcript line:
 * harness aux traffic, wire-only reminders) are returned unchanged.
 *
 * A second, transcript-independent pass handles the session-start race
 * (issue #258): a row that was projected before the session-context
 * hook record landed carries `cwd = null`, so the projector's
 * `.hypignore` check was skipped (fail-open). At flush the record is
 * present, so this re-reads it, fills `cwd`/`git_branch`/`repo_root`,
 * and applies the usage-policy resolver late. Because a session can hold
 * several context records with different cwds (a mid-session dir change),
 * the record is chosen PER ROW by the row's own time (`pickRecordForRow`),
 * not the session's latest: these are opening exchanges, so the newest cwd
 * is the wrong one. A now-known cwd that resolves to `ignore` marks the row
 * for removal (the `USAGE_POLICY_DROP` sentinel at its position); otherwise
 * the row is enriched.
 *
 * A third pass re-derives a sidechain row's `claude.spawned_by_tool_use_id`
 * (issue #1794): the `agent-<id>.meta.json` sidecar is written just after the
 * exchange finalizes, so a subagent's opening exchange can project without it,
 * and no later lane fills it in - the backfill materializer skips its own copy
 * of a row whose native `part_id` this pass already committed.
 *
 * @ref LLP 0085 [implements]: flush-time settlement may DROP a late-resolved
 * `ignore` row, not only upgrade identity - the capture-seam-or-settlement
 * enforcement of the `.hypignore` guarantee when cwd was unknown at capture.
 *
 * @param {{
 *   homeDir: string,
 *   stateFile: string,
 *   projectsDir?: string,
 *   clientName?: string,
 *   resolver?: UsagePolicyResolver,
 *   localOnlyListPath?: string,
 *   transcriptLoader?: TranscriptLoader,
 *   logger?: { info(message: string, fields?: Record<string, unknown>): void, warn(message: string, fields?: Record<string, unknown>): void },
 * }} opts
 * @returns {AiGatewaySettlementEnricher}
 */
export function createClaudeSettlementEnricher(opts) {
  const projectsDir = opts.projectsDir ?? defaultClaudeProjectsDir(opts.homeDir)
  const stateFile = opts.stateFile
  const clientName = opts.clientName ?? 'claude'
  // One resolver per enricher (per daemon run): the per-cwd cache rides the
  // flush path, mirroring the projector's live-capture resolver. Injectable
  // for tests. @ref LLP 0050 [constrained-by]: the same shared core matcher the
  // capture-seam drop uses; the drop just happens later here.
  // @ref LLP 0103 [implements]: consult the machine-local list too, so a late
  // cwd resolving to a `--private` (`ignore`) dir still drops at settle.
  const resolver = opts.resolver ?? createUsagePolicyResolver({ localOnlyListPath: opts.localOnlyListPath })
  const logger = opts.logger ?? getLogger('plugin.claude')
  // @ref LLP 0312#settle-purity [constrained-by]: process-local memoisation is
  // allowed because a speculative settle call has no externally visible state.
  const transcriptLoader = opts.transcriptLoader ?? sharedTranscriptLoader

  return {
    name: 'claude-settlement',
    clientName,
    // @ref LLP 0560#wants [implements]: the gateway's selection cannot see a
    // provenance gap on a row whose identity is final, so the plugin names
    // those rows itself. Answered from the row alone; nothing is stored.
    wants: wantsProvenance,
    /**
     * @param {Record<string, unknown>[]} rows
     * @param {DatasetSettleContext} ctx
     * @returns {Promise<Array<Record<string, unknown> | typeof USAGE_POLICY_DROP>>}
     */
    async settle(rows, ctx) {
      // Set only by the flush path (LLP 0312 #settle-purity): a probe or a
      // maintenance re-settle reports nothing.
      const onMiss = ctx?.onSettleMiss
      if (!Array.isArray(rows) || rows.length === 0) return rows

      // Group rows by session so each session's transcript is loaded and
      // indexed once. @ref LLP 0030#decision: the session id lives in
      // `session_id` now; Claude `conversation_id` is null, so grouping on it
      // would load nothing and never enrich.
      /** @type {Map<string, number[]>} */
      const bySession = new Map()
      for (let i = 0; i < rows.length; i++) {
        const sessionId = stringValue(rows[i].session_id)
        if (!sessionId) continue
        const list = bySession.get(sessionId)
        if (list) list.push(i)
        else bySession.set(sessionId, [i])
      }
      if (bySession.size === 0) return rows

      /** @type {SessionContextRecord[]} */
      const sessionRecords = await readSessionContextSafe(stateFile)

      /** @type {Array<Record<string, unknown> | typeof USAGE_POLICY_DROP>} */
      const out = rows.slice()
      // Pre-settlement id -> where that row ended the pass, read by the relink
      // pass below. Allocated only by a pass that rewrites an identity.
      /** @type {Map<string, SettledIdRewrite> | undefined} */
      let rewrittenIds
      for (const [sessionId, indices] of bySession) {
        // Transcript path is session-level (stable across a session's context
        // records), so the session-latest record is fine for the transcript
        // load. The cwd record, in contrast, is chosen PER ROW below: a session
        // can carry records with different cwds, and the null-cwd rows are its
        // opening exchanges (see pickRecordForRow).
        const sessionRecord = pickLatestMatching(sessionRecords, { sessionId })
        // Transcript load feeds the identity upgrade; it is best-effort and
        // INDEPENDENT of the cwd late-resolution below (they read different
        // files), so an empty/unreadable transcript must NOT skip cwd
        // settlement for the session (that would re-open the #258 hole).
        /** @type {ReturnType<typeof indexTranscriptEntries> | undefined} */
        let index
        let transcriptUnreadable = false
        // Resolve the transcript only for a group that actually reads the
        // index, i.e. one holding a match_key row. `planSettleSelection` also
        // admits match_key-less rows, among them pure null-cwd rows (the
        // #258 race) and successor rows whose `previous_message_id` names a
        // fallback row's `message_id` (LLP 0441). A group made only of those
        // would otherwise resolve a whole transcript to build an index
        // nothing consults - which, with `homeDir` armed below, is a Desktop
        // container sweep whose cost grows with every conversation the
        // machine has held. `.some` short-circuits, so a group that does need
        // the index pays one extra key read. An OTEL prompt row owed its
        // provenance (LLP 0560) needs the index too, for its uuid lookup; in
        // an agentic batch the tool rows' match keys already forced the load.
        if (indices.some((i) => readMatchKey(rows[i].attributes) || wantsProvenance(rows[i]))) {
          try {
            index = await loadIndex(transcriptLoader, {
              projectsDir,
              sessionId,
              transcriptPath: sessionRecord?.transcript_path,
              // Fallback roots for attached-Desktop sessions, whose sandboxed
              // transcripts live outside projectsDir (see loadTranscript).
              // Absent them the wire row keeps its fallback hash id forever, so
              // the sweep's uuid copy of the same turn stands as a second row.
              // @ref LLP 0133#attribution [implements]: the claude adapter
              // scans the 3p container roots wherever it reads a transcript.
              homeDir: opts.homeDir,
            })
          } catch {
            index = undefined
            transcriptUnreadable = true
          }
        }

        // Sidechain provenance, re-derived (issue #1794). The projector stamps
        // `claude.spawned_by_tool_use_id` from the `agent-<id>.meta.json`
        // sidecar, which the CLI writes a moment after the exchange finalizes,
        // so a subagent's opening exchange can project without it. Nothing else
        // recovers it: once this pass commits the row under its native
        // `part_id`, the backfill materializer's pre-write `part_id` dedupe
        // skips its own copy, the one that does carry the attribute.
        //
        // Load lazily after identity resolution: a tool-id match can discover
        // a sidechain whose OTEL event carried no agent.name. The hook's
        // transcript_path still roots the walk, at most once per session.
        /** @type {Map<string, { tool_use_id: string }> | undefined} */
        let agentMeta

        for (const i of indices) {
          let row = rows[i]
          // 1. Identity upgrade: only fallback rows carry a match_key, and only
          // once the transcript line has landed. OTEL's agent.name is not the
          // transcript's agentId. Tool ids recover the owning thread without
          // conflating same-name agents; content-only matching stays scoped.
          if (index) {
            const key = readMatchKey(row.attributes)
            if (key) {
              const frame = parseMaybeJson(row.raw_frame)
              const eventText = isPlainObject(frame) && frame.type === 'assistant_response'
              const identityMatch = eventText
                ? findOtelTextMatch(row, index, key)
                : findOtelToolMatch(row, index) ?? findOtelThinkingMatch(row, index)
              // A uuid-less tool match knows less than the content key: fall
              // through instead of letting `match.provider_uuid` below reject
              // the row outright. Event text never falls through to a key
              // from a different request when its explicit evidence disagrees.
              const match = eventText || identityMatch?.provider_uuid
                ? identityMatch
                : index.byContentKey.get(agentScopedKey(stringValue(row.agent_id), key))
              if (match && match.provider_uuid) {
                const agentBefore = stringValue(row.agent_id)
                const idBefore = stringValue(row.message_id)
                row = upgradeRow(row, match, match === identityMatch)
                // A row chained to `idBefore` now names an id no row carries.
                // `previous` is the link this row was projected with, which is
                // what a successor inherits when the upgrade above moved this
                // row out of that successor's thread.
                // @ref LLP 0440#successors-follow-the-rewrite [implements]: the
                // rewrite invalidates a successor's link, scope change or not
                if (idBefore && idBefore !== match.provider_uuid) {
                  (rewrittenIds ??= new Map()).set(idBefore, {
                    id: match.provider_uuid,
                    agent: stringValue(row.agent_id),
                    previous: rows[i].previous_message_id,
                  })
                }
                // The chain was built at projection time over
                // (thread, agent_id), so a row whose agent_id just moved holds
                // a link computed in a scope it no longer belongs to: with two
                // same-name subagents, a pointer into the other agent's turns.
                // The transcript knows the predecessor in the new scope, and
                // names the same line the backfill sweep chains this row to.
                // @ref LLP 0439#relink-from-the-transcript [implements]: the
                // scope change is what re-links the row, and the only thing
                // that does
                if (stringValue(row.agent_id) !== agentBefore) {
                  const previous = index.previousUuid(match.provider_uuid)
                  row.previous_message_id = previous ? [previous] : []
                }
              } else if (onMiss) {
                onMiss(settleMissReason(row, index, eventText))
              }
            } else if (wantsProvenance(row)) {
              // 1b. Provenance late-stamp for an OTEL prompt row. The row was
              // born with the transcript line's uuid, so this is a key lookup,
              // not a match: no content key, no agent scope, and no identity
              // rewrite. Only the line the row already names can be the source,
              // and only a `user` line is accepted (a role mismatch would mean
              // the uuid is not what the event said it was).
              // @ref LLP 0560#provenance-at-flush [implements]: identity stays
              // final at ingest; the line's provenance lands at flush
              // @ref LLP 0560#identity-untouched [constrained-by]: message_id,
              // part_id, previous_message_id, agent_id and is_sidechain are
              // not copied, so the chain and twin logic never see this row move
              const line = index.byUuid.get(/** @type {string} */ (stringValue(row.provider_uuid)))
              if (line && line.role === 'user') row = stampProvenance(row, line)
            }
          }

          if (!index && onMiss && readMatchKey(row.attributes)) {
            onMiss(transcriptUnreadable ? 'transcript_unreadable' : 'no_transcript')
          }

          // 2. Sidechain provenance late-stamp. After the upgrade: that rebuilds
          // `attributes` from the transcript match, so stamping first would be
          // overwritten.
          if (sessionRecord?.transcript_path && wantsSpawnedBy(row)) {
            // @ref LLP 0133#attribution [implements]: provenance and identity
            // resolve through the same Desktop container roots.
            agentMeta ??= loadAgentMeta({
              transcriptPath: sessionRecord.transcript_path,
              projectsDir,
              sessionId,
              homeDir: opts.homeDir,
            })
            const toolUseId = agentMeta.get(stringValue(row.agent_id) ?? '')?.tool_use_id
            if (toolUseId) row = stampSpawnedBy(row, toolUseId)
          }

          // 3. cwd late-resolution (issue #258). Independent of the transcript.
          // Select the context record by the row's OWN time, not the session's
          // latest: a session can change dirs, and these null-cwd rows are the
          // opening exchanges, so the newest record can carry a different cwd
          // that would leak an ignored opening row or drop a clean one.
          const rowRecord = pickRecordForRow(sessionRecords, sessionId, row.message_created_at, row.message_index)
          const settled = lateResolveCwd(row, rowRecord, resolver)
          if (settled.drop) {
            // @ref LLP 0085#telemetry [implements]: observable as a drop with a
            // hashed cwd, never a raw local path (mirrors the capture-seam drop
            // event the projector emits).
            logger.info('plugin.claude.usage_policy_drop', {
              component: 'claude',
              operation: 'usage_policy_drop',
              policy_source: 'settlement_late_resolve',
              session_id: sessionId,
              cwd_hash: hashCwd(settled.cwd),
              declared: settled.policy.declared,
              governed_by: settled.policy.governedBy,
              ...(settled.policy.warn ? { warn: settled.policy.warn } : {}),
            })
            out[i] = USAGE_POLICY_DROP
            continue
          }
          out[i] = settled.row
        }
      }
      if (rewrittenIds) relinkRewrittenPredecessors(out, rewrittenIds)
      return out
    },
  }
}

/**
 * Resolve event text within its native response, including a tool uuid anchor
 * and events whose agent.name is a display label rather than an agent id.
 * Ambiguous or not-yet-written text stays provisional.
 * @ref LLP 0559#assistant-identity: native content must confirm the event uuid
 * @param {Record<string, unknown>} row
 * @param {ReturnType<typeof indexTranscriptEntries>} index
 * @param {string} key
 * @returns {TranscriptEntry | undefined}
 */
function findOtelTextMatch(row, index, key) {
  const frame = parseMaybeJson(row.raw_frame)
  const uuid = isPlainObject(frame) ? stringValue(frame.uuid) : undefined
  const requestId = stringValue(row.request_id)
  const anchor = uuid ? index.byUuid.get(uuid) : undefined
  if (anchor && requestId && anchor.request_id && anchor.request_id !== requestId) return undefined
  const agrees = (/** @type {TranscriptEntry} */ entry) =>
    entry.role === 'assistant' && entry.contentKey === key && !!entry.provider_uuid
  if (anchor && agrees(anchor)) return anchor
  const candidates = anchor?.messageId ? index.byMessageId.get(anchor.messageId)
    : requestId ? index.byRequestId.get(requestId) : undefined
  const matches = candidates?.filter(agrees) ?? []
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * Give a row whose `cwd` was null at capture (the #258 race) a second look now
 * that its session-context record is present. Returns a `drop` verdict when the
 * now-known cwd resolves to `ignore`; otherwise the (possibly cwd-enriched) row.
 * A row that already has a cwd, or a session whose record never arrived
 * (SDK/headless traffic), is returned unchanged - no drop, no crash.
 *
 * @param {Record<string, unknown>} row
 * @param {SessionContextRecord | undefined} record
 * @param {UsagePolicyResolver} resolver
 * @returns {{ drop: true, cwd: string, policy: ResolveResult } | { drop?: false, row: Record<string, unknown> }}
 */
function lateResolveCwd(row, record, resolver) {
  if (stringValue(row.cwd)) return { row } // cwd already known; nothing to do
  const cwd = record ? stringValue(record.cwd) : undefined
  if (!cwd) return { row } // context never arrived: settle unchanged
  const policy = resolver.resolve(cwd)
  // @ref LLP 0085 [implements]: only `ignore` drops; `local-only`/`full` enrich
  // (a filled cwd also re-arms the LLP 0070 export-seam withholding).
  if (policy.class === 'ignore') return { drop: true, cwd, policy }
  /** @type {Record<string, unknown>} */
  const enriched = { ...row, cwd }
  fillIfEmpty(enriched, 'git_branch', record?.git_branch)
  fillIfEmpty(enriched, 'repo_root', record?.repo_root)
  fillIfEmpty(enriched, 'git_remote', record?.git_remote)
  fillIfEmpty(enriched, 'head_sha', record?.head_sha)
  return { row: enriched }
}

/**
 * Choose the session-context record to late-resolve ONE row's cwd against.
 *
 * A session can carry several context records with different cwds: the hook
 * fires on SessionStart / UserPromptSubmit / PostToolUse, and part (a) of
 * LLP 0085 appends TWO records per fire (a minimal `{session_id, cwd, ts}` then
 * an enriched one with git identity). The rows this settles are a session's
 * OPENING exchanges (they raced past the capture seam with `cwd = null`), so
 * resolving every one against the session's NEWEST record (`pickLatestMatching`)
 * is wrong once the session changed dirs: an opening row projected in an ignored
 * dir would survive (leak), or a clean opening row would be dropped against a
 * later ignored cwd (data loss). Because settlement now DROPS, that
 * mis-selection is destructive, so pick the record live at the row's OWN time.
 *
 * Rule: the latest record for the session whose `ts` is at or before the row's
 * `message_created_at`. Tie-break on equal `ts`: the ENRICHED record wins over
 * the minimal one from the same fire, so git identity still lands on a tie.
 *
 * Fallbacks (never crash, never silently mis-resolve): a row with no usable
 * timestamp resolves against the session-start (earliest) record when it is the
 * opening row (`message_index === 0`), else the session's latest (the prior
 * behavior); a row that predates every record (clock skew) resolves against the
 * earliest record, the one closest to the opening exchange.
 *
 * @ref LLP 0085 [implements]: the settlement backstop's "second look" selects
 * the context record by the row's own time, so a mid-session dir change cannot
 * leak an ignored opening row or drop a clean one.
 *
 * @param {SessionContextRecord[]} records all records (any session)
 * @param {string} sessionId
 * @param {unknown} rowTs the row's `message_created_at`
 * @param {unknown} messageIndex the row's `message_index`
 * @returns {SessionContextRecord | undefined}
 */
function pickRecordForRow(records, sessionId, rowTs, messageIndex) {
  const forSession = records.filter((r) => r.session_id === sessionId)
  if (forSession.length === 0) return undefined
  const rowMs = toEpochMs(rowTs)
  if (rowMs === undefined) {
    // No comparable row time: an opening row's safest signal is the earliest
    // (session-start) record; otherwise keep the newest-wins prior behavior.
    return isOpeningIndex(messageIndex)
      ? earliestRecord(forSession)
      : pickLatestMatching(records, { sessionId }) ?? earliestRecord(forSession)
  }
  /** @type {SessionContextRecord | undefined} */
  let best
  let bestMs = -Infinity
  for (const r of forSession) {
    const ms = toEpochMs(r.ts)
    if (ms === undefined || ms > rowMs) continue
    if (ms > bestMs || (best !== undefined && ms === bestMs && isEnrichedRecord(r) && !isEnrichedRecord(best))) {
      best = r
      bestMs = ms
    }
  }
  // Every record is newer than the row (the row predates all recorded context):
  // fall back to the earliest, the record closest to the opening exchange.
  return best ?? earliestRecord(forSession)
}

/**
 * A record is "enriched" when part (a)'s second write added git identity beyond
 * the minimal `{session_id, cwd, ts}` (any of git_branch / git_remote /
 * head_sha / repo_root). Used to break a same-fire `ts` tie toward the richer
 * record.
 *
 * @param {SessionContextRecord} record
 */
function isEnrichedRecord(record) {
  return Boolean(record.git_branch || record.git_remote || record.head_sha || record.repo_root)
}

/**
 * The earliest record in a session's (append-ordered) list by `ts`, i.e. its
 * session-start fire. Prefers a record with a parseable `ts`; falls back to
 * append order when none parse.
 *
 * @param {SessionContextRecord[]} records non-empty, single-session
 * @returns {SessionContextRecord}
 */
function earliestRecord(records) {
  let best = records[0]
  let bestMs = toEpochMs(best.ts)
  for (let i = 1; i < records.length; i++) {
    const ms = toEpochMs(records[i].ts)
    if (ms !== undefined && (bestMs === undefined || ms < bestMs)) {
      best = records[i]
      bestMs = ms
    }
  }
  return best
}

/** @param {unknown} messageIndex */
function isOpeningIndex(messageIndex) {
  return messageIndex === 0 || messageIndex === 0n
}

/**
 * Normalize a timestamp (a row's `message_created_at` or a record's `ts`) to
 * epoch milliseconds for ordering. Handles the ISO-8601 string both sides use
 * on the live path (`new Date().toISOString()`), plus the epoch-ms number,
 * bigint, or all-digit string a row's TIMESTAMP can take once it has
 * round-tripped through the spool or a committed partition. Returns `undefined`
 * when absent or unparseable, so the caller falls back rather than compare
 * against NaN.
 *
 * @param {unknown} value
 * @returns {number | undefined}
 */
function toEpochMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    // A pure-integer string is an epoch-ms TIMESTAMP (a bigint serialized to
    // string on the spool path); anything else is an ISO-8601 instant.
    if (/^\d+$/.test(trimmed)) return Number(trimmed)
    const ms = Date.parse(trimmed)
    return Number.isNaN(ms) ? undefined : ms
  }
  return undefined
}

/**
 * Set `obj[key]` to `value` only when `value` is a non-empty string and the
 * key is not already populated (never overwrite a real value with a record's
 * stale/absent one).
 *
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {unknown} value
 */
function fillIfEmpty(obj, key, value) {
  const v = stringValue(value)
  if (v && !stringValue(obj[key])) obj[key] = v
}

/**
 * Short, one-way digest of a `cwd` for the settlement drop event: dev telemetry
 * must never carry a raw local path, only a stable token (mirrors
 * `storage.js`'s `hashCwd` for the export-drop aggregate).
 *
 * @param {string} cwd
 * @returns {string}
 */
function hashCwd(cwd) {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 16)
}

/**
 * Why a fallback row kept its provisional identity, for the flush's miss
 * count. Mirrors the lookups above in the order they ran, so the reason names
 * the first one that failed.
 *
 * @ref LLP 0620#why-the-lookup-misses [implements]: one reason per mechanism the code admits
 * @param {Record<string, unknown>} row
 * @param {ReturnType<typeof indexTranscriptEntries>} index
 * @param {boolean} eventText
 * @returns {string}
 */
function settleMissReason(row, index, eventText) {
  if (index.ordered.length === 0) return 'no_transcript'
  if (eventText) return 'text_unconfirmed'
  // `findOtelToolMatch` looks up no tool id for any other lane (the proxy
  // lane's rows go straight to the content key), so no tool reason applies.
  if (row.conversation_source !== 'claude_code') return 'content_no_match'
  const signature = row.part_type === 'reasoning' ? stringValue(row.thinking_signature) : undefined
  if (signature) {
    const line = index.byThinkingSignature.get(signature)
    if (line === null) return 'thinking_signature_ambiguous'
    return line ? 'thinking_line_no_uuid' : 'thinking_signature_not_in_transcript'
  }
  const id = stringValue(row.tool_call_id)
  if (!id || (row.part_type !== 'tool_call' && row.part_type !== 'tool_result')) return 'content_no_match'
  const entry = row.role === 'assistant' && row.part_type === 'tool_call'
    ? index.byToolCallId.get(id)
    : row.role === 'user' && row.part_type === 'tool_result'
      ? index.byToolUseId.get(id)
      : null
  if (entry === null) return 'tool_kind_unmatched'
  if (!entry) return 'tool_id_not_in_transcript'
  if (!Array.isArray(entry.content) || entry.content.length !== 1) return 'tool_line_multi_block'
  return 'tool_line_no_uuid'
}

/**
 * The call and its result share a tool id but have different native uuids.
 * Look up the row's own kind, never the parent's Agent/Task spawn metadata.
 * Keep legacy multi-block lines on the content path: a standalone OTEL block
 * cannot inherit their uuid with its unchanged zero part_index.
 *
 * @ref LLP 0026#decision [implements]: native single-block transcript identity
 * @ref LLP 0435#tool-id-first [implements]: the tool id joins the two sides
 *   without the agent scope, which `agent.name` can never satisfy
 * @param {Record<string, unknown>} row
 * @param {ReturnType<typeof indexTranscriptEntries>} index
 */
function findOtelToolMatch(row, index) {
  if (row.conversation_source !== 'claude_code') return undefined
  const id = stringValue(row.tool_call_id)
  if (!id) return undefined
  const match = row.role === 'assistant' && row.part_type === 'tool_call'
    ? index.byToolCallId.get(id)
    : row.role === 'user' && row.part_type === 'tool_result'
      ? index.byToolUseId.get(id)
      : undefined
  return Array.isArray(match?.content) && match.content.length === 1 ? match : undefined
}

/**
 * A thinking block's body-derived row and its transcript line share the
 * block's signature, and nothing else that can join them: the OTEL lane sees
 * the text redacted, so its content key never equals the line's.
 *
 * @ref LLP 0635#signature [implements]: the signature joins a thinking block across the two lanes
 * @param {Record<string, unknown>} row
 * @param {ReturnType<typeof indexTranscriptEntries>} index
 * @returns {TranscriptEntry | undefined}
 */
function findOtelThinkingMatch(row, index) {
  if (row.conversation_source !== 'claude_code' || row.part_type !== 'reasoning') return undefined
  const signature = stringValue(row.thinking_signature)
  return signature ? index.byThinkingSignature.get(signature) ?? undefined : undefined
}

/**
 * Produce an upgraded copy of a fallback row: native identity from the
 * transcript line, a recomputed `part_id`, and a cleaned `attributes`
 * (fallback marker and the now-spent match_key removed).
 *
 * @param {Record<string, unknown>} row
 * @param {TranscriptEntry} match
 * @param {boolean} [resolveAgent]
 * @returns {Record<string, unknown>}
 */
function upgradeRow(row, match, resolveAgent = false) {
  const upgraded = { ...row }
  assignTranscriptIdentity(upgraded, match)
  // A resolved transcript line replaces the event's provisional label: a
  // replayed parent tool in a subagent body belongs to the main loop, so its
  // label is cleared as well as replaced for sidechains. But this tool-id
  // lookup also admits the proxy lane (conversation_source 'claude_code' is
  // the claude-cli User-Agent, not an OTEL marker), whose agent_id comes from
  // the authoritative x-claude-code-agent-id request header. A line that
  // claims `isSidechain: true` while naming no agentId knows less than that
  // header, so the row keeps its own agent_id in that case - clearing it
  // would also drop the row's spawned_by late-stamp below. is_sidechain
  // still follows the line: assignTranscriptIdentity above already copied
  // it, and true is what such a row already carried.
  // @ref LLP 0435#line-arbitrates [implements]: the matched line decides
  // attribution, except where it knows less than the row already did
  if (resolveAgent && (match.agent_id || !match.is_sidechain)) {
    upgraded.agent_id = match.agent_id
    upgraded.is_sidechain = match.is_sidechain ?? (match.agent_id ? true : undefined)
  }
  // A thinking row takes the line's text: the OTEL copy holds only the
  // redaction marker, and once the two share a part_id the copy the dataset
  // keeps is whichever lane wrote first, so both must say the same.
  // @ref LLP 0635#survivor [implements]: the settled thinking row carries the transcript's text
  if (upgraded.part_type === 'reasoning') {
    const block = Array.isArray(match.content) && match.content.length === 1 ? match.content[0] : undefined
    if (isPlainObject(block) && block.type === 'thinking') upgraded.content_text = stringValue(block.thinking)
  }
  const partIndex = upgraded.part_index
  if (typeof upgraded.message_id === 'string' &&
      (typeof partIndex === 'number' || typeof partIndex === 'bigint')) {
    upgraded.part_id = `${upgraded.message_id}#${partIndex}`
  }
  const cleaned = cleanAttributes(upgraded.attributes)
  // Stamp the transcript's structured tool result and turn provenance
  // like the live match path does, but never at the cost of an
  // attributes column we could not parse into an object.
  upgraded.attributes = isPlainObject(cleaned) || cleaned === undefined
    ? withTurnOrigin(withToolUseResult(cleaned, match), match)
    : cleaned
  return upgraded
}

/**
 * Point a settled row's `previous_message_id` at where its predecessor ended
 * the pass, wherever the link still names the id that predecessor started it
 * with.
 *
 * The gateway chained these rows at projection time, when a predecessor whose
 * transcript line had not landed yet carried a fallback hash id. The identity
 * upgrade above renames that predecessor to its native uuid, leaving the link
 * naming an id no row carries, and settlement strips `claude.match_key` from
 * both rows, which is the flag the LLP 0027 re-settle sweep selects on: without
 * this the dangling pointer is permanent. LLP 0439 re-derives the link for a
 * row whose OWN scope moved; this is the same repair seen from the other end,
 * for the row whose PREDECESSOR moved or was renamed under it.
 *
 * A successor that already had native identity and a cwd asks for nothing
 * else in this pass; it is in the group only so this can reach it.
 *
 * @ref LLP 0440#batch-local [constrained-by]: only ids this pass rewrote are
 * in hand, so a link into an earlier batch is out of reach and stays as it is
 * @ref LLP 0441#select-the-successors [constrained-by]: this repair reaches
 * exactly the rows `planSettleSelection` hands the enricher
 *
 * @param {Array<Record<string, unknown> | typeof USAGE_POLICY_DROP>} out
 * @param {Map<string, SettledIdRewrite>} rewrittenIds
 */
function relinkRewrittenPredecessors(out, rewrittenIds) {
  // Identity settles per PART, and every part row of one message carries
  // that message's `message_id`. A message whose other parts matched
  // nothing is still in the batch under the old id, so nothing was
  // invalidated: without this a successor is spliced past a row that is
  // still there.
  for (const entry of out) {
    if (entry === USAGE_POLICY_DROP) continue
    const row = /** @type {Record<string, unknown>} */ (entry)
    const id = stringValue(row.message_id)
    if (id) rewrittenIds.delete(id)
  }
  if (rewrittenIds.size === 0) return

  for (let i = 0; i < out.length; i++) {
    const entry = out[i]
    if (entry === USAGE_POLICY_DROP) continue
    const row = /** @type {Record<string, unknown>} */ (entry)
    const previous = row.previous_message_id
    if (!Array.isArray(previous) || previous.length === 0) continue
    const agent = stringValue(row.agent_id)
    /** @type {unknown[] | undefined} */
    let relinked
    for (let j = 0; j < previous.length; j++) {
      const id = previous[j]
      const moved = typeof id === 'string' ? rewrittenIds.get(id) : undefined
      if (!moved) continue
      relinked ??= previous.slice()
      relinked[j] = followRewrite(moved, agent, rewrittenIds)
    }
    // Copy only the rows that actually moved: an untouched row must stay the
    // object the caller handed in, as every other pass here does. A predecessor
    // that left the thread with nothing behind it drops out, leaving the empty
    // array that says "earliest turn of this thread we know of".
    if (relinked) {
      out[i] = { ...row, previous_message_id: relinked.filter((id) => id !== undefined) }
    }
  }
}

/**
 * Where a link into `moved` should point, for a row in agent thread `agent`.
 *
 * A predecessor still in the row's thread is simply renamed. One that settled
 * into a DIFFERENT thread has left this chain, and following it would rebuild
 * the cross-agent pointer LLP 0439 removed, so the row inherits that
 * predecessor's own projection-time link instead: the merged chain is a list,
 * and taking a node out of a list joins its neighbours. That neighbour may
 * itself have moved, hence the walk, bounded by the map size so a cycle cannot
 * spin. Links are 0- or 1-element (LLP 0026 #consequences), so `[0]` is the
 * whole of one.
 *
 * @ref LLP 0440#successors-follow-the-rewrite [implements]: follow a renamed
 * predecessor, splice past one that changed thread
 *
 * @param {SettledIdRewrite} moved
 * @param {string | undefined} agent
 * @param {Map<string, SettledIdRewrite>} rewrittenIds
 * @returns {string | undefined}
 */
function followRewrite(moved, agent, rewrittenIds) {
  let current = moved
  for (let hops = rewrittenIds.size; hops > 0; hops--) {
    if (current.agent === agent) return current.id
    const prior = Array.isArray(current.previous) ? current.previous[0] : undefined
    if (typeof prior !== 'string') return undefined
    const next = rewrittenIds.get(prior)
    if (!next) return prior
    current = next
  }
  return undefined
}

/**
 * Strip the fallback provenance now that identity is native: drop
 * `gateway.identity_source` and `claude.match_key`. Accepts the
 * attributes column whether stored as an object or a JSON string;
 * always returns an object (or undefined).
 *
 * @param {unknown} attributes
 */
function cleanAttributes(attributes) {
  const parsed = typeof attributes === 'string' ? safeParseJson(attributes) : attributes
  if (!isPlainObject(parsed)) return attributes
  /** @type {Record<string, unknown>} */
  const next = { ...parsed }
  if (isPlainObject(next.gateway)) {
    const gateway = { ...next.gateway }
    delete gateway.identity_source
    next.gateway = gateway
  }
  if (isPlainObject(next.claude)) {
    const claude = { ...next.claude }
    delete claude.match_key
    if (Object.keys(claude).length === 0) delete next.claude
    else next.claude = claude
  }
  return next
}

/**
 * Whether a row is a Claude OTEL user-prompt row that has not yet taken its
 * transcript line's provenance: role `user`, native `provider_uuid`, captured
 * on the OTEL lane, no fallback match key, and no `claude.origin` yet. The
 * last clause is what makes a stamp idempotent under any later pass that
 * revisits committed rows; at flush each row is seen once anyway.
 *
 * Cheap checks first: role and uuid reject tool-result and assistant rows,
 * and every non-OTEL row, before the attributes column is parsed.
 *
 * @ref LLP 0560#wants [implements]: the predicate is the plugin's, answered
 * from the row alone, and nothing about the answer is written anywhere
 * @param {Record<string, unknown>} row
 */
function wantsProvenance(row) {
  if (row.role !== 'user') return false
  if (!stringValue(row.provider_uuid)) return false
  const attributes = row.attributes
  const parsed = typeof attributes === 'string' ? safeParseJson(attributes) : attributes
  if (!isPlainObject(parsed)) return false
  const gateway = parsed.gateway
  if (!isPlainObject(gateway) || gateway.source !== 'otel') return false
  const claude = parsed.claude
  if (!isPlainObject(claude)) return true
  return claude.match_key === undefined && claude.origin === undefined
}

/**
 * Copy of `row` carrying the provenance its transcript `line` records and the
 * row lacks: `origin` and `prompt_source` into `attributes.claude`, and the
 * transcript-only columns (`entrypoint`, `user_type`, `permission_mode`, the
 * parent links, the native type/subtype, the compaction fields, the minimized
 * frame) only where the row holds nothing. Identity and attribution columns
 * are deliberately not copied. Returns the input row itself when the line adds
 * nothing, so a no-op stamp is not mistaken for a change, and leaves an
 * attributes column it could not parse exactly as it was (see
 * {@link stampSpawnedBy}).
 *
 * @ref LLP 0560#provenance-at-flush [implements]
 * @param {Record<string, unknown>} row
 * @param {TranscriptEntry} line
 * @returns {Record<string, unknown>}
 */
function stampProvenance(row, line) {
  const attributes = row.attributes
  const parsed = typeof attributes === 'string' ? safeParseJson(attributes) : attributes
  if (attributes !== undefined && attributes !== null && !isPlainObject(parsed)) return row
  const next = { ...row }
  let changed = false
  /** @param {string} column @param {unknown} value */
  const fill = (column, value) => {
    if (value === undefined || value === null || value === '') return
    const current = next[column]
    if (current !== undefined && current !== null && current !== '') return
    next[column] = value
    changed = true
  }
  fill('parent_uuid', line.parent_uuid)
  fill('entrypoint', line.entrypoint)
  fill('user_type', line.user_type)
  fill('permission_mode', line.permission_mode)
  fill('provider_type', line.provider_type)
  fill('provider_subtype', line.provider_subtype)
  fill('is_compact_summary', line.is_compact_summary)
  fill('compact_metadata', line.compact_metadata)
  fill('raw_frame', minimizedRawFrame(line))
  const base = isPlainObject(parsed) ? parsed : undefined
  const stamped = withTurnOrigin(base, line)
  if (stamped !== base) {
    next.attributes = stamped
    changed = true
  }
  return changed ? next : row
}

/**
 * Whether a row is a sidechain row still missing its spawning tool call, the
 * only shape the sidecar lookup can serve. Checks `agent_id` first: a main-loop
 * row is rejected without parsing its attributes at all.
 *
 * @param {Record<string, unknown>} row
 */
function wantsSpawnedBy(row) {
  if (!stringValue(row.agent_id)) return false
  return readClaudeAttr(row.attributes, 'spawned_by_tool_use_id') === undefined
}

/**
 * Copy of `row` carrying `claude.spawned_by_tool_use_id`, merged into whatever
 * `attributes` already holds. Conservative like {@link upgradeRow}: an
 * attributes column we could not parse into an object is left exactly as it
 * was rather than replaced with a fresh object that would lose it.
 *
 * @param {Record<string, unknown>} row
 * @param {string} toolUseId
 * @returns {Record<string, unknown>}
 */
function stampSpawnedBy(row, toolUseId) {
  const attributes = row.attributes
  const parsed = typeof attributes === 'string' ? safeParseJson(attributes) : attributes
  if (attributes !== undefined && attributes !== null && !isPlainObject(parsed)) return row
  const base = isPlainObject(parsed) ? parsed : {}
  const claude = isPlainObject(base.claude) ? base.claude : {}
  return { ...row, attributes: { ...base, claude: { ...claude, spawned_by_tool_use_id: toolUseId } } }
}

/**
 * Read one string-valued key out of a row's `attributes.claude`, accepting the
 * column as an object or as the JSON string a spooled row can carry.
 *
 * @param {unknown} attributes
 * @param {string} key
 */
function readClaudeAttr(attributes, key) {
  const parsed = typeof attributes === 'string' ? safeParseJson(attributes) : attributes
  if (!isPlainObject(parsed)) return undefined
  const claude = parsed.claude
  if (!isPlainObject(claude)) return undefined
  return stringValue(claude[key])
}

/** @param {unknown} attributes */
function readMatchKey(attributes) {
  return readClaudeAttr(attributes, 'match_key')
}

/**
 * In a function of its own, so that the lines of one session are not still
 * held by the caller's frame while the next session loads.
 *
 * @param {TranscriptLoader} loader
 * @param {Parameters<TranscriptLoader['load']>[0]} opts
 */
async function loadIndex(loader, opts) {
  return indexTranscriptEntries(await loader.load(opts))
}

/**
 * @param {string} stateFile
 * @returns {Promise<SessionContextRecord[]>}
 */
async function readSessionContextSafe(stateFile) {
  try {
    return await readSessionContext(stateFile)
  } catch {
    return []
  }
}

/** @param {string} value */
function safeParseJson(value) {
  try { return JSON.parse(value) } catch { return undefined }
}
