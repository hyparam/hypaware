import type {
  CapabilityRegistry,
  ClientRegistry,
  HypAwareV2Config,
  VerbInputSchema,
} from '../../../hypaware-plugin-kernel-types.d.ts'
import type {
  ExtendedSinkRegistry,
  ExtendedSourceRegistry,
} from '../registry/types.d.ts'
import type { KernelRuntime } from '../runtime/types.d.ts'
import type { createCommandRegistry } from '../registry/commands.js'

export type AsyncPickPrompt = (question: WalkthroughQuestion) => Promise<string[]>
export type AsyncBackfillConsentPrompt = (args: {
  providers: string[]
  retentionDays: number
}) => Promise<boolean>

/** One choice offered by the wizard's defaults gate. */
export interface ConfirmSelectOption {
  value: string
  label: string
  summary?: string
}

/**
 * The gate question a wizard lane asks before opening its full menu
 * (LLP 0190): a single-select between accepting the stated defaults and
 * opening the menu to change them. Renders as a TUI select on a real TTY
 * and as a numbered readline fallback elsewhere; a bare enter takes
 * `default` (the first option when unset), so accepting the defaults is
 * one keypress on both paths.
 */
export interface ConfirmSelectQuestion {
  title: string
  /** Position line above the title (LLP 0135 #progress), wizard-only. */
  progress?: string
  /**
   * Context lines listed under the title, one per entry: what the accept
   * option covers. Rendered verbatim (callers own indentation) on both
   * the TUI and readline paths.
   */
  items?: string[]
  options: ConfirmSelectOption[]
  /** Value returned on a bare enter; defaults to the first option. */
  default?: string
  /**
   * Value returned when stdin can no longer answer, for the gates whose
   * printed default acts rather than declines (LLP 0299 #eof-declines).
   * Unset questions keep taking `default` at EOF, which is what the
   * sync gate's stated-default fallback relies on (LLP 0190 #sync-gate).
   */
  eofValue?: string
  /**
   * Back-navigation opt-in (LLP 0191): the TUI select's escape and the
   * readline fallback's `b` answer throw `PromptBackRequestedError`
   * instead of cancelling, returning the user to the previous screen.
   * Only wizard lanes with a screen behind them set this.
   */
  allowBack?: boolean
}

export type AsyncConfirmSelectPrompt = (question: ConfirmSelectQuestion) => Promise<string>

/**
 * The bundled picker source ids. Rows are manifest-sourced (LLP 0130), so
 * this union tracks the bundled plugins' `contributes.picker` names; a
 * third-party plugin's row flows through as a plain string at runtime.
 */
export type PickerSource =
  | 'claude'
  | 'codex'
  | 'codex-cloud'
  | 'chatgpt-work'
  | 'opencode'
  | 'cursor'
  | 'copilot'
  | 'pi'
  | 'droid'
  | 'antigravity'
  | 'antigravity-desktop'
  | 'claude-desktop'
  | 'openclaw'
  | 'ollama'
  | 'langgraph'
  | 'hermes'
  | 'goose'
  | 'crush'
  | 'grok'
  | 'mastracode'
  | 'raw-anthropic'
  | 'raw-openai'
  | 'otel'
export type PickerExport = 'keep-local' | 'local-parquet' | 'configure-later'

/**
 * Provenance of a resolved export choice for telemetry. `user` means the
 * operator picked it explicitly (an `--export` flag); `default` means the
 * system supplied it (the interactive wizard or an omitted `--export`).
 */
export type PickerExportOrigin = 'default' | 'user'

export interface WalkthroughOption {
  /** Stable identifier (source name, sink contribution key, client name). */
  value: string
  /** User-visible label. */
  label: string
  summary?: string
  plugin?: string
  /**
   * Initial checkbox state in the TUI multiselect. Used by the picker to
   * pre-select autodetected sources and the default export. The legacy
   * numbered prompt ignores it unless the question sets
   * `enterKeepsChecked`, which renders the state and makes a bare enter
   * keep it.
   */
  checked?: boolean
  /**
   * Renders the row as read-only context: shown (and, when `checked`,
   * pre-checked) but not toggleable. The wizard pick phase sets this for
   * central-layer-locked sources (LLP 0031 provenance vocabulary); they
   * are filtered out of the returned picks regardless of the prompt.
   */
  disabled?: boolean
}

export interface WalkthroughQuestion {
  pickType: 'sources' | 'sinks' | 'clients'
  title: string
  /**
   * Optional position line shown above the title (LLP 0135 #progress),
   * e.g. `Step 2 of 3 · Choose what to collect`. Set only by the wizard,
   * which knows the committed pathway; non-interactive callers leave it
   * unset and print nothing.
   */
  progress?: string
  options: WalkthroughOption[]
  bounds?: { min?: number; max?: number }
  /**
   * Back-navigation opt-in (LLP 0191): the TUI multiselect's escape and
   * the numbered fallback's `b` answer throw `PromptBackRequestedError`
   * instead of cancelling. Set only by wizard lanes that have a screen
   * to return to.
   */
  allowBack?: boolean
  /**
   * When set, the legacy numbered fallback renders each row's checked
   * state (`[x]`/`[ ]`) and a bare enter returns the checked values
   * instead of none, matching the TUI multiselect's enter. Set by the
   * wizard's sync menu, where checked means "syncs" and an invisible
   * empty-selection default would invert it (LLP 0190 #sync-gate). It
   * also buys one re-ask on an answer that names no row, for the same
   * reason, and makes the checked set what the question falls back to
   * when the re-ask is spent or stdin closes. Unset questions keep the
   * historical semantics: no state rendered, bare enter selects nothing,
   * one ask only - and, having no stated default to fall back to, a
   * closed stdin cancels them (`PromptCancelledError`) rather than
   * answering them with an empty selection.
   */
  enterKeepsChecked?: boolean
}

export interface WalkthroughOptions {
  sources: ExtendedSourceRegistry
  sinks: ExtendedSinkRegistry
  capabilities: CapabilityRegistry
  stdout: NodeJS.WritableStream | { write(chunk: string): unknown }
  stderr: NodeJS.WritableStream | { write(chunk: string): unknown }
  stdin?: NodeJS.ReadableStream
  env: NodeJS.ProcessEnv
  /** Override prompt resolver (tests pre-bake answers). */
  prompt?: AsyncPickPrompt
}

export interface PickerPicks {
  sources: PickerSource[]
  exportChoice: PickerExport
  retentionDays: number
  retentionExplicit?: boolean
  /** Explicit opt-in to GitHub collection; browser login is a separate command. */
  github?: boolean
}

export interface PickerFinaleActions {
  /** When true, skip the daemon install + restart steps (mirrors `--no-daemon`). */
  skipDaemon?: boolean
  /** Pass-through to daemon install / attach / skills install. */
  dryRun?: boolean
  /** Override the resolved binPath the daemon install plan should point at. */
  binPath?: string
  /** When true, run daemon install but skip the restart step. */
  skipDaemonRestart?: boolean
  /**
   * When true, skip only the daemon-install step while keeping the
   * restart. The wizard's team pathway sets this when `hyp status`
   * already reports the daemon installed from the join lane
   * (LLP 0134 #login-lane: the finale detects and skips what enrollment
   * already did), but the local config it just wrote still needs a
   * restart to take effect.
   */
  skipDaemonInstall?: boolean
}

/**
 * One provider's onboarding backfill outcome, surfaced in the finale
 * summary (one entry per picked client that has a registered backfill
 * provider). `scanned` counts source items the provider yielded;
 * `rowsWritten` / `skipped` count materialized rows. In `dryRun` the
 * provider scans but writes nothing, so `rowsWritten` is 0.
 */
export interface BackfillFinaleResult {
  provider: string
  dryRun: boolean
  ok: boolean
  scanned: number
  rowsWritten: number
  skipped: number
  /** Why the import could not run, when the provider said so. */
  note?: string
}

/**
 * Backfill runner injected into the picker finale. `available` lists the
 * registered provider names so the finale can intersect them with the
 * picked clients; `run` executes one provider end-to-end and returns its
 * finale summary entry.
 */
export interface PickerBackfillRunner {
  available: string[]
  /**
   * Provider names whose contribution declares a daemon sweep schedule
   * (LLP 0170). The finale never asks backfill consent for these: the
   * sweep imports their history regardless of any answer, so they get a
   * disclosure and an immediate first import instead (LLP 0180).
   */
  sweeping?: string[]
  run(args: {
    provider: string
    dryRun: boolean
    retentionDays: number
    until: string
    /** Called as the provider reports files read out of its total, for the spinner. */
    onProgress?: (progress: { done: number, total: number, saving?: boolean }) => void
  }): Promise<BackfillFinaleResult>
}

export interface FinaleSummary {
  /**
   * True when a finale prompt is cancelled after config/finale work has
   * started. The caller returns the standard cancel exit code while
   * preserving this real summary instead of replacing it with an empty
   * initial-prompt cancel result.
   */
  cancelled?: boolean
  daemonInstall: {
    skipped: boolean
    dryRun: boolean
    plan?: Record<string, unknown>
    targetPath?: string
    /**
     * The install step ran and threw. Distinct from `skipped`, a caller's
     * decision not to run it at all: the finale carries on either way, so
     * without this a failure reads as a clean install with no target path.
     */
    failed?: boolean
  }
  globalInstall: {
    skipped: boolean
    installed: boolean
    binPath?: string
    packageSpec?: string
  }
  /**
   * `skipped` marks a client the wizard left alone because `hyp status`
   * already reported it attached (team pathway). `noAdapter` marks a client
   * contribution with no registered runtime adapter (Claude Desktop's
   * deliberate no-attach-on-join posture): not applicable to the attach
   * lane, so `ok: true` and the run summary prints nothing for it. That
   * reading holds only when the owning plugin activated: `activationFailed`
   * marks a client whose owner's `activate()` threw, recorded `ok: false`
   * with the owner's `plugin` name and its safe `errorKind` label, and never
   * attached even when the owner registered an adapter before throwing
   * (issue #596).
   */
  attach: {
    client: string
    dryRun: boolean
    ok: boolean
    skipped?: boolean
    noAdapter?: boolean
    notRecording?: boolean
    activationFailed?: boolean
    plugin?: string
    errorKind?: string
  }[]
  skillsInstalled: { name: string; client: string; dest: string; dryRun: boolean }[]
  agentsInstalled: { name: string; client: string; dest: string; dryRun: boolean }[]
  /**
   * `skipped` is "the restart did not run": the caller asked for no daemon or
   * no restart, or the install above failed, which leaves nothing to restart.
   * `daemonInstall.failed` is where a run says it was the latter.
   * `withheld` is set when the install failed and the daemon probe could not
   * reach the service manager, so whether a daemon was left running on the
   * old config is unknown (LLP 0545).
   */
  daemonRestart: { skipped: boolean; dryRun: boolean; ok: boolean; withheld?: 'service_manager_unreachable' }
  /** Per-provider onboarding backfill outcomes (empty when none ran). */
  backfill: BackfillFinaleResult[]
  /**
   * Clients still carrying a HypAware attach marker that this run's config no
   * longer enables: the state an unchecked-on-re-run client is left in. The
   * finale names them and stops there (LLP 0185); the detach stays the user's
   * to run. Optional so a scripted finale runner (tests, the wizard's
   * injectable seam) need not synthesize it.
   */
  attachedNotConfigured?: string[]
}

export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number },
) => Promise<CommandResult>

export interface DurableBinResult {
  binPath: string
  installed: boolean
  skipped: boolean
  packageSpec?: string
  globalPrefix?: string
}

export type CommandRegistryExtended = ReturnType<typeof createCommandRegistry>

export interface InitFlags {
  yes: boolean
  noDaemon: boolean
  dryRun: boolean
  github?: boolean
  noBackfill?: boolean
  syncClients?: string[]
  localOnlyClients?: string[]
  newFolders?: 'ask' | 'sync'
  clients: ('claude' | 'claude-desktop' | 'codex' | 'opencode' | 'cursor' | 'copilot' | 'pi' | 'droid' | 'grok' | 'ollama' | 'langgraph' | 'antigravity' | 'antigravity-desktop')[]
  sources: PickerSource[]
  exportChoice: ('keep-local' | 'local-parquet' | 'configure-later') | undefined
  retentionDays: number
  retentionExplicit?: boolean
  fromFile?: string
  binPath?: string
  /** Overwrite an existing local config (backs it up first). */
  force: boolean
}

// --- dispatch ---

export interface DispatchOptions {
  stdout?: NodeJS.WriteStream | { write(chunk: string): unknown }
  stderr?: NodeJS.WriteStream | { write(chunk: string): unknown }
  stdin?: NodeJS.ReadStream
  env?: NodeJS.ProcessEnv
  cwd?: string
  /** Override the local plugin workspace */
  workspaceDir?: string
  /** Override OS temp root (tests); reaches `createPluginPaths` through `bootKernel`. */
  tmpRoot?: string
  /**
   * Act as if on this platform at the setup preflight (#975) and in the
   * wizard lanes it guards, the same seam `runInitWizard` takes directly.
   * Tests exercising setup behavior that is not platform-gated inject a
   * supported platform here; everything else still reads `process.platform`.
   */
  platform?: NodeJS.Platform
  registry?: ReturnType<typeof createCommandRegistry>
  kernel?: KernelRuntime
}

// --- core_commands ---

export interface ConfiguredMenuOption {
  value: string
  label: string
  summary?: string
}

// --- integration (programmatic API) ---

export interface IntegrationOptions {
  /** State dir; overlays `HYP_HOME` for this call. Defaults to the ambient env. */
  hypHome?: string
  /** Base environment. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Working directory for the command. */
  cwd?: string
  /** Resolve and report what would change without writing anything. */
  dryRun?: boolean
}

export interface IntegrationCommandResult {
  /** Process-style exit code (0 = success). */
  code: number
  /** Last stdout line that parses as JSON (scanning past trailing non-JSON prose), or null when none does. */
  json: unknown
  stdout: string
  stderr: string
}

/**
 * Parsed `--json` result of an `attach`/`detach` for a single client. The
 * common fields are always present; the remaining fields are the union of
 * what the bundled adapters emit, so which appear depends on the client
 * (`claude` vs `codex`) and the path (attach vs detach, success vs failure).
 * See `hypaware-core/plugins-workspace/{claude,codex}/src/index.js`.
 */
export interface ClientResult {
  status: 'ok' | 'failed'
  action: 'attach' | 'detach'
  client: string
  dry_run: boolean
  changed: boolean
  /** Path to the edited client settings file (claude). */
  settings_path?: string
  /** Path to the edited client config file (codex). */
  config_path?: string
  /** Local gateway port the client was pointed at (attach). */
  port?: number
  /** Base URL written into the client config (codex attach). */
  base_url?: string
  /** Prior value the attach overwrote, when it changed something. */
  prev_value?: unknown
  /** Value removed on detach, when one was present. */
  removed?: string
  /**
   * Prior value restored on detach. Emitted by every core undo format that
   * records a prior (`json`, `toml`), not just codex.
   *
   * Single-primary only: an undo that restores several priors restores them
   * all on disk but reports one unspecified value here (LLP 0109
   * §restoredValue is single-primary only).
   */
  restored_value?: string
  /**
   * Dotted paths whose `prev_malformed` backup the `json` undo put back on
   * detach - the blocks attach had to rebuild because they were present with
   * the wrong JSON type (LLP 0163). Absent when the replay restored nothing.
   *
   * Paths, never values: a malformed `env` block is exactly where an API key
   * ends up, and this is printed and logged. That is also why it is not folded
   * into `restored_value`, which is rendered as a bare value.
   */
  restored_paths?: string[]
  /** Non-fatal warning emitted by the adapter. */
  warning?: string
  /** Machine-readable failure category on the error path. */
  error_kind?: string
  /** Human-readable error message on the error path. */
  error?: string
}

/**
 * The whole argument surface of one core command: the schema its parser
 * enforces and the usage line the registry advertises, authored together
 * so a flag can never appear in one and not the other. Lives in
 * `src/core/cli/command_args.js`.
 */
export interface CoreCommandArgSpec {
  /** Registered usage line, without the `usage: ` prefix. */
  usage: string
  /** Schema `parseCommandArgv` enforces for this command. */
  schema: VerbInputSchema
  /** argv token aliases, e.g. `{ '-y': '--yes' }`. */
  aliases?: Record<string, string>
}

/**
 * One saved report as `hyp report list` inventories the store
 * (`$HYP_HOME/reports`): the folder's name and path and the brief's mtime,
 * never its contents.
 */
export interface LocalReportRow {
  name: string
  path: string
  /** `report.md`'s mtime as ISO-8601, the listing's sort key and display. */
  modifiedAt: string
  /** The same mtime as a number, for ordering without re-parsing. */
  mtimeMs: number
}

/**
 * One turn a recommendation page cites, as the server records it (server
 * LLP 0419#evidence): enough to find the message, never its content.
 */
export interface FixEvidence {
  sessionId: string
  /** A subagent's agent_id or a Codex thread's conversation_id; null for the main conversation. */
  chainId: string | null
  messageId: string
  /** One tool call inside the message, when that is the cited thing; null otherwise. */
  toolCallId: string | null
  /** The message's UTC day. */
  day: string
  /** One line saying what the turn shows. */
  note: string
}

/** One query the report ran to reach a recommendation (server LLP 0419#basis). */
export interface FixBasisQuery {
  /** `coordinator`, `coordinator-revision`, `subagent-<n>`, or empty when the record did not say. */
  agent: string
  query: string
}

/**
 * One status event on a recommendation, as the server records it (server
 * recommendation-status RFC). `state` is the server's enum (`open`,
 * `in_progress`, `applied`, `dismissed`) and is carried as the server spelled
 * it, so a newer server's state still prints. A recommendation never marked
 * has no status at all; clients read that as `open`.
 */
export interface RecommendationStatus {
  state: string
  reason?: string
  links: string[]
  /** The subject that marked it: a user key, `email:<email>`, or `operator`. */
  by?: string
  /** ISO-8601 timestamp of the event. */
  at?: string
  /** `cli`, `dashboard`, or `api` from a person; `mcp` or `report` written by the server. */
  via?: string
  /** The publishing report, on an event a report run's change wrote (server LLP 0746#record). */
  report?: RecommendationStatusReport
}

/** The report a report-set status change names. */
export interface RecommendationStatusReport {
  id: string
  kind: string
  period: string
}

/** One daily insight as the `hyp insight` commands and `hyp fix` read it. */
export interface InsightRecord {
  id: string
  /** The resolved remote's name. */
  target: string
  title: string
  /** What will be true once it is dealt with, or '' when the server sent none. */
  goal: string
  /** Its next step is a question, not a fix. */
  findOut: boolean
  /** What the feed shows of it, as the server sent it. */
  card: any
  /** The whole answer: the run, the cause, the unknowns and the evidence. */
  body: any
}

/**
 * A recommendation as `hyp fix` carries it from the record to the
 * saved brief: the page stem and title, the citations the server attached at
 * publish (empty when the record carries none), and the status the server
 * joins onto the record (`status` absent when never marked, `history` oldest
 * first and empty off the listing route or an older server).
 */
export interface FixRecommendation {
  id: string
  page: string
  title?: string
  evidence: FixEvidence[]
  basis: FixBasisQuery[]
  status?: RecommendationStatus
  history: RecommendationStatus[]
}
