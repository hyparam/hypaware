// @ts-check

import fsp from 'node:fs/promises'
import path from 'node:path'
import { isPlainObject } from 'hypaware/core/util'
import { captureSessionTitle } from '../../../../src/core/backfill/session_title.js'
import { forkAncestorIdsOfUuids } from '../../../../src/core/claude/transcript_fingerprint.js'
import { SessionIgnoreSet, loadSessionForkFingerprints, refreshSessionIgnores } from '../../../../src/core/control/session_ignore_store.js'

import {
  assignTranscriptIdentity,
  defaultClaudeProjectsDir,
  DESKTOP_3P_CONTAINER_OWNER,
  findDesktop3pProjectsDirs,
  firstSessionId,
  loadAgentMeta,
  loadTranscriptFile,
  walkTranscriptRoots,
  withoutForkSpawnCopies,
  withToolUseResult,
  withTurnOrigin,
} from './transcripts.js'
import { createSessionContextReader, pickLatestMatching } from './session_context.js'
import { deriveRepoFromCwd } from './git_repo.js'
import { anthropicMessageAttributes } from './anthropic.js'
import { deriveIsUserInput } from '../../ai-gateway/src/is_user_input.js'
import { CLASS_RANK, createUsagePolicyResolver, isEqualOrDescendant, isInCheckout } from '../../../../src/core/usage-policy/index.js'
import {
  AI_GATEWAY_MESSAGES_DATASET,
  errMessage,
  filterByWindow,
  projectedExchangeItem,
  resolveWindow,
} from '../../../../src/core/backfill/scan_util.js'
import {
  classifyContainerSession,
  classifyTranscriptEntrypoint,
  sessionEntrypoint,
} from '../../../../src/core/backfill/entrypoint_owner.js'
import { readBackfillPolicy } from '../../../../src/core/config/backfill_policy.js'
import { openCodeToolEvidenceApplies, openCodeTranscriptSession, readOpenCodeClaudeSessions } from './opencode_ownership.js'

/**
 * @import { AiGatewayProjectedExchange, AiGatewayProjectedMessage, BackfillContribution, BackfillEvent, BackfillItem, BackfillRunContext, JsonObject } from '../../../../hypaware-plugin-kernel-types.js'
 * @import { FileFingerprint, SessionContextRecord, ToolCall, TranscriptEntry, TranscriptFolders } from './types.js'
 * @import { ResolveResult, UsagePolicyResolver } from '../../../../src/core/usage-policy/types.js'
 */

/**
 * `@hypaware/claude` backfill provider.
 *
 * Imports local Claude Code history into `ai_gateway_messages` by
 * reading the on-disk JSONL transcripts the CLI writes under
 * `<homeDir>/.claude/projects/**\/<session-id>.jsonl`, joining the
 * session-context channel (`<stateDir>/session-context.jsonl`) for
 * `cwd` / `git_branch`, and projecting each session into an
 * `AiGatewayProjectedExchange`. The `@hypaware/ai-gateway`
 * `ai_gateway.projected_exchange` materializer expands those into the
 * same canonical rows live capture produces, so backfilled and live
 * rows are identical for the same conversation.
 *
 * Native DAG identity is preserved verbatim (the gateway never
 * recomputes ids when the projector supplies them):
 *   - `uuid`       -> `message_id` / `provider_uuid`
 *   - `parentUuid` -> `parent_uuid`
 * `previous_message_id` is NOT supplied here; the gateway expansion
 * always fills it with the full prior-message-id chain, the same
 * shape live capture rows get.
 * Reruns are deterministic: ids, parents, and timestamps come straight
 * from the immutable transcript, and the materializer is pure.
 */

const DEFAULT_CLIENT_NAME = 'claude'
const DEFAULT_PLUGIN_NAME = '@hypaware/claude'
export const DEFAULT_SWEEP_CRON = '*/5 * * * *'

/**
 * Build the Claude backfill provider. Registered at plugin activation
 * via `ctx.backfills.register(...)`. The provider closes over the
 * resolved transcript root and session-context state file so `run()`
 * needs only the kernel-supplied `BackfillRunContext`.
 *
 * @param {{
 *   homeDir: string,
 *   stateFile: string,
 *   projectsDir?: string,
 *   clientName?: string,
 *   pluginName?: string,
 *   deriveRepo?: (cwd: string | undefined) => Promise<{ git_remote?: string, repo_root?: string }>,
 *   resolver?: UsagePolicyResolver,
 *   localOnlyListPath?: string,
 *   config?: JsonObject,
 *   ignoredSessions?: Set<string>,
 * }} opts
 * @returns {BackfillContribution}
 */
export function createClaudeBackfillProvider(opts) {
  const clientName = opts.clientName ?? DEFAULT_CLIENT_NAME
  const pluginName = opts.pluginName ?? DEFAULT_PLUGIN_NAME
  const projectsDir = opts.projectsDir ?? defaultClaudeProjectsDir(opts.homeDir)
  const stateFile = opts.stateFile
  const config = opts.config
  /** @type {Map<string, FileFingerprint>} */
  const sweepFingerprints = new Map()
  /** @type {Map<string, TranscriptFolders>} */
  const transcriptFolders = new Map()
  /** @type {Map<string, FileFingerprint & { session?: string }>} */
  const transcriptSessions = new Map()
  // @ref LLP 0032#capture: pre-0032 Claude sessions carry no captured remote;
  // recover it by running git in the session's cwd at backfill time. Injectable
  // so tests stub the git lookup and stay hermetic.
  const deriveRepo = opts.deriveRepo ?? deriveRepoFromCwd
  // One resolver per backfill run (LLP 0050): the per-cwd cache reflects disk at
  // run time and is shared across the whole scan. Injectable for hermetic tests.
  // @ref LLP 0050 [implements]: skip ignored sessions at the capture seam.
  // @ref LLP 0103 [implements]: the machine-local list is the resolver's second
  // source, so `hyp backfill` skips `--private` (`ignore`) dirs, never re-importing
  // sessions a live capture already dropped.
  const resolver = opts.resolver ?? createUsagePolicyResolver({ localOnlyListPath: opts.localOnlyListPath })

  return {
    name: clientName,
    plugin: pluginName,
    datasets: [AI_GATEWAY_MESSAGES_DATASET],
    summary: 'Import local Claude Code and Claude Desktop transcripts into ai_gateway_messages',
    // @ref LLP 0358#scheduled-sweep [implements]: the existing Claude
    // transcript provider opts into the daemon sweep, with a plugin-owned
    // cadence and no second parser or capture lane
    // @ref LLP 0041#consent-gating [constrained-by]: `backfill.on_join: false` is
    // the operator's suppression of automatic history import, and the sweep is
    // automatic history import. Contributing no `sweep` field is what the sweep
    // driver reads as 'never tick this provider', so the opt-out keeps meaning
    // what it meant before there was a schedule.
    ...(sweepEnabled(config) ? { sweep: { cron: resolveSweepCron(config) } } : {}),
    async *run(ctx) {
      // Resolved per run, not at activation: attached-Desktop sessions
      // accumulate new sandbox homes under the 3p container between runs
      // (see findDesktop3pProjectsDirs), and each holds its own nested
      // `.claude/projects` tree outside the primary projectsDir.
      const desktop3pDirs = findDesktop3pProjectsDirs(opts.homeDir)
      yield* runClaudeBackfill({
        ctx,
        homeDir: opts.homeDir,
        projectsDir,
        extraProjectsDirs: desktop3pDirs,
        stateFile,
        clientName,
        pluginName,
        deriveRepo,
        resolver,
        sweepFingerprints,
        transcriptFolders,
        transcriptSessions,
        // Empty in a CLI process, which is the separation LLP 0067 relied on;
        // populated in the daemon, where the sweep and the recorder that holds
        // the drop set are one process.
        // @ref LLP 0395#sweep-consults-the-set [implements]
        ignoredSessions: opts.ignoredSessions,
      })
    },
  }
}

/**
 * Whether this plugin entry wants the daemon to rerun its import on a
 * schedule. Reuses the kernel's single reader of the `backfill` policy block
 * rather than re-parsing `on_join` here, so the scheduled lane and the
 * join-time reconciler can never disagree about what an opt-out means.
 *
 * @param {JsonObject | undefined} config
 * @returns {boolean}
 */
function sweepEnabled(config) {
  return readBackfillPolicy({ name: DEFAULT_PLUGIN_NAME, config }).onJoin !== false
}

/**
 * @param {JsonObject | undefined} config
 * @returns {string}
 */
function resolveSweepCron(config) {
  const backfill = config?.backfill
  if (!backfill || typeof backfill !== 'object' || Array.isArray(backfill)) {
    return DEFAULT_SWEEP_CRON
  }
  const cron = backfill.sweep_cron
  return typeof cron === 'string' ? cron : DEFAULT_SWEEP_CRON
}

/**
 * Walk the transcript root, project each session, and yield one
 * `ai_gateway.projected_exchange` item per session. One item per
 * session keeps the materializer's per-call dedup state whole, so a
 * conversation's `previous_message_id` chain is never split across
 * items.
 *
 * @param {{
 *   ctx: BackfillRunContext,
 *   homeDir: string,
 *   projectsDir: string,
 *   extraProjectsDirs?: string[],
 *   stateFile: string,
 *   clientName: string,
 *   pluginName: string,
 *   deriveRepo: (cwd: string | undefined) => Promise<{ git_remote?: string, repo_root?: string }>,
 *   resolver: UsagePolicyResolver,
 *   sweepFingerprints: Map<string, FileFingerprint>,
 *   transcriptFolders: Map<string, TranscriptFolders>,
 *   transcriptSessions: Map<string, FileFingerprint & { session?: string }>,
 *   ignoredSessions?: Set<string>,
 * }} args
 * @returns {AsyncGenerator<BackfillItem | BackfillEvent>}
 */
async function* runClaudeBackfill(args) {
  const { ctx, projectsDir, extraProjectsDirs, stateFile, clientName, pluginName, deriveRepo, resolver, sweepFingerprints, transcriptFolders, transcriptSessions } = args
  const { ignoredSessions } = args
  refreshSessionIgnores(ignoredSessions)
  // The fork fingerprints of the ignored sessions, read once per run: a fork
  // the managed hook never saw (hooks off, a fork made before this release)
  // carries an ignored conversation under an id the drop set does not hold.
  // @ref LLP 0637#backfill [implements]: the import applies the hook's match
  const forkFingerprints = ignoredSessions instanceof SessionIgnoreSet ? loadSessionForkFingerprints(ignoredSessions.stateDir) : []
  const log = ctx.log
  const window = resolveWindow(ctx)
  // Many sessions share a cwd (the same repo, often the same checkout), and
  // each derivation shells git; memoize per cwd so a backfill over thousands of
  // sessions runs one git probe per distinct directory, not per session.
  /** @type {Map<string, Promise<{ git_remote?: string, repo_root?: string }>>} */
  const repoByCwd = new Map()
  // How many folders were asked about and how long that took in all. Each
  // lookup runs git, so a history spread over many folders (one worktree per
  // session, say) spends its time here, and the log should say so.
  let repoProbes = 0
  let repoProbeMs = 0
  /** @param {string | undefined} cwd */
  const deriveRepoCached = (cwd) => {
    if (!cwd) return Promise.resolve({})
    let pending = repoByCwd.get(cwd)
    if (!pending) {
      repoProbes += 1
      const started = Date.now()
      pending = Promise.resolve(deriveRepo(cwd)).finally(() => { repoProbeMs += Date.now() - started })
      repoByCwd.set(cwd, pending)
    }
    return pending
  }

  log.info('claude.backfill.scan_started', {
    component: 'plugin.claude.backfill',
    operation: 'backfill.scan',
    projects_dir: projectsDir,
    desktop_3p_dirs: extraProjectsDirs?.length ?? 0,
    sweep: ctx.sweep === true,
    ...(window.sinceMs !== undefined ? { since: new Date(window.sinceMs).toISOString() } : {}),
    ...(window.untilMs !== undefined ? { until: new Date(window.untilMs).toISOString() } : {}),
    status: 'ok',
  })

  /** @type {SessionContextRecord[]} */
  let sessionRecords = []
  /** @type {unknown} */
  let recordsError
  const recordsNow = createSessionContextReader(stateFile, (err) => { recordsError = err }, true)
  const unread = new Set()
  /** Said once a run. @param {string} name @param {unknown} err */
  const cannotRead = (name, err) => {
    if (unread.has(name)) return
    unread.add(name)
    const kind = name === stateFile ? 'session_context_read_failed' : 'transcript_read_failed'
    log.warn(`claude.backfill.${kind}`, {
      component: 'plugin.claude.backfill',
      operation: 'backfill.scan',
      source_path: name,
      held_back: 'chat names, lines without a folder, and text brought in from elsewhere',
      status: 'error',
      error_kind: kind,
      error: errMessage(err),
    })
  }

  let filesSeen = 0
  let filesRead = 0
  let filesUnchanged = 0
  let filesFailed = 0
  /** @type {Array<{ filePath: string, inContainer: boolean, fingerprint?: { ino: number, size: number, mtimeMs: number } }>} */
  const candidates = []
  /** @type {Map<string, FileFingerprint | undefined>} */
  const presentPaths = new Map()
  for (const found of walkRootsWithOrigin(projectsDir, extraProjectsDirs)) {
    if (presentPaths.has(found.filePath)) continue
    presentPaths.set(found.filePath, undefined)
    filesSeen += 1
    if (!ctx.sweep) {
      candidates.push(found)
      continue
    }
    let fingerprint
    try {
      fingerprint = await transcriptFingerprint(found.filePath)
      presentPaths.set(found.filePath, fingerprint)
    } catch {
      filesFailed += 1
      continue
    }
    if (sameFingerprint(sweepFingerprints.get(found.filePath), fingerprint)) {
      filesUnchanged += 1
      continue
    }
    candidates.push({ ...found, fingerprint })
  }
  if (ctx.sweep) {
    for (const known of [sweepFingerprints, transcriptFolders, transcriptSessions]) {
      for (const filePath of known.keys()) if (!presentPaths.has(filePath)) known.delete(filePath)
    }
  }
  // A session's own transcript right before those of its subagents, so it is not read twice.
  candidates.sort((a, b) => a.filePath.replace(/\.jsonl$/, '') < b.filePath.replace(/\.jsonl$/, '') ? -1 : 1)

  // A failed ownership read is not evidence that these are Claude sessions.
  // Stop before yielding any rows, so repairing a locked or drifted store
  // cannot turn an OpenCode opt-out into a Claude-attributed export.
  let openCodeSessions
  try {
    openCodeSessions = candidates.length === 0 ? new Set() : await readOpenCodeClaudeSessions(args.homeDir, ctx.env)
  } catch (err) {
    // A runtime code or this module's fixed token, never the message: SQLite
    // and filesystem messages can carry paths or record contents.
    const code = /** @type {{ code?: unknown }} */ (err)?.code
    const message = err instanceof Error ? err.message : ''
    const errorCode = typeof code === 'string' ? code : /^opencode_ownership_[a-z_]+$/.test(message) ? message : 'unknown'
    log.error('claude.backfill.ownership_read_failed', {
      component: 'plugin.claude.backfill', operation: 'ownership_gate',
      owner_client: 'opencode', error_kind: 'ownership_read_failed', status: 'error',
      error_code: errorCode,
    })
    const nodeStep = errorCode === 'opencode_ownership_sqlite_unavailable' ? ' This needs Node 22.13 or newer.' : ''
    throw new Error(`Claude history import stopped: could not read OpenCode's session list (${errorCode}), so it cannot tell OpenCode's Claude sessions from your own. The next run retries.${nodeStep}`)
  }

  // A current mapping can name a fork rather than its original transcript.
  // Read that file first so its native forkedFrom IDs gate the ancestors
  // before they could be projected. Each file is still read only once.
  /** @type {Map<string, number> | undefined} */
  let bySessionFile
  /** @type {number[]} */
  const priority = []
  const prioritized = new Set()
  let next = 0
  /** @param {string} id */
  function prioritize(id) {
    // Ordinary Claude-only scans allocate no filename index or visited set.
    if (!bySessionFile) {
      bySessionFile = new Map()
      for (let index = 0; index < candidates.length; index++) {
        bySessionFile.set(path.basename(candidates[index].filePath, '.jsonl'), index)
      }
    }
    const index = bySessionFile.get(id)
    if (index !== undefined && index >= next && !prioritized.has(index)) priority.push(index)
  }
  for (const id of openCodeSessions) prioritize(id)
  /** @param {string} id */
  function ownSession(id) {
    if (openCodeSessions.has(id)) return
    if (openCodeSessions.size >= 65536) throw new Error('OpenCode ownership session budget exceeded; Claude history import stopped')
    openCodeSessions.add(id)
    prioritize(id)
  }
  function* orderedCandidates() {
    for (;;) {
      const index = priority.pop()
      if (index !== undefined) {
        if (index < next || prioritized.has(index)) continue
        prioritized.add(index)
        yield candidates[index]
      } else {
        if (next >= candidates.length) return
        const index = next++
        if (!prioritized.delete(index)) yield candidates[index]
      }
    }
  }

  // Subagent → spawning tool call: one scan per transcript root builds
  // the agent-id → toolUseId map from the `agent-<id>.meta.json` sidecars,
  // so backfilled subagent rows carry the same `spawned_by_tool_use_id`
  // provenance live capture stamps. The Desktop 3p sandbox trees are
  // scanned too: their sidecars live beside their transcripts, and a
  // container session's subagent rows deserve the same provenance as any
  // other backfilled session. Agent ids are unique, so a plain merge is
  // safe; the primary tree wins a collision.
  const agentMeta = new Map()
  if (candidates.length > 0) {
    for (const [agentId, meta] of loadAgentMeta({ projectsDir })) agentMeta.set(agentId, meta)
    for (const extraDir of extraProjectsDirs ?? []) {
      for (const [agentId, meta] of loadAgentMeta({ projectsDir: extraDir })) {
        if (!agentMeta.has(agentId)) agentMeta.set(agentId, meta)
      }
    }
  }

  const roots = [projectsDir, ...extraProjectsDirs ?? []].map((dir) => path.join(dir, path.sep))
  /** What a transcript's place says of its chat stands below the root: a home can lie in a directory of any name. @param {string} filePath */
  const belowRoot = (filePath) => filePath.slice(roots.find((root) => filePath.startsWith(root))?.length ?? 0)
  /** @param {string} filePath */
  const isSubagentFile = (filePath) => isSubagentPlace(belowRoot(filePath))
  /** @type {Map<string, string[]>} the transcripts of each session, those of its subagents too */
  const filesBySession = new Map()
  for (const [filePath, fingerprint] of candidates.length > 0 ? presentPaths : []) {
    for (const session of await sessionsOf(filePath, path.basename(chatOf(belowRoot(filePath))), fingerprint, transcriptSessions)) {
      const files = filesBySession.get(session)
      if (files) files.push(filePath)
      else filesBySession.set(session, [filePath])
    }
  }
  /** @type {Map<string, { folders: Set<string>, records: SessionContextRecord[], unread: boolean }>} */
  const foldersBySession = new Map()
  /**
   * The folders that the transcripts and the records of a session name, and
   * what could not be read. Looked up when the session's own transcript has
   * been read: a subagent whose answer stands in it is there by now. For a
   * subagent's transcript only the session's own is looked at again: what the
   * chat sent it stands behind the chat's own line.
   *
   * What is there and cannot be read may name a closed folder.
   *
   * @ref LLP 0654#unread [implements]: one answer for the hook's records, a transcript and the directory of the subagents
   * @param {string} session one the transcript has lines of
   * @param {string} filePath the transcript just read
   * @param {FileFingerprint} fingerprint taken before that
   * @param {Set<string>} own the folders it names
   */
  const foldersOfSession = async (session, filePath, fingerprint, own) => {
    const earlier = isSubagentFile(filePath) ? foldersBySession.get(session) : undefined
    const known = earlier ?? { folders: new Set(), records: [], unread: false }
    foldersBySession.set(session, known)
    for (const cwd of own) known.folders.add(cwd)
    let files = filesBySession.get(session) ?? []
    if (earlier) files = files.filter((other) => !isSubagentFile(other))
    else {
      recordsError = undefined
      const records = await recordsNow()
      if (recordsError === undefined) sessionRecords = records
      else {
        cannotRead(stateFile, recordsError)
        known.unread = true
      }
      known.records = sessionRecords.filter((record) => record.session_id === session).reverse()
      const place = belowRoot(filePath)
      const dir = path.join(filePath.slice(0, filePath.length - place.length), chatOf(place), 'subagents')
      try {
        files = [...new Set([...files, ...walkTranscriptRoots([dir], true)])]
      } catch (err) {
        cannotRead(dir, err)
        known.unread = true
      }
      if (files.length > 1) transcriptFolders.set(filePath, { fingerprint, folders: own })
    }
    for (const other of files) {
      if (other === filePath) continue
      try {
        const now = await transcriptFingerprint(other)
        let named = transcriptFolders.get(other)
        if (!named || !sameFingerprint(named.fingerprint, now)) {
          named = { fingerprint: now, folders: new Set() }
          await loadTranscriptFile(other, addFolder.bind(undefined, named.folders), true)
          transcriptFolders.set(other, named)
        }
        for (const cwd of named.folders) known.folders.add(cwd)
      } catch (err) {
        cannotRead(other, err)
        known.unread = true
      }
    }
    return known
  }

  let sessionsProjected = 0
  let messagesProjected = 0
  let sessionsGated = 0
  let sessionsIgnored = 0
  /** @type {Map<string, number>} */
  const unclaimedEntrypoints = new Map()

  for (const { filePath, inContainer, fingerprint } of orderedCandidates()) {
    if (ctx.signal?.aborted) break
    // Lets an interactive caller show how far a large import has got.
    yield { type: 'event', event: 'progress', attributes: { files_done: filesRead, files_total: candidates.length, source_path: filePath, repo_probes: repoProbes, repo_probe_ms: repoProbeMs } }
    filesRead += 1
    // Read before this file yields anything, so the stamp below can tell a
    // written session from a consumed and dropped one.
    const failedBefore = ctx.itemsFailed ?? 0
    /** @type {TranscriptEntry[]} */
    let entries
    /** @type {Set<string>} */
    const own = new Set()
    /** @type {Map<string, Awaited<ReturnType<typeof foldersOfSession>>>} */
    const known = new Map()
    /** @type {Map<string, Set<string>>} */
    const forks = new Map()
    const transcriptOwnedSessions = new Set()
    /** @type {Set<string> | undefined} */
    let toolEvidenceSessions
    try {
      const readAt = fingerprint ?? await transcriptFingerprint(filePath)
      entries = await loadTranscriptFile(filePath, row => {
        addFolder(own, row)
        const evidence = openCodeTranscriptSession(row)
        if (evidence?.launched) transcriptOwnedSessions.add(evidence.sessionId)
        else if (evidence) (toolEvidenceSessions ??= new Set()).add(evidence.sessionId)
        if (!isPlainObject(row) || typeof row.sessionId !== 'string' || !isPlainObject(row.forkedFrom)
            || typeof row.forkedFrom.sessionId !== 'string') return
        const parent = row.forkedFrom.sessionId
        if (forks.get(row.sessionId)?.has(parent)) return
        for (const [a, b] of [[row.sessionId, parent], [parent, row.sessionId]]) {
          const neighbors = forks.get(a) ?? new Set()
          neighbors.add(b)
          forks.set(a, neighbors)
        }
      }, true)
      for (const { sessionId } of entries) if (!known.has(sessionId)) known.set(sessionId, await foldersOfSession(sessionId, filePath, readAt, own))
    } catch (err) {
      cannotRead(filePath, err)
      filesFailed += 1
      continue
    }
    // A fork's transcript replays the call that spawned it; the parent's file holds the call (#3056).
    entries = withoutForkSpawnCopies(entries, agentMeta)

    // Evidence rows such as `api-request-shape` carry no entrypoint, so read
    // the session's the way the entrypoint gate below does.
    for (const id of toolEvidenceSessions ?? []) {
      if (!transcriptOwnedSessions.has(id)
          && openCodeToolEvidenceApplies(sessionEntrypoint(entries.filter(entry => entry.sessionId === id)))) {
        transcriptOwnedSessions.add(id)
      }
    }
    for (const id of transcriptOwnedSessions) ownSession(id)
    const pending = [...forks.keys()].filter(id => openCodeSessions.has(id))
    const reached = new Set(pending)
    while (pending.length) {
      const id = /** @type {string} */ (pending.pop())
      ownSession(id)
      for (const neighbor of forks.get(id) ?? []) {
        if (reached.has(neighbor)) continue
        reached.add(neighbor)
        pending.push(neighbor)
      }
    }

    for (const [sessionId, sessionEntries] of groupBySession(entries)) {
      // @ref LLP 0589#single-producer [implements]: OpenCode's native lane owns these turns even when its adapter is switched off
      if (openCodeSessions.has(sessionId)) {
        sessionsGated += 1
        log.info('claude.backfill.foreign_session_drop', {
          component: 'plugin.claude.backfill', operation: 'ownership_gate',
          session_id: sessionId, owner_client: 'opencode',
          reason: transcriptOwnedSessions.has(sessionId) ? 'transcript_provenance' : 'native_session_ownership',
          status: 'ok',
        })
        continue
      }
      // Claude Code writes the transcript whatever the live drop decided, and
      // the live drop wrote no row, so `part_id` dedupe cannot absorb a
      // re-import. Before projection, so an ignored session costs one
      // `Set.has` and no window filter, projection, or git probe.
      // @ref LLP 0395#sweep-consults-the-set [implements]: the automatic sweep
      // shares the recorder's process, so it shares the recorder's drop set
      if (ignoredSessions?.has(sessionId)) {
        sessionsIgnored += 1
        log.info('claude.backfill.session_ignore_drop', {
          component: 'plugin.claude.backfill',
          operation: 'usage_policy_drop',
          policy_source: 'session_opt_out',
          session_id: sessionId,
          sweep: ctx.sweep === true,
          status: 'ok',
        })
        continue
      }
      if (forkFingerprints.length > 0 && isForkOfIgnoredSession(forkFingerprints, sessionEntries, sessionId)) {
        sessionsIgnored += 1
        log.info('claude.backfill.session_ignore_drop', {
          component: 'plugin.claude.backfill',
          operation: 'usage_policy_drop',
          policy_source: 'fork_of_ignored_session',
          session_id: sessionId,
          sweep: ctx.sweep === true,
          status: 'ok',
        })
        continue
      }

      const record = pickLatestMatching(sessionRecords, { sessionId, transcriptPath: filePath })

      // @ref LLP 0050 [implements]: capture-seam drop for backfill, before
      // projecting or writing (LLP 0049#requirements R1).
      // @ref LLP 0654#line-folder [implements]: each line is judged by its own folder, so a chat that changed folders is taken in part
      /** @type {Map<string, ResolveResult>} */
      const policies = new Map()
      /** @param {string} cwd */
      const policyOf = (cwd) => {
        const policy = policies.get(cwd) ?? resolver.resolve(cwd)
        policies.set(cwd, policy)
        return policy
      }
      // Decided on the whole session: a window may cut the line that says
      // where a later one belongs.
      const { folders, records, unread: missing } = known.get(sessionId) ?? { folders: own, records: [], unread: false }
      const alone = !filesBySession.get(sessionId)?.some((other) => other !== filePath && !isSubagentFile(other))
      const { strictest, waiting, nameless } = nameLineFolders(sessionEntries, policyOf, folders, alone, records, missing)
      const windowed = filterByWindow(sessionEntries, window)
      const ignored = windowed.filter((entry) => entry.cwd && policyOf(entry.cwd).class === 'ignore')
      if (ignored.length > 0) {
        const policy = policyOf(/** @type {string} */ (ignored[0].cwd))
        // A fail-safe clamp (declared token unimplemented) escalates to warn
        // so an operator can tell it from an intended ignore (R3 SHOULD).
        log[policy.warn ? 'warn' : 'info']('claude.backfill.usage_policy_drop', {
          component: 'plugin.claude.backfill',
          operation: 'usage_policy_drop',
          session_id: sessionId,
          lines_dropped: ignored.length,
          declared: policy.declared,
          governed_by: policy.governedBy,
          status: 'ok',
          ...(policy.warn ? { warn: policy.warn } : {}),
        })
      }
      /** @param {TranscriptEntry} entry */
      const wanted = (entry) => !waiting.has(entry) && !(entry.cwd && policyOf(entry.cwd).class === 'ignore')
      // @ref LLP 0624#scoped [implements]: a folder-limited import skips a session with no line in that folder before projecting it
      const { folder } = ctx
      if (!windowed.some((entry) => wanted(entry) && (!folder || (entry.cwd && isEqualOrDescendant(path.resolve(entry.cwd), folder))))) continue

      // Claude Desktop writes its sessions into THIS transcript tree, tagged
      // `entrypoint: "claude-desktop"`. Importing them because they happen to
      // live under `~/.claude/projects` captures a client the user may never
      // have opted into, and files it under the wrong client. Read the
      // entrypoint from the whole session, not `windowed`: the field rides
      // most lines but the window could clip the ones that carry it.
      // A session from the 3p container is Desktop's by ROOT, whatever its
      // tag says: the value classifier fails open on an absent or drifted
      // value, which over a foreign container is the wrong direction.
      // Container admission takes the runner's plugin-list predicate, not
      // the owners map, so it works whether or not Desktop declares any
      // entrypoint value.
      // @ref LLP 0140#gate-before-projection [implements]: a session owned by an unconfigured client is skipped before projection, like the usage-policy drop above
      const entrypoint = sessionEntrypoint(sessionEntries)
      const owners = ctx.entrypointOwners ?? new Map()
      const owned = inContainer
        ? classifyContainerSession(DESKTOP_3P_CONTAINER_OWNER, ctx.isPluginConfigured)
        : classifyTranscriptEntrypoint(entrypoint, owners, clientName, ctx.isPluginDetached?.(pluginName) !== true)
      if (!owned.import) {
        sessionsGated += 1
        log.info('claude.backfill.entrypoint_not_configured', {
          component: 'plugin.claude.backfill',
          operation: 'entrypoint_gate',
          session_id: sessionId,
          entrypoint,
          owner_client: owned.owner?.client,
          owner_plugin: owned.owner?.plugin,
          status: 'ok',
        })
        continue
      }
      // Unknown entrypoints fail open (see `classifyTranscriptEntrypoint`).
      // Collected per distinct value and reported once at scan_complete rather
      // than per session: a value no plugin claims is a property of the install,
      // not of each conversation, and per-session logging buried the two real
      // gate decisions under one line per transcript.
      if (entrypoint && !owned.owner) {
        unclaimedEntrypoints.set(entrypoint, (unclaimedEntrypoints.get(entrypoint) ?? 0) + 1)
      }

      const exchange = await projectedExchangeFromEntries({
        sessionId,
        entries: windowed,
        clientName: owned.clientName,
        record,
        agentMeta,
        deriveRepo: deriveRepoCached,
        wanted,
      })
      if (!exchange) continue

      // @ref LLP 0556#updates: title records have no timestamp and must be
      // read from the whole file, including records outside the message window.
      // @ref LLP 0654#carried [implements]: a name speaks of the whole chat, so it belongs to the strictest folder in it
      let title
      let titleRevision = 0
      for (const entry of nameless ? [] : sessionEntries) {
        if (!entry.session_title) continue
        titleRevision++
        if (entry.session_title_kind === 'custom-title' || title?.kind !== 'custom-title') {
          title = { value: entry.session_title, kind: entry.session_title_kind, revision: titleRevision }
        }
      }
      const titleCaptured = title ? captureSessionTitle(exchange, title.value, {
        updatedAt: new Date((fingerprint ?? await transcriptFingerprint(filePath)).mtimeMs).toISOString(),
        revision: String(title.revision),
      }) : false
      if (titleCaptured && strictest && policyOf(strictest).class !== 'full') {
        exchange.messages[exchange.messages.length - 1].cwd = strictest
      }

      sessionsProjected += 1
      messagesProjected += exchange.messages.length
      log.debug('claude.backfill.session_projected', {
        component: 'plugin.claude.backfill',
        operation: 'backfill.project',
        session_id: sessionId,
        message_count: exchange.messages.length,
        title_captured: titleCaptured,
        status: 'ok',
      })

      yield projectedExchangeItem(exchange, {
        client_name: owned.clientName,
        source_path: filePath,
        native_id: sessionId,
      })
    }
    // The generator resumes here only after the runner has consumed every
    // session yielded from this file. A file that changed while it was read
    // retains the pre-read size/mtime and is therefore eligible next tick.
    //
    // Consumed is not written: the runner's non-throwing failure paths skip
    // the append and resume us anyway. They are misconfigurations an operator
    // repairs without restarting the daemon, and this map lives for the
    // process, so a stamp there would hide the file until a restart.
    // @ref LLP 0359#file-fingerprints [constrained-by]: the map is deliberately
    // not durable, so stamping a file nothing wrote hides it until a restart
    if (ctx.sweep && fingerprint && (ctx.itemsFailed ?? 0) === failedBefore) {
      sweepFingerprints.set(filePath, fingerprint)
    }
  }

  if (!ctx.sweep && unread.size > 0) {
    const [first] = unread
    yield { type: 'event', event: 'import_unavailable', attributes: { note: `Some Claude messages were held back. Make this readable, then run the import again: ${first}${unread.size > 1 ? ` and ${unread.size - 1} more` : ''}` } }
  }
  log.info('claude.backfill.scan_complete', {
    component: 'plugin.claude.backfill',
    operation: 'backfill.scan',
    files_seen: filesSeen,
    files_read: filesRead,
    files_unchanged: filesUnchanged,
    files_failed: filesFailed,
    sessions_projected: sessionsProjected,
    messages_projected: messagesProjected,
    // How many sessions the entrypoint gate held back, so a run that imports
    // less than expected says why in its own summary line rather than
    // requiring a log trawl.
    sessions_gated: sessionsGated,
    // Beside it, and for the same reason: what the live opt-out held back.
    sessions_ignored: sessionsIgnored,
    repo_probes: repoProbes,
    repo_probe_ms: repoProbeMs,
    ...(unclaimedEntrypoints.size > 0
      ? {
        unclaimed_entrypoints: [...unclaimedEntrypoints]
          .map(([value, count]) => `${value}=${count}`)
          .join(','),
      }
      : {}),
    status: 'ok',
  })
}

/** @param {string} filePath */
async function transcriptFingerprint(filePath) {
  const stat = await fsp.stat(filePath)
  return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs }
}

/**
 * @param {{ ino: number, size: number, mtimeMs: number } | undefined} a
 * @param {{ ino: number, size: number, mtimeMs: number }} b
 */
function sameFingerprint(a, b) {
  return !!a && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
}

/**
 * Walk the shared projects tree, then the Desktop 3p sandbox trees, tagging
 * each file with which kind of root it came from. The tag is what lets the
 * gate key admission on the root for container sessions
 * (`classifyContainerSession`) instead of on the entrypoint value inside
 * them, which fails open when absent or drifted.
 *
 * @param {string} projectsDir
 * @param {string[] | undefined} extraProjectsDirs
 * @returns {Generator<{ filePath: string, inContainer: boolean }>}
 */
function* walkRootsWithOrigin(projectsDir, extraProjectsDirs) {
  for (const filePath of walkTranscriptRoots([projectsDir])) yield { filePath, inContainer: false }
  for (const filePath of walkTranscriptRoots(extraProjectsDirs ?? [])) yield { filePath, inContainer: true }
}

/**
 * Is this session a copy of an ignored one: does it carry a line an ignored
 * session wrote itself? The hook's test, on lines already parsed, so a fork
 * the hook never saw is not imported with the conversation it copied.
 *
 * @param {Array<{ id: string, head: string[], own: string[] }>} fingerprints
 * @param {TranscriptEntry[]} entries
 * @param {string} sessionId
 * @returns {boolean}
 */
function isForkOfIgnoredSession(fingerprints, entries, sessionId) {
  /** @type {Set<string>} */
  const uuids = new Set()
  for (const entry of entries) if (entry.provider_uuid) uuids.add(entry.provider_uuid)
  return forkAncestorIdsOfUuids(fingerprints, uuids, sessionId).length > 0
}

/**
 * Group entries by native session id. A transcript file is named for
 * its session, but grouping on the entry stays correct even if a file
 * ever interleaves sessions. Insertion order follows the
 * timestamp-sorted entries.
 *
 * @param {TranscriptEntry[]} entries
 * @returns {Map<string, TranscriptEntry[]>}
 */
function groupBySession(entries) {
  /** @type {Map<string, TranscriptEntry[]>} */
  const bySession = new Map()
  for (const entry of entries) {
    const list = bySession.get(entry.sessionId)
    if (list) list.push(entry)
    else bySession.set(entry.sessionId, [entry])
  }
  return bySession
}

/** Tools whose results speak only of the folder they were called in, or of none. */
const FILE_TOOLS = ['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Grep', 'Glob', 'AskUserQuestion', 'WebSearch', 'WebFetch', 'TodoWrite']
/** Those that cannot change it either. A subagent has a folder of its own. */
const KEEPING_TOOLS = new Set([...FILE_TOOLS, 'Agent', 'Task'])
/** Tools whose results speak only of the folder they ran in, or of the one a shell command went to. */
const OWN_FOLDER_TOOLS = new Set([...FILE_TOOLS, 'Bash'])

/**
 * Does a call name a file that Claude Code wrote an earlier result to: the
 * output of a background task, or a result that was too long for the chat?
 *
 * @param {Record<string, unknown>} input
 */
function namesSavedResult({ command, file_path, path, glob }) {
  const text = [command, file_path, path, glob].join(' ')
  return /\btool-results\b/.test(text) || (/\btasks\b/.test(text) && /\.output\b/.test(text)) || /(^|[\\/])tasks[\\/]?$/.test(String(path))
}

/** Tags of what Claude Code adds, wherever they stand, in a line of the person too. */
const CLIENTS_TAG = /<(task-notification|system-reminder|teammate-message|local-command-(caveat|stdout|stderr)|bash-(stdout|stderr)|user-prompt-submit-hook)[\s>]/
/** Tags that open a line the person sent, where Claude Code did not mark who did. */
const PERSONS_TAG = /^\s*<(pasted_content|command-message|command-name|bash-input)[\s>]/

/**
 * Give every line of a session the folder it belongs to, in its `cwd`. Returns
 * the strictest folder of the session, the lines that are not to be taken yet,
 * and whether its name stays out. A closed folder is an ignored or a local-only one.
 *
 * A line that speaks only of its own folder belongs to that one, and every
 * other line to the strictest the session names. The result of a tool that can
 * change the folder may name the one before or the one after, so it takes the
 * folders up to the reply too, and waits for it, with the other lines that can
 * repeat it. In a session that names no closed folder no line changes its class.
 *
 * Needs the entries in time order, as `loadTranscriptFile` returns them. Cost:
 * a fixed number of steps for each of them, and one policy question a folder.
 *
 * @ref LLP 0654#line-folder [implements]
 * @ref LLP 0654#carried [implements]: a line never gets a more open folder than what it carries
 * @param {TranscriptEntry[]} entries
 * @param {(cwd: string) => ResolveResult} policyOf
 * @param {Set<string>} folders all that the transcripts of the session name
 * @param {boolean} alone the chat has no other transcript of its own
 * @param {SessionContextRecord[]} records those of the session, newest first
 * @param {boolean} unread not everything that could name a folder could be read
 * @returns {{ strictest: string | undefined, waiting: Set<TranscriptEntry>, nameless: boolean }}
 */
function nameLineFolders(entries, policyOf, folders, alone, records, unread) {
  /** @param {string | undefined} a @param {string | undefined} b @returns {string | undefined} `a`, unless `b` is stricter */
  const stricter = (a, b) => !a || (b && b !== a && CLASS_RANK[policyOf(b).class] > CLASS_RANK[policyOf(a).class]) ? b : a
  /** @type {string | undefined} */
  let strictest
  for (const { cwd } of entries) strictest = stricter(strictest, cwd)
  for (const { cwd } of records) strictest = stricter(strictest, cwd)
  // An open folder of another transcript does not say where this one was.
  for (const cwd of folders) if (policyOf(cwd).class !== 'full') strictest = stricter(strictest, cwd)

  /** @type {Map<string, ToolCall>} read ahead of the lines: a call can sort behind its result */
  const calls = new Map()
  /** @type {Set<string | undefined>} the messages with a call that can change the folder */
  const moving = new Set()
  /** @type {Map<string, number>} the place of the first call of each message */
  const places = new Map()
  for (const [at, { content, cwd, messageId }] of entries.entries()) {
    for (const block of Array.isArray(content) ? content : []) {
      if (!isPlainObject(block) || block.type !== 'tool_use' || typeof block.id !== 'string') continue
      const name = String(block.name)
      const input = isPlainObject(block.input) ? block.input : {}
      const own = OWN_FOLDER_TOOLS.has(name) && !namesSavedResult(input)
      if (messageId && !places.has(messageId)) places.set(messageId, at)
      calls.set(block.id, { own, cwd, messageId, at: places.get(messageId ?? '') ?? at })
      if (!KEEPING_TOOLS.has(name)) moving.add(messageId)
    }
  }
  /** @type {Set<TranscriptEntry>} */
  const waiting = new Set()
  const first = entries.find((entry) => entry.role && (entry.is_compact_summary || speaksForItself(entry, calls)))
  // It sums up a chat that is not here, and nothing says where that was.
  const opens = !!first?.is_compact_summary && alone
  if (first && opens) waiting.add(first)
  // `held` are the results that wait and the lines behind them, `since` is the
  // first call of those results, `visits` the last line in a folder of each class.
  /** @type {Map<string, { last?: string, held: TranscriptEntry[], since: number, calledBy: Set<string>, visits: Map<string, { at: number, cwd: string }> }>} */
  const threads = new Map()
  for (const [at, entry] of entries.entries()) {
    const of = entry.agent_id ?? String(!!entry.is_sidechain)
    let thread = threads.get(of)
    if (!thread) threads.set(of, thread = { held: [], since: Infinity, calledBy: new Set(), visits: new Map() })
    if (unread && !entry.cwd) waiting.add(entry)
    const own = entry.cwd ?? stricter(thread.last, strictest)
    entry.cwd = thread.last = own
    if (own) thread.visits.set(policyOf(own).class, { at, cwd: own })
    // Another call of the same message is not yet the reply to its results.
    if (thread.held.length > 0 && entry.role === 'assistant' && !thread.calledBy.has(entry.messageId ?? '')) {
      const visits = [...thread.visits.values()].filter((visit) => visit.at >= thread.since)
      for (const held of thread.held) for (const { cwd } of visits) held.cwd = stricter(held.cwd, cwd)
      thread.held = []
      thread.since = Infinity
      thread.calledBy.clear()
    }
    let holds = false
    if (entry.role && !speaksForItself(entry, calls)) {
      entry.cwd = stricter(own, strictest)
      if (unread) waiting.add(entry)
      holds = thread.held.length > 0
    }
    for (const id of resultIds(entry)) {
      const call = calls.get(id)
      if (call) entry.cwd = stricter(entry.cwd, call.cwd ?? strictest)
      if (call && !moving.has(call.messageId)) continue
      thread.since = Math.min(thread.since, at, call?.at ?? at)
      if (call?.messageId) thread.calledBy.add(call.messageId)
      holds = true
    }
    if (holds) thread.held.push(entry)
  }
  for (const { held } of threads.values()) for (const entry of held) waiting.add(entry)
  return { strictest, waiting, nameless: opens || unread || (!!strictest && policyOf(strictest).class === 'ignore') }
}

/**
 * Does a line speak only of its own folder? What the assistant wrote and called
 * does, what the person sent, and the results of the tools on the list. A line
 * of any other kind, a new one too, can repeat something from elsewhere, and
 * one block of that kind is enough.
 *
 * Claude Code says who sent a line from 2.1.241 on, and a line without a mark
 * is its own. Before that, what it adds itself begins with a tag. A mark nobody
 * knows is not the person's.
 *
 * @ref LLP 0654#carried [implements]: the list names what is safe, by name
 * @param {TranscriptEntry} entry
 * @param {Map<string, ToolCall>} calls
 * @returns {boolean}
 */
function speaksForItself(entry, calls) {
  const { role, content, provider_type, provider_uuid, client_version, is_compact_summary, origin, prompt_source } = entry
  if (role === 'assistant') return provider_type === 'assistant'
  const is_sidechain = entry.is_sidechain || !!entry.agent_id
  const marked = provider_type === 'user' && !entry.is_meta
    && (deriveIsUserInput({ role, is_compact_summary, is_sidechain, client_name: 'claude', client_version, provider_uuid: provider_uuid ?? 'none', attributes: withTurnOrigin(undefined, entry) }) ?? (origin || prompt_source ? false : undefined))
  return (Array.isArray(content) ? content : [{ type: 'text', text: content }]).every((block) => {
    if (!isPlainObject(block)) return false
    if (block.type === 'tool_result') return !!calls.get(String(block.tool_use_id))?.own
    if (!['text', 'image', 'document'].includes(String(block.type))) return false
    const text = String(block.text)
    if (CLIENTS_TAG.test(text)) return false
    return marked ?? (!/^\s*<[a-z]/i.test(text) || PERSONS_TAG.test(text))
  })
}

/** @param {TranscriptEntry} entry @returns {string[]} the calls whose results a line holds */
function resultIds({ content }) {
  if (!Array.isArray(content)) return []
  return content.flatMap((block) => isPlainObject(block) && block.type === 'tool_result' ? String(block.tool_use_id) : [])
}

/** Add the folder a row of a transcript names, also of one that is no message. @param {Set<string>} folders @param {unknown} row */
function addFolder(folders, row) {
  if (isPlainObject(row) && typeof row.cwd === 'string' && row.cwd) folders.add(row.cwd)
}

/** @param {string} place below the root @returns {boolean} older versions of Claude Code wrote a subagent's transcript beside the chat */
const isSubagentPlace = (place) => /.[\\/]subagents[\\/]|(^|[\\/])agent-[^\\/]*$/.test(place)

/** @param {string} place below the root @returns {string} the place of the chat, for a subagent's transcript too */
const chatOf = (place) => /^(.+?)(?:[\\/]subagents[\\/].*|\.jsonl)$/.exec(place)?.[1] ?? place

/**
 * The sessions a transcript belongs to: the one its first line with an id
 * names, and the one of its place and name. They differ in the copy of a chat
 * that went on under a new id, and in a renamed file.
 *
 * @param {string} filePath
 * @param {string} byPlace the session that its place and name say
 * @param {FileFingerprint | undefined} fingerprint
 * @param {Map<string, FileFingerprint & { session?: string }>} known kept between imports, while a file only grows
 * @returns {Promise<Set<string>>}
 */
async function sessionsOf(filePath, byPlace, fingerprint, known) {
  const sessions = new Set([byPlace])
  try {
    const now = fingerprint ?? await transcriptFingerprint(filePath)
    let named = known.get(filePath)
    if (!named || named.ino !== now.ino || (named.session ? named.size > now.size : named.size !== now.size)) {
      named = { ...now, session: await firstSessionId(filePath) }
    }
    known.set(filePath, { ...named, size: now.size })
    if (named.session) sessions.add(named.session)
  } catch { /* the import of the file itself reports it */ }
  return sessions
}

/**
 * Project one session's entries into an `AiGatewayProjectedExchange`.
 * Returns `undefined` when no entry carries a usable message (so the
 * provider skips empty sessions instead of yielding a no-row item).
 *
 * @param {{
 *   sessionId: string,
 *   entries: TranscriptEntry[],
 *   clientName: string,
 *   record: SessionContextRecord | undefined,
 *   agentMeta: Map<string, { tool_use_id: string, fork?: boolean }>,
 *   deriveRepo: (cwd: string | undefined) => Promise<{ git_remote?: string, repo_root?: string }>,
 *   usageCarrier?: 'first' | 'last',
 *   wanted?: (entry: TranscriptEntry) => boolean,
 * }} args `wanted` says that each entry names its own folder, and which of
 *   them to take; without it the whole session belongs to the record's folder
 * @returns {Promise<AiGatewayProjectedExchange | undefined>}
 */
export async function projectedExchangeFromEntries(args) {
  const { sessionId, entries, clientName, record, agentMeta, deriveRepo, usageCarrier = 'last', wanted } = args
  /** @type {AiGatewayProjectedMessage[]} */
  const messages = []
  /** @type {string | undefined} */
  let clientVersion
  /** @type {number | undefined} */
  let startedAtMs
  /** @type {string | undefined} */
  let transcriptCwd
  let position = 0
  /** @type {Array<string | undefined>} the folder of each message taken, with `wanted` */
  const folders = []
  // Usage is a response-level (per API message) figure that Claude Code
  // duplicates onto every block line of an assistant turn. By default record
  // the last block per API message id so usage is stamped on only one block:
  // matching the live projector, so each response contributes usage to exactly
  // one row and live/backfill dedupe onto the same row. @ref LLP 0035#one-carrier
  /** @type {Map<string, number>} */
  const usageIndexByMessageId = new Map()
  entries.forEach((entry, index) => {
    // @ref LLP 0553#usage-carrier: NanoClaw's append-only lane needs a stable carrier before the final block arrives
    if (entry.messageId && (usageCarrier === 'last' || !usageIndexByMessageId.has(entry.messageId))) usageIndexByMessageId.set(entry.messageId, index)
  })
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    // Capture before the message filter: cwd rides every transcript line, not
    // only the ones that project to a message, and it's the only repo signal a
    // pre-0032 session carries.
    if (!transcriptCwd && entry.cwd) transcriptCwd = entry.cwd
    // A line with no API message id is its own single-block message → keep its
    // usage; otherwise only the selected block of the message carries it.
    const stampUsage = !entry.messageId || usageIndexByMessageId.get(entry.messageId) === index
    const message = projectedMessageFromEntry(entry, agentMeta, stampUsage)
    if (!message) continue
    const at = position++
    if (wanted) {
      if (!wanted(entry)) continue
      // Its place in the session, which must not depend on what was left out.
      if (at !== messages.length) message.message_index = at
      folders.push(entry.cwd)
    }
    messages.push(message)
    if (!clientVersion && entry.client_version) clientVersion = entry.client_version
    if (entry.timestampMs !== undefined && (startedAtMs === undefined || entry.timestampMs < startedAtMs)) {
      startedAtMs = entry.timestampMs
    }
  }
  if (messages.length === 0) return undefined

  /** @type {AiGatewayProjectedExchange} */
  const exchange = {
    provider: 'anthropic',
    // @ref LLP 0030#decision: the Claude session id is the session_id
    // partition key; conversation_id is null (no per-thread id). Matches
    // live capture so backfilled and live rows still converge.
    session_id: sessionId,
    // Bead 2 contract: backfilled Claude history is tagged
    // conversation_source = client_name = 'claude'. Live capture derives
    // 'claude_code' / 'api' from the request User-Agent; backfill has no
    // request, and the materializer stamps attributes.gateway.source =
    // 'backfill', which already records the import origin.
    conversation_source: clientName,
    client_name: clientName,
    messages,
  }
  if (startedAtMs !== undefined) exchange.conversation_started_at = new Date(startedAtMs).toISOString()
  if (clientVersion) exchange.client_version = clientVersion
  // The newest line taken names the folder of the session, and only a message
  // from elsewhere names its own. Without per-line folders the record wins and
  // the first line is the fallback, so the rows carry a cwd the join can key on.
  const cwd = wanted ? folders[folders.length - 1] : record?.cwd ?? transcriptCwd
  if (cwd) exchange.cwd = cwd
  folders.forEach((folder, i) => { if (folder !== cwd) messages[i].cwd = folder })
  // @ref LLP 0654#repository [implements]: a record of another folder speaks of this one when both are in its checkout
  const repo = !wanted || cwd === record?.cwd || (cwd && record?.repo_root && isInCheckout(cwd, record.repo_root)) ? record : undefined
  if (repo?.git_branch) exchange.git_branch = repo.git_branch
  // @ref LLP 0032#capture: repo identity rides the same hook-written
  // session-context record as cwd/git_branch; the live projector stamps these
  // too (projector.js), so backfilled and live Claude rows converge identically.
  // Unlike Codex, the Claude hook captures `git rev-parse --show-toplevel`, so
  // repo_root is a verified toplevel and File keys bridge safely.
  if (repo?.git_remote) exchange.git_remote = repo.git_remote
  if (repo?.head_sha) exchange.head_sha = repo.head_sha
  if (repo?.repo_root) exchange.repo_root = repo.repo_root
  // @ref LLP 0032#capture: sessions recorded before the hook captured git
  // identity have a record with no remote; recover it by running git in the
  // recovered cwd. Only when the record didn't already supply a remote, and
  // never head_sha: current HEAD ≠ the session's HEAD (git_repo.js).
  if (cwd && !exchange.git_remote) {
    const derived = await deriveRepo(cwd)
    if (derived.git_remote) exchange.git_remote = derived.git_remote
    if (derived.repo_root && !exchange.repo_root) exchange.repo_root = derived.repo_root
  }
  return exchange
}

/**
 * Project one transcript entry into an `AiGatewayProjectedMessage`.
 * Identity and provenance come from `assignTranscriptIdentity`: the
 * same single-source field copy the live projector applies on a
 * transcript match, so the two paths cannot drift. `role` / `content`
 * come straight from the transcript frame, and this path additionally
 * stamps the per-line model, agent-spawn provenance, usage, and
 * timestamp the live wire capture recovers elsewhere.
 *
 * @param {TranscriptEntry} entry
 * @param {Map<string, { tool_use_id: string, fork?: boolean }>} agentMeta
 * @param {boolean} stampUsage  fold attributes.usage onto this block (true only
 *   for the last block of an API message, so usage lands once per response)
 * @returns {AiGatewayProjectedMessage | undefined}
 */
function projectedMessageFromEntry(entry, agentMeta, stampUsage) {
  const role = entry.role
  if (!role) return undefined

  /** @type {AiGatewayProjectedMessage} */
  const message = {
    role,
    content: /** @type {any} */ (entry.content),
  }
  // Native id only: like the live projector, `previous_message_id` is
  // left to the gateway expansion, which fills the full prior-message
  // chain; the native DAG parent rides `parent_uuid`.
  assignTranscriptIdentity(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (message)), entry)
  // Per-message model: live capture sets one model per exchange, but a
  // backfilled session can switch models mid-stream, so stamp it per assistant
  // line and let the gateway prefer it over the exchange model.
  if (entry.model) message.model = entry.model
  if (entry.agent_id) {
    // Mirror live capture: a subagent row carries the parent-thread tool
    // call that spawned it, read from the agent's `.meta.json` sidecar.
    const spawnedByToolUseId = agentMeta.get(entry.agent_id)?.tool_use_id
    if (spawnedByToolUseId) {
      message.attributes = { claude: { spawned_by_tool_use_id: spawnedByToolUseId } }
    }
  }
  // Mirror live capture: fold the assistant turn's token usage into
  // attributes.usage (anthropic.js owns the cache_*_input_tokens →
  // cache_{read,write}_tokens normalization), but only on the last block of the
  // API message so usage lands once per response. Merged, not assigned, so a
  // subagent's `claude.spawned_by_tool_use_id` above survives. @ref LLP 0035#one-carrier
  const usageAttrs = stampUsage ? anthropicMessageAttributes(entry) : undefined
  if (usageAttrs) message.attributes = { ...(message.attributes ?? {}), ...usageAttrs }
  message.attributes = /** @type {any} */ (withTurnOrigin(withToolUseResult(message.attributes, entry), entry))
  if (entry.timestampMs !== undefined) message.message_created_at = new Date(entry.timestampMs).toISOString()
  return message
}
