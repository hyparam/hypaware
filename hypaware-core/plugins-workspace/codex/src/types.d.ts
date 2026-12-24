import type { AiGatewayProjectedMessage, JsonObject } from '../../../../hypaware-plugin-kernel-types.d.ts'

/**
 * One Codex rollout session recovered from a `~/.codex/sessions/**` file.
 * Both the legacy single-document `{ session, items }` format and the
 * modern line-delimited `{ timestamp, type, payload }` format normalize
 * into this shape so the projector is format-agnostic.
 */
export interface CodexRolloutSession {
  /**
   * The session CONTAINER id, i.e. the `session_id` partition key
   * (`session_meta.session_id`), falling back to `threadId` on a rollout too
   * old to record one. @ref LLP 0030#decision
   */
  sessionId: string
  /**
   * The thread this rollout records (`session_meta.id` / legacy `session.id`),
   * or a deterministic path-derived fallback. Equal to `sessionId` for a root
   * thread; distinct for a subagent one.
   */
  threadId: string
  /** Conversation start in epoch millis, when recoverable. */
  startedAtMs?: number
  /** Workspace directory recorded for the session/turns. */
  cwd?: string
  /** Git remote origin URL (`session_meta.git.repository_url`). */
  gitOriginUrl?: string
  /** Git commit hash at session time (`session_meta.git.commit_hash`). */
  gitCommit?: string
  /** Git branch when the client version records it. */
  gitBranch?: string
  /** Working-tree dirty flag when recorded. */
  gitDirty?: boolean
  /**
   * Sandbox policy label: `turn_context.sandbox_policy.type`, or for Codex
   * 0.169+ the same label derived from `permission_profile` and a built-in
   * `active_permission_profile.id`. Absent when it changed during the session.
   */
  sandbox?: string
  /** Launch surface / originator (`session_meta.originator`). */
  entrypoint?: string
  /** Codex CLI version (`session_meta.cli_version`). */
  clientVersion?: string
  /** Thread provenance, e.g. `user` or `subagent` (`session_meta.thread_source`). */
  threadSource?: string
  /** Parent thread that spawned this subagent (`session_meta.parent_thread_id`). */
  parentThreadId?: string
  /** Model id from the turn contexts. Absent when it changed during the session. */
  model?: string
  /** Configured upstream provider (`session_meta.model_provider`). */
  modelProvider?: string
  /** Base instructions recorded by Codex, not a reconstruction of every request. */
  systemText?: string
  /** Launch source label, e.g. `vscode` (`session_meta.source`). */
  source?: string
  /** Ordered response items recovered from the rollout. */
  items: CodexRolloutItem[]
  /** Stable prefix through the last usage/completion event when native lifecycle events exist. */
  settledItemCount?: number
  /** Guardian Code Mode delivery-evidence records dropped before projection. Absent when none were. */
  deliveryEvidenceSkipped?: number
  /**
   * Completed TurnItems with no projection, by TurnItem type (`other` for a
   * type Codex did not define), in turns projected from TurnItems. Absent when
   * none were.
   */
  completedItemsUnsupported?: Map<string, number>
}

/** The model and sandbox label in force from one rollout line on. */
export interface CodexTurnSettings {
  fromLine: number
  model?: string
  sandbox?: string
}

/** What a rollout says of the folders its text can come from. */
export interface NamedFolders {
  folders: Set<string>
  /** The rollouts or threads it copied from, or goes on from. */
  links: Set<string>
  /** What it copied does not say for each of its turns where that one was. */
  blind: boolean
}

/** What the import remembers of a rollout, to judge the others of its chat. */
export interface RolloutFolders {
  /** The file that `ids` were read from, and its size when it was last seen. */
  ino?: number
  size?: number
  /** Its own ids and those of its session and its parent, from its first record. */
  ids?: string[]
  /** The state of the file that `named` was read from. */
  at?: string
  named?: NamedFolders
}

/** The state of a file that tells whether it changed. */
export interface FileState {
  ino: number
  size: number
  mtimeMs: number
}

/** One recovered rollout response item plus its envelope timestamp. */
export interface CodexRolloutItem {
  /** The response-item payload (OpenAI Responses item shape). */
  payload: Record<string, unknown>
  /** Envelope timestamp in epoch millis, when present (modern JSONL only). */
  timestampMs?: number
  /** Its place among the chat's messages, which does not depend on what is left out. */
  index?: number
  /** The folder it belongs to, when the import judged it. */
  cwd?: string
  /** A checkpoint reduced during parsing, so its replacement snapshot can be freed. */
  projectedMessage?: AiGatewayProjectedMessage
  /**
   * Per-turn token usage recovered from a `token_count` event_msg, already
   * normalized into the gateway's `{ usage: {...} }` attributes shape. Present
   * only on the synthetic marker item the parser inserts at a turn boundary;
   * the projector consumes it to stamp usage onto that turn's assistant
   * message rather than projecting a message of its own.
   */
  usageAttributes?: JsonObject
  /**
   * Set while parsing on an `item_completed` TurnItem, before it is resolved
   * against the turn's response items: the turn and thread it completed in.
   */
  completed?: { turnId: string, threadId?: string }
  /** The TurnItem type a normalized completed item came from, e.g. `AgentMessage`. */
  turnItemType?: string
  /** The settings of the item's turn, only when they changed during the session. */
  settings?: CodexTurnSettings
}

/**
 * Resolves a Codex **thread's** `cwd` from its rollout `session_meta` line, the
 * live projector's fallback when the request carries no in-band cwd (the
 * ChatGPT-subscription route). Injectable so the projector can be tested
 * without a real sessions tree.
 */
export interface RolloutCwdResolver {
  /**
   * The rollout-recorded cwd for the THREAD `threadId`
   * (`session_meta.payload.id`, the id a rollout file name embeds), or
   * `undefined` when unknown. Passing the session CONTAINER instead resolves the
   * root thread's cwd for every subagent thread in it. @ref LLP 0083#decision
   */
  resolve(threadId: string): string | undefined
}

/**
 * A directory entry as far as the rollout scan needs it: the structural subset
 * of `node:fs`'s `Dirent` the walk touches. Declared so the reader can be
 * injected (and its calls counted) in tests without pulling the whole fs type.
 */
export interface RolloutDirent {
  name: string
  isDirectory(): boolean
  isFile(): boolean
}

/**
 * Construction options for {@link RolloutCwdResolver}. The clock, TTL, and
 * directory reader are injectable so the negative-cache staleness bound and the
 * newest-first bounded walk are both deterministically testable.
 */
export interface RolloutCwdResolverOptions {
  /** Root of the Codex sessions tree (`~/.codex/sessions`). */
  sessionsDir: string
  /** Injectable clock in ms for the negative-cache TTL; defaults to `Date.now`. */
  now?: () => number
  /** Negative-cache (miss) entry lifetime in ms; defaults to the resolver's TTL. */
  ttlMs?: number
  /** Injectable `withFileTypes` directory reader; defaults to `node:fs.readdirSync`. */
  readdirSync?: (dirPath: string, options: { withFileTypes: true }) => RolloutDirent[]
  /**
   * Optional logger for the identity guard's refusal (a located rollout whose
   * `session_meta.payload.id` is not the thread that was asked for). Optional
   * because the resolver is otherwise dependency-free and unit-testable; the
   * plugin wires `ctx.log` in `index.js`. Structurally a `PluginLogger` subset
   * so either can be passed.
   */
  log?: { warn?: (message: string, fields?: Record<string, unknown>) => void }
}

export interface CodexAttachOptions {
  port: number
  version: string
  configPath?: string
  baseUrl?: string
  providerName?: string
}

export type CodexAttachResult = { changed: true; prevValue?: string }

export interface CodexDetachOptions {
  configPath?: string
  /** Report what the undo would do without writing it. */
  dryRun?: boolean
}

export type CodexDetachResult =
  | { changed: true; removed?: string; restoredValue?: string; warning?: string }
  | { changed: false }
